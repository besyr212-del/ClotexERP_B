import { useCallback, useEffect, useRef, useState } from 'react';

/** نتيجة مسح واحد: مقبول أو مرفوض مع نص يظهر تحت حقل المسح. */
export interface ScanOutcome {
  ok: boolean;
  message: string;
  meters?: number;
}

/**
 * طابور مسح متسلسل: كل قراءة تنتظر دورها فتُعالَج واحدةً بعد الأخرى مهما كانت سرعة الماسح أو بطء الشبكة،
 * فلا تُكتب قراءتان على السطر نفسه. تُستدعى دائماً أحدث نسخة من `process` كي ترى آخر حالة للأسطر.
 */
export function useScanQueue(process: (raw: string) => Promise<ScanOutcome>, failureMessage: (raw: string) => string) {
  const [pending, setPending] = useState(0);
  const processRef = useRef(process);
  processRef.current = process;
  const failureRef = useRef(failureMessage);
  failureRef.current = failureMessage;
  const tailRef = useRef<Promise<unknown>>(Promise.resolve());
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const enqueue = useCallback((raw: string): Promise<ScanOutcome> => {
    setPending((n) => n + 1);
    const run = tailRef.current.then(async (): Promise<ScanOutcome> => {
      try {
        if (!aliveRef.current) return { ok: false, message: '' };
        return await processRef.current(raw);
      } catch {
        return { ok: false, message: failureRef.current(raw) };
      } finally {
        if (aliveRef.current) setPending((n) => n - 1);
      }
    });
    tailRef.current = run;
    return run;
  }, []);

  return { enqueue, pending };
}
