-- A single namespace for printed identifiers, including historical issues.
LOCK TABLE cartela_labels, cartela_label_colors IN SHARE ROW EXCLUSIVE MODE;
CREATE FUNCTION cartela_token(raw text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT CASE
   WHEN cleaned ~ '^[0-9]+$' THEN coalesce(nullif(ltrim(cleaned, '0'), ''), '0')
   WHEN cleaned ~ '^[0-9]+-.+$' THEN
     coalesce(nullif(ltrim(split_part(cleaned, '-', 1), '0'), ''), '0')
     || '-' || substr(cleaned, strpos(cleaned, '-') + 1)
   ELSE cleaned
 END
 FROM (
   SELECT CASE
     WHEN base LIKE 'CLOTEX|%' THEN split_part(base, '|', 4)
     ELSE base
   END AS cleaned
   FROM (
     SELECT upper(regexp_replace(
       translate(
         trim(raw),
         U&'\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06F0\06F1\06F2\06F3\06F4\06F5\06F6\06F7\06F8\06F9\2010\2011\2012\2013\2014\2015\2212\FE58\FE63\FF0D',
         '01234567890123456789----------'
       ),
       '[[:space:]]', '', 'g'
     )) AS base
   ) b
 ) s
$$;

CREATE TEMP TABLE issued_tokens ON COMMIT DROP AS
 SELECT company_id, cartela_token(serial_no) token, id owner_id FROM cartela_labels
 UNION SELECT company_id, cartela_token(barcode_code), id FROM cartela_labels
 UNION ALL SELECT company_id, cartela_token(barcode_code), id FROM cartela_label_colors;
-- One non-releasable lock per normalized key. Never elect a winner for an old collision.
CREATE TABLE cartela_issued_tokens (
 company_id uuid NOT NULL, token text NOT NULL, owner_id uuid,
 PRIMARY KEY(company_id,token)
);
INSERT INTO cartela_issued_tokens
 SELECT company_id,token,CASE WHEN count(*)=1 THEN (array_agg(owner_id))[1] END
 FROM issued_tokens WHERE token<>'' GROUP BY company_id,token;

CREATE TABLE cartela_legacy_owners (
 company_id uuid NOT NULL, token text NOT NULL, owner_id uuid NOT NULL,
 PRIMARY KEY(company_id,token,owner_id),
 FOREIGN KEY(company_id,token) REFERENCES cartela_issued_tokens(company_id,token)
);
INSERT INTO cartela_legacy_owners
 SELECT DISTINCT i.company_id,i.token,i.owner_id FROM issued_tokens i JOIN cartela_issued_tokens t USING(company_id,token)
 WHERE t.owner_id IS NULL;

ALTER TABLE cartela_labels
 ADD COLUMN lifecycle text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','paused','cancelled','replaced')),
 ADD COLUMN lifecycle_reason text,
 ADD COLUMN replacement_id uuid,
 ADD CONSTRAINT cartela_branch_id UNIQUE(company_id,id),
 ADD FOREIGN KEY(company_id,replacement_id) REFERENCES cartela_labels(company_id,id),
 ADD CHECK ((lifecycle='replaced')=(replacement_id IS NOT NULL) AND replacement_id IS DISTINCT FROM id),
 ADD CHECK (lifecycle='active' OR coalesce(trim(lifecycle_reason),'')<>'');
CREATE INDEX cartela_targets ON cartela_labels(company_id,replacement_id) WHERE replacement_id IS NOT NULL;
ALTER TABLE cartela_label_colors ADD COLUMN replacement_color_id uuid REFERENCES cartela_label_colors(id);

-- A recovered identity is evidence, not a physical label. A previously reused number
-- can have both an existing live owner and a recovered claim.
CREATE TABLE cartela_recovered_tokens (
 company_id uuid NOT NULL, token text NOT NULL, original text NOT NULL,
 evidence text NOT NULL CHECK(btrim(evidence)<>''),
 recovered_by uuid NOT NULL REFERENCES users(id), recovered_at timestamptz NOT NULL DEFAULT now(),
 target_id uuid, color_id uuid REFERENCES cartela_label_colors(id),
 approved_by uuid REFERENCES users(id), approved_at timestamptz, reason text,
 PRIMARY KEY(company_id,token),
 FOREIGN KEY(company_id,token) REFERENCES cartela_issued_tokens(company_id,token),
 FOREIGN KEY(company_id,target_id) REFERENCES cartela_labels(company_id,id),
 CHECK(token=cartela_token(original) AND token<>''),
 CHECK((target_id IS NULL AND color_id IS NULL AND approved_by IS NULL AND approved_at IS NULL)
   OR (target_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND coalesce(trim(reason),'')<>''))
);

CREATE VIEW cartela_token_owners AS
 SELECT company_id,token,owner_id FROM cartela_issued_tokens WHERE owner_id IS NOT NULL
 UNION ALL SELECT company_id,token,owner_id FROM cartela_legacy_owners;

CREATE VIEW cartela_scan_candidates AS
 SELECT i.company_id,i.token,l.id label_id,c.id color_id,NULL::text recovered
 FROM cartela_token_owners i
 LEFT JOIN cartela_label_colors c ON c.company_id=i.company_id AND c.id=i.owner_id
 JOIN cartela_labels l ON l.company_id=i.company_id AND l.id=coalesce(c.cartela_label_id,i.owner_id)
 UNION ALL
 SELECT company_id,token,target_id,color_id,original FROM cartela_recovered_tokens;

-- Undo of a newly added, unused swatch moves it into the issued archive.
-- Its token is never released, including on a later repeat of the operation.
CREATE TABLE cartela_withdrawn_swatches (
 company_id uuid NOT NULL, token text NOT NULL, snapshot jsonb NOT NULL,
 withdrawn_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(company_id,token),
 FOREIGN KEY(company_id,token) REFERENCES cartela_issued_tokens(company_id,token)
);
CREATE INDEX cartela_color_targets ON cartela_label_colors(company_id,replacement_color_id) WHERE replacement_color_id IS NOT NULL;
CREATE FUNCTION cartela_protect_issue() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE serial_key text; parent_state text;
BEGIN
 IF TG_OP='DELETE' THEN
   IF TG_TABLE_NAME <> 'cartela_label_colors' OR current_setting('app.cartela_undo',true) IS DISTINCT FROM 'on'
   THEN RAISE EXCEPTION 'CARTELA_IMMUTABLE'; END IF;
   PERFORM FROM cartela_labels WHERE id=OLD.cartela_label_id AND company_id=OLD.company_id AND lifecycle='active' FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'CARTELA_IMMUTABLE'; END IF;
   INSERT INTO cartela_withdrawn_swatches(company_id,token,snapshot)
   VALUES(OLD.company_id,cartela_token(OLD.barcode_code),to_jsonb(OLD));
   INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details)
   VALUES(OLD.company_id,nullif(current_setting('app.cartela_actor',true),'')::uuid,'edit','cartela',
          OLD.cartela_label_id,jsonb_build_object('before',to_jsonb(OLD),'after',null,'reason','سحب اللون عند التراجع مع حفظ الهوية'));
   RETURN OLD;
 END IF;
 IF TG_OP='UPDATE' AND (NEW.company_id,NEW.id,NEW.barcode_code) IS DISTINCT FROM (OLD.company_id,OLD.id,OLD.barcode_code)
 THEN RAISE EXCEPTION 'CARTELA_IMMUTABLE'; END IF;
 IF TG_TABLE_NAME='cartela_labels' THEN
   IF TG_OP='UPDATE' THEN
     IF OLD.serial_no IS DISTINCT FROM NEW.serial_no OR OLD.lifecycle='replaced'
       OR (OLD.lifecycle<>'active' AND NEW.lifecycle<>'active')
     THEN RAISE EXCEPTION 'CARTELA_IMMUTABLE'; END IF;
     IF (NEW.lifecycle<>'active' OR NEW.fabric_item_id IS DISTINCT FROM OLD.fabric_item_id)
       AND EXISTS(SELECT FROM cartela_recovered_tokens WHERE company_id=NEW.company_id AND target_id=NEW.id)
     THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
     IF NEW.lifecycle<>'active' AND EXISTS(SELECT FROM cartela_labels WHERE company_id=NEW.company_id AND replacement_id=NEW.id)
     THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
     IF NEW.replacement_id IS NOT NULL THEN
       PERFORM FROM cartela_labels WHERE company_id=NEW.company_id AND id=NEW.replacement_id AND lifecycle='active' FOR UPDATE;
       IF NOT FOUND THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
       IF EXISTS (
         SELECT 1 FROM cartela_label_colors c
         LEFT JOIN cartela_label_colors t ON t.id=c.replacement_color_id AND t.company_id=c.company_id
         WHERE c.cartela_label_id=NEW.id AND c.company_id=NEW.company_id
           AND t.cartela_label_id IS DISTINCT FROM NEW.replacement_id
       ) THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
     END IF;
   ELSE
     serial_key := cartela_token(NEW.serial_no);
     IF NEW.lifecycle<>'active' THEN RAISE EXCEPTION 'CARTELA_IMMUTABLE'; END IF;
     -- Legacy unissued records have no number to reserve. API issuance always allocates one.
     IF serial_key<>'' THEN
       INSERT INTO cartela_issued_tokens VALUES(NEW.company_id,serial_key,NEW.id);
     END IF;
   END IF;
 ELSE
   IF NEW.fabric_color_id IS NOT NULL AND (TG_OP='INSERT' OR OLD.fabric_color_id IS DISTINCT FROM NEW.fabric_color_id)
     AND NOT EXISTS (SELECT 1 FROM fabric_colors WHERE id=NEW.fabric_color_id AND (company_id IS NULL OR company_id=NEW.company_id))
   THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
   IF NEW.replacement_color_id IS NOT NULL AND NOT EXISTS (
     SELECT 1 FROM cartela_label_colors t JOIN cartela_labels l ON l.id=t.cartela_label_id AND l.company_id=t.company_id
     WHERE t.id=NEW.replacement_color_id AND t.company_id=NEW.company_id
       AND t.cartela_label_id<>NEW.cartela_label_id AND l.lifecycle='active'
   ) THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
   IF TG_OP='UPDATE' AND current_setting('app.taxonomy_bulk',true) IS DISTINCT FROM 'on'
       AND (NEW.fabric_color_id,NEW.color_code,NEW.name_ar,NEW.name_tr)
       IS DISTINCT FROM (OLD.fabric_color_id,OLD.color_code,OLD.name_ar,OLD.name_tr)
       AND (EXISTS(SELECT FROM cartela_label_colors WHERE company_id=NEW.company_id AND replacement_color_id=NEW.id)
         OR EXISTS(SELECT FROM cartela_recovered_tokens WHERE company_id=NEW.company_id AND color_id=NEW.id))
   THEN RAISE EXCEPTION 'CARTELA_TARGET'; END IF;
   SELECT lifecycle INTO parent_state FROM cartela_labels WHERE company_id=NEW.company_id AND id=NEW.cartela_label_id
     AND (TG_OP='UPDATE' OR btrim(serial_no)<>'') FOR UPDATE;
   IF parent_state IS DISTINCT FROM 'active' OR (TG_OP='UPDATE' AND OLD.cartela_label_id<>NEW.cartela_label_id)
   THEN RAISE EXCEPTION 'CARTELA_IMMUTABLE'; END IF;
 END IF;
 IF TG_OP='INSERT' AND cartela_token(NEW.barcode_code)<>'' AND cartela_token(NEW.barcode_code) IS DISTINCT FROM serial_key THEN
   INSERT INTO cartela_issued_tokens VALUES(NEW.company_id,cartela_token(NEW.barcode_code),NEW.id);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER cartela_guard BEFORE INSERT OR UPDATE OR DELETE ON cartela_labels FOR EACH ROW EXECUTE FUNCTION cartela_protect_issue();
CREATE TRIGGER cartela_guard BEFORE INSERT OR UPDATE OR DELETE ON cartela_label_colors FOR EACH ROW EXECUTE FUNCTION cartela_protect_issue();

-- Include writes from generators and tree tools in the same transaction.
CREATE FUNCTION cartela_log_write() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE doc jsonb := to_jsonb(NEW); actor uuid := nullif(current_setting('app.cartela_actor',true),'')::uuid;
BEGIN
 IF nullif(current_setting('app.cartela_action',true),'') IS NOT NULL THEN RETURN NEW; END IF;
 INSERT INTO audit_logs(company_id,user_id,entity_type,entity_id,action,details)
 VALUES (NEW.company_id,coalesce(actor,(doc->>'updated_by_user_id')::uuid,(doc->>'created_by_user_id')::uuid),
 'cartela',coalesce((doc->>'cartela_label_id')::uuid,NEW.id),
 CASE WHEN TG_OP='INSERT' THEN 'create' ELSE 'edit' END,
 jsonb_build_object('before',to_jsonb(OLD),'after',doc,'reason',CASE WHEN TG_OP='INSERT' THEN 'إصدار' ELSE 'تعديل' END));
 RETURN NEW;
END $$;
CREATE TRIGGER cartela_write AFTER INSERT OR UPDATE ON cartela_labels FOR EACH ROW EXECUTE FUNCTION cartela_log_write();
CREATE TRIGGER cartela_write AFTER INSERT OR UPDATE ON cartela_label_colors FOR EACH ROW EXECUTE FUNCTION cartela_log_write();

-- Allow issuing a replacement active cartela after an earlier cartela for the same identity is cancelled/replaced.
CREATE OR REPLACE FUNCTION cartela_labels_identity_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_key text;
  v_dup uuid;
BEGIN
  IF NEW.fabric_variant_id IS NOT NULL THEN RETURN NEW; END IF;
  IF NEW.lifecycle IN ('cancelled', 'replaced') THEN RETURN NEW; END IF;
  v_key := cartela_identity_key(NEW.fabric_item_id, NEW.art_code, NEW.design_no);
  IF v_key IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE'
     AND OLD.lifecycle IN ('active', 'paused')
     AND cartela_identity_key(OLD.fabric_item_id, OLD.art_code, OLD.design_no) IS NOT DISTINCT FROM v_key THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cartela_identity|' || NEW.company_id::text || '|' || v_key, 0));
  SELECT l.id INTO v_dup FROM cartela_labels l
   WHERE l.company_id = NEW.company_id AND l.id <> NEW.id AND l.fabric_variant_id IS NULL
     AND l.lifecycle IN ('active', 'paused')
     AND cartela_identity_key(l.fabric_item_id, l.art_code, l.design_no) = v_key
   LIMIT 1;
  IF v_dup IS NOT NULL THEN
    RAISE EXCEPTION 'cartela identity already exists' USING ERRCODE = '23505', CONSTRAINT = 'uq_cartela_identity', DETAIL = v_dup::text;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_cartela_labels_identity_guard ON cartela_labels;
CREATE TRIGGER trg_cartela_labels_identity_guard
  BEFORE INSERT OR UPDATE OF fabric_item_id, art_code, design_no, lifecycle ON cartela_labels
  FOR EACH ROW EXECUTE FUNCTION cartela_labels_identity_guard();
