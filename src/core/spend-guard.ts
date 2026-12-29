// lib/spend-guard.ts
// Atomic rolling 24h/30d budget guard. Always debit BEFORE calling paid APIs
// so a cap violation fails closed (402 BUDGET_EXCEEDED) with zero AWS spend.
// Serializes per-tenant debits via pg_advisory_xact_lock and marks refunded
// entries status = 'refunded' (never double-subtracting with negative rows).
import { ulid } from "ulid";
import type { PoolClient } from "pg";
import { pool, withTransaction } from "@/aws/db";

export class BudgetExceededError extends Error {
  readonly httpStatus = 402;
  constructor(message = "BUDGET_EXCEEDED") {
    super(message);
    this.name = "BudgetExceededError";
  }
}

export interface SpendSummary {
  daily_usd: number;
  monthly_usd: number;
  daily_cap_usd: number;
  monthly_cap_usd: number;
  entries_24h: number;
}

export async function debitBudget(args: {
  jobId: string;
  shimName: string;
  estimatedCostUsd: number;
  dailyCapUsd: number;
  monthlyCapUsd: number;
  tenantId?: string;
}): Promise<string> {
  const tenantId = args.tenantId ?? "default";
  return withTransaction(async (client: PoolClient) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`shimshimma:spend:${tenantId}`]);

    const { rows: r24 } = await client.query<{ sum: string }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS sum FROM spend_ledger
       WHERE tenant_id = $1 AND status IN ('pending', 'settled') AND created_at > now() - interval '24 hours'`,
      [tenantId],
    );
    const { rows: r30 } = await client.query<{ sum: string }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS sum FROM spend_ledger
       WHERE tenant_id = $1 AND status IN ('pending', 'settled') AND created_at > now() - interval '30 days'`,
      [tenantId],
    );
    if (parseFloat(r24[0]?.sum ?? "0") + args.estimatedCostUsd > args.dailyCapUsd) {
      throw new BudgetExceededError(`Daily cap $${args.dailyCapUsd} exceeded`);
    }
    if (parseFloat(r30[0]?.sum ?? "0") + args.estimatedCostUsd > args.monthlyCapUsd) {
      throw new BudgetExceededError(`Monthly cap $${args.monthlyCapUsd} exceeded`);
    }
    const entryId = `spend_${ulid()}`;
    await client.query(
      "INSERT INTO spend_ledger (entry_id, tenant_id, job_id, shim_name, amount_usd, status) VALUES ($1, $2, $3, $4, $5, 'pending')",
      [entryId, tenantId, args.jobId, args.shimName, args.estimatedCostUsd],
    );
    return entryId;
  });
}

export async function settleBudget(entryId: string, actualCostUsd: number): Promise<void> {
  await withTransaction(async (c) => {
    await c.query(
      "UPDATE spend_ledger SET status = 'settled', amount_usd = $2 WHERE entry_id = $1 AND status != 'refunded'",
      [entryId, actualCostUsd],
    );
  });
}

export async function refundBudget(entryId: string): Promise<void> {
  await withTransaction(async (c) => {
    await c.query(
      "UPDATE spend_ledger SET status = 'refunded' WHERE entry_id = $1 AND status != 'refunded'",
      [entryId],
    );
  });
}

export async function getSpendSummary(tenantId = "default"): Promise<SpendSummary> {
  const dailyCapUsd = Number(process.env.DAILY_SPEND_CAP_USD ?? "5");
  const monthlyCapUsd = Number(process.env.MONTHLY_SPEND_CAP_USD ?? "25");
  const [r24, r30] = await Promise.all([
    pool.query<{ sum: string; cnt: string }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS sum, COUNT(*)::text AS cnt
       FROM spend_ledger
       WHERE tenant_id = $1 AND status IN ('pending', 'settled') AND created_at > now() - interval '24 hours'`,
      [tenantId],
    ),
    pool.query<{ sum: string }>(
      `SELECT COALESCE(SUM(amount_usd), 0) AS sum
       FROM spend_ledger
       WHERE tenant_id = $1 AND status IN ('pending', 'settled') AND created_at > now() - interval '30 days'`,
      [tenantId],
    ),
  ]);
  return {
    daily_usd: Number(parseFloat(r24.rows[0]?.sum ?? "0").toFixed(4)),
    monthly_usd: Number(parseFloat(r30.rows[0]?.sum ?? "0").toFixed(4)),
    daily_cap_usd: Number.isFinite(dailyCapUsd) ? dailyCapUsd : 5,
    monthly_cap_usd: Number.isFinite(monthlyCapUsd) ? monthlyCapUsd : 25,
    entries_24h: Number(r24.rows[0]?.cnt ?? "0"),
  };
}
