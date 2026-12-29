// lib/login-rate-limit.ts
// Sliding-window in-memory brute-force protection for operator password sign-in.
export const LOGIN_MAX_FAILED_ATTEMPTS = 5;
export const LOGIN_WINDOW_MS = 5 * 60 * 1000;
export const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;
const MAX_TRACKED_KEYS = 500;

interface RateLimitEntry {
  failures: number[];
  lockedUntilMs: number;
}

const g = globalThis as { __shimshimmaLoginRateLimit?: Map<string, RateLimitEntry> };

function getStore(): Map<string, RateLimitEntry> {
  if (!g.__shimshimmaLoginRateLimit) {
    g.__shimshimmaLoginRateLimit = new Map<string, RateLimitEntry>();
  }
  return g.__shimshimmaLoginRateLimit;
}

function pruneEntry(entry: RateLimitEntry, nowMs: number): RateLimitEntry {
  const cutoff = nowMs - LOGIN_WINDOW_MS;
  const recent = entry.failures.filter((ts) => ts > cutoff);
  const lockedUntilMs = entry.lockedUntilMs > nowMs ? entry.lockedUntilMs : 0;
  return { failures: recent, lockedUntilMs };
}

export function checkLoginRateLimit(
  key: string,
  nowMs = Date.now(),
): { allowed: boolean; retryAfterSec: number; remainingAttempts: number } {
  const store = getStore();
  const raw = store.get(key);
  if (!raw) {
    return { allowed: true, retryAfterSec: 0, remainingAttempts: LOGIN_MAX_FAILED_ATTEMPTS };
  }
  const pruned = pruneEntry(raw, nowMs);
  if (pruned.failures.length === 0 && pruned.lockedUntilMs === 0) {
    store.delete(key);
    return { allowed: true, retryAfterSec: 0, remainingAttempts: LOGIN_MAX_FAILED_ATTEMPTS };
  }
  store.set(key, pruned);
  if (pruned.lockedUntilMs > nowMs) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((pruned.lockedUntilMs - nowMs) / 1000)),
      remainingAttempts: 0,
    };
  }
  return {
    allowed: true,
    retryAfterSec: 0,
    remainingAttempts: Math.max(0, LOGIN_MAX_FAILED_ATTEMPTS - pruned.failures.length),
  };
}

export function recordLoginFailure(
  key: string,
  nowMs = Date.now(),
): { locked: boolean; retryAfterSec: number; remainingAttempts: number } {
  const store = getStore();
  const raw = store.get(key) ?? { failures: [], lockedUntilMs: 0 };
  const pruned = pruneEntry(raw, nowMs);
  const nextFailures = [...pruned.failures, nowMs];
  const locked = nextFailures.length >= LOGIN_MAX_FAILED_ATTEMPTS;
  const nextEntry: RateLimitEntry = {
    failures: locked ? [] : nextFailures,
    lockedUntilMs: locked ? nowMs + LOGIN_LOCKOUT_MS : pruned.lockedUntilMs,
  };
  store.set(key, nextEntry);
  if (store.size > MAX_TRACKED_KEYS) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  return {
    locked,
    retryAfterSec: locked ? Math.ceil(LOGIN_LOCKOUT_MS / 1000) : 0,
    remainingAttempts: locked ? 0 : Math.max(0, LOGIN_MAX_FAILED_ATTEMPTS - nextFailures.length),
  };
}

export function clearLoginFailures(key: string): void {
  getStore().delete(key);
}

export function resetLoginRateLimiterForTests(): void {
  getStore().clear();
}
