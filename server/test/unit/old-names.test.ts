// Set-ups from before the rename to Verilizer (verify.yaml, .verify/, VERIFY_*) keep working.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFileName, parseConfig } from '../../src/domain/config.js';
import { withOldNames } from '../../src/main.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const yaml = fs.readFileSync(path.join(repoRoot, 'examples/shop/verilizer.yaml'), 'utf8').replace(/^scenarios:.*$/m, '');

test('a folder with only verify.yaml uses it; verilizer.yaml wins when both exist', () => {
  assert.equal(configFileName((n) => n === 'verify.yaml'), 'verify.yaml');
  assert.equal(configFileName(() => true), 'verilizer.yaml');
  assert.equal(configFileName(() => false), 'verilizer.yaml');
});

test('scenarios default to the folder that matches the config file name', () => {
  const old = parseConfig(yaml, 'verify.yaml');
  const now = parseConfig(yaml);
  assert.ok(old.ok && now.ok);
  assert.equal(old.config.scenarios, '.verify/scenarios');
  assert.equal(now.config.scenarios, '.verilizer/scenarios');
});

test('VERIFY_* settings count when the VERILIZER_* one is not set', () => {
  const env = withOldNames({ VERIFY_PORT: '9000', VERIFY_HOME: '/old', VERILIZER_HOME: '/new' });
  assert.equal(env.VERILIZER_PORT, '9000');
  assert.equal(env.VERILIZER_HOME, '/new');
});
