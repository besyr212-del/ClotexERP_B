import { apiFetch } from '../api/client';
import type { RollLabelPreviewDto } from '../api/labelsApi';

/**
 * سجل الطباعة الموحّد (جهة العميل): يُستدعى من محرك الطباعة المركزي printRollLabels فيغطي كل مسارات الستيكرات.
 * لا يعطّل الطباعة أبداً: عند فشل التسجيل (انقطاع/خطأ) يُحفظ الطلب محلياً ويُعاد إرساله لاحقاً.
 * الحالة: REQUESTED عند الطلب، ثم SENT (أُرسلت للطابعة/نافذة الطباعة) أو FAILED. المتصفح لا يستطيع تأكيد خروج الورق فعلياً.
 */
export interface PrintContext { source?: string; contextType?: string | null; contextId?: string | null; contextNo?: string | null; templateId?: string | null; printerName?: string | null }
const QUEUE_KEY = 'clotex.printLog.pending.v1';
type Queued = { body: Record<string, unknown>; result?: { status: 'SENT' | 'FAILED'; error?: string | null } };

const readQ = (): Queued[] => { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]') as Queued[]; } catch { return []; } };
const writeQ = (q: Queued[]) => { try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-200))); } catch { /* */ } };

export function buildPrintBody(rolls: RollLabelPreviewDto[], ctx: PrintContext) {
  const copies = new Map<string, number>();
  for (const r of rolls) copies.set(r.rollId, (copies.get(r.rollId) ?? 0) + 1);
  return { rolls: [...copies].map(([rollId, n]) => ({ rollId, copies: Math.min(99, n) })), source: ctx.source ?? 'GENERIC', contextType: ctx.contextType ?? null, contextId: ctx.contextId ?? null, contextNo: ctx.contextNo ?? null, templateId: ctx.templateId ?? null, printerName: ctx.printerName ?? null };
}

export async function logPrintStart(rolls: RollLabelPreviewDto[], ctx: PrintContext): Promise<{ batchId: string | null; pending: Queued | null }> {
  const body = buildPrintBody(rolls, ctx);
  try {
    const r = await apiFetch<{ ok: boolean; data: { batchId: string } }>('/api/labels/print-log', { method: 'POST', body: JSON.stringify(body), timeoutMs: 8000 });
    return { batchId: r.data.batchId, pending: null };
  } catch {
    const item: Queued = { body }; writeQ([...readQ(), item]); return { batchId: null, pending: item };
  }
}

export async function logPrintResult(h: { batchId: string | null; pending: Queued | null }, status: 'SENT' | 'FAILED', error?: string | null) {
  if (h.batchId) { try { await apiFetch(`/api/labels/print-log/${h.batchId}/result`, { method: 'POST', body: JSON.stringify({ status, error: error ?? null }), timeoutMs: 8000 }); } catch { /* السجل الأول بقي REQUESTED */ } return; }
  if (h.pending) { h.pending.result = { status, error: error ?? null }; writeQ(readQ().map((q) => (q.body === h.pending!.body || JSON.stringify(q.body) === JSON.stringify(h.pending!.body) ? { ...q, result: h.pending!.result } : q))); }
}

/** يعيد إرسال ما تعذّر تسجيله سابقاً (عند عودة الاتصال/طباعة لاحقة). */
export async function flushPendingPrintLog() {
  const q = readQ(); if (!q.length) return;
  const rest: Queued[] = [];
  for (const it of q) {
    try {
      const r = await apiFetch<{ ok: boolean; data: { batchId: string } }>('/api/labels/print-log', { method: 'POST', body: JSON.stringify(it.body), timeoutMs: 8000 });
      if (it.result) await apiFetch(`/api/labels/print-log/${r.data.batchId}/result`, { method: 'POST', body: JSON.stringify(it.result), timeoutMs: 8000 });
    } catch { rest.push(it); }
  }
  writeQ(rest);
}
if (typeof window !== 'undefined') window.addEventListener('online', () => void flushPendingPrintLog());
