import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ResumeStore from '../src/ResumeStore.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-resume-')), 'resume.json');
const quiet = { warn() {} };

test('remembers a mid-video position and persists it', () => {
  const file = tmpFile();
  const a = new ResumeStore(file, quiet);
  a.update('abcdefghijk', 312.7, 1200);
  a.flush();
  const b = new ResumeStore(file, quiet);
  assert.equal(b.get('abcdefghijk'), 312);
  assert.equal(b.get('unknownvid1'), 0);
});

test('ignores the first seconds and forgets finished videos', () => {
  const s = new ResumeStore(tmpFile(), quiet);
  s.update('vid00000001', 8, 600);
  assert.equal(s.get('vid00000001'), 0);
  s.update('vid00000001', 300, 600);
  assert.equal(s.get('vid00000001'), 300);
  s.update('vid00000001', 590, 600); // within the last 30 s → watched
  assert.equal(s.get('vid00000001'), 0);
  s.update('vid00000002', 300, 600);
  s.finished('vid00000002');
  assert.equal(s.get('vid00000002'), 0);
});

test('never stores live streams (no duration)', () => {
  const s = new ResumeStore(tmpFile(), quiet);
  s.update('livestream1', 500, 0);
  assert.equal(s.get('livestream1'), 0);
});
