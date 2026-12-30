// Headless wiring check: load index.ts with a fake pi/ctx.
// index.ts mixes `export default`, `import` and `require` (Pi's loader allows it, plain Node ESM does not),
// so it is type-stripped, the typebox import is stubbed, and it is evaluated as CommonJS.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

// The unattended tests set these; a supervised worker running this suite has FM_TASK_ID set already.
delete process.env.FM_TASK_ID;
delete process.env.PI_UNATTENDED;

const canStrip = typeof Module.stripTypeScriptTypes === 'function';

function loadExtension(file) {
  const src = fs.readFileSync(file, 'utf8');
  const stub = '{ Type: new Proxy({}, { get: () => () => ({}) }) }';
  const js = Module.stripTypeScriptTypes(src)
    .replace(/import \{ Type \} from "typebox";/, `const { Type } = ${stub};`)
    .replace('export default function', 'module.exports = function');
  const m = new Module(file, null);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(js, file);
  return m.exports;
}

function fakePi(active) {
  const pi = makePi(active);
  pi.events.owner = pi;
  return pi;
}

function makePi(active) {
  const tools = {};
  const commands = {};
  const handlers = {};
  return {
    tools, commands, handlers,
    registerTool: (t) => { tools[t.name] = t; },
    registerCommand: (n, o) => { commands[n] = o; },
    on: (n, fn) => { (handlers[n] ||= []).push(fn); },
    getActiveTools: () => active.slice(),
    getAllTools: () => Object.keys(tools).map((name) => ({ name })),
    setActiveTools: (next) => { active.splice(0, active.length, ...next); },
    emitted: [],
    events: { emit(n, d) { this.owner.emitted.push([n, d]); } },
  };
}

const ctx = (cwd, extra = {}) => ({ cwd, hasUI: false, isProjectTrusted: () => false, model: { provider: 'p', id: 'm' }, ...extra });

test('subagent index: registers the tool and /agents, refuses risky agents when write/edit are off', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-idx-'));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home; // no user config, no user agents
  try {
    const active = ['read', 'bash', 'grep', 'subagent', 'exit_plan_mode']; // plan mode: write/edit removed
    const pi = fakePi(active);
    loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
    assert.ok(pi.tools.subagent, 'subagent tool registered');
    assert.match(pi.tools.subagent.description, /scout/);
    assert.ok(pi.commands.agents, '/agents registered');
    assert.ok(pi.handlers.session_start);
    assert.ok(pi.handlers.session_shutdown);
    assert.ok(pi.tools.subagent_wait, 'subagent_wait registered');

    // plan mode: the worker (write/edit/bash) is refused without starting a process
    let r = await pi.tools.subagent.execute('1', { agent: 'worker', task: 'edit a file' }, undefined, undefined, ctx(home));
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /read-only/);
    assert.deepEqual(r.details.runs, []);
    // the reviewer has bash: refused too
    r = await pi.tools.subagent.execute('2', { chain: [{ agent: 'scout', task: 'x' }, { agent: 'reviewer', task: 'y' }] }, undefined, undefined, ctx(home));
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /"reviewer"/);

    // with write available the same call is not refused for being read-only (bad params keep it from spawning)
    active.push('write', 'edit');
    r = await pi.tools.subagent.execute('3', { agent: 'worker' }, undefined, undefined, ctx(home));
    assert.match(r.content[0].text, /needs both/);

    // /agents outside the TUI prints plain text
    const notes = [];
    await pi.commands.agents.handler('', { ...ctx(home), mode: 'print', ui: { notify: (m, t) => notes.push([m, t]) } });
    assert.match(notes[0][0], /scout \(bundled\)/);
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
});

test('subagent exposure is user-only and unavailable tool_search falls back to direct activation', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-exposure-'));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => { if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev; fs.rmSync(home, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(home, 'subagent.json'), JSON.stringify({ exposure: 'deferred' }));
  const active = ['read']; const pi = fakePi(active);
  loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
  assert.equal(pi.tools.subagent.exposure, 'deferred');
  await pi.handlers.session_start[0]({}, { hasUI: false });
  assert.ok(active.includes('subagent'));
  assert.ok(!active.includes('tool_search'));
});

test('subagent description lists discovered user agents and keeps the delegation guidance', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-desc-'));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => { if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev; fs.rmSync(home, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(home, 'agents'));
  fs.writeFileSync(path.join(home, 'agents', 'doc-checker.md'), '---\nname: doc-checker\ndescription: Checks docs for stale claims\ntools: read, grep\n---\nCheck the docs.\n');
  const pi = fakePi(['read']);
  loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
  const d = pi.tools.subagent.description;
  assert.match(d, /- doc-checker: Checks docs for stale claims/);
  assert.match(d, /- scout:/);
  assert.match(d, /Delegate when/);
  assert.match(d, /Do not delegate/);
  assert.match(d, /self-contained task/);
  assert.match(d, /\{ tasks: \[/);
  assert.match(d, /\{ chain: \[/);
  assert.match(d, /\{previous\}/);
  assert.match(d, /trusted projects/);
  });

test('subagent exposure: direct (default) registers model-only, deferred stays deferred', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-exp-'));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => { if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev; fs.rmSync(home, { recursive: true, force: true }); });
  const register = () => { const pi = fakePi(['read']); loadExtension(path.join(__dirname, '..', 'index.ts'))(pi); return pi; };
  assert.equal(register().tools.subagent.exposure, 'model-only');
  fs.writeFileSync(path.join(home, 'subagent.json'), JSON.stringify({ exposure: 'direct' }));
  assert.equal(register().tools.subagent.exposure, 'model-only');
  fs.writeFileSync(path.join(home, 'subagent.json'), JSON.stringify({ exposure: 'deferred' }));
  assert.equal(register().tools.subagent.exposure, 'deferred');
});

test('subagent deferred notice is only consumed when it is shown', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-notice-'));
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = home;
  t.after(() => { if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prev; fs.rmSync(home, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(home, 'subagent.json'), JSON.stringify({ exposure: 'deferred' }));
  const pi = fakePi(['read']);
  loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
  const seen = [];
  const ui = { notify: (m) => seen.push(m) };
  await pi.handlers.session_start[0]({}, { hasUI: false });
  await pi.handlers.session_start[0]({}, { hasUI: true, ui, cwd: home, isProjectTrusted: () => false });
  await pi.handlers.session_start[0]({}, { hasUI: true, ui, cwd: home, isProjectTrusted: () => false });
  assert.equal(seen.filter((m) => /deferred|tool_search/.test(m)).length, 1);
});

// Background runs through index.ts with a scripted stand-in for `pi` (piInvocation runs process.argv[1]).
test('subagent index: background run returns an id, subagent_wait collects it, the finish event fires, widget comes and goes', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-bg-'));
  const quick = path.join(home, 'quick.js');
  const hang = path.join(home, 'hang.js');
  fs.writeFileSync(quick, "setTimeout(() => { process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'read', args: { path: 'a' } }) + '\\n'); process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'bg report' }], stopReason: 'stop', usage: { cost: { total: 0.5 } } } }) + '\\n'); }, 150);");
  fs.writeFileSync(hang, 'setTimeout(() => {}, 60000);');
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevArgv = process.argv[1];
  process.env.PI_CODING_AGENT_DIR = home;
  try {
    const pi = fakePi(['read', 'write', 'edit', 'bash']);
    loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
    const widgets = [];
    const c = ctx(home, { hasUI: true, ui: { notify() {}, setWidget: (k, v, o) => widgets.push([k, v === undefined ? 'cleared' : 'set', o?.placement]) } });
    await pi.handlers.session_start[0]({}, c);

    // a bad call is refused now, not when somebody waits
    let r = await pi.tools.subagent.execute('0', { agent: 'nope', task: 't', background: true }, undefined, undefined, c);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Unknown agent/);

    process.argv[1] = quick;
    r = await pi.tools.subagent.execute('1', { agent: 'scout', task: 'look', background: true }, undefined, undefined, c);
    assert.match(r.content[0].text, /bg-1.*subagent_wait/);
    assert.equal(r.details.id, 'bg-1');
    const w = await pi.tools.subagent_wait.execute('2', { timeoutSeconds: 30 }, undefined);
    assert.match(w.content[0].text, /## bg-1 scout: look\ndone\n\nbg report/);
    assert.equal(pi.emitted.length, 1);
    assert.equal(pi.emitted[0][0], 'subagent:finished');
    assert.equal(pi.emitted[0][1].id, 'bg-1');
    assert.equal(pi.emitted[0][1].cost, 0.5);
    assert.ok(widgets.some((x) => x[1] === 'set' && x[0] === 'subagent' && x[2] === 'belowEditor'), 'widget shown while running');
    assert.equal(widgets.at(-1)[1], 'cleared', 'widget removed when idle');
    assert.equal((await pi.tools.subagent_wait.execute('3', {}, undefined)).content[0].text, 'No background subagent runs.');

    // a foreground call shows the widget too and removes it afterwards
    widgets.length = 0;
    r = await pi.tools.subagent.execute('4', { agent: 'scout', task: 'look' }, undefined, undefined, c);
    assert.equal(r.content[0].text, 'bg report');
    assert.ok(widgets.some((x) => x[1] === 'set'));
    assert.equal(widgets.at(-1)[1], 'cleared');

    // session shutdown kills background children; the cap resets on session_start
    process.argv[1] = hang;
    await pi.tools.subagent.execute('5', { agent: 'scout', task: 'slow', background: true }, undefined, undefined, c);
    const t0 = Date.now();
    await pi.handlers.session_shutdown[0]({ reason: 'quit' }, c);
    const waited = await pi.tools.subagent_wait.execute('6', { ids: ['bg-2', 'bg-3'], timeoutSeconds: 20 }, undefined);
    assert.ok(Date.now() - t0 < 10000, 'killed, not waited out');
    assert.match(waited.content[0].text, /## bg-2 scout: slow\ncancelled/);
    assert.match(waited.content[0].text, /Unknown run id: bg-3/);
  } finally {
    process.argv[1] = prevArgv;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
  }
});

test('subagent index: an idle agent is woken for a finished background run', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-wake-'));
  const child = path.join(home, 'child.js');
  fs.writeFileSync(child, "process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'report' }], stopReason: 'stop' } }) + '\\n');");
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  const prevArgv = process.argv[1];
  t.after(() => {
    process.argv[1] = prevArgv;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
  });
  process.env.PI_CODING_AGENT_DIR = home;
  process.argv[1] = child;
  const pi = fakePi(['read', 'write', 'edit', 'bash']);
  let sent;
  pi.sendMessage = (...args) => { sent = args; };
  loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
  const c = ctx(home, { hasUI: true, isIdle: () => true, ui: { notify() {}, setWidget() {} } });
  await pi.handlers.session_start[0]({}, c);
  const r = await pi.tools.subagent.execute('1', { agent: 'scout', task: 'look', background: true }, undefined, undefined, c);
  assert.match(r.content[0].text, /will be woken/);
  for (const end = Date.now() + 15000; !sent && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 20));
  const [message, options] = sent;
  assert.match(message.content, /^Subagent run bg-1 \(scout: look\) done after .*subagent_wait\.$/);
  assert.equal(options.triggerTurn, true);
  await pi.handlers.session_shutdown[0]({ reason: 'quit' }, c);
});

// Runs fn once per way of marking a session unattended.
async function unattended(fn) {
  for (const [key, value] of [['PI_UNATTENDED', '1'], ['FM_TASK_ID', 'fix-login-k3']]) {
    process.env[key] = value;
    try { await fn(); } finally { delete process.env[key]; }
  }
}

test('unattended: subagent registers nothing', { skip: !canStrip && 'needs Module.stripTypeScriptTypes' }, () => unattended(() => {
  const pi = fakePi(['read', 'write', 'edit']);
  loadExtension(path.join(__dirname, '..', 'index.ts'))(pi);
  assert.deepEqual([pi.tools, pi.commands, pi.handlers], [{}, {}, {}]);
}));
