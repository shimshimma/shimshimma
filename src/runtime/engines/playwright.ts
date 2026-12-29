// lib/playwright.ts
// Self-contained embedded Chromium + Playwright script recorder for AWS Amplify Gen 3.
// Uses @sparticuz/chromium-min on Linux/Lambda (or system Chrome on local macOS/Windows),
// enforces strict SSRF guardrails via context.route(), runs user scripts inside node:vm
// without raw process/fs/browser access, captures VP9 screencast + CDP frames, and
// encodes universally playable H.264 faststart MP4 (avc1, yuv420p, TV range, CFR) or
// seekable VP8 WebM — NEVER emitting raw Playwright fragmented AV1 MP4s.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { ulid } from "ulid";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { logWarn } from "@/core/logger";
import { assertSafeRemoteUrl } from "@/core/net-guard";

const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const DEFAULT_FPS = 12;
const MAX_FRAMES = 450;
const MIN_TIMEOUT_MS = 3_000;
const MAX_TIMEOUT_MS = 45_000;
const DEFAULT_TIMEOUT_MS = 35_000;
const FFMPEG_TMP_DIR = path.join(os.tmpdir(), "shimshimma-ffmpeg");
const FFMPEG_TMP_BIN = path.join(FFMPEG_TMP_DIR, "ffmpeg");

interface CachedChromiumInfo {
  executablePath: string;
  args: string[];
  source: string;
}

const g = globalThis as typeof globalThis & {
  __shimshimmaChromiumExec?: CachedChromiumInfo;
  __shimshimmaFfmpegPath?: string;
  __shimshimmaWebmMuxerSource?: string;
};

function defaultChromiumPackUrl(): string {
  const explicit = process.env.CHROMIUM_PACK_URL?.trim();
  if (explicit) return explicit;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `https://github.com/Sparticuz/chromium/releases/download/v158.0.1/chromium-v158.0.1-pack.${arch}.tar`;
}

function findLocalSystemChrome(): string | null {
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
            "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function getPlaywrightConfigStatus(): {
  ok: boolean;
  source: string;
  detail: string;
} {
  const explicit = process.env.CHROMIUM_EXECUTABLE_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) {
    return { ok: true, source: "env", detail: `Explicit binary: ${explicit}` };
  }
  if (process.platform === "linux") {
    return {
      ok: true,
      source: "sparticuz_chromium_min",
      detail: `@sparticuz/chromium-min (${process.arch})`,
    };
  }
  const localChrome = findLocalSystemChrome();
  if (localChrome) {
    return { ok: true, source: "local_chrome", detail: `Local Chrome: ${path.basename(localChrome)}` };
  }
  return {
    ok: false,
    source: "missing",
    detail: "No local Chrome/Chromium found (set CHROMIUM_EXECUTABLE_PATH).",
  };
}

async function resolveBrowserLaunch(): Promise<CachedChromiumInfo> {
  if (g.__shimshimmaChromiumExec && fs.existsSync(g.__shimshimmaChromiumExec.executablePath)) {
    return g.__shimshimmaChromiumExec;
  }

  const explicit = process.env.CHROMIUM_EXECUTABLE_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) {
    const info: CachedChromiumInfo = {
      executablePath: explicit,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
      source: "env",
    };
    g.__shimshimmaChromiumExec = info;
    return info;
  }

  if (process.platform === "linux") {
    const mod = await import("@sparticuz/chromium-min");
    const chromiumMin = mod.default;
    chromiumMin.setGraphicsMode = false;
    const packUrl = defaultChromiumPackUrl();
    const safePackUrl = await assertSafeRemoteUrl(packUrl, { checkDns: false });
    if (safePackUrl.protocol !== "https:") {
      throw new Error(`CHROMIUM_PACK_URL must use https:// (got ${safePackUrl.protocol})`);
    }
    const executablePath = await chromiumMin.executablePath(safePackUrl.toString());
    const extraArgs = [
      ...chromiumMin.args,
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--mute-audio",
    ];
    const info: CachedChromiumInfo = {
      executablePath,
      args: Array.from(new Set(extraArgs)),
      source: "sparticuz_chromium_min",
    };
    g.__shimshimmaChromiumExec = info;
    return info;
  }

  const localChrome = findLocalSystemChrome();
  if (localChrome) {
    const info: CachedChromiumInfo = {
      executablePath: localChrome,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--hide-scrollbars",
        "--mute-audio",
      ],
      source: "local_chrome",
    };
    g.__shimshimmaChromiumExec = info;
    return info;
  }

  // Fallback to Playwright default executable if user ran `npx playwright install chromium`
  const pwExec = chromium.executablePath();
  if (pwExec && fs.existsSync(pwExec)) {
    const info: CachedChromiumInfo = {
      executablePath: pwExec,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--mute-audio"],
      source: "playwright_cache",
    };
    g.__shimshimmaChromiumExec = info;
    return info;
  }

  throw new Error(
    "No embedded Chromium binary available. On Linux/Amplify @sparticuz/chromium-min auto-downloads; locally install Chrome or set CHROMIUM_EXECUTABLE_PATH.",
  );
}

async function attachSsrfGuard(context: BrowserContext): Promise<void> {
  await context.route("**/*", async (route) => {
    const urlStr = route.request().url();
    if (urlStr.startsWith("about:") || urlStr.startsWith("data:") || urlStr.startsWith("blob:")) {
      return route.continue();
    }
    try {
      await assertSafeRemoteUrl(urlStr, { checkDns: true });
      return route.continue();
    } catch {
      return route.abort("blockedbyclient");
    }
  });
}

function defaultFfmpegLinuxUrl(): string {
  const explicit = process.env.PLAYWRIGHT_FFMPEG_URL?.trim();
  if (explicit) return explicit;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-${arch}.gz`;
}

function findFfmpegBinary(): string | null {
  if (g.__shimshimmaFfmpegPath && fs.existsSync(g.__shimshimmaFfmpegPath)) {
    return g.__shimshimmaFfmpegPath;
  }
  const explicit = process.env.PLAYWRIGHT_FFMPEG_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const fixed of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (fs.existsSync(fixed)) return fixed;
  }
  if (fs.existsSync(FFMPEG_TMP_BIN)) return FFMPEG_TMP_BIN;
  return null;
}

async function resolveFfmpegBinary(): Promise<string | null> {
  const existing = findFfmpegBinary();
  if (existing) {
    g.__shimshimmaFfmpegPath = existing;
    return existing;
  }
  if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64")) {
    return null;
  }
  try {
    await fsp.mkdir(FFMPEG_TMP_DIR, { recursive: true });
    const url = defaultFfmpegLinuxUrl();
    const resp = await fetch(url, { signal: AbortSignal.timeout(45_000) });
    if (!resp.ok) return null;
    const gzBytes = Buffer.from(await resp.arrayBuffer());
    const expectedFfmpegSha = process.env.PLAYWRIGHT_FFMPEG_SHA256?.trim().toLowerCase();
    if (expectedFfmpegSha) {
      const actualSha = crypto.createHash("sha256").update(gzBytes).digest("hex");
      if (actualSha !== expectedFfmpegSha) {
        logWarn("playwright.ffmpeg.sha256_mismatch", { expected: expectedFfmpegSha, actual: actualSha });
        return null;
      }
    } else {
      logWarn("playwright.ffmpeg.unpinned", { url });
    }
    const binBytes = zlib.gunzipSync(gzBytes);
    const tmpFile = path.join(FFMPEG_TMP_DIR, `.ffmpeg-${ulid()}.tmp`);
    await fsp.writeFile(tmpFile, binBytes, { mode: 0o755 });
    await fsp.chmod(tmpFile, 0o755);
    await fsp.rename(tmpFile, FFMPEG_TMP_BIN);
    g.__shimshimmaFfmpegPath = FFMPEG_TMP_BIN;
    return FFMPEG_TMP_BIN;
  } catch {
    return null;
  }
}

function loadWebmMuxerSource(): string | null {
  if (g.__shimshimmaWebmMuxerSource) return g.__shimshimmaWebmMuxerSource;
  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve("webm-muxer");
    if (fs.existsSync(resolved)) {
      const src = fs.readFileSync(resolved, "utf-8");
      g.__shimshimmaWebmMuxerSource = src;
      return src;
    }
  } catch {
    // Fall through to cwd-relative paths
  }
  const candidates = [
    path.join(process.cwd(), "node_modules", "webm-muxer", "build", "webm-muxer.js"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const src = fs.readFileSync(c, "utf-8");
      g.__shimshimmaWebmMuxerSource = src;
      return src;
    }
  }
  return null;
}

function assertValidVideoBuffer(bytes: Buffer, mimeType: "video/mp4" | "video/webm"): void {
  if (bytes.length < 512) {
    throw new Error(`Encoded ${mimeType} is unexpectedly small (${bytes.length} bytes).`);
  }
  if (mimeType === "video/webm") {
    const isEbml =
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    if (!isEbml) {
      throw new Error(
        `Invalid WebM EBML header: 0x${bytes.subarray(0, 4).toString("hex")}`,
      );
    }
    return;
  }

  // Parse top-level ISO BMFF boxes for MP4
  let offset = 0;
  let hasFtyp = false;
  let moovOffset = -1;
  let mdatOffset = -1;
  let hasMoof = false;
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > bytes.length) break;
      const bigSize = bytes.readBigUInt64BE(offset + 8);
      if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(bigSize);
      headerSize = 16;
    } else if (size === 0) {
      size = bytes.length - offset;
    }
    if (size < headerSize || offset + size > bytes.length) break;
    if (type === "ftyp") hasFtyp = true;
    else if (type === "moov" && moovOffset === -1) moovOffset = offset;
    else if (type === "mdat" && mdatOffset === -1) mdatOffset = offset;
    else if (type === "moof") hasMoof = true;
    offset += size;
  }

  if (!hasFtyp || moovOffset === -1 || mdatOffset === -1) {
    throw new Error(
      `Invalid MP4 container (ftyp=${hasFtyp}, moov=${moovOffset !== -1}, mdat=${mdatOffset !== -1}).`,
    );
  }
  if (hasMoof) {
    throw new Error("Rejected fragmented MP4 (moof box present); expected progressive faststart MP4.");
  }
  if (moovOffset > mdatOffset) {
    throw new Error("Rejected non-faststart MP4 (moov box appears after mdat).");
  }
  if (bytes.indexOf(Buffer.from("av01", "ascii")) !== -1) {
    throw new Error("Rejected AV1 (av01) MP4; expected universally playable H.264 (avc1).");
  }
  if (bytes.indexOf(Buffer.from("avc1", "ascii")) === -1) {
    throw new Error("MP4 is missing H.264 (avc1) codec tag.");
  }
}

interface CapturedFrame {
  data: Buffer;
  timestampMs: number;
}

function buildFfmpegEncodeArgs(args: {
  inputArgs: string[];
  outputPath: string;
  fps: number;
  width: number;
  height: number;
  targetFormat: "mp4" | "webm";
}): string[] {
  const safeFps = Math.max(1, Math.min(30, Math.round(args.fps)));
  const safeW = args.width % 2 === 0 ? args.width : args.width - 1;
  const safeH = args.height % 2 === 0 ? args.height : args.height - 1;
  const vf = `fps=${safeFps},scale=${safeW}:${safeH}:force_original_aspect_ratio=decrease,pad=${safeW}:${safeH}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`;

  if (args.targetFormat === "webm") {
    return [
      "-y",
      ...args.inputArgs,
      "-vf",
      vf,
      "-c:v",
      "libvpx",
      "-crf",
      "28",
      "-b:v",
      "1500k",
      "-deadline",
      "realtime",
      "-cpu-used",
      "4",
      "-g",
      String(safeFps * 2),
      "-an",
      args.outputPath,
    ];
  }

  return [
    "-y",
    ...args.inputArgs,
    "-vf",
    vf,
    "-c:v",
    "libx264",
    "-profile:v",
    "main",
    "-level:v",
    "4.0",
    "-pix_fmt",
    "yuv420p",
    "-color_range",
    "tv",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-g",
    String(safeFps * 2),
    "-keyint_min",
    String(safeFps),
    "-sc_threshold",
    "0",
    "-movflags",
    "+faststart",
    "-an",
    args.outputPath,
  ];
}

async function runFfmpeg(ffmpegPath: string, ffmpegArgs: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(ffmpegPath, ffmpegArgs, { timeout: 35_000 }, (err, _stdout, stderr) => {
      if (err) {
        const tail = typeof stderr === "string" ? stderr.trim().slice(-400) : "";
        reject(new Error(`ffmpeg failed: ${err.message}${tail ? ` | ${tail}` : ""}`));
      } else {
        resolve();
      }
    });
  });
}

async function transcodeMediaWithFfmpeg(args: {
  ffmpegPath: string;
  inputPath: string;
  workDir: string;
  fps: number;
  width: number;
  height: number;
  targetFormat: "mp4" | "webm";
}): Promise<{
  bytes: Buffer;
  mimeType: "video/mp4" | "video/webm";
  filename: string;
  encoder: string;
}> {
  const filename = args.targetFormat === "webm" ? "recording.webm" : "recording.mp4";
  const mimeType: "video/mp4" | "video/webm" =
    args.targetFormat === "webm" ? "video/webm" : "video/mp4";
  const outputPath = path.join(args.workDir, `transcoded.${args.targetFormat}`);
  const ffmpegArgs = buildFfmpegEncodeArgs({
    inputArgs: ["-i", args.inputPath],
    outputPath,
    fps: args.fps,
    width: args.width,
    height: args.height,
    targetFormat: args.targetFormat,
  });
  await runFfmpeg(args.ffmpegPath, ffmpegArgs);
  const bytes = await fsp.readFile(outputPath);
  assertValidVideoBuffer(bytes, mimeType);
  return {
    bytes,
    mimeType,
    filename,
    encoder: args.targetFormat === "webm" ? "ffmpeg_vp8_webm" : "ffmpeg_h264_mp4",
  };
}

async function encodeFramesWithFfmpeg(args: {
  ffmpegPath: string;
  frames: CapturedFrame[];
  workDir: string;
  fps: number;
  width: number;
  height: number;
  targetFormat: "mp4" | "webm";
}): Promise<{
  bytes: Buffer;
  mimeType: "video/mp4" | "video/webm";
  filename: string;
  encoder: string;
}> {
  const safeFps = Math.max(1, Math.min(30, Math.round(args.fps)));
  const cfrFrames = resampleFramesToCfr(args.frames, safeFps);
  const framesDir = path.join(args.workDir, "frames");
  await fsp.mkdir(framesDir, { recursive: true });

  for (let i = 0; i < cfrFrames.length; i += 1) {
    const frame = cfrFrames[i];
    if (!frame) continue;
    const fname = `frame_${String(i).padStart(5, "0")}.jpg`;
    await fsp.writeFile(path.join(framesDir, fname), frame.data);
  }

  const filename = args.targetFormat === "webm" ? "recording.webm" : "recording.mp4";
  const mimeType: "video/mp4" | "video/webm" =
    args.targetFormat === "webm" ? "video/webm" : "video/mp4";
  const outputPath = path.join(args.workDir, `encoded.${args.targetFormat}`);
  const ffmpegArgs = buildFfmpegEncodeArgs({
    inputArgs: [
      "-framerate",
      String(safeFps),
      "-i",
      path.join(framesDir, "frame_%05d.jpg"),
    ],
    outputPath,
    fps: safeFps,
    width: args.width,
    height: args.height,
    targetFormat: args.targetFormat,
  });
  await runFfmpeg(args.ffmpegPath, ffmpegArgs);
  const bytes = await fsp.readFile(outputPath);
  assertValidVideoBuffer(bytes, mimeType);
  return {
    bytes,
    mimeType,
    filename,
    encoder:
      args.targetFormat === "webm" ? "ffmpeg_frames_vp8_webm" : "ffmpeg_frames_h264_mp4",
  };
}

function resampleFramesToCfr(frames: CapturedFrame[], fps: number): CapturedFrame[] {
  if (frames.length <= 1) return frames;
  const sorted = [...frames].sort((a, b) => a.timestampMs - b.timestampMs);
  const firstFrame = sorted[0];
  const lastFrame = sorted[sorted.length - 1];
  if (!firstFrame || !lastFrame) return frames;
  const stepMs = 1000 / Math.max(1, Math.min(30, fps));
  const startTs = firstFrame.timestampMs;
  const endTs = Math.max(startTs + stepMs, lastFrame.timestampMs);
  const targetCount = Math.min(MAX_FRAMES, Math.max(2, Math.ceil((endTs - startTs) / stepMs) + 1));
  const effectiveStep = (endTs - startTs) / Math.max(1, targetCount - 1);

  const out: CapturedFrame[] = [];
  let srcIdx = 0;
  for (let i = 0; i < targetCount; i += 1) {
    const t = startTs + i * effectiveStep;
    while (srcIdx + 1 < sorted.length) {
      const next = sorted[srcIdx + 1];
      if (!next || next.timestampMs > t) break;
      srcIdx += 1;
    }
    const current = sorted[srcIdx] ?? lastFrame;
    out.push({ data: current.data, timestampMs: t });
  }
  return out;
}

async function encodeFramesInBrowserWebm(args: {
  browser: Browser;
  frames: CapturedFrame[];
  width: number;
  height: number;
  fps: number;
}): Promise<{ bytes: Buffer; encoder: string }> {
  const muxerSource = loadWebmMuxerSource();
  const encContext = await args.browser.newContext({
    viewport: { width: Math.min(args.width, 1280), height: Math.min(args.height, 720) },
  });
  try {
    const encPage = await encContext.newPage();
    await encPage.goto("about:blank");

    const cfrFrames = resampleFramesToCfr(args.frames, args.fps);
    const base64Frames = cfrFrames.map((f) => ({
      b64: f.data.toString("base64"),
      ts: f.timestampMs,
    }));
    const safeW = args.width % 2 === 0 ? args.width : args.width - 1;
    const safeH = args.height % 2 === 0 ? args.height : args.height - 1;

    if (muxerSource) {
      await encPage.addScriptTag({ content: muxerSource });
      const webCodecsRes = await encPage.evaluate(
        async ({ frames, width, height, fps }) => {
          const muxGlobal = (window as unknown as { WebMMuxer?: Record<string, unknown> }).WebMMuxer;
          if (!muxGlobal || typeof VideoEncoder === "undefined") {
            return { ok: false as const, reason: "WebCodecs unavailable" };
          }
          const MuxerCtor = muxGlobal.Muxer as new (opts: Record<string, unknown>) => {
            addVideoChunk: (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => void;
            finalize: () => void;
          };
          const ArrayBufferTargetCtor = muxGlobal.ArrayBufferTarget as new () => {
            buffer: ArrayBuffer;
          };

          try {
            const target = new ArrayBufferTargetCtor();
            const muxer = new MuxerCtor({
              target,
              video: { codec: "V_VP8", width, height },
              firstTimestampBehavior: "offset",
            });
            let encError: Error | null = null;
            const encoder = new VideoEncoder({
              output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
              error: (err) => {
                encError = err;
              },
            });
            encoder.configure({
              codec: "vp8",
              width,
              height,
              bitrate: 1_500_000,
              framerate: fps,
            });

            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const c2d = canvas.getContext("2d");
            if (!c2d) throw new Error("2d canvas unavailable");

            const baseTs = frames[0]?.ts ?? 0;
            const frameDurUs = Math.round(1_000_000 / Math.max(1, fps));
            for (let i = 0; i < frames.length; i += 1) {
              const frame = frames[i];
              if (!frame) continue;
              const raw = atob(frame.b64);
              const arr = new Uint8Array(raw.length);
              for (let j = 0; j < raw.length; j += 1) arr[j] = raw.charCodeAt(j);
              const blob = new Blob([arr], { type: "image/jpeg" });
              const bmp = await createImageBitmap(blob);
              c2d.fillStyle = "#000000";
              c2d.fillRect(0, 0, width, height);
              const scale = Math.min(width / bmp.width, height / bmp.height);
              const dw = Math.round(bmp.width * scale);
              const dh = Math.round(bmp.height * scale);
              c2d.drawImage(bmp, Math.round((width - dw) / 2), Math.round((height - dh) / 2), dw, dh);
              bmp.close();

              const tsUs =
                i === 0
                  ? 0
                  : Math.max(
                      i * frameDurUs,
                      Math.round((frame.ts - baseTs) * 1000),
                    );
              const vf = new VideoFrame(canvas, { timestamp: tsUs, duration: frameDurUs });
              encoder.encode(vf, { keyFrame: i % Math.max(1, fps) === 0 });
              vf.close();
            }

            await encoder.flush();
            if (encError) throw encError;
            muxer.finalize();
            encoder.close();

            const outBytes = new Uint8Array(target.buffer);
            let bin = "";
            for (let i = 0; i < outBytes.length; i += 0x8000) {
              bin += String.fromCharCode(...outBytes.subarray(i, i + 0x8000));
            }
            return { ok: true as const, b64: btoa(bin) };
          } catch (err) {
            return {
              ok: false as const,
              reason: err instanceof Error ? err.message : String(err),
            };
          }
        },
        { frames: base64Frames, width: safeW, height: safeH, fps: args.fps },
      );

      if (webCodecsRes.ok) {
        const bytes = Buffer.from(webCodecsRes.b64, "base64");
        assertValidVideoBuffer(bytes, "video/webm");
        return {
          bytes,
          encoder: "webcodecs_vp8_webm",
        };
      }
    }

    // Fallback: canvas.captureStream() + MediaRecorder
    const mrRes = await encPage.evaluate(
      async ({ frames, width, height, fps }) => {
        if (typeof MediaRecorder === "undefined") {
          return { ok: false as const, reason: "MediaRecorder unavailable" };
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const c2d = canvas.getContext("2d");
        if (!c2d) return { ok: false as const, reason: "2d canvas unavailable" };

        const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8")
          ? "video/webm;codecs=vp8"
          : "video/webm";
        const stream = canvas.captureStream(fps);
        const chunks: Blob[] = [];
        const recorder = new MediaRecorder(stream, { mimeType });
        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) chunks.push(ev.data);
        };
        const stopped = new Promise<Blob>((resolve) => {
          recorder.onstop = () => resolve(new Blob(chunks, { type: "video/webm" }));
        });
        recorder.start();

        const delayMs = Math.max(30, Math.round(1000 / Math.max(1, fps)));
        for (const f of frames) {
          const raw = atob(f.b64);
          const arr = new Uint8Array(raw.length);
          for (let j = 0; j < raw.length; j += 1) arr[j] = raw.charCodeAt(j);
          const bmp = await createImageBitmap(new Blob([arr], { type: "image/jpeg" }));
          c2d.fillStyle = "#000000";
          c2d.fillRect(0, 0, width, height);
          const scale = Math.min(width / bmp.width, height / bmp.height);
          const dw = Math.round(bmp.width * scale);
          const dh = Math.round(bmp.height * scale);
          c2d.drawImage(bmp, Math.round((width - dw) / 2), Math.round((height - dh) / 2), dw, dh);
          bmp.close();
          await new Promise((r) => setTimeout(r, delayMs));
        }

        recorder.stop();
        const blob = await stopped;
        const outBytes = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < outBytes.length; i += 0x8000) {
          bin += String.fromCharCode(...outBytes.subarray(i, i + 0x8000));
        }
        return { ok: true as const, b64: btoa(bin) };
      },
      { frames: base64Frames, width: safeW, height: safeH, fps: args.fps },
    );

    if (!mrRes.ok) {
      throw new Error(`In-browser WebM encoding failed: ${mrRes.reason}`);
    }
    const bytes = Buffer.from(mrRes.b64, "base64");
    assertValidVideoBuffer(bytes, "video/webm");
    return {
      bytes,
      encoder: "mediarecorder_webm",
    };
  } finally {
    await encContext.close().catch(() => {});
  }
}

export interface PlaywrightProbeResult {
  ok: boolean;
  browser_version: string | null;
  executable_path_source: string;
  arch: string;
  platform: string;
  launch_ms: number;
  encoder_hint: string;
  error?: string;
}

export async function probePlaywrightBrowser(): Promise<PlaywrightProbeResult> {
  const started = Date.now();
  let browser: Browser | null = null;
  let source = "unknown";
  try {
    const info = await resolveBrowserLaunch();
    source = info.source;
    browser = await chromium.launch({
      headless: true,
      executablePath: info.executablePath,
      args: info.args,
    });
    const browserVersion = browser.version();
    const ffmpegPath = findFfmpegBinary();
    const encoderHint = ffmpegPath
      ? "ffmpeg_h264_mp4 + webcodecs_vp8_webm"
      : process.platform === "linux"
        ? "auto_bootstrap_ffmpeg_h264_mp4 + webcodecs_vp8_webm"
        : loadWebmMuxerSource()
          ? "webcodecs_vp8_webm"
          : "mediarecorder_webm";
    return {
      ok: true,
      browser_version: browserVersion,
      executable_path_source: source,
      arch: process.arch,
      platform: process.platform,
      launch_ms: Math.max(0, Date.now() - started),
      encoder_hint: encoderHint,
    };
  } catch (err) {
    return {
      ok: false,
      browser_version: null,
      executable_path_source: source,
      arch: process.arch,
      platform: process.platform,
      launch_ms: Math.max(0, Date.now() - started),
      encoder_hint: "unavailable",
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

function normalizeUserPlaywrightScript(script: string): {
  code: string;
  isModuleStyle: boolean;
} {
  const hasExportRun = /export\s+(?:default\s+)?(?:async\s+)?function(?:\s+run)?\b/.test(script);
  if (!hasExportRun) {
    return { code: script, isModuleStyle: false };
  }
  const normalized = script
    .replace(/export\s+async\s+function\s+run\b/g, "async function run")
    .replace(/export\s+function\s+run\b/g, "function run")
    .replace(/export\s+default\s+async\s+function\b/g, "const __defaultRun = async function")
    .replace(/export\s+default\s+function\b/g, "const __defaultRun = function");
  return { code: normalized, isModuleStyle: true };
}

export interface PlaywrightRecordingResult {
  videoBytes: Buffer;
  videoMimeType: "video/mp4" | "video/webm";
  videoFilename: string;
  screenshotBytes: Buffer | null;
  encoder: string;
  browserVersion: string;
  durationMs: number;
  frameCount: number;
  finalUrl: string;
  pageTitle: string;
  scriptLogs: string[];
  consoleLogs: string[];
  pageErrors: string[];
}

export interface RecordPlaywrightScriptArgs {
  script: string;
  url?: string;
  params?: Record<string, unknown>;
  viewportWidth?: number;
  viewportHeight?: number;
  fps?: number;
  format?: "auto" | "mp4" | "webm";
  timeoutMs?: number;
  showActions?: boolean;
  captureFinalScreenshot?: boolean;
}

export async function recordPlaywrightScript(
  args: RecordPlaywrightScriptArgs,
): Promise<PlaywrightRecordingResult> {
  if (!args.script || !args.script.trim()) {
    throw new Error("Playwright script is required.");
  }
  if (args.url && args.url.trim()) {
    await assertSafeRemoteUrl(args.url.trim(), { checkDns: true });
  }

  const width = Math.min(Math.max(Math.round(args.viewportWidth ?? DEFAULT_VIEWPORT.width), 320), 1920);
  const height = Math.min(Math.max(Math.round(args.viewportHeight ?? DEFAULT_VIEWPORT.height), 240), 1080);
  const fps = Math.min(Math.max(Math.round(args.fps ?? DEFAULT_FPS), 1), 30);
  const format = args.format ?? "auto";
  const timeoutMs = Math.min(Math.max(Math.round(args.timeoutMs ?? DEFAULT_TIMEOUT_MS), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);

  const workDir = path.join(os.tmpdir(), `shimshimma-pw-${ulid()}`);
  await fsp.mkdir(workDir, { recursive: true });
  const nativeWebmPath = path.join(workDir, "raw-screencast.webm");

  const scriptLogs: string[] = [];
  const consoleLogs: string[] = [];
  const pageErrors: string[] = [];
  const capturedFrames: CapturedFrame[] = [];

  const pushLog = (arr: string[], level: string, parts: unknown[]) => {
    if (arr.length < 100) {
      arr.push(
        `[${level}] ${parts
          .map((p) => {
            if (typeof p === "string") return p;
            try {
              return JSON.stringify(p);
            } catch {
              return String(p);
            }
          })
          .join(" ")
          .slice(0, 500)}`,
      );
    }
  };

  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let usedNativeWebm = false;
  let screencastStarted = false;
  let cdpSession: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | null = null;
  const startedAt = Date.now();

  try {
    const launchInfo = await resolveBrowserLaunch();
    browser = await chromium.launch({
      headless: true,
      executablePath: launchInfo.executablePath,
      args: launchInfo.args,
    });
    const browserVersion = browser.version();

    context = await browser.newContext({
      viewport: { width, height },
      acceptDownloads: false,
    });
    await attachSsrfGuard(context);

    page = await context.newPage();
    page.setDefaultTimeout(Math.min(15_000, timeoutMs));

    page.on("console", (msg) => {
      pushLog(consoleLogs, msg.type(), [msg.text()]);
    });
    page.on("pageerror", (err) => {
      if (pageErrors.length < 50) pageErrors.push(err.message.slice(0, 500));
    });

    // Capture via Playwright 1.66 VP9 .webm screencast (preserves real PTS + action overlays)
    // and collect JPEG frames as fallback. We never emit Playwright's raw fragmented AV1 .mp4.
    const onFrame = ({ data }: { data: Buffer; timestamp: number }) => {
      if (capturedFrames.length < MAX_FRAMES) {
        capturedFrames.push({
          data: Buffer.isBuffer(data) ? data : Buffer.from(data),
          timestampMs: Date.now(),
        });
      }
    };

    if (page.screencast && typeof page.screencast.start === "function") {
      try {
        await page.screencast.start({
          path: nativeWebmPath,
          size: { width, height },
          fps,
          quality: 80,
          onFrame,
        });
        usedNativeWebm = true;
        if (args.showActions) {
          await page.screencast.showActions().catch(() => {});
        }
        screencastStarted = true;
      } catch {
        usedNativeWebm = false;
        screencastStarted = false;
      }
    }

    // Fallback to raw CDP Page.startScreencast if Playwright screencast failed to start
    if (!screencastStarted) {
      cdpSession = await context.newCDPSession(page);
      cdpSession.on("Page.screencastFrame", (ev) => {
        if (capturedFrames.length < MAX_FRAMES) {
          capturedFrames.push({
            data: Buffer.from(ev.data, "base64"),
            timestampMs: Date.now(),
          });
        }
        void cdpSession
          ?.send("Page.screencastFrameAck", { sessionId: ev.sessionId })
          .catch(() => {});
      });
      await cdpSession.send("Page.startScreencast", {
        format: "jpeg",
        quality: 80,
        maxWidth: width,
        maxHeight: height,
        everyNthFrame: 1,
      });
    }

    // Navigate to optional starting URL before running user script
    if (args.url && args.url.trim()) {
      await page.goto(args.url.trim(), {
        waitUntil: "domcontentloaded",
        timeout: Math.min(20_000, timeoutMs),
      });
      const initialSnap = await page.screenshot({ type: "jpeg", quality: 80 }).catch(() => null);
      if (initialSnap && capturedFrames.length < MAX_FRAMES) {
        capturedFrames.push({ data: initialSnap, timestampMs: Date.now() });
      }
    }

    // Run user script inside restricted node:vm sandbox (no process, require, fs, browser)
    const { code, isModuleStyle } = normalizeUserPlaywrightScript(args.script);
    const vmContext = vm.createContext({
      page,
      params: args.params ?? {},
      log: (...parts: unknown[]) => pushLog(scriptLogs, "info", parts),
      sleep: (ms: number) =>
        new Promise<void>((resolve) =>
          setTimeout(resolve, Math.min(Math.max(0, Math.round(ms)), 10_000)),
        ),
      console: {
        log: (...parts: unknown[]) => pushLog(scriptLogs, "info", parts),
        info: (...parts: unknown[]) => pushLog(scriptLogs, "info", parts),
        warn: (...parts: unknown[]) => pushLog(scriptLogs, "warn", parts),
        error: (...parts: unknown[]) => pushLog(scriptLogs, "error", parts),
      },
      URL,
      URLSearchParams,
      JSON,
      Math,
      Date,
      Array,
      Object,
      String,
      Number,
      Boolean,
      RegExp,
      Map,
      Set,
      Promise,
    });

    const wrapped = isModuleStyle
      ? `(async () => {\n${code}\nconst __fn = (typeof run === "function") ? run : (typeof __defaultRun === "function" ? __defaultRun : null);\nif (!__fn) { throw new Error("Exported script must define async function run({ page, params, log, sleep })."); }\nreturn await __fn({ page, params, log, sleep });\n})()`
      : `(async () => {\n${code}\n})()`;

    const scriptPromise = Promise.resolve(
      vm.runInContext(wrapped, vmContext, {
        filename: "user-playwright-script.mjs",
        timeout: Math.min(timeoutMs, 15_000),
      }),
    );
    const timerPromise = new Promise<never>((_, reject) => {
      const id = setTimeout(
        () => reject(new Error(`Playwright script timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      id.unref?.();
    });
    await Promise.race([scriptPromise, timerPromise]);

    // Capture a final frame + optional PNG screenshot
    const finalJpeg = await page.screenshot({ type: "jpeg", quality: 80 }).catch(() => null);
    if (finalJpeg && capturedFrames.length < MAX_FRAMES) {
      capturedFrames.push({ data: finalJpeg, timestampMs: Date.now() });
    }
    const screenshotBytes =
      args.captureFinalScreenshot === false
        ? null
        : await page.screenshot({ type: "png" }).catch(() => null);

    const finalUrl = page.url();
    const pageTitle = await page.title().catch(() => "");

    // Stop recording cleanly
    if (screencastStarted && page.screencast) {
      await page.screencast.stop().catch(() => {});
    }
    if (cdpSession) {
      await cdpSession.send("Page.stopScreencast").catch(() => {});
      await cdpSession.detach().catch(() => {});
    }

    // Ensure we always have a valid ffmpeg-transcoded output when ffmpeg is available
    const targetFormat: "mp4" | "webm" = format === "webm" ? "webm" : "mp4";
    const ffmpegPath = await resolveFfmpegBinary();

    // Tier 1: transcode Playwright's VP9 .webm screencast with ffmpeg to progressive
    // H.264 faststart MP4 (avc1, yuv420p, TV range, CFR) or seekable VP8 WebM
    if (ffmpegPath && usedNativeWebm) {
      try {
        const stat = await fsp.stat(nativeWebmPath);
        if (stat.size > 1024) {
          const out = await transcodeMediaWithFfmpeg({
            ffmpegPath,
            inputPath: nativeWebmPath,
            workDir,
            fps,
            width,
            height,
            targetFormat,
          });
          return {
            videoBytes: out.bytes,
            videoMimeType: out.mimeType,
            videoFilename: out.filename,
            screenshotBytes,
            encoder: out.encoder,
            browserVersion,
            durationMs: Math.max(0, Date.now() - startedAt),
            frameCount: capturedFrames.length,
            finalUrl,
            pageTitle,
            scriptLogs,
            consoleLogs,
            pageErrors,
          };
        }
      } catch (err) {
        pushLog(scriptLogs, "warn", [
          `ffmpeg screencast transcode fell back to frame encoding: ${err instanceof Error ? err.message : String(err)}`,
        ]);
      }
    }

    // Ensure at least 2 frames so frame encoders always emit a playable video
    if (capturedFrames.length === 0) {
      const snap = await page.screenshot({ type: "jpeg", quality: 80 });
      capturedFrames.push({ data: snap, timestampMs: startedAt });
    }
    const onlyFrame = capturedFrames[0];
    if (capturedFrames.length === 1 && onlyFrame) {
      capturedFrames.push({
        data: onlyFrame.data,
        timestampMs: onlyFrame.timestampMs + 1000,
      });
    }

    // Tier 2: ffmpeg ffconcat frame encoder respecting real wall-clock durations
    if (ffmpegPath) {
      const out = await encodeFramesWithFfmpeg({
        ffmpegPath,
        frames: capturedFrames,
        workDir,
        fps,
        width,
        height,
        targetFormat,
      });
      return {
        videoBytes: out.bytes,
        videoMimeType: out.mimeType,
        videoFilename: out.filename,
        screenshotBytes,
        encoder: out.encoder,
        browserVersion,
        durationMs: Math.max(0, Date.now() - startedAt),
        frameCount: capturedFrames.length,
        finalUrl,
        pageTitle,
        scriptLogs,
        consoleLogs,
        pageErrors,
      };
    }

    // Tier 3: Zero-ffmpeg fallback — CFR-resampled WebCodecs (VP8 + webm-muxer) or MediaRecorder WebM
    const encoded = await encodeFramesInBrowserWebm({
      browser,
      frames: capturedFrames,
      width,
      height,
      fps,
    });
    return {
      videoBytes: encoded.bytes,
      videoMimeType: "video/webm",
      videoFilename: "recording.webm",
      screenshotBytes,
      encoder: encoded.encoder,
      browserVersion,
      durationMs: Math.max(0, Date.now() - startedAt),
      frameCount: capturedFrames.length,
      finalUrl,
      pageTitle,
      scriptLogs,
      consoleLogs,
      pageErrors,
    };
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface PlaywrightUrlStep {
  action: "click" | "fill" | "press" | "wait" | "scroll";
  selector?: string;
  value?: string;
  key?: string;
  ms?: number;
}

export async function recordPlaywrightUrl(args: {
  url: string;
  waitMs?: number;
  scrollToBottom?: boolean;
  steps?: PlaywrightUrlStep[];
  viewportWidth?: number;
  viewportHeight?: number;
  fps?: number;
  format?: "auto" | "mp4" | "webm";
  timeoutMs?: number;
  showActions?: boolean;
  captureFinalScreenshot?: boolean;
}): Promise<PlaywrightRecordingResult> {
  const waitMs = Math.min(Math.max(Math.round(args.waitMs ?? 1500), 0), 10_000);
  const steps = Array.isArray(args.steps) ? args.steps.slice(0, 20) : [];
  const script = `
log("Loaded", page.url());
if (params.waitMs > 0) await sleep(params.waitMs);
for (const step of params.steps) {
  if (step.action === "click" && step.selector) {
    log("click", step.selector);
    await page.locator(step.selector).first().click();
  } else if (step.action === "fill" && step.selector) {
    log("fill", step.selector);
    await page.locator(step.selector).first().fill(String(step.value ?? ""));
  } else if (step.action === "press" && step.key) {
    log("press", step.key);
    await page.keyboard.press(String(step.key));
  } else if (step.action === "wait") {
    await sleep(Number(step.ms ?? 1000));
  } else if (step.action === "scroll") {
    await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.8)));
    await sleep(500);
  }
}
if (params.scrollToBottom) {
  log("Scrolling page");
  for (let i = 0; i < 6; i += 1) {
    await page.evaluate(() => window.scrollBy(0, Math.round(window.innerHeight * 0.75)));
    await sleep(450);
  }
}
await sleep(500);
`;
  return recordPlaywrightScript({
    url: args.url,
    script,
    params: {
      waitMs,
      scrollToBottom: Boolean(args.scrollToBottom),
      steps,
    },
    viewportWidth: args.viewportWidth,
    viewportHeight: args.viewportHeight,
    fps: args.fps,
    format: args.format,
    timeoutMs: args.timeoutMs,
    showActions: args.showActions,
    captureFinalScreenshot: args.captureFinalScreenshot,
  });
}
