import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanTranscript, pickCaptureDevice, audioContext, normalize, HighPass } from '../src/Voice.js';

const tone = (amp, n = 16000) => Buffer.from(new Int16Array(n).map((_, i) => Math.round(amp * Math.sin(i / 5))).buffer);
const peakOf = (buf) => Math.max(...new Int16Array(buf.buffer, buf.byteOffset, buf.length / 2).map(Math.abs));

test('normalize: lifts quiet speech to a normal level, leaves loud audio alone', () => {
  const quiet = normalize(tone(1200)); // ~850 RMS, like the room mic
  assert.ok(peakOf(quiet) > 6000 && peakOf(quiet) <= 32767);
  const loud = tone(20000);
  assert.equal(normalize(loud), loud);
});

test('audioContext: fits the encoder window to the recording', () => {
  assert.equal(audioContext(2.5), 256); // short query: the minimum
  assert.equal(audioContext(5), 320);
  assert.equal(audioContext(15), 832); // the recording cap
  assert.equal(audioContext(40), 1500); // never above whisper's 30 s window
});

test('cleanTranscript: trims, drops the closing full stop and annotations', () => {
  assert.equal(cleanTranscript(' Lustige Katzenvideos aus der Schweiz.\n'), 'Lustige Katzenvideos aus der Schweiz');
  assert.equal(cleanTranscript('[BLANK_AUDIO] Linus Tech Tips! '), 'Linus Tech Tips');
  assert.equal(cleanTranscript('(Musik) Taylor Swift'), 'Taylor Swift');
  assert.equal(cleanTranscript('Hello,\n world?'), 'Hello, world');
});

test('cleanTranscript: rejects whisper hallucinations on silence', () => {
  assert.equal(cleanTranscript('Untertitel im Auftrag des ZDF, 2017'), '');
  assert.equal(cleanTranscript(' Vielen Dank.'), '');
  assert.equal(cleanTranscript('Thank you.'), '');
  assert.equal(cleanTranscript('[BLANK_AUDIO]'), '');
  assert.equal(cleanTranscript('...'), '');
  // but a real query that contains such words survives
  assert.equal(cleanTranscript('Thank you for the music ABBA'), 'Thank you for the music ABBA');
});

test('pickCaptureDevice: prefers a USB microphone, addressed by card id', () => {
  const listing = [
    '**** List of CAPTURE Hardware Devices ****',
    'card 2: Headphones [bcm2835 Headphones], device 0: bcm2835 Headphones [bcm2835 Headphones]',
    'card 3: Audio [AB13X USB Audio], device 0: USB Audio [USB Audio]',
    '  Subdevices: 1/1',
  ].join('\n');
  assert.deepEqual(pickCaptureDevice(listing), { device: 'plughw:CARD=Audio,DEV=0', name: 'AB13X USB Audio' });
});

test('pickCaptureDevice: falls back to the first card, null when none', () => {
  assert.equal(pickCaptureDevice('card 1: Mic [Some Mic], device 0: x [x]').device, 'plughw:CARD=Mic,DEV=0');
  assert.equal(pickCaptureDevice(''), null);
});

test('HighPass: removes 50 Hz hum, keeps speech frequencies', () => {
  const wave = (hz, n = 16000) => new Int16Array(n).map((_, i) => Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / 16000)));
  const level = (a) => Math.sqrt(a.slice(4000).reduce((sum, v) => sum + v * v, 0) / (a.length - 4000));
  const hum = level(new HighPass().process(wave(50)));
  const voice = level(new HighPass().process(wave(1000)));
  assert.ok(hum < 8000 / Math.SQRT2 * 0.05, `50 Hz should drop >26 dB, got ${hum}`);
  assert.ok(voice > 8000 / Math.SQRT2 * 0.95, `1 kHz should pass, got ${voice}`);
});
