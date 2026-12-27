/**
 * N-0235: خدمة «تصحيح من تدقيق الاستيراد» الموحّدة — تعيد استخدام محرك N-0231 (cartelaBulkColorService) بالكامل.
 * - فحص مجمّع سريع (بلا N+1) لجميع الخامات بما فيها منتهية الرصيد، دون كارتيلات، وبمرحلتَي الخام والجاهز.
 * - كشف جميع أنواع التعارضات (هوية الخامة، ألوان الاستيراد، تبديل الأكواد/التعارض الداخلي، اختلاف المخزون/الشجرة/الكارتيلة،
 *   الألوان المشتركة/المكررة، التعريفات الفارغة، الناقصة في الشجرة/الكارتيلة، ومصادر الاستيراد المتعارضة).
 * - منع تكرار التعارضات بعد اعتماد التصحيح (بصمة الحالة المعتمدة) وإعادة الفتح فقط عند حدوث اختلاف جديد فعلي.
 * - تصحيح جماعي آمن لعدة خامات مؤكدة بعد المعاينة عبر applyItemBulkColorCorrection (ذري بالكامل + عزل إلزامي).
 */
import type { Pool, PoolClient } from 'pg';
import { normCode, normText } from './fabricImportAuditCore.js';
import { compareColorCodes } from '../utils/colorCodeSort.js';
import { conflictsOf } from './fabricTaxonomyColorTableService.js';
import { normalizeColorCode, validateColorCode } from './cartelaColorService.js';
import {
  applyItemBulkColorCorrection,
  BulkColorError,
  loadItemInternalContext,
  MANUAL_TAXONOMY_OP_TYPES,
  previewItemBulkColorCorrection,
  resolveEffectiveManualCorrection,
  type BulkEditRowInput,
  type BulkItemPatchInput,
  type InternalBulkContext,
  type ManualCorrectionInfo,
} from './cartelaBulkColorService.js';
import {
  computeItemAuditFingerprint,
  getLatestApprovedDecisionsByItem,
  type ApprovedDecisionRecord,
} from './taxonomyApprovedDecisions.js';
import { insertAuditLog } from './auditLogService.js';

type Db = Pool | PoolClient;

export type BatchExcludeKind = 'MISSING_DATA' | 'UNTRUSTED_SOURCE' | 'MANUAL_CORRECTED' | 'CONFLICT' | 'VALIDATION';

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

export const AUDIT_REASON_LABELS: Record<ImportAuditReasonCode, string> = {
  ITEM_NAME_DIFF: 'اختلاف اسم الخامة',
  ITEM_CODE_DIFF: 'اختلاف كود الخامة',
  COLOR_NAME_DIFF: 'اختلاف اسم',
  COLOR_CODE_DIFF: 'اختلاف كود',
  COLOR_BOTH_DIFF: 'اختلاف اسم وكود',
  ISOLATE_ONLY: 'عزل لون مشترك فقط بلا تغيير ظاهر',
  MISSING_IN_TREE: 'ناقص بالشجرة',
  MISSING_IN_CARTELA: 'ناقص بالكارتيلة',
  EMPTY_DEF: 'تعريف فارغ',
};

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
  manualCorrectionInfo?: ManualCorrectionInfo | null;
  auditStatus: ImportAuditStatus;
  auditStatusLabel: string;
  canBatchCorrect: boolean;
  batchPlanSummary: string | null;
  batchExcludeReason: string | null;
  batchExcludeKind: BatchExcludeKind | null;
  approvedDecision: ApprovedDecisionRecord | null;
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

export const CONFLICT_LABELS: Record<ImportAuditConflictType, string> = {
  ITEM_IDENTITY_MISMATCH: 'اختلاف اسم/كود الخامة',
  COLOR_NAME_OR_CODE_MISMATCH: 'اختلاف لون/كود عن الاستيراد',
  CODE_SWAP_OR_INTERNAL_CONFLICT: 'تبديل أكواد / تعارض داخلي',
  STOCK_TREE_CARTELA_DIFF: 'اختلاف مخزون / شجرة / كارتيلة',
  SHARED_OR_DUPLICATE_COLOR: 'لون مشترك / مكرر',
  EMPTY_DEF: 'تعريف فارغ (0 توب)',
  MISSING_IN_TREE_OR_CARTELA: 'ناقص بالشجرة أو الكارتيلة',
  CONFLICTING_IMPORT_SOURCES: 'مصادر استيراد متعارضة (يدوي)',
  MISSING_COLOR_DATA: 'بيانات ألوان ناقصة (اسم/كود)',
};

const STATUS_LABELS: Record<ImportAuditStatus, string> = {
  OPEN: 'متعارضة — بحاجة مراجعة',
  MANUAL_REVIEW: 'مراجعة يدوية (مصادر متعارضة)',
  APPROVED_RESOLVED: 'تم التصحيح والاعتماد',
  REOPENED: 'تعارض جديد بعد الاعتماد',
  CLEAN: 'سليمة ومتطابقة',
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const keyOf = (name: string, code: string) => `${normText(name)}|${normCode(code)}`;

export interface ScanFilters {
  q?: string;
  stage?: 'ALL' | 'RAW' | 'FINISHED';
  conflictType?: ImportAuditConflictType | '';
  reason?: ImportAuditReasonCode | '';
  status?: 'ALL' | ImportAuditStatus | 'MISSING_DATA';
  sort?: 'conflicts' | 'rolls' | 'meters' | 'name';
}

export interface BatchPlanEvalRow {
  rowKey: string;
  sourceKind: 'STOCK' | 'EMPTY_VARIANT' | 'TREE_ONLY' | 'CARTELA_ONLY';
  colorId: string | null;
  variantActive: boolean | null;
  isEmpty: boolean;
  isShared: boolean;
  rollCount: number;
  hasTree: boolean;
  treeName?: string;
  treeCode?: string;
  cartelaId?: string | null;
  defaultTargetName: string;
  defaultTargetCode: string;
  canAddToCartela: boolean;
  originalImport: {
    hasSource: boolean;
    hasConflictingSources?: boolean;
    entries: Array<{ name: string; code: string }>;
  };
}

export interface BatchPlanEvalInput {
  itemOriginals: { hasSource: boolean; hasConflictingSources: boolean };
  rows: BatchPlanEvalRow[];
  rolls: Array<{ id: string; colorId: string | null; name: string; code: string }>;
  cartelaColors: Array<{ id: string; cartelaId: string; serialNo: string; name: string; code: string }>;
  linkedCartelas: Array<{ id: string; serialNo: string }>;
  treeMatched: boolean;
  inactiveUnsharedColorKeys?: Set<string> | null;
  hasMissingColorData?: boolean;
  missingColorReasons?: string[];
  hasItemIdentityMismatch?: boolean;
  hasInternalConflict?: boolean;
}

export interface BatchPlanEvalResult {
  eligible: boolean;
  rows: BulkEditRowInput[];
  itemPatch: BulkItemPatchInput | null;
  planSummary: string | null;
  skipReason: string | null;
  skipKind: BatchExcludeKind | null;
  missingData: boolean;
  untrustedSource: boolean;
}

/**
 * منطق التحقق المشترك الموحّد بين scanImportAuditItems (أهلية الجدول)
 * وpreviewBatchImportAuditCorrection / applyBatchImportAuditCorrection (المعاينة والتنفيذ الفعلي).
 * - دالة نقية بالكامل (بلا استعلامات DB) للحفاظ على سرعة الفحص المجمّع.
 * - تتحقق من: تضارب/غياب المصدر، البيانات الناقصة (بالمخزون أو الاستيراد أو المشترك)،
 *   اختلاف هوية الخامة، التعارضات الداخلية، صلاحية الأكواد، التعارضات النهائية (conflictsOf)،
 *   تصادم الأكواد داخل الكارتيلات المرتبطة، وجود لون معطّل غير مشترك مطابق، ووجود تغيير فعلي.
 */
export function evaluateConfirmedBatchPlan(input: BatchPlanEvalInput): BatchPlanEvalResult {
  const reject = (
    skipKind: BatchExcludeKind,
    skipReason: string,
    extra?: { missingData?: boolean; untrustedSource?: boolean },
  ): BatchPlanEvalResult => ({
    eligible: false,
    rows: [],
    itemPatch: null,
    planSummary: null,
    skipReason,
    skipKind,
    missingData: Boolean(extra?.missingData ?? skipKind === 'MISSING_DATA'),
    untrustedSource: Boolean(extra?.untrustedSource ?? skipKind === 'UNTRUSTED_SOURCE'),
  });

  if (input.itemOriginals.hasConflictingSources) {
    return reject('UNTRUSTED_SOURCE', 'مصادر استيراد متعارضة — تتطلب مراجعة يدوية', { untrustedSource: true });
  }

  if (input.hasMissingColorData) {
    const detail = input.missingColorReasons?.length ? ` (${input.missingColorReasons.join(' · ')})` : '';
    return reject('MISSING_DATA', `بيانات ألوان ناقصة${detail} — عالجها يدوياً من «مراجعة وتصحيح»`, { missingData: true });
  }

  for (const r of input.rows) {
    if (!r.isEmpty && (!r.defaultTargetName.trim() || !r.defaultTargetCode.trim())) {
      return reject(
        'MISSING_DATA',
        `بيانات لون ناقصة («${r.defaultTargetName.trim() || '—'}» / «${r.defaultTargetCode.trim() || '—'}») — عالجها يدوياً من «مراجعة وتصحيح»`,
        { missingData: true },
      );
    }
  }

  const hasAnyTrustedSource = Boolean(
    input.itemOriginals.hasSource || input.rows.some((r) => r.originalImport.hasSource),
  );
  if (!hasAnyTrustedSource) {
    return reject(
      'UNTRUSTED_SOURCE',
      'لا يوجد مصدر استيراد موثوق — يمنع التصحيح الجماعي التلقائي، عالجها يدوياً من «مراجعة وتصحيح»',
      { untrustedSource: true },
    );
  }

  if (input.hasItemIdentityMismatch) {
    return reject('CONFLICT', 'اختلاف اسم/كود الخامة عن الاستيراد — راجع الترويسة يدوياً');
  }

  const editRows: BulkEditRowInput[] = [];
  const rowTarget = new Map<string, { name: string; code: string; addToCartela: boolean; isolateShared: boolean; changed: boolean }>();
  const transitionsByOldKey = new Map<string, { oldName: string; oldCode: string; newName: string; newCode: string }>();
  const rollAssign = new Map<string, { name: string; code: string; isShared: boolean }>();
  const touchedTargets = new Map<string, { name: string; code: string }>();
  const changedRollOldKeys = new Set<string>();
  const changedRollNewKeys = new Set<string>();
  let allChangesFromOriginal = true;
  let changedColorCount = 0;
  let isolateCount = 0;

  for (const r of input.rows) {
    if (r.originalImport.hasConflictingSources) {
      return reject('UNTRUSTED_SOURCE', `تعارض في مصادر استيراد اللون «${r.defaultTargetName || '—'}»`, { untrustedSource: true });
    }
    let edit: BulkEditRowInput | null = null;
    if (r.originalImport.hasSource && r.originalImport.entries.length === 1) {
      const oe = r.originalImport.entries[0];
      const oeName = oe.name.trim();
      const oeCode = oe.code.trim();
      const curName = r.defaultTargetName.trim();
      const curCode = r.defaultTargetCode.trim();
      if (!oeName || !oeCode) {
        return reject(
          'MISSING_DATA',
          `بيانات لون ناقصة في مصدر الاستيراد («${oeName || curName || '—'}» / «${oeCode || curCode || '—'}») — عالجها يدوياً من «مراجعة وتصحيح»`,
          { missingData: true },
        );
      }
      const normTargetCode = normalizeColorCode(oeCode);
      const differs = normText(oeName) !== normText(curName) || normCode(normTargetCode) !== normCode(curCode);
      if (differs || r.isShared) {
        edit = {
          rowKey: r.rowKey,
          targetName: oeName,
          targetCode: normTargetCode,
          isolateShared: r.isShared || undefined,
          addToCartela: r.canAddToCartela || undefined,
        };
      }
    } else if (r.isShared && !r.isEmpty) {
      const curName = r.defaultTargetName.trim();
      const curCode = r.defaultTargetCode.trim();
      if (!curName || !curCode) {
        return reject(
          'MISSING_DATA',
          `بيانات لون ناقصة للون المشترك («${curName || '—'}» / «${curCode || '—'}») — عالجها يدوياً من «مراجعة وتصحيح»`,
          { missingData: true },
        );
      }
      edit = {
        rowKey: r.rowKey,
        targetName: curName,
        targetCode: normalizeColorCode(curCode),
        isolateShared: true,
      };
    }

    if (edit) {
      const targetName = edit.targetName.trim();
      const targetCode = normalizeColorCode(edit.targetCode);
      if (!targetName || !targetCode) {
        return reject('MISSING_DATA', 'اسم اللون والكود مطلوبان لكل صف — عالجها يدوياً من «مراجعة وتصحيح»', { missingData: true });
      }
      const changed = normText(targetName) !== normText(r.defaultTargetName) || normCode(targetCode) !== normCode(r.defaultTargetCode);
      const codeErr = validateColorCode(targetCode);
      if (codeErr && (changed || edit.addToCartela)) {
        return reject('CONFLICT', `كود غير صالح «${edit.targetCode}»: ${codeErr}`);
      }
      const forceIso = r.isShared;
      if (changed) changedColorCount += 1;
      if (forceIso) isolateCount += 1;
      editRows.push(edit);
      rowTarget.set(r.rowKey, { name: targetName, code: targetCode, addToCartela: Boolean(edit.addToCartela), isolateShared: forceIso, changed });
      if (r.colorId && (changed || forceIso)) {
        for (const roll of input.rolls) {
          if (roll.colorId && String(roll.colorId) === r.colorId) {
            rollAssign.set(roll.id, { name: targetName, code: targetCode, isShared: r.isShared });
          }
        }
      }
      if (changed || edit.addToCartela || forceIso) {
        touchedTargets.set(keyOf(targetName, targetCode), { name: targetName, code: targetCode });
      }
      if (changed) {
        if (!(r.originalImport.hasSource && r.originalImport.entries.length === 1)) {
          allChangesFromOriginal = false;
        }
        transitionsByOldKey.set(keyOf(r.defaultTargetName, r.defaultTargetCode), {
          oldName: r.defaultTargetName,
          oldCode: r.defaultTargetCode,
          newName: targetName,
          newCode: targetCode,
        });
        if (r.rollCount > 0) {
          changedRollOldKeys.add(keyOf(r.defaultTargetName, r.defaultTargetCode));
          changedRollNewKeys.add(keyOf(targetName, targetCode));
        }
      }
    } else {
      rowTarget.set(r.rowKey, {
        name: r.defaultTargetName,
        code: r.defaultTargetCode,
        addToCartela: false,
        isolateShared: false,
        changed: false,
      });
    }
  }

  if (input.hasInternalConflict) {
    let hasRollSwap = false;
    for (const nk of changedRollNewKeys) {
      if (changedRollOldKeys.has(nk)) { hasRollSwap = true; break; }
    }
    if (!allChangesFromOriginal || hasRollSwap || changedColorCount === 0) {
      return reject('CONFLICT', 'تبديل/تعارض أكواد داخلي — راجع يدوياً');
    }
  }

  if (!editRows.length) {
    return reject('CONFLICT', 'لا توجد خطة مؤكدة آلياً — راجع الخامة يدوياً');
  }

  // التحقق من التعارضات على الحالة النهائية (مطابق تماماً لـ buildBulkPlan -> conflictsOf)
  const finalKeys: Array<{ name: string; code: string; label: string }> = [];
  const touchedFinalKeys = new Set<string>();
  let changedRollsCount = 0;

  for (const roll of input.rolls) {
    const a = rollAssign.get(roll.id);
    const curName = String(roll.name ?? '').trim();
    const curCode = normalizeColorCode(String(roll.code ?? '').trim());
    const name = a ? a.name : curName;
    const finalCode = a ? a.code : curCode;
    if (name && finalCode) finalKeys.push({ name, code: finalCode, label: `${name} / ${finalCode}` });
    if (a) {
      touchedFinalKeys.add(keyOf(name, finalCode));
      const isDiff = normText(a.name) !== normText(roll.name) || normCode(a.code) !== normCode(roll.code) || a.isShared;
      if (isDiff) changedRollsCount += 1;
    }
  }

  for (const row of input.rows) {
    if (row.sourceKind === 'EMPTY_VARIANT' && row.variantActive === false) continue;
    const rt = rowTarget.get(row.rowKey);
    if (!rt) continue;
    if (!row.rollCount) {
      const fName = rt.name.trim();
      const fCode = normalizeColorCode(rt.code);
      if (fName && fCode) {
        finalKeys.push({ name: fName, code: fCode, label: `${fName} / ${fCode}` });
        if (rt.changed || rt.addToCartela) touchedFinalKeys.add(keyOf(fName, fCode));
      }
    }
  }

  const cRes = conflictsOf(finalKeys, touchedFinalKeys);
  if (cRes.blocking.length > 0) {
    return reject('CONFLICT', cRes.blocking.join(' · '));
  }

  // فحص عدم وجود تعريف لون معطّل غير مشترك مطابق لأي هدف (مطابق لـ resolveIsolatedColorForItem throwOnInactive)
  if (input.inactiveUnsharedColorKeys?.size) {
    for (const t of touchedTargets.values()) {
      const tk = keyOf(t.name, t.code);
      if (input.inactiveUnsharedColorKeys.has(tk)) {
        const label = [t.name, t.code].filter(Boolean).join(' / ');
        return reject('CONFLICT', `يوجد تعريف لون معطّل مطابق («${label}») — أعد تفعيله بقرار صريح قبل استخدامه`);
      }
    }
  }

  // فحص تصادم الأكواد داخل كل كارتيلة مرتبطة (مطابق تماماً لـ buildBulkPlan -> finalCodesByCartela)
  const finalCodesByCartela = new Map<string, Map<string, string>>();
  const cartelaConflicts: string[] = [];
  let cartelaUpdatesCount = 0;

  for (const cc of input.cartelaColors) {
    const oldKey = keyOf(cc.name, cc.code);
    const matchedRow = input.rows.find((r) => r.cartelaId && r.cartelaId === cc.id);
    const tr = matchedRow && rowTarget.get(matchedRow.rowKey)?.changed
      ? {
          newName: rowTarget.get(matchedRow.rowKey)!.name,
          newCode: normalizeColorCode(rowTarget.get(matchedRow.rowKey)!.code),
        }
      : transitionsByOldKey.get(oldKey)
        ? {
            newName: transitionsByOldKey.get(oldKey)!.newName,
            newCode: normalizeColorCode(transitionsByOldKey.get(oldKey)!.newCode),
          }
        : null;
    const finalName = tr ? tr.newName : cc.name;
    const finalCode = tr ? tr.newCode : normalizeColorCode(cc.code);
    const cmap = finalCodesByCartela.get(cc.cartelaId) ?? new Map<string, string>();
    const prevName = cmap.get(finalCode);
    if (prevName !== undefined && normText(prevName) !== normText(finalName)) {
      cartelaConflicts.push(`تعارض داخل الكارتيلة ${cc.serialNo}: الكود ${finalCode} مكرر للونين «${prevName}» و«${finalName}»`);
    }
    cmap.set(finalCode, finalName);
    finalCodesByCartela.set(cc.cartelaId, cmap);

    const rowForceIso = matchedRow ? Boolean(rowTarget.get(matchedRow.rowKey)?.isolateShared && matchedRow.isShared) : false;
    if (tr || rowForceIso) cartelaUpdatesCount += 1;
  }

  if (cartelaConflicts.length > 0) {
    return reject('CONFLICT', [...new Set(cartelaConflicts)].join(' · '));
  }

  // فحص إضافة الألوان الناقصة للكارتيلات المرتبطة (مطابق لـ buildBulkPlan)
  let cartelaAdditionsCount = 0;
  for (const row of input.rows) {
    const rt = rowTarget.get(row.rowKey);
    if (!rt?.addToCartela) continue;
    const targetName = rt.name.trim();
    const targetCode = normalizeColorCode(rt.code);
    for (const cInfo of input.linkedCartelas) {
      if (!cInfo.serialNo.trim()) {
        return reject('CONFLICT', 'تعذّر إضافة لون لكارتيلة بلا رقم تسلسلي');
      }
      const cmap = finalCodesByCartela.get(cInfo.id) ?? new Map<string, string>();
      if (cmap.has(targetCode)) continue;
      const codeErr = validateColorCode(targetCode);
      if (codeErr) {
        return reject('CONFLICT', `لا يمكن إضافة «${targetName} ${targetCode}» للكارتيلة ${cInfo.serialNo}: ${codeErr}`);
      }
      cmap.set(targetCode, targetName);
      finalCodesByCartela.set(cInfo.id, cmap);
      cartelaAdditionsCount += 1;
    }
  }

  // حساب وجود تغيير فعلي في الشجرة أو المخزون أو الكارتيلات (مطابق لـ hasAnyChange في buildBulkPlan)
  let treeChangesCount = 0;
  if (input.treeMatched) {
    const finalTreeKeys = new Set<string>();
    const movedRows = new Set<string>();
    for (const row of input.rows) {
      if (!row.hasTree) continue;
      const rt = rowTarget.get(row.rowKey);
      if (rt?.changed) {
        treeChangesCount += 1;
        movedRows.add(row.rowKey);
        finalTreeKeys.add(keyOf(rt.name, rt.code));
      } else if (row.treeName && row.treeCode) {
        finalTreeKeys.add(keyOf(row.treeName, row.treeCode));
      }
    }
    const queuedCreates = new Set<string>();
    for (const row of input.rows) {
      if (movedRows.has(row.rowKey)) continue;
      const rt = rowTarget.get(row.rowKey);
      if (!rt) continue;
      if (!row.hasTree && (rt.changed || rt.addToCartela) && row.sourceKind !== 'CARTELA_ONLY') {
        const fk = keyOf(rt.name, rt.code);
        if (!finalTreeKeys.has(fk) && !queuedCreates.has(fk)) {
          queuedCreates.add(fk);
          treeChangesCount += 1;
        }
      }
    }
  } else {
    const queuedCreates = new Set<string>();
    for (const row of input.rows) {
      const rt = rowTarget.get(row.rowKey);
      if (!rt) continue;
      if ((rt.changed || rt.addToCartela || row.rollCount > 0) && row.sourceKind !== 'CARTELA_ONLY') {
        const name = rt.name.trim();
        const code = normalizeColorCode(rt.code);
        if (!name || !code) continue;
        const fk = keyOf(name, code);
        if (!queuedCreates.has(fk)) {
          queuedCreates.add(fk);
          treeChangesCount += 1;
        }
      }
    }
  }

  const hasAnyChange = changedRollsCount > 0 || treeChangesCount > 0 || cartelaUpdatesCount > 0 || cartelaAdditionsCount > 0;
  if (!hasAnyChange) {
    return reject('CONFLICT', 'لا يوجد تغيير فعلي للتنفيذ');
  }

  const planSummary = changedColorCount > 0
    ? 'تطبيق ألوان الاستيراد الموثّقة كاملة الاسم والكود مع عزل تلقائي للألوان المشتركة'
    : `عزل ${isolateCount} لون مشترك تلقائياً دون تغيير الأسماء أو الأكواد`;

  return {
    eligible: true,
    rows: editRows,
    itemPatch: null,
    planSummary,
    skipReason: null,
    skipKind: null,
    missingData: false,
    untrustedSource: false,
  };
}

export async function scanImportAuditItems(
  db: Db,
  companyId: string,
  filters: ScanFilters = {},
): Promise<{ items: ImportAuditItemSummary[]; totals: ImportAuditScanTotals; conflictTypeCounts: Record<string, number>; reasonCounts: Record<string, number> }> {
  const manualTypes = [...MANUAL_TAXONOMY_OP_TYPES];
  const [itemsRes, rollsRawRes, importRowsRes, invoiceLinesRes, varsRes, catsRes, cartRes, ccRes, inactiveColorsRes, approvedByItem, manualRollOpsRes, manualColorOpsRes] = await Promise.all([
    db.query(
      `SELECT id, name, internal_code, supplier_code, fabric_stage
         FROM fabric_items
        WHERE company_id = $1 AND is_active = true
        ORDER BY name, supplier_code, internal_code`,
      [companyId],
    ),
    db.query(
      `SELECT r.id, r.item_id, r.color_id, r.variant_id, r.status, r.length_m, r.entry_basis,
              r.import_batch_id, r.barcode,
              w.fabric_stage AS wh_stage,
              COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, '') AS cname,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              fc.company_id AS color_company_id
         FROM fabric_rolls r
         LEFT JOIN fabric_colors fc ON fc.id = r.color_id
         LEFT JOIN warehouses w ON w.id = r.warehouse_id
        WHERE r.company_id = $1 AND r.status <> 'INACTIVE'`,
      [companyId],
    ),
    db.query(
      `SELECT x.batch_id, x.row_no, x.created_roll_id,
              COALESCE(
                NULLIF(btrim(x.raw_data->>'barcode'), ''),
                NULLIF(btrim(x.normalized_data->>'barcode'), ''),
                ''
              ) AS barcode_raw,
              COALESCE(
                NULLIF(btrim(x.raw_data->>'colorName'), ''),
                NULLIF(btrim(x.raw_data->>'colorNameTr'), ''),
                NULLIF(btrim(x.normalized_data->>'colorName'), ''),
                NULLIF(btrim(x.normalized_data->>'colorNameTr'), ''),
                ''
              ) AS orig_name,
              COALESCE(
                NULLIF(btrim(x.raw_data->>'colorCode'), ''),
                NULLIF(btrim(x.normalized_data->>'colorCode'), ''),
                NULLIF(btrim(x.normalized_data->>'supplierColorCode'), ''),
                ''
              ) AS orig_code,
              COALESCE(
                NULLIF(btrim(x.raw_data->>'itemName'), ''),
                NULLIF(btrim(x.raw_data->>'materialName'), ''),
                NULLIF(btrim(x.normalized_data->>'itemName'), ''),
                NULLIF(btrim(x.normalized_data->>'materialName'), ''),
                ''
              ) AS orig_item_name,
              COALESCE(
                NULLIF(btrim(x.raw_data->>'itemCode'), ''),
                NULLIF(btrim(x.raw_data->>'materialCode'), ''),
                NULLIF(btrim(x.raw_data->>'supplierMaterialCode'), ''),
                NULLIF(btrim(x.normalized_data->>'supplierMaterialCode'), ''),
                NULLIF(btrim(x.normalized_data->>'itemCode'), ''),
                ''
              ) AS orig_item_code
         FROM purchase_import_rows x
        WHERE x.company_id = $1
          AND (x.created_roll_id IS NOT NULL OR x.batch_id IS NOT NULL)
        ORDER BY x.row_no`,
      [companyId],
    ),
    db.query(
      `SELECT l.fabric_roll_id, l.created_at,
              COALESCE(NULLIF(btrim(l.metadata->>'colorName'), ''), NULLIF(btrim(l.metadata->>'colorNameTr'), ''), '') AS orig_name,
              COALESCE(NULLIF(btrim(l.metadata->>'colorCode'), ''), NULLIF(btrim(l.metadata->>'supplierColorCode'), ''), '') AS orig_code,
              COALESCE(NULLIF(btrim(l.metadata->>'itemName'), ''), NULLIF(btrim(l.metadata->>'materialName'), ''), '') AS orig_item_name,
              COALESCE(NULLIF(btrim(l.metadata->>'supplierMaterialCode'), ''), NULLIF(btrim(l.metadata->>'itemCode'), ''), '') AS orig_item_code
         FROM purchase_invoice_lines l
        WHERE l.company_id = $1
          AND l.fabric_roll_id IS NOT NULL
          AND NOT (COALESCE(l.metadata, '{}'::jsonb) ? 'taxonomySnapshotAt')
          AND (
            NULLIF(btrim(COALESCE(l.metadata->>'colorName','')), '') IS NOT NULL
            OR NULLIF(btrim(COALESCE(l.metadata->>'colorNameTr','')), '') IS NOT NULL
            OR NULLIF(btrim(COALESCE(l.metadata->>'colorCode','')), '') IS NOT NULL
            OR NULLIF(btrim(COALESCE(l.metadata->>'supplierColorCode','')), '') IS NOT NULL
          )
        ORDER BY l.created_at`,
      [companyId],
    ),
    db.query(
      `SELECT v.id, v.item_id, v.color_id, v.is_active,
              COALESCE(NULLIF(fc.name_ar,''), fc.name_tr, '') AS cname,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              fc.company_id AS color_company_id
         FROM fabric_item_variants v
         JOIN fabric_colors fc ON fc.id = v.color_id
        WHERE v.company_id = $1`,
      [companyId],
    ),
    db.query(
      `SELECT id, parent_id, name, code, is_active, fabric_stage
         FROM fabric_categories
        WHERE company_id = $1 AND is_active = true`,
      [companyId],
    ),
    db.query(
      `SELECT cl.id, cl.fabric_item_id, cl.serial_no, cl.title, r.approved
         FROM cartela_labels cl
         LEFT JOIN cartela_stock_reviews r ON r.company_id = cl.company_id AND r.cartela_id = cl.id
        WHERE cl.company_id = $1 AND cl.fabric_item_id IS NOT NULL AND cl.lifecycle = 'active'
        ORDER BY cl.serial_no`,
      [companyId],
    ),
    db.query(
      `SELECT c.id, c.cartela_label_id, cl.fabric_item_id, cl.serial_no,
              COALESCE(c.name_ar,'') AS name_ar, COALESCE(c.color_code,'') AS color_code,
              c.fabric_color_id
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
        WHERE c.company_id = $1 AND cl.fabric_item_id IS NOT NULL AND cl.lifecycle = 'active'`,
      [companyId],
    ),
    db.query(
      `SELECT fc.id, fc.name_ar, fc.name_tr,
              COALESCE(NULLIF(fc.color_code,''), fc.supplier_color_code, '') AS ccode,
              ARRAY(
                SELECT DISTINCT x.item_id::text FROM (
                  SELECT item_id FROM fabric_rolls WHERE company_id = $1 AND color_id = fc.id
                  UNION
                  SELECT item_id FROM fabric_item_variants WHERE company_id = $1 AND color_id = fc.id AND is_active = true
                  UNION
                  SELECT cl.fabric_item_id AS item_id
                    FROM cartela_label_colors c
                    JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
                   WHERE c.company_id = $1 AND c.fabric_color_id = fc.id AND cl.fabric_item_id IS NOT NULL
                ) x
              ) AS owner_items,
              (
                EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.color_id = fc.id AND r.company_id <> $1)
                OR EXISTS (SELECT 1 FROM fabric_item_variants v WHERE v.color_id = fc.id AND v.company_id <> $1)
                OR EXISTS (
                  SELECT 1 FROM cartela_label_colors c LEFT JOIN cartela_labels cl ON cl.id = c.cartela_label_id
                   WHERE c.fabric_color_id = fc.id AND (c.company_id <> $1 OR cl.fabric_item_id IS NULL)
                )
                OR EXISTS (SELECT 1 FROM yarn_lots y WHERE y.color_id = fc.id)
              ) AS used_externally
         FROM fabric_colors fc
        WHERE fc.company_id = $1 AND fc.is_active = false`,
      [companyId],
    ),
    getLatestApprovedDecisionsByItem(db, companyId),
    db.query<{ roll_id: string; op_id: string; op_type: string; created_at: string; reason: string; user_name: string }>(
      `SELECT DISTINCT ON (tor.roll_id, o.op_type)
              tor.roll_id::text AS roll_id,
              o.id::text AS op_id,
              o.op_type,
              o.created_at::text AS created_at,
              COALESCE(o.reason, '') AS reason,
              COALESCE(NULLIF(btrim(u.full_name), ''), u.username, '') AS user_name
         FROM taxonomy_operation_rolls tor
         JOIN taxonomy_operations o ON o.id = tor.operation_id
         JOIN fabric_rolls r ON r.id = tor.roll_id AND r.company_id = o.company_id
         LEFT JOIN users u ON u.id = o.user_id
        WHERE o.company_id = $1
          AND o.status = 'APPLIED'
          AND o.op_type = ANY($2::text[])
          AND o.created_at >= r.created_at
        ORDER BY tor.roll_id, o.op_type, o.created_at DESC`,
      [companyId, manualTypes],
    ),
    db.query<{ color_id: string; op_id: string; op_type: string; created_at: string; reason: string; user_name: string }>(
      `SELECT DISTINCT ON (ch.entity_id, o.op_type)
              ch.entity_id::text AS color_id,
              o.id::text AS op_id,
              o.op_type,
              o.created_at::text AS created_at,
              COALESCE(o.reason, '') AS reason,
              COALESCE(NULLIF(btrim(u.full_name), ''), u.username, '') AS user_name
         FROM taxonomy_operation_changes ch
         JOIN taxonomy_operations o ON o.id = ch.operation_id
         LEFT JOIN users u ON u.id = o.user_id
        WHERE o.company_id = $1
          AND o.status = 'APPLIED'
          AND o.op_type = ANY($2::text[])
          AND ch.entity_type = 'color'
        ORDER BY ch.entity_id, o.op_type, o.created_at DESC`,
      [companyId, manualTypes],
    ),
  ]);

  const manualOpsByRoll = new Map<string, ManualCorrectionInfo[]>();
  for (const mr of manualRollOpsRes.rows) {
    const list = manualOpsByRoll.get(mr.roll_id) ?? [];
    list.push({ opId: mr.op_id, opType: mr.op_type, at: mr.created_at, userName: mr.user_name, reason: mr.reason });
    manualOpsByRoll.set(mr.roll_id, list);
  }
  const manualOpsByColor = new Map<string, ManualCorrectionInfo[]>();
  for (const mc of manualColorOpsRes.rows) {
    const list = manualOpsByColor.get(mc.color_id) ?? [];
    list.push({ opId: mc.op_id, opType: mc.op_type, at: mc.created_at, userName: mc.user_name, reason: mc.reason });
    manualOpsByColor.set(mc.color_id, list);
  }

  // فهرسة مصادر الاستيراد الأصلية في الذاكرة (بدلاً من LEFT JOIN LATERAL لكل توب — تسريع ~20x على فرع مصر)
  type OrigSrcRow = {
    row_no: number;
    orig_name: string;
    orig_code: string;
    orig_item_name: string;
    orig_item_code: string;
    sig: string;
  };
  const srcByRollId = new Map<string, OrigSrcRow[]>();
  const srcByBatchBarcode = new Map<string, OrigSrcRow[]>();
  for (const x of importRowsRes.rows) {
    const entry: OrigSrcRow = {
      row_no: Number(x.row_no) || 0,
      orig_name: String(x.orig_name ?? '').trim(),
      orig_code: String(x.orig_code ?? '').trim(),
      orig_item_name: String(x.orig_item_name ?? '').trim(),
      orig_item_code: String(x.orig_item_code ?? '').trim(),
      sig: `${normText(x.orig_item_name)}|${normCode(x.orig_item_code)}|${normText(x.orig_name)}|${normCode(x.orig_code)}`,
    };
    if (x.created_roll_id) {
      const k = String(x.created_roll_id);
      (srcByRollId.get(k) ?? srcByRollId.set(k, []).get(k)!).push(entry);
    } else if (x.batch_id && x.barcode_raw) {
      const k = `${x.batch_id}|${String(x.barcode_raw).trim().toLowerCase()}`;
      (srcByBatchBarcode.get(k) ?? srcByBatchBarcode.set(k, []).get(k)!).push(entry);
    }
  }
  const pilByRollId = new Map<string, { orig_name: string; orig_code: string; orig_item_name: string; orig_item_code: string }>();
  for (const l of invoiceLinesRes.rows) {
    const rid = String(l.fabric_roll_id);
    if (!pilByRollId.has(rid)) {
      pilByRollId.set(rid, {
        orig_name: String(l.orig_name ?? '').trim(),
        orig_code: String(l.orig_code ?? '').trim(),
        orig_item_name: String(l.orig_item_name ?? '').trim(),
        orig_item_code: String(l.orig_item_code ?? '').trim(),
      });
    }
  }

  const rollsRows = rollsRawRes.rows.map((r) => {
    const rid = String(r.id);
    const direct = srcByRollId.get(rid);
    const normBc = r.barcode ? String(r.barcode).trim().toLowerCase() : '';
    const fallback = !direct?.length && r.import_batch_id && normBc
      ? srcByBatchBarcode.get(`${r.import_batch_id}|${normBc}`)
      : undefined;
    const matched = direct?.length ? direct : fallback;
    if (matched?.length) {
      const first = matched[0];
      const sigs = new Set(matched.map((m) => m.sig));
      return {
        ...r,
        orig_name: first.orig_name || null,
        orig_code: first.orig_code || null,
        orig_item_name: first.orig_item_name || null,
        orig_item_code: first.orig_item_code || null,
        has_conflicting_sources: sigs.size > 1,
      };
    }
    const pil = pilByRollId.get(rid);
    return {
      ...r,
      orig_name: pil?.orig_name || null,
      orig_code: pil?.orig_code || null,
      orig_item_name: pil?.orig_item_name || null,
      orig_item_code: pil?.orig_item_code || null,
      has_conflicting_sources: false,
    };
  });
  const rollsRes = { rows: rollsRows };

  // خريطة المشاركة العالمية دفعة واحدة (بلا N+1) — تشمل أي استخدام في خامات أخرى/شركات أخرى/كارتيلات غير مرتبطة/ألوان عامة
  const colorOwners = new Map<string, Set<string>>();
  const markOwner = (colorId: string | null, ownerKey: string) => {
    if (!colorId) return;
    const s = colorOwners.get(colorId) ?? new Set<string>();
    s.add(ownerKey);
    colorOwners.set(colorId, s);
  };
  const globalOrOtherCompanyColors = new Set<string>();

  for (const r of rollsRes.rows) {
    if (r.color_id) {
      markOwner(String(r.color_id), `i:${r.item_id}`);
      if (r.color_company_id === null || r.color_company_id !== companyId) globalOrOtherCompanyColors.add(String(r.color_id));
    }
  }
  for (const v of varsRes.rows) {
    if (!v.is_active) continue;
    markOwner(String(v.color_id), `i:${v.item_id}`);
    if (v.color_company_id === null || v.color_company_id !== companyId) globalOrOtherCompanyColors.add(String(v.color_id));
  }
  for (const cc of ccRes.rows) {
    if (cc.fabric_color_id) markOwner(String(cc.fabric_color_id), `i:${cc.fabric_item_id}`);
  }

  // استعلام سريع واحد للألوان المستخدمة خارج هذه الشركة أو في كارتيلات غير مرتبطة أو في خيوط
  const allColorIds = [...colorOwners.keys()];
  if (allColorIds.length > 0) {
    const extShare = await db.query(
      `SELECT DISTINCT color_id::text AS cid FROM (
         SELECT color_id FROM fabric_rolls WHERE color_id = ANY($1::uuid[]) AND company_id <> $2
         UNION ALL
         SELECT color_id FROM fabric_item_variants WHERE color_id = ANY($1::uuid[]) AND company_id <> $2
         UNION ALL
         SELECT c.fabric_color_id AS color_id
           FROM cartela_label_colors c LEFT JOIN cartela_labels cl ON cl.id = c.cartela_label_id
          WHERE c.fabric_color_id = ANY($1::uuid[]) AND (c.company_id <> $2 OR cl.fabric_item_id IS NULL)
         UNION ALL
         SELECT color_id FROM yarn_lots WHERE color_id = ANY($1::uuid[])
       ) t WHERE color_id IS NOT NULL`,
      [allColorIds, companyId],
    );
    for (const x of extShare.rows) globalOrOtherCompanyColors.add(String(x.cid));
  }
  const isColorShared = (cid: string | null) =>
    Boolean(cid && (globalOrOtherCompanyColors.has(cid) || (colorOwners.get(cid)?.size ?? 0) > 1));

  // فهرسة الشجرة في الذاكرة (L1 -> L2 -> L3 -> L4)
  const catsByParent = new Map<string, any[]>();
  const rootCats: any[] = [];
  for (const c of catsRes.rows) {
    if (!c.parent_id) rootCats.push(c);
    else (catsByParent.get(String(c.parent_id)) ?? catsByParent.set(String(c.parent_id), []).get(String(c.parent_id))!).push(c);
  }
  const findTreeNodesForItem = (itemName: string, itemCode: string, stage: 'RAW' | 'FINISHED' | null) => {
    const nName = normText(itemName);
    const nCode = normCode(itemCode);
    const stageOk = (c: any) => !stage || !c.fabric_stage || c.fabric_stage === stage;
    const l1 = rootCats.find((c) => stageOk(c) && normText(c.name) === nName);
    if (!l1) return { matched: false, nodes: [] as Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }> };
    const l2List = (catsByParent.get(String(l1.id)) ?? []).filter(stageOk);
    const l2 = nCode
      ? l2List.find((c) => normCode(c.code) === nCode || normCode(c.name) === nCode)
      : l2List.find((c) => !normCode(c.code) || normCode(c.code) === 'PLAIN' || l2List.length === 1);
    if (!l2) return { matched: false, nodes: [] as Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }> };
    const nodes: Array<{ l3Id: string; l4Id: string; name: string; code: string; isActive: boolean }> = [];
    for (const l3 of (catsByParent.get(String(l2.id)) ?? []).filter(stageOk)) {
      for (const l4 of (catsByParent.get(String(l3.id)) ?? []).filter(stageOk)) {
        const cn = String(l3.name ?? '').trim();
        const cc = String(l4.code ?? '').trim();
        if (cn && cc) nodes.push({ l3Id: String(l3.id), l4Id: String(l4.id), name: cn, code: cc, isActive: Boolean(l4.is_active) });
      }
    }
    return { matched: true, nodes };
  };

  // تجميع حسب item_id
  const rollsByItem = new Map<string, any[]>();
  for (const r of rollsRes.rows) {
    (rollsByItem.get(String(r.item_id)) ?? rollsByItem.set(String(r.item_id), []).get(String(r.item_id))!).push(r);
  }
  const varsByItem = new Map<string, any[]>();
  for (const v of varsRes.rows) {
    (varsByItem.get(String(v.item_id)) ?? varsByItem.set(String(v.item_id), []).get(String(v.item_id))!).push(v);
  }
  const cartsByItem = new Map<string, any[]>();
  for (const cl of cartRes.rows) {
    (cartsByItem.get(String(cl.fabric_item_id)) ?? cartsByItem.set(String(cl.fabric_item_id), []).get(String(cl.fabric_item_id))!).push(cl);
  }
  const ccsByItem = new Map<string, any[]>();
  for (const cc of ccRes.rows) {
    (ccsByItem.get(String(cc.fabric_item_id)) ?? ccsByItem.set(String(cc.fabric_item_id), []).get(String(cc.fabric_item_id))!).push(cc);
  }
  // فهرسة الألوان المعطّلة غير المشتركة لكل خامة (لمطابقة حارس throwOnInactive في resolveIsolatedColorForItem)
  const inactiveUnsharedByItem = new Map<string, Set<string>>();
  for (const ic of inactiveColorsRes.rows) {
    if (ic.used_externally) continue;
    const owners: string[] = Array.isArray(ic.owner_items) ? ic.owner_items.map(String).filter(Boolean) : [];
    if (owners.length !== 1) continue;
    const ownerId = owners[0];
    const set = inactiveUnsharedByItem.get(ownerId) ?? new Set<string>();
    const code = normalizeColorCode(String(ic.ccode ?? '').trim());
    const nAr = String(ic.name_ar ?? '').trim();
    const nTr = String(ic.name_tr ?? '').trim();
    if (nAr) set.add(keyOf(nAr, code));
    if (nTr) set.add(keyOf(nTr, code));
    if (!nAr && !nTr && code) set.add(keyOf('', code));
    inactiveUnsharedByItem.set(ownerId, set);
  }

  const allSummaries: ImportAuditItemSummary[] = [];
  const totals: ImportAuditScanTotals = {
    totalScanned: 0, conflicted: 0, manualReview: 0, missingData: 0, approvedResolved: 0, reopened: 0, remaining: 0, clean: 0,
  };
  const conflictTypeCounts: Record<string, number> = {};
  const reasonCounts: Record<string, number> = {};

  for (const it of itemsRes.rows) {
    const itemId = String(it.id);
    const itemName = String(it.name ?? '').trim();
    const rawSup = String(it.supplier_code ?? '').trim();
    const rawInt = String(it.internal_code ?? '').trim();
    const itemCode = rawSup || (/^(IMP|AUTO)-/i.test(rawInt) ? '' : rawInt);
    const rolls = rollsByItem.get(itemId) ?? [];
    const vars = varsByItem.get(itemId) ?? [];
    const carts = cartsByItem.get(itemId) ?? [];
    const ccs = ccsByItem.get(itemId) ?? [];

    let stage: 'RAW' | 'FINISHED' | null = it.fabric_stage === 'RAW' ? 'RAW' : it.fabric_stage === 'FINISHED' ? 'FINISHED' : null;
    if (!stage) {
      const ws = new Set(rolls.map((r) => r.wh_stage).filter((x) => x === 'RAW' || x === 'FINISHED'));
      if (ws.size === 1) stage = [...ws][0] as 'RAW' | 'FINISHED';
    }

    const { matched: treeMatched, nodes: treeNodes } = findTreeNodesForItem(itemName, itemCode, stage);

    const rollColorSet = new Set<string>();
    const activeColorIds = new Set<string>();
    const colorOrigMap = new Map<string, Set<string>>();
    const colorOrigEntries = new Map<string, Map<string, { name: string; code: string }>>();
    const colorOrigDetails = new Map<string, { hasBlankName: boolean; hasBlankCode: boolean }>();
    const origItemSet = new Set<string>();
    let hasImportSource = false;
    let hasConflictingSources = false;
    let hasItemIdentityMismatch = false;
    let hasColorOrigMismatch = false;
    let uncoloredRollCount = 0;
    let meters = 0;
    let kg = 0;
    let reservedRolls = 0;

    for (const r of rolls) {
      const q = Number(r.length_m) || 0;
      if (r.entry_basis === 'WEIGHT') kg += q; else meters += q;
      if (r.status === 'RESERVED') reservedRolls += 1;
      if (r.color_id) {
        const cid = String(r.color_id);
        rollColorSet.add(cid);
        activeColorIds.add(cid);
      } else {
        uncoloredRollCount += 1;
      }
      if (r.has_conflicting_sources) hasConflictingSources = true;
      const oin = String(r.orig_item_name ?? '').trim();
      const oic = String(r.orig_item_code ?? '').trim();
      const on = String(r.orig_name ?? '').trim();
      const oc = String(r.orig_code ?? '').trim();
      if (oin || oic || on || oc) hasImportSource = true;
      if (oin || oic) {
        origItemSet.add(`${normText(oin)}|${normCode(oic)}`);
        if ((oin && normText(oin) !== normText(itemName)) || (oic && normCode(oic) !== normCode(itemCode))) {
          hasItemIdentityMismatch = true;
        }
      }
      if (r.color_id && (on || oc)) {
        const cid = String(r.color_id);
        const origKey = `${normText(on)}|${normCode(oc)}`;
        const s = colorOrigMap.get(cid) ?? new Set<string>();
        s.add(origKey);
        colorOrigMap.set(cid, s);
        const em = colorOrigEntries.get(cid) ?? new Map<string, { name: string; code: string }>();
        if (!em.has(origKey)) em.set(origKey, { name: on, code: oc });
        colorOrigEntries.set(cid, em);
        const det = colorOrigDetails.get(cid) ?? { hasBlankName: false, hasBlankCode: false };
        if (!on) det.hasBlankName = true;
        if (!oc) det.hasBlankCode = true;
        colorOrigDetails.set(cid, det);
        if ((on && normText(on) !== normText(r.cname)) || (oc && normCode(oc) !== normCode(r.ccode))) {
          hasColorOrigMismatch = true;
        }
      }
    }
    if (origItemSet.size > 1) hasConflictingSources = true;
    for (const s of colorOrigMap.values()) {
      if (s.size > 1) hasConflictingSources = true;
    }

    // الألوان النشطة والمتغيرات الفارغة والمشتركة + رصد بيانات الألوان الناقصة (اسم أو كود فارغ)
    const activeEntries: Array<{ key: string; name: string; code: string; colorId: string | null }> = [];
    const seenStockColorIds = new Set<string>();
    const rollCountByColor = new Map<string, number>();
    for (const r of rolls) {
      if (!r.color_id) continue;
      const cid = String(r.color_id);
      rollCountByColor.set(cid, (rollCountByColor.get(cid) ?? 0) + 1);
    }
    const rollHasConflictByColor = new Set<string>();
    for (const r of rolls) {
      if (r.color_id && r.has_conflicting_sources) rollHasConflictByColor.add(String(r.color_id));
    }

    let emptyDefCount = 0;
    let sharedColorCount = 0;
    const sharedColorIds = new Set<string>();
    let missingColorDataCount = uncoloredRollCount;
    const missingColorReasonsSet = new Set<string>();
    if (uncoloredRollCount > 0) missingColorReasonsSet.add(`${uncoloredRollCount} توب غير مرتبط بلون`);

    for (const r of rolls) {
      if (!r.color_id) continue;
      const cid = String(r.color_id);
      if (seenStockColorIds.has(cid)) continue;
      seenStockColorIds.add(cid);
      const name = String(r.cname ?? '').trim();
      const code = String(r.ccode ?? '').trim();
      activeEntries.push({ key: keyOf(name, code), name, code, colorId: cid });
      if (isColorShared(cid)) { sharedColorIds.add(cid); sharedColorCount += 1; }
      if (!name || !code) {
        missingColorDataCount += 1;
        if (!name && !code) missingColorReasonsSet.add('لون بالمخزون بلا اسم وكود');
        else if (!name) missingColorReasonsSet.add('لون بالمخزون بلا اسم');
        else missingColorReasonsSet.add('لون بالمخزون بلا كود تجاري');
      } else {
        const od = colorOrigDetails.get(cid);
        if (od?.hasBlankName || od?.hasBlankCode) {
          // مصدر الاستيراد موجود لكن ناقص الاسم أو الكود — لا يجوز التخمين أو التوليد الوهمي
          missingColorDataCount += 1;
          missingColorReasonsSet.add(od.hasBlankCode ? 'مصدر الاستيراد بلا كود لون' : 'مصدر الاستيراد بلا اسم لون');
        }
      }
    }
    for (const v of vars) {
      const cid = String(v.color_id);
      if (!v.is_active) continue;
      activeColorIds.add(cid);
      if (isColorShared(cid) && !sharedColorIds.has(cid)) { sharedColorIds.add(cid); sharedColorCount += 1; }
      if (!seenStockColorIds.has(cid)) {
        emptyDefCount += 1;
        const vn = String(v.cname ?? '').trim();
        const vc = String(v.ccode ?? '').trim();
        if (!vn || !vc) {
          missingColorDataCount += 1;
          missingColorReasonsSet.add(!vc ? 'تعريف فارغ بلا كود لون' : 'تعريف فارغ بلا اسم لون');
        }
        activeEntries.push({
          key: keyOf(vn, vc),
          name: vn,
          code: vc,
          colorId: cid,
        });
      }
    }
    for (const cc of ccs) {
      const cn = String(cc.name_ar ?? '').trim();
      const cd = String(cc.color_code ?? '').trim();
      if (!cn || !cd) {
        missingColorDataCount += 1;
        missingColorReasonsSet.add(!cd ? 'لون بكارتيلة بلا كود' : 'لون بكارتيلة بلا اسم');
      }
    }
    const missingColorReasons = [...missingColorReasonsSet];
    const hasMissingColorData = missingColorDataCount > 0;

    const stockKeys = new Set(activeEntries.filter((e) => e.colorId && rollColorSet.has(e.colorId)).map((e) => e.key));
    const treeKeys = new Set(treeNodes.map((t) => keyOf(t.name, t.code)));
    const cartKeys = new Set(ccs.map((c) => keyOf(String(c.name_ar ?? ''), String(c.color_code ?? ''))));

    for (const tn of treeNodes) {
      const tk = keyOf(tn.name, tn.code);
      if (!stockKeys.has(tk)) emptyDefCount += 1;
    }

    // كشف التعارضات الداخلية وتبديل الأكواد
    const byName = new Map<string, Set<string>>();
    const byCode = new Map<string, Set<string>>();
    const allKeyRows = [
      ...activeEntries.map((e) => ({ name: e.name, code: e.code })),
      ...treeNodes.map((t) => ({ name: t.name, code: t.code })),
      ...ccs.map((c) => ({ name: String(c.name_ar ?? '').trim(), code: String(c.color_code ?? '').trim() })),
    ];
    for (const x of allKeyRows) {
      const nn = normText(x.name), nc = normCode(x.code);
      if (nn && nc) {
        (byName.get(nn) ?? byName.set(nn, new Set()).get(nn)!).add(nc);
        (byCode.get(nc) ?? byCode.set(nc, new Set()).get(nc)!).add(nn);
      }
    }
    let hasInternalConflict = false;
    for (const s of byName.values()) if (s.size > 1) hasInternalConflict = true;
    for (const s of byCode.values()) if (s.size > 1) hasInternalConflict = true;

    // كشف اختلاف المخزون/الشجرة/الكارتيلة والألوان الناقصة
    let hasStockTreeCartDiff = false;
    let hasMissingInTreeOrCart = false;
    if (rolls.length > 0 && !treeMatched) hasMissingInTreeOrCart = true;
    for (const sk of stockKeys) {
      if (!treeKeys.has(sk)) { hasMissingInTreeOrCart = true; hasStockTreeCartDiff = true; }
      if (carts.length > 0 && !cartKeys.has(sk)) { hasMissingInTreeOrCart = true; hasStockTreeCartDiff = true; }
    }
    for (const tk of treeKeys) {
      if (stockKeys.size > 0 && !stockKeys.has(tk)) hasStockTreeCartDiff = true;
      if (carts.length > 0 && !cartKeys.has(tk)) hasMissingInTreeOrCart = true;
    }
    for (const ck of cartKeys) {
      if (stockKeys.size > 0 && !stockKeys.has(ck)) hasStockTreeCartDiff = true;
      if (!treeKeys.has(ck)) hasMissingInTreeOrCart = true;
    }

    const colorKeysAll = new Set([...stockKeys, ...treeKeys, ...cartKeys, ...activeEntries.map((e) => e.key)]);
    const colorCount = colorKeysAll.size || activeColorIds.size;

    const rawConflicts: ImportAuditConflictType[] = [];
    if (hasMissingColorData) rawConflicts.push('MISSING_COLOR_DATA');
    if (hasItemIdentityMismatch) rawConflicts.push('ITEM_IDENTITY_MISMATCH');
    if (hasColorOrigMismatch) rawConflicts.push('COLOR_NAME_OR_CODE_MISMATCH');
    if (hasInternalConflict) rawConflicts.push('CODE_SWAP_OR_INTERNAL_CONFLICT');
    if (hasStockTreeCartDiff) rawConflicts.push('STOCK_TREE_CARTELA_DIFF');
    if (sharedColorCount > 0) rawConflicts.push('SHARED_OR_DUPLICATE_COLOR');
    if (emptyDefCount > 0) rawConflicts.push('EMPTY_DEF');
    if (hasMissingInTreeOrCart) rawConflicts.push('MISSING_IN_TREE_OR_CARTELA');
    if (hasConflictingSources) rawConflicts.push('CONFLICTING_IMPORT_SOURCES');

    const auditFingerprint = computeItemAuditFingerprint({
      itemId,
      itemName,
      itemCode,
      itemStage: stage,
      rolls,
      variants: vars,
      treeNodes,
      cartelaColors: ccs,
    });
    const decision = approvedByItem.get(itemId) ?? null;
    const isFingerprintMatched = Boolean(decision && decision.approvedFingerprint && decision.approvedFingerprint === auditFingerprint);

    // إذا كان هناك قرار معتمد متطابق البصمة ولا يوجد تعارض داخلي/عزل/نقص فعلي → معتمد ومحسوم (لا يعاد إظهاره كمفتوح!)
    const nonImportConflicts = rawConflicts.filter((c) => c !== 'COLOR_NAME_OR_CODE_MISMATCH' && c !== 'ITEM_IDENTITY_MISMATCH');
    let auditStatus: ImportAuditStatus;
    let visibleConflicts: ImportAuditConflictType[];
    if (isFingerprintMatched && nonImportConflicts.length === 0) {
      auditStatus = 'APPROVED_RESOLVED';
      visibleConflicts = [];
    } else if (decision && rawConflicts.length > 0 && !isFingerprintMatched) {
      auditStatus = 'REOPENED';
      visibleConflicts = rawConflicts;
    } else if (hasConflictingSources) {
      auditStatus = 'MANUAL_REVIEW';
      visibleConflicts = rawConflicts;
    } else if (rawConflicts.length > 0) {
      auditStatus = 'OPEN';
      visibleConflicts = rawConflicts;
    } else {
      auditStatus = 'CLEAN';
      visibleConflicts = [];
    }

    // أهلية التصحيح الجماعي المؤكد — عبر نفس دالة التحقق المشتركة مع المعاينة الفعلية (صفر N+1)
    let canBatchCorrect = false;
    let batchPlanSummary: string | null = null;
    let batchExcludeReason: string | null = null;
    let batchExcludeKind: BatchExcludeKind | null = null;
    if (auditStatus === 'OPEN' || auditStatus === 'REOPENED' || auditStatus === 'MANUAL_REVIEW') {
      const usedTree = new Set<string>();
      const usedCartela = new Set<string>();
      const hasLinkedCartelas = carts.length > 0;
      const evalRows: BatchPlanEvalRow[] = [];

      // ترتيب الألوان ذات الأتواب أولاً (مطابق تماماً لـ loadItemInternalContext)
      const activeVariantByColor = new Map<string, boolean>();
      for (const v of vars) {
        const cid = String(v.color_id);
        activeVariantByColor.set(cid, activeVariantByColor.get(cid) === true || Boolean(v.is_active));
      }
      const orderedEntries = [...activeEntries].sort((a, b) => {
        const ar = a.colorId && rollCountByColor.get(a.colorId) ? 1 : 0;
        const br = b.colorId && rollCountByColor.get(b.colorId) ? 1 : 0;
        return br - ar;
      });
      for (const e of orderedEntries) {
        const cid = e.colorId;
        const rCnt = cid ? (rollCountByColor.get(cid) ?? 0) : 0;
        const matchedTree = treeNodes.find((t) => !usedTree.has(t.l4Id) && keyOf(t.name, t.code) === e.key) ?? null;
        if (matchedTree) usedTree.add(matchedTree.l4Id);
        const matchedCc = ccs.find((c) => !usedCartela.has(String(c.id)) && keyOf(String(c.name_ar ?? ''), String(c.color_code ?? '')) === e.key) ?? null;
        if (matchedCc) usedCartela.add(String(matchedCc.id));
        const origEntries = cid ? [...(colorOrigEntries.get(cid)?.values() ?? [])] : [];
        const hasSrc = origEntries.length > 0;
        const rowConflicting = origEntries.length > 1 || Boolean(cid && rollHasConflictByColor.has(cid));
        evalRows.push({
          rowKey: `c:${cid ?? e.key}`,
          sourceKind: rCnt > 0 ? 'STOCK' : 'EMPTY_VARIANT',
          colorId: cid,
          variantActive: cid ? (activeVariantByColor.get(cid) ?? null) : null,
          isEmpty: rCnt === 0,
          isShared: Boolean(cid && isColorShared(cid)),
          rollCount: rCnt,
          hasTree: Boolean(matchedTree),
          treeName: matchedTree?.name,
          treeCode: matchedTree?.code,
          cartelaId: matchedCc ? String(matchedCc.id) : null,
          defaultTargetName: e.name || matchedTree?.name || String(matchedCc?.name_ar ?? '').trim(),
          defaultTargetCode: e.code || matchedTree?.code || String(matchedCc?.color_code ?? '').trim(),
          canAddToCartela: hasLinkedCartelas && !matchedCc && (rCnt > 0 || Boolean(matchedTree)),
          originalImport: { hasSource: hasSrc, hasConflictingSources: rowConflicting, entries: origEntries },
        });
      }
      for (const t of treeNodes) {
        if (usedTree.has(t.l4Id)) continue;
        const tk = keyOf(t.name, t.code);
        const matchedCc = ccs.find((c) => !usedCartela.has(String(c.id)) && keyOf(String(c.name_ar ?? ''), String(c.color_code ?? '')) === tk) ?? null;
        if (matchedCc) usedCartela.add(String(matchedCc.id));
        evalRows.push({
          rowKey: `t:${t.l4Id}`,
          sourceKind: 'TREE_ONLY',
          colorId: null,
          variantActive: null,
          isEmpty: true,
          isShared: Boolean(matchedCc?.fabric_color_id && isColorShared(String(matchedCc.fabric_color_id))),
          rollCount: 0,
          hasTree: true,
          treeName: t.name,
          treeCode: t.code,
          cartelaId: matchedCc ? String(matchedCc.id) : null,
          defaultTargetName: t.name,
          defaultTargetCode: t.code,
          canAddToCartela: hasLinkedCartelas && !matchedCc,
          originalImport: { hasSource: false, hasConflictingSources: false, entries: [] },
        });
      }
      for (const c of ccs) {
        if (usedCartela.has(String(c.id))) continue;
        evalRows.push({
          rowKey: `k:${c.id}`,
          sourceKind: 'CARTELA_ONLY',
          colorId: null,
          variantActive: null,
          isEmpty: true,
          isShared: Boolean(c.fabric_color_id && isColorShared(String(c.fabric_color_id))),
          rollCount: 0,
          hasTree: false,
          cartelaId: String(c.id),
          defaultTargetName: String(c.name_ar ?? ''),
          defaultTargetCode: String(c.color_code ?? ''),
          canAddToCartela: false,
          originalImport: { hasSource: false, hasConflictingSources: false, entries: [] },
        });
      }

      const evalRes = evaluateConfirmedBatchPlan({
        itemOriginals: { hasSource: hasImportSource, hasConflictingSources },
        rows: evalRows,
        rolls: rolls.map((r) => ({
          id: String(r.id),
          colorId: r.color_id ? String(r.color_id) : null,
          name: String(r.cname ?? ''),
          code: String(r.ccode ?? ''),
        })),
        cartelaColors: ccs.map((c) => ({
          id: String(c.id),
          cartelaId: String(c.cartela_label_id),
          serialNo: String(c.serial_no ?? ''),
          name: String(c.name_ar ?? ''),
          code: String(c.color_code ?? ''),
        })),
        linkedCartelas: carts.map((cl) => ({
          id: String(cl.id),
          serialNo: String(cl.serial_no ?? ''),
        })),
        treeMatched,
        inactiveUnsharedColorKeys: inactiveUnsharedByItem.get(itemId) ?? null,
        hasMissingColorData,
        missingColorReasons,
        hasItemIdentityMismatch,
        hasInternalConflict,
      });

      canBatchCorrect = evalRes.eligible;
      batchPlanSummary = evalRes.planSummary;
      batchExcludeReason = evalRes.skipReason;
      batchExcludeKind = evalRes.skipKind;
    }

    // حماية التصحيح اليدوي: دالة مشتركة مع الجدول والمعاينة والتنفيذ
    let manualCorrectionInfo: ManualCorrectionInfo | null = null;
    for (const r of rolls) {
      const cand = resolveEffectiveManualCorrection({
        candidates: [
          ...(manualOpsByRoll.get(String(r.id)) ?? []),
          ...(r.color_id ? (manualOpsByColor.get(String(r.color_id)) ?? []) : []),
        ],
        origName: String(r.orig_name ?? ''),
        origCode: String(r.orig_code ?? ''),
        curName: String(r.cname ?? ''),
        curCode: String(r.ccode ?? ''),
        treeKeys,
      });
      if (cand && (!manualCorrectionInfo || cand.at > manualCorrectionInfo.at)) {
        manualCorrectionInfo = cand;
      }
    }
    if (manualCorrectionInfo && (auditStatus === 'OPEN' || auditStatus === 'REOPENED' || auditStatus === 'MANUAL_REVIEW')) {
      const dStr = String(manualCorrectionInfo.at).slice(0, 10);
      const uStr = manualCorrectionInfo.userName || 'مستخدم';
      canBatchCorrect = false;
      batchExcludeKind = 'MANUAL_CORRECTED';
      batchExcludeReason = `سبق تصحيحها يدوياً (${dStr} — ${uStr})`;
    }

    // تصنيف الأسباب التفصيلية للفلترة السريعة (فلتر حسب السبب)
    const itemReasonSet = new Set<ImportAuditReasonCode>();
    for (const r of rolls) {
      const oin = String(r.orig_item_name ?? '').trim();
      const oic = String(r.orig_item_code ?? '').trim();
      if (oin && normText(oin) !== normText(itemName)) itemReasonSet.add('ITEM_NAME_DIFF');
      if (oic && normCode(oic) !== normCode(itemCode)) itemReasonSet.add('ITEM_CODE_DIFF');
      const on = String(r.orig_name ?? '').trim();
      const oc = String(r.orig_code ?? '').trim();
      const nameDiff = Boolean(on && normText(on) !== normText(r.cname));
      const codeDiff = Boolean(oc && normCode(oc) !== normCode(r.ccode));
      if (nameDiff && codeDiff) itemReasonSet.add('COLOR_BOTH_DIFF');
      else if (nameDiff) itemReasonSet.add('COLOR_NAME_DIFF');
      else if (codeDiff) itemReasonSet.add('COLOR_CODE_DIFF');
      else if (r.color_id && isColorShared(String(r.color_id))) itemReasonSet.add('ISOLATE_ONLY');
    }
    if ((rolls.length > 0 && !treeMatched) || [...stockKeys].some((sk) => !treeKeys.has(sk))) {
      itemReasonSet.add('MISSING_IN_TREE');
    }
    if (carts.length > 0 && ([...stockKeys].some((sk) => !cartKeys.has(sk)) || [...treeKeys].some((tk) => !cartKeys.has(tk)))) {
      itemReasonSet.add('MISSING_IN_CARTELA');
    }
    if (emptyDefCount > 0) itemReasonSet.add('EMPTY_DEF');
    if (!itemReasonSet.size && sharedColorCount > 0) itemReasonSet.add('ISOLATE_ONLY');
    const reasonCodes = [...itemReasonSet];
    const reasonLabels = reasonCodes.map((rc) => AUDIT_REASON_LABELS[rc]);

    totals.totalScanned += 1;
    if (hasMissingColorData) totals.missingData += 1;
    if (auditStatus === 'APPROVED_RESOLVED') totals.approvedResolved += 1;
    else if (auditStatus === 'CLEAN') totals.clean += 1;
    else if (auditStatus === 'MANUAL_REVIEW') { totals.manualReview += 1; totals.conflicted += 1; totals.remaining += 1; }
    else if (auditStatus === 'REOPENED') { totals.reopened += 1; totals.conflicted += 1; totals.remaining += 1; }
    else { totals.conflicted += 1; totals.remaining += 1; }

    for (const ct of visibleConflicts) {
      conflictTypeCounts[ct] = (conflictTypeCounts[ct] ?? 0) + 1;
    }
    if (auditStatus !== 'CLEAN' && auditStatus !== 'APPROVED_RESOLVED') {
      for (const rc of reasonCodes) {
        reasonCounts[rc] = (reasonCounts[rc] ?? 0) + 1;
      }
    }

    allSummaries.push({
      itemId,
      itemName,
      itemCode,
      stage,
      colorCount,
      rollCount: rolls.length,
      meters: r3(meters),
      kg: r3(kg),
      reservedRolls,
      sharedColorCount,
      emptyDefCount,
      hasMissingColorData,
      missingColorDataCount,
      missingColorReasons,
      linkedCartelas: carts.map((cl) => ({
        id: String(cl.id),
        serialNo: String(cl.serial_no ?? ''),
        title: String(cl.title ?? ''),
        approved: Boolean(cl.approved),
      })),
      hasImportSource,
      conflictTypes: visibleConflicts,
      conflictCount: visibleConflicts.length,
      conflictLabels: visibleConflicts.map((ct) => CONFLICT_LABELS[ct]),
      reasonCodes,
      reasonLabels,
      manualCorrectionInfo,
      auditStatus,
      auditStatusLabel: STATUS_LABELS[auditStatus],
      canBatchCorrect,
      batchPlanSummary,
      batchExcludeReason,
      batchExcludeKind,
      approvedDecision: decision,
    });
  }

  // التصفية والفرز
  const q = normText(filters.q ?? '');
  const filtered = allSummaries.filter((s) => {
    if (filters.stage && filters.stage !== 'ALL' && s.stage !== filters.stage) return false;
    if (filters.status && filters.status !== 'ALL') {
      if (filters.status === 'MISSING_DATA') {
        if (!s.hasMissingColorData) return false;
      } else if (s.auditStatus !== filters.status) {
        return false;
      }
    }
    if (filters.conflictType && !s.conflictTypes.includes(filters.conflictType)) return false;
    if (filters.reason && !(s.reasonCodes ?? []).includes(filters.reason)) return false;
    if (q) {
      const hay = [
        s.itemName, s.itemCode,
        ...s.linkedCartelas.map((c) => c.serialNo),
        ...s.conflictLabels,
        ...(s.reasonLabels ?? []),
        ...s.missingColorReasons,
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const sortMode = filters.sort ?? 'conflicts';
  filtered.sort((a, b) => {
    if (sortMode === 'rolls') return b.rollCount - a.rollCount || b.conflictCount - a.conflictCount;
    if (sortMode === 'meters') return b.meters - a.meters || b.kg - a.kg;
    if (sortMode === 'name') return a.itemName.localeCompare(b.itemName, 'ar') || compareColorCodes(a.itemCode, b.itemCode, 'asc');
    return b.conflictCount - a.conflictCount || b.sharedColorCount - a.sharedColorCount || b.rollCount - a.rollCount;
  });

  return { items: filtered, totals, conflictTypeCounts, reasonCounts };
}

/** بناء خطة تلقائية مؤكدة لخامة واحدة عبر نفس دالة التحقق المشتركة مع جدول التدقيق (صفر اختلاف بين الجدول والمعاينة). */
async function buildConfirmedPlanForItem(
  db: Db,
  companyId: string,
  itemId: string,
  preloadedCtx?: InternalBulkContext,
): Promise<{
  rows: BulkEditRowInput[];
  itemPatch: BulkItemPatchInput | null;
  skipReason: string | null;
  skipKind: BatchExcludeKind | null;
  missingData?: boolean;
  untrustedSource?: boolean;
}> {
  const ctx = preloadedCtx ?? await loadItemInternalContext(db, companyId, { itemId });
  const t = ctx.table;
  const itemName = String(t.item.name ?? '').trim();
  const itemCode = String(t.item.dsan ?? '').trim();

  // حماية التصحيح اليدوي أيضاً أثناء المعاينة والتنفيذ الجماعي الفعلي
  const manualRow = t.rows
    .map((r) => r.manualCorrection)
    .filter((x): x is ManualCorrectionInfo => Boolean(x))
    .sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
  if (manualRow) {
    const dStr = String(manualRow.at).slice(0, 10);
    const uStr = manualRow.userName || 'مستخدم';
    return {
      rows: [],
      itemPatch: null,
      skipReason: `سبق تصحيحها يدوياً (${dStr} — ${uStr})`,
      skipKind: 'MANUAL_CORRECTED',
      missingData: false,
      untrustedSource: false,
    };
  }

  // نفس فحص هوية الخامة المستخدم في scanImportAuditItems
  let hasItemIdentityMismatch = false;
  for (const r of ctx.rolls) {
    const oin = String(r.orig_item_name ?? '').trim();
    const oic = String(r.orig_item_code ?? '').trim();
    if ((oin && normText(oin) !== normText(itemName)) || (oic && normCode(oic) !== normCode(itemCode))) {
      hasItemIdentityMismatch = true;
      break;
    }
  }

  // نفس فحص البيانات الناقصة المستخدم في scanImportAuditItems
  let missingColorDataCount = 0;
  const missingReasonsSet = new Set<string>();
  const uncoloredCount = ctx.rolls.filter((r) => !r.color_id).length;
  if (uncoloredCount > 0) {
    missingColorDataCount += uncoloredCount;
    missingReasonsSet.add(`${uncoloredCount} توب غير مرتبط بلون`);
  }
  const colorOrigDetails = new Map<string, { hasBlankName: boolean; hasBlankCode: boolean }>();
  for (const r of ctx.rolls) {
    if (!r.color_id) continue;
    const on = String(r.orig_name ?? '').trim();
    const oc = String(r.orig_code ?? '').trim();
    if (on || oc) {
      const cid = String(r.color_id);
      const det = colorOrigDetails.get(cid) ?? { hasBlankName: false, hasBlankCode: false };
      if (!on) det.hasBlankName = true;
      if (!oc) det.hasBlankCode = true;
      colorOrigDetails.set(cid, det);
    }
  }
  const seenStockColorIds = new Set<string>();
  for (const r of ctx.rolls) {
    if (!r.color_id) continue;
    const cid = String(r.color_id);
    if (seenStockColorIds.has(cid)) continue;
    seenStockColorIds.add(cid);
    const name = String(r.cname ?? '').trim();
    const code = String(r.ccode ?? '').trim();
    if (!name || !code) {
      missingColorDataCount += 1;
      if (!name && !code) missingReasonsSet.add('لون بالمخزون بلا اسم وكود');
      else if (!name) missingReasonsSet.add('لون بالمخزون بلا اسم');
      else missingReasonsSet.add('لون بالمخزون بلا كود تجاري');
    } else {
      const od = colorOrigDetails.get(cid);
      if (od?.hasBlankName || od?.hasBlankCode) {
        missingColorDataCount += 1;
        missingReasonsSet.add(od.hasBlankCode ? 'مصدر الاستيراد بلا كود لون' : 'مصدر الاستيراد بلا اسم لون');
      }
    }
  }
  for (const v of ctx.variants) {
    if (!v.is_active) continue;
    const cid = String(v.color_id);
    if (seenStockColorIds.has(cid)) continue;
    const vn = String(v.name_ar || v.name_tr || '').trim();
    const vc = String(v.color_code ?? '').trim();
    if (!vn || !vc) {
      missingColorDataCount += 1;
      missingReasonsSet.add(!vc ? 'تعريف فارغ بلا كود لون' : 'تعريف فارغ بلا اسم لون');
    }
  }
  for (const cc of ctx.cartelaColors) {
    const cn = String(cc.name_ar ?? '').trim();
    const cd = String(cc.color_code ?? '').trim();
    if (!cn || !cd) {
      missingColorDataCount += 1;
      missingReasonsSet.add(!cd ? 'لون بكارتيلة بلا كود' : 'لون بكارتيلة بلا اسم');
    }
  }

  // نفس فحص التعارضات الداخلية المستخدم في scanImportAuditItems
  const byName = new Map<string, Set<string>>();
  const byCode = new Map<string, Set<string>>();
  const activeKeyRows: Array<{ name: string; code: string }> = [
    ...t.rows
      .filter((r) => !(r.sourceKind === 'EMPTY_VARIANT' && r.variantActive === false) && (r.sourceKind === 'STOCK' || r.sourceKind === 'EMPTY_VARIANT'))
      .map((r) => ({ name: r.stock?.name ?? r.defaultTargetName, code: r.stock?.code ?? r.defaultTargetCode })),
    ...ctx.treeNodes.map((tn) => ({ name: tn.name, code: tn.code })),
    ...ctx.cartelaColors.map((cc) => ({ name: String(cc.name_ar ?? '').trim(), code: String(cc.color_code ?? '').trim() })),
  ];
  for (const x of activeKeyRows) {
    const nn = normText(x.name), nc = normCode(x.code);
    if (nn && nc) {
      (byName.get(nn) ?? byName.set(nn, new Set()).get(nn)!).add(nc);
      (byCode.get(nc) ?? byCode.set(nc, new Set()).get(nc)!).add(nn);
    }
  }
  let hasInternalConflict = false;
  for (const s of byName.values()) if (s.size > 1) hasInternalConflict = true;
  for (const s of byCode.values()) if (s.size > 1) hasInternalConflict = true;

  const evalRes = evaluateConfirmedBatchPlan({
    itemOriginals: {
      hasSource: Boolean(t.itemOriginals?.hasSource),
      hasConflictingSources: Boolean(t.itemOriginals?.hasConflictingSources),
    },
    rows: t.rows.map((r) => ({
      rowKey: r.rowKey,
      sourceKind: r.sourceKind,
      colorId: r.colorId,
      variantActive: r.variantActive,
      isEmpty: r.isEmpty,
      isShared: r.isShared,
      rollCount: r.stock?.rolls ?? 0,
      hasTree: Boolean(r.tree),
      treeName: r.tree?.name,
      treeCode: r.tree?.code,
      cartelaId: r.cartela?.id ?? null,
      defaultTargetName: r.defaultTargetName,
      defaultTargetCode: r.defaultTargetCode,
      canAddToCartela: r.canAddToCartela,
      originalImport: {
        hasSource: r.originalImport.hasSource,
        hasConflictingSources: r.originalImport.hasConflictingSources,
        entries: r.originalImport.entries.map((e) => ({ name: e.name, code: e.code })),
      },
    })),
    rolls: ctx.rolls.map((r) => ({
      id: String(r.id),
      colorId: r.color_id ? String(r.color_id) : null,
      name: String(r.cname ?? ''),
      code: String(r.ccode ?? ''),
    })),
    cartelaColors: ctx.cartelaColors.map((cc) => ({
      id: String(cc.id),
      cartelaId: String(cc.cartela_label_id),
      serialNo: String(cc.serial_no ?? ''),
      name: String(cc.name_ar ?? ''),
      code: String(cc.color_code ?? ''),
    })),
    linkedCartelas: t.linkedCartelas.map((lc) => ({
      id: String(lc.id),
      serialNo: String(lc.serialNo ?? ''),
    })),
    treeMatched: t.treeMatched,
    hasMissingColorData: missingColorDataCount > 0,
    missingColorReasons: [...missingReasonsSet],
    hasItemIdentityMismatch,
    hasInternalConflict,
  });

  if (!evalRes.eligible) {
    return {
      rows: [],
      itemPatch: null,
      skipReason: evalRes.skipReason,
      skipKind: evalRes.skipKind,
      missingData: evalRes.missingData,
      untrustedSource: evalRes.untrustedSource,
    };
  }
  return { rows: evalRes.rows, itemPatch: null, skipReason: null, skipKind: null };
}

export interface BatchPreviewItem {
  itemId: string;
  itemName: string;
  itemCode: string;
  eligible: boolean;
  skipReason: string | null;
  skipKind?: BatchExcludeKind | null;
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

export async function previewBatchImportAuditCorrection(
  db: Db,
  companyId: string,
  itemIds: string[],
): Promise<{
  ok: boolean;
  items: BatchPreviewItem[];
  eligibleCount: number;
  excludedCount: number;
  missingDataCount: number;
  totalRolls: number;
  totalSharedIsolations: number;
}> {
  const uniq = [...new Set(itemIds.filter(Boolean))];
  const out: BatchPreviewItem[] = [];
  let missingDataCount = 0;
  for (const itemId of uniq) {
    let ctx: InternalBulkContext | null = null;
    try {
      ctx = await loadItemInternalContext(db, companyId, { itemId });
      const t = ctx.table;
      const plan = await buildConfirmedPlanForItem(db, companyId, itemId, ctx);
      if (plan.skipReason) {
        if (plan.missingData) missingDataCount += 1;
        out.push({
          itemId, itemName: t.item.name, itemCode: t.item.dsan,
          eligible: false,
          skipReason: plan.skipReason,
          skipKind: plan.skipKind ?? (plan.missingData ? 'MISSING_DATA' : plan.untrustedSource ? 'UNTRUSTED_SOURCE' : 'CONFLICT'),
          previewToken: null,
          changedRolls: 0, meters: 0, kg: 0, sharedIsolations: 0, treeChanges: 0, cartelaChanges: 0,
          conflicts: [], blockers: [],
        });
        continue;
      }
      const pv = await previewItemBulkColorCorrection(db, companyId, itemId, {
        rows: plan.rows,
        itemPatch: plan.itemPatch,
        targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
      });
      out.push({
        itemId, itemName: t.item.name, itemCode: t.item.dsan,
        eligible: pv.ok,
        skipReason: pv.ok ? null : [...pv.blockers, ...pv.conflicts].join(' · ') || 'لا يوجد تغيير فعلي',
        skipKind: pv.ok ? null : 'CONFLICT',
        previewToken: pv.previewToken,
        changedRolls: pv.totals.changedRolls,
        meters: pv.totals.meters,
        kg: pv.totals.kg,
        sharedIsolations: pv.sharedIsolations.length,
        treeChanges: pv.treeMoves.length + pv.treeCreates.length + pv.treeDeactivations.length,
        cartelaChanges: pv.cartelaUpdates.length + pv.cartelaAdditions.length + pv.cartelaHeaderUpdates.length,
        conflicts: pv.conflicts,
        blockers: pv.blockers,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذّر فحص الخامة';
      const errCode = (err as { code?: string; statusCode?: number } | null)?.code;
      const errStatus = (err as { statusCode?: number } | null)?.statusCode;
      const isMissing = /اسم اللون والكود مطلوبان|بيانات لون ناقصة/.test(msg);
      const isConflict = errCode === 'CONFLICT' || errStatus === 409;
      if (isMissing) missingDataCount += 1;
      out.push({
        itemId,
        itemName: ctx?.table.item.name ?? itemId.slice(0, 8),
        itemCode: ctx?.table.item.dsan ?? '',
        eligible: false,
        skipReason: isMissing ? `${msg} — عالجها يدوياً من «مراجعة وتصحيح»` : msg,
        skipKind: isMissing ? 'MISSING_DATA' : isConflict ? 'CONFLICT' : 'VALIDATION',
        previewToken: null,
        changedRolls: 0, meters: 0, kg: 0, sharedIsolations: 0, treeChanges: 0, cartelaChanges: 0,
        conflicts: [], blockers: [msg],
      });
    }
  }
  const eligible = out.filter((x) => x.eligible);
  return {
    ok: eligible.length > 0,
    items: out,
    eligibleCount: eligible.length,
    excludedCount: out.length - eligible.length,
    missingDataCount,
    totalRolls: eligible.reduce((s, x) => s + x.changedRolls, 0),
    totalSharedIsolations: eligible.reduce((s, x) => s + x.sharedIsolations, 0),
  };
}

export async function applyBatchImportAuditCorrection(
  client: PoolClient,
  ctxMeta: { companyId: string; userId: string | null },
  input: {
    items: Array<{ itemId: string; previewToken?: string | null }>;
    reason: string;
    requestKey: string;
  },
) {
  if (!input.reason?.trim() || input.reason.trim().length < 3) {
    throw new BulkColorError('سبب التصحيح الجماعي مطلوب (3 أحرف على الأقل)', 'VALIDATION');
  }
  if (!input.items.length) {
    throw new BulkColorError('اختر خامة واحدة على الأقل', 'VALIDATION');
  }
  const ordered = [...new Map(input.items.map((x) => [x.itemId, x])).values()]
    .sort((a, b) => a.itemId.localeCompare(b.itemId));

  const applied: Array<{ itemId: string; operationId: string; rolls: number; isolated: number; duplicate: boolean }> = [];
  const skipped: Array<{ itemId: string; reason: string; kind: 'MISSING_DATA' | 'UNTRUSTED_SOURCE' | 'MANUAL_CORRECTED' | 'VALIDATION' | 'CONFLICT' }> = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const entry = ordered[i];
    const plan = await buildConfirmedPlanForItem(client, ctxMeta.companyId, entry.itemId);
    if (plan.skipReason) {
      if (plan.missingData || plan.untrustedSource || plan.skipKind === 'MANUAL_CORRECTED') {
        skipped.push({
          itemId: entry.itemId,
          reason: plan.skipReason,
          kind: plan.skipKind === 'MANUAL_CORRECTED'
            ? 'MANUAL_CORRECTED'
            : plan.missingData
              ? 'MISSING_DATA'
              : 'UNTRUSTED_SOURCE',
        });
        continue;
      }
      throw new BulkColorError(`تعذّر التصحيح الجماعي للخامة ${entry.itemId.slice(0, 8)}: ${plan.skipReason}`, 'CONFLICT');
    }
    const sp = `sp_audit_batch_${i}`;
    await client.query(`SAVEPOINT ${sp}`);
    try {
      const res = await applyItemBulkColorCorrection(
        client,
        { companyId: ctxMeta.companyId, userId: ctxMeta.userId, itemId: entry.itemId, source: 'IMPORT_AUDIT' },
        {
          rows: plan.rows,
          itemPatch: plan.itemPatch,
          targets: { stock: true, tree: true, autoIsolateShared: true, preserveBarcodes: true },
          previewToken: entry.previewToken ?? null,
          reason: input.reason.trim(),
          requestKey: `${input.requestKey}:${entry.itemId}`,
        },
      );
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      const sum = res.summary as Record<string, any>;
      applied.push({
        itemId: entry.itemId,
        operationId: res.operationId,
        rolls: Number(sum?.rolls ?? 0),
        isolated: Number(sum?.isolatedColorsCount ?? 0),
        duplicate: res.duplicate,
      });
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      if (err instanceof BulkColorError && err.code === 'VALIDATION') {
        skipped.push({ itemId: entry.itemId, reason: err.message, kind: 'VALIDATION' });
        continue;
      }
      throw err;
    }
  }

  if (applied.length === 0) {
    throw new BulkColorError(
      skipped[0]?.reason || 'لم تنجح أي خامة في التصحيح الجماعي — راجع الخامات المستبعدة يدوياً',
      'CONFLICT',
    );
  }

  await insertAuditLog(client as never, {
    companyId: ctxMeta.companyId,
    userId: ctxMeta.userId,
    action: 'IMPORT_AUDIT_BATCH_CORRECTION',
    entityType: 'fabric_item',
    entityId: applied[0].itemId,
    details: { count: applied.length, skippedCount: skipped.length, requestKey: input.requestKey, reason: input.reason.trim(), applied, skipped },
  });

  return {
    applied,
    skipped,
    totalItems: applied.length,
    skippedCount: skipped.length,
    totalRolls: applied.reduce((s, x) => s + x.rolls, 0),
  };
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
  manualCorrection: ManualCorrectionInfo | null;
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

/** تحميل تفاصيل خامة واحدة عند الفتح فقط (lazy load) لعرض الأصل / الحالي / سيصبح / الكمية / أثر الشجرة والكارتيلة / السبب نصاً. */
export async function loadImportAuditItemDetails(
  db: Db,
  companyId: string,
  itemId: string,
): Promise<ImportAuditItemDetailsResult> {
  const ctx = await loadItemInternalContext(db, companyId, { itemId });
  const t = ctx.table;
  const plan = await buildConfirmedPlanForItem(db, companyId, itemId, ctx);
  const editByKey = new Map<string, BulkEditRowInput>(plan.rows.map((r) => [r.rowKey, r]));

  const origNames = t.itemOriginals?.names ?? [];
  const origCodes = t.itemOriginals?.codes ?? [];
  const origItemName = origNames.join('، ');
  const origItemCode = origCodes.join('، ');
  const itemNameDiff = origNames.some((n) => n && normText(n) !== normText(t.item.name));
  const itemCodeDiff = origCodes.some((c) => c && normCode(c) !== normCode(t.item.dsan));
  const itemReasonCodes: ImportAuditReasonCode[] = [];
  if (itemNameDiff) itemReasonCodes.push('ITEM_NAME_DIFF');
  if (itemCodeDiff) itemReasonCodes.push('ITEM_CODE_DIFF');
  const itemRow = (itemNameDiff || itemCodeDiff)
    ? {
        hasDiff: true,
        origName: origItemName || '—',
        origCode: origItemCode || '—',
        curName: t.item.name || '—',
        curCode: t.item.dsan || '—',
        reasonCodes: itemReasonCodes,
        reasonText: itemReasonCodes.map((c) => AUDIT_REASON_LABELS[c]).join(' + '),
      }
    : null;

  const hasLinkedCartelas = t.linkedCartelas.length > 0;
  const rows: ImportAuditDetailColorRow[] = t.rows
    .filter((r) => !(r.sourceKind === 'EMPTY_VARIANT' && r.variantActive === false && !r.tree && !r.cartela))
    .map((r) => {
      const curName = r.stock?.name || r.tree?.name || r.cartela?.name || r.defaultTargetName || '';
      const curCode = r.stock?.code || r.tree?.code || r.cartela?.code || r.defaultTargetCode || '';
      const origSingle = r.originalImport.entries.length === 1 ? r.originalImport.entries[0] : null;
      const planned = editByKey.get(r.rowKey);
      const willName = planned?.targetName ?? (origSingle?.name && !r.manualCorrection ? origSingle.name : curName);
      const willCode = planned?.targetCode ?? (origSingle?.code && !r.manualCorrection ? origSingle.code : curCode);

      const reasons: ImportAuditReasonCode[] = [];
      const refName = origSingle?.name?.trim() || '';
      const refCode = origSingle?.code?.trim() || '';
      const nameDiff = Boolean(refName && normText(refName) !== normText(curName));
      const codeDiff = Boolean(refCode && normCode(refCode) !== normCode(curCode));
      if (nameDiff && codeDiff) reasons.push('COLOR_BOTH_DIFF');
      else if (nameDiff) reasons.push('COLOR_NAME_DIFF');
      else if (codeDiff) reasons.push('COLOR_CODE_DIFF');
      else if (r.isShared && !r.isEmpty) reasons.push('ISOLATE_ONLY');
      if (!r.tree && !r.isEmpty) reasons.push('MISSING_IN_TREE');
      if (hasLinkedCartelas && !r.cartela && (!r.isEmpty || Boolean(r.tree))) reasons.push('MISSING_IN_CARTELA');
      if (r.isEmpty) reasons.push('EMPTY_DEF');

      const willChange = normText(willName) !== normText(curName) || normCode(willCode) !== normCode(curCode);
      const treeEffect = !r.tree
        ? ((!r.isEmpty && (willChange || !t.treeMatched)) ? 'إنشاء عقدة' : 'ناقص بالشجرة')
        : willChange
          ? 'تحديث عقدة'
          : 'بدون تغيير';
      const cartelaEffect = !hasLinkedCartelas
        ? '—'
        : !r.cartela
          ? (!r.isEmpty ? 'إضافة للكارتيلة' : '—')
          : willChange
            ? 'تحديث بالكارتيلة'
            : (r.cartela.fabricColorId && r.colorId && r.cartela.fabricColorId !== r.colorId)
              ? 'إعادة ربط'
              : 'بدون تغيير';

      return {
        rowKey: r.rowKey,
        original: {
          name: origSingle?.name ?? '',
          code: origSingle?.code ?? '',
          hasSource: r.originalImport.hasSource,
          label: r.originalImport.label,
        },
        current: { name: curName, code: curCode },
        willBecome: { name: willName, code: willCode },
        rolls: r.stock?.rolls ?? 0,
        meters: r.stock?.meters ?? 0,
        kg: r.stock?.kg ?? 0,
        treeEffect,
        cartelaEffect,
        reasonCodes: reasons,
        reasonText: reasons.length ? reasons.map((rc) => AUDIT_REASON_LABELS[rc]).join(' · ') : 'متطابق',
        isShared: r.isShared,
        isEmpty: r.isEmpty,
        manualCorrection: r.manualCorrection ?? null,
      };
    });

  return {
    itemId,
    itemName: t.item.name,
    itemCode: t.item.dsan,
    itemRow,
    rows,
    hasEligiblePlan: !plan.skipReason,
    skipReason: plan.skipReason,
  };
}
