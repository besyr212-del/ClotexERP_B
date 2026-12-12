import { apiFetch } from './client';
import { lazyLabels, tx } from '../orders/orderI18n';

const SOURCE_LABELS_AR: Record<string, string> = {
  CUSTOMER_PHYSICAL: 'عينة فعلية من العميل', VERBAL: 'طلب شفهي', INTERNAL: 'تطوير داخلي', MODIFY_EXISTING: 'تعديل خامة موجودة', TRIAL_FOR_ORDER: 'عينة تجريبية لطلبية',
};
export const SOURCE_LABELS: Record<string, string> = lazyLabels(SOURCE_LABELS_AR);
const PURPOSE_LABELS_AR: Record<string, string> = {
  TECH_ANALYSIS: 'تحليل فني', FEASIBILITY: 'دراسة إمكانية التصنيع', COSTING: 'تحديد التكلفة', QUOTE: 'تقديم سعر للعميل',
  TRIAL: 'تنفيذ عينة تجريبية', NEW_DEVELOPMENT: 'تطوير خامة جديدة', MODIFY_SPEC: 'تعديل مواصفات خامة',
};
export const PURPOSE_LABELS: Record<string, string> = lazyLabels(PURPOSE_LABELS_AR);
const STATUS_LABELS_AR: Record<string, string> = {
  DRAFT: 'مسودة', REGISTERED: 'مسجّلة', TECH_REVIEW: 'التحليل الفني', COSTING: 'التسعير والتكلفة', QUOTED: 'عرض السعر', TRIAL: 'التنفيذ التجريبي', QC: 'فحص الجودة',
  AWAITING_DECISION: 'بانتظار القرار', APPROVED: 'معتمدة', REVISION_REQUESTED: 'طلب تعديل', REJECTED: 'مرفوضة', NO_RESPONSE: 'لا رد من العميل',
  CONVERTED: 'محوّلة لطلبية', ARCHIVED: 'مؤرشفة', COMPLETED: 'اكتملت الدراسة',
};
export const STATUS_LABELS: Record<string, string> = lazyLabels(STATUS_LABELS_AR);
const STAGE_LABELS_AR: Record<string, string> = { TECH_REVIEW: 'التحليل الفني', COSTING: 'التسعير والتكلفة', TRIAL: 'التنفيذ التجريبي', QC: 'فحص الجودة' };
export const STAGE_LABELS: Record<string, string> = lazyLabels(STAGE_LABELS_AR);

export interface SampleRow {
  id: string; sample_no: string; barcode: string; source_kind: string; status: string; purposes: string[]; material_name: string;
  expected_date: string | null; follow_up_date: string | null; storage_location: string | null; customer_id: string | null; party_name: string | null;
  follow_up_name: string | null; created_at: string; required_stages: string[]; done_stages: string[]; skipped_stages: string[];
  must_return: boolean; return_status: string; converted_order_id: string | null; current_version: number; approved_version: number | null;
  follow_up_overdue?: boolean;
}
export interface SampleContact { id: string; kind: 'CONTACT' | 'RESCHEDULE'; contactedOn: string; channel: string | null; outcome: string | null; note: string | null; previousFollowUpDate: string | null; nextFollowUpDate: string | null; versionNo: number | null; orderId: string | null; orderNo: string | null; createdAt: string; contactUserName: string | null }
export interface SampleColor { name: string; code?: string; qty?: number }
export interface SampleVersion {
  id: string; version_no: number; reason: string | null; colors: SampleColor[]; spec: Record<string, string | number | undefined>;
  attachments: Array<{ url: string; name?: string; kind?: 'IMAGE' | 'DRAWING' }>; qa_result: string | null; qa_notes: string | null; customer_decision: string; decision_note: string | null;
  executed_at: string | null; margin_amount?: number; margin_pct?: number; cost_amount?: string | null; cost_currency?: string | null; price_amount?: string | null; price_currency?: string | null;
}
export interface SampleDetail {
  sample: SampleRow & Record<string, any>; versions: SampleVersion[]; canSeeCost: boolean; canSeePrice: boolean;
  events: Array<{ id: string; event_type: string; from_status: string | null; to_status: string | null; note: string | null; created_at: string; user_name: string | null }>;
  custody: Array<{ id: string; to_department: string | null; to_location: string | null; note: string | null; created_at: string; to_user_name: string | null }>;
  orders: Array<{ id: string; order_no: string }>;
  contacts: SampleContact[];
  branches: SampleBranch[]; tasks: SampleTask[]; canSeeMargin: boolean;
}
export interface SampleBranch { id: string; branch_no: number; code: string; name: string; colors: SampleColor[]; notes: string | null; status: 'ACTIVE' | 'APPROVED' | 'DROPPED' }
export interface SampleTask { id: string; stage: string; title: string; assignee_user_id: string | null; assignee_name: string | null; state: string; note: string | null; due_date: string | null }
export interface MyTask { id: string; sample_id: string; stage: string; title: string; state: string; due_date: string | null; sample_no: string; material_name: string; party_name: string | null; overdue: boolean }
export interface SampleReport { byStatus: Array<{ status: string; n: number }>; kpi: Record<string, number | null>; tasks: Array<{ state: string; n: number }>; overdueTasks: number }
export const TASK_STAGE_LABELS: Record<string, string> = lazyLabels({ TECH_REVIEW: 'التحليل الفني', COSTING: 'دراسة التكلفة', PRICING: 'التسعير', TRIAL: 'التنفيذ التجريبي', QC: 'فحص الجودة', CUSTOMER_FOLLOWUP: 'متابعة العميل', OTHER: 'أخرى' });
export const TASK_STATE_LABELS: Record<string, string> = lazyLabels({ PENDING_RECEIPT: 'بانتظار الاستلام', IN_PROGRESS: 'قيد التنفيذ', COMPLETED: 'مكتملة', NEEDS_REVISION: 'تحتاج تعديل', ON_HOLD: 'معلقة', NOT_REQUIRED: 'غير مطلوبة' });
const B = '/api/samples';
const j = (method: string, body?: unknown): RequestInit => ({ method, body: body === undefined ? undefined : JSON.stringify(body) });
type R<T> = { ok: boolean; data: T };
export const listSamples = (p: Record<string, string | boolean | undefined>) => {
  const q = new URLSearchParams(); for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== '' && v !== false) q.set(k, String(v));
  return apiFetch<R<{ rows: SampleRow[]; total: number }>>(`${B}?${q}`).then((r) => r.data);
};
export const getSample = (id: string) => apiFetch<R<SampleDetail>>(`${B}/${id}`).then((r) => r.data);
export const createSample = (body: Record<string, unknown>) => apiFetch<R<{ id: string; sampleNo: string; barcode: string }>>(B, j('POST', body)).then((r) => r.data);
export const updateSample = (id: string, body: Record<string, unknown>) => apiFetch<R<null>>(`${B}/${id}`, j('PUT', body));
export const changeSampleStatus = (id: string, body: { status: string; note?: string; skip?: string[]; followUpDate?: string | null }) => apiFetch<R<null>>(`${B}/${id}/status`, j('POST', body));
export const createSampleVersion = (id: string, reason: string) => apiFetch<R<{ versionNo: number }>>(`${B}/${id}/versions`, j('POST', { reason })).then((r) => r.data);
export const updateSampleVersion = (id: string, vid: string, body: Record<string, unknown>) => apiFetch<R<null>>(`${B}/${id}/versions/${vid}`, j('PUT', body));
export const decideSampleVersion = (id: string, vid: string, body: { decision: 'APPROVED' | 'REJECTED' | 'REVISION'; note?: string }) => apiFetch<R<null>>(`${B}/${id}/versions/${vid}/approve`, j('POST', body));
export const moveSampleCustody = (id: string, body: Record<string, unknown>) => apiFetch<R<null>>(`${B}/${id}/custody`, j('POST', body));
export const submitSample = (id: string) => apiFetch<R<null>>(`${B}/${id}/submit`, j('POST', {}));
export const reopenSample = (id: string, reason: string) => apiFetch<R<null>>(`${B}/${id}/reopen`, j('POST', { reason }));
export const convertSampleToOrder = (id: string, body: Record<string, unknown> = {}) => apiFetch<R<{ orderId: string; orderNo: string; duplicate?: boolean }>>(`${B}/${id}/convert`, j('POST', body)).then((r) => r.data);
export const requestTrialSample = (lineId: string, note?: string) => apiFetch<R<{ id: string; sampleNo: string }>>(`${B}/from-order-line`, j('POST', { lineId, note })).then((r) => r.data);
export const addSampleContact = (id: string, body: { contactedOn?: string; channel?: string | null; outcome: string; note?: string | null; nextFollowUpDate?: string | null; versionId?: string | null }) => apiFetch<R<{ id: string }>>(`${B}/${id}/contacts`, j('POST', body));
export const rescheduleSampleFollowUp = (id: string, body: { nextFollowUpDate: string; reason: string }) => apiFetch<R<{ id: string }>>(`${B}/${id}/follow-up/reschedule`, j('POST', body));

export const getMyTasks = (all = false) => apiFetch<R<MyTask[]>>(`${B}/my-tasks${all ? '?all=true' : ''}`).then((r) => r.data);
export const getSampleReport = () => apiFetch<R<SampleReport>>(`${B}/report`).then((r) => r.data);
export const createSampleTask = (id: string, body: { stage: string; title?: string; assigneeUserId?: string | null; dueDate?: string | null; note?: string | null }) => apiFetch<R<{ id: string }>>(`${B}/${id}/tasks`, j('POST', body));
export const setSampleTaskState = (id: string, tid: string, state: string, note?: string) => apiFetch<R<null>>(`${B}/${id}/tasks/${tid}/state`, j('POST', { state, note }));
export const createSampleBranch = (id: string, body: { name: string; colors?: SampleColor[]; notes?: string | null }) => apiFetch<R<{ id: string; code: string }>>(`${B}/${id}/branches`, j('POST', body));
export const setSampleBranchStatus = (id: string, bid: string, status: string) => apiFetch<R<null>>(`${B}/${id}/branches/${bid}/status`, j('POST', { status }));
export const setSampleCustomCode = (id: string, code: string | null) => apiFetch<R<null>>(`${B}/${id}/custom-code`, j('PUT', { code }));
