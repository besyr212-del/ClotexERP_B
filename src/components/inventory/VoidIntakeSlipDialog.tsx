import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { ApiRequestError } from '../../lib/api/client';
import { getIntakeDispatchSlip, voidIntakeDispatchSlip, type ApiIntakeDispatchSlip, type ApiIntakeDispatchSlipLine } from '../../lib/api/intakeDispatchSlipsApi';
import { FormDialog } from '../treasury/treasuryUi';
import { fmtQty, useUnitLabels } from './RollEntry';

const REASON_MIN = 3;

/** المتر والكيلو كل لحاله: التوب المُدخل بالوزن يُجمع بالكيلو فقط. */
export function slipRollTotals(lines: Array<Pick<ApiIntakeDispatchSlipLine, 'entry_basis' | 'length_m' | 'weight_kg'>>) {
  const sum = { rolls: lines.length, meters: 0, kg: 0 };
  for (const l of lines) {
    if (l.entry_basis === 'WEIGHT') sum.kg += Number(l.weight_kg ?? l.length_m) || 0;
    else sum.meters += Number(l.length_m) || 0;
  }
  return sum;
}

/** تأكيد إلغاء إرسالية إدخال: يعرض ما سيخرج من المخزون ويطلب السبب. */
export const VoidIntakeSlipDialog = ({ slip, onClose, onVoided }: { slip: ApiIntakeDispatchSlip; onClose: () => void; onVoided: () => void }) => {
  const { t } = useTranslation('intakeOperations');
  const [meterUnit, kgUnit] = useUnitLabels();
  const [totals, setTotals] = useState<ReturnType<typeof slipRollTotals> | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getIntakeDispatchSlip(slip.id)
      .then((r) => { if (alive) setTotals(slipRollTotals(r.lines)); })
      .catch((e) => { if (alive) setError(e instanceof ApiRequestError ? e.message : t('loadFailed')); });
    return () => { alive = false; };
  }, [slip.id, t]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await voidIntakeDispatchSlip(slip.id, reason.trim());
      onVoided();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('void.failed'));
      setBusy(false);
    }
  };

  const quantities = totals
    ? [totals.meters > 0 ? { value: totals.meters, unit: meterUnit } : null, totals.kg > 0 ? { value: totals.kg, unit: kgUnit } : null].filter((x): x is { value: number; unit: string } => !!x)
    : [];

  return (
    <FormDialog
      title={t('void.title', { slipNo: slip.slip_no })} testId="void-slip-dialog" danger busy={busy}
      disabled={!totals || reason.trim().length < REASON_MIN}
      onClose={() => { if (!busy) onClose(); }} onSubmit={() => void submit()} submitLabel={t('void.button')} submitTestId="void-slip-submit" cancelLabel={t('void.back')} error={error}
    >
      <p className="text-[15px] leading-7">{t('void.explain')}</p>
      <dl className="grid grid-cols-2 gap-2 rounded-[10px] bg-[#F8F8FA] px-3.5 py-3" data-testid="void-slip-totals">
        <div>
          <dt className="text-[13px] text-[#68657A]">{t('void.rolls')}</dt>
          <dd className="text-lg font-bold">{totals ? <bdi>{totals.rolls}</bdi> : <Loader2 className="h-5 w-5 animate-spin" />}</dd>
        </div>
        <div>
          <dt className="text-[13px] text-[#68657A]">{t('void.quantity')}</dt>
          {quantities.map((x) => <dd key={x.unit} className="text-lg font-bold"><bdi>{fmtQty(x.value)}</bdi> <bdi>{x.unit}</bdi></dd>)}
        </div>
      </dl>
      <label className="block text-[15px] font-bold">{t('void.reason')}
        <textarea
          data-autofocus rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} data-testid="void-slip-reason"
          className="mt-1.5 block w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-base font-normal outline-none focus:border-[#54349A] focus:ring-2 focus:ring-[#54349A]/20"
        />
      </label>
    </FormDialog>
  );
};
