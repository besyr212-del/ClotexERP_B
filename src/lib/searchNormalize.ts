/** تطبيع نص البحث: عربي/إنجليزي/تركي، تجاهل التشكيل والهمزات والفروق الإملائية الشائعة. */
export function normalizeSearch(value: unknown): string {
  return String(value ?? '')
    .replace(/İ/g, 'i').replace(/I/g, 'ı')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[ً-ٰٟـ̀-ͯ]/g, '') // تشكيل + تطويل + علامات لاتينية
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ğ/g, 'g').replace(/ç/g, 'c').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** كل كلمات الاستعلام يجب أن تظهر (بأي ترتيب) في أحد الحقول المدمجة. rank: 0 بداية، 1 احتواء. */
export function matchRank(query: string, fields: unknown[]): number | null {
  const q = normalizeSearch(query);
  if (!q) return 1;
  const hay = fields.map(normalizeSearch).filter(Boolean);
  if (hay.some((f) => f.startsWith(q))) return 0;
  const joined = hay.join(' | ');
  const words = q.split(' ');
  return words.every((w) => joined.includes(w)) ? 1 : null;
}
