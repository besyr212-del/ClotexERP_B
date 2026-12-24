import type { Pool, PoolClient } from 'pg';
import { getPool } from '../db/pool.js';
import type { PartyType } from './partyActivityLogService.js';
import {
  type AggDbRow,
  type DbRawPageRow,
  buildAggregatedStatsQuery,
  buildPaginatedListQuery,
  facetsFromAggRows,
  hydrateRowsBeforeAfter,
  preResolveSearchContext,
  queryPartyAndSalesRepCatalogs,
  querySingleEventDetail,
  summarizeFromAggRows,
} from './partyAuditSqlBuilder.js';

type DbConn = Pick<Pool, 'query'> | PoolClient;

export type PartyAuditCategoryGroup = 'FINANCIAL' | 'ADMIN';
export type PartyAuditStatus =
  | 'CONFIRMED'
  | 'ACTIVE'
  | 'DRAFT'
  | 'PENDING'
  | 'CANCELLED'
  | 'VOIDED'
  | 'INACTIVE'
  | 'DELETED';

export type PartyAuditAmountKind = 'PRICED' | 'PENDING_PRICING' | 'UNSPECIFIED' | 'NON_FINANCIAL' | 'REDACTED';

export type PartyAuditKpiKey =
  | 'all'
  | 'accountsCreated'
  | 'financialOps'
  | 'priceEdits'
  | 'modifications'
  | 'returns'
  | 'cancellations'
  | 'deletionsAndDisabled';

export type PartyAuditSortBy =
  | 'eventAtDesc'
  | 'eventAtAsc'
  | 'amountDesc'
  | 'amountAsc'
  | 'partyNameAsc'
  | 'activityTypeAsc';

export type RecordPartyAuditInput = {
  companyId: string;
  userId: string | null;
  approvedByUserId?: string | null;
  partyType: PartyType;
  partyId: string | null;
  partyName?: string | null;
  partyCode?: string | null;
  partyPhone?: string | null;
  salesRepId?: string | null;
  salesRepName?: string | null;
  action: string;
  categoryGroup?: PartyAuditCategoryGroup;
  entityType: string;
  entityId: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  referenceNo?: string | null;
  status?: PartyAuditStatus | string | null;
  amount?: number | null;
  currencyCode?: string | null;
  financialDelta?: number | null;
  reason?: string | null;
  description: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  eventKey?: string | null;
  partyLogId?: string | null;
  extra?: Record<string, unknown> | null;
};

export type PartyAuditLogRow = {
  id: string;
  eventKey: string;
  eventAt: string;
  partyType: PartyType;
  partyId: string | null;
  partyName: string;
  partyCode: string | null;
  partyPhone: string | null;
  partyDeleted: boolean;
  salesRepId: string | null;
  salesRepName: string | null;
  activityType: string;
  activityLabelAr: string;
  categoryGroup: PartyAuditCategoryGroup;
  categoryLabelAr: string;
  referenceType: string | null;
  referenceId: string | null;
  referenceNo: string | null;
  targetPath: string | null;
  status: string;
  statusLabelAr: string;
  amount: number | null;
  amountKind: PartyAuditAmountKind;
  currencyCode: string | null;
  financialDelta: number | null;
  actorUserId: string | null;
  actorName: string | null;
  approverUserId: string | null;
  approverName: string | null;
  reason: string | null;
  description: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  financialRedacted: boolean;
  source: string;
};

export type PartyAuditSummary = {
  total: number;
  accountsCreated: number;
  financialOps: number;
  priceEdits: number;
  modifications: number;
  returns: number;
  cancellations: number;
  deletionsAndDisabled: number;
  currencyTotals: Array<{ currencyCode: string; totalAmount: number; count: number }>;
};

export type PartyAuditFilterOptions = {
  parties: Array<{ id: string; name: string; code: string | null; phone: string | null; isActive: boolean }>;
  salesReps: Array<{ id: string; name: string }>;
  actors: Array<{ id: string; name: string }>;
  activityTypes: Array<{ code: string; labelAr: string; categoryGroup: PartyAuditCategoryGroup; count: number }>;
  statuses: Array<{ code: string; labelAr: string; count: number }>;
  currencies: string[];
};

export type PartyAuditQueryFilters = {
  search?: string;
  period?: string;
  dateFrom?: string;
  dateTo?: string;
  partyId?: string;
  salesRepId?: string;
  actorUserId?: string;
  categoryGroup?: PartyAuditCategoryGroup;
  activityType?: string;
  status?: string;
  currencyCode?: string;
  amountMin?: number;
  amountMax?: number;
  kpiFilter?: PartyAuditKpiKey;
  sortBy?: PartyAuditSortBy;
  page?: number;
  pageSize?: number;
};

export const ACTIVITY_LABELS_AR: Record<string, string> = {
  PARTY_CREATED: 'إنشاء حساب',
  CREATED: 'إنشاء حساب',
  PARTY_UPDATED: 'تعديل بيانات الحساب',
  UPDATED: 'تعديل بيانات الحساب',
  PARTY_ACTIVATED: 'تفعيل الحساب',
  PARTY_DEACTIVATED: 'تعطيل الحساب',
  PARTY_DELETED: 'حذف الحساب',
  CATEGORY_CHANGED: 'تعديل التصنيف',
  SALES_REP_CHANGED: 'تعديل المندوب',
  PARTY_PROFILE: 'تعديل ملف المتابعة والسقف',
  COLLECTION_NOTE: 'ملاحظة متابعة تحصيل',
  NOTE: 'ملاحظة إدارية',
  LOCATION_ADDED: 'إضافة موقع جغرافي',
  LOCATION_UPDATED: 'تعديل موقع جغرافي',
  LOCATION_REMOVED: 'إلغاء موقع جغرافي',
  ATTACHMENT_ADDED: 'إضافة مرفق',
  ATTACHMENT_REMOVED: 'إزالة مرفق',
  CUSTOMER_ORDER_TOLERANCE: 'تعديل سماحية طلبية العميل',
  OPENING_BALANCE_POSTED: 'اعتماد رصيد افتتاحي',
  OPENING_BALANCE_VOIDED: 'إلغاء رصيد افتتاحي',
  OPENING_BALANCE_IMPORT: 'استيراد أرصدة افتتاحية',
  LEGACY_STATEMENT_IMPORT: 'استيراد كشف حساب قديم',
  STATEMENT_IMPORT: 'استيراد كشف حساب',
  INVOICE_CREATED: 'إنشاء فاتورة',
  INVOICE_DRAFT_UPDATED: 'تعديل مسودة فاتورة',
  INVOICE_CONFIRMED: 'اعتماد فاتورة',
  INVOICE_CONFIRMED_UPDATED: 'تعديل فاتورة مؤكدة',
  INVOICE_VOIDED: 'إلغاء فاتورة',
  INVOICE_DRAFT_DELETED: 'حذف مسودة فاتورة',
  PRICE_EDIT: 'تعديل أسعار الفاتورة',
  CUSTOMER_DISCOUNT: 'منح حسم عميل',
  CUSTOMER_DISCOUNT_CANCELLED: 'إلغاء حسم عميل',
  VOUCHER_CREATED: 'إنشاء سند',
  VOUCHER_UPDATED: 'تعديل مسودة سند',
  VOUCHER_CONFIRMED: 'اعتماد سند',
  PAYMENT: 'اعتماد دفعة / سند',
  VOUCHER_CANCELLED: 'إلغاء سند',
  RETURN_CREATED: 'إنشاء مرتجع',
  RETURN_UPDATED: 'تعديل مسودة مرتجع',
  RETURN_CONFIRMED: 'اعتماد مرتجع',
  RETURN: 'اعتماد مرتجع',
  RETURN_CANCELLED: 'إلغاء مرتجع',
  RETURN_INVOICE_REVERSAL: 'إلغاء مرتجع',
  CHECK_CREATED: 'استلام شيك',
  CHECK_DEPOSITED: 'إيداع شيك بالبنك',
  CHECK_CLEARED: 'تحصيل شيك',
  CHECK_RETURNED: 'ارتجاع شيك',
  CHECK_REPLACED: 'معالجة شيك مرتجع',
  CHECK_ENDORSED: 'تظهير شيك لمورد',
  CHECK_CANCELLED: 'إلغاء شيك',
  CHECK_BENEFICIARY_EDITED: 'تعديل مستفيد شيك',
  EXTERNAL_JOB_CREATED: 'إنشاء مهمة مصنعية',
  EXTERNAL_JOB_CONFIRMED: 'اعتماد مهمة مصنعية',
  EXTERNAL_JOB_FEE_POSTED: 'ترحيل أجرة مصنعية',
  EXTERNAL_JOB_EDITED: 'تعديل مهمة مصنعية',
  EXTERNAL_JOB_VOIDED: 'إلغاء مهمة مصنعية',
  SERVICE_INVOICE_POSTED: 'إصدار فاتورة خدمات مصنعية',
  SERVICE_INVOICE_REVISED: 'تعديل فاتورة خدمات مصنعية',
  SERVICE_INVOICE_VOIDED: 'إلغاء فاتورة خدمات مصنعية',
  BILLING_SERVICE_ADDED: 'إضافة خدمة فوترة',
};

export const STATUS_LABELS_AR: Record<string, string> = {
  CONFIRMED: 'مؤكدة / معتمدة',
  POSTED: 'مرحّلة / معتمدة',
  ACTIVE: 'فعّالة',
  DRAFT: 'مسودة',
  PENDING: 'قيد المراجعة',
  CANCELLED: 'ملغاة',
  VOIDED: 'ملغاة نهائياً',
  VOID: 'ملغاة نهائياً',
  INACTIVE: 'معطلة',
  DELETED: 'محذوفة',
};

export const FINANCIAL_ACTIVITY_TYPES = new Set<string>([
  'OPENING_BALANCE_POSTED',
  'OPENING_BALANCE_VOIDED',
  'OPENING_BALANCE_IMPORT',
  'LEGACY_STATEMENT_IMPORT',
  'STATEMENT_IMPORT',
  'INVOICE_CREATED',
  'INVOICE_DRAFT_UPDATED',
  'INVOICE_CONFIRMED',
  'INVOICE_CONFIRMED_UPDATED',
  'INVOICE_VOIDED',
  'INVOICE_DRAFT_DELETED',
  'PRICE_EDIT',
  'CUSTOMER_DISCOUNT',
  'CUSTOMER_DISCOUNT_CANCELLED',
  'VOUCHER_CREATED',
  'VOUCHER_UPDATED',
  'VOUCHER_CONFIRMED',
  'PAYMENT',
  'VOUCHER_CANCELLED',
  'RETURN_CREATED',
  'RETURN_UPDATED',
  'RETURN_CONFIRMED',
  'RETURN',
  'RETURN_CANCELLED',
  'RETURN_INVOICE_REVERSAL',
  'CHECK_CREATED',
  'CHECK_DEPOSITED',
  'CHECK_CLEARED',
  'CHECK_RETURNED',
  'CHECK_REPLACED',
  'CHECK_ENDORSED',
  'CHECK_CANCELLED',
  'EXTERNAL_JOB_FEE_POSTED',
  'SERVICE_INVOICE_POSTED',
  'SERVICE_INVOICE_REVISED',
  'SERVICE_INVOICE_VOIDED',
  'BILLING_SERVICE_ADDED',
]);

const MODIFICATION_TYPES = new Set<string>([
  'PARTY_UPDATED',
  'UPDATED',
  'CATEGORY_CHANGED',
  'SALES_REP_CHANGED',
  'PARTY_PROFILE',
  'CUSTOMER_ORDER_TOLERANCE',
  'INVOICE_DRAFT_UPDATED',
  'INVOICE_CONFIRMED_UPDATED',
  'PRICE_EDIT',
  'VOUCHER_UPDATED',
  'RETURN_UPDATED',
  'CHECK_REPLACED',
  'CHECK_BENEFICIARY_EDITED',
  'LOCATION_UPDATED',
  'EXTERNAL_JOB_EDITED',
  'SERVICE_INVOICE_REVISED',
]);

const CANCELLATION_RETURN_TYPES = new Set<string>([
  'INVOICE_VOIDED',
  'VOUCHER_CANCELLED',
  'RETURN_CREATED',
  'RETURN_CONFIRMED',
  'RETURN',
  'RETURN_CANCELLED',
  'RETURN_INVOICE_REVERSAL',
  'CUSTOMER_DISCOUNT_CANCELLED',
  'OPENING_BALANCE_VOIDED',
  'CHECK_RETURNED',
  'CHECK_CANCELLED',
  'SERVICE_INVOICE_VOIDED',
  'EXTERNAL_JOB_VOIDED',
]);

const DELETION_DISABLED_TYPES = new Set<string>([
  'PARTY_DELETED',
  'PARTY_DEACTIVATED',
  'INVOICE_DRAFT_DELETED',
  'LOCATION_REMOVED',
  'ATTACHMENT_REMOVED',
]);

const ACCOUNTS_CREATED_TYPES = new Set<string>(['PARTY_CREATED', 'CREATED']);

const FINANCIAL_OBJECT_KEYS = new Set<string>([
  'amount',
  'amountUsd',
  'total',
  'totalAmount',
  'totalAmountUsd',
  'subtotal',
  'discount',
  'discountTotal',
  'tax',
  'taxTotal',
  'paidAmount',
  'remainingAmount',
  'unitPrice',
  'unitCost',
  'lineTotal',
  'price',
  'oldPrice',
  'newPrice',
  'creditLimit',
  'creditLimitCurrency',
  'promisedAmount',
  'promisedCurrency',
  'currencyCode',
  'currency',
  'exchangeRateToUsd',
  'financialDelta',
  'delta',
  'balance',
  'openingDebit',
  'openingCredit',
  'openingBalanceDebit',
  'openingBalanceCredit',
  'totalDebit',
  'totalCredit',
  'totalBefore',
  'totalAfter',
  'pricingStatus',
  'amountKind',
  'gl',
]);

const NON_FINANCIAL_ADMIN_DESCRIPTION_TYPES = new Set<string>([
  'PARTY_CREATED',
  'PARTY_UPDATED',
  'PARTY_ACTIVATED',
  'PARTY_DEACTIVATED',
  'PARTY_DELETED',
  'CATEGORY_CHANGED',
  'SALES_REP_CHANGED',
  'NOTE',
  'LOCATION_ADDED',
  'LOCATION_UPDATED',
  'LOCATION_REMOVED',
  'ATTACHMENT_ADDED',
  'ATTACHMENT_REMOVED',
  'CUSTOMER_ORDER_TOLERANCE',
  'CHECK_BENEFICIARY_EDITED',
  'EXTERNAL_JOB_CREATED',
  'EXTERNAL_JOB_CONFIRMED',
  'EXTERNAL_JOB_EDITED',
  'EXTERNAL_JOB_VOIDED',
]);

export function normalizeActivityType(raw: string, referenceType?: string | null): string {
  const code = String(raw || '').trim().toUpperCase();
  if (code === 'CREATED') return 'PARTY_CREATED';
  if (code === 'UPDATED') return 'PARTY_UPDATED';
  if (code === 'RETURN') return 'RETURN_CONFIRMED';
  if (code === 'RETURN_INVOICE_REVERSAL') return 'RETURN_CANCELLED';
  if (code === 'CUSTOMER_DISCOUNT_CANCEL') return 'CUSTOMER_DISCOUNT_CANCELLED';
  if (code === 'CUSTOMER_ORDER_TOLERANCE') return 'PARTY_UPDATED';
  if (code === 'PAYMENT' && referenceType === 'VOUCHER') return 'VOUCHER_CONFIRMED';
  return code || 'PARTY_UPDATED';
}

export function resolveCategoryGroup(activityType: string): PartyAuditCategoryGroup {
  return FINANCIAL_ACTIVITY_TYPES.has(activityType) ? 'FINANCIAL' : 'ADMIN';
}

export function labelForActivity(activityType: string): string {
  return ACTIVITY_LABELS_AR[activityType] ?? activityType;
}

export function labelForStatus(status: string): string {
  return STATUS_LABELS_AR[status] ?? status;
}

export function normalizeAuditStatus(raw: string | null | undefined, fallback: PartyAuditStatus = 'CONFIRMED'): string {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return fallback;
  if (s === 'POSTED') return 'CONFIRMED';
  return s;
}

function round2(n: unknown): number | null {
  if (n === null || n === undefined || n === '') return null;
  const num = Number(n);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
}

export function resolvePartyAuditTargetPath(
  partyType: PartyType,
  partyId: string | null,
  referenceType: string | null,
  referenceId: string | null,
  referenceNo: string | null,
  activityType: string,
): string | null {
  const rt = String(referenceType || '').toUpperCase();
  if (rt === 'SALE_INVOICE' || rt === 'SALES_INVOICE') {
    return referenceId ? `/invoices/sales/${referenceId}/edit` : '/invoices/sales';
  }
  if (rt === 'PURCHASE_INVOICE') {
    return referenceId ? `/invoices/purchases/${referenceId}/edit` : '/invoices/purchases';
  }
  if (rt === 'VOUCHER') {
    return referenceId ? `/bonds/records/${referenceId}` : '/bonds/records';
  }
  if (rt === 'RETURN_INVOICE') {
    return referenceNo ? `/invoices/returns?search=${encodeURIComponent(referenceNo)}` : '/invoices/returns';
  }
  if (rt === 'CHECK') {
    return referenceNo ? `/treasury/checks-vault?search=${encodeURIComponent(referenceNo)}` : '/treasury/checks-vault';
  }
  if (rt === 'EXTERNAL_JOB') {
    return referenceId ? `/purchases/external-jobs/${referenceId}` : '/purchases/external-jobs';
  }
  if (rt === 'EXTERNAL_SERVICE_INVOICE') {
    return '/purchases/external-billing';
  }
  if (rt === 'OPENING_BALANCE' || rt === 'JOURNAL_ENTRY') {
    return '/journal';
  }
  if (rt === 'CUSTOMER_DISCOUNT' || rt === 'LEGACY_STATEMENT_IMPORT') {
    return partyId ? `/customers/statement?customerId=${encodeURIComponent(partyId)}` : '/customers';
  }
  if (activityType === 'PARTY_DELETED') return null;
  if (partyType === 'CUSTOMER') {
    return partyId ? '/customers' : null;
  }
  return partyId ? '/suppliers' : null;
}

export async function recordPartyAuditEvent(db: DbConn, input: RecordPartyAuditInput): Promise<void> {
  if (input.partyType !== 'CUSTOMER' && input.partyType !== 'SUPPLIER') return;

  let partyName = input.partyName?.trim() || null;
  let partyCode = input.partyCode?.trim() || null;
  let partyPhone = input.partyPhone?.trim() || null;
  let salesRepId = input.salesRepId ?? null;
  let salesRepName = input.salesRepName?.trim() || null;

  if (input.partyId && (!partyName || partyCode === null || (input.partyType === 'CUSTOMER' && salesRepName === null))) {
    if (input.partyType === 'CUSTOMER') {
      const r = await db.query<{
        name: string;
        code: string | null;
        phone: string | null;
        sales_rep_id: string | null;
        sales_rep_name: string | null;
      }>(
        `SELECT c.name, c.code, c.phone, c.sales_rep_id, sr.full_name AS sales_rep_name
         FROM customers c
         LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = c.company_id
         WHERE c.id = $1 AND c.company_id = $2`,
        [input.partyId, input.companyId],
      );
      if (r.rows[0]) {
        partyName = partyName || r.rows[0].name;
        partyCode = partyCode ?? r.rows[0].code;
        partyPhone = partyPhone ?? r.rows[0].phone;
        salesRepId = salesRepId ?? r.rows[0].sales_rep_id;
        salesRepName = salesRepName ?? r.rows[0].sales_rep_name;
      }
    } else {
      const r = await db.query<{ name: string; code: string | null; phone: string | null }>(
        `SELECT name, code, phone FROM suppliers WHERE id = $1 AND company_id = $2`,
        [input.partyId, input.companyId],
      );
      if (r.rows[0]) {
        partyName = partyName || r.rows[0].name;
        partyCode = partyCode ?? r.rows[0].code;
        partyPhone = partyPhone ?? r.rows[0].phone;
      }
    }
  }

  const normalizedAction = normalizeAuditActionForStorage(input.action);
  const categoryGroup = input.categoryGroup ?? resolveCategoryGroup(normalizeActivityType(normalizedAction, input.referenceType));
  const payload: Record<string, unknown> = {
    ...(input.extra ?? {}),
    _partyAudit: true,
    partyType: input.partyType,
    partyId: input.partyId,
    partyName: partyName ?? '—',
    partyCode,
    partyPhone,
    salesRepId,
    salesRepName,
    activityType: normalizedAction,
    categoryGroup,
    referenceType: input.referenceType ?? null,
    referenceId: input.referenceId ?? null,
    referenceNo: input.referenceNo ?? null,
    status: normalizeAuditStatus(input.status),
    amount: input.amount !== undefined && input.amount !== null ? round2(input.amount) : null,
    currencyCode: input.currencyCode ? String(input.currencyCode).trim().toUpperCase() : null,
    financialDelta:
      input.financialDelta !== undefined && input.financialDelta !== null ? round2(input.financialDelta) : null,
    reason: input.reason?.trim() || null,
    description: input.description,
    before: input.before ?? null,
    after: input.after ?? null,
    eventKey: input.eventKey ?? (input.partyLogId ? `PL:${input.partyLogId}` : null),
    partyLogId: input.partyLogId ?? null,
    approvedByUserId: input.approvedByUserId ?? null,
  };

  await db.query(
    `INSERT INTO audit_logs (company_id, user_id, action, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [input.companyId, input.userId, normalizedAction, input.entityType, input.entityId, JSON.stringify(payload)],
  );
}

function normalizeAuditActionForStorage(raw: string): string {
  return String(raw || 'PARTY_UPDATED').trim().toUpperCase();
}

const SENSITIVE_FINANCIAL_KEY_RE =
  /amount|price|cost|limit|balance|currency|rate|total|debit|credit|tax|discount|delta|paid|remaining|subtotal|fee|net|gross|promised|cashbox|settlement|payment|money|value|wage|pricingStatus|amountKind/i;
const TEXT_SENSITIVE_KEY_RE = /^(note|notes|reason|cancellationReason|voidReason|description|memo)$/i;

function containsFinancialText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  if (/\b(?:USD|EGP|TRY|SYP|EUR|SAR|AED|GBP|TL|LE)\b/i.test(s)) return true;
  if (/دولار|جنيه|ليرة|يورو|ريال|درهم|مبلغ|رصيد|سعر|تكلفة|إجمالي|خصم|حسم|مدفوع|متبقي|شيك|ضريبة|سداد|دفعة|مستحق|دائن|مدين|سقف|ائتمان|أجرة|أجور|بانتظار التسعير|PENDING_PRICING/i.test(s)) {
    return true;
  }
  if (/(?:[$€£₺]|\d+(?:[.,]\d+)?\s*%)/.test(s)) return true;
  return false;
}

function stripFinancialFieldsFromObject(
  obj: Record<string, unknown> | null,
  strictTextRedact = false,
): {
  cleaned: Record<string, unknown> | null;
  removedAny: boolean;
} {
  if (!obj) return { cleaned: null, removedAny: false };
  const out: Record<string, unknown> = {};
  let removedAny = false;
  for (const [k, v] of Object.entries(obj)) {
    if (FINANCIAL_OBJECT_KEYS.has(k) || SENSITIVE_FINANCIAL_KEY_RE.test(k)) {
      removedAny = true;
      continue;
    }
    if (TEXT_SENSITIVE_KEY_RE.test(k) && (strictTextRedact || containsFinancialText(v))) {
      removedAny = true;
      continue;
    }
    if (Array.isArray(v)) {
      const cleanedArr = v.map((item) => {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const sub = stripFinancialFieldsFromObject(item as Record<string, unknown>, strictTextRedact);
          if (sub.removedAny) removedAny = true;
          return sub.cleaned ?? {};
        }
        if (typeof item === 'string' && (strictTextRedact || containsFinancialText(item))) {
          removedAny = true;
          return '[محجوب]';
        }
        return item;
      });
      out[k] = cleanedArr;
    } else if (v && typeof v === 'object') {
      const sub = stripFinancialFieldsFromObject(v as Record<string, unknown>, strictTextRedact);
      if (sub.removedAny) removedAny = true;
      if (sub.cleaned && Object.keys(sub.cleaned).length > 0) out[k] = sub.cleaned;
    } else if (typeof v === 'string' && containsFinancialText(v)) {
      removedAny = true;
      out[k] = '[محجوب]';
    } else {
      out[k] = v;
    }
  }
  return {
    cleaned: Object.keys(out).length > 0 ? out : null,
    removedAny,
  };
}

export function redactRowForNonFinancialViewer(row: PartyAuditLogRow): PartyAuditLogRow {
  const sensitiveByType =
    row.categoryGroup === 'FINANCIAL' || !NON_FINANCIAL_ADMIN_DESCRIPTION_TYPES.has(row.activityType);
  const baseHadMoney =
    sensitiveByType ||
    row.amount !== null ||
    row.currencyCode !== null ||
    row.financialDelta !== null ||
    Boolean(row.reason && containsFinancialText(row.reason)) ||
    containsFinancialText(row.description);

  const beforeRes = stripFinancialFieldsFromObject(row.before, baseHadMoney);
  const afterRes = stripFinancialFieldsFromObject(row.after, baseHadMoney);
  const hadMoney = baseHadMoney || beforeRes.removedAny || afterRes.removedAny;

  let description = row.description;
  if (
    sensitiveByType ||
    containsFinancialText(row.description) ||
    beforeRes.removedAny ||
    afterRes.removedAny
  ) {
    const refPart = row.referenceNo ? ` — مرجع: ${row.referenceNo}` : '';
    description = `${row.activityLabelAr}${refPart} (التفاصيل المالية محجوبة حسب الصلاحية)`;
  }

  const reason =
    row.reason && (sensitiveByType || hadMoney || containsFinancialText(row.reason))
      ? null
      : row.reason;

  const targetPath =
    row.categoryGroup === 'FINANCIAL' &&
    row.targetPath &&
    (row.targetPath.startsWith('/customers/statement') ||
      row.targetPath.startsWith('/suppliers/statement') ||
      row.targetPath.startsWith('/journal'))
      ? null
      : row.targetPath;

  return {
    ...row,
    amount: null,
    amountKind: hadMoney ? 'REDACTED' : row.amountKind,
    currencyCode: null,
    financialDelta: null,
    targetPath,
    before: beforeRes.cleaned,
    after: afterRes.cleaned,
    reason,
    description,
    financialRedacted: hadMoney,
  };
}

const RETURN_KPI_TYPES = new Set<string>([
  'RETURN_CREATED',
  'RETURN_UPDATED',
  'RETURN_CONFIRMED',
  'RETURN',
  'RETURN_CANCELLED',
  'RETURN_INVOICE_REVERSAL',
]);

function matchesKpi(row: PartyAuditLogRow, kpi?: PartyAuditKpiKey): boolean {
  if (!kpi || kpi === 'all') return true;
  if (kpi === 'accountsCreated') return ACCOUNTS_CREATED_TYPES.has(row.activityType);
  if (kpi === 'financialOps') return row.categoryGroup === 'FINANCIAL';
  if (kpi === 'priceEdits') return row.activityType === 'PRICE_EDIT';
  if (kpi === 'modifications') return MODIFICATION_TYPES.has(row.activityType);
  if (kpi === 'returns') return RETURN_KPI_TYPES.has(row.activityType);
  if (kpi === 'cancellations') return CANCELLATION_RETURN_TYPES.has(row.activityType) || row.status === 'VOIDED' || row.status === 'CANCELLED';
  if (kpi === 'deletionsAndDisabled') return DELETION_DISABLED_TYPES.has(row.activityType) || row.status === 'DELETED' || row.status === 'INACTIVE';
  return true;
}

export function computeAuditSummary(rows: PartyAuditLogRow[], canSeeCost: boolean): PartyAuditSummary {
  const byCurrency = new Map<string, { currencyCode: string; totalAmount: number; count: number }>();
  let accountsCreated = 0;
  let financialOps = 0;
  let priceEdits = 0;
  let modifications = 0;
  let returns = 0;
  let cancellations = 0;
  let deletionsAndDisabled = 0;

  for (const r of rows) {
    if (matchesKpi(r, 'accountsCreated')) accountsCreated++;
    if (matchesKpi(r, 'financialOps')) financialOps++;
    if (matchesKpi(r, 'priceEdits')) priceEdits++;
    if (matchesKpi(r, 'modifications')) modifications++;
    if (matchesKpi(r, 'returns')) returns++;
    if (matchesKpi(r, 'cancellations')) cancellations++;
    if (matchesKpi(r, 'deletionsAndDisabled')) deletionsAndDisabled++;

    if (canSeeCost && r.amount !== null && r.currencyCode) {
      const cur = byCurrency.get(r.currencyCode) ?? { currencyCode: r.currencyCode, totalAmount: 0, count: 0 };
      cur.totalAmount = Math.round((cur.totalAmount + r.amount) * 100) / 100;
      cur.count += 1;
      byCurrency.set(r.currencyCode, cur);
    }
  }

  return {
    total: rows.length,
    accountsCreated,
    financialOps,
    priceEdits,
    modifications,
    returns,
    cancellations,
    deletionsAndDisabled,
    currencyTotals: canSeeCost ? [...byCurrency.values()].sort((a, b) => a.currencyCode.localeCompare(b.currencyCode)) : [],
  };
}

function hasExtraFiltersBeyondBaseFacets(filters: PartyAuditQueryFilters, canSeeCost: boolean): boolean {
  return Boolean(
    filters.actorUserId ||
      filters.activityType ||
      filters.status ||
      (canSeeCost &&
        (filters.currencyCode ||
          (filters.amountMin !== undefined && Number.isFinite(filters.amountMin)) ||
          (filters.amountMax !== undefined && Number.isFinite(filters.amountMax)))) ||
      (filters.kpiFilter && filters.kpiFilter !== 'all') ||
      filters.search?.trim(),
  );
}

function extractBaseFilters(filters: PartyAuditQueryFilters): PartyAuditQueryFilters {
  return {
    period: filters.period,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    partyId: filters.partyId,
    salesRepId: filters.salesRepId,
    categoryGroup: filters.categoryGroup,
  };
}

async function withAuditReadClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL jit = off');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore rollback error */
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function listPartyAuditLogs(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
  forExport?: boolean;
  includeFilters?: boolean;
}): Promise<{
  rows: PartyAuditLogRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: PartyAuditSummary;
  filters?: PartyAuditFilterOptions;
}> {
  const { companyId, partyType, filters, canSeeCost, forExport, includeFilters } = input;
  const page = forExport ? 1 : Math.max(1, Number(filters.page) || 1);
  const queryLimit = forExport ? 20000 : Math.min(200, Math.max(1, Number(filters.pageSize) || 50));
  const offset = forExport ? 0 : (page - 1) * queryLimit;
  const extraBeyondBase = Boolean(includeFilters) && hasExtraFiltersBeyondBaseFacets(filters, canSeeCost);

  return withAuditReadClient(async (client) => {
    const searchCtx = filters.search?.trim()
      ? await preResolveSearchContext(client, companyId, partyType, filters.search)
      : null;

    const listQuery = buildPaginatedListQuery({
      companyId,
      partyType,
      filters,
      canSeeCost,
      limit: queryLimit,
      offset,
      searchCtx,
    });
    const rawPageRes = await client.query<DbRawPageRow>(listQuery.sql, listQuery.params);
    const hydrated = await hydrateRowsBeforeAfter(client, companyId, partyType, rawPageRes.rows, {
      hydrateParty: listQuery.hydratePartyMetadata,
    });
    const rows = canSeeCost ? hydrated : hydrated.map(redactRowForNonFinancialViewer);

    const aggQuery = buildAggregatedStatsQuery({
      companyId,
      partyType,
      filters,
      canSeeCost,
      includeActivityFacet: Boolean(includeFilters && !extraBeyondBase),
      searchCtx,
    });
    const aggRes = await client.query<AggDbRow>(aggQuery.sql, aggQuery.params);
    const summary = summarizeFromAggRows(aggRes.rows, canSeeCost);

    let filterOpts: PartyAuditFilterOptions | undefined;
    if (includeFilters) {
      const catalogs = await queryPartyAndSalesRepCatalogs(client, companyId, partyType);
      if (extraBeyondBase) {
        const baseAggQuery = buildAggregatedStatsQuery({
          companyId,
          partyType,
          filters: extractBaseFilters(filters),
          canSeeCost,
          includeActivityFacet: true,
        });
        const baseAggRes = await client.query<AggDbRow>(baseAggQuery.sql, baseAggQuery.params);
        filterOpts = facetsFromAggRows(baseAggRes.rows, catalogs.parties, catalogs.salesReps, canSeeCost);
      } else {
        filterOpts = facetsFromAggRows(aggRes.rows, catalogs.parties, catalogs.salesReps, canSeeCost);
      }
    }

    const pageSize = forExport ? Math.max(1, Math.min(20000, summary.total || 1)) : queryLimit;

    return {
      rows,
      total: summary.total,
      page,
      pageSize,
      summary,
      ...(includeFilters && filterOpts ? { filters: filterOpts } : {}),
    };
  });
}

export async function getPartyAuditSummary(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
}): Promise<PartyAuditSummary> {
  return withAuditReadClient(async (client) => {
    const searchCtx = input.filters.search?.trim()
      ? await preResolveSearchContext(client, input.companyId, input.partyType, input.filters.search)
      : null;
    const aggQuery = buildAggregatedStatsQuery({
      companyId: input.companyId,
      partyType: input.partyType,
      filters: input.filters,
      canSeeCost: input.canSeeCost,
      includeActivityFacet: false,
      searchCtx,
    });
    const aggRes = await client.query<AggDbRow>(aggQuery.sql, aggQuery.params);
    return summarizeFromAggRows(aggRes.rows, input.canSeeCost);
  });
}

export async function getPartyAuditDetail(input: {
  companyId: string;
  partyType: PartyType;
  idOrKey: string;
  canSeeCost: boolean;
}): Promise<PartyAuditLogRow | null> {
  return withAuditReadClient((client) =>
    querySingleEventDetail(client, input.companyId, input.partyType, input.idOrKey, input.canSeeCost),
  );
}

export async function getPartyAuditFilterOptions(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
}): Promise<PartyAuditFilterOptions> {
  return withAuditReadClient(async (client) => {
    const baseFilters = extractBaseFilters(input.filters);
    const aggQuery = buildAggregatedStatsQuery({
      companyId: input.companyId,
      partyType: input.partyType,
      filters: baseFilters,
      canSeeCost: input.canSeeCost,
      includeActivityFacet: true,
    });
    const aggRes = await client.query<AggDbRow>(aggQuery.sql, aggQuery.params);
    const catalogs = await queryPartyAndSalesRepCatalogs(client, input.companyId, input.partyType);
    return facetsFromAggRows(aggRes.rows, catalogs.parties, catalogs.salesReps, input.canSeeCost);
  });
}

export async function listLegacyFlatPartyLogs(input: {
  companyId: string;
  partyType: PartyType;
  search?: string;
  activityType?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
  canSeeCost: boolean;
}) {
  const res = await listPartyAuditLogs({
    companyId: input.companyId,
    partyType: input.partyType,
    filters: {
      search: input.search,
      activityType: input.activityType,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      page: input.page,
      pageSize: input.pageSize,
    },
    canSeeCost: input.canSeeCost,
  });
  return {
    rows: res.rows.map((r) => ({
      id: r.id,
      party_type: r.partyType,
      party_id: r.partyId,
      party_name: r.partyName,
      activity_type: r.activityType,
      reference_type: r.referenceType,
      reference_id: r.referenceId,
      reference_no: r.referenceNo,
      amount: r.amount !== null ? String(r.amount) : null,
      currency_code: r.currencyCode,
      description: r.description,
      created_at: r.eventAt,
      created_by_name: r.actorName,
    })),
    total: res.total,
    page: res.page,
    pageSize: res.pageSize,
  };
}
