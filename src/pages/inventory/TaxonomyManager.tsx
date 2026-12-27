import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { fmtDateTime } from '../../lib/dateFormat';
import { useSearchParams } from 'react-router-dom';
import { displayItemCode } from '../../lib/importDisplay';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronLeft, Loader2, RotateCcw, Search, ShieldCheck } from 'lucide-react';
import {
  taxonomyApi, type MergePreview, type RelinkPreviewData, type InfoState, type Finding, type Operation, type RollRow, type TreeRow, type ReclassPreview,
} from '../../lib/api/taxonomyApi';
import { listWarehouses } from '../../lib/api/warehousesApi';
import { SearchSelect } from './taxonomy/SearchSelect';
import { InfoCard, BeforeAfterBox, stateBadge } from './taxonomy/InfoCard';
import { ConflictsTab } from './taxonomy/ConflictsTab';
import { ReconcileReviewTab } from './taxonomy/ReconcileReviewTab';
import { ImportAuditCorrectionTab } from './taxonomy/ImportAuditCorrectionTab';
import { useScreenState } from '../../lib/navState';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';
import { ColorSortSelect } from '../../components/cartela/ColorSortSelect';
import { notifyTaxonomyChanged } from '../../lib/api/fabricCategoriesApi';

type Tab = 'tree' | 'audit' | 'conflicts' | 'reconcile' | 'correction' | 'reclass' | 'log';
type TreeStageTab = 'FINISHED' | 'RAW' | 'UNSPECIFIED';
type Action =
  | { kind: 'edit-item'; itemId: string; name: string; code: string }
  | { kind: 'edit-color'; colorId: string; itemId: string; nameAr: string; code: string }
  | { kind: 'merge-item'; itemId: string; name: string }
  | { kind: 'merge-color'; colorId: string; itemId: string; name: string }
  | { kind: 'move-rolls'; itemId: string; colorId: string | null }
  | { kind: 'deactivate'; entity: 'item' | 'color'; id: string; name: string };

interface OperationChange {
  entity_type: string;
  entity_id: string;
  entity_name?: string | null;
  entity_code?: string | null;
  before_data?: Record<string, unknown> | null;
  after_data?: Record<string, unknown> | null;
}
interface OperationRollChange {
  rolls: number;
  before_item_id: string | null;
  before_item_name: string | null;
  before_item_code: string | null;
  after_item_id: string | null;
  after_item_name: string | null;
  after_item_code: string | null;
  before_color_id: string | null;
  before_color_name: string | null;
  before_color_code: string | null;
  after_color_id: string | null;
  after_color_name: string | null;
  after_color_code: string | null;
}
interface OperationRow extends Operation {
  user_id?: string | null;
  user_name?: string | null;
  changes?: OperationChange[] | null;
  roll_changes?: OperationRollChange[] | null;
  roll_count?: number | null;
}
interface BeforeAfterPair {
  context?: string;
  before: string;
  after: string;
}

const KIND_LABEL: Record<string, string> = {
  ITEM_SAME_NAME_CODE: 'خامتان متطابقتان (اسم+كود)', ITEM_SAME_NAME_DIFF_CODE: 'نفس الاسم بكود مختلف', ITEM_PREFIX_CODE: 'كودان متداخلان',
  ITEM_FORMAT_ONLY_CODE: 'اختلاف تنسيق الكود فقط', ITEM_SIMILAR_NAME: 'أسماء متقاربة', COLOR_MULTI_CODES: 'لون بعدة أكواد',
  CODE_MULTI_COLORS: 'كود لعدة ألوان', UNUSED_ITEM: 'خامة بلا أتواب', UNUSED_COLOR: 'لون بلا أتواب',
};
const OP_TYPE_LABEL: Record<string, string> = {
  EDIT_ITEM: 'تعديل خامة',
  EDIT_COLOR: 'تعديل لون',
  EDIT_CATEGORY: 'تعديل تصنيف',
  EDIT_CARTELA_COLOR: 'تعديل لون كارتيلة',
  MERGE_ITEM: 'دمج خامة',
  MERGE_COLOR: 'دمج لون',
  MERGE_CATEGORY: 'دمج تصنيف',
  RELINK: 'إعادة ربط أتواب',
  MOVE_ROLLS: 'نقل أتواب',
  TREE_EDIT_DETACH: 'عزل وتعديل لون مشترك',
  DECISION_COLOR: 'قرار تعارض لون',
  CONFLICT_DECISION: 'قرار تعارض',
  COLOR_TABLE: 'تحديث جدول الألوان',
  CORRECTION: 'تصحيح من تدقيق الاستيراد',
  BULK_CORRECTION: 'تصحيح جماعي للاستيراد',
  BULK_COLOR_CORRECTION: 'تصحيح جماعي للألوان',
  IMPORT_AUDIT_BULK_CORRECTION: 'تصحيح جماعي من تدقيق الاستيراد',
  MANUAL_EDIT: 'تعديل يدوي',
  SWAP_CODES: 'تبديل أكواد ألوان',
  ADOPT_CARTELA: 'اعتماد ألوان الكارتيلة',
  STAGE_RECLASS: 'إعادة تصنيف مرحلة',
  RECLASS_RAW_WAREHOUSE: 'إعادة تصنيف مستودع خام',
  RECLASS_RAW_WAREHOUSE_DONE: 'اكتمال إعادة تصنيف مستودع خام',
  CATEGORY_STAGE: 'تعيين مرحلة التصنيفات',
  CLASSIFY_FINISHED_DONE: 'اكتمال تصنيف خامات الجاهز',
  DELETE_TREE_NODE: 'حذف عقدة من الشجرة',
  CLEANUP_TAXONOMY: 'تنظيف شجرة التصنيفات',
  NEUTRALIZE_TECH_CODES: 'معالجة الأكواد التقنية',
};

const FIELD_LABELS: Record<string, string> = {
  name: 'الاسم',
  name_ar: 'اللون',
  name_tr: 'الاسم التركي',
  supplier_code: 'كود الخامة',
  design_no: 'الدسان',
  color_code: 'كود اللون',
  supplier_color_code: 'كود لون المورد',
  code: 'الكود',
  is_active: 'الحالة',
  fabric_stage: 'المرحلة',
};

function fmtFieldVal(key: string, val: unknown): string {
  if (key === 'is_active') return val === false ? 'معطّل' : 'فعّال';
  if (key === 'fabric_stage') return val === 'RAW' ? 'خام' : val === 'FINISHED' ? 'جاهز' : 'غير محدد';
  const s = String(val ?? '').trim();
  if (!s) return key.includes('code') ? 'بلا كود' : '—';
  return s;
}

function formatNameCode(name?: string | null, code?: string | null, emptyCodeLabel = 'بلا كود'): string {
  const n = String(name ?? '').trim();
  const c = String(code ?? '').trim();
  if (n && c) return `${n} (${c})`;
  if (n) return emptyCodeLabel ? `${n} (${emptyCodeLabel})` : n;
  if (c) return c;
  return '—';
}

function formatSnapshotPart(obj: unknown, fallbackName?: string | null): string {
  if (!obj || typeof obj !== 'object') return '—';
  const r = obj as Record<string, unknown>;
  const keys = Object.keys(r).filter((k) => k !== 'internal_code' && k !== 'category_id' && k !== 'fabric_color_id');
  const hasName = 'name_ar' in r || 'name' in r || 'item_name' in r;
  const hasCode = 'color_code' in r || 'supplier_code' in r || 'supplier_color_code' in r || 'code' in r;
  if (hasName || hasCode) {
    const name = String(r.name_ar ?? r.name ?? r.item_name ?? fallbackName ?? '').trim();
    const code = String(r.color_code ?? r.supplier_code ?? r.supplier_color_code ?? r.code ?? '').trim();
    const extraParts: string[] = [];
    if ('is_active' in r) extraParts.push(fmtFieldVal('is_active', r.is_active));
    if ('fabric_stage' in r) extraParts.push(fmtFieldVal('fabric_stage', r.fabric_stage));
    const base = name && code ? `${name} (${code})` : name ? (hasCode ? `${name} (بلا كود)` : name) : code || '—';
    return extraParts.length ? `${base} — ${extraParts.join(' · ')}` : base;
  }
  const parts = keys.map((k) => `${FIELD_LABELS[k] ?? k}: ${fmtFieldVal(k, r[k])}`);
  return parts.length ? parts.join(' · ') : '—';
}

function extractBeforeAfterPairs(op: OperationRow): BeforeAfterPair[] {
  const pairs: BeforeAfterPair[] = [];
  const changes = Array.isArray(op.changes) ? op.changes : [];
  for (const ch of changes) {
    const before = formatSnapshotPart(ch.before_data, ch.entity_name);
    const after = formatSnapshotPart(ch.after_data, ch.entity_name);
    if (before !== '—' || after !== '—') {
      const entityCtx = ch.entity_name && !before.includes(ch.entity_name) && !after.includes(ch.entity_name)
        ? formatNameCode(ch.entity_name, ch.entity_code, '')
        : undefined;
      pairs.push({ context: entityCtx && entityCtx !== '—' ? entityCtx : undefined, before, after });
    }
  }
  const rollChanges = Array.isArray(op.roll_changes) ? op.roll_changes : [];
  for (const rc of rollChanges) {
    const sameItem = rc.before_item_id && rc.before_item_id === rc.after_item_id;
    const sameColor = rc.before_color_id === rc.after_color_id;
    if (sameItem && !sameColor) {
      const itemCtx = formatNameCode(rc.before_item_name, rc.before_item_code, '');
      pairs.push({
        context: itemCtx !== '—' ? itemCtx : undefined,
        before: formatNameCode(rc.before_color_name, rc.before_color_code, 'بلا كود'),
        after: formatNameCode(rc.after_color_name, rc.after_color_code, 'بلا كود'),
      });
    } else if (!sameItem) {
      const bItem = formatNameCode(rc.before_item_name, rc.before_item_code, '');
      const aItem = formatNameCode(rc.after_item_name, rc.after_item_code, '');
      const bCol = !sameColor ? formatNameCode(rc.before_color_name, rc.before_color_code, 'بلا كود') : '';
      const aCol = !sameColor ? formatNameCode(rc.after_color_name, rc.after_color_code, 'بلا كود') : '';
      pairs.push({
        before: bCol && bCol !== '—' ? `${bItem} / ${bCol}` : bItem,
        after: aCol && aCol !== '—' ? `${aItem} / ${aCol}` : aItem,
      });
    }
  }
  if (pairs.length === 0) {
    const s = (op.summary ?? {}) as Record<string, unknown>;
    const cc = Array.isArray(s.cartelaChanges)
      ? (s.cartelaChanges as Array<{ before?: Record<string, unknown>; after?: Record<string, unknown> }>)
      : [];
    for (const c of cc) {
      const b = formatSnapshotPart(c.before);
      const a = formatSnapshotPart(c.after);
      if (b !== '—' || a !== '—') pairs.push({ before: b, after: a });
    }
    if (pairs.length === 0 && (s.before || s.after)) {
      const b = formatSnapshotPart(s.before);
      const a = formatSnapshotPart(s.after);
      if (b !== '—' || a !== '—') pairs.push({ before: b, after: a });
    }
  }
  return pairs;
}
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { renderTaxonomyTreeA4Html } from '../../lib/printing/renderTaxonomyTreeA4';
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const itemCode = (r: TreeRow) => displayItemCode(r.internal_code, r.supplier_code) || '—'; // الكود التجاري فقط؛ المعرّف التقني لا يُعرض

const PLAN_LABEL: Record<string, string> = {
  ALREADY_RAW: 'خام بالفعل — لا تغيير',
  SET_ITEM_STAGE: 'تعيين نوع الخامة «خام» (دون مس الأتواب)',
  MOVE_TO_EXISTING_RAW_TWIN: 'نقل أتواب المستودع إلى خامة «خام» موجودة',
  MOVE_TO_NEW_RAW_TWIN: 'إنشاء خامة «خام» مقابلة ونقل أتواب المستودع إليها',
};

export interface TaxonomyScope {
  branchName?: string | null;
  itemId?: string | null;
  itemIds?: string[];
  itemName?: string | null;
  designCode?: string | null;
  stage?: 'RAW' | 'FINISHED' | '';
  colorFilters?: Array<{ name?: string | null; code?: string | null }>;
  initialTab?: 'tree' | 'audit' | 'conflicts' | 'log';
  hideReconcileTab?: boolean;
  onMutated?: () => void;
}

const normScopeText = (v: string | null | undefined) => String(v ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const normScopeCode = (v: string | null | undefined) => String(v ?? '').normalize('NFKC').toUpperCase().replace(/\s+/g, '').trim();

export default function TaxonomyManager({ embedded = false, scope }: { embedded?: boolean; scope?: TaxonomyScope } = {}) {
  const [params] = useSearchParams();
  const [screenTab, setScreenTab] = useScreenState<Tab>('tab', 'tree');
  const [localTab, setLocalTab] = useState<Tab>(scope?.initialTab ?? 'tree');
  const tab = embedded ? localTab : screenTab;
  const setTab = embedded ? setLocalTab : setScreenTab;
  const urlItemId = !embedded ? params.get('itemId')?.trim() || '' : '';
  const urlQ = !embedded ? params.get('q')?.trim() || '' : '';
  const urlStage = !embedded ? params.get('stage')?.trim() || '' : '';
  // 03-C: فصل كامل بين شجرة الخام وشجرة الجاهز + تبويب غير محدد المرحلة عند وجود خامات بلا مرحلة
  const [stage, setStage] = useState<TreeStageTab>(() => {
    if (scope?.stage === 'RAW') return 'RAW';
    if (scope?.stage === 'FINISHED') return 'FINISHED';
    if (urlStage === 'RAW') return 'RAW';
    if (urlStage === 'UNSPECIFIED') return 'UNSPECIFIED';
    return 'FINISHED';
  });
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const [onlyScopedColor, setOnlyScopedColor] = useState<boolean>(Boolean(scope?.colorFilters?.length));
  const [onlyScopedAudit, setOnlyScopedAudit] = useState<boolean>(Boolean(scope?.itemId || scope?.itemIds?.length));
  const scopedIdsKey = scope?.itemId ? scope.itemId : (scope?.itemIds ?? []).join(',');
  const scopedItemIds = useMemo(() => (scopedIdsKey ? scopedIdsKey.split(',').filter(Boolean) : null), [scopedIdsKey]);
  const [useFullCompanyTree, setUseFullCompanyTree] = useState(false);
  const [rawWhs, setRawWhs] = useState<Array<{ id: string; name: string }>>([]);
  const [reclassWh, setReclassWh] = useState('');
  const [reclass, setReclass] = useState<ReclassPreview | null>(null);
  const [reclassReason, setReclassReason] = useState('');
  const canApplyReclass = true; // الخادم يتحقق من صلاحية الاعتماد
  const [allTree, setAllTree] = useState<TreeRow[]>([]);
  const [allTreeLoaded, setAllTreeLoaded] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [tree, setTree] = useState<TreeRow[]>([]);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [ops, setOps] = useState<OperationRow[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [rolls, setRolls] = useState<RollRow[] | null>(null);
  const [rollSel, setRollSel] = useState<Set<string>>(new Set());
  const [targetItem, setTargetItem] = useState('');
  const [targetColor, setTargetColor] = useState('');
  const [f1, setF1] = useState(''); const [f2, setF2] = useState(''); const [reason, setReason] = useState('');
  const [preview, setPreview] = useState('');
  const [mergePv, setMergePv] = useState<MergePreview | null>(null);
  const [relinkPv, setRelinkPv] = useState<RelinkPreviewData | null>(null);
  const [showHidden, setShowHidden] = useState(Boolean(scope)); // إظهار الفارغ/المدمج/المؤرشف (مفعّل تلقائياً عند التدقيق من المطابقة)
  const [allWhs, setAllWhs] = useState<Array<{ id: string; name: string }>>([]);
  const preselectedKey = useRef<string>('');
  const [dupSuggest, setDupSuggest] = useState<{ entity: 'item' | 'color'; sourceId: string; targetId: string; itemId?: string; text: string } | null>(null);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e) { const m = (e as Error).message || 'فشلت العملية'; setMsg({ ok: false, text: /403|forbidden|غير مصرح|صلاحية/i.test(m) ? `${m} — حسابك لا يملك صلاحيات «إدارة التصنيفات» (taxonomy.*). ادخل بحساب مدير النظام أو اطلب منحك الصلاحية من شاشة الصلاحيات.` : m }); } finally { setBusy(false); }
  };

  useEffect(() => {
    if (scopedItemIds && !useFullCompanyTree) return;
    let cancelled = false;
    void taxonomyApi.tree('ALL')
      .then((rows) => {
        if (cancelled) return;
        setAllTree(rows);
        setAllTreeLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setAllTreeLoaded(true);
      });
    return () => { cancelled = true; };
  }, [reloadTick, scopedItemIds, useFullCompanyTree]);

  const loadTree = useCallback((refreshAll = false) => guard(async () => {
    if (refreshAll) setReloadTick((n) => n + 1);
    if (scopedItemIds && !useFullCompanyTree) {
      const opts = { itemId: scopedItemIds.length === 1 ? scopedItemIds[0] : null, itemIds: scopedItemIds.length > 1 ? scopedItemIds : null, includeEmpty: true };
      const rows = await taxonomyApi.tree(stage === 'UNSPECIFIED' ? 'ALL' : stage, opts);
      setTree(stage === 'UNSPECIFIED' ? rows.filter((r) => !r.fabric_stage) : rows);
      return;
    }
    if (stage === 'UNSPECIFIED') {
      const rows = await taxonomyApi.tree('ALL');
      setAllTree(rows);
      setAllTreeLoaded(true);
      setTree(rows.filter((r) => !r.fabric_stage));
      return;
    }
    setTree(await taxonomyApi.tree(stage));
  }), [stage, scopedItemIds, useFullCompanyTree]);
  useEffect(() => { void loadTree(); }, [loadTree]);
  useEffect(() => {
    if (tab === 'log') void guard(async () => setOps((await taxonomyApi.operations()) as OperationRow[]));
    if (tab === 'conflicts' && !allWhs.length) void guard(async () => setAllWhs((await listWarehouses()).map((w) => ({ id: w.id, name: w.name }))));
    if (tab === 'audit') void guard(async () => setFindings((await taxonomyApi.audit()).findings));
    if (tab === 'reclass' && !rawWhs.length) void guard(async () => setRawWhs((await listWarehouses()).filter((w) => w.fabric_stage === 'RAW').map((w) => ({ id: w.id, name: w.name }))));
  }, [tab, stage]);

  const unspecifiedCount = useMemo(() => {
    const byItem = new Map<string, { rolls: number; active: boolean; merged: boolean }>();
    for (const r of allTree) {
      if (r.fabric_stage === 'RAW' || r.fabric_stage === 'FINISHED') continue;
      const cur = byItem.get(r.item_id) ?? { rolls: 0, active: r.item_active !== false, merged: Boolean(r.merged_into) };
      cur.rolls += r.rolls;
      byItem.set(r.item_id, cur);
    }
    let count = 0;
    for (const v of byItem.values()) {
      const isMerged = v.rolls === 0 && v.merged;
      const isArchived = !v.active;
      if (showHidden || (!isArchived && !isMerged)) count += 1;
    }
    return count;
  }, [allTree, showHidden]);

  useEffect(() => {
    if (allTreeLoaded && stage === 'UNSPECIFIED' && unspecifiedCount === 0 && !busy && !scopedItemIds?.length) {
      setStage('FINISHED');
    }
  }, [allTreeLoaded, stage, unspecifiedCount, busy, scopedItemIds]);

  // فتح مباشر من الشاشات الأخرى: ?itemId= و?q= يفتحان شجرة مرحلة الخامة تلقائياً (خام/جاهز/غير محدد)
  useEffect(() => {
    if (scopedItemIds?.length) {
      if (tree.length > 0 && preselectedKey.current !== `scoped:${scopedIdsKey}`) {
        preselectedKey.current = `scoped:${scopedIdsKey}`;
        setOpen(new Set(scopedItemIds));
      }
      return;
    }
    if (embedded || (!urlItemId && !urlQ) || !allTreeLoaded) return;
    const key = `${urlItemId}|${urlQ}|${urlStage}`;
    if (preselectedKey.current === key) return;
    preselectedKey.current = key;

    const stageOfRow = (r: TreeRow): TreeStageTab =>
      r.fabric_stage === 'RAW' ? 'RAW' : r.fabric_stage === 'FINISHED' ? 'FINISHED' : 'UNSPECIFIED';

    if (urlItemId) {
      const matched = allTree.filter((r) => r.item_id === urlItemId);
      if (matched.length > 0) {
        const row = matched[0];
        const targetStage = stageOfRow(row);
        const totalRolls = matched.reduce((s, x) => s + x.rolls, 0);
        if (row.item_active === false || (totalRolls === 0 && targetStage !== 'UNSPECIFIED')) {
          setShowHidden(true);
        }
        setStage(targetStage);
        setSearch(row.item_name);
        setOpen(new Set([urlItemId]));
      }
      return;
    }

    if (urlQ) {
      const ql = urlQ.toLowerCase();
      const grouped = new Map<string, { stage: TreeStageTab; active: boolean; merged: boolean; rolls: number; itemHit: boolean; colorHit: boolean }>();
      for (const r of allTree) {
        const cur = grouped.get(r.item_id) ?? {
          stage: stageOfRow(r),
          active: r.item_active !== false,
          merged: Boolean(r.merged_into),
          rolls: 0,
          itemHit: `${r.item_name} ${itemCode(r)}`.toLowerCase().includes(ql),
          colorHit: false,
        };
        cur.rolls += r.rolls;
        if (`${r.name_ar ?? ''} ${r.name_tr ?? ''} ${r.color_code ?? ''} ${r.supplier_color_code ?? ''}`.toLowerCase().includes(ql)) {
          cur.colorHit = true;
        }
        grouped.set(r.item_id, cur);
      }
      const matchedEntries = [...grouped.entries()].filter(([, v]) => v.itemHit || v.colorHit);
      const isVisibleDefault = (v: { stage: TreeStageTab; active: boolean; merged: boolean; rolls: number }) =>
        v.active && !(v.rolls === 0 && v.merged) && (v.rolls > 0 || v.stage === 'UNSPECIFIED');
      const visibleMatches = matchedEntries.filter(([, v]) => isVisibleDefault(v));
      const pool = visibleMatches.length > 0 ? visibleMatches : matchedEntries;
      const stagesPresent = new Set<TreeStageTab>(pool.map(([, v]) => v.stage));
      let chosenStage: TreeStageTab = stage;
      if (urlStage === 'RAW' && stagesPresent.has('RAW')) chosenStage = 'RAW';
      else if (urlStage === 'FINISHED' && stagesPresent.has('FINISHED')) chosenStage = 'FINISHED';
      else if (urlStage === 'UNSPECIFIED' && stagesPresent.has('UNSPECIFIED')) chosenStage = 'UNSPECIFIED';
      else if (stagesPresent.has('FINISHED')) chosenStage = 'FINISHED';
      else if (stagesPresent.has('RAW')) chosenStage = 'RAW';
      else if (stagesPresent.has('UNSPECIFIED')) chosenStage = 'UNSPECIFIED';

      const chosenMatches = pool.filter(([, v]) => v.stage === chosenStage);
      if (chosenMatches.length > 0 && !chosenMatches.some(([, v]) => isVisibleDefault(v))) {
        setShowHidden(true);
      }
      setStage(chosenStage);
      setSearch(urlQ);
      setOpen(new Set(chosenMatches.map(([id]) => id)));
    }
  }, [allTree, allTreeLoaded, tree.length, urlItemId, urlQ, urlStage, scopedItemIds, scopedIdsKey, embedded, stage]);

  const scopedColorMatch = useCallback((c: TreeRow) => {
    if (!scope?.colorFilters?.length || !onlyScopedColor) return true;
    const cn = normScopeText(c.name_ar || c.name_tr || '');
    const cc = normScopeCode(c.color_code || c.supplier_color_code || '');
    return scope.colorFilters.some((f) => {
      const fn = normScopeText(f.name);
      const fc = normScopeCode(f.code);
      return (fn && cn === fn) || (fc && cc === fc);
    });
  }, [scope?.colorFilters, onlyScopedColor]);

  const items = useMemo(() => {
    const m = new Map<string, { row: TreeRow; colors: TreeRow[]; colorByKey: Map<string, TreeRow>; totalColors: number; rolls: number; meters: number; kg: number; reserved: number; state: InfoState }>();
    for (const r of tree) {
      const g = m.get(r.item_id) ?? { row: r, colors: [], colorByKey: new Map<string, TreeRow>(), totalColors: 0, rolls: 0, meters: 0, kg: 0, reserved: 0, state: 'ACTIVE' as InfoState };
      if (r.color_id || r.source === 'CATEGORY' || r.category_l3_id) {
        const code = (r.color_code || r.supplier_color_code || '').trim().toLowerCase();
        const nameNorm = (r.name_ar || r.name_tr || '').trim().toLowerCase();
        const mergeKey = !code && nameNorm ? `nocode:${nameNorm}` : `id:${r.color_id ?? r.category_l4_id ?? r.category_l3_id ?? code}`;
        const existing = g.colorByKey.get(mergeKey);
        if (existing) {
          existing.rolls += r.rolls;
          existing.meters += r.meters;
          existing.kg += r.kg;
          existing.reserved = (existing.reserved ?? 0) + (r.reserved ?? 0);
        } else {
          const clone = { ...r };
          g.colorByKey.set(mergeKey, clone);
          g.totalColors += 1;
          if (scopedColorMatch(clone)) g.colors.push(clone);
        }
      }
      g.rolls += r.rolls; g.meters += r.meters; g.kg += r.kg; g.reserved += r.reserved ?? 0;
      m.set(r.item_id, g);
    }
    for (const g of m.values()) {
      g.state = g.rolls === 0 && g.row.merged_into ? 'MERGED' : g.row.item_active === false ? 'ARCHIVED' : g.rolls === 0 ? 'EMPTY' : 'ACTIVE';
      g.colors = sortColorEntries(
        g.colors,
        (c) => c.color_code || c.supplier_color_code || '',
        (c) => c.name_ar || c.name_tr || '',
        colorSort,
        (c) => c.color_id || c.category_l4_id || c.category_l3_id || '',
      );
    }
    const q = search.trim().toLowerCase();
    return [...m.values()].filter((g) => (
      showHidden
      || Boolean(scopedItemIds?.length)
      || g.state === 'ACTIVE'
      || (stage === 'UNSPECIFIED' && g.state === 'EMPTY')
    ) && (!q || `${g.row.item_name} ${itemCode(g.row)}`.toLowerCase().includes(q)
      || g.colors.some((c) => `${c.name_ar ?? ''} ${c.name_tr ?? ''} ${c.color_code ?? ''} ${c.supplier_color_code ?? ''}`.toLowerCase().includes(q))));
  }, [tree, search, showHidden, colorSort, scopedColorMatch, scopedItemIds, stage]);
  const stageLabelAr = stage === 'RAW' ? 'شجرة الخام' : stage === 'UNSPECIFIED' ? 'غير محدد المرحلة' : 'شجرة الجاهز';
  const searchPathResults = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    const out: Array<{ key: string; itemId: string; parts: string[]; rolls: number; isColor: boolean }> = [];
    for (const g of items) {
      const code = itemCode(g.row);
      const itemHit = `${g.row.item_name} ${code}`.toLowerCase().includes(q);
      const matchingColors = g.colors.filter((c) =>
        `${c.name_ar ?? ''} ${c.name_tr ?? ''} ${c.color_code ?? ''} ${c.supplier_color_code ?? ''}`.toLowerCase().includes(q),
      );
      if (matchingColors.length > 0) {
        for (const c of matchingColors.slice(0, 8)) {
          const cCode = (c.color_code || c.supplier_color_code || '').trim();
          const cName = c.name_ar || c.name_tr || '—';
          const codeLabel = cCode || (stage === 'RAW' ? 'بلا كود (خام)' : 'بلا كود');
          out.push({
            key: `${g.row.item_id}:${c.color_id ?? cCode ?? cName}`,
            itemId: g.row.item_id,
            parts: [stageLabelAr, g.row.item_name, code, `${cName} (${codeLabel})`],
            rolls: c.rolls,
            isColor: true,
          });
        }
      } else if (itemHit) {
        out.push({
          key: g.row.item_id,
          itemId: g.row.item_id,
          parts: [stageLabelAr, g.row.item_name, code],
          rolls: g.rolls,
          isColor: false,
        });
      }
      if (out.length >= 25) break;
    }
    return out;
  }, [items, search, stage, stageLabelAr]);
  useEffect(() => {
    if (!search.trim()) return;
    setOpen((prev) => {
      const next = new Set(prev);
      for (const g of items) next.add(g.row.item_id);
      return next;
    });
  }, [search, items]);
  const exportTreeExcel = () => guard(async () => { await exportTreePdf(true); });
  const exportTreePdf = (excel = false) => guard(async () => {
    const stageLabel = stage === 'RAW' ? 'الخام' : stage === 'UNSPECIFIED' ? 'غير محدد المرحلة' : 'الجاهز';
    const stLabel: Record<string, string> = { ACTIVE: 'فعّالة', EMPTY: 'فارغة', MERGED: 'مدمجة', ARCHIVED: 'مؤرشفة' };
    const html = renderTaxonomyTreeA4Html({
      withColors: true,
      filterLabel: `النوع: ${stageLabel}${search.trim() ? ` — بحث: ${search.trim()}` : ''}${showHidden ? ' — مع الفارغة والمدمجة والمؤرشفة' : ''}`,
      items: items.map((g) => ({ name: g.row.item_name, code: itemCode(g.row), stage: g.row.fabric_stage === 'RAW' ? 'خام' : g.row.fabric_stage === 'FINISHED' ? 'جاهز' : 'غير محدد', state: stLabel[g.state] ?? g.state,
        rolls: g.rolls, meters: g.meters, kg: g.kg, reserved: g.reserved,
        colors: g.colors.map((c) => ({ name: c.name_ar || c.name_tr || '', code: c.color_code || c.supplier_color_code || '', rolls: c.rolls, meters: c.meters, kg: c.kg, reserved: c.reserved ?? 0 })) })),
    });
    if (excel === true) exportHtmlToExcel(html, 'شجرة_تصنيفات_الخامات', 'الشجرة');
    else await exportPrintHtmlToPdf(html, 'شجرة_تصنيفات_الخامات');
  });
  const hiddenCount = useMemo(() => {
    const byItem = new Map<string, { rolls: number; active: boolean; merged: boolean }>();
    for (const r of tree) {
      const cur = byItem.get(r.item_id) ?? { rolls: 0, active: r.item_active !== false, merged: Boolean(r.merged_into) };
      cur.rolls += r.rolls;
      byItem.set(r.item_id, cur);
    }
    let hidden = 0;
    for (const v of byItem.values()) {
      const visible = stage === 'UNSPECIFIED'
        ? v.active && !(v.rolls === 0 && v.merged)
        : v.rolls > 0 && v.active;
      if (!visible) hidden += 1;
    }
    return hidden;
  }, [tree, stage]);

  const itemName = (id: string) => tree.find((r) => r.item_id === id)?.item_name ?? allTree.find((r) => r.item_id === id)?.item_name ?? id.slice(0, 8);
  const targetPoolRows = stage === 'UNSPECIFIED' && allTree.length > 0 ? allTree : tree;
  const allItems = useMemo(() => [...new Map(targetPoolRows.map((r) => [r.item_id, r])).values()], [targetPoolRows]);
  const liveItem = useMemo(() => {
    const live = new Set(targetPoolRows.filter((r) => r.rolls > 0 && r.item_active !== false).map((r) => r.item_id));
    return (id: string) => live.has(id);
  }, [targetPoolRows]);
  const itemOptions = useMemo(() => {
    const src = action && 'itemId' in action ? action.itemId : '';
    const excludeSrc = action?.kind === 'merge-item' || (action?.kind === 'move-rolls' && !action.colorId);
    return allItems.filter((r) =>
      (!excludeSrc || r.item_id !== src)
      && (stage === 'UNSPECIFIED' || !r.fabric_stage || r.fabric_stage === stage)
      && (showHidden || liveItem(r.item_id) || (stage === 'UNSPECIFIED' && r.item_active !== false)),
    ).map((r) => ({
      value: r.item_id,
      label: `${r.item_name} / ${itemCode(r)}`,
      hint: `${r.fabric_stage === 'RAW' ? 'خام' : r.fabric_stage === 'FINISHED' ? 'جاهز' : 'غير محدد'}${liveItem(r.item_id) ? '' : ' (فارغة/غير فعّالة)'}`,
    }));
  }, [allItems, action, showHidden, liveItem, stage]);
  const colorsOfTarget = useMemo(() => sortColorEntries(targetPoolRows.filter((r) => r.item_id === targetItem && r.color_id), (c) => c.color_code || c.supplier_color_code || '', (c) => c.name_ar || c.name_tr || '', colorSort, (c) => c.color_id), [targetPoolRows, targetItem, colorSort]);

  const startAction = (a: Action) => {
    setAction(a); setReason(''); setPreview(''); setMergePv(null); setRelinkPv(null); setTargetItem(''); setTargetColor(''); setRolls(null); setRollSel(new Set());
    if (a.kind === 'edit-item') { setF1(a.name); setF2(a.code); }
    if (a.kind === 'edit-color') { setF1(a.nameAr); setF2(a.code); }
    setDupSuggest(null);
    if (a.kind === 'move-rolls') void guard(async () => setRolls(await taxonomyApi.rolls(a.itemId, a.colorId)));
  };

  const run = () => guard(async () => {
    if (!action) return;
    if (reason.trim().length < 3) throw new Error('اكتب سبب العملية');
    let savedMsg: { ok: boolean; text: string } | null = null;
    if (action.kind === 'edit-item' || action.kind === 'edit-color') {
      if (!f1.trim()) throw new Error(action.kind === 'edit-item' ? 'اكتب اسم الخامة' : 'اكتب اسم اللون');
      try {
        if (action.kind === 'edit-item') {
          await taxonomyApi.edit('item', action.itemId, { name: f1.trim(), supplier_code: f2.trim() || null }, reason);
          savedMsg = { ok: true, text: 'تم تعديل الخامة بنجاح.' };
        } else {
          const r = await taxonomyApi.edit('color', action.colorId, { name_ar: f1.trim(), color_code: f2.trim() || null }, reason, { withinItemId: action.itemId });
          const iso = Boolean(r?.summary?.isolatedItemId);
          const detached = Number(r?.summary?.detachedRolls ?? 0);
          const cartelaCnt = Number(r?.summary?.cartelaColorsUpdated ?? 0);
          savedMsg = {
            ok: true,
            text: iso
              ? `تم عزل اللون وتعديله للخامة «${itemName(action.itemId)}» فقط (${detached} توب${cartelaCnt > 0 ? `، ${cartelaCnt} لون كارتيلة` : ''}) — بقيت الخامات الأخرى والباركودات المطبوعة دون تغيير.`
              : 'تم تعديل اللون بنجاح (بقيت الباركودات المطبوعة دون تغيير).',
          };
        }
      } catch (e) {
        const body = (e as { body?: { code?: string; duplicateId?: string } }).body;
        if (body?.code === 'DUPLICATE' && body.duplicateId) {
          setDupSuggest(action.kind === 'edit-item'
            ? { entity: 'item', sourceId: action.itemId, targetId: body.duplicateId, text: `الخامة «${f1.trim()} / ${f2.trim()}» موجودة مسبقاً. هل تدمج «${action.name}» فيها بدل إنشاء نسخة ثانية؟` }
            : { entity: 'color', sourceId: action.colorId, targetId: body.duplicateId, itemId: action.itemId, text: `اللون «${f1.trim()} / ${f2.trim()}» موجود مسبقاً. هل تدمج «${action.nameAr}» فيه (داخل هذه الخامة) بدل إنشاء نسخة ثانية؟` });
          return;
        }
        throw e;
      }
    }
    if (action.kind === 'deactivate') await taxonomyApi.edit(action.entity, action.id, { is_active: false }, reason);
    else if (action.kind === 'merge-item') {
      if (!targetItem) throw new Error('اختر الخامة الهدف');
      const r = await taxonomyApi.merge('item', action.itemId, targetItem, reason);
      savedMsg = { ok: true, text: `تم الدمج: ${r.summary.movedRolls} توب${r.summary.deactivatedSource ? ' — وعُطّلت الخامة المصدر' : ''}` };
    } else if (action.kind === 'merge-color') {
      if (!targetColor && !f2.trim()) throw new Error('اختر الكود البديل أو اكتب كوداً جديداً');
      if (targetColor) {
        const r = await taxonomyApi.merge('color', action.colorId, targetColor, reason, action.itemId);
        savedMsg = { ok: true, text: `نُقل ${r.summary.movedRolls} توب إلى الكود البديل${r.summary.deactivatedSource ? ' وعُطّل الكود الزائد' : ''}` };
      } else {
        const r = await taxonomyApi.applyDecision(action.itemId, [action.colorId], { name: action.name, code: f2.trim() }, reason);
        savedMsg = { ok: true, text: `نُقل ${r.summary.rolls} توب إلى الكود الجديد «${f2.trim()}»` };
      }
    } else if (action.kind === 'move-rolls') {
      if (!targetItem || rollSel.size === 0) throw new Error('اختر الأتواب والخامة الهدف');
      await taxonomyApi.relink([...rollSel], targetItem, targetColor || null, reason);
      savedMsg = { ok: true, text: `تم نقل ${rollSel.size} توب (لم تتغير الكميات ولا الباركود)` };
    }
    setAction(null);
    notifyTaxonomyChanged();
    scope?.onMutated?.();
    await loadTree(true);
    if (savedMsg) setMsg(savedMsg);
  });

  const doMergePreview = () => guard(async () => {
    setMergePv(null); setRelinkPv(null);
    if (action?.kind === 'merge-item') {
      if (!targetItem) throw new Error('اختر الخامة الهدف أولاً');
      setMergePv(await taxonomyApi.previewMerge('item', action.itemId, targetItem));
    } else if (action?.kind === 'merge-color') {
      if (!targetColor) throw new Error('اختر الكود البديل أولاً');
      setMergePv(await taxonomyApi.previewMerge('color', action.colorId, targetColor, action.itemId));
    }
  });

  const doPreview = () => guard(async () => {
    if (action?.kind !== 'move-rolls' || !targetItem || rollSel.size === 0) throw new Error('اختر الخامة الهدف وأتواباً أولاً');
    setRelinkPv(await taxonomyApi.previewRelink([...rollSel], targetItem, targetColor || null));
  });

  const Btn = (p: { onClick: () => void; children: React.ReactNode; danger?: boolean }) => (
    <button type="button" onClick={p.onClick} disabled={busy}
      className={`rounded border px-2 py-0.5 text-xs ${p.danger ? 'border-red-300 text-red-700' : 'border-slate-300 text-slate-700'} hover:bg-slate-50 disabled:opacity-50`}>{p.children}</button>
  );

  return (
    <div className={embedded ? 'relative h-full space-y-3 overflow-y-auto p-3' : 'space-y-4 p-4'} dir="rtl" data-testid={embedded ? 'taxonomy-manager-embedded' : 'taxonomy-manager-page'}>
      {scope && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-950" data-testid="taxonomy-scope-banner">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {scope.branchName && <span>الفرع: <b>{scope.branchName}</b></span>}
              <span>الخامة: <b>{scope.itemName || '—'}</b></span>
              <span>الدسان: <b dir="ltr">{scope.designCode || '—'}</b></span>
              <span>المرحلة: <b>{scope.stage === 'RAW' ? 'خام' : scope.stage === 'FINISHED' ? 'جاهز' : 'الكل'}</b></span>
              {scopedItemIds?.length === 1 && <span className="font-mono text-[11px] text-indigo-700" dir="ltr">ID: {scopedItemIds[0].slice(0, 8)}</span>}
              {scopedItemIds && scopedItemIds.length > 1 && <span className="rounded bg-amber-100 px-1.5 py-0.5 font-bold text-amber-900">{scopedItemIds.length} أصناف مطابقة — لا تُدمج تلقائياً</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {scope.colorFilters?.length ? (
                <button type="button" onClick={() => setOnlyScopedColor((v) => !v)} className="rounded border border-indigo-300 bg-white px-2 py-0.5 font-bold text-indigo-800 hover:bg-indigo-100" data-testid="toggle-scoped-color">
                  {onlyScopedColor ? 'إظهار كل ألوان الخامة' : 'العودة للون المحدد وطرف التعارض'}
                </button>
              ) : null}
              {scopedItemIds?.length ? (
                <button type="button" onClick={() => setUseFullCompanyTree((v) => !v)} className="rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-700 hover:bg-slate-100">
                  {useFullCompanyTree ? 'تقييد بالخامة الحالية فقط' : 'عرض كل خامات الفرع'}
                </button>
              ) : null}
            </div>
          </div>
          {scope.colorFilters?.length && onlyScopedColor ? (
            <p className="mt-1 text-[11px] text-indigo-800">
              نطاق اللون: <b>{scope.colorFilters.map((f) => [f.name, f.code].filter(Boolean).join(' ')).filter((v, i, a) => a.indexOf(v) === i).join(' · ')}</b> — يُعرض طرفا التعارض معاً بما في ذلك التعريفات الفارغة (0 توب)؛ الربط بمعرّف الخامة الفعلي لمنع اختلاط الدسانات المشتركة.
            </p>
          ) : (
            <p className="mt-1 text-[11px] text-indigo-800">التقييد يتم بمعرّف الخامة الفعلي فقط (لا بالاسم أو الدسان وحدهما)، مع إظهار التعريفات الفارغة (0 توب) والمتعارضة معاً.</p>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-xl font-black text-[#242333]">إدارة تصنيفات الخامات والألوان</h1>
          <p className="mt-0.5 text-xs sm:text-sm text-slate-500">
            الهرمية: اسم الخامة ← كود الخامة ← اسم اللون ← كود اللون. كل العمليات تعيد الربط فقط وتُسجَّل وقابلة للتراجع.
          </p>
        </div>
        <div
          data-testid="barcode-protection-badge"
          className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[11px] font-bold text-emerald-800"
        >
          <ShieldCheck className="h-4 w-4 shrink-0" />
          <span>الباركودات التاريخية محمية — لا تعديل ولا إعادة ترقيم</span>
        </div>
      </div>

      {/* 03-C: فصل كامل بين شجرة الجاهز وشجرة الخام + تبويب غير محدد المرحلة عند وجودها */}
      <div className="inline-flex max-w-full flex-wrap gap-1 rounded-xl border border-[#E5E3EB] bg-white p-1 shadow-xs" role="tablist" aria-label="نوع الشجرة" data-testid="taxonomy-stage-tabs">
        <button
          type="button"
          role="tab"
          aria-selected={stage === 'FINISHED'}
          data-testid="taxonomy-stage-finished"
          onClick={() => { setStage('FINISHED'); setAction(null); }}
          className={`rounded-lg px-3.5 py-1.5 text-xs sm:text-sm font-bold transition ${
            stage === 'FINISHED'
              ? 'bg-[#54349A] text-white shadow-xs'
              : 'text-slate-600 hover:bg-[#F8F8FA] hover:text-[#242333]'
          }`}
        >
          شجرة الجاهز (FINISHED)
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={stage === 'RAW'}
          data-testid="taxonomy-stage-raw"
          onClick={() => { setStage('RAW'); setAction(null); }}
          className={`rounded-lg px-3.5 py-1.5 text-xs sm:text-sm font-bold transition ${
            stage === 'RAW'
              ? 'bg-amber-700 text-white shadow-xs'
              : 'text-slate-600 hover:bg-[#F8F8FA] hover:text-[#242333]'
          }`}
        >
          شجرة الخام (RAW)
        </button>
        {unspecifiedCount > 0 && (
          <button
            type="button"
            role="tab"
            aria-selected={stage === 'UNSPECIFIED'}
            data-testid="taxonomy-stage-unspecified"
            onClick={() => { setStage('UNSPECIFIED'); setAction(null); }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs sm:text-sm font-bold transition ${
              stage === 'UNSPECIFIED'
                ? 'bg-slate-800 text-white shadow-xs'
                : 'text-slate-700 hover:bg-[#F8F8FA] hover:text-[#242333]'
            }`}
          >
            <span>غير محدد المرحلة</span>
            <span
              data-testid="taxonomy-stage-unspecified-count"
              className={`rounded-full px-1.5 py-0.5 text-[11px] font-bold tabular-nums ${
                stage === 'UNSPECIFIED' ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
              }`}
            >
              <bdi dir="ltr">{unspecifiedCount}</bdi>
            </span>
          </button>
        )}
      </div>

      {stage === 'RAW' && (
        <div
          data-testid="raw-no-fake-code-banner"
          className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs font-medium text-amber-900"
        >
          قماش خام: شجرة الخام معزولة تماماً عن الجاهز، ولا يُختلَق كود لون تلقائياً للألوان الخام غير المكوَّدة.
        </div>
      )}

      {stage === 'UNSPECIFIED' && (
        <div
          data-testid="unspecified-stage-banner"
          className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700"
        >
          خامات بلا مرحلة محددة (تشمل ما لا أتواب له): يمكنك مراجعتها أو تعديلها أو تعطيل الفارغ منها دون مس الباركودات التاريخية.
        </div>
      )}

      <div className="flex gap-1 overflow-x-auto border-b border-[#E5E3EB]">
        {([
          ['tree', 'الشجرة'],
          ['audit', 'تدقيق التصنيفات'],
          ['conflicts', 'قرارات التعارض'],
          ['reconcile', 'مراجعة التعارض/المخزون'],
          ['correction', 'تصحيح الاستيراد'],
          ['reclass', 'إعادة تصنيف مستودع خام'],
          ['log', 'سجل قبل / بعد'],
        ] as const)
          .filter(([k]) => !(scope?.hideReconcileTab && k === 'reconcile'))
          .map(([k, l]) => (
            <button
              key={k}
              type="button"
              onClick={() => setTab(k)}
              className={`shrink-0 whitespace-nowrap px-3 py-2 text-xs sm:text-sm transition ${
                tab === k
                  ? 'border-b-2 border-[#54349A] font-bold text-[#54349A]'
                  : 'text-slate-500 hover:text-[#242333]'
              }`}
            >
              {l}
            </button>
          ))}
        {busy && <Loader2 className="mt-2 h-4 w-4 shrink-0 animate-spin text-[#54349A]" />}
      </div>
      {msg && (
        <div className={`${embedded ? 'sticky bottom-2 z-50 mr-auto' : 'fixed bottom-4 left-4 z-50'} max-w-md rounded border p-2 text-sm shadow-lg ${msg.ok ? 'border-green-300 bg-green-50 text-green-800' : 'border-red-300 bg-red-50 text-red-800'}`}>
          {msg.text} <button type="button" className="mr-2 underline" onClick={() => setMsg(null)}>إغلاق</button>
        </div>
      )}

      {dupSuggest && (
        <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
          <div>{dupSuggest.text}</div>
          <div className="flex gap-2">
            <Btn onClick={() => void guard(async () => {
              const r = await taxonomyApi.merge(dupSuggest.entity, dupSuggest.sourceId, dupSuggest.targetId, reason || 'دمج بعد اكتشاف تعريف مطابق', dupSuggest.itemId);
              setMsg({ ok: true, text: `تم الدمج: ${r.summary.movedRolls} توب` });
              setDupSuggest(null); setAction(null); notifyTaxonomyChanged(); scope?.onMutated?.(); await loadTree(true);
            })}>دمج في الموجود</Btn>
            <Btn onClick={() => setDupSuggest(null)}>تجاهل</Btn>
          </div>
        </div>
      )}

      {action && (
        <div className={`${embedded ? 'sticky inset-x-0 bottom-0 z-40' : 'fixed inset-x-0 bottom-0 z-40'} max-h-[70vh] space-y-2 overflow-auto border-t-2 border-[#54349A] bg-white p-4 text-sm shadow-2xl`}>
          <div className="font-bold text-[#242333]">{{ 'edit-item': 'تعديل خامة', 'edit-color': 'تعديل لون', 'merge-item': `دمج الخامة «${(action as { name?: string }).name}» في خامة أخرى`, 'merge-color': `حذف/استبدال كود اللون «${(action as { name?: string }).name}» — تُنقل كل أتواب هذا الكود إلى الكود البديل ثم يُعطَّل الكود الزائد`, 'move-rolls': 'نقل أتواب مختارة', deactivate: `تعطيل «${(action as { name?: string }).name}» (غير مستخدم)` }[action.kind]}</div>
          {(action.kind === 'edit-item' || action.kind === 'edit-color') && (() => {
            const targetRow = items.find((g) => g.row.item_id === action.itemId);
            const affectedRolls = action.kind === 'edit-item'
              ? targetRow?.rolls ?? 0
              : targetRow?.colors.find((c) => c.color_id === action.colorId)?.rolls ?? 0;
            const isRawItem = stage === 'RAW' || targetRow?.row.fabric_stage === 'RAW';
            const beforeName = action.kind === 'edit-item' ? action.name : action.nameAr;
            const beforeCode = action.code || (isRawItem && action.kind === 'edit-color' ? 'بلا كود (خام)' : '—');
            const afterCode = f2.trim() || (isRawItem && action.kind === 'edit-color' ? 'بلا كود (خام)' : '—');
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-2">
                  <input className="rounded-lg border border-[#E5E3EB] px-3 py-1.5 text-sm" value={f1} onChange={(e) => setF1(e.target.value)} placeholder="الاسم" />
                  <input
                    className="rounded-lg border border-[#E5E3EB] px-3 py-1.5 text-sm font-mono"
                    dir="ltr"
                    value={f2}
                    onChange={(e) => setF2(e.target.value)}
                    placeholder={isRawItem && action.kind === 'edit-color' ? 'اتركه فارغاً للخام بلا كود' : 'الكود التجاري'}
                  />
                </div>
                {isRawItem && action.kind === 'edit-color' && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900">
                    قماش خام: لا يُختلَق كود لون تلقائياً — اترك خانة الكود فارغة إن لم يكن للون كود معتمد.
                  </div>
                )}
                <div data-testid="edit-impact-preview" className="rounded-lg border border-[#54349A]/25 bg-[#F8F8FA] p-2.5 text-xs space-y-1">
                  <div className="font-bold text-[#54349A]">معاينة الأثر قبل الحفظ (قبل ← بعد)</div>
                  <div className="flex flex-wrap items-center gap-2 tabular-nums">
                    <span className="rounded border border-[#E5E3EB] bg-white px-2 py-0.5 text-slate-600">
                      قبل: <b>{beforeName || '—'}</b> (<bdi dir="ltr">{beforeCode}</bdi>)
                    </span>
                    <span className="font-bold text-[#54349A]">←</span>
                    <span className="rounded border border-[#54349A]/30 bg-[#54349A]/[0.06] px-2 py-0.5 text-[#242333]">
                      بعد: <b>{f1.trim() || '—'}</b> (<bdi dir="ltr">{afterCode}</bdi>)
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-600">
                    الأتواب المتأثرة: <b className="text-[#242333]"><bdi dir="ltr">{affectedRolls}</bdi> توب</b> · الباركودات التاريخية والكميات والتكلفة تبقى كما هي دون تغيير.
                  </div>
                </div>
                {action.kind === 'edit-color' && (
                  <div className="text-xs text-[#54349A]" data-testid="edit-color-isolation-note">
                    سيُطبَّق التعديل على الخامة «<b>{itemName(action.itemId)}</b>» فقط؛ إن كان اللون مشتركاً مع خامات أخرى يُفصل تلقائياً لها وحدها مع حفظ الباركودات المطبوعة وبقية الخامات دون تغيير.
                  </div>
                )}
              </div>
            );
          })()}
          {(action.kind === 'merge-item' || action.kind === 'move-rolls') && (
            <div className="flex flex-wrap items-center gap-2">
              <SearchSelect options={itemOptions} value={targetItem} placeholder="ابحث عن الخامة الهدف بالاسم أو الكود…"
                onChange={(v) => { setTargetItem(v); setTargetColor(''); setMergePv(null); setRelinkPv(null); }} />
              <label className="text-xs"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> إظهار الفارغة/المدمجة/المؤرشفة</label>
            </div>
          )}
          {action.kind === 'merge-item' && <div className="text-amber-700">إن اختلف الكود التجاري بين الخامتين (مثل 1300 و 261300) تحقق جيداً: لا يتم أي دمج تلقائي.</div>}
          {action.kind === 'move-rolls' && targetItem && (
            <SearchSelect className="w-72" emptyLabel="— إبقاء لون كل توب —" placeholder="ابحث عن لون الهدف (اسم/كود) أو اتركه…" value={targetColor}
              options={[...new Map(colorsOfTarget.map((c) => [c.color_id, c])).values()].map((c) => ({ value: c.color_id!, label: `${c.name_ar || c.name_tr || ''} / ${c.color_code || c.supplier_color_code || ''}` }))}
              onChange={(v) => { setTargetColor(v); setRelinkPv(null); }} />
          )}
          {action.kind === 'merge-color' && (
            <SearchSelect className="w-72" placeholder="ابحث عن الكود/اللون البديل الموجود…" value={targetColor}
              options={sortColorEntries(tree.filter((c) => c.item_id === action.itemId && c.color_id && c.color_id !== action.colorId && (showHidden || Boolean(scope) || c.rolls > 0)), (c) => c.color_code || c.supplier_color_code || '', (c) => c.name_ar || c.name_tr || '', colorSort, (c) => c.color_id)
                .map((c) => ({ value: c.color_id!, label: `${c.name_ar || c.name_tr || ''} / ${c.color_code || c.supplier_color_code || ''}`, hint: c.rolls > 0 ? `${c.rolls} توب` : '0 توب — تعريف فارغ' }))}
              onChange={(v) => { setTargetColor(v); setMergePv(null); }} />
          )}
          {action.kind === 'merge-color' && <input className="rounded border px-2 py-1" value={f2} onChange={(e) => setF2(e.target.value)} placeholder="أو كود جديد للاستبدال" />}
          {action.kind === 'move-rolls' && rolls && (
            <div className="max-h-48 overflow-auto rounded border bg-white">
              <label className="block border-b px-2 py-1"><input type="checkbox" checked={rollSel.size === rolls.length} onChange={(e) => setRollSel(e.target.checked ? new Set(rolls.map((r) => r.id)) : new Set())} /> الكل ({rolls.length})</label>
              {rolls.map((r) => (
                <label key={r.id} className="flex gap-3 px-2 py-0.5"><input type="checkbox" checked={rollSel.has(r.id)} onChange={(e) => { const n = new Set(rollSel); if (e.target.checked) n.add(r.id); else n.delete(r.id); setRollSel(n); }} />
                  <span className="w-40">{r.barcode}</span><span>{fmt(Number(r.length_m))} م</span><span>{r.status}</span><span>{r.lot_no}</span></label>
              ))}
            </div>
          )}
          {(action.kind === 'merge-item' || action.kind === 'move-rolls' || action.kind === 'merge-color') && (
            <div className="flex flex-wrap gap-2">
              <InfoCard title="المصدر" itemId={action.itemId} colorId={action.kind === 'merge-color' ? action.colorId : action.kind === 'move-rolls' ? action.colorId : null} />
              {action.kind === 'merge-color' && targetColor && <InfoCard title="الهدف" itemId={action.itemId} colorId={targetColor} />}
              {action.kind !== 'merge-color' && targetItem && <InfoCard title="الهدف" itemId={targetItem} colorId={action.kind === 'move-rolls' ? targetColor || null : null} />}
            </div>
          )}
          {mergePv && (
            <div className="space-y-1 rounded bg-blue-50 p-2 text-blue-900">
              <div className="flex flex-wrap gap-2">{mergePv.source && <BeforeAfterBox title="المصدر" v={mergePv.source} />}{mergePv.target && <BeforeAfterBox title="الهدف" v={mergePv.target} />}</div>
              <div>سيُنقل {mergePv.rolls} توب — {fmt(mergePv.meters)} م — {fmt(mergePv.kg)} كغ (المتبقي في المصدر: 0؛ يصبح «مدمج» ولا يُحذف).</div>
              {mergePv.unifiedColors.length > 0 && <div>ألوان تُوحَّد مع الموجود بالهدف: {mergePv.unifiedColors.join('، ')}</div>}
              {mergePv.addedColors.length > 0 && <div>ألوان/أكواد تُضاف للهدف: {mergePv.addedColors.join('، ')}</div>}
              {mergePv.conflict ? <div className="font-semibold text-red-700">⚠ تعارض جديد: {mergePv.conflict}</div> : <div>لا تعارض جديد.</div>}
              <div className="text-xs text-slate-600">الباركودات والكميات والتكاليف والمستودعات والحجوزات تبقى كما هي.</div>
            </div>
          )}
          {relinkPv && (
            <div className="space-y-1 rounded bg-blue-50 p-2 text-blue-900">
              <div className="flex flex-wrap gap-2">
                {relinkPv.sources?.map((x) => <BeforeAfterBox key={x.before.id} title={`المصدر (نُقل ${x.moved})`} v={x} />)}
                {relinkPv.target && <BeforeAfterBox title="الهدف" v={relinkPv.target} />}
              </div>
              <div>سيُنقل {relinkPv.rolls} توب — {fmt(relinkPv.meters)} م — {fmt(relinkPv.kg)} كغ ({relinkPv.alreadyCorrect} مرتبط مسبقاً). النقل الجزئي يُبقي المصدر ظاهراً بالمتبقي فقط.</div>
            </div>
          )}
          {preview && <div className="rounded bg-blue-50 p-2 text-blue-900">{preview}</div>}
          <input className="w-full rounded border px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سبب العملية (إلزامي)" />
          <div className="flex gap-2">
            {action.kind === 'move-rolls' && <Btn onClick={() => void doPreview()}>معاينة</Btn>}
            {(action.kind === 'merge-item' || action.kind === 'merge-color') && <Btn onClick={() => void doMergePreview()}>معاينة</Btn>}
            <Btn onClick={() => void run()}>تنفيذ</Btn><Btn onClick={() => setAction(null)}>إلغاء</Btn>
          </div>
        </div>
      )}

      {tab === 'tree' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative w-full sm:w-80">
              <Search className="pointer-events-none absolute right-2.5 top-2 h-4 w-4 text-slate-400" />
              <input
                data-testid="taxonomy-search-input"
                className="w-full rounded-lg border border-[#E5E3EB] bg-white pr-8 pl-3 py-1.5 text-sm focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
                placeholder="بحث بالاسم أو الكود أو اسم/كود اللون…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <ColorSortSelect value={colorSort} onChange={setColorSort} />
            <label className="text-xs text-slate-600 inline-flex items-center gap-1.5">
              <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} className="accent-[#54349A]" />
              إظهار الفارغة والمدمجة والمؤرشفة ({hiddenCount} مخفية)
            </label>
            <button type="button" className="rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#242333] hover:bg-[#F8F8FA]" onClick={() => void exportTreePdf()}>تصدير PDF</button>
            <button type="button" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-800 hover:bg-emerald-100" onClick={() => void exportTreeExcel()}>تصدير Excel</button>
          </div>

          {search.trim() && searchPathResults.length > 0 && (
            <div data-testid="taxonomy-search-paths" className="rounded-xl border border-[#54349A]/25 bg-[#54349A]/[0.03] p-3 space-y-1.5">
              <div className="flex items-center justify-between text-xs font-bold text-[#54349A]">
                <span>مسارات النتائج المطابقة ({searchPathResults.length})</span>
                <button type="button" onClick={() => setSearch('')} className="text-[11px] underline hover:text-[#242333]">مسح البحث</button>
              </div>
              <div className="flex flex-col gap-1 max-h-40 overflow-y-auto">
                {searchPathResults.map((res) => (
                  <button
                    key={res.key}
                    type="button"
                    onClick={() => {
                      setOpen((prev) => new Set(prev).add(res.itemId));
                      const els = document.querySelectorAll<HTMLElement>(`[data-tax-item-id="${res.itemId}"]`);
                      const visibleEl = [...els].find((el) => el.offsetParent !== null) ?? document.getElementById(`tax-item-${res.itemId}`);
                      visibleEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-right text-xs hover:border-[#54349A]/40 transition"
                  >
                    <span className="flex flex-wrap items-center gap-1 font-semibold text-[#242333] min-w-0">
                      {res.parts.map((part, idx) => (
                        <Fragment key={idx}>
                          {idx > 0 && <span className="text-slate-400">/</span>}
                          <bdi className={idx === res.parts.length - 1 ? 'text-[#54349A] font-bold' : ''}>{part}</bdi>
                        </Fragment>
                      ))}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-slate-500 tabular-nums">
                      <bdi dir="ltr">{res.rolls}</bdi> توب
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Desktop dense table */}
          <div className="hidden md:block overflow-x-auto rounded-xl border border-[#E5E3EB] bg-white shadow-xs">
            <table className="w-full min-w-[760px] text-sm tabular-nums">
              <thead>
                <tr className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-right text-[11px] font-bold text-slate-500">
                  <th className="px-3 py-2.5">الخامة / اللون</th>
                  <th className="px-2 py-2.5">الكود التجاري</th>
                  <th className="px-2 py-2.5">النوع</th>
                  <th className="px-2 py-2.5">أتواب</th>
                  <th className="px-2 py-2.5">متر</th>
                  <th className="px-2 py-2.5">كغ</th>
                  <th className="px-2 py-2.5">محجوز</th>
                  <th className="px-3 py-2.5">إجراءات</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E3EB]/60">
                {items.map((g) => {
                  const isOpen = open.has(g.row.item_id);
                  const isRaw = g.row.fabric_stage === 'RAW' || stage === 'RAW';
                  const stageBadgeClass = g.row.fabric_stage === 'RAW'
                    ? 'border-amber-200 bg-amber-50 text-amber-800'
                    : g.row.fabric_stage === 'FINISHED'
                      ? 'border-[#54349A]/20 bg-[#54349A]/[0.06] text-[#54349A]'
                      : 'border-slate-300 bg-slate-100 text-slate-700';
                  const stageBadgeText = g.row.fabric_stage === 'RAW' ? 'خام' : g.row.fabric_stage === 'FINISHED' ? 'جاهز' : 'غير محدد';
                  return (
                    <Fragment key={g.row.item_id}>
                      <tr id={`tax-item-${g.row.item_id}`} data-tax-item-id={g.row.item_id} className={`bg-[#F8F8FA]/60 font-medium ${g.row.item_active ? '' : 'opacity-50'}`}>
                        <td className="px-3 py-2">
                          <button type="button" className="inline-flex items-center gap-1 font-bold text-[#242333]" onClick={() => { const n = new Set(open); if (isOpen) n.delete(g.row.item_id); else n.add(g.row.item_id); setOpen(n); }}>
                            {isOpen ? <ChevronDown className="h-4 w-4 text-[#54349A]" /> : <ChevronLeft className="h-4 w-4 text-slate-400" />}
                            <span>{g.row.item_name}</span>
                          </button>{' '}
                          {g.state !== 'ACTIVE' && stateBadge(g.state)}
                        </td>
                        <td className="px-2 py-2 font-mono text-xs text-slate-700"><bdi dir="ltr">{itemCode(g.row)}</bdi></td>
                        <td className="px-2 py-2">
                          <span className={`inline-flex rounded-md border px-2 py-0.5 text-[10px] font-bold ${stageBadgeClass}`}>
                            {stageBadgeText}
                          </span>
                        </td>
                        <td className="px-2 py-2 font-bold"><bdi dir="ltr">{g.rolls}</bdi></td>
                        <td className="px-2 py-2"><bdi dir="ltr">{fmt(g.meters)}</bdi></td>
                        <td className="px-2 py-2"><bdi dir="ltr">{fmt(g.kg)}</bdi></td>
                        <td className="px-2 py-2"><bdi dir="ltr">{g.reserved}</bdi></td>
                        <td className="px-3 py-2 space-x-1 space-x-reverse">
                          <Btn onClick={() => startAction({ kind: 'edit-item', itemId: g.row.item_id, name: g.row.item_name, code: g.row.supplier_code ?? '' })}>تعديل</Btn>
                          <Btn onClick={() => startAction({ kind: 'merge-item', itemId: g.row.item_id, name: g.row.item_name })}>دمج</Btn>
                          <Btn onClick={() => startAction({ kind: 'move-rolls', itemId: g.row.item_id, colorId: null })}>نقل أتواب</Btn>
                          {g.rolls === 0 && g.row.item_active && <Btn danger onClick={() => startAction({ kind: 'deactivate', entity: 'item', id: g.row.item_id, name: g.row.item_name })}>تعطيل</Btn>}
                        </td>
                      </tr>
                      {isOpen && g.colors.map((c) => {
                        const cCode = (c.color_code || c.supplier_color_code || '').trim();
                        const isEmpty = c.rolls === 0;
                        const isCatOnly = c.source === 'CATEGORY';
                        const isInactive = c.color_active === false || c.category_active === false || c.variant_active === false;
                        const qLower = search.trim().toLowerCase();
                        const isColorMatch = Boolean(qLower) && `${c.name_ar ?? ''} ${c.name_tr ?? ''} ${cCode}`.toLowerCase().includes(qLower);
                        return (
                          <tr key={`${g.row.item_id}-${c.color_id ?? c.category_l4_id ?? c.category_l3_id ?? cCode}`} className={`${isColorMatch ? 'bg-[#54349A]/[0.06]' : isEmpty ? 'bg-amber-50/40' : 'bg-white'} ${isInactive ? 'opacity-60' : ''}`} data-testid="taxonomy-color-row">
                            <td className="pr-8 py-1.5 text-slate-700">
                              {c.name_ar || c.name_tr}
                              {isCatOnly && <span className="mr-1.5 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-800">من الشجرة فقط</span>}
                              {!isCatOnly && isEmpty && <span className="mr-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">تعريف فارغ (0 توب)</span>}
                              {isInactive && <span className="mr-1.5 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">معطّل</span>}
                            </td>
                            <td className="px-2 py-1.5 font-mono text-xs" dir="ltr">
                              {cCode || <span className="font-sans text-[11px] text-slate-400">{isRaw ? 'بلا كود (خام)' : '—'}</span>}
                            </td>
                            <td className="px-2 py-1.5 text-slate-400">—</td>
                            <td className="px-2 py-1.5"><bdi dir="ltr">{c.rolls}</bdi></td>
                            <td className="px-2 py-1.5"><bdi dir="ltr">{fmt(c.meters)}</bdi></td>
                            <td className="px-2 py-1.5"><bdi dir="ltr">{fmt(c.kg)}</bdi></td>
                            <td className="px-2 py-1.5"><bdi dir="ltr">{c.reserved ?? 0}</bdi></td>
                            <td className="px-3 py-1.5 space-x-1 space-x-reverse">
                              {c.color_id ? (
                                <>
                                  <Btn onClick={() => startAction({ kind: 'edit-color', colorId: c.color_id!, itemId: g.row.item_id, nameAr: c.name_ar || c.name_tr || '', code: cCode })}>تعديل</Btn>
                                  <Btn onClick={() => startAction({ kind: 'merge-color', colorId: c.color_id!, itemId: g.row.item_id, name: c.name_ar ?? '' })}>حذف/استبدال الكود</Btn>
                                  <Btn onClick={() => startAction({ kind: 'move-rolls', itemId: g.row.item_id, colorId: c.color_id })}>عرض/نقل الأتواب</Btn>
                                  {isEmpty && c.color_active !== false && <Btn danger onClick={() => startAction({ kind: 'deactivate', entity: 'color', id: c.color_id!, name: `${c.name_ar ?? ''} ${cCode}`.trim() })}>تعطيل</Btn>}
                                </>
                              ) : (
                                <span className="text-[11px] text-slate-500">عقدة بالشجرة فقط — بلا سجل لون بالمخزون</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </Fragment>
                  );
                })}
                {busy && items.length === 0 && (
                  <tr><td colSpan={8} className="px-4 py-8 text-center text-sm text-slate-500"><Loader2 className="ml-2 inline h-4 w-4 animate-spin text-[#54349A]" />جارٍ تحميل شجرة التصنيفات...</td></tr>
                )}
                {!busy && items.length === 0 && (
                  <tr><td colSpan={8} className="px-4 py-8 text-center text-sm text-slate-400">لا توجد نتائج مطابقة في {stageLabelAr}</td></tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Mobile compact cards (390×844 RTL, zero horizontal scroll) */}
          <div className="space-y-2.5 md:hidden">
            {items.map((g) => {
              const isOpen = open.has(g.row.item_id);
              const isRaw = g.row.fabric_stage === 'RAW' || stage === 'RAW';
              const stageBadgeClass = g.row.fabric_stage === 'RAW'
                ? 'border-amber-200 bg-amber-50 text-amber-800'
                : g.row.fabric_stage === 'FINISHED'
                  ? 'border-[#54349A]/20 bg-[#54349A]/[0.06] text-[#54349A]'
                  : 'border-slate-300 bg-slate-100 text-slate-700';
              const stageBadgeText = g.row.fabric_stage === 'RAW' ? 'خام' : g.row.fabric_stage === 'FINISHED' ? 'جاهز' : 'غير محدد';
              return (
                <div
                  key={g.row.item_id}
                  data-tax-item-id={g.row.item_id}
                  data-testid="taxonomy-item-card-mobile"
                  className={`rounded-xl border border-[#E5E3EB] bg-white p-3.5 shadow-xs space-y-2 ${g.row.item_active ? '' : 'opacity-50'}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex flex-wrap items-center gap-1.5">
                      <button type="button" className="flex items-center gap-1 text-right font-bold text-sm text-[#242333]" onClick={() => { const n = new Set(open); if (isOpen) n.delete(g.row.item_id); else n.add(g.row.item_id); setOpen(n); }}>
                        {isOpen ? <ChevronDown className="h-4 w-4 shrink-0 text-[#54349A]" /> : <ChevronLeft className="h-4 w-4 shrink-0 text-slate-400" />}
                        <span>{g.row.item_name}</span>
                      </button>
                      {g.state !== 'ACTIVE' && stateBadge(g.state)}
                    </div>
                    <span className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-bold ${stageBadgeClass}`}>
                      {stageBadgeText}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 tabular-nums">
                    <span className="font-mono font-semibold text-[#242333]"><bdi dir="ltr">{itemCode(g.row)}</bdi></span>
                    <span><bdi dir="ltr">{g.rolls}</bdi> توب</span>
                    <span><bdi dir="ltr">{fmt(g.meters)}</bdi> م</span>
                    <span><bdi dir="ltr">{fmt(g.kg)}</bdi> كغ</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    <Btn onClick={() => startAction({ kind: 'edit-item', itemId: g.row.item_id, name: g.row.item_name, code: g.row.supplier_code ?? '' })}>تعديل</Btn>
                    <Btn onClick={() => startAction({ kind: 'merge-item', itemId: g.row.item_id, name: g.row.item_name })}>دمج</Btn>
                    <Btn onClick={() => startAction({ kind: 'move-rolls', itemId: g.row.item_id, colorId: null })}>نقل أتواب</Btn>
                    {g.rolls === 0 && g.row.item_active && (
                      <Btn danger onClick={() => startAction({ kind: 'deactivate', entity: 'item', id: g.row.item_id, name: g.row.item_name })}>تعطيل</Btn>
                    )}
                  </div>
                  {isOpen && g.colors.length > 0 && (
                    <div className="mt-2 space-y-2 border-t border-[#E5E3EB] pt-2">
                      {g.colors.map((c) => {
                        const cCode = (c.color_code || c.supplier_color_code || '').trim();
                        const isEmpty = c.rolls === 0;
                        const isCatOnly = c.source === 'CATEGORY';
                        const isInactive = c.color_active === false || c.category_active === false || c.variant_active === false;
                        return (
                          <div
                            key={`${g.row.item_id}-${c.color_id ?? c.category_l4_id ?? c.category_l3_id ?? cCode}`}
                            data-testid="taxonomy-color-card-mobile"
                            className={`rounded-lg border border-[#E5E3EB]/80 bg-[#F8F8FA] p-2.5 text-xs space-y-1.5 ${isInactive ? 'opacity-60' : ''}`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex flex-wrap items-center gap-1">
                                <span className="font-semibold text-[#242333]">{c.name_ar || c.name_tr}</span>
                                <span className="font-mono text-[11px] text-slate-500">
                                  {cCode ? <bdi dir="ltr">({cCode})</bdi> : isRaw ? '(بلا كود — خام)' : ''}
                                </span>
                                {isCatOnly && <span className="rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-800">من الشجرة فقط</span>}
                                {!isCatOnly && isEmpty && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">تعريف فارغ (0 توب)</span>}
                                {isInactive && <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">معطّل</span>}
                              </div>
                              <span className="shrink-0 font-bold tabular-nums text-slate-700"><bdi dir="ltr">{c.rolls}</bdi> توب</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {c.color_id ? (
                                <>
                                  <Btn onClick={() => startAction({ kind: 'edit-color', colorId: c.color_id!, itemId: g.row.item_id, nameAr: c.name_ar || c.name_tr || '', code: cCode })}>تعديل</Btn>
                                  <Btn onClick={() => startAction({ kind: 'merge-color', colorId: c.color_id!, itemId: g.row.item_id, name: c.name_ar ?? '' })}>استبدال الكود</Btn>
                                  <Btn onClick={() => startAction({ kind: 'move-rolls', itemId: g.row.item_id, colorId: c.color_id })}>نقل الأتواب</Btn>
                                  {isEmpty && c.color_active !== false && (
                                    <Btn danger onClick={() => startAction({ kind: 'deactivate', entity: 'color', id: c.color_id!, name: `${c.name_ar ?? ''} ${cCode}`.trim() })}>تعطيل</Btn>
                                  )}
                                </>
                              ) : (
                                <span className="text-[11px] text-slate-500">عقدة بالشجرة فقط — بلا سجل لون بالمخزون</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
            {!busy && items.length === 0 && (
              <p className="rounded-xl border border-[#E5E3EB] bg-white p-6 text-center text-sm text-slate-400">لا توجد نتائج مطابقة في {stageLabelAr}</p>
            )}
          </div>
        </div>
      )}

      {tab === 'reclass' && (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">معاينة فقط — لا يتغير أي شيء (لا باركود ولا كمية ولا تكلفة). التنفيذ الفعلي يتطلب اعتماد المعاينة.</p>
          <div className="flex items-center gap-2">
            <select className="rounded border px-2 py-1 text-sm" value={reclassWh} onChange={(e) => setReclassWh(e.target.value)}>
              <option value="">اختر مستودعاً خاماً…</option>
              {rawWhs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
            <button type="button" disabled={!reclassWh || busy} className="rounded bg-blue-600 px-3 py-1 text-sm text-white disabled:opacity-50"
              onClick={() => void guard(async () => setReclass(await taxonomyApi.previewReclass(reclassWh)))}>معاينة</button>
          </div>
          {reclass && (
            <div className="space-y-2 text-sm">
              <div className="rounded border bg-slate-50 p-2">
                {reclass.warehouse.name}: {reclass.totals.items} خامة · {reclass.totals.rolls} توب · {fmt(reclass.totals.meters)} متر · {fmt(reclass.totals.kg)} كغ
              </div>
              {canApplyReclass && (
                <div className="flex flex-wrap items-center gap-2 rounded border border-amber-300 bg-amber-50 p-2">
                  <input className="w-64 rounded border px-2 py-1" placeholder="سبب العملية (مطلوب)" value={reclassReason} onChange={(e) => setReclassReason(e.target.value)} />
                  <button type="button" disabled={busy || reclassReason.trim().length < 3} className="rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-50"
                    onClick={() => { if (!window.confirm(`تنفيذ إعادة التصنيف لمستودع «${reclass.warehouse.name}»؟ (قابلة للتراجع من سجل العمليات)`)) return;
                      void guard(async () => { const r = await taxonomyApi.applyReclass(reclassWh, reclassReason.trim()); setMsg({ ok: r.summary.failed.length === 0, text: `تم: ${r.summary.items} خامة، ${r.summary.rolls} توب${r.summary.failed.length ? ` — تعذّر ${r.summary.failed.length}: ${r.summary.failed.map((f) => f.name).join('، ')}` : ''}` }); setReclass(await taxonomyApi.previewReclass(reclassWh)); void loadTree(true); }); }}>
                    اعتماد وتنفيذ</button>
                </div>
              )}
              <ul className="list-disc pr-5 text-slate-600">{reclass.guarantees.map((g) => <li key={g}>{g}</li>)}</ul>
              <table className="w-full"><thead><tr className="border-b text-right text-slate-500"><th>الإجراء المقترح</th><th>خامات</th><th>أتواب</th><th>متر</th><th>كغ</th></tr></thead>
                <tbody>{reclass.byPlan.map((p) => (
                  <tr key={p.plan} className="border-b"><td>{PLAN_LABEL[p.plan] ?? p.plan}</td><td>{p.items}</td><td>{p.rolls}</td><td>{fmt(p.meters)}</td><td>{fmt(p.kg)}</td></tr>
                ))}</tbody></table>
              <table className="w-full"><thead><tr className="border-b text-right text-slate-500"><th>الخامة</th><th>الكود</th><th>النوع الحالي</th><th>أتواب هنا</th><th>متر</th><th>كغ</th><th>الإجراء</th></tr></thead>
                <tbody>{reclass.items.slice(0, 500).map((i) => (
                  <tr key={i.itemId} className="border-b"><td>{i.name}</td><td>{i.code}</td><td>{i.currentStage === 'RAW' ? 'خام' : i.currentStage === 'FINISHED' ? 'جاهز' : '—'}</td><td>{i.rollsHere}</td><td>{fmt(i.metersHere)}</td><td>{fmt(i.kgHere)}</td><td>{PLAN_LABEL[i.plan] ?? i.plan}</td></tr>
                ))}</tbody></table>
            </div>
          )}
        </div>
      )}

      {tab === 'audit' && (() => {
        const visibleFindings = sortColorEntries(
          findings.filter((f) => !scopedItemIds?.length || !onlyScopedAudit || f.itemIds.some((id) => scopedItemIds.includes(id))),
          (f) => f.message.match(/\b([Vv][0-9]+|[A-Za-z]*\d+[A-Za-z0-9-]*)\b/)?.[1] ?? '',
          (f) => f.message,
          colorSort,
        );
        return (
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <ColorSortSelect value={colorSort} onChange={setColorSort} />
            {scopedItemIds?.length ? (
              <label className="text-xs text-slate-600"><input type="checkbox" checked={onlyScopedAudit} onChange={(e) => setOnlyScopedAudit(e.target.checked)} /> ملاحظات هذا النطاق فقط</label>
            ) : null}
          </div>
          {visibleFindings.length === 0 && !busy && <div className="flex items-center gap-2 text-green-700"><CheckCircle2 className="h-4 w-4" /> لا ملاحظات</div>}
          {visibleFindings.map((f, i) => (
            <div key={i} className="flex items-center gap-2 border-b py-1">
              <AlertTriangle className={`h-4 w-4 ${f.severity === 'conflict' ? 'text-red-600' : f.severity === 'review' ? 'text-amber-600' : 'text-slate-400'}`} />
              <span className="w-48 text-slate-500">{KIND_LABEL[f.kind] ?? f.kind}</span><span className="flex-1">{f.message}</span><span>{f.rolls} توب</span>
              {f.itemIds.length === 2 && <Btn onClick={() => { setTab('tree'); startAction({ kind: 'merge-item', itemId: f.itemIds[0], name: itemName(f.itemIds[0]) }); setTargetItem(f.itemIds[1]); }}>دمج…</Btn>}
              {f.kind === 'UNUSED_ITEM' && <Btn danger onClick={() => { setTab('tree'); startAction({ kind: 'deactivate', entity: 'item', id: f.itemIds[0], name: itemName(f.itemIds[0]) }); }}>تعطيل</Btn>}
            </div>
          ))}
        </div>
        );
      })()}

      <div hidden={tab !== 'conflicts'}>
        <ConflictsTab stage={stage === 'UNSPECIFIED' ? 'ALL' : stage} active={tab === 'conflicts'} warehouses={allWhs} colorSort={colorSort} onColorSortChange={setColorSort} scopedItemIds={useFullCompanyTree ? null : scopedItemIds} onMsg={setMsg} onChanged={() => { notifyTaxonomyChanged(); scope?.onMutated?.(); void loadTree(true); }} />
      </div>

      <div hidden={tab !== 'reconcile'}><ReconcileReviewTab active={tab === 'reconcile'} onMsg={(text) => setMsg({ ok: true, text })} /></div>

      {tab === 'correction' && (
        <ImportAuditCorrectionTab
          stage={stage === 'UNSPECIFIED' ? 'ALL' : stage}
          active={tab === 'correction'}
          onMsg={setMsg}
          onChanged={() => { notifyTaxonomyChanged(); scope?.onMutated?.(); void loadTree(true); }}
        />
      )}

      {tab === 'log' && (
        <div className="space-y-3" data-testid="taxonomy-log-tab">
          <div className="hidden md:block overflow-x-auto rounded-xl border border-[#E5E3EB] bg-white shadow-xs">
            <table className="w-full text-sm tabular-nums">
              <thead>
                <tr className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-right text-[11px] font-bold text-slate-500">
                  <th className="px-3 py-2.5">التاريخ</th>
                  <th className="px-3 py-2.5">المستخدم</th>
                  <th className="px-3 py-2.5">العملية</th>
                  <th className="px-3 py-2.5">قبل ← بعد</th>
                  <th className="px-3 py-2.5">السبب</th>
                  <th className="px-2 py-2.5">الأتواب</th>
                  <th className="px-2 py-2.5">الحالة</th>
                  <th className="px-3 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E3EB]/60">
                {ops.map((o) => {
                  const s = (o.summary ?? {}) as Record<string, unknown>;
                  const pairs = extractBeforeAfterPairs(o);
                  const rollsN = s.rolls ?? s.movedRolls ?? (typeof o.roll_count === 'number' && o.roll_count > 0 ? o.roll_count : '—');
                  const userName = o.user_name?.trim() || '—';
                  const handleUndo = () => void guard(async () => {
                    await taxonomyApi.undo(o.id);
                    setOps((await taxonomyApi.operations()) as OperationRow[]);
                    notifyTaxonomyChanged();
                    scope?.onMutated?.();
                    await loadTree(true);
                    setMsg({ ok: true, text: 'تم التراجع' });
                  });
                  return (
                    <tr key={o.id} data-testid="taxonomy-log-row" className="hover:bg-[#F8F8FA]/60">
                      <td className="px-3 py-2 text-xs text-slate-600 font-mono whitespace-nowrap">{fmtDateTime(new Date(o.created_at))}</td>
                      <td className="px-3 py-2 text-xs font-semibold text-[#242333] whitespace-nowrap">{userName}</td>
                      <td className="px-3 py-2 font-bold text-[#242333]">{OP_TYPE_LABEL[o.op_type] ?? o.op_type}</td>
                      <td className="px-3 py-2 text-xs">
                        {pairs.length > 0 ? (
                          <div className="space-y-1">
                            {pairs.slice(0, 3).map((p, idx) => (
                              <div key={idx} className="flex flex-wrap items-center gap-1.5">
                                {p.context && <span className="font-semibold text-slate-700">{p.context}:</span>}
                                <span className="rounded border border-[#E5E3EB] bg-[#F8F8FA] px-1.5 py-0.5 text-slate-600">{p.before}</span>
                                <span className="text-[#54349A] font-bold">←</span>
                                <span className="rounded border border-[#54349A]/25 bg-[#54349A]/[0.06] px-1.5 py-0.5 font-semibold text-[#242333]">{p.after}</span>
                              </div>
                            ))}
                            {pairs.length > 3 && (
                              <span className="inline-block text-[11px] font-medium text-slate-500">+{pairs.length - 3} تغييرات أخرى</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-slate-700">{o.reason || '—'}</td>
                      <td className="px-2 py-2 font-bold"><bdi dir="ltr">{String(rollsN)}</bdi></td>
                      <td className="px-2 py-2">
                        <span className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-bold ${o.status === 'UNDONE' ? 'border-slate-300 bg-slate-100 text-slate-600' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
                          {o.status === 'UNDONE' ? 'متراجَع عنها' : 'منفّذة'}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-end">
                        {o.status === 'APPLIED' && (
                          <Btn onClick={handleUndo}>
                            <RotateCcw className="inline h-3 w-3 ml-1" /> تراجع
                          </Btn>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!busy && ops.length === 0 && (
                  <tr><td colSpan={8} className="px-4 py-8 text-center text-sm text-slate-400">لا توجد عمليات مسجّلة بعد</td></tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="space-y-2 md:hidden">
            {ops.map((o) => {
              const s = (o.summary ?? {}) as Record<string, unknown>;
              const pairs = extractBeforeAfterPairs(o);
              const rollsN = s.rolls ?? s.movedRolls ?? (typeof o.roll_count === 'number' && o.roll_count > 0 ? o.roll_count : null);
              const userName = o.user_name?.trim() || '—';
              const handleUndo = () => void guard(async () => {
                await taxonomyApi.undo(o.id);
                setOps((await taxonomyApi.operations()) as OperationRow[]);
                notifyTaxonomyChanged();
                scope?.onMutated?.();
                await loadTree(true);
                setMsg({ ok: true, text: 'تم التراجع' });
              });
              return (
                <div key={o.id} data-testid="taxonomy-log-card-mobile" className="rounded-xl border border-[#E5E3EB] bg-white p-3.5 shadow-xs space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-[#242333]">{OP_TYPE_LABEL[o.op_type] ?? o.op_type}</span>
                    <span className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${o.status === 'UNDONE' ? 'border-slate-300 bg-slate-100 text-slate-600' : 'border-emerald-200 bg-emerald-50 text-emerald-800'}`}>
                      {o.status === 'UNDONE' ? 'متراجَع عنها' : 'منفّذة'}
                    </span>
                  </div>
                  {pairs.length > 0 && (
                    <div className="space-y-1">
                      {pairs.slice(0, 3).map((p, idx) => (
                        <div key={idx} className="flex flex-wrap items-center gap-1">
                          {p.context && <span className="font-semibold text-slate-700">{p.context}:</span>}
                          <span className="rounded border border-[#E5E3EB] bg-[#F8F8FA] px-1.5 py-0.5 text-slate-600">{p.before}</span>
                          <span className="text-[#54349A] font-bold">←</span>
                          <span className="rounded border border-[#54349A]/25 bg-[#54349A]/[0.06] px-1.5 py-0.5 font-semibold text-[#242333]">{p.after}</span>
                        </div>
                      ))}
                      {pairs.length > 3 && (
                        <span className="inline-block text-[11px] font-medium text-slate-500">+{pairs.length - 3} تغييرات أخرى</span>
                      )}
                    </div>
                  )}
                  <div className="text-slate-600">{o.reason || '—'}</div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E3EB]/70 pt-2">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-slate-500">
                      <span className="font-semibold text-[#242333]">المستخدم: {userName}</span>
                      {rollsN !== null && <span className="tabular-nums"><bdi dir="ltr">{String(rollsN)}</bdi> توب</span>}
                      <span className="font-mono text-slate-400">{fmtDateTime(new Date(o.created_at))}</span>
                    </div>
                    {o.status === 'APPLIED' && (
                      <Btn onClick={handleUndo}>
                        <RotateCcw className="inline h-3 w-3 ml-1" /> تراجع
                      </Btn>
                    )}
                  </div>
                </div>
              );
            })}
            {!busy && ops.length === 0 && (
              <p className="rounded-xl border border-[#E5E3EB] bg-white p-6 text-center text-sm text-slate-400">لا توجد عمليات مسجّلة بعد</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
