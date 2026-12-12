import { apiFetch } from './client';
import type { LegacyStatementParsedRow } from '../customerLegacyStatementExcelParser';
import { chunkLegacyRows } from '../legacyImportChunks';

export interface LegacyImportResult {
  invoicesCreated: number;
  journalEntriesCreated: number;
  openingBalancePosted: boolean;
  /** مصدر سعر الصرف المستخدم للمكافئ بالدولار فقط (الكشف والقيود بالعملة الأصلية). */
  rateSource?: 'PROVIDED' | 'STORED' | 'UNKNOWN';
  skipped: string[];
  /** مستندات موجودة مسبقاً وتُجوزت عند «استكمال الناقص». */
  alreadyPresent?: number;
  /** فواتير سُجّلت كقيد بدل فاتورة (مثل اختلاف إجمالي الرأس عن مجموع البنود). */
  recordedAsEntries?: Array<{ documentNo: string; row: number; amount: number; reason: string }>;
}

export async function importCustomerLegacyStatement(
  customerId: string,
  payload: {
    fileName: string;
    currencyCode: string;
    /** اختياري: بلا قيمة يُستخدم سعر الفرع المخزَّن. */
    exchangeRateToUsd?: number;
    openingBalanceDebit: number;
    openingBalanceCredit: number;
    /** استكمال الناقص من ملف مستورد سابقاً (لا يكرر الموجود). */
    completeMissing?: boolean;
    rows: LegacyStatementParsedRow[];
  },
): Promise<LegacyImportResult> {
  const res = await apiFetch<{ ok: boolean; data: LegacyImportResult }>(
    `/api/customers/${customerId}/legacy-statement-import`,
    { method: 'POST', body: JSON.stringify(payload) },
  );
  return res.data;
}

type LegacyPayload = Parameters<typeof importCustomerLegacyStatement>[1];

/**
 * استيراد كشف كبير على أجزاء متتالية (كل جزء معاملة ذرّية مستقلة، والأجزاء اللاحقة بوضع «استكمال الناقص» فلا تكرار).
 * عند فشل جزء يمكن إعادة نفس الاستيراد بتفعيل «استكمال الناقص» فيكمل من حيث توقف. الرصيد الافتتاحي مع الجزء الأول فقط.
 */
export async function importCustomerLegacyStatementChunked(
  customerId: string,
  payload: LegacyPayload,
  onProgress?: (done: number, total: number) => void,
): Promise<LegacyImportResult> {
  const chunks = chunkLegacyRows(payload.rows);
  if (chunks.length <= 1) {
    return importCustomerLegacyStatement(customerId, { ...payload, rows: chunks[0] ?? [] });
  }
  const total: LegacyImportResult = { invoicesCreated: 0, journalEntriesCreated: 0, openingBalancePosted: false, skipped: [], alreadyPresent: 0 };
  for (let i = 0; i < chunks.length; i++) {
    onProgress?.(i, chunks.length);
    try {
      const res = await importCustomerLegacyStatement(customerId, {
        ...payload,
        rows: chunks[i],
        completeMissing: i === 0 ? payload.completeMissing : true,
        openingBalanceDebit: i === 0 ? payload.openingBalanceDebit : 0,
        openingBalanceCredit: i === 0 ? payload.openingBalanceCredit : 0,
      });
      total.invoicesCreated += res.invoicesCreated;
      total.journalEntriesCreated += res.journalEntriesCreated;
      total.openingBalancePosted = total.openingBalancePosted || res.openingBalancePosted;
      total.skipped.push(...res.skipped);
      total.alreadyPresent = (total.alreadyPresent ?? 0) + (res.alreadyPresent ?? 0);
      total.rateSource = res.rateSource ?? total.rateSource;
      if (res.recordedAsEntries?.length) total.recordedAsEntries = [...(total.recordedAsEntries ?? []), ...res.recordedAsEntries];
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'فشل الاستيراد';
      throw new Error(`توقف الاستيراد عند الجزء ${i + 1} من ${chunks.length} (تم استيراد ${total.invoicesCreated} فاتورة و${total.journalEntriesCreated} قيداً قبله): ${msg} — أعد نفس الاستيراد مع «استكمال الناقص» ليكمل بلا تكرار`);
    }
  }
  onProgress?.(chunks.length, chunks.length);
  return total;
}
