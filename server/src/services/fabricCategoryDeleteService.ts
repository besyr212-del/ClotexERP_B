import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { insertAuditLog } from './auditLogService.js';
import { checkCategoryActiveUsage } from './taxonomyHistorySnapshot.js';

const fail = (message: string, code = 'VALIDATION') => { throw Object.assign(new Error(message), { code }); };

/**
 * حذف عقدة من شجرة التصنيفات بشرط ألا يكون لها (ولا لفروعها) أي ارتباط:
 * خامات مربوطة بالعقدة، أتواب على مسارها (code || name للمستويين 2 و4 مع عزل المرحلة)، أو ألوان كارتيلات مرتبطة.
 * تُحفَظ لقطة قابلة للاستعادة (taxonomy_cleanup_archive) وسجل تدقيق. الفروع الفارغة تُزال معها فقط بعد تأكيد صريح.
 * داخل معاملة المستدعي.
 */
export async function deleteCategoryNode(db: PoolClient, o: { companyId: string; userId: string | null; id: string; reason: string; confirmSubtree: boolean }) {
  if (o.reason.trim().length < 3) fail('سبب الحذف مطلوب');
  const usage = await checkCategoryActiveUsage(db, o.companyId, o.id, { activeRollsOnly: false });
  if (!usage.nodes.length) return fail('التصنيف غير موجود', 'NOT_FOUND');
  const node = usage.nodes[0];
  if (usage.nodes.length > 1 && !o.confirmSubtree) {
    fail(`للتصنيف ${usage.nodes.length - 1} فرع تحته؛ أكّد إزالة الفروع الفارغة معه أو أزلها أولاً`, 'CONFLICT');
  }
  if (usage.linkedItems > 0) {
    fail(`لا يمكن الحذف: ${usage.linkedItems} خامة مرتبطة بهذا التصنيف أو بفروعه — عطّله بدل حذفه`, 'CONFLICT');
  }
  if (usage.rolls > 0 || usage.cartelaColors > 0) {
    fail(`لا يمكن الحذف: ${usage.blockers.join('؛ ')} — عالج الارتباطات أولاً`, 'CONFLICT');
  }
  // لقطة للاستعادة ثم الحذف (الأبناء قبل الآباء)
  const labelPath = usage.chainOf(node).map((x) => x.name || x.code).filter(Boolean);
  const opId = (await db.query<{ id: string }>(
    `INSERT INTO taxonomy_operations(company_id,op_type,request_key,reason,user_id,summary) VALUES ($1,'DELETE_TREE_NODE',$2,$3,$4,$5::jsonb) RETURNING id`,
    [o.companyId, randomUUID(), o.reason.trim(), o.userId, JSON.stringify({ path: labelPath, nodes: usage.nodes.length })])).rows[0].id;
  const depthOf = (n: typeof node) => usage.chainOf(n).length;
  for (const n of [...usage.nodes].sort((a, b) => depthOf(b) - depthOf(a))) {
    const snap = (await db.query('SELECT to_jsonb(t) AS j FROM fabric_categories t WHERE id=$1', [n.id])).rows[0]?.j;
    await db.query(`INSERT INTO taxonomy_cleanup_archive(company_id,operation_id,entity_type,entity_id,rule,reason,snapshot) VALUES ($1,$2,'category',$3,'MANUAL_DELETE',$4,$5::jsonb)`,
      [o.companyId, opId, n.id, o.reason.trim(), JSON.stringify(snap)]);
    await db.query('DELETE FROM fabric_categories WHERE id=$1 AND company_id=$2', [n.id, o.companyId]);
  }
  await insertAuditLog(db, { companyId: o.companyId, userId: o.userId, action: 'FABRIC_CATEGORY_DELETED', entityType: 'fabric_category', entityId: o.id,
    details: { path: labelPath, removedNodes: usage.nodes.length, reason: o.reason.trim(), operationId: opId } });
  return { removed: usage.nodes.length, operationId: opId };
}
