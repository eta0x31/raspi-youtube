// Remote — one place that turns a "button" from any remote into an action on the
// TV. Used by the phone web remote (/remote → POST /api/remote) and by the Roku
// ECP emulation (universal remote apps such as TVRem).
//
// Most buttons become real key presses in the kiosk (KeyInjector), with the same
// DOM keys the HDMI-CEC remote produces, so every screen (home, settings, player,
// YouTube TV) reacts exactly as it does to the TV remote. A few buttons have no
// key equivalent and are app actions pushed to the page over SSE instead (Home,
// the app switcher, launching an app).

// Logical button → DOM key. keyCode = Windows virtual-key code Chromium expects.
export const KEYS = {
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  ok: { key: 'Enter', code: 'Enter', keyCode: 13 },
  // Same key the Pi's CEC remote sends; every app (incl. YouTube TV) handles it.
  back: { key: 'BrowserBack', code: 'BrowserBack', keyCode: 166 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  playpause: { key: 'MediaPlayPause', code: 'MediaPlayPause', keyCode: 179 },
  rewind: { key: 'MediaRewind', code: 'MediaRewind', keyCode: 227 },
  forward: { key: 'MediaFastForward', code: 'MediaFastForward', keyCode: 228 },
  next: { key: 'MediaTrackNext', code: 'MediaTrackNext', keyCode: 176 },
  previous: { key: 'MediaTrackPrevious', code: 'MediaTrackPrevious', keyCode: 177 },
  volup: { key: 'AudioVolumeUp', code: 'AudioVolumeUp', keyCode: 175 },
  voldown: { key: 'AudioVolumeDown', code: 'AudioVolumeDown', keyCode: 174 },
  mute: { key: 'AudioVolumeMute', code: 'AudioVolumeMute', keyCode: 173 },
  red: { key: 'ColorF0Red', code: 'ColorF0Red', keyCode: 403 },
  green: { key: 'ColorF1Green', code: 'ColorF1Green', keyCode: 404 },
  yellow: { key: 'ColorF2Yellow', code: 'ColorF2Yellow', keyCode: 405 },
  blue: { key: 'ColorF3Blue', code: 'ColorF3Blue', keyCode: 406 },
};

// Buttons handled by the app manager (public/apps/manager.js, msg type 'remote').
// 'voice' starts voice input on the TV (or finishes it while listening).
export const ACTIONS = new Set(['home', 'apps', 'voice']);

// Apps a remote can launch directly (manager app ids).
export const APPS = [
  { id: 'tvbrowse', name: 'YouTube' },
  { id: 'screenshare', name: 'Screen Cast' },
];

export default class Remote {
  #injector;
  #bridge;
  #log;

  constructor({ injector, bridge, logger = console }) {
    this.#injector = injector;
    this.#bridge = bridge;
    this.#log = logger;
  }

  /** Press a logical button. Resolves { ok, error? }. */
  async button(name) {
    try {
      if (ACTIONS.has(name)) {
        if (!this.#bridge.send({ type: 'remote', action: name })) throw new Error('TV page not connected');
        return { ok: true };
      }
      // Delete inside YouTube TV edits its search text (a Backspace KEY would be
      // BACK there) — handled by the Browse app, see public/apps/tvbrowse.js.
      if (name === 'backspace' && (await this.#foreground()) === 'tvbrowse') {
        return this.#sendRemote({ action: 'backspace' });
      }
      const k = KEYS[name];
      if (!k) return { ok: false, error: `unknown button "${name}"` };
      await this.#injector.press(k);
      return { ok: true };
    } catch (err) {
      this.#log.warn?.(`[remote] ${name}: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  /** Type text into the focused field on the TV. */
  async text(str) {
    if (typeof str !== 'string' || !str) return { ok: false, error: 'no text' };
    try {
      // YouTube TV turns several letters into remote shortcuts (e = rewind,
      // x = back …), so text for it goes through its own on-screen keyboard.
      if ((await this.#foreground()) === 'tvbrowse') return this.#sendRemote({ action: 'text', text: str.slice(0, 200) });
      await this.#injector.text(str.slice(0, 200));
      return { ok: true };
    } catch (err) {
      this.#log.warn?.(`[remote] text: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  // The app currently in front on the TV (manager id), or null if unknown.
  async #foreground() {
    try { return await this.#injector.evaluate('window.__apps ? window.__apps.current() : null'); } catch { return null; }
  }

  #sendRemote(msg) {
    return this.#bridge.send({ type: 'remote', ...msg }) ? { ok: true } : { ok: false, error: 'TV page not connected' };
  }

  /** Bring an app to the front (see APPS). */
  launch(id) {
    if (!APPS.some((a) => a.id === id)) return { ok: false, error: 'unknown app' };
    return this.#bridge.send({ type: 'remote', action: 'launch', app: id })
      ? { ok: true }
      : { ok: false, error: 'TV page not connected' };
  }
}
