-- New snapshots only. Existing JSONB values keep their original TOAST format.
-- A build without liblz4 exposes only pglz in pg_settings.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_settings
             WHERE name='default_toast_compression' AND 'lz4'=ANY(enumvals)) THEN
    ALTER TABLE public.page_versions ALTER COLUMN doc SET COMPRESSION lz4;
  END IF;
END $$;
