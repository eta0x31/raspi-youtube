// Voice — speech input from a USB microphone, recognised on the device.
//
// 🟢 green on the TV remote (or the phone remote's mic button) starts a
// recording; it stops by itself after a short pause in speech, or on OK / green
// again. The audio is transcribed locally by whisper.cpp (no cloud, no account)
// and the text goes to the TV page, which types it into the field on screen or
// searches YouTube for it (public/apps/manager.js).
//
//   arecord (ALSA, 16 kHz mono) ──PCM──► Voice (level meter, end-of-speech
//   detection) ──WAV──► whisper-cli ──text──► SSE {type:'voice'} ──► TV page
//
// The receiver owns the state machine; the page only renders it, so a start from
// the phone shows the same overlay on the TV as one from the remote:
//   idle → listening → transcribing → result | error → idle
//
// Env: RASPICAST_MIC            ALSA capture device (default: first USB mic)
//      RASPICAST_WHISPER_BIN    whisper-cli binary
//      RASPICAST_WHISPER_MODEL  ggml model file
// Both whisper paths default to what deploy/setup.sh installs under
// /opt/raspicast/whisper.

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RATE = 16000;
const FRAME = RATE / 20; // 50 ms analysis frames
const WHISPER_DIR = process.env.RASPICAST_WHISPER_DIR || '/opt/raspicast/whisper';
const BIN = process.env.RASPICAST_WHISPER_BIN || path.join(WHISPER_DIR, 'bin', 'whisper-cli');
const MODEL = process.env.RASPICAST_WHISPER_MODEL || path.join(WHISPER_DIR, 'models', 'ggml-base-q5_1.bin');

// Recording limits.
const MAX_MS = 15000; // hard cap
const NO_SPEECH_MS = 7000; // nobody spoke → give up
const END_SILENCE_MS = 1300; // pause after speech → done
const MIN_SPEECH_FRAMES = 3; // 150 ms above the threshold counts as speech
const NOISE_FRAMES = 5; // first 250 ms calibrate the noise floor

// Whisper invents these on silence or noise (trained on subtitled video).
const HALLUCINATIONS = [
  /untertitel/i, /^vielen dank\.?$/i, /^danke\.?$/i, /^thank you\.?$/i, /^thanks for watching/i,
  /^bye\.?$/i, /^you$/i, /amara\.org/i, /^\W*$/,
];

// Languages offered in Settings › Voice (whisper language codes).
export const VOICE_LANGS = ['auto', 'de', 'en', 'fr', 'it', 'es'];

/**
 * whisper's encoder always processes a 30 s window (audio context 1500, i.e. 50
 * per second) unless told otherwise. Fitting it to the recording makes a short
 * query ~6x faster on a Pi 4 (base model: 23 s → 3.5 s). Exported for tests.
 */
export function audioContext(seconds) {
  const need = Math.ceil(seconds * 50) + 32; // a little headroom
  return Math.max(256, Math.min(1500, Math.ceil(need / 64) * 64));
}

/** Clean whisper's output for a search field / text input. Exported for tests. */
export function cleanTranscript(raw) {
  let t = String(raw || '')
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ') // [BLANK_AUDIO], (music), *laughs*
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/^[-–"'„“\s]+|["'“”\s]+$/g, '');
  t = t.replace(/[.!?,;:…]+$/u, '').trim(); // a query has no closing full stop
  if (!t || HALLUCINATIONS.some((re) => re.test(t))) return '';
  return t;
}

/** Pick a capture device from `arecord -l` output (USB first). Exported for tests. */
export function pickCaptureDevice(listing) {
  const cards = [];
  for (const line of String(listing || '').split('\n')) {
    const m = /^card (\d+): (\S+) \[([^\]]*)\], device (\d+):/.exec(line);
    if (m) cards.push({ card: m[1], id: m[2], name: m[3], device: m[4] });
  }
  const c = cards.find((x) => /usb/i.test(x.name) || /usb/i.test(x.id)) || cards[0];
  return c ? { device: `plughw:CARD=${c.id},DEV=${c.device}`, name: c.name } : null;
}

// A frame is speech when it is clearly above the room's noise floor. Relative:
// a quiet mic (speech peaks ~900 RMS over ~100-300 noise) must work too.
const speechThreshold = (noise) => Math.max(noise * 2.5, 120);

/**
 * 4th-order Butterworth high-pass (two biquads) at 200 Hz, streaming. USB mics
 * on a Pi pick up mains hum and rumble (measured: >90 % of the noise below
 * 300 Hz, 50 Hz + odd harmonics, rising with the mic gain), while speech lives at
 * 300-3400 Hz. Filtering before the speech detector and whisper removes the
 * hum and most of the rumble (noise -55 % on the Pi 4 test setup) and keeps the
 * voice (telephone audio starts at 300 Hz). Exported for tests.
 */
export class HighPass {
  constructor(fc = 200, rate = RATE) {
    this.stages = [0.5412, 1.3066].map((q) => {
      const w0 = (2 * Math.PI * fc) / rate;
      const alpha = Math.sin(w0) / (2 * q);
      const cos = Math.cos(w0);
      const a0 = 1 + alpha;
      return {
        b0: (1 + cos) / 2 / a0, b1: -(1 + cos) / a0, b2: (1 + cos) / 2 / a0,
        a1: (-2 * cos) / a0, a2: (1 - alpha) / a0,
        x1: 0, x2: 0, y1: 0, y2: 0,
      };
    });
  }

  /** Filter Int16 samples; returns a new Int16Array (state carries over). */
  process(input) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      let v = input[i];
      for (const f of this.stages) {
        const y = f.b0 * v + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
        f.x2 = f.x1; f.x1 = v; f.y2 = f.y1; f.y1 = y;
        v = y;
      }
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v)));
    }
    return out;
  }
}

function rms(samples, from, to) {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

function wavFile(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/**
 * Bring the voice to a normal level: whisper returns nothing for speech at
 * -30 dBFS (a small USB mic across the room). The gain follows the loudest 50 ms
 * frame — the speech, not a single click — up to 30x, with a soft limiter
 * instead of hard clipping. Exported for tests.
 */
export function normalize(pcm) {
  const s = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length - (pcm.length % 2)));
  let loudest = 1;
  for (let off = 0; off + FRAME <= s.length; off += FRAME) loudest = Math.max(loudest, rms(s, off, off + FRAME));
  const gain = Math.max(1, Math.min(30, 6000 / loudest));
  if (gain <= 1.05) return pcm;
  const out = new Int16Array(s.length);
  for (let i = 0; i < s.length; i += 1) out[i] = Math.round(32767 * Math.tanh((s[i] * gain) / 32767));
  return Buffer.from(out.buffer);
}

export default class Voice {
  #send;
  #log;
  #getLang;
  #state = 'idle';
  #rec = null; // arecord child
  #whisper = null; // whisper-cli child
  #chunks = [];
  #vad = null; // end-of-speech detector state of the current recording
  #session = 0;
  #timer = null;

  /**
   * @param {object} o
   * @param {(msg: object) => void} o.send  push an SSE message to the TV page
   * @param {() => string} [o.getLang]      whisper language ('en', 'de', …, 'auto')
   */
  constructor({ send, getLang = () => 'en', logger = console }) {
    this.#send = send;
    this.#getLang = getLang;
    this.#log = logger;
  }

  get state() { return this.#state; }

  /** What Settings › Voice shows: is a microphone connected, is whisper installed. */
  async status() {
    const mic = await this.#findMic();
    const engine = fs.existsSync(BIN) && fs.existsSync(MODEL);
    return {
      available: !!mic && engine,
      mic: mic?.name || null,
      engine,
      model: engine ? path.basename(MODEL).replace(/^ggml-|\.bin$/g, '') : null,
      state: this.#state,
    };
  }

  /** Start if idle, finish the recording if listening, cancel otherwise. */
  async toggle() {
    if (this.#state === 'listening') return this.stop();
    if (this.#state === 'transcribing') return this.cancel();
    return this.start();
  }

  async start() {
    if (this.#state === 'listening' || this.#state === 'transcribing') return { ok: true, state: this.#state };
    if (!(fs.existsSync(BIN) && fs.existsSync(MODEL))) {
      return this.#fail('Speech recognition is not installed. Update RaspiCast to install it.');
    }
    const mic = await this.#findMic();
    if (!mic) return this.#fail('No microphone found. Connect a USB microphone and try again.');

    const session = ++this.#session;
    this.#chunks = [];
    this.#setState('listening', { mic: mic.name });
    const rec = spawn('arecord', ['-q', '-D', mic.device, '-f', 'S16_LE', '-r', String(RATE), '-c', '1', '-t', 'raw'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.#rec = rec;
    let stderr = '';
    rec.stderr.on('data', (d) => { stderr += d; });
    rec.on('error', (err) => { if (session === this.#session) this.#fail(`Microphone error: ${err.message}`); });
    rec.on('close', (code) => {
      if (session !== this.#session || this.#state !== 'listening') return;
      // arecord died on its own (mic unplugged, device busy)
      this.#log.warn?.(`[voice] arecord exited (${code}): ${stderr.trim()}`);
      this.#fail(/busy/i.test(stderr) ? 'The microphone is busy.' : 'The microphone stopped recording.');
    });

    // End-of-speech detection on 50 ms frames, plus a ~10 Hz level for the meter.
    const vad = { frames: 0, noise: 0, peak: 0, speech: 0, heard: false, timedOut: false, silentMs: 0, carry: Buffer.alloc(0), lastLevel: 0 };
    this.#vad = vad;
    // Whole 50 ms frames are high-passed (hum out), kept for whisper and measured.
    const hp = new HighPass();
    rec.stdout.on('data', (buf) => {
      if (session !== this.#session || this.#state !== 'listening') return;
      let data = vad.carry.length ? Buffer.concat([vad.carry, buf]) : buf;
      const usable = data.length - (data.length % (FRAME * 2));
      vad.carry = Buffer.from(data.subarray(usable));
      if (!usable) return;
      const s = hp.process(new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + usable)));
      this.#chunks.push(Buffer.from(s.buffer));
      for (let off = 0; off + FRAME <= s.length; off += FRAME) this.#frame(vad, rms(s, off, off + FRAME));
    });

    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { if (session === this.#session && this.#state === 'listening') this.stop(); }, MAX_MS);
    this.#log.info?.(`[voice] listening on ${mic.device} (${mic.name})`);
    return { ok: true, state: 'listening' };
  }

  #frame(vad, level) {
    vad.frames += 1;
    vad.peak = Math.max(vad.peak, level);
    const ms = vad.frames * 50;
    if (vad.frames <= NOISE_FRAMES) {
      // The quietest calibration frame: robust when someone starts talking at once.
      vad.noise = vad.frames === 1 ? level : Math.min(vad.noise, level);
    } else {
      // Slowly adapt to a quieter room; never up while someone talks.
      if (!vad.heard && level < vad.noise) vad.noise = vad.noise * 0.95 + level * 0.05;
      const threshold = speechThreshold(vad.noise);
      if (level > threshold) {
        vad.speech += 1;
        vad.silentMs = 0;
        if (vad.speech >= MIN_SPEECH_FRAMES && !vad.heard) {
          vad.heard = true;
          this.#send({ type: 'voice', state: 'listening', heard: true });
        }
      } else {
        vad.speech = 0;
        vad.silentMs += 50;
      }
      if (vad.heard && vad.silentMs >= END_SILENCE_MS) { this.stop(); return; }
      if (!vad.heard && ms >= NO_SPEECH_MS) { vad.timedOut = true; this.stop(); return; }
    }
    // Meter: 0..1 on a log scale (≈ -50 dBFS … -10 dBFS).
    if (vad.frames % 2 === 0) {
      const db = 20 * Math.log10(Math.max(1, level) / 32768);
      const lv = Math.max(0, Math.min(1, (db + 50) / 40));
      if (Math.abs(lv - vad.lastLevel) > 0.02) {
        vad.lastLevel = lv;
        this.#send({ type: 'voice', state: 'listening', level: Math.round(lv * 100) / 100 });
      }
    }
  }

  /** Finish recording and transcribe what was said. */
  async stop() {
    if (this.#state !== 'listening') return { ok: false, error: 'not listening' };
    const session = this.#session;
    clearTimeout(this.#timer);
    this.#killRec();
    const pcm = Buffer.concat(this.#chunks);
    this.#chunks = [];
    const vad = this.#vad;
    this.#vad = null;
    if (vad) {
      const how = vad.timedOut ? 'no speech' : vad.heard ? 'end of speech' : 'stopped';
      this.#log.info?.(`[voice] ${how} after ${(pcm.length / 2 / RATE).toFixed(1)} s ` +
        `(noise ${Math.round(vad.noise)}, peak ${Math.round(vad.peak)}, threshold ${Math.round(speechThreshold(vad.noise))})`);
    }
    // Too short, or nobody spoke before the no-speech timeout. A manual stop
    // without detected speech is still transcribed (a quiet voice, a soft mic).
    if (pcm.length < RATE * 2 * 0.4) return this.#fail("Didn't catch that. Press 🟢 and try again.", 'nothing');
    if (vad?.timedOut) return this.#fail("Didn't hear anything. Is the microphone on?", 'nothing');

    this.#setState('transcribing');
    const started = Date.now();
    try {
      const text = await this.#transcribe(normalize(pcm), session);
      if (session !== this.#session) return { ok: false, error: 'cancelled' };
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      if (!text) return this.#fail("Didn't catch that. Press 🟢 and try again.", 'nothing');
      this.#log.info?.(`[voice] "${text}" (${(pcm.length / 2 / RATE).toFixed(1)} s audio, ${secs} s)`);
      this.#finish('result', { text });
      return { ok: true, text };
    } catch (err) {
      if (session !== this.#session) return { ok: false, error: 'cancelled' };
      this.#log.warn?.(`[voice] transcription failed: ${err.message}`);
      return this.#fail('Speech recognition failed.');
    }
  }

  /** Abort whatever runs; nothing is typed. */
  cancel() {
    this.#session += 1;
    clearTimeout(this.#timer);
    this.#killRec();
    this.#vad = null;
    if (this.#whisper) { try { this.#whisper.kill('SIGKILL'); } catch {} this.#whisper = null; }
    this.#chunks = [];
    if (this.#state !== 'idle') this.#setState('idle');
    return { ok: true };
  }

  #transcribe(pcm, session) {
    const seconds = pcm.length / 2 / RATE;
    // The last recording is kept for diagnosis (overwritten by the next one).
    const file = path.join(os.tmpdir(), 'raspicast-voice-last.wav');
    fs.writeFileSync(file, wavFile(pcm));
    const lang = VOICE_LANGS.includes(this.#getLang()) ? this.#getLang() : 'en';
    const threads = String(Math.max(1, Math.min(4, os.cpus().length)));
    // Greedy decoding and a fitted audio context: fast enough for a search box.
    // Language detection ('auto') always encodes the full 30 s window (~4x slower).
    const args = ['-m', MODEL, '-f', file, '-l', lang, '-t', threads, '-nt', '-np', '-bs', '1', '-bo', '1',
      '-ac', String(audioContext(seconds))];
    return new Promise((resolve, reject) => {
      const child = execFile('nice', ['-n', '5', BIN, ...args], { timeout: 30000, maxBuffer: 1 << 20 }, (err, stdout) => {
        if (this.#whisper === child) this.#whisper = null;
        if (session !== this.#session) return resolve('');
        if (err) return reject(err);
        const text = cleanTranscript(stdout);
        if (!text) this.#log.info?.(`[voice] whisper output dropped: ${JSON.stringify(String(stdout).trim().slice(0, 120))}`);
        resolve(text);
      });
      this.#whisper = child;
    });
  }

  #killRec() {
    if (!this.#rec) return;
    try { this.#rec.kill('SIGTERM'); } catch {}
    this.#rec = null;
  }

  #setState(state, extra = {}) {
    this.#state = state;
    this.#send({ type: 'voice', state, ...extra });
  }

  #fail(error, kind = 'error') {
    this.#log.info?.(`[voice] ${kind}: ${error}`);
    this.#session += 1;
    clearTimeout(this.#timer);
    this.#killRec();
    this.#chunks = [];
    this.#finish('error', { error, kind });
    return { ok: false, error };
  }

  // result/error: the page shows them briefly; the service is ready again at once.
  #finish(state, extra) {
    this.#send({ type: 'voice', state, ...extra });
    this.#state = 'idle';
  }

  #findMic() {
    if (process.env.RASPICAST_MIC) return Promise.resolve({ device: process.env.RASPICAST_MIC, name: process.env.RASPICAST_MIC });
    return new Promise((resolve) => {
      execFile('arecord', ['-l'], { timeout: 3000 }, (err, stdout) => resolve(err ? null : pickCaptureDevice(stdout)));
    });
  }

  /** Express routes: status, start/stop/cancel/toggle. */
  routes(app) {
    app.get('/api/voice', async (_req, res) => res.json(await this.status()));
    for (const action of ['start', 'stop', 'cancel', 'toggle']) {
      app.post(`/api/voice/${action}`, async (_req, res) => {
        try { res.json(await this[action]()); } catch (err) { res.json({ ok: false, error: err.message }); }
      });
    }
  }
}
