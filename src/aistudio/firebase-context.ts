"use client";

import { createContext, useContext } from "react";
import type { User } from "firebase/auth";
import type { FirestoreWorkspaceCounts } from "@/aistudio/firestore-sync";
import type { LibraryAsset } from "@/core/library";
import type { ClientSummary, RunRecord } from "@/core/runs-summary";
import type { ShimPermissionRule } from "@/mcp/policy";
import type { InstalledShim } from "@/runtime/store";

export interface FirebaseContextValue {
  enabled: boolean;
  configured: boolean;
  projectId: string | null;
  databaseId: string | null;
  user: User | null;
  authReady: boolean;
  connectionStatus: "checking" | "connected" | "offline" | "unconfigured";
  syncState: "idle" | "syncing" | "synced" | "error";
  syncMessage: string | null;
  lastSyncedAt: string | null;
  counts: FirestoreWorkspaceCounts | null;
  signInWithGoogle: () => Promise<void>;
  signOutGoogle: () => Promise<void>;
  syncSnapshot: (args: {
    theme: "light" | "dark";
    shims: InstalledShim[];
    runs: RunRecord[];
    permissions: ShimPermissionRule[];
    clients: ClientSummary[];
    assets: LibraryAsset[];
  }) => Promise<void>;
  restoreSnapshot: () => Promise<{ ok: boolean; message: string }>;
  persistTheme: (theme: "light" | "dark") => Promise<void>;
}

export const DEFAULT_FIREBASE_CONTEXT: FirebaseContextValue = {
  enabled: false,
  configured: false,
  projectId: null,
  databaseId: null,
  user: null,
  authReady: true,
  connectionStatus: "unconfigured",
  syncState: "idle",
  syncMessage: null,
  lastSyncedAt: null,
  counts: null,
  signInWithGoogle: async () => undefined,
  signOutGoogle: async () => undefined,
  syncSnapshot: async () => undefined,
  restoreSnapshot: async () => ({ ok: false, message: "Firestore is not configured." }),
  persistTheme: async () => undefined,
};

export const FirebaseContext = createContext<FirebaseContextValue>(DEFAULT_FIREBASE_CONTEXT);

export function useFirebaseWorkspace(): FirebaseContextValue {
  return useContext(FirebaseContext);
}
