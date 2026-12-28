import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiRequestError } from '../../lib/api/client';
import { fetchCartelaQuickInquiry, listCartelaLabels, type CartelaQuickInquiryResult } from '../../lib/api/cartelaApi';
import { lookupCartelaScan, type CartelaAmbiguousCandidate, type CartelaColorLookupResult } from '../../lib/api/cartelaColorApi';
import { scanCartelaCopy, type ScannedCopy } from '../../lib/api/cartelaCustodyApi';
import { getFabricItem, getInquiryColors, listFabricItems } from '../../lib/api/fabricItemsApi';
import { bulkLookupRolls, listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { buildColorRows, colorKey, groupMaterials, materialKey, type ColorRow, type KnownColor, type MaterialHit } from '../../lib/inventory/inquiryModel';
import { canIncludeMissingRollInBalance, isRollHeld } from '../../lib/inventory/rollAvailability';
import { useLiveRefresh } from '../../lib/liveSync';
import { displayItemCode } from '../../lib/importDisplay';
import { matchRank } from '../../lib/searchNormalize';
import { EMPTY_CLASS_FILTER, type ClassFilter } from '../inventory/ClassificationFilter';

const SEARCH_LIMIT = 500;
const DETAIL_LIMIT = 50000;

export interface FoundRoll { roll: FabricRollDto; held: boolean }
interface Found {
  hits: MaterialHit[];
  /** وصل البحث إلى حد الأتواب المجلوبة: الأرصدة في القائمة جزئية، وتُقرأ كاملة عند فتح الخامة. */
  partial: boolean;
  roll: FoundRoll | null;
  copy: ScannedCopy | null;
  cartela: CartelaColorLookupResult | null;
  choices: CartelaAmbiguousCandidate[];
}
export interface MaterialDetail { hit: MaterialHit; rolls: FabricRollDto[]; colors: ColorRow[]; card: CartelaQuickInquiryResult | null }

const NOTHING: Found = { hits: [], partial: false, roll: null, copy: null, cartela: null, choices: [] };
const cartelaUsable = (c: CartelaColorLookupResult | null): c is CartelaColorLookupResult & { fabric_item_id: string } =>
  c?.lifecycle === 'active' && !c.color_archived && Boolean(c.fabric_item_id);

/** التوب المطابق تماماً لما كُتب، ولو كان مباعاً أو موقوفاً. الموقوف يُعرف من الخادم: لا يعود ضمن المتاح. */
async function findRoll(value: string, listed: FabricRollDto[]): Promise<FoundRoll | null> {
  const same = (r: FabricRollDto) => (r.barcode ?? '').trim().toLowerCase() === value.toLowerCase();
  const stocked = listed.find(same);
  if (stocked) return { roll: stocked, held: isRollHeld(stocked) };
  if (/\s/.test(value) || value.length < 3) return null;
  const roll = (await bulkLookupRolls([value]).catch(() => [])).find(same);
  if (!roll) return null;
  if (isRollHeld(roll)) return { roll, held: true };
  if (roll.status !== 'AVAILABLE' && roll.status !== 'RESERVED') return { roll, held: false };
  const free = await listFabricRolls({ barcode: roll.barcode, onlyAvailable: true, pageSize: 10 }).then((r) => r.data.some((x) => x.id === roll.id)).catch(() => false);
  return { roll, held: !free };
}

/** الخامة نفسها قد تكون مسجَّلة بأكثر من بطاقة: التوب والكارتيلة يعرضان رصيدها كاملاً كما يعرضه البحث بالاسم. */
async function withTwins(hit: MaterialHit): Promise<MaterialHit> {
  const items = await listFabricItems({ search: hit.name, pageSize: 200, status: 'active' }).then((r) => r.data).catch(() => []);
  const twins = groupMaterials([], items).find((h) => h.key === hit.key);
  return twins ? { ...hit, itemIds: [...new Set([...hit.itemIds, ...twins.itemIds])] } : hit;
}

/** بحث واحد لكل ما يُكتب أو يُمسح: خامة، كود، لون، كارتيلة، نسخة KC، توب. */
export function useInquiry(initial: string) {
  const { t } = useTranslation('materialInquiry');
  const [query, setQuery] = useState(initial);
  const [filter, setFilter] = useState<ClassFilter>(EMPTY_CLASS_FILTER);
  const [found, setFound] = useState<Found>(NOTHING);
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'failed'>('idle');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<MaterialHit | null>(null);
  const [color, setColor] = useState<string | null>(null);
  const [detail, setDetail] = useState<MaterialDetail | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);
  const [detailTick, setDetailTick] = useState(0);
  const request = useRef(0);
  const lastRun = useRef('');

  const reset = useCallback(() => {
    request.current += 1; lastRun.current = '';
    setFound(NOTHING); setStatus('idle'); setNotice(''); setSelected(null); setColor(null); setDetail(null); setDetailFailed(false);
  }, []);

  const run = useCallback(async (raw: string) => {
    const value = raw.trim();
    const id = ++request.current;
    lastRun.current = value;
    setStatus('loading'); setNotice('');
    const cls = { season: filter.season || undefined, patternId: filter.patternId || undefined };
    const next: Found = { ...NOTHING };
    let scannedColor: string | null = null;
    try {
      if (/^KC\d+/i.test(value)) {
        next.copy = await scanCartelaCopy(value).catch(() => null);
        if (next.copy) {
          const { serialNo, colorCode } = next.copy;
          next.cartela = await (colorCode ? lookupCartelaScan(`${serialNo}-${colorCode}`).catch(() => lookupCartelaScan(serialNo)) : lookupCartelaScan(serialNo)).catch(() => null);
        }
      }
      if (!next.copy) {
        const [rolls, items, cartela] = await Promise.allSettled([
          listFabricRolls({ search: value, onlyAvailable: true, pageSize: SEARCH_LIMIT, ...cls }),
          listFabricItems({ search: value, pageSize: 50, status: 'active', ...cls }),
          lookupCartelaScan(value),
        ]);
        if (id !== request.current) return;
        if (cartela.status === 'rejected' && cartela.reason instanceof ApiRequestError && cartela.reason.statusCode === 409) {
          const details = (cartela.reason.body as { details?: unknown } | undefined)?.details;
          setFound({ ...NOTHING, choices: Array.isArray(details) ? details as CartelaAmbiguousCandidate[] : [] });
          setSelected(null); setDetail(null); setColor(null); setNotice(cartela.reason.message); setStatus('done');
          return;
        }
        if (rolls.status === 'rejected' && items.status === 'rejected') throw rolls.reason;
        next.cartela = cartela.status === 'fulfilled' ? cartela.value : null;
        const listed = rolls.status === 'fulfilled' ? rolls.value.data : [];
        if (!next.cartela) {
          next.roll = await findRoll(value, listed);
          next.hits = groupMaterials(listed, items.status === 'fulfilled' ? items.value.data : []);
          next.partial = rolls.status === 'fulfilled' && rolls.value.total > listed.length;
          // «TOKYO 349» اسم ورقم دسان معاً، والخادم يبحث بالعبارة كاملة في حقل واحد: نبحث بأول كلمة ونطابق البقية هنا
          const words = value.split(/\s+/).filter(Boolean);
          if (!next.roll && !next.hits.length && words.length > 1) {
            const [byRoll, byItem] = await Promise.all([
              listFabricRolls({ search: words[0], onlyAvailable: true, pageSize: SEARCH_LIMIT, ...cls }),
              listFabricItems({ search: words[0], pageSize: 200, status: 'active', ...cls }),
            ]);
            if (id !== request.current) return;
            next.hits = groupMaterials(byRoll.data, byItem.data).filter((hit) => matchRank(value, [hit.name, hit.code]) !== null);
            next.partial = next.hits.length > 0 && byRoll.total > byRoll.data.length;
          }
        }
      }
      if (cartelaUsable(next.cartela)) {
        const item = await getFabricItem(next.cartela.fabric_item_id);
        next.hits = groupMaterials([], [item]);
        const swatch = next.cartela.color;
        if (swatch) scannedColor = colorKey(swatch.name_ar || swatch.name_tr, swatch.color_code);
      } else if (next.roll) {
        const { roll } = next.roll;
        const key = materialKey(roll.item_name, displayItemCode(roll.internal_code, roll.supplier_code_item));
        const own = groupMaterials([roll], []);
        next.hits = next.hits.filter((hit) => hit.key === key);
        if (!next.hits.length) next.hits = own;
        next.partial = false;
        scannedColor = colorKey(roll.color_name_ar || roll.color_name_tr, roll.color_code);
      }
      if (next.hits.length === 1) next.hits = [await withTwins(next.hits[0])];
      if (id !== request.current) return;
      const only = next.hits.length === 1 ? next.hits[0] : null;
      setFound(next); setColor(scannedColor); setStatus('done'); setDetailFailed(false);
      setSelected(only);
      if (!only) setDetail(null);
    } catch {
      if (id !== request.current) return;
      setFound(NOTHING); setSelected(null); setDetail(null); setColor(null); setStatus('failed');
    }
  }, [filter]);

  // بحث فوري بلا زر؛ القراءة التي شغّلها Enter لا تُعاد بعد المهلة
  useEffect(() => {
    const value = query.trim();
    if (value.length < 2) { reset(); return undefined; }
    const timer = window.setTimeout(() => { if (value !== lastRun.current) void run(value); }, 350);
    return () => window.clearTimeout(timer);
  }, [query, run, reset]);
  const firstFilter = useRef(filter);
  useEffect(() => {
    if (firstFilter.current === filter) return;
    firstFilter.current = filter;
    if (lastRun.current) void run(lastRun.current);
  }, [filter, run]);

  const { roll: foundRoll, cartela } = found;
  useEffect(() => {
    if (!selected) return undefined;
    let alive = true;
    const load = async () => {
      const [lists, known, card] = await Promise.all([
        Promise.all(selected.itemIds.map((itemId) => listFabricRolls({ itemId, onlyAvailable: true, pageSize: DETAIL_LIMIT }))),
        Promise.all(selected.itemIds.map(getInquiryColors)),
        (cartelaUsable(cartela) ? Promise.resolve(cartela.id) : listCartelaLabels(selected.name)
          .then((cards) => cards.find((c) => c.fabric_item_id && selected.itemIds.includes(c.fabric_item_id))?.id))
          .then((id) => (id ? fetchCartelaQuickInquiry(id) : null)).catch(() => null),
      ]);
      if (!alive) return;
      const rolls = lists.flatMap((l) => l.data);
      // توب وزن بلا طول لا يعيده استعلام الرصيد
      if (foundRoll && !rolls.some((r) => r.id === foundRoll.roll.id) && canIncludeMissingRollInBalance(foundRoll.roll, !foundRoll.held)) rolls.unshift(foundRoll.roll);
      const swatches: KnownColor[] = (card?.colors ?? []).filter((c) => c.inCartela && c.colorName !== '—')
        .map((c) => ({ color_id: c.fabricColorId, name_ar: c.colorName, name_tr: '', color_code: c.colorCode === '—' ? '' : c.colorCode }));
      setDetail({ hit: selected, rolls, colors: buildColorRows(rolls, [...known.flat(), ...swatches]), card });
      setDetailFailed(false);
    };
    load().catch(() => { if (alive) setDetailFailed(true); });
    return () => { alive = false; };
  }, [selected, cartela, foundRoll, detailTick]);

  const refresh = useCallback(() => setDetailTick((n) => n + 1), []);
  useLiveRefresh(['inventory', 'reservations', 'sales'], refresh);

  const current = detail && selected && detail.hit === selected ? detail : null;
  const activeColor = useMemo(() => current?.colors.find((c) => c.key === color) ?? null, [current, color]);
  return {
    t, query, setQuery, filter, setFilter, found, status, notice, selected, select: (hit: MaterialHit | null) => { setSelected(hit); setColor(null); },
    color, setColor, activeColor, detail: current, detailFailed, refresh, run, reset, lastRun,
  };
}
