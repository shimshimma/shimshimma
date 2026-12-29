"use client";

import { Suspense, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { changeOperatorPasswordAction, signInOperatorAction } from "@/app/actions";
import { BrandEmblem } from "@/app/components/SignInModal";

function ConnectorLoginContent({
  canSignInWithCognito,
  canSignInWithPassword,
}: {
  canSignInWithCognito: boolean;
  canSignInWithPassword: boolean;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialForce =
    canSignInWithPassword &&
    (searchParams.get("force_password_change") === "1" ||
      searchParams.get("mode") === "change-password" ||
      searchParams.get("challenge") === "NEW_PASSWORD_REQUIRED");
  const nextUrl = searchParams.get("next") || "/";
  const safeNext = nextUrl.startsWith("/") && !nextUrl.startsWith("//") ? nextUrl : "/";

  const [mode, setMode] = useState<"signin" | "change-password">(
    initialForce ? "change-password" : "signin",
  );
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [notice, setNotice] = useState<string | null>(
    initialForce ? "Update your temporary password before connecting your assistant." : null,
  );
  const [error, setError] = useState<string | null>(null);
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
        router.push(safeNext);
        router.refresh();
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
      router.push(safeNext);
      router.refresh();
    });
  };

  const cognitoLoginHref = `/api/auth/cognito/login?next=${encodeURIComponent(safeNext)}`;

  return (
    <main className="cs-auth-page">
      <form className="cs-modal cs-modal-narrow" onSubmit={handleSubmit}>
        <div className="cs-modal-brand">
          <BrandEmblem size={24} />
          <span className="cs-eyebrow">ShimShimma Connector</span>
        </div>

        <h1 className="cs-display cs-modal-title">
          {mode === "change-password" ? "Set a new password" : "Connector sign in"}
        </h1>
        <p className="cs-lead cs-modal-lead">
          {mode === "change-password"
            ? "Choose a new permanent password to activate your assistant connector."
            : "Sign in to manage your workspace and authorize your assistant connector."}
        </p>

        {notice && canSignInWithPassword && (
          <div className="cs-notice cs-mb-md" role="status">
            <div className="cs-notice-title">Password update required</div>
            <div className="cs-meta">{notice}</div>
          </div>
        )}

        {canSignInWithCognito && mode === "signin" && (
          <div className="cs-stack-sm cs-mb-md">
            <a
              href={cognitoLoginHref}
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
                <label className="cs-label" htmlFor="conn-user">
                  Username
                </label>
                <input
                  id="conn-user"
                  className="cs-input"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Admin username"
                  required
                />
              </div>

              <div>
                <label className="cs-label" htmlFor="conn-pass">
                  {mode === "change-password" ? "Current or temporary password" : "Password"}
                </label>
                <input
                  id="conn-pass"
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
                    <label className="cs-label" htmlFor="conn-new-pass">
                      New password
                    </label>
                    <input
                      id="conn-new-pass"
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
                    <label className="cs-label" htmlFor="conn-confirm-pass">
                      Confirm new password
                    </label>
                    <input
                      id="conn-confirm-pass"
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
        {success && (
          <div className="cs-feedback cs-feedback-ok cs-mb-sm" role="status">
            {success}
          </div>
        )}

        {canSignInWithPassword && (
          <div className="cs-modal-actions">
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
          </div>
        )}

        <div className="cs-meta cs-mt-10">
          <Link href="/" className="cs-link-btn">
            Return to studio
          </Link>
        </div>
      </form>
    </main>
  );
}

export default function ConnectorLoginClient({
  canSignInWithCognito,
  canSignInWithPassword,
}: {
  canSignInWithCognito: boolean;
  canSignInWithPassword: boolean;
}) {
  return (
    <Suspense
      fallback={
        <main className="cs-auth-page">
          <div className="cs-modal cs-modal-narrow">
            <div className="cs-meta">Loading connector sign-in…</div>
          </div>
        </main>
      }
    >
      <ConnectorLoginContent
        canSignInWithCognito={canSignInWithCognito}
        canSignInWithPassword={canSignInWithPassword}
      />
    </Suspense>
  );
}
