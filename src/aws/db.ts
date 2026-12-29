// lib/db.ts
// Lazy async Postgres pool supporting:
//   1. AWS Amplify Gen 3 managed Postgres relay via @aws-amplifygen3/db-js
//      (short-lived AWS Sign-In tokens, auto-refreshed before 1h expiry).
//   2. Direct DATABASE_URL / AMPLIFY_DATABASE_URL / PGHOST for local dev/CI.
// Eagerly constructing Pool at module-import time crashes `next build`.
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { createAiStudioPoolClient, executeAiStudioQuery } from "@/aistudio/store";
import {
  hasPostgresEnvConfig,
  isAiStudioMode,
  isAmplifyRelayConfigured,
} from "@/core/app-config";
import { logError } from "@/core/logger";

const POOL_MAX_AGE_MS = 40 * 60 * 1000;

declare global {
  var __shimshimmaPgPool: Pool | undefined;
  var __shimshimmaPgPoolCreatedAt: number | undefined;
  var __shimshimmaPgPoolPromise: Promise<Pool> | undefined;
}

export function isPostgresConfigured(): boolean {
  return hasPostgresEnvConfig();
}

export function isUsingAiStudioStore(): boolean {
  return isAiStudioMode() && !isPostgresConfigured();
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
  nextPool.on("error", (err) => {
    logError("db.idle_client_error", err);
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
        if (isUsingAiStudioStore()) {
          const first = args[0];
          if (typeof first === "string") {
            return executeAiStudioQuery(first, Array.isArray(args[1]) ? args[1] : []);
          }
          if (first && typeof first === "object" && "text" in first) {
            const cfg = first as { text: string; values?: unknown[] };
            return executeAiStudioQuery(cfg.text, cfg.values ?? []);
          }
          return executeAiStudioQuery("");
        }
        const instance = await getPoolAsync();
        return (instance.query as (...a: unknown[]) => unknown)(...args);
      };
    }
    if (prop === "connect") {
      return async (...args: unknown[]) => {
        if (isUsingAiStudioStore()) {
          return createAiStudioPoolClient();
        }
        const instance = await getPoolAsync();
        return (instance.connect as (...a: unknown[]) => unknown)(...args);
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
  if (isUsingAiStudioStore()) {
    const client = createAiStudioPoolClient();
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
