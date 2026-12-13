import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';

// كل الكميات بوحدة قانونية واحدة للسطر: متر (الياردة تُحوَّل ×0.9144) أو كيلو. لا جمع بين وحدتين.
const EPS = 0.0005;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const STAGES = ['NONE', 'AWAIT_WEAVING', 'WEAVING', 'AWAIT_FINISHING', 'FINISHING', 'INSPECTION', 'READY_IN_STOCK'] as const;
export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type TrackingStage = (typeof STAGES)[number];

export interface TrackingFilters {
  q?: string; customerId?: string; stage?: string; priority?: string; followUpUserId?: string;
  overdue?: boolean; needsManufacture?: boolean; awaitingReservation?: boolean; partlyReady?: boolean;
  orderId?: string; includeClosed?: boolean; dueFrom?: string; dueTo?: string; limit?: number; offset?: number;
}

const ORDERED_SQL = `(CASE WHEN l.unit_type='yard' THEN l.length*0.9144 ELSE l.length END)`;

/** جدول متابعة المرش: صف لكل بند (خامة+لون). الأسعار لا تُرسل إلا لمن يملك صلاحية التسعير. */
export async function listOrderLineTracking(db: PoolClient, user: JwtPayload, f: TrackingFilters) {
  const canPrice = user.role === 'admin' || user.permissions.includes('orders.price');
  const p: unknown[] = [user.companyId];
  const where: string[] = ['o.company_id=$1'];
  const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replaceAll('?', `$${p.length}`)); };
  if (!f.includeClosed) where.push(`o.status NOT IN ('draft','completed','cancelled')`);
  if (f.customerId) add('o.customer_id=?', f.customerId);
  if (f.orderId) add('o.id=?', f.orderId);
  if (f.stage) add(`COALESCE(t.stage,'NONE')=?`, f.stage);
  if (f.priority) add(`COALESCE(t.priority,'NORMAL')=?`, f.priority);
  if (f.followUpUserId) add('t.follow_up_user_id=?', f.followUpUserId);
  if (f.dueFrom) add(`COALESCE(t.agreed_delivery_date,o.expected_date)>=?::date`, f.dueFrom);
  if (f.dueTo) add(`COALESCE(t.agreed_delivery_date,o.expected_date)<=?::date`, f.dueTo);
  if (f.q?.trim()) {
    p.push(`%${f.q.trim()}%`);
    const n = `$${p.length}`;
    where.push(`(o.order_no ILIKE ${n} OR c.name ILIKE ${n} OR l.material_name ILIKE ${n} OR l.dsam_number ILIKE ${n} OR l.roll_no ILIKE ${n} OR l.color_name ILIKE ${n} OR l.color_code ILIKE ${n} OR l.reference_barcode ILIKE ${n})`);
  }
  const limit = Math.min(Math.max(f.limit ?? 200, 1), 1000), offset = Math.max(f.offset ?? 0, 0);
  const rows = (await db.query(
    `WITH base AS (
      SELECT o.id AS order_id, o.order_no, o.order_date::text, o.status AS order_status, o.currency_code,
             c.id AS customer_id, c.name AS customer_name,
             COALESCE(o.taken_by_employee_name, tu.full_name, tu.username) AS sales_name,
             l.id AS line_id, l.line_no, l.material_name, l.dsam_number, l.roll_no, l.color_code, l.color_name, l.unit_type,
             l.reference_barcode, l.price,
             CASE WHEN l.unit_type='kg' THEN 'kg' ELSE 'meter' END AS unit,
             ${ORDERED_SQL}::float AS ordered,
             COALESCE(t.stock_qty,0)::float AS stock_qty, COALESCE(t.manufacture_qty,0)::float AS manufacture_qty,
             COALESCE(t.cancelled_qty,0)::float AS cancelled_qty,
             COALESCE(t.tolerance_pct,o.tolerance_pct,c.order_tolerance_pct,0)::float AS tolerance_pct, t.tolerance_pct IS NOT NULL AS tolerance_own,
             t.closed_remainder_reason,
             COALESCE(t.stage,'NONE') AS stage, COALESCE(t.stage_confirmed,false) AS stage_confirmed,
             COALESCE(t.priority,'NORMAL') AS priority,
             COALESCE(t.agreed_delivery_date,o.expected_date)::text AS agreed_delivery_date,
             t.expected_ready_date::text, t.actual_ready_date::text, t.note,
             t.follow_up_user_id, COALESCE(fu.full_name, fu.username, o.follow_up_user_name, o.follow_up_employee_name) AS follow_up_name,
             t.updated_at, COALESCE(uu.full_name, uu.username) AS updated_by,
             sm.sample_no, t.sample_version_no, aw.sample_no AS awaiting_sample_no, aw.status AS awaiting_sample_status,
             rawl.q AS raw_linked,
             res.q AS reserved,
             del.q AS delivered,
             dc.q AS delivered_confirmed,
             (SELECT array_agg(s.method ORDER BY s.method) FROM customer_order_line_sources s WHERE s.line_id=l.id AND s.planned_qty>0) AS src_methods
        FROM customer_order_lines l
        JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id
        JOIN customers c ON c.id=o.customer_id
        LEFT JOIN users tu ON tu.id=o.created_by_user_id
        LEFT JOIN customer_order_line_tracking t ON t.line_id=l.id
        LEFT JOIN users fu ON fu.id=COALESCE(t.follow_up_user_id,o.follow_up_user_id)
        LEFT JOIN users uu ON uu.id=t.updated_by_user_id
        LEFT JOIN sample_requests sm ON sm.id=t.sample_id
        LEFT JOIN sample_requests aw ON aw.id=t.awaiting_sample_id
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(CASE WHEN l.unit_type='kg' THEN (CASE WHEN fr.entry_basis='WEIGHT' THEN COALESCE(fr.actual_weight_kg,fr.calculated_weight_kg,fr.length_m) ELSE 0 END)
                                   ELSE (CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END) END),0)::float AS q
            FROM order_line_raw_links k JOIN fabric_rolls fr ON fr.id=k.roll_id WHERE k.line_id=l.id AND k.unlinked_at IS NULL AND fr.status='AVAILABLE'
        ) rawl ON true
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(q),0)::float AS q FROM (
            SELECT CASE WHEN l.unit_type='kg' THEN (CASE WHEN fr.entry_basis='WEIGHT' THEN COALESCE(fr.actual_weight_kg,fr.calculated_weight_kg,fr.length_m) ELSE 0 END)
                        ELSE (CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END) END AS q
              FROM stock_reservation_rolls rr JOIN stock_reservations sr ON sr.id=rr.reservation_id JOIN fabric_rolls fr ON fr.id=rr.roll_id
             WHERE rr.order_line_id=l.id AND rr.removed_at IS NULL AND rr.sold_at IS NULL AND sr.status<>'CANCELLED'
            UNION ALL
            SELECT CASE WHEN l.unit_type='kg' THEN (CASE WHEN fr.entry_basis='WEIGHT' THEN COALESCE(fr.actual_weight_kg,fr.calculated_weight_kg,fr.length_m) ELSE 0 END)
                        ELSE (CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END) END
              FROM inventory_roll_reservations ir JOIN fabric_rolls fr ON fr.id=ir.roll_id
             WHERE ir.company_id=l.company_id AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.reference_id=l.id AND ir.released_at IS NULL
          ) x
        ) res ON true
        LEFT JOIN LATERAL (
          SELECT COALESCE(SUM(CASE WHEN l.unit_type='kg' THEN CASE WHEN sil.unit='kg' THEN sil.quantity ELSE 0 END
                                   WHEN sil.unit='yard' THEN sil.quantity*0.9144 WHEN sil.unit='kg' THEN 0 ELSE sil.quantity END),0)::float AS q
            FROM sales_invoice_lines sil JOIN sales_invoices si ON si.id=sil.invoice_id AND si.company_id=sil.company_id
           WHERE sil.company_id=l.company_id AND sil.customer_order_line_id=l.id AND si.document_status='CONFIRMED'
        ) del ON true
        LEFT JOIN LATERAL (SELECT COALESCE(SUM(qty),0)::float AS q FROM customer_order_delivery_confirmations d WHERE d.company_id=l.company_id AND d.line_id=l.id AND d.voided_at IS NULL) dc ON true
       WHERE ${where.join(' AND ')}
    ), calc AS (
      SELECT b.*, GREATEST(0, b.ordered-b.cancelled_qty-b.delivered) AS remaining_delivery,
             GREATEST(0, b.ordered-b.cancelled_qty-b.reserved-b.delivered) AS remaining_supply,
             GREATEST(0, b.ordered-b.cancelled_qty-b.stock_qty-b.manufacture_qty) AS unassigned
        FROM base b
    )
    SELECT *, COUNT(*) OVER()::int AS total_rows FROM calc
     WHERE (NOT $${p.length + 1}::boolean OR (agreed_delivery_date IS NOT NULL AND agreed_delivery_date::date < current_date AND remaining_delivery>${EPS}))
       AND (NOT $${p.length + 2}::boolean OR manufacture_qty>${EPS})
       AND (NOT $${p.length + 3}::boolean OR (remaining_supply>${EPS} AND stock_qty>reserved+${EPS}))
       AND (NOT $${p.length + 4}::boolean OR (reserved>${EPS} AND reserved<GREATEST(0,ordered-cancelled_qty)-${EPS}))
     ORDER BY CASE priority WHEN 'URGENT' THEN 0 WHEN 'HIGH' THEN 1 WHEN 'NORMAL' THEN 2 ELSE 3 END,
              agreed_delivery_date NULLS LAST, order_no, line_no
     LIMIT ${limit} OFFSET ${offset}`,
    [...p, !!f.overdue, !!f.needsManufacture, !!f.awaitingReservation, !!f.partlyReady])).rows;
  const today = new Date().toISOString().slice(0, 10);
  const data = rows.map((r) => {
    const out: Record<string, unknown> = {
      orderId: r.order_id, orderNo: r.order_no, orderDate: r.order_date, orderStatus: r.order_status,
      customerId: r.customer_id, customerName: r.customer_name, salesName: r.sales_name,
      lineId: r.line_id, lineNo: r.line_no, materialName: r.material_name, designCode: r.roll_no || r.dsam_number,
      colorCode: r.color_code, colorName: r.color_name, referenceBarcode: r.reference_barcode, unit: r.unit,
      ordered: r.ordered, stockQty: r.stock_qty, manufactureQty: r.manufacture_qty, cancelledQty: r.cancelled_qty,
      unassigned: r.unassigned, reserved: r.reserved, rawLinked: r.raw_linked, sourcingMethods: (r.src_methods ?? []) as string[],
      sampleRef: r.sample_no ? `${r.sample_no} V${r.sample_version_no ?? 1}` : null,
      awaitingSample: r.awaiting_sample_no ? { sampleNo: r.awaiting_sample_no, status: r.awaiting_sample_status } : null,
      tolerancePct: r.tolerance_pct, toleranceOwn: r.tolerance_own, closedRemainderReason: r.closed_remainder_reason,
      // فرق الحجز عن المطلوب: موجب = زيادة. ضمن السماحية أو خارجها (الخارج يحتاج اعتماداً)
      reservedDiff: Math.round((r.reserved - Math.max(0, r.ordered - r.cancelled_qty)) * 1000) / 1000,
      outOfTolerance: r.reserved + r.delivered > Math.max(0, r.ordered - r.cancelled_qty) * (1 + r.tolerance_pct / 100) + EPS,
      // الفاتورة المعتمدة هي المصدر الوحيد الحالي للتسليم؛ لا يوجد إثبات تسليم مستقل بعد (يُذكر صراحة في الواجهة)
      invoiced: r.delivered, delivered: r.delivered, deliveredBasis: 'CONFIRMED_INVOICE',
      // إثبات التسليم المستقل: لا يغيّر «المسلّم» المحاسبي؛ الفرق = مسلّم فعلياً بلا فاتورة بعد
      deliveredConfirmed: r.delivered_confirmed, deliveredNotInvoiced: Math.max(0, Math.round((r.delivered_confirmed - r.delivered) * 1000) / 1000),
      remainingDelivery: r.remaining_delivery, remainingSupply: r.remaining_supply,
      stage: r.stage, stageConfirmed: r.stage_confirmed, priority: r.priority,
      agreedDeliveryDate: r.agreed_delivery_date, expectedReadyDate: r.expected_ready_date, actualReadyDate: r.actual_ready_date,
      overdue: !!r.agreed_delivery_date && r.agreed_delivery_date < today && r.remaining_delivery > EPS,
      atRisk: !!r.agreed_delivery_date && !!r.expected_ready_date && r.expected_ready_date > r.agreed_delivery_date && r.remaining_delivery > EPS,
      followUpUserId: r.follow_up_user_id, followUpName: r.follow_up_name, note: r.note, updatedAt: r.updated_at, updatedBy: r.updated_by,
    };
    if (canPrice) { out.price = Number(r.price); out.currency = r.currency_code; }
    return out;
  });
  return { rows: data, total: rows[0]?.total_rows ?? 0 };
}

export interface TrackingUpdate {
  stockQty?: number; manufactureQty?: number; stage?: TrackingStage; priority?: (typeof PRIORITIES)[number];
  agreedDeliveryDate?: string | null; expectedReadyDate?: string | null; followUpUserId?: string | null;
  note?: string | null; reason?: string; tolerancePct?: number | null;
}

/** تعديل متابعة بند: توزيع مخزون/تصنيع + مرحلة يدوية + مواعيد + أولوية. لا حجز ولا حركة مخزون ولا قيد. */
export async function updateOrderLineTracking(db: PoolClient, user: JwtPayload, lineId: string, input: TrackingUpdate) {
  const company = user.companyId;
  const line = (await db.query(`SELECT l.id,l.order_id,l.unit_type,l.length,o.status AS order_status
      FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id
     WHERE l.company_id=$1 AND l.id=$2`, [company, lineId])).rows[0];
  if (!line) return fail('البند غير موجود', 'NOT_FOUND');
  await db.query('SELECT id FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, line.order_id]);
  if (['cancelled', 'completed'].includes(line.order_status)) fail('الطلبية مغلقة؛ أعد فتحها قبل تعديل المتابعة', 'CONFLICT');
  if (input.stage && !STAGES.includes(input.stage)) fail('مرحلة غير صالحة');
  if (input.priority && !PRIORITIES.includes(input.priority)) fail('أولوية غير صالحة');
  for (const k of ['stockQty', 'manufactureQty'] as const) {
    const v = input[k];
    if (v !== undefined && (!Number.isFinite(v) || v < 0)) fail('الكمية يجب أن تكون رقماً غير سالب');
  }
  if (input.tolerancePct != null && (!Number.isFinite(input.tolerancePct) || input.tolerancePct < 0 || input.tolerancePct > 50)) fail('السماحية بين 0 و 50%');
  if (input.followUpUserId) {
    const u = (await db.query('SELECT 1 FROM users WHERE company_id=$1 AND id=$2 AND is_active', [company, input.followUpUserId])).rows[0];
    if (!u) fail('مسؤول المتابعة غير موجود في الشركة');
  }
  const ordered = Number(line.length) * (line.unit_type === 'yard' ? 0.9144 : 1);
  const prev = (await db.query('SELECT * FROM customer_order_line_tracking WHERE line_id=$1 FOR UPDATE', [lineId])).rows[0];
  const next = {
    stock: input.stockQty ?? Number(prev?.stock_qty ?? 0),
    manufacture: input.manufactureQty ?? Number(prev?.manufacture_qty ?? 0),
    cancelled: Number(prev?.cancelled_qty ?? 0),
  };
  if (next.stock + next.manufacture > ordered - next.cancelled + EPS) fail('مجموع (المخزون + التصنيع) يتجاوز الكمية المطلوبة للبند');
  const dateFields = [
    ['agreed_delivery_date', input.agreedDeliveryDate, 'agreedDeliveryDate'],
    ['expected_ready_date', input.expectedReadyDate, 'expectedReadyDate'],
  ] as const;
  const log: Array<{ field: string; oldV: string | null; newV: string | null; reason: string | null }> = [];
  const dateVals: Record<string, string | null> = {};
  for (const [col, val] of dateFields) {
    if (val === undefined) { dateVals[col] = prev?.[col] ? String(prev[col]).slice(0, 10) : null; continue; }
    if (val !== null && !/^\d{4}-\d{2}-\d{2}$/.test(val)) fail('تاريخ غير صالح');
    const old = prev?.[col] ? new Date(prev[col]).toISOString().slice(0, 10) : null;
    dateVals[col] = val;
    if (old !== val) {
      if (old && !input.reason?.trim()) fail('تعديل موعد مسجّل يتطلب سبباً');
      log.push({ field: col, oldV: old, newV: val, reason: input.reason?.trim() || null });
    }
  }
  if (input.stage && input.stage !== (prev?.stage ?? 'NONE')) log.push({ field: 'stage', oldV: prev?.stage ?? 'NONE', newV: input.stage, reason: input.reason?.trim() || null });
  if (input.priority && input.priority !== (prev?.priority ?? 'NORMAL')) log.push({ field: 'priority', oldV: prev?.priority ?? 'NORMAL', newV: input.priority, reason: input.reason?.trim() || null });
  if (input.tolerancePct !== undefined && (input.tolerancePct ?? null) !== (prev?.tolerance_pct == null ? null : Number(prev.tolerance_pct))) log.push({ field: 'tolerance_pct', oldV: prev?.tolerance_pct == null ? null : String(prev.tolerance_pct), newV: input.tolerancePct == null ? null : String(input.tolerancePct), reason: input.reason?.trim() || null });
  if (input.stockQty !== undefined && input.stockQty !== Number(prev?.stock_qty ?? 0)) log.push({ field: 'stock_qty', oldV: String(prev?.stock_qty ?? 0), newV: String(input.stockQty), reason: input.reason?.trim() || null });
  if (input.manufactureQty !== undefined && input.manufactureQty !== Number(prev?.manufacture_qty ?? 0)) log.push({ field: 'manufacture_qty', oldV: String(prev?.manufacture_qty ?? 0), newV: String(input.manufactureQty), reason: input.reason?.trim() || null });
  const stageChanged = !!input.stage && input.stage !== (prev?.stage ?? 'NONE');
  await db.query(
    `INSERT INTO customer_order_line_tracking(line_id,company_id,order_id,stock_qty,manufacture_qty,stage,stage_confirmed,stage_updated_at,priority,
        agreed_delivery_date,expected_ready_date,follow_up_user_id,note,updated_by_user_id,updated_at,tolerance_pct,actual_ready_date)
     VALUES($1,$2,$3,$4,$5,$6::text,false,CASE WHEN $7 THEN clock_timestamp() END,$8,$9::date,$10::date,$11,$12,$13,clock_timestamp(),$14,CASE WHEN $6::text='READY_IN_STOCK' THEN current_date END)
     ON CONFLICT (line_id) DO UPDATE SET stock_qty=$4,manufacture_qty=$5,stage=$6,
        stage_confirmed=CASE WHEN $7 THEN false ELSE customer_order_line_tracking.stage_confirmed END,
        stage_updated_at=CASE WHEN $7 THEN clock_timestamp() ELSE customer_order_line_tracking.stage_updated_at END,
        priority=$8,agreed_delivery_date=$9::date,expected_ready_date=$10::date,follow_up_user_id=$11,note=$12,
        updated_by_user_id=$13,updated_at=clock_timestamp(),tolerance_pct=$14,
        actual_ready_date=CASE WHEN NOT $7 THEN customer_order_line_tracking.actual_ready_date WHEN $6::text='READY_IN_STOCK' THEN COALESCE(customer_order_line_tracking.actual_ready_date,current_date) ELSE NULL END`,
    [lineId, company, line.order_id, next.stock, next.manufacture, input.stage ?? prev?.stage ?? 'NONE', stageChanged,
      input.priority ?? prev?.priority ?? 'NORMAL', dateVals.agreed_delivery_date, dateVals.expected_ready_date,
      input.followUpUserId !== undefined ? input.followUpUserId : prev?.follow_up_user_id ?? null,
      input.note !== undefined ? input.note : prev?.note ?? null, user.sub,
      input.tolerancePct !== undefined ? input.tolerancePct : prev?.tolerance_pct ?? null]);
  for (const e of log) {
    await db.query(`INSERT INTO customer_order_line_tracking_log(company_id,order_id,line_id,field,old_value,new_value,reason,user_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [company, line.order_id, lineId, e.field, e.oldV, e.newV, e.reason, user.sub]);
  }
  if (log.length) {
    await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_LINE_TRACKING','customer_order',$3,$4::jsonb)`,
      [company, user.sub, line.order_id, JSON.stringify({ lineId, changes: log })]);
  }
  return { lineId, changes: log.length };
}

export async function orderLineTrackingLog(db: PoolClient, companyId: string, lineId: string) {
  return (await db.query(`SELECT g.field,g.old_value,g.new_value,g.reason,g.created_at,COALESCE(u.full_name,u.username) AS user_name
      FROM customer_order_line_tracking_log g LEFT JOIN users u ON u.id=g.user_id
     WHERE g.company_id=$1 AND g.line_id=$2 ORDER BY g.created_at DESC`, [companyId, lineId])).rows;
}

/** إغلاق المتبقي البسيط: يُلغي المتبقي غير المسلّم (cancelled_qty) إن كان ضمن السماحية، بسبب إلزامي وصلاحية إدارة. لا يمس المخزون. */
export async function closeLineRemainder(db: PoolClient, user: JwtPayload, lineId: string, reason: string) {
  if (!reason?.trim()) fail('سبب إغلاق المتبقي إلزامي');
  const company = user.companyId;
  const line = (await db.query(`SELECT l.id,l.order_id,l.unit_type,l.length,o.status FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id WHERE l.company_id=$1 AND l.id=$2`, [company, lineId])).rows[0];
  if (!line) return fail('البند غير موجود', 'NOT_FOUND');
  await db.query('SELECT id FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, line.order_id]);
  if (['cancelled', 'completed', 'draft'].includes(line.status)) fail('الطلبية ليست مفتوحة', 'CONFLICT');
  const t = (await db.query(`SELECT COALESCE(t.tolerance_pct,o.tolerance_pct,c.order_tolerance_pct,0)::float AS tol, COALESCE(t.cancelled_qty,0)::float AS cancelled
      FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id JOIN customers c ON c.id=o.customer_id
      LEFT JOIN customer_order_line_tracking t ON t.line_id=l.id WHERE l.id=$1`, [lineId])).rows[0];
  const ordered = Number(line.length) * (line.unit_type === 'yard' ? 0.9144 : 1);
  const delivered = Number((await db.query(`SELECT COALESCE(SUM(CASE WHEN l.unit_type='kg' THEN CASE WHEN sil.unit='kg' THEN sil.quantity ELSE 0 END
        WHEN sil.unit='yard' THEN sil.quantity*0.9144 WHEN sil.unit='kg' THEN 0 ELSE sil.quantity END),0)::float AS q
      FROM customer_order_lines l JOIN sales_invoice_lines sil ON sil.company_id=l.company_id AND sil.customer_order_line_id=l.id
      JOIN sales_invoices si ON si.id=sil.invoice_id AND si.company_id=sil.company_id WHERE l.id=$1 AND si.document_status='CONFIRMED'`, [lineId])).rows[0].q);
  const remaining = Math.max(0, ordered - t.cancelled - delivered);
  if (remaining <= EPS) fail('لا يوجد متبقٍ لإغلاقه', 'CONFLICT');
  if (remaining > ordered * (t.tol / 100) + EPS) fail('المتبقي أكبر من السماحية؛ يلزم إلغاء جزئي معتمد أو تسليم إضافي', 'CONFLICT');
  await db.query(`INSERT INTO customer_order_line_tracking(line_id,company_id,order_id,cancelled_qty,closed_remainder_reason,closed_remainder_by,closed_remainder_at,updated_by_user_id)
      VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$6)
      ON CONFLICT (line_id) DO UPDATE SET cancelled_qty=customer_order_line_tracking.cancelled_qty+$4,closed_remainder_reason=$5,closed_remainder_by=$6,closed_remainder_at=clock_timestamp(),updated_by_user_id=$6,updated_at=clock_timestamp()`,
    [lineId, company, line.order_id, remaining, reason.trim(), user.sub]);
  await db.query(`INSERT INTO customer_order_line_tracking_log(company_id,order_id,line_id,field,old_value,new_value,reason,user_id) VALUES($1,$2,$3,'closed_remainder',$4,$5,$6,$7)`,
    [company, line.order_id, lineId, String(t.cancelled), String(t.cancelled + remaining), reason.trim(), user.sub]);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'CLOSE_LINE_REMAINDER','customer_order',$3,$4::jsonb)`,
    [company, user.sub, line.order_id, JSON.stringify({ lineId, remaining, tolerancePct: t.tol, reason: reason.trim() })]);
  return { lineId, closed: remaining };
}

/** إلغاء جزئي/كلي لكمية بند (أو استعادتها) بسبب مسجّل. لا يمس البضاعة المصنّعة؛ لا يتجاوز المحجوز والمسلّم (يلزم فك الحجز أولاً بنظام الحجوزات). */
export async function adjustLineCancelledQty(db: PoolClient, user: JwtPayload, lineId: string, input: { qty: number; reason: string; restore?: boolean }) {
  if (!input.reason?.trim()) fail('سبب الإلغاء إلزامي');
  if (!(input.qty > 0)) fail('الكمية يجب أن تكون أكبر من صفر');
  const company = user.companyId;
  const line = (await db.query(`SELECT l.id,l.order_id,l.unit_type,l.length,o.status FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id WHERE l.company_id=$1 AND l.id=$2`, [company, lineId])).rows[0];
  if (!line) return fail('البند غير موجود', 'NOT_FOUND');
  await db.query('SELECT id FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, line.order_id]);
  if (['cancelled', 'completed'].includes(line.status)) fail('الطلبية مغلقة', 'CONFLICT');
  const row = (await listOrderLineTracking(db, { ...user, role: 'admin' } as JwtPayload, { includeClosed: true, limit: 1000 })).rows.find((r) => r.lineId === lineId);
  if (!row) return fail('البند غير موجود', 'NOT_FOUND');
  const cancelled = row.cancelledQty as number, ordered = row.ordered as number, reserved = row.reserved as number, delivered = row.delivered as number;
  let next: number;
  if (input.restore) {
    if (input.qty > cancelled + EPS) fail('الكمية المستعادة أكبر من الملغى', 'CONFLICT');
    next = cancelled - input.qty;
  } else {
    next = cancelled + input.qty;
    if (next > ordered + EPS) fail('الإلغاء يتجاوز الكمية المطلوبة', 'CONFLICT');
    if (ordered - next < reserved + delivered - EPS) fail('الكمية المتبقية بعد الإلغاء أقل من المحجوز والمسلّم؛ فُكّ الحجز أولاً من شاشة الحجوزات', 'CONFLICT');
    // التوزيع (مخزون/تصنيع) لا يتجاوز المتبقي بعد الإلغاء: يُخفَّض التصنيع أولاً ثم المخزون
    const over = (row.stockQty as number) + (row.manufactureQty as number) - (ordered - next);
    if (over > EPS) {
      const m = Math.min(row.manufactureQty as number, over), st = Math.max(0, over - m);
      await db.query('UPDATE customer_order_line_tracking SET manufacture_qty=manufacture_qty-$2,stock_qty=GREATEST(0,stock_qty-$3) WHERE line_id=$1', [lineId, m, st]);
    }
  }
  await db.query(`INSERT INTO customer_order_line_tracking(line_id,company_id,order_id,cancelled_qty,updated_by_user_id) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT (line_id) DO UPDATE SET cancelled_qty=$4,updated_by_user_id=$5,updated_at=clock_timestamp()`, [lineId, company, line.order_id, next, user.sub]);
  await db.query(`INSERT INTO customer_order_line_tracking_log(company_id,order_id,line_id,field,old_value,new_value,reason,user_id) VALUES($1,$2,$3,'cancelled_qty',$4,$5,$6,$7)`,
    [company, line.order_id, lineId, String(cancelled), String(next), input.reason.trim(), user.sub]);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_LINE_CANCEL_QTY','customer_order',$3,$4::jsonb)`,
    [company, user.sub, line.order_id, JSON.stringify({ lineId, before: cancelled, after: next, restore: !!input.restore, reason: input.reason.trim() })]);
  return { lineId, cancelledQty: next };
}

/** سماحية العميل الافتراضية للطلبيات. */
export async function setCustomerTolerance(db: PoolClient, user: JwtPayload, customerId: string, pct: number | null) {
  if (pct != null && (!Number.isFinite(pct) || pct < 0 || pct > 50)) fail('السماحية بين 0 و50%');
  const r = await db.query('UPDATE customers SET order_tolerance_pct=$3 WHERE company_id=$1 AND id=$2 RETURNING id', [user.companyId, customerId, pct]);
  if (!r.rows.length) fail('العميل غير موجود', 'NOT_FOUND');
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'CUSTOMER_ORDER_TOLERANCE','customer',$3,$4::jsonb)`, [user.companyId, user.sub, customerId, JSON.stringify({ pct })]);
}

/** التصنيع الخارجي المرتبط ببند الطلبية (تتبّع فقط، من ربط بنود أوامر التصنيع الخارجي القائم). */
export async function lineExternalJobs(db: PoolClient, user: JwtPayload, lineId: string) {
  const r = await db.query(
    `SELECT j.id AS "jobId", j.job_no AS "jobNo", j.document_status AS "jobStatus", j.sent_date::text AS "sentDate", sp.name AS "supplierName",
            l.line_status AS "lineStatus", l.sent_barcode AS "sentBarcode", l.sent_length_m::float AS "sentM", l.new_length_m::float AS "receivedM", l.received_at::text AS "receivedAt"
       FROM external_job_lines l
       JOIN external_jobs j ON j.id=l.job_id AND j.company_id=l.company_id
       LEFT JOIN suppliers sp ON sp.id=j.supplier_id
      WHERE l.company_id=$1 AND l.customer_order_line_id=$2 AND j.document_status<>'VOIDED'
      ORDER BY j.sent_date DESC, j.job_no DESC, l.created_at`, [user.companyId, lineId]);
  const rows = r.rows;
  return { rows, sentM: rows.filter((x) => x.lineStatus !== 'CANCELLED').reduce((a, x) => a + (x.sentM ?? 0), 0), receivedM: rows.reduce((a, x) => a + (x.receivedM ?? 0), 0) };
}

/** إثبات تسليم مستقل عن الفاتورة. لا حركة مخزون ولا قيد. الكمية لا تتجاوز المسموح (المطلوب − الملغى + السماحية). */
export async function confirmLineDelivery(db: PoolClient, user: JwtPayload, lineId: string, input: { qty: number; date?: string; note?: string }) {
  if (!(input.qty > 0)) fail('الكمية يجب أن تكون أكبر من صفر');
  const company = user.companyId;
  const line = (await db.query('SELECT l.id,l.order_id,o.status FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id WHERE l.company_id=$1 AND l.id=$2', [company, lineId])).rows[0];
  if (!line) return fail('البند غير موجود', 'NOT_FOUND');
  await db.query('SELECT id FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, line.order_id]);
  if (['draft', 'cancelled'].includes(line.status)) fail('الطلبية غير مفتوحة للتسليم', 'CONFLICT');
  const row = (await listOrderLineTracking(db, { ...user, role: 'admin' } as JwtPayload, { includeClosed: true, limit: 1000 })).rows.find((r) => r.lineId === lineId);
  if (!row) return fail('البند غير موجود', 'NOT_FOUND');
  const allowed = Math.max(0, (row.ordered as number) - (row.cancelledQty as number)) * (1 + (row.tolerancePct as number) / 100);
  // قرار بشير (2026-12-11): لا تسليم فعلي قبل اعتماد الفاتورة — التأكيد محصور بالكميات المفوترة والمعتمدة وغير المؤكَّدة بعد
  const invoicedConfirmed = Number(row.delivered) || 0;
  const confirmable = Math.max(0, invoicedConfirmed - (row.deliveredConfirmed as number));
  if (input.qty > confirmable + EPS) fail(confirmable > EPS ? `الكمية المتاحة للتسليم (المفوترة والمعتمدة) ${confirmable} فقط` : 'لا يجوز تأكيد التسليم قبل اعتماد الفاتورة المرتبطة بهذه الكمية', 'CONFLICT');
  if ((row.deliveredConfirmed as number) + input.qty > allowed + EPS) fail('إجمالي التسليم المؤكد يتجاوز المسموح (المطلوب + السماحية)', 'CONFLICT');
  const r = await db.query(`INSERT INTO customer_order_delivery_confirmations(company_id,order_id,line_id,qty,delivered_on,note,confirmed_by_user_id)
      VALUES($1,$2,$3,$4,COALESCE($5::date,current_date),$6,$7) RETURNING id`, [company, line.order_id, lineId, input.qty, input.date ?? null, input.note?.trim() || null, user.sub]);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_DELIVERY_CONFIRMED','customer_order',$3,$4::jsonb)`,
    [company, user.sub, line.order_id, JSON.stringify({ lineId, qty: input.qty, date: input.date ?? null })]);
  return { id: r.rows[0].id as string };
}

export async function voidLineDelivery(db: PoolClient, user: JwtPayload, id: string, reason: string) {
  if (!reason?.trim()) fail('سبب الإلغاء إلزامي');
  const r = await db.query(`UPDATE customer_order_delivery_confirmations SET voided_at=now(),voided_by_user_id=$3,void_reason=$4 WHERE company_id=$1 AND id=$2 AND voided_at IS NULL RETURNING order_id,line_id,qty`, [user.companyId, id, user.sub, reason.trim()]);
  if (!r.rows.length) return fail('الإثبات غير موجود أو ملغى مسبقاً', 'NOT_FOUND');
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_DELIVERY_VOIDED','customer_order',$3,$4::jsonb)`,
    [user.companyId, user.sub, r.rows[0].order_id, JSON.stringify({ lineId: r.rows[0].line_id, qty: Number(r.rows[0].qty), reason: reason.trim() })]);
}

export async function lineDeliveries(db: PoolClient, user: JwtPayload, lineId: string) {
  return (await db.query(`SELECT d.id,d.qty::float AS qty,d.delivered_on::text AS "deliveredOn",d.note,d.created_at AS "createdAt",COALESCE(u.full_name,u.username) AS "by",d.voided_at IS NOT NULL AS voided,d.void_reason AS "voidReason"
      FROM customer_order_delivery_confirmations d LEFT JOIN users u ON u.id=d.confirmed_by_user_id WHERE d.company_id=$1 AND d.line_id=$2 ORDER BY d.created_at DESC`, [user.companyId, lineId])).rows;
}
