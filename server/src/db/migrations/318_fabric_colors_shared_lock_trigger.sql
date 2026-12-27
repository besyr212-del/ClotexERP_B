-- 318_fabric_colors_shared_lock_trigger.sql
-- Migration prep ONLY (N-0270 Section 6 — branch bashir/n-0270-color-db-lock).
-- Protects fabric_colors identity columns (name_ar, name_tr, color_code, supplier_color_code)
-- from being modified directly when the color is shared across multiple fabric items,
-- multiple companies, or linked to an unlinked cartela label.
--
-- Idempotent and does NOT modify any existing rows.
-- Controlled exception: syncCategoryToMasterData.retargetItemColors may update a color
-- shared only among the explicit itemIds it is retargeting within the same company, by
-- setting transaction-local settings:
--   SET LOCAL app.retarget_color_company_id = '<company_uuid>';
--   SET LOCAL app.retarget_color_item_ids   = '<item_uuid_1>,<item_uuid_2>,...';
-- All referenced items must belong to that company and appear in that list, and there
-- must be no unlinked cartela_label_colors references.

CREATE OR REPLACE FUNCTION public.guard_shared_fabric_color_identity_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_has_unlinked boolean := false;
  v_company_count integer := 0;
  v_item_count integer := 0;
  v_any_ref boolean := false;
  v_is_shared boolean := false;
  v_bypass_co text;
  v_bypass_items_raw text;
  v_bypass_items uuid[];
  v_uncovered_exists boolean := false;
BEGIN
  -- Allow non-identity updates (e.g. notes, hex_color, is_active, updated_at) unconditionally.
  IF NEW.name_ar IS NOT DISTINCT FROM OLD.name_ar
     AND NEW.name_tr IS NOT DISTINCT FROM OLD.name_tr
     AND NEW.color_code IS NOT DISTINCT FROM OLD.color_code
     AND NEW.supplier_color_code IS NOT DISTINCT FROM OLD.supplier_color_code THEN
    RETURN NEW;
  END IF;

  -- Check if referenced by any unlinked cartela label (fabric_item_id IS NULL).
  SELECT EXISTS (
    SELECT 1
      FROM cartela_label_colors c
      JOIN cartela_labels cl
        ON cl.id = c.cartela_label_id
       AND cl.company_id = c.company_id
     WHERE c.fabric_color_id = OLD.id
       AND cl.fabric_item_id IS NULL
  ) INTO v_has_unlinked;

  -- Collect distinct (company_id, item_id) references across rolls, active variants, and linked cartelas.
  WITH refs AS (
    SELECT DISTINCT r.company_id, r.item_id
      FROM fabric_rolls r
     WHERE r.color_id = OLD.id
       AND r.item_id IS NOT NULL
    UNION
    SELECT DISTINCT v.company_id, v.item_id
      FROM fabric_item_variants v
     WHERE v.color_id = OLD.id
       AND v.is_active = true
       AND v.item_id IS NOT NULL
    UNION
    SELECT DISTINCT c.company_id, cl.fabric_item_id AS item_id
      FROM cartela_label_colors c
      JOIN cartela_labels cl
        ON cl.id = c.cartela_label_id
       AND cl.company_id = c.company_id
     WHERE c.fabric_color_id = OLD.id
       AND cl.fabric_item_id IS NOT NULL
  )
  SELECT
    COUNT(*) > 0,
    COUNT(DISTINCT company_id)::integer,
    COUNT(DISTINCT item_id)::integer
  INTO v_any_ref, v_company_count, v_item_count
  FROM refs;

  v_is_shared :=
    v_has_unlinked
    OR v_company_count > 1
    OR v_item_count > 1
    OR (OLD.company_id IS NULL AND v_any_ref);

  IF NOT v_is_shared THEN
    RETURN NEW;
  END IF;

  -- Controlled exception strictly for retargetItemColors when every reference belongs to the
  -- same company and is explicitly listed in app.retarget_color_item_ids.
  v_bypass_co := NULLIF(btrim(COALESCE(current_setting('app.retarget_color_company_id', true), '')), '');
  v_bypass_items_raw := NULLIF(btrim(COALESCE(current_setting('app.retarget_color_item_ids', true), '')), '');

  IF v_bypass_co IS NOT NULL
     AND v_bypass_items_raw IS NOT NULL
     AND NOT v_has_unlinked
     AND OLD.company_id IS NOT NULL
     AND v_bypass_co = OLD.company_id::text THEN
    BEGIN
      v_bypass_items := string_to_array(v_bypass_items_raw, ',')::uuid[];
    EXCEPTION WHEN invalid_text_representation THEN
      v_bypass_items := NULL;
    END;

    IF v_bypass_items IS NOT NULL AND array_length(v_bypass_items, 1) > 0 THEN
      WITH refs AS (
        SELECT DISTINCT r.company_id, r.item_id
          FROM fabric_rolls r
         WHERE r.color_id = OLD.id
           AND r.item_id IS NOT NULL
        UNION
        SELECT DISTINCT v.company_id, v.item_id
          FROM fabric_item_variants v
         WHERE v.color_id = OLD.id
           AND v.is_active = true
           AND v.item_id IS NOT NULL
        UNION
        SELECT DISTINCT c.company_id, cl.fabric_item_id AS item_id
          FROM cartela_label_colors c
          JOIN cartela_labels cl
            ON cl.id = c.cartela_label_id
           AND cl.company_id = c.company_id
         WHERE c.fabric_color_id = OLD.id
           AND cl.fabric_item_id IS NOT NULL
      )
      SELECT EXISTS (
        SELECT 1
          FROM refs
         WHERE company_id::text <> v_bypass_co
            OR NOT (item_id = ANY (v_bypass_items))
      ) INTO v_uncovered_exists;

      IF NOT v_uncovered_exists THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;

  RAISE EXCEPTION 'SHARED_COLOR: لا يُسمح بتعديل هوية لون مشترك بين عدة خامات أو شركات مباشرةً'
    USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_shared_fabric_color_identity_update ON public.fabric_colors;
CREATE TRIGGER trg_guard_shared_fabric_color_identity_update
  BEFORE UPDATE ON public.fabric_colors
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_shared_fabric_color_identity_update();
