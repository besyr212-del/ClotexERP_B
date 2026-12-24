import { apiFetch } from './client';

export type PartyType = 'CUSTOMER' | 'SUPPLIER';
export type PartyAuditSide = 'customers' | 'suppliers';
export type PartyAuditCategoryGroup = 'FINANCIAL' | 'ADMIN';
export type PartyAuditAmountKind = 'PRICED' | 'PENDING_PRICING' | 'UNSPECIFIED' | 'NON_FINANCIAL' | 'REDACTED';

export type PartyAuditKpiKey =
  | 'all'
  | 'accountsCreated'
  | 'financialOps'
  | 'priceEdits'
  | 'modifications'
  | 'returns'
  | 'cancellations'
  | 'deletionsAndDisabled';

export type PartyAuditSortBy =
  | 'eventAtDesc'
  | 'eventAtAsc'
  | 'amountDesc'
  | 'amountAsc'
  | 'partyNameAsc'
  | 'activityTypeAsc';

export interface PartyAuditLogRow {
  id: string;
  eventKey: string;
  eventAt: string;
  partyType: PartyType;
  partyId: string | null;
  partyName: string;
  partyCode: string | null;
  partyPhone: string | null;
  partyDeleted: boolean;
  salesRepId: string | null;
  salesRepName: string | null;
  activityType: string;
  activityLabelAr: string;
  categoryGroup: PartyAuditCategoryGroup;
  categoryLabelAr: string;
  referenceType: string | null;
  referenceId: string | null;
  referenceNo: string | null;
  targetPath: string | null;
  status: string;
  statusLabelAr: string;
  amount: number | null;
  amountKind?: PartyAuditAmountKind;
  currencyCode: string | null;
  financialDelta: number | null;
  actorUserId: string | null;
  actorName: string | null;
  approverUserId: string | null;
  approverName: string | null;
  reason: string | null;
  description: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  financialRedacted: boolean;
  source: string;
}

export interface PartyAuditSummary {
  total: number;
  accountsCreated: number;
  financialOps: number;
  priceEdits: number;
  modifications: number;
  returns: number;
  cancellations: number;
  deletionsAndDisabled: number;
  currencyTotals: Array<{ currencyCode: string; totalAmount: number; count: number }>;
}

export interface PartyAuditFilterOptions {
  parties: Array<{ id: string; name: string; code: string | null; phone: string | null; isActive: boolean }>;
  salesReps: Array<{ id: string; name: string }>;
  actors: Array<{ id: string; name: string }>;
  activityTypes: Array<{ code: string; labelAr: string; categoryGroup: PartyAuditCategoryGroup; count: number }>;
  statuses: Array<{ code: string; labelAr: string; count: number }>;
  currencies: string[];
  canSeeCost: boolean;
}

export interface PartyAuditQueryFilters {
  search?: string;
  period?: string;
  dateFrom?: string;
  dateTo?: string;
  partyId?: string;
  salesRepId?: string;
  actorUserId?: string;
  categoryGroup?: PartyAuditCategoryGroup;
  activityType?: string;
  status?: string;
  currencyCode?: string;
  amountMin?: string | number;
  amountMax?: string | number;
  kpiFilter?: PartyAuditKpiKey;
  sortBy?: PartyAuditSortBy;
  page?: number;
  pageSize?: number;
  includeFilters?: boolean;
}

export interface PartyAuditPermissions {
  view: boolean;
  costView: boolean;
  print: boolean;
  export: boolean;
}

export interface PartyAuditListResponse {
  ok: boolean;
  rows: PartyAuditLogRow[];
  total: number;
  page: number;
  pageSize: number;
  summary: PartyAuditSummary;
  canSeeCost: boolean;
  permissions: PartyAuditPermissions;
  filters?: PartyAuditFilterOptions;
}

function buildFilterSearchParams(filters: PartyAuditQueryFilters): URLSearchParams {
  const sp = new URLSearchParams();
  const entries: Array<[string, string | number | undefined]> = [
    ['search', filters.search],
    ['period', filters.period],
    ['dateFrom', filters.dateFrom],
    ['dateTo', filters.dateTo],
    ['partyId', filters.partyId],
    ['salesRepId', filters.salesRepId],
    ['actorUserId', filters.actorUserId],
    ['categoryGroup', filters.categoryGroup],
    ['activityType', filters.activityType],
    ['status', filters.status],
    ['currencyCode', filters.currencyCode],
    ['amountMin', filters.amountMin],
    ['amountMax', filters.amountMax],
    ['kpiFilter', filters.kpiFilter && filters.kpiFilter !== 'all' ? filters.kpiFilter : undefined],
    ['sortBy', filters.sortBy],
    ['page', filters.page],
    ['pageSize', filters.pageSize],
    ['includeFilters', filters.includeFilters ? '1' : undefined],
  ];
  for (const [k, v] of entries) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (!s) continue;
    sp.set(k, s);
  }
  return sp;
}

export async function listPartyAuditLogsApi(
  side: PartyAuditSide,
  filters: PartyAuditQueryFilters = {},
): Promise<PartyAuditListResponse> {
  const sp = buildFilterSearchParams(filters);
  const qs = sp.toString();
  return apiFetch<PartyAuditListResponse>(`/api/party-logs/${side}${qs ? `?${qs}` : ''}`);
}

export async function getPartyAuditSummaryApi(
  side: PartyAuditSide,
  filters: PartyAuditQueryFilters = {},
): Promise<{ ok: boolean; summary: PartyAuditSummary; canSeeCost: boolean }> {
  const sp = buildFilterSearchParams(filters);
  const qs = sp.toString();
  return apiFetch(`/api/party-logs/${side}/summary${qs ? `?${qs}` : ''}`);
}

export async function getPartyAuditFilterOptionsApi(
  side: PartyAuditSide,
  filters: PartyAuditQueryFilters = {},
): Promise<{ ok: boolean } & PartyAuditFilterOptions> {
  const sp = buildFilterSearchParams({
    period: filters.period,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    partyId: filters.partyId,
    salesRepId: filters.salesRepId,
    categoryGroup: filters.categoryGroup,
  });
  const qs = sp.toString();
  return apiFetch(`/api/party-logs/${side}/filters${qs ? `?${qs}` : ''}`);
}

export async function exportPartyAuditLogsApi(
  side: PartyAuditSide,
  filters: PartyAuditQueryFilters = {},
  mode: 'excel' | 'print' | 'pdf' = 'excel',
): Promise<PartyAuditListResponse> {
  const sp = buildFilterSearchParams({ ...filters, page: undefined, pageSize: undefined });
  sp.set('mode', mode);
  const endpoint = mode === 'print' ? 'print' : 'export';
  return apiFetch<PartyAuditListResponse>(`/api/party-logs/${side}/${endpoint}?${sp.toString()}`);
}

export async function getPartyAuditDetailApi(
  side: PartyAuditSide,
  eventKey: string,
): Promise<{ ok: boolean; row: PartyAuditLogRow; canSeeCost: boolean }> {
  return apiFetch(`/api/party-logs/${side}/${encodeURIComponent(eventKey)}`);
}

// واجهة التوافق الخلفي القديمة
export interface PartyActivityRow {
  id: string;
  party_type: PartyType;
  party_id: string | null;
  party_name: string;
  activity_type: string;
  reference_type: string | null;
  reference_id: string | null;
  reference_no: string | null;
  amount: string | null;
  currency_code: string | null;
  description: string;
  created_at: string;
  created_by_name?: string | null;
}

export async function listPartyLogs(params: {
  partyType: PartyType;
  search?: string;
  activityType?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
}): Promise<{ rows: PartyActivityRow[]; total: number; page: number; pageSize: number }> {
  const sp = new URLSearchParams({ partyType: params.partyType });
  if (params.search) sp.set('search', params.search);
  if (params.activityType) sp.set('activityType', params.activityType);
  if (params.dateFrom) sp.set('dateFrom', params.dateFrom);
  if (params.dateTo) sp.set('dateTo', params.dateTo);
  if (params.page) sp.set('page', String(params.page));
  if (params.pageSize) sp.set('pageSize', String(params.pageSize));
  return apiFetch(`/api/party-logs?${sp.toString()}`);
}
