import { BRAND } from '../../branding';
import type { RegisterPrintRow } from '../api/customersApi';

const FONT = "Tahoma, Arial, 'Segoe UI', 'Arabic Typesetting', sans-serif";
const NAVY = '#4C3890';
const GOLD = '#B89854';

const esc = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = (n: number) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export type CustomerFileMode = 'full' | 'delivery';

export interface CustomerFileInput {
  /** افتراضياً عميل؛ «مورد» يبدّل العناوين ويخفي المندوب. */
  partyKind?: 'CUSTOMER' | 'SUPPLIER';
  /** مواقع الطرف (اسم + رابط) — بيانات غير مالية تُطبع في الملفين. */
  locations?: Array<{ name: string; url: string }>;
  /** أرصدة المورد لكل عملة (للملف الكامل فقط ولمن يملك الصلاحية). */
  supplierBalances?: Array<{ currency: string; amount: number; side: 'WE_OWE' | 'OWES_US' | 'ZERO' }>;
  customer: RegisterPrintRow;
  branchName: string;
  dateText: string;
  /** «الملف الكامل» يضمّ المالية فقط إن أُرسلت (finance موجودة) — لا تُحسب ولا تُعرض لغير المخوَّل. */
}

const STYLE = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { font-family: ${FONT}; color: #1f1f1f; background: #fff; direction: rtl; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  .title { font-size: 24px; font-weight: 900; color: ${NAVY}; margin-bottom: 4px; }
  .meta { font-size: 11px; line-height: 1.6; }
  .meta b { color: ${NAVY}; }
  .brand-logo { height: 70px; width: auto; object-fit: contain; }
  .gold { height: 1.5px; background: ${GOLD}; margin: 6px 0 12px; }
  h3 { font-size: 13px; color: #fff; background: ${NAVY}; padding: 5px 10px; margin: 14px 0 6px; border-radius: 3px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0; border: 1px solid #ddd6ee; }
  .f { padding: 8px 10px; border-bottom: 1px solid #ece7f6; font-size: 12px; }
  .f:nth-child(odd) { border-left: 1px solid #ece7f6; }
  .f .k { display: block; font-size: 10px; color: #6b5fa5; margin-bottom: 2px; }
  .f .v { font-weight: 700; }
  .f.wide { grid-column: 1 / -1; border-left: none; }
  .ltr { direction: ltr; unicode-bidi: embed; text-align: right; }
  table { width: 100%; border-collapse: collapse; }
  th { background: #efeaf8; color: ${NAVY}; font-size: 11px; padding: 6px; border: 1px solid #ddd6ee; }
  td { font-size: 12px; padding: 6px; border: 1px solid #ddd6ee; text-align: center; direction: ltr; font-weight: 700; }
  .big .f { padding: 16px 14px; font-size: 20px; }
  .big .f .k { font-size: 12px; }
  .big .f .v { font-weight: 900; line-height: 1.5; }
  .big .notes .v { font-size: 17px; font-weight: 600; white-space: pre-wrap; }
  .foot { margin-top: 18px; font-size: 10px; color: #777; text-align: center; }
`;

function head(title: string, input: CustomerFileInput): string {
  return `<div class="head">
    <div><div class="title">${esc(title)}</div>
    <div class="meta"><b>الفرع:</b> ${esc(input.branchName || '—')} &nbsp;|&nbsp; <b>التاريخ:</b> ${esc(input.dateText)}</div></div>
    <img class="brand-logo" src="${BRAND.logoInline}" alt="${esc(BRAND.name)}" />
  </div><div class="gold"></div>`;
}

function locationsHtml(input: CustomerFileInput): string {
  const l = input.locations ?? [];
  if (!l.length) return '';
  return `<div class="f wide"><span class="k">المواقع</span><span class="v">${l.map((x) => `${esc(x.name)}: <span class="ltr">${esc(x.url)}</span>`).join('<br/>')}</span></div>`;
}

/** بيانات التسليم فقط (الاسم/الهاتف/العنوان/الملاحظات) — بلا أي معلومة مالية ولا تصنيفات. جسم الصفحة قابل للإلحاق خلف الإرسالية. */
export function renderCustomerDeliveryBodyHtml(input: CustomerFileInput): string {
  const c = input.customer;
  return `<section class="delivery-page">
    ${head('بيانات التسليم', input)}
    <div class="grid big">
      <div class="f wide"><span class="k">${input.partyKind === 'SUPPLIER' ? 'اسم المورد' : 'اسم العميل'}</span><span class="v">${esc(c.name)}</span></div>
      <div class="f"><span class="k">الهاتف</span><span class="v ltr">${esc(c.phone || '—')}</span></div>
      <div class="f"><span class="k">${input.partyKind === 'SUPPLIER' ? 'كود المورد' : 'كود العميل'}</span><span class="v ltr">${esc(c.code)}</span></div>
      <div class="f wide"><span class="k">العنوان</span><span class="v">${esc(c.address || '—')}</span></div>
      ${locationsHtml(input)}
      <div class="f wide notes"><span class="k">ملاحظات</span><span class="v">${esc(c.notes || '—')}</span></div>
    </div>
    <div class="foot">${esc(BRAND.name)}</div>
  </section>`;
}

export function deliveryPageStyles(): string {
  return STYLE;
}

/** الملف الكامل: البيانات الأساسية + التصنيفات + (المعلومات المالية لكل عملة إن وُجدت ضمن بيانات الصف — أي إن كان المستخدم مخوّلاً). */
export function renderCustomerFullBodyHtml(input: CustomerFileInput): string {
  const c = input.customer;
  const fin = c.finance;
  const sb = input.supplierBalances;
  const supplierFinance = sb
    ? `<h3>الأرصدة (لكل عملة على حدة)</h3><table><thead><tr><th>العملة</th><th>الرصيد</th><th>الاتجاه</th></tr></thead><tbody>${sb.length ? sb.map((x) => `<tr><td>${esc(x.currency)}</td><td>${money(Math.abs(x.amount))}</td><td>${x.side === 'WE_OWE' ? 'علينا' : x.side === 'OWES_US' ? 'لنا' : '—'}</td></tr>`).join('') : '<tr><td colspan="3">لا أرصدة</td></tr>'}</tbody></table>`
    : '';
  const finance = fin
    ? `<h3>المعلومات المالية (لكل عملة على حدة)</h3>
       <table><thead><tr><th>العملة</th><th>الرصيد السابق</th><th>قيمة الطلبات</th><th>المدفوعات</th><th>الرصيد المتبقي</th></tr></thead>
       <tbody>${fin.length ? fin.map((x) => `<tr><td>${esc(x.currency)}</td><td>${money(x.previousBalance)}</td><td>${money(x.ordersValue)}</td><td>${money(x.payments)}</td><td>${money(x.remaining)}</td></tr>`).join('') : '<tr><td colspan="5">لا توجد حركات مالية</td></tr>'}</tbody></table>`
    : '';
  return `<section class="file-page">
    ${head(input.partyKind === 'SUPPLIER' ? 'ملف المورد' : 'ملف العميل', input)}
    <h3>البيانات الأساسية</h3>
    <div class="grid">
      <div class="f wide"><span class="k">الاسم</span><span class="v">${esc(c.name)}</span></div>
      <div class="f"><span class="k">الكود</span><span class="v ltr">${esc(c.code)}</span></div>
      <div class="f"><span class="k">الحالة</span><span class="v">${c.isActive ? 'نشط' : 'موقوف'}</span></div>
      <div class="f"><span class="k">الهاتف</span><span class="v ltr">${esc(c.phone || '—')}</span></div>
      <div class="f"><span class="k">البريد الإلكتروني</span><span class="v ltr">${esc(c.email || '—')}</span></div>
      <div class="f wide"><span class="k">العنوان</span><span class="v">${esc(c.address || '—')}</span></div>
      <div class="f"><span class="k">التصنيف</span><span class="v">${c.categories.length ? c.categories.map((x) => esc(x.name)).join('، ') : 'غير مصنف'}</span></div>
      ${input.partyKind === 'SUPPLIER' ? '' : `<div class="f"><span class="k">مندوب المبيعات</span><span class="v">${esc(c.salesRepName || '—')}</span></div>`}
      ${locationsHtml(input)}
      <div class="f wide"><span class="k">ملاحظات</span><span class="v">${esc(c.notes || '—')}</span></div>
    </div>
    ${finance}${supplierFinance}
    <div class="foot">${esc(BRAND.name)}</div>
  </section>`;
}

export function renderCustomerFileA4Html(mode: CustomerFileMode, input: CustomerFileInput): string {
  const body = mode === 'delivery' ? renderCustomerDeliveryBodyHtml(input) : renderCustomerFullBodyHtml(input);
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8" /><title>${mode === 'delivery' ? 'بيانات التسليم' : 'ملف العميل'}</title>
<style>@page { size: A4 portrait; margin: 12mm; }${STYLE}</style></head><body>${body}</body></html>`;
}

/**
 * يلحق صفحة «بيانات التسليم» كصفحة إضافية بعد مستند الإرسالية (ظهر الورقة عند الطباعة على الوجهين).
 * يعمل على مستند HTML كامل: يدرج الصفحة قبل </body> بفاصل صفحة، ويضيف أنماطها مقصورة على .delivery-page.
 */
export function appendDeliveryPageToDocument(html: string, input: CustomerFileInput): string {
  const scoped = STYLE.replace(/(^|\})\s*([^{}@]+)\{/g, (_m, a: string, sel: string) =>
    `${a} ${sel.split(',').map((x) => `.delivery-page ${x.trim()}`).join(', ')}{`);
  const extra = `<style>.delivery-page{break-before:page;page-break-before:always;padding:12mm}${scoped}</style>`;
  const page = renderCustomerDeliveryBodyHtml(input);
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${page}${extra}</body>`);
  return `${html}${extra}${page}`;
}
