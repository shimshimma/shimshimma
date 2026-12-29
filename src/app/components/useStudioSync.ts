"use client";

import { useEffect } from "react";

const CHANNEL_NAME = "shimshimma-studio-sync";

export function notifyStudioRefresh(): void {
  if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
  try {
    const ch = new BroadcastChannel(CHANNEL_NAME);
    ch.postMessage({ type: "refresh", ts: Date.now() });
    ch.close();
  } catch {
    // ignore BroadcastChannel failures
  }
}

export function useStudioSync(onRefresh: () => void): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return;
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel(CHANNEL_NAME);
      ch.onmessage = () => {
        onRefresh();
      };
    } catch {
      return;
    }
    return () => {
      ch?.close();
    };
  }, [onRefresh]);
}
