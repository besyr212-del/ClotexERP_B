import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { findOrCreateColor } from '../services/purchaseInvoiceService.js';
import { findFabricItemByNameAndCode } from '../utils/fabricItemIdentity.js';

const uuid = z.string().uuid();
const body = z.object({ name: z.string().trim().max(200).optional(), code: z.string().trim().max(100).optional(), parent_id: uuid.nullable().optional() }).strict();
const resolveBody = z.object({ level1CategoryId: uuid, level2CategoryId: uuid, level3CategoryId: uuid.optional(), level4CategoryId: uuid.optional() }).strict();
type Cat = { id: string; parent_id: string | null; code: string; name: string; is_active: boolean; children?: Cat[] };
const MAX_DEPTH = 3; // الجذر 0 … كود اللون 3 (أربعة مستويات)
const LEVELS = ['اسم الخيط', 'كود الخيط', 'لون الخيط', 'كود اللون'];
const canWrite = (req: FastifyRequest) => req.user?.role === 'admin' || !!req.user?.permissions.includes('inventory.manage');
const deny = (reply: FastifyReply) => sendError(reply, 403, 'ليست لديك صلاحية هذا الإجراء', 'FORBIDDEN');

function buildTree(rows: Cat[]): Cat[] {
  const map = new Map(rows.map((r) => [r.id, { ...r, children: [] as Cat[] }]));
  const roots: Cat[] = [];
  for (const r of rows) { const n = map.get(r.id)!; if (r.parent_id && map.has(r.parent_id)) map.get(r.parent_id)!.children!.push(n); else roots.push(n); }
  return roots;
}
async function depthOf(db: Pick<PoolClient, 'query'>, companyId: string, id: string): Promise<number> {
  let depth = 0; let cur: string | null = id;
  for (let i = 0; i < 10; i++) {
    const r: { rows: Array<{ parent_id: string | null }> } = await db.query('SELECT parent_id FROM yarn_categories WHERE id=$1 AND company_id=$2', [cur, companyId]);
    if (!r.rows.length) return -1;
    if (!r.rows[0].parent_id) return depth;
    cur = r.rows[0].parent_id; depth++;
  }
  return depth;
}

/** شجرة تصنيفات الخيط (أربعة مستويات) + إنشاء/ربط صنف خيط ولون منها دون تعديل أي بيانات قائمة. */
export const yarnCategoryRoutes: FastifyPluginAsync = async (app) => {
  const auth = { preHandler: authenticateRequest };
  app.get('/', auth, async (req, reply) => {
    const rows = await getPool().query<Cat>('SELECT id, parent_id, code, name, is_active FROM yarn_categories WHERE company_id=$1 ORDER BY name, code', [req.user!.companyId]);
    return reply.send({ ok: true, data: rows.rows, levels: LEVELS });
  });
  app.get('/tree', auth, async (req, reply) => {
    const rows = await getPool().query<Cat>('SELECT id, parent_id, code, name, is_active FROM yarn_categories WHERE company_id=$1 AND is_active ORDER BY name, code', [req.user!.companyId]);
    return reply.send({ ok: true, data: buildTree(rows.rows), levels: LEVELS });
  });
  app.post('/', auth, async (req, reply) => {
    if (!canWrite(req)) return deny(reply);
    const p = body.safeParse(req.body); if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const { companyId } = req.user!; const d = p.data; const db = getPool();
    if (!(d.name || d.code)) return sendError(reply, 400, 'يجب إدخال الاسم أو الكود على الأقل', 'VALIDATION');
    if (d.parent_id) {
      const depth = await depthOf(db, companyId, d.parent_id);
      if (depth < 0) return sendError(reply, 404, 'التصنيف الأصل غير موجود', 'NOT_FOUND');
      if (depth >= MAX_DEPTH) return sendError(reply, 400, 'لا تفرع تحت «كود اللون» — الشجرة أربعة مستويات: اسم الخيط، كود الخيط، لون الخيط، كود اللون', 'VALIDATION');
      if (depth === 0 && d.code && (await db.query('SELECT 1 FROM yarn_categories WHERE company_id=$1 AND parent_id=$2 AND lower(code)=lower($3)', [companyId, d.parent_id, d.code])).rows.length) return sendError(reply, 409, 'كود الخيط موجود مسبقاً ضمن اسم الخيط نفسه', 'DUPLICATE');
    }
    const r = await db.query('INSERT INTO yarn_categories(company_id,parent_id,code,name) VALUES($1,$2,$3,$4) RETURNING id,parent_id,code,name,is_active', [companyId, d.parent_id ?? null, d.code ?? '', d.name ?? '']);
    return reply.status(201).send({ ok: true, data: r.rows[0] });
  });
  app.put('/:id', auth, async (req, reply) => {
    if (!canWrite(req)) return deny(reply);
    const p = body.omit({ parent_id: true }).safeParse(req.body); if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const { companyId } = req.user!; const id = (req.params as { id: string }).id; const db = getPool();
    const cur = (await db.query<Cat>('SELECT id, parent_id, code, name FROM yarn_categories WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
    if (!cur) return sendError(reply, 404, 'التصنيف غير موجود', 'NOT_FOUND');
    const name = p.data.name ?? cur.name, code = p.data.code ?? cur.code;
    if (!(name || code)) return sendError(reply, 400, 'يجب إدخال الاسم أو الكود على الأقل', 'VALIDATION');
    if (cur.parent_id && (await depthOf(db, companyId, cur.id)) === 1 && code && (await db.query('SELECT 1 FROM yarn_categories WHERE company_id=$1 AND parent_id=$2 AND lower(code)=lower($3) AND id<>$4', [companyId, cur.parent_id, code, id])).rows.length) return sendError(reply, 409, 'كود الخيط موجود مسبقاً ضمن اسم الخيط نفسه', 'DUPLICATE');
    // لا تُعدَّل الأصناف أو الألوان المنشأة سابقاً من هذه العقدة (سجل ثابت)؛ التسمية الجديدة تسري على ما يُنشأ بعدها.
    const r = await db.query('UPDATE yarn_categories SET name=$3, code=$4, updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING id,parent_id,code,name,is_active', [id, companyId, name, code]);
    return reply.send({ ok: true, data: r.rows[0] });
  });
  app.patch('/:id/toggle-status', auth, async (req, reply) => {
    if (!canWrite(req)) return deny(reply);
    const r = await getPool().query('UPDATE yarn_categories SET is_active = NOT is_active, updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING id,is_active', [(req.params as { id: string }).id, req.user!.companyId]);
    if (!r.rows.length) return sendError(reply, 404, 'التصنيف غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: r.rows[0] });
  });
  /** إنشاء/ربط صنف خيط (وزني kg) ولون من اختيار الشجرة. idempotent: يعيد استخدام الموجود ولا يعدّله. */
  app.post('/resolve', auth, async (req, reply) => {
    if (!canWrite(req)) return deny(reply);
    const p = resolveBody.safeParse(req.body); if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const { companyId } = req.user!; const d = p.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const ids = [d.level1CategoryId, d.level2CategoryId, d.level3CategoryId, d.level4CategoryId].filter(Boolean) as string[];
      const rows = new Map((await client.query<Cat>('SELECT id, parent_id, code, name FROM yarn_categories WHERE company_id=$1 AND id = ANY($2::uuid[]) AND is_active', [companyId, ids])).rows.map((r) => [r.id, r]));
      const c1 = rows.get(d.level1CategoryId), c2 = rows.get(d.level2CategoryId);
      if (!c1 || !c2) { await client.query('ROLLBACK'); return sendError(reply, 404, 'تصنيف الخيط غير موجود أو موقوف', 'NOT_FOUND'); }
      if (c1.parent_id !== null || c2.parent_id !== c1.id) { await client.query('ROLLBACK'); return sendError(reply, 400, 'كود الخيط لا يتبع اسم الخيط المحدد', 'VALIDATION'); }
      const itemName = (c1.name || c1.code).trim(), itemCode = (c2.code || c2.name).trim();
      let colorId: string | null = null; let createdColor = false;
      if (d.level3CategoryId) {
        const c3 = rows.get(d.level3CategoryId), c4 = d.level4CategoryId ? rows.get(d.level4CategoryId) : c3;
        if (!c3 || !c4 || c3.parent_id !== c2.id || (c4.id !== c3.id && c4.parent_id !== c3.id)) { await client.query('ROLLBACK'); return sendError(reply, 400, 'اللون المختار لا يتبع كود الخيط المحدد', 'VALIDATION'); }
        const before = await client.query('SELECT count(*)::int AS n FROM fabric_colors');
        colorId = await findOrCreateColor(client, companyId, c3.name || c3.code, c4.id === c3.id ? '' : (c4.code || c4.name || ''));
        createdColor = (await client.query('SELECT count(*)::int AS n FROM fabric_colors')).rows[0].n > before.rows[0].n;
      }
      let item = await findFabricItemByNameAndCode(client, companyId, itemName, itemCode); let createdItem = false;
      if (!item) {
        item = (await client.query<{ id: string; internal_code: string }>(
          `INSERT INTO fabric_items(company_id,name,internal_code,unit,fabric_type,yarn_category_id,is_active) VALUES($1,$2,$3,'kg','خيط',$4,true) RETURNING id, internal_code`, [companyId, itemName, itemCode, c2.id])).rows[0];
        createdItem = true;
      }
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { itemId: item.id, colorId, itemName, itemCode, created: { item: createdItem, color: createdColor } } });
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  });
};
