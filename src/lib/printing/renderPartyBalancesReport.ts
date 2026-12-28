import { arabicText, cellText, nf, sideWord, signWord, summaryCards, type ReportText, type ColDef, type CurrencyGroup, type ReportKind, type Section } from '../partyBalancesReportModel';
import type { PartyBalancesSummary } from '../api/partyBalancesApi';

const esc = (v: unknown): string => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface PartyBalancesPrintInput {
  kind: ReportKind;
  mode: 'compact' | 'detailed';
  orientation: 'portrait' | 'landscape';
  title: string;
  company: string;
  date: string;
  filters: string;
  logoSrc?: string;
  cols: ColDef[];
  groups: CurrencyGroup[];
  summary: PartyBalancesSummary[];
  /** الطباعة من المتصفح: ترقيم الصفحات عبر @page. أما PDF الخادم فيضيف تذييله بنفسه (data-clotex-doc). */
  browserPrint?: boolean;
  /** لغة التقرير واتجاهه؛ الافتراضي عربي من اليمين. */
  lang?: 'ar' | 'tr';
  t?: ReportText;
}

/**
 * تقرير الذمم A4 (عمودي/أفقي): بطاقات الملخص ثم لكل عملة قسم «مدين» فقسم «دائن» بفاصل مظلل بعرض الصفحة،
 * إجمالي لكل قسم وصافي نهائي. عناوين الأعمدة تتكرر بكل صفحة والصف لا ينقسم، والنص حقيقي (قابل للبحث/النسخ).
 */
export function renderPartyBalancesReportHtml(i: PartyBalancesPrintInput): string {
  const { cols, t: tx = arabicText, lang = 'ar' } = i;
  const rtl = lang === 'ar';
  const [start, end] = rtl ? ['right', 'left'] : ['left', 'right'];
  const toneCls = (c: ColDef, side?: string): string =>
    c.tone === 'pending' ? ' t-pending' : c.tone === 'danger' ? ' t-danger' : c.type === 'bal' || c.type === 'signed' ? (side === 'OWES_US' ? ' t-debit' : side === 'WE_OWE' ? ' t-credit' : '') : '';
  const isNum = (c: ColDef) => c.type === 'num' || c.type === 'bal' || c.type === 'signed';
  const th = cols.map((c) => `<th class="${isNum(c) ? 'n' : ''}">${esc(c.label)}</th>`).join('');
  const section = (sec: Section): string => {
    const rows = sec.items.map((e, idx) => `<tr>${cols.map((c) => {
      const v = cellText(c, e, idx + 1, tx);
      const zero = isNum(c) && c.tone && c.tone !== 'debit' && /^0\.00$/.test(v);
      return `<td class="${isNum(c) ? 'n' : ''}${zero ? '' : toneCls(c, e.c.side)}${c.key === 'name' ? ' nm' : ''}${c.key === 'notes' ? ' nt' : ''}">${esc(v)}</td>`;
    }).join('')}</tr>`).join('');
    const total = `<tr class="tot">${cols.map((c, idx) => {
      if (idx === 0) return `<td colspan="${Math.min(2, cols.length)}" class="lb">${esc(sec.subtotalLabel)}</td>`;
      if (idx === 1 && cols.length > 1) return '';
      const t = sec.totals[c.key];
      const txt = t === undefined ? '' : c.type === 'bal' ? `${nf(t)} ${sideWord(sec.side, tx)}` : c.type === 'signed' ? `${nf(Math.abs(t))} ${signWord(t, tx)}` : nf(t);
      return `<td class="n${t === undefined ? '' : toneCls(c, sec.side)}">${esc(txt)}</td>`;
    }).join('')}</tr>`;
    return `<table class="sec s-${sec.side}"><thead><tr class="band"><th colspan="${cols.length}">${esc(sec.band)}</th></tr><tr>${th}</tr></thead><tbody>${rows}${total}</tbody></table>`;
  };
  const cards = (s: PartyBalancesSummary) => `<div class="cards">${summaryCards(i.kind, s, tx).map((c) => `<div class="card c-${c.tone}"><div class="cl">${esc(c.label)}</div><div class="cv">${esc(c.value)}</div>${c.hint ? `<div class="ch">${esc(c.hint)}</div>` : ''}</div>`).join('')}</div>`;
  const body = i.groups.map((g) => {
    const s = i.summary.find((x) => x.currency === g.currency);
    return `<h3 class="ccy">${esc(tx('currencyLine', { currency: '' }))}<span dir="ltr">${esc(g.currency)}</span></h3>${s ? cards(s) : ''}${g.sections.map(section).join('')}
      <div class="net"><span>${esc(tx('netFinal'))} (${esc(g.currency)})</span><b dir="ltr">${nf(Math.abs(g.net))} ${esc(signWord(g.net, tx))}</b></div>`;
  }).join('') || `<p class="empty">${esc(tx('print.empty'))}</p>`;
  const land = i.orientation === 'landscape';
  const fs = i.mode === 'detailed' ? (land ? 9 : 7.5) : land ? 11 : 11.5;
  const doc = i.browserPrint ? '' : ` data-clotex-doc="party-balances" data-page-label="${esc(tx('print.page'))}" data-of-label="${esc(tx('print.of'))}"`;
  return `<!doctype html>
<html lang="${lang}" dir="${rtl ? 'rtl' : 'ltr'}"${doc}>
<head><meta charset="utf-8" /><title>${esc(i.title)}</title>
<style>
  @page { size: A4 ${i.orientation}; margin: 7mm 7mm ${i.browserPrint ? '12mm' : '11mm'} 7mm;${i.browserPrint ? ` @bottom-${end} { content: counter(page) " / " counter(pages); font: 9px Tahoma, Arial; color: #475569; }` : ''} }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Tahoma, Arial, sans-serif; color: #0f172a; font-size: ${fs}px; line-height: 1.35; }
  .head { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #4C3890; padding-bottom: 4px; margin-bottom: 5px; gap: 8px; }
  .head img { height: ${land ? 46 : 56}px; width: auto; max-width: 40%; object-fit: contain; }
  .ttl { text-align: center; flex: 1; } .ttl h1 { margin: 0; font-size: 17px; font-weight: 800; color: #4C3890; }
  .meta { font-size: 10px; color: #475569; margin-top: 2px; }
  .ccy { margin: 8px 0 4px; font-size: 14px; font-weight: 800; color: #1e293b; }
  .cards { display: grid; grid-template-columns: repeat(${land ? 5 : 3}, 1fr); gap: 4px; margin-bottom: 6px; }
  .card { border: 1px solid #e2e8f0; border-radius: 4px; padding: 3px 6px; break-inside: avoid; background: #f8fafc; }
  .cl { font-size: 9px; color: #475569; } .cv { font-size: 13px; font-weight: 800; direction: ltr; text-align: ${start}; } .ch { font-size: 8px; color: #64748b; }
  .c-pending { border-color: #fdba74; background: #fff7ed !important; } .c-pending .cv { color: #c2410c; }
  .c-danger { border-color: #fca5a5; background: #fef2f2 !important; } .c-danger .cv { color: #b91c1c; }
  .c-debit { border-color: #fecdd3; background: #fff1f2 !important; } .c-debit .cv { color: #be123c; }
  .c-credit { border-color: #a7f3d0; background: #ecfdf5 !important; } .c-credit .cv { color: #047857; }
  .c-net { background: #f3effb !important; border-color: #c4b5fd; } .c-net .cv { color: #4C3890; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 6px; }
  th, td { border: 1px solid #e2e8f0; padding: 2px 4px; text-align: ${start}; vertical-align: middle; }
  th { background: #4C3890 !important; color: #ffffff !important; font-weight: 700; font-size: ${fs - 0.5}px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  tbody tr:nth-child(even) { background: #f8fafc; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .n { direction: ltr; text-align: ${start}; white-space: nowrap; } .nm { font-weight: 700; } .nt { font-size: ${fs - 1}px; max-width: 90px; }
  tr.band th { text-align: center; font-size: 13px; font-weight: 800; padding: 4px; letter-spacing: 0.5px; }
  .s-OWES_US tr.band th { background: #ffe4e6 !important; color: #9f1239 !important; } .s-WE_OWE tr.band th { background: #d1fae5 !important; color: #065f46 !important; } .s-ZERO tr.band th { background: #f1f5f9 !important; color: #334155 !important; }
  tr.tot td { background: #f8fafc !important; font-weight: 800; border-top: 2px solid #94a3b8; } .lb { text-align: ${start}; }
  .t-pending { color: #c2410c; font-weight: 700; } .t-danger { color: #b91c1c; font-weight: 700; } .t-debit { color: #be123c; font-weight: 700; } .t-credit { color: #047857; font-weight: 700; }
  .net { display: flex; justify-content: space-between; border: 1.5px solid #4C3890; background: #f3effb !important; color: #4C3890; border-radius: 4px; padding: 5px 8px; font-size: 14px; font-weight: 800; margin-bottom: 8px; break-inside: avoid; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .empty { text-align: center; color: #64748b; padding: 20px; }
</style></head>
<body>
  <div class="head"><div class="ttl"><h1>${esc(i.title)}</h1><div class="meta">${esc(i.company)} — ${esc(i.date)}</div><div class="meta">${esc(tx('excel.filters', { value: i.filters }))}</div></div>${i.logoSrc ? `<img src="${i.logoSrc}" alt="" />` : ''}</div>
  ${body}
</body></html>`;
}
