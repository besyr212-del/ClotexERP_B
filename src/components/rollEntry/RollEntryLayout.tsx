import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Barcode, ChevronDown, ListPlus, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { FabricInvoiceSummary, FabricInvoiceSummaryGroup } from '../../lib/fabricInvoiceSummary';
import type { ScanOutcome } from '../../lib/useScanQueue';
import { BarcodeScanButton } from '../common/BarcodeScanner';

/**
 * مكوّنات العرض المشتركة بين شاشات إدخال الأتواب (البيع، الشراء…): حقل المسح، جدول الأتواب، الملخص، وشريط الحفظ.
 * عرض فقط: الحسابات والحفظ تبقى في الشاشة المستدعية، والأرقام هنا تأتي منها كما هي دون أي حساب جديد.
 */

export const entryFieldClass = (hasError = false) =>
  `w-full min-h-11 rounded-[9px] border bg-white px-3 py-2 text-base text-[#242333] focus:border-[#54349A] focus:outline-none sm:text-sm ${
    hasError ? 'border-rose-400 bg-rose-50' : 'border-[#E5E3EB]'
  }`;
/** حقل داخل خلية جدول: ارتفاع أقل وحشوة أضيق. */
export const entryCellClass = (hasError = false) =>
  `w-full h-10 rounded-lg border bg-white px-1.5 text-sm [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none text-[#242333] focus:border-[#54349A] focus:outline-none ${
    hasError ? 'border-rose-400 bg-rose-50' : 'border-[#E5E3EB]'
  }`;
export const entryLabelClass = 'mb-1 block text-[13px] font-bold text-[#68657A]';
const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';
const SECONDARY_BTN =
  'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] transition hover:bg-[#F8F8FA] disabled:opacity-50';

const fmt = (value: number) =>
  value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const Num = ({ children, className = '' }: { children: React.ReactNode; className?: string }) => (
  <bdi dir="ltr" className={`tabular-nums ${className}`}>{children}</bdi>
);

const UnitBadge = ({ unit }: { unit: 'meter' | 'kg' }) => {
  const { t } = useTranslation('invoices');
  return (
    <span className={`shrink-0 rounded-md px-2 py-0.5 text-sm font-bold ${unit === 'kg' ? 'bg-amber-100 text-amber-800' : 'bg-sky-100 text-sky-800'}`}>
      {unit === 'kg' ? t('entry.unitKgShort') : t('entry.unitMeterShort')}
    </span>
  );
};

// ── حقل المسح ────────────────────────────────────────────────────────────────

/** ماسح بلا لاحقة Enter: تصل الأحرف دفعة سريعة ثم تتوقف. */
const BURST_CHAR_GAP_MS = 45;
const BURST_SETTLE_MS = 150;
const BURST_MIN_LENGTH = 4;

export const RollScanBox = ({ inputRef, onScan, pending, stockLoading, disabled, onBulk }: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  onScan: (raw: string) => Promise<ScanOutcome>;
  pending: number;
  stockLoading: boolean;
  disabled: boolean;
  /** غير معرّف: الشاشة لا تدعم الإدخال الجماعي. */
  onBulk?: () => void;
}) => {
  const { t } = useTranslation('invoices');
  const id = useId();
  const [value, setValue] = useState('');
  const [last, setLast] = useState<ScanOutcome | null>(null);
  const [refusals, setRefusals] = useState<Array<{ key: number; message: string }>>([]);
  const [showAllRefusals, setShowAllRefusals] = useState(false);
  const refusalSeq = useRef(0);
  const settleTimer = useRef<number | undefined>(undefined);
  const burst = useRef({ at: 0, text: '', fast: true });
  /** وقت الضغطة كما سجّله المتصفح لا وقت وصولها إلينا، كي لا يُحسب الماسح كتابةً بطيئة على جهاز مشغول. */
  const keyAt = useRef(0);

  useEffect(() => () => window.clearTimeout(settleTimer.current), []);

  const scan = async (raw: string): Promise<ScanOutcome> => {
    const outcome = await onScan(raw);
    if (!outcome.message) return outcome;
    setLast(outcome);
    if (!outcome.ok) {
      refusalSeq.current += 1;
      setRefusals((prev) => [{ key: refusalSeq.current, message: outcome.message }, ...prev]);
    }
    return outcome;
  };

  const submit = (raw: string) => {
    window.clearTimeout(settleTimer.current);
    burst.current = { at: 0, text: '', fast: true };
    // يُفرَّغ الحقل فوراً وقبل أي انتظار كي لا تلتصق القراءة التالية بهذه القراءة
    setValue('');
    if (!raw.trim()) return;
    void scan(raw).then(() => {
      // يعود التركيز للمسح فقط إن لم ينتقل المستخدم إلى حقل آخر
      const active = document.activeElement;
      if (!active || active === document.body) inputRef.current?.focus();
    });
  };

  const handleChange = (typed: string, eventAt: number) => {
    const now = keyAt.current || eventAt;
    keyAt.current = 0;
    let next = typed;
    const { at, text, fast } = burst.current;
    // جهاز مشغول: وصلت أحرف القراءة التالية قبل أن يعمل مؤقّت القراءة السابقة، فنفصلهما بالفاصل الزمني الفعلي بينهما
    if (fast && text.trim().length >= BURST_MIN_LENGTH && typed.length > text.length && typed.startsWith(text) && now - at >= BURST_SETTLE_MS) {
      submit(text);
      next = typed.slice(text.length);
    }
    const { length } = burst.current.text;
    const added = next.length - length;
    if (length === 0) burst.current.fast = true;
    else if (added > 0 && now - burst.current.at > BURST_CHAR_GAP_MS * added) burst.current.fast = false;
    else if (added <= 0) burst.current.fast = false;
    burst.current.at = now;
    burst.current.text = next;
    setValue(next);
    window.clearTimeout(settleTimer.current);
    if (burst.current.fast && next.trim().length >= BURST_MIN_LENGTH) {
      settleTimer.current = window.setTimeout(() => submit(next), BURST_SETTLE_MS);
    }
  };

  const idle = pending === 0 && !last?.ok;

  return (
    // تحت 1024px: خلفية معتمة بعرض الصفحة ملاصقة للرأس، فلا يظهر سطر مقصوص حول الحقل
    <div className="sticky top-[62px] z-30 -mx-4 -my-1.5 bg-[#F8F8FA] px-4 py-1.5 sm:-mx-6 sm:px-6 lg:static lg:m-0 lg:shrink-0 lg:p-0">
      <section data-testid="sales-scan-box">
        <label htmlFor={id} className="sr-only">{t('entry.scanLabel')}</label>
        <div className={`flex h-11 items-center rounded-[10px] border-[1.5px] border-[#54349A] bg-white focus-within:ring-2 focus-within:ring-[#54349A]/25 ${disabled ? 'opacity-60' : ''}`}>
          <div className="relative h-full min-w-0 flex-1">
            <input
              id={id}
              ref={inputRef}
              type="text"
              data-testid="sales-scan-input"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="done"
              disabled={disabled}
              value={value}
              placeholder={idle ? t('entry.scanPlaceholder') : ''}
              onChange={(e) => handleChange(e.target.value, e.timeStamp)}
              onKeyDown={(e) => {
                keyAt.current = e.timeStamp;
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && e.currentTarget.value.trim())) {
                  e.preventDefault();
                  submit(e.currentTarget.value);
                }
              }}
              className="h-full w-full rounded-[9px] bg-transparent px-3 text-base font-bold text-[#242333] placeholder:font-semibold focus:outline-none"
            />
            {/* نتيجة آخر مسح داخل الحقل نفسه وهو فارغ، بلا سطر إضافي يأخذ من مساحة الأتواب */}
            <div
              role="status"
              data-testid="sales-scan-message"
              data-state={pending > 0 ? 'pending' : last ? (last.ok ? 'ok' : 'refused') : 'idle'}
              className={idle || value ? 'sr-only' : `pointer-events-none absolute inset-0 flex items-center gap-1.5 px-3 text-[13px] font-bold sm:text-sm ${pending > 0 ? 'text-[#68657A]' : 'text-emerald-700'}`}
            >
              {pending > 0 && <Loader2 className="h-4 w-4 shrink-0 animate-spin" />}
              <span className="min-w-0 truncate">
                {pending > 0 ? t('entry.scanPending', { n: pending }) : last ? last.message : stockLoading ? t('entry.scanStockLoading') : t('entry.scanReady')}
              </span>
            </div>
          </div>
          {value.trim() && (
            <button
              type="button"
              data-testid="sales-scan-add"
              disabled={disabled}
              onClick={() => {
                submit(value);
                inputRef.current?.focus();
              }}
              className="me-1 h-9 shrink-0 rounded-lg bg-[#54349A] px-3 text-sm font-bold text-white transition hover:bg-[#462A84]"
            >
              {t('entry.scanAdd')}
            </button>
          )}
          <BarcodeScanButton
            mode="batch"
            disabled={disabled}
            onDetect={async (code) => {
              const outcome = await scan(code);
              return { ok: outcome.ok, message: outcome.message, meters: outcome.meters };
            }}
            className="inline-flex h-full w-11 shrink-0 items-center justify-center border-s border-[#E5E3EB] text-[#54349A] hover:bg-[#F1EDFA]"
          />
          {onBulk && (
            <button
              type="button"
              data-testid="sales-bulk-open"
              disabled={disabled}
              onClick={onBulk}
              aria-label={t('entry.bulk')}
              title={t('entry.bulk')}
              className="inline-flex h-full min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-e-[9px] border-s border-[#E5E3EB] text-[13px] font-bold text-[#54349A] hover:bg-[#F1EDFA] sm:px-3"
            >
              <ListPlus className="h-5 w-5" />
              <span className="hidden sm:inline">{t('entry.bulk')}</span>
            </button>
          )}
        </div>
        {refusals.length > 0 && (
          <div data-testid="sales-scan-refusals" className="mt-1.5 flex items-center gap-1 rounded-lg bg-rose-50 ps-2.5 text-[13px] font-bold text-rose-800">
            <ul className="max-h-[min(10rem,18dvh)] min-w-0 flex-1 space-y-0.5 overflow-auto py-1.5">
              {(showAllRefusals ? refusals : refusals.slice(0, 1)).map((r) => <li key={r.key}>{r.message}</li>)}
            </ul>
            {refusals.length > 1 && (
              <button type="button" aria-expanded={showAllRefusals} onClick={() => setShowAllRefusals((v) => !v)} className="min-h-9 shrink-0 px-1.5 underline underline-offset-4">
                {showAllRefusals ? t('entry.scanLessRefusals') : t('entry.scanMoreRefusals', { n: refusals.length - 1 })}
              </button>
            )}
            <button type="button" aria-label={t('entry.scanClearRefusals')} onClick={() => { setRefusals([]); setShowAllRefusals(false); }} className="flex min-h-9 w-9 shrink-0 items-center justify-center"><X className="h-4 w-4" /></button>
          </div>
        )}
      </section>
    </div>
  );
};

// ── الأتواب ──────────────────────────────────────────────────────────────────

export interface RollEntryRow {
  id: number;
  /** رقم السطر كما يُحفظ ويُطبع؛ العرض وحده يبدأ بالأحدث. */
  position: number;
  barcode: string;
  materialName: string;
  designCode: string;
  colorName: string;
  colorCode: string;
  unit: 'meter' | 'kg';
  quantity: number;
  weightKg: number;
  total: number;
  error: string;
  /** بند مستورد من طلبية ولم يُربط بتوب بعد. */
  awaitingRoll: boolean;
}

const PHONE_ROWS = 12;

/** حقول السطر حين تُكتب داخل الجدول مباشرة (الشاشات التي تُدخل أتواباً جديدة لا موجودة). */
export type RollInlineFields = Record<'barcode' | 'material' | 'design' | 'colorName' | 'colorCode' | 'quantity' | 'weight', React.ReactNode>;

export const RollEntryList = ({ rows, latestId, showPrices, onEdit, onRemove, onAdd, inlineRows }: {
  rows: RollEntryRow[];
  latestId: number | null;
  showPrices: boolean;
  onEdit: (id: number) => void;
  onRemove: (id: number) => void;
  onAdd?: () => void;
  /** على الشاشة العريضة: تُعرض هذه الأسطر بحقول قابلة للكتابة وبترتيب إدخالها، بدل جدول القراءة. */
  inlineRows?: Array<{ id: number; total: number; fields: RollInlineFields }>;
}) => {
  const { t } = useTranslation('invoices');
  const scrollRef = useRef<HTMLDivElement>(null);
  const inline = Boolean(inlineRows);
  // السطر الممسوح يُضاف في آخر الجدول، فيُمرَّر الجدول وحده إليه
  useEffect(() => {
    const box = scrollRef.current;
    const row = inline && latestId != null ? box?.querySelector<HTMLElement>(`[data-row-id="${latestId}"]`) : null;
    if (!box || !row || box.contains(document.activeElement)) return;
    box.scrollTop = Math.max(0, row.offsetTop - box.clientHeight / 2);
  }, [inline, latestId]);
  const [showAll, setShowAll] = useState(false);
  const newestFirst = [...rows].reverse();
  const phoneRows = showAll ? newestFirst : newestFirst.slice(0, PHONE_ROWS);

  const removeButton = (row: RollEntryRow) => (
    <button
      type="button"
      data-testid="sales-roll-remove"
      onClick={(e) => { e.stopPropagation(); onRemove(row.id); }}
      aria-label={`${t('entry.remove')} ${row.barcode || row.materialName}`}
      className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-rose-700 hover:bg-rose-50 lg:h-9 lg:w-9"
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );
  const nameOf = (row: RollEntryRow) => (
    <span className="font-bold text-[#242333]">
      <bdi>{row.materialName || '—'}{row.designCode && <> <bdi dir="ltr">{row.designCode}</bdi></>}</bdi>
    </span>
  );
  const colorOf = (row: RollEntryRow) => (
    <>
      <bdi>{row.colorName}</bdi> {row.colorCode && <bdi dir="ltr">{row.colorCode}</bdi>}
    </>
  );
  const hintOf = (row: RollEntryRow) =>
    row.error || row.awaitingRoll ? (
      <span className={`block text-xs font-bold ${row.error ? 'text-rose-700' : 'text-amber-800'}`}>{row.error || t('entry.awaitingRoll')}</span>
    ) : null;

  return (
    <section className={`${CARD} lg:flex lg:min-h-0 lg:flex-col`}>
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
        <h3 className="text-[17px] font-bold text-[#242333]">{t('entry.rollsTitle')}</h3>
        <div className="flex items-center gap-2">
          <span className="rounded-full border border-[#E5E3EB] px-3 py-0.5 text-[13px] font-bold text-[#242333]">
            {t('entry.rollsCount', { n: rows.length })}
          </span>
          {onAdd && (
            <button type="button" data-testid="roll-add" onClick={onAdd} className="inline-flex min-h-10 items-center gap-1 rounded-lg bg-[#F1EDFA] px-3 text-sm font-bold text-[#54349A] hover:bg-[#E4DCF5]">
              <Plus className="h-4 w-4" /> {t('entry.addRoll')}
            </button>
          )}
        </div>
      </div>

      {inlineRows ? (
        <div ref={scrollRef} className="relative min-h-[180px] overflow-auto overscroll-auto">
          <table className="w-full table-fixed border-collapse text-start text-sm" data-testid="roll-inline-table">
            <colgroup>
              {['3%', '14%', '19%', '10%', '10%', '9%', '13%', '10%', ...(showPrices ? ['11%'] : []), '36px'].map((width, i) => <col key={i} style={{ width }} />)}
            </colgroup>
            <thead className="sticky top-0 z-10">
              <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-1 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                <th>#</th>
                <th>{t('table.colBarcode')}</th>
                <th>{t('table.colMaterial')}</th>
                <th>{t('table.colMaterialCode')}</th>
                <th>{t('table.colColor')}</th>
                <th>{t('table.colColorCode')}</th>
                <th>{t('table.colQuantityMeter')}</th>
                <th>{t('table.colWeightKg')}</th>
                {showPrices && <th>{t('table.colTotal')}</th>}
                <th><span className="sr-only">{t('entry.remove')}</span></th>
              </tr>
            </thead>
            <tbody>
              {inlineRows.map((row, index) => (
                <tr
                  key={row.id}
                  data-invoice-item-row
                  data-row-id={row.id}
                  data-testid="roll-inline-row"
                  className={`border-t border-[#E5E3EB] [&>td]:px-1 [&>td]:py-1.5 ${row.id === latestId ? 'bg-[#F1EDFA]' : ''}`}
                >
                  <td className="text-[#68657A]"><Num>{index + 1}</Num></td>
                  <td>{row.fields.barcode}</td>
                  <td>{row.fields.material}</td>
                  <td>{row.fields.design}</td>
                  <td>{row.fields.colorName}</td>
                  <td>{row.fields.colorCode}</td>
                  <td>{row.fields.quantity}</td>
                  <td>{row.fields.weight}</td>
                  {showPrices && <td className="break-words font-bold text-[#54349A]"><Num>{fmt(row.total)}</Num></td>}
                  <td>
                    <button type="button" data-testid="sales-roll-remove" disabled={inlineRows.length === 1} onClick={() => onRemove(row.id)} aria-label={`${t('entry.remove')} ${index + 1}`} className="inline-flex h-9 w-8 items-center justify-center rounded-lg text-rose-700 hover:bg-rose-50 disabled:opacity-30">
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : rows.length === 0 ? (
        <p className="flex items-center gap-2 py-6 text-sm font-semibold text-[#68657A]">
          <Barcode className="h-5 w-5" /> {t(onAdd ? 'entry.rollsEmptyAdd' : 'entry.rollsEmpty')}
        </p>
      ) : (
        <>
          <ul className="lg:hidden" data-testid="sales-roll-cards">
            {phoneRows.map((row) => (
              <li
                key={row.id}
                data-testid="sales-roll-card"
                className={`-mx-3.5 flex items-stretch border-t border-[#E5E3EB] ${row.id === latestId ? 'bg-[#F1EDFA]' : ''}`}
              >
                <button type="button" onClick={() => onEdit(row.id)} className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 py-3 ps-3.5 text-start">
                  <span className="min-w-0 break-words">{nameOf(row)}</span>
                  <span className="flex items-center justify-end gap-1.5 whitespace-nowrap text-2xl font-extrabold leading-tight text-[#242333]">
                    <Num>{fmt(row.quantity)}</Num><UnitBadge unit={row.unit} />
                  </span>
                  <span className="min-w-0 break-words text-sm text-[#68657A]">{colorOf(row)}</span>
                  <span className="text-end text-sm text-[#68657A]">
                    {row.unit === 'meter' && row.weightKg > 0 && <><Num>{fmt(row.weightKg)}</Num> {t('entry.unitKgShort')}</>}
                  </span>
                  <span className="text-sm text-[#68657A]"><Num>{row.position}</Num> · <Num>{row.barcode || '—'}</Num></span>
                  <span className="text-end font-bold text-[#54349A]">{showPrices && <Num>{fmt(row.total)}</Num>}</span>
                  {hintOf(row) && <span className="col-span-2">{hintOf(row)}</span>}
                </button>
                <div className="flex items-end pb-1 pe-1">{removeButton(row)}</div>
              </li>
            ))}
          </ul>
          {!showAll && newestFirst.length > PHONE_ROWS && (
            <button type="button" onClick={() => setShowAll(true)} className={`${SECONDARY_BTN} mt-2 w-full lg:hidden`}>
              {t('entry.showAllRolls', { n: newestFirst.length })}
            </button>
          )}

          {/* القائمة الطويلة تتمرر داخل بطاقتها، فيبقى ملخص الخامات بجانبها ظاهراً */}
          <div className="hidden overflow-auto overscroll-auto lg:block lg:min-h-[180px]">
            <table className="w-full border-collapse text-start text-sm" data-testid="sales-roll-table">
              <thead className="sticky top-0 z-10">
                <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-2 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                  <th>#</th>
                  <th>{t('table.colBarcode')}</th>
                  <th>{t('entry.colMaterial')}</th>
                  <th>{t('table.colColor')}</th>
                  <th>{t('table.colQuantityMixed')}</th>
                  <th>{t('table.colWeightKg')}</th>
                  {showPrices && <th>{t('table.colTotal')}</th>}
                  <th><span className="sr-only">{t('entry.edit')}</span></th>
                </tr>
              </thead>
              <tbody>
                {newestFirst.map((row) => (
                  <tr
                    key={row.id}
                    data-testid="sales-roll-row"
                    onClick={() => onEdit(row.id)}
                    className={`cursor-pointer border-t border-[#E5E3EB] hover:bg-[#F8F8FA] [&>td]:px-2 [&>td]:py-2 ${row.id === latestId ? 'bg-[#F1EDFA]' : ''}`}
                  >
                    <td className="text-[#68657A]"><Num>{row.position}</Num></td>
                    <td className="whitespace-nowrap font-semibold"><Num>{row.barcode || '—'}</Num></td>
                    <td>{nameOf(row)}{hintOf(row)}</td>
                    <td>{colorOf(row)}</td>
                    <td className="whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5 text-xl font-extrabold"><Num>{fmt(row.quantity)}</Num><UnitBadge unit={row.unit} /></span>
                    </td>
                    <td className="whitespace-nowrap">{row.unit === 'kg' ? '—' : <Num>{fmt(row.weightKg)}</Num>}</td>
                    {showPrices && <td className="whitespace-nowrap font-bold text-[#54349A]"><Num>{fmt(row.total)}</Num></td>}
                    <td className="whitespace-nowrap text-end">
                      <button
                        type="button"
                        data-testid="sales-roll-edit"
                        onClick={(e) => { e.stopPropagation(); onEdit(row.id); }}
                        aria-label={`${t('entry.edit')} ${row.barcode || row.materialName}`}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#54349A] hover:bg-[#F1EDFA]"
                      >
                        <Pencil className="h-4 w-4" />
                      </button>
                      {removeButton(row)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
};

/** نافذة تعديل كل حقول التوب (تُستخدم أيضاً للإدخال اليدوي). */
export const RollLineSheet = ({ title, onClose, onRemove, testId = 'sales-line-sheet', children }: {
  title: string;
  onClose: () => void;
  onRemove?: () => void;
  testId?: string;
  children: React.ReactNode;
}) => {
  const { t } = useTranslation('invoices');
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, []);
  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex items-end justify-center bg-slate-950/45 sm:items-center sm:p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid={testId}
        onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) onClose(); }}
        className="flex max-h-[92dvh] w-full max-w-lg flex-col rounded-t-xl bg-white shadow-2xl sm:rounded-xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[#E5E3EB] px-4 py-2.5">
          <h3 className="min-w-0 break-words text-[17px] font-bold text-[#242333]"><bdi>{title}</bdi></h3>
          <button type="button" onClick={onClose} aria-label={t('entry.close')} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        <div className="flex gap-2 border-t border-[#E5E3EB] px-4 pb-[calc(12px+env(safe-area-inset-bottom))] pt-3">
          <button type="button" data-testid="sales-line-done" onClick={onClose} className="min-h-12 flex-1 rounded-[9px] bg-[#54349A] font-bold text-white hover:bg-[#462A84]">{t('entry.done')}</button>
          {onRemove && <button type="button" onClick={onRemove} className="min-h-12 rounded-[9px] border border-rose-200 px-4 font-bold text-rose-700 hover:bg-rose-50">{t('entry.remove')}</button>}
        </div>
      </div>
    </div>,
    document.body,
  );
};

// ── ملخص الخامات والأسعار ─────────────────────────────────────────────────────

const Stat = ({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) => (
  <div data-testid={testId} className="min-w-0">
    <span className="block text-xs font-bold text-[#68657A]">{label}</span>
    <strong className="whitespace-nowrap text-xl font-extrabold leading-tight text-[#242333]">{children}</strong>
  </div>
);

export const RollGroupSummary = ({ summary, currency, showPrices, renderPrice }: {
  summary: FabricInvoiceSummary;
  currency: string;
  showPrices: boolean;
  renderPrice: (group: FabricInvoiceSummaryGroup) => React.ReactNode;
}) => {
  const { t } = useTranslation('invoices');
  const { totals } = summary;
  const lines: Array<[string, string]> = [
    [t('summary.statTotalRolls'), String(totals.rollCount)],
    [t('summary.statTotalMeters'), fmt(totals.totalMeters)],
    ...(totals.soldKg > 0 ? [[t('summary.statSoldKg'), fmt(totals.soldKg)] as [string, string]] : []),
    [t('summary.statMeterRollsWeight'), fmt(totals.totalKg - totals.soldKg)],
    [t('summary.statGroupCount'), String(totals.groupCount)],
    ...(showPrices ? [[t('summary.statTotalCurrency', { currency }), fmt(totals.totalAmount)] as [string, string]] : []),
  ];
  return (
    <section className={CARD} data-testid="sales-summary">
      <h3 className="mb-2 text-[17px] font-bold text-[#242333]">{t(showPrices ? 'entry.summaryTitle' : 'entry.summaryTitleNoPrice')}</h3>
      {summary.groups.length === 0 && <p className="text-sm font-semibold text-[#68657A]">{t('entry.summaryEmpty')}</p>}
      {summary.groups.map((group, idx) => (
        <div
          key={`${group.materialName}-${group.designCode}-${group.unit}-${idx}`}
          data-testid="sales-summary-group"
          data-summary-unit={group.unit}
          className="space-y-2 border-t border-[#E5E3EB] py-3 first-of-type:border-t-0 first-of-type:pt-0"
        >
          <div className="grid grid-cols-[minmax(0,1fr)_132px] items-start gap-2.5">
            <div className="min-w-0">
              <div className="break-words text-lg font-extrabold leading-snug text-[#242333]">
                <bdi>{group.materialName} <bdi dir="ltr">{group.designCode}</bdi></bdi>
              </div>
              <div className="text-sm text-[#68657A]">
                {t('entry.groupColors', { n: group.colorCount })}
                {group.unit === 'meter' && <> · {t('entry.groupWeight')} <Num>{fmt(group.totalKg)}</Num> {t('entry.unitKgShort')}</>}
              </div>
            </div>
            {showPrices && (
              <div>
                <span className={entryLabelClass}>{group.unit === 'kg' ? t('summary.colPricePerKilo') : t('summary.colPricePerMeter')}</span>
                {renderPrice(group)}
              </div>
            )}
          </div>
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1.5 rounded-[9px] bg-[#F8F8FA] px-2.5 py-2">
            <Stat label={t('entry.rollsTitle')}><Num>{group.rollCount}</Num></Stat>
            <Stat label={group.unit === 'kg' ? t('entry.kilos') : t('entry.meters')}><Num>{fmt(group.unit === 'kg' ? group.soldKg : group.totalMeters)}</Num></Stat>
            {showPrices && <Stat label={t('summary.colTotal')}><Num>{fmt(group.totalAmount)}</Num></Stat>}
          </div>
        </div>
      ))}
      {summary.groups.length > 0 && (
        <dl className="space-y-1 border-t border-[#E5E3EB] pt-2.5 text-sm">
          {lines.map(([label, value]) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-[#68657A]">{label}</dt>
              <dd className="font-bold text-[#242333]"><Num>{value}</Num></dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
};

/** قسم قابل للطي يبقى محتواه مركّباً (بعض حقوله تعمل حتى وهي مطوية) ويُفتح تلقائياً إن حمل قيمة. */
export const EntrySection = ({ title, hint, hasValue, testId, boxed = false, children }: {
  title: string;
  hint?: string;
  hasValue: boolean;
  testId: string;
  boxed?: boolean;
  children: React.ReactNode;
}) => {
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? hasValue;
  return (
    <div className={boxed ? CARD : ''} data-testid={testId}>
      <button type="button" aria-expanded={open} onClick={() => setToggled(!open)} className="flex min-h-10 w-full items-center justify-between gap-2 text-start font-bold text-[#54349A]">
        <span className="min-w-0">
          {title}
          {!open && hint && <span className="block break-words text-xs font-semibold text-[#68657A]">{hint}</span>}
        </span>
        <ChevronDown className={`h-5 w-5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div hidden={!open} className={open ? 'mt-2 space-y-3' : ''}>{children}</div>
    </div>
  );
};

// ── الشريط السفلي ────────────────────────────────────────────────────────────

const BAR_HEIGHT_VAR = '--page-bottom-bar';

export const EntryTotalsBar = ({ rollCount, meters, kilos, total, remaining, currency, showPrices, payment, primaryLabel, onPrimary, onDraft, disabled, busyLabel }: {
  rollCount: number;
  meters: number;
  kilos: number;
  total: number;
  /** يظهر فقط عند وجود دفعة مقدمة. */
  remaining: number | null;
  currency: string;
  showPrices: boolean;
  /** ملخص الدفع الظاهر دائماً فوق أزرار الحفظ، والضغط عليه يفتح تعديله. `incomplete` يعطّل الحفظ النهائي. */
  payment: { text: string; incomplete: boolean; onOpen: () => void };
  primaryLabel: string;
  /** غير معرّف: لا يملك المستخدم حفظ هذه الفاتورة (تعديل فاتورة مؤكدة بلا تسعير). */
  onPrimary?: () => void;
  onDraft?: () => void;
  disabled: boolean;
  busyLabel: string;
}) => {
  const { t } = useTranslation('invoices');
  const ref = useRef<HTMLDivElement>(null);
  const paymentId = useId();
  // يحدد ارتفاع عمود الأتواب، ويرفع أي زر عائم فوق الشريط بقدر ارتفاعه الفعلي
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const root = document.documentElement;
    const sync = () => root.style.setProperty(BAR_HEIGHT_VAR, `${Math.ceil(el.getBoundingClientRect().height)}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty(BAR_HEIGHT_VAR);
    };
  }, []);

  const figures: Array<[string, string, string]> = [
    ['rolls', t('entry.rollsTitle'), rollCount.toLocaleString('en-US')],
    ['meters', t('entry.meters'), fmt(meters)],
    ...(kilos > 0 ? [['kilos', t('entry.kilos'), fmt(kilos)] as [string, string, string]] : []),
    ...(showPrices ? [['total', t('entry.total', { currency }), fmt(total)] as [string, string, string]] : []),
    ...(showPrices && remaining != null ? [['remaining', t('entry.remaining'), fmt(remaining)] as [string, string, string]] : []),
  ];

  return (
    <div
      ref={ref}
      data-testid="sales-totals-bar"
      className="sticky bottom-0 z-40 -mx-4 -mb-4 mt-auto border-t border-[#E5E3EB] bg-white px-4 pb-[calc(10px+env(safe-area-inset-bottom))] pt-2.5 shadow-[0_-8px_24px_rgba(36,35,51,0.08)] sm:-mx-6 sm:-mb-6 sm:px-6 lg:-mx-7 lg:-mb-7 lg:px-7 print:hidden"
    >
      <div className="grid gap-2 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center lg:gap-6">
        <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 lg:justify-start lg:gap-x-6 xl:gap-x-9">
          {figures.map(([key, label, value]) => (
            <div key={key} data-testid={`sales-bar-${key}`} className="leading-tight">
              <span className="block text-[13px] font-bold text-[#68657A] lg:text-sm">{label}</span>
              <strong className="whitespace-nowrap text-xl font-extrabold text-[#242333] sm:text-[22px] lg:text-2xl xl:text-[32px]"><Num>{value}</Num></strong>
            </div>
          ))}
        </div>
        <div className={`grid gap-2 ${onDraft ? 'grid-cols-[minmax(0,2fr)_minmax(0,1fr)]' : ''} lg:w-[340px] xl:w-[380px]`}>
          <button
            type="button"
            data-testid="sales-bar-payment"
            disabled={disabled}
            onClick={payment.onOpen}
            className={`col-span-full flex min-h-10 min-w-0 items-center gap-2 rounded-[9px] border px-3 text-start text-sm font-bold ${payment.incomplete ? 'border-rose-300 bg-rose-50 text-rose-700' : 'border-[#E5E3EB] bg-[#F8F8FA] text-[#242333]'}`}
          >
            <span className="shrink-0 text-[#68657A]">{t('entry.paymentTitle')}</span>
            <span id={paymentId} className="min-w-0 flex-1 truncate">{payment.text}</span>
            {payment.incomplete ? <AlertCircle className="h-5 w-5 shrink-0" /> : <Pencil className="h-4 w-4 shrink-0 text-[#54349A]" />}
          </button>
          {onPrimary && (
            <button type="button" data-testid="sales-save-primary" disabled={disabled || payment.incomplete || Boolean(busyLabel)} aria-describedby={payment.incomplete ? paymentId : undefined} onClick={onPrimary} className="min-h-12 rounded-[9px] bg-[#54349A] px-3 text-base font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50">
              {busyLabel || primaryLabel}
            </button>
          )}
          {onDraft && (
            <button type="button" data-testid="sales-save-draft" disabled={disabled || Boolean(busyLabel)} onClick={onDraft} className={`${SECONDARY_BTN} min-h-12`}>
              {t('entry.saveDraftShort')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
