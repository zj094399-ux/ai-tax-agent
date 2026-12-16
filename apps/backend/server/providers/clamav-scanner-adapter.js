import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_HOST = 'clamav';
const DEFAULT_PORT = 3310;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4096;
const CHUNK_BYTES = 64 * 1024;
const SOCKET_PATH_PATTERN = /^\/run\/clamav\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function createClamAvScannerAdapter({
  env = process.env,
  lookup = dns.lookup,
  createConnection = net.createConnection
} = {}) {
  const production = isProductionEnvironment(env);
  const socketPath = normalizeSocketPath(env.CLAMAV_SOCKET_PATH);
  const host = normalizeHost(env.CLAMAV_HOST || DEFAULT_HOST);
  const port = boundedInteger(env.CLAMAV_PORT, 1, 65535, DEFAULT_PORT);
  const timeoutMs = boundedInteger(
    env.CLAMAV_SOCKET_TIMEOUT_MS || env.ATTACHMENT_SECURITY_SCAN_TIMEOUT_MS,
    100,
    30000,
    DEFAULT_TIMEOUT_MS
  );
  const maxBytes = boundedInteger(
    env.CLAMAV_MAX_STREAM_BYTES,
    1,
    DEFAULT_MAX_BYTES,
    DEFAULT_MAX_BYTES
  );
  if (production && (!socketPath || env.CLAMAV_HOST || env.CLAMAV_PORT)) {
    throw clamAvError(socketPath
      ? 'CLAMAV_TCP_TRANSPORT_FORBIDDEN'
      : 'CLAMAV_SOCKET_PATH_REQUIRED');
  }
  if (socketPath && !isAllowedSocketPath(socketPath, env)) {
    throw clamAvError('CLAMAV_SOCKET_PATH_INVALID');
  }

  return {
    provider: 'clamav',
    async scan({ buffer, signal } = {}) {
      if (!Buffer.isBuffer(buffer) || buffer.length < 1 || buffer.length > maxBytes) {
        throw clamAvError('CLAMAV_INPUT_INVALID');
      }
      const endpoint = socketPath
        ? { path: socketPath }
        : await resolvePrivateEndpoint(host, lookup);
      const version = await requestClamd({
        endpoint,
        port: socketPath ? null : port,
        timeoutMs,
        signal,
        createConnection,
        write(socket) {
          socket.end(Buffer.from('zVERSION\0', 'ascii'));
        }
      });
      const parsedVersion = parseVersionResponse(version);
      const response = await requestClamd({
        endpoint,
        port,
        timeoutMs,
        signal,
        createConnection,
        write(socket) {
          socket.write(Buffer.from('zINSTREAM\0', 'ascii'));
          for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) {
            const chunk = buffer.subarray(offset, Math.min(offset + CHUNK_BYTES, buffer.length));
            const length = Buffer.allocUnsafe(4);
            length.writeUInt32BE(chunk.length, 0);
            socket.write(length);
            socket.write(chunk);
          }
          socket.end(Buffer.alloc(4));
        }
      });
      const verdict = parseScanResponse(response);
      return {
        verdict: verdict.verdict,
        scannedBytes: buffer.length,
        engineVersion: parsedVersion.engineVersion,
        signatureVersion: parsedVersion.signatureVersion,
        signatureUpdatedAt: parsedVersion.signatureUpdatedAt,
        ruleVersion: verdict.signature || parsedVersion.signatureVersion
      };
    }
  };
}

export function getClamAvEndpointIdentity(env = process.env) {
  const socketPath = normalizeSocketPath(env.CLAMAV_SOCKET_PATH);
  if (socketPath) {
    if (!isAllowedSocketPath(socketPath, env)) {
      throw clamAvError('CLAMAV_SOCKET_PATH_INVALID');
    }
    return `unix:${socketPath}`;
  }
  const host = normalizeHost(env.CLAMAV_HOST || DEFAULT_HOST);
  const port = boundedInteger(env.CLAMAV_PORT, 1, 65535, DEFAULT_PORT);
  return `tcp:${host}:${port}`;
}

async function resolvePrivateEndpoint(host, lookup) {
  if (!host) throw clamAvError('CLAMAV_HOST_INVALID');
  if (net.isIP(host)) {
    if (!isPrivateOrLoopbackAddress(host)) throw clamAvError('CLAMAV_HOST_NOT_PRIVATE');
    return { address: host, family: net.isIP(host) };
  }
  if (!HOSTNAME_PATTERN.test(host)) throw clamAvError('CLAMAV_HOST_INVALID');
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw clamAvError('CLAMAV_UNAVAILABLE');
  }
  if (!Array.isArray(records) || records.length < 1
    || records.some((record) => !isPrivateOrLoopbackAddress(record?.address))) {
    throw clamAvError('CLAMAV_HOST_NOT_PRIVATE');
  }
  return records[0];
}

function requestClamd({
  endpoint,
  port,
  timeoutMs,
  signal,
  createConnection,
  write
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let response = Buffer.alloc(0);
    const socket = createConnection({
      ...(endpoint.path
        ? { path: endpoint.path }
        : {
            host: endpoint.address,
            port,
            family: endpoint.family
          })
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => finish(clamAvError('CLAMAV_TIMEOUT', 'AbortError'));
    const timeout = setTimeout(
      () => finish(clamAvError('CLAMAV_TIMEOUT', 'TimeoutError')),
      timeoutMs
    );

    if (signal?.aborted) {
      finish(clamAvError('CLAMAV_TIMEOUT', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', () => {
      try {
        write(socket);
      } catch {
        finish(clamAvError('CLAMAV_PROTOCOL_ERROR'));
      }
    });
    socket.on('data', (chunk) => {
      if (!Buffer.isBuffer(chunk)
        || response.length + chunk.length > MAX_RESPONSE_BYTES) {
        finish(clamAvError('CLAMAV_RESPONSE_TOO_LARGE'));
        return;
      }
      response = Buffer.concat([response, chunk]);
      const terminator = response.indexOf(0);
      if (terminator >= 0) {
        finish(null, response.subarray(0, terminator).toString('utf8').trim());
      }
    });
    socket.once('end', () => {
      if (response.length > 0) finish(null, response.toString('utf8').trim());
      else finish(clamAvError('CLAMAV_RESPONSE_INVALID'));
    });
    socket.once('error', (error) => {
      const systemCode = String(error?.code || '');
      const code = ['EACCES', 'EPERM'].includes(systemCode)
        ? 'CLAMAV_PERMISSION_DENIED'
        : ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOENT']
            .includes(systemCode)
          ? 'CLAMAV_UNAVAILABLE'
          : 'CLAMAV_REQUEST_FAILED';
      finish(clamAvError(code));
    });
  });
}

function parseVersionResponse(response) {
  const match = /^ClamAV\s+([A-Za-z0-9_.-]{1,40})\/([A-Za-z0-9_.-]{1,40})\/(.{8,80})$/.exec(
    String(response || '').trim()
  );
  if (!match) throw clamAvError('CLAMAV_VERSION_RESPONSE_INVALID');
  const signatureUpdatedAt = new Date(`${match[3]} UTC`);
  if (!Number.isFinite(signatureUpdatedAt.getTime())) {
    throw clamAvError('CLAMAV_SIGNATURE_TIMESTAMP_INVALID');
  }
  return {
    engineVersion: `clamav-${match[1]}`,
    signatureVersion: `clamav-db-${match[2]}`,
    signatureUpdatedAt: signatureUpdatedAt.toISOString()
  };
}

function parseScanResponse(response) {
  const value = String(response || '').trim();
  if (/^stream:\s+OK$/i.test(value)) {
    return { verdict: 'clean', signature: '' };
  }
  const malicious = /^stream:\s+([A-Za-z0-9_.():+-]{1,120})\s+FOUND$/i.exec(value);
  if (malicious) {
    return {
      verdict: 'malicious',
      signature: malicious[1]
    };
  }
  throw clamAvError('CLAMAV_SCAN_RESPONSE_INVALID');
}

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase().replace(/\.$/, '');
}

function normalizeSocketPath(value) {
  return String(value || '').trim();
}

function isAllowedSocketPath(value, env) {
  if (SOCKET_PATH_PATTERN.test(value)) return true;
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'test'
    && String(env.CLAMAV_ALLOW_TEST_SOCKET_PATH || '').trim().toLowerCase() === 'true'
    && /^\/(?:private\/)?tmp\/clamav-test-[A-Za-z0-9._/-]+$/.test(value)
    && !value.includes('/../');
}

function isProductionEnvironment(env) {
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production'
    || String(env.APP_ENV || '').trim().toLowerCase() === 'production'
    || ['production', 'hongkong-gray', 'hk-gray'].includes(
      String(env.ZHANGLING_DEPLOYMENT_TARGET || '').trim().toLowerCase()
    );
}

function isPrivateOrLoopbackAddress(address) {
  if (!net.isIP(address)) return false;
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number);
    return a === 10
      || a === 127
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168);
  }
  const value = address.toLowerCase();
  return value === '::1'
    || value.startsWith('fc')
    || value.startsWith('fd')
    || value.startsWith('::ffff:127.')
    || value.startsWith('::ffff:10.')
    || value.startsWith('::ffff:192.168.');
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= minimum && number <= maximum
    ? number
    : fallback;
}

function clamAvError(code, name = 'Error') {
  const error = new Error(code);
  error.code = code;
  error.name = name;
  return error;
}
