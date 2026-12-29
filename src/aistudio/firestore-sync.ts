"use client";

import type { User } from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from "firebase/firestore";
import type { LibraryAsset } from "@/core/library";
import type { ShimPermissionRule } from "@/mcp/policy";
import type { ClientSummary, RunRecord } from "@/core/runs-summary";
import type { InstalledShim } from "@/runtime/store";
import { getFirebaseClient, handleFirestoreError, OperationType } from "@/aistudio/firebase-client";

export interface FirestoreWorkspaceCounts {
  shims: number;
  runs: number;
  permissions: number;
  clients: number;
  assets: number;
}

const VALID_ID_RE = /[^a-zA-Z0-9_-]/g;
const VALID_SLUG_RE = /[^a-z0-9-]/g;
const VALID_ASSET_CATEGORIES = new Set(["video", "audio", "document", "image", "note", "file"]);

export interface FirestoreWorkspaceSnapshot {
  theme?: "light" | "dark";
  clients: Array<{
    clientId: string;
    displayName: string;
    role: "consumer" | "provider" | "both";
    tier: "free" | "paid";
  }>;
  permissions: Array<{
    shimName: string;
    accessClass: "open" | "protected" | "disabled";
    minRole: string;
    paidMinRole: string;
    allowAnonymous: boolean;
  }>;
  shims: Array<{
    shimVersionId: string;
    shimName: string;
    version: string;
    status: "published" | "unpublished" | "revoked";
    runtime: "amplify_js" | "aws_bridge" | "client_shim";
    description?: string;
    sourceCode?: string;
  }>;
  runs: Array<{
    jobId: string;
    shimVersionId: string;
    taskName: string;
    clientId: string;
    targetClientId?: string;
    state: string;
    summary?: string;
  }>;
}

function toValidDocId(raw: string, fallback: string): string {
  const cleaned = raw.replace(VALID_ID_RE, "_").slice(0, 128);
  return cleaned.length > 0 ? cleaned : fallback;
}

function toValidSlug(raw: string): string {
  const cleaned = raw.toLowerCase().replace(VALID_SLUG_RE, "-").replace(/^-+/, "").slice(0, 80);
  return cleaned.length > 0 ? cleaned : "custom-shim";
}

function clampString(raw: string | null | undefined, max: number, fallback = ""): string {
  const s = (raw ?? "").trim();
  if (!s) return fallback;
  return s.slice(0, max);
}

export async function ensureUserProfile(
  user: User,
  theme: "light" | "dark",
): Promise<"light" | "dark"> {
  const { db } = getFirebaseClient();
  const profilePath = `users/${user.uid}`;
  const ref = doc(db, "users", user.uid);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        displayName: clampString(user.displayName || user.email?.split("@")[0], 120, "Operator"),
        ...(user.email ? { email: clampString(user.email, 254) } : {}),
        theme,
        defaultClientId: "claude",
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return theme;
    }
    const existingTheme = snap.data()?.theme;
    if (existingTheme === "light" || existingTheme === "dark") {
      return existingTheme;
    }
    await updateDoc(ref, {
      theme,
      updatedAt: serverTimestamp(),
    });
    return theme;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, profilePath);
  }
}

export async function updateUserThemeInFirestore(
  userId: string,
  theme: "light" | "dark",
): Promise<void> {
  const { db } = getFirebaseClient();
  const profilePath = `users/${userId}`;
  try {
    await updateDoc(doc(db, "users", userId), {
      theme,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, profilePath);
  }
}

export async function loadFirestoreWorkspaceCounts(
  userId: string,
): Promise<FirestoreWorkspaceCounts> {
  const { db } = getFirebaseClient();
  const countCollection = async (name: string): Promise<number> => {
    const path = `users/${userId}/${name}`;
    try {
      const q = query(
        collection(db, "users", userId, name),
        where("ownerId", "==", userId),
        limit(100),
      );
      const snap = await getDocs(q);
      return snap.size;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };

  const [shims, runs, permissions, clients, assets] = await Promise.all([
    countCollection("shims"),
    countCollection("runs"),
    countCollection("permissions"),
    countCollection("clients"),
    countCollection("assets"),
  ]);

  return { shims, runs, permissions, clients, assets };
}

export async function loadWorkspaceSnapshotFromFirestore(
  userId: string,
): Promise<FirestoreWorkspaceSnapshot> {
  const { db } = getFirebaseClient();

  const readCollection = async (name: string) => {
    const path = `users/${userId}/${name}`;
    try {
      const q = query(
        collection(db, "users", userId, name),
        where("ownerId", "==", userId),
        limit(100),
      );
      const snap = await getDocs(q);
      return snap.docs.map((d) => d.data() as Record<string, unknown>);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };

  let savedTheme: "light" | "dark" | undefined;
  try {
    const profileSnap = await getDoc(doc(db, "users", userId));
    const t = profileSnap.data()?.theme;
    if (t === "light" || t === "dark") savedTheme = t;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `users/${userId}`);
  }

  const [clientDocs, permDocs, shimDocs, runDocs] = await Promise.all([
    readCollection("clients"),
    readCollection("permissions"),
    readCollection("shims"),
    readCollection("runs"),
  ]);

  const clients: FirestoreWorkspaceSnapshot["clients"] = clientDocs
    .filter((d) => typeof d.clientId === "string" && d.clientId.trim().length > 0)
    .slice(0, 50)
    .map((d) => ({
      clientId: String(d.clientId).trim().slice(0, 64),
      displayName: clampString(
        typeof d.displayName === "string" ? d.displayName : String(d.clientId),
        100,
        String(d.clientId),
      ),
      role: d.role === "consumer" || d.role === "provider" || d.role === "both" ? d.role : "both",
      tier: d.tier === "paid" ? "paid" : "free",
    }));

  const permissions: FirestoreWorkspaceSnapshot["permissions"] = permDocs
    .filter((d) => typeof d.shimName === "string" && d.shimName.trim().length > 0)
    .slice(0, 50)
    .map((d) => ({
      shimName: toValidSlug(String(d.shimName)),
      accessClass:
        d.accessClass === "open" || d.accessClass === "protected" || d.accessClass === "disabled"
          ? d.accessClass
          : "protected",
      minRole: typeof d.minRole === "string" ? d.minRole : "free",
      paidMinRole: typeof d.paidMinRole === "string" ? d.paidMinRole : "paid",
      allowAnonymous: Boolean(d.allowAnonymous),
    }));

  const shims: FirestoreWorkspaceSnapshot["shims"] = shimDocs
    .filter(
      (d) =>
        typeof d.shimVersionId === "string" &&
        d.shimVersionId.trim().length > 0 &&
        typeof d.shimName === "string" &&
        d.shimName.trim().length > 0,
    )
    .slice(0, 50)
    .map((d) => ({
      shimVersionId: String(d.shimVersionId).trim().slice(0, 128),
      shimName: toValidSlug(String(d.shimName)),
      version: clampString(typeof d.version === "string" ? d.version : "1.0.0", 32, "1.0.0"),
      status:
        d.status === "unpublished" || d.status === "revoked" ? d.status : "published",
      runtime:
        d.runtime === "aws_bridge" || d.runtime === "client_shim" ? d.runtime : "amplify_js",
      ...(typeof d.description === "string" && d.description.trim()
        ? { description: d.description.trim().slice(0, 500) }
        : {}),
      ...(typeof d.sourceCode === "string" && d.sourceCode.length > 0
        ? { sourceCode: d.sourceCode.slice(0, 100_000) }
        : {}),
    }));

  const runs: FirestoreWorkspaceSnapshot["runs"] = runDocs
    .filter(
      (d) =>
        typeof d.jobId === "string" &&
        d.jobId.trim().length > 0 &&
        typeof d.shimVersionId === "string" &&
        d.shimVersionId.trim().length > 0,
    )
    .slice(0, 50)
    .map((d) => ({
      jobId: String(d.jobId).trim().slice(0, 128),
      shimVersionId: String(d.shimVersionId).trim().slice(0, 128),
      taskName: clampString(typeof d.taskName === "string" ? d.taskName : "run", 80, "run"),
      clientId: clampString(typeof d.clientId === "string" ? d.clientId : "mcp", 64, "mcp"),
      ...(typeof d.targetClientId === "string" && d.targetClientId.trim()
        ? { targetClientId: d.targetClientId.trim().slice(0, 64) }
        : {}),
      state: typeof d.state === "string" ? d.state : "succeeded",
      ...(typeof d.summary === "string" && d.summary.trim()
        ? { summary: d.summary.trim().slice(0, 1000) }
        : {}),
    }));

  return {
    theme: savedTheme,
    clients,
    permissions,
    shims,
    runs,
  };
}

export async function syncWorkspaceSnapshotToFirestore(args: {
  user: User;
  theme: "light" | "dark";
  shims: InstalledShim[];
  runs: RunRecord[];
  permissions: ShimPermissionRule[];
  clients: ClientSummary[];
  assets: LibraryAsset[];
}): Promise<FirestoreWorkspaceCounts> {
  const { user, theme, shims, runs, permissions, clients, assets } = args;
  const { db } = getFirebaseClient();
  const uid = user.uid;

  // Parent user document must exist before subcollection rules evaluate parentUserExists(userId)
  await ensureUserProfile(user, theme);

  // 1. Sync chat companions (bounded)
  for (const c of clients.slice(0, 20)) {
    const docId = toValidDocId(c.client_id, "client");
    const path = `users/${uid}/clients/${docId}`;
    const ref = doc(db, "users", uid, "clients", docId);
    try {
      const snap = await getDoc(ref);
      const role = c.role === "consumer" || c.role === "provider" || c.role === "both" ? c.role : "both";
      const tier = c.tier === "paid" ? "paid" : "free";
      if (!snap.exists()) {
        await setDoc(ref, {
          ownerId: uid,
          clientId: docId.slice(0, 64),
          displayName: clampString(c.display_name, 100, docId),
          role,
          tier,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          displayName: clampString(c.display_name, 100, docId),
          role,
          tier,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  // 2. Sync shim permissions (bounded)
  for (const p of permissions.slice(0, 30)) {
    const slug = toValidSlug(p.shim_name);
    const docId = toValidDocId(slug, "perm");
    const path = `users/${uid}/permissions/${docId}`;
    const ref = doc(db, "users", uid, "permissions", docId);
    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ownerId: uid,
          shimName: slug,
          accessClass: p.access_class,
          minRole: p.min_role,
          paidMinRole: p.paid_min_role,
          allowAnonymous: Boolean(p.allow_anonymous),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          accessClass: p.access_class,
          minRole: p.min_role,
          paidMinRole: p.paid_min_role,
          allowAnonymous: Boolean(p.allow_anonymous),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  // 3. Sync custom / customized shims (bounded)
  const customShims = shims.filter((s) => s.origin === "custom" || s.is_customized).slice(0, 20);
  for (const s of customShims) {
    const docId = toValidDocId(s.shim_version_id, "shim");
    const path = `users/${uid}/shims/${docId}`;
    const ref = doc(db, "users", uid, "shims", docId);
    const status =
      s.status === "unpublished" || s.status === "revoked" ? s.status : "published";
    const runtime =
      s.runtime === "aws_bridge" || s.runtime === "client_shim" ? s.runtime : "amplify_js";
    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ownerId: uid,
          shimVersionId: clampString(s.shim_version_id, 128, docId),
          shimName: toValidSlug(s.shim_name),
          version: clampString(s.version, 32, "1.0.0"),
          status,
          runtime,
          ...(s.description ? { description: clampString(s.description, 500) } : {}),
          ...(s.source_code ? { sourceCode: s.source_code.slice(0, 100_000) } : {}),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          version: clampString(s.version, 32, "1.0.0"),
          status,
          ...(s.description ? { description: clampString(s.description, 500) } : {}),
          ...(s.source_code ? { sourceCode: s.source_code.slice(0, 100_000) } : {}),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  // 4. Sync recent runs (bounded)
  for (const r of runs.slice(0, 25)) {
    const docId = toValidDocId(r.job_id, "job");
    const path = `users/${uid}/runs/${docId}`;
    const ref = doc(db, "users", uid, "runs", docId);
    const validStates = new Set([
      "queued",
      "leased",
      "running",
      "held",
      "delegated",
      "succeeded",
      "failed",
      "expired",
    ]);
    const state = validStates.has(r.state) ? r.state : "running";
    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ownerId: uid,
          jobId: docId,
          shimVersionId: clampString(r.shim_version_id, 128, "delegate@1.0.0"),
          taskName: clampString(r.task_name, 80, "run"),
          clientId: clampString(r.client_id, 64, "mcp"),
          ...(r.target_client_id ? { targetClientId: clampString(r.target_client_id, 64) } : {}),
          state,
          ...(r.summary ? { summary: clampString(r.summary, 1000) } : {}),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        const existingState = snap.data()?.state;
        if (existingState !== "succeeded" && existingState !== "expired") {
          await updateDoc(ref, {
            state,
            ...(r.summary ? { summary: clampString(r.summary, 1000) } : {}),
            updatedAt: serverTimestamp(),
          });
        }
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  // 5. Sync library asset metadata (bounded)
  for (const a of assets.slice(0, 25)) {
    const docId = toValidDocId(a.artifact_id, "asset");
    const path = `users/${uid}/assets/${docId}`;
    const ref = doc(db, "users", uid, "assets", docId);
    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        const safeCategory = VALID_ASSET_CATEGORIES.has(a.category) ? a.category : "file";
        await setDoc(ref, {
          ownerId: uid,
          artifactId: docId,
          title: clampString(a.title, 160, "Created file"),
          category: safeCategory,
          mimeType: clampString(a.mime_type, 128, "application/octet-stream"),
          byteSize: Math.max(0, Math.min(Math.round(a.byte_size || 0), 1_073_741_824)),
          sourceTool: clampString(a.source_tool, 80, "ShimShimma"),
          sourceTask: clampString(a.source_task, 80, "run"),
          ...(a.summary ? { summary: clampString(a.summary, 500) } : {}),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          title: clampString(a.title, 160, "Created file"),
          ...(a.summary ? { summary: clampString(a.summary, 500) } : {}),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, path);
    }
  }

  return loadFirestoreWorkspaceCounts(uid);
}
