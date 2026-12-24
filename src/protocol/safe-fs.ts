import fs from 'node:fs';
import path from 'node:path';

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const READ_CHUNK_BYTES = 65_536;

/**
 * Atomically open and read a regular file without following symlinks (`O_NOFOLLOW | O_NONBLOCK`)
 * and strictly bounded to `maxBytes` (preventing TOCTOU symlink swaps, FIFO hangs, and OOM).
 */
export function readFileNoFollowSync(absPath: string, maxBytes = 1_048_576): Buffer | null {
  if (O_NOFOLLOW === 0) {
    try {
      const lst = fs.lstatSync(absPath);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.size > maxBytes) {
        return null;
      }
    } catch {
      return null;
    }
  }

  let fd: number;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return null;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    const allocSize = Math.min(Math.max(st.size, 0), maxBytes);
    if (allocSize === 0) {
      const probe = Buffer.allocUnsafe(1);
      const n = fs.readSync(fd, probe, 0, 1, null);
      if (n === 0) return Buffer.alloc(0);
      // File grew after fstat (or virtual file with st.size === 0): read bounded chunks
      const parts: Buffer[] = [probe.subarray(0, n)];
      let total = n;
      while (total <= maxBytes) {
        const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - total + 1));
        const readNow = fs.readSync(fd, chunk, 0, chunk.length, null);
        if (readNow <= 0) break;
        total += readNow;
        if (total > maxBytes) return null;
        parts.push(chunk.subarray(0, readNow));
      }
      return Buffer.concat(parts, total);
    }

    const buf = Buffer.allocUnsafe(allocSize + 1);
    let offset = 0;
    while (offset <= maxBytes) {
      const want = Math.min(READ_CHUNK_BYTES, buf.length - offset);
      if (want <= 0) break;
      const n = fs.readSync(fd, buf, offset, want, null);
      if (n <= 0) break;
      offset += n;
      if (offset > maxBytes) {
        return null;
      }
    }
    return buf.subarray(0, offset);
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * Open a regular file asynchronously with `O_NOFOLLOW | O_NONBLOCK` and verify `fstat().isFile()`.
 * Caller owns closing the returned `FileHandle` (or transferring ownership to `fh.createReadStream({ autoClose: true })`).
 */
export async function openReadNoFollowAsync(
  absPath: string
): Promise<{ fh: fs.promises.FileHandle; stat: fs.Stats } | null> {
  if (O_NOFOLLOW === 0) {
    try {
      const lst = await fs.promises.lstat(absPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
    } catch {
      return null;
    }
  }

  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(absPath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return null;
  }

  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      await fh.close().catch(() => {});
      return null;
    }
    return { fh, stat };
  } catch {
    await fh.close().catch(() => {});
    return null;
  }
}

/**
 * Write UTF-8 text to a file refusing symbolic links via `lstatSync` + atomic `O_NOFOLLOW | O_NONBLOCK`.
 */
export function writeFileNoFollowSync(
  absPath: string,
  content: string,
  options?: { exclusive?: boolean }
): void {
  const resolved = path.resolve(absPath);
  try {
    const existingLst = fs.lstatSync(resolved);
    if (existingLst.isSymbolicLink() || !existingLst.isFile()) {
      throw new Error(
        `Security guard: refusing to overwrite symbolic link or non-file (${absPath})`
      );
    }
    if (options?.exclusive) {
      const e = new Error(`EEXIST: file already exists, open '${absPath}'`) as NodeJS.ErrnoException;
      e.code = 'EEXIST';
      throw e;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const writeFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    (options?.exclusive ? fs.constants.O_EXCL : fs.constants.O_TRUNC) |
    O_NOFOLLOW |
    O_NONBLOCK;

  let fd: number;
  try {
    fd = fs.openSync(resolved, writeFlags, 0o644);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new Error(`Security guard: refusing to overwrite symbolic link (${absPath})`);
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Security guard: refusing to write to non-regular file (${absPath})`);
    }
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * Verify and create a directory strictly contained within `realRepoRoot`, rejecting
 * any symbolic link at every intermediate and leaf path segment.
 */
export function ensureContainedDirNoSymlinkSync(
  realRepoRoot: string,
  dirAbs: string,
  label: string
): void {
  const rootPrefix = realRepoRoot.endsWith(path.sep) ? realRepoRoot : realRepoRoot + path.sep;
  const resolved = path.resolve(dirAbs);
  if (resolved !== realRepoRoot && !resolved.startsWith(rootPrefix)) {
    throw new Error(`Security guard: ${label} escapes repository root`);
  }

  const rel = path.relative(realRepoRoot, resolved);
  if (rel && rel !== '.') {
    const segments = rel.split(path.sep).filter(Boolean);
    let cur = realRepoRoot;
    for (const seg of segments) {
      if (seg === '..' || seg === '.') {
        throw new Error(`Security guard: ${label} escapes repository root`);
      }
      cur = path.join(cur, seg);
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(cur);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          throw err;
        }
      }
      if (st !== null) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(
            `Security guard: refusing to use symbolic link or non-directory for ${label}`
          );
        }
      } else {
        fs.mkdirSync(cur);
      }
    }
  }

  const realDir = fs.realpathSync.native(resolved);
  if (realDir !== realRepoRoot && !realDir.startsWith(rootPrefix)) {
    throw new Error(`Security guard: canonical ${label} escapes repository root`);
  }
}

/**
 * Write UTF-8 text strictly inside `realRepoRoot`, verifying every ancestor directory is a
 * contained non-symlink directory and opening the target file with `O_NOFOLLOW`.
 */
export function writeContainedFileNoFollowSync(
  realRepoRoot: string,
  targetAbs: string,
  content: string,
  options?: { exclusive?: boolean }
): void {
  const rootPrefix = realRepoRoot.endsWith(path.sep) ? realRepoRoot : realRepoRoot + path.sep;
  const resolved = path.resolve(targetAbs);
  if (!resolved.startsWith(rootPrefix)) {
    throw new Error(`Security guard: refusing to write outside repository root (${targetAbs})`);
  }

  const parentDir = path.dirname(resolved);
  const relParent = path.relative(realRepoRoot, parentDir);
  if (relParent && relParent !== '.') {
    const segments = relParent.split(path.sep).filter(Boolean);
    let cur = realRepoRoot;
    for (const seg of segments) {
      cur = path.join(cur, seg);
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(
          `Security guard: refusing to write inside symbolic-link directory (${parentDir})`
        );
      }
    }
  }

  const realParent = fs.realpathSync.native(parentDir);
  if (realParent !== realRepoRoot && !realParent.startsWith(rootPrefix)) {
    throw new Error('Security guard: target parent directory escapes repository root');
  }

  writeFileNoFollowSync(resolved, content, options);
}
