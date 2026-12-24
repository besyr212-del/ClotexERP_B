-- Safe, auditable rollback script for 309_cartela_permanent_identity.sql
--
-- MANDATORY DEPLOY / ROLLBACK ORDER:
--   1. Switch application release (`current` symlink) back to the pre-309 build and restart PM2 FIRST
--      so no running server queries `cartela_issued_tokens` or `cartela_scan_candidates`.
--   2. Run this script inside a single transaction (`psql -1 -v ON_ERROR_STOP=1 -f ...`).
--   3. If any post-309 lifecycle changes (paused/cancelled/replaced), replacement_color_id mappings,
--      recovered identities, withdrawn swatches, or duplicate identities created after withdrawal exist,
--      this script FAILS SAFELY with exact counts unless the operator explicitly enables:
--        SET LOCAL app.allow_309_rollback_with_lifecycle_changes = 'on';
--      When enabled, all post-309 metadata is archived into `cartela_309_rollback_archive` AND logged
--      to `audit_logs` (`action = 'rollback_309'`), while all newly created `cartela_labels` and
--      `cartela_label_colors` rows and their printed `serial_no`/`barcode_code` are preserved untouched.

LOCK TABLE cartela_labels, cartela_label_colors IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  v_non_active int := 0;
  v_repl_colors int := 0;
  v_recovered int := 0;
  v_withdrawn int := 0;
  v_dup_identities int := 0;
  v_legacy_owners int := 0;
  v_allow text := current_setting('app.allow_309_rollback_with_lifecycle_changes', true);
  v_archive_count int := 0;
  v_company uuid;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'cartela_labels' AND column_name = 'lifecycle'
  ) THEN
    SELECT count(*)::int INTO v_non_active FROM cartela_labels WHERE lifecycle <> 'active';
    SELECT count(*)::int INTO v_dup_identities FROM (
      SELECT company_id, cartela_identity_key(fabric_item_id, art_code, design_no) AS k
        FROM cartela_labels
       WHERE fabric_variant_id IS NULL
         AND cartela_identity_key(fabric_item_id, art_code, design_no) IS NOT NULL
       GROUP BY 1, 2
      HAVING count(*) > 1
         AND bool_or(lifecycle IN ('cancelled', 'replaced'))
    ) d;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = 'cartela_label_colors' AND column_name = 'replacement_color_id'
  ) THEN
    SELECT count(*)::int INTO v_repl_colors FROM cartela_label_colors WHERE replacement_color_id IS NOT NULL;
  END IF;

  IF to_regclass(current_schema() || '.cartela_recovered_tokens') IS NOT NULL THEN
    SELECT count(*)::int INTO v_recovered FROM cartela_recovered_tokens;
  END IF;

  IF to_regclass(current_schema() || '.cartela_withdrawn_swatches') IS NOT NULL THEN
    SELECT count(*)::int INTO v_withdrawn FROM cartela_withdrawn_swatches;
  END IF;

  IF to_regclass(current_schema() || '.cartela_legacy_owners') IS NOT NULL THEN
    SELECT count(*)::int INTO v_legacy_owners FROM cartela_legacy_owners;
  END IF;

  IF (v_non_active + v_repl_colors + v_recovered + v_withdrawn + v_dup_identities) > 0
     AND v_allow IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION
      'ROLLBACK_309_BLOCKED: post-309 state detected (non_active_labels=%, replacement_colors=%, recovered_tokens=%, withdrawn_swatches=%, withdrawn_identity_overlaps=%). To archive and proceed, set app.allow_309_rollback_with_lifecycle_changes = ''on'' inside the same transaction.',
      v_non_active, v_repl_colors, v_recovered, v_withdrawn, v_dup_identities;
  END IF;

  IF (v_non_active + v_repl_colors + v_recovered + v_withdrawn + v_dup_identities + v_legacy_owners) > 0 THEN
    CREATE TABLE IF NOT EXISTS cartela_309_rollback_archive (
      id bigserial PRIMARY KEY,
      archived_at timestamptz NOT NULL DEFAULT now(),
      kind text NOT NULL,
      company_id uuid,
      payload jsonb NOT NULL
    );

    IF v_non_active > 0 THEN
      INSERT INTO cartela_309_rollback_archive(kind, company_id, payload)
      SELECT 'label_lifecycle', company_id,
             jsonb_build_object(
               'id', id,
               'serial_no', serial_no,
               'barcode_code', barcode_code,
               'lifecycle', lifecycle,
               'lifecycle_reason', lifecycle_reason,
               'replacement_id', replacement_id
             )
        FROM cartela_labels
       WHERE lifecycle <> 'active';
      v_archive_count := v_archive_count + v_non_active;
    END IF;

    IF v_repl_colors > 0 THEN
      INSERT INTO cartela_309_rollback_archive(kind, company_id, payload)
      SELECT 'replacement_color', company_id,
             jsonb_build_object(
               'id', id,
               'cartela_label_id', cartela_label_id,
               'barcode_code', barcode_code,
               'replacement_color_id', replacement_color_id
             )
        FROM cartela_label_colors
       WHERE replacement_color_id IS NOT NULL;
      v_archive_count := v_archive_count + v_repl_colors;
    END IF;

    IF v_recovered > 0 THEN
      INSERT INTO cartela_309_rollback_archive(kind, company_id, payload)
      SELECT 'recovered_token', company_id, to_jsonb(r)
        FROM cartela_recovered_tokens r;
      v_archive_count := v_archive_count + v_recovered;
    END IF;

    IF v_withdrawn > 0 THEN
      INSERT INTO cartela_309_rollback_archive(kind, company_id, payload)
      SELECT 'withdrawn_swatch', company_id, to_jsonb(w)
        FROM cartela_withdrawn_swatches w;
      v_archive_count := v_archive_count + v_withdrawn;
    END IF;

    IF v_legacy_owners > 0 THEN
      INSERT INTO cartela_309_rollback_archive(kind, company_id, payload)
      SELECT 'legacy_owner', company_id, to_jsonb(o)
        FROM cartela_legacy_owners o;
      v_archive_count := v_archive_count + v_legacy_owners;
    END IF;

    FOR v_company IN
      SELECT DISTINCT company_id FROM cartela_309_rollback_archive
       WHERE company_id IS NOT NULL AND archived_at >= transaction_timestamp()
    LOOP
      INSERT INTO audit_logs(company_id, user_id, entity_type, entity_id, action, details)
      VALUES (
        v_company,
        NULLIF(current_setting('app.cartela_actor', true), '')::uuid,
        'cartela',
        NULL,
        'rollback_309',
        jsonb_build_object(
          'reason', 'تراجع آمن عن الترحيل 309 مع أرشفة البيانات في cartela_309_rollback_archive',
          'non_active_labels', v_non_active,
          'replacement_colors', v_repl_colors,
          'recovered_tokens', v_recovered,
          'withdrawn_swatches', v_withdrawn,
          'legacy_owners', v_legacy_owners,
          'withdrawn_identity_overlaps', v_dup_identities,
          'archived_rows', v_archive_count
        )
      );
    END LOOP;
  END IF;
END $$;

-- Restore Migration 292 identity guard verbatim.
CREATE OR REPLACE FUNCTION cartela_labels_identity_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_key text;
  v_dup uuid;
BEGIN
  IF NEW.fabric_variant_id IS NOT NULL THEN RETURN NEW; END IF;
  v_key := cartela_identity_key(NEW.fabric_item_id, NEW.art_code, NEW.design_no);
  IF v_key IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND cartela_identity_key(OLD.fabric_item_id, OLD.art_code, OLD.design_no) IS NOT DISTINCT FROM v_key THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cartela_identity|' || NEW.company_id::text || '|' || v_key, 0));
  SELECT l.id INTO v_dup FROM cartela_labels l
   WHERE l.company_id = NEW.company_id AND l.id <> NEW.id AND l.fabric_variant_id IS NULL
     AND cartela_identity_key(l.fabric_item_id, l.art_code, l.design_no) = v_key
   LIMIT 1;
  IF v_dup IS NOT NULL THEN
    RAISE EXCEPTION 'cartela identity already exists' USING ERRCODE = '23505', CONSTRAINT = 'uq_cartela_identity', DETAIL = v_dup::text;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_cartela_labels_identity_guard ON cartela_labels;
CREATE TRIGGER trg_cartela_labels_identity_guard
  BEFORE INSERT OR UPDATE OF fabric_item_id, art_code, design_no ON cartela_labels
  FOR EACH ROW EXECUTE FUNCTION cartela_labels_identity_guard();

-- Drop 309 triggers, views, tables, indexes, constraints, columns, and functions cleanly.
DROP TRIGGER IF EXISTS cartela_guard ON cartela_labels;
DROP TRIGGER IF EXISTS cartela_guard ON cartela_label_colors;
DROP TRIGGER IF EXISTS cartela_write ON cartela_labels;
DROP TRIGGER IF EXISTS cartela_write ON cartela_label_colors;

DROP VIEW IF EXISTS cartela_scan_candidates;
DROP VIEW IF EXISTS cartela_token_owners;

DROP TABLE IF EXISTS cartela_withdrawn_swatches;
DROP TABLE IF EXISTS cartela_recovered_tokens;
DROP TABLE IF EXISTS cartela_legacy_owners;
DROP TABLE IF EXISTS cartela_issued_tokens;

DROP INDEX IF EXISTS cartela_color_targets;
DROP INDEX IF EXISTS cartela_targets;

ALTER TABLE cartela_label_colors DROP COLUMN IF EXISTS replacement_color_id;

ALTER TABLE cartela_labels
  DROP CONSTRAINT IF EXISTS cartela_labels_company_id_replacement_id_fkey,
  DROP CONSTRAINT IF EXISTS cartela_labels_lifecycle_check,
  DROP CONSTRAINT IF EXISTS cartela_labels_check,
  DROP CONSTRAINT IF EXISTS cartela_labels_check1,
  DROP COLUMN IF EXISTS replacement_id,
  DROP COLUMN IF EXISTS lifecycle_reason,
  DROP COLUMN IF EXISTS lifecycle,
  DROP CONSTRAINT IF EXISTS cartela_branch_id;

DROP FUNCTION IF EXISTS cartela_log_write();
DROP FUNCTION IF EXISTS cartela_protect_issue();
DROP FUNCTION IF EXISTS cartela_token(text);

DELETE FROM schema_migrations WHERE filename = '309_cartela_permanent_identity.sql';
