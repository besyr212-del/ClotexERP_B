import { useCallback, useSyncExternalStore } from 'react';

/** قيمة استعلام وسائط CSS داخل React، تتحدّث عند تغيّر عرض الشاشة أو اتجاهها. */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches);
}
