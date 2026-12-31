-- migrations/20261230235000_drop_oauth_default_client_id.sql
-- Drop obsolete default_client_id from public.oauth_settings and normalize Gemini OAuth client display names.
ALTER TABLE public.oauth_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_clients ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.oauth_settings
  DROP COLUMN IF EXISTS default_client_id;

UPDATE public.oauth_clients
SET client_name = 'Gemini',
    updated_at = now()
WHERE tenant_id = 'default'
  AND (
    lower(client_name) IN ('google', 'google gemini')
    OR EXISTS (
      SELECT 1
      FROM unnest(redirect_uris) AS u
      WHERE lower(u) LIKE 'https://%.googleusercontent.com/%'
         OR lower(u) LIKE 'https://%.google.com/%'
    )
  );
