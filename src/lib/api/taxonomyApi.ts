import { apiFetch } from './client';

const base = '/api/inventory/taxonomy';
const json = (body: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const reqKey = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random()}`);
async function get<T>(path: string): Promise<T> { return (await apiFetch<{ ok: boolean; data: T }>(`${base}${path}`)).data; }
async function post<T>(path: string, body: unknown): Promise<T> { return (await apiFetch<{ ok: boolean; data: T }>(`${base}${path}`, { ...json(body), timeoutMs: 300_000 })).data; }

export interface TreeRow {
  item_id: string; item_name: string; internal_code: string; supplier_code: string | null; item_active: boolean;
  color_id: string | null; name_ar: string | null; name_tr: string | null; color_code: string | null; supplier_color_code: string | null;
  rolls: number; meters: number; kg: number; fabric_stage?: 'RAW' | 'FINISHED' | null; merged_into?: string | null; reserved?: number;
  source?: 'ROLL' | 'VARIANT' | 'CATEGORY' | null; color_active?: boolean | null; variant_active?: boolean | null;
  category_l3_id?: string | null; category_l4_id?: string | null; category_active?: boolean | null;
}
export type StageFilter = 'ALL' | 'RAW' | 'FINISHED';
const stageQs = (s?: StageFilter) => (s && s !== 'ALL' ? `?stage=${s}` : '');
export interface ReclassItem { itemId: string; name: string; code: string; currentStage: string | null; rollsHere: number; metersHere: number; kgHere: number; rollsInOtherStage: number; plan: string; twinItemId: string | null }
export interface ReclassPreview {
  warehouse: { id: string; name: string }; applyEnabled: boolean; guarantees: string[];
  totals: { items: number; rolls: number; meters: number; kg: number };
  byPlan: Array<{ plan: string; items: number; rolls: number; meters: number; kg: number }>; items: ReclassItem[];
}
export interface Finding { kind: string; severity: 'info' | 'review' | 'conflict'; itemIds: string[]; colorIds: string[]; message: string; rolls: number }
export interface Operation { id: string; op_type: string; status: 'APPLIED' | 'UNDONE'; reason: string; summary: Record<string, unknown>; created_at: string; undone_at: string | null }
export interface PlanGroup { key: string; itemName: string; itemCode: string; colorName: string; colorCode: string; rollIds: string[]; barcodes: string[]; meters: number; fromItems: string[] }
export interface ExcludedRow { rollId: string | null; barcode: string; batchId: string; rowNo: number; reason: string; category: string; confidence: string }
export interface CorrectionPlan { groups: PlanGroup[]; excluded: ExcludedRow[]; eligibleRolls: number }
export interface RollRow { id: string; barcode: string; roll_no: string | null; length_m: number; actual_weight_kg: number | null; status: string; lot_no: string | null; color_id: string | null }

export interface ConflictOption { colorId: string; name: string; code: string; rolls: number; meters: number; kg: number; sourceRolls: number }
export interface ConflictGroup { id: string; kind: 'COLOR_MULTI_CODES' | 'CODE_MULTI_COLORS'; itemId: string; itemName: string; itemCode: string; label: string; options: ConflictOption[]; totalRolls: number; totalMeters: number }
export type DecisionTarget = { colorId: string } | { name: string; code: string };
export interface DecisionPreview { target: { name: string; code: string; willCreate: boolean }; rolls: number; alreadyOnTarget: number; meters: number; kg: number; conflict: string | null }

export interface ConflictFilters { q?: string; kind?: string; warehouseId?: string; sort?: 'rolls' | 'quantity' }
export type InfoState = 'ACTIVE' | 'EMPTY' | 'MERGED' | 'ARCHIVED';
export interface InfoCardData {
  kind: 'item' | 'color'; id: string; name?: string; itemCode?: string; itemName?: string; colorName?: string; colorCode?: string; itemId?: string;
  stage: 'RAW' | 'FINISHED' | null; season: string; pattern: string | null; category?: string | null; warehouses: string[];
  rolls: number; meters: number; kg: number; reservedRolls: number; state: InfoState; mergedInto: string | null;
}
export interface BeforeAfter { before: InfoCardData; after: InfoCardData }
export interface MergePreview {
  rolls: number; meters: number; kg: number; unifiedColors: string[]; addedColors: string[]; conflict: string | null;
  source?: BeforeAfter; target?: BeforeAfter;
}
export interface RelinkPreviewData { rolls: number; meters: number; kg: number; alreadyCorrect: number; sources?: Array<BeforeAfter & { moved: number }>; target?: BeforeAfter }
export interface ColorTableRowData {
  colorId: string; name: string; code: string; rolls: number; meters: number; kg: number; reserved: number; noSource: number;
  originals: Array<{ name: string; code: string; rolls: number; files: string[] }>;
}
export interface ColorTableData { item: { id: string; name: string; code: string; stage: string | null }; rows: ColorTableRowData[]; totalRolls: number }
export interface ColorTableInput { colorId?: string | null; rollIds?: string[]; name: string; code: string }
export interface ColorTablePreview {
  changedRolls: number; selectedRolls: number; meters: number; kg: number; conflicts: string[]; remainingConflicts: string[]; ok: boolean;
  targets: Array<{ name: string; code: string; willCreate: boolean; rolls: number; meters: number; kg: number; fromLabels: string[] }>;
}
export interface Suggestion { fromColorId: string; rollIds: string[]; name: string; code: string; rolls: number; changed: boolean; sources: string[] }
export interface InfoRoll { id: string; barcode: string; status: string; quantity: number; unit: 'm' | 'kg'; warehouse: string | null; originalName: string | null; originalCode: string | null; sourceFile: string | null }
export interface ResolvedEntry { id: string; op_type: string; status: 'APPLIED' | 'UNDONE'; reason: string; created_at: string; item_id: string | null; item_name: string | null; summary: { rolls?: number } }

const qs = (o: Record<string, string | undefined>) => { const p = Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`); return p.length ? `?${p.join('&')}` : ''; };

export const taxonomyApi = {
  conflicts: (stage?: StageFilter, f: ConflictFilters = {}) => get<ConflictGroup[]>(`/conflicts${qs({ stage: stage && stage !== 'ALL' ? stage : undefined, q: f.q?.trim(), kind: f.kind, warehouseId: f.warehouseId, sort: f.sort })}`),
  resolvedConflicts: () => get<ResolvedEntry[]>('/conflicts/resolved'),
  colorTable: (itemId: string) => get<ColorTableData>(`/color-table?itemId=${itemId}`),
  suggestOriginals: (itemId: string) => get<{ rows: Suggestion[]; unchangedRolls: number; noSourceRolls: number }>(`/color-table/suggest-originals?itemId=${itemId}`),
  previewColorTable: (itemId: string, rows: ColorTableInput[]) => post<ColorTablePreview>('/color-table/preview', { itemId, rows }),
  applyColorTable: (itemId: string, rows: ColorTableInput[], reason: string, requestKey: string) =>
    post<{ summary: { rolls: number } }>('/color-table/apply', { itemId, rows, reason, requestKey }),
  newRequestKey: reqKey,
  info: (itemId: string, colorId?: string | null) => get<InfoCardData>(`/info?itemId=${itemId}${colorId ? `&colorId=${colorId}` : ''}`),
  infoRolls: (itemId: string, colorId?: string | null) => get<InfoRoll[]>(`/info/rolls?itemId=${itemId}${colorId ? `&colorId=${colorId}` : ''}`),
  applyReclass: (warehouseId: string, reason: string) => post<{ summary: { items: number; rolls: number; failed: Array<{ name: string; error: string }> } }>('/stage-reclass/apply', { warehouseId, reason, requestKey: reqKey() }),
  previewReclass: (warehouseId: string) => post<ReclassPreview>('/stage-reclass/preview', { warehouseId }),
  previewDecision: (itemId: string, colorIds: string[], target: DecisionTarget) => post<DecisionPreview>('/conflicts/preview', { itemId, colorIds, target }),
  applyDecision: (itemId: string, colorIds: string[], target: DecisionTarget, reason: string) =>
    post<{ summary: { rolls: number } }>('/conflicts/apply', { itemId, colorIds, target, reason, requestKey: reqKey() }),
  tree: (stage?: StageFilter, opts?: { itemId?: string | null; itemIds?: string[] | null; includeEmpty?: boolean }) => {
    const p = new URLSearchParams();
    if (stage && stage !== 'ALL') p.set('stage', stage);
    if (opts?.itemId) p.set('itemId', opts.itemId);
    if (opts?.itemIds?.length) p.set('itemIds', opts.itemIds.join(','));
    if (opts?.includeEmpty) p.set('includeEmpty', '1');
    const qstr = p.toString();
    return get<TreeRow[]>(`/tree${qstr ? `?${qstr}` : ''}`);
  },
  audit: () => get<{ findings: Finding[]; counts: Record<string, number>; items: number; colors: number }>('/audit'),
  rolls: (itemId: string, colorId?: string | null) => get<RollRow[]>(`/rolls?itemId=${itemId}${colorId ? `&colorId=${colorId}` : ''}`),
  operations: () => get<Operation[]>('/operations'),
  undo: (id: string) => post<{ rolls: number }>(`/operations/${id}/undo`, {}),
  edit: (
    entity: 'item' | 'color',
    id: string,
    patch: Record<string, unknown>,
    reason: string,
    opts?: { withinItemId?: string | null; updateCartelaText?: boolean; preserveBarcodes?: boolean; targetCartelaIds?: string[] | null; reactivateInactive?: boolean },
  ) =>
    post<{ operationId: string | null; operationIds?: string[]; duplicate?: boolean; summary?: Record<string, unknown> }>(
      '/edit',
      { entity, id, patch, reason, requestKey: reqKey(), ...(opts?.withinItemId ? { withinItemId: opts.withinItemId } : {}), ...(opts?.updateCartelaText !== undefined ? { updateCartelaText: opts.updateCartelaText } : {}), ...(opts?.preserveBarcodes !== undefined ? { preserveBarcodes: opts.preserveBarcodes } : {}), ...(opts?.targetCartelaIds !== undefined ? { targetCartelaIds: opts.targetCartelaIds } : {}), ...(opts?.reactivateInactive !== undefined ? { reactivateInactive: opts.reactivateInactive } : {}) },
    ),
  previewMerge: (entity: 'item' | 'color', sourceId: string, targetId: string, withinItemId?: string) =>
    post<MergePreview>('/preview-merge', { entity, sourceId, targetId, withinItemId }),
  merge: (entity: 'item' | 'color', sourceId: string, targetId: string, reason: string, withinItemId?: string) =>
    post<{ summary: { movedRolls: number; deactivatedSource: boolean } }>('/merge', { entity, sourceId, targetId, withinItemId, reason, requestKey: reqKey() }),
  previewRelink: (rollIds: string[], targetItemId: string, targetColorId?: string | null) =>
    post<RelinkPreviewData>('/preview-relink', { rollIds, targetItemId, targetColorId }),
  relink: (rollIds: string[], targetItemId: string, targetColorId: string | null, reason: string) =>
    post('/relink', { rollIds, targetItemId, targetColorId, reason, requestKey: reqKey() }),
  plan: (batchIds?: string[]) => post<CorrectionPlan>('/correction/plan', { batchIds }),
  applyCorrection: (reason: string, excludeRollIds: string[], batchIds?: string[]) =>
    post<{ operations: Array<{ operationId: string; rolls: number }>; skipped: Array<{ barcode: string; reason: string }>; excluded: ExcludedRow[] }>(
      '/correction/apply', { reason, excludeRollIds, batchIds, requestKey: reqKey() }),
  // ── N-0235: تصحيح من تدقيق الاستيراد (يعيد استخدام محرك N-0231) ──
  scanImportAuditItems: (filters: ImportAuditScanFilters = {}) =>
    apiFetch<{
      ok: boolean;
      data: { items: ImportAuditItemSummary[]; totals: ImportAuditScanTotals; conflictTypeCounts: Record<string, number>; reasonCounts?: Record<string, number> };
      permissions: { edit: boolean; merge: boolean; move: boolean; undo: boolean; audit: boolean; approveBulk: boolean };
    }>(`${base}/import-audit/items${qs({
      q: filters.q?.trim(),
      stage: filters.stage && filters.stage !== 'ALL' ? filters.stage : undefined,
      conflictType: filters.conflictType || undefined,
      reason: filters.reason || undefined,
      status: filters.status && filters.status !== 'ALL' ? filters.status : undefined,
      sort: filters.sort,
    })}`),
  fetchImportAuditItemDetails: (itemId: string) =>
    get<ImportAuditItemDetailsResult>(`/import-audit/items/${itemId}/details`),
  fetchImportAuditBulkTable: (itemId: string) =>
    apiFetch<{
      ok: boolean;
      data: import('./cartelaApi').BulkColorTableResult;
      permissions: import('./cartelaApi').ReconcilePermissions;
    }>(`${base}/import-audit/items/${itemId}/bulk-table`),
  fetchImportAuditBulkRolls: async (itemId: string, rowKey: string) =>
    (await apiFetch<{ ok: boolean; data: { rolls: import('./cartelaApi').BulkRollDetail[] } }>(
      `${base}/import-audit/items/${itemId}/bulk-rolls?rowKey=${encodeURIComponent(rowKey)}`,
    )).data.rolls,
  previewImportAuditBulk: (
    itemId: string,
    body: {
      rows: import('./cartelaApi').BulkEditRowInput[];
      targets?: { stock?: boolean; tree?: boolean; cartelaIds?: string[]; preserveBarcodes?: boolean; autoIsolateShared?: boolean; isolateAllShared?: boolean };
      itemPatch?: import('./cartelaApi').BulkItemPatchInput | null;
    },
  ) => post<import('./cartelaApi').BulkPreviewResult>(`/import-audit/items/${itemId}/bulk-preview`, body),
  applyImportAuditBulk: (
    itemId: string,
    body: {
      rows: import('./cartelaApi').BulkEditRowInput[];
      targets?: { stock?: boolean; tree?: boolean; cartelaIds?: string[]; preserveBarcodes?: boolean; autoIsolateShared?: boolean; isolateAllShared?: boolean };
      itemPatch?: import('./cartelaApi').BulkItemPatchInput | null;
      previewToken?: string | null;
      reason: string;
      requestKey: string;
    },
  ) => post<{ operationId: string; duplicate: boolean; summary: Record<string, any> }>(`/import-audit/items/${itemId}/bulk-apply`, body),
  previewImportAuditBatch: (itemIds: string[]) =>
    post<ImportAuditBatchPreviewResult>('/import-audit/batch-preview', { itemIds }),
  applyImportAuditBatch: (items: Array<{ itemId: string; previewToken?: string | null }>, reason: string, requestKey?: string) =>
    post<ImportAuditBatchApplyResult>(
      '/import-audit/batch-apply', { items, reason, requestKey: requestKey ?? reqKey() },
    ),
};

export type ImportAuditReasonCode =
  | 'ITEM_NAME_DIFF'
  | 'ITEM_CODE_DIFF'
  | 'COLOR_NAME_DIFF'
  | 'COLOR_CODE_DIFF'
  | 'COLOR_BOTH_DIFF'
  | 'ISOLATE_ONLY'
  | 'MISSING_IN_TREE'
  | 'MISSING_IN_CARTELA'
  | 'EMPTY_DEF';

export type ImportAuditConflictType =
  | 'ITEM_IDENTITY_MISMATCH'
  | 'COLOR_NAME_OR_CODE_MISMATCH'
  | 'CODE_SWAP_OR_INTERNAL_CONFLICT'
  | 'STOCK_TREE_CARTELA_DIFF'
  | 'SHARED_OR_DUPLICATE_COLOR'
  | 'EMPTY_DEF'
  | 'MISSING_IN_TREE_OR_CARTELA'
  | 'CONFLICTING_IMPORT_SOURCES'
  | 'MISSING_COLOR_DATA';

export type ImportAuditStatus = 'OPEN' | 'MANUAL_REVIEW' | 'APPROVED_RESOLVED' | 'REOPENED' | 'CLEAN';

export interface ImportAuditScanFilters {
  q?: string;
  stage?: StageFilter;
  conflictType?: ImportAuditConflictType | '';
  reason?: ImportAuditReasonCode | '';
  status?: 'ALL' | ImportAuditStatus | 'MISSING_DATA';
  sort?: 'conflicts' | 'rolls' | 'meters' | 'name';
}

export interface ImportAuditItemSummary {
  itemId: string;
  itemName: string;
  itemCode: string;
  stage: 'RAW' | 'FINISHED' | null;
  colorCount: number;
  rollCount: number;
  meters: number;
  kg: number;
  reservedRolls: number;
  sharedColorCount: number;
  emptyDefCount: number;
  hasMissingColorData: boolean;
  missingColorDataCount: number;
  missingColorReasons: string[];
  linkedCartelas: Array<{ id: string; serialNo: string; title: string; approved: boolean }>;
  hasImportSource: boolean;
  conflictTypes: ImportAuditConflictType[];
  conflictCount: number;
  conflictLabels: string[];
  reasonCodes?: ImportAuditReasonCode[];
  reasonLabels?: string[];
  manualCorrectionInfo?: { opId: string; opType: string; at: string; userName: string; reason: string; displayOnly?: boolean } | null;
  auditStatus: ImportAuditStatus;
  auditStatusLabel: string;
  canBatchCorrect: boolean;
  batchPlanSummary: string | null;
  batchExcludeReason: string | null;
  batchExcludeKind?: 'MISSING_DATA' | 'UNTRUSTED_SOURCE' | 'MANUAL_CORRECTED' | 'CONFLICT' | 'VALIDATION' | null;
  approvedDecision: import('./cartelaApi').BulkApprovedDecision | null;
}

export interface ImportAuditDetailColorRow {
  rowKey: string;
  original: { name: string; code: string; hasSource: boolean; label: string };
  current: { name: string; code: string };
  willBecome: { name: string; code: string };
  rolls: number;
  meters: number;
  kg: number;
  treeEffect: string;
  cartelaEffect: string;
  reasonCodes: ImportAuditReasonCode[];
  reasonText: string;
  isShared: boolean;
  isEmpty: boolean;
  manualCorrection: { opId: string; opType: string; at: string; userName: string; reason: string; displayOnly?: boolean } | null;
}

export interface ImportAuditItemDetailsResult {
  itemId: string;
  itemName: string;
  itemCode: string;
  itemRow: {
    hasDiff: boolean;
    origName: string;
    origCode: string;
    curName: string;
    curCode: string;
    reasonCodes: ImportAuditReasonCode[];
    reasonText: string;
  } | null;
  rows: ImportAuditDetailColorRow[];
  hasEligiblePlan: boolean;
  skipReason: string | null;
}

export interface ImportAuditScanTotals {
  totalScanned: number;
  conflicted: number;
  manualReview: number;
  missingData: number;
  approvedResolved: number;
  reopened: number;
  remaining: number;
  clean: number;
}

export interface ImportAuditBatchPreviewItem {
  itemId: string;
  itemName: string;
  itemCode: string;
  eligible: boolean;
  skipReason: string | null;
  skipKind?: 'MISSING_DATA' | 'UNTRUSTED_SOURCE' | 'MANUAL_CORRECTED' | 'CONFLICT' | 'VALIDATION' | null;
  previewToken: string | null;
  changedRolls: number;
  meters: number;
  kg: number;
  sharedIsolations: number;
  treeChanges: number;
  cartelaChanges: number;
  conflicts: string[];
  blockers: string[];
}

export interface ImportAuditBatchPreviewResult {
  ok: boolean;
  items: ImportAuditBatchPreviewItem[];
  eligibleCount: number;
  excludedCount: number;
  missingDataCount?: number;
  totalRolls: number;
  totalSharedIsolations: number;
}

export interface ImportAuditBatchApplyResult {
  applied: Array<{ itemId: string; operationId: string; rolls: number; isolated: number; duplicate: boolean }>;
  skipped?: Array<{ itemId: string; reason: string; kind: string }>;
  totalItems: number;
  skippedCount?: number;
  totalRolls: number;
}
