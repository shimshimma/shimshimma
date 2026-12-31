-- Add us-east-1 QuickSight and Meta Agent (agent.meta.ai) to default OAuth redirect origins.
ALTER TABLE public.oauth_settings ENABLE ROW LEVEL SECURITY;

UPDATE public.oauth_settings
SET allowed_redirect_origins = (
  SELECT COALESCE(array_agg(origin ORDER BY min_ord), ARRAY[]::TEXT[])
  FROM (
    SELECT origin, MIN(ord) AS min_ord
    FROM unnest(
      allowed_redirect_origins || ARRAY[
        'https://us-east-1.quicksight.aws.amazon.com',
        'https://agent.meta.ai'
      ]::TEXT[]
    ) WITH ORDINALITY AS t(origin, ord)
    GROUP BY origin
  ) deduped
),
updated_at = now(),
updated_by = 'migration'
WHERE tenant_id = 'default';
