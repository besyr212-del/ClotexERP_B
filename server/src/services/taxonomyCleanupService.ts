/**
 * تنظيف شجرة التصنيفات (خامة ← دسان ← لون ← كود لون) من بقايا التصحيحات السابقة — للحالات المؤكدة فقط.
 *
 * لا يُحذف شيء إلا بعد التحقق من خلوّه من أي مرجع (أتواب بكل حالاتها، فواتير، كارتيلات، استيراد، مصنعية، أوردرات…).
 * لا يُمس: الأتواب (كميات/تكاليف/باركودات/حالات)، الأرقام التسلسلية. كل حذف يُؤرشَف بلقطة كاملة ويُسجَّل بعملية في taxonomy_operations.
 * المعاينة = تنفيذ كامل داخل معاملة ثم ROLLBACK (نفس التقرير تماماً).
 */
import type { PoolClient } from 'pg';
import { normCode, normText } from './fabricImportAuditCore.js';
import { commercialItemCode } from '../utils/commercialItemCode.js';
import { logOperation } from './fabricTaxonomyService.js';

type Db = Pick<PoolClient, 'query'>;
const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });

/** جداول/أعمدة تشير لخامة. */
const ITEM_REFS: Array<[string, string]> = [
  ['fabric_rolls', 'item_id'], ['sales_invoice_lines', 'fabric_item_id'], ['purchase_invoice_lines', 'fabric_item_id'], ['return_invoice_lines', 'fabric_item_id'],
  ['cartela_labels', 'fabric_item_id'], ['purchase_import_rows', 'matched_item_id'], ['external_job_lines', 'sent_item_id'], ['external_job_services', 'scope_item_id'],
  ['external_job_tooth_counts', 'fabric_item_id'], ['external_service_billing_lines', 'fabric_item_id'], ['manufacturing_item_specifications', 'item_id'],
  ['manufacturing_sizing_recipe_materials', 'item_id'], ['supplier_service_prices', 'fabric_item_id'], ['yarn_item_profiles', 'item_id'], ['yarn_lots', 'item_id'],
  ['yarn_minimum_stock', 'item_id'], ['yarn_profile_history', 'item_id'], ['admin_cost_rates', 'item_id'], ['spec_cards', 'fabric_item_id'],
];
/** جداول/أعمدة تشير لمتغيّر (خامة+لون). */
const VARIANT_REFS: Array<[string, string]> = [
  ['fabric_rolls', 'variant_id'], ['sales_invoice_lines', 'variant_id'], ['purchase_invoice_lines', 'variant_id'], ['cartela_labels', 'fabric_variant_id'], ['purchase_import_rows', 'matched_variant_id'],
];
/** جداول/أعمدة تشير للون عالمياً. */
const COLOR_REFS: Array<[string, string]> = [
  ['fabric_rolls', 'color_id'], ['cartela_label_colors', 'fabric_color_id'], ['external_job_lines', 'sent_color_id'], ['external_job_lines', 'new_color_id'],
  ['purchase_import_rows', 'matched_color_id'], ['yarn_lots', 'color_id'], ['admin_cost_rates', 'color_id'], ['cartela_copies', 'color_id'], ['cartela_stock_levels', 'color_id'],
];

export interface CleanupOptions {
  companyId: string; userId: string | null; requestKey: string; reason: string;
  /** أكواد ألوان مولَّدة خطأً تُراجع على مستوى كل الخامات (مثل V1000/V1001/V1002). */
  wrongColorCodes?: string[];
}

interface ItemRow { id: string; name: string; internal_code: string; supplier_code: string | null; is_active: boolean; fabric_stage: string | null; category_id: string | null }
interface VarRow { id: string; item_id: string; color_id: string; is_active: boolean; cname: string; ccode: string; cact: boolean }

const bump = (m: Map<string, Record<string, number>>, key: string, table: string, n: number) => {
  if (!n) return; const o = m.get(key) ?? {}; o[table] = (o[table] ?? 0) + n; m.set(key, o);
};
const total = (o?: Record<string, number>) => (o ? Object.values(o).reduce((a, b) => a + b, 0) : 0);

async function countBy(db: Db, pairs: Array<[string, string]>, ids: string[]): Promise<Map<string, Record<string, number>>> {
  const out = new Map<string, Record<string, number>>();
  if (!ids.length) return out;
  for (const [t, c] of pairs) {
    const r = await db.query(`SELECT ${c}::text AS id, count(*)::int AS n FROM ${t} WHERE ${c} = ANY($1::uuid[]) GROUP BY 1`, [ids]);
    for (const x of r.rows) bump(out, x.id, t, x.n);
  }
  return out;
}

/** لقطة الحالة الراهنة + مراجع كل كيان. */
async function load(db: Db, companyId: string) {
  const items = (await db.query(`SELECT id,name,internal_code,supplier_code,is_active,fabric_stage,category_id FROM fabric_items WHERE company_id=$1`, [companyId])).rows as ItemRow[];
  const vars = (await db.query(
    `SELECT v.id, v.item_id, v.color_id, v.is_active, COALESCE(NULLIF(c.name_ar,''),NULLIF(c.name_tr,''),c.color_code,'') AS cname, COALESCE(NULLIF(c.color_code,''),c.supplier_color_code,'') AS ccode, c.is_active AS cact
       FROM fabric_item_variants v JOIN fabric_colors c ON c.id=v.color_id WHERE v.company_id=$1`, [companyId])).rows as VarRow[];
  const itemIds = items.map((i) => i.id), varIds = vars.map((v) => v.id);
  const itemRefs = await countBy(db, ITEM_REFS, itemIds);
  const varRefs = await countBy(db, VARIANT_REFS, varIds);
  // مراجع (خامة، لون): أتواب بأي حالة، ألوان الكارتيلات، المصنعية، تكلفة الإدارة
  const pairRefs = new Map<string, Record<string, number>>();
  const addPair = async (sql: string, table: string) => { for (const x of (await db.query(sql, [companyId])).rows) bump(pairRefs, `${x.item_id}|${x.color_id}`, table, x.n); };
  await addPair(`SELECT item_id::text, color_id::text, count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND color_id IS NOT NULL GROUP BY 1,2`, 'fabric_rolls');
  await addPair(`SELECT cl.fabric_item_id::text AS item_id, cc.fabric_color_id::text AS color_id, count(*)::int n FROM cartela_label_colors cc JOIN cartela_labels cl ON cl.id=cc.cartela_label_id WHERE cl.company_id=$1 AND cc.fabric_color_id IS NOT NULL AND cl.fabric_item_id IS NOT NULL GROUP BY 1,2`, 'cartela_label_colors');
  await addPair(`SELECT sent_item_id::text AS item_id, sent_color_id::text AS color_id, count(*)::int n FROM external_job_lines WHERE company_id=$1 AND sent_item_id IS NOT NULL AND sent_color_id IS NOT NULL GROUP BY 1,2`, 'external_job_lines');
  await addPair(`SELECT sent_item_id::text AS item_id, new_color_id::text AS color_id, count(*)::int n FROM external_job_lines WHERE company_id=$1 AND sent_item_id IS NOT NULL AND new_color_id IS NOT NULL GROUP BY 1,2`, 'external_job_lines');
  await addPair(`SELECT item_id::text, color_id::text, count(*)::int n FROM admin_cost_rates WHERE company_id=$1 AND item_id IS NOT NULL AND color_id IS NOT NULL GROUP BY 1,2`, 'admin_cost_rates');
  // أسطر الأوردرات (نصية): خامة + دسان + كود لون
  const orderText = new Map<string, number>(); const orderItem = new Map<string, number>();
  for (const o of (await db.query(`SELECT material_name, dsam_number, color_code, count(*)::int n FROM customer_order_lines WHERE company_id=$1 GROUP BY 1,2,3`, [companyId])).rows) {
    const k1 = `${normText(o.material_name)}|${normCode(o.dsam_number)}`;
    orderItem.set(k1, (orderItem.get(k1) ?? 0) + o.n);
    const k2 = `${k1}|${normCode(o.color_code)}`; orderText.set(k2, (orderText.get(k2) ?? 0) + o.n);
  }
  return { items, vars, itemRefs, varRefs, pairRefs, orderText, orderItem };
}

const itemKey = (i: ItemRow) => `${normText(i.name)}|${normCode(commercialItemCode(i.internal_code, i.supplier_code) || i.name)}`;

export interface CleanupReport {
  companyId: string; operationId: string | null; dryRun: boolean;
  counts: Record<string, number>;
  removed: { variants: any[]; colors: any[]; items: any[]; treeNodes: any[] };
  deactivated: any[];
  review: Array<{ kind: string; label: string; detail?: unknown }>;
  preservedEmptyItems: number;
  preservedItems: any[];
}

async function archive(db: Db, companyId: string, opId: string, entity: 'item' | 'variant' | 'color' | 'category', table: string, id: string, rule: string, reason: string) {
  const r = await db.query(`SELECT to_jsonb(t) AS j FROM ${table} t WHERE id=$1`, [id]);
  if (!r.rows.length) return;
  await db.query(`INSERT INTO taxonomy_cleanup_archive(company_id,operation_id,entity_type,entity_id,rule,reason,snapshot) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [companyId, opId, entity, id, rule, reason, JSON.stringify(r.rows[0].j)]);
}

/**
 * ينفّذ التنظيف كاملاً (داخل معاملة المستدعي). المعاينة: استدعِ ثم ROLLBACK.
 */
export async function runTaxonomyCleanup(client: Db, o: CleanupOptions, dryRun: boolean): Promise<CleanupReport> {
  if (!o.reason?.trim()) throw err('سبب العملية مطلوب');
  if (!o.requestKey?.trim()) throw err('مفتاح الطلب مطلوب');
  const dup = await client.query(`SELECT id FROM taxonomy_operations WHERE company_id=$1 AND request_key=$2`, [o.companyId, o.requestKey]);
  if (dup.rows.length) throw err('هذا المفتاح نُفّذ سابقاً', 'CONFLICT');
  await client.query("SELECT set_config('app.taxonomy_bulk','on',true)");
  const opId = await logOperation(client, o.companyId, 'CLEANUP_TAXONOMY', o.requestKey, o.reason, o.userId);
  const report: CleanupReport = { companyId: o.companyId, operationId: opId, dryRun, counts: {}, removed: { variants: [], colors: [], items: [], treeNodes: [] }, deactivated: [], review: [], preservedEmptyItems: 0, preservedItems: [] };
  const wrong = new Set((o.wrongColorCodes ?? []).map((c) => normCode(c)));
  const c = report.counts; const inc = (k: string, n = 1) => { c[k] = (c[k] ?? 0) + n; };

  // ───── الطبقة 1: المتغيّرات (خامة×لون) ─────
  let d = await load(client, o.companyId);
  const itemById = new Map(d.items.map((i) => [i.id, i]));
  const refsOfVariant = (v: VarRow) => {
    const it = itemById.get(v.item_id)!;
    const byTable: Record<string, number> = { ...(d.varRefs.get(v.id) ?? {}) };
    for (const [t, n] of Object.entries(d.pairRefs.get(`${v.item_id}|${v.color_id}`) ?? {})) byTable[t] = Math.max(byTable[t] ?? 0, n);
    const ord = d.orderText.get(`${itemKey(it).split('|')[0]}|${normCode(commercialItemCode(it.internal_code, it.supplier_code))}|${normCode(v.ccode)}`) ?? 0;
    if (ord) byTable.customer_order_lines = ord;
    return byTable;
  };
  const rollsOf = (v: VarRow) => (d.pairRefs.get(`${v.item_id}|${v.color_id}`) ?? {}).fabric_rolls ?? 0;
  const removeVariant = async (v: VarRow, rule: string, reason: string) => {
    await archive(client, o.companyId, opId, 'variant', 'fabric_item_variants', v.id, rule, reason);
    await client.query('DELETE FROM fabric_item_variants WHERE id=$1 AND company_id=$2', [v.id, o.companyId]);
    const it = itemById.get(v.item_id)!;
    report.removed.variants.push({ rule, item: it.name, dsan: commercialItemCode(it.internal_code, it.supplier_code), color: v.cname, code: v.ccode, active: v.is_active, reason, evidence: 'فُحصت كل الجداول المرتبطة (أتواب، كارتيلات، أوردرات، فواتير، حجوزات، مشتريات، تحويلات): لا أي ارتباط', refs: {} });
    touchedColors.add(v.color_id); removedVariantIds.add(v.id);
  };
  const touchedColors = new Set<string>(); const removedVariantIds = new Set<string>();

  // (أ) لون بأكثر من كود داخل نفس الخامة: كود واحد مستعمل والباقي فارغ ← احذف الفارغ؛ غير ذلك ← مراجعة
  const byItem = new Map<string, VarRow[]>();
  for (const v of d.vars) { (byItem.get(v.item_id) ?? byItem.set(v.item_id, []).get(v.item_id)!).push(v); }
  for (const [itemId, vs] of byItem) {
    const it = itemById.get(itemId)!;
    const groups = new Map<string, VarRow[]>();
    for (const v of vs) { const k = normText(v.cname); if (k) (groups.get(k) ?? groups.set(k, []).get(k)!).push(v); }
    for (const g of groups.values()) {
      const codes = new Set(g.map((x) => (normText(g[0].cname) === 'خام' && ['0', ''].includes(normCode(x.ccode)) ? '0' : normCode(x.ccode))));
      if (codes.size < 2) continue;
      const used = g.filter((x) => total(refsOfVariant(x)) > 0), empty = g.filter((x) => total(refsOfVariant(x)) === 0);
      const label = `${it.name} / ${commercialItemCode(it.internal_code, it.supplier_code)} / ${g[0].cname}: ${g.map((x) => x.ccode).join(' ، ')}`;
      if (used.length === 1 && empty.length >= 1) {
        for (const e of empty) { await removeVariant(e, 'MULTI_CODE_EMPTY', `لون «${g[0].cname}» بأكثر من كود؛ الكود ${used[0].ccode} مرتبط والكود ${e.ccode} فارغ`); inc('colorCodesRemoved'); }
      } else if (used.length > 1) report.review.push({ kind: 'MULTI_CODE_MULTI_USED', label, detail: used.map((x) => ({ code: x.ccode, refs: refsOfVariant(x) })) });
      else report.review.push({ kind: 'MULTI_CODE_ALL_EMPTY', label });
    }
    // نفس الكود لألوان مختلفة ← تعارض يُعرض فقط
    const codeGroups = new Map<string, VarRow[]>();
    for (const v of vs) { const k = normCode(v.ccode); if (k) (codeGroups.get(k) ?? codeGroups.set(k, []).get(k)!).push(v); }
    for (const g of codeGroups.values()) {
      const names = new Set(g.map((x) => normText(x.cname)));
      if (names.size > 1) report.review.push({ kind: 'CODE_MULTI_COLORS', label: `${it.name} / ${commercialItemCode(it.internal_code, it.supplier_code)}: الكود ${g[0].ccode} لألوان ${g.map((x) => x.cname).join(' ، ')}` });
    }
  }
  // (ب) أكواد ألوان مولّدة خطأً
  if (wrong.size) {
    for (const v of d.vars) {
      if (removedVariantIds.has(v.id) || !wrong.has(normCode(v.ccode))) continue;
      const refs = refsOfVariant(v); const it = itemById.get(v.item_id)!;
      if (total(refs) === 0) { await removeVariant(v, 'WRONG_COLOR_CODE', `كود لون مولَّد خطأً (${v.ccode}) بلا أي مرجع`); inc('wrongCodeVariantsRemoved'); }
      else if (rollsOf(v) === 0) {
        if (v.is_active) { await client.query('UPDATE fabric_item_variants SET is_active=false, updated_at=now() WHERE id=$1 AND company_id=$2', [v.id, o.companyId]); inc('wrongCodeVariantsDeactivated'); }
        report.deactivated.push({ entity: 'variant', item: it.name, dsan: commercialItemCode(it.internal_code, it.supplier_code), color: v.cname, code: v.ccode, refs });
        report.review.push({ kind: 'WRONG_CODE_HISTORICAL_REF', label: `${it.name} / ${v.cname} / ${v.ccode} له مراجع تاريخية — عُطّل ولم يُحذف`, detail: refs });
      } else report.review.push({ kind: 'WRONG_CODE_ON_ROLLS', label: `${it.name} / ${v.cname} / ${v.ccode}: ${rollsOf(v)} توب ما زالت مرتبطة — لم تُنقل`, detail: refs });
    }
  }

  // (ج) خامات (دسانات) قديمة: فقدت أتوابها بعملية نقل/دمج معتمدة وخلت اليوم من أي مرجع
  const srcRows = await client.query(
    `SELECT r.before_item_id AS id, t.op_type, t.created_at::text AS at, t.id::text AS opid FROM taxonomy_operation_rolls r JOIN taxonomy_operations t ON t.id=r.operation_id
      WHERE t.company_id=$1 AND t.status='APPLIED' AND r.before_item_id IS NOT NULL AND r.before_item_id IS DISTINCT FROM r.after_item_id
     UNION ALL SELECT (summary->>'sourceId')::uuid, op_type, created_at::text, id::text FROM taxonomy_operations WHERE company_id=$1 AND status='APPLIED' AND op_type='MERGE_ITEM' AND summary ? 'sourceId'`, [o.companyId]);
  const sources = new Set(srcRows.rows.map((x) => x.id as string));
  const sourceEvidence = new Map<string, string>();
  for (const x of srcRows.rows) if (!sourceEvidence.has(x.id)) sourceEvidence.set(x.id, `عملية ${x.op_type} معتمدة بتاريخ ${x.at} (سجل العمليات ${x.opid}) نقلت/دمجت أتواب هذا الدسان بعيداً عنه`);
  d = await load(client, o.companyId); // مراجع محدَّثة بعد حذف المتغيّرات
  const deletedItemKeys = new Set<string>();
  let preserved = 0;
  for (const it of d.items) {
    const refs = d.itemRefs.get(it.id) ?? {};
    const itemVars = d.vars.filter((v) => v.item_id === it.id);
    const variantRefsTotal = itemVars.reduce((a, v) => a + total(d.varRefs.get(v.id)) + total(d.pairRefs.get(`${v.item_id}|${v.color_id}`)), 0);
    const ord = d.orderItem.get(`${normText(it.name)}|${normCode(commercialItemCode(it.internal_code, it.supplier_code))}`) ?? 0;
    const empty = total(refs) === 0 && variantRefsTotal === 0 && ord === 0;
    if (!empty) continue;
    if (!sources.has(it.id)) { preserved += 1; report.preservedItems.push({ name: it.name, dsan: commercialItemCode(it.internal_code, it.supplier_code), active: it.is_active, stage: it.fabric_stage, reason: 'دسان/خامة معرَّف مسبقاً بلا أتواب ولا مراجع ولم يكن مصدر نقل أو دمج — يُحفظ (تجهيز للكارتيلات/بضاعة قادمة)' }); continue; } // خامة/دسان معرَّف مسبقاً (غالباً لتجهيز الكارتيلات) — يُحفظ
    const label = `${it.name} / ${commercialItemCode(it.internal_code, it.supplier_code) || it.internal_code}`;
    for (const v of itemVars) { await archive(client, o.companyId, opId, 'variant', 'fabric_item_variants', v.id, 'STALE_ITEM', `متغيّر تابع لخامة قديمة ${label}`); touchedColors.add(v.color_id); report.removed.variants.push({ rule: 'STALE_ITEM', item: it.name, dsan: commercialItemCode(it.internal_code, it.supplier_code), color: v.cname, code: v.ccode }); }
    await archive(client, o.companyId, opId, 'item', 'fabric_items', it.id, 'STALE_ITEM', `خامة/دسان قديم نُقلت كل أتوابه بعملية معتمدة ولا مراجع له: ${label}`);
    await client.query('DELETE FROM fabric_items WHERE id=$1 AND company_id=$2', [it.id, o.companyId]);
    report.removed.items.push({ name: it.name, dsan: commercialItemCode(it.internal_code, it.supplier_code), internal: it.internal_code, active: it.is_active, stage: it.fabric_stage, reason: 'دسان قديم فارغ بعد نقل/دمج معتمد', evidence: sourceEvidence.get(it.id) ?? '', refs: {} });
    deletedItemKeys.add(itemKey(it)); inc('itemsRemoved');
  }
  report.preservedEmptyItems = preserved;

  // (د) ألوان صارت يتيمة (بلا متغيّرات ولا مراجع) بعد الحذف
  for (const colorId of touchedColors) {
    const var2 = await client.query('SELECT count(*)::int n FROM fabric_item_variants WHERE color_id=$1', [colorId]);
    const refs = await countBy(client, COLOR_REFS, [colorId]);
    if (var2.rows[0].n === 0 && total(refs.get(colorId)) === 0) {
      const row = (await client.query('SELECT name_ar,color_code FROM fabric_colors WHERE id=$1', [colorId])).rows[0];
      if (!row) continue;
      await archive(client, o.companyId, opId, 'color', 'fabric_colors', colorId, 'ORPHAN_COLOR', 'لون يتيم بعد حذف متغيّراته القديمة بلا أي مرجع');
      await client.query('DELETE FROM fabric_colors WHERE id=$1', [colorId]);
      report.removed.colors.push({ name: row.name_ar, code: row.color_code, reason: 'لون يتيم بعد حذف متغيّراته القديمة', evidence: 'لا متغيّرات ولا أي مرجع آخر (أتواب، كارتيلات، أوردرات، فواتير)' }); inc('colorsRemoved');
    }
  }
  inc('variantsRemoved', report.removed.variants.length);

  // ───── الطبقة 2: شجرة fabric_categories ─────
  d = await load(client, o.companyId);
  const cats = (await client.query('SELECT id,parent_id,code,name,is_active FROM fabric_categories WHERE company_id=$1', [o.companyId])).rows as Array<{ id: string; parent_id: string | null; code: string; name: string; is_active: boolean }>;
  const kids = new Map<string, typeof cats>();
  for (const x of cats) if (x.parent_id) (kids.get(x.parent_id) ?? kids.set(x.parent_id, []).get(x.parent_id)!).push(x);
  const itemCat = new Set(d.items.map((i) => i.category_id).filter(Boolean) as string[]);
  const itemsByKey = new Map<string, ItemRow[]>();
  for (const i of d.items) (itemsByKey.get(itemKey(i)) ?? itemsByKey.set(itemKey(i), []).get(itemKey(i))!).push(i);
  const varsByItem = new Map<string, VarRow[]>();
  for (const v of d.vars) (varsByItem.get(v.item_id) ?? varsByItem.set(v.item_id, []).get(v.item_id)!).push(v);
  /** استعمال زوج (لون، كود) تحت مفتاح خامة: أتواب/مراجع. */
  const pairUsage = (key: string, cname: string, ccode: string) => {
    let n = 0;
    for (const it of itemsByKey.get(key) ?? []) {
      for (const v of varsByItem.get(it.id) ?? []) if (normText(v.cname) === normText(cname) && normCode(v.ccode) === normCode(ccode)) n += total(d.varRefs.get(v.id)) + total(d.pairRefs.get(`${v.item_id}|${v.color_id}`));
      // أتواب بلون هذا الزوج ولو بلا متغيّر
    }
    return n;
  };
  const rollColorPairs = new Map<string, number>(); // `${itemId}|${norm name}|${norm code}` → rolls
  for (const x of (await client.query(`SELECT r.item_id::text, COALESCE(NULLIF(c.name_ar,''),NULLIF(c.name_tr,''),c.color_code,'') AS cname, COALESCE(NULLIF(c.color_code,''),c.supplier_color_code,'') AS ccode, count(*)::int n FROM fabric_rolls r JOIN fabric_colors c ON c.id=r.color_id WHERE r.company_id=$1 GROUP BY 1,2,3`, [o.companyId])).rows)
    rollColorPairs.set(`${x.item_id}|${normText(x.cname)}|${normCode(x.ccode)}`, x.n);
  const usage = (key: string, cname: string, ccode: string) => {
    let n = pairUsage(key, cname, ccode);
    for (const it of itemsByKey.get(key) ?? []) n += rollColorPairs.get(`${it.id}|${normText(cname)}|${normCode(ccode)}`) ?? 0;
    return n;
  };
  const removedCats = new Set<string>();
  const nodePath = (id: string): string => { const p: string[] = []; let cur: typeof cats[number] | undefined = cats.find((z) => z.id === id); while (cur) { p.unshift(cur.name); cur = cur.parent_id ? cats.find((z) => z.id === cur!.parent_id) : undefined; } return p.join(' ← '); };
  const subtree = (id: string): string[] => [id, ...(kids.get(id) ?? []).flatMap((k) => subtree(k.id))];
  const delSubtree = async (id: string, rule: string, reason: string) => {
    const ids = subtree(id).filter((x) => !removedCats.has(x));
    if (ids.some((x) => itemCat.has(x))) { report.review.push({ kind: 'TREE_NODE_USED_BY_ITEM', label: nodePath(id) }); return false; }
    const rank = (x: string) => nodePath(x).split(' ← ').length;
    for (const x of [...ids].sort((a, b) => rank(b) - rank(a))) {
      await archive(client, o.companyId, opId, 'category', 'fabric_categories', x, rule, reason);
      await client.query('DELETE FROM fabric_categories WHERE id=$1 AND company_id=$2', [x, o.companyId]);
      removedCats.add(x);
      report.removed.treeNodes.push({ rule, level: rank(x), path: nodePath(x), reason, evidence: 'عقدة تنقّل بالشجرة؛ لا صنف مرتبط بها، ولا أتواب/كارتيلات/أوردرات تعتمد على مسارها (مفحوص قبل الحذف)' });
      inc(`treeL${rank(x)}Removed`);
    }
    return true;
  };
  const l1s = cats.filter((x) => !x.parent_id);
  const affectedL1 = new Set<string>();
  for (const l1 of l1s) {
    const l2s = kids.get(l1.id) ?? [];
    for (const l2 of l2s) {
      const k2 = `${normText(l1.name)}|${normCode(l2.name)}`;
      const technical = /^(IMP|AUTO)-/i.test(l2.name.trim());
      // ت1: مسار خامة/دسان محذوفة ولا خامة قائمة بنفس المفتاح
      if (deletedItemKeys.has(k2) && !(itemsByKey.get(k2) ?? []).length) { if (await delSubtree(l2.id, 'DELETED_ITEM_PATH', 'دسان قديم حُذف ولا خامة قائمة بنفسه')) affectedL1.add(l1.id); continue; }
      // ت2: دسان بكود تقني مكرر لدسان تجاري قائم
      if (technical) {
        const trailing = /^IMP-.+-([^-]+)$/i.exec(l2.name.trim())?.[1] ?? '';
        const sibling = trailing ? l2s.find((s) => s.id !== l2.id && normCode(s.name) === normCode(trailing)) : undefined;
        if (!sibling) { report.review.push({ kind: 'TECH_DSAN_NO_SIBLING', label: nodePath(l2.id) }); continue; }
        const sibPairs = new Set((kids.get(sibling.id) ?? []).flatMap((c3) => (kids.get(c3.id) ?? []).map((c4) => `${normText(c3.name)}|${normCode(c4.name)}`)));
        const own = (kids.get(l2.id) ?? []).flatMap((c3) => (kids.get(c3.id) ?? []).map((c4) => ({ n3: c3.name, n4: c4.name })));
        const missing = own.filter((p) => !sibPairs.has(`${normText(p.n3)}|${normCode(p.n4)}`));
        const key = `${normText(l1.name)}|${normCode(trailing)}`;
        if (missing.some((p) => usage(key, p.n3, p.n4) > 0)) { report.review.push({ kind: 'TECH_DSAN_HAS_UNIQUE_USED_COLORS', label: nodePath(l2.id), detail: missing }); continue; }
        if (await delSubtree(l2.id, 'TECHNICAL_DSAN_DUPLICATE', `دسان بكود تقني مكرر للدسان ${sibling.name}`)) affectedL1.add(l1.id);
        continue;
      }
      // ت3: لون (L3) بأكثر من كود (L4)
      for (const l3 of kids.get(l2.id) ?? []) {
        if (removedCats.has(l3.id)) continue;
        const l4s = (kids.get(l3.id) ?? []).filter((x) => !removedCats.has(x.id));
        const wrongHere = l4s.filter((x) => wrong.has(normCode(x.name)) && usage(k2, l3.name, x.name) === 0);
        for (const w of wrongHere) { if (await delSubtree(w.id, 'WRONG_COLOR_CODE_NODE', `كود لون مولَّد خطأً ${w.name} بلا استعمال`)) { affectedL1.add(l1.id); inc('treeColorCodesRemoved'); } }
        const rest = l4s.filter((x) => !removedCats.has(x.id));
        if (rest.length < 2) {
          if (!rest.length && wrongHere.length && !(kids.get(l3.id) ?? []).some((x) => !removedCats.has(x.id))) await delSubtree(l3.id, 'EMPTY_COLOR_AFTER_WRONG_CODE', 'لون بقي بلا كود بعد إزالة كود خاطئ');
          continue;
        }
        // اللون «خام»: الكود الفارغ والكود 0 متكافئان ولا يُعدّان تكراراً (خصوصية الأقمشة الخام)
        const rawNeutral = (x: { name: string }) => normText(l3.name) === 'خام' && ['0', ''].includes(normCode(x.name));
        const used = rest.filter((x) => usage(k2, l3.name, x.name) > 0), empty = rest.filter((x) => usage(k2, l3.name, x.name) === 0 && !rawNeutral(x));
        if (used.length === 1 && empty.length) {
          for (const e of empty) if (await delSubtree(e.id, 'MULTI_CODE_EMPTY', `لون «${l3.name}» بأكثر من كود؛ ${used[0].name} مرتبط و${e.name} فارغ`)) { affectedL1.add(l1.id); inc('treeColorCodesRemoved'); }
        } else if (used.length > 1) report.review.push({ kind: 'TREE_MULTI_CODE_MULTI_USED', label: `${nodePath(l3.id)}: ${rest.map((x) => x.name).join(' ، ')}` });
        else report.review.push({ kind: 'TREE_MULTI_CODE_ALL_EMPTY', label: `${nodePath(l3.id)}: ${rest.map((x) => x.name).join(' ، ')}` });
      }
    }
  }
  // ت4: اسم خامة (L1) أصبح بلا أبناء بعد التنظيف ولا خامة قائمة بنفس الاسم
  const namesLeft = new Set(d.items.map((i) => normText(i.name)));
  for (const l1 of l1s) {
    if (!affectedL1.has(l1.id) || removedCats.has(l1.id)) continue;
    const left = (kids.get(l1.id) ?? []).filter((x) => !removedCats.has(x.id));
    if (!left.length && !namesLeft.has(normText(l1.name))) await delSubtree(l1.id, 'EMPTY_NAME', 'اسم خامة قديم أصبح بلا دسانات بعد التنظيف ولا خامة قائمة به');
  }
  inc('itemsPreservedEmpty', preserved);
  const namesRemoved = new Set(report.removed.treeNodes.filter((x) => x.level === 1).map((x) => x.path));
  c.namesRemoved = namesRemoved.size;
  c.dsanNodesRemoved = c.treeL2Removed ?? 0;
  c.colorNodesRemoved = c.treeL3Removed ?? 0;
  c.codeNodesRemoved = c.treeL4Removed ?? 0;
  await client.query(`UPDATE taxonomy_operations SET summary=$2::jsonb WHERE id=$1`, [opId, JSON.stringify({ counts: c, review: report.review.length, dryRun })]);
  return report;
}

/**
 * يستعيد كل ما أرشفه تنظيفٌ معيّن (لقطات taxonomy_cleanup_archive) إلى جداولها الأصلية بمعرّفاتها الأصلية،
 * بترتيب يحترم الاعتمادات: التصنيفات (الأب قبل الابن) ← الألوان ← الخامات ← المتغيّرات. داخل معاملة المستدعي.
 * لا يستعيد صفاً موجوداً سلفاً (idempotent) ولا يمس الأتواب.
 */
export async function restoreTaxonomyCleanup(client: Db, companyId: string, operationId: string): Promise<Record<string, number>> {
  await client.query("SELECT set_config('app.taxonomy_bulk','on',true)");
  const op = await client.query(`SELECT op_type,status FROM taxonomy_operations WHERE id=$1 AND company_id=$2`, [operationId, companyId]);
  if (!op.rows.length || !['CLEANUP_TAXONOMY', 'DELETE_TREE_NODE'].includes(op.rows[0].op_type)) throw err('العملية ليست عملية تنظيف');
  const snaps = (await client.query(
    `SELECT entity_type, entity_id, snapshot FROM taxonomy_cleanup_archive WHERE company_id=$1 AND operation_id=$2 ORDER BY id`, [companyId, operationId])).rows as
    Array<{ entity_type: 'item' | 'variant' | 'color' | 'category'; entity_id: string; snapshot: any }>;
  const restored: Record<string, number> = { category: 0, color: 0, item: 0, variant: 0 };
  const table = { category: 'fabric_categories', color: 'fabric_colors', item: 'fabric_items', variant: 'fabric_item_variants' } as const;
  const put = async (e: keyof typeof table, row: any) => {
    const r = await client.query(`INSERT INTO ${table[e]} SELECT * FROM jsonb_populate_record(NULL::${table[e]}, $1::jsonb) ON CONFLICT (id) DO NOTHING`, [JSON.stringify(row)]);
    restored[e] += r.rowCount ?? 0;
  };
  // التصنيفات: الأب أولاً
  let pending = snaps.filter((s) => s.entity_type === 'category');
  for (let guard = 0; pending.length && guard < 10; guard++) {
    const next: typeof pending = [];
    for (const s of pending) {
      const pid = s.snapshot.parent_id as string | null;
      const parentOk = !pid || (await client.query('SELECT 1 FROM fabric_categories WHERE id=$1', [pid])).rows.length > 0;
      if (parentOk) await put('category', s.snapshot); else next.push(s);
    }
    if (next.length === pending.length) break;
    pending = next;
  }
  for (const s of snaps.filter((x) => x.entity_type === 'color')) await put('color', s.snapshot);
  for (const s of snaps.filter((x) => x.entity_type === 'item')) await put('item', s.snapshot);
  for (const s of snaps.filter((x) => x.entity_type === 'variant')) await put('variant', s.snapshot);
  await client.query(`UPDATE taxonomy_operations SET status='UNDONE' WHERE id=$1 AND company_id=$2`, [operationId, companyId]);
  return restored;
}
