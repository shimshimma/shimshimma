"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import { restoreFromFirestoreSnapshotAction } from "@/app/actions";
import {
  getFirebaseClient,
  isFirebaseClientConfigured,
  testFirestoreConnection,
} from "@/aistudio/firebase-client";
import {
  ensureUserProfile,
  loadFirestoreWorkspaceCounts,
  loadWorkspaceSnapshotFromFirestore,
  syncWorkspaceSnapshotToFirestore,
  updateUserThemeInFirestore,
  type FirestoreWorkspaceCounts,
} from "@/aistudio/firestore-sync";
import type { LibraryAsset } from "@/core/library";
import type { ShimPermissionRule } from "@/mcp/policy";
import type { ClientSummary, RunRecord } from "@/core/runs-summary";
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

const FirebaseContext = createContext<FirebaseContextValue>({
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
});

export function useFirebaseWorkspace(): FirebaseContextValue {
  return useContext(FirebaseContext);
}

export default function FirebaseProvider({
  enabled,
  theme,
  onThemeHydrated,
  children,
}: {
  enabled: boolean;
  theme: "light" | "dark";
  onThemeHydrated?: (savedTheme: "light" | "dark") => void;
  children: ReactNode;
}) {
  const configured = enabled && isFirebaseClientConfigured();
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(!configured);
  const [connectionStatus, setConnectionStatus] = useState<
    "checking" | "connected" | "offline" | "unconfigured"
  >(configured ? "checking" : "unconfigured");
  const [syncState, setSyncState] = useState<"idle" | "syncing" | "synced" | "error">("idle");
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [counts, setCounts] = useState<FirestoreWorkspaceCounts | null>(null);
  const [projectMeta, setProjectMeta] = useState<{ projectId: string | null; databaseId: string | null }>({
    projectId: null,
    databaseId: null,
  });

  const themeRef = useRef(theme);
  themeRef.current = theme;
  const onThemeHydratedRef = useRef(onThemeHydrated);
  onThemeHydratedRef.current = onThemeHydrated;

  useEffect(() => {
    if (!configured) {
      setAuthReady(true);
      setConnectionStatus("unconfigured");
      return;
    }
    const { auth, projectId, databaseId } = getFirebaseClient();
    setProjectMeta({ projectId, databaseId });

    let cancelled = false;
    void testFirestoreConnection().then((status) => {
      if (!cancelled) setConnectionStatus(status);
    });

    const unsub = onAuthStateChanged(auth, (nextUser) => {
      if (cancelled) return;
      setUser(nextUser);
      setAuthReady(true);
      if (nextUser) {
        void (async () => {
          try {
            const savedTheme = await ensureUserProfile(nextUser, themeRef.current);
            if (!cancelled && savedTheme !== themeRef.current) {
              onThemeHydratedRef.current?.(savedTheme);
            }
            const nextCounts = await loadFirestoreWorkspaceCounts(nextUser.uid);
            if (!cancelled) {
              setCounts(nextCounts);
              setSyncState("synced");
              setSyncMessage("Connected to Cloud Firestore");
            }
          } catch (err) {
            if (!cancelled) {
              setSyncState("error");
              setSyncMessage(err instanceof Error ? err.message : "Could not read Firestore.");
            }
          }
        })();
      } else {
        setCounts(null);
        setSyncState("idle");
        setSyncMessage(null);
      }
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [configured]);

  const signInWithGoogle = useCallback(async () => {
    if (!configured) return;
    setSyncMessage(null);
    try {
      const { auth, googleProvider } = getFirebaseClient();
      const cred = await signInWithPopup(auth, googleProvider);
      if (cred.user) {
        const savedTheme = await ensureUserProfile(cred.user, themeRef.current);
        if (savedTheme !== themeRef.current) {
          onThemeHydratedRef.current?.(savedTheme);
        }
        const nextCounts = await loadFirestoreWorkspaceCounts(cred.user.uid);
        setCounts(nextCounts);
        setSyncState("synced");
        setSyncMessage(`Signed in as ${cred.user.email ?? cred.user.displayName ?? "Google user"}`);
      }
    } catch (err) {
      setSyncState("error");
      setSyncMessage(err instanceof Error ? err.message : "Google sign-in failed.");
    }
  }, [configured]);

  const signOutGoogle = useCallback(async () => {
    if (!configured) return;
    try {
      const { auth } = getFirebaseClient();
      await signOut(auth);
      setCounts(null);
      setSyncState("idle");
      setSyncMessage("Signed out of Cloud Firestore sync.");
    } catch (err) {
      setSyncState("error");
      setSyncMessage(err instanceof Error ? err.message : "Sign-out failed.");
    }
  }, [configured]);

  const syncSnapshot = useCallback(
    async (args: {
      theme: "light" | "dark";
      shims: InstalledShim[];
      runs: RunRecord[];
      permissions: ShimPermissionRule[];
      clients: ClientSummary[];
      assets: LibraryAsset[];
    }) => {
      if (!configured || !user) return;
      setSyncState("syncing");
      setSyncMessage("Syncing workspace to Cloud Firestore…");
      try {
        const nextCounts = await syncWorkspaceSnapshotToFirestore({
          user,
          ...args,
        });
        setCounts(nextCounts);
        setLastSyncedAt(new Date().toISOString());
        setSyncState("synced");
        setSyncMessage("Synced to Cloud Firestore.");
      } catch (err) {
        setSyncState("error");
        setSyncMessage(err instanceof Error ? err.message : "Firestore sync failed.");
      }
    },
    [configured, user],
  );

  const restoreSnapshot = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    if (!configured || !user) {
      return { ok: false, message: "Sign in with Google to restore from Cloud Firestore." };
    }
    setSyncState("syncing");
    setSyncMessage("Restoring workspace from Cloud Firestore…");
    try {
      const snapshot = await loadWorkspaceSnapshotFromFirestore(user.uid);
      if (snapshot.theme && snapshot.theme !== themeRef.current) {
        onThemeHydratedRef.current?.(snapshot.theme);
      }
      const res = await restoreFromFirestoreSnapshotAction({
        clients: snapshot.clients,
        permissions: snapshot.permissions,
        shims: snapshot.shims,
        runs: snapshot.runs,
      });
      const nextCounts = await loadFirestoreWorkspaceCounts(user.uid);
      setCounts(nextCounts);
      setSyncState(res.ok ? "synced" : "error");
      setSyncMessage(res.message);
      return { ok: res.ok, message: res.message };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Firestore restore failed.";
      setSyncState("error");
      setSyncMessage(msg);
      return { ok: false, message: msg };
    }
  }, [configured, user]);

  const persistTheme = useCallback(
    async (nextTheme: "light" | "dark") => {
      if (!configured || !user) return;
      try {
        await updateUserThemeInFirestore(user.uid, nextTheme);
      } catch {
        // Non-blocking theme preference write
      }
    },
    [configured, user],
  );

  const value = useMemo<FirebaseContextValue>(
    () => ({
      enabled,
      configured,
      projectId: projectMeta.projectId,
      databaseId: projectMeta.databaseId,
      user,
      authReady,
      connectionStatus,
      syncState,
      syncMessage,
      lastSyncedAt,
      counts,
      signInWithGoogle,
      signOutGoogle,
      syncSnapshot,
      restoreSnapshot,
      persistTheme,
    }),
    [
      enabled,
      configured,
      projectMeta,
      user,
      authReady,
      connectionStatus,
      syncState,
      syncMessage,
      lastSyncedAt,
      counts,
      signInWithGoogle,
      signOutGoogle,
      syncSnapshot,
      restoreSnapshot,
      persistTheme,
    ],
  );

  return <FirebaseContext.Provider value={value}>{children}</FirebaseContext.Provider>;
}
