import { byIdInPane } from '../../lib/workspace/tabContext';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';
import { ColorSortSelect } from '../../components/cartela/ColorSortSelect';
import { Check, ChevronLeft, Loader2, Maximize2, Minimize2, Pencil, Plus, RefreshCw, Search, ShieldCheck, Trash2, X } from 'lucide-react';
import { usePermissions } from '../../hooks/usePermissions';
import { usePromptDialog } from '../../components/common/PromptDialog';
import {
  categoryUiSubtitle,
  categoryUiTitle,
  isColorNameLevelCategory,
  isMaterialCodeLevelCategory,
  stripImportLevelPrefix,
} from '../../lib/fabricCategoryLevels';
import {
  type ApiCategory,
  type CategoryPayload,
  createCategory,
  getCategoryPath,
  listCategories,
  syncCategoriesFromMaterials,
  toggleCategoryStatus,
  removeCategoryNode,
  updateCategory,
} from '../../lib/api/fabricCategoriesApi';
import {
  classifyItems, getTreeClassification, listPatterns, SEASON_LABELS, SEASON_ORDER,
  type FabricPattern, type FabricSeason, type TreeClassification,
} from '../../lib/api/seasonApi';
import { PatternManager } from './PatternManager';

function columnCategoryLevel(colLevel: number): 1 | 2 | 3 | 4 {
  return Math.min(4, Math.max(1, colLevel + 1)) as 1 | 2 | 3 | 4;
}

function nodesForColumn(nodes: ApiCategory[], colLevel: number): ApiCategory[] {
  if (colLevel === 1) return nodes.filter(isMaterialCodeLevelCategory);
  if (colLevel === 2) return nodes.filter(isColorNameLevelCategory);
  return nodes;
}
const MAX_COLUMNS = 4;
const ROOT_KEY = 'root';

const emptyForm = (parentId?: string | null): CategoryPayload => ({
  code: '', name: '', parent_id: parentId ?? null,
});

function cacheKey(parentId: string | null): string {
  return parentId ?? ROOT_KEY;
}

function depthFromRoot(id: string, flat: Map<string, ApiCategory>): number {
  let depth = 0;
  let cur: string | undefined = id;
  while (cur) {
    const n = flat.get(cur);
    if (!n) return 0;
    if (!n.parent_id) return depth;
    depth++;
    cur = n.parent_id;
  }
  return depth;
}

function filterNodes(nodes: ApiCategory[], filter: string, colLevel?: number): ApiCategory[] {
  const scoped = colLevel != null ? nodesForColumn(nodes, colLevel) : nodes;
  const q = filter.trim().toLowerCase();
  if (!q) return scoped;
  return scoped.filter((n) => {
    const level = colLevel != null ? columnCategoryLevel(colLevel) : 1;
    const title = categoryUiTitle(n, level).toLowerCase();
    const code = stripImportLevelPrefix(n.code).toLowerCase();
    const name = stripImportLevelPrefix(n.name).toLowerCase();
    return title.includes(q) || code.includes(q) || name.includes(q) || n.code.toLowerCase().includes(q);
  });
}

function sortCategories(list: ApiCategory[]): ApiCategory[] {
  return [...list].sort((a, b) => a.name.localeCompare(b.name, 'ar'));
}

export const Categories = ({ embedded = false, focusCategoryId = null }: { embedded?: boolean; focusCategoryId?: string | null } = {}) => {
  const { t } = useTranslation('categories');
  const [searchParams] = useSearchParams();
  const urlFocusCategoryId = !embedded ? searchParams.get('focusCategoryId')?.trim() || null : null;
  const urlStageParam = !embedded ? searchParams.get('stage')?.trim() || '' : '';
  const initialUrlStage: 'RAW' | 'FINISHED' =
    urlStageParam === 'RAW' ? 'RAW' : 'FINISHED';
  const effectiveFocusCategoryId = focusCategoryId ?? urlFocusCategoryId;
  const { has } = usePermissions();
  const { ask, dialog } = usePromptDialog();
  const COLUMN_LABELS = [
    t('columnLabels.materialName'),
    t('columnLabels.materialCode'),
    t('columnLabels.color'),
    t('columnLabels.colorCode'),
  ] as const;
  const [childrenCache, setChildrenCache] = useState<Record<string, ApiCategory[]>>({});
  const [allCategoriesFlat, setAllCategoriesFlat] = useState<ApiCategory[]>([]);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingParents, setLoadingParents] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [selectedPath, setSelectedPath] = useState<ApiCategory[]>([]);
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiCategory | null>(null);
  const [form, setForm] = useState<CategoryPayload>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [quickInputs, setQuickInputs] = useState<Record<string, string>>({});
  const [autoSyncing, setAutoSyncing] = useState(false);
  const [syncSummary, setSyncSummary] = useState<string | null>(null);
  const [syncConfirmOpen, setSyncConfirmOpen] = useState(false);

  // التصنيف الداخلي (موسم/نمط): فلترة الشجرة دون تغيير المستويات الأربعة، وتصنيف الكود/الخامة المحددة دون فقد المسار
  const [seasonF, setSeasonF] = useState<FabricSeason | ''>('');
  const [patternF, setPatternF] = useState(''); // '' = الكل، 'none' = غير مصنف، أو معرّف نمط
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const [patterns, setPatterns] = useState<FabricPattern[]>([]);
  const [classif, setClassif] = useState<TreeClassification | null>(null);
  const [applySeason, setApplySeason] = useState<FabricSeason | ''>('');
  const [applyPattern, setApplyPattern] = useState<string>('__keep'); // '__keep' بلا تغيير، 'none' غير مصنف، أو معرّف
  const [classBusy, setClassBusy] = useState(false);
  const loadPatterns = useCallback(() => { void listPatterns().then(setPatterns).catch(() => setPatterns([])); }, []);
  useEffect(() => { loadPatterns(); }, [loadPatterns]);
  const loadClassif = useCallback(() => {
    void getTreeClassification({ season: seasonF, patternId: patternF || undefined }).then(setClassif).catch(() => setClassif(null));
  }, [seasonF, patternF]);

  // 03-C: شجرتان منفصلتان تماماً: الخام أو الجاهز (لا عرض مختلط)
  const [stageTab, setStageTab] = useState<'RAW' | 'FINISHED'>(initialUrlStage);
  const stageRef = useRef<'RAW' | 'FINISHED'>(initialUrlStage);
  stageRef.current = stageTab;
  // الشجرة التشغيلية افتراضياً: بلا معطّل/مؤرشف/أكواد تقنية؛ التبديل لشاشة الإدارة فقط
  const [showInactive, setShowInactive] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const WIDTH_KEY = 'clotex.categories.colWidths';
  const [colWidths, setColWidths] = useState<number[]>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(WIDTH_KEY) ?? 'null');
      if (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number')) return v as number[];
    } catch { /* default */ }
    return [280, 280, 280, 280];
  });
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const listScroll = useRef<Record<string, number>>({});
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setFullscreen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);
  /** drag column separator (RTL: dragging left widens the column). */
  const startResize = (level: number, e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = colWidthsRef.current[level] ?? 280;
    const move = (ev: MouseEvent) => {
      const w = Math.min(640, Math.max(180, startW + (startX - ev.clientX)));
      setColWidths((prev) => prev.map((x, i) => (i === level ? w : x)));
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      try { localStorage.setItem(WIDTH_KEY, JSON.stringify(colWidthsRef.current)); } catch { /* ignore */ }
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  const inactiveRef = useRef(false);
  inactiveRef.current = showInactive;

  const quickInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const childrenCacheRef = useRef(childrenCache);
  childrenCacheRef.current = childrenCache;
  const pendingScrollId = useRef<string | null>(null);

  const patchCache = useCallback((parentId: string | null, patch: (list: ApiCategory[]) => ApiCategory[]) => {
    const key = cacheKey(parentId);
    setChildrenCache((prev) => {
      const nextList = sortCategories(patch(prev[key] ?? []));
      return { ...prev, [key]: nextList };
    });
  }, []);

  const mergeFlat = useCallback((cat: ApiCategory) => {
    setAllCategoriesFlat((prev) => {
      if (prev.some((c) => c.id === cat.id)) {
        return prev.map((c) => (c.id === cat.id ? { ...c, ...cat } : c));
      }
      return [...prev, cat];
    });
  }, []);

  const ensureChildren = useCallback(
    async (parentId: string | null, force = false): Promise<ApiCategory[]> => {
      const key = cacheKey(parentId);
      if (!force && childrenCacheRef.current[key]) return childrenCacheRef.current[key]!;

      setLoadingParents((prev) => new Set(prev).add(key));
      try {
        const data = await listCategories({ parentId, stage: stageRef.current, includeInactive: inactiveRef.current });
        setChildrenCache((prev) => ({ ...prev, [key]: data }));
        data.forEach(mergeFlat);
        return data;
      } finally {
        setLoadingParents((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    },
    [mergeFlat],
  );

  const loadRoots = useCallback(async (force = false) => {
    setError(null);
    if (!force) setInitialLoading(true);
    try {
      const [roots, all] = await Promise.all([listCategories({ parentId: null, stage: stageRef.current, includeInactive: inactiveRef.current }), listCategories({ stage: stageRef.current, includeInactive: inactiveRef.current })]);
      setChildrenCache((prev) => ({ ...prev, [ROOT_KEY]: roots }));
      setAllCategoriesFlat(all);
      roots.forEach(mergeFlat);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('loadError'));
    } finally {
      setInitialLoading(false);
    }
  }, [mergeFlat]);

  const expandToCategory = useCallback(
    async (categoryId: string) => {
      try {
        const path = await getCategoryPath(categoryId);
        setSelectedPath(path);
        await ensureChildren(null);
        for (const node of path) {
          await ensureChildren(node.id);
        }
        pendingScrollId.current = categoryId;
      } catch (e) {
        setError(e instanceof Error ? e.message : t('expandPathFailed'));
      }
    },
    [ensureChildren],
  );

  const refreshKeepingPath = useCallback(async () => {
    const pathIds = selectedPath.map((p) => p.id);
    await loadRoots(true);
    await ensureChildren(null, true);
    for (const id of pathIds) {
      await ensureChildren(id, true);
    }
  }, [ensureChildren, loadRoots, selectedPath]);

  // داخل نافذة الكارتيلة أو عبر رابط ?focusCategoryId=: تحديد مرحلة العقدة تلقائياً عند غياب stage ثم فتح المسار
  const focusedRef = useRef<string | null>(null);
  const focusProbeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!effectiveFocusCategoryId || initialLoading || focusedRef.current === effectiveFocusCategoryId) return;
    if (allCategoriesFlat.some((c) => c.id === effectiveFocusCategoryId)) {
      focusedRef.current = effectiveFocusCategoryId;
      void expandToCategory(effectiveFocusCategoryId);
      return;
    }
    if (focusProbeRef.current === effectiveFocusCategoryId) {
      focusedRef.current = effectiveFocusCategoryId;
      void expandToCategory(effectiveFocusCategoryId);
      return;
    }
    focusProbeRef.current = effectiveFocusCategoryId;
    let cancelled = false;
    void (async () => {
      try {
        if (!urlStageParam) {
          const otherStage: 'RAW' | 'FINISHED' = stageRef.current === 'RAW' ? 'FINISHED' : 'RAW';
          const otherList = await listCategories({ stage: otherStage, includeInactive: inactiveRef.current });
          if (cancelled) return;
          if (otherList.some((c) => c.id === effectiveFocusCategoryId)) {
            setStageTab(otherStage);
            return;
          }
          if (!inactiveRef.current) {
            const [curAll, otherAll] = await Promise.all([
              listCategories({ stage: stageRef.current, includeInactive: true }),
              listCategories({ stage: otherStage, includeInactive: true }),
            ]);
            if (cancelled) return;
            if (curAll.some((c) => c.id === effectiveFocusCategoryId)) {
              setShowInactive(true);
              return;
            }
            if (otherAll.some((c) => c.id === effectiveFocusCategoryId)) {
              setShowInactive(true);
              setStageTab(otherStage);
              return;
            }
          }
        }
        if (cancelled) return;
        focusedRef.current = effectiveFocusCategoryId;
        await expandToCategory(effectiveFocusCategoryId);
      } catch {
        if (cancelled) return;
        focusedRef.current = effectiveFocusCategoryId;
        void expandToCategory(effectiveFocusCategoryId);
      }
    })();
    return () => { cancelled = true; };
  }, [effectiveFocusCategoryId, initialLoading, allCategoriesFlat, urlStageParam, expandToCategory]);

  const syncCategoriesFromImportedItems = useCallback(async () => {
    if (autoSyncing) return;
    setAutoSyncing(true);
    setSyncSummary(null);
    try {
      const result = await syncCategoriesFromMaterials();
      setSyncSummary(
        t('syncSummary', {
          total: result.totalCreated,
          level1: result.createdLevel1,
          level2: result.createdLevel2,
          level3: result.createdLevel3,
          level4: result.createdLevel4,
        }),
      );
      setError(null);
      setChildrenCache({});
      await loadRoots(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('syncFailed'));
    } finally {
      setAutoSyncing(false);
    }
  }, [autoSyncing, loadRoots]);

  useEffect(() => {
    setChildrenCache({});
    setSelectedPath([]);
    void loadRoots();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadRoots, stageTab, showInactive]);

  const byIdMap = useMemo(
    () => new Map(allCategoriesFlat.map((c) => [c.id, c])),
    [allCategoriesFlat],
  );

  useEffect(() => { loadClassif(); }, [loadClassif, allCategoriesFlat.length]);

  /** العقد المقبولة عند تفعيل فلتر: الكود المطابق + اسم خامته + كل ما تحته (ألوان وأكواد ألوان ترث تصنيف الكود). */
  const allowed = useMemo(() => {
    if (!seasonF && !patternF) return null;
    if (!classif || !classif.matchedIds) return new Set<string>();
    const m = new Set(classif.matchedIds);
    const ok = new Set<string>();
    for (const c of allCategoriesFlat) {
      const d = depthFromRoot(c.id, byIdMap);
      if (d === 0 && m.has(c.id)) ok.add(c.id);
      if (d === 1 && m.has(c.id)) { ok.add(c.id); if (c.parent_id) ok.add(c.parent_id); }
    }
    for (const c of allCategoriesFlat) {
      if (depthFromRoot(c.id, byIdMap) < 2) continue;
      let cur: ApiCategory | undefined = c;
      while (cur && depthFromRoot(cur.id, byIdMap) > 1) cur = cur.parent_id ? byIdMap.get(cur.parent_id) : undefined;
      if (cur && m.has(cur.id)) ok.add(c.id);
    }
    return ok;
  }, [seasonF, patternF, classif, allCategoriesFlat, byIdMap]);

  const classTarget = selectedPath[1] ?? selectedPath[0] ?? null;
  const classTargetIds = classTarget ? classif?.info[classTarget.id]?.itemIds ?? [] : [];
  const runClassify = async () => {
    if (!classTarget || !classTargetIds.length) return;
    const patch: { season?: FabricSeason; patternId?: string | null } = {};
    if (applySeason) patch.season = applySeason;
    if (applyPattern !== '__keep') patch.patternId = applyPattern === 'none' ? null : applyPattern;
    if (patch.season === undefined && patch.patternId === undefined) return;
    setClassBusy(true);
    try { await classifyItems(classTargetIds, patch); loadClassif(); loadPatterns(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذّر التصنيف'); }
    finally { setClassBusy(false); }
  };
  const chipFor = (id: string) => {
    const v = classif?.info[id];
    if (!v) return null;
    const pn = v.patternId === 'MIXED' ? 'أنماط متعددة' : v.patternId ? patterns.find((x) => x.id === v.patternId)?.name ?? '—' : null;
    const sn = v.season === 'MIXED' ? 'مواسم متعددة' : v.season === 'UNCLASSIFIED' ? null : SEASON_LABELS[v.season];
    if (!sn && !pn) return null;
    return (
      <div className="mt-1 flex flex-wrap gap-1">
        {sn && <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">{sn}</span>}
        {pn && <span className="rounded-full bg-violet-100 px-1.5 py-0.5 text-[10px] font-bold text-violet-800">{pn}</span>}
      </div>
    );
  };

  const searchResults = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return allCategoriesFlat
      .filter((n) => {
        const depth = depthFromRoot(n.id, byIdMap);
        const level = Math.min(4, depth + 1) as 1 | 2 | 3 | 4;
        const title = categoryUiTitle(n, level).toLowerCase();
        const code = stripImportLevelPrefix(n.code).toLowerCase();
        const name = stripImportLevelPrefix(n.name).toLowerCase();
        return title.includes(q) || code.includes(q) || name.includes(q) || n.code.toLowerCase().includes(q);
      })
      .slice(0, 40);
  }, [allCategoriesFlat, byIdMap, search]);
  const buildNodePath = useCallback((nodeId: string): string => {
    const parts: string[] = [];
    let cur = byIdMap.get(nodeId);
    let guard = 0;
    while (cur && guard < 8) {
      const depth = depthFromRoot(cur.id, byIdMap);
      const lvl = Math.min(4, depth + 1) as 1 | 2 | 3 | 4;
      const label = categoryUiTitle(cur, lvl) || cur.name || cur.code;
      if (label) parts.unshift(label);
      cur = cur.parent_id ? byIdMap.get(cur.parent_id) : undefined;
      guard += 1;
    }
    const prefix = stageTab === 'RAW' ? 'شجرة الخام' : 'شجرة الجاهز';
    return `${prefix} / ${parts.join(' / ')}`;
  }, [byIdMap, stageTab]);

  useEffect(() => {
    const id = pendingScrollId.current;
    if (!id) return;
    pendingScrollId.current = null;
    window.requestAnimationFrame(() => {
      byIdInPane(`cat-node-${id}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }, [childrenCache, selectedPath]);

  const quickKey = (level: number, parentId: string | null) => `${level}:${parentId ?? 'root'}`;

  const selectAt = (level: number, cat: ApiCategory) => {
    setSelectedPath((prev) => [...prev.slice(0, level), cat]);
    if (level < MAX_COLUMNS - 1) {
      void ensureChildren(cat.id);
    }
  };

  const openEdit = (cat: ApiCategory) => {
    setEditTarget(cat);
    setForm({ code: cat.code, name: cat.name, parent_id: cat.parent_id });
    setSaveError(null);
    setIsModalOpen(true);
  };

  const closeModal = () => {
    setIsModalOpen(false);
    setEditTarget(null);
  };

  const buildQuickPayload = (level: number, value: string, parentId: string | null): CategoryPayload => {
    const text = value.trim();
    if (level === 2) {
      return { name: text, code: '', parent_id: parentId, fabric_stage: stageRef.current || null };
    }
    return { name: text, code: text, parent_id: parentId, fabric_stage: stageRef.current || null };
  };

  const afterCreate = useCallback(
    (created: ApiCategory, level: number, parentId: string | null, inputKey: string) => {
      patchCache(parentId, (list) => [...list, created]);
      mergeFlat(created);
      setSelectedPath((prev) => [...prev.slice(0, level), created]);
      setQuickInputs((prev) => ({ ...prev, [inputKey]: '' }));
      if (level < MAX_COLUMNS - 1) {
        void ensureChildren(created.id);
      }
      pendingScrollId.current = created.id;
      window.requestAnimationFrame(() => quickInputRefs.current[inputKey]?.focus());
    },
    [ensureChildren, mergeFlat, patchCache],
  );

  const handleQuickSave = async (level: number, parentId: string | null) => {
    const key = quickKey(level, parentId);
    const value = quickInputs[key]?.trim() ?? '';
    if (!value || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const created = await createCategory(buildQuickPayload(level, value, parentId));
      afterCreate(created, level, parentId, key);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    try {
      if (editTarget) {
        const updated = await updateCategory(editTarget.id, form);
        const parentId = editTarget.parent_id;
        patchCache(parentId, (list) => list.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
        mergeFlat(updated);
        setSelectedPath((prev) => prev.map((c) => (c.id === updated.id ? { ...c, ...updated } : c)));
        const sync = updated.sync;
        if (sync && (sync.itemsUpdated > 0 || sync.colorsUpdated > 0 || (sync.cartelaColorsUpdated ?? 0) > 0)) {
          setSyncSummary(
            t('editSyncSummary', {
              items: sync.itemsUpdated,
              colors: sync.colorsUpdated,
              cartela: sync.cartelaColorsUpdated ?? 0,
            }),
          );
        }
      } else {
        const created = await createCategory({ ...form, fabric_stage: stageRef.current || null });
        const parentId = form.parent_id ?? null;
        const level = parentId ? depthFromRoot(parentId, byIdMap) + 1 : 0;
        afterCreate(created, level, parentId, quickKey(level, parentId));
      }
      closeModal();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (cat: ApiCategory) => {
    try {
      const res = await toggleCategoryStatus(cat.id);
      patchCache(cat.parent_id, (list) =>
        list.map((c) => (c.id === cat.id ? { ...c, is_active: res.is_active } : c)),
      );
      mergeFlat({ ...cat, is_active: res.is_active });
    } catch {
      /* no-op */
    }
  };

  const handleRemove = async (cat: ApiCategory) => {
    const reason = await ask(`سبب حذف «${cat.name}» (يُحذف فقط إن لم يكن له أي ارتباط؛ وتُحفظ نسخة قابلة للاستعادة)`, '', false);
    if (!reason || reason.trim().length < 3) return;
    try {
      let r: { removed: number };
      try { r = await removeCategoryNode(cat.id, reason.trim()); }
      catch (e) {
        if (e instanceof Error && /فرع تحته/.test(e.message) && window.confirm(`${e.message}\nهل تحذف الفروع الفارغة معه؟`)) r = await removeCategoryNode(cat.id, reason.trim(), true);
        else throw e;
      }
      setSelectedPath((p) => { const i = p.findIndex((x) => x.id === cat.id); return i >= 0 ? p.slice(0, i) : p; });
      window.alert(`تم الحذف (${r.removed} عقدة). النسخة محفوظة للاستعادة.`);
      await loadRoots(true);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : 'تعذّر الحذف');
    }
  };

  const columns: { level: number; title: string; parentId: string | null; nodes: ApiCategory[] }[] = [
    {
      level: 0,
      title: COLUMN_LABELS[0],
      parentId: null,
      nodes: childrenCache[ROOT_KEY] ?? [],
    },
  ];
  if (selectedPath[0]) {
    columns.push({
      level: 1,
      title: `${COLUMN_LABELS[1]} — ${categoryUiTitle(selectedPath[0], 1)}`,
      parentId: selectedPath[0].id,
      nodes: nodesForColumn(childrenCache[cacheKey(selectedPath[0].id)] ?? [], 1),
    });
  }
  if (selectedPath[1]) {
    columns.push({
      level: 2,
      title: `${COLUMN_LABELS[2]} — ${categoryUiTitle(selectedPath[1], 2)}`,
      parentId: selectedPath[1].id,
      nodes: nodesForColumn(childrenCache[cacheKey(selectedPath[1].id)] ?? [], 2),
    });
  }
  if (selectedPath[2]) {
    columns.push({
      level: 3,
      title: `${COLUMN_LABELS[3]} — ${categoryUiTitle(selectedPath[2], 3)}`,
      parentId: selectedPath[2].id,
      nodes: sortColorEntries(childrenCache[cacheKey(selectedPath[2].id)] ?? [], (n) => stripImportLevelPrefix(n.code) || stripImportLevelPrefix(n.name), (n) => stripImportLevelPrefix(n.name), colorSort, (n) => n.id),
    });
  }

  const parentOptions = [
    { id: '', name: t('noParentLevelOption') },
    ...allCategoriesFlat
      .filter((c) => !editTarget || c.id !== editTarget.id)
      .filter((c) => depthFromRoot(c.id, byIdMap) <= 2)
      .map((c) => ({
        id: c.id,
        name: `${categoryUiTitle(c, (depthFromRoot(c.id, byIdMap) + 1) as 1 | 2 | 3 | 4)} (${depthFromRoot(c.id, byIdMap) === 0 ? COLUMN_LABELS[0] : depthFromRoot(c.id, byIdMap) === 1 ? COLUMN_LABELS[1] : depthFromRoot(c.id, byIdMap) === 2 ? COLUMN_LABELS[2] : COLUMN_LABELS[3]})`,
      })),
  ];

  const breadcrumb = selectedPath
    .map((c, i) => categoryUiTitle(c, (i + 1) as 1 | 2 | 3 | 4))
    .join(' › ');

  return (
    <div className={embedded ? 'flex h-full min-h-0 flex-col gap-2 overflow-hidden' : fullscreen ? 'fixed inset-0 z-40 flex flex-col gap-2 overflow-hidden bg-slate-100 p-3' : 'flex h-[calc(100vh-100px)] flex-col gap-3'}>
      {dialog}
      <div className="flex justify-between items-start shrink-0 gap-3 flex-wrap">
        <div>
          <h2 className={`text-2xl font-bold text-slate-900 ${embedded ? 'hidden' : ''}`}>{t('pageTitle')}</h2>
          <p className={`text-slate-500 mt-1 text-sm ${fullscreen || embedded ? 'hidden' : ''}`}>
            {t('pageSubtitlePrefix')} <strong>{t('levelMaterialName')}</strong> {t('pageSubtitleArrow')} <strong>{t('levelMaterialCode')}</strong> {t('pageSubtitleArrow')} <strong>{t('levelColor')}</strong> {t('pageSubtitleArrow')}{' '}
            <strong>{t('levelColorCode')}</strong>. {t('quickAddHint')}
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border border-[#E5E3EB] bg-white p-1 text-xs sm:text-sm font-bold shadow-xs" data-testid="category-stage-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={stageTab === 'FINISHED'}
                onClick={() => setStageTab('FINISHED')}
                className={`rounded-lg px-3.5 py-1 transition ${stageTab === 'FINISHED' ? 'bg-[#54349A] text-white shadow-xs' : 'text-slate-600 hover:bg-[#F8F8FA]'}`}
              >
                شجرة الجاهز
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={stageTab === 'RAW'}
                onClick={() => setStageTab('RAW')}
                className={`rounded-lg px-3.5 py-1 transition ${stageTab === 'RAW' ? 'bg-amber-700 text-white shadow-xs' : 'text-slate-600 hover:bg-[#F8F8FA]'}`}
              >
                شجرة الخام
              </button>
            </div>
            <span className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-800">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              الباركودات التاريخية محمية
            </span>
            <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 cursor-pointer" data-testid="category-show-inactive">
              <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} className="accent-[#54349A]" />
              إظهار المعطّل والمؤرشف
            </label>
          </div>
          {stageTab === 'RAW' && (
            <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-1.5 text-xs font-medium text-amber-900">
              قماش خام: الشجرة منفصلة تماماً عن الجاهز، ولا يُختلَق كود لون تلقائياً للألوان الخام غير المكوَّدة.
            </p>
          )}
          {breadcrumb ? (
            <p className="text-xs text-[#54349A] mt-2 bg-[#54349A]/[0.06] inline-block px-2.5 py-1 rounded-lg font-medium">
              {t('currentPathLabel', { path: breadcrumb })}
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setSyncConfirmOpen(true)}
            disabled={autoSyncing || !has('taxonomy.edit')}
            data-testid="categories-sync-btn"
            className="px-3 py-2 rounded-lg text-xs sm:text-sm font-bold border border-[#E5E3EB] bg-white text-[#54349A] hover:bg-[#54349A]/[0.06] disabled:opacity-60 transition"
            title={t('syncFromMaterialsTitle')}
          >
            {autoSyncing ? t('syncing') : 'مزامنة (مع معاينة)'}
          </button>
          <button
            type="button"
            onClick={() => {
              void refreshKeepingPath();
            }}
            className="p-2 text-slate-500 hover:text-[#54349A] hover:bg-[#54349A]/[0.06] rounded-lg transition"
            title={t('refresh')}
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            className="p-2 text-slate-500 hover:text-[#54349A] hover:bg-[#54349A]/[0.06] rounded-lg transition"
            title={fullscreen ? 'إنهاء ملء الشاشة (Esc)' : 'ملء الشاشة'}
            data-testid="category-fullscreen"
          >
            {fullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
          <div className="relative w-full sm:w-auto max-w-xs">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              data-testid="categories-search-input"
              placeholder={t('quickSearchPlaceholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pr-9 pl-4 py-2 bg-white border border-[#E5E3EB] rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-[#54349A]/20 focus:border-[#54349A] w-full sm:w-56"
            />
          </div>
        </div>
      </div>

      {error && (
        <div className="shrink-0 p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-700 text-sm">{error}</div>
      )}
      {saveError && !isModalOpen && (
        <div className="shrink-0 p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-700 text-sm">{saveError}</div>
      )}
      {syncSummary && (
        <div className="shrink-0 p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-700 text-sm">
          {syncSummary}
        </div>
      )}

      {search.trim() ? (
        <div data-testid="categories-search-results" className="shrink-0 rounded-xl border border-[#54349A]/25 bg-[#54349A]/[0.03] overflow-hidden">
          <div className="px-4 py-2 border-b border-[#E5E3EB] flex justify-between items-center text-sm">
            <span className="font-bold text-[#242333]">{t('searchResultsTitle')} — بالمسار الكامل</span>
            <span className="text-[#54349A] text-xs font-bold">{t('resultsCount', { count: searchResults.length })}</span>
          </div>
          <div className="max-h-44 overflow-y-auto divide-y divide-[#E5E3EB]">
            {searchResults.length === 0 ? (
              <p className="p-4 text-sm text-slate-500 text-center">{t('noResults')}</p>
            ) : (
              searchResults.map((r) => {
                const depth = depthFromRoot(r.id, byIdMap);
                const level = Math.min(4, depth + 1) as 1 | 2 | 3 | 4;
                const subtitle = categoryUiSubtitle(r, level);
                const fullPath = buildNodePath(r.id);
                return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => {
                    void expandToCategory(r.id);
                    setSearch('');
                  }}
                  className="w-full text-right px-4 py-2 hover:bg-white text-sm flex flex-col gap-0.5 transition"
                >
                  <div className="flex justify-between items-center gap-2">
                    <span className="font-bold text-[#242333]">{categoryUiTitle(r, level)}</span>
                    {subtitle ? (
                      <span className="text-xs font-mono text-slate-500 shrink-0"><bdi dir="ltr">{subtitle}</bdi></span>
                    ) : null}
                  </div>
                  <span className="text-[11px] font-medium text-[#54349A] truncate">{fullPath}</span>
                </button>
              ); })
            )}
          </div>
        </div>
      ) : null}

      <div className="shrink-0 space-y-1.5 rounded-xl border border-slate-200 bg-white p-2 text-xs" data-testid="classification-bar">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-bold text-slate-600">الموسم:</span>
          {(['', ...SEASON_ORDER] as Array<FabricSeason | ''>).map((x) => (
            <button key={x || 'all'} type="button" onClick={() => setSeasonF(x)}
              className={`rounded-full px-3 py-1 font-bold ${seasonF === x ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
              {x ? SEASON_LABELS[x] : 'الكل'}
            </button>
          ))}
          <span className="mr-3 font-bold text-slate-600">النمط:</span>
          <select value={patternF} onChange={(e) => setPatternF(e.target.value)} aria-label="نمط القماش"
            className="rounded-lg border border-slate-300 bg-white px-2 py-1">
            <option value="">الكل</option>
            <option value="none">غير مصنف</option>
            {patterns.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
          {(seasonF || patternF) && (
            <button type="button" onClick={() => { setSeasonF(''); setPatternF(''); }} className="rounded-lg bg-slate-800 px-3 py-1 font-bold text-white">عرض الجميع (إلغاء الفلاتر)</button>
          )}
          <span className="mr-auto flex flex-wrap items-center gap-2"><ColorSortSelect value={colorSort} onChange={setColorSort} compact /><PatternManager onChanged={loadPatterns} /></span>
        </div>
        {classTarget && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg bg-indigo-50 p-2">
            <span className="font-bold text-indigo-900">
              {selectedPath[1] ? 'تصنيف الكود المحدد' : 'تصنيف كل أكواد الخامة المحددة'}: {categoryUiTitle(classTarget, selectedPath[1] ? 2 : 1)}
              {classTargetIds.length ? ` (${classTargetIds.length})` : ' — لا خامات مطابقة'}
            </span>
            <select value={applySeason} onChange={(e) => setApplySeason(e.target.value as FabricSeason | '')} aria-label="الموسم الجديد" className="rounded-lg border border-slate-300 bg-white px-2 py-1">
              <option value="">الموسم: بلا تغيير</option>
              {SEASON_ORDER.map((x) => <option key={x} value={x}>{SEASON_LABELS[x]}</option>)}
            </select>
            <select value={applyPattern} onChange={(e) => setApplyPattern(e.target.value)} aria-label="النمط الجديد" className="rounded-lg border border-slate-300 bg-white px-2 py-1">
              <option value="__keep">النمط: بلا تغيير</option>
              <option value="none">غير مصنف</option>
              {patterns.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
            <button type="button" disabled={classBusy || !classTargetIds.length || (!applySeason && applyPattern === '__keep')} onClick={() => void runClassify()}
              className="rounded-lg bg-indigo-600 px-3 py-1 font-bold text-white disabled:opacity-50">تطبيق</button>
          </div>
        )}
      </div>

      <div className="flex-1 rounded-xl bg-white border border-slate-200 shadow-sm overflow-hidden flex flex-col min-h-0">
        {initialLoading ? (
          <div className="flex-1 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-indigo-500" />
          </div>
        ) : (
          <div className="flex-1 flex gap-2 overflow-x-auto p-3 bg-slate-50 items-stretch min-h-0" dir="rtl">
            {columns.map((col) => {
              const colKey = cacheKey(col.parentId);
              const colFilter = columnFilters[colKey] ?? '';
              const visibleNodes = filterNodes(col.nodes, colFilter, col.level).filter((n) => !allowed || allowed.has(n.id));
              const colLoading = loadingParents.has(colKey);

              return (
                <div
                  key={col.level}
                  style={{ width: colWidths[col.level] ?? 280, minWidth: 180 }}
                  className="relative bg-white border border-slate-200 rounded-xl flex flex-col shrink-0 h-full shadow-sm overflow-hidden"
                >
                  <div
                    onMouseDown={(e) => startResize(col.level, e)}
                    className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-indigo-300/70"
                    title="اسحب لتغيير عرض العمود"
                    data-testid={`col-resizer-${col.level}`}
                  />
                  <div className="p-2 bg-slate-100 border-b border-slate-200 shrink-0 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="font-bold text-slate-800 text-sm leading-snug">{col.title}</h3>
                      <span className="bg-indigo-100 text-indigo-700 text-xs px-2 py-0.5 rounded-full font-bold shrink-0">
                        {col.nodes.length}
                      </span>
                    </div>
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-400 absolute right-2 top-2" />
                      <input
                        type="text"
                        value={colFilter}
                        onChange={(e) =>
                          setColumnFilters((prev) => ({ ...prev, [colKey]: e.target.value }))
                        }
                        placeholder={t('filterPlaceholder', { label: COLUMN_LABELS[col.level] })}
                        className="w-full pr-7 pl-2 py-1.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500"
                      />
                    </div>
                  </div>
                  <div
                    className="flex-1 overflow-y-auto p-2 space-y-1.5 bg-slate-50/50 min-h-0"
                    onScroll={(e) => { listScroll.current[colKey] = e.currentTarget.scrollTop; }}
                    ref={(el) => { if (el && listScroll.current[colKey] && el.scrollTop === 0 && !el.dataset.restored) { el.scrollTop = listScroll.current[colKey]; el.dataset.restored = '1'; } }}
                  >
                    {colLoading && col.nodes.length === 0 ? (
                      <div className="py-8 text-center">
                        <Loader2 className="w-5 h-5 animate-spin inline text-indigo-500" />
                      </div>
                    ) : null}
                    {visibleNodes.map((node) => {
                      const isSelected = selectedPath[col.level]?.id === node.id;
                      const catLevel = columnCategoryLevel(col.level);
                      const title = categoryUiTitle(node, catLevel);
                      const subtitle = categoryUiSubtitle(node, catLevel);
                      return (
                        <div
                          key={node.id}
                          id={`cat-node-${node.id}`}
                          onClick={() => selectAt(col.level, node)}
                          className={`px-2.5 py-2 rounded-lg border transition-all cursor-pointer flex justify-between items-center group
                          ${
                            isSelected
                              ? 'bg-indigo-600 text-white border-indigo-700 shadow-md'
                              : `bg-white border-slate-200 hover:border-indigo-400 hover:shadow-sm ${!node.is_active ? 'opacity-50' : ''}`
                          }`}
                        >
                          <div>
                            <p className="font-bold text-sm">{title}</p>
                            {subtitle ? (
                              <p
                                className={`text-xs mt-0.5 font-mono ${isSelected ? 'text-indigo-200' : 'text-slate-400'}`}
                              >
                                {subtitle}
                              </p>
                            ) : null}
                            {col.level <= 1 ? chipFor(node.id) : null}
                          </div>
                          <div className="flex items-center gap-1">
                            {isSelected && has('taxonomy.edit') && (
                              <button
                                type="button"
                                data-testid="edit-selected-node"
                                onClick={(e) => { e.stopPropagation(); openEdit(node); }}
                                className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-1 text-xs font-bold text-indigo-700 transition hover:bg-indigo-50"
                              >
                                <Pencil className="w-3.5 h-3.5" /> {t('editTitle')}
                              </button>
                            )}
                            {!isSelected && (
                              <div className="flex opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-all">
                                {has('taxonomy.edit') && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    openEdit(node);
                                  }}
                                  className="p-1.5 text-slate-400 hover:text-indigo-500 hover:bg-indigo-50 rounded-lg transition"
                                  title={t('editTitle')}
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                )}
                                {has('taxonomy.delete') && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleToggle(node);
                                  }}
                                  className={`p-1.5 rounded-lg transition ${node.is_active ? 'text-slate-400 hover:text-rose-500 hover:bg-rose-50' : 'text-slate-400 hover:text-emerald-600 hover:bg-emerald-50'}`}
                                  title={node.is_active ? t('disableTitle') : t('enableTitle')}
                                >
                                  {node.is_active ? <X className="w-3.5 h-3.5" /> : <Check className="w-3.5 h-3.5" />}
                                </button>
                                )}
                                {has('taxonomy.delete') && (
                                  <button
                                    type="button"
                                    onClick={(e) => { e.stopPropagation(); void handleRemove(node); }}
                                    className="p-1.5 rounded-lg text-slate-400 transition hover:text-rose-600 hover:bg-rose-50"
                                    title="حذف نهائي (بلا ارتباطات فقط، مع نسخة للاستعادة)"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                )}
                              </div>
                            )}
                            {isSelected && col.level < MAX_COLUMNS - 1 && (
                              <div className="bg-indigo-500/50 rounded p-1">
                                <ChevronLeft className="w-4 h-4 text-white" />
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {col.level === 0 && !colLoading && col.nodes.length === 0 ? (
                      <div
                        data-testid="empty-tree-sync-prompt"
                        className="rounded-xl border border-dashed border-[#54349A]/35 bg-[#54349A]/[0.04] p-3 text-center space-y-2"
                      >
                        <p className="text-xs font-medium text-slate-600">
                          لا توجد عقد في <b>{stageTab === 'RAW' ? 'شجرة الخام' : 'شجرة الجاهز'}</b> حالياً.
                        </p>
                        <button
                          type="button"
                          onClick={() => setSyncConfirmOpen(true)}
                          disabled={autoSyncing || !has('taxonomy.edit')}
                          data-testid="empty-tree-sync-btn"
                          className="w-full rounded-lg bg-[#54349A] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#462983] disabled:opacity-60 transition"
                        >
                          {autoSyncing ? t('syncing') : 'مزامنة الخام والجاهز من الأصناف'}
                        </button>
                      </div>
                    ) : null}
                    {colFilter && visibleNodes.length === 0 && col.nodes.length > 0 ? (
                      <p className="text-xs text-slate-400 text-center py-4">{t('noFilterMatch')}</p>
                    ) : null}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleQuickSave(col.level, col.parentId);
                      }}
                      className="rounded-xl border-2 border-dashed border-slate-200 bg-white p-2 focus-within:border-indigo-400 sticky bottom-0"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          ref={(el) => {
                            quickInputRefs.current[quickKey(col.level, col.parentId)] = el;
                          }}
                          type="text"
                          value={quickInputs[quickKey(col.level, col.parentId)] ?? ''}
                          onChange={(e) =>
                            setQuickInputs((prev) => ({
                              ...prev,
                              [quickKey(col.level, col.parentId)]: e.target.value,
                            }))
                          }
                          placeholder={t('addLabel', { label: COLUMN_LABELS[col.level] })}
                          className="min-w-0 flex-1 bg-transparent px-2 py-2 text-sm font-bold outline-none"
                        />
                        <button
                          type="submit"
                          disabled={saving || !(quickInputs[quickKey(col.level, col.parentId)] ?? '').trim()}
                          className="p-2 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 disabled:opacity-40"
                          title={t('saveTitle')}
                        >
                          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {isModalOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
              <h3 className="font-bold text-lg">{editTarget ? t('editCategoryTitle') : t('addNewCategoryTitle')}</h3>
              <button type="button" onClick={closeModal} className="text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSave} className="p-6 space-y-4">
              {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('nameLabel')}</label>
                  <input
                    type="text"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    placeholder={t('namePlaceholder')}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('codeLabel')}</label>
                  <input
                    type="text"
                    value={form.code}
                    onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    dir="ltr"
                    placeholder={t('codePlaceholder')}
                  />
                </div>
              </div>
              <p className="text-xs text-slate-500">{t('nameOrCodeHint')}</p>

              {editTarget && (
                <div data-testid="category-edit-preview" className="rounded-lg border border-[#54349A]/25 bg-[#F8F8FA] p-2.5 text-xs space-y-1">
                  <div className="font-bold text-[#54349A]">معاينة الأثر قبل الحفظ (قبل ← بعد)</div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded border border-[#E5E3EB] bg-white px-2 py-0.5 text-slate-600">
                      قبل: <b>{editTarget.name || '—'}</b> (<bdi dir="ltr">{editTarget.code || 'بلا كود'}</bdi>)
                    </span>
                    <span className="font-bold text-[#54349A]">←</span>
                    <span className="rounded border border-[#54349A]/30 bg-[#54349A]/[0.06] px-2 py-0.5 text-[#242333]">
                      بعد: <b>{form.name.trim() || '—'}</b> (<bdi dir="ltr">{form.code.trim() || 'بلا كود'}</bdi>)
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    لا تتغيّر الباركودات التاريخية أو الكميات. {stageTab === 'RAW' ? 'قماش خام: لا يُختلَق كود لون تلقائياً.' : ''}
                  </p>
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('levelParentLabel')}</label>
                <select
                  value={form.parent_id || ''}
                  onChange={(e) => setForm((f) => ({ ...f, parent_id: e.target.value || null }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-[#54349A]/20 focus:border-[#54349A] focus:outline-none"
                >
                  {parentOptions.map((o) => (
                    <option key={o.id || 'root'} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-slate-500 mt-1">{t('maxLevelsHint')}</p>
              </div>
              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={closeModal}
                  className="px-4 py-2 border border-[#E5E3EB] text-slate-700 rounded-lg hover:bg-[#F8F8FA] text-sm font-bold"
                >
                  {t('cancel')}
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-[#54349A] text-white rounded-lg hover:bg-[#462983] text-sm font-bold flex items-center gap-2 disabled:opacity-60"
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {editTarget ? t('saveChanges') : t('addCategory')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {syncConfirmOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50" dir="rtl" data-testid="sync-preview-modal">
          <div className="bg-white rounded-xl border border-[#E5E3EB] shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#E5E3EB] flex justify-between items-center bg-[#F8F8FA]">
              <h3 className="font-black text-sm text-[#242333]">معاينة أثر المزامنة قبل التنفيذ</h3>
              <button type="button" onClick={() => setSyncConfirmOpen(false)} aria-label="إغلاق" className="text-slate-400 hover:text-slate-700">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs sm:text-sm text-slate-700">
              <p>
                ستُقرأ الأصناف والألوان المسجّلة لإضافة العقد الناقصة إلى <b>شجرتي الخام والجاهز معاً</b> (مع بقاء كل مرحلة معزولة في شجرتها الخاصة).
              </p>
              <ul className="space-y-1.5 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] p-3 text-xs font-medium text-[#242333]">
                <li>• تشمل المزامنة أصناف الخام والجاهز معاً، وتُضاف كل عقدة إلى شجرة مرحلتها دون خلط.</li>
                <li>• لا تُعدَّل أي باركودات تاريخية أو كميات أو تكاليف.</li>
                <li>• لا تُدمَج شجرة الخام مع شجرة الجاهز.</li>
                <li>• لا يُختلَق كود لون تلقائياً للألوان الخام غير المكوَّدة.</li>
                <li>• يظهر ملخص النتائج بعد إتمام المزامنة مباشرةً.</li>
              </ul>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSyncConfirmOpen(false)}
                  className="rounded-lg border border-[#E5E3EB] bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-[#F8F8FA]"
                >
                  إلغاء
                </button>
                <button
                  type="button"
                  disabled={autoSyncing}
                  onClick={() => {
                    setSyncConfirmOpen(false);
                    void syncCategoriesFromImportedItems();
                  }}
                  className="rounded-lg bg-[#54349A] px-4 py-2 text-xs font-bold text-white hover:bg-[#462983] disabled:opacity-60"
                >
                  تأكيد المزامنة الآن
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
