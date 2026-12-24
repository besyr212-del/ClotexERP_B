import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api/client';
import { getCartelaLabel, type CartelaLabelDto } from '../../lib/api/cartelaApi';

export const states = { active: 'فعالة', paused: 'موقوفة', cancelled: 'ملغاة', replaced: 'مستبدلة' };
const labels = {
  correct: 'تصحيح ارتباط التصنيف',
  pause: 'إيقاف',
  cancel: 'إلغاء الكارتيلة',
  restore: 'استعادة',
  substitute: 'استبدال',
  history: 'السجل الرقابي',
  create: 'إنشاء',
  edit: 'تعديل',
  print: 'طباعة',
};
type Action = keyof typeof labels;
type Item = { id: string; name: string; code: string; fabric_stage: string };
type Event = {
  action: Action;
  created_at: string;
  username: string;
  user_id: string;
  details: { reason: string };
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
    if (a === 'history')
      try {
        setEvents((await apiFetch<{ data: Event[] }>(base + a)).data);
      } catch (e) {
        fail(e);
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
            <div className="max-h-64 overflow-auto">
              {events.map((x, i) => (
                <details key={i} className="py-2 border-b">
                  <summary>
                    {labels[x.action] || x.action} · {x.username || x.user_id} ·{' '}
                    {new Date(x.created_at).toLocaleString('ar')} · {x.details.reason}
                  </summary>
                  <pre dir="ltr" className="whitespace-pre-wrap break-all text-xs">
                    {JSON.stringify(x.details, null, 2)}
                  </pre>
                </details>
              ))}
            </div>
          ) : (
            <form onSubmit={save} className="mt-3 grid gap-2">
              {action === 'correct' && (
                <>
                  <p>تُطابق الألوان بالاسم والكود دون تعديل الشجرة أو المخزون. يبقى السيريال والباركود ثابتين.</p>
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
