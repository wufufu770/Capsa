import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, relative } from "node:path";
import {
  IMAGE_LIMITS,
  mimeForImageExtension,
  type ImageMimeType,
  type TaintLevel,
} from "@capsa/shared-types";
import { PathEscapeError, resolveInsideWorkspace } from "./paths.ts";
import { matchGlob, type PolicyEngine } from "./policy.ts";

export type ImageIngestErrorCode =
  | "path_blocked"
  | "not_regular_file"
  | "empty_file"
  | "file_too_large"
  | "unsupported_format"
  | "extension_mismatch"
  | "corrupt_image"
  | "dimensions_exceeded"
  | "policy_denied";

export class ImageIngestError extends Error {
  readonly code: ImageIngestErrorCode;
  constructor(code: ImageIngestErrorCode, message: string) {
    super(message);
    this.name = "ImageIngestError";
    this.code = code;
  }
}

export interface ImageValidationOptions {
  /** Max allowed file size in bytes (default 10 MiB, clamped to hardMaxBytes 20 MiB). */
  maxBytes?: number;
  /** Max width or height in pixels (default 8192). */
  maxDimension?: number;
  /** Max total pixels width*height (default 33,554,432). */
  maxPixels?: number;
  /** Optional policy engine to enforce workspace path read policies and taint classification. */
  policyEngine?: PolicyEngine;
  mode?: "plan" | "exec";
}

export interface ValidatedImageResult {
  bytes: Buffer;
  mimeType: ImageMimeType;
  width: number;
  height: number;
  sizeBytes: number;
  sha256: string;
  strippedMetadata: boolean;
  resolvedPath: string;
  relativePath: string;
  taintLevel: TaintLevel;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_STRIP_CHUNKS = new Set(["eXIf", "tEXt", "iTXt", "zTXt", "tIME"]);

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);
const JPEG_STRIP_MARKERS = new Set([
  0xe1, // APP1 (EXIF, XMP)
  0xe2, // APP2 (ICC/FlashPix metadata)
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xeb, // APP3-APP11
  0xec, // APP12
  0xed, // APP13 (IPTC/Photoshop)
  0xee, // APP14 (Adobe)
  0xef, // APP15
  0xfe, // COM (comment)
]);

/** Detect image format strictly from magic bytes (never from file extension). */
export function detectImageMagic(buf: Buffer): ImageMimeType | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function parseAndStripPng(buf: Buffer): { clean: Buffer; width: number; height: number; stripped: boolean } {
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  let stripped = false;
  const kept: Buffer[] = [PNG_SIGNATURE];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > buf.length) {
      throw new ImageIngestError("corrupt_image", `PNG chunk '${type}' is truncated`);
    }
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) {
        throw new ImageIngestError("corrupt_image", "PNG missing valid IHDR header chunk");
      }
      width = buf.readUInt32BE(offset + 8);
      height = buf.readUInt32BE(offset + 12);
      sawIhdr = true;
    }
    if (type === "IDAT") sawIdat = true;
    if (type === "IEND") {
      sawIend = true;
      kept.push(buf.subarray(offset, chunkEnd));
      offset = chunkEnd;
      break;
    }
    if (PNG_STRIP_CHUNKS.has(type)) {
      stripped = true;
    } else {
      kept.push(buf.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }

  if (!sawIhdr || !sawIdat || !sawIend || width <= 0 || height <= 0) {
    throw new ImageIngestError("corrupt_image", "PNG is incomplete or missing required IHDR/IDAT/IEND chunks");
  }
  if (offset < buf.length) {
    // Strip trailing polyglot/injected bytes after IEND.
    stripped = true;
  }
  return { clean: stripped ? Buffer.concat(kept) : buf, width, height, stripped };
}

function parseAndStripJpeg(buf: Buffer): { clean: Buffer; width: number; height: number; stripped: boolean } {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new ImageIngestError("corrupt_image", "JPEG missing SOI marker");
  }
  const kept: Buffer[] = [buf.subarray(0, 2)];
  let pos = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;
  let stripped = false;

  while (pos < buf.length) {
    // Skip any 0xFF fill bytes before marker.
    if (buf[pos] !== 0xff) {
      throw new ImageIngestError("corrupt_image", `JPEG expected marker at offset ${pos}`);
    }
    const markerStart = pos;
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos]!;
    pos++;

    if (marker === 0xd9) {
      kept.push(Buffer.from([0xff, 0xd9]));
      sawEoi = true;
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      kept.push(buf.subarray(markerStart, pos));
      continue;
    }
    if (pos + 2 > buf.length) {
      throw new ImageIngestError("corrupt_image", "JPEG segment length truncated");
    }
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) {
      throw new ImageIngestError("corrupt_image", `JPEG segment 0x${marker.toString(16)} length out of bounds`);
    }
    const segEnd = pos + segLen;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 8) throw new ImageIngestError("corrupt_image", "JPEG SOF segment too short");
      height = buf.readUInt16BE(pos + 3);
      width = buf.readUInt16BE(pos + 5);
      sawSof = true;
    }

    if (marker === 0xda) {
      // Start of Scan: scan forward through entropy-coded data (handling 0xFF 0x00 stuffing
      // and 0xFF 0xD0..0xD7 restart markers) so trailing polyglot bytes after EOI are never kept.
      sawSos = true;
      let scanPos = segEnd;
      let nextMarkerPos = -1;
      let nextMarker = -1;
      while (scanPos < buf.length) {
        if (buf[scanPos] !== 0xff) {
          scanPos++;
          continue;
        }
        const mStart = scanPos;
        while (scanPos < buf.length && buf[scanPos] === 0xff) scanPos++;
        if (scanPos >= buf.length) break;
        const m = buf[scanPos]!;
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          // Byte-stuffed 0xFF or RSTn restart marker inside entropy stream.
          scanPos++;
          continue;
        }
        nextMarkerPos = mStart;
        nextMarker = m;
        break;
      }
      if (nextMarkerPos === -1) {
        throw new ImageIngestError("corrupt_image", "JPEG truncated before EOI marker");
      }
      if (nextMarker === 0xd9) {
        const eoiEnd = scanPos + 1;
        kept.push(buf.subarray(markerStart, eoiEnd));
        sawEoi = true;
        pos = eoiEnd;
        break;
      }
      // Progressive / multi-scan JPEG: keep this scan up to nextMarkerPos and continue outer loop.
      kept.push(buf.subarray(markerStart, nextMarkerPos));
      pos = nextMarkerPos;
      continue;
    }

    if (JPEG_STRIP_MARKERS.has(marker)) {
      stripped = true;
    } else {
      kept.push(buf.subarray(markerStart, segEnd));
    }
    pos = segEnd;
  }

  if (!sawSof || !sawSos || !sawEoi || width <= 0 || height <= 0) {
    throw new ImageIngestError("corrupt_image", "JPEG is truncated or missing SOF/SOS/EOI");
  }
  if (pos < buf.length) {
    // Strip trailing polyglot/injected bytes after EOI.
    stripped = true;
  }
  return { clean: stripped ? Buffer.concat(kept) : buf, width, height, stripped };
}

function parseAndStripWebp(buf: Buffer): { clean: Buffer; width: number; height: number; stripped: boolean } {
  if (buf.length < 20) {
    throw new ImageIngestError("corrupt_image", "WebP file too short");
  }
  const riffSize = buf.readUInt32LE(4);
  const limit = Math.min(buf.length, riffSize + 8);
  if (riffSize < 12 || riffSize + 8 > buf.length) {
    throw new ImageIngestError("corrupt_image", "WebP RIFF size exceeds buffer");
  }

  let pos = 12;
  let width = 0;
  let height = 0;
  let stripped = false;
  const keptChunks: Buffer[] = [];
  let vp8xChunkIndex = -1;

  while (pos + 8 <= limit) {
    const fourcc = buf.subarray(pos, pos + 4).toString("ascii");
    const chunkSize = buf.readUInt32LE(pos + 4);
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkSize;
    const paddedEnd = dataEnd + (chunkSize & 1);
    if (dataEnd > limit) {
      throw new ImageIngestError("corrupt_image", `WebP chunk '${fourcc}' truncated`);
    }

    if (fourcc === "VP8 " && width === 0) {
      if (chunkSize < 10) throw new ImageIngestError("corrupt_image", "WebP VP8 chunk too short");
      if (buf[dataStart + 3] !== 0x9d || buf[dataStart + 4] !== 0x01 || buf[dataStart + 5] !== 0x2a) {
        throw new ImageIngestError("corrupt_image", "WebP VP8 keyframe sync bytes invalid");
      }
      width = buf.readUInt16LE(dataStart + 6) & 0x3fff;
      height = buf.readUInt16LE(dataStart + 8) & 0x3fff;
    } else if (fourcc === "VP8L" && width === 0) {
      if (chunkSize < 5 || buf[dataStart] !== 0x2f) {
        throw new ImageIngestError("corrupt_image", "WebP VP8L header invalid");
      }
      const bits = buf.readUInt32LE(dataStart + 1);
      width = (bits & 0x3fff) + 1;
      height = ((bits >> 14) & 0x3fff) + 1;
    } else if (fourcc === "VP8X") {
      if (chunkSize < 10) throw new ImageIngestError("corrupt_image", "WebP VP8X chunk too short");
      width = 1 + (buf[dataStart + 4]! | (buf[dataStart + 5]! << 8) | (buf[dataStart + 6]! << 16));
      height = 1 + (buf[dataStart + 7]! | (buf[dataStart + 8]! << 8) | (buf[dataStart + 9]! << 16));
    }

    if (fourcc === "EXIF" || fourcc === "XMP ") {
      stripped = true;
    } else {
      const slice = Buffer.from(buf.subarray(pos, Math.min(paddedEnd, limit)));
      if (fourcc === "VP8X") vp8xChunkIndex = keptChunks.length;
      keptChunks.push(slice);
    }
    pos = paddedEnd;
  }

  if (width <= 0 || height <= 0) {
    throw new ImageIngestError("corrupt_image", "WebP missing valid VP8/VP8L/VP8X dimensions");
  }

  if (limit < buf.length) {
    // Strip trailing polyglot/injected bytes after RIFF container.
    stripped = true;
  }
  if (!stripped) {
    return { clean: buf, width, height, stripped: false };
  }

  // Clear EXIF (0x08) and XMP (0x04) bits in VP8X flags if present.
  if (vp8xChunkIndex >= 0) {
    const vp8x = keptChunks[vp8xChunkIndex]!;
    vp8x[8] = vp8x[8]! & ~(0x08 | 0x04);
  }
  const body = Buffer.concat(keptChunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WEBP", 8, "ascii");
  return { clean: Buffer.concat([header, body]), width, height, stripped: true };
}

/**
 * Validate raw image bytes (magic bytes, structure, dimensions) and strip EXIF/metadata.
 * Pure buffer helper reusable in tests and file ingestion.
 */
export function validateAndSanitizeImageBuffer(
  raw: Buffer,
  opts: {
    filenameHint?: string;
    maxBytes?: number;
    maxDimension?: number;
    maxPixels?: number;
  } = {},
): { bytes: Buffer; mimeType: ImageMimeType; width: number; height: number; sha256: string; strippedMetadata: boolean } {
  const maxBytes = Math.min(opts.maxBytes ?? IMAGE_LIMITS.defaultMaxBytes, IMAGE_LIMITS.hardMaxBytes);
  const maxDimension = opts.maxDimension ?? IMAGE_LIMITS.defaultMaxDimension;
  const maxPixels = opts.maxPixels ?? IMAGE_LIMITS.defaultMaxPixels;

  if (raw.byteLength === 0) {
    throw new ImageIngestError("empty_file", "image file is empty");
  }
  if (raw.byteLength > maxBytes) {
    throw new ImageIngestError(
      "file_too_large",
      `image size ${raw.byteLength} bytes exceeds limit of ${maxBytes} bytes`,
    );
  }

  const detected = detectImageMagic(raw);
  if (!detected) {
    throw new ImageIngestError(
      "unsupported_format",
      "unsupported or spoofed image format (only valid PNG, JPEG, and WebP are accepted)",
    );
  }

  if (opts.filenameHint) {
    const ext = extname(opts.filenameHint).toLowerCase();
    const extMime = mimeForImageExtension(opts.filenameHint);
    if (ext.length > 0 && !extMime) {
      throw new ImageIngestError(
        "extension_mismatch",
        `disallowed or spoofed image extension '${ext}' (magic bytes are ${detected}; expected .png, .jpg, .jpeg, or .webp)`,
      );
    }
    if (extMime && extMime !== detected) {
      throw new ImageIngestError(
        "extension_mismatch",
        `image extension suggests ${extMime} but file magic bytes are ${detected}`,
      );
    }
  }

  let parsed: { clean: Buffer; width: number; height: number; stripped: boolean };
  if (detected === "image/png") parsed = parseAndStripPng(raw);
  else if (detected === "image/jpeg") parsed = parseAndStripJpeg(raw);
  else parsed = parseAndStripWebp(raw);

  if (
    parsed.width <= 0 ||
    parsed.height <= 0 ||
    parsed.width > maxDimension ||
    parsed.height > maxDimension ||
    parsed.width * parsed.height > maxPixels
  ) {
    throw new ImageIngestError(
      "dimensions_exceeded",
      `image dimensions ${parsed.width}x${parsed.height} exceed limit (max ${maxDimension}px per side, ${maxPixels} total pixels)`,
    );
  }

  const sha256 = createHash("sha256").update(parsed.clean).digest("hex");
  return {
    bytes: parsed.clean,
    mimeType: detected,
    width: parsed.width,
    height: parsed.height,
    sha256,
    strippedMetadata: parsed.stripped,
  };
}

/**
 * Safely read, validate, strip privacy metadata, and classify an image file inside the workspace.
 * Enforces:
 *  - Workspace boundary & no traversal
 *  - Rejects ALL symlinks (both path check and O_NOFOLLOW)
 *  - Regular files only (rejects directories, FIFOs, devices, sockets)
 *  - Policy engine read check & taint classification
 *  - Magic bytes, structure, file size, pixel dimensions, EXIF/metadata stripping
 */
export function readAndValidateImageFile(
  workspaceRoot: string,
  filePath: string,
  opts: ImageValidationOptions = {},
): ValidatedImageResult {
  let absPath: string;
  try {
    absPath = resolveInsideWorkspace(workspaceRoot, filePath, { rejectSymlinks: true, mustExist: true });
  } catch (err) {
    const msg = err instanceof PathEscapeError ? err.message : String(err);
    throw new ImageIngestError("path_blocked", msg);
  }

  if (opts.policyEngine) {
    const verdict = opts.policyEngine.evaluate({
      toolName: "read_file",
      actionKind: "read",
      paths: [absPath],
      mode: opts.mode ?? "exec",
      agentKind: "main",
    });
    if (verdict.decision === "deny") {
      throw new ImageIngestError("policy_denied", `policy denied reading image: ${verdict.reason}`);
    }
  }

  const maxBytes = Math.min(opts.maxBytes ?? IMAGE_LIMITS.defaultMaxBytes, IMAGE_LIMITS.hardMaxBytes);
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(absPath, openFlags);
  } catch (err) {
    throw new ImageIngestError("path_blocked", `cannot open image file safely: ${err instanceof Error ? err.message : String(err)}`);
  }

  let raw: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ImageIngestError("not_regular_file", `not a regular file: ${filePath}`);
    }
    if (st.size === 0) {
      throw new ImageIngestError("empty_file", `image file is empty: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new ImageIngestError(
        "file_too_large",
        `image size ${st.size} bytes exceeds limit of ${maxBytes} bytes`,
      );
    }
    raw = readFileSync(fd);
  } finally {
    closeSync(fd);
  }

  const validated = validateAndSanitizeImageBuffer(raw, {
    filenameHint: filePath,
    maxBytes,
    ...(opts.maxDimension !== undefined ? { maxDimension: opts.maxDimension } : {}),
    ...(opts.maxPixels !== undefined ? { maxPixels: opts.maxPixels } : {}),
  });

  const relativePath = relative(workspaceRoot, absPath) || filePath;
  const isRestricted =
    opts.policyEngine?.resolved.filesystem.restrictedPaths.some(
      (p) => matchGlob(p, relativePath) || matchGlob(p, absPath),
    ) ?? false;
  const taintLevel: TaintLevel = isRestricted ? "restricted" : "none";
  return {
    bytes: validated.bytes,
    mimeType: validated.mimeType,
    width: validated.width,
    height: validated.height,
    sizeBytes: validated.bytes.byteLength,
    sha256: validated.sha256,
    strippedMetadata: validated.strippedMetadata,
    resolvedPath: absPath,
    relativePath,
    taintLevel,
  };
}
