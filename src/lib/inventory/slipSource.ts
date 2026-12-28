type SourceKey = 'slipSource.salesReturn' | 'slipSource.purchaseReturn' | 'slipSource.itemCreation' | 'slipSource.manufacturing';

/** مصدر الإرسالية كما يرسله الخادم («مرتجع مبيعات — رقم»، «مصنعية رقم»، «إنشاء مادة») بلغة الواجهة؛ الأرقام تبقى كما هي. */
export function slipSourceLabel(orderNo: string | null | undefined, t: (key: SourceKey) => string): string {
  const text = orderNo ?? '';
  const [, kind, ref] = /^(مرتجع مبيعات|مرتجع مشتريات) — (.*)$/s.exec(text) ?? [];
  if (kind) return `${kind === 'مرتجع مبيعات' ? t('slipSource.salesReturn') : t('slipSource.purchaseReturn')} — ${ref}`;
  if (text === 'إنشاء مادة') return t('slipSource.itemCreation');
  if (text.startsWith('مصنعية ')) return `${t('slipSource.manufacturing')} ${text.slice('مصنعية '.length)}`;
  return text;
}
