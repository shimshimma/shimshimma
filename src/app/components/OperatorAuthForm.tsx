"use client";

import { useState, useTransition, type ReactNode, type RefObject } from "react";
import { changeOperatorPasswordAction, signInOperatorAction } from "@/app/actions";
import { BrandEmblem, ShimmyAvatar } from "./BrandMarks";

export default function OperatorAuthForm({
  eyebrow,
  canSignInWithCognito,
  canSignInWithPassword,
  cognitoLoginHref = "/api/auth/cognito/login",
  initialMode = "signin",
  initialError = null,
  initialNotice = null,
  idPrefix,
  usernameInputRef,
  signInHeading,
  signInLead,
  changePasswordLead,
  onSuccess,
  onCancel,
  footer,
  headingLevel = "h2",
  headingId,
}: {
  eyebrow: string;
  canSignInWithCognito: boolean;
  canSignInWithPassword: boolean;
  cognitoLoginHref?: string;
  initialMode?: "signin" | "change-password";
  initialError?: string | null;
  initialNotice?: string | null;
  idPrefix: string;
  usernameInputRef?: RefObject<HTMLInputElement | null>;
  signInHeading: string;
  signInLead: string;
  changePasswordLead: string;
  onSuccess: () => void;
  onCancel?: () => void;
  footer?: ReactNode;
  headingLevel?: "h1" | "h2";
  headingId?: string;
}) {
  const [mode, setMode] = useState<"signin" | "change-password">(
    canSignInWithPassword ? initialMode : "signin",
  );
  const [notice, setNotice] = useState<string | null>(initialNotice);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError);
  const [success, setSuccess] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSignInWithPassword) return;
    setError(null);
    setSuccess(null);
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
        setSuccess(res.message);
        onSuccess();
        return;
      }

      const res = await signInOperatorAction({ username, password });
      if (!res.ok) {
        if (res.requirePasswordChange) {
          setNotice(res.message);
          setMode("change-password");
          return;
        }
        setError(res.message);
        return;
      }
      setSuccess(res.message);
      onSuccess();
    });
  };

  const HeadingTag = headingLevel;
  const userId = `${idPrefix}-user`;
  const passId = `${idPrefix}-pass`;
  const newPassId = `${idPrefix}-new-pass`;
  const confirmPassId = `${idPrefix}-confirm-pass`;

  return (
    <form className="cs-modal cs-modal-narrow" onSubmit={handleSubmit}>
      <div className="cs-modal-brand">
        <BrandEmblem size={28} />
        <ShimmyAvatar size={36} decorative />
        <span className="cs-eyebrow">
          {mode === "change-password" ? "ShimShimma Security Update" : eyebrow}
        </span>
      </div>

      <HeadingTag id={headingId} className="cs-display cs-modal-title">
        {mode === "change-password" ? "Set a new password" : signInHeading}
      </HeadingTag>
      <p className="cs-lead cs-modal-lead">
        {mode === "change-password" ? changePasswordLead : signInLead}
      </p>

      {notice && canSignInWithPassword && (
        <div className="cs-notice cs-mb-md" role="status">
          <div className="cs-notice-title">Password update required</div>
          <div className="cs-meta">{notice}</div>
        </div>
      )}

      {canSignInWithCognito && mode === "signin" && (
        <div className="cs-stack-sm cs-mb-md">
          <a href={cognitoLoginHref} className="cs-btn cs-btn-primary cs-btn-block">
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
            <div className="cs-meta cs-mb-sm cs-text-center">or use workspace password</div>
          )}
          <div className="cs-stack-md cs-mb-md">
            <div>
              <label className="cs-label" htmlFor={userId}>
                Username
              </label>
              <input
                ref={usernameInputRef}
                id={userId}
                className="cs-input"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="Admin username"
                required
              />
            </div>
            <div>
              <label className="cs-label" htmlFor={passId}>
                {mode === "change-password" ? "Current or temporary password" : "Password"}
              </label>
              <input
                id={passId}
                className="cs-input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={
                  mode === "change-password" ? "Temporary password" : "Workspace password"
                }
                required
              />
            </div>

            {mode === "change-password" && (
              <>
                <div>
                  <label className="cs-label" htmlFor={newPassId}>
                    New password
                  </label>
                  <input
                    id={newPassId}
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
                  <label className="cs-label" htmlFor={confirmPassId}>
                    Confirm new password
                  </label>
                  <input
                    id={confirmPassId}
                    className="cs-input"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter new password"
                    required
                  />
                  <div className="cs-meta cs-mt-xs">
                    Use 12+ characters with uppercase, lowercase, a number, and a symbol.
                  </div>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {!canSignInWithCognito && !canSignInWithPassword && (
        <div className="cs-meta cs-mb-md">Sign-in is not configured on this workspace yet.</div>
      )}

      {error && (
        <div className="cs-feedback cs-feedback-err cs-mb-sm" role="alert">
          {error}
        </div>
      )}
      {success && (
        <div className="cs-feedback cs-feedback-ok cs-mb-sm" role="status">
          {success}
        </div>
      )}

      {(onCancel || canSignInWithPassword) && (
        <div className="cs-modal-actions">
          {canSignInWithPassword && (
            <button
              type="button"
              className="cs-link-btn cs-mr-auto"
              onClick={() => {
                setError(null);
                setNotice(null);
                setMode((cur) => (cur === "signin" ? "change-password" : "signin"));
              }}
              disabled={isPending}
            >
              {mode === "signin" ? "Change password" : "Back to sign in"}
            </button>
          )}
          {onCancel && (
            <button
              type="button"
              className="cs-btn cs-btn-quiet"
              onClick={onCancel}
              disabled={isPending}
            >
              Cancel
            </button>
          )}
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
      )}

      {footer}
    </form>
  );
}
