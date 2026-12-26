import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createRuntime } from "@capsa/cli/runtime";
import { runHeadless } from "@capsa/cli/headless";
import {
  AnthropicProvider,
  NativeCompactor,
  OpenAICompatibleProvider,
  buildContextSnapshot,
  estimateTokens,
} from "@capsa/agent-core";
import { CapsuleBuilder, renderCapsule } from "@capsa/fork-join";
import { DefaultModelGateway, VisionUnsupportedError } from "@capsa/gateway";
import { SessionService } from "@capsa/interactive";
import {
  ImageIngestError,
  readAndValidateImageFile,
  validateAndSanitizeImageBuffer,
} from "@capsa/security-kernel";
import {
  messageImageParts,
  resolveModelCapabilities,
  type ModelCompleteRequest,
  type ModelEntry,
  type ModelProvider,
  type ModelRegistryFile,
  type ModelResponse,
} from "@capsa/shared-types";
import { CasError } from "@capsa/state-store";
import { TuiSession } from "../../apps/terminal/src/tui.ts";

// ---------------------------------------------------------------------------
// Minimal valid PNG / JPEG / WebP binary builders (zero external fixtures)
// ---------------------------------------------------------------------------

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function makePng(width: number, height: number, opts: { withExif?: boolean; withText?: boolean } = {}): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const chunks: Buffer[] = [sig, pngChunk("IHDR", ihdr)];
  if (opts.withExif) chunks.push(pngChunk("eXIf", Buffer.from("SECRET_PNG_EXIF_GPS_42", "utf8")));
  if (opts.withText) chunks.push(pngChunk("tEXt", Buffer.from("Author\0SECRET_AUTHOR", "utf8")));
  // Minimal scanline data (1 byte filter + 3*w bytes per row for small images; tiny stub for huge dimension tests)
  const rawPixels = width * height <= 65536
    ? Buffer.alloc(height * (1 + width * 3), 0x80)
    : Buffer.from([0, 255, 0, 0]);
  chunks.push(pngChunk("IDAT", deflateSync(rawPixels)));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeJpeg(width: number, height: number, opts: { withExif?: boolean; withCom?: boolean } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])]; // SOI
  // APP0 JFIF
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  parts.push(app0);
  if (opts.withExif) {
    const payload = Buffer.from("Exif\0\0SECRET_JPEG_GPS_COORDS", "ascii");
    const hdr = Buffer.alloc(4);
    hdr[0] = 0xff;
    hdr[1] = 0xe1;
    hdr.writeUInt16BE(payload.length + 2, 2);
    parts.push(hdr, payload);
  }
  if (opts.withCom) {
    const payload = Buffer.from("SECRET_JPEG_COMMENT", "ascii");
    const hdr = Buffer.alloc(4);
    hdr[0] = 0xff;
    hdr[1] = 0xfe;
    hdr.writeUInt16BE(payload.length + 2, 2);
    parts.push(hdr, payload);
  }
  // SOF0
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1; // components
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  parts.push(sof);
  // SOS + minimal scan + EOI
  parts.push(Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb, 0xff, 0xd9]));
  return Buffer.concat(parts);
}

function makeWebp(width: number, height: number, opts: { withExif?: boolean } = {}): Buffer {
  const chunks: Buffer[] = [];
  if (opts.withExif) {
    const vp8x = Buffer.alloc(18);
    vp8x.write("VP8X", 0, "ascii");
    vp8x.writeUInt32LE(10, 4);
    vp8x[8] = 0x08 | 0x04; // EXIF + XMP flags
    const wm1 = width - 1;
    const hm1 = height - 1;
    vp8x[12] = wm1 & 0xff;
    vp8x[13] = (wm1 >> 8) & 0xff;
    vp8x[14] = (wm1 >> 16) & 0xff;
    vp8x[15] = hm1 & 0xff;
    vp8x[16] = (hm1 >> 8) & 0xff;
    vp8x[17] = (hm1 >> 16) & 0xff;
    chunks.push(vp8x);
  }
  // VP8L chunk
  const vp8lData = Buffer.alloc(8);
  vp8lData[0] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  vp8lData.writeUInt32LE(bits >>> 0, 1);
  const vp8lHdr = Buffer.alloc(8);
  vp8lHdr.write("VP8L", 0, "ascii");
  vp8lHdr.writeUInt32LE(vp8lData.length, 4);
  chunks.push(vp8lHdr, vp8lData);

  if (opts.withExif) {
    const exifData = Buffer.from("SECRET_WEBP_EXIF_DATA", "ascii");
    const exifHdr = Buffer.alloc(8);
    exifHdr.write("EXIF", 0, "ascii");
    exifHdr.writeUInt32LE(exifData.length, 4);
    chunks.push(exifHdr, exifData, exifData.length & 1 ? Buffer.from([0]) : Buffer.alloc(0));

    const xmpData = Buffer.from("<xmp>SECRET_WEBP_XMP</xmp>", "ascii");
    const xmpHdr = Buffer.alloc(8);
    xmpHdr.write("XMP ", 0, "ascii");
    xmpHdr.writeUInt32LE(xmpData.length, 4);
    chunks.push(xmpHdr, xmpData, xmpData.length & 1 ? Buffer.from([0]) : Buffer.alloc(0));
  }

  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write("WEBP", 8, "ascii");
  return Buffer.concat([riff, body]);
}

function harness(visionEnabled = true) {
  const home = mkdtempSync(join(tmpdir(), "capsa-home-"));
  const ws = mkdtempSync(join(tmpdir(), "capsa-ws-"));
  const cfgDir = join(home, ".config", "capsa");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(cfgDir, "models.yaml"),
    [
      "models:",
      "  - id: capsa-vision-test",
      "    provider: local_mock",
      "    egress_class: local",
      "    context_limit: 65536",
      "    supports_reasoning: false",
      "    supports_prompt_cache: none",
      "    pricing_per_1m_usd: { input: 0, cached_input: 0, output: 0 }",
      `    capabilities: { text_input: true, image_input: ${visionEnabled ? "true" : "false"}, streaming: false, tool_calling: true }`,
      "  - id: capsa-text-only",
      "    provider: local_mock",
      "    egress_class: local",
      "    context_limit: 65536",
      "    supports_reasoning: false",
      "    supports_prompt_cache: none",
      "    pricing_per_1m_usd: { input: 0, cached_input: 0, output: 0 }",
      "    capabilities: { text_input: true, image_input: false, streaming: false, tool_calling: true }",
      "routing:",
      "  main: capsa-vision-test",
      "  branch: capsa-vision-test",
      "  stage_b: capsa-vision-test",
      "  compaction: capsa-vision-test",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    home,
    ws,
    env: { ...process.env, HOME: home, CAPSA_HOME: cfgDir, NO_COLOR: "1" } as NodeJS.ProcessEnv,
    cleanup() {
      rmSync(home, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

const zeroUsage = { inputTokens: 120, outputTokens: 20, reasoningTokens: 0, cachedTokens: 0, retryTokens: 0, costUsd: 0 };

function captureProvider(onCall?: (req: ModelCompleteRequest, turn: number) => ModelResponse): {
  provider: ModelProvider;
  requests: ModelCompleteRequest[];
} {
  const requests: ModelCompleteRequest[] = [];
  let turn = 0;
  const provider: ModelProvider = {
    id: "local_mock",
    egressClass: "local",
    async complete(req) {
      requests.push(req);
      turn++;
      if (onCall) return onCall(req, turn);
      const imgs = req.messages.flatMap((m) => messageImageParts(m));
      return {
        text: `saw ${imgs.length} image(s): ${imgs.map((i) => i.mimeType).join(",")}`,
        toolCalls: [],
        usage: zeroUsage,
        finishReason: "stop",
        providerId: "local_mock",
        modelId: req.modelId,
        egressClass: "local",
      };
    },
  };
  return { provider, requests };
}

// ---------------------------------------------------------------------------
// Scenarios 1, 2, 3, 4, 5, 6: PNG / JPEG / WebP, multi-image, mixed input, detach
// ---------------------------------------------------------------------------

test("#1-#6: PNG (/attach), JPEG (@path), WebP (paste), multi-image, mixed text+image, and /detach", async () => {
  const h = harness(true);
  writeFileSync(join(h.ws, "a.png"), makePng(64, 48, { withExif: true, withText: true }));
  writeFileSync(join(h.ws, "b.jpg"), makeJpeg(80, 60, { withExif: true, withCom: true }));
  writeFileSync(join(h.ws, "c.webp"), makeWebp(32, 32, { withExif: true }));

  const cap = captureProvider();
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", cap.provider]]),
  });
  try {
    const tui = new TuiSession({ runtime: rt, columns: 140, rows: 40, noColor: true, stdoutIsTty: false });

    // #1: Add PNG via /attach
    await tui.handleSend("/attach ./a.png");
    assert.equal(tui.pendingImages.length, 1);
    assert.equal(tui.pendingImages[0]!.mimeType, "image/png");
    assert.equal(tui.pendingImages[0]!.width, 64);
    assert.equal(tui.pendingImages[0]!.height, 48);
    // Verify PNG EXIF/tEXt stripped in CAS
    const casPng = rt.cas.getBytesVerified(tui.pendingImages[0]!.artifactId);
    assert.equal(casPng.includes(Buffer.from("SECRET_PNG_EXIF")), false);
    assert.equal(casPng.includes(Buffer.from("SECRET_AUTHOR")), false);

    // #3: Add WebP via bracketed paste of file path
    await tui.onIntent({ type: "paste", text: '"./c.webp"\n' });
    assert.equal(tui.pendingImages.length, 2);
    assert.equal(tui.pendingImages[1]!.mimeType, "image/webp");
    assert.equal(tui.pendingImages[1]!.width, 32);
    const casWebp = rt.cas.getBytesVerified(tui.pendingImages[1]!.artifactId);
    assert.equal(casWebp.includes(Buffer.from("SECRET_WEBP_EXIF")), false);
    assert.equal(casWebp.includes(Buffer.from("SECRET_WEBP_XMP")), false);

    // #4: Multi-image status line (NO_COLOR safe) & /attachments
    const frame = tui.render();
    assert.match(frame, /\[images: 2 attached/);
    assert.match(frame, /a\.png/);
    assert.match(frame, /c\.webp/);
    await tui.handleSend("/attachments");

    // #6: Detach one by index, then verify remaining
    await tui.handleSend("/detach 1");
    assert.equal(tui.pendingImages.length, 1);
    assert.equal(tui.pendingImages[0]!.mimeType, "image/webp");

    // #2 + #5: Mixed text + inline @b.jpg + inline /attach ./a.png alongside pending c.webp
    await tui.handleSend("分析这三张图 @b.jpg /attach ./a.png");
    await tui.waitForIdle();
    assert.equal(tui.pendingImages.length, 0, "pending images cleared after successful send");
    assert.equal(cap.requests.length, 1);
    const sentMsg = [...cap.requests[0]!.messages].reverse().find((m) => m.role === "user")!;
    assert.equal(sentMsg.trustClass, "L3", "image-carrying message marked untrusted L3");
    assert.equal(sentMsg.content, "分析这三张图");
    const sentImgs = messageImageParts(sentMsg);
    assert.equal(sentImgs.length, 3);
    assert.deepEqual(sentImgs.map((i) => i.mimeType).sort(), ["image/jpeg", "image/png", "image/webp"]);

    // Verify JPEG EXIF/COM stripped in CAS
    const jpgPart = sentImgs.find((i) => i.mimeType === "image/jpeg")!;
    const casJpg = rt.cas.getBytesVerified(jpgPart.artifactId);
    assert.equal(casJpg.includes(Buffer.from("SECRET_JPEG_GPS")), false);
    assert.equal(casJpg.includes(Buffer.from("SECRET_JPEG_COMMENT")), false);

    // Verify NO base64 stored in session_messages.content_text or content_parts_json
    const rows = rt.repos.messages.listForTask(tui.taskId!, true);
    const userRow = rows.find((r) => r.role === "user" && r.content_parts_json);
    assert.ok(userRow, "multimodal user message persisted");
    assert.equal(userRow.content_text?.includes("data:image/"), false);
    assert.equal(userRow.content_parts_json?.includes("data:image/"), false);
    assert.equal(rt.repos.images.listByTask(tui.taskId!).length, 3);

    // #6b: /detach all
    await tui.handleSend("/attach ./a.png ./b.jpg");
    assert.equal(tui.pendingImages.length, 2);
    await tui.handleSend("/detach all");
    assert.equal(tui.pendingImages.length, 0);
  } finally {
    rt.close();
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenarios 7 & 8: Invalid/spoofed formats, symlink/traversal, oversized/over-dimension
// ---------------------------------------------------------------------------

test("#7 & #8: rejects spoofed/corrupt images, symlinks, path traversal, directories, oversized files & dimensions", () => {
  const h = harness(true);
  try {
    // Text spoofed as .png
    writeFileSync(join(h.ws, "fake.png"), "this is plain text, not a png");
    assert.throws(
      () => readAndValidateImageFile(h.ws, "fake.png"),
      (e: unknown) => e instanceof ImageIngestError && e.code === "unsupported_format",
    );

    // JPEG spoofed with .png extension
    writeFileSync(join(h.ws, "wrongext.png"), makeJpeg(16, 16));
    assert.throws(
      () => readAndValidateImageFile(h.ws, "wrongext.png"),
      (e: unknown) => e instanceof ImageIngestError && e.code === "extension_mismatch",
    );

    // Truncated/corrupt PNG
    writeFileSync(join(h.ws, "corrupt.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
    assert.throws(
      () => readAndValidateImageFile(h.ws, "corrupt.png"),
      (e: unknown) => e instanceof ImageIngestError && e.code === "corrupt_image",
    );

    // Symlink inside workspace must be rejected
    writeFileSync(join(h.ws, "real.png"), makePng(16, 16));
    symlinkSync(join(h.ws, "real.png"), join(h.ws, "link.png"));
    assert.throws(
      () => readAndValidateImageFile(h.ws, "link.png"),
      (e: unknown) => e instanceof ImageIngestError && e.code === "path_blocked",
    );

    // Path traversal outside workspace rejected
    assert.throws(
      () => readAndValidateImageFile(h.ws, "../etc/passwd"),
      (e: unknown) => e instanceof ImageIngestError && e.code === "path_blocked",
    );

    // Directory rejected
    mkdirSync(join(h.ws, "subdir.png"));
    assert.throws(
      () => readAndValidateImageFile(h.ws, "subdir.png"),
      (e: unknown) => e instanceof ImageIngestError && e.code === "not_regular_file",
    );

    // #8: File size limit enforced
    assert.throws(
      () => readAndValidateImageFile(h.ws, "real.png", { maxBytes: 10 }),
      (e: unknown) => e instanceof ImageIngestError && e.code === "file_too_large",
    );

    // #8: Pixel dimension limit enforced
    const hugePng = makePng(10000, 100);
    assert.throws(
      () => validateAndSanitizeImageBuffer(hugePng, { maxDimension: 8192 }),
      (e: unknown) => e instanceof ImageIngestError && e.code === "dimensions_exceeded",
    );
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 9: Vision-unsupported provider rejects explicitly (never silent downgrade)
// ---------------------------------------------------------------------------

test("#9: model with capabilities.imageInput=false explicitly rejects images without silent downgrade", async () => {
  const h = harness(false);
  writeFileSync(join(h.ws, "pic.png"), makePng(32, 32));
  const cap = captureProvider();
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", cap.provider]]),
  });
  try {
    const img = rt.attachImageFile("pic.png");
    const res = await runHeadless(rt, {
      instruction: "describe pic",
      images: [img],
      modelId: "capsa-text-only",
      output: "text",
      write: () => undefined,
      warn: () => undefined,
    });
    assert.notEqual(res.exitCode, 0);
    assert.match(res.error ?? "", /vision unsupported/i);
    assert.equal(cap.requests.length, 0, "provider must NOT be called when imageInput=false");

    // Direct gateway check confirms VisionUnsupportedError
    const gw = new DefaultModelGateway({
      providers: new Map([["local_mock", cap.provider]]),
      registry: rt.modelRegistry,
      maxRetries: 2,
      baseBackoffMs: 1,
    });
    await assert.rejects(
      () =>
        gw.complete({
          taskId: "t1",
          agentId: "main",
          role: "main",
          providerId: "local_mock",
          modelId: "capsa-text-only",
          egressClass: "local",
          messages: [
            {
              role: "user",
              trustClass: "L3",
              taintLevel: "none",
              taintSources: [],
              content: "hi",
              parts: [{ type: "image", artifactId: img.artifactId, mimeType: img.mimeType }],
            },
          ],
          maxTaintInContext: "none",
          taintSources: [],
          systemPrompt: "sys",
          tools: [],
        }),
      (e: unknown) => e instanceof VisionUnsupportedError,
    );
  } finally {
    rt.close();
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 10: Provider failure retains pending attachments & retry succeeds
// ---------------------------------------------------------------------------

test("#10: provider request failure preserves pending images in TUI and allows immediate retry", async () => {
  const h = harness(true);
  writeFileSync(join(h.ws, "retry.png"), makePng(40, 40));
  let attempt = 0;
  const cap = captureProvider((_req) => {
    attempt++;
    if (attempt <= 4) throw new Error("HTTP 503 temporary upstream failure");
    return {
      text: "retry succeeded with image",
      toolCalls: [],
      usage: zeroUsage,
      finishReason: "stop",
      providerId: "local_mock",
      modelId: "capsa-vision-test",
      egressClass: "local",
    };
  });
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", cap.provider]]),
  });
  try {
    const tui = new TuiSession({ runtime: rt, columns: 140, rows: 40, noColor: true, stdoutIsTty: false });
    await tui.handleSend("/attach ./retry.png");
    assert.equal(tui.pendingImages.length, 1);
    const origId = tui.pendingImages[0]!.id;

    // First send fails -> pendingImages must be preserved!
    await tui.handleSend("analyze this");
    await tui.waitForIdle();
    assert.equal(tui.pendingImages.length, 1, "attachment must be restored after provider failure");
    assert.equal(tui.pendingImages[0]!.id, origId);

    // Retry succeeds -> image delivered and pendingImages cleared!
    await tui.handleSend("analyze this");
    await tui.waitForIdle();
    assert.equal(tui.pendingImages.length, 0);
    const lastReq = cap.requests.at(-1)!;
    const imgs = lastReq.messages.flatMap((m) => messageImageParts(m));
    assert.ok(imgs.some((i) => i.artifactId === rt.repos.images.listByTask(tui.taskId!)[0]!.artifact_id));
  } finally {
    rt.close();
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenarios 11 & 12: Session Resume & Session Fork with image attachments
// ---------------------------------------------------------------------------

test("#11 & #12: Session Resume restores structured image parts; Session Fork isolates history while sharing immutable CAS artifact", async () => {
  const h = harness(true);
  writeFileSync(join(h.ws, "diagram.png"), makePng(100, 80));
  const cap = captureProvider();
  const rt1 = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", cap.provider]]),
  });
  let taskId = "";
  let artifactId = "";
  try {
    const img = rt1.attachImageFile("diagram.png");
    artifactId = img.artifactId;
    const r1 = await runHeadless(rt1, {
      instruction: "inspect diagram",
      images: [img],
      modelId: "capsa-vision-test",
      output: "text",
      write: () => undefined,
      warn: () => undefined,
    });
    assert.equal(r1.exitCode, 0);
    taskId = r1.taskId;
  } finally {
    rt1.close();
  }

  // #11: Reopen runtime (fresh process state) and resume the session
  const cap2 = captureProvider();
  const rt2 = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", cap2.provider]]),
  });
  try {
    const r2 = await runHeadless(rt2, {
      taskId,
      instruction: "follow up question",
      modelId: "capsa-vision-test",
      output: "text",
      write: () => undefined,
      warn: () => undefined,
    });
    assert.equal(r2.exitCode, 0);
    const restoredImgs = cap2.requests[0]!.messages.flatMap((m) => messageImageParts(m));
    assert.equal(restoredImgs.length, 1, "resumed turn must carry restored structured image part");
    assert.equal(restoredImgs[0]!.artifactId, artifactId);

    // #12: Fork the session
    const sessions = new SessionService(rt2.repos);
    const forked = await sessions.fork(taskId, { title: "vision fork" });
    const forkImgs = rt2.repos.images.listByTask(forked.newTaskId);
    assert.equal(forkImgs.length, 1);
    assert.equal(forkImgs[0]!.artifact_id, artifactId, "fork references same immutable CAS artifact");

    // Mutate fork by running another turn; verify source task message count is unchanged
    const srcCountBefore = rt2.repos.messages.listForTask(taskId, true).length;
    const rFork = await runHeadless(rt2, {
      taskId: forked.newTaskId,
      instruction: "forked follow up",
      modelId: "capsa-vision-test",
      output: "text",
      write: () => undefined,
      warn: () => undefined,
    });
    assert.equal(rFork.exitCode, 0);
    assert.equal(rt2.repos.messages.listForTask(taskId, true).length, srcCountBefore, "fork history is isolated from source");
    const forkReqImgs = cap2.requests.at(-1)!.messages.flatMap((m) => messageImageParts(m));
    assert.equal(forkReqImgs.length, 1);
    assert.equal(forkReqImgs[0]!.artifactId, artifactId);
  } finally {
    rt2.close();
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 13: Compaction preserves image references & protects CAS artifact
// ---------------------------------------------------------------------------

test("#13: Compaction preserves image artifact references in compaction_record and CAS refuses deleting referenced image", async () => {
  const h = harness(true);
  writeFileSync(join(h.ws, "chart.png"), makePng(512, 512));
  const cap = captureProvider();
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", cap.provider]]),
  });
  try {
    const img = rt.attachImageFile("chart.png");
    const r1 = await runHeadless(rt, {
      instruction: "analyze chart",
      images: [img],
      modelId: "capsa-vision-test",
      output: "text",
      write: () => undefined,
      warn: () => undefined,
    });
    assert.equal(r1.exitCode, 0);

    // Context builder estimates image tokens and flags estimated=true
    const snap = buildContextSnapshot({
      systemPrompt: "sys",
      tools: [],
      messages: [
        {
          role: "user",
          trustClass: "L3",
          taintLevel: "none",
          taintSources: [],
          content: "analyze chart",
          parts: [{ type: "image", artifactId: img.artifactId, mimeType: img.mimeType, width: 512, height: 512 }],
        },
      ],
    });
    assert.ok((snap.breakdown.images ?? 0) > 0);
    assert.equal(snap.breakdown.estimated, true);

    // Run compaction over history containing the image message
    const gw = new DefaultModelGateway({
      providers: new Map([["local_mock", cap.provider]]),
      registry: rt.modelRegistry,
    });
    const compactor = new NativeCompactor(gw, estimateTokens);
    const messages = [
      {
        role: "user" as const,
        trustClass: "L3" as const,
        taintLevel: "none" as const,
        taintSources: [`untrusted_image:${img.artifactId}`],
        content: "analyze chart",
        parts: [
          { type: "text" as const, text: "analyze chart" },
          { type: "image" as const, artifactId: img.artifactId, mimeType: img.mimeType, width: 512, height: 512 },
        ],
      },
      { role: "assistant" as const, trustClass: "L0" as const, taintLevel: "none" as const, taintSources: [], content: "The chart shows growth." },
      { role: "user" as const, trustClass: "L0" as const, taintLevel: "none" as const, taintSources: [], content: "keep going" },
      { role: "assistant" as const, trustClass: "L0" as const, taintLevel: "none" as const, taintSources: [], content: "done" },
    ];
    const compacted = await compactor.compact({
      taskId: r1.taskId,
      agentId: "main",
      messages,
      constraints: [],
      decisions: [],
      anchor: rt.ledger.anchor(r1.taskId),
      window: 65536,
      providerId: "local_mock",
      modelId: "capsa-vision-test",
      egressClass: "local",
      keepTail: 1,
    });
    assert.equal(compacted.accepted, true);
    assert.ok(compacted.summary.content.includes(`image:${img.artifactId}`), "compaction record retains image artifact reference");
    assert.ok(compacted.record.imageRefs?.some((r) => r.artifactId === img.artifactId));

    // CAS deletion guard refuses to delete referenced image artifact
    assert.equal(rt.repos.images.isArtifactReferenced(img.artifactId), true);
    assert.throws(
      () => rt.cas.deleteArtifact(img.artifactId, { isReferenced: (id) => rt.repos.images.isArtifactReferenced(id) }),
      (e: unknown) => e instanceof CasError && e.code === "artifact_referenced",
    );

    // Fork-Join Context Capsule carries controlled imageRefs without base64
    const builder = new CapsuleBuilder(estimateTokens);
    const capsule = builder.build({
      taskId: r1.taskId,
      snapshotId: "snap_1",
      userInstructionText: "inspect chart",
      ledger: rt.ledger.snapshot(r1.taskId),
      delegate: {
        objective: "inspect chart",
        brief: "check labels",
        deliverables: ["labels"],
        prohibitions: [],
        readSet: [],
        writeSet: [],
        criticalScope: [],
        includeFactIds: [],
        capsuleBudgetTokens: 2000,
      },
      capsuleBudgetTokens: 2000,
      branchWindow: 65536,
      manifest: [],
      target: { harnessId: "capsa", provider: "local_mock", modelId: "capsa-vision-test", tokenizer: "approx", egressClass: "local" },
      imageRefs: [{ artifactId: img.artifactId, mimeType: img.mimeType, width: 512, height: 512, sizeBytes: img.sizeBytes }],
    });
    const renderedCapsule = renderCapsule(capsule);
    assert.ok(renderedCapsule.includes(`artifact="${img.artifactId}"`));
    assert.equal(renderedCapsule.includes("data:image/"), false);
  } finally {
    rt.close();
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Scenario 14: User cancel preserves pending attachments & leaves state intact
// ---------------------------------------------------------------------------

test("#14: user cancel (idle Ctrl+C and mid-turn abort) preserves pending images and does not corrupt state", async () => {
  const h = harness(true);
  writeFileSync(join(h.ws, "keep.png"), makePng(24, 24));
  let started!: () => void;
  const startedP = new Promise<void>((r) => (started = r));
  const slowProvider: ModelProvider = {
    id: "local_mock",
    egressClass: "local",
    async complete(req) {
      started();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        req.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("ABORTED"));
        }, { once: true });
      });
      return { text: "never", toolCalls: [], usage: zeroUsage, finishReason: "stop", providerId: "local_mock", modelId: req.modelId, egressClass: "local" };
    },
  };
  const rt = createRuntime({
    workspaceRoot: h.ws,
    env: h.env,
    approvalMode: "skip",
    providers: new Map([["local_mock", slowProvider]]),
  });
  try {
    const tui = new TuiSession({ runtime: rt, columns: 140, rows: 40, noColor: true, stdoutIsTty: false });
    await tui.handleSend("/attach ./keep.png");
    assert.equal(tui.pendingImages.length, 1);

    // Idle Ctrl+C clears typed text only, preserving attached image
    tui.setInput("draft prompt to cancel");
    await tui.onIntent({ type: "cancel" });
    assert.equal(tui.engine.inputText, "");
    assert.equal(tui.pendingImages.length, 1, "idle cancel must keep pending image attachment");

    // Mid-turn Ctrl+C aborts turn and restores pending image attachment
    const sendPromise = tui.handleSend("run with image");
    await startedP;
    await tui.onIntent({ type: "cancel" });
    await sendPromise;
    assert.equal(tui.pendingImages.length, 1, "cancelled turn restores pending image attachment");
    assert.ok(rt.cas.getBytesVerified(tui.pendingImages[0]!.artifactId).length > 0, "CAS artifact remains intact");
  } finally {
    rt.close();
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Wire format verification: OpenAI-compatible & Anthropic multimodal payloads
// ---------------------------------------------------------------------------

test("wire format: OpenAICompatibleProvider and AnthropicProvider serialize CAS images cleanly", async () => {
  const h = harness(true);
  writeFileSync(join(h.ws, "wire.png"), makePng(16, 16));
  const rt = createRuntime({ workspaceRoot: h.ws, env: h.env, approvalMode: "skip" });
  try {
    const img = rt.attachImageFile("wire.png");
    const expectedB64 = rt.cas.getBytesVerified(img.artifactId).toString("base64");
    const req: ModelCompleteRequest = {
      taskId: "t_wire",
      agentId: "main",
      role: "main",
      providerId: "test",
      modelId: "vision-model",
      egressClass: "local",
      systemPrompt: "sys",
      tools: [],
      maxTaintInContext: "none",
      taintSources: [],
      messages: [
        {
          role: "user",
          trustClass: "L3",
          taintLevel: "none",
          taintSources: [],
          content: "what color?",
          parts: [
            { type: "text", text: "what color?" },
            { type: "image", artifactId: img.artifactId, mimeType: "image/png", detail: "high" },
          ],
        },
      ],
    };

    // OpenAI-compatible
    let openaiBody: Record<string, unknown> | undefined;
    const openai = new OpenAICompatibleProvider({
      id: "openai_test",
      egressClass: "local",
      apiKey: "test",
      baseUrl: "http://127.0.0.1:9999/v1",
      readArtifactBytes: (id) => rt.cas.getBytesVerified(id),
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        openaiBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 50, completion_tokens: 5 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    await openai.complete(req);
    const oaiMsgs = openaiBody!.messages as { role: string; content: unknown }[];
    const oaiParts = oaiMsgs[1]!.content as { type: string; text?: string; image_url?: { url: string; detail: string } }[];
    assert.equal(oaiParts[0]!.type, "text");
    assert.equal(oaiParts[0]!.text, "what color?");
    assert.equal(oaiParts[1]!.type, "image_url");
    assert.equal(oaiParts[1]!.image_url!.url, `data:image/png;base64,${expectedB64}`);
    assert.equal(oaiParts[1]!.image_url!.detail, "high");

    // Anthropic
    let anthBody: Record<string, unknown> | undefined;
    const anth = new AnthropicProvider({
      id: "anth_test",
      egressClass: "local",
      apiKey: "test",
      baseUrl: "http://127.0.0.1:9999",
      readArtifactBytes: (id) => rt.cas.getBytesVerified(id),
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        anthBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 50, output_tokens: 5 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    await anth.complete(req);
    const anthMsgs = anthBody!.messages as { role: string; content: { type: string; text?: string; source?: { type: string; media_type: string; data: string } }[] }[];
    assert.equal(anthMsgs[0]!.content[0]!.type, "text");
    assert.equal(anthMsgs[0]!.content[1]!.type, "image");
    assert.equal(anthMsgs[0]!.content[1]!.source!.type, "base64");
    assert.equal(anthMsgs[0]!.content[1]!.source!.media_type, "image/png");
    assert.equal(anthMsgs[0]!.content[1]!.source!.data, expectedB64);

    // Capabilities resolution defaults to false for unknown models
    const unknown: ModelEntry = {
      id: "custom-text-model",
      provider: "custom",
      egressClass: "local",
      contextLimit: 32000,
      supportsReasoning: false,
      supportsPromptCache: "none",
      pricingPer1mUsd: { input: 0, cachedInput: 0, output: 0 },
    };
    assert.equal(resolveModelCapabilities(unknown).imageInput, false);
  } finally {
    rt.close();
    h.cleanup();
  }
});
