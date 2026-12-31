import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { getExternalIndicators } from '../../lib/api/externalMfgApi';
import { ErrorLine, errMsg, nf } from './kit';

/**
 * مؤشرات المصنعية الخارجية (لوحة الإدارة): البضاعة لدى كل مورد، الإرساليات المتأخرة، الاستلامات بانتظار التسعير، الخدمات غير المفوترة،
 * وتقييم المورد. التكاليف والمقارنات والمبالغ لا يرسلها الخادم إلا للمخوّل (محاسب/مدير).
 */
export function ExternalMfgPanel() {
  const { i18n } = useTranslation();
  const isTr = (i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const [d, setD] = useState<Record<string, any> | null>(null), [err, setErr] = useState('');
  useEffect(() => { getExternalIndicators().then(setD).catch((e) => setErr(errMsg(e))); }, []);
  if (err) return <ErrorLine msg={err} />;
  if (!d) return <p className="cx-muted text-sm">{L('جارٍ تحميل مؤشرات المصنعية…', 'Fason göstergeleri yükleniyor…')}</p>;
  const c = d.counts ?? {};
  const late = Array.isArray(d.late) ? d.late : [];
  const goodsBySupplier = Array.isArray(d.goodsBySupplier) ? d.goodsBySupplier : [];
  const rating = Array.isArray(d.rating) ? d.rating : [];
  const costBySupplierService = Array.isArray(d.costBySupplierService) ? d.costBySupplierService : [];
  const priceComparison = Array.isArray(d.priceComparison) ? d.priceComparison : [];
  const unitLabel = (u: string) => u === 'KG' ? L('كغ', 'kg') : u === 'METER' ? L('م', 'm') : u === 'ROLL' ? L('توب', 'top') : L('مقطوع', 'sabit');
  const tile = (label: string, v: unknown, tone = 'neutral', href?: string) => { const body = <><div className="l">{label}</div><div className="v num">{String(v ?? 0)}</div></>; return href ? <Link to={href} className={`cx-tile ${tone}`}>{body}</Link> : <div className={`cx-tile ${tone}`}>{body}</div>; };
  return <div className="mt-3 space-y-3">
    <div className="cx-grid">
      {tile(L('إرساليات متأخرة (حسب الموعد)', 'Gecikmiş Gönderiler (Termin)'), late.length, late.length ? 'bad' : 'good', '/purchases/external-jobs')}
      {d.financial && <>{tile(L('استلامات بانتظار التسعير', 'Fiyatlandırma Bekleyen Teslimler'), c.receipts_pending_pricing, c.receipts_pending_pricing ? 'warn' : 'good', '/purchases/external-billing')}{tile(L('خدمات غير مفوترة', 'Faturalanmamış Hizmetler'), c.unbilled_services, c.unbilled_services ? 'warn' : 'good', '/purchases/external-billing')}</>}
      {d.financial && (d.unbilledAmounts ?? []).map((u: any) => <div key={u.currency} className="cx-tile"><div className="l">{L('مسعّر غير مفوتر', 'Fiyatlanmış Faturalanmamış')} — {u.currency}</div><div className="v num">{nf(u.total, 2)}</div></div>)}
    </div>
    <div className="grid gap-3 md:grid-cols-2">
      <div className="cx-card min-w-0 overflow-x-auto p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>{L('البضاعة لدى كل مورد', 'Tedarikçideki Mallar')}</b>
        <table className="cx-tbl mt-2"><thead><tr><th>{L('المورد', 'Tedarikçi')}</th><th>{L('إرساليات مفتوحة', 'Açık Gönderiler')}</th><th>{L('متبقٍّ (م)', 'Kalan (m)')}</th><th>{L('متأخرة', 'Gecikmiş')}</th></tr></thead><tbody>
          {goodsBySupplier.map((g: any) => <tr key={g.supplier_id}><td><Link to={`/suppliers/${g.supplier_id}/external`}>{g.supplier}</Link></td><td className="num">{g.open_jobs}</td><td className="num">{nf(g.remaining_m, 1)}</td><td className="num" style={g.late_jobs ? { color: 'var(--cx-bad)', fontWeight: 700 } : undefined}>{g.late_jobs}</td></tr>)}
          {!goodsBySupplier.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">{L('لا بضاعة لدى الموردين.', 'Tedarikçilerde mal yok.')}</td></tr>}</tbody></table></div>
      <div className="cx-card min-w-0 overflow-x-auto p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>{L('تقييم الموردين (جودة / خيسان / مواعيد)', 'Tedarikçi Değerlendirme (Kalite / Fire / Termin)')}</b>
        <table className="cx-tbl mt-2"><thead><tr><th>{L('المورد', 'Tedarikçi')}</th><th>{L('عيوب %', 'Kusur %')}</th><th>{L('نقص/خيسان %', 'Eksik/Fire %')}</th><th>{L('التزام بالموعد %', 'Zamanında %')}</th></tr></thead><tbody>
          {rating.map((r: any) => <tr key={r.supplierId}><td>{r.supplier}</td><td className="num">{r.defectPct ?? '—'}</td><td className="num">{r.shortagePct ?? '—'}</td><td className="num">{r.onTimePct ?? '—'}</td></tr>)}
          {!rating.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">{L('لا بيانات.', 'Veri yok.')}</td></tr>}</tbody></table>
        <p className="cx-muted mt-1 text-xs">{L('«—» = لا بيانات كافية (لا موعد استلام أو لا كميات إرسال)؛ لا تُختلق نسب.', '«—» = yetersiz veri (termin veya gönderi miktarı yok); oran uydurulmaz.')}</p></div>
    </div>
    {d.financial && <div className="grid gap-3 md:grid-cols-2">
      <div className="cx-card p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>{L('تكلفة المصنعية حسب المورد والخدمة', 'Tedarikçi ve Hizmete Göre Fason Maliyeti')}</b>
        <div className="max-h-64 overflow-auto"><table className="cx-tbl mt-2"><thead><tr><th>{L('المورد', 'Tedarikçi')}</th><th>{L('الخدمة', 'Hizmet')}</th><th>{L('الإجمالي', 'Toplam')}</th><th>{L('متوسط الوحدة', 'Ort. Birim')}</th></tr></thead><tbody>
          {costBySupplierService.map((r: any, i: number) => <tr key={i}><td>{r.supplier}</td><td>{r.service}</td><td className="num">{nf(r.total, 2)} {r.currency}</td><td className="num">{r.avg_unit_cost != null ? nf(r.avg_unit_cost, 3) : '—'}</td></tr>)}
          {!costBySupplierService.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">{L('لا تكاليف مسعّرة بعد.', 'Henüz fiyatlanmış maliyet yok.')}</td></tr>}</tbody></table></div></div>
      <div className="cx-card p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>{L('مقارنة أسعار الخدمات بين الموردين (السعر العام الساري)', 'Tedarikçiler Arası Hizmet Fiyat Karşılaştırması')}</b>
        <div className="max-h-64 overflow-auto"><table className="cx-tbl mt-2"><thead><tr><th>{L('الخدمة', 'Hizmet')}</th><th>{L('المورد', 'Tedarikçi')}</th><th>{L('السعر', 'Fiyat')}</th></tr></thead><tbody>
          {priceComparison.map((r: any, i: number) => <tr key={i}><td>{r.service}</td><td>{r.supplier}</td><td className="num">{nf(r.unit_price, 3)} {r.currency}/{unitLabel(r.unit)}</td></tr>)}
          {!priceComparison.length && <tr><td colSpan={3} className="cx-muted p-3 text-center">{L('لا أسعار.', 'Fiyat yok.')}</td></tr>}</tbody></table></div>
        <p className="cx-muted mt-1 text-xs">{L('كل عملة بقيمتها الأصلية دون تحويل.', 'Her para birimi çevrilmeden orijinal değerinde gösterilir.')}</p></div>
    </div>}
    {!d.financial && <p className="cx-muted text-xs">{L('المؤشرات المالية للمصنعية (التكاليف والأسعار والمبالغ) تظهر للمحاسب والمدير فقط.', 'Fason finansal göstergeleri (maliyet, fiyat ve tutarlar) yalnızca muhasebeci ve yöneticiye gösterilir.')}</p>}
  </div>;
}
