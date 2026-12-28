import { inflateRawSync } from "node:zlib";

// A real Word 97-2003 file written by macOS textutil (raw-deflated, base64):
//
//   textutil -convert doc -output sample.doc sample.html
//
// where sample.html is:
//
//   <!DOCTYPE html>
//   <html><head><meta charset="utf-8"><title>Sample</title></head><body>
//   <p>Project-alpha kickoff notes</p>
//   <p>Example Customer asked for a status update in test-channel.</p>
//   <p>Budget: €1,500 – “quoted” café naïve</p>
//   <p>Greek word: αλφα and Japanese: テスト</p>
//   <p>See the <a href="https://example.test/project-alpha">project page</a> for details.</p>
//   <table border="1"><tr><td>Item</td><td>Owner</td><td>Cost</td></tr><tr><td>Hosting</td><td></td><td>10</td></tr><tr><td><p>Support</p><p>second line</p></td><td>Example Customer</td><td></td></tr></table>
//   <p>Final paragraph after the table.</p>
//   </body></html>
//
// textutil stores the text as a single UTF-16 piece and the table stream as a
// regular (non-mini) stream; buildLegacyDoc below covers the other layouts.
const SAMPLE_DOC_DEFLATED = (
  "7ZxdaFxFFMfP3U2ym3STbLY1jWmrtzVqrbVsqAURKU0/0jaCiabg85rdzdZks+t2o/VFAiqID6L4IIhQWtq++AGloVSKGvNQ9EGM"
  + "D43og7SCYLVgLIhEMOv/nDubTL7MbtE2oed3OTtz5s6dOXNm7t2Zy86Ofd1w+fiZ5is0h53kp6lCNVVZaQ5kU1EJE7WYtKlCocBJ"
  + "GyEFZUVx7dTnpkMnIp95vdyATnW447uCRHUUB7QIjUQRou6jnmx26F8pFOqXjBfpl88TRjtBS8N51lDpnIOEIKNzrvsT8gvdOq7A"
  + "i65vRv8Rcgcpy51xM54UZeXQRTnK0LOUoB7K00MUw5M3SymELvXRYaT24XwSh0sDiOWR8wjV0j46ijxp5O1Hikt7aBDpeeRIQ88h"
  + "JQa9D/E44kmke2mu5IpBOL+LzyxyxKRcF/UN4NOrg63pEUsGcCRQzzbUuxtXxKkXep4eRd4P3FbaSjsoisOl1a5L693nkMezNE4b"
  + "kNKDMpJ0VVoQo9/oeZyppf2wKIGjD+kviH1xKfGM/4L/ov+M35Wa2foOxLKisV0JyXUx+nH0i2gtdUsZbHNKwuwsf7pyXa+cKfog"
  + "LrbH0NZ+lMZtOii2pilAnbBkQPwXgEcz4oUAjgMmzv7plZRWtJfDbvFgVsrOo6wjUnPGWN4vVySQb6n+CsjRLvl5DHiW58T6nLQ/"
  + "Jf2XFFtzVou5Lc9IqdwWZYXB87wAUQryCuQNyLuQ05BzkPOQEcjPkBqeDwa9eeHktZ9++Hbsy9ELwx+ePnbbOi/U2eGnJyF7OpqW"
  + "l9Zkazu3OLu3+LIpwkNwdr5a7n+730/O6ftP5/R/CPKX7YI/bGXCVn61lVFb+cRWztvKWVt53VZetpWXbOXFMjutAuuWFqetxY7B"
  + "C2tOThjtAUle2+IEx9uxDKZdq4YaRzYOIU/QcWZJqWkL1jkdu9n1VXqN5bRQyLqnx20vfaOPxuXBTG/9D+PEV1znK7clToTqqYYc"
  + "zPvqMRj8cjyMofV7wcchhscTMrdMy6yQBwy/LeGvDv4a6TJfJekD1RXzC3+M2nZdLxxHyG+K9mKGmEQpgyiHZ8ZdC8wv22Xmmp9X"
  + "kvdmqSDvGeXTjNpKM4MJmScYv60MFGc10Hlg+8KzCvHeaLK1+6vedErx0SE4Jy1TfxfOSGCK7tJTMnHmJQHRDpTjK6GcbnxTpTFV"
  + "zogjt5dYexvcc9g4f3vZFhNsraBo8LUmmhiDkSm5/vvH++9jKb7UtV/xOuIdf9iZl1pMcf00EdZb5wY5VTUSGKZhGqJI9L8vncfh"
  + "pplbEf2kz3ZFURRFURRFUQxTWFFX1MxfVXLK5VePXZ/sTIXffytID95/9jterzSZcyxhs+C4+rf6UVEURVEURVEURVFW6vrfd+mr"
  + "S+9tWxd++x2s/7dOfqTrf0VRFEVRFEVRFEVZmThmDe8n70fx/Iv64q/og+T9t0cNwlXk7W7nHZ51kHqz/ufzEYSryfsXBf6ngkbI"
  + "WvOugM83I1wHWQ/ZALkLcjfxT9O98yz3WPEp/VuOmwZvZMjIfox9svMiV+Z2ukaqdIpl8Riqqva2Qox4p9sXuuZeyJCJt9Kh6f3D"
  + "N0IdRq/dnlKuqSYzeMHTZuf3XoQ9NCjbJhbagbIYzeTjfVRUTv1CxAsqZQd3WjaTsO8Povbk9I4b3vGdkU0mi7EZ9fvMvVtq/Q1W"
  + "+yvntbw8ex5B/eX6/06rfkVRFOXW8A8="
);

export const SAMPLE_DOC_TEXT = [
  "Project-alpha kickoff notes",
  "Example Customer asked for a status update in test-channel.",
  "Budget: €1,500 – “quoted” café naïve",
  "Greek word: αλφα and Japanese: テスト",
  "See the project page for details.",
  "| Item | Owner | Cost |",
  "| Hosting |  | 10 |",
  "| Support second line | Example Customer |  |",
  "Final paragraph after the table.",
].join("\n");

export function sampleLegacyDoc() {
  return inflateRawSync(Buffer.from(SAMPLE_DOC_DEFLATED, "base64"));
}

const SECTOR = 512;
const END_OF_CHAIN = 0xfffffffe;
const FREE = 0xffffffff;

function padTo(buffer, multiple) {
  const rest = buffer.length % multiple;
  return rest ? Buffer.concat([buffer, Buffer.alloc(multiple - rest)]) : buffer;
}

/**
 * Minimal writer for a synthetic Word 97-2003 file: an OLE compound file with
 * 512-byte sectors holding a WordDocument stream and a table stream. The
 * table stream is small, so it lands in the mini stream.
 *
 * @param {Array<{ text: string, compressed?: boolean, reuse?: number }>} pieces - runs of text;
 *   compressed ones are stored as single Windows-1252 bytes (latin1 here);
 *   `reuse` points a piece at the bytes of an earlier piece instead of storing
 *   its own, which no real writer does
 * @param {object} [options]
 * @param {number} [options.ccpText] - main text length, default all pieces
 * @param {number} [options.flags] - FIB flags, default 0x0200 (use 1Table)
 * @param {string} [options.tableName]
 * @param {Buffer} [options.prc] - bytes of one property modifier before the piece table
 */
export function buildLegacyDoc(pieces, { ccpText, flags = 0x0200, tableName = "1Table", prc } = {}) {
  // WordDocument stream: FIB (Word 97 layout, 898 bytes), then from offset
  // 1024 the text of each piece.
  let textAt = 1024;
  const runs = [];
  for (const { text, compressed = false, reuse } of pieces) {
    if (reuse !== undefined) {
      runs.push({ bytes: Buffer.alloc(0), chars: text.length, fc: runs[reuse].fc });
      continue;
    }
    const bytes = Buffer.from(text, compressed ? "latin1" : "utf16le");
    runs.push({ bytes, chars: text.length, fc: compressed ? (textAt * 2) | 0x40000000 : textAt });
    textAt += bytes.length;
  }
  const chars = runs.reduce((sum, run) => sum + run.chars, 0);

  // Table stream: optional Prc, then the Pcdt holding the piece table.
  const plc = Buffer.alloc((runs.length + 1) * 4 + runs.length * 8);
  let cp = 0;
  runs.forEach((run, i) => {
    plc.writeUInt32LE(cp, i * 4);
    cp += run.chars;
    plc.writeUInt32LE(run.fc >>> 0, (runs.length + 1) * 4 + i * 8 + 2);
  });
  plc.writeUInt32LE(cp, runs.length * 4);
  const pcdt = Buffer.alloc(5);
  pcdt[0] = 0x02;
  pcdt.writeUInt32LE(plc.length, 1);
  const prcPart = prc ? Buffer.concat([Buffer.from([0x01, prc.length & 0xff, prc.length >> 8]), prc]) : Buffer.alloc(0);
  const clxAt = 16;
  const table = Buffer.concat([Buffer.alloc(clxAt), prcPart, pcdt, plc]);

  const word = Buffer.alloc(Math.max(4096, textAt));
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(0x00c1, 2);
  word.writeUInt16LE(flags, 10);
  word.writeUInt16LE(14, 32);
  word.writeUInt16LE(22, 62);
  word.writeInt32LE(ccpText ?? chars, 76);
  word.writeUInt16LE(93, 152);
  word.writeUInt32LE(clxAt, 154 + 33 * 8);
  word.writeUInt32LE(table.length - clxAt, 154 + 33 * 8 + 4);
  let at = 1024;
  for (const run of runs) { run.bytes.copy(word, at); at += run.bytes.length; }

  // Sectors: 0 = FAT, 1 = directory, 2 = mini FAT, then the mini stream
  // (holding the table stream), then the WordDocument stream.
  const miniStream = padTo(table, 64);
  const miniSectors = miniStream.length / 64;
  const miniContainer = padTo(miniStream, SECTOR);
  const wordData = padTo(word, SECTOR);
  const miniStart = 3;
  const wordStart = miniStart + miniContainer.length / SECTOR;
  const total = wordStart + wordData.length / SECTOR;

  const fat = Buffer.alloc(SECTOR, 0xff);
  const chain = (start, count) => {
    for (let i = 0; i < count; i++) fat.writeUInt32LE(i === count - 1 ? END_OF_CHAIN : start + i + 1, (start + i) * 4);
  };
  fat.writeUInt32LE(0xfffffffd, 0);
  chain(1, 1);
  chain(2, 1);
  chain(miniStart, miniContainer.length / SECTOR);
  chain(wordStart, wordData.length / SECTOR);
  if (total > SECTOR / 4) throw new Error("document too large for this test writer");

  const miniFat = Buffer.alloc(SECTOR, 0xff);
  for (let i = 0; i < miniSectors; i++) miniFat.writeUInt32LE(i === miniSectors - 1 ? END_OF_CHAIN : i + 1, i * 4);

  const entry = (name, type, { child = FREE, right = FREE, start = 0, size = 0 } = {}) => {
    const e = Buffer.alloc(128);
    e.write(name, 0, "utf16le");
    e.writeUInt16LE((name.length + 1) * 2, 64);
    e[66] = type;
    e[67] = 1;
    e.writeUInt32LE(FREE, 68);
    e.writeUInt32LE(right, 72);
    e.writeUInt32LE(child, 76);
    e.writeUInt32LE(start, 116);
    e.writeUInt32LE(size, 120);
    return e;
  };
  const directory = Buffer.concat([
    entry("Root Entry", 5, { child: 1, start: miniStart, size: miniStream.length }),
    entry("WordDocument", 2, { right: 2, start: wordStart, size: word.length }),
    entry(tableName, 2, { start: 0, size: table.length }),
    Buffer.alloc(128),
  ]);

  const header = Buffer.alloc(SECTOR);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header);
  header.writeUInt16LE(0x003e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(1, 44);            // FAT sectors
  header.writeUInt32LE(1, 48);            // first directory sector
  header.writeUInt32LE(4096, 56);         // mini stream cutoff
  header.writeUInt32LE(2, 60);            // first mini FAT sector
  header.writeUInt32LE(1, 64);
  header.writeUInt32LE(END_OF_CHAIN, 68); // no DIFAT sectors
  header.fill(0xff, 76);
  header.writeUInt32LE(0, 76);            // FAT sector 0
  return Buffer.concat([header, fat, directory, miniFat, miniContainer, wordData]);
}
