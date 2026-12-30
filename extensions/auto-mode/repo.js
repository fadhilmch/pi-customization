'use strict';
// Which git repository a directory belongs to, read from .git on disk (no git process).
// A `.git` file alone proves nothing: anyone can write one. A linked worktree only counts
// when the repository's own .git/worktrees/<id>/gitdir points back at it.
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return null; } };
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

function findRoot(dir) {
  for (let cur = real(dir); cur; cur = path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    if (path.dirname(cur) === cur) break;
  }
  return null;
}

// The repository's shared .git directory for a checkout root, or null when it cannot be verified.
function commonDir(root) {
  const dotGit = path.join(root, '.git');
  let st;
  try { st = fs.lstatSync(dotGit); } catch { return null; }
  if (st.isDirectory()) return real(dotGit);
  if (!st.isFile()) return null; // a symlinked .git could point at any repository
  const m = /^gitdir: (.+)$/.exec(read(dotGit) || '');
  const gitDir = m && real(path.resolve(root, m[1]));
  const common = gitDir && read(path.join(gitDir, 'commondir'));
  const commonReal = common && real(path.resolve(gitDir, common));
  if (!commonReal || path.dirname(gitDir) !== path.join(commonReal, 'worktrees')) return null;
  const back = read(path.join(gitDir, 'gitdir'));
  return back && real(path.resolve(gitDir, back)) === real(dotGit) ? commonReal : null;
}

// Identity of the repository holding dir (shared by its worktrees), or null.
function repoId(dir) {
  const root = findRoot(dir);
  return root && commonDir(root);
}

// The same project directory in the repository's other worktrees.
function siblingWorktrees(cwd) {
  const root = findRoot(cwd);
  const common = root && commonDir(root);
  if (!common) return [];
  const roots = path.basename(common) === '.git' ? [path.dirname(common)] : [];
  let ids = [];
  try { ids = fs.readdirSync(path.join(common, 'worktrees')); } catch { /* none */ }
  for (const id of ids) {
    const dir = path.join(common, 'worktrees', id);
    const back = read(path.join(dir, 'gitdir'));
    const wt = back && real(path.dirname(path.resolve(dir, back)));
    if (wt && commonDir(wt) === common) roots.push(wt);
  }
  const sub = path.relative(root, real(cwd));
  return [...new Set(roots)].filter((r) => r !== root).map((r) => path.join(r, sub));
}

module.exports = { findRoot, commonDir, repoId, siblingWorktrees };
