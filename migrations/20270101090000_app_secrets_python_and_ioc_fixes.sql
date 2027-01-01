-- Migration: 20270101090000_app_secrets_python_and_ioc_fixes.sql
-- 1. Admin-managed write-only encrypted secrets table (AES-256-GCM at rest).
-- 2. Expand public.ioc_deltas event_type to include 'validation_fail'.
-- 3. Support python_venv runtime metadata.

CREATE TABLE IF NOT EXISTS public.app_secrets (
  tenant_id TEXT NOT NULL DEFAULT 'default',
  secret_name TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL DEFAULT 'operator',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, secret_name)
);

CREATE INDEX IF NOT EXISTS idx_app_secrets_tenant_updated
  ON public.app_secrets (tenant_id, updated_at DESC);

ALTER TABLE public.app_secrets ENABLE ROW LEVEL SECURITY;

-- Expand public.ioc_deltas event_type check constraint to allow 'validation_fail'
DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  SELECT conname INTO constraint_name
  FROM pg_constraint
  WHERE conrelid = 'public.ioc_deltas'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%event_type%';
  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.ioc_deltas DROP CONSTRAINT %I', constraint_name);
  END IF;
  ALTER TABLE public.ioc_deltas
    ADD CONSTRAINT ioc_deltas_event_type_check
    CHECK (event_type IN ('run_started', 'ticket_issued', 'ai_submit', 'validation_fail', 'complete', 'failed'));
END $$;
