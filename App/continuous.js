// Continuous streaming for SmartTV mode.
//
// The TV receives ONE single MPEG-PS stream that never ends. Every piece of content (home screen,
// "coming up" card, video) is produced by a separate ffmpeg process, all in exactly the same
// format. The Splicer stitches them one after the other:
//  - it rewrites the clocks (pack SCR, PES PTS/DTS) of the new piece so they continue
//    exactly where the previous one ends: for the TV it is one single video with no jumps;
//  - it cuts the old piece only at the start of a GOP (MPEG-2 sequence header), so the
//    decoder never sees half frames;
//  - every piece starts with audio and video already aligned by ffmpeg: no drift that
//    accumulates from one switch to the next;
//  - it never sends the TV more than a few seconds "ahead" of what it is showing,
//    so a content change shows up quickly.
'use strict';
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const WRAP = 2 ** 33;            // MPEG clocks are 33-bit
const HZ = 90000;                // PTS/DTS unit
const FRAME = 3003;              // one frame at 29.97 fps
const PACK = Buffer.from([0, 0, 1, 0xBA]);
const SEQ = Buffer.from([0, 0, 1, 0xB3]);

// ---------------------------------------------------------------- reading/writing clocks
function readTs(b, o) {           // PTS/DTS (5 bytes)
  return ((b[o] >> 1) & 7) * 2 ** 30 + ((b[o + 1] << 22) | ((b[o + 2] >> 1) << 15) | (b[o + 3] << 7) | (b[o + 4] >> 1));
}
function writeTs(b, o, v) {
  v = ((v % WRAP) + WRAP) % WRAP;
  const hi = Math.floor(v / 2 ** 30) & 7, lo = v % 2 ** 30;
  b[o] = (b[o] & 0xF0) | (hi << 1) | 1;
  b[o + 1] = (lo >> 22) & 0xFF;
  b[o + 2] = (((lo >> 15) & 0x7F) << 1) | 1;
  b[o + 3] = (lo >> 7) & 0xFF;
  b[o + 4] = ((lo & 0x7F) << 1) | 1;
}
function readScr(b, p) {          // SCR base (33 bits) of the MPEG-2 pack header
  const b4 = b[p + 4], b5 = b[p + 5], b6 = b[p + 6], b7 = b[p + 7], b8 = b[p + 8];
  return ((b4 >> 3) & 7) * 2 ** 30 + (((b4 & 3) << 28) | (b5 << 20) | (((b6 >> 3) & 0x1F) << 15) | ((b6 & 3) << 13) | (b7 << 5) | ((b8 >> 3) & 0x1F));
}
function writeScr(b, p, base) {
  base = ((base % WRAP) + WRAP) % WRAP;
  const ext = ((b[p + 8] & 3) << 7) | (b[p + 9] >> 1);
  const hi = Math.floor(base / 2 ** 30) & 7, lo = base % 2 ** 30;
  b[p + 4] = 0x40 | (hi << 3) | 0x04 | ((lo >> 28) & 3);
  b[p + 5] = (lo >> 20) & 0xFF;
  b[p + 6] = (((lo >> 15) & 0x1F) << 3) | 0x04 | ((lo >> 13) & 3);
  b[p + 7] = (lo >> 5) & 0xFF;
  b[p + 8] = ((lo & 0x1F) << 3) | 0x04 | ((ext >> 7) & 3);
  b[p + 9] = ((ext & 0x7F) << 1) | 1;
}
// PTS/DTS of a PES packet (video, audio and AC3 in private stream 1 only)
function pesTimes(pkt) {
  const b = pkt.buf, id = pkt.id;
  if (!((id >= 0xC0 && id <= 0xEF) || id === 0xBD) || b.length < 14) return null;
  if ((b[6] & 0xC0) !== 0x80) return null;
  const flags = b[7] >> 6;
  if (!(flags & 2)) return null;
  const r = { pts: readTs(b, 9) };
  if (flags === 3 && b.length >= 19) r.dts = readTs(b, 14);
  return r;
}
function hasSeqHeader(pkt) {
  if (pkt.id !== 0xE0) return false;
  return pkt.buf.indexOf(SEQ, 9 + pkt.buf[8]) >= 0;
}

// ---------------------------------------------------------------- reading the PS stream
class PsParser {
  constructor() { this.buf = Buffer.alloc(0); }
  push(chunk) {
    const b = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    let p = 0;
    for (;;) {
      if (b.length - p < 6) break;
      if (!(b[p] === 0 && b[p + 1] === 0 && b[p + 2] === 1)) {
        const i = b.indexOf(PACK, p + 1);
        if (i < 0) { p = Math.max(p, b.length - 3); break; }
        p = i; continue;
      }
      const id = b[p + 3];
      let len;
      if (id === 0xBA) { if (b.length - p < 14) break; len = 14 + (b[p + 13] & 7); }
      else if (id === 0xB9) len = 4;
      else if (id >= 0xBB) len = 6 + b.readUInt16BE(p + 4);
      else { const i = b.indexOf(PACK, p + 1); if (i < 0) { p = Math.max(p, b.length - 3); break; } p = i; continue; }
      if (b.length - p < len) break;
      out.push({ id, buf: Buffer.from(b.subarray(p, p + len)) });
      p += len;
    }
    this.buf = Buffer.from(b.subarray(p));
    return out;
  }
}

// ---------------------------------------------------------------- splicer
class Splicer extends EventEmitter {
  /**
   * @param sock  connection to the TV (HTTP headers already sent)
   * @param opts  { ffmpeg, log, leadSec, initialLeadSec }
   */
  constructor(sock, opts) {
    super();
    this.sock = sock;
    this.ffmpeg = opts.ffmpeg;
    this.log = opts.log || (() => { });
    this.leadSec = opts.leadSec || 4;
    this.initialLeadSec = opts.initialLeadSec || 15;
    this.cur = null;            // source on air
    this.next = null;           // source being prepared
    this.lastPts = null;        // furthest clock already sent (90 kHz, unwrapped)
    this.lastScr = null;
    this.startPts = null;       // first clock of the stream: "zero" for the TV
    this.firstWriteAt = 0;
    this.tvSec = 0; this.tvPlaying = false; this.playingSince = 0;
    this.tvEst = 0; this.tvAt = 0; this.rate = null;
    this.blocked = false; this.closed = false; this.timer = null;
    this.gop = []; this.gopBytes = 0;   // last GOP sent (to capture the last frame)
    this.lastVPts = null;               // clock of the last video frame sent
    this.holding = null;                // { resolve } while "freezing" at the next GOP
    this.held = false;
    // debug: with the environment variable REVIVETV_TAP=<file> it saves a copy of what the TV receives
    this.tap = process.env.REVIVETV_TAP ? require('fs').createWriteStream(process.env.REVIVETV_TAP) : null;
    const onClose = () => this.close('tv');
    sock.on('close', onClose); sock.on('error', onClose);
  }

  // TV position (seconds since the start of the stream) and whether it is playing.
  // It is read once a second: used as it is, it lags up to 1 s behind, so the splicer thinks the
  // TV has more data than it really has and now and then lets it run dry (half-second freezes;
  // measured: 2 in 7 minutes). So the estimate moves on with the clock between two readings and
  // is corrected by the TV's value: it always stays between "sec" and "sec + 1".
  setTv(sec, playing) {
    const now = Date.now();
    sec = sec || 0;
    if (playing && !this.tvPlaying) this.playingSince = now;
    if (playing && this.tvPlaying && this.tvAt) {
      const est = this.tvEst + (now - this.tvAt) / 1000;
      this.tvEst = Math.min(Math.max(est, sec), sec + 0.99);
    } else this.tvEst = sec;
    this.tvAt = now;
    this.tvPlaying = playing; this.tvSec = sec;
    this._trackRate(sec, playing, now);
    this.pump();
  }
  // stream seconds already seen by the TV (estimate)
  tvPosition() {
    if (!this.tvPlaying) return this.tvSec;
    if (this.tvSec === 0 && Date.now() - this.playingSince > 5000) return (Date.now() - this.playingSince) / 1000;
    return this.tvEst + Math.min(1.5, (Date.now() - (this.tvAt || Date.now())) / 1000);
  }
  // diagnostics: every 5 minutes of continuous playback, how fast the TV moves compared to the
  // clock. Below 99.5% the TV is stalling (the stream reaches it too late).
  _trackRate(sec, playing, now) {
    const r = this.rate;
    if (!playing || !r || sec < r.sec || sec - r.sec > (now - r.at) / 1000 + 5) {   // pause, seek or restart
      this.rate = playing ? { sec, at: now, logged: now } : null;
      return;
    }
    if (now - r.logged < 300e3) return;
    r.logged = now;
    const wall = (now - r.at) / 1000, ratio = (sec - r.sec) / wall;
    this.log(`SmartTV: TV playback rate ${(ratio * 100).toFixed(1)}% of real time over ${Math.round(wall)} s` +
      (ratio < 0.995 ? ` (about ${(wall - (sec - r.sec)).toFixed(1)} s of stalls)` : ''));
  }
  // stream seconds already sent to the TV
  sentSec() { return this.startPts == null ? 0 : (this.lastPts - this.startPts) / HZ; }

  // Stops sending the current source at the next GOP start (so the last GOP sent is
  // complete). Resolves with the stream second of the last frame sent.
  hold() {
    if (this.held) return Promise.resolve(this._heldInfo());
    return new Promise(resolve => { this.holding = { resolve }; this.pump(); });
  }
  _heldInfo() {
    return { videoSec: this.lastVPts == null || this.startPts == null ? 0 : (this.lastVPts - this.startPts) / HZ };
  }
  _setHeld() {
    this.held = true;
    const h = this.holding; this.holding = null;
    if (h) h.resolve(this._heldInfo());
  }
  // the last GOP sent to the TV (MPEG-PS), used to extract the last frame
  lastGop() { return Buffer.concat(this.gop); }

  // prepares the next source: it goes on air as soon as it is ready, at the next GOP start.
  // With { afterCurrent: true } it waits instead for the current one to end (a "stitched" continuation).
  setNext(args, tag, opts = {}) {
    if (this.closed) return null;
    if (this.next) this.next.kill();
    const src = this._spawn(args, tag);
    src.afterCurrent = !!opts.afterCurrent;
    this.next = src;
    return src;
  }
  // drops a queued continuation (e.g. before a pause)
  dropQueued() {
    if (this.next && this.next.afterCurrent) { this.next.kill(); this.next = null; }
  }

  _spawn(args, tag) {
    const proc = spawn(this.ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const src = {
      tag, proc, parser: new PsParser(), queue: [], ended: false, gotData: false, err: '',
      readyAt: 0, firstScr: null, killed: false,
      kill: () => { if (!src.killed) { src.killed = true; try { proc.kill('SIGKILL'); } catch { } } },
    };
    proc.stderr.on('data', d => { src.err = (src.err + d).slice(-1500); });
    proc.stdout.on('data', chunk => {
      const pkts = src.parser.push(chunk);
      for (const p of pkts) {
        if (p.id === 0xB9) continue;                   // "program end": the TV would stop
        if (p.id === 0xBA && src.firstScr == null) src.firstScr = readScr(p.buf, 0);
        src.queue.push(p);
      }
      if (!src.gotData && src.queue.length) { src.gotData = true; }
      if (!src.readyAt && src.firstScr != null && src.queue.some(q => pesTimes(q))) src.readyAt = Date.now();
      if (src.queue.length > 600) proc.stdout.pause();   // too much data queued: slow ffmpeg down
      this.pump();
    });
    proc.on('close', code => {
      src.ended = true;
      if (!src.gotData && !src.killed) {
        this.log('source failed', JSON.stringify(tag && tag.kind), code, src.err.trim().slice(-400));
        if (this.next === src) this.next = null;
        if (this.cur === src) this.cur = null;
        this.emit('failed', tag, src.err);
      }
      this.pump();
    });
    return src;
  }

  _leadLimit() { return this.tvPlaying ? this.leadSec : this.initialLeadSec; }
  _leadExceeded() { return this.startPts != null && this.sentSec() - this.tvPosition() > this._leadLimit(); }

  // a complete pack (pack header + packets up to the next pack)
  _takePack(src) {
    const q = src.queue;
    if (!q.length) return null;
    let end = 1;
    while (end < q.length && q[end].id !== 0xBA) end++;
    if (end === q.length && !src.ended) return null; // pack not complete yet
    return q.splice(0, end);
  }

  _switch() {
    const old = this.cur, src = this.next;
    this.next = null;
    let min = Infinity;
    for (const p of src.queue) { const t = pesTimes(p); if (t) min = Math.min(min, t.dts != null ? t.dts : t.pts, t.pts); }
    if (!isFinite(min)) min = src.firstScr || 0;
    if (this.lastPts == null) src.delta = 0;
    else if (src.afterCurrent) {
      // "stitched" continuation (e.g. after a skipped segment): exactly contiguous timestamps; the last
      // packs of a finished piece have a clock (SCR) almost equal to their timestamps, so the clock of the
      // continuation's first packs is only kept "not going backwards" (see _write) instead of shifting everything
      src.delta = this.lastPts + FRAME - min; src.clampScr = true;
    }
    else src.delta = Math.max(this.lastPts + FRAME - min, (this.lastScr != null ? this.lastScr + 1 - (src.firstScr || 0) : -Infinity));
    src.splicePts = min + src.delta;              // the new content starts here
    this.cur = src;
    this.held = false;
    if (this.holding) { const h = this.holding; this.holding = null; h.resolve(this._heldInfo()); }
    if (old) old.kill();
    this.emit('switched', src.tag, this.startPts == null ? 0 : (src.splicePts - this.startPts) / HZ);
  }

  _write(pkts, delta, newGop, clampScr = false) {
    const out = [];
    for (const p of pkts) {
      const b = p.buf;
      if (p.id === 0xBA) {
        let scr = readScr(b, 0) + delta;
        const clamped = clampScr && this.lastScr != null && scr <= this.lastScr;
        if (clamped) scr = this.lastScr + 1;
        if (delta || clamped) writeScr(b, 0, scr);
        this.lastScr = this.lastScr == null ? scr : Math.max(this.lastScr, scr);
      } else {
        const t = pesTimes(p);
        if (t) {
          const pts = t.pts + delta;
          if (delta) { writeTs(b, 9, pts); if (t.dts != null) writeTs(b, 14, t.dts + delta); }
          if (this.startPts == null) this.startPts = pts;
          this.lastPts = this.lastPts == null ? pts : Math.max(this.lastPts, pts);
          if (p.id === 0xE0) this.lastVPts = this.lastVPts == null ? pts : Math.max(this.lastVPts, pts);
        }
      }
      out.push(b);
    }
    if (!this.firstWriteAt) this.firstWriteAt = Date.now();
    const data = Buffer.concat(out);
    if (newGop || this.gopBytes > 40e6) { this.gop = []; this.gopBytes = 0; }
    this.gop.push(data); this.gopBytes += data.length;
    if (this.tap) this.tap.write(data);           // debug: copy of the stream to a file
    const ok = this.sock.write(data);
    if (!ok) { this.blocked = true; this.sock.once('drain', () => { this.blocked = false; this.pump(); }); }
  }

  pump() {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      for (;;) {
        if (this.blocked) break;
        const nxt = this.next;
        const nxtReady = nxt && nxt.readyAt;
        const nxtNow = nxtReady && !nxt.afterCurrent;   // a "stitched" continuation does not interrupt the current one
        if (nxtReady && (!this.cur || this.held || (this.cur.ended && !this.cur.queue.length) || (nxtNow && Date.now() - nxt.readyAt > 1500))) {
          this._switch(); continue;               // nothing left to finish, source frozen, or waited too long for a GOP
        }
        const cur = this.cur;
        if (!cur) { if (this.holding) this._setHeld(); break; }
        if (this.held) break;                     // frozen: send nothing more until the next one arrives
        if (!cur.queue.length) {
          if (cur.ended) {
            if (this.holding) { this._setHeld(); break; }
            this.cur = null; this.emit('ended', cur.tag); continue;
          }
          if (cur.proc.stdout.isPaused()) cur.proc.stdout.resume();
          break;
        }
        if (this._leadExceeded()) { this._retryLater(); break; }
        const pack = this._takePack(cur);
        if (!pack) break;
        const seq = pack.some(hasSeqHeader);
        if (nxtNow && seq) { this._switch(); continue; }                         // cut at the start of the GOP
        if (this.holding && seq) { cur.queue.unshift(...pack); this._setHeld(); break; } // freeze here
        this._write(pack, cur.delta || 0, seq, cur.clampScr);
        if (cur.queue.length < 200 && cur.proc.stdout.isPaused()) cur.proc.stdout.resume();
      }
    } catch (e) {
      this.log('splicer error', e.stack || e.message);
    } finally { this.pumping = false; }
    if (this.next && this.next.readyAt && !this.next.afterCurrent && !this.timer) this._retryLater(); // checks the GOP wait limit
  }

  _retryLater() {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => { this.timer = null; this.pump(); }, 200);
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    if (this.cur) this.cur.kill();
    if (this.next) this.next.kill();
    try { this.sock.destroy(); } catch { }
    if (this.tap) this.tap.end();
    this.emit('closed', reason);
  }
}

module.exports = { Splicer, PsParser, readScr, readTs, pesTimes, HZ };
