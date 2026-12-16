#!/usr/bin/env node

import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const T77_LIVE_COMMAND_MANIFEST_PATH =
  '/etc/zhangling-ai/t77/live-validation-commands.sha256';

export const T77_LIVE_COMMAND_DEFINITIONS = Object.freeze([
  Object.freeze(['cosProbe', '/usr/local/sbin/zhangling-t77-cos-live-probe']),
  Object.freeze(['alertDispatch', '/usr/local/sbin/zhangling-t77-alert-live-dispatch']),
  Object.freeze(['alertReceipt', '/usr/local/sbin/zhangling-t77-alert-receipt-verify']),
  Object.freeze(['clsQuery', '/usr/local/sbin/zhangling-t77-cls-live-query'])
]);

const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_COMMAND_BYTES = 16 * 1024 * 1024;

function fail(code) {
  throw new Error(code);
}

function labelFor(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

function normalizeDefinitions(commandDefinitions) {
  if (!Array.isArray(commandDefinitions) || commandDefinitions.length !== 4) {
    fail('COMMAND_DEFINITIONS_INVALID');
  }
  const names = new Set();
  const paths = new Set();
  return commandDefinitions.map((definition) => {
    if (!Array.isArray(definition) || definition.length !== 2) {
      fail('COMMAND_DEFINITIONS_INVALID');
    }
    const [name, commandPath] = definition;
    if (!/^[a-z][A-Za-z0-9]{2,31}$/.test(name)
      || typeof commandPath !== 'string'
      || !path.isAbsolute(commandPath)
      || names.has(name)
      || paths.has(commandPath)) {
      fail('COMMAND_DEFINITIONS_INVALID');
    }
    names.add(name);
    paths.add(commandPath);
    return [name, commandPath];
  });
}

export function parseCommandManifestText(text, commandDefinitions) {
  const definitions = normalizeDefinitions(commandDefinitions);
  if (typeof text !== 'string'
    || text.includes('\r')
    || text.includes('\0')
    || !text.endsWith('\n')) {
    fail('COMMAND_MANIFEST_SCHEMA_INVALID');
  }
  const lines = text.slice(0, -1).split('\n');
  if (lines.length !== definitions.length) {
    fail('COMMAND_MANIFEST_SCHEMA_INVALID');
  }

  const result = new Map();
  for (let index = 0; index < definitions.length; index += 1) {
    const [name, commandPath] = definitions[index];
    const match = /^([0-9a-f]{64}) {2}(\/\S+)$/.exec(lines[index]);
    if (!match || match[2] !== commandPath) {
      fail('COMMAND_MANIFEST_SCHEMA_INVALID');
    }
    result.set(name, match[1]);
  }
  return result;
}

async function lstatRequired(targetPath, code) {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(code);
    throw error;
  }
}

async function assertTrustedDirectory(targetPath, label, expectedOwnerUid, expectedOwnerGid) {
  const stat = await lstatRequired(targetPath, `${label}_MISSING`);
  if (stat.isSymbolicLink()) fail(`${label}_SYMLINK_FORBIDDEN`);
  if (!stat.isDirectory()) fail(`${label}_NOT_DIRECTORY`);
  if (stat.uid !== expectedOwnerUid) fail(`${label}_OWNER_INVALID`);
  if (stat.gid !== expectedOwnerGid) fail(`${label}_GROUP_INVALID`);
  if ((stat.mode & 0o022) !== 0) fail(`${label}_WRITABLE_BY_NON_ROOT`);
  if (await fs.realpath(targetPath) !== targetPath) fail(`${label}_PATH_INDIRECTION_FORBIDDEN`);
}

async function readTrustedFile({
  targetPath,
  label,
  expectedOwnerUid,
  expectedOwnerGid,
  exactMode,
  executable,
  maxBytes
}) {
  const pathStat = await lstatRequired(targetPath, `${label}_MISSING`);
  if (pathStat.isSymbolicLink()) fail(`${label}_SYMLINK_FORBIDDEN`);
  if (!pathStat.isFile()) fail(`${label}_NOT_FILE`);
  if (pathStat.nlink !== 1) fail(`${label}_HARDLINK_FORBIDDEN`);
  if (pathStat.uid !== expectedOwnerUid) fail(`${label}_OWNER_INVALID`);
  if (pathStat.gid !== expectedOwnerGid) fail(`${label}_GROUP_INVALID`);
  if (await fs.realpath(targetPath) !== targetPath) fail(`${label}_PATH_INDIRECTION_FORBIDDEN`);

  const permissionMode = pathStat.mode & 0o777;
  if (exactMode !== undefined && permissionMode !== exactMode) {
    fail(`${label}_MODE_INVALID`);
  }
  if (exactMode === undefined && (permissionMode & 0o022) !== 0) {
    fail(`${label}_WRITABLE_BY_NON_ROOT`);
  }
  if (executable && (permissionMode & 0o100) === 0) {
    fail(`${label}_NOT_EXECUTABLE`);
  }
  if (pathStat.size < 1 || pathStat.size > maxBytes) fail(`${label}_SIZE_INVALID`);

  let handle;
  try {
    handle = await fs.open(targetPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === 'ELOOP') fail(`${label}_SYMLINK_FORBIDDEN`);
    if (error?.code === 'ENOENT') fail(`${label}_MISSING`);
    throw error;
  }
  try {
    const openedStat = await handle.stat();
    if (openedStat.dev !== pathStat.dev
      || openedStat.ino !== pathStat.ino
      || openedStat.nlink !== 1
      || openedStat.uid !== expectedOwnerUid
      || openedStat.gid !== expectedOwnerGid
      || openedStat.size !== pathStat.size) {
      fail(`${label}_CHANGED_DURING_OPEN`);
    }
    const content = await handle.readFile();
    const finalStat = await handle.stat();
    if (finalStat.dev !== openedStat.dev
      || finalStat.ino !== openedStat.ino
      || finalStat.size !== openedStat.size
      || finalStat.mtimeMs !== openedStat.mtimeMs
      || finalStat.ctimeMs !== openedStat.ctimeMs) {
      fail(`${label}_CHANGED_DURING_READ`);
    }
    return content;
  } finally {
    await handle.close();
  }
}

export async function verifyT77LiveCommandIntegrity({
  commandDefinitions = T77_LIVE_COMMAND_DEFINITIONS,
  manifestPath = T77_LIVE_COMMAND_MANIFEST_PATH,
  expectedOwnerUid = 0,
  expectedOwnerGid = 0
} = {}) {
  if (!Number.isSafeInteger(expectedOwnerUid)
    || expectedOwnerUid < 0
    || !Number.isSafeInteger(expectedOwnerGid)
    || expectedOwnerGid < 0
    || typeof manifestPath !== 'string'
    || !path.isAbsolute(manifestPath)) {
    fail('COMMAND_INTEGRITY_OPTIONS_INVALID');
  }
  const definitions = normalizeDefinitions(commandDefinitions);
  await assertTrustedDirectory(
    path.dirname(manifestPath),
    'COMMAND_MANIFEST_DIRECTORY',
    expectedOwnerUid,
    expectedOwnerGid
  );
  const manifestContent = await readTrustedFile({
    targetPath: manifestPath,
    label: 'COMMAND_MANIFEST',
    expectedOwnerUid,
    expectedOwnerGid,
    exactMode: 0o400,
    executable: false,
    maxBytes: MAX_MANIFEST_BYTES
  });
  const approvedDigests = parseCommandManifestText(manifestContent.toString('utf8'), definitions);

  const verifiedDigests = new Map();
  for (const [name, commandPath] of definitions) {
    const label = labelFor(name);
    await assertTrustedDirectory(
      path.dirname(commandPath),
      `${label}_DIRECTORY`,
      expectedOwnerUid,
      expectedOwnerGid
    );
    const commandContent = await readTrustedFile({
      targetPath: commandPath,
      label,
      expectedOwnerUid,
      expectedOwnerGid,
      exactMode: undefined,
      executable: true,
      maxBytes: MAX_COMMAND_BYTES
    });
    const actualDigest = crypto.createHash('sha256').update(commandContent).digest('hex');
    if (actualDigest !== approvedDigests.get(name)) fail(`${label}_DIGEST_MISMATCH`);
    verifiedDigests.set(name, actualDigest);
  }
  return verifiedDigests;
}

async function main() {
  if (process.argv.length !== 2 || typeof process.getuid !== 'function' || process.getuid() !== 0) {
    fail(process.argv.length !== 2 ? 'ARGUMENT_INVALID' : 'ROOT_REQUIRED');
  }
  await verifyT77LiveCommandIntegrity();
  process.stdout.write('T77_LIVE_COMMAND_INTEGRITY_OK\n');
}

if (process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(
      `T77_LIVE_COMMAND_INTEGRITY_INVALID:${error?.message || 'UNKNOWN'}\n`
    );
    process.exitCode = 1;
  });
}
