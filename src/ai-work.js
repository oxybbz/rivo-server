'use strict';
/* Rivo AI-member work layer: image/file/website/plan/research/
   translate/summary/youtube/post-draft intents (Bangla, Roman Bengali
   and English), free Pollinations image generation, DuckDuckGo/Bing
   research parsing and a no-dependency ZIP writer. Pure helpers are
   unit-tested in test/smoke.js; network calls take an injectable fetch. */

const WORK_COMMANDS = {
  image: 'image', pic: 'image', photo: 'image', chobi: 'image',
  website: 'website', site: 'website',
  file: 'file', code: 'file',
  plan: 'plan', research: 'research', search: 'research',
  translate: 'translate', onubad: 'translate',
  summarize: 'summarize', summary: 'summarize',
  youtube: 'youtube', yt: 'youtube',
  post: 'post', draft: 'post', caption: 'post',
  help: 'help', work: 'help', kaj: 'help',
};

function parseAiWorkIntent(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const cmd = t.match(/^!(\w+)\b\s*([\s\S]*)$/);
  if (cmd && WORK_COMMANDS[cmd[1].toLowerCase()]) {
    return { kind: WORK_COMMANDS[cmd[1].toLowerCase()], args: (cmd[2] || '').trim() };
  }
  const low = t.toLowerCase();
  const make = /(banau|banao|baniye|banai|make|build|create|generate|design|dau|dao|deu|দাও|বানাও|বানিয়ে|তৈরি|বানাই)/i;
  // Approval of a previous post draft.
  if (/^(approve|approved|ha|haa|yes|ok|okay|post koro|publish koro|হ্যাঁ|ঠিক আছে|পোস্ট করো|অনুমোদন)\b/i.test(t)
    && /(approve|post|publish|পোস্ট|অনুমোদন)/i.test(t)) return { kind: 'approve-post', args: t };
  if (/^(approve|approved)$/i.test(t)) return { kind: 'approve-post', args: t };
  // Image: pic/image/photo/chobi + make/generate, or "chobi banau ...".
  if (/(image|pic|picture|photo|chobi|ছবি|ইমেজ|ফটো)/i.test(t) && make.test(t)) return { kind: 'image', args: t };
  if (/^(draw|আঁকো|eko)\b/i.test(t)) return { kind: 'image', args: t };
  // Website (not "how long / how to" questions).
  const asksHow = /(koto\s*(din|somoy|time)|কত\s*(দিন|সময়)|how\s+long|how\s+to\s+(make|build|create)|কীভাবে\s*বান)/i.test(t);
  if (!asksHow && /(website|web ?page|landing page|portfolio site|ওয়েবসাইট)/i.test(t) && make.test(t)) {
    return { kind: 'website', args: t };
  }
  // File / code.
  if (/([\w-]{1,40})\.(html|css|js|py|md|csv|json|txt)\b/i.test(t) && make.test(t)) return { kind: 'file', args: t };
  if (/(file|code|script|ফাইল|কোড)/i.test(t) && make.test(t)) return { kind: 'file', args: t };
  // Plan.
  if (/(plan|porikolpona|পরিকল্পনা|প্ল্যান)/i.test(t) && /(banau|banao|make|create|dau|dao|বানাও|দাও|করো)/i.test(t)) {
    return { kind: 'plan', args: t };
  }
  // Research.
  if (/\b(research|search the web|google kore|khuje dau|khujo)\b/i.test(low)
    || /(খুঁজে দাও|গবেষণা|রিসার্চ|তথ্য খোঁজ)/.test(t)) return { kind: 'research', args: t };
  // Translate.
  if (/\b(translate|onubad)\b/i.test(low) || /অনুবাদ/.test(t)) return { kind: 'translate', args: t };
  // Summarize.
  if (/\b(summarize|summary|sarsonkhep|saransho)\b/i.test(low) || /(সারসংক্ষেপ|সারাংশ)/.test(t)) {
    return { kind: 'summarize', args: t };
  }
  // YouTube pack.
  if (/(youtube|yt|ইউটিউব)/i.test(t) && /(title|script|thumbnail|idea|video|টাইটেল|স্ক্রিপ্ট|থাম্বনেইল|ভিডিও)/i.test(t)) {
    return { kind: 'youtube', args: t };
  }
  // Post / caption draft (approval before publishing).
  if (/(post|caption|পোস্ট|ক্যাপশন)/i.test(t) && /(banau|banao|make|write|likho|dau|dao|kore dau|বানাও|লেখো|দাও|করে দাও)/i.test(t)) {
    return { kind: 'post', args: t };
  }
  if (/^(help|ki ki paro|ki paro|তুমি কি পারো|কি কি পারো)\b/i.test(t)) return { kind: 'help', args: t };
  return null;
}

const AI_WORK_HELP = [
  'আমি Rivo-র ভিতরে এই কাজগুলো করতে পারি:',
  '✨ Sticker: ছবি/video পাঠিয়ে “sticker বানাও” (text: Hello দিলে লেখা বসবে), “sticker pack দাও”',
  '🎨 ছবি: “একটা বিড়ালের ছবি বানাও” / !image cat',
  '🌐 Website: “portfolio website বানাও” / !website portfolio',
  '📄 File/code: “index.html file বানাও” / !file main.py',
  '📋 Plan: “Rivo launch-এর plan বানাও” / !plan ...',
  '🔎 Research: “AI trend research করো” / !research ...',
  '🌐 Translate: !translate <text>',
  '📝 Summary: !summarize <long text>',
  '🎬 YouTube: “youtube title/script দাও” / !youtube ...',
  '📝 Post draft: “post caption বানাও” — publish-এর আগে তোমার approve লাগবে।',
].join('\n');

// ---------- File generation helpers ----------
const FILE_TYPES = {
  html: 'text/html', css: 'text/css', js: 'text/javascript', py: 'text/x-python',
  md: 'text/markdown', csv: 'text/csv', json: 'application/json', txt: 'text/plain',
};
function parseFileRequest(text) {
  const t = String(text || '');
  const m = t.match(/([\w-]{1,40})\.(html|css|js|py|md|csv|json|txt)\b/i);
  if (m) return { filename: `${m[1].toLowerCase()}.${m[2].toLowerCase()}`, ext: m[2].toLowerCase() };
  if (/\b(html|website|web ?page|ওয়েবসাইট)\b/i.test(t)) return { filename: 'index.html', ext: 'html' };
  if (/\b(python|py)\b/i.test(t)) return { filename: 'main.py', ext: 'py' };
  if (/\b(csv|spreadsheet|table)\b/i.test(t)) return { filename: 'data.csv', ext: 'csv' };
  if (/\b(markdown|md|notes?)\b/i.test(t)) return { filename: 'notes.md', ext: 'md' };
  if (/\b(javascript|js)\b/i.test(t)) return { filename: 'main.js', ext: 'js' };
  return { filename: 'output.txt', ext: 'txt' };
}
function stripCodeFence(raw) {
  let s = String(raw || '').trim();
  const m = s.match(/```[\w-]*\n([\s\S]*?)```/);
  if (m) s = m[1].trim();
  return s.slice(0, 120000);
}
function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function fallbackFile(ext, topic) {
  const t = String(topic || 'Rivo').replace(/^(website|file|code)\s*(banau|banao|make|create)?\s*/i, '').slice(0, 120) || 'Rivo';
  if (ext === 'html') {
    return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="UTF-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + `<title>${escapeHtml(t)}</title><style>body{font-family:system-ui;background:#0b0b12;color:#fff;`
      + 'display:grid;place-items:center;min-height:100vh;margin:0}main{text-align:center;padding:24px}'
      + `h1{font-size:42px}</style></head><body><main><h1>${escapeHtml(t)}</h1>`
      + '<p>Built by a Rivo AI member. Publish only after owner approval.</p></main></body></html>';
  }
  if (ext === 'py') return `# ${t}\nprint("Hello from Rivo AI")\n`;
  if (ext === 'js') return `// ${t}\nconsole.log("Hello from Rivo AI");\n`;
  if (ext === 'csv') return `title,note\n"${t.replace(/"/g, '""')}","Generated by Rivo AI"\n`;
  if (ext === 'json') return JSON.stringify({ title: t, generatedBy: 'Rivo AI' }, null, 2);
  if (ext === 'md') return `# ${t}\n\nGenerated by a Rivo AI member.\n`;
  return `${t}\n`;
}

// ---------- ZIP writer (STORE, no dependency) ----------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function makeZip(files) {
  const chunks = []; const central = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(String(f.name).replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x800, 6);
    head.writeUInt16LE(0x21, 12);
    head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    chunks.push(head, name, data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8); cen.writeUInt16LE(0x21, 14);
    cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += head.length + name.length + data.length;
  }
  const centralSize = central.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
}

// ---------- Web research (DuckDuckGo HTML, Bing fallback, no key) ----------
function cleanHtmlText(s, max = 300) {
  return String(s || '').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
function parseSearchHtml(html, max = 5) {
  const out = [];
  const rx = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>)?/g;
  let m;
  while ((m = rx.exec(String(html || ''))) && out.length < max) {
    let url = m[1].replace(/&amp;/g, '&');
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) { try { url = decodeURIComponent(uddg[1]); } catch (_) { /* keep */ } }
    if (!/^https?:\/\//.test(url)) continue;
    out.push({ title: cleanHtmlText(m[2], 140), url, snippet: cleanHtmlText(m[3], 260) });
  }
  return out;
}
function parseBingHtml(html, max = 5) {
  const out = [];
  const rx = /<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/g;
  let m;
  while ((m = rx.exec(String(html || ''))) && out.length < max) {
    let url = m[1].replace(/&amp;/g, '&');
    const u = url.match(/[?&]u=a1([A-Za-z0-9_-]+)/);
    if (u) { try { url = Buffer.from(u[1], 'base64url').toString('utf8'); } catch (_) { /* keep */ } }
    if (!/^https?:\/\//.test(url) || /bing\.com/.test(url)) continue;
    const after = String(html).slice(rx.lastIndex, rx.lastIndex + 900);
    const snip = (after.match(/<p[^>]*>([\s\S]*?)<\/p>/) || [])[1] || '';
    out.push({ title: cleanHtmlText(m[2], 140), url, snippet: cleanHtmlText(snip, 260) });
  }
  return out;
}
async function webSearch(query, fetchImpl = fetch) {
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
  const get = async (url) => {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetchImpl(url, { signal: ctl.signal, headers: { 'user-agent': ua } });
      return r.ok ? await r.text() : '';
    } catch (_) { return ''; } finally { clearTimeout(to); }
  };
  let results = parseSearchHtml(await get(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`));
  if (!results.length) results = parseBingHtml(await get(`https://www.bing.com/search?q=${encodeURIComponent(query)}`));
  return results;
}

// ---------- Image generation (free Pollinations, no key) ----------
function imageUrl(prompt, seed, size = 768) {
  const p = encodeURIComponent(String(prompt || '').slice(0, 500));
  const s = seed != null ? `&seed=${seed}` : '';
  return `https://image.pollinations.ai/prompt/${p}?width=${size}&height=${size}&nologo=true${s}`;
}
async function generateAiImage(prompt, fetchImpl = fetch, sleep) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  // DM attachment cap in Rivo is ~650 KB decoded; keep the data URL safe.
  const attempts = [
    { url: imageUrl(prompt, Math.floor(Math.random() * 1e9), 768), timeout: 90000 },
    { url: imageUrl(prompt, Math.floor(Math.random() * 1e9), 512), timeout: 90000 },
  ];
  for (let i = 0; i < attempts.length; i += 1) {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), attempts[i].timeout);
    try {
      const r = await fetchImpl(attempts[i].url, { signal: ctl.signal });
      if (r.ok) {
        const ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
        if (ct.startsWith('image/')) {
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length >= 5000 && buf.length <= 600 * 1024) {
            return { buffer: buf, ext: ct.includes('png') ? 'png' : 'jpg', mime: ct.split(';')[0] };
          }
          if (buf.length > 600 * 1024 && i === 0) continue; // retry smaller
        }
      } else if ((r.status === 402 || r.status === 429 || r.status === 503) && i === 0) {
        await wait(8000); // free-limit cooldown, then smaller retry
        continue;
      }
    } catch (_) { /* retry smaller */ } finally { clearTimeout(to); }
  }
  return null;
}

function extractiveSummary(text, sentences = 5) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const parts = clean.match(/[^.!?।]+[.!?।]+/g) || [clean];
  return parts.slice(0, sentences).map((p) => p.trim()).join(' ').slice(0, 1500);
}

module.exports = {
  parseAiWorkIntent, AI_WORK_HELP, FILE_TYPES, parseFileRequest,
  stripCodeFence, fallbackFile, makeZip, crc32,
  parseSearchHtml, parseBingHtml, webSearch,
  imageUrl, generateAiImage, extractiveSummary,
};
