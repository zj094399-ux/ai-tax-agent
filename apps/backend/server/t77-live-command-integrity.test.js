import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  T77_LIVE_COMMAND_DEFINITIONS,
  T77_LIVE_COMMAND_MANIFEST_PATH,
  parseCommandManifestText,
  verifyT77LiveCommandIntegrity
} from '../scripts/validate-t77-live-command-integrity.mjs';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

async function createFixture() {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 't77-command-integrity-'))
  );
  const commandDirectory = path.join(root, 'sbin');
  const manifestDirectory = path.join(root, 'etc');
  await fs.mkdir(commandDirectory, { mode: 0o700 });
  await fs.mkdir(manifestDirectory, { mode: 0o700 });

  const definitions = [
    ['cosProbe', path.join(commandDirectory, 'zhangling-t77-cos-live-probe')],
    ['alertDispatch', path.join(commandDirectory, 'zhangling-t77-alert-live-dispatch')],
    ['alertReceipt', path.join(commandDirectory, 'zhangling-t77-alert-receipt-verify')],
    ['clsQuery', path.join(commandDirectory, 'zhangling-t77-cls-live-query')]
  ];
  const contents = new Map();
  for (const [name, commandPath] of definitions) {
    const content = `#!/bin/sh\n# ${name}\nexit 0\n`;
    contents.set(commandPath, content);
    await fs.writeFile(commandPath, content, { mode: 0o500 });
  }

  const manifestPath = path.join(manifestDirectory, 'live-validation-commands.sha256');
  const manifest = definitions
    .map(([, commandPath]) => `${sha256(contents.get(commandPath))}  ${commandPath}`)
    .join('\n');
  await fs.writeFile(manifestPath, `${manifest}\n`, { mode: 0o400 });
  await fs.chmod(manifestPath, 0o400);

  return {
    root,
    contents,
    definitions,
    manifest,
    manifestPath,
    expectedOwnerUid: process.getuid(),
    expectedOwnerGid: process.getgid()
  };
}

function verifyFixture(fixture) {
  return verifyT77LiveCommandIntegrity({
    commandDefinitions: fixture.definitions,
    manifestPath: fixture.manifestPath,
    expectedOwnerUid: fixture.expectedOwnerUid,
    expectedOwnerGid: fixture.expectedOwnerGid
  });
}

test('T77 command manifest requires the complete ordered four-command allowlist', () => {
  const definitions = T77_LIVE_COMMAND_DEFINITIONS;
  assert.equal(
    T77_LIVE_COMMAND_MANIFEST_PATH,
    '/etc/zhangling-ai/t77/live-validation-commands.sha256'
  );
  const lines = definitions.map(
    ([name, commandPath]) => `${sha256(name)}  ${commandPath}`
  );

  const parsed = parseCommandManifestText(`${lines.join('\n')}\n`, definitions);
  assert.equal(parsed.size, 4);
  assert.equal(parsed.get('clsQuery'), sha256('clsQuery'));

  for (const invalid of [
    `${lines.slice(0, 3).join('\n')}\n`,
    `${lines.join('\n')}\n${lines[0]}\n`,
    `${[lines[1], lines[0], ...lines.slice(2)].join('\n')}\n`,
    `${lines[0].toUpperCase()}\n${lines.slice(1).join('\n')}\n`,
    `${lines[0].replace('  /', ' /')}\n${lines.slice(1).join('\n')}\n`
  ]) {
    assert.throws(
      () => parseCommandManifestText(invalid, definitions),
      /COMMAND_MANIFEST_SCHEMA_INVALID/
    );
  }
});

test('T77 command integrity accepts only a root-equivalent read-only manifest and exact hashes', async (t) => {
  const fixture = await createFixture();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));

  const result = await verifyFixture(fixture);
  assert.deepEqual([...result.keys()], fixture.definitions.map(([name]) => name));

  const [, changedPath] = fixture.definitions[0];
  await fs.chmod(changedPath, 0o700);
  await fs.writeFile(changedPath, '#!/bin/sh\nexit 1\n');
  await fs.chmod(changedPath, 0o500);
  await assert.rejects(verifyFixture(fixture), /COS_PROBE_DIGEST_MISMATCH/);
});

test('T77 command integrity fails closed for missing manifest and unsafe manifest mode', async (t) => {
  const fixture = await createFixture();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));

  await fs.chmod(fixture.manifestPath, 0o600);
  await assert.rejects(verifyFixture(fixture), /COMMAND_MANIFEST_MODE_INVALID/);

  await fs.rm(fixture.manifestPath);
  await assert.rejects(verifyFixture(fixture), /COMMAND_MANIFEST_MISSING/);
});

test('T77 command integrity rejects manifest and command symlinks or hardlinks', async (t) => {
  await t.test('rejects a manifest symlink', async (subtest) => {
    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const manifestTarget = `${fixture.manifestPath}.target`;
    await fs.rename(fixture.manifestPath, manifestTarget);
    await fs.symlink(manifestTarget, fixture.manifestPath);

    await assert.rejects(
      verifyFixture(fixture),
      /COMMAND_MANIFEST_SYMLINK_FORBIDDEN/
    );
  });

  await t.test('rejects a command symlink', async (subtest) => {
    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const [, commandPath] = fixture.definitions[0];
    const commandTarget = `${commandPath}.target`;
    await fs.rename(commandPath, commandTarget);
    await fs.symlink(commandTarget, commandPath);

    await assert.rejects(verifyFixture(fixture), /COS_PROBE_SYMLINK_FORBIDDEN/);
  });

  await t.test('rejects an extra manifest hardlink', async (subtest) => {
    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    await fs.link(fixture.manifestPath, `${fixture.manifestPath}.hardlink`);

    await assert.rejects(
      verifyFixture(fixture),
      /COMMAND_MANIFEST_HARDLINK_FORBIDDEN/
    );
  });

  await t.test('rejects an extra command hardlink', async (subtest) => {
    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const [, commandPath] = fixture.definitions[0];
    await fs.link(commandPath, `${commandPath}.hardlink`);

    await assert.rejects(verifyFixture(fixture), /COS_PROBE_HARDLINK_FORBIDDEN/);
  });
});

test('T77 command integrity rejects unsafe command ownership when locally testable', async (t) => {
  await t.test('rejects an unexpected owner', async (subtest) => {
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      return subtest.skip('changing file owner requires root');
    }

    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const [, commandPath] = fixture.definitions[0];
    const alternateUid = fixture.expectedOwnerUid === 1 ? 2 : 1;
    await fs.chown(commandPath, alternateUid, fixture.expectedOwnerGid);

    await assert.rejects(verifyFixture(fixture), /COS_PROBE_OWNER_INVALID/);
  });

  await t.test('rejects an unexpected group', async (subtest) => {
    const currentGroups = typeof process.getgroups === 'function'
      ? process.getgroups()
      : [];
    const alternateGid = currentGroups.find(
      (groupId) => groupId !== process.getgid()
    );
    if (alternateGid === undefined) {
      return subtest.skip('no alternate supplementary group is available');
    }

    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const [, commandPath] = fixture.definitions[0];
    try {
      await fs.chown(commandPath, fixture.expectedOwnerUid, alternateGid);
    } catch (error) {
      if (error?.code === 'EPERM' || error?.code === 'EACCES') {
        return subtest.skip('current user cannot change the file group');
      }
      throw error;
    }

    await assert.rejects(verifyFixture(fixture), /COS_PROBE_GROUP_INVALID/);
  });
});

test('T77 command integrity rejects non-root writable or non-executable commands', async (t) => {
  await t.test('rejects a command writable by its group', async (subtest) => {
    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const [, commandPath] = fixture.definitions[0];
    await fs.chmod(commandPath, 0o520);

    await assert.rejects(
      verifyFixture(fixture),
      /COS_PROBE_WRITABLE_BY_NON_ROOT/
    );
  });

  await t.test('rejects a non-executable command', async (subtest) => {
    const fixture = await createFixture();
    subtest.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
    const [, commandPath] = fixture.definitions[0];
    await fs.chmod(commandPath, 0o400);

    await assert.rejects(verifyFixture(fixture), /COS_PROBE_NOT_EXECUTABLE/);
  });
});

test('T77 command integrity fails closed when a command changes during open', async (t) => {
  const fixture = await createFixture();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const [, commandPath] = fixture.definitions[0];
  const replacementPath = `${commandPath}.replacement`;
  const displacedPath = `${commandPath}.displaced`;
  await fs.writeFile(replacementPath, fixture.contents.get(commandPath), {
    mode: 0o500
  });
  await fs.chmod(replacementPath, 0o500);

  const originalOpen = fs.open.bind(fs);
  let swapped = false;
  t.mock.method(fs, 'open', async (targetPath, ...args) => {
    if (!swapped && targetPath === commandPath) {
      swapped = true;
      await fs.rename(commandPath, displacedPath);
      await fs.rename(replacementPath, commandPath);
    }
    return originalOpen(targetPath, ...args);
  });

  await assert.rejects(verifyFixture(fixture), /COS_PROBE_CHANGED_DURING_OPEN/);
  assert.equal(swapped, true);
});

test('T77 command integrity fails closed when a command changes during read', async (t) => {
  const fixture = await createFixture();
  t.after(() => fs.rm(fixture.root, { recursive: true, force: true }));
  const [, commandPath] = fixture.definitions[0];
  const originalOpen = fs.open.bind(fs);
  let wrapped = false;

  t.mock.method(fs, 'open', async (targetPath, ...args) => {
    const handle = await originalOpen(targetPath, ...args);
    if (wrapped || targetPath !== commandPath) return handle;
    wrapped = true;
    let openedStat;
    return {
      async stat() {
        const currentStat = await handle.stat();
        openedStat ??= currentStat;
        return currentStat;
      },
      async readFile() {
        const content = await handle.readFile();
        await fs.utimes(
          commandPath,
          openedStat.atime,
          new Date(openedStat.mtimeMs + 5000)
        );
        return content;
      },
      close: handle.close.bind(handle)
    };
  });

  await assert.rejects(verifyFixture(fixture), /COS_PROBE_CHANGED_DURING_READ/);
  assert.equal(wrapped, true);
});

test('host evidence validators bind all live commands before use and production config uses Bash', async () => {
  const backendRoot = new URL('../', import.meta.url);
  const [externalHost, clsHost, configValidator] = await Promise.all([
    fs.readFile(
      new URL('scripts/validate-t77-external-evidence-host.sh', backendRoot),
      'utf8'
    ),
    fs.readFile(
      new URL('scripts/validate-cls-loglistener-host.sh', backendRoot),
      'utf8'
    ),
    fs.readFile(
      new URL('scripts/validate-t77-production-config.sh', backendRoot),
      'utf8'
    )
  ]);

  const integrityInvocation =
    /validate-t77-live-command-integrity\.mjs/;
  assert.match(externalHost, integrityInvocation);
  assert.match(clsHost, integrityInvocation);
  assert.ok(
    externalHost.indexOf('validate-t77-live-command-integrity.mjs')
      < externalHost.indexOf('if ! "$COS_PROBE_COMMAND"')
  );
  assert.ok(
    externalHost.indexOf('validate-t77-live-command-integrity.mjs')
      < externalHost.indexOf('if ! "$ALERT_DISPATCH_COMMAND"')
  );
  assert.ok(
    clsHost.indexOf('validate-t77-live-command-integrity.mjs')
      < clsHost.indexOf('if ! "$QUERY_COMMAND"')
  );
  assert.match(configValidator, /^#!\/(?:bin\/bash|usr\/bin\/env bash)\b/);

  const configValidatorPath = fileURLToPath(
    new URL('scripts/validate-t77-production-config.sh', backendRoot)
  );
  const syntax = spawnSync('bash', ['-n', configValidatorPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const directExecution = spawnSync(configValidatorPath, [], {
    env: { PATH: process.env.PATH || '/usr/bin:/bin' },
    encoding: 'utf8'
  });
  assert.notEqual(directExecution.status, 0);
  assert.match(directExecution.stderr, /^T77_PRODUCTION_CONFIG_INVALID:/);
  assert.doesNotMatch(directExecution.stderr, /\[\[: not found|Syntax error/);
});
