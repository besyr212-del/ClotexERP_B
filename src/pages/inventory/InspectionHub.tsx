import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePromptDialog } from '../../components/common/PromptDialog';
import { ApproveTab } from '../../components/inspection/ApproveTab';
import { DisposalTab } from '../../components/inspection/DisposalTab';
import { ReportsTab } from '../../components/inspection/ReportsTab';
import { SendTab } from '../../components/inspection/SendTab';
import { SettingsTab } from '../../components/inspection/SettingsTab';
import { WorkTab } from '../../components/inspection/WorkTab';
import { CARD } from '../../components/inventory/screenUi';
import { usePermissions } from '../../hooks/usePermissions';
import { inspEnums, type InspEnums } from '../../lib/api/stockCutInspectionApi';
import { useScreenState } from '../../lib/navState';

const TABS = ['send', 'work', 'approve', 'disposal', 'reports', 'settings'] as const;
type Tab = (typeof TABS)[number];

/** الفحص والجودة: كل قسم يظهر لصاحب صلاحيته فقط. */
export default function InspectionHub() {
  const { t } = useTranslation('inspection');
  const { has } = usePermissions();
  const visible = TABS.filter((tab) => has(`inspection.${tab}.view`));
  const [tab, setTab] = useScreenState<Tab | null>('tab', null);
  const current = tab && visible.includes(tab) ? tab : visible[0] ?? null;
  const { ask, dialog } = usePromptDialog();
  // نصوص المستندات المطبوعة تأتي من الخادم
  const [enums, setEnums] = useState<InspEnums | null>(null);
  useEffect(() => { void inspEnums().then(setEnums).catch(() => undefined); }, []);
  return (
    <div className="mx-auto max-w-5xl space-y-3.5">
      <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('title')}</h2>
      {visible.length > 1 && (
        <div role="tablist" className="flex gap-1 overflow-x-auto border-b border-[#E5E3EB]">
          {visible.map((key) => <button key={key} type="button" role="tab" aria-selected={current === key} data-testid={`inspection-tab-${key}`} onClick={() => setTab(key)} className={`min-h-11 shrink-0 whitespace-nowrap border-b-2 px-3 text-sm font-bold ${current === key ? 'border-[#54349A] text-[#54349A]' : 'border-transparent text-[#68657A] hover:text-[#242333]'}`}>{t(`tab_${key}`)}</button>)}
        </div>
      )}
      {!current && <p className={`${CARD} text-sm font-semibold text-[#68657A]`}>{t('noAccess')}</p>}
      {current === 'send' && <SendTab ask={ask} enums={enums} />}
      {current === 'work' && <WorkTab ask={ask} enums={enums} />}
      {current === 'approve' && <ApproveTab ask={ask} />}
      {current === 'disposal' && <DisposalTab ask={ask} />}
      {current === 'reports' && <ReportsTab />}
      {current === 'settings' && <SettingsTab />}
      {dialog}
    </div>
  );
}
