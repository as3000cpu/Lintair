// Read-only look at a selected video's MP4/MOV header, used only to decide whether to show a gentle hint.
// Nothing here modifies, re-encodes or uploads a file: it reads a few small slices (the box headers and the
// "moov" index) with File.slice(), entirely on this device. No <video> element / blob URL is used (the CSP
// does not allow media from blob:), and no pixel data is decoded.
//
// Why it exists: when a video is chosen from the iOS / iPadOS Photos library, the OS may hand the browser an
// optimised copy instead of the original (the same video chosen from Files is the untouched original). The
// page cannot see which one it got, so the best it can do is look at how much data the video stream carries
// per pixel. That is a hint, never proof, and the wording shown to the user says "may".

/** Bits of video data per pixel per frame below which we show the hint. Frame-rate and resolution independent
 *  (so it is not a file-size cutoff): 0.03 is ≈1.9 Mbps for 1080p30 or ≈7.5 Mbps for 4K30. */
export const LOW_BPP = 0.03;

const MAX_MOOV = 32 * 1024 * 1024; // refuse to read an absurdly large index into memory
const MAX_TOP_BOXES = 4096;

export const isIOS = (nav = typeof navigator !== 'undefined' ? navigator : {}) =>
  /iPad|iPhone|iPod/.test(nav.userAgent || '') || (nav.platform === 'MacIntel' && (nav.maxTouchPoints || 0) > 1); // iPadOS Safari reports a Mac user agent

/** MP4 / MOV / M4V only: other containers are not analysed (no evidence either way → no hint). */
export const isMp4Family = f => !!f && (/^video\/(mp4|quicktime|x-m4v)$/i.test(f.type || '') || /\.(mp4|mov|m4v)$/i.test(f.name || ''));

const u32 = (v, o) => v.getUint32(o);
const u64 = (v, o) => Number(v.getBigUint64(o));
const tag = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

/** Iterate child boxes inside a DataView range. */
function* boxes(v, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = u32(v, p), hdr = 8; const type = tag(v, p + 4);
    if (size === 1) { if (p + 16 > end) return; size = u64(v, p + 8); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, body: p + hdr, end: p + size };
    p += size;
  }
}
const find = (v, box, type) => { for (const b of boxes(v, box.body, box.end)) if (b.type === type) return b; return null; };

/** Locate the "moov" box by hopping over top-level boxes with tiny reads (works when moov is after a huge mdat). */
async function readMoov(file) {
  let pos = 0;
  for (let i = 0; i < MAX_TOP_BOXES && pos + 8 <= file.size; i++) {
    const head = new DataView(await file.slice(pos, pos + 16).arrayBuffer());
    if (head.byteLength < 8) return null;
    let size = head.getUint32(0), hdr = 8; const type = tag(head, 4);
    if (size === 1) { if (head.byteLength < 16) return null; size = Number(head.getBigUint64(8)); hdr = 16; } else if (size === 0) size = file.size - pos;
    if (size < hdr || pos + size > file.size) return null;
    if (type === 'moov') return size - hdr > MAX_MOOV ? null : new DataView(await file.slice(pos + hdr, pos + size).arrayBuffer());
    pos += size;
  }
  return null;
}

/** → { width, height, frames, seconds, fps, videoBytes, bpp } for the first video track, or null if it can't be read reliably. */
export async function probeVideo(file) {
  try {
    const v = await readMoov(file); if (!v) return null;
    const root = { body: 0, end: v.byteLength };
    for (const trak of boxes(v, root.body, root.end)) {
      if (trak.type !== 'trak') continue;
      const tkhd = find(v, trak, 'tkhd'); if (!tkhd) continue;
      const ver = v.getUint8(tkhd.body), w = u32(v, tkhd.end - 8) >>> 16, h = u32(v, tkhd.end - 4) >>> 16; // width/height are the last two 16.16 values
      if (!(w > 0 && h > 0) || (ver !== 0 && ver !== 1)) continue; // audio / other tracks have no picture size
      const mdia = find(v, trak, 'mdia'), mdhd = mdia && find(v, mdia, 'mdhd'), minf = mdia && find(v, mdia, 'minf'), stbl = minf && find(v, minf, 'stbl'), stsz = stbl && find(v, stbl, 'stsz');
      if (!mdhd || !stsz) return null;
      const mv = v.getUint8(mdhd.body); const scale = u32(v, mdhd.body + (mv === 1 ? 20 : 12)); const dur = mv === 1 ? u64(v, mdhd.body + 24) : u32(v, mdhd.body + 16);
      const fixed = u32(v, stsz.body + 4), frames = u32(v, stsz.body + 8);
      if (!scale || !dur || !frames) return null; // fragmented MP4 (empty sample table) etc.: not analysed
      let bytes = 0;
      if (fixed) bytes = fixed * frames;
      else { if (stsz.body + 12 + frames * 4 > stsz.end) return null; for (let i = 0; i < frames; i++) bytes += u32(v, stsz.body + 12 + i * 4); }
      const seconds = dur / scale;
      return { width: w, height: h, frames, seconds, fps: frames / seconds, videoBytes: bytes, bpp: (bytes * 8) / (w * h * frames) };
    }
  } catch { /* unreadable / unsupported: no hint */ }
  return null;
}

/** True only when the video stream carries unusually little data per pixel. */
export const looksOptimized = info => !!info && Number.isFinite(info.bpp) && info.bpp < LOW_BPP;
