import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import type { ManufacturingResponse } from '../../lib/api/externalManufacturingApi';
import { FLOW_STEPS, jobFlow, toGroupable } from '../../lib/externalJobFlow';
import { groupRolls, rollTotals, type GroupableRoll } from '../../lib/inventory/rollGroups';
import { canAccessRoute } from '../../lib/permissionNav';
import { pickedRollsState } from '../../lib/pickedRolls';
import { canPriceUser } from '../../lib/priceAccess';
import { RollGroupList, RollTotalsText } from '../inventory/RollGroupList';
import { SalesLineSheet } from '../invoices/SalesEntryLayout';

const PRIMARY = 'inline-flex min-h-11 items-center rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white hover:bg-[#462A84]';
const SECONDARY = 'inline-flex min-h-11 items-center rounded-[9px] border border-[#E5E3EB] bg-white px-4 text-sm font-bold text-[#54349A] hover:bg-[#F8F8FA]';

/** ما يُباع من البضاعة المستلمة: كلها، أو خامة، أو لون، أو أتواب بعينها. ثم تفتح شاشة فاتورة البيع نفسها بها. */
const SellRollsSheet = ({ rolls, onClose }: { rolls: GroupableRoll[]; onClose: () => void }) => {
  const { t } = useTranslation('externalJobs');
  const navigate = useNavigate();
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(rolls.map((r) => r.id)));
  const groups = useMemo(() => groupRolls(rolls), [rolls]);
  const chosen = rolls.filter((r) => picked.has(r.id));
  const pick = (ids: string[], on: boolean) => setPicked((prev) => { const next = new Set(prev); ids.forEach((id) => (on ? next.add(id) : next.delete(id))); return next; });
  return (
    <SalesLineSheet
      title={t('flow.sellTitle')}
      testId="sell-received-sheet"
      onClose={onClose}
      doneLabel={t('flow.toInvoice')}
      doneDisabled={chosen.length === 0}
      onDone={() => navigate('/invoices/sales/new', { state: pickedRollsState(chosen.map((r) => r.barcode)) })}
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3 border-b border-[#E5E3EB] pb-1">
        <label className="flex min-h-11 cursor-pointer items-center gap-2 px-2 font-bold text-[#242333]">
          <input type="checkbox" checked={chosen.length === rolls.length} onChange={(e) => pick(rolls.map((r) => r.id), e.target.checked)} className="h-5 w-5 accent-emerald-600" />
          {t('flow.sellAll')}
        </label>
        <span data-testid="sell-picked-totals"><RollTotalsText totals={rollTotals(chosen)} className="text-sm font-bold text-emerald-800" /></span>
      </div>
      <RollGroupList groups={groups} picked={picked} onPick={pick} showRolls />
    </SalesLineSheet>
  );
};

/** خطوات المصنعية بأسمائها، وتحتها ما يستطيع هذا الموظف فعله الآن فقط. */
export const ManufacturingNextStep = ({ jobId, response, receiving = false }: {
  jobId: string;
  response: ManufacturingResponse;
  /** شاشة الاستلام نفسها: لا زر استلام فيها. */
  receiving?: boolean;
}) => {
  const { t } = useTranslation('externalJobs');
  const [user, setUser] = useState<AuthUser | null>(null);
  const [selling, setSelling] = useState(false);
  useEffect(() => { let live = true; void fetchMe().then((me) => { if (live) setUser(me); }).catch(() => undefined); return () => { live = false; }; }, []);
  const { data, canReceive } = response;
  const flow = useMemo(() => jobFlow(data), [data]);
  const rolls = useMemo(() => flow.sellable.map(toGroupable), [flow.sellable]);
  if (data.job.document_status === 'VOIDED') return null;

  const open = !data.job.lifecycle_closed_at && data.job.document_status === 'CONFIRMED' && !data.legacyMode;
  const mayReceive = !receiving && open && canReceive && !data.job.inventory_completed_at;
  const seesSales = Boolean(user) && canAccessRoute(user, '/invoices/sales');
  const maySell = rolls.length > 0 && seesSales && user?.role !== 'viewer' && canMatrix(user, 'sales.invoices', 'create');
  const drafts = seesSales && canPriceUser(user, 'sales.invoices') ? flow.drafts : [];
  const invoices = seesSales ? flow.invoices : [];
  // الزر البارز واحد: ما ينتظر السعر، ثم البيع، ثم الاستلام
  const main = drafts.length ? 'price' : maySell ? 'sell' : 'receive';
  const reached = FLOW_STEPS.indexOf(flow.step);

  return (
    <section data-testid="manufacturing-next-step" className="space-y-3 rounded-xl border border-[#E5E3EB] bg-white p-3.5">
      <ol className="grid grid-cols-4 gap-2">
        {FLOW_STEPS.map((step, i) => (
          <li key={step} aria-current={step === flow.step ? 'step' : undefined} className={`border-t-4 pt-1.5 text-sm font-bold sm:text-base ${i <= reached ? 'border-[#54349A]' : 'border-[#D5D1DF]'} ${step === flow.step ? 'text-[#54349A]' : 'text-[#242333]'}`}>{t(`flow.${step}`)}</li>
        ))}
      </ol>
      {(mayReceive || maySell || drafts.length > 0 || invoices.length > 0) && (
        <div className="flex flex-wrap gap-2">
          {drafts.map((d, i) => <Link key={d.id} data-testid="flow-price" to={`/invoices/sales/${d.id}/edit`} className={i === 0 ? PRIMARY : SECONDARY}>{t('flow.priceInvoice')}&nbsp;<bdi dir="ltr">{d.no}</bdi></Link>)}
          {maySell && <button type="button" data-testid="flow-sell" onClick={() => setSelling(true)} className={main === 'sell' ? PRIMARY : SECONDARY}>{t('flow.sell')}</button>}
          {mayReceive && <Link data-testid="lifecycle-receive-unified-link" to={`/purchases/intake-operations/new?mode=external&externalJobId=${jobId}`} className={main === 'receive' ? PRIMARY : SECONDARY}>{t('flow.receiveGoods')}</Link>}
          {invoices.map((d) => <Link key={d.id} data-testid="flow-invoice" to={`/invoices/sales?invoice=${d.id}`} className={SECONDARY}>{t('flow.openInvoice')}&nbsp;<bdi dir="ltr">{d.no}</bdi></Link>)}
        </div>
      )}
      {selling && <SellRollsSheet rolls={rolls} onClose={() => setSelling(false)} />}
    </section>
  );
};
