// Software updates from GitHub releases.
//
// - The installed version is the RELEASE file install.sh writes into the release
//   directory ("dev" when running from a source checkout, see paths.js).
// - The latest version is the newest non-draft, non-prerelease GitHub release of
//   RASPICAST_REPO. The release list (for downgrades) comes from the repo's
//   releases Atom feed, which — unlike the anonymous API (60 requests/h per IP) —
//   has no rate limit.
// - An install runs `install.sh` as the systemd unit raspicast-update@<version>
//   (root, outside the receiver's cgroup — it restarts the receiver near the
//   end). The receiver starts it through the root helper raspicast-update-ctl via
//   passwordless sudo (deploy/setup.sh). Output goes to <data dir>/update.log;
//   progress lines look like `::progress <pct> <text>`, and a run ends with
//   `::done <version>` or `::error <message>`.
//
// Routes (under /api/update, gated for the LAN like /api/system):
//   GET  /api/update?check=1        installed vs. latest (?check=1 asks GitHub now)
//   GET  /api/update/releases       every release, newest first (install/downgrade)
//   POST /api/update                { version? } install that release (default: latest)
//   GET  /api/update/status?offset= progress + the log from `offset` on
//   POST /api/update/dismiss        { version } "Later": no prompt for it until reboot
//   POST /api/update/reboot         reboot when an update changed boot settings
//   GET  /api/version               installed version (health check, not gated)
//
// RASPICAST_MOCK_UPDATE=1 simulates all of this for UI development.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { currentVersion, dataPath } from './paths.js';

const execFileP = promisify(execFile);

const REPO = process.env.RASPICAST_REPO || 'eta0x31/raspi-youtube';
const UNIT_FILE = '/etc/systemd/system/raspicast-update@.service';
const CTL = '/usr/local/sbin/raspicast-update-ctl';
const LOG_PATH = dataPath('update.log');
const REBOOT_FLAG = '/run/raspicast/reboot-required';
const MOCK = !!process.env.RASPICAST_MOCK_UPDATE;
const UA = 'raspicast-updater';

/** A successful GitHub check is reused for this long. */
const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
/** After a failed check (offline at boot), try again this soon. */
const RETRY_MS = 2 * 60 * 1000;
/** First background check after start (give the network time to come up). */
const FIRST_CHECK_MS = 20 * 1000;
const LOG_CHUNK_MAX = 256 * 1024;
/** Release tags we can install (also a valid systemd instance name). */
const TAG_RE = /^[A-Za-z0-9._-]{1,64}$/;

export class UpdateError extends Error {}

// --- Versions ------------------------------------------------------------------

function parseVersion(v) {
  const m = String(v).match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Compare two release tags: <0, 0, >0 (unparseable tags sort last). */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** The release tag an installed version came from ("v1.2.0+20261209…" → "v1.2.0"). */
const baseTag = (v) => String(v).split('+')[0];

/** Is `latest` newer than the installed `current`? */
export function isNewer(latest, current) {
  if (!parseVersion(latest)) return false;
  // Installed from the main branch: any release is an update.
  if (current === 'main' || current.startsWith('main+')) return true;
  if (!parseVersion(current)) return false; // "dev" builds are never auto-updated
  return compareVersions(latest, baseTag(current)) > 0;
}

// --- GitHub ----------------------------------------------------------------------

const decodeEntities = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&amp;/g, '&');

/** Release notes HTML (Atom feed) → plain text with bullet points. */
function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<li[^>]*>/gi, '\n• ')
      .replace(/<\/(p|h\d|ul|ol|div)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/\n{3,}/g, '\n\n').trim();
}

/** Markdown release notes (API) → plain text suitable for the TV. */
function markdownToText(md) {
  return String(md || '')
    .replace(/\r/g, '')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*]\s+/gm, '• ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .trim();
}

async function fetchLatestFromApi() {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': UA },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return null; // no release yet
  // Rate limited: fall back to the release page (version only, no notes).
  if (!res.ok) return fetchLatestFromPage();
  const r = await res.json();
  return {
    version: r.tag_name,
    name: r.name || r.tag_name,
    notes: markdownToText(r.body),
    publishedAt: r.published_at,
    url: r.html_url,
  };
}

/** github.com/<repo>/releases/latest redirects to .../releases/tag/<tag>. */
async function fetchLatestFromPage() {
  const res = await fetch(`https://github.com/${REPO}/releases/latest`, {
    method: 'HEAD',
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const m = res.url.match(/\/releases\/tag\/([^/?#]+)$/);
  if (!m) return null; // no release yet
  const version = decodeURIComponent(m[1]);
  return { version, name: version, notes: '', publishedAt: null, url: res.url };
}

/** All releases from the Atom feed (newest first; no rate limit, ~10 newest). */
async function fetchReleaseList() {
  const res = await fetch(`https://github.com/${REPO}/releases.atom`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const xml = await res.text();
  const out = [];
  for (const [, entry] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const href = entry.match(/<link[^>]*href="([^"]+)"/)?.[1] ?? '';
    const tag = decodeURIComponent(href.match(/\/releases\/tag\/([^/?#"]+)/)?.[1] ?? '');
    if (!tag || !TAG_RE.test(tag) || !parseVersion(tag)) continue; // e.g. a media-only release
    const title = decodeEntities(entry.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? tag).trim();
    const updated = entry.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? null;
    const content = entry.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] ?? '';
    out.push({
      version: tag,
      name: title || tag,
      notes: htmlToText(decodeEntities(content)),
      publishedAt: updated,
      url: href,
      prerelease: /-/.test(tag),
    });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

// --- Mock data ---------------------------------------------------------------------

const MOCK_RELEASES = [
  { version: 'v1.1.0', name: 'v1.1.0', notes: 'Simulated release (RASPICAST_MOCK_UPDATE).\n\n• Example change one\n• Example change two', publishedAt: new Date().toISOString(), url: `https://github.com/${REPO}/releases`, prerelease: false },
  { version: 'v1.0.0', name: 'v1.0.0', notes: '• First release', publishedAt: '2026-12-01T10:00:00Z', url: `https://github.com/${REPO}/releases`, prerelease: false },
  { version: 'v0.9.0', name: 'v0.9.0', notes: '• Beta', publishedAt: '2026-11-20T10:00:00Z', url: `https://github.com/${REPO}/releases`, prerelease: false },
];

// --- Log parsing -----------------------------------------------------------------

function parseJob(log, running) {
  const job = {
    state: running ? 'running' : 'idle',
    progress: 0,
    step: '',
    version: null,
    target: null,
    error: null,
    rebootRequired: existsSync(REBOOT_FLAG),
  };
  let sawAny = false;
  for (const line of log.split('\n')) {
    if (!line.startsWith('::')) continue;
    sawAny = true;
    const [, kind, rest = ''] = line.match(/^::(\S+)\s?(.*)$/) ?? [];
    if (kind === 'progress') {
      const m = rest.match(/^(\d+)\s+(.*)$/);
      if (m) {
        job.progress = Number(m[1]);
        job.step = m[2];
      }
    } else if (kind === 'target') {
      job.target = rest.trim() || null;
    } else if (kind === 'done') {
      job.state = 'done';
      job.version = rest.trim() || null;
      job.progress = 100;
    } else if (kind === 'error') {
      job.state = 'failed';
      job.error = rest.trim();
    } else if (kind === 'reboot-required') {
      job.rebootRequired = true;
    }
  }
  if (job.state === 'idle' && sawAny) {
    // Log of a run that ended without a result (killed, power loss).
    job.state = 'failed';
    job.error = 'The update was interrupted.';
  }
  return job;
}

// --- Updater ---------------------------------------------------------------------

export default class Updater {
  #log;
  #lastCheck = null; // { at, latest, error }
  #checking = null;
  #releases = null; // { at, list, error }
  #dismissed = new Set(); // versions postponed with "Later" (until reboot)
  #startedAt = null; // set when this server started the unit
  #timer = null;
  #mock = null;

  constructor({ logger = console } = {}) {
    this.#log = logger;
    if (process.env.RASPICAST_UPDATE_CHECK !== '0') {
      this.#timer = setTimeout(() => this.#backgroundCheck(), FIRST_CHECK_MS);
      this.#timer.unref?.();
    }
  }

  get supported() {
    return MOCK || existsSync(UNIT_FILE);
  }

  // Check now and then: soon after a failed check (offline at boot), else every
  // CHECK_TTL_MS. The UI polls GET /api/update, which serves the cached result.
  async #backgroundCheck() {
    await this.info(true).catch(() => {});
    const delay = this.#lastCheck?.error ? RETRY_MS : CHECK_TTL_MS;
    this.#timer = setTimeout(() => this.#backgroundCheck(), delay);
    this.#timer.unref?.();
  }

  async #check() {
    try {
      const latest = MOCK ? MOCK_RELEASES[0] : await fetchLatestFromApi();
      this.#lastCheck = { at: Date.now(), latest, error: null };
      if (latest && isNewer(latest.version, currentVersion())) {
        this.#log.info?.(`[update] ${latest.version} is available (installed ${currentVersion()})`);
      }
    } catch (err) {
      const msg = err.name === 'TimeoutError' ? 'No answer from GitHub (offline?)' : err.message;
      this.#lastCheck = { at: Date.now(), latest: this.#lastCheck?.latest ?? null, error: msg };
    }
  }

  /** Installed vs. latest release. `force` asks GitHub now. */
  async info(force = false) {
    const c = this.#lastCheck;
    const fresh = c && !c.error && Date.now() - c.at < CHECK_TTL_MS;
    if (force || !fresh) {
      this.#checking ??= this.#check().finally(() => { this.#checking = null; });
      await this.#checking;
    }
    const current = MOCK ? (process.env.RASPICAST_MOCK_UPDATE_FROM || 'v1.0.0') : currentVersion();
    const latest = this.#lastCheck?.latest ?? null;
    const available = !!latest && isNewer(latest.version, current);
    const running = await this.#running();
    return {
      current,
      latest,
      available,
      // Show the "update available" prompt (unless postponed or one is running).
      prompt: available && this.supported && !running && !this.#dismissed.has(latest.version),
      running,
      online: !this.#lastCheck?.error,
      checkedAt: this.#lastCheck ? new Date(this.#lastCheck.at).toISOString() : null,
      error: this.#lastCheck?.error ?? null,
      supported: this.supported,
      repo: REPO,
    };
  }

  /** Every installable release, newest first, each marked installed / newer. */
  async releases(force = false) {
    const r = this.#releases;
    // An empty list is never reused: it may predate the first release.
    if (force || !r || r.error || !r.list.length || Date.now() - r.at > 10 * 60 * 1000) {
      try {
        const list = MOCK ? MOCK_RELEASES : await fetchReleaseList();
        this.#releases = { at: Date.now(), list, error: null };
      } catch (err) {
        const msg = err.name === 'TimeoutError' ? 'No answer from GitHub (offline?)' : err.message;
        this.#releases = { at: Date.now(), list: this.#releases?.list ?? [], error: msg };
      }
    }
    const current = MOCK ? (process.env.RASPICAST_MOCK_UPDATE_FROM || 'v1.0.0') : currentVersion();
    const base = baseTag(current);
    // GitHub's feed can lag behind a just-published release: always include
    // the latest release from the update check.
    const list = [...this.#releases.list];
    const latest = this.#lastCheck?.latest;
    if (latest && parseVersion(latest.version) && !list.some((rel) => rel.version === latest.version)) {
      list.push({ ...latest, prerelease: false });
      list.sort((a, b) => compareVersions(b.version, a.version));
    }
    return {
      current,
      error: this.#releases.error,
      releases: list.map((rel) => ({
        ...rel,
        installed: rel.version === base,
        newer: isNewer(rel.version, current),
        // Only a real release can be downgraded from (not "dev" or "main").
        older: !!parseVersion(base) && compareVersions(rel.version, base) < 0,
      })),
    };
  }

  dismiss(version) {
    if (version) this.#dismissed.add(String(version));
  }

  async #running() {
    if (MOCK) return !!this.#mock && Date.now() - this.#mock.start < this.#mock.lines.at(-1)[0];
    if (!existsSync(UNIT_FILE)) return false;
    try {
      const { stdout } = await execFileP('systemctl', [
        'list-units', '--no-legend', '--plain', '--state=activating,active,reloading', 'raspicast-update@*',
      ]);
      return stdout.trim().length > 0;
    } catch {
      return false;
    }
  }

  /** Install `version` (a release tag, "latest" or "main"): upgrade or downgrade. */
  async start(version = 'latest') {
    const v = String(version || 'latest');
    if (!TAG_RE.test(v)) throw new UpdateError(`Invalid version: ${v}`);
    if (MOCK) return this.#startMock(v);
    if (!existsSync(UNIT_FILE)) {
      throw new UpdateError('This installation cannot update itself (installed without install.sh).');
    }
    if (await this.#running()) return; // already running
    this.#startedAt = Date.now();
    try {
      await execFileP('sudo', ['-n', CTL, 'start', v]);
      this.#log.info?.(`[update] installing ${v}`);
    } catch (err) {
      this.#startedAt = null;
      throw new UpdateError(`Could not start the updater: ${(err.stderr || err.message).trim()}`);
    }
  }

  async reboot() {
    if (MOCK) throw new UpdateError('Reboot is simulated (RASPICAST_MOCK_UPDATE) — nothing happens.');
    try {
      await execFileP('sudo', ['-n', CTL, 'reboot']);
    } catch (err) {
      throw new UpdateError(`Reboot failed: ${(err.stderr || err.message).trim()}`);
    }
  }

  /** The whole log (for the job state) and the part from `offset` on. */
  async #readLog(offset) {
    const buf = await readFile(LOG_PATH);
    const reset = offset > buf.length;
    const from = reset ? 0 : offset;
    let end = Math.min(buf.length, from + LOG_CHUNK_MAX);
    if (end < buf.length) {
      // Cut at a line end, so no UTF-8 character is split.
      const nl = buf.lastIndexOf(10, end - 1);
      if (nl >= from) end = nl + 1;
    }
    return { whole: buf.toString('utf8'), text: buf.subarray(from, end).toString('utf8'), offset: end, reset };
  }

  async status(offset = 0) {
    if (MOCK) return this.#mockStatus(offset);
    const running = await this.#running();
    let mtime = 0;
    try {
      mtime = (await stat(LOG_PATH)).mtimeMs;
    } catch {
      /* no log yet */
    }
    // Just started: the unit has not truncated the old log yet.
    if (this.#startedAt && (mtime < this.#startedAt || !mtime)) {
      if (running || Date.now() - this.#startedAt < 15000) {
        return {
          job: { state: 'running', progress: 0, step: 'Starting the updater', version: null, target: null, error: null, rebootRequired: false },
          text: '',
          offset: 0,
          reset: offset > 0,
        };
      }
    }
    if (!mtime) return { job: parseJob('', running), text: '', offset: 0, reset: offset > 0 };
    const r = await this.#readLog(offset);
    const job = parseJob(r.whole, running);
    if (job.state !== 'running') this.#startedAt = null;
    return { job, text: r.text, offset: r.offset, reset: r.reset };
  }

  routes(app) {
    const fail = (res, err) =>
      res.status(err instanceof UpdateError ? 409 : 500).json({ ok: false, error: err.message });

    app.get('/api/version', (_req, res) => res.json({ current: currentVersion() }));

    app.get('/api/update', async (req, res) => {
      try { res.json(await this.info(req.query.check === '1')); } catch (err) { fail(res, err); }
    });
    app.get('/api/update/releases', async (req, res) => {
      try { res.json(await this.releases(req.query.check === '1')); } catch (err) { fail(res, err); }
    });
    app.post('/api/update', async (req, res) => {
      try {
        await this.start(req.body?.version || 'latest');
        res.json({ ok: true });
      } catch (err) { fail(res, err); }
    });
    app.get('/api/update/status', async (req, res) => {
      const raw = Number(req.query.offset ?? 0);
      const offset = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
      try { res.json(await this.status(offset)); } catch (err) { fail(res, err); }
    });
    app.post('/api/update/dismiss', (req, res) => {
      this.dismiss(req.body?.version);
      res.json({ ok: true });
    });
    app.post('/api/update/reboot', async (_req, res) => {
      try {
        await this.reboot();
        res.json({ ok: true });
      } catch (err) { fail(res, err); }
    });
  }

  // --- Mock ------------------------------------------------------------------------

  #startMock(version) {
    const target = version === 'latest' ? MOCK_RELEASES[0].version : version;
    const lines = [];
    let t = 0;
    const add = (dt, l) => lines.push([(t += dt), l]);
    add(300, '::progress 2 Checking for the latest version');
    add(300, `::target ${target}`);
    add(300, `Version: ${target}`);
    add(300, `::progress 5 Downloading ${target}`);
    add(1500, `::progress 8 Preparing release ${target}`);
    add(500, '::progress 10 System setup');
    add(400, '::progress 15 Installing system packages');
    for (let i = 0; i < 20; i++) add(120, `Get:${i + 1} http://deb.debian.org/debian trixie/main arm64 package-${i} [${(i * 37) % 900} kB]`);
    add(400, 'Reading package lists...');
    add(300, '::progress 35 Node.js 22');
    add(300, '::progress 45 Services and updater');
    add(300, '::progress 50 Boot splash and silent boot');
    add(300, '::progress 60 Installing Node packages');
    for (let i = 0; i < 8; i++) add(200, `added ${i * 12} packages in ${i}s`);
    add(500, '::progress 90 Starting the new version');
    add(2500, '::progress 97 Cleaning up');
    add(300, `::progress 100 RaspiCast ${target} is installed`);
    add(100, `::done ${target}`);
    this.#mock = { start: Date.now(), lines };
  }

  #mockStatus(offset) {
    if (!this.#mock) return { job: parseJob('', false), text: '', offset: 0, reset: false };
    const elapsed = Date.now() - this.#mock.start;
    const visible = this.#mock.lines.filter(([at]) => at <= elapsed).map(([, l]) => `${l}\n`).join('');
    const finished = elapsed >= this.#mock.lines.at(-1)[0];
    const job = parseJob(visible, !finished);
    const reset = offset > visible.length;
    const from = reset ? 0 : offset;
    return { job, text: visible.slice(from), offset: visible.length, reset };
  }
}
