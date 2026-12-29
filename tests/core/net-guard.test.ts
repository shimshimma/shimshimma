import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertSafeRemoteUrl,
  isBlockedHostname,
  isBlockedIp,
  sanitizeErrorMessage,
} from "@/core/net-guard";

describe("net-guard", () => {
  it("blocks private, loopback, CGNAT, link-local, and metadata IPv4 addresses", () => {
    for (const ip of ["0.0.0.0", "10.0.0.5", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.1.10", "224.0.0.1"]) {
      assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
    }
    for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34"]) {
      assert.equal(isBlockedIp(ip), false, `expected ${ip} to be allowed`);
    }
  });

  it("blocks IPv6 loopback, link-local, ULA, and IPv4-mapped private addresses", () => {
    for (const ip of ["::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:7f00:1"]) {
      assert.equal(isBlockedIp(ip), true, `expected ${ip} to be blocked`);
    }
    assert.equal(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946"), false);
    assert.equal(isBlockedIp("::ffff:8.8.8.8"), false);
  });

  it("blocks localhost, .internal, .local, and cloud metadata hostnames", () => {
    for (const host of ["localhost", "foo.localhost", "printer.local", "db.internal", "metadata.google.internal"]) {
      assert.equal(isBlockedHostname(host), true, `expected ${host} to be blocked`);
    }
    assert.equal(isBlockedHostname("api.example.com"), false);
  });

  it("rejects non-http(s) protocols, embedded credentials, and non-allowlisted hosts", async () => {
    await assert.rejects(() => assertSafeRemoteUrl("file:///etc/passwd", { checkDns: false }), /BLOCKED_PROTOCOL/);
    await assert.rejects(() => assertSafeRemoteUrl("https://user:pass@example.com/", { checkDns: false }), /BLOCKED_CREDENTIALS/);
    await assert.rejects(() => assertSafeRemoteUrl("http://127.0.0.1:8080/health", { checkDns: false }), /BLOCKED_HOST/);
    await assert.rejects(
      () => assertSafeRemoteUrl("https://evil.example.com/", { allowedHosts: new Set(["api.example.com"]), checkDns: false }),
      /NETWORK_DENIED/,
    );
    const ok = await assertSafeRemoteUrl("https://api.example.com/v1", {
      allowedHosts: new Set(["api.example.com"]),
      checkDns: false,
    });
    assert.equal(ok.hostname, "api.example.com");
  });

  it("redacts secrets, bearer tokens, and DB connection strings in errors", () => {
    const fakeKey = ["sk", "or", "v1", "1234567890abcdef123456"].join("-");
    const raw = `Failed connecting postgresql://admin:supersecret@db.internal/shimshimma with Bearer abcdefghijklmnop and ${fakeKey}`;
    const clean = sanitizeErrorMessage(raw);
    assert.ok(!clean.includes("supersecret"));
    assert.ok(!clean.includes("abcdefghijklmnop"));
    assert.ok(!clean.includes(fakeKey));
    assert.ok(clean.includes("[redacted]"));
  });
});
