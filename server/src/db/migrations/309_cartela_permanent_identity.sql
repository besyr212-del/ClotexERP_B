-- A single namespace for printed identifiers, including historical issues.
LOCK TABLE cartela_labels, cartela_label_colors IN SHARE ROW EXCLUSIVE MODE;
CREATE FUNCTION cartela_token(raw text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT CASE WHEN trim(raw) ~ '^[0-9]+$' THEN coalesce(nullif(ltrim(trim(raw),'0'),''),'0')
 ELSE upper(regexp_replace(trim(raw),'[[:space:]]','','g')) END
$$;

CREATE TEMP TABLE issued_tokens ON COMMIT DROP AS
 SELECT company_id, cartela_token(serial_no) token, id owner_id FROM cartela_labels
 UNION SELECT company_id, cartela_token(barcode_code), id FROM cartela_labels
 UNION ALL SELECT company_id, cartela_token(barcode_code), id FROM cartela_label_colors;
DO $$
DECLARE conflicts jsonb;
BEGIN
 SELECT jsonb_agg(d) INTO conflicts FROM (
   SELECT company_id, token, count(*) FROM issued_tokens WHERE token <> ''
   GROUP BY company_id,token HAVING count(*) > 1 LIMIT 20
 ) d;
 IF conflicts IS NOT NULL THEN
   RAISE EXCEPTION 'Duplicate cartela identifiers, review before migration: %', conflicts;
 END IF;
END $$;

CREATE TABLE cartela_issued_tokens (
 company_id uuid NOT NULL, token text NOT NULL, owner_id uuid NOT NULL,
 PRIMARY KEY(company_id,token)
);
INSERT INTO cartela_issued_tokens SELECT * FROM issued_tokens WHERE token <> '';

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
   IF TG_OP='UPDATE' AND (NEW.fabric_color_id,NEW.color_code,NEW.name_ar,NEW.name_tr)
       IS DISTINCT FROM (OLD.fabric_color_id,OLD.color_code,OLD.name_ar,OLD.name_tr)
       AND EXISTS(SELECT FROM cartela_label_colors WHERE company_id=NEW.company_id AND replacement_color_id=NEW.id)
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
