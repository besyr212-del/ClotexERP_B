import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getExternalIndicators } from '../../lib/api/externalMfgApi';
import { ErrorLine, errMsg, nf } from './kit';

/**
 * مؤشرات المصنعية الخارجية (لوحة الإدارة): البضاعة لدى كل مورد، الإرساليات المتأخرة، الاستلامات بانتظار التسعير، الخدمات غير المفوترة،
 * وتقييم المورد. التكاليف والمقارنات والمبالغ لا يرسلها الخادم إلا للمخوّل (محاسب/مدير).
 */
export function ExternalMfgPanel() {
  const [d, setD] = useState<Record<string, any> | null>(null), [err, setErr] = useState('');
  useEffect(() => { getExternalIndicators().then(setD).catch((e) => setErr(errMsg(e))); }, []);
  if (err) return <ErrorLine msg={err} />;
  if (!d) return <p className="cx-muted text-sm">جارٍ تحميل مؤشرات المصنعية…</p>;
  const c = d.counts ?? {};
  const late = Array.isArray(d.late) ? d.late : [];
  const goodsBySupplier = Array.isArray(d.goodsBySupplier) ? d.goodsBySupplier : [];
  const rating = Array.isArray(d.rating) ? d.rating : [];
  const costBySupplierService = Array.isArray(d.costBySupplierService) ? d.costBySupplierService : [];
  const priceComparison = Array.isArray(d.priceComparison) ? d.priceComparison : [];
  const tile = (label: string, v: unknown, tone = 'neutral', href?: string) => { const body = <><div className="l">{label}</div><div className="v num">{String(v ?? 0)}</div></>; return href ? <Link to={href} className={`cx-tile ${tone}`}>{body}</Link> : <div className={`cx-tile ${tone}`}>{body}</div>; };
  return <div className="mt-3 space-y-3">
    <div className="cx-grid">
      {tile('إرساليات متأخرة (حسب الموعد)', late.length, late.length ? 'bad' : 'good', '/purchases/external-jobs')}
      {d.financial && <>{tile('استلامات بانتظار التسعير', c.receipts_pending_pricing, c.receipts_pending_pricing ? 'warn' : 'good', '/purchases/external-billing')}{tile('خدمات غير مفوترة', c.unbilled_services, c.unbilled_services ? 'warn' : 'good', '/purchases/external-billing')}</>}
      {d.financial && (d.unbilledAmounts ?? []).map((u: any) => <div key={u.currency} className="cx-tile"><div className="l">مسعّر غير مفوتر — {u.currency}</div><div className="v num">{nf(u.total, 2)}</div></div>)}
    </div>
    <div className="grid gap-3 md:grid-cols-2">
      <div className="cx-card p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>البضاعة لدى كل مورد</b>
        <table className="cx-tbl mt-2"><thead><tr><th>المورد</th><th>إرساليات مفتوحة</th><th>متبقٍّ (م)</th><th>متأخرة</th></tr></thead><tbody>
          {goodsBySupplier.map((g: any) => <tr key={g.supplier_id}><td><Link to={`/suppliers/${g.supplier_id}/external`}>{g.supplier}</Link></td><td className="num">{g.open_jobs}</td><td className="num">{nf(g.remaining_m, 1)}</td><td className="num" style={g.late_jobs ? { color: 'var(--cx-bad)', fontWeight: 700 } : undefined}>{g.late_jobs}</td></tr>)}
          {!goodsBySupplier.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">لا بضاعة لدى الموردين.</td></tr>}</tbody></table></div>
      <div className="cx-card p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>تقييم الموردين (جودة / خيسان / مواعيد)</b>
        <table className="cx-tbl mt-2"><thead><tr><th>المورد</th><th>عيوب %</th><th>نقص/خيسان %</th><th>التزام بالموعد %</th></tr></thead><tbody>
          {rating.map((r: any) => <tr key={r.supplierId}><td>{r.supplier}</td><td className="num">{r.defectPct ?? '—'}</td><td className="num">{r.shortagePct ?? '—'}</td><td className="num">{r.onTimePct ?? '—'}</td></tr>)}
          {!rating.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">لا بيانات.</td></tr>}</tbody></table>
        <p className="cx-muted mt-1 text-xs">«—» = لا بيانات كافية (لا موعد استلام أو لا كميات إرسال)؛ لا تُختلق نسب.</p></div>
    </div>
    {d.financial && <div className="grid gap-3 md:grid-cols-2">
      <div className="cx-card p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>تكلفة المصنعية حسب المورد والخدمة</b>
        <div className="max-h-64 overflow-auto"><table className="cx-tbl mt-2"><thead><tr><th>المورد</th><th>الخدمة</th><th>الإجمالي</th><th>متوسط الوحدة</th></tr></thead><tbody>
          {costBySupplierService.map((r: any, i: number) => <tr key={i}><td>{r.supplier}</td><td>{r.service}</td><td className="num">{nf(r.total, 2)} {r.currency}</td><td className="num">{r.avg_unit_cost != null ? nf(r.avg_unit_cost, 3) : '—'}</td></tr>)}
          {!costBySupplierService.length && <tr><td colSpan={4} className="cx-muted p-3 text-center">لا تكاليف مسعّرة بعد.</td></tr>}</tbody></table></div></div>
      <div className="cx-card p-3"><b className="text-sm" style={{ color: 'var(--cx-brand)' }}>مقارنة أسعار الخدمات بين الموردين (السعر العام الساري)</b>
        <div className="max-h-64 overflow-auto"><table className="cx-tbl mt-2"><thead><tr><th>الخدمة</th><th>المورد</th><th>السعر</th></tr></thead><tbody>
          {priceComparison.map((r: any, i: number) => <tr key={i}><td>{r.service}</td><td>{r.supplier}</td><td className="num">{nf(r.unit_price, 3)} {r.currency}/{r.unit === 'KG' ? 'كغ' : r.unit === 'METER' ? 'م' : r.unit === 'ROLL' ? 'توب' : 'مقطوع'}</td></tr>)}
          {!priceComparison.length && <tr><td colSpan={3} className="cx-muted p-3 text-center">لا أسعار.</td></tr>}</tbody></table></div>
        <p className="cx-muted mt-1 text-xs">كل عملة بقيمتها الأصلية دون تحويل.</p></div>
    </div>}
    {!d.financial && <p className="cx-muted text-xs">المؤشرات المالية للمصنعية (التكاليف والأسعار والمبالغ) تظهر للمحاسب والمدير فقط.</p>}
  </div>;
}
