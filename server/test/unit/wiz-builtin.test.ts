// The recorder ships inside Verilizer: WizCli runs it on a Python 3.12+ (the repo's .venv, then one on the PATH it was
// given, e.g. mise's, then the machine's) with the recorder folder on PYTHONPATH, and says plainly when there is none.
// A stand-in recorder package and stand-in pythons (shell scripts that hand over to the real python3).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PYTHON_MISSING, WIZ_MISSING, WizCli, builtInRecorderDir, findPython } from '../../src/adapters/wiz.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-wizbuiltin-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const realPython = findPython({}, process.env.PATH);
const skip = realPython ? false : 'no Python 3.12+ on this machine';

const app = path.join(tmp, 'app');
fs.mkdirSync(path.join(app, 'recorder', 'wizualizer'), { recursive: true });
fs.writeFileSync(path.join(app, 'recorder', 'wizualizer', '__init__.py'), '');
fs.writeFileSync(path.join(app, 'recorder', 'wizualizer', 'cli.py'), [
  'import os, sys',
  'def main():',
  '    print("which=" + os.environ.get("WHICH", ""))',
  '    print("args=" + " ".join(sys.argv[1:]))',
  '    print("pythonpath=" + os.environ.get("PYTHONPATH", ""))',
  '    print("tests/test_a.py::test_a")',
  '    return 0',
].join('\n') + '\n');

/** A python3 in its own folder that runs the real one and says which it was; `old` ones fail the 3.12 check. */
function fakePython(name: string, old = false): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'python3');
  fs.writeFileSync(p, old ? '#!/bin/sh\necho False\n' : `#!/bin/sh\nWHICH=${name} exec ${realPython} "$@"\n`, { mode: 0o755 });
  return p;
}

test('finds the recorder that ships with Verilizer', () => {
  assert.equal(builtInRecorderDir(app), path.join(app, 'recorder'));
  assert.equal(builtInRecorderDir(tmp), null);
  // the real one in this repo
  assert.ok(builtInRecorderDir(path.resolve(import.meta.dirname, '..', '..', '..', '..')));
});

test('runs the built-in recorder on the repo .venv, with the recorder on PYTHONPATH', { skip }, async () => {
  const cli = new WizCli(null, { dir: path.join(app, 'recorder'), hostPython: () => fakePython('host') });
  const r = await cli.list(tmp, { python: fakePython('venv') });
  assert.equal(r.code, 0, r.output);
  assert.match(r.output, /which=venv/);
  assert.match(r.output, /args=list --python /);
  assert.match(r.output, new RegExp(`pythonpath=${path.join(app, 'recorder')}`));
  assert.deepEqual(r.ids, ['tests/test_a.py::test_a']);
  assert.equal(cli.needsPython(), false);
});

test('a .venv below 3.12 falls back to the Python on the given PATH (mise), then the machine one', { skip }, async () => {
  const cli = new WizCli(null, { dir: path.join(app, 'recorder'), hostPython: () => fakePython('host') });
  const mise = path.dirname(fakePython('mise'));
  const r1 = await cli.list(tmp, { python: fakePython('oldvenv', true), env: { PATH: `${mise}:/nowhere` } });
  assert.match(r1.output, /which=mise/);
  const r2 = await cli.list(tmp, { python: fakePython('oldvenv', true) });
  assert.match(r2.output, /which=host/);
});

test('with no Python 3.12+ anywhere it asks for one, and says it needs one provided', async () => {
  const cli = new WizCli(null, { dir: path.join(app, 'recorder'), hostPython: () => null });
  assert.equal(cli.needsPython(), true);
  const r = await cli.list(tmp, {});
  assert.equal(r.code, 127);
  assert.equal(r.output, PYTHON_MISSING);
  assert.doesNotMatch(PYTHON_MISSING, /install (wiz|wizualizer)|uv tool|pipx/i);
});

test('a missing recorder folder says to update Verilizer, not to install anything else', async () => {
  const r = await new WizCli(null, { dir: null, hostPython: () => '/usr/bin/python3' }).list(tmp, {});
  assert.equal(r.output, WIZ_MISSING);
  assert.match(WIZ_MISSING, /verilizer update/);
});

test('VERILIZER_WIZ still overrides with an outside wiz', async () => {
  const bin = path.join(tmp, 'wiz');
  fs.writeFileSync(bin, '#!/bin/sh\necho "outside $1"\n', { mode: 0o755 });
  const cli = new WizCli(bin, { dir: path.join(app, 'recorder'), hostPython: () => null });
  assert.equal(cli.needsPython(), false);
  const r = await cli.list(tmp, {});
  assert.equal(r.output, 'outside list');
});
