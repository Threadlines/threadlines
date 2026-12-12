import * as Electron from "electron";
import { NsisUpdater } from "electron-updater";

// NsisUpdater reports success before Windows starts the installer. BaseUpdater
// then queues a quit even if the launch fails and we reopen the old version.
export class WindowsUpdater extends NsisUpdater {
  override async quitAndInstall(isSilent = false, isForceRunAfter = false): Promise<void> {
    if (this.quitAndInstallCalled) return;
    const installer = this.installerPath;
    const info = this.downloadedUpdateHelper?.downloadedFileInfo;
    if (!installer || !info) throw new Error("No downloaded Windows installer.");

    // Threadlines ships a per-user NSIS installer. Starting an elevation helper
    // or opening the file in Explorer cannot confirm that the installer started.
    if (info.isAdminRightsRequired) throw new Error("This update requires a manual installation.");
    const args = ["--updated"];
    if (isSilent) args.push("/S");
    if (isSilent ? isForceRunAfter : this.autoRunAppAfterInstall) args.push("--force-run");
    if (this.installDirectory) args.push(`/D=${this.installDirectory}`);
    const packageFile = this.downloadedUpdateHelper?.packageFile;
    if (packageFile) args.push(`--package-file=${packageFile}`);

    this.quitAndInstallCalled = true;
    try {
      await this.spawnLog(installer, args);
    } catch (error) {
      this.quitAndInstallCalled = false;
      throw error;
    }
    setImmediate(() => {
      Electron.autoUpdater.emit("before-quit-for-update");
      this.app.quit();
    });
  }
}
