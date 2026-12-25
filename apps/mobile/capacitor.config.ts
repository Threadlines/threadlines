import type { CapacitorConfig } from "@capacitor/cli";

/**
 * The Android shell around the Threadlines web UI. The UI ships inside the
 * APK (www/, built by scripts/build-web.mjs in hosted mode), so the app opens
 * instantly and only talks to the computers it is paired with.
 *
 * The page is served from http://localhost rather than https so it may open
 * plain ws:// connections to a computer on the tailnet or the LAN
 * (http://100.x.y.z:3773). http://localhost is still a secure context, so
 * WebCrypto (the relay's end-to-end encryption) keeps working.
 */
const config: CapacitorConfig = {
  appId: "io.github.petitoursmanu.threadlines",
  appName: "Threadlines Mobile",
  webDir: "www",
  loggingBehavior: "debug",
  server: {
    androidScheme: "http",
    hostname: "localhost",
    cleartext: true,
  },
  android: {
    backgroundColor: "#161616",
    allowMixedContent: true,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 0,
      launchAutoHide: false,
      backgroundColor: "#161616",
      showSpinner: false,
    },
    Keyboard: {
      resize: "native",
      resizeOnFullScreen: true,
    },
    LocalNotifications: {
      smallIcon: "ic_stat_threadlines",
      iconColor: "#4F7CFF",
    },
    SystemBars: {
      insetsHandling: "native",
    },
  },
};

export default config;
