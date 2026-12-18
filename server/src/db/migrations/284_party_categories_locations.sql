-- مواقع متعددة للعملاء والموردين + تصنيفات موردين إضافية. إضافة فقط: لا تعديل على الجداول أو الأكواد أو المعرّفات القائمة.
-- التصنيفات المتعددة موجودة أصلاً: customer_categories (226) للعملاء، و supplier_categories + supplier_category_links (218) للموردين؛ لا جداول تصنيفات جديدة.

-- تصنيفات الموردين المطلوبة (تُضاف للشركات القائمة؛ الموجود بالاسم نفسه يُترك كما هو).
INSERT INTO supplier_categories (company_id, name, sort_order, domain)
SELECT c.id, v.name, v.ord, 'BOTH' FROM companies c
  CROSS JOIN (VALUES ('الأقمشة',40),('الغزل',41),('المصابغ',42),('المصنعيات',43),('المواد التشغيلية',44),('الخدمات',45),('قطع الغيار',46)) AS v(name, ord)
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS party_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  party_kind text NOT NULL CHECK (party_kind IN ('CUSTOMER','SUPPLIER')),
  party_id uuid NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0),
  maps_url text NOT NULL CHECK (length(trim(maps_url)) > 0),
  is_primary boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_party_locations_party ON party_locations(company_id, party_kind, party_id) WHERE is_active;
-- موقع رئيسي واحد فعّال لكل طرف
CREATE UNIQUE INDEX IF NOT EXISTS uq_party_locations_primary ON party_locations(company_id, party_kind, party_id) WHERE is_primary AND is_active;
