const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

// The unattended tests set these; a supervised worker running this suite has FM_TASK_ID set already.
delete process.env.FM_TASK_ID;
delete process.env.PI_UNATTENDED;
const { parseNote, agentDir, appendBullet, saveNote, projectFile, userFile } = require('../memory.js');

test('parseNote accepts "# note" on one line only', () => {
  assert.equal(parseNote('# use pnpm here'), 'use pnpm here');
  assert.equal(parseNote('  #   spaced  '), 'spaced');
  assert.equal(parseNote('#\ttabbed'), 'tabbed');
});

test('parseNote ignores markdown headings, tags, empty and multi-line input', () => {
  for (const t of ['## heading', '### h', '#hashtag', '#', '# ', 'fix issue # 12', 'see # note', '# a\nsecond line', '#!/bin/sh', '', undefined]) {
    assert.equal(parseNote(t), null, JSON.stringify(t));
  }
});

test('agentDir honours PI_CODING_AGENT_DIR and ~', () => {
  assert.equal(agentDir({}, '/h'), path.join('/h', '.pi', 'agent'));
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: '/x/y' }, '/h'), '/x/y');
  assert.equal(agentDir({ PI_CODING_AGENT_DIR: '~/cfg' }, '/h'), path.join('/h', 'cfg'));
  assert.equal(userFile({ PI_CODING_AGENT_DIR: '/x' }, '/h'), path.join('/x', 'AGENTS.md'));
  assert.equal(projectFile('/p'), path.join('/p', 'AGENTS.md'));
});

test('appendBullet: new file, bullet list, prose ending, missing trailing newline', () => {
  assert.equal(appendBullet(null, 'a'), '## Notes\n\n- a\n');
  assert.equal(appendBullet('', 'a'), '## Notes\n\n- a\n');
  assert.equal(appendBullet('- x\n', 'b'), '- x\n- b\n');
  assert.equal(appendBullet('# Title\n\nSome prose.\n\n', 'b'), '# Title\n\nSome prose.\n\n- b\n');
  assert.equal(appendBullet('- x', 'b  c\t d'), '- x\n- b c d\n');
});

test('saveNote creates dirs/files and appends to existing ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-'));
  const file = path.join(dir, 'nested', 'AGENTS.md');
  assert.equal(saveNote(file, 'one', fs).created, true);
  assert.equal(saveNote(file, 'two', fs).created, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '## Notes\n\n- one\n- two\n');
  fs.rmSync(dir, { recursive: true });
});

test('saveNote rethrows errors other than ENOENT', () => {
  const bad = { readFileSync: () => { throw Object.assign(new Error('nope'), { code: 'EACCES' }); } };
  assert.throws(() => saveNote('/x', 'n', bad), /nope/);
});

const canStrip = process.features?.typescript || process.execArgv.includes('--experimental-strip-types');
test('index.ts input handler saves to the chosen file and handles/continues correctly', { skip: !canStrip && 'needs --experimental-strip-types' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-'));
  const agent = path.join(dir, 'agent');
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  process.env.PI_CODING_AGENT_DIR = agent;
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'index.ts')).href);
  let handler;
  mod.default({ on: (e, h) => { if (e === "input") handler = h; }, registerCommand: () => {} });
  assert.ok(handler);

  const notes = [];
  let pick;
  let editor;
  const ctx = (extra = {}) => ({
    mode: 'tui', hasUI: true, cwd: proj,
    ui: { notify: (m, t) => notes.push([m, t]), select: async (_t, opts) => (pick === 'user' ? opts[1] : pick === 'project' ? opts[0] : undefined), setEditorText: (t) => (editor = t) },
    ...extra,
  });
  const ev = (text, extra = {}) => ({ type: 'input', text, source: 'interactive', ...extra });

  // project
  pick = 'project';
  assert.deepEqual(await handler(ev('# use pnpm'), ctx()), { action: 'handled' });
  assert.equal(fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8'), '## Notes\n\n- use pnpm\n');
  assert.match(notes.at(-1)[0], /Created .*AGENTS\.md: use pnpm/);
  // user, honours PI_CODING_AGENT_DIR
  pick = 'user';
  await handler(ev('# be terse'), ctx());
  assert.equal(fs.readFileSync(path.join(agent, 'AGENTS.md'), 'utf8'), '## Notes\n\n- be terse\n');
  // cancel keeps text in editor, writes nothing
  pick = undefined;
  assert.deepEqual(await handler(ev('# nope'), ctx()), { action: 'handled' });
  assert.equal(editor, '# nope');
  assert.doesNotMatch(fs.readFileSync(path.join(proj, 'AGENTS.md'), 'utf8'), /nope/);
  // pass-through cases
  for (const [e, c] of [
    [ev('## heading'), ctx()],
    [ev('hello # there'), ctx()],
    [ev('# rpc', { source: 'rpc' }), ctx()],
    [ev('# ext', { source: 'extension' }), ctx()],
    [ev('# print'), ctx({ mode: 'print', hasUI: false })],
    [ev('# json'), ctx({ mode: 'json', hasUI: false })],
    [ev('# img', { images: [{}] }), ctx()],
  ]) assert.deepEqual(await handler(e, c), { action: 'continue' });
  delete process.env.PI_CODING_AGENT_DIR;
  fs.rmSync(dir, { recursive: true });
});

test('memoryFile picks the file Pi loads: first existing candidate, AGENTS.md only when none exists', () => {
  const { memoryFile, CANDIDATES } = require('../memory.js');
  assert.deepEqual(CANDIDATES, ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-cand-'));
  assert.equal(memoryFile(dir), path.join(dir, 'AGENTS.md'), 'nothing exists: default');
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# rules\n');
  assert.equal(memoryFile(dir), path.join(dir, 'CLAUDE.md'), 'a lone CLAUDE.md must not be shadowed by a new AGENTS.md');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '');
  assert.equal(memoryFile(dir), path.join(dir, 'AGENTS.md'));
  fs.writeFileSync(path.join(dir, 'AGENTS.override.md'), '');
  assert.equal(memoryFile(dir), path.join(dir, 'AGENTS.override.md'));
  // a directory with a candidate's name is not a file Pi loads
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-cand-'));
  fs.mkdirSync(path.join(dir2, 'AGENTS.md'));
  assert.equal(memoryFile(dir2), path.join(dir2, 'AGENTS.md'));
  assert.equal(memoryFile(dir2, (p) => p.endsWith('CLAUDE.MD')), path.join(dir2, 'CLAUDE.MD'));
  // user-level file follows the same rule
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-agent-'));
  fs.writeFileSync(path.join(agent, 'CLAUDE.md'), 'x\n');
  assert.equal(userFile({ PI_CODING_AGENT_DIR: agent }, '/h'), path.join(agent, 'CLAUDE.md'));
  assert.equal(projectFile(dir), path.join(dir, 'AGENTS.override.md'));
  // the note lands in the existing file, appended
  saveNote(userFile({ PI_CODING_AGENT_DIR: agent }), 'be terse', fs);
  assert.equal(fs.readFileSync(path.join(agent, 'CLAUDE.md'), 'utf8'), 'x\n\n- be terse\n');
  assert.ok(!fs.existsSync(path.join(agent, 'AGENTS.md')));
});

test('hasBullet and saveNote skip exact duplicates only', () => {
  const { hasBullet } = require('../memory.js');
  assert.equal(hasBullet('- use pnpm\n', 'use pnpm'), true);
  assert.equal(hasBullet('* use  pnpm  \n', 'use pnpm'), true, 'other bullet marker and spacing');
  assert.equal(hasBullet('- use pnpm now\n', 'use pnpm'), false, 'substring is not a duplicate');
  assert.equal(hasBullet('use pnpm\n', 'use pnpm'), false, 'not a bullet');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-dup-'));
  const file = path.join(dir, 'AGENTS.md');
  assert.deepEqual(saveNote(file, 'a', fs), { created: true, duplicate: false, line: '- a' });
  assert.deepEqual(saveNote(file, 'a', fs), { created: false, duplicate: true, line: '- a' });
  assert.equal(fs.readFileSync(file, 'utf8'), '## Notes\n\n- a\n');
  fs.rmSync(dir, { recursive: true });
});

test('undoNote removes the appended line only while it is unchanged', () => {
  const { undoNote } = require('../memory.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-undo-'));
  const file = path.join(dir, 'AGENTS.md');
  fs.writeFileSync(file, '# Title\n\nProse.\n');
  const { line } = saveNote(file, 'b', fs);
  assert.deepEqual(undoNote(file, line, fs), { removed: true });
  assert.equal(fs.readFileSync(file, 'utf8'), '# Title\n\nProse.\n');
  saveNote(file, 'c', fs);
  saveNote(file, 'd', fs);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('- d', '- d edited'));
  assert.deepEqual(undoNote(file, '- d', fs), { removed: false });
  assert.match(fs.readFileSync(file, 'utf8'), /- d edited/);
  assert.deepEqual(undoNote(path.join(dir, 'missing.md'), '- x', fs), { removed: false });
  fs.rmSync(dir, { recursive: true });
});

test('index.ts: secret refusal, duplicate skip, /memory editor and /memory undo', { skip: !canStrip && 'needs --experimental-strip-types' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qm-cmd-'));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj);
  process.env.PI_CODING_AGENT_DIR = path.join(dir, 'agent');
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'index.ts')).href + '?cmd');
  let input;
  let command;
  mod.default({ on: (e, h) => { if (e === 'input') input = h; }, registerCommand: (n, o) => { if (n === 'memory') command = o; } });
  assert.ok(input && command.handler && command.description);

  const notes = [];
  let editorArgs;
  let editorReply;
  let editor;
  const ctx = {
    mode: 'tui', hasUI: true, cwd: proj,
    ui: {
      notify: (m, t) => notes.push([m, t]),
      select: async (_t, opts) => opts[0],
      setEditorText: (t) => (editor = t),
      editor: async (title, prefill) => { editorArgs = [title, prefill]; return editorReply; },
    },
  };
  const ev = (text) => ({ type: 'input', text, source: 'interactive' });
  const file = path.join(proj, 'AGENTS.md');

  // secret: refused, nothing written, text restored
  assert.deepEqual(await input(ev('# key AKIAIOSFODNN7EXAMPLE'), ctx), { action: 'handled' });
  assert.ok(!fs.existsSync(file));
  assert.equal(editor, '# key AKIAIOSFODNN7EXAMPLE');
  assert.equal(notes.at(-1)[1], 'error');
  assert.match(notes.at(-1)[0], /looks like a secret/);

  // save, then exact duplicate is skipped
  await input(ev('# use pnpm'), ctx);
  await input(ev('# use pnpm'), ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), '## Notes\n\n- use pnpm\n');
  assert.match(notes.at(-1)[0], /Already in .*AGENTS\.md: use pnpm/);

  // /memory opens the file; edits are saved, unchanged/cancel are not
  editorReply = '## Notes\n\n- use pnpm\n- edited by hand\n';
  await command.handler('', ctx);
  assert.deepEqual(editorArgs, [file, '## Notes\n\n- use pnpm\n']);
  assert.equal(fs.readFileSync(file, 'utf8'), editorReply);
  assert.match(notes.at(-1)[0], /^Saved /);
  editorReply = undefined;
  await command.handler('', ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), '## Notes\n\n- use pnpm\n- edited by hand\n');
  assert.match(notes.at(-1)[0], /No changes saved/);

  // /memory undo removes the only note added in this session (the duplicate did not count)
  await command.handler('undo', ctx);
  assert.equal(fs.readFileSync(file, 'utf8'), '## Notes\n\n- edited by hand\n');
  await command.handler('undo', ctx);
  assert.match(notes.at(-1)[0], /No note to undo/);

  // undo refuses when the line was edited
  await input(ev('# second'), ctx);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('- second', '- second!'));
  await command.handler('undo', ctx);
  assert.match(notes.at(-1)[0], /Not undone/);
  assert.match(fs.readFileSync(file, 'utf8'), /- second!/);
  delete process.env.PI_CODING_AGENT_DIR;
  fs.rmSync(dir, { recursive: true });
});

// Runs fn once per way of marking a session unattended.
async function unattended(fn) {
  for (const [key, value] of [['PI_UNATTENDED', '1'], ['FM_TASK_ID', 'fix-login-k3']]) {
    process.env[key] = value;
    try { await fn(); } finally { delete process.env[key]; }
  }
}

test('unattended: a typed "# ..." message goes to the model without a dialog', { skip: !canStrip && 'needs --experimental-strip-types' }, () => unattended(async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'index.ts')).href);
  let handler;
  mod.default({ on: (e, h) => { if (e === 'input') handler = h; }, registerCommand: () => {} });
  const ctx = { mode: 'tui', hasUI: true, cwd: os.tmpdir(), ui: { select: () => assert.fail('no dialog') } };
  assert.deepEqual(await handler({ type: 'input', text: '# rebase first', source: 'interactive' }, ctx), { action: 'continue' });
}));
