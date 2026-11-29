# Changelog

The app version is `<Jellyfin Web major>.<minor>.<build>`: the build number grows with every change of the app.

## 12.4 (first release of the fork)

Based on [jellyfin/jellyfin-tizen](https://github.com/jellyfin/jellyfin-tizen) at `31408c1`, built with Jellyfin Web 12.4.

### App
- **Jellyfin 12**: built with Jellyfin Web 12 (Jellyfin 12 disables the legacy authorization older web clients use: remote control, images and sign-in failed).
- **AVPlay player**: video and music on Samsung's native player, for TVs whose HTML5 player fails (2025 TVs with Tizen 9 after firmware updates) and for formats it doesn't play (FLAC). Automatic on Tizen 9+, selectable in *Settings → Client Settings*. Subtitles are drawn over the video from text; image subtitles are burnt in by the server. Skipping forward/back uses AVPlay's jumps, music seeks without restarting the stream, a loading indicator shows while the video buffers, secondary subtitles (two languages at once) are supported.
- **Device profile from the TV**: codecs the TV can't decode (e.g. AV1) are transcoded instead of failing; videos are limited to what the panel decodes (1080p, 4K including 4096x2160, 8K); no HDR on TVs without HDR; DTS on 2023+ TVs (Tizen 7+) that report it. With AVPlay, *Burn in subtitles: All* and *Always remux FLAC* are kept.
- **DTS and TrueHD become Dolby Digital 5.1**: audio the TV can't play is transcoded to AC3 (E-AC3) instead of AAC. Samsung TVs since 2018 have no DTS, and a stream with multichannel AAC next to copied video didn't start (seen on a QE55Q77A with a 4K H.264 file and DTS-HD MA).
- **Playback info**: the overlay (yellow key, or the gear menu) is filled while the video is paused or buffering too: Jellyfin Web fills it on time updates only, so opened from the menu with the remote - the video paused - it stayed empty. With AVPlay it also shows how often and how long the video stopped to buffer, the bitrate of the stream and, on TVs that report it, the network speed (in the language of the UI; the network speed at each stop is in the log too). Live rows: state (with the buffering progress), position, session time, longest stop. The overlay has two columns on a TV.
- **Client settings**: video player (Auto / AVPlay / HTML5), automatic log upload, send the log, TV and codec information.
- **Logs**: the recent log is sent to the server (*Dashboard → Logs*) after a playback error and on request; access tokens are hidden.
- **Server discovery**: servers on the local network are listed on the Add Server page (HTTP 8096, HTTPS 8920, base URL `/jellyfin`, subnets of known servers); the first start connects to one. Known addresses and the router's neighbourhood are asked first; with a saved server the network isn't scanned at startup; a found server never changes the address of a saved one.
- **Remote**: media keys registered in one batch; the Pause key works. During video: red - subtitles, green - audio track, yellow - playback info, blue - aspect ratio, 0-9 - jump to 0-90 %, Channel ▲▼ - next/previous episode.
- **Screensavers**: the TV screensaver is off during playback; OLED TVs get the Jellyfin logo screensaver by default.
- **Standby**: playback pauses when the app is hidden; the page is refreshed in place after 15 min, the app reloaded after 6 h.
- **Sign-in**: the Quick Connect code is shown on the login page (no dialog to close); the on-screen keyboard no longer shrinks the page while typing.
- **Quick Connect**: leaving the login page (e.g. to choose another server) stops asking the server about the shown code. It went on every 5 seconds for 10 minutes, and a code authorized later would have signed the TV in to the server that was left.
- No hang on the splash screen if a TV API doesn't answer; the right UI size on 4K and 8K windows; external links open in the TV browser; the TV model is the device name; texts of the app in the language chosen in Jellyfin.
- Every build has its own version.

### Fixed before the release (full review)
- AVPlay: after a video the page stayed transparent (no backdrop); a stop while the next item loaded left it "playing" for the server; a start at a resume position could hang on TVs that don't answer the early seek; pause, track changes and aspect ratio during a seek were lost; pausing while loading didn't stick; a refused volume API flooded the log; values of the file in the playback info weren't escaped.
- The TV screensaver stayed off after the HTML5 player was stopped (burn-in risk on OLED).
- The Pause key did nothing on Tizen 3; colour, number and Channel keys acted on theme videos.
- The found-server list took the focus away; the log could exceed the server limit with non-latin text and its upload had no timeout.
- NAS updater: DSM notifications from the container never arrived and stalled it for 5 minutes; a failed `--reinstall` left the TV without the app but "up to date"; the lock could be taken by a second run; nothing had a timeout; stopping the container skipped the cleanup; TVs in standby counted as ready; a password ending with `=` was cut.
- Certificate tool: TVs of the old certificate could be dropped and a new author created silently; the login could hang on an idle browser connection; tracebacks and a mixed set of files on write errors; no check that Samsung signed every TV.

### Build and tools
- Dependency-free build for Jellyfin Web 10.9+ with clear errors; CSP allows `blob:` (subtitle workers, comics reader). The adapter modules are joined into one `www/tizen.js` with a source map; only the files in `tools/app-files.txt` go into the package.
- GitHub Actions publish a build for every Jellyfin Web release (`jellyfin-tizen-<web tag>`) and the NAS updater image (`ghcr.io/jampirex/jellyfin-tizen-updater`).
- `tools/certificate-app`: a Windows app (Tauri) that creates the Samsung certificate straight into a chosen folder, e.g. the certificate folder on the NAS; `tools/certificate`: the same as a Python script.
- `tools/dsm`: keep TVs up to date from a Synology NAS (Container Manager project): download, sign and install the build matching the server, DSM notifications. Night updates: a TV that is off is woken with Wake-on-LAN within the chosen hours, updated and turned off again (verified on a QE55Q77A). A Jellyfin server that is busy or restarting doesn't skip the update: its last known version is used. `UPDATE_CHANNEL=release` installs only stable releases.
- NAS updater: the app is signed and installed in one Tizen SDK container that stays running (`jellyfin-tizen-sdk`), not in a container per installation: DSM reported each of those as "stopped unexpectedly" after every update. Nothing of the NAS is mounted into it (the files of a run are copied in and removed), so the certificate directory may be anywhere.
- Stable releases `v<app version>` (the Release workflow) with the app, its notes and the certificate app; the builds `jellyfin-tizen-<web tag>` are updated in place, so a download never sees a half-replaced build.
- Tests: adapter with a fake TV, AVPlay player, real Jellyfin Web boot in CI, packaging, NAS scripts, certificate tool.
