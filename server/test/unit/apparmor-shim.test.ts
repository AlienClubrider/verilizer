// Thin adapter test: the shim against a fake Docker API on a unix socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppArmorShim, addUnconfined, isContainerCreate } from '../../src/adapters/apparmor-shim.js';

test('only container creates are rewritten, and only the AppArmor option is added', () => {
  assert.ok(isContainerCreate('POST', '/v1.47/containers/create?name=x'));
  assert.ok(isContainerCreate('POST', '/containers/create'));
  assert.ok(!isContainerCreate('POST', '/v1.47/containers/abc/start'));
  assert.ok(!isContainerCreate('GET', '/containers/create'));
  const out = JSON.parse(addUnconfined(Buffer.from(JSON.stringify({ Image: 'pg', HostConfig: { SecurityOpt: ['label=disable', 'apparmor=x'], Memory: 5 } }))).toString());
  assert.deepEqual(out, { Image: 'pg', HostConfig: { SecurityOpt: ['label=disable', 'apparmor=unconfined'], Memory: 5 } });
  assert.deepEqual(JSON.parse(addUnconfined(Buffer.from('{"Image":"a"}')).toString()), { Image: 'a', HostConfig: { SecurityOpt: ['apparmor=unconfined'] } });
});

test('the shim forwards to the target socket, rewrites creates, and its socket is private', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verilizer-shim-'));
  const target = path.join(dir, 'docker.sock');
  const seen: { method?: string; url?: string; body: string }[] = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => { seen.push({ method: req.method, url: req.url, body }); res.writeHead(201, { 'content-type': 'application/json' }); res.end('{"Id":"abc"}'); });
  });
  await new Promise<void>((r) => fake.listen(target, () => r()));
  const shim = new AppArmorShim(path.join(dir, 'shim', 'docker.sock'), target);
  await shim.start();
  try {
    assert.equal(fs.statSync(shim.socketPath).mode & 0o777, 0o600);
    const call = (method: string, p: string, body?: string) => new Promise<string>((resolve, reject) => {
      const req = http.request({ socketPath: shim.socketPath, method, path: p, headers: { 'content-type': 'application/json' } }, (res) => {
        let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve(`${res.statusCode} ${t}`));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(await call('POST', '/v1.47/containers/create?name=db', '{"Image":"postgres"}'), '201 {"Id":"abc"}');
    assert.equal(await call('GET', '/v1.47/containers/json'), '201 {"Id":"abc"}');
    assert.deepEqual(JSON.parse(seen[0].body).HostConfig.SecurityOpt, ['apparmor=unconfined']);
    assert.equal(seen[1].body, '');
  } finally {
    await shim.stop();
    fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(shim.socketPath), false);
});
