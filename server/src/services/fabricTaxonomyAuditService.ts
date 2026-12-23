/** تدقيق شجرة التصنيفات (قراءة فقط): خامة ← كود ← لون ← كود لون. */
import { getPool } from '../db/pool.js';
import { normText, normCode } from './fabricImportAuditCore.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export type FindingKind =
  | 'ITEM_SAME_NAME_CODE'      // اسم وكود متطابقان (بعد التوحيد) — مرشح دمج
  | 'ITEM_SAME_NAME_DIFF_CODE' // نفس الاسم بأكواد مختلفة
  | 'ITEM_PREFIX_CODE'         // كودان أحدهما لاحقة/بادئة للآخر (1300 / 261300) — قرار بشري
  | 'ITEM_FORMAT_ONLY_CODE'    // CLO1 مقابل CLO-1 — ليس دليل تطابق تلقائي
  | 'ITEM_SIMILAR_NAME'        // أسماء متقاربة إملائياً
  | 'COLOR_MULTI_CODES'        // لون واحد بعدة أكواد داخل خامة
  | 'CODE_MULTI_COLORS'        // كود لون واحد لألوان مختلفة داخل خامة
  | 'UNUSED_ITEM' | 'UNUSED_COLOR';

export interface Finding {
  kind: FindingKind;
  severity: 'info' | 'review' | 'conflict';
  itemIds: string[];
  colorIds: string[];
  message: string;
  rolls: number;
}

const stripFmt = (v: string) => normCode(v).replace(/[^a-z0-9؀-ۿ]/g, '');
const stripName = (v: string) => normText(v).replace(/[^a-z0-9؀-ۿ]/g, '');

/** مسافة تحرير ≤ 1 (استبدال/إضافة/حذف حرف واحد) */
function lev1(a: string, b: string) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}

export async function runTaxonomyAudit(companyId: string, db: Db = getPool() as unknown as Db) {
  const items = (await db.query(
    `SELECT fi.id, fi.name, fi.internal_code, fi.supplier_code, fi.is_active,
            COALESCE(count(r.id),0)::int AS rolls
       FROM fabric_items fi LEFT JOIN fabric_rolls r ON r.item_id=fi.id AND r.company_id=fi.company_id
      WHERE fi.company_id=$1 GROUP BY fi.id`, [companyId])).rows;
  const combos = (await db.query(
    `SELECT r.item_id, r.color_id, count(*)::int AS rolls,
            fc.name_ar, fc.name_tr, fc.color_code, fc.supplier_color_code, fc.is_active
       FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id
      WHERE r.company_id=$1 GROUP BY r.item_id, r.color_id, fc.id`, [companyId])).rows;
  const colorsAll = (await db.query(
    `SELECT fc.id, fc.name_ar, fc.color_code, fc.is_active, count(r.id)::int AS rolls
       FROM fabric_colors fc LEFT JOIN fabric_rolls r ON r.color_id=fc.id AND r.company_id=$1
      WHERE fc.company_id=$1 GROUP BY fc.id`, [companyId])).rows;

  const out: Finding[] = [];
  const code = (i: any) => i.supplier_code || (/^(IMP|AUTO)-/i.test(String(i.internal_code)) ? '' : i.internal_code);
  const active = items.filter((i) => i.is_active !== false);

  for (let a = 0; a < active.length; a++) for (let b = a + 1; b < active.length; b++) {
    const x = active[a], y = active[b];
    const rolls = x.rolls + y.rolls;
    const nx = normText(x.name), ny = normText(y.name);
    const cx = normCode(code(x)), cy = normCode(code(y));
    if (nx === ny) {
      if (cx === cy) out.push({ kind: 'ITEM_SAME_NAME_CODE', severity: 'conflict', itemIds: [x.id, y.id], colorIds: [], rolls, message: `خامتان متطابقتان اسماً وكوداً: ${x.name} / ${code(x)}` });
      else if (stripFmt(code(x)) === stripFmt(code(y))) out.push({ kind: 'ITEM_FORMAT_ONLY_CODE', severity: 'review', itemIds: [x.id, y.id], colorIds: [], rolls, message: `اختلاف تنسيق فقط في الكود (${code(x)} / ${code(y)}) للخامة ${x.name} — ليس دليل تطابق` });
      else if (cx && cy && (cx.endsWith(cy) || cy.endsWith(cx))) out.push({ kind: 'ITEM_PREFIX_CODE', severity: 'review', itemIds: [x.id, y.id], colorIds: [], rolls, message: `كودان متداخلان (${code(x)} / ${code(y)}) للخامة ${x.name} — يلزم قرار` });
      else out.push({ kind: 'ITEM_SAME_NAME_DIFF_CODE', severity: 'review', itemIds: [x.id, y.id], colorIds: [], rolls, message: `نفس الاسم ${x.name} بكودين مختلفين (${code(x)} / ${code(y)})` });
    } else if (cx === cy || stripFmt(code(x)) === stripFmt(code(y))) {
      const sx = stripName(x.name), sy = stripName(y.name);
      if (sx === sy || (sx.length > 4 && lev1(sx, sy)) || sx.startsWith(sy) || sy.startsWith(sx)) {
        out.push({ kind: 'ITEM_SIMILAR_NAME', severity: 'review', itemIds: [x.id, y.id], colorIds: [], rolls, message: `اسمان متقاربان بنفس الكود ${code(x)}: «${x.name}» / «${y.name}»` });
      }
    }
  }

  // ألوان داخل كل خامة
  const byItem = new Map<string, any[]>();
  for (const c of combos) { if (!byItem.has(c.item_id)) byItem.set(c.item_id, []); byItem.get(c.item_id)!.push(c); }
  const itemName = new Map(items.map((i) => [i.id, i.name]));
  for (const [itemId, list] of byItem) {
    const byName = new Map<string, any[]>(), byCode = new Map<string, any[]>();
    for (const c of list) {
      const n = normText(c.name_ar || c.name_tr), k = normCode(c.color_code || c.supplier_color_code);
      if (n) { if (!byName.has(n)) byName.set(n, []); byName.get(n)!.push(c); }
      if (k) { if (!byCode.has(k)) byCode.set(k, []); byCode.get(k)!.push(c); }
    }
    for (const [n, g] of byName) {
      const codes = [...new Set(g.map((c) => normCode(c.color_code || c.supplier_color_code)).filter(Boolean))].sort((a, b) => compareColorCodes(a, b, 'asc'));
      if (codes.length > 1) out.push({ kind: 'COLOR_MULTI_CODES', severity: 'conflict', itemIds: [itemId], colorIds: g.map((c) => c.color_id), rolls: g.reduce((s, c) => s + c.rolls, 0),
        message: `${itemName.get(itemId)}: اللون «${n}» بأكواد متعددة (${codes.join('، ')})` });
    }
    for (const [k, g] of byCode) {
      const names = new Set(g.map((c) => normText(c.name_ar || c.name_tr)).filter(Boolean));
      if (names.size > 1) out.push({ kind: 'CODE_MULTI_COLORS', severity: 'conflict', itemIds: [itemId], colorIds: g.map((c) => c.color_id), rolls: g.reduce((s, c) => s + c.rolls, 0),
        message: `${itemName.get(itemId)}: الكود «${k}» لألوان مختلفة (${[...names].join('، ')})` });
    }
  }
  for (const i of items) if (i.is_active !== false && i.rolls === 0) out.push({ kind: 'UNUSED_ITEM', severity: 'info', itemIds: [i.id], colorIds: [], rolls: 0, message: `خامة بلا أتواب: ${i.name} / ${code(i)}` });
  for (const c of colorsAll) if (c.is_active !== false && c.rolls === 0) out.push({ kind: 'UNUSED_COLOR', severity: 'info', itemIds: [], colorIds: [c.id], rolls: 0, message: `لون بلا أتواب: ${c.name_ar || ''} / ${c.color_code || ''}` });

  const counts: Record<string, number> = {};
  for (const f of out) counts[f.kind] = (counts[f.kind] || 0) + 1;
  return { findings: out, counts, items: items.length, colors: colorsAll.length };
}

/** شجرة بالأعداد والمجاميع: خامة ← ألوان (مع كود اللون) */
/** تبويب المرحلة: الخامة تنتمي لمرحلة إن حُدِّدت لها، وإلا بحسب مستودعات أتوابها (دون تعديل أي بيانات). */
export const itemStageFilter = (alias: string, p: number) => `($${p}::text IS NULL OR ${alias}.fabric_stage = $${p}::text OR (${alias}.fabric_stage IS NULL AND EXISTS (
  SELECT 1 FROM fabric_rolls sr JOIN warehouses sw ON sw.id = sr.warehouse_id WHERE sr.item_id = ${alias}.id AND sw.fabric_stage = $${p}::text)))`;

export interface TaxonomyTreeOptions {
  itemId?: string | null;
  itemIds?: string[] | null;
  includeEmptyColors?: boolean;
}

const sortTreeRows = (rows: any[]) =>
  rows.sort((a, b) =>
    String(a.item_name ?? '').localeCompare(String(b.item_name ?? ''), 'ar', { numeric: true, sensitivity: 'base' })
    || String(a.item_id ?? '').localeCompare(String(b.item_id ?? ''), 'en')
    || compareColorCodes(a.color_code || a.supplier_color_code || '', b.color_code || b.supplier_color_code || '', 'asc')
    || compareColorNames(a.name_ar || a.name_tr || '', b.name_ar || b.name_tr || '')
    || String(a.color_id ?? a.category_l4_id ?? a.category_l3_id ?? '').localeCompare(String(b.color_id ?? b.category_l4_id ?? b.category_l3_id ?? ''), 'en'));

export async function loadTaxonomyTree(
  companyId: string,
  db: Db = getPool() as unknown as Db,
  stage: 'RAW' | 'FINISHED' | null = null,
  opts: TaxonomyTreeOptions = {},
) {
  const scopedIds = opts.itemIds?.length ? [...new Set(opts.itemIds)] : opts.itemId ? [opts.itemId] : null;
  const includeEmpty = Boolean(opts.includeEmptyColors || scopedIds);
  const params: unknown[] = [companyId, stage];
  let itemWhere = `fi.company_id=$1 AND ${itemStageFilter('fi', 2)}`;
  if (scopedIds) {
    params.push(scopedIds);
    itemWhere = `fi.company_id=$1 AND ($2::text IS NULL OR true) AND fi.id = ANY($3::uuid[])`;
  }
  const r = await db.query(
    `SELECT fi.id AS item_id, fi.name AS item_name, fi.internal_code, fi.supplier_code, fi.is_active AS item_active, fi.fabric_stage,
            (SELECT o.summary->>'targetId' FROM taxonomy_operations o WHERE o.company_id=fi.company_id AND o.status='APPLIED' AND o.op_type='MERGE_ITEM' AND o.summary->>'sourceId'=fi.id::text ORDER BY o.created_at DESC LIMIT 1) AS merged_into,
            count(r.id) FILTER (WHERE r.status='RESERVED')::int AS reserved,
            fc.id AS color_id, fc.name_ar, fc.name_tr, fc.color_code, fc.supplier_color_code, fc.is_active AS color_active,
            count(r.id)::int AS rolls, COALESCE(sum(CASE WHEN r.entry_basis='WEIGHT' THEN 0 ELSE r.length_m END),0)::float AS meters, COALESCE(sum(CASE WHEN r.entry_basis='WEIGHT' THEN r.length_m ELSE 0 END),0)::float AS kg,
            CASE WHEN fc.id IS NULL THEN NULL ELSE 'ROLL' END AS source,
            NULL::uuid AS category_l3_id, NULL::uuid AS category_l4_id, NULL::boolean AS category_active
       FROM fabric_items fi
       LEFT JOIN fabric_rolls r ON r.item_id=fi.id AND r.company_id=fi.company_id AND r.status<>'INACTIVE'
       LEFT JOIN fabric_colors fc ON fc.id=r.color_id
      WHERE ${itemWhere}
      GROUP BY fi.id, fc.id`, params);

  if (!includeEmpty || !scopedIds) return sortTreeRows(r.rows);

  const out: any[] = [...r.rows];
  const seenColorByItem = new Set<string>();
  const seenKeyByItem = new Set<string>();
  const itemMeta = new Map<string, any>();
  for (const row of r.rows) {
    itemMeta.set(row.item_id, row);
    if (row.color_id) {
      seenColorByItem.add(`${row.item_id}|${row.color_id}`);
      const nm = normText(row.name_ar || row.name_tr || '');
      const cd = normCode(row.color_code || row.supplier_color_code || '');
      if (nm || cd) seenKeyByItem.add(`${row.item_id}|${nm}|${cd}`);
    }
  }

  // 1) تعريفات الألوان المرتبطة بالخامة نفسها في fabric_item_variants حتى لو بلا أتواب (0 رصيد)
  const varRows = await db.query(
    `SELECT fi.id AS item_id, fi.name AS item_name, fi.internal_code, fi.supplier_code, fi.is_active AS item_active, fi.fabric_stage,
            (SELECT o.summary->>'targetId' FROM taxonomy_operations o WHERE o.company_id=fi.company_id AND o.status='APPLIED' AND o.op_type='MERGE_ITEM' AND o.summary->>'sourceId'=fi.id::text ORDER BY o.created_at DESC LIMIT 1) AS merged_into,
            fc.id AS color_id, fc.name_ar, fc.name_tr, fc.color_code, fc.supplier_color_code, fc.is_active AS color_active,
            bool_or(fiv.is_active) AS variant_active
       FROM fabric_items fi
       JOIN fabric_item_variants fiv ON fiv.item_id = fi.id AND fiv.company_id = fi.company_id
       JOIN fabric_colors fc ON fc.id = fiv.color_id AND (fc.company_id = fi.company_id OR fc.company_id IS NULL)
      WHERE fi.company_id=$1 AND fi.id = ANY($2::uuid[])
      GROUP BY fi.id, fc.id`, [companyId, scopedIds]);
  for (const v of varRows.rows) {
    itemMeta.set(v.item_id, itemMeta.get(v.item_id) ?? v);
    const ck = `${v.item_id}|${v.color_id}`;
    if (seenColorByItem.has(ck)) continue;
    seenColorByItem.add(ck);
    const nm = normText(v.name_ar || v.name_tr || '');
    const cd = normCode(v.color_code || v.supplier_color_code || '');
    if (nm || cd) seenKeyByItem.add(`${v.item_id}|${nm}|${cd}`);
    out.push({
      ...v,
      reserved: 0, rolls: 0, meters: 0, kg: 0,
      source: 'VARIANT',
      category_l3_id: null, category_l4_id: null, category_active: null,
    });
  }

  // 2) عقد شجرة التصنيفات (المستوى 3 و4) المطابقة لاسم الخامة + كود الدسان التجاري + المرحلة، حتى لو بلا رصيد ولا variant
  const catRows = await db.query(
    `SELECT fi.id AS item_id, c3.id AS category_l3_id, c3.name AS tree_color_name, c3.is_active AS c3_active,
            c4.id AS category_l4_id, c4.code AS tree_color_code, c4.is_active AS c4_active,
            fc_match.id AS color_id, fc_match.name_ar AS fc_name_ar, fc_match.name_tr AS fc_name_tr,
            fc_match.color_code AS fc_color_code, fc_match.supplier_color_code AS fc_supplier_code, fc_match.is_active AS fc_active
       FROM fabric_items fi
       JOIN fabric_categories c1 ON c1.company_id = fi.company_id AND c1.parent_id IS NULL
         AND lower(btrim(c1.name)) = lower(btrim(fi.name)) AND c1.name !~* '^(IMP|AUTO)-'
       JOIN fabric_categories c2 ON c2.company_id = fi.company_id AND c2.parent_id = c1.id
         AND lower(btrim(c2.code)) = lower(${commercialItemCodeSql('fi')}) AND ${commercialItemCodeSql('fi')} <> ''
         AND c2.code !~* '^(IMP|AUTO)-'
       JOIN fabric_categories c3 ON c3.company_id = fi.company_id AND c3.parent_id = c2.id
       LEFT JOIN fabric_categories c4 ON c4.company_id = fi.company_id AND c4.parent_id = c3.id
       LEFT JOIN LATERAL (
         SELECT fc.id, fc.name_ar, fc.name_tr, fc.color_code, fc.supplier_color_code, fc.is_active
           FROM fabric_colors fc
          WHERE (fc.company_id = fi.company_id OR fc.company_id IS NULL)
            AND lower(btrim(COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, ''))) = lower(btrim(c3.name))
            AND (
              (c4.id IS NOT NULL AND lower(btrim(COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, ''))) = lower(btrim(c4.code)))
              OR (c4.id IS NULL AND btrim(COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '')) = '')
            )
          ORDER BY fc.is_active DESC, (fc.company_id = fi.company_id) DESC
          LIMIT 1
       ) fc_match ON true
      WHERE fi.company_id = $1 AND fi.id = ANY($2::uuid[])
        AND (
          (fi.fabric_stage = 'RAW' AND COALESCE(c2.fabric_stage, c1.fabric_stage) = 'RAW')
          OR (fi.fabric_stage IS DISTINCT FROM 'RAW' AND COALESCE(c2.fabric_stage, c1.fabric_stage) IS DISTINCT FROM 'RAW' AND c1.name !~* '-RAW$')
        )
        AND c3.name !~* '^(IMP|AUTO)-'
        AND (c4.id IS NULL OR c4.code !~* '^(IMP|AUTO)-')`, [companyId, scopedIds]);
  for (const c of catRows.rows) {
    const meta = itemMeta.get(c.item_id);
    if (!meta) continue;
    const nm = normText(c.tree_color_name || '');
    const cd = normCode(c.tree_color_code || '');
    const kk = `${c.item_id}|${nm}|${cd}`;
    if (seenKeyByItem.has(kk)) continue;
    if (c.color_id && seenColorByItem.has(`${c.item_id}|${c.color_id}`)) continue;
    seenKeyByItem.add(kk);
    if (c.color_id) seenColorByItem.add(`${c.item_id}|${c.color_id}`);
    out.push({
      item_id: meta.item_id, item_name: meta.item_name, internal_code: meta.internal_code, supplier_code: meta.supplier_code,
      item_active: meta.item_active, fabric_stage: meta.fabric_stage, merged_into: meta.merged_into,
      reserved: 0, rolls: 0, meters: 0, kg: 0,
      color_id: c.color_id ?? null,
      name_ar: c.fc_name_ar || c.tree_color_name,
      name_tr: c.fc_name_tr || null,
      color_code: c.fc_color_code || c.tree_color_code || '',
      supplier_color_code: c.fc_supplier_code || null,
      color_active: c.fc_active ?? null,
      source: 'CATEGORY',
      category_l3_id: c.category_l3_id,
      category_l4_id: c.category_l4_id ?? null,
      category_active: Boolean(c.c3_active) && (c.category_l4_id ? Boolean(c.c4_active) : true),
    });
  }

  return sortTreeRows(out);
}
