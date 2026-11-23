'use strict';

/**
 * The line-anchored detection `sqlMigrations` and `dataIntegrity` used before the token reader existed (main's
 * behaviour). It is the FALLBACK for a file the token reader could not finish (a step budget, a throw): that file is
 * reported NOT CHECKED, and whatever this finds still blocks as it did on main, so a crafted file cannot buy a
 * quiet pass by making the better reader give up. It excuses nothing.
 */

const { blankComments } = require('./migration-tokens');

const NAME = '(?:[`"\\[]?[A-Za-z_][\\w$]*[`"\\]]?\\.)*[`"\\[]?([A-Za-z_][\\w$]*)[`"\\]]?';

/** Same event shape as analyzeSql: { destructive: [{ rule, line, excused: false, ... }], dropIndexes: [] }. */
function legacyAnalysis(content) {
  const lines = blankComments(content).split(/\r?\n/);
  const fileHasIfExists = /if\s+exists/i.test(lines.join('\n'));
  const destructive = [];
  const push = (rule, i, extra = {}) => destructive.push({ rule, line: i + 1, pos: i, excused: false, ...extra });
  const dropTable = new RegExp(`^\\s*DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?${NAME}`, 'i');
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t) continue;
    const upper = t.toUpperCase();
    if (/\bDROP\s+COLUMN\b/.test(upper)) push('drop-column', i);
    const dt = dropTable.exec(t);
    if (dt) push('drop-table', i, { name: { last: dt[1], key: dt[1], parts: [dt[1]] }, ifExists: fileHasIfExists });
    const add = upper.match(/ADD\s+COLUMN\s+\S+\s+([^,;]+)/);
    if (add && /\bNOT\s+NULL\b/.test(add[1]) && !/\bDEFAULT\b/.test(add[1])
      && !/\b(?:SMALL|BIG)?SERIAL[248]?\b/.test(add[1]) && !/\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/.test(add[1])) push('add-notnull-no-default', i, { table: '' });
    if (/ALTER\s+COLUMN\s+\S+\s+SET\s+NOT\s+NULL/.test(upper)) push('set-notnull', i, { table: '', col: '' });
    if (/^\s*TRUNCATE\b/i.test(t) || /\btruncate\s+(?:table\s+)?\w/i.test(t)) push('truncate', i, { name: { last: '', key: '', parts: [] } });
  }
  return { destructive, dropIndexes: [] };
}

module.exports = { legacyAnalysis };
