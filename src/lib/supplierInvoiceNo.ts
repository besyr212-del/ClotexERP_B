/** الحد الأدنى من فاتورة المورد اللازم لمعرفة إن كان رقمها مستعملاً. */
export interface UsedInvoiceNo { invoice_no: string; supplier_id: string; supplier_invoice_no: string; currency_code: string; status: string; supplier_invoice_date?: string | null; total?: number }

const norm = (s: string) => s.trim().toLowerCase();

/** فاتورة مرحّلة لنفس المورد والعملة بالرقم نفسه (نفس قاعدة الخادم)، أو null. تنبيه مبكر فقط: المنع النهائي على الخادم. */
export function postedInvoiceWithNo<T extends UsedInvoiceNo>(invoices: T[], supplierId: string, no: string, currencies: string[]): T | null {
  if (!norm(no)) return null;
  return invoices.find((i) => i.status === 'POSTED' && i.supplier_id === supplierId && currencies.includes(i.currency_code) && norm(i.supplier_invoice_no) === norm(no)) ?? null;
}

/** رقم مميّز لدفعة ثانية جاءت على الورقة نفسها: 1559 ثم 1559/2 ثم 1559/3. */
export function distinctInvoiceNo(invoices: UsedInvoiceNo[], supplierId: string, no: string, currencies: string[]): string {
  const base = no.trim();
  for (let n = 2; ; n += 1) {
    const candidate = `${base}/${n}`;
    if (!postedInvoiceWithNo(invoices, supplierId, candidate, currencies)) return candidate;
  }
}
