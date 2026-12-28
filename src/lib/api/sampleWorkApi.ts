import { apiFetch, getApiBaseUrl, getStoredToken } from './client';
import { todayYmd } from '../businessDate';

const W = '/api/sample-work';
const send = (method: 'POST' | 'PUT', body: unknown) => ({ method, body: JSON.stringify(body ?? {}) });
const data = async <T,>(p: Promise<{ ok: boolean; data: T }>) => (await p).data;

export type WorkspaceKey = 'overview' | 'orders' | 'murash' | 'registry' | 'tech' | 'costing' | 'execution' | 'library' | 'reports';
export type QueueWs = 'tech' | 'costing' | 'execution' | 'murash';
export interface QueueRow {
  taskId: string; stage: string; state: string; title: string; dueDate: string | null; assigneeUserId: string | null; assigneeName: string | null; note: string | null; returnReason: string | null;
  priority: string; overdue: boolean; sampleId: string; sampleNo: string; materialName: string; customCode: string | null; status: string; customer: string | null; createdAt: string;
}
export interface QueueFilter { state?: string; priority?: string; overdue?: boolean; mine?: boolean; q?: string; assigneeUserId?: string; dueFrom?: string; dueTo?: string }
export interface Kpi { key: string; label: string; count: number }
export interface KpiRow { sampleId: string; sampleNo: string; materialName: string; status?: string; customer: string | null; stage?: string; state?: string; dueDate?: string; assigneeName?: string | null; overdue?: boolean; createdAt?: string }
export interface Study {
  id: string; studyNo: number; state: 'DRAFT' | 'APPROVED' | 'RETURNED'; versionId: string; branchId: string | null; costBasis: 'RAW' | 'FINISHED'; approvedAt: string | null; createdAt: string;
  costAmount?: string | null; costCurrency?: string | null; fxRate?: string | null; method?: 'MARKUP' | 'MARGIN' | 'MANUAL'; notes?: string | null; repriceReason?: string | null; returnNote?: string | null; belowCostConfirmed?: boolean;
  sellPrice?: string | null; sellCurrency?: string | null; markupPct?: string | null; marginPct?: string | null; profitAmount?: string | null; effectiveMarkupPct?: string | null; effectiveMarginPct?: string | null;
}
export interface StudyInput {
  versionId?: string | null; branchId?: string | null; costBasis?: 'RAW' | 'FINISHED'; costAmount?: number | null; costCurrency?: string | null; sellCurrency?: string | null; fxRate?: number | null;
  method?: 'MARKUP' | 'MARGIN' | 'MANUAL'; markupPct?: number | null; marginPct?: number | null; sellPrice?: number | null; notes?: string | null; belowCostConfirmed?: boolean;
}
export interface Notice { id: string; sampleId: string; kind: string; payload: { title: string; detail?: string; href: string; taskId?: string | null }; createdAt: string; readAt: string | null }
export interface Decision { id: string; decision: string; note: string | null; nextFollowUp: string | null; branchId: string | null; createdAt: string; userName: string | null }

export const getAccess = () => data<Record<WorkspaceKey, boolean>>(apiFetch(`${W}/access`));
export interface WhereaboutsRow { sampleId: string; sampleNo: string; materialName: string; status: string; customer: string | null; stage: string | null; taskState: string | null; assigneeName: string | null; holderName: string | null; holderDepartment: string | null; location: string | null; since: string; daysSince: number }
export const getWhereabouts = (q?: string) => data<WhereaboutsRow[]>(apiFetch(`${W}/whereabouts${q ? `?q=${encodeURIComponent(q)}` : ''}`));
export const getOverview = () => data<{ kpis: Kpi[] }>(apiFetch(`${W}/overview`));
export const getKpiRows = (key: string) => data<KpiRow[]>(apiFetch(`${W}/kpi/${key}`));
export const getQueue = (ws: QueueWs, f: QueueFilter = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '' && v !== false) p.set(k, String(v));
  return data<QueueRow[]>(apiFetch(`${W}/queue/${ws}?${p}`));
};
export interface TrialExtra { result?: 'SUCCESS' | 'NEEDS_CHANGES' | 'FAILED'; startedAt?: string | null; actualDate?: string | null; actualQty?: number | null; actualUnit?: string | null; actualSpecNote?: string | null }
export const completeTaskApi = (sampleId: string, taskId: string, note?: string, extra: TrialExtra = {}) => data<{ duplicate: boolean; next: Array<{ stage: string }>; sampleStatus: string; returnedToTech?: boolean }>(apiFetch(`${W}/samples/${sampleId}/tasks/${taskId}/complete`, send('POST', { note: note?.trim() || null, ...extra })));
export const returnToTechApi = (sampleId: string, reason: string, from: 'COSTING' | 'TRIAL' | 'CUSTOMER_FOLLOWUP') => data<{ taskId: string }>(apiFetch(`${W}/samples/${sampleId}/return-to-tech`, send('POST', { reason, from })));
export const reassignTaskApi = (sampleId: string, taskId: string, toUserId: string | null, reason: string) => data<unknown>(apiFetch(`${W}/samples/${sampleId}/tasks/${taskId}/reassign`, send('POST', { toUserId, reason })));
export const listStudiesApi = (sampleId: string) => data<Study[]>(apiFetch(`${W}/samples/${sampleId}/studies`));
export const saveStudyApi = (sampleId: string, b: StudyInput, studyId?: string) => data<{ id: string; studyNo: number; calc: { sellPrice: number; profitAmount: number; effectiveMarkupPct: number | null; effectiveMarginPct: number | null; belowCost: boolean } | null }>(apiFetch(`${W}/samples/${sampleId}/studies${studyId ? `/${studyId}` : ''}`, send(studyId ? 'PUT' : 'POST', b)));
export const approveStudyApi = (sampleId: string, studyId: string, b: StudyInput = {}) => data<{ duplicate: boolean }>(apiFetch(`${W}/samples/${sampleId}/studies/${studyId}/approve`, send('POST', b)));
export const repriceStudyApi = (sampleId: string, studyId: string, reason: string) => data<{ id: string }>(apiFetch(`${W}/samples/${sampleId}/studies/${studyId}/reprice`, send('POST', { reason })));
export const listDecisionsApi = (sampleId: string) => data<Decision[]>(apiFetch(`${W}/samples/${sampleId}/decisions`));
export const recordDecisionApi = (sampleId: string, b: { decision: string; note?: string | null; nextFollowUp?: string | null }) => data<{ duplicate: boolean }>(apiFetch(`${W}/samples/${sampleId}/decisions`, send('POST', b)));
export const getInbox = (unread = false) => data<{ items: Notice[]; unread: number; total: number }>(apiFetch(`${W}/inbox${unread ? '?unread=true' : ''}`));
export const markNoticeRead = (id: string, read = true) => data<{ updated: boolean }>(apiFetch(`${W}/inbox/${id}/read`, send('POST', { read })));

export const DECISION_LABELS: Record<string, string> = {
  AWAITING_SEND: 'بانتظار الإرسال للعميل', SENT: 'أُرسلت للعميل', AWAITING_DECISION: 'بانتظار قرار العميل', SAMPLE_APPROVED: 'اعتُمدت العينة', PRICE_APPROVED: 'اعتُمد السعر',
  REVISION_REQUESTED: 'طلب تعديل المواصفات (للمكتب الفني)', SAMPLE_REJECTED: 'رفض العينة (ينهي المتابعة)', PRICE_REJECTED: 'طلب تعديل السعر (للتسعير)', TRIAL_REQUESTED: 'طلب تجربة (للتنفيذ)', NO_RESPONSE: 'لا رد من العميل', ORDER_CONFIRMED: 'تأكيد الشراء',
};
export const STAGE_AR: Record<string, string> = { TECH_REVIEW: 'الدراسة الفنية', COSTING: 'التكلفة والتسعير', PRICING: 'التسعير', TRIAL: 'التجربة والتنفيذ', QC: 'الفحص', CUSTOMER_FOLLOWUP: 'متابعة العميل', OTHER: 'أخرى' };
export const TASK_STATE_AR: Record<string, string> = { PENDING_RECEIPT: 'بانتظار الاستلام', IN_PROGRESS: 'قيد الدراسة', COMPLETED: 'مكتملة', NEEDS_REVISION: 'تحتاج تعديلاً', ON_HOLD: 'معلّقة', NOT_REQUIRED: 'غير مطلوبة' };
export const PRIORITY_AR: Record<string, string> = { LOW: 'منخفضة', NORMAL: 'عادية', HIGH: 'مرتفعة', URGENT: 'عاجلة' };

/** معاينة حية مطابقة لحسابات الخادم (الخادم هو المرجع عند الحفظ والاعتماد). */
export function previewPricing(i: { cost: number | null; costCur: string; sellCur: string; fx: number | null; method: 'MARKUP' | 'MARGIN' | 'MANUAL'; markup: number | null; margin: number | null; manual: number | null }) {
  if (i.cost === null || !Number.isFinite(i.cost)) return { error: 'أدخل التكلفة أولاً' } as const;
  let fx = 1;
  if (i.costCur.trim().toUpperCase() !== i.sellCur.trim().toUpperCase()) { if (!i.fx || i.fx <= 0) return { error: 'عملة التكلفة تختلف عن عملة البيع: أدخل سعر الصرف' } as const; fx = i.fx; }
  const costIn = i.cost * fx; let sell: number;
  if (i.method === 'MARKUP') { if (i.markup === null) return { error: 'أدخل نسبة الربح على التكلفة' } as const; sell = costIn * (1 + i.markup / 100); }
  else if (i.method === 'MARGIN') { if (i.margin === null) return { error: 'أدخل نسبة الهامش' } as const; if (i.margin >= 100) return { error: 'الهامش يجب أن يكون أقل من 100%' } as const; sell = costIn / (1 - i.margin / 100); }
  else { if (i.manual === null) return { error: 'أدخل سعر البيع' } as const; sell = i.manual; }
  const profit = sell - costIn;
  return { sell, profit, markup: costIn > 0 ? (profit / costIn) * 100 : null, margin: sell > 0 ? (profit / sell) * 100 : null, belowCost: sell < costIn, costIn } as const;
}

export type SampleXlsxDoc = 'tech' | 'quote' | 'cost';
export const SAMPLE_XLSX_LABELS: Record<SampleXlsxDoc, string> = { tech: 'ملف فني (Excel — داخلي)', quote: 'عرض سعر للعميل (Excel)', cost: 'تقرير التكلفة (Excel — داخلي)' };
/** تنزيل Excel أصلي من الخادم (الصلاحيات تُفرض هناك). */
export async function downloadSampleXlsx(sampleId: string, doc: SampleXlsxDoc): Promise<void> {
  const token = getStoredToken();
  const res = await fetch(`${getApiBaseUrl()}${W}/samples/${sampleId}/export?doc=${doc}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) { let m = 'تعذر التصدير'; try { m = ((await res.json()) as { message?: string }).message ?? m; } catch { /* */ } throw new Error(m); }
  const blob = await res.blob();
  const name = /filename="?([^";]+)"?/i.exec(res.headers.get('Content-Disposition') || '')?.[1] ?? `sample-${doc}.xlsx`;
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

export interface LibraryRow { id: string; sample_no: string; material_name: string | null; custom_code: string | null; status: string; created_at: string; customer_name: string | null; version_no: number | null; colors_count: number | null; approved_price: number | null; approved_currency: string | null }
export const getLibrary = (q: { q?: string; status?: string; from?: string; to?: string }) =>
  data<LibraryRow[]>(apiFetch(`${W}/library?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as Array<[string, string]>).toString()}`));
export const reuseSpecApi = (targetId: string, sourceSampleId: string) => data<{ copiedFrom: string }>(apiFetch(`${W}/samples/${targetId}/reuse-spec`, send('POST', { sourceSampleId })));
export interface ProfitRow { sample_id: string; sample_no: string; material_name: string | null; customer_name: string | null; cost_basis: string; cost_amount: number | null; cost_currency: string | null; sell_price: number | null; sell_currency: string | null; profit_amount: number | null; effective_margin_pct: number | null; approved_at: string | null }
export interface ProfitReport { rows: ProfitRow[]; totals: Array<{ currency: string; samples: number; sell: number; profit: number; marginPct: number | null }> }
export const getProfitability = (q: { from?: string; to?: string }) =>
  data<ProfitReport>(apiFetch(`${W}/profitability?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as Array<[string, string]>).toString()}`));
export async function downloadProfitabilityXlsx(q: { from?: string; to?: string }): Promise<void> {
  const token = getStoredToken();
  const res = await fetch(`${getApiBaseUrl()}${W}/profitability/export?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as Array<[string, string]>).toString()}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) { let m = 'تعذر التصدير'; try { m = ((await res.json()) as { message?: string }).message ?? m; } catch { /* */ } throw new Error(m); }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `samples-profitability-${todayYmd()}.xlsx`; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}
