// lib/net-guard.ts
// Shared SSRF, DNS-rebinding (IP-pinning fetch), and error-redaction helpers for ShimShimma.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const BLOCKED_EXACT_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === undefined || b === undefined) return true;
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip) return true;
  if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:0" || ip === "0:0:0:0:0:0:0:1") {
    return true;
  }
  // IPv4-mapped IPv6 addresses: ::ffff:127.0.0.1 or ::ffff:7f00:1
  const v4Dotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4Dotted?.[1]) {
    return isBlockedIpv4(v4Dotted[1]);
  }
  const v4Hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (v4Hex?.[1] && v4Hex[2]) {
    const hi = parseInt(v4Hex[1], 16);
    const lo = parseInt(v4Hex[2], 16);
    return isBlockedIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  // Link-local fe80::/10, Unique Local fc00::/7, Multicast ff00::/8
  if (/^fe[89ab][0-9a-f]?:/i.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(ip) || /^fc:/i.test(ip) || /^fd:/i.test(ip)) return true;
  if (/^ff[0-9a-f]{2}:/i.test(ip)) return true;
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip) return false;
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return false;
}

export function isBlockedHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h) return true;
  if (BLOCKED_EXACT_HOSTNAMES.has(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const family = net.isIP(h);
  if (family === 4) return isBlockedIpv4(h);
  if (family === 6) return isBlockedIpv6(h);
  return false;
}

export interface ValidatedRemoteTarget {
  url: URL;
  resolvedIp: string | null;
  family: 4 | 6 | 0;
}

export async function resolveAndValidateRemoteUrl(
  rawUrl: string,
  options?: { allowedHosts?: Set<string>; checkDns?: boolean },
): Promise<ValidatedRemoteTarget> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`BLOCKED_PROTOCOL: '${parsed.protocol}' is not allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("BLOCKED_CREDENTIALS: Embedded URL credentials are not allowed.");
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (isBlockedHostname(host)) {
    throw new Error(`BLOCKED_HOST: '${host}' is a private, loopback, or metadata address.`);
  }
  if (options?.allowedHosts) {
    if (options.allowedHosts.size === 0 || !options.allowedHosts.has(host)) {
      throw new Error(`NETWORK_DENIED: '${host}' is not listed in shim manifest.network allowlist.`);
    }
  }
  const literalFamily = net.isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url: parsed, resolvedIp: host, family: literalFamily };
  }
  if (options?.checkDns !== false) {
    const records = await dns.lookup(host, { all: true });
    if (records.length === 0) {
      throw new Error(`DNS_LOOKUP_EMPTY: '${host}' did not resolve to any IP address.`);
    }
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        throw new Error(
          `BLOCKED_DNS_TARGET: '${host}' resolved to private/loopback/metadata IP '${rec.address}'.`,
        );
      }
    }
    const first = records[0];
    if (!first) {
      throw new Error(`DNS_LOOKUP_EMPTY: '${host}' did not resolve to any IP address.`);
    }
    return {
      url: parsed,
      resolvedIp: first.address,
      family: first.family === 6 ? 6 : 4,
    };
  }
  return { url: parsed, resolvedIp: null, family: 0 };
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  options?: { allowedHosts?: Set<string>; checkDns?: boolean },
): Promise<URL> {
  const { url } = await resolveAndValidateRemoteUrl(rawUrl, options);
  return url;
}

function serializeRequestHeaders(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  const h = new Headers(initHeaders);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function normalizeRequestBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf-8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf-8");
  throw new Error("UNSUPPORTED_BODY_TYPE: Only string, Buffer, TypedArray, ArrayBuffer, or URLSearchParams bodies are supported.");
}

// Performs an HTTP/HTTPS request pinned to the single DNS-validated IP address
// so a second DNS lookup cannot rebind to a private/metadata address (TOCTOU).
export async function pinnedFetch(
  rawUrl: string,
  init?: RequestInit,
  options?: { allowedHosts?: Set<string>; timeoutMs?: number },
): Promise<Response> {
  const target = await resolveAndValidateRemoteUrl(rawUrl, {
    allowedHosts: options?.allowedHosts,
    checkDns: true,
  });
  const bodyBuf = await normalizeRequestBody(init?.body);
  const headers = serializeRequestHeaders(init?.headers);
  if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["content-length"] = String(bodyBuf.length);
  }
  const host = target.url.hostname.replace(/^\[|\]$/g, "");
  const port = target.url.port
    ? Number(target.url.port)
    : target.url.protocol === "https:"
      ? 443
      : 80;
  const isHttps = target.url.protocol === "https:";
  const pinnedIp = target.resolvedIp;
  const pinnedFamily = target.family;
  const timeoutMs = Math.min(Math.max(Math.round(options?.timeoutMs ?? 20_000), 500), 60_000);

  return new Promise<Response>((resolve, reject) => {
    const reqOptions: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: host,
      port,
      path: `${target.url.pathname}${target.url.search}`,
      method: (init?.method ?? "GET").toUpperCase(),
      headers,
      timeout: timeoutMs,
      ...(isHttps ? { servername: host } : {}),
      ...(pinnedIp && (pinnedFamily === 4 || pinnedFamily === 6)
        ? {
            lookup: (_hostname, lookupOpts, cb) => {
              if (lookupOpts && typeof lookupOpts === "object" && "all" in lookupOpts && lookupOpts.all) {
                cb(null, [{ address: pinnedIp, family: pinnedFamily }]);
                return;
              }
              cb(null, pinnedIp, pinnedFamily);
            },
          }
        : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const maxResponseBytes = 15 * 1024 * 1024;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxResponseBytes) {
          req.destroy(new Error(`RESPONSE_TOO_LARGE: Exceeded ${maxResponseBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else if (typeof v === "string") {
            resHeaders.set(k, v);
          }
        }
        const status = res.statusCode ?? 502;
        const noBody = status === 204 || status === 205 || status === 304;
        const bytes = noBody ? null : new Uint8Array(Buffer.concat(chunks));
        resolve(
          new Response(bytes, {
            status,
            statusText: res.statusMessage ?? "",
            headers: resHeaders,
          }),
        );
      });
      res.on("error", reject);
    });

    const onAbort = () => {
      req.destroy(init?.signal?.reason instanceof Error ? init.signal.reason : new Error("Request aborted"));
    };
    if (init?.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal?.removeEventListener("abort", onAbort));
    }

    req.on("timeout", () => {
      req.destroy(new Error(`REQUEST_TIMEOUT: Timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function sanitizeErrorMessage(raw: string): string {
  return String(raw ?? "")
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[redacted]")
    .replace(/(https?:\/\/)[^@\s/]+:[^@\s/]+@/gi, "$1[redacted]@")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]")
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[redacted]")
    .replace(/([?&]key=)[^&\s'"]+/gi, "$1[redacted]")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,}|GOCSPX-[A-Za-z0-9_-]{6,}|1\/\/0[A-Za-z0-9_-]{10,}|sk-(?:or-v1-)?[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|cfut_[A-Za-z0-9_-]{12,}|cs_(?:at|rt|sec|code|cst)_[A-Za-z0-9._-]{16,})\b/g, "[redacted]")
    .slice(0, 500);
}
