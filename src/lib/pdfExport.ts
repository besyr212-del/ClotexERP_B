import jsPDF from 'jspdf';
import html2canvas from 'html2canvas';
import { BRAND } from '../branding';
import { fmtDate } from './dateFormat';
import type { Invoice } from '../types';
import { flattenAccountStatementDisplayRows, isStatementPurchaseInvoiceRow } from './customerStatementInvoiceDetails';
import { buildCustomerStatementFileName, buildSupplierStatementFileName } from './printing/documentFileNames';
import { documentFooterStyles, renderDocumentFooterHtml } from './printing/renderDocumentFooter';
import { VOUCHER_A5_PDF_EXPORT_CSS, A5_CAPTURE_WIDTH_PX, prepareVoucherDocumentForCanvas } from './printing/renderVoucherA5';
import i18n from '../i18n/config';
import { AR_INVOICE_STATEMENT, arAccountingCreditSide, arAccountingDebitSide } from './i18n/arTerminology';
import { balanceSideLabel } from './statements/balanceSide';
import { statementTypeLabel } from './statements/rowLabel';
import { roundMoney2 } from './statements/moneyRound';
import type { ServiceInvoiceDetail } from './api/partyStatementsApi';
import { buildServiceDetailGroups, entryNoOf, pricingUnitLabel, summarizeServiceInvoices, type StatementViewMode } from './supplierStatementServiceDetail';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...options });
const arLocale = () => (i18n.language === 'ar' ? 'ar' : 'tr');

/** CLOTEX brand header reused across all PDF statements. */
const renderBrandHeaderHtml = (): string => `
  <div dir="rtl" style="text-align:center;margin:0 0 4px;font-family:Arial,sans-serif;">
    <div style="display:flex;align-items:center;justify-content:center;gap:10px;">
      <img src="${BRAND.logoInline}" alt="${BRAND.name}" style="height:203px;width:auto;object-fit:contain;" />
      <div style="display:none;line-height:1.05;">
        <div style="font-size:20px;font-weight:800;letter-spacing:0.5px;color:${BRAND.primaryColor};">${BRAND.name}</div>
        <div style="font-size:10px;letter-spacing:1.5px;color:${BRAND.primaryColorSoft};margin-top:4px;">${BRAND.tagline}</div>
      </div>
    </div>
    <div style="display:none;text-align:right;font-size:10px;font-weight:700;color:${BRAND.primaryColor};line-height:1.5;">
      <div style="font-size:11px;font-weight:800;">${BRAND.descriptionAr}</div>
      <div style="color:${BRAND.primaryColorSoft};font-weight:600;">${t('brandDescriptionSub')}</div>
    </div>
  </div>
`;

export interface FabricStatementItem {
  date: string;
  fabricName: string;
  fabricCode: string;
  rollsCount: number;
  quantity: number;
  unit: string;
  unitPrice: number;
  total: number;
  payments: number;
  remaining: number;
  invoiceRef: string;
}

export interface StatementTotals {
  itemCount: number;
  totalRolls: number;
  totalQuantity: number;
  totalAmount: number;
  totalPayments: number;
  totalRemaining: number;
}

export interface ExportData {
  customerName: string;
  customerPhone: string;
  customerAddress: string;
  fromDate: string;
  toDate: string;
  fabricItems: FabricStatementItem[];
  totals: StatementTotals;
  balance: {
    amount: number;
    type: string;
  };
  hideFinancialColumns?: boolean;
}

export interface SupplierStatementExportData {
  supplierName: string;
  supplierCompany: string;
  supplierPhone: string;
  fromDate: string;
  toDate: string;
  fabricItems: FabricStatementItem[];
  totals: StatementTotals;
  balance: {
    amount: number;
    type: string;
  };
  hideFinancialColumns?: boolean;
}

const PDF_CANVAS_SCALE = 1.35;
const PDF_JPEG_QUALITY = 0.78;
const PDF_SHARP_CANVAS_SCALE = 2;
const PDF_SHARP_JPEG_QUALITY = 0.92;

export type PdfExportOptions = {
  orientation?: 'portrait' | 'landscape';
  jpegQuality?: number;
  canvasScale?: number;
  containerWidth?: string;
  containerPadding?: string;
  pageFormat?: 'a4' | 'a5';
  /** ضغط المحتوى في صفحة A4 واحدة (طلبيات الحجز، كشف الفاتورة، …) */
  fitSinglePage?: boolean;
  /** هامش جانبي بالمليمتر عند التصدير — 0 لمستندات .page ذات هوامش مدمجة */
  pageMarginMm?: number;
};

/** تصدير PDF لمستندات A4 ذات تخطيط .page — يطابق معاينة الطباعة */
export const A4_FIXED_LAYOUT_PDF_OPTIONS: PdfExportOptions = {
  orientation: 'portrait',
  pageFormat: 'a4',
  containerWidth: '210mm',
  fitSinglePage: true,
  pageMarginMm: 0,
};

/** تصدير PDF لكشف الحساب (.stmt-page) — نفس HTML الطباعة، صفحات متعددة عند الحاجة */
export const ACCOUNT_STATEMENT_PDF_OPTIONS: PdfExportOptions = {
  orientation: 'portrait',
  pageFormat: 'a4',
  containerWidth: '210mm',
  pageMarginMm: 0,
  canvasScale: PDF_SHARP_CANVAS_SCALE,
  jpegQuality: PDF_SHARP_JPEG_QUALITY,
};

export function isAccountStatementHtml(html: string): boolean {
  return /class\s*=\s*["']stmt-page["']/.test(html);
}

/** تصدير PDF لسند قبض/صرف A5 (.page) — نفس HTML الطباعة، صفحة واحدة */
export const A5_VOUCHER_PDF_OPTIONS: PdfExportOptions = {
  orientation: 'portrait',
  pageFormat: 'a4',
  containerWidth: '210mm',
  fitSinglePage: true,
  pageMarginMm: 0,
  canvasScale: PDF_SHARP_CANVAS_SCALE,
  jpegQuality: PDF_SHARP_JPEG_QUALITY,
};

export function isVoucherA5Html(html: string): boolean {
  return /data-clotex-doc\s*=\s*["']voucher-a5["']/.test(html);
}

/** هوامش Electron صفرية — الهوامش مدمجة داخل HTML */
export const ELECTRON_A4_EMBEDDED_MARGINS = {
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
} as const;

export const ELECTRON_A5_EMBEDDED_MARGINS = { ...ELECTRON_A4_EMBEDDED_MARGINS } as const;

const appendHtml2CanvasCompatibilityStyle = (doc: Document) => {
  const style = doc.createElement('style');
  style.setAttribute('data-pdf-export-compat', 'true');
  style.textContent = `
    html,
    body {
      color: #000000 !important;
      background: #ffffff !important;
      background-color: #ffffff !important;
      color-scheme: light !important;
    }

    #pdf-export-container,
    #pdf-export-container * {
      color-scheme: light !important;
      box-shadow: none !important;
      text-shadow: none !important;
    }

    #pdf-export-container {
      color: #000000 !important;
      background: #ffffff !important;
      background-color: #ffffff !important;
    }

    #pdf-export-container td,
    #pdf-export-container th {
      overflow: visible !important;
      color: #000000 !important;
    }
  `;
  doc.head.appendChild(style);

  return () => {
    style.remove();
  };
};

const removeElement = (element: HTMLElement) => {
  if (element.parentElement) {
    element.parentElement.removeChild(element);
  }
};

const addCompressedImageToPDF = (
  pdf: jsPDF,
  imageData: string,
  x: number,
  y: number,
  width: number,
  height: number,
  format: 'JPEG' | 'PNG' = 'JPEG',
) => {
  if (format === 'PNG') {
    pdf.addImage(imageData, 'PNG', x, y, width, height);
    return;
  }
  pdf.addImage(imageData, 'JPEG', x, y, width, height, undefined, 'FAST');
};

const createPdfContainer = (width = '1200px') => {
  const container = document.createElement('div');
  container.id = 'pdf-export-container';
  container.style.position = 'absolute';
  container.style.left = '-9999px';
  container.style.top = '0';
  container.style.width = width;
  container.style.backgroundColor = '#ffffff';
  container.style.color = '#000000';
  container.style.padding = '20px';
  container.style.fontFamily = 'Arial, sans-serif';
  container.style.direction = 'rtl';
  return container;
};

const renderFabricStatementHtml = (options: {
  title: string;
  subtitle: string;
  partyLabel: string;
  partyName: string;
  detailLine: string;
  fromDate: string;
  toDate: string;
  items: FabricStatementItem[];
  totals: StatementTotals;
  balance: { amount: number; type: string };
  totalLabel: string;
  paymentsLabel: string;
  remainingLabel: string;
  hideFinancialColumns?: boolean;
  isSupplier?: boolean;
}) => {
  const isSupplier = Boolean(options.isSupplier);
  const balanceColor = isSupplier ? '#e11d48' : '#4f46e5';
  const balanceBgColor = isSupplier ? '#fff1f2' : '#e0e7ff';
  const privacyStyle = options.hideFinancialColumns ? `
    <style>
      .statement-summary-grid > div:nth-child(n + 4) {
        display: none !important;
      }
      .statement-items-table th:nth-child(n + 8),
      .statement-items-table td:nth-child(n + 8) {
        display: none !important;
      }
    </style>
  ` : '';
  const financialSummaryCards = options.hideFinancialColumns ? '' : `
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${options.totalLabel}</div>
        <div style="font-size: 24px; font-weight: bold; color: #22c55e;">${options.totals.totalAmount.toLocaleString(arLocale())}</div>
      </div>
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${options.paymentsLabel}</div>
        <div style="font-size: 24px; font-weight: bold; color: #10b981;">${options.totals.totalPayments.toLocaleString(arLocale())}</div>
      </div>
      <div style="background-color: ${balanceBgColor}; border: 2px solid ${balanceColor}; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: ${balanceColor}; margin-bottom: 4px; font-weight: bold;">${t('fabricStatement.balanceWithType', { type: options.balance.type })}</div>
        <div style="font-size: 24px; font-weight: bold; color: ${balanceColor};">${options.balance.amount.toLocaleString(arLocale())}</div>
      </div>
  `;
  const financialHeaderCells = options.hideFinancialColumns ? '' : `
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colUnitPrice')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1; color: #2563eb;">${t('fabricStatement.colTotal')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1; color: #10b981;">${options.paymentsLabel}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1; color: #dc2626;">${options.remainingLabel}</th>
  `;

  return `
    ${privacyStyle}
    ${renderBrandHeaderHtml()}
    <div style="text-align: right; margin-bottom: 20px;">
      <h1 style="margin: 0 0 10px 0; color: #0f172a; font-size: 28px;">${options.title}</h1>
      <p style="margin: 0; color: #64748b; font-size: 14px;">${options.subtitle}</p>
    </div>

    <div style="background-color: #f1f5f9; padding: 15px; border-radius: 8px; margin-bottom: 20px;">
      <div style="margin-bottom: 8px;">
        <strong style="color: #1e293b;">${options.partyLabel}:</strong> <span style="color: #475569;">${options.partyName}</span>
      </div>
      <div style="margin-bottom: 8px; color: #475569;">${options.detailLine}</div>
      <div style="margin-bottom: 8px;">
        <strong style="color: #1e293b;">${t('accountStatement.from')}</strong> <span style="color: #475569;">${options.fromDate}</span>
        <strong style="color: #1e293b;">${t('accountStatement.to')}</strong> <span style="color: #475569;">${options.toDate}</span>
      </div>
    </div>

    <div class="statement-summary-grid" style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 20px;">
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${t('fabricStatement.itemsCount')}</div>
        <div style="font-size: 24px; font-weight: bold; color: #4f46e5;">${options.totals.itemCount}</div>
      </div>
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${t('fabricStatement.totalRolls')}</div>
        <div style="font-size: 24px; font-weight: bold; color: #7c3aed;">${options.totals.totalRolls.toLocaleString(arLocale())}</div>
      </div>
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${t('fabricStatement.totalQuantities')}</div>
        <div style="font-size: 24px; font-weight: bold; color: #2563eb;">${options.totals.totalQuantity.toLocaleString(arLocale())}</div>
      </div>
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${options.totalLabel}</div>
        <div style="font-size: 24px; font-weight: bold; color: #22c55e;">${options.totals.totalAmount.toLocaleString(arLocale())}</div>
      </div>
      <div style="background-color: #ffffff; border: 1px solid #e2e8f0; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: #64748b; margin-bottom: 4px; font-weight: bold;">${options.paymentsLabel}</div>
        <div style="font-size: 24px; font-weight: bold; color: #10b981;">${options.totals.totalPayments.toLocaleString(arLocale())}</div>
      </div>
      <div style="background-color: ${balanceBgColor}; border: 2px solid ${balanceColor}; padding: 12px; border-radius: 8px; text-align: center;">
        <div style="font-size: 11px; color: ${balanceColor}; margin-bottom: 4px; font-weight: bold;">${t('fabricStatement.balanceWithType', { type: options.balance.type })}</div>
        <div style="font-size: 24px; font-weight: bold; color: ${balanceColor};">${options.balance.amount.toLocaleString(arLocale())}</div>
      </div>
    </div>

    <table class="statement-items-table" style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 12px;">
      <thead>
        <tr style="background-color: #1e293b; color: #ffffff;">
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('accountStatement.colDate')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colReference')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colMaterialName')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colMaterialCode')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colRollsCount')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colQuantityLength')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colUnit')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1;">${t('fabricStatement.colUnitPrice')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1; color: #2563eb;">${t('fabricStatement.colTotal')}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1; color: #10b981;">${options.paymentsLabel}</th>
          <th style="padding: 12px; text-align: center; border: 1px solid #cbd5e1; color: #dc2626;">${options.remainingLabel}</th>
        </tr>
      </thead>
      <tbody>
        ${options.items.map((item, idx) => `
          <tr style="background-color: ${idx % 2 === 0 ? '#f8fafc' : '#ffffff'};">
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.date}</td>
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.invoiceRef}</td>
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.fabricName}</td>
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.fabricCode}</td>
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1; font-weight: bold; color: #6d28d9;">${item.rollsCount.toLocaleString(arLocale())}</td>
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.quantity.toLocaleString(arLocale())}</td>
            <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.unit}</td>
            ${options.hideFinancialColumns ? '' : `
              <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1;">${item.unitPrice.toFixed(2)}</td>
              <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1; color: #2563eb; font-weight: bold;">${item.total.toLocaleString(arLocale())}</td>
              <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1; color: #10b981; font-weight: bold;">${item.payments.toLocaleString(arLocale())}</td>
              <td style="padding: 10px; text-align: center; border: 1px solid #cbd5e1; color: #dc2626; font-weight: bold;">${item.remaining.toLocaleString(arLocale())}</td>
            `}
          </tr>
        `).join('')}
      </tbody>
    </table>

    <div style="text-align: center; font-size: 11px; color: #94a3b8; margin-top: 20px; padding-top: 15px; border-top: 1px solid #e2e8f0;">
      <p style="margin: 0;font-weight:700;letter-spacing:2px;color:${BRAND.primaryColor};">${BRAND.name} — ${BRAND.tagline}</p>
      <p style="margin: 4px 0 0;">${t('fabricStatement.footerGeneratedBy', { descriptionAr: BRAND.descriptionAr })}</p>
      <p style="margin: 0; margin-top: 5px;">${fmtDate(new Date())}</p>
    </div>
  `;
};

export const renderCustomerStatementPdfHtml = (data: ExportData) =>
  renderFabricStatementHtml({
    title: t('fabricStatement.customerAccountStatement'),
    subtitle: BRAND.descriptionAr,
    partyLabel: t('fabricStatement.customerLabel'),
    partyName: data.customerName,
    detailLine: t('fabricStatement.customerDetailLine', { phone: data.customerPhone, address: data.customerAddress }),
    fromDate: data.fromDate,
    toDate: data.toDate,
    items: data.fabricItems,
    totals: data.totals,
    balance: data.balance,
    totalLabel: t('fabricStatement.customerTotalLabel'),
    paymentsLabel: t('fabricStatement.customerPaymentsLabel'),
    remainingLabel: t('fabricStatement.remainingLabel'),
    hideFinancialColumns: data.hideFinancialColumns
  });

export const renderSupplierStatementPdfHtml = (data: SupplierStatementExportData) =>
  renderFabricStatementHtml({
    title: t('fabricStatement.supplierAccountStatement'),
    subtitle: BRAND.descriptionAr,
    partyLabel: t('fabricStatement.supplierLabel'),
    partyName: data.supplierCompany,
    detailLine: t('fabricStatement.supplierDetailLine', { name: data.supplierName, phone: data.supplierPhone }),
    fromDate: data.fromDate,
    toDate: data.toDate,
    items: data.fabricItems,
    totals: data.totals,
    balance: data.balance,
    totalLabel: t('fabricStatement.supplierTotalLabel'),
    paymentsLabel: t('fabricStatement.supplierPaymentsLabel'),
    remainingLabel: t('fabricStatement.supplierRemainingLabel'),
    hideFinancialColumns: data.hideFinancialColumns,
    isSupplier: true,
  });

type AccountStatementRow = {
  date: string;
  typeLabel: string;
  documentNo: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
  currency: string;
  notes?: string | null;
  sourceId?: string;
  sourceType?: string;
  type?: string;
};

type AccountStatementInvoiceDetail = {
  fabricName: string;
  rollsCount: number;
  totalQuantity: number;
  unitPrice: number;
  moneyHidden?: boolean;
  totalAmount: number;
  unit?: 'meter' | 'kg';
  quantityLabel?: string;
  kgQuantity?: number;
};

type AccountStatementTotals = {
  debit: number;
  credit: number;
  closingBalance: number;
};

export interface StatementCurrencyPart { currency: string; openingBalance: number; rows: AccountStatementRow[]; totals: AccountStatementTotals }

function renderAccountStatementHtml(options: {
  title: string;
  subtitle: string;
  partyLabel: string;
  partyName: string;
  detailLine: string;
  fromDate: string;
  toDate: string;
  openingBalance: number;
  rows: AccountStatementRow[];
  totals: AccountStatementTotals;
  closingLabel: string;
  closingAmount: number;
  currency: string;
  invoiceDetailsBySourceId?: Record<string, AccountStatementInvoiceDetail[]>;
  invoiceDetailsByDocumentNo?: Record<string, AccountStatementInvoiceDetail[]>;
  saleInvoices?: Invoice[];
  /** TASK 010: HTML جاهز لقسم شرائط العملات — يُدرج بعد بطاقات الملخص. */
  currencyStripsHtml?: string;
  /** كشف المورد: فواتير المصنعية المرحّلة بتفاصيلها (نفس بيانات الشاشة) + وضع العرض المختار. */
  serviceInvoices?: ServiceInvoiceDetail[];
  viewMode?: StatementViewMode;
  /** بلا أي مبلغ: لا أسعار ولا مدين/دائن/رصيد ولا بيان حر قد يحمل مبلغاً. */
  hideAmounts?: boolean;
  /** «بدون تحويل»: جدول حركات مستقل لكل عملة برصيدها، بدل الجدول الموحّد. */
  byCurrency?: StatementCurrencyPart[];
  /** يحدّد جهة الرصيد (مدين/دائن) واتجاه الرصيد التراكمي. */
  partyKind: 'customer' | 'supplier';
}) {
  const hide = options.hideAmounts === true;
  /** جزء مالي من المستند: يختفي كاملاً عند إخفاء المبالغ. */
  const money = (html: string) => (hide ? '' : html);
  const columnCount = hide ? 6 : 11;
  const split = !hide && (options.byCurrency?.length ?? 0) > 1;
  const currencyParts: StatementCurrencyPart[] = split
    ? options.byCurrency!
    : [{ currency: options.currency, openingBalance: options.openingBalance, rows: options.rows, totals: options.totals }];
  /** الجدول الذي يُبنى الآن. */
  let part = currencyParts[0];
  // ── Helpers ──────────────────────────────────────────────────────────────
  const fmt = (n: number) =>
    Number.isFinite(n) ? roundMoney2(n).toLocaleString(arLocale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00';
  const safeText = (v: unknown) =>
    String(v ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');

  // ── Palette ───────────────────────────────────────────────────────────────
  const NAVY   = BRAND.primaryColor;
  const GREEN  = '#15803d';
  const RED    = '#b91c1c';
  const BLUE   = '#1d4ed8';
  const DASH   = '—';

  // ── Parse detailLine → phone / address ───────────────────────────────────
  const [phonePart = '', addressPart = ''] = options.detailLine.split(' | ');

  let totalFabricAmount = 0;
  // إجمالي بنود الفواتير لكل عملة أصلية على حدة — لا يُجمع الجنيه مع الدولار.
  const fabricTotalsByCurrency = new Map<string, number>();
  let totalFabricLength = 0;
  let totalFabricKg = 0;
  let totalFabricRolls = 0;

  /** الرصيد بقيمته المطلقة وجهته بالكلمات؛ وdata-value يبقيه رقماً بإشارته في Excel. */
  const balanceText = (n: number) => `${fmt(Math.abs(n))} <span style="font-size:8px;font-weight:600;">${safeText(balanceSideLabel(options.partyKind, n))}</span>`;
  const balanceTd = (n: number, extra: string) => td(balanceText(n), extra).replace('<td ', `<td data-value="${roundMoney2(n)}" `);
  const td = (content: string, extra = '') =>
    `<td style="padding:7px 6px;border:1px solid #e5e7eb;text-align:center;font-size:10px;vertical-align:middle;color:#000000;${extra}">${content}</td>`;

  const renderDataRow = (
    evBg: string,
    cols: {
      date: string;
      docNo: string;
      typeLabel: string;
      detailText?: string;
      fabric: AccountStatementInvoiceDetail | null;
      /** عملة الفاتورة الأصلية للسعر والإجمالي (لا عملة عرض الكشف). */
      currency?: string;
      debit: number | null;
      credit: number | null;
      balance: number | null;
    },
    emphasize = false,
  ) => {
    const rowEmphasis = emphasize ? `color:${RED};font-weight:800;` : '';
    const detailCell = cols.fabric
      ? safeText(cols.fabric.fabricName)
      : cols.detailText && !hide
        ? safeText(cols.detailText)
        : DASH;
    return `<tr style="background:${evBg};${emphasize ? `color:${RED};` : ''}">
    ${td(cols.date, `white-space:nowrap;${rowEmphasis}`)}
    ${td(cols.docNo, `font-family:monospace;font-size:9.5px;font-weight:600;${rowEmphasis}`)}
    ${td(cols.typeLabel, rowEmphasis)}
    ${td(detailCell, rowEmphasis)}
    ${td(cols.fabric ? cols.fabric.rollsCount.toLocaleString(arLocale()) : DASH, rowEmphasis)}
    ${td(cols.fabric ? (cols.fabric.quantityLabel ?? `${fmt(cols.fabric.totalQuantity)}${cols.fabric.unit === 'kg' ? ' كغ' : ''}`) : DASH, rowEmphasis)}
    ${money([
      td(cols.fabric ? (cols.fabric.quantityLabel || cols.fabric.moneyHidden ? DASH : `${fmt(cols.fabric.unitPrice)}${cols.fabric.unit === 'kg' ? ' / كغ' : ''} <span style="font-size:8px;color:#64748b;">${safeText(cols.currency || part.currency)}</span>`) : DASH, rowEmphasis),
      td(cols.fabric && !cols.fabric.moneyHidden ? `${safeText(cols.currency || part.currency)} ${fmt(cols.fabric.totalAmount)}` : DASH, `font-weight:600;${rowEmphasis}`),
      td(cols.debit != null && cols.debit > 0 ? fmt(cols.debit) : DASH, emphasize ? rowEmphasis : `color:${GREEN};font-weight:700;`),
      td(cols.credit != null && cols.credit > 0 ? fmt(cols.credit) : DASH, emphasize ? rowEmphasis : `color:${RED};font-weight:700;`),
      cols.balance != null ? balanceTd(cols.balance, emphasize ? rowEmphasis : `color:${BLUE};font-weight:700;`) : td(DASH, rowEmphasis),
    ].join(''))}
  </tr>`;
  };

  let svcSectionHtml = '';
  const renderTable = () => {
    totalFabricAmount = 0; totalFabricLength = 0; totalFabricKg = 0; totalFabricRolls = 0;
    fabricTotalsByCurrency.clear();
    const bodyHtml = (() => {
    if (part.rows.length === 0) {
      return `<tr>
        <td colspan="${columnCount}" style="padding:20px;text-align:center;color:#64748b;border:1px solid #e2e8f0;">
          ${t('accountStatement.noMovementsInPeriod')}
        </td>
      </tr>`;
    }

    const displayRows = flattenAccountStatementDisplayRows({
      rows: part.rows,
      openingBalance: part.openingBalance,
      saleInvoices: options.saleInvoices,
      invoiceDetailsBySourceId: options.invoiceDetailsBySourceId,
      invoiceDetailsByDocumentNo: options.invoiceDetailsByDocumentNo,
      ...(options.partyKind === 'supplier' ? { isInvoiceRow: isStatementPurchaseInvoiceRow, defaultTypeLabel: 'فاتورة شراء', creditPositive: true } : {}),
    });

    const parts: string[] = [];
    // ── مصنعيات المورد: صف لكل فاتورة (رقمها الفعلي/الاستلام/مرجع المصبغة) + بنودها بالعرض التفصيلي ──
    const svcMap = new Map<string, ServiceInvoiceDetail>();
    for (const iv of options.serviceInvoices ?? []) if (iv.entryNo) svcMap.set(iv.entryNo, iv);
    const svcSum = summarizeServiceInvoices(Array.from(svcMap.values()).filter((iv) => part.rows.some((r) => entryNoOf(r) === iv.entryNo)));
    const svcRowInfo = new Map(svcSum.rows.map((r) => [r.invoice.invoiceId, r]));
    const small = (s: string) => `<br/><span style="font-size:8.5px;color:#475569;font-weight:500;">${s}</span>`;
    const renderServiceRows = (evBg: string, row: { date: string; documentNo: string; entryNo?: string; typeLabel: string; debit: number; credit: number; balance: number }, inv: ServiceInvoiceDetail) => {
      const info = svcRowInfo.get(inv.invoiceId)!;
      const cur = safeText(inv.currency);
      const refs = [
        `<b>${safeText(inv.invoiceNo)}</b>`,
        info.receipts.length ? small(`استلام: ${safeText(info.receipts.join('، '))}`) : '',
        small(`مرجع المورد: ${safeText(inv.supplierInvoiceNo)}`),
        info.papers.filter((p) => p !== inv.supplierInvoiceNo).length ? small(`مصبغة: ${safeText(info.papers.filter((p) => p !== inv.supplierInvoiceNo).join('، '))}`) : '',
        small(`قيد: ${safeText(entryNoOf(row))}`),
        (inv.revisionNo ?? 0) > 0 ? small(hide ? `<b>معدّلة × ${inv.revisionNo}</b>` : `<b>معدّلة × ${inv.revisionNo}</b> — القيمة الحالية ${cur} ${fmt(inv.total)}${options.viewMode === 'detail' ? ' (التسويات سطور مستقلة أدناه)' : ''}`) : '',
        !hide && (inv.laterAdjustments ?? 0) !== 0 ? small(`تسويات لاحقة بعد نهاية الفترة (${fmt(inv.laterAdjustments!)}) غير محتسبة هنا`) : '',
      ].join('');
      const fabricCell = (info.fabrics.length ? safeText(info.fabrics.join('، ')) : DASH) + (info.designs.length ? small(`دسان: ${safeText(info.designs.join('، '))}`) : '');
      const priceCell = info.singlePrice != null ? `${fmt(info.singlePrice)} <span style="font-size:8px;color:#64748b;">${cur}</span>` : 'متعدد';
      totalFabricRolls += info.rolls; totalFabricLength += info.meters; totalFabricAmount += inv.subtotal;
      fabricTotalsByCurrency.set(inv.currency.toUpperCase(), (fabricTotalsByCurrency.get(inv.currency.toUpperCase()) ?? 0) + inv.subtotal);
      const html: string[] = [`<tr style="background:${evBg};">
        ${td(safeText(row.date), 'white-space:nowrap;')}
        ${td(refs, 'font-family:monospace;font-size:9.5px;')}
        ${td(safeText(statementTypeLabel(row.typeLabel, hide)))}
        ${td(fabricCell)}
        ${td(info.rolls > 0 ? info.rolls.toLocaleString(arLocale()) : DASH)}
        ${td(info.meters > 0 ? fmt(info.meters) : DASH)}
        ${money([
          td(priceCell),
          td(`${cur} ${fmt(inv.subtotal)}`, 'font-weight:600;'),
          td(row.debit > 0 ? fmt(row.debit) : DASH, `color:${GREEN};font-weight:700;`),
          td(row.credit > 0 ? fmt(row.credit) : DASH, `color:${RED};font-weight:700;`),
          balanceTd(row.balance, `color:${BLUE};font-weight:700;`),
        ].join(''))}
      </tr>`];
      if (options.viewMode === 'detail') {
        for (const l of inv.lines) {
          const lc = safeText(l.currency ?? inv.currency);
          const desc = [l.fabricName ?? '—', l.designCode || l.internalCode ? `دسان ${l.designCode || l.internalCode}` : '', l.colors ? `لون ${l.colors}${l.colorCodes ? ` (${l.colorCodes})` : ''}` : ''].filter(Boolean).map(safeText).join(' — ');
          html.push(`<tr style="background:#eef2ff;">
            ${td('', 'border-top:none;')}
            ${td(`${safeText(l.jobNo)}${l.dyePaperNo ? ` · ${safeText(l.dyePaperNo)}` : ''}`, 'font-family:monospace;font-size:9px;')}
            ${td(safeText(l.service), 'font-weight:700;')}
            ${td(desc, 'text-align:right;')}
            ${td(l.rolls > 0 ? l.rolls.toLocaleString(arLocale()) : DASH)}
            ${td(`${fmt(l.qty)} ${pricingUnitLabel(l.pricingUnit)}`)}
            ${money([
              td(`${fmt(l.unitPrice)} <span style="font-size:8px;color:#64748b;">${lc}</span>`),
              td(`${lc} ${fmt(l.total)}`, 'font-weight:600;'),
              td(DASH), td(DASH), td(DASH),
            ].join(''))}
          </tr>`);
        }
      }
      if (!hide && (inv.discountAmount > 0 || inv.taxAmount > 0)) {
        html.push(`<tr style="background:#f1f5f9;"><td colspan="11" style="padding:5px 8px;border:1px solid #e5e7eb;font-size:9.5px;text-align:right;">
          إجمالي المصنعية: <b>${cur} ${fmt(inv.subtotal)}</b>
          ${inv.discountAmount > 0 ? ` — الحسم: <b>${fmt(inv.discountAmount)}</b>` : ''}
          ${inv.taxAmount > 0 ? ` — الضريبة: <b>${fmt(inv.taxAmount)}</b>` : ''}
          — صافي المستحق: <b>${cur} ${fmt(inv.total)}</b></td></tr>`);
      }
      return html.join('');
    };
    displayRows.forEach((row, displayIdx) => {
      const svcInv = row.type === 'SUPPLIER_JOURNAL' ? svcMap.get(entryNoOf(row)) : undefined;
      if (svcInv && svcRowInfo.has(svcInv.invoiceId)) {
        parts.push(renderServiceRows(displayIdx % 2 === 0 ? '#ffffff' : '#f8fafc', row, svcInv));
        return;
      }
      if (row.fabric) {
        if (!row.fabric.moneyHidden) {
          totalFabricAmount += row.fabric.totalAmount;
          const rowCur = (row.currency || part.currency || 'USD').trim().toUpperCase();
          fabricTotalsByCurrency.set(rowCur, (fabricTotalsByCurrency.get(rowCur) ?? 0) + row.fabric.totalAmount);
        }
        // الكيلو لا يُجمع مع الأمتار
        if (row.fabric.unit === 'kg') totalFabricKg += row.fabric.totalQuantity;
        else { totalFabricLength += row.fabric.totalQuantity; totalFabricKg += row.fabric.kgQuantity ?? 0; }
        totalFabricRolls += row.fabric.rollsCount;
      }
      const evBg = row.isCustomerDiscount
        ? '#fef2f2'
        : displayIdx % 2 === 0
          ? '#ffffff'
          : '#f8fafc';
      parts.push(
        renderDataRow(evBg, {
          date: safeText(row.date),
          docNo: safeText(row.documentNo),
          typeLabel: safeText(statementTypeLabel(row.typeLabel, hide)),
          detailText: row.detailText ? safeText(row.detailText) : undefined,
          fabric: row.fabric,
          currency: row.currency,
          debit: row.debit,
          credit: row.credit,
          balance: row.balance,
        }, row.isCustomerDiscount === true),
      );
    });

    if (svcSum.invoiceCount > 0) {
      const sc = safeText(svcSum.currency);
      const cells: Array<[string, string]> = [
        ['عدد فواتير المصنعية', svcSum.invoiceCount.toLocaleString(arLocale())],
        ['إجمالي الأتواب الفعلية', svcSum.rolls.toLocaleString(arLocale())],
        ['إجمالي الأمتار الفعلية', fmt(svcSum.meters)],
        ...(hide ? [] : [['إجمالي المصنعيات', `${sc} ${fmt(svcSum.subtotal)}`] as [string, string]]),
        ...(!hide && svcSum.discount > 0 ? [['الحسم', `${sc} ${fmt(svcSum.discount)}`] as [string, string]] : []),
        ...(!hide && svcSum.tax > 0 ? [['الضريبة', `${sc} ${fmt(svcSum.tax)}`] as [string, string]] : []),
        ...(!hide && (svcSum.discount > 0 || svcSum.tax > 0) ? [['صافي المصنعيات', `${sc} ${fmt(svcSum.net)}`] as [string, string]] : []),
      ];
      const groups = options.viewMode === 'detail' ? buildServiceDetailGroups(Array.from(svcRowInfo.values()).map((r) => r.invoice)) : [];
      svcSectionHtml += `
  <div style="margin-top:10px;page-break-inside:avoid;">
    <div style="font-size:11px;font-weight:800;color:${NAVY};margin-bottom:4px;">ملخص المصنعيات</div>
    <table style="width:100%;border-collapse:collapse;font-size:10px;">
      <thead><tr style="background:#e2e8f0;">${cells.map(([l]) => `<th style="padding:6px 4px;border:1px solid #64748b;font-size:9.5px;color:#000;">${l}</th>`).join('')}</tr></thead>
      <tbody><tr>${cells.map(([, v]) => td(v, 'font-weight:800;font-size:11px;')).join('')}</tr></tbody>
    </table>
    <div style="font-size:8.5px;color:#64748b;margin-top:3px;">الأتواب والأمتار الفعلية تُحسب مرة واحدة لكل استلام وخامة ولا تتضاعف بتعدد الخدمات.</div>
    ${groups.length ? `
    <div style="font-size:11px;font-weight:800;color:${NAVY};margin:10px 0 4px;">تفصيل المصنعيات حسب الخامة والدسان واللون والخدمة</div>
    <table style="width:100%;border-collapse:collapse;font-size:10px;">
      <thead><tr style="background:#e2e8f0;">${['الخامة', 'الدسان', 'اللون', 'الأتواب (فعلي)', 'الأمتار (فعلي)', 'الخدمة', 'الكمية المحتسبة', ...(hide ? [] : ['الإجمالي'])].map((h) => `<th style="padding:6px 4px;border:1px solid #64748b;font-size:9.5px;color:#000;">${h}</th>`).join('')}</tr></thead>
      <tbody>${groups.map((g) => g.services.map((sv, i) => `<tr>
        ${i === 0 ? `${td(safeText(g.fabric), `font-weight:700;`).replace('<td ', `<td rowspan="${g.services.length}" `)}${td(safeText(g.design) || DASH).replace('<td ', `<td rowspan="${g.services.length}" `)}${td(safeText(g.colors) || DASH).replace('<td ', `<td rowspan="${g.services.length}" `)}${td(g.rolls.toLocaleString(arLocale())).replace('<td ', `<td rowspan="${g.services.length}" `)}${td(fmt(g.meters)).replace('<td ', `<td rowspan="${g.services.length}" `)}` : ''}
        ${td(safeText(sv.service), 'font-weight:700;')}${td(`${fmt(sv.qty)} ${safeText(sv.unit)}`)}${money(td(`${safeText(sv.currency)} ${fmt(sv.total)}`, 'font-weight:600;'))}
      </tr>`).join('')).join('')}</tbody>
    </table>` : ''}
  </div>`;
    }

    return parts.join('');
  })();

    return `${split ? `<div style="margin:10px 0 4px;font-size:12px;font-weight:800;color:${NAVY};">${t('accountStatement.financialMovements')} — ${safeText(part.currency)}</div>` : ''}<table>
    <colgroup>
      <col style="width:7%">  <!-- التاريخ -->
      <col style="width:10%">  <!-- رقم الفاتورة -->
      <col style="width:19%">  <!-- البيان -->
      <col style="width:9%">  <!-- الخامة -->
      <col style="width:5%">  <!-- عدد -->
      <col style="width:6%">  <!-- إجمالي الأطوال -->
      ${money(`<col style="width:6%">  <!-- السعر -->
      <col style="width:10%"> <!-- إجمالي المبلغ -->
      <col style="width:9%">  <!-- مدين -->
      <col style="width:9%">  <!-- دائن -->
      <col style="width:10%"> <!-- الرصيد -->`)}
    </colgroup>
    <thead>
      <tr>
        <th>${AR_INVOICE_STATEMENT.date}</th>
        <th>${t('accountStatement.colInvoiceNo')}</th>
        <th>${t('accountStatement.colDescription')}</th>
        <th>${t('accountStatement.colMaterial')}</th>
        <th>${i18n.t('accountStatement.colRollsCount', { ns: 'terminology' })}</th>
        <th>${i18n.t('accountStatement.colTotalLengths', { ns: 'terminology' })}</th>
        ${money(`<th>${i18n.t('accountStatement.colPrice', { ns: 'terminology' })}</th>
        <th>${t('accountStatement.colTotalAmount')}</th>
        <th class="th-green">${i18n.t('accountStatement.colDebit', { ns: 'terminology', currency: safeText(String(part.currency || '').trim() || part.rows.find((r) => String(r.currency || '').trim())?.currency?.trim() || 'USD') })}</th>
        <th class="th-red">${i18n.t('accountStatement.colCredit', { ns: 'terminology', currency: safeText(String(part.currency || '').trim() || part.rows.find((r) => String(r.currency || '').trim())?.currency?.trim() || 'USD') })}</th>
        <th class="th-blue">${i18n.t('accountStatement.colBalance', { ns: 'terminology', currency: safeText(String(part.currency || '').trim() || part.rows.find((r) => String(r.currency || '').trim())?.currency?.trim() || 'USD') })}</th>`)}
      </tr>
    </thead>
    <tbody>
      ${bodyHtml}
    </tbody>
    <tfoot>
      <tr>
        <td colspan="4" style="text-align:right;padding-right:10px;">${AR_INVOICE_STATEMENT.total}</td>
        <td>${totalFabricRolls > 0 ? totalFabricRolls.toLocaleString(arLocale()) : DASH}</td>
        <td class="tf-green">${totalFabricKg > 0 ? [totalFabricLength > 0 ? `${fmt(totalFabricLength)} م` : '', `${fmt(totalFabricKg)} كغ`].filter(Boolean).join(' + ') : fmt(totalFabricLength)}</td>
        ${money(`<td></td>
        <td class="tf-green">${
          fabricTotalsByCurrency.size === 0
            ? DASH
            : Array.from(fabricTotalsByCurrency.entries())
                .map(([cur, total]) => `${safeText(cur)} ${fmt(total)}`)
                .join('<br/>')
        }</td>
        <td class="tf-green">${fmt(part.totals.debit)}</td>
        <td class="tf-red">${fmt(part.totals.credit)}</td>
        <td class="tf-blue" data-value="${roundMoney2(part.totals.closingBalance)}">${balanceText(part.totals.closingBalance)}</td>`)}
      </tr>
    </tfoot>
  </table>`;
  };
  const tablesHtml = currencyParts.map((current) => { part = current; return renderTable(); }).join('');

  // ── Render ────────────────────────────────────────────────────────────────
  return `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
<meta charset="UTF-8">
<style>
  @page { size: A4 portrait; margin: 6mm 5mm 0; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    font-family: Tahoma, "Segoe UI", "Arabic Typesetting", Arial, sans-serif;
    background: #fff;
    color: #0f172a;
    direction: rtl;
    unicode-bidi: isolate;
    min-height: 100%;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .ar {
    direction: rtl;
    unicode-bidi: isolate;
    letter-spacing: normal;
    word-spacing: normal;
  }

  .stmt-page {
    min-height: 100vh;
    display: flex;
    flex-direction: column;
    padding: 0 2mm 0;
  }
  .stmt-body { flex: 1 1 auto; }

  /* ── Header ─────────────────────────────────────────── */
  .hdr { display: grid; grid-template-columns: 1fr 1.8fr 1fr; gap: 10px; align-items: start; margin-bottom: 10px; }

  .hdr-box {
    border: 1.5px solid #cbd5e1; border-radius: 10px; padding: 10px 12px;
    background: #f8fafc; font-size: 12px;
  }
  .hdr-box-label { font-size: 11px; color: #64748b; font-weight: 600; margin-bottom: 5px; display: flex; align-items: center; gap: 5px; }
  .hdr-box-val   { font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 2px; }
  .hdr-box-sub   { font-size: 11px; color: #475569; margin-top: 2px; }

  .hdr-center { text-align: center; padding: 0; }
  .hdr-center .logo { height: 101px; width: auto; object-fit: contain; display: block; margin: 0 auto 2px; }
  .hdr-center h1 { font-size: 20px; font-weight: 800; color: ${NAVY}; margin: 0; }
  .hdr-center .sub { font-size: 12px; color: #475569; margin-top: 2px; }
  .hdr-center .divider { width: 50px; height: 2px; background: ${NAVY}; margin: 4px auto; border-radius: 2px; }

  /* ── Summary cards ───────────────────────────────────── */
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 10px; }

  .card { border-radius: 10px; padding: 10px 12px; border: 1.5px solid; }
  .card-icon { font-size: 16px; margin-bottom: 4px; line-height: 1; }
  .card-label { font-size: 10.5px; font-weight: 600; margin-bottom: 3px; }
  .card-amount { font-size: 14px; font-weight: 800; }

  .card-navy { background: ${NAVY}; border-color: ${NAVY}; color: #fff; }
  .card-navy .card-label  { color: #cbd5e1; }
  .card-navy .card-amount { color: #fff; }

  .card-green { background: #f0fdf4; border-color: ${GREEN}; }
  .card-green .card-label  { color: #166534; }
  .card-green .card-amount { color: ${GREEN}; }

  .card-red { background: #fff5f5; border-color: ${RED}; }
  .card-red .card-label  { color: #991b1b; }
  .card-red .card-amount { color: ${RED}; }

  .card-blue { background: #eff6ff; border-color: ${BLUE}; }
  .card-blue .card-label  { color: #1e40af; }
  .card-blue .card-amount { color: ${BLUE}; }

  /* ── Table ───────────────────────────────────────────── */
  table { width: 100%; border-collapse: collapse; font-size: 10px; }
  tbody td { color: #000000; }
  thead tr { background: #e2e8f0; color: #000000; }
  thead th {
    padding: 8px 5px; border: 1px solid #64748b; font-weight: 800;
    font-size: 10px; text-align: center; white-space: nowrap; color: #000000;
  }
  thead th.th-green { color: #14532d; }
  thead th.th-red   { color: #7f1d1d; }
  thead th.th-blue  { color: #1e3a8a; }

  tfoot tr { background: #e2e8f0; color: #000000; }
  tfoot td {
    padding: 8px 5px; border: 1px solid #64748b; font-weight: 800;
    font-size: 10px; text-align: center; color: #000000;
  }
  tfoot td.tf-green { color: #14532d; }
  tfoot td.tf-red   { color: #7f1d1d; }
  tfoot td.tf-blue  { color: #1e3a8a; }

  /* ── Signatures ──────────────────────────────────────── */
  .sigs {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;
    margin-top: 14px; margin-bottom: 10px;
  }
  .sig-box {
    border: 1.5px solid #cbd5e1; border-radius: 8px;
    padding: 12px 14px 14px; min-height: 96px;
  }
  .sig-label {
    font-size: 11px; font-weight: 700; color: #1e293b;
    margin-bottom: 8px; display: flex; align-items: center; gap: 5px;
  }
  .sig-row {
    display: flex; align-items: flex-end; gap: 10px;
    margin-top: 12px;
  }
  .sig-row:first-of-type { margin-top: 0; }
  .sig-key {
    flex: 0 0 auto; font-size: 10.5px; font-weight: 600;
    color: #475569; white-space: nowrap; padding-bottom: 5px;
  }
  .sig-write {
    flex: 1 1 auto; min-width: 0;
    border-bottom: 1.5px solid #64748b;
  }
  .sig-write--name { min-height: 20px; margin-bottom: 2px; }
  .sig-write--sign { min-height: 28px; }
  .sig-notes-space { min-height: 58px; margin-top: 4px; }

  ${documentFooterStyles(NAVY)}

  @media print {
    @page { size: A4 portrait; margin: 6mm 5mm 0; }
    html, body { margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .stmt-page { min-height: auto; padding: 0; }
    .card, .card-navy, .card-green, .card-red, .card-blue,
    thead tr, tfoot tr, tbody td {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    thead { display: table-header-group; }
    tfoot { display: table-row-group; }
    tr, .sigs, .sig-box { break-inside: avoid; page-break-inside: avoid; }
    tbody td { color: #000000 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    thead th, tfoot td { color: #000000 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    thead th.th-green, tfoot td.tf-green { color: #14532d !important; }
    thead th.th-red, tfoot td.tf-red { color: #7f1d1d !important; }
    thead th.th-blue, tfoot td.tf-blue { color: #1e3a8a !important; }
  }
</style>
<body>
<div class="stmt-page">
<div class="stmt-body">

  <!-- ══ HEADER ══════════════════════════════════════════════════ -->
  <div class="hdr">
    <div class="hdr-box">
      <div class="hdr-box-label">&#128197; ${t('accountStatement.period')}</div>
      <div class="hdr-box-val">${t('accountStatement.from')} ${safeText(options.fromDate)}</div>
      <div class="hdr-box-val">${t('accountStatement.to')} ${safeText(options.toDate)}</div>
    </div>

    <div class="hdr-center">
      <img class="logo" src="${BRAND.logoInline}" alt="${BRAND.name}" />
      <h1 class="ar">${safeText(options.title)}</h1>
      <div class="divider"></div>
      <div class="sub ar">${t('accountStatement.financialMovements')}</div>
    </div>

    <div class="hdr-box">
      <div class="hdr-box-label">&#128100; ${safeText(options.partyLabel)}</div>
      <div class="hdr-box-val">${safeText(options.partyName)}</div>
      <div class="hdr-box-sub">${safeText(phonePart)}</div>
      <div class="hdr-box-sub">${safeText(addressPart)}</div>
    </div>
  </div>

  <!-- ══ SUMMARY CARDS ═══════════════════════════════════════════ -->
  ${money(`${split ? '' : `<div class="cards">
    <div class="card card-navy">
      <div class="card-icon">&#128179;</div>
      <div class="card-label">${t('accountStatement.openingBalance')}</div>
      <div class="card-amount">${safeText(options.currency)} ${balanceText(options.openingBalance)}</div>
    </div>
    <div class="card card-green">
      <div class="card-icon" style="color:${GREEN};">&#8595;</div>
      <div class="card-label">${t('accountStatement.totalDebit')}</div>
      <div class="card-amount">${safeText(options.currency)} ${fmt(options.totals.debit)}</div>
    </div>
    <div class="card card-red">
      <div class="card-icon" style="color:${RED};">&#8593;</div>
      <div class="card-label">${t('accountStatement.totalCredit')}</div>
      <div class="card-amount">${safeText(options.currency)} ${fmt(options.totals.credit)}</div>
    </div>
    <div class="card card-blue">
      <div class="card-icon" style="color:${BLUE};">&#9878;</div>
      <div class="card-label">${t('accountStatement.finalBalance')} (${safeText(options.closingLabel)})</div>
      <div class="card-amount">${safeText(options.currency)} ${fmt(options.closingAmount)}</div>
    </div>
  </div>`}

  ${options.currencyStripsHtml ?? ''}`)}

  <!-- ══ TABLE ════════════════════════════════════════════════════ -->
  ${tablesHtml}

  ${svcSectionHtml}

  <!-- ══ SIGNATURES ═══════════════════════════════════════════════ -->
  <div class="sigs">
    <div class="sig-box">
      <div class="sig-label">&#128100; ${t('accountStatement.accountResponsible')}</div>
      <div class="sig-row">
        <span class="sig-key">${t('accountStatement.nameField')}</span>
        <span class="sig-write sig-write--name"></span>
      </div>
      <div class="sig-row">
        <span class="sig-key">${t('accountStatement.signatureField')}</span>
        <span class="sig-write sig-write--sign"></span>
      </div>
    </div>
    <div class="sig-box">
      <div class="sig-label">&#128100; ${t('accountStatement.accountsApproval')}</div>
      <div class="sig-row">
        <span class="sig-key">${t('accountStatement.nameField')}</span>
        <span class="sig-write sig-write--name"></span>
      </div>
      <div class="sig-row">
        <span class="sig-key">${t('accountStatement.signatureField')}</span>
        <span class="sig-write sig-write--sign"></span>
      </div>
    </div>
    <div class="sig-box">
      <div class="sig-label">&#128203; ${t('accountStatement.notes')}</div>
      <div class="sig-notes-space"></div>
    </div>
  </div>

  </div>

  ${renderDocumentFooterHtml('invoice', false, {
    slogan: t('accountStatement.partnershipSlogan'),
  })}

</div>
</body>
</html>`;
}

export function renderCustomerAccountStatementPdfHtml(data: {
  customerName: string;
  customerPhone?: string | null;
  customerAddress?: string | null;
  fromDate: string;
  toDate: string;
  openingBalance: number;
  rows: AccountStatementRow[];
  totals: AccountStatementTotals;
  /** TASK 004: عملة العرض الفعلية المختارة (totals/openingBalance مُحوَّلة لها
   * مسبقاً من المستدعي) — إن لم تُمرَّر، نعود للتخمين القديم من أول صف (توافق
   * خلفي لأي استدعاء لا يزال لا يمرّرها). */
  currency?: string;
  invoiceDetailsBySourceId?: Record<string, AccountStatementInvoiceDetail[]>;
  invoiceDetailsByDocumentNo?: Record<string, AccountStatementInvoiceDetail[]>;
  saleInvoices?: Invoice[];
  /** TASK 010: قسم شرائط العملات (HTML جاهز) — يظهر بعد بطاقات الملخص إن وُجد. */
  currencyStripsHtml?: string;
  byCurrency?: StatementCurrencyPart[];
  hideAmounts?: boolean;
}) {
  const closing = data.totals.closingBalance;
  const closingLabel = closing >= 0 ? arAccountingDebitSide() : arAccountingCreditSide();
  return renderAccountStatementHtml({
    partyKind: 'customer',
    title: t('accountStatement.customerAccountStatement'),
    subtitle: BRAND.descriptionAr,
    partyLabel: t('fabricStatement.customerLabel'),
    partyName: data.customerName,
    detailLine: t('accountStatement.customerDetailLine', { phone: data.customerPhone ?? '—', address: data.customerAddress ?? '—' }),
    fromDate: data.fromDate,
    toDate: data.toDate,
    openingBalance: data.openingBalance,
    rows: data.rows,
    totals: data.totals,
    closingLabel,
    closingAmount: Math.abs(closing),
    currency: data.currency ?? data.rows[0]?.currency ?? 'USD',
    invoiceDetailsBySourceId: data.invoiceDetailsBySourceId,
    invoiceDetailsByDocumentNo: data.invoiceDetailsByDocumentNo,
    saleInvoices: data.saleInvoices,
    currencyStripsHtml: data.currencyStripsHtml,
    byCurrency: data.byCurrency,
    hideAmounts: data.hideAmounts,
  });
}

export function renderSupplierAccountStatementPdfHtml(data: {
  supplierCompany: string;
  supplierName?: string | null;
  supplierPhone?: string | null;
  fromDate: string;
  toDate: string;
  openingBalance: number;
  rows: AccountStatementRow[];
  totals: AccountStatementTotals;
  currencyStripsHtml?: string;
  serviceInvoices?: ServiceInvoiceDetail[];
  /** فواتير الشراء ببنودها: منها الخامة والأتواب والكمية بوحدتها. */
  purchaseInvoices?: Invoice[];
  viewMode?: StatementViewMode;
  /** N-0244: عملة الكشف الفعلية (كشف بلا حركات بالفترة لا يُفترض دولاراً). */
  currency?: string;
  byCurrency?: StatementCurrencyPart[];
  hideAmounts?: boolean;
}) {
  const closing = data.totals.closingBalance;
  const closingLabel = closing >= 0 ? t('accountStatement.creditToSupplier') : t('accountStatement.debitToUs');
  return renderAccountStatementHtml({
    partyKind: 'supplier',
    serviceInvoices: data.serviceInvoices,
    saleInvoices: data.purchaseInvoices,
    viewMode: data.viewMode,
    title: `${t('fabricStatement.supplierAccountStatement')}${data.viewMode === 'detail' ? ' — عرض تفصيلي' : ''}`,
    subtitle: BRAND.descriptionAr,
    partyLabel: t('fabricStatement.supplierLabel'),
    partyName: data.supplierCompany,
    detailLine: t('accountStatement.supplierDetailLine', { name: data.supplierName ?? '—', phone: data.supplierPhone ?? '—' }),
    fromDate: data.fromDate,
    toDate: data.toDate,
    openingBalance: data.openingBalance,
    rows: data.rows,
    totals: data.totals,
    closingLabel,
    closingAmount: Math.abs(closing),
    currency: data.currency ?? data.rows[0]?.currency ?? 'USD',
    currencyStripsHtml: data.currencyStripsHtml,
    byCurrency: data.byCurrency,
    hideAmounts: data.hideAmounts,
  });
}

const waitForContainerImages = (container: HTMLElement) =>
  Promise.all(
    Array.from(container.querySelectorAll('img')).map(
      (img) =>
        new Promise<void>((resolve) => {
          if (img.complete) {
            resolve();
            return;
          }
          img.onload = () => resolve();
          img.onerror = () => resolve();
        }),
    ),
  );

const saveContainerAsPDF = async (
  container: HTMLElement,
  filenamePrefix: string,
  options: PdfExportOptions = {},
) => {
  container.style.padding = options.containerPadding ?? '20px';
  document.body.appendChild(container);
  const cleanupCompatibilityStyle = appendHtml2CanvasCompatibilityStyle(document);

  const canvasScale = options.canvasScale ?? PDF_CANVAS_SCALE;
  const jpegQuality = options.jpegQuality ?? PDF_JPEG_QUALITY;
  const pageFormat = options.pageFormat ?? 'a4';

  try {
    await waitForContainerImages(container);

    const canvas = await html2canvas(container, {
      scale: canvasScale,
      useCORS: true,
      logging: false,
      backgroundColor: '#ffffff',
      windowHeight: container.scrollHeight,
      height: container.scrollHeight,
      onclone: (clonedDocument) => {
        appendHtml2CanvasCompatibilityStyle(clonedDocument);
        const clonedContainer = clonedDocument.getElementById('pdf-export-container');
        if (clonedContainer) {
          clonedContainer.style.height = 'auto';
          clonedContainer.style.minHeight = '0';
          clonedContainer.style.overflow = 'visible';
        }
      },
    });

    removeElement(container);

    const imgData = canvas.toDataURL('image/jpeg', jpegQuality);
    const orientation =
      options.orientation ||
      (container.innerHTML.includes('TOPLAM TUTAR') ? 'portrait' : canvas.height > canvas.width ? 'portrait' : 'landscape');
    const pdf = new jsPDF({
      orientation,
      unit: 'mm',
      format: pageFormat,
    });

    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const sideMargin = options.fitSinglePage ? 5 : 0;
    const usablePageWidth = pageWidth - sideMargin * 2;
    const usablePageHeight = pageHeight - sideMargin * 2;

    let imgWidth = usablePageWidth;
    let imgHeight = (canvas.height * imgWidth) / canvas.width;

    if (options.fitSinglePage && imgHeight > usablePageHeight) {
      imgHeight = usablePageHeight;
      imgWidth = (canvas.width * imgHeight) / canvas.height;
    }

    const xOffset = sideMargin + (usablePageWidth - imgWidth) / 2;

    if (options.fitSinglePage || imgHeight <= usablePageHeight) {
      addCompressedImageToPDF(pdf, imgData, xOffset, sideMargin, imgWidth, imgHeight);
    } else {
      let heightLeft = imgHeight;
      let position = 0;
      addCompressedImageToPDF(pdf, imgData, 0, position, pageWidth, imgHeight);
      heightLeft -= pageHeight;

      while (heightLeft > 0) {
        position = heightLeft - imgHeight;
        pdf.addPage();
        addCompressedImageToPDF(pdf, imgData, 0, position, pageWidth, imgHeight);
        heightLeft -= pageHeight;
      }
    }

    const baseName = filenamePrefix.replace(/\.pdf$/i, '');
    pdf.save(`${baseName}.pdf`);
  } finally {
    cleanupCompatibilityStyle();
    removeElement(container);
  }
};

/** تصدير PDF من مقطع HTML (طلبيات حجز، تقارير، …) */
export async function exportPdfFromHtmlString(
  html: string,
  filenamePrefix: string,
  options: PdfExportOptions = {},
): Promise<void> {
  const container = createPdfContainer(options.containerWidth ?? '1200px');
  container.innerHTML = html;
  try {
    await saveContainerAsPDF(container, filenamePrefix, options);
  } catch (error) {
    console.error('Error generating PDF:', error);
    throw error;
  }
}

const appendA4FixedLayoutExportStyle = (doc: Document) => {
  const style = doc.createElement('style');
  style.setAttribute('data-pdf-a4-fixed-layout', 'true');
  style.textContent = `
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      overflow: hidden !important;
      background: #ffffff !important;
    }
    .page {
      margin: 0 auto !important;
      overflow: hidden !important;
    }
    .data-table th,
    .data-table td,
    .meta-card td,
    .financial-table td {
      vertical-align: middle !important;
    }
    .data-table th,
    .data-table .cell,
    .data-table .subtotal-cell {
      padding-top: 7px !important;
      padding-bottom: 7px !important;
    }
    .meta-card td,
    .financial-table td {
      padding-top: 8px !important;
      padding-bottom: 8px !important;
    }
  `;
  doc.head.appendChild(style);
};

/** يطابق @media print في قالب كشف الحساب — html2canvas لا يطبّق @page تلقائياً */
const appendAccountStatementExportStyle = (doc: Document) => {
  const style = doc.createElement('style');
  style.setAttribute('data-pdf-account-statement', 'true');
  style.textContent = `
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      background: #ffffff !important;
      color: #0f172a !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .stmt-page {
      min-height: auto !important;
      padding: 6mm 5mm 6mm !important;
      overflow: visible !important;
      background: #ffffff !important;
      display: flex !important;
      flex-direction: column !important;
    }
    .stmt-body { flex: 1 1 auto !important; }
    .hdr { display: grid !important; grid-template-columns: 1fr 1.8fr 1fr !important; }
    .cards { display: grid !important; grid-template-columns: repeat(4, 1fr) !important; }
    .sigs { display: grid !important; grid-template-columns: repeat(3, 1fr) !important; }
    table { width: 100% !important; border-collapse: collapse !important; }
    .card, .card-navy, .card-green, .card-red, .card-blue,
    thead tr, tfoot tr, tbody tr, tbody td {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    tbody td { color: #000000 !important; }
    thead th, tfoot td { color: #000000 !important; }
    thead th.th-green, tfoot td.tf-green { color: #14532d !important; }
    thead th.th-red, tfoot td.tf-red { color: #7f1d1d !important; }
    thead th.th-blue, tfoot td.tf-blue { color: #1e3a8a !important; }
  `;
  doc.head.appendChild(style);
};

/** يطابق قالب سند A5 للطباعة — html2canvas يحتاج تثبيت flex/grid والألوان */
const appendVoucherA5ExportStyle = (doc: Document) => {
  const style = doc.createElement('style');
  style.setAttribute('data-pdf-voucher-a5', 'true');
  style.textContent = VOUCHER_A5_PDF_EXPORT_CSS;
  doc.head.appendChild(style);
};

function measureHtmlCaptureWidth(target: HTMLElement, doc: Document): number {
  return Math.max(
    target.scrollWidth,
    target.offsetWidth,
    doc.documentElement.scrollWidth,
    doc.documentElement.offsetWidth,
  );
}

const waitForDocumentImages = async (doc: Document, timeoutMs = 2500): Promise<void> => {
  const images = Array.from(doc.images);
  if (images.length === 0) return;
  await Promise.race([
    Promise.all(
      images.map(
        (img) =>
          new Promise<void>((resolve) => {
            if (img.complete) {
              resolve();
              return;
            }
            img.onload = () => resolve();
            img.onerror = () => resolve();
          }),
      ),
    ),
    new Promise<void>((resolve) => window.setTimeout(resolve, timeoutMs)),
  ]);
};

/** تصدير PDF من مستند HTML كامل (كشوف فواتير A4، …) بجودة أعلى وعرض صفحة صحيح. */
export async function exportHtmlDocumentToPdf(
  html: string,
  filenamePrefix: string,
  options: PdfExportOptions = {},
): Promise<void> {
  const pageFormat = options.pageFormat ?? 'a4';
  const containerWidth = options.containerWidth ?? (pageFormat === 'a5' ? '148mm' : '210mm');
  const fitSinglePage = options.fitSinglePage ?? false;
  const iframe = document.createElement('iframe');
  iframe.style.cssText = `position:absolute;left:-9999px;top:0;width:${containerWidth};border:0;`;
  document.body.appendChild(iframe);

  const doc = iframe.contentDocument ?? iframe.contentWindow?.document;
  if (!doc) {
    document.body.removeChild(iframe);
    throw new Error(t('errors.pdfPrepareFailed'));
  }

  doc.open();
  doc.write(html);
  doc.close();

  const pageEl = doc.querySelector('.page') as HTMLElement | null;
  const stmtPageEl = doc.querySelector('.stmt-page') as HTMLElement | null;
  const isAccountStatement = Boolean(stmtPageEl);
  const isVoucher = isVoucherA5Html(html) || Boolean(doc.querySelector('[data-clotex-doc="voucher-a5"]'));

  await waitForDocumentImages(doc);
  await new Promise((resolve) => window.setTimeout(resolve, isAccountStatement || isVoucher ? 320 : 220));

  if (fitSinglePage && !isVoucher) {
    appendA4FixedLayoutExportStyle(doc);
  }
  if (isAccountStatement) {
    appendAccountStatementExportStyle(doc);
  }
  if (isVoucher) {
    appendVoucherA5ExportStyle(doc);
    prepareVoucherDocumentForCanvas(doc);
    await waitForDocumentImages(doc);
    iframe.style.width = `${A5_CAPTURE_WIDTH_PX}px`;
    await new Promise((resolve) => window.setTimeout(resolve, 60));
  }

  const resolvedPageMarginMm =
    options.pageMarginMm ?? (fitSinglePage ? 0 : isAccountStatement ? 0 : 4);
  const target = fitSinglePage && pageEl ? pageEl : (stmtPageEl ?? doc.body);
  const cleanupCompatibilityStyle = isVoucher ? () => {} : appendHtml2CanvasCompatibilityStyle(doc);
  const captureWidth = isVoucher
    ? A5_CAPTURE_WIDTH_PX
    : fitSinglePage
      ? Math.ceil(measureHtmlCaptureWidth(target, doc))
      : measureHtmlCaptureWidth(target, doc) + (isAccountStatement ? 0 : 24);
  if (!fitSinglePage && !isAccountStatement && !isVoucher) {
    iframe.style.width = `${captureWidth}px`;
    await new Promise((resolve) => window.setTimeout(resolve, 60));
  }

  try {
    const canvas = await html2canvas(target, {
      scale: options.canvasScale ?? PDF_SHARP_CANVAS_SCALE,
      useCORS: true,
      logging: false,
      backgroundColor: '#ffffff',
      width: fitSinglePage ? captureWidth : undefined,
      height: fitSinglePage ? Math.ceil(target.scrollHeight || target.offsetHeight) : undefined,
      windowWidth: captureWidth,
      scrollX: 0,
      scrollY: 0,
      x: 0,
      y: 0,
      onclone: (clonedDocument) => {
        const clonedVoucher = clonedDocument.querySelector('[data-clotex-doc="voucher-a5"]');
        if (!clonedVoucher) {
          appendHtml2CanvasCompatibilityStyle(clonedDocument);
        }
        if (fitSinglePage && !clonedVoucher) {
          appendA4FixedLayoutExportStyle(clonedDocument);
        }
        if (clonedDocument.querySelector('.stmt-page')) {
          appendAccountStatementExportStyle(clonedDocument);
        }
        if (clonedVoucher) {
          appendVoucherA5ExportStyle(clonedDocument);
          prepareVoucherDocumentForCanvas(clonedDocument);
        }
        const clonedPage = clonedDocument.querySelector('.page') as HTMLElement | null;
        const clonedStmt = clonedDocument.querySelector('.stmt-page') as HTMLElement | null;
        const clonedTarget =
          fitSinglePage && clonedPage ? clonedPage : (clonedStmt ?? clonedDocument.body);
        if (clonedTarget) {
          clonedTarget.style.overflow = 'visible';
          if (!fitSinglePage && !clonedStmt && !clonedVoucher) {
            clonedTarget.style.width = `${captureWidth}px`;
          }
        }
      },
    });

    const jpegQuality = options.jpegQuality ?? PDF_SHARP_JPEG_QUALITY;
    const imgFormat: 'JPEG' | 'PNG' = isVoucher ? 'PNG' : 'JPEG';
    const imgData = isVoucher
      ? canvas.toDataURL('image/png')
      : canvas.toDataURL('image/jpeg', jpegQuality);
    const orientation = options.orientation ?? 'portrait';
    const pdf = new jsPDF({ orientation, unit: 'mm', format: pageFormat });
    const pageWidth = pdf.internal.pageSize.getWidth();
    const pageHeight = pdf.internal.pageSize.getHeight();
    const usablePageWidth = pageWidth - resolvedPageMarginMm * 2;
    const usablePageHeight = pageHeight - resolvedPageMarginMm * 2;

    let imgWidth = usablePageWidth;
    let imgHeight = (canvas.height * imgWidth) / canvas.width;

    if (fitSinglePage && imgHeight > usablePageHeight) {
      imgHeight = usablePageHeight;
      imgWidth = (canvas.width * imgHeight) / canvas.height;
    }

    const xOffset = resolvedPageMarginMm + (fitSinglePage ? Math.max(0, (usablePageWidth - imgWidth) / 2) : 0);

    if (fitSinglePage || imgHeight <= usablePageHeight) {
      addCompressedImageToPDF(pdf, imgData, xOffset, resolvedPageMarginMm, imgWidth, imgHeight, imgFormat);
    } else {
      let heightLeft = imgHeight;
      let position = 0;
      addCompressedImageToPDF(pdf, imgData, resolvedPageMarginMm, position, usablePageWidth, imgHeight, imgFormat);
      heightLeft -= pageHeight;

      while (heightLeft > 0) {
        position = heightLeft - imgHeight;
        pdf.addPage();
        addCompressedImageToPDF(pdf, imgData, resolvedPageMarginMm, position, usablePageWidth, imgHeight, imgFormat);
        heightLeft -= pageHeight;
      }
    }

    const baseName = filenamePrefix.replace(/\.pdf$/i, '');
    pdf.save(`${baseName}.pdf`);
  } finally {
    cleanupCompatibilityStyle();
    document.body.removeChild(iframe);
  }
}

export const exportToPDF = async (data: ExportData) => {
  const container = createPdfContainer();
  container.innerHTML = renderCustomerStatementPdfHtml(data);

  try {
    await saveContainerAsPDF(container, buildCustomerStatementFileName(data.customerName, data.fromDate, data.toDate));
  } catch (error) {
    console.error('Error generating PDF:', error);
    throw error;
  }
};

export const exportSupplierStatementToPDF = async (data: SupplierStatementExportData) => {
  const container = createPdfContainer();
  container.innerHTML = renderSupplierStatementPdfHtml(data);

  try {
    await saveContainerAsPDF(
      container,
      buildSupplierStatementFileName(data.supplierCompany || data.supplierName, data.fromDate, data.toDate),
    );
  } catch (error) {
    console.error('Error generating supplier PDF:', error);
    throw error;
  }
};

/** @deprecated import from `../lib/printing/renderVoucherA5` — re-exported for compatibility */
export {
  renderVoucherA5Html,
  renderVoucherA5BodyHtml,
  voucherRowToPrintData,
  type VoucherPrintData,
  type VoucherRenderOptions,
} from './printing/renderVoucherA5';

export { buildVoucherNarrativeParagraph, buildVoucherMetaStatement } from './printing/voucherNarrative';

/** Browser/Electron-safe PDF export for receipt/payment vouchers (A5). */
export async function exportVoucherToPdf(
  data: import('./printing/renderVoucherA5').VoucherPrintData,
  filenamePrefix: string,
  options?: import('./printing/renderVoucherA5').VoucherRenderOptions,
): Promise<void> {
  const { renderVoucherA5Html } = await import('./printing/renderVoucherA5');
  const { downloadPrintPdf } = await import('./api/documentPdfApi');
  const html = renderVoucherA5Html(data, options);
  await downloadPrintPdf(html, `${filenamePrefix.replace(/\.pdf$/i, '')}.pdf`);
}
