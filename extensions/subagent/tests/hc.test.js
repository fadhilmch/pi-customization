'use strict';
// The Herdr backend against a fake `hc` that starts the real runner in its own process group with a clean
// environment, as the real one does. No Herdr needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hcSpawner, terminalName } = require('../hc.js');
const { clean, describe } = require('../hc-runner.js');
const { createRun, runChild } = require('../run.js');
const { parseConfig } = require('../config.js');

const skip = process.platform === 'win32' && 'POSIX only';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (check()) return true;
  return false;
}

function setup(t, hcBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-hc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = (name) => path.join(dir, name);
  fs.writeFileSync(file('hc'), `#!${process.execPath}\n${hcBody ?? `
const fs = require('node:fs');
const argv = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(file('argv'))}, JSON.stringify(argv));
const cmd = argv.slice(argv.indexOf('--') + 1);
const out = fs.openSync(${JSON.stringify(file('screen'))}, 'w');
const c = require('node:child_process').spawn(cmd[0], cmd.slice(1), { detached: true, stdio: ['ignore', out, out], env: { HC_TERMINAL_ID: 't9' } });
fs.writeFileSync(${JSON.stringify(file('runner'))}, String(c.pid));
c.unref();`}`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, HC_TERMINAL_ID: 't1', MARK: 'from-parent' };
  const child = (body) => { fs.writeFileSync(file('child.js'), body); return { command: process.execPath, args: [file('child.js'), 'Task: look'], cwd: dir, env }; };
  const pid = (name) => Number(fs.readFileSync(file(name), 'utf8'));
  return { dir, file, env, child, pid, spawn: hcSpawner({ env })('scout') };
}

const say = (text, stopReason = 'stop') => `console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: '${stopReason}', usage: { input: 10, output: 5, cost: { total: 0.25 } }, content: [{ type: 'text', text: ${text} }] } }));`;

test('hc backend is off by default and only used inside a Herdr terminal', () => {
  assert.equal(parseConfig({}).backend, 'process');
  assert.equal(parseConfig({ backend: 'tmux' }).backend, 'process');
  assert.equal(parseConfig({ backend: 'hc' }).backend, 'hc');
  const inTerminal = { env: { HC_TERMINAL_ID: 't1' }, platform: 'darwin', execPath: '/usr/bin/node' };
  assert.equal(typeof hcSpawner(inTerminal), 'function');
  assert.equal(hcSpawner({ ...inTerminal, env: {} }), undefined);
  assert.equal(hcSpawner({ ...inTerminal, platform: 'win32' }), undefined);
  assert.equal(hcSpawner({ ...inTerminal, execPath: '/opt/pi' }), undefined, 'a compiled Pi cannot run the runner');
});

test('hc terminal names are valid; the transcript is readable and cannot control the terminal', () => {
  assert.match(terminalName('My Agent/with a very long name indeed'), /^[a-z0-9_-]{1,32}$/);
  assert.match(terminalName('é'), /^subagent-/);
  assert.equal(clean('a\u001b]0;x\u0007b\n\tc'), 'a]0;xb\n\tc');
  assert.equal(describe(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'ls' } })), '⏺ bash(ls)');
  assert.equal(describe('not json'), '');
});

test('hc: report, usage, stderr and exit code come back; environment reaches the child', { skip }, async (t) => {
  const h = setup(t);
  const run = await runChild(createRun({ agent: 'scout' }), { ...h.child(`${say("process.env.MARK + ' ' + process.env.HC_TERMINAL_ID + ' é'")} console.error('oops'); process.exitCode = 3;`), spawn: h.spawn });
  assert.equal(run.output, 'from-parent t9 é');
  assert.equal(run.usage.cost, 0.25);
  assert.equal(run.exitCode, 3);
  assert.equal(run.status, 'failed');
  assert.match(run.stderr, /oops/);
  const argv = JSON.parse(fs.readFileSync(h.file('argv'), 'utf8'));
  for (const flag of ['--bg', '--rm', '--no-notify']) assert.ok(argv.includes(flag), flag);
  assert.ok(!argv.join(' ').includes('from-parent'), 'no environment on the command line');
  assert.match(fs.readFileSync(h.file('screen'), 'utf8'), /scout: Task: look[\s\S]*from-parent t9 é/);
  assert.ok(await until(() => !alive(h.pid('runner'))), 'runner exits');
});

test('hc: the turn limit stops the child and keeps the partial report', { skip }, async (t) => {
  const h = setup(t);
  const run = await runChild(createRun({ agent: 'scout' }), { ...h.child(`${say("'partial'", 'toolUse')} setInterval(() => {}, 1000);`), maxTurns: 1, spawn: h.spawn });
  assert.deepEqual([run.status, run.truncated, run.output], ['done', true, 'partial']);
});

test('hc: abort kills a child and grandchild that ignore SIGTERM', { skip }, async (t) => {
  const h = setup(t);
  const stubborn = (name) => `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(h.file(name))}, String(process.pid)); setInterval(() => {}, 1000);`;
  fs.writeFileSync(h.file('grand.js'), stubborn('grand'));
  const ac = new AbortController();
  const done = runChild(createRun({ agent: 'scout' }), { ...h.child(`require('node:child_process').spawn(process.execPath, [${JSON.stringify(h.file('grand.js'))}], { stdio: 'ignore' }); ${stubborn('kid')}`), signal: ac.signal, spawn: h.spawn });
  assert.ok(await until(() => fs.existsSync(h.file('grand')) && fs.existsSync(h.file('kid'))));
  await sleep(50);
  ac.abort();
  assert.equal((await done).status, 'aborted');
  assert.ok(await until(() => !['kid', 'grand', 'runner'].some((n) => alive(h.pid(n)))), 'nothing survives');
});

test('hc: closing the terminal ends the child and fails the run', { skip }, async (t) => {
  const h = setup(t);
  const done = runChild(createRun({ agent: 'scout' }), { ...h.child(`require('node:fs').writeFileSync(${JSON.stringify(h.file('kid'))}, String(process.pid)); process.on('SIGHUP', () => {}); setInterval(() => {}, 1000);`), spawn: h.spawn });
  assert.ok(await until(() => fs.existsSync(h.file('kid'))));
  await sleep(50);
  process.kill(h.pid('runner'), 'SIGHUP');
  const run = await done;
  assert.equal(run.status, 'failed');
  assert.match(run.stderr, /terminal of this subagent was closed/);
  assert.ok(await until(() => !alive(h.pid('kid'))));
});

test('hc: a crashed parent leaves no child behind', { skip }, async (t) => {
  const h = setup(t);
  const c = h.child(`require('node:fs').writeFileSync(${JSON.stringify(h.file('kid'))}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
  const parent = spawn(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../hc.js'))}).hcSpawner()('scout')(process.execPath, ${JSON.stringify(c.args)}, { cwd: ${JSON.stringify(h.dir)}, env: process.env }); setInterval(() => {}, 1000);`], { env: h.env, stdio: 'ignore' });
  assert.ok(await until(() => fs.existsSync(h.file('kid')) && fs.readFileSync(h.file('kid'), 'utf8')));
  parent.kill('SIGKILL');
  assert.ok(await until(() => !alive(h.pid('kid')) && !alive(h.pid('runner'))), 'child and runner end');
});

for (const [name, body, connectMs] of [['hc fails', 'process.exit(1);', 5000], ['the terminal never connects', '', 200]]) {
  test(`hc: ${name}: the child runs directly, once, and can be aborted`, { skip }, async (t) => {
    const h = setup(t, body);
    const spawnDirect = hcSpawner({ env: h.env, connectMs })('scout');
    const run = await runChild(createRun({ agent: 'scout' }), { ...h.child(`require('node:fs').appendFileSync(${JSON.stringify(h.file('count'))}, 'x'); ${say("'direct'")}`), spawn: spawnDirect });
    assert.deepEqual([run.status, run.output, run.exitCode], ['done', 'direct', 0]);
    assert.equal(fs.readFileSync(h.file('count'), 'utf8'), 'x');
    const ac = new AbortController();
    const done = runChild(createRun({ agent: 'scout' }), { ...h.child(`${say("'up'")} setInterval(() => {}, 1000);`), signal: ac.signal, onUpdate: (r) => { if (r.output) ac.abort(); }, spawn: spawnDirect });
    assert.equal((await done).status, 'aborted');
  });
}

test('hc: abort before the terminal is up starts nothing', { skip }, async (t) => {
  const h = setup(t);
  const ac = new AbortController();
  const done = runChild(createRun({ agent: 'scout' }), { ...h.child(`require('node:fs').writeFileSync(${JSON.stringify(h.file('kid'))}, '1');`), signal: ac.signal, spawn: h.spawn });
  ac.abort();
  assert.equal((await done).status, 'aborted');
  await sleep(600);
  assert.ok(!fs.existsSync(h.file('kid')));
});
