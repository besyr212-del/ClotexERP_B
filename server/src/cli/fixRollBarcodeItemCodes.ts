/**
 * تصحيح الخامات التي حُفظ باركود توب مكان كودها (supplier_code)، وإزالة العقد التي نشأت عنه في الشجرة.
 *
 * الضوابط:
 *   - شركة واحدة تُحدَّد صراحةً عبر --company (بلا افتراضي).
 *   - الافتراضي معاينة فقط داخل BEGIN READ ONLY.
 *   - الكود الصحيح هو internal_code المحفوظ مع الخامة نفسها؛ وما كان كوده الداخلي تقنياً أو باركوداً يُترك «يحتاج قرار».
 *   - لا تُزال عقدة إلا إذا لم يبقَ عليها أي خامة أو توب أو كارتيلة، وتُحفظ لقطة لاستعادتها.
 *   - لا يتغيّر أي توب: مقارنة كاملة لجدول الأتواب قبل وبعد، وأي اختلاف يلغي العملية بالكامل.
 *   - التنفيذ يتطلب --apply و --approval "<نص موافقة بشير>" و --fingerprint "<بصمة المعاينة>".
 *
 * الاستخدام:
 *   DATABASE_URL=... node fixRollBarcodeItemCodes.js --company <uuid>
 *   DATABASE_URL=... node fixRollBarcodeItemCodes.js --company <uuid> --apply --approval "..." --fingerprint "..."
 */
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import { deleteCategoryNode } from '../services/fabricCategoryDeleteService.js';
import { editDefinition } from '../services/fabricTaxonomyService.js';
import { commercialItemCode } from '../utils/commercialItemCode.js';
import { rollBarcodesAmong } from '../utils/rollBarcodeAsCode.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

export interface ItemFix {
  id: string; name: string; barcode: string; correctCode: string; stage: string | null; rolls: number;
  /** عقدة الكود الصحيح الموجودة في الشجرة تحت الاسم نفسه (للاطلاع) */
  correctNodeInTree: boolean;
  /** سبب عدم التصحيح الآلي، أو null إن كانت مؤهلة */
  blocked: string | null;
}
export interface NodeFix { id: string; material: string; barcode: string; childNodes: number; blocked: string | null }
export interface FixPlan { companyId: string; fingerprint: string; items: ItemFix[]; nodes: NodeFix[] }

export async function planRollBarcodeItemCodes(db: Db, companyId: string): Promise<FixPlan> {
  const all = (await db.query(
    `SELECT fi.id, fi.name, fi.internal_code, fi.supplier_code, fi.fabric_stage,
            (SELECT count(*)::int FROM fabric_rolls r WHERE r.company_id=fi.company_id AND r.item_id=fi.id) AS rolls
       FROM fabric_items fi WHERE fi.company_id=$1 ORDER BY fi.name, fi.id`, [companyId])).rows;
  const cats = (await db.query('SELECT id, parent_id, name, code FROM fabric_categories WHERE company_id=$1 ORDER BY id', [companyId])).rows;
  const roots = new Map(cats.filter((c) => !c.parent_id).map((c) => [c.id as string, String(c.name || c.code).trim()]));
  const level2 = cats.filter((c) => roots.has(c.parent_id));
  const barcodes = await rollBarcodesAmong(db, companyId, [
    ...all.flatMap((i) => [i.supplier_code, i.internal_code]), ...level2.flatMap((c) => [c.name, c.code]),
  ]);
  const isBarcode = (v: unknown) => barcodes.has(String(v ?? '').trim());

  const items: ItemFix[] = all.filter((i) => isBarcode(i.supplier_code)).map((i) => {
    const correctCode = commercialItemCode(i.internal_code, null);
    const twin = all.find((o) => o.id !== i.id && norm(o.name) === norm(i.name) && norm(o.supplier_code) === norm(correctCode) && norm(o.fabric_stage) === norm(i.fabric_stage));
    return {
      id: i.id, name: String(i.name).trim(), barcode: String(i.supplier_code).trim(), correctCode, stage: i.fabric_stage ?? null, rolls: i.rolls,
      correctNodeInTree: level2.some((c) => norm(roots.get(c.parent_id)) === norm(i.name) && [norm(c.name), norm(c.code)].includes(norm(correctCode))),
      blocked: !correctCode || correctCode !== String(i.internal_code).trim() ? 'الكود الداخلي تقني ولا يدل على كود الخامة'
        : isBarcode(correctCode) ? 'الكود الداخلي باركود توب أيضاً'
          : twin ? `توجد خامة أخرى بنفس الاسم والكود (${twin.id})` : null,
    };
  });

  const childCount = (id: string): number => cats.filter((c) => c.parent_id === id).reduce((n, c) => n + 1 + childCount(c.id), 0);
  const nodes: NodeFix[] = level2.filter((c) => isBarcode(c.name) || isBarcode(c.code)).map((c) => {
    const material = roots.get(c.parent_id)!;
    const barcode = String(isBarcode(c.name) ? c.name : c.code).trim();
    const mixed = [c.name, c.code].some((v) => String(v ?? '').trim() && String(v).trim() !== barcode);
    const kept = items.find((i) => i.blocked && norm(i.name) === norm(material) && i.barcode === barcode);
    return { id: c.id, material, barcode, childNodes: childCount(c.id),
      blocked: mixed ? 'اسم العقدة وكودها مختلفان' : kept ? 'خامة هذه العقدة تحتاج قراراً أولاً' : null };
  });
  const fingerprint = createHash('sha256').update(JSON.stringify({ version: 1, companyId, items, nodes })).digest('hex');
  return { companyId, fingerprint, items, nodes };
}

export async function applyRollBarcodeItemCodes(client: pg.PoolClient, o: { companyId: string; approval: string; fingerprint: string; userId: string | null }) {
  if (o.approval.trim().length < 5) throw new Error('نص موافقة بشير مطلوب (--approval)');
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await client.query('LOCK TABLE fabric_rolls, fabric_items, fabric_categories IN SHARE ROW EXCLUSIVE MODE');
    const plan = await planRollBarcodeItemCodes(client, o.companyId);
    if (plan.fingerprint !== o.fingerprint) throw new Error(`البصمة تغيّرت (الحالية ${plan.fingerprint}) — أعد المعاينة`);
    const items = plan.items.filter((i) => !i.blocked), nodes = plan.nodes.filter((n) => !n.blocked);
    if (!items.length && !nodes.length) throw new Error('لا يوجد ما يُصحَّح');

    const hash = async (sql: string, params: unknown[]) => (await client.query(sql, params)).rows[0].h as string | null;
    const snapshot = async () => ({
      rolls: await hash(`SELECT md5(string_agg(to_jsonb(r)::text, '|' ORDER BY r.id)) h FROM fabric_rolls r`, []),
      otherItems: await hash(`SELECT md5(string_agg(to_jsonb(i)::text, '|' ORDER BY i.id)) h FROM fabric_items i WHERE NOT (i.id = ANY($1::uuid[]))`, [items.map((i) => i.id)]),
      // الخامات المصحَّحة: كل حقولها عدا كود الخامة وتاريخ التعديل
      fixedItems: await hash(`SELECT md5(string_agg((to_jsonb(i) - 'supplier_code' - 'updated_at')::text, '|' ORDER BY i.id)) h FROM fabric_items i WHERE i.id = ANY($1::uuid[])`, [items.map((i) => i.id)]),
    });
    const before = await snapshot();
    const treeBefore = Number((await client.query('SELECT count(*) n FROM fabric_categories')).rows[0].n);

    const reason = `تصحيح كود خامة حُفظ مكانه باركود توب — موافقة: ${o.approval.trim()}`;
    const operations: string[] = [];
    for (const i of items) {
      const r = await editDefinition(client as never, { companyId: o.companyId, userId: o.userId, entity: 'item', id: i.id,
        patch: { supplier_code: i.correctCode }, reason, requestKey: `fix-roll-barcode-code:${i.id}:${randomUUID()}` });
      if (r.operationId) operations.push(r.operationId);
    }
    let removedNodes = 0;
    for (const n of nodes) {
      const r = await deleteCategoryNode(client, { companyId: o.companyId, userId: o.userId, id: n.id, reason, confirmSubtree: true });
      removedNodes += r.removed; operations.push(r.operationId);
    }

    const after = await snapshot();
    if (before.rolls !== after.rolls) throw new Error('تحقق فشل: تغيّر سجل توب');
    if (before.otherItems !== after.otherItems) throw new Error('تحقق فشل: تغيّرت خامة غير مدرجة');
    if (before.fixedItems !== after.fixedItems) throw new Error('تحقق فشل: تغيّر في الخامات المصحَّحة حقل غير كود الخامة');
    const codes = new Map((await client.query('SELECT id, supplier_code FROM fabric_items WHERE id = ANY($1::uuid[])', [items.map((i) => i.id)])).rows.map((x) => [x.id, x.supplier_code]));
    for (const i of items) if (codes.get(i.id) !== i.correctCode) throw new Error(`تحقق فشل: كود ${i.name} لم يصبح ${i.correctCode}`);
    const treeAfter = Number((await client.query('SELECT count(*) n FROM fabric_categories')).rows[0].n);
    if (treeBefore - treeAfter !== removedNodes || removedNodes !== nodes.reduce((s, n) => s + 1 + n.childNodes, 0)) throw new Error('تحقق فشل: عدد عقد الشجرة المزالة غير متوقع');

    await client.query('COMMIT');
    return { fingerprint: plan.fingerprint, fixedItems: items.length, removedNodes, rollsUnchanged: true, operations };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  }
}

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function main() {
  const url = process.env.DATABASE_URL, companyId = arg('company');
  if (!url) throw new Error('DATABASE_URL مطلوب');
  if (!companyId) throw new Error('--company مطلوب');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    if (process.argv.includes('--apply')) {
      const result = await applyRollBarcodeItemCodes(client, { companyId, approval: arg('approval') ?? '', fingerprint: arg('fingerprint') ?? '', userId: arg('user-id') ?? null });
      console.log(JSON.stringify({ mode: 'apply', ...result }, null, 2));
      return;
    }
    await client.query('BEGIN READ ONLY');
    try { console.log(JSON.stringify({ mode: 'preview', ...(await planRollBarcodeItemCodes(client, companyId)) }, null, 2)); }
    finally { await client.query('ROLLBACK'); }
  } finally { client.release(); await pool.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
