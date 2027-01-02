import { BRAND } from '../../branding';
import { amountToArabicWords, amountToTurkishWords } from './arabicAmountWords';
import {
  buildVoucherMetaStatement,
  buildVoucherNarrativeParts,
  type VoucherNarrativeInput,
} from './voucherNarrative';
import { voucherPurposeAr } from '../voucherPurpose';
import i18n from '../../i18n/config';
import { getBranchPrintInfo } from './branchPrintInfo';
import { cashboxNameText } from '../serverTextTr';
import type { PayMethod } from '../vouchers/paymentMeans';
import {
  normalizeVoucherDisplayLines,
  payMethodLabel,
  resolveHeaderPayMethod,
  voucherAccountsSummary,
  voucherPaymentMethodLabel,
} from '../vouchers/voucherMethodDisplay';
import type { VoucherLineRow } from '../api/vouchersApi';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...options });
const amountToWords = (amount: number, currencyCode: string) =>
  i18n.language === 'ar' ? amountToArabicWords(amount, currencyCode) : amountToTurkishWords(amount, currencyCode);

const NAVY = '#4C3890';
const GOLD = '#B89854';
const FONT = "Tahoma, Arial, 'Segoe UI', 'Arabic Typesetting', sans-serif";

const getContact = () => ({
  location: getBranchPrintInfo()?.location ?? '',
  phone: getBranchPrintInfo()?.phoneVoucher ?? '',
  receiptSlogan: t('documentFooter.voucherReceiptSlogan'),
  paymentSlogan: t('documentFooter.voucherPaymentSlogan'),
});

export type VoucherPrintCheckItem = {
  checkNo: string;
  bankName: string;
  dueDate?: string | null;
  holder?: string | null;
  beneficiary?: string | null;
  status?: string | null;
  amount?: number | string | null;
  currencyCode?: string | null;
};

export type VoucherPrintPaymentLine = {
  method?: PayMethod | null;
  methodLabel?: string | null;
  accountName?: string | null;
  isChecksPortfolio?: boolean;
  amount: number;
  currencyCode: string;
  reference?: string | null;
  checkNo?: string | null;
  transactionDate?: string | null;
};

export type VoucherPrintData = {
  voucherNo: string;
  voucherType: 'RECEIPT' | 'PAYMENT';
  voucherDate: string;
  status?: string | null;
  cancelledAt?: string | null;
  partyName: string;
  partyType?: string;
  amount: string;
  currencyCode: string;
  exchangeRateToUsd?: string;
  amountUsd?: string;
  /** تحويل اختياري بسعر صرف: مكافئ المبلغ بعملة أخرى. */
  conversion?: { amount: string; currencyCode: string; rate: string } | null;
  cashboxName?: string;
  accountsSummary?: string | null;
  paymentMethod?: string | null;
  paymentMethodLabel?: string | null;
  paymentLines?: VoucherPrintPaymentLine[] | null;
  referenceDocumentNo?: string | null;
  purpose?: string | null;
  description?: string | null;
  representative?: string | null;
  /** شيكات استُلمت/دُفعت بهذا السند — تظهر بالطباعة كإثبات (رقم، مبلغ، بنك، استحقاق، وحالة الشيك الحالية). */
  checks?: VoucherPrintCheckItem[];
  /** طرق الدفع على مستوى بنود السند (للسندات بشيك أو المقسّمة). */
  lineMethods?: {
    paymentMethod?: string | null;
    channel?: string | null;
    accountKind?: string | null;
    amount?: number | string | null;
  }[];
};

export type VoucherRenderOptions = {
  colorMode?: 'color' | 'bw';
};

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function displayField(value?: string | null): string {
  const trimmed = String(value ?? '').trim();
  return trimmed ? esc(trimmed) : '—';
}

function normalizeVoucherDate(value: string): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  const datePart = raw.includes('T') ? raw.split('T')[0] : raw.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return datePart;
  return raw;
}

function shortNumericVoucherNo(voucherNo: string): string {
  const digits = String(voucherNo ?? '').match(/\d+/g)?.join('');
  return digits ? digits.padStart(6, '0').slice(-6) : '000000';
}

function formatAmountDisplay(amount: string, currencyCode: string): string {
  const num = Number(amount);
  const code = currencyCode.trim().toUpperCase() || 'USD';
  const formatted = Number.isFinite(num)
    ? num % 1 === 0
      ? Math.round(num).toLocaleString('en-US')
      : num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : String(amount ?? '0');
  return `${code} ${formatted}`;
}

function iconSvg(kind: 'user' | 'pin' | 'tag' | 'calendar' | 'wallet' | 'doc' | 'receipt' | 'phone' | 'mail' | 'check' | 'star' | 'shield'): string {
  const paths: Record<string, string> = {
    user: 'M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm0 2c-4.42 0-8 2.24-8 5v1h16v-1c0-2.76-3.58-5-8-5Z',
    pin: 'M12 2a7 7 0 0 0-7 7c0 5.25 7 13 7 13s7-7.75 7-13a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 14.5 9 2.5 2.5 0 0 1 12 11.5Z',
    tag: 'M3 10V3h7l10 10-7 7L3 10Zm4-4a1.5 1.5 0 1 0 1.5 1.5A1.5 1.5 0 0 0 7 6Z',
    calendar: 'M7 2v2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2V2h-2v2H9V2H7Zm12 8H5v8h14V10Z',
    wallet: 'M3 6h14a2 2 0 0 1 2 2v1h-3a3 3 0 0 0 0 6h3v1a2 2 0 0 1-2 2H3V6Zm14 4h2v2h-2a1 1 0 1 1 0-2Z',
    doc: 'M6 2h8l4 4v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm8 1.5V6h2.5',
    receipt: 'M6 2h12v18l-2-1-2 1-2-1-2 1-2-1-2 1-2-1V2Zm2 4h8v2H8V6Zm0 4h8v2H8v-2Z',
    phone: 'M7 3h3l1 4-2 1a11 11 0 0 0 5 5l1-2 4 1v3a2 2 0 0 1-2 2A15 15 0 0 1 3 5a2 2 0 0 1 2-2Z',
    mail: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 2 8 5 8-5v12H4V6Z',
    check: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z',
    star: 'M12 2l2.9 6.9 7.1.6-5.4 4.7 1.7 7-6.3-3.8-6.3 3.8 1.7-7-5.4-4.7 7.1-.6L12 2Z',
    shield: 'M12 2 4 5v6c0 5 3.4 9.7 8 11 4.6-1.3 8-6 8-11V5l-8-3Z',
  };
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[kind]}"/></svg>`;
}

function metaRow(icon: string, label: string, value: string): string {
  return `
    <tr>
      <td class="meta-label">${icon}<span>${label}</span></td>
      <td class="meta-value">${value}</td>
    </tr>`;
}

function renderVoucherFooterHtml(isReceipt: boolean): string {
  const contact = getContact();
  const slogan = isReceipt ? contact.receiptSlogan : contact.paymentSlogan;
  return `
      <div class="footer-bar">
        <table class="footer-table" dir="rtl">
          <tr>
            <td class="footer-right" style="width:34%;"><span>${esc(contact.location)}</span></td>
            <td class="footer-center" style="width:32%;"><span class="footer-phone ltr">${esc(contact.phone)}</span></td>
            <td class="footer-left" style="width:34%;"><span>${esc(slogan)}</span></td>
          </tr>
        </table>
      </div>`;
}

function narrativeInput(data: VoucherPrintData): VoucherNarrativeInput {
  return {
    voucherType: data.voucherType,
    partyName: data.partyName,
    amount: Number(data.amount) || 0,
    currencyCode: data.currencyCode,
    paymentMethod: data.paymentMethod,
    cashboxName: data.accountsSummary || data.cashboxName,
    referenceDocumentNo: data.referenceDocumentNo,
    purpose: data.purpose,
    description: data.description,
    checks: data.checks,
    lineMethods: data.lineMethods,
  };
}

function renderNarrativeHtml(data: VoucherPrintData, accent: string): string {
  const parts = buildVoucherNarrativeParts(narrativeInput(data));
  const highlight = parts.highlight
    ? `<strong style="color:${accent};">${esc(parts.highlight)}</strong>`
    : '';
  return `${esc(parts.beforeAmount)}<strong style="color:${accent};">${esc(parts.amount)}</strong>${esc(parts.middle)}${highlight}${esc(parts.after)}`;
}

function renderSignBoxBodyHtml(): string {
  return `
    <div class="sign-body" dir="rtl">
      <div class="sign-row"><span class="sign-key">${esc(t('accountStatement.nameField'))}</span><span class="sign-line">&nbsp;</span></div>
      <div class="sign-row"><span class="sign-key">${esc(t('accountStatement.signatureField'))}</span><span class="sign-line">&nbsp;</span></div>
    </div>`;
}

function renderCheckSummaryHtml(c: VoucherPrintCheckItem, fallbackCurrency: string): string {
  const statusCode = String(c.status ?? '').trim().toUpperCase();
  const checkStatusText = statusCode ? t(`voucher.checkStatus.${statusCode}`, { defaultValue: statusCode }) : '';
  const amtNum = Number(c.amount);
  const amtBadge =
    c.amount != null && String(c.amount).trim() !== '' && Number.isFinite(amtNum) && amtNum > 0
      ? ` (<b class="ltr">${esc(formatAmountDisplay(String(amtNum), c.currencyCode || fallbackCurrency))}</b>)`
      : '';
  return [
    `${esc(t('voucher.checkNoShort'))} <b class="ltr">${esc(c.checkNo)}</b>${amtBadge}`,
    c.bankName ? `${esc(t('voucher.checkBankLabel'))}: ${esc(c.bankName)}` : '',
    c.dueDate ? `${esc(t('voucher.checkDueShort'))}: <span class="ltr">${esc(normalizeVoucherDate(c.dueDate))}</span>` : '',
    c.holder ? `${esc(t('voucher.checkHolderLabel'))}: ${esc(c.holder)}` : '',
    c.beneficiary ? `${esc(t('voucher.checkBeneficiaryLabel'))}: ${esc(c.beneficiary)}` : '',
    checkStatusText ? `${esc(t('voucher.checkStatusLabel'))}: <b>${esc(checkStatusText)}</b>` : '',
  ]
    .filter(Boolean)
    .join(' — ');
}

function resolvePrintPaymentLines(data: VoucherPrintData): Array<{
  methodLabel: string;
  accountName: string;
  amount: number;
  currencyCode: string;
  reference: string;
  date: string;
}> {
  const defaultCurrency = String(data.currencyCode || 'USD').trim().toUpperCase();
  const portfolioText = t('voucher.checksPortfolio');

  if (data.paymentLines && data.paymentLines.length > 0) {
    return data.paymentLines.map((ln) => {
      const mLabel = ln.method ? payMethodLabel(ln.method) : (ln.methodLabel || '—');
      const acc = ln.isChecksPortfolio
        ? portfolioText
        : ln.accountName?.trim()
          ? cashboxNameText(ln.accountName)
          : '—';
      const amt = round2(Number(ln.amount) || 0);
      const ccy = String(ln.currencyCode || defaultCurrency).trim().toUpperCase();
      let ref = String(ln.reference ?? '').trim();
      if (!ref && ln.checkNo) {
        ref = `${t('voucher.checkMethod')} ${ln.checkNo} (${formatAmountDisplay(String(amt), ccy)})`;
      } else if (ln.checkNo && ref === ln.checkNo) {
        ref = `${t('voucher.checkMethod')} ${ln.checkNo} (${formatAmountDisplay(String(amt), ccy)})`;
      }
      const dt = ln.transactionDate ? normalizeVoucherDate(ln.transactionDate) : '—';
      return {
        methodLabel: mLabel,
        accountName: acc,
        amount: amt,
        currencyCode: ccy,
        reference: ref || '—',
        date: dt || '—',
      };
    });
  }

  // سند قديم أو بيانات طباعة مباشرة بلا بنود: سطر واحد مشتق من الرأس
  const headerMethod = resolveHeaderPayMethod({
    payment_method: data.paymentMethod || 'CASH',
    cashbox_kind: data.checks?.length ? 'CHECKS' : null,
  });
  const acc = data.cashboxName?.trim()
    ? cashboxNameText(data.cashboxName)
    : headerMethod === 'CHECK' || data.checks?.length
      ? portfolioText
      : '—';
  const amt = round2(Number(data.amount) || 0);
  const firstCheck = data.checks?.[0];
  const ref = firstCheck?.checkNo
    ? `${t('voucher.checkMethod')} ${firstCheck.checkNo} (${formatAmountDisplay(String(amt), defaultCurrency)})`
    : '—';
  const dt = firstCheck?.dueDate ? normalizeVoucherDate(firstCheck.dueDate) : normalizeVoucherDate(data.voucherDate);
  return [
    {
      methodLabel: payMethodLabel(headerMethod),
      accountName: acc,
      amount: amt,
      currencyCode: defaultCurrency,
      reference: ref,
      date: dt,
    },
  ];
}

function voucherStyles(accent: string, _accentSoft: string, bw: boolean): string {
  const ink = bw ? '#111111' : NAVY;
  const soft = bw ? '#f5f5f5' : '#f1edfa';
  const line = bw ? '#999999' : '#ddd5ee';
  const gold = bw ? '#111111' : GOLD;

  return `
    @page { size: A4 portrait; margin: 8mm 10mm 6mm; }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body {
      width: 100%;
      font-family: ${FONT};
      color: #1f1f1f;
      background: #fff;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    .page { width: 210mm; max-width: 100%; margin: 0 auto; padding: 8mm 10mm 6mm; background: #fff; }
    .page-content { width: 100%; }
    .header-table { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
    .header-table td { vertical-align: middle; }
    .brand-cell { display: flex; align-items: center; gap: 10px; direction: ltr; }
    .logo { height: 78px; width: auto; object-fit: contain; }
    .brand-tag { font-size: 11px; color: ${ink}; font-weight: 500; }
    .page-no { font-size: 9px; color: #444; text-align: right; direction: ltr; vertical-align: top; }
    .doc-title { text-align: center; font-size: 28px; font-weight: 900; color: ${ink}; margin: 0 0 3px; line-height: 1.2; }
    .doc-sub { text-align: center; font-size: 12px; color: ${ink}; font-weight: 500; }
    .cancelled-banner {
      margin: 6px auto 0;
      display: inline-block;
      border: 2px solid ${bw ? '#111111' : '#b91c1c'};
      background: ${bw ? '#eeeeee' : '#fef2f2'};
      color: ${bw ? '#111111' : '#991b1b'};
      font-size: 15px;
      font-weight: 900;
      letter-spacing: 0.5px;
      padding: 3px 18px;
      border-radius: 6px;
    }
    .gold-rule { height: 1.5px; background: ${gold}; margin: 8px 0 16px; }
    .cards-table { border-collapse: separate; border-spacing: 14px 0; margin: 0 -14px 16px; width: calc(100% + 28px); }
    .cards-table td { width: 50%; vertical-align: top; }
    .card { border: 1px solid ${line}; background: #fff; min-height: 184px; }
    .card-head { background: ${soft}; font-size: 14px; font-weight: 900; color: ${ink}; padding: 7px 12px; text-align: right; border-bottom: 1px solid ${line}; }
    .card-head .ico, .meta-label .ico, .narrative-head .ico, .sign-title .ico { display: none; }
    .meta-table { border-collapse: collapse; margin: 2px 12px; width: calc(100% - 24px); }
    .meta-table tr { border-bottom: 1px solid ${line}; }
    .meta-table tr:last-child { border-bottom: none; }
    .meta-label { font-size: 12px; color: ${ink}; font-weight: 900; padding: 6px 0; white-space: nowrap; vertical-align: middle; width: 40%; text-align: right; }
    .meta-value { font-size: 11px; font-weight: 500; color: #1f1f1f; padding: 6px 0; text-align: left; word-break: break-word; vertical-align: middle; }
    .type-pill { display: inline; background: none; border: none; color: inherit; padding: 0; font-size: inherit; font-weight: inherit; }
    .amount-box { border: 1px solid ${line}; background: ${soft}; padding: 12px 20px 13px; text-align: center; margin: 0 0 16px; break-inside: avoid; page-break-inside: avoid; }
    .amount-label { font-size: 14px; font-weight: 900; color: ${ink}; margin-bottom: 8px; }
    .amount-value { font-size: 34px; font-weight: 900; color: ${ink}; line-height: 1.1; letter-spacing: 0.5px; direction: ltr; }
    .amount-words { margin-top: 9px; padding-top: 8px; border-top: 1px solid ${line}; font-size: 12.5px; color: #222; font-weight: 700; line-height: 1.5; }
    .means-box, .checks-box { border: 1px solid ${line}; background: #fff; margin: 0 0 16px; }
    .means-table, .checks-list-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
    .means-table th { background: #faf9fd; color: ${ink}; font-weight: 900; padding: 6px 10px; text-align: right; border-bottom: 1px solid ${line}; }
    .means-table td { padding: 6px 10px; border-bottom: 1px solid ${line}; color: #1f1f1f; vertical-align: middle; }
    .means-table th.means-num, .means-table td.means-num { text-align: left; white-space: nowrap; font-weight: 700; }
    .means-table tfoot tr.means-total-row td { background: ${soft}; color: ${ink}; font-weight: 900; border-bottom: none; padding: 7px 10px; }
    .checks-list-table td { padding: 6px 12px; border-bottom: 1px solid ${line}; font-size: 11px; line-height: 1.55; }
    .checks-list-table tr:last-child td { border-bottom: none; }
    .narrative-box { border: 1px solid ${line}; background: #fff; margin: 0 0 18px; break-inside: avoid; page-break-inside: avoid; }
    .narrative-head { background: ${soft}; font-size: 14px; font-weight: 900; color: ${ink}; padding: 7px 12px; border-bottom: 1px solid ${line}; }
    .narrative-text { font-size: 12px; line-height: 1.8; color: #1f1f1f; font-weight: 500; padding: 10px 14px 14px; min-height: 52px; }
    .narrative-text strong { color: #1f1f1f !important; font-weight: 700; }
    .sign-section { break-inside: avoid; page-break-inside: avoid; margin-top: 8px; }
    .sign-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; break-inside: avoid; page-break-inside: avoid; }
    .sign-box { border: 1px solid ${line}; background: #fff; break-inside: avoid; page-break-inside: avoid; }
    .sign-title { background: ${soft}; text-align: center; font-size: 13.5px; font-weight: 900; color: ${ink}; padding: 7px 10px; border-bottom: 1px solid ${line}; }
    .sign-body { padding: 10px 14px 14px; }
    .sign-row { display: flex; align-items: flex-end; gap: 10px; padding: 8px 0 4px; }
    .sign-key { font-size: 12px; color: ${ink}; font-weight: 500; white-space: nowrap; min-width: 52px; text-align: right; }
    .sign-line { flex: 1 1 auto; border-bottom: 1px solid ${line}; height: 18px; min-width: 60px; }
    .footer-bar { border-top: 1.5px solid ${gold}; padding: 7px 4px 0; margin: 12px 0 0; width: 100%; break-inside: avoid; page-break-inside: avoid; }
    .footer-bar, .footer-bar * { color: ${ink} !important; -webkit-text-fill-color: ${ink} !important; }
    .footer-table { width: 100%; border-collapse: collapse; }
    .footer-table td { vertical-align: middle; font-size: 9.5px; line-height: 1.55; font-weight: 500; }
    .footer-right { text-align: right; }
    .footer-center { text-align: center; }
    .footer-left { text-align: left; }
    .footer-phone { text-decoration: none !important; font-weight: 500; letter-spacing: 0.2px; white-space: nowrap; }
    .ltr { direction: ltr; unicode-bidi: embed; }

    @media print {
      html, body { width: 100%; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .page { width: 100%; margin: 0; padding: 0; min-height: 0; overflow: visible; display: block; }
      .card, .amount-box, .means-box, .checks-box, .narrative-box, .footer-bar, .card-head, .narrative-head, .sign-title, .cancelled-banner {
        -webkit-print-color-adjust: exact !important;
        print-color-adjust: exact !important;
      }
    }
  `;
}

/** أنماط html2canvas — نفس قواعد الطباعة، مصدر واحد مع القالب */
export const VOUCHER_A5_PDF_EXPORT_CSS = `
  html, body {
    width: 210mm !important;
    margin: 0 !important;
    padding: 0 !important;
    background: #ffffff !important;
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }
  .page {
    width: 210mm !important;
    min-height: 295mm !important;
    display: block !important;
    padding: 8mm 10mm 6mm !important;
    overflow: visible !important;
    background: #ffffff !important;
  }
  .page-content { width: 100% !important; }
  .brand-cell { display: flex !important; align-items: center !important; }
  .header-table, .meta-table, .footer-table, .means-table, .checks-list-table { border-collapse: collapse !important; }
  .cards-table { border-collapse: separate !important; border-spacing: 14px 0 !important; }
  .meta-table { table-layout: fixed !important; width: calc(100% - 24px) !important; }
  .meta-label { width: 40% !important; }
  .meta-value { width: 60% !important; text-align: left !important; overflow: visible !important; vertical-align: middle !important; }
  .card, .amount-box, .means-box, .checks-box, .narrative-box, .footer-bar, .card-head, .narrative-head, .sign-title, .doc-title, .amount-value, .cancelled-banner {
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }
  .footer-bar { margin: 12px 0 0 !important; width: 100% !important; }
`;

/** html2canvas لا يرسم SVG — نحوّلها لصور قبل الالتقاط */
export function prepareVoucherDocumentForCanvas(doc: Document): void {
  const svgs = Array.from(doc.querySelectorAll('[data-clotex-doc="voucher-a5"] svg, .page[data-clotex-doc="voucher-a5"] svg'));
  for (const svg of svgs) {
    try {
      const svgEl = svg as SVGSVGElement;
      const computed = doc.defaultView?.getComputedStyle(svgEl);
      const w = svgEl.getBoundingClientRect().width
        || parseFloat(computed?.width || '0')
        || 12;
      const h = svgEl.getBoundingClientRect().height
        || parseFloat(computed?.height || '0')
        || 12;
      const clone = svgEl.cloneNode(true) as SVGSVGElement;
      if (!clone.getAttribute('xmlns')) {
        clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      }
      const serialized = new XMLSerializer().serializeToString(clone);
      const img = doc.createElement('img');
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
      img.className = svgEl.className?.toString() || 'ico';
      img.style.width = `${Math.max(w, 10)}px`;
      img.style.height = `${Math.max(h, 10)}px`;
      img.style.display = 'inline-block';
      img.style.verticalAlign = 'middle';
      svgEl.parentNode?.replaceChild(img, svgEl);
    } catch {
      // إبقاء SVG الأصلي
    }
  }

  doc.querySelectorAll('[data-clotex-doc="voucher-a5"] .status-badge').forEach((el) => {
    const node = el as HTMLElement;
    node.style.display = 'inline-flex';
    node.style.alignItems = 'center';
    node.style.justifyContent = 'center';
    node.style.gap = '5px';
    node.style.borderRadius = '14px';
    node.style.padding = '4px 12px';
  });

  doc.querySelectorAll('[data-clotex-doc="voucher-a5"] .type-pill').forEach((el) => {
    const node = el as HTMLElement;
    node.style.display = 'inline-flex';
    node.style.alignItems = 'center';
    node.style.justifyContent = 'center';
    node.style.borderRadius = '10px';
    node.style.padding = '2px 10px 3px';
    node.style.minWidth = '40px';
    node.style.textAlign = 'center';
  });
}

export const A5_CAPTURE_WIDTH_PX = Math.round((210 / 25.4) * 96); // الاسم قديم: القالب المعتمد صار A4

export function renderVoucherA5BodyHtml(data: VoucherPrintData, options: VoucherRenderOptions = {}): string {
  const bw = options.colorMode === 'bw';
  const isReceipt = data.voucherType === 'RECEIPT';
  const accent = NAVY;
  const accentColor = bw ? '#111111' : accent;
  const statusUpper = String(data.status ?? 'CONFIRMED').trim().toUpperCase();
  const isCancelled = statusUpper === 'CANCELLED';
  const isDraft = statusUpper === 'DRAFT';

  const typeLabel = isReceipt ? t('voucher.typeReceipt') : t('voucher.typePayment');
  const docTitle = isReceipt ? t('voucher.docTitleReceipt') : t('voucher.docTitlePayment');
  const statusText = isCancelled
    ? t('voucher.cancelledStamp')
    : isDraft
      ? t('voucher.draftStamp')
      : isReceipt
        ? t('voucher.statusReceived')
        : t('voucher.statusPaid');
  const amountHeading = isReceipt ? t('voucher.amountHeadingReceived') : t('voucher.amountHeadingPaid');
  const partyCardTitle = isReceipt ? t('voucher.partyCardTitleCustomer') : t('voucher.partyCardTitleBeneficiary');
  const receiverTitle = isReceipt ? t('voucher.receiverTitleReceiver') : t('voucher.receiverTitleBeneficiary');

  const currencyUpper = String(data.currencyCode || 'USD').trim().toUpperCase();
  const resolvedLines = resolvePrintPaymentLines(data);
  const linesSum = round2(resolvedLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0));
  const checks = data.checks ?? [];

  const voucherNo = esc(`#${shortNumericVoucherNo(data.voucherNo)}`);
  const voucherDate = esc(normalizeVoucherDate(data.voucherDate));
  const partyName = displayField(data.partyName);
  const resolvedAccountsText = data.accountsSummary?.trim()
    ? data.accountsSummary
    : data.cashboxName?.trim()
      ? cashboxNameText(data.cashboxName)
      : data.paymentMethod === 'CHECK' || checks.length
        ? t('voucher.checksPortfolio')
        : resolvedLines.length === 1
          ? resolvedLines[0].accountName
          : undefined;
  const cashboxName = displayField(resolvedAccountsText);

  const methodSummaryText =
    data.paymentMethodLabel?.trim() ||
    (resolvedLines.length === 1 ? resolvedLines[0].methodLabel : '');

  const inlineChecksHtml =
    checks.length > 0 && checks.length <= 2
      ? checks.map((c) => renderCheckSummaryHtml(c, currencyUpper)).join('<br/>')
      : '';
  const multiChecksRowsHtml =
    checks.length > 2
      ? checks.map((c, idx) => `<tr><td><b>#${idx + 1}</b> — ${renderCheckSummaryHtml(c, currencyUpper)}</td></tr>`).join('')
      : '';

  const accountColTitle = isReceipt ? t('voucher.meansColAccountIn') : t('voucher.meansColAccountOut');
  const amountHeaderExcel = `${t('voucher.meansColAmount')} (${currencyUpper})`;
  const meansRowsHtml = resolvedLines
    .map(
      (ln) => `
      <tr class="means-row">
        <td>${esc(ln.methodLabel)}</td>
        <td>${esc(ln.accountName)}</td>
        <td class="means-num ltr" data-value="${ln.amount}">${esc(formatAmountDisplay(String(ln.amount), ln.currencyCode))}</td>
        <td>${esc(ln.reference)}</td>
        <td class="ltr">${esc(ln.date)}</td>
      </tr>`,
    )
    .join('');

  const invoiceNo = displayField(data.referenceDocumentNo);
  const purposeLabel = displayField(voucherPurposeAr(data.purpose));
  const metaStatement = displayField(buildVoucherMetaStatement(narrativeInput(data)));
  const representative = displayField(data.representative);
  const amountDisplay = esc(formatAmountDisplay(data.amount, currencyUpper));
  const amountWords = esc(amountToWords(Number(data.amount) || 0, currencyUpper));
  const pageNoText = resolvedLines.length <= 4 && checks.length <= 2 ? '1 / 1' : '';

  return `
    <div class="page" dir="rtl" data-clotex-doc="voucher-a5">
      <div class="page-content">
        <table class="header-table">
          <tr>
            <td style="width:25%;"><div class="page-no">${pageNoText}</div></td>
            <td style="width:40%; text-align:center;">
              <div class="doc-title">${docTitle}</div>
              ${
                isCancelled
                  ? `<div class="cancelled-banner" data-testid="voucher-print-cancelled">${esc(statusText)}</div>`
                  : `<div class="doc-sub">${esc(statusText)}</div>`
              }
            </td>
            <td style="width:35%;"><div class="brand-cell"><img src="${BRAND.logoInline}" alt="${esc(BRAND.name)}" class="logo" /><span class="brand-tag">${esc(BRAND.taglineDocs)}</span></div></td>
          </tr>
        </table>
        <div class="gold-rule"></div>

        <table class="cards-table">
          <tr>
            <td>
              <div class="card">
                <div class="card-head">${iconSvg('user')}<span>${partyCardTitle}</span></div>
                <table class="meta-table">
                  ${metaRow(iconSvg('user'), t('voucher.partyNameLabel'), partyName)}
                  ${metaRow(iconSvg('receipt'), t('voucher.invoiceNoLabel'), invoiceNo)}
                  ${metaRow(iconSvg('doc'), t('voucher.purposeLabel'), purposeLabel)}
                  ${metaRow(iconSvg('doc'), t('voucher.statementLabel'), metaStatement)}
                  ${metaRow(iconSvg('user'), t('voucher.representativeLabel'), representative)}
                </table>
              </div>
            </td>
            <td>
              <div class="card">
                <div class="card-head">${iconSvg('tag')}<span>${t('voucher.voucherDataTitle')}</span></div>
                <table class="meta-table">
                  ${metaRow(iconSvg('tag'), t('voucher.voucherNoLabel'), `<span class="ltr">${voucherNo}</span>`)}
                  ${metaRow(iconSvg('calendar'), t('voucher.dateLabel'), `<span class="ltr">${voucherDate}</span>`)}
                  ${metaRow(iconSvg('receipt'), t('voucher.voucherTypeLabel'), `<span class="type-pill">${typeLabel}</span>`)}
                  ${metaRow(iconSvg('wallet'), t('voucher.cashboxLabel'), cashboxName)}
                  ${methodSummaryText ? metaRow(iconSvg('check'), t('voucher.payMethodLabel'), `<span class="type-pill">${esc(methodSummaryText)}</span>`) : ''}
                  ${inlineChecksHtml ? metaRow(iconSvg('receipt'), t('voucher.checkLabel'), inlineChecksHtml) : ''}
                </table>
              </div>
            </td>
          </tr>
        </table>

        <div class="amount-box">
          <div class="amount-label">${amountHeading}</div>
          <div class="amount-value">${amountDisplay}</div>
          <div class="amount-words">${amountWords}</div>
          ${data.conversion ? `<div class="amount-words">${esc(t('voucher.convertedLine', { amount: formatAmountDisplay(data.conversion.amount, data.conversion.currencyCode), rate: Number(data.conversion.rate) }))}</div>` : ''}
        </div>

        <div class="means-box">
          <div class="narrative-head">${iconSvg('wallet')}<span>${esc(t('voucher.meansTitle'))}</span></div>
          <table class="means-table" data-testid="voucher-print-means-table">
            <thead>
              <tr>
                <th>${esc(t('voucher.meansColMethod'))}</th>
                <th>${esc(accountColTitle)}</th>
                <th class="means-num" data-value="${esc(amountHeaderExcel)}">${esc(t('voucher.meansColAmount'))}</th>
                <th>${esc(t('voucher.meansColRef'))}</th>
                <th>${esc(t('voucher.meansColDate'))}</th>
              </tr>
            </thead>
            <tbody>
              ${meansRowsHtml}
            </tbody>
            <tfoot>
              <tr class="means-total-row">
                <td colspan="2">${esc(t('voucher.meansTotal'))}</td>
                <td class="means-num ltr" data-value="${linesSum}">${esc(formatAmountDisplay(String(linesSum), currencyUpper))}</td>
                <td colspan="2"></td>
              </tr>
            </tfoot>
          </table>
        </div>

        ${
          multiChecksRowsHtml
            ? `
        <div class="checks-box">
          <div class="narrative-head">${iconSvg('check')}<span>${esc(t('voucher.checksListTitle'))} (${checks.length})</span></div>
          <table class="checks-list-table" data-testid="voucher-print-checks-table">
            <tbody>${multiChecksRowsHtml}</tbody>
          </table>
        </div>`
            : ''
        }

        <div class="narrative-box">
          <div class="narrative-head">${iconSvg('doc')}<span>${t('voucher.statementColon')}</span></div>
          <div class="narrative-text">${renderNarrativeHtml(data, accentColor)}</div>
        </div>

        <div class="sign-section">
          <div class="sign-grid" data-testid="voucher-print-signatures">
            <div class="sign-box" data-testid="voucher-print-sign-box">
              <div class="sign-title">${iconSvg('wallet')}<span>${t('voucher.cashierTitle')}</span></div>
              ${renderSignBoxBodyHtml()}
            </div>
            <div class="sign-box" data-testid="voucher-print-sign-box">
              <div class="sign-title">${iconSvg('user')}<span>${receiverTitle}</span></div>
              ${renderSignBoxBodyHtml()}
            </div>
          </div>
          ${renderVoucherFooterHtml(isReceipt)}
        </div>
      </div>
    </div>`;
}

export function renderVoucherA5Html(data: VoucherPrintData, options: VoucherRenderOptions = {}): string {
  const isReceipt = data.voucherType === 'RECEIPT';
  const accent = NAVY;
  const bw = options.colorMode === 'bw';
  const lang = i18n.language === 'tr' ? 'tr' : 'ar';
  const body = renderVoucherA5BodyHtml(data, options);
  return `<!DOCTYPE html>
<html dir="rtl" lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="format-detection" content="telephone=no,email=no,address=no" />
  <title>${isReceipt ? t('voucher.docTitleReceipt') : t('voucher.docTitlePayment')}</title>
  <style>${voucherStyles(accent, '#f1edfa', bw)}/* A4 flow: header repeats, rows/blocks never split across pages */thead{display:table-header-group}.means-table tr,.checks-list-table tr,.meta-table tr,.signature,.signatures,.sign,.sig,.sign-section,.sign-grid,.sign-box,.totals,.summary-box,.amount-box{break-inside:avoid;page-break-inside:avoid}h1,h2,h3,.section-title,.narrative-head{break-after:avoid;page-break-after:avoid}
</style>
</head>
<body>${body}</body>
</html>`;
}

export function voucherRowToPrintData(voucher: {
  voucher_no: string;
  voucher_type: 'RECEIPT' | 'PAYMENT';
  voucher_date: string;
  status?: string | null;
  cancelled_at?: string | null;
  party_name: string;
  party_type?: string | null;
  amount: string;
  currency_code: string;
  exchange_rate_to_usd?: string | null;
  amount_usd?: string | null;
  convert_to_currency_code?: string | null;
  convert_rate?: string | null;
  converted_amount?: string | null;
  cashbox_id?: string | null;
  cashbox_name?: string | null;
  cashbox_kind?: string | null;
  payment_method?: string | null;
  purpose?: string | null;
  description?: string | null;
  reference_document_no?: string | null;
  lines?: Array<{
    id?: string;
    cashbox_id?: string | null;
    cashbox_name?: string | null;
    account_kind?: string | null;
    channel?: string | null;
    payment_method?: string | null;
    amount?: string | number | null;
    currency_code?: string | null;
    transaction_ref?: string | null;
    transaction_date?: string | null;
    check_id?: string | null;
    check_no?: string | null;
    check_bank_name?: string | null;
    check_due_date?: string | null;
    check_status?: string | null;
    check_details?: { checkNo?: string; bankName?: string; accountHolderName?: string | null; beneficiaryName?: string | null; dueDate?: string | null } | null;
  }>;
}): VoucherPrintData {
  const rawLines = voucher.lines ?? [];
  const checks: VoucherPrintCheckItem[] = rawLines
    .map((l) => ({
      checkNo: l.check_no ?? l.check_details?.checkNo ?? '',
      bankName: l.check_bank_name ?? l.check_details?.bankName ?? '',
      dueDate: l.check_due_date ?? l.check_details?.dueDate ?? null,
      holder: l.check_details?.accountHolderName ?? null,
      beneficiary: l.check_details?.beneficiaryName ?? null,
      status: l.check_status ?? null,
      amount: l.amount ?? (rawLines.length === 1 ? voucher.amount : null),
      currencyCode: l.currency_code ?? voucher.currency_code,
    }))
    .filter((c) => Boolean(c.checkNo));

  const methodSource = {
    amount: voucher.amount,
    currency_code: voucher.currency_code,
    payment_method: voucher.payment_method ?? 'CASH',
    cashbox_id: voucher.cashbox_id ?? null,
    cashbox_name: voucher.cashbox_name ?? null,
    cashbox_kind: (voucher.cashbox_kind as 'CASH' | 'BANK' | 'WALLET' | 'CHECKS' | null | undefined) ?? null,
    lines: rawLines.map(
      (l, i) =>
        ({
          id: l.id ?? `ln-${i}`,
          cashbox_id: l.cashbox_id ?? null,
          cashbox_name: l.cashbox_name ?? null,
          account_kind: (l.account_kind as VoucherLineRow['account_kind']) ?? null,
          payment_method: l.payment_method ?? 'CASH',
          channel: (l.channel as VoucherLineRow['channel']) ?? null,
          amount: String(l.amount ?? (rawLines.length === 1 ? voucher.amount : 0)),
          currency_code: l.currency_code ?? voucher.currency_code,
          transaction_ref: l.transaction_ref ?? null,
          transaction_date: l.transaction_date ?? null,
          check_id: l.check_id ?? null,
          check_no: l.check_no ?? null,
          check_bank_name: l.check_bank_name ?? null,
          check_due_date: l.check_due_date ?? null,
          check_status: l.check_status ?? null,
          check_details: l.check_details ?? null,
        }) as VoucherLineRow,
    ),
  };

  const normalizedDisplayLines = normalizeVoucherDisplayLines(methodSource);
  const paymentLines: VoucherPrintPaymentLine[] = normalizedDisplayLines.map((ln) => ({
    method: ln.method,
    methodLabel: ln.methodLabel,
    accountName: ln.accountName,
    isChecksPortfolio: ln.method === 'CHECK' && !ln.cashboxId,
    amount: ln.amount,
    currencyCode: ln.currencyCode,
    reference: ln.transactionRef,
    checkNo: ln.checkNo,
    transactionDate: ln.transactionDate ?? ln.checkDueDate,
  }));

  const lineMethods = rawLines
    .map((l) => ({
      paymentMethod: l.payment_method ?? null,
      channel: l.channel ?? null,
      accountKind: l.account_kind ?? null,
      amount: l.amount ?? (rawLines.length === 1 ? voucher.amount : null),
    }))
    .filter((l) => Boolean(l.paymentMethod || l.channel || l.accountKind));

  const distinctMethods = Array.from(new Set(lineMethods.map((l) => String(l.paymentMethod ?? '').trim().toUpperCase()).filter(Boolean)));
  const effectivePaymentMethod = distinctMethods.length === 1 && distinctMethods[0] === 'CHECK'
    ? 'CHECK'
    : checks.length > 0 && distinctMethods.length === 0
      ? 'CHECK'
      : voucher.payment_method;

  return {
    voucherNo: voucher.voucher_no,
    voucherType: voucher.voucher_type,
    voucherDate: voucher.voucher_date,
    status: voucher.status ?? undefined,
    cancelledAt: voucher.cancelled_at ?? undefined,
    partyName: voucher.party_name,
    partyType: voucher.party_type ?? undefined,
    amount: voucher.amount,
    currencyCode: voucher.currency_code,
    exchangeRateToUsd: voucher.exchange_rate_to_usd ?? undefined,
    amountUsd: voucher.amount_usd ?? undefined,
    conversion: voucher.converted_amount && voucher.convert_to_currency_code && voucher.convert_rate
      ? { amount: voucher.converted_amount, currencyCode: voucher.convert_to_currency_code, rate: voucher.convert_rate } : null,
    cashboxName: voucher.cashbox_name ?? undefined,
    accountsSummary: voucherAccountsSummary(methodSource) || undefined,
    paymentMethod: effectivePaymentMethod,
    paymentMethodLabel: voucherPaymentMethodLabel(methodSource),
    paymentLines,
    purpose: voucher.purpose ?? undefined,
    description: voucher.description,
    referenceDocumentNo: voucher.reference_document_no ?? undefined,
    checks: checks.length ? checks : undefined,
    lineMethods: lineMethods.length ? lineMethods : undefined,
  };
}
