/** Pictures as bytes: between blobs and data URLs, and down to what one message can carry. */
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@threadlines/contracts";

const FALLBACK_MAX_EDGE = 1600;
const FALLBACK_JPEG_QUALITY = 0.85;

/** Converts a Blob to a base64 data URL. */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read image data."));
    });
    reader.addEventListener("error", () => reject(new Error("Could not read image data.")));
    reader.readAsDataURL(blob);
  });
}

/** A base64 data URL's bytes; null when it isn't one. */
export function dataUrlToBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (!payload) return null;
  const match = /^data:([^;,]+);base64$/i.exec(header);
  if (!match) return null;
  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const mimeType = match[1];
    return new Blob([bytes], mimeType ? { type: mimeType } : undefined);
  } catch {
    return null;
  }
}

function dataUrlByteSize(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const payload = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** Scales and JPEG-compresses an oversized picture so it fits under the image byte cap. */
export async function compressPicture(
  blob: Blob,
  maxEdge = FALLBACK_MAX_EDGE,
): Promise<Blob | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", FALLBACK_JPEG_QUALITY),
    );
  } catch {
    return null;
  }
}

/** A picture's data URL as given, or compressed to fit one message's image byte cap. */
export async function boundPictureDataUrl(
  imageDataUrl: string,
): Promise<
  | { readonly ok: true; readonly dataUrl: string }
  | { readonly ok: false; readonly reason: "invalid_image" | "too_large" }
> {
  const blob = dataUrlToBlob(imageDataUrl);
  if (!blob) return { ok: false, reason: "invalid_image" };
  if (dataUrlByteSize(imageDataUrl) <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return { ok: true, dataUrl: imageDataUrl };
  }
  const compressed = await compressPicture(blob);
  if (!compressed || compressed.size > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  const dataUrl = await blobToDataUrl(compressed).catch(() => null);
  return dataUrl ? { ok: true, dataUrl } : { ok: false, reason: "too_large" };
}
