/** قراءة بطلب POST (قائمة معرّفات أو معاينة): لو عُدّت كتابة لأعادت كل شاشة مفتوحة الجلب، وشاشتا مخزون فيهما أتواب محددة تحدّثان بعضهما بلا توقف. */
const READ_ONLY_POST = /\/(?:bulk-lookup|season-lookup|compensations\/suggest|preview|preview-[\w-]+|[\w-]+-preview)\/?$/;

/** يحوّل مسار كتابة ناجحة إلى المواضيع المتأثرة (ليس بيانات: أسماء وحدات فقط). */
export function topicsForWrite(method: string, url: string): string[] {
  if (method === 'GET' || method === 'OPTIONS' || method === 'HEAD') return [];
  const p = url.split('?')[0];
  if (READ_ONLY_POST.test(p)) return [];
  const has = (...x: string[]) => x.some((e) => p.startsWith('/api/' + e));
  if (has('live', 'auth', 'chat', 'presence', 'edit-requests', 'entry-drafts', 'ai', 'v1/ai', 'platform', 'system', 'activation')) return [];
  const t = new Set<string>(['notifications']);
  const add = (...x: string[]) => x.forEach((e) => t.add(e));
  if (has('sales-invoices', 'returns', 'customer-discounts')) add('sales', 'inventory', 'customers', 'accounts', 'pricing', 'reservations', 'treasury');
  else if (has('purchase-invoices', 'purchase-receiving', 'purchases')) add('purchases', 'inventory', 'suppliers', 'accounts', 'pricing', 'treasury');
  else if (has('stock-reservations')) add('reservations', 'sales', 'inventory', 'pricing');
  // القص يبيع: بسعر ينشئ فاتورة، وبلا سعر يدخل قائمة التسعير
  else if (has('inventory/rolls/cut')) add('inventory', 'sales', 'pricing', 'customers', 'accounts', 'treasury');
  else if (has('inventory/rolls/general-costs')) add('inventory', 'sales', 'accounts', 'external', 'pricing');
  else if (has('customer-orders')) add('orders', 'reservations', 'inventory', 'customers');
  else if (has('samples', 'sample-work', 'direct-mfg')) add('samples', 'orders', 'production', 'inventory');
  else if (has('supplier-external', 'external-jobs', 'external-billing', 'external-job-matching', 'intake-operations', 'intake-dispatch-slips', 'stock-cuts', 'inspection', 'inventory-movements-log', 'manufacturing')) add('external', 'inventory', 'suppliers', 'accounts', 'production', 'pricing');
  else if (has('cashboxes', 'cashbox-transfers', 'vouchers', 'checks', 'check-images', 'expenses', 'custody', 'custody-settlements', 'partner-accounts', 'exchange-rates', 'finance')) add('treasury', 'accounts', 'customers', 'suppliers');
  else if (has('payroll', 'attendance')) add('hr', 'treasury', 'accounts');
  else if (has('inventory', 'warehouses', 'warehouse-locations', 'warehouse-zones', 'stocktake', 'fabric', 'yarn', 'labels', 'cartela', 'cartela-custody')) add('inventory');
  else if (has('customers', 'party-logs')) add('customers', 'accounts');
  else if (has('suppliers')) add('suppliers', 'accounts');
  else if (has('accounts-tree', 'accounting-reports', 'accounting-period-lock', 'financial-audit', 'reports')) add('accounts');
  else add('misc');
  return [...t];
}
