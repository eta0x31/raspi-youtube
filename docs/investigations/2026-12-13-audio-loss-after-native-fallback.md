# Audio loss after a native-fallback video ends (open)

Status: **open, not fixed.** Investigated live on the Pi on 2026-12-13 (Wi-Fi, LOG TAG #54).

## Symptom

Sound is fine at first, then becomes choppy, then disappears completely. The
video keeps playing with picture. Closing and reopening the video did not bring
the sound back at the time. A few minutes later it worked again without anyone
changing anything.

## Timeline of LOG TAG #54 (times in UTC, as logged by the receiver)

```
20:33:39  native fallback 9GABfoZa33E: embedding disabled by uploader — playing it in the YouTube TV app
21:00:55  ended (native) 9GABfoZa33E @ 1634s/1634s
21:00:56  load b7uXLFY7v8o            ← autoplay, back in the normal embed player
21:00:57  [audio] pcm vc4hdmi0 XRUN
21:00:59  [audio] pcm vc4hdmi0 RUNNING  ← playing, but silent from here on
21:01:51  stop
21:01:57  [audio] pcm vc4hdmi0 closed
21:02:20  load YVjhax-6_Ys            ← user reopened: still silent (user report)
21:02:43  load YVjhax-6_Ys            ← reopened again: still silent
21:02:57  LOG TAG #54 (load 5.5 · peak cpu 97.9% · vc4hdmi0 RUNNING · player paused @ 8s · vol 100)
21:06:26  same player instance played again → sound OK
```

The trigger was the **natural end of a native-fallback video** (a video with
embedding disabled, which plays in the hidden youtube.com/tv frame), followed by
the next video in the normal YouTube embed.

## What was verified live

| Check | Result |
|---|---|
| Embed `<video>` `muted` / `volume`, `movie_player.isMuted()` / `getVolume()` | not muted, 1.0 / 100 |
| Audio actually decoded (`webkitAudioDecodedByteCount`, CDP `Media` domain) | yes, Opus decodes, no player errors |
| Web Audio contexts in the embed / tv / RaspiCast frames (CDP `WebAudio`) | none, so audio is not routed through a graph |
| `chrome://media-internals` audio tab while silent | exactly 1 output controller (renderer of the youtube.com frames), status `started`, volume 1 |
| `chrome://media-internals` audio focus | one session, `Gain Active Playing`, no ducking |
| ALSA `/proc/asound/card0/pcm0p/sub0/status` while silent | `RUNNING`, owned by Chromium's AudioService |
| Direct ALSA test tone (`speaker-test`), bypassing Chromium | **audible**, so HDMI and TV are fine |
| `aplay` with a deliberate 1.2 s underrun | audible before **and after** the underrun, so ALSA/iec958 XRUN recovery is fine |
| Chromium AudioService `SIGSTOP` for 0.5 s during embed playback (forced underrun) | short dropout, then sound comes back. **A plain XRUN does not cause this.** |
| Pause until the ALSA device is `closed` (~17 s), then resume | **sound back**. This is the only remedy that has been proven to work. |
| Switching from a playing native video to an embed video by picking it (`playLocal`) | sound OK |

Reproduction (native video seeked to a few seconds before its end, let it end,
autoplay continues in the embed): **silent in 1 of 2 attempts**, so the bug is
intermittent. Including TAG #54, it occurred 2 of 3 times on a natural native end.

### Additional facts

- The HDMI ALSA device is **exclusive** (`vc4-hdmi.conf`: iec958 → hw, no dmix).
  A second open fails with `Device or resource busy`. No PulseAudio/PipeWire is
  installed, and Chromium talks to ALSA `default` directly.
- The embed and the leanback (youtube.com/tv) frames are same-site, so they share
  one renderer. Their players feed one shared output stream, and only one
  output controller exists.
- When the native video ends, leanback's WebMediaPlayer is destroyed
  (`kEnded` → `kWebMediaPlayerDestroyed`). The stream it was feeding underruns
  (`XRUN`), and the embed's new player starts 1–2 s later while that output
  is still open.
- Pausing makes Chromium stop the stream. After ~5–17 s of idle it closes the ALSA
  device. A fresh open on resume plays correctly.

## Conclusion so far

Excluded: HDMI/TV, ALSA, a plain underrun, muted/volume-0 players, Web Audio,
media-session ducking.

Chromium itself produces the silence. The most likely cause is that the embed
player inherits the audio output path that was built while the native video
played in the leanback frame. In some cases that path then delivers only silence,
although Chromium reports everything as healthy. The exact mechanism inside
Chromium is not proven.

The high load during TAG #54 (load 5.5, peak CPU 97.9 %) probably caused the
"choppy" phase before the silence. It is not the root cause, since a forced
underrun alone recovers.

Unexplained: at 21:02:20 the device had been closed for ~23 s before the reopen,
and the user still reported silence. A start-up underrun under the high load at
that time could have broken it again, but this is not verified.

## Fix options (none implemented yet)

1. **Targeted reset:** when a native-fallback video ends naturally, hold the next
   video until the receiver's AudioMonitor reports `vc4hdmi0 closed`, then start
   it. This is proven to restore sound. Cost: a few seconds of delay (up to ~17 s
   measured) on every native → embed transition.
2. **Faster alternatives, untested** because the bug is intermittent: a short
   2 s pause/resume, or reloading the embed iframe after a native end.
3. **Diagnostics first:** log a "possible audio loss" marker with the
   media-internals and ALSA state after every native → embed transition, and
   wait for the next real occurrence.
4. **PipeWire:** unlikely to help with this specific issue, because the forced XRUN
   already recovers.

## Useful commands (on the Pi)

```bash
journalctl -u raspicast-receiver | grep -n "LOG TAG #54"
journalctl -u raspicast-receiver --since "-10min" | grep -E "\[browser\]|\[audio\]|\[player\]|native"
cat /proc/asound/card0/pcm0p/sub0/status          # closed / RUNNING + owner_pid
fuser -v /dev/snd/*                               # who holds the device (sudo)
curl -s localhost:9222/json                       # CDP targets: localhost:8099, youtube.com/embed, youtube.com/tv
# trigger playback from the Pi itself (localhost bypasses the access gate):
curl -XPOST -H 'content-type: application/json' localhost:8099/command \
  -d '{"action":"playLocal","videoId":"9GABfoZa33E"}'   # embedding disabled → native fallback
curl -XPOST -H 'content-type: application/json' localhost:8099/command -d '{"action":"seek","position":1626}'
```

The media-internals state can be read over CDP with `Target.createTarget`
(`chrome://media-internals/#audio`, `background: true`). Then read the
Output Controllers and Streams panels, and close the target again.
