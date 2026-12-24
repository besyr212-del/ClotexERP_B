import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { renderHtmlToPrintPdf } from './htmlPrintPdfService.js';

/**
 * N-0244 — مهام تحويل HTML إلى PDF للمستندات الكبيرة (كشوف آلاف الصفوف).
 *
 * السبب الجذري لعطل «تعذر تصدير PDF من الخادم» بكشف «نيو اسد(جديد)» (3,526 صفاً): المسار القديم يرسل HTML الكشف كاملاً
 * بطلب واحد (عدة ميغابايت) فيُرفض من بوابة البروكسي الأمامية قبل وصوله للخادم (لا أثر له بسجل nginx الخادم)،
 * وحتى لو وصل فقد يتجاوز زمن التحويل مهلة البروكسي (60ث) أو مهلة page.pdf الافتراضية (30ث).
 *
 * الحل دون تغيير القالب المعتمد: نفس HTML يُضغط (gzip) بالمتصفح ويُرفع على أجزاء صغيرة (< 1MB لكل طلب)، ثم يُحوَّل
 * بالخلفية بمهلة أطول، ويستعلم المتصفح عن الحالة ثم ينزّل الملف. المهمة مربوطة بالفرع والمستخدم، وتُحذف تلقائياً.
 * الملف الناتج نفسه يُستخدم للتنزيل والمعاينة والإرسال (تيليغرام) دون إعادة تحويل — فلا يختلف المرفق عن المعاينة.
 */

export type RenderJobStatus = 'UPLOADING' | 'QUEUED' | 'RENDERING' | 'DONE' | 'ERROR';

type RenderJob = {
  id: string;
  companyId: string;
  userId: string;
  fileName: string;
  encoding: 'gzip' | 'identity';
  totalChunks: number;
  chunks: Array<Buffer | undefined>;
  receivedBytes: number;
  status: RenderJobStatus;
  error?: string;
  pdf?: Buffer;
  htmlBytes?: number;
  renderMs?: number;
  createdAt: number;
  updatedAt: number;
};

export const RENDER_JOB_LIMITS = {
  maxChunkBytes: 900 * 1024,
  maxChunks: 400,
  maxCompressedBytes: 60 * 1024 * 1024,
  maxHtmlBytes: 120 * 1024 * 1024,
  maxJobsPerUser: 6,
  ttlMs: 20 * 60 * 1000,
  maxStoredPdfBytes: 400 * 1024 * 1024,
};

const jobs = new Map<string, RenderJob>();

function fail(message: string, code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'LIMIT'): never {
  throw Object.assign(new Error(message), { code });
}

function sweep(now = Date.now()) {
  for (const [id, job] of jobs) if (now - job.updatedAt > RENDER_JOB_LIMITS.ttlMs) jobs.delete(id);
  // سقف ذاكرة لملفات PDF الجاهزة: يُحذف الأقدم أولاً
  let stored = [...jobs.values()].reduce((s, j) => s + (j.pdf?.length ?? 0), 0);
  if (stored > RENDER_JOB_LIMITS.maxStoredPdfBytes) {
    for (const job of [...jobs.values()].filter((j) => j.pdf).sort((a, b) => a.updatedAt - b.updatedAt)) {
      if (stored <= RENDER_JOB_LIMITS.maxStoredPdfBytes) break;
      stored -= job.pdf!.length;
      jobs.delete(job.id);
    }
  }
}
setInterval(() => sweep(), 60_000).unref();

function sanitizeFileName(name: string): string {
  const safe = (name || 'document.pdf').replace(/[\r\n"\\/:*?<>|]+/g, '_').trim().slice(0, 180) || 'document.pdf';
  return safe.toLowerCase().endsWith('.pdf') ? safe : `${safe}.pdf`;
}

function getOwnedJob(companyId: string, userId: string, id: string): RenderJob {
  const job = jobs.get(id);
  if (!job || job.companyId !== companyId || job.userId !== userId) fail('مهمة تجهيز الملف غير موجودة أو انتهت صلاحيتها — أعد المحاولة', 'NOT_FOUND');
  return job;
}

export function createRenderJob(input: { companyId: string; userId: string; fileName: string; totalChunks: number; encoding: 'gzip' | 'identity' }) {
  sweep();
  if (!Number.isInteger(input.totalChunks) || input.totalChunks < 1 || input.totalChunks > RENDER_JOB_LIMITS.maxChunks) {
    fail(`عدد الأجزاء غير صالح (1 إلى ${RENDER_JOB_LIMITS.maxChunks})`, 'VALIDATION');
  }
  const mine = [...jobs.values()].filter((j) => j.companyId === input.companyId && j.userId === input.userId && j.status !== 'DONE' && j.status !== 'ERROR');
  if (mine.length >= RENDER_JOB_LIMITS.maxJobsPerUser) fail('يوجد عدد كبير من الملفات قيد التجهيز لهذا المستخدم — انتظر انتهاءها ثم أعد المحاولة', 'LIMIT');
  const now = Date.now();
  const job: RenderJob = {
    id: randomUUID(), companyId: input.companyId, userId: input.userId, fileName: sanitizeFileName(input.fileName),
    encoding: input.encoding, totalChunks: input.totalChunks, chunks: new Array(input.totalChunks), receivedBytes: 0,
    status: 'UPLOADING', createdAt: now, updatedAt: now,
  };
  jobs.set(job.id, job);
  return { id: job.id, status: job.status, maxChunkBytes: RENDER_JOB_LIMITS.maxChunkBytes };
}

export function putRenderJobChunk(companyId: string, userId: string, id: string, index: number, data: Buffer) {
  const job = getOwnedJob(companyId, userId, id);
  if (job.status !== 'UPLOADING') fail('اكتمل رفع هذا الملف مسبقاً', 'CONFLICT');
  if (!Number.isInteger(index) || index < 0 || index >= job.totalChunks) fail('رقم الجزء غير صالح', 'VALIDATION');
  if (!Buffer.isBuffer(data) || !data.length) fail('الجزء فارغ', 'VALIDATION');
  if (data.length > RENDER_JOB_LIMITS.maxChunkBytes) fail('حجم الجزء أكبر من المسموح', 'VALIDATION');
  const prev = job.chunks[index];
  job.receivedBytes += data.length - (prev?.length ?? 0);
  if (job.receivedBytes > RENDER_JOB_LIMITS.maxCompressedBytes) { jobs.delete(id); fail('حجم المستند أكبر من الحد المسموح', 'LIMIT'); }
  job.chunks[index] = data;
  job.updatedAt = Date.now();
  return { received: job.chunks.filter(Boolean).length, total: job.totalChunks };
}

/** يبدأ التحويل بالخلفية (لا ينتظر انتهاءه) — المتصفح يستعلم عن الحالة. */
export function startRenderJob(companyId: string, userId: string, id: string, renderer: (html: string) => Promise<Buffer> = (html) => renderHtmlToPrintPdf(html, { large: true })) {
  const job = getOwnedJob(companyId, userId, id);
  if (job.status !== 'UPLOADING') return { id, status: job.status };
  const missing = job.chunks.findIndex((c) => !c);
  if (missing >= 0) fail(`لم يكتمل رفع الملف (الجزء ${missing + 1} مفقود)`, 'VALIDATION');
  const joined = Buffer.concat(job.chunks as Buffer[]);
  job.chunks = [];
  let html: string;
  try {
    const raw = job.encoding === 'gzip' ? gunzipSync(joined, { maxOutputLength: RENDER_JOB_LIMITS.maxHtmlBytes }) : joined;
    html = raw.toString('utf8');
  } catch {
    jobs.delete(id);
    fail('تعذر فك ضغط المستند المرفوع — أعد المحاولة', 'VALIDATION');
  }
  if (!html.trim()) { jobs.delete(id); fail('المستند فارغ', 'VALIDATION'); }
  job.htmlBytes = Buffer.byteLength(html);
  job.status = 'QUEUED';
  job.updatedAt = Date.now();
  const t0 = Date.now();
  void (async () => {
    try {
      job.status = 'RENDERING';
      const pdf = await renderer(html);
      job.pdf = pdf;
      job.status = 'DONE';
    } catch (error) {
      job.status = 'ERROR';
      job.error = error instanceof Error ? error.message : 'تعذر إنشاء PDF';
    } finally {
      job.renderMs = Date.now() - t0;
      job.updatedAt = Date.now();
      sweep();
    }
  })();
  return { id, status: job.status };
}

export function getRenderJobStatus(companyId: string, userId: string, id: string) {
  const job = getOwnedJob(companyId, userId, id);
  job.updatedAt = Date.now();
  return {
    id: job.id, status: job.status, error: job.error ?? null, fileName: job.fileName,
    pdfBytes: job.pdf?.length ?? null, htmlBytes: job.htmlBytes ?? null, renderMs: job.renderMs ?? null,
  };
}

export function getRenderJobPdf(companyId: string, userId: string, id: string): { pdf: Buffer; fileName: string } {
  const job = getOwnedJob(companyId, userId, id);
  if (job.status !== 'DONE' || !job.pdf) fail('الملف لم يجهز بعد', 'CONFLICT');
  job.updatedAt = Date.now();
  return { pdf: job.pdf, fileName: job.fileName };
}

/** للاختبارات فقط. */
export function __resetRenderJobsForTests() { jobs.clear(); }
