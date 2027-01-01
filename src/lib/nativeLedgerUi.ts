/**
 * C-058: يطابق سياسة الخادم (server/src/services/nativeLedgerPolicy.ts):
 * في فرع عملته الافتراضية الجنيه المصري (EGP)، أي مستند عملته EGP يُسجَّل بالجنيه دائماً
 * ويتجاهل الخادم عمداً خيار التحويل للدولار وسعر الصرف اليدوي (convertToUsd=false, rate=1).
 * مستند بعملة أخرى في مصر (مثل USD)، أو أي مستند في فرعي سوريا وتركيا: لا يتأثر.
 */
export function isNativeEgpRateIgnored(
  branchDefaultCurrency: string | null | undefined,
  documentCurrency: string | null | undefined,
): boolean {
  return (
    String(branchDefaultCurrency ?? '').trim().toUpperCase() === 'EGP' &&
    String(documentCurrency ?? '').trim().toUpperCase() === 'EGP'
  );
}
