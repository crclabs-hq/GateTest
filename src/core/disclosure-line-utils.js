'use strict';
// One definition of "is this source line a comment" for the disclosure rules.
function isComment(line) {
  const t = line.trim();
  return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*');
}

module.exports = { isComment };
