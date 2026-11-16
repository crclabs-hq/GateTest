'use strict';

/**
 * The fix flow reads a file, asks a model to change it and writes the result
 * back. A read the git host refused (429, 5xx, timeout, network) is NOT an
 * empty file and NOT a missing one: building a fix from "" would propose to
 * overwrite the real file with whatever the model invents. This turns a
 * three-state blob read (gluecron-client.ts `readBlob`: ok | absent |
 * unreadable) into the one sentence the fix report carries, or null when the
 * content may be used. One definition for the route and the workspace
 * hydrator (Doctrine 4).
 */

/**
 * @param {string} filePath
 * @param {{state:'ok'|'absent'|'unreadable', content:string, status:number|string|null}} read
 * @returns {string|null} why this file is not fixed, or null when `read.content` is the file
 */
function sourceReadProblem(filePath, read) {
  if (!read || read.state === 'unreadable') {
    const why = read && read.status !== null && read.status !== undefined ? ` (${/^\d+$/.test(String(read.status)) ? 'HTTP ' : ''}${read.status})` : '';
    return `Could not read ${filePath} from the git host${why} - not checked, no fix was built from it`;
  }
  if (read.state === 'absent') return `${filePath} was not found on the default branch - no fix was built`;
  if (!read.content) return `${filePath} is empty - nothing to fix`;
  return null;
}

module.exports = { sourceReadProblem };
