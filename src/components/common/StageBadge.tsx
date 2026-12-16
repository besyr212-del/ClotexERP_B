import React from 'react';

/** شارة صغيرة لمرحلة التوب (خام/جاهز) بجانب الباركود: لا تغيّر الباركود ولا تصميم الستيكر. */
export const StageBadge: React.FC<{ stage?: 'RAW' | 'FINISHED' | null }> = ({ stage }) => {
  if (!stage) return null;
  const raw = stage === 'RAW';
  return (
    <span
      data-testid="stage-badge"
      title={raw ? 'قماش خام' : 'قماش جاهز'}
      className={`ms-1 inline-block rounded px-1 text-[10px] font-bold leading-4 ${raw ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'}`}
    >
      {raw ? 'خام' : 'جاهز'}
    </span>
  );
};
