"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { changeOperatorPasswordAction, signInOperatorAction } from "@/app/actions";
import { useFocusTrap } from "./useFocusTrap";

export function BrandEmblem({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="cs-emblem"
    >
      {/* Stationary lower base wedge/shim tile */}
      <path
        d="M4.5 15.2L20.5 10.7V20.2H4.5V15.2Z"
        fill="var(--surface-soft)"
        stroke="var(--ink)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {/* Interlocking upper accent wedge/shim tile (slides +2px into alignment on wordmark hover) */}
      <path
        className="cs-emblem-accent"
        d="M2.5 3.8H18.5V8.3L2.5 12.8V3.8Z"
        fill="var(--accent)"
        stroke="var(--ink)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export default function SignInModal({
  onClose,
  canSignInWithCognito = true,
  canSignInWithPassword = false,
  initialMode = "signin",
  initialError = null,
}: {
  onClose: () => void;
  canSignInWithCognito?: boolean;
  canSignInWithPassword?: boolean;
  initialMode?: "signin" | "change-password";
  initialError?: string | null;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<"signin" | "change-password">(
    canSignInWithPassword ? initialMode : "signin",
  );
  const [forcedNotice, setForcedNotice] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError);
  const [isPending, startTransition] = useTransition();
  const modalRef = useRef<HTMLFormElement | null>(null);
  const usernameRef = useRef<HTMLInputElement | null>(null);

  useFocusTrap(modalRef, onClose, canSignInWithPassword ? { initialFocusRef: usernameRef } : undefined);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    startTransition(async () => {
      if (mode === "change-password") {
        const res = await changeOperatorPasswordAction({
          username,
          currentPassword: password,
          newPassword,
          confirmPassword,
        });
        if (!res.ok) {
          setError(res.message);
          return;
        }
        router.refresh();
        onClose();
        return;
      }

      const res = await signInOperatorAction({ username, password });
      if (!res.ok) {
        if (res.requirePasswordChange) {
          setForcedNotice(res.message);
          setMode("change-password");
          return;
        }
        setError(res.message);
        return;
      }
      router.refresh();
      onClose();
    });
  };

  return (
    <div
      className="cs-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="signin-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form ref={modalRef} className="cs-modal cs-modal-narrow" onSubmit={handleSubmit}>
        <div className="cs-modal-brand">
          <BrandEmblem size={24} />
          <span className="cs-eyebrow">
            {mode === "change-password" ? "ShimShimma Security Update" : "ShimShimma Admin"}
          </span>
        </div>

        <h2 id="signin-title" className="cs-display cs-modal-title">
          {mode === "change-password" ? "Set a new password" : "Sign in to manage"}
        </h2>
        <p className="cs-lead cs-modal-lead">
          {mode === "change-password"
            ? "Replace your temporary password before connecting assistants or editing workspace tools."
            : "Unlock tool runners, approvals, connector links, and file downloads."}
        </p>

        {forcedNotice && canSignInWithPassword && mode === "change-password" && (
          <div className="cs-notice cs-mb-md" role="status">
            <div className="cs-notice-title">Password update required</div>
            <div className="cs-meta">{forcedNotice}</div>
          </div>
        )}

        {canSignInWithCognito && mode === "signin" && (
          <div className="cs-stack-sm cs-mb-md">
            <a
              href="/api/auth/cognito/login"
              className="cs-btn cs-btn-primary"
              style={{ width: "100%", justifyContent: "center", textDecoration: "none" }}
            >
              Sign in with Amazon Cognito
            </a>
            <div className="cs-meta">
              Requires an admin account in the <code>shim-admin</code> group.
            </div>
          </div>
        )}

        {canSignInWithPassword && (
          <>
            {canSignInWithCognito && mode === "signin" && (
              <div className="cs-meta cs-mb-sm" style={{ textAlign: "center" }}>
                or use workspace password
              </div>
            )}
            <div className="cs-stack-md cs-mb-md">
              <div>
                <label className="cs-label" htmlFor="cs-signin-user">
                  Username
                </label>
                <input
                  ref={usernameRef}
                  id="cs-signin-user"
                  className="cs-input"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Admin username"
                  required
                />
              </div>
              <div>
                <label className="cs-label" htmlFor="cs-signin-pass">
                  {mode === "change-password" ? "Current or temporary password" : "Password"}
                </label>
                <input
                  id="cs-signin-pass"
                  className="cs-input"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === "change-password" ? "Temporary password" : "Workspace password"}
                  required
                />
              </div>

              {mode === "change-password" && (
                <>
                  <div>
                    <label className="cs-label" htmlFor="cs-signin-new-pass">
                      New password
                    </label>
                    <input
                      id="cs-signin-new-pass"
                      className="cs-input"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="At least 12 characters"
                      required
                    />
                  </div>
                  <div>
                    <label className="cs-label" htmlFor="cs-signin-confirm-pass">
                      Confirm new password
                    </label>
                    <input
                      id="cs-signin-confirm-pass"
                      className="cs-input"
                      type="password"
                      autoComplete="new-password"
                      minLength={12}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter new password"
                      required
                    />
                    <div className="cs-meta cs-mt-xxs">
                      Use 12+ characters with uppercase, lowercase, a number, and a symbol.
                    </div>
                  </div>
                </>
              )}
            </div>
          </>
        )}

        {!canSignInWithCognito && !canSignInWithPassword && (
          <div className="cs-meta cs-mb-md">
            Sign-in is not configured on this workspace yet.
          </div>
        )}

        {error && (
          <div className="cs-feedback cs-feedback-err cs-mb-sm" role="alert">
            {error}
          </div>
        )}

        <div className="cs-modal-actions">
          {canSignInWithPassword && (
            <button
              type="button"
              className="cs-link-btn cs-mr-auto"
              onClick={() => {
                setError(null);
                setForcedNotice(null);
                setMode((cur) => (cur === "signin" ? "change-password" : "signin"));
              }}
              disabled={isPending}
            >
              {mode === "signin" ? "Change password" : "Back to sign in"}
            </button>
          )}
          <button type="button" className="cs-btn cs-btn-quiet" onClick={onClose} disabled={isPending}>
            Cancel
          </button>
          {canSignInWithPassword && (
            <button
              type="submit"
              className="cs-btn cs-btn-primary"
              disabled={
                isPending ||
                !username.trim() ||
                !password ||
                (mode === "change-password" && (!newPassword || !confirmPassword))
              }
            >
              {isPending
                ? mode === "change-password"
                  ? "Updating…"
                  : "Signing in…"
                : mode === "change-password"
                  ? "Update password"
                  : "Sign in"}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
