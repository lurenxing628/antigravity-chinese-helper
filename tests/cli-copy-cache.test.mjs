import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareCachedCliCopy, cleanupCliCache } from '../runtime/cli-copy-cache.mjs';
import { writePatchedNativeCopy } from '../runtime/native-copy.mjs';

const script = (version, language) => `#!/bin/sh\n# ${language}\nprintf '%s\\n' '${version}'\n`;

async function executable(path, contents) {
  await writeFile(path, contents);
  await chmod(path, 0o700);
}

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'agy-cache-test-'));
  t.after(() => rm(stateDir, {recursive:true, force:true}));
  const officialCliPath = join(stateDir, 'official');
  await executable(officialCliPath, script('1.0.0', 'official'));
  return {stateDir, officialCliPath, inputs:{dictionary:1, adapter:1, mainTokens:null, contextOverridesEnabled:false},
    async build({destinationPath, version}) {
      await executable(destinationPath, script(version, '中文'));
      return {localization:{translated:14}};
    }};
}

test('rebuilds legacy and overwritten same-version copies; only verified copies can be fallback', async t => {
  const options = {...await fixture(t), allowFallback:true};
  const folder = join(options.stateDir, 'builds', '1.0.0');
  await mkdir(folder, {recursive:true});
  await executable(join(folder, 'agy'), script('1.0.0', 'overwritten'));
  await writeFile(join(folder, 'copy.json'), '{"localization":{"translated":14}}');
  const first = await prepareCachedCliCopy(options);
  const intact = await prepareCachedCliCopy({...options, build:() => assert.fail('should have reused cache')});
  assert.equal(intact.binaryPath, first.binaryPath);
  await executable(first.binaryPath + '.replacement', script('1.0.0', 'official'));
  await rename(first.binaryPath + '.replacement', first.binaryPath);
  const repaired = await prepareCachedCliCopy({...options, allowFallback:false});
  assert.notEqual(first.binaryPath, repaired.binaryPath);
  assert.match(await readFile(join(folder, 'agy'), 'utf8'), /中文/);
  const adopted = await prepareCachedCliCopy({...options, build:() => assert.fail('pinned copy rebuilt for default launch')});
  assert.equal(adopted.binaryPath, repaired.binaryPath);
  await executable(options.officialCliPath, script('1.1.0', 'official'));
  const incompatible = new Error('layout changed');
  const failure = {...options, build:() => { throw incompatible; }, isIncompatible:error => error === incompatible};
  await assert.rejects(prepareCachedCliCopy({...failure, allowFallback:false}), incompatible);
  const previous = await prepareCachedCliCopy({...failure, allowFallback:true});
  assert.equal(previous.binaryPath, repaired.binaryPath);
  assert.equal(previous.fallback.version, '1.1.0');
  const relocated = join(options.stateDir, 'official-new-location');
  await rename(options.officialCliPath, relocated);
  failure.officialCliPath = relocated;
  assert.equal((await prepareCachedCliCopy(failure)).binaryPath, repaired.binaryPath);
  await executable(repaired.binaryPath, script('1.0.0', 'official'));
  await assert.rejects(prepareCachedCliCopy({...failure, allowFallback:true}), incompatible);
});

test('a source replaced during preparation is retried under its actual version', async t => {
  const options = await fixture(t);
  const builtVersions = [];
  const result = await prepareCachedCliCopy({...options, async build(request) {
    builtVersions.push(request.version);
    if (request.version === '1.0.0') await executable(options.officialCliPath, script('1.1.0', 'official'));
    return options.build(request);
  }});
  assert.deepEqual(builtVersions, ['1.0.0', '1.1.0']);
  assert.equal(result.version, '1.1.0');
});

test('simultaneous publishers leave one matching binary and receipt and both launched candidates usable', async t => {
  const options = await fixture(t);
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  let arrived = 0;
  const race = {...options, async build(request) {
    if (++arrived === 2) release();
    await barrier;
    return options.build(request);
  }};
  const candidates = await Promise.all([prepareCachedCliCopy(race), prepareCachedCliCopy(race)]);
  for (const copy of candidates) assert.match(await readFile(copy.binaryPath, 'utf8'), /中文/);
  const cached = await prepareCachedCliCopy({...options, build:() => assert.fail('incomplete publication')});
  assert.ok(candidates.some(candidate => candidate.binaryPath === cached.binaryPath));
});

test('an English candidate cannot be promoted or used in place of a screen-verified fallback', async t => {
  const options = {...await fixture(t), allowFallback:true};
  const unverified = await prepareCachedCliCopy(options);
  const verifyCandidate = async path => {
    if (!(await readFile(path, 'utf8')).includes('中文')) throw new Error('English screen');
  };
  async function englishBuild({destinationPath, version}) {
    await executable(destinationPath, script(version, 'English'));
    return {localization:{translated:14}};
  }
  await assert.rejects(prepareCachedCliCopy({...options, verifyCandidate, build:englishBuild}), /English screen/);
  const verified = await prepareCachedCliCopy({...options, verifyCandidate});
  assert.notEqual(verified.binaryPath, unverified.binaryPath);
  await executable(options.officialCliPath, script('1.2.0', 'official'));
  const fallback = await prepareCachedCliCopy({...options, verifyCandidate, build:englishBuild});
  assert.equal(fallback.binaryPath, verified.binaryPath);
  assert.equal(fallback.fallback.reason, 'English screen');
});

test('clearRetired retains an older cached copy directory still used by a running server', async t => {
  const options = await fixture(t);
  const first = await prepareCachedCliCopy(options);
  const firstDir = dirname(first.binaryPath);
  const second = await prepareCachedCliCopy({...options, inputs:{...options.inputs, dictionary:2}});
  assert.notEqual(dirname(second.binaryPath), firstDir);
  const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
  await utimes(firstDir, oldTime, oldTime);
  await prepareCachedCliCopy({
    ...options,
    inputs:{...options.inputs, dictionary:3},
    isRetainedPath: path => path === firstDir,
  });
  await access(firstDir);
  await utimes(firstDir, oldTime, oldTime);
  await prepareCachedCliCopy({
    ...options,
    inputs:{...options.inputs, dictionary:4},
    isRetainedPath: () => false,
  });
  await assert.rejects(access(firstDir), {code:'ENOENT'});
});

test('source-version cache skips official --version subprocess on warm cache hits and invalidates on update', async t => {
  const options = await fixture(t);
  const counterFile = join(options.stateDir, 'version-calls.log');
  const countingScript = version => `#!/bin/sh\necho call >> ${JSON.stringify(counterFile)}\nprintf '%s\\n' '${version}'\n`;
  await executable(options.officialCliPath, countingScript('1.0.0'));

  const first = await prepareCachedCliCopy(options);
  const callsAfterFirst = (await readFile(counterFile, 'utf8')).trim().split('\n').length;
  assert.equal(callsAfterFirst, 1);

  // Warm cache hits must skip cliVersion(officialCliPath) completely.
  const second = await prepareCachedCliCopy({...options, build:() => assert.fail('should reuse warm cache')});
  const third = await prepareCachedCliCopy({...options, build:() => assert.fail('should reuse warm cache')});
  assert.equal(second.binaryPath, first.binaryPath);
  assert.equal(third.binaryPath, first.binaryPath);
  const callsAfterWarm = (await readFile(counterFile, 'utf8')).trim().split('\n').length;
  assert.equal(callsAfterWarm, 1, 'warm cache hits must not spawn official --version');

  // Updating the official binary changes its stamp and re-queries --version.
  await executable(options.officialCliPath, countingScript('1.1.0'));
  const updated = await prepareCachedCliCopy(options);
  assert.equal(updated.version, '1.1.0');
  const callsAfterUpdate = (await readFile(counterFile, 'utf8')).trim().split('\n').length;
  assert.equal(callsAfterUpdate, 2);
});

test('clearOldVersions retains current plus recent fallback versions and skips running daemon versions', async t => {
  const options = await fixture(t);
  const copies = {};
  for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
    await executable(options.officialCliPath, script(version, 'official'));
    // Space out builtAt slightly so ordering is deterministic.
    await new Promise(r => setTimeout(r, 15));
    copies[version] = await prepareCachedCliCopy({...options, keepPreviousVersions: 2});
  }
  const buildsRoot = join(options.stateDir, 'builds');
  // 1.3.0 (current) + 1.2.0 + 1.1.0 retained; 1.0.0 pruned.
  await access(join(buildsRoot, '1.3.0'));
  await access(join(buildsRoot, '1.2.0'));
  await access(join(buildsRoot, '1.1.0'));
  await assert.rejects(access(join(buildsRoot, '1.0.0')), {code:'ENOENT'});

  // Publish 1.4.0 while 1.1.0's copy dir is held by a running daemon -> 1.1.0 must stay!
  const retainedCopyDir = dirname(copies['1.1.0'].binaryPath);
  await executable(options.officialCliPath, script('1.4.0', 'official'));
  await new Promise(r => setTimeout(r, 15));
  await prepareCachedCliCopy({
    ...options,
    keepPreviousVersions: 2,
    isRetainedPath: path => path === retainedCopyDir,
  });
  await access(join(buildsRoot, '1.4.0'));
  await access(join(buildsRoot, '1.3.0'));
  await access(join(buildsRoot, '1.2.0'));
  await access(join(buildsRoot, '1.1.0'));

  // Publish 1.5.0 with no retained paths -> 1.1.0 and 1.2.0 are both cleaned up.
  await executable(options.officialCliPath, script('1.5.0', 'official'));
  await new Promise(r => setTimeout(r, 15));
  await prepareCachedCliCopy({...options, keepPreviousVersions: 2, isRetainedPath: () => false});
  await access(join(buildsRoot, '1.5.0'));
  await access(join(buildsRoot, '1.4.0'));
  await access(join(buildsRoot, '1.3.0'));
  await assert.rejects(access(join(buildsRoot, '1.2.0')), {code:'ENOENT'});
  await assert.rejects(access(join(buildsRoot, '1.1.0')), {code:'ENOENT'});
});

test('writePatchedNativeCopy clones and patches only dirty ranges without modifying read-only source, and falls back for in-place buffers', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'agy-native-copy-'));
  t.after(() => rm(folder, { recursive:true, force:true }));
  const sourcePath = join(folder, 'source');
  const original = Buffer.alloc(160 * 1024, 0x41);
  for (let i = 0; i < original.length; i += 4096) original.writeUInt32LE(i, i);
  await writeFile(sourcePath, original, { mode:0o555 });
  const sourceStatBefore = await stat(sourcePath, { bigint:true });

  // Case 1: grown copy with sparse modifications across 64KB + 4KB boundaries.
  const grown = Buffer.concat([Buffer.from(original), Buffer.from('APPENDED_SEGMENT_DATA')]);
  grown.write('PATCH1', 8192);
  grown.write('PATCH2', 131072 + 4096);
  const dest1 = join(folder, 'dest-grown');
  const res1 = await writePatchedNativeCopy({ sourcePath, destinationPath:dest1, original, binary:grown, minCloneBytes:0 });
  assert.ok((await readFile(dest1)).equals(grown), 'grown copy must be byte-for-byte identical');
  if (process.platform === 'darwin') assert.equal(res1.cloned, true);

  // Case 2: shrunk copy.
  const shrunk = Buffer.from(original.subarray(0, 100 * 1024));
  shrunk.write('SHRUNK', 4096);
  const dest2 = join(folder, 'dest-shrunk');
  await writePatchedNativeCopy({ sourcePath, destinationPath:dest2, original, binary:shrunk, minCloneBytes:0 });
  assert.ok((await readFile(dest2)).equals(shrunk), 'shrunk copy must be byte-for-byte identical');

  // Case 3: in-place mutated buffer (binary.buffer === original.buffer) must fall back to writeFile.
  const inPlace = Buffer.from(original);
  inPlace.write('INPLACE', 0);
  const dest3 = join(folder, 'dest-inplace');
  const res3 = await writePatchedNativeCopy({ sourcePath, destinationPath:dest3, original:inPlace, binary:inPlace, minCloneBytes:0 });
  assert.equal(res3.cloned, false);
  assert.ok((await readFile(dest3)).equals(inPlace));

  // Verify the read-only source file was never modified.
  const sourceStatAfter = await stat(sourcePath, { bigint:true });
  assert.equal(sourceStatAfter.ino, sourceStatBefore.ino);
  assert.equal(sourceStatAfter.mtimeNs, sourceStatBefore.mtimeNs);
  assert.ok((await readFile(sourcePath)).equals(original));
});

test('prepareCachedCliCopy structural equality treats key order and undefined properties identically to JSON', async t => {
  const options = await fixture(t);
  const first = await prepareCachedCliCopy({
    ...options,
    inputs: { adapter: [['a.mjs', 1]], dictionary: { modified: 2, size: 10 }, extra: undefined, mainTokens: null, contextOverridesEnabled: false },
  });
  const second = await prepareCachedCliCopy({
    ...options,
    inputs: { contextOverridesEnabled: false, mainTokens: null, dictionary: { size: 10, modified: 2 }, adapter: [['a.mjs', 1]] },
    build: () => assert.fail('reordered identical inputs must hit warm cache'),
  });
  assert.equal(second.binaryPath, first.binaryPath);
});

test('warm cache hits prune accumulated old versions while preserving current and retained daemon versions', async t => {
  const options = await fixture(t);
  const copies = {};
  for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']) {
    await executable(options.officialCliPath, script(version, 'official'));
    await new Promise(r => setTimeout(r, 15));
    copies[version] = await prepareCachedCliCopy({...options, keepPreviousVersions: 10});
  }
  const buildsRoot = join(options.stateDir, 'builds');
  for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']) {
    await access(join(buildsRoot, version));
  }

  // Fast warm cache hit (source-version.json intact, zero rebuild) prunes unretained 1.1.0 while keeping retained 1.0.0.
  const retainedCopyDir = dirname(copies['1.0.0'].binaryPath);
  const warmFast = await prepareCachedCliCopy({
    ...options,
    keepPreviousVersions: 2,
    build: () => assert.fail('must hit warm cache without rebuilding'),
    isRetainedPath: path => path === retainedCopyDir,
  });
  assert.equal(warmFast.binaryPath, copies['1.4.0'].binaryPath);
  await access(join(buildsRoot, '1.4.0'));
  await access(join(buildsRoot, '1.3.0'));
  await access(join(buildsRoot, '1.2.0'));
  await access(join(buildsRoot, '1.0.0'));
  await assert.rejects(access(join(buildsRoot, '1.1.0')), {code:'ENOENT'});

  // Fail-closed: if isRetainedPath throws during warm hit, launch still succeeds and 1.0.0 is NOT deleted.
  const warmFailClosed = await prepareCachedCliCopy({
    ...options,
    keepPreviousVersions: 2,
    build: () => assert.fail('must hit warm cache without rebuilding'),
    isRetainedPath: () => { throw new Error('probe failed'); },
  });
  assert.equal(warmFailClosed.binaryPath, copies['1.4.0'].binaryPath);
  await access(join(buildsRoot, '1.0.0'));

  // Non-fast warm cache hit (source-version.json missing) also prunes excess versions once unretained.
  await rm(join(buildsRoot, 'source-version.json'));
  const warmSlow = await prepareCachedCliCopy({
    ...options,
    keepPreviousVersions: 2,
    build: () => assert.fail('must hit warm cache without rebuilding'),
    isRetainedPath: () => false,
  });
  assert.equal(warmSlow.binaryPath, copies['1.4.0'].binaryPath);
  await access(join(buildsRoot, '1.4.0'));
  await access(join(buildsRoot, '1.3.0'));
  await access(join(buildsRoot, '1.2.0'));
  await assert.rejects(access(join(buildsRoot, '1.0.0')), {code:'ENOENT'});
});

test('cleanupCliCache cleans expired hud-cache tmp files, legacy identity files, and excess builds safely', async t => {
  const options = await fixture(t);
  const copies = {};
  for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0']) {
    await executable(options.officialCliPath, script(version, 'official'));
    await new Promise(r => setTimeout(r, 15));
    copies[version] = await prepareCachedCliCopy({...options, keepPreviousVersions: 10});
  }
  const buildsRoot = join(options.stateDir, 'builds');
  // Remove source-version.json to verify fallback retention when upgrading from older cache layouts.
  await rm(join(buildsRoot, 'source-version.json'));

  const hudCacheDir = join(options.stateDir, 'hud-cache');
  await mkdir(hudCacheDir, {recursive:true});
  const expiredTmp = join(hudCacheDir, 'stale.tmp');
  const freshTmp = join(hudCacheDir, 'active.tmp');
  const legacyIdentity = join(hudCacheDir, 'abc.db.identity.json');
  const activeMetrics = join(hudCacheDir, 'abc.metrics.json');
  await Promise.all([
    writeFile(expiredTmp, 'old'),
    writeFile(freshTmp, 'new'),
    writeFile(legacyIdentity, '{}'),
    writeFile(activeMetrics, '{}'),
  ]);
  const now = Date.now();
  const oldDate = new Date(now - 15 * 60_000);
  const recentDate = new Date(now - 60_000);
  await utimes(expiredTmp, oldDate, oldDate);
  await utimes(freshTmp, recentDate, recentDate);

  const retained100 = dirname(copies['1.0.0'].binaryPath);
  const first = await cleanupCliCache({
    stateDir: options.stateDir,
    keepPreviousVersions: 2,
    isRetainedPath: path => path === retained100,
    now,
  });
  assert.deepEqual(first, { removedVersions: 1, removedTmpFiles: 1, removedIdentityFiles: 1 });
  await assert.rejects(access(expiredTmp), {code:'ENOENT'});
  await assert.rejects(access(legacyIdentity), {code:'ENOENT'});
  await access(freshTmp);
  await access(activeMetrics);
  await access(join(buildsRoot, '1.4.0'));
  await access(join(buildsRoot, '1.3.0'));
  await access(join(buildsRoot, '1.2.0'));
  await access(join(buildsRoot, '1.0.0'));
  await assert.rejects(access(join(buildsRoot, '1.1.0')), {code:'ENOENT'});

  const second = await cleanupCliCache({
    stateDir: options.stateDir,
    keepPreviousVersions: 2,
    isRetainedPath: () => false,
    now,
  });
  assert.deepEqual(second, { removedVersions: 1, removedTmpFiles: 0, removedIdentityFiles: 0 });
  await assert.rejects(access(join(buildsRoot, '1.0.0')), {code:'ENOENT'});
});
