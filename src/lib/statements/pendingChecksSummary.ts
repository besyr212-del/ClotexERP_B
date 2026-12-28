import type { PartyStatementData } from '../api/partyStatementsApi';

/** ملخص الشيكات قيد التحصيل لكشف حساب عميل: الرصيد الحالي (الشيك مخصوم منه منذ استلامه) + مجموع ما لم يُحصَّل + الرصيد إن لم يُحصَّل. */
export interface PendingChecksSummary {
  currency: string;
  currentBalance: number;
  pendingTotal: number;
  expectedBalance: number;
  checks: { checkNo: string; bankName: string; dueDate: string; amount: number; statusLabel: string; voucherNo: string }[];
}

export const pendingCheckStatusLabel = (status: string): string =>
  status === 'PAID_OUT' ? 'مظهّر لطرف — لم يُحصَّل بعد' : status === 'DEPOSITED' ? 'مودع بالبنك — قيد التحصيل' : status === 'RECEIVED' ? 'مستلم — قيد التحصيل' : status;

export function buildPendingChecksSummary(st: PartyStatementData | null | undefined, currency: string): PendingChecksSummary | null {
  const list = st?.pendingChecks ?? [];
  if (!st || list.length === 0) return null;
  const pendingTotal = st.totals.pendingChecksTotal ?? 0;
  // الخادم يجمع بالعملة الأصلية أو بالدولار حسب الكشف: نعرض لكل شيك العمود الذي يطابق الإجمالي
  const sumOriginal = list.reduce((s, c) => s + c.amount, 0);
  const useOriginal = Math.abs(sumOriginal - pendingTotal) < 0.01;
  return {
    currency,
    currentBalance: st.totals.closingBalance,
    pendingTotal,
    expectedBalance: st.totals.expectedBalance ?? st.totals.closingBalance + pendingTotal,
    checks: list.map((c) => ({
      checkNo: c.checkNo, bankName: c.bankName, dueDate: c.dueDate, voucherNo: c.voucherNo,
      amount: useOriginal ? c.amount : c.amountUsd, statusLabel: pendingCheckStatusLabel(c.status),
    })),
  };
}

const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** HTML لقوالب الطباعة/PDF (يُلحق بقسم الشرائط). فارغ إن لم توجد شيكات قيد التحصيل. */
export function renderPendingChecksSummaryHtml(s: PendingChecksSummary | null, sides: { debit: string; credit: string }): string {
  if (!s) return '';
  const side = (n: number) => (n >= 0 ? sides.debit : sides.credit);
  const rows = s.checks.map((c) => `<tr><td>${esc(c.checkNo)}</td><td>${esc(c.bankName)}</td><td>${esc(c.dueDate)}</td><td>${esc(c.voucherNo)}</td><td>${esc(c.statusLabel)}</td><td style="text-align:left">${money(c.amount)} ${esc(s.currency)}</td></tr>`).join('');
  return `<div style="margin:8px 0;padding:8px;border:1px solid #f5d98a;background:#fffbeb;font-size:12px">
    <div style="font-weight:bold;margin-bottom:4px">الشيكات قيد التحصيل (مخصومة من الرصيد وما زالت غير محصّلة)</div>
    <div>الرصيد الحالي: <b>${money(Math.abs(s.currentBalance))} ${esc(s.currency)}</b> (${esc(side(s.currentBalance))})
      — خُصمت منه شيكات لم تُحصَّل بعد: <b>${money(s.pendingTotal)} ${esc(s.currency)}</b>
      — الرصيد إن لم تُحصَّل: <b>${money(Math.abs(s.expectedBalance))} ${esc(s.currency)}</b> (${esc(side(s.expectedBalance))})</div>
    <table style="width:100%;border-collapse:collapse;margin-top:4px;font-size:11px"><thead><tr><th>رقم الشيك</th><th>البنك</th><th>الاستحقاق</th><th>السند</th><th>الحالة</th><th>القيمة</th></tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}
