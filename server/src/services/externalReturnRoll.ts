import type { PoolClient } from 'pg';
import { generateBarcode, calcWeight, collectBarcodeConflicts, barcodeConflictError } from '../utils/rollHelpers.js';
import type { FailedLine } from '../middleware/errorHandler.js';
import { findOrCreateColor } from './purchaseInvoiceService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export interface ReturnedRollInput {
  companyId: string; userId: string; jobId: string; jobNo: string; supplierId: string; batchId: string;
  warehouseId: string; locationId?: string | null;
  itemId: string; variantId?: string | null;
  colorId?: string | null; colorName?: string; colorCode?: string; fallbackColorId?: string | null;
  barcode?: string; lotNo?: string | null; /** WEIGHT: lengthM هو الكيلوغرامات نفسها (مهمة بوحدة الكيلو). */ entryBasis?: 'LENGTH' | 'WEIGHT'; lengthM: number; weightKg?: number | null; widthCm?: number | string | null; gsm?: number | string | null;
  unitCost?: number | string | null; currency?: string | null;
  defective: boolean; defectReason?: 'DYE_HOUSE' | 'INTERNAL_KNITTING' | 'OTHER'; responsibleParty?: string; notes?: string;
  /** سطر الإرسال الأصل؛ null للاستلام المرحّل من البرنامج القديم (لا إرسالية سابقة). */
  source?: { lineId: string; rollId: string; barcode: string | null } | null;
  /** رقم التوب في قائمة الاستلام (يبدأ من 1): يُرفق بالخطأ ليعرف المستخدم أي توب أوقف الحفظ. */
  lineNo?: number;
}

/**
 * المنطق الوحيد لتعريف التوب الراجع من المصنعية (الباركود، الجودة والحجز، اللون والخامة والفاريانت، الوزن المحسوب، المستودع، حركة الاستلام).
 * يستخدمه الاستلام التفصيلي الحالي والاستلام المرحّل معاً كي لا يختلف احتساب المخزون أو البيانات بين المسارين.
 */
export async function createReturnedRoll(db: Pick<PoolClient, 'query'>, i: ReturnedRollInput): Promise<{ rollId: string; returnLineId: string; barcode: string }> {
  try {
    return await insertReturnedRoll(db, i);
  } catch (error) {
    if (i.lineNo && error instanceof Error) {
      const failedLine: FailedLine = { line: i.lineNo, barcode: i.barcode, colorName: i.colorName, colorCode: i.colorCode };
      Object.assign(error, { failedLine });
    }
    throw error;
  }
}

async function insertReturnedRoll(db: Pick<PoolClient, 'query'>, i: ReturnedRollInput): Promise<{ rollId: string; returnLineId: string; barcode: string }> {
  const { companyId } = i;
  if (i.defective && (!i.defectReason || !i.responsibleParty)) fail('سبب العيب والجهة المسؤولة مطلوبان');
  if (i.colorId && !(await db.query('SELECT 1 FROM fabric_colors WHERE company_id=$1 AND id=$2', [companyId, i.colorId])).rows.length) fail('اللون غير صالح');
  if (!(await db.query('SELECT 1 FROM fabric_items WHERE company_id=$1 AND id=$2', [companyId, i.itemId])).rows.length) fail('الخامة غير صالحة');
  if (i.variantId && !(await db.query('SELECT 1 FROM fabric_item_variants WHERE company_id=$1 AND id=$2 AND item_id=$3', [companyId, i.variantId, i.itemId])).rows.length) fail('فاريانت الخامة غير صالح');
  const barcode = i.barcode || await generateBarcode(db as PoolClient, companyId);
  // الباركود لا يُستبدل تلقائياً أبداً بعد تخصيصه (قد يكون طُبع): التعارض يُرفض باسم الباركود.
  const clash = await collectBarcodeConflicts(db as PoolClient, companyId, i.userId, [barcode]);
  if (clash.length) throw barcodeConflictError(clash);
  const status = i.defective ? 'RESERVED' : 'AVAILABLE';
  const colorId = i.colorName || i.colorCode ? await findOrCreateColor(db as PoolClient, companyId, i.colorName || '', i.colorCode || '', i.itemId) : i.colorId ?? i.fallbackColorId ?? null;
  const width = i.widthCm == null ? null : Number(i.widthCm), gsm = i.gsm == null ? null : Number(i.gsm);
  const byKg = i.entryBasis === 'WEIGHT';
  if (byKg && !(i.lengthM > 0)) fail('الوزن مطلوب للتوب المُدخل بالكيلو');
  const calculatedWeight = byKg ? null : calcWeight(i.lengthM, width, gsm);
  const weightKg = byKg ? i.lengthM : (i.weightKg ?? null);
  const roll = (await db.query(
    `INSERT INTO fabric_rolls(company_id,item_id,color_id,supplier_id,warehouse_id,location_id,barcode,
      length_m,actual_weight_kg,width_cm,gsm,unit_cost,currency_code,status,notes,created_by_user_id,calculated_weight_kg,variant_id,lot_no,entry_basis)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
    [companyId, i.itemId, colorId, i.supplierId, i.warehouseId, i.locationId || null, barcode, i.lengthM, weightKg, width, gsm, i.unitCost ?? null, i.currency ?? null, status, i.notes || null, i.userId, calculatedWeight, i.variantId ?? null, i.lotNo?.trim() || null, byKg ? 'WEIGHT' : 'LENGTH'])).rows[0];
  await db.query(
    `INSERT INTO inventory_movements(company_id,roll_id,movement_type,to_warehouse_id,to_location_id,new_status,length_delta_m,weight_delta_kg,reference_type,reference_id,reference_no,created_by_user_id)
     VALUES($1,$2,'EXTERNAL_JOB_RETURNED',$3,$4,$5,$6,$7,'EXTERNAL_JOB_RETURN',$8,$9,$10)`,
    [companyId, roll.id, i.warehouseId, i.locationId || null, status, i.lengthM, weightKg, i.batchId, i.jobNo, i.userId]);
  const rl = (await db.query(
    `INSERT INTO external_job_return_lines(company_id,job_id,batch_id,source_line_id,source_roll_id,original_barcode,result_roll_id,length_m,weight_kg,defective,defect_reason,responsible_party,notes)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [companyId, i.jobId, i.batchId, i.source?.lineId ?? null, i.source?.rollId ?? null, i.source?.barcode ?? null, roll.id, i.lengthM, weightKg, i.defective, i.defectReason || null, i.responsibleParty || null, i.notes || null])).rows[0];
  return { rollId: roll.id as string, returnLineId: rl.id as string, barcode };
}
