import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { link, lstat, mkdir, open, rename as fsRename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { assertNoPathLinks } from './path-safety.mjs';

export function inside(root, target) {
  const path = relative(root, target);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

export function isStrictAbsolute(file, { rejectC1 = false } = {}) {
  if (typeof file !== 'string' || !file.trim() || /[\x00-\x1f]/.test(file)) return false;
  if (rejectC1 && /[\x7f-\x9f]/.test(file)) return false;
  if (process.platform === 'win32') return /^[a-z]:[\\/]/i.test(file) && !file.slice(2).includes(':');
  return isAbsolute(file);
}

function resolveSyntax(file, root) {
  if (typeof file !== 'string' || !file.trim() || /[\x00-\x1f]/.test(file)) throw new TypeError('Expected a local path');
  if (process.platform === 'win32' && (/^[\\/]/.test(file) || /^[a-z]:(?![\\/])/i.test(file))) throw new TypeError('Expected a local drive absolute path');
  if (!root && !isStrictAbsolute(file)) throw new TypeError('Expected a local drive absolute path');
  const path = root ? resolve(root, file) : resolve(file);
  if (process.platform === 'win32' && (!/^[a-z]:\\/i.test(path) || path.slice(2).includes(':'))) throw new TypeError('Expected a local drive path');
  return path;
}

export function resolveLocal(file, root) {
  const path = resolveSyntax(file, root);
  if (root && !inside(root, path)) throw new TypeError('Path outside workspace');
  return path;
}

function splitLocalParts(p) {
  const { root } = parse(p);
  const rest = p.slice(root.length).split(/[\\/]+/).filter(Boolean);
  return { driveRoot: root, parts: rest };
}

export async function localPath(file, root, { allowMissing = false, rootVerified = false } = {}) {
  const rejectLink = () => { throw new TypeError('Refusing redirected path outside the selected location'); };
  const actualRoot = root === undefined ? undefined : rootVerified ? resolveLocal(root) : await assertNoPathLinks(resolveLocal(root), rejectLink);
  const candidate = resolveSyntax(file, actualRoot);
  if (actualRoot !== undefined && !inside(actualRoot, candidate)) {
    let allowedAlias = false;
    if (process.platform === 'win32') {
      const { driveRoot: rootDrive, parts: rootParts } = splitLocalParts(actualRoot);
      const { driveRoot: candidateDrive, parts: candidateParts } = splitLocalParts(candidate);
      if (rootDrive.toLowerCase() === candidateDrive.toLowerCase() && candidateParts.length >= rootParts.length) {
        const hasAliasCandidate = rootParts.every((part, i) =>
          candidateParts[i].toLowerCase() === part.toLowerCase() || candidateParts[i].includes('~')
        );
        if (hasAliasCandidate) {
          const prefix = join(candidateDrive, ...candidateParts.slice(0, rootParts.length));
          const canonicalPrefix = await assertNoPathLinks(prefix, rejectLink);
          if (inside(actualRoot, canonicalPrefix)) allowedAlias = true;
        }
      }
    }
    if (!allowedAlias) throw new TypeError('Path outside workspace');
  }
  if (!allowMissing) {
    const leaf = await lstat(candidate);
    if (leaf.isSymbolicLink()) rejectLink();
  }
  const actual = await assertNoPathLinks(candidate, rejectLink, actualRoot);
  if (actualRoot !== undefined && !inside(actualRoot, actual)) rejectLink();
  return actual;
}

export function sameFileIdentity(a, b, { checkSize = false, checkMtime = false } = {}) {
  if (typeof a?.ino !== 'bigint' || a.ino <= 0n || a.ino !== b?.ino) return false;
  if (typeof a.dev !== 'bigint' || a.dev <= 0n || a.dev !== b.dev) return false;
  if (checkSize && (typeof a.size !== 'bigint' || a.size !== b.size)) return false;
  if (checkMtime && (typeof a.mtimeNs !== 'bigint' || a.mtimeNs <= 0n || a.mtimeNs !== b.mtimeNs)) return false;
  return true;
}

export async function readBytes(file, maxBytes, signal) {
  signal?.throwIfAborted();
  const pre = await lstat(file, { bigint: true });
  if (pre.isSymbolicLink() || !pre.isFile()) throw new TypeError('Expected a regular file');
  const openFlags = fsConstants.O_RDONLY | (process.platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await open(file, openFlags);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || !sameFileIdentity(pre, info)) throw new TypeError('Expected a regular file');
    if (info.size > BigInt(maxBytes)) throw new RangeError(`Input exceeds ${maxBytes} bytes`);
    const expectedSize = Number(info.size);
    const bytes = Buffer.allocUnsafe(expectedSize + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (offset !== expectedSize) throw new Error('Input size changed during read');
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export function utf8(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// Validate byte size, nesting depth, and duplicate (including unicode-escaped)
// keys before JSON.parse so deep or ambiguous JSON never executes unchecked.
export function parseStrictJson(text, { maxBytes = 256 * 1024, maxDepth = 32, label = 'JSON document' } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new TypeError(`Invalid ${label} size`);
  }
  const stack = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/g)) {
    if (token === '{' || token === '[') {
      if (stack.length >= maxDepth) throw new RangeError(`${label} exceeds ${maxDepth} nesting levels`);
      stack.push(new Set());
    } else if (token === '}' || token === ']') {
      stack.pop();
    } else if (token.endsWith(':')) {
      const name = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1);
      if (!keys || keys.has(name)) throw new SyntaxError(`Duplicate ${label} key: ${name}`);
      keys.add(name);
    }
  }
  const value = JSON.parse(text, (_, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new SyntaxError(`Non-finite ${label} number`);
    return v;
  });
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SyntaxError(`Expected ${label} object`);
  return value;
}

export async function writeAtomic(file, value, { root, immutable = false, exclusive = false, mode = 0o600, rename = fsRename, signal, onConflict } = {}) {
  signal?.throwIfAborted();
  const bytes = Buffer.isBuffer(value)
    ? value
    : typeof value === 'string'
      ? Buffer.from(value, 'utf8')
      : Buffer.from(JSON.stringify(value) + '\n', 'utf8');
  const target = await localPath(file, root, { allowMissing: true });
  await mkdir(dirname(target), { recursive: true });
  await localPath(dirname(target), root);
  const tmp = target + '.' + randomUUID() + '.tmp';
  const handle = await open(tmp, 'wx', mode);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    if (immutable || exclusive) {
      // Atomic create-if-absent. When immutable (and not exclusive), a collision
      // is acceptable only if the existing bytes match exactly.
      try { await link(tmp, target); }
      catch (error) { if (exclusive || error.code !== 'EEXIST') throw error; }
      if (immutable && !exclusive) {
        let actual;
        try { actual = await readBytes(await localPath(target, root), bytes.length, signal); }
        catch (error) {
          if (error instanceof RangeError && onConflict) onConflict();
          throw error;
        }
        if (!actual.equals(bytes)) {
          if (onConflict) onConflict();
          throw new Error('Immutable artifact changed');
        }
      }
    } else {
      await rename(tmp, target);
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return target;
}
