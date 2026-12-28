/**
 * N-0244 — مصدر موحّد لمستند كشف الحساب (شاشة المشاركة + التصدير الجماعي):
 * نفس طلب الكشف من الخادم (بالفترة والعملة) + نفس القالب المعتمد (بلا نظام قوالب موازٍ) + ملخص الرسالة.
 * فلا يختلف رقم المعاينة عن رقم المرفق أو رقم التصدير الفردي/الجماعي.
 */
import {
  getCustomerStatement,
  getSupplierServiceInvoiceDetails,
  getSupplierStatement,
  type PartyStatementData,
} from '../api/partyStatementsApi';
import { loadCustomerSaleInvoiceDetails, loadSupplierPurchaseInvoices } from '../customerStatementInvoiceDetails';
import { buildTelegramCustomerAccountStatementHtml } from '../printing/telegramDocumentHtml';
import { renderSupplierAccountStatementPdfHtml } from '../pdfExport';
import { applyOperationalView, type StatementViewMode } from '../supplierStatementServiceDetail';
import { buildPendingChecksSummary, renderPendingChecksSummaryHtml } from './pendingChecksSummary';
import { arAccountingCreditSide, arAccountingDebitSide } from '../i18n/arTerminology';
import { buildStatementShareFileName, type StatementShareCurrencySummary } from './statementShareMessage';

export type StatementDocKind = 'customer' | 'supplier';

export interface StatementDocRequest {
  kind: StatementDocKind;
  partyId: string;
  fromDate: string;
  toDate: string;
  /** عملة الكشف الفعلية (كشف مستقل لكل عملة — بلا تحويل). */
  currency: string;
  /** للموردين: العرض الحالي/التفصيلي (نفس خيار شاشة الكشف). */
  viewMode?: StatementViewMode;
  /** نسخة بلا أي مبلغ (المفتاح يختلف فلا يُرسل مرفق بمبالغ بعد إخفائها). */
  hideAmounts?: boolean;
  /** اسم احتياطي للطرف إن لم يُعِد الخادم الاسم. */
  fallbackName?: string;
}

export interface StatementDocument {
  key: string;
  kind: StatementDocKind;
  partyId: string;
  partyCode: string | null;
  partyName: string;
  partyPhone: string | null;
  fromDate: string;
  toDate: string;
  currency: string;
  statement: PartyStatementData;
  html: string;
  fileName: string;
  summary: StatementShareCurrencySummary;
  rowCount: number;
}

/** مفتاح المرفق: طرف + فترة + عملة (+ وضع العرض) — يمنع إرسال مرفق قديم بعد تغيير أي منها. */
export function statementDocKey(r: Pick<StatementDocRequest, 'kind' | 'partyId' | 'fromDate' | 'toDate' | 'currency' | 'viewMode' | 'hideAmounts'>): string {
  return [r.kind, r.partyId, r.fromDate, r.toDate, String(r.currency).toUpperCase(), r.viewMode ?? 'current', r.hideAmounts ? 'no-amounts' : ''].join('|');
}

export async function loadPartyStatementDocument(req: StatementDocRequest): Promise<StatementDocument> {
  const currency = String(req.currency || '').toUpperCase();
  // N-0244: عملة الكشف الموحدة USD (تركيا/سوريا) تُحمّل بلا فلتر عملة ليستخدم الخادم التحويل المحاسبي المعتمد ويشمل جميع الحركات دون إسقاط.
  // أما EGP (مصر) فتُطلب بعملتها الأصلية.
  const params = currency === 'USD'
    ? { fromDate: req.fromDate, toDate: req.toDate }
    : { fromDate: req.fromDate, toDate: req.toDate, currency };
  const viewMode: StatementViewMode = req.viewMode ?? 'current';

  if (req.kind === 'customer') {
    const [res, details] = await Promise.all([
      getCustomerStatement(req.partyId, params),
      loadCustomerSaleInvoiceDetails(req.partyId, req.fromDate, req.toDate),
    ]);
    const st = res.data;
    const partyName = st.customer?.name || req.fallbackName || '';
    const pendingHtml = renderPendingChecksSummaryHtml(buildPendingChecksSummary(st, currency), { debit: arAccountingDebitSide(), credit: arAccountingCreditSide() });
    const html = buildTelegramCustomerAccountStatementHtml({
      customerName: partyName,
      customerPhone: st.customer?.phone ?? null,
      customerAddress: st.customer?.address ?? null,
      fromDate: req.fromDate,
      toDate: req.toDate,
      openingBalance: st.openingBalance,
      rows: st.rows,
      totals: st.totals,
      currency,
      currencyStripsHtml: pendingHtml || undefined,
      invoiceDetailsBySourceId: details.invoiceDetailsBySourceId,
      invoiceDetailsByDocumentNo: details.invoiceDetailsByDocumentNo,
      saleInvoices: details.invoices,
      hideAmounts: req.hideAmounts,
    });
    return finish(req, currency, viewMode, st, partyName, st.customer?.phone ?? null, html);
  }

  const [res, svcRes, purchaseInvoices] = await Promise.all([
    getSupplierStatement(req.partyId, params),
    getSupplierServiceInvoiceDetails(req.partyId, { toDate: req.toDate }).catch(() => null),
    loadSupplierPurchaseInvoices(req.partyId, req.fromDate, req.toDate),
  ]);
  const allSvc = svcRes?.data ?? [];
  const st = viewMode === 'current' ? applyOperationalView(res.data, allSvc) : res.data;
  const partyName = st.supplier?.name || req.fallbackName || '';
  const html = renderSupplierAccountStatementPdfHtml({
    supplierCompany: partyName,
    supplierName: null,
    supplierPhone: st.supplier?.phone ?? null,
    fromDate: req.fromDate,
    toDate: req.toDate,
    openingBalance: st.openingBalance,
    rows: st.rows,
    totals: st.totals,
    purchaseInvoices,
    serviceInvoices: allSvc.filter((iv) => iv.supplierInvoiceDate >= req.fromDate && iv.supplierInvoiceDate <= req.toDate),
    viewMode,
    currency,
    hideAmounts: req.hideAmounts,
  });
  return finish(req, currency, viewMode, st, partyName, st.supplier?.phone ?? null, html);
}

function finish(
  req: StatementDocRequest,
  currency: string,
  viewMode: StatementViewMode,
  st: PartyStatementData,
  partyName: string,
  partyPhone: string | null,
  html: string,
): StatementDocument {
  const base = buildStatementShareFileName(req.kind, partyName, req.fromDate, req.toDate, currency);
  const partyCode = (req.kind === 'customer' ? st.customer?.code : st.supplier?.code) ?? null;
  return {
    key: statementDocKey({ ...req, currency, viewMode }),
    kind: req.kind,
    partyId: req.partyId,
    partyCode,
    partyName,
    partyPhone,
    fromDate: req.fromDate,
    toDate: req.toDate,
    currency,
    statement: st,
    html,
    fileName: req.kind === 'supplier' && viewMode === 'detail' ? base.replace(/\.pdf$/i, '_تفصيلي.pdf') : base,
    summary: {
      currency,
      opening: st.openingBalance,
      debit: st.totals.debit,
      credit: st.totals.credit,
      closing: st.totals.closingBalance,
      pendingCheques: st.totals.pendingChecksTotal ?? 0,
    },
    rowCount: st.rows.length,
  };
}
