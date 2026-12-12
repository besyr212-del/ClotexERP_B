import type { PoolClient } from 'pg';
import { commercialColorCode, isNoCommercialCode } from '../utils/colorIdentity.js';
import { findColorDuplicate } from '../utils/taxonomyDuplicateGuard.js';
import { assertColorEditNoConflict } from './fabricTaxonomyService.js';
import { findColorConflictForItem } from '../utils/classificationConflict.js';
import { normCode, normText } from './fabricImportAuditCore.js';
import { insertAuditLog } from './auditLogService.js';

type Db = Pick<PoolClient, 'query'>;

export class ColorCodeError extends Error {
  constructor(message: string, public code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT') { super(message); }
}

export const COLOR_CODE_ASSIGNED = 'COLOR_CODE_ASSIGNED';
export const COLOR_CODE_ASSIGN_REVERTED = 'COLOR_CODE_ASSIGN_REVERTED';

export type ColorUsage = { rolls: number; variants: number; cartelaColors: number; orderLines: number };

async function usageOf(db: Db, colorId: string): Promise<ColorUsage> {
  const r = await db.query<{ rolls: string; variants: string; cartela_colors: string }>(
    `SELECT (SELECT count(*) FROM fabric_rolls WHERE color_id=$1)::text AS rolls,
            (SELECT count(*) FROM fabric_item_variants WHERE color_id=$1)::text AS variants,
            (SELECT count(*) FROM cartela_label_colors WHERE fabric_color_id=$1)::text AS cartela_colors`, [colorId]);
  return { rolls: Number(r.rows[0].rolls), variants: Number(r.rows[0].variants), cartelaColors: Number(r.rows[0].cartela_colors), orderLines: 0 };
}

export type AssignColorCodeResult = { colorId: string; name: string; previousCode: string; newCode: string; usage: ColorUsage; auditable: true; unchanged: boolean };

/**
 * إضافة كود تجاري إلى لون موجود حتى لو كان مستعملاً (أتواب/متغيرات/كارتيلات/طلبيات):
 * يُحدَّث سجل اللون نفسه فقط (المعرّف وكل الارتباطات ثابتة)، فلا أتواب ولا باركودات ولا كميات ولا تكاليف ولا حركات ولا مستندات تُمَسّ؛
 * وكل الشاشات تقرأ الكود من اللون نفسه فيظهر الكود الجديد فيها. يُرفض الطلب عند تعارض حقيقي، ويُسجَّل في audit_logs مع إمكانية التراجع.
 * على المستدعي فتح المعاملة.
 */
export async function assignColorCode(
  client: PoolClient,
  input: { companyId: string; userId: string | null; colorId: string; code: string },
): Promise<AssignColorCodeResult> {
  const cur = (await client.query<{ id: string; name_ar: string | null; name_tr: string | null; color_code: string | null; supplier_color_code: string | null }>(
    `SELECT id, name_ar, name_tr, color_code, supplier_color_code FROM fabric_colors WHERE id=$1 AND company_id=$2 FOR UPDATE`, [input.colorId, input.companyId])).rows[0];
  if (!cur) throw new ColorCodeError('اللون غير موجود', 'NOT_FOUND');
  const nameAr = String(cur.name_ar ?? '').trim();
  const nameTr = String(cur.name_tr ?? '').trim();
  const code = commercialColorCode(input.code, nameAr, nameTr);
  if (!code) throw new ColorCodeError('أدخل كوداً تجارياً صالحاً (الكود 0 أو الفارغ أو اسم اللون لا يُعدّ كوداً)', 'VALIDATION');
  const usage = await usageOf(client, input.colorId);
  const previousCode = isNoCommercialCode(cur.color_code, [nameAr, nameTr]) ? '' : String(cur.color_code).trim();
  if (previousCode) {
    if (normCode(previousCode) === normCode(code)) return { colorId: cur.id, name: nameAr || nameTr, previousCode, newCode: previousCode, usage, auditable: true, unchanged: true };
    throw new ColorCodeError(`اللون «${nameAr || nameTr}» له كود تجاري «${previousCode}» أصلاً؛ هذه العملية لإضافة كود للون بلا كود فقط`, 'CONFLICT');
  }
  // 1) تكرار صريح: لون آخر بالاسم نفسه والكود نفسه
  const dup = await findColorDuplicate(client, input.companyId, input.colorId, nameAr, nameTr, code);
  if (dup) throw new ColorCodeError(`يوجد لون بالاسم نفسه والكود «${code}» (${String(dup.name_ar ?? dup.name_tr)}) — لن يُنشأ تكرار؛ ادمجه أو اختر كوداً آخر`, 'CONFLICT');
  // 2) تعارض داخل خامة تستعمل اللون (لون آخر بالاسم نفسه وكود مختلف... إلخ)
  const label = `${nameAr || nameTr} / ${code}`;
  try {
    await assertColorEditNoConflict(client, input.companyId, input.colorId, { name: normText(nameAr || nameTr), code: normCode(code), label });
  } catch (e) { throw new ColorCodeError((e as Error).message, 'CONFLICT'); }
  const items = await client.query<{ item_id: string }>(
    `SELECT DISTINCT item_id FROM fabric_rolls WHERE company_id=$1 AND color_id=$2 AND item_id IS NOT NULL`, [input.companyId, input.colorId]);
  for (const it of items.rows) {
    const conflict = await findColorConflictForItem(client, input.companyId, it.item_id, nameAr || nameTr, code);
    // تعارض «بلا كود» لهذا اللون نفسه هو ما نعالجه الآن؛ نتجاهله ونرفض غيره
    if (conflict && !conflict.includes('بلا كود تجاري')) throw new ColorCodeError(conflict, 'CONFLICT');
  }
  await client.query(`UPDATE fabric_colors SET color_code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [input.colorId, input.companyId, code]);
  await insertAuditLog(client, {
    companyId: input.companyId, userId: input.userId, action: COLOR_CODE_ASSIGNED, entityType: 'fabric_color', entityId: input.colorId,
    details: { name: nameAr || nameTr, previousCode: cur.color_code ?? null, newCode: code, usage, note: 'تحديث اللون نفسه فقط؛ لا تغيير في الأتواب/الباركودات/الكميات/التكاليف/الحركات/المستندات' },
  });
  return { colorId: cur.id, name: nameAr || nameTr, previousCode: '', newCode: code, usage, auditable: true, unchanged: false };
}

/** التراجع عن إضافة كود: يعيد الكود السابق فقط إذا ما زال الكود الحالي هو المُضاف (لم يُعدَّل بعده) ولم يُتراجع عنه من قبل. */
export async function revertColorCodeAssignment(
  client: PoolClient,
  input: { companyId: string; userId: string | null; auditId: string },
): Promise<{ colorId: string; restoredCode: string | null }> {
  const a = (await client.query<{ entity_id: string; details: { previousCode: string | null; newCode: string } }>(
    `SELECT entity_id, details FROM audit_logs WHERE id=$1 AND company_id=$2 AND action=$3`, [input.auditId, input.companyId, COLOR_CODE_ASSIGNED])).rows[0];
  if (!a) throw new ColorCodeError('سجل التدقيق غير موجود', 'NOT_FOUND');
  const done = await client.query(`SELECT 1 FROM audit_logs WHERE company_id=$1 AND action=$2 AND details->>'revertsAuditId' = $3`, [input.companyId, COLOR_CODE_ASSIGN_REVERTED, input.auditId]);
  if (done.rows.length) throw new ColorCodeError('سبق التراجع عن هذه العملية', 'CONFLICT');
  const cur = (await client.query<{ color_code: string | null }>(`SELECT color_code FROM fabric_colors WHERE id=$1 AND company_id=$2 FOR UPDATE`, [a.entity_id, input.companyId])).rows[0];
  if (!cur) throw new ColorCodeError('اللون غير موجود', 'NOT_FOUND');
  if (normCode(cur.color_code ?? '') !== normCode(a.details.newCode)) throw new ColorCodeError('تغيّر كود اللون بعد الإضافة؛ لا يمكن التراجع تلقائياً', 'CONFLICT');
  const restore = a.details.previousCode && String(a.details.previousCode).trim() ? String(a.details.previousCode) : null;
  await client.query(`UPDATE fabric_colors SET color_code=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [a.entity_id, input.companyId, restore]);
  await insertAuditLog(client, { companyId: input.companyId, userId: input.userId, action: COLOR_CODE_ASSIGN_REVERTED, entityType: 'fabric_color', entityId: a.entity_id,
    details: { revertsAuditId: input.auditId, restoredCode: restore, removedCode: a.details.newCode } });
  return { colorId: a.entity_id, restoredCode: restore };
}
