import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { classFilterSql } from '../services/reportServiceMore.js';
import { itemCodeDisplaySql } from '../utils/displayMaterialCode.js';

const OPEN_STATUSES = `('AVAILABLE','RESERVED')`;

/**
 * جرد المخزن: جلسة لمستودع، تُمسح أتواب بالباركود فتُعلَّم «مجرودة».
 * التقرير: المجرود / الناقص (موجود بالنظام ولم يُمسح) / زائد (من مستودع آخر أو خارج المخزون أو مجهول).
 * لا يغيّر أي رصيد — فرق الجرد للمراجعة فقط.
 */
export const stocktakeRoutes: FastifyPluginAsync = async (app) => {
  const auth = { preHandler: authenticateRequest };

  const loadSession = async (companyId: string, id: string, scope: string[] | null | undefined) => {
    const r = await getPool().query(
      `SELECT s.*, w.name AS warehouse_name FROM stocktake_sessions s JOIN warehouses w ON w.id = s.warehouse_id
        WHERE s.company_id = $1 AND s.id = $2`,
      [companyId, id],
    );
    const s = r.rows[0];
    if (!s) return null;
    if (scope && !scope.includes(s.warehouse_id)) return null;
    return s;
  };

  const counts = async (companyId: string, s: { id: string; warehouse_id: string }, cls: Record<string, string | undefined> = {}) => {
    // «المتاح للبيع فقط»: الأتواب المحجوزة تُستبعد من المتوقَّع والمجرود (الجرد الشامل يشملها ويميّزها)
    const f = classFilterSql(cls, 'fr.item_id');
    const av = cls.availableOnly === 'true' ? " AND fr.status = 'AVAILABLE'" : '';
    const c = await getPool().query(
      `SELECT
         (SELECT count(*)::int FROM fabric_rolls fr WHERE fr.company_id = $1 AND fr.warehouse_id = $3 AND fr.status IN ${OPEN_STATUSES}${f}${av}) AS expected,
         (SELECT count(*)::int FROM fabric_rolls fr WHERE fr.company_id = $1 AND fr.warehouse_id = $3 AND fr.status IN ${OPEN_STATUSES}${f}${av}
            AND NOT EXISTS (SELECT 1 FROM stocktake_scans x WHERE x.session_id = $2 AND x.roll_id = fr.id)) AS missing,
         (SELECT count(*)::int FROM stocktake_scans x JOIN fabric_rolls fr ON fr.id = x.roll_id WHERE x.session_id = $2 AND x.result = 'COUNTED'${f}${av}) AS counted,
         (SELECT count(*)::int FROM stocktake_scans x LEFT JOIN fabric_rolls fr ON fr.id = x.roll_id WHERE x.session_id = $2 AND x.result <> 'COUNTED'${f ? f.replace('AND EXISTS', 'AND fr.id IS NOT NULL AND EXISTS') : ''}) AS extras`,
      [companyId, s.id, s.warehouse_id],
    );
    // الناقص يُعدّ توباً توباً لا «المتوقع − المجرود»: توب جُرد ثم بيع يبقى مجروداً ويخرج من المتوقع، فالطرح يخفي توباً ناقصاً
    return c.rows[0] as { expected: number; counted: number; extras: number; missing: number };
  };

  const shape = (s: Record<string, unknown>, c?: Awaited<ReturnType<typeof counts>>) => ({
    id: s.id, sessionNo: s.session_no, warehouseId: s.warehouse_id, warehouseName: s.warehouse_name, status: s.status,
    notes: s.notes, createdAt: s.created_at, closedAt: s.closed_at, ...(c ?? {}),
  });

  app.get('/', auth, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const params: unknown[] = [companyId];
    let scope = '';
    if (warehouseIds) { scope = ' AND s.warehouse_id = ANY($2::uuid[])'; params.push(warehouseIds); }
    const dir = (req.query as Record<string, string>).sort === 'asc' ? 'ASC' : 'DESC';
    const r = await getPool().query(
      `SELECT s.*, w.name AS warehouse_name,
              (SELECT count(*)::int FROM stocktake_scans x WHERE x.session_id = s.id AND x.result = 'COUNTED') AS counted
         FROM stocktake_sessions s JOIN warehouses w ON w.id = s.warehouse_id
        WHERE s.company_id = $1${scope} ORDER BY s.created_at ${dir} LIMIT 200`,
      params,
    );
    return reply.send({ ok: true, data: r.rows.map((x) => ({ ...shape(x), counted: x.counted })) });
  });

  app.post('/', auth, async (req, reply) => {
    const { companyId, sub: userId, warehouseIds } = req.user!;
    const body = z.object({ warehouseId: z.string().uuid(), notes: z.string().max(500).optional() }).safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'اختر المستودع', 'VALIDATION');
    if (warehouseIds && !warehouseIds.includes(body.data.warehouseId)) return sendError(reply, 403, 'لا صلاحية على هذا المستودع', 'FORBIDDEN');
    const wh = await getPool().query('SELECT id FROM warehouses WHERE id = $1 AND company_id = $2', [body.data.warehouseId, companyId]);
    if (!wh.rows[0]) return sendError(reply, 404, 'المستودع غير موجود', 'NOT_FOUND');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const no = await generateSequentialDocumentNo(client, companyId, 'STOCKTAKE');
      const ins = await client.query(
        `INSERT INTO stocktake_sessions (company_id, session_no, warehouse_id, notes, created_by)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [companyId, no, body.data.warehouseId, body.data.notes ?? null, userId],
      );
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { id: ins.rows[0].id, sessionNo: no } });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/:id', auth, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const s = await loadSession(companyId, (req.params as { id: string }).id, warehouseIds);
    if (!s) return sendError(reply, 404, 'جلسة الجرد غير موجودة', 'NOT_FOUND');
    if (s.status === 'CLOSED') {
      const snapRow = await getPool().query<{ snapshot_json: { session?: Record<string, unknown> } | null }>(
        'SELECT snapshot_json FROM stocktake_sessions WHERE id=$1 AND company_id=$2',
        [s.id, companyId],
      );
      if (snapRow.rows[0]?.snapshot_json?.session) {
        return reply.send({ ok: true, data: snapRow.rows[0].snapshot_json.session });
      }
    }
    return reply.send({ ok: true, data: shape(s, await counts(companyId, s)) });
  });

  /** مسح باركودات: يُعلَّم كل توب من المستودع «مجرود»؛ يرجع نتيجة كل باركود. */
  app.post('/:id/scan', auth, async (req, reply) => {
    const { companyId, sub: userId, warehouseIds } = req.user!;
    const s = await loadSession(companyId, (req.params as { id: string }).id, warehouseIds);
    if (!s) return sendError(reply, 404, 'جلسة الجرد غير موجودة', 'NOT_FOUND');
    if (s.status !== 'OPEN') return sendError(reply, 409, 'جلسة الجرد مغلقة', 'CONFLICT');
    const body = z.object({ barcodes: z.array(z.string().max(80)).min(1).max(2000) }).safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'قائمة الباركودات غير صالحة', 'VALIDATION');
    const list = [...new Set(body.data.barcodes.map((b) => b.trim()).filter(Boolean))];
    const found = await getPool().query(
      `SELECT fr.id, fr.barcode, fr.status, fr.warehouse_id, fr.length_m::float AS length_m, fr.entry_basis, fi.name AS item_name, ${itemCodeDisplaySql('fi')} AS item_code,
              COALESCE(fc.name_ar, fc.name_tr, fc.color_code) AS color_name
         FROM fabric_rolls fr LEFT JOIN fabric_items fi ON fi.id = fr.item_id LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
        WHERE fr.company_id = $1 AND fr.barcode = ANY($2::text[])`,
      [companyId, list],
    );
    const byBarcode = new Map(found.rows.map((r) => [r.barcode as string, r]));
    const already = await getPool().query('SELECT barcode FROM stocktake_scans WHERE session_id = $1 AND barcode = ANY($2::text[])', [s.id, list]);
    const seen = new Set(already.rows.map((r) => r.barcode as string));
    const results: Array<{ barcode: string; result: string; itemName: string | null; itemCode: string | null; colorName: string | null; lengthM: number | null; entryBasis: string | null }> = [];
    const described = (barcode: string, result: string) => {
      const roll = byBarcode.get(barcode);
      return { barcode, result, itemName: roll?.item_name ?? null, itemCode: roll?.item_code ?? null, colorName: roll?.color_name ?? null, lengthM: roll?.length_m ?? null, entryBasis: roll?.entry_basis ?? null };
    };
    for (const barcode of list) {
      const roll = byBarcode.get(barcode);
      if (seen.has(barcode)) { results.push(described(barcode, 'DUPLICATE')); continue; }
      let result: string;
      if (!roll) result = 'UNKNOWN';
      else if (!['AVAILABLE', 'RESERVED'].includes(roll.status)) result = 'NOT_IN_STOCK';
      else if (roll.warehouse_id !== s.warehouse_id) result = 'OTHER_WAREHOUSE';
      else result = 'COUNTED';
      await getPool().query(
        `INSERT INTO stocktake_scans (session_id, company_id, barcode, roll_id, result, scanned_by)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (session_id, barcode) DO NOTHING`,
        [s.id, companyId, barcode, roll?.id ?? null, result, userId],
      );
      results.push(described(barcode, result));
    }
    return reply.send({ ok: true, data: { results, summary: shape(s, await counts(companyId, s)) } });
  });

  const buildLiveReport = async (companyId: string, s: { id: string; warehouse_id: string }, cls: Record<string, string | undefined> = {}) => {
    const fr = classFilterSql(cls, 'fr.item_id');
    const av = cls.availableOnly === 'true' ? " AND fr.status = 'AVAILABLE'" : '';
    const rollSql = `(SELECT sr.reservation_no FROM inventory_roll_reservations irr JOIN stock_reservations sr ON sr.id = irr.reference_id WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL AND irr.reference_type = 'STOCK_RESERVATION') AS reservation_no, fr.barcode, fi.name AS item_name, ${itemCodeDisplaySql('fi')} AS internal_code, COALESCE(fc.name_ar, fc.name_tr, fc.color_code) AS color_name, fr.length_m::float AS length_m, fr.entry_basis, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::float AS weight_kg, fr.status, wh.name AS warehouse_name`;
    const joins = `LEFT JOIN fabric_items fi ON fi.id = fr.item_id LEFT JOIN fabric_colors fc ON fc.id = fr.color_id LEFT JOIN warehouses wh ON wh.id = fr.warehouse_id`;
    const missing = await getPool().query(
      `SELECT ${rollSql} FROM fabric_rolls fr ${joins}
        WHERE fr.company_id = $1 AND fr.warehouse_id = $2 AND fr.status IN ${OPEN_STATUSES}${fr}${av}
          AND NOT EXISTS (SELECT 1 FROM stocktake_scans x WHERE x.session_id = $3 AND x.roll_id = fr.id)
        ORDER BY fi.name, fr.barcode LIMIT 5000`,
      [companyId, s.warehouse_id, s.id],
    );
    const extras = await getPool().query(
      `SELECT x.barcode, x.result, fi.name AS item_name, wh.name AS warehouse_name, fr.status
         FROM stocktake_scans x LEFT JOIN fabric_rolls fr ON fr.id = x.roll_id
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id LEFT JOIN warehouses wh ON wh.id = fr.warehouse_id
        WHERE x.session_id = $1 AND x.result <> 'COUNTED'${fr ? fr.replace('AND EXISTS', 'AND fr.id IS NOT NULL AND EXISTS') : ''} ORDER BY x.scanned_at`,
      [s.id],
    );
    const counted = await getPool().query(
      `SELECT ${rollSql}, x.scanned_at FROM stocktake_scans x JOIN fabric_rolls fr ON fr.id = x.roll_id ${joins}
        WHERE x.session_id = $1 AND x.result = 'COUNTED'${fr}${av} ORDER BY x.scanned_at DESC LIMIT 5000`,
      [s.id],
    );
    return { session: shape(s, await counts(companyId, s, cls)), missing: missing.rows, extras: extras.rows, counted: counted.rows };
  };

  const buildHistoricalSnapshot = async (companyId: string, s: { id: string; warehouse_id: string; closed_at: string | null }) => {
    const cutoff = s.closed_at ?? new Date().toISOString();
    const afterMovSql = `
      LEFT JOIN (
        SELECT roll_id,
               COALESCE(SUM(length_delta_m), 0)::numeric AS delta_m,
               COALESCE(SUM(weight_delta_kg), 0)::numeric AS delta_kg
          FROM inventory_movements
         WHERE company_id = $1 AND created_at > $2::timestamptz
         GROUP BY roll_id
      ) mv ON mv.roll_id = fr.id`;
    const histLen = `GREATEST(0, fr.length_m - COALESCE(mv.delta_m, 0))::float`;
    const histW = `GREATEST(0, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0) - COALESCE(mv.delta_kg, 0))::float`;
    const rollSql = `
      NULL::text AS reservation_no,
      fr.barcode,
      fi.name AS item_name,
      ${itemCodeDisplaySql('fi')} AS internal_code,
      COALESCE(fc.name_ar, fc.name_tr, fc.color_code) AS color_name,
      ${histLen} AS length_m,
      ${histW} AS weight_kg,
      fr.entry_basis,
      fr.status,
      wh.name AS warehouse_name`;
    const joins = `
      ${afterMovSql}
      LEFT JOIN fabric_items fi ON fi.id = fr.item_id
      LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
      LEFT JOIN warehouses wh ON wh.id = fr.warehouse_id`;

    const missing = await getPool().query(
      `SELECT ${rollSql} FROM fabric_rolls fr ${joins}
        WHERE fr.company_id = $1 AND fr.warehouse_id = $3 AND fr.created_at <= $2::timestamptz
          AND fr.status IN ${OPEN_STATUSES}
          AND NOT EXISTS (SELECT 1 FROM stocktake_scans x WHERE x.session_id = $4 AND x.roll_id = fr.id)
        ORDER BY fi.name, fr.barcode LIMIT 5000`,
      [companyId, cutoff, s.warehouse_id, s.id],
    );
    const extras = await getPool().query(
      `SELECT x.barcode, x.result, fi.name AS item_name, wh.name AS warehouse_name, fr.status
         FROM stocktake_scans x LEFT JOIN fabric_rolls fr ON fr.id = x.roll_id
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id LEFT JOIN warehouses wh ON wh.id = fr.warehouse_id
        WHERE x.session_id = $1 AND x.result <> 'COUNTED' ORDER BY x.scanned_at`,
      [s.id],
    );
    const counted = await getPool().query(
      `SELECT ${rollSql}, x.scanned_at FROM stocktake_scans x JOIN fabric_rolls fr ON fr.id = x.roll_id ${joins}
        WHERE x.session_id = $3 AND x.result = 'COUNTED' ORDER BY x.scanned_at DESC LIMIT 5000`,
      [companyId, cutoff, s.id],
    );
    const snapshot = {
      session: shape(s as any, {
        expected: counted.rows.length + missing.rows.length,
        counted: counted.rows.length,
        missing: missing.rows.length,
        extras: extras.rows.length,
        wrong_wh: extras.rows.filter((x) => x.result === 'WRONG_WAREHOUSE').length,
        unknown: extras.rows.filter((x) => x.result === 'UNKNOWN').length,
      } as any),
      missing: missing.rows,
      extras: extras.rows,
      counted: counted.rows,
      reconstructedAt: new Date().toISOString(),
    };
    await getPool().query(
      `UPDATE stocktake_sessions SET snapshot_json=$3::jsonb, snapshot_at=now() WHERE id=$1 AND company_id=$2 AND snapshot_json IS NULL`,
      [s.id, companyId, JSON.stringify(snapshot)],
    );
    return snapshot;
  };

  /** التقرير: مجرود / ناقص / زائد. الجلسة المغلقة تُقرأ حصراً من اللقطة المجمّدة أو تُعاد بناؤها تاريخياً وتُجمّد للأبد (N-0250/N-0258: DW1-02). */
  app.get('/:id/report', auth, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const s = await loadSession(companyId, (req.params as { id: string }).id, warehouseIds);
    if (!s) return sendError(reply, 404, 'جلسة الجرد غير موجودة', 'NOT_FOUND');
    // الجرد المغلق سجل تاريخي: يُعرض كما أُغلق حتى لو طُلب بفلتر، فلا يُحسب من مخزون اليوم
    if (s.status === 'CLOSED') {
      const snapRow = await getPool().query<{ snapshot_json: Record<string, unknown> | null }>(
        'SELECT snapshot_json FROM stocktake_sessions WHERE id=$1 AND company_id=$2',
        [s.id, companyId],
      );
      if (snapRow.rows[0]?.snapshot_json) {
        return reply.send({ ok: true, data: snapRow.rows[0].snapshot_json });
      }
      const reconstructed = await buildHistoricalSnapshot(companyId, s);
      return reply.send({ ok: true, data: reconstructed });
    }
    const report = await buildLiveReport(companyId, s, req.query as Record<string, string | undefined>);
    return reply.send({ ok: true, data: report });
  });

  app.post('/:id/close', auth, async (req, reply) => {
    const { companyId, sub: userId, warehouseIds } = req.user!;
    const s = await loadSession(companyId, (req.params as { id: string }).id, warehouseIds);
    if (!s) return sendError(reply, 404, 'جلسة الجرد غير موجودة', 'NOT_FOUND');
    if (s.status !== 'OPEN') return sendError(reply, 409, 'الجلسة مغلقة مسبقاً', 'CONFLICT');
    const closedAt = new Date().toISOString();
    const frozenSession = { ...s, status: 'CLOSED' as const, closed_at: closedAt, closed_by: userId };
    const snapshot = await buildLiveReport(companyId, frozenSession);
    await getPool().query(
      `UPDATE stocktake_sessions
          SET status='CLOSED', closed_at=$3, closed_by=$4, snapshot_json=$5::jsonb, snapshot_at=now()
        WHERE id=$1 AND company_id=$2`,
      [s.id, companyId, closedAt, userId, JSON.stringify(snapshot)],
    );
    return reply.send({ ok: true, data: snapshot.session });
  });
};
