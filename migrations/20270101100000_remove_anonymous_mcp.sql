-- Migration: 20270101100000_remove_anonymous_mcp.sql
-- Permanently disable anonymous MCP access in DB state and ensure standard
-- Google/Gemini OAuth redirect origins are present for stable reconnects.

DELETE FROM public.oauth_principals
WHERE match_type = 'anonymous';

UPDATE public.shim_permissions
SET allow_anonymous = FALSE,
    updated_at = now()
WHERE allow_anonymous IS DISTINCT FROM FALSE;

-- Ensure Google/Gemini OAuth relay origins (prod, sandbox, test) exist in oauth_settings
DO $$
DECLARE
  origin_val TEXT;
BEGIN
  IF to_regclass('public.oauth_settings') IS NOT NULL THEN
    FOREACH origin_val IN ARRAY ARRAY[
      'https://oauth-redirect.googleusercontent.com',
      'https://oauth-redirect-sandbox.googleusercontent.com',
      'https://oauth-redirect-test.googleusercontent.com'
    ]
    LOOP
      UPDATE public.oauth_settings
      SET allowed_redirect_origins = array_append(allowed_redirect_origins, origin_val),
          updated_at = now()
      WHERE NOT (origin_val = ANY(allowed_redirect_origins));
    END LOOP;
  END IF;
END $$;
