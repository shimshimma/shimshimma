"use client";

import { Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import OperatorAuthForm from "@/app/components/OperatorAuthForm";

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
  const cognitoLoginHref = `/api/auth/cognito/login?next=${encodeURIComponent(safeNext)}`;

  return (
    <main className="cs-auth-page">
      <OperatorAuthForm
        eyebrow="ShimShimma Connector"
        headingLevel="h1"
        canSignInWithCognito={canSignInWithCognito}
        canSignInWithPassword={canSignInWithPassword}
        cognitoLoginHref={cognitoLoginHref}
        initialMode={initialForce ? "change-password" : "signin"}
        initialNotice={
          initialForce
            ? "Update your temporary password before connecting your assistant."
            : null
        }
        idPrefix="conn"
        signInHeading="Connector sign in"
        signInLead="Sign in to manage your workspace and authorize your assistant connector."
        changePasswordLead="Choose a new permanent password to activate your assistant connector."
        onSuccess={() => {
          router.push(safeNext);
          router.refresh();
        }}
        footer={
          <div className="cs-meta cs-mt-sm">
            <Link href="/" className="cs-link-btn">
              Return to studio
            </Link>
          </div>
        }
      />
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
