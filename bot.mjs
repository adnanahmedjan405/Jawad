// TikTok -> YouTube bot (GitHub Actions). Node 24, koi npm package nahi.
import crypto from 'node:crypto';

const E = process.env;
const num = (k, d) => (E[k] === undefined || E[k] === '' ? d : Number(E[k]));
const CFG = {
  maxPages: num('MAX_PAGES', 40), minDur: num('MIN_DURATION_SEC', 3), maxDur: num('MAX_DURATION_SEC', 180),
  maxFail: num('MAX_FAIL_RETRIES', 2), maxPolls: num('MAX_POLLS', 12), minPolls: num('MIN_POLLS_BEFORE_PUBLISH', 3),
  pollSec: num('POLL_SEC', 60), recoverMax: num('RECOVER_MAX_PER_RUN', 5), privacy: E.PUBLISH_PRIVACY || 'public',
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
for (const k of ['GOOGLE_SERVICE_ACCOUNT_JSON', 'SHEET_ID', 'TIKWM_KEY', 'WORKER_URL', 'WORKER_KEY', 'GEMINI_API_KEY'])
  if (!E[k]) throw safeError('Secret missing: ' + k);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const mask = v => { if (v && E.GITHUB_ACTIONS) console.log('::add-mask::' + v); };
const log = (...a) => console.log(...a);
const up = v => String(v || '').trim().toUpperCase();
const short = v => (typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ').slice(0, 300);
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

// ---------- Gemini metadata
const prompt = (channel, topic) => `You are a top YouTube Shorts SEO strategist and viral copywriter.
Write metadata for ONE YouTube Short.

CHANNEL NAME: ${channel}
VIDEO TOPIC (from the original caption): ${topic}

CORE RULES
- CHANNEL NAME = context only: niche, audience, tone, search terms.
- VIDEO TOPIC = the facts of THIS video. Every specific claim (event, action, person, animal, result, emotion, location) MUST be supported by VIDEO TOPIC. Never invent anything. Accuracy beats clickbait.
- Generic filler like "watch till end", "wait for it", "must watch", "viral video", "OMG", "LOL" is NOT a fact. If the topic is only filler, write BROAD niche-relevant metadata based on CHANNEL NAME without inventing any event.
- Banned unless the topic explicitly supports it: "You won't believe", "This will shock you", "Nobody expected this", "Watch what happens next".
- English by default. If the topic is clearly in another language you may keep that language when natural.

TITLE: max 90 characters INCLUDING hashtags. Highest-search keyword first, natural human language, do not copy the topic word-for-word. Exactly 1 relevant emoji, then exactly 2 relevant hashtags at the end (one may be #Shorts).

DESCRIPTION: (1) strong hook with the main keyword, (2) short paragraph on what the video shows, only from the topic and niche, (3) short paragraph on why people love this kind of content, (4) "Why watch" section with 3 short lines starting with •, (5) one line "Keywords:" with 8-12 search phrases, (6) call to like, comment and subscribe, (7) LAST line 10-13 unique hashtags including #Shorts, #YouTubeShorts, #Viral. No links, no < or >, max 2500 characters.

TAGS: 12 to 15 search phrases without #.
CATEGORY ID: one of "1","2","10","15","17","20","22","23","24","25","26","27","28". If unsure "24".

Return ONLY JSON: {"title":"...","description":"...","tags":["..."],"category_id":"24"}`;
async function metadata(channel, topic) {
  let r = {};
  try {
    const b = await ok('gemini', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent', {
      method: 'POST', retries: 4, timeout: 60000, headers: { 'x-goog-api-key': E.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt(channel, topic) }] }] }) });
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

// ---------- Upload (sirf 1 attempt, taake duplicate na bane)
async function upload(a, video, meta) {
  const access = await ytToken(a);
  let r;
  try {
    r = await http(E.WORKER_URL.replace(/\/+$/, '') + '/', { method: 'POST', timeout: 250000,
      headers: { 'x-key': E.WORKER_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: access, id: video.rawId, urls: video.links, metadata: {
        snippet: { title: meta.title, description: meta.description, tags: meta.tags, categoryId: meta.categoryId, defaultLanguage: 'en' },
        status: { privacyStatus: 'private', selfDeclaredMadeForKids: false, embeddable: true, publicStatsViewable: true } } }) });
  } catch (e) {
    return { result: 'UPLOADED_PRIVATE_UNVERIFIED', msg: 'YouTube Studio check karein. Worker se jawab nahi aaya: ' + e.message };
  }
  if (r.status < 400 && r.body?.id) return { id: r.body.id };
  const msg = `Upload HTTP ${r.status}: ${short(r.body)}`;
  if (QUOTA.test(msg)) return { result: 'QUOTA_WAIT', msg };
  if (r.status >= 400 && r.status < 500) return { result: 'FAILED', msg };
  return { result: 'UPLOADED_PRIVATE_UNVERIFIED', msg: 'YouTube Studio check karein. ' + msg };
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
for (const a of CFG.dryRun ? [] : accounts) {
  const rows = mine(a).filter(h => up(h.result) === 'UPLOADED_PRIVATE_UNVERIFIED' && h.youtube_video_id).slice(0, 50);
  if (!rows.length) continue;
  try {
    const res = await yt(a, 'status', 'GET', { part: PARTS, id: rows.map(h => h.youtube_video_id).join(',') });
    let count = 0;
    for (const h of rows) {
      const v = res.items?.find(x => x.id === h.youtube_video_id);
      const s = v ? inspect(v) : { result: 'REJECTED', msg: 'Video channel par nahi mili', cc: 'UNKNOWN' };
      let out = s.result ? s : null;
      if (!out && s.privacy === CFG.privacy) out = { result: 'PUBLISHED', msg: 'Already ' + CFG.privacy, cc: 'CLEAR' };
      else if (!out && s.ready && count < CFG.recoverMax) {
        await publish(a, v.id); count++;
        out = { result: 'PUBLISHED', msg: 'Recovered and published', cc: 'CLEAR' };
      }
      if (out) await updateRow('YT_History', h._row, { result: out.result, result_message: out.msg, copyright_check_status: out.cc });
    }
  } catch (e) { log(`${tag(a)}: recovery agle run mein`); }
}

// 2) Har account ke liye video chuno aur upload karo
const pending = [];
for (const a of accounts) {
  try {
    await ytToken(a);
    const video = pickVideo(await fetchVideos(a.username), a.username, mine(a));
    if (!video) { setLast(a, 'SKIPPED', 'Koi nayi video nahi'); continue; }
    if (CFG.dryRun) { setLast(a, 'DRY_RUN', `${video.reason} ${video.url}`); continue; }
    const meta = await metadata(a.channel_name, video.topic);
    // Upload se PEHLE row likhi jati hai: run beech mein ruk bhi jaye to dobara upload nahi hogi
    const row = await appendRow('YT_History', { posted_at: new Date().toISOString(), account_key: a.account_key, channel_name: a.channel_name,
      tiktok_video_id: video.key, tiktok_video_url: video.url, result: 'UPLOADING', result_message: 'Agar ye yahin atki ho to YouTube Studio check karein',
      selection_reason: video.reason, play_count: video.plays, title: meta.title });
    const u = await upload(a, video, meta);
    const result = u.id ? 'UPLOADED_PRIVATE_UNVERIFIED' : u.result;
    const msg = u.id ? 'Uploaded, check ho rahi hai' : u.msg;
    await updateRow('YT_History', row, { result, result_message: short(msg), youtube_video_id: u.id || '', copyright_check_status: u.id ? 'PENDING' : '' });
    setLast(a, result, msg, video.key);
    if (u.id) pending.push({ a, id: u.id, row, key: video.key });
  } catch (e) { setLast(a, e.result || 'ERROR', e.message); }
}

// 3) Sab uploads ek sath check karo (minutes bachte hain)
for (let n = 1; pending.length && n <= CFG.maxPolls; n++) {
  await sleep(CFG.pollSec * 1000);
  for (const p of [...pending]) {
    try {
      const v = (await yt(p.a, 'status', 'GET', { part: PARTS, id: p.id })).items?.[0];
      if (!v) continue;
      let out = inspect(v);
      if (out.result) {
        try { await yt(p.a, 'delete', 'DELETE', { id: p.id }); } catch (e) { log(`${tag(p.a)}: delete fail`); }
      } else if (out.ready && n >= CFG.minPolls) {
        await publish(p.a, p.id);
        out = { result: 'PUBLISHED', msg: 'Published (' + CFG.privacy + ')', cc: 'CLEAR' };
      } else continue;
      pending.splice(pending.indexOf(p), 1);
      await updateRow('YT_History', p.row, { result: out.result, result_message: out.msg, copyright_check_status: out.cc });
      setLast(p.a, out.result, out.msg, p.key);
    } catch (e) {
      log(`${tag(p.a)}: check fail, dobara try`);
      if (QUOTA.test(e.message)) pending.splice(pending.indexOf(p), 1); // agle run mein publish hogi
    }
  }
}

// 4) Accounts sheet update
for (const [a, data] of last) {
  try { await updateRow('YT_Accounts', a._row, data); } catch (e) { log(`${tag(a)}: account row update fail`); problems++; }
}
if (problems) process.exitCode = 1;
