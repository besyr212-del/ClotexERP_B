import { commercialItemCodeSql } from '../utils/commercialItemCode.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

const norm = (v: unknown) => String(v ?? '').normalize('NFKC').trim().toLowerCase();

/** قفل استشاري على مستوى المعاملة لمنع التكرارات المتزامنة حتى قبل تطبيق قيود UNIQUE النهائية. */
export async function acquireTaxonomyLock(db: Db, scopeKey: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`taxonomy|${scopeKey}`]);
}

/**
 * تثبيت لقطة اسم/كود اللون والخامة التاريخية داخل metadata لسطور فواتير البيع والشراء المرتبطة بالأَتواب
 * قبل تغيير تصنيف التوب أو تعديل اللون/الخامة، بحيث تبقى إعادة طباعة المستند التاريخي كما صدر تماماً.
 * لا تستبدل أي لقطة موجودة مسبقاً ولا تعدّل أي كميات أو أسعار أو قيود.
 */
export async function snapshotHistoricalInvoiceLinesForRolls(db: Db, companyId: string, rollIds: string[]): Promise<{ salesLines: number; purchaseLines: number }> {
  const ids = [...new Set(rollIds.filter(Boolean))];
  if (!ids.length) return { salesLines: 0, purchaseLines: 0 };
  const s = await db.query(
    `UPDATE sales_invoice_lines sil
        SET metadata = jsonb_strip_nulls(
              jsonb_build_object(
                'colorName', NULLIF(btrim(COALESCE(NULLIF(fc.name_ar, ''), fc.name_tr, '')), ''),
                'colorCode', NULLIF(btrim(COALESCE(fc.color_code, fc.supplier_color_code, '')), ''),
                'materialName', NULLIF(btrim(fi.name), ''),
                'designCode', NULLIF(btrim(${commercialItemCodeSql('fi')}), ''),
                'taxonomySnapshotAt', now()::text
              )
            ) || COALESCE(sil.metadata, '{}'::jsonb)
       FROM fabric_rolls fr
       JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
      WHERE sil.company_id = $1
        AND sil.fabric_roll_id = fr.id
        AND fr.company_id = $1
        AND fr.id = ANY($2::uuid[])
        AND (
          NOT (COALESCE(sil.metadata, '{}'::jsonb) ? 'colorCode')
          OR NOT (COALESCE(sil.metadata, '{}'::jsonb) ? 'colorName')
          OR NULLIF(btrim(COALESCE(sil.metadata->>'colorCode', '')), '') IS NULL
          OR NULLIF(btrim(COALESCE(sil.metadata->>'colorName', '')), '') IS NULL
        )`,
    [companyId, ids],
  );
  const p = await db.query(
    `UPDATE purchase_invoice_lines pil
        SET metadata = jsonb_strip_nulls(
              jsonb_build_object(
                'colorName', NULLIF(btrim(COALESCE(NULLIF(fc.name_ar, ''), fc.name_tr, '')), ''),
                'colorCode', NULLIF(btrim(COALESCE(fc.color_code, fc.supplier_color_code, '')), ''),
                'materialName', NULLIF(btrim(fi.name), ''),
                'designCode', NULLIF(btrim(${commercialItemCodeSql('fi')}), ''),
                'taxonomySnapshotAt', now()::text
              )
            ) || COALESCE(pil.metadata, '{}'::jsonb)
       FROM fabric_rolls fr
       JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
      WHERE pil.company_id = $1
        AND pil.fabric_roll_id = fr.id
        AND fr.company_id = $1
        AND fr.id = ANY($2::uuid[])
        AND (
          NOT (COALESCE(pil.metadata, '{}'::jsonb) ? 'colorCode')
          OR NOT (COALESCE(pil.metadata, '{}'::jsonb) ? 'colorName')
          OR NULLIF(btrim(COALESCE(pil.metadata->>'colorCode', '')), '') IS NULL
          OR NULLIF(btrim(COALESCE(pil.metadata->>'colorName', '')), '') IS NULL
        )`,
    [companyId, ids],
  );
  return { salesLines: s.rowCount ?? 0, purchaseLines: p.rowCount ?? 0 };
}

export async function snapshotHistoricalInvoiceLinesForColor(db: Db, companyId: string, colorId: string) {
  const r = await db.query(
    `SELECT id FROM fabric_rolls WHERE company_id=$1 AND color_id=$2`,
    [companyId, colorId],
  );
  return snapshotHistoricalInvoiceLinesForRolls(db, companyId, r.rows.map((x) => x.id));
}

export async function snapshotHistoricalInvoiceLinesForItem(db: Db, companyId: string, itemId: string) {
  const r = await db.query(
    `SELECT id FROM fabric_rolls WHERE company_id=$1 AND item_id=$2`,
    [companyId, itemId],
  );
  return snapshotHistoricalInvoiceLinesForRolls(db, companyId, r.rows.map((x) => x.id));
}

export type SharedColorItem = {
  itemId: string;
  name: string;
  code: string;
  stage: string | null;
  rolls: number;
  variants: number;
  cartelaColors: number;
  otherCompany: boolean;
};

/** كل الخامات التي تشير إلى سجل اللون نفسه (أتواب / متغيرات / كارتيلات) داخل الشركة أو خارجها. */
export async function listColorSharingItems(db: Db, companyId: string, colorId: string): Promise<SharedColorItem[]> {
  const r = await db.query(
    `WITH refs AS (
       SELECT r.item_id, r.company_id, 1 AS is_roll, 0 AS is_var, 0 AS is_cc
         FROM fabric_rolls r WHERE r.color_id = $2
       UNION ALL
       SELECT v.item_id, v.company_id, 0, 1, 0
         FROM fabric_item_variants v WHERE v.color_id = $2 AND v.is_active
       UNION ALL
       SELECT cl.fabric_item_id AS item_id, c.company_id, 0, 0, 1
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
        WHERE c.fabric_color_id = $2 AND cl.fabric_item_id IS NOT NULL
     )
     SELECT ref.item_id,
            COALESCE(fi.name, '') AS name,
            COALESCE(${commercialItemCodeSql('fi')}, '') AS code,
            fi.fabric_stage AS stage,
            sum(ref.is_roll)::int AS rolls,
            sum(ref.is_var)::int AS variants,
            sum(ref.is_cc)::int AS cartela_colors,
            bool_or(ref.company_id <> $1) AS other_company
       FROM refs ref
       LEFT JOIN fabric_items fi ON fi.id = ref.item_id
      GROUP BY ref.item_id, fi.name, fi.supplier_code, fi.internal_code, fi.fabric_stage
      ORDER BY other_company DESC, rolls DESC, name`,
    [companyId, colorId],
  );
  return r.rows.map((x) => ({
    itemId: x.item_id,
    name: x.name,
    code: x.code,
    stage: x.stage,
    rolls: x.rolls,
    variants: x.variants,
    cartelaColors: x.cartela_colors,
    otherCompany: x.other_company,
  }));
}

export async function checkColorSharedAcrossItems(
  db: Db,
  companyId: string,
  colorId: string,
): Promise<{
  isShared: boolean;
  isGlobal: boolean;
  unlinkedCc: number;
  sharing: SharedColorItem[];
  sameCoItems: SharedColorItem[];
  names: string;
}> {
  const colorMeta = (await db.query(`SELECT company_id FROM fabric_colors WHERE id=$1`, [colorId])).rows[0] as
    | { company_id: string | null }
    | undefined;
  const isGlobal = colorMeta?.company_id === null;
  const unlinkedCc = Number(
    (
      await db.query(
        `SELECT count(*)::text n FROM cartela_label_colors c
           JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
          WHERE c.company_id=$1 AND c.fabric_color_id=$2 AND cl.fabric_item_id IS NULL`,
        [companyId, colorId],
      )
    ).rows[0]?.n ?? 0,
  );
  const sharing = await listColorSharingItems(db, companyId, colorId);
  const sameCoItems = sharing.filter((x) => !x.otherCompany);
  const isShared = isGlobal || unlinkedCc > 0 || sharing.some((x) => x.otherCompany) || sameCoItems.length > 1;
  const names = sameCoItems.map((x) => `${x.name}${x.code ? ` (${x.code})` : ''} — ${x.rolls} توب`).join('، ');
  return { isShared, isGlobal, unlinkedCc, sharing, sameCoItems, names };
}

export async function checkColorActiveUsage(db: Db, companyId: string, colorId: string): Promise<{ used: boolean; rolls: number; activeVariants: number; cartelaColors: number; blockers: string[] }> {
  const r = await db.query(
    `SELECT (SELECT count(*) FROM fabric_rolls WHERE company_id=$1 AND color_id=$2 AND status NOT IN ('SOLD','INACTIVE','DELETED'))::text AS rolls,
            (SELECT count(*) FROM fabric_item_variants WHERE company_id=$1 AND color_id=$2 AND is_active)::text AS vars,
            (SELECT count(*) FROM cartela_label_colors WHERE company_id=$1 AND fabric_color_id=$2)::text AS ccs`,
    [companyId, colorId],
  );
  const rolls = Number(r.rows[0]?.rolls ?? 0);
  const activeVariants = Number(r.rows[0]?.vars ?? 0);
  const cartelaColors = Number(r.rows[0]?.ccs ?? 0);
  const blockers: string[] = [];
  if (rolls > 0) blockers.push(`${rolls} توباً فعالاً مرتبطاً بهذا اللون`);
  if (activeVariants > 0) blockers.push(`${activeVariants} تعريف خامة-لون فعال`);
  if (cartelaColors > 0) blockers.push(`${cartelaColors} لون كارتيلة مرتبط به`);
  return { used: blockers.length > 0, rolls, activeVariants, cartelaColors, blockers };
}

export async function checkItemActiveUsage(db: Db, companyId: string, itemId: string): Promise<{ used: boolean; rolls: number; cartelas: number; blockers: string[] }> {
  const r = await db.query(
    `SELECT (SELECT count(*) FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND status NOT IN ('SOLD','INACTIVE','DELETED'))::text AS rolls,
            (SELECT count(*) FROM cartela_labels WHERE company_id=$1 AND fabric_item_id=$2)::text AS cartelas`,
    [companyId, itemId],
  );
  const rolls = Number(r.rows[0]?.rolls ?? 0);
  const cartelas = Number(r.rows[0]?.cartelas ?? 0);
  const blockers: string[] = [];
  if (rolls > 0) blockers.push(`${rolls} توباً فعالاً مرتبطاً بهذه الخامة`);
  if (cartelas > 0) blockers.push(`${cartelas} كارتيلة مرتبطة بهذه الخامة`);
  return { used: blockers.length > 0, rolls, cartelas, blockers };
}

type CatNode = { id: string; parent_id: string | null; name: string; code: string; is_active: boolean; fabric_stage: string | null };

/**
 * فحص ارتباطات عقدة شجرة تصنيف وفروعها باستخدام code || name للمستويين 2 (الدسان) و4 (كود اللون)
 * ومعالجة المرحلة (خام/جاهز) وفحص الأتواب والخامات وألوان الكارتيلات المرتبطة.
 */
export async function checkCategoryActiveUsage(
  db: Db,
  companyId: string,
  categoryId: string,
  opts: { activeRollsOnly?: boolean } = {},
): Promise<{ used: boolean; linkedItems: number; rolls: number; cartelaColors: number; blockers: string[]; nodes: CatNode[]; chainOf: (n: CatNode) => CatNode[] }> {
  const all = (await db.query(
    `SELECT id, parent_id, name, code, is_active, fabric_stage FROM fabric_categories WHERE company_id=$1`,
    [companyId],
  )).rows;
  const byId = new Map(all.map((n) => [n.id, n]));
  const node = byId.get(categoryId);
  const chainOf = (n: CatNode): CatNode[] => {
    const c: CatNode[] = [];
    let cur: CatNode | undefined = n;
    while (cur) { c.unshift(cur); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined; }
    return c;
  };
  if (!node) return { used: false, linkedItems: 0, rolls: 0, cartelaColors: 0, blockers: [], nodes: [], chainOf };
  const kids = new Map<string, CatNode[]>();
  for (const n of all) if (n.parent_id) kids.set(n.parent_id, [...(kids.get(n.parent_id) ?? []), n]);
  const subtree = (id: string): CatNode[] => [byId.get(id)!, ...(kids.get(id) ?? []).flatMap((x) => subtree(x.id))];
  const nodes = subtree(categoryId);
  const nodeIds = nodes.map((n) => n.id);

  const itemsRes = await db.query(
    `SELECT count(*)::text n FROM fabric_items WHERE company_id=$1 AND category_id = ANY($2::uuid[]) AND (NOT $3::boolean OR is_active)`,
    [companyId, nodeIds, !!opts.activeRollsOnly],
  );
  const linkedItems = Number(itemsRes.rows[0]?.n ?? 0);

  let maxRolls = 0;
  let maxCartela = 0;
  const blockers: string[] = [];
  if (linkedItems > 0) blockers.push(`${linkedItems} خامة مرتبطة بهذا التصنيف أو فروعه`);

  for (const n of nodes) {
    const chain = chainOf(n);
    const label = chain.map((x) => x.name || x.code).filter(Boolean).join(' ← ');
    const stage = n.fabric_stage ?? chain.find((x) => x.fabric_stage)?.fabric_stage ?? null;
    const conds: string[] = ['r.company_id=$1', 'lower(btrim(i.name))=$2'];
    const params: unknown[] = [companyId, norm(chain[0].name || chain[0].code)];
    if (opts.activeRollsOnly) conds.push(`r.status NOT IN ('SOLD','INACTIVE','DELETED')`);
    if (stage === 'RAW') conds.push(`i.fabric_stage = 'RAW'`);
    else if (stage === 'FINISHED') conds.push(`i.fabric_stage IS DISTINCT FROM 'RAW'`);

    if (chain[1]) {
      const dsan = norm(chain[1].code || chain[1].name);
      if (dsan) {
        params.push(dsan);
        const p = `$${params.length}`;
        conds.push(`(lower(btrim(${commercialItemCodeSql('i')}))=${p} OR lower(btrim(coalesce(i.supplier_code,'')))=${p} OR lower(btrim(coalesce(i.internal_code,'')))=${p} OR lower(btrim(coalesce(i.internal_code,''))) LIKE '%-'||${p})`);
      }
    }
    if (chain[2]) {
      const cname = norm(chain[2].name || chain[2].code);
      if (cname) {
        params.push(cname);
        const p = `$${params.length}`;
        conds.push(`(lower(btrim(coalesce(c.name_ar,'')))=${p} OR lower(btrim(coalesce(c.name_tr,'')))=${p})`);
      }
    }
    if (chain[3]) {
      const ccode = norm(chain[3].code || chain[3].name);
      if (ccode) {
        params.push(ccode);
        const p = `$${params.length}`;
        conds.push(`(lower(btrim(coalesce(c.color_code,'')))=${p} OR lower(btrim(coalesce(c.supplier_color_code,'')))=${p})`);
      }
    }
    const rUsed = Number((await db.query(
      `SELECT count(*)::text n FROM fabric_rolls r JOIN fabric_items i ON i.id=r.item_id AND i.company_id=r.company_id LEFT JOIN fabric_colors c ON c.id=r.color_id WHERE ${conds.join(' AND ')}`,
      params,
    )).rows[0]?.n ?? 0);
    if (rUsed > maxRolls) maxRolls = rUsed;
    if (rUsed > 0) blockers.push(`${rUsed} توب مرتبط بمسار «${label}»`);

    // فحص ألوان الكارتيلات المرتبطة (للجاهز فقط أو غير المحدد)
    if (stage !== 'RAW' && chain[1]) {
      const ccConds: string[] = ['cl.company_id=$1', 'fi.id IS NOT NULL', 'lower(btrim(fi.name))=$2'];
      const ccParams: unknown[] = [companyId, norm(chain[0].name || chain[0].code)];
      const dsan = norm(chain[1].code || chain[1].name);
      if (dsan) {
        ccParams.push(dsan);
        const p = `$${ccParams.length}`;
        ccConds.push(`(lower(btrim(${commercialItemCodeSql('fi')}))=${p} OR lower(btrim(coalesce(fi.supplier_code,'')))=${p} OR lower(btrim(coalesce(fi.internal_code,'')))=${p})`);
      }
      if (chain[2]) {
        const cname = norm(chain[2].name || chain[2].code);
        if (cname) { ccParams.push(cname); ccConds.push(`lower(btrim(coalesce(kc.name_ar,'')))=$${ccParams.length}`); }
      }
      if (chain[3]) {
        const ccode = norm(chain[3].code || chain[3].name);
        if (ccode) { ccParams.push(ccode); ccConds.push(`lower(btrim(coalesce(kc.color_code,'')))=$${ccParams.length}`); }
      }
      const ccUsed = Number((await db.query(
        `SELECT count(*)::text n FROM cartela_label_colors kc JOIN cartela_labels cl ON cl.id=kc.cartela_label_id AND cl.company_id=kc.company_id JOIN fabric_items fi ON fi.id=cl.fabric_item_id AND fi.company_id=cl.company_id WHERE ${ccConds.join(' AND ')}`,
        ccParams,
      )).rows[0]?.n ?? 0);
      if (ccUsed > maxCartela) maxCartela = ccUsed;
      if (ccUsed > 0) blockers.push(`${ccUsed} لون كارتيلة مرتبط بمسار «${label}»`);
    }
  }
  return { used: blockers.length > 0, linkedItems, rolls: maxRolls, cartelaColors: maxCartela, blockers: [...new Set(blockers)], nodes, chainOf };
}

/** تشغيل بلوك مع تفعيل app.taxonomy_bulk مؤقتاً ثم إعادته إلى off دائماً. */
export async function withScopedBulkGuard<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  await db.query(`SELECT set_config('app.taxonomy_bulk', 'on', true)`);
  try {
    const out = await fn();
    await db.query(`SELECT set_config('app.taxonomy_bulk', 'off', true)`);
    return out;
  } catch (e) {
    // لا ننفّذ set_config فوق معاملة متوقفة (25P02) حتى لا يُخفي الخطأ الأصلي
    throw e;
  }
}
