import { resolveMaterialCode } from '../utils/rollBarcodeAsCode.js';
import { findFabricItemByNameAndCode, resolveFabricItemInternalCode, stageMatchSql } from '../utils/fabricItemIdentity.js';
import { allocateUniqueInternalCode } from '../utils/importItemCodes.js';
import { assertFreshVersion } from './realtimeSync.js';
import { legacyCosts, newRollUnitCost, nextRollCost, replaceGeneralBase, rollCostLoadedSql, rollUnitCostFromLinePrice, syncPurchaseLineRollCost } from './purchaseRollCostService.js';
import { PURCHASE_NEEDS_PRICING_SQL, PURCHASE_PRICING_STATE_SQL } from './pricingQueueService.js';
import { checkCategoryNode } from './fabricCategoryGuard.js';
import { commercialColorCode, sameColorCode } from '../utils/colorIdentity.js';
import { commercialItemCode } from '../utils/commercialItemCode.js';
import { findColorConflictForItem } from '../utils/classificationConflict.js';
import { resolveIsolatedColorForItem } from '../utils/isolatedColorResolver.js';
import type { PoolClient } from 'pg';
import { findNodeForStage } from './fabricCategoryStage.js';
import { resolveEntryStage, type FabricStage } from '../utils/fabricStageResolve.js';
import { z } from 'zod';
import { postPurchaseInvoiceToGl, reversePurchaseInvoiceGl } from './glPostingService.js';
import { confirmedReturnsOf } from './voucherInvoiceLink.js';
import { applyVoucherConfirmation, cancelConfirmedVoucher, insertDraftVoucher } from './voucherCashboxService.js';
import { lockInvoicePayment, lockVoucherForParentCancel, saveVoucherBalanceSnapshot } from './voucherBalanceSnapshot.js';
import { invoiceLineSchema, paymentStatuses, quantityToMeters, resolveInvoiceRate } from './salesInvoiceService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { calcWeight, generateBarcode, archiveFabricRollBarcode, barcodeSaveBlocker } from '../utils/rollHelpers.js';
import { yarnBarcode } from './yarnDomainService.js';
import { consumedLengthSql, purchasedWeightSql } from './rollReceivedQuantity.js';
import { scanDynamicFkRefs } from './rollBulkStatusService.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import {
  matchPurchaseLineAgainstProcessingDispatches,
  releasePurchaseInvoiceMatches,
  restorePurchaseInvoiceMatches,
} from './externalJobPurchaseMatchingService.js';
import {
  allocateHeaderDiscountToLines,
  computePaymentApplication,
  convertAmountToInvoiceCurrency,
  INVOICE_AMOUNT_EPS,
  validateInvoiceLineAmounts,
} from './invoiceAmountHelpers.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

type DbQuery = Pick<PoolClient, 'query'>;

const EPS = INVOICE_AMOUNT_EPS;

export type PurchaseInvoiceStockBlock = {
  rollId: string;
  barcode: string;
  reason: string;
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function computeUsd(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round2(amountOriginal / exchangeRateToUsd);
}

function computeUsd4(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round4(amountOriginal / exchangeRateToUsd);
}

function cleanText(v: unknown): string {
  return String(v ?? '').trim();
}

/**
 * حقل مواصفة اختياري (عرض / GSM / وزن): الفارغ والصفر والسالب يعني «غير مُدخل» فيُحفظ NULL.
 * (Number('') و Number(null) يعطيان 0 فكان القيد gsm > 0 يفشل استلام الفاتورة.)
 */
export function cleanOptionalPositive(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function slugCode(v: string): string {
  const s = v
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (s) return s.slice(0, 32);
  let hash = 2166136261;
  for (let i = 0; i < v.length; i++) {
    hash ^= v.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `x${Math.abs(hash >>> 0).toString(16)}`;
}

async function findOrCreateFabricItem(
  client: PoolClient,
  companyId: string,
  materialName: string,
  designCode: string,
  stage: FabricStage | null = null,
): Promise<string> {
  // الهوية = اسم الخامة + كود الخامة + نوع القماش (خام/جاهز) — لا يُربط خام بجاهز لتطابق الاسم والكود.
  if (materialName && designCode) {
    const pair = await findFabricItemByNameAndCode(client, companyId, materialName, designCode, stage);
    if (pair) return pair.id;
  } else if (designCode) {
    const byCode = await client.query<{ id: string }>(
      `SELECT id FROM fabric_items
       WHERE company_id=$1
         AND (lower(trim(internal_code))=lower(trim($2)) OR lower(trim(coalesce(supplier_code,'')))=lower(trim($2)))
         AND ${stageMatchSql(3)}
       ORDER BY (fabric_stage IS NULL), created_at LIMIT 1`,
      [companyId, designCode, stage],
    );
    if (byCode.rows.length) return byCode.rows[0].id;
  } else if (materialName) {
    const byName = await client.query<{ id: string }>(
      `SELECT id FROM fabric_items
       WHERE company_id=$1 AND lower(trim(name))=lower(trim($2))
         AND ${stageMatchSql(3)}
       ORDER BY (fabric_stage IS NULL), created_at LIMIT 1`,
      [companyId, materialName, stage],
    );
    if (byName.rows.length) return byName.rows[0].id;
  }

  let internalCode = materialName && designCode
    ? await resolveFabricItemInternalCode(client, companyId, materialName, designCode, stage)
    : (designCode || `AUTO-${slugCode(materialName || 'ITEM')}`);
  // internal_code فريد بالشركة (مع احترام المرحلة خام/جاهز وحتى المعطّلة): لا نصطدم بخامة أخرى ولا نغيّر الكود التجاري المحفوظ بـ supplier_code
  internalCode = await allocateUniqueInternalCode(client, companyId, internalCode, { stage });
  const ins = await client.query<{ id: string }>(
    `INSERT INTO fabric_items (company_id, name, internal_code, supplier_code, is_active, fabric_stage)
     VALUES ($1,$2,$3,$4,true,$5)
     RETURNING id`,
    [companyId, materialName || internalCode, internalCode, designCode || null, stage],
  );
  return ins.rows[0].id;
}

async function findOrCreateYarnItem(
  client: PoolClient,
  companyId: string,
  materialName: string,
  designCode: string,
): Promise<string> {
  const byCode = designCode
    ? await client.query<{ id: string }>(
        `SELECT id FROM fabric_items
         WHERE company_id=$1 AND unit='kg' AND lower(trim(internal_code))=lower(trim($2))
         LIMIT 1`,
        [companyId, designCode],
      )
    : { rows: [] as { id: string }[] };
  if (byCode.rows.length) return byCode.rows[0].id;

  const byName = materialName
    ? await client.query<{ id: string }>(
        `SELECT id FROM fabric_items
         WHERE company_id=$1 AND unit='kg' AND lower(trim(name))=lower(trim($2))
         LIMIT 1`,
        [companyId, materialName],
      )
    : { rows: [] as { id: string }[] };
  if (byName.rows.length) return byName.rows[0].id;

  const internalCode = designCode || `AUTO-YARN-${slugCode(materialName || 'ITEM')}`;
  try {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO fabric_items (company_id, name, internal_code, supplier_code, is_active, unit)
       VALUES ($1,$2,$3,$4,true,'kg')
       RETURNING id`,
      [companyId, materialName || internalCode, internalCode, null],
    );
    return ins.rows[0].id;
  } catch (e: unknown) {
    if ((e as { code?: string }).code !== '23505') throw e;
    const again = await client.query<{ id: string }>(
      `SELECT id FROM fabric_items
       WHERE company_id=$1 AND unit='kg' AND lower(trim(internal_code))=lower(trim($2))
       LIMIT 1`,
      [companyId, internalCode],
    );
    if (!again.rows.length) throw e;
    return again.rows[0].id;
  }
}

export async function findOrCreateColor(
  client: PoolClient,
  companyId: string,
  colorName: string,
  colorCode: string,
  /** الخامة المستهدفة (اختياري): تُستعمل لحسم لون بلا كود ولفحص التعارض قبل الإنشاء. */
  itemId?: string | null,
): Promise<string | null> {
  if (!colorName && !colorCode) return null;
  // كود اللون التجاري = عقدة المستوى الرابع فقط؛ لا يُنسخ الاسم إلى الكود، والكود 0/الفارغ = بلا كود.
  const code = commercialColorCode(colorCode, colorName);
  if (colorName) {
    if (itemId && code) {
      const conflict = await findColorConflictForItem(client, companyId, itemId, colorName, code);
      if (conflict) throw Object.assign(new Error(`تعارض تصنيف: ${conflict}`), { code: 'CLASSIFICATION_CONFLICT', statusCode: 409 });
      const isolated = await resolveIsolatedColorForItem(client, {
        companyId,
        itemId,
        nameAr: colorName,
        colorCode: code,
        allowCreate: false,
        matchCodeAsCommercial: false,
      });
      if (isolated.id) return isolated.id;
      // ربط الكود لاحقاً بلا تكرار: لون ضمن نفس الشركة بلا كود غير مستعمل إطلاقاً (لا أتواب/متغيرات/كارتيلات/خيوط)
      const candsNoCode = (await client.query<{ id: string; color_code: string | null; name_ar: string | null; name_tr: string | null }>(
        `SELECT id, color_code, name_ar, name_tr FROM fabric_colors
          WHERE company_id=$1 AND is_active
            AND lower(trim(coalesce(NULLIF(trim(coalesce(name_ar,'')), ''), name_tr, '')))=lower(trim($2))
          ORDER BY created_at`, [companyId, colorName])).rows;
      const realCode = (c: { color_code: string | null; name_ar: string | null; name_tr: string | null }) => commercialColorCode(c.color_code, c.name_ar, c.name_tr);
      for (const c of candsNoCode.filter((x) => !realCode(x))) {
        const used = (await client.query<{ n: string }>(
          `SELECT ((SELECT count(*) FROM fabric_rolls WHERE color_id=$1) + (SELECT count(*) FROM fabric_item_variants WHERE color_id=$1)
                 + (SELECT count(*) FROM cartela_label_colors WHERE fabric_color_id=$1) + (SELECT count(*) FROM yarn_lots WHERE color_id=$1))::text AS n`, [c.id])).rows[0];
        if (Number(used?.n ?? 0) === 0) {
          await client.query(`UPDATE fabric_colors SET color_code=$2, updated_at=now() WHERE id=$1 AND company_id=$3`, [c.id, code, companyId]);
          return c.id;
        }
      }
      const created = await resolveIsolatedColorForItem(client, {
        companyId,
        itemId,
        nameAr: colorName,
        colorCode: code,
        allowCreate: true,
        matchCodeAsCommercial: false,
      });
      return created.id;
    }

    const cands = (await client.query<{ id: string; color_code: string | null; name_ar: string | null; name_tr: string | null }>(
      `SELECT id, color_code, name_ar, name_tr FROM fabric_colors
        WHERE (company_id=$1 OR company_id IS NULL) AND is_active
          AND lower(trim(coalesce(NULLIF(trim(coalesce(name_ar,'')), ''), name_tr, '')))=lower(trim($2))
        ORDER BY created_at`, [companyId, colorName])).rows;
    const realCode = (c: { color_code: string | null; name_ar: string | null; name_tr: string | null }) => commercialColorCode(c.color_code, c.name_ar, c.name_tr);
    if (code) {
      const hit = cands.find((c) => sameColorCode(realCode(c), code));
      if (hit) return hit.id;
      for (const c of cands.filter((x) => !realCode(x))) {
        const used = (await client.query<{ n: string }>(
          `SELECT ((SELECT count(*) FROM fabric_rolls WHERE color_id=$1) + (SELECT count(*) FROM fabric_item_variants WHERE color_id=$1)
                 + (SELECT count(*) FROM cartela_label_colors WHERE fabric_color_id=$1) + (SELECT count(*) FROM yarn_lots WHERE color_id=$1))::text AS n`, [c.id])).rows[0];
        if (Number(used?.n ?? 0) === 0 && (await client.query(`UPDATE fabric_colors SET color_code=$2, updated_at=now() WHERE id=$1 AND company_id=$3 RETURNING id`, [c.id, code, companyId])).rows.length) {
          return c.id;
        }
      }
    } else if (cands.length) {
      // بلا كود في المستند: إن كانت هناك خامة محددة، نفضل لون الخامة المستقل أو لوناً غير مستعمل إطلاقاً ضمن الشركة فقط دون مشاركة مع خامة أخرى
      if (itemId) {
        const isolatedNoCode = await resolveIsolatedColorForItem(client, {
          companyId,
          itemId,
          nameAr: colorName,
          colorCode: '',
          allowCreate: false,
          matchCodeAsCommercial: false,
        });
        if (isolatedNoCode.id) return isolatedNoCode.id;
        const companyCands = (await client.query<{ id: string; color_code: string | null; name_ar: string | null; name_tr: string | null }>(
          `SELECT id, color_code, name_ar, name_tr FROM fabric_colors
            WHERE company_id=$1 AND is_active
              AND lower(trim(coalesce(NULLIF(trim(coalesce(name_ar,'')), ''), name_tr, '')))=lower(trim($2))
            ORDER BY created_at`,
          [companyId, colorName],
        )).rows;
        if (!companyCands.length) {
          return (await resolveIsolatedColorForItem(client, { companyId, itemId, nameAr: colorName, colorCode: '', allowCreate: true, matchCodeAsCommercial: false })).id;
        }
        const ownCands = (await client.query<{ id: string; color_code: string | null; name_ar: string | null; name_tr: string | null }>(
          `SELECT DISTINCT fc.id, fc.color_code, fc.name_ar, fc.name_tr FROM fabric_colors fc
            WHERE fc.company_id=$1 AND fc.is_active
              AND lower(trim(coalesce(NULLIF(trim(coalesce(fc.name_ar,'')), ''), fc.name_tr, '')))=lower(trim($2))
              AND EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.company_id=$1 AND r.item_id=$3 AND r.color_id=fc.id)`,
          [companyId, colorName, itemId],
        )).rows;
        const pool = ownCands.length ? ownCands : companyCands;
        const distinct = new Set(pool.map((c) => realCode(c).toLowerCase()));
        if (distinct.size === 1) {
          const onlyCode = realCode(pool[0]);
          if (onlyCode) {
            return (await resolveIsolatedColorForItem(client, { companyId, itemId, nameAr: colorName, colorCode: onlyCode, allowCreate: true, matchCodeAsCommercial: false })).id;
          }
          const usedOther = Number((await client.query<{ n: string }>(
            `SELECT (
               (SELECT count(*) FROM fabric_rolls WHERE color_id=$1 AND (company_id<>$2 OR item_id<>$3))
               + (SELECT count(*) FROM fabric_item_variants WHERE color_id=$1 AND (company_id<>$2 OR item_id<>$3))
               + (SELECT count(*) FROM cartela_label_colors c LEFT JOIN cartela_labels cl ON cl.id=c.cartela_label_id
                   WHERE c.fabric_color_id=$1 AND (c.company_id<>$2 OR cl.fabric_item_id IS NULL OR cl.fabric_item_id<>$3))
               + (SELECT count(*) FROM yarn_lots WHERE color_id=$1)
             )::text AS n`,
            [pool[0].id, companyId, itemId],
          )).rows[0]?.n ?? '0');
          if (usedOther === 0 && pool[0].id) return pool[0].id;
          return (await resolveIsolatedColorForItem(client, { companyId, itemId, nameAr: colorName, colorCode: '', allowCreate: true, matchCodeAsCommercial: false })).id;
        }
        throw Object.assign(new Error(`اللون «${colorName}» له أكثر من كود تجاري محتمل (${[...new Set(pool.map((c) => realCode(c)))].join(' / ')}) — حدّد كود اللون ولن يختار النظام أحدها تلقائياً`), { code: 'AMBIGUOUS_COLOR_CODE', statusCode: 409 });
      }
      const noCode = cands.filter((c) => !realCode(c));
      if (noCode.length) return noCode[0].id;
      const distinct = new Set(cands.map((c) => realCode(c).toLowerCase()));
      if (distinct.size === 1) return cands[0].id;
      throw Object.assign(new Error(`اللون «${colorName}» له أكثر من كود تجاري محتمل (${[...new Set(cands.map((c) => realCode(c)))].join(' / ')}) — حدّد كود اللون ولن يختار النظام أحدها تلقائياً`), { code: 'AMBIGUOUS_COLOR_CODE', statusCode: 409 });
    }
  } else if (code) {
    if (itemId) {
      const isolatedByCode = await resolveIsolatedColorForItem(client, {
        companyId,
        itemId,
        nameAr: '',
        colorCode: code,
        allowCreate: true,
        matchCodeAsCommercial: false,
      });
      return isolatedByCode.id;
    }
    const byColorCode = await client.query<{ id: string }>(
      `SELECT id FROM fabric_colors
       WHERE (company_id=$1 OR company_id IS NULL) AND lower(trim(color_code))=lower(trim($2))
       ORDER BY created_at LIMIT 1`,
      [companyId, code],
    );
    if (byColorCode.rows.length) return byColorCode.rows[0].id;
  }

  const ins = await client.query<{ id: string }>(
    `INSERT INTO fabric_colors (company_id, name_ar, name_tr, color_code, supplier_color_code, is_active)
     VALUES ($1,$2,$3,$4,$5,true)
     RETURNING id`,
    [companyId, colorName || code || 'لون', '', code || null, null],
  );
  return ins.rows[0].id;
}

async function ensureCategoryNode(
  client: PoolClient,
  companyId: string,
  parentId: string | null,
  name: string,
  stage: FabricStage | null = null,
): Promise<string> {
  const byName = await findNodeForStage(client, companyId, parentId, name, stage);
  if (byName) return byName;

  // حاجز التكرار: كود ثانٍ للون نفسه أو كود مستعمل للون آخر لا يُنشأ (الشجرة للتنقل؛ الأتواب لا تتأثر)
  if (parentId) {
    const conflict = await checkCategoryNode(client, companyId, { parentId, name, stage });
    if (conflict) return String(conflict.details.existingId ?? parentId);
  }

  try {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO fabric_categories (company_id, parent_id, code, name, is_active, fabric_stage)
       VALUES ($1,$2,$3,$3,true,$4)
       RETURNING id`,
      [companyId, parentId, name, parentId ? stage : null],
    );
    return ins.rows[0].id;
  } catch (e: unknown) {
    if ((e as { code?: string }).code !== '23505') throw e;
    const again = await client.query<{ id: string }>(
      `SELECT id FROM fabric_categories
       WHERE company_id=$1 AND parent_id IS NOT DISTINCT FROM $2
         AND lower(trim(name))=lower(trim($3))
       LIMIT 1`,
      [companyId, parentId, name],
    );
    if (!again.rows.length) throw e;
    return again.rows[0].id;
  }
}

async function ensureFabricCategoryChain(
  client: PoolClient,
  companyId: string,
  materialName: string,
  designCode: string,
  colorName: string,
  colorCode: string,
  stage: FabricStage | null = null,
): Promise<void> {
  const mName = materialName || 'خامة غير محددة';
  const dCode = designCode || mName;
  const cName = colorName || 'لون غير محدد';
  const cCode = commercialColorCode(colorCode, colorName);

  const l1 = await ensureCategoryNode(client, companyId, null, mName);
  const l2 = await ensureCategoryNode(client, companyId, l1, dCode, stage);
  const l3 = await ensureCategoryNode(client, companyId, l2, cName, stage);
  // المستوى الرابع = الكود التجاري فقط؛ لا يُنشأ بالاسم عند غياب الكود (يبقى اللون بلا كود).
  if (cCode) await ensureCategoryNode(client, companyId, l3, cCode, stage);
}

async function resolveWarehouseForPurchaseInvoice(
  client: PoolClient,
  companyId: string,
  preferredWarehouseId: string | null,
): Promise<string> {
  if (preferredWarehouseId) {
    const ch = await client.query<{ id: string }>(
      `SELECT id FROM warehouses WHERE id=$1 AND company_id=$2 LIMIT 1`,
      [preferredWarehouseId, companyId],
    );
    if (ch.rows.length) return ch.rows[0].id;
  }
  const fallback = await client.query<{ id: string }>(
    `SELECT id FROM warehouses
     WHERE company_id=$1
     ORDER BY created_at ASC
     LIMIT 1`,
    [companyId],
  );
  if (!fallback.rows.length) {
    throw Object.assign(new Error('لا يمكن ترحيل خامات الفاتورة للمخزون بدون مستودع واحد على الأقل'), { code: 'VALIDATION' });
  }
  return fallback.rows[0].id;
}

export function normalizePurchaseLineUnit(v: unknown): unknown {
  if (v === null || v === undefined) return 'meter';
  const s = String(v).trim().toLowerCase();
  return s === '' ? 'meter' : s;
}

/** سطر فاتورة الشراء: الوحدات تشمل الطرد والقطعة، وmaterialKind يحدد نوع المادة (قماش/خيط/أخرى). */
const purchaseLineSchema = invoiceLineSchema.extend({
  unit: z.preprocess(normalizePurchaseLineUnit, z.enum(['meter', 'yard', 'kg', 'package', 'piece']).default('meter')),
  materialKind: z.enum(['FABRIC', 'YARN', 'OTHER']).optional().nullable(),
  /** البند المرجعي من كتالوج المشتريات. */
  catalogItemId: z.string().uuid().optional().nullable(),
  /** السطر المحفوظ الذي يقابله (تعديل فاتورة مؤكدة): سطور بلا توب تُعدَّل في مكانها. */
  lineId: z.string().uuid().optional().nullable(),
});
type PurchaseLine = z.infer<typeof purchaseLineSchema>;

const purchaseInvoiceCreateBaseSchema = z.object({
  /** «استلام عبر المخزن»: المخزن هو من ينشئ الأتواب/الدفعات عند الاستلام، والفاتورة مالية فقط. */
  receiveViaWarehouse: z.boolean().optional(),
  /** طريقة الدفع: نقدي أو آجل (للعرض والتقارير). */
  paymentMethod: z.enum(['CASH', 'CREDIT']).optional().nullable(),
  invoiceNo: z.string().min(1),
  supplierInvoiceNo: z.string().optional().nullable(),
  invoiceDate: z.string().min(1),
  supplierId: z.string().uuid(),
  warehouseId: z.string().uuid().optional().nullable(),
  warehouseLabel: z.string().optional().nullable(),
  currencyCode: z.string().min(1).optional(),
  exchangeRateToUsd: z.coerce.number().optional(),
  /** false (مع عملة غير الدولار) = الفاتورة بعملتها فقط بلا معادل دولار. */
  convertToUsd: z.boolean().optional(),
  notes: z.string().optional().nullable(),
  subtotal: z.coerce.number().nonnegative(),
  discountTotal: z.coerce.number().nonnegative().default(0),
  taxTotal: z.coerce.number().nonnegative().default(0),
  totalAmount: z.coerce.number().nonnegative(),
  paidAmount: z.coerce.number().nonnegative().default(0),
  remainingAmount: z.coerce.number().nonnegative(),
  subtotalUsd: z.coerce.number().nonnegative().optional(),
  discountTotalUsd: z.coerce.number().nonnegative().optional(),
  taxTotalUsd: z.coerce.number().nonnegative().optional(),
  totalAmountUsd: z.coerce.number().nonnegative().optional(),
  paidAmountUsd: z.coerce.number().nonnegative().optional(),
  remainingAmountUsd: z.coerce.number().nonnegative().optional(),
  paymentStatus: z.enum(['unpaid', 'partial', 'paid']).default('unpaid'),
  lines: z.array(purchaseLineSchema).min(1),
  confirm: z.boolean().optional().default(false),
  cashboxId: z.string().uuid().optional().nullable(),
  partyNameForVoucher: z.string().optional().nullable(),
});

export const purchaseInvoiceCreateSchema = purchaseInvoiceCreateBaseSchema.refine(
  (d) => Math.abs(d.subtotal - d.discountTotal + d.taxTotal - d.totalAmount) <= EPS,
  { message: 'إجمالي الفاتورة لا يطابق (المجموع − الخصم + الضريبة)', path: ['totalAmount'] },
);

export const purchaseInvoiceUpdateDraftSchema = purchaseInvoiceCreateBaseSchema
  .omit({ confirm: true })
  .partial({ lines: true })
  .refine(
    (d) => {
      const subtotal = d.subtotal;
      const discount = d.discountTotal ?? 0;
      const tax = d.taxTotal ?? 0;
      const total = d.totalAmount;
      if (subtotal == null || total == null) return true;
      return Math.abs(subtotal - discount + tax - total) <= EPS;
    },
    { message: 'إجمالي الفاتورة لا يطابق (المجموع − الخصم + الضريبة)', path: ['totalAmount'] },
  );

export type PurchaseInvoiceCreateInput = z.infer<typeof purchaseInvoiceCreateSchema>;

function preparePurchaseInvoiceLines(
  lines: PurchaseLine[],
  discountTotal: number,
  subtotal: number,
  taxTotal: number,
  totalAmount: number,
): PurchaseLine[] {
  const allocated = allocateHeaderDiscountToLines(lines, discountTotal);
  validateInvoiceLineAmounts(allocated, subtotal, discountTotal, taxTotal, totalAmount);
  return allocated as PurchaseLine[];
}

async function assertSupplier(client: PoolClient, companyId: string, supplierId: string): Promise<{ name: string }> {
  const r = await client.query<{ name: string }>(
    `SELECT name FROM suppliers WHERE id=$1 AND company_id=$2`,
    [supplierId, companyId],
  );
  if (!r.rows.length) {
    throw Object.assign(new Error('المورد غير موجود'), { code: 'NOT_FOUND' });
  }
  return r.rows[0];
}

async function insertPurchaseLines(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  exchangeRateToUsd: number,
  lines: PurchaseLine[],
): Promise<void> {
  let i = 0;
  for (const ln of lines) {
    i++;
    const unitCostUsd = (ln as any).unitPriceUsd ?? computeUsd4(ln.unitPrice, exchangeRateToUsd);
    const lineDiscountUsd = (ln as any).lineDiscountUsd ?? computeUsd(ln.lineDiscount, exchangeRateToUsd);
    const lineTaxUsd = (ln as any).lineTaxUsd ?? computeUsd(ln.lineTax, exchangeRateToUsd);
    const lineTotalUsd = (exchangeRateToUsd > 0 ? (ln as any).lineTotalUsd : 0) ?? computeUsd(ln.lineTotal, exchangeRateToUsd);
    await client.query(
      `INSERT INTO purchase_invoice_lines (
         company_id, invoice_id, line_no, fabric_roll_id, yarn_lot_id, fabric_item_id, variant_id, warehouse_id,
         description, quantity, unit, unit_cost, line_discount, line_tax, line_total,
         unit_cost_usd, line_discount_usd, line_tax_usd, line_total_usd, metadata, material_kind, catalog_item_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22)`,
      [
        companyId,
        invoiceId,
        i,
        ln.fabricRollId ?? null,
        ln.yarnLotId ?? null,
        ln.fabricItemId ?? null,
        ln.variantId ?? null,
        ln.warehouseId ?? null,
        ln.description ?? '',
        ln.quantity,
        ln.unit,
        ln.unitPrice,
        ln.lineDiscount,
        ln.lineTax,
        ln.lineTotal,
        unitCostUsd,
        lineDiscountUsd,
        lineTaxUsd,
        lineTotalUsd,
        JSON.stringify(ln.metadata ?? {}),
        ln.materialKind ?? (ln.unit === 'kg' && ln.commodityType === 'FABRIC' ? 'FABRIC' : null),
        (ln as { catalogItemId?: string | null }).catalogItemId ?? null,
      ],
    );
  }
}

export async function listPurchaseInvoices(
  db: DbQuery,
  companyId: string,
  opts: {
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    supplierId?: string;
    documentStatus?: string;
    /** حالة التسعير: WAITING / PARTIAL / FULL / APPROVED / NEEDS_PRICING */
    pricingState?: string;
    page?: number;
    pageSize?: number;
    /** N-0034: مستودعات المستخدم المسموحة (null/غير مُمرَّر = بلا تقييد). */
    warehouseScope?: string[] | null;
  },
): Promise<{
  rows: unknown[];
  total: number;
  page: number;
  pageSize: number;
  counts: { needsPricing: number };
}> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  const baseConds: string[] = ['pi.company_id = $1'];
  const baseParams: unknown[] = [companyId];
  let p = 2;
  if (opts.warehouseScope) {
    baseConds.push(`pi.warehouse_id = ANY($${p}::uuid[])`);
    baseParams.push(opts.warehouseScope);
    p++;
  }

  if (opts.search?.trim()) {
    baseConds.push(`(pi.invoice_no ILIKE $${p} OR s.name ILIKE $${p} OR COALESCE(s.code, '') ILIKE $${p})`);
    baseParams.push(`%${opts.search.trim()}%`);
    p++;
  }
  if (opts.dateFrom) {
    baseConds.push(`pi.invoice_date >= $${p}::date`);
    baseParams.push(opts.dateFrom);
    p++;
  }
  if (opts.dateTo) {
    baseConds.push(`pi.invoice_date <= $${p}::date`);
    baseParams.push(opts.dateTo);
    p++;
  }
  if (opts.supplierId) {
    baseConds.push(`pi.supplier_id = $${p}::uuid`);
    baseParams.push(opts.supplierId);
    p++;
  }
  if (opts.documentStatus === 'ALL') {
    /* include voided and every status */
  } else if (opts.documentStatus && ['DRAFT', 'CONFIRMED', 'VOIDED'].includes(opts.documentStatus)) {
    baseConds.push(`pi.document_status = $${p}`);
    baseParams.push(opts.documentStatus);
    p++;
  } else {
    // Default list: hide cancelled test invoices from daily operations
    baseConds.push(`pi.document_status <> 'VOIDED'`);
  }

  const conds = [...baseConds];
  const params = [...baseParams];
  if (opts.pricingState && ['WAITING', 'PARTIAL', 'FULL', 'APPROVED', 'NEEDS_PRICING'].includes(opts.pricingState)) {
    if (opts.pricingState === 'NEEDS_PRICING') {
      conds.push(PURCHASE_NEEDS_PRICING_SQL);
    } else {
      conds.push(`${PURCHASE_PRICING_STATE_SQL} = $${p}`);
      params.push(opts.pricingState);
      p++;
    }
  }

  const baseWhere = baseConds.join(' AND ');
  const where = conds.join(' AND ');
  const [rows, countRow, pricingCountsRow] = await Promise.all([
    db.query(
      `SELECT pi.*,
              COALESCE(ret_hdr.returned_amount, 0)::numeric(14,2) AS returned_amount,
              GREATEST(0, pi.total_amount - pi.paid_amount - COALESCE(ret_hdr.returned_amount, 0))::numeric(14,2) AS remaining_amount,
              GREATEST(0, COALESCE(pi.total_amount_usd, pi.total_amount) - COALESCE(pi.paid_amount_usd, pi.paid_amount) - COALESCE(ret_hdr.returned_amount_usd, 0))::numeric(14,2) AS remaining_amount_usd,
              s.name AS supplier_name, ${PURCHASE_NEEDS_PRICING_SQL} AS needs_pricing, ${PURCHASE_PRICING_STATE_SQL} AS pricing_state
       FROM purchase_invoices pi
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ri.total_amount), 0) AS returned_amount,
                COALESCE(SUM(COALESCE(ri.total_amount_usd, ri.total_amount)), 0) AS returned_amount_usd
         FROM return_invoices ri
         WHERE ri.company_id = pi.company_id AND ri.original_purchase_invoice_id = pi.id AND ri.status = 'CONFIRMED'
       ) ret_hdr ON true
       INNER JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
       WHERE ${where}
       ORDER BY pi.invoice_date DESC, pi.created_at DESC, pi.id DESC
       LIMIT $${p} OFFSET $${p + 1}`,
      [...params, pageSize, offset],
    ),
    db.query(
      `SELECT COUNT(*)::int AS total
       FROM purchase_invoices pi
       INNER JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
       WHERE ${where}`,
      params,
    ),
    db.query(
      `SELECT COUNT(*) FILTER (WHERE ${PURCHASE_NEEDS_PRICING_SQL})::int AS needs_pricing
       FROM purchase_invoices pi
       INNER JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
       WHERE ${baseWhere}`,
      baseParams,
    ),
  ]);

  return {
    rows: rows.rows,
    total: countRow.rows[0].total,
    page,
    pageSize,
    counts: { needsPricing: Number(pricingCountsRow.rows[0]?.needs_pricing ?? 0) },
  };
}

/** تعديل سعر بعد القص كان يحفظ وزن الباقي على السطر: المحفوظ المساوي للباقي الآن يُعرض بوزن الاستلام. ما كتبه المستخدم غير ذلك يبقى. */
function withReceivedWeight(line: PurchaseLineRow): PurchaseLineRow {
  const { roll_left_kg: left, ...rest } = line;
  const meta = metaOf(line.metadata);
  const stale = [meta.weightKg, meta.weight].some((w) => w != null && w !== '' && left != null && Math.abs(Number(w) - Number(left)) < 0.006);
  if (!stale || line.roll_weight_kg == null || Math.abs(Number(line.roll_weight_kg) - Number(left)) < 0.006) return rest as PurchaseLineRow;
  const { weightKg: _w, weight: _v, ...kept } = meta;
  return { ...rest, metadata: kept } as PurchaseLineRow;
}

type PurchaseLineRow = Record<string, unknown> & { metadata?: unknown; roll_color_name?: string | null; roll_color_code?: string | null; roll_dyed?: boolean };
type LineMeta = Record<string, unknown>;
const metaOf = (v: unknown): LineMeta => (v && typeof v === 'object' ? v as LineMeta : {});
const sameText = (a: unknown, b: unknown) => cleanText(a).toLowerCase() === cleanText(b).toLowerCase();

/** التوب استُلم من مصنعية بلون غير الذي أُرسل به: لونه الحالي ليس لون الشراء. */
const rollDyedSql = (roll: string) => `EXISTS (SELECT 1 FROM external_job_lines ejl WHERE ejl.roll_id = ${roll}.id AND ejl.company_id = ${roll}.company_id
              AND ejl.new_color_id IS NOT NULL AND ejl.new_color_id IS DISTINCT FROM ejl.sent_color_id)`;

/** لون السطر حسب توبه الحالي؛ توب بلا لون أو مطابق للسطر لا يغيّر شيئاً. */
function metaWithRollColor(meta: LineMeta, rollName: unknown, rollCode: unknown): LineMeta {
  const name = cleanText(rollName), code = commercialColorCode(rollCode, name);
  if (!name || (sameText(meta.colorName ?? meta.fabricColor, name) && (!code || sameText(meta.colorCode, code)))) return meta;
  return { ...meta, colorName: name, colorCode: code };
}

/** ما عرضته الشاشة عند الفتح بقي كما هو: المستخدم لم يغيّر لون السطر. undefined = نسخة شاشة قديمة لا ترسله. */
function shownColorUntouched(meta: LineMeta): boolean | undefined {
  if (meta.shownColorName === undefined && meta.shownColorCode === undefined) return undefined;
  return sameText(meta.shownColorName, meta.colorName ?? meta.fabricColor) && sameText(meta.shownColorCode, meta.colorCode);
}

/**
 * ما يُخزَّن على السطر عند الحفظ: بلا حقول العرض، ومع اللون الأصلي (purchaseColorName/Code) إن استُبدل تلقائياً بلون التوب المصحّح،
 * فتبقى شاشات تدقيق الاستيراد تقرأ الأصل. لون كتبه المستخدم بنفسه يصير هو الأصل كما كان دائماً.
 */
function lineMetaToStore(sent: LineMeta, savedMeta: LineMeta | undefined): LineMeta {
  const { shownColorName: _n, shownColorCode: _c, purchaseColorName: _pn, purchaseColorCode: _pc, ...meta } = sent;
  if (!savedMeta || shownColorUntouched(sent) !== true) return meta;
  if (savedMeta.taxonomySnapshotAt !== undefined) meta.taxonomySnapshotAt = savedMeta.taxonomySnapshotAt;
  if (savedMeta.purchaseColorName !== undefined) return { ...meta, purchaseColorName: savedMeta.purchaseColorName, purchaseColorCode: savedMeta.purchaseColorCode ?? '' };
  const name = cleanText(savedMeta.colorName ?? savedMeta.fabricColor), code = cleanText(savedMeta.colorCode);
  if ((!name && !code) || (sameText(name, meta.colorName ?? meta.fabricColor) && sameText(code, meta.colorCode))) return meta;
  return { ...meta, purchaseColorName: name, purchaseColorCode: code };
}

/**
 * سطر الشراء يعرض لون توبه الحالي: إذا صُحّح لون التوب بعد الفاتورة فلا يبقى على السطر اللون القديم، ولا يعيده الحفظ إلى التوب.
 * الفاتورة الملغاة والتوب المصبوغ يبقيان بلون الشراء. القراءة لا تغيّر المخزَّن، بل حفظ الفاتورة.
 */
function shownPurchaseLine({ roll_dyed: dyed, ...line }: PurchaseLineRow, voided: boolean): Record<string, unknown> {
  if (!line.fabric_roll_id) return line;
  const saved = metaOf(line.metadata);
  const meta = voided || dyed ? saved : metaWithRollColor(saved, line.roll_color_name, line.roll_color_code);
  return meta === saved ? line : { ...line, metadata: meta };
}

export async function getPurchaseInvoiceById(
  db: DbQuery,
  companyId: string,
  id: string,
): Promise<{ header: Record<string, unknown>; lines: Record<string, unknown>[] } | null> {
  const h = await db.query(
    `SELECT pi.*,
            COALESCE(ret_hdr.returned_amount, 0)::numeric(14,2) AS returned_amount,
            GREATEST(0, pi.total_amount - pi.paid_amount - COALESCE(ret_hdr.returned_amount, 0))::numeric(14,2) AS remaining_amount,
            GREATEST(0, COALESCE(pi.total_amount_usd, pi.total_amount) - COALESCE(pi.paid_amount_usd, pi.paid_amount) - COALESCE(ret_hdr.returned_amount_usd, 0))::numeric(14,2) AS remaining_amount_usd,
            s.name AS supplier_name, s.phone AS supplier_phone, s.address AS supplier_address
     FROM purchase_invoices pi
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(ri.total_amount), 0) AS returned_amount,
              COALESCE(SUM(COALESCE(ri.total_amount_usd, ri.total_amount)), 0) AS returned_amount_usd
       FROM return_invoices ri
       WHERE ri.company_id = pi.company_id AND ri.original_purchase_invoice_id = pi.id AND ri.status = 'CONFIRMED'
     ) ret_hdr ON true
     INNER JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
     WHERE pi.id=$1 AND pi.company_id=$2`,
    [id, companyId],
  );
  if (!h.rows.length) return null;
  const lines = await db.query(
    `SELECT pil.*,
            fi.internal_code AS item_internal_code,
            fi.supplier_code AS item_supplier_code,
            COALESCE(NULLIF(fr.lot_no, ''), CASE WHEN fr.import_batch_id IS NULL THEN NULLIF(fr.batch_no, '') END) AS roll_lot_no,
            fr.barcode AS roll_barcode, fr.width_cm AS roll_width_cm, fr.gsm AS roll_gsm,
            ${purchasedWeightSql('fr')} AS roll_weight_kg, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg) AS roll_left_kg,
            fi.name AS roll_item_name, rfc.name_ar AS roll_color_name, rfc.color_code AS roll_color_code,
            ${rollDyedSql('fr')} AS roll_dyed,
            COALESCE(ret.returned_qty, 0) AS returned_quantity
     FROM purchase_invoice_lines pil
     LEFT JOIN fabric_rolls fr ON fr.id = pil.fabric_roll_id AND fr.company_id = pil.company_id
     LEFT JOIN fabric_items fi ON fi.id = COALESCE(pil.fabric_item_id, fr.item_id) AND fi.company_id = pil.company_id
     LEFT JOIN fabric_colors rfc ON rfc.id = fr.color_id
     LEFT JOIN (
       SELECT ril.original_purchase_invoice_line_id AS line_id,
              SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END) AS returned_qty
       FROM return_invoice_lines ril
       INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
       WHERE ri.company_id = $2 AND ri.status = 'CONFIRMED'
       GROUP BY ril.original_purchase_invoice_line_id
     ) ret ON ret.line_id = pil.id
     WHERE pil.invoice_id=$1 AND pil.company_id=$2
     ORDER BY pil.line_no`,
    [id, companyId],
  );
  const voided = h.rows[0].document_status === 'VOIDED';
  return { header: h.rows[0] as Record<string, unknown>, lines: (lines.rows as PurchaseLineRow[]).map((l) => shownPurchaseLine(withReceivedWeight(l), voided)) };
}

export async function createPurchaseInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  raw: unknown,
): Promise<{ id: string; invoiceNo: string; documentStatus: string }> {
  const parsed = purchaseInvoiceCreateSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const hint = first ? ` (${first.path.join('.') || 'field'}: ${first.message})` : '';
    throw Object.assign(new Error(`بيانات فاتورة الشراء غير صالحة${hint}`), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  const d = parsed.data;

  const currencyCode = d.currencyCode?.trim()
    ? d.currencyCode.trim().toUpperCase()
    : await resolveCompanyDefaultCurrency(client, companyId);
  const { rate: storedRate, usdConverted } = await resolveInvoiceRate(client, companyId, currencyCode, d.exchangeRateToUsd, d.convertToUsd);
  /** معدّل الحساب بالدولار: 0 = فاتورة بلا معادل دولار. */
  const exchangeRateToUsd = usdConverted ? storedRate : 0;

  const invoiceNo = await generateSequentialDocumentNo(client, companyId, 'PURCHASE_INVOICE');
  const dup = await client.query(`SELECT id FROM purchase_invoices WHERE company_id=$1 AND invoice_no=$2`, [
    companyId,
    invoiceNo,
  ]);
  if (dup.rows.length) throw Object.assign(new Error('رقم فاتورة مشتريات مكرر'), { code: 'DUPLICATE' });

  await assertSupplier(client, companyId, d.supplierId);

  const pay = paymentStatuses(d.totalAmount, d.paidAmount);
  const subtotalUsd = computeUsd(d.subtotal, exchangeRateToUsd);
  const discountTotalUsd = computeUsd(d.discountTotal, exchangeRateToUsd);
  const taxTotalUsd = computeUsd(d.taxTotal, exchangeRateToUsd);
  const totalAmountUsd = computeUsd(d.totalAmount, exchangeRateToUsd);
  const paidAmountUsd = computeUsd(d.paidAmount, exchangeRateToUsd);
  const remainingUsd = computeUsd(pay.remaining, exchangeRateToUsd);

  const ins = await client.query<{ id: string }>(
    `INSERT INTO purchase_invoices (
       company_id, invoice_no, supplier_invoice_no, invoice_date, supplier_id, warehouse_id, warehouse_label,
       currency_code, notes, subtotal, discount_total, tax_total, total_amount,
       paid_amount, remaining_amount, payment_status, document_status,
       exchange_rate_to_usd, subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
       paid_amount_usd, remaining_amount_usd,
       created_by_user_id, updated_by_user_id, usd_converted, receive_via_warehouse, payment_method
     ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'DRAFT',$17,$18,$19,$20,$21,$22,$23,$24,$24,$25,$26,$27)
     RETURNING id`,
    [
      companyId,
      invoiceNo,
      d.supplierInvoiceNo?.trim() || null,
      d.invoiceDate.slice(0, 10),
      d.supplierId,
      d.warehouseId ?? null,
      d.warehouseLabel?.trim() || null,
      currencyCode,
      d.notes?.trim() || null,
      d.subtotal,
      d.discountTotal,
      d.taxTotal,
      d.totalAmount,
      d.paidAmount,
      pay.remaining,
      pay.paymentStatus,
      storedRate,
      subtotalUsd,
      discountTotalUsd,
      taxTotalUsd,
      totalAmountUsd,
      paidAmountUsd,
      remainingUsd,
      userId,
      usdConverted,
      d.receiveViaWarehouse === true,
      d.paymentMethod ?? null,
    ],
  );

  const invoiceId = ins.rows[0].id;
  const linesToSave = preparePurchaseInvoiceLines(d.lines, d.discountTotal, d.subtotal, d.taxTotal, d.totalAmount);
  await insertPurchaseLines(client, companyId, invoiceId, exchangeRateToUsd, linesToSave);

  if (d.confirm) {
    await confirmPurchaseInvoice(client, companyId, userId, invoiceId, {
      cashboxId: d.cashboxId ?? null,
      partyNameForVoucher: d.partyNameForVoucher?.trim() || null,
    });
  } else {
    const isPendingPricing =
      d.totalAmount === 0 &&
      d.subtotal === 0 &&
      d.discountTotal === 0 &&
      d.taxTotal === 0 &&
      d.lines.length > 0 &&
      d.lines.every((l) => Number(l.unitPrice || 0) === 0);
    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      partyType: 'SUPPLIER',
      partyId: d.supplierId,
      action: 'INVOICE_CREATED',
      categoryGroup: 'FINANCIAL',
      entityType: 'purchase_invoice',
      entityId: invoiceId,
      referenceType: 'PURCHASE_INVOICE',
      referenceId: invoiceId,
      referenceNo: invoiceNo,
      status: 'DRAFT',
      amount: isPendingPricing ? null : d.totalAmount,
      currencyCode,
      description: `إنشاء مسودة فاتورة شراء رقم ${invoiceNo}${isPendingPricing ? ' — بانتظار التسعير' : ''}`,
      after: {
        invoiceNo,
        subtotal: d.subtotal,
        discountTotal: d.discountTotal,
        taxTotal: d.taxTotal,
        totalAmount: isPendingPricing ? null : d.totalAmount,
        ...(isPendingPricing ? { pricingStatus: 'PENDING_PRICING' } : {}),
        currencyCode,
      },
      extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
      eventKey: `PI_CR:${invoiceId}`,
    });
  }

  const st = await client.query<{ document_status: string }>(`SELECT document_status FROM purchase_invoices WHERE id=$1`, [
    invoiceId,
  ]);
  return { id: invoiceId, invoiceNo, documentStatus: st.rows[0].document_status };
}

export async function updatePurchaseInvoiceDraft(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  raw: unknown,
): Promise<void> {
  const parsed = purchaseInvoiceUpdateDraftSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const hint = first ? ` (${first.path.join('.') || 'field'}: ${first.message})` : '';
    throw Object.assign(new Error(`بيانات فاتورة الشراء غير صالحة${hint}`), { code: 'VALIDATION', details: parsed.error.flatten() });
  }

  const cur = await client.query<{
    document_status: string;
    invoice_no: string;
    supplier_id: string;
    currency_code: string;
    exchange_rate_to_usd: string;
    usd_converted: boolean;
    subtotal: string;
    discount_total: string;
    tax_total: string;
    total_amount: string;
    paid_amount: string;
    remaining_amount: string;
  }>(
    `SELECT document_status, invoice_no, supplier_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount
     FROM purchase_invoices
     WHERE id=$1 AND company_id=$2
     FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  await assertFreshVersion(client, 'purchase_invoices', companyId, invoiceId);
  if (cur.rows[0].document_status !== 'DRAFT') {
    throw Object.assign(new Error('لا يمكن تعديل فاتورة مؤكدة أو ملغاة'), { code: 'INVALID_STATE' });
  }

  const d = parsed.data as Partial<PurchaseInvoiceCreateInput> & { lines?: PurchaseLine[] };
  if (d.supplierId) await assertSupplier(client, companyId, d.supplierId);

  if (d.invoiceNo?.trim()) {
    const dup = await client.query(
      `SELECT id FROM purchase_invoices WHERE company_id=$1 AND invoice_no=$2 AND id <> $3::uuid`,
      [companyId, d.invoiceNo.trim(), invoiceId],
    );
    if (dup.rows.length) throw Object.assign(new Error('رقم فاتورة مكرر'), { code: 'DUPLICATE' });
  }

  const current = cur.rows[0];
  const nextCurrency = String(d.currencyCode ?? current.currency_code ?? 'USD').trim().toUpperCase();
  const nextSubtotal = d.subtotal ?? Number(current.subtotal);
  const nextDiscount = d.discountTotal ?? Number(current.discount_total);
  const nextTax = d.taxTotal ?? Number(current.tax_total);
  const nextTotal = d.totalAmount ?? Number(current.total_amount);
  const nextPaid = d.paidAmount ?? Number(current.paid_amount);
  const pay = paymentStatuses(nextTotal, nextPaid);

  const wasConverted = current.usd_converted !== false;
  const { rate: nextStoredRate, usdConverted: nextUsdConverted } = await resolveInvoiceRate(
    client, companyId, nextCurrency,
    d.exchangeRateToUsd ?? (wasConverted ? Number(current.exchange_rate_to_usd) : undefined),
    d.convertToUsd ?? wasConverted,
  );
  const nextRate = nextUsdConverted ? nextStoredRate : 0;

  const subtotalUsd = computeUsd(nextSubtotal, nextRate);
  const discountUsd = computeUsd(nextDiscount, nextRate);
  const taxUsd = computeUsd(nextTax, nextRate);
  const totalUsd = computeUsd(nextTotal, nextRate);
  const paidUsd = computeUsd(nextPaid, nextRate);
  const remainingUsd = computeUsd(pay.remaining, nextRate);

  await client.query(
    `UPDATE purchase_invoices SET
       invoice_no = COALESCE($4, invoice_no),
       invoice_date = COALESCE($5::date, invoice_date),
       supplier_id = COALESCE($6, supplier_id),
       warehouse_id = COALESCE($7, warehouse_id),
       warehouse_label = COALESCE($8, warehouse_label),
       currency_code = $9,
       exchange_rate_to_usd = $10,
       notes = COALESCE($11, notes),
       subtotal = COALESCE($12, subtotal),
       discount_total = COALESCE($13, discount_total),
       tax_total = COALESCE($14, tax_total),
       total_amount = COALESCE($15, total_amount),
       paid_amount = COALESCE($16, paid_amount),
       remaining_amount = COALESCE($17, remaining_amount),
       payment_status = $18,
       subtotal_usd = $19,
       discount_total_usd = $20,
       tax_total_usd = $21,
       total_amount_usd = $22,
       paid_amount_usd = $23,
       remaining_amount_usd = $24,
       usd_converted = $25,
       receive_via_warehouse = COALESCE($26, receive_via_warehouse),
       updated_by_user_id = $3,
       updated_at = now()
     WHERE id=$1 AND company_id=$2`,
    [
      invoiceId,
      companyId,
      userId,
      d.invoiceNo?.trim() ?? null,
      d.invoiceDate?.slice(0, 10) ?? null,
      d.supplierId ?? null,
      d.warehouseId ?? null,
      d.warehouseLabel?.trim() ?? null,
      nextCurrency,
      nextStoredRate,
      d.notes?.trim() ?? null,
      d.subtotal ?? null,
      d.discountTotal ?? null,
      d.taxTotal ?? null,
      d.totalAmount ?? null,
      d.paidAmount ?? null,
      pay.remaining,
      pay.paymentStatus,
      subtotalUsd,
      discountUsd,
      taxUsd,
      totalUsd,
      paidUsd,
      remainingUsd,
      nextUsdConverted,
      d.receiveViaWarehouse ?? null,
    ],
  );

  if (d.lines && d.lines.length > 0) {
    const linesToSave = preparePurchaseInvoiceLines(d.lines, nextDiscount, nextSubtotal, nextTax, nextTotal);
    // المسودة لا تُطابَق: المطابقة تُنشأ عند التأكيد
    await releasePurchaseInvoiceMatches(client, companyId, invoiceId);
    const savedLines = new Map((await client.query<{ fabric_roll_id: string; metadata: unknown }>(
      `SELECT fabric_roll_id, metadata FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND fabric_roll_id IS NOT NULL`,
      [invoiceId, companyId],
    )).rows.map((r) => [r.fabric_roll_id, metaOf(r.metadata)]));
    for (const ln of linesToSave) ln.metadata = lineMetaToStore(metaOf(ln.metadata), savedLines.get(ln.fabricRollId ?? ''));
    await client.query(`DELETE FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2`, [invoiceId, companyId]);
    await insertPurchaseLines(client, companyId, invoiceId, nextRate, linesToSave);
  }

  const nextInvoiceNo = d.invoiceNo?.trim() || current.invoice_no;
  const nextSupplierId = d.supplierId ?? current.supplier_id;
  const allLinesZeroPrice =
    d.lines && d.lines.length > 0
      ? d.lines.every((l) => Number(l.unitPrice || 0) === 0)
      : Boolean(
          (
            await client.query<{ all_zero: boolean }>(
              `SELECT NOT EXISTS (SELECT 1 FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_cost > 0) AS all_zero`,
              [invoiceId, companyId],
            )
          ).rows[0]?.all_zero,
        );
  const isPendingPricing =
    nextTotal === 0 && nextSubtotal === 0 && nextDiscount === 0 && nextTax === 0 && allLinesZeroPrice;
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: nextSupplierId,
    action: 'INVOICE_DRAFT_UPDATED',
    categoryGroup: 'FINANCIAL',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    referenceType: 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: nextInvoiceNo,
    status: 'DRAFT',
    amount: isPendingPricing ? null : nextTotal,
    currencyCode: nextCurrency,
    financialDelta: Math.round(-(nextTotal - Number(current.total_amount)) * 100) / 100,
    description: `تعديل مسودة فاتورة شراء رقم ${nextInvoiceNo} ${isPendingPricing ? `— بانتظار التسعير (${nextCurrency})` : `(${nextTotal} ${nextCurrency})`}`,
    before: {
      invoiceNo: current.invoice_no,
      subtotal: Number(current.subtotal),
      discountTotal: Number(current.discount_total),
      taxTotal: Number(current.tax_total),
      totalAmount: Number(current.total_amount),
      currencyCode: current.currency_code,
    },
    after: {
      invoiceNo: nextInvoiceNo,
      subtotal: nextSubtotal,
      discountTotal: nextDiscount,
      taxTotal: nextTax,
      totalAmount: isPendingPricing ? null : nextTotal,
      ...(isPendingPricing ? { pricingStatus: 'PENDING_PRICING' } : {}),
      currencyCode: nextCurrency,
    },
    extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
  });
}

/** إلغاء مسودة فاتورة شراء (بدل حذفها): تبقى مستنداً ملغى VOIDED بكامل تفاصيلها ورقمها الأصلي. */
export async function cancelPurchaseInvoiceDraft(client: PoolClient, companyId: string, userId: string | null, invoiceId: string, reason: string): Promise<{ invoiceNo: string }> {
  const cur = await client.query<{ document_status: string; invoice_no: string; supplier_id: string; total_amount: string; subtotal: string; discount_total: string; tax_total: string; currency_code: string }>(
    `SELECT document_status, invoice_no, supplier_id, total_amount, subtotal, discount_total, tax_total, currency_code FROM purchase_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`, [invoiceId, companyId]);
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  if (cur.rows[0].document_status !== 'DRAFT') throw Object.assign(new Error('لا يمكن إلغاء فاتورة مؤكدة من هنا.'), { code: 'INVALID_STATE' });
  const unpricedRes = await client.query<{ all_zero: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_cost > 0) AS all_zero`,
    [invoiceId, companyId],
  );
  const isPendingPricing =
    Number(cur.rows[0].total_amount) === 0 &&
    Number(cur.rows[0].subtotal) === 0 &&
    Number(cur.rows[0].discount_total) === 0 &&
    Number(cur.rows[0].tax_total) === 0 &&
    Boolean(unpricedRes.rows[0]?.all_zero);
  await client.query(
    `UPDATE purchase_invoices SET document_status='VOIDED', voided_at=now(), void_reason=$3, voided_by_user_id=$4, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, reason.trim() || 'إلغاء مسودة', userId]);
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: cur.rows[0].supplier_id,
    action: 'INVOICE_VOIDED',
    categoryGroup: 'FINANCIAL',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    referenceType: 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: cur.rows[0].invoice_no,
    status: 'VOIDED',
    amount: isPendingPricing ? null : Number(cur.rows[0].total_amount),
    currencyCode: cur.rows[0].currency_code,
    financialDelta: 0,
    reason: reason.trim() || 'إلغاء مسودة',
    description: `إلغاء مسودة فاتورة شراء رقم ${cur.rows[0].invoice_no}${isPendingPricing ? ' — كانت بانتظار التسعير' : ''}`,
    before: { documentStatus: 'DRAFT', totalAmount: isPendingPricing ? null : Number(cur.rows[0].total_amount), currencyCode: cur.rows[0].currency_code },
    after: { documentStatus: 'VOIDED' },
    extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
    eventKey: `PI_VD:${invoiceId}`,
  });
  return { invoiceNo: cur.rows[0].invoice_no };
}

export async function deletePurchaseInvoiceDraft(client: PoolClient, companyId: string, invoiceId: string, userId: string | null = null): Promise<void> {
  const cur = await client.query<{ document_status: string; invoice_no: string; supplier_id: string; total_amount: string; subtotal: string; discount_total: string; tax_total: string; currency_code: string }>(
    `SELECT document_status, invoice_no, supplier_id, total_amount, subtotal, discount_total, tax_total, currency_code FROM purchase_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  await assertFreshVersion(client, 'purchase_invoices', companyId, invoiceId);
  if (cur.rows[0].document_status !== 'DRAFT') {
    throw Object.assign(new Error('لا يمكن حذف فاتورة مؤكدة.'), { code: 'INVALID_STATE' });
  }
  const unpricedRes = await client.query<{ all_zero: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_cost > 0) AS all_zero`,
    [invoiceId, companyId],
  );
  const isPendingPricing =
    Number(cur.rows[0].total_amount) === 0 &&
    Number(cur.rows[0].subtotal) === 0 &&
    Number(cur.rows[0].discount_total) === 0 &&
    Number(cur.rows[0].tax_total) === 0 &&
    Boolean(unpricedRes.rows[0]?.all_zero);
  await client.query(`DELETE FROM purchase_invoices WHERE id=$1 AND company_id=$2`, [invoiceId, companyId]);
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: cur.rows[0].supplier_id,
    action: 'INVOICE_DRAFT_DELETED',
    categoryGroup: 'FINANCIAL',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    referenceType: 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: cur.rows[0].invoice_no,
    status: 'DELETED',
    amount: isPendingPricing ? null : Number(cur.rows[0].total_amount),
    currencyCode: cur.rows[0].currency_code,
    financialDelta: 0,
    description: `حذف مسودة فاتورة شراء رقم ${cur.rows[0].invoice_no}${isPendingPricing ? ' — كانت بانتظار التسعير' : ''}`,
    before: { documentStatus: 'DRAFT', invoiceNo: cur.rows[0].invoice_no, totalAmount: isPendingPricing ? null : Number(cur.rows[0].total_amount), currencyCode: cur.rows[0].currency_code },
    after: { documentStatus: 'DELETED' },
    extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
  });
}

/** Permanent removal of a VOIDED purchase invoice (test cleanup). */
export async function purgeVoidedPurchaseInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
): Promise<{ invoiceNo: string; rollsDeactivated: number }> {
  const cur = await client.query<{ document_status: string; invoice_no: string }>(
    `SELECT document_status, invoice_no FROM purchase_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  await assertFreshVersion(client, 'purchase_invoices', companyId, invoiceId);
  if (cur.rows[0].document_status !== 'VOIDED') {
    throw Object.assign(new Error('يمكن الحذف النهائي للفواتير الملغاة فقط (تنظيف تجارب)'), { code: 'INVALID_STATE' });
  }

  const returns = await client.query(
    `SELECT id FROM return_invoices
     WHERE company_id=$1 AND original_purchase_invoice_id=$2
     LIMIT 1`,
    [companyId, invoiceId],
  );
  if (returns.rows.length) {
    throw Object.assign(new Error('لا يمكن حذف فاتورة مرتبطة بمرتجعات شراء'), { code: 'INVALID_STATE' });
  }

  await client.query(
    `DELETE FROM journal_entries
     WHERE company_id=$1 AND source_id=$2
       AND source_type IN ('PURCHASE_INVOICE', 'PURCHASE_INVOICE_REVERSAL')`,
    [companyId, invoiceId],
  );

  await client.query(
    `UPDATE purchase_import_batches SET created_purchase_invoice_id=NULL, updated_at=now()
     WHERE company_id=$1 AND created_purchase_invoice_id=$2`,
    [companyId, invoiceId],
  );

  await client.query(
    `UPDATE purchase_import_rows SET created_purchase_invoice_line_id=NULL, updated_at=now()
     WHERE company_id=$1 AND created_purchase_invoice_line_id IN (
       SELECT id FROM purchase_invoice_lines WHERE invoice_id=$2 AND company_id=$1
     )`,
    [companyId, invoiceId],
  );

  const invoiceNo = String(cur.rows[0].invoice_no);
  const rollIds = await collectPurchaseInvoiceRollIds(client, companyId, invoiceId, invoiceNo);
  for (const rollId of rollIds) {
    await deactivatePurchaseInvoiceRoll(
      client,
      companyId,
      userId,
      rollId,
      invoiceId,
      invoiceNo,
      `حذف نهائي لفاتورة شراء ملغاة ${invoiceNo}`,
    );
  }

  await client.query(`DELETE FROM purchase_invoices WHERE id=$1 AND company_id=$2`, [invoiceId, companyId]);
  return { invoiceNo, rollsDeactivated: rollIds.length };
}

/** Deactivate rolls left active after void/purge of purchase invoices (inventory repair). */
export async function repairStalePurchaseInvoiceRolls(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  opts: { invoiceNos?: string[] } = {},
): Promise<{ deactivated: number; barcodes: string[]; skippedSold: number; barcodesReleased: string[] }> {
  const invoiceNos = opts.invoiceNos?.map((s) => s.trim()).filter(Boolean) ?? [];
  const params: unknown[] = [companyId];
  let explicitNoFilter = '';
  if (invoiceNos.length) {
    params.push(invoiceNos);
    explicitNoFilter = ` OR NULLIF(trim(fr.purchase_invoice_no), '') = ANY($${params.length}::text[])`;
  }

  const rows = await client.query<{ id: string; barcode: string; purchase_invoice_no: string | null }>(
    `SELECT fr.id,
            COALESCE(NULLIF(trim(fr.barcode), ''), fr.id::text) AS barcode,
            fr.purchase_invoice_no
     FROM fabric_rolls fr
     WHERE fr.company_id = $1
       AND fr.status NOT IN ('SOLD', 'INACTIVE')
       AND (
         EXISTS (
           SELECT 1 FROM purchase_invoices pi
           WHERE pi.company_id = fr.company_id
             AND pi.document_status = 'VOIDED'
             AND (
               pi.id = fr.purchase_invoice_id
               OR NULLIF(trim(pi.invoice_no), '') = NULLIF(trim(fr.purchase_invoice_no), '')
             )
         )
         OR (
           NULLIF(trim(fr.purchase_invoice_no), '') IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM purchase_invoices pi
             WHERE pi.company_id = fr.company_id
               AND pi.document_status IN ('DRAFT', 'CONFIRMED')
               AND NULLIF(trim(pi.invoice_no), '') = NULLIF(trim(fr.purchase_invoice_no), '')
           )
           AND (
             NOT EXISTS (
               SELECT 1 FROM purchase_invoices pi
               WHERE pi.company_id = fr.company_id
                 AND (
                   pi.id = fr.purchase_invoice_id
                   OR NULLIF(trim(pi.invoice_no), '') = NULLIF(trim(fr.purchase_invoice_no), '')
                 )
             )
             OR EXISTS (
               SELECT 1 FROM purchase_invoices pi
               WHERE pi.company_id = fr.company_id
                 AND pi.document_status = 'VOIDED'
                 AND NULLIF(trim(pi.invoice_no), '') = NULLIF(trim(fr.purchase_invoice_no), '')
             )
           )
         )
         ${explicitNoFilter}
       )`,
    params,
  );

  const barcodes: string[] = [];
  let skippedSold = 0;
  for (const row of rows.rows) {
    const sold = await client.query(
      `SELECT 1 FROM inventory_movements
       WHERE company_id=$1 AND roll_id=$2 AND movement_type='SALE' LIMIT 1`,
      [companyId, row.id],
    );
    if (sold.rows.length) {
      skippedSold += 1;
      continue;
    }
    const invNo = row.purchase_invoice_no?.trim() || '—';
    await deactivatePurchaseInvoiceRoll(
      client,
      companyId,
      userId,
      row.id,
      null,
      invNo,
      `إصلاح مخزون — فاتورة شراء ملغاة/محذوفة ${invNo}`,
    );
    barcodes.push(row.barcode);
  }

  const released: string[] = [];
  const inactiveParams: unknown[] = [companyId];
  let inactiveInvoiceFilter = '';
  if (invoiceNos.length) {
    inactiveParams.push(invoiceNos);
    inactiveInvoiceFilter = ` AND NULLIF(trim(im.reference_no), '') = ANY($${inactiveParams.length}::text[])`;
  }

  const inactiveRows = await client.query<{ id: string; barcode: string }>(
    `SELECT fr.id, fr.barcode
     FROM fabric_rolls fr
     WHERE fr.company_id = $1
       AND fr.status = 'INACTIVE'
       AND COALESCE(fr.length_m, 0) <= 0
       AND position('~VOID~' in fr.barcode) = 0
       AND EXISTS (
         SELECT 1 FROM inventory_movements im
         WHERE im.company_id = fr.company_id
           AND im.roll_id = fr.id
           AND im.reference_type = 'PURCHASE_INVOICE_VOID'
           ${inactiveInvoiceFilter}
       )`,
    inactiveParams,
  );

  for (const row of inactiveRows.rows) {
    const original = row.barcode.trim();
    if (!original) continue;
    await archiveFabricRollBarcode(client, companyId, row.id, original);
    released.push(original);
  }

  return { deactivated: barcodes.length, barcodes, skippedSold, barcodesReleased: released };
}

/**
 * مواد «أخرى» (تشغيلية) بفاتورة غير «استلام عبر المخزن»: عند الاعتماد تدخل المستودع التشغيلي مباشرةً ويُسجَّل لها استلام RECEIVED
 * (فتظهر بالمستودع التشغيلي ويُعدّها «استلام المشتريات» مستلمة بمستند حقيقي). يعيد false إن لم يتوفر بند مرجعي ومستودع تشغيلي (السلوك القديم).
 */
async function receiveOtherLineIntoOperatingStock(
  client: PoolClient, companyId: string, userId: string | null,
  inv: Record<string, unknown>, ln: Record<string, unknown>, receipt: { id: string | null; no: string | null },
): Promise<boolean> {
  const catalogItemId = (ln.catalog_item_id as string | null) ?? null;
  if (String(ln.material_kind ?? '') !== 'OTHER' || !catalogItemId) return false;
  const meta = ((ln.metadata as Record<string, unknown> | null) || {}) as Record<string, unknown>;
  const ci = (await client.query<{ operating_warehouse_id: string | null }>(
    'SELECT operating_warehouse_id FROM purchase_catalog_items WHERE id=$1 AND company_id=$2', [catalogItemId, companyId])).rows[0];
  if (!ci) return false;
  const opWhId = (typeof meta.operatingWarehouseId === 'string' && meta.operatingWarehouseId) || ci.operating_warehouse_id;
  if (!opWhId) {
    // لا مستودع افتراضي للمادة ولا مستودع محدد بالبند: يُمنع الاعتماد بدل تحويل المادة بصمت إلى دفعة خيط
    throw Object.assign(
      new Error(`حدّد المستودع التشغيلي للبند «${String(ln.description ?? '')}» قبل اعتماد الفاتورة (لا يوجد مستودع افتراضي لهذه المادة)`),
      { code: 'VALIDATION' },
    );
  }
  const wh =await client.query('SELECT 1 FROM operating_warehouses WHERE id=$1 AND company_id=$2 AND is_active', [opWhId, companyId]);
  if (!wh.rows.length) throw Object.assign(new Error('المستودع التشغيلي غير موجود أو غير فعّال'), { code: 'NOT_FOUND' });
  const qty = Math.max(0, Number(ln.quantity ?? 0) || 0);
  if (!(qty > 0)) return false;
  const unit = String(ln.unit || 'piece');
  if (!receipt.id) {
    receipt.no = await generateSequentialDocumentNo(client, companyId, 'PURCHASE_RECEIPT');
    receipt.id = (await client.query<{ id: string }>(
      `INSERT INTO purchase_receipts (company_id, receipt_no, invoice_id, supplier_id, warehouse_id, status, notes, created_by_user_id)
       VALUES ($1,$2,$3,$4,NULL,'RECEIVED',$5,$6) RETURNING id`,
      [companyId, receipt.no, inv.id, inv.supplier_id ?? null, `استلام تلقائي عند اعتماد الفاتورة ${String(inv.invoice_no)}`, userId])).rows[0].id;
  }
  await client.query(
    `INSERT INTO operating_stock (company_id, warehouse_id, catalog_item_id, quantity) VALUES ($1,$2,$3,$4)
     ON CONFLICT (warehouse_id, catalog_item_id) DO UPDATE SET quantity = operating_stock.quantity + EXCLUDED.quantity, updated_at = now()`,
    [companyId, opWhId, catalogItemId, qty]);
  await client.query(
    `INSERT INTO operating_stock_movements (company_id, warehouse_id, catalog_item_id, movement_type, quantity, unit, receipt_id, notes, created_by_user_id)
     VALUES ($1,$2,$3,'RECEIPT',$4,$5,$6,$7,$8)`,
    [companyId, opWhId, catalogItemId, qty, unit, receipt.id, `استلام ${receipt.no} — فاتورة ${String(inv.invoice_no)}`, userId]);
  await client.query('UPDATE purchase_receipts SET operating_warehouse_id=COALESCE(operating_warehouse_id,$3) WHERE id=$1 AND company_id=$2', [receipt.id, companyId, opWhId]);
  await client.query(
    `INSERT INTO purchase_receipt_lines (company_id, receipt_id, invoice_line_id, description, material_kind, unit, quantity, quantity_in_invoice_unit, conversion_factor, package_count, location_id, details, roll_ids, yarn_lot_ids, catalog_item_id, operating_warehouse_id)
     VALUES ($1,$2,$3,$4,'OTHER',$5,$6,$6,NULL,NULL,NULL,$7::jsonb,'{}'::uuid[],'{}'::uuid[],$8,$9)`,
    [companyId, receipt.id, ln.id, String(ln.description ?? ''), unit, qty, JSON.stringify({ rolls: 0, lots: 0, supplierSideUnit: unit, auto: true }), catalogItemId, opWhId]);
  return true;
}

/** دفعة خيط من سطر شراء بالكيلو: دفعة بباركود جديد، وربطها بالسطر، وحركة استلام. */
async function createYarnLotForPurchaseLine(
  client: PoolClient, companyId: string, userId: string | null,
  inv: Record<string, unknown>, ln: Record<string, unknown>, warehouseId: string, recordMovement: boolean,
): Promise<void> {
  const meta = ((ln.metadata as Record<string, unknown> | null) || {}) as Record<string, unknown>;
  const materialName = cleanText(meta.materialName ?? meta.fabricName ?? ln.description);
  const designCode = cleanText(meta.designCode ?? meta.dsamNumber ?? meta.articleCode);
  const weightKg = Math.max(0, Number(ln.quantity ?? 0) || 0);
  // الباركود أولاً: قفله يسبق إنشاء الخامة، فلا تنتظر فاتورتان متزامنتان بعضهما بالعكس
  const barcode = await yarnBarcode(client, companyId);
  const itemId = await findOrCreateYarnItem(client, companyId, materialName, designCode);
  const lotId = (await client.query<{ id: string }>(
    `INSERT INTO yarn_lots
       (company_id, barcode, item_id, supplier_id, warehouse_id, weight_kg, unit_cost,
        currency_code, purchase_invoice_id, purchase_invoice_line_id, notes, created_by_user_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'AVAILABLE')
     RETURNING id`,
    [companyId, barcode, itemId, inv.supplier_id ?? null, warehouseId, weightKg, Number(ln.unit_cost ?? 0) || null,
      String(inv.currency_code || 'USD'), inv.id, ln.id, cleanText(meta.note ?? ln.description) || null, userId],
  )).rows[0].id;
  await client.query(
    `UPDATE purchase_invoice_lines SET yarn_lot_id=$3, fabric_item_id=$4, warehouse_id=$5 WHERE id=$1 AND company_id=$2`,
    [ln.id, companyId, lotId, itemId, warehouseId],
  );
  if (recordMovement) await yarnPurchaseMovement(client, companyId, userId, lotId, 'PURCHASE_RECEIPT', weightKg, warehouseId, inv.id, `استلام خيط مرتبط بفاتورة شراء ${String(inv.invoice_no)}`);
}

async function yarnPurchaseMovement(
  client: PoolClient, companyId: string, userId: string | null, lotId: string,
  type: 'PURCHASE_RECEIPT' | 'ADJUST' | 'PURCHASE_VOID', deltaKg: number, warehouseId: string, invoiceId: unknown, notes: string,
): Promise<void> {
  await client.query(
    `INSERT INTO yarn_lot_movements (company_id, yarn_lot_id, movement_type, weight_delta_kg, from_warehouse_id, to_warehouse_id, reference_type, reference_id, notes, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,'PURCHASE_INVOICE',$7,$8,$9)`,
    [companyId, lotId, type, deltaKg, type === 'PURCHASE_RECEIPT' ? null : warehouseId, type === 'PURCHASE_VOID' ? null : warehouseId, invoiceId, notes, userId],
  );
}

type PurchasedYarnLot = { id: string; barcode: string; status: string; weight_kg: string; warehouse_id: string; item_id: string; unit_cost: string | null; currency_code: string; line_id: string; line_qty: string };

/** دفعات الخيط التي أنشأها اعتماد الفاتورة، مقفلة حتى نهاية المعاملة. */
async function lockPurchasedYarnLots(client: PoolClient, companyId: string, invoiceId: string): Promise<PurchasedYarnLot[]> {
  return (await client.query<PurchasedYarnLot>(
    `SELECT yl.id, yl.barcode, yl.status, yl.weight_kg::text, yl.warehouse_id, yl.item_id, yl.unit_cost::text, yl.currency_code, pil.id AS line_id, pil.quantity::text AS line_qty
       FROM purchase_invoice_lines pil
       JOIN yarn_lots yl ON yl.id = pil.yarn_lot_id AND yl.company_id = pil.company_id
      WHERE pil.invoice_id=$1 AND pil.company_id=$2 AND yl.purchase_invoice_line_id = pil.id
      ORDER BY yl.id FOR UPDATE OF yl`,
    [invoiceId, companyId],
  )).rows;
}

/** دفعة بقيت كما اشتُريت: متاحة، بوزن سطرها، وبلا أي حركة أو ارتباط غير هذه الفاتورة. */
async function yarnLotStockBlocks(client: PoolClient, companyId: string, invoiceId: string): Promise<PurchaseInvoiceStockBlock[]> {
  const lots = await lockPurchasedYarnLots(client, companyId, invoiceId);
  if (!lots.length) return [];
  const ids = lots.map((l) => l.id);
  const moved = new Set((await client.query<{ yarn_lot_id: string }>(
    `SELECT DISTINCT yarn_lot_id FROM yarn_lot_movements
      WHERE company_id=$1 AND yarn_lot_id = ANY($2::uuid[]) AND NOT (COALESCE(reference_type,'')='PURCHASE_INVOICE' AND reference_id=$3)`,
    [companyId, ids, invoiceId])).rows.map((r) => r.yarn_lot_id));
  const refs = await scanDynamicFkRefs(client, ids, new Set(['yarn_lot_movements', 'purchase_invoice_lines']), 'yarn_lots');
  return lots
    .filter((l) => l.status !== 'AVAILABLE' || moved.has(l.id) || refs.has(l.id) || Math.abs(Number(l.weight_kg) - Number(l.line_qty)) > 0.0005)
    .map((l) => ({ rollId: '', barcode: l.barcode, reason: 'دفعة خيط صُرف منها أو بيعت أو نُقلت أو عُدّل وزنها' }));
}

/** إخراج دفعة خيط من المخزون بحركة عكسية؛ لا تُحذف الدفعة ولا حركاتها. */
async function removePurchasedYarnLot(client: PoolClient, companyId: string, userId: string | null, invoiceId: string, lot: PurchasedYarnLot, notes: string): Promise<void> {
  await client.query(
    `UPDATE yarn_lots SET weight_kg=0, status='INACTIVE', purchase_invoice_id=NULL, purchase_invoice_line_id=NULL, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [lot.id, companyId]);
  await yarnPurchaseMovement(client, companyId, userId, lot.id, 'PURCHASE_VOID', -Number(lot.weight_kg), lot.warehouse_id, invoiceId, notes);
}

export async function confirmPurchaseInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  opts: { cashboxId?: string | null; partyNameForVoucher?: string | null; skipStockMovement?: boolean } = {},
): Promise<void> {
  const invRow = await client.query(
    `SELECT * FROM purchase_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!invRow.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  const inv = invRow.rows[0];
  await assertFreshVersion(client, 'purchase_invoices', companyId, invoiceId, inv.row_version);
  if (inv.document_status !== 'DRAFT') {
    throw Object.assign(new Error('الفاتورة مؤكدة مسبقاً'), { code: 'INVALID_STATE' });
  }

  const lines = await client.query(
    `SELECT * FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_no`,
    [invoiceId, companyId],
  );

  // «استلام عبر المخزن»: لا مخزون يُنشأ هنا فلا حاجة لمستودع أقمشة (مواد تشغيلية فقط مثلاً)
  // فاتورة كلها مواد تشغيلية ببند مرجعي: تذهب للمستودع التشغيلي ولا تحتاج مستودع أقمشة
  const onlyOperatingLines = lines.rows.length > 0
    && lines.rows.every((l) => String(l.material_kind ?? '') === 'OTHER' && l.catalog_item_id);
  let targetWarehouseId: string;
  if (inv.receive_via_warehouse) targetWarehouseId = (inv.warehouse_id as string | null) ?? '';
  else if (onlyOperatingLines) targetWarehouseId = (inv.warehouse_id as string | null) ?? '';
  else targetWarehouseId = await resolveWarehouseForPurchaseInvoice(client, companyId, inv.warehouse_id ?? null);

  const autoReceipt: { id: string | null; no: string | null } = { id: null, no: null };
  for (const ln of lines.rows) {
    // «استلام عبر المخزن»: الفاتورة مالية فقط؛ يُنشئ المخزن الأتواب/الدفعات لاحقاً عند الاستلام (بلا قيد مالي مكرر).
    if (inv.receive_via_warehouse) continue;
    // مواد تشغيلية (بند مرجعي + مستودع تشغيلي): تدخل المستودع التشغيلي مباشرة بدل دفعة خيط/تجاهل
    if (!opts.skipStockMovement && await receiveOtherLineIntoOperatingStock(client, companyId, userId, inv, ln, autoReceipt)) continue;
    // طرد/قطعة: مواد غير قماش وغير خيط بالوزن؛ لا يُنشأ لها توب ولا دفعة (تُتبَّع كمياتها بالاستلام).
    if (['package', 'piece'].includes(String(ln.unit || '').toLowerCase())) continue;
    // يُحدَّث داخل فرع إنشاء التوب الجديد أدناه إن أُنشئت خامة جديدة؛ يبقى
    // كما هو (القيمة الأصلية بسطر الفاتورة) إن كانت الخامة محدَّدة مسبقاً.
    let lineItemId = ln.fabric_item_id as string | null;
    // N-0252 (N249-01): احترام مستودع البند المحدد صراحةً أولاً، ثم مستودع رأس الفاتورة.
    const lineWarehouseId = ln.warehouse_id
      ? await resolveWarehouseForPurchaseInvoice(client, companyId, String(ln.warehouse_id))
      : targetWarehouseId;

    if (String(ln.unit || '').toLowerCase() === 'kg' && ln.material_kind !== 'FABRIC') {
      if (!ln.yarn_lot_id) {
        await createYarnLotForPurchaseLine(client, companyId, userId, inv, ln, lineWarehouseId, !opts.skipStockMovement);
      }
      continue;
    }
    let rollId = ln.fabric_roll_id as string | null;
    if (!rollId) {
      const meta = ((ln.metadata as Record<string, unknown> | null) || {}) as Record<string, unknown>;
      const materialName = cleanText(meta.materialName ?? meta.fabricName ?? ln.description);
      const designCode = await resolveMaterialCode(client, companyId, materialName, cleanText(meta.designCode ?? meta.dsamNumber ?? meta.articleCode));
      const colorName = cleanText(meta.colorName ?? meta.fabricColor);
      const colorCode = cleanText(meta.colorCode);
      const widthCm = cleanOptionalPositive(meta.widthCm);
      const gsm = cleanOptionalPositive(meta.gsm);
      const qty = Number(ln.quantity ?? 0);
      const unit = (String(ln.unit || 'meter').toLowerCase() === 'yard' ? 'yard' : 'meter') as 'meter' | 'yard';
      const fabricByKg = String(ln.unit || '').toLowerCase() === 'kg';
      // قماش بالكيلو: كمية التوب هي الكيلوغرامات نفسها (لا اشتقاق متر)، والعرض/gsm معلومات فقط، وتكلفته للكيلو.
      const lengthM = fabricByKg
        ? Math.max(0, qty)
        : Math.max(0, quantityToMeters(Number.isFinite(qty) ? qty : 0, unit));
      const actualWeight = fabricByKg ? qty : cleanOptionalPositive(meta.weightKg ?? meta.weight);
      const calcWt = fabricByKg ? null : calcWeight(lengthM, widthCm, gsm);

      const lineStage = (await resolveEntryStage(client, companyId, { warehouseId: lineWarehouseId, requested: meta.fabricStage, confirmMismatch: meta.stageMismatchConfirmed === true })).stage;
      const itemId = await findOrCreateFabricItem(client, companyId, materialName, designCode, lineStage);
      lineItemId = itemId;
      const colorId = await findOrCreateColor(client, companyId, colorName, colorCode, itemId);

      await ensureFabricCategoryChain(client, companyId, materialName, designCode, colorName, colorCode, lineStage);

      let barcode = cleanText(meta.supplierBarcode ?? meta.barcode);
      if (barcode) {
        const dup = await client.query<{ id: string }>(
          `SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode=$2 LIMIT 1`,
          [companyId, barcode],
        );
        if (dup.rows.length) {
          barcode = await generateBarcode(client, companyId);
        }
      } else {
        barcode = await generateBarcode(client, companyId);
      }

      const rollIns = await client.query<{ id: string }>(
        `INSERT INTO fabric_rolls
           (company_id, roll_no, barcode, item_id, color_id, variant_id, supplier_id,
            warehouse_id, location_id, length_m, width_cm, gsm,
            calculated_weight_kg, actual_weight_kg, unit_cost, currency_code,
            batch_no, container_no, purchase_invoice_no, supplier_roll_ref,
            notes, created_by_user_id, status, entry_basis)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'AVAILABLE',$23)
         RETURNING id`,
        [
          companyId,
          cleanText(meta.rollNo ?? meta.rollNumber) || null,
          barcode,
          itemId,
          colorId,
          null,
          inv.supplier_id ?? null,
          lineWarehouseId,
          null,
          lengthM,
          widthCm,
          gsm,
          calcWt,
          actualWeight,
          newRollUnitCost(unit, Number(ln.unit_cost ?? 0)),
          String(inv.currency_code || 'USD'),
          null,
          null,
          String(inv.invoice_no),
          cleanText(meta.supplierBarcode ?? meta.supplierRollRef) || null,
          cleanText(meta.note ?? ln.description) || null,
          userId,
          fabricByKg ? 'WEIGHT' : 'LENGTH',
        ],
      );
      rollId = rollIns.rows[0].id;

      await client.query(
        `UPDATE purchase_invoice_lines
         SET fabric_roll_id=$3, fabric_item_id=$4, warehouse_id=$5
         WHERE id=$1 AND company_id=$2`,
        [ln.id, companyId, rollId, itemId, lineWarehouseId],
      );
    }
    const invNo = String(inv.invoice_no);
    await client.query(
      `UPDATE fabric_rolls SET purchase_invoice_no=COALESCE(purchase_invoice_no, $3), updated_at=now()
       WHERE id=$1 AND company_id=$2`,
      [rollId, companyId, invNo],
    );
    if (!opts.skipStockMovement) {
      await client.query(
        `INSERT INTO inventory_movements (
           company_id, roll_id, movement_type, length_delta_m,
           reference_type, reference_id, reference_no, notes, created_by_user_id
         ) VALUES ($1,$2,'PURCHASE_RECEIPT', NULL, $3,$4,$5,$6,$7)`,
        [
          companyId,
          rollId,
          'PURCHASE_INVOICE',
          invoiceId,
          invNo,
          `استلام مرتبط بفاتورة شراء ${invNo}`,
          userId,
        ],
      );
    }

    // مطابقة تلقائية مع إرساليات "مصنعية" المفتوحة لهذا المورد ونفس الخامة —
    // تسجيل/تقرير فقط، لا تؤثر على حركة المخزون أو القيد المحاسبي أعلاه.
    // ربط اختياري برقم إرسالية محدد (metadata.externalJobId) — إن لم يُحدَّد
    // تستمر المطابقة التلقائية بالأقدم أولاً عبر كل الإرساليات المفتوحة.
    if (inv.supplier_id && lineItemId) {
      const matchUnit = (String(ln.unit || 'meter').toLowerCase() === 'yard' ? 'yard' : 'meter') as 'meter' | 'yard';
      const matchQtyM = quantityToMeters(Number(ln.quantity) || 0, matchUnit);
      const lineMeta = ((ln.metadata as Record<string, unknown> | null) || {}) as Record<string, unknown>;
      const linkedJobId = typeof lineMeta.externalJobId === 'string' ? lineMeta.externalJobId : null;
      if (matchQtyM > 0) {
        await matchPurchaseLineAgainstProcessingDispatches(
          client,
          companyId,
          String(inv.supplier_id),
          lineItemId,
          invoiceId,
          String(ln.id),
          matchQtyM,
          userId,
          linkedJobId,
        );
      }
    }
  }

  // توب مُدخل قبل الفاتورة (إدخال خامة، استلام معلّق، بيع قبل التسعير) يأخذ تكلفته من سعر الشراء
  for (const ln of lines.rows) {
    if (Number(ln.unit_cost) > 0) await syncPurchaseLineRollCost(client, companyId, String(ln.id), String(inv.currency_code || 'USD'));
  }

  const totalAmt = Number(inv.total_amount);
  const paidAmt = Number(inv.paid_amount);
  const ccy = String(inv.currency_code || 'USD');
  const usdConverted = inv.usd_converted !== false;
  const rate = Number(inv.exchange_rate_to_usd) > 0 ? Number(inv.exchange_rate_to_usd) : (ccy.trim().toUpperCase() === 'USD' ? 1 : NaN);
  /** معدّل الحساب بالدولار: 0 = فاتورة بلا معادل دولار. */
  const exchangeRateToUsd = !usdConverted ? 0 : ccy.trim().toUpperCase() === 'USD' ? 1 : rate;
  if (usdConverted && (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0)) {
    throw Object.assign(new Error('لا يمكن تأكيد الفاتورة بدون سعر صرف'), { code: 'VALIDATION' });
  }
  const entryDate =
    inv.invoice_date instanceof Date ? inv.invoice_date.toISOString().slice(0, 10) : String(inv.invoice_date).slice(0, 10);
  const totalUsd = Number(inv.total_amount_usd ?? 0) || computeUsd(totalAmt, exchangeRateToUsd);
  const paidUsd = Number(inv.paid_amount_usd ?? 0) || computeUsd(paidAmt, exchangeRateToUsd);

  if (paidAmt > EPS) await lockInvoicePayment(client, companyId, 'SUPPLIER', String(inv.supplier_id), opts.cashboxId);
  if (totalAmt > 0) {
    await postPurchaseInvoiceToGl(client, {
      companyId,
      purchaseInvoiceId: invoiceId,
      invoiceNo: String(inv.invoice_no),
      invoiceDate: entryDate,
      supplierId: String(inv.supplier_id),
      totalAmountUsd: usdConverted ? totalUsd : totalAmt,
      currencyCode: ccy,
      ledgerCurrency: usdConverted ? undefined : ccy.trim().toUpperCase(),
      userId,
    });
  }

  let voucherIdOut: string | null = null;
  if (paidAmt > EPS) {
    const cashboxId = opts.cashboxId ?? null;
    if (!cashboxId) {
      throw Object.assign(new Error('دفعة تتطلب اختيار صندوق'), { code: 'VALIDATION' });
    }
    const sup = await assertSupplier(client, companyId, String(inv.supplier_id));
    const partyName = opts.partyNameForVoucher?.trim() || sup.name;
    const vd = await insertDraftVoucher(client, {
      companyId,
      userId,
      voucherType: 'PAYMENT',
      voucherDate: entryDate,
      cashboxId,
      partyType: 'SUPPLIER',
      partyId: String(inv.supplier_id),
      partyName,
      amount: paidAmt,
      currencyCode: ccy,
      exchangeRateToUsd: usdConverted ? exchangeRateToUsd : 1,
      amountUsd: paidUsd,
      usdConverted,
      description: `صرف — فاتورة مشتريات ${inv.invoice_no}`,
      notes: `مرتبطة بفاتورة شراء ${invoiceId}`,
      referenceDocumentType: 'PURCHASE_INVOICE',
      referenceDocumentNo: String(inv.invoice_no),
    });

    await applyVoucherConfirmation(client, {
      companyId,
      voucherId: vd.id,
      voucherNo: vd.voucherNo,
      voucherDate: entryDate,
      voucherType: 'PAYMENT',
      amount: paidAmt,
      currencyCode: ccy,
      exchangeRateToUsd: usdConverted ? exchangeRateToUsd : 1,
      amountUsd: paidUsd,
      usdConverted,
      cashboxId,
      partyType: 'SUPPLIER',
      partyId: String(inv.supplier_id),
      partyName,
      description: `صرف — فاتورة مشتريات ${inv.invoice_no}`,
      userId,
    });

    await client.query(
      `UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
      [vd.id, companyId],
    );
    voucherIdOut = vd.id;
  }

  const pay = paymentStatuses(totalAmt, paidAmt);
  const remainingUsd = computeUsd(pay.remaining, exchangeRateToUsd);
  await client.query(
    `UPDATE purchase_invoices SET
       document_status='CONFIRMED',
       confirmed_at=now(),
       remaining_amount=$3,
       payment_status=$4,
       remaining_amount_usd=$7,
       total_amount_usd=COALESCE(NULLIF(total_amount_usd, 0), $8),
       paid_amount_usd=COALESCE(NULLIF(paid_amount_usd, 0), $9),
       payment_voucher_id=COALESCE($5, payment_voucher_id),
       updated_by_user_id=$6,
       updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, pay.remaining, pay.paymentStatus, voucherIdOut, userId, remainingUsd, totalUsd, paidUsd],
  );
  // الفاتورة وسندها صارا مثبّتين: «قبل السند» يشمل الفاتورة نفسها
  if (voucherIdOut) await saveVoucherBalanceSnapshot(client, companyId, voucherIdOut);

  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    approvedByUserId: userId,
    partyType: 'SUPPLIER',
    partyId: String(inv.supplier_id),
    action: 'INVOICE_CONFIRMED',
    categoryGroup: 'FINANCIAL',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    referenceType: 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: String(inv.invoice_no),
    status: 'CONFIRMED',
    amount: totalAmt,
    currencyCode: ccy,
    financialDelta: -totalAmt,
    description: `اعتماد فاتورة شراء رقم ${inv.invoice_no} بقيمة ${totalAmt} ${ccy}`,
    before: { documentStatus: 'DRAFT' },
    after: { documentStatus: 'CONFIRMED', totalAmount: totalAmt, paidAmount: paidAmt, currencyCode: ccy },
    eventKey: `PI_CF:${invoiceId}`,
  });
}

async function collectPurchaseInvoiceRollIds(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  invoiceNo: string,
): Promise<string[]> {
  const rows = await client.query<{ id: string }>(
    `WITH RECURSIVE tree AS (
       SELECT DISTINCT fr.id
         FROM fabric_rolls fr
         LEFT JOIN purchase_invoice_lines pil
           ON pil.fabric_roll_id = fr.id AND pil.company_id = fr.company_id AND pil.invoice_id = $2
        WHERE fr.company_id = $1
          AND (
            pil.invoice_id IS NOT NULL
            OR fr.purchase_invoice_id = $2
            OR NULLIF(trim(fr.purchase_invoice_no), '') = NULLIF(trim($3), '')
          )
       UNION
       SELECT child.id
         FROM fabric_rolls child
         JOIN tree ON child.cut_from_roll_id = tree.id
        WHERE child.company_id = $1
     )
     SELECT id FROM tree`,
    [companyId, invoiceId, invoiceNo],
  );
  return rows.rows.map((r) => r.id);
}

async function deactivatePurchaseInvoiceRoll(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  rollId: string,
  invoiceId: string | null,
  invoiceNo: string,
  notesSuffix: string,
): Promise<void> {
  const r = await client.query<{ length_m: string; status: string; warehouse_id: string | null; barcode: string }>(
    `SELECT length_m, status, warehouse_id, barcode FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [rollId, companyId],
  );
  if (!r.rows.length) return;
  const prevLen = parseFloat(String(r.rows[0].length_m));
  const prevStatus = r.rows[0].status;
  const prevBarcode = String(r.rows[0].barcode ?? '').trim();
  if (prevStatus === 'INACTIVE' && prevLen <= 0) {
    if (prevBarcode && !prevBarcode.includes('~VOID~')) {
      await archiveFabricRollBarcode(client, companyId, rollId, prevBarcode);
    }
    return;
  }

  await client.query(
    `UPDATE fabric_rolls SET
       status='INACTIVE',
       length_m=0,
       calculated_weight_kg=0,
       actual_weight_kg=CASE WHEN actual_weight_kg IS NOT NULL THEN 0 ELSE NULL END,
       purchase_invoice_id=NULL,
       purchase_invoice_line_id=NULL,
       purchase_invoice_no=NULL,
       updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [rollId, companyId],
  );

  if (prevBarcode && !prevBarcode.includes('~VOID~')) {
    await archiveFabricRollBarcode(client, companyId, rollId, prevBarcode);
  }

  await client.query(
    `INSERT INTO inventory_movements (
       company_id, roll_id, movement_type,
       from_warehouse_id, to_warehouse_id,
       old_status, new_status,
       length_delta_m,
       reference_type, reference_id, reference_no,
       notes, created_by_user_id
     ) VALUES ($1,$2,'STATUS_CHANGE',$3,$3,$4,'INACTIVE',$5,'PURCHASE_INVOICE_VOID',$6,$7,$8,$9)`,
    [
      companyId,
      rollId,
      r.rows[0].warehouse_id,
      prevStatus,
      prevLen > 0 ? -prevLen : null,
      invoiceId,
      invoiceNo,
      notesSuffix,
      userId,
    ],
  );
}

async function repostPurchaseInvoiceGl(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  inv: Record<string, unknown>,
): Promise<void> {
  const invoiceNo = String(inv.invoice_no);
  await reversePurchaseInvoiceGl(client, {
    companyId,
    purchaseInvoiceId: invoiceId,
    invoiceNo,
    userId,
  });
  await client.query(
    `DELETE FROM journal_entries
     WHERE company_id = $1 AND source_id = $2 AND source_type = 'PURCHASE_INVOICE_REVERSAL'`,
    [companyId, invoiceId],
  );
  await client.query(
    `DELETE FROM journal_entries
     WHERE company_id = $1 AND source_id = $2 AND source_type = 'PURCHASE_INVOICE'`,
    [companyId, invoiceId],
  );

  const totalAmt = Number(inv.total_amount);
  if (totalAmt <= 0) return;

  const ccy = String(inv.currency_code || 'USD');
  const usdConvertedRepost = inv.usd_converted !== false;
  const rate = !usdConvertedRepost
    ? 0
    : Number(inv.exchange_rate_to_usd) > 0
      ? Number(inv.exchange_rate_to_usd)
      : ccy.trim().toUpperCase() === 'USD'
        ? 1
        : NaN;
  if (usdConvertedRepost && (!Number.isFinite(rate) || rate <= 0)) {
    throw Object.assign(new Error('لا يمكن تحديث القيود بدون سعر صرف'), { code: 'VALIDATION' });
  }
  const entryDate =
    inv.invoice_date instanceof Date
      ? inv.invoice_date.toISOString().slice(0, 10)
      : String(inv.invoice_date).slice(0, 10);
  const totalUsd = Number(inv.total_amount_usd ?? 0) || computeUsd(totalAmt, rate);

  await postPurchaseInvoiceToGl(client, {
    companyId,
    purchaseInvoiceId: invoiceId,
    invoiceNo,
    invoiceDate: entryDate,
    supplierId: String(inv.supplier_id),
    totalAmountUsd: usdConvertedRepost ? totalUsd : totalAmt,
    currencyCode: ccy,
    ledgerCurrency: usdConvertedRepost ? undefined : ccy.trim().toUpperCase(),
    userId,
  });
}

async function createRollFromPurchaseLine(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  invoiceNo: string,
  inv: Record<string, unknown>,
  ln: PurchaseLine,
  targetWarehouseId: string,
): Promise<string> {
  const meta = ((ln.metadata as Record<string, unknown> | null | undefined) ?? {}) as Record<string, unknown>;
  const materialName = cleanText(meta.materialName ?? meta.fabricName ?? ln.description);
  const designCode = await resolveMaterialCode(client, companyId, materialName, cleanText(meta.designCode ?? meta.dsamNumber ?? meta.articleCode));
  const colorName = cleanText(meta.colorName ?? meta.fabricColor);
  const colorCode = cleanText(meta.colorCode);
  const widthCm = cleanOptionalPositive(meta.widthCm);
  const gsm = cleanOptionalPositive(meta.gsm);
  const qty = Number(ln.quantity ?? 0);
  const unit = (String(ln.unit || 'meter').toLowerCase() === 'yard' ? 'yard' : 'meter') as 'meter' | 'yard';
  const lengthM = Math.max(0, quantityToMeters(Number.isFinite(qty) ? qty : 0, unit));
  const actualWeight = cleanOptionalPositive(meta.weightKg ?? meta.weight);
  const calcWt = calcWeight(lengthM, widthCm, gsm);

  const stage = (await resolveEntryStage(client, companyId, { warehouseId: targetWarehouseId, requested: meta.fabricStage, confirmMismatch: meta.stageMismatchConfirmed === true })).stage;
  const itemId = await findOrCreateFabricItem(client, companyId, materialName, designCode, stage);
  const colorId = await findOrCreateColor(client, companyId, colorName, colorCode, itemId);
  await ensureFabricCategoryChain(client, companyId, materialName, designCode, colorName, colorCode, stage);

  let barcode = cleanText(meta.supplierBarcode ?? meta.barcode);
  if (!barcode) barcode = await generateBarcode(client, companyId);

  const rollIns = await client.query<{ id: string }>(
    `INSERT INTO fabric_rolls
       (company_id, roll_no, barcode, item_id, color_id, variant_id, supplier_id,
        warehouse_id, location_id, length_m, width_cm, gsm,
        calculated_weight_kg, actual_weight_kg, unit_cost, currency_code,
        batch_no, container_no, purchase_invoice_no, purchase_invoice_id, supplier_roll_ref,
        notes, created_by_user_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,'AVAILABLE')
     RETURNING id`,
    [
      companyId,
      cleanText(meta.rollNo ?? meta.rollNumber) || null,
      barcode,
      itemId,
      colorId,
      null,
      inv.supplier_id ?? null,
      targetWarehouseId,
      null,
      lengthM,
      widthCm,
      gsm,
      calcWt,
      actualWeight,
      newRollUnitCost(unit, Number(ln.unitPrice ?? 0)),
      String(inv.currency_code || 'USD'),
      null,
      null,
      invoiceNo,
      invoiceId,
      cleanText(meta.supplierBarcode ?? meta.supplierRollRef) || null,
      cleanText(meta.note ?? ln.description) || null,
      userId,
    ],
  );
  const rollId = rollIns.rows[0].id;

  await client.query(
    `INSERT INTO inventory_movements (
       company_id, roll_id, movement_type, length_delta_m,
       reference_type, reference_id, reference_no, notes, created_by_user_id
     ) VALUES ($1,$2,'PURCHASE_RECEIPT', NULL, $3,$4,$5,$6,$7)`,
    [
      companyId,
      rollId,
      'PURCHASE_INVOICE',
      invoiceId,
      invoiceNo,
      `استلام مرتبط بفاتورة شراء ${invoiceNo}`,
      userId,
    ],
  );

  return rollId;
}

type SavedPurchaseLine = { id: string; unit: string; unit_cost: string; quantity?: string; metadata: unknown; description: string | null };

async function syncExistingPurchaseRoll(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  invoiceNo: string,
  inv: Record<string, unknown>,
  rollId: string,
  ln: PurchaseLine,
  targetWarehouseId: string,
  savedLine: SavedPurchaseLine | undefined,
  nextCurrency: string,
): Promise<LineMeta> {
  let meta = metaOf(ln.metadata);
  const materialName = cleanText(meta.materialName ?? meta.fabricName ?? ln.description);
  const designCode = await resolveMaterialCode(client, companyId, materialName, cleanText(meta.designCode ?? meta.dsamNumber ?? meta.articleCode));
  const widthCm = cleanOptionalPositive(meta.widthCm);
  const gsm = cleanOptionalPositive(meta.gsm);
  const qty = Number(ln.quantity ?? 0);
  const unit = (String(ln.unit || 'meter').toLowerCase() === 'yard' ? 'yard' : 'meter') as 'meter' | 'yard';
  const lengthM = Math.max(0, quantityToMeters(Number.isFinite(qty) ? qty : 0, unit));
  const actualWeight = cleanOptionalPositive(meta.weightKg ?? meta.weight);
  const calcWt = calcWeight(lengthM, widthCm, gsm);

  const stage = (await resolveEntryStage(client, companyId, { warehouseId: targetWarehouseId, requested: meta.fabricStage, confirmMismatch: meta.stageMismatchConfirmed === true })).stage;
  const cur = await client.query<{ length_m: string; status: string; warehouse_id: string | null; item_id: string; color_id: string | null; item_name: string; item_codes: string[]; internal_code: string | null; supplier_code: string | null; color_name: string | null; color_code: string | null; fabric_stage: string | null; dyed: boolean; entry_basis: string | null; weight_kg: string | null; calc_weight_kg: string | null; act_weight_kg: string | null; unit_cost: string | null; currency_code: string | null; general_base: string | null; loaded: boolean; has_cuts: boolean; received_kg: string | null; consumed: string }>(
    `SELECT ${purchasedWeightSql('fr')}::text AS received_kg, ${consumedLengthSql('fr')}::text AS consumed, ${rollDyedSql('fr')} AS dyed, ${rollCostLoadedSql('fr')} AS loaded, fr.entry_basis, COALESCE(NULLIF(fr.actual_weight_kg,0), fr.calculated_weight_kg)::text AS weight_kg, fr.calculated_weight_kg::text AS calc_weight_kg, fr.actual_weight_kg::text AS act_weight_kg, fr.unit_cost::text, fr.currency_code, fr.general_cost_base::text AS general_base, fr.length_m, fr.status, fr.warehouse_id, fr.item_id, fr.color_id, fi.name AS item_name, fi.fabric_stage,
            fi.internal_code, fi.supplier_code, array_remove(ARRAY[fi.internal_code, fi.supplier_code], NULL) AS item_codes, fc.name_ar AS color_name, fc.color_code,
            EXISTS (SELECT 1 FROM fabric_rolls ch WHERE ch.cut_from_roll_id = fr.id AND ch.company_id = fr.company_id) AS has_cuts
       FROM fabric_rolls fr
       JOIN fabric_items fi ON fi.id = fr.item_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
      WHERE fr.id=$1 AND fr.company_id=$2 FOR UPDATE OF fr`,
    [rollId, companyId],
  );
  if (!cur.rows.length) {
    throw Object.assign(new Error('ثوب مرتبط بالفاتورة غير موجود'), { code: 'NOT_FOUND' });
  }
  // السطر ما زال يصف خامة التوب ولونه: يبقيان كما هما، ولا يُبحث بالاسم (قد يوجد أكثر من خامة أو لون بالاسم نفسه)
  const roll = cur.rows[0];
  // المستخدم لم يمس اللون: المعتمد لون التوب الآن، ولو صُحّح بعد فتح الشاشة
  const colorUntouched = shownColorUntouched(meta);
  if (colorUntouched && !roll.dyed) {
    meta = metaWithRollColor(meta, roll.color_name, roll.color_code);
    meta = { ...meta, shownColorName: meta.colorName ?? meta.fabricColor, shownColorCode: meta.colorCode };
  }
  const colorName = cleanText(meta.colorName ?? meta.fabricColor);
  const colorCode = cleanText(meta.colorCode);
  const same = (x: string | null, y: string) => (x ?? '').trim().toLowerCase() === y.trim().toLowerCase();
  // السطر لم يتغير عمّا هو محفوظ بالفاتورة: خامة التوب ولونه الحاليان يبقيان، فقد يكونان صُحّحا بعد الفاتورة
  const saved = ((savedLine?.metadata as Record<string, unknown> | null | undefined) ?? {}) as Record<string, unknown>;
  const untouched = (value: string, savedValue: unknown, current: string | null) => same(cleanText(savedValue) || current, value);
  const sentDesignCode = cleanText(meta.designCode ?? meta.dsamNumber ?? meta.articleCode);
  const savedDesignCode = cleanText(saved.designCode ?? saved.dsamNumber ?? saved.articleCode);
  const currentRollCodes = [
    commercialItemCode(roll.internal_code, roll.supplier_code),
    commercialItemCode(roll.internal_code, null),
    roll.internal_code,
    roll.supplier_code,
  ];
  const savedDesignUntouched = savedDesignCode
    ? same(savedDesignCode, sentDesignCode)
    : (!sentDesignCode || currentRollCodes.some((c) => Boolean(c && c.trim()) && same(c, sentDesignCode)));
  const savedItemUntouched = Boolean(savedLine)
    && untouched(materialName, cleanText(saved.materialName ?? saved.fabricName) || savedLine?.description, roll.item_name)
    && savedDesignUntouched;
  const savedColorUntouched = colorUntouched ?? (savedItemUntouched
    && untouched(colorName, saved.colorName ?? saved.fabricColor, roll.color_name)
    && untouched(colorCode, saved.colorCode, roll.color_code));
  const stageFits = !roll.fabric_stage || roll.fabric_stage === stage;
  const keepItem = (savedItemUntouched && (stageFits || roll.warehouse_id === targetWarehouseId))
    || (same(roll.item_name, materialName) && (!designCode || roll.item_codes.some((c) => same(c, designCode))) && stageFits);
  const itemId = keepItem ? roll.item_id : await findOrCreateFabricItem(client, companyId, materialName, designCode, stage);
  const keepColor = keepItem && (savedColorUntouched || (same(roll.color_name, colorName) && (!colorCode || same(roll.color_code, colorCode))));
  const colorId = keepColor ? roll.color_id : await findOrCreateColor(client, companyId, colorName, colorCode, itemId);
  // التوب باقٍ على خامته المصحّحة: عقدة اللون تُضاف تحتها لا تحت اسم السطر القديم
  const keptCode = keepItem ? commercialItemCode(roll.internal_code, roll.supplier_code) : '';
  if (!keepItem || !keepColor) await ensureFabricCategoryChain(client, companyId, keptCode ? roll.item_name : materialName, keptCode || designCode, colorName, colorCode, stage);

  const prevLen = parseFloat(String(roll.length_m));
  const isKgLine = String(ln.unit || '').trim().toLowerCase() === 'kg';
  const lineLengthM = isKgLine
    ? (roll.entry_basis === 'WEIGHT' ? Math.max(0, Number.isFinite(qty) ? qty : 0) : prevLen)
    : lengthM;
  // الشاشة تعرض وزن الاستلام وتعيد إرساله: توب خرج منه شيء لا يُكتب عليه ذلك الوزن، بل وزنه هو بنسبة الطول الجديد.
  const shownWeightUntouched = !isKgLine && roll.entry_basis !== 'WEIGHT' && Number(roll.consumed) > EPS && prevLen > 0 && actualWeight != null
    && [roll.received_kg, roll.weight_kg, saved.weightKg ?? saved.weight].some((w) => w != null && w !== '' && Math.abs(Number(w) - actualWeight) < 0.006);
  const ownWeight = roll.act_weight_kg == null ? null : cleanOptionalPositive(Math.round(Number(roll.act_weight_kg) * lineLengthM / prevLen * 1000) / 1000);
  const lineActualWeight = isKgLine
    ? (actualWeight ?? cleanOptionalPositive(qty))
    : shownWeightUntouched ? ownWeight : actualWeight;
  const lineCalcWt = isKgLine && roll.entry_basis === 'WEIGHT'
    ? null
    : calcWeight(lineLengthM, widthCm, gsm);

  const lineQtyUntouched = Boolean(savedLine)
    && savedLine!.quantity != null
    && Math.abs(Number(savedLine!.quantity) - qty) <= EPS
    && String(savedLine!.unit || 'meter').trim().toLowerCase() === String(ln.unit || 'meter').trim().toLowerCase();
  const preservePhysicalRoll = lineQtyUntouched && (
    roll.has_cuts
    || Math.abs(lineLengthM - prevLen) > EPS
    || roll.status !== 'AVAILABLE'
  );
  const preserveTransferredWarehouse =
    preservePhysicalRoll
    || (inv.warehouse_id != null && roll.warehouse_id != null && roll.warehouse_id !== inv.warehouse_id);

  const effectiveLengthM = preservePhysicalRoll ? prevLen : lineLengthM;
  const effectiveCalcWt = preservePhysicalRoll ? (roll.calc_weight_kg == null ? null : Number(roll.calc_weight_kg)) : lineCalcWt;
  const effectiveActualWt = preservePhysicalRoll ? (roll.act_weight_kg == null ? null : Number(roll.act_weight_kg)) : lineActualWeight;
  const effectiveWarehouseId = preserveTransferredWarehouse ? (roll.warehouse_id ?? targetWarehouseId) : targetWarehouseId;
  const delta = preservePhysicalRoll ? 0 : round2(lineLengthM - prevLen);

  const measureForNewCost = preservePhysicalRoll
    ? roll
    : { entry_basis: roll.entry_basis, length_m: effectiveLengthM, weight_kg: effectiveActualWt ?? effectiveCalcWt };

  // توب يحمل السعر العام: سعر الفاتورة يحل محله إن أُدخل، وإلا بقي السعر العام
  const generalPriced = roll.general_base != null;
  if (generalPriced) {
    const price = Number(ln.unitPrice ?? 0);
    const now = rollUnitCostFromLinePrice(measureForNewCost, String(ln.unit || 'meter'), price) ?? price;
    if (now > 0) await replaceGeneralBase(client, companyId, rollId, now, nextCurrency, userId);
    const fresh = (await client.query<{ unit_cost: string | null; currency_code: string | null }>('SELECT unit_cost::text, currency_code FROM fabric_rolls WHERE id=$1 AND company_id=$2', [rollId, companyId])).rows[0];
    roll.unit_cost = fresh.unit_cost; roll.currency_code = fresh.currency_code;
  }

  /** سعر السطر الجديد، ومعه ما حُمّل على التوب من مصنعية أو شحن (فرق السعر فقط يُضاف). عملة تغيّرت = السعر الجديد وحده. */
  const syncedCost = (): number | null => {
    const lineUnit = String(ln.unit || 'meter');
    const price = Number(ln.unitPrice ?? 0);
    const now = rollUnitCostFromLinePrice(measureForNewCost, lineUnit, price) ?? price;
    const current = roll.unit_cost == null ? null : Number(roll.unit_cost);
    const sameCurrency = !roll.currency_code || roll.currency_code.trim().toUpperCase() === nextCurrency.trim().toUpperCase();
    if (!savedLine || !sameCurrency) return now || null;
    const oldPrice = Number(savedLine.unit_cost);
    const editedFrom = rollUnitCostFromLinePrice(roll, savedLine.unit, oldPrice) ?? oldPrice;
    return (nextRollCost({ current, now, editedFrom, missed: roll.loaded ? [] : legacyCosts(current, oldPrice, editedFrom) }) ?? current) || null;
  };

  await client.query(
    `UPDATE fabric_rolls SET
       item_id=$3,
       color_id=$4,
       warehouse_id=$5,
       length_m=$6,
       width_cm=$7,
       gsm=$8,
       calculated_weight_kg=$9,
       actual_weight_kg=$10,
       unit_cost=$11,
       purchase_invoice_id=$12,
       purchase_invoice_no=$13,
       currency_code=$14,
       updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [
      rollId,
      companyId,
      itemId,
      colorId,
      effectiveWarehouseId,
      effectiveLengthM,
      widthCm,
      gsm,
      effectiveCalcWt,
      effectiveActualWt,
      generalPriced ? roll.unit_cost : syncedCost(),
      invoiceId,
      invoiceNo,
      generalPriced ? roll.currency_code : nextCurrency,
    ],
  );

  if (Math.abs(delta) > EPS) {
    await client.query(
      `INSERT INTO inventory_movements (
         company_id, roll_id, movement_type, length_delta_m,
         reference_type, reference_id, reference_no, notes, created_by_user_id
       ) VALUES ($1,$2,'ADJUSTMENT',$3,'PURCHASE_INVOICE',$4,$5,$6,$7)`,
      [
        companyId,
        rollId,
        delta,
        invoiceId,
        invoiceNo,
        `تعديل فاتورة شراء ${invoiceNo}`,
        userId,
      ],
    );
  }
  return lineMetaToStore(meta, savedLine ? metaOf(savedLine.metadata) : undefined);
}

export async function getPurchaseInvoiceEditEligibility(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
): Promise<{ editable: boolean; documentStatus: string; blocks: PurchaseInvoiceStockBlock[] }> {
  const cur = await client.query<{ document_status: string }>(
    `SELECT document_status FROM purchase_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) {
    throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  }
  const documentStatus = String(cur.rows[0].document_status);
  if (documentStatus !== 'CONFIRMED') {
    return {
      editable: false,
      documentStatus,
      blocks: [{ rollId: '', barcode: '', reason: 'التعديل متاح للفواتير المؤكدة فقط' }],
    };
  }
  const stock = await checkPurchaseInvoiceStockEditable(client, companyId, invoiceId);
  return { editable: stock.ok, documentStatus, blocks: stock.blocks };
}

type StoredPurchaseLine = SavedPurchaseLine & { yarn_lot_id: string | null; material_kind: string | null; catalog_item_id: string | null; quantity: string; fabric_roll_id: string | null };

/** سطر لا يقابله توب قماش: خيط بالكيلو، مادة تشغيلية، طرد/قطعة، أو أي سطر في فاتورة يستلمها المخزن. */
function purchaseLineHasNoRoll(ln: { unit?: string | null; materialKind?: string | null; commodityType?: string | null; catalogItemId?: string | null }, viaWarehouse: boolean): boolean {
  const unit = String(ln.unit ?? '').toLowerCase();
  return viaWarehouse || ['package', 'piece'].includes(unit) || (ln.materialKind === 'OTHER' && !!ln.catalogItemId)
    || (unit === 'kg' && ln.materialKind !== 'FABRIC' && (ln.materialKind === 'YARN' || ln.commodityType !== 'FABRIC'));
}

/**
 * يقابل سطور الحفظ بالسطور المحفوظة التي لا توب لها: برقم السطر، أو بدفعة الخيط، وإلا بالسطر الوحيد ذي الوصف نفسه.
 * السطر المقابل يبقى بنوعه ووحدته وبنده المرجعي (شاشة التعديل لا تعرضها).
 */
function matchLinesWithoutRoll(saved: StoredPurchaseLine[], lines: PurchaseLine[], viaWarehouse: boolean) {
  const free = new Map(saved.filter((l) => !l.fabric_roll_id && (l.yarn_lot_id
    || purchaseLineHasNoRoll({ unit: l.unit, materialKind: l.material_kind, catalogItemId: l.catalog_item_id }, viaWarehouse))).map((l) => [l.id, l]));
  const withoutRoll = new Set(free.keys());
  const byIndex = new Map<number, StoredPurchaseLine>();
  const take = (index: number, hit: StoredPurchaseLine | undefined) => { if (hit) { byIndex.set(index, hit); free.delete(hit.id); } };
  lines.forEach((ln, i) => {
    const refs = [ln.yarnLotId, ln.fabricRollId, metaOf(ln.metadata).internalRollId].filter(Boolean);
    take(i, (ln.lineId ? free.get(ln.lineId) : undefined) ?? [...free.values()].find((l) => l.yarn_lot_id && refs.includes(l.yarn_lot_id)));
  });
  const name = (l: { metadata?: unknown; description?: string | null }) => cleanText(metaOf(l.metadata).materialName ?? metaOf(l.metadata).fabricName ?? l.description).toLowerCase();
  lines.forEach((ln, i) => {
    if (byIndex.has(i) || ln.fabricRollId || ln.lineId) return;
    const same = [...free.values()].filter((l) => name(l) === name(ln));
    if (same.length === 1) take(i, same[0]);
  });
  return { byIndex, withoutRoll };
}

async function receivedQuantityOf(client: PoolClient, companyId: string, lineId: string): Promise<number> {
  return Number((await client.query<{ n: string }>(
    `SELECT COALESCE(SUM(l.quantity_in_invoice_unit),0)::text AS n FROM purchase_receipt_lines l JOIN purchase_receipts r ON r.id=l.receipt_id AND r.company_id=l.company_id
      WHERE l.company_id=$1 AND l.invoice_line_id=$2 AND r.status='RECEIVED'`, [companyId, lineId])).rows[0].n);
}

async function assertLineNotReceived(client: PoolClient, companyId: string, lineId: string, description: string): Promise<void> {
  const any = await client.query('SELECT 1 FROM purchase_receipt_lines WHERE company_id=$1 AND invoice_line_id=$2 LIMIT 1', [companyId, lineId]);
  if (any.rows.length) throw Object.assign(new Error(`لا يُحذف البند «${description}» من فاتورة مؤكدة لأنه مستلَم في المخزن`), { code: 'INVALID_STOCK' });
}

/** حفظ سطر بلا توب في فاتورة مؤكدة: السطر نفسه يُعدَّل، وفرق الكمية يدخل المخزون الذي يخصه بحركة. سطر جديد يُستلم كما عند الاعتماد. */
async function saveLineWithoutRoll(
  client: PoolClient, companyId: string, userId: string | null, inv: Record<string, unknown>, ln: PurchaseLine, lineNo: number, rate: number,
  saved: StoredPurchaseLine | null, yarnLots: Map<string, PurchasedYarnLot>, warehouseId: string, autoReceipt: { id: string | null; no: string | null },
): Promise<void> {
  const usd = ln as { unitPriceUsd?: number; lineDiscountUsd?: number; lineTaxUsd?: number; lineTotalUsd?: number };
  const quantity = Number(ln.quantity);
  const amounts = [ln.description ?? '', quantity, ln.unitPrice, ln.lineDiscount ?? 0, ln.lineTax ?? 0, ln.lineTotal,
    usd.unitPriceUsd ?? computeUsd4(ln.unitPrice, rate), usd.lineDiscountUsd ?? computeUsd(ln.lineDiscount, rate), usd.lineTaxUsd ?? computeUsd(ln.lineTax, rate),
    (rate > 0 ? usd.lineTotalUsd : 0) ?? computeUsd(ln.lineTotal, rate)];
  if (!saved) {
    const kind = ln.materialKind ?? (ln.unit === 'kg' && ln.commodityType === 'FABRIC' ? 'FABRIC' : null);
    const row = (await client.query(
      `INSERT INTO purchase_invoice_lines (company_id, invoice_id, line_no, description, quantity, unit_cost, line_discount, line_tax, line_total,
         unit_cost_usd, line_discount_usd, line_tax_usd, line_total_usd, unit, metadata, material_kind, catalog_item_id, warehouse_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18) RETURNING *`,
      [companyId, inv.id, lineNo, ...amounts, ln.unit, JSON.stringify(ln.metadata ?? {}), kind, ln.catalogItemId ?? null, warehouseId || null])).rows[0];
    if (inv.receive_via_warehouse || await receiveOtherLineIntoOperatingStock(client, companyId, userId, inv, row, autoReceipt)) return;
    if (ln.unit === 'kg') await createYarnLotForPurchaseLine(client, companyId, userId, inv, row, warehouseId, true);
    return;
  }

  const bad = (m: string, code = 'INVALID_STOCK'): never => { throw Object.assign(new Error(m), { code }); };
  const label = String(saved.description ?? '');
  const lot = saved.yarn_lot_id ? yarnLots.get(saved.yarn_lot_id) : undefined;
  if (lot && ln.unit !== 'kg') bad(`بند الخيط «${label}» يبقى بالكيلو`, 'VALIDATION');
  if (!(quantity > 0)) bad(`كمية البند «${label}» يجب أن تكون أكبر من صفر`, 'VALIDATION');
  // النص المرجعي والمستودع التشغيلي محفوظان على السطر ولا تعرضهما شاشة التعديل
  const meta = { ...metaOf(saved.metadata), ...metaOf(ln.metadata) };
  await client.query(
    `UPDATE purchase_invoice_lines SET line_no=$3, description=$4, quantity=$5, unit_cost=$6, line_discount=$7, line_tax=$8, line_total=$9,
       unit_cost_usd=$10, line_discount_usd=$11, line_tax_usd=$12, line_total_usd=$13, metadata=$14::jsonb WHERE id=$1 AND company_id=$2`,
    [saved.id, companyId, lineNo, ...amounts, JSON.stringify(meta)]);

  if (lot) {
    const before = Number(lot.weight_kg), delta = Math.round((quantity - before) * 1000) / 1000;
    const oldName = cleanText(metaOf(saved.metadata).materialName ?? metaOf(saved.metadata).fabricName ?? saved.description);
    const newName = cleanText(metaOf(ln.metadata).materialName ?? metaOf(ln.metadata).fabricName ?? ln.description);
    const itemId = newName === oldName ? lot.item_id : await findOrCreateYarnItem(client, companyId, newName, cleanText(metaOf(ln.metadata).designCode));
    await client.query(
      `UPDATE yarn_lots SET weight_kg=$3, unit_cost=$4, currency_code=$5, supplier_id=$6, item_id=$7, updated_at=now() WHERE id=$1 AND company_id=$2`,
      [lot.id, companyId, quantity, Number(ln.unitPrice) || null, inv.currency_code, inv.supplier_id ?? null, itemId]);
    if (itemId !== lot.item_id) await client.query('UPDATE purchase_invoice_lines SET fabric_item_id=$3 WHERE id=$1 AND company_id=$2', [saved.id, companyId, itemId]);
    if (delta !== 0) await yarnPurchaseMovement(client, companyId, userId, lot.id, 'ADJUST', delta, lot.warehouse_id, inv.id, `تعديل فاتورة شراء ${String(inv.invoice_no)}`);
    return;
  }

  const delta = Math.round((quantity - Number(saved.quantity)) * 1000) / 1000;
  if (delta === 0) return;
  const received = await receivedQuantityOf(client, companyId, saved.id);
  if (received <= 0) return;
  const auto = (await client.query<{ id: string; receipt_id: string; operating_warehouse_id: string; unit: string }>(
    `SELECT l.id, l.receipt_id, l.operating_warehouse_id, l.unit FROM purchase_receipt_lines l JOIN purchase_receipts r ON r.id=l.receipt_id AND r.company_id=l.company_id
      WHERE l.company_id=$1 AND l.invoice_line_id=$2 AND r.status='RECEIVED' AND l.operating_warehouse_id IS NOT NULL AND l.details->>'auto'='true' FOR UPDATE OF l`,
    [companyId, saved.id])).rows;
  // استلام يدوي من المخزن: الكمية المستلمة حقيقة مخزنية، والفاتورة لا تنزل تحتها
  if (auto.length !== 1 || Math.abs(received - Number(saved.quantity)) > 0.0005) {
    if (quantity + 0.0005 < received) bad(`كمية البند «${label}» أقل من المستلَم فعلاً (${received})`);
    return;
  }
  const rec = auto[0];
  const upd = await client.query(
    `UPDATE operating_stock SET quantity = quantity + $3::numeric, updated_at = now() WHERE warehouse_id=$1 AND catalog_item_id=$2 AND quantity + $3::numeric >= 0 RETURNING quantity`,
    [rec.operating_warehouse_id, saved.catalog_item_id, delta]);
  if (!upd.rows.length) bad(`لا يمكن إنقاص البند «${label}»: صُرف من المستودع التشغيلي أكثر من المتبقي`);
  await client.query('UPDATE purchase_receipt_lines SET quantity=$3, quantity_in_invoice_unit=$3 WHERE id=$1 AND company_id=$2', [rec.id, companyId, quantity]);
  await client.query(
    `INSERT INTO operating_stock_movements (company_id, warehouse_id, catalog_item_id, movement_type, quantity, unit, receipt_id, notes, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [companyId, rec.operating_warehouse_id, saved.catalog_item_id, delta > 0 ? 'RECEIPT' : 'OTHER_OUT', Math.abs(delta), rec.unit, rec.receipt_id, `تعديل فاتورة شراء ${String(inv.invoice_no)}`, userId]);
}

export async function updatePurchaseInvoiceConfirmed(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  raw: unknown,
): Promise<void> {
  const parsed = purchaseInvoiceUpdateDraftSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const hint = first ? ` (${first.path.join('.') || 'field'}: ${first.message})` : '';
    throw Object.assign(new Error(`بيانات فاتورة الشراء غير صالحة${hint}`), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  if (!parsed.data.lines?.length) {
    throw Object.assign(new Error('يجب أن تحتوي الفاتورة على سطر واحد على الأقل'), { code: 'VALIDATION' });
  }

  const invRow = await client.query(
    `SELECT * FROM purchase_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!invRow.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  const inv = invRow.rows[0];
  await assertFreshVersion(client, 'purchase_invoices', companyId, invoiceId, inv.row_version);
  if (inv.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('لا يمكن تعديل فاتورة غير مؤكدة من هذا المسار'), { code: 'INVALID_STATE' });
  }

  const eligibility = await checkPurchaseInvoiceStockEditable(client, companyId, invoiceId);
  if (!eligibility.ok) {
    const first = eligibility.blocks[0];
    const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
    throw Object.assign(new Error(`لا يمكن تعديل الفاتورة — خامات مرتبطة ببيع أو حركة${detail}`), {
      code: 'INVALID_STOCK',
    });
  }

  const d = parsed.data as Partial<PurchaseInvoiceCreateInput> & { lines: PurchaseLine[] };
  const currentPaid = Number(inv.paid_amount);
  const nextPaid = d.paidAmount ?? currentPaid;
  if (Math.abs(nextPaid - currentPaid) > EPS) {
    throw Object.assign(new Error('لا يمكن تغيير الدفعة من شاشة التعديل — استخدم سندات الصرف'), { code: 'VALIDATION' });
  }

  if (d.supplierId) await assertSupplier(client, companyId, d.supplierId);

  const nextCurrency = String(d.currencyCode ?? inv.currency_code ?? 'USD').trim().toUpperCase();
  const nextSubtotal = d.subtotal ?? Number(inv.subtotal);
  const nextDiscount = d.discountTotal ?? Number(inv.discount_total);
  const nextTax = d.taxTotal ?? Number(inv.tax_total);
  const nextTotal = d.totalAmount ?? Number(inv.total_amount);
  const pay = paymentStatuses(nextTotal, currentPaid);

  const wasConvertedC = inv.usd_converted !== false;
  const { rate: nextStoredRate, usdConverted: nextUsdConverted } = await resolveInvoiceRate(
    client, companyId, nextCurrency,
    d.exchangeRateToUsd ?? (wasConvertedC ? Number(inv.exchange_rate_to_usd) : undefined),
    d.convertToUsd ?? wasConvertedC,
  );
  const nextRate = nextUsdConverted ? nextStoredRate : 0;

  const targetWarehouseId = await resolveWarehouseForPurchaseInvoice(
    client,
    companyId,
    (d.warehouseId ?? inv.warehouse_id) as string | null,
  );
  const invoiceNo = String(inv.invoice_no);

  const oldLines = await client.query<SavedPurchaseLine & { fabric_roll_id: string | null; yarn_lot_id: string | null; material_kind: string | null; catalog_item_id: string | null; quantity: string }>(
    `SELECT id, fabric_roll_id, yarn_lot_id, material_kind, catalog_item_id, quantity::text, unit, unit_cost::text, metadata, description FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  const oldRollIds = new Set(
    oldLines.rows.map((r) => r.fabric_roll_id).filter((x): x is string => x != null && x.length > 0),
  );
  const oldLineByRoll = new Map(oldLines.rows.map((r) => [r.fabric_roll_id, r]));

  const linesToSave = preparePurchaseInvoiceLines(d.lines, nextDiscount, nextSubtotal, nextTax, nextTotal);
  // سطور بلا توب (خيط، مواد تشغيلية، طرد/قطعة، أو فاتورة يستلمها المخزن): تُعدَّل في مكانها ولا يُنشأ لها توب قماش
  const yarnLots = new Map((await lockPurchasedYarnLots(client, companyId, invoiceId)).map((l) => [l.id, l]));
  const matched = matchLinesWithoutRoll(oldLines.rows, linesToSave, inv.receive_via_warehouse === true);
  for (const old of oldLines.rows) {
    if (matched.withoutRoll.has(old.id) && ![...matched.byIndex.values()].includes(old)) {
      const lot = old.yarn_lot_id ? yarnLots.get(old.yarn_lot_id) : undefined;
      if (lot) await removePurchasedYarnLot(client, companyId, userId, invoiceId, lot, `إزالة خيط من فاتورة شراء ${invoiceNo} (تعديل)`);
      else await assertLineNotReceived(client, companyId, old.id, String(old.description ?? ''));
    }
  }

  const newLineByRoll = new Map<string, PurchaseLine>();
  for (const ln of linesToSave) {
    if (ln.fabricRollId) newLineByRoll.set(ln.fabricRollId, ln);
  }
  const newRollIds = new Set(newLineByRoll.keys());

  const modifiedOrRemovedRollIds: string[] = [];
  for (const rollId of oldRollIds) {
    const oldLn = oldLineByRoll.get(rollId);
    const nextLn = newLineByRoll.get(rollId);
    if (!nextLn) {
      modifiedOrRemovedRollIds.push(rollId);
      continue;
    }
    const oldQty = Number(oldLn?.quantity ?? 0);
    const nextQty = Number(nextLn.quantity ?? 0);
    const oldUnit = String(oldLn?.unit || 'meter').trim().toLowerCase();
    const nextUnit = String(nextLn.unit || 'meter').trim().toLowerCase();
    if (Math.abs(oldQty - nextQty) > EPS || oldUnit !== nextUnit) {
      modifiedOrRemovedRollIds.push(rollId);
    }
  }
  if (modifiedOrRemovedRollIds.length > 0) {
    const cutBlocks = await checkPurchaseInvoiceRollsCutBlocks(
      client,
      companyId,
      invoiceId,
      invoiceNo,
      (inv.warehouse_id as string | null) ?? targetWarehouseId,
      modifiedOrRemovedRollIds,
    );
    if (!cutBlocks.ok) {
      const first = cutBlocks.blocks[0];
      const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
      throw Object.assign(new Error(`لا يمكن تعديل الفاتورة — خامات مرتبطة بقص أو حركة${detail}`), {
        code: 'INVALID_STOCK',
      });
    }
    const extInspBlocks = await checkPurchaseInvoiceRollsExternalAndInspectionBlocks(
      client,
      companyId,
      invoiceId,
      invoiceNo,
      modifiedOrRemovedRollIds,
    );
    if (!extInspBlocks.ok) {
      const first = extInspBlocks.blocks[0];
      const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
      throw Object.assign(new Error(`لا يمكن تعديل الفاتورة — خامات مرتبطة بمصنعية أو فحص${detail}`), {
        code: 'INVALID_STOCK',
      });
    }
  }

  for (const rollId of oldRollIds) {
    if (!newRollIds.has(rollId)) {
      await deactivatePurchaseInvoiceRoll(
        client,
        companyId,
        userId,
        rollId,
        invoiceId,
        invoiceNo,
        `إزالة ثوب من فاتورة شراء ${invoiceNo} (تعديل)`,
      );
    }
  }

  const rollIdsForLines: Array<string | null> = [];
  for (const [index, ln] of linesToSave.entries()) {
    if (matched.byIndex.has(index) || (!ln.fabricRollId && purchaseLineHasNoRoll(ln, inv.receive_via_warehouse === true))) {
      ln.metadata = lineMetaToStore(metaOf(ln.metadata), undefined);
      rollIdsForLines.push(null);
      continue;
    }
    const existingRollId = ln.fabricRollId ?? null;
    if (existingRollId && oldRollIds.has(existingRollId)) {
      ln.metadata = await syncExistingPurchaseRoll(client, companyId, userId, invoiceId, invoiceNo, inv, existingRollId, ln, targetWarehouseId, oldLineByRoll.get(existingRollId), nextCurrency);
      rollIdsForLines.push(existingRollId);
    } else {
      ln.metadata = lineMetaToStore(metaOf(ln.metadata), undefined);
      const created = await createRollFromPurchaseLine(
        client,
        companyId,
        userId,
        invoiceId,
        invoiceNo,
        { ...inv, currency_code: nextCurrency },
        ln,
        targetWarehouseId,
      );
      rollIdsForLines.push(created);
    }
  }

  const subtotalUsd = computeUsd(nextSubtotal, nextRate);
  const discountUsd = computeUsd(nextDiscount, nextRate);
  const taxUsd = computeUsd(nextTax, nextRate);
  const totalUsd = computeUsd(nextTotal, nextRate);
  const paidUsd = computeUsd(currentPaid, nextRate);
  const remainingUsd = computeUsd(pay.remaining, nextRate);

  await client.query(
    `UPDATE purchase_invoices SET
       invoice_date = COALESCE($3::date, invoice_date),
       supplier_id = COALESCE($4, supplier_id),
       warehouse_id = COALESCE($5, warehouse_id),
       warehouse_label = COALESCE($6, warehouse_label),
       supplier_invoice_no = COALESCE($7, supplier_invoice_no),
       currency_code = $8,
       exchange_rate_to_usd = $9,
       notes = COALESCE($10, notes),
       subtotal = $11,
       discount_total = $12,
       tax_total = $13,
       total_amount = $14,
       remaining_amount = $15,
       payment_status = $16,
       subtotal_usd = $17,
       discount_total_usd = $18,
       tax_total_usd = $19,
       total_amount_usd = $20,
       paid_amount_usd = $21,
       remaining_amount_usd = $22,
       updated_by_user_id = $23,
       usd_converted = $24,
       updated_at = now()
     WHERE id=$1 AND company_id=$2`,
    [
      invoiceId,
      companyId,
      d.invoiceDate?.slice(0, 10) ?? null,
      d.supplierId ?? null,
      d.warehouseId ?? null,
      d.warehouseLabel?.trim() ?? null,
      d.supplierInvoiceNo?.trim() ?? null,
      nextCurrency,
      nextStoredRate,
      d.notes?.trim() ?? null,
      nextSubtotal,
      nextDiscount,
      nextTax,
      nextTotal,
      pay.remaining,
      pay.paymentStatus,
      subtotalUsd,
      discountUsd,
      taxUsd,
      totalUsd,
      paidUsd,
      remainingUsd,
      userId,
      nextUsdConverted,
    ],
  );

  const releasedMatches = await releasePurchaseInvoiceMatches(client, companyId, invoiceId);
  await client.query(`DELETE FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND NOT (id = ANY($3::uuid[]))`,
    [invoiceId, companyId, [...matched.byIndex.values()].map((l) => l.id)]);

  const nextInv = { ...inv, supplier_id: d.supplierId ?? inv.supplier_id, currency_code: nextCurrency };
  const autoReceipt: { id: string | null; no: string | null } = { id: null, no: null };
  let i = 0;
  for (const ln of linesToSave) {
    i++;
    const rollId = rollIdsForLines[i - 1];
    if (rollId === null) {
      await saveLineWithoutRoll(client, companyId, userId, nextInv, ln, i, nextRate, matched.byIndex.get(i - 1) ?? null, yarnLots, targetWarehouseId, autoReceipt);
      continue;
    }
    const unitCostUsd = (ln as { unitPriceUsd?: number }).unitPriceUsd ?? computeUsd4(ln.unitPrice, nextRate);
    const lineDiscountUsd = (ln as { lineDiscountUsd?: number }).lineDiscountUsd ?? computeUsd(ln.lineDiscount, nextRate);
    const lineTaxUsd = (ln as { lineTaxUsd?: number }).lineTaxUsd ?? computeUsd(ln.lineTax, nextRate);
    const lineTotalUsd = (nextRate > 0 ? (ln as { lineTotalUsd?: number }).lineTotalUsd : 0) ?? computeUsd(ln.lineTotal, nextRate);
    await client.query(
      `INSERT INTO purchase_invoice_lines (
         company_id, invoice_id, line_no, fabric_roll_id, fabric_item_id, variant_id, warehouse_id,
         description, quantity, unit, unit_cost, line_discount, line_tax, line_total,
         unit_cost_usd, line_discount_usd, line_tax_usd, line_total_usd, metadata, material_kind
       ) VALUES ($1,$2,$3,$4,(SELECT item_id FROM fabric_rolls WHERE id=$4 AND company_id=$1),NULL,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        companyId,
        invoiceId,
        i,
        rollId,
        targetWarehouseId,
        ln.description ?? '',
        ln.quantity,
        ln.unit ?? 'meter',
        ln.unitPrice,
        ln.lineDiscount ?? 0,
        ln.lineTax ?? 0,
        ln.lineTotal,
        unitCostUsd,
        lineDiscountUsd,
        lineTaxUsd,
        lineTotalUsd,
        JSON.stringify((ln as { metadata?: unknown }).metadata ?? {}),
        ln.materialKind ?? (ln.unit === 'kg' && ln.commodityType === 'FABRIC' ? 'FABRIC' : null),
      ],
    );
    await client.query(
      `UPDATE fabric_rolls SET purchase_invoice_line_id=(
         SELECT id FROM purchase_invoice_lines WHERE invoice_id=$3 AND company_id=$1 AND line_no=$4 LIMIT 1
       ), updated_at=now()
       WHERE id=$2 AND company_id=$1`,
      [companyId, rollId, invoiceId, i],
    );
    // القطع المقصوصة من التوب سابقاً تتبع فرق السعر مثله
    const savedLine = oldLineByRoll.get(rollId);
    if (savedLine && (Number(savedLine.unit_cost) !== Number(ln.unitPrice) || savedLine.unit !== (ln.unit ?? 'meter'))) {
      const lineId = (await client.query<{ id: string }>('SELECT id FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND line_no=$3', [invoiceId, companyId, i])).rows[0].id;
      await syncPurchaseLineRollCost(client, companyId, lineId, nextCurrency, { editedFrom: { price: Number(savedLine.unit_cost), unit: savedLine.unit }, cutPiecesOnly: true });
    }
  }

  const refreshed = await client.query(`SELECT * FROM purchase_invoices WHERE id=$1 AND company_id=$2`, [invoiceId, companyId]);
  await restorePurchaseInvoiceMatches(client, companyId, userId, invoiceId, String(refreshed.rows[0].supplier_id), releasedMatches);
  await repostPurchaseInvoiceGl(client, companyId, userId, invoiceId, refreshed.rows[0]);
  const updatedRow = refreshed.rows[0] as Record<string, unknown>;
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: String(updatedRow.supplier_id ?? inv.supplier_id),
    action: 'INVOICE_CONFIRMED_UPDATED',
    categoryGroup: 'FINANCIAL',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    referenceType: 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: invoiceNo,
    status: 'CONFIRMED',
    amount: nextTotal,
    currencyCode: nextCurrency,
    financialDelta: Math.round(-(nextTotal - Number(inv.total_amount)) * 100) / 100,
    description: `تعديل فاتورة شراء مؤكدة رقم ${invoiceNo} (${Number(inv.total_amount)} ← ${nextTotal} ${nextCurrency})`,
    before: { totalAmount: Number(inv.total_amount), subtotal: Number(inv.subtotal), discountTotal: Number(inv.discount_total), taxTotal: Number(inv.tax_total), currencyCode: inv.currency_code },
    after: { totalAmount: nextTotal, subtotal: nextSubtotal, discountTotal: nextDiscount, taxTotal: nextTax, currencyCode: nextCurrency },
  });
}

export async function checkPurchaseInvoiceStockEditable(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
): Promise<{ ok: boolean; blocks: PurchaseInvoiceStockBlock[] }> {
  const blocks: PurchaseInvoiceStockBlock[] = [];

  const returns = await client.query(
    `SELECT id FROM return_invoices
     WHERE company_id=$1 AND original_purchase_invoice_id=$2 AND status='CONFIRMED'
     LIMIT 1`,
    [companyId, invoiceId],
  );
  if (returns.rows.length) {
    blocks.push({
      rollId: '',
      barcode: '',
      reason: 'توجد مرتجعات شراء مؤكدة مرتبطة بهذه الفاتورة',
    });
    return { ok: false, blocks };
  }

  const rows = await client.query<{
    roll_id: string;
    barcode: string;
    status: string;
    has_confirmed_sale: boolean;
    has_sale_movement: boolean;
    has_post_receipt_movement: boolean;
  }>(
    `SELECT fr.id AS roll_id,
            COALESCE(NULLIF(trim(fr.barcode), ''), NULLIF(trim(fr.roll_no), ''), fr.id::text) AS barcode,
            fr.status,
            EXISTS (
              SELECT 1 FROM sales_invoice_lines sil
              JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
              WHERE sil.fabric_roll_id = fr.id AND sil.company_id = fr.company_id
                AND si.document_status = 'CONFIRMED'
            ) AS has_confirmed_sale,
            EXISTS (
              SELECT 1 FROM inventory_movements im
              WHERE im.roll_id = fr.id AND im.company_id = fr.company_id
                AND im.movement_type = 'SALE'
            ) AS has_sale_movement,
            EXISTS (
              SELECT 1 FROM inventory_movements im
              WHERE im.roll_id = fr.id AND im.company_id = fr.company_id
                AND im.movement_type IN ('TRANSFER_OUT', 'DAMAGE', 'SALE')
                AND NOT (im.reference_type = 'PURCHASE_INVOICE' AND im.reference_id = $3::uuid)
            ) AS has_post_receipt_movement
     FROM purchase_invoice_lines pil
     JOIN fabric_rolls fr ON fr.id = pil.fabric_roll_id AND fr.company_id = pil.company_id
     WHERE pil.invoice_id = $1 AND pil.company_id = $2 AND pil.fabric_roll_id IS NOT NULL`,
    [invoiceId, companyId, invoiceId],
  );

  for (const r of rows.rows) {
    if (r.status === 'SOLD' || r.has_confirmed_sale || r.has_sale_movement) {
      blocks.push({ rollId: r.roll_id, barcode: r.barcode, reason: 'تم بيع خامات من هذه الفاتورة' });
    } else if (r.status === 'TRANSFERRED' || r.has_post_receipt_movement) {
      blocks.push({ rollId: r.roll_id, barcode: r.barcode, reason: 'يوجد نقل أو تلف أو حركة بعد الاستلام' });
    } else if (r.status === 'RESERVED') {
      blocks.push({ rollId: r.roll_id, barcode: r.barcode, reason: 'ثوب محجوز للبيع' });
    }
  }

  blocks.push(...await yarnLotStockBlocks(client, companyId, invoiceId));
  return { ok: blocks.length === 0, blocks };
}

/**
 * C-083: فحص منفصل للإلغاء وللتعديل الذي يحذف التوب أو يبدله أو يغيّر كميته فقط
 * (يبقى تسعير الفاتورة المؤكدة مسموحاً دون مساس بـ checkPurchaseInvoiceStockEditable).
 */
async function checkPurchaseInvoiceRollsCutBlocks(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  invoiceNo: string,
  expectedWarehouseId: string | null,
  filterRootRollIds?: string[],
): Promise<{ ok: boolean; blocks: PurchaseInvoiceStockBlock[] }> {
  const blocks: PurchaseInvoiceStockBlock[] = [];
  const filter = filterRootRollIds && filterRootRollIds.length > 0 ? filterRootRollIds : null;

  // C-116: توب الفاتورة نفسه نُقل إلى مستودع آخر. النقل المباشر من صفحة التوب بلا reference_type، فلا يراه checkPurchaseInvoiceStockEditable.
  const moved = await client.query<{ id: string; barcode: string }>(
    `SELECT DISTINCT fr.id, COALESCE(NULLIF(trim(fr.barcode), ''), NULLIF(trim(fr.roll_no), ''), fr.id::text) AS barcode
       FROM purchase_invoice_lines pil
       JOIN fabric_rolls fr ON fr.id = pil.fabric_roll_id AND fr.company_id = pil.company_id
      WHERE pil.company_id = $1 AND pil.invoice_id = $2
        AND ($3::uuid[] IS NULL OR fr.id = ANY($3::uuid[]))
        AND EXISTS (SELECT 1 FROM inventory_movements im
                     WHERE im.roll_id = fr.id AND im.company_id = fr.company_id AND im.movement_type = 'TRANSFER_OUT')
      ORDER BY barcode LIMIT 5`,
    [companyId, invoiceId, filter],
  );
  for (const r of moved.rows) blocks.push({ rollId: r.id, barcode: r.barcode, reason: 'نُقل إلى مستودع آخر بعد الاستلام، فأخرجه بمرتجع شراء' });
  if (blocks.length > 0) return { ok: false, blocks };

  const activeCuts = await client.query<{
    original_roll_id: string;
    original_barcode: string;
    cut_barcode: string;
  }>(
    `WITH RECURSIVE tree AS (
       SELECT fr.id AS id, fr.id AS root_id
         FROM fabric_rolls fr
         LEFT JOIN purchase_invoice_lines pil
           ON pil.fabric_roll_id = fr.id AND pil.company_id = fr.company_id AND pil.invoice_id = $2
        WHERE fr.company_id = $1
          AND (
            ($4::uuid[] IS NOT NULL AND fr.id = ANY($4::uuid[]))
            OR ($4::uuid[] IS NULL AND (
              pil.invoice_id IS NOT NULL
              OR fr.purchase_invoice_id = $2
              OR NULLIF(trim(fr.purchase_invoice_no), '') = NULLIF(trim($3), '')
            ))
          )
       UNION
       SELECT child.id, tree.root_id
         FROM fabric_rolls child
         JOIN tree ON child.cut_from_roll_id = tree.id
        WHERE child.company_id = $1
     )
     SELECT rc.original_roll_id, rc.original_barcode, rc.cut_barcode
       FROM fabric_roll_cuts rc
      WHERE rc.company_id = $1
        AND rc.pricing_status <> 'CANCELLED'
        AND (
          rc.original_roll_id IN (SELECT id FROM tree)
          OR rc.cut_piece_roll_id IN (SELECT id FROM tree)
        )
      ORDER BY rc.created_at ASC
      LIMIT 5`,
    [companyId, invoiceId, invoiceNo, filter],
  );

  for (const rc of activeCuts.rows) {
    blocks.push({
      rollId: rc.original_roll_id,
      barcode: rc.original_barcode,
      reason: `قُصّ من التوب ${rc.original_barcode} القطعة ${rc.cut_barcode}`,
    });
  }
  if (blocks.length > 0) return { ok: false, blocks };

  // فحص جميع القطع الفرعية (ومنها قطع القص المخزني STOCK_CUT والقطع المعادة بعد إلغاء قص)
  const pieces = await client.query<{
    piece_id: string;
    barcode: string;
    status: string;
    warehouse_id: string | null;
    inspection_hold_ref: string | null;
    has_sale: boolean;
    has_movement: boolean;
    has_reservation: boolean;
    has_external_or_slip: boolean;
  }>(
    `WITH RECURSIVE roots AS (
       SELECT DISTINCT fr.id
         FROM purchase_invoice_lines pil
         JOIN fabric_rolls fr ON fr.id = pil.fabric_roll_id AND fr.company_id = pil.company_id
        WHERE pil.company_id = $1
          AND pil.invoice_id = $2
          AND pil.fabric_roll_id IS NOT NULL
          AND ($4::uuid[] IS NULL OR fr.id = ANY($4::uuid[]))
     ),
     tree AS (
       (
         SELECT r.id, r.id AS root_id, false AS is_piece FROM roots r
         UNION
         SELECT extra.id, extra.id AS root_id, true AS is_piece
           FROM fabric_rolls extra
          WHERE extra.company_id = $1
            AND $4::uuid[] IS NULL
            AND (extra.purchase_invoice_id = $2 OR NULLIF(trim(extra.purchase_invoice_no), '') = NULLIF(trim($3), ''))
            AND extra.id NOT IN (SELECT id FROM roots)
       )
       UNION
       SELECT child.id, tree.root_id, true AS is_piece
         FROM fabric_rolls child
         JOIN tree ON child.cut_from_roll_id = tree.id
        WHERE child.company_id = $1
     )
     SELECT DISTINCT ON (fr.id)
            fr.id AS piece_id,
            COALESCE(NULLIF(trim(fr.barcode), ''), NULLIF(trim(fr.roll_no), ''), fr.id::text) AS barcode,
            fr.status,
            fr.warehouse_id,
            fr.inspection_hold_ref,
            (
              fr.status = 'SOLD'
              OR EXISTS (
                SELECT 1 FROM sales_invoice_lines sil
                JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
                WHERE sil.fabric_roll_id = fr.id AND sil.company_id = fr.company_id
                  AND si.document_status IN ('DRAFT', 'CONFIRMED')
              )
              OR EXISTS (
                SELECT 1 FROM inventory_movements im
                WHERE im.roll_id = fr.id AND im.company_id = fr.company_id AND im.movement_type = 'SALE'
              )
            ) AS has_sale,
            (
              fr.status IN ('TRANSFERRED', 'DAMAGED', 'INACTIVE')
              OR ($5::uuid IS NOT NULL AND fr.warehouse_id IS DISTINCT FROM $5::uuid)
              OR EXISTS (
                SELECT 1 FROM inventory_movements im
                WHERE im.roll_id = fr.id AND im.company_id = fr.company_id
                  AND im.movement_type IN ('TRANSFER_OUT', 'DAMAGE')
              )
            ) AS has_movement,
            (
              fr.status = 'RESERVED'
              OR EXISTS (
                SELECT 1 FROM stock_reservation_rolls srr
                JOIN stock_reservations sr ON sr.id = srr.reservation_id AND sr.company_id = srr.company_id
                WHERE srr.roll_id = fr.id AND srr.company_id = fr.company_id
                  AND srr.removed_at IS NULL AND srr.sold_at IS NULL
                  AND sr.status NOT IN ('RETURNED', 'SOLD', 'CANCELLED')
              )
              OR EXISTS (
                SELECT 1 FROM inventory_roll_reservations irr
                WHERE irr.roll_id = fr.id AND irr.company_id = fr.company_id
                  AND irr.released_at IS NULL
              )
            ) AS has_reservation,
            (
              fr.status = 'AT_EXTERNAL_JOB'
              OR NULLIF(btrim(COALESCE(fr.inspection_hold_ref, '')), '') IS NOT NULL
              OR EXISTS (
                SELECT 1 FROM external_job_lines ejl
                JOIN external_jobs ej ON ej.id = ejl.job_id AND ej.company_id = ejl.company_id
                WHERE ejl.roll_id = fr.id AND ejl.company_id = fr.company_id
                  AND ej.document_status = 'CONFIRMED' AND ejl.line_status <> 'CANCELLED'
              )
            ) AS has_external_or_slip
       FROM tree t
       JOIN fabric_rolls fr ON fr.id = t.id AND fr.company_id = $1
      WHERE t.is_piece = true`,
    [companyId, invoiceId, invoiceNo, filter, expectedWarehouseId],
  );

  for (const p of pieces.rows) {
    if (p.has_sale) {
      blocks.push({ rollId: p.piece_id, barcode: p.barcode, reason: 'بيعت قطعة مقصوصة من الفاتورة' });
    } else if (p.has_reservation) {
      blocks.push({ rollId: p.piece_id, barcode: p.barcode, reason: 'قطعة مقصوصة محجوزة' });
    } else if (p.has_movement) {
      blocks.push({ rollId: p.piece_id, barcode: p.barcode, reason: 'قطعة مقصوصة نُقلت أو تحركت من مستودعها' });
    } else if (p.has_external_or_slip || p.status !== 'AVAILABLE') {
      blocks.push({ rollId: p.piece_id, barcode: p.barcode, reason: 'قطعة مقصوصة أُرسلت أو تحركت بعد القص' });
    }
  }

  return { ok: blocks.length === 0, blocks };
}

/**
 * C-084: فحص منفصل يمنع إلغاء فاتورة الشراء (أو حذف/استبدال/تغيير كمية التوب) إذا كان التوب
 * AT_EXTERNAL_JOB، أو في مهمة مصنعية خارجية مؤكدة غير ملغاة (ولو استُلم وصار توباً آخر)، أو محجوزاً للفحص.
 */
async function checkPurchaseInvoiceRollsExternalAndInspectionBlocks(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  invoiceNo: string,
  filterRootRollIds?: string[],
): Promise<{ ok: boolean; blocks: PurchaseInvoiceStockBlock[] }> {
  const blocks: PurchaseInvoiceStockBlock[] = [];
  const filter = filterRootRollIds && filterRootRollIds.length > 0 ? filterRootRollIds : null;

  const rows = await client.query<{
    roll_id: string;
    barcode: string;
    status: string;
    hold_ref: string | null;
    job_no: string | null;
    insp_dispatch_no: string | null;
  }>(
    `WITH RECURSIVE tree AS (
       SELECT DISTINCT fr.id
         FROM fabric_rolls fr
         LEFT JOIN purchase_invoice_lines pil
           ON pil.fabric_roll_id = fr.id AND pil.company_id = fr.company_id AND pil.invoice_id = $2
        WHERE fr.company_id = $1
          AND (
            ($4::uuid[] IS NOT NULL AND fr.id = ANY($4::uuid[]))
            OR ($4::uuid[] IS NULL AND (
              pil.invoice_id IS NOT NULL
              OR fr.purchase_invoice_id = $2
              OR NULLIF(trim(fr.purchase_invoice_no), '') = NULLIF(trim($3), '')
            ))
          )
       UNION
       SELECT child.id
         FROM fabric_rolls child
         JOIN tree ON child.cut_from_roll_id = tree.id
        WHERE child.company_id = $1
     )
     SELECT fr.id AS roll_id,
            COALESCE(NULLIF(trim(fr.barcode), ''), NULLIF(trim(fr.roll_no), ''), fr.id::text) AS barcode,
            fr.status,
            NULLIF(btrim(COALESCE(fr.inspection_hold_ref, '')), '') AS hold_ref,
            (
              SELECT ej.job_no
                FROM external_job_lines ejl
                JOIN external_jobs ej ON ej.id = ejl.job_id AND ej.company_id = ejl.company_id
               WHERE ejl.roll_id = fr.id
                 AND ejl.company_id = fr.company_id
                 AND ej.document_status = 'CONFIRMED'
                 AND ejl.line_status <> 'CANCELLED'
               ORDER BY ej.created_at DESC
               LIMIT 1
            ) AS job_no,
            (
              SELECT idp.dispatch_no
                FROM inspection_dispatch_lines idl
                JOIN inspection_dispatches idp ON idp.id = idl.dispatch_id AND idp.company_id = idl.company_id
               WHERE idl.roll_id = fr.id
                 AND idl.company_id = fr.company_id
                 AND idp.status <> 'VOID'
                 AND idl.line_status NOT IN ('RETURNED', 'CANCELLED')
               ORDER BY idp.created_at DESC
               LIMIT 1
            ) AS insp_dispatch_no
       FROM tree t
       JOIN fabric_rolls fr ON fr.id = t.id AND fr.company_id = $1`,
    [companyId, invoiceId, invoiceNo, filter],
  );

  for (const r of rows.rows) {
    if (r.job_no) {
      blocks.push({
        rollId: r.roll_id,
        barcode: r.barcode,
        reason: `مرتبط بمهمة مصنعية خارجية (${r.job_no})`,
      });
    } else if (r.status === 'AT_EXTERNAL_JOB') {
      blocks.push({
        rollId: r.roll_id,
        barcode: r.barcode,
        reason: 'عند المصبغة أو التشغيل الخارجي',
      });
    } else if (r.hold_ref || r.insp_dispatch_no) {
      const ref = r.hold_ref ?? r.insp_dispatch_no!;
      blocks.push({
        rollId: r.roll_id,
        barcode: r.barcode,
        reason: `محجوز للفحص (${ref})`,
      });
    }
  }

  return { ok: blocks.length === 0, blocks };
}

export async function voidPurchaseInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
): Promise<void> {
  const invRow = await client.query(
    `SELECT * FROM purchase_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!invRow.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  const inv = invRow.rows[0];
  await assertFreshVersion(client, 'purchase_invoices', companyId, invoiceId, inv.row_version);
  if (inv.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('يمكن إلغاء الفواتير المؤكدة فقط'), { code: 'INVALID_STATE' });
  }

  const invoiceNo = String(inv.invoice_no);
  const stock = await checkPurchaseInvoiceStockEditable(client, companyId, invoiceId);
  if (!stock.ok) {
    const first = stock.blocks[0];
    const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
    throw Object.assign(new Error(`لا يمكن إلغاء الفاتورة — خامات مرتبطة ببيع أو حركة${detail}`), {
      code: 'INVALID_STOCK',
    });
  }

  const cutBlocks = await checkPurchaseInvoiceRollsCutBlocks(
    client,
    companyId,
    invoiceId,
    invoiceNo,
    (inv.warehouse_id as string | null) ?? null,
  );
  if (!cutBlocks.ok) {
    const first = cutBlocks.blocks[0];
    const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
    throw Object.assign(new Error(`لا يمكن إلغاء الفاتورة — خامات مرتبطة بقص أو حركة${detail}`), {
      code: 'INVALID_STOCK',
    });
  }

  const extInspBlocks = await checkPurchaseInvoiceRollsExternalAndInspectionBlocks(
    client,
    companyId,
    invoiceId,
    invoiceNo,
  );
  if (!extInspBlocks.ok) {
    const first = extInspBlocks.blocks[0];
    const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
    throw Object.assign(new Error(`لا يمكن إلغاء الفاتورة — خامات مرتبطة بمصنعية أو فحص${detail}`), {
      code: 'INVALID_STOCK',
    });
  }

  // استلام المواد التشغيلية التلقائي عند الاعتماد: يُعكس من المستودع التشغيلي (وإلا فالمادة صُرفت ولا يمكن الإلغاء)
  // N-0065: كل استلام فعّال للفاتورة (تلقائي أو يدوي من شاشة استلام المشتريات) يُعكس بنفس القاعدة؛ دفعات الخيط المستلمة
  // لا تُعكس هنا فيُمنع الإلغاء بدل ترك مخزون خيط بلا فاتورة.
  const yarnReceived = await client.query(
    `SELECT 1 FROM purchase_receipts r JOIN purchase_receipt_lines l ON l.receipt_id=r.id AND l.company_id=r.company_id
      WHERE r.company_id=$1 AND r.invoice_id=$2 AND r.status='RECEIVED' AND cardinality(l.yarn_lot_ids) > 0 LIMIT 1`, [companyId, invoiceId]);
  if (yarnReceived.rows.length) {
    throw Object.assign(new Error('لا يمكن إلغاء الفاتورة — استُلمت منها دفعات خيط عبر استلام المشتريات؛ عالج دفعات الخيط أولاً'), { code: 'INVALID_STATE' });
  }
  const autoRecs = await client.query<{ id: string; receipt_no: string }>(
    `SELECT id, receipt_no FROM purchase_receipts WHERE company_id=$1 AND invoice_id=$2 AND status='RECEIVED' FOR UPDATE`,
    [companyId, invoiceId]);
  for (const rec of autoRecs.rows) {
    const rls = await client.query<{ catalog_item_id: string; operating_warehouse_id: string; quantity: string; unit: string }>(
      `SELECT catalog_item_id, operating_warehouse_id, quantity::text, unit FROM purchase_receipt_lines
        WHERE company_id=$1 AND receipt_id=$2 AND operating_warehouse_id IS NOT NULL AND catalog_item_id IS NOT NULL`, [companyId, rec.id]);
    for (const rl of rls.rows) {
      const cur = await client.query<{ quantity: string }>('SELECT quantity::text FROM operating_stock WHERE warehouse_id=$1 AND catalog_item_id=$2 FOR UPDATE', [rl.operating_warehouse_id, rl.catalog_item_id]);
      if (!cur.rows.length || Number(cur.rows[0].quantity) + 0.0005 < Number(rl.quantity)) {
        throw Object.assign(new Error('لا يمكن إلغاء الفاتورة — جزء من موادها التشغيلية صُرف من المستودع التشغيلي'), { code: 'INVALID_STOCK' });
      }
      await client.query('UPDATE operating_stock SET quantity = quantity - $3::numeric, updated_at = now() WHERE warehouse_id=$1 AND catalog_item_id=$2', [rl.operating_warehouse_id, rl.catalog_item_id, rl.quantity]);
      await client.query(
        `INSERT INTO operating_stock_movements (company_id, warehouse_id, catalog_item_id, movement_type, quantity, unit, receipt_id, notes, created_by_user_id)
         VALUES ($1,$2,$3,'OTHER_OUT',$4,$5,$6,$7,$8)`,
        [companyId, rl.operating_warehouse_id, rl.catalog_item_id, rl.quantity, rl.unit, rec.id, `عكس استلام ${rec.receipt_no} — إلغاء فاتورة ${invoiceNo}`, userId]);
    }
    await client.query(`UPDATE purchase_receipts SET status='CANCELLED' WHERE id=$1 AND company_id=$2`, [rec.id, companyId]);
  }

  // الكمية المطابَقة تعود مفتوحة على إرسالية المصنعية، وإلا بقيت محسوبة لفاتورة ملغاة
  await releasePurchaseInvoiceMatches(client, companyId, invoiceId);

  const rollIds = await collectPurchaseInvoiceRollIds(client, companyId, invoiceId, invoiceNo);
  for (const rollId of rollIds) {
    await deactivatePurchaseInvoiceRoll(
      client,
      companyId,
      userId,
      rollId,
      invoiceId,
      invoiceNo,
      `إلغاء فاتورة شراء ${invoiceNo}`,
    );
  }

  for (const lot of await lockPurchasedYarnLots(client, companyId, invoiceId)) {
    await removePurchasedYarnLot(client, companyId, userId, invoiceId, lot, `إلغاء فاتورة شراء ${invoiceNo}`);
  }

  await client.query(
    `UPDATE purchase_import_batches SET created_purchase_invoice_id=NULL, updated_at=now()
     WHERE company_id=$1 AND created_purchase_invoice_id=$2`,
    [companyId, invoiceId],
  );

  await client.query(
    `UPDATE purchase_import_rows SET created_purchase_invoice_line_id=NULL, updated_at=now()
     WHERE company_id=$1 AND created_purchase_invoice_line_id IN (
       SELECT id FROM purchase_invoice_lines WHERE invoice_id=$2 AND company_id=$1
     )`,
    [companyId, invoiceId],
  );

  await client.query(
    `UPDATE purchase_invoice_lines
     SET fabric_roll_id=NULL
     WHERE company_id=$1 AND invoice_id=$2`,
    [companyId, invoiceId],
  );

  await lockVoucherForParentCancel(client, companyId, inv.payment_voucher_id as string | null);
  await reversePurchaseInvoiceGl(client, {
    companyId,
    purchaseInvoiceId: invoiceId,
    invoiceNo,
    userId,
  });

  // سند الدفعة الذي أنشأته الفاتورة نفسها فقط؛ ما دفعه المحاسب بسند مستقل يبقى على حساب المورد
  if (inv.payment_voucher_id) await cancelConfirmedVoucher(client, { companyId, voucherId: inv.payment_voucher_id as string, userId, reason: `إلغاء فاتورة الشراء ${invoiceNo}` });

  await client.query(
    `UPDATE purchase_invoices SET document_status='VOIDED', voided_at=now(), updated_by_user_id=$3, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, userId],
  );

  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'SUPPLIER',
    partyId: String(inv.supplier_id),
    action: 'INVOICE_VOIDED',
    categoryGroup: 'FINANCIAL',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    referenceType: 'PURCHASE_INVOICE',
    referenceId: invoiceId,
    referenceNo: invoiceNo,
    status: 'VOIDED',
    amount: Number(inv.total_amount),
    currencyCode: String(inv.currency_code || 'USD'),
    financialDelta: Number(inv.total_amount),
    reason: inv.void_reason ? String(inv.void_reason) : null,
    description: `إلغاء فاتورة شراء مؤكدة رقم ${invoiceNo} (${inv.total_amount} ${inv.currency_code})`,
    before: { documentStatus: 'CONFIRMED', totalAmount: Number(inv.total_amount), currencyCode: inv.currency_code },
    after: { documentStatus: 'VOIDED' },
    eventKey: `PI_VD:${invoiceId}`,
  });
}

type VoucherPaymentRef = {
  voucherType: string;
  amount: number;
  referenceDocumentType: string | null;
  referenceDocumentNo: string | null;
  partyType: string | null;
  partyId: string | null;
  /** سياسة العملات (بشير) — عملة وسعر صرف السند نفسه، لتحويل مبلغه لعملة
   * الفاتورة قبل أي مقارنة بالمتبقي (لا مقارنة رقمية مباشرة بين عملتين). */
  currencyCode?: string;
  exchangeRateToUsd?: number;
  /** false = سند بلا سعر صرف: يجب أن تطابق عملته عملة الفاتورة. */
  usdConverted?: boolean;
};

export async function validatePurchaseInvoicePaymentVoucher(
  client: PoolClient,
  companyId: string,
  voucher: VoucherPaymentRef,
): Promise<void> {
  if (voucher.voucherType !== 'PAYMENT') return;
  const refType = String(voucher.referenceDocumentType ?? '').trim();
  const refNo = String(voucher.referenceDocumentNo ?? '').trim();
  if (refType !== 'PURCHASE_INVOICE' || !refNo) return;

  const inv = await client.query<{
    document_status: string;
    remaining_amount: string;
    supplier_id: string;
    currency_code: string;
    exchange_rate_to_usd: string;
    usd_converted: boolean;
  }>(
    `SELECT document_status, remaining_amount, supplier_id, currency_code, exchange_rate_to_usd, usd_converted
     FROM purchase_invoices
     WHERE company_id=$1 AND invoice_no=$2
     FOR UPDATE`,
    [companyId, refNo],
  );
  if (!inv.rows.length) {
    throw Object.assign(new Error('فاتورة المشتريات المرجعية غير موجودة'), { code: 'VALIDATION' });
  }
  const row = inv.rows[0];
  if (row.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('يمكن ربط سند الصرف بفاتورة مشتريات مؤكدة فقط'), { code: 'VALIDATION' });
  }
  if (voucher.partyType === 'SUPPLIER' && voucher.partyId && row.supplier_id !== voucher.partyId) {
    throw Object.assign(new Error('المورد لا يطابق فاتورة المشتريات'), { code: 'VALIDATION' });
  }
  const remaining = Math.round((Number(row.remaining_amount) - await confirmedReturnsOf(client, companyId, 'PURCHASE_INVOICE', refNo)) * 100) / 100;
  if (remaining <= EPS) {
    throw Object.assign(new Error('الفاتورة مدفوعة بالكامل ولا يمكن صرف مبلغ إضافي'), { code: 'VALIDATION' });
  }
  // سياسة العملات: تحويل مبلغ السند لعملة الفاتورة أولاً — لا مقارنة رقمية
  // مباشرة بين عملتين مختلفتين (كانت هذه الثغرة موجودة سابقاً).
  if ((voucher.usdConverted === false || row.usd_converted === false) && String(voucher.currencyCode || 'USD').toUpperCase() !== String(row.currency_code).toUpperCase()) {
    throw Object.assign(new Error('السند أو الفاتورة بلا سعر صرف؛ يجب أن تتطابق عملتاهما أو فعّل سعر الصرف'), { code: 'VALIDATION' });
  }
  const amt = convertAmountToInvoiceCurrency({
    amount: Number(voucher.amount),
    fromCurrency: voucher.currencyCode || 'USD',
    fromExchangeRateToUsd: voucher.exchangeRateToUsd || 1,
    toCurrency: row.currency_code,
    toExchangeRateToUsd: Number(row.exchange_rate_to_usd) || 1,
  });
  if (amt > remaining + EPS) {
    throw Object.assign(new Error('مبلغ السند يتجاوز المتبقي على الفاتورة'), { code: 'VALIDATION' });
  }
}

export async function applyPurchaseInvoicePaymentOnVoucherConfirm(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  voucher: VoucherPaymentRef & { voucherId: string; exchangeRateToUsd: number },
): Promise<void> {
  if (voucher.voucherType !== 'PAYMENT') return;
  const refType = String(voucher.referenceDocumentType ?? '').trim();
  const refNo = String(voucher.referenceDocumentNo ?? '').trim();
  if (refType !== 'PURCHASE_INVOICE' || !refNo) return;

  const inv = await client.query<{
    id: string;
    total_amount: string;
    paid_amount: string;
    remaining_amount: string;
    exchange_rate_to_usd: string;
    currency_code: string;
    usd_converted: boolean;
  }>(
    `SELECT id, total_amount, paid_amount, remaining_amount, exchange_rate_to_usd, currency_code, usd_converted
     FROM purchase_invoices
     WHERE company_id=$1 AND invoice_no=$2 AND document_status='CONFIRMED'
     FOR UPDATE`,
    [companyId, refNo],
  );
  if (!inv.rows.length) return;

  const row = inv.rows[0];
  const totalAmt = Number(row.total_amount);
  const paidAmt = Number(row.paid_amount);
  const remaining = Math.round((Number(row.remaining_amount) - await confirmedReturnsOf(client, companyId, 'PURCHASE_INVOICE', refNo)) * 100) / 100;
  // سياسة العملات: تحويل مبلغ السند لعملة الفاتورة أولاً — paid_amount/
  // remaining_amount بالفاتورة دائماً بعملتها الأصلية.
  const amountInInvoiceCurrency = convertAmountToInvoiceCurrency({
    amount: Number(voucher.amount),
    fromCurrency: voucher.currencyCode || 'USD',
    fromExchangeRateToUsd: voucher.exchangeRateToUsd || 1,
    toCurrency: row.currency_code,
    toExchangeRateToUsd: Number(row.exchange_rate_to_usd) || 1,
  });
  const payment = computePaymentApplication(totalAmt, paidAmt, remaining, amountInInvoiceCurrency);
  if (!payment) return;
  const applyAmt = payment.applyAmount;

  // paid_amount/remaining_amount بعملة الفاتورة دائماً — سعر صرف الفاتورة
  // نفسه (لا سعر السند) هو الصحيح لتحويلهما لمعادل الدولار.
  const rate = row.usd_converted === false ? 0 : Number(row.exchange_rate_to_usd) > 0 ? Number(row.exchange_rate_to_usd) : 1;
  const newPaid = payment.newPaid;
  const pay = paymentStatuses(totalAmt, newPaid);
  const paidUsd = computeUsd(newPaid, rate);
  const remainingUsd = computeUsd(pay.remaining, rate);

  await client.query(
    `UPDATE purchase_invoices SET
       paid_amount=$3,
       remaining_amount=$4,
       payment_status=$5,
       paid_amount_usd=$6,
       remaining_amount_usd=$7,
       updated_by_user_id=$8,
       updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [row.id, companyId, newPaid, pay.remaining, pay.paymentStatus, paidUsd, remainingUsd, userId],
  );
}

/* ───── استلام المخزن (مرتبط بفاتورة شراء «استلام عبر المخزن»): إنشاء توب/دفعة خيط بلا أي قيد مالي ───── */
export interface ReceiveRollInput {
  receiptId: string; receiptNo: string; invoiceNo: string | null; supplierId: string | null; warehouseId: string; locationId?: string | null;
  materialName: string; designCode?: string; colorName?: string; colorCode?: string; widthCm?: number | null; gsm?: number | null;
  lengthM: number; weightKg?: number | null; barcode?: string; lotNo?: string | null;
  /** مُستلم بالكيلو: كمية التوب = الوزن، والتكلفة للكيلو (unitCostPerMeter تحمل سعر الكيلو). */
  byWeight?: boolean;
  /** نوع القماش المختار يدوياً (وإلا من نوع المستودع) + تأكيد الاختلاف عن نوع المستودع. */
  fabricStage?: 'RAW' | 'FINISHED' | null; confirmStageMismatch?: boolean;
  unitCostPerMeter?: number | null; currency?: string | null; note?: string | null;
}
export async function receiveFabricRoll(client: PoolClient, companyId: string, userId: string | null, p: ReceiveRollInput): Promise<{ rollId: string; barcode: string; itemId: string }> {
  const materialName = cleanText(p.materialName), designCode = await resolveMaterialCode(client, companyId, materialName, cleanText(p.designCode)), colorName = cleanText(p.colorName), colorCode = cleanText(p.colorCode);
  const stage = (await resolveEntryStage(client, companyId, { warehouseId: p.warehouseId, requested: p.fabricStage, confirmMismatch: p.confirmStageMismatch === true })).stage;
  const itemId = await findOrCreateFabricItem(client, companyId, materialName, designCode, stage);
  const colorId = await findOrCreateColor(client, companyId, colorName, colorCode, itemId);
  await ensureFabricCategoryChain(client, companyId, materialName, designCode, colorName, colorCode, stage);
  let barcode = cleanText(p.barcode);
  if (barcode) {
    const blocked = await barcodeSaveBlocker(client, companyId, barcode, userId);
    if (blocked) throw Object.assign(new Error(blocked.reason === 'EXISTS' ? `الباركود ${barcode} مستعمل فعلاً لتوب موجود` : blocked.reason === 'RESERVED' ? `الباركود ${barcode} محجوز لمستخدم آخر (شاشة مفتوحة عنده)؛ استعمل رقماً آخر أو اترك الخانة ليُولَّد تلقائياً` : `الباركود ${barcode} قيد الحفظ من عملية أخرى؛ أعد المحاولة`), { code: 'VALIDATION' });
  }
  if (!barcode) barcode = await generateBarcode(client, companyId);
  const lengthM = p.byWeight ? Math.max(0, Number(p.weightKg) || 0) : Math.max(0, Number(p.lengthM) || 0);
  const ins = await client.query<{ id: string }>(
    `INSERT INTO fabric_rolls (company_id, barcode, item_id, color_id, supplier_id, warehouse_id, location_id, length_m, width_cm, gsm,
       calculated_weight_kg, actual_weight_kg, unit_cost, currency_code, lot_no, purchase_invoice_no, notes, created_by_user_id, status, entry_basis)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'AVAILABLE',$19) RETURNING id`,
    [companyId, barcode, itemId, colorId, p.supplierId, p.warehouseId, p.locationId ?? null, lengthM, p.widthCm ?? null, p.gsm ?? null,
      p.byWeight ? null : calcWeight(lengthM, p.widthCm ?? null, p.gsm ?? null), p.weightKg ?? null, p.unitCostPerMeter && p.unitCostPerMeter > 0 ? p.unitCostPerMeter : null, p.currency ?? null,
      cleanText(p.lotNo) || null, p.invoiceNo, cleanText(p.note) || null, userId, p.byWeight ? 'WEIGHT' : 'LENGTH']);
  await client.query(
    `INSERT INTO inventory_movements (company_id, roll_id, movement_type, length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id)
     VALUES ($1,$2,'PURCHASE_RECEIPT', NULL, 'PURCHASE_RECEIPT', $3, $4, $5, $6)`,
    [companyId, ins.rows[0].id, p.receiptId, p.receiptNo, `استلام مخزني ${p.receiptNo}${p.invoiceNo ? ` — فاتورة ${p.invoiceNo}` : ' (معلّق)'}`, userId]);
  return { rollId: ins.rows[0].id, barcode, itemId };
}

export interface ReceiveYarnInput {
  receiptId: string; receiptNo: string; invoiceId: string | null; invoiceLineId: string | null; invoiceNo: string | null; supplierId: string | null; warehouseId: string; locationId?: string | null;
  materialName: string; designCode?: string; colorName?: string; colorCode?: string; weightKg: number; lotNo?: string | null; batchNo?: string | null;
  unitCostPerKg?: number | null; currency?: string | null; note?: string | null;
}
export async function receiveYarnLot(client: PoolClient, companyId: string, userId: string | null, p: ReceiveYarnInput): Promise<{ lotId: string; barcode: string }> {
  const barcode = await yarnBarcode(client, companyId);
  const itemId = await findOrCreateYarnItem(client, companyId, cleanText(p.materialName), cleanText(p.designCode));
  const colorId = await findOrCreateColor(client, companyId, cleanText(p.colorName), cleanText(p.colorCode));
  const ins = await client.query<{ id: string }>(
    `INSERT INTO yarn_lots (company_id, lot_no, barcode, item_id, color_id, supplier_id, warehouse_id, location_id, weight_kg, unit_cost, currency_code, batch_no,
       purchase_invoice_id, purchase_invoice_line_id, notes, created_by_user_id, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'AVAILABLE') RETURNING id`,
    [companyId, cleanText(p.lotNo) || null, barcode, itemId, colorId, p.supplierId, p.warehouseId, p.locationId ?? null, p.weightKg, p.unitCostPerKg && p.unitCostPerKg > 0 ? p.unitCostPerKg : null,
      p.currency || 'USD', cleanText(p.batchNo) || null, p.invoiceId, p.invoiceLineId, cleanText(p.note) || null, userId]);
  await client.query(
    `INSERT INTO yarn_lot_movements (company_id, yarn_lot_id, movement_type, weight_delta_kg, to_warehouse_id, reference_type, reference_id, notes, created_by_user_id)
     VALUES ($1,$2,'PURCHASE_RECEIPT',$3,$4,'PURCHASE_RECEIPT',$5,$6,$7)`,
    [companyId, ins.rows[0].id, p.weightKg, p.warehouseId, p.receiptId, `استلام خيط ${p.receiptNo}${p.invoiceNo ? ` — فاتورة ${p.invoiceNo}` : ' (معلّق)'}`, userId]);
  return { lotId: ins.rows[0].id, barcode };
}
