/**
 * The Android app's ways to add a computer, under the pairing steps and in
 * Connect to a computer: scan the QR code from the desktop app, or type a
 * code, a setup link or an address (a Tailscale name, a server's URL).
 */
import { QrCodeIcon } from "lucide-react";
import { useState } from "react";

import { openConnectComputerDialog } from "../components/settings/connections/JoinComputerDialog";
import { Button } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { scanPairingQrCode } from "./qrScanner";

export function useScanPairingQrCode() {
  const [busy, setBusy] = useState(false);
  const scan = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await scanPairingQrCode();
      if (result.kind === "not-a-pairing-code") {
        toastManager.add({
          type: "error",
          title: "Not a Threadlines code",
          description:
            "Scan the QR code from Settings › Connections › Connect a device on your computer.",
        });
      } else if (result.kind === "unavailable") {
        toastManager.add({
          type: "error",
          title: "Can't open the scanner",
          description: `${result.detail} You can type the code instead.`,
        });
      }
    } finally {
      setBusy(false);
    }
  };
  return { busy, scan };
}

export function NativePairingActions() {
  const { busy, scan } = useScanPairingQrCode();
  return (
    <div className="flex flex-col items-center gap-2">
      <Button size="lg" disabled={busy} onClick={() => void scan()}>
        <QrCodeIcon />
        Scan QR code
      </Button>
      <Button size="sm" variant="ghost" onClick={() => openConnectComputerDialog()}>
        Enter a code or address
      </Button>
      <p className="max-w-64 text-center text-xs text-muted-foreground">
        On Tailscale or a server? Connect by its address, like{" "}
        <span className="font-mono">https://my-pc.tailnet.ts.net</span>.
      </p>
    </div>
  );
}
