-- Replace default OAuth redirect origins with the canonical 6-origin allowlist
-- (including Google Gemini's -sandbox and -test OAuth relay hosts).
ALTER TABLE public.oauth_settings ENABLE ROW LEVEL SECURITY;

UPDATE public.oauth_settings
SET allowed_redirect_origins = ARRAY[
  'https://agent.meta.ai',
  'https://claude.ai',
  'https://oauth-redirect.googleusercontent.com',
  'https://oauth-redirect-sandbox.googleusercontent.com',
  'https://oauth-redirect-test.googleusercontent.com',
  'https://quick.aws.com'
]::TEXT[],
updated_at = now(),
updated_by = 'migration'
WHERE tenant_id = 'default';
