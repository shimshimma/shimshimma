# Security Architecture

Covers `src/app/`, `src/aws/`, `src/core/`, `src/mcp/`, `src/runtime/`, `migrations/`, and `shims/`.

## Controls

* **Write-Only Encrypted Secrets (`public.app_secrets`):** AES-256-GCM encryption with random 12-byte IV, 16-byte authentication tag, and `${tenantId}:${secretName}` AAD binding. Plaintext values are never returned to browsers, MCP responses, or logs. Platform-internal secrets cannot be overwritten from the UI.
* **JavaScript Sandbox (`amplify_js`):** Runs inside `node:vm` with blocked `process`, `fs`, `child_process`, `eval`, and `wasm`, strict outbound host allowlisting, and automatic literal secret scrubbing in logs.
* **Python Virtualenv Isolation (`python_venv`):** Runs each shim in a dedicated content-hashed virtualenv with a minimal subprocess environment (no host DB/OAuth/AWS secrets leaked), strict package-specifier allowlist validation, execution timeouts, and stdout/stderr secret scrubbing.
* **Localhost IoC Mailbox Proxy:** Binds exclusively to `127.0.0.1` on an ephemeral port, authenticates requests with a per-run cryptographically random bearer token, caps body size at 2 MiB, and destroys sockets cleanly on shutdown.
* **SSRF & Network Guard (`src/core/net-guard.ts`):** Blocks private/link-local/metadata IP ranges and enforces host pinning on outbound fetches.
* **Database RLS:** All `public.*` tables enable PostgreSQL Row-Level Security.
