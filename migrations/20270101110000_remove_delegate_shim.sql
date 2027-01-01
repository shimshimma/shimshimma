-- Migration: 20270101110000_remove_delegate_shim.sql
-- Retire the chat delegation shim (`delegate`) from published shim catalogs.

UPDATE public.shim_versions
SET status = 'revoked',
    unpublished_at = COALESCE(unpublished_at, now()),
    modified_at = now()
WHERE shim_name = 'delegate';

DELETE FROM public.shim_permissions
WHERE shim_name = 'delegate';
