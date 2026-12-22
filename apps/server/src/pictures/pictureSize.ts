/**
 * A picture's width and height as a browser draws it, read from its header.
 * The chat keeps that space while the picture loads. Null when the header
 * doesn't say, or says it in a way not read here (AVIF).
 *
 * @module pictureSize
 */
export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

const sized = (width: number, height: number): PictureSize | null =>
  width > 0 && height > 0 ? { width, height } : null;

export function readPictureSize(bytes: Buffer, mediaType: string): PictureSize | null {
  try {
    switch (mediaType) {
      case "image/png":
        return bytes.toString("latin1", 12, 16) === "IHDR"
          ? sized(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
          : null;
      case "image/gif":
        return sized(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
      case "image/bmp":
        // A negative height means the rows run from the top down.
        return bytes.readUInt32LE(14) >= 40
          ? sized(bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22)))
          : null;
      case "image/webp":
        return readWebpSize(bytes);
      case "image/jpeg":
        return readJpegSize(bytes);
      default:
        return null;
    }
  } catch {
    // A header cut short.
    return null;
  }
}

function readWebpSize(bytes: Buffer): PictureSize | null {
  switch (bytes.toString("latin1", 12, 16)) {
    case "VP8X":
      return sized(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
    case "VP8L": {
      const packed = bytes.readUInt32LE(21);
      return sized((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
    }
    case "VP8 ":
      return sized(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
    default:
      return null;
  }
}

function readJpegSize(bytes: Buffer): PictureSize | null {
  let turned = false;
  let offset = 2;
  while (bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    // Start of frame, but not the three tables that share its range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      return turned ? sized(height, width) : sized(width, height);
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (marker === 0xe1)
      turned ||= isTurnedOnItsSide(bytes.subarray(offset + 4, offset + 2 + length));
    offset += 2 + length;
  }
  return null;
}

/** Whether a photo's Exif data has the browser turn it a quarter. */
function isTurnedOnItsSide(exif: Buffer): boolean {
  if (exif.toString("latin1", 0, 6) !== "Exif\0\0") return false;
  const tiff = exif.subarray(6);
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  try {
    const directory = u32(4);
    const entries = u16(directory);
    for (let index = 0; index < entries; index += 1) {
      const entry = directory + 2 + index * 12;
      if (u16(entry) === 0x0112) return u16(entry + 8) >= 5 && u16(entry + 8) <= 8;
    }
  } catch {
    // Cut short: drawn as it is.
  }
  return false;
}
