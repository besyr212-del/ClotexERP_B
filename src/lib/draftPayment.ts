/**
 * صندوق مسودة الفاتورة (بيع أو شراء) ونوع دفعها: السند لا يُنشأ قبل التأكيد، فلا يحملهما الخادم للمسودة.
 * يُحفظ اختيار الموظف على جهازه ليعود مع المسودة، ويبقى ظاهراً في سطر الدفع قبل الحفظ النهائي.
 */
const KEY = 'clotex.sales-draft-cashbox.v1';
const MAX_ENTRIES = 60;

type Entry = [invoiceId: string, cashboxId: string, paymentType?: string];

const read = (): Entry[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(parsed) ? (parsed as Entry[]) : [];
  } catch {
    return [];
  }
};

export const getDraftPayment = (invoiceId: string): { cashboxId: string; paymentType: string } => {
  const entry = read().find(([id]) => id === invoiceId);
  return { cashboxId: entry?.[1] ?? '', paymentType: entry?.[2] ?? '' };
};

export const setDraftPayment = (invoiceId: string, cashboxId: string, paymentType: string) => {
  const rest = read().filter(([id]) => id !== invoiceId);
  try {
    localStorage.setItem(KEY, JSON.stringify([[invoiceId, cashboxId, paymentType], ...rest].slice(0, MAX_ENTRIES)));
  } catch {
    /* التخزين ممتلئ: يختار الموظف الصندوق من جديد */
  }
};
