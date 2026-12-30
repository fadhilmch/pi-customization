'use strict';
// Glue between the pure classifier and Pi's UI: mode state, session allow-list,
// confirmation prompt. Kept free of Pi imports so it can be unit-tested.
const os = require('node:os');
const path = require('node:path');
const { classifyToolCall } = require('./classify.js');
const { spawnSync } = require('node:child_process');
const { loadConfig, MODES, modeName } = require('./config.js');
const { appendDecision, readDecisions, formatLog, formatTest } = require('./decision-log.js');

const ALLOW_ONCE = 'Allow once';
const ALLOW_SESSION = 'Allow for this session';
const DENY = 'Deny';
const STATUS_KEY = 'auto-mode';
const CYCLE = ['auto', 'ask']; // not yolo: that takes a deliberate command

function createState(overrides = {}) {
  return Object.assign({
    mode: 'auto',
    config: null,
    configCwd: null,
    modeFromUser: false, // true once the user switched mode at runtime
    beforeYolo: 'auto', // the mode /yolo goes back to
    sessionAllow: new Set(),
    home: os.homedir(),
    env: process.env,
    logRoot: null, // temp dir override (tests)
    logFile: null,
  }, overrides);
}

// Running as a worker with nobody at the keyboard: set by the user or an orchestrator.
function isUnattended(env) {
  return env.PI_UNATTENDED === '1' || Boolean(env.FM_TASK_ID);
}

function ensureConfig(state, cwd) {
  if (state.config && state.configCwd === cwd) return state.config;
  state.config = loadConfig({ cwd, home: state.home });
  state.configCwd = cwd;
  if (!state.modeFromUser) state.mode = state.config.mode;
  return state.config;
}

function statusText(mode, unattended) {
  if (mode === 'off') return `⚠ YOLO: no prompts${unattended ? ' (unattended)' : ''}`;
  const text = mode === 'auto' ? '⏵⏵ auto mode' : '⏸ ask mode (confirm all)';
  return unattended ? `${text} (unattended: blocks instead of asking)` : text;
}

function nextMode(mode) {
  return CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length];
}

// Current git branch of cwd, or null (not a repo, detached HEAD). state.branch overrides it (tests).
function currentBranch(state, cwd) {
  if (state.branch !== undefined) return state.branch;
  try {
    const r = spawnSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd, encoding: 'utf8', timeout: 2000 });
    return r.status === 0 ? r.stdout.trim() || null : null;
  } catch { return null; }
}

// Read-only git query, or null when it fails. Never refreshes the index or runs an fsmonitor hook.
function gitQuery(dir, args) {
  try {
    const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: dir, encoding: 'utf8', timeout: 2000, env: Object.assign({}, process.env, { GIT_OPTIONAL_LOCKS: '0' }) });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch { return null; }
}

function parseModeArg(arg) {
  const raw = String(arg || '').trim();
  const a = raw.toLowerCase();
  if (!a) return { cycle: true };
  let m = /^log(?:\s+(\S+))?$/.exec(a);
  if (m) {
    const n = m[1] === undefined ? 20 : Number(m[1]);
    if (!Number.isInteger(n) || n < 1) return { error: 'Usage: /auto log [n]' };
    return { log: Math.min(n, 500) };
  }
  m = /^test\s+([\s\S]+)$/i.exec(raw);
  if (m) {
    let body = m[1].trim();
    let tool = 'bash';
    const f = /^(write|edit)\s+([\s\S]+)$/i.exec(body);
    if (f) { tool = f[1].toLowerCase(); body = f[2].trim(); }
    const w = /^(["'])([\s\S]*)\1$/.exec(body);
    if (w) body = w[2];
    return body ? { test: { tool, text: body } } : { error: 'Usage: /auto test "<command>" | /auto test write <path>' };
  }
  if (a === 'test') return { error: 'Usage: /auto test "<command>" | /auto test write <path>' };
  if (MODES.includes(modeName(a))) return { mode: modeName(a) };
  if (a === 'status') return { status: true };
  return { error: `Unknown mode "${a}". Use: /auto [auto|ask|yolo|status|log [n]|test "<cmd>"]` };
}

function showStatus(state, ctx) {
  if (ctx && ctx.ui && typeof ctx.ui.setStatus === 'function') ctx.ui.setStatus(STATUS_KEY, statusText(state.mode, isUnattended(state.env)));
}

// `/yolo` toggles; `/yolo on` and `/yolo off` say which. Returns the mode to switch to, or null for anything else.
function yoloTarget(state, arg) {
  const a = String(arg || '').trim().toLowerCase();
  if (!['', 'on', 'off'].includes(a)) return null;
  const on = a ? a === 'on' : state.mode !== 'off';
  return on ? 'off' : state.mode === 'off' ? state.beforeYolo : state.mode;
}

const YOLO_NOTE = 'YOLO on: nothing asks. Still blocked: deleting or re-permissioning /, ~ and system folders, formatting disks, fork bombs, and your own deny rules. Review with /auto log';

function setMode(state, mode, ctx, { notify = true } = {}) {
  if (mode === 'off' && state.mode !== 'off') state.beforeYolo = state.mode;
  state.mode = mode;
  state.modeFromUser = true;
  showStatus(state, ctx);
  if (notify && ctx && ctx.ui && typeof ctx.ui.notify === 'function') {
    const note = mode === 'auto' ? 'auto mode: risky actions ask, the rest run freely'
      : mode === 'ask' ? 'ask mode: every bash/write/edit asks'
        : YOLO_NOTE;
    ctx.ui.notify(note, mode === 'off' ? 'warning' : 'info');
  }
}

function preview(toolName, input) {
  const i = input || {};
  let text;
  if (typeof i.command === 'string') text = i.command;
  else if (i.path || i.file_path) text = `${toolName} ${i.path || i.file_path}`;
  else text = toolName;
  text = text.trim();
  return text.length > 400 ? text.slice(0, 397) + '...' : text;
}

// Why each kind of finding matters, for people who do not know the rule names.
const RISKS = {
  'git-push': 'publishes commits to the remote',
  'git-push-risky': 'can overwrite or delete work on the remote, or change a shared branch',
  'branch-guard': 'changes a protected branch directly',
  'git-reset-hard': 'uncommitted changes are lost for good',
  'git-discard': 'uncommitted changes in those files are lost for good',
  'git-clean': 'untracked files are not recoverable',
  'git-rebase': 'replaces existing commits; a later push may need --force',
  'rm-recursive': 'deleted files are not recoverable',
  'rm-force-glob': 'deleted files are not recoverable',
  'find-delete': 'deleted files are not recoverable',
  'write-outside-cwd': 'changes files that do not belong to this project',
  'path-unknown': 'the target is only known when it runs, so it could be any file',
  uncertain: 'part of this command could not be checked',
  'sensitive-read': 'secrets would become visible to the model',
  'secret-fetch': 'the secret would become visible to the model or be written to disk',
  'sensitive-write': 'may expose or break credentials',
  'protected-write': 'changes automation or tool settings that run with your permissions',
  'gh-api-write': 'changes something on GitHub',
  'network-write': 'sends data to another machine',
  remote: 'reaches another machine',
  'pipe-to-shell': 'runs code nobody has reviewed',
  publish: 'makes a release public',
  'yolo-launch': 'the new agent would run everything without asking anyone',
  sudo: 'runs with administrator rights',
  'kill-broad': 'may stop processes that are not ours',
};
const MAX_SHOWN = 4;

// One entry per distinct reason: what, why it is risky, and which part of a longer command it is.
function explain(findings, command) {
  const whole = String(command || '').replace(/\s+/g, ' ').trim();
  const seen = new Set();
  const lines = [];
  for (const f of findings) {
    if (seen.has(f.reason)) continue;
    seen.add(f.reason);
    if (seen.size > MAX_SHOWN) continue;
    lines.push(`- ${f.reason}${RISKS[f.id] ? `\n    Risk: ${RISKS[f.id]}` : ''}`);
    if (f.part && f.part !== whole) lines.push(`    In: ${f.part.length > 160 ? f.part.slice(0, 157) + '...' : f.part}`);
  }
  if (seen.size > MAX_SHOWN) lines.push(`- and ${seen.size - MAX_SHOWN} more`);
  return lines.join('\n');
}

function promptTitle(event, decision) {
  const covers = [...new Set(decision.findings.map((f) => f.covers).filter(Boolean))];
  return `${decision.severity === 'high' ? '⚠ ' : ''}Auto mode: ${decision.reason.length > 200 ? decision.reason.slice(0, 197) + '...' : decision.reason}\n\n`
    + (decision.findings.length ? `${explain(decision.findings, event.input && event.input.command)}\n` : '')
    + (covers.length ? `\n"${ALLOW_SESSION}" covers ${covers.join('; ')}. Force pushes and protected branches still ask.\n` : '')
    + `\n  ${preview(event.toolName, event.input)}\n`;
}

function classifyWith(state, cwd, toolName, input) {
  return classifyToolCall(toolName, input, {
    cwd, mode: state.mode, config: state.config, home: state.home, env: state.env, tmpRoots: state.tmpRoots, unattended: isUnattended(state.env),
    git: state.mode === 'off' ? undefined : gitQuery, // yolo decides nothing with it, so skip the lookups
    currentBranch: (dir) => currentBranch(state, dir ? path.resolve(cwd, dir) : cwd),
  });
}

// Prints via the UI, or to stdout in print mode (no UI).
function say(ctx, text) {
  if (ctx && ctx.hasUI !== false && ctx.ui && typeof ctx.ui.notify === 'function') ctx.ui.notify(text, 'info');
  else console.log(text);
}

function showLog(state, ctx, n) {
  say(ctx, formatLog(readDecisions(state, ctx, n)));
}

// Dry run: classify only, execute nothing.
function runTest(state, ctx, { tool, text }) {
  const cwd = (ctx && ctx.cwd) || process.cwd();
  ensureConfig(state, cwd);
  const input = tool === 'bash' ? { command: text } : { path: text, content: '' };
  say(ctx, formatTest(tool, input, classifyWith(state, cwd, tool, input), state.mode === 'off' ? 'yolo' : state.mode));
}

// Returns undefined to allow, or {block:true, reason} to block (Pi tool_call result).
async function gate(event, ctx, state) {
  const cwd = ctx.cwd || process.cwd();
  ensureConfig(state, cwd);
  const decision = classifyWith(state, cwd, event.toolName, event.input);
  const record = (outcome) => appendDecision(state, ctx, event.toolName, event.input, decision, outcome);

  if (decision.action === 'allow') { record(decision.findings.length ? 'allowed (yolo)' : null); return undefined; }

  if (decision.action === 'deny') {
    record(null);
    return {
      block: true,
      reason: `Blocked by auto-mode (never allowed): ${decision.reason}. Do not retry this; pick a safer approach or ask the user to do it manually.`,
    };
  }

  // ask
  if (isUnattended(state.env)) {
    record('blocked (unattended)');
    return {
      block: true,
      reason: `Blocked by auto-mode: this needs a person's approval and this session is unattended, so nobody can give it.\nRefused:\n${explain(decision.findings, event.input && event.input.command)}\n`
        + 'Do not retry it or look for a way around it. Continue with the work you can do safely without it, and report to your supervisor that this step needs approval, quoting the exact command.',
    };
  }

  // Some approvals are only ever for one call (force pushes, protected branches, unresolved delete targets).
  const once = decision.findings.some((f) => f.once);
  if (!once && decision.signatures.length && decision.signatures.every((s) => state.sessionAllow.has(s))) { record('allowed (session rule)'); return undefined; }

  if (!ctx.hasUI) {
    record('blocked (no UI)');
    return {
      block: true,
      reason: `Blocked by auto-mode: needs user confirmation but no UI is available (${decision.reason}).`,
    };
  }

  let choice;
  try {
    choice = await ctx.ui.select(promptTitle(event, decision), once ? [ALLOW_ONCE, DENY] : [ALLOW_ONCE, ALLOW_SESSION, DENY]);
  } catch {
    choice = undefined;
  }
  if (choice === ALLOW_ONCE) { record('allowed once'); return undefined; }
  if (choice === ALLOW_SESSION && !once) {
    for (const s of decision.signatures) state.sessionAllow.add(s);
    record('allowed for session');
    return undefined;
  }
  record('denied');
  return {
    block: true,
    reason: `The user declined this action (${decision.reason}). Do not retry it as-is; adapt your plan, use a safer alternative, or ask the user how to proceed.`,
  };
}

module.exports = {
  createState, ensureConfig, isUnattended, gate, showLog, runTest, setMode, yoloTarget, YOLO_NOTE, nextMode, parseModeArg, showStatus, statusText, preview,
  ALLOW_ONCE, ALLOW_SESSION, DENY, STATUS_KEY,
};
