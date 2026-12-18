// Thin HTTP test of the Wizualizer routes on a temp git repo, with a fake recorder in place of the wiz CLI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApi } from '../../src/adapters/http/api.js';
import { Verilizer } from '../../src/app/verilizer.js';
import { Wizualizer } from '../../src/app/wizualizer.js';
import { Docker } from '../../src/adapters/docker.js';
import type { WizRecorder } from '../../src/adapters/wiz.js';

let server: Server;
let base = '';
let tmp = '';
let repoDir = '';
let wiz: Wizualizer;
const calls: string[] = [];

const fake: WizRecorder = {
  async list(cwd) {
    calls.push(`list ${path.basename(cwd)}`);
    const ids: string[] = [];
    const t = path.join(cwd, 'tests');
    for (const f of fs.existsSync(t) ? fs.readdirSync(t) : []) {
      for (const m of fs.readFileSync(path.join(t, f), 'utf8').matchAll(/^def (test_\w+)/gm)) ids.push(`tests/${f}::${m[1]}`);
    }
    return { code: 0, output: ids.join('\n'), ids };
  },
  async run(cwd, id, o) {
    calls.push(`run ${id} base=${o.base}`);
    const name = id.replace(/[^\w.-]+/g, '_') + '.html';
    // the worktree must hold the branch's code and the temporary test
    assert.ok(fs.readFileSync(path.join(cwd, 'stock.py'), 'utf8').includes('limit'));
    const fails = id.endsWith('test_too_many');
    fs.writeFileSync(path.join(o.out!, name), `<!doctype html><title>wiz</title><p>${id}</p>`);
    fs.writeFileSync(path.join(o.out!, name.replace(/\.html$/, '.json')), JSON.stringify({
      meta: { outcome: fails ? 'failed' : 'passed', message: fails ? 'AssertionError' : '', focus: 'stock.py:3' },
      coverage: { files: { 'stock.py': fails ? { 4: 'ran', 5: 'not_run' } : { 4: 'ran', 5: 'ran' } } },
    }));
    return { code: fails ? 1 : 0, output: `test ${fails ? 'failed' : 'passed'}\n${o.out}/${name}`, html: name };
  },
};

const sh = (args: string[]) => execFileSync('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args]);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-wiz-'));
  repoDir = path.join(tmp, 'shop');
  fs.mkdirSync(path.join(repoDir, 'inventory'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'inventory', 'requirements.txt'), 'flask\n');
  fs.writeFileSync(path.join(repoDir, 'inventory', 'stock.py'), 'def reserve(qty):\n    return qty\n');
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
  sh(['add', '-A']); sh(['commit', '-qm', 'base']);
  sh(['checkout', '-qb', 'feat/limit']);
  fs.writeFileSync(path.join(repoDir, 'inventory', 'stock.py'), 'def reserve(qty):\n    # limit\n    if qty > 5:\n        raise ValueError("too many")\n    return qty\n');
  sh(['commit', '-qam', 'limit']);
  sh(['checkout', '-q', 'main']);
  const home = path.join(tmp, 'home');
  const verilizer = new Verilizer({
    docker: new Docker({ unconfined: false }), home, edgeScript: '', flociImage: '', edgeImage: '', shimDir: null,
    startShim: async () => {}, secrets: () => undefined,
  }, async () => {});
  await verilizer.addRepo(repoDir);
  wiz = new Wizualizer({ home, recorder: fake, repo: (id) => verilizer.repo(id) });
  server = createApi(verilizer, null, wiz);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(base + p, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* html */ }
  return { status: r.status, body: parsed, headers: r.headers };
};
const B = encodeURIComponent('feat/limit');
const TEST = 'def test_small():\n    pass\n\ndef test_too_many():\n    assert False\n';

test('temporary tests: add, list, refuse bad paths and tracked files, remove', async () => {
  assert.deepEqual((await call('GET', `/api/repos/shop/wizualizer/tests?branch=${B}`)).body, []);
  const add = await call('PUT', '/api/repos/shop/wizualizer/tests', { branch: 'feat/limit', path: 'inventory/tests/test_reserve.py', content: TEST });
  assert.equal(add.status, 200);
  assert.equal(add.body.language, 'python');
  assert.equal(add.body.replaced, false);
  const again = await call('PUT', '/api/repos/shop/wizualizer/tests', { branch: 'feat/limit', path: 'inventory/tests/test_reserve.py', content: TEST });
  assert.equal(again.body.replaced, true);
  assert.equal((await call('PUT', '/api/repos/shop/wizualizer/tests', { branch: 'feat/limit', path: 'inventory/stock.py', content: 'x' })).status, 400);
  assert.equal((await call('PUT', '/api/repos/shop/wizualizer/tests', { branch: 'nope', path: 'tests/test_a.py', content: 'x' })).status, 404);
  sh(['checkout', '-q', 'feat/limit']);
  fs.mkdirSync(path.join(repoDir, 'tests'));
  fs.writeFileSync(path.join(repoDir, 'tests', 'test_real.py'), 'def test_x(): pass\n');
  sh(['add', '-A']); sh(['commit', '-qm', 'a real test']);
  sh(['checkout', '-q', 'main']);
  const tracked = await call('PUT', '/api/repos/shop/wizualizer/tests', { branch: 'feat/limit', path: 'tests/test_real.py', content: 'x' });
  assert.equal(tracked.status, 409);
  assert.match(tracked.body.error, /already a file/);
  await call('PUT', '/api/repos/shop/wizualizer/tests', { branch: 'feat/limit', path: 'tests/test_extra.py', content: 'def test_y(): pass\n' });
  assert.deepEqual((await call('GET', `/api/repos/shop/wizualizer/tests?branch=${B}`)).body.map((t: any) => t.path), ['inventory/tests/test_reserve.py', 'tests/test_extra.py']);
  assert.equal((await call('DELETE', `/api/repos/shop/wizualizer/tests?branch=${B}&path=tests/test_extra.py`)).status, 200);
  assert.equal((await call('DELETE', `/api/repos/shop/wizualizer/tests?branch=${B}&path=tests/test_extra.py`)).status, 404);
  // nothing was written into the repo
  assert.equal(execFileSync('git', ['-C', repoDir, 'status', '--porcelain']).toString(), '');
});

test('a run records each temporary test and serves its page sandboxed', async () => {
  assert.equal((await call('POST', '/api/repos/shop/wizualizer/runs', { branch: 'main' })).status, 400, 'no tests on main');
  const start = await call('POST', '/api/repos/shop/wizualizer/runs', { branch: 'feat/limit' });
  assert.equal(start.status, 202);
  assert.equal(start.body.state, 'running');
  assert.deepEqual(start.body.changedFiles, ['inventory/stock.py']);
  await wiz.idle();
  const run = (await call('GET', `/api/repos/shop/wizualizer/runs/${start.body.id}`)).body;
  assert.equal(run.state, 'finished');
  assert.equal(run.base, 'main');
  assert.deepEqual(run.tests.map((t: any) => [t.id, t.outcome]), [['tests/test_reserve.py::test_small', 'passed'], ['tests/test_reserve.py::test_too_many', 'failed']]);
  assert.deepEqual(run.tests[0].lines, { 'inventory/stock.py': { 4: 'ran', 5: 'ran' } });
  assert.equal(run.tests[0].focus, 'inventory/stock.py:3');
  assert.deepEqual(run.summary, { tests: 2, passed: 1, failed: 1, changedLines: { ran: 2, notRun: 0, measured: 2 } });
  assert.ok(calls.includes('list inventory'));
  assert.ok(calls.includes('run tests/test_reserve.py::test_small base=main'));

  const list = (await call('GET', `/api/repos/shop/wizualizer/runs?branch=${B}`)).body;
  assert.equal(list.length, 1);
  assert.equal(list[0].tests[0].lines, undefined, 'the list has no per-line detail');
  assert.deepEqual((await call('GET', '/api/repos/shop/wizualizer/runs?branch=main')).body, []);

  const page = await call('GET', `/api/repos/shop/wizualizer/runs/${run.id}/pages/${run.tests[0].html}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type')!, /text\/html/);
  assert.match(page.headers.get('content-security-policy')!, /sandbox allow-scripts/);
  assert.match(page.body, /test_small/);
  assert.equal((await call('GET', `/api/repos/shop/wizualizer/runs/${run.id}/pages/..%2Frun.json`)).status, 404);
  assert.equal((await call('GET', '/api/repos/shop/wizualizer/runs/nope')).status, 404);

  // the throwaway worktree is gone, and the repo is untouched
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'home', 'worktrees')), []);
  assert.equal(execFileSync('git', ['-C', repoDir, 'status', '--porcelain']).toString(), '');
  assert.equal(execFileSync('git', ['-C', repoDir, 'worktree', 'list']).toString().trim().split('\n').length, 1);
});

test('only the named tests run', async () => {
  const start = await call('POST', '/api/repos/shop/wizualizer/runs', { branch: 'feat/limit', tests: ['tests/test_reserve.py::test_small'] });
  await wiz.idle();
  const run = (await call('GET', `/api/repos/shop/wizualizer/runs/${start.body.id}`)).body;
  assert.deepEqual(run.tests.map((t: any) => t.id), ['tests/test_reserve.py::test_small']);
  assert.equal((await call('GET', `/api/repos/shop/wizualizer/runs?branch=${B}`)).body[0].id, run.id, 'newest first');
});
