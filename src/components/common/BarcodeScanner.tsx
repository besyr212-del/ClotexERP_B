import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, X, Zap, ZapOff } from 'lucide-react';
import { BrowserMultiFormatReader } from '@zxing/browser';
import { createScanDeduper } from '../../lib/scanDedupe';
import { BarcodeFormat, DecodeHintType, NotFoundException } from '@zxing/library';

/**
 * قارئ باركود بالكاميرا (ZXing — يعمل على iPhone Safari وAndroid Chrome دون الاعتماد على BarcodeDetector).
 * مكوّن موحّد: single = يُغلق بعد أول قراءة، batch = يبقى مفتوحاً ويقرأ تباعاً مع منع التكرار غير المقصود.
 * القيمة المُسلَّمة نص خام كما قُرئ (الأصفار البادئة محفوظة)، ولا يغيّر آلية الإدخال اليدوي/Zebra.
 */
export type BarcodeScanMode = 'single' | 'batch';

const FORMATS = [
  BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.CODE_93, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.ITF, BarcodeFormat.CODABAR, BarcodeFormat.QR_CODE, BarcodeFormat.DATA_MATRIX,
];

export { createScanDeduper };

export function BarcodeScannerModal({ open, onClose, onDetect, mode = 'single', dedupeMs = 3000, title = 'مسح الباركود بالكاميرا' }: {
  open: boolean;
  onClose: () => void;
  onDetect: (code: string) => void;
  mode?: BarcodeScanMode;
  dedupeMs?: number;
  title?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const dedupe = useRef(createScanDeduper(dedupeMs));
  const onDetectRef = useRef(onDetect);
  onDetectRef.current = onDetect;
  const [error, setError] = useState('');
  const [torchOk, setTorchOk] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [count, setCount] = useState(0);
  const [last, setLast] = useState('');

  const stop = useCallback(() => {
    try { stopRef.current?.(); } catch { /* ignore */ }
    stopRef.current = null;
    const v = videoRef.current;
    const stream = (v?.srcObject as MediaStream | null) ?? null;
    stream?.getTracks().forEach((tr) => tr.stop());
    if (v) v.srcObject = null;
    trackRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    dedupe.current = createScanDeduper(dedupeMs);
    setError(''); setTorchOn(false); setTorchOk(false); setCount(0); setLast('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('الكاميرا غير متاحة: يلزم فتح النظام عبر HTTPS من متصفح يدعم الكاميرا.');
      return undefined;
    }
    let cancelled = false;
    const hints = new Map<DecodeHintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, FORMATS], [DecodeHintType.TRY_HARDER, true]]);
    const reader = new BrowserMultiFormatReader(hints as never, { delayBetweenScanAttempts: 120, delayBetweenScanSuccess: 400 });
    void (async () => {
      try {
        const controls = await reader.decodeFromConstraints(
          { audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
          videoRef.current!,
          (result, err) => {
            if (cancelled) return;
            if (result) {
              const code = result.getText();
              if (!code || !dedupe.current(code)) return;
              setLast(code); setCount((c) => c + 1);
              try { navigator.vibrate?.(60); } catch { /* ignore */ }
              onDetectRef.current(code);
              if (mode === 'single') { stop(); onClose(); }
            } else if (err && !(err instanceof NotFoundException)) {
              /* أخطاء فك الترميز العابرة تُتجاهل */
            }
          },
        );
        if (cancelled) { controls.stop(); return; }
        stopRef.current = () => controls.stop();
        const track = ((videoRef.current?.srcObject as MediaStream | null)?.getVideoTracks()[0]) ?? null;
        trackRef.current = track;
        const caps = (track?.getCapabilities?.() ?? {}) as { torch?: boolean };
        setTorchOk(!!caps.torch);
      } catch (e) {
        const name = (e as { name?: string })?.name;
        setError(name === 'NotAllowedError' ? 'تم رفض إذن الكاميرا. اسمح بالوصول للكاميرا من إعدادات المتصفح ثم أعد المحاولة.'
          : name === 'NotFoundError' ? 'لا توجد كاميرا متاحة على هذا الجهاز.' : 'تعذّر تشغيل الكاميرا.');
      }
    })();
    return () => { cancelled = true; stop(); };
  }, [open, mode, dedupeMs, onClose, stop]);

  const toggleTorch = async () => {
    const tr = trackRef.current; if (!tr) return;
    try { await tr.applyConstraints({ advanced: [{ torch: !torchOn } as MediaTrackConstraintSet] }); setTorchOn((v) => !v); } catch { setTorchOk(false); }
  };

  if (!open) return null;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} data-testid="barcode-scanner" className="fixed inset-0 z-[100] flex flex-col bg-black/90 text-white" dir="rtl">
      <div className="flex items-center justify-between p-3">
        <b>{title}</b>
        <div className="flex items-center gap-2">
          {torchOk && <button type="button" onClick={() => void toggleTorch()} aria-label="الفلاش" className="rounded-lg bg-white/15 p-2">{torchOn ? <Zap className="h-5 w-5 text-yellow-300" /> : <ZapOff className="h-5 w-5" />}</button>}
          <button type="button" onClick={() => { stop(); onClose(); }} aria-label="إغلاق" className="rounded-lg bg-white/15 p-2"><X className="h-5 w-5" /></button>
        </div>
      </div>
      <div className="relative flex-1">
        <video ref={videoRef} className="h-full w-full object-cover" playsInline muted autoPlay />
        <div className="pointer-events-none absolute inset-x-6 top-1/2 h-32 -translate-y-1/2 rounded-xl border-2 border-emerald-400/90" />
      </div>
      <div className="space-y-1 p-3 text-center text-sm">
        {error ? <p className="font-bold text-rose-300" role="alert">{error}</p>
          : <p className="text-slate-200">وجّه الكاميرا نحو الباركود{mode === 'batch' ? ' — يقرأ تباعاً دون تكرار' : ''}</p>}
        {last && <p className="font-mono text-emerald-300" dir="ltr" data-testid="scan-last">{last}{mode === 'batch' ? `  (${count})` : ''}</p>}
        {mode === 'batch' && <button type="button" onClick={() => { stop(); onClose(); }} className="rounded-lg bg-emerald-600 px-4 py-2 font-bold">تم</button>}
      </div>
    </div>,
    document.body,
  );
}

/** زر أيقونة الكاميرا بجانب حقل البحث — يفتح القارئ الموحّد. */
export function BarcodeScanButton({ onDetect, mode = 'single', className = '', title = 'مسح الباركود بالكاميرا' }: {
  onDetect: (code: string) => void; mode?: BarcodeScanMode; className?: string; title?: string;
}) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button type="button" title={title} aria-label={title} data-testid="barcode-scan-btn" onClick={() => setOpen(true)}
        className={className || 'inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white p-3 text-slate-700 hover:bg-slate-50'}>
        <Camera className="h-5 w-5" />
      </button>
      <BarcodeScannerModal open={open} onClose={close} onDetect={onDetect} mode={mode} title={title} />
    </>
  );
}
