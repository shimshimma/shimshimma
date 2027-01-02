-- Migration: 20270102013000_allow_python_venv_jobs_runtime.sql
-- Allow 'python_venv' in public.jobs.runtime so Python shims (e.g. kinetic-craft)
-- can insert and execute durable jobs in Postgres.

DO $$
DECLARE
  constraint_name TEXT;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.jobs'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%runtime%'
  LOOP
    EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT %I', constraint_name);
  END LOOP;

  ALTER TABLE public.jobs
    ADD CONSTRAINT jobs_runtime_check
    CHECK (runtime IN ('aws_bridge', 'client_shim', 'amplify_js', 'python_venv'));
END $$;
