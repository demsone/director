// 16-bit TIFF for Lightroom. macOS's sips only writes 8-bit TIFFs, so Director reads the
// uncompressed 8-bit TIFF sips makes and writes a 16-bit RGB TIFF itself: ZIP (Deflate) compressed
// with a horizontal predictor (lossless; what Photoshop calls "ZIP"), the colour profile embedded,
// and the print resolution set. Lightroom, Photoshop and Finder read it.
import zlib from 'node:zlib';

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 };

/** Reads an uncompressed, chunky 8-bit TIFF (as sips writes it). */
export function readTiff8(buf) {
  const le = buf.toString('latin1', 0, 2) === 'II';
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(2) !== 42) throw new Error('not a TIFF file');
  const ifd = u32(4);
  const n = u16(ifd);
  const tags = {};
  for (let i = 0; i < n; i++) {
    const e = ifd + 2 + i * 12;
    const tag = u16(e); const type = u16(e + 2); const count = u32(e + 4);
    const size = (TYPE_SIZE[type] || 1) * count;
    const at = size > 4 ? u32(e + 8) : e + 8;
    const read = (k) => (type === 3 ? u16(at + k * 2) : type === 4 ? u32(at + k * 4) : buf[at + k]);
    tags[tag] = type === 7 || (type === 1 && count > 4) ? buf.subarray(at, at + count) : Array.from({ length: count }, (_, k) => read(k));
  }
  const w = tags[256][0]; const h = tags[257][0];
  const spp = tags[277] ? tags[277][0] : 1;
  const bps = tags[258] ? tags[258][0] : 1;
  const compression = tags[259] ? tags[259][0] : 1;
  const planar = tags[284] ? tags[284][0] : 1;
  if (bps !== 8 || compression !== 1 || planar !== 1 || (spp !== 3 && spp !== 4)) {
    throw new Error(`unexpected TIFF layout (bits ${bps}, compression ${compression}, samples ${spp}, planar ${planar})`);
  }
  const offsets = tags[273]; const counts = tags[279];
  const data = Buffer.concat(offsets.map((o, i) => buf.subarray(o, o + counts[i])));
  const need = w * h * spp;
  if (data.length < need) throw new Error('TIFF is shorter than its size says');
  return { w, h, spp, data: data.subarray(0, need), icc: tags[34675] ? Buffer.from(tags[34675]) : null, orientation: tags[274] ? tags[274][0] : 1 };
}

/** Writes a 16-bit RGB(A) TIFF from 8-bit samples (each value v becomes v × 257). */
export function writeTiff16({ w, h, spp, data, icc, dpi = 300, orientation = 1 }) {
  const rowBytes = w * spp * 2;
  const rowsPerStrip = Math.max(1, Math.floor((1 << 20) / rowBytes));
  const strips = [];
  const row = Buffer.alloc(rowBytes);
  for (let y0 = 0; y0 < h; y0 += rowsPerStrip) {
    const rows = Math.min(rowsPerStrip, h - y0);
    const raw = Buffer.alloc(rows * rowBytes);
    for (let r = 0; r < rows; r++) {
      const src = (y0 + r) * w * spp;
      // Horizontal differencing (predictor 2) on the 16-bit samples, then little-endian.
      for (let i = w * spp - 1; i >= 0; i--) {
        const v = data[src + i] * 257;
        const d = i >= spp ? (v - data[src + i - spp] * 257) & 0xffff : v;
        row.writeUInt16LE(d, i * 2);
      }
      row.copy(raw, r * rowBytes);
    }
    strips.push(zlib.deflateSync(raw, { level: 6 }));
  }

  const entries = [];
  const extra = [];
  let cursor = 8 + strips.reduce((a, s) => a + s.length, 0);
  const pad = () => { if (cursor % 2) { extra.push(Buffer.alloc(1)); cursor += 1; } };
  const block = (b) => { pad(); const at = cursor; extra.push(b); cursor += b.length; return at; };
  const shorts = (vals) => { const b = Buffer.alloc(vals.length * 2); vals.forEach((v, i) => b.writeUInt16LE(v, i * 2)); return b; };
  const longs = (vals) => { const b = Buffer.alloc(vals.length * 4); vals.forEach((v, i) => b.writeUInt32LE(v, i * 4)); return b; };
  const rational = (num, den) => longs([num, den]);

  let off = 8;
  const stripOffsets = strips.map((s) => { const o = off; off += s.length; return o; });
  const add = (tag, type, count, value) => entries.push({ tag, type, count, value });
  const inline = (tag, type, vals) => {
    const size = TYPE_SIZE[type] * vals.length;
    if (size <= 4) add(tag, type, vals.length, { inline: type === 3 ? shorts(vals) : longs(vals) });
    else add(tag, type, vals.length, { at: block(type === 3 ? shorts(vals) : longs(vals)) });
  };

  inline(256, 4, [w]);
  inline(257, 4, [h]);
  inline(258, 3, Array(spp).fill(16));
  inline(259, 3, [8]);            // Deflate (Adobe)
  inline(262, 3, [2]);            // RGB
  inline(273, 4, stripOffsets);
  inline(274, 3, [orientation]);  // as the camera recorded it (portrait shots are stored on their side)
  inline(277, 3, [spp]);
  inline(278, 4, [rowsPerStrip]);
  inline(279, 4, strips.map((s) => s.length));
  add(282, 5, 1, { at: block(rational(Math.round(dpi * 100), 100)) });
  add(283, 5, 1, { at: block(rational(Math.round(dpi * 100), 100)) });
  inline(284, 3, [1]);            // chunky
  inline(296, 3, [2]);            // inches
  const software = Buffer.from('Director\0', 'latin1');
  add(305, 2, software.length, { at: block(software) });
  inline(317, 3, [2]);            // horizontal predictor
  if (spp === 4) inline(338, 3, [2]); // unassociated alpha
  if (icc) add(34675, 7, icc.length, { at: block(icc) });

  pad();
  const ifdAt = cursor;
  entries.sort((a, b) => a.tag - b.tag);
  const ifd = Buffer.alloc(2 + entries.length * 12 + 4);
  ifd.writeUInt16LE(entries.length, 0);
  entries.forEach((e, i) => {
    const o = 2 + i * 12;
    ifd.writeUInt16LE(e.tag, o);
    ifd.writeUInt16LE(e.type, o + 2);
    ifd.writeUInt32LE(e.count, o + 4);
    if (e.value.inline) e.value.inline.copy(ifd, o + 8);
    else ifd.writeUInt32LE(e.value.at, o + 8);
  });
  const header = Buffer.alloc(8);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(ifdAt, 4);
  return Buffer.concat([header, ...strips, ...extra, ifd]);
}
