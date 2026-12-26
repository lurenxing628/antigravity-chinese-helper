import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const MIN_CLONE_BYTES = 4 * 1024 * 1024;
const DIFF_CHUNK_BYTES = 65536;
const debugProfile = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.get-task-allow</key><true/>
  <key>com.apple.security.cs.allow-jit</key><true/>
</dict></plist>
`;

/**
 * Write a transformed binary. On macOS APFS, large binaries where `binary` is
 * a separate Buffer from `original` are cloned via CoW (`cp -c`) and patched
 * in-place only on modified byte ranges, avoiding a 300+ MB full copy and
 * sharing unmodified blocks on disk. Falls back cleanly to `writeFile`.
 */
export async function writePatchedNativeCopy({
  sourcePath,
  destinationPath,
  original,
  binary,
  minCloneBytes = MIN_CLONE_BYTES,
}) {
  if (process.platform === 'darwin' && original && binary &&
      binary.buffer !== original.buffer && original.length >= minCloneBytes) {
    let cloned = false;
    try {
      const clonePromise = exec('/bin/cp', ['-c', sourcePath, destinationPath], { timeout: 10000 });
      const minLen = Math.min(original.length, binary.length);
      const ranges = [];
      let start = -1;
      for (let off = 0; off < minLen; off += DIFF_CHUNK_BYTES) {
        const end = off + DIFF_CHUNK_BYTES < minLen ? off + DIFF_CHUNK_BYTES : minLen;
        if (!original.subarray(off, end).equals(binary.subarray(off, end))) {
          if (start < 0) start = off;
        } else if (start >= 0) {
          ranges.push([start, off]);
          start = -1;
        }
      }
      if (start >= 0) ranges.push([start, minLen]);
      if (binary.length > minLen) ranges.push([minLen, binary.length]);
      await clonePromise;
      cloned = true;
      await chmod(destinationPath, 0o755);
      const fh = await open(destinationPath, 'r+');
      try {
        if (binary.length !== original.length) await fh.truncate(binary.length);
        for (const [from, to] of ranges) {
          let written = from;
          while (written < to) {
            const { bytesWritten } = await fh.write(binary, written, to - written, written);
            if (!bytesWritten) throw new Error('APFS clone patch write stalled');
            written += bytesWritten;
          }
        }
      } finally {
        await fh.close();
      }
      return { cloned: true, dirtyRanges: ranges.length };
    } catch {
      if (cloned) await rm(destinationPath, { force: true }).catch(() => {});
    }
  }
  await writeFile(destinationPath, binary, { mode: 0o755 });
  return { cloned: false, dirtyRanges: 0 };
}

/** Transform and sign an owned executable. The official installation is read-only. */
export async function prepareSignedNativeCopy({ sourcePath, destinationPath, transform, debugEntitlements = false }) {
  const source = await realpath(sourcePath), destination = resolve(destinationPath);
  if (source === destination) throw new Error('助手副本不能覆盖官方程序');
  const folder = dirname(destination);
  await mkdir(folder, { recursive:true, mode:0o700 });
  const temporary = await mkdtemp(join(folder, '.prepare-'));
  const binaryPath = join(temporary, basename(destination));
  try {
    const original = await readFile(source);
    const result = await transform(original);
    await writePatchedNativeCopy({ sourcePath: source, destinationPath: binaryPath, original, binary: result.binary });
    const args = ['--force', '--sign', '-', '--timestamp=none'];
    let entitlements = debugProfile;
    if (!debugEntitlements) {
      // The desktop server uses hardened runtime and its own JIT entitlement.
      // Keep the source entitlements when signing the localized executable.
      args.push('--options', 'runtime');
      const result = await exec('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', source]);
      entitlements = result.stdout;
    }
    if (entitlements.trim()) {
      const entitlementsPath = join(temporary, 'entitlements.plist');
      await writeFile(entitlementsPath, entitlements, { mode:0o600 });
      args.push('--entitlements', entitlementsPath);
    }
    await exec('/usr/bin/codesign', [...args, binaryPath],
      { timeout:30000, maxBuffer:1024 * 1024 });
    await exec('/usr/bin/codesign', ['--verify', '--strict', binaryPath], { timeout:30000, maxBuffer:1024 * 1024 });
    await rename(binaryPath, destination);
    const { binary, ...details } = result;
    return { ...details, binaryPath:await realpath(destination) };
  } finally {
    await rm(temporary, { recursive:true, force:true });
  }
}
