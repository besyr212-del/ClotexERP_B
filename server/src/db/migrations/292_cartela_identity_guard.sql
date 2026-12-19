-- منع تكرار الكارتيلة الرئيسية لنفس (الفرع + الخامة + الدسان).
-- الهوية: المرتبطة بصنف = اسم الصنف + كود الدسان التجاري؛ غير المرتبطة = اسم الخامة (art_code) + رقم الدسان (design_no)
-- (وبلا دسان: كود الخامة وحده يُعامل كدسان). اختلاف الألوان/المواصفات/الرقم التسلسلي لا يسمح بكارتيلة ثانية.
-- لا يُعدَّل أي صف قائم: الحارس يفحص الإدراج الجديد وأي تعديل يغيّر الهوية فقط، فتبقى المكررات التاريخية قابلة للتعديل
-- العادي (مواصفات/عنوان) إلى أن تُدمج بقرار مالك، ثم يُضاف فهرس فريد نهائي بترحيل لاحق.

CREATE OR REPLACE FUNCTION cartela_identity_key(p_item uuid, p_art text, p_design text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN p_item IS NOT NULL THEN (
      SELECT CASE WHEN code = '' THEN NULL ELSE lower(btrim(fi.name)) || '|' || lower(code) END
        FROM fabric_items fi,
        LATERAL (SELECT btrim(COALESCE(NULLIF(btrim(fi.supplier_code), ''), NULLIF(CASE
          WHEN regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') ~* '^(IMP-AUTO-|AUTO-)' THEN ''
          WHEN regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') ~* '^IMP-.+-[^-]+$' THEN regexp_replace(regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', ''), '^.*-', '')
          WHEN fi.internal_code LIKE '%::%' THEN split_part(fi.internal_code, '::', 2)
          ELSE regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') END, ''), '')) AS code) k
       WHERE fi.id = p_item)
    WHEN btrim(COALESCE(p_design, '')) <> '' THEN lower(btrim(COALESCE(p_art, ''))) || '|' || lower(btrim(p_design))
    WHEN btrim(COALESCE(p_art, '')) <> '' THEN '|' || lower(btrim(p_art))
    ELSE NULL
  END
$$;

CREATE OR REPLACE FUNCTION cartela_labels_identity_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_key text;
  v_dup uuid;
BEGIN
  -- كارتيلة لون مفرد مرتبطة بفاريانت (مسار قديم بلا واجهة) خارج القاعدة؛ قيدها الخاص uq_cartela_labels_variant.
  IF NEW.fabric_variant_id IS NOT NULL THEN RETURN NEW; END IF;
  v_key := cartela_identity_key(NEW.fabric_item_id, NEW.art_code, NEW.design_no);
  IF v_key IS NULL THEN RETURN NEW; END IF;
  -- تعديل لا يغيّر الهوية: لا فحص (يُبقي المكررات التاريخية قابلة للتعديل العادي).
  IF TG_OP = 'UPDATE' AND cartela_identity_key(OLD.fabric_item_id, OLD.art_code, OLD.design_no) IS NOT DISTINCT FROM v_key THEN
    RETURN NEW;
  END IF;
  -- تسلسل الطلبات المتزامنة لنفس الهوية؛ بعد الحصول على القفل يرى الفحص ما التزمت به المعاملة السابقة.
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
