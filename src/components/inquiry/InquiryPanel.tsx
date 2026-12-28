import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, ChevronDown, ChevronLeft, ExternalLink, Layers, ListChecks, Loader2, Printer, Search, SlidersHorizontal, X } from 'lucide-react';
import { lookupCartelaScan } from '../../lib/api/cartelaColorApi';
import { scanCartelaCopy } from '../../lib/api/cartelaCustodyApi';
import { listFabricItems } from '../../lib/api/fabricItemsApi';
import { bulkLookupRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { colorKey, unitOf, type ColorRow, type HeldStock, type InquiryUnit, type MaterialHit } from '../../lib/inventory/inquiryModel';
import { getRollWeightKg, summarizeRollAvailability } from '../../lib/inventory/rollAvailability';
import { canAccessRoute } from '../../lib/permissionNav';
import { usePermissions } from '../../hooks/usePermissions';
import { BarcodeScanButton } from '../common/BarcodeScanner';
import { BulkInquiryModal } from '../inventory/BulkInquiryModal';
import { ClassificationFilter, classFilterActive } from '../inventory/ClassificationFilter';
import { ColorInventoryStickersModal } from '../inventory/ColorInventoryStickersModal';
import { InventoryPrintOptionsModal } from '../inventory/InventoryPrintOptionsModal';
import { useInquiry, type FoundRoll } from './useInquiry';

type T = ReturnType<typeof useInquiry>['t'];
interface Amount { meters: number; kg: number }

const HITS_SHOWN = 30;
const CARD = 'rounded-xl border border-[#E5E3EB] bg-white';
const CHIP = 'inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 text-[13px] font-bold text-[#4C495E] hover:border-[#D9CEF0] hover:text-[#54349A]';
const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** الكمية بوحدة الخامة؛ المتر والكيلو لا يُجمعان ولا يُحوّلان. */
const Qty = ({ value, unit, t, className = '' }: { value: Amount; unit: InquiryUnit; t: T; className?: string }) => {
  const parts: Array<[number, string]> = unit === 'mixed' ? [[value.meters, t('unit.meter')], [value.kg, t('unit.kg')]] : [unit === 'kg' ? [value.kg, t('unit.kg')] : [value.meters, t('unit.meter')]];
  return (
    <span className={`tabular-nums ${className}`}>
      {parts.map(([n, label], i) => <React.Fragment key={label}>{i > 0 && ' '}<span className="whitespace-nowrap">{i > 0 && '+ '}<bdi dir="ltr">{fmt(n)}</bdi> {label}</span></React.Fragment>)}
    </span>
  );
};
const amount = (stock: ReturnType<typeof summarizeRollAvailability>, kind: 'physical' | 'reserved' | 'available'): Amount => ({ meters: stock.meters[kind], kg: stock.kg[kind] });
const rollAmount = (roll: FabricRollDto): Amount => (roll.entry_basis === 'WEIGHT' ? { meters: 0, kg: getRollWeightKg(roll) ?? 0 } : { meters: Number(roll.length_m) || 0, kg: 0 });
const rollUnit = (roll: FabricRollDto): InquiryUnit => (roll.entry_basis === 'WEIGHT' ? 'kg' : 'meter');

const STATUS_TONE: Record<string, string> = { AVAILABLE: 'text-emerald-700', RESERVED: 'text-amber-700', HELD: 'text-rose-700', DAMAGED: 'text-rose-700' };
const RollStatus = ({ roll, held = false, t }: { roll: FabricRollDto; held?: boolean; t: T }) => {
  const key = held ? 'HELD' : roll.status;
  const who = !held && roll.status === 'RESERVED' ? [roll.reservation_customer_name, roll.reservation_no].filter(Boolean).join(' · ') : '';
  return <span className={`font-bold ${STATUS_TONE[key] ?? 'text-[#68657A]'}`}>{t(`status.${key}`, { defaultValue: roll.status })}{who && <span className="font-semibold"> ({who})</span>}</span>;
};

const ColorName = ({ color, t }: { color: ColorRow; t: T }) => (
  <span className="min-w-0 break-words font-bold text-[#242333]">
    {color.name || t('color.none')}
    {color.code && <> <bdi dir="ltr" className="text-[12px] font-semibold text-[#68657A]">{color.code}</bdi></>}
  </span>
);

/** أتواب اللون موزعة على المستودع واللوط؛ رقم التوب يفتح تفاصيله في تبويب والاستعلام يبقى كما هو. */
const ColorPlaces = ({ color, highlight, onOpenRoll, t }: { color: ColorRow; highlight?: string; onOpenRoll: ((id: string) => void) | null; t: T }) => (
  <div className="space-y-2 border-t border-[#EFEDF4] bg-[#FBFAFD] px-3 py-2.5" data-testid="inquiry-places">
    {color.held.rolls > 0 && <HeldNote held={color.held} t={t} />}
    {!color.places.length && !color.held.rolls && <p className="text-[13px] text-[#68657A]">{t('color.soldOutHint')}</p>}
    {color.places.map((place) => (
      <div key={place.key}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-[12.5px] font-bold text-[#4C495E]">
          <span>{place.warehouse}{place.lot && <> · {t('lot')} <bdi dir="ltr">{place.lot}</bdi></>}</span>
          <span>{t('rolls', { count: place.stock.rolls.physical })}</span>
        </div>
        <ul className="mt-1 divide-y divide-[#EFEDF4] rounded-lg border border-[#EFEDF4] bg-white">
          {place.rolls.map((roll) => (
            <li key={roll.id} className={`grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-2.5 py-1.5 text-[13px] ${roll.id === highlight ? 'bg-[#F4F1FA]' : ''}`}>
              <span className="min-w-0">
                {onOpenRoll
                  ? <button type="button" onClick={() => onOpenRoll(roll.id)} className="font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{roll.barcode}</bdi></button>
                  : <bdi dir="ltr" className="font-bold text-[#242333]">{roll.barcode}</bdi>}
                <span className="ms-2 text-[12px]"><RollStatus roll={roll} t={t} /></span>
              </span>
              <Qty value={rollAmount(roll)} unit={rollUnit(roll)} t={t} className="font-bold text-[#242333]" />
            </li>
          ))}
        </ul>
      </div>
    ))}
  </div>
);

const HeldNote = ({ held, t }: { held: HeldStock; t: T }) => (
  <p data-testid="inquiry-held" className="flex flex-wrap items-center gap-1.5 text-[13px] font-bold text-rose-700">
    <AlertTriangle className="h-4 w-4 shrink-0" /> {t('held.label')} {t('rolls', { count: held.rolls })} · <Qty value={held} unit={held.meters && held.kg ? 'mixed' : held.kg ? 'kg' : 'meter'} t={t} />
  </p>
);

const ScannedRoll = ({ found: { roll, held }, onOpen, t }: { found: FoundRoll; onOpen: ((id: string) => void) | null; t: T }) => (
  <section data-testid="inquiry-roll" className="rounded-xl border border-[#D9CEF0] bg-[#F4F1FA] p-3">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <p className="text-[12px] font-bold text-[#54349A]">{t('roll.title')}</p>
        <p className="text-[17px] font-bold text-[#242333]"><bdi dir="ltr">{roll.barcode}</bdi></p>
      </div>
      <div className="text-end">
        <Qty value={rollAmount(roll)} unit={rollUnit(roll)} t={t} className="text-[17px] font-bold text-[#242333]" />
        <p className="text-[13px]" data-testid="inquiry-roll-status"><RollStatus roll={roll} held={held} t={t} /></p>
      </div>
    </div>
    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[13px] text-[#4C495E]">
      <span>
        {[roll.color_name_ar || t('color.none'), roll.color_code, roll.warehouse_name].filter(Boolean).join(' · ')}
        {roll.lot_no && <> · {t('lot')} <bdi dir="ltr">{roll.lot_no}</bdi></>}
      </span>
      {onOpen && <button type="button" onClick={() => onOpen(roll.id)} className="font-bold text-[#54349A] hover:underline">{t('roll.details')}</button>}
    </div>
  </section>
);

const HitList = ({ hits, partial, onPick, t }: { hits: MaterialHit[]; partial: boolean; onPick: (hit: MaterialHit) => void; t: T }) => (
  <section data-testid="inquiry-hits">
    <p className="mb-2 text-[13px] font-bold text-[#4C495E]">{t('hits.pick', { count: hits.length })}</p>
    <ul className="space-y-2">
      {hits.slice(0, HITS_SHOWN).map((hit) => (
        <li key={hit.key}>
          <button type="button" onClick={() => onPick(hit)} className={`${CARD} flex min-h-14 w-full items-center gap-3 px-3 py-2 text-start hover:border-[#54349A]`}>
            <span className="min-w-0 flex-1">
              <span className="block break-words text-[15px] font-bold text-[#242333]">{hit.name}</span>
              {hit.code && <bdi dir="ltr" className="text-[13px] font-semibold text-[#68657A]">{hit.code}</bdi>}
            </span>
            {hit.stock.rolls.physical > 0 ? (
              <span className="shrink-0 text-end text-[13px]">
                <Qty value={amount(hit.stock, 'available')} unit={hit.unit} t={t} className="block text-[15px] font-bold text-emerald-700" />
                <span className="text-[#68657A]">{t('rolls', { count: hit.stock.rolls.available })}</span>
              </span>
            ) : <span className="shrink-0 text-[13px] font-bold text-[#68657A]">{t(partial ? 'hits.unknown' : 'color.soldOut')}</span>}
            <ChevronLeft className="h-4 w-4 shrink-0 text-[#68657A] ltr:rotate-180" />
          </button>
        </li>
      ))}
    </ul>
    {(partial || hits.length > HITS_SHOWN) && <p className="mt-2 text-[13px] text-[#68657A]">{t(partial ? 'hits.partial' : 'hits.more', { shown: HITS_SHOWN })}</p>}
  </section>
);

type Show = 'all' | 'stocked' | 'soldOut';

/** استعلام موحّد للخامة واللون والتوب والكارتيلة: حقل واحد، ثم المتاح، ثم جدول ألوان واحد. */
export const InquiryPanel = ({ initialQuery, active, onLeave }: { initialQuery: string; active: boolean; onLeave: () => void }) => {
  const q = useInquiry(initialQuery);
  const { t, found, detail, activeColor, selected } = q;
  const navigate = useNavigate();
  const { user } = usePermissions();
  const inputRef = useRef<HTMLInputElement>(null);
  const [tools, setTools] = useState<'bulk' | 'print' | 'stickers' | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [show, setShow] = useState<Show>('all');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [lot, setLot] = useState('');

  // على الهاتف والماسح المحمول: لا لوحة مفاتيح حتى يلمس المستخدم الحقل بنفسه
  const [softKeyboard, setSoftKeyboard] = useState(() => !window.matchMedia('(pointer: coarse)').matches);
  const keys = useRef({ at: 0, burst: 0, scanned: false });
  useEffect(() => { if (active) inputRef.current?.focus({ preventScroll: true }); }, [active]);
  useEffect(() => { setShow('all'); setLot(''); setOpen(new Set()); }, [selected]);
  useEffect(() => { if (detail && activeColor && found.roll) setOpen(new Set([activeColor.key])); }, [detail?.hit, activeColor?.key, found.roll]); // eslint-disable-line react-hooks/exhaustive-deps

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const k = keys.current;
    if (e.key === 'Enter') {
      e.preventDefault();
      const value = e.currentTarget.value.trim();
      if (value) { void q.run(value); e.currentTarget.select(); k.scanned = true; }
      k.burst = 0;
      return;
    }
    if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
    const now = Date.now();
    const gap = now - k.at;
    k.at = now;
    if (k.scanned && gap > 150) { e.currentTarget.select(); k.scanned = false; k.burst = 0; }   // قراءة جديدة تحلّ محل السابقة
    k.burst = gap < 60 ? k.burst + 1 : 1;
    if (k.burst >= 4) k.scanned = true;
  };

  const onCamera = async (code: string) => {
    const value = code.trim();
    const [rolls, cartela, items, copy] = await Promise.allSettled([
      bulkLookupRolls([value]), lookupCartelaScan(value), listFabricItems({ search: value, pageSize: 1 }), /^KC\d+/i.test(value) ? scanCartelaCopy(value) : Promise.resolve(null),
    ]);
    const roll = rolls.status === 'fulfilled' ? rolls.value[0] : undefined;
    const ambiguous = cartela.status === 'rejected' && cartela.reason?.statusCode === 409;
    const hit = roll || ambiguous || (cartela.status === 'fulfilled' && cartela.value) || (items.status === 'fulfilled' && items.value.data.length) || (copy.status === 'fulfilled' && copy.value);
    if (!hit) return { ok: false, message: t('search.noResults') };
    q.setQuery(value); void q.run(value);
    return { ok: true, meters: roll ? Number(roll.length_m) || 0 : 0 };
  };

  /** على الهاتف تملأ النافذة الشاشة فتُصغَّر عند فتح شاشة أخرى؛ على الكمبيوتر تبقى بجانبها. */
  const go = (to: string) => { navigate(to); onLeave(); };
  const allowed = (path: string) => !user || canAccessRoute(user, path);
  const openRoll = allowed('/inventory/rolls') ? (id: string) => go(`/inventory/rolls/${id}`) : null;
  const canPrint = Boolean(user) && (user!.role === 'admin' || user!.permMode !== 'CUSTOM' || (user!.permMatrix ?? []).includes('p:inventory.rolls.print'));

  const lots = useMemo(() => [...new Set((detail?.rolls ?? []).map((r) => (r.lot_no ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), [detail]);
  /** نطاق الأرقام والطباعة: اللون المحدد أو كل الألوان، ضمن اللوط المختار. */
  const scoped = useMemo(() => (detail?.rolls ?? []).filter((r) => (!lot || (r.lot_no ?? '').trim() === lot)
    && (!activeColor || colorKey(r.color_name_ar || r.color_name_tr, r.color_code) === activeColor.key)), [detail, lot, activeColor]);
  const stock = useMemo(() => summarizeRollAvailability(scoped), [scoped]);
  const unit = detail ? unitOf(detail.rolls, detail.hit.unit) : 'meter';
  const held = useMemo(() => (detail && !lot ? (activeColor ? [activeColor] : detail.colors) : []).reduce<HeldStock>((sum, c) => ({ rolls: sum.rolls + c.held.rolls, meters: sum.meters + c.held.meters, kg: sum.kg + c.held.kg }), { rolls: 0, meters: 0, kg: 0 }), [detail, activeColor, lot]);
  const soldOut = (c: ColorRow) => c.stock.rolls.physical === 0 && c.held.rolls === 0;
  const counts = { all: detail?.colors.length ?? 0, soldOut: detail?.colors.filter(soldOut).length ?? 0 };
  const rows = (detail?.colors ?? [])
    .map((c) => (lot ? { ...c, places: c.places.filter((p) => p.lot === lot), stock: summarizeRollAvailability(c.places.filter((p) => p.lot === lot).flatMap((p) => p.rolls)) } : c))
    .filter((c) => (activeColor ? c.key === activeColor.key : lot ? c.places.length : show === 'all' || (show === 'soldOut') === soldOut(c)));
  const toggle = (key: string) => setOpen((prev) => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; });

  const reserve = () => {
    const best = scoped.find((r) => r.status === 'AVAILABLE') ?? scoped[0];
    const params = new URLSearchParams({ search: detail!.hit.code || detail!.hit.name, itemId: best?.item_id ?? detail!.hit.itemIds[0] });
    if (activeColor) params.set('color', activeColor.code || activeColor.name);
    go(`/inventory/reservations/new?${params}`);
  };
  const order = () => {
    const params = new URLSearchParams({ new: '1', material: detail!.hit.name, code: detail!.hit.code, unit: unit === 'kg' ? 'kg' : 'meter' });
    if (activeColor) { params.set('color', activeColor.name); if (activeColor.code) params.set('colorCode', activeColor.code); }
    go(`/orders?${params}`);
  };

  const { copy, cartela } = found;
  const card = detail?.card ?? null;
  const external = cartela && !selected;
  const specs = card ? [card.cartela.widthValue && `${card.cartela.widthValue} ${card.cartela.widthUnit}`, card.cartela.weightValue && `${card.cartela.weightValue} ${card.cartela.weightUnit}`, cartela?.composition].filter(Boolean) : [];
  const empty = q.status === 'done' && !q.notice && !copy && !cartela && !found.roll && !found.hits.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="inquiry-panel">
      <div className="border-b border-[#E5E3EB] bg-white px-3 pb-2.5 pt-3">
        <div className="flex gap-2">
          <div className="relative min-w-0 flex-1">
            {q.status === 'loading' ? <Loader2 className="absolute start-3 top-3 h-5 w-5 animate-spin text-[#54349A]" /> : <Search className="pointer-events-none absolute start-3 top-3 h-5 w-5 text-[#68657A]" />}
            <input
              ref={inputRef}
              data-testid="inquiry-search"
              value={q.query}
              onChange={(e) => q.setQuery(e.target.value)}
              onKeyDown={onKeyDown}
              onPointerDown={() => {
                keys.current.scanned = false;
                if (softKeyboard) return;
                setSoftKeyboard(true);
                window.setTimeout(() => { inputRef.current?.blur(); inputRef.current?.focus(); }, 0);
              }}
              inputMode={softKeyboard ? 'text' : 'none'}
              enterKeyHint="search"
              aria-label={t('search.placeholder')}
              placeholder={t('search.placeholder')}
              autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
              className="h-11 w-full rounded-[9px] border border-[#D5D2DE] bg-white pe-10 ps-10 text-[15px] font-bold text-[#242333] outline-none focus:border-[#54349A] focus:ring-2 focus:ring-[#54349A]/20"
            />
            {q.query && <button type="button" data-testid="inquiry-clear" aria-label={t('search.clear')} onMouseDown={(e) => e.preventDefault()} onClick={() => { q.setQuery(''); inputRef.current?.focus(); }} className="absolute end-1 top-1 inline-flex h-9 w-9 items-center justify-center text-[#68657A]"><X className="h-5 w-5" /></button>}
          </div>
          <BarcodeScanButton onDetect={onCamera} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]" />
        </div>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" data-testid="open-bulk-inquiry" onClick={() => setTools('bulk')} className={CHIP}><ListChecks className="h-4 w-4" /> {t('bulk')}</button>
          <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((v) => !v)} className={`${CHIP} ${classFilterActive(q.filter) || lot ? 'border-[#54349A] text-[#54349A]' : ''}`}><SlidersHorizontal className="h-4 w-4" /> {t('filters')}</button>
        </div>
        {filtersOpen && (
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <ClassificationFilter value={q.filter} onChange={q.setFilter} compact />
            {lots.length > 0 && (
              <label className="flex flex-col gap-1 text-xs font-bold text-slate-600">{t('lot')}
                <select data-testid="inquiry-lot-filter" value={lot} onChange={(e) => setLot(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm">
                  <option value="">{t('lotAll')}</option>
                  {lots.map((l) => <option key={l} value={l}>{l}</option>)}
                </select>
              </label>
            )}
          </div>
        )}
      </div>

      <div className="@container min-h-0 flex-1 overflow-y-auto overscroll-contain bg-[#F8F8FA] p-3" data-testid="inquiry-results">
       <div className="space-y-3">
        {q.status === 'idle' && <p className="px-2 py-10 text-center text-[14px] text-[#68657A]">{t('search.hint')}</p>}
        {q.status === 'failed' && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-center text-[14px] font-bold text-rose-800">{t('search.failed')}</p>}
        {empty && <p className="px-2 py-10 text-center text-[14px] font-bold text-[#4C495E]">{t('search.noResults')}</p>}

        {q.notice && (
          <section role="alert" className="rounded-xl border border-amber-300 bg-amber-50 p-3">
            <p className="whitespace-pre-line text-[13.5px] font-bold text-amber-900">{q.notice}</p>
            {found.choices.filter((c) => c.serial_no).map((c) => (
              <button key={c.id ?? c.serial_no} type="button" onClick={() => q.setQuery(c.serial_no)} className="mt-2 flex w-full items-center justify-between gap-2 rounded-lg border border-amber-300 bg-white px-3 py-2 text-start text-[13px]">
                <span className="font-bold">{[c.art_code || c.title, c.design_no].filter(Boolean).join(' · ')}</span><bdi dir="ltr">#{c.serial_no}</bdi>
              </button>
            ))}
          </section>
        )}

        {copy && (
          <section data-testid="inquiry-copy" className="rounded-xl border border-[#D9CEF0] bg-[#F4F1FA] p-3 text-[13.5px]">
            <p className="text-[12px] font-bold text-[#54349A]">{t('copy.title')}</p>
            <p className="font-bold text-[#242333]"><bdi dir="ltr">{copy.barcode}</bdi>{(copy.colorName || copy.colorCode) && <> · {copy.colorName || copy.colorCode}</>}</p>
            <p className={`font-bold ${copy.heldBy ? 'text-amber-700' : 'text-emerald-700'}`}>{copy.heldBy ? t('copy.held', { customer: copy.heldBy.customerName, voucher: copy.heldBy.voucherNo }) : t('copy.free')}</p>
          </section>
        )}

        {found.roll && <ScannedRoll found={found.roll} onOpen={openRoll} t={t} />}

        {external && (
          <section data-testid="inquiry-external" className={`${CARD} p-3 text-[13.5px]`}>
            <p className="text-[16px] font-bold text-[#242333]">{cartela.art_code || cartela.title} <bdi dir="ltr" className="text-[13px] text-[#68657A]">#{cartela.serial_no}</bdi></p>
            <p className="mt-1 font-bold text-[#4C495E]">
              {cartela.color_archived ? cartela.color_archive_reason || t('cartela.archivedColor') : cartela.lifecycle !== 'active' ? `${t(cartela.lifecycle === 'paused' ? 'cartela.paused' : 'cartela.cancelled')}${cartela.lifecycle_reason ? ` · ${cartela.lifecycle_reason}` : ''}` : t('cartela.external')}
            </p>
            {cartela.art_code.trim() && <button type="button" onClick={() => q.setQuery(cartela.art_code.trim())} className="mt-2 font-bold text-[#54349A] hover:underline">{t('cartela.searchStock', { name: cartela.art_code.trim() })}</button>}
          </section>
        )}

        {!selected && found.hits.length > 1 && <HitList hits={found.hits} partial={found.partial} onPick={q.select} t={t} />}

        {selected && (
          <div className="grid grid-cols-1 items-start gap-3 @3xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
            {found.hits.length > 1 && <button type="button" data-testid="inquiry-back" onClick={() => q.select(null)} className="justify-self-start text-[13px] font-bold text-[#54349A] hover:underline @3xl:col-span-2">{t('hits.back', { count: found.hits.length })}</button>}
            <section className={`${CARD} p-3`} data-testid="inquiry-material">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="break-words text-[18px] font-bold leading-snug text-[#242333]">{selected.name}</h3>
                  <p className="text-[13.5px] font-semibold text-[#4C495E]">
                    {selected.code && <bdi dir="ltr">{selected.code}</bdi>}
                    {card && <> · {t('cartela.serial')} <bdi dir="ltr">{card.cartela.serialNo}</bdi></>}
                  </p>
                  {specs.length > 0 && <p className="mt-0.5 text-[13px] text-[#68657A]"><bdi dir="ltr">{specs.join(' · ')}</bdi></p>}
                </div>
                {card && allowed('/cartela') && <button type="button" onClick={() => go(`/cartela/library?cartela=${card.cartela.id}`)} className="inline-flex shrink-0 items-center gap-1 text-[13px] font-bold text-[#54349A] hover:underline"><ExternalLink className="h-3.5 w-3.5" /> {t('cartela.open')}</button>}
              </div>

              {q.detailFailed && !detail && <button type="button" onClick={q.refresh} className="mt-3 w-full rounded-lg border border-rose-200 bg-rose-50 p-3 text-[14px] font-bold text-rose-800">{t('detailFailed')}</button>}
              {!detail && !q.detailFailed && <div aria-busy="true" className="flex justify-center py-6"><Loader2 className="h-6 w-6 animate-spin text-[#54349A]" /></div>}
              {detail && (
                <>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#EFEDF4] pt-2.5 text-[13px]">
                    <span className="font-bold text-[#4C495E]" data-testid="inquiry-scope">{activeColor ? <>{t('scope.color')} <ColorName color={activeColor} t={t} /></> : t('scope.all')}{lot && <> · {t('lot')} <bdi dir="ltr">{lot}</bdi></>}</span>
                    {activeColor && <button type="button" data-testid="inquiry-all-colors" onClick={() => q.setColor(null)} className="font-bold text-[#54349A] hover:underline">{t('scope.showAll', { count: counts.all })}</button>}
                  </div>
                  <div className="mt-1 grid grid-cols-[1.4fr_1fr_1fr] gap-2" data-testid="inquiry-availability">
                    <div><p className="text-[12.5px] font-semibold text-[#68657A]">{t('stock.available')}</p><Qty value={amount(stock, 'available')} unit={unit} t={t} className="block text-[21px] font-bold leading-tight text-emerald-700" /><p className="text-[12.5px] text-[#4C495E]">{t('rolls', { count: stock.rolls.available })}</p></div>
                    <div><p className="text-[12.5px] font-semibold text-[#68657A]">{t('stock.reserved')}</p><Qty value={amount(stock, 'reserved')} unit={unit} t={t} className="block text-[15px] font-bold text-amber-700" /><p className="text-[12.5px] text-[#4C495E]">{t('rolls', { count: stock.rolls.reserved })}</p></div>
                    <div><p className="text-[12.5px] font-semibold text-[#68657A]">{t('stock.physical')}</p><Qty value={amount(stock, 'physical')} unit={unit} t={t} className="block text-[15px] font-bold text-[#242333]" /><p className="text-[12.5px] text-[#4C495E]">{t('rolls', { count: stock.rolls.physical })}</p></div>
                  </div>
                  {held.rolls > 0 && <div className="mt-2"><HeldNote held={held} t={t} /></div>}
                  {unit === 'mixed' && <p role="alert" className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[13px] font-bold text-amber-900">{t('mixedUnits')}</p>}
                  {card && <p className="mt-2 text-[13px] text-[#68657A]">{t(card.custody.tracked && card.custody.available !== null ? 'copy.countTracked' : 'copy.count', { available: card.custody.available, held: card.custody.held })}</p>}
                </>
              )}
            </section>

            {detail && (
              <section className={CARD} data-testid="inquiry-colors">
                {!activeColor && !lot && (
                  <div className="flex gap-1.5 overflow-x-auto border-b border-[#EFEDF4] p-2 hide-scrollbar">
                    {([['all', counts.all], ['stocked', counts.all - counts.soldOut], ['soldOut', counts.soldOut]] as const).map(([key, count]) => (
                      <button key={key} type="button" aria-pressed={show === key} onClick={() => setShow(key)} className={`min-h-9 whitespace-nowrap rounded-lg px-3 text-[13px] font-bold ${show === key ? 'bg-[#54349A] text-white' : 'text-[#4C495E] hover:bg-[#F4F3F8]'}`}>{t(`colors.${key}`, { count })}</button>
                    ))}
                  </div>
                )}
                <ul className="divide-y divide-[#EFEDF4]">
                  {rows.map((c) => {
                    const expanded = open.has(c.key);
                    const gone = soldOut(c);
                    return (
                      <li key={c.key} data-testid="inquiry-color">
                        <div className={`flex items-center ${gone ? 'bg-[#FBFAFD]' : ''}`}>
                          <button type="button" onClick={() => q.setColor(activeColor ? null : c.key)} aria-pressed={activeColor?.key === c.key} className="flex min-h-12 min-w-0 flex-1 items-center gap-3 py-2 ps-3 text-start">
                            <span className="min-w-0 flex-1"><ColorName color={c} t={t} /></span>
                            {gone ? <span className="text-[13px] font-bold text-[#68657A]">{t('color.soldOut')}</span> : (
                              <span className="text-end">
                                <Qty value={amount(c.stock, 'available')} unit={unit} t={t} className={`block text-[15px] font-bold ${c.stock.rolls.available ? 'text-emerald-700' : 'text-[#68657A]'}`} />
                                <span className="block text-[12.5px] text-[#68657A]">
                                  {t('rolls', { count: c.stock.rolls.available })}
                                  {c.stock.rolls.reserved > 0 && <span className="font-bold text-amber-700"> · {t('stock.reserved')} <Qty value={amount(c.stock, 'reserved')} unit={unit} t={t} /></span>}
                                  {c.held.rolls > 0 && !lot && <span className="font-bold text-rose-700"> · {t('held.short', { count: c.held.rolls })}</span>}
                                </span>
                              </span>
                            )}
                          </button>
                          <button type="button" aria-expanded={expanded} aria-label={t('color.expand', { name: c.name || t('color.none') })} onClick={() => toggle(c.key)} className="inline-flex h-12 w-11 shrink-0 items-center justify-center text-[#68657A] hover:text-[#54349A]"><ChevronDown className={`h-5 w-5 transition-transform ${expanded ? 'rotate-180' : ''}`} /></button>
                        </div>
                        {expanded && <ColorPlaces color={c} highlight={found.roll?.roll.id} onOpenRoll={openRoll} t={t} />}
                      </li>
                    );
                  })}
                </ul>
                {!rows.length && <p className="p-4 text-center text-[13.5px] text-[#68657A]">{t('colors.empty')}</p>}
              </section>
            )}
          </div>
        )}
       </div>
      </div>

      {detail && (
        <div className="flex flex-wrap gap-2 border-t border-[#E5E3EB] bg-white px-3 pb-[calc(10px+env(safe-area-inset-bottom))] pt-2.5" data-testid="inquiry-actions">
          {allowed('/inventory/reservations') && <button type="button" data-testid="inquiry-reserve" disabled={!stock.rolls.available} onClick={reserve} className="inline-flex min-h-11 flex-[1.4] items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] bg-[#54349A] px-3 text-sm font-bold text-white hover:bg-[#462A84] disabled:opacity-40"><Layers className="h-4 w-4" /> {t('action.reserve')}</button>}
          {allowed('/orders') && <button type="button" data-testid="inquiry-order" onClick={order} className="inline-flex min-h-11 flex-1 items-center justify-center whitespace-nowrap rounded-[9px] border border-[#E5E3EB] px-3 text-sm font-bold text-[#242333] hover:bg-[#F8F8FA]">{t('action.order')}</button>}
          {canPrint && <button type="button" data-testid="inquiry-print" disabled={!scoped.length} onClick={() => setTools('print')} className="inline-flex min-h-11 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] px-3 text-sm font-bold text-[#242333] hover:bg-[#F8F8FA] disabled:opacity-40"><Printer className="h-4 w-4" /> {t('action.print')}</button>}
          {canPrint && <button type="button" data-testid="inquiry-stickers" disabled={!scoped.length} onClick={() => setTools('stickers')} className="inline-flex min-h-11 flex-1 items-center justify-center whitespace-nowrap rounded-[9px] border border-[#E5E3EB] px-3 text-sm font-bold text-[#242333] hover:bg-[#F8F8FA] disabled:opacity-40">{t('action.stickers')}</button>}
        </div>
      )}

      {tools && createPortal(
        <div data-ws-global="" className="relative z-[1250]">
          <BulkInquiryModal open={tools === 'bulk'} onClose={() => setTools(null)} />
          {tools === 'stickers' && <ColorInventoryStickersModal rolls={scoped} onClose={() => setTools(null)} />}
          {tools === 'print' && detail && (
            <InventoryPrintOptionsModal
              ctx={{
                rolls: scoped, searchQuery: q.query.trim(), warehouseLabel: '', scopeLabel: t('print.scopeLabel'), scope: activeColor ? 'color' : 'cartela',
                materialName: detail.hit.name, baseCode: detail.hit.code, cartelaCode: card?.cartela.serialNo ?? '',
                loadAllColorRolls: activeColor ? () => Promise.resolve(detail.rolls) : undefined,
              }}
              onClose={() => setTools(null)}
            />
          )}
        </div>,
        document.body,
      )}
    </div>
  );
};
