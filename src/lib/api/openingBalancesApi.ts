import { apiFetch } from './client';

export type OpeningSide = 'DEBIT' | 'CREDIT';
export interface CustomersImportRow { name: string; amount: number; side: OpeningSide }
export type CustomersImportStatus =
  | 'READY' | 'CREATE'
  | 'SKIP_DUPLICATE_IN_FILE' | 'SKIP_ZERO' | 'SKIP_INVALID' | 'SKIP_NOT_FOUND' | 'SKIP_TOTAL_ROW'
  | 'SKIP_HAS_OPENING' | 'SKIP_HAS_LEGACY_OPENING' | 'SKIP_NO_CREATE_PERMISSION';
export interface CustomersImportLine { index: number; name: string; amount: number; side: OpeningSide; status: CustomersImportStatus; customerId?: string }
export interface CustomersImportResult {
  applied: boolean;
  lines: CustomersImportLine[];
  totals: { rows: number; ready: number; toCreate: number; skipped: number; debit: number; credit: number; currency: string };
}

export const IMPORT_STATUS_LABEL: Record<CustomersImportStatus, string> = {
  READY: 'زبون موجود — سيُسجَّل رصيده',
  CREATE: 'زبون جديد — سيُنشأ ويُسجَّل رصيده',
  SKIP_DUPLICATE_IN_FILE: 'مكرر داخل الملف — يُتخطّى',
  SKIP_ZERO: 'رصيد صفر — يُتخطّى',
  SKIP_INVALID: 'اسم أو مبلغ غير صالح — يُتخطّى',
  SKIP_NOT_FOUND: 'غير موجود — يُتخطّى',
  SKIP_TOTAL_ROW: 'صف إجمالي/مجموع/صافي وليس طرفاً — لا يُستورد',
  SKIP_HAS_OPENING: 'له رصيد افتتاحي فعّال بنفس العملة — يُتخطّى',
  SKIP_HAS_LEGACY_OPENING: 'له قيد افتتاحي سابق بنفس العملة — يُتخطّى',
  SKIP_NO_CREATE_PERMISSION: 'لا صلاحية للإنشاء — يُتخطّى',
};

/** استيراد أرصدة افتتاحية لزبائن (اسم + رصيد) بلا سندات أو حركات: dryRun=true معاينة بلا كتابة، false تنفيذ ذرّي. */
export async function importCustomerOpeningBalances(payload: {
  currencyCode: string; asOfDate: string; createMissing: boolean; dryRun: boolean; fileName?: string | null; rows: CustomersImportRow[];
}, partyKind: 'CUSTOMER' | 'SUPPLIER' = 'CUSTOMER'): Promise<CustomersImportResult> {
  const res = await apiFetch<{ ok: boolean; data: CustomersImportResult }>(`/api/finance/opening-balances/${partyKind === 'SUPPLIER' ? 'suppliers' : 'customers'}-import`, {
    method: 'POST', body: JSON.stringify(payload),
  });
  return res.data;
}
