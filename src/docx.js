// Plain text out of a .docx. A .docx is a zip file; the words are in word/document.xml.
// Minimal zip reader on purpose (no dependencies): finds one entry and inflates it.
import zlib from 'node:zlib';

const MAX_XML = 40 * 1024 * 1024; // refuse to inflate more than this (zip-bomb guard)

/** Contents of one file inside a zip, or null if it isn't there. Throws if the zip is damaged. */
export function readZipEntry(buf, wanted) {
  // the "end of central directory" record is near the end of the file
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('damaged zip directory');
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLength = buf.readUInt16LE(pos + 28);
    const extraLength = buf.readUInt16LE(pos + 30);
    const commentLength = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLength);
    pos += 46 + nameLength + extraLength + commentLength;
    if (name !== wanted) continue;

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('damaged zip entry');
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const data = buf.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) return Buffer.from(data);
    if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_XML });
    throw new Error(`unsupported zip compression (${method})`);
  }
  return null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_m, hex, dec, name) =>
    name ? ENTITIES[name.toLowerCase()] : String.fromCodePoint(parseInt(hex ?? dec, hex ? 16 : 10)),
  );

/** The readable text of a .docx file, one paragraph per line. */
export function docxText(buf) {
  const xml = readZipEntry(buf, 'word/document.xml');
  if (xml === null) throw new Error('this does not look like a Word document');
  const parts = [];
  const token = /<w:p[ >/]|<\/w:p>|<w:tab\/>|<w:(?:br|cr)\b[^>]*\/>|<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g;
  let m;
  const source = xml.toString('utf8');
  while ((m = token.exec(source)) !== null) {
    if (m[1] !== undefined) parts.push(decodeEntities(m[1]));
    else if (m[0] === '</w:p>' || m[0].startsWith('<w:br') || m[0].startsWith('<w:cr')) parts.push('\n');
    else if (m[0] === '<w:tab/>') parts.push('\t');
  }
  return parts.join('').replace(/\n+$/, '');
}
