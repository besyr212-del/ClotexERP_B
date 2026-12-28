/** اختيار أعمدة القوائم محفوظ على جهاز المستخدم؛ التخزين المعطّل أو التالف يعيد الأعمدة الافتراضية. */
export function readStoredColumns(storageKey: string, known: readonly string[], defaults: readonly string[]): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (Array.isArray(saved)) return known.filter((key) => saved.includes(key));
  } catch { /* تخزين غير متاح */ }
  return [...defaults];
}

/** null = العودة إلى الافتراضي. */
export function storeColumns(storageKey: string, keys: readonly string[] | null): void {
  try {
    if (keys) localStorage.setItem(storageKey, JSON.stringify(keys));
    else localStorage.removeItem(storageKey);
  } catch { /* تخزين غير متاح */ }
}
