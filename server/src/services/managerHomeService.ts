import type { Pool, PoolClient } from 'pg';
import { canApprove, canEditDirect, canPrice, canPriceCuts, userCan, type JwtPayload } from '../middleware/auth.js';
import { todayYmd } from '../utils/businessDate.js';
import { ALERT_TYPES, computeAlerts, getAlertSettings } from './alertCenterService.js';
import { canCreateBillingInvoice, canEditBilling } from './externalMfgAccess.js';
import { computeDailyAlerts } from './hr/hrInsights.js';
import { isReviewRequired } from './hr/hrSettings.js';
import { leaveRequestsEnabled, listLeaveRequests } from './hr/leaveRequestService.js';
import { listPricingQueueFor, type PricingQueueItem } from './pricingQueueService.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * C-111: قرارات تنتظر هذا المستخدم نفسه: كل نوع لمن يملك قراره فقط.
 * listPendingDecisions منفصلة وتبقى كما هي: تقرؤها لوحة المالك والملخص الدوري بلا مستخدم.
 */
export type ManagerDecisionKind = 'EDIT_REQUEST' | 'WASTE_DRAFT' | 'PRICING' | 'TRANSFER_DRAFT' | 'ADVANCE' | 'LEAVE_REQUEST';
export interface ManagerDecision {
  kind: ManagerDecisionKind;
  id: string;
  /** رقم المستند، أو اسم العنصر في طلب الإذن. */
  no: string;
  party: string | null;
  detail: string | null;
  by: string | null;
  at: string | null;
  href: string;
  /** له موافقة بضغطة من مساره الحالي. غيره يفتح شاشته. */
  quickApprove: boolean;
  pricingKind?: PricingQueueItem['kind'];
  amount?: number;
  currency?: string;
  leave?: { type: string; from: string; to: string; approvalMissed: boolean };
}

const WRITES = (u: JwtPayload) => u.role !== 'viewer' || Boolean(u.customPerms);
const canApproveAdvances = (u: JwtPayload) => u.role === 'admin' || u.permissions.includes('advances.approve');
export const canApproveLeaves = (u: JwtPayload) => (u.role === 'admin' || u.permissions.includes('attendance.approve')) && userCan(u, 'hr.attendance', 'approve');
export const canReadAttendance = (u: JwtPayload) => u.role === 'admin' || u.permissions.includes('attendance.manage') || u.permissions.includes('attendance.approve');

const ENTITY_HREF: Record<string, (id: string, label: string) => string> = {
  SALES_INVOICE: (id) => `/invoices/sales/${id}/edit`, PURCHASE_INVOICE: (id) => `/invoices/purchases/${id}/edit`,
  INTAKE_SLIP: (id) => `/inventory/intake-dispatch-slips?slip=${id}`, SUPPLIER: (_id, l) => `/suppliers?search=${encodeURIComponent(l)}`,
};

/** الأقدم أولاً، وما بلا تاريخ (مصنعية) في الآخر. */
export const oldestFirst = <T extends { at: string | null }>(list: T[]): T[] =>
  list.map((d) => [d.at ? new Date(d.at).getTime() : Infinity, d] as const).sort((a, b) => (a[0] === b[0] ? 0 : a[0] - b[0])).map(([, d]) => d);

/** السلف التي يقدر هذا المستخدم على خطوتها التالية الآن. withReview: ومعها ما ينتظر مراجعته (لوحة الموارد). */
export async function pendingAdvancesFor(db: Db, u: JwtPayload, withReview = false): Promise<Array<ManagerDecision & { step: 'REVIEW' | 'APPROVE' }>> {
  const approves = canApproveAdvances(u), reviews = withReview && (u.role === 'admin' || u.permissions.includes('advances.review') || (!u.customPerms && u.permissions.includes('advances.manage')));
  if (!approves && !reviews) return [];
  // مع اشتراط المراجعة لا تصل للمعتمد قبلها: مسار الاعتماد يرفضها.
  const required = await isReviewRequired(db as never, u.companyId);
  const rows = (await db.query(
    `SELECT a.id, a.advance_no, a.amount::float AS amount, a.currency_code, a.notes, a.status, a.reviewed_at IS NOT NULL AS reviewed, e.full_name, COALESCE(us.full_name, us.username) AS by, a.created_at::text AS at
       FROM payroll_employee_advances a JOIN payroll_employees e ON e.id=a.employee_id AND e.company_id=a.company_id LEFT JOIN users us ON us.id=a.created_by_user_id
      WHERE a.company_id=$1 AND a.status IN ('REQUESTED','REVIEWED')`, [u.companyId])).rows as Array<Record<string, any>>;
  return rows.flatMap((r) => {
    const step = approves && (r.reviewed || !required) ? 'APPROVE' as const : reviews && r.status === 'REQUESTED' ? 'REVIEW' as const : null;
    return step ? [{ kind: 'ADVANCE' as const, id: r.id, no: r.advance_no, party: r.full_name, detail: r.notes, by: r.by, at: r.at, href: '/salaries', quickApprove: true, amount: r.amount, currency: r.currency_code, step }] : [];
  });
}

/** طلبات الإجازة المنتظرة، عدا طلبات المستخدم نفسه: لا يقرر فيها. */
export async function pendingLeavesFor(db: Db, u: JwtPayload): Promise<ManagerDecision[]> {
  if (!canApproveLeaves(u)) return [];
  return (await listLeaveRequests(db, u.companyId, { status: 'PENDING', limit: null })).rows.filter((r) => r.requestedById !== u.sub).map((r) => ({
    kind: 'LEAVE_REQUEST', id: r.id, no: '', party: r.employeeName, detail: r.reason, by: r.requestedBy, at: r.requestedAt, href: `/hr/attendance?leaveRequest=${r.id}`, quickApprove: !r.approvalMissed,
    leave: { type: r.leaveType, from: r.from, to: r.to, approvalMissed: r.approvalMissed } }));
}

/** كل القرارات بلا حد، الأقدم أولاً. */
export async function listDecisionsFor(db: Db, u: JwtPayload): Promise<ManagerDecision[]> {
  const out: ManagerDecision[] = [];
  const co = u.companyId, scope = u.warehouseIds ?? null;
  const rows = async (sql: string, params: unknown[] = []) => (await db.query(sql, [co, ...params])).rows as Array<Record<string, any>>;

  // الشرط نفسه في decideEditRequest: المعتمد العام أو المسؤول المعيّن، ولا أحد يقرر في طلبه.
  if (WRITES(u)) {
    for (const r of await rows(
      `SELECT e.id, e.entity_type, e.entity_id, e.entity_label, e.reason, COALESCE(us.full_name, us.username) AS by, e.created_at::text AS at
         FROM edit_requests e JOIN users us ON us.id=e.requested_by
        WHERE e.company_id=$1 AND e.status='PENDING' AND e.requested_by <> $2 AND ($3::boolean OR e.supervisor_id=$2)`, [u.sub, canEditDirect(u, 'sales.invoices')])) {
      out.push({ kind: 'EDIT_REQUEST', id: r.id, no: r.entity_label, party: null, detail: r.reason, by: r.by, at: r.at, quickApprove: true,
        href: ENTITY_HREF[r.entity_type]?.(r.entity_id, r.entity_label) ?? `/customers?search=${encodeURIComponent(r.entity_label)}` });
    }
  }
  if (canApprove(u, 'inventory.waste')) {
    for (const r of await rows(
      `SELECT id, waste_no, waste_type, created_at::text AS at FROM inventory_waste_records WHERE company_id=$1 AND status='DRAFT' AND ($2::uuid[] IS NULL OR warehouse_id = ANY($2))`, [scope])) {
      out.push({ kind: 'WASTE_DRAFT', id: r.id, no: r.waste_no, party: null, detail: r.waste_type, by: null, at: r.at, href: `/inventory/depreciation?search=${encodeURIComponent(r.waste_no)}`, quickApprove: false });
    }
  }
  // قرار بشير (2-1-2027): فاتورة البيع يسعّرها ويعتمدها محاسب تسعير المبيعات لا المدير، فلا بيع ولا قص ولا مرتجع بيع هنا. الصلاحيات نفسها لم تتغير.
  const prices: Partial<Record<PricingQueueItem['kind'], boolean>> = {
    PURCHASE: canPrice(u, 'purchases.invoices'), EXTERNAL: canEditBilling(u) || canCreateBillingInvoice(u),
  };
  for (const it of (await listPricingQueueFor(db as Pool, u, true)).items.filter((x) => prices[x.kind])) {
    out.push({ kind: 'PRICING', pricingKind: it.kind, id: it.id, no: it.invoiceNo, party: it.partyName, detail: null, by: null, at: it.invoiceDate || null, quickApprove: false,
      href: it.href ?? `/invoices/purchases/${it.id}/edit` });
  }
  // التأكيد يلزمه الطرفان ضمن مستودعات المستخدم.
  if (WRITES(u) && userCan(u, 'inventory.transfers', 'approve')) {
    for (const r of await rows(
      `SELECT id, transfer_no, created_at::text AS at FROM inventory_transfers WHERE company_id=$1 AND status='DRAFT' AND ($2::uuid[] IS NULL OR (from_warehouse_id = ANY($2) AND to_warehouse_id = ANY($2)))`, [scope])) {
      out.push({ kind: 'TRANSFER_DRAFT', id: r.id, no: r.transfer_no, party: null, detail: null, by: null, at: r.at, href: '/inventory/transfers', quickApprove: false });
    }
  }
  out.push(...(await pendingAdvancesFor(db, u)), ...(await pendingLeavesFor(db, u)));
  return oldestFirst(out);
}

const LATE_TYPES = ['ORDER_LATE', 'EXTERNAL_LATE', 'DRAFT_STALE'] as const;
/** غائب = لا يرى شاشته، null = أطفأه المدير. SALES_PRICING_LATE: قص ومرتجع بيع بلا سعر بعمر المسودات، للمتابعة فقط. */
export type LateWork = Partial<Record<(typeof LATE_TYPES)[number] | 'SALES_PRICING_LATE', { total: number; items: Array<{ id: string; title: string; detail: string; severity: string; href: string }> } | null>>;

/** شغل متأخر بقواعد مركز التنبيهات نفسها وبمدده. المؤجَّل لا يظهر، والنوع المطفأ = null. */
async function lateWork(db: Db, u: JwtPayload): Promise<LateWork> {
  const companyId = u.companyId;
  const sees: Record<(typeof LATE_TYPES)[number], boolean> = {
    ORDER_LATE: userCan(u, 'orders', 'view'), EXTERNAL_LATE: userCan(u, 'external.jobs', 'view'), DRAFT_STALE: userCan(u, 'sales.invoices', 'view') || userCan(u, 'purchases.invoices', 'view'),
  };
  const seesDraft = (key: string) => userCan(u, key.startsWith('DRAFT_STALE:SALES:') ? 'sales.invoices' : 'purchases.invoices', 'view');
  const s = await getAlertSettings(db, companyId);
  const only = { ...s, disabledTypes: ALERT_TYPES.map((t) => t.type).filter((t) => !(LATE_TYPES as readonly string[]).includes(t) || s.disabledTypes.includes(t)) };
  const alerts = await computeAlerts(db, companyId, only, null);
  const snoozed = new Set((await db.query<{ alert_key: string }>(
    `SELECT alert_key FROM alert_states WHERE company_id=$1 AND status='SNOOZED' AND snoozed_until >= $2::date AND alert_type = ANY($3::text[])`, [companyId, todayYmd(), [...LATE_TYPES]])).rows.map((r) => r.alert_key));
  const late: LateWork = Object.fromEntries(LATE_TYPES.filter((type) => sees[type]).map((type) => {
    if (s.disabledTypes.includes(type)) return [type, null];
    const mine = alerts.filter((a) => a.type === type && !snoozed.has(a.key) && (type !== 'DRAFT_STALE' || seesDraft(a.key)));
    return [type, { total: mine.length, items: mine.slice(0, 5).map((a) => ({ id: a.key.split(':').at(-1)!, title: a.title, detail: a.detail, severity: a.severity, href: a.href })) }];
  }));
  // listPricingQueueFor يخفي القص عمّن لا يسعّره وعن غير مستودعاته.
  const priced = { CUT: true, CUT_DISPATCH: true, RETURN: userCan(u, 'sales.returns', 'view') } as Partial<Record<PricingQueueItem['kind'], boolean>>;
  if (priced.RETURN || canPriceCuts(u)) {
    const age = (d: string) => Math.floor((Date.parse(todayYmd()) - Date.parse(d.slice(0, 10))) / 86400000);
    const old = s.disabledTypes.includes('DRAFT_STALE') ? null
      : (await listPricingQueueFor(db as Pool, u, true)).items.filter((x) => priced[x.kind] && x.invoiceDate && age(x.invoiceDate) > s.draftAgeDays).sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate));
    late.SALES_PRICING_LATE = old && { total: old.length, items: old.slice(0, 5).map((x) => ({ id: x.id, title: `${x.label} ${x.invoiceNo}`, detail: `${x.partyName ?? ''} · عمره ${age(x.invoiceDate)} يوماً`, severity: 'LOW', href: x.href ?? '/' })) };
  }
  return late;
}

type Money = Array<{ currency: string; total: number; count: number }>;

export interface ManagerHome {
  date: string;
  decisions: { total: number; byKind: Partial<Record<ManagerDecisionKind, number>>; items: ManagerDecision[] };
  /** غائب عمّن لا يرى فواتير البيع. */
  salesToday?: Money;
  /** غائب عن الرد لمن لا يملك dashboard.cash_totals. */
  receiptsToday?: Money;
  /** فرع مصر، لمن يقرأ الدوام. */
  absentToday?: { absent: number; onLeave: number; notRecorded: number; activeEmployees: number };
  late: LateWork;
}

export async function getManagerHome(db: Db, u: JwtPayload, opts: { cashTotals: boolean; limit: number }): Promise<ManagerHome> {
  const date = todayYmd();
  const money = async (sql: string): Promise<Money> => (await db.query<{ currency: string; total: number; count: number }>(sql, [u.companyId, date])).rows;
  const all = await listDecisionsFor(db, u);
  const byKind: ManagerHome['decisions']['byKind'] = {};
  for (const d of all) byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;
  const home: ManagerHome = {
    date,
    decisions: { total: all.length, byKind, items: all.slice(0, opts.limit) },
    salesToday: !userCan(u, 'sales.invoices', 'view') ? undefined : await money(`SELECT currency_code AS currency, sum(total_amount)::float AS total, count(*)::int AS count FROM sales_invoices WHERE company_id=$1 AND document_status='CONFIRMED' AND invoice_date=$2::date GROUP BY 1 ORDER BY 1`),
    late: await lateWork(db, u),
  };
  if (opts.cashTotals) {
    home.receiptsToday = await money(`SELECT currency_code AS currency, sum(amount)::float AS total, count(*)::int AS count FROM vouchers WHERE company_id=$1 AND status='CONFIRMED' AND voucher_type='RECEIPT' AND voucher_date=$2::date GROUP BY 1 ORDER BY 1`);
  }
  if (canReadAttendance(u) && (await leaveRequestsEnabled(db, u.companyId))) {
    const a = await computeDailyAlerts(u.companyId, date, db as never);
    home.absentToday = { absent: a.absent.length, onLeave: a.onLeave.length, notRecorded: a.notRecorded.length, activeEmployees: a.activeEmployees };
  }
  return home;
}
