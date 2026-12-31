import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Loader2, Pencil, Power } from 'lucide-react';
import { listCashboxMovements, type CashboxDto, type CashboxMovementRow } from '../../lib/api/cashboxesApi';
import { fmtDate } from '../../lib/dateFormat';
import { cashboxMovementText, cashboxNameText, cashboxNoteText } from '../../lib/serverTextTr';
import { RowActionsMenu, type RowActionItem } from '../common/RowActionsMenu';
import { SideDrawer } from '../common/SideDrawer';
import { BTN_PLAIN, BTN_PRIMARY, CARD, Money, Tag } from './treasuryUi';

const PAGE = 50;

/** كشف صندوق واحد: الرصيد، والحركات برصيدها المتتابع كما سجّلها الخادم. */
export const CashboxDrawer = ({ box, parentName, refreshKey, canTransfer, canEdit, canReceive, canPay, onClose, onTransfer, onEdit, onToggle }: {
  box: CashboxDto; parentName?: string; refreshKey: unknown; canTransfer: boolean; canEdit: boolean; canReceive: boolean; canPay: boolean;
  onClose: () => void; onTransfer: () => void; onEdit: () => void; onToggle: () => void;
}) => {
  const { t } = useTranslation('safes');
  const [rows, setRows] = useState<CashboxMovementRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async (live: () => boolean) => {
    try {
      const parts = await Promise.all(Array.from({ length: pages }, (_, i) => listCashboxMovements(box.id, { page: i + 1, pageSize: PAGE })));
      if (!live()) return;
      setRows(parts.flatMap((p) => p.data));
      setTotal(parts[0].total);
      setFailed(false);
    } catch {
      if (live()) setFailed(true);
    }
  }, [box.id, pages]);
  useEffect(() => {
    let alive = true;
    void load(() => alive);
    return () => { alive = false; };
  }, [load, refreshKey]);

  const menu: RowActionItem[] = canEdit ? [
    { key: 'edit', label: t('box.edit'), icon: Pencil, onClick: onEdit, testId: 'box-edit' },
    { key: 'toggle', label: box.is_active ? t('box.stop') : t('box.reopen'), icon: Power, danger: box.is_active, onClick: onToggle, testId: 'box-toggle' },
  ] : [];
  const grow = 'min-h-[50px] flex-1';
  const isChecks = box.account_kind === 'CHECKS';

  return (
    <SideDrawer
      title={cashboxNameText(box.name)} closeLabel={t('close')} testId="cashbox-drawer" widthClass="max-w-[560px]" onClose={onClose}
      footer={<>
        {isChecks ? <Link to="/treasury/checks-vault" className={`${BTN_PRIMARY} ${grow} text-base`}>{t('box.openChecks')}</Link>
          : !box.is_active ? (canEdit && <button type="button" className={`${BTN_PRIMARY} ${grow} text-base`} onClick={onToggle}>{t('box.reopen')}</button>)
            : <>
              {canTransfer && <button type="button" className={`${BTN_PRIMARY} min-h-[50px] flex-[2] text-base`} data-testid="box-transfer" onClick={onTransfer}>{t('box.transferFrom')}</button>}
              {canReceive && <Link to="/bonds/collection" className={`${BTN_PLAIN} ${grow}`}>{t('box.receive')}</Link>}
              {canPay && <Link to="/bonds/payment" className={`${BTN_PLAIN} ${grow}`}>{t('box.pay')}</Link>}
            </>}
        <div className="flex items-center"><RowActionsMenu secondary label="⋯" ariaLabel={t('options')} testId="box-menu" items={menu} /></div>
      </>}
    >
      <div className="space-y-3.5 text-[#242333]">
        <section className={`${CARD} p-3.5`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[#68657A]">{t('currentBalance')}</span>
            <span className="flex gap-1.5">{!box.is_active && <Tag>{t('suspended')}</Tag>}<Tag kind={box.account_kind}>{t(`kindShort.${box.account_kind}`)}</Tag></span>
          </div>
          <div className={`text-[32px] font-extrabold leading-tight ${Number(box.current_balance) < 0 ? 'text-rose-700' : 'text-[#54349A]'}`} data-testid="box-drawer-balance"><Money value={box.current_balance} currency={box.currency_code} /></div>
          <dl className="mt-2.5 space-y-1 border-t border-[#E5E3EB] pt-2.5 text-[15px]">
            <div className="flex justify-between gap-4"><dt className="text-[#68657A]">{t('modal.codeLabel')}</dt><dd className="min-w-0 break-all font-bold"><bdi dir="ltr">{box.code}</bdi></dd></div>
            {parentName && <div className="flex justify-between gap-4"><dt className="text-[#68657A]">{t('box.parent')}</dt><dd className="font-bold"><bdi>{cashboxNameText(parentName)}</bdi></dd></div>}
            {box.notes && <div className="flex justify-between gap-4"><dt className="text-[#68657A]">{t('transferModal.notesLabel')}</dt><dd className="min-w-0 break-words text-end font-bold"><bdi>{cashboxNoteText(box.notes)}</bdi></dd></div>}
          </dl>
        </section>
        <section className={`${CARD} overflow-hidden`}>
          <h4 className="px-3.5 py-3 text-lg font-bold">{t('box.statement')}</h4>
          {rows === null ? (failed ? <p className="px-4 pb-6 text-center text-sm font-bold text-rose-700">{t('loadError')}</p> : <p className="flex justify-center pb-6 text-[#68657A]"><Loader2 className="h-5 w-5 animate-spin" /></p>)
            : rows.length === 0 ? <p className="px-4 pb-8 pt-4 text-center text-[#68657A]">{t('box.noMovements')}</p>
              : rows.map((m) => {
                const incoming = m.direction === 'IN';
                return (
                  <div key={m.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-t border-[#E5E3EB] px-3.5 py-2.5" data-testid="box-movement">
                    <div className="min-w-0">
                      <p className="break-words font-bold"><bdi>{cashboxMovementText(m.description, m.source_no)}</bdi></p>
                      <p className="text-[13px] text-[#68657A]"><bdi dir="ltr">{fmtDate(m.movement_at)}</bdi>{m.source_no && (m.description.endsWith(` - ${m.source_no}`) || !m.description.includes(m.source_no)) && <> · <bdi dir="ltr">{m.source_no}</bdi></>}</p>
                    </div>
                    <div className="text-end">
                      <p className={`text-lg font-extrabold ${incoming ? 'text-[#157347]' : 'text-[#B4232F]'}`}><bdi dir="ltr">{incoming ? '+' : '−'}<Money value={m.amount} /></bdi></p>
                      {m.balance_after !== null && <p className="text-[13px] text-[#68657A]">{t('box.balance')} <Money value={m.balance_after} /></p>}
                    </div>
                  </div>
                );
              })}
          {rows && total > rows.length && <div className="border-t border-[#E5E3EB] p-3 text-center"><button type="button" className={BTN_PLAIN} onClick={() => setPages((p) => p + 1)}>{t('more')}</button></div>}
        </section>
      </div>
    </SideDrawer>
  );
};
