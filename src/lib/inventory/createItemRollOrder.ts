import { halfKey } from '../workspace/sideHalf';

export interface DraftRollSummaryInput {
  byWeight?: boolean;
  lengthType?: 'meter' | 'yard';
  length: number;
  weight: number;
}

export interface DraftRollsSummary {
  count: number;
  /** مجموع أمتار الأتواب المقاسة بالمتر/الياردة (محوّلة للمتر) فقط — منفصل عن الكيلو. */
  totalMeters: number;
  /** مجموع كيلو الأتواب المقاسة بالوزن فقط — منفصل عن المتر. */
  totalKg: number;
  /** مجموع الوزن الفعلي المسجّل لجميع الأتواب بالكيلو. */
  actualKg: number;
}

/**
 * ينقل توباً صفاً واحداً لأعلى في القائمة دون تعديل باركوده أو أي حقل آخر فيه.
 */
export function moveRollUp<T>(rolls: readonly T[], index: number): T[] {
  if (index <= 0 || index >= rolls.length) return [...rolls];
  const next = [...rolls];
  const prev = next[index - 1];
  next[index - 1] = next[index];
  next[index] = prev;
  return next;
}

/**
 * ينقل توباً صفاً واحداً لأسفل في القائمة دون تعديل باركوده أو أي حقل آخر فيه.
 */
export function moveRollDown<T>(rolls: readonly T[], index: number): T[] {
  if (index < 0 || index >= rolls.length - 1) return [...rolls];
  const next = [...rolls];
  const after = next[index + 1];
  next[index + 1] = next[index];
  next[index] = after;
  return next;
}

/**
 * ينقل توباً بحسب localId خطوة لأعلى أو لأسفل في الترتيب الأصلي للقائمة.
 */
export function moveRollById<T extends { localId: string }>(
  rolls: readonly T[],
  localId: string,
  direction: 'up' | 'down',
): T[] {
  const idx = rolls.findIndex((r) => r.localId === localId);
  if (idx < 0) return [...rolls];
  return direction === 'up' ? moveRollUp(rolls, idx) : moveRollDown(rolls, idx);
}

/**
 * يدرج توباً جديداً مباشرة بعد التوب المحدّد (أو في نهاية القائمة إن لم يُحدّد هدف).
 * لا يغيّر باركود أي توب موجود إطلاقاً.
 */
export function insertRollAfterId<T extends { localId: string }>(
  rolls: readonly T[],
  afterLocalId: string | null | undefined,
  newRoll: T,
): T[] {
  if (!afterLocalId) return [...rolls, newRoll];
  const idx = rolls.findIndex((r) => r.localId === afterLocalId);
  if (idx < 0) return [...rolls, newRoll];
  return [...rolls.slice(0, idx + 1), newRoll, ...rolls.slice(idx + 1)];
}

/**
 * يبني خريطة المسلسل الثابت (1، 2، 3...) بحسب الترتيب الأصلي للقائمة فقط.
 * الفرز المعروض (خامة/لون/الأحدث) وحجوزات مستخدمين آخرين لا تغيّر هذا الرقم أبداً.
 */
export function buildCanonicalSerialMap<T extends { localId: string }>(
  rolls: readonly T[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < rolls.length; i += 1) {
    map.set(rolls[i].localId, i + 1);
  }
  return map;
}

/**
 * يحسب عدد الأتواب ومجموع المتر والكيلو منفصلين بلا تحويل بينهما.
 */
export function summarizeDraftRolls(rolls: readonly DraftRollSummaryInput[]): DraftRollsSummary {
  let totalMeters = 0;
  let totalKg = 0;
  let actualKg = 0;
  for (const r of rolls) {
    const len = Number(r.length) || 0;
    const wt = Number(r.weight) || 0;
    if (r.byWeight) {
      totalKg += wt > 0 ? wt : len;
    } else {
      totalMeters += r.lengthType === 'yard' ? len * 0.9144 : len;
    }
    if (wt > 0) actualKg += wt;
  }
  return {
    count: rolls.length,
    totalMeters: Math.round(totalMeters * 100) / 100,
    totalKg: Math.round(totalKg * 100) / 100,
    actualKg: Math.round(actualKg * 100) / 100,
  };
}

export const CREATE_ITEM_DRAFT_ORDER_PREFIX = 'clotex.createItem.draftOrder.v1:';

function sanitizeKeySegment(value: string | null | undefined): string {
  return String(value ?? '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * يبني مفتاح مسودة ترتيب الأتواب معزولاً بالفرع والمستخدم ونطاق العملية.
 * يرجع null إذا لم يُعرف companyId أو userId أو scope حتى لا تُستعاد أو تُحفظ مسودة بلا هوية.
 */
export function buildCreateItemDraftOrderKey(
  companyId: string | null | undefined,
  userId: string | null | undefined,
  scope: string | null | undefined,
): string | null {
  const c = sanitizeKeySegment(companyId);
  const u = sanitizeKeySegment(userId);
  const s = sanitizeKeySegment(scope);
  if (!c || !u || !s) return null;
  return halfKey(`${CREATE_ITEM_DRAFT_ORDER_PREFIX}${c}:${u}:${s}`);
}

export type MinimalStorage = Pick<Storage, 'length' | 'key' | 'removeItem'>;

/**
 * يمسح جميع مفاتيح مسودات ترتيب الأتواب ذات البادئة clotex.createItem.draftOrder.v1:
 * (يُستدعى داخل clearNavState عند تسجيل الدخول أو الخروج أو تبديل الفرع).
 */
export function clearAllCreateItemDraftOrders(
  storage?: MinimalStorage | null,
): number {
  const target = storage === undefined
    ? (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
    : storage;
  if (!target) return 0;
  const toRemove: string[] = [];
  try {
    for (let i = 0; i < target.length; i += 1) {
      const k = target.key(i);
      if (k && k.startsWith(CREATE_ITEM_DRAFT_ORDER_PREFIX)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      target.removeItem(k);
    }
  } catch {
    /* ignore storage errors */
  }
  return toRemove.length;
}

export interface CreateItemDraftSnapshot<T> {
  version: 1;
  draftId: string;
  rolls: T[];
}

export function serializeCreateItemDraftSnapshot<T>(
  draftId: string,
  rolls: readonly T[],
): string {
  const payload: CreateItemDraftSnapshot<T> = {
    version: 1,
    draftId,
    rolls: [...rolls],
  };
  return JSON.stringify(payload);
}

export function restoreCreateItemDraftSnapshot<T extends { localId?: unknown; barcode?: unknown }>(
  raw: string | null | undefined,
): CreateItemDraftSnapshot<T> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CreateItemDraftSnapshot<T>>;
    if (parsed?.version !== 1 || typeof parsed.draftId !== 'string' || !Array.isArray(parsed.rolls)) {
      return null;
    }
    const validRolls = parsed.rolls.filter(
      (r): r is T => Boolean(r && typeof r === 'object' && typeof (r as { localId?: unknown }).localId === 'string'),
    );
    return {
      version: 1,
      draftId: parsed.draftId,
      rolls: validRolls,
    };
  } catch {
    return null;
  }
}
