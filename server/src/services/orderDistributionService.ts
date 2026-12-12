import type { PoolClient } from 'pg';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface Allocation { colorName: string; colorCode?: string; qty: number }

/**
 * توزيع كمية غير موزعة على ألوان فعلية: إجمالي الطلبية لا يتغير؛ الكمية غير الموزعة تنقص بمقدار التوزيع.
 * لا حجز ولا تسليم ولا حركات مخزنية أو مالية، ولا إنشاء لون في شجرة التصنيفات (اسم اللون نص على سطر الطلبية كغيره).
 */
export async function distributeUndistributed(db: PoolClient, companyId: string, userId: string, orderId: string, lineId: string, allocs: Allocation[]) {
  if (!allocs.length) fail('أدخل توزيعاً واحداً على الأقل');
  const order = (await db.query('SELECT id,status FROM customer_orders WHERE id=$1 AND company_id=$2 FOR UPDATE', [orderId, companyId])).rows[0];
  if (!order) return fail('الطلبية غير موجودة', 'NOT_FOUND');
  if (['cancelled', 'completed'].includes(order.status)) fail('الطلبية مغلقة', 'CONFLICT');
  const line = (await db.query('SELECT * FROM customer_order_lines WHERE id=$1 AND order_id=$2 AND company_id=$3 FOR UPDATE', [lineId, orderId, companyId])).rows[0];
  if (!line) return fail('السطر غير موجود', 'NOT_FOUND');
  if (!line.is_undistributed) fail('هذا السطر ليس كمية غير موزعة', 'CONFLICT');
  const names = new Set<string>();
  for (const a of allocs) {
    if (!a.colorName?.trim()) fail('اسم اللون مطلوب لكل توزيع');
    if (!(a.qty > 0)) fail('كمية التوزيع يجب أن تكون أكبر من صفر');
    const k = `${a.colorName.trim().toLowerCase()}|${(a.colorCode ?? '').trim().toLowerCase()}`;
    if (names.has(k)) fail('لون مكرر في نفس التوزيع'); names.add(k);
  }
  const total = r3(allocs.reduce((s, a) => s + a.qty, 0)); const before = r3(Number(line.length));
  if (total > before + 0.0005) fail(`مجموع التوزيع (${total}) يتجاوز الكمية غير الموزعة (${before})`);
  const totalBefore = r3(Number((await db.query('SELECT COALESCE(SUM(length),0) s FROM customer_order_lines WHERE order_id=$1', [orderId])).rows[0].s));
  let lineNo = Number((await db.query('SELECT COALESCE(MAX(line_no),0) n FROM customer_order_lines WHERE order_id=$1', [orderId])).rows[0].n);
  for (const a of allocs) {
    const name = a.colorName.trim(), code = (a.colorCode ?? '').trim();
    const same = (await db.query(
      `SELECT id FROM customer_order_lines WHERE order_id=$1 AND company_id=$2 AND NOT is_undistributed AND material_name=$3 AND dsam_number=$4 AND roll_no=$5 AND unit_type=$6
          AND lower(btrim(color_name))=lower($7) AND lower(btrim(color_code))=lower($8) FOR UPDATE`, [orderId, companyId, line.material_name, line.dsam_number, line.roll_no, line.unit_type, name, code])).rows[0];
    if (same) await db.query('UPDATE customer_order_lines SET length=length+$2 WHERE id=$1', [same.id, a.qty]);
    else await db.query(
      `INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,dsam_number,roll_no,color_code,color_name,length,meters_per_roll,roll_count,width_cm,gsm,weight,price,note,image_url,reference_barcode,unit_type,is_undistributed)
       SELECT company_id,order_id,$3,material_name,dsam_number,roll_no,$4,$5,$6,meters_per_roll,roll_count,width_cm,gsm,weight,price,note,image_url,reference_barcode,unit_type,false FROM customer_order_lines WHERE id=$1 AND company_id=$2`,
      [lineId, companyId, ++lineNo, code, name, a.qty]);
  }
  const remaining = r3(before - total);
  let removed = false;
  if (remaining <= 0.0005) {
    await db.query('SAVEPOINT rm_undist');
    try { await db.query('DELETE FROM customer_order_line_tracking WHERE line_id=$1', [lineId]); await db.query('DELETE FROM customer_order_lines WHERE id=$1', [lineId]); removed = true; await db.query('RELEASE SAVEPOINT rm_undist'); }
    catch { await db.query('ROLLBACK TO SAVEPOINT rm_undist'); await db.query('UPDATE customer_order_lines SET length=0 WHERE id=$1', [lineId]); }
  } else await db.query('UPDATE customer_order_lines SET length=$2 WHERE id=$1', [lineId, remaining]);
  const totalAfter = r3(Number((await db.query('SELECT COALESCE(SUM(length),0) s FROM customer_order_lines WHERE order_id=$1', [orderId])).rows[0].s));
  if (Math.abs(totalAfter - totalBefore) > 0.0005) fail('إجمالي الطلبية تغيّر بعد التوزيع؛ أُلغيت العملية', 'CONFLICT');
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'DISTRIBUTE_COLORS','customer_order',$3,$4::jsonb)`,
    [companyId, userId, orderId, JSON.stringify({ lineId, allocations: allocs, undistributedBefore: before, undistributedAfter: remaining, removedLine: removed, orderTotal: totalAfter })]);
  return { undistributedBefore: before, undistributedAfter: remaining, orderTotal: totalAfter, removedLine: removed };
}
