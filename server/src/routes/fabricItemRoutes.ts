import { DUPLICATE_HINT, findItemDuplicate } from '../utils/taxonomyDuplicateGuard.js';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canSeeFinance } from '../middleware/auth.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { sendError } from '../middleware/errorHandler.js';
import { checkItemActiveUsage, snapshotHistoricalInvoiceLinesForItem } from '../services/taxonomyHistorySnapshot.js';
import { resolveEntryStage } from '../utils/fabricStageResolve.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import { ROLL_BARCODE_AS_CODE, rollBarcodesAmong } from '../utils/rollBarcodeAsCode.js';

const compositionLineBody = z.object({
  // عدد صحيح فقط — يطابق تماماً مخطط compositionLineSchema بمسارات الكارتيله
  // (cartelaRoutes.ts)، فالتركيب المحفوظ هنا يُسحَب لاحقاً مباشرة لكارتيله
  // أي فاريانت تالٍ لنفس الخامة، وأي كسر عشري يرفضه توليد الكارتيله هناك.
  percent: z.number().int().min(1).max(100),
  fiberTypeId: z.string().uuid().nullable().optional(),
  fiberName: z.string().min(1),
});

export const SEASONS = ['SUMMER', 'WINTER', 'UNCLASSIFIED'] as const;
const seasonEnum = z.enum(SEASONS);

const itemBody = z.object({
  // الموسم (داخلي): غير المُرسَل = لا تغيير على التحديث، و'غير مصنف' عند الإنشاء
  season: seasonEnum.optional(),
  // مرحلة القماش عند التعريف (خام/جاهز) + المستودع المرجعي لاقتراحها وتأكيد الاختلاف
  fabric_stage: z.enum(['RAW', 'FINISHED']).nullable().optional(),
  warehouse_id: z.string().uuid().nullable().optional(),
  confirm_stage_mismatch: z.boolean().optional(),
  // نمط القماش (داخلي): undefined = لا تغيير، null = غير مصنف
  pattern_id: z.string().uuid().nullable().optional(),
  name: z.string().min(1, 'الاسم مطلوب'),
  internal_code: z.string().min(1, 'الكود الداخلي مطلوب'),
  supplier_code: z.string().optional().default(''),
  fabric_type: z.string().optional().default(''),
  unit: z.string().default('meter'),
  notes: z.string().optional().default(''),
  category_id: z.string().uuid().nullable().optional(),
  supplier_id: z.string().uuid().nullable().optional(),
  // كود التصميم ورقم التصميم الحقيقيان — مستقلان عن internal_code، مصدر
  // ART CODE / DESIGN NO بالكارتيله المرتبطة بهذه الخامة. بلا default عمداً:
  // undefined (غير مُرسَل، كما بشاشة استلام البضاعة القديمة) = لا تغيير على
  // التحديث، تمييزاً عن '' المُرسَلة عمداً لمسح الحقل.
  design_code: z.string().optional(),
  design_no: z.string().optional(),
  // تركيب الخامة — يُحفَظ هنا مرة واحدة ويُسحَب تلقائياً لكل كارتيله لاحقة
  // لنفس الخامة. اختياري بالكامل (undefined = لا تغيير على الحقل الحالي).
  composition_lines: z.array(compositionLineBody).max(5).optional(),
});

function validateCompositionLines(lines: Array<{ percent: number; fiberName: string }>): string | null {
  if (lines.length === 0) return null;
  if (lines.length > 5) return 'الحد الأقصى 5 مكوّنات للخليط';
  const total = lines.reduce((sum, line) => sum + line.percent, 0);
  if (total !== 100) return `مجموع نسب التركيب ${total}% — يجب أن يكون 100% بالضبط`;
  return null;
}

import { getCartelaSpecsMatch } from '../services/cartelaHubService.js';

export const fabricItemRoutes: FastifyPluginAsync = async (app) => {
  app.get('/cartela-specs-match', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const data = await getCartelaSpecsMatch(getPool(), companyId, {
      artCode: q.artCode ?? null,
      designNo: q.designNo ?? null,
      itemId: q.itemId ?? null,
    });
    return reply.send({ ok: true, data });
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const status = q.status;
    const categoryId = q.categoryId;
    const supplierId = q.supplierId;
    const fabricType = q.fabricType?.trim() || '';
    const unit = q.unit?.trim() || '';
    const season = (SEASONS as readonly string[]).includes(q.season ?? '') ? q.season : '';
    const patternId = q.patternId === 'none' || /^[0-9a-f-]{36}$/i.test(q.patternId ?? '') ? q.patternId : '';
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['fi.company_id=$1'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (search) {
      conditions.push(`(fi.name ILIKE $${p} OR fi.internal_code ILIKE $${p} OR fi.supplier_code ILIKE $${p})`);
      params.push(`%${search}%`); p++;
    }
    if (status === 'active') conditions.push('fi.is_active=true');
    else if (status === 'inactive') conditions.push('fi.is_active=false');
    if (categoryId) { conditions.push(`fi.category_id=$${p}`); params.push(categoryId); p++; }
    if (supplierId) { conditions.push(`fi.supplier_id=$${p}`); params.push(supplierId); p++; }
    if (fabricType) { conditions.push(`fi.fabric_type ILIKE $${p}`); params.push(`%${fabricType}%`); p++; }
    if (unit) { conditions.push(`fi.unit=$${p}`); params.push(unit); p++; }
    if (season) { conditions.push(`fi.season=$${p}`); params.push(season); p++; }
    // فصل المرحلة تعريفي: خام يرى الخام فقط وجاهز يرى الجاهز فقط (stage=RAW|FINISHED)
    // الخامة غير الموسومة بمرحلة تظهر فقط إن لم يكن لها شقيق بالاسم والكود في المرحلة المطلوبة (فلا يتكرر الاسم)
    if (q.stage === 'RAW' || q.stage === 'FINISHED') {
      conditions.push(`(fi.fabric_stage=$${p} OR (fi.fabric_stage IS NULL AND NOT EXISTS (
        SELECT 1 FROM fabric_items s WHERE s.company_id=fi.company_id AND s.fabric_stage=$${p} AND lower(btrim(s.name))=lower(btrim(fi.name))
          AND lower(regexp_replace(btrim(coalesce(nullif(s.supplier_code,''),s.internal_code)),'-raw[0-9]*$','','i'))=lower(regexp_replace(btrim(coalesce(nullif(fi.supplier_code,''),fi.internal_code)),'-raw[0-9]*$','','i')))))`);
      params.push(q.stage); p++;
    }
    if (patternId === 'none') conditions.push('fi.pattern_id IS NULL');
    else if (patternId) { conditions.push(`fi.pattern_id=$${p}::uuid`); params.push(patternId); p++; }

    // inStock=1: الخامات التي لها أتواب متوفرة فعلاً بالمخزون فقط (تجنّب عرض أسماء فارغة في الاختيار)
    // cartelaWh=1 (شاشة الكارتيلات): الكارتيلة للجاهز — مخزون مستودعات الكارتيلات المربوطة فقط؛ وإن لم يُربط شيء فتُستبعد مستودعات الخام
    const cartelaWhScope = q.cartelaWh === '1'
      ? ` AND (CASE WHEN EXISTS (SELECT 1 FROM cartela_warehouses cw0 WHERE cw0.company_id=fi.company_id)
                   THEN fr.warehouse_id IN (SELECT cw.warehouse_id FROM cartela_warehouses cw WHERE cw.company_id=fi.company_id)
                   ELSE NOT EXISTS (SELECT 1 FROM warehouses w0 WHERE w0.id=fr.warehouse_id AND w0.fabric_stage='RAW') END)`
      : '';
    if (q.inStock === '1') conditions.push(`EXISTS (SELECT 1 FROM fabric_rolls fr WHERE fr.item_id=fi.id AND fr.company_id=fi.company_id AND fr.status IN ('AVAILABLE','RESERVED')${cartelaWhScope})`);
    const where = conditions.join(' AND ');
    const pool = getPool();
    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT fi.id,fi.internal_code,fi.supplier_code,fi.name,fi.fabric_type,fi.unit,fi.notes,
                fi.is_active,fi.category_id,fi.supplier_id,fi.design_code,fi.design_no,fi.season,fi.pattern_id,fp.name AS pattern_name,fi.fabric_stage,
                fc.name AS category_name, s.name AS supplier_name,
                fi.created_at,fi.updated_at
         FROM fabric_items fi
         LEFT JOIN fabric_patterns fp ON fp.id=fi.pattern_id
         LEFT JOIN fabric_categories fc ON fc.id=fi.category_id
         LEFT JOIN suppliers s ON s.id=fi.supplier_id
         WHERE ${where} ORDER BY fi.name ASC, fi.id LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM fabric_items fi WHERE ${where}`, params),
    ]);

    return reply.send({ ok: true, data: rows.rows, total: countRow.rows[0].total, page, pageSize });
  });

  /** إجماليات كل موسم بصورة منفصلة: خامات وأتواب (متاحة/محجوزة) وأمتار وكيلوغرامات؛ القيمة (بتكلفة الأتواب الرسمية) لمن يملك «عرض المالية» فقط. */
  app.get('/season-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const withValue = canSeeFinance(req.user, 'inventory.rolls');
    const r = await getPool().query(
      `SELECT fi.season, COUNT(DISTINCT fi.id)::int AS items,
              COUNT(fr.id)::int AS rolls,
              COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS meters,
              COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS kg
         FROM fabric_items fi
         LEFT JOIN fabric_rolls fr ON fr.item_id = fi.id AND fr.company_id = fi.company_id AND fr.status IN ('AVAILABLE','RESERVED')
        WHERE fi.company_id = $1 GROUP BY fi.season`, [companyId]);
    const values = withValue ? (await getPool().query(
      `SELECT fi.season, COALESCE(fr.currency_code,'USD') AS currency, ROUND(SUM(fr.length_m * fr.unit_cost),2)::numeric AS value
         FROM fabric_rolls fr JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
        WHERE fr.company_id = $1 AND fr.status IN ('AVAILABLE','RESERVED') AND fr.unit_cost > 0 AND fr.length_m > 0
        GROUP BY fi.season, COALESCE(fr.currency_code,'USD')`, [companyId])).rows : [];
    const data = SEASONS.map((season) => {
      const x = r.rows.find((y) => y.season === season);
      return {
        season, items: x?.items ?? 0, rolls: x?.rolls ?? 0, meters: Number(x?.meters ?? 0), kg: Number(x?.kg ?? 0),
        ...(withValue ? { value: values.filter((v) => v.season === season).map((v) => ({ currency: v.currency, amount: Number(v.value) })) } : {}),
      };
    });
    return reply.send({ ok: true, data });
  });

  /**
   * تصنيف فردي/جماعي لمحورين مستقلين: الموسم والنمط. الحقل غير المُرسَل لا يتغير (تعديل الموسم دون النمط والعكس)،
   * و patternId=null يعني «غير مصنف». لا حركات ولا قيود، ويُسجَّل في سجل التدقيق.
   */
  app.patch('/classify', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = z.object({
      ids: z.array(z.string().uuid()).min(1).max(2000),
      season: seasonEnum.optional(),
      patternId: z.string().uuid().nullable().optional(),
    }).safeParse(req.body);
    if (!parsed.success || (parsed.data.season === undefined && parsed.data.patternId === undefined)) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const { ids, season, patternId } = parsed.data;
    const pool = getPool();
    if (patternId) {
      const ok = await pool.query('SELECT 1 FROM fabric_patterns WHERE id=$1 AND company_id=$2', [patternId, companyId]);
      if (!ok.rows.length) return sendError(reply, 400, 'النمط غير موجود', 'VALIDATION');
    }
    const prev = await pool.query<{ season: string; pattern_id: string | null; n: string }>(
      `SELECT season, pattern_id, COUNT(*)::text AS n FROM fabric_items WHERE company_id=$1 AND id = ANY($2::uuid[]) GROUP BY season, pattern_id`, [companyId, ids]);
    const upd = await pool.query(
      `UPDATE fabric_items SET
          season = CASE WHEN $3::boolean THEN $4::text ELSE season END,
          pattern_id = CASE WHEN $5::boolean THEN $6::uuid ELSE pattern_id END,
          updated_at = now()
        WHERE company_id=$1 AND id = ANY($2::uuid[])
          AND (($3::boolean AND season <> $4::text) OR ($5::boolean AND pattern_id IS DISTINCT FROM $6::uuid))`,
      [companyId, ids, season !== undefined, season ?? null, patternId !== undefined, patternId ?? null]);
    await pool.query(
      `INSERT INTO audit_logs(company_id,user_id,action,entity_type,details) VALUES($1,$2,'FABRIC_CLASSIFICATION_SET','fabric_item',$3::jsonb)`,
      [companyId, userId, JSON.stringify({ season: season ?? '(unchanged)', patternId: patternId === undefined ? '(unchanged)' : patternId, requested: ids.length, changed: upd.rowCount, previous: prev.rows })]);
    return reply.send({ ok: true, data: { changed: upd.rowCount ?? 0, requested: ids.length } });
  });

  /**
   * إجماليات بحسب الفلاتر (موسم و/أو نمط) مع تقسيم لكل موسم ولكل نمط: خامات/أكواد، أتواب، أمتار، كيلوغرامات منفصلة.
   * القيمة بتكلفة الأتواب الرسمية فقط (لا التكلفة الإدارية) ولمن يملك «عرض المالية» على الأتواب، مفصولة بالعملة.
   */
  app.get('/classification-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const withValue = canSeeFinance(req.user, 'inventory.rolls');
    const season = (SEASONS as readonly string[]).includes(q.season ?? '') ? q.season : '';
    const patternId = q.patternId === 'none' || /^[0-9a-f-]{36}$/i.test(q.patternId ?? '') ? q.patternId : '';
    const params: unknown[] = [companyId];
    let where = 'fi.company_id = $1';
    if (season) { params.push(season); where += ` AND fi.season = $${params.length}`; }
    if (patternId === 'none') where += ' AND fi.pattern_id IS NULL';
    else if (patternId) { params.push(patternId); where += ` AND fi.pattern_id = $${params.length}::uuid`; }
    const pool = getPool();
    const agg = async (key: 'fi.season' | 'fi.pattern_id') => (await pool.query(
      `SELECT ${key}::text AS k, COUNT(DISTINCT fi.id)::int AS items, COUNT(fr.id)::int AS rolls,
              COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS meters,
              COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS kg
         FROM fabric_items fi
         LEFT JOIN fabric_rolls fr ON fr.item_id = fi.id AND fr.company_id = fi.company_id AND fr.status IN ('AVAILABLE','RESERVED')
        WHERE ${where} GROUP BY 1`, params)).rows;
    const vals = async (key: 'fi.season' | 'fi.pattern_id') => withValue ? (await pool.query(
      `SELECT ${key}::text AS k, COALESCE(fr.currency_code,'USD') AS currency, ROUND(SUM(fr.length_m * fr.unit_cost),2)::numeric AS value
         FROM fabric_rolls fr JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
        WHERE ${where} AND fr.status IN ('AVAILABLE','RESERVED') AND fr.unit_cost > 0 AND fr.length_m > 0
        GROUP BY 1, 2`, params)).rows : [];
    const shape = (rows: Array<Record<string, unknown>>, v: Array<Record<string, unknown>>) => rows.map((x) => ({
      key: x.k, items: x.items, rolls: x.rolls, meters: Number(x.meters), kg: Number(x.kg),
      ...(withValue ? { value: v.filter((y) => y.k === x.k).map((y) => ({ currency: y.currency, amount: Number(y.value) })) } : {}),
    }));
    const [bs, vs, bp, vp, pats] = await Promise.all([agg('fi.season'), vals('fi.season'), agg('fi.pattern_id'), vals('fi.pattern_id'),
      pool.query('SELECT id, name FROM fabric_patterns WHERE company_id=$1', [companyId])]);
    const pname = new Map(pats.rows.map((r) => [r.id as string, r.name as string]));
    return reply.send({ ok: true, data: {
      bySeason: shape(bs, vs),
      byPattern: shape(bp, vp).map((x) => ({ ...x, name: x.key ? pname.get(x.key as string) ?? '—' : 'غير مصنف' })),
    } });
  });

  /** موسم الخامات الموجودة مسبقاً لأزواج (اسم، كود) من ملف الاستيراد — للعرض فقط بمعاينة الاستيراد (لا كتابة). */
  app.post('/season-lookup', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = z.object({ items: z.array(z.object({ name: z.string().max(200), code: z.string().max(64).optional().default('') })).max(5000) }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const found: Array<{ name: string; code: string; season: string | null; patternId: string | null }> = [];
    const pool = getPool();
    for (const it of parsed.data.items) {
      const name = it.name.trim();
      const code = it.code.trim();
      if (!name) continue;
      const r = await pool.query<{ season: string; pattern_id: string | null }>(
        code
          ? `SELECT season, pattern_id FROM fabric_items WHERE company_id=$1 AND lower(btrim(name))=lower(btrim($2))
               AND (lower(btrim(internal_code))=lower(btrim($3)) OR lower(btrim(coalesce(supplier_code,'')))=lower(btrim($3))) LIMIT 1`
          : `SELECT season, pattern_id FROM fabric_items WHERE company_id=$1 AND lower(btrim(name))=lower(btrim($2)) ORDER BY created_at LIMIT 1`,
        code ? [companyId, name, code] : [companyId, name]);
      found.push({ name, code, season: r.rows[0]?.season ?? null, patternId: r.rows[0]?.pattern_id ?? null });
    }
    return reply.send({ ok: true, data: found });
  });

  /** تصنيف فردي/جماعي: لا يمسّ إلا عمود الموسم (بلا حركات أو قيود)، ويُسجَّل في سجل التدقيق. */
  app.patch('/season', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(2000), season: seasonEnum }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { ids, season } = parsed.data;
    const pool = getPool();
    const prev = await pool.query<{ season: string; n: string }>(
      `SELECT season, COUNT(*)::text AS n FROM fabric_items WHERE company_id=$1 AND id = ANY($2::uuid[]) GROUP BY season`, [companyId, ids]);
    const upd = await pool.query(
      `UPDATE fabric_items SET season=$3, updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[]) AND season <> $3`, [companyId, ids, season]);
    await pool.query(
      `INSERT INTO audit_logs(company_id,user_id,action,entity_type,details) VALUES($1,$2,'FABRIC_SEASON_SET','fabric_item',$3::jsonb)`,
      [companyId, userId, JSON.stringify({ season, requested: ids.length, changed: upd.rowCount, previous: prev.rows })]);
    return reply.send({ ok: true, data: { changed: upd.rowCount ?? 0, requested: ids.length } });
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `SELECT fi.id,fi.internal_code,fi.supplier_code,fi.name,fi.fabric_type,fi.unit,fi.notes,
              fi.is_active,fi.category_id,fi.supplier_id,fi.design_code,fi.design_no,fi.season,fi.pattern_id,
              fc.name AS category_name, s.name AS supplier_name,
              fi.composition_lines, fi.care_symbols,
              fi.width_value, fi.width_unit, fi.width_tolerance_enabled, fi.width_tolerance_percent,
              fi.weight_value, fi.weight_unit, fi.weight_tolerance_enabled, fi.weight_tolerance_percent,
              fi.created_at,fi.updated_at
       FROM fabric_items fi
       LEFT JOIN fabric_categories fc ON fc.id=fi.category_id
       LEFT JOIN suppliers s ON s.id=fi.supplier_id
       WHERE fi.id=$1 AND fi.company_id=$2`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
    return reply.send({ ok: true, data: row.rows[0] });
  });

  /** ألوان الخامة للاستعلام: كل لون عُرف لها (فاريانت أو توب سابق) ولو نفد، مع الموقوف بالفحص الذي لا يدخل المتاح. */
  app.get('/:id/inquiry-colors', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const item = await pool.query('SELECT id FROM fabric_items WHERE id=$1 AND company_id=$2', [id, companyId]);
    if (!item.rows.length) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
    const rows = await pool.query(
      `WITH held AS (
         SELECT fr.color_id, COUNT(*)::int AS rolls,
                SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END) AS meters,
                SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, fr.length_m) ELSE 0 END) AS kg
           FROM fabric_rolls fr
          WHERE fr.company_id=$1 AND fr.item_id=$2 AND fr.status IN ('AVAILABLE','RESERVED')
            AND ($3::uuid[] IS NULL OR fr.warehouse_id = ANY($3::uuid[]))
            AND (fr.inspection_hold_ref IS NOT NULL
              OR COALESCE(fr.inspection_disposition,'') IN ('SCRAP_PENDING','SCRAPPED','DEFECTIVE','REWORK','PENDING_DECISION')
              OR EXISTS (SELECT 1 FROM external_job_return_lines q WHERE q.result_roll_id=fr.id AND q.company_id=fr.company_id AND q.defective AND q.resolution IS NULL))
          GROUP BY fr.color_id
       ), known AS (
         SELECT color_id FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND is_active
         UNION SELECT color_id FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND status<>'INACTIVE'
       )
       SELECT k.color_id, COALESCE(fc.name_ar,'') AS name_ar, COALESCE(fc.name_tr,'') AS name_tr, COALESCE(fc.color_code,'') AS color_code,
              COALESCE(h.rolls,0) AS held_rolls, COALESCE(h.meters,0)::float8 AS held_meters, COALESCE(h.kg,0)::float8 AS held_kg
         FROM known k
         LEFT JOIN fabric_colors fc ON fc.id=k.color_id AND fc.company_id=$1
         LEFT JOIN held h ON h.color_id IS NOT DISTINCT FROM k.color_id
        WHERE k.color_id IS NULL OR fc.is_active OR h.rolls > 0`,
      [companyId, id, warehouseIds ?? null],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  // ألوان الخامة الفعلية — اتحاد الفاريانتات المسجّلة مع الألوان الموجودة
  // فعلياً على أتواب المستودع (حتى لو لم تُسجَّل كفاريانت بعد). مصدر موحّد
  // لشاشة الكارتيله بدل الاعتماد حصراً على fabric_item_variants.
  app.get('/:id/colors', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const item = await pool.query(`SELECT id FROM fabric_items WHERE id=$1 AND company_id=$2`, [id, companyId]);
    if (!item.rows.length) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');

    const rows = await pool.query(
      `WITH roll_colors AS (
         SELECT color_id,
                COUNT(*)::int AS roll_count,
                COALESCE(SUM(CASE WHEN entry_basis='WEIGHT' THEN 0 ELSE length_m END),0) AS total_meters,
                (ARRAY_AGG(variant_id) FILTER (WHERE variant_id IS NOT NULL))[1] AS roll_variant_id
           FROM fabric_rolls
          WHERE company_id = $1 AND item_id = $2 AND color_id IS NOT NULL
            AND status IN ('AVAILABLE', 'RESERVED')
            AND length_m > 0
            AND inspection_hold_ref IS NULL
            AND COALESCE(inspection_disposition, 'GOOD') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')
          GROUP BY color_id
       )
       SELECT fc.id AS color_id, fc.name_ar, fc.name_tr, fc.color_code, fc.hex_color,
              COALESCE(rc.roll_count, 0)::int AS roll_count,
              COALESCE(rc.total_meters, 0) AS total_meters,
              COALESCE(fiv.id, rc.roll_variant_id) AS variant_id,
              fiv.variant_code
         FROM fabric_colors fc
         LEFT JOIN roll_colors rc ON rc.color_id = fc.id
         LEFT JOIN fabric_item_variants fiv
                ON fiv.item_id = $2 AND fiv.company_id = $1 AND fiv.color_id = fc.id
        WHERE fc.is_active
          AND fc.id IN (
                SELECT color_id FROM roll_colors
                UNION
                SELECT color_id FROM fabric_item_variants WHERE item_id = $2 AND company_id = $1 AND is_active
              )
        ORDER BY fc.name_ar ASC`,
      [companyId, id],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = itemBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    if (d.composition_lines) {
      const compositionError = validateCompositionLines(d.composition_lines);
      if (compositionError) return sendError(reply, 400, compositionError, 'VALIDATION');
    }
    const pool = getPool();
    const { stage } = await resolveEntryStage(pool, companyId, {
      warehouseId: d.warehouse_id ?? null,
      requested: d.fabric_stage ?? null,
      confirmMismatch: d.confirm_stage_mismatch === true && canTaxonomy(req.user, 'edit'),
    });
    if ((await rollBarcodesAmong(pool, companyId, [d.internal_code, d.supplier_code])).size) return sendError(reply, 400, ROLL_BARCODE_AS_CODE, 'ROLL_BARCODE_AS_CODE');
    const dupI = await findItemDuplicate(pool, companyId, null, d.name, d.supplier_code ?? '', stage);
    if (dupI) return reply.status(409).send({ ok: false, message: DUPLICATE_HINT, code: 'DUPLICATE_DEFINITION', duplicateId: dupI.id });
    try {
      const row = await pool.query(
        `INSERT INTO fabric_items(
           company_id,category_id,supplier_id,internal_code,supplier_code,name,fabric_type,unit,notes,
           design_code,design_no,composition_lines,season,pattern_id,fabric_stage
         )
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
         RETURNING id,internal_code,supplier_code,name,fabric_type,unit,notes,is_active,category_id,supplier_id,
                   design_code,design_no,season,pattern_id,created_at`,
        [companyId, d.category_id ?? null, d.supplier_id ?? null, d.internal_code,
         d.supplier_code, d.name, d.fabric_type, d.unit, d.notes,
         d.design_code ?? '', d.design_no ?? '', JSON.stringify(d.composition_lines ?? []), d.season ?? 'UNCLASSIFIED', d.pattern_id ?? null, stage],
      );
      return reply.status(201).send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'الكود الداخلي مستخدم مسبقاً', 'DUPLICATE');
      throw e;
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const parsed = itemBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    if (d.composition_lines) {
      const compositionError = validateCompositionLines(d.composition_lines);
      if (compositionError) return sendError(reply, 400, compositionError, 'VALIDATION');
    }
    const pool = getPool();
    const cur = (await pool.query('SELECT name, supplier_code FROM fabric_items WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
    const changed = !cur || cur.name !== d.name || (cur.supplier_code ?? '') !== (d.supplier_code ?? '');
    // كود قديم باقٍ كما هو لا يمنع الحفظ؛ يُرفض إدخال باركود جديد فقط
    if ((cur?.supplier_code ?? '').trim() !== d.supplier_code.trim() && (await rollBarcodesAmong(pool, companyId, [d.supplier_code])).size) return sendError(reply, 400, ROLL_BARCODE_AS_CODE, 'ROLL_BARCODE_AS_CODE');
    const dupI = changed ? await findItemDuplicate(pool, companyId, id, d.name, d.supplier_code ?? '') : null;
    if (dupI) return reply.status(409).send({ ok: false, message: DUPLICATE_HINT, code: 'DUPLICATE_DEFINITION', duplicateId: dupI.id });
    if (changed) await snapshotHistoricalInvoiceLinesForItem(pool, companyId, id);
    try {
      const row = await pool.query(
        `UPDATE fabric_items
         SET name=$3,supplier_code=$4,fabric_type=$5,unit=$6,notes=$7,
             category_id=$8,supplier_id=$9,
             design_code = CASE WHEN $10::boolean THEN $11 ELSE design_code END,
             design_no = CASE WHEN $12::boolean THEN $13 ELSE design_no END,
             composition_lines = CASE WHEN $14::boolean THEN $15::jsonb ELSE composition_lines END,
             season = COALESCE($16::text, season),
             pattern_id = CASE WHEN $17::boolean THEN $18::uuid ELSE pattern_id END,
             updated_at=now()
         WHERE id=$1 AND company_id=$2
         RETURNING id,internal_code,supplier_code,name,fabric_type,unit,notes,is_active,category_id,supplier_id,
                   design_code,design_no,season,pattern_id,updated_at`,
        [id, companyId, d.name, d.supplier_code, d.fabric_type, d.unit, d.notes,
         d.category_id ?? null, d.supplier_id ?? null,
         d.design_code !== undefined, d.design_code ?? '',
         d.design_no !== undefined, d.design_no ?? '',
         d.composition_lines !== undefined, JSON.stringify(d.composition_lines ?? []), d.season ?? null, d.pattern_id !== undefined, d.pattern_id ?? null],
      );
      if (!row.rows.length) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'الكود الداخلي مستخدم مسبقاً', 'DUPLICATE');
      throw e;
    }
  });

  app.patch('/:id/toggle-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'delete')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<{ is_active: boolean }>('SELECT is_active FROM fabric_items WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId]);
      if (!cur.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND'); }
      if (cur.rows[0].is_active) {
        const usage = await checkItemActiveUsage(client, companyId, id);
        if (usage.used) {
          await client.query('ROLLBACK');
          return reply.status(409).send({ ok: false, message: `لا يمكن تعطيل الخامة: ${usage.blockers.join('؛ ')}`, code: 'CONFLICT', blockers: usage.blockers });
        }
      }
      const row = await client.query(`UPDATE fabric_items SET is_active=NOT is_active,updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING id,is_active`, [id, companyId]);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally { client.release(); }
  });
};
