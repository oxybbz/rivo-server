'use strict';
/* Rivo AI sticker maker: photo -> transparent outlined sticker (WebP/PNG),
   short video -> animated WebP sticker, optional caption text.
   Background removal is an edge flood-fill of the corner colour (works
   best on plain backgrounds; busy photos keep their background inside
   the white outline). Uses sharp + ffmpeg-static when available. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

let sharp = null;
try { sharp = require('sharp'); } catch (_) { sharp = null; }
let ffmpegPath = null;
try { ffmpegPath = require('ffmpeg-static'); } catch (_) { ffmpegPath = null; }

function parseStickerRequest(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const isSticker = /(sticker|স্টিকার)/i.test(t);
  const pack = /(sticker\s*pack|pack\s*(dau|dao|banau)|স্টিকার\s*প্যাক)/i.test(t);
  if (pack) return { kind: 'sticker-pack', text: '' };
  if (!isSticker) return null;
  let label = '';
  const q = t.match(/["“]([^"”]{1,40})["”]/) || t.match(/(?:text|lekha|লেখা)\s*[:：]\s*(.{1,40})$/i);
  if (q) label = q[1].trim();
  return { kind: 'sticker', text: label, prompt: t };
}

function escapeXml(s) {
  return String(s || '').replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;',
  }[c]));
}
function textSvg(label, w = 512) {
  const size = label.length > 14 ? 44 : 58;
  return Buffer.from(`<svg width="${w}" height="110" xmlns="http://www.w3.org/2000/svg">
<text x="50%" y="72" text-anchor="middle" font-family="sans-serif" font-weight="800"
 font-size="${size}" fill="#ffffff" stroke="#111111" stroke-width="10" paint-order="stroke">${escapeXml(label)}</text></svg>`);
}

/* Flood-fill transparent from edges where colour ~= corner colour. */
function knockOutBackground(data, w, h, channels) {
  const corner = [data[0], data[1], data[2]];
  const tol = 42;
  const seen = new Uint8Array(w * h);
  const stack = [];
  const push = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    if (seen[i]) return;
    seen[i] = 1;
    const o = i * channels;
    const d = Math.abs(data[o] - corner[0]) + Math.abs(data[o + 1] - corner[1]) + Math.abs(data[o + 2] - corner[2]);
    if (d <= tol * 3) { data[o + 3] = 0; stack.push(i); }
  };
  for (let x = 0; x < w; x += 1) { push(x, 0); push(x, h - 1); }
  for (let y = 0; y < h; y += 1) { push(0, y); push(w - 1, y); }
  while (stack.length) {
    const i = stack.pop();
    const x = i % w; const y = (i / w) | 0;
    push(x + 1, y); push(x - 1, y); push(x, y + 1); push(x, y - 1);
  }
  return data;
}

async function makeImageSticker(buffer, opts = {}) {
  if (!sharp) throw new Error('sharp unavailable');
  const size = 512;
  const inner = await sharp(buffer).rotate()
    .resize(size - 36, size - 36, { fit: 'inside', withoutEnlargement: false })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  knockOutBackground(inner.data, inner.info.width, inner.info.height, 4);
  const subject = await sharp(inner.data, {
    raw: { width: inner.info.width, height: inner.info.height, channels: 4 },
  }).png().toBuffer();
  // White outline: blurred alpha silhouette behind the subject.
  const meta = await sharp(subject).metadata();
  const alpha = await sharp(subject).extractChannel(3).blur(6).threshold(10).png().toBuffer();
  const silhouette = await sharp({
    create: { width: meta.width, height: meta.height, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
  }).composite([{ input: alpha, blend: 'dest-in' }]).png().toBuffer();
  const outlined = await sharp(silhouette).composite([{ input: subject }]).png().toBuffer();
  const layers = [{ input: outlined, gravity: 'centre' }];
  if (opts.text) layers.push({ input: textSvg(opts.text, size), top: size - 118, left: 0 });
  const canvas = sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).composite(layers);
  let out = await canvas.clone().webp({ quality: 88, alphaQuality: 100 }).toBuffer();
  if (out.length > 600 * 1024) out = await canvas.clone().webp({ quality: 65 }).toBuffer();
  return { buffer: out, ext: 'webp', mime: 'image/webp' };
}

function runFfmpeg(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) { reject(new Error('ffmpeg unavailable')); return; }
    execFile(ffmpegPath, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).slice(-300)));
      else resolve(stdout);
    });
  });
}

async function makeVideoSticker(buffer, ext = 'mp4', opts = {}) {
  if (!sharp || !ffmpegPath) throw new Error('ffmpeg/sharp unavailable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rivo-sticker-'));
  try {
    const input = path.join(dir, `in.${String(ext).replace(/[^a-z0-9]/gi, '') || 'mp4'}`);
    const output = path.join(dir, 'sticker.webp');
    fs.writeFileSync(input, buffer);
    const vf = 'fps=10,scale=512:512:force_original_aspect_ratio=increase,crop=512:512,format=yuva420p';
    const args = ['-y', '-t', '3', '-i', input];
    if (opts.text) {
      const overlay = path.join(dir, 'text.png');
      await sharp(textSvg(opts.text, 512)).png().toFile(overlay);
      args.push('-i', overlay, '-filter_complex',
        `[0:v]${vf}[v];[v][1:v]overlay=0:H-h-8`, '-loop', '0');
    } else {
      args.push('-vf', vf, '-loop', '0');
    }
    args.push('-c:v', 'libwebp', '-quality', '70', '-compression_level', '4', output);
    await runFfmpeg(args);
    let out = fs.readFileSync(output);
    if (out.length > 600 * 1024) { // retry smaller/faster
      await runFfmpeg(['-y', '-t', '2', '-i', input, '-vf',
        'fps=8,scale=384:384:force_original_aspect_ratio=increase,crop=384:384,format=yuva420p',
        '-loop', '0', '-c:v', 'libwebp', '-quality', '55', output]);
      out = fs.readFileSync(output);
    }
    if (!out.length) throw new Error('empty sticker');
    return { buffer: out, ext: 'webp', mime: 'image/webp', animated: true };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
}

module.exports = { parseStickerRequest, makeImageSticker, makeVideoSticker, knockOutBackground, textSvg };
