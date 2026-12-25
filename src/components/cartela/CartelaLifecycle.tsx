import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api/client';
import { getCartelaLabel, type CartelaLabelDto } from '../../lib/api/cartelaApi';

export const states = { active: 'فعالة', paused: 'موقوفة', cancelled: 'ملغاة', replaced: 'مستبدلة' };
const labels: Record<string, string> = {
  correct: 'تصحيح ارتباط التصنيف',
  pause: 'إيقاف',
  cancel: 'إلغاء الكارتيلة',
  restore: 'استعادة',
  substitute: 'استبدال',
  history: 'السجل الرقابي',
  create: 'إنشاء',
  edit: 'تعديل',
  print: 'طباعة',
  recover_reserve: 'حجز هوية مستردة',
  recover_approve: 'اعتماد ربط هوية مستردة',
  CARTELA_CONVERTED_TO_TREE: 'تحويل إلى مرتبطة بالشجرة',
  CARTELA_STOCK_RECONCILED: 'مطابقة مخزون الكارتيلة',
  CARTELA_COLORS_SYNCED: 'مزامنة ألوان الكارتيلة',
  CARTELA_COLOR_ADDED: 'إضافة لون',
  CARTELA_COLOR_UPDATED: 'تعديل لون',
  CARTELA_COLOR_ARCHIVED: 'أرشفة لون',
};
const fieldLabels: Record<string, string> = {
  serial_no: 'الرقم التسلسلي',
  barcode_code: 'الباركود',
  title: 'العنوان',
  art_code: 'اسم الخامة',
  design_no: 'رقم الدسان',
  colour: 'اللون الرئيسي',
  lifecycle: 'الحالة',
  lifecycle_reason: 'سبب الحالة',
  external_kind: 'نوع الارتباط',
  width_value: 'العرض',
  width_unit: 'وحدة العرض',
  weight_value: 'الوزن',
  weight_unit: 'وحدة الوزن',
  composition: 'التركيب',
  show_logo: 'إظهار الشعار',
  color_code: 'كود اللون',
  color_no: 'رقم اللون',
  name_ar: 'اسم اللون (عربي)',
  name_tr: 'اسم اللون (تركي)',
  notes: 'ملاحظات',
  original: 'الرقم التاريخي',
  token: 'المفتاح الموحّد',
  evidence: 'مرجع الدليل',
  reason: 'السبب',
  targetSerial: 'الكارتيلة المعتمدة',
};
const valueLabels: Record<string, string> = {
  active: 'فعالة',
  paused: 'موقوفة',
  cancelled: 'ملغاة',
  replaced: 'مستبدلة',
  TREE: 'مرتبطة بالتصنيف',
  STANDALONE: 'خارجية مستقلة',
  RAW: 'خام',
  FINISHED: 'جاهز',
};
const fmtAuditVal = (key: string, v: unknown): string => {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'نعم' : 'لا';
  if (typeof v === 'string' && valueLabels[v]) return valueLabels[v];
  if (key === 'colors' && Array.isArray(v)) return `${v.length} لون`;
  if (Array.isArray(v)) return `${v.length} عنصر`;
  if (typeof v === 'object') return 'بيانات تفصيلية';
  return String(v);
};
const SKIP_AUDIT_KEYS = new Set([
  'id', 'company_id', 'cartela_label_id', 'fabric_item_id', 'fabric_variant_id', 'fabric_color_id',
  'replacement_id', 'replacement_color_id', 'created_by_user_id', 'updated_by_user_id',
  'recovered_by', 'approved_by', 'created_at', 'updated_at', 'recovered_at', 'approved_at',
  'colors', 'composition_lines', 'care_symbols', 'image_url', 'font_size_pt', 'sort_order',
  'width_tolerance_enabled', 'width_tolerance_percent', 'weight_tolerance_enabled', 'weight_tolerance_percent',
  'target_id', 'color_id', 'previousLink', 'newLink', 'archivedColors', 'addedColors',
]);
type AuditColorItem = { color_code?: string; name_ar?: string; barcode_code?: string };
type AuditLinkInfo = { art_code?: string | null; design_no?: string | null; external_kind?: string | null };
const fmtColorList = (list: AuditColorItem[]) =>
  list.map((c) => `${c.color_code || '—'} ${c.name_ar || ''} (${c.barcode_code || '—'})`.trim()).join('، ');
function renderArabicAuditDetails(details: Event['details']) {
  const before = (details?.before && typeof details.before === 'object' ? details.before : null) as Record<string, unknown> | null;
  const after = (details?.after && typeof details.after === 'object' ? details.after : null) as Record<string, unknown> | null;
  const rows: Array<{ key: string; label: string; before: string; after: string }> = [];
  if (before && after) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => !SKIP_AUDIT_KEYS.has(k));
    for (const k of keys) {
      const bv = fmtAuditVal(k, before[k]);
      const av = fmtAuditVal(k, after[k]);
      if (bv !== av) rows.push({ key: k, label: fieldLabels[k] || k, before: bv, after: av });
    }
  }
  const summaryPairs: Array<{ label: string; value: string }> = [];
  if (details?.reason) summaryPairs.push({ label: 'السبب', value: String(details.reason) });
  if (details?.targetSerial) summaryPairs.push({ label: 'الكارتيلة المعتمدة', value: String(details.targetSerial) });
  if (!before && after) {
    for (const k of Object.keys(after)) {
      if (SKIP_AUDIT_KEYS.has(k) || !fieldLabels[k]) continue;
      const val = fmtAuditVal(k, after[k]);
      if (val !== '—') summaryPairs.push({ label: fieldLabels[k], value: val });
    }
  }
  const linkedChanged = Boolean(before && after && before.fabric_item_id !== after.fabric_item_id);
  const replChanged = Boolean(before && after && before.replacement_id !== after.replacement_id);
  const colorCountBefore = Array.isArray(before?.colors) ? before.colors.length : null;
  const colorCountAfter = Array.isArray(after?.colors) ? after.colors.length : null;
  const archivedColors = Array.isArray(details?.archivedColors) ? details.archivedColors : [];
  const addedColors = Array.isArray(details?.addedColors) ? details.addedColors : [];
  return (
    <div className="mt-2 space-y-2 rounded-lg bg-white p-2.5 text-xs">
      {summaryPairs.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {summaryPairs.map((p, idx) => (
            <span key={idx}><b className="text-slate-600">{p.label}:</b> {p.value}</span>
          ))}
        </div>
      )}
      {linkedChanged && <p className="text-indigo-800 font-semibold">تم تحديث ارتباط الخامة بالمخزون.</p>}
      {replChanged && <p className="text-amber-800 font-semibold">تم ربط الكارتيلة بكارتيلة بديلة معتمدة.</p>}
      {colorCountBefore !== null && colorCountAfter !== null && colorCountBefore !== colorCountAfter && (
        <p className="text-slate-700">عدد الألوان: {colorCountBefore} ← {colorCountAfter}</p>
      )}
      {archivedColors.length > 0 && (
        <p className="text-rose-800">
          <b>الألوان المفصولة والمؤرشفة ({archivedColors.length}):</b> {fmtColorList(archivedColors)}
        </p>
      )}
      {addedColors.length > 0 && (
        <p className="text-emerald-800">
          <b>الألوان المجلوبة من التصنيف الجديد ({addedColors.length}):</b> {fmtColorList(addedColors)}
        </p>
      )}
      {rows.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-right">
            <thead>
              <tr className="border-b bg-slate-50 text-slate-600">
                <th className="p-1.5 font-bold">الحقل</th>
                <th className="p-1.5 font-bold">قبل</th>
                <th className="p-1.5 font-bold">بعد</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-b last:border-b-0">
                  <td className="p-1.5 font-bold text-slate-700">{r.label}</td>
                  <td className="p-1.5 text-slate-500">{r.before}</td>
                  <td className="p-1.5 text-emerald-800 font-semibold">{r.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        summaryPairs.length === 0 && archivedColors.length === 0 && addedColors.length === 0 && (
          <p className="text-slate-500">لا توجد فروقات حقول إضافية مسجلة لهذه الحركة.</p>
        )
      )}
    </div>
  );
}
type Action = keyof typeof labels;
type Item = { id: string; name: string; code: string; fabric_stage: string };
type Event = {
  action: string;
  created_at: string;
  username: string;
  user_id: string;
  details: {
    reason?: string;
    targetSerial?: string;
    previousLink?: AuditLinkInfo;
    newLink?: AuditLinkInfo;
    archivedColors?: AuditColorItem[];
    addedColors?: AuditColorItem[];
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  };
};
const field = 'rounded-lg border border-slate-300 bg-white p-2 text-sm max-w-full';
export function CartelaLifecycle({
  id,
  open,
  refresh,
}: {
  id: string;
  open: (id: string) => void;
  refresh: () => void;
}) {
  const [row, setRow] = useState<CartelaLabelDto>();
  const [allowed, setAllowed] = useState<string[]>([]);
  const [action, setAction] = useState<Action>();
  const [reason, setReason] = useState('');
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState<Item[]>([]);
  const [item, setItem] = useState('');
  const [events, setEvents] = useState<Event[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const base = '/api/cartela/' + id + '/lifecycle/';
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : 'تعذرت العملية');
  useEffect(() => {
    getCartelaLabel(id).then(setRow).catch(fail);
    apiFetch<{ actions: string[] }>('/api/cartela/lifecycle')
      .then((r) => setAllowed(r.actions))
      .catch(fail);
  }, [id]);
  useEffect(() => {
    if (action !== 'correct') return;
    let live = true;
    const timer = setTimeout(() => {
      apiFetch<{ data: Item[] }>('/api/cartela/lifecycle/items?q=' + encodeURIComponent(query))
        .then((r) => {
          if (live) setOptions(r.data);
        })
        .catch(fail);
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, action]);
  async function choose(a: Action) {
    setAction(a);
    setReason('');
    setQuery('');
    setItem('');
    setError('');
    if (a === 'history') {
      setHistoryLoading(true);
      try {
        setEvents((await apiFetch<{ data: Event[] }>(base + a)).data);
      } catch (e) {
        fail(e);
      } finally {
        setHistoryLoading(false);
      }
    }
  }
  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const data = Object.fromEntries(new FormData(e.currentTarget));
      await apiFetch(base + action, {
        method: 'POST',
        body: JSON.stringify({ ...data, reason, item: item && item !== 'external' ? item : undefined }),
      });
      setRow(await getCartelaLabel(id));
      setAction(undefined);
      refresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }
  const choices: Action[] =
    row?.lifecycle === 'active'
      ? ['correct', 'pause', 'cancel', 'substitute']
      : row?.lifecycle === 'replaced'
        ? []
        : ['restore'];
  return (
    <section className="rounded-xl border border-indigo-100 bg-indigo-50/60 p-3 space-y-2 text-sm" dir="rtl">
      {row && (
        <div className="flex flex-wrap items-center gap-2">
          <strong>
            الكارتيلة <bdi>{row.serial_no}</bdi> · {states[row.lifecycle]}
          </strong>
          {row.lifecycle_reason && <span className="break-all">{row.lifecycle_reason}</span>}
          {row.replacement_id && (
            <button type="button" className={field} onClick={() => open(row.replacement_id!)}>
              فتح الكارتيلة المعتمدة
            </button>
          )}
          {choices
            .concat('history')
            .filter((a) => allowed.includes(a))
            .map((a) => (
              <button
                key={a}
                type="button"
                className={
                  field + ' hover:border-indigo-500 ' + (a === 'cancel' ? 'text-rose-700' : 'text-indigo-800')
                }
                onClick={() => void choose(a)}
              >
                {labels[a]}
              </button>
            ))}
        </div>
      )}
      {action && (
        <div className="border-t border-indigo-100 pt-2">
          <button type="button" className="float-left px-2" onClick={() => setAction(undefined)}>
            إغلاق
          </button>
          <strong>{labels[action]}</strong>
          {action === 'history' ? (
            <div className="max-h-72 overflow-auto mt-2">
              {historyLoading ? (
                <p className="py-3 text-center text-slate-500">جاري تحميل السجل الرقابي...</p>
              ) : events.length === 0 ? (
                <p className="py-3 text-center text-slate-500" data-testid="cartela-history-empty">
                  لا توجد سجلات رقابية مسجلة لهذه الكارتيلة حتى الآن.
                </p>
              ) : (
                events.map((x, i) => (
                  <details key={i} open={i === 0} className="py-2 border-b last:border-b-0">
                    <summary className="cursor-pointer font-medium text-slate-800">
                      {labels[x.action] || x.action} · {x.username || 'مستخدم النظام'} ·{' '}
                      {new Date(x.created_at).toLocaleString('ar')}
                      {x.details?.reason ? ` · ${x.details.reason}` : ''}
                      <span className="mr-2 text-[11px] font-normal text-indigo-600">(عرض التفاصيل)</span>
                    </summary>
                    {renderArabicAuditDetails(x.details)}
                  </details>
                ))
              )}
            </div>
          ) : (
            <form onSubmit={save} className="mt-3 grid gap-2">
              {action === 'correct' && (
                <>
                  <p>عند تغيير ربط الخامة أو الدسان تُفصل الألوان القديمة وتُؤرشف باركوداتها نهائياً، وتُجلب الألوان الفعالة من التصنيف الجديد تلقائياً بباركودات جديدة مع ثبات سيريال الكارتيلة.</p>
                  <input
                    className={field}
                    placeholder="بحث بالخامة أو الكود التجاري"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setItem('');
                    }}
                  />
                  <select required className={field} value={item} onChange={(e) => setItem(e.target.value)}>
                    <option value="">اختر ارتباط الخامة والدسان</option>
                    {!row?.fabric_item_id && row?.external_kind !== 'TREE' && (
                      <option value="external">خارجية مستقلة</option>
                    )}
                    {options.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name} · {o.code} · {o.fabric_stage}
                      </option>
                    ))}
                  </select>
                  {item === 'external' && (
                    <>
                      <input
                        required
                        className={field}
                        name="material"
                        placeholder="الخامة"
                        defaultValue={row?.art_code}
                      />
                      <input
                        required
                        className={field}
                        name="design"
                        placeholder="الدسان / الكود التجاري"
                        defaultValue={row?.design_no}
                      />
                    </>
                  )}
                </>
              )}
              {action === 'substitute' && (
                <>
                  <p>سيظل الرقم القديم مرجعاً دائماً بعد مطابقة جميع ألوانه. لا يمكن عكس الاستبدال.</p>
                  <input className={field} required name="serial" placeholder="سيريال الكارتيلة المعتمدة" />
                </>
              )}
              <input
                required
                maxLength={500}
                className={field}
                placeholder="سبب الإجراء"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <button
                disabled={busy || !reason.trim()}
                className="rounded-lg bg-indigo-700 p-2 font-bold text-white disabled:opacity-50"
              >
                تأكيد {labels[action]}
              </button>
            </form>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-rose-700">
          {error}
        </p>
      )}
    </section>
  );
}
