#!/usr/bin/env node
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function validateClamAvDaemonConfiguration(text, options = {}) {
  const directives = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+#.*$/, '').trim())
    .filter((line) => line && !line.startsWith('#'));
  const leaveTemporaryFiles = directives
    .filter((line) => /^LeaveTemporaryFiles\s+/i.test(line))
    .map((line) => line.split(/\s+/, 2)[1].toLowerCase());
  if (leaveTemporaryFiles.length > 1
    || leaveTemporaryFiles.some((value) => !['no', 'false', '0'].includes(value))) {
    fail('CLAMAV_TEMPORARY_FILE_RETENTION_FORBIDDEN');
  }
  const streamLimits = directives
    .filter((line) => /^StreamMaxLength\s+/i.test(line))
    .map((line) => line.split(/\s+/, 2)[1]);
  if (streamLimits.length !== 1) fail('CLAMAV_STREAM_MAX_LENGTH_REQUIRED');
  const match = /^([1-9][0-9]*)([kKmMgG]?)$/.exec(streamLimits[0]);
  if (!match) fail('CLAMAV_STREAM_MAX_LENGTH_INVALID');
  const multiplier = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[
    match[2].toLowerCase()
  ];
  const streamMaxLengthBytes = Number(match[1]) * multiplier;
  if (!Number.isSafeInteger(streamMaxLengthBytes)
    || streamMaxLengthBytes < 1024 * 1024
    || streamMaxLengthBytes > 32 * 1024 * 1024) {
    fail('CLAMAV_STREAM_MAX_LENGTH_INVALID');
  }
  const localSockets = directiveValues(directives, 'LocalSocket');
  const localSocketGroups = directiveValues(directives, 'LocalSocketGroup');
  const localSocketModes = directiveValues(directives, 'LocalSocketMode');
  if (localSockets.length !== 1
    || !/^\/run\/clamav\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(localSockets[0])) {
    fail('CLAMAV_LOCAL_SOCKET_INVALID');
  }
  if (localSocketGroups.length !== 1
    || !/^[a-z_][a-z0-9_-]{0,31}$/i.test(localSocketGroups[0])) {
    fail('CLAMAV_LOCAL_SOCKET_GROUP_INVALID');
  }
  if (localSocketModes.length !== 1 || localSocketModes[0] !== '660') {
    fail('CLAMAV_LOCAL_SOCKET_MODE_INVALID');
  }
  if (directiveValues(directives, 'TCPSocket').length > 0
    || directiveValues(directives, 'TCPAddr').length > 0) {
    fail('CLAMAV_TCP_TRANSPORT_FORBIDDEN');
  }
  requireMatch(
    localSockets[0],
    options.expectedSocketPath,
    'CLAMAV_LOCAL_SOCKET_PATH_MISMATCH'
  );
  requireMatch(
    localSocketGroups[0],
    options.expectedSocketGroup,
    'CLAMAV_LOCAL_SOCKET_GROUP_MISMATCH'
  );
  return Object.freeze({
    leaveTemporaryFiles: false,
    streamMaxLengthBytes,
    localSocket: localSockets[0],
    localSocketGroup: localSocketGroups[0],
    localSocketMode: localSocketModes[0]
  });
}

function directiveValues(directives, name) {
  const pattern = new RegExp(`^${name}\\s+`, 'i');
  return directives
    .filter((line) => pattern.test(line))
    .map((line) => line.split(/\s+/, 2)[1]);
}

function requireMatch(actual, expected, code) {
  if (expected !== undefined && actual !== expected) fail(code);
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 6
    || args[0] !== '--config'
    || !args[1]
    || args[2] !== '--expected-socket-path'
    || !args[3]
    || args[4] !== '--expected-socket-group'
    || !args[5]) {
    fail('CLAMAV_CONFIG_ARGUMENT_INVALID');
  }
  const result = validateClamAvDaemonConfiguration(await fs.readFile(args[1], 'utf8'), {
    expectedSocketPath: args[3],
    expectedSocketGroup: args[5]
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    process.stderr.write(`CLAMAV_CONFIG_INVALID:${error?.code || 'VALIDATION_FAILED'}\n`);
    process.exitCode = 1;
  });
}
