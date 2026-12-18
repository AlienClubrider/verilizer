// A Java Wizualizer run gets the JDK and Maven/Gradle the repo asks for from the tool provider (mise), and a
// missing provider says what to install. Fake recorder and provider; a real temp git repo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Verilizer } from '../../src/app/verilizer.js';
import { RECORDER_PYTHON, Wizualizer } from '../../src/app/wizualizer.js';
import { Docker } from '../../src/adapters/docker.js';
import type { WizOptions, WizRecorder } from '../../src/adapters/wiz.js';
import { MISE_MISSING, type Provided, type ToolProvider } from '../../src/adapters/mise.js';

let tmp = '';
let repoDir = '';
let verilizer: Verilizer;
let repoId = "";
const seen: Array<{ cwd: string; env?: Record<string, string> }> = [];
const asked: string[][] = [];

const recorder: WizRecorder = {
  async list(cwd, o: WizOptions) {
    seen.push({ cwd, env: o.env });
    return { code: 0, output: 'com.example.pay.FeeVerilizerTest#charges', ids: ['com.example.pay.FeeVerilizerTest#charges'] };
  },
  async run(cwd, id, o) {
    const name = 'fee.html';
    fs.writeFileSync(path.join(o.out!, name), '<p>x</p>');
    fs.writeFileSync(path.join(o.out!, 'fee.json'), JSON.stringify({ meta: { outcome: 'passed' }, coverage: { files: { 'src/main/java/com/example/pay/Fee.java': { 3: 'ran' } } } }));
    return { code: 0, output: name, html: name };
  },
};

const tools = (answer: (specs: string[]) => Provided): ToolProvider => ({
  async provide(specs) { asked.push(specs); return answer(specs); },
});

const sh = (args: string[]) => execFileSync('git', ['-C', repoDir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args]);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-wizjava-'));
  repoDir = path.join(tmp, 'ledger');
  const mod = path.join(repoDir, 'payments');
  fs.mkdirSync(path.join(mod, 'src/main/java/com/example/pay'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'pom.xml'), '<project><packaging>pom</packaging><properties><maven.compiler.release>17</maven.compiler.release></properties><modules><module>payments</module></modules></project>');
  fs.writeFileSync(path.join(mod, 'pom.xml'), '<project><artifactId>payments</artifactId></project>');
  fs.writeFileSync(path.join(mod, 'src/main/java/com/example/pay/Fee.java'), 'package com.example.pay;\nclass Fee {\n  int of(int c) { return c; }\n}\n');
  execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
  sh(['add', '-A']); sh(['commit', '-qm', 'base']);
  sh(['checkout', '-qb', 'feat/fee']);
  fs.writeFileSync(path.join(mod, 'src/main/java/com/example/pay/Fee.java'), 'package com.example.pay;\nclass Fee {\n  int of(int c) { return c + 1; }\n}\n');
  sh(['commit', '-qam', 'fee']);
  sh(['checkout', '-q', 'main']);
  verilizer = new Verilizer({
    docker: new Docker({ unconfined: false }), home: path.join(tmp, 'home'), edgeScript: '', flociImage: '', edgeImage: '', shimDir: null,
    startShim: async () => {}, secrets: () => undefined,
  }, async () => {});
  repoId = (await verilizer.addRepo(repoDir)).id;
});

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const TEST = 'payments/src/test/java/com/example/pay/FeeVerilizerTest.java';

test('a Java run records with the JDK and Maven mise provides for the repo', async () => {
  const home = path.join(tmp, 'home');
  const wiz = new Wizualizer({
    home, recorder, repo: (id) => verilizer.repo(id),
    tools: tools(() => ({ env: { JAVA_HOME: '/mise/java/temurin-17', PATH: '/mise/maven/bin:/mise/java/temurin-17/bin:/usr/bin' }, homes: { 'java@temurin-17': '/mise/java/temurin-17' } })),
  });
  const repo = verilizer.repo(repoId);
  await wiz.putTest(repo.id, { branch: 'feat/fee', path: TEST, content: 'class FeeVerilizerTest { @Test void charges() {} }' });
  const run = await wiz.startRun(repo.id, { branch: 'feat/fee' });
  await wiz.idle();
  const done = wiz.getRun(repo.id, run.id);
  assert.equal(done.state, 'finished', done.error);
  assert.deepEqual(asked.at(-1), ['java@temurin-17', 'maven@3.9']);
  assert.equal(seen.at(-1)!.env!.JAVA_HOME, '/mise/java/temurin-17');
  assert.equal(path.basename(seen.at(-1)!.cwd), 'payments');
  assert.match(done.toolchains![0].text, /^Maven 3\.9 on JDK 17 \(pom\.xml \(maven\.compiler\.release\)\), module payments of the build in \.$/);
  assert.equal(done.tests[0].outcome, 'passed');
  assert.deepEqual(done.tests[0].lines, { 'payments/src/main/java/com/example/pay/Fee.java': { 3: 'ran' } });
  const log = fs.readFileSync(path.join(home, 'wizualizer', repo.id, 'runs', run.id, 'logs', 'toolchain-payments.log'), 'utf8');
  assert.match(log, /JAVA_HOME=\/mise\/java\/temurin-17/);
});

test('without mise the run says what to install instead of using whatever JDK is around', async () => {
  const wiz = new Wizualizer({ home: path.join(tmp, 'home'), recorder, repo: (id) => verilizer.repo(id), tools: tools(() => ({ problem: MISE_MISSING })) });
  const repo = verilizer.repo(repoId);
  const before = seen.length;
  const run = await wiz.startRun(repo.id, { branch: 'feat/fee' });
  await wiz.idle();
  const done = wiz.getRun(repo.id, run.id);
  assert.equal(done.tests[0].outcome, 'error');
  assert.match(done.tests[0].message!, /Maven 3\.9 on JDK 17 .*need mise .*curl https:\/\/mise\.run \| sh.*brew install mise/);
  assert.equal(seen.length, before, 'wiz never ran');
});

test('with no Python 3.12+ on the machine, mise provides one for the built-in recorder too', async () => {
  const wiz = new Wizualizer({
    home: path.join(tmp, 'home'), recorder: { ...recorder, needsPython: () => true }, repo: (id) => verilizer.repo(id),
    tools: tools(() => ({ env: { JAVA_HOME: '/mise/java/temurin-17', PATH: '/mise/python/bin:/usr/bin' }, homes: {} })),
  });
  const run = await wiz.startRun(repoId, { branch: 'feat/fee' });
  await wiz.idle();
  assert.equal(wiz.getRun(repoId, run.id).state, 'finished');
  assert.deepEqual(asked.at(-1), ['java@temurin-17', 'maven@3.9', RECORDER_PYTHON]);
});
