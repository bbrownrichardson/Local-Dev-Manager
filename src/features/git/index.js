const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

// All git calls pass arguments as an array (no shell), so file names, branch
// names and commit messages are never interpreted as shell syntax.
// protocol.ext.allow=never blocks the ext:: transport, which can run commands.
const GIT_BASE_ARGS = ['-c', 'protocol.ext.allow=never', '-c', 'core.quotePath=false'];

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', [...GIT_BASE_ARGS, ...args], {
    cwd, encoding: 'utf-8', timeout: opts.timeout || 5000, env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
}

/** Run git, return trimmed stdout or null on failure. */
function gitExec(cwd, args, opts) {
  try { return runGit(cwd, args, opts).trim(); } catch (_) { return null; }
}

/** Run git, return stdout or throw an Error carrying git's stderr. */
function gitRun(cwd, args, opts) {
  try { return runGit(cwd, args, opts); } catch (e) {
    const err = new Error(((e.stderr || '') + '').trim() || e.message);
    throw err;
  }
}

/** Branch names must pass git's own validation (also rejects leading "-"). */
function isValidBranchName(cwd, name) {
  if (typeof name !== 'string' || !name || name.startsWith('-')) return false;
  return gitExec(cwd, ['check-ref-format', '--branch', name]) !== null;
}

/**
 * Resolve a repo-relative path and make sure it stays inside the repo.
 * Returns the absolute path, or null if it escapes (e.g. "../../etc").
 */
function resolveInRepo(cwd, filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  const root = path.resolve(cwd);
  const full = path.resolve(root, filePath);
  if (full !== root && !full.startsWith(root + path.sep)) return null;
  return full;
}

/** Parse `git status --porcelain -z` (paths are raw, never quoted). */
function parsePorcelainZ(out) {
  const entries = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const ix = rec[0], wt = rec[1], fp = rec.substring(3);
    entries.push({ ix, wt, path: fp });
    // Renames/copies are followed by the original path as its own field.
    if (ix === 'R' || ix === 'C' || wt === 'R' || wt === 'C') i++;
  }
  return entries;
}

function gitGetFullStatus(cwd) {
  console.log('[git] gitGetFullStatus start, cwd:', cwd);
  if (!cwd) return { error: 'No path provided' };

  // Check for .git — also check parent dirs (submodule/worktree)
  try {
    runGit(cwd, ['rev-parse', '--git-dir'], { timeout: 2000 });
  } catch (e) {
    console.log('[git] not a git repo:', cwd);
    return { error: 'Not a git repository' };
  }

  try {
    // Detect if repo has any commits (fresh init = no HEAD)
    let hasCommits = false;
    try {
      runGit(cwd, ['rev-parse', 'HEAD'], { timeout: 2000 });
      hasCommits = true;
    } catch (_) {}

    const branch = hasCommits
      ? (gitExec(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown')
      : (gitExec(cwd, ['symbolic-ref', '--short', 'HEAD']) || 'main');

    let statusOut = '';
    try { statusOut = runGit(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']); } catch (_) {}
    const stashOut = hasCommits ? (gitExec(cwd, ['stash', 'list']) || '') : '';
    const logOut = hasCommits ? (gitExec(cwd, ['log', '--format=%h||%s||%an||%ar', '-15']) || '') : '';
    const branchListOut = gitExec(cwd, ['branch', '--no-color', '--format=%(refname:short)']) || '';

    // Check if any remote exists at all
    const remoteListOut = gitExec(cwd, ['remote']) || '';
    const hasAnyRemote = remoteListOut.trim().length > 0;

    // Remote tracking — often fails, that's ok
    let ahead = 0, behind = 0, tracking = null;
    if (hasCommits && hasAnyRemote) {
      try {
        tracking = runGit(cwd, ['rev-parse', '--abbrev-ref', '@{upstream}'], { timeout: 2000 }).trim();
      } catch (_) {}
      if (tracking) {
        const counts = gitExec(cwd, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
        if (counts) {
          const parts = counts.split('\t').map(Number);
          ahead = parts[0] || 0;
          behind = parts[1] || 0;
        }
      }
    }

    // Parse status
    const staged = [];
    const unstaged = [];
    const untracked = [];
    const conflicts = [];
    for (const { ix, wt, path: fp } of parsePorcelainZ(statusOut)) {
      if (ix === 'U' || wt === 'U') { conflicts.push(fp); unstaged.push({ path: fp, status: 'conflict' }); continue; }
      if (ix === '?' && wt === '?') { untracked.push(fp); continue; }
      if (ix !== ' ' && ix !== '?') {
        staged.push({ path: fp, status: ix === 'A' ? 'A' : ix === 'D' ? 'D' : ix === 'R' ? 'R' : ix === 'C' ? 'C' : 'M' });
      }
      if (wt !== ' ' && wt !== '?') {
        unstaged.push({ path: fp, status: wt === 'D' ? 'D' : 'M' });
      }
    }

    const stashCount = stashOut ? stashOut.split('\n').filter(Boolean).length : 0;

    const commits = logOut.split('\n').filter(Boolean).map(line => {
      const p = line.split('||');
      return { hash: p[0] || '', message: p[1] || '', author: p[2] || '', date: p[3] || '' };
    });

    const branches = branchListOut.split('\n').map(b => b.trim()).filter(Boolean);

    // Get remote URL for commit links (only if a remote exists)
    let remoteUrl = null;
    if (hasAnyRemote) {
      const rawRemote = gitExec(cwd, ['remote', 'get-url', 'origin']);
      if (rawRemote) {
        remoteUrl = rawRemote
          .replace(/^git@([^:]+):/, 'https://$1/')
          .replace(/\.git$/, '');
        if (!/^https?:\/\//i.test(remoteUrl)) remoteUrl = null;
      }
    }

    return { branch, ahead, behind, staged, unstaged, untracked, conflicts, stashCount, commits, branches, hasRemote: hasAnyRemote, hasTracking: !!tracking, hasCommits, remoteUrl };
  } catch (e) {
    return { error: e.message || 'Git status failed' };
  }
}

function gitGetDiff(cwd, filePath, staged) {
  const full = resolveInRepo(cwd, filePath);
  if (!full) return '(invalid path)';
  const args = staged ? ['diff', '--cached', '--', filePath] : ['diff', '--', filePath];
  const diff = gitExec(cwd, args);
  if (diff) return diff;
  // For untracked files, show the file content
  if (!staged) {
    try {
      const content = fs.readFileSync(full, 'utf-8');
      return content.length > 10000 ? content.substring(0, 10000) + '\n... (truncated)' : content;
    } catch (_) { return '(unable to read file)'; }
  }
  return '(no diff available)';
}

module.exports = {
  gitExec,
  gitRun,
  isValidBranchName,
  resolveInRepo,
  parsePorcelainZ,
  gitGetFullStatus,
  gitGetDiff
};
