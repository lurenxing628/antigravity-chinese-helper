import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const versionPattern = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/;
function same(first, second) {
  if (first === second) return true;
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false;
  if (Array.isArray(first)) {
    if (!Array.isArray(second) || first.length !== second.length) return false;
    for (let i = 0; i < first.length; i++) if (!same(first[i], second[i])) return false;
    return true;
  }
  if (Array.isArray(second)) return false;
  const firstKeys = Object.keys(first);
  let secondCount = 0;
  for (const key in second) {
    if (Object.hasOwn(second, key) && second[key] !== undefined) secondCount++;
  }
  let firstCount = 0;
  for (let i = 0; i < firstKeys.length; i++) {
    const key = firstKeys[i], value = first[key];
    if (value === undefined) continue;
    firstCount++;
    if (!Object.hasOwn(second, key) || !same(value, second[key])) return false;
  }
  return firstCount === secondCount;
}

async function identity(path) {
  const file = await stat(path, {bigint:true});
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String);
}

async function cliVersion(path) {
  const {stdout} = await exec(path, ['--version'], {timeout:10000, maxBuffer:65536,
    env:{...process.env, AGY_CLI_DISABLE_AUTO_UPDATE:'true'}});
  const version = stdout.trim();
  if (!versionPattern.test(version)) throw new Error('Antigravity CLI 未返回有效版本号');
  return version;
}

function versionFolder(root, version, inputs) {
  const folder = join(root, version);
  return inputs.contextOverridesEnabled ? join(folder, `context-${inputs.mainTokens ?? 'default'}`) : folder;
}

async function activeCopy(folder, version) {
  try {
    // Resolve the pointer once: receipt and executable must come from the same publication.
    const directory = await realpath(join(folder, 'current'));
    const binaryPath = join(directory, 'agy');
    const [rawReceipt, artifact] = await Promise.all([
      readFile(join(directory, 'copy.json'), 'utf8'),
      identity(binaryPath),
    ]);
    const receipt = JSON.parse(rawReceipt);
    if (receipt?.version === version && receipt.localization?.translated > 0 &&
        same(receipt.artifact, artifact)) return {receipt, binaryPath};
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

function launchInfo({receipt, binaryPath}) {
  return {binaryPath, version:receipt.version, layout:receipt.layout, localization:receipt.localization};
}

async function writeReceipt(directory, receipt) {
  const temporary = await mkdtemp(join(directory, '.receipt-'));
  const pending = join(temporary, 'copy.json');
  try {
    await writeFile(pending, `${JSON.stringify(receipt, null, 2)}\n`, {mode:0o600});
    await rename(pending, join(directory, 'copy.json'));
  } finally {
    await rm(temporary, {recursive:true, force:true});
  }
}

async function previousCopy(root, sourcePath, inputs, requireScreen) {
  let latest = null;
  for (const entry of await readdir(root, {withFileTypes:true})) {
    if (!entry.isDirectory() || !versionPattern.test(entry.name)) continue;
    const candidate = await activeCopy(versionFolder(root, entry.name, inputs), entry.name);
    if (candidate && (!requireScreen || candidate.receipt.screenVerified) && (candidate.receipt.automatic || candidate.receipt.source?.path === sourcePath) &&
        (!latest || candidate.receipt.builtAt > latest.receipt.builtAt)) latest = candidate;
  }
  return latest;
}

async function publish(folder, directory) {
  const pending = join(directory, '.current');
  const previous = await readlink(join(folder, 'current')).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (previous) {
    // Another terminal may already have selected the previous immutable executable.
    // Give it a fresh retention window before changing the pointer.
    const now = new Date();
    await utimes(join(folder, previous), now, now).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  await symlink(basename(directory), pending);
  await rename(pending, join(folder, 'current'));
}

async function updatePublicPaths(folder, directory) {
  // Retain the documented per-version paths, including on migration from an old regular file.
  for (const file of ['agy', 'copy.json']) {
    const path = join(folder, file), target = `current/${file}`;
    const existing = await readlink(path).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error;
    });
    if (existing === target) continue;
    const pending = join(directory, `.link-${file}`);
    await symlink(target, pending);
    await rename(pending, path);
  }
}

async function clearRetired(folder, isRetainedPath) {
  const current = await readlink(join(folder, 'current'));
  const cutoff = Date.now() - 86400000;
  for (const entry of await readdir(folder, {withFileTypes:true})) {
    if (!entry.isDirectory() || !/^\.copy-[a-z0-9]{6}$/i.test(entry.name) || entry.name === current) continue;
    const path = join(folder, entry.name);
    if (isRetainedPath && await isRetainedPath(await realpath(path).catch(() => path))) continue;
    const info = await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (info?.mtimeMs < cutoff) await rm(path, {recursive:true, force:true});
  }
}

const SOURCE_VERSION_FILE = 'source-version.json';
const DEFAULT_KEEP_PREVIOUS_VERSIONS = 2;
const DEFAULT_ORPHAN_TMP_MAX_AGE_MS = 10 * 60_000;

async function readSourceVersion(root) {
  try {
    const data = JSON.parse(await readFile(join(root, SOURCE_VERSION_FILE), 'utf8'));
    if (data && typeof data.sourcePath === 'string' && Array.isArray(data.stamp) &&
        typeof data.version === 'string' && versionPattern.test(data.version)) {
      return data;
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function writeSourceVersion(root, data) {
  await mkdir(root, {recursive:true, mode:0o700});
  const temporary = await mkdtemp(join(root, '.source-version-'));
  const pending = join(temporary, SOURCE_VERSION_FILE);
  try {
    await writeFile(pending, `${JSON.stringify(data, null, 2)}\n`, {mode:0o600});
    await rename(pending, join(root, SOURCE_VERSION_FILE));
  } finally {
    await rm(temporary, {recursive:true, force:true});
  }
}

async function isDirectoryRetained(directory, isRetainedPath) {
  if (!isRetainedPath) return false;
  if (await isRetainedPath(await realpath(directory).catch(() => directory))) return true;
  let entries;
  try { entries = await readdir(directory, {withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (/^\.copy-[a-z0-9]{6}$/i.test(entry.name)) {
      const copyPath = join(directory, entry.name);
      if (await isRetainedPath(await realpath(copyPath).catch(() => copyPath))) return true;
    } else if (entry.name.startsWith('context-')) {
      if (await isDirectoryRetained(join(directory, entry.name), isRetainedPath)) return true;
    }
  }
  return false;
}

async function versionTimestamp(directory, version) {
  const direct = await activeCopy(directory, version);
  let latest = direct?.receipt?.builtAt ?? 0;
  let entries;
  try { entries = await readdir(directory, {withFileTypes:true}); }
  catch { entries = []; }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('context-')) {
      const sub = await activeCopy(join(directory, entry.name), version);
      if (sub?.receipt?.builtAt > latest) latest = sub.receipt.builtAt;
    }
  }
  if (latest > 0) return latest;
  const info = await stat(directory).catch(() => null);
  return info?.mtimeMs ?? 0;
}

export async function clearOldVersions(root, currentVersion, isRetainedPath, keepPrevious = DEFAULT_KEEP_PREVIOUS_VERSIONS) {
  const keep = Number.isInteger(keepPrevious) && keepPrevious >= 0 ? keepPrevious : DEFAULT_KEEP_PREVIOUS_VERSIONS;
  let entries;
  try { entries = await readdir(root, {withFileTypes:true}); }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  const hasCurrent = Boolean(currentVersion) && entries.some(entry => entry.isDirectory() && entry.name === currentVersion);
  const otherEntries = entries.filter(
    entry => entry.isDirectory() && versionPattern.test(entry.name) && (!hasCurrent || entry.name !== currentVersion)
  );
  const limit = hasCurrent ? keep : keep + 1;
  if (otherEntries.length <= limit) return 0;
  const others = await Promise.all(otherEntries.map(async entry => {
    const path = join(root, entry.name);
    const timestamp = await versionTimestamp(path, entry.name);
    return {name:entry.name, path, timestamp};
  }));
  others.sort((left, right) => right.timestamp - left.timestamp);
  let removed = 0;
  for (const candidate of others.slice(limit)) {
    if (await isDirectoryRetained(candidate.path, isRetainedPath)) continue;
    try {
      await rm(candidate.path, {recursive:true, force:true});
      removed++;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

async function clearOldVersionsOnWarmHit(root, currentVersion, isRetainedPath, keepPrevious) {
  try {
    await clearOldVersions(root, currentVersion, isRetainedPath, keepPrevious);
  } catch {
    // Warm-path pruning is best-effort and must never block launching a verified cached copy.
  }
}

export async function cleanupCliCache({
  stateDir,
  currentVersion = null,
  isRetainedPath,
  keepPreviousVersions = DEFAULT_KEEP_PREVIOUS_VERSIONS,
  orphanTmpMaxAgeMs = DEFAULT_ORPHAN_TMP_MAX_AGE_MS,
  now = Date.now(),
}) {
  const resolvedStateDir = resolve(stateDir);
  const hudCacheDir = join(resolvedStateDir, 'hud-cache');
  let removedTmpFiles = 0;
  let removedIdentityFiles = 0;
  let hudEntries = [];
  try { hudEntries = await readdir(hudCacheDir, {withFileTypes:true}); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const entry of hudEntries) {
    if (!entry.isFile()) continue;
    const fullPath = join(hudCacheDir, entry.name);
    if (entry.name.endsWith('.db.identity.json')) {
      try {
        await unlink(fullPath);
        removedIdentityFiles++;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    } else if (entry.name.endsWith('.tmp')) {
      try {
        const info = await stat(fullPath);
        if (now - info.mtimeMs >= orphanTmpMaxAgeMs) {
          await unlink(fullPath);
          removedTmpFiles++;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  const buildsRoot = join(resolvedStateDir, 'builds');
  const activeVersion = currentVersion ?? (await readSourceVersion(buildsRoot))?.version ?? null;
  const removedVersions = await clearOldVersions(buildsRoot, activeVersion, isRetainedPath, keepPreviousVersions);
  return {removedVersions, removedTmpFiles, removedIdentityFiles};
}

class SourceChanged extends Error {}
class InvalidCandidate extends Error {}

async function prepare({officialCliPath, stateDir, inputs, build, allowFallback, isIncompatible, verifyCandidate, isRetainedPath, keepPreviousVersions = DEFAULT_KEEP_PREVIOUS_VERSIONS}) {
  const root = join(resolve(stateDir), 'builds');
  const sourcePath = await realpath(officialCliPath);
  const [stamp, cachedSource] = await Promise.all([identity(sourcePath), readSourceVersion(root)]);
  const source = {path:sourcePath, stamp};
  const assertSource = async () => {
    if (!same(stamp, await identity(officialCliPath))) throw new SourceChanged('官方 CLI 正在更新，请重新启动 agy-zh');
  };
  if (cachedSource && cachedSource.sourcePath === sourcePath && same(cachedSource.stamp, stamp)) {
    const fastFolder = versionFolder(root, cachedSource.version, inputs);
    const fastCached = await activeCopy(fastFolder, cachedSource.version);
    if (fastCached && same(fastCached.receipt.source, source) && same(fastCached.receipt.inputs, inputs) &&
        (!verifyCandidate || fastCached.receipt.screenVerified)) {
      if (allowFallback && !fastCached.receipt.automatic) {
        await writeReceipt(dirname(fastCached.binaryPath), {...fastCached.receipt, automatic:true});
      }
      await clearOldVersionsOnWarmHit(root, cachedSource.version, isRetainedPath, keepPreviousVersions);
      return launchInfo(fastCached);
    }
  }
  const version = await cliVersion(sourcePath);
  await assertSource();
  const folder = versionFolder(root, version, inputs);
  await mkdir(folder, {recursive:true, mode:0o700});
  await writeSourceVersion(root, {sourcePath, stamp, version});
  const cached = await activeCopy(folder, version);
  if (cached && same(cached.receipt.source, source) && same(cached.receipt.inputs, inputs) &&
      (!verifyCandidate || cached.receipt.screenVerified)) {
    // A default launch makes this exact copy eligible for fallback if the official CLI moves.
    if (allowFallback && !cached.receipt.automatic) {
      await writeReceipt(dirname(cached.binaryPath), {...cached.receipt, automatic:true});
    }
    await clearOldVersionsOnWarmHit(root, version, isRetainedPath, keepPreviousVersions);
    return launchInfo(cached);
  }

  const directory = await mkdtemp(join(folder, '.copy-')), destinationPath = join(directory, 'agy');
  let committed = false;
  try {
    const {layout = null, localization} = await build({sourcePath, destinationPath, version});
    if (!(localization?.translated > 0)) throw new InvalidCandidate('当前 CLI 未生成可用的汉化文案');
    let builtVersion;
    try { builtVersion = await cliVersion(destinationPath); }
    catch (error) { throw new InvalidCandidate('新版汉化副本无法启动', {cause:error}); }
    if (builtVersion !== version) throw new InvalidCandidate('汉化副本与官方 CLI 版本不一致');
    if (verifyCandidate) {
      try { await verifyCandidate(destinationPath); }
      catch (error) { throw new InvalidCandidate(error.message, {cause:error}); }
    }
    await assertSource();
    const receipt = {version, source, inputs, automatic:allowFallback, screenVerified:Boolean(verifyCandidate), artifact:await identity(destinationPath), builtAt:Date.now(), layout, localization};
    await writeReceipt(directory, receipt);
    await publish(folder, directory);
    committed = true;
    await updatePublicPaths(folder, directory);
    await clearRetired(folder, isRetainedPath);
    await clearOldVersions(root, version, isRetainedPath, keepPreviousVersions);
    return launchInfo({receipt, binaryPath:await realpath(destinationPath)});
  } catch (error) {
    await assertSource();
    if (!allowFallback || !(error instanceof InvalidCandidate || isIncompatible(error))) throw error;
    const previous = await previousCopy(root, sourcePath, inputs, Boolean(verifyCandidate));
    if (!previous) throw error;
    return {...launchInfo(previous), fallback:{version, reason:error.message}};
  } finally {
    if (!committed) await rm(directory, {recursive:true, force:true});
  }
}

export async function prepareCachedCliCopy(options) {
  const args = {allowFallback:false, isIncompatible:() => false, ...options};
  try { return await prepare(args); }
  catch (error) { if (!(error instanceof SourceChanged)) throw error; }
  return prepare(args);
}
