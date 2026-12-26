import type { ModelEntry, TaintedMessage } from "./contracts.ts";

export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export const SUPPORTED_IMAGE_MIME_TYPES: readonly ImageMimeType[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
];

export const IMAGE_EXTENSIONS: Readonly<Record<string, ImageMimeType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** Unified image attachment metadata (binary bytes live in CAS, never in message text). */
export interface ImageAttachment {
  id: string;
  artifactId: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  sha256: string;
  sourcePath?: string;
  createdAt: number;
}

export interface TextContentPart {
  type: "text";
  text: string;
}

export interface ImageContentPart {
  type: "image";
  artifactId: string;
  mimeType: string;
  detail?: "low" | "high" | "auto";
  width?: number;
  height?: number;
  sizeBytes?: number;
  attachmentId?: string;
}

export type MessageContentPart = TextContentPart | ImageContentPart;

/** Explicit capability declaration for a model/provider. */
export interface ModelCapabilities {
  textInput: boolean;
  imageInput: boolean;
  streaming: boolean;
  toolCalling: boolean;
}

/** Safety limits for image ingestion and multimodal provider requests. */
export const IMAGE_LIMITS = {
  defaultMaxBytes: 10 * 1024 * 1024, // 10 MiB
  hardMaxBytes: 20 * 1024 * 1024, // 20 MiB
  defaultMaxDimension: 8192,
  defaultMaxPixels: 33_554_432, // ~33 MP (e.g. 8192 x 4096)
  defaultMaxImagesPerRequest: 10,
  defaultMaxTotalImageBytes: 25 * 1024 * 1024, // 25 MiB raw bytes per request
} as const;

/** Known vision-capable model id patterns used only when capabilities.imageInput & supportsVision are not explicitly set. */
const KNOWN_VISION_MODEL_PATTERNS: readonly RegExp[] = [
  /^claude-(3|sonnet-4|opus-4|haiku-4)/i,
  /^gpt-4o/i,
  /^gpt-4-vision/i,
  /^gpt-4.1/i,
  /^gpt-5/i,
  /^o[134]/i,
  /^gemini-/i,
  /vl/i,
  /vision/i,
  /^moondream/i,
  /^llava/i,
  /^minicpm-v/i,
  /^bakllava/i,
  /^llama3.2-vision/i,
  /^gemma3/i,
];

/**
 * Resolve effective model capabilities.
 * Precedence for imageInput:
 *   1. entry.capabilities.imageInput (explicit boolean)
 *   2. entry.supportsVision (explicit boolean)
 *   3. Known vision model pattern (only if neither 1 nor 2 was explicitly set)
 *   4. Default false (fail-closed: never assume vision support).
 */
export function resolveModelCapabilities(entry?: ModelEntry): ModelCapabilities {
  let imageInput = false;
  if (entry) {
    if (typeof entry.capabilities?.imageInput === "boolean") {
      imageInput = entry.capabilities.imageInput;
    } else if (typeof entry.supportsVision === "boolean") {
      imageInput = entry.supportsVision;
    } else {
      imageInput = KNOWN_VISION_MODEL_PATTERNS.some((re) => re.test(entry.id));
    }
  }
  return {
    textInput: entry?.capabilities?.textInput ?? true,
    imageInput,
    streaming: entry?.capabilities?.streaming ?? true,
    toolCalling: entry?.capabilities?.toolCalling ?? (entry?.nativeToolProtocol ?? true),
  };
}

/** Extract all image parts from a message. */
export function messageImageParts(message: Pick<TaintedMessage, "parts">): ImageContentPart[] {
  if (!message.parts || message.parts.length === 0) return [];
  return message.parts.filter((p): p is ImageContentPart => p.type === "image");
}

/** True when any message in the list contains at least one structured image part. */
export function messagesContainImages(messages: readonly Pick<TaintedMessage, "parts">[]): boolean {
  return messages.some((m) => messageImageParts(m).length > 0);
}

/** Collect unique image artifact ids referenced by messages. */
export function collectImageArtifactIds(messages: readonly Pick<TaintedMessage, "parts">[]): string[] {
  const seen = new Set<string>();
  for (const m of messages) {
    for (const part of messageImageParts(m)) {
      if (part.artifactId) seen.add(part.artifactId);
    }
  }
  return [...seen];
}

/**
 * Conservative token estimate for one image part when real provider usage is not yet available.
 * Never estimates by base64 string length; uses resolution tiles (512px tiles, ~170 tok/tile + 85 base)
 * or a conservative fallback (765 tokens) when dimensions are unknown.
 */
export function estimateImageTokens(part: Pick<ImageContentPart, "width" | "height" | "detail">): { tokens: number; estimated: true } {
  if (part.detail === "low") return { tokens: 85, estimated: true };
  if (part.width && part.height && part.width > 0 && part.height > 0) {
    // Clamp into a 2048x2048 bounding box, then scale shortest side to <= 768 (standard tile model).
    let w = part.width;
    let h = part.height;
    if (w > 2048 || h > 2048) {
      const s = 2048 / Math.max(w, h);
      w = Math.max(1, Math.round(w * s));
      h = Math.max(1, Math.round(h * s));
    }
    const shortSide = Math.min(w, h);
    if (shortSide > 768) {
      const s = 768 / shortSide;
      w = Math.max(1, Math.round(w * s));
      h = Math.max(1, Math.round(h * s));
    }
    const tiles = Math.ceil(w / 512) * Math.ceil(h / 512);
    return { tokens: 85 + tiles * 170, estimated: true };
  }
  return { tokens: 765, estimated: true };
}

/** True when the filename ends with a supported image extension (hint only; magic bytes are authoritative). */
export function hasImageExtension(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return Object.keys(IMAGE_EXTENSIONS).some((ext) => lower.endsWith(ext));
}

/** Expected MIME type for a filename extension, or undefined if not a known image extension. */
export function mimeForImageExtension(filePath: string): ImageMimeType | undefined {
  const lower = filePath.trim().toLowerCase();
  for (const [ext, mime] of Object.entries(IMAGE_EXTENSIONS)) {
    if (lower.endsWith(ext)) return mime;
  }
  return undefined;
}
