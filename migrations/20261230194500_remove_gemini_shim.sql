-- migrations/20261230194500_remove_gemini_shim.sql
-- Retire Google Gemini API shim (gemini@1.0.0) and remove its permission row.
-- Deletes shim_versions rows when unreferenced by jobs; otherwise marks them 'revoked'
-- to preserve historical job records and foreign-key integrity.
ALTER TABLE public.shim_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shim_permissions ENABLE ROW LEVEL SECURITY;

DELETE FROM public.shim_permissions
WHERE tenant_id = 'default' AND shim_name = 'gemini';

DELETE FROM public.shim_versions sv
WHERE sv.tenant_id = 'default'
  AND (sv.shim_name = 'gemini' OR sv.shim_version_id = 'gemini@1.0.0')
  AND NOT EXISTS (
    SELECT 1 FROM public.jobs j WHERE j.shim_version_id = sv.shim_version_id
  );

UPDATE public.shim_versions
SET status = 'revoked',
    unpublished_at = COALESCE(unpublished_at, now())
WHERE tenant_id = 'default'
  AND (shim_name = 'gemini' OR shim_version_id = 'gemini@1.0.0');
