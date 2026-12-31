"use server";

import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { isAiStudioMode } from "@/core/app-config";
import { logInfo, logWarn } from "@/core/logger";
import {
  checkLoginRateLimit,
  clearLoginFailures,
  recordLoginFailure,
} from "@/core/login-rate-limit";
import {
  SESSION_COOKIE_NAME,
  completeOperatorPasswordChange,
  createOperatorSessionToken,
  isOperatorPasswordAuthEnabled,
  isOperatorPasswordChangeRequired,
  verifyOperatorCredentials,
} from "@/core/operator-auth";
import type { ActionResult } from "./shared";

const SESSION_TTL_SEC = 60 * 60 * 24 * 7;

export interface SignInActionResult extends ActionResult {
  requirePasswordChange?: boolean;
}

async function setOperatorSessionCookie(token: string): Promise<void> {
  const aiStudio = isAiStudioMode();
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: aiStudio ? "none" : "lax",
    secure: aiStudio || process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_SEC,
  });
}

async function getClientIp(): Promise<string> {
  const headerStore = await headers();
  const forwarded = headerStore.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || headerStore.get("x-real-ip")?.trim() || "local";
}

export async function signInOperatorAction(input: {
  username: string;
  password: string;
}): Promise<SignInActionResult> {
  if (!isOperatorPasswordAuthEnabled()) {
    return {
      ok: false,
      message:
        "Password sign-in is disabled. Sign in with Amazon Cognito (or set OPERATOR_PASSWORD_AUTH_ENABLED=true).",
    };
  }
  const rawUsername = input.username?.trim() ?? "";
  const password = input.password ?? "";
  if (rawUsername.length > 256 || password.length > 256) {
    return {
      ok: false,
      message: "Invalid username or password.",
    };
  }
  const username = rawUsername || "admin";
  const clientIp = await getClientIp();
  const limitKey = `${clientIp}:${username.toLowerCase()}`;

  const gate = checkLoginRateLimit(limitKey);
  if (!gate.allowed) {
    const mins = Math.max(1, Math.ceil(gate.retryAfterSec / 60));
    return {
      ok: false,
      message: `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
    };
  }

  if (!verifyOperatorCredentials(username, password)) {
    const recorded = recordLoginFailure(limitKey);
    logWarn("admin.auth.signin_failed", { component: "admin.auth", username, locked: recorded.locked });
    if (recorded.locked) {
      return {
        ok: false,
        message: "Too many failed attempts. Sign-in is paused for 5 minutes.",
      };
    }
    return {
      ok: false,
      message: `Invalid username or password (${recorded.remainingAttempts} attempt${recorded.remainingAttempts === 1 ? "" : "s"} left).`,
    };
  }

  clearLoginFailures(limitKey);

  if (isOperatorPasswordChangeRequired()) {
    return {
      ok: false,
      requirePasswordChange: true,
      message: "Your temporary password must be updated before connecting.",
    };
  }

  const token = createOperatorSessionToken(username, SESSION_TTL_SEC);
  if (!token) {
    return {
      ok: false,
      message: "Could not create a sign-in session.",
    };
  }
  await setOperatorSessionCookie(token);
  logInfo("admin.auth.signin", { component: "admin.auth", username, method: "password" });
  revalidatePath("/");
  return {
    ok: true,
    message: `Signed in as ${username}.`,
  };
}

export async function changeOperatorPasswordAction(input: {
  username: string;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}): Promise<ActionResult> {
  if (!isOperatorPasswordAuthEnabled()) {
    return {
      ok: false,
      message:
        "Password sign-in is disabled. Sign in with Amazon Cognito (or set OPERATOR_PASSWORD_AUTH_ENABLED=true).",
    };
  }
  const username = input.username?.trim() || "admin";
  const currentPassword = input.currentPassword ?? "";
  const newPassword = input.newPassword ?? "";
  const confirmPassword = input.confirmPassword ?? "";

  if (newPassword !== confirmPassword) {
    return {
      ok: false,
      message: "New password and confirmation do not match.",
    };
  }

  const clientIp = await getClientIp();
  const limitKey = `${clientIp}:${username.toLowerCase()}`;
  const gate = checkLoginRateLimit(limitKey);
  if (!gate.allowed) {
    const mins = Math.max(1, Math.ceil(gate.retryAfterSec / 60));
    return {
      ok: false,
      message: `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? "" : "s"}.`,
    };
  }

  const changed = completeOperatorPasswordChange(username, currentPassword, newPassword);
  if (!changed.ok) {
    if (changed.reason.includes("incorrect")) {
      recordLoginFailure(limitKey);
    }
    return {
      ok: false,
      message: changed.reason,
    };
  }

  clearLoginFailures(limitKey);
  const token = createOperatorSessionToken(username, SESSION_TTL_SEC);
  if (!token) {
    return {
      ok: false,
      message: "Password updated, but could not start a session. Please sign in again.",
    };
  }
  await setOperatorSessionCookie(token);
  logInfo("admin.auth.signin", { component: "admin.auth", username, method: "password" });
  revalidatePath("/");
  return {
    ok: true,
    message: "Password updated and signed in.",
  };
}

export async function signOutOperatorAction(): Promise<ActionResult> {
  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE_NAME);
  revalidatePath("/");
  return {
    ok: true,
    message: "Signed out. Back to read-only view.",
  };
}
