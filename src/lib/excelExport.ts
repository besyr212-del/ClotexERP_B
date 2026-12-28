import * as XLSX from 'xlsx';

/**
 * تصدير Excel عام من نفس HTML الذي يُبنى منه PDF/الطباعة: الجداول والعناوين والإجماليات كما هي بلا قالب جديد.
 *  - الكميات والأسعار والأرصدة تُحوَّل إلى أرقام حقيقية (فواصل الآلاف تُزال) لتكون قابلة للجمع.
 *  - الباركودات والأكواد التي تبدأ بصفر (أو الأرقام الطويلة ≥ 13 خانة) تبقى نصوصاً فلا تضيع أصفارها.
 *  - خلية تحمل data-value تُصدَّر بقيمتها (رصيد معروض بجهته «مدين/دائن» يبقى رقماً بإشارته).
 *  - مقاطع الصفحة العلوية (العناوين/الفقرات) تُصدَّر كصفوف نصية قبل الجداول بالترتيب نفسه.
 */
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const normDigits = (s: string) => s.replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d))).replace(/٫/g, '.').replace(/٬/g, ',');

/** نص خلية → قيمة Excel: رقم فعلي أو نص. */
export function cellValue(raw: string): string | number {
  const t = raw.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  const n = normDigits(t);
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(n)) return Number(n.replace(/,/g, ''));
  if (/^-?\d+(\.\d+)?$/.test(n)) {
    const digits = n.replace(/^-/, '').replace(/\..*$/, '');
    if (/^0\d/.test(digits) || digits.length >= 13) return t; // كود/باركود بأصفار بادئة أو رقم طويل
    return Number(n);
  }
  return t;
}

/** أعمدة هويّات (باركود/كود/رقم/تسلسلي/لوط…) تبقى نصاً دائماً حتى لو بدت أرقاماً بلا أصفار. */
const IDENTITY_HEADER = /(باركود|barcode|كود|code|رقم|serial|تسلسل|لوط|lot|\bno\b|#)/i;

const isInTable = (el: Element) => !!el.parentElement?.closest('table');

export function htmlToSheetRows(html: string): Array<Array<string | number>> {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,noscript').forEach((n) => n.remove());
  const rows: Array<Array<string | number>> = [];
  const hdrCenter = doc.querySelector('.hdr-center');
  if (hdrCenter) {
    const titleText = (hdrCenter.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (titleText) rows.push([titleText]);
  }
  const hdrBoxes = Array.from(doc.querySelectorAll('.hdr-box'));
  if (hdrBoxes.length) {
    for (const box of hdrBoxes) {
      const text = (box.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      if (text) rows.push([text]);
    }
    rows.push([]);
  } else if (rows.length) {
    rows.push([]);
  }
  const walk = (node: Element) => {
    for (const el of Array.from(node.children)) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'table') {
        if (rows.length && rows[rows.length - 1].length) rows.push([]);
        const textCols = new Set<number>();
        let headerSeen = false;
        for (const tr of Array.from(el.querySelectorAll('tr'))) {
          if (tr.closest('table') !== el) continue; // لا نكرر جداول متداخلة
          const out: Array<string | number> = [];
          const isHeaderRow = !headerSeen && Array.from(tr.children).some((c) => c.tagName.toLowerCase() === 'th');
          for (const c of Array.from(tr.children)) {
            if (!/^(td|th)$/i.test(c.tagName)) continue;
            const raw = c.getAttribute('data-value') ?? (c as HTMLElement).innerText ?? c.textContent ?? '';
            if (isHeaderRow) { if (IDENTITY_HEADER.test(raw)) textCols.add(out.length); out.push(cellValue(raw)); }
            else if (textCols.has(out.length)) out.push(raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim());
            else out.push(cellValue(raw));
            const span = Number((c as HTMLTableCellElement).colSpan) || 1;
            for (let i = 1; i < span; i++) out.push('');
          }
          if (isHeaderRow) headerSeen = true;
          if (out.some((v) => v !== '')) rows.push(out);
        }
        rows.push([]);
      } else if (/^(h1|h2|h3|h4|h5|p|li)$/.test(tag) && !isInTable(el)) {
        const t = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (t) rows.push([t]);
      } else walk(el);
    }
  };
  walk(doc.body);
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return rows;
}

export function exportHtmlToExcel(html: string, fileName: string, sheetName = 'Sheet1') {
  const rows = htmlToSheetRows(html);
  if (!rows.length) throw new Error('لا توجد بيانات جدولية لتصديرها');
  const ws = XLSX.utils.aoa_to_sheet(rows);
  // النصوص صريحة (t='s') حتى لا يحوّلها Excel إلى أرقام عند الفتح
  for (const addr of Object.keys(ws)) { if (addr[0] === '!') continue; const c = ws[addr]; if (typeof c.v === 'string') c.t = 's'; }
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, ws, sheetName.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Sheet1');
  const safe = fileName.replace(/\.(pdf|xlsx)$/i, '').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120) || 'export';
  XLSX.writeFile(wb, `${safe}.xlsx`);
}

/** صفوف جاهزة (مصفوفة صفوف) → Excel: الأرقام تبقى أرقاماً، والنصوص (باركود/كود) نصوصاً. */
export function exportRowsToExcel(rows: Array<Array<string | number | null | undefined>>, fileName: string, sheetName = 'Sheet1') {
  const ws = XLSX.utils.aoa_to_sheet(rows.map((r) => r.map((v) => (v == null ? '' : v))));
  for (const addr of Object.keys(ws)) { if (addr[0] === '!') continue; const c = ws[addr]; if (typeof c.v === 'string') c.t = 's'; }
  const wb = XLSX.utils.book_new();
  wb.Workbook = { Views: [{ RTL: true }] };
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31) || 'Sheet1');
  XLSX.writeFile(wb, `${fileName.replace(/\.(pdf|xlsx)$/i, '')}.xlsx`);
}
