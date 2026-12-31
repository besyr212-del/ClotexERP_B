import type { PoolClient } from 'pg';
import { getRollReservation } from './rollReservationService.js';

const STATUS_REASON: Record<string, string> = {
  RESERVED: 'محجوز',
  DAMAGED: 'معطّل (تالف)',
  INACTIVE: 'غير فعّال',
  TRANSFERRED: 'منقول',
  AT_EXTERNAL_JOB: 'موجود عند مصنع خارجي',
};

/**
 * هل يمكن تعديل كمية التوب عند عكس مستند قديم (إلغاء بيع أو إلغاء مرتجع)؟ يعيد سبب المنع أو null.
 * `document`: المستند الذي يُعكس، لمعرفة إن نُقل التوب إلى مستودع آخر بعده.
 */
export async function rollRestoreBlock(
  client: PoolClient, companyId: string, rollId: string, status: string, document: { type: string; id: string },
): Promise<string | null> {
  const st = String(status).toUpperCase();
  const hold = await getRollReservation(client, companyId, rollId);
  if (hold || st === 'RESERVED') return `محجوز${hold?.reference_no ? ` (${hold.reference_no})` : ''}`;
  if (st !== 'SOLD' && st !== 'AVAILABLE') return STATUS_REASON[st] ?? st;
  // أول نقل بعد المستند: إن لم يعد التوب في المستودع نفسه فالكمية لا تعود إلى مكانها
  const moved = await client.query<{ reference_no: string | null }>(
    `SELECT tr.reference_no
       FROM (SELECT im.from_warehouse_id, im.reference_no
               FROM inventory_movements im
              WHERE im.company_id=$1 AND im.roll_id=$2 AND im.movement_type='TRANSFER_OUT'
                AND im.created_at > (SELECT max(d.created_at) FROM inventory_movements d
                                      WHERE d.company_id=$1 AND d.roll_id=$2 AND d.reference_type=$3 AND d.reference_id=$4)
              ORDER BY im.created_at LIMIT 1) tr
       JOIN fabric_rolls fr ON fr.id=$2 AND fr.company_id=$1
      WHERE fr.warehouse_id IS DISTINCT FROM tr.from_warehouse_id`,
    [companyId, rollId, document.type, document.id],
  );
  return moved.rows.length ? `نُقل إلى مستودع آخر${moved.rows[0].reference_no ? ` (${moved.rows[0].reference_no})` : ''}` : null;
}
