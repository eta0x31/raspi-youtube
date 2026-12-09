// SystemMonitor — samples CPU, memory and SoC temperature every few seconds and
// remembers the PEAK of each since this receiver session started. Feeds the
// About page (Settings → About → System) and writes a periodic `[sys]` line into
// the session log, so a load spike before a freeze/reboot is visible afterwards.
//
// Linux-first (the Pi): memory from /proc/meminfo MemAvailable (os.freemem()
// over-reports "used" because it counts page cache), temperature from the
// thermal zone. On the Mac dev box temperature is simply null.

import os from 'node:os';
import fs from 'node:fs';

const round1 = (n) => Math.round(n * 10) / 10;

export default class SystemMonitor {
  #interval;
  #logEvery;
  #logger;
  #timer = null;
  #prevCpu = null;
  #lastLogAt = 0;
  #startedAt = Date.now();
  #cur = { cpu: null, memPct: null, memUsed: 0, memTotal: os.totalmem(), tempC: null, load: [0, 0, 0] };
  #peak = { cpu: null, mem: null, temp: null, load: null };

  /**
   * @param {object} [opts]
   * @param {number} [opts.intervalMs=2000]  sample period
   * @param {number} [opts.logEveryMs=300000] how often a `[sys]` summary is logged (0 = never)
   * @param {object} [opts.logger]
   */
  constructor({ intervalMs = 2000, logEveryMs = 5 * 60 * 1000, logger = null } = {}) {
    this.#interval = intervalMs;
    this.#logEvery = logEveryMs;
    this.#logger = logger;
  }

  start() {
    if (this.#timer) return;
    this.#prevCpu = cpuTimes();
    this.#lastLogAt = Date.now();
    this.#sample();
    this.#timer = setInterval(() => this.#sample(), this.#interval);
    this.#timer.unref?.();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  #sample() {
    const now = Date.now();
    const t = cpuTimes();
    if (this.#prevCpu) {
      const busy = t.busy - this.#prevCpu.busy;
      const total = t.total - this.#prevCpu.total;
      if (total > 0) this.#cur.cpu = round1((busy / total) * 100);
    }
    this.#prevCpu = t;

    const mem = readMemory();
    this.#cur.memTotal = mem.total;
    this.#cur.memUsed = mem.total - mem.available;
    this.#cur.memPct = round1((this.#cur.memUsed / mem.total) * 100);
    this.#cur.tempC = readTemp();
    this.#cur.load = os.loadavg().map(round1);

    this.#bump('cpu', this.#cur.cpu, now);
    this.#bump('mem', this.#cur.memPct, now, { usedBytes: this.#cur.memUsed });
    this.#bump('temp', this.#cur.tempC, now);
    this.#bump('load', this.#cur.load[0], now);

    if (this.#logEvery && now - this.#lastLogAt >= this.#logEvery) {
      this.#lastLogAt = now;
      this.#logger?.info?.(`[sys] ${this.summary()}`);
    }
  }

  #bump(key, value, at, extra = {}) {
    if (value == null) return;
    if (!this.#peak[key] || value > this.#peak[key].value) this.#peak[key] = { value, at, ...extra };
  }

  /** One-line summary for the log. */
  summary() {
    const c = this.#cur;
    const p = this.#peak;
    return `cpu ${c.cpu ?? '?'}% · mem ${c.memPct ?? '?'}% (${mb(c.memUsed)}/${mb(c.memTotal)} MB)`
      + ` · load ${c.load.join(' ')}${c.tempC != null ? ` · ${c.tempC}°C` : ''}`
      + ` · peak cpu ${p.cpu?.value ?? '?'}% mem ${p.mem?.value ?? '?'}%`
      + `${p.temp ? ` ${p.temp.value}°C` : ''} · up ${Math.round(os.uptime() / 60)} min`;
  }

  /** Everything the About page shows. */
  snapshot() {
    return {
      cpu: this.#cur.cpu,
      cores: os.cpus().length,
      load: this.#cur.load,
      mem: { used: this.#cur.memUsed, total: this.#cur.memTotal, pct: this.#cur.memPct },
      tempC: this.#cur.tempC,
      uptimeSec: Math.round(os.uptime()), // the Pi itself (since power-on/boot)
      sessionSec: Math.round((Date.now() - this.#startedAt) / 1000), // this receiver process
      peak: this.#peak,
    };
  }
}

function cpuTimes() {
  let busy = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const { user, nice, sys, idle, irq } = c.times;
    busy += user + nice + sys + irq;
    total += user + nice + sys + idle + irq;
  }
  return { busy, total };
}

function readMemory() {
  const total = os.totalmem();
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return { total, available: Number(m[1]) * 1024 };
  } catch { /* not Linux */ }
  return { total, available: os.freemem() };
}

function readTemp() {
  try {
    const v = Number(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8').trim());
    return Number.isFinite(v) && v > 0 ? round1(v / 1000) : null;
  } catch {
    return null;
  }
}

const mb = (b) => Math.round((b || 0) / 1048576);
