-- الإلغاء يلغي أثر المستند لا تاريخه: أتواب الحجز الملغى تبقى ظاهرة بوسم منفصل عن «أُزيل يدوياً»،
-- مع حفظ تاريخ الإلغاء وفاعله ورقم مسودة الفاتورة (التي تُحذف مع الحجز).
ALTER TABLE stock_reservation_rolls ADD COLUMN IF NOT EXISTS cancelled_with_doc boolean NOT NULL DEFAULT false;
ALTER TABLE stock_reservations
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by_user_id uuid REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS invoice_no_snapshot text;

-- استعادة الحجوزات الملغاة سابقاً من سجل الأحداث (إزالة الأتواب عند الإلغاء تقع قبل تسجيل الحدث بأجزاء من الثانية).
UPDATE stock_reservations sr
   SET cancelled_at = e.created_at,
       cancelled_by_user_id = e.user_id,
       invoice_no_snapshot = COALESCE(sr.invoice_no_snapshot, NULLIF(e.details->>'cancelledDraftInvoice', ''))
  FROM (SELECT DISTINCT ON (reservation_id) reservation_id, created_at, user_id, details
          FROM stock_reservation_events WHERE event_type IN ('CANCELLED','DRAFT_DELETED')
         ORDER BY reservation_id, created_at DESC) e
 WHERE sr.id = e.reservation_id AND sr.status = 'CANCELLED' AND sr.cancelled_at IS NULL;

UPDATE stock_reservation_rolls rr
   SET cancelled_with_doc = true
  FROM stock_reservations sr
 WHERE rr.reservation_id = sr.id AND sr.status = 'CANCELLED' AND sr.cancelled_at IS NOT NULL
   AND rr.removed_at IS NOT NULL AND rr.sold_at IS NULL
   AND rr.removed_at BETWEEN sr.cancelled_at - interval '30 seconds' AND sr.cancelled_at + interval '1 second';
