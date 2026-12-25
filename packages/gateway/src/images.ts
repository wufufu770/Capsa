import { CapsaError, type TaintLevel } from "@capsa/shared-types";
import type { CasStore } from "@capsa/state-store";

export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export const IMAGE_MIME = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const;

export type ImageKind = keyof typeof IMAGE_MIME;

export class ImageInputError extends CapsaError {
  constructor(message: string) {
    super("IMAGE_INPUT", message);
  }
}

export interface ValidatedImage {
  readonly kind: ImageKind;
  readonly mime: (typeof IMAGE_MIME)[ImageKind];
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
}

export interface StoredImage {
  readonly artifactHint: string;
  readonly sha256: string;
  readonly byteSize: number;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  readonly trustClass: "L3";
  readonly taintLevel: TaintLevel;
  readonly label: string;
}

export function detectImage(bytes: Uint8Array): ValidatedImage {
  if (bytes.byteLength === 0) throw new ImageInputError("Image is empty.");
  if (bytes.byteLength > IMAGE_MAX_BYTES) {
    throw new ImageInputError(`Image exceeds ${IMAGE_MAX_BYTES} bytes.`);
  }
  if (isPng(bytes)) {
    const size = pngSize(bytes);
    return { kind: "png", mime: "image/png", width: size.width, height: size.height, bytes };
  }
  if (isJpeg(bytes)) {
    const size = jpegSize(bytes);
    return { kind: "jpeg", mime: "image/jpeg", width: size.width, height: size.height, bytes };
  }
  if (isWebp(bytes)) {
    const size = webpSize(bytes);
    return { kind: "webp", mime: "image/webp", width: size.width, height: size.height, bytes };
  }
  throw new ImageInputError("Image magic bytes are not PNG, JPEG, or WebP.");
}

export function assertDeclaredMime(image: ValidatedImage, declared: string | undefined): void {
  if (declared === undefined || declared.length === 0) return;
  const normalized = declared.toLowerCase() === "image/jpg" ? "image/jpeg" : declared.toLowerCase();
  if (normalized !== image.mime) {
    throw new ImageInputError(
      `Declared MIME ${declared} does not match magic bytes ${image.mime}.`,
    );
  }
}

export function storeImageArtifact(
  cas: CasStore,
  bytes: Uint8Array,
  declaredMime?: string,
): StoredImage {
  const image = detectImage(bytes);
  assertDeclaredMime(image, declaredMime);
  const stored = cas.put(image.bytes);
  const artifactHint = `art_${stored.sha256.slice(0, 8)}`;
  return {
    artifactHint,
    sha256: stored.sha256,
    byteSize: stored.byteSize,
    mime: image.mime,
    width: image.width,
    height: image.height,
    trustClass: "L3",
    taintLevel: "none",
    label: `[L3 image · ${image.width}×${image.height} · ${artifactHint}]`,
  };
}

export function imageChannelText(stored: StoredImage): string {
  return `${stored.label} mime=${stored.mime} sha256=${stored.sha256}`;
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 16 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const width = readU32(bytes, 16);
  const height = readU32(bytes, 20);
  return { width, height };
}

function jpegSize(bytes: Uint8Array): { width: number; height: number } {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1] ?? 0;
    const length = ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0);
    if (marker >= 0xc0 && marker <= 0xc3) {
      const height = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0);
      const width = ((bytes[offset + 7] ?? 0) << 8) | (bytes[offset + 8] ?? 0);
      return { width, height };
    }
    offset += 2 + length;
  }
  return { width: 0, height: 0 };
}

function webpSize(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length >= 30 && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38) {
    const width =
      1 + (((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16)) & 0x3fff);
    const height =
      1 + (((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16)) & 0x3fff);
    return { width, height };
  }
  return { width: 0, height: 0 };
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}
