'use strict';
// Follows literal `cd`s and variable assignments through one command line, so a
// segment is classified with the values and directory it will really run with.
//
// Rule of thumb: when unsure, resolve nothing. A variable is resolved only if
// every assignment to it in the command is literal (the segment is then checked
// against all of those values) and one of them has certainly run by that point.
const fs = require('node:fs');
const path = require('node:path');
const P = require('./paths.js');

const MAX_VARIANTS = 64;
const ASSIGN = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const REF = /\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g;
const OPENS = new Set(['if', 'while', 'until', '{']);
const CLOSES = new Set(['fi', 'done', '}']);
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', '!', 'time', 'command', 'builtin']);
// These can change any variable or directory behind our back: resolve nothing.
const OPAQUE = new Set(['eval', 'source', '.', 'trap', 'alias', 'case', 'select', 'function', 'coproc']);
const SETS_VARS = new Set(['declare', 'typeset', 'local', 'unset', 'read', 'mapfile', 'readarray', 'getopts', 'let', 'printf']);
const CD = new Set(['cd', 'pushd', 'popd']);
// The shell gives these a meaning of their own.
const SPECIAL = new Set(['HOME', 'PWD', 'OLDPWD', 'IFS', 'CDPATH']);

// Splits the leading shell keywords off a segment.
function leading(tokens) {
  const words = [];
  let i = 0;
  for (; i < tokens.length; i++) {
    if (!OPENS.has(tokens[i]) && !CLOSES.has(tokens[i]) && !KEYWORDS.has(tokens[i])) break;
    words.push(tokens[i]);
  }
  const rest = tokens.slice(i);
  if (rest[0] === 'for') words.push('for');
  return { words, rest };
}

const isLiteral = (w) => w !== '' && !/[\s\u0001\u0002]/.test(w) && !/[{}]/.test(w.replace(REF, ''));

// First pass: every value each variable is given anywhere in the command (null = not knowable).
function collect(parsed) {
  const values = new Map();
  const info = { values, opaque: parsed.definesFunction, movingCd: new Set() };
  const add = (name, v) => {
    if (SPECIAL.has(name)) info.opaque = true;
    if (v === null || !isLiteral(v)) values.set(name, null);
    else if (values.get(name) !== null) values.set(name, [...(values.get(name) || []), v]);
  };
  const scopes = [{ id: parsed, depth: 0 }];
  for (const e of parsed.events) {
    const top = scopes[scopes.length - 1];
    if (e.open) scopes.push({ id: e, depth: 0 });
    else if (e.close) scopes.pop();
    if (!e.seg) continue;
    const { words, rest } = leading(e.seg.tokens);
    for (const w of words) top.depth += OPENS.has(w) || w === 'for' ? 1 : CLOSES.has(w) ? -1 : 0;
    if (rest[0] === 'for') {
      if (rest[2] !== 'in' || rest.length < 4) add(rest[1], null);
      else for (const w of rest.slice(3)) add(rest[1], w);
      continue;
    }
    let i = 0;
    for (let m; (m = ASSIGN.exec(rest[i] || '')); i++) {
      // `IFS= read x` only lasts for that one command.
      if (i === 0 && SPECIAL.has(m[1]) && !rest.every((t) => ASSIGN.test(t)) && !rest.includes('cd')) continue;
      add(m[1], m[2] ? null : m[3]);
    }
    const cmd = rest[i];
    const args = rest.slice(i + 1);
    const changed = /^([A-Za-z_]\w*)(\[|\+\+|--|[-+*/%]=)/.exec(cmd || '');
    if (changed) add(changed[1], null);
    if (OPAQUE.has(cmd)) info.opaque = true;
    if (cmd === 'export' || cmd === 'readonly') {
      for (const a of args) { const m = ASSIGN.exec(a); if (m) add(m[1], m[2] ? null : m[3]); }
    }
    if (SETS_VARS.has(cmd) && (cmd !== 'printf' || args.some((a) => a.startsWith('-v')))) {
      for (const a of args) { const m = /^(?:-v)?([A-Za-z_]\w*)(?=$|[-+=[])/.exec(a); if (m) add(m[1], null); }
    }
    if (CD.has(cmd) && top.depth > 0) info.movingCd.add(top.id);
  }
  // `c=cd; $c /x`: a value that is itself a state-changing command.
  const changes = (v) => CD.has(v) || OPAQUE.has(v) || SETS_VARS.has(v) || v === 'export' || v === 'readonly';
  if ([...values.values()].some((vs) => vs && vs.some(changes))) info.opaque = true;
  return info;
}

const union = (a, b) => [...new Set([...a, ...b])];
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// Calls visit(seg, {tokens, redirects, substituted, forResolved}, ctx) once per possible
// combination of variable values and directory. ctx.cwdKnown says the directory is certain.
function walk(parsed, ctx, visit) {
  const info = collect(parsed);
  const fresh = (id, from) => ({
    id, vars: new Set(from.vars), dirs: from.dirs, branch: from.branch,
    known: from.known && !info.opaque && !info.movingCd.has(id),
    sure: true, // the next segment runs for certain
    pure: false, // the last segment cannot have failed
    chainVars: [], before: null, // what to undo when the current && chain ends
    blocks: [],
    start: { vars: new Set(from.vars), dirs: from.dirs, known: from.known }, // state when this statement began
  });
  const startDir = P.realish(ctx.cwd);
  const states = [fresh(parsed, { vars: [], dirs: [ctx.cwd], known: ctx.cwdKnown !== false, branch: ctx.branch })];

  const endChain = (st) => {
    for (const n of st.chainVars) st.vars.delete(n);
    st.chainVars = [];
    // `cd x; next`: when x may not exist, next may still run in the old directory.
    if (st.before) { st.dirs = union(st.before.dirs, st.dirs); st.known = st.known && st.before.known; }
    st.before = null;
    st.branch = null;
  };

  const lookup = (name, st, seen) => {
    if (name === 'PWD' && !info.opaque && st.known && st.dirs.length === 1) return isLiteral(st.dirs[0]) ? st.dirs : null;
    if (info.opaque || !st.vars.has(name) || seen.includes(name)) return null;
    const out = [];
    for (const v of info.values.get(name) || []) {
      const r = expand(v, st, [...seen, name]);
      // $HOME stays as is: the path helpers know it.
      if (!r || r.some((x) => /\$/.test(x.replace(/^(\$HOME|\$\{HOME\})(?=\/|$)/, '')))) return null;
      out.push(...r);
    }
    return out.length && out.length <= MAX_VARIANTS ? [...new Set(out)] : null;
  };
  // All values of a word, leaving variables we cannot resolve in place; null = too many.
  const expand = (word, st, seen = []) => {
    const b = bindings([word], st, seen);
    return b && b.map((m) => substitute(word, m));
  };
  const substitute = (word, m) => word.replace(REF, (all, a, b) => (m.has(a || b) ? m.get(a || b) : all));
  const bindings = (words, st, seen) => {
    let combos = [new Map()];
    const names = new Set();
    for (const w of words) for (const m of w.matchAll(REF)) names.add(m[1] || m[2]);
    for (const n of names) {
      const vals = lookup(n, st, seen);
      if (!vals) continue;
      if (combos.length * vals.length > MAX_VARIANTS) return null;
      combos = combos.flatMap((c) => vals.map((v) => new Map(c).set(n, v)));
    }
    return combos;
  };

  const setVar = (st, name) => {
    if (!st.vars.has(name) && !st.sure) st.chainVars.push(name);
    st.vars.add(name);
  };

  const changeDir = (st, args) => {
    const t = args.filter((a) => a !== '--' && a !== '-L' && a !== '-P');
    const targets = t.length === 0 ? ['~'] : t.length === 1 && t[0] !== '-' ? expand(t[0], st) : null;
    if (!targets || targets.some((x) => P.hasUnresolved(x) || /[*?[]/.test(x))) { st.known = false; return; }
    const dirs = union([], targets.flatMap((x) => st.dirs.map((d) => path.resolve(d, P.unlit(P.expandHome(x, ctx.home))))));
    if (dirs.length > MAX_VARIANTS) { st.known = false; return; }
    const exists = dirs.every(isDir);
    if ((!st.sure || !exists) && !st.before) st.before = { dirs: st.dirs, known: st.known };
    if (targets.every((x) => path.isAbsolute(P.expandHome(x, ctx.home)))) st.known = !info.opaque && !info.movingCd.has(st.id);
    st.dirs = dirs;
    st.pure = exists;
  };

  parsed.events.forEach((e, i) => {
    const st = states[states.length - 1];
    if (e.open) { states.push(fresh(e, st)); return; }
    if (e.close) { states.pop(); states[states.length - 1].pure = false; return; }
    if (e.sep) {
      if (e.sep === '&&') st.sure = st.sure && st.pure;
      else if (e.sep !== '|') {
        endChain(st);
        st.sure = e.sep !== '||';
        if (e.sep === '&') Object.assign(st, st.start, { known: st.known && st.start.known }); // the whole list ran in a subshell
        if (st.sure) st.start = { vars: new Set(st.vars), dirs: st.dirs, known: st.known };
      }
      st.pure = false;
      return;
    }
    const { seg } = e;
    const { words, rest } = leading(seg.tokens);
    for (const w of words) {
      if (OPENS.has(w) || w === 'for') st.blocks.push({ vars: new Set(st.vars), dirs: st.dirs });
      else if (['else', 'elif'].includes(w) || CLOSES.has(w)) {
        // What a block did may not have happened.
        const b = CLOSES.has(w) ? st.blocks.pop() : st.blocks[st.blocks.length - 1];
        if (b) { st.vars = new Set(b.vars); st.dirs = union(b.dirs, st.dirs); }
      }
    }

    // ---- classify ----
    const redirectTargets = seg.redirects.map((r) => r.target);
    const combos = bindings([...seg.tokens, ...redirectTargets], st, []);
    const forResolved = rest[0] === 'for' && !info.opaque && Boolean(info.values.get(rest[1]));
    const dirs = st.dirs.map((d) => P.realish(d));
    let branch = null;
    seg.variants = [];
    for (const m of combos || [new Map()]) {
      const tokens = seg.tokens.map((t) => substitute(t, m));
      seg.variants.push(tokens);
      const v = { tokens, redirects: seg.redirects.map((r) => ({ kind: r.kind, target: substitute(r.target, m) })), substituted: m.size > 0, forResolved };
      for (const cwd of dirs) {
        const c = Object.assign({}, ctx, { cwd, cwdKnown: st.known, moved: ctx.moved || cwd !== startDir, branch: st.branch });
        visit(seg, v, c);
        if (c.newBranch) branch = c.newBranch;
      }
    }

    // ---- apply its effect ----
    st.pure = false;
    const next = parsed.events[i + 1];
    if (rest[0] === 'for') { setVar(st, rest[1]); return; }
    if (seg.pipedFromPrev || (next && (next.sep === '|' || next.sep === '&'))) return; // runs in a subshell
    if (branch) st.branch = branch;
    const cmd = rest.slice(Math.max(0, rest.findIndex((t) => !ASSIGN.test(t))));
    if (rest.length && rest.every((t) => ASSIGN.test(t))) {
      for (const t of rest) setVar(st, ASSIGN.exec(t)[1]);
      st.pure = rest.every((t) => isLiteral(ASSIGN.exec(t)[3]));
    } else if (cmd[0] === 'export' || cmd[0] === 'readonly') {
      for (const t of cmd.slice(1)) { const m = ASSIGN.exec(t); if (m) setVar(st, m[1]); }
    } else if (cmd[0] === 'cd') changeDir(st, cmd.slice(1));
    else if (CD.has(cmd[0])) st.known = false;
  });
}

module.exports = { walk };
