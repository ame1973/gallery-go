import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { withTestOperatorLock } from '../e2e/operator-serialization.mjs';
import { testOperator } from '../e2e/test-operator.ts';

const origin = 'https://127.0.0.1:4318';
const secret = () => randomBytes(24).toString('base64url');

test('test operators serialize work and release their lock after failure', async () => {
  const password = secret();
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 4 }, () =>
      withTestOperatorLock(origin, password, async () => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(15);
        active -= 1;
      }),
    ),
  );
  assert.equal(peak, 1);
  await assert.rejects(
    withTestOperatorLock(origin, password, async () => {
      throw new Error('injected failure');
    }),
    /injected failure/,
  );
  assert.equal(await withTestOperatorLock(origin, password, async () => 'released'), 'released');
});

test('operator locking coordinates separate worker processes', { timeout: 10_000 }, async () => {
  const password = secret();
  const moduleURL = new URL('../e2e/operator-serialization.mjs', import.meta.url).href;
  const script = `
    import { once } from 'node:events';
    import { withTestOperatorLock } from ${JSON.stringify(moduleURL)};
    const [origin, password] = process.argv.slice(1);
    await withTestOperatorLock(origin, password, async () => {
      process.stdout.write('locked\\n');
      await once(process.stdin, 'data');
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, origin, password], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  try {
    const [chunk] = await once(child.stdout, 'data');
    assert.match(String(chunk), /^locked\n/);
    let entered = false;
    const waiting = withTestOperatorLock(origin, password, async () => {
      entered = true;
    });
    await delay(50);
    assert.equal(entered, false);
    child.stdin.end('release');
    const [code, signal] = await exited;
    assert.equal(code, 0);
    assert.equal(signal, null);
    await waiting;
    assert.equal(entered, true);
  } finally {
    child.stdin.end();
  }
});

test('operator lock is released after an abrupt worker exit', { timeout: 10_000 }, async () => {
  const password = secret();
  const moduleURL = new URL('../e2e/operator-serialization.mjs', import.meta.url).href;
  const script = `
    import { withTestOperatorLock } from ${JSON.stringify(moduleURL)};
    const [origin, password] = process.argv.slice(1);
    await withTestOperatorLock(origin, password, async () => {
      process.stdout.write('locked\\n', () => process.exit(0));
      await new Promise(() => {});
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, origin, password], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  const [chunk] = await once(child.stdout, 'data');
  assert.match(String(chunk), /^locked\n/);
  const [code, signal] = await exited;
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(await withTestOperatorLock(origin, password, async () => 'released'), 'released');
});

test('test operator refreshes its own token but never retries a rejected write', async () => {
  const password = secret();
  const identity = { user_id: 'test-owner', session_id: 'test-session' };
  const headers = { Origin: origin, 'X-CSRF-Token': 'old-token' };
  const calls = [];
  const raw = {
    async get(path) {
      calls.push(['get', path]);
      return { status: () => 200, json: async () => ({ ...identity, token: 'fresh-token' }) };
    },
    async post(path, options) {
      calls.push(['post', path, options]);
      return { status: () => 403 };
    },
  };
  const client = testOperator(raw, origin, password, identity, headers);
  const response = await client.post('/api/v2/admin/example', {
    headers: { ...headers, 'Idempotency-Key': 'test-key' },
    data: { example: true },
  });
  assert.equal(response.status(), 403);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], ['get', '/api/v2/auth/csrf']);
  assert.equal(calls[1][2].headers['X-CSRF-Token'], 'fresh-token');
  assert.equal(calls[1][2].headers['Idempotency-Key'], 'test-key');
  assert.deepEqual(calls[1][2].data, { example: true });
});

test('test operator refuses a changed session before sending a mutation', async () => {
  const password = secret();
  let writes = 0;
  const identity = { user_id: 'test-owner', session_id: 'expected-session' };
  const headers = { Origin: origin, 'X-CSRF-Token': 'old-token' };
  const raw = {
    async get() {
      return {
        status: () => 200,
        json: async () => ({
          user_id: identity.user_id,
          session_id: 'other-session',
          token: 'fresh',
        }),
      };
    },
    async post() {
      writes += 1;
      return { status: () => 200 };
    },
  };
  const client = testOperator(raw, origin, password, identity, headers);
  await assert.rejects(client.post('/api/v2/admin/example'), /account or session changed/);
  assert.equal(writes, 0);
  assert.equal(headers['X-CSRF-Token'], 'old-token');
});
