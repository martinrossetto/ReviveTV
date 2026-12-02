// SmartTV overlay graphics: descriptions for tools/overlay-render.exe (transparent 1920x1080 PNGs)
// and the ffmpeg filter pieces that animate them (slides, fades, dynamic text).
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const RENDER = path.join(__dirname, 'tools', 'overlay-render.exe');

const SOURCES = {
  yt: { label: 'YouTube', fill: '#FFFF3B47', from: '#FFFF3B47', to: '#FFFF8A6B', text: '#FFFFFFFF', ff: '0xFF5C64' },
  tw: { label: 'Twitch', fill: '#FF9146FF', from: '#FF9146FF', to: '#FFC08BFF', text: '#FFFFFFFF', ff: '0xB18CFF' },
  pl: { label: 'Pluto TV', fill: '#FFFFD43B', from: '#FFFFD43B', to: '#FFFFF08A', text: '#FF15161C', ff: '0xFFE066' },
  file: { label: 'Library', fill: '#FF7C8CFF', from: '#FF7C8CFF', to: '#FFB4BEFF', text: '#FFFFFFFF', ff: '0xA9B4FF' },
  rai: { label: 'RaiPlay', fill: '#FF2F6BFF', from: '#FF2F6BFF', to: '#FF6FA0FF', text: '#FFFFFFFF', ff: '0x6FA0FF' },
  la7: { label: 'La7', fill: '#FF00A2D9', from: '#FF00A2D9', to: '#FF5CD0F5', text: '#FFFFFFFF', ff: '0x5CD0F5' },
};
const KIND_SRC = { plv: 'pl', raiv: 'rai', la7v: 'la7' };
const src = kind => SOURCES[KIND_SRC[kind] || kind] || SOURCES.file;
const GLASS = '#C8121420', GLASS_STROKE = '#24FFFFFF';
const fmtT = sec => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};
const compactN = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'K' : String(n || 0);

// The renderer stays running (--server mode): one JSON line per image, reply "ok"/"err".
let seq = 0, proc = null, buf = '';
const waiting = [];
function renderer() {
  if (proc) return proc;
  proc = spawn(RENDER, ['--server'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      const w = waiting.shift();
      if (w) (line === 'ok' ? w.resolve(w.out) : w.reject(new Error('overlay-render: ' + line)));
    }
  });
  const fail = () => { proc = null; buf = ''; while (waiting.length) waiting.shift().reject(new Error('overlay-render exited')); };
  proc.on('exit', fail); proc.on('error', fail);
  return proc;
}
// area = { x, y, w, h }: draws only that part of the screen (smaller image = faster);
// item coordinates stay those of the full screen
function render(spec, dir, area = { x: 0, y: 0, w: 1920, h: 1080 }) {
  const out = path.join(dir, `ov-${seq++ % 40}.png`);
  const items = spec.map(it => {
    const c = { ...it };
    // emoji (common in Twitch and YouTube titles) turn into boxes with the Windows fonts:
    // they are removed (not from the weather, which deliberately uses "Segoe UI Symbol" glyphs)
    if (typeof c.text === 'string' && c.font !== 'Segoe UI Symbol') {
      c.text = c.text.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}️‍⃣]/gu, '').replace(/\s{2,}/g, ' ').trim();
    }
    for (const k of ['x', 'cx']) if (c[k] != null) c[k] -= area.x;
    for (const k of ['y', 'cy']) if (c[k] != null) c[k] -= area.y;
    return c;
  });
  return new Promise((resolve, reject) => {
    const p = renderer();
    waiting.push({ resolve, reject, out });
    p.stdin.write(JSON.stringify({ w: area.w, h: area.h, out, items }) + '\n');
  });
}
const OSD_AREA = { x: 0, y: 740, w: 1920, h: 340 };
const NEXT_AREA = { x: 1140, y: 700, w: 780, h: 380 };
renderer();   // early start: the first drawing does not pay the program startup

// ---------------------------------------------------------------- info bar (5 s)
// "Glass" panel at the bottom: cover, source label, title, channel, progress bar.
// The running time is drawn by ffmpeg (see osdFilter).
function osdSpec({ kind, title, channel, thumb, live, viewers, pos = 0, dur = 0, ticks, marks }) {
  const s = src(kind);
  const x0 = thumb ? 392 : 112;
  const items = [
    { t: 'rect', x: 72, y: 800, w: 1776, h: 208, r: 34, fill: GLASS, stroke: GLASS_STROKE, shadow: 30, shadowY: 10 },
  ];
  if (thumb) items.push({ t: 'image', path: thumb, x: 104, y: 832, w: 256, h: 144, r: 18, shadow: 0 });
  items.push({ t: 'pill', text: s.label, x: x0, y: 830, size: 20, h: 34, padX: 14, fill: s.fill, color: s.text });
  if (live) items.push({ t: 'pill', text: '●  LIVE', x: x0 + (s.label.length * 11 + 44), y: 830, size: 20, h: 34, padX: 14, fill: '#FFE5484D', color: '#FFFFFFFF' });
  items.push({ t: 'text', text: title || '', x: x0, y: 870, w: 1800 - x0, size: 44, font: 'Segoe UI Semibold', lines: 1 });
  items.push({ t: 'text', text: (channel || '') + (live && viewers ? `   ·   ${compactN(viewers)} viewers` : ''), x: x0, y: 926, w: 1500, size: 28, color: '#B3FFFFFF', lines: 1 });
  if (!live && dur > 0) items.push({ t: 'bar', x: x0, y: 978, w: 1590 - x0, h: 10, value: pos / dur, from: s.from, to: s.to, knob: 13, ticks, marks });
  return items;
}
// ffmpeg: input [base] + image [img] -> [out], with slide and fades; running time
function osdFilter(base, img, out, { kind, pos = 0, dur = 0, live, timeFile, fontFile }) {
  const slide = "48*pow(max(0,1-t/0.45),2)+60*pow(max(0,(t-4.5)/0.5),2)";
  let f = `[${img}]format=rgba,fade=t=in:st=0:d=0.45:alpha=1,fade=t=out:st=4.5:d=0.5:alpha=1[ov_${out}];` +
    `[${base}][ov_${out}]overlay=x=${OSD_AREA.x}:y='${OSD_AREA.y}+${slide}':enable='lt(t,5)':shortest=1`;
  if (!live && dur > 0 && timeFile) {
    f += `,drawtext=fontfile='${fontFile}':textfile='${timeFile}':expansion=normal:fontsize=30:fontcolor=white:` +
      `x=1812-tw:y='962+${slide}':alpha='min(1,t/0.45)*(1-min(1,max(0,(t-4.5)/0.5)))':enable='lt(t,5)'`;
  }
  return f + `[${out}]`;
}
function osdTimeText(pos, dur) {
  const D = Math.floor(dur), pad = n => String(n).padStart(2, '0');
  const fmt = dur >= 3600 ? '%H\\:%M\\:%S' : '%M\\:%S';
  const total = dur >= 3600 ? `${pad(Math.floor(D / 3600))}:${pad(Math.floor(D / 60) % 60)}:${pad(D % 60)}` : `${pad(Math.floor(D / 60))}:${pad(D % 60)}`;
  return `%{pts:gmtime:${pos.toFixed(2)}:${fmt}}  /  ${total}`;
}

// ---------------------------------------------------------------- pause screen
function pauseSpec({ kind, title, channel, frame, live, pos = 0, dur = 0, ticks, marks }) {
  const s = src(kind);
  const items = [
    { t: 'rect', x: 0, y: 0, w: 1920, h: 1080, r: 0, fill: '#33000000' },
    { t: 'rect', x: 240, y: 230, w: 1440, h: 600, r: 44, fill: GLASS, stroke: GLASS_STROKE, shadow: 44, shadowY: 14 },
  ];
  if (frame) items.push({ t: 'image', path: frame, x: 284, y: 274, w: 760, h: 428, r: 26, shadow: 24, stroke: '#30FFFFFF', strokeW: 2 });
  items.push({ t: 'circle', cx: 664, cy: 488, rad: 70, fill: '#8C000000', stroke: '#55FFFFFF', strokeW: 3, shadow: 0 },
    { t: 'pause', cx: 664, cy: 488, size: 56, color: '#FFFFFFFF' },
    { t: 'pill', text: s.label, x: 1092, y: 280, size: 22, h: 38, padX: 16, fill: s.fill, color: s.text },
    { t: 'text', text: title || '', x: 1092, y: 336, w: 548, size: 46, font: 'Segoe UI Semibold', lines: 3 },
    { t: 'text', text: channel || '', x: 1092, y: 520, w: 548, size: 30, color: '#B3FFFFFF', lines: 1 },
    { t: 'text', text: 'Paused', x: 1092, y: 600, w: 548, size: 30, font: 'Segoe UI Semibold', color: s.fill.replace('#FF', '#FF'), lines: 1 });
  if (live) {
    items.push({ t: 'pill', text: '●  LIVE', x: 284, y: 742, size: 22, h: 40, padX: 16, fill: '#FFE5484D', color: '#FFFFFFFF' },
      { t: 'text', text: 'Resuming takes you back to the live stream', x: 450, y: 746, w: 1100, size: 28, color: '#B3FFFFFF' });
  } else {
    items.push({ t: 'bar', x: 284, y: 748, w: 1352, h: 12, value: dur > 0 ? pos / dur : 0, from: s.from, to: s.to, knob: 16, ticks, marks },
      { t: 'text', text: fmtT(pos), x: 284, y: 772, w: 400, size: 28, color: '#E6FFFFFF' },
      { t: 'text', text: dur > 0 ? fmtT(dur) : '', x: 1236, y: 772, w: 400, size: 28, color: '#99FFFFFF', align: 'right' });
  }
  items.push({ t: 'rect', x: 1700, y: 44, w: 160, h: 60, r: 30, fill: '#66000000', shadow: 0 });   // clock "pill"
  return items;
}

// ---------------------------------------------------------------- "coming up" card
function cardSpec({ kind, title, channel, thumb }) {
  const s = src(kind);
  const items = [{ t: 'rect', x: 0, y: 0, w: 1920, h: 1080, r: 0, fill: '#59000000', to: '#D9000000', angle: 90 }];
  if (thumb) items.push({ t: 'image', path: thumb, x: 480, y: 120, w: 960, h: 540, r: 34, shadow: 50, shadowY: 18, stroke: '#30FFFFFF', strokeW: 2 });
  items.push({ t: 'pill', text: `COMING UP  ·  ${s.label.toUpperCase()}`, x: 960 - (s.label.length * 7 + 92), y: 700, size: 22, h: 40, padX: 18, fill: s.fill, color: s.text },
    { t: 'text', text: title || '', x: 160, y: 760, w: 1600, size: 52, font: 'Segoe UI Semibold', align: 'center', lines: 1, shadow: 'true' },
    { t: 'text', text: channel || '', x: 160, y: 832, w: 1600, size: 34, color: '#B3FFFFFF', align: 'center', lines: 1 });
  return items;
}

// ---------------------------------------------------------------- "up next" card
function nextSpec({ kind, title, channel, thumb }) {
  const s = src(kind);
  const items = [
    { t: 'rect', x: 1188, y: 744, w: 660, h: 264, r: 30, fill: GLASS, stroke: GLASS_STROKE, shadow: 30, shadowY: 10 },
    { t: 'text', text: 'UP NEXT', x: 1218, y: 768, w: 400, size: 22, font: 'Segoe UI Semibold', color: s.fill },
    { t: 'circle', cx: 1800, cy: 790, rad: 30, fill: '#26FFFFFF', stroke: s.fill, strokeW: 3, shadow: 0 },
  ];
  if (thumb) items.push({ t: 'image', path: thumb, x: 1218, y: 816, w: 288, h: 162, r: 16, shadow: 0 });
  const x = thumb ? 1526 : 1218;
  items.push({ t: 'text', text: title || '', x, y: 814, w: 1828 - x, size: 30, font: 'Segoe UI Semibold', lines: 3 },
    { t: 'text', text: channel || '', x, y: 944, w: 1828 - x, size: 24, color: '#99FFFFFF', lines: 1 });
  return items;
}
// slides in from the right from second `start` (source time), counting down to `end`
function nextFilter(base, img, out, { start, end, fontFile }) {
  const k = `max(0,1-(t-${start.toFixed(2)})/0.45)`;
  return `[${img}]format=rgba,fade=t=in:st=${start.toFixed(2)}:d=0.45:alpha=1[ov_${out}];` +
    `[${base}][ov_${out}]overlay=x='${NEXT_AREA.x}+90*pow(${k},2)':y=${NEXT_AREA.y}:enable='gte(t,${start.toFixed(2)})':shortest=1,` +
    `drawtext=fontfile='${fontFile}':text='%{eif\\:max(1\\,ceil(${end.toFixed(2)}-t))\\:d}':fontsize=30:fontcolor=white:` +
    `x='1800-tw/2+90*pow(${k},2)':y=790-th/2-4:enable='gte(t,${start.toFixed(2)})'[${out}]`;
}

// ---------------------------------------------------------------- short notice top right
// e.g. "Sponsor skipped": "glass" pill with a >> icon, slides in from the right and disappears after ~2.6 s
const TOAST_AREA = { x: 1240, y: 40, w: 640, h: 130 };
function toastSpec(text) {
  const w = Math.round(text.length * 15.5 + 120), x = 1848 - w;
  return [
    { t: 'rect', x, y: 64, w, h: 72, r: 36, fill: GLASS, stroke: GLASS_STROKE, shadow: 24, shadowY: 8 },
    { t: 'circle', cx: x + 40, cy: 100, rad: 22, fill: '#FF22C55E', shadow: 0 },
    { t: 'text', text: '»', x: x + 26, y: 78, w: 30, size: 30, font: 'Segoe UI Semibold', align: 'center' },
    { t: 'text', text, x: x + 76, y: 82, w: w - 90, size: 28, font: 'Segoe UI Semibold', lines: 1 },
  ];
}
function toastFilter(base, img, out) {
  const k = 'max(0,1-t/0.35)', o = 'max(0,(t-2.3)/0.35)';
  return `[${img}]format=rgba,fade=t=in:st=0:d=0.3:alpha=1,fade=t=out:st=2.3:d=0.35:alpha=1[ov_${out}];` +
    `[${base}][ov_${out}]overlay=x='${TOAST_AREA.x}+80*pow(${k},2)+80*pow(${o},2)':y=${TOAST_AREA.y}:enable='lt(t,2.7)':shortest=1[${out}]`;
}

// ---------------------------------------------------------------- TV home screen
// suggestion card (bottom, centred): cover, source, title, channel
const HOMECARD_AREA = { x: 374, y: 690, w: 1180, h: 340 };
function homeCardSpec({ kind, title, channel, thumb, label, live }) {
  const s = src(kind), A = HOMECARD_AREA;
  const items = [{ t: 'rect', x: A.x + 16, y: A.y + 14, w: 1140, h: 290, r: 34, fill: GLASS, stroke: GLASS_STROKE, shadow: 30, shadowY: 10 }];
  if (thumb) items.push({ t: 'image', path: thumb, x: A.x + 40, y: A.y + 38, w: 432, h: 243, r: 22, shadow: 18 });
  const x = thumb ? A.x + 504 : A.x + 48, w = A.x + 1124 - x;
  items.push({ t: 'text', text: (label || 'FOR YOU').toUpperCase(), x, y: A.y + 44, w, size: 22, font: 'Segoe UI Semibold', color: '#FFA9B4FF' },
    { t: 'pill', text: s.label, x, y: A.y + 84, size: 20, h: 34, padX: 14, fill: s.fill, color: s.text });
  if (live) items.push({ t: 'pill', text: '●  ON AIR', x: x + s.label.length * 11 + 44, y: A.y + 84, size: 20, h: 34, padX: 14, fill: '#FFE5484D', color: '#FFFFFFFF' });
  items.push({ t: 'text', text: title || '', x, y: A.y + 132, w, size: 40, font: 'Segoe UI Semibold', lines: 2 },
    { t: 'text', text: channel || '', x, y: A.y + 238, w, size: 26, color: '#B3FFFFFF', lines: 1 });
  return items;
}
// weather (next to the clock, right of a thin dividing line): icon and temperature, conditions, city and min/max
const WEATHER_AREA = { x: 1100, y: 272, w: 700, h: 280 };
function weatherSpec({ icon, temp, label, city, min, max }) {
  const A = WEATHER_AREA, X = A.x + 64;
  return [
    { t: 'rect', x: A.x + 18, y: A.y + 40, w: 3, h: 200, r: 1, fill: '#38FFFFFF' },
    { t: 'text', text: icon || '☁', x: X, y: A.y + 34, w: 110, size: 86, font: 'Segoe UI Symbol', align: 'center', color: '#FFFFE08A' },
    { t: 'text', text: `${Math.round(temp)}°`, x: X + 108, y: A.y + 6, w: 400, size: 120, font: 'Segoe UI Light' },
    { t: 'text', text: label || '', x: X + 6, y: A.y + 166, w: 600, size: 36, font: 'Segoe UI Semibold', color: '#E6FFFFFF', lines: 1 },
    { t: 'text', text: [city, `${Math.round(max)}° / ${Math.round(min)}°`].filter(Boolean).join('  ·  '), x: X + 6, y: A.y + 216, w: 600, size: 30, color: '#B3FFFFFF', lines: 1 },
  ];
}

// top bar of the home screen: logo and name (ReviveTV) on the left, on the right the profile using
// the TV (name and round photo, or its initial on its colour)
const LOGO = path.join(__dirname, 'public', 'icon-512.png');
const PROFILE_AREA = { x: 0, y: 40, w: 1920, h: 150 };
function profileSpec({ name, color, photo }) {
  const A = PROFILE_AREA, D = 96, cx = 1824 - D / 2, cy = A.y + 70;
  const items = [
    { t: 'image', path: LOGO, x: 96, y: cy - 38, w: 76, h: 76, r: 17, shadow: 14 },
    { t: 'text', text: 'ReviveTV', x: 192, y: cy - 34, w: 600, size: 50, font: 'Segoe UI Semibold', color: '#FFE4E8FF' },
  ];
  if (photo) items.push({ t: 'image', path: photo, x: cx - D / 2, y: cy - D / 2, w: D, h: D, r: D / 2, shadow: 16, stroke: '#59FFFFFF', strokeW: 3 });
  else items.push({ t: 'circle', cx, cy, rad: D / 2, fill: color || '#7c8cff', shadow: 16 },
    { t: 'text', text: String(name || '?').trim().charAt(0).toUpperCase(), x: cx - D / 2, y: cy - 33, w: D, size: 50, font: 'Segoe UI Semibold', align: 'center' });
  items.push({ t: 'text', text: name || '', x: 1000, y: cy - 26, w: cx - D / 2 - 26 - 1000, size: 38, font: 'Segoe UI Semibold', align: 'right', color: '#F2FFFFFF', lines: 1 });
  return items;
}

module.exports = { render, osdSpec, homeCardSpec, weatherSpec, profileSpec, HOMECARD_AREA, WEATHER_AREA, PROFILE_AREA, osdFilter, osdTimeText, pauseSpec, cardSpec, nextSpec, nextFilter, toastSpec, toastFilter, SOURCES, OSD_AREA, NEXT_AREA, TOAST_AREA };
