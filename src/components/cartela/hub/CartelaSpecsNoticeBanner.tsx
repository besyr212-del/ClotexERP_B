import React, { useEffect, useRef, useState } from 'react';
import { Info, Layers } from 'lucide-react';
import {
  fetchCartelaSpecsMatch,
  type CartelaSpecsCandidate,
  type CartelaSpecsMatchResult,
} from '../../../lib/api/cartelaApi';

export interface UseCartelaSpecsAutoFillOptions {
  enabled: boolean;
  artCode: string;
  designNo: string;
  onUniqueAutoFill: (match: CartelaSpecsCandidate) => void;
}

export function useCartelaSpecsAutoFill({
  enabled,
  artCode,
  designNo,
  onUniqueAutoFill,
}: UseCartelaSpecsAutoFillOptions) {
  const [matchResult, setMatchResult] = useState<CartelaSpecsMatchResult>({
    status: 'NONE',
    match: null,
    candidates: [],
  });
  const [chosenCandidate, setChosenCandidate] = useState<CartelaSpecsCandidate | null>(null);
  const autoFillCallbackRef = useRef(onUniqueAutoFill);
  autoFillCallbackRef.current = onUniqueAutoFill;
  const lastFilledPairRef = useRef<string>('');

  useEffect(() => {
    const art = artCode.trim();
    const dsan = designNo.trim();
    if (!enabled || !art || !dsan) {
      setMatchResult({ status: 'NONE', match: null, candidates: [] });
      setChosenCandidate(null);
      if (!art || !dsan) lastFilledPairRef.current = '';
      return;
    }

    const pairKey = `${art.toUpperCase()}||${dsan.toUpperCase()}`;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void fetchCartelaSpecsMatch({ artCode: art, designNo: dsan })
        .then((res) => {
          if (cancelled) return;
          setMatchResult(res);
          setChosenCandidate(null);
          if (res.status === 'UNIQUE' && res.match && lastFilledPairRef.current !== pairKey) {
            lastFilledPairRef.current = pairKey;
            autoFillCallbackRef.current(res.match);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setMatchResult({ status: 'NONE', match: null, candidates: [] });
          }
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, artCode, designNo]);

  const activeReference = chosenCandidate ?? (matchResult.status === 'UNIQUE' ? matchResult.match : null);

  return {
    matchResult,
    activeReference,
    pickCandidate: (cand: CartelaSpecsCandidate) => setChosenCandidate(cand),
  };
}

export interface CartelaSpecsNoticeBannerProps {
  matchResult: CartelaSpecsMatchResult;
  activeReference: CartelaSpecsCandidate | null;
  currentGsm: number | string | null | undefined;
  onPickCandidate: (cand: CartelaSpecsCandidate) => void;
}

export const CartelaSpecsNoticeBanner: React.FC<CartelaSpecsNoticeBannerProps> = ({
  matchResult,
  activeReference,
  currentGsm,
  onPickCandidate,
}) => {
  const numericGsm = Number(currentGsm ?? 0);
  const refGsm = activeReference?.gsm ?? null;
  const hasGsmDiff =
    refGsm !== null &&
    refGsm > 0 &&
    Number.isFinite(numericGsm) &&
    numericGsm > 0 &&
    Math.abs(numericGsm - refGsm) > 0.01;

  if (matchResult.status === 'NONE' && !hasGsmDiff) return null;

  return (
    <div className="space-y-2" dir="rtl">
      {/* عند وجود عدة كارتيلات بمواصفات مختلفة: اقتراح اختياري بدون ملء تلقائي */}
      {matchResult.status === 'MULTIPLE' && matchResult.candidates.length > 0 && (
        <div
          data-testid="cartela-specs-multiple-picker"
          className="rounded-xl border border-[#54349A]/25 bg-[#F8F8FA] px-3 py-2.5 text-xs"
        >
          <div className="flex items-center gap-1.5 font-black text-[#242333]">
            <Layers className="h-3.5 w-3.5 text-[#54349A]" />
            <span>توجد أكثر من كارتيلة مطابقة بمواصفات مختلفة — اختر المواصفة عند الرغبة (لم يتم الملء التلقائي):</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {matchResult.candidates.map((cand) => {
              const selected = activeReference?.cartelaId === cand.cartelaId;
              return (
                <button
                  key={cand.cartelaId}
                  type="button"
                  data-testid={`cartela-specs-pick-${cand.serialNo}`}
                  onClick={() => onPickCandidate(cand)}
                  className={`rounded-lg border px-2.5 py-1 font-mono text-xs font-bold transition ${
                    selected
                      ? 'border-[#54349A] bg-[#54349A] text-white'
                      : 'border-[#E5E3EB] bg-white text-[#242333] hover:border-[#54349A]'
                  }`}
                >
                  #{cand.serialNo}: {cand.widthCm ? `${cand.widthCm}cm` : '—'} · {cand.gsm ? `${cand.gsm}gsm` : '—'}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* عند تطابق فريد مؤكد وعدم وجود اختلاف */}
      {matchResult.status === 'UNIQUE' && activeReference && !hasGsmDiff && (
        <div
          data-testid="cartela-specs-unique-matched"
          className="flex items-center gap-1.5 rounded-xl border border-emerald-200/80 bg-emerald-50/50 px-3 py-1.5 text-xs font-bold text-emerald-900"
        >
          <Info className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
          <span>
            مطابق لمواصفات الكارتيلة <b dir="ltr">#{activeReference.serialNo}</b> (
            {activeReference.widthCm ? `${activeReference.widthCm} سم` : '—'} ·{' '}
            {activeReference.gsm ? `${activeReference.gsm} GSM` : '—'}) — الحقول قابلة للتعديل اليدوي.
          </span>
        </div>
      )}

      {/* تنبيه بصري ناعم غير مانع عند اختلاف الـ GSM المدخل عن الكارتيلة المطابقة */}
      {hasGsmDiff && activeReference && (
        <div
          data-testid="cartela-gsm-mismatch-notice"
          className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs font-bold text-amber-900"
        >
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
          <span>
            تنبيه استرشادي: قيمة GSM المدخلة (<b dir="ltr">{numericGsm}</b>) تختلف عن المسجّلة في الكارتيلة{' '}
            <b dir="ltr">#{activeReference.serialNo}</b> (<b dir="ltr">{refGsm} gr/m²</b>) — التنبيه للمراجعة فقط ولا يمنع الحفظ ولا يغيّر الوزن الفعلي (كغ).
          </span>
        </div>
      )}
    </div>
  );
};
