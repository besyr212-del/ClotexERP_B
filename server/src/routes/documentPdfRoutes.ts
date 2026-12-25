import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { renderHtmlToPrintPdf } from '../services/htmlPrintPdfService.js';
import {
  RENDER_JOB_LIMITS, createRenderJob, getRenderJobPdf, getRenderJobStatus, putRenderJobChunk, startRenderJob,
} from '../services/pdfRenderJobService.js';

const jobBody = z.object({
  fileName: z.string().trim().optional().default('document.pdf'),
  totalChunks: z.number().int().min(1).max(RENDER_JOB_LIMITS.maxChunks),
  encoding: z.enum(['gzip', 'identity']).optional().default('gzip'),
});

function jobError(reply: import('fastify').FastifyReply, e: unknown) {
  const code = (e as { code?: string }).code;
  const message = e instanceof Error ? e.message : 'تعذر تجهيز الملف';
  if (code === 'NOT_FOUND') return sendError(reply, 404, message, 'NOT_FOUND');
  if (code === 'VALIDATION') return sendError(reply, 400, message, 'VALIDATION_ERROR');
  if (code === 'CONFLICT') return sendError(reply, 409, message, 'CONFLICT');
  if (code === 'LIMIT') return sendError(reply, 429, message, 'LIMIT');
  throw e;
}

const renderBody = z.object({
  html: z.string().min(1, 'HTML مطلوب'),
  fileName: z.string().trim().optional().default('document.pdf'),
});

export const documentPdfRoutes: FastifyPluginAsync = async (app) => {
  // N-0244: أجزاء HTML المضغوط تُرفع كبيانات ثنائية (هذا المحلّل خاص بهذا الملحق فقط).
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: RENDER_JOB_LIMITS.maxChunkBytes + 1024 }, (_req, body, done) => done(null, body));

  /** N-0244: مهمة تحويل لمستند كبير — رفع مضغوط على أجزاء ثم تحويل بالخلفية (لا يتأثر بحد حجم الطلب أو مهلة البروكسي). */
  app.post('/render-jobs', { preHandler: authenticateRequest }, async (request, reply) => {
    const parsed = jobBody.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION_ERROR');
    try {
      const { companyId, sub } = request.user!;
      return reply.send({ ok: true, data: createRenderJob({ companyId, userId: sub, ...parsed.data }) });
    } catch (e) { return jobError(reply, e); }
  });

  app.put('/render-jobs/:id/chunks/:index', { preHandler: authenticateRequest }, async (request, reply) => {
    const { id, index } = request.params as { id: string; index: string };
    try {
      const { companyId, sub } = request.user!;
      return reply.send({ ok: true, data: putRenderJobChunk(companyId, sub, id, Number(index), request.body as Buffer) });
    } catch (e) { return jobError(reply, e); }
  });

  app.post('/render-jobs/:id/start', { preHandler: authenticateRequest }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const { companyId, sub } = request.user!;
      return reply.send({ ok: true, data: startRenderJob(companyId, sub, id) });
    } catch (e) { return jobError(reply, e); }
  });

  app.get('/render-jobs/:id', { preHandler: authenticateRequest }, async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const { companyId, sub } = request.user!;
      return reply.send({ ok: true, data: getRenderJobStatus(companyId, sub, id) });
    } catch (e) { return jobError(reply, e); }
  });

  app.get('/render-jobs/:id/file', { preHandler: authenticateRequest }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const inline = (request.query as Record<string, string>).inline === '1';
    try {
      const { companyId, sub } = request.user!;
      const { pdf, fileName } = getRenderJobPdf(companyId, sub, id);
      return reply
        .header('Content-Type', 'application/pdf')
        .header('Cache-Control', 'no-store')
        .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="document.pdf"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
        .send(pdf);
    } catch (e) { return jobError(reply, e); }
  });

  app.post('/render', { preHandler: authenticateRequest }, async (request, reply) => {
    const parsed = renderBody.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION_ERROR');
    }

    try {
      const pdf = await renderHtmlToPrintPdf(parsed.data.html);
      const safeName = parsed.data.fileName.replace(/[\r\n"\\/]+/g, '_') || 'document.pdf';
      const downloadName = safeName.toLowerCase().endsWith('.pdf') ? safeName : `${safeName}.pdf`;

      return reply
        .header('Content-Type', 'application/pdf')
        .header('Content-Disposition', `attachment; filename="${encodeURIComponent(downloadName)}"`)
        .send(pdf);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'تعذر إنشاء PDF';
      return sendError(reply, 503, message, 'PDF_RENDER_FAILED');
    }
  });
};
