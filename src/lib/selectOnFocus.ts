import type { FocusEvent, MouseEvent } from 'react';

/**
 * يحدد محتوى الخانة كله عند الدخول إليها، فتحلّ القراءة أو الكتابة التالية محله.
 * رفع زر الفأرة يلغي التحديد في المتصفح، لذا يُعاد للنقرة التي فتحت الخانة وحدها؛ النقرة التالية تضع المؤشر كالمعتاد.
 */
export const selectOnFocus = {
  onFocus: (e: FocusEvent<HTMLInputElement>) => e.currentTarget.select(),
  onMouseDown: (e: MouseEvent<HTMLInputElement>) => {
    if (document.activeElement !== e.currentTarget) e.currentTarget.dataset.entering = '1';
  },
  onMouseUp: (e: MouseEvent<HTMLInputElement>) => {
    if (!e.currentTarget.dataset.entering) return;
    delete e.currentTarget.dataset.entering;
    e.preventDefault();
    e.currentTarget.select();
  },
};
