// ReviveTV: web app (for phone/PC) that sends videos from YouTube, Twitch, Pluto TV,
// RaiPlay, La7 and your local library to a DLNA TV (the TV acts as the "renderer").
//
//   App:        http://<PC address>:8765/
//
// Video is converted on the fly with ffmpeg to MPEG-2 + AC3 (MPEG-PS), the
// format the TV accepts, and served to the TV by this same server.

'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

// ---------------------------------------------------------------- configuration
// App/config.json (created by Install.ps1; example in App/config.example.json). Every entry is
// optional: without the file the values below are used and the TV is found on the network automatically.
const ROOT = path.join(__dirname, '..');
let CONF = {}, CONF_ERR = null;
try { CONF = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8').replace(/^﻿/, '')); }   // Notepad/PowerShell may add a BOM
catch (e) { if (e.code !== 'ENOENT') CONF_ERR = e.message; }
const inRoot = p => path.isAbsolute(p) ? p : path.join(ROOT, p);
const PORT = +CONF.httpPort || 8765;          // HTTP: TV and app
const HTTPS_PORT = +CONF.httpsPort || 8766;   // HTTPS: app installable on the phone
const CERTS = path.join(__dirname, 'certs');
const YT_DIR = path.join(ROOT, 'YouTube');
const TOOLS = path.join(ROOT, 'tools');
// programs: path given in the configuration, otherwise the project's tools/, otherwise the system PATH
function findExe(name, configured, extraDirs = []) {
  if (configured && configured !== 'auto') return inRoot(configured);
  const dirs = [...extraDirs, TOOLS, ...String(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  for (const d of dirs) { const f = path.join(d, name); if (fs.existsSync(f)) return f; }
  return name;
}
const YTDLP = findExe('yt-dlp.exe', CONF.ytdlp, [path.join(YT_DIR, 'bin')]);
const FFMPEG = findExe('ffmpeg.exe', CONF.ffmpeg, [path.join(TOOLS, 'ffmpeg', 'bin')]);
const FFPROBE = findExe('ffprobe.exe', CONF.ffprobe, [path.dirname(FFMPEG), path.join(TOOLS, 'ffmpeg', 'bin')]);
const COOKIES = path.join(YT_DIR, 'cookies.txt');   // old location (now: App/profiles/<id>/yt-cookies.txt)
const CHANNELS_FILE = path.join(YT_DIR, 'channels.txt');
const MEDIA = inRoot(CONF.mediaDir || 'Media');
const LIBRARIES = Array.isArray(CONF.libraries) && CONF.libraries.length ? CONF.libraries : ['Movies', 'TV Shows'];
const PUBLIC = path.join(__dirname, 'public');
const CACHE = path.join(__dirname, 'cache');
const LOG = path.join(__dirname, 'app.log');
// language used for dates and language names (e.g. "en-GB", "it-IT") and for Twitch's "Live now"
const LOCALE = CONF.locale || 'en-GB';
const TWITCH_LANGS = Array.isArray(CONF.twitchLanguages) ? CONF.twitchLanguages : ['EN'];
// TV: address of its DLNA description (e.g. http://192.168.1.20:52323/dmr.xml) or "auto"
let TV_DESC = process.env.TV_DESC || (CONF.tv && CONF.tv !== 'auto' ? CONF.tv : null);
const TV_FOUND = path.join(CACHE, 'tv-found.json');              // TV found on the network last time
if (!TV_DESC) { try { TV_DESC = JSON.parse(fs.readFileSync(TV_FOUND, 'utf8')).desc || null; } catch { } }
const YT_FORMAT = 'bv*[vcodec^=avc1][height<=1080][fps<=30]+ba[ext=m4a]/bv*[vcodec^=avc1][height<=720]+ba[ext=m4a]/b[height<=720]/b';
const VIDEO_EXT = new Set(['.mkv', '.mp4', '.avi', '.m4v', '.mov', '.ts', '.m2ts', '.mpg', '.mpeg', '.wmv', '.webm', '.flv']);
// OP=10: time-based seeking (the TV may ask TimeSeekRange.dlna.org: npt=...)
const DLNA_FEATURES = 'DLNA.ORG_PN=MPEG_PS_PAL;DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000';

fs.mkdirSync(CACHE, { recursive: true });

function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  try {
    if (fs.existsSync(LOG) && fs.statSync(LOG).size > 5 * 1024 * 1024) fs.renameSync(LOG, LOG + '.old');
    fs.appendFileSync(LOG, line);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- utils
const memo = new Map();
async function cached(key, ttlMs, fn) {
  const hit = memo.get(key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.v;
  if (hit && hit.p) return hit.p;
  const p = fn().then(v => { memo.set(key, { t: Date.now(), v }); return v; })
    .catch(e => { memo.delete(key); throw e; });
  memo.set(key, { t: 0, v: hit?.v, p });
  return p;
}

function run(cmd, args, timeout = 90000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      env: { ...process.env, PYTHONUTF8: '1' }, maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || '').slice(-800); return reject(err); }
      resolve(stdout);
    });
  });
}

const xmlEsc = s => String(s ?? '').replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]))
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

function lanIpFor(targetHost) {
  const nets = Object.values(os.networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal);
  const prefix = String(targetHost).split('.').slice(0, 3).join('.');
  return (nets.find(n => n.address.startsWith(prefix + '.')) || nets[0] || { address: '127.0.0.1' }).address;
}

function hms(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
const parseHms = t => { const p = String(t || '0').split(':').map(Number); return p.reduce((a, b) => a * 60 + (b || 0), 0); };

// ---------------------------------------------------------------- YouTube
function ytArgs(extra, { cookies = false } = {}) {
  const a = ['--ignore-config', '--js-runtimes', 'node', '--no-warnings', '--encoding', 'utf-8'];
  if (cookies && fs.existsSync(P().acc.YT_COOKIES)) a.push('--cookies', P().acc.YT_COOKIES);   // the profile's account
  return a.concat(extra);
}

function mapEntry(e, fallbackChannel) {
  const id = e.id;
  if (!/^[\w-]{11}$/.test(id || '')) return null;
  if (/\/shorts\//.test(e.url || '')) return null;
  if (e.live_status === 'is_live' || e.live_status === 'is_upcoming') return null;
  return {
    kind: 'yt', id, title: e.title || '', channel: e.channel || e.uploader || fallbackChannel || '',
    channelUrl: e.channel_url || (e.channel_id ? `https://www.youtube.com/channel/${e.channel_id}` : null),
    duration: e.duration || null, views: e.view_count || null,
    thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
  };
}

async function ytList(target, n, opts = {}) {
  const out = await run(YTDLP, ytArgs(['-J', '--flat-playlist', '--playlist-end', String(n), target], opts), 120000);
  const j = JSON.parse(out);
  const seen = new Set();
  const items = (j.entries || []).map(e => mapEntry(e, j.channel || j.uploader))
    .filter(v => v && !seen.has(v.id) && seen.add(v.id));
  const avatar = (j.thumbnails || []).filter(t => /avatar/.test(t.id || '')).pop();
  return { title: j.channel || j.title || '', avatar: avatar ? avatar.url : null, items };
}

const getHome = () => cached(pkey('home'), 10 * 60e3, async () => {
  if (!fs.existsSync(P().acc.YT_COOKIES)) return { title: 'Home', items: [] };      // profile without a YouTube account
  const r = await ytList(':ytrec', 60, { cookies: true });
  r.items = r.items.slice(0, 40);
  log(`home (${P().id}): ${r.items.length} recommended`);
  return r;
});

function readChannels() {
  if (!fs.existsSync(CHANNELS_FILE)) return [];
  return fs.readFileSync(CHANNELS_FILE, 'utf8').split(/\r?\n/).map(l => l.trim())
    .filter(l => l && !l.startsWith('#')).map(l => l.split('|')[0].trim())
    .filter(u => /^https?:\/\/(www\.|m\.)?youtube\.com\//.test(u));
}

function channelTarget(u) {
  const m = u.match(/^https?:\/\/(?:www\.|m\.)?youtube\.com\/((?:@[^/?#]+)|(?:channel\/[\w-]+)|(?:c\/[^/?#]+)|(?:user\/[^/?#]+))/);
  if (m) return `https://www.youtube.com/${m[1]}/videos`;
  if (/[?&]list=[\w-]+/.test(u)) return u;
  return null;
}

const getChannel = (u) => {
  const target = channelTarget(u);
  if (!target) throw Object.assign(new Error('invalid link'), { status: 400 });
  return cached('ch:' + target, 10 * 60e3, () => ytList(target, 30));
};

// Channels the account is subscribed to (from the cookies); if unavailable, channels.txt
const getChannels = () => cached(pkey('subs'), 6 * 3600e3, async () => {
  if (fs.existsSync(P().acc.YT_COOKIES)) {
    try {
      const out = await run(YTDLP, ytArgs(['-J', '--flat-playlist', 'https://www.youtube.com/feed/channels'], { cookies: true }), 120000);
      const j = JSON.parse(out);
      const subs = (j.entries || []).filter(e => e.channel_url || e.url).map(e => {
        const th = (e.thumbnails || []).slice(-1)[0];
        let avatar = th ? th.url : null;
        if (avatar && avatar.startsWith('//')) avatar = 'https:' + avatar;
        return { url: e.channel_url || e.url, title: e.channel || e.title || '', avatar, followers: e.channel_follower_count || null };
      });
      if (subs.length) { log(`subscriptions: ${subs.length} channels`); return subs; }
    } catch (e) { log('subscriptions error', e.message, e.stderr || ''); }
  }
  return getFileChannels();
});

const getFileChannels = () => cached('channels:' + readChannels().join('|'), 6 * 3600e3, async () => {
  const list = readChannels();
  const res = await Promise.all(list.map(async u => {
    try { const c = await getChannel(u); return { url: u, title: c.title, avatar: c.avatar, latest: c.items[0] || null }; }
    catch (e) { log('channel error', u, e.message); return { url: u, title: u.replace(/.*youtube\.com\//, ''), avatar: null, latest: null }; }
  }));
  return res;
});

const search = (q) => cached('s:' + q.toLowerCase(), 30 * 60e3, async () =>
  (await ytList('ytsearch30:' + q, 30)).items);

// A freshly obtained YouTube URL is refused (403) for 1-2 seconds:
// we "warm it up" by asking for the first byte until it answers.
async function warmUp(url, headers) {
  for (let i = 0; i < 12; i++) {
    try {
      const r = await fetch(url, { headers: { ...headers, Range: 'bytes=0-0' }, signal: AbortSignal.timeout(5000) });
      await r.arrayBuffer().catch(() => { });
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

// Direct URLs (video + audio) for streaming a YouTube video
const resolveYt = (id) => cached('res:' + id, 90 * 60e3, async () => {
  const t0 = Date.now();
  const out = await run(YTDLP, ytArgs(['-J', '--no-playlist', '-f', YT_FORMAT, `https://www.youtube.com/watch?v=${id}`]), 90000);
  const t1 = Date.now();
  const j = JSON.parse(out);
  const fmts = j.requested_formats && j.requested_formats.length ? j.requested_formats : [j];
  const inputs = fmts.map(f => ({ url: f.url, headers: f.http_headers || {} }));
  const ok = await Promise.all(inputs.map(i => warmUp(i.url, i.headers)));
  log('resolve', id, 'formats', fmts.map(f => f.format_id).join('+'), 'ready', ok.join(','), `(yt-dlp ${t1 - t0} ms, warm-up ${Date.now() - t1} ms)`);
  const chapters = (j.chapters || []).filter(c => c.start_time != null).map(c => ({ start: c.start_time, title: c.title || '' }));
  return { title: j.title, duration: j.duration || 0, fps: fmts[0].fps || j.fps || 30, inputs, chapters, subs: ytSubList(j) };
});

// RaiPlay and La7 (catalogues in rai-la7.js): videos are opened with yt-dlp from the official page
const it7 = require('./rai-la7')({ cached, log });
const WEB_KINDS = ['rai', 'raiv', 'la7v'];
const resolveWeb = (kind, ref) => cached('res:' + kind + ':' + ref, kind === 'rai' ? 5 * 60e3 : 60 * 60e3, async () => {
  const url = it7.pageUrl(kind, ref);
  if (!url) throw new Error('invalid address');
  const t0 = Date.now();
  let out;
  try { out = await run(YTDLP, ytArgs(['-J', '--no-playlist', '-f', 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b', url]), 90000); }
  catch (e) {
    if (/DRM/i.test(e.message)) throw new Error('protected content (DRM): it cannot be sent to the TV');
    if (/geo|country|paese/i.test(e.message)) throw new Error('content not available from this network');
    throw e;
  }
  const j = JSON.parse(out);
  const fmts = j.requested_formats && j.requested_formats.length ? j.requested_formats : [j];
  const inputs = fmts.map(f => ({ url: f.url, headers: f.http_headers || {} }));
  log('resolve', kind, ref, 'formats', fmts.map(f => f.format_id).join('+'), `(${Date.now() - t0} ms)`);
  return { title: j.title, duration: j.is_live ? 0 : j.duration || 0, live: !!j.is_live || kind === 'rai', fps: fmts[0].fps || j.fps || 25, inputs };
});

// SponsorBlock: segments to skip (sponsors, self-promotion, "subscribe" reminders), reported by the community.
// The query uses the first 4 characters of the id's hash (the service does not learn which video is watched).
const SB_CATS = { sponsor: 'Sponsor skipped', selfpromo: 'Self-promotion skipped', interaction: 'Reminder skipped' };
const sponsorSegments = (id) => P().settings.sponsorBlock === false ? Promise.resolve([]) : cached('sb:' + id, 30 * 60e3, async () => {
  try {
    const pre = crypto.createHash('sha256').update(id).digest('hex').slice(0, 4);
    const r = await fetch(`https://sponsor.ajay.app/api/skipSegments/${pre}?categories=${encodeURIComponent(JSON.stringify(Object.keys(SB_CATS)))}`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return [];
    const v = ((await r.json()) || []).find(x => x.videoID === id);
    const segs = ((v && v.segments) || []).filter(s => s.actionType === 'skip' && s.segment[1] - s.segment[0] >= 1)
      .map(s => ({ start: s.segment[0], end: s.segment[1], cat: s.category })).sort((a, b) => a.start - b.start);
    const out = [];                                  // overlapping or adjacent segments: merged
    for (const s of segs) { const l = out[out.length - 1]; if (l && s.start <= l.end + 1) l.end = Math.max(l.end, s.end); else out.push({ ...s }); }
    return out;
  } catch { return []; }
});

// Prefetching: when the app shows a list, the PC resolves in the background the addresses
// of the first videos (one at a time), so if the user picks one it starts almost immediately.
const prefetchQueue = [];
let prefetching = false;
function prefetch(items, n = 4) {
  for (const v of (items || []).slice(0, n)) {
    if (v && v.id && !memo.has('res:' + v.id) && !prefetchQueue.includes(v.id)) prefetchQueue.push(v.id);
  }
  while (prefetchQueue.length > 12) prefetchQueue.shift();       // only the most recent lists
  if (prefetching) return;
  prefetching = true;
  (async () => {
    while (prefetchQueue.length) {
      const id = prefetchQueue.shift();
      if (memo.has('res:' + id)) continue;
      await resolveYt(id).catch(() => { });
    }
    prefetching = false;
  })();
}

// ---------------------------------------------------------------- Twitch
// Lists from twitch.tv's public queries (same Client-ID as the site, also used by yt-dlp);
// playback through yt-dlp (HLS stream without DRM).
const TW_CID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
// Twitch names formats "720p60", "720p30", "480p"... Never "audio_only".
const TW_FORMAT = '720p30/720p60/720p/best[height<=720][vcodec!=none]/480p30/480p/best[vcodec!=none][height>0]';
const TW_REF = /^(live:[A-Za-z0-9_]{2,30}|vod:\d{1,15})$/;
const accounts = require('./accounts');

// ---------------------------------------------------------------- profiles
// Every phone picks its profile (X-Profile header on the app's requests). A profile has its own
// folder App/profiles/<id>/ (outside git): settings (hidden sources, subtitle language,
// SponsorBlock), "Continue watching", YouTube/Twitch accounts (Edge profile and cookies, see
// accounts.js) and an optional photo. The profile of the current request is read with P()
// (AsyncLocalStorage), so the functions that depend on the account (YouTube Home, subscriptions,
// followed channels...) stay the same. Videos sent to the TV remember who started them (item.pid).
const { AsyncLocalStorage } = require('async_hooks');
const PROFILES_DIR = path.join(__dirname, 'profiles');
const PROFILES_FILE = path.join(PROFILES_DIR, 'profiles.json');
const PROFILE_COLORS = ['#7c8cff', '#ff7c9c', '#4cc9a0', '#ffb547', '#5ab0ff', '#c77cff', '#ff8a5c', '#9aa0ad'];
const PERSONAL_KEYS = ['hidden', 'subLang', 'sponsorBlock'];
const als = new AsyncLocalStorage();
let profiles = [];                 // [{ id, name, color, photo? }]
const profState = new Map();       // id -> { id, dir, settings, history, acc, ... }
const saveProfiles = () => fs.writeFileSync(PROFILES_FILE, JSON.stringify(profiles, null, 2));

// first start with profiles: the existing data (accounts, history, preferences) becomes the "Main" profile
function migrateToProfiles(globalSettings, saveGlobal) {
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  try { profiles = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')); } catch { }
  if (profiles.length) return;
  profiles = [{ id: 'p1', name: 'Main', color: PROFILE_COLORS[0] }];
  const dir = path.join(PROFILES_DIR, 'p1');
  fs.mkdirSync(dir, { recursive: true });
  const move = (from, to) => {
    try { if (fs.existsSync(from) && !fs.existsSync(to)) { fs.renameSync(from, to); log('profiles: moved', from, '->', to); } }
    catch (e) { log('profiles: not moved', from, e.message); }
  };
  move(path.join(__dirname, 'history.json'), path.join(dir, 'history.json'));
  move(path.join(__dirname, 'accounts.json'), path.join(dir, 'accounts.json'));
  move(path.join(__dirname, 'browser-profile'), path.join(dir, 'browser-profile'));
  move(path.join(__dirname, 'twitch-cookies.txt'), path.join(dir, 'twitch-cookies.txt'));
  move(COOKIES, path.join(dir, 'yt-cookies.txt'));
  const mine = {};
  for (const k of PERSONAL_KEYS) if (k in globalSettings) { mine[k] = globalSettings[k]; delete globalSettings[k]; }
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(mine, null, 2));
  saveGlobal();
  saveProfiles();
  log('profiles: created the "Main" profile with the existing data');
}

function loadProfile(id) {
  let st = profState.get(id);
  if (st) return st;
  const dir = path.join(PROFILES_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const SET = path.join(dir, 'settings.json'), HIS = path.join(dir, 'history.json');
  st = { id, dir, settings: {}, history: [], saveTimer: null };
  try { st.settings = JSON.parse(fs.readFileSync(SET, 'utf8')); } catch { }
  try { st.history = JSON.parse(fs.readFileSync(HIS, 'utf8')); } catch { }
  st.saveSettings = () => fs.writeFileSync(SET, JSON.stringify(st.settings, null, 2));
  st.saveHistory = () => {
    if (st.saveTimer) return;
    st.saveTimer = setTimeout(() => { st.saveTimer = null; try { fs.writeFileSync(HIS, JSON.stringify(st.history)); } catch (e) { log('history', e.message); } }, 2000);
  };
  st.acc = accounts.createAccounts(dir, id);
  profState.set(id, st);
  return st;
}
// the profile's photo (App/profiles/<id>/photo.jpg) or null
function profilePhoto(pr) {
  if (!pr || !pr.photo) return null;
  const f = path.join(PROFILES_DIR, pr.id, 'photo.jpg');
  return fs.existsSync(f) ? f : null;
}
const profileById = id => profiles.find(p => p.id === id) || profiles[0];
// the given profile, otherwise the one of the current request, otherwise the first one
function P(id) { const s = als.getStore(); return loadProfile(profileById(id || (s && s.pid)).id); }
const withProfile = (pid, fn) => als.run({ pid: profileById(pid).id }, fn);
const pkey = k => P().id + ':' + k;      // cache key that depends on the profile's account

async function twGql(query, variables = {}, auth = false) {
  const token = auth ? P().acc.twitchToken() : null;
  if (auth && !token) throw Object.assign(new Error('Twitch account not connected'), { status: 401 });
  const r = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'Client-ID': TW_CID, 'Content-Type': 'text/plain;charset=UTF-8', ...(token ? { Authorization: 'OAuth ' + token } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error('Twitch: ' + j.errors.map(e => e.message).join('; '));
  return j.data;
}

const twThumb = (u) => u ? u.replace('{width}', '440').replace('{height}', '248') + (u.includes('?') ? '&' : '?') + 't=' + Math.floor(Date.now() / 120000) : null;
const twLiveItem = (s, user) => ({
  kind: 'tw', ref: 'live:' + user.login, live: true, title: s.title || '', channel: user.displayName, login: user.login,
  thumb: twThumb(s.previewImageURL), avatar: user.profileImageURL || null, viewers: s.viewersCount || 0,
  game: s.game ? s.game.displayName : '',
});

const twitchLive = () => cached('tw:live', 2 * 60e3, async () => {
  const d = await twGql(`query($n:Int,$l:[Language!]){ streams(first:$n, options:{languages:$l}) { edges { node {
    title viewersCount previewImageURL(width:440,height:248) game { displayName }
    broadcaster { login displayName profileImageURL(width:70) } } } } }`, { n: 30, l: TWITCH_LANGS.length ? TWITCH_LANGS : null });
  return d.streams.edges.map(e => twLiveItem(e.node, e.node.broadcaster));
});

const twitchSearch = (q) => cached('tw:s:' + q.toLowerCase(), 5 * 60e3, async () => {
  const d = await twGql(`query($q:String!){ searchFor(userQuery:$q, platform:"web") { channels { edges { item { ... on User {
    login displayName profileImageURL(width:150) followers { totalCount }
    stream { title viewersCount previewImageURL(width:440,height:248) game { displayName } } } } } } } }`, { q });
  return ((d.searchFor && d.searchFor.channels && d.searchFor.channels.edges) || []).map(e => e.item).filter(u => u && u.login)
    .map(u => ({ login: u.login, title: u.displayName, avatar: u.profileImageURL, followers: u.followers ? u.followers.totalCount : null, live: u.stream ? twLiveItem(u.stream, u) : null }));
});

const twitchChannel = (login) => cached('tw:c:' + login.toLowerCase(), 2 * 60e3, async () => {
  const d = await twGql(`query($l:String!){ user(login:$l) { login displayName profileImageURL(width:150) followers { totalCount }
    stream { title viewersCount previewImageURL(width:440,height:248) game { displayName } }
    videos(first:30, sort:TIME) { edges { node { id title lengthSeconds viewCount publishedAt previewThumbnailURL(width:440,height:248) } } } } }`, { l: login });
  const u = d.user;
  if (!u) throw Object.assign(new Error('Twitch channel not found'), { status: 404 });
  return {
    login: u.login, title: u.displayName, avatar: u.profileImageURL, followers: u.followers ? u.followers.totalCount : null,
    live: u.stream ? twLiveItem(u.stream, u) : null,
    videos: u.videos.edges.map(e => e.node).map(v => ({
      kind: 'tw', ref: 'vod:' + v.id, title: v.title || '', channel: u.displayName, login: u.login,
      duration: v.lengthSeconds || null, views: v.viewCount || null, published: v.publishedAt,
      thumb: v.previewThumbnailURL && !/404_processing/.test(v.previewThumbnailURL) ? v.previewThumbnailURL : (u.profileImageURL || null),
    })),
  };
});

// channels followed by the connected Twitch account (live ones first)
// the list is read by accounts.js from the "Following" page of the connected profile
// (Twitch no longer gives it to third-party programs); who is live is asked with the public requests
const twitchFollows = () => cached(pkey('tw:follows'), 2 * 60e3, async () => {
  if (!P().acc.twitchToken()) throw Object.assign(new Error('Twitch account not connected'), { status: 401 });
  let f = P().acc.twitchFollowsCached();
  if (!f || Date.now() - f.at > 12 * 3600e3) {
    const job = P().acc.updateTwitchFollows();
    if (!f) f = await Promise.race([job, new Promise(r => setTimeout(() => r(null), 45000))]);   // the first time we wait
    else job.catch(e => log('followed channels', e.message));                                       // later it is refreshed in the background
  }
  const logins = ((f && f.list) || []).map(c => c.login).filter(l => /^[A-Za-z0-9_]{2,30}$/.test(l));
  const users = [];
  for (let i = 0; i < logins.length; i += 100) {
    const d = await twGql(`query($l:[String!]){ users(logins:$l){ login displayName profileImageURL(width:150)
      stream { title viewersCount previewImageURL(width:440,height:248) game { displayName } } } }`, { l: logins.slice(i, i + 100) });
    users.push(...((d.users || []).filter(Boolean)));
  }
  return {
    user: P().acc.status().twitch.login,
    live: users.filter(c => c.stream).map(c => twLiveItem(c.stream, c)).sort((a, b) => b.viewers - a.viewers),
    channels: users.map(c => ({ login: c.login, title: c.displayName, avatar: c.profileImageURL, live: !!c.stream }))
      .sort((a, b) => (b.live - a.live) || a.title.localeCompare(b.title)),
  };
});

const resolveTw = (ref) => cached('res:' + ref, ref.startsWith('live:') ? 5 * 60e3 : 60 * 60e3, async () => {
  const url = ref.startsWith('live:') ? `https://www.twitch.tv/${ref.slice(5)}` : `https://www.twitch.tv/videos/${ref.slice(4)}`;
  let out;
  // with a connected account yt-dlp uses the session (subscriber-only content, possible limits for anonymous users)
  const ck = fs.existsSync(P().acc.TW_COOKIES) ? ['--cookies', P().acc.TW_COOKIES] : [];
  try { out = await run(YTDLP, ['--ignore-config', '--no-warnings', '--encoding', 'utf-8', ...ck, '-J', '-f', TW_FORMAT, url], 90000); }
  catch (e) {
    if (/Requested format is not available/i.test(e.stderr || '')) {
      throw Object.assign(new Error('Twitch only offers the audio of this content to signed-out users: no video to send to the TV'), { status: 422 });
    }
    if (/offline|not currently live/i.test(e.stderr || '')) throw Object.assign(new Error('The channel is no longer live'), { status: 410 });
    throw e;
  }
  const j = JSON.parse(out);
  log('resolve', ref, 'format', j.format_id, `${j.width}x${j.height}@${j.fps}`);
  return {
    title: j.description || j.title, duration: j.is_live ? 0 : (j.duration || 0), fps: j.fps || 30, live: !!j.is_live,
    width: j.width || 1280, height: j.height || 720,
    inputs: [{ url: j.url, headers: j.http_headers || {} }],
  };
});

// ---------------------------------------------------------------- Pluto TV
// Free live channels (with ads), public APIs of the website. HLS streams with the standard HLS
// AES-128 encryption (key handed to any player), no DRM.
const PL_ID = /^[a-f0-9]{24}$/;
const plutoBoot = () => cached('pl:boot', 2 * 3600e3, async () => {
  const q = new URLSearchParams({
    appName: 'web', appVersion: '9.0.0', deviceVersion: '120.0.0', deviceModel: 'web', deviceMake: 'chrome',
    deviceType: 'web', clientID: settings.plutoClient || (settings.plutoClient = crypto.randomUUID(), saveSettings(), settings.plutoClient),
    clientModelNumber: '1.0.0', serverSideAds: 'false',
  });
  const b = await (await fetch('https://boot.pluto.tv/v4/start?' + q, { signal: AbortSignal.timeout(10000) })).json();
  if (!b.sessionToken) throw new Error('Pluto TV not available');
  return { token: b.sessionToken, stitcher: b.servers.stitcher, params: b.stitcherParams };
});
async function plutoApi(p) {
  const b = await plutoBoot();
  const r = await fetch('https://service-channels.clusters.pluto.tv' + p, { headers: { Authorization: 'Bearer ' + b.token }, signal: AbortSignal.timeout(15000) });
  if (r.status === 401) { memo.delete('pl:boot'); throw new Error('Pluto session expired, try again'); }
  return (await r.json()).data || [];
}
const imgUrl = x => (x ? (typeof x === 'string' ? x : x.path || x.url) : null);

const plutoChannels = () => cached('pl:channels', 15 * 60e3, async () => {
  const [chans, cats] = await Promise.all([plutoApi(`/v2/guide/channels?channelIds=&offset=0&limit=1000&lang=${PREF_LANG}`), plutoApi(`/v2/guide/categories?lang=${PREF_LANG}`)]);
  // programme on air: guide for the next 2 hours, in groups of channels
  const nowP = new Map();
  const start = new Date(Date.now() - 60 * 60e3).toISOString();
  for (let i = 0; i < chans.length; i += 100) {
    const ids = chans.slice(i, i + 100).map(c => c.id).join(',');
    try {
      for (const x of await plutoApi(`/v2/guide/timelines?start=${start}&channelIds=${ids}&duration=180`)) {
        const t = (x.timelines || []).find(t => new Date(t.start) <= Date.now() && new Date(t.stop) > Date.now());
        if (t) nowP.set(x.channelId, t);
      }
    } catch (e) { log('Pluto guide', e.message); }
  }
  const byCat = new Map(cats.map(c => [c.id, { name: c.name, channels: [] }]));
  const all = chans.filter(c => c.isStitched !== false).sort((a, b) => a.number - b.number).map(c => {
    const img = type => imgUrl((c.images || []).find(i => i.type === type));
    const t = nowP.get(c.id);
    const ep = t && t.episode;
    return {
      kind: 'pl', ref: c.id, live: true, number: c.number, channel: c.name, logo: img('colorLogoPNG') || img('logo'),
      title: t ? t.title : c.name, until: t ? t.stop : null,
      thumb: imgUrl(ep && (ep.poster16_9 || (ep.series && (ep.series.featuredImage || ep.series.poster16_9)) || ep.featuredImage)) || img('featuredImage') || img('hero'),
      categoryIDs: c.categoryIDs || [],
    };
  });
  for (const c of all) for (const id of c.categoryIDs) if (byCat.has(id)) byCat.get(id).channels.push(c);
  log(`Pluto: ${all.length} channels, ${nowP.size} with a programme on air`);
  return { categories: [...byCat.values()].filter(c => c.channels.length).map(c => ({ name: c.name, channels: c.channels.map(x => x.ref) })), channels: all };
});

// ---- Pluto on demand (movies and series)
const plTime = ms => Math.round((ms || 0) / 1000);
function plVodItem(x, extra = {}) {
  const ep = x.type === 'episode';
  return {
    kind: x.type === 'series' ? 'pls' : 'plv', ref: x._id || x.id, type: x.type,
    title: x.name || x.title || '', channel: extra.channel || (x.type === 'series' ? 'Series · Pluto TV' : ep ? `Season ${x.season} · Ep. ${x.number}` : (x.genre || 'Movie · Pluto TV')),
    duration: x.type === 'series' ? 0 : plTime(x.duration),
    thumb: imgUrl(x.poster16_9) || imgUrl((x.covers || []).find(c => /16:9|screenshot16_9/.test(c.aspectRatio || '')) || (x.covers || [])[0]) || imgUrl(x.featuredImage) || null,
    ...extra,
  };
}
const plutoVodCatalog = () => cached('pl:vod', 30 * 60e3, async () => {
  const b = await plutoBoot();
  const r = await fetch('https://service-vod.clusters.pluto.tv/v4/vod/categories?includeItems=true&includeCategoryFields=imageFeatured&itemOffset=0&itemsPerPage=40&offset=0&page=1',
    { headers: { Authorization: 'Bearer ' + b.token }, signal: AbortSignal.timeout(20000) });
  const j = await r.json();
  return (j.categories || []).filter(c => (c.items || []).length && !/hero/i.test(c.name))
    .map(c => ({ name: c.name, items: c.items.filter(x => x.type === 'movie' || x.type === 'series').slice(0, 40).map(x => plVodItem(x)) }));
});
const plutoSearch = (q) => cached('pl:s:' + q.toLowerCase(), 15 * 60e3, async () => {
  const b = await plutoBoot();
  const r = await fetch(`https://service-media-search.clusters.pluto.tv/v1/search?q=${encodeURIComponent(q)}&limit=40`,
    { headers: { Authorization: 'Bearer ' + b.token }, signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  // results have no images: the standard images.pluto.tv addresses are used
  const img = (dir, id) => `https://images.pluto.tv/${dir}/${id}/featuredImage.jpg?w=640`;
  return (j.data || []).map(x => {
    if (x.type === 'movie') return plVodItem({ ...x, _id: x.id }, { thumb: img('episodes', x.id), channel: 'Movie · Pluto TV' });
    if (x.type === 'series') return plVodItem({ ...x, _id: x.id }, { thumb: img('series', x.id) });
    if (x.type === 'channel') return { kind: 'pl', ref: x.id, live: true, title: x.name, channel: `Channel ${x.number || ''} · live`.trim(), thumb: img('channels', x.id) };
    return null;
  }).filter(Boolean);
});
const plutoSeries = (id) => cached('pl:series:' + id, 30 * 60e3, async () => {
  const b = await plutoBoot();
  const r = await fetch(`https://service-vod.clusters.pluto.tv/v4/vod/series/${id}/seasons?offset=0&page=1`,
    { headers: { Authorization: 'Bearer ' + b.token }, signal: AbortSignal.timeout(20000) });
  const j = await r.json();
  return {
    title: j.name || '', summary: j.summary || j.description || '', thumb: imgUrl(j.featuredImage) || null,
    seasons: (j.seasons || []).map(s => ({ number: s.number, episodes: (s.episodes || []).map(e => plVodItem({ ...e, type: 'episode' }, { series: j.name || '' })) })),
  };
});

// reduced playlist for ffmpeg: only the best video variant and the audio (no subtitles,
// otherwise ffmpeg opens all variants at once and gets stuck). vod=true: on-demand movie/episode
async function resolvePluto(id, vod = false) {
  const b = await plutoBoot();
  const master = `${b.stitcher}/v2/stitch/hls/${vod ? 'episode' : 'channel'}/${id}/master.m3u8?${b.params}&jwt=${b.token}&masterJWTPassthrough=true`;
  const r = await fetch(master, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) { memo.delete('pl:boot'); throw new Error(`Pluto TV: channel not available (${r.status})`); }
  const lines = (await r.text()).split(/\r?\n/);
  const abs = u => new URL(u, master).href;
  let best = null, audio = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/.test(l) && !audio) audio = l.replace(/URI="([^"]+)"/, (_, u) => `URI="${abs(u)}"`);
    if (l.startsWith('#EXT-X-STREAM-INF')) {
      const bw = +((l.match(/BANDWIDTH=(\d+)/) || [])[1] || 0);
      if (!best || bw > best.bw) best = { bw, inf: l.replace(/,?SUBTITLES="[^"]*"/, ''), uri: abs((lines[i + 1] || '').trim()) };
    }
  }
  if (!best) throw new Error('Pluto TV: no video stream');
  const file = path.join(CACHE, `pluto-${vod ? 'v' : 'c'}-${id}.m3u8`);
  fs.writeFileSync(file, ['#EXTM3U', '#EXT-X-VERSION:5', ...(audio ? [audio] : []), best.inf, best.uri].join('\n') + '\n');
  // on demand: the playlist is complete, the duration is the sum of the segments (search does not provide it)
  let duration = 0;
  if (vod) {
    try {
      const v = await (await fetch(best.uri, { signal: AbortSignal.timeout(10000) })).text();
      for (const m of v.matchAll(/#EXTINF:([\d.]+)/g)) duration += parseFloat(m[1]);
    } catch { /* unknown duration */ }
  }
  return { file, duration: Math.round(duration) };
}
// ffmpeg arguments for a Pluto channel: timestamps fixed only at jumps (ads), keeping
// the initial alignment between audio and video, which come from two separate playlists
function plutoInput(file) {
  return ['-protocol_whitelist', 'file,http,https,tcp,tls,crypto', '-fflags', '+discardcorrupt', '-reinit_filter', '0', '-i', file];
}
const PL_VSET = "setpts='if(eq(N,0),PTS,PREV_OUTPTS+if(between(PTS-PREV_INPTS,1,0.25/TB),PTS-PREV_INPTS,1/(30*TB)))'";
const PL_ASET = "asetpts='if(eq(N,0),PTS,PREV_OUTPTS+if(between(PTS-PREV_INPTS,1,0.25/TB),PTS-PREV_INPTS,NB_SAMPLES/SR/TB))'";

// ---------------------------------------------------------------- local library
function safeLibPath(rel) {
  const full = path.resolve(MEDIA, rel || '');
  const ok = LIBRARIES.some(l => {
    const base = path.join(MEDIA, l);
    return full === base || full.startsWith(base + path.sep);
  });
  if (!ok) throw Object.assign(new Error('path not allowed'), { status: 403 });
  return full;
}
const relOf = full => path.relative(MEDIA, full).split(path.sep).join('/');

function firstVideoIn(dir, depth = 0) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  ents.sort((a, b) => a.name.localeCompare(b.name, LOCALE, { numeric: true }));
  for (const e of ents) if (e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())) return path.join(dir, e.name);
  if (depth < 2) for (const e of ents) if (e.isDirectory()) { const f = firstVideoIn(path.join(dir, e.name), depth + 1); if (f) return f; }
  return null;
}

function cleanName(n) {
  return n.replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ')
    .replace(/\b(1080p|720p|2160p|4k|x264|x265|h264|h265|hevc|web-?dl|webrip|bluray|brrip|hdtv|ita|eng|aac|ac3|dts|10bit)\b.*$/i, '')
    .replace(/\s+/g, ' ').trim() || n;
}

function listLibrary(rel) {
  if (!rel) {
    return LIBRARIES.map(l => {
      const f = firstVideoIn(path.join(MEDIA, l));
      return { kind: 'dir', path: l, title: l, thumb: f ? `/thumb?p=${encodeURIComponent(relOf(f))}` : null };
    });
  }
  const dir = safeLibPath(rel);
  const ents = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, LOCALE, { numeric: true }));
  const out = [];
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const poster = ['poster.jpg', 'folder.jpg', 'cover.jpg'].map(p => path.join(full, p)).find(p => fs.existsSync(p));
      const f = poster || firstVideoIn(full);
      if (!f) continue;
      out.push({ kind: 'dir', path: relOf(full), title: e.name, thumb: poster ? `/poster?p=${encodeURIComponent(relOf(poster))}` : `/thumb?p=${encodeURIComponent(relOf(f))}` });
    } else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
      out.push({ kind: 'file', path: relOf(full), title: cleanName(e.name), thumb: `/thumb?p=${encodeURIComponent(relOf(full))}` });
    }
  }
  return out;
}

const probe = (full) => cached('probe:' + full, 24 * 3600e3, async () => {
  const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', full], 60000);
  const j = JSON.parse(out);
  const v = (j.streams || []).find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const auds = (j.streams || []).filter(s => s.codec_type === 'audio');
  const pref = auds.findIndex(s => lang2((s.tags && s.tags.language) || '') === PREF_LANG);   // audio in your language first
  const ai = pref >= 0 ? pref : 0;
  const [n, d] = String(v && v.avg_frame_rate || '25/1').split('/').map(Number);
  const tag = (s, k) => (s.tags && (s.tags[k] || s.tags[k.toUpperCase()])) || '';
  return {
    duration: parseFloat(j.format && j.format.duration) || 0,
    fps: d ? n / d : 25, audioIndex: auds.length ? ai : -1,
    audioChannels: auds[ai] ? auds[ai].channels || 2 : 0,
    audios: auds.map(s => ({ lang: tag(s, 'language'), title: tag(s, 'title'), channels: s.channels || 2, codec: s.codec_name })),
    subs: (j.streams || []).filter(s => s.codec_type === 'subtitle').map(s => ({ lang: tag(s, 'language'), title: tag(s, 'title'), codec: s.codec_name,
      bitmap: BITMAP_SUBS.includes(s.codec_name), forced: !!(s.disposition && s.disposition.forced) })),
  };
});

// ---------------------------------------------------------------- subtitles and audio tracks
const SUBS_DIR = path.join(CACHE, 'subs');
fs.mkdirSync(SUBS_DIR, { recursive: true });
const LANG_NAMES = new Intl.DisplayNames([LOCALE], { type: 'language' });
const ISO3 = { ita: 'it', eng: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', por: 'pt', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', dut: 'nl', nld: 'nl', pol: 'pl', swe: 'sv', tur: 'tr', ara: 'ar', hin: 'hi' };
const lang2 = l => { l = String(l || '').toLowerCase().split(/[-_]/)[0]; return ISO3[l] || l; };
const PREF_LANG = lang2(LOCALE);                 // preferred language for audio and subtitles
function langLabel(l) {
  if (!l || l === 'und') return '';
  try { const n = LANG_NAMES.of(lang2(l)); return n.charAt(0).toUpperCase() + n.slice(1); } catch { return l; }
}
const ASS_HEAD = '[Script Info]\nScriptType: v4.00+\nPlayResX: 1920\nPlayResY: 1080\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\n' +
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
  // semi-transparent dark box behind the text (modern style), bottom center
  'Style: Default,Segoe UI Semibold,52,&H00FFFFFF,&H00FFFFFF,&H70000000,&H00000000,0,0,0,0,100,100,0,0,3,9,0,2,200,200,64,1\n\n' +
  '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
const assT = s => { s = Math.max(0, s); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return `${h}:${String(m).padStart(2, '0')}:${x.toFixed(2).padStart(5, '0')}`; };
const unXml = s => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#39;/g, "'");
// YouTube subtitles (srv1 format: <text start dur>) -> ASS. The "rolling" lines of automatic
// captions overlap: each one ends where the next one starts.
function srv1ToAss(xml) {
  const cues = [];
  xml.replace(/<text start="([\d.]+)"(?: dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g, (_, s, d, txt) => {
    const text = unXml(unXml(txt)).replace(/\s*\n\s*/g, ' ').trim();
    if (text) cues.push({ s: +s, e: +s + (+d || 3), text });
  });
  for (let i = 0; i < cues.length - 1; i++) cues[i].e = Math.min(cues[i].e, cues[i + 1].s);
  return ASS_HEAD + cues.filter(c => c.e - c.s > 0.05).map(c => `Dialogue: 0,${assT(c.s)},${assT(c.e)},Default,,0,0,0,,${c.text.replace(/[{}]/g, '').replace(/\\/g, '')}`).join('\n') + '\n';
}
// list of a YouTube video's subtitles (from yt-dlp data): manual ones, automatic ones in the
// original language, and the automatic translation into your language
function ytSubList(j) {
  const out = [];
  for (const [l, arr] of Object.entries(j.subtitles || {})) {
    const f = (arr || []).find(x => x.ext === 'srv1'); if (!f || l === 'live_chat') continue;
    out.push({ id: 'm:' + l, lang: lang2(l), label: langLabel(l) || l, url: f.url });
  }
  const ac = j.automatic_captions || {};
  const origKey = Object.keys(ac).find(k => k.endsWith('-orig')) || (j.language && ac[j.language] ? j.language : null);
  if (origKey) {
    const f = ac[origKey].find(x => x.ext === 'srv1');
    if (f && !out.some(s => s.lang === lang2(origKey))) out.push({ id: 'a:' + origKey, lang: lang2(origKey), label: `${langLabel(origKey)} (automatic)`, url: f.url });
  }
  if (ac[PREF_LANG] && !out.some(s => s.lang === PREF_LANG)) {
    const f = ac[PREF_LANG].find(x => x.ext === 'srv1');
    if (f) out.push({ id: 'a:' + PREF_LANG, lang: PREF_LANG, label: `${langLabel(PREF_LANG)} (auto-translated)`, url: f.url, translated: true, fallback: origKey ? 'a:' + origKey : null });
  }
  return out;
}
async function ytSubFile(id, sub) {
  const file = path.join(SUBS_DIR, `yt-${id}-${sub.id.replace(/[^\w-]/g, '_')}.ass`);
  if (fs.existsSync(file)) return file;
  const r = await fetch(sub.url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(r.status === 429 ? 'YouTube is not allowing automatic translation right now' : `subtitles not available (${r.status})`);
  const ass = srv1ToAss(await r.text());
  if (!/Dialogue:/.test(ass)) throw new Error('empty subtitles');
  fs.writeFileSync(file, ass, 'utf8');
  return file;
}
// subtitles of a library file (embedded text ones or .srt/.ass files next to it) -> ASS in the cache
// (extracting from the video file means reading all of it: almost a minute for a large movie, so
// it is done only once, into a temporary file, and the result stays in the cache)
function libSubFile(full, sub) {
  const key = crypto.createHash('sha1').update(full + fs.statSync(full).mtimeMs + sub.id).digest('hex').slice(0, 16);
  const file = path.join(SUBS_DIR, `lib-${key}.ass`);
  if (fs.existsSync(file)) return Promise.resolve(file);
  return cached('libsub:' + key, 3600e3, async () => {
    const tmp = file + '.tmp.ass';
    const args = sub.ext ? ['-v', 'error', '-y', '-i', sub.ext, tmp] : ['-v', 'error', '-y', '-i', full, '-map', `0:s:${sub.i}`, '-c:s', 'ass', tmp];
    const t0 = Date.now();
    try { await run(FFMPEG, args, 300000); }
    catch (e) { if (!sub.ext) throw e; await run(FFMPEG, ['-v', 'error', '-y', '-sub_charenc', 'CP1252', '-i', sub.ext, tmp], 60000); }   // non-UTF-8 .srt
    fs.renameSync(tmp, file);
    log(`subtitles extracted (${sub.id}) in ${Date.now() - t0} ms`);
    return file;
  });
}
const BITMAP_SUBS = ['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub'];
const LANG_EN = new Intl.DisplayNames(['en'], { type: 'language' });
// track title without repeating the language (e.g. "Italian Forced" -> "")
function trackTitle(title, l) {
  let t = String(title || '');
  try { if (l) t = t.replace(new RegExp(LANG_EN.of(lang2(l)), 'i'), ''); } catch { }
  return t.replace(/\b(forced|default)\b/ig, '').replace(/\bSDH\b/i, 'SDH').replace(/^[\s\-–·:()[\]]+|[\s\-–·:()[\]]+$/g, '').trim();
}
function libTracks(full, p) {
  const audio = (p.audios || []).map((a, k) => ({ id: 'a:' + k, i: k, lang: lang2(a.lang),
    label: [langLabel(a.lang) || `Track ${k + 1}`, trackTitle(a.title, a.lang), a.channels > 2 ? `${a.channels === 6 ? '5.1' : a.channels === 8 ? '7.1' : a.channels + ' channels'}` : ''].filter(Boolean).join(' · ') }));
  const subs = (p.subs || []).map((s, k) => ({ id: (s.bitmap ? 'b:' : 's:') + k, i: k, bitmap: s.bitmap, lang: lang2(s.lang), forced: s.forced || /forced/i.test(s.title || ''),
    label: [langLabel(s.lang) || `Subtitles ${k + 1}`, trackTitle(s.title, s.lang), s.forced || /forced/i.test(s.title || '') ? 'foreign parts only' : ''].filter(Boolean).join(' · ') }));
  // subtitle files next to the video: "Movie.srt", "Movie.en.srt", "Movie.eng.forced.srt"...
  const dir = path.dirname(full), base = path.basename(full, path.extname(full)).toLowerCase();
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(.*)\.(srt|ass|ssa|vtt)$/i);
      if (!m || !m[1].toLowerCase().startsWith(base)) continue;
      const tag = m[1].slice(base.length).replace(/^[.\s_-]+/, '');
      const l = (tag.split('.')[0] || '').toLowerCase();
      subs.push({ id: 'x:' + f, ext: path.join(dir, f), lang: lang2(l), label: `${langLabel(l) || tag || 'Subtitles'} (file)` });
    }
  } catch { }
  return { audio, subs };
}

async function thumbFor(full) {
  const key = crypto.createHash('sha1').update(full + fs.statSync(full).mtimeMs).digest('hex');
  const out = path.join(CACHE, key + '.jpg');
  if (fs.existsSync(out)) return out;
  const p = await probe(full).catch(() => ({ duration: 0 }));
  const at = p.duration ? Math.min(p.duration * 0.1, 300) : 30;
  await run(FFMPEG, ['-v', 'error', '-ss', String(at), '-i', full, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', '-y', out], 60000);
  return out;
}

// ---------------------------------------------------------------- streaming to the TV

// Output frame rate: MPEG-2 only allows standard values, and above
// 30 fps we halve it (conversion stays well above real time even for live streams).
function stdFps(fps) {
  if (fps > 31) return Math.abs(fps - 59.94) < 0.1 ? '30000/1001' : Math.abs(fps - 50) < 0.1 ? '25' : '30';
  const std = [23.976, 24, 25, 29.97, 30];
  if (std.some(s => Math.abs(s - fps) < 0.02)) return null; // already allowed by MPEG-2
  return fps <= 25 ? '25' : '30';
}

function encodeArgs(fps, channels, live = null) {
  const a = [];
  if (live) {
    // Twitch live streams: ads inserted in the stream have a different clock (and sometimes
    // resolution) from the live stream. We regenerate timestamps by counting frames and audio
    // samples and keep a fixed size, so the stream to the TV stays continuous.
    // Order matters (verified with a simulated live stream with 1080p30 ads inside a 720p60 one):
    // fixed size first, then timestamps: every frame keeps its real duration, clock "jumps"
    // (start/end of an ad) count as one frame. Together with -reinit_filter 0
    // (in buildFfmpeg) the video does not freeze and stays aligned with the audio.
    const { w, h } = live;
    const out = stdFps(fps) || String(Math.round(fps) || 30);
    const setpts = `setpts='if(eq(N,0),0,PREV_OUTPTS+if(between(PTS-PREV_INPTS,1,0.25/TB),PTS-PREV_INPTS,1/(${fps || 30}*TB)))'`;
    a.push('-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,${setpts},fps=${out}`,
      '-af', 'asetpts=N/SR/TB,aresample=48000');
  } else {
    a.push('-vf', "scale=w='min(1920,iw)':h=-2,format=yuv420p");
    const r = stdFps(fps); if (r) a.push('-r', r);
  }
  a.push('-c:v', 'mpeg2video', '-b:v', '12M', '-maxrate', '16M', '-bufsize', '1835k', '-g', '15', '-bf', '2');
  a.push('-c:a', 'ac3', '-b:a', '384k', '-ar', '48000', '-ac', String(Math.min(channels || 2, 6)));
  a.push('-f', 'vob', 'pipe:1');
  return a;
}

async function buildFfmpeg(kind, ref, t) {
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (kind === 'yt') {
    const r = await resolveYt(ref);
    const inputs = [];
    r.inputs.forEach(i => {
      const hdr = Object.entries(i.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
      if (hdr) inputs.push('-headers', hdr + '\r\n');
      inputs.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
      if (t > 0) inputs.push('-ss', String(t));
      inputs.push('-i', i.url);
    });
    const map = r.inputs.length > 1 ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', '-map', '0:a:0?'];
    return base.concat(inputs, map, encodeArgs(r.fps, 2));
  }
  if (kind === 'pl' || kind === 'plv') {
    const { file } = await resolvePluto(ref, kind === 'plv');
    return base.concat(kind === 'plv' && t > 0 ? ['-ss', String(t)] : [], plutoInput(file), ['-map', '0:v:0', '-map', '0:a:0?',
      '-vf', `scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,${PL_VSET},fps=30000/1001`,
      '-af', `${PL_ASET},aresample=48000`, '-c:v', 'mpeg2video', '-b:v', '12M', '-maxrate', '16M', '-bufsize', '1835k', '-g', '15', '-bf', '2',
      '-c:a', 'ac3', '-b:a', '384k', '-ar', '48000', '-ac', '2', '-f', 'vob', 'pipe:1']);
  }
  if (kind === 'tw') {
    const r = await resolveTw(ref);
    const i = r.inputs[0];
    const hdr = Object.entries(i.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    const inp = (hdr ? ['-headers', hdr + '\r\n'] : []).concat(['-fflags', '+discardcorrupt'],
      r.live ? ['-reinit_filter', '0'] : [], !r.live && t > 0 ? ['-ss', String(t)] : [], ['-i', i.url]);
    const w = Math.min(1920, r.width) & ~1, h = Math.min(1080, r.height) & ~1;
    return base.concat(inp, ['-map', '0:v:0', '-map', '0:a:0?'], encodeArgs(r.fps, 2, r.live ? { w, h } : null));
  }
  const full = safeLibPath(ref);
  const p = await probe(full);
  const inp = (t > 0 ? ['-ss', String(t)] : []).concat(['-i', full]);
  const map = ['-map', '0:v:0'].concat(p.audioIndex >= 0 ? ['-map', `0:a:${p.audioIndex}`] : []);
  return base.concat(inp, map, encodeArgs(p.fps, p.audioChannels));
}

function streamHeaders(extra = '') {
  return `HTTP/1.1 200 OK\r\nContent-Type: video/mpeg\r\ntransferMode.dlna.org: Streaming\r\n` +
    `contentFeatures.dlna.org: ${DLNA_FEATURES}\r\nAccept-Ranges: none\r\nCache-Control: no-cache\r\n${extra}` +
    `Server: Windows/10 UPnP/1.0 ReviveTV/1.0\r\nConnection: close\r\n\r\n`;
}

// "npt=123.4-" or "npt=0:02:03.400-" -> seconds
function parseNpt(h) {
  const m = String(h || '').match(/npt\s*=\s*([\d:.]+)\s*-/i);
  if (!m) return null;
  const parts = m[1].split(':').map(Number);
  return parts.reduce((a, b) => a * 60 + (b || 0), 0);
}

// ---------------------------------------------------------------- TV control (UPnP)
// Plain HTTP request with "Connection: close": the TV does not close
// connections by itself and fetch() would wait for seconds.
function tvRequest(url, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      host: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, agent: false, timeout,
      headers: { ...headers, Connection: 'close', ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', d => { data += d; });
      res.on('end', () => resolve({ status: res.statusCode, text: data }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the TV is not responding')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------- SmartTV mode
// In SmartTV mode, when nothing is playing the TV shows a screen generated by the PC
// (clock, date, suggestions from your Home) instead of going back to the TV channels.
const SETTINGS = path.join(__dirname, 'settings.json');
let settings = {};
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) }; } catch { }
const saveSettings = () => fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
migrateToProfiles(settings, saveSettings);
for (const p of profiles) loadProfile(p.id);          // accounts of every profile (cookie renewal)

const IDLE = {
  time: path.join(CACHE, 'idle-time.txt'), date: path.join(CACHE, 'idle-date.txt'),
  sugg: path.join(CACHE, 'idle-sugg.txt'), sugg2: path.join(CACHE, 'idle-sugg2.txt'),
  label: path.join(CACHE, 'idle-label.txt'), hint: path.join(CACHE, 'idle-hint.txt'),
};
// ffmpeg re-reads these files at every frame: "atomic" write (temporary file + rename)
// so it never reads half a file. If the file is locked at that moment, it is retried next time.
function writeAtomic(file, text) {
  try { const tmp = file + '.tmp'; fs.writeFileSync(tmp, text, 'utf8'); fs.renameSync(tmp, file); }
  catch { try { if (!fs.existsSync(file)) fs.writeFileSync(file, text, 'utf8'); } catch { } }
}
let suggIdx = 0, suggTick = 0;
function updateIdleTexts() {
  const d = new Date();
  writeAtomic(IDLE.time, d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' }));
  writeAtomic(IDLE.date, d.toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' }));
  if (suggTick++ % 4 === 0) { // another suggestion every ~20 seconds
    const h = memo.get('home'); const items = (h && h.v && h.v.items) || [];
    const v = items.length ? items[suggIdx++ % Math.min(items.length, 12)] : null;
    const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    writeAtomic(IDLE.label, v ? 'FROM YOUR HOME' : ' ');
    writeAtomic(IDLE.sugg, v ? cut(v.title, 64) : ' ');
    writeAtomic(IDLE.sugg2, v ? v.channel : ' ');
  }
}
writeAtomic(IDLE.hint, ' ');   // no hints pointing to the app: the screen must feel like a TV
updateIdleTexts();
setInterval(() => { try { updateIdleTexts(); } catch (e) { log('screen texts', e.message); } }, 5000);

// ---------------------------------------------------------------- continuous streaming (SmartTV)
// In SmartTV mode the TV receives a single endless stream (/stream/session.mpg). Home,
// "coming up" card and videos are pieces produced by different ffmpeg processes and stitched by the Splicer
// (continuous.js): changing content no longer requires restarting playback on the TV.
const { Splicer } = require('./continuous');
const SW = 1920, SH = 1080, SRATE = '30000/1001';
const S_BASE = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
const S_OUT = ['-c:v', 'mpeg2video', '-b:v', '12M', '-maxrate', '16M', '-bufsize', '1835k', '-g', '15', '-bf', '2',
  '-c:a', 'ac3', '-b:a', '384k', '-ar', '48000', '-ac', '2', '-f', 'vob', 'pipe:1'];
const S_FIT = `scale=${SW}:${SH}:force_original_aspect_ratio=decrease,pad=${SW}:${SH}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`;
// background computed at 640x360 (vignette included) and then upscaled: 5x faster than real time
const S_BG = `gradients=s=640x360:r=${SRATE}:c0=0x1b2050:c1=0x0e0f13:c2=0x3a2366:c3=0x0b1a2e:nb_colors=4:speed=0.004:x0=0:y0=0:x1=640:y1=360,vignette=PI/5,scale=${SW}:${SH}`;
const fpath = p => p.replace(/\\/g, '/').replace(/:/g, '\\:');
const FONT = n => `fontfile='C\\:/Windows/Fonts/${n}'`;
const textf = (file, opts) => `drawtext=${opts}:textfile='${fpath(file)}':reload=1:expansion=none`;

/// Home screen: clock and date (with the weather beside them, past a thin line), the profile that
// uses the TV top right and, at the bottom centre, suggestion cards that fade in and out one at a
// time (prepared in advance by buildHomeAssets).
// home graphics: homeAssetsFor(profile) -> { weather, profile, cards, clip, key } (see buildHomeAssets)
const CARD_FRAMES = 240;                         // frames per card (a whole number: no drift)
const CARD_SEC = CARD_FRAMES * 1001 / 30000;     // = 8.008 seconds
const CARD_FADE = 0.6;
const CLOCK_R = 1060;                            // with the weather: clock and date right-aligned here
function homeArgs(opts = {}) {
  const A = opts.assets || { weather: null, profile: null, cards: [], clip: null };
  const n = A.clip ? (A.cards || []).length : 0;
  const wx = !!A.weather;
  const clockX = wx ? `${CLOCK_R}-tw` : '(w-tw)/2';
  const vf = [S_BG,
    A.profile ? null : `drawtext=${FONT('seguisb.ttf')}:text='ReviveTV':fontsize=48:fontcolor=0xE4E8FF:x=96:y=76`,
    A.profile ? null : `drawtext=${FONT('segoeui.ttf')}:text='SmartTV':fontsize=36:fontcolor=0xFFFFFF@0.55:x=w-tw-96:y=84`,
    textf(IDLE.time, `${FONT('segoeuil.ttf')}:fontsize=${n ? 270 : 300}:fontcolor=white:x=${clockX}:y=h*${n ? '0.15+90' : 0.2}`),
    textf(IDLE.date, `${FONT('segoeui.ttf')}:fontsize=${n ? 60 : 66}:fontcolor=0xD0D4E0:x=${wx ? `${CLOCK_R}-tw-12` : '(w-tw)/2'}:y=h*${n ? '0.15+352' : '0.2+292'}`),
    ...(n ? [] : ['drawbox=x=96:y=ih-225:w=iw-192:h=2:color=white@0.18:t=fill',
      textf(IDLE.label, `${FONT('seguisb.ttf')}:fontsize=30:fontcolor=0xA9B4FF:x=96:y=h-192`),
      textf(IDLE.sugg, `${FONT('seguisb.ttf')}:fontsize=51:fontcolor=white:x=96:y=h-147`),
      textf(IDLE.sugg2, `${FONT('segoeui.ttf')}:fontsize=36:fontcolor=white@0.6:x=96:y=h-78`)]),
    'format=yuv420p'].filter(Boolean).join(',');
  const fadeIn = opts.refresh ? '' : ',fade=t=in:st=0:d=0.6';
  const imgs = [[A.weather, ov.WEATHER_AREA], [A.profile, ov.PROFILE_AREA]].filter(x => x[0]);
  if (!imgs.length && !n) {
    return [...S_BASE, '-f', 'lavfi', '-i', vf + fadeIn, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-map', '0:v', '-map', '1:a', ...S_OUT];
  }
  const inputs = ['-f', 'lavfi', '-i', vf];
  for (const [f] of imgs) inputs.push('-loop', '1', '-framerate', SRATE, '-i', f);
  if (n) inputs.push('-stream_loop', '-1', '-i', A.clip);
  let fc = '', last = '0:v', k = 1;
  imgs.forEach(([, area], i) => { fc += `[${last}][${k}:v]overlay=x=${area.x}:y=${area.y}:shortest=0[i${i}];`; last = `i${i}`; k++; });
  if (n) {
    // cards: a single transparent clip (all the cards in a row, with their fades) played in a loop
    const X0 = ov.HOMECARD_AREA.x, Y0 = ov.HOMECARD_AREA.y;
    fc += `[${last}][${k}:v]overlay=x=${X0}:y=${Y0}:shortest=0[c];`; last = 'c'; k++;
    if (n > 1) {
      const P = n * CARD_SEC, DX = Math.round(960 - (n * 30 - 10) / 2), DY = Y0 + 318;
      const dots = Array.from({ length: n }, (_, i) => `drawbox=x=${DX + i * 30}:y=${DY}:w=20:h=6:color=white@0.25:t=fill,` +
        `drawbox=x=${DX + i * 30}:y=${DY}:w=20:h=6:color=0xA9B4FF:t=fill:enable='between(mod(t,${P.toFixed(4)}),${(i * CARD_SEC).toFixed(4)},${((i + 1) * CARD_SEC).toFixed(4)})'`).join(',');
      fc += `[${last}]${dots}[d];`; last = 'd';
    }
  }
  fc += `[${last}]format=yuv420p${fadeIn}[v]`;
  return [...S_BASE, ...inputs, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-filter_complex', fc, '-map', '[v]', '-map', `${k}:a`, ...S_OUT];
}
// the home cards become one transparent clip (QuickTime RLE): each one fades in and out; the home
// plays it in a loop (lighter than animating every card in ffmpeg)
async function buildCardsClip(cards, out) {
  const n = cards.length, args = [...S_BASE, '-y'];
  for (const f of cards) args.push('-loop', '1', '-framerate', SRATE, '-i', f);
  let fc = '';
  cards.forEach((_, i) => {
    const fades = `fade=t=in:st=0:d=${CARD_FADE}:alpha=1` + (n > 1 ? `,fade=t=out:st=${(CARD_SEC - CARD_FADE).toFixed(3)}:d=${CARD_FADE}:alpha=1` : '');
    fc += `[${i}:v]format=rgba,trim=end_frame=${CARD_FRAMES},setpts=PTS-STARTPTS,${fades}[c${i}];`;
  });
  fc += cards.map((_, i) => `[c${i}]`).join('') + `concat=n=${n}:v=1:a=0[v]`;
  args.push('-filter_complex', fc, '-map', '[v]', '-c:v', 'qtrle', '-pix_fmt', 'argb', '-r', SRATE, out);
  await run(FFMPEG, args, 120000);
  return out;
}

// Cover for the "coming up" card: downloaded to the cache (ffmpeg does not repeat remote images)
async function cardThumb(item) {
  const key = crypto.createHash('sha1').update(item.kind + item.ref).digest('hex');
  const file = path.join(CACHE, `card-${key}.jpg`);
  if (fs.existsSync(file)) return file;
  let urls = [];
  if (item.kind === 'yt') urls = [`https://i.ytimg.com/vi/${item.ref}/maxresdefault.jpg`, `https://i.ytimg.com/vi/${item.ref}/hq720.jpg`, `https://i.ytimg.com/vi/${item.ref}/mqdefault.jpg`];
  else if (item.kind === 'tw' && item.thumb) urls = [item.thumb.replace('440x248', '1280x720'), item.thumb];
  else if ((item.kind === 'pl' || item.kind === 'plv' || WEB_KINDS.includes(item.kind)) && item.thumb) urls = [item.thumb];
  else if (item.kind === 'file') return thumbFor(safeLibPath(item.ref));
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 2000) continue;                 // YouTube "placeholder" image
      fs.writeFileSync(file, buf); return file;
    } catch { /* try the next one */ }
  }
  return null;
}

// ---- modern overlays (graphics drawn by tools/overlay-render.exe, see overlays.js)
const ov = require('./overlays');
const OV_DIR = path.join(CACHE, 'ov');
fs.mkdirSync(OV_DIR, { recursive: true });
const FONTF = n => fpath(`C:\\Windows\\Fonts\\${n}`);
function fmtT(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
let ovN = 0;
function ovFile(name, text) {
  const f = path.join(OV_DIR, `t-${ovN++ % 60}-${name}.txt`);
  fs.writeFileSync(f, text || ' ', 'utf8');
  return f;
}
// full-screen blurred cover (background of the "coming up" card), computed once
async function blurredCopy(img) {
  const out = img.replace(/\.(jpg|png)$/i, '') + '-blur.jpg';
  if (fs.existsSync(out)) return out;
  await run(FFMPEG, ['-v', 'error', '-y', '-i', img, '-vf', `scale=480:270:force_original_aspect_ratio=increase,crop=480:270,gblur=sigma=7,eq=brightness=-0.08:saturation=1.15,scale=${SW}:${SH}`, '-frames:v', '1', '-q:v', '3', out], 20000);
  return out;
}

// "Coming up" card: large cover with a shadow rising in with a fade, blurred background, animated dots
async function cardArgs(item) {
  const thumb = await cardThumb(item).catch(() => null);
  const [bg, png] = await Promise.all([
    thumb ? blurredCopy(thumb).catch(() => null) : null,
    ov.render(ov.cardSpec({ kind: item.kind, title: item.title, channel: item.channel, thumb }), OV_DIR),
  ]);
  const inputs = bg ? ['-loop', '1', '-framerate', SRATE, '-i', bg] : ['-f', 'lavfi', '-i', S_BG];
  inputs.push('-loop', '1', '-framerate', SRATE, '-i', png, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  const dot = (i) => `drawtext=fontfile='${FONTF('seguisb.ttf')}':text='●':fontsize=26:fontcolor=white:` +
    `x=${930 + i * 30}-tw/2:y=905:alpha='0.25+0.75*pow(abs(sin(t*2.4-${i * 0.6})),2)'`;
  const fc = `[0:v]scale=${SW}:${SH},fps=${SRATE},format=yuv420p[bg];[1:v]format=rgba,fade=t=in:st=0:d=0.45:alpha=1[card];` +
    `[bg][card]overlay=x=0:y='36*pow(max(0,1-t/0.5),2)':shortest=1,${dot(0)},${dot(1)},${dot(2)},format=yuv420p,fade=t=in:st=0:d=0.3[v]`;
  return [...S_BASE, ...inputs, '-filter_complex', fc, '-map', '[v]', '-map', '2:a', ...S_OUT];
}

// Pause screen: sharp frame fading into the blurred background with the "glass" panel
async function pauseArgs(item, frames, pos) {
  const d = item.duration || 0, chap = chapterAt(item.chapters, pos);
  const png = await ov.render(ov.pauseSpec({ kind: item.kind, title: item.title, channel: chap ? `${item.channel ? item.channel + '   ·   ' : ''}${chap.title}` : item.channel,
    frame: frames && frames.sharp, live: item.live, pos, dur: d,
    ticks: d ? (item.chapters || []).map(c => c.start / d) : undefined, marks: d ? (item.segments || []).map(s => [s.start / d, s.end / d]) : undefined }), OV_DIR);
  const inputs = frames ? ['-loop', '1', '-framerate', SRATE, '-i', frames.sharp, '-loop', '1', '-framerate', SRATE, '-i', frames.blur]
    : ['-f', 'lavfi', '-i', S_BG, '-f', 'lavfi', '-i', S_BG];
  inputs.push('-loop', '1', '-framerate', SRATE, '-i', png, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
  const clock = textf(IDLE.time, `${FONT('seguisb.ttf')}:fontsize=34:fontcolor=white:x=1780-tw/2:y=74-th/2`);
  const fc = `[0:v]scale=${SW}:${SH},fps=${SRATE},format=yuv420p[a];[1:v]scale=${SW}:${SH},fps=${SRATE},format=yuv420p[bb];` +
    `[2:v]format=rgba[p];[bb][p]overlay=0:0:shortest=1,${clock},format=yuv420p[b];[a][b]xfade=transition=fade:duration=0.4:offset=0,format=yuv420p[v]`;
  return [...S_BASE, ...inputs, '-filter_complex', fc, '-map', '[v]', '-map', '3:a', ...S_OUT];
}

// last frame sent to the TV (sharp and blurred), extracted from the last GOP of the stream
function extractFrame(gop) {
  return new Promise(resolve => {
    if (!gop || gop.length < 1000) return resolve(null);
    const n = ovN++ % 4;
    const sharp = path.join(OV_DIR, `pause-${n}.jpg`), blur = path.join(OV_DIR, `pause-${n}-blur.jpg`);
    for (const f of [sharp, blur]) { try { fs.unlinkSync(f); } catch { } }
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'mpeg', '-i', 'pipe:0', '-an', '-filter_complex',
      // blur computed at 480x270 and then upscaled: looks the same, much faster
      `[0:v]scale=${SW}:${SH},split[s][b0];[b0]scale=480:270,gblur=sigma=6,eq=brightness=-0.1:saturation=1.1,scale=${SW}:${SH}[b]`,
      '-map', '[s]', '-update', '1', '-q:v', '3', '-y', sharp, '-map', '[b]', '-update', '1', '-q:v', '4', '-y', blur],
      { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch { } }, 6000);
    p.stdin.on('error', () => { });
    p.on('close', () => { clearTimeout(timer); resolve(fs.existsSync(sharp) && fs.existsSync(blur) ? { sharp, blur } : null); });
    p.stdin.end(gop);
  });
}

// next content suggested when the app does not provide one: the first Home item different from this one
async function defaultNext(item) {
  if (item.kind === 'yt') {
    const h = memo.get('home'); const list = (h && h.v && h.v.items) || [];
    const v = list.find(x => x.id !== item.ref && x.duration > 60);
    return v ? { kind: 'yt', ref: v.id, title: v.title, channel: v.channel, thumb: v.thumb, duration: v.duration } : null;
  }
  if (item.kind === 'file') {                     // next file in the same folder
    const dir = path.posix.dirname(item.ref);
    try {
      const list = listLibrary(dir).filter(x => x.kind === 'file');
      const i = list.findIndex(x => x.path === item.ref);
      const n = i >= 0 ? list[i + 1] : null;
      return n ? { kind: 'file', ref: n.path, title: n.title, thumb: n.thumb, channel: 'Library' } : null;
    } catch { return null; }
  }
  return null;
}

// The actual video: fades, animated info bar for the first 5 s and, if there is a
// following item, the "Up next" card with a countdown in the last 12 s
async function itemArgs(item, t, opts = {}) {
  const fin = opts.resume ? 0.15 : t > 0 ? 0.3 : 0.6;
  const hdrArgs = h => { const s = Object.entries(h || {}).map(([k, v]) => `${k}: ${v}`).join('\r\n'); return s ? ['-headers', s + '\r\n'] : []; };
  // info bar graphics prepared in parallel with the video (duration from the app, if known)
  const thumbP = cardThumb(item).catch(() => null);
  const osdPng = (dur, live, extra = {}) => thumbP.then(thumb => ov.render(ov.osdSpec({
    kind: item.kind, title: item.title, channel: item.channel || (item.kind === 'file' ? 'Library' : ''), thumb, live, pos: t, dur, ...extra,
  }), OV_DIR, ov.OSD_AREA)).catch(e => { log('info bar graphics', e.message); return null; });
  let earlyOsd = item.kind !== 'pl' && item.kind !== 'tw' && item.duration ? osdPng(item.duration, false) : null;

  let src, dur = 0, live = false, title = item.title, chain;
  let chapters = [], segments = [], cut = null, skip = null, tracks = null;
  if (item.kind === 'yt') {
    const [r, sb] = await Promise.all([resolveYt(item.ref), sponsorSegments(item.ref)]);
    dur = r.duration; title = title || r.title;
    chapters = r.chapters || []; segments = sb;
    // subtitles: chosen for this video, otherwise the preferred language (last choice)
    const subs = r.subs || [];
    let sub = item.sub === 'off' ? null : subs.find(x => x.id === item.sub);
    const subLang = P().settings.subLang;
    if (!sub && item.sub === undefined && subLang) sub = subs.find(x => x.lang === subLang && x.id.startsWith('m:')) || subs.find(x => x.lang === subLang);
    tracks = { audio: [], subs, audioSel: null, sub };
    // start inside a segment to skip: start from its end
    const inside = segments.find(s => t >= s.start - 0.5 && t < s.end - 0.5);
    if (inside && (!dur || inside.end < dur - 3)) { t = inside.end; opts = { ...opts, skipped: inside.cat }; }
    // next segment to skip: this piece ends there and the rest is "stitched" right after
    const s = segments.find(s => s.start > t + 0.5);
    if (s) {
      cut = s.start;
      if (!dur || s.end < dur - 3) skip = { at: s.start, to: s.end, cat: s.cat };   // otherwise it is the tail: the video ends there
    }
    earlyOsd = chapters.length || segments.length ? null : earlyOsd;
    src = [];
    for (const i of r.inputs) src.push(...hdrArgs(i.headers), '-reconnect', '1', '-reconnect_streamed', '1', ...(t > 0 ? ['-ss', String(t)] : []), '-i', i.url);
    src.audio = r.inputs.length > 1 ? '1:a:0' : '0:a:0?'; src.n = r.inputs.length;
    chain = `${S_FIT},fps=${SRATE}`;
  } else if (item.kind === 'plv') {                 // Pluto on demand: seekable (complete playlist)
    const { file, duration } = await resolvePluto(item.ref, true);
    src = [...(t > 0 ? ['-ss', String(t)] : []), ...plutoInput(file)]; src.audio = '0:a:0?'; src.n = 1;
    dur = duration || item.duration || 0;
    chain = `${S_FIT},${PL_VSET},fps=${SRATE}`;
    src.af = `${PL_ASET},aresample=48000`;
  } else if (item.kind === 'pl') {
    const { file } = await resolvePluto(item.ref);
    src = plutoInput(file); src.audio = '0:a:0?'; src.n = 1; live = true;
    chain = `${S_FIT},${PL_VSET},fps=${SRATE}`;
    src.af = `${PL_ASET},aresample=48000`;
  } else if (WEB_KINDS.includes(item.kind)) {        // RaiPlay (live and on demand) and La7
    const r = await resolveWeb(item.kind, item.ref);
    dur = r.duration; live = r.live; title = title || r.title;
    src = [];
    for (const i of r.inputs) src.push(...hdrArgs(i.headers), ...(live ? ['-fflags', '+discardcorrupt'] : []), ...(!live && t > 0 ? ['-ss', String(t)] : []), '-i', i.url);
    src.audio = r.inputs.length > 1 ? '1:a:0' : '0:a:0?'; src.n = r.inputs.length;
    if (live) {                                       // live: timestamps regenerated as for Pluto (segment changes)
      chain = `${S_FIT},${PL_VSET},fps=${SRATE}`;
      src.af = `${PL_ASET},aresample=48000`;
    } else chain = `${S_FIT},fps=${SRATE}`;
  } else if (item.kind === 'tw') {
    const r = await resolveTw(item.ref);
    const i = r.inputs[0];
    dur = r.duration; live = r.live; title = title || r.title;
    if (live) {
      const setpts = `setpts='if(eq(N,0),0,PREV_OUTPTS+if(between(PTS-PREV_INPTS,1,0.25/TB),PTS-PREV_INPTS,1/(${r.fps || 30}*TB)))'`;
      src = [...hdrArgs(i.headers), '-fflags', '+discardcorrupt', '-reinit_filter', '0', '-i', i.url];
      chain = `${S_FIT},${setpts},fps=${SRATE}`;
      src.af = 'asetpts=N/SR/TB,aresample=48000';
    } else {
      src = [...hdrArgs(i.headers), ...(t > 0 ? ['-ss', String(t)] : []), '-i', i.url];
      chain = `${S_FIT},fps=${SRATE}`;
    }
    src.audio = '0:a:0?'; src.n = 1;
  } else {
    const full = safeLibPath(item.ref);
    const p = await probe(full);
    dur = p.duration;
    src = [...(t > 0 ? ['-ss', String(t)] : []), '-i', full];
    const tr = libTracks(full, p);
    const a = tr.audio.find(x => x.id === item.audio) || tr.audio[p.audioIndex];
    src.audio = a ? `0:a:${a.i}` : null; src.n = 1;
    chain = `${S_FIT},fps=${SRATE}`;
    // subtitles: the chosen ones, or in your language if the audio is in another language
    let s = item.sub === 'off' ? null : tr.subs.find(x => x.id === item.sub);
    if (!s && item.sub === undefined && a && a.lang && a.lang !== PREF_LANG && a.lang !== 'und') s = tr.subs.find(x => x.lang === PREF_LANG && !x.forced && !x.bitmap) || tr.subs.find(x => x.lang === PREF_LANG && !x.forced);
    // audio in your language: "forced" subtitles only translate the parts in other languages, they are enabled automatically
    if (!s && item.sub === undefined && a && a.lang === PREF_LANG) s = tr.subs.find(x => x.lang === PREF_LANG && x.forced);
    tracks = { audio: tr.audio, subs: tr.subs, audioSel: a ? a.id : null, sub: s, file: full };
  }

  // subtitles burned into the video (the filter works on the original video timestamps: -ss resets
  // them, so they are shifted forward by t and then back)
  let subFilter = '', bitmapSub = null;
  if (tracks && tracks.sub) {
    const s = tracks.sub;
    const subF = f => `,setpts=PTS+${t}/TB,subtitles=filename='${fpath(f)}',setpts=PTS-${t}/TB`;
    try {
      if (s.bitmap) bitmapSub = `0:s:${s.i}`;
      else if (item.kind === 'yt') subFilter = subF(await ytSubFile(item.ref, s));
      else {
        // if extraction takes long the video starts right away and the subtitles arrive as soon as they are ready
        const job = libSubFile(tracks.file, s);
        const f = await Promise.race([job, new Promise(r => setTimeout(() => r(null), 1500))]);
        if (f) subFilter = subF(f);
        else {
          tracks.note = 'Preparing subtitles: they will appear shortly';
          job.then(() => { for (const T of tvs.values()) T.subReady(item.ref, s.id); }).catch(e => log('subtitles', e.message));
        }
      }
      if (subFilter || bitmapSub) tracks.subSel = s.id; else tracks.pendingSub = s.id;
    } catch (e) {
      const fb = s.fallback && tracks.subs.find(x => x.id === s.fallback);
      tracks.note = e.message + (fb ? ': showing the original ones' : '');
      log('subtitles', s.id, e.message);
      if (fb) { try { subFilter = subF(await ytSubFile(item.ref, fb)); tracks.subSel = fb.id; } catch { } }
    }
    if (subFilter) chain = chain.replace(S_FIT, S_FIT + subFilter);
  }

  // fades (a piece that ends at a skipped segment is "stitched" without a fade)
  const end = cut != null ? cut : dur;
  const rem = end > 0 ? end - t : 0;
  const skFin = opts.skipped ? 0.05 : fin;
  chain += `,fade=t=in:st=0:d=${skFin}`;
  let af = src.af || 'aresample=48000';
  af += `,afade=t=in:d=${opts.skipped ? 0.08 : fin}`;
  if (rem > 4 && !skip) { chain += `,fade=t=out:st=${(rem - 0.8).toFixed(2)}:d=0.8`; af += `,afade=t=out:st=${(rem - 0.8).toFixed(2)}:d=0.8`; }
  if (skip) af += `,afade=t=out:st=${Math.max(0, rem - 0.08).toFixed(2)}:d=0.08`;

  // graphics: info bar (with chapters and skipped segments) or "skipped" notice (+ "Up next" card)
  const bar = dur > 0 ? { ticks: chapters.map(c => c.start / dur), marks: segments.map(s => [s.start / dur, s.end / dur]) } : {};
  const chap = chapterAt(chapters, t);
  const osdFile = opts.skipped ? null : await (earlyOsd && Math.abs((item.duration || 0) - dur) < 2 ? earlyOsd
    : osdPng(dur, live, { viewers: item.viewers, ...bar, ...(chap ? { channel: `${item.channel || ''}${item.channel ? '   ·   ' : ''}${chap.title}` } : {}) }));
  const skipPng = opts.skipped ? await ov.render(ov.toastSpec(SB_CATS[opts.skipped] || 'Segment skipped'), OV_DIR, ov.TOAST_AREA).catch(() => null) : null;
  let next = null, nextPng = null;
  if (skip) next = opts.next !== undefined ? opts.next : await defaultNext(item);   // needed after the skip
  else if (!live && !opts.noNext && dur > 0) {
    // the next item is always decided (autoplay); the card only if there is time to show it
    next = opts.next !== undefined ? opts.next : await defaultNext(item);
    if (next && rem <= 13) prefetch(next.kind === 'yt' ? [{ id: next.ref }] : [], 1);
    if (next && rem > 13) {
      const nThumb = await cardThumb(next).catch(() => null);
      nextPng = await ov.render(ov.nextSpec({ ...next, thumb: nThumb }), OV_DIR, ov.NEXT_AREA).catch(() => null);
      if (next.kind === 'yt') prefetch([{ id: next.ref }], 1);     // so it starts right away
    }
  }
  const inputs = [...src];
  // image subtitles (PGS/DVD): drawn on a 1920x1080 canvas, so they are overlaid after
  // bringing the video (even if letterboxed) to the same size
  let fc = bitmapSub && chain.startsWith(S_FIT + ',')
    ? `[0:v]${S_FIT}[vfit];[${bitmapSub}]scale=${SW}:${SH}[sb];[vfit][sb]overlay=eof_action=pass[vsub];[vsub]${chain.slice(S_FIT.length + 1)}[v0]`
    : `[0:v]${chain}[v0]`, last = 'v0', idx = src.n;
  if (osdFile) {
    inputs.push('-loop', '1', '-framerate', SRATE, '-i', osdFile);
    const timeFile = !live && dur > 0 ? fpath(ovFile('tm', ov.osdTimeText(t, dur))) : null;
    fc += ';' + ov.osdFilter(last, `${idx}:v`, 'v1', { kind: item.kind, pos: t, dur, live, timeFile, fontFile: FONTF('segoeui.ttf') });
    last = 'v1'; idx++;
  }
  if (nextPng) {
    inputs.push('-loop', '1', '-framerate', SRATE, '-i', nextPng);
    fc += ';' + ov.nextFilter(last, `${idx}:v`, 'v2', { start: Math.max(0, rem - 12), end: rem, fontFile: FONTF('seguisb.ttf') });
    last = 'v2'; idx++;
  }
  if (skipPng) {
    inputs.push('-loop', '1', '-framerate', SRATE, '-i', skipPng);
    fc += ';' + ov.toastFilter(last, `${idx}:v`, 'v3');
    last = 'v3'; idx++;
  }
  fc += `;[${last}]format=yuv420p[vout]`;
  const args = [...S_BASE, ...inputs, '-filter_complex', fc, '-map', '[vout]',
    ...(src.audio ? ['-map', src.audio, '-af', af] : []), ...(cut != null ? ['-t', (cut - t).toFixed(3)] : []), ...S_OUT];
  // tracks for the app (without addresses and paths)
  const trk = tracks ? { audio: tracks.audio.map(x => ({ id: x.id, label: x.label })), subs: tracks.subs.map(x => ({ id: x.id, label: x.label })),
    audioSel: tracks.audioSel, subSel: tracks.subSel || tracks.pendingSub || null, pendingSub: tracks.pendingSub || null, note: tracks.note || null } : null;
  return { args, duration: dur, live, title, next, t, skip, chapters, segments, tracks: trk };
}
const chapterAt = (chapters, pos) => { let c = null; for (const x of chapters || []) if (x.start <= pos + 0.5) c = x; return c; };

// ---------------------------------------------------------------- "Continue watching"
// Every 10 s the position of the on-demand video being played is saved, in the profile that started
// it (App/profiles/<id>/history.json). A finished video (or past 95%) leaves the list.
const VOD_KINDS = ['yt', 'file', 'tw', 'plv', 'raiv', 'la7v'];
function recordProgress(it, pos) {
  if (!it || it.live || !VOD_KINDS.includes(it.kind) || !(it.duration > 60)) return;
  const pr = P(it.pid), key = it.kind + ':' + it.ref;
  const old = pr.history.find(h => h.key === key);
  pr.history = pr.history.filter(h => h.key !== key);
  if (pos / it.duration > 0.95) { pr.saveHistory(); return; }            // finished
  if (pos < 15 && !old) return;                                          // just started
  pr.history.unshift({ key, kind: it.kind, ref: it.ref, title: it.title, thumb: it.thumb, channel: it.channel, duration: it.duration,
    position: Math.floor(pos), updatedAt: Date.now() });
  pr.history = pr.history.slice(0, 40);
  pr.saveHistory();
}
function finishProgress(it) {
  if (!it) return;
  const pr = P(it.pid), key = it.kind + ':' + it.ref;
  if (pr.history.some(h => h.key === key)) { pr.history = pr.history.filter(h => h.key !== key); pr.saveHistory(); }
}

// ---------------------------------------------------------------- general Home (all sources)
const feed = () => cached(pkey('feed'), 60e3, async () => {
  const safe = (p, label) => p.catch(e => { log('general home,', label, e.message); return null; });
  const [yt, tw, pl, plv, lib, rai] = await Promise.all([
    safe(getHome(), 'youtube'), safe(twitchLive(), 'twitch'), safe(plutoChannels(), 'pluto'), safe(plutoVodCatalog(), 'pluto vod'),
    safe((async () => {
      const out = [];
      for (const l of LIBRARIES) {
        for (const x of listLibrary(l)) {
          if (x.kind === 'file') out.push(x);
          else for (const y of listLibrary(x.path)) if (y.kind === 'file') { out.push(y); break; }
          if (out.length >= 12) break;
        }
      }
      return out.map(x => ({ kind: 'file', ref: x.path, title: x.title, thumb: x.thumb, channel: 'Library' }));
    })(), 'library'), safe(it7.raiLive(), 'rai'),
  ]);
  const sections = [];
  if (yt && yt.items.length) sections.push({ id: 'yt', title: 'Recommended for you', source: 'YouTube', tab: 'youtube', items: yt.items.slice(0, 15).map(v => ({ ...v, ref: v.id })) });
  if (rai && rai.length) sections.push({ id: 'rai', title: 'Live on Rai', source: 'RaiPlay', tab: 'tv', items: rai.filter(c => !/radio|4k/i.test(c.channel)).slice(0, 12) });
  if (tw && tw.length) sections.push({ id: 'tw', title: 'Live on Twitch', source: 'Twitch', tab: 'twitch', items: tw.slice(0, 12) });
  if (pl && pl.channels.length) {
    const featured = pl.channels.filter(c => c.thumb && c.title !== c.channel).slice(0, 14);
    sections.push({ id: 'pl', title: 'On now on Pluto TV', source: 'Pluto TV', tab: 'pluto', items: featured });
  }
  if (plv && plv.length) {
    const cat = plv.find(c => /featured|popular|trending|primo piano|popolar|consigliat/i.test(c.name)) || plv[0];
    sections.push({ id: 'plv', title: `Free movies and series · ${cat.name}`, source: 'Pluto TV', tab: 'pluto', items: cat.items.slice(0, 14) });
  }
  if (lib && lib.length) sections.push({ id: 'lib', title: 'From your library', source: 'Library', tab: 'library', items: lib });
  return sections;
});

// ---------------------------------------------------------------- weather (Open-Meteo: free, no sign-up)
const WMO = [[[0], 'Clear', '☀'], [[1], 'Mostly clear', '⛅'], [[2], 'Partly cloudy', '⛅'], [[3], 'Overcast', '☁'], [[45, 48], 'Fog', '☁'],
  [[51, 53, 55, 56, 57], 'Drizzle', '☂'], [[61, 63, 65, 66, 67], 'Rain', '☂'], [[71, 73, 75, 77, 85, 86], 'Snow', '❄'], [[80, 81, 82], 'Showers', '☔'], [[95, 96, 99], 'Thunderstorm', '⚡']];
async function geocodeCity(name) {
  const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?count=1&language=${PREF_LANG}&format=json&name=${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  const g = j.results && j.results[0];
  if (!g) throw new Error('city not found');
  return { name: g.name, region: g.admin1 || '', country: g.country_code || '', lat: g.latitude, lon: g.longitude };
}
const weatherNow = () => cached('weather', 20 * 60e3, async () => {
  const loc = settings.weatherLoc;
  if (!loc) return null;
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${loc.lat}&longitude=${loc.lon}&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto`, { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  const c = j.current || {}, d = j.daily || {};
  const w = WMO.find(x => x[0].includes(c.weather_code)) || [[], 'Variable', '⛅'];
  const icon = c.weather_code === 0 && c.is_day === 0 ? '☾' : w[2];
  return { city: loc.name, temp: c.temperature_2m, code: c.weather_code, label: w[1], icon, max: (d.temperature_2m_max || [c.temperature_2m])[0], min: (d.temperature_2m_min || [c.temperature_2m])[0] };
});

// TV home graphics: weather and suggestion cards (YouTube, Rai on air, Pluto, Twitch)
// sources that can be hidden (app tabs) and which one each content type belongs to
const SOURCE_TABS = ['youtube', 'twitch', 'pluto', 'tv', 'library'];
const KIND_TAB = { yt: 'youtube', tw: 'twitch', pl: 'pluto', plv: 'pluto', pls: 'pluto', rai: 'tv', raiv: 'tv', raiprog: 'tv', la7v: 'tv', file: 'library' };
// one build at a time per profile (with the cards from that profile's YouTube Home)
const homeBuilding = new Map();     // pid -> 'busy' | 'again'
function buildHomeAssets(pid) {
  const id = profileById(pid).id;
  if (homeBuilding.has(id)) { homeBuilding.set(id, 'again'); return; }
  homeBuilding.set(id, 'busy');
  withProfile(id, () => buildHomeAssetsIn(id)).finally(() => {
    const again = homeBuilding.get(id) === 'again';
    homeBuilding.delete(id);
    if (again) setTimeout(() => buildHomeAssets(id), 100);
  });
}
async function buildHomeAssetsIn(pid) {
  try {
    const homeAssets = homeAssetsBy.get(pid);
    const safe = p => p.catch(() => null);
    const [yt, rai, pl, tw, wx] = await Promise.all([safe(getHome()), safe(it7.raiLive()), safe(plutoChannels()), safe(twitchLive()), safe(weatherNow())]);
    const ytItems = ((yt && yt.items) || []).filter(v => v.duration > 60).slice(0, 3).map(v => ({ kind: 'yt', ref: v.id, title: v.title, channel: v.channel, thumb: v.thumb, label: 'From your Home' }));
    const raiNow = ((rai || []).find(c => c.ref === 'rai1') || null);
    const plNow = pl && pl.channels ? pl.channels.find(c => c.thumb && c.title !== c.channel) : null;
    const twNow = tw && tw[0] ? tw[0] : null;
    const picks = [ytItems[0], raiNow && { ...raiNow, label: 'On TV now', live: true }, ytItems[1], plNow && { ...plNow, label: 'On now on Pluto TV', live: true },
      ytItems[2], twNow && { ...twNow, label: 'Live on Twitch', live: true }].filter(Boolean)
      .filter(x => !(P().settings.hidden || []).includes(KIND_TAB[x.kind])).slice(0, 6);       // hidden sources: no cards
    const me = profileById(pid), photo = profilePhoto(me);
    const key = JSON.stringify([picks.map(p => p.kind + p.ref + p.title), wx && [Math.round(wx.temp), wx.icon, Math.round(wx.max), Math.round(wx.min), wx.city], [me.name, me.color, me.photo]]);
    if (homeAssets && homeAssets.key === key) return;
    const cards = [];
    for (const p of picks) {
      const thumb = await cardThumb(p).catch(() => null);
      const png = await ov.render(ov.homeCardSpec({ ...p, thumb }), OV_DIR, ov.HOMECARD_AREA).catch(() => null);
      // copy with its own name: ov.render PNGs are reused in rotation
      if (png) { const f = path.join(OV_DIR, `home-card-${cards.length}-${Date.now() % 1e6}.png`); fs.copyFileSync(png, f); cards.push(f); }
    }
    let weather = null;
    if (wx) {
      const png = await ov.render(ov.weatherSpec(wx), OV_DIR, ov.WEATHER_AREA).catch(() => null);
      if (png) { weather = path.join(OV_DIR, `home-weather-${Date.now() % 1e6}.png`); fs.copyFileSync(png, weather); }
    }
    const stamp = Date.now() % 1e6;
    let profile = null;
    {
      const png = await ov.render(ov.profileSpec({ name: me.name, color: me.color, photo }), OV_DIR, ov.PROFILE_AREA).catch(() => null);
      if (png) { profile = path.join(OV_DIR, `home-profile-${stamp}.png`); fs.copyFileSync(png, profile); }
    }
    let clip = null;
    if (cards.length) clip = await buildCardsClip(cards, path.join(OV_DIR, `home-cards-${pid}-${stamp}.mov`)).catch(e => { log('home: cards clip', e.message); return null; });
    const old = homeAssets;
    homeAssetsBy.set(pid, { weather, profile, cards, clip, key });
    log(`TV home (${pid}): ${cards.length} suggestions${wx ? `, weather ${Math.round(wx.temp)}° ${wx.city}` : ''}`);
    // the TVs showing this profile's home refresh it by themselves (without fading from black)
    for (const T of tvs.values()) T.refreshHome(pid);
    // old files are removed after a while (the previous home's ffmpeg might still be reading them)
    if (old) setTimeout(() => { for (const f of [old.weather, old.profile, old.clip, ...old.cards]) if (f) fs.unlink(f, () => { }); }, 120000);
  } catch (e) { log('TV home', e.message); }
}
// every 10 minutes: the homes of the profiles used by the TVs in SmartTV mode
const rebuildHomes = () => { for (const id of new Set(tvConfs.filter(c => c.smart).map(c => profileById(c.profile).id))) buildHomeAssets(id); };
setTimeout(rebuildHomes, 8000);
setInterval(rebuildHomes, 10 * 60e3);

// ---------------------------------------------------------------- shared links
// recognizes a link (also inside some text, as apps share it) and turns it into content
async function sharedItem(text) {
  const m = String(text || '').match(/https?:\/\/[^\s<>"']+/);
  if (!m) return null;
  let url; try { url = new URL(m[0]); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  const secs = v => { if (!v) return 0; if (/^\d+$/.test(v)) return +v; const r = v.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/); return r ? (+r[1] || 0) * 3600 + (+r[2] || 0) * 60 + (+r[3] || 0) : 0; };
  // YouTube
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1, 12);
  else if (host === 'youtube.com') id = url.searchParams.get('v') || (url.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/) || [])[1];
  if (id && /^[\w-]{11}$/.test(id)) {
    const item = { kind: 'yt', ref: id, title: '', thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, channel: '', t: secs(url.searchParams.get('t') || url.searchParams.get('start')) };
    try {
      const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) { const j = await r.json(); item.title = j.title || ''; item.channel = j.author_name || ''; }
    } catch { }
    return item;
  }
  // Twitch: live channel or past video
  if (host === 'twitch.tv') {
    const v = url.pathname.match(/^\/(?:[A-Za-z0-9_]+\/)?(?:videos|v)\/(\d{1,15})/);
    if (v) return { kind: 'tw', ref: 'vod:' + v[1], title: '', thumb: null, channel: '', t: secs(url.searchParams.get('t')) };
    const c = url.pathname.match(/^\/([A-Za-z0-9_]{2,30})\/?$/);
    const reserved = ['directory', 'videos', 'settings', 'downloads', 'jobs', 'turbo', 'search', 'login', 'signup', 'p', 'subscriptions', 'inventory', 'wallet', 'drops'];
    if (c && !reserved.includes(c[1].toLowerCase())) {
      const login = c[1].toLowerCase();
      return { kind: 'tw', ref: 'live:' + login, title: login, thumb: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-640x360.jpg`, channel: login, t: 0 };
    }
    return null;
  }
  // RaiPlay (live channel or video) and La7 (episode)
  if (host === 'raiplay.it') {
    const d = url.pathname.match(/^\/dirette\/([a-z0-9]{2,20})\/?$/);
    if (d) return { kind: 'rai', ref: d[1], title: '', thumb: null, channel: 'RaiPlay', t: 0 };
    const pth = url.pathname.replace(/\.json$/, '.html');
    if (it7.validRef('raiv', pth)) {
      const v = await it7.raiVideo(pth.replace(/\.html$/, '.json')).catch(() => null);
      return { kind: 'raiv', ref: pth, title: v ? v.title : '', thumb: v ? v.thumb : null, channel: v ? v.channel : 'RaiPlay', t: 0 };
    }
    return null;
  }
  if (host === 'la7.it' || host === 'la7play.it') {
    const pth = url.pathname.replace(/\/$/, '');
    return it7.validRef('la7v', pth) ? { kind: 'la7v', ref: pth, title: '', thumb: null, channel: 'La7', t: 0 } : null;
  }
  // Pluto TV: channel or movie (the address contains the id)
  if (host === 'pluto.tv') {
    const pid = (url.pathname.match(/[a-f0-9]{24}/) || [])[0];
    if (!pid) return null;
    if (/\/live-tv\//.test(url.pathname)) return { kind: 'pl', ref: pid, title: '', thumb: `https://images.pluto.tv/channels/${pid}/featuredImage.jpg?w=640`, channel: 'Pluto TV', t: 0 };
    if (/\/movies\//.test(url.pathname)) return { kind: 'plv', ref: pid, title: '', thumb: `https://images.pluto.tv/episodes/${pid}/featuredImage.jpg?w=640`, channel: 'Pluto TV', t: 0 };
  }
  return null;
}

// ---------------------------------------------------------------- TVs on the network
// The server can drive several TVs at once: every TV has its own instance (createTv) with its own
// DLNA state, continuous stream, current video and periodic checks. The app picks the TV with the
// X-TV header; the TV asks for its streams with ?tv=<id> in the address.
// App/tvs.json: [{ id, desc, udn, name, label, model, host, smart, profile }]
//   label: name given in the app; smart: that TV's SmartTV mode; profile: the profile of the last
//   phone that connected to it or sent it something (suggested home and autoplay).
const TVS_FILE = path.join(__dirname, 'tvs.json');
let tvConfs = [];
try { tvConfs = JSON.parse(fs.readFileSync(TVS_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch { }
const saveTvs = () => fs.writeFileSync(TVS_FILE, JSON.stringify(tvConfs, null, 2));
const tvs = new Map();                                     // id -> instance
const logAll = log;

// DLNA description of a device: services (with their control addresses), name, identifier
async function readDesc(desc) {
  const r = await tvRequest(desc, { timeout: 5000 });
  const xml = r.text;
  const base = new URL(desc).origin;
  const services = {};
  for (const m of xml.matchAll(/<service>([\s\S]*?)<\/service>/g)) {
    const type = (m[1].match(/<serviceType>([^<]+)/) || [])[1] || '';
    const ctl = (m[1].match(/<controlURL>([^<]+)/) || [])[1] || '';
    const name = type.split(':')[3];
    if (name) services[name] = { type, url: new URL(ctl, base + '/').href };
  }
  return { base, services, host: new URL(desc).hostname, name: (xml.match(/<friendlyName>([^<]+)/) || [])[1] || 'TV',
    model: (xml.match(/<modelName>([^<]+)/) || [])[1] || '', udn: ((xml.match(/<UDN>([^<]+)/) || [])[1] || '').replace(/^uuid:/i, '') };
}
// TV discovery on the network (SSDP): DLNA TVs answer the "MediaRenderer" request.
// The request is sent from every network adapter of the PC.
function ssdpSearch(timeout = 3000) {
  const dgram = require('dgram');
  const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n');
  const nets = Object.values(os.networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal);
  const found = new Set();
  return new Promise(resolve => {
    const socks = nets.map(n => {
      const so = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      so.on('error', () => { try { so.close(); } catch { } });
      so.on('message', m => { const l = /^location:\s*(\S+)/im.exec(m.toString()); if (l) found.add(l[1]); });
      so.bind(0, n.address, () => { for (let k = 0; k < 2; k++) so.send(msg, 1900, '239.255.255.250', () => { }); });
      return so;
    });
    setTimeout(() => { for (const so of socks) { try { so.close(); } catch { } } resolve([...found]); }, timeout);
  });
}
const tvIdOf = d => (d.udn ? d.udn.replace(/[^A-Za-z0-9]/g, '').slice(-12) : d.host.replace(/\./g, '-')).toLowerCase();
// looks for TVs on the network, adds the new ones to the list and updates the address of the known ones
let searching = null;
function searchTvs() {
  if (searching) return searching;
  searching = (async () => {
    const locs = await ssdpSearch();
    const found = [];
    for (const loc of locs) {
      try {
        const d = await readDesc(loc);
        if (!d.services.AVTransport || !d.services.RenderingControl) continue;
        found.push(d.name);
        let c = tvConfs.find(x => (d.udn && x.udn === d.udn) || x.desc === loc);
        if (c) { if (c.desc !== loc) { log('TV', c.name, 'has a new address:', loc); c.desc = loc; c.host = d.host; const T = tvs.get(c.id); if (T) T.reset(); } c.udn = d.udn || c.udn; c.name = d.name; c.model = d.model; }
        else { c = { id: tvIdOf(d), desc: loc, udn: d.udn, name: d.name, model: d.model, host: d.host, smart: false, profile: null }; tvConfs.push(c); tvs.set(c.id, createTv(c)); log('TV found and added:', d.name, d.host); }
      } catch { /* not a TV, or not answering */ }
    }
    saveTvs();
    log(`TV search: ${found.length ? found.join(', ') : 'no DLNA TV found'}`);
    return found;
  })().finally(() => { searching = null; });
  return searching;
}
// a TV does not answer at its address: at most one search every 60 seconds
let refindAt = 0;
function refindTv() { if (Date.now() - refindAt > 60000) { refindAt = Date.now(); searchTvs().catch(() => { }); } }
// the TV a request is about: ?tv= (streams), X-TV header (app), the TV's own address, the one named
// in config.json ("tvName"), the first one
function tvFor(req, u) {
  const id = u.searchParams.get('tv') || req.headers['x-tv'];
  if (id && tvs.has(id)) return tvs.get(id);
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const byIp = tvConfs.find(c => c.host === ip);
  if (byIp) return tvs.get(byIp.id);
  const want = String(CONF.tvName || '').toLowerCase();
  const named = want && tvConfs.find(c => `${c.label || ''} ${c.name} ${c.model}`.toLowerCase().includes(want));
  return (named && tvs.get(named.id)) || tvs.values().next().value || null;
}
// address of the PC as seen by the TVs (or the first one on the network, if no TV is known yet)
const myIp = () => lanIpFor(tvConfs[0] ? tvConfs[0].host : '');

// the TV home per profile (cards from the profile's YouTube Home, the profile's hidden sources)
const homeAssetsBy = new Map();
function homeAssetsFor(pid) {
  const id = profileById(pid).id;
  if (!homeAssetsBy.has(id)) buildHomeAssets(id);
  return homeAssetsBy.get(id) || null;
}

function createTv(conf) {
const log = (...a) => logAll(`[${conf.label || conf.name || conf.id}]`, ...a);
const timers = [];
const every = (fn, ms) => { const h = setInterval(fn, ms); timers.push(h); return h; };
const homeArgsT = (o = {}) => homeArgs({ ...o, assets: homeAssetsFor(conf.profile) });
let lastOk = 0;
let active = null; // ffmpeg process running

async function handleStream(req, res, kind, ref, t) {
  log('TV', req.method, req.url, JSON.stringify(req.headers));
  const sock = req.socket;
  const isLive = (kind === 'tw' && ref.startsWith('live:')) || kind === 'pl';
  const npt = isLive ? null : parseNpt(req.headers['timeseekrange.dlna.org']);
  let extra = '';
  if (npt != null) {
    const dur = now && now.duration ? Math.max(0, now.duration - t) : 0;
    extra = `TimeSeekRange.dlna.org: npt=${npt.toFixed(3)}-${dur ? dur.toFixed(3) + '/' + dur.toFixed(3) : '*'}\r\n`;
    t += npt;
  }
  if (req.method === 'HEAD') { sock.end(streamHeaders(extra)); return; }
  if (active) { try { active.kill('SIGKILL'); } catch { } }
  let closed = false, current = null, headersSent = false;
  const stop = () => { closed = true; if (current) try { current.kill('SIGKILL'); } catch { } };
  sock.on('close', stop);
  sock.on('error', stop);

  let liveRestarts = 0;
  for (let attempt = 1; attempt <= 3 && !closed; attempt++) {
    let args;
    try {
      if (attempt === 3 && kind === 'yt') memo.delete('res:' + ref); // last attempt: fresh URLs
      args = await buildFfmpeg(kind, ref, t);
    } catch (e) { log('stream error', e.message, e.stderr || ''); break; }
    if (closed) return;
    const ff = spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    current = active = ff;
    let err = '', gotData = false;
    ff.stderr.on('data', d => { err = (err + d).slice(-1000); });
    ff.stdout.once('data', () => {
      gotData = true;
      if (!headersSent) { sock.write(streamHeaders(extra)); headersSent = true; }
    });
    ff.stdout.pipe(sock, { end: false });
    const code = await new Promise(r => ff.on('close', r));
    if (active === ff) active = null;
    log('ffmpeg end', `attempt ${attempt}`, code, gotData ? 'data sent' : 'no data', err.trim().slice(-300));
    if (closed) break;                              // the TV closed the connection
    if (gotData && isLive && liveRestarts < 30) {
      // live stream interrupted (e.g. stream change during an ad): restart immediately
      // with a fresh address, keeping on writing to the same connection
      liveRestarts++; attempt = 0; memo.delete('res:' + ref);
      log('live: restarting conversion', liveRestarts);
      continue;
    }
    if (gotData) break;                            // finished normally
    await new Promise(r => setTimeout(r, 1000));    // failed immediately: retry
  }
  if (!headersSent && !sock.destroyed) sock.end('HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n');
  else sock.end();
}


let tv = null; // { base, services: {AVTransport, RenderingControl} , name } (read from conf.desc)
async function tvInfo() {
  if (tv) return tv;
  try { tv = await readDesc(conf.desc); }
  catch (e) { refindTv(conf); throw e; }        // new address? look for the TV on the network
  return tv;
}
async function soap(service, action, args = {}) {
  const t = await tvInfo();
  const s = t.services[service];
  if (!s) throw new Error(`service ${service} not available`);
  const body = Object.entries({ InstanceID: 0, ...args }).map(([k, v]) => `<${k}>${xmlEsc(v)}</${k}>`).join('');
  const env = `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${s.type}">${body}</u:${action}></s:Body></s:Envelope>`;
  const r = await tvRequest(s.url, {
    method: 'POST', body: env,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${s.type}#${action}"` },
  });
  lastOk = Date.now();
  const text = r.text;
  if (r.status < 200 || r.status >= 300) throw new Error(`${action}: HTTP ${r.status} ${(text.match(/<errorDescription>([^<]*)/) || [])[1] || ''}`);
  const out = {};
  for (const m of text.matchAll(/<(\w+)>([^<]*)<\/\1>/g)) out[m[1]] = m[2];
  return out;
}

let now = null; // what the TV is playing: { kind, ref, title, thumb, duration, offset, channel }

async function playOnTv(item, t = 0) {
  const info = await tvInfo();
  const ip = lanIpFor(info.host);
  let title = item.title, duration = item.duration || 0, live = false;
  if (item.kind === 'yt') {
    const r = await resolveYt(item.ref);
    title = title || r.title; duration = r.duration || duration;
  } else if (item.kind === 'tw') {
    const r = await resolveTw(item.ref);
    title = title || r.title; duration = r.duration; live = r.live; if (live) t = 0;
  } else if (item.kind === 'pl') {
    duration = 0; live = true; t = 0;
  } else if (item.kind === 'plv') {
    duration = (await resolvePluto(item.ref, true)).duration || item.duration || 0;
  } else {
    const p = await probe(safeLibPath(item.ref)); duration = p.duration;
  }
  const refEnc = item.kind === 'yt' ? item.ref : Buffer.from(item.ref, 'utf8').toString('base64url');
  const url = `http://${ip}:${PORT}/stream/${item.kind}/${refEnc}.mpg?tv=${conf.id}&t=${Math.floor(t)}&n=${Date.now() % 100000}`;
  const meta = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">` +
    `<item id="revivetv" parentID="0" restricted="1"><dc:title>${xmlEsc(title)}</dc:title><upnp:class>object.item.videoItem</upnp:class>` +
    `<res protocolInfo="http-get:*:video/mpeg:${DLNA_FEATURES}"${duration ? ` duration="${hms(duration - t)}.000"` : ''}>${xmlEsc(url)}</res></item></DIDL-Lite>`;
  lastAction = Date.now();
  try { await soap('AVTransport', 'Stop'); } catch { /* already stopped */ }
  await soap('AVTransport', 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: meta });
  await soap('AVTransport', 'Play', { Speed: 1 });
  now = { pid: item.pid || conf.profile, kind: item.kind, ref: item.ref, title, thumb: item.thumb || null, channel: item.channel || '', duration, offset: t, live, started: Date.now() };
  log('play', item.kind, item.ref, 't=' + t);
  return now;
}

async function tvStatus() {
  const [ti, pi, vol] = await Promise.all([
    soap('AVTransport', 'GetTransportInfo'),
    soap('AVTransport', 'GetPositionInfo').catch(() => ({})),
    soap('RenderingControl', 'GetVolume', { Channel: 'Master' }).catch(() => ({})),
  ]);
  const rel = parseHms(pi.RelTime);
  return {
    tv: (await tvInfo()).name, volume: vol.CurrentVolume != null ? Number(vol.CurrentVolume) : null,
    // with the "fake" pause the TV keeps receiving the stream, but for the app the video is paused
    state: session.splicer && session.paused && ti.CurrentTransportState === 'PLAYING' ? 'PAUSED_PLAYBACK' : ti.CurrentTransportState,
    now: session.splicer ? sessionNow() : now && { ...now, position: now.offset + rel },
  };
}


// SponsorBlock segment skip: the piece on air ends at the start of the segment; a few seconds
// earlier the piece restarting from the end of the segment is prepared, and the Splicer attaches it as soon as
// the first one has finished (same stream, no pause on the TV).
every(() => {
  const it = session.item, sp = session.splicer;
  if (!it || !sp || !it.skip || it.skipQueued || session.paused || session.loading) return;
  if (sessionPosition() < it.skip.at - 10) return;
  it.skipQueued = true;
  const id = session.reqId;
  const { skip } = it;
  log(`SponsorBlock: skip ${fmtT(skip.at)} -> ${fmtT(skip.to)} (${skip.cat}) being prepared`);
  withProfile(it.pid, () => itemArgs(it, skip.to, { next: it.next || null, skipped: skip.cat })).then(b => {
    if (id !== session.reqId || sp !== session.splicer || session.item !== it) return;
    const full = { ...it, duration: b.duration, next: b.next || null, skip: b.skip, chapters: b.chapters, segments: b.segments, tracks: b.tracks, skipQueued: false };
    sp.setNext(b.args, { kind: 'item', item: full, t: b.t }, { afterCurrent: true });
  }).catch(e => log('SponsorBlock: skip not prepared', e.message));
}, 1000);

const session = {
  splicer: null,   // continuous stream connected to the TV
  item: null,      // video on air { ...item, t0, at, duration, live }
  loading: null,   // video requested, being prepared
  pending: null,   // video requested when the stream was not connected yet
  reqId: 0, lastKind: null, closedAt: 0,
};
let lastAction = 0;          // last command we sent to the TV (play/stop/connection)
let tvWasOff = false;

// connects the TV to the continuous stream (only needed at the start or if the TV stopped)
async function pushSessionToTv() {
  const info = await tvInfo();
  const url = `http://${lanIpFor(info.host)}:${PORT}/stream/session.mpg?tv=${conf.id}&n=${Date.now() % 100000}`;
  const meta = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">` +
    `<item id="revivetv-session" parentID="0" restricted="1"><dc:title>ReviveTV</dc:title><upnp:class>object.item.videoItem</upnp:class>` +
    `<res protocolInfo="http-get:*:video/mpeg:${DLNA_FEATURES}">${xmlEsc(url)}</res></item></DIDL-Lite>`;
  lastAction = Date.now();
  try { await soap('AVTransport', 'Stop'); } catch { }
  await soap('AVTransport', 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: meta });
  await soap('AVTransport', 'Play', { Speed: 1 });
  now = null;
  log('SmartTV: TV connected to the continuous stream');
}

function sessionPosition() {
  const it = session.item, sp = session.splicer;
  if (!it || !sp) return 0;
  return it.t0 + Math.max(0, sp.tvPosition() - it.at);
}

// status for the app (same format as "now")
function sessionNow() {
  if (!session.splicer) return null;
  const sp = session.splicer, it = session.item;
  if (session.paused) {
    const p = session.paused, x = p.item;
    return { kind: x.kind, ref: x.ref, title: x.title, thumb: x.thumb, channel: x.channel, duration: x.duration, live: x.live, paused: true, position: p.pos, offset: 0, started: 0 };
  }
  const showing = it && sp.tvPosition() >= it.at;   // is the TV already showing the video?
  const ld = session.loading || (it && !showing ? it : null);
  if (ld) return { kind: ld.kind, ref: ld.ref, title: ld.title, thumb: ld.thumb, channel: ld.channel, loading: true, duration: ld.duration || 0, live: !!ld.live, position: ld.t0 || 0, offset: 0, started: Date.now() };
  if (!it) return { kind: 'idle', ref: 'home', title: 'Home', live: true, duration: 0, position: 0, offset: 0, started: 0 };
  return { kind: it.kind, ref: it.ref, title: it.title, thumb: it.thumb, channel: it.channel, duration: it.duration, live: it.live, position: sessionPosition(), offset: 0, started: 0,
    chapters: it.chapters && it.chapters.length ? it.chapters : undefined, segments: it.segments && it.segments.length ? it.segments : undefined, tracks: it.tracks || undefined,
    next: it.next && !session.cancelNext ? { kind: it.next.kind, title: it.next.title, thumb: it.next.thumb, channel: it.next.channel } : null };
}

// "Fake" pause: the stream to the TV does not stop. The video is frozen at the next GOP start
// and the pause screen built from the last frame sent is shown.
async function sessionPause() {
  const sp = session.splicer, it = session.item;
  if (!sp || !it || session.paused) return;
  const id = ++session.reqId;
  session.paused = { item: it, pos: sessionPosition(), shown: false };
  sp.dropQueued(); it.skipQueued = false;            // a pending SponsorBlock skip is recomputed on resume
  const held = await sp.hold();
  if (id !== session.reqId || sp !== session.splicer) return;
  const pos = it.live ? 0 : it.t0 + Math.max(0, held.videoSec - it.at);
  session.paused.pos = pos;
  const t0 = Date.now();
  const frames = await extractFrame(sp.lastGop());
  let args;
  try { args = await pauseArgs(it, frames, pos); } catch (e) { log('pause graphics', e.message); args = null; }
  if (id !== session.reqId || sp !== session.splicer) return;
  if (!args) { sessionResume().catch(() => goHome()); return; }
  sp.setNext(args, { kind: 'pause', item: it, pos });
  log(`SmartTV: pause at ${fmtT(pos)}${frames ? '' : ' (without frame)'} prepared in ${Date.now() - t0} ms`);
}

async function sessionResume() {
  const p = session.paused;
  if (!p) return;
  session.paused = null;
  log(`SmartTV: resume from ${fmtT(p.pos)}`);
  await sessionPlay(p.item, p.item.live ? 0 : p.pos, false, { resume: true, next: p.item.next || null });
}

function goHome() {
  session.loading = null; session.paused = null; session.reqId++;
  if (session.splicer) session.splicer.setNext(homeArgsT(), { kind: 'home' });
}

// starts a video in the continuous stream: first the "coming up" card, then the video as soon as it is ready
function sessionPlay(item, t = 0, withCard = true, opts = {}) {
  if (!item.pid) item = { ...item, pid: conf.profile };          // e.g. autoplay: the TV's profile
  return withProfile(item.pid, () => sessionPlayIn(item, t, withCard, opts));
}
async function sessionPlayIn(item, t = 0, withCard = true, opts = {}) {
  const id = ++session.reqId;
  session.paused = null;
  if (!session.splicer) {                     // TV not connected yet: connect it, the video will start right after
    session.pending = { item, t, opts };
    await pushSessionToTv();
    return { pending: true };
  }
  const sp = session.splicer;
  const t0 = Date.now();
  session.loading = { ...item, t0: t };
  log('SmartTV: request', item.kind, item.ref, 't=' + Math.round(t));
  // "coming up" card and video lookup in parallel: the card goes on air only if the video
  // is not ready yet
  let itemReady = false;
  const cardP = withCard ? cardArgs(item).then(card => {
    if (card && !itemReady && id === session.reqId && sp === session.splicer) {
      sp.setNext(card, { kind: 'card', item }); log(`SmartTV: card ready in ${Date.now() - t0} ms`);
    }
  }).catch(e => log('card error', e.message)) : null;
  let built;
  try { built = await itemArgs(item, t, opts); }
  catch (e) { if (id === session.reqId) goHome(); throw e; }
  itemReady = true;
  if (id !== session.reqId || sp !== session.splicer) return { superseded: true };
  const full = { ...item, title: item.title || built.title, duration: built.duration, live: built.live, next: built.next || null,
    skip: built.skip, chapters: built.chapters, segments: built.segments, tracks: built.tracks, skipQueued: false };
  t = built.t != null ? built.t : t;
  session.loading = { ...full, t0: t };
  sp.setNext(built.args, { kind: 'item', item: full, t, requestedAt: t0 });
  log(`SmartTV: video ready to start in ${Date.now() - t0} ms`, item.kind, item.ref);
  if (cardP) cardP.catch(() => { });
  return { ok: true };
}

// point of the video on air (or paused) to resume from if the TV reconnects. It must be read BEFORE
// the stream closes: afterwards the TV position starts again from zero and the video would restart
// from the beginning of the current piece instead of from where it was.
const resumePos = () => session.paused ? session.paused.pos : session.item && !session.item.live && session.splicer ? sessionPosition() : null;

function attachSession(req) {
  const sock = req.socket;
  if (session.splicer) { session.lastPos = resumePos(); const old = session.splicer; session.splicer = null; old.close('reconnection'); }
  sock.write(streamHeaders());
  const sp = new Splicer(sock, { ffmpeg: FFMPEG, log, leadSec: 2.5, initialLeadSec: 12 });
  session.splicer = sp;
  sp.on('switched', (tag, at) => {
    if (sp !== session.splicer) return;
    if (tag.kind === 'item') { session.item = { ...tag.item, t0: tag.t, at }; session.loading = null; }
    else if (tag.kind === 'home') session.item = null;
    const lead = sp.sentSec() - sp.tvPosition();
    log('SmartTV: on air', tag.kind, tag.item ? tag.item.ref : '', `from stream second ${at.toFixed(1)}`,
      tag.requestedAt ? `(${Date.now() - tag.requestedAt} ms after the request, on the TV in ~${Math.max(0, lead).toFixed(1)} s)` : '');
  });
  sp.on('ended', tag => {
    if (sp !== session.splicer) return;
    if (tag.kind === 'item' && tag.item.live && !tag.retried) {        // live stream interrupted: retry
      withProfile(tag.item.pid, () => itemArgs(tag.item, 0)).then(b => { if (sp === session.splicer) sp.setNext(b.args, { ...tag, retried: true }); }).catch(() => goHome());
      return;
    }
    if (tag.kind === 'item' && tag.item.skip) {                         // end of a piece before a skipped segment
      if (sp.next) return;                                              // the continuation is already being prepared
      const it = tag.item;
      log('SponsorBlock: continuation not ready, starting it now');
      sessionPlay({ ...it, skip: null }, it.skip.to, false, { next: it.next || null, skipped: it.skip.cat }).catch(e => { log('skip', e.message); goHome(); });
      return;
    }
    if (tag.kind === 'item') finishProgress(tag.item);                  // finished: out of "Continue watching"
    if (tag.kind === 'item' && tag.item.next && !session.cancelNext) {   // autoplay
      const n = tag.item.next;
      log('SmartTV: video finished, starting the next one:', n.kind, n.ref);
      sessionPlay(n, 0, true, {}).catch(e => { log('next', e.message); goHome(); });
      return;
    }
    if (tag.kind === 'item') log('SmartTV: video finished, back to home');
    goHome();
  });
  sp.on('failed', tag => {
    if (sp !== session.splicer || !tag) return;
    if (tag.kind === 'item' && !tag.retried) {                         // e.g. expired URL: resolve again
      memo.delete('res:' + tag.item.ref);
      withProfile(tag.item.pid, () => itemArgs(tag.item, tag.t)).then(b => { if (sp === session.splicer) sp.setNext(b.args, { ...tag, retried: true }); }).catch(() => goHome());
    } else if (tag.kind === 'pause') {                                  // pause screen failed: resume
      sessionResume().catch(() => goHome());
    } else if (tag.kind === 'item' || tag.kind === 'home') goHome();
  });
  sp.on('closed', reason => {
    if (session.splicer === sp) {
      session.lastPos = resumePos();
      session.splicer = null; session.closedAt = Date.now();
      session.lastKind = session.item ? 'item' : 'home';
      log('SmartTV: stream closed (' + reason + '), on air was:', session.lastKind);
    }
  });
  // what to send: video requested before the connection, current video (resumes where it was) or home
  if (session.pending) { const p = session.pending; session.pending = null; sessionPlay(p.item, p.t, true, p.opts || {}).catch(e => log('start', e.message)); }
  else if (session.loading) { const l = session.loading; sessionPlay(l, l.t0 || 0, true).catch(e => log('start', e.message)); }
  else if (session.item && !session.item.live) {
    const it = session.item, at = session.lastPos != null ? session.lastPos : it.t0 || 0;
    log(`SmartTV: the TV reconnected, resuming the video from ${fmtT(at)}`);
    sessionPlay(it, at, false).catch(() => goHome());
  }
  else if (session.item) sessionPlay(session.item, 0, false).catch(() => goHome());
  else sp.setNext(homeArgsT(), { kind: 'home' });
}


every(async () => {
  try {
    if (session.splicer) {
      if (session.paused) recordProgress(session.paused.item, session.paused.pos);
      else if (session.item && !session.loading) recordProgress(session.item, sessionPosition());
    } else if (now && !now.live && VOD_KINDS.includes(now.kind)) {       // TV mode
      const pi = await soap('AVTransport', 'GetPositionInfo');
      recordProgress(now, now.offset + parseHms(pi.RelTime));
    }
  } catch { /* TV not reachable */ }
}, 10000);

// TV position for the splicer (how far ahead to send) and for the app
every(async () => {
  const sp = session.splicer;
  if (!sp) return;
  try {
    const [ti, pi] = await Promise.all([soap('AVTransport', 'GetTransportInfo'), soap('AVTransport', 'GetPositionInfo')]);
    if (sp === session.splicer) sp.setTv(parseHms(pi.RelTime), ti.CurrentTransportState === 'PLAYING');
  } catch { /* TV temporarily unreachable */ }
}, 1000);

async function setSmart(on) {
  conf.smart = !!on; saveTvs();
  log('mode', on ? 'SmartTV' : 'TV');
  try {
    if (on) {
      const st = (await soap('AVTransport', 'GetTransportInfo')).CurrentTransportState;
      if (st === 'STOPPED' || st === 'NO_MEDIA_PRESENT') await pushSessionToTv();
    } else if (session.splicer) {
      // back to the classic system: a video being played continues where it was, otherwise TV
      const it = session.item, pos = sessionPosition();
      const sp = session.splicer; session.splicer = null; session.item = null; session.loading = null; sp.close('TV mode');
      lastAction = Date.now();
      if (it) await playOnTv({ ...it }, it.live ? 0 : pos);
      else await soap('AVTransport', 'Stop').catch(() => { });
    }
  } catch (e) { log('mode change, TV not reachable:', e.message); }
}

// Every 4 seconds, in SmartTV mode: if the TV stopped, reconnect it to the continuous stream.
// If it stopped while showing the home screen, it was the TV remote: go back to TV mode.
let watching = false;
every(async () => {
  if (!conf.smart || watching || session.splicer || Date.now() - lastAction < 20000) return;
  watching = true;
  try {
    let st;
    try { st = (await soap('AVTransport', 'GetTransportInfo')).CurrentTransportState; }
    catch { tvWasOff = true; return; }
    if (st === 'STOPPED' || st === 'NO_MEDIA_PRESENT') {
      if (!tvWasOff && session.lastKind === 'home' && Date.now() - session.closedAt < 120000) {
        conf.smart = false; saveTvs(); session.lastKind = null;
        log('SmartTV: stopped with the TV remote on the home screen -> TV mode');
      } else {
        if (session.lastKind === 'item') session.item = null;     // after a stop on a video, restart from the home
        await pushSessionToTv();
      }
    }
    tvWasOff = false;
  } catch (e) { log('SmartTV error', e.message); }
  finally { watching = false; }
}, 4000);


// the TV changed address: read its description again
function reset() { tv = null; }
// subtitles of a library movie ready after the start: it resumes from the same point with them
function subReady(ref, subId) {
  const it = session.item;
  if (it && it.kind === 'file' && it.ref === ref && !session.paused && !session.loading && it.tracks && it.tracks.pendingSub === subId) {
    log('subtitles ready: adding them to the movie on air');
    sessionPlay(it, sessionPosition(), false, { resume: true, next: it.next || null }).catch(() => { });
  }
}
// the home on air is refreshed (new cards of the profile) without fading from black
function refreshHome(pid) {
  const sp = session.splicer;
  if (pid && profileById(conf.profile).id !== pid) return;
  if (sp && !session.item && !session.loading && !session.paused) sp.setNext(homeArgsT({ refresh: true }), { kind: 'home' });
}
// a phone connects to the TV (or changes profile): the home shows that profile right away
function useProfile(pid) {
  pid = profileById(pid).id;
  if (conf.profile === pid) return false;
  conf.profile = pid; saveTvs();
  log('TV profile:', profileById(pid).name);
  if (homeAssetsBy.has(pid)) refreshHome(); else buildHomeAssets(pid);
  return true;
}
// playback asked by the app (or by "Share"): the TV remembers the profile
async function play(item, t = 0, n) {
  if (conf.profile !== item.pid) { conf.profile = item.pid; saveTvs(); buildHomeAssets(item.pid); }
  session.cancelNext = false;
  if (conf.smart) return sessionPlay(item, t, true, n !== undefined ? { next: n } : {});   // continuous stream
  return playOnTv(item, t);
}
async function control(b) {
      switch (b.action) {
        case 'pause':
          if (session.splicer && session.item && !session.loading) { await sessionPause(); break; }  // pause with a screen
          await soap('AVTransport', 'Pause'); break;
        case 'resume':
          if (session.splicer && session.paused) { await sessionResume(); break; }
          await soap('AVTransport', 'Play', { Speed: 1 }); break;
        case 'stop':
          if (conf.smart) { if (session.splicer) goHome(); else await pushSessionToTv(); break; } // SmartTV: back to home
          lastAction = Date.now(); await soap('AVTransport', 'Stop'); now = null; if (active) active.kill('SIGKILL'); break;
        case 'seek': {
          if (session.splicer) {                       // continuous stream: only the source changes
            const it = session.item;
            if (!it) return [409, { error: 'nothing playing' }];
            if (it.live) return [409, { error: 'cannot seek in a live stream' }];
            let t = b.to != null ? Number(b.to) : sessionPosition() + Number(b.delta || 0);
            t = Math.max(0, it.duration ? Math.min(t, it.duration - 5) : t);
            await sessionPlay(it, t, false, { next: it.next || null });
            break;
          }
          if (!now) return [409, { error: 'nothing playing' }];
          if (now.live) return [409, { error: 'cannot seek in a live stream' }];
          const st = await tvStatus();
          let t = b.to != null ? Number(b.to) : (st.now ? st.now.position : 0) + Number(b.delta || 0);
          t = Math.max(0, now.duration ? Math.min(t, now.duration - 5) : t);
          await playOnTv({ ...now }, t);
          break;
        }
        case 'volume': await soap('RenderingControl', 'SetVolume', { Channel: 'Master', DesiredVolume: Math.max(0, Math.min(100, Math.round(Number(b.value) || 0))) }); break;
        case 'tracks': {                               // audio or subtitle change: restarts from the same point
          const it = session.item;
          if (!session.splicer || !it || !it.tracks) return [409, { error: 'nothing playing' }];
          const nx = { ...it };
          if (typeof b.audio === 'string' && it.tracks.audio.some(x => x.id === b.audio)) nx.audio = b.audio;
          if (typeof b.sub === 'string' && (b.sub === 'off' || it.tracks.subs.some(x => x.id === b.sub))) {
            nx.sub = b.sub;
            if (it.kind === 'yt') {                      // YouTube: the chosen language also applies to the next videos
              const r = memo.get('res:' + it.ref); const s = r && r.v && (r.v.subs || []).find(x => x.id === b.sub);
              const pr = P(it.pid); pr.settings.subLang = b.sub === 'off' ? null : s ? s.lang : pr.settings.subLang; pr.saveSettings();
            }
          }
          await sessionPlay(nx, it.live ? 0 : sessionPosition(), false, { resume: true, next: it.next || null });
          break;
        }
        case 'chapter': {                              // next (dir 1) or previous (dir -1) chapter
          const it = session.item;
          if (!session.splicer || !it || !it.chapters || !it.chapters.length) return [409, { error: 'no chapters' }];
          const pos = sessionPosition(), ch = it.chapters;
          let to;
          if (Number(b.dir) < 0) {
            const cur = chapterAt(ch, pos);
            const i = cur ? ch.indexOf(cur) : 0;
            to = cur && pos - cur.start > 4 ? cur.start : (ch[Math.max(0, i - 1)] || ch[0]).start;
          } else {
            const n = ch.find(c => c.start > pos + 1);
            if (!n) return [409, { error: 'this is the last chapter' }];
            to = n.start;
          }
          await sessionPlay(it, to, false, { next: it.next || null });
          break;
        }
        case 'cancelNext': {                           // cancels "up next": no autoplay
          session.cancelNext = true;
          const it = session.item;
          // the "Up next" card is already drawn into the video: resume from the same point without it
          if (session.splicer && it && it.next) await sessionPlay({ ...it, next: null }, sessionPosition(), false, { resume: true, noNext: true });
          break;
        }
        case 'playNext': {                             // "watch it now"
          const it = session.item;
          if (session.splicer && it && it.next) await sessionPlay(it.next, 0, true, {});
          break;
        }
        default: return [400, { error: 'action' }];
      }
      return [200, { ok: true }];
}
const online = () => Date.now() - lastOk < 15000;
function destroy() { for (const h of timers) clearInterval(h); if (session.splicer) session.splicer.close('TV removed'); if (active) try { active.kill('SIGKILL'); } catch { } }
return { conf, log, handleStream, attachSession, tvStatus, setSmart, play, control, refreshHome, useProfile, reset, subReady, destroy, online, soap };
}

// list for the app: who answers right now (a quick request to every TV)
async function tvList() {
  const list = await Promise.all(tvConfs.map(async c => {
    const T = tvs.get(c.id);
    let online = T.online();
    if (!online) online = await Promise.race([T.soap('AVTransport', 'GetTransportInfo').then(() => true, () => false), new Promise(r => setTimeout(() => r(false), 2500))]);
    return { id: c.id, name: c.label || c.name, device: c.name, model: c.model, host: c.host, smart: c.smart, profile: c.profile ? profileById(c.profile).name : null, online };
  }));
  return { tvs: list };
}

// deleted profile: its folder (accounts, history) goes to the Windows Recycle Bin
async function deleteProfile(pr) {
  const st = profState.get(pr.id);
  if (st) { st.acc.close(); profState.delete(pr.id); }
  profiles = profiles.filter(x => x !== pr); saveProfiles();
  for (const c of tvConfs) if (c.profile === pr.id) { c.profile = null; const T = tvs.get(c.id); if (T) T.refreshHome(); }
  saveTvs(); homeAssetsBy.delete(pr.id);
  const dir = path.join(PROFILES_DIR, pr.id);
  try {
    await run('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${dir.replace(/'/g, "''")}', 'OnlyErrorDialogs', 'SendToRecycleBin')`], 60000);
    log('profile deleted:', pr.name, pr.id, '(folder in the Recycle Bin)');
  } catch (e) {
    try { fs.renameSync(dir, path.join(PROFILES_DIR, `_deleted-${pr.id}-${Date.now()}`)); } catch { }
    log('profile deleted:', pr.name, pr.id, '(folder renamed:', e.message + ')');
  }
}

// first start with several TVs: the TV used until now (config.json "tv", or the one found last
// time) and its SmartTV mode go into App/tvs.json; then the network search adds the others
if (!tvConfs.length && TV_DESC) {
  try {
    const host = new URL(TV_DESC).hostname;
    tvConfs = [{ id: host.replace(/\./g, '-'), desc: TV_DESC, udn: '', name: 'TV', model: '', host, smart: !!settings.smart, profile: null }];
    log('TV: list created with the TV used until now', host);
  } catch (e) { log('TV: invalid address in config.json', TV_DESC); }
}
// a TV address set in config.json is always in the list
if (TV_DESC && !tvConfs.some(c => c.desc === TV_DESC)) {
  try { const host = new URL(TV_DESC).hostname; tvConfs.push({ id: host.replace(/\./g, '-'), desc: TV_DESC, udn: '', name: 'TV', model: '', host, smart: false, profile: null }); } catch { }
}
if ('smart' in settings) { delete settings.smart; saveSettings(); }
saveTvs();
for (const c of tvConfs) tvs.set(c.id, createTv(c));
// real name, model and identifier (if the TV is on); then a search for other TVs on the network
setTimeout(async () => {
  for (const c of tvConfs) { try { const d = await readDesc(c.desc); c.name = d.name; c.model = d.model; c.udn = d.udn || c.udn; } catch { } }
  saveTvs();
  searchTvs().catch(e => log('TV search', e.message));
}, 3000);

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, max = 1e5) {
  return new Promise((resolve) => { let b = ''; req.on('data', d => { b += d; if (b.length > max) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); });
}

// every request runs in the profile picked by the phone (X-Profile) and is about the TV it picked (X-TV)
function handler(req, res) {
  const pid = req.headers['x-profile'] || new URL(req.url, 'http://x').searchParams.get('profile');
  return withProfile(pid, () => handlerIn(req, res));
}
async function handlerIn(req, res) {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const T = tvFor(req, u);
  try {
    // the local certificate authority to install on the phone (public part only)
    if (p === '/ca.crt') {
      const f = path.join(CERTS, 'ca.crt');
      if (!fs.existsSync(f)) return send(res, 404, { error: 'certificate not created' });
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Disposition': 'attachment; filename="ReviveTV-CA.crt"' });
      return fs.createReadStream(f).pipe(res);
    }
    if (p === '/install') {
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(PUBLIC, 'install.html')).pipe(res);
    }
    if (p === '/api/info') return send(res, 200, { ip: T ? lanIpFor(T.conf.host) : myIp(), http: PORT, https: httpsOn ? HTTPS_PORT : null });
    // stream for the TV
    if (p === '/stream/session.mpg') {                // SmartTV continuous stream
      if (!T) return send(res, 404, { error: 'TV' });
      T.log('TV', req.method, req.url, JSON.stringify(req.headers));
      if (req.method === 'HEAD') { req.socket.end(streamHeaders()); return; }
      return T.attachSession(req);
    }
    let m = p.match(/^\/stream\/(yt|file|tw|pl|plv)\/([^/]+)\.mpg$/);
    if (m) {
      const ref = m[1] === 'yt' ? m[2] : Buffer.from(m[2], 'base64url').toString('utf8');
      if (m[1] === 'yt' && !/^[\w-]{11}$/.test(ref)) return send(res, 400, { error: 'id' });
      if (m[1] === 'tw' && !TW_REF.test(ref)) return send(res, 400, { error: 'id' });
      if ((m[1] === 'pl' || m[1] === 'plv') && !PL_ID.test(ref)) return send(res, 400, { error: 'id' });
      if (!T) return send(res, 404, { error: 'TV' });
      return T.handleStream(req, res, m[1], ref, Math.max(0, parseInt(u.searchParams.get('t') || '0', 10) || 0));
    }

    // app API
    if (p === '/api/home') { const h = await getHome(); if (T && T.conf.smart) prefetch(h.items, 4); return send(res, 200, h); }
    if (p === '/api/channels') return send(res, 200, await getChannels());
    if (p === '/api/channel') { const c = await getChannel(u.searchParams.get('url') || ''); if (T && T.conf.smart) prefetch(c.items, 3); return send(res, 200, c); }
    if (p === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim().slice(0, 120);
      const found = q ? await search(q) : [];
      if (T && T.conf.smart) prefetch(found, 3);
      return send(res, 200, found);
    }
    if (p === '/api/library') return send(res, 200, listLibrary(u.searchParams.get('path') || ''));
    if (p === '/api/twitch/live') return send(res, 200, await twitchLive());
    if (p === '/api/twitch/follows') return send(res, 200, await twitchFollows());
    // accounts (connected through the dedicated Edge profile, see accounts.js)
    if (p === '/api/account') return send(res, 200, P().acc.status());
    if (req.method === 'POST' && p === '/api/account/login') {
      const b = await readBody(req);
      return send(res, 200, P().acc.openLogin(b.service === 'twitch' ? 'twitch' : 'youtube'));
    }
    if (req.method === 'POST' && p === '/api/account/refresh') return send(res, 200, await P().acc.refresh());
    if (req.method === 'POST' && p === '/api/account/logout') {
      const b = await readBody(req);
      return send(res, 200, await P().acc.logout(b.service === 'twitch' ? 'twitch' : 'youtube'));
    }
    // weather on the TV home screen: city chosen in the app settings
    if (p === '/api/weather') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        const city = String(b.city || '').trim().slice(0, 80);
        if (!city) { delete settings.weatherLoc; saveSettings(); memo.delete('weather'); rebuildHomes(); return send(res, 200, { loc: null, now: null }); }
        settings.weatherLoc = await geocodeCity(city); saveSettings();
        memo.delete('weather'); rebuildHomes();
      }
      return send(res, 200, { loc: settings.weatherLoc || null, now: await weatherNow().catch(() => null) });
    }
    // RaiPlay and La7
    if (p === '/api/rai/live') return send(res, 200, await it7.raiLive());
    if (p === '/api/rai/home') return send(res, 200, await it7.raiHome());
    if (p === '/api/rai/program') {
      const path_ = u.searchParams.get('path') || '';
      if (!it7.RAIPROG_REF.test(path_)) return send(res, 400, { error: 'programme' });
      const pr = await it7.raiProgram(path_);
      const set = u.searchParams.get('set') || (pr.sets[0] && pr.sets[0].path) || '';
      const items = set && /^\/programmi\/[\w%./-]+\.json$/.test(set) ? await it7.raiSet(set) : pr.first ? [await it7.raiVideo(pr.first)].filter(Boolean) : [];
      return send(res, 200, { ...pr, set, items });
    }
    if (p === '/api/la7/home') return send(res, 200, await it7.la7Home());
    if (p === '/api/la7/program') {
      const slug = u.searchParams.get('slug') || '';
      if (!it7.LA7_PROGRAMS.some(x => x[0] === slug)) return send(res, 400, { error: 'programme' });
      return send(res, 200, { title: it7.LA7_PROGRAMS.find(x => x[0] === slug)[1], items: await it7.la7Program(slug) });
    }
    if (p === '/api/pluto') return send(res, 200, await plutoChannels());
    if (p === '/api/pluto/vod') return send(res, 200, await plutoVodCatalog());
    if (p === '/api/pluto/search') {
      const q = (u.searchParams.get('q') || '').trim().slice(0, 80);
      return send(res, 200, q ? await plutoSearch(q) : []);
    }
    if (p === '/api/pluto/series') {
      const id = u.searchParams.get('id') || '';
      if (!PL_ID.test(id)) return send(res, 400, { error: 'id' });
      return send(res, 200, await plutoSeries(id));
    }
    // video sources shown or hidden in the app (and on the TV home screen)
    if (p === '/api/sources') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        P().settings.hidden = (Array.isArray(b.hidden) ? b.hidden : []).filter(x => SOURCE_TABS.includes(x));
        P().saveSettings(); buildHomeAssets(P().id);
      }
      return send(res, 200, { hidden: P().settings.hidden || [] });
    }
    if (p === '/api/feed') {
      const hid = P().settings.hidden || [];
      const sections = (await feed()).filter(s => !hid.includes(s.tab));
      const cont = P().history.filter(h => !hid.includes(KIND_TAB[h.kind])).slice(0, 20).map(h => ({ ...h, progress: h.duration ? h.position / h.duration : 0 }));
      if (T && T.conf.smart) prefetch((sections.find(s => s.id === 'yt') || { items: [] }).items, 3);
      return send(res, 200, { continue: cont, sections });
    }
    if (req.method === 'POST' && p === '/api/history/remove') {
      const b = await readBody(req);
      P().history = P().history.filter(h => h.key !== b.key); P().saveHistory();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/twitch/search') {
      const q = (u.searchParams.get('q') || '').trim().slice(0, 80);
      return send(res, 200, q ? await twitchSearch(q) : []);
    }
    if (p === '/api/twitch/channel') {
      const login = u.searchParams.get('login') || '';
      if (!/^[A-Za-z0-9_]{2,30}$/.test(login)) return send(res, 400, { error: 'channel' });
      return send(res, 200, await twitchChannel(login));
    }
    // TVs on the network: list (with who answers), search, rename, removal
    if (p === '/api/tvs') return send(res, 200, await tvList());
    if (req.method === 'POST' && p === '/api/tvs/search') { await searchTvs(); return send(res, 200, await tvList()); }
    if (req.method === 'POST' && p === '/api/tvs/forget') {
      const b = await readBody(req);
      const c = tvConfs.find(x => x.id === b.id);
      if (!c) return send(res, 404, { error: 'TV' });
      if (tvConfs.length === 1) return send(res, 409, { error: 'it is the only TV' });
      tvs.get(c.id).destroy(); tvs.delete(c.id); tvConfs = tvConfs.filter(x => x !== c); saveTvs();
      log('TV removed from the list:', c.name, c.host);
      return send(res, 200, await tvList());
    }
    if (req.method === 'POST' && p === '/api/tvs/rename') {
      const b = await readBody(req);
      const c = tvConfs.find(x => x.id === b.id);
      if (!c) return send(res, 404, { error: 'TV' });
      c.label = String(b.name || '').trim().slice(0, 30) || undefined; saveTvs();
      return send(res, 200, await tvList());
    }
    // profiles
    if (p === '/api/profiles') return send(res, 200, { profiles, colors: PROFILE_COLORS, current: P().id });
    if (p === '/api/profiles/photo' && req.method === 'GET') {
      const f = profilePhoto(profileById(u.searchParams.get('id')));
      if (!f) return send(res, 404, { error: 'photo' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=31536000, immutable' });
      return fs.createReadStream(f).pipe(res);
    }
    if (req.method === 'POST' && p.startsWith('/api/profiles/')) {
      const b = await readBody(req, p === '/api/profiles/photo' ? 1e6 : 1e5);
      const name = String(b.name || '').trim().slice(0, 24);
      const color = PROFILE_COLORS.includes(b.color) ? b.color : null;
      if (p === '/api/profiles/create') {
        if (!name) return send(res, 400, { error: 'name' });
        const id = 'p' + crypto.randomBytes(4).toString('hex');
        profiles.push({ id, name, color: color || PROFILE_COLORS[profiles.length % PROFILE_COLORS.length] }); saveProfiles();
        loadProfile(id); log('profile created:', name, id);
        return send(res, 200, { profiles, colors: PROFILE_COLORS, current: id });
      }
      const pr = profiles.find(x => x.id === b.id);
      if (!pr) return send(res, 404, { error: 'profile' });
      if (p === '/api/profiles/photo') {     // photo already cropped and resized by the phone (square JPEG)
        const f = path.join(PROFILES_DIR, pr.id, 'photo.jpg');
        if (b.data) {
          const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data));
          const buf = m && Buffer.from(m[1], 'base64');
          if (!buf || buf.length < 500 || buf[0] !== 0xFF || buf[1] !== 0xD8) return send(res, 400, { error: 'invalid image' });
          fs.writeFileSync(f, buf); pr.photo = Date.now();
        } else { try { fs.unlinkSync(f); } catch { } delete pr.photo; }
        saveProfiles(); if (homeAssetsBy.has(pr.id)) buildHomeAssets(pr.id);
        return send(res, 200, { profiles, colors: PROFILE_COLORS, current: pr.id });
      }
      if (p === '/api/profiles/update') {
        if (name) pr.name = name;
        if (color) pr.color = color;
        saveProfiles(); if (homeAssetsBy.has(pr.id)) buildHomeAssets(pr.id);
        return send(res, 200, { profiles, colors: PROFILE_COLORS, current: pr.id });
      }
      if (p === '/api/profiles/delete') {
        if (profiles.length === 1) return send(res, 409, { error: 'it is the only profile' });
        await deleteProfile(pr);
        return send(res, 200, { profiles, colors: PROFILE_COLORS, current: profiles[0].id });
      }
      return send(res, 400, { error: 'action' });
    }
    // everything below needs a TV (the app pages and images do not)
    if (!T && p.startsWith('/api/')) return send(res, 503, { error: 'no TV: search for TVs on the network in the settings' });
    if (req.method === 'POST' && p === '/api/tvs/connect') { T.useProfile(P().id); return send(res, 200, { ok: true }); }
    if (p === '/api/status') {
      try { return send(res, 200, { ...(await T.tvStatus()), smart: T.conf.smart, tvId: T.conf.id }); }
      catch (e) { return send(res, 503, { error: e.message, smart: T.conf.smart, tvId: T.conf.id }); }
    }
    if (p === '/api/mode') {
      if (req.method === 'POST') { const b = await readBody(req); await T.setSmart(!!b.smart); }
      return send(res, 200, { smart: T.conf.smart });
    }
    if (req.method === 'POST' && p === '/api/play') {
      const b = await readBody(req);
      if (b.kind === 'yt' && !/^[\w-]{11}$/.test(b.ref || '')) return send(res, 400, { error: 'invalid id' });
      if (b.kind === 'file') safeLibPath(b.ref);
      if (b.kind === 'tw' && !TW_REF.test(b.ref || '')) return send(res, 400, { error: 'invalid id' });
      if ((b.kind === 'pl' || b.kind === 'plv') && !PL_ID.test(b.ref || '')) return send(res, 400, { error: 'invalid id' });
      if (WEB_KINDS.includes(b.kind) && !it7.validRef(b.kind, b.ref)) return send(res, 400, { error: 'invalid address' });
      if (WEB_KINDS.includes(b.kind) && !T.conf.smart) return send(res, 409, { error: 'RaiPlay and La7 only work in SmartTV mode' });
      if (!['yt', 'file', 'tw', 'pl', 'plv', ...WEB_KINDS].includes(b.kind)) return send(res, 400, { error: 'type' });
      const item = { pid: P().id, kind: b.kind, ref: b.ref, title: b.title || '', thumb: b.thumb || null, channel: b.channel || '', duration: b.duration || 0, viewers: b.viewers || 0 };
      // "up next" given by the app (the following item in the list it was picked from)
      const n = b.next && ['yt', 'file', 'tw', 'plv', 'raiv', 'la7v'].includes(b.next.kind) && typeof b.next.ref === 'string' && !(b.next.kind === 'tw' && !TW_REF.test(b.next.ref)) && !(b.next.kind === 'plv' && !PL_ID.test(b.next.ref))
        && !(WEB_KINDS.includes(b.next.kind) && !it7.validRef(b.next.kind, b.next.ref))
        ? { kind: b.next.kind, ref: b.next.ref, title: b.next.title || '', thumb: b.next.thumb || null, channel: b.next.channel || '', duration: b.next.duration || 0 } : undefined;
      if (n && n.kind === 'file') safeLibPath(n.ref);
      return send(res, 200, await T.play(item, b.t || 0, n));
    }
    // "Share" from the phone: a YouTube, Twitch or Pluto link starts right away on the TV
    if (p === '/share') {                          // target of the Android Share menu: handled by the app
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(PUBLIC, 'index.html')).pipe(res);
    }
    if (p === '/api/share') {                      // POST {url|text|title} from the app or an iPhone Shortcut; GET ?url=
      const b = req.method === 'POST' ? await readBody(req) : Object.fromEntries(u.searchParams);
      const item = await sharedItem([b.url, b.text, b.title].filter(x => typeof x === 'string').join(' '));
      if (!item) return send(res, 400, { error: 'Link not recognised: works with YouTube, Twitch, Pluto TV, RaiPlay and La7' });
      log('Share:', item.kind, item.ref);
      const t = item.t || 0; delete item.t;
      item.pid = P().id;
      await T.play(item, t);
      return send(res, 200, { ok: true, title: item.title || item.ref, kind: item.kind });
    }
    if (req.method === 'POST' && p === '/api/control') {
      const [code, body] = await T.control(await readBody(req));
      return send(res, code, body);
    }

    // library images
    if (p === '/thumb') {
      const f = await thumbFor(safeLibPath(u.searchParams.get('p') || ''));
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' });
      return fs.createReadStream(f).pipe(res);
    }
    if (p === '/poster') {
      const f = safeLibPath(u.searchParams.get('p') || '');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' });
      return fs.createReadStream(f).pipe(res);
    }

    // static files
    const file = path.join(PUBLIC, p === '/' ? 'index.html' : path.normalize(p).replace(/^([\\/])+/, ''));
    if (file.startsWith(PUBLIC) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    log('error', req.method, req.url, e.message, e.stderr || '');
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
  }
}

// when the accounts' cookies change, Home, subscriptions and followed channels are read again
accounts.init({ log, onChange: pid => { for (const k of ['home', 'subs', 'feed', 'tw:follows']) memo.delete(pid + ':' + k); buildHomeAssets(pid); } });

let httpsOn = false;
function start() {
  if (CONF_ERR) log('WARNING: App/config.json is not valid JSON, using the defaults:', CONF_ERR);
  http.createServer(handler).listen(PORT, '0.0.0.0', () => {
    log(`listening on port ${PORT} (app: http://${myIp()}:${PORT}/)`);
    getHome().then(() => { suggTick = 0; updateIdleTexts(); }).catch(e => log('home error', e.message));
  });
  try {
    const key = fs.readFileSync(path.join(CERTS, 'server.key'));
    const cert = fs.readFileSync(path.join(CERTS, 'server.crt'));
    https.createServer({ key, cert }, handler).listen(HTTPS_PORT, '0.0.0.0', () => {
      httpsOn = true;
      log(`HTTPS on port ${HTTPS_PORT} (installable app: https://${myIp()}:${HTTPS_PORT}/)`);
    });
  } catch (e) {
    log('HTTPS not active (run App\\Create-Certificate.ps1):', e.message);
  }
}

// node App/server.js --find-tv : looks for TVs on the network, adds them to App/tvs.json and prints the result (used by Install.ps1)
if (process.argv.includes('--find-tv')) {
  searchTvs().then(names => {
    const list = tvConfs.filter(c => names.includes(c.name));
    if (!list.length) { console.log('NONE no DLNA TV found'); process.exit(1); }
    console.log('FOUND ' + list.map(c => `${c.name}${c.model ? ' | ' + c.model : ''} | ${c.host}`).join(', ')); process.exit(0);
  }).catch(e => { console.log('NONE ' + e.message); process.exit(1); });
} else start();
