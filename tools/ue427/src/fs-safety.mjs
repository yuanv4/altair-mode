import { lstat, open } from 'node:fs/promises';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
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

export async function readBytes(file, maxBytes, signal) {
  signal?.throwIfAborted();
  if (!(await lstat(file)).isFile()) throw new TypeError('Expected a regular file');
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new TypeError('Expected a regular file');
    if (info.size > maxBytes) throw new RangeError(`Input exceeds ${maxBytes} bytes`);
    const bytes = Buffer.allocUnsafe(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (offset !== info.size) throw new Error('Input size changed during read');
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}

export function utf8(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
