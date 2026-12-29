'use strict';
// Quote-aware shell splitter. Not a full parser: it splits a command line into
// simple-command "segments" (tokens + redirects), extracts $(...), `...` and
// <(...) bodies as extra segments, skips heredoc bodies, and reports anything
// it could not analyse with confidence in `uncertain`.
// `events` is the same input in execution order, for scope.js: {seg}, {sep},
// {open} and {close} (a subshell or substitution).

const MAX_LEN = 8000;
const SUB = '\u0001'; // marker appended to a token containing a command substitution
const PSUB = '\u0002'; // marker for process substitution <(...) / >(...)
// A `$` or backtick the shell will NOT expand ('...', \$, a trailing $). A plain `$` in a token is a real expansion.
const LIT_DOLLAR = '\u0003';
const LIT_TICK = '\u0004';
const lit = (ch) => (ch === '$' ? LIT_DOLLAR : ch === '`' ? LIT_TICK : ch);
const unlit = (s) => String(s).replace(/\u0003/g, '$').replace(/\u0004/g, '`');

function newSeg() {
  return { tokens: [], redirects: [], raw: '', heredocs: [], pipedFromPrev: false, prevSeg: null, fromSub: false };
}

function parseShell(command) {
  const out = { segments: [], events: [], uncertain: [], definesFunction: false, heredocLen: 0 };
  const s = String(command == null ? '' : command);
  scan(s, 0, null, out, 0);
  // Heredoc bodies are data (a file being written, a script on stdin), so they do not count.
  if (s.length - out.heredocLen > MAX_LEN) out.uncertain.push('very long command');
  return out;
}

// $((a + $(cmd))) is arithmetic: only a nested $(cmd) runs anything. Anything fancier than this
// pattern is scanned as commands, which leans to asking.
const ARITHMETIC = /\$\(\((?:[^()$`'"\\;\n]|\$\w+|\$\{\w+\}|\$\([^()$`'"\\]*\))*\)\)/y;

// A $(...), `...` or <(...) body: runs in its own subshell.
function scanSub(s, start, closer, out, depth) {
  ARITHMETIC.lastIndex = start - 2;
  const arith = closer === ')' && ARITHMETIC.exec(s);
  if (arith) {
    for (let i = s.indexOf('$(', start); i >= 0 && i < ARITHMETIC.lastIndex; i = s.indexOf('$(', i + 2)) scanSub(s, i + 2, ')', out, depth);
    return start - 2 + arith[0].length;
  }
  out.events.push({ open: true });
  const end = scan(s, start, closer, out, depth);
  out.events.push({ close: true });
  return end;
}

// $'...' body starting at `start`. Only whitespace and quote escapes ($'\t', $'\n')
// are decoded; \x, \u, octal and \c could spell a hidden command, so they return null.
const ANSI_C_ESCAPES = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };
function ansiC(s, start) {
  let text = '';
  for (let i = start; i < s.length; i++) {
    if (s[i] === "'") return { text, end: i + 1 };
    if (s[i] !== '\\') { text += lit(s[i]); continue; }
    const e = ANSI_C_ESCAPES[s[i + 1]];
    if (e === undefined) return null;
    text += e;
    i++;
  }
  return null;
}

// What may follow a `$` that starts an expansion; anything else leaves the `$` literal (as in "s/x$/y/").
const EXPANDS = /[A-Za-z0-9_{(@*#?$!-]/;

// Returns the index just after the closer (or end of input); -1 if closer missing.
function scan(s, start, closer, out, depth) {
  let i = start;
  let seg = newSeg();
  let tok = null;
  let inS = false;
  let inD = false;
  let pending = null; // {kind:'write'|'read'|'heredoc'|'herestring'}
  const heredocs = []; // pending heredocs awaiting a newline
  let parenDepth = 0;
  let sepBefore = '';
  let lastSeg = null;
  seg.fromSub = depth > 0;

  const flushTok = () => {
    if (tok === null) return;
    const t = tok;
    tok = null;
    if (pending) {
      const p = pending;
      pending = null;
      if (p.kind === 'heredoc') {
        const h = { delim: t.replace(/[\u0001\u0002]/g, ''), strip: p.strip, seg };
        heredocs.push(h);
        seg.heredocs.push(h.delim);
      } else if (p.kind === 'write' || p.kind === 'read') {
        seg.redirects.push({ kind: p.kind, target: t });
      }
      return;
    }
    seg.tokens.push(t);
  };
  const endSeg = (sep, inGroup = false) => {
    flushTok();
    pending = null;
    if (seg.tokens.length || seg.redirects.length) {
      seg.pipedFromPrev = sepBefore === '|';
      seg.prevSeg = lastSeg;
      out.segments.push(seg);
      out.events.push({ seg });
      lastSeg = seg;
    }
    seg = newSeg();
    seg.fromSub = depth > 0;
    sepBefore = sep;
    if (sep === '(') out.events.push({ open: true });
    else if (sep === ')' && inGroup) out.events.push({ close: true });
    else if (sep) out.events.push({ sep });
  };
  const tadd = (ch) => { tok = (tok === null ? '' : tok) + ch; };
  const radd = (ch) => { seg.raw += ch; };

  while (i < s.length) {
    const c = s[i];
    if (inS) {
      radd(c);
      if (c === "'") inS = false; else tadd(lit(c));
      i++;
      continue;
    }
    if (c === '\\') {
      const n = s[i + 1];
      if (n === undefined) { i++; continue; }
      if (n === '\n') { radd(' '); i += 2; continue; }
      if (inD && !'$`"\\'.includes(n)) { radd(c); tadd(c); i++; continue; }
      radd(c + n); tadd(lit(n)); i += 2;
      continue;
    }
    if (inD) {
      if (c === '"') { inD = false; radd(c); i++; continue; }
      if (c === '$' && s[i + 1] === '(') {
        const r = scanSub(s, i + 2, ')', out, depth + 1);
        if (r < 0) return s.length;
        radd('$(…)'); tadd(SUB); i = r; continue;
      }
      if (c === '`') {
        const r = scanSub(s, i + 1, '`', out, depth + 1);
        if (r < 0) return s.length;
        radd('`…`'); tadd(SUB); i = r; continue;
      }
      radd(c); tadd(c === '$' && !EXPANDS.test(s[i + 1] || '') ? LIT_DOLLAR : c); i++;
      continue;
    }
    // Unquoted context
    if (c === "'") { inS = true; if (tok === null) tok = ''; radd(c); i++; continue; }
    if (c === '"') { inD = true; if (tok === null) tok = ''; radd(c); i++; continue; }
    if (c === '$' && s[i + 1] === "'") {
      const r = ansiC(s, i + 2);
      if (!r) { out.uncertain.push("ANSI-C quoting $'...'"); radd(c); tadd(c); i++; continue; }
      radd(s.slice(i, r.end)); tadd(r.text); i = r.end; continue;
    }
    if (c === '$' && s[i + 1] === '(') {
      const r = scanSub(s, i + 2, ')', out, depth + 1);
      if (r < 0) return s.length;
      radd('$(…)'); tadd(SUB); i = r; continue;
    }
    if (c === '`') {
      if (closer === '`') { endSeg(''); return i + 1; }
      const r = scanSub(s, i + 1, '`', out, depth + 1);
      if (r < 0) return s.length;
      radd('`…`'); tadd(SUB); i = r; continue;
    }
    if ((c === '<' || c === '>') && s[i + 1] === '(') {
      const r = scanSub(s, i + 2, ')', out, depth + 1);
      if (r < 0) return s.length;
      radd(c + '(…)'); tadd(PSUB); i = r; continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { flushTok(); radd(' '); i++; continue; }
    if (c === '\n') {
      flushTok();
      if (heredocs.length) {
        let pos = i + 1;
        for (const h of heredocs) {
          let found = false;
          while (pos <= s.length) {
            let nl = s.indexOf('\n', pos);
            if (nl < 0) nl = s.length;
            let line = s.slice(pos, nl);
            if (line.endsWith('\r')) line = line.slice(0, -1);
            if (h.strip) line = line.replace(/^\t+/, '');
            pos = nl + 1;
            if (line === h.delim) { found = true; break; }
            if (nl >= s.length) break;
          }
          if (!found) out.uncertain.push('unterminated heredoc');
        }
        heredocs.length = 0;
        out.heredocLen += Math.min(pos, s.length) - i;
        i = Math.min(pos, s.length);
        endSeg('\n');
        continue;
      }
      endSeg('\n'); radd(' '); i++;
      continue;
    }
    if (c === '#' && tok === null) {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (c === ';') { endSeg(';'); i++; continue; }
    if (c === '|') {
      if (s[i + 1] === '|') { endSeg('||'); i += 2; }
      else if (s[i + 1] === '&') { endSeg('|'); i += 2; }
      else { endSeg('|'); i++; }
      continue;
    }
    if (c === '&') {
      if (s[i + 1] === '&') { endSeg('&&'); i += 2; continue; }
      if (s[i + 1] === '>') {
        flushTok();
        i += 2; if (s[i] === '>') i++;
        pending = { kind: 'write' };
        radd('&>');
        continue;
      }
      endSeg('&'); i++;
      continue;
    }
    if (c === '(') {
      if (/^\s*\)/.test(s.slice(i + 1, i + 20))) out.definesFunction = true;
      parenDepth++; endSeg('('); i++; continue;
    }
    if (c === ')') {
      if (closer === ')' && parenDepth === 0) { endSeg(''); return i + 1; }
      endSeg(')', parenDepth > 0); i++;
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (c === '>' || c === '<') {
      // fd prefix such as 2> : drop a purely numeric pending token
      if (tok !== null && /^\d+$/.test(tok)) tok = null; else flushTok();
      let op = c;
      if (c === '>' && (s[i + 1] === '>' || s[i + 1] === '|')) { op += s[i + 1]; i++; }
      else if (c === '<' && s[i + 1] === '<') {
        op = '<<'; i++;
        if (s[i + 1] === '<') { op = '<<<'; i++; }
        else if (s[i + 1] === '-') { op = '<<-'; i++; }
      }
      i++;
      radd(op);
      if (s[i] === '&' && (op === '>' || op === '<')) {
        // fd duplication such as >&2, 2>&1, >&-
        i++;
        let w = '';
        while (i < s.length && /[0-9-]/.test(s[i])) { w += s[i]; i++; }
        if (w === '') pending = { kind: op === '>' ? 'write' : 'read' };
        continue;
      }
      if (op === '<<' || op === '<<-') pending = { kind: 'heredoc', strip: op === '<<-' };
      else if (op === '<<<') pending = { kind: 'herestring' };
      else if (op === '<') pending = { kind: 'read' };
      else pending = { kind: 'write' };
      continue;
    }
    radd(c); tadd(c === '$' && s[i + 1] !== '"' && !EXPANDS.test(s[i + 1] || '') ? LIT_DOLLAR : c); i++;
  }
  if (closer) { out.uncertain.push('unterminated substitution'); endSeg(''); return -1; }
  if (inS || inD) out.uncertain.push('unbalanced quotes');
  if (heredocs.length) out.uncertain.push('unterminated heredoc');
  endSeg('');
  return s.length;
}

module.exports = { parseShell, unlit, SUB, PSUB };
