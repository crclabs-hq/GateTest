'use strict';

/**
 * Deterministic zero-dependency Open Packaging Conventions (.vsix / ZIP) packager.
 * Uses IEEE 802.3 CRC-32, fixed DOS epoch timestamps (1980-01-01 00:00:00), and
 * codepoint-sorted entries for byte-for-byte reproducible offline `.vsix` builds.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { isExcludedDir } = require('./walk-excludes');

const DOS_TIME = 0x0000; // 00:00:00
const DOS_DATE = 0x0021; // 1980-01-01
const ZIP_UTF8 = 0x0800;
const ZIP_VER_NEEDED = 20;
const ZIP_VER_MADE = (3 << 8) | 20; // Unix + ZIP 2.0
const UNIX_FILE_ATTR = (0o100644 << 16) >>> 0;
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const CONTENT_TYPES = Object.freeze({
  vsixmanifest: 'text/xml', xml: 'text/xml', json: 'application/json',
  js: 'application/javascript', cjs: 'application/javascript', mjs: 'application/javascript',
  ts: 'text/plain', md: 'text/markdown', txt: 'text/plain', yml: 'text/yaml',
  yaml: 'text/yaml', svg: 'image/svg+xml', png: 'image/png', css: 'text/css', html: 'text/html',
});

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

/** Compute standard IEEE 802.3 CRC-32 checksum over a Buffer or Uint8Array. */
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function xmlEscape(val) {
  return String(val == null ? '' : val)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function cmpCodepoints(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

/** Build a deterministic ZIP archive Buffer from `{ name, data }[]` entries. */
function buildZipBuffer(rawEntries) {
  const entries = [...rawEntries].sort((a, b) => cmpCodepoints(a.name, b.name));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const checksum = crc32(dataBuf);
    const deflated = zlib.deflateRawSync(dataBuf, { level: 9 });
    const useDeflate = deflated.length < dataBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : dataBuf;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(SIG_LOCAL, 0);
    lfh.writeUInt16LE(ZIP_VER_NEEDED, 4);
    lfh.writeUInt16LE(ZIP_UTF8, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DOS_TIME, 10);
    lfh.writeUInt16LE(DOS_DATE, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(SIG_CENTRAL, 0);
    cdh.writeUInt16LE(ZIP_VER_MADE, 4);
    cdh.writeUInt16LE(ZIP_VER_NEEDED, 6);
    cdh.writeUInt16LE(ZIP_UTF8, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(DOS_TIME, 12);
    cdh.writeUInt16LE(DOS_DATE, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(UNIX_FILE_ATTR, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, eocd]);
}

/** Parse entry names from a ZIP archive's Central Directory without external tools. */
function readZipEntryNames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.readUInt32LE(0) !== SIG_LOCAL) {
    throw new Error('Not a valid ZIP archive (missing PK local file header signature)');
  }
  const minOff = Math.max(0, buf.length - 65557);
  let eocdOff = -1;
  for (let i = buf.length - 22; i >= minOff; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocdOff = i; break; }
  }
  if (eocdOff < 0) throw new Error('Invalid ZIP archive: missing EOCD record');

  const count = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOff = buf.readUInt32LE(eocdOff + 16);
  if (cdOff + cdSize > eocdOff) throw new Error('Invalid ZIP archive: central directory out of bounds');

  const names = [];
  let pos = cdOff;
  for (let i = 0; i < count; i += 1) {
    if (pos + 46 > cdOff + cdSize || buf.readUInt32LE(pos) !== SIG_CENTRAL) {
      throw new Error('Invalid ZIP archive: corrupt central directory header');
    }
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd > cdOff + cdSize) throw new Error('Invalid ZIP archive: truncated entry name');
    names.push(buf.subarray(pos + 46, nameEnd).toString('utf8'));
    pos = nameEnd + extraLen + commentLen;
  }
  return names;
}

function buildContentTypesXml(entries) {
  const exts = new Set(['vsixmanifest']);
  for (const e of entries) {
    const ext = path.posix.extname(e.name).replace(/^\./, '').toLowerCase();
    if (ext) exts.add(ext);
  }
  const defaults = [...exts].sort(cmpCodepoints).map((ext) => {
    const ctype = CONTENT_TYPES[ext] || 'application/octet-stream';
    return `  <Default Extension="${xmlEscape(ext)}" ContentType="${xmlEscape(ctype)}"/>`;
  });
  return Buffer.from([
    '<?xml version="1.0" encoding="utf-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    ...defaults,
    '</Types>',
    '',
  ].join('\n'), 'utf8');
}

function buildVsixManifestXml(pkg) {
  const id = xmlEscape(pkg.name);
  const version = xmlEscape(pkg.version);
  const publisher = xmlEscape(pkg.publisher);
  const displayName = xmlEscape(pkg.displayName || pkg.name);
  const description = xmlEscape(pkg.description || '');
  return Buffer.from([
    '<?xml version="1.0" encoding="utf-8"?>',
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">',
    '  <Metadata>',
    `    <Identity Language="en-US" Id="${id}" Version="${version}" Publisher="${publisher}"/>`,
    `    <DisplayName>${displayName}</DisplayName>`,
    `    <Description xml:space="preserve">${description}</Description>`,
    '  </Metadata>',
    '  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>',
    '  <Dependencies/>',
    '  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/></Assets>',
    '</PackageManifest>',
    '',
  ].join('\n'), 'utf8');
}

function collectExtensionEntries(extensionDir) {
  const rootReal = fs.realpathSync(extensionDir);
  const pkgPath = path.join(rootReal, 'package.json');
  if (!fs.existsSync(pkgPath)) throw new Error(`Extension directory missing package.json: ${extensionDir}`);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  for (const field of ['name', 'publisher', 'version']) {
    if (typeof pkg[field] !== 'string' || pkg[field].trim().length === 0) {
      throw new Error(`Extension package.json missing required string field "${field}"`);
    }
  }

  const extEntries = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name))) {
      if (item.isSymbolicLink()) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        if (!isExcludedDir(item.name)) walk(full);
      } else if (item.isFile()) {
        const real = fs.realpathSync(full);
        if (!real.startsWith(rootReal + path.sep)) throw new Error(`Refusing file outside extensionDir: ${full}`);
        const rel = path.relative(rootReal, real).split(path.sep).join('/');
        extEntries.push({ name: `extension/${rel}`, data: fs.readFileSync(real) });
      }
    }
  };
  walk(rootReal);

  return {
    version: pkg.version,
    entries: [
      { name: '[Content_Types].xml', data: buildContentTypesXml(extEntries) },
      { name: 'extension.vsixmanifest', data: buildVsixManifestXml(pkg) },
      ...extEntries,
    ],
  };
}

/** Build a deterministic `.vsix` Buffer from an extension directory. */
function buildVsixBuffer(extensionDir) {
  return buildZipBuffer(collectExtensionEntries(extensionDir).entries);
}

/** Build and write a deterministic `.vsix` package to `outPath`. */
function writeVsixPackage(extensionDir, outPath) {
  const { entries, version } = collectExtensionEntries(extensionDir);
  const buffer = buildZipBuffer(entries);
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, buffer);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { outPath: resolved, bytes: buffer.length, sha256, entryCount: entries.length, version };
}

module.exports = { crc32, buildZipBuffer, readZipEntryNames, buildVsixBuffer, writeVsixPackage };
