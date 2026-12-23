/**
 * تصحيح جماعي مبني على تدقيق الاستيراد: إعادة ربط فقط، للحالات المؤكدة (ثقة HIGH) حصراً.
 * الخطة تُحسب دائماً من حالة الأتواب الحالية (إعادة تحقق عند التنفيذ)، ولا يُوثق بقائمة العميل.
 */
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { runImportAudit, type AuditRowOut } from './fabricImportAuditService.js';
import { normText, normCode } from './fabricImportAuditCore.js';
import { findFabricItemByNameAndCode, resolveFabricItemInternalCode } from '../utils/fabricItemIdentity.js';
import { findColorConflictForItem } from '../utils/classificationConflict.js';
import { applyRelink } from './fabricTaxonomyService.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';
import { getApprovedCorrectionRollIds } from './taxonomyApprovedDecisions.js';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export interface PlanGroup {
  key: string;
  itemName: string; itemCode: string; colorName: string; colorCode: string;
  rollIds: string[]; barcodes: string[]; meters: number;
  fromItems: string[];
}
export interface ExcludedRow { rollId: string | null; barcode: string; batchId: string; rowNo: number; reason: string; category: string; confidence: string }
export interface CorrectionPlan { groups: PlanGroup[]; excluded: ExcludedRow[]; eligibleRolls: number }

export async function planCorrection(companyId: string, opts: { batchIds?: string[]; onlyRollIds?: string[] }, db: Db): Promise<CorrectionPlan> {
  const report = await runImportAudit(companyId, { batchIds: opts.batchIds ?? [], files: [] }, db as never);
  const approvedRollIds = await getApprovedCorrectionRollIds(db, companyId);
  const only = opts.onlyRollIds?.length ? new Set(opts.onlyRollIds) : null;
  const excluded: ExcludedRow[] = [];
  const ex = (r: AuditRowOut, reason: string) => excluded.push({ rollId: r.rollId, barcode: r.barcode, batchId: r.batchId, rowNo: r.rowNo, reason, category: r.category, confidence: r.confidence });

  // تعارض داخل المصدر نفسه: داخل (اسم+كود الخامة) كود لون واحد لاسمي لون، أو لون واحد بكودين
  const colorsByCode = new Map<string, Set<string>>(), codesByColor = new Map<string, Set<string>>();
  const rollRows = new Map<string, Set<string>>();
  for (const r of report.rows) {
    const ik = `${normText(r.expected.itemName)}|${normCode(r.expected.itemCode)}`;
    const cn = normText(r.expected.colorName), cc = normCode(r.expected.colorCode);
    if (cc) { const k = `${ik}|${cc}`; (colorsByCode.get(k) ?? colorsByCode.set(k, new Set()).get(k)!).add(cn); }
    if (cn) { const k = `${ik}|${cn}`; (codesByColor.get(k) ?? codesByColor.set(k, new Set()).get(k)!).add(cc); }
    if (r.rollId) { const sig = `${ik}|${cn}|${cc}`; (rollRows.get(r.rollId) ?? rollRows.set(r.rollId, new Set()).get(r.rollId)!).add(sig); }
  }

  const groups = new Map<string, PlanGroup>();
  let eligible = 0;
  for (const r of report.rows) {
    if (r.category === 'MATCH') continue;
    if (only && (!r.rollId || !only.has(r.rollId))) continue;
    if (r.rollId && approvedRollIds.has(r.rollId)) { ex(r, 'مشمول بقرار تصحيح معتمد — لا يُعاد لقيمة الاستيراد القديمة'); continue; }
    if (r.category === 'UNDETERMINED') { ex(r, 'تعذّر تحديد المصدر'); continue; }
    if (r.category === 'FORMAT_ONLY') { ex(r, 'اختلاف تنسيق فقط — يحتاج قراراً'); continue; }
    if (r.confidence !== 'HIGH') { ex(r, 'ثقة غير عالية (المصدر غير مؤكد)'); continue; }
    if (!r.rollId) { ex(r, 'لا يوجد توب مرتبط'); continue; }
    if (!normText(r.expected.itemName) || !normText(r.expected.colorName)) { ex(r, 'اسم الخامة أو اللون غير موجود في المصدر'); continue; }
    if ((rollRows.get(r.rollId)?.size ?? 0) > 1) { ex(r, 'التوب مرتبط بأكثر من صف مصدر مختلف'); continue; }
    const ik = `${normText(r.expected.itemName)}|${normCode(r.expected.itemCode)}`;
    const cn = normText(r.expected.colorName), cc = normCode(r.expected.colorCode);
    if (cc && (colorsByCode.get(`${ik}|${cc}`)?.size ?? 0) > 1) { ex(r, 'تعارض في المصدر: كود لون واحد لألوان مختلفة'); continue; }
    if ((codesByColor.get(`${ik}|${cn}`)?.size ?? 0) > 1) { ex(r, 'تعارض في المصدر: لون واحد بأكواد مختلفة'); continue; }
    eligible += 1;
    const key = `${ik}|${cn}|${cc}`;
    const g = groups.get(key) ?? { key, itemName: r.expected.itemName.trim(), itemCode: r.expected.itemCode.trim(), colorName: r.expected.colorName.trim(),
      colorCode: r.expected.colorCode.trim(), rollIds: [], barcodes: [], meters: 0, fromItems: [] };
    g.rollIds.push(r.rollId); g.barcodes.push(r.barcode); g.meters += r.qtyCurrent ?? 0;
    const from = `${r.current.itemName}/${r.current.itemCode}`;
    if (!g.fromItems.includes(from)) g.fromItems.push(from);
    groups.set(key, g);
  }
  return { groups: [...groups.values()], excluded, eligibleRolls: eligible };
}

async function resolveItem(c: PoolClient, companyId: string, g: PlanGroup) {
  const found = await findFabricItemByNameAndCode(c, companyId, g.itemName, g.itemCode);
  if (found) return found.id;
  const base = await resolveFabricItemInternalCode(c, companyId, g.itemName, g.itemCode);
  for (let n = 0; n < 50; n++) {
    const internal = n ? `${base}-${n + 1}` : base;
    await c.query('SAVEPOINT tax_item');
    try {
      const ins = await c.query(
        `INSERT INTO fabric_items(company_id, internal_code, supplier_code, name, unit) VALUES ($1,$2,$3,$4,'meter') RETURNING id`,
        [companyId, internal, g.itemCode || null, g.itemName]);
      await c.query('RELEASE SAVEPOINT tax_item');
      return ins.rows[0].id as string;
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT tax_item'); await c.query('RELEASE SAVEPOINT tax_item');
      if ((e as { code?: string }).code !== '23505') throw e;
    }
  }
  throw new Error('تعذّر توليد كود داخلي فريد للخامة');
}

async function resolveColor(c: PoolClient, companyId: string, itemId: string, g: PlanGroup) {
  const isolated = await resolveIsolatedColorForItem(c as never, {
    companyId,
    itemId,
    nameAr: g.colorName,
    colorCode: g.colorCode,
    allowCreate: true,
    throwOnInactive: true,
    matchCodeAsCommercial: false,
  });
  return isolated.id!;
}

export interface ApplyCorrectionInput {
  companyId: string; userId: string | null; reason: string; requestKey: string;
  batchIds?: string[]; onlyRollIds?: string[]; excludeRollIds?: string[];
}

/** داخل معاملة يملكها المستدعي. كل مجموعة = عملية مسجّلة قابلة للتراجع. */
export async function applyCorrection(c: PoolClient, input: ApplyCorrectionInput) {
  if (!input.reason?.trim()) throw Object.assign(new Error('سبب العملية مطلوب'), { code: 'VALIDATION' });
  const skip = new Set(input.excludeRollIds ?? []);
  const operations: Array<{ operationId: string; rolls: number; itemName: string; colorName: string; duplicate: boolean }> = [];
  let skipped: Array<{ barcode: string; reason: string }> = [];
  let plan: CorrectionPlan = { groups: [], excluded: [], eligibleRolls: 0 };
  // تمريرات متتالية: تصحيح مجموعة قد يرفع تعارض لون كان يمنع مجموعة أخرى
  for (let pass = 1; pass <= 5; pass += 1) {
    plan = await planCorrection(input.companyId, { batchIds: input.batchIds, onlyRollIds: input.onlyRollIds }, c as never);
    skipped = [];
    let applied = 0;
    for (const g of plan.groups) {
      const idx = g.rollIds.map((id, i) => ({ id, bc: g.barcodes[i] })).filter((x) => !skip.has(x.id));
      if (!idx.length) continue;
      const itemId = await resolveItem(c, input.companyId, g);
      const conflict = await findColorConflictForItem(c as never, input.companyId, itemId, g.colorName, g.colorCode, idx.map((x) => x.id));
      if (conflict) { idx.forEach((x) => skipped.push({ barcode: x.bc, reason: conflict })); continue; }
      const colorId = await resolveColor(c, input.companyId, itemId, g);
      const sig = createHash('sha1').update(g.key + idx.map((x) => x.id).sort().join(',')).digest('hex').slice(0, 20);
      const res = await applyRelink(c as never, {
        companyId: input.companyId, userId: input.userId, rollIds: idx.map((x) => x.id), targetItemId: itemId, targetColorId: colorId,
        reason: input.reason, requestKey: `${input.requestKey}:${sig}`, opType: 'BULK_CORRECTION',
      });
      operations.push({ operationId: res.operationId, rolls: idx.length, itemName: g.itemName, colorName: g.colorName, duplicate: res.duplicate });
      if (!res.duplicate) applied += idx.length;
    }
    if (!applied) break;
  }
  return { operations, skipped, excluded: plan.excluded, eligibleRolls: plan.eligibleRolls };
}
