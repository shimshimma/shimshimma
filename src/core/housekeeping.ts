// lib/housekeeping.ts
// Lightweight, Drive-free background housekeeping for ShimShimma:
// re-checks expired 3-hour shim tier quarantines and expires stale delegations.
import { expireStaleDelegations } from "@/core/delegation";
import { recheckExpiredQuarantinedShims } from "@/runtime/quarantine";

interface HousekeepingState {
  lastRunMs: number;
  running: Promise<void> | null;
}

const g = globalThis as typeof globalThis & { __shimshimmaHousekeeping?: HousekeepingState };

function getState(): HousekeepingState {
  if (!g.__shimshimmaHousekeeping) {
    g.__shimshimmaHousekeeping = { lastRunMs: 0, running: null };
  }
  return g.__shimshimmaHousekeeping;
}

export async function maybeRunHousekeeping(minIntervalSec = 60): Promise<void> {
  const st = getState();
  if (st.running) return st.running;

  const minMs = Math.max(5, minIntervalSec) * 1000;
  const now = Date.now();
  if (now - st.lastRunMs < minMs) return;

  st.lastRunMs = now;
  const task = Promise.allSettled([
    recheckExpiredQuarantinedShims("default", 10),
    expireStaleDelegations("default"),
  ])
    .then(() => undefined)
    .finally(() => {
      st.running = null;
    });

  st.running = task;
  return task;
}
