import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { createClamAvScannerAdapter } from './providers/clamav-scanner-adapter.js';

test('ClamAV adapter sends bounded INSTREAM bytes and returns clean versioned evidence', async (t) => {
  const receivedStreams = [];
  const server = await createFakeClamd({
    onScan(buffer) {
      receivedStreams.push(buffer);
      return 'stream: OK';
    }
  });
  t.after(() => closeServer(server));
  const adapter = adapterFor(server);
  const content = Buffer.from('safe attachment bytes', 'utf8');

  const result = await adapter.scan({ buffer: content });

  assert.equal(result.verdict, 'clean');
  assert.equal(result.scannedBytes, content.length);
  assert.equal(result.engineVersion, 'clamav-1.4.2');
  assert.equal(result.signatureVersion, 'clamav-db-27555');
  assert.equal(result.signatureUpdatedAt, '2026-07-29T00:00:00.000Z');
  assert.equal(receivedStreams.length, 1);
  assert.equal(receivedStreams[0].equals(content), true);
});

test('ClamAV adapter returns malicious verdict and bounded signature', async (t) => {
  const server = await createFakeClamd({
    onScan() {
      return 'stream: Win.Test.EICAR_HDB-1 FOUND';
    }
  });
  t.after(() => closeServer(server));

  const result = await adapterFor(server).scan({
    buffer: Buffer.from('isolated in-memory test marker', 'utf8')
  });

  assert.equal(result.verdict, 'malicious');
  assert.equal(result.ruleVersion, 'Win.Test.EICAR_HDB-1');
});

test('ClamAV adapter fails closed on timeout and unavailable service', async (t) => {
  const sockets = new Set();
  const hanging = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await listen(hanging);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await closeServer(hanging);
  });
  await assert.rejects(
    adapterFor(hanging, { CLAMAV_SOCKET_TIMEOUT_MS: '100' }).scan({
      buffer: Buffer.from('safe', 'utf8')
    }),
    { code: 'CLAMAV_TIMEOUT' }
  );

  const unavailable = net.createServer();
  await listen(unavailable);
  const { port } = unavailable.address();
  await closeServer(unavailable);
  await assert.rejects(
    createClamAvScannerAdapter({
      env: scannerEnv(port, { CLAMAV_SOCKET_TIMEOUT_MS: '250' })
    }).scan({ buffer: Buffer.from('safe', 'utf8') }),
    { code: 'CLAMAV_UNAVAILABLE' }
  );
});

test('ClamAV adapter rejects public scanner endpoints and oversized input', async () => {
  const adapter = createClamAvScannerAdapter({
    env: {
      ...scannerEnv(3310),
      CLAMAV_HOST: 'scanner.internal'
    },
    lookup: async () => [{ address: '203.0.113.10', family: 4 }]
  });
  await assert.rejects(
    adapter.scan({ buffer: Buffer.from('safe', 'utf8') }),
    { code: 'CLAMAV_HOST_NOT_PRIVATE' }
  );
  await assert.rejects(
    createClamAvScannerAdapter({
      env: {
        ...scannerEnv(3310),
        CLAMAV_HOST: '169.254.169.254'
      }
    }).scan({ buffer: Buffer.from('safe', 'utf8') }),
    { code: 'CLAMAV_HOST_NOT_PRIVATE' }
  );

  const oversized = createClamAvScannerAdapter({
    env: scannerEnv(3310, { CLAMAV_MAX_STREAM_BYTES: '8' })
  });
  await assert.rejects(
    oversized.scan({ buffer: Buffer.alloc(9) }),
    { code: 'CLAMAV_INPUT_INVALID' }
  );
});

test('production ClamAV adapter requires a controlled Unix socket and forbids TCP', async () => {
  assert.throws(
    () => createClamAvScannerAdapter({
      env: {
        NODE_ENV: 'production',
        CLAMAV_HOST: '127.0.0.1',
        CLAMAV_PORT: '3310'
      }
    }),
    { code: 'CLAMAV_SOCKET_PATH_REQUIRED' }
  );
  assert.throws(
    () => createClamAvScannerAdapter({
      env: {
        NODE_ENV: 'production',
        CLAMAV_SOCKET_PATH: '/run/clamav/clamd.ctl',
        CLAMAV_HOST: '127.0.0.1'
      }
    }),
    { code: 'CLAMAV_TCP_TRANSPORT_FORBIDDEN' }
  );
});

test('Unix socket failures distinguish missing socket and denied permissions', async () => {
  const productionEnv = {
    NODE_ENV: 'production',
    CLAMAV_SOCKET_PATH: '/run/clamav/clamd.ctl',
    CLAMAV_SOCKET_TIMEOUT_MS: '250',
    CLAMAV_MAX_STREAM_BYTES: '1048576'
  };
  await assert.rejects(
    createClamAvScannerAdapter({
      env: productionEnv,
      createConnection: () => failingSocket('ENOENT')
    }).scan({ buffer: Buffer.from('safe', 'utf8') }),
    { code: 'CLAMAV_UNAVAILABLE' }
  );
  await assert.rejects(
    createClamAvScannerAdapter({
      env: productionEnv,
      createConnection: () => failingSocket('EACCES')
    }).scan({ buffer: Buffer.from('safe', 'utf8') }),
    { code: 'CLAMAV_PERMISSION_DENIED' }
  );
});

async function createFakeClamd({ onScan }) {
  const server = net.createServer((socket) => {
    let input = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      input = Buffer.concat([input, chunk]);
      if (input.subarray(0, 9).toString('ascii') === 'zVERSION\0') {
        socket.end(Buffer.from('ClamAV 1.4.2/27555/Tue Jul 29 00:00:00 2026\0', 'ascii'));
        return;
      }
      if (input.subarray(0, 10).toString('ascii') !== 'zINSTREAM\0') return;
      const parsed = parseInstream(input.subarray(10));
      if (!parsed.complete) return;
      socket.end(Buffer.from(`${onScan(parsed.buffer)}\0`, 'utf8'));
    });
  });
  await listen(server);
  return server;
}

function parseInstream(input) {
  const chunks = [];
  let offset = 0;
  while (offset + 4 <= input.length) {
    const length = input.readUInt32BE(offset);
    offset += 4;
    if (length === 0) return { complete: true, buffer: Buffer.concat(chunks) };
    if (offset + length > input.length) return { complete: false };
    chunks.push(input.subarray(offset, offset + length));
    offset += length;
  }
  return { complete: false };
}

function adapterFor(server, overrides = {}) {
  return createClamAvScannerAdapter({
    env: scannerEnv(server.address().port, overrides)
  });
}

function scannerEnv(port, overrides = {}) {
  return {
    CLAMAV_HOST: '127.0.0.1',
    CLAMAV_PORT: String(port),
    CLAMAV_SOCKET_TIMEOUT_MS: '1000',
    CLAMAV_MAX_STREAM_BYTES: '1048576',
    ...overrides
  };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(resolve));
}

function failingSocket(code) {
  const socket = new EventEmitter();
  socket.destroy = () => {};
  queueMicrotask(() => {
    const error = new Error(code);
    error.code = code;
    socket.emit('error', error);
  });
  return socket;
}
