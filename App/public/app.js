'use strict';
const $ = s => document.querySelector(s);
const view = $('#view');

const ICON_PLAY = '<svg viewBox="0 0 24 24" class="fill"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" class="fill"><rect x="6" y="5" width="4.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.2"/></svg>';

// ------------------------------------------------------------ helpers
async function api(path, body) {
  // profile and TV picked on this phone (see "profiles and TVs" further down)
  const headers = { 'X-Profile': localStorage.getItem('profile') || '', 'X-TV': localStorage.getItem('tv') || '' };
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Error ${r.status}`);
  return j;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmt(sec) {
  if (sec == null || isNaN(sec)) return '';
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function views(n) {
  if (!n) return '';
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M views`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K views`;
  return `${n} views`;
}
function followers(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M subscribers`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K subscribers`;
  return `${n} subscribers`;
}
let toastTimer;
function toast(msg, err) {
  const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, err ? 5000 : 2500);
}
function skeleton(n = 6) {
  return `<div class="grid skeleton">${Array.from({ length: n }, () => '<div><div class="thumb"></div><div class="line"></div><div class="line short"></div></div>').join('')}</div>`;
}
function empty(title, text) { return `<div class="empty"><b>${esc(title)}</b>${esc(text || '')}</div>`; }

// ------------------------------------------------------------ navigation
const state = { tab: 'home', stack: [], items: new Map(), now: null, tvState: null, lastQuery: '', lastResults: null, hidden: [] };

// video sources that can be hidden (Settings): tab, name, colour, description
const SOURCES_UI = [['youtube', 'YouTube', 'yt', 'Recommended, subscriptions, search'], ['twitch', 'Twitch', 'tw', 'Live streams and videos'],
  ['pluto', 'Pluto TV', 'pl', 'Free channels and movies'], ['tv', 'RaiPlay and La7', 'tv', 'Italian live TV and catch-up'], ['library', 'Library', 'lib', 'Your movies on the PC']];
function applySources(hidden) {
  state.hidden = hidden || [];
  document.querySelectorAll('.tabs button[data-tab]').forEach(b => { b.hidden = state.hidden.includes(b.dataset.tab); });
  const cur = state.stack[state.stack.length - 1];
  if (state.hidden.includes(state.tab) && !(cur && cur.name === 'settings')) goTab('home');
}

function setHeader(title, canBack) {
  $('#title').textContent = title;
  $('#back').hidden = !canBack;
  $('#searchForm').hidden = true;      // search now lives inside the YouTube and Pluto sections
}
// switches to a bottom bar tab (e.g. from "See all" on Home)
function goTab(tab, route) {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x.dataset.tab === tab));
  state.tab = tab;
  state.stack = [{ name: tab }];
  if (route) state.stack.push(route);
  render(); window.scrollTo(0, 0);
}

// ------------------------------------------------------------ generic cards (all sources)
const SRC = { yt: ['YouTube', 'yt'], tw: ['Twitch', 'tw'], pl: ['Pluto TV', 'pl'], plv: ['Pluto TV', 'pl'], pls: ['Pluto TV', 'pl'], file: ['Library', 'lib'],
  rai: ['RaiPlay', 'rai'], raiv: ['RaiPlay', 'rai'], raiprog: ['RaiPlay', 'rai'], la7v: ['La7', 'la7'] };
function mediaCard(v, { cont = false, src = true } = {}) {
  const key = `${v.kind}:${v.ref}`;
  state.items.set(key, v);
  const playing = state.now && state.now.kind === v.kind && state.now.ref === v.ref;
  const badge = v.live ? `<span class="live-badge">${v.kind === 'pl' || v.kind === 'rai' ? 'ON AIR' : 'LIVE'}${v.viewers ? ' · ' + compact(v.viewers) : ''}</span>`
    : v.kind === 'pls' ? '<span class="badge">Series</span>' : v.kind === 'raiprog' ? '<span class="badge">Show</span>' : v.duration ? `<span class="badge">${fmt(v.duration)}</span>` : '';
  const [label, cls] = SRC[v.kind] || SRC.file;
  return `<div class="card" role="button" tabindex="0" data-play="${esc(key)}">
    <div class="thumb">${v.thumb ? `<img src="${esc(v.thumb)}" alt="" loading="lazy">` : ''}
      ${v.logo ? `<img class="ch-logo" src="${esc(v.logo)}" alt="" loading="lazy">` : ''}${badge}
      ${playing ? '<span class="playing-badge">On TV</span>' : ''}
      ${cont ? `<button class="card-x" data-remove="${esc(v.key)}" aria-label="Remove">×</button><div class="progress"><i style="width:${Math.round((v.progress || 0) * 100)}%"></i></div>` : ''}</div>
    <div class="meta"><div><div class="t">${esc(v.title)}</div>
      <div class="s">${src ? `<span class="src src-${cls}">${label}</span>` : ''}${esc(v.channel || '')}${v.sub ? ' · ' + esc(v.sub) : ''}${cont ? ` · ${fmt(v.position)} of ${fmt(v.duration)}` : ''}</div></div></div></div>`;
}
function row(title, items, opts = {}) {
  if (!items || !items.length) return '';
  return `<section class="row-sec"><div class="row-head"><h3>${esc(title)}</h3>${opts.tab ? `<button class="see-all" data-gotab="${opts.tab}">See all</button>` : ''}</div>
    <div class="row">${items.map(v => mediaCard(v, opts)).join('')}</div></section>`;
}
const VOD = ['yt', 'file', 'tw', 'plv', 'raiv', 'la7v'];
function toPlayItem(v) {
  return v && { kind: v.kind, ref: v.ref, title: v.title, thumb: v.thumb, channel: v.channel, duration: v.duration, viewers: v.viewers };
}
function bindPlay(root) {
  root.querySelectorAll('[data-gotab]').forEach(b => b.onclick = () => goTab(b.dataset.gotab));
  root.querySelectorAll('[data-remove]').forEach(b => b.onclick = async (ev) => {
    ev.stopPropagation();
    b.closest('.card').remove();
    await api('/api/history/remove', { key: b.dataset.remove }).catch(() => { });
  });
  root.querySelectorAll('[data-play]').forEach(el => el.onclick = () => {
    const v = state.items.get(el.dataset.play);
    if (!v) return;
    if (v.kind === 'pls') { state.plSeason = 0; go({ name: 'plseries', id: v.ref, title: v.title }); return; }
    if (v.kind === 'raiprog') { go({ name: 'raiprog', path: v.ref, title: v.title }); return; }
    const next = VOD.includes(v.kind) && !v.live ? nextFrom(el, 'data-play', n => { const x = state.items.get(n.dataset.play); return x && VOD.includes(x.kind) && !x.live ? toPlayItem(x) : null; }) : null;
    play({ ...toPlayItem(v), t: v.position ? Math.max(0, v.position - 3) : 0, next });
  });
}
function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}
function searchBox(id, placeholder, value) {
  return `<form class="chan-filter" id="${id}"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
    <input type="search" placeholder="${esc(placeholder)}" autocomplete="off" enterkeyhint="search" value="${esc(value || '')}"></form>`;
}

function go(route, push = true) {
  if (push) state.stack.push(route); else state.stack = [route];
  render();
}
$('#back').onclick = () => { if (state.stack.length > 1) { state.stack.pop(); render(); } };
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  state.tab = b.dataset.tab;
  go({ name: b.dataset.tab }, false);
  window.scrollTo(0, 0);
});

async function render() {
  const r = state.stack[state.stack.length - 1];
  const canBack = state.stack.length > 1;
  const token = Symbol(); render.token = token;
  const stale = () => render.token !== token;
  try {
    if (r.name === 'home') {                       // general Home: all sources
      setHeader(greeting(), canBack); view.innerHTML = skeleton(3);
      const d = await api('/api/feed'); if (stale()) return;
      view.innerHTML = row('Continue watching', d.continue, { cont: true }) +
        d.sections.map(s => row(s.title, s.items, { tab: s.tab })).join('') ||
        empty('Nothing to show', 'The sources did not answer: try again shortly.');
      bindPlay(view);
      return;
    } else if (r.name === 'youtube') {             // YouTube: search, your channels, recommended
      setHeader('YouTube', canBack);
      view.innerHTML = searchBox('ytForm', 'Search YouTube', '') + '<div id="ytSubs"></div><div id="ytHome">' + skeleton(4) + '</div>';
      $('#ytForm').onsubmit = (e) => { e.preventDefault(); const q = e.target.querySelector('input').value.trim(); if (q) go({ name: 'ytsearch', q }); };
      api('/api/channels').then(list => {
        if (stale() || !list.length) return;
        $('#ytSubs').innerHTML = `<section class="row-sec"><div class="row-head"><h3>Your channels</h3><button class="see-all" id="allSubs">All (${list.length})</button></div>
          <div class="avatars">${list.slice(0, 24).map((c, i) => `<button class="av-item" data-sub="${i}">${c.avatar ? `<img src="${esc(c.avatar)}" alt="" loading="lazy">` : `<span class="ph">${esc((c.title || '?')[0])}</span>`}<span>${esc(c.title)}</span></button>`).join('')}</div></section>`;
        $('#allSubs').onclick = () => go({ name: 'channels' });
        $('#ytSubs').querySelectorAll('[data-sub]').forEach(b => b.onclick = () => { const c = list[b.dataset.sub]; go({ name: 'channel', url: c.url, title: c.title }); });
      }).catch(() => { });
      const d = await api('/api/home'); if (stale()) return;
      $('#ytHome').innerHTML = `<h3 class="section-title">Recommended for you</h3>` + (d.items.length ? grid(d.items) : empty('No recommendations', 'Connect your YouTube account in Settings for a personal Home.'));
    } else if (r.name === 'ytsearch') {
      setHeader(`“${r.q}”`, canBack); view.innerHTML = skeleton();
      const res = await api('/api/search?q=' + encodeURIComponent(r.q)); if (stale()) return;
      view.innerHTML = res.length ? grid(res) : empty('No results');
    } else if (r.name === 'channels') {
      setHeader('Channels', canBack); view.innerHTML = skeleton(3);
      const list = await api('/api/channels'); if (stale()) return;
      if (!list.length) { view.innerHTML = empty('No channels', 'Connect your YouTube account in Settings to see your subscriptions.'); return; }
      view.innerHTML = `<div class="chan-filter"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
          <input id="chanFilter" type="search" placeholder="Filter ${list.length} channels" autocomplete="off" value="${esc(state.chanFilter || '')}"></div>
        <div class="chan-list" id="chanList"></div>`;
      const draw = () => {
        const q = (state.chanFilter || '').toLowerCase().trim();
        const shown = list.map((c, i) => [c, i]).filter(([c]) => !q || c.title.toLowerCase().includes(q));
        $('#chanList').innerHTML = shown.length ? shown.map(([c, i]) => `
          <button class="chan" data-chan="${i}">
            ${c.avatar ? `<img src="${esc(c.avatar)}" alt="" loading="lazy">` : `<div class="ph">${esc((c.title || '?')[0])}</div>`}
            <div><b>${esc(c.title)}</b><span>${c.followers ? followers(c.followers) : c.latest ? 'Latest: ' + esc(c.latest.title) : ''}</span></div>
          </button>`).join('') : empty('No channels found');
        $('#chanList').querySelectorAll('[data-chan]').forEach(b => b.onclick = () => { const c = list[b.dataset.chan]; go({ name: 'channel', url: c.url, title: c.title }); });
      };
      $('#chanFilter').oninput = (e) => { state.chanFilter = e.target.value; draw(); };
      draw();
    } else if (r.name === 'channel') {
      setHeader(r.title || 'Channel', canBack); view.innerHTML = skeleton();
      const d = await api('/api/channel?url=' + encodeURIComponent(r.url)); if (stale()) return;
      setHeader(d.title || r.title || 'Channel', canBack);
      view.innerHTML = (d.avatar ? `<div class="chan-head"><img src="${esc(d.avatar)}" alt=""><div><b>${esc(d.title)}</b></div></div>` : '') +
        (d.items.length ? grid(d.items, true) : empty('No videos'));
    } else if (r.name === 'settings') {             // accounts and settings
      setHeader('Settings', canBack);
      const draw = async () => {
        const a = await api('/api/account'); if (stale()) return;
        const card = (svc, name, st, sub) => `<div class="acc-card">
          <div class="acc-head"><span class="src src-${svc === 'youtube' ? 'yt' : 'tw'}">${name}</span>
            <b>${st.connected ? 'Connected' + (st.login ? ' as ' + esc(st.login) : '') : 'Not connected'}</b></div>
          <div class="acc-btns">
            <button class="btn primary" data-login="${svc}">${st.connected ? 'Reconnect' : 'Connect'}</button>
            ${st.connected ? `<button class="btn" data-logout="${svc}">Disconnect</button>` : ''}
          </div></div>`;
        const me = curProfile();
        view.innerHTML = `<h3 class="section-title">Profiles</h3>
          <div class="src-list">${prof.list.map(p => `<button class="src-row pf-row" data-pedit="${p.id}">${avatar(p)}<span class="n">${esc(p.name)}</span><span class="d">${me && p.id === me.id ? 'on this phone' : ''}</span><span class="go">Edit</span></button>`).join('')}
            <button class="src-row pf-row" data-padd><span class="avatar add">+</span><span class="n">Add profile</span></button></div>
          <h3 class="section-title with-act">TV ${TV_SEARCH_BTN}</h3><div id="tvBox"></div>
          <h3 class="section-title">Accounts${me && prof.list.length > 1 ? ' of ' + esc(me.name) : ''}</h3>
          ${a.loginOpen ? `<div class="notice">An Edge window is open on the PC: sign in to your account and then <b>close it</b>. The cookies will be read automatically.</div>` : ''}
          ${card('youtube', 'YouTube', a.youtube, 'Recommended videos, subscriptions and your personal Home.')}
          ${card('twitch', 'Twitch', a.twitch, 'Channels you follow and subscriber-only content.')}
          <button class="btn" id="accRefresh" ${a.refreshing ? 'disabled' : ''}>${a.refreshing ? 'Refreshing…' : 'Refresh now'}</button>
          <h3 class="section-title">Video sources</h3>
          <div class="src-list" id="srcList">${SOURCES_UI.map(([tab, name, cls, desc]) =>
            `<button class="src-row${state.hidden.includes(tab) ? '' : ' on'}" data-src="${tab}"><span class="src src-${cls}">${name}</span><span class="d">${desc}</span><span class="sw"><i></i></span></button>`).join('')}</div>
          <h3 class="section-title">Weather on the TV</h3>
          <form class="chan-filter" id="wxForm"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
            <input id="wxInput" type="search" placeholder="City (e.g. London)" autocomplete="off" enterkeyhint="done"></form>
          <p class="muted small" id="wxNow"></p>
          <h3 class="section-title">Send a link to the TV</h3>
          <form class="chan-filter" id="shareForm"><svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>
            <input id="shareInput" type="url" placeholder="Paste a YouTube, Twitch or Pluto link" autocomplete="off" enterkeyhint="go"></form>
          <details class="muted small how"><summary>From the phone's Share menu</summary>
          <b>Android</b>: with the app installed, tap <b>Share</b> and pick <b>ReviveTV</b>.<br>
          <b>iPhone</b>: a Shortcut in the Share Sheet with <b>Get Contents of URL</b> on
          <code id="shareAddr">https://…/api/share</code> (POST, JSON with <code>url</code>).</details>`;
        view.querySelectorAll('[data-pedit]').forEach(b => b.onclick = () => editProfile(prof.list.find(p => p.id === b.dataset.pedit), () => { if (!stale()) draw(); }));
        view.querySelector('[data-padd]').onclick = () => editProfile(null, () => { if (!stale()) draw(); });
        tvPanel($('#tvBox'), null, view.querySelector('[data-tvsearch]'));
        $('#shareForm').onsubmit = async (e) => {
          e.preventDefault(); const v = $('#shareInput').value.trim(); if (!v) return;
          try { const r = await api('/api/share', { url: v }); toast(`Coming up on the TV: ${r.title}`); $('#shareInput').value = ''; setTimeout(poll, 1500); }
          catch (err) { toast(err.message, true); }
        };
        $('#srcList').querySelectorAll('[data-src]').forEach(b => b.onclick = async () => {
          const tab = b.dataset.src, off = b.classList.contains('on');
          const hidden = off ? [...state.hidden, tab] : state.hidden.filter(x => x !== tab);
          b.classList.toggle('on', !off);
          try { const r = await api('/api/sources', { hidden }); applySources(r.hidden); }
          catch (e) { b.classList.toggle('on', off); toast(e.message, true); }
        });
        const wxShow = w => {
          if (stale()) return;
          $('#wxInput').value = w.loc ? w.loc.name : '';
          $('#wxNow').textContent = w.now ? `Now in ${w.now.city}: ${Math.round(w.now.temp)}°, ${w.now.label.toLowerCase()} (high ${Math.round(w.now.max)}°, low ${Math.round(w.now.min)}°)` : '';
        };
        api('/api/weather').then(wxShow).catch(() => { });
        $('#wxForm').onsubmit = async (e) => {
          e.preventDefault(); $('#wxInput').blur();
          try { const w = await api('/api/weather', { city: $('#wxInput').value.trim() }); wxShow(w); toast(w.loc ? `Weather for ${w.loc.name}${w.loc.region ? ' (' + w.loc.region + ')' : ''}` : 'Weather removed'); }
          catch (err) { toast(err.message, true); }
        };
        api('/api/info').then(i => { $('#shareAddr').textContent = `${i.https ? 'https' : 'http'}://${i.ip}:${i.https || i.http}/api/share`; }).catch(() => { });
        view.querySelectorAll('[data-login]').forEach(b => b.onclick = async () => {
          try { await api('/api/account/login', { service: b.dataset.login }); toast('Sign-in window opened on the PC'); draw(); }
          catch (e) { toast(e.message, true); }
        });
        view.querySelectorAll('[data-logout]').forEach(b => b.onclick = async () => {
          if (!confirm('Disconnect this account from ReviveTV?')) return;
          try { await api('/api/account/logout', { service: b.dataset.logout }); toast('Account disconnected'); draw(); } catch (e) { toast(e.message, true); }
        });
        $('#accRefresh').onclick = async () => { $('#accRefresh').disabled = true; try { await api('/api/account/refresh', {}); toast('Accounts refreshed'); } catch (e) { toast(e.message, true); } draw(); };
        if (a.loginOpen || a.refreshing) setTimeout(() => { if (!stale()) draw(); }, 3000);   // wait for the window to be closed
      };
      await draw();
      return;
    } else if (r.name === 'twitch') {
      setHeader('Twitch', canBack);
      view.innerHTML = `<form class="chan-filter" id="twForm"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
          <input id="twInput" type="search" placeholder="Search for a streamer" autocomplete="off" enterkeyhint="search" value="${esc(state.twQuery || '')}"></form>
        <div id="twResults"></div><h3 class="section-title">Live now</h3><div id="twLive">${skeleton(4)}</div>`;
      $('#twForm').onsubmit = async (e) => {
        e.preventDefault(); const q = $('#twInput').value.trim(); state.twQuery = q; $('#twInput').blur();
        if (!q) { state.twResults = null; $('#twResults').innerHTML = ''; return; }
        $('#twResults').innerHTML = skeleton(2);
        try { state.twResults = await api('/api/twitch/search?q=' + encodeURIComponent(q)); drawTwResults(); }
        catch (err) { $('#twResults').innerHTML = empty('Search failed', err.message); }
      };
      if (state.twResults) drawTwResults();
      // followed channels (if the Twitch account is connected)
      api('/api/twitch/follows').then(f => {
        if (stale()) return;
        const box = document.createElement('div');
        box.innerHTML = (f.live.length ? `<h3 class="section-title">Live from channels you follow</h3>${twGrid(f.live)}` : '') +
          `<section class="row-sec"><div class="row-head"><h3>Channels you follow</h3></div><div class="avatars">${f.channels.map(c => `
            <button class="av-item" data-twch="${esc(c.login)}">${c.avatar ? `<img src="${esc(c.avatar)}" alt="" loading="lazy">` : `<span class="ph">${esc((c.title || '?')[0])}</span>`}<span>${c.live ? '<i class="dot-live"></i>' : ''}${esc(c.title)}</span></button>`).join('')}</div></section>`;
        $('#twResults').after(box);
        bindTw(box);
      }).catch(e => {
        if (stale() || !/not connected/.test(e.message)) return;
        const box = document.createElement('div');
        box.innerHTML = `<button class="notice link" id="twLink">Connect your Twitch account to see the channels you follow ›</button>`;
        $('#twResults').after(box);
        $('#twLink').onclick = () => go({ name: 'settings' });
      });
      const live = await api('/api/twitch/live'); if (stale()) return;
      $('#twLive').innerHTML = live.length ? twGrid(live) : empty('No live streams found');
      bindTw(view);
      return;
    } else if (r.name === 'twchannel') {
      setHeader(r.title || 'Twitch channel', canBack); view.innerHTML = skeleton(4);
      const d = await api('/api/twitch/channel?login=' + encodeURIComponent(r.login)); if (stale()) return;
      setHeader(d.title, canBack);
      view.innerHTML = `<div class="chan-head">${d.avatar ? `<img src="${esc(d.avatar)}" alt="">` : ''}<div><b>${esc(d.title)}</b>
          <div class="muted">${d.followers ? compact(d.followers) + ' followers' : ''}</div></div></div>` +
        (d.live ? `<h3 class="section-title">Live</h3>${twGrid([d.live], true)}` : '') +
        `<h3 class="section-title">Recent videos</h3>` + (d.videos.length ? twGrid(d.videos, true) : empty('No saved videos'));
      bindTw(view);
      return;
    } else if (r.name === 'pluto') {
      setHeader('Pluto TV', canBack);
      const mode = state.plutoMode || 'live';
      const seg = `<div class="seg2" id="plSeg"><button data-mode="live" class="${mode === 'live' ? 'on' : ''}">Live</button><button data-mode="vod" class="${mode === 'vod' ? 'on' : ''}">Movies and series</button></div>`;
      const bindSeg = () => $('#plSeg').querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { state.plutoMode = b.dataset.mode; render(); window.scrollTo(0, 0); });
      if (mode === 'vod') {                        // on demand: search + categories
        view.innerHTML = seg + searchBox('plForm', 'Search movies, series and channels', '') + skeleton(4);
        bindSeg();
        $('#plForm').onsubmit = (e) => { e.preventDefault(); const q = e.target.querySelector('input').value.trim(); if (q) go({ name: 'plsearch', q }); };
        const cats = await api('/api/pluto/vod'); if (stale()) return;
        view.querySelector('.skeleton').outerHTML = cats.map(c => row(c.name, c.items, { src: false })).join('');
        bindPlay(view);
        return;
      }
      view.innerHTML = seg + skeleton(4); bindSeg();
      const d = await api('/api/pluto'); if (stale()) return;
      const byId = new Map(d.channels.map(c => [c.ref, c]));
      const cats = [{ name: 'All', channels: d.channels.map(c => c.ref) }, ...d.categories];
      if (!cats.some(c => c.name === state.plutoCat)) state.plutoCat = cats[0].name;
      view.innerHTML = seg + `<div class="chips" id="plChips">${cats.map(c => `<button class="chip${c.name === state.plutoCat ? ' on' : ''}" data-cat="${esc(c.name)}">${esc(c.name)}</button>`).join('')}</div>
        <div id="plGrid"></div><p class="muted" style="margin:18px 2px">Free Pluto TV channels, with ads.</p>`;
      const draw = () => {
        const cat = cats.find(c => c.name === state.plutoCat) || cats[0];
        $('#plGrid').innerHTML = `<div class="grid">${cat.channels.map(id => byId.get(id)).filter(Boolean).map(c => {
          state.items.set('pl:' + c.ref, c);
          const playing = state.now && state.now.kind === 'pl' && state.now.ref === c.ref;
          const until = c.until ? new Date(c.until).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '';
          return `<div class="card" role="button" tabindex="0" data-pl="${esc(c.ref)}">
            <div class="thumb">${c.thumb ? `<img src="${esc(c.thumb)}" alt="" loading="lazy">` : ''}
              ${c.logo ? `<img class="ch-logo" src="${esc(c.logo)}" alt="" loading="lazy">` : ''}
              <span class="live-badge">${c.number}</span>${playing ? '<span class="playing-badge">On TV</span>' : ''}</div>
            <div class="meta"><div><div class="t">${esc(c.title)}</div><div class="s">${esc(c.channel)}${until ? ` · until ${until}` : ''}</div></div></div></div>`;
        }).join('')}</div>`;
        $('#plGrid').querySelectorAll('[data-pl]').forEach(el => el.onclick = () => {
          const c = state.items.get('pl:' + el.dataset.pl);
          play({ kind: 'pl', ref: c.ref, title: c.title, thumb: c.thumb, channel: c.channel });
        });
      };
      $('#plChips').querySelectorAll('[data-cat]').forEach(b => b.onclick = () => {
        state.plutoCat = b.dataset.cat;
        $('#plChips').querySelectorAll('.chip').forEach(x => x.classList.toggle('on', x === b));
        draw(); window.scrollTo({ top: 0, behavior: 'smooth' });
      });
      draw(); bindSeg();
      return;
    } else if (r.name === 'tv') {                 // Italian TV: Rai live channels, RaiPlay on demand, La7
      setHeader('TV', canBack);
      const mode = state.tvMode || 'live';
      const seg = `<div class="seg2 seg3" id="tvSeg">${[['live', 'Live'], ['rai', 'RaiPlay'], ['la7', 'La7']].map(([k, l]) =>
        `<button data-mode="${k}" class="${mode === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
      view.innerHTML = seg + skeleton(4);
      $('#tvSeg').querySelectorAll('[data-mode]').forEach(b => b.onclick = () => { state.tvMode = b.dataset.mode; render(); window.scrollTo(0, 0); });
      if (mode === 'live') {
        const ch = await api('/api/rai/live'); if (stale()) return;
        view.querySelector('.skeleton').outerHTML = `<div class="grid">${ch.map(c => mediaCard(c, { src: false })).join('')}</div>
          <p class="muted" style="margin:18px 2px">Rai channels live (available in Italy). La7's live stream is DRM-protected and cannot be sent to the TV: you will find its episodes under “La7”.</p>`;
      } else if (mode === 'rai') {
        const rows = await api('/api/rai/home'); if (stale()) return;
        view.querySelector('.skeleton').outerHTML = rows.map(x => row(x.name, x.items, { src: false })).join('') ||
          empty('RaiPlay is not responding', 'Try again shortly.');
      } else {
        const d = await api('/api/la7/home'); if (stale()) return;
        view.querySelector('.skeleton').outerHTML = row('Today on La7', d.today, { src: false }) +
          row('Latest episodes', d.programs, { src: false }) +
          `<section class="row-sec"><div class="row-head"><h3>Shows</h3></div><div class="chips wrap">${d.programs.map(x =>
            `<button class="chip" data-la7="${esc(x.program)}">${esc(x.channel)}</button>`).join('')}</div></section>`;
        view.querySelectorAll('[data-la7]').forEach(b => b.onclick = () => go({ name: 'la7prog', slug: b.dataset.la7, title: b.textContent }));
      }
      bindPlay(view);
      return;
    } else if (r.name === 'raiprog') {            // RaiPlay show: seasons/collections and episodes
      setHeader(r.title || 'RaiPlay', canBack); view.innerHTML = skeleton(4);
      const d = await api(`/api/rai/program?path=${encodeURIComponent(r.path)}${r.set ? '&set=' + encodeURIComponent(r.set) : ''}`); if (stale()) return;
      setHeader(d.title || r.title, canBack);
      view.innerHTML = (d.desc ? `<p class="summary">${esc(d.desc)}</p>` : '') +
        (d.sets.length > 1 ? `<div class="chips" id="raiSets">${d.sets.map(x => `<button class="chip${x.path === d.set ? ' on' : ''}" data-set="${esc(x.path)}">${esc(x.name)}</button>`).join('')}</div>` : '') +
        (d.items.length ? `<div class="grid">${d.items.map(v => mediaCard(v, { src: false })).join('')}</div>` : empty('Nothing to watch', 'This show has no videos available without DRM.'));
      if ($('#raiSets')) $('#raiSets').querySelectorAll('[data-set]').forEach(b => b.onclick = () => { r.set = b.dataset.set; render(); });
      bindPlay(view);
      return;
    } else if (r.name === 'la7prog') {            // La7 show: latest episodes
      setHeader(r.title || 'La7', canBack); view.innerHTML = skeleton(4);
      const d = await api('/api/la7/program?slug=' + encodeURIComponent(r.slug)); if (stale()) return;
      view.innerHTML = d.items.length ? `<div class="grid">${d.items.map(v => mediaCard(v, { src: false })).join('')}</div>` : empty('No episodes');
      bindPlay(view);
      return;
    } else if (r.name === 'plsearch') {           // Pluto on-demand search
      setHeader(`“${r.q}”`, canBack); view.innerHTML = skeleton(4);
      const res = await api('/api/pluto/search?q=' + encodeURIComponent(r.q)); if (stale()) return;
      view.innerHTML = res.length ? `<div class="grid">${res.map(v => mediaCard(v)).join('')}</div>` : empty('No results', 'Try a word from the title.');
      bindPlay(view);
      return;
    } else if (r.name === 'plseries') {           // Pluto series: seasons and episodes
      setHeader(r.title || 'Series', canBack); view.innerHTML = skeleton(4);
      const s = await api('/api/pluto/series?id=' + encodeURIComponent(r.id)); if (stale()) return;
      setHeader(s.title || r.title, canBack);
      if (!s.seasons.length) { view.innerHTML = empty('No episodes available'); return; }
      const sel = Math.min(state.plSeason || 0, s.seasons.length - 1);
      view.innerHTML = (s.summary ? `<p class="summary">${esc(s.summary)}</p>` : '') +
        `<div class="chips" id="seasons">${s.seasons.map((x, i) => `<button class="chip${i === sel ? ' on' : ''}" data-season="${i}">Season ${x.number}</button>`).join('')}</div>
        <div id="eps"></div>`;
      const draw = i => { $('#eps').innerHTML = `<div class="grid">${s.seasons[i].episodes.map(v => mediaCard(v, { src: false })).join('')}</div>`; bindPlay($('#eps')); };
      $('#seasons').querySelectorAll('[data-season]').forEach(b => b.onclick = () => {
        state.plSeason = Number(b.dataset.season);
        $('#seasons').querySelectorAll('.chip').forEach(x => x.classList.toggle('on', x === b)); draw(state.plSeason);
      });
      draw(sel);
      return;
    } else if (r.name === 'library') {
      setHeader(r.title || 'Library', canBack); view.innerHTML = skeleton(4);
      const list = await api('/api/library?path=' + encodeURIComponent(r.path || '')); if (stale()) return;
      view.innerHTML = list.length ? `<div class="grid">${list.map((it, i) => it.kind === 'dir'
        ? `<button class="card folder" data-lib="${i}"><div class="thumb">${it.thumb ? `<img src="${esc(it.thumb)}" alt="" loading="lazy">` : ''}<span class="ftitle">${esc(it.title)}</span></div></button>`
        : `<button class="card" data-lib="${i}"><div class="thumb">${it.thumb ? `<img src="${esc(it.thumb)}" alt="" loading="lazy">` : ''}</div><div class="meta"><div><div class="t">${esc(it.title)}</div></div></div></button>`).join('')}</div>`
        : empty('Empty folder', 'Put your videos in the Media folder on the PC.');
      view.querySelectorAll('[data-lib]').forEach(b => b.onclick = () => {
        const it = list[b.dataset.lib];
        if (it.kind === 'dir') go({ name: 'library', path: it.path, title: it.title });
        else {
          const n = list.slice(Number(b.dataset.lib) + 1).find(x => x.kind === 'file');
          play({ kind: 'file', ref: it.path, title: it.title, thumb: it.thumb, next: n ? { kind: 'file', ref: n.path, title: n.title, thumb: n.thumb, channel: 'Library' } : null });
        }
      });
    }
    bindCards();
  } catch (e) {
    if (!stale()) view.innerHTML = empty('Something went wrong', e.message);
  }
}

function grid(items, hideChannel) {
  return `<div class="grid">${items.map(v => {
    state.items.set(v.id, v);
    const playing = state.now && state.now.kind === 'yt' && state.now.ref === v.id;
    return `<div class="card" role="button" tabindex="0" data-id="${esc(v.id)}">
      <div class="thumb"><img src="${esc(v.thumb)}" alt="" loading="lazy">
        ${v.duration ? `<span class="badge">${fmt(v.duration)}</span>` : ''}
        ${playing ? '<span class="playing-badge">On TV</span>' : ''}</div>
      <div class="meta"><div>
        <div class="t">${esc(v.title)}</div>
        <div class="s">${!hideChannel && v.channel ? (v.channelUrl ? `<span class="chlink" data-ch="${esc(v.channelUrl)}" data-chn="${esc(v.channel)}">${esc(v.channel)}</span>` : esc(v.channel)) : ''}${!hideChannel && v.channel && v.views ? ' · ' : ''}${views(v.views)}</div>
      </div></div></div>`;
  }).join('')}</div>`;
}

// ------------------------------------------------------------ Twitch
function compact(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'K' : String(n || 0); }
function twGrid(items, hideChannel) {
  return `<div class="grid">${items.map(v => {
    const key = 'tw:' + v.ref; state.items.set(key, v);
    const playing = state.now && state.now.kind === 'tw' && state.now.ref === v.ref;
    const sub = [!hideChannel ? `<span class="chlink" data-twch="${esc(v.login)}">${esc(v.channel)}</span>` : '', v.game ? esc(v.game) : '',
      !v.live && v.views ? `${compact(v.views)} views` : ''].filter(Boolean).join(' · ');
    return `<div class="card" role="button" tabindex="0" data-tw="${esc(key)}">
      <div class="thumb">${v.thumb ? `<img src="${esc(v.thumb)}" alt="" loading="lazy">` : ''}
        ${v.live ? `<span class="live-badge">LIVE · ${compact(v.viewers)}</span>` : v.duration ? `<span class="badge">${fmt(v.duration)}</span>` : ''}
        ${playing ? '<span class="playing-badge">On TV</span>' : ''}</div>
      <div class="meta">${v.live && v.avatar && !hideChannel ? `<img class="av" src="${esc(v.avatar)}" alt="" loading="lazy">` : ''}<div>
        <div class="t">${esc(v.title)}</div><div class="s">${sub}</div></div></div></div>`;
  }).join('')}</div>`;
}
function drawTwResults() {
  const list = state.twResults || [];
  $('#twResults').innerHTML = list.length ? `<h3 class="section-title">Streamer</h3><div class="chan-list">${list.slice(0, 8).map(c => `
    <button class="chan" data-twch="${esc(c.login)}">
      ${c.avatar ? `<img src="${esc(c.avatar)}" alt="" loading="lazy">` : `<div class="ph">${esc((c.title || '?')[0])}</div>`}
      <div><b>${esc(c.title)}</b><span>${c.live ? `<i class="dot-live"></i>Live · ${compact(c.live.viewers)} viewers` : c.followers ? compact(c.followers) + ' followers' : ''}</span></div>
    </button>`).join('')}</div>` : empty('No streamers found');
  bindTw($('#twResults'));
}
function bindTw(root) {
  root.querySelectorAll('[data-twch]').forEach(el => el.onclick = (ev) => {
    ev.stopPropagation(); go({ name: 'twchannel', login: el.dataset.twch, title: el.textContent.trim() });
  });
  root.querySelectorAll('[data-tw]').forEach(c => c.onclick = (ev) => {
    if (ev.target.closest('[data-twch]')) return;
    const v = state.items.get(c.dataset.tw);
    const twItem = el => { const x = state.items.get(el.dataset.tw); return x && !x.live ? { kind: 'tw', ref: x.ref, title: x.title, thumb: x.thumb, channel: x.channel, duration: x.duration } : null; };
    play({ kind: 'tw', ref: v.ref, title: v.title, thumb: v.thumb, channel: v.channel, duration: v.duration, viewers: v.viewers,
      next: v.live ? null : nextFrom(c, 'data-tw', twItem) });
  });
}

// the following item in the same list: it becomes "Up next" at the end of the video
function nextFrom(el, attr, toItem) {
  let n = el.nextElementSibling;
  while (n && !n.hasAttribute(attr)) n = n.nextElementSibling;
  return n ? toItem(n) : null;
}
const ytItem = el => { const v = state.items.get(el.dataset.id); return v && { kind: 'yt', ref: v.id, title: v.title, thumb: v.thumb, channel: v.channel, duration: v.duration }; };

function bindCards() {
  view.querySelectorAll('[data-id]').forEach(c => c.onclick = (ev) => {
    const ch = ev.target.closest('[data-ch]');
    if (ch) { ev.stopPropagation(); go({ name: 'channel', url: ch.dataset.ch, title: ch.dataset.chn }); return; }
    play({ ...ytItem(c), next: nextFrom(c, 'data-id', ytItem) });
  });
}

$('#searchForm').onsubmit = async (e) => {
  e.preventDefault();
  const q = $('#searchInput').value.trim(); if (!q) return;
  $('#searchInput').blur();
  state.lastQuery = q; view.innerHTML = skeleton();
  try { state.lastResults = await api('/api/search?q=' + encodeURIComponent(q)); }
  catch (err) { state.lastResults = null; view.innerHTML = empty('Search failed', err.message); return; }
  if (state.tab === 'search') { view.innerHTML = state.lastResults.length ? grid(state.lastResults) : empty('No results'); bindCards(); }
};

// ------------------------------------------------------------ playback
async function play(item) {
  toast('Starting on the TV…');
  showMini({ ...item, position: 0 }, 'Loading…');
  try {
    await api('/api/play', item);
    toast('Coming up on the TV (about 10 seconds)');
    setTimeout(poll, 1500);
  } catch (e) { toast('Could not start: ' + e.message, true); poll(); }
}

async function control(action, extra = {}) {
  try { await api('/api/control', { action, ...extra }); setTimeout(poll, 600); }
  catch (e) { toast(e.message, true); }
}

function showMini(now, stateText) {
  $('#mini').hidden = false; document.body.classList.add('has-mini');
  $('#miniThumb').src = now.thumb || '';
  $('#miniTitle').textContent = now.title || '';
  $('#miniState').textContent = stateText;
}

const STATE_TEXT = { PLAYING: 'Playing', PAUSED_PLAYBACK: 'Paused', TRANSITIONING: 'Loading…', STOPPED: 'Stopped', NO_MEDIA_PRESENT: 'Stopped' };

async function poll() {
  clearTimeout(poll.t);
  try {
    const s = await api('/api/status');
    state.now = s.now; state.tvState = s.state;
    setMode(s.smart);
    const isIdle = s.now && s.now.kind === 'idle';
    const pill = $('#tvState');
    pill.className = 'tv ' + (s.state === 'PLAYING' ? 'play' : 'on');
    pill.title = `${curTv() ? curTv().name + ': ' : ''}${s.state === 'PLAYING' ? (isIdle ? 'Home' : 'On air') : STATE_TEXT[s.state] || s.state || ''}`;
    const active = s.now && !isIdle && s.state !== 'STOPPED' && s.state !== 'NO_MEDIA_PRESENT';
    if (active || (s.now && !isIdle && Date.now() - s.now.started < 30000)) {
      const n = s.now;
      const stTxt = n.loading ? 'Coming up on the TV…' : n.live && s.state === 'PLAYING' ? '● Live' : STATE_TEXT[s.state] || s.state;
      showMini(n, `${stTxt}${n.duration && !n.loading ? ` · ${fmt(n.position)} / ${fmt(n.duration)}` : ''}`);
      $('#miniBar').style.width = n.duration ? `${Math.min(100, n.position / n.duration * 100)}%` : '0';
      const rem = n.duration ? n.duration - n.position : Infinity;
      const showNext = n.next && !n.loading && !n.paused && rem < 15 && rem > 0;
      $('#miniNext').hidden = !showNext;
      if (showNext) $('#nextTitle').textContent = `${n.next.title} (in ${Math.max(1, Math.ceil(rem))} s)`;
      const paused = s.state === 'PAUSED_PLAYBACK';
      $('#miniToggle').innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
      $('#pToggle').innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
      $('#pThumb').src = n.thumb || ''; $('#pTitle').textContent = n.title || '';
      $('#pSub').textContent = [n.channel, n.live ? 'Live' : '', STATE_TEXT[s.state] || s.state].filter(Boolean).join(' · ');
      $('#pSeekBox').hidden = !!n.live;
      document.querySelectorAll('.seekbtn').forEach(b => { b.style.visibility = n.live ? 'hidden' : ''; });
      // unknown duration: no bar (it would be "full" right away), only the elapsed time is shown
      const known = n.duration > 0 && !n.loading;
      $('#pSeek').hidden = !known;
      if (!seeking && known) { $('#pSeek').max = Math.floor(n.duration); $('#pSeek').value = Math.min(Math.floor(n.position || 0), Math.floor(n.duration)); }
      $('#pPos').textContent = fmt(n.position); $('#pDur').textContent = known ? fmt(n.duration) : '';
      drawChapters(n); drawTracks(n);
    } else {
      $('#mini').hidden = true; document.body.classList.remove('has-mini'); $('#sheet').hidden = true;
    }
    if (s.volume != null && !volDragging) { $('#pVol').value = s.volume; $('#pVolVal').textContent = s.volume; }
  } catch (e) {
    const pill = $('#tvState'); pill.className = 'tv err'; pill.title = `${curTv() ? curTv().name : 'TV'}: unreachable`;
  }
  poll.t = setTimeout(poll, document.hidden ? 15000 : 2000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

// chapters (YouTube) and SponsorBlock skipped segments in the panel
let chapKey = '';
function drawChapters(n) {
  const ch = (!n.loading && !n.live && n.chapters) || [], sg = (!n.loading && !n.live && n.segments) || [], d = n.duration || 0;
  const key = `${n.ref}|${ch.length}|${sg.length}|${d}`;
  if (key !== chapKey) {
    chapKey = key;
    $('#pMarks').innerHTML = d ? sg.map(s => `<i class="sb" style="left:${s.start / d * 100}%;width:${Math.max(0.6, (s.end - s.start) / d * 100)}%"></i>`).join('') +
      ch.slice(1).map(c => `<i class="tick" style="left:${c.start / d * 100}%"></i>`).join('') : '';
    $('#chList').innerHTML = ch.map((c, i) => `<button data-i="${i}"><span>${fmt(c.start)}</span>${esc(c.title)}</button>`).join('');
    $('#chList').querySelectorAll('button').forEach(b => b.onclick = () => {
      const c = ch[+b.dataset.i]; toast(`Chapter: ${c.title}`); control('seek', { to: c.start });
    });
  }
  $('#pChap').hidden = !ch.length;
  if (!ch.length) return;
  let cur = 0; ch.forEach((c, i) => { if (c.start <= (n.position || 0) + 0.5) cur = i; });
  $('#chTitle').textContent = ch[cur].title;
  $('#chList').querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', i === cur));
}
// audio and subtitles (YouTube: subtitles; library: audio tracks too)
let trackKey = '', trackNote = '';
function drawTracks(n) {
  const tr = !n.loading && n.tracks;
  const has = tr && (tr.subs.length || tr.audio.length > 1);
  $('#pTracks').hidden = !has;
  if (!has) return;
  const key = `${n.ref}|${JSON.stringify(tr)}`;
  if (key !== trackKey) {
    trackKey = key;
    $('#pAudioBox').hidden = tr.audio.length < 2;
    $('#pAudio').innerHTML = tr.audio.map(a => `<option value="${esc(a.id)}"${a.id === tr.audioSel ? ' selected' : ''}>${esc(a.label)}</option>`).join('');
    $('#pSubBox').hidden = !tr.subs.length;
    $('#pSubSel').innerHTML = `<option value="off"${tr.subSel ? '' : ' selected'}>Off</option>` +
      tr.subs.map(s => `<option value="${esc(s.id)}"${s.id === tr.subSel ? ' selected' : ''}>${esc(s.label)}</option>`).join('');
  }
  if (tr.note && tr.note !== trackNote) toast(tr.note, !/^Preparing/.test(tr.note));
  trackNote = tr.note || '';
}
$('#pAudio').onchange = () => { toast('Switching audio…'); control('tracks', { audio: $('#pAudio').value }); };
$('#pSubSel').onchange = () => { toast($('#pSubSel').value === 'off' ? 'Turning subtitles off…' : 'Turning subtitles on…'); control('tracks', { sub: $('#pSubSel').value }); };

$('#chPrev').onclick = () => { toast('Previous chapter…'); control('chapter', { dir: -1 }); };
$('#chNext').onclick = () => { toast('Next chapter…'); control('chapter', { dir: 1 }); };

// mini player and panel
$('#mini').onclick = (e) => { if (!e.target.closest('button')) $('#sheet').hidden = false; };
$('#sheetClose').onclick = () => { $('#sheet').hidden = true; };
$('#sheet').onclick = (e) => { if (e.target.id === 'sheet') $('#sheet').hidden = true; };
const toggle = () => control(state.tvState === 'PAUSED_PLAYBACK' ? 'resume' : 'pause');
$('#miniToggle').onclick = toggle; $('#pToggle').onclick = toggle;
$('#miniStop').onclick = () => control('stop');
$('#settingsBtn').onclick = () => go({ name: 'settings' });
$('#nextCancel').onclick = (e) => { e.stopPropagation(); $('#miniNext').hidden = true; toast('Autoplay cancelled'); control('cancelNext'); };
$('#nextNow').onclick = (e) => { e.stopPropagation(); $('#miniNext').hidden = true; toast('Starting the next one…'); control('playNext'); };
document.querySelectorAll('[data-delta]').forEach(b => b.onclick = () => { toast('Seeking…'); control('seek', { delta: Number(b.dataset.delta) }); });
let seeking = false;
$('#pSeek').oninput = () => { seeking = true; $('#pPos').textContent = fmt($('#pSeek').value); };
$('#pSeek').onchange = () => { seeking = false; toast('Seeking…'); control('seek', { to: Number($('#pSeek').value) }); };
let volDragging = false, volTimer;
// − / + buttons: each tap is 2 steps; sent to the TV after a short pause (repeated taps = a single command)
document.querySelectorAll('[data-vol]').forEach(b => b.onclick = () => {
  const v = Math.max(0, Math.min(100, Number($('#pVol').value) + Number(b.dataset.vol)));
  volDragging = true; $('#pVol').value = v; $('#pVolVal').textContent = v;
  if (navigator.vibrate) navigator.vibrate(8);
  clearTimeout(volTimer); volTimer = setTimeout(() => { control('volume', { value: v }); volDragging = false; }, 300);
});
$('#pVol').oninput = () => {
  volDragging = true; $('#pVolVal').textContent = $('#pVol').value;
  clearTimeout(volTimer); volTimer = setTimeout(() => { control('volume', { value: Number($('#pVol').value) }); volDragging = false; }, 250);
};

// SmartTV / TV switch
function setMode(smart) {
  if (smart == null) return;
  state.smart = !!smart;
  $('#modeBtn').classList.toggle('on', state.smart);
  $('#modeLabel').textContent = state.smart ? 'SmartTV' : 'TV';
}
$('#modeBtn').onclick = async () => {
  const want = !state.smart;
  $('#modeBtn').classList.add('busy');
  try {
    const r = await api('/api/mode', { smart: want });
    setMode(r.smart);
    toast(want ? 'SmartTV on: when nothing is playing, the TV shows the app\'s home screen' : 'TV mode: when a video ends, the TV goes back to its channels');
    setTimeout(poll, 1500);
  } catch (e) { toast(e.message, true); }
  finally { $('#modeBtn').classList.remove('busy'); }
};
api('/api/mode').then(r => setMode(r.smart)).catch(() => { });
api('/api/sources').then(r => applySources(r.hidden)).catch(() => { });

// ------------------------------------------------------------ profiles and TVs (picked on each phone)
// Every profile has its own accounts, history and preferences; the phone remembers which profile
// and which TV it uses (localStorage) and sends them to the server with every request (X-Profile, X-TV).
const prof = { list: [], colors: [], cur: localStorage.getItem('profile') || '' };
const curProfile = () => prof.list.find(p => p.id === prof.cur) || prof.list[0];
const initial = n => esc((String(n || '?').trim().charAt(0) || '?').toUpperCase());
const photoUrl = p => p.photo ? `/api/profiles/photo?id=${encodeURIComponent(p.id)}&v=${p.photo}` : '';
const avatar = (p, cls = '') => p.photo
  ? `<span class="avatar photo ${cls}" style="background:${esc(p.color)} url('${photoUrl(p)}') center/cover"></span>`
  : `<span class="avatar ${cls}" style="background:${esc(p.color)}">${initial(p.name)}</span>`;
function setProfiles(r) {
  prof.list = r.profiles || []; prof.colors = r.colors || prof.colors;
  const p = curProfile();
  if (p) { $('#profileBtn').innerHTML = avatar(p); $('#profileBtn').title = `Profile: ${p.name}`; }
}
// the chosen TV shows the profile of whoever connects on its home screen
const connectTv = () => api('/api/tvs/connect', {}).catch(() => { });
function useProfile(id) {
  const changed = id !== prof.cur;
  prof.cur = id; localStorage.setItem('profile', id); setProfiles({ profiles: prof.list });
  if (!changed) return;
  connectTv();
  state.lastQuery = ''; state.lastResults = null;
  api('/api/sources').then(r => applySources(r.hidden)).catch(() => { });
  goTab('home');
  toast(`Hi ${curProfile().name}!`);
}
const closeModal = () => { $('#modal').hidden = true; $('#modal').innerHTML = ''; };
$('#modal').onclick = e => { if (e.target === $('#modal') || e.target.closest('[data-close]')) closeModal(); };

// "Who's watching?" (full screen): at start if the phone has not chosen yet, or from the circle at the top
function showWho(first) {
  const w = $('#who');
  w.innerHTML = `<h2>Who's watching?</h2>
    <div class="who-grid">${prof.list.map(p => `<button data-p="${p.id}">${avatar(p, 'big')}<span>${esc(p.name)}</span></button>`).join('')}
      <button data-add><span class="avatar big add">+</span><span>Add</span></button></div>
    ${first ? '' : '<button class="btn" data-whoclose>Cancel</button>'}`;
  w.hidden = false;
  w.querySelectorAll('[data-p]').forEach(b => b.onclick = () => { w.hidden = true; useProfile(b.dataset.p); });
  w.querySelector('[data-add]').onclick = () => editProfile(null, id => { w.hidden = true; useProfile(id); });
  const c = w.querySelector('[data-whoclose]'); if (c) c.onclick = () => { w.hidden = true; };
}
$('#profileBtn').onclick = () => showWho(false);

// photo picked on the phone -> a 320x320 square cropped in the centre, JPEG (light to send)
function squarePhoto(file) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const S = 320, s = Math.min(img.naturalWidth, img.naturalHeight);
      const c = document.createElement('canvas'); c.width = c.height = S;
      c.getContext('2d').drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, S, S);
      URL.revokeObjectURL(url); resolve(c.toDataURL('image/jpeg', 0.86));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Cannot read the image')); };
    img.src = url;
  });
}

// new profile / edit (photo, name, colour, delete)
function editProfile(p, done) {
  const m = $('#modal');
  let color = p ? p.color : prof.colors.find(c => !prof.list.some(x => x.color === c)) || prof.colors[0];
  let photo = p && p.photo ? photoUrl(p) : null, photoData;     // photoData: new photo (dataURL) or null = remove it
  m.innerHTML = `<div class="sheet-card"><button class="sheet-close" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
    <h2>${p ? 'Edit profile' : 'New profile'}</h2>
    <form id="pfForm" class="pf-form">
      <div class="pf-top">
        <label class="pf-photo"><span class="avatar big" id="pfAv"></span><span class="pf-cam"><svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg></span>
          <input type="file" id="pfFile" accept="image/*" hidden></label>
        <input class="field" id="pfName" maxlength="24" placeholder="Name" value="${esc(p ? p.name : '')}" autocomplete="off" enterkeyhint="done"></div>
      <button type="button" class="link-btn" id="pfNoPhoto" hidden>Remove photo</button>
      <div class="swatches">${prof.colors.map(c => `<button type="button" data-c="${c}" style="background:${c}" aria-label="Colour"></button>`).join('')}</div>
      <div class="acc-btns"><button class="btn primary" type="submit">${p ? 'Save' : 'Create profile'}</button>
        ${p && prof.list.length > 1 ? '<button class="btn danger" type="button" id="pfDel">Delete profile</button>' : ''}</div>
    </form></div>`;
  const paint = () => {
    const av = $('#pfAv');
    av.style.background = photo ? `${color} url('${photo}') center/cover` : color;
    av.textContent = photo ? '' : (($('#pfName').value || (p && p.name) || '?').trim().charAt(0) || '?').toUpperCase();
    $('#pfNoPhoto').hidden = !photo;
    m.querySelectorAll('[data-c]').forEach(b => b.classList.toggle('on', b.dataset.c === color));
  };
  m.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { color = b.dataset.c; paint(); });
  $('#pfName').oninput = paint; paint();
  $('#pfFile').onchange = async () => {
    const f = $('#pfFile').files[0]; if (!f) return;
    try { photoData = await squarePhoto(f); photo = photoData; paint(); } catch (err) { toast(err.message, true); }
  };
  $('#pfNoPhoto').onclick = () => { photo = null; photoData = null; paint(); };
  m.hidden = false;
  if (!p) setTimeout(() => $('#pfName').focus(), 250);
  $('#pfForm').onsubmit = async e => {
    e.preventDefault();
    const name = $('#pfName').value.trim(); if (!name) { $('#pfName').focus(); return; }
    try {
      let r = await api(p ? '/api/profiles/update' : '/api/profiles/create', { id: p && p.id, name, color });
      if (photoData !== undefined) r = await api('/api/profiles/photo', { id: r.current, data: photoData });
      setProfiles(r); closeModal();
      if (done) done(r.current);
    } catch (err) { toast(err.message, true); }
  };
  const del = $('#pfDel');
  if (del) del.onclick = async () => {
    if (!confirm(`Delete the profile "${p.name}"?\nIts history, preferences and connected accounts go to the PC's Recycle Bin.`)) return;
    try {
      const r = await api('/api/profiles/delete', { id: p.id });
      const wasMine = p.id === (curProfile() || {}).id;
      setProfiles(r); closeModal(); toast('Profile deleted');
      if (wasMine) useProfile(r.current);
      if (done) done(null);
    } catch (err) { toast(err.message, true); }
  };
}

// the TV controlled by this phone
const tvSel = { list: [], cur: localStorage.getItem('tv') || '' };
const curTv = () => tvSel.list.find(t => t.id === tvSel.cur);
function setTvs(list) {
  tvSel.list = list || [];
  if (!curTv() && tvSel.list.length) { const t = tvSel.list.find(x => x.online) || tvSel.list[0]; tvSel.cur = t.id; localStorage.setItem('tv', t.id); }
}
function useTv(id) {
  if (id === tvSel.cur) return;
  tvSel.cur = id; localStorage.setItem('tv', id);
  state.now = null; $('#mini').hidden = true; document.body.classList.remove('has-mini');
  toast(`Now controlling: ${curTv().name}`);
  connectTv();
  poll();
}
// list of the TVs (settings, and the sheet from the TV button at the top); searchBtn: the
// "refresh" icon next to the title, looks for TVs that are on in the network
const TV_SEARCH_BTN = '<button class="sec-act" data-tvsearch aria-label="Search for TVs on the network" title="Search for TVs on the network"><svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg></button>';
async function tvPanel(box, after, searchBtn) {
  const draw = () => {
    box.innerHTML = `<div class="src-list">${tvSel.list.map(t => `<div class="tv-row${t.id === tvSel.cur ? ' on' : ''}">
        <button class="tv-pick" data-tv="${t.id}"><span class="dot${t.online ? ' ok' : ''}"></span>
          <span class="n"><b>${esc(t.name)}</b><small>${[t.online ? 'on' : 'off', t.profile ? esc(t.profile) : ''].filter(Boolean).join(' · ')}</small></span>
          ${t.id === tvSel.cur ? '<span class="chk">In use</span>' : ''}</button>
        <button class="tv-act" data-tvren="${t.id}" aria-label="Rename"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg></button>
        ${tvSel.list.length > 1 ? `<button class="tv-act" data-tvdel="${t.id}" aria-label="Remove"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>` : ''}
      </div>`).join('') || '<p class="muted" style="padding:14px 16px;margin:0">No TV found.</p>'}</div>`;
    box.querySelectorAll('[data-tv]').forEach(b => b.onclick = () => { useTv(b.dataset.tv); draw(); if (after) after(); });
    box.querySelectorAll('[data-tvren]').forEach(b => b.onclick = async () => {
      const t = tvSel.list.find(x => x.id === b.dataset.tvren);
      const name = prompt('TV name (e.g. Living room)', t.name); if (name == null) return;
      try { setTvs((await api('/api/tvs/rename', { id: t.id, name })).tvs); draw(); } catch (e) { toast(e.message, true); }
    });
    box.querySelectorAll('[data-tvdel]').forEach(b => b.onclick = async () => {
      const t = tvSel.list.find(x => x.id === b.dataset.tvdel);
      if (!confirm(`Remove "${t.name}" from the list?\nIf it is on, searching the network finds it again.`)) return;
      try { setTvs((await api('/api/tvs/forget', { id: t.id })).tvs); draw(); poll(); } catch (e) { toast(e.message, true); }
    });
  };
  if (searchBtn) searchBtn.onclick = async () => {
    if (searchBtn.classList.contains('busy')) return;
    searchBtn.classList.add('busy');
    try { const n = tvSel.list.length; setTvs((await api('/api/tvs/search', {})).tvs); toast(tvSel.list.length > n ? 'New TV found!' : 'No new TV'); }
    catch (e) { toast(e.message, true); }
    searchBtn.classList.remove('busy');
    if (box.isConnected) draw();
  };
  draw();
  try { setTvs((await api('/api/tvs')).tvs); if (box.isConnected) draw(); } catch { }
}
function showTvs() {
  const m = $('#modal');
  m.innerHTML = `<div class="sheet-card"><button class="sheet-close" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
    <h2 class="with-act">Which TV? ${TV_SEARCH_BTN}</h2><div id="tvBoxM"></div></div>`;
  m.hidden = false;
  tvPanel($('#tvBoxM'), () => setTimeout(closeModal, 300), m.querySelector('[data-tvsearch]'));
}
$('#tvState').onclick = showTvs;

// install as an app
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
if (window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(e => console.warn('service worker', e));
}
let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; $('#installBtn').hidden = false; });
window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; toast('App installed!'); });
$('#installBtn').onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice.catch(() => { });
  installEvent = null; $('#installBtn').hidden = true;
};
// over HTTP (not installable) offer the page with the instructions
if (!standalone && !window.isSecureContext && localStorage.getItem('hideInstall') !== '1') $('#installBanner').hidden = false;

// "Share" to the app (Android Share menu): the link starts right away on the TV
if (location.pathname === '/share') {
  const q = new URLSearchParams(location.search);
  history.replaceState(null, '', '/');
  toast('Sending to the TV…');
  api('/api/share', { url: q.get('url') || '', text: q.get('text') || '', title: q.get('title') || '' })
    .then(r => { toast(`Coming up on the TV: ${r.title}`); setTimeout(poll, 1500); })
    .catch(e => toast(e.message, true));
}

// top bar: fade below it only once the page is scrolled
const markScrolled = () => document.querySelector('header.top').classList.toggle('scrolled', window.scrollY > 4);
window.addEventListener('scroll', markScrolled, { passive: true });

// start
go({ name: 'home' }, false);
poll();
// the TV switches to this phone's profile (at start and when coming back to the app)
Promise.all([
  api('/api/tvs').then(r => { const had = tvSel.cur; setTvs(r.tvs); if (had !== tvSel.cur) poll(); }).catch(() => { }),
  api('/api/profiles').then(r => {
    setProfiles(r);
    if (prof.list.some(p => p.id === prof.cur)) return true;
    if (prof.list.length > 1) { showWho(true); return false; }     // the choice connects the TV
    if (prof.list[0]) { prof.cur = prof.list[0].id; localStorage.setItem('profile', prof.cur); }
    return true;
  }).catch(() => false),
]).then(([, ok]) => { if (ok) connectTv(); });
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > 60000 && prof.cur) connectTv();
});
