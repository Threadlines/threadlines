/**
 * Scans a pairing QR code with Google's code scanner (no camera permission:
 * the system shows the camera, the app only gets the result).
 */
import { BarcodeFormat, BarcodeScanner } from "@capacitor-mlkit/barcode-scanning";

import { openPairingLink } from "./pairingLinks";

export type QrScanResult =
  | { readonly kind: "opened" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "not-a-pairing-code"; readonly value: string }
  | { readonly kind: "unavailable"; readonly detail: string };

async function ensureScannerModule(): Promise<void> {
  const { available } = await BarcodeScanner.isGoogleBarcodeScannerModuleAvailable();
  if (available) return;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      void listener.then((handle) => handle.remove());
      if (error) reject(error);
      else resolve();
    };
    const listener = BarcodeScanner.addListener(
      "googleBarcodeScannerModuleInstallProgress",
      (event) => {
        // 4: completed, 5: failed, 3: cancelled (GoogleBarcodeScannerModuleInstallState).
        if (event.state === 4) finish();
        else if (event.state === 5 || event.state === 3) {
          finish(new Error("Could not install the QR scanner from Google Play services."));
        }
      },
    );
    void BarcodeScanner.installGoogleBarcodeScannerModule().catch((error: unknown) =>
      finish(error instanceof Error ? error : new Error(String(error))),
    );
    window.setTimeout(() => finish(new Error("Installing the QR scanner took too long.")), 60_000);
  });
}

export async function scanPairingQrCode(): Promise<QrScanResult> {
  try {
    await ensureScannerModule();
    const { barcodes } = await BarcodeScanner.scan({ formats: [BarcodeFormat.QrCode] });
    const value = barcodes[0]?.rawValue ?? barcodes[0]?.displayValue ?? "";
    if (!value) return { kind: "cancelled" };
    return openPairingLink(value) ? { kind: "opened" } : { kind: "not-a-pairing-code", value };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/cancel/i.test(message)) return { kind: "cancelled" };
    return { kind: "unavailable", detail: message };
  }
}
