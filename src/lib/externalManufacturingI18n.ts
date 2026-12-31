import type { TFunction } from 'i18next';
import arExternalJobs from '../locales/ar/externalJobs.json';

// The existing API sends Arabic messages. Map known lifecycle messages to stable
// translation keys without changing its contract or translating user-entered notes.
const messageKeys = new Map(Object.entries(arExternalJobs)
  .filter(([key]) => key.startsWith('lifecycle.errors.'))
  .map(([key, message]) => [message, key]));

const SHOWN_CODES = new Set(['CLASSIFICATION_CONFLICT', 'CONCURRENT_CONFLICT', 'STAGE_MISMATCH', 'BUSINESS_RULE', 'SERVER']);

export function manufacturingError(error: unknown, t: TFunction<'externalJobs'>): string {
  const message = error instanceof Error ? error.message : '';
  // أسباب واضحة من الخادم (بلغة الشاشة أصلاً): تُعرض كما هي مع رقم التوب الذي أوقف الحفظ
  const body = (error as { body?: { code?: string; conflict?: { line?: number } | null } } | null)?.body;
  if (message && SHOWN_CODES.has(body?.code ?? '')) {
    return body?.conflict?.line ? t('lifecycle.rollLine', { line: body.conflict.line, message, interpolation: { escapeValue: false } }) : message;
  }
  const key = messageKeys.get(message);
  if (key) return t(key);
  return message && !/[\u0600-\u06ff]/.test(message) ? message : t('lifecycle.requestFailed');
}

export function translateManufacturingMessage(message: string, t: TFunction<'externalJobs'>): string {
  const key = messageKeys.get(message);
  return key ? t(key) : message;
}
