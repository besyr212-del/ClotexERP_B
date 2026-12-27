import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

/** أتواب محددة في قائمة المخزون تُفتح بها شاشة البيع أو الحجز. تُمرَّر مع التنقل لا في الرابط، فلا يحدّها طوله. */
export const pickedRollsState = (barcodes: string[]) => ({ pickedRollBarcodes: barcodes });

/** يمرّر الباركودات مرة واحدة إلى مسح الشاشة نفسه (بكل فحوصه ورسائل رفضه)، ثم يمسحها كي لا تتكرر عند تحديث الصفحة. */
export function usePickedRolls(scan: (barcode: string) => unknown, enabled = true) {
  const location = useLocation();
  const navigate = useNavigate();
  const done = useRef(false);
  useEffect(() => {
    const barcodes = (location.state as { pickedRollBarcodes?: string[] } | null)?.pickedRollBarcodes;
    if (!enabled || done.current || !barcodes?.length) return;
    done.current = true;
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
    barcodes.forEach((barcode) => void scan(barcode));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
}
