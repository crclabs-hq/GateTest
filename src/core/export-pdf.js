'use strict';

/**
 * Zero-dependency PDF 1.4 writer for the account data export (GT-C.12).
 * Text only, Helvetica, US-Letter, fixed-pitch wrapping. Output is a Buffer that
 * starts "%PDF-1.4", carries a correct xref table and ends "%%EOF". Non-ASCII
 * characters are written as "?" so the file is always well-formed.
 */

const LINES_PER_PAGE = 54;
const WRAP = 92;

const esc = (s) => String(s).replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, (c) => `\\${c}`);

/** Wrap one logical line to WRAP columns; always returns at least one line. */
function wrap(line) {
  const out = [];
  let rest = String(line);
  while (rest.length > WRAP) { out.push(rest.slice(0, WRAP)); rest = `  ${rest.slice(WRAP)}`; }
  out.push(rest);
  return out;
}

/** @param {string[]} lines logical lines @returns {Buffer} */
function renderTextPdf(lines) {
  const wrapped = (lines.length ? lines : ['']).flatMap(wrap);
  const pages = [];
  for (let i = 0; i < wrapped.length; i += LINES_PER_PAGE) pages.push(wrapped.slice(i, i + LINES_PER_PAGE));
  // Object layout: 1 catalog, 2 pages, 3 font, then (page, content) pairs from 4.
  const objs = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((pageLines, i) => {
    const stream = `BT /F1 9 Tf 12 TL 40 760 Td ${pageLines.map((l) => `(${esc(l)}) '`).join(' ')} ET`;
    objs[4 + i * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`;
    objs[5 + i * 2] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n < objs.length; n += 1) {
    offsets[n] = Buffer.byteLength(out, 'latin1');
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objs.length; n += 1) out += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

module.exports = { renderTextPdf, LINES_PER_PAGE, WRAP };
