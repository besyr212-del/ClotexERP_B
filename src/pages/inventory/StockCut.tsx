import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Ban, FileText, History, Loader2, Pencil, Printer, Scissors, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DateInput } from '../../components/common/DateInput';
import { OperationHistoryModal } from '../../components/common/OperationHistoryModal';
import { usePromptDialog } from '../../components/common/PromptDialog';
import { RowActionsMenu } from '../../components/common/RowActionsMenu';
import { StickerPrintButton } from '../../components/inspection/StickerPrintButton';
import { MixedQty, Qty } from '../../components/inventory/Qty';
import { useUnitLabels } from '../../components/inventory/RollEntry';
import { CARD, H3, ICON_BUTTON, messageOf, PRIMARY, SECONDARY, TABLE_HEAD, TABLE_ROW } from '../../components/inventory/screenUi';
import { useRollBasket } from '../../components/inventory/useRollBasket';
import { entryFieldClass, entryLabelClass, EntrySection, SalesLineSheet } from '../../components/invoices/SalesEntryLayout';
import { useToast } from '../../components/NonBlockingToast';
import { usePermissions } from '../../hooks/usePermissions';
import type { FabricRollDto } from '../../lib/api/fabricRollsApi';
import {
  createStockCut, editStockCut, getStockCut, listStockCuts, logStockCutPrint, newRequestKey, stockCutHistory, voidStockCut,
  type StockCutDoc, type StockCutRow,
} from '../../lib/api/stockCutInspectionApi';
import { todayYmd } from '../../lib/businessDate';
import { fmtDate } from '../../lib/dateFormat';
import { displayItemCode } from '../../lib/importDisplay';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { renderStockCutHtml } from '../../lib/printing/renderStockInspectionDocs';

/** حدّ الخادم لإرسالية واحدة. */
const MAX_ROLLS = 50;
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const tokensOf = (s: string) => s.split(/[,\s،+]+/).filter(Boolean);
const parsePieces = (s: string) => tokensOf(s).map(Number).filter((x) => Number.isFinite(x) && x > 0);

const planOf = (roll: FabricRollDto, text: string) => {
  const unit: 'kg' | 'meter' = roll.entry_basis === 'WEIGHT' ? 'kg' : 'meter';
  const available = Number(unit === 'kg' ? Number(roll.actual_weight_kg) || roll.length_m : roll.length_m);
  const pieces = parsePieces(text);
  const sum = r3(pieces.reduce((a, b) => a + b, 0));
  const rest = r3(available - sum);
  const out = rest > 0.0005 ? [...pieces, rest] : pieces;
  const error = tokensOf(text).length !== pieces.length ? 'err_bad' : !pieces.length ? 'err_empty' : sum > available + 0.0005 ? 'err_over' : out.length < 2 ? 'err_two' : '';
  return { unit, available, out, error };
};

const StatusBadge = ({ status }: { status: string }) => {
  const { t } = useTranslation('stockCut');
  return <span className={`inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${status === 'VOID' ? 'bg-rose-100 text-rose-800' : 'bg-emerald-100 text-emerald-800'}`}>{t(status === 'VOID' ? 'status_VOID' : 'status_CONFIRMED')}</span>;
};

/** قطع الإرسالية: كل توب أصلي وتحته ما نتج عنه. */
const CutLines = ({ doc }: { doc: StockCutDoc }) => {
  const { t } = useTranslation('stockCut');
  const groups = [...new Map(doc.lines.map((l) => [l.originalRollId, doc.lines.filter((x) => x.originalRollId === l.originalRollId)])).values()];
  return (
    <ul className="space-y-2 text-sm" data-testid="stock-cut-lines">
      {groups.map(([first, ...others]) => (
        <li key={first.originalRollId} className="rounded-xl bg-[#F8F8FA] px-3 py-2">
          <div className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 break-words"><bdi className="font-bold text-[#242333]">{first.itemName} <bdi dir="ltr">{displayItemCode(first.itemCode)}</bdi></bdi> <bdi className="text-[#68657A]">{first.colorName}</bdi></span>
            <strong className="shrink-0"><Qty value={first.lengthBeforeM} unit={first.unit} /></strong>
          </div>
          <ul className="mt-1 divide-y divide-[#E5E3EB]">
            {[first, ...others].map((l) => (
              <li key={l.pieceRollId} className="flex justify-between gap-3 py-1.5"><span><bdi dir="ltr" className="font-bold">{l.pieceBarcode}</bdi>{l.isOriginal && <span className="text-[#68657A]"> ({t('isOriginal')})</span>}</span><Qty value={l.lengthAfterM} unit={l.unit} /></li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
};

const DocActions = ({ doc }: { doc: StockCutDoc }) => {
  const { t } = useTranslation('stockCut');
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      <StickerPrintButton className="flex-1" rollIds={doc.lines.map((l) => l.pieceRollId)} label={t('allStickers')} onPrinted={() => logStockCutPrint(doc.id)} />
      <button type="button" data-testid="stock-cut-print" className={`${SECONDARY} flex-1`} onClick={() => openDocumentPrintWindow(renderStockCutHtml(doc), t('printTitle', { no: doc.dispatch_no }))}><Printer className="h-4 w-4" /> {t('print')}</button>
    </div>
  );
};

type DateIssue = '' | 'typing' | 'badDate' | 'futureDate';
// الرسالة المعروضة؛ «typing» توقف الحفظ بلا رسالة لأن المستخدم ما زال يكتب التاريخ.
const dateMessageKey = (value: string, issue: DateIssue) => (issue && issue !== 'typing' ? issue : value ? '' : 'badDate');

// DateInput لا يرسل التاريخ المرفوض أو الناقص، فتبقى القيمة القديمة: نظهر السبب ونوقف الحفظ.
function CutDateField({ value, issue, onChange, onIssue }: { value: string; issue: DateIssue; onChange: (date: string) => void; onIssue: (issue: DateIssue) => void }) {
  const { t } = useTranslation('stockCut');
  const message = dateMessageKey(value, issue);
  // عند مغادرة الحقل يعود النص الناقص إلى التاريخ القديم: ننتظر قليلا كي لا تحفظ نفس النقرة تاريخا لم يره المستخدم بعد.
  const release = useRef(0);
  useEffect(() => () => { window.clearTimeout(release.current); onIssue(''); }, [onIssue]);
  return (
    <label className="block"><span className={entryLabelClass}>{t('date')}</span>
      <DateInput
        value={value}
        max={todayYmd()}
        onChange={(e) => onChange(e.target.value)}
        onValidityChange={(info) => {
          window.clearTimeout(release.current);
          onIssue(info.reason === 'above_max' ? 'futureDate' : info.invalid ? 'badDate' : info.rawIso ? '' : 'typing');
        }}
        onBlur={() => { if (issue === 'typing' || issue === 'badDate') release.current = window.setTimeout(() => onIssue(''), 500); }}
        className={entryFieldClass(Boolean(message))}
      />
      {message && <p role="alert" data-testid="stock-cut-date-error" className="mt-1 text-xs font-bold text-rose-700">{t(message)}</p>}
    </label>
  );
}

/** القص المخزني (دون بيع): تقسيم أتواب إلى قطع مستقلة داخل المخزون. لا عميل ولا فاتورة ولا حركة مالية. */
export default function StockCut() {
  const { t } = useTranslation('stockCut');
  const units = useUnitLabels();
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const { has } = usePermissions();
  const canVoid = has('inventory.stock_cut.delete');
  const canEditDate = has('inventory.stock_cut.approve');

  const [saving, setSaving] = useState(false);
  const basket = useRollBasket({ busy: saving, max: MAX_ROLLS, bulkTitle: t('bulkTitle') });
  const { rolls } = basket;
  const [pieces, setPieces] = useState<Record<string, string>>({});
  const [uniform, setUniform] = useState('');
  const [movementDate, setMovementDate] = useState(todayYmd());
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [requestKey, setRequestKey] = useState(newRequestKey);
  const [done, setDone] = useState<StockCutDoc | null>(null);

  const [list, setList] = useState<StockCutRow[] | null>(null);
  const [listError, setListError] = useState('');
  const [search, setSearch] = useState('');
  const [history, setHistory] = useState<StockCutRow | null>(null);
  const [open, setOpen] = useState<StockCutDoc | null>(null);
  const [editing, setEditing] = useState<{ row: StockCutRow; date: string; reason: string; why: string } | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [dateIssue, setDateIssue] = useState<DateIssue>('');
  const [editDateIssue, setEditDateIssue] = useState<DateIssue>('');
  const dateBlocked = !movementDate || Boolean(dateIssue);
  const dateMessage = dateMessageKey(movementDate, dateIssue);
  const editDateBlocked = Boolean(editing && canEditDate && (!editing.date || editDateIssue));

  const load = useCallback(async (query: string, live: () => boolean = () => true) => {
    try {
      const rows = await listStockCuts(query);
      if (live()) { setList(rows); setListError(''); }
    } catch (e) {
      if (live()) setListError(messageOf(e, t('loadFailed')));
    }
  }, [t]);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => void load(search.trim(), () => live), search ? 300 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [search, load]);

  const plans = useMemo(() => rolls.map((roll) => planOf(roll, pieces[roll.id] ?? '')), [rolls, pieces]);
  const valid = rolls.length > 0 && plans.every((p) => !p.error);
  const resultRolls = plans.reduce((a, p) => a + p.out.length, 0);

  const execute = async () => {
    if (!valid || dateBlocked || saving || basket.pending) return;
    setSaving(true);
    try {
      const res = await createStockCut({
        movementDate, reason: reason.trim() || undefined, notes: notes.trim() || undefined, requestKey,
        cuts: rolls.map((roll) => ({ rollId: roll.id, pieces: parsePieces(pieces[roll.id] ?? '') })),
      });
      showToast({ type: 'success', message: t(res.duplicate ? 'alreadyDone' : 'done', { no: res.dispatchNo }) });
      basket.clear();
      setPieces({}); setUniform(''); setReason(''); setNotes(''); setRequestKey(newRequestKey());
      void load(search.trim());
      setDone(await getStockCut(res.dispatchId).catch(() => null));
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('failed')) });
    } finally {
      setSaving(false);
    }
  };

  const show = async (row: StockCutRow) => {
    try { setOpen(await getStockCut(row.id)); } catch (e) { showToast({ type: 'error', message: messageOf(e, t('loadFailed')) }); }
  };
  const doVoid = async (row: StockCutRow) => {
    const why = await ask(t('voidAsk', { no: row.dispatch_no }));
    if (!why) return;
    try {
      await voidStockCut(row.id, why);
      showToast({ type: 'success', message: t('voided') });
      if (done?.id === row.id) setDone(null);
      void load(search.trim());
    } catch (e) { showToast({ type: 'error', message: messageOf(e, t('voidFailed')) }); }
  };
  const saveEdit = async () => {
    if (!editing || editBusy || editDateBlocked) return;
    setEditBusy(true);
    try {
      await editStockCut(editing.row.id, {
        ...(canEditDate && editing.date && editing.date !== editing.row.movement_date ? { movementDate: editing.date } : {}),
        reason: editing.reason, changeReason: editing.why.trim(),
      });
      showToast({ type: 'success', message: t('edited') });
      setEditing(null);
      void load(search.trim());
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('editFailed')) });
    } finally {
      setEditBusy(false);
    }
  };

  const actions = (row: StockCutRow) => (
    <RowActionsMenu testId="stock-cut-actions" ariaLabel={t('actions', { no: row.dispatch_no })} items={[
      { key: 'open', label: t('open'), icon: FileText, onClick: () => void show(row) },
      { key: 'history', label: t('history'), icon: History, onClick: () => setHistory(row) },
      ...(row.status !== 'VOID' ? [{ key: 'edit', label: t('edit'), icon: Pencil, onClick: () => setEditing({ row, date: row.movement_date, reason: row.reason ?? '', why: '' }) }] : []),
      ...(row.status !== 'VOID' && canVoid ? [{ key: 'void', label: t('void'), icon: Ban, danger: true, onClick: () => void doVoid(row) }] : []),
    ]} />
  );
  const numberButton = (row: StockCutRow) => <button type="button" data-testid="stock-cut-open" onClick={() => void show(row)} className="min-h-10 font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{row.dispatch_no}</bdi></button>;
  const rollsText = (row: StockCutRow) => t('summary', { before: row.original_rolls, after: row.result_rolls });

  return (
    <div className="mx-auto max-w-5xl space-y-3.5">
      <div>
        <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('title')}</h2>
        <p className="text-sm text-[#68657A]">{t('subtitle')}</p>
      </div>

      {basket.scanBox}

      {!rolls.length && !done && <section className={`${CARD} flex flex-wrap items-center justify-between gap-3 text-sm font-semibold text-[#68657A]`}>{t('scanFirst')} {basket.browseButton}</section>}

      {rolls.length > 0 && (
        <section className={`${CARD} space-y-3`} data-testid="stock-cut-form">
          <div className="flex items-center justify-between gap-3"><h3 className={H3}>{t('rolls', { n: rolls.length })}</h3>{basket.browseButton}</div>
          {rolls.length > 1 && (
            <div className="flex items-end gap-2">
              <label className="min-w-0 flex-1 sm:max-w-60"><span className={entryLabelClass}>{t('uniform')}</span>
                <input type="number" inputMode="decimal" min={0} step="any" dir="ltr" value={uniform} onChange={(e) => setUniform(e.target.value)} className={entryFieldClass()} />
              </label>
              <button type="button" disabled={!(Number(uniform) > 0)} onClick={() => setPieces(Object.fromEntries(rolls.map((r) => [r.id, uniform])))} className={SECONDARY}>{t('applyAll')}</button>
            </div>
          )}
          <ul className="divide-y divide-[#E5E3EB]">
            {rolls.map((roll, i) => {
              const plan = plans[i];
              const text = pieces[roll.id] ?? '';
              return (
                <li key={roll.id} data-testid="stock-cut-roll" className="grid gap-x-4 gap-y-2 py-3 sm:grid-cols-2">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="break-words font-bold text-[#242333]"><bdi>{roll.item_name} <bdi dir="ltr">{displayItemCode(roll.internal_code, roll.supplier_code_item)}</bdi></bdi></p>
                      <p className="break-words text-sm text-[#68657A]"><bdi>{roll.color_name_ar || roll.color_code}</bdi> · <bdi dir="ltr">{roll.barcode}</bdi>{roll.lot_no && <> · <bdi dir="ltr">{roll.lot_no}</bdi></>}</p>
                    </div>
                    <div className="shrink-0 text-end"><span className="block text-xs font-bold text-[#68657A]">{t('original')}</span><strong className="text-lg font-extrabold text-[#54349A]"><Qty value={plan.available} unit={plan.unit} /></strong></div>
                    <button type="button" aria-label={t('remove')} title={t('remove')} disabled={saving} onClick={() => basket.remove(roll.id)} className={ICON_BUTTON}><Trash2 className="h-4 w-4" /></button>
                  </div>
                  <label className="block min-w-0"><span className={entryLabelClass}>{t('pieces', { unit: units[plan.unit === 'kg' ? 1 : 0] })}</span>
                    <input dir="ltr" autoComplete="off" value={text} disabled={saving} placeholder="40 + 53" onChange={(e) => setPieces((cur) => ({ ...cur, [roll.id]: e.target.value }))} className={`${entryFieldClass(Boolean(text.trim() && plan.error))} text-lg font-bold`} />
                    <span className={`mt-1 block text-sm font-bold ${!text.trim() ? 'text-[#68657A]' : plan.error ? 'text-rose-700' : 'text-emerald-700'}`} data-testid="stock-cut-plan">
                      {!text.trim() ? t('piecesHint') : plan.error ? t(plan.error) : <>{t('result')} {plan.out.map((q, j) => <span key={j}>{j > 0 && ' + '}<Qty value={q} unit={plan.unit} /></span>)}</>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          <EntrySection testId="stock-cut-details" title={t('details')} hint={fmtDate(movementDate)} hasValue={Boolean(reason || notes)}>
            <div className="grid gap-3.5 sm:grid-cols-3">
              <CutDateField value={movementDate} issue={dateIssue} onChange={setMovementDate} onIssue={setDateIssue} />
              <label className="block"><span className={entryLabelClass}>{t('reason')}</span><input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} className={entryFieldClass()} /></label>
              <label className="block"><span className={entryLabelClass}>{t('notes')}</span><input value={notes} maxLength={1000} onChange={(e) => setNotes(e.target.value)} className={entryFieldClass()} /></label>
            </div>
          </EntrySection>
          {/* قسم التفاصيل قد يكون مطويا، فيظهر سبب توقف الزر بجانبه أيضا. */}
          {dateMessage && <p data-testid="stock-cut-date-blocked" className="text-sm font-bold text-rose-700">{t('date')}: {t(dateMessage)}</p>}
          <button type="button" data-testid="stock-cut-submit" disabled={!valid || dateBlocked || saving || basket.pending > 0} onClick={() => void execute()} className={`${PRIMARY} !min-h-12 w-full`}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scissors className="h-4 w-4" />} {saving ? t('busy') : <>{t('submit')}{valid && <span className="font-semibold">· {t('summary', { before: rolls.length, after: resultRolls })}</span>}</>}
          </button>
        </section>
      )}

      {done && (
        <section className={`${CARD} space-y-3 !border-emerald-200`} data-testid="stock-cut-done">
          <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className={H3}>{t('done', { no: done.dispatch_no })}</h3><strong className="text-[#68657A]"><MixedQty meters={done.totals.lengthAfterM} kg={done.totals.kgAfter} /></strong></div>
          <CutLines doc={done} />
          <DocActions doc={done} />
          <button type="button" onClick={() => setDone(null)} className={`${PRIMARY} w-full`}>{t('newCut')}</button>
        </section>
      )}

      <section className={`${CARD} !p-0`} data-testid="stock-cut-list">
        <div className="flex flex-wrap items-center gap-2 border-b border-[#E5E3EB] p-3.5">
          <h3 className={H3}>{t('listTitle')}</h3>
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t('search')} placeholder={t('search')} className={`${entryFieldClass()} ms-auto sm:!w-72`} />
        </div>
        {listError && <p role="alert" className="m-3.5 rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{listError}</p>}
        {!list && !listError && <Loader2 className="mx-auto my-10 h-6 w-6 animate-spin text-[#54349A]" />}
        {list?.length === 0 && <p className="py-10 text-center text-sm font-semibold text-[#68657A]">{t(search.trim() ? 'noMatch' : 'empty')}</p>}
        {list && list.length > 0 && (
          <>
            <ul className="divide-y divide-[#E5E3EB] sm:hidden">
              {list.map((row) => (
                <li key={row.id} className="flex items-start gap-1 py-2 pe-1.5 ps-3.5">
                  <div className="min-w-0 flex-1 text-sm text-[#68657A]">
                    <span className="flex items-center justify-between gap-2">{numberButton(row)}<StatusBadge status={row.status} /></span>
                    <span className="block font-bold text-[#242333]">{rollsText(row)}</span>
                    <span className="block break-words"><bdi dir="ltr">{fmtDate(row.movement_date)}</bdi>{row.created_by_name && <> · <bdi>{row.created_by_name}</bdi></>}{row.reason && <> · <bdi>{row.reason}</bdi></>}</span>
                  </div>
                  {actions(row)}
                </li>
              ))}
            </ul>
            <table className="hidden w-full border-collapse text-sm sm:table">
              <thead><tr className={TABLE_HEAD}><th>{t('colNo')}</th><th>{t('date')}</th><th>{t('colRolls')}</th><th>{t('colUser')}</th><th>{t('colReason')}</th><th>{t('colStatus')}</th><th /></tr></thead>
              <tbody>
                {list.map((row) => (
                  <tr key={row.id} data-testid="stock-cut-row" className={TABLE_ROW}>
                    <td>{numberButton(row)}</td><td className="whitespace-nowrap"><bdi dir="ltr">{fmtDate(row.movement_date)}</bdi></td><td className="font-bold">{rollsText(row)}</td>
                    <td><bdi>{row.created_by_name}</bdi></td><td className="break-words"><bdi>{row.reason}</bdi></td><td><StatusBadge status={row.status} /></td><td className="text-end">{actions(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>

      {open && (
        <SalesLineSheet title={`${open.dispatch_no} · ${fmtDate(open.movement_date)}`} testId="stock-cut-detail" doneLabel={t('close')} onClose={() => setOpen(null)}>
          <div className="space-y-3">
            <p className="flex items-center justify-between gap-2 text-sm font-bold"><StatusBadge status={open.status} /> <MixedQty meters={open.totals.lengthBeforeM} kg={open.totals.kgBefore} /></p>
            {(open.reason || open.notes) && <p className="break-words text-sm text-[#68657A]"><bdi>{[open.reason, open.notes].filter(Boolean).join(' · ')}</bdi></p>}
            <CutLines doc={open} />
            {open.status !== 'VOID' && <DocActions doc={open} />}
          </div>
        </SalesLineSheet>
      )}
      {editing && (
        <SalesLineSheet title={t('editTitle', { no: editing.row.dispatch_no })} testId="stock-cut-edit" doneLabel={t('save')} doneDisabled={editBusy || editDateBlocked || editing.why.trim().length < 3} onDone={() => void saveEdit()} onClose={() => setEditing(null)}>
          <div className="space-y-3.5">
            {canEditDate && <CutDateField value={editing.date} issue={editDateIssue} onChange={(date) => setEditing({ ...editing, date })} onIssue={setEditDateIssue} />}
            <label className="block"><span className={entryLabelClass}>{t('reason')}</span><input value={editing.reason} maxLength={300} onChange={(e) => setEditing({ ...editing, reason: e.target.value })} className={entryFieldClass()} /></label>
            <label className="block"><span className={entryLabelClass}>{t('changeReason')}</span><input value={editing.why} maxLength={500} onChange={(e) => setEditing({ ...editing, why: e.target.value })} className={entryFieldClass()} /></label>
          </div>
        </SalesLineSheet>
      )}
      {dialog}
      {history && <OperationHistoryModal title={t('historyTitle', { no: history.dispatch_no })} load={() => stockCutHistory(history.id)} onClose={() => setHistory(null)} />}
    </div>
  );
}
