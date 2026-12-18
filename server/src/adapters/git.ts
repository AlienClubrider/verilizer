// Git through its CLI: branches, diff against the default branch, and a worktree per environment.
import { execFile } from 'node:child_process';
import fs from 'node:fs';

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 120000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(stdout.trim());
    });
  });
}

export async function isRepo(path: string): Promise<boolean> {
  try { return (await git(path, ['rev-parse', '--is-inside-work-tree'])) === 'true'; } catch { return false; }
}

export async function repoRoot(path: string): Promise<string> {
  return git(path, ['rev-parse', '--show-toplevel']);
}

export async function localBranches(repo: string): Promise<string[]> {
  const out = await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  return out ? out.split('\n') : [];
}

export async function defaultBranch(repo: string): Promise<string> {
  try {
    const ref = await git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    const name = ref.replace(/^origin\//, '');
    if ((await localBranches(repo)).includes(name)) return name;
  } catch { /* no remote head */ }
  const branches = await localBranches(repo);
  for (const b of ['main', 'master', 'trunk', 'develop']) if (branches.includes(b)) return b;
  return (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])) || branches[0];
}

/** Files changed on `branch` since it left `base` (three-dot diff). */
export async function changedFiles(repo: string, base: string, branch: string): Promise<string[]> {
  if (base === branch) return [];
  const out = await git(repo, ['diff', '--name-only', `${base}...${branch}`]);
  return out ? out.split('\n') : [];
}

/** A detached worktree at the branch's commit, so a branch checked out by the user can still be used. */
export async function addWorktree(repo: string, path: string, branch: string): Promise<void> {
  if (fs.existsSync(path)) await removeWorktree(repo, path);
  await git(repo, ['worktree', 'add', '--detach', '--force', path, branch]);
  // images often run as a non-root user; with a private umask (077) checked-out files would be unreadable to it.
  // The worktree lives inside Verilizer's own 0700 home folder, so this exposes nothing.
  await new Promise<void>((resolve, reject) => execFile('chmod', ['-R', 'go+rX', path], (err) => (err ? reject(err) : resolve())));
}

export async function removeWorktree(repo: string, path: string): Promise<void> {
  try { await git(repo, ['worktree', 'remove', '--force', path]); } catch { /* not a worktree any more */ }
  fs.rmSync(path, { recursive: true, force: true });
  try { await git(repo, ['worktree', 'prune']); } catch { /* fine */ }
}
