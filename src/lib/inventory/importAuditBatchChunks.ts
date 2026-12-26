import type {
  ImportAuditBatchApplyResult,
  ImportAuditBatchPreviewItem,
  ImportAuditBatchPreviewResult,
} from '../api/taxonomyApi';

/** الحد الأقصى المعتمد في مخطط Zod على الخادم لمسارَي batch-preview وbatch-apply */
export const IMPORT_AUDIT_BATCH_LIMIT = 200;

/** حجم الدفعة المعتمد في الواجهة لتقليل زمن الاستجابة وحجم المعاملة مع إبقاء 200 حداً أقصى للخادم */
export const IMPORT_AUDIT_UI_CHUNK_SIZE = 50;

export const IMPORT_AUDIT_RETRY_NOTICE = 'تحقق من القائمة قبل إعادة المحاولة';

export interface ImportAuditBatchProgress {
  completedChunks: number;
  totalChunks: number;
  processedItems: number;
  totalItems: number;
}

export interface ImportAuditChunkedApplyResult extends ImportAuditBatchApplyResult {
  applied: Array<{ itemId: string; operationId: string; rolls: number; isolated: number; duplicate: boolean }>;
  skipped: Array<{ itemId: string; reason: string; kind: string }>;
  skippedCount: number;
  chunkCount: number;
}

export class ImportAuditChunkApplyError extends Error {
  readonly partialResult: ImportAuditChunkedApplyResult;
  readonly failedChunkIndex: number;
  readonly totalChunks: number;
  readonly causeError: unknown;

  constructor(
    message: string,
    opts: {
      partialResult: ImportAuditChunkedApplyResult;
      failedChunkIndex: number;
      totalChunks: number;
      causeError: unknown;
    },
  ) {
    super(message);
    this.name = 'ImportAuditChunkApplyError';
    this.partialResult = opts.partialResult;
    this.failedChunkIndex = opts.failedChunkIndex;
    this.totalChunks = opts.totalChunks;
    this.causeError = opts.causeError;
  }
}

function normalizeChunkSize(size?: number): number {
  if (!Number.isFinite(size)) return IMPORT_AUDIT_UI_CHUNK_SIZE;
  return Math.min(IMPORT_AUDIT_BATCH_LIMIT, Math.max(1, Math.floor(size!)));
}

/** تقسيم أي قائمة إلى دفعات متتالية لا تتجاوز maxChunkSize (افتراضياً 50 وبحد أقصى 200 للخادم) دون فقد أو تكرار */
export function chunkImportAuditItems<T>(
  items: readonly T[],
  maxChunkSize = IMPORT_AUDIT_UI_CHUNK_SIZE,
): T[][] {
  if (items.length === 0) return [];
  const size = normalizeChunkSize(maxChunkSize);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/** بناء requestKey صالح لكل دفعة ضمن حدود Zod في الخادم (8..100 حرف) */
export function buildChunkRequestKey(baseRequestKey: string, chunkIndex: number, totalChunks: number): string {
  const cleanBase = baseRequestKey.trim();
  if (totalChunks <= 1) return cleanBase.slice(0, 100);
  const suffix = `:c${chunkIndex + 1}of${totalChunks}`;
  const maxBaseLen = Math.max(8, 100 - suffix.length);
  return `${cleanBase.slice(0, maxBaseLen)}${suffix}`;
}

/**
 * تنفيذ معاينة التصحيح الجماعي على دفعات متتالية بحجم 50 لكل طلب (بحد أقصى 200 للخادم)،
 * مع تجميع النتائج والاستبعادات بنفس دلالات الخادم وباعتماد الفرع من الجلسة فقط.
 */
export async function previewImportAuditInChunks(
  itemIds: readonly string[],
  previewBatch: (chunkIds: string[]) => Promise<ImportAuditBatchPreviewResult>,
  opts?: {
    chunkSize?: number;
    onProgress?: (progress: ImportAuditBatchProgress) => void;
  },
): Promise<ImportAuditBatchPreviewResult> {
  const uniqueIds = [...new Set(itemIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) {
    return {
      ok: false,
      items: [],
      eligibleCount: 0,
      excludedCount: 0,
      missingDataCount: 0,
      totalRolls: 0,
      totalSharedIsolations: 0,
    };
  }

  const chunks = chunkImportAuditItems(uniqueIds, opts?.chunkSize);
  const allItems: ImportAuditBatchPreviewItem[] = [];
  let missingDataCount = 0;
  let totalRolls = 0;
  let totalSharedIsolations = 0;
  let processedItems = 0;

  opts?.onProgress?.({
    completedChunks: 0,
    totalChunks: chunks.length,
    processedItems: 0,
    totalItems: uniqueIds.length,
  });

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    try {
      const res = await previewBatch(chunk);
      const resItems = res.items ?? [];
      allItems.push(...resItems);
      missingDataCount +=
        typeof res.missingDataCount === 'number'
          ? res.missingDataCount
          : resItems.filter((it) => !it.eligible && it.skipKind === 'MISSING_DATA').length;
      totalRolls += Number(res.totalRolls ?? 0);
      totalSharedIsolations += Number(res.totalSharedIsolations ?? 0);
      processedItems += chunk.length;
      opts?.onProgress?.({
        completedChunks: i + 1,
        totalChunks: chunks.length,
        processedItems,
        totalItems: uniqueIds.length,
      });
    } catch (err) {
      const baseMsg = err instanceof Error ? err.message : 'تعذّر حساب معاينة التصحيح الجماعي';
      throw new Error(`فشلت معاينة الدفعة ${i + 1} من ${chunks.length} (${baseMsg}) — ${IMPORT_AUDIT_RETRY_NOTICE}.`);
    }
  }

  const eligibleCount = allItems.filter((it) => it.eligible).length;
  return {
    ok: eligibleCount > 0,
    items: allItems,
    eligibleCount,
    excludedCount: allItems.length - eligibleCount,
    missingDataCount,
    totalRolls,
    totalSharedIsolations,
  };
}

/**
 * تنفيذ اعتماد التصحيح الجماعي على دفعات متتالية بحجم 50 لكل طلب (بحد أقصى 200 للخادم)،
 * مع requestKey مستقل لكل دفعة وإبلاغ واضح عند فشل أي دفعة (بما فيها الأولى).
 */
export async function applyImportAuditInChunks(
  items: ReadonlyArray<{ itemId: string; previewToken?: string | null }>,
  reason: string,
  applyBatch: (
    chunkItems: Array<{ itemId: string; previewToken?: string | null }>,
    reason: string,
    requestKey: string,
  ) => Promise<ImportAuditBatchApplyResult>,
  opts: {
    baseRequestKey: string;
    chunkSize?: number;
    onProgress?: (progress: ImportAuditBatchProgress) => void;
  },
): Promise<ImportAuditChunkedApplyResult> {
  const dedupedMap = new Map<string, { itemId: string; previewToken?: string | null }>();
  for (const item of items) {
    const id = item.itemId?.trim();
    if (id && !dedupedMap.has(id)) {
      dedupedMap.set(id, { itemId: id, previewToken: item.previewToken ?? null });
    }
  }
  const uniqueItems = [...dedupedMap.values()];
  if (uniqueItems.length === 0) {
    return {
      applied: [],
      skipped: [],
      totalItems: 0,
      skippedCount: 0,
      totalRolls: 0,
      chunkCount: 0,
    };
  }

  const chunks = chunkImportAuditItems(uniqueItems, opts.chunkSize);
  const applied: ImportAuditChunkedApplyResult['applied'] = [];
  const skipped: ImportAuditChunkedApplyResult['skipped'] = [];
  let totalRolls = 0;
  let processedItems = 0;

  opts.onProgress?.({
    completedChunks: 0,
    totalChunks: chunks.length,
    processedItems: 0,
    totalItems: uniqueItems.length,
  });

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const reqKey = buildChunkRequestKey(opts.baseRequestKey, i, chunks.length);
    try {
      const res = await applyBatch(chunk, reason, reqKey);
      if (Array.isArray(res.applied)) applied.push(...res.applied);
      if (Array.isArray(res.skipped)) skipped.push(...res.skipped);
      totalRolls += Number(res.totalRolls ?? 0);
      processedItems += chunk.length;
      opts.onProgress?.({
        completedChunks: i + 1,
        totalChunks: chunks.length,
        processedItems,
        totalItems: uniqueItems.length,
      });
    } catch (err) {
      const partialResult: ImportAuditChunkedApplyResult = {
        applied: [...applied],
        skipped: [...skipped],
        totalItems: applied.length,
        skippedCount: skipped.length,
        totalRolls,
        chunkCount: i,
      };
      const baseMsg = err instanceof Error ? err.message : 'فشل تنفيذ التصحيح الجماعي';
      const detail =
        applied.length > 0
          ? `فشلت الدفعة ${i + 1} من ${chunks.length} (${baseMsg}) — تم تطبيق ${applied.length} خامة (${totalRolls} توب) في الدفعات السابقة. ${IMPORT_AUDIT_RETRY_NOTICE}.`
          : `فشلت الدفعة ${i + 1} من ${chunks.length} (${baseMsg}) — ${IMPORT_AUDIT_RETRY_NOTICE}.`;
      throw new ImportAuditChunkApplyError(detail, {
        partialResult,
        failedChunkIndex: i,
        totalChunks: chunks.length,
        causeError: err,
      });
    }
  }

  return {
    applied,
    skipped,
    totalItems: applied.length,
    skippedCount: skipped.length,
    totalRolls,
    chunkCount: chunks.length,
  };
}
