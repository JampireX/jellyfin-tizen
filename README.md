<h1 align="center">Jellyfin for Tizen</h1>
<h3 align="center">Part of the <a href="https://jellyfin.org">Jellyfin Project</a></h3>

---

<p align="center">
<img alt="Logo Banner" src="https://raw.githubusercontent.com/jellyfin/jellyfin-ux/master/branding/SVG/banner-logo-solid.svg?sanitize=true"/>
</p>

## Compatibility

The app is a wrapper around [Jellyfin Web](https://github.com/jellyfin/jellyfin-web). **Build it with the Jellyfin Web version matching your server.**

| Jellyfin Server | Jellyfin Web branch |
|-----------------|---------------------|
| 12.x            | `release-12.z`      |
| 10.11.x         | `release-10.11.z`   |
| 10.10.x         | `release-10.10.z`   |
| 10.9.x          | `release-10.9.z`    |

> Jellyfin 12 disables legacy authorization by default. An app built from an older Jellyfin Web can't be remote controlled by a 12.x server, and some images and sign-in may fail.

> Jellyfin Web 10.8 and older are not supported.

## Build Process
_Also look [Wiki](https://github.com/jellyfin/jellyfin-tizen/wiki)._

### Prerequisites
* Tizen SDK: [Tizen extension for Visual Studio Code](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) (recommended) or Tizen Studio CLI (deprecated), with the TV extensions.
* Samsung Certificate Extension 2.0.73+. Older versions can't create certificates since September 2025.
* Git
* Node.js 24+ and npm 11+ (required by Jellyfin Web 12)

### Getting Started

1. Install prerequisites.
2. Install Certificate Manager (Samsung Certificate Extension). See [Installing Required Extensions](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html#Installing-Required-Extensions).
3. Setup Tizen certificate in Certificate Manager. See [Creating Certificates](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html).
   > TVs running Tizen 8+ (2024+ models and older models upgraded to Tizen 8) may refuse a Tizen certificate (`Invalid certificate chain`). In this case, create a Samsung certificate. You will also need a Samsung account.
4. Clone or download [Jellyfin Web repository](https://github.com/jellyfin/jellyfin-web).

   > The web version must match the server version. See [Compatibility](#compatibility).

   ```sh
   git clone -b release-12.z https://github.com/jellyfin/jellyfin-web.git
   ```
   > Replace `release-12.z` with the name of the branch you want to build.

   > You can also use `git checkout` to switch branches.
5. Clone or download Jellyfin Tizen (this) repository.
   ```sh
   git clone https://github.com/jellyfin/jellyfin-tizen.git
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
tizen build-web -e ".*" -e gulpfile.js -e README.md -e "node_modules/*" -e "package*.json" -e "test/*" -e "tools/*" -e "yarn.lock"
tizen package -t wgt -o . -- .buildResult
```

> You should get `Jellyfin.wgt`.

> The Tizen extension for VS Code uses the same CLI. Make sure `node_modules` is excluded from the package.

## Prebuilt Builds

The `Build` workflow builds the app on every push. Builds of the default branch (and hourly builds for new Jellyfin Web releases) are published as a release `jellyfin-tizen-<Jellyfin Web tag>`, e.g. `jellyfin-tizen-v12.4`, with unsigned app files (`jellyfin-tizen.tar.gz`) and `build-info.env`.

To keep TVs up to date automatically from a Synology NAS, see [tools/dsm](tools/dsm/README.md).

To create a Samsung certificate without Tizen Studio, see [tools/certificate](tools/certificate/README.md).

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
2. Activate Developer Mode on TV. See [Enable Developer Mode on the TV](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html#Connecting-the-TV-and-SDK).
3. Connect to TV with one of the following options:
   * Device Manager from `Tools -> Device Manager` in Tizen Studio, or Device Manager of the Tizen extension for VS Code.

   * sdb:
      ```sh
      sdb connect YOUR_TV_IP
      ```
4. If you are using a Samsung certificate, allow installs onto your TV using your certificate with one of the following options:
   > If you need to change or create a new Samsung certificate (see [Getting-Started](#getting-started) step 3), you will need to [re-build WGT](#build-wgt) once you have the Samsung certificate you'll use for the install.

   * Device Manager:
      * Right-click on the connected device, and select `Permit to install applications`.

   * Tizen CLI:
      ```sh
      tizen install-permit -t UE65NU7400
      ```
      > Specify target with `-t` option. Use `sdb devices` to list them.

   * sdb:
      ```sh
      sdb push ~/SamsungCertificate/<PROFILE_NAME>/*.xml /home/developer
      ```
5. Install package.
   ```sh
   tizen install -n Jellyfin.wgt -t UE65NU7400
   ```
   > Specify target with `-t` option. Use `sdb devices` to list them.
