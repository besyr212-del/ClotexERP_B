import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { sendError } from '../middleware/errorHandler.js';
import { syncCategoryUpdateToMasterData } from '../services/syncCategoryToMasterData.js';
import { syncCategoriesFromMaterials } from '../services/fabricCategorySyncService.js';
import { checkCategoryNode } from '../services/fabricCategoryGuard.js';
import { ColorCodeError, assignColorCode } from '../services/colorCodeAssignmentService.js';
import { resolveNodeStages, stageForNewNode, visibleIdsForStage } from '../services/fabricCategoryStage.js';
import { operationalNodeSql } from '../utils/operationalNodeSql.js';
import { parseFabricStage } from '../utils/fabricStageResolve.js';
import { ROLL_BARCODE_AS_CODE, rollBarcodesAmong } from '../utils/rollBarcodeAsCode.js';
import { deleteCategoryNode } from '../services/fabricCategoryDeleteService.js';
import { acquireTaxonomyLock, checkCategoryActiveUsage } from '../services/taxonomyHistorySnapshot.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';

const categoryBody = z.object({
  name: z.string().optional(),
  code: z.string().optional(),
  parent_id: z.string().uuid().nullable().optional(),
});

/** التحقق: على الأقل حقل واحد من الاسم أو الكود مطلوب */
function validateAtLeastOneField(
  name: string | undefined,
  code: string | undefined,
): { valid: boolean; error?: string } {
  if ((!name || name.trim() === '') && (!code || code.trim() === '')) {
    return { valid: false, error: 'يجب إدخال الاسم أو الكود على الأقل' };
  }
  return { valid: true };
}

type DbCategory = {
  fabric_stage?: string | null;
  id: string;
  parent_id: string | null;
  code: string;
  name: string;
  is_active: boolean;
  children?: DbCategory[];
};

function buildTree(rows: DbCategory[]): DbCategory[] {
  const map = new Map<string, DbCategory>();
  rows.forEach((r) => map.set(r.id, { ...r, children: [] }));
  const roots: DbCategory[] = [];
  rows.forEach((r) => {
    const node = map.get(r.id)!;
    if (r.parent_id && map.has(r.parent_id)) {
      map.get(r.parent_id)!.children!.push(node);
    } else {
      roots.push(node);
    }
  });
  return roots;
}

/** عمق العقدة من الجذر: الجذر = 0، ثم 1، ثم 2، ثم 3 كحد أقصى لأربع مستويات */
async function categoryDepthFromRoot(
  pool: ReturnType<typeof getPool>,
  companyId: string,
  id: string,
): Promise<number> {
  let depth = 0;
  let cur: string | null = id;
  for (;;) {
    const { rows } = await pool.query(
      `SELECT parent_id FROM fabric_categories WHERE id=$1 AND company_id=$2`,
      [cur, companyId],
    ) as { rows: { parent_id: string | null }[] };
    if (!rows.length) return 0;
    const parentId: string | null = rows[0]!.parent_id;
    if (parentId === null) return depth;
    depth++;
    cur = parentId;
  }
}

function subtreeHeightFromFlat(flat: DbCategory[], rootId: string): number {
  const kids = flat.filter((c) => c.parent_id === rootId);
  if (!kids.length) return 0;
  return 1 + Math.max(...kids.map((k) => subtreeHeightFromFlat(flat, k.id)));
}

const norm = (value: string) => value.trim().toLowerCase();
const keyByParentName = (parentId: string | null, name: string) => `${parentId ?? 'root'}::${norm(name)}`;
const keyByParentCode = (parentId: string | null, code: string) => `${parentId ?? 'root'}::${norm(code)}`;
const safeText = (value: unknown) => String(value ?? '').trim();
const toCode = (value: string, fallback: string) => {
  const cleaned = value
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/[^A-Za-z0-9-]/g, '')
    .toUpperCase()
    .slice(0, 64);
  return cleaned || fallback;
};

const OPERATIONAL_NODE_SQL = operationalNodeSql('c');

export const fabricCategoryRoutes: FastifyPluginAsync = async (app) => {
  app.post('/sync-from-materials', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await syncCategoriesFromMaterials(client, companyId);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const parentIdRaw = q.parentId?.trim() || '';
    const stageQ = parseFabricStage(q.stage);
    const pool = getPool();
    const conditions = ['c.company_id=$1'];
    const params: unknown[] = [companyId];
    let p = 2;
    if (q.includeInactive !== '1') conditions.push(OPERATIONAL_NODE_SQL);
    if (search) {
      conditions.push(`(c.name ILIKE $${p} OR c.code ILIKE $${p})`);
      params.push(`%${search}%`);
      p++;
    }
    if (parentIdRaw === 'root') {
      conditions.push('c.parent_id IS NULL');
    } else if (parentIdRaw) {
      conditions.push(`c.parent_id = $${p}`);
      params.push(parentIdRaw);
      p++;
    }
    const rows = await pool.query<DbCategory>(
      `SELECT c.id,c.parent_id,c.code,c.name,c.is_active,c.fabric_stage FROM fabric_categories c
       WHERE ${conditions.join(' AND ')} ORDER BY c.name ASC`,
      params,
    );
    if (stageQ) {
      // فصل المرحلة تعريفي (وسم/وراثة/استدلال تعريف الخامة) لا بالأتواب: نحسبه على كل عقد الشركة ثم نرشّح النتيجة
      const all = (await pool.query<DbCategory>(
        `SELECT c.id,c.parent_id,c.code,c.name,c.is_active,c.fabric_stage FROM fabric_categories c
         WHERE c.company_id=$1 AND ${OPERATIONAL_NODE_SQL}`, [companyId])).rows;
      const visible = visibleIdsForStage(all, await resolveNodeStages(pool, companyId, all), stageQ);
      return reply.send({ ok: true, data: rows.rows.filter((r) => visible.has(r.id)) });
    }
    return reply.send({ ok: true, data: rows.rows });
  });

  app.get('/path/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const rows = await pool.query<DbCategory>(
      `WITH RECURSIVE ancestors AS (
         SELECT id, parent_id, code, name, is_active, 0 AS depth
         FROM fabric_categories
         WHERE id = $1 AND company_id = $2
         UNION ALL
         SELECT c.id, c.parent_id, c.code, c.name, c.is_active, ancestors.depth + 1
         FROM fabric_categories c
         INNER JOIN ancestors ON c.id = ancestors.parent_id
       )
       SELECT id, parent_id, code, name, is_active
       FROM ancestors
       ORDER BY depth DESC`,
      [id, companyId],
    );
    if (!rows.rows.length) return sendError(reply, 404, 'التصنيف غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: rows.rows });
  });

  /**
   * فهرس التصنيف الداخلي لشجرة التصنيفات (للتصفية بالموسم والنمط دون تغيير المستويات الأربعة): لكل عقدة اسم خامة (مستوى 1)
   * أو كود خامة (مستوى 2) الخامات (name+code) المطابقة وموسمها ونمطها. العقد تحت الكود ترث تصنيفه بالواجهة. فلتر الموسم/النمط
   * يُحسب هنا فتعود معرّفات العقد المقبولة، ولا شيء يُكتب.
   */
  app.get('/classification', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const season = ['SUMMER', 'WINTER', 'UNCLASSIFIED'].includes(q.season ?? '') ? q.season : '';
    const patternId = q.patternId === 'none' || /^[0-9a-f-]{36}$/i.test(q.patternId ?? '') ? q.patternId : '';
    const pool = getPool();
    const cats = (await pool.query<{ id: string; parent_id: string | null; code: string; name: string }>(
      `SELECT id,parent_id,code,name FROM fabric_categories WHERE company_id=$1`, [companyId])).rows;
    const items = (await pool.query<{ id: string; name: string; internal_code: string; supplier_code: string | null; design_code: string | null; season: string; pattern_id: string | null }>(
      `SELECT id,name,internal_code,supplier_code,design_code,season,pattern_id FROM fabric_items WHERE company_id=$1 AND ($2::text IS NULL OR fabric_stage=$2)`, [companyId, parseFabricStage(q.stage)])).rows;
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
    const byName = new Map<string, typeof items>();
    for (const it of items) { const k = norm(it.name); byName.set(k, [...(byName.get(k) ?? []), it]); }
    const byId = new Map(cats.map((c) => [c.id, c]));
    const info: Record<string, { itemIds: string[]; season: string | 'MIXED'; patternId: string | null | 'MIXED' }> = {};
    const summarize = (list: typeof items) => ({
      itemIds: list.map((x) => x.id),
      season: new Set(list.map((x) => x.season)).size === 1 ? list[0].season : 'MIXED',
      patternId: new Set(list.map((x) => x.pattern_id ?? '')).size === 1 ? (list[0].pattern_id ?? null) : 'MIXED',
    });
    for (const c of cats) {
      if (!c.parent_id) {
        const list = byName.get(norm(c.name)) ?? [];
        if (list.length) info[c.id] = summarize(list);
      } else {
        const parent = byId.get(c.parent_id);
        if (parent && !parent.parent_id) {
          const names = byName.get(norm(parent.name)) ?? [];
          const codes = [norm(c.name), norm(c.code)].filter(Boolean);
          const list = names.filter((x) => codes.some((cd) => cd === norm(x.internal_code) || cd === norm(x.supplier_code) || cd === norm(x.design_code)));
          if (list.length) info[c.id] = summarize(list);
        }
      }
    }
    const matches = (v: { season: string; patternId: string | null | 'MIXED' }) =>
      (!season || v.season === season) && (!patternId || (patternId === 'none' ? v.patternId === null : v.patternId === patternId));
    const filtered = !season && !patternId ? null : Object.entries(info).filter(([, v]) => matches(v)).map(([id]) => id);
    return reply.send({ ok: true, data: { info, matchedIds: filtered } });
  });

  app.get('/tree', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const stageQ = parseFabricStage((req.query as Record<string, string>).stage);
    const rows = await pool.query<DbCategory>(
      `SELECT c.id,c.parent_id,c.code,c.name,c.is_active,c.fabric_stage FROM fabric_categories c
       WHERE c.company_id=$1 AND ${OPERATIONAL_NODE_SQL} ORDER BY c.name ASC`,
      [companyId],
    );
    let nodes = rows.rows;
    if (stageQ) {
      // فصل تعريفي بالمرحلة (وسم/وراثة/استدلال من تعريف الخامة) — لا يعتمد على الأتواب أو الرصيد.
      const visible = visibleIdsForStage(nodes, await resolveNodeStages(pool, companyId, nodes), stageQ);
      nodes = nodes.filter((n) => visible.has(n.id));
    }
    return reply.send({ ok: true, data: buildTree(nodes) });
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `SELECT id,parent_id,code,name,is_active,created_at,updated_at
       FROM fabric_categories WHERE id=$1 AND company_id=$2`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'التصنيف غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: row.rows[0] });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = categoryBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();
    // التحقق: على الأقل حقل واحد من الاسم أو الكود مطلوب
    const fieldCheck = validateAtLeastOneField(d.name, d.code);
    if (!fieldCheck.valid) {
      return sendError(reply, 400, fieldCheck.error ?? 'حقل مطلوب', 'VALIDATION');
    }
    // Validate parent belongs to same company
    if (d.parent_id) {
      const pCheck = await pool.query(
        'SELECT id FROM fabric_categories WHERE id=$1 AND company_id=$2',
        [d.parent_id, companyId],
      );
      if (!pCheck.rows.length) return sendError(reply, 404, 'التصنيف الأصل غير موجود', 'NOT_FOUND');
      const parentDepth = await categoryDepthFromRoot(pool, companyId, d.parent_id);
      if (parentDepth >= 3) {
        return sendError(
          reply,
          400,
          'لا يمكن إضافة تفرع تحت «كود اللون» — الشجرة أربع مستويات فقط: اسم الخامة، كود الخامة، اللون، كود اللون.',
          'VALIDATION',
        );
      }
    }

    const parentDepthForDuplicate = d.parent_id
      ? await categoryDepthFromRoot(pool, companyId, d.parent_id)
      : -1;

    if (parentDepthForDuplicate === 0 && (await rollBarcodesAmong(pool, companyId, [d.name, d.code])).size) {
      return sendError(reply, 400, ROLL_BARCODE_AS_CODE, 'ROLL_BARCODE_AS_CODE');
    }

    // تكرار كود الخامة يُفحص داخل المرحلة نفسها في checkCategoryNode (نفس الدسان مسموح بين الخام والجاهز)
    const stage = await stageForNewNode(pool, companyId, d.parent_id ?? null, parseFabricStage((req.body as { fabric_stage?: unknown }).fabric_stage));
    const conflict = await checkCategoryNode(pool, companyId, { parentId: d.parent_id ?? null, name: d.name ?? d.code ?? '', code: d.code, stage });
    if (conflict && conflict.kind === 'LEGACY_COLOR_WITHOUT_CODE') {
      // لون موجود ومستعمل بلا كود تجاري: يُعطى الكود على اللون نفسه (لا لون جديد ولا مساس بالأتواب)، وتُنشأ عقدة الكود بالشجرة معاً
      const ids = (conflict.details.colorIds as string[] | undefined) ?? [];
      if (ids.length !== 1) {
        return reply.status(409).send({ ok: false, error: `يوجد أكثر من لون بنفس الاسم بلا كود (${ids.length}) — سمِّ كلاً منهما باسم مختلف (مثل «احمر 1» و«احمر 2») ثم أضف لكل منهما كوده`, code: 'AMBIGUOUS_LEGACY_COLOR', details: conflict.details });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const row = await client.query(
          `INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage)
           VALUES($1,$2,$3,$4,$5) RETURNING id,parent_id,code,name,is_active,fabric_stage,created_at`,
          [companyId, d.parent_id ?? null, d.code ?? '', d.name ?? '', stage],
        );
        const assigned = await assignColorCode(client, { companyId, userId: req.user!.sub ?? null, colorId: ids[0], code: d.code || d.name || '' });
        await client.query('COMMIT');
        return reply.status(201).send({ ok: true, data: row.rows[0], colorCodeAssigned: assigned });
      } catch (e) {
        await client.query('ROLLBACK');
        if (e instanceof ColorCodeError) return reply.status(e.code === 'NOT_FOUND' ? 404 : e.code === 'CONFLICT' ? 409 : 400).send({ ok: false, error: e.message, code: e.code });
        throw e;
      } finally { client.release(); }
    }
    if (conflict) return reply.status(409).send({ ok: false, error: conflict.message, code: conflict.kind, details: conflict.details });

    try {
      // الفرع يرث مرحلة أصله؛ الجذر يأخذ المرحلة المطلوبة (أو NULL = مشترك)
      const row = await pool.query(
        `INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage)
         VALUES($1,$2,$3,$4,$5) RETURNING id,parent_id,code,name,is_active,fabric_stage,created_at`,
        [companyId, d.parent_id ?? null, d.code ?? '', d.name ?? '', stage],
      );
      return reply.status(201).send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      throw e;
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const parsed = categoryBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    // Prevent self-reference
    if (d.parent_id === id) return sendError(reply, 400, 'لا يمكن أن يكون التصنيف أصلاً لنفسه', 'VALIDATION');
    const pool = getPool();
    if (d.parent_id) {
      const pCheck = await pool.query(
        'SELECT id FROM fabric_categories WHERE id=$1 AND company_id=$2',
        [d.parent_id, companyId],
      );
      if (!pCheck.rows.length) return sendError(reply, 404, 'التصنيف الأصل غير موجود', 'NOT_FOUND');
      const parentDepth = await categoryDepthFromRoot(pool, companyId, d.parent_id);
      const below = subtreeHeightFromFlat(
        (await pool.query<DbCategory>(
          `SELECT id,parent_id,code,name,is_active FROM fabric_categories WHERE company_id=$1`,
          [companyId],
        )).rows,
        id,
      );
      if (parentDepth + 1 + below > 3) {
        return sendError(
          reply,
          400,
          'نقل التصنيف يتجاوز أربع مستويات (اسم الخامة → كود الخامة → اللون → كود اللون). اختر أصلاً أعلى في الشجرة أو أزل التفرعات السفلى.',
          'VALIDATION',
        );
      }
    }

    const parentDepthForDuplicate = d.parent_id
      ? await categoryDepthFromRoot(pool, companyId, d.parent_id)
      : -1;

    // Check duplicate material codes only under material-name nodes.
    if (parentDepthForDuplicate === 0 && d.parent_id && d.code && d.code.trim() !== '') {
      const parentCheck = await pool.query(
        `SELECT id FROM fabric_categories WHERE company_id = $1 AND parent_id = $2 AND code = $3 AND id != $4 LIMIT 1`,
        [companyId, d.parent_id, d.code.trim(), id],
      );
      if (parentCheck.rows.length) {
        return sendError(reply, 409, 'كود الخامة موجود مسبقاً ضمن اسم الخامة نفسه', 'DUPLICATE');
      }
    }

    // قيمة قديمة باقية كما هي لا تمنع الحفظ؛ يُرفض إدخال باركود جديد فقط
    if (parentDepthForDuplicate === 0) {
      const barcodes = await rollBarcodesAmong(pool, companyId, [d.name, d.code]);
      if (barcodes.size) {
        const current = (await pool.query<DbCategory>('SELECT name,code FROM fabric_categories WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
        const kept = new Set([current?.name?.trim(), current?.code?.trim()]);
        if ([...barcodes].some((b) => !kept.has(b))) return sendError(reply, 400, ROLL_BARCODE_AS_CODE, 'ROLL_BARCODE_AS_CODE');
      }
    }

    const conflict = await checkCategoryNode(pool, companyId, { parentId: d.parent_id ?? null, name: d.name ?? d.code ?? '', code: d.code, excludeId: id });
    if (conflict) return reply.status(409).send({ ok: false, error: conflict.message, code: conflict.kind, details: conflict.details });

    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const beforeRes = await client.query<{ id: string; parent_id: string | null; code: string; name: string }>(
          `SELECT id, parent_id, code, name FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE`,
          [id, companyId],
        );
        if (!beforeRes.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, 'التصنيف غير موجود', 'NOT_FOUND');
        }
        const before = beforeRes.rows[0]!;

        const row = await client.query(
          `UPDATE fabric_categories SET name=$3,code=$4,parent_id=$5,updated_at=now()
           WHERE id=$1 AND company_id=$2
           RETURNING id,parent_id,code,name,is_active,updated_at`,
          [id, companyId, d.name ?? '', d.code ?? '', d.parent_id ?? null],
        );

        const after = {
          id: row.rows[0]!.id as string,
          parent_id: row.rows[0]!.parent_id as string | null,
          code: row.rows[0]!.code as string,
          name: row.rows[0]!.name as string,
        };

        const rawBody = (req.body ?? {}) as { regenerateBarcode?: boolean; targetItemIds?: string[]; targetCartelaIds?: string[]; updateStock?: boolean; updateCartelas?: boolean };
        const regen = rawBody.regenerateBarcode === true;
        if (regen && !canTaxonomy(req.user, 'approve_bulk')) {
          await client.query('ROLLBACK').catch(() => undefined);
          return sendError(reply, 403, 'إعادة توليد الباركود تتطلب صلاحية مستقلة وموافقة صريحة', 'FORBIDDEN');
        }
        const syncResult = await syncCategoryUpdateToMasterData(client, companyId, before, after, {
          preserveBarcodes: !regen,
          targetItemIds: Array.isArray(rawBody.targetItemIds) ? rawBody.targetItemIds : undefined,
          targetCartelaIds: Array.isArray(rawBody.targetCartelaIds) ? rawBody.targetCartelaIds : undefined,
          updateStock: rawBody.updateStock,
          updateCartelas: rawBody.updateCartelas,
          userId: req.user!.sub ?? null,
        });
        await client.query('COMMIT');
        return reply.send({ ok: true, data: { ...row.rows[0], sync: syncResult } });
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        const x = e as { code?: string; message?: string };
        if (x.code === 'CONFLICT' || x.code === '23505' || x.code === 'P0001') return sendError(reply, 409, x.message || 'تعارض تصنيف', 'CONFLICT');
        if (x.code === 'VALIDATION') return sendError(reply, 400, x.message || ArabicErrors.validation, 'VALIDATION');
        throw e;
      } finally {
        client.release();
      }
    } catch (e: unknown) {
      throw e;
    }
  });

  // إزالة عقدة بلا ارتباطات (لقطة قابلة للاستعادة + سجل تدقيق). صلاحية taxonomy.delete صريحة (المدير دائماً).
  app.delete('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    if (!canTaxonomy(req.user, 'delete')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const p = z.object({ id: z.string().uuid() }).safeParse(req.params);
    const q = z.object({ reason: z.string().trim().min(3).max(500), confirmSubtree: z.string().optional() }).safeParse(req.query);
    if (!p.success || !q.success) return sendError(reply, 400, 'سبب الحذف مطلوب', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await deleteCategoryNode(client, { companyId, userId: sub, id: p.data.id, reason: q.data.reason, confirmSubtree: q.data.confirmSubtree === '1' });
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      const x = e as { code?: string; message?: string };
      if (x.code === 'NOT_FOUND') return sendError(reply, 404, x.message || 'غير موجود', 'NOT_FOUND');
      if (x.code === 'CONFLICT' || x.code === 'VALIDATION') return sendError(reply, x.code === 'CONFLICT' ? 409 : 400, x.message || 'غير صالح', x.code);
      throw e;
    } finally { client.release(); }
  });

  app.patch('/:id/toggle-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'delete')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await acquireTaxonomyLock(client, `cat|${companyId}|${id}`);
      const cur = await client.query<{ is_active: boolean }>('SELECT is_active FROM fabric_categories WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId]);
      if (!cur.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'التصنيف غير موجود', 'NOT_FOUND'); }
      if (cur.rows[0].is_active) {
        const usage = await checkCategoryActiveUsage(client, companyId, id, { activeRollsOnly: true });
        if (usage.used) {
          await client.query('ROLLBACK');
          return reply.status(409).send({ ok: false, error: `لا يمكن تعطيل التصنيف: ${usage.blockers.join('؛ ')}`, message: `لا يمكن تعطيل التصنيف: ${usage.blockers.join('؛ ')}`, code: 'CONFLICT', blockers: usage.blockers });
        }
      }
      const row = await client.query(
        `UPDATE fabric_categories SET is_active=NOT is_active,updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING id,is_active`,
        [id, companyId],
      );
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally { client.release(); }
  });
};
