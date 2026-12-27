/**
 * صندوق مسودة فاتورة البيع: السند لا يُنشأ قبل التأكيد، فلا يحمل الخادم صندوقاً للمسودة.
 * يُحفظ اختيار الموظف على جهازه ليعود مع المسودة، ويبقى ظاهراً في سطر الدفع قبل الحفظ النهائي.
 */
const KEY = 'clotex.sales-draft-cashbox.v1';
const MAX_ENTRIES = 60;

const read = (): Array<[string, string]> => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(parsed) ? (parsed as Array<[string, string]>) : [];
  } catch {
    return [];
  }
};

export const getDraftCashbox = (invoiceId: string): string => read().find(([id]) => id === invoiceId)?.[1] ?? '';

/** قيمة فارغة تمحو الاختيار المحفوظ. */
export const setDraftCashbox = (invoiceId: string, cashboxId: string) => {
  const rest = read().filter(([id]) => id !== invoiceId);
  try {
    localStorage.setItem(KEY, JSON.stringify(cashboxId ? [[invoiceId, cashboxId], ...rest].slice(0, MAX_ENTRIES) : rest));
  } catch {
    /* التخزين ممتلئ: يختار الموظف الصندوق من جديد */
  }
};
