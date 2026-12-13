import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { insertAuditLog } from './auditLogService.js';

type Node = { id: string; parent_id: string | null; name: string; code: string | null; is_active: boolean };
const fail = (m: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(m), { code }); };
const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/**
 * حذف عقدة من شجرة التصنيفات بشرط ألا يكون لها (ولا لفروعها) أي ارتباط: خامات مربوطة بالعقدة أو أتواب على مسارها.
 * تُحفَظ لقطة قابلة للاستعادة (taxonomy_cleanup_archive) وسجل تدقيق. الفروع الفارغة تُزال معها فقط بعد تأكيد صريح.
 * داخل معاملة المستدعي.
 */
export async function deleteCategoryNode(db: PoolClient, o: { companyId: string; userId: string; id: string; reason: string; confirmSubtree: boolean }) {
  if (o.reason.trim().length < 3) fail('سبب الحذف مطلوب');
  const all = (await db.query<Node>('SELECT id,parent_id,name,code,is_active FROM fabric_categories WHERE company_id=$1', [o.companyId])).rows;
  const byId = new Map(all.map((n) => [n.id, n]));
  const node = byId.get(o.id);
  if (!node) return fail('التصنيف غير موجود', 'NOT_FOUND');
  const kids = new Map<string, Node[]>();
  for (const n of all) if (n.parent_id) kids.set(n.parent_id, [...(kids.get(n.parent_id) ?? []), n]);
  const chainOf = (n: Node): Node[] => { const c: Node[] = []; let cur: Node | undefined = n; while (cur) { c.unshift(cur); cur = cur.parent_id ? byId.get(cur.parent_id) : undefined; } return c; };
  const subtree = (id: string): Node[] => { const k = kids.get(id) ?? []; return [byId.get(id)!, ...k.flatMap((x) => subtree(x.id))]; };
  const nodes = subtree(o.id);
  if (nodes.length > 1 && !o.confirmSubtree) fail(`للتصنيف ${nodes.length - 1} فرع تحته؛ أكّد إزالة الفروع الفارغة معه أو أزلها أولاً`, 'CONFLICT');
  // خامات مربوطة بأي عقدة من الشجرة الفرعية
  const items = (await db.query<{ n: string }>('SELECT count(*)::text n FROM fabric_items WHERE company_id=$1 AND category_id = ANY($2::uuid[])', [o.companyId, nodes.map((n) => n.id)])).rows[0];
  if (Number(items.n) > 0) fail(`لا يمكن الحذف: ${items.n} خامة مرتبطة بهذا التصنيف أو بفروعه — عطّله بدل حذفه`, 'CONFLICT');
  // أتواب على مسار كل عقدة (خامة/دسان/لون/كود)
  for (const n of nodes) {
    const chain = chainOf(n); // [خامة, دسان, لون, كود]
    const conds: string[] = ['r.company_id=$1', 'lower(btrim(i.name))=$2'];
    const params: unknown[] = [o.companyId, norm(chain[0].name)];
    if (chain[1]) { params.push(norm(chain[1].name)); const p = `$${params.length}`; conds.push(`(lower(btrim(i.supplier_code))=${p} OR lower(btrim(i.internal_code))=${p} OR lower(btrim(i.internal_code)) LIKE '%-'||${p})`); }
    if (chain[2]) { params.push(norm(chain[2].name)); conds.push(`lower(btrim(c.name_ar))=$${params.length}`); }
    if (chain[3]) { params.push(norm(chain[3].name)); conds.push(`lower(btrim(c.color_code))=$${params.length}`); }
    const used = Number((await db.query<{ n: string }>(
      `SELECT count(*)::text n FROM fabric_rolls r JOIN fabric_items i ON i.id=r.item_id AND i.company_id=r.company_id LEFT JOIN fabric_colors c ON c.id=r.color_id WHERE ${conds.join(' AND ')}`, params)).rows[0].n);
    if (used > 0) fail(`لا يمكن الحذف: ${used} توب مرتبط بمسار «${chain.map((x) => x.name).join(' ← ')}» — عطّله بدل حذفه`, 'CONFLICT');
  }
  // لقطة للاستعادة ثم الحذف (الأبناء قبل الآباء)
  const opId = (await db.query<{ id: string }>(
    `INSERT INTO taxonomy_operations(company_id,op_type,request_key,reason,user_id,summary) VALUES ($1,'DELETE_TREE_NODE',$2,$3,$4,$5::jsonb) RETURNING id`,
    [o.companyId, randomUUID(), o.reason.trim(), o.userId, JSON.stringify({ path: chainOf(node).map((x) => x.name), nodes: nodes.length })])).rows[0].id;
  const depthOf = (n: Node) => chainOf(n).length;
  for (const n of [...nodes].sort((a, b) => depthOf(b) - depthOf(a))) {
    const snap = (await db.query('SELECT to_jsonb(t) AS j FROM fabric_categories t WHERE id=$1', [n.id])).rows[0]?.j;
    await db.query(`INSERT INTO taxonomy_cleanup_archive(company_id,operation_id,entity_type,entity_id,rule,reason,snapshot) VALUES ($1,$2,'category',$3,'MANUAL_DELETE',$4,$5::jsonb)`,
      [o.companyId, opId, n.id, o.reason.trim(), JSON.stringify(snap)]);
    await db.query('DELETE FROM fabric_categories WHERE id=$1 AND company_id=$2', [n.id, o.companyId]);
  }
  await insertAuditLog(db, { companyId: o.companyId, userId: o.userId, action: 'FABRIC_CATEGORY_DELETED', entityType: 'fabric_category', entityId: o.id,
    details: { path: chainOf(node).map((x) => x.name), removedNodes: nodes.length, reason: o.reason.trim(), operationId: opId } });
  return { removed: nodes.length, operationId: opId };
}
