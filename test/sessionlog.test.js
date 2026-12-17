import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import SessionLog from '../src/SessionLog.js';
import { sanitizeName } from '../src/SystemApi.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-log-'));
const files = (dir) => fs.readdirSync(dir).sort();

test('rotates at maxBytes and keeps at most keepFiles old files', () => {
  const dir = tmp();
  const log = new SessionLog(dir, { maxBytes: 64 * 1024, keepFiles: 2 });
  const line = 'x'.repeat(1000);
  for (let i = 0; i < 400; i += 1) log.write('info', line); // ~420 KB → several rotations
  log.close();
  assert.deepEqual(files(dir), ['raspicast.1.log', 'raspicast.2.log', 'raspicast.log']);
  for (const f of files(dir)) assert.ok(fs.statSync(path.join(dir, f)).size <= 64 * 1024 + 1100, f);
  const s = log.stats();
  assert.ok(s.fileBytes < 64 * 1024);
  assert.ok(s.lines > 0 && s.lines < 400);
});

test('counts existing lines on startup', async () => {
  const dir = tmp();
  const a = new SessionLog(dir);
  a.write('info', 'one'); a.write('warn', 'two');
  a.close();
  await new Promise((r) => setTimeout(r, 50)); // let the stream flush
  const b = new SessionLog(dir);
  assert.equal(b.stats().lines, 4); // 2 session markers + 2 lines
  b.close();
});

test('disable stops disk writes but keeps the ring; since() pages by seq', () => {
  const dir = tmp();
  const log = new SessionLog(dir, { enabled: false });
  log.write('info', 'hello');
  assert.equal(log.stats().writing, false);
  assert.deepEqual(files(dir), []);
  const first = log.since(0);
  assert.equal(first.lines.length, 2);
  log.write('info', 'again');
  const next = log.since(first.seq);
  assert.equal(next.lines.length, 1);
  assert.match(next.lines[0], /again$/);
});

test('clear removes files and resets counters', async () => {
  const dir = tmp();
  const log = new SessionLog(dir);
  for (let i = 0; i < 10; i += 1) log.write('info', `l${i}`);
  log.clear();
  assert.equal(log.stats().lines, 1); // the "logs cleared" marker
  log.close();
});

test('sanitizeName', () => {
  assert.equal(sanitizeName('  Wohn<zimmer>   TV  '), 'Wohnzimmer TV');
  assert.equal(sanitizeName('a'.repeat(50)).length, 32);
  assert.equal(sanitizeName(null), '');
});

test('exportSources: live file, previous chunk right after a rotation, ring when off', () => {
  const dir = tmp();
  const log = new SessionLog(dir, { maxBytes: 64 * 1024, keepFiles: 2 });
  log.write('info', 'hello');
  let s = log.exportSources();
  assert.deepEqual(s.files.map((f) => path.basename(f)), ['raspicast.log']);
  assert.equal(s.ring, null);
  for (let i = 0; i < 70; i += 1) log.write('info', 'x'.repeat(1000)); // → one rotation
  s = log.exportSources();
  assert.deepEqual(s.files.map((f) => path.basename(f)), ['raspicast.1.log', 'raspicast.log']);
  assert.deepEqual(log.exportSources(1).files.map((f) => path.basename(f)), ['raspicast.log']);
  log.clear();
  log.setEnabled(false);
  fs.rmSync(path.join(dir, 'raspicast.log'), { force: true });
  s = log.exportSources();
  assert.deepEqual(s.files, []);
  assert.ok(s.ring.some((l) => l.includes('logs cleared')));
  log.close();
});
