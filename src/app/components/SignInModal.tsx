"use client";

import { useRef } from "react";
import { useRouter } from "next/navigation";
import OperatorAuthForm from "./OperatorAuthForm";
import { useFocusTrap } from "./useFocusTrap";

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
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const usernameRef = useRef<HTMLInputElement | null>(null);

  useFocusTrap(
    backdropRef,
    onClose,
    canSignInWithPassword ? { initialFocusRef: usernameRef } : undefined,
  );

  return (
    <div
      ref={backdropRef}
      className="cs-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="signin-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <OperatorAuthForm
        eyebrow="ShimShimma Admin"
        canSignInWithCognito={canSignInWithCognito}
        canSignInWithPassword={canSignInWithPassword}
        initialMode={initialMode}
        initialError={initialError}
        idPrefix="signin"
        usernameInputRef={usernameRef}
        headingId="signin-title"
        signInHeading="Sign in to manage"
        signInLead="Unlock tool runners, approvals, connector links, and file downloads."
        changePasswordLead="Replace your temporary password before connecting assistants or editing workspace tools."
        onSuccess={() => {
          router.refresh();
          onClose();
        }}
        onCancel={onClose}
      />
    </div>
  );
}
