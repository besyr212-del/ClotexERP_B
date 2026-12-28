import { BRAND } from '../../branding';
import { fmtDateTime } from '../dateFormat';
import { getBranchPrintInfo } from './branchPrintInfo';
import { PRINT_COLOR_EXACT_CSS } from './documentPrint';
import type { PartyAuditLogRow, PartyAuditSide, PartyAuditSummary } from '../api/partyLogsApi';

const FONT = "Tahoma, Arial, 'Segoe UI', 'Arabic Typesetting', sans-serif";
const NAVY = '#4C3890';
const GOLD = '#B89854';

const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const money = (n: number | null) => {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return (Math.round(Number(n) * 100) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
};

const amountCellText = (r: PartyAuditLogRow): string => {
  if (r.amount !== null && r.amount !== undefined && Number.isFinite(Number(r.amount))) {
    return money(r.amount);
  }
  if (r.amountKind === 'PENDING_PRICING') return 'بانتظار التسعير';
  if (r.amountKind === 'NON_FINANCIAL') return 'غير مالية';
  if (r.amountKind === 'UNSPECIFIED') return 'غير محدد';
  if (r.amountKind === 'REDACTED') return 'محجوب';
  return '—';
};

export interface PartyAuditPrintInput {
  side: PartyAuditSide;
  companyName: string;
  rows: PartyAuditLogRow[];
  summary: PartyAuditSummary;
  canSeeCost: boolean;
  filterLabels: string[];
  printedBy?: string | null;
}

export function renderPartyAuditLogA4(input: PartyAuditPrintInput): string {
  const { side, companyName, rows, summary, canSeeCost, filterLabels, printedBy } = input;
  const branch = getBranchPrintInfo();
  const title = side === 'customers' ? 'سجل رقابة وتدقيق العملاء (للقراءة فقط)' : 'سجل رقابة وتدقيق الموردين (للقراءة فقط)';
  const partyColLabel = side === 'customers' ? 'العميل' : 'المورد';
  const generatedAt = fmtDateTime(new Date());
  const logoSrc = BRAND.logoInline;

  const filterChips = filterLabels.length
    ? `<div class="filters"><strong>نطاق التصفية:</strong> ${filterLabels.map((f) => `<span class="chip">${esc(f)}</span>`).join(' ')}</div>`
    : `<div class="filters"><strong>نطاق التصفية:</strong> جميع السجلات</div>`;

  const kpiCards = [
    { label: 'إجمالي العمليات', value: summary.total },
    { label: 'حسابات جديدة', value: summary.accountsCreated },
    { label: 'عمليات مالية', value: summary.financialOps },
    { label: 'تعديلات الأسعار', value: summary.priceEdits },
    { label: 'التعديلات', value: summary.modifications },
    { label: 'المرتجعات', value: summary.returns },
    { label: 'الإلغاءات', value: summary.cancellations },
    { label: 'تعطيل وحذف', value: summary.deletionsAndDisabled },
  ];

  const currencyStrip =
    canSeeCost && summary.currencyTotals.length > 0
      ? `<div class="cur-strip"><strong>المبالغ حسب العملة:</strong> ${summary.currencyTotals
          .map((c) => `<span class="cur-badge">${esc(c.currencyCode)}: ${esc(money(c.totalAmount))} (${c.count})</span>`)
          .join(' ')}<div>مجموع سطور السجل، وليس رصيد حساب: السند الواحد يظهر سطراً عند إنشائه وسطراً عند اعتماده.</div></div>`
      : '';

  const tbody = rows.length
    ? rows
        .map(
          (r, idx) => `
      <tr>
        <td class="c">${idx + 1}</td>
        <td class="nowrap" dir="ltr">${esc(fmtDateTime(r.eventAt))}</td>
        <td>
          <div class="party-name">${esc(r.partyName)}</div>
          ${r.partyDeleted ? '<span class="tag-del">محذوف</span>' : ''}
          ${r.salesRepName ? `<div class="sub">مندوب: ${esc(r.salesRepName)}</div>` : ''}
        </td>
        <td class="mono c">${esc(r.partyCode || '—')}</td>
        <td>${esc(r.activityLabelAr)}</td>
        <td class="mono c">${esc(r.referenceNo || '—')}</td>
        ${
          canSeeCost
            ? `<td class="num">${esc(amountCellText(r))}</td>
               <td class="c">${esc(r.currencyCode || '—')}</td>`
            : ''
        }
        <td>${esc(r.actorName || 'النظام')}</td>
        <td class="c">${esc(r.statusLabelAr)}</td>
        <td class="desc">${esc(r.description)}${r.reason && (canSeeCost || !r.financialRedacted) ? `<div class="sub">السبب: ${esc(r.reason)}</div>` : ''}</td>
      </tr>`,
        )
        .join('')
    : `<tr><td colspan="${canSeeCost ? 11 : 9}" class="empty">لا توجد سجلات مطابقة لمعايير التصفية الحالية.</td></tr>`;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<title>${esc(title)}</title>
<style>
  ${PRINT_COLOR_EXACT_CSS}
  @page { size: A4 landscape; margin: 10mm; }
  * { box-sizing: border-box; }
  body { font-family: ${FONT}; color: #1e293b; margin: 0; font-size: 10.5px; line-height: 1.45; }
  .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2.5px solid ${GOLD}; padding-bottom: 8px; margin-bottom: 10px; }
  .brand-box { display: flex; align-items: center; gap: 10px; }
  .brand-box img { height: 38px; width: auto; }
  .title { font-size: 16px; font-weight: 800; color: ${NAVY}; margin: 0; }
  .meta { font-size: 10px; color: #475569; text-align: left; }
  .filters { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; font-size: 10px; }
  .chip { display: inline-block; background: #ede9fe; color: ${NAVY}; border: 1px solid #ddd6fe; border-radius: 99px; padding: 1px 7px; margin: 1px 2px; font-weight: 700; }
  .kpis { display: grid; grid-template-columns: repeat(8, 1fr); gap: 6px; margin-bottom: 8px; }
  .kpi { border: 1px solid #cbd5e1; border-radius: 6px; padding: 5px 7px; background: #fff; text-align: center; }
  .kpi-lbl { font-size: 9.5px; color: #64748b; font-weight: 700; }
  .kpi-val { font-size: 13px; font-weight: 800; color: ${NAVY}; margin-top: 2px; }
  .cur-strip { background: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 6px; padding: 5px 8px; margin-bottom: 8px; font-size: 10px; }
  .cur-badge { display: inline-block; background: #fff; border: 1px solid #c4b5fd; border-radius: 4px; padding: 1px 6px; margin-inline-start: 6px; font-weight: 700; color: ${NAVY}; }
  table { width: 100%; border-collapse: collapse; table-layout: fixed; }
  thead { display: table-header-group; }
  thead th { background: ${NAVY}; color: #fff; font-weight: 700; font-size: 9.5px; padding: 5px 4px; border: 1px solid #3f2d7a; text-align: right; }
  tbody td { border: 1px solid #cbd5e1; padding: 4px 5px; vertical-align: top; word-wrap: break-word; font-size: 9.5px; }
  tbody tr:nth-child(even) { background: #f8fafc; }
  .c { text-align: center; }
  .num { text-align: left; font-variant-numeric: tabular-nums; font-weight: 700; direction: ltr; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9px; }
  .nowrap { white-space: nowrap; }
  .party-name { font-weight: 700; color: #0f172a; }
  .sub { font-size: 8.5px; color: #64748b; margin-top: 1px; }
  .tag-del { display: inline-block; background: #fee2e2; color: #b91c1c; border-radius: 3px; padding: 0 4px; font-size: 8.5px; font-weight: 700; }
  .empty { text-align: center; padding: 20px; color: #64748b; font-weight: 700; }
  .footer { margin-top: 8px; padding-top: 6px; border-top: 1px solid #e2e8f0; display: flex; justify-content: space-between; font-size: 9px; color: #64748b; }
</style>
</head>
<body>
  <div class="header">
    <div class="brand-box">
      ${logoSrc ? `<img src="${esc(logoSrc)}" alt="${esc(BRAND.name)}" />` : ''}
      <div>
        <h1 class="title">${esc(title)}</h1>
        <div style="font-size:11px;font-weight:700;color:#475569;">${esc(companyName)}</div>
      </div>
    </div>
    <div class="meta">
      <div><strong>تاريخ الطباعة:</strong> <span dir="ltr">${esc(generatedAt)}</span></div>
      ${printedBy ? `<div><strong>المستخدم:</strong> ${esc(printedBy)}</div>` : ''}
      <div><strong>عدد السجلات:</strong> ${rows.length}</div>
      ${branch?.location ? `<div>${esc(branch.location)}</div>` : ''}
    </div>
  </div>

  ${filterChips}

  <div class="kpis">
    ${kpiCards.map((k) => `<div class="kpi"><div class="kpi-lbl">${esc(k.label)}</div><div class="kpi-val">${k.value}</div></div>`).join('')}
  </div>

  ${currencyStrip}

  <table>
    <thead>
      <tr>
        <th style="width:28px;text-align:center;">#</th>
        <th style="width:94px;">التاريخ والساعة</th>
        <th style="width:115px;">${esc(partyColLabel)}</th>
        <th style="width:62px;text-align:center;">الكود</th>
        <th style="width:95px;">نوع العملية</th>
        <th style="width:74px;text-align:center;">المرجع</th>
        ${
          canSeeCost
            ? `<th style="width:68px;text-align:left;">المبلغ</th>
               <th style="width:42px;text-align:center;">العملة</th>`
            : ''
        }
        <th style="width:82px;">الموظف</th>
        <th style="width:64px;text-align:center;">الحالة</th>
        <th>الوصف</th>
      </tr>
    </thead>
    <tbody>${tbody}</tbody>
  </table>

  <div class="footer">
    <span>CLOTEX ERP — سجل رقابة وتدقيق موثّق للقراءة فقط</span>
    <span>${canSeeCost ? 'تقرير كامل بالبيانات المالية' : 'تقرير إداري (البيانات المالية محجوبة حسب الصلاحية)'}</span>
  </div>
</body>
</html>`;
}
