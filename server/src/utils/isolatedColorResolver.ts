import { acquireTaxonomyLock } from '../services/taxonomyHistorySnapshot.js';
import { commercialColorCode } from './colorIdentity.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

export interface IsolatedColorInput {
  companyId: string;
  itemId: string;
  nameAr?: string | null;
  nameTr?: string | null;
  colorCode?: string | null;
  supplierColorCode?: string | null;
  hexColor?: string | null;
  notes?: string | null;
  excludeColorId?: string | null;
  allowCreate?: boolean;
  reactivateInactive?: boolean;
  throwOnInactive?: boolean;
  matchCodeAsCommercial?: boolean;
}

export interface IsolatedColorResult {
  id: string | null;
  created: boolean;
  reactivated: boolean;
  isolated: true;
}

export interface ColorSharingSummary {
  isShared: boolean;
  isGlobal: boolean;
  unlinkedCartelas: number;
  otherCompany: boolean;
  otherItems: Array<{
    itemId: string;
    name: string;
    code: string;
    rolls: number;
    variants: number;
    cartelaColors: number;
    otherCompany: boolean;
  }>;
}

const norm = (v: unknown) => String(v ?? '').normalize('NFKC').trim().toLowerCase();

/**
 * عزل الألوان على مستوى الخامة:
 * - لا يُعاد استخدام لون عام (company_id IS NULL) ولا لون تستخدمه خامة أخرى أو شركة أخرى أو كارتيلة غير مرتبطة.
 * - الأولوية: (1) لون فعّال مملوك للخامة نفسها وغير مشترك، (2) لون فعّال ضمن الشركة غير مستخدم إطلاقاً،
 *   (3) إنشاء سجل fabric_colors جديد مستقل خاص بهذه الشركة والخامة.
 * - يسمح بتكرار الاسم والكود بين خامتين مختلفتين دون إنشاء أي ارتباط مشترك بينهما.
 */
export async function resolveIsolatedColorForItem(
  db: Db,
  input: IsolatedColorInput,
): Promise<IsolatedColorResult> {
  const rawNameAr = String(input.nameAr ?? '').trim();
  const rawNameTr = String(input.nameTr ?? '').trim();
  const primaryName = rawNameAr || rawNameTr;
  const secondaryName = rawNameTr && norm(rawNameTr) !== norm(primaryName) ? rawNameTr : '';
  const code = input.matchCodeAsCommercial === false
    ? String(input.colorCode ?? '').trim()
    : commercialColorCode(input.colorCode, rawNameAr, rawNameTr);
  const supplierCode = String(input.supplierColorCode ?? '').trim();

  if (!primaryName && !code && !supplierCode) {
    return { id: null, created: false, reactivated: false, isolated: true };
  }

  const allowCreate = input.allowCreate !== false;
  if (allowCreate) {
    await acquireTaxonomyLock(
      db,
      `color-item|${input.companyId}|${input.itemId}|${norm(primaryName)}|${norm(code)}`,
    );
  }

  const candRes = await db.query(
    `SELECT fc.id, fc.is_active, fc.color_code, fc.name_ar, fc.name_tr, fc.supplier_color_code,
            (
              EXISTS (
                SELECT 1 FROM fabric_rolls r
                 WHERE r.company_id = $1 AND r.item_id = $2 AND r.color_id = fc.id
              )
              OR EXISTS (
                SELECT 1 FROM fabric_item_variants v
                 WHERE v.company_id = $1 AND v.item_id = $2 AND v.color_id = fc.id AND v.is_active
              )
              OR EXISTS (
                SELECT 1 FROM cartela_label_colors c
                  JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
                 WHERE c.company_id = $1 AND cl.fabric_item_id = $2 AND c.fabric_color_id = fc.id
              )
            ) AS used_by_item,
            (
              EXISTS (
                SELECT 1 FROM fabric_rolls r
                 WHERE r.color_id = fc.id AND (r.company_id <> $1 OR r.item_id <> $2)
              )
              OR EXISTS (
                SELECT 1 FROM fabric_item_variants v
                 WHERE v.color_id = fc.id AND (v.company_id <> $1 OR v.item_id <> $2)
              )
              OR EXISTS (
                SELECT 1 FROM cartela_label_colors c
                  LEFT JOIN cartela_labels cl ON cl.id = c.cartela_label_id
                 WHERE c.fabric_color_id = fc.id
                   AND (c.company_id <> $1 OR cl.fabric_item_id IS NULL OR cl.fabric_item_id <> $2)
              )
              OR EXISTS (
                SELECT 1 FROM yarn_lots y WHERE y.color_id = fc.id
              )
            ) AS used_by_other
       FROM fabric_colors fc
      WHERE fc.company_id = $1
        AND ($3::uuid IS NULL OR fc.id <> $3::uuid)
        AND (
          ($4::text <> '' AND (
            lower(btrim(coalesce(fc.name_ar, ''))) = lower(btrim($4))
            OR lower(btrim(coalesce(fc.name_tr, ''))) = lower(btrim($4))
          ))
          OR ($5::text <> '' AND (
            lower(btrim(coalesce(fc.name_ar, ''))) = lower(btrim($5))
            OR lower(btrim(coalesce(fc.name_tr, ''))) = lower(btrim($5))
          ))
          OR ($4::text = '' AND $5::text = '' AND $6::text <> '' AND lower(btrim(coalesce(fc.color_code, ''))) = lower(btrim($6)))
          OR ($4::text = '' AND $5::text = '' AND $6::text = '' AND $7::text <> '' AND lower(btrim(coalesce(fc.supplier_color_code, ''))) = lower(btrim($7)))
        )
        AND (
          ($6::text <> '' AND lower(btrim(coalesce(fc.color_code, ''))) = lower(btrim($6)))
          OR ($6::text = '' AND lower(btrim(coalesce(fc.color_code, ''))) IN ('', '0'))
        )
      ORDER BY fc.is_active DESC, fc.created_at`,
    [
      input.companyId,
      input.itemId,
      input.excludeColorId ?? null,
      primaryName,
      secondaryName,
      code,
      supplierCode,
    ],
  );

  const candidates = candRes.rows as Array<{
    id: string;
    is_active: boolean;
    used_by_item: boolean;
    used_by_other: boolean;
  }>;

  const activeOwned = candidates.find((c) => c.is_active && c.used_by_item && !c.used_by_other);
  if (activeOwned) {
    return { id: activeOwned.id, created: false, reactivated: false, isolated: true };
  }

  const inactiveUnshared = candidates.find((c) => !c.is_active && c.used_by_item && !c.used_by_other);
  if (inactiveUnshared && (input.throwOnInactive || input.reactivateInactive)) {
    if (input.reactivateInactive) {
      await db.query(
        `UPDATE fabric_colors SET is_active = true, updated_at = now() WHERE id = $1 AND company_id = $2`,
        [inactiveUnshared.id, input.companyId],
      );
      return { id: inactiveUnshared.id, created: false, reactivated: true, isolated: true };
    }
    const label = [primaryName, code].filter(Boolean).join(' / ');
    throw Object.assign(
      new Error(`يوجد تعريف لون معطّل مطابق («${label}») — أعد تفعيله بقرار صريح قبل استخدامه`),
      { code: 'CONFLICT', statusCode: 409 },
    );
  }

  if (!allowCreate) {
    return { id: null, created: false, reactivated: false, isolated: true };
  }

  const insertNameAr = rawNameAr || rawNameTr || code || supplierCode || 'لون';
  const insertNameTr = rawNameTr && norm(rawNameTr) !== norm(insertNameAr) ? rawNameTr : '';
  const inserted = await db.query(
    `INSERT INTO fabric_colors (company_id, name_ar, name_tr, color_code, supplier_color_code, hex_color, notes, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true)
     RETURNING id`,
    [
      input.companyId,
      insertNameAr,
      insertNameTr,
      code || null,
      supplierCode || null,
      input.hexColor ?? null,
      input.notes ?? null,
    ],
  );
  return { id: inserted.rows[0].id as string, created: true, reactivated: false, isolated: true };
}

/**
 * فحص مشاركة مجموعة ألوان دفعة واحدة لخامة محددة (للعرض في شاشة التصحيح الجماعي دون استعلامات N+1).
 */
export async function getColorSharingSummaryMap(
  db: Db,
  companyId: string,
  itemId: string,
  colorIds: string[],
): Promise<Map<string, ColorSharingSummary>> {
  const uniq = [...new Set(colorIds.filter(Boolean))];
  const map = new Map<string, ColorSharingSummary>();
  if (!uniq.length) return map;

  for (const id of uniq) {
    map.set(id, { isShared: false, isGlobal: false, unlinkedCartelas: 0, otherCompany: false, otherItems: [] });
  }

  const globals = await db.query(
    `SELECT id, company_id FROM fabric_colors WHERE id = ANY($1::uuid[])`,
    [uniq],
  );
  for (const g of globals.rows) {
    if (g.company_id === null || g.company_id !== companyId) {
      const entry = map.get(String(g.id))!;
      entry.isGlobal = g.company_id === null;
      entry.otherCompany = g.company_id !== null && g.company_id !== companyId;
      entry.isShared = true;
    }
  }

  const unlinked = await db.query(
    `SELECT c.fabric_color_id AS color_id, count(*)::int AS cnt
       FROM cartela_label_colors c
       LEFT JOIN cartela_labels cl ON cl.id = c.cartela_label_id
      WHERE c.fabric_color_id = ANY($1::uuid[])
        AND (c.company_id <> $2 OR cl.fabric_item_id IS NULL)
      GROUP BY c.fabric_color_id`,
    [uniq, companyId],
  );
  for (const u of unlinked.rows) {
    const entry = map.get(String(u.color_id));
    if (!entry) continue;
    entry.unlinkedCartelas = Number(u.cnt) || 0;
    if (entry.unlinkedCartelas > 0) entry.isShared = true;
  }

  const refs = await db.query(
    `WITH refs AS (
       SELECT r.color_id, r.item_id, r.company_id, 1 AS is_roll, 0 AS is_var, 0 AS is_cc
         FROM fabric_rolls r
        WHERE r.color_id = ANY($1::uuid[]) AND (r.company_id <> $2 OR r.item_id <> $3)
       UNION ALL
       SELECT v.color_id, v.item_id, v.company_id, 0, 1, 0
         FROM fabric_item_variants v
        WHERE v.color_id = ANY($1::uuid[]) AND (v.company_id <> $2 OR v.item_id <> $3)
       UNION ALL
       SELECT c.fabric_color_id AS color_id, cl.fabric_item_id AS item_id, c.company_id, 0, 0, 1
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id = c.cartela_label_id
        WHERE c.fabric_color_id = ANY($1::uuid[])
          AND cl.fabric_item_id IS NOT NULL
          AND (c.company_id <> $2 OR cl.fabric_item_id <> $3)
     )
     SELECT ref.color_id, ref.item_id,
            COALESCE(fi.name, '') AS name,
            COALESCE(NULLIF(btrim(fi.supplier_code), ''), NULLIF(btrim(fi.internal_code), ''), '') AS code,
            sum(ref.is_roll)::int AS rolls,
            sum(ref.is_var)::int AS variants,
            sum(ref.is_cc)::int AS cartela_colors,
            bool_or(ref.company_id <> $2) AS other_company
       FROM refs ref
       LEFT JOIN fabric_items fi ON fi.id = ref.item_id
      GROUP BY ref.color_id, ref.item_id, fi.name, fi.supplier_code, fi.internal_code
      ORDER BY other_company DESC, rolls DESC, name`,
    [uniq, companyId, itemId],
  );
  for (const r of refs.rows) {
    const entry = map.get(String(r.color_id));
    if (!entry) continue;
    entry.otherItems.push({
      itemId: String(r.item_id),
      name: String(r.name ?? ''),
      code: String(r.code ?? ''),
      rolls: Number(r.rolls) || 0,
      variants: Number(r.variants) || 0,
      cartelaColors: Number(r.cartela_colors) || 0,
      otherCompany: Boolean(r.other_company),
    });
    entry.isShared = true;
    if (r.other_company) entry.otherCompany = true;
  }

  return map;
}
