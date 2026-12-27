import { useWorkspaceTabActive } from '../../lib/workspace/tabContext';
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, CheckCircle2, ExternalLink, Eye, FileText, Loader2, ShieldCheck, X } from 'lucide-react';
import { fmtDateTime } from '../../lib/dateFormat';
import { canAccessRoute } from '../../lib/permissionNav';
import { canSeeFinanceUser } from '../../lib/priceAccess';
import type { AuthUser } from '../../lib/api/authApi';
import { getPartyAuditDetailApi, type PartyAuditLogRow, type PartyAuditSide } from '../../lib/api/partyLogsApi';

export const FIELD_LABELS_AR: Record<string, string> = {
  name: 'الاسم',
  code: 'الكود',
  phone: 'الهاتف',
  email: 'البريد الإلكتروني',
  address: 'العنوان',
  country: 'البلد',
  notes: 'الملاحظات',
  note: 'الملاحظة',
  isActive: 'حالة النشاط',
  isPrimary: 'الموقع الرئيسي',
  is_primary: 'الموقع الرئيسي',
  isProcessingParty: 'مورد مصنعية خارجية',
  salesRepId: 'معرّف المندوب',
  salesRepName: 'المندوب',
  telegramChatId: 'معرّف تيليغرام',
  telegramEnabled: 'تفعيل تيليغرام',
  telegramLabel: 'تسمية تيليغرام',
  documentStatus: 'حالة المستند',
  status: 'الحالة',
  pricingStatus: 'حالة التسعير',
  amountKind: 'تصنيف القيمة المالية',
  amount: 'المبلغ',
  total: 'الإجمالي',
  totalAmt: 'الإجمالي',
  totalAmount: 'إجمالي المستند',
  totalBefore: 'الإجمالي قبل التعديل',
  totalAfter: 'الإجمالي بعد التعديل',
  oldTotal: 'الإجمالي قبل التعديل',
  newTotal: 'الإجمالي بعد التعديل',
  nextTotal: 'الإجمالي الجديد',
  subtotal: 'المجموع الفرعي',
  nextSubtotal: 'المجموع الفرعي الجديد',
  discount: 'الحسم',
  discountAmount: 'قيمة الحسم',
  discountTotal: 'إجمالي الحسم',
  nextDiscount: 'الحسم الجديد',
  tax: 'الضريبة',
  taxTotal: 'إجمالي الضريبة',
  nextTax: 'الضريبة الجديدة',
  paidAmount: 'المبلغ المدفوع',
  paidAmt: 'المبلغ المدفوع',
  remainingAmount: 'المبلغ المتبقي',
  cancelAmt: 'المبلغ الملغى',
  obVoidAmt: 'مبلغ الرصيد الملغى',
  currencyCode: 'العملة',
  currency_code: 'العملة',
  currency: 'العملة',
  cur: 'العملة',
  nextCur: 'العملة الجديدة',
  exchangeRateToUsd: 'سعر الصرف للدولار',
  usdConverted: 'التحويل للدولار',
  convertToUsd: 'التحويل للدولار',
  unitPrice: 'سعر الوحدة',
  oldPrice: 'السعر قبل التعديل',
  newPrice: 'السعر بعد التعديل',
  quantity: 'الكمية',
  finalQty: 'الكمية النهائية',
  billableQty: 'الكمية المفوترة',
  totalQty: 'إجمالي الكمية',
  totalM: 'إجمالي الأمتار',
  totalKg: 'إجمالي الكيلوغرام',
  finalTotal: 'الإجمالي النهائي',
  length: 'الطول (م)',
  pricingUnit: 'وحدة التسعير',
  service: 'الخدمة',
  rolls: 'عدد الأتواب',
  lineNo: 'رقم السطر',
  lines: 'البنود',
  editedLines: 'البنود المعدّلة',
  creditLimit: 'السقف الائتماني',
  limit: 'السقف الائتماني',
  creditLimitCurrency: 'عملة السقف',
  expectedCollectionDate: 'تاريخ التحصيل المتوقع',
  promisedAmount: 'المبلغ الموعود',
  promised: 'المبلغ الموعود',
  promisedCurrency: 'عملة المبلغ الموعود',
  paymentMethod: 'طريقة الدفع',
  payment_method: 'طريقة الدفع',
  settlementType: 'آلية التسوية',
  cashboxId: 'الصندوق',
  checkNo: 'رقم الشيك',
  check_no: 'رقم الشيك',
  checkKind: 'نوع الشيك',
  replacementKind: 'نوع المعالجة',
  bankName: 'البنك',
  bank_name: 'البنك',
  dueDate: 'تاريخ الاستحقاق',
  due_date: 'تاريخ الاستحقاق',
  beneficiaryName: 'المستفيد',
  categoryIds: 'معرّفات التصنيفات',
  categoryNames: 'التصنيفات',
  categories: 'التصنيفات',
  reason: 'السبب',
  cancellationReason: 'سبب الإلغاء',
  description: 'الوصف',
  processDescription: 'وصف التجهيز',
  preparationTypeId: 'نوع التجهيز',
  invoiceNo: 'رقم الفاتورة',
  invoice_no: 'رقم الفاتورة',
  nextInvoiceNo: 'رقم الفاتورة الجديد',
  voucherNo: 'رقم السند',
  voucher_no: 'رقم السند',
  voucherType: 'نوع السند',
  voucher_type: 'نوع السند',
  returnNo: 'رقم المرتجع',
  return_no: 'رقم المرتجع',
  returnType: 'نوع المرتجع',
  discountNo: 'رقم الحسم',
  entryNo: 'رقم القيد',
  jobNo: 'رقم المهمة المصنعية',
  job_no: 'رقم المهمة المصنعية',
  slipNo: 'رقم الإرسالية',
  revisionNo: 'رقم المراجعة',
  supplierInvoiceNo: 'رقم فاتورة المورد',
  supplierOrderNo: 'رقم أمر المورد',
  supplierReceiptNo: 'رقم إيصال المورد',
  asOfDate: 'تاريخ الرصيد الافتتاحي',
  direction: 'الاتجاه',
  side: 'الجانب المحاسبي',
  kind: 'النوع',
  title: 'العنوان',
  locName: 'اسم الموقع',
  partyName: 'اسم الطرف',
  party_name: 'اسم الطرف',
  source: 'المصدر',
  sourceSupplierId: 'المورد المصدر',
  ownerUserId: 'الموظف المسؤول',
  purpose: 'الغرض',
  removed: 'تمت الإزالة',
  deleted: 'حذف الحساب',
  deletedSalesInvoices: 'فواتير مبيعات محذوفة',
  deletedVouchers: 'سندات محذوفة',
  deletedReturnInvoices: 'مرتجعات محذوفة',
  invoicesCreated: 'فواتير منشأة',
  journalEntriesCreated: 'قيود منشأة',
  openingBalancePosted: 'رصيد افتتاحي مرحّل',
  totalDebit: 'إجمالي المدين',
  totalCredit: 'إجمالي الدائن',
  computedBalance: 'الرصيد المحسوب',
  sheetBalance: 'رصيد الكشف',
  tolerancePct: 'نسبة السماحية %',
  pct: 'نسبة السماحية (%)',
  label: 'التسمية',
  fileName: 'اسم الملف',
  lineCount: 'عدد البنود',
};

export const VALUE_LABELS_AR: Record<string, string> = {
  PENDING_PRICING: 'بانتظار التسعير',
  PRICED: 'مسعّرة',
  UNSPECIFIED: 'غير محدد',
  NON_FINANCIAL: 'عملية غير مالية',
  REDACTED: 'محجوب بالصلاحية',
  DRAFT: 'مسودة',
  CONFIRMED: 'مؤكدة / معتمدة',
  POSTED: 'مرحّلة / معتمدة',
  ACTIVE: 'فعّالة',
  INACTIVE: 'معطّلة',
  PENDING: 'قيد المراجعة',
  CANCELLED: 'ملغاة',
  VOIDED: 'ملغاة نهائياً',
  VOID: 'ملغاة نهائياً',
  DELETED: 'محذوفة',
  DEBIT: 'مدين',
  CREDIT: 'دائن',
  RECEIPT: 'سند قبض',
  PAYMENT: 'سند دفع',
  CASH: 'نقدي',
  BANK_TRANSFER: 'تحويل بنكي',
  CHECK: 'شيك',
  SALES_RETURN: 'مرتجع مبيعات',
  PURCHASE_RETURN: 'مرتجع مشتريات',
  CREDIT_BALANCE: 'تخفيض ذمة / رصيد دائن',
  CASH_REFUND: 'رد نقدي',
  MIXED: 'مختلط',
  NO_FINANCIAL_EFFECT: 'بدون أثر مالي',
  RECEIVED: 'مستلم',
  DEPOSITED: 'مودَع بالبنك',
  CLEARED: 'محصَّل',
  RETURNED: 'مرتجع',
  ENDORSED: 'مظهَّر لمورد',
  IN_VAULT: 'في الحفظ',
  NORMAL: 'اعتيادي',
  OPENING: 'افتتاحي',
  REPLACE_CHECK: 'استبدال بشيك جديد',
  CASH_COLLECTION: 'تحصيل نقدي',
  WRITE_OFF: 'شطب / إعدام',
  METER: 'متر',
  YARD: 'ياردة',
  KG: 'كيلوغرام',
  TOOTH: 'سن',
  FIXED: 'مبلغ ثابت',
  MANUAL: 'يدوي',
  STATEMENT_IMPORT: 'استيراد كشف حساب',
  AVAILABLE: 'متاح',
  RESERVED: 'محجوز',
  SOLD: 'مباع',
};

export function translateAuditDiffKey(key: string): string {
  return FIELD_LABELS_AR[key] ?? key;
}

export function formatAuditDiffValue(val: unknown, fieldKey?: string): string {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'boolean') return val ? 'نعم / نشط' : 'لا / معطّل';
  if (typeof val === 'number' && (fieldKey === 'pct' || fieldKey === 'tolerancePct')) {
    return `${val}%`;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return 'فارغ';
    return val
      .map((item) => (typeof item === 'object' ? formatAuditDiffValue(item) : formatAuditDiffValue(item, fieldKey)))
      .join('، ');
  }
  if (typeof val === 'object') {
    return Object.entries(val as Record<string, unknown>)
      .map(([k, v]) => `${translateAuditDiffKey(k)}: ${formatAuditDiffValue(v, k)}`)
      .join(' | ');
  }
  const str = String(val).trim();
  if (!str) return '—';
  const upper = str.toUpperCase();
  if (VALUE_LABELS_AR[upper]) return VALUE_LABELS_AR[upper];
  if (VALUE_LABELS_AR[str]) return VALUE_LABELS_AR[str];
  return str;
}

function moneyFmt(n: number | null, currency: string | null): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const formatted = (Math.round(Number(n) * 100) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${formatted} ${currency}` : formatted;
}

interface PartyAuditDetailModalProps {
  open: boolean;
  side: PartyAuditSide;
  initialRow: PartyAuditLogRow | null;
  canSeeCost: boolean;
  me: AuthUser | null;
  onClose: () => void;
}

export const PartyAuditDetailModal: React.FC<PartyAuditDetailModalProps> = ({
  open,
  side,
  initialRow,
  canSeeCost,
  me,
  onClose,
}) => {
  const { t } = useTranslation('partiesLog');
  const navigate = useNavigate();
  const [row, setRow] = useState<PartyAuditLogRow | null>(initialRow);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setRow(initialRow);
    if (!open || !initialRow?.eventKey) return;
    let active = true;
    setLoading(true);
    void getPartyAuditDetailApi(side, initialRow.eventKey)
      .then((res) => {
        if (active && res.row) setRow(res.row);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, side, initialRow]);

  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!open) return;
    if (!tabActive) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose, tabActive]);

  if (!open || !row) return null;

  const beforeObj = row.before ?? {};
  const afterObj = row.after ?? {};
  const diffKeys = Array.from(new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)]));

  const targetBasePath = row.targetPath ? row.targetPath.split(/[?#]/)[0] : null;
  const statementRoute = side === 'customers' ? '/customers/statement' : '/suppliers/statement';
  const canOpenStatement =
    !row.partyDeleted &&
    canAccessRoute(me, statementRoute) &&
    canSeeFinanceUser(me, side);
  const statementHref = `${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(row.partyId)}`;
  const canOpenTarget = Boolean(
    row.targetPath &&
      targetBasePath &&
      !row.partyDeleted &&
      canAccessRoute(me, targetBasePath),
  );

  return (
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-900/55 p-3 backdrop-blur-xs"
      data-testid="audit-detail-modal"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 bg-[#4C3890] px-5 py-3.5 text-white">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/15">
              <Eye className="h-4 w-4 text-white" />
            </div>
            <div>
              <h3 className="text-base font-black">{t('modal.title')}</h3>
              <p className="text-xs text-white/80">{row.activityLabelAr}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {loading && <Loader2 className="h-4 w-4 animate-spin text-white/80" />}
            <button
              type="button"
              onClick={onClose}
              data-testid="audit-modal-close"
              className="rounded-lg p-1.5 text-white/80 transition hover:bg-white/15 hover:text-white"
              aria-label={t('actions.close')}
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-sm">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-bold text-slate-500">{t('modal.eventAt')}</div>
              <div className="mt-0.5 font-mono text-xs font-bold text-slate-900" dir="ltr">
                {fmtDateTime(row.eventAt)}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-bold text-slate-500">{t('modal.partyInfo')}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-bold text-slate-900">
                <span>{row.partyName}</span>
                {row.partyCode && (
                  <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-slate-600 ring-1 ring-slate-200">
                    {row.partyCode}
                  </span>
                )}
                {row.partyDeleted && (
                  <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-black text-rose-700">
                    {t('table.deletedTag')}
                  </span>
                )}
              </div>
              {row.partyPhone && (
                <div className="mt-0.5 text-xs text-slate-500" dir="ltr">
                  {row.partyPhone}
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-bold text-slate-500">{t('modal.operationType')}</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-[#4C3890]">{row.activityLabelAr}</span>
                <span className="rounded-full bg-slate-200/80 px-2 py-0.5 text-[10px] font-bold text-slate-700">
                  {row.categoryLabelAr}
                </span>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-bold text-slate-500">{t('modal.reference')}</div>
              <div className="mt-0.5 font-mono text-xs font-bold text-slate-900">
                {row.referenceNo || '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">{row.statusLabelAr}</div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-bold text-slate-500">{t('modal.actor')}</div>
              <div className="mt-0.5 font-bold text-slate-900">{row.actorName || t('table.systemActor')}</div>
              {row.approverName && (
                <div className="mt-0.5 flex items-center gap-1 text-[11px] text-emerald-700">
                  <CheckCircle2 className="h-3 w-3" />
                  <span>
                    {t('modal.approver')}: {row.approverName}
                  </span>
                </div>
              )}
            </div>

            {side === 'customers' && (
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-bold text-slate-500">{t('modal.salesRep')}</div>
                <div className="mt-0.5 font-bold text-slate-900">{row.salesRepName || '—'}</div>
              </div>
            )}
          </div>

          {canSeeCost && !row.financialRedacted && row.amountKind !== 'REDACTED' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
                <div className="text-[11px] font-bold text-[#4C3890]">{t('modal.amount')}</div>
                <div className="mt-0.5 text-base font-black text-slate-900">
                  {row.amountKind === 'PENDING_PRICING' ? (
                    <span className="inline-flex items-center gap-1.5 rounded-md border border-[#4C3890]/25 bg-white px-2 py-0.5 text-xs font-bold text-[#4C3890]">
                      {t('amountState.pendingPricing')}
                      {row.currencyCode && <span className="font-mono text-[10px] text-slate-500">({row.currencyCode})</span>}
                    </span>
                  ) : row.amountKind === 'NON_FINANCIAL' ? (
                    <span className="inline-flex rounded-md bg-slate-200/80 px-2 py-0.5 text-xs font-bold text-slate-700">
                      {t('amountState.nonFinancial')}
                    </span>
                  ) : row.amountKind === 'UNSPECIFIED' || row.amount === null ? (
                    <span className="inline-flex rounded-md bg-slate-200/80 px-2 py-0.5 text-xs font-medium text-slate-600">
                      {t('amountState.unspecified')}
                    </span>
                  ) : (
                    <span dir="ltr">{moneyFmt(row.amount, row.currencyCode)}</span>
                  )}
                </div>
              </div>
              <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
                <div className="text-[11px] font-bold text-[#4C3890]">{t('modal.financialDelta')}</div>
                <div
                  className={`mt-0.5 text-base font-black ${
                    row.financialDelta === null || row.financialDelta === 0
                      ? 'text-slate-700'
                      : row.financialDelta > 0
                        ? 'text-emerald-700'
                        : 'text-rose-700'
                  }`}
                  dir="ltr"
                >
                  {row.financialDelta === null
                    ? '—'
                    : `${row.financialDelta > 0 ? '+' : ''}${moneyFmt(row.financialDelta, row.currencyCode)}`}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs font-bold text-amber-800">
              <ShieldCheck className="h-4 w-4 shrink-0" />
              <span>{t('modal.financialHiddenNote')}</span>
            </div>
          )}

          <div className="rounded-xl border border-slate-200 bg-white p-3.5">
            <div className="text-xs font-black text-slate-700">{t('modal.description')}</div>
            <p className="mt-1 text-sm text-slate-800">{row.description}</p>
            {row.reason && (canSeeCost || !row.financialRedacted) && (
              <div className="mt-2 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-700">
                <strong className="text-slate-900">{t('modal.reason')}:</strong> {row.reason}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-xs font-black text-slate-700">
              {t('modal.diffTitle')}
            </div>
            {diffKeys.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-right text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50/60 text-slate-500">
                    <tr>
                      <th className="px-3.5 py-2 font-bold">{t('modal.fieldCol')}</th>
                      <th className="px-3.5 py-2 font-bold">{t('modal.beforeCol')}</th>
                      <th className="px-3.5 py-2 font-bold">{t('modal.afterCol')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {diffKeys.map((k) => {
                      const bVal = formatAuditDiffValue(beforeObj[k], k);
                      const aVal = formatAuditDiffValue(afterObj[k], k);
                      const changed = bVal !== aVal && Object.keys(beforeObj).length > 0 && Object.keys(afterObj).length > 0;
                      return (
                        <tr key={k} className={changed ? 'bg-amber-50/40' : ''}>
                          <td className="px-3.5 py-2 font-bold text-slate-700">{translateAuditDiffKey(k)}</td>
                          <td className="px-3.5 py-2 text-slate-600">{bVal}</td>
                          <td className={`px-3.5 py-2 ${changed ? 'font-bold text-[#4C3890]' : 'text-slate-800'}`}>
                            <span className="inline-flex items-center gap-1">
                              {changed && <ArrowLeft className="h-3 w-3 text-amber-600" />}
                              {aVal}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="px-4 py-4 text-center text-xs text-slate-500">{t('modal.noStructuredDiff')}</div>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {canOpenTarget && row.targetPath ? (
              <button
                type="button"
                data-testid="audit-open-source-btn"
                onClick={() => {
                  onClose();
                  navigate(row.targetPath!);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#4C3890] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#3d2d75]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('actions.openDocument')}
              </button>
            ) : row.targetPath && !row.partyDeleted ? (
              <span className="text-xs font-medium text-slate-500">{t('modal.noDocLinkPermission')}</span>
            ) : null}
            {canOpenStatement && (
              <button
                type="button"
                data-testid="audit-open-statement-btn"
                onClick={() => {
                  onClose();
                  navigate(statementHref);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#4C3890]/30 bg-white px-3 py-2 text-xs font-bold text-[#4C3890] transition hover:bg-[#f6f3fc]"
              >
                <FileText className="h-3.5 w-3.5" />
                {t('actions.openStatement')}
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 transition hover:bg-slate-100"
          >
            {t('actions.close')}
          </button>
        </div>
      </div>
    </div>
  );
};
