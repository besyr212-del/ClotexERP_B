import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, X, Zap, ZapOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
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

/** نتيجة اختيارية يعيدها المستدعي: ok=false تعني تكراراً/غير موجود/غير صالح لهذه العملية → تنبيه أحمر قصير دون إيقاف القراءة. */
export type ScanResult = void | { ok: boolean; message?: string; meters?: number } | Promise<void | { ok: boolean; message?: string; meters?: number }>;

/**
 * صوت القبول/الرفض. على iPhone: WebAudio يتبع مفتاح الصامت ويحتاج فتحاً بلمسة، و`navigator.vibrate` غير مدعوم أصلاً؛
 * لذلك نستعمل عنصر <audio> (يعمل غالباً حتى مع الصامت) بعد «تهيئته» داخل لمسة المستخدم، مع WebAudio كاحتياط،
 * والإشعار البصري الكبير (إطار + علامة ✔/✖ + نص) هو الضمان الأساسي حين لا يعمل الصوت ولا الاهتزاز.
 */
let audioCtx: AudioContext | null = null;
const wavUrls: { ok?: string; bad?: string } = {};
const audioEls: { ok?: HTMLAudioElement; bad?: HTMLAudioElement } = {};
function makeWav(tones: Array<[number, number]>): string {
  const rate = 22050;
  const parts: number[] = [];
  for (const [freq, ms] of tones) {
    const n = Math.floor((rate * ms) / 1000);
    for (let k = 0; k < n; k++) parts.push(Math.round(Math.sin((2 * Math.PI * freq * k) / rate) * 0.6 * 32767 * Math.min(1, (n - k) / 400)));
    for (let k = 0; k < Math.floor(rate * 0.04); k++) parts.push(0);
  }
  const buf = new ArrayBuffer(44 + parts.length * 2); const v = new DataView(buf);
  const w = (o: number, str: string) => { for (let k = 0; k < str.length; k++) v.setUint8(o + k, str.charCodeAt(k)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + parts.length * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, parts.length * 2, true);
  parts.forEach((x, k) => v.setInt16(44 + k * 2, x, true));
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
/** يُستدعى من داخل لمسة (زر فتح الكاميرا): يهيّئ الصوت لتعمل النغمات لاحقاً على iPhone. */
export function primeScannerAudio() {
  try {
    wavUrls.ok = wavUrls.ok ?? makeWav([[1100, 120]]);
    wavUrls.bad = wavUrls.bad ?? makeWav([[300, 160], [220, 220]]);
    for (const k of ['ok', 'bad'] as const) {
      if (!audioEls[k]) { const a = new Audio(wavUrls[k]); a.preload = 'auto'; audioEls[k] = a; }
      const a = audioEls[k]!; a.muted = true;
      void a.play().then(() => { a.pause(); a.currentTime = 0; a.muted = false; }).catch(() => { a.muted = false; });
    }
    const AC = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (AC) { audioCtx = audioCtx ?? new AC(); void audioCtx.resume?.(); }
  } catch { /* الصوت اختياري */ }
}
function beep(ok: boolean) {
  try {
    const el = audioEls[ok ? 'ok' : 'bad'];
    if (el) { el.currentTime = 0; void el.play().catch(() => undefined); return; }
  } catch { /* نكمل للاحتياط */ }
  try {
    if (!audioCtx) return;
    void audioCtx.resume?.();
    const tone = (freq: number, at: number, dur: number) => {
      const o = audioCtx!.createOscillator(); const g = audioCtx!.createGain();
      o.frequency.value = freq; g.gain.value = 0.2; o.connect(g); g.connect(audioCtx!.destination);
      o.start(audioCtx!.currentTime + at); o.stop(audioCtx!.currentTime + at + dur);
    };
    if (ok) tone(1100, 0, 0.12); else { tone(300, 0, 0.16); tone(220, 0.2, 0.22); }
  } catch { /* الصوت اختياري */ }
}

export function BarcodeScannerModal({ open, onClose, onDetect, mode = 'single', dedupeMs = 3000, title: customTitle }: {
  open: boolean;
  onClose: () => void;
  onDetect: (code: string) => ScanResult;
  mode?: BarcodeScanMode;
  dedupeMs?: number;
  title?: string;
}) {
  const { t, i18n } = useTranslation(['rollEntry', 'invoices']);
  const title = customTitle ?? t('cam.title');
  const [flash, setFlash] = useState<{ ok: boolean; message: string } | null>(null);
  const [recent, setRecent] = useState<Array<{ code: string; ok: boolean }>>([]);
  const [zoomCaps, setZoomCaps] = useState<{ min: number; max: number; step: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [meters, setMeters] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const dedupe = useRef(createScanDeduper(dedupeMs));
  const onDetectRef = useRef(onDetect);
  onDetectRef.current = onDetect;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  /** مفتاح نص الخطأ. */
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
    setError(''); setTorchOn(false); setTorchOk(false); setCount(0); setLast(''); setRecent([]); setFlash(null); setZoomCaps(null); setMeters(0);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('cam.needsHttps');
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
              setLast(code);
              void (async () => {
                let res: { ok: boolean; message?: string; meters?: number } = { ok: true };
                try { const r = await onDetectRef.current(code); if (r && typeof r === 'object') res = r; } catch { res = { ok: false }; }
                if (cancelled) return;
                if (res.ok) { setCount((c) => c + 1); setMeters((m) => m + (Number(res.meters) || 0)); }
                beep(res.ok);
                try { navigator.vibrate?.(res.ok ? 60 : [80, 60, 80]); } catch { /* ignore */ }
                setFlash({ ok: res.ok, message: res.message ?? '' });
                setRecent((r) => [{ code, ok: res.ok }, ...r].slice(0, 6));
                window.setTimeout(() => setFlash(null), 1300);
                if (mode === 'single' && res.ok) { stop(); onCloseRef.current(); }
              })();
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
        const zc = ((track?.getCapabilities?.() ?? {}) as { zoom?: { min: number; max: number; step?: number } }).zoom;
        if (zc && zc.max > zc.min) { setZoomCaps({ min: zc.min, max: zc.max, step: zc.step || 0.1 }); setZoom(zc.min); }
      } catch (e) {
        const name = (e as { name?: string })?.name;
        setError(name === 'NotAllowedError' ? 'cam.denied'
          : name === 'NotFoundError' ? 'cam.none' : 'cam.cantStart');
      }
    })();
    return () => { cancelled = true; stop(); };
  }, [open, mode, dedupeMs, stop]);

  const toggleTorch = async () => {
    const tr = trackRef.current; if (!tr) return;
    try { await tr.applyConstraints({ advanced: [{ torch: !torchOn } as MediaTrackConstraintSet] }); setTorchOn((v) => !v); } catch { setTorchOk(false); }
  };

  const applyZoom = async (z: number) => {
    setZoom(z);
    try { await trackRef.current?.applyConstraints({ advanced: [{ zoom: z } as MediaTrackConstraintSet] }); } catch { /* غير مدعوم */ }
  };

  if (!open) return null;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} data-testid="barcode-scanner" className="fixed inset-0 z-[1500] flex flex-col bg-black/90 text-white" dir={i18n.dir()}>
      <div className="flex items-center justify-between p-3">
        <b>{title}</b>
        <div className="flex items-center gap-2">
          {torchOk && <button type="button" onClick={() => void toggleTorch()} aria-label={t('cam.torch')} className="rounded-lg bg-white/15 p-2">{torchOn ? <Zap className="h-5 w-5 text-yellow-300" /> : <ZapOff className="h-5 w-5" />}</button>}
          <button type="button" onClick={() => { stop(); onClose(); }} aria-label={t('cam.close')} className="rounded-lg bg-white/15 p-2"><X className="h-5 w-5" /></button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <video ref={videoRef} className="h-full w-full object-cover" playsInline muted autoPlay />
        <div className={`pointer-events-none absolute inset-x-6 top-1/2 h-32 -translate-y-1/2 rounded-xl border-4 transition-colors ${flash ? (flash.ok ? 'border-emerald-400 bg-emerald-400/25' : 'border-rose-500 bg-rose-500/25') : 'border-emerald-400/90'}`} data-testid="scan-frame" data-state={flash ? (flash.ok ? 'ok' : 'bad') : 'idle'} />
        {flash && (
          <div className={`pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 ${flash.ok ? 'bg-emerald-500/45' : 'bg-rose-600/50'}`} role="alert" data-testid={flash.ok ? 'scan-ok-overlay' : 'scan-alert'}>
            <span className="text-8xl font-black leading-none drop-shadow">{flash.ok ? '✔' : '✖'}</span>
            <span className="max-w-[85%] rounded-lg bg-black/55 px-4 py-2 text-center text-lg font-black">{flash.ok ? `${t('cam.read')}${count > 0 ? ` · ${count}` : ''}` : flash.message || t('cam.rejected')}</span>
          </div>
        )}
      </div>
      <div className="space-y-1 p-3 text-center text-sm">
        {error ? <p className="font-bold text-rose-300" role="alert">{t(error)}</p>
          : <p className="text-slate-200">{t(mode === 'batch' ? 'cam.aimBatch' : 'cam.aim')}</p>}
        {last && <p className="font-mono text-emerald-300" dir="ltr" data-testid="scan-last">{last}</p>}
        {mode === 'batch' && count > 0 && <p className="font-bold text-emerald-300" data-testid="scan-accepted">{t('cam.accepted', { n: count })}{meters > 0 && <> · <bdi dir="ltr">{meters.toLocaleString('en-US', { maximumFractionDigits: 2 })}</bdi> {t('invoices:entry.unitMeterShort')}</>}</p>}
        {zoomCaps && <input type="range" aria-label={t('cam.zoom')} min={zoomCaps.min} max={zoomCaps.max} step={zoomCaps.step} value={zoom} onChange={(e) => void applyZoom(Number(e.target.value))} className="w-48" />}
        {mode === 'batch' && recent.length > 0 && <ul className="mx-auto max-w-sm space-y-0.5 text-xs" dir="ltr" data-testid="scan-recent">{recent.map((r, i) => <li key={`${r.code}-${i}`} className={r.ok ? 'text-emerald-300' : 'text-rose-300'}>{r.ok ? '✔' : '✖'} {r.code}</li>)}</ul>}
        {mode === 'batch' && <button type="button" onClick={() => { stop(); onClose(); }} className="rounded-lg bg-emerald-600 px-4 py-2 font-bold">{t('cam.done')}</button>}
      </div>
    </div>,
    document.body,
  );
}

/** زر أيقونة الكاميرا بجانب حقل البحث — يفتح القارئ الموحّد. */
export function BarcodeScanButton({ onDetect, mode = 'single', className = '', title: customTitle, disabled = false }: {
  onDetect: (code: string) => ScanResult; mode?: BarcodeScanMode; className?: string; title?: string; disabled?: boolean;
}) {
  const { t } = useTranslation('rollEntry');
  const title = customTitle ?? t('cam.title');
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button type="button" disabled={disabled} title={title} aria-label={title} data-testid="barcode-scan-btn" onClick={() => { primeScannerAudio(); setOpen(true); }}
        className={className || 'inline-flex items-center justify-center rounded-xl border border-slate-300 bg-white p-3 text-slate-700 hover:bg-slate-50'}>
        <Camera className="h-5 w-5" />
      </button>
      <BarcodeScannerModal open={open} onClose={close} onDetect={onDetect} mode={mode} title={title} />
    </>
  );
}
