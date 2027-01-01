// lib/db.ts
// Lazy async Postgres pool supporting:
//   1. AWS Amplify Gen 3 managed Postgres relay via @aws-amplifygen3/db-js
//      (short-lived AWS Sign-In tokens, auto-refreshed before 1h expiry).
//   2. Direct DATABASE_URL / AMPLIFY_DATABASE_URL / PGHOST for local dev/CI.
// Eagerly constructing Pool at module-import time crashes `next build`.
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { createMemoryPoolClient, executeMemoryQuery } from "@/aws/memory-store";
import {
  hasPostgresEnvConfig,
  isLocalMode,
  isAmplifyRelayConfigured,
} from "@/core/app-config";
import { logError, logInfo, logTrace, logWarn } from "@/core/logger";

const SLOW_QUERY_WARN_MS = 500;

const MAX_COLD_WAKE_RETRIES = 3;

export function parseRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const obj = err as Record<string, unknown>;
  const headers = (obj.headers ?? (obj.response as Record<string, unknown> | undefined)?.headers) as
    | Record<string, unknown>
    | { get?: (k: string) => string | null }
    | undefined;
  let raw: unknown = obj.retryAfter ?? obj.retry_after;
  if (!raw && headers) {
    if (typeof (headers as { get?: unknown }).get === "function") {
      raw = (headers as { get: (k: string) => string | null }).get("retry-after");
    } else {
      const rec = headers as Record<string, unknown>;
      raw = rec["retry-after"] ?? rec["Retry-After"];
    }
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.min(raw * 1000, 10_000);
  }
  if (typeof raw === "string") {
    const secs = Number(raw.trim());
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(secs * 1000, 10_000);
    }
  }
  return null;
}

export function isColdWakeRetryableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as Record<string, unknown>;
  const code = String(obj.code ?? "");
  const status = Number(obj.status ?? obj.statusCode ?? (obj.response as Record<string, unknown> | undefined)?.status ?? 0);
  const msg = String(obj.message ?? "").toLowerCase();
  if (status === 503) return true;
  if (code === "57P03" || code === "57P01" || code === "ECONNRESET" || code === "ETIMEDOUT") return true;
  if (
    msg.includes("database system is starting up") ||
    msg.includes("503") ||
    msg.includes("service unavailable") ||
    msg.includes("connection terminated unexpectedly")
  ) {
    return true;
  }
  return false;
}

export async function withColdWakeRetry<T>(fn: () => Promise<T>, maxRetries = MAX_COLD_WAKE_RETRIES): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxRetries || !isColdWakeRetryableError(err)) {
        throw err;
      }
      const retryAfterMs = parseRetryAfterMs(err);
      const delayMs = retryAfterMs ?? Math.min(500 * Math.pow(2, attempt), 5_000);
      attempt += 1;
      logWarn("db.cold_wake.retry", { component: "db", attempt, delay_ms: delayMs });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}


function extractSqlVerb(firstArg: unknown): string {
  const raw =
    typeof firstArg === "string"
      ? firstArg
      : firstArg && typeof firstArg === "object" && "text" in firstArg && typeof (firstArg as { text: unknown }).text === "string"
        ? (firstArg as { text: string }).text
        : "";
  const match = raw.trimStart().match(/^([A-Za-z]+)/);
  return match?.[1]?.toUpperCase() ?? "QUERY";
}

const POOL_MAX_AGE_MS = 40 * 60 * 1000;

declare global {
  var __shimshimmaPgPool: Pool | undefined;
  var __shimshimmaPgPoolCreatedAt: number | undefined;
  var __shimshimmaPgPoolPromise: Promise<Pool> | undefined;
}

export function isPostgresConfigured(): boolean {
  return hasPostgresEnvConfig();
}

export function isUsingMemoryStore(): boolean {
  return isLocalMode() && !isPostgresConfigured();
}

function buildDirectPoolConfig(): PoolConfig {
  const connectionString =
    process.env.DATABASE_URL?.trim() ||
    process.env.AMPLIFY_DATABASE_URL?.trim() ||
    process.env.DB_CONNECTION_STRING?.trim();
  const useSsl =
    process.env.DATABASE_SSL === "true" ||
    (process.env.DATABASE_SSL !== "false" && process.env.NODE_ENV === "production");

  if (connectionString) {
    return {
      connectionString,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: useSsl ? { rejectUnauthorized: true } : undefined,
    };
  }
  if (process.env.PGHOST) {
    return {
      host: process.env.PGHOST,
      port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
      database: process.env.PGDATABASE ?? "shimshimma",
      user: process.env.PGUSER,
      password: process.env.PGPASSWORD,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ssl: useSsl ? { rejectUnauthorized: true } : undefined,
    };
  }
  throw new Error(
    "Postgres not configured: set AMPLIFY_BACKEND_BRANCH_ARN/AMPLIFY_DATABASE_HOST, DATABASE_URL, AMPLIFY_DATABASE_URL, or PGHOST.",
  );
}

async function createPool(): Promise<Pool> {
  const nextPool = isAmplifyRelayConfigured()
    ? await (async () => {
        const { createDatabaseConnector } = await import("@aws-amplifygen3/db-js");
        const db = createDatabaseConnector();
        const pgConfig = await db.pgConfig();
        return new Pool({
          ...pgConfig,
          max: 5,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 10_000,
        });
      })()
    : new Pool(buildDirectPoolConfig());
  const mode = isAmplifyRelayConfigured() ? "amplify_relay" : "direct_pg";
  logInfo("db.pool.created", { component: "db", mode });
  nextPool.on("error", (err) => {
    logError("db.idle_client_error", err, { component: "db" });
  });
  return nextPool;
}

function drainPoolGracefully(oldPool: Pool): void {
  const startedAt = Date.now();
  const maxDrainMs = 60_000;
  const check = () => {
    const busy = Math.max(0, oldPool.totalCount - oldPool.idleCount);
    if (busy === 0 || Date.now() - startedAt >= maxDrainMs) {
      oldPool.end().catch(() => {});
      return;
    }
    const timer = setTimeout(check, 2_000);
    timer.unref?.();
  };
  const timer = setTimeout(check, 2_000);
  timer.unref?.();
}

export async function getPoolAsync(): Promise<Pool> {
  const existing = globalThis.__shimshimmaPgPool;
  const createdAt = globalThis.__shimshimmaPgPoolCreatedAt ?? 0;
  const expired = isAmplifyRelayConfigured() && Date.now() - createdAt >= POOL_MAX_AGE_MS;

  if (existing && !expired) {
    return existing;
  }

  if (globalThis.__shimshimmaPgPoolPromise) {
    return globalThis.__shimshimmaPgPoolPromise;
  }

  const promise = createPool()
    .then((nextPool) => {
      const oldPool = globalThis.__shimshimmaPgPool;
      globalThis.__shimshimmaPgPool = nextPool;
      globalThis.__shimshimmaPgPoolCreatedAt = Date.now();
      globalThis.__shimshimmaPgPoolPromise = undefined;
      if (oldPool && oldPool !== nextPool) {
        logInfo("db.pool.rotated", { component: "db" });
        drainPoolGracefully(oldPool);
      }
      return nextPool;
    })
    .catch((err) => {
      globalThis.__shimshimmaPgPoolPromise = undefined;
      throw err;
    });

  globalThis.__shimshimmaPgPoolPromise = promise;
  return promise;
}

export const pool: Pool = new Proxy({} as Pool, {
  has(_target, prop) {
    if (
      prop === "query" ||
      prop === "connect" ||
      prop === "end" ||
      prop === "on" ||
      prop === "once" ||
      prop === "off" ||
      prop === "addListener" ||
      prop === "removeListener"
    ) {
      return true;
    }
    const instance = globalThis.__shimshimmaPgPool;
    return instance ? Reflect.has(instance, prop) : false;
  },
  get(_target, prop, receiver) {
    if (prop === "query") {
      return async (...args: unknown[]) => {
        const startedAt = Date.now();
        const verb = extractSqlVerb(args[0]);
        const backend = isUsingMemoryStore() ? "memory" : "postgres";
        try {
          let result: unknown;
          if (backend === "memory") {
            const first = args[0];
            if (typeof first === "string") {
              result = await executeMemoryQuery(first, Array.isArray(args[1]) ? args[1] : []);
            } else if (first && typeof first === "object" && "text" in first) {
              const cfg = first as { text: string; values?: unknown[] };
              result = await executeMemoryQuery(cfg.text, cfg.values ?? []);
            } else {
              result = await executeMemoryQuery("");
            }
          } else {
            result = await withColdWakeRetry(async () => {
              const instance = await getPoolAsync();
              return await (instance.query as (...a: unknown[]) => Promise<unknown>)(...args);
            });
          }
          const duration_ms = Math.max(0, Date.now() - startedAt);
          if (duration_ms >= SLOW_QUERY_WARN_MS) {
            logWarn("db.query.slow", { component: "db", backend, verb, duration_ms });
          } else {
            logTrace("db.query", { component: "db", backend, verb, duration_ms });
          }
          return result;
        } catch (err) {
          logError("db.query.error", err, {
            component: "db",
            backend,
            verb,
            duration_ms: Math.max(0, Date.now() - startedAt),
          });
          throw err;
        }
      };
    }
    if (prop === "connect") {
      return async (...args: unknown[]) => {
        if (isUsingMemoryStore()) {
          return createMemoryPoolClient();
        }
        return withColdWakeRetry(async () => {
          const instance = await getPoolAsync();
          return await (instance.connect as (...a: unknown[]) => Promise<unknown>)(...args);
        });
      };
    }
    if (prop === "end") {
      return async () => {
        const instance = globalThis.__shimshimmaPgPool;
        globalThis.__shimshimmaPgPool = undefined;
        globalThis.__shimshimmaPgPoolCreatedAt = undefined;
        if (instance) {
          await instance.end();
        }
      };
    }
    if (prop === "on" || prop === "once" || prop === "off" || prop === "addListener" || prop === "removeListener") {
      return (...args: unknown[]) => {
        const instance = globalThis.__shimshimmaPgPool;
        if (instance) {
          return (instance[prop] as (...a: unknown[]) => unknown)(...args);
        }
        return receiver;
      };
    }
    const instance = globalThis.__shimshimmaPgPool;
    if (!instance) {
      return undefined;
    }
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (isUsingMemoryStore()) {
    const client = createMemoryPoolClient();
    return fn(client);
  }
  const client = await (await getPoolAsync()).connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
