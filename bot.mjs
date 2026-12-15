// TikTok -> YouTube bot (GitHub Actions). Node 24 + Python editor (editor.py), koi npm package nahi.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const E = process.env;
const num = (k, d) => (E[k] === undefined || E[k] === '' ? d : Number(E[k]));
const CFG = {
  maxPages: num('MAX_PAGES', 40), minDur: num('MIN_DURATION_SEC', 3), maxDur: num('MAX_DURATION_SEC', 180),
  maxFail: num('MAX_FAIL_RETRIES', 2),
  maxWaitMin: num('MAX_WAIT_MIN', 45),      // upload ke baad itni der tak sab videos ko public karne ka intezar
  minAgeSec: num('MIN_AGE_SEC', 150),       // upload ke itne second baad hi public (copyright check ko waqt dene ke liye)
  pollSec: num('POLL_SEC', 60), recoverMax: num('RECOVER_MAX_PER_RUN', 50), privacy: E.PUBLISH_PRIVACY || 'public',
  staleDays: num('STALE_DAYS', 3), editTimeoutMin: num('EDIT_TIMEOUT_MIN', 25),
  directPublic: E.DIRECT_PUBLIC === 'true', // true: video seedha public upload ho (status/publish calls ka quota istemal nahi hota)
  forcePublish: E.FORCE_PUBLISH === 'true', // true: intezar ke baad processing baqi ho tab bhi public kar do
  preferHd: E.PREFER_HD === 'true', dryRun: E.DRY_RUN === 'true',
};
// PUBLIC REPO: logs sab dekh sakte hain. Log mein koi naam, link, key ya error body NAHI. Tafseel sirf Google Sheet mein.
let step = 'start';
const crash = e => {
  console.log(`Run ruk gaya. Step: ${step}. ${e?.safe ? e.message : 'Type: ' + (e?.name || 'Error') + (String(e?.message).match(/HTTP \d{3}/)?.[0] ? ', ' + String(e.message).match(/HTTP \d{3}/)[0] : '')}`);
  process.exit(1);
};
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
const safeError = m => Object.assign(new Error(m), { safe: true });
step = 'secrets check';
for (const k of ['GOOGLE_SERVICE_ACCOUNT_JSON', 'SHEET_ID', 'TIKWM_KEY', 'GEMINI_API_KEY'])
  if (!E[k]) throw safeError('Secret missing: ' + k);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const mask = v => { if (v && E.GITHUB_ACTIONS && !/[\r\n]/.test(v)) console.log('::add-mask::' + v); };
const log = (...a) => console.log(...a);
const up = v => String(v || '').trim().toUpperCase();
const short = v => (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, 300);
// Log ke liye sirf HTTP code + reason ka ek lafz (jaise "HTTP 403 forbidden"). Body/naam/link kabhi nahi.
const why = e => {
  const m = String(e?.message || '');
  const code = m.match(/HTTP (\d{3})/)?.[1];
  const reason = m.match(/"reason":\s*"([A-Za-z0-9_.-]{1,40})"/)?.[1];
  return [code && 'HTTP ' + code, reason].filter(Boolean).join(' ') || e?.name || 'Error';
};
const quotaOut = new Set();   // jin Google projects (client id) ka aaj ka quota khatam ho chuka
const outOfQuota = a => quotaOut.has(a.yt_client_id);
// Jin projects ka 'queries' quota (status dekhna / public karna) khatam ya 0 hai: wahan video seedha public upload hoti hai
const noQuery = new Set();
const directFor = a => CFG.directPublic || noQuery.has(a.yt_client_id);
const QUOTA = /quotaExceeded|uploadLimitExceeded|rateLimitExceeded|exceeded (your|the number)/i;
let problems = 0;

// ---------- HTTP
async function http(url, { retries = 0, timeout = 30000, ...opts } = {}) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
      const text = await r.text();
      let body; try { body = JSON.parse(text); } catch { body = text; }
      if ((r.status === 429 || r.status >= 500) && i < retries) { await sleep(3000 * (i + 1)); continue; }
      return { status: r.status, body };
    } catch (e) {
      if (i >= retries) throw e;
      await sleep(3000 * (i + 1));
    }
  }
}
async function ok(label, url, opts) {
  const r = await http(url, opts);
  if (r.status >= 400) throw new Error(`[${label}] HTTP ${r.status}: ${short(r.body)}`);
  return r.body;
}

// ---------- Google Sheets (service account)
let gTok = null;
async function sheetToken() {
  if (gTok && Date.now() < gTok.exp) return gTok.value;
  const sa = JSON.parse(E.GOOGLE_SERVICE_ACCOUNT_JSON);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const b = await ok('google-login', 'https://oauth2.googleapis.com/token', { method: 'POST', retries: 2,
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig }) });
  mask(b.access_token);
  gTok = { value: b.access_token, exp: Date.now() + 50 * 60000 };
  return gTok.value;
}
const sheetUrl = p => `https://sheets.googleapis.com/v4/spreadsheets/${E.SHEET_ID}/values${p}`;
const sheetCall = async (path, method = 'GET', body) => ok('sheet', sheetUrl(path), { method, retries: 3,
  headers: { Authorization: 'Bearer ' + await sheetToken(), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });

const headers = {};
async function readTab(tab, required) {
  const v = (await sheetCall('/' + tab)).values || [];
  headers[tab] = (v[0] || []).map(h => String(h).trim());
  const missing = required.filter(h => !headers[tab].includes(h));
  if (missing.length) throw safeError(`Sheet "${tab}" mein ye column nahi: ${missing.join(', ')}`);
  return v.slice(1).map((row, i) => ({ _row: i + 2, ...Object.fromEntries(headers[tab].map((h, c) => [h, row[c] ?? ''])) }));
}
const colName = i => (i >= 26 ? colName(Math.floor(i / 26) - 1) : '') + String.fromCharCode(65 + (i % 26));
async function updateRow(tab, row, obj) {
  const data = Object.entries(obj).filter(([k]) => headers[tab].includes(k))
    .map(([k, v]) => ({ range: `${tab}!${colName(headers[tab].indexOf(k))}${row}`, values: [[String(v ?? '')]] }));
  if (data.length) await sheetCall(':batchUpdate', 'POST', { valueInputOption: 'RAW', data });
}
async function appendRow(tab, obj) {
  const r = await sheetCall(`/${tab}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, 'POST',
    { values: [headers[tab].map(h => String(obj[h] ?? ''))] });
  return Number(r.updates.updatedRange.match(/![A-Z]+(\d+)/)[1]);
}

// ---------- YouTube
const ytCache = new Map();
async function ytToken(a) {
  const c = ytCache.get(a.account_key);
  if (c && Date.now() < c.exp) return c.value;
  const r = await http('https://oauth2.googleapis.com/token', { method: 'POST', retries: 2,
    body: new URLSearchParams({ client_id: a.yt_client_id, client_secret: a.yt_client_secret, refresh_token: a.yt_refresh_token, grant_type: 'refresh_token' }) });
  if (r.status !== 200 || !r.body.access_token) {
    const code = r.body.error || 'HTTP ' + r.status;
    const err = new Error(code === 'invalid_grant' ? 'Refresh token expired/revoked - naya token banao' : 'Token check failed: ' + code);
    err.result = code === 'invalid_grant' ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID';
    throw err;
  }
  const scopes = String(r.body.scope || '').split(/\s+/).filter(Boolean);
  if (scopes.length && !scopes.some(s => /\/auth\/youtube(\.force-ssl)?$/.test(s))) {
    const err = new Error('Token mein https://www.googleapis.com/auth/youtube scope chahiye'); err.result = 'TOKEN_INVALID'; throw err;
  }
  mask(r.body.access_token);
  ytCache.set(a.account_key, { value: r.body.access_token, exp: Date.now() + 45 * 60000 });
  return r.body.access_token;
}
async function yt(a, label, method, query, body) {
  return ok(label, 'https://www.googleapis.com/youtube/v3/videos?' + new URLSearchParams(query), { method,
    headers: { Authorization: 'Bearer ' + await ytToken(a), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
}
const publish = (a, id) => yt(a, 'publish', 'PUT', { part: 'status' },
  { id, status: { privacyStatus: CFG.privacy, selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true } });
function inspect(v) {
  const st = v.status || {}, rr = v.contentDetails?.regionRestriction || {};
  const upload = String(st.uploadStatus || '').toLowerCase();
  const rej = String(st.rejectionReason || '').toLowerCase();
  const proc = String(v.processingDetails?.processingStatus || '').toLowerCase();
  if (upload === 'rejected' || rej) return { result: ['copyright', 'claim', 'trademark'].includes(rej) ? 'COPYRIGHT_BLOCKED' : 'REJECTED',
    msg: 'Rejected by YouTube: ' + (rej || 'unknown'), cc: 'REJECTED_' + up(rej || 'unknown') };
  if (upload === 'failed' || proc === 'failed' || proc === 'terminated') return { result: 'FAILED', msg: 'YouTube processing failed', cc: 'UNKNOWN' };
  if (rr.blocked?.length || (Array.isArray(rr.allowed) && !rr.allowed.length)) return { result: 'COPYRIGHT_BLOCKED', msg: 'Region blocked', cc: 'BLOCKED_REGION' };
  return { ready: upload === 'processed' || proc === 'succeeded', privacy: st.privacyStatus };
}
const PARTS = 'status,contentDetails,processingDetails';

// Channel ki latest uploads (private bhi, owner token se) - jin rows mein video ID khali reh gayi unke liye
async function recentUploads(a) {
  const H = { headers: { Authorization: 'Bearer ' + await ytToken(a) } };
  const ch = await ok('channel', 'https://www.googleapis.com/youtube/v3/channels?' + new URLSearchParams({ part: 'contentDetails', mine: 'true' }), H);
  const pl = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!pl) return [];
  const l = await ok('uploads', 'https://www.googleapis.com/youtube/v3/playlistItems?' + new URLSearchParams({ part: 'snippet', playlistId: pl, maxResults: '50' }), H);
  return (l.items || []).map(i => ({ id: i.snippet?.resourceId?.videoId, title: i.snippet?.title || '' })).filter(v => v.id);
}

// ---------- TikTok: latest, warna sab se viral, phir us se kam viral
async function fetchVideos(username) {
  const videos = []; let cursor = 0, err = ''; const started = Date.now();
  for (let p = 0; p < CFG.maxPages && Date.now() - started < 200000; p++) {
    let res = null;
    for (let i = 0; i < 3 && !res; i++) {
      try {
        const r = await http('https://api.tikwmapi.com/user/posts?' + new URLSearchParams({ unique_id: username, count: 35, cursor }),
          { headers: { 'x-tikwmapi-key': E.TIKWM_KEY, 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.tikwm.com/' } });
        if (r.status === 200 && Number(r.body.code) === 0) res = r.body;
        else { err = 'TikWM error: ' + short(r.body.msg || r.body); await sleep(2500); }
      } catch (e) { err = 'TikWM request failed: ' + e.message; await sleep(2500); }
    }
    if (!res) break;
    videos.push(...(res.data?.videos || []));
    if (!res.data?.hasMore || res.data.cursor == null) break;
    cursor = res.data.cursor;
    await sleep(1200);
  }
  if (!videos.length) throw new Error(err || 'Is profile se koi video nahi mili');
  return videos;
}
function pickVideo(list, username, history) {
  const fails = {}, done = new Set();
  for (const h of history) {
    const r = up(h.result), id = String(h.tiktok_video_id).trim();
    if (r === 'FAILED') fails[id] = (fails[id] || 0) + 1;
    else if (r !== 'QUOTA_WAIT') done.add(id);
  }
  const abs = u => !u ? '' : String(u).startsWith('http') ? u : 'https://www.tikwm.com' + (String(u).startsWith('/') ? '' : '/') + u;
  const seen = new Set(), vids = [];
  for (const v of list) {
    if (!v?.video_id || seen.has(String(v.video_id)) || v.images?.length) continue;
    seen.add(String(v.video_id));
    const dur = Number(v.duration || 0);
    if (dur && (dur < CFG.minDur || dur > CFG.maxDur)) continue;
    const links = (CFG.preferHd ? [v.hdplay, v.play, v.wmplay] : [v.play, v.hdplay, v.wmplay]).filter(Boolean).map(abs);
    if (!links.length) continue;
    const n = k => Number(v[k] || 0);
    vids.push({ key: 'tt_' + v.video_id, rawId: String(v.video_id), created: n('create_time'), links: [...new Set(links)],
      url: `https://www.tiktok.com/@${username}/video/${v.video_id}`, plays: n('play_count'),
      score: n('play_count') + n('digg_count') * 2 + n('comment_count') * 3 + n('share_count') * 5 + n('collect_count') * 2,
      topic: String(v.title || '').replace(/#[\p{L}\p{N}_]+/gu, '').replace(/@[\w.]+/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 200) });
  }
  const eligible = v => !done.has(v.key) && (fails[v.key] || 0) < CFG.maxFail;
  const newest = [...vids].sort((a, b) => b.created - a.created)[0];
  if (newest && eligible(newest)) return { ...newest, reason: 'LATEST' };
  const best = vids.filter(eligible).sort((a, b) => b.score - a.score)[0];
  return best ? { ...best, reason: 'VIRAL' } : null;
}

// ---------- Edit (editor.py: download + OCR blur + captions + pro edit, bilkul Facebook wali editing)
async function editVideo(a, video) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-'));
  for (const l of video.links) mask(l);
  await fs.writeFile(path.join(dir, 'job.json'), JSON.stringify({ media_urls: video.links, brand: a.channel_name || '', hook: video.topic }));
  const p = spawnSync(E.PYTHON || 'python', [path.resolve('editor.py'), 'job.json'], {
    cwd: dir, stdio: 'inherit', timeout: CFG.editTimeoutMin * 60000, killSignal: 'SIGKILL',
    env: { ...E, MAX_SEC: String(CFG.maxDur) } });
  let res = {};
  try { res = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8')); } catch { /* result nahi bani */ }
  if (p.error?.code === 'ETIMEDOUT') res = { ok: false, stage: 'timeout', error: `Edit ${CFG.editTimeoutMin} min mein poora nahi hua` };
  else if (!res.ok && !res.error) res = { ok: false, stage: res.stage || 'start', error: p.error ? p.error.message : 'editor.py chala nahi (python/requirements check karein)' };
  return { dir, file: path.join(dir, 'edited.mp4'), res };
}

// ---------- Gemini metadata
const prompt = (channel, topic, transcript) => `You are a top YouTube Shorts SEO strategist and viral copywriter.
Write metadata for ONE YouTube Short.

CHANNEL NAME: ${channel}
VIDEO TOPIC (from the original caption): ${topic}
SPOKEN WORDS in English (from the video itself): ${String(transcript || '').slice(0, 700)}

CORE RULES
- CHANNEL NAME = context only: niche, audience, tone, search terms.
- VIDEO TOPIC and SPOKEN WORDS = the facts of THIS video. Every specific claim (event, action, person, animal, result, emotion, location) MUST be supported by them. Never invent anything. Accuracy beats clickbait.
- Generic filler like "watch till end", "wait for it", "must watch", "viral video", "OMG", "LOL" is NOT a fact. If both are only filler or empty, write BROAD niche-relevant metadata based on CHANNEL NAME without inventing any event.
- Banned unless the topic explicitly supports it: "You won't believe", "This will shock you", "Nobody expected this", "Watch what happens next".
- English by default. If the topic is clearly in another language you may keep that language when natural.

TITLE: max 90 characters INCLUDING hashtags. Highest-search keyword first, natural human language, do not copy the topic word-for-word. Exactly 1 relevant emoji, then exactly 2 relevant hashtags at the end (one may be #Shorts).

DESCRIPTION: (1) strong hook with the main keyword, (2) short paragraph on what the video shows, only from the facts and niche, (3) short paragraph on why people love this kind of content, (4) "Why watch" section with 3 short lines starting with •, (5) one line "Keywords:" with 8-12 search phrases, (6) call to like, comment and subscribe, (7) LAST line 10-13 unique hashtags including #Shorts, #YouTubeShorts, #Viral. No links, no < or >, max 2500 characters.

TAGS: 12 to 15 search phrases without #.
CATEGORY ID: one of "1","2","10","15","17","20","22","23","24","25","26","27","28". If unsure "24".

Return ONLY JSON: {"title":"...","description":"...","tags":["..."],"category_id":"24"}`;
async function metadata(channel, topic, transcript) {
  let r = {};
  try {
    const b = await ok('gemini', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent', {
      method: 'POST', retries: 4, timeout: 60000, headers: { 'x-goog-api-key': E.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt(channel, topic, transcript) }] }] }) });
    r = JSON.parse(b.candidates[0].content.parts[0].text.match(/\{[\s\S]*\}/)[0]) || {};
  } catch (e) { log('Gemini fail, simple title use hoga'); }
  const tagRe = /#[\p{L}\p{N}_]+/gu;
  const clean = s => String(s || '').replace(/[<>]/g, '').trim();
  const uniq = arr => [...new Map(arr.map(t => [t.toLowerCase(), t])).values()];
  let title = clean(r.title) || (topic || (channel ? channel + ' Moments' : 'Must Watch')) + ' #Shorts';
  while (title.length > 100) {
    const p = title.split(' ');
    title = p.length > 1 && p.at(-1).startsWith('#') ? p.slice(0, -1).join(' ').trim() : title.slice(0, 100).trim();
  }
  const raw = clean(r.description) || `${topic}\n\nWatch more ${channel || 'viral'} videos. Like, comment and subscribe.`;
  let body = raw.replace(tagRe, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 2500);
  const hash = uniq(['#Shorts', ...(raw.match(tagRe) || []), ...(title.match(tagRe) || []), '#YouTubeShorts', '#Viral']).slice(0, 15).join(' ');
  while (body && Buffer.byteLength(body + '\n\n' + hash) > 4900) body = body.slice(0, -200);
  const tags = []; let total = 0;
  for (const t of uniq(['shorts', ...(Array.isArray(r.tags) ? r.tags : []).map(t => clean(t).replace(/^#/, '').replace(/,/g, ' ')).filter(Boolean)])) {
    total += t.length + (t.includes(' ') ? 2 : 0) + 1; if (total > 450) break; tags.push(t);
  }
  const cat = ['1','2','10','15','17','20','22','23','24','25','26','27','28'].includes(String(r.category_id)) ? String(r.category_id) : '24';
  return { title, description: body + '\n\n' + hash, tags, categoryId: cat };
}

// ---------- Upload: edited file seedha YouTube par (resumable). Session ki wajah se duplicate nahi banta.
async function upload(a, file, meta) {
  const access = await ytToken(a);
  const buf = await fs.readFile(file);
  const size = buf.length;
  const metaBody = {
    snippet: { title: meta.title, description: meta.description, tags: meta.tags, categoryId: meta.categoryId, defaultLanguage: 'en' },
    status: { privacyStatus: directFor(a) ? CFG.privacy : 'private', selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true } };

  // 1) Upload session shuru karo (is par abhi koi video nahi banti, dobara try safe hai)
  let loc = '', startErr = '';
  for (let i = 0; i < 3 && !loc; i++) {
    try {
      const r = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?' + new URLSearchParams({ uploadType: 'resumable', part: 'snippet,status' }), {
        method: 'POST', signal: AbortSignal.timeout(60000),
        headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(size) },
        body: JSON.stringify(metaBody) });
      if (r.status === 200 && r.headers.get('location')) { loc = r.headers.get('location'); mask(loc); break; }
      const t = await r.text();
      startErr = `Upload start HTTP ${r.status}: ${short(t)}`;
      if (QUOTA.test(startErr)) return { result: 'QUOTA_WAIT', msg: startErr };
      if (r.status >= 400 && r.status < 500 && r.status !== 429) return { result: 'FAILED', msg: startErr };
    } catch (e) { startErr = 'Upload start failed: ' + e.message; }
    await sleep(3000 * (i + 1));
  }
  if (!loc) return { result: 'FAILED', msg: startErr || 'Upload session nahi bana' };

  // 2) Poori file bhejo; beech mein toote to session se poocho kahan tak pahunchi aur wahin se jari rakho
  const parse = t => { try { return JSON.parse(t); } catch { return t; } };
  const ask = async () => {
    const r = await fetch(loc, { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(60000),
      headers: { 'Content-Range': `bytes */${size}` } });
    const t = await r.text();
    if (r.status === 200 || r.status === 201) return { id: parse(t)?.id };
    if (r.status === 308) { const m = String(r.headers.get('range') || '').match(/bytes=0-(\d+)/); return { offset: m ? Number(m[1]) + 1 : 0 }; }
    throw new Error(`HTTP ${r.status}: ${short(t)}`);
  };
  let offset = 0, lastErr = '';
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(loc, { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(900000),
        headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${offset}-${size - 1}/${size}` }, body: buf.subarray(offset) });
      const b = parse(await r.text());
      if ((r.status === 200 || r.status === 201) && b?.id) return { id: b.id };
      lastErr = `Upload HTTP ${r.status}: ${short(b)}`;
      if (QUOTA.test(lastErr)) return { result: 'QUOTA_WAIT', msg: lastErr };
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) return { result: 'FAILED', msg: lastErr };
    } catch (e) { lastErr = 'Upload request failed: ' + e.message; }
    await sleep(4000 * (i + 1));
    try {
      const s = await ask();
      if (s.id) return { id: s.id };
      offset = s.offset ?? 0;
    } catch (e) { lastErr = 'Upload status check failed: ' + e.message; }
  }
  return { result: 'UPLOADED_PRIVATE_UNVERIFIED', msg: 'YouTube Studio check karein. ' + lastErr };
}

// ---------- Main
step = 'accounts sheet read';
const accounts = (await readTab('YT_Accounts', ['account_key', 'tiktok_url', 'yt_client_id', 'yt_client_secret', 'yt_refresh_token']))
  .map(r => {
    const a = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === '_row' ? v : String(v).trim()]));
    a.username = a.tiktok_url.match(/@([A-Za-z0-9._]+)/)?.[1] || (/^[A-Za-z0-9._]+$/.test(a.tiktok_url) ? a.tiktok_url : '');
    return a;
  })
  .filter(a => a.account_key && a.username && a.yt_client_id && a.yt_client_secret && a.yt_refresh_token &&
    !['PAUSED', 'STOP', 'STOPPED', 'OFF', 'DISABLED', 'INACTIVE'].includes(up(a.status)));
for (const a of accounts) { mask(a.yt_client_secret); mask(a.yt_refresh_token); }
// History na parhi jaye to yahin ruk jayega (duplicate se bachao)
step = 'history sheet read';
const history = await readTab('YT_History', ['account_key', 'tiktok_video_id', 'youtube_video_id', 'result']);
log(`Accounts: ${accounts.length}${CFG.dryRun ? ' (DRY RUN - kuch upload nahi hoga)' : ''}`);
const mine = a => history.filter(h => String(h.account_key).trim() === a.account_key);
const last = new Map();
const tag = a => 'Account #' + (accounts.indexOf(a) + 1);
step = 'processing';
const setLast = (a, result, msg, video = '') => {
  last.set(a, { last_run: new Date().toISOString(), last_result: result, last_message: short(msg), last_tiktok_video_id: video });
  log(`${tag(a)}: ${result}`);
  if (['FAILED', 'TOKEN_EXPIRED', 'TOKEN_INVALID', 'ERROR'].includes(result)) problems++;
};

// 1) Pehle se private reh gayi videos publish karo
async function recover() {
step = 'recovery';
for (const a of CFG.dryRun ? [] : accounts) {
  if (outOfQuota(a) || directFor(a)) continue;
  let rows = mine(a).filter(h => up(h.result) === 'UPLOADED_PRIVATE_UNVERIFIED').slice(-50); // sab se nayi 50
  if (!rows.length) continue;
  try {
    // ID khali ho to title se channel par dhoondo
    if (rows.some(h => !h.youtube_video_id)) {
      const known = new Set(mine(a).map(h => String(h.youtube_video_id).trim()).filter(Boolean));
      const recent = (await recentUploads(a)).filter(v => !known.has(v.id));
      const norm = s => String(s).toLowerCase().replace(/\s+/g, ' ').trim();
      for (const h of rows.filter(h => !h.youtube_video_id)) {
        const m = recent.find(v => norm(v.title) === norm(h.title));
        if (!m) {
          // bahut purani row jo channel par nahi mili: dobara dobara na dekhne ke liye band kar do
          const age = Date.now() - new Date(h.posted_at).getTime();
          if (age > CFG.staleDays * 86400000) {
            await updateRow('YT_History', h._row, { result: 'NOT_FOUND', result_message: 'Channel par video nahi mili (title match nahi hua)', copyright_check_status: 'UNKNOWN' });
          }
          continue;
        }
        h.youtube_video_id = m.id;
        recent.splice(recent.indexOf(m), 1);
        await updateRow('YT_History', h._row, { youtube_video_id: m.id });
      }
    }
    rows = rows.filter(h => h.youtube_video_id);
    if (!rows.length) continue;
    const res = await yt(a, 'status', 'GET', { part: PARTS, id: rows.map(h => String(h.youtube_video_id).trim()).join(',') });
    let count = 0;
    for (const h of rows) {
      try {
        const v = res.items?.find(x => x.id === String(h.youtube_video_id).trim());
        const s = v ? inspect(v) : { result: 'REJECTED', msg: 'Video channel par nahi mili', cc: 'UNKNOWN' };
        let out = s.result ? s : null;
        if (!out && s.privacy === CFG.privacy) out = { result: 'PUBLISHED', msg: 'Already ' + CFG.privacy, cc: 'CLEAR' };
        else if (!out && s.ready && count < CFG.recoverMax) {
          await publish(a, v.id); count++;
          out = { result: 'PUBLISHED', msg: 'Recovered and published', cc: 'CLEAR' };
        }
        if (out) { await updateRow('YT_History', h._row, { result: out.result, result_message: out.msg, copyright_check_status: out.cc }); h.result = out.result; }
      } catch (e) {
        // result wahi rehne do (agle run mein dobara try), wajah sheet mein likh do
        await updateRow('YT_History', h._row, { result_message: short('Recovery fail: ' + e.message) }).catch(() => {});
        if (QUOTA.test(e.message)) { noQuery.add(a.yt_client_id); break; }
      }
    }
  } catch (e) { if (QUOTA.test(e.message)) noQuery.add(a.yt_client_id); log(`${tag(a)}: recovery agle run mein (${why(e)})`); }
}
}
await recover();

// 2) Har account ke liye video chuno, edit karo aur upload karo
step = 'processing';
const pending = [];
const dropPending = p => { const i = pending.indexOf(p); if (i >= 0) pending.splice(i, 1); };
// Ek upload ko dekho: reject ho to delete, tayyar ho to public, warna baad mein dobara
async function checkPending(p, final, v) {
  if (!v) return;
  const age = Date.now() - p.t0;
  let out = inspect(v);
  if (out.result) {
    try { await yt(p.a, 'delete', 'DELETE', { id: p.id }); } catch (e) { log(`${tag(p.a)}: delete fail`); }
  } else if (out.privacy === CFG.privacy) {
    out = { result: 'PUBLISHED', msg: 'Already ' + CFG.privacy, cc: 'CLEAR' };
  } else if (age >= CFG.minAgeSec * 1000 && (out.ready || (final && CFG.forcePublish))) {
    await publish(p.a, p.id);
    out = out.ready ? { result: 'PUBLISHED', msg: 'Published (' + CFG.privacy + ')', cc: 'CLEAR' }
      : { result: 'PUBLISHED', msg: 'Published (processing baqi thi)', cc: 'PENDING' };
  } else return;
  dropPending(p);
  await updateRow('YT_History', p.row, { result: out.result, result_message: out.msg, copyright_check_status: out.cc });
  setLast(p.a, out.result, out.msg, p.key);
}
// Har account ki saari pending videos ek hi call (1 unit) mein check hoti hain
async function sweep(final = false) {
  const groups = new Map();
  for (const p of [...pending]) {
    if (outOfQuota(p.a) || directFor(p.a)) { dropPending(p); continue; }   // quota khatam: agle run ki recovery public karegi
    if (!groups.has(p.a)) groups.set(p.a, []);
    groups.get(p.a).push(p);
  }
  for (const [a, list] of groups) {
    let items = [];
    try { items = (await yt(a, 'status', 'GET', { part: PARTS, id: list.map(p => p.id).join(',') })).items || []; }
    catch (e) {
      log(`${tag(a)}: check fail, dobara try (${why(e)})`);
      if (QUOTA.test(e.message)) {
        noQuery.add(a.yt_client_id);
        for (const p of list) {
          dropPending(p);
          await updateRow('YT_History', p.row, { result_message: 'YouTube query quota khatam/0 hai: video private hai (Studio se public karen ya quota barhne par khud ho jayegi). Agli videos seedha public upload hongi' }).catch(() => {});
        }
      }
      continue;
    }
    for (const p of list) {
      try { await checkPending(p, final, items.find(x => x.id === p.id)); }
      catch (e) {
        log(`${tag(a)}: publish fail, dobara try (${why(e)})`);
        await updateRow('YT_History', p.row, { result_message: short('Publish/check fail: ' + e.message) }).catch(() => {});
        if (QUOTA.test(e.message)) { noQuery.add(a.yt_client_id); dropPending(p); }
      }
    }
  }
}
for (const a of accounts) {
  let dir = '';
  try {
    if (outOfQuota(a)) { setLast(a, 'QUOTA_WAIT', 'Is Google project ka YouTube quota khatam, agle run mein'); continue; }
    await ytToken(a);
    const video = pickVideo(await fetchVideos(a.username), a.username, mine(a));
    if (!video) { setLast(a, 'SKIPPED', 'Koi nayi video nahi'); continue; }
    if (CFG.dryRun) { setLast(a, 'DRY_RUN', `${video.reason} ${video.url}`); continue; }

    step = 'edit';
    const ed = await editVideo(a, video);
    dir = ed.dir;
    step = 'processing';
    if (!ed.res.ok) {
      // FAILED row likhi jati hai taake maxFail ginti chale aur bot isi video par atka na rahe
      const m = `Edit failed at ${ed.res.stage || '?'}: ${ed.res.error || 'unknown'}`;
      await appendRow('YT_History', { posted_at: new Date().toISOString(), account_key: a.account_key, channel_name: a.channel_name,
        tiktok_video_id: video.key, tiktok_video_url: video.url, result: 'FAILED', result_message: short(m),
        selection_reason: video.reason, play_count: video.plays });
      setLast(a, 'FAILED', m, video.key);
      continue;
    }

    const meta = await metadata(a.channel_name || '', video.topic, ed.res.transcript);
    // Upload se PEHLE row likhi jati hai: run beech mein ruk bhi jaye to dobara upload nahi hogi
    const row = await appendRow('YT_History', { posted_at: new Date().toISOString(), account_key: a.account_key, channel_name: a.channel_name,
      tiktok_video_id: video.key, tiktok_video_url: video.url, result: 'UPLOADING', result_message: 'Agar ye yahin atki ho to YouTube Studio check karein',
      selection_reason: video.reason, play_count: video.plays, title: meta.title });
    const direct = directFor(a);
    const u = await upload(a, ed.file, meta);
    if (u.result === 'QUOTA_WAIT') quotaOut.add(a.yt_client_id);
    const result = u.id ? (direct ? 'PUBLISHED' : 'UPLOADED_PRIVATE_UNVERIFIED') : u.result;
    const msg = u.id ? (direct ? `Uploaded directly as ${CFG.privacy} (${ed.res.edit_mode || 'edited'}), copyright check nahi hua`
      : `Uploaded (${ed.res.edit_mode || 'edited'}), check ho rahi hai`) : u.msg;
    await updateRow('YT_History', row, { result, result_message: short(msg), youtube_video_id: u.id || '', copyright_check_status: u.id ? (direct ? 'UNCHECKED' : 'PENDING') : '' });
    setLast(a, result, msg, video.key);
    if (u.id && !direct) pending.push({ a, id: u.id, row, key: video.key, t0: Date.now() });
    await sweep();   // pehle ki uploads jo tayyar ho chuki hon unhein abhi public kar do
  } catch (e) { setLast(a, e.result || 'ERROR', e.message); }
  finally { if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

// 3) Baqi uploads: sab public hone tak (ya MAX_WAIT_MIN poore hone tak) har POLL_SEC par check
step = 'polling';
const deadline = Date.now() + CFG.maxWaitMin * 60000;
while (pending.length && Date.now() < deadline) {
  await sleep(CFG.pollSec * 1000);
  await sweep();
  log(`Polling: ${pending.length} video baqi`);
}
if (pending.length) { step = 'final check'; await sweep(true); }
if (pending.length) log(`${pending.length} video abhi private hain, agle run ki recovery unhein public karegi`);
// Purani private reh gayi videos bhi isi run mein public karo
await recover();

// 4) Accounts sheet update
step = 'accounts update';
for (const [a, data] of last) {
  try { await updateRow('YT_Accounts', a._row, data); } catch (e) { log(`${tag(a)}: account row update fail`); problems++; }
}
if (problems) process.exitCode = 1;
