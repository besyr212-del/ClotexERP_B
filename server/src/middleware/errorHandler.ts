import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { ArabicErrors } from '../utils/arabicErrors.js';

export function sendError(reply: FastifyReply, statusCode: number, message: string, code?: string) {
  return reply.status(statusCode).send({
    ok: false,
    message,
    code: code ?? 'ERROR',
  });
}

/** التوب الذي أوقف عملية استلام كاملة: رقمه في القائمة وما كُتب له، ليعرف المستخدم أي توب يصحّح. */
export interface FailedLine { line: number; barcode?: string; colorName?: string; colorCode?: string }

const isArabic = (text: string) => /^\s*[«"]?[\u0600-\u06ff]/.test(text);

/**
 * رفض مفهوم مصدره القاعدة أو قواعد العمل (تعارض تصنيف، تزامن، نوع مستودع، شرط كتبناه في مشغّل):
 * يصل للمستخدم برسالته وبيانات التعارض. مشترك بين المعالج العام والمسارات التي تلتقط أخطاءها بنفسها كي لا يتحول إلى خطأ 500.
 * يعيد false إن لم يكن الخطأ من هذه الأنواع.
 */
export function sendKnownRefusal(error: unknown, reply: FastifyReply): boolean {
  const e = error as { code?: string; message?: string; detail?: string; severity?: string; failedLine?: FailedLine };
  const code = e.code;
  const message = String(e.message ?? '');
  if ((code === 'P0001' && message.startsWith('تعارض تصنيف')) || code === 'CLASSIFICATION_CONFLICT') {
    let conflict: Record<string, unknown> | null = null;
    try { if (e.detail) conflict = JSON.parse(e.detail) as Record<string, unknown>; } catch { conflict = null; }
    if (e.failedLine) conflict = { ...e.failedLine, ...conflict };
    void reply.status(409).send({ ok: false, message, code: 'CLASSIFICATION_CONFLICT', conflict });
    return true;
  }
  if (code === '40P01' || code === '40001' || code === '55P03') {
    void sendError(reply, 409, 'تعارض مع عملية أخرى على المستند نفسه في اللحظة ذاتها — لم يُحفظ شيء، أعد المحاولة بعد تحديث الشاشة', 'CONCURRENT_CONFLICT');
    return true;
  }
  if (code === 'STAGE_MISMATCH') {
    void sendError(reply, 409, message, 'STAGE_MISMATCH');
    return true;
  }
  // مشغّلات القاعدة تكتب سبب الرفض بالعربية؛ رسائل PostgreSQL نفسها إنجليزية ولا تُعرض
  if (e.severity && ['P0001', '23514', '23503'].includes(code ?? '') && isArabic(message)) {
    void sendError(reply, 409, message, 'BUSINESS_RULE');
    return true;
  }
  return false;
}

export function globalErrorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof ZodError) {
    return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
  }

  const pgCode = (error as { code?: string }).code;
  if (sendKnownRefusal(error, reply)) return reply;

  if ((error as { code?: string }).code === 'STALE_DOCUMENT') {
    return reply.status(409).send({ ok: false, message: error.message, code: 'STALE_DOCUMENT', stale: (error as unknown as { stale?: unknown }).stale });
  }

  // أسباب رفض كتبناها للمستخدم (مخزون، بيانات): تصل كما هي بدل «خطأ في الخادم»
  if ((pgCode === 'INVALID_STOCK' || pgCode === 'VALIDATION') && !error.statusCode && error.message) {
    return sendError(reply, 400, error.message, pgCode);
  }

  const status = error.statusCode ?? 500;
  const message =
    status >= 500 ? ArabicErrors.server : error.message || ArabicErrors.server;

  if (status >= 500) {
    console.error('[error]', `${request.id} ${request.method} ${request.url.split('?')[0]} ${pgCode ?? ''}`, error.message);
  }

  return sendError(reply, status, message, status >= 500 ? 'SERVER' : 'CLIENT');
}
