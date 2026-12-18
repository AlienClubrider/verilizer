// Stopping Verilizer during a Wizualizer recording ends the recorder too: wiz and the test process it started.
// Uses the real WizCli adapter with a stand-in `wiz` script that starts a long-running child, like pytest.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Verilizer } from '../../src/app/verilizer.js';
import { Wizualizer } from '../../src/app/wizualizer.js';
import { Docker } from '../../src/adapters/docker.js';
import { WizCli } from '../../src/adapters/wiz.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-wizstop-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (what: string, ok: () => boolean, ms = 10000) => {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('stopping the Wizualizer during a recording ends wiz and the test process it started', async () => {
  const repoDir = path.join(tmp, 'shop');
  const pids = path.join(tmp, 'pids');
  fs.mkdirSync(pids);
  fs.mkdirSync(repoDir);
  fs.writeFileSync(path.join(repoDir, 'requirements.txt'), 'pytest\n');
  const sh = (args: string[]) => execFileSync('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args]);
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
  sh(['add', '-A']); sh(['commit', '-qm', 'base']);

  // `wiz list` prints one test; `wiz run` starts a child that would run for five minutes, then waits on it
  const bin = path.join(tmp, 'wiz');
  fs.writeFileSync(bin, [
    '#!/bin/sh',
    'if [ "$1" = list ]; then echo "tests/test_a.py::test_a"; exit 0; fi',
    `sleep 300 & echo $! > ${pids}/child`,
    `echo $$ > ${pids}/wiz`,
    'wait',
  ].join('\n') + '\n', { mode: 0o755 });

  const home = path.join(tmp, 'home');
  const verilizer = new Verilizer({
    docker: new Docker({ unconfined: false }), home, edgeScript: '', flociImage: '', edgeImage: '', shimDir: null,
    startShim: async () => {}, secrets: () => undefined,
  }, async () => {});
  await verilizer.addRepo(repoDir);
  const wiz = new Wizualizer({ home, recorder: new WizCli(bin), repo: (id) => verilizer.repo(id) });
  await wiz.putTest('shop', { branch: 'main', path: 'tests/test_a.py', content: 'def test_a():\n    pass\n' });
  const run = await wiz.startRun('shop', { branch: 'main' });

  await until('the recorder to start', () => fs.existsSync(path.join(pids, 'child')) && fs.existsSync(path.join(pids, 'wiz')));
  const wizPid = Number(fs.readFileSync(path.join(pids, 'wiz'), 'utf8'));
  const childPid = Number(fs.readFileSync(path.join(pids, 'child'), 'utf8'));
  assert.ok(alive(wizPid) && alive(childPid));

  await wiz.stop();

  await until('wiz and its child to end', () => !alive(wizPid) && !alive(childPid), 8000);
  const saved = wiz.getRun('shop', run.id);
  assert.equal(saved.state, 'failed');
  assert.match(saved.error ?? '', /stopped during this run/);
  await assert.rejects(wiz.startRun('shop', { branch: 'main' }), /Verilizer is stopping/);
  assert.deepEqual(fs.readdirSync(path.join(home, 'worktrees')), [], 'the run worktree is removed');
});
