import Link from "next/link";

export const metadata = {
  title: "Privacy · ShimShimma",
  description:
    "How ShimShimma handles MCP connections, optional OAuth 2.1 / Cognito, Cloud Firestore sync, S3 storage, and optional YouTube access.",
};

export default function PrivacyPage() {
  const contactEmail = process.env.PRIVACY_CONTACT_EMAIL?.trim() || "";
  return (
    <main className="cs-prose-page">
      <p className="cs-mb-md">
        <Link href="/" className="cs-feed-link">
          ← Back to ShimShimma
        </Link>
      </p>

      <h1 className="cs-display">Privacy</h1>
      <p className="cs-meta cs-mb-md">Last updated December 27, 2026</p>

      <section className="cs-composer cs-stack-lg">
        <div>
          <h2 className="cs-h2 cs-prose-heading">1. Purpose</h2>
          <p className="cs-prose-copy">
            ShimShimma is a private workspace operated solely for its owner and invited collaborators. It connects
            chat clients via Remote MCP (<code>/api/mcp</code>), supports optional OAuth 2.1 / Amazon Cognito
            authentication, runs in either AWS Amplify mode (Managed Postgres &amp; Amazon S3) or AI Studio mode
            (optional Cloud Firestore sync via Google Sign-In), and optionally connects YouTube when enabled by the
            owner.
          </p>
        </div>

        <div>
          <h2 className="cs-h2 cs-prose-heading">2. Data Accessed</h2>
          <p className="cs-prose-copy">
            When authorized by the account owner, ShimShimma stores task metadata and artifacts in Managed Postgres
            and Amazon S3 (Amplify mode) or user-scoped Cloud Firestore collections (AI Studio mode when signed in
            with Google), and manages YouTube uploads strictly within granted YouTube scopes (
            <code>youtube</code>, <code>youtube.readonly</code>, and <code>youtube.upload</code>).
          </p>
        </div>

        <div>
          <h2 className="cs-h2 cs-prose-heading">3. Security &amp; Credentials</h2>
          <p className="cs-prose-copy">
            Server-side credentials are stored encrypted via environment secrets and used only over HTTPS to run your
            tasks. In AI Studio mode, Cloud Firestore data is isolated per verified signed-in user under strict
            default-deny security rules. No private server secrets are ever exposed to browser code or third parties.
          </p>
        </div>

        <div>
          <h2 className="cs-h2 cs-prose-heading">4. Sharing &amp; Control</h2>
          <p className="cs-prose-copy">
            ShimShimma never sells, rents, or shares user data with advertisers or third parties. You can revoke
            access at any time in Amazon Cognito, Firebase Authentication, or your Google Account permissions.
          </p>
        </div>

        <div>
          <h2 className="cs-h2 cs-prose-heading">5. Contact</h2>
          <p className="cs-prose-copy">
            {contactEmail ? (
              <>
                Questions can be sent to <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
              </>
            ) : (
              "Please contact your workspace administrator."
            )}
          </p>
        </div>
      </section>
    </main>
  );
}
