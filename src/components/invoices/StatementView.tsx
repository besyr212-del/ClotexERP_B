import { useState, type ReactNode } from 'react';
import { EyeOff, MessageSquarePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isLineReturned, type FabricInvoiceSummary, type FabricInvoiceSummaryGroup } from '../../lib/fabricInvoiceSummary';
import { arInvoicePaymentStatusCode, arSaleTermsFromInvoice } from '../../lib/i18n/arTerminology';
import { cutWeightUnknown, statementQuantity, weightText } from '../../lib/invoiceKgLine';
import type { Invoice } from '../../types';
import { CopyBarcodeButton } from '../inventory/CopyBarcodeButton';

/** عرض كشف الفاتورة على الشاشة بنمط شاشة البيع. قالب الطباعة منفصل في `renderInvoiceStatementA4`، والأرقام تصل محسوبة من الصفحة. */

type Line = Invoice['items'][number];
export interface StatementGroup { group: FabricInvoiceSummaryGroup; rows: Line[] }

const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';
const TITLE = 'text-[17px] font-bold text-[#242333]';
const groupKey = (g: FabricInvoiceSummaryGroup) => `${g.materialName}-${g.designCode}-${g.unit}-${g.pricePerMeter}`;
export const formatNumber = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const formatMoney = (value: number, currency: string) => `${formatNumber(value)} ${currency || 'USD'}`;
const formatRate = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 6 });

const Num = ({ children, className = '' }: { children: ReactNode; className?: string }) => <bdi dir="ltr" className={`tabular-nums ${className}`}>{children}</bdi>;

const UnitBadge = ({ unit }: { unit: 'meter' | 'kg' }) => {
  const { t } = useTranslation('invoiceStatement');
  return <span className={`shrink-0 rounded-md px-2 py-0.5 text-sm font-bold ${unit === 'kg' ? 'bg-amber-100 text-amber-800' : 'bg-sky-100 text-sky-800'}`}>{t(`unit.${unit}`)}</span>;
};

const Row = ({ label, children, className = '' }: { label: string; children: ReactNode; className?: string }) => (
  <div className={`flex items-baseline justify-between gap-3 ${className}`}>
    <dt className="text-[#68657A]">{label}</dt>
    <dd className="min-w-0 break-words text-end font-bold text-[#242333]">{children}</dd>
  </div>
);

// ── الملخص المالي ────────────────────────────────────────────────────────────

export interface StatementAmounts {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  /** المعادل بالدولار للفواتير بعملة أخرى، أو undefined إن لم يُعرف سعر الصرف. */
  totalUsd?: number;
  paidUsd?: number;
  remainingUsd?: number;
  exchangeRateToUsd: number;
}

export const StatementFinancialCard = ({ invoice, amounts, currency, paymentCode }: {
  invoice: Invoice;
  amounts: StatementAmounts;
  currency: string;
  paymentCode: Parameters<typeof arInvoicePaymentStatusCode>[0];
}) => {
  const { t } = useTranslation('invoiceStatement');
  // فاتورة بعملتها دون تحويل: المعادل المخزّن صفر وسعر الصرف شكلي، فلا يُعرضان
  const foreign = currency !== 'USD' && (amounts.totalUsd ?? 0) > 0;
  const remaining = invoice.remainingAmount ?? 0;
  const usd = (value?: number) => (foreign && value != null ? <span className="block text-xs font-semibold text-[#68657A]"><Num>≈ {formatMoney(value, 'USD')}</Num></span> : null);
  return (
    <section className={CARD} data-testid="statement-financial">
      <div className="flex items-center justify-between gap-2">
        <h3 className={TITLE}>{t('settlement.invoiceTotal')}</h3>
        <span className={`rounded-md px-2 py-0.5 text-sm font-bold ${remaining > 0.005 ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-900'}`}>{arInvoicePaymentStatusCode(paymentCode)}</span>
      </div>
      <div>
        <strong className="text-[28px] font-extrabold leading-tight text-[#54349A]"><Num>{formatMoney(amounts.total, currency)}</Num></strong>
        {usd(amounts.totalUsd)}
      </div>
      <dl className="mt-2 space-y-1.5 border-t border-[#E5E3EB] pt-2.5 text-sm">
        {amounts.discount > 0 && <Row label={t('amountsSummary.subtotalBeforeDiscount')}><Num>{formatMoney(amounts.subtotal, currency)}</Num></Row>}
        {amounts.discount > 0 && <Row label={t('amountsSummary.discount')}><Num className="text-rose-700">−{formatMoney(amounts.discount, currency)}</Num></Row>}
        {amounts.tax > 0 && <Row label={t('amountsSummary.tax')}><Num>{formatMoney(amounts.tax, currency)}</Num></Row>}
        <Row label={t('settlement.paid')} className="text-base"><Num className="text-emerald-700">{formatMoney(invoice.paidAmount ?? 0, currency)}</Num>{(invoice.paidAmount ?? 0) > 0 && usd(amounts.paidUsd)}</Row>
        <Row label={t('settlement.remaining')} className="text-base"><Num className={remaining > 0.005 ? 'text-rose-700' : ''}>{formatMoney(remaining, currency)}</Num>{remaining > 0 && remaining !== amounts.total && usd(amounts.remainingUsd)}</Row>
        <Row label={t('view.terms')} className="border-t border-[#E5E3EB] pt-2">{arSaleTermsFromInvoice(invoice)}</Row>
        {foreign && <Row label={t('info.exchangeRateToUsd')}><Num>{amounts.exchangeRateToUsd > 0 ? formatRate(amounts.exchangeRateToUsd) : '—'}</Num></Row>}
      </dl>
    </section>
  );
};

export const StatementAmountsHidden = ({ onShow }: { onShow: () => void }) => {
  const { t } = useTranslation('invoiceStatement');
  return (
    <section data-testid="statement-amounts-hidden" className="flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2 text-sm font-bold text-amber-900">
      <EyeOff className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">{t('view.amountsHidden')}</span>
      <button type="button" onClick={onShow} className="min-h-9 shrink-0 underline underline-offset-4">{t('actions.showAmounts')}</button>
    </section>
  );
};

// ── ملخص الخامات ─────────────────────────────────────────────────────────────

const Stat = ({ label, value }: { label: string; value: string }) => (
  <div className="min-w-0">
    <span className="block text-xs font-bold text-[#68657A]">{label}</span>
    <strong className="whitespace-nowrap text-xl font-extrabold leading-tight text-[#242333]"><Num>{value}</Num></strong>
  </div>
);

export const StatementMaterials = ({ summary, currency, showAmounts, shownTotal, unknownWeightLabel }: {
  summary: FabricInvoiceSummary;
  currency: string;
  showAmounts: boolean;
  /** إجمالي الفاتورة المعروض بجانب الملخص: ما ساواه من مجاميع الخامات لا يُعاد. */
  shownTotal?: number;
  unknownWeightLabel?: string;
}) => {
  const { t } = useTranslation('invoiceStatement');
  const { totals, groups } = summary;
  const kilos = (x: { netKg?: number; totalKg: number; unknownWeightCount?: number }) => { const kg = x.netKg ?? x.totalKg; return weightText(formatNumber(kg), !(kg > 0), x.unknownWeightCount ?? 0, unknownWeightLabel ?? t('view.weightUnknown')); };
  /** الرقم وحده معزول الاتجاه؛ أما «غير معروف» فنص عادي. */
  const kilosNode = (x: Parameters<typeof kilos>[0]) => (x.unknownWeightCount ? <bdi>{kilos(x)}</bdi> : <Num>{kilos(x)}</Num>);
  const repeated = (amount: number) => shownTotal !== undefined && Math.abs(amount - shownTotal) < 0.005;
  const hasReturns = totals.returnedRollCount > 0 || totals.returnedMeters > 0 || (totals.returnedKg ?? 0) > 0;
  const soldReturned = (sold: string, returned: string) => <span className="block text-xs font-bold text-rose-700">{t('figures.soldReturned', { sold, returned })}</span>;
  return (
    <section className={CARD} data-testid="statement-materials">
      <h3 className={`${TITLE} mb-1`}>{t('view.materialsTitle')}</h3>
      {groups.map((g) => (
        <div key={groupKey(g)} className="space-y-1.5 border-t border-[#E5E3EB] py-2.5 first-of-type:border-t-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="break-words text-lg font-extrabold leading-snug text-[#242333]"><bdi>{g.materialName} <bdi dir="ltr">{g.designCode}</bdi></bdi></div>
              <div className="text-sm text-[#68657A]">{t('view.colors', { n: g.colorCount })}{g.unit === 'meter' && <> · {t('view.weight')} {kilosNode(g)}{!g.unknownWeightCount && <> {t('unit.kg')}</>}</>}</div>
            </div>
            {showAmounts && <div className="shrink-0 text-end text-sm text-[#68657A]">{t(g.unit === 'kg' ? 'view.pricePerKg' : 'view.pricePerMeter')}<Num className="block text-base font-bold text-[#242333]">{formatNumber(g.pricePerMeter)}</Num></div>}
          </div>
          <div className="flex flex-wrap justify-between gap-x-4 gap-y-1.5 rounded-[9px] bg-[#F8F8FA] px-2.5 py-2">
            <Stat label={t('view.rolls')} value={String(g.netRollCount)} />
            <Stat label={t(g.unit === 'kg' ? 'view.kilos' : 'view.meters')} value={formatNumber(g.unit === 'kg' ? g.netKg ?? g.totalKg : g.netMeters)} />
            {showAmounts && !(groups.length === 1 && repeated(g.totalAmount)) && <Stat label={t(g.returnedMeters > 0 || (g.returnedKg ?? 0) > 0 ? 'view.totalBeforeReturn' : 'view.total')} value={formatNumber(g.totalAmount)} />}
          </div>
          {g.returnedRollCount > 0 && soldReturned(String(g.rollCount), String(g.returnedRollCount))}
        </div>
      ))}
      {/* خامة واحدة بلا مرتجع: أرقامها فوق هي المجموع نفسه */}
      {(groups.length !== 1 || hasReturns) && <dl className="space-y-1 border-t border-[#E5E3EB] pt-2.5 text-sm" data-testid="statement-totals">
        <Row label={t('figures.rolls')}><Num>{totals.netRollCount}</Num>{totals.returnedRollCount > 0 && soldReturned(String(totals.rollCount), String(totals.returnedRollCount))}</Row>
        <Row label={t('figures.meters')}><Num>{formatNumber(totals.netMeters)}</Num>{totals.returnedMeters > 0 && soldReturned(formatNumber(totals.totalMeters), formatNumber(totals.returnedMeters))}</Row>
        <Row label={t('figures.kilos')}>{kilosNode(totals)}{(totals.returnedKg ?? 0) > 0 && soldReturned(formatNumber(totals.totalKg), formatNumber(totals.returnedKg ?? 0))}</Row>
        {showAmounts && !repeated(totals.totalAmount) && <Row label={t(totals.returnedMeters > 0 || (totals.returnedKg ?? 0) > 0 ? 'view.totalBeforeReturn' : 'view.total')}><Num>{formatMoney(totals.totalAmount, currency)}</Num></Row>}
      </dl>}
    </section>
  );
};

// ── الأتواب ──────────────────────────────────────────────────────────────────

/** ملاحظة السطر: زر هادئ حتى يحتاجها المستخدم، فلا تملأ الحقول الفارغة القائمة. */
const LineNote = ({ line, value, onChange }: { line: Line; value: string; onChange?: (value: string) => void }) => {
  const { t } = useTranslation('invoiceStatement');
  const [editing, setEditing] = useState(false);
  if (!onChange) return value ? <span className="order-last basis-full break-words text-sm">{value}</span> : null;
  if (!editing && !value) {
    return (
      <button type="button" data-testid="statement-note-add" aria-label={`${t('notes.add')} ${line.barcode ?? ''}`} onClick={() => setEditing(true)} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-1.5 text-sm font-bold text-[#54349A] hover:bg-[#F1EDFA]">
        <MessageSquarePlus className="h-4 w-4" /> {t('notes.add')}
      </button>
    );
  }
  return (
    <input
      type="text"
      autoFocus={editing}
      maxLength={300}
      dir="auto"
      data-testid="statement-note"
      aria-label={`${t('notes.label')} ${line.barcode ?? ''}`}
      placeholder={t('notes.placeholder')}
      value={value}
      onChange={(e) => { setEditing(true); onChange(e.target.value); }}
      className="order-last min-h-9 w-full basis-full rounded-lg border border-[#E5E3EB] bg-white px-2 text-base text-[#242333] focus:border-[#54349A] focus:outline-none sm:text-sm"
    />
  );
};

export const StatementRolls = ({ groups, currency, showAmounts, noteOf, onNote, cardsOnly = false }: {
  groups: StatementGroup[];
  currency: string;
  showAmounts: boolean;
  noteOf: (line: Line) => string;
  /** غير معرّف: الملاحظات للقراءة فقط. */
  onNote?: (line: Line, value: string) => void;
  /** بطاقات بكل المقاسات (داخل درج ضيق). */
  cardsOnly?: boolean;
}) => {
  const { t } = useTranslation('invoiceStatement');
  const count = groups.reduce((n, g) => n + g.rows.length, 0);
  const columns = showAmounts ? 7 : 6;
  const numbered = new Map(groups.flatMap((g) => g.rows).map((line, index) => [line, index + 1]));
  const unitOf = (line: Line) => (line.unitType === 'kg' ? 'kg' : 'meter');
  const soldOf = (line: Line) => { const q = statementQuantity(line); return unitOf(line) === 'kg' ? q.kg : q.meters; };
  const nameOf = (g: FabricInvoiceSummaryGroup) => <bdi>{g.materialName} <bdi dir="ltr">{g.designCode}</bdi></bdi>;
  const colorOf = (line: Line) => <><bdi>{line.colorName || '—'}</bdi> {line.colorCode && <bdi dir="ltr">{line.colorCode}</bdi>}</>;
  const returnedOf = (line: Line) => (isLineReturned(line.returnedQuantity)
    ? <span className="block text-xs font-bold text-rose-700">{t('returnBadge.returned')} <Num>{formatNumber(Number(line.returnedQuantity))}</Num> {t(`unit.${unitOf(line)}`)}</span>
    : null);
  /** `rollNo` في سطر الفاتورة يحمل لوط التوب (نفس ما يطبعه القالب في عمود اللوط). */
  const lotOf = (line: Line) => { const no = line.rollNo || line.rollNumber; return no && no !== line.barcode ? <span className="block text-xs text-[#68657A]">{t('view.lot')} <Num>{no}</Num></span> : null; };
  /** سطر القص: باركود القطعة المباعة هو الرئيسي، والأصل تحته. */
  const originalOf = (line: Line) => (line.cutOriginalBarcode ? <span className="col-span-2 block text-xs font-normal text-[#68657A]" data-testid="statement-cut-original">{t('view.cutFrom')} <Num>{line.cutOriginalBarcode}</Num></span> : null);
  const noteField = (line: Line) => <LineNote line={line} value={noteOf(line)} onChange={onNote && line.lineId ? (value) => onNote(line, value) : undefined} />;

  return (
    <section className={CARD} data-testid="statement-rolls">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className={TITLE}>{t('view.rolls')}</h3>
        <span className="rounded-full border border-[#E5E3EB] px-3 py-0.5 text-[13px] font-bold text-[#242333]">{t('groupHeader.rollsCount', { count })}</span>
      </div>
      {count === 0 && <p className="py-6 text-sm font-semibold text-[#68657A]">{t('view.noRolls')}</p>}

      <div className={cardsOnly ? '' : 'md:hidden'} data-testid="statement-cards">
        {groups.map(({ group, rows }) => (
          <div key={groupKey(group)}>
            {groups.length > 1 && <h4 className="-mx-3.5 break-words bg-[#F8F8FA] px-3.5 py-2 font-extrabold text-[#242333]">{nameOf(group)}</h4>}
            <ul>
              {rows.map((line) => (
                <li key={line.lineId ?? numbered.get(line)} className={`-mx-3.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 border-t border-[#E5E3EB] px-3.5 py-2.5 ${isLineReturned(line.returnedQuantity) ? 'bg-rose-50' : ''}`}>
                  <span className="min-w-0 break-words">
                    {groups.length === 1 && <span className="block font-bold text-[#242333]">{nameOf(group)}</span>}
                    <span className={groups.length === 1 ? 'text-sm text-[#68657A]' : 'font-bold text-[#242333]'}>{colorOf(line)}</span>
                  </span>
                  <span className="text-end">
                    <span className="flex items-center justify-end gap-1.5 whitespace-nowrap text-2xl font-extrabold leading-tight text-[#242333]"><Num>{formatNumber(soldOf(line))}</Num><UnitBadge unit={unitOf(line)} /></span>
                    {cardsOnly && unitOf(line) !== 'kg' && (
                      statementQuantity(line).kg > 0
                        ? <span className="block text-xs font-semibold text-[#68657A]"><Num>{formatNumber(statementQuantity(line).kg)}</Num> {t('unit.kg')}</span>
                        : line.weightDashWhenUnknown
                          ? <span className="block text-xs font-semibold text-[#68657A]">{t('view.weight')}: —</span>
                          : null
                    )}
                    {returnedOf(line)}
                  </span>
                  <span className="col-span-2 flex flex-wrap items-center gap-x-1">
                    <span className="inline-flex min-w-0 items-center text-sm text-[#68657A]"><Num>{numbered.get(line)}</Num>&nbsp;·&nbsp;<Num className="min-w-0 break-all">{line.barcode || '—'}</Num><CopyBarcodeButton barcode={line.barcode ?? ''} className="h-9 w-9" /></span>
                    {noteField(line)}
                    {showAmounts && <Num className="ms-auto font-bold text-[#54349A]">{formatMoney(line.total, currency)}</Num>}
                  </span>
                  {originalOf(line)}
                  {lotOf(line)}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      {count > 0 && !cardsOnly && (
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full border-collapse text-start text-sm" data-testid="statement-table">
            <thead>
              <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-2 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                <th>#</th>
                <th>{t('view.barcode')}</th>
                <th>{t('view.color')}</th>
                <th>{t('view.quantity')}</th>
                <th>{t('view.weightKg')}</th>
                {showAmounts && <th>{t('view.totalIn', { currency })}</th>}
                <th>{t('notes.label')}</th>
              </tr>
            </thead>
            {groups.map(({ group, rows }) => (
              <tbody key={groupKey(group)}>
                <tr className="border-t border-[#E5E3EB]"><th colSpan={columns} scope="rowgroup" className="px-2 pb-1 pt-3 text-start text-base font-extrabold text-[#242333]">{nameOf(group)}</th></tr>
                {rows.map((line) => (
                  <tr key={line.lineId ?? numbered.get(line)} data-testid="statement-row" className={`border-t border-[#E5E3EB] [&>td]:px-2 [&>td]:py-1.5 ${isLineReturned(line.returnedQuantity) ? 'bg-rose-50' : 'hover:bg-[#F8F8FA]'}`}>
                    <td className="text-[#68657A]"><Num>{numbered.get(line)}</Num></td>
                    <td className="font-semibold"><span className="inline-flex items-center gap-0.5 whitespace-nowrap"><Num>{line.barcode || '—'}</Num><CopyBarcodeButton barcode={line.barcode ?? ''} /></span>{originalOf(line)}{lotOf(line)}</td>
                    <td>{colorOf(line)}</td>
                    <td className="whitespace-nowrap"><span className="inline-flex items-center gap-1.5 text-xl font-extrabold text-[#242333]"><Num>{formatNumber(soldOf(line))}</Num><UnitBadge unit={unitOf(line)} /></span>{returnedOf(line)}</td>
                    <td className="whitespace-nowrap">{unitOf(line) === 'kg' || line.weightDashWhenUnknown ? '—' : cutWeightUnknown(line) ? <span className="text-[#68657A]">{t('view.weightUnknown')}</span> : <Num>{formatNumber(statementQuantity(line).kg)}</Num>}</td>
                    {showAmounts && <td className="whitespace-nowrap font-bold text-[#54349A]"><Num>{formatNumber(line.total)}</Num></td>}
                    <td className="min-w-[130px]">{noteField(line)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </section>
  );
};
