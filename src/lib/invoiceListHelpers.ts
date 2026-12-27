/**
 * يحدّد ما إذا كان ينبغي فتح الفاتورة المشار إليها في رابط ?invoice=<id> تلقائياً.
 * بعد إغلاق البطاقة أو اعتماد الفاتورة لا يُعاد فتحها لنفس المعرّف عند تغيير الصفحة أو التحديث الحي،
 * بينما يفتح أي رابط لفاتورة أخرى طبيعياً.
 */
export function shouldOpenDeepLinkInvoice(
  deepInvoice: string | null | undefined,
  dismissedDeepInvoice: string | null | undefined,
): boolean {
  if (!deepInvoice) return false;
  return deepInvoice !== dismissedDeepInvoice;
}

/**
 * يحسب رقم الصفحة الصالح بعد تحديث إجمالي النتائج (في التحديث العادي أو الصامت):
 * إذا نقص العدد وصارت الصفحة الحالية بعد الأخيرة، يعيد رقم الصفحة الأخيرة بدل قائمة فارغة.
 */
export function clampPageToTotal(currentPage: number, total: number, pageSize: number): number {
  const safeSize = Math.max(1, pageSize);
  const maxPage = Math.max(1, Math.ceil(Math.max(0, total) / safeSize));
  if (currentPage < 1) return 1;
  return currentPage > maxPage ? maxPage : currentPage;
}

export interface InvoiceStatementListItem {
  id: string;
  invoiceNo: string;
  invoiceDate: string;
  partyName: string;
  totalAmount: number;
  currencyCode: string;
  invoiceType: 'sale' | 'purchase';
}

/**
 * يطابق البحث المحلي في كشف الفواتير ضمن المحمّل (بما في ذلك التاريخ ونوع الفاتورة)
 * ثم يدمجه مع نتائج البحث من الخادم بلا تكرار بالمعرّف.
 */
export function filterAndMergeStatementInvoices(
  loadedRows: readonly InvoiceStatementListItem[],
  serverSearchRows: readonly InvoiceStatementListItem[],
  searchTerm: string,
): InvoiceStatementListItem[] {
  const term = String(searchTerm || '').trim().toLowerCase();
  if (!term) return [...loadedRows];

  const localMatches = loadedRows.filter(
    (entry) =>
      entry.invoiceNo.toLowerCase().includes(term)
      || entry.partyName.toLowerCase().includes(term)
      || entry.invoiceDate.toLowerCase().includes(term)
      || entry.invoiceType.toLowerCase().includes(term),
  );

  const byId = new Map<string, InvoiceStatementListItem>();
  for (const row of serverSearchRows) byId.set(row.id, row);
  for (const row of localMatches) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }

  return [...byId.values()].sort((a, b) => {
    const ad = Date.parse(a.invoiceDate || '');
    const bd = Date.parse(b.invoiceDate || '');
    if (Number.isFinite(ad) && Number.isFinite(bd) && ad !== bd) return bd - ad;
    return b.invoiceNo.localeCompare(a.invoiceNo);
  });
}
