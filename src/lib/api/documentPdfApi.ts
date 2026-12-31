import { serverErrorText } from '../serverTextTr';
import { getApiBaseUrl, sessionToken, ApiRequestError, apiFetch } from './client';

function sanitizeDownloadName(fileName: string): string {
  const trimmed = fileName.trim().replace(/[\\/:*?"<>|]+/g, '_') || 'document.pdf';
  return trimmed.toLowerCase().endsWith('.pdf') ? trimmed : `${trimmed}.pdf`;
}

/** N-0244: المستندات الأكبر من هذا الحد تُحوَّل عبر «مهمة تحويل» (رفع مضغوط على أجزاء + تحويل بالخلفية). */
export const LARGE_PDF_HTML_THRESHOLD = 600_000;
const JOB_CHUNK_BYTES = 800 * 1024;
const JOB_POLL_MS = 1500;
const JOB_MAX_WAIT_MS = 15 * 60 * 1000;

export type PdfRenderProgress = { phase: 'compress' | 'upload' | 'render' | 'download'; done?: number; total?: number };

/** رسالة عربية واضحة حسب رمز الاستجابة بدل الرسالة العامة (الرد غير JSON يعني أن البوابة رفضت الطلب قبل الخادم). */
function httpFailureMessage(status: number): string {
  if (status === 413) return `حجم المستند أكبر من الحد المسموح ببوابة الشبكة (HTTP 413).`;
  if (status === 502 || status === 503 || status === 504) return `انتهت مهلة الاتصال بخادم تجهيز PDF (HTTP ${status}) — أعد المحاولة بعد قليل.`;
  if (status === 401) return 'انتهت الجلسة — سجّل الدخول من جديد ثم أعد المحاولة.';
  return `تعذر تصدير PDF من الخادم (HTTP ${status}).`;
}

async function readFailure(response: Response): Promise<ApiRequestError> {
  let message = httpFailureMessage(response.status);
  try {
    const body = (await response.json()) as { message?: string; error?: string };
    message = body.message || body.error || message;
  } catch {
    /* الرد ليس JSON (صفحة خطأ من البوابة) */
  }
  return new ApiRequestError(serverErrorText(message), response.status);
}

async function gzipBytes(text: string): Promise<{ bytes: Uint8Array; encoding: 'gzip' | 'identity' }> {
  const raw = new TextEncoder().encode(text);
  const CS = (globalThis as { CompressionStream?: new (format: string) => GenericTransformStream }).CompressionStream;
  if (!CS) return { bytes: raw, encoding: 'identity' };
  try {
    const stream = new Blob([raw]).stream().pipeThrough(new CS('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
    const buf = await new Response(stream).arrayBuffer();
    return { bytes: new Uint8Array(buf), encoding: 'gzip' };
  } catch {
    return { bytes: raw, encoding: 'identity' };
  }
}

type JobStatus = { id: string; status: 'UPLOADING' | 'QUEUED' | 'RENDERING' | 'DONE' | 'ERROR'; error: string | null; pdfBytes: number | null };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * N-0244 — تحويل مستند كبير (كشف آلاف الصفوف) دون إرسال HTML كاملاً بطلب واحد:
 * ضغط gzip بالمتصفح ← رفع أجزاء < 1MB ← تحويل بالخلفية على الخادم ← استعلام عن الحالة ← تنزيل الملف.
 * يعيد معرّف المهمة ليُعاد استخدام الملف نفسه للإرسال (تيليغرام) دون إعادة تحويل.
 */
export async function renderDocumentPdfViaJob(
  html: string,
  fileName = 'document.pdf',
  onProgress?: (p: PdfRenderProgress) => void,
): Promise<{ jobId: string; blob: Blob }> {
  onProgress?.({ phase: 'compress' });
  const { bytes, encoding } = await gzipBytes(html);
  const totalChunks = Math.max(1, Math.ceil(bytes.length / JOB_CHUNK_BYTES));
  const created = await apiFetch<{ ok: boolean; data: { id: string } }>('/api/documents/render-jobs', {
    method: 'POST',
    body: JSON.stringify({ fileName: sanitizeDownloadName(fileName), totalChunks, encoding }),
  });
  const jobId = created.data.id;
  for (let i = 0; i < totalChunks; i += 1) {
    onProgress?.({ phase: 'upload', done: i, total: totalChunks });
    const part = bytes.slice(i * JOB_CHUNK_BYTES, (i + 1) * JOB_CHUNK_BYTES);
    let attempt = 0;
    for (;;) {
      try {
        await apiFetch(`/api/documents/render-jobs/${jobId}/chunks/${i}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: part,
          timeoutMs: 60_000,
        });
        break;
      } catch (e) {
        attempt += 1;
        if (attempt >= 3) throw e;
        await sleep(800 * attempt);
      }
    }
  }
  onProgress?.({ phase: 'render' });
  await apiFetch(`/api/documents/render-jobs/${jobId}/start`, { method: 'POST', body: '{}' });
  const started = Date.now();
  for (;;) {
    await sleep(JOB_POLL_MS);
    const st = await apiFetch<{ ok: boolean; data: JobStatus }>(`/api/documents/render-jobs/${jobId}`);
    if (st.data.status === 'DONE') break;
    if (st.data.status === 'ERROR') throw new ApiRequestError(serverErrorText(st.data.error || 'تعذر إنشاء PDF على الخادم.'), 500);
    if (Date.now() - started > JOB_MAX_WAIT_MS) throw new ApiRequestError('استغرق تجهيز الملف وقتاً طويلاً — أعد المحاولة لاحقاً.', 0);
  }
  onProgress?.({ phase: 'download' });
  const base = getApiBaseUrl();
  const token = sessionToken();
  const response = await fetch(`${base}/api/documents/render-jobs/${jobId}/file`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw await readFailure(response);
  const blob = await response.blob();
  return { jobId, blob: blob.type === 'application/pdf' ? blob : new Blob([blob], { type: 'application/pdf' }) };
}

/** Chromium على الخادم — نفس محرك الطباعة، تطابق 100% مع معاينة الطباعة */
export async function renderDocumentPdfBlob(html: string, fileName = 'document.pdf'): Promise<Blob> {
  const base = getApiBaseUrl();
  if (!base) {
    throw new ApiRequestError('لم يُضبط عنوان خادم CLOTEX API.', 0, { ok: false, code: 'NETWORK' });
  }
  // N-0244: المستند الكبير يُرسل مضغوطاً على أجزاء (السبب الجذري لعطل كشف «نيو اسد(جديد)»: الطلب الواحد يتجاوز حد البوابة).
  if (html.length > LARGE_PDF_HTML_THRESHOLD) {
    return (await renderDocumentPdfViaJob(html, fileName)).blob;
  }

  const token = sessionToken();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? window.setTimeout(() => controller.abort(), 120_000) : null;

  let response: Response;
  try {
    response = await fetch(`${base}/api/documents/render`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ html, fileName: sanitizeDownloadName(fileName) }),
      signal: controller?.signal,
    });
  } finally {
    if (timeoutId != null) window.clearTimeout(timeoutId);
  }

  if (!response.ok) {
    // رفض البوابة لحجم الطلب: إعادة المحاولة عبر مسار الأجزاء بدل إظهار خطأ عام
    if (response.status === 413) return (await renderDocumentPdfViaJob(html, fileName)).blob;
    throw await readFailure(response);
  }

  return response.blob();
}

export function downloadPdfBlob(blob: Blob, fileName: string): void {
  const safeName = sanitizeDownloadName(fileName);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = safeName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // N-0244: كان الرابط يُلغى بعد ثانية واحدة — Safari على iPhone يحتاج وقتاً أطول لفتح/حفظ الملف الكبير.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function downloadPrintPdf(html: string, fileName: string): Promise<void> {
  const blob = await renderDocumentPdfBlob(html, fileName);
  downloadPdfBlob(blob, fileName);
}
