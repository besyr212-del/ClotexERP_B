import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { listReservationNotices, markNoticeSeen, type ReservationNotice } from '../../lib/api/stockReservationsApi';

/** إشعارات الحجوزات (المخزن ↔ المحاسبة): طلب بانتظار التسعير، إعادة للمخزن، اعتماد الفاتورة. */
export function ReservationNoticeInbox() {
  const [items, setItems] = useState<ReservationNotice[]>([]);
  const [unread, setUnread] = useState(0);
  const load = async () => { try { const r = await listReservationNotices(); setItems(r.items); setUnread(r.unread); } catch { setItems([]); setUnread(0); } };
  useEffect(() => { void load(); const t = window.setInterval(() => void load(), 60000); return () => window.clearInterval(t); }, []);
  if (!items.length) return null;
  return (
    <section className="border-b p-3 text-right" dir="rtl">
      <div className="flex justify-between gap-2"><strong className="text-sm">إشعارات الحجوزات {unread > 0 ? `(${unread})` : ''}</strong><button className="text-xs text-indigo-700" onClick={() => void load()}>تحديث</button></div>
      <div className="max-h-56 overflow-auto">
        {items.slice(0, 15).map((n) => (
          <article key={n.id} className={`border-b py-2 text-xs ${n.read ? 'text-slate-500' : 'font-bold text-slate-900'}`}>
            <Link to={n.audience === 'ACCOUNTING' && n.invoiceId ? `/invoices/sales?invoice=${n.invoiceId}` : `/inventory/reservations?open=${n.reservationId}`} onClick={() => void markNoticeSeen(n.id).then(load)}>{n.title}</Link>
            {n.detail && <div className="font-normal text-slate-500">{n.detail}</div>}
          </article>))}
      </div>
    </section>
  );
}
