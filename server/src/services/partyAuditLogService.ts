import type { Pool, PoolClient } from 'pg';
import { getPool } from '../db/pool.js';
import type { PartyType } from './partyActivityLogService.js';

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

export type PartyAuditKpiKey =
  | 'all'
  | 'accountsCreated'
  | 'financialOps'
  | 'modifications'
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
  modifications: number;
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
  ACTIVE: 'فعّالة',
  DRAFT: 'مسودة',
  PENDING: 'قيد المراجعة',
  CANCELLED: 'ملغاة',
  VOIDED: 'ملغاة نهائياً',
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

function isoString(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  const s = String(v ?? '').trim();
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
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
  /amount|price|cost|limit|balance|currency|rate|total|debit|credit|tax|discount|delta|paid|remaining|subtotal|fee|net|gross|promised|cashbox|settlement|payment|money|value|wage/i;
const TEXT_SENSITIVE_KEY_RE = /^(note|notes|reason|cancellationReason|voidReason|description|memo)$/i;

function containsFinancialText(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const s = value.trim();
  if (!s) return false;
  if (/\b(?:USD|EGP|TRY|SYP|EUR|SAR|AED|GBP|TL|LE)\b/i.test(s)) return true;
  if (/دولار|جنيه|ليرة|يورو|ريال|درهم|مبلغ|رصيد|سعر|تكلفة|إجمالي|خصم|حسم|مدفوع|متبقي|شيك|ضريبة|سداد|دفعة|مستحق|دائن|مدين|سقف|ائتمان|أجرة|أجور/i.test(s)) {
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

function redactRowForNonFinancialViewer(row: PartyAuditLogRow): PartyAuditLogRow {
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

function safeRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

type InternalCandidate = PartyAuditLogRow & { priority: number };

async function loadUnifiedPartyAuditRows(
  companyId: string,
  partyType: PartyType,
  options?: {
    partyIdFilter?: string;
    categoryGroup?: PartyAuditCategoryGroup;
    withCatalogs?: boolean;
  },
): Promise<{
  rows: PartyAuditLogRow[];
  partiesDb: Array<{ id: string; name: string; code: string | null; phone: string | null; is_active: boolean }>;
  salesRepsDb: Array<{ id: string; name: string }>;
}> {
  const partyIdFilter = options?.partyIdFilter;
  const adminOnly = options?.categoryGroup === 'ADMIN';
  const withCatalogs = Boolean(options?.withCatalogs);
  const isCust = partyType === 'CUSTOMER';

  const qPartiesDb = (client: { query: typeof getPool extends () => infer P ? P extends { query: infer Q } ? Q : never : never }) =>
    client.query<{ id: string; name: string; code: string | null; phone: string | null; is_active: boolean }>(
      `SELECT id, name, code, phone, is_active FROM ${isCust ? 'customers' : 'suppliers'} WHERE company_id = $1 ORDER BY name`,
      [companyId],
    );
  const qSalesRepsDb = (client: { query: typeof getPool extends () => infer P ? P extends { query: infer Q } ? Q : never : never }) =>
    client.query<{ id: string; name: string }>(
      `SELECT id, full_name AS name FROM sales_reps WHERE company_id = $1 ORDER BY full_name`,
      [companyId],
    );

  const client = await getPool().connect();
  const qAuditLogs = () =>
    client.query<{
      id: string;
      action: string;
      entity_type: string;
      entity_id: string | null;
      details: Record<string, unknown> | null;
      created_at: Date;
      actor_user_id: string | null;
      actor_name: string | null;
      resolved_party_id: string | null;
      resolved_party_name: string | null;
      resolved_party_code: string | null;
      resolved_party_phone: string | null;
      resolved_sales_rep_id: string | null;
      resolved_sales_rep_name: string | null;
      party_exists: boolean;
      resolved_approver_name: string | null;
      ob_amount: string | null;
      ob_currency: string | null;
      ob_side: string | null;
      ob_notes: string | null;
      ob_void_reason: string | null;
      ob_status: string | null;
      v_no: string | null;
      v_type: string | null;
      v_amount: string | null;
      v_currency: string | null;
      v_status: string | null;
      v_notes: string | null;
      ch_no: string | null;
      ch_amount: string | null;
      ch_currency: string | null;
      esi_no: string | null;
      esi_currency: string | null;
      esi_total: string | null;
    }>(
      `SELECT al.id, al.action, al.entity_type, al.entity_id, al.details, al.created_at,
              al.user_id AS actor_user_id,
              COALESCE(u.full_name, u.username) AS actor_name,
              COALESCE(ua_name.full_name, ua_name.username) AS resolved_approver_name,
              COALESCE(
                NULLIF(al.details->>'partyId', '')::uuid,
                CASE WHEN al.entity_type = $3 THEN al.entity_id END,
                ob.subject_id,
                v.party_id,
                ch.party_id,
                esi.supplier_id,
                NULLIF(al.details->>'subjectId', '')::uuid
              ) AS resolved_party_id,
              COALESCE(
                p_live.name,
                NULLIF(al.details->>'partyName', ''),
                v.party_name,
                ch.party_name,
                '—'
              ) AS resolved_party_name,
              COALESCE(p_live.code, NULLIF(al.details->>'partyCode', '')) AS resolved_party_code,
              COALESCE(p_live.phone, NULLIF(al.details->>'partyPhone', '')) AS resolved_party_phone,
              COALESCE(${isCust ? 'p_live.sales_rep_id' : 'NULL::uuid'}, NULLIF(al.details->>'salesRepId', '')::uuid) AS resolved_sales_rep_id,
              COALESCE(${isCust ? 'sr.full_name' : 'NULL::text'}, NULLIF(al.details->>'salesRepName', '')) AS resolved_sales_rep_name,
              (p_live.id IS NOT NULL) AS party_exists,
              ob.amount::text AS ob_amount, ob.currency_code AS ob_currency, ob.side AS ob_side, ob.notes AS ob_notes, ob.void_reason AS ob_void_reason, ob.status AS ob_status,
              v.voucher_no AS v_no, v.voucher_type AS v_type, v.amount::text AS v_amount, v.currency_code AS v_currency, v.status AS v_status, v.notes AS v_notes,
              ch.check_no AS ch_no, ch.amount::text AS ch_amount, ch.currency_code AS ch_currency,
              esi.invoice_no AS esi_no, esi.currency_code AS esi_currency, esi.total::text AS esi_total
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       LEFT JOIN users ua_name ON ua_name.id = NULLIF(al.details->>'approvedByUserId', '')::uuid
       LEFT JOIN opening_balances ob
         ON al.action IN ('OPENING_BALANCE_POSTED', 'OPENING_BALANCE_VOIDED')
        AND ob.id = al.entity_id AND ob.company_id = al.company_id
       LEFT JOIN vouchers v
         ON al.action IN ('VOUCHER_CREATED', 'VOUCHER_CONFIRMED', 'VOUCHER_UPDATED', 'VOUCHER_CANCELLED')
        AND v.id = al.entity_id AND v.company_id = al.company_id
       LEFT JOIN checks ch
         ON al.entity_type = 'check' AND ch.id = al.entity_id AND ch.company_id = al.company_id
       LEFT JOIN external_service_invoices esi
         ON al.entity_type = 'external_service_invoice' AND esi.id = al.entity_id AND esi.company_id = al.company_id
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p_live
         ON p_live.company_id = al.company_id
        AND p_live.id = COALESCE(
          NULLIF(al.details->>'partyId', '')::uuid,
          CASE WHEN al.entity_type = $3 THEN al.entity_id END,
          ob.subject_id,
          v.party_id,
          ch.party_id,
          esi.supplier_id,
          NULLIF(al.details->>'subjectId', '')::uuid
        )
       ${
         isCust
           ? 'LEFT JOIN sales_reps sr ON sr.id = COALESCE(p_live.sales_rep_id, NULLIF(al.details->>\'salesRepId\', \'\')::uuid) AND sr.company_id = al.company_id'
           : ''
       }
       WHERE al.company_id = $1
         AND (
           ((al.details->>'_partyAudit') = 'true' AND (al.details->>'partyType') = $2)
           OR (
             al.action IN ('OPENING_BALANCE_POSTED', 'OPENING_BALANCE_VOIDED')
             AND COALESCE(al.details->>'partyType', al.details->>'kind', ob.kind) = $2
           )
           OR (
             al.action IN ('VOUCHER_CREATED', 'VOUCHER_CONFIRMED')
             AND COALESCE(al.details->>'partyType', v.party_type) = $2
             AND (v.party_id IS NOT NULL OR NULLIF(al.details->>'partyId','') IS NOT NULL)
           )
           OR (
             al.action = 'CHECK_BENEFICIARY_EDITED'
             AND COALESCE(al.details->>'partyType', ch.party_type) = $2
             AND ch.party_id IS NOT NULL
           )
           OR (
             $2 = 'CUSTOMER' AND al.action = 'CUSTOMER_ORDER_TOLERANCE'
           )
           OR (
             $2 = 'SUPPLIER' AND al.action = 'SERVICE_INVOICE_REVISED'
           )
         )
         ${
           partyIdFilter
             ? `AND COALESCE(
                 NULLIF(al.details->>'partyId', '')::uuid,
                 CASE WHEN al.entity_type = $3 THEN al.entity_id END,
                 ob.subject_id,
                 v.party_id,
                 ch.party_id,
                 esi.supplier_id,
                 NULLIF(al.details->>'subjectId', '')::uuid
               ) = $4::uuid`
             : ''
         }
       ORDER BY al.created_at DESC`,
      partyIdFilter
        ? [companyId, partyType, isCust ? 'customer' : 'supplier', partyIdFilter]
        : [companyId, partyType, isCust ? 'customer' : 'supplier'],
    );

  const qPartyCreated = () =>
    isCust
      ? client.query<{
          id: string; name: string; code: string | null; phone: string | null;
          sales_rep_id: string | null; sales_rep_name: string | null; is_active: boolean; created_at: Date;
        }>(
          `SELECT c.id, c.name, c.code, c.phone, c.sales_rep_id, sr.full_name AS sales_rep_name, c.is_active, c.created_at
           FROM customers c
           LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = c.company_id
           WHERE c.company_id = $1 ${partyIdFilter ? 'AND c.id = $2::uuid' : ''}`,
          partyIdFilter ? [companyId, partyIdFilter] : [companyId],
        )
      : client.query<{
          id: string; name: string; code: string | null; phone: string | null;
          sales_rep_id: null; sales_rep_name: null; is_active: boolean; created_at: Date;
        }>(
          `SELECT s.id, s.name, s.code, s.phone, NULL::uuid AS sales_rep_id, NULL::text AS sales_rep_name, s.is_active, s.created_at
           FROM suppliers s
           WHERE s.company_id = $1 ${partyIdFilter ? 'AND s.id = $2::uuid' : ''}`,
          partyIdFilter ? [companyId, partyIdFilter] : [companyId],
        );

  const qInvoices = () =>
    isCust
      ? client.query<{
          id: string; invoice_no: string; invoice_date: string; party_id: string; party_name: string;
          party_code: string | null; party_phone: string | null; sales_rep_id: string | null; sales_rep_name: string | null;
          currency_code: string; total_amount: string; document_status: string; notes: string | null;
          void_reason: string | null; created_at: Date; confirmed_at: Date | null; voided_at: Date | null; updated_at: Date;
          created_by: string | null; created_by_name: string | null;
          voided_by: string | null; voided_by_name: string | null;
          updated_by: string | null; updated_by_name: string | null;
        }>(
          `SELECT si.id, si.invoice_no, si.invoice_date::text, si.customer_id AS party_id,
                  c.name AS party_name, c.code AS party_code, c.phone AS party_phone,
                  COALESCE(si.sales_rep_id, c.sales_rep_id) AS sales_rep_id, sr.full_name AS sales_rep_name,
                  si.currency_code, si.total_amount::text, si.document_status, si.notes,
                  si.void_reason, si.created_at, si.confirmed_at, si.voided_at, si.updated_at,
                  si.created_by_user_id AS created_by, COALESCE(uc.full_name, uc.username) AS created_by_name,
                  si.voided_by_user_id AS voided_by, COALESCE(uv.full_name, uv.username) AS voided_by_name,
                  si.updated_by_user_id AS updated_by, COALESCE(uu.full_name, uu.username) AS updated_by_name
           FROM sales_invoices si
           JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
           LEFT JOIN sales_reps sr ON sr.id = COALESCE(si.sales_rep_id, c.sales_rep_id) AND sr.company_id = si.company_id
           LEFT JOIN users uc ON uc.id = si.created_by_user_id
           LEFT JOIN users uv ON uv.id = si.voided_by_user_id
           LEFT JOIN users uu ON uu.id = si.updated_by_user_id
           WHERE si.company_id = $1 ${partyIdFilter ? 'AND si.customer_id = $2::uuid' : ''}`,
          partyIdFilter ? [companyId, partyIdFilter] : [companyId],
        )
      : client.query<{
          id: string; invoice_no: string; invoice_date: string; party_id: string; party_name: string;
          party_code: string | null; party_phone: string | null; sales_rep_id: null; sales_rep_name: null;
          currency_code: string; total_amount: string; document_status: string; notes: string | null;
          void_reason: string | null; created_at: Date; confirmed_at: Date | null; voided_at: Date | null; updated_at: Date;
          created_by: string | null; created_by_name: string | null;
          voided_by: string | null; voided_by_name: string | null;
          updated_by: string | null; updated_by_name: string | null;
        }>(
          `SELECT pi.id, pi.invoice_no, pi.invoice_date::text, pi.supplier_id AS party_id,
                  s.name AS party_name, s.code AS party_code, s.phone AS party_phone,
                  NULL::uuid AS sales_rep_id, NULL::text AS sales_rep_name,
                  pi.currency_code, pi.total_amount::text, pi.document_status, pi.notes,
                  pi.void_reason, pi.created_at, pi.confirmed_at, pi.voided_at, pi.updated_at,
                  pi.created_by_user_id AS created_by, COALESCE(uc.full_name, uc.username) AS created_by_name,
                  pi.voided_by_user_id AS voided_by, COALESCE(uv.full_name, uv.username) AS voided_by_name,
                  pi.updated_by_user_id AS updated_by, COALESCE(uu.full_name, uu.username) AS updated_by_name
           FROM purchase_invoices pi
           JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
           LEFT JOIN users uc ON uc.id = pi.created_by_user_id
           LEFT JOIN users uv ON uv.id = pi.voided_by_user_id
           LEFT JOIN users uu ON uu.id = pi.updated_by_user_id
           WHERE pi.company_id = $1 ${partyIdFilter ? 'AND pi.supplier_id = $2::uuid' : ''}`,
          partyIdFilter ? [companyId, partyIdFilter] : [companyId],
        );

  const qVouchers = () =>
    client.query<{
      id: string; voucher_no: string; voucher_type: string; voucher_date: string;
      party_id: string; party_name: string; party_code: string | null; party_phone: string | null;
      sales_rep_id: string | null; sales_rep_name: string | null;
      amount: string; currency_code: string; payment_method: string; status: string;
      description: string | null; notes: string | null; reference_document_type: string | null; reference_document_no: string | null;
      created_at: Date; confirmed_at: Date | null; cancelled_at: Date | null; updated_at: Date;
      created_by: string | null; created_by_name: string | null;
    }>(
      `SELECT v.id, v.voucher_no, v.voucher_type, v.voucher_date::text,
              v.party_id, COALESCE(p.name, v.party_name) AS party_name,
              p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              v.amount::text, v.currency_code, v.payment_method, v.status,
              v.description, v.notes, v.reference_document_type, v.reference_document_no,
              v.created_at, v.confirmed_at, v.cancelled_at, v.updated_at,
              v.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name
       FROM vouchers v
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = v.party_id AND p.company_id = v.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = v.company_id' : ''}
       LEFT JOIN users u ON u.id = v.created_by_user_id
       WHERE v.company_id = $1 AND v.party_type = $2 AND v.party_id IS NOT NULL
       ${partyIdFilter ? 'AND v.party_id = $3::uuid' : ''}`,
      partyIdFilter ? [companyId, partyType, partyIdFilter] : [companyId, partyType],
    );

  const qReturns = () =>
    client.query<{
      id: string; return_no: string; return_type: string; return_date: string;
      party_id: string; party_name: string; party_code: string | null; party_phone: string | null;
      sales_rep_id: string | null; sales_rep_name: string | null;
      settlement_type: string; reason: string | null; cancellation_reason: string | null;
      currency_code: string; total_amount: string; status: string;
      original_invoice_no: string | null; notes: string | null;
      created_at: Date; posted_at: Date | null; cancelled_at: Date | null; updated_at: Date;
      created_by: string | null; created_by_name: string | null;
    }>(
      `SELECT ri.id, ri.return_no, ri.return_type, ri.return_date::text,
              ${isCust ? 'ri.customer_id' : 'ri.supplier_id'} AS party_id,
              p.name AS party_name, p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              ri.settlement_type, ri.reason, ri.cancellation_reason,
              ri.currency_code, ri.total_amount::text, ri.status,
              ri.original_invoice_no, ri.notes,
              ri.created_at, ri.posted_at, ri.cancelled_at, ri.updated_at,
              ri.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name
       FROM return_invoices ri
       JOIN ${isCust ? 'customers' : 'suppliers'} p
         ON p.id = ${isCust ? 'ri.customer_id' : 'ri.supplier_id'} AND p.company_id = ri.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ri.company_id' : ''}
       LEFT JOIN users u ON u.id = ri.created_by_user_id
       WHERE ri.company_id = $1 AND ri.return_type = $2
       ${partyIdFilter ? `AND ${isCust ? 'ri.customer_id' : 'ri.supplier_id'} = $3::uuid` : ''}`,
      partyIdFilter
        ? [companyId, isCust ? 'SALES_RETURN' : 'PURCHASE_RETURN', partyIdFilter]
        : [companyId, isCust ? 'SALES_RETURN' : 'PURCHASE_RETURN'],
    );

  const qOpening = () =>
    client.query<{
      id: string; party_id: string; party_name: string; party_code: string | null; party_phone: string | null;
      sales_rep_id: string | null; sales_rep_name: string | null;
      currency_code: string; amount: string; side: string; as_of_date: string; status: string; notes: string | null;
      created_at: Date; created_by: string | null; created_by_name: string | null;
      voided_at: Date | null; voided_by: string | null; voided_by_name: string | null; void_reason: string | null;
    }>(
      `SELECT ob.id, ob.subject_id AS party_id, COALESCE(p.name, '—') AS party_name, p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              ob.currency_code, ob.amount::text, ob.side, ob.as_of_date::text, ob.status, ob.notes,
              ob.created_at, ob.created_by_user_id AS created_by, COALESCE(uc.full_name, uc.username) AS created_by_name,
              ob.voided_at, ob.voided_by_user_id AS voided_by, COALESCE(uv.full_name, uv.username) AS voided_by_name, ob.void_reason
       FROM opening_balances ob
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = ob.subject_id AND p.company_id = ob.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = ob.company_id' : ''}
       LEFT JOIN users uc ON uc.id = ob.created_by_user_id
       LEFT JOIN users uv ON uv.id = ob.voided_by_user_id
       WHERE ob.company_id = $1 AND ob.kind = $2
       ${partyIdFilter ? 'AND ob.subject_id = $3::uuid' : ''}`,
      partyIdFilter ? [companyId, partyType, partyIdFilter] : [companyId, partyType],
    );

  const qChecksHist = () =>
    client.query<{
      hist_id: string; check_id: string; check_no: string; bank_name: string;
      party_id: string; party_name: string; party_code: string | null; party_phone: string | null;
      sales_rep_id: string | null; sales_rep_name: string | null;
      amount: string; currency_code: string; check_kind: string; due_date: string;
      from_status: string | null; to_status: string; note: string | null;
      changed_at: Date; changed_by: string | null; changed_by_name: string | null;
    }>(
      `SELECT h.id AS hist_id, c.id AS check_id, c.check_no, c.bank_name,
              c.party_id, COALESCE(p.name, c.party_name, '—') AS party_name,
              p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              c.amount::text, c.currency_code, c.check_kind, c.due_date::text,
              h.from_status, h.to_status, h.note, h.changed_at,
              h.changed_by_user_id AS changed_by, COALESCE(u.full_name, u.username) AS changed_by_name
       FROM check_status_history h
       JOIN checks c ON c.id = h.check_id
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = c.party_id AND p.company_id = c.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = c.company_id' : ''}
       LEFT JOIN users u ON u.id = h.changed_by_user_id
       WHERE c.company_id = $1 AND c.party_type = $2 AND c.party_id IS NOT NULL
         AND NOT (
           h.from_status = 'RETURNED' AND h.to_status = 'RETURNED'
           AND EXISTS (SELECT 1 FROM check_replacements cr WHERE cr.returned_check_id = c.id AND cr.company_id = c.company_id)
         )
       ${partyIdFilter ? 'AND c.party_id = $3::uuid' : ''}`,
      partyIdFilter ? [companyId, partyType, partyIdFilter] : [companyId, partyType],
    );

  const qCheckReplacements = () =>
    client.query<{
      rep_id: string; check_id: string; check_no: string; bank_name: string;
      party_id: string; party_name: string; party_code: string | null; party_phone: string | null;
      sales_rep_id: string | null; sales_rep_name: string | null;
      amount: string; currency_code: string; kind: string; reference_type: string | null;
      note: string | null; created_at: Date; created_by: string | null; created_by_name: string | null;
    }>(
      `SELECT cr.id AS rep_id, c.id AS check_id, c.check_no, c.bank_name,
              c.party_id, COALESCE(p.name, c.party_name, '—') AS party_name,
              p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              c.amount::text, c.currency_code, cr.kind, cr.reference_type, cr.note, cr.created_at,
              cr.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name
       FROM check_replacements cr
       JOIN checks c ON c.id = cr.returned_check_id AND c.company_id = cr.company_id
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = c.party_id AND p.company_id = c.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = c.company_id' : ''}
       LEFT JOIN users u ON u.id = cr.created_by_user_id
       WHERE cr.company_id = $1 AND c.party_type = $2 AND c.party_id IS NOT NULL
       ${partyIdFilter ? 'AND c.party_id = $3::uuid' : ''}`,
      partyIdFilter ? [companyId, partyType, partyIdFilter] : [companyId, partyType],
    );

  const qCheckEndorsed = () =>
    client.query<{
      check_id: string; check_no: string; bank_name: string;
      supplier_id: string; supplier_name: string; supplier_code: string | null; supplier_phone: string | null;
      amount: string; currency_code: string; voucher_no: string;
      changed_at: Date; user_id: string | null; user_name: string | null; status: string;
    }>(
      `SELECT c.id AS check_id, c.check_no, c.bank_name,
              v.party_id AS supplier_id, COALESCE(s.name, v.party_name, '—') AS supplier_name,
              s.code AS supplier_code, s.phone AS supplier_phone,
              c.amount::text, c.currency_code, v.voucher_no,
              COALESCE(v.confirmed_at, c.updated_at) AS changed_at,
              v.created_by_user_id AS user_id, COALESCE(u.full_name, u.username) AS user_name, c.status
       FROM checks c
       JOIN voucher_lines vl ON vl.id = c.used_in_voucher_line_id AND vl.company_id = c.company_id
       JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
       LEFT JOIN suppliers s ON s.id = v.party_id AND s.company_id = v.company_id
       LEFT JOIN users u ON u.id = v.created_by_user_id
       WHERE c.company_id = $1 AND v.party_type = 'SUPPLIER' AND v.party_id IS NOT NULL
         AND COALESCE(c.party_type, '') <> 'SUPPLIER'
       ${partyIdFilter ? 'AND v.party_id = $2::uuid' : ''}`,
      partyIdFilter ? [companyId, partyIdFilter] : [companyId],
    );

  const qPartyMeta = () =>
    client.query<{
      row_kind: 'NOTE' | 'PROFILE';
      row_id: string;
      party_id: string;
      party_name: string;
      party_code: string | null;
      party_phone: string | null;
      sales_rep_id: string | null;
      sales_rep_name: string | null;
      text_val: string | null;
      credit_limit: string | null;
      credit_currency: string | null;
      expected_date: string | null;
      promised_amount: string | null;
      promised_currency: string | null;
      at: Date;
      user_id: string | null;
      user_name: string | null;
    }>(
      `SELECT 'NOTE'::text AS row_kind, pcn.id::text AS row_id, pcn.party_id,
              COALESCE(p.name, '—') AS party_name, p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              pcn.note AS text_val, NULL::text AS credit_limit, NULL::text AS credit_currency,
              NULL::text AS expected_date, NULL::text AS promised_amount, NULL::text AS promised_currency,
              pcn.created_at AS at, pcn.created_by_user_id AS user_id, COALESCE(u.full_name, u.username) AS user_name
       FROM party_collection_notes pcn
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = pcn.party_id AND p.company_id = pcn.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = pcn.company_id' : ''}
       LEFT JOIN users u ON u.id = pcn.created_by_user_id
       WHERE pcn.company_id = $1 AND pcn.party_type = $2
       ${partyIdFilter ? 'AND pcn.party_id = $3::uuid' : ''}
       UNION ALL
       SELECT 'PROFILE'::text AS row_kind, pcp.party_id::text AS row_id, pcp.party_id,
              COALESCE(p.name, '—') AS party_name, p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              NULL::text AS text_val, pcp.credit_limit::text, pcp.credit_limit_currency AS credit_currency,
              pcp.expected_collection_date::text AS expected_date, pcp.promised_amount::text, pcp.promised_currency,
              pcp.updated_at AS at, pcp.updated_by_user_id AS user_id, COALESCE(u.full_name, u.username) AS user_name
       FROM party_collection_profiles pcp
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = pcp.party_id AND p.company_id = pcp.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = pcp.company_id' : ''}
       LEFT JOIN users u ON u.id = pcp.updated_by_user_id
       WHERE pcp.company_id = $1 AND pcp.party_type = $2
       ${partyIdFilter ? 'AND pcp.party_id = $3::uuid' : ''}`,
      partyIdFilter ? [companyId, partyType, partyIdFilter] : [companyId, partyType],
    );

  const qLegacyActivity = () =>
    client.query<{
      id: string;
      party_id: string | null;
      party_name: string;
      party_code: string | null;
      party_phone: string | null;
      sales_rep_id: string | null;
      sales_rep_name: string | null;
      activity_type: string;
      reference_type: string | null;
      reference_id: string | null;
      reference_no: string | null;
      amount: string | null;
      currency_code: string | null;
      description: string;
      created_at: Date;
      created_by: string | null;
      created_by_name: string | null;
    }>(
      `SELECT l.id, l.party_id, COALESCE(p.name, l.party_name, '—') AS party_name,
              p.code AS party_code, p.phone AS party_phone,
              ${isCust ? 'p.sales_rep_id' : 'NULL::uuid'} AS sales_rep_id,
              ${isCust ? 'sr.full_name' : 'NULL::text'} AS sales_rep_name,
              l.activity_type, l.reference_type, l.reference_id, l.reference_no,
              l.amount::text, l.currency_code, l.description, l.created_at,
              l.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name
       FROM party_activity_logs l
       LEFT JOIN ${isCust ? 'customers' : 'suppliers'} p ON p.id = l.party_id AND p.company_id = l.company_id
       ${isCust ? 'LEFT JOIN sales_reps sr ON sr.id = p.sales_rep_id AND sr.company_id = l.company_id' : ''}
       LEFT JOIN users u ON u.id = l.created_by_user_id
       WHERE l.company_id = $1 AND l.party_type = $2
       ${partyIdFilter ? 'AND l.party_id = $3::uuid' : ''}
       ORDER BY l.created_at DESC`,
      partyIdFilter ? [companyId, partyType, partyIdFilter] : [companyId, partyType],
    );

  const qDiscounts = () =>
    client.query<{
      src_kind: 'DISCOUNT' | 'LEGACY_BATCH';
      id: string;
      doc_no: string;
      party_id: string;
      party_name: string;
      party_code: string | null;
      party_phone: string | null;
      sales_rep_id: string | null;
      sales_rep_name: string | null;
      amount: string;
      currency_code: string;
      status: string;
      description: string | null;
      notes: string | null;
      cancel_reason: string | null;
      created_at: Date;
      cancelled_at: Date | null;
      created_by: string | null;
      created_by_name: string | null;
    }>(
      `SELECT 'DISCOUNT'::text AS src_kind, cd.id, cd.discount_no AS doc_no,
              cd.customer_id AS party_id, c.name AS party_name, c.code AS party_code, c.phone AS party_phone,
              c.sales_rep_id, sr.full_name AS sales_rep_name,
              cd.amount::text, cd.currency_code, cd.status, cd.description, cd.notes, cd.cancellation_reason AS cancel_reason,
              cd.created_at, cd.cancelled_at, cd.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name
       FROM customer_discounts cd
       JOIN customers c ON c.id = cd.customer_id AND c.company_id = cd.company_id
       LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = cd.company_id
       LEFT JOIN users u ON u.id = cd.created_by_user_id
       WHERE cd.company_id = $1 ${partyIdFilter ? 'AND cd.customer_id = $2::uuid' : ''}
       UNION ALL
       SELECT 'LEGACY_BATCH'::text AS src_kind, b.id, b.file_name AS doc_no,
              b.customer_id AS party_id, c.name AS party_name, c.code AS party_code, c.phone AS party_phone,
              c.sales_rep_id, sr.full_name AS sales_rep_name,
              GREATEST(b.total_debit, b.total_credit, b.opening_balance_debit, b.opening_balance_credit)::text AS amount,
              COALESCE(NULLIF(b.currency_code, ''), 'USD') AS currency_code,
              'CONFIRMED'::text AS status,
              ('استيراد كشف حساب قديم: ' || b.file_name || ' (' || b.row_count || ' صف)')::text AS description,
              NULL::text AS notes, NULL::text AS cancel_reason,
              b.created_at, NULL::timestamptz AS cancelled_at,
              b.imported_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name
       FROM customer_legacy_statement_batches b
       JOIN customers c ON c.id = b.customer_id AND c.company_id = b.company_id
       LEFT JOIN sales_reps sr ON sr.id = c.sales_rep_id AND sr.company_id = b.company_id
       LEFT JOIN users u ON u.id = b.imported_by_user_id
       WHERE b.company_id = $1 ${partyIdFilter ? 'AND b.customer_id = $2::uuid' : ''}`,
      partyIdFilter ? [companyId, partyIdFilter] : [companyId],
    );

  const qExt = () =>
    client.query<{
      src_kind: 'EXT_JOB' | 'EXT_INV' | 'EXT_REV';
      id: string;
      parent_id: string | null;
      doc_no: string;
      party_id: string;
      party_name: string;
      party_code: string | null;
      party_phone: string | null;
      amount: string | null;
      currency_code: string | null;
      status: string;
      description: string | null;
      reason: string | null;
      revision_no: number | null;
      total_before: string | null;
      total_after: string | null;
      before_state: Record<string, unknown> | null;
      after_state: Record<string, unknown> | null;
      created_at: Date;
      fee_posted_at: Date | null;
      voided_at: Date | null;
      updated_at: Date;
      created_by: string | null;
      created_by_name: string | null;
      voided_by: string | null;
      voided_by_name: string | null;
    }>(
      adminOnly
        ? `SELECT 'EXT_JOB'::text AS src_kind, ej.id, NULL::uuid AS parent_id, ej.job_no AS doc_no,
                  ej.supplier_id AS party_id, s.name AS party_name, s.code AS party_code, s.phone AS party_phone,
                  ej.fee_amount::text AS amount, ej.fee_currency_code AS currency_code,
                  ej.document_status AS status, ej.notes AS description, NULL::text AS reason,
                  NULL::int AS revision_no, NULL::text AS total_before, NULL::text AS total_after,
                  NULL::jsonb AS before_state, NULL::jsonb AS after_state,
                  ej.created_at, ej.fee_posted_at, NULL::timestamptz AS voided_at, ej.updated_at,
                  ej.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name,
                  NULL::uuid AS voided_by, NULL::text AS voided_by_name
           FROM external_jobs ej
           JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id
           LEFT JOIN users u ON u.id = ej.created_by_user_id
           WHERE ej.company_id = $1 ${partyIdFilter ? 'AND ej.supplier_id = $2::uuid' : ''}`
        : `SELECT 'EXT_JOB'::text AS src_kind, ej.id, NULL::uuid AS parent_id, ej.job_no AS doc_no,
                  ej.supplier_id AS party_id, s.name AS party_name, s.code AS party_code, s.phone AS party_phone,
                  ej.fee_amount::text AS amount, ej.fee_currency_code AS currency_code,
                  ej.document_status AS status, ej.notes AS description, NULL::text AS reason,
                  NULL::int AS revision_no, NULL::text AS total_before, NULL::text AS total_after,
                  NULL::jsonb AS before_state, NULL::jsonb AS after_state,
                  ej.created_at, ej.fee_posted_at, NULL::timestamptz AS voided_at, ej.updated_at,
                  ej.created_by_user_id AS created_by, COALESCE(u.full_name, u.username) AS created_by_name,
                  NULL::uuid AS voided_by, NULL::text AS voided_by_name
           FROM external_jobs ej
           JOIN suppliers s ON s.id = ej.supplier_id AND s.company_id = ej.company_id
           LEFT JOIN users u ON u.id = ej.created_by_user_id
           WHERE ej.company_id = $1 ${partyIdFilter ? 'AND ej.supplier_id = $2::uuid' : ''}
           UNION ALL
           SELECT 'EXT_INV'::text AS src_kind, esi.id, NULL::uuid AS parent_id, esi.invoice_no AS doc_no,
                  esi.supplier_id AS party_id, s.name AS party_name, s.code AS party_code, s.phone AS party_phone,
                  esi.total::text AS amount, esi.currency_code,
                  esi.status, COALESCE(esi.notes, 'فاتورة خدمات مصنعية — فاتورة مورد ' || esi.supplier_invoice_no) AS description,
                  NULL::text AS reason, NULL::int AS revision_no, NULL::text AS total_before, NULL::text AS total_after,
                  NULL::jsonb AS before_state, NULL::jsonb AS after_state,
                  esi.created_at, NULL::timestamptz AS fee_posted_at, esi.voided_at, esi.created_at AS updated_at,
                  esi.created_by, COALESCE(uc.full_name, uc.username) AS created_by_name,
                  esi.voided_by, COALESCE(uv.full_name, uv.username) AS voided_by_name
           FROM external_service_invoices esi
           JOIN suppliers s ON s.id = esi.supplier_id AND s.company_id = esi.company_id
           LEFT JOIN users uc ON uc.id = esi.created_by
           LEFT JOIN users uv ON uv.id = esi.voided_by
           WHERE esi.company_id = $1 ${partyIdFilter ? 'AND esi.supplier_id = $2::uuid' : ''}
           UNION ALL
           SELECT 'EXT_REV'::text AS src_kind, r.id, r.invoice_id AS parent_id, esi.invoice_no AS doc_no,
                  esi.supplier_id AS party_id, s.name AS party_name, s.code AS party_code, s.phone AS party_phone,
                  ABS(r.total_after - r.total_before)::text AS amount, r.currency_code,
                  'CONFIRMED'::text AS status,
                  ('تسوية فاتورة خدمات مصنعية ' || esi.invoice_no || ' (تعديل ' || r.revision_no || ')')::text AS description,
                  r.reason, r.revision_no, r.total_before::text, r.total_after::text,
                  r.before_state, r.after_state,
                  r.created_at, NULL::timestamptz AS fee_posted_at, NULL::timestamptz AS voided_at, r.created_at AS updated_at,
                  r.created_by, COALESCE(u.full_name, u.username) AS created_by_name,
                  NULL::uuid AS voided_by, NULL::text AS voided_by_name
           FROM external_service_invoice_revisions r
           JOIN external_service_invoices esi ON esi.id = r.invoice_id AND esi.company_id = r.company_id
           JOIN suppliers s ON s.id = esi.supplier_id AND s.company_id = r.company_id
           LEFT JOIN users u ON u.id = r.created_by
           WHERE r.company_id = $1 ${partyIdFilter ? 'AND esi.supplier_id = $2::uuid' : ''}`,
      partyIdFilter ? [companyId, partyIdFilter] : [companyId],
    );

  let partiesDbRes: { rows: Awaited<ReturnType<typeof qPartiesDb>>['rows'] } = { rows: [] };
  let salesRepsDbRes: { rows: Awaited<ReturnType<typeof qSalesRepsDb>>['rows'] } = { rows: [] };
  let auditLogsRes: Awaited<ReturnType<typeof qAuditLogs>>;
  let partyCreatedRes: Awaited<ReturnType<typeof qPartyCreated>>;
  let invoicesRes: { rows: Awaited<ReturnType<typeof qInvoices>>['rows'] } = { rows: [] };
  let vouchersRes: { rows: Awaited<ReturnType<typeof qVouchers>>['rows'] } = { rows: [] };
  let returnsRes: { rows: Awaited<ReturnType<typeof qReturns>>['rows'] } = { rows: [] };
  let openingRes: { rows: Awaited<ReturnType<typeof qOpening>>['rows'] } = { rows: [] };
  let checksHistRes: { rows: Awaited<ReturnType<typeof qChecksHist>>['rows'] } = { rows: [] };
  let checkReplacementsRes: { rows: Awaited<ReturnType<typeof qCheckReplacements>>['rows'] } = { rows: [] };
  let checkEndorsedRes: { rows: Awaited<ReturnType<typeof qCheckEndorsed>>['rows'] } = { rows: [] };
  let partyMetaRes: Awaited<ReturnType<typeof qPartyMeta>>;
  let legacyActivityRes: Awaited<ReturnType<typeof qLegacyActivity>>;
  let discountsOrExtRes:
    | { rows: Awaited<ReturnType<typeof qDiscounts>>['rows'] }
    | { rows: Awaited<ReturnType<typeof qExt>>['rows'] } = { rows: [] };

  try {
    if (withCatalogs) {
      partiesDbRes = await qPartiesDb(client);
      if (isCust) salesRepsDbRes = await qSalesRepsDb(client);
    }
    auditLogsRes = await qAuditLogs();
    partyCreatedRes = await qPartyCreated();
    if (!adminOnly) {
      invoicesRes = await qInvoices();
      vouchersRes = await qVouchers();
      returnsRes = await qReturns();
      openingRes = await qOpening();
      checksHistRes = await qChecksHist();
      checkReplacementsRes = await qCheckReplacements();
      if (!isCust) checkEndorsedRes = await qCheckEndorsed();
    }
    partyMetaRes = await qPartyMeta();
    legacyActivityRes = await qLegacyActivity();
    if (isCust) {
      if (!adminOnly) discountsOrExtRes = await qDiscounts();
    } else {
      discountsOrExtRes = await qExt();
    }
  } finally {
    client.release();
  }

  const byKey = new Map<string, InternalCandidate>();
  const putCandidate = (cand: InternalCandidate) => {
    const existing = byKey.get(cand.eventKey);
    if (!existing) {
      byKey.set(cand.eventKey, cand);
      return;
    }
    if (cand.priority < existing.priority) {
      byKey.set(cand.eventKey, {
        ...existing,
        ...cand,
        amount: cand.amount ?? existing.amount,
        currencyCode: cand.currencyCode ?? existing.currencyCode,
        salesRepId: cand.salesRepId ?? existing.salesRepId,
        salesRepName: cand.salesRepName ?? existing.salesRepName,
        partyCode: cand.partyCode ?? existing.partyCode,
        partyPhone: cand.partyPhone ?? existing.partyPhone,
        actorName: cand.actorName ?? existing.actorName,
        before: cand.before ?? existing.before,
        after: cand.after ?? existing.after,
        reason: cand.reason ?? existing.reason,
        financialDelta: cand.financialDelta ?? existing.financialDelta,
      });
    }
  };

  // 1) Process Priority 3: party_activity_logs
  for (const r of legacyActivityRes.rows) {
    let eventKey = `PL:${r.id}`;
    if (r.activity_type === 'CREATED' && r.party_id) eventKey = `PTY_CR:${r.party_id}`;
    else if (r.activity_type === 'PAYMENT' && r.reference_type === 'VOUCHER' && r.reference_id) eventKey = `VC_CF:${r.reference_id}`;
    else if (r.activity_type === 'CUSTOMER_DISCOUNT' && r.reference_id) eventKey = `DISC_CR:${r.reference_id}`;
    else if (r.activity_type === 'CUSTOMER_DISCOUNT_CANCELLED' && r.reference_id) eventKey = `DISC_CA:${r.reference_id}`;
    else if (r.activity_type === 'RETURN' && r.reference_id) eventKey = `RT_CF:${r.reference_id}`;
    else if (r.activity_type === 'RETURN_INVOICE_REVERSAL' && r.reference_id) eventKey = `RT_CA:${r.reference_id}`;

    const activityType = normalizeActivityType(r.activity_type, r.reference_type);
    const status = activityType.includes('CANCELLED') || activityType.includes('VOIDED')
      ? 'CANCELLED'
      : activityType === 'PARTY_DEACTIVATED'
        ? 'INACTIVE'
        : 'CONFIRMED';

    putCandidate({
      priority: 3,
      id: r.id,
      eventKey,
      eventAt: isoString(r.created_at),
      partyType,
      partyId: r.party_id,
      partyName: r.party_name,
      partyCode: r.party_code,
      partyPhone: r.party_phone,
      partyDeleted: false,
      salesRepId: r.sales_rep_id,
      salesRepName: r.sales_rep_name,
      activityType,
      activityLabelAr: labelForActivity(activityType),
      categoryGroup: resolveCategoryGroup(activityType),
      categoryLabelAr: resolveCategoryGroup(activityType) === 'FINANCIAL' ? 'مالية' : 'إدارية',
      referenceType: r.reference_type,
      referenceId: r.reference_id,
      referenceNo: r.reference_no,
      targetPath: resolvePartyAuditTargetPath(partyType, r.party_id, r.reference_type, r.reference_id, r.reference_no, activityType),
      status,
      statusLabelAr: labelForStatus(status),
      amount: round2(r.amount),
      currencyCode: r.currency_code ? String(r.currency_code).trim().toUpperCase() : null,
      financialDelta: null,
      actorUserId: r.created_by,
      actorName: r.created_by_name,
      approverUserId: null,
      approverName: null,
      reason: null,
      description: r.description,
      before: null,
      after: null,
      financialRedacted: false,
      source: 'party_activity_logs',
    });
  }

  // 2) Priority 2: Party creation baseline
  for (const p of partyCreatedRes.rows) {
    putCandidate({
      priority: 2,
      id: `pty-${p.id}`,
      eventKey: `PTY_CR:${p.id}`,
      eventAt: isoString(p.created_at),
      partyType,
      partyId: p.id,
      partyName: p.name,
      partyCode: p.code,
      partyPhone: p.phone,
      partyDeleted: false,
      salesRepId: p.sales_rep_id,
      salesRepName: p.sales_rep_name,
      activityType: 'PARTY_CREATED',
      activityLabelAr: labelForActivity('PARTY_CREATED'),
      categoryGroup: 'ADMIN',
      categoryLabelAr: 'إدارية',
      referenceType: isCust ? 'CUSTOMER' : 'SUPPLIER',
      referenceId: p.id,
      referenceNo: p.code,
      targetPath: isCust ? '/customers' : '/suppliers',
      status: p.is_active ? 'ACTIVE' : 'INACTIVE',
      statusLabelAr: labelForStatus(p.is_active ? 'ACTIVE' : 'INACTIVE'),
      amount: null,
      currencyCode: null,
      financialDelta: null,
      actorUserId: null,
      actorName: null,
      approverUserId: null,
      approverName: null,
      reason: null,
      description: isCust ? `إنشاء حساب عميل: ${p.name}` : `إنشاء حساب مورد: ${p.name}`,
      before: null,
      after: { name: p.name, code: p.code, phone: p.phone },
      financialRedacted: false,
      source: isCust ? 'customers' : 'suppliers',
    });
  }

  // Priority 2: Invoices
  const invRefType = isCust ? 'SALE_INVOICE' : 'PURCHASE_INVOICE';
  const invWord = isCust ? 'بيع' : 'شراء';
  for (const inv of invoicesRes.rows) {
    const amt = round2(inv.total_amount);
    const createdMs = new Date(inv.created_at).getTime();
    const confirmedMs = inv.confirmed_at ? new Date(inv.confirmed_at).getTime() : null;
    if (!confirmedMs || Math.abs(confirmedMs - createdMs) >= 5000) {
      putCandidate({
        priority: 2,
        id: `inv-cr-${inv.id}`,
        eventKey: `${isCust ? 'SI' : 'PI'}_CR:${inv.id}`,
        eventAt: isoString(inv.created_at),
        partyType,
        partyId: inv.party_id,
        partyName: inv.party_name,
        partyCode: inv.party_code,
        partyPhone: inv.party_phone,
        partyDeleted: false,
        salesRepId: inv.sales_rep_id,
        salesRepName: inv.sales_rep_name,
        activityType: 'INVOICE_CREATED',
        activityLabelAr: labelForActivity('INVOICE_CREATED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: invRefType,
        referenceId: inv.id,
        referenceNo: inv.invoice_no,
        targetPath: resolvePartyAuditTargetPath(partyType, inv.party_id, invRefType, inv.id, inv.invoice_no, 'INVOICE_CREATED'),
        status: inv.document_status === 'DRAFT' ? 'DRAFT' : confirmedMs ? 'CONFIRMED' : 'VOIDED',
        statusLabelAr: labelForStatus(inv.document_status === 'DRAFT' ? 'DRAFT' : confirmedMs ? 'CONFIRMED' : 'VOIDED'),
        amount: amt,
        currencyCode: inv.currency_code,
        financialDelta: null,
        actorUserId: inv.created_by,
        actorName: inv.created_by_name,
        approverUserId: null,
        approverName: null,
        reason: null,
        description: `إنشاء مسودة فاتورة ${invWord} رقم ${inv.invoice_no}`,
        before: null,
        after: { invoiceNo: inv.invoice_no, totalAmount: amt, currencyCode: inv.currency_code },
        financialRedacted: false,
        source: isCust ? 'sales_invoices' : 'purchase_invoices',
      });
    }
    if (inv.confirmed_at) {
      putCandidate({
        priority: 2,
        id: `inv-cf-${inv.id}`,
        eventKey: `${isCust ? 'SI' : 'PI'}_CF:${inv.id}`,
        eventAt: isoString(inv.confirmed_at),
        partyType,
        partyId: inv.party_id,
        partyName: inv.party_name,
        partyCode: inv.party_code,
        partyPhone: inv.party_phone,
        partyDeleted: false,
        salesRepId: inv.sales_rep_id,
        salesRepName: inv.sales_rep_name,
        activityType: 'INVOICE_CONFIRMED',
        activityLabelAr: labelForActivity('INVOICE_CONFIRMED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: invRefType,
        referenceId: inv.id,
        referenceNo: inv.invoice_no,
        targetPath: resolvePartyAuditTargetPath(partyType, inv.party_id, invRefType, inv.id, inv.invoice_no, 'INVOICE_CONFIRMED'),
        status: 'CONFIRMED',
        statusLabelAr: labelForStatus('CONFIRMED'),
        amount: amt,
        currencyCode: inv.currency_code,
        financialDelta: isCust ? amt : (amt !== null ? -amt : null),
        actorUserId: inv.updated_by ?? inv.created_by,
        actorName: inv.updated_by_name ?? inv.created_by_name,
        approverUserId: inv.updated_by ?? inv.created_by,
        approverName: inv.updated_by_name ?? inv.created_by_name,
        reason: null,
        description: `اعتماد فاتورة ${invWord} رقم ${inv.invoice_no} بقيمة ${amt ?? 0} ${inv.currency_code}`,
        before: null,
        after: { invoiceNo: inv.invoice_no, documentStatus: 'CONFIRMED', totalAmount: amt, currencyCode: inv.currency_code },
        financialRedacted: false,
        source: isCust ? 'sales_invoices' : 'purchase_invoices',
      });
    }
    if (inv.document_status === 'VOIDED') {
      putCandidate({
        priority: 2,
        id: `inv-vd-${inv.id}`,
        eventKey: `${isCust ? 'SI' : 'PI'}_VD:${inv.id}`,
        eventAt: isoString(inv.voided_at ?? inv.updated_at),
        partyType,
        partyId: inv.party_id,
        partyName: inv.party_name,
        partyCode: inv.party_code,
        partyPhone: inv.party_phone,
        partyDeleted: false,
        salesRepId: inv.sales_rep_id,
        salesRepName: inv.sales_rep_name,
        activityType: 'INVOICE_VOIDED',
        activityLabelAr: labelForActivity('INVOICE_VOIDED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: invRefType,
        referenceId: inv.id,
        referenceNo: inv.invoice_no,
        targetPath: resolvePartyAuditTargetPath(partyType, inv.party_id, invRefType, inv.id, inv.invoice_no, 'INVOICE_VOIDED'),
        status: 'VOIDED',
        statusLabelAr: labelForStatus('VOIDED'),
        amount: amt,
        currencyCode: inv.currency_code,
        financialDelta: confirmedMs ? (isCust ? (amt !== null ? -amt : null) : amt) : 0,
        actorUserId: inv.voided_by ?? inv.updated_by ?? inv.created_by,
        actorName: inv.voided_by_name ?? inv.updated_by_name ?? inv.created_by_name,
        approverUserId: null,
        approverName: null,
        reason: inv.void_reason ?? null,
        description: `إلغاء فاتورة ${invWord} رقم ${inv.invoice_no}${inv.void_reason ? ` — ${inv.void_reason}` : ''}`,
        before: { documentStatus: confirmedMs ? 'CONFIRMED' : 'DRAFT', totalAmount: amt, currencyCode: inv.currency_code },
        after: { documentStatus: 'VOIDED' },
        financialRedacted: false,
        source: isCust ? 'sales_invoices' : 'purchase_invoices',
      });
    }
  }

  // Priority 2: Vouchers
  for (const v of vouchersRes.rows) {
    const amt = round2(v.amount);
    const vWord = v.voucher_type === 'RECEIPT' ? 'قبض' : 'صرف';
    const createdMs = new Date(v.created_at).getTime();
    const confirmedMs = v.confirmed_at ? new Date(v.confirmed_at).getTime() : null;
    if (!confirmedMs || Math.abs(confirmedMs - createdMs) >= 5000) {
      putCandidate({
        priority: 2,
        id: `vc-cr-${v.id}`,
        eventKey: `VC_CR:${v.id}`,
        eventAt: isoString(v.created_at),
        partyType,
        partyId: v.party_id,
        partyName: v.party_name,
        partyCode: v.party_code,
        partyPhone: v.party_phone,
        partyDeleted: false,
        salesRepId: v.sales_rep_id,
        salesRepName: v.sales_rep_name,
        activityType: 'VOUCHER_CREATED',
        activityLabelAr: labelForActivity('VOUCHER_CREATED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'VOUCHER',
        referenceId: v.id,
        referenceNo: v.voucher_no,
        targetPath: `/bonds/records/${v.id}`,
        status: v.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED',
        statusLabelAr: labelForStatus(v.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED'),
        amount: amt,
        currencyCode: v.currency_code,
        financialDelta: null,
        actorUserId: v.created_by,
        actorName: v.created_by_name,
        approverUserId: null,
        approverName: null,
        reason: null,
        description: `إنشاء مسودة سند ${vWord} رقم ${v.voucher_no}${v.description ? ` — ${v.description}` : ''}`,
        before: null,
        after: { voucherNo: v.voucher_no, voucherType: v.voucher_type, amount: amt, currencyCode: v.currency_code },
        financialRedacted: false,
        source: 'vouchers',
      });
    }
    if (v.confirmed_at || v.status === 'CONFIRMED' || v.status === 'CANCELLED') {
      const signed = v.voucher_type === 'RECEIPT'
        ? (isCust ? (amt !== null ? -amt : null) : amt)
        : (isCust ? amt : (amt !== null ? -amt : null));
      putCandidate({
        priority: 2,
        id: `vc-cf-${v.id}`,
        eventKey: `VC_CF:${v.id}`,
        eventAt: isoString(v.confirmed_at ?? v.created_at),
        partyType,
        partyId: v.party_id,
        partyName: v.party_name,
        partyCode: v.party_code,
        partyPhone: v.party_phone,
        partyDeleted: false,
        salesRepId: v.sales_rep_id,
        salesRepName: v.sales_rep_name,
        activityType: 'VOUCHER_CONFIRMED',
        activityLabelAr: labelForActivity('VOUCHER_CONFIRMED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'VOUCHER',
        referenceId: v.id,
        referenceNo: v.voucher_no,
        targetPath: `/bonds/records/${v.id}`,
        status: 'CONFIRMED',
        statusLabelAr: labelForStatus('CONFIRMED'),
        amount: amt,
        currencyCode: v.currency_code,
        financialDelta: signed,
        actorUserId: v.created_by,
        actorName: v.created_by_name,
        approverUserId: v.created_by,
        approverName: v.created_by_name,
        reason: null,
        description: `اعتماد سند ${vWord} رقم ${v.voucher_no} بمبلغ ${amt ?? 0} ${v.currency_code}${v.description ? ` — ${v.description}` : ''}`,
        before: { status: 'DRAFT' },
        after: { status: 'CONFIRMED', amount: amt, currencyCode: v.currency_code, paymentMethod: v.payment_method },
        financialRedacted: false,
        source: 'vouchers',
      });
    }
    if (v.status === 'CANCELLED') {
      putCandidate({
        priority: 2,
        id: `vc-ca-${v.id}`,
        eventKey: `VC_CA:${v.id}`,
        eventAt: isoString(v.cancelled_at ?? v.updated_at),
        partyType,
        partyId: v.party_id,
        partyName: v.party_name,
        partyCode: v.party_code,
        partyPhone: v.party_phone,
        partyDeleted: false,
        salesRepId: v.sales_rep_id,
        salesRepName: v.sales_rep_name,
        activityType: 'VOUCHER_CANCELLED',
        activityLabelAr: labelForActivity('VOUCHER_CANCELLED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'VOUCHER',
        referenceId: v.id,
        referenceNo: v.voucher_no,
        targetPath: `/bonds/records/${v.id}`,
        status: 'CANCELLED',
        statusLabelAr: labelForStatus('CANCELLED'),
        amount: amt,
        currencyCode: v.currency_code,
        financialDelta: null,
        actorUserId: v.created_by,
        actorName: v.created_by_name,
        approverUserId: null,
        approverName: null,
        reason: v.notes ?? null,
        description: `إلغاء سند ${vWord} رقم ${v.voucher_no}`,
        before: { status: 'CONFIRMED', amount: amt, currencyCode: v.currency_code },
        after: { status: 'CANCELLED' },
        financialRedacted: false,
        source: 'vouchers',
      });
    }
  }

  // Priority 2: Return invoices
  for (const rt of returnsRes.rows) {
    const amt = round2(rt.total_amount);
    const createdMs = new Date(rt.created_at).getTime();
    const postedMs = rt.posted_at ? new Date(rt.posted_at).getTime() : null;
    if (!postedMs || Math.abs(postedMs - createdMs) >= 5000) {
      putCandidate({
        priority: 2,
        id: `rt-cr-${rt.id}`,
        eventKey: `RT_CR:${rt.id}`,
        eventAt: isoString(rt.created_at),
        partyType,
        partyId: rt.party_id,
        partyName: rt.party_name,
        partyCode: rt.party_code,
        partyPhone: rt.party_phone,
        partyDeleted: false,
        salesRepId: rt.sales_rep_id,
        salesRepName: rt.sales_rep_name,
        activityType: 'RETURN_CREATED',
        activityLabelAr: labelForActivity('RETURN_CREATED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'RETURN_INVOICE',
        referenceId: rt.id,
        referenceNo: rt.return_no,
        targetPath: `/invoices/returns?search=${encodeURIComponent(rt.return_no)}`,
        status: rt.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED',
        statusLabelAr: labelForStatus(rt.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED'),
        amount: amt,
        currencyCode: rt.currency_code,
        financialDelta: null,
        actorUserId: rt.created_by,
        actorName: rt.created_by_name,
        approverUserId: null,
        approverName: null,
        reason: rt.reason,
        description: `إنشاء مسودة مرتجع رقم ${rt.return_no}${rt.original_invoice_no ? ` (فاتورة ${rt.original_invoice_no})` : ''}`,
        before: null,
        after: { returnNo: rt.return_no, settlementType: rt.settlement_type, totalAmount: amt, currencyCode: rt.currency_code },
        financialRedacted: false,
        source: 'return_invoices',
      });
    }
    if (rt.posted_at || rt.status === 'CONFIRMED' || rt.status === 'CANCELLED') {
      putCandidate({
        priority: 2,
        id: `rt-cf-${rt.id}`,
        eventKey: `RT_CF:${rt.id}`,
        eventAt: isoString(rt.posted_at ?? rt.created_at),
        partyType,
        partyId: rt.party_id,
        partyName: rt.party_name,
        partyCode: rt.party_code,
        partyPhone: rt.party_phone,
        partyDeleted: false,
        salesRepId: rt.sales_rep_id,
        salesRepName: rt.sales_rep_name,
        activityType: 'RETURN_CONFIRMED',
        activityLabelAr: labelForActivity('RETURN_CONFIRMED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'RETURN_INVOICE',
        referenceId: rt.id,
        referenceNo: rt.return_no,
        targetPath: `/invoices/returns?search=${encodeURIComponent(rt.return_no)}`,
        status: 'CONFIRMED',
        statusLabelAr: labelForStatus('CONFIRMED'),
        amount: amt,
        currencyCode: rt.currency_code,
        financialDelta: rt.settlement_type === 'CREDIT_BALANCE' ? (isCust ? (amt !== null ? -amt : null) : amt) : 0,
        actorUserId: rt.created_by,
        actorName: rt.created_by_name,
        approverUserId: rt.created_by,
        approverName: rt.created_by_name,
        reason: rt.reason,
        description: `اعتماد مرتجع ${isCust ? 'مبيعات' : 'مشتريات'} رقم ${rt.return_no} (${amt ?? 0} ${rt.currency_code})`,
        before: { status: 'DRAFT' },
        after: { status: 'CONFIRMED', totalAmount: amt, currencyCode: rt.currency_code, settlementType: rt.settlement_type },
        financialRedacted: false,
        source: 'return_invoices',
      });
    }
    if (rt.status === 'CANCELLED') {
      putCandidate({
        priority: 2,
        id: `rt-ca-${rt.id}`,
        eventKey: `RT_CA:${rt.id}`,
        eventAt: isoString(rt.cancelled_at ?? rt.updated_at),
        partyType,
        partyId: rt.party_id,
        partyName: rt.party_name,
        partyCode: rt.party_code,
        partyPhone: rt.party_phone,
        partyDeleted: false,
        salesRepId: rt.sales_rep_id,
        salesRepName: rt.sales_rep_name,
        activityType: 'RETURN_CANCELLED',
        activityLabelAr: labelForActivity('RETURN_CANCELLED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'RETURN_INVOICE',
        referenceId: rt.id,
        referenceNo: rt.return_no,
        targetPath: `/invoices/returns?search=${encodeURIComponent(rt.return_no)}`,
        status: 'CANCELLED',
        statusLabelAr: labelForStatus('CANCELLED'),
        amount: amt,
        currencyCode: rt.currency_code,
        financialDelta: null,
        actorUserId: rt.created_by,
        actorName: rt.created_by_name,
        approverUserId: null,
        approverName: null,
        reason: rt.cancellation_reason,
        description: `إلغاء مرتجع رقم ${rt.return_no}${rt.cancellation_reason ? ` — ${rt.cancellation_reason}` : ''}`,
        before: { status: 'CONFIRMED', totalAmount: amt, currencyCode: rt.currency_code },
        after: { status: 'CANCELLED' },
        financialRedacted: false,
        source: 'return_invoices',
      });
    }
  }

  // Priority 2: Opening balances
  for (const ob of openingRes.rows) {
    const amt = round2(ob.amount);
    const sideAr = ob.side === 'DEBIT' ? 'مدين' : 'دائن';
    putCandidate({
      priority: 2,
      id: `ob-post-${ob.id}`,
      eventKey: `OB_POST:${ob.id}`,
      eventAt: isoString(ob.created_at),
      partyType,
      partyId: ob.party_id,
      partyName: ob.party_name,
      partyCode: ob.party_code,
      partyPhone: ob.party_phone,
      partyDeleted: false,
      salesRepId: ob.sales_rep_id,
      salesRepName: ob.sales_rep_name,
      activityType: 'OPENING_BALANCE_POSTED',
      activityLabelAr: labelForActivity('OPENING_BALANCE_POSTED'),
      categoryGroup: 'FINANCIAL',
      categoryLabelAr: 'مالية',
      referenceType: 'OPENING_BALANCE',
      referenceId: ob.id,
      referenceNo: ob.as_of_date,
      targetPath: '/journal',
      status: 'CONFIRMED',
      statusLabelAr: labelForStatus('CONFIRMED'),
      amount: amt,
      currencyCode: ob.currency_code,
      financialDelta: ob.side === 'DEBIT' ? amt : (amt !== null ? -amt : null),
      actorUserId: ob.created_by,
      actorName: ob.created_by_name,
      approverUserId: ob.created_by,
      approverName: ob.created_by_name,
      reason: ob.notes,
      description: `اعتماد رصيد افتتاحي (${sideAr}) بتاريخ ${ob.as_of_date} — ${amt ?? 0} ${ob.currency_code}`,
      before: null,
      after: { side: ob.side, amount: amt, currencyCode: ob.currency_code, asOfDate: ob.as_of_date },
      financialRedacted: false,
      source: 'opening_balances',
    });
    if (ob.status === 'VOIDED' && ob.voided_at) {
      putCandidate({
        priority: 2,
        id: `ob-void-${ob.id}`,
        eventKey: `OB_VOID:${ob.id}`,
        eventAt: isoString(ob.voided_at),
        partyType,
        partyId: ob.party_id,
        partyName: ob.party_name,
        partyCode: ob.party_code,
        partyPhone: ob.party_phone,
        partyDeleted: false,
        salesRepId: ob.sales_rep_id,
        salesRepName: ob.sales_rep_name,
        activityType: 'OPENING_BALANCE_VOIDED',
        activityLabelAr: labelForActivity('OPENING_BALANCE_VOIDED'),
        categoryGroup: 'FINANCIAL',
        categoryLabelAr: 'مالية',
        referenceType: 'OPENING_BALANCE',
        referenceId: ob.id,
        referenceNo: ob.as_of_date,
        targetPath: '/journal',
        status: 'VOIDED',
        statusLabelAr: labelForStatus('VOIDED'),
        amount: amt,
        currencyCode: ob.currency_code,
        financialDelta: ob.side === 'DEBIT' ? (amt !== null ? -amt : null) : amt,
        actorUserId: ob.voided_by,
        actorName: ob.voided_by_name,
        approverUserId: null,
        approverName: null,
        reason: ob.void_reason,
        description: `إلغاء رصيد افتتاحي (${sideAr}) — ${amt ?? 0} ${ob.currency_code}${ob.void_reason ? ` — ${ob.void_reason}` : ''}`,
        before: { status: 'ACTIVE', amount: amt, currencyCode: ob.currency_code },
        after: { status: 'VOIDED' },
        financialRedacted: false,
        source: 'opening_balances',
      });
    }
  }

  // Priority 2: Checks status history + replacements + endorsed supplier
  for (const h of checksHistRes.rows) {
    const amt = round2(h.amount);
    let activityType = 'CHECK_CREATED';
    let status: PartyAuditStatus = 'CONFIRMED';
    if (!h.from_status && h.to_status === 'RECEIVED') {
      activityType = 'CHECK_CREATED';
      status = 'ACTIVE';
    } else if (h.to_status === 'DEPOSITED') {
      activityType = 'CHECK_DEPOSITED';
      status = 'PENDING';
    } else if (h.to_status === 'CLEARED') {
      activityType = 'CHECK_CLEARED';
      status = 'CONFIRMED';
    } else if (h.to_status === 'RETURNED') {
      activityType = 'CHECK_RETURNED';
      status = 'CANCELLED';
    } else if (h.to_status === 'PAID_OUT') {
      activityType = 'CHECK_ENDORSED';
      status = 'CONFIRMED';
    } else if (h.to_status === 'CANCELLED') {
      activityType = 'CHECK_CANCELLED';
      status = 'CANCELLED';
    }
    putCandidate({
      priority: 2,
      id: `chk-h-${h.hist_id}`,
      eventKey: `CHK_HIST:${h.hist_id}`,
      eventAt: isoString(h.changed_at),
      partyType,
      partyId: h.party_id,
      partyName: h.party_name,
      partyCode: h.party_code,
      partyPhone: h.party_phone,
      partyDeleted: false,
      salesRepId: h.sales_rep_id,
      salesRepName: h.sales_rep_name,
      activityType,
      activityLabelAr: labelForActivity(activityType),
      categoryGroup: 'FINANCIAL',
      categoryLabelAr: 'مالية',
      referenceType: 'CHECK',
      referenceId: h.check_id,
      referenceNo: h.check_no,
      targetPath: `/treasury/checks-vault?search=${encodeURIComponent(h.check_no)}`,
      status,
      statusLabelAr: labelForStatus(status),
      amount: amt,
      currencyCode: h.currency_code,
      financialDelta: null,
      actorUserId: h.changed_by,
      actorName: h.changed_by_name,
      approverUserId: null,
      approverName: null,
      reason: h.note,
      description: `${labelForActivity(activityType)} رقم ${h.check_no} (${h.bank_name}) — ${amt ?? 0} ${h.currency_code}${h.note ? ` — ${h.note}` : ''}`,
      before: h.from_status ? { status: h.from_status } : null,
      after: { status: h.to_status, checkNo: h.check_no, amount: amt, currencyCode: h.currency_code },
      financialRedacted: false,
      source: 'check_status_history',
    });
  }

  for (const cr of checkReplacementsRes.rows) {
    const amt = round2(cr.amount);
    putCandidate({
      priority: 2,
      id: `chk-rep-${cr.rep_id}`,
      eventKey: `CHK_REP:${cr.rep_id}`,
      eventAt: isoString(cr.created_at),
      partyType,
      partyId: cr.party_id,
      partyName: cr.party_name,
      partyCode: cr.party_code,
      partyPhone: cr.party_phone,
      partyDeleted: false,
      salesRepId: cr.sales_rep_id,
      salesRepName: cr.sales_rep_name,
      activityType: 'CHECK_REPLACED',
      activityLabelAr: labelForActivity('CHECK_REPLACED'),
      categoryGroup: 'FINANCIAL',
      categoryLabelAr: 'مالية',
      referenceType: 'CHECK',
      referenceId: cr.check_id,
      referenceNo: cr.check_no,
      targetPath: `/treasury/checks-vault?search=${encodeURIComponent(cr.check_no)}`,
      status: 'CONFIRMED',
      statusLabelAr: labelForStatus('CONFIRMED'),
      amount: amt,
      currencyCode: cr.currency_code,
      financialDelta: null,
      actorUserId: cr.created_by,
      actorName: cr.created_by_name,
      approverUserId: null,
      approverName: null,
      reason: cr.note,
      description: `معالجة الشيك المرتجع رقم ${cr.check_no} (${cr.kind})${cr.note ? ` — ${cr.note}` : ''}`,
      before: { status: 'RETURNED' },
      after: { replacementKind: cr.kind, amount: amt, currencyCode: cr.currency_code },
      financialRedacted: false,
      source: 'check_replacements',
    });
  }

  for (const ec of checkEndorsedRes.rows) {
    const amt = round2(ec.amount);
    putCandidate({
      priority: 2,
      id: `chk-end-sup-${ec.check_id}`,
      eventKey: `CHK_END_SUP:${ec.check_id}`,
      eventAt: isoString(ec.changed_at),
      partyType: 'SUPPLIER',
      partyId: ec.supplier_id,
      partyName: ec.supplier_name,
      partyCode: ec.supplier_code,
      partyPhone: ec.supplier_phone,
      partyDeleted: false,
      salesRepId: null,
      salesRepName: null,
      activityType: 'CHECK_ENDORSED',
      activityLabelAr: labelForActivity('CHECK_ENDORSED'),
      categoryGroup: 'FINANCIAL',
      categoryLabelAr: 'مالية',
      referenceType: 'CHECK',
      referenceId: ec.check_id,
      referenceNo: ec.check_no,
      targetPath: `/treasury/checks-vault?search=${encodeURIComponent(ec.check_no)}`,
      status: ec.status === 'RETURNED' ? 'CANCELLED' : 'CONFIRMED',
      statusLabelAr: labelForStatus(ec.status === 'RETURNED' ? 'CANCELLED' : 'CONFIRMED'),
      amount: amt,
      currencyCode: ec.currency_code,
      financialDelta: null,
      actorUserId: ec.user_id,
      actorName: ec.user_name,
      approverUserId: null,
      approverName: null,
      reason: null,
      description: `تظهير شيك رقم ${ec.check_no} (${ec.bank_name}) بسند ${ec.voucher_no} — ${amt ?? 0} ${ec.currency_code}`,
      before: null,
      after: { checkNo: ec.check_no, voucherNo: ec.voucher_no, amount: amt, currencyCode: ec.currency_code },
      financialRedacted: false,
      source: 'checks',
    });
  }

  // Priority 2: Collection notes & profile
  for (const pm of partyMetaRes.rows) {
    if (pm.row_kind === 'NOTE') {
      putCandidate({
        priority: 2,
        id: `col-note-${pm.row_id}`,
        eventKey: `COL_NOTE:${pm.row_id}`,
        eventAt: isoString(pm.at),
        partyType,
        partyId: pm.party_id,
        partyName: pm.party_name,
        partyCode: pm.party_code,
        partyPhone: pm.party_phone,
        partyDeleted: false,
        salesRepId: pm.sales_rep_id,
        salesRepName: pm.sales_rep_name,
        activityType: 'COLLECTION_NOTE',
        activityLabelAr: labelForActivity('COLLECTION_NOTE'),
        categoryGroup: 'ADMIN',
        categoryLabelAr: 'إدارية',
        referenceType: isCust ? 'CUSTOMER' : 'SUPPLIER',
        referenceId: pm.party_id,
        referenceNo: pm.party_code,
        targetPath: isCust ? '/customers' : '/suppliers',
        status: 'ACTIVE',
        statusLabelAr: labelForStatus('ACTIVE'),
        amount: null,
        currencyCode: null,
        financialDelta: null,
        actorUserId: pm.user_id,
        actorName: pm.user_name,
        approverUserId: null,
        approverName: null,
        reason: null,
        description: pm.text_val ?? 'ملاحظة متابعة',
        before: null,
        after: { note: pm.text_val },
        financialRedacted: false,
        source: 'party_collection_notes',
      });
    } else {
      const lim = round2(pm.credit_limit);
      const secKey = Math.floor(new Date(pm.at).getTime() / 1000);
      putCandidate({
        priority: 2,
        id: `col-prof-${pm.row_id}-${secKey}`,
        eventKey: `COL_PROF:${pm.party_id}:${secKey}`,
        eventAt: isoString(pm.at),
        partyType,
        partyId: pm.party_id,
        partyName: pm.party_name,
        partyCode: pm.party_code,
        partyPhone: pm.party_phone,
        partyDeleted: false,
        salesRepId: pm.sales_rep_id,
        salesRepName: pm.sales_rep_name,
        activityType: 'PARTY_PROFILE',
        activityLabelAr: labelForActivity('PARTY_PROFILE'),
        categoryGroup: 'ADMIN',
        categoryLabelAr: 'إدارية',
        referenceType: isCust ? 'CUSTOMER' : 'SUPPLIER',
        referenceId: pm.party_id,
        referenceNo: pm.party_code,
        targetPath: isCust ? '/customers' : '/suppliers',
        status: 'ACTIVE',
        statusLabelAr: labelForStatus('ACTIVE'),
        amount: lim,
        currencyCode: pm.credit_currency,
        financialDelta: null,
        actorUserId: pm.user_id,
        actorName: pm.user_name,
        approverUserId: null,
        approverName: null,
        reason: null,
        description: `تحديث ملف المتابعة${lim !== null ? ` — سقف الائتمان: ${lim} ${pm.credit_currency ?? ''}` : ''}`,
        before: null,
        after: {
          creditLimit: lim,
          creditLimitCurrency: pm.credit_currency,
          expectedCollectionDate: pm.expected_date,
          promisedAmount: round2(pm.promised_amount),
          promisedCurrency: pm.promised_currency,
        },
        financialRedacted: false,
        source: 'party_collection_profiles',
      });
    }
  }

  // Priority 2: Discounts/Legacy batches (Customer) or External Mfg (Supplier)
  if (isCust) {
    for (const r of discountsOrExtRes.rows as Array<{
      src_kind: 'DISCOUNT' | 'LEGACY_BATCH';
      id: string;
      doc_no: string;
      party_id: string;
      party_name: string;
      party_code: string | null;
      party_phone: string | null;
      sales_rep_id: string | null;
      sales_rep_name: string | null;
      amount: string;
      currency_code: string;
      status: string;
      description: string | null;
      notes: string | null;
      cancel_reason: string | null;
      created_at: Date;
      cancelled_at: Date | null;
      created_by: string | null;
      created_by_name: string | null;
    }>) {
      const amt = round2(r.amount);
      if (r.src_kind === 'DISCOUNT') {
        putCandidate({
          priority: 2,
          id: `disc-cr-${r.id}`,
          eventKey: `DISC_CR:${r.id}`,
          eventAt: isoString(r.created_at),
          partyType: 'CUSTOMER',
          partyId: r.party_id,
          partyName: r.party_name,
          partyCode: r.party_code,
          partyPhone: r.party_phone,
          partyDeleted: false,
          salesRepId: r.sales_rep_id,
          salesRepName: r.sales_rep_name,
          activityType: 'CUSTOMER_DISCOUNT',
          activityLabelAr: labelForActivity('CUSTOMER_DISCOUNT'),
          categoryGroup: 'FINANCIAL',
          categoryLabelAr: 'مالية',
          referenceType: 'CUSTOMER_DISCOUNT',
          referenceId: r.id,
          referenceNo: r.doc_no,
          targetPath: `/customers/statement?customerId=${encodeURIComponent(r.party_id)}`,
          status: 'CONFIRMED',
          statusLabelAr: labelForStatus('CONFIRMED'),
          amount: amt,
          currencyCode: r.currency_code,
          financialDelta: amt !== null ? -amt : null,
          actorUserId: r.created_by,
          actorName: r.created_by_name,
          approverUserId: r.created_by,
          approverName: r.created_by_name,
          reason: r.notes,
          description: `منح حسم عميل ${r.doc_no}: ${amt ?? 0} ${r.currency_code}${r.description ? ` — ${r.description}` : ''}`,
          before: null,
          after: { discountNo: r.doc_no, amount: amt, currencyCode: r.currency_code },
          financialRedacted: false,
          source: 'customer_discounts',
        });
        if (r.status === 'CANCELLED' && r.cancelled_at) {
          putCandidate({
            priority: 2,
            id: `disc-ca-${r.id}`,
            eventKey: `DISC_CA:${r.id}`,
            eventAt: isoString(r.cancelled_at),
            partyType: 'CUSTOMER',
            partyId: r.party_id,
            partyName: r.party_name,
            partyCode: r.party_code,
            partyPhone: r.party_phone,
            partyDeleted: false,
            salesRepId: r.sales_rep_id,
            salesRepName: r.sales_rep_name,
            activityType: 'CUSTOMER_DISCOUNT_CANCELLED',
            activityLabelAr: labelForActivity('CUSTOMER_DISCOUNT_CANCELLED'),
            categoryGroup: 'FINANCIAL',
            categoryLabelAr: 'مالية',
            referenceType: 'CUSTOMER_DISCOUNT',
            referenceId: r.id,
            referenceNo: r.doc_no,
            targetPath: `/customers/statement?customerId=${encodeURIComponent(r.party_id)}`,
            status: 'CANCELLED',
            statusLabelAr: labelForStatus('CANCELLED'),
            amount: amt,
            currencyCode: r.currency_code,
            financialDelta: amt,
            actorUserId: r.created_by,
            actorName: r.created_by_name,
            approverUserId: null,
            approverName: null,
            reason: r.cancel_reason,
            description: `إلغاء حسم عميل ${r.doc_no}${r.cancel_reason ? ` — ${r.cancel_reason}` : ''}`,
            before: { status: 'CONFIRMED', amount: amt, currencyCode: r.currency_code },
            after: { status: 'CANCELLED' },
            financialRedacted: false,
            source: 'customer_discounts',
          });
        }
      } else {
        putCandidate({
          priority: 2,
          id: `lgc-${r.id}`,
          eventKey: `LGC_IMP:${r.id}`,
          eventAt: isoString(r.created_at),
          partyType: 'CUSTOMER',
          partyId: r.party_id,
          partyName: r.party_name,
          partyCode: r.party_code,
          partyPhone: r.party_phone,
          partyDeleted: false,
          salesRepId: r.sales_rep_id,
          salesRepName: r.sales_rep_name,
          activityType: 'LEGACY_STATEMENT_IMPORT',
          activityLabelAr: labelForActivity('LEGACY_STATEMENT_IMPORT'),
          categoryGroup: 'FINANCIAL',
          categoryLabelAr: 'مالية',
          referenceType: 'LEGACY_STATEMENT_IMPORT',
          referenceId: r.id,
          referenceNo: r.doc_no,
          targetPath: `/customers/statement?customerId=${encodeURIComponent(r.party_id)}`,
          status: 'CONFIRMED',
          statusLabelAr: labelForStatus('CONFIRMED'),
          amount: amt,
          currencyCode: r.currency_code,
          financialDelta: null,
          actorUserId: r.created_by,
          actorName: r.created_by_name,
          approverUserId: null,
          approverName: null,
          reason: null,
          description: r.description ?? `استيراد كشف حساب قديم (${r.doc_no})`,
          before: null,
          after: { fileName: r.doc_no, currencyCode: r.currency_code },
          financialRedacted: false,
          source: 'customer_legacy_statement_batches',
        });
      }
    }
  } else {
    for (const r of discountsOrExtRes.rows as Array<{
      src_kind: 'EXT_JOB' | 'EXT_INV' | 'EXT_REV';
      id: string;
      parent_id: string | null;
      doc_no: string;
      party_id: string;
      party_name: string;
      party_code: string | null;
      party_phone: string | null;
      amount: string | null;
      currency_code: string | null;
      status: string;
      description: string | null;
      reason: string | null;
      revision_no: number | null;
      total_before: string | null;
      total_after: string | null;
      before_state: Record<string, unknown> | null;
      after_state: Record<string, unknown> | null;
      created_at: Date;
      fee_posted_at: Date | null;
      voided_at: Date | null;
      updated_at: Date;
      created_by: string | null;
      created_by_name: string | null;
      voided_by: string | null;
      voided_by_name: string | null;
    }>) {
      if (r.src_kind === 'EXT_JOB') {
        putCandidate({
          priority: 2,
          id: `ej-cr-${r.id}`,
          eventKey: `EJ_CR:${r.id}`,
          eventAt: isoString(r.created_at),
          partyType: 'SUPPLIER',
          partyId: r.party_id,
          partyName: r.party_name,
          partyCode: r.party_code,
          partyPhone: r.party_phone,
          partyDeleted: false,
          salesRepId: null,
          salesRepName: null,
          activityType: 'EXTERNAL_JOB_CREATED',
          activityLabelAr: labelForActivity('EXTERNAL_JOB_CREATED'),
          categoryGroup: 'ADMIN',
          categoryLabelAr: 'إدارية',
          referenceType: 'EXTERNAL_JOB',
          referenceId: r.id,
          referenceNo: r.doc_no,
          targetPath: `/purchases/external-jobs/${r.id}`,
          status: r.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED',
          statusLabelAr: labelForStatus(r.status === 'DRAFT' ? 'DRAFT' : 'CONFIRMED'),
          amount: null,
          currencyCode: null,
          financialDelta: null,
          actorUserId: r.created_by,
          actorName: r.created_by_name,
          approverUserId: null,
          approverName: null,
          reason: null,
          description: `مهمة مصنعية خارجية رقم ${r.doc_no}`,
          before: null,
          after: { jobNo: r.doc_no, documentStatus: r.status },
          financialRedacted: false,
          source: 'external_jobs',
        });
        if (r.fee_posted_at) {
          const amt = round2(r.amount);
          putCandidate({
            priority: 2,
            id: `ej-fee-${r.id}`,
            eventKey: `EJ_FEE:${r.id}`,
            eventAt: isoString(r.fee_posted_at),
            partyType: 'SUPPLIER',
            partyId: r.party_id,
            partyName: r.party_name,
            partyCode: r.party_code,
            partyPhone: r.party_phone,
            partyDeleted: false,
            salesRepId: null,
            salesRepName: null,
            activityType: 'EXTERNAL_JOB_FEE_POSTED',
            activityLabelAr: labelForActivity('EXTERNAL_JOB_FEE_POSTED'),
            categoryGroup: 'FINANCIAL',
            categoryLabelAr: 'مالية',
            referenceType: 'EXTERNAL_JOB',
            referenceId: r.id,
            referenceNo: r.doc_no,
            targetPath: `/purchases/external-jobs/${r.id}`,
            status: 'CONFIRMED',
            statusLabelAr: labelForStatus('CONFIRMED'),
            amount: amt,
            currencyCode: r.currency_code,
            financialDelta: amt !== null ? -amt : null,
            actorUserId: r.created_by,
            actorName: r.created_by_name,
            approverUserId: null,
            approverName: null,
            reason: null,
            description: `ترحيل أجرة مهمة مصنعية ${r.doc_no} (${amt ?? 0} ${r.currency_code ?? ''})`,
            before: null,
            after: { jobNo: r.doc_no, amount: amt, currencyCode: r.currency_code },
            financialRedacted: false,
            source: 'external_jobs',
          });
        }
        if (r.status === 'VOIDED') {
          putCandidate({
            priority: 2,
            id: `ej-vd-${r.id}`,
            eventKey: `EJ_VD:${r.id}`,
            eventAt: isoString(r.updated_at),
            partyType: 'SUPPLIER',
            partyId: r.party_id,
            partyName: r.party_name,
            partyCode: r.party_code,
            partyPhone: r.party_phone,
            partyDeleted: false,
            salesRepId: null,
            salesRepName: null,
            activityType: 'EXTERNAL_JOB_VOIDED',
            activityLabelAr: labelForActivity('EXTERNAL_JOB_VOIDED'),
            categoryGroup: 'ADMIN',
            categoryLabelAr: 'إدارية',
            referenceType: 'EXTERNAL_JOB',
            referenceId: r.id,
            referenceNo: r.doc_no,
            targetPath: `/purchases/external-jobs/${r.id}`,
            status: 'VOIDED',
            statusLabelAr: labelForStatus('VOIDED'),
            amount: null,
            currencyCode: null,
            financialDelta: null,
            actorUserId: r.created_by,
            actorName: r.created_by_name,
            approverUserId: null,
            approverName: null,
            reason: r.description,
            description: `إلغاء مهمة مصنعية رقم ${r.doc_no}`,
            before: { documentStatus: 'CONFIRMED' },
            after: { documentStatus: 'VOIDED' },
            financialRedacted: false,
            source: 'external_jobs',
          });
        }
      } else if (r.src_kind === 'EXT_INV') {
        const amt = round2(r.amount);
        putCandidate({
          priority: 2,
          id: `esi-cr-${r.id}`,
          eventKey: `ESI_CR:${r.id}`,
          eventAt: isoString(r.created_at),
          partyType: 'SUPPLIER',
          partyId: r.party_id,
          partyName: r.party_name,
          partyCode: r.party_code,
          partyPhone: r.party_phone,
          partyDeleted: false,
          salesRepId: null,
          salesRepName: null,
          activityType: 'SERVICE_INVOICE_POSTED',
          activityLabelAr: labelForActivity('SERVICE_INVOICE_POSTED'),
          categoryGroup: 'FINANCIAL',
          categoryLabelAr: 'مالية',
          referenceType: 'EXTERNAL_SERVICE_INVOICE',
          referenceId: r.id,
          referenceNo: r.doc_no,
          targetPath: '/purchases/external-billing',
          status: 'CONFIRMED',
          statusLabelAr: labelForStatus('CONFIRMED'),
          amount: amt,
          currencyCode: r.currency_code,
          financialDelta: amt !== null ? -amt : null,
          actorUserId: r.created_by,
          actorName: r.created_by_name,
          approverUserId: r.created_by,
          approverName: r.created_by_name,
          reason: null,
          description: `${r.description ?? 'فاتورة خدمات مصنعية'} (${r.doc_no}) — ${amt ?? 0} ${r.currency_code ?? ''}`,
          before: null,
          after: { invoiceNo: r.doc_no, total: amt, currencyCode: r.currency_code },
          financialRedacted: false,
          source: 'external_service_invoices',
        });
        if (r.status === 'VOIDED' && r.voided_at) {
          putCandidate({
            priority: 2,
            id: `esi-vd-${r.id}`,
            eventKey: `ESI_VD:${r.id}`,
            eventAt: isoString(r.voided_at),
            partyType: 'SUPPLIER',
            partyId: r.party_id,
            partyName: r.party_name,
            partyCode: r.party_code,
            partyPhone: r.party_phone,
            partyDeleted: false,
            salesRepId: null,
            salesRepName: null,
            activityType: 'SERVICE_INVOICE_VOIDED',
            activityLabelAr: labelForActivity('SERVICE_INVOICE_VOIDED'),
            categoryGroup: 'FINANCIAL',
            categoryLabelAr: 'مالية',
            referenceType: 'EXTERNAL_SERVICE_INVOICE',
            referenceId: r.id,
            referenceNo: r.doc_no,
            targetPath: '/purchases/external-billing',
            status: 'VOIDED',
            statusLabelAr: labelForStatus('VOIDED'),
            amount: amt,
            currencyCode: r.currency_code,
            financialDelta: amt,
            actorUserId: r.voided_by,
            actorName: r.voided_by_name,
            approverUserId: null,
            approverName: null,
            reason: null,
            description: `إلغاء فاتورة خدمات مصنعية رقم ${r.doc_no}`,
            before: { status: 'POSTED', total: amt, currencyCode: r.currency_code },
            after: { status: 'VOIDED' },
            financialRedacted: false,
            source: 'external_service_invoices',
          });
        }
      } else {
        const beforeTot = round2(r.total_before);
        const afterTot = round2(r.total_after);
        const delta = beforeTot !== null && afterTot !== null ? round2(afterTot - beforeTot) : round2(r.amount);
        putCandidate({
          priority: 2,
          id: `esi-rev-${r.id}`,
          eventKey: `ESI_REV:${r.parent_id}:${r.revision_no ?? r.id}`,
          eventAt: isoString(r.created_at),
          partyType: 'SUPPLIER',
          partyId: r.party_id,
          partyName: r.party_name,
          partyCode: r.party_code,
          partyPhone: r.party_phone,
          partyDeleted: false,
          salesRepId: null,
          salesRepName: null,
          activityType: 'SERVICE_INVOICE_REVISED',
          activityLabelAr: labelForActivity('SERVICE_INVOICE_REVISED'),
          categoryGroup: 'FINANCIAL',
          categoryLabelAr: 'مالية',
          referenceType: 'EXTERNAL_SERVICE_INVOICE',
          referenceId: r.parent_id,
          referenceNo: r.doc_no,
          targetPath: '/purchases/external-billing',
          status: 'CONFIRMED',
          statusLabelAr: labelForStatus('CONFIRMED'),
          amount: afterTot ?? round2(r.amount),
          currencyCode: r.currency_code,
          financialDelta: delta !== null ? -delta : null,
          actorUserId: r.created_by,
          actorName: r.created_by_name,
          approverUserId: null,
          approverName: null,
          reason: r.reason,
          description: `${r.description ?? `تعديل فاتورة خدمات مصنعية ${r.doc_no}`}${r.reason ? ` — ${r.reason}` : ''}`,
          before: r.before_state ?? { total: beforeTot, currencyCode: r.currency_code },
          after: r.after_state ?? { total: afterTot, currencyCode: r.currency_code },
          financialRedacted: false,
          source: 'external_service_invoice_revisions',
        });
      }
    }
  }

  // 3) Priority 1: audit_logs (authoritative before/after + deleted parties + detailed events)
  for (const al of auditLogsRes.rows) {
    const det = safeRecord(al.details) ?? {};
    const isUnified = det._partyAudit === true;
    let activityType = normalizeActivityType(String(det.activityType ?? al.action), safeStr(det.referenceType));
    let eventKey = safeStr(det.eventKey) ?? (safeStr(det.partyLogId) ? `PL:${det.partyLogId}` : `AUD:${al.id}`);
    let referenceType = safeStr(det.referenceType);
    let referenceId = safeStr(det.referenceId);
    let referenceNo = safeStr(det.referenceNo);
    let amount = det.amount !== undefined ? round2(det.amount) : null;
    let currencyCode = safeStr(det.currencyCode)?.toUpperCase() ?? safeStr(det.currency)?.toUpperCase() ?? null;
    let financialDelta = det.financialDelta !== undefined ? round2(det.financialDelta) : null;
    let reason = safeStr(det.reason);
    let status = normalizeAuditStatus(safeStr(det.status));
    let description = safeStr(det.description) ?? '';
    let beforeObj = safeRecord(det.before);
    let afterObj = safeRecord(det.after);

    if (!isUnified) {
      if (al.action === 'OPENING_BALANCE_POSTED' || al.action === 'OPENING_BALANCE_VOIDED') {
        eventKey = al.action === 'OPENING_BALANCE_POSTED'
          ? `OB_POST:${al.entity_id ?? al.id}`
          : `OB_VOID:${al.entity_id ?? al.id}`;
        referenceType = 'OPENING_BALANCE';
        referenceId = al.entity_id;
        referenceNo = safeStr(det.asOfDate);
        amount = amount ?? round2(det.amount ?? al.ob_amount);
        currencyCode = currencyCode ?? al.ob_currency ?? null;
        status = al.action === 'OPENING_BALANCE_VOIDED' ? 'VOIDED' : 'CONFIRMED';
        reason = reason ?? al.ob_void_reason ?? al.ob_notes ?? safeStr(det.notes);
        const side = safeStr(det.side) ?? al.ob_side ?? 'DEBIT';
        description = description || (
          al.action === 'OPENING_BALANCE_VOIDED'
            ? `إلغاء رصيد افتتاحي (${side === 'DEBIT' ? 'مدين' : 'دائن'}) — ${amount ?? 0} ${currencyCode ?? ''}`
            : `اعتماد رصيد افتتاحي (${side === 'DEBIT' ? 'مدين' : 'دائن'}) — ${amount ?? 0} ${currencyCode ?? ''}`
        );
        if (!afterObj) afterObj = { side, amount, currencyCode, asOfDate: referenceNo };
      } else if (al.action === 'VOUCHER_CREATED' || al.action === 'VOUCHER_CONFIRMED') {
        eventKey = al.action === 'VOUCHER_CREATED'
          ? `VC_CR:${al.entity_id ?? al.id}`
          : `VC_CF:${al.entity_id ?? al.id}`;
        referenceType = 'VOUCHER';
        referenceId = al.entity_id;
        referenceNo = referenceNo ?? safeStr(det.voucherNo) ?? al.v_no;
        amount = amount ?? round2(det.amount ?? al.v_amount);
        currencyCode = currencyCode ?? al.v_currency ?? null;
        status = al.action === 'VOUCHER_CREATED' ? 'DRAFT' : 'CONFIRMED';
        const vType = safeStr(det.voucherType) ?? al.v_type ?? 'RECEIPT';
        description = description || `${labelForActivity(activityType)} رقم ${referenceNo ?? ''} (${vType === 'RECEIPT' ? 'قبض' : 'صرف'}) — ${amount ?? 0} ${currencyCode ?? ''}`;
      } else if (al.action === 'CHECK_BENEFICIARY_EDITED') {
        eventKey = `CHK_BEN:${al.id}`;
        referenceType = 'CHECK';
        referenceId = al.entity_id;
        referenceNo = safeStr(det.checkNo) ?? al.ch_no;
        amount = amount ?? round2(al.ch_amount);
        currencyCode = currencyCode ?? al.ch_currency ?? null;
        status = 'ACTIVE';
        description = description || `تعديل اسم مستفيد الشيك رقم ${referenceNo ?? ''}`;
      } else if (al.action === 'CUSTOMER_ORDER_TOLERANCE') {
        activityType = 'PARTY_UPDATED';
        eventKey = `COT:${al.id}`;
        referenceType = 'CUSTOMER';
        referenceId = al.resolved_party_id;
        referenceNo = al.resolved_party_code;
        status = 'ACTIVE';
        description = description || `تعديل سماحية طلبية العميل`;
        if (!afterObj) afterObj = det;
      } else if (al.action === 'SERVICE_INVOICE_REVISED') {
        const revNo = det.revisionNo ?? al.id;
        eventKey = `ESI_REV:${al.entity_id}:${revNo}`;
        referenceType = 'EXTERNAL_SERVICE_INVOICE';
        referenceId = al.entity_id;
        referenceNo = referenceNo ?? al.esi_no;
        amount = amount ?? round2(det.totalAfter ?? al.esi_total);
        currencyCode = currencyCode ?? al.esi_currency ?? null;
        const tb = round2(det.totalBefore);
        const ta = round2(det.totalAfter);
        if (tb !== null && ta !== null) financialDelta = round2(-(ta - tb));
        status = 'CONFIRMED';
        description = description || `تعديل فاتورة خدمات مصنعية ${referenceNo ?? ''} (تعديل ${revNo})${reason ? ` — ${reason}` : ''}`;
        if (!beforeObj && tb !== null) beforeObj = { total: tb, currencyCode };
        if (!afterObj && ta !== null) afterObj = { total: ta, currencyCode, revisionNo: revNo };
      }
    }

    const partyDeleted = !al.party_exists && activityType === 'PARTY_DELETED';
    const targetPath = resolvePartyAuditTargetPath(
      partyType,
      al.resolved_party_id,
      referenceType,
      referenceId,
      referenceNo,
      activityType,
    );

    putCandidate({
      priority: 1,
      id: al.id,
      eventKey,
      eventAt: isoString(al.created_at),
      partyType,
      partyId: al.resolved_party_id,
      partyName: al.resolved_party_name ?? '—',
      partyCode: al.resolved_party_code,
      partyPhone: al.resolved_party_phone,
      partyDeleted,
      salesRepId: al.resolved_sales_rep_id,
      salesRepName: al.resolved_sales_rep_name,
      activityType,
      activityLabelAr: labelForActivity(activityType),
      categoryGroup: (det.categoryGroup as PartyAuditCategoryGroup) || resolveCategoryGroup(activityType),
      categoryLabelAr: ((det.categoryGroup as PartyAuditCategoryGroup) || resolveCategoryGroup(activityType)) === 'FINANCIAL' ? 'مالية' : 'إدارية',
      referenceType,
      referenceId,
      referenceNo,
      targetPath,
      status,
      statusLabelAr: labelForStatus(status),
      amount,
      currencyCode,
      financialDelta,
      actorUserId: al.actor_user_id,
      actorName: al.actor_name,
      approverUserId: safeStr(det.approvedByUserId),
      approverName: al.resolved_approver_name,
      reason,
      description: description || labelForActivity(activityType),
      before: beforeObj,
      after: afterObj,
      financialRedacted: false,
      source: 'audit_logs',
    });
  }

  return {
    rows: [...byKey.values()].map(({ priority: _p, ...row }) => row),
    partiesDb: partiesDbRes.rows,
    salesRepsDb: salesRepsDbRes.rows,
  };
}

function safeStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function matchesSearch(row: PartyAuditLogRow, needle: string, canSeeCost: boolean): boolean {
  const q = needle.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    row.partyName,
    row.partyCode,
    row.partyPhone,
    row.referenceNo,
    row.actorName,
    row.approverName,
    row.salesRepName,
    row.activityLabelAr,
    row.statusLabelAr,
    row.description,
    row.reason,
    canSeeCost && row.amount !== null ? String(row.amount) : '',
    canSeeCost ? row.currencyCode : '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

function resolveDateRange(filters: PartyAuditQueryFilters): { fromYmd: string | null; toYmd: string | null } {
  const today = new Date().toISOString().slice(0, 10);
  if (filters.dateFrom || filters.dateTo || !filters.period || filters.period === 'custom' || filters.period === 'all') {
    return {
      fromYmd: filters.dateFrom?.slice(0, 10) || null,
      toYmd: filters.dateTo?.slice(0, 10) || null,
    };
  }
  const d = new Date(`${today}T00:00:00.000Z`);
  if (filters.period === 'today') return { fromYmd: today, toYmd: today };
  if (filters.period === 'week' || filters.period === '7d') {
    d.setUTCDate(d.getUTCDate() - 6);
    return { fromYmd: d.toISOString().slice(0, 10), toYmd: today };
  }
  if (filters.period === '30d') {
    d.setUTCDate(d.getUTCDate() - 29);
    return { fromYmd: d.toISOString().slice(0, 10), toYmd: today };
  }
  if (filters.period === 'month') {
    return { fromYmd: `${today.slice(0, 7)}-01`, toYmd: today };
  }
  return { fromYmd: null, toYmd: null };
}

function matchesKpi(row: PartyAuditLogRow, kpi?: PartyAuditKpiKey): boolean {
  if (!kpi || kpi === 'all') return true;
  if (kpi === 'accountsCreated') return ACCOUNTS_CREATED_TYPES.has(row.activityType);
  if (kpi === 'financialOps') return row.categoryGroup === 'FINANCIAL';
  if (kpi === 'modifications') return MODIFICATION_TYPES.has(row.activityType);
  if (kpi === 'cancellations') return CANCELLATION_RETURN_TYPES.has(row.activityType) || row.status === 'VOIDED' || row.status === 'CANCELLED';
  if (kpi === 'deletionsAndDisabled') return DELETION_DISABLED_TYPES.has(row.activityType) || row.status === 'DELETED' || row.status === 'INACTIVE';
  return true;
}

function filterRows(rows: PartyAuditLogRow[], filters: PartyAuditQueryFilters, canSeeCost: boolean): PartyAuditLogRow[] {
  const { fromYmd, toYmd } = resolveDateRange(filters);
  const typeList = filters.activityType
    ? filters.activityType.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : [];
  const statusList = filters.status
    ? filters.status.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
    : [];

  return rows.filter((row) => {
    const day = row.eventAt.slice(0, 10);
    if (fromYmd && day < fromYmd) return false;
    if (toYmd && day > toYmd) return false;
    if (filters.partyId && row.partyId !== filters.partyId) return false;
    if (filters.salesRepId) {
      if (filters.salesRepId === 'UNASSIGNED') {
        if (row.salesRepId !== null) return false;
      } else if (row.salesRepId !== filters.salesRepId) {
        return false;
      }
    }
    if (filters.actorUserId && row.actorUserId !== filters.actorUserId) return false;
    if (filters.categoryGroup && row.categoryGroup !== filters.categoryGroup) return false;
    if (typeList.length > 0 && !typeList.includes(row.activityType)) return false;
    if (statusList.length > 0 && !statusList.includes(row.status)) return false;
    if (canSeeCost) {
      if (filters.currencyCode && row.currencyCode !== filters.currencyCode.toUpperCase()) return false;
      if (filters.amountMin !== undefined && Number.isFinite(filters.amountMin)) {
        if (row.amount === null || row.amount < filters.amountMin) return false;
      }
      if (filters.amountMax !== undefined && Number.isFinite(filters.amountMax)) {
        if (row.amount === null || row.amount > filters.amountMax) return false;
      }
    }
    if (!matchesKpi(row, filters.kpiFilter)) return false;
    if (filters.search && !matchesSearch(row, filters.search, canSeeCost)) return false;
    return true;
  });
}

function cmpIsoAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpIsoDesc(a: string, b: string): number {
  return b < a ? -1 : b > a ? 1 : 0;
}

function sortRows(rows: PartyAuditLogRow[], sortBy: PartyAuditSortBy = 'eventAtDesc', canSeeCost: boolean): PartyAuditLogRow[] {
  if (rows.length <= 1) return rows;
  const effectiveSort = !canSeeCost && (sortBy === 'amountDesc' || sortBy === 'amountAsc') ? 'eventAtDesc' : sortBy;
  return [...rows].sort((a, b) => {
    if (effectiveSort === 'eventAtAsc') return cmpIsoAsc(a.eventAt, b.eventAt);
    if (effectiveSort === 'amountDesc') return (b.amount ?? -1) - (a.amount ?? -1) || cmpIsoDesc(a.eventAt, b.eventAt);
    if (effectiveSort === 'amountAsc') return (a.amount ?? Number.MAX_SAFE_INTEGER) - (b.amount ?? Number.MAX_SAFE_INTEGER) || cmpIsoDesc(a.eventAt, b.eventAt);
    if (effectiveSort === 'partyNameAsc') return a.partyName.localeCompare(b.partyName, 'ar') || cmpIsoDesc(a.eventAt, b.eventAt);
    if (effectiveSort === 'activityTypeAsc') return a.activityLabelAr.localeCompare(b.activityLabelAr, 'ar') || cmpIsoDesc(a.eventAt, b.eventAt);
    return cmpIsoDesc(a.eventAt, b.eventAt);
  });
}

export function computeAuditSummary(rows: PartyAuditLogRow[], canSeeCost: boolean): PartyAuditSummary {
  const byCurrency = new Map<string, { currencyCode: string; totalAmount: number; count: number }>();
  let accountsCreated = 0;
  let financialOps = 0;
  let modifications = 0;
  let cancellations = 0;
  let deletionsAndDisabled = 0;

  for (const r of rows) {
    if (matchesKpi(r, 'accountsCreated')) accountsCreated++;
    if (matchesKpi(r, 'financialOps')) financialOps++;
    if (matchesKpi(r, 'modifications')) modifications++;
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
    modifications,
    cancellations,
    deletionsAndDisabled,
    currencyTotals: canSeeCost ? [...byCurrency.values()].sort((a, b) => a.currencyCode.localeCompare(b.currencyCode)) : [],
  };
}

function buildAuditFilterOptions(input: {
  scopedRows: PartyAuditLogRow[];
  partiesDb: Array<{ id: string; name: string; code: string | null; phone: string | null; is_active: boolean }>;
  salesRepsDb: Array<{ id: string; name: string }>;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
}): PartyAuditFilterOptions {
  const { scopedRows, partiesDb, salesRepsDb, filters, canSeeCost } = input;

  // Interlinked filtering: compute available activityTypes/statuses/actors/currencies after date/party/rep/category constraints
  const baseFiltered = filterRows(
    scopedRows,
    {
      period: filters.period,
      dateFrom: filters.dateFrom,
      dateTo: filters.dateTo,
      partyId: filters.partyId,
      salesRepId: filters.salesRepId,
      categoryGroup: filters.categoryGroup,
    },
    canSeeCost,
  );

  const partyMap = new Map<string, { id: string; name: string; code: string | null; phone: string | null; isActive: boolean }>();
  for (const p of partiesDb) {
    partyMap.set(p.id, { id: p.id, name: p.name, code: p.code, phone: p.phone, isActive: p.is_active });
  }
  for (const r of scopedRows) {
    if (r.partyId && !partyMap.has(r.partyId)) {
      partyMap.set(r.partyId, {
        id: r.partyId,
        name: `${r.partyName} (محذوف)`,
        code: r.partyCode,
        phone: r.partyPhone,
        isActive: false,
      });
    }
  }

  const actorMap = new Map<string, { id: string; name: string }>();
  const typeMap = new Map<string, { code: string; labelAr: string; categoryGroup: PartyAuditCategoryGroup; count: number }>();
  const statusMap = new Map<string, { code: string; labelAr: string; count: number }>();
  const currencySet = new Set<string>();

  for (const r of baseFiltered) {
    if (r.actorUserId && r.actorName && !actorMap.has(r.actorUserId)) {
      actorMap.set(r.actorUserId, { id: r.actorUserId, name: r.actorName });
    }
    const tp = typeMap.get(r.activityType) ?? {
      code: r.activityType,
      labelAr: r.activityLabelAr,
      categoryGroup: r.categoryGroup,
      count: 0,
    };
    tp.count += 1;
    typeMap.set(r.activityType, tp);

    const st = statusMap.get(r.status) ?? {
      code: r.status,
      labelAr: r.statusLabelAr,
      count: 0,
    };
    st.count += 1;
    statusMap.set(r.status, st);

    if (canSeeCost && r.currencyCode) currencySet.add(r.currencyCode);
  }

  return {
    parties: [...partyMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar')),
    salesReps: salesRepsDb,
    actors: [...actorMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar')),
    activityTypes: [...typeMap.values()].sort((a, b) => b.count - a.count || a.labelAr.localeCompare(b.labelAr, 'ar')),
    statuses: [...statusMap.values()].sort((a, b) => b.count - a.count),
    currencies: canSeeCost ? [...currencySet].sort() : [],
  };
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
  const { rows: rawRows, partiesDb, salesRepsDb } = await loadUnifiedPartyAuditRows(companyId, partyType, {
    partyIdFilter: filters.partyId,
    categoryGroup: filters.categoryGroup,
    withCatalogs: Boolean(includeFilters),
  });
  const scopedRows = canSeeCost ? rawRows : rawRows.map(redactRowForNonFinancialViewer);
  const filtered = filterRows(scopedRows, filters, canSeeCost);
  const sorted = sortRows(filtered, filters.sortBy ?? 'eventAtDesc', canSeeCost);
  const summary = computeAuditSummary(sorted, canSeeCost);

  const page = Math.max(1, Number(filters.page) || 1);
  const pageSize = forExport
    ? Math.max(1, Math.min(20000, sorted.length || 1))
    : Math.min(200, Math.max(1, Number(filters.pageSize) || 50));
  const offset = forExport ? 0 : (page - 1) * pageSize;
  const slice = sorted.slice(offset, offset + pageSize);

  return {
    rows: slice,
    total: sorted.length,
    page: forExport ? 1 : page,
    pageSize,
    summary,
    ...(includeFilters
      ? {
          filters: buildAuditFilterOptions({
            scopedRows,
            partiesDb,
            salesRepsDb,
            filters,
            canSeeCost,
          }),
        }
      : {}),
  };
}

export async function getPartyAuditSummary(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
}): Promise<PartyAuditSummary> {
  const { rows: rawRows } = await loadUnifiedPartyAuditRows(input.companyId, input.partyType, {
    partyIdFilter: input.filters.partyId,
    categoryGroup: input.filters.categoryGroup,
  });
  const scopedRows = input.canSeeCost ? rawRows : rawRows.map(redactRowForNonFinancialViewer);
  const filtered = filterRows(scopedRows, input.filters, input.canSeeCost);
  return computeAuditSummary(filtered, input.canSeeCost);
}

export async function getPartyAuditDetail(input: {
  companyId: string;
  partyType: PartyType;
  idOrKey: string;
  canSeeCost: boolean;
}): Promise<PartyAuditLogRow | null> {
  const { rows: rawRows } = await loadUnifiedPartyAuditRows(input.companyId, input.partyType);
  const found = rawRows.find((r) => r.eventKey === input.idOrKey || r.id === input.idOrKey);
  if (!found) return null;
  return input.canSeeCost ? found : redactRowForNonFinancialViewer(found);
}

export async function getPartyAuditFilterOptions(input: {
  companyId: string;
  partyType: PartyType;
  filters: PartyAuditQueryFilters;
  canSeeCost: boolean;
}): Promise<PartyAuditFilterOptions> {
  const { companyId, partyType, filters, canSeeCost } = input;
  const { rows: rawRows, partiesDb, salesRepsDb } = await loadUnifiedPartyAuditRows(companyId, partyType, {
    partyIdFilter: filters.partyId,
    categoryGroup: filters.categoryGroup,
    withCatalogs: true,
  });
  const scopedRows = canSeeCost ? rawRows : rawRows.map(redactRowForNonFinancialViewer);
  return buildAuditFilterOptions({
    scopedRows,
    partiesDb,
    salesRepsDb,
    filters,
    canSeeCost,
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
