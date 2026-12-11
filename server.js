// TranscriptHub — YouTube transcript server (zero npm dependencies)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 3000;
const PUBLIC = __dirname; // flat repo: only index.html is served (see guard in the static handler)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
async function fetchText(url, headers = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...headers } });
  if (!r.ok) throw new Error('Fetch failed: ' + r.status);
  return r.text();
}
const decodeEntities = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
// ---------- YouTube ----------
function youtubeId(url) {
  const m = String(url).match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : (/^[A-Za-z0-9_-]{11}$/.test(String(url).trim()) ? String(url).trim() : null);
}
async function youtubeTranscriptYtdlp(id, wantLang) {
  const url = `https://www.youtube.com/watch?v=${id}`;
  const out = await runYtdlp(['--dump-single-json', '--no-warnings', '--skip-download', url], 60000);
  const info = JSON.parse(out);
  const manual = info.subtitles || {};
  const auto = info.automatic_captions || {};
  const manualKeys = Object.keys(manual).filter(k => !k.includes('-'));
  const autoKeys = Object.keys(auto).filter(k => ['en', 'hi', 'en-orig'].includes(k) || !k.includes('-'));
  const langs = [
    ...manualKeys.map(k => ({ code: k, name: k, kind: 'manual' })),
    ...autoKeys.filter(k => !manualKeys.includes(k)).map(k => ({ code: k, name: k, kind: 'asr' }))
  ];
  if (!langs.length) { const e = new Error('This video has no captions/subtitles, so no transcript is available. Try another video.'); e.code = 'NO_CAPTIONS'; throw e; }
  let chosen = null, isManual = false;
  const pick = (keys, pref) => keys.find(k => k === pref) || keys.find(k => k.startsWith(pref + '-')) || keys.find(k => k.startsWith(pref));
  if (wantLang && wantLang !== 'auto') {
    chosen = pick(manualKeys, wantLang); if (chosen) isManual = true;
    if (!chosen) chosen = pick(autoKeys, wantLang);
  }
  if (!chosen) { chosen = pick(manualKeys, 'en'); if (chosen) isManual = true; }
  if (!chosen) { chosen = pick(manualKeys, 'hi'); if (chosen) isManual = true; }
  if (!chosen && manualKeys.length) { chosen = manualKeys[0]; isManual = true; }
  if (!chosen) chosen = pick(autoKeys, 'en') || pick(autoKeys, 'hi') || autoKeys[0];
  if (!chosen) { const e = new Error('No usable caption track found.'); e.code = 'NO_CAPTIONS'; throw e; }
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'th-'));
  try {
    await runYtdlp(['--skip-download', isManual ? '--write-subs' : '--write-auto-subs', '--sub-langs', chosen, '--sub-format', 'json3', '-o', path.join(tmp, '%(id)s'), '--no-warnings', url], 90000);
    const file = fs.readdirSync(tmp).find(f => f.endsWith('.json3'));
    if (!file) { const e = new Error('Captions could not be downloaded for this video.'); e.code = 'NO_CAPTIONS'; throw e; }
    const capJson = JSON.parse(fs.readFileSync(path.join(tmp, file), 'utf8'));
    const segments = [];
    for (const ev of capJson.events || []) {
      if (!ev.segs) continue;
      const text = ev.segs.map(s => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
      if (!text) continue;
      segments.push({ start: (ev.tStartMs || 0) / 1000, dur: (ev.dDurationMs || 0) / 1000, text: decodeEntities(text) });
    }
    if (!segments.length) { const e = new Error('Captions were found but they are empty.'); e.code = 'NO_CAPTIONS'; throw e; }
    return {
      platform: 'youtube', id, title: info.title || 'YouTube Video', author: info.uploader || info.channel || '',
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      duration: info.duration || (segments[segments.length - 1].start + segments[segments.length - 1].dur),
      language: chosen, captionKind: isManual ? 'manual' : 'auto-generated',
      availableLanguages: langs, segments, sourceUrl: url
    };
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} }
}
// ---------- TranscriptAPI (paid-credit fallback, key from env only) ----------
const TRANSCRIPT_API_KEY = process.env.TRANSCRIPT_API_KEY || '';

async function transcriptApiGet(pathAndQuery) {
  const r = await fetch('https://transcriptapi.com/api/v2' + pathAndQuery, {
    headers: { 'Authorization': 'Bearer ' + TRANSCRIPT_API_KEY, 'User-Agent': 'TranscriptHub/1.0' }
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error((j && (j.message || j.error)) || ('TranscriptAPI HTTP ' + r.status));
    err.status = r.status;
    if (r.status === 404) err.code = 'NO_CAPTIONS';
    throw err;
  }
  return j;
}

async function youtubeTranscriptApi(id, wantLang) {
  if (!TRANSCRIPT_API_KEY) throw Object.assign(new Error('TranscriptAPI key not configured'), { code: 'NO_API_KEY' });
  let meta = {};
  let availableLanguages = [];
  try {
    meta = await transcriptApiGet('/youtube/info?video_url=' + encodeURIComponent(id));
    const langs = meta.available_languages || meta.availableLanguages || [];
    availableLanguages = langs.map(l => {
      if (typeof l === 'string') return { code: l, name: l, kind: l.startsWith('asr') ? 'asr' : 'manual' };
      const code = l.code || l.language || l.lang || '';
      return { code, name: l.name || code, kind: l.kind === 'auto' ? 'asr' : 'manual' };
    });
  } catch (e) {
    if (e.code === 'NO_CAPTIONS') throw e;
    meta = {};
  }
  let qs = '/youtube/transcript?video_url=' + encodeURIComponent(id) + '&format=json&include_timestamp=true&send_metadata=true';
  if (wantLang && wantLang !== 'auto') qs += '&language=' + encodeURIComponent(wantLang + ',en,hi');
  const j = await transcriptApiGet(qs);
  const raw = j.transcript || j.segments || [];
  const segments = raw.map(s => ({ start: s.start || 0, dur: s.duration || s.dur || 0, text: decodeEntities(String(s.text || '')).replace(/\s+/g, ' ').trim() })).filter(s => s.text);
  if (!segments.length) throw Object.assign(new Error('No captions'), { code: 'NO_CAPTIONS' });
  const m = j.metadata || meta.metadata || meta || {};
  const language = j.language || m.language || 'en';
  return {
    platform: 'youtube', id,
    title: m.title || j.title || 'YouTube Video',
    author: m.author || m.channel || j.author || '',
    thumbnail: m.thumbnail || j.thumbnail || ('https://i.ytimg.com/vi/' + id + '/hqdefault.jpg'),
    duration: j.length_seconds || m.length_seconds || m.duration || (segments.length ? segments[segments.length - 1].start + (segments[segments.length - 1].dur || 0) : 0),
    language,
    captionKind: String(language).startsWith('asr') ? 'auto-generated' : 'manual',
    availableLanguages,
    segments,
    sourceUrl: 'https://www.youtube.com/watch?v=' + id
  };
}

// Small in-memory cache: the same video asked again is served instantly and
// never spends a TranscriptAPI credit twice. Capped so RAM stays tiny.
const transcriptCache = new Map();
async function youtubeTranscript(id, wantLang) {
  const cacheKey = id + '|' + (wantLang || 'auto');
  const hit = transcriptCache.get(cacheKey);
  if (hit) return hit;
  const result = await youtubeTranscriptUncached(id, wantLang);
  if (transcriptCache.size >= 200) transcriptCache.delete(transcriptCache.keys().next().value);
  transcriptCache.set(cacheKey, result);
  return result;
}
async function youtubeTranscriptUncached(id, wantLang) {
  // Primary route: yt-dlp (the plain timedtext API returns empty from many server IPs)
  try { return await youtubeTranscriptYtdlp(id, wantLang); }
  catch (e) {
    if (e.code === 'NO_CAPTIONS') throw e;
    const msg = (e.stderr || e.message || '').toString();
    const regionLocked = /not made this video available in your country|available in your country|region/i.test(msg);
    // NOTE: do not treat "sign in" as private — YouTube's bot check says
    // "Sign in to confirm you're not a bot" for perfectly public videos on
    // server IPs. That misclassification skipped the API fallback and showed
    // a wrong "private" error (seen live 2026-12-11). Always try the API
    // fallback first; its free info call 404s on truly private videos, so
    // no credit is spent on them.
    // Fallback 1: TranscriptAPI (1 credit) — only when yt-dlp failed, so the
    // free credits are spent solely on videos the free route cannot read.
    try { return await youtubeTranscriptApi(id, wantLang); }
    catch (apiErr) {
      console.error('[transcripthub] TranscriptAPI fallback failed:', (apiErr && apiErr.message) || apiErr);
      if (apiErr.code === 'NO_CAPTIONS') throw new Error('This video has no captions/subtitles, so no transcript is available. Try another video.');
    }
    if (regionLocked) throw new Error('This video is blocked outside its country (the uploader restricted it by region), so the server cannot read it. Try another video.');
    if (/private|members-only/i.test(msg)) throw new Error('This video is private or members-only, so its transcript cannot be fetched. Try a public video.');
    try { return await youtubeTranscriptWeb(id, wantLang); }
    catch (_) { throw new Error('YouTube refused this request from the server (rate limit or block). Wait a minute and try again, or try another video.'); }
  }
}
async function youtubeTranscriptWeb(id, wantLang) {
  const html = await fetchText(`https://www.youtube.com/watch?v=${id}`);
  const marker = 'ytInitialPlayerResponse = ';
  const i = html.indexOf(marker);
  if (i < 0) throw new Error('Could not read this YouTube video page.');
  let depth = 0, end = -1; const start = i + marker.length;
  for (let j = start; j < html.length; j++) {
    if (html[j] === '{') depth++;
    else if (html[j] === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
  }
  const pr = JSON.parse(html.slice(start, end));
  const vd = pr.videoDetails || {};
  const tracks = pr?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
  if (!tracks.length) {
    const e = new Error('This video has no captions/subtitles, so no transcript is available. Try another video.');
    e.code = 'NO_CAPTIONS'; throw e;
  }
  const langs = tracks.map(t => ({ code: t.languageCode, name: (t.name?.simpleText || (t.name?.runs || []).map(r => r.text).join('') || t.languageCode), kind: t.kind || 'manual' }));
  let track = null;
  if (wantLang && wantLang !== 'auto') track = tracks.find(t => t.languageCode === wantLang) || tracks.find(t => t.languageCode.startsWith(wantLang));
  if (!track) track = tracks.find(t => t.languageCode === 'en') || tracks.find(t => t.languageCode === 'hi') || tracks[0];
  const capUrl = track.baseUrl + '&fmt=json3';
  const capText = await fetchText(capUrl);
  const capJson = JSON.parse(capText);
  const segments = [];
  for (const ev of capJson.events || []) {
    if (!ev.segs) continue;
    const text = ev.segs.map(s => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
    if (!text) continue;
    segments.push({ start: (ev.tStartMs || 0) / 1000, dur: (ev.dDurationMs || 0) / 1000, text: decodeEntities(text) });
  }
  if (!segments.length) { const e = new Error('Captions were found but they are empty.'); e.code = 'NO_CAPTIONS'; throw e; }
  return {
    platform: 'youtube', id, title: vd.title || 'YouTube Video', author: vd.author || '',
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
    duration: segments.length ? segments[segments.length - 1].start + segments[segments.length - 1].dur : 0,
    language: track.languageCode, captionKind: track.kind === 'asr' ? 'auto-generated' : 'manual',
    availableLanguages: langs, segments, sourceUrl: `https://www.youtube.com/watch?v=${id}`
  };
}
// ---------- Instagram / generic via yt-dlp ----------
function ytdlpPath() {
  const candidates = [process.env.YTDLP_PATH, path.join(__dirname, '.venv', 'bin', 'yt-dlp'), 'yt-dlp'].filter(Boolean);
  return candidates;
}
function runYtdlp(args, timeoutMs = 90000) {
  const paths = ytdlpPath();
  return new Promise((resolve, reject) => {
    const tryNext = idx => {
      if (idx >= paths.length) return reject(new Error('yt-dlp is not available on the server.'));
      execFile(paths[idx], args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') return tryNext(idx + 1);
        if (err) { err.stderr = stderr; return reject(err); }
        resolve(stdout);
      });
    };
    tryNext(0);
  });
}
function parseVTT(vtt) {
  const segments = []; const blocks = vtt.split(/\n\n+/);
  for (const b of blocks) {
    const m = b.match(/(\d+):(\d+):(\d+)[.,](\d+)\s*-->/);
    if (!m) continue;
    const start = (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4]) / 1000;
    const text = b.split('\n').slice(1).join(' ').replace(/<[^>]+>/g, '').trim();
    if (text && (!segments.length || segments[segments.length - 1].text !== text)) segments.push({ start, dur: 0, text });
  }
  return segments;
}
async function instagramTranscript(url, wantLang) {
  let info;
  try {
    const out = await runYtdlp(['--dump-single-json', '--no-warnings', '--skip-download', url]);
    info = JSON.parse(out);
  } catch (e) {
    const msg = (e.stderr || e.message || '').toString();
    if (/login|cookie|private/i.test(msg)) throw Object.assign(new Error('Instagram is blocking this reel or it is private. Only public reels work, and Instagram sometimes requires login. Try a YouTube link, or try this reel again later.'), { code: 'IG_BLOCKED' });
    throw Object.assign(new Error('Could not read this Instagram reel. Check the link is a public reel and try again.'), { code: 'IG_FAIL' });
  }
  const subs = { ...(info.subtitles || {}), ...(info.automatic_captions || {}) };
  const langKeys = Object.keys(subs);
  let chosen = null;
  if (wantLang && wantLang !== 'auto') chosen = langKeys.find(k => k === wantLang || k.startsWith(wantLang));
  if (!chosen) chosen = langKeys.find(k => k.startsWith('en')) || langKeys.find(k => k.startsWith('hi')) || langKeys[0];
  if (chosen) {
    const fmt = (subs[chosen] || []).find(f => f.ext === 'vtt') || (subs[chosen] || [])[0];
    if (fmt && fmt.url) {
      const vtt = await fetchText(fmt.url);
      const segments = parseVTT(vtt);
      if (segments.length) return {
        platform: 'instagram', id: info.id, title: info.title || info.description?.slice(0, 80) || 'Instagram Reel',
        author: info.uploader || '', thumbnail: info.thumbnail || '', duration: info.duration || (segments[segments.length - 1]?.start || 0),
        language: chosen, captionKind: info.subtitles?.[chosen] ? 'manual' : 'auto-generated',
        availableLanguages: langKeys.map(k => ({ code: k, name: k, kind: info.subtitles?.[k] ? 'manual' : 'asr' })),
        segments, sourceUrl: url
      };
    }
  }
  // No captions on the reel -> Whisper AI transcription if the server has it installed
  const whisperScript = path.join(__dirname, 'transcribe.py');
  if (fs.existsSync(whisperScript)) {
    try {
      // No ffmpeg on Render: download bestaudio as-is; faster-whisper decodes via PyAV.
      const out = await runYtdlp(['-f', 'bestaudio/best', '--no-playlist', '-o', path.join(require('os').tmpdir(), 'reel-%(id)s.%(ext)s'), '--print', 'after_move:filepath', '--no-warnings', url], 120000);
      let file = out.trim().split('\n').pop();
      if (!file || !fs.existsSync(file)) {
        try {
          const dir = require('os').tmpdir();
          const cands = fs.readdirSync(dir).filter(f => f.startsWith('reel-' + (info.id || '') + '.')).map(f => path.join(dir, f));
          if (cands.length) file = cands.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
        } catch (_) {}
      }
      const py = fs.existsSync(path.join(__dirname, '.venv', 'bin', 'python')) ? path.join(__dirname, '.venv', 'bin', 'python') : 'python3';
      const tOut = await new Promise((resolve, reject) => execFile(py, [whisperScript, file], { timeout: 600000, maxBuffer: 32 * 1024 * 1024 }, (e, so, se) => e ? reject(new Error(se || e.message)) : resolve(so)));
      const parsed = JSON.parse(tOut);
      fs.unlink(file, () => {});
      if (parsed.segments?.length) return {
        platform: 'instagram', id: info.id, title: info.title || 'Instagram Reel', author: info.uploader || '',
        thumbnail: info.thumbnail || '', duration: info.duration || 0, language: parsed.language || 'unknown',
        captionKind: 'whisper-ai', availableLanguages: [{ code: parsed.language || 'auto', name: 'Whisper AI', kind: 'asr' }],
        segments: parsed.segments, sourceUrl: url
      };
    } catch (e) { console.error('[transcripthub] whisper path failed:', (e && e.message) || e); /* fall through to clear error */ }
  }
  throw Object.assign(new Error('This reel has no captions, and AI audio transcription (Whisper) is not active on this server yet, so a transcript cannot be made for it. YouTube videos and reels that carry captions work fully.'), { code: 'IG_NO_CAPTIONS' });
}
// ---------- Summary / chapters / keywords ----------
const STOP = new Set('the a an and or of to in is are was were for on with as by at from this that it its be been being have has had will would can could should may might do does did not no yes if but so such than then there here what when where who whom how all any each other more most many much own same only over under again further once out up down about into through after before between while during per via hai ki ka ke ko se ne mein hai hain tha thi the ek aur ya is us'.split(' '));
function analyse(segments) {
  const full = segments.map(s => s.text).join(' ');
  const words = full.toLowerCase().replace(/[^a-z0-9\u0900-\u097F\s]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));
  const freq = {}; words.forEach(w => freq[w] = (freq[w] || 0) + 1);
  const keywords = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([w, c]) => ({ word: w, count: c }));
  const sentences = full.match(/[^.!?।]+[.!?।]+/g) || [full];
  const scored = sentences.map(s => {
    const sw = s.toLowerCase().replace(/[^a-z0-9\u0900-\u097F\s]/g, ' ').split(/\s+/);
    const score = sw.reduce((a, w) => a + (freq[w] || 0), 0) / Math.max(sw.length, 1);
    return { s: s.trim(), score };
  }).sort((a, b) => b.score - a.score);
  const summary = scored.slice(0, 5).map(x => x.s).join(' ');
  const chapters = [];
  if (segments.length) {
    const totalDur = segments[segments.length - 1].start + (segments[segments.length - 1].dur || 0);
    const nCh = Math.min(8, Math.max(1, Math.round(totalDur / 120)));
    const span = totalDur / nCh;
    for (let c = 0; c < nCh; c++) {
      const cs = segments.filter(sg => sg.start >= c * span && sg.start < (c + 1) * span);
      if (!cs.length) continue;
      const cf = {}; cs.forEach(sg => sg.text.toLowerCase().replace(/[^a-z0-9\u0900-\u097F\s]/g, ' ').split(/\s+/).forEach(w => { if (w.length > 3 && !STOP.has(w)) cf[w] = (cf[w] || 0) + 1; }));
      const top = Object.entries(cf).sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]);
      chapters.push({ start: c * span, title: top.length ? top.join(' · ') : 'Part ' + (c + 1), text: cs.map(s => s.text).join(' ').slice(0, 400) });
    }
  }
  const wordCount = full.split(/\s+/).filter(Boolean).length;
  return { summary, keywords, chapters, wordCount, charCount: full.length, readingMinutes: Math.max(1, Math.round(wordCount / 150)) };
}
// ---------- Translate (free Google endpoint, chunked) ----------
async function translateText(text, target) {
  const chunks = []; let cur = '';
  for (const part of text.split(/(?<=[.!?।])\s+/)) { if ((cur + ' ' + part).length > 1500) { chunks.push(cur); cur = part; } else cur = cur ? cur + ' ' + part : part; }
  if (cur) chunks.push(cur);
  const out = [];
  for (const ch of chunks.slice(0, 40)) {
    let done = null;
    try {
      const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' + encodeURIComponent(target) + '&dt=t&q=' + encodeURIComponent(ch);
      const r = await fetch(u, { headers: { 'User-Agent': UA } });
      const txt = await r.text();
      const j = JSON.parse(txt);
      done = (j[0] || []).map(x => x[0]).join('');
    } catch (_) { /* try fallback */ }
    if (!done) {
      try {
        const r = await fetch('https://lingva.ml/api/v1/auto/' + encodeURIComponent(target) + '/' + encodeURIComponent(ch));
        const j = await r.json();
        if (j.translation) done = j.translation;
      } catch (_) { /* fall through */ }
    }
    if (!done) throw new Error('Free translation services are busy right now. Please try again in a little while.');
    out.push(done);
  }
  return out.join(' ');
}

// ---------- HTTP server ----------
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'POST' && u.pathname === '/api/transcript') {
      const { url, lang } = await readBody(req);
      if (!url) return sendJSON(res, 400, { error: 'Please paste a YouTube link.' });
      let result;
      const id = youtubeId(url);
      if (id) result = await youtubeTranscript(id, lang || 'auto');
      else if (/instagram\.com\//.test(url)) return sendJSON(res, 400, { error: 'Instagram support is removed for now. Please paste a YouTube video or Shorts link.' });
      else if (/youtube\.com|youtu\.be/.test(url)) return sendJSON(res, 400, { error: 'That YouTube link could not be understood. Paste a full video, Shorts or youtu.be link.' });
      else return sendJSON(res, 400, { error: 'Unsupported link. Paste a YouTube video or Shorts link.' });
      return sendJSON(res, 200, { ...result, analysis: analyse(result.segments) });
    }
    if (req.method === 'POST' && u.pathname === '/api/translate') {
      const { text, target } = await readBody(req);
      if (!text || !target) return sendJSON(res, 400, { error: 'Missing text or target language.' });
      const translated = await translateText(text, target);
      return sendJSON(res, 200, { translated });
    }
    if (u.pathname === '/health') return sendJSON(res, 200, { ok: true, transcriptApi: !!TRANSCRIPT_API_KEY });
    let file = u.pathname === '/' ? '/index.html' : u.pathname;
    if (file !== '/index.html') { res.writeHead(404); return res.end('Not found'); }
    const fp = path.join(PUBLIC, 'index.html');
    if (!fp.startsWith(PUBLIC) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    fs.createReadStream(fp).pipe(res);
  } catch (e) {
    sendJSON(res, 500, { error: e.message || 'Something went wrong.', code: e.code || 'ERROR' });
  }
});
server.listen(PORT, () => console.log('TranscriptHub running on port ' + PORT));
