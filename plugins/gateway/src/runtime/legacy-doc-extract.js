/**
 * Text extraction for legacy binary Word documents (`.doc`, Word 97-2003).
 *
 * A `.doc` is an OLE Compound File: a FAT-style container of sector chains
 * holding named streams. The text lives in the `WordDocument` stream and is
 * located through the piece table (CLX) stored in the `0Table` / `1Table`
 * stream. Everything is read in-process, with no dependency.
 *
 * The file is untrusted input: every offset is bounds-checked, a sector chain
 * that revisits a sector is refused, and the streams that get materialized
 * are capped. Malformed input throws an Error with a
 * short message; nothing here returns partial or guessed text.
 *
 * The text length is bounded by the size of the WordDocument stream and
 * rendering stops at the caller's `maxChars`, so a small crafted file cannot
 * expand into a huge string. The work is synchronous and runs on the caller's
 * thread: that is acceptable for streams of at most 16 MB, and raising the
 * caps means moving it to a worker first.
 */

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const MAX_DOC_STREAM_BYTES = 16 * 1024 * 1024;  // WordDocument / table stream cap
const MAX_DIRECTORY_BYTES = 4 * 1024 * 1024;    // directory stream cap (32k entries)
const MAX_REGULAR_SECTOR = 0xfffffffa;          // larger values are FAT markers
const NO_STREAM = 0xffffffff;

const WORD_MAGIC = 0xa5ec;
const FIB_WORD97 = 0x00c1;       // nFib of Word 97; older writers use another layout
const FIB_FLAG_ENCRYPTED = 0x0100;
const FIB_FLAG_TABLE1 = 0x0200;
const FC_PAIR_PAPX = 13;         // fcPlcfBtePapx / lcbPlcfBtePapx
const FC_PAIR_CLX = 33;          // fcClx / lcbClx
const SPRM_IN_TABLE = 0x2416;    // sprmPFInTable
const SPRM_ROW_END = 0x2417;     // sprmPFTtp
const PARA_IN_TABLE = 1;
const PARA_ROW_END = 2;

// Windows-1252 code points for bytes 0x80-0x9F; the rest equals Latin-1.
const CP1252_HIGH = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f"
  + "\u0090‘’“”•–—˜™š›œ\u009džŸ";

/** True when the buffer starts with the OLE Compound File signature. */
export function isOleBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= OLE_MAGIC.length && buffer.subarray(0, OLE_MAGIC.length).equals(OLE_MAGIC);
}

function formatMb(bytes) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Open an OLE Compound File and return a reader for the streams directly
 * under its root storage.
 *
 * @param {Buffer} buffer
 * @returns {{ readStream: (name: string, options?: { maxBytes?: number }) => Buffer|null }}
 */
export function openCompoundFile(buffer) {
  if (!isOleBuffer(buffer)) throw new Error("not an OLE compound file");
  if (buffer.length < 512) throw new Error("corrupt OLE file (truncated header)");
  const sectorShift = buffer.readUInt16LE(30);
  const miniShift = buffer.readUInt16LE(32);
  if (buffer.readUInt16LE(28) !== 0xfffe || (sectorShift !== 9 && sectorShift !== 12) || miniShift !== 6) {
    throw new Error("corrupt OLE file (unsupported header)");
  }
  const sectorSize = 1 << sectorShift;
  const miniSize = 1 << miniShift;
  const sectorCount = Math.floor(buffer.length / sectorSize);   // upper bound, header included
  const perSector = sectorSize / 4;
  const firstDirSector = buffer.readUInt32LE(48);
  const miniCutoff = buffer.readUInt32LE(56);
  const firstMiniFatSector = buffer.readUInt32LE(60);
  const firstDifatSector = buffer.readUInt32LE(68);

  // Byte offset of a sector, or throw when it does not lie inside the file.
  const sectorOffset = (sector) => {
    const offset = (sector + 1) * sectorSize;
    if (sector > MAX_REGULAR_SECTOR || offset + sectorSize > buffer.length) {
      throw new Error("corrupt OLE file (sector out of range)");
    }
    return offset;
  };

  // FAT sector list: 109 entries in the header, the rest in the DIFAT chain.
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const sector = buffer.readUInt32LE(76 + i * 4);
    if (sector <= MAX_REGULAR_SECTOR) fatSectors.push(sector);
  }
  for (let difat = firstDifatSector, steps = 0; difat <= MAX_REGULAR_SECTOR; steps++) {
    if (steps >= sectorCount) throw new Error("corrupt OLE file (DIFAT chain loop)");
    const offset = sectorOffset(difat);
    for (let i = 0; i < perSector - 1; i++) {
      const sector = buffer.readUInt32LE(offset + i * 4);
      if (sector <= MAX_REGULAR_SECTOR) fatSectors.push(sector);
    }
    if (fatSectors.length > sectorCount) throw new Error("corrupt OLE file (FAT larger than the file)");
    difat = buffer.readUInt32LE(offset + sectorSize - 4);
  }

  const nextSector = (sector) => {
    const fatSector = fatSectors[Math.floor(sector / perSector)];
    if (fatSector === undefined) throw new Error("corrupt OLE file (sector out of range)");
    return buffer.readUInt32LE(sectorOffset(fatSector) + (sector % perSector) * 4);
  };

  // Follow a sector chain. With a known size the walk stops once the size is
  // covered; without one it runs to the end marker. A chain that comes back
  // to a sector it already used is refused.
  const readChain = (start, size, maxBytes) => {
    if (size !== null && size > maxBytes) throw new Error(`OLE stream is larger than ${formatMb(maxBytes)}`);
    const parts = [];
    const used = new Set();
    let bytes = 0;
    for (let sector = start; size === null ? sector <= MAX_REGULAR_SECTOR : bytes < size;) {
      if (used.has(sector)) throw new Error("corrupt OLE file (sector chain loop)");
      if (bytes >= maxBytes) throw new Error(`OLE stream is larger than ${formatMb(maxBytes)}`);
      used.add(sector);
      const offset = sectorOffset(sector);
      parts.push(buffer.subarray(offset, offset + sectorSize));
      bytes += sectorSize;
      sector = nextSector(sector);
    }
    const data = Buffer.concat(parts);
    return size === null ? data : data.subarray(0, size);
  };

  const directory = readChain(firstDirSector, null, MAX_DIRECTORY_BYTES);
  const entryCount = Math.floor(directory.length / 128);
  const readEntry = (index) => {
    const p = index * 128;
    const nameBytes = directory.readUInt16LE(p + 64);
    return {
      name: nameBytes >= 2 && nameBytes <= 64 ? directory.subarray(p, p + nameBytes - 2).toString("utf16le") : "",
      type: directory[p + 66],
      left: directory.readUInt32LE(p + 68),
      right: directory.readUInt32LE(p + 72),
      child: directory.readUInt32LE(p + 76),
      start: directory.readUInt32LE(p + 116),
      // Sizes are 64-bit on disk, but only 4096-byte-sector files use the high
      // half, and anything that needs it is over every cap here.
      size: sectorShift === 12 && directory.readUInt32LE(p + 124) ? Infinity : directory.readUInt32LE(p + 120),
    };
  };
  if (entryCount < 1) throw new Error("corrupt OLE file (empty directory)");
  const root = readEntry(0);
  if (root.type !== 5) throw new Error("corrupt OLE file (no root entry)");

  // Streams directly under the root: walk the root's sibling tree without
  // descending into sub-storages (embedded objects carry their own streams).
  const streams = new Map();
  const seen = new Set();
  const pending = [root.child];
  while (pending.length) {
    const index = pending.pop();
    if (index === NO_STREAM) continue;
    if (index >= entryCount || seen.has(index)) throw new Error("corrupt OLE file (bad directory tree)");
    seen.add(index);
    const entry = readEntry(index);
    if (entry.type === 2 && !streams.has(entry.name)) streams.set(entry.name, entry);
    pending.push(entry.left, entry.right);
  }

  let mini = null;   // { fat, stream }, loaded on first use
  const readMiniStream = (entry, maxBytes) => {
    if (!mini) {
      mini = {
        fat: readChain(firstMiniFatSector, null, MAX_DOC_STREAM_BYTES),
        stream: readChain(root.start, root.size, MAX_DOC_STREAM_BYTES),
      };
    }
    if (entry.size > maxBytes) throw new Error(`OLE stream is larger than ${formatMb(maxBytes)}`);
    const parts = [];
    const used = new Set();
    const miniSectors = Math.floor(mini.fat.length / 4);
    for (let sector = entry.start, bytes = 0; bytes < entry.size;) {
      const offset = sector * miniSize;
      if (used.has(sector)) throw new Error("corrupt OLE file (sector chain loop)");
      if (sector >= miniSectors || offset + miniSize > mini.stream.length) {
        throw new Error("corrupt OLE file (mini sector out of range)");
      }
      used.add(sector);
      parts.push(mini.stream.subarray(offset, offset + miniSize));
      bytes += miniSize;
      sector = mini.fat.readUInt32LE(sector * 4);
    }
    return Buffer.concat(parts).subarray(0, entry.size);
  };

  return {
    readStream(name, { maxBytes = MAX_DOC_STREAM_BYTES } = {}) {
      const entry = streams.get(name);
      if (!entry) return null;
      if (entry.size === 0) return Buffer.alloc(0);
      return entry.size < miniCutoff ? readMiniStream(entry, maxBytes) : readChain(entry.start, entry.size, maxBytes);
    },
  };
}

function decodeCp1252(bytes) {
  return bytes.toString("latin1").replace(/[\x80-\x9f]/g, (ch) => CP1252_HIGH[ch.charCodeAt(0) - 0x80]);
}

/**
 * Read the main document text through the piece table. Each piece is a run of
 * characters stored either as one Windows-1252 byte or as UTF-16LE; `fc` is
 * where the run starts in the WordDocument stream and `width` its bytes per
 * character, so a character can be matched to its paragraph properties.
 */
function readPieces(word, table, fcClx, lcbClx, ccpText) {
  if (lcbClx === 0 || fcClx + lcbClx > table.length) throw new Error("corrupt Word document (no piece table)");
  const end = fcClx + lcbClx;
  let p = fcClx;
  // Property modifiers (Prc) come first; the piece table (Pcdt) is last.
  while (p < end && table[p] === 0x01) {
    if (p + 3 > end) throw new Error("corrupt Word document (bad piece table)");
    p += 3 + table.readUInt16LE(p + 1);
  }
  if (p + 5 > end || table[p] !== 0x02) throw new Error("corrupt Word document (bad piece table)");
  const lcb = table.readUInt32LE(p + 1);
  p += 5;
  if (lcb < 16 || p + lcb > end) throw new Error("corrupt Word document (bad piece table)");
  const count = Math.floor((lcb - 4) / 12);

  const pieces = [];
  let covered = 0;   // pieces must cover the text without gaps or overlaps
  for (let i = 0; i < count && covered < ccpText; i++) {
    const cpStart = table.readUInt32LE(p + i * 4);
    const cpEnd = Math.min(table.readUInt32LE(p + (i + 1) * 4), ccpText);
    if (cpStart !== covered || cpEnd <= cpStart) throw new Error("corrupt Word document (bad piece table)");
    covered = cpEnd;
    const fcRaw = table.readUInt32LE(p + (count + 1) * 4 + i * 8 + 2);
    const compressed = (fcRaw & 0x40000000) !== 0;
    const fc = compressed ? (fcRaw & 0x3fffffff) >>> 1 : fcRaw & 0x3fffffff;
    const chars = cpEnd - cpStart;
    const bytes = compressed ? chars : chars * 2;
    if (fc + bytes > word.length) throw new Error("corrupt Word document (text outside the stream)");
    // Decoded one at a time while rendering, so pieces that share bytes do not
    // each keep their own copy of the text.
    pieces.push({ raw: word.subarray(fc, fc + bytes), compressed, fc, width: compressed ? 1 : 2 });
  }
  if (covered < ccpText) throw new Error("corrupt Word document (bad piece table)");
  return pieces;
}

/**
 * Collect the paragraphs that belong to a table from the paragraph property
 * pages (PAPX FKPs): sorted `[fcStart, fcEnd, flags]` triples. Best effort:
 * a page that does not parse is skipped, and without this information table
 * cells still come out, just one per line.
 */
export function readTableParagraphs(word, table, fcPlc, lcbPlc) {
  const ranges = [];
  if (lcbPlc < 12 || fcPlc + lcbPlc > table.length) return ranges;
  const count = Math.floor((lcbPlc - 4) / 8);
  const seenPages = new Set();   // a page listed again adds nothing, and must not add work
  for (let i = 0; i < count; i++) {
    const page = (table.readUInt32LE(fcPlc + (count + 1) * 4 + i * 4) & 0x3fffff) * 512;
    if (page + 512 > word.length || seenPages.has(page)) continue;
    seenPages.add(page);
    const paragraphs = word[page + 511];
    if ((paragraphs + 1) * 4 + paragraphs * 13 > 511) continue;
    for (let n = 0; n < paragraphs; n++) {
      let p = page + word[page + (paragraphs + 1) * 4 + n * 13] * 2;
      if (p === page || p + 2 > page + 511) continue;
      let length = word[p] * 2 - 1;
      p += 1;
      if (length < 0) { length = word[p] * 2; p += 1; }
      const stop = Math.min(p + length, page + 511);
      p += 2;   // style index
      let flags = 0;
      while (p + 3 <= stop) {
        const sprm = word.readUInt16LE(p);
        const kind = sprm >>> 13;
        let size = [1, 1, 2, 4, 2, 2, 0, 3][kind];
        if (kind === 6) {
          // Variable operand: one length byte, except the table definition.
          size = sprm === 0xd608 ? word.readUInt16LE(p + 2) + 1 : word[p + 2] + 1;
          if (sprm === 0xc615 && word[p + 2] === 255) break;   // tab change with its own layout
        }
        if (sprm === SPRM_IN_TABLE && word[p + 2]) flags |= PARA_IN_TABLE;
        if (sprm === SPRM_ROW_END && word[p + 2]) flags |= PARA_IN_TABLE | PARA_ROW_END;
        p += 2 + size;
      }
      if (flags) ranges.push([word.readUInt32LE(page + n * 4), word.readUInt32LE(page + (n + 1) * 4), flags]);
    }
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

function paragraphFlags(ranges, fc) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fc < ranges[mid][0]) hi = mid - 1;
    else if (fc >= ranges[mid][1]) lo = mid + 1;
    else return ranges[mid][2];
  }
  return 0;
}

/**
 * Turn the main text of a Word binary document into plain text: one line per
 * paragraph, one `| a | b |` line per table row. Field instructions (between
 * the field-begin and field-separator marks) are dropped and field results
 * kept; when the marks do not balance they are ignored instead. Rendering
 * stops once more than `limit` characters were kept, and reports it as `cut`.
 */
function renderPieces(pieces, tableParagraphs, dropFieldCodes, limit) {
  let out = "";
  let kept = 0;           // characters kept so far, wherever they are buffered
  let cut = false;
  let line = "";          // current paragraph
  let cell = [];          // paragraphs of the current table cell
  let row = [];           // cells of the current table row
  const fields = [];      // open fields, true while inside the instruction part
  let hidden = 0;         // open fields still in their instruction part
  const endCell = () => {
    row.push([...cell, line].join(" ").replace(/\s+/g, " ").trim());
    cell = [];
    line = "";
  };
  const endRow = () => {
    out += `| ${row.join(" | ")} |\n`;
    row = [];
  };

  for (const piece of pieces) {
    if (cut) break;
    const text = piece.compressed ? decodeCp1252(piece.raw) : piece.raw.toString("utf16le");
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x20) {
        if (hidden) continue;
        if (++kept > limit) { cut = true; break; }
        line += text[i];
        continue;
      }
      if (code === 0x13) {
        if (dropFieldCodes) { fields.push(true); hidden++; }
      } else if (code === 0x14) {
        if (fields.length && fields[fields.length - 1]) { fields[fields.length - 1] = false; hidden--; }
      } else if (code === 0x15) {
        if (fields.length && fields.pop()) hidden--;
      } else if (hidden) {
        continue;
      } else if (code === 0x09) {
        line += "\t";
      } else if (code === 0x0b) {
        line += "\n";
      } else if (code === 0x1e) {
        line += "-";   // non-breaking hyphen; 0x1f (optional hyphen) is dropped
      } else if (code === 0x0d || code === 0x0c || code === 0x07) {
        const flags = paragraphFlags(tableParagraphs, piece.fc + i * piece.width);
        if (code === 0x07) {
          if (flags & PARA_ROW_END) {
            if (line || cell.length) endCell();
            endRow();
          } else if (!tableParagraphs.length && !line && !cell.length && row.length) {
            endRow();   // no paragraph properties: a mark right after a cell mark ends the row
          } else {
            endCell();
          }
        } else if (flags & PARA_IN_TABLE) {
          cell.push(line);
          line = "";
        } else {
          if (row.length) endRow();
          out += `${line}\n`;
          line = "";
        }
      }
    }
  }
  if (row.length || cell.length) {
    if (line || cell.length) endCell();
    endRow();
  } else {
    out += line;
  }
  return { text: out, balanced: cut || fields.length === 0, cut };
}

/**
 * Extract the main body text of a legacy Word `.doc` file. Footnotes, headers,
 * comments and text boxes are left out.
 *
 * @param {Buffer} buffer - the whole file
 * @param {object} [options]
 * @param {number} [options.maxChars] - stop once this many characters were read
 * @returns {{ text: string, chars: number, cut: boolean }} `chars` is the length
 *   of the whole text; when the text was cut it is the document's own count of
 *   main-text characters, which includes marks that are not rendered
 * @throws {Error} with a short reason when the file cannot be read
 */
export function extractLegacyDoc(buffer, { maxChars = Infinity } = {}) {
  const file = openCompoundFile(buffer);
  const word = file.readStream("WordDocument");
  if (!word) throw new Error("not a Word document (no WordDocument stream)");
  if (word.length < 68 || word.readUInt16LE(0) !== WORD_MAGIC) throw new Error("corrupt Word document (bad header)");
  const flags = word.readUInt16LE(10);
  if (flags & FIB_FLAG_ENCRYPTED) throw new Error("password-protected or encrypted Word document");
  if (word.readUInt16LE(2) < FIB_WORD97) throw new Error("Word 95 or older document, not supported");

  // The FIB is a run of counted arrays: 16-bit values, 32-bit values, then
  // the offset/length pairs that locate structures in the table stream.
  const longsAt = 34 + word.readUInt16LE(32) * 2;
  if (longsAt + 2 > word.length) throw new Error("corrupt Word document (truncated header)");
  const pairsAt = longsAt + 2 + word.readUInt16LE(longsAt) * 4;
  if (word.readUInt16LE(longsAt) < 4 || pairsAt + 2 > word.length) throw new Error("corrupt Word document (truncated header)");
  const pairs = word.readUInt16LE(pairsAt);
  if (pairs <= FC_PAIR_CLX || pairsAt + 2 + pairs * 8 > word.length) throw new Error("corrupt Word document (truncated header)");
  const ccpText = word.readInt32LE(longsAt + 2 + 12);
  // Every character takes at least one byte of the stream, so a longer text
  // can only be built from pieces that reuse the same bytes.
  if (ccpText < 0 || ccpText > word.length) throw new Error("corrupt Word document (bad text length)");
  const pair = (index) => [word.readUInt32LE(pairsAt + 2 + index * 8), word.readUInt32LE(pairsAt + 2 + index * 8 + 4)];

  const table = file.readStream(flags & FIB_FLAG_TABLE1 ? "1Table" : "0Table");
  if (!table) throw new Error("corrupt Word document (no table stream)");

  const pieces = readPieces(word, table, ...pair(FC_PAIR_CLX), ccpText);
  let tableParagraphs = [];
  try {
    tableParagraphs = readTableParagraphs(word, table, ...pair(FC_PAIR_PAPX));
  } catch {
    // Table layout is a nicety; the text itself does not depend on it.
  }
  let rendered = renderPieces(pieces, tableParagraphs, true, maxChars);
  if (!rendered.balanced) rendered = renderPieces(pieces, tableParagraphs, false, maxChars);
  const text = rendered.text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text, chars: rendered.cut ? ccpText : text.length, cut: rendered.cut };
}

/** The text of {@link extractLegacyDoc} alone. */
export function extractLegacyDocText(buffer, options) {
  return extractLegacyDoc(buffer, options).text;
}
