'use strict';

/**
 * Rust lexical borrow-scope checker for `RefCell` overlapping borrows.
 *
 * `RefCell<T>` enforces Rust's borrowing rules at runtime and panics (CWE-248)
 * if a `borrow_mut()` overlaps with any other live `borrow()` or `borrow_mut()`
 * on the same `RefCell` receiver in the same lexical scope.
 *
 * Tracks brace-delimited lexical scopes (`{ ... }`), `let [mut] g = recv.borrow[_mut]()`,
 * and explicit `drop(g)` calls inside the enclosing `fn` so:
 *   - Scoped guards (`{ let mut a = x.borrow_mut(); } x.borrow_mut()`) stay QUIET
 *   - Explicitly dropped guards (`drop(a); x.borrow_mut()`) stay QUIET
 *   - Temporary guards dropped at `;` (`x.borrow_mut().push(1); x.borrow_mut().push(2);`) stay QUIET
 *   - Two immutable `.borrow()` calls stay QUIET
 *   - Non-panicking `.try_borrow()` / `.try_borrow_mut()` stay QUIET
 *   - Distinct receivers (`self.a.borrow_mut()` and `self.b.borrow_mut()`) stay QUIET
 */

const BORROW_CALL_RE = /([A-Za-z_][\w.]*?)\s*\.\s*(borrow_mut|borrow)\s*\(\s*\)/g;
const LET_BORROW_RE = /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)(?:\s*:\s*[^=;]+)?\s*=\s*([A-Za-z_][\w.]*?)\s*\.\s*(borrow_mut|borrow)\s*\(\s*\)/;
const LET_ANY_RE = /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)\b/;
const DROP_RE = /\b(?:(?:std|core)::mem::|mem::)?drop\s*\(\s*([A-Za-z_]\w*)\s*\)/g;
const FN_HEAD_RE = /\bfn\s+[A-Za-z_]\w*\s*(?:<[^>]*>)?\s*\(/;

function normalizeRecv(recv) {
  return String(recv || '').replace(/\s+/g, '');
}

function findEnclosingFnStart(maskedLines, index) {
  const minLine = Math.max(0, index - 300);
  for (let k = index; k >= minLine; k -= 1) {
    if (FN_HEAD_RE.test(maskedLines[k])) return k;
  }
  return minLine;
}

function hasConflictingGuard(scopes, receiver, isMut) {
  for (let s = scopes.length - 1; s >= 0; s -= 1) {
    for (const info of scopes[s].values()) {
      if (info.receiver !== receiver) continue;
      if (isMut || info.mut) return true;
    }
  }
  return false;
}

function dropGuard(scopes, name) {
  for (let s = scopes.length - 1; s >= 0; s -= 1) {
    if (scopes[s].has(name)) {
      scopes[s].delete(name);
      return;
    }
  }
}

function applyBraces(line, scopes) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '{') {
      scopes.push(new Map());
    } else if (ch === '}') {
      if (scopes.length > 1) scopes.pop();
      else scopes[0].clear();
    }
  }
}

/**
 * Returns true when `ctx.index` performs a `RefCell` `.borrow_mut()` or `.borrow()`
 * that conflicts with a still-live borrow guard on the same receiver.
 *
 * @param {{ masked: string, maskedLines: string[], index: number }} ctx
 * @returns {boolean}
 */
function refcellDoubleBorrow(ctx) {
  if (!ctx || !ctx.masked || !/\.\s*borrow(?:_mut)?\s*\(\s*\)/.test(ctx.masked)) return false;

  const calls = [];
  BORROW_CALL_RE.lastIndex = 0;
  let m;
  while ((m = BORROW_CALL_RE.exec(ctx.masked)) !== null) {
    // Exclude `.try_borrow()` / `.try_borrow_mut()` (those return Result and don't panic)
    calls.push({ receiver: normalizeRecv(m[1]), mut: m[2] === 'borrow_mut', index: m.index });
  }
  if (calls.length === 0) return false;

  // Same-line conflicting borrows on the same receiver, e.g. `foo(x.borrow_mut(), x.borrow_mut())`
  for (let i = 0; i < calls.length; i += 1) {
    for (let j = i + 1; j < calls.length; j += 1) {
      if (calls[i].receiver === calls[j].receiver && (calls[i].mut || calls[j].mut)) {
        // Only if there is no semicolon separating the two calls (a semicolon drops temporaries)
        const between = ctx.masked.slice(calls[i].index, calls[j].index);
        if (!between.includes(';')) return true;
      }
    }
  }

  const lines = ctx.maskedLines || [];
  const fnStart = findEnclosingFnStart(lines, ctx.index);
  const scopes = [new Map()];

  for (let k = fnStart; k < ctx.index; k += 1) {
    const line = lines[k] || '';
    // Apply leading closing braces before checking statements on this line
    const firstNonSpace = line.search(/\S/);
    if (firstNonSpace >= 0 && line[firstNonSpace] === '}') {
      let pos = firstNonSpace;
      while (pos < line.length && (line[pos] === '}' || line[pos] === ' ' || line[pos] === '\t')) {
        if (line[pos] === '}') {
          if (scopes.length > 1) scopes.pop();
          else scopes[0].clear();
        }
        pos += 1;
      }
      const rest = line.slice(pos);
      processStatement(rest, scopes);
      applyBraces(rest, scopes);
    } else {
      processStatement(line, scopes);
      applyBraces(line, scopes);
    }
  }

  // Apply any braces on the target line that appear before the first borrow call
  const beforeCall = ctx.masked.slice(0, calls[0].index);
  applyBraces(beforeCall, scopes);

  return calls.some((c) => hasConflictingGuard(scopes, c.receiver, c.mut));
}

function processStatement(line, scopes) {
  if (!line || !line.trim()) return;
  const cur = scopes[scopes.length - 1];

  // Explicit `drop(guard)` releases the borrow before the scope ends
  DROP_RE.lastIndex = 0;
  let dm;
  while ((dm = DROP_RE.exec(line)) !== null) {
    dropGuard(scopes, dm[1]);
  }

  // Bound RefCell guard: `let [mut] g = self.entries.borrow_mut();`
  // Only stays live if not chained to a non-guard method (e.g. `let n = x.borrow().len();` drops guard at `;`)
  const bm = LET_BORROW_RE.exec(line);
  if (bm) {
    const afterMatch = line.slice(bm.index + bm[0].length).trim();
    // If immediately followed by `.something(...)` (e.g. `.len()`, `.clone()`, `.to_string()`), the guard is temporary
    if (!afterMatch.startsWith('.')) {
      cur.set(bm[1], { receiver: normalizeRecv(bm[2]), mut: bm[3] === 'borrow_mut' });
      return;
    }
  }

  // Shadowing `let g = something_else;` releases any prior binding of `g` in the current scope
  const lm = LET_ANY_RE.exec(line);
  if (lm && cur.has(lm[1])) {
    cur.delete(lm[1]);
  }
}

module.exports = { refcellDoubleBorrow };
