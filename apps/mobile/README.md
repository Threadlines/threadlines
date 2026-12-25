# Threadlines Mobile (Android)

An Android app for [Threadlines](https://www.threadlines.dev). It runs the full Threadlines UI on your phone and connects to the computer or server where your agents work.

The UI ships inside the app. Nothing is downloaded when it opens, so it starts instantly. It only talks to the computers you pair it with.

## What it adds over the web app on a phone

- **A real app:** it opens instantly, the Android back button closes sheets and menus before it goes back, the system bars follow the theme, and nothing in the layout belongs to a browser.
- **Notifications on any connection:** you get an alert when a thread on any paired computer needs you, finishes or fails. They work over Tailscale, a plain address or the relay; the browser's push alerts only work with the relay. A quiet ongoing notification keeps the connection open while the app is closed, and you can turn it off.
- **Scan to pair:** the app reads the QR code from the desktop app (Settings › Connections › Connect a device).
- **Direct connections over plain HTTP:** the app can reach `http://100.x.y.z:3773` on your tailnet, which an HTTPS page can't.

## Connecting to your computer

On the computer, Threadlines must run the same version as the app (see the app's version in Settings).

| Setup                                     | How to connect                                                                                                                                                                                                                                           |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Desktop app + Tailscale** (recommended) | Turn on Tailscale Serve in the desktop app (Settings › Connections), then scan **Connect a device**. The phone uses the tailnet directly, and the relay only when it can't.                                                                              |
| **Desktop app, anywhere**                 | Scan **Connect a device** in the desktop app. Traffic goes through the Threadlines relay, end-to-end encrypted.                                                                                                                                          |
| **Server / VPS (Docker)**                 | Run the [Docker image](../../docker/README.md), then in the app tap **Enter a code or address** › _Other ways to connect_ and enter the server's address and the pairing code from `docker logs threadlines`. Keep the server behind Tailscale or HTTPS. |

You can pair several computers; each one shows up in the sidebar and in Fleet.

### Permissions Android asks for

- **Nearby devices / local network** (Android 17+): needed to reach a computer on your Wi-Fi or tailnet.
- **Notifications:** for alerts.
- **Battery › Unrestricted** (recommended, offered in Settings › Alerts): Android, especially Honor, Huawei, Xiaomi and Samsung, may cut the background connection otherwise.

## Building

Requirements: Node 24, pnpm (via corepack), JDK 21+ (Android Studio's bundled JBR works), and the Android SDK.

```sh
pnpm install                                   # at the repository root
cd apps/mobile
node scripts/build-apk.mjs debug               # → dist/threadlines-mobile-<version>-debug.apk
node scripts/build-apk.mjs release             # signed if a key is configured (below)
pnpm exec cap open android                     # open in Android Studio
```

`scripts/build-web.mjs` builds `apps/web` the way the hosted phone app is built (`VITE_HOSTED_APP_CHANNEL=latest`), with `VITE_NATIVE_SHELL=android` turning on the native-only code in `apps/web/src/native/`. Other builds of the web app don't include that code.

### Signing

Create `android/keystore.properties` (git-ignored):

```properties
storeFile=threadlines-release.jks
storePassword=…
keyAlias=threadlines
keyPassword=…
```

Or set `ANDROID_KEYSTORE_FILE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. Keep the key safe: Android only installs updates signed with the same key.

### CI

`.github/workflows/mobile-android.yml` builds the APK on pull requests and pushes to `main` that touch the app, and keeps it as a workflow artifact. Add the signing secrets listed at the top of the workflow to get signed builds.

The app's version is `version` in `apps/mobile/package.json` (or `APP_VERSION`), and should match the Threadlines release it bundles. To ship an app-only fix on the same Threadlines version, add a revision: `0.15.0-2` (up to `-9`) installs over `0.15.0`.

## How it fits together

| Piece                                                                    | Where                                                                                                                                   |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Native shell (Capacitor 9)                                               | `apps/mobile/android`                                                                                                                   |
| Background connection service, battery and local-network permissions     | `android/app/src/main/java/.../KeepAliveService.java`, `ThreadlinesShellPlugin.java`                                                    |
| WebView that keeps running in the background                             | `BackgroundWebView.java`                                                                                                                |
| Native behaviour in the UI (back button, system bars, pairing links, QR) | `apps/web/src/native/`                                                                                                                  |
| Alerts                                                                   | `apps/web/src/native/NativeAlertsRuntime.tsx`, built on the same change detection as the alert sound (`apps/web/src/lib/alertSound.ts`) |
