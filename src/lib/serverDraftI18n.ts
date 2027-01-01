const AR_TO_TR_DRAFT_TITLES: Record<string, string> = {
  'فاتورة بيع': 'Satış Faturası',
  'فاتورة شراء': 'Alış Faturası',
  'مسودة فاتورة': 'Fatura Taslağı',
  'أوردر': 'Sipariş',
  'مسودة أوردر': 'Sipariş Taslağı',
  'مسودة': 'Taslak',
};

const TR_TO_AR_DRAFT_TITLES: Record<string, string> = Object.fromEntries(
  Object.entries(AR_TO_TR_DRAFT_TITLES).map(([ar, tr]) => [tr, ar]),
);

export function localizeServerDraftTitle(
  rawTitle: string | null | undefined,
  fallbackLabel: string,
  lang = 'ar',
): string {
  const base = String(rawTitle ?? '').trim() || fallbackLabel;
  if ((lang ?? '').startsWith('tr')) return AR_TO_TR_DRAFT_TITLES[base] ?? base;
  return TR_TO_AR_DRAFT_TITLES[base] ?? base;
}
