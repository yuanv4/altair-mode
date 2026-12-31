import { readdir, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { localPath } from '../../src/fs-safety.mjs';
export { inside, isStrictAbsolute, resolveLocal, localPath, sameFileIdentity, readBytes, utf8, parseStrictJson, writeAtomic } from '../../src/fs-safety.mjs';

export async function projectPath(file, root) {
  if (file === undefined) {
    if (!root) throw new TypeError('Specify an absolute project .uproject file');
    const matches = (await readdir(root, { withFileTypes: true })).filter(entry =>
      !entry.isDirectory() && extname(entry.name).toLowerCase() === '.uproject');
    if (matches.length !== 1) throw new TypeError(matches.length
      ? 'Multiple projects found. Specify a project .uproject file'
      : 'No project found. Specify a project .uproject file');
    file = join(root, matches[0].name);
  }
  if (typeof file !== 'string' || extname(file).toLowerCase() !== '.uproject') throw new TypeError('Expected a project .uproject file');
  const project = await localPath(file, root);
  if (!(await stat(project)).isFile()) throw new TypeError('Project must be a file');
  if (sep === '/' && project.includes('\\')) throw new TypeError('Backslashes in project paths are not supported');
  return project.replaceAll('\\', '/');
}
