// src/core/media.ts
// Pure, client-safe MIME classification, formatting, and HTML/Three.js sandbox preparation helpers.
// ZERO Node.js, database, or AWS imports so client components can import this safely.

export type AssetCategory = "video" | "audio" | "document" | "image" | "note" | "file";

export function normalizeMime(mimeType: string | null | undefined): string {
  return (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isHtmlMime(mimeType: string | null | undefined): boolean {
  const m = normalizeMime(mimeType);
  return m === "text/html" || m === "application/xhtml+xml";
}

export function isPdfMime(mimeType: string | null | undefined): boolean {
  return normalizeMime(mimeType) === "application/pdf";
}

export function isSvgMime(mimeType: string | null | undefined): boolean {
  return normalizeMime(mimeType) === "image/svg+xml";
}

export function isImageMime(mimeType: string | null | undefined): boolean {
  const m = normalizeMime(mimeType);
  return m.startsWith("image/") && m !== "image/svg+xml";
}

export function isVideoMime(mimeType: string | null | undefined): boolean {
  return normalizeMime(mimeType).startsWith("video/");
}

export function isAudioMime(mimeType: string | null | undefined): boolean {
  return normalizeMime(mimeType).startsWith("audio/");
}

export function isMarkdownMime(mimeType: string | null | undefined): boolean {
  const m = normalizeMime(mimeType);
  return m === "text/markdown" || m === "text/x-markdown";
}

export function isCsvMime(mimeType: string | null | undefined): boolean {
  const m = normalizeMime(mimeType);
  return m === "text/csv" || m === "application/csv";
}

export function isTextOrJsonMime(mimeType: string | null | undefined): boolean {
  const m = normalizeMime(mimeType);
  if (isHtmlMime(m)) return false;
  return (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/ld+json" ||
    m === "application/x-yaml" ||
    m === "application/yaml" ||
    m === "application/xml" ||
    m === "application/javascript" ||
    m === "application/ecmascript"
  );
}

export function classifyAssetCategory(mimeType: string): AssetCategory {
  const m = normalizeMime(mimeType);
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m === "image/svg+xml" || m === "application/pdf" || isHtmlMime(m)) return "document";
  if (m.startsWith("image/")) return "image";
  if (isTextOrJsonMime(m)) return "note";
  return "file";
}

export function isPreviewableMime(mimeType: string | null | undefined): boolean {
  return (
    isHtmlMime(mimeType) ||
    isPdfMime(mimeType) ||
    isSvgMime(mimeType) ||
    isImageMime(mimeType) ||
    isVideoMime(mimeType) ||
    isAudioMime(mimeType) ||
    isTextOrJsonMime(mimeType)
  );
}

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const ss = String(secs).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, "0")}:${ss}`;
  }
  return `${mins}:${ss}`;
}

export function detectThreeJsHtml(html: string): boolean {
  if (!html) return false;
  if (/three\.module(?:\.min)?\.js|three\/addons|three\.core\.js/i.test(html)) return true;
  if (/\bTHREE\.[A-Z]|\bWebGLRenderer\b/i.test(html)) return true;
  if (/<canvas\b/i.test(html) && /\bwebgl2?\b/i.test(html)) return true;
  return false;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildErrorBridgeScript(bridgeToken: string): string {
  const safeToken = JSON.stringify(bridgeToken);
  return `<script>(function(){var T=${safeToken};function send(m){try{if(window.parent&&window.parent!==window){window.parent.postMessage({__shimPreviewError:T,message:String(m||"Preview script error").slice(0,400)},"*");}}catch(e){}}window.addEventListener("error",function(ev){var msg=ev&&ev.message?ev.message:(ev&&ev.target&&ev.target.src?"Failed to load "+ev.target.src:"Runtime error");send(msg);},true);window.addEventListener("unhandledrejection",function(ev){var r=ev&&ev.reason;send(r&&r.message?r.message:String(r||"Unhandled promise rejection"));});})();</script>`;
}

export function prepareHtmlForSandboxPreview(
  rawHtml: string,
  origin: string,
  options?: { bridgeToken?: string },
): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  let html = rawHtml;

  if (cleanOrigin) {
    const vendorBase = `${cleanOrigin}/vendor/three`;
    html = html
      // CDN Three.js module entrypoints (jsdelivr, unpkg, esm.sh, cdnjs)
      .replace(
        /https:\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/three(?:@[^/"'\s]+)?\/build\/three\.module(?:\.min)?\.js/gi,
        `${vendorBase}/three.module.js`,
      )
      .replace(
        /https:\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/three(?:@[^/"'\s]+)?\/build\/three\.core(?:\.min)?\.js/gi,
        `${vendorBase}/three.core.js`,
      )
      .replace(
        /https:\/\/(?:cdn\.jsdelivr\.net\/npm|unpkg\.com)\/three(?:@[^/"'\s]+)?\/examples\/jsm\//gi,
        `${vendorBase}/jsm/`,
      )
      .replace(
        /https:\/\/esm\.sh\/three(?:@[^/"'\s]+)?\/examples\/jsm\//gi,
        `${vendorBase}/jsm/`,
      )
      .replace(
        /https:\/\/esm\.sh\/three(?:@[^/"'\s]+)?(?=["'\s])/gi,
        `${vendorBase}/three.module.js`,
      )
      .replace(
        /https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/three\.js\/[^/"'\s]+\/three\.module(?:\.min)?\.js/gi,
        `${vendorBase}/three.module.js`,
      )
      .replace(
        /https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/three\.js\/[^/"'\s]+\/three\.core(?:\.min)?\.js/gi,
        `${vendorBase}/three.core.js`,
      )
      // Root-relative /vendor/three/... references inside opaque-origin srcDoc iframes
      .replace(
        /(["'(])\/vendor\/three\//g,
        `$1${vendorBase}/`,
      );
  }

  const headInjections: string[] = [];
  if (cleanOrigin && !/<base\b/i.test(html)) {
    headInjections.push(`<base href="${escapeAttr(`${cleanOrigin}/`)}">`);
  }
  if (options?.bridgeToken) {
    headInjections.push(buildErrorBridgeScript(options.bridgeToken));
  }

  if (headInjections.length > 0) {
    const snippet = headInjections.join("");
    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (match) => `${match}${snippet}`);
    } else if (/<html[^>]*>/i.test(html)) {
      html = html.replace(/<html[^>]*>/i, (match) => `${match}<head>${snippet}</head>`);
    } else {
      html = `${snippet}${html}`;
    }
  }

  return html;
}

/**
 * Prepares HTML/Three.js output for external MCP clients (e.g. Claude Artifacts, Gemini Canvas):
 * rewrites root-relative `/vendor/three/` URLs to absolute origin URLs without injecting
 * Studio's internal postMessage error-bridge script.
 */
export function prepareHtmlForExternalMcpClient(rawHtml: string, origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  if (!cleanOrigin || !rawHtml) return rawHtml;
  const vendorBase = `${cleanOrigin}/vendor/three`;
  return rawHtml.replace(/(["'(])\/vendor\/three\//g, `$1${vendorBase}/`);
}
