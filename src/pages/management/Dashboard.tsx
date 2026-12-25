import { Component, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { tx } from '../../lib/orders/orderI18n';
import i18n from '../../i18n/config';
import type { ErrorInfo, ReactNode } from 'react';
import * as api from '../../lib/api/managementApi';
import type { Analytics, BranchMetrics, DashPrefs, LiquidityForecast, Money } from '../../lib/api/managementApi';
import { ChartCard, CurrencyTabs, HBars, LineChart, PALETTE } from './charts';
import { fetchMurashOrders, fetchOrderReport } from '../../lib/api/orderTrackingApi';
import type { OrderReportSummary } from '../../lib/api/orderTrackingApi';
import { ExternalMfgPanel } from './ExternalMfgPanel';
import { LinkCtx, MoneyLines, Section, Tile, deltaOf, nf, when } from './kit';
import type { Tone } from './kit';

const REGISTRY_TR: Record<string, string> = {
  summary: '1) Yönetici Özeti',
  attention: '2) Yönetici Müdahalesi Gerekenler',
  finance: '3) Finansal Durum',
  sales: '4) Satışlar ve Müşteriler',
  inventory: '5) Stok',
  external: '6) Fason ve Üretim',
  oversight: '7) Kullanıcılar ve Denetim',
};

/** سجل الأقسام والمؤشرات: مصدر واحد لترتيب الصفحة ولشاشة التخصيص (إخفاء/ترتيب لكل مستخدم — عرض فقط، لا صلاحيات). */
export const REGISTRY: Array<{ id: string; title: string; tiles: Array<{ id: string; label: string }> }> = [
  { id: 'summary', title: '1) الملخص التنفيذي', tiles: [{ id: 'sales', label: 'المبيعات' }, { id: 'salesMeters', label: 'المبيعات بالمتر' }, { id: 'purchases', label: 'المشتريات' }, { id: 'cash', label: 'أرصدة الصناديق' }, { id: 'receipts', label: 'المقبوضات' }, { id: 'payments', label: 'المدفوعات' }, { id: 'cheques', label: 'الشيكات قيد التحصيل' }] },
  { id: 'attention', title: '2) يحتاج تدخلاً إدارياً', tiles: [{ id: 'alertsHigh', label: 'تنبيهات عالية الأهمية' }, { id: 'alertsActive', label: 'تنبيهات نشطة' }, { id: 'decisions', label: 'قرارات وموافقات معلّقة' }, { id: 'lateOrders', label: 'طلبيات متأخرة' }, { id: 'sampleFollowUp', label: 'عينات متابعتها متأخرة' }, { id: 'sampleReady', label: 'عينات معتمدة لم تُحوَّل' }, { id: 'chequesLate', label: 'شيكات متأخرة' }, { id: 'limit', label: 'تجاوز حد الائتمان' }, { id: 'promise', label: 'موعد تحصيل متجاوز' }, { id: 'extLate', label: 'مصنعية خارجية متأخرة' }, { id: 'woLate', label: 'أوامر إنتاج متأخرة' }, { id: 'waiting', label: 'مسودات وتسعير بانتظار' }] },
  { id: 'finance', title: '3) المركز المالي', tiles: [{ id: 'custDebit', label: 'العملاء — مدينون لنا' }, { id: 'custCredit', label: 'العملاء — دائنون' }, { id: 'supDebit', label: 'الموردون — علينا' }, { id: 'supCredit', label: 'الموردون — لنا' }, { id: 'chequePending', label: 'شيكات مقبوضة قيد التحصيل' }, { id: 'custExpected', label: 'رصيد العملاء المتوقع بعد الشيكات' }] },
  { id: 'sales', title: '4) المبيعات والعملاء', tiles: [{ id: 'openOrders', label: 'طلبيات مفتوحة' }, { id: 'prepOrders', label: 'قيد التجهيز' }, { id: 'inactive', label: 'عملاء غير نشطين' }, { id: 'topCust', label: 'أكثر العملاء شراءً' }] },
  { id: 'inventory', title: '5) المخزون', tiles: [{ id: 'avail', label: 'المتاح' }, { id: 'availKg', label: 'الوزن المتاح (كغ)' }, { id: 'reserved', label: 'المحجوز' }, { id: 'quarantine', label: 'المعزول' }, { id: 'noLoc', label: 'أتواب بلا موقع' }, { id: 'slow', label: 'بضاعة راكدة' }, { id: 'transfers', label: 'مناقلات معلّقة' }, { id: 'prep', label: 'طلبيات قيد التجهيز' }, { id: 'ready', label: 'بانتظار التسليم' }] },
  { id: 'external', title: '6) المصنعية الخارجية والإنتاج', tiles: [{ id: 'extOpen', label: 'إرساليات مفتوحة' }, { id: 'extPartial', label: 'مستلمة جزئياً' }, { id: 'extSent', label: 'أمتار مرسلة' }, { id: 'extRecv', label: 'أمتار مستلمة' }, { id: 'extRem', label: 'أمتار متبقية' }, { id: 'woOpen', label: 'أوامر إنتاج مفتوحة' }] },
  { id: 'oversight', title: '7) المستخدمون والرقابة', tiles: [{ id: 'usersActive', label: 'المستخدمون النشطون' }, { id: 'usersOnline', label: 'المتصلون الآن' }] },
];

const money = (rows: Array<{ currency: string; total: number }>) => rows;
const count = (n: number, bad = false): Tone => (n > 0 ? (bad ? 'bad' : 'warn') : 'good');

export interface AttentionCounts { highAlerts: number; activeAlerts: number; decisions: number }

/** يرتّب الأقسام ويطبّق الإخفاء حسب تخصيص المستخدم. */
export function applyPrefs(prefs: DashPrefs | null) {
  const order = prefs?.order ?? [];
  const isTr = i18n.language === 'tr';
  const sections = [...REGISTRY]
    .sort((a, b) => { const ia = order.indexOf(a.id), ib = order.indexOf(b.id); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || REGISTRY.indexOf(a) - REGISTRY.indexOf(b); })
    .map((s) => (isTr && REGISTRY_TR[s.id] ? { ...s, title: REGISTRY_TR[s.id] } : s));
  return { sections, hidden: new Set(prefs?.hidden ?? []) };
}

const HIST_LABEL: Record<api.HistoryRow['kind'], string> = { sales: 'المبيعات', salesReturns: 'مرتجعات البيع', receipts: 'المقبوضات', payments: 'المدفوعات', purchases: 'المشتريات (بالكشف)', purchaseReturns: 'مرتجعات الشراء', otherJournals: 'قيود أخرى' };
const HIST_LABEL_TR: Record<api.HistoryRow['kind'], string> = { sales: 'Satışlar', salesReturns: 'Satış İadeleri', receipts: 'Tahsilatlar', payments: 'Ödemeler', purchases: 'Alımlar (Ekstre)', purchaseReturns: 'Alım İadeleri', otherJournals: 'Diğer Yevmiyeler' };
/** كشوف العملاء التاريخية المستوردة + حركات البرنامج: بتاريخ المستند الأصلي ولكل عملة؛ الرصيد الافتتاحي لا يُحتسب. قراءة فقط. */
function StatementHistoryPanel({ scope, branchId, from, to }: { scope: api.Scope; branchId?: string; from: string; to: string }) {
  const isTr = i18n.language === 'tr';
  const [mode, setMode] = useState<api.HistoryScope>('all');
  const [rows, setRows] = useState<api.HistoryRow[] | null>(null);
  useEffect(() => {
    let live = true; setRows(null);
    api.fetchStatementHistory(scope, from, to, mode, branchId).then((r) => { if (live) setRows(r); }).catch(() => { if (live) setRows([]); });
    return () => { live = false; };
  }, [scope, branchId, from, to, mode]);
  const kinds = [...new Set((rows ?? []).map((r) => r.kind))];
  const currencies = [...new Set((rows ?? []).map((r) => r.currency))].sort();
  const cell = (kind: string, cur: string) => (rows ?? []).filter((r) => r.kind === kind && r.currency === cur).reduce((s, r) => s + r.total, 0);
  const cnt = (kind: string, cur: string) => (rows ?? []).filter((r) => r.kind === kind && r.currency === cur).reduce((s, r) => s + r.count, 0);
  return <Section title={isTr ? '8) Geçmiş ve Yeni Müşteri Ekstreleri' : '8) كشوف العملاء التاريخية والجديدة'} defaultOpen={false} actions={
    <select aria-label={isTr ? 'Hareket kapsamı' : 'نطاق الحركات'} value={mode} onChange={(e) => setMode(e.target.value as api.HistoryScope)} className="rounded border px-2 py-1 text-xs">
      <option value="all">{isTr ? 'Tümü' : 'الكل'}</option><option value="historical">{isTr ? 'Geçmiş (İçe Aktarılan)' : 'تاريخية (مستوردة)'}</option><option value="new">{isTr ? 'Yeni (Sistemden)' : 'جديدة (من البرنامج)'}</option>
    </select>}>
    <p className="cx-muted mb-2 text-xs">{isTr ? 'Orijinal belge tarihine ve para birimine göre hesaplanır; açılış bakiyesi hariçtir.' : 'تُحتسب بتاريخ المستند الأصلي ولكل عملة على حدة، دون الرصيد الافتتاحي، ودون أي أثر على الصناديق أو البنوك أو المخزون.'}</p>
    {rows === null ? <p className="cx-muted text-xs">{isTr ? 'Yükleniyor…' : 'جارٍ التحميل…'}</p> : !kinds.length ? <p className="cx-muted text-xs">{isTr ? 'Seçilen dönem için hareket yok' : 'لا حركات ضمن الفترة والنطاق المحددين'}</p> : (
      <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-right"><th className="p-1">{isTr ? 'Kalem' : 'البند'}</th>{currencies.map((c) => <th key={c} className="p-1">{c}</th>)}</tr></thead>
        <tbody>{kinds.map((k) => <tr key={k} className="border-t"><td className="p-1 font-bold">{(isTr ? HIST_LABEL_TR : HIST_LABEL)[k]}</td>{currencies.map((c) => <td key={c} className="p-1">{cnt(k, c) ? `${nf(cell(k, c), 2)} (${cnt(k, c)})` : '—'}</td>)}</tr>)}</tbody></table></div>)}
  </Section>;
}

export function MetricsDashboard({ m, linked, prefs, attention, analytics, liquidity, onTab, branchId, scope }: {
  m: BranchMetrics; linked: boolean; prefs: DashPrefs | null; attention?: AttentionCounts | null; analytics?: Analytics | null; liquidity?: LiquidityForecast | null;
  onTab: (t: string) => void; branchId?: string; scope: api.Scope;
}) {
  const { i18n: reactI18n } = useTranslation();
  const isTr = (reactI18n?.language || i18n?.language || '').startsWith('tr');
  const L = (arText: string, trText: string) => (isTr ? trText : arText);
  const { sections, hidden } = applyPrefs(prefs);
  const show = (id: string) => !hidden.has(id);
  const cust = m.balances?.customers ?? [], sup = m.balances?.suppliers ?? [];
  const qtyCur = m.sales?.quantity?.current ?? { meters: 0, kg: 0, invoices: 0 };
  const qtyPrev = m.sales?.quantity?.previous ?? { meters: 0, kg: 0, invoices: 0 };
  const cmp = analytics?.cashMovement;
  const rcpt = (cmp?.current ?? []).map((r) => ({ currency: r.currency, total: r.receipts })), pay = (cmp?.current ?? []).map((r) => ({ currency: r.currency, total: r.payments }));
  const rcptPrev = (cmp?.previous ?? []).map((r) => ({ currency: r.currency, total: r.receipts })), payPrev = (cmp?.previous ?? []).map((r) => ({ currency: r.currency, total: r.payments }));
  const avKg = analytics?.inventoryByStatus?.find((s) => s.status === 'AVAILABLE')?.kg;
  const salesTone = (rows: Money[], prev: Money[]): Tone => { const d = rows.map((r) => deltaOf(rows, prev, r.currency)).filter(Boolean); return d.length && d.every((x) => x!.dir === 'up') ? 'good' : 'neutral'; };
  const hasData = (rows: Money[]) => rows.some((r) => Math.abs(r.total) > 0.004);
  const ccyList = (...lists: Array<Array<{ currency: string }>>) => [...new Set(lists.flatMap((l) => l.map((x) => x.currency)))].sort();
  const bf = (path: string, extra = '') => `${path}${extra}`;

  const body: Record<string, ReactNode[]> = {
    summary: [
      show('sales') && <Tile key="sales" label={L('المبيعات (الفترة)', 'Satışlar (Dönem)')} href="/invoices/sales" tone={salesTone(m.sales.current, m.sales.previous)} wide={m.sales.current.length > 1} hint={hasData(m.sales.previous) ? L('مقارنة بالفترة السابقة', 'Önceki dönemle karşılaştırma') : L('لا مقارنة: لا مبيعات سابقة', 'Karşılaştırma yok: önceki satış yok')}><MoneyLines rows={m.sales.current} deltaAgainst={m.sales.previous} /></Tile>,
      show('salesMeters') && <Tile key="salesMeters" label={L('المبيعات بالمتر (الفترة)', 'Metre Satışları (Dönem)')} href="/invoices/sales" tone={qtyCur.meters > qtyPrev.meters && qtyPrev.meters > 0 ? 'good' : 'neutral'} hint={`${qtyCur.invoices} ${L('فاتورة', 'fatura')}${(qtyCur.kg ?? 0) > 0 ? ` · ${L('بالكيلو', 'kg')}: ${nf(qtyCur.kg ?? 0, 1)} kg` : ''}`}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-2"><span className="num text-[.98rem] font-extrabold">{nf(qtyCur.meters, 1)}<span className="u">{isTr ? 'm' : 'م'}</span></span>
          {qtyPrev.meters > 0 && (() => { const d = ((qtyCur.meters - qtyPrev.meters) / qtyPrev.meters) * 100; return <span className={`text-[.68rem] font-bold ${d >= 0 ? 'cx-up' : 'cx-down'}`}>{d >= 0 ? '▲' : '▼'} {nf(Math.abs(d), 1)}%</span>; })()}</div>
      </Tile>,
      show('purchases') && <Tile key="purchases" label={L('المشتريات (الفترة)', 'Alımlar (Dönem)')} href="/invoices/purchases" wide={m.purchases.current.length > 1} hint={hasData(m.purchases.previous) ? L('مقارنة بالفترة السابقة', 'Önceki dönemle karşılaştırma') : undefined}><MoneyLines rows={m.purchases.current} deltaAgainst={m.purchases.previous} /></Tile>,
      show('cash') && <Tile key="cash" label={L('أرصدة الصناديق (الآن)', 'Kasa Bakiyeleri (Şimdi)')} href="/treasury/safes" wide={m.cash.length > 1}><MoneyLines rows={m.cash} /></Tile>,
      show('receipts') && <Tile key="receipts" label={L('المقبوضات (الفترة)', 'Tahsilatlar (Dönem)')} href="/treasury/log" tone="neutral" wide={rcpt.length > 1} hint={analytics ? undefined : L('جارٍ التحميل…', 'Yükleniyor…')}><MoneyLines rows={money(rcpt)} deltaAgainst={rcptPrev} /></Tile>,
      show('payments') && <Tile key="payments" label={L('المدفوعات (الفترة)', 'Ödemeler (Dönem)')} href="/treasury/log" tone="neutral" wide={pay.length > 1} hint={analytics ? undefined : L('جارٍ التحميل…', 'Yükleniyor…')}><MoneyLines rows={money(pay)} deltaAgainst={payPrev} /></Tile>,
      show('cheques') && <Tile key="cheques" label={`${L('شيكات قيد التحصيل', 'Tahsildeki Çekler')} (${m.cheques.pending})`} href="/treasury/checks-vault" tone={m.cheques.overdue ? 'bad' : 'neutral'} wide={m.cheques.pendingByCurrency.length > 1} hint={m.cheques.overdue ? `${L('منها متأخر', 'Gecikmiş')}: ${m.cheques.overdue}` : undefined}><MoneyLines rows={m.cheques.pendingByCurrency} /></Tile>,
    ],
    attention: [
      show('alertsHigh') && <Tile key="alertsHigh" label={L('تنبيهات عالية الأهمية', 'Yüksek Önemli Uyarılar')} tone={count(attention?.highAlerts ?? 0, true)} value={attention?.highAlerts ?? '—'} hint={L('مركز التنبيهات', 'Uyarı Merkezi')} />,
      show('alertsActive') && <Tile key="alertsActive" label={L('تنبيهات نشطة', 'Aktif Uyarılar')} tone={count(attention?.activeAlerts ?? 0)} value={attention?.activeAlerts ?? '—'} />,
      show('decisions') && <Tile key="decisions" label={L('قرارات وموافقات معلّقة', 'Bekleyen Karar ve Onaylar')} href="/approvals-center" tone={count(attention?.decisions ?? 0)} value={attention?.decisions ?? '—'} hint={L('تُعتمد من شاشاتها الأصلية', 'Kendi ekranlarından onaylanır')} />,
      show('lateOrders') && <Tile key="lateOrders" label={L('طلبيات متأخرة', 'Gecikmiş Siparişler')} href="/orders" tone={count(m.orders.late)} value={m.orders.late} />,
      show('sampleFollowUp') && <Tile key="sampleFollowUp" label={L('عينات متابعتها متأخرة', 'Takibi Gecikmiş Numuneler')} href="/samples?late=1" tone={count(m.samples.overdueFollowUp)} value={m.samples.overdueFollowUp} hint={`${m.samples.open} ${L('عينة مفتوحة', 'açık numune')} · ${m.samples.overdueTasks} ${L('مهمة متأخرة', 'gecikmiş görev')}`} />,
      show('sampleReady') && <Tile key="sampleReady" label={L('عينات معتمدة لم تُحوَّل لطلبية', 'Siparişe Dönüştürülmemiş Onaylı Numuneler')} href="/samples" tone={count(m.samples.approvedNotConverted)} value={m.samples.approvedNotConverted} />,
      show('chequesLate') && <Tile key="chequesLate" label={L('شيكات متأخرة التحصيل', 'Tahsilatı Gecikmiş Çekler')} href="/treasury/checks-vault" tone={count(m.cheques.overdue, true)} value={m.cheques.overdue} />,
      show('limit') && <Tile key="limit" label={L('عملاء تجاوزوا حد الائتمان', 'Kredi Limitini Aşan Müşteriler')} href={bf('/customers/balances', '?alerts=1')} tone={count(m.balances.customerAlerts.limitExceeded, true)} value={m.balances.customerAlerts.limitExceeded} />,
      show('promise') && <Tile key="promise" label={L('تجاوز موعد التحصيل', 'Vadesi Geçmiş Tahsilatlar')} href={bf('/customers/balances', '?alerts=1')} tone={count(m.balances.customerAlerts.promiseOverdue)} value={m.balances.customerAlerts.promiseOverdue} hint={m.balances.supplierPromiseOverdue ? `${L('موردون', 'Tedarikçiler')}: ${m.balances.supplierPromiseOverdue}` : undefined} />,
      show('extLate') && <Tile key="extLate" label={L(`مصنعية خارجية متأخرة (> ${m.external.lateThresholdDays} يوماً)`, `Gecikmiş Fason (> ${m.external.lateThresholdDays} gün)`)} href="/purchases/external-jobs" tone={count(m.external.late)} value={m.external.late} />,
      show('woLate') && <Tile key="woLate" label={L('أوامر إنتاج متأخرة', 'Gecikmiş Üretim Emirleri')} href="/manufacturing" tone={count(m.production.late)} value={m.production.late} />,
      show('waiting') && <Tile key="waiting" label={L('مسودات وتسعير بانتظار الإجراء', 'İşlem Bekleyen Taslak ve Fiyatlandırmalar')} href="/approvals-center" tone={count(m.waiting.salesDrafts + m.waiting.purchaseDrafts + m.waiting.pricingQueue + m.waiting.editRequests + m.waiting.wasteDrafts)} value={m.waiting.salesDrafts + m.waiting.purchaseDrafts + m.waiting.pricingQueue + m.waiting.editRequests + m.waiting.wasteDrafts} hint={`${L('بيع', 'Satış')} ${m.waiting.salesDrafts} · ${L('شراء', 'Alım')} ${m.waiting.purchaseDrafts} · ${L('تسعير', 'Fiyat')} ${m.waiting.pricingQueue} · ${L('إذن', 'İzin')} ${m.waiting.editRequests} · ${L('إهلاك', 'Fire')} ${m.waiting.wasteDrafts}`} />,
    ],
    finance: [
      show('custDebit') && <Tile key="custDebit" label={L('العملاء — مدينون لنا (حسب كشف الحساب)', 'Müşteriler — Bize Borçlu (Ekstreye göre)')} href="/customers/balances" wide={cust.length > 1}><MoneyLines rows={cust.map((r) => ({ currency: r.currency, total: r.owedToUs }))} /></Tile>,
      show('custCredit') && <Tile key="custCredit" label={L('العملاء — أرصدة دائنة (لهم علينا)', 'Müşteriler — Alacaklı Bakiyeler')} href="/customers/balances" wide={cust.length > 1}><MoneyLines rows={cust.map((r) => ({ currency: r.currency, total: r.weOwe }))} /></Tile>,
      show('supDebit') && <Tile key="supDebit" label={L('الموردون — علينا لهم', 'Tedarikçiler — Borcumuz')} href="/suppliers/balances" wide={sup.length > 1}><MoneyLines rows={sup.map((r) => ({ currency: r.currency, total: r.weOwe }))} /></Tile>,
      show('supCredit') && <Tile key="supCredit" label={L('الموردون — لنا عندهم', 'Tedarikçiler — Alacağımız')} href="/suppliers/balances" wide={sup.length > 1}><MoneyLines rows={sup.map((r) => ({ currency: r.currency, total: r.owedToUs }))} /></Tile>,
      show('chequePending') && <Tile key="chequePending" label={L('شيكات العملاء قيد التحصيل', 'Tahsildeki Müşteri Çekleri')} href="/customers/balances" wide={cust.length > 1}><MoneyLines rows={cust.map((r) => ({ currency: r.currency, total: r.pendingCheques }))} /></Tile>,
      show('custExpected') && <Tile key="custExpected" label={L('إجمالي التعرض المالي (الرصيد + شيكات غير محصّلة)', 'Toplam Risk (Bakiye + Tahsil Edilmemiş Çekler)')} href="/customers/balances" wide={cust.length > 1} hint={L('تقدير: لا يعني تحصيلاً مؤكداً', 'Tahmini: kesin tahsilat anlamına gelmez')}><MoneyLines rows={cust.map((r) => ({ currency: r.currency, total: r.exposure }))} /></Tile>,
    ],
    sales: [
      show('openOrders') && <Tile key="openOrders" label={L('طلبيات مفتوحة', 'Açık Siparişler')} href="/orders" value={m.orders.open} hint={m.orders.late ? `${L('متأخرة', 'Gecikmiş')}: ${m.orders.late}` : undefined} tone={m.orders.late ? 'warn' : 'neutral'} />,
      show('prepOrders') && <Tile key="prepOrders" label={L('طلبيات قيد التجهيز', 'Hazırlanan Siparişler')} href="/orders" value={m.orders.inPreparation} />,
      show('inactive') && <Tile key="inactive" label={L(`عملاء غير نشطين (> ${m.inactiveCustomers.thresholdDays} يوماً)`, `Pasif Müşteriler (> ${m.inactiveCustomers.thresholdDays} gün)`)} href="/customers/balances?all=1" value={m.inactiveCustomers.count} hint={L('معلوماتي', 'Bilgi amaçlı')} />,
      show('topCust') && <Tile key="topCust" label={L('أكثر العملاء شراءً', 'En Çok Alan Müşteriler')} wide href="/customers/balances" hint={m.sales.topCustomers.length ? undefined : L('لا مبيعات في الفترة', 'Bu dönemde satış yok')}>{m.sales.topCustomers.slice(0, 3).map((r) => <div key={r.name + r.currency} className="flex justify-between gap-2 text-[.78rem]"><span className="truncate">{r.name}</span><span className="num">{nf(r.total, 2)} {r.currency}</span></div>)}</Tile>,
    ],
    inventory: [
      show('avail') && <Tile key="avail" label={L('المتاح (أتواب · أمتار + كيلو)', 'Mevcut (Top · Metre + kg)')} href="/inventory" tone="neutral"><span className="num">{nf(m.inventory.available.rolls)}</span><span className="u">{L('توب', 'top')}</span> <span className="cx-muted">·</span> <span className="num">{nf(m.inventory.available.meters, 1)}</span><span className="u">{L('م', 'm')}</span>{(m.inventory.available.kg ?? 0) > 0 && <><span className="cx-muted"> + </span><span className="num">{nf(m.inventory.available.kg ?? 0, 1)}</span><span className="u">{L('كغ', 'kg')}</span></>}</Tile>,
      show('availKg') && <Tile key="availKg" label={L('الوزن المتاح', 'Mevcut Ağırlık')} href="/inventory" value={avKg === undefined ? '…' : nf(avKg, 1)} unit={avKg === undefined ? undefined : L('كغ', 'kg')} hint={L('حسب أوزان الأتواب المسجَّلة', 'Kayıtlı top ağırlıklarına göre')} />,
      show('reserved') && <Tile key="reserved" label={L('محجوز (حالة طبيعية)', 'Rezerve (Normal)')} href="/inventory" tone="neutral"><span className="num">{nf(m.inventory.reserved.rolls)}</span><span className="u">{L('توب', 'top')}</span> <span className="cx-muted">·</span> <span className="num">{nf(m.inventory.reserved.meters, 1)}</span><span className="u">{L('م', 'm')}</span></Tile>,
      show('quarantine') && <Tile key="quarantine" label={L('معزول/تالف (حالة تشغيلية)', 'Karantina/Hasarlı')} href="/inventory" tone="neutral"><span className="num">{nf(m.inventory.quarantined.rolls)}</span><span className="u">{L('توب', 'top')}</span> <span className="cx-muted">·</span> <span className="num">{nf(m.inventory.quarantined.meters, 1)}</span><span className="u">{L('م', 'm')}</span></Tile>,
      show('noLoc') && <Tile key="noLoc" label={L('أتواب بلا موقع تخزين', 'Konumsuz Toplar')} href="/inventory/zones" tone="neutral" value={m.inventory.withoutLocation} hint={L('معلوماتي: تحديد المواقع اختياري ولا يمنع البيع أو الحجز أو المناقلة', 'Bilgi: konum atama isteğe bağlıdır, satış/rezervasyon/transferi engellemez')} />,
      show('slow') && <Tile key="slow" label={L(`بضاعة راكدة (> ${m.inventory.slowMoving.thresholdDays} يوماً)`, `Hareketsiz Stok (> ${m.inventory.slowMoving.thresholdDays} gün)`)} href="/inventory" tone="neutral"><span className="num">{nf(m.inventory.slowMoving.rolls)}</span><span className="u">{L('توب', 'top')}</span> <span className="cx-muted">·</span> <span className="num">{nf(m.inventory.slowMoving.meters, 1)}</span><span className="u">{L('م', 'm')}</span></Tile>,
      show('transfers') && <Tile key="transfers" label={L('مناقلات معلّقة', 'Bekleyen Transferler')} href="/inventory/transfers" tone={count(m.inventory.pendingTransfers)} value={m.inventory.pendingTransfers} />,
      show('prep') && <Tile key="prep" label={L('طلبيات قيد التجهيز', 'Hazırlanan Siparişler')} href="/orders" value={m.orders.inPreparation} />,
      show('ready') && <Tile key="ready" label={L('طلبيات بانتظار التسليم', 'Teslim Bekleyen Siparişler')} href="/orders" value={m.orders.awaitingDelivery} hint={L('أذون الخروج كمستند مستقل غير متاحة بالنظام', 'Bağımsız çıkış irsaliyesi sistemde yok')} />,
    ],
    external: [
      show('extOpen') && <Tile key="extOpen" label={L('إرساليات مفتوحة', 'Açık Gönderiler')} href="/purchases/external-jobs" value={m.external.open} hint={m.external.late ? `${L('متأخرة', 'Gecikmiş')}: ${m.external.late}` : undefined} tone={m.external.late ? 'warn' : 'neutral'} />,
      show('extPartial') && <Tile key="extPartial" label={L('مستلمة جزئياً', 'Kısmi Teslim Alınan')} href="/purchases/external-jobs" value={m.external.partiallyReceived} />,
      show('extSent') && <Tile key="extSent" label={L('أمتار مرسلة', 'Gönderilen Metre')} href="/purchases/external-jobs" value={m.external.metersSent} decimals={1} unit={L('م', 'm')} />,
      show('extRecv') && <Tile key="extRecv" label={L('أمتار مستلمة', 'Teslim Alınan Metre')} href="/purchases/external-jobs" value={m.external.metersReceived} decimals={1} unit={L('م', 'm')} />,
      show('extRem') && <Tile key="extRem" label={L('أمتار متبقية', 'Kalan Metre')} href="/purchases/external-jobs" value={m.external.metersRemaining} decimals={1} unit={L('م', 'm')} />,
      show('woOpen') && <Tile key="woOpen" label={L('أوامر إنتاج مفتوحة', 'Açık Üretim Emirleri')} href="/manufacturing" value={m.production.open} hint={m.production.late ? `${L('متأخرة', 'Gecikmiş')}: ${m.production.late}` : undefined} tone={m.production.late ? 'warn' : 'neutral'} />,
    ],
    oversight: [
      show('usersActive') && <Tile key="usersActive" label={L('المستخدمون النشطون', 'Aktif Kullanıcılar')} value={m.users.active} />,
      show('usersOnline') && <Tile key="usersOnline" label={L('المتصلون الآن', 'Şu An Çevrimiçi')} value={m.users.onlineNow} tone="neutral" hint={L('الاتصال وحده ليس مقياس أداء', 'Çevrimiçi olmak tek başına performans ölçütü değildir')} />,
    ],
  };

  return <LinkCtx.Provider value={linked}><div className="space-y-3">
    {sections.map((sec) => {
      const tiles = (body[sec.id] ?? []).filter(Boolean);
      const extra = sec.id === 'summary' ? <SummaryCharts a={analytics} /> : sec.id === 'finance' ? <FinanceCharts a={analytics} liquidity={liquidity} /> : sec.id === 'sales' ? <SalesCharts m={m} /> : sec.id === 'inventory' ? <InventoryCharts a={analytics} /> : sec.id === 'external' ? <ExternalMfgPanel /> : sec.id === 'oversight' ? <button type="button" className="cx-btn cx-noprint mt-2" onClick={() => onTab('users')}>{L('المهام والاستثناءات وسجل الصلاحيات ←', 'Görevler, İstisnalar ve Yetki Günlüğü →')}</button> : null;
      if (!tiles.length && !extra) return null;
      const attentionBad = sec.id === 'attention' && ((attention?.highAlerts ?? 0) > 0 || m.cheques.overdue > 0);
      return <SectionErrorBoundary key={sec.id} title={sec.title}><Section title={sec.title} badge={sec.id === 'attention' ? (attentionBad ? { text: L('يوجد ما يستحق التدخل', 'Müdahale gerektiren kayıt var'), tone: 'bad' } : { text: L('لا مشكلات حرجة', 'Kritik sorun yok'), tone: 'good' }) : undefined} defaultOpen={sec.id !== 'oversight'}>
        {tiles.length > 0 && <div className="cx-grid">{tiles}</div>}
        {extra}
        {sec.id === 'external' && m.external.settlementsInPeriod.length > 0 && <p className="cx-muted mt-2 text-xs">{L('تسويات الفترة', 'Dönem Mutabakatları')}: {m.external.settlementsInPeriod.map((s) => `${s.category} ${nf(s.meters, 1)} ${L('م', 'm')}`).join(' · ')}</p>}
      </Section></SectionErrorBoundary>;
    })}
    {scope === 'branch' && <SectionErrorBoundary title={tx('متابعة الطلبيات والعينات')}><OrderFollowUpSection /></SectionErrorBoundary>}
    <SectionErrorBoundary title={isTr ? '8) Geçmiş ve Yeni Müşteri Ekstreleri' : '8) كشوف العملاء التاريخية والجديدة'}><StatementHistoryPanel scope={scope} branchId={branchId} from={m.period.from} to={m.period.to} /></SectionErrorBoundary>
    {m.unavailable.length > 0 && <details className="cx-card p-3 text-xs"><summary className="cursor-pointer font-bold">{L(`مؤشرات غير متاحة حالياً (${m.unavailable.length}) — السبب والمتطلب الناقص، ولا نعرض أرقاماً بديلة`, `Şu an kullanılamayan göstergeler (${m.unavailable.length}) — neden ve eksik gereksinim; yedek rakam gösterilmez`)}</summary>
      <ul className="mt-2 list-disc space-y-1 pe-5 cx-muted">{m.unavailable.map((u) => <li key={u.key}><b>{u.label}:</b> {u.reason}</li>)}</ul></details>}
    <p className="cx-muted text-[.7rem]">{L('البيانات حتى', 'Veri tarihi:')} {when(new Date().toISOString())} · {L('الأرصدة القائمة بتاريخ اليوم، أما مؤشرات الحركة فخلال الفترة المختارة', 'Mevcut bakiyeler bugüne aittir; hareket göstergeleri seçili dönem içindir')} ({isTr ? (({ 'اليوم': 'Bugün', 'أمس': 'Dün', 'هذا الأسبوع': 'Bu Hafta', 'هذا الشهر': 'Bu Ay', 'هذه السنة': 'Bu Yıl', 'فترة مخصصة': 'Özel Dönem' } as Record<string, string>)[m.period.label] ?? m.period.label) : m.period.label}: {m.period.from} → {m.period.to}).{scope === 'owner' && branchId ? '' : ''}</p>
  </div></LinkCtx.Provider>;
}

class SectionErrorBoundary extends Component<{ title: string; children: ReactNode }, { hasError: boolean; message: string }> {
  state = { hasError: false, message: '' };
  static getDerivedStateFromError(error: Error) { return { hasError: true, message: error?.message || '' }; }
  componentDidCatch(error: Error, info: ErrorInfo) { console.error('[management/section]', this.props.title, error, info.componentStack); }
  render() {
    if (this.state.hasError) {
      const isTr = (i18n?.language || '').startsWith('tr');
      return <div className="cx-card border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"><b>{this.props.title}:</b> {isTr ? `Bu bölüm şu anda görüntülenemiyor (${this.state.message || 'beklenmeyen hata'}).` : `تعذر عرض هذا القسم حالياً (${this.state.message || 'خطأ غير متوقع'}).`}</div>;
    }
    return this.props.children;
  }
}

function SummaryCharts({ a }: { a?: Analytics | null }) {
  const { i18n: reactI18n } = useTranslation();
  const isTr = (reactI18n?.language || i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const ccys = useMemo(() => (a ? [...new Set([...a.sales, ...a.purchases, ...a.receipts, ...a.payments].map((p) => p.currency))].sort() : []), [a]);
  const [ccy, setCcy] = useState('');
  const cur = ccys.includes(ccy) ? ccy : ccys[0] ?? '';
  if (!a) return <p className="cx-muted mt-3 text-xs">{L('جارٍ تحميل الرسوم…', 'Grafikler yükleniyor…')}</p>;
  const pts = (rows: Analytics['sales']) => rows.filter((r) => r.currency === cur).map((r) => ({ x: r.bucket, y: r.total }));
  const flows = ['receipts', 'payments'].map((k) => a[k as 'receipts' | 'payments'].filter((r) => r.currency === cur));
  const buckets = [...new Set(flows.flat().map((r) => r.bucket))].sort();
  return <div className="cx-charts mt-3">
    <ChartCard title={L('المبيعات والمشتريات خلال الفترة', 'Dönem İçi Satış ve Alımlar')} empty={!ccys.length ? L('لا حركة بيع أو شراء مسجَّلة في هذه الفترة.', 'Bu dönemde kayıtlı satış veya alım hareketi yok.') : undefined} right={<CurrencyTabs currencies={ccys} value={cur} onChange={setCcy} />} note={L(`تجميع ${a.bucketUnit === 'day' ? 'يومي' : 'شهري'} — عملة واحدة في كل رسم.`, `${a.bucketUnit === 'day' ? 'Günlük' : 'Aylık'} gruplama — her grafikte tek para birimi.`)}>
      <LineChart unit={cur} series={[{ name: L('مبيعات', 'Satışlar'), color: PALETTE[0], points: pts(a.sales) }, { name: L('مشتريات', 'Alımlar'), color: PALETTE[1], points: pts(a.purchases) }]} />
    </ChartCard>
    <ChartCard title={L('المقبوضات والمدفوعات', 'Tahsilatlar ve Ödemeler')} empty={!buckets.length ? L(`لا سندات قبض أو دفع معتمدة بعملة ${cur || ''} في هذه الفترة.`, `Bu dönemde ${cur || ''} para biriminde onaylı makbuz yok.`) : undefined} right={<CurrencyTabs currencies={ccys} value={cur} onChange={setCcy} />}>
      <HBars legend={[L('مقبوضات', 'Tahsilatlar'), L('مدفوعات', 'Ödemeler')]} unit={cur} items={buckets.slice(-10).map((b) => ({ label: b, values: [flows[0].find((r) => r.bucket === b)?.total ?? 0, flows[1].find((r) => r.bucket === b)?.total ?? 0] }))} />
    </ChartCard>
  </div>;
}

function FinanceCharts({ a, liquidity }: { a?: Analytics | null; liquidity?: LiquidityForecast | null }) {
  const { i18n: reactI18n } = useTranslation();
  const isTr = (reactI18n?.language || i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const [ccy, setCcy] = useState('');
  const liqCcys = [...new Set((liquidity?.horizons ?? []).flatMap((h) => h.byCurrency.map((c) => c.currency)))].sort();
  const cur = liqCcys.includes(ccy) ? ccy : liqCcys[0] ?? '';
  return <div className="cx-charts mt-3">
    <ChartCard title={L('تقادم ديون العملاء', 'Müşteri Borç Yaşlandırması')} note={isTr ? (a?.agingNote ? 'Yaşlandırma, kayıtlı vade tarihi bulunmadığından fatura tarihinden kalan tutara göre hesaplanır; açık faturalarla açıklanamayan bakiye «Dağıtılmamış» altında gösterilir.' : undefined) : a?.agingNote} empty={a && !a.customerAging.length ? L('لا ديون مستحقة على العملاء.', 'Vadesi gelmiş müşteri borcu yok.') : !a ? L('جارٍ التحميل…', 'Yükleniyor…') : undefined}>
      {a && <div className="space-y-3">{a.customerAging.map((g) => <div key={g.currency}><div className="mb-1 text-xs font-bold">{g.currency}</div>
        <HBars stacked legend={['0–30', '31–60', '61–90', '+90', L('غير مخصّص', 'Dağıtılmamış')]} unit={g.currency} items={[{ label: L('الديون حسب العمر (يوم)', 'Yaşa Göre Borçlar (gün)'), values: [g.d0_30, g.d31_60, g.d61_90, g.d90plus, Math.max(0, g.unallocated)] }]} /></div>)}</div>}
    </ChartCard>
    <ChartCard title={L('توقعات السيولة (7/30/60/90 يوماً)', 'Likidite Tahmini (7/30/60/90 gün)')} right={<CurrencyTabs currencies={liqCcys} value={cur} onChange={setCcy} />} empty={liquidity && !liqCcys.length ? L('لا بيانات سيولة لهذا الفرع.', 'Bu şube için likidite verisi yok.') : !liquidity ? L('جارٍ التحميل…', 'Yükleniyor…') : undefined} note={L('المؤكَّد (نقد + شيكات مستحقة) منفصل عن المتوقَّع (تحصيل/دفع) — لا جمع بينهما ولا بين العملات.', 'Kesin (nakit + vadeli çek) tahminiden (tahsilat/ödeme) ayrıdır — toplanmaz ve çevrilmez.')}>
      {liquidity && <HBars legend={[L('مؤكَّد', 'Kesin'), L('متوقَّع', 'Tahmini')]} unit={cur} items={liquidity.horizons.map((h) => { const r = h.byCurrency.find((c) => c.currency === cur); return { label: `${h.days} ${L('يوماً', 'gün')}`, values: [r?.confirmedTotal ?? 0, r?.forecastTotal ?? 0] }; })} />}
    </ChartCard>
  </div>;
}

function SalesCharts({ m }: { m: BranchMetrics }) {
  const { i18n: reactI18n } = useTranslation();
  const isTr = (reactI18n?.language || i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const ccys = [...new Set([...m.sales.byItem, ...m.sales.byColor, ...m.sales.byCreator].map((r) => r.currency))].sort();
  const [ccy, setCcy] = useState('');
  const cur = ccys.includes(ccy) ? ccy : ccys[0] ?? '';
  const top = <T extends { currency: string; total: number }>(rows: T[]) => rows.filter((r) => r.currency === cur).slice(0, 8);
  const empty = !ccys.length ? L('لا مبيعات معتمدة في الفترة.', 'Bu dönemde onaylı satış yok.') : undefined;
  return <div className="cx-charts mt-3">
    <ChartCard title={L('أكثر الخامات مبيعاً', 'En Çok Satan Kumaşlar')} empty={empty} right={<CurrencyTabs currencies={ccys} value={cur} onChange={setCcy} />}><HBars unit={cur} legend={[L('المبيعات', 'Satışlar')]} items={top(m.sales.byItem).map((r) => ({ label: `${r.name}${r.meters > 0 ? ` · ${nf(r.meters, 0)} ${L('م', 'm')}` : ''}`, values: [r.total] }))} /></ChartCard>
    <ChartCard title={L('أكثر الألوان مبيعاً', 'En Çok Satan Renkler')} empty={empty} right={<CurrencyTabs currencies={ccys} value={cur} onChange={setCcy} />}><HBars unit={cur} legend={[L('المبيعات', 'Satışlar')]} items={top(m.sales.byColor).map((r) => ({ label: r.name, values: [r.total] }))} /></ChartCard>
    <ChartCard title={L('أداء المندوبين (حسب منشئ الفاتورة)', 'Temsilci Performansı (Fatura Oluşturana Göre)')} empty={empty} note={L('لا حقل «مندوب» في الفاتورة؛ يُعرض منشئها.', 'Faturada temsilci alanı yok; oluşturan gösterilir.')} right={<CurrencyTabs currencies={ccys} value={cur} onChange={setCcy} />}><HBars unit={cur} legend={[L('المبيعات', 'Satışlar')]} items={top(m.sales.byCreator).map((r) => ({ label: `${r.name} (${r.count})`, values: [r.total] }))} /></ChartCard>
  </div>;
}

function InventoryCharts({ a }: { a?: Analytics | null }) {
  const { i18n: reactI18n } = useTranslation();
  const isTr = (reactI18n?.language || i18n?.language || '').startsWith('tr');
  const L = (ar: string, tr: string) => (isTr ? tr : ar);
  const label: Record<string, string> = { AVAILABLE: L('متاح', 'Mevcut'), RESERVED: L('محجوز', 'Rezerve'), DAMAGED: L('معزول/تالف', 'Karantina/Hasarlı') };
  return <div className="cx-charts mt-3">
    <ChartCard title={L('المخزون حسب الحالة (أمتار)', 'Duruma Göre Stok (Metre)')} empty={a && !a.inventoryByStatus.length ? L('لا أتواب.', 'Top yok.') : !a ? L('جارٍ التحميل…', 'Yükleniyor…') : undefined}>
      {a && <HBars unit={L('م', 'm')} legend={[L('أمتار', 'Metre')]} items={a.inventoryByStatus.map((s) => ({ label: `${label[s.status] ?? s.status} (${s.rolls} ${L('توب', 'top')})`, values: [s.meters] }))} />}
    </ChartCard>
    <ChartCard title={L('توزيع المخزون على المستودعات (أمتار)', 'Depolara Göre Stok Dağılımı (Metre)')} empty={a && !a.inventoryByWarehouse.length ? L('لا مخزون متاح.', 'Mevcut stok yok.') : !a ? L('جارٍ التحميل…', 'Yükleniyor…') : undefined}>
      {a && <HBars unit={L('م', 'm')} legend={[L('أمتار', 'Metre')]} items={a.inventoryByWarehouse.map((w) => ({ label: `${w.warehouse} (${w.rolls})`, values: [w.meters] }))} />}
    </ChartCard>
  </div>;
}

/** تحميل مشترك للتحليلات والسيولة والتخصيص بعد البيانات الأساسية (لا يؤخر ظهور المؤشرات). */
export function useDashExtras(scope: api.Scope, period: api.PeriodQuery, branchId: string | undefined, enabled: boolean) {
  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [liquidity, setLiquidity] = useState<LiquidityForecast | null>(null);
  const [attention, setAttention] = useState<AttentionCounts | null>(null);
  const key = JSON.stringify([scope, period, branchId]);
  useEffect(() => {
    if (!enabled || (scope === 'owner' && !branchId)) return;
    let live = true;
    setAnalytics(null);
    api.fetchAnalytics(scope, period, branchId).then((r) => { if (live) setAnalytics(r); }).catch(() => { if (live) setAnalytics(null); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
  useEffect(() => {
    if (!enabled || (scope === 'owner' && !branchId)) return;
    let live = true;
    const done = (alerts: Array<{ severity: string }>, decisions: number, liq: LiquidityForecast) => { if (!live) return; setAttention({ highAlerts: alerts.filter((a) => a.severity === 'HIGH').length, activeAlerts: alerts.length, decisions }); setLiquidity(liq); };
    if (scope === 'branch') void Promise.all([api.fetchAlerts('ACTIVE'), api.fetchDecisions(), api.fetchLiquidity()]).then(([al, de, li]) => done(al.alerts, de.length, li)).catch(() => undefined);
    else void api.fetchOwnerAlerts().then((all) => { const b = all.find((x) => x.branchId === branchId); if (b) done(b.alerts, b.decisions.length, b.liquidity); }).catch(() => undefined);
    return () => { live = false; };
  }, [scope, branchId, enabled]);
  return { analytics, liquidity, attention };
}

/** مؤشرات متابعة الطلبيات والمرش والعينات — تُخفى إن لم تتوفر صلاحية العملاء. */
function OrderFollowUpSection() {
  const [rep, setRep] = useState<OrderReportSummary | null>(null);
  const [awaiting, setAwaiting] = useState(0);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    let live = true;
    void Promise.all([fetchOrderReport(), fetchMurashOrders('AWAITING_REVIEW')])
      .then(([r, m]) => { if (live) { setRep(r); setAwaiting(m.length); } })
      .catch(() => { if (live) setHidden(true); });
    return () => { live = false; };
  }, []);
  if (hidden) return null;
  const c = rep?.counts;
  const pendingSamples = rep ? Object.entries(rep.samples?.byStatus ?? {}).filter(([k]) => !['APPROVED', 'REJECTED', 'CONVERTED', 'NO_RESPONSE', 'ARCHIVED'].includes(k)).reduce((a, [, n]) => a + n, 0) : 0;
  return <Section title={tx('متابعة الطلبيات والعينات')} badge={c && (c.overdue > 0 || awaiting > 0) ? { text: tx('يوجد ما يحتاج متابعة'), tone: 'bad' } : undefined}>
    {!rep || !c ? <p className="cx-muted text-xs">{tx('جارٍ التحميل…')}</p> : <div className="cx-grid">
      <Tile label={tx('بنود متأخرة')} href="/orders" value={c.overdue} tone={c.overdue ? 'bad' : 'neutral'} />
      <Tile label={tx('قد تتأخر')} href="/orders" value={c.atRisk} tone={c.atRisk ? 'warn' : 'neutral'} />
      <Tile label={tx('تحتاج تصنيعاً')} href="/orders" value={c.needsManufacture} />
      <Tile label={tx('جاهزة جزئياً')} href="/orders" value={c.partlyReady} />
      <Tile label={tx('خارج السماحية')} href="/orders" value={c.outOfTolerance} tone={c.outOfTolerance ? 'warn' : 'neutral'} />
      <Tile label={tx('طلبيات بانتظار مراجعة المرش')} href="/orders" value={awaiting} tone={awaiting ? 'warn' : 'neutral'} />
      <Tile label={tx('بانتظار اعتماد عينة')} href="/samples" value={c.awaitingSample} />
      <Tile label={tx('عينات قيد العمل')} href="/samples" value={pendingSamples} />
    </div>}
  </Section>;
}
