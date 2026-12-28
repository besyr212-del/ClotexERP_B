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

export function globalErrorHandler(
  error: FastifyError,
  _request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof ZodError) {
    return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
  }

  const pgCode = (error as { code?: string }).code;
  if ((pgCode === 'P0001' && String(error.message).startsWith('تعارض تصنيف')) || pgCode === 'CLASSIFICATION_CONFLICT') {
    let conflict: unknown = null;
    try { const d = (error as { detail?: string }).detail; if (d) conflict = JSON.parse(d); } catch { conflict = null; }
    return reply.status(409).send({ ok: false, message: error.message, code: 'CLASSIFICATION_CONFLICT', conflict });
  }

  if (pgCode === '40P01' || pgCode === '40001' || pgCode === '55P03') {
    return sendError(reply, 409, 'تعارض مع عملية أخرى على المستند نفسه في اللحظة ذاتها — لم يُحفظ شيء، أعد المحاولة بعد تحديث الشاشة', 'CONCURRENT_CONFLICT');
  }

  if ((error as { code?: string }).code === 'STALE_DOCUMENT') {
    return reply.status(409).send({ ok: false, message: error.message, code: 'STALE_DOCUMENT', stale: (error as unknown as { stale?: unknown }).stale });
  }

  if (pgCode === 'STAGE_MISMATCH') {
    return sendError(reply, 409, error.message, 'STAGE_MISMATCH');
  }

  // أسباب رفض كتبناها للمستخدم (مخزون، بيانات): تصل كما هي بدل «خطأ في الخادم»
  if ((pgCode === 'INVALID_STOCK' || pgCode === 'VALIDATION') && !error.statusCode && error.message) {
    return sendError(reply, 400, error.message, pgCode);
  }

  const status = error.statusCode ?? 500;
  const message =
    status >= 500 ? ArabicErrors.server : error.message || ArabicErrors.server;

  if (status >= 500) {
    console.error('[error]', error.message);
  }

  return sendError(reply, status, message, status >= 500 ? 'SERVER' : 'CLIENT');
}
