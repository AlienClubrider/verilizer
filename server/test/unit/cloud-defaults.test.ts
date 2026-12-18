import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloudDefaults } from '../../src/domain/cloud-defaults.js';
import { parseConfig } from '../../src/domain/config.js';
import { Environment, type Runtime } from '../../src/app/environment.js';

const yaml = (env: string) => `
version: 1
services:
  orders:
    path: orders
    image: orders:latest
    port: 8081
    env: { ${env} }
`;

function envFor(serviceEnv: string): Record<string, string> {
  const r = parseConfig(yaml(serviceEnv));
  assert.ok(r.ok, JSON.stringify(r.errors));
  const e = new Environment('t--main', { id: 't', path: '/nowhere' }, 'main', { home: '/nowhere', secrets: () => undefined } as unknown as Runtime);
  e.config = r.config;
  return e.serviceEnv('orders');
}

test('Spring Cloud AWS gets the same floci endpoint as AWS_ENDPOINT_URL, plus path-style S3', () => {
  const d = cloudDefaults('http://aws:4566', 'us-east-1');
  assert.equal(d.SPRING_CLOUD_AWS_ENDPOINT, d.AWS_ENDPOINT_URL);
  assert.equal(d.SPRING_CLOUD_AWS_S3_PATH_STYLE_ACCESS_ENABLED, 'true');
});

test('every service container gets the AWS and Spring defaults without being asked', () => {
  const env = envFor('FOO: bar');
  assert.equal(env.AWS_ENDPOINT_URL, 'http://aws:4566');
  assert.equal(env.SPRING_CLOUD_AWS_ENDPOINT, 'http://aws:4566');
  assert.equal(env.SPRING_CLOUD_AWS_S3_PATH_STYLE_ACCESS_ENABLED, 'true');
  assert.equal(env.AWS_REGION, 'us-east-1');
  assert.equal(env.AWS_ACCESS_KEY_ID, 'test');
  assert.equal(env.FOO, 'bar');
});

test('a value set in verilizer.yaml wins over a default', () => {
  const env = envFor('SPRING_CLOUD_AWS_ENDPOINT: "http://elsewhere:4566", SPRING_CLOUD_AWS_S3_PATH_STYLE_ACCESS_ENABLED: "false", AWS_REGION: eu-west-1');
  assert.equal(env.SPRING_CLOUD_AWS_ENDPOINT, 'http://elsewhere:4566');
  assert.equal(env.SPRING_CLOUD_AWS_S3_PATH_STYLE_ACCESS_ENABLED, 'false');
  assert.equal(env.AWS_REGION, 'eu-west-1');
  assert.equal(env.AWS_ENDPOINT_URL, 'http://aws:4566');
});
