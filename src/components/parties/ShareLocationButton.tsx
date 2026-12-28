import React, { useState } from 'react';
import { Check, MapPin, Share2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * مشاركة موقع الإرسالية مع السائق: مشاركة النظام (الهاتف) ثم واتساب كبديل، ونسخ الرابط وفتحه في الخرائط.
 * الموقع هو لقطة الإرسالية التاريخية (لا يتأثر بتعديل مواقع الطرف لاحقاً). لا يرسل شيئاً تلقائياً.
 */
export const ShareLocationButton: React.FC<{ name: string | null | undefined; url: string | null | undefined; partyName?: string; docNo?: string; docLabel?: string }> = ({ name, url, partyName, docNo, docLabel = 'إرسالية' }) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  if (!url) return null;
  const text = [docNo ? `${docLabel} ${docNo}` : '', partyName ? `إلى: ${partyName}` : '', `الموقع${name ? ` (${name})` : ''}: ${url}`].filter(Boolean).join('\n');
  const share = async () => {
    if (typeof navigator.share === 'function') { try { await navigator.share({ title: name || 'موقع', text, url }); return; } catch { /* يرجع للواتساب */ } }
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
  };
  const copy = async () => { try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* لا شيء */ } };
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5" data-testid="share-location">
      <button type="button" onClick={() => void share()} data-testid="share-location-driver" className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-100">
        <Share2 className="h-4 w-4" /> {t('deliveryLocation.share')}
      </button>
      <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"><MapPin className="h-4 w-4" />{t('deliveryLocation.open')}</a>
      <button type="button" onClick={() => void copy()} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50">{copied ? <><Check className="h-4 w-4" />{t('deliveryLocation.copied')}</> : t('deliveryLocation.copy')}</button>
    </span>
  );
};
