import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { AuthUser } from '../../lib/api/authApi';
import { getPartyAuditDetailApi, type PartyAuditLogRow, type PartyAuditSide } from '../../lib/api/partyLogsApi';
import { fmtDateTime } from '../../lib/dateFormat';
import { auditActivityLabel, auditFullDescription, auditStatusLabel, formatAuditDiffValue, translateAuditDiffKey } from '../../lib/parties/auditLabels';
import { canAccessRoute } from '../../lib/permissionNav';
import { canSeeFinanceUser } from '../../lib/priceAccess';
import { SideDrawer } from '../common/SideDrawer';
import { PRIMARY, SECONDARY, TABLE_HEAD, TABLE_ROW } from '../inventory/screenUi';

const money = (value: number, currency: string | null) =>
  `${(Math.round(Number(value) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`;

/** تفاصيل حركة من السجل فوق القائمة: ما تغيّر أولاً، ثم من ومتى ولماذا. */
export const PartyAuditDetailDrawer = ({ side, initialRow, canSeeCost, me, onClose }: {
  side: PartyAuditSide; initialRow: PartyAuditLogRow; canSeeCost: boolean; me: AuthUser | null; onClose: () => void;
}) => {
  const { t } = useTranslation('partiesLog');
  const navigate = useNavigate();
  const [row, setRow] = useState(initialRow);
  useEffect(() => {
    let active = true;
    void getPartyAuditDetailApi(side, initialRow.eventKey).then((res) => { if (active && res.row) setRow(res.row); }).catch(() => undefined);
    return () => { active = false; };
  }, [side, initialRow.eventKey]);

  const before = row.before ?? {};
  const after = row.after ?? {};
  const compared = Object.keys(before).length > 0 && Object.keys(after).length > 0;
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map((key) => ({ key, from: formatAuditDiffValue(before[key], key), to: formatAuditDiffValue(after[key], key) }))
    .map((field) => ({ ...field, changed: compared && field.from !== field.to }))
    .sort((a, b) => Number(b.changed) - Number(a.changed));

  const statementRoute = side === 'customers' ? '/customers/statement' : '/suppliers/statement';
  const canOpenStatement = !row.partyDeleted && canAccessRoute(me, statementRoute) && canSeeFinanceUser(me, side);
  const canOpenTarget = Boolean(row.targetPath && !row.partyDeleted && canAccessRoute(me, row.targetPath.split(/[?#]/)[0]));
  const go = (path: string) => { onClose(); navigate(path); };
  const seesMoney = canSeeCost && !row.financialRedacted && row.amountKind !== 'REDACTED';
  const amount = row.amountKind === 'PENDING_PRICING' ? t('amountState.pendingPricing')
    : row.amountKind === 'NON_FINANCIAL' ? t('amountState.nonFinancial')
      : row.amountKind === 'UNSPECIFIED' || row.amount === null ? t('amountState.unspecified')
        : <bdi dir="ltr" className="text-[17px]">{money(row.amount, row.currencyCode)}</bdi>;

  const facts: Array<[string, React.ReactNode]> = [
    [t('modal.partyInfo'), <><bdi>{row.partyName}</bdi>{row.partyDeleted && ` (${t('table.deletedTag')})`}<span className="block text-xs font-normal text-[#68657A]">{[row.partyCode, row.partyPhone].filter(Boolean).map((x) => <bdi key={x} dir="ltr" className="me-2">{x}</bdi>)}</span></>],
    [t('modal.reference'), <><bdi dir="ltr">{row.referenceNo || '—'}</bdi><span className="block text-xs font-normal text-[#68657A]">{auditStatusLabel(row.status, row.statusLabelAr)}</span></>],
    [t('modal.eventAt'), <bdi dir="ltr">{fmtDateTime(row.eventAt)}</bdi>],
    [t('modal.actor'), <><bdi>{row.actorName || t('table.systemActor')}</bdi>{row.approverName && row.approverName !== row.actorName && <span className="block text-xs font-normal text-emerald-700">{t('modal.approver')}: <bdi>{row.approverName}</bdi></span>}</>],
    ...(side === 'customers' && row.salesRepName ? [[t('modal.salesRep'), <bdi>{row.salesRepName}</bdi>] as [string, React.ReactNode]] : []),
    ...(seesMoney ? [[t('modal.amount'), amount] as [string, React.ReactNode]] : []),
    ...(seesMoney && row.financialDelta ? [[t('modal.financialDelta'), <bdi dir="ltr" className={row.financialDelta > 0 ? 'text-emerald-700' : 'text-rose-700'}>{row.financialDelta > 0 ? '+' : ''}{money(row.financialDelta, row.currencyCode)}</bdi>] as [string, React.ReactNode]] : []),
  ];

  return (
    <SideDrawer
      title={auditActivityLabel(row.activityType, row.activityLabelAr)}
      closeLabel={t('actions.close')}
      testId="audit-detail-drawer"
      widthClass="max-w-xl"
      onClose={onClose}
      footer={(canOpenTarget || canOpenStatement) && <>
        {canOpenTarget && <button type="button" data-testid="audit-open-source-btn" onClick={() => go(row.targetPath!)} className={PRIMARY}>{t('actions.openDocument')}</button>}
        {canOpenStatement && <button type="button" data-testid="audit-open-statement-btn" onClick={() => go(`${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(row.partyId)}`)} className={SECONDARY}>{t('actions.openStatement')}</button>}
      </>}
    >
      <div className="space-y-4 text-sm text-[#242333]">
        {fields.length > 0 && (
          <div className="overflow-hidden rounded-xl border border-[#E5E3EB]" data-testid="audit-diff">
            <table className="w-full">
              <thead><tr className={TABLE_HEAD}><th>{t('modal.fieldCol')}</th><th>{t('modal.beforeCol')}</th><th>{t('modal.afterCol')}</th></tr></thead>
              <tbody>
                {fields.map(({ key, from, to, changed }) => (
                  <tr key={key} className={`${TABLE_ROW} align-top ${changed ? 'bg-amber-50' : ''}`}>
                    <td className="text-[13px] text-[#68657A]">{translateAuditDiffKey(key)}</td>
                    <td className="break-words">{from}</td>
                    <td className={`break-words ${changed ? 'font-bold' : ''}`}>{to}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div>
          <p>{auditFullDescription(row)}</p>
          {row.reason && (canSeeCost || !row.financialRedacted) && <p className="mt-1"><b>{t('modal.reason')}:</b> {row.reason}</p>}
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl bg-[#F8F8FA] p-3.5">
          {facts.map(([label, value]) => <div key={label} className="min-w-0 break-words"><dt className="text-[13px] text-[#68657A]">{label}</dt><dd className="font-bold">{value}</dd></div>)}
        </dl>
        {!seesMoney && <p className="rounded-lg bg-amber-50 px-3 py-2 text-[13px] text-amber-900">{t('modal.financialHiddenNote')}</p>}
        {row.targetPath && !row.partyDeleted && !canOpenTarget && <p className="text-[13px] text-[#68657A]">{t('modal.noDocLinkPermission')}</p>}
      </div>
    </SideDrawer>
  );
};
