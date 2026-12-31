import React from 'react';
import { useTranslation } from 'react-i18next';

/** شارة صغيرة لمرحلة التوب (خام/جاهز) بجانب الباركود: لا تغيّر الباركود ولا تصميم الستيكر. */
export const StageBadge: React.FC<{ stage?: 'RAW' | 'FINISHED' | null }> = ({ stage }) => {
  const { t } = useTranslation('inventory');
  if (!stage) return null;
  const raw = stage === 'RAW';
  return (
    <span
      data-testid="stage-badge"
      title={t(raw ? 'stageBadge.rawTitle' : 'stageBadge.finishedTitle')}
      className={`ms-1 inline-block rounded px-1 text-[10px] font-bold leading-4 ${raw ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'}`}
    >
      {t(raw ? 'stageBadge.raw' : 'stageBadge.finished')}
    </span>
  );
};
