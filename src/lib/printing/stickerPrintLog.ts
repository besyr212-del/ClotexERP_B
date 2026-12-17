import { apiFetch } from '../api/client';
import type { RollLabelPreviewDto } from '../api/labelsApi';

/**
 * سجل الطباعة الموحّد (جهة العميل): يُستدعى من محرك الطباعة المركزي printRollLabels فيغطي كل مسارات الستيكرات.
 * - لا يعطّل الطباعة ولا يطلب تأكيداً من الموظف: فشل التسجيل يُحفظ محلياً ويُعاد لاحقاً.
 * - عدم التكرار: معرّف الدفعة (batchId) يولَّد هنا ويبقى نفسه عند إعادة الإرسال، والخادم يفرضه فريداً.
 * - الحالة: REQUESTED عند الطلب ثم SENT (فُتحت نافذة الطباعة/أُرسلت للمحوّل — لا تعني خروج الورق) أو FAILED.
 */
export interface PrintContext { source?: string; contextType?: string | null; contextId?: string | null; contextNo?: string | null; templateId?: string | null; printerName?: string | null; draftId?: string | null }
const QUEUE_KEY = 'clotex.printLog.pending.v2';
type Body = { batchId: string; items: Array<Record<string, unknown>>; source: string; contextType: string | null; contextId: string | null; contextNo: string | null; templateId: string | null; printerName: string | null };
type Queued = { body: Body; result?: { status: 'SENT' | 'FAILED'; error?: string | null } };
export interface PrintLogHandle { batchId: string; queued: boolean }

const readQ = (): Queued[] => { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]') as Queued[]; } catch { return []; } };
const writeQ = (q: Queued[]) => { try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q.slice(-200))); } catch { /* */ } };

export function buildPrintBody(rolls: RollLabelPreviewDto[], ctx: PrintContext): Body {
  const copies = new Map<string, { roll: RollLabelPreviewDto; n: number }>();
  for (const r of rolls) { const k = r.rollId || r.barcode; const c = copies.get(k); if (c) c.n++; else copies.set(k, { roll: r, n: 1 }); }
  return {
    batchId: crypto.randomUUID(),
    items: [...copies.values()].map(({ roll, n }) => ({
      rollId: roll.rollId || null, barcode: roll.barcode, draftId: ctx.draftId ?? null, copies: Math.min(99, n),
      // لقطة للتوب غير المحفوظ بعد (الخادم يقرأ بيانات التوب المحفوظ بنفسه ويتجاهل هذه)
      snapshot: roll.rollId ? undefined : { item_name: roll.itemName, internal_code: roll.internalCode, color_name: roll.colorNameAr, color_code: roll.colorCode, length_m: roll.lengthM, weight_kg: roll.actualWeightKg ?? roll.calculatedWeightKg, width_cm: roll.widthCm, gsm: roll.gsm, lot_no: roll.lotNo ?? null, warehouse_name: roll.warehouseName },
    })),
    source: ctx.source ?? 'GENERIC', contextType: ctx.contextType ?? null, contextId: ctx.contextId ?? null, contextNo: ctx.contextNo ?? null, templateId: ctx.templateId ?? null, printerName: ctx.printerName ?? null,
  };
}

const post = (b: Body) => apiFetch('/api/labels/print/log', { method: 'POST', body: JSON.stringify(b), timeoutMs: 8000 });
const postResult = (batchId: string, r: { status: string; error?: string | null }) => apiFetch(`/api/labels/print/log/${batchId}/result`, { method: 'POST', body: JSON.stringify({ status: r.status, error: r.error ?? null }), timeoutMs: 8000 });

export async function logPrintStart(rolls: RollLabelPreviewDto[], ctx: PrintContext): Promise<PrintLogHandle & { body: Body }> {
  const body = buildPrintBody(rolls, ctx);
  try { await post(body); return { batchId: body.batchId, queued: false, body }; }
  catch { writeQ([...readQ(), { body }]); return { batchId: body.batchId, queued: true, body }; }
}

export async function logPrintResult(h: PrintLogHandle, status: 'SENT' | 'FAILED', error?: string | null) {
  if (!h.queued) { try { await postResult(h.batchId, { status, error }); } catch { /* بقي REQUESTED */ } return; }
  writeQ(readQ().map((q) => (q.body.batchId === h.batchId ? { ...q, result: { status, error: error ?? null } } : q)));
}

/** يعيد إرسال ما تعذّر تسجيله (آمن: نفس batchId فلا يتكرر ولو وصل الأول فعلاً). */
let flushing = false;
export async function flushPendingPrintLog() {
  if (flushing) return; flushing = true;
  try {
    const rest: Queued[] = [];
    for (const it of readQ()) {
      try { await post(it.body); if (it.result) await postResult(it.body.batchId, it.result); } catch (e) { const st = (e as { statusCode?: number }).statusCode ?? 0; if (st === 0 || st >= 500) rest.push(it); /* 4xx: لن ينجح بالتكرار */ }
    }
    writeQ(rest);
  } finally { flushing = false; }
}
if (typeof window !== 'undefined') window.addEventListener('online', () => void flushPendingPrintLog());

/** تسجيل طباعة لصاقة منفردة (AdHoc) تُطبع قبل/بعد الحفظ؛ الخادم يربطها بالتوب بالباركود (محجوز أو محفوظ). */
export async function logAdHocStart(input: { barcode: string; itemName?: string | null; internalCode?: string | null; colorNameAr?: string | null; colorCode?: string | null; lengthM?: number | null; actualWeightKg?: number | null; calculatedWeightKg?: number | null; widthCm?: number | null; gsm?: number | null; batchNo?: string | null; warehouseName?: string | null }, ctx: PrintContext): Promise<PrintLogHandle> {
  const body: Body = {
    batchId: crypto.randomUUID(),
    items: [{ rollId: null, barcode: input.barcode, draftId: ctx.draftId ?? null, copies: 1, snapshot: { item_name: input.itemName, internal_code: input.internalCode, color_name: input.colorNameAr, color_code: input.colorCode, length_m: input.lengthM, weight_kg: input.actualWeightKg ?? input.calculatedWeightKg, width_cm: input.widthCm, gsm: input.gsm, lot_no: input.batchNo ?? null, warehouse_name: input.warehouseName } }],
    source: ctx.source ?? 'ADHOC', contextType: ctx.contextType ?? null, contextId: ctx.contextId ?? null, contextNo: ctx.contextNo ?? null, templateId: null, printerName: ctx.printerName ?? null,
  };
  try { await post(body); return { batchId: body.batchId, queued: false }; } catch { writeQ([...readQ(), { body }]); return { batchId: body.batchId, queued: true }; }
}
