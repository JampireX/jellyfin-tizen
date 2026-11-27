<h1 align="center">Jellyfin for Tizen</h1>
<h3 align="center">Part of the <a href="https://jellyfin.org">Jellyfin Project</a></h3>

---

<p align="center">
<img alt="Logo Banner" src="https://raw.githubusercontent.com/jellyfin/jellyfin-ux/master/branding/SVG/banner-logo-solid.svg?sanitize=true"/>
</p>

This is a fork of [jellyfin/jellyfin-tizen](https://github.com/jellyfin/jellyfin-tizen): Jellyfin for Samsung Smart TVs, updated for Jellyfin 12 and modern Tizen, with prebuilt builds and automatic installation from a Synology NAS.

## What's Different

**App** (`tizen/`, the adapter between Jellyfin Web and the TV):
* Builds with Jellyfin Web 12 (Jellyfin 12 disables the legacy authorization older web clients use).
* **AVPlay player**: video and music on the native player of the TV, for TVs whose HTML5 player fails (2025 TVs with Tizen 9) and for formats it doesn't play (FLAC). Used automatically on Tizen 9+, selectable in *Settings → Client Settings*. Subtitles are drawn over the video from text; image subtitles are burnt in by the server. Skipping forward/back uses the player's own jumps, music seeks without restarting the stream, a loading indicator shows while the video buffers, secondary subtitles (two languages at once) work.
* **Device profile from the TV**: codecs the TV says it can't decode (e.g. AV1) are transcoded instead of failing, videos are limited to what the panel decodes (1080p, 4K including 4096x2160, 8K), no HDR on TVs without HDR, DTS on 2023+ TVs that report it (Jellyfin Web turns DTS off on every Tizen 4+ TV). With AVPlay the *Burn in subtitles* and *Always remux FLAC* settings are kept.
* **Logs**: after a playback error the recent log is sent to the server (*Dashboard → Logs*), and by hand from *Client Settings*. Access tokens are hidden.
* **Remote**: media keys registered in one batch (unsupported keys are skipped), the separate Pause key works. During video: red - subtitles, green - audio track, yellow - playback info, blue - aspect ratio, 0-9 - jump to 0-90 %, Channel up/down - next/previous episode.
* Finds Jellyfin servers on the local network (HTTP 8096, HTTPS 8920, base URL `/jellyfin`, also the subnets of known servers): the Add Server page lists them, and the first start connects to one. Known addresses and the router's neighbourhood are asked first, so servers show up within a second; with a saved server the network isn't scanned at startup, and found servers never change the address of a saved one.
* Turns off the TV screensaver during playback (and turns it back on however playback ends); on OLED TVs turns on the Jellyfin logo screensaver for users who have none.
* Pauses when the app is hidden; after a standby refreshes the page in place (15 min+) or reloads the app (6 h+).
* Doesn't hang on the splash screen if a TV API doesn't answer. Normal UI size on 8K TVs. Opens external links in the TV browser, reports the TV model as the device name.

**Build:** a dependency-free gulp build (CSP allows `blob:` for subtitle workers) that joins the adapter modules into one `www/tizen.js` with a source map, clear errors for a missing or unsupported Jellyfin Web, tests (`npm test`).

**Tools:**
* [Prebuilt builds](#prebuilt-builds) for every Jellyfin Web release, made by GitHub Actions.
* [tools/certificate-app](tools/certificate-app/README.md): a Windows app (`.exe` in [Releases](https://github.com/JampireX/jellyfin-tizen/releases)) that creates a Samsung certificate without Tizen Studio, straight into a folder of your choice, e.g. the certificate folder on the NAS.
* [tools/certificate](tools/certificate/README.md): the same as a Python script (Windows, macOS, Linux).
* [tools/dsm](tools/dsm/README.md): keep TVs up to date from a Synology NAS with a Container Manager project, also at night: a TV that is off is woken with Wake-on-LAN, updated and turned off again.

The guides of the tools are in Russian.

## Compatibility

The app is a wrapper around [Jellyfin Web](https://github.com/jellyfin/jellyfin-web). **Use the Jellyfin Web version matching your server.**

| Jellyfin Server | Jellyfin Web branch | Prebuilt build |
|-----------------|---------------------|----------------|
| 12.x            | `release-12.z`      | `jellyfin-tizen-v12.x` |
| 10.11.x         | `release-10.11.z`   | on request: run the `Build` workflow with `web-ref` |
| 10.10.x         | `release-10.10.z`   | on request |
| 10.9.x          | `release-10.9.z`    | on request |

> Jellyfin 12 disables legacy authorization by default. An app built from an older Jellyfin Web can't be remote controlled by a 12.x server, and some images and sign-in may fail.

> Jellyfin Web 10.8 and older are not supported.

TVs running Tizen 8+ (2024+ models and older models upgraded to Tizen 8) need a **Samsung certificate**: a Tizen certificate is refused (`Invalid certificate chain`).

## Quick Start

1. Create a Samsung certificate for your TV with the [Windows app](tools/certificate-app/README.md) or the [Python script](tools/certificate/README.md).
2. Install the app:
   * from a Synology NAS, automatically and kept up to date: [tools/dsm](tools/dsm/README.md);
   * or by hand: download `jellyfin-tizen.tar.gz` of a [prebuilt build](#prebuilt-builds), unpack it into a directory and [sign and install it](#deploy-to-tv) with the Tizen CLI (`tizen package -t wgt -s <profile> -o . -- <directory>`).

## Prebuilt Builds

The `Build` workflow builds the app on every push. Builds of the default branch, and hourly builds for new Jellyfin Web releases, are published as pre-release `jellyfin-tizen-<Jellyfin Web tag>`, e.g. `jellyfin-tizen-v12.4`:

* `jellyfin-tizen.tar.gz`: the unsigned app files (sign them with your certificate);
* `build-info.env`: Jellyfin Web version and commit, app commit, app id and version.

The app version is `<Jellyfin Web major>.<minor>.<build>` (e.g. `12.4.140`), where the build number is the number of commits up to the app change, so every build has its own, higher version. For another Jellyfin Web version: **Actions → Build → Run workflow**, `web-ref` = e.g. `v10.11.11`.

Stable releases `v<app version>` (e.g. `v12.4.150`) are made from a build with **Actions → Release → Run workflow**: the same files, the notes from [CHANGELOG.md](CHANGELOG.md) and the Windows certificate app. They are never replaced. The NAS updater installs only them with `UPDATE_CHANNEL=release`.

The `Updater Image` workflow publishes the NAS updater as `ghcr.io/jampirex/jellyfin-tizen-updater`.

## Build Process
_Also look at the upstream [Wiki](https://github.com/jellyfin/jellyfin-tizen/wiki)._

### Prerequisites
* Tizen SDK: [Tizen extension for Visual Studio Code](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) (recommended) or Tizen Studio CLI (deprecated), with the TV extensions.
* A Samsung certificate: [tools/certificate](tools/certificate/README.md), or Certificate Manager with Samsung Certificate Extension 2.0.73+ (older versions can't create certificates since September 2025).
* Git
* Node.js 24+ and npm 11+ (required by Jellyfin Web 12)

### Getting Started

1. Install prerequisites.
2. Create a Samsung certificate (see [Prerequisites](#prerequisites)). With Certificate Manager: [Installing Required Extensions](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html#Installing-Required-Extensions), [Creating Certificates](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html).
3. Clone or download [Jellyfin Web repository](https://github.com/jellyfin/jellyfin-web).

   > The web version must match the server version. See [Compatibility](#compatibility).

   ```sh
   git clone -b release-12.z https://github.com/jellyfin/jellyfin-web.git
   ```
   > Replace `release-12.z` with the name of the branch you want to build.

   > You can also use `git checkout` to switch branches.
4. Clone or download Jellyfin Tizen (this) repository.
   ```sh
   git clone https://github.com/JampireX/jellyfin-tizen.git
   ```

### Build Jellyfin Web

```sh
cd jellyfin-web
npm ci --no-audit
USE_SYSTEM_FONTS=1 npm run build:production
```

> You should get `jellyfin-web/dist/` directory.

> `USE_SYSTEM_FONTS=1` is required to discard unused fonts and to reduce the size of the app by ~25 MB.

> Use `npm run build:development` if you want to debug the app.

If any changes are made to `jellyfin-web/`, the `jellyfin-web/dist/` directory will need to be rebuilt using the command above.

### Prepare Interface

```sh
cd jellyfin-tizen
JELLYFIN_WEB_DIR=../jellyfin-web/dist npm ci --no-audit
```

> You should get `jellyfin-tizen/www/` directory.

> The `JELLYFIN_WEB_DIR` environment variable can be used to override the location of `jellyfin-web`.

> The build fails if Jellyfin Web is not found or is not supported, and warns if Jellyfin Web was built without `USE_SYSTEM_FONTS=1`.

If any changes are made to `jellyfin-web/dist/`, the `jellyfin-tizen/www/` directory will need to be rebuilt using the command above (or `npm run build`).

### Build WGT

> Make sure you select the appropriate Certificate Profile in Tizen Certificate Manager. This determines which devices you can install the widget on.

```sh
tizen build-web -e ".*" -e gulpfile.js -e README.md -e CHANGELOG.md -e "node_modules/*" -e "package*.json" -e "test/*" -e "tools/*" -e "tizen/*" -e "jellyfin-tizen-certs/*" -e "yarn.lock"
tizen package -t wgt -o . -- .buildResult
```

> You should get `Jellyfin.wgt`.

> The Tizen extension for VS Code uses the same CLI. Make sure `node_modules` is excluded from the package.

> To stage the app files like the CI does (with the app version set from Jellyfin Web), run `tools/package.sh ../jellyfin-web <output directory>` after `npm ci`.

## Deployment

### Deploy to Emulator

1. Run emulator.
2. Install package.
   ```sh
   tizen install -n Jellyfin.wgt -t <EMULATOR_NAME>
   ```
   > Specify target with `-t` option. Use `sdb devices` to list them.

### Deploy to TV

1. Run TV.
2. Activate Developer Mode on TV: **Apps** → `12345` (on One UI: **Apps → App Settings** → `12345`) → Developer mode **On**, **Host PC IP** = the IP of the computer that installs → restart the TV (hold the power button until the logo). See [Enable Developer Mode on the TV](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html#Connecting-the-TV-and-SDK).
3. Connect to TV with one of the following options:
   * Device Manager of the Tizen extension for VS Code, or `Tools -> Device Manager` in Tizen Studio.

   * sdb:
      ```sh
      sdb connect YOUR_TV_IP
      ```
4. If you are using a Samsung certificate, allow installs onto your TV using your certificate with one of the following options (newer TVs don't need it):
   > If you need to change or create a new Samsung certificate, you will need to [re-build WGT](#build-wgt) once you have the Samsung certificate you'll use for the install.

   * Device Manager:
      * Right-click on the connected device, and select `Permit to install applications`.

   * Tizen CLI:
      ```sh
      tizen install-permit -t UE65NU7400
      ```
      > Specify target with `-t` option. Use `sdb devices` to list them.

   * sdb:
      ```sh
      sdb push ~/SamsungCertificate/<PROFILE_NAME>/device-profile.xml /home/developer/device-profile.xml
      ```
5. Install package.
   ```sh
   tizen install -n Jellyfin.wgt -t UE65NU7400
   ```
   > Specify target with `-t` option. Use `sdb devices` to list them.

   > `Author certificate not match`: the TV has Jellyfin signed by another certificate (from the Samsung store or an older build). Uninstall it first, by the application id: `tizen uninstall -p AprZAARz4r.Jellyfin -t UE65NU7400` (or delete Jellyfin on the TV).

## Development

```sh
npm ci --ignore-scripts   # dependencies without building www/
npm test                  # build, adapter (jsdom with a fake TV), packaging and NAS scripts
python -m pip install cryptography
python -m unittest discover -s test/certificate -p 'test_*.py'   # certificate tool
```

| Path | |
|------|---|
| `tizen/` | adapter between Jellyfin Web and the TV, plain ES5 for old TVs; modules in the order of `modules.json`: `core` (shared helpers), `log`, `device`, `profile`, `discovery`, `keys`, `screensaver`, `lifecycle`, `avplay` (player plugin), `settings` (client settings), `ui`, `shell` (`NativeShell`) |
| `gulpfile.js` | prepares `www/` from Jellyfin Web and joins the adapter modules into `www/tizen.js` (+ source map) |
| `config.xml` | Tizen app manifest |
| `tools/package.sh` | stages the app files and `build-info.env` (CI and NAS) |
| `tools/certificate/` | Samsung certificate tool (Python) |
| `tools/certificate-app/` | Samsung certificate app for Windows (Tauri: Rust + React) |
| `tools/app-files.txt` | the files that make the app package |
| `tools/dsm/` | NAS updater: script, modules, SDK container scripts, Docker image |
| `test/` | tests |
| `.github/workflows/` | `Build` (app builds), `Release` (stable releases), `Updater Image` (GHCR), `Certificate App` (Windows exe) |

## Known Issues

* The AVPlay player is new and tested with a simulated TV only. With AVPlay: subtitles lose ASS styling (plain text), image subtitles (PGS) are burnt in by the server, playback speed is 1x only. If something doesn't work, switch the player to HTML5 in *Client Settings* and send the log from there.
* Playback can hang on some 2025 TVs (Tizen 9) after firmware updates with the HTML5 player ([#424](https://github.com/jellyfin/jellyfin-tizen/issues/424), [#436](https://github.com/jellyfin/jellyfin-tizen/issues/436)): the AVPlay player is meant for them.
* Server discovery doesn't find servers behind a reverse proxy on ports 80/443 or on other ports: enter them by hand.
