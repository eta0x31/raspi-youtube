# RaspiCast end-to-end tests

The suite checks a **real RaspiCast device** from your computer: the TV menus,
settings, every way to play a YouTube video, the phone pages (remote, settings,
screen share) and the remote-control protocols. Run it after a change to find
regressions. The test videos are generic and public, so runs stay comparable.

It drives the real TV. Videos play, menus open, and settings change. Every
setting a test changes is restored afterwards.

## Setup (once)

```bash
cd e2e
npm install
npx playwright install chromium
cp .env.example .env        # then edit .env: PI_HOST, SSH user/password
```

- `e2e/.env` is git-ignored and is not copied to the device by
  `deploy/dev-deploy.sh`. Your SSH password stays on your machine.
- Password auth needs `sshpass` (`brew install hudochenkov/sshpass/sshpass`).
  Leave `PI_SSH_PASS` empty to use your SSH key instead.
- **macOS:** the application firewall silently drops incoming WebRTC packets to
  Playwright's own headless browser, so the screen-share tests fail with
  "Connection lost". Set `E2E_BROWSER_CHANNEL=chrome` to use the installed
  Google Chrome.
- **VPN:** if the VPN routes the LAN away, add `PI_SSH_OPTS=-o BindInterface=en0`.
  The LAN tests (access gate, phone pages, DIAL, ECP) also need the device
  reachable directly. If you can't reach it, switch the VPN off.

## Run

```bash
npm test                  # everything (~15 min)
npm run test:cast         # casting matrix only
npm run test:ui           # TV menus + TV settings
npm run test:web          # access gate, web settings, web remote/ECP, screen share
npx playwright test -g "queue"   # one test by name
npm run report            # HTML report (TV screenshot attached to failures)
```

Each test writes `[e2e] START …` / `END …` lines into the device log, so a
failure is easy to find in `journalctl -u raspicast-receiver` or the session logs.

## What is covered

| File | Area |
|---|---|
| `00-health` | Bridge, kiosk connected, YouTube TV frame, DIAL, Roku ECP, HTTPS for screen share, stats/logs/voice/update APIs, settings shape |
| `10-access-gate` | APIs return 401 without the code; `/device` doesn't leak the code; wrong code; gate form sets the `rc_access` cookie; hub page `/go` |
| `20-kiosk-menu` | Home screen content; focus moves with the arrow keys; the YouTube, Screen share and Next tiles; app switcher (notch); colour keys (red/blue/yellow; green only with a microphone) |
| `30-tv-settings` | Every settings screen with the remote's keys: Clock, Accent, Player mode, Dimming, Background, Voice, Software update, About, Wi-Fi (read-only), Cast name; Back navigation; renaming (DIAL follows) and restoring the name |
| `40-web-settings` | `/config` on the phone: values, Clock and Accent (saved and applied live on the TV), Player stepper, background category, `#about` deep link, browser Back |
| `50-remote` | `/remote`: D-pad, OK/Back, launch buttons, Home, app switcher, typing into the TV keyboard. Roku ECP: keypress, launch, Select/Back |
| `60-screenshare` | HTTP page explains the certificate step; HTTPS sharing in "movie" and "pc" mode shows a moving picture on the TV; Stop ends it |
| `70-cast` | Phone casting in **both player modes** (see below) |
| `80-youtube-tv` | Sign-in state of the YouTube TV app; its cast screen (with screen id secret) is known to the receiver; playing a video picked on the TV without a phone, controlled with the remote |

### The casting matrix (`70-cast`)

A built-in sender (`lib/lounge.mjs`) acts like the YouTube phone app. It does a
DIAL launch, pairs with a pairing code and opens a Lounge session. Each step is
checked on both sides: the phone's view (Lounge events) and the TV's (the real
`<video>` element in the RaspiCast player or the YouTube TV app).

| | RaspiCast + fallback (`embed`) | YouTube TV only (`native`) |
|---|---|---|
| start, pause, play, seek, volume, stop | RaspiCast player | YouTube TV app, paired directly |
| cast the same video again after Stop | ✓ | ✓ |
| video with embedding disabled | handed to the YouTube TV app | YouTube TV app |
| queue: next / previous | ✓ | ✓ |
| TV remote play/pause, and the phone follows | ✓ | ✓ |
| cast right after a receiver restart | – | ✓ (needs `E2E_ALLOW_RESTART=1`) |

DIAL must report `running` while casting. Otherwise the phone never shows its
controls.

### Signed in / signed out

- **TV (YouTube TV app):** the suite can't sign the TV in or out. That needs
  your Google account on the TV, and no credentials belong in this repository.
  It reports the state it ran in. With `E2E_TV_ACCOUNT=signed-in` or
  `signed-out` it also fails when the device is in the other state. For the
  full matrix, run the suite once signed in and once signed out.
- **Phone:** the built-in sender is a **signed-out** phone. A signed-in phone
  pairs through exactly the same DIAL and pairing-code path. The extra
  signed-in features (your account's queue, "Link with TV code") need a real
  phone. Check them by hand:
  1. Signed-in phone, same Wi-Fi → Cast icon → RaspiCast → video plays, phone
     shows its controls, pause/seek/volume work.
  2. Stop casting on the phone, cast the same video again → it plays.
  3. Repeat with player mode "RaspiCast + fallback" and "YouTube TV only".

## Test videos

Generic public videos only (`lib/videos.mjs`):

- embeddable: `jNQXAC9IVRw` ("Me at the zoo", 19 s) and `M7lc1UVf-VE`
  (YouTube Developers' IFrame API demo)
- embedding disabled: public FIFA World Cup 2026 highlights from SRF Sport.
  Rights-holder uploads can disappear, so the suite takes the first candidate
  that still exists and is still not embeddable. It *skips* the test (with a
  message) when none is left. Add newer candidates to the list then.

## Not covered automatically

- Signed-in phone features (above) and the YouTube TV sign-in itself
- Voice input without a USB microphone (the test skips)
- Wi-Fi connect/forget, software update install, reboot, deleting logs. These
  are destructive; the suite only checks their screens and read-only APIs.
- HDMI-CEC hardware: the tests send the same DOM keys that CEC produces.
