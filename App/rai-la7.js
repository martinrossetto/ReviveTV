// RaiPlay and La7 (Italian TV): public catalogues (Rai live channels, RaiPlay on demand, "Rivedi La7" replays).
// Videos are then opened with yt-dlp (see resolveWeb in server.js). No DRM: whatever is protected
// (DRM movies and dramas, La7's live channel) cannot be sent to the TV and is left out.
'use strict';
const RAI = 'https://www.raiplay.it';
const LA7 = 'https://www.la7.it';

const raiThumb = p => !p ? null : /^https?:/.test(p) ? p : `${RAI}/cropgd/640x360${p}`;
const hmsSec = s => { const m = String(s || '').match(/^(\d+):(\d+):(\d+)$/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0; };
const hasDrm = x => { const d = x && x.rights_management && x.rights_management.rights && x.rights_management.rights.drm; return !!(d && Object.keys(d).length); };
const isoDur = s => { const m = String(s || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/); return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0; };
// accepted references (also from the app): paths of the official pages
const RAIV_REF = /^\/video\/[\w%./-]+\.html$/;
const RAIPROG_REF = /^\/programmi\/[\w%./-]+\.json$/;
const LA7_REF = /^\/[\w-]+\/(?:puntate|video|rivedila7)\/[\w-]+$/;
const RAI_LIVE = /^[a-z0-9]{2,20}$/;

module.exports = function ({ cached, log }) {
  async function getJson(url) {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`${new URL(url).hostname} ${r.status}`);
    return r.json();
  }

  function raiItem(x) {
    if (!x || hasDrm(x)) return null;      // ("login_required" does not prevent playback: ignored)
    const im = x.images || {};
    const thumb = raiThumb(im.landscape || im.program_landscape || im.landscape43 || x.image);
    if (x.type === 'RaiPlay Video Item' && x.weblink && RAIV_REF.test(x.weblink)) {
      const prog = x.program_name || '';
      return { kind: 'raiv', ref: x.weblink, title: x.name || x.episode_title || '', channel: prog && prog !== x.name ? prog : 'RaiPlay',
        thumb, duration: hmsSec(x.duration) };
    }
    if (x.type === 'RaiPlay Programma Item' && x.path_id && RAIPROG_REF.test(x.path_id)) {
      return { kind: 'raiprog', ref: x.path_id, title: x.name || '', channel: 'RaiPlay', thumb, program: true };
    }
    return null;
  }

  // Rai live channels with the programme on air
  const raiLive = () => cached('rai:live', 60e3, async () => {
    const [d, on] = await Promise.all([getJson(`${RAI}/dirette.json`), getJson(`${RAI}/palinsesto/onAir.json`).catch(() => ({ on_air: [] }))]);
    const now = new Map((on.on_air || []).map(o => [o.channel, o.currentItem || {}]));
    return (d.contents || []).filter(c => c.weblink && !hasDrm(c)).map(c => {
      const slug = c.weblink.split('/').pop();
      const p = now.get(c.channel) || {};
      return { kind: 'rai', ref: slug, title: p.name || c.channel, channel: c.channel, live: true,
        thumb: raiThumb(p.image || (p.images && p.images.landscape)) || raiThumb(c.still_frame), logo: raiThumb(c.transparent_icon),
        sub: p.hour ? `since ${p.hour}` : '' };
    }).filter(c => RAI_LIVE.test(c.ref));
  });

  // RaiPlay showcase: rows of the home page (videos and programmes)
  const raiHome = () => cached('rai:home', 15 * 60e3, async () => {
    const j = await getJson(`${RAI}/index.json`);
    const rows = [];
    for (const b of j.contents || []) {
      if (!/Slider (Video |Chart )?Block|Hero Block/.test(b.type || '')) continue;
      const items = (b.contents || []).map(raiItem).filter(Boolean);
      if (items.length) rows.push({ name: b.name === 'Hero' ? 'Featured' : b.name, items: items.slice(0, 24) });
    }
    return rows;
  });

  // programme page: seasons/collections and the episodes of the first one
  const raiProgram = (p) => cached('rai:prog:' + p, 15 * 60e3, async () => {
    const j = await getJson(RAI + p);
    const info = j.program_info || {};
    const sets = [];
    for (const b of j.blocks || []) for (const s of b.sets || []) if (s.path_id) sets.push({ name: (b.sets.length > 1 || !s.name) ? `${b.name}${s.name ? ' · ' + s.name : ''}` : s.name, path: s.path_id });
    const first = j.first_item_path && /\.json$/.test(j.first_item_path) ? j.first_item_path : null;
    return { title: info.name || j.name || '', desc: info.vanity || info.description || '', thumb: raiThumb(info.images && info.images.landscape), sets, first };
  });
  const raiSet = (p) => cached('rai:set:' + p, 15 * 60e3, async () => {
    const j = await getJson(RAI + p);
    return (j.items || []).map(raiItem).filter(Boolean);
  });
  // programme without collections (e.g. a movie): its only video
  const raiVideo = (p) => cached('rai:video:' + p, 15 * 60e3, async () => raiItem({ ...(await getJson(RAI + p)), type: 'RaiPlay Video Item' }));

  // structured data (schema.org) in La7 pages: the "itemListElement" lists
  function ldLists(html) {
    const out = [];
    let i = 0;
    while ((i = html.indexOf('"itemListElement":[', i)) >= 0) {
      const s = html.indexOf('[', i); let depth = 0, inStr = false, k = s;
      for (; k < html.length; k++) {
        const c = html[k];
        if (inStr) { if (c === '\\') k++; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true; else if (c === '[' || c === '{') depth++; else if (c === ']' || c === '}') { if (--depth === 0) break; }
      }
      try { out.push(...JSON.parse(html.slice(s, k + 1))); } catch { }
      i = k + 1;
    }
    return out.map(x => x && x.item).filter(Boolean);
  }
  const la7Img = u => u ? u.replace(/\/scena-1280x720\.webp$/, '/scena-640x360.jpg').replace(/\.webp$/, '.jpg') : null;
  const la7Ref = u => { try { const p = new URL(u).pathname.replace(/\/$/, ''); return LA7_REF.test(p) ? p : null; } catch { return null; } };
  async function la7Page(url) {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error('la7 ' + r.status);
    return ldLists(await r.text());
  }
  const LA7_PROGRAMS = [['otto-e-mezzo', 'Otto e mezzo'], ['piazzapulita', 'Piazzapulita'], ['dimartedi', 'DiMartedì'], ['propagandalive', 'Propaganda Live'],
    ['in-onda', 'In Onda'], ['laria-che-tira', "L'aria che tira"], ['tagada', 'Tagadà'], ['omnibus', 'Omnibus'], ['coffee-break', 'Coffee Break'],
    ['tgla7', 'Tg La7'], ['atlantide', 'Atlantide'], ['una-giornata-particolare', 'Una giornata particolare'], ['la-torre-di-babele', 'La torre di Babele']];
  // today's "Rivedi La7" (from the TV guide): what has already aired and can be watched again
  const la7Today = () => cached('la7:today', 10 * 60e3, async () => {
    const seen = new Set(), out = [];
    for (const ev of await la7Page(`${LA7}/rivedila7/0/LA7`)) {
      const w = ev.workFeatured || {}; const ref = ev['@type'] === 'BroadcastEvent' && la7Ref(w.url);
      if (!ref || seen.has(ref)) continue; seen.add(ref);
      const start = ev.startDate ? new Date(ev.startDate) : null;
      out.push({ kind: 'la7v', ref, title: (ev.name || '').replace(/\s+ST\.\s*\d+$/i, ''), channel: 'La7',
        sub: start ? 'at ' + start.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome' }) : '',
        thumb: la7Img(w.image && w.image.url), duration: isoDur(ev.duration) });
    }
    return out;
  });
  // latest episodes of a La7 programme
  const la7Program = (slug) => cached('la7:prog:' + slug, 15 * 60e3, async () => {
    if (!LA7_PROGRAMS.some(p => p[0] === slug)) throw new Error('programme');
    const name = LA7_PROGRAMS.find(p => p[0] === slug)[1];
    return (await la7Page(`${LA7}/${slug}/rivedila7`)).filter(e => e['@type'] === 'TVEpisode').map(e => {
      const ref = la7Ref(e.url); if (!ref) return null;
      const [t, d] = String(e.name || '').split(/\s+-\s+(?=Puntata del)/);
      return { kind: 'la7v', ref, title: t || e.name, channel: name, sub: d || '', thumb: la7Img(e.image && e.image.url), duration: isoDur(e.duration) };
    }).filter(Boolean);
  });
  // La7 showcase: today + the latest episode of the main programmes
  const la7Home = () => cached('la7:home', 15 * 60e3, async () => {
    const [today, ...progs] = await Promise.all([la7Today().catch(() => []), ...LA7_PROGRAMS.map(([s]) => la7Program(s).catch(() => []))]);
    const latest = progs.map((eps, i) => eps[0] ? { ...eps[0], program: LA7_PROGRAMS[i][0], channel: LA7_PROGRAMS[i][1] } : null).filter(Boolean);
    return { today, programs: latest };
  });

  // address of the official page to give to yt-dlp
  function pageUrl(kind, ref) {
    if (kind === 'rai' && RAI_LIVE.test(ref)) return `${RAI}/dirette/${ref}`;
    if (kind === 'raiv' && RAIV_REF.test(ref)) return RAI + ref;
    if (kind === 'la7v' && LA7_REF.test(ref)) return LA7 + ref;
    return null;
  }
  const validRef = (kind, ref) => !!pageUrl(kind, String(ref || ''));

  return { raiLive, raiHome, raiProgram, raiSet, raiVideo, la7Today, la7Program, la7Home, pageUrl, validRef, RAIPROG_REF, LA7_PROGRAMS };
};
