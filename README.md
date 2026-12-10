# RaspiCast

Turn a Raspberry Pi into a YouTube cast target for your TV. The YouTube app on
your phone lists it in the Cast menu, and videos play on the TV in **Chromium
with hardware H.264 decoding**.

- **Cast from the YouTube app.** DIAL discovery, Lounge pairing, the queue,
  seeking and volume come from
  [`yt-cast-receiver`](https://www.npmjs.com/package/yt-cast-receiver).
- **10-foot TV interface.** Home screen, player overlay, queue, settings and
  backgrounds (photos or videos), all driven by the TV remote over HDMI-CEC.
- **Browse YouTube on the TV.** youtube.com/tv runs in the kiosk as a video
  picker.
- **Screen share.** Show a computer's screen on the TV over WebRTC
  (`https://<pi>:8443/share`).
- **Phone remote.** A web remote at `/remote`, and Roku-ECP support for
  universal remote apps.
- **One-line install and in-app updates** from GitHub releases.

## Requirements

- Raspberry Pi 4 or 5
- Raspberry Pi OS **64-bit** (Debian 13 "trixie"). The Lite image is enough.
- A TV on HDMI. For the TV remote, enable HDMI-CEC on the TV (Anynet+,
  Bravia Sync, SimpLink, …).

## Installation

1. Flash Raspberry Pi OS (64-bit) with Raspberry Pi Imager. In the Imager
   settings, create a user, enable SSH and set up Wi-Fi if you need it.
2. Boot the Pi, log in (keyboard or SSH) and run:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/eta0x31/raspi-youtube/main/install.sh | sudo bash
   ```

This installs the latest release and everything it needs: system packages,
Node.js, the receiver service, the kiosk (cage + Chromium), the HDMI-CEC
remote, and a silent boot with the logo splash. The Pi reboots straight into
the TV interface when the install is done.

Options are passed as environment variables after `sudo` and remembered for
later updates:

| Variable | Default | |
|---|---|---|
| `RASPICAST_USER` | the user that ran `sudo` | runs the kiosk and the receiver |
| `DEVICE_NAME` | `RaspiCast` | cast name in the YouTube app (can also be changed in Settings) |
| `RASPICAST_VERSION` | latest release | a release tag, or `main` |
| `WIFI_SSID` | — | Pi 4 only: harden this Wi-Fi profile against brcmfmac firmware crashes |
| `WIFI_COUNTRY` | `CH` | regulatory country used for that workaround |

```bash
curl -fsSL https://raw.githubusercontent.com/eta0x31/raspi-youtube/main/install.sh | sudo DEVICE_NAME="Living Room" bash
```

## Updates

The receiver checks GitHub for a new release shortly after boot and every few
hours after that. When it finds one, the home screen shows a dialog with the
release notes:

- **Install now** starts the update and shows a progress bar with the live
  installer log. When the update is done, the TV restarts into the new
  version.
- **Later** hides the dialog until the next boot.

**Settings › Software update** shows the installed and the latest version, and
can check for updates and install them at any time. **All versions** lists
every release, so you can also reinstall the current version or **downgrade**
to an older one.

An update runs the same installer as the first install, so a release can change
the whole system, including packages, services, the boot splash and boot
options. If boot settings change, the progress screen offers a restart.

Updates are safe:

- Each release is installed in its own directory. `/opt/raspicast/current`
  only switches to it after it has been installed.
- If the new version does not start, the previous version is restored
  automatically.
- Settings, the access code and logs live in `/opt/raspicast/data` and are
  kept across updates and downgrades.
- An update deletes what is no longer used: releases older than the previous
  one, and the files that earlier releases created and the new one does not
  need any more (listed in `deploy/obsolete.txt`).

To update from a shell, run the install command again, or install a specific
version:

```bash
sudo raspicast-update            # latest release
sudo raspicast-update v1.0.0     # a specific release (also for downgrades)
```

### Publishing a release

Tag the commit and create a GitHub release, for example `v1.1.0`. Write the
release notes in the release body: the TV shows them in the update dialog.
Release tags must look like `vMAJOR.MINOR.PATCH`.

## Home-screen background

Settings › Background chooses what the home screen shows. Nothing is stored on
the device: every photo and video is loaded from the internet when it is shown.

- **Photos** come from [Pexels](https://www.pexels.com) in the chosen category
  (Street photography, Animals & wildlife, Mountains & landscapes, … or Mix),
  only large landscape originals. Photos need a free
  [Pexels API key](https://www.pexels.com/api/): enter it under Settings ›
  Background › Pexels API key. On the phone settings page, tap the text field
  to type or paste it.
- **Videos** are long YouTube videos in the chosen category (Fireplace,
  Campfire, Drone flights, Ocean waves, …), played muted and without controls.
  Each one starts at a random point.

A new photo or video follows after the chosen time. Shown items are
remembered, so the screen rarely repeats itself. Without a Pexels key or an
internet connection, the home screen uses a plain background. The categories
and their search terms are in `public/ui/background-catalog.js`.

## Using it

| Remote | Action |
|---|---|
| Arrows / OK / Back | navigate the interface |
| Up at the top edge | app switcher |
| 🔴 red / 🔵 blue | YouTube / screen share |

On the home screen, the QR code opens the settings page on your phone. Pages
opened from another device ask for the 6-digit access code shown on the TV.

## Layout on the Pi

```
/opt/raspicast/releases/<version>   installed releases (active + previous)
/opt/raspicast/current              → the active release
/opt/raspicast/data                 settings, logs, certificate, update.log
/etc/raspicast/install.env          install options (reused by updates)
```

Services: `raspicast-receiver` (Node), `raspicast-kiosk` (cage + Chromium),
`raspicast-cec` (TV remote), and `raspicast-update@<version>` (the updater).

```bash
journalctl -u raspicast-receiver -u raspicast-kiosk -f
```

## Development

```bash
npm install
npm test
dev/dev.sh               # receiver + local Chromium kiosk (macOS)
```

`dev/install.sh` installs ungoogled-chromium, which, unlike Google Chrome, still
loads the unpacked `extensions/force-h264` extension. In a source checkout, the
device data (`.settings.json`, `logs/`, …) is written to the repository root
and ignored by git.

To try the update screens without a real release, start the receiver with
`RASPICAST_MOCK_UPDATE=1`.

To install the working tree on a Pi without making a release:

```bash
deploy/dev-deploy.sh <user>@<pi-host>        # sync, install, restart
deploy/dev-deploy.sh <user>@<pi-host> logs
```

### How it works

```
phone YouTube app ──DIAL/Lounge──► receiver (Node, src/receiver.js)
      ◄── position/duration ─────── BrowserPlayer ◄──SSE / POST──► Chromium kiosk
```

`src/BrowserPlayer.js` implements `yt-cast-receiver`'s `Player` interface by
forwarding commands to a YouTube IFrame player in the kiosk and reporting its
state back, so the phone's timeline, seek bar and queue stay in sync. The
`force-h264` extension makes YouTube serve H.264 so that the Pi's hardware
decoder handles it (VP9/AV1 would be decoded in software and stutter), and
hides YouTube's own UI.

| Path | |
|---|---|
| `src/` | receiver, bridge (Express + SSE), player, updater, system APIs |
| `public/` | the kiosk page: apps (`apps/`), player UI (`player/`), home and settings (`ui/`), styles |
| `extensions/force-h264/` | Chromium extension (H.264, UI hiding, ad skipping, TV browse) |
| `pi/` | kiosk launcher, Chromium flags, CEC setup, root helpers |
| `install.sh`, `deploy/` | installer/updater, system setup, boot splash |

## License

[MIT](LICENSE)
