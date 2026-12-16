import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

// An abstract socket has no filesystem entry and is released by the OS even if a
// worker exits. Non-Linux hosts use an exclusive loopback port and fail closed on
// a collision. The random test secret only selects the test-run-local lock name.
export async function withTestOperatorLock(origin, password, operation) {
  const hash = createHash('sha256').update(origin).update('\0').update(password).digest();
  const address =
    process.platform === 'linux'
      ? { path: `\0gallerygo-e2e-${hash.toString('hex')}`, exclusive: true }
      : { host: '127.0.0.1', port: 49152 + (hash.readUInt16BE(0) % 16384), exclusive: true };
  const deadline = performance.now() + 20_000;
  let server;
  for (;;) {
    const candidate = createServer((socket) => socket.destroy());
    try {
      await new Promise((resolve, reject) => {
        candidate.once('error', reject);
        candidate.listen(address, resolve);
      });
      server = candidate;
      break;
    } catch (error) {
      if (error?.code !== 'EADDRINUSE' || performance.now() >= deadline) throw error;
      await delay(20);
    }
  }
  try {
    return await operation();
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
