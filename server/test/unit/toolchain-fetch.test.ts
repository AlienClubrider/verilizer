// Verilizer fetches what a recording needs by itself: its own mise when there is none (checked against the pinned
// checksum, kept in its home), and a Python with pytest for a Python project with no .venv. Fakes for the network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureOwnMise, misePlatform, ownMiseEnv } from '../../src/adapters/mise-download.js';
import { Mise, type ToolProvider } from '../../src/adapters/mise.js';
import { RecorderVenvs, type PythonEnvs } from '../../src/adapters/recorder-venv.js';
import { Verilizer } from '../../src/app/verilizer.js';
import { Wizualizer } from '../../src/app/wizualizer.js';
import { Docker } from '../../src/adapters/docker.js';
import type { WizOptions, WizRecorder } from '../../src/adapters/wiz.js';

let tmp = '';
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-fetch-')); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('mise is named for each machine Verilizer ships for', () => {
  assert.equal(misePlatform('darwin', 'arm64'), 'macos-arm64');
  assert.equal(misePlatform('darwin', 'x64'), 'macos-x64');
  assert.equal(misePlatform('linux', 'x64'), 'linux-x64');
  assert.equal(misePlatform('linux', 'arm64'), 'linux-arm64');
  assert.equal(misePlatform('win32', 'x64'), null);
});

test('a mise download that does not match the pinned checksum is refused and not kept', async () => {
  const home = path.join(tmp, 'bad');
  const r = await ensureOwnMise(home, undefined, async () => Buffer.from('not mise'), 'linux-x64');
  assert.ok('problem' in r);
  assert.match(r.problem, /did not match its checksum/);
  assert.equal(fs.existsSync(path.join(home, 'tools', 'mise', 'bin', 'mise')), false);
});

test('a failed mise download says to check the connection; an unknown machine says to install mise', async () => {
  const r = await ensureOwnMise(path.join(tmp, 'off'), undefined, async () => { throw new Error('offline'); }, 'linux-x64');
  assert.ok('problem' in r && /could not download mise \(offline\)/.test(r.problem));
  const u = await ensureOwnMise(path.join(tmp, 'off'), undefined, async () => Buffer.from(''), null);
  assert.ok('problem' in u && /install mise/.test(u.problem));
});

test('with no mise of the user, Mise fetches its own and keeps all its files in Verilizer\'s home', async () => {
  const home = path.join(tmp, 'own');
  const bin = path.join(home, 'tools', 'mise', 'bin', 'mise');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  // a stand-in mise that answers `env --json` with the settings it was started with
  fs.writeFileSync(bin, '#!/bin/sh\nif [ "$1" = env ]; then printf \'{"PATH":"/x/bin","DATA":"%s","TRACK":"%s"}\' "$MISE_DATA_DIR" "$DO_NOT_TRACK"; fi\n', { mode: 0o755 });
  let fetched = 0;
  const mise = new Mise(null, home, async (h) => { fetched++; return ensureOwnMise(h); });
  const p = await mise.provide(['python@3.13']);
  assert.ok('env' in p, JSON.stringify(p));
  assert.equal(fetched, 1);
  assert.equal(p.env.DATA, ownMiseEnv(home).MISE_DATA_DIR);
  assert.ok(p.env.DATA.startsWith(home));
  assert.equal(p.env.TRACK, '1');
});

test('a Python project with no .venv records on the Python Verilizer provides', async () => {
  const repoDir = path.join(tmp, 'calc');
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'calc.py'), 'def add(a, b):\n    return a + b\n');
  const sh = (args: string[]) => execFileSync('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args]);
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
  sh(['add', '-A']); sh(['commit', '-qm', 'base']);
  sh(['checkout', '-qb', 'feat/sum']);
  fs.writeFileSync(path.join(repoDir, 'calc.py'), 'def add(a, b):\n    return b + a\n');
  sh(['commit', '-qam', 'sum']); sh(['checkout', '-q', 'main']);
  const verilizer = new Verilizer({
    docker: new Docker({ unconfined: false }), home: path.join(tmp, 'vhome'), edgeScript: '', flociImage: '', edgeImage: '', shimDir: null,
    startShim: async () => {}, secrets: () => undefined,
  }, async () => {});
  const repoId = (await verilizer.addRepo(repoDir)).id;
  const pythons: Array<string | undefined> = [];
  const keys: string[] = [];
  const recorder: WizRecorder = {
    async list(_cwd, o: WizOptions) { pythons.push(o.python); return { code: 0, output: '', ids: ['tests/test_calc.py::test_add'] }; },
    async run(_cwd, _id, o) {
      pythons.push(o.python);
      fs.writeFileSync(path.join(o.out!, 'a.html'), 'x');
      fs.writeFileSync(path.join(o.out!, 'a.json'), JSON.stringify({ meta: { outcome: 'passed' }, coverage: { files: {} } }));
      return { code: 0, output: 'a.html', html: 'a.html' };
    },
  };
  const pythonEnvs: PythonEnvs = { async ensure(key) { keys.push(key); return { python: '/verilizer/venv/bin/python' }; } };
  const wiz = new Wizualizer({ home: path.join(tmp, 'vhome'), recorder, repo: (id) => verilizer.repo(id), pythonEnvs });
  await wiz.putTest(repoId, { branch: 'feat/sum', path: 'tests/test_calc.py', content: 'from calc import add\ndef test_add():\n    assert add(1, 2) == 3\n' });
  const run = await wiz.startRun(repoId, { branch: 'feat/sum' });
  await wiz.idle();
  const done = wiz.getRun(repoId, run.id);
  assert.equal(done.state, 'finished', done.error);
  assert.equal(done.tests[0].outcome, 'passed');
  assert.deepEqual(pythons, ['/verilizer/venv/bin/python', '/verilizer/venv/bin/python']);
  assert.deepEqual(keys, [`${fs.realpathSync(repoDir)}\0.`]);
});

test('with no Python on the machine and none to be had, the recording says why', async () => {
  const none: ToolProvider = { async provide() { return { problem: 'mise could not install python@3.13: offline' }; } };
  const venvs = new RecorderVenvs(path.join(tmp, 'nopy'), () => null, none, 'python@3.13');
  const r = await venvs.ensure('k', tmp);
  assert.ok('problem' in r);
  assert.match(r.problem, /No Python 3\.12\+ .*offline/);
});
