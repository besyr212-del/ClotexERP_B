import { findIssued, scanToken } from '../services/cartelaHistoryService.js';
import { registerCartelaRecovery } from './cartelaRecovery.js';
import { canManageCartela, registerLifecycle } from './cartelaLifecycle.js';
import type { PoolClient } from 'pg';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { sendError, globalErrorHandler } from '../middleware/errorHandler.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import { compareColorCodes, compareColorNames } from '../utils/colorCodeSort.js';
import { ReconcileError, approveReconcile, computeReconcile, reconcileLibrarySummary, resolveReconcile, rollsOfStockRow, undoReconcileAction } from '../services/cartelaStockReconcileService.js';
import { BulkColorError, applyBulkColorCorrection, loadBulkColorTable, loadBulkRowRolls, previewBulkColorCorrection } from '../services/cartelaBulkColorService.js';
import { CartelaDuplicateError, assertNoDuplicateCartela, translateIdentityDbError } from '../services/cartelaIdentityService.js';
import { allocateCartelaSerialNo, resolveCartelaSerialNo, validateManualCartelaSerialNo } from '../services/cartelaSerialService.js';
import { TreeColorError, addColorToTreeFromCartela, addTreeColorsToCartela, computeTreeColorSuggestions, convertCartelaToTree, linkCartelaToTree, previewConvertToTree, treeColorSummary } from '../services/cartelaTreeColorService.js';
import { SiblingError, cloneCartelaToSiblings, listSiblingColors } from '../services/cartelaSiblingService.js';
import { upsertFabricItemCartelaSpecs } from '../services/fabricItemCartelaSpecsService.js';
import { getCartelaPerformanceSummary, getCartelaQuickInquiry, getCartelaSpecsMatch } from '../services/cartelaHubService.js';
import { cleanCartelaDesignNo } from '../utils/cartelaDesignNo.js';
import { commercialItemCode, commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { listTaxonomyColors, resolveTaxonomyColorForCartela } from '../services/taxonomyColorSource.js';
import { ensureFabricVariantForColor } from '../services/fabricItemVariantLinkService.js';
import {
  allocateNextColorNo,
  allocateUniqueColorBarcode,
  buildColorBarcodeCode,
  mapCartelaColorRow,
  normalizeColorCode,

  lookupCartelaColorByScan,
  normalizeCartelaScanInput,
  validateColorCode,
} from '../services/cartelaColorService.js';

const VALID_CARE_SYMBOLS = new Set([
  'wash_30', 'wash_40', 'wash_60',
  'iron_low', 'iron_medium', 'iron_high',
  'no_bleach', 'no_tumble_dry', 'tumble_dry',
  'dry_clean_p', 'dry_clean_f', 'line_dry',
]);

const compositionLineSchema = z.object({
  percent: z.number().int().min(1).max(100),
  fiberTypeId: z.string().uuid().nullable().optional(),
  fiberName: z.string().min(1).max(80),
});

const cartelaBody = z.object({
  title: z.string().optional().default(''),
  artCode: z.string().optional().default(''),
  designNo: z.string().optional().default(''),
  colour: z.string().optional().default(''),
  widthValue: z.string().optional().default(''),
  widthUnit: z.string().optional().default('cm'),
  widthToleranceEnabled: z.boolean().optional().default(true),
  widthTolerancePercent: z.number().min(0).max(100).optional().default(3),
  weightValue: z.string().optional().default(''),
  weightUnit: z.string().optional().default('gr/m²'),
  weightToleranceEnabled: z.boolean().optional().default(true),
  weightTolerancePercent: z.number().min(0).max(100).optional().default(5),
  compositionLines: z.array(compositionLineSchema).max(5).optional().default([]),
  careSymbols: z.array(z.string()).optional().default([]),
  serialNo: z.string().optional().default(''),
  showLogo: z.boolean().optional().default(true),
  fontSizePt: z.number().min(4.5).max(11).optional().default(6.8),
  // ربط فعلي بخامة حقيقية (وفاريانتها/لونها عند وجوده) — بدل كود تصميم نصي.
  // اختياري لإبقاء الواجهة القديمة (كارتيله نصية حرة) تعمل بلا كسر.
  fabricItemId: z.string().uuid().optional().nullable(),
  fabricVariantId: z.string().uuid().optional().nullable(),
  // لون مختار من الأتواب الفعلية بالمستودع وقد لا يملك فاريانتاً مسجَّلاً
  // بعد — يُنشأ/يُربَط فاريانت حقيقي له تلقائياً عند الإنشاء (بدل fabricVariantId
  // المباشر، الذي يبقى صالحاً عندما يكون الفاريانت موجوداً مسبقاً بالفعل).
  fabricColorId: z.string().uuid().optional().nullable(),
  // نوع الكارتيلة الخارجية عند الإنشاء: TREE مرتبطة بالشجرة (تحتاج treeLevel2Id)، STANDALONE مستقلة بحتة
  externalKind: z.enum(['TREE', 'STANDALONE']).optional().nullable(),
  treeLevel2Id: z.string().uuid().optional().nullable(),
});

const fiberTypeBody = z.object({
  nameEn: z.string().min(1).max(80),
});

const colorBody = z.object({
  colorCode: z.string().min(1).max(20),
  nameAr: z.string().optional().default(''),
  nameTr: z.string().optional().default(''),
  notes: z.string().optional().nullable(),
  imageUrl: z.string().optional().nullable(),
  colorNo: z.number().int().positive().optional(),
  // ربط اختياري بلون حقيقي من كتالوج fabric_colors — يحل محل حقل رابط الصورة
  // بنموذج الإضافة/التعديل؛ النموذج الجديد لم يعد يرسل imageUrl، فتبقى
  // image_url فارغة للسجلات الجديدة تلقائياً (السجلات القديمة تبقى كما هي).
  fabricColorId: z.string().uuid().optional().nullable(),
});

/** رسالة خطأ تحقّق واضحة (الحقل + السبب) بدل رسالة عامة — تساعد على تشخيص
 * سبب رفض البيانات فوراً من الواجهة بدل "البيانات المرسلة غير صالحة" فقط. */
function describeValidationError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return ArabicErrors.validation;
  const path = issue.path.join('.') || '—';
  return `${ArabicErrors.validation} (${path}: ${issue.message})`;
}

function formatCompositionText(lines: Array<{ percent: number; fiberName: string }>): string {
  return [...lines]
    .filter((line) => line.percent > 0 && line.fiberName.trim())
    .sort((a, b) => b.percent - a.percent)
    .map((line) => `${line.percent}% ${line.fiberName.trim().toUpperCase()}`)
    .join('  ');
}

function validateCompositionLines(lines: Array<{ percent: number; fiberName: string }>): string | null {
  if (lines.length === 0) return null;
  if (lines.length > 5) return 'الحد الأقصى 5 مكوّنات للخليط';
  const total = lines.reduce((sum, line) => sum + line.percent, 0);
  if (total !== 100) return `مجموع النسب ${total}% — يجب أن يكون 100% بالضبط`;
  return null;
}

function normalizeCareSymbols(symbols: string[]): string[] {
  return [...new Set(symbols.filter((id) => VALID_CARE_SYMBOLS.has(id)))];
}

/**
 * مطابقة هوية الخامة المربوطة بالكارتيلة على الخادم: إن كان لكل من الكارتيلة والخامة كود دسان تجاري فيجب أن يتطابقا تماماً
 * (الاسم المتشابه وحده لا يكفي). يعيد نص الخطأ أو null.
 */
export function cartelaItemIdentityMismatch(item: { name: string; internal_code: string; supplier_code: string | null }, designNo: string | null | undefined): string | null {
  const cartelaCode = cleanCartelaDesignNo(designNo).trim().toLowerCase();
  const itemCode = commercialItemCode(item.internal_code, item.supplier_code).trim().toLowerCase();
  if (cartelaCode && itemCode && cartelaCode !== itemCode) {
    return `كود الدسان بالكارتيلة (${cleanCartelaDesignNo(designNo)}) لا يطابق كود دسان الخامة «${item.name}» (${commercialItemCode(item.internal_code, item.supplier_code)}) — اختر الخامة ذات الدسان نفسه`;
  }
  return null;
}

function mapCartelaRow(row: Record<string, unknown>) {
  return {
    id: row.id,
    title: row.title,
    art_code: row.art_code,
    design_no: row.design_no,
    colour: row.colour,
    width_value: row.width_value,
    width_unit: row.width_unit,
    width_tolerance_enabled: row.width_tolerance_enabled,
    width_tolerance_percent: row.width_tolerance_percent,
    weight_value: row.weight_value,
    weight_unit: row.weight_unit,
    weight_tolerance_enabled: row.weight_tolerance_enabled,
    weight_tolerance_percent: row.weight_tolerance_percent,
    composition: row.composition,
    composition_lines: row.composition_lines ?? [],
    care_symbols: row.care_symbols ?? [],
    lifecycle:row.lifecycle, lifecycle_reason:row.lifecycle_reason, replacement_id:row.replacement_id,
    serial_no: row.serial_no,
    show_logo: row.show_logo,
    font_size_pt: row.font_size_pt ?? 6.8,
    fabric_item_id: row.fabric_item_id ?? null,
    fabric_variant_id: row.fabric_variant_id ?? null,
    barcode_code: row.barcode_code ?? null,
    external_kind: row.external_kind ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseCartelaPayload(data: z.infer<typeof cartelaBody>) {
  const compositionLines = data.compositionLines.map((line) => ({
    percent: line.percent,
    fiberTypeId: line.fiberTypeId ?? null,
    fiberName: line.fiberName.trim(),
  }));
  const compositionError = validateCompositionLines(compositionLines);
  if (compositionError) {
    return { error: compositionError as string };
  }
  const serialError = validateManualCartelaSerialNo(data.serialNo);
  if (serialError) {
    return { error: serialError };
  }
  return {
    data: {
      ...data,
      compositionLines,
      compositionText: formatCompositionText(compositionLines),
      careSymbols: normalizeCareSymbols(data.careSymbols),
    },
  };
}

async function beginCartelaWrite(client: PoolClient, userId: string) {
  await client.query('BEGIN');
  await client.query("SELECT set_config('app.cartela_actor',$1,true)", [userId]);
}

function mapCartelaDbError(reply: FastifyReply, err: unknown): boolean {
  const code = (err as { code?: string }).code;
  if (code === '42P01' || code === '42703') {
    void sendError(
      reply,
      503,
      'جداول الكارتيله غير جاهزة على السيرفر. نفّذ: npm run server:migrate ثم pm2 restart clotexerp-server',
      'CARTELA_SCHEMA_MISSING',
    );
    return true;
  }
  return false;
}

export const cartelaRoutes: FastifyPluginAsync = async (app) => {
  // تكرار الكارتيلة الرئيسية (خامة+دسان): 409 برسالة ومعرّف الكارتيلة الأصلية لفتحها وإضافة الألوان إليها — من فحص التطبيق أو من حارس قاعدة البيانات.
  app.setErrorHandler(async (error, request, reply) => {
    const issue=error as {code?:string; message?:string};
    if(issue.message?.startsWith('CARTELA_')) return sendError(reply,409,'لا يمكن تغيير هوية صادرة أو تعديل كارتيلة غير فعالة أو تعطيل رقم معتمد','CARTELA_IMMUTABLE');
    const dup = error instanceof CartelaDuplicateError ? error : await translateIdentityDbError(getPool(), error).catch(() => null);
    if (dup) {
      return reply.status(409).send({ ok: false, message: dup.message, code: 'CARTELA_DUPLICATE', existing: dup.existing });
    }
    if(issue.code==='23505') return sendError(reply,409,'السيريال أو الباركود أو الكود مستخدم بالفعل','DUPLICATE');
    return globalErrorHandler(error as never, request, reply);
  });

  registerLifecycle(app);
  registerCartelaRecovery(app);
  app.addHook('preSerialization',async(req,reply,payload)=>{
    if(!req.routeOptions.url?.endsWith('/lookup') || reply.statusCode!==200) return payload;
    const data=(payload as {data?:{replacement_id?:string;serial_no:string;lifecycle:string;id:string;color?:{id:string}}}).data;
    if(!data?.replacement_id) return payload;
    const co=req.user!.companyId;
    const current=(await getPool().query("SELECT * FROM cartela_labels WHERE id=$1 AND company_id=$2 AND lifecycle='active'",[data.replacement_id,co])).rows[0];
    const color=data.color && (await getPool().query(`SELECT t.* FROM cartela_label_colors c
      JOIN cartela_label_colors t ON t.company_id=c.company_id AND t.id=c.replacement_color_id
      WHERE c.company_id=$1 AND c.id=$2 AND c.cartela_label_id=$3 AND t.cartela_label_id=$4`,[co,data.color.id,data.id,data.replacement_id])).rows[0];
    if(!current || (data.color && !color)) throw new Error('CARTELA_TARGET');
    return {ok:true,data:{...data,...mapCartelaRow(current),color:color?mapCartelaColorRow(color):undefined,
      original_serial:data.serial_no,original_id:data.id,original_lifecycle:data.lifecycle}};
  });
  app.get('/fiber-types', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    try {
      const rows = await getPool().query(
        `SELECT id, name_en, sort_order, created_at
           FROM cartela_fiber_types
          WHERE company_id = $1
          ORDER BY sort_order ASC, name_en ASC`,
        [companyId],
      );
      return reply.send({ ok: true, data: rows.rows });
    } catch (err) {
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    }
  });

  app.post('/fiber-types', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = fiberTypeBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const nameEn = parsed.data.nameEn.trim().toUpperCase();
    try {
      const row = await getPool().query(
        `INSERT INTO cartela_fiber_types (company_id, name_en)
         VALUES ($1, $2)
         RETURNING id, name_en, sort_order, created_at`,
        [companyId, nameEn],
      );
      return reply.status(201).send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      if (mapCartelaDbError(reply, e)) return reply;
      if ((e as { code?: string }).code === '23505') {
        return sendError(reply, 409, 'نوع الخامة موجود مسبقاً', 'DUPLICATE');
      }
      throw e;
    }
  });

  app.delete('/fiber-types/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const row = await getPool().query(
      `DELETE FROM cartela_fiber_types WHERE id = $1 AND company_id = $2 RETURNING id`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'نوع الخامة غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true });
  });

  /**
   * تنبيه الربط: كارتيلات خارجية (غير مربوطة بصنف) يطابق كود الصنف/اسمه فيها صنفاً موجوداً في المخزون —
   * يُنبَّه المستخدم لربطها بالصنف لسهولة المتابعة. قراءة فقط، لا تغيّر أي بيانات.
   */
  app.get('/link-suggestions', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const r = await getPool().query(
      `SELECT cl.id AS cartela_id, cl.title, cl.art_code, cl.design_no, cl.serial_no,
              fi.id AS item_id, fi.name AS item_name, ${commercialItemCodeSql('fi')} AS internal_code,
              (SELECT count(*)::int FROM fabric_rolls fr
                WHERE fr.company_id = fi.company_id AND fr.item_id = fi.id AND fr.status IN ('AVAILABLE','RESERVED')) AS rolls_in_stock,
              -- ألوان الصنف الفعّالة (شجرة التصنيف + المخزون) — هذا ما يهم عند الربط لا عدد الأتواب
              (SELECT count(*)::int FROM (
                 SELECT v.color_id FROM fabric_item_variants v WHERE v.company_id = fi.company_id AND v.item_id = fi.id AND v.is_active
                 UNION
                 SELECT r.color_id FROM fabric_rolls r WHERE r.company_id = fi.company_id AND r.item_id = fi.id AND r.color_id IS NOT NULL AND r.status IN ('AVAILABLE','RESERVED')
               ) x JOIN fabric_colors fc ON fc.id = x.color_id AND fc.is_active) AS colors_count,
              (SELECT count(DISTINCT r.color_id)::int FROM fabric_rolls r JOIN fabric_colors fc ON fc.id = r.color_id AND fc.is_active
                WHERE r.company_id = fi.company_id AND r.item_id = fi.id AND r.status IN ('AVAILABLE','RESERVED')) AS colors_in_stock
         FROM cartela_labels cl
         JOIN fabric_items fi ON fi.company_id = cl.company_id
          AND COALESCE(fi.is_active, true)
          AND COALESCE(fi.fabric_stage, 'FINISHED') <> 'RAW'
          -- مطابقة دقيقة: (اسم الخامة + كود الدسان التجاري) معاً. لا اقتراح بالاسم وحده أبداً.
          AND (
            (btrim(cl.design_no) <> '' AND lower(${commercialItemCodeSql('fi')}) = lower(btrim(cl.design_no)) AND lower(btrim(fi.name)) = lower(btrim(cl.art_code)))
            OR (btrim(cl.design_no) = '' AND ${commercialItemCodeSql('fi')} <> '' AND lower(${commercialItemCodeSql('fi')}) = lower(btrim(cl.art_code)))
          )
        WHERE cl.company_id = $1 AND cl.fabric_item_id IS NULL AND cl.external_kind IS DISTINCT FROM 'STANDALONE' AND btrim(cl.art_code) <> ''
        ORDER BY colors_count DESC, rolls_in_stock DESC, cl.updated_at DESC
        LIMIT 100`,
      [companyId],
    );
    // المرحلة 2: ألوان الشجرة الفعالة (حتى بلا مخزون) + كارتيلات خارجية لها خامة+دسان مطابقان بالشجرة وليس لهما صنف مخزون بعد
    const db = getPool();
    const rows = r.rows as Array<Record<string, unknown>>;
    const seen = new Set(rows.map((x) => String(x.cartela_id)));
    for (const row of rows) {
      const sug = await computeTreeColorSuggestions(db, companyId, String(row.cartela_id));
      if (sug.treeMatched) { row.tree_colors_count = sug.candidates.length; row.tree_colors_in_stock = sug.candidates.filter((c) => c.source === 'STOCK').length; }
    }
    const unlinked = await db.query(
      `SELECT id, title, art_code, design_no, serial_no FROM cartela_labels WHERE company_id = $1 AND fabric_item_id IS NULL AND external_kind IS DISTINCT FROM 'STANDALONE' AND btrim(art_code) <> '' ORDER BY updated_at DESC LIMIT 200`, [companyId]);
    for (const c of unlinked.rows) {
      if (seen.has(String(c.id)) || rows.length >= 100) continue;
      const sug = await computeTreeColorSuggestions(db, companyId, String(c.id));
      if (!sug.treeMatched || (sug.candidates.length === 0 && sug.alreadyAdded === 0)) continue;
      rows.push({ cartela_id: c.id, title: c.title, art_code: c.art_code, design_no: c.design_no, serial_no: c.serial_no, item_id: '', item_name: sug.material, internal_code: sug.dsan, rolls_in_stock: 0,
        colors_count: sug.candidates.length, colors_in_stock: sug.candidates.filter((x) => x.source === 'STOCK').length,
        tree_colors_count: sug.candidates.length, tree_colors_in_stock: sug.candidates.filter((x) => x.source === 'STOCK').length });
    }
    return reply.send({ ok: true, data: rows });
  });

  // ───── مستودعات الكارتيلات (الجاهز): المستودعات المربوطة تُعتمد لفلترة الكارتيلات حسب متاح الصنف المربوط ─────
  app.get('/warehouses', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const r = await getPool().query(
      `SELECT w.id, w.name, (cw.warehouse_id IS NOT NULL) AS linked
         FROM warehouses w LEFT JOIN cartela_warehouses cw ON cw.warehouse_id = w.id AND cw.company_id = w.company_id
        WHERE w.company_id = $1 AND COALESCE(w.is_active, true) ORDER BY w.name`, [companyId]);
    return reply.send({ ok: true, data: r.rows });
  });

  app.put('/warehouses', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const p = z.object({ warehouseIds: z.array(z.string().uuid()).max(200) }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const valid = (await client.query<{ id: string }>(`SELECT id FROM warehouses WHERE company_id=$1 AND id = ANY($2::uuid[])`, [companyId, p.data.warehouseIds])).rows.map((x) => x.id);
      // استبدال المجموعة المربوطة (جدول ربط فقط؛ لا يمسّ مخزوناً ولا كارتيلات)
      await client.query(`DELETE FROM cartela_warehouses WHERE company_id=$1`, [companyId]);
      for (const id of valid) await client.query(`INSERT INTO cartela_warehouses(company_id, warehouse_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [companyId, id]);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { linked: valid.length } });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally { client.release(); }
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    // فلتر المستودعات: كارتيلات صنفها المربوط له متاح (متاح/محجوز) بهذه المستودعات؛ ويُعاد متاحه بها مع كل كارتيلة
    const whIds = (q.warehouseIds ?? '').split(',').map((x) => x.trim()).filter((x) => /^[0-9a-f-]{36}$/i.test(x));

    const conditions = ['cl.company_id = $1'];
    const params: unknown[] = [companyId];
    if (search) {
      params.push(`%${search}%`,scanToken(search));
      conditions.push(`(
        EXISTS (SELECT 1 FROM cartela_scan_candidates t WHERE t.company_id=cl.company_id AND t.token=cartela_token($3) AND t.label_id=cl.id)
        OR cl.barcode_code ILIKE $2 OR cl.title ILIKE $2 OR cl.art_code ILIKE $2 OR cl.design_no ILIKE $2 OR cl.serial_no ILIKE $2 OR cl.composition ILIKE $2
        OR EXISTS (
          SELECT 1 FROM cartela_label_colors c2
           WHERE c2.cartela_label_id = cl.id
             AND c2.company_id = cl.company_id
             AND (
               c2.barcode_code ILIKE $2 OR c2.color_code ILIKE $2
               OR c2.name_ar ILIKE $2 OR c2.name_tr ILIKE $2
             )
        )
        OR EXISTS (
          SELECT 1 FROM cartela_withdrawn_swatches w
           WHERE w.company_id = cl.company_id
             AND w.token = cartela_token($3)
             AND (w.snapshot->>'cartela_label_id') = cl.id::text
        )
      )`);
    }

    let whRollFilter = '';
    if (whIds.length) {
      params.push(whIds);
      const wp = `$${params.length}::uuid[]`;
      whRollFilter = ` AND fr.warehouse_id = ANY(${wp})`;
      conditions.push('COALESCE(st.total_rolls, 0) > 0');
    }

    try {
      if(q.status!=='all'){
        params.push(q.status || 'active');
        const filter='cl.lifecycle=$'+params.length;
        if(search && (!q.status || q.status==='active')){
          conditions.push(`(${filter} OR EXISTS (SELECT 1 FROM cartela_scan_candidates t
            WHERE t.company_id=cl.company_id AND t.token=cartela_token($3) AND t.label_id=cl.id)
            OR EXISTS (SELECT 1 FROM cartela_withdrawn_swatches w
              WHERE w.company_id=cl.company_id AND w.token=cartela_token($3) AND (w.snapshot->>'cartela_label_id')=cl.id::text))`);
        }else conditions.push(filter);
      }
      const rows = await getPool().query(
        `SELECT cl.id, cl.title, cl.art_code, cl.design_no, cl.colour, cl.serial_no, cl.show_logo, cl.lifecycle, cl.lifecycle_reason, cl.replacement_id,
                (SELECT r.serial_no FROM cartela_labels r WHERE r.id=cl.replacement_id AND r.company_id=cl.company_id) AS replacement_serial,
                cl.width_value, cl.width_unit, cl.width_tolerance_enabled, cl.width_tolerance_percent,
                cl.weight_value, cl.weight_unit, cl.weight_tolerance_enabled, cl.weight_tolerance_percent,
                cl.composition_lines, cl.care_symbols, cl.font_size_pt, cl.external_kind,
                cl.fabric_item_id, cl.fabric_variant_id, cl.barcode_code,
                cl.created_at, cl.updated_at,
                COALESCE(cc.cnt, 0)::int AS color_count,
                COALESCE(st.colors_in_stock, 0)::int AS colors_in_stock,
                (cl.fabric_item_id IS NOT NULL) AS linked,
                (cl.fabric_item_id IS NOT NULL AND COALESCE(st.total_rolls, 0) > 0) AS has_stock,
                COALESCE(st.avail_rolls, 0)::int AS stock_rolls,
                COALESCE(st.avail_meters, 0)::numeric AS stock_meters,
                COALESCE(st.avail_kg, 0)::numeric AS stock_kg,
                COALESCE(st.res_rolls, 0)::int AS reserved_rolls,
                COALESCE(st.res_meters, 0)::numeric AS reserved_meters,
                COALESCE(st.res_kg, 0)::numeric AS reserved_kg,
                (kc.tracked_qty IS NOT NULL) AS copies_tracked,
                CASE WHEN kc.tracked_qty IS NULL THEN NULL ELSE GREATEST(kc.tracked_qty - COALESCE(kc.held_cnt, 0), 0)::int END AS copies_available,
                COALESCE(kc.held_cnt, 0)::int AS copies_held
           FROM cartela_labels cl
           LEFT JOIN LATERAL (
             SELECT COUNT(*)::int AS total_rolls,
                    COUNT(*) FILTER (
                      WHERE fr.status = 'AVAILABLE'
                        AND NOT EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL)
                    )::int AS avail_rolls,
                    COUNT(*) FILTER (
                      WHERE fr.status = 'RESERVED'
                         OR EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL)
                    )::int AS res_rolls,
                    COALESCE(SUM(CASE
                      WHEN fr.entry_basis = 'WEIGHT' THEN 0
                      WHEN fr.status = 'AVAILABLE' AND NOT EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL) THEN fr.length_m
                      ELSE 0
                    END), 0) AS avail_meters,
                    COALESCE(SUM(CASE
                      WHEN fr.entry_basis = 'WEIGHT' THEN 0
                      WHEN fr.status = 'RESERVED' OR EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL) THEN fr.length_m
                      ELSE 0
                    END), 0) AS res_meters,
                    COALESCE(SUM(CASE
                      WHEN fr.entry_basis = 'WEIGHT' AND fr.status = 'AVAILABLE' AND NOT EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL) THEN COALESCE(fr.actual_weight_kg, fr.length_m, 0)
                      ELSE 0
                    END), 0) AS avail_kg,
                    COALESCE(SUM(CASE
                      WHEN fr.entry_basis = 'WEIGHT' AND (fr.status = 'RESERVED' OR EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL)) THEN COALESCE(fr.actual_weight_kg, fr.length_m, 0)
                      ELSE 0
                    END), 0) AS res_kg,
                    COUNT(DISTINCT fr.color_id) FILTER (
                      WHERE fr.color_id IS NOT NULL
                        AND fr.status = 'AVAILABLE'
                        AND NOT EXISTS (SELECT 1 FROM inventory_roll_reservations irr WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL)
                    )::int AS colors_in_stock
               FROM fabric_rolls fr
              WHERE cl.fabric_item_id IS NOT NULL
                AND fr.company_id = cl.company_id
                AND fr.item_id = cl.fabric_item_id
                AND fr.status IN ('AVAILABLE', 'RESERVED')
                AND fr.length_m > 0
                AND fr.inspection_hold_ref IS NULL
                AND COALESCE(fr.inspection_disposition, '') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')
                ${whRollFilter}
           ) st ON true
           LEFT JOIN LATERAL (
             SELECT COUNT(*)::int AS cnt
               FROM cartela_label_colors c
              WHERE c.cartela_label_id = cl.id AND c.company_id = cl.company_id
           ) cc ON true
           LEFT JOIN LATERAL (
             SELECT (SELECT SUM(lvl.quantity)::int FROM cartela_stock_levels lvl WHERE lvl.company_id = cl.company_id AND lvl.cartela_label_id = cl.id) AS tracked_qty,
                    (SELECT COUNT(*)::int FROM cartela_custody_lines l JOIN cartela_copies cp ON cp.id = l.copy_id AND cp.company_id = l.company_id
                      WHERE l.company_id = cl.company_id AND cp.cartela_label_id = cl.id AND l.returned_on IS NULL) AS held_cnt
           ) kc ON true
          WHERE ${conditions.join(' AND ')}
          ORDER BY cl.updated_at DESC
          ${search ? '' : 'LIMIT 5000'}`,
        params,
      );
      return reply.send({ ok: true, data: rows.rows });
    } catch (err) {
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    }
  });

  app.get('/specs-match', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const data = await getCartelaSpecsMatch(getPool(), companyId, {
      artCode: q.artCode ?? null,
      designNo: q.designNo ?? null,
      itemId: q.itemId ?? null,
    });
    return reply.send({ ok: true, data });
  });

  app.get('/performance', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const data = await getCartelaPerformanceSummary(getPool(), companyId);
    return reply.send({ ok: true, data });
  });

  app.get('/:id/quick-inquiry', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    const whIds = (q.warehouseIds ?? '').split(',').map((x) => x.trim()).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
    const data = await getCartelaQuickInquiry(getPool(), companyId, id, whIds);
    if (!data) return sendError(reply, 404, 'الكارتيلة غير موجودة', 'NOT_FOUND');
    return reply.send({ ok: true, data });
  });

  app.post('/generate', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = cartelaBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, describeValidationError(parsed.error), 'VALIDATION');
    const payload = parseCartelaPayload(parsed.data);
    if ('error' in payload && payload.error) {
      return sendError(reply, 400, payload.error, 'VALIDATION');
    }
    const d = payload.data!;

    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);

      let barcodeCode: string | null = null;
      let resolvedVariantId: string | null = d.fabricVariantId ?? null;

      if (d.fabricItemId) {
        const itemRow = await client.query(
          `SELECT id, name, internal_code, supplier_code FROM fabric_items WHERE id=$1 AND company_id=$2`,
          [d.fabricItemId, companyId],
        );
        if (!itemRow.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
        }
        const mismatch = cartelaItemIdentityMismatch(itemRow.rows[0], d.designNo);
        if (mismatch) {
          await client.query('ROLLBACK');
          return sendError(reply, 409, mismatch, 'ITEM_IDENTITY_MISMATCH');
        }

        if (d.fabricColorId) {
          // لون من الأتواب الفعلية بالمستودع — قد لا يملك فاريانتاً مسجَّلاً بعد؛
          // يُنشأ/يُحدَّد الفاريانت الحقيقي تلقائياً وتُربَط به أتوابه غير المرتبطة.
          const variant = await ensureFabricVariantForColor(client, companyId, d.fabricItemId, d.fabricColorId);
          resolvedVariantId = variant.id;
        } else if (d.fabricVariantId) {
          const variantRow = await client.query(
            `SELECT variant_code FROM fabric_item_variants WHERE id=$1 AND item_id=$2 AND company_id=$3`,
            [d.fabricVariantId, d.fabricItemId, companyId],
          );
          if (!variantRow.rows.length) {
            await client.query('ROLLBACK');
            return sendError(reply, 404, 'الفاريانت لا ينتمي لهذه الخامة', 'NOT_FOUND');
          }
        }

        if (resolvedVariantId) {
          const dup = await client.query(
            `SELECT id FROM cartela_labels WHERE fabric_variant_id=$1 AND company_id=$2`,
            [resolvedVariantId, companyId],
          );
          if (dup.rows.length) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, 'يوجد كارتيله مرتبطة بهذا اللون/الفاريانت مسبقاً', 'DUPLICATE');
          }
        }
      } else if (resolvedVariantId || d.fabricColorId) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'اللون/الفاريانت يتطلب اختيار الخامة أولاً', 'VALIDATION');
      }

      // كارتيلة رئيسية واحدة لكل (الفرع + الخامة + الدسان): مرتبطة أو خارجية؛ اختلاف اللون/المواصفات لا يبرر كارتيلة ثانية.
      await assertNoDuplicateCartela(client, companyId, { fabricItemId: d.fabricItemId ?? null, artCode: d.artCode.trim(), designNo: cleanCartelaDesignNo(d.designNo), fabricVariantId: resolvedVariantId }, null);

      const autoSerial = d.serialNo.trim() || await allocateCartelaSerialNo(client, companyId);
      const serialNo = resolveCartelaSerialNo(d.serialNo, autoSerial);

      if (resolvedVariantId) {
        const variantRow = await client.query<{ variant_code: string }>(
          `SELECT variant_code FROM fabric_item_variants WHERE id=$1 AND company_id=$2`,
          [resolvedVariantId, companyId],
        );
        barcodeCode = buildColorBarcodeCode(serialNo, variantRow.rows[0].variant_code);
      }

      const row = await client.query(
        `INSERT INTO cartela_labels (
           company_id, title, art_code, design_no, colour,
           width_value, width_unit, width_tolerance_enabled, width_tolerance_percent,
           weight_value, weight_unit, weight_tolerance_enabled, weight_tolerance_percent,
           composition, composition_lines, care_symbols, serial_no, show_logo, font_size_pt,
           fabric_item_id, fabric_variant_id, barcode_code,
           created_by_user_id, updated_by_user_id, external_kind
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17,$18,$19,$20,$21,$22,$23,$23,$24
         )
         RETURNING *`,
        [
          companyId,
          d.title.trim(),
          d.artCode.trim(),
          cleanCartelaDesignNo(d.designNo),
          d.colour.trim(),
          d.widthValue.trim(),
          d.widthUnit.trim(),
          d.widthToleranceEnabled,
          d.widthTolerancePercent,
          d.weightValue.trim(),
          d.weightUnit.trim(),
          d.weightToleranceEnabled,
          d.weightTolerancePercent,
          d.compositionText,
          JSON.stringify(d.compositionLines),
          JSON.stringify(d.careSymbols),
          serialNo,
          d.showLogo,
          d.fontSizePt,
          d.fabricItemId ?? null,
          resolvedVariantId,
          barcodeCode,
          userId,
          d.fabricItemId ? null : (d.externalKind ?? null),
        ],
      );

      // خارجية مرتبطة بالشجرة: ربط صريح بتصنيف مختار (خامة+دسان) داخل المعاملة نفسها؛ تعذّر الربط = لا تُنشأ الكارتيلة
      if (!d.fabricItemId && d.externalKind === 'TREE') {
        await linkCartelaToTree(client, companyId, row.rows[0].id as string, d.treeLevel2Id ?? null);
        row.rows[0] = (await client.query('SELECT * FROM cartela_labels WHERE id=$1 AND company_id=$2', [row.rows[0].id, companyId])).rows[0];
      }

      if (d.fabricItemId) {
        await upsertFabricItemCartelaSpecs(client, companyId, d.fabricItemId, {
          compositionLines: d.compositionLines,
          careSymbols: d.careSymbols,
          widthValue: d.widthValue.trim(),
          widthUnit: d.widthUnit.trim(),
          widthToleranceEnabled: d.widthToleranceEnabled,
          widthTolerancePercent: d.widthTolerancePercent,
          weightValue: d.weightValue.trim(),
          weightUnit: d.weightUnit.trim(),
          weightToleranceEnabled: d.weightToleranceEnabled,
          weightTolerancePercent: d.weightTolerancePercent,
        });
      }

      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: mapCartelaRow(row.rows[0]) });
    } catch (err) {
      await client.query('ROLLBACK');
      const code = (err as { code?: string }).code;
      if (err instanceof TreeColorError) return sendError(reply, err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400, err.message, err.code);
      if (code === 'CARTELA_AUTO_SERIAL_FULL') {
        return sendError(reply, 409, (err as Error).message, 'CARTELA_AUTO_SERIAL_FULL');
      }
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    } finally {
      client.release();
    }
  });

  const quickDraftBody = z.object({
    serialNo: z.string().optional().default(''),
    title: z.string().optional().default(''),
    artCode: z.string().optional().default(''),
    designNo: z.string().optional().default(''),
  });

  /** مسودة كارتيلا من باركود غير موجود — لإكمال التفاصيل لاحقاً من سجل الكارتيلات */
  app.post('/quick-draft', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = quickDraftBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const serial = d.serialNo.trim();
    const serialError = validateManualCartelaSerialNo(serial);
    if (serialError) return sendError(reply, 400, serialError, 'VALIDATION');

    try {
      if (serial) {
        const hits = await findIssued(getPool(), companyId, serial);
        if (hits.length) {
          if (hits.length !== 1 || hits[0].recovered || hits[0].label?.lifecycle !== 'active') {
            return sendError(reply, 409, 'الرقم محجوز أو مكرر تاريخياً', 'CARTELA_IMMUTABLE');
          }
          return reply.send({ ok: true, data: mapCartelaRow(hits[0].label) });
        }
      }

      const client = await getPool().connect();
      try {
        await beginCartelaWrite(client, req.user!.sub);
        const resolvedSerial = serial || (await allocateCartelaSerialNo(client, companyId));
        const title = d.title.trim() || d.artCode.trim() || resolvedSerial;
        const artCode = d.artCode.trim() || title;
        const designNo = cleanCartelaDesignNo(d.designNo);
        await assertNoDuplicateCartela(client, companyId, { artCode, designNo }, null);

        const row = await client.query(
          `INSERT INTO cartela_labels (
             company_id, title, art_code, design_no, colour,
             width_value, width_unit, width_tolerance_enabled, width_tolerance_percent,
             weight_value, weight_unit, weight_tolerance_enabled, weight_tolerance_percent,
             composition, composition_lines, care_symbols, serial_no, show_logo, font_size_pt,
             created_by_user_id, updated_by_user_id
           ) VALUES (
             $1,$2,$3,$4,'',
             '','cm',true,3,
             '','gr/m²',true,5,
             '', '[]'::jsonb, '[]'::jsonb, $5, true, 6.8,
             $6,$6
           )
           RETURNING *`,
          [companyId, title, artCode, designNo, resolvedSerial, userId],
        );
        await client.query('COMMIT');
        return reply.status(201).send({ ok: true, data: mapCartelaRow(row.rows[0]) });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      if (err instanceof CartelaDuplicateError) throw err;
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    }
  });

  app.get('/lookup', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const qObj = req.query as Record<string, string>;
    const barcodeOnly = String(qObj.barcode ?? '').trim();
    const colorCodeOnly = String(qObj.colorCode ?? '').trim();
    const serialFilter = String(qObj.serialNo ?? '').trim();
    const itemIdFilter = String(qObj.itemId ?? '').trim();
    const formatAmbiguousCandidate = (entry: {
      label?: Record<string, any> | null;
      color?: Record<string, any> | null;
      recovered?: string | null;
      color_count?: number | string | null;
      linked_item_name?: string | null;
      linked_item_code?: string | null;
      linked_item_stage?: string | null;
      recovered_at?: string | null;
    }) => {
      const lbl = entry.label ?? null;
      return {
        id: lbl?.id ?? undefined,
        serial_no: lbl?.serial_no ?? entry.recovered ?? '',
        title: lbl?.title ?? undefined,
        art_code: lbl?.art_code ?? undefined,
        design_no: lbl?.design_no ?? undefined,
        lifecycle: lbl?.lifecycle ?? undefined,
        lifecycle_reason: lbl?.lifecycle_reason ?? undefined,
        barcode: entry.color?.barcode_code ?? undefined,
        recovered: entry.recovered ?? undefined,
        color_count: Number(entry.color_count ?? 0),
        created_at: lbl?.created_at ?? entry.recovered_at ?? null,
        linked: Boolean(lbl?.fabric_item_id),
        fabric_item_id: lbl?.fabric_item_id ?? null,
        linked_item_name: entry.linked_item_name ?? null,
        linked_item_code: entry.linked_item_code ?? null,
        linked_item_stage: entry.linked_item_stage ?? null,
      };
    };
    const scanned=normalizeCartelaScanInput(barcodeOnly || qObj.scan || serialFilter || '');
    const issuedHits = scanned ? await findIssued(getPool(), companyId, scanned) : [];
    if(scanned){
      if(issuedHits.length>1){
        const matches=issuedHits.map(formatAmbiguousCandidate);
        return reply.status(409).send({ok:false,code:'CARTELA_AMBIGUOUS',
          message:'الرقم مكرر تاريخياً. اختر الكارتيلة أو امسح باركود لون فريداً',details:matches,data:matches});
      }
      if(issuedHits.length===1 && !issuedHits[0].label){
        return sendError(reply,409,'رقم تاريخي محجوز بانتظار اعتماد المطابقة','CARTELA_RESERVED');
      }
      if(issuedHits.length===1 && (!colorCodeOnly || barcodeOnly || qObj.scan)){
        const {label,color,recovered}=issuedHits[0];
        return {ok:true,data:{...mapCartelaRow(label),match_type:color?'color':'cartela',
          ...(barcodeOnly?{lookup_mode:'barcode'}:{}),...(color?{color:mapCartelaColorRow(color)}:{}),
          ...(recovered?{original_serial:recovered.split('-')[0],recovered_token:recovered,original_lifecycle:'historical'}:{})}};
      }
      const archived=(await getPool().query(`SELECT l.*,w.snapshot FROM cartela_withdrawn_swatches w
        JOIN cartela_labels l ON l.id=(w.snapshot->>'cartela_label_id')::uuid AND l.company_id=w.company_id
        WHERE w.company_id=$1 AND w.token=cartela_token($2)`,[companyId,scanned])).rows[0];
      if(archived) return {ok:true,data:{...mapCartelaRow(archived),match_type:'color',color:mapCartelaColorRow(archived.snapshot),
        color_archived:true,color_archive_reason:'باركود لون مؤرشف — غير قابل للاستخدام التشغيلي'}};
    }
    if (barcodeOnly) {
      const cHit = await lookupCartelaColorByScan(getPool(), companyId, barcodeOnly, { barcodeOnly: true });
      if (!cHit) return sendError(reply, 404, 'لا يوجد باركود مطابق تماماً', 'NOT_FOUND');
      return reply.send({ ok: true, data: { match_type: 'color', lookup_mode: 'barcode', ...mapCartelaRow(cHit.cartela), color: mapCartelaColorRow(cHit.color) } });
    }
    if (colorCodeOnly) {
      const nc = normalizeColorCode(colorCodeOnly);
      const params: unknown[] = [companyId, nc];
      let extra = '';
      if (serialFilter) {
        if (issuedHits.length === 1 && issuedHits[0].label) {
          params.push(issuedHits[0].label.id);
          extra += ` AND cl.id = $${params.length}`;
        } else {
          params.push(serialFilter);
          extra += ` AND cartela_token(cl.serial_no) = cartela_token($${params.length})`;
        }
      }
      if (itemIdFilter) { params.push(itemIdFilter); extra += ` AND cl.fabric_item_id = $${params.length}`; }
      const hits = await getPool().query<{
        cartela: Record<string, unknown>;
        color: Record<string, unknown>;
        color_count: number;
        linked_item_name: string | null;
        linked_item_code: string | null;
        linked_item_stage: string | null;
      }>(
        `SELECT to_jsonb(cl.*) AS cartela, to_jsonb(c.*) AS color,
                (SELECT count(*)::int FROM cartela_label_colors cc WHERE cc.company_id = cl.company_id AND cc.cartela_label_id = cl.id) AS color_count,
                fi.name AS linked_item_name,
                CASE WHEN fi.id IS NULL THEN NULL ELSE ${commercialItemCodeSql('fi')} END AS linked_item_code,
                fi.fabric_stage AS linked_item_stage
           FROM cartela_label_colors c
           JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
           LEFT JOIN fabric_items fi ON fi.company_id = cl.company_id AND fi.id = cl.fabric_item_id
          WHERE c.company_id = $1 AND upper(trim(c.color_code)) = $2${extra}
          ORDER BY cl.serial_no, c.sort_order, c.color_no LIMIT 50`,
        params,
      );
      if (!hits.rows.length) return sendError(reply, 404, 'لا يوجد لون مطابق لهذا الكود التجاري', 'NOT_FOUND');
      if (serialFilter) {
        const distinctLabels = new Map<string, typeof hits.rows[number]>();
        for (const h of hits.rows) {
          const cid = String(h.cartela.id ?? '');
          if (!distinctLabels.has(cid)) distinctLabels.set(cid, h);
        }
        if (distinctLabels.size > 1) {
          const matches = [...distinctLabels.values()].map((h) =>
            formatAmbiguousCandidate({
              label: h.cartela,
              color: h.color,
              color_count: h.color_count,
              linked_item_name: h.linked_item_name,
              linked_item_code: h.linked_item_code,
              linked_item_stage: h.linked_item_stage,
            }),
          );
          return reply.status(409).send({
            ok: false,
            code: 'CARTELA_AMBIGUOUS',
            message: 'الرقم مكرر تاريخياً. اختر الكارتيلة أو امسح باركود لون فريداً',
            details: matches,
            data: matches,
          });
        }
      }
      const first = hits.rows[0];
      return reply.send({
        ok: true,
        data: {
          match_type: 'color',
          lookup_mode: 'colorCode',
          ...mapCartelaRow(first.cartela),
          color: mapCartelaColorRow(first.color),
          ...(serialFilter && issuedHits.length === 1 && issuedHits[0].recovered
            ? {
                original_serial: String(issuedHits[0].recovered).split('-')[0],
                recovered_token: issuedHits[0].recovered,
                original_lifecycle: 'historical',
              }
            : {}),
          matches: hits.rows.map((h) => ({ cartela: mapCartelaRow(h.cartela), color: mapCartelaColorRow(h.color) })),
        },
      });
    }
    const scan = String(qObj.scan ?? '').trim();
    if (!scan) return sendError(reply, 400, 'أدخل باركود الكارتيلا أو لون', 'VALIDATION');

    try {
      const colorHit = await lookupCartelaColorByScan(getPool(), companyId, scan);
      if (colorHit) {
        return reply.send({
          ok: true,
          data: {
            match_type: 'color',
            ...mapCartelaRow(colorHit.cartela),
            color: mapCartelaColorRow(colorHit.color),
          },
        });
      }

      const normalized = normalizeCartelaScanInput(scan);
      let serial = normalized;
      let artCode = '';
      let designNo = '';
      if (/^CLOTEX\|/i.test(normalized)) {
        const parts = normalized.split('|').map((p) => p.trim());
        artCode = parts[1] ?? '';
        designNo = parts[2] ?? '';
        serial = parts[3] ?? '';
      } else if (/^\d{1,10}$/.test(normalized)) {
        serial = normalized;
      }

      const row = await getPool().query(
        `SELECT cl.*,
                (SELECT count(*)::int FROM cartela_label_colors cc WHERE cc.company_id = cl.company_id AND cc.cartela_label_id = cl.id) AS color_count,
                fi.name AS linked_item_name,
                CASE WHEN fi.id IS NULL THEN NULL ELSE ${commercialItemCodeSql('fi')} END AS linked_item_code,
                fi.fabric_stage AS linked_item_stage
           FROM cartela_labels cl
           LEFT JOIN fabric_items fi ON fi.company_id = cl.company_id AND fi.id = cl.fabric_item_id
          WHERE cl.company_id = $1
            AND (
              ($2 <> '' AND cartela_token(cl.serial_no) = cartela_token($2))
              OR ($3 <> '' AND $4 <> '' AND upper(cl.art_code) = $3 AND upper(cl.design_no) = $4)
              OR upper(cl.serial_no) = $5
              OR upper(cl.art_code) = $5
            )
          ORDER BY cl.title, cl.created_at, cl.id`,
        [companyId, serial, artCode, designNo, normalized],
      );
      if(row.rows.length>1){
        const matches=row.rows.map((r)=>formatAmbiguousCandidate({
          label: r,
          color_count: r.color_count,
          linked_item_name: r.linked_item_name,
          linked_item_code: r.linked_item_code,
          linked_item_stage: r.linked_item_stage,
        }));
        return reply.status(409).send({ok:false,code:'CARTELA_AMBIGUOUS',message:'اختر الكارتيلة المطابقة',details:matches,data:matches});
      }
      if (!row.rows.length) return sendError(reply, 404, 'كارتيلا أو لون غير موجود بهذا الباركود', 'NOT_FOUND');
      return reply.send({
        ok: true,
        data: {
          match_type: 'cartela',
          ...mapCartelaRow(row.rows[0]),
        },
      });
    } catch (err) {
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    }
  });

  // فهرس كل ألوان الكارتيلات (جدول بحث + شجرة): ما يُعرض هنا = الألوان الفرعية لكل الكارتيلات بالفرع.
  // ───── المرحلة 2: اقتراح/إضافة الألوان الفرعية من شجرة التصنيفات (مصدر واحد لكل الشاشات) ─────
  const treeErr = (reply: import('fastify').FastifyReply, err: unknown) => {
    if (err instanceof TreeColorError) { sendError(reply, err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' ? 409 : 400, err.message, err.code); return true; }
    return false;
  };
  app.get('/color-suggestions-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    return reply.send({ ok: true, data: await treeColorSummary(getPool(), companyId) });
  });
  app.get('/:cartelaId/color-suggestions', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const lv2 = z.string().uuid().safeParse((req.query as Record<string, string>).level2Id);
    try { return reply.send({ ok: true, data: await computeTreeColorSuggestions(getPool(), companyId, cartelaId, undefined, lv2.success ? lv2.data : null) }); }
    catch (err) { if (treeErr(reply, err)) return reply; throw err; }
  });
  app.post('/:cartelaId/color-suggestions', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const body = z.object({ categoryIds: z.array(z.string().uuid()).min(1).max(200), level2Id: z.string().uuid().optional() }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !body.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await addTreeColorsToCartela(client, companyId, cartelaId, body.data.categoryIds, body.data.level2Id ?? null);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK');
      if (treeErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });
  app.post('/:cartelaId/tree-colors', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const body = z.object({ name: z.string().min(1).max(120), code: z.string().min(1).max(60), level2Id: z.string().uuid().optional(), addToCartela: z.boolean().optional() }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !body.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await addColorToTreeFromCartela(client, companyId, cartelaId, { ...body.data, level2Id: body.data.level2Id ?? null });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK');
      if (treeErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });
  app.post('/:cartelaId/link-tree', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const lb = z.object({ level2Id: z.string().uuid().optional() }).safeParse(req.body ?? {});
      const data = await linkCartelaToTree(client, companyId, cartelaId, lb.success ? lb.data.level2Id ?? null : null);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK');
      if (treeErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });

  // ───── «مطابقة مع المخزون»: شجرة ⟷ مخزون ⟷ كارتيلة (قراءة لكل من يرى الكارتيلات؛ المعالجة بصلاحيات إدارة التصنيفات) ─────
  const reconcileErr = (reply: import('fastify').FastifyReply, err: unknown) => {
    if (err instanceof ReconcileError) {
      const extra = err as ReconcileError & { conflictKind?: string; affectedItems?: unknown[] };
      const status = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' || err.code === 'STALE_PREVIEW' ? 409 : 400;
      if (extra.conflictKind) {
        reply.status(status).send({ ok: false, message: err.message, code: extra.conflictKind, affectedItems: extra.affectedItems });
        return true;
      }
      sendError(reply, status, err.message, err.code);
      return true;
    }
    const e = err as { code?: string; message?: string };
    if (e?.code === 'VALIDATION' || e?.code === 'CONFLICT' || e?.code === 'NOT_FOUND' || e?.code === 'STALE_PREVIEW') { sendError(reply, e.code === 'NOT_FOUND' ? 404 : e.code === 'CONFLICT' || e.code === 'STALE_PREVIEW' ? 409 : 400, e.message ?? '', e.code); return true; }
    return treeErr(reply, err);
  };
  app.get('/stock-reconcile-summary', { preHandler: authenticateRequest }, async (req, reply) =>
    reply.send({ ok: true, data: await reconcileLibrarySummary(getPool(), req.user!.companyId) }));
  app.get('/:cartelaId/stock-reconcile', { preHandler: authenticateRequest }, async (req, reply) => {
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const qs = (req.query as Record<string, string>) ?? {};
    const lv2 = z.string().uuid().safeParse(qs.level2Id);
    const chosenItem = z.string().uuid().safeParse(qs.itemId);
    try {
      const data = await computeReconcile(getPool(), req.user!.companyId, cartelaId, lv2.success ? lv2.data : null, chosenItem.success ? chosenItem.data : null);
      const u = req.user!;
      return reply.send({ ok: true, data, permissions: { move: canTaxonomy(u, 'move'), edit: canTaxonomy(u, 'edit'), undo: canTaxonomy(u, 'undo'), merge: canTaxonomy(u, 'merge'), audit: canTaxonomy(u, 'audit'), delete: canTaxonomy(u, 'delete'), approveBulk: canTaxonomy(u, 'approve_bulk') } });
    } catch (err) { if (reconcileErr(reply, err)) return reply; throw err; }
  });
  app.get('/:cartelaId/stock-reconcile/rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const { cartelaId } = req.params as { cartelaId: string };
    const q = z.object({ rowKey: z.string().min(1).max(300), itemId: z.string().uuid().optional() }).safeParse(req.query);
    if (!z.string().uuid().safeParse(cartelaId).success || !q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await rollsOfStockRow(getPool(), req.user!.companyId, cartelaId, q.data.rowKey, q.data.itemId ?? null) }); }
    catch (err) { if (reconcileErr(reply, err)) return reply; throw err; }
  });
  app.get('/:cartelaId/stock-reconcile/actions', { preHandler: authenticateRequest }, async (req, reply) => {
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const r = await getPool().query(
      `SELECT a.id, a.action, a.color_key, a.note, a.reason, a.status, a.created_at, a.undone_at, a.taxonomy_operation_id, a.before_state, a.after_state,
              (SELECT coalesce(nullif(full_name,''), username) FROM users WHERE id=a.user_id) AS user_name
         FROM cartela_reconcile_actions a WHERE a.cartela_id=$1 AND a.company_id=$2 ORDER BY a.created_at DESC LIMIT 200`, [cartelaId, req.user!.companyId]);
    return reply.send({ ok: true, data: r.rows });
  });
  app.post('/:cartelaId/stock-reconcile/resolve', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const b = z.object({
      action: z.enum(['ADOPT_TREE', 'ADOPT_STOCK', 'ADOPT_CARTELA', 'MANUAL_EDIT', 'ADD_SHADE', 'CARTELA_ONLY', 'MERGE_INTO', 'SWAP_CODES', 'DEFER']),
      rowKey: z.string().min(1).max(300),
      targetCodeCategoryId: z.string().uuid().nullable().optional(),
      swapWithRowKey: z.string().min(1).max(300).nullable().optional(),
      manualName: z.string().trim().max(200).nullable().optional(),
      manualCode: z.string().trim().max(100).nullable().optional(),
      rollIds: z.array(z.string().uuid()).max(5000).optional(),
      updateTree: z.boolean().optional(),
      updateStock: z.boolean().optional(),
      selectedCartelaIds: z.array(z.string().uuid()).max(200).optional(),
      chosenItemId: z.string().uuid().nullable().optional(),
      regenerateBarcode: z.boolean().optional(),
      previewToken: z.string().trim().max(120).nullable().optional(),
      reason: z.string().trim().min(3).max(500),
      note: z.string().trim().max(1000).nullable().optional(),
      requestKey: z.string().trim().min(8).max(100),
      preview: z.boolean().default(true),
    }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const u = req.user!; const a = b.data.action;
    if (b.data.regenerateBarcode && !canTaxonomy(u, 'approve_bulk')) {
      return sendError(reply, 403, 'إعادة توليد الباركود تتطلب صلاحية مستقلة وموافقة صريحة', 'FORBIDDEN');
    }
    const allowed = a === 'ADOPT_TREE' ? canTaxonomy(u, 'move')
      : a === 'ADOPT_STOCK' ? canTaxonomy(u, 'edit')
      : a === 'ADD_SHADE' ? canTaxonomy(u, 'move') && canTaxonomy(u, 'edit')
      : a === 'MERGE_INTO' ? canTaxonomy(u, 'move') && canTaxonomy(u, 'merge')
      : a === 'SWAP_CODES' ? canTaxonomy(u, 'move') && canTaxonomy(u, 'edit')
      : a === 'ADOPT_CARTELA' ? canTaxonomy(u, 'edit') && (b.data.updateStock === false || canTaxonomy(u, 'move'))
      : a === 'MANUAL_EDIT' ? canTaxonomy(u, 'edit') && (b.data.updateStock === false || canTaxonomy(u, 'move'))
      : canTaxonomy(u, 'edit'); // CARTELA_ONLY & DEFER also blocked for view-only users!
    if (!allowed) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await resolveReconcile(client, { companyId, userId: userId ?? null, cartelaId }, b.data);
      await client.query(b.data.preview ? 'ROLLBACK' : 'COMMIT');
      return reply.status(b.data.preview ? 200 : 201).send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (reconcileErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });
  app.post('/:cartelaId/stock-reconcile/undo', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const b = z.object({ actionId: z.string().uuid() }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    if (!canTaxonomy(req.user, 'undo')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await undoReconcileAction(client, { companyId, userId: userId ?? null, cartelaId }, b.data.actionId);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (reconcileErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });
  app.post('/:cartelaId/stock-reconcile/approve', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const chosenItemId = (req.body as { chosenItemId?: string | null } | undefined)?.chosenItemId ?? null;
      const data = await approveReconcile(client, { companyId, userId: userId ?? null, cartelaId, chosenItemId });
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (reconcileErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });

  // ── N-0231: التصحيح الجماعي للألوان والأكواد داخل نافذة المطابقة ──
  const bulkRowsSchema = z.array(z.object({
    rowKey: z.string().min(1).max(300),
    rollIds: z.array(z.string().uuid()).max(5000).optional(),
    targetName: z.string().trim().min(1).max(200),
    targetCode: z.string().trim().min(1).max(100),
    addToCartela: z.boolean().optional(),
    deactivateEmpty: z.boolean().optional(),
    isolateShared: z.boolean().optional(),
  })).min(1).max(500);
  const bulkTargetsSchema = z.object({
    stock: z.boolean().optional(),
    tree: z.boolean().optional(),
    cartelaIds: z.array(z.string().uuid()).max(200).optional(),
    preserveBarcodes: z.boolean().optional(),
    regenerateBarcodes: z.boolean().optional(),
  }).optional();
  const bulkErr = (reply: FastifyReply, err: unknown) => {
    if (err instanceof BulkColorError) {
      const code = err.code === 'NOT_FOUND' ? 404 : err.code === 'CONFLICT' || err.code === 'STALE_PREVIEW' ? 409 : 400;
      sendError(reply, code, err.message, err.code);
      return true;
    }
    return reconcileErr(reply, err);
  };
  app.get('/:cartelaId/stock-reconcile/bulk-table', { preHandler: authenticateRequest }, async (req, reply) => {
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const qs = (req.query as Record<string, string>) ?? {};
    const chosenItem = z.string().uuid().safeParse(qs.itemId);
    const u = req.user!;
    try {
      const data = await loadBulkColorTable(getPool() as never, u.companyId, cartelaId, chosenItem.success ? chosenItem.data : null);
      return reply.send({
        ok: true,
        data,
        permissions: {
          audit: canTaxonomy(u, 'audit'),
          edit: canTaxonomy(u, 'edit'),
          move: canTaxonomy(u, 'move'),
          undo: canTaxonomy(u, 'undo'),
          approveBulk: canTaxonomy(u, 'approve_bulk'),
        },
      });
    } catch (err) { if (bulkErr(reply, err)) return reply; throw err; }
  });
  app.get('/:cartelaId/stock-reconcile/bulk-rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const { cartelaId } = req.params as { cartelaId: string };
    const q = z.object({ rowKey: z.string().min(1).max(300), itemId: z.string().uuid().optional() }).safeParse(req.query);
    if (!z.string().uuid().safeParse(cartelaId).success || !q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const rolls = await loadBulkRowRolls(getPool() as never, req.user!.companyId, cartelaId, q.data.rowKey, q.data.itemId ?? null);
      return reply.send({ ok: true, data: { rolls } });
    } catch (err) { if (bulkErr(reply, err)) return reply; throw err; }
  });
  app.post('/:cartelaId/stock-reconcile/bulk-preview', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    if (!canTaxonomy(u, 'audit') && !canTaxonomy(u, 'edit') && !canTaxonomy(u, 'approve_bulk')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }
    const { cartelaId } = req.params as { cartelaId: string };
    const b = z.object({
      chosenItemId: z.string().uuid().nullable().optional(),
      rows: bulkRowsSchema,
      targets: bulkTargetsSchema,
    }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    if (b.data.targets?.regenerateBarcodes && !canTaxonomy(u, 'approve_bulk')) {
      return sendError(reply, 403, 'إعادة توليد الباركود تتطلب صلاحية مستقلة وموافقة صريحة', 'FORBIDDEN');
    }
    try {
      const data = await previewBulkColorCorrection(getPool() as never, u.companyId, cartelaId, b.data);
      return reply.send({ ok: true, data });
    } catch (err) { if (bulkErr(reply, err)) return reply; throw err; }
  });
  app.post('/:cartelaId/stock-reconcile/bulk-apply', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    if (!canTaxonomy(u, 'approve_bulk')) {
      return sendError(reply, 403, 'اعتماد التصحيح الجماعي يتطلب صلاحية taxonomy.approve_bulk', 'FORBIDDEN');
    }
    const { cartelaId } = req.params as { cartelaId: string };
    const b = z.object({
      chosenItemId: z.string().uuid().nullable().optional(),
      rows: bulkRowsSchema,
      targets: bulkTargetsSchema,
      previewToken: z.string().trim().max(120).nullable().optional(),
      reason: z.string().trim().min(3).max(500),
      requestKey: z.string().trim().min(8).max(100),
    }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await applyBulkColorCorrection(client, { companyId: u.companyId, userId: u.sub ?? null, cartelaId }, b.data);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (bulkErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });

  app.get('/:cartelaId/convert-to-tree/preview', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const l2 = z.string().uuid().safeParse((req.query as Record<string, string>).level2Id);
    try { return reply.send({ ok: true, data: await previewConvertToTree(getPool(), companyId, cartelaId, l2.success ? l2.data : null) }); }
    catch (err) { if (treeErr(reply, err)) return reply; throw err; }
  });

  app.post('/:cartelaId/convert-to-tree', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const body = z.object({ level2Id: z.string().uuid().optional(), confirm: z.literal(true) }).safeParse(req.body ?? {});
    if (!body.success) return sendError(reply, 400, 'يلزم تأكيد صريح للتحويل (confirm: true)', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await convertCartelaToTree(client, companyId, userId ?? null, cartelaId, { level2Id: body.data.level2Id ?? null, confirm: true });
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK');
      if (treeErr(reply, err)) return reply;
      throw err;
    } finally { client.release(); }
  });

  app.get('/colors-index', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const idxQ = req.query as Record<string, string>;
    const search = String(idxQ.search ?? '').trim();
    const barcodeFilter = String(idxQ.barcode ?? '').trim();
    const colorCodeFilter = String(idxQ.colorCode ?? '').trim();
    const params: unknown[] = [companyId];
    const includeInactive = idxQ.includeInactive === '1';
    let where = includeInactive ? 'c.company_id = $1' : "c.company_id = $1 AND COALESCE(cl.lifecycle, 'active') = 'active'";
    if (barcodeFilter) {
      params.push(normalizeCartelaScanInput(barcodeFilter));
      where += ` AND cartela_token(c.barcode_code) = cartela_token($${params.length})`;
    }
    if (colorCodeFilter) {
      params.push(normalizeColorCode(colorCodeFilter));
      where += ` AND upper(trim(c.color_code)) = $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      const sn = params.length;
      const tok = scanToken(search);
      let tokCond = '';
      if (tok) {
        params.push(tok);
        const tn = params.length;
        tokCond = ` OR cartela_token(c.barcode_code) = cartela_token($${tn}) OR cartela_token(cl.serial_no) = cartela_token($${tn})`;
      }
      where += ` AND (c.color_code ILIKE $${sn} OR c.name_ar ILIKE $${sn} OR c.name_tr ILIKE $${sn} OR c.barcode_code ILIKE $${sn}
                      OR cl.art_code ILIKE $${sn} OR cl.design_no ILIKE $${sn} OR cl.title ILIKE $${sn} OR cl.serial_no ILIKE $${sn} OR fi.name ILIKE $${sn}${tokCond})`;
    }
    const rows = await getPool().query(
      `SELECT c.id, c.cartela_label_id, c.color_no, c.color_code, c.barcode_code, c.name_ar, c.name_tr, c.notes, c.image_url,
              c.fabric_color_id, c.sort_order, c.created_at, c.updated_at,
              COALESCE(NULLIF(btrim(cl.art_code), ''), NULLIF(btrim(cl.design_no), ''), '') AS material_code,
              COALESCE(btrim(cl.design_no), '') AS dsan_code,
              COALESCE(NULLIF(btrim(cl.art_code), ''), NULLIF(btrim(fi.name), ''), NULLIF(btrim(cl.title), ''), cl.serial_no) AS cartela_title,
              cl.serial_no AS cartela_serial, COALESCE(cl.lifecycle, 'active') AS cartela_lifecycle,
              COALESCE(NULLIF(btrim(fi.name), ''), NULLIF(btrim(cl.art_code), ''), NULLIF(btrim(cl.title), ''), cl.serial_no) AS fabric_name
         FROM cartela_label_colors c
         JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
         LEFT JOIN fabric_items fi ON fi.id = cl.fabric_item_id AND fi.company_id = cl.company_id
        WHERE ${where}
        ORDER BY COALESCE(NULLIF(btrim(fi.name), ''), NULLIF(btrim(cl.art_code), ''), NULLIF(btrim(cl.title), ''), cl.serial_no), cl.art_code, cl.serial_no, c.color_no
        LIMIT 50000`,
      params,
    );
    return reply.send({
      ok: true,
      data: rows.rows.map((row) => ({
        ...mapCartelaColorRow(row),
        material_code: row.material_code,
        // كود الدسان = DESIGN NO المحفوظ في الكارتيلة الرئيسية (لا اسم الخامة/ART CODE)
        dsan_code: row.dsan_code,
        cartela_title: row.cartela_title,
        cartela_serial: row.cartela_serial,
        cartela_lifecycle: row.cartela_lifecycle,
        fabric_name: row.fabric_name,
      })).sort((a, b) =>
        String(a.fabric_name ?? '').localeCompare(String(b.fabric_name ?? ''), 'ar', { numeric: true, sensitivity: 'base' })
        || compareColorCodes(a.dsan_code, b.dsan_code, 'asc')
        || compareColorCodes(a.cartela_serial, b.cartela_serial, 'asc')
        || compareColorCodes(String(a.color_code ?? ''), String(b.color_code ?? ''), 'asc')
        || compareColorNames(String(a.name_ar || a.name_tr || ''), String(b.name_ar || b.name_tr || ''))),
    });
  });

  app.get('/:cartelaId/colors', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    try {
      const parent = await getPool().query(
        `SELECT id FROM cartela_labels WHERE id = $1 AND company_id = $2`,
        [cartelaId, companyId],
      );
      if (!parent.rows.length) return sendError(reply, 404, 'الكارتيلا غير موجودة', 'NOT_FOUND');

      const rows = await getPool().query(
        `SELECT c.id, c.cartela_label_id, c.color_no, c.color_code, c.barcode_code, c.name_ar, c.name_tr, c.notes, c.image_url,
                c.fabric_color_id, c.sort_order, c.created_at, c.updated_at,
                COALESCE(NULLIF(btrim(cl.art_code), ''), NULLIF(btrim(cl.design_no), ''), '') AS material_code
           FROM cartela_label_colors c
           JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
          WHERE c.company_id = $1 AND c.cartela_label_id = $2
          ORDER BY c.color_no ASC, c.sort_order ASC`,
        [companyId, cartelaId],
      );
      return reply.send({ ok: true, data: rows.rows.map((row) => ({ ...mapCartelaColorRow(row), material_code: row.material_code })).sort((a, b) => compareColorCodes(String(a.color_code ?? ''), String(b.color_code ?? ''), 'asc') || compareColorNames(String(a.name_ar || a.name_tr || ''), String(b.name_ar || b.name_tr || '')) || String(a.id ?? '').localeCompare(String(b.id ?? ''), 'en')) });
    } catch (err) {
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    }
  });

  // اقتراحات ربط لون عند إضافة سطر لوحدة الألوان — مقيّدة بنفس كود الدسان
  // (art_code) لهذه الكارتيلة فقط، لا كامل كتالوج ألوان الشركة: تجلب الألوان
  // المرتبطة فعلاً بأي كارتيلة أخرى تحمل نفس كود الدسان (حتى لو كانت كارتيلة
  // مختلفة بلون مختلف) — بطلب المدير بشير مباشرة، كي لا يُضطر لتصفح كل ألوان
  // المستودع لتصميم محدد. كارتيلة بلا كود دسان (فارغ) ترجع قائمة فارغة — لا
  // أساس للتقييد بلا كود، والواجهة تتولى حينها العرض غير المقيّد كما كان.
  app.get('/:cartelaId/colors/catalog-options', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const search = String((req.query as Record<string, string>).search ?? '').trim();
    try {
      const parent = await getPool().query<{ art_code: string; fabric_item_id: string | null }>(
        `SELECT art_code, fabric_item_id FROM cartela_labels WHERE id = $1 AND company_id = $2`,
        [cartelaId, companyId],
      );
      if (!parent.rows.length) return sendError(reply, 404, 'الكارتيلا غير موجودة', 'NOT_FOUND');
      const artCode = (parent.rows[0].art_code ?? '').trim();
      const fabricItemId = parent.rows[0].fabric_item_id;
      if (!artCode && !fabricItemId) return reply.send({ ok: true, data: [] });

      const searchLike = search ? `%${search}%` : null;
      const colorCols = 'fc.id, fc.name_ar, fc.name_tr, fc.color_code, fc.supplier_color_code, fc.hex_color';
      type CatalogRow = { id: string; name_ar: string | null; name_tr: string | null; color_code: string | null };
      const merged = new Map<string, CatalogRow>();

      // TASK 010 (بشير): ألوان الخامة المرتبطة بالكارتيلة (متغيّرات الخامة) — المصدر الأول.
      // قراءة فقط من fabric_item_variants/fabric_colors؛ لا تُنشأ أي بيانات هنا.
      if (fabricItemId) {
        for (const r of await listTaxonomyColors(getPool(), companyId, fabricItemId, search || null, 100)) merged.set(r.id, r);
      }

      // كارتيلة خارجية غير مرتبطة: لا شجرة تصنيفات لها، فتبقى اقتراحاتها من كارتيلات أخرى بنفس الكود (وللمرتبطة المصدر الوحيد هو الشجرة).
      if (artCode && !fabricItemId) {
        const params: unknown[] = [companyId, artCode];
        let searchClause = '';
        if (searchLike) {
          params.push(searchLike);
          searchClause = ` AND (fc.name_ar ILIKE $3 OR fc.name_tr ILIKE $3 OR fc.color_code ILIKE $3)`;
        }
        const byArt = await getPool().query<CatalogRow>(
          `SELECT DISTINCT ${colorCols}
             FROM cartela_label_colors clc
             JOIN cartela_labels cl ON cl.id = clc.cartela_label_id
             JOIN fabric_colors fc ON fc.id = clc.fabric_color_id
            WHERE cl.company_id = $1
              AND lower(trim(cl.art_code)) = lower($2)
              AND clc.fabric_color_id IS NOT NULL${searchClause}
            ORDER BY fc.name_ar ASC
            LIMIT 100`,
          params,
        );
        for (const r of byArt.rows) if (!merged.has(r.id)) merged.set(r.id, r);
      }

      const data = Array.from(merged.values())
        .sort((a, b) => (a.name_ar ?? a.color_code ?? '').localeCompare(b.name_ar ?? b.color_code ?? '', 'ar'))
        .slice(0, 100);
      return reply.send({ ok: true, data });
    } catch (err) {
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    }
  });

  app.post('/:cartelaId/colors', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const parsed = colorBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const codeError = validateColorCode(d.colorCode);
    if (codeError) return sendError(reply, 400, codeError, 'VALIDATION');

    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const parent = await client.query<{ id: string; serial_no: string }>(
        `SELECT id, serial_no FROM cartela_labels WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [cartelaId, companyId],
      );
      if (!parent.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الكارتيلا غير موجودة', 'NOT_FOUND');
      }
      const serialNo = parent.rows[0].serial_no.trim();
      if (!serialNo) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'احفظ الكارتيلا برقم تسلسلي قبل إضافة ألوان', 'VALIDATION');
      }
      // اسم وكود اللون الفرعي من شجرة التصنيفات للكارتيلة المرتبطة (لا قيم الواجهة)
      const tax = await resolveTaxonomyColorForCartela(client, companyId, cartelaId, d.fabricColorId);
      if (tax) {
        if (tax.colorCode) d.colorCode = tax.colorCode;
        d.nameAr = tax.nameAr; d.nameTr = tax.nameTr;
        const err2 = validateColorCode(d.colorCode);
        if (err2) { await client.query('ROLLBACK'); return sendError(reply, 400, err2, 'VALIDATION'); }
      }

      const colorCode = normalizeColorCode(d.colorCode);
      const colorNo = d.colorNo ?? (await allocateNextColorNo(client, cartelaId));
      const barcodeCode = await allocateUniqueColorBarcode(client, companyId, serialNo, colorCode);

      const row = await client.query(
        `INSERT INTO cartela_label_colors (
           company_id, cartela_label_id, color_no, color_code, barcode_code,
           name_ar, name_tr, notes, image_url, fabric_color_id, sort_order
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          companyId,
          cartelaId,
          colorNo,
          colorCode,
          barcodeCode,
          d.nameAr.trim(),
          d.nameTr.trim(),
          d.notes ?? null,
          d.imageUrl?.trim() || null,
          d.fabricColorId ?? null,
          colorNo,
        ],
      );
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: mapCartelaColorRow(row.rows[0]) });
    } catch (err) {
      await client.query('ROLLBACK');
      const code = (err as { code?: string }).code;
      if (code === 'VALIDATION') {
        return sendError(reply, 400, err instanceof Error ? err.message : ArabicErrors.validation, 'VALIDATION');
      }
      if (code === '23505') {
        return sendError(reply, 409, 'كود اللون أو الباركود مستخدم مسبقاً', 'DUPLICATE');
      }
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    } finally {
      client.release();
    }
  });

  app.put('/color-swatches/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = colorBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const codeError = validateColorCode(d.colorCode);
    if (codeError) return sendError(reply, 400, codeError, 'VALIDATION');

    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const existing = await client.query<{ cartela_label_id: string; serial_no: string }>(
        `SELECT c.cartela_label_id, cl.serial_no
           FROM cartela_label_colors c
           JOIN cartela_labels cl ON cl.id = c.cartela_label_id AND cl.company_id = c.company_id
          WHERE c.id = $1 AND c.company_id = $2
          FOR UPDATE OF c`,
        [id, companyId],
      );
      if (!existing.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'اللون غير موجود', 'NOT_FOUND');
      }
      const serialNo = existing.rows[0].serial_no.trim();
      if (!serialNo) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'الكارتيلا تحتاج رقم تسلسلي', 'VALIDATION');
      }

      const prevRow = (await client.query<{ barcode_code: string; fabric_color_id:string|null }>(
        'SELECT barcode_code, fabric_color_id FROM cartela_label_colors WHERE id=$1 AND company_id=$2', [id, companyId],
      )).rows[0];
      if (d.fabricColorId === undefined) d.fabricColorId = prevRow.fabric_color_id;
      if (prevRow.fabric_color_id !== d.fabricColorId) {
        if (!canManageCartela(req, 'correct')) {
          await client.query('ROLLBACK');
          return sendError(reply, 403, 'تصحيح ارتباط اللون يحتاج صلاحية مستقلة', 'FORBIDDEN');
        }
        const match = await resolveTaxonomyColorForCartela(client, companyId, existing.rows[0].cartela_label_id, d.fabricColorId);
        if (match && (normalizeColorCode(match.colorCode) !== normalizeColorCode(d.colorCode) ||
          match.nameAr.trim() !== d.nameAr.trim())) {
          await client.query('ROLLBACK');
          return sendError(reply, 409, 'اللون لا يطابق التصنيف المختار', 'CONFLICT');
        }
      }
      const regenerateBarcode = (req.body as { regenerateBarcode?: boolean } | undefined)?.regenerateBarcode === true;
      if (regenerateBarcode) {
        await client.query('ROLLBACK');
        return sendError(reply,409,'باركود اللون دائم','CARTELA_IMMUTABLE');
      }
      const colorCode = normalizeColorCode(d.colorCode);
      const barcodeCode = prevRow.barcode_code;
      const colorNo = d.colorNo ?? undefined;

      // image_url لم يعد بنموذج الإضافة/التعديل — إن لم يُرسَل صراحةً تبقى قيمته
      // القديمة كما هي (لا تُمسَح بيانات تاريخية بمجرد تعديل حقل آخر باللون).
      const row = await client.query(
        `UPDATE cartela_label_colors
            SET color_code = $3,
                barcode_code = $4,
                name_ar = $5,
                name_tr = $6,
                notes = $7,
                image_url = CASE WHEN $8::boolean THEN $9 ELSE image_url END,
                fabric_color_id = $10,
                color_no = COALESCE($11, color_no),
                sort_order = COALESCE($11, sort_order),
                updated_at = now()
          WHERE id = $1 AND company_id = $2
          RETURNING *`,
        [
          id,
          companyId,
          colorCode,
          barcodeCode,
          d.nameAr.trim(),
          d.nameTr.trim(),
          d.notes ?? null,
          d.imageUrl !== undefined,
          d.imageUrl?.trim() || null,
          d.fabricColorId ?? null,
          colorNo ?? null,
        ],
      );
      await client.query('COMMIT');
      return reply.send({ ok: true, data: mapCartelaColorRow(row.rows[0]) });
    } catch (err) {
      await client.query('ROLLBACK');
      const code = (err as { code?: string }).code;
      if (code === 'VALIDATION') {
        return sendError(reply, 400, err instanceof Error ? err.message : ArabicErrors.validation, 'VALIDATION');
      }
      if (code === '23505') {
        return sendError(reply, 409, 'كود اللون أو الباركود مستخدم مسبقاً', 'DUPLICATE');
      }
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    } finally {
      client.release();
    }
  });

  // ملاحظة بشير: ألوان الخامة الأخرى بنفس كود الدسان التي بلا كارتيلة — تُعرض بعد إنشاء كارتيلة مرتبطة، ويُسأل المستخدم دائماً.
  app.get('/:cartelaId/sibling-colors', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    if (!z.string().uuid().safeParse(cartelaId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    try {
      return reply.send({ ok: true, data: await listSiblingColors(getPool(), companyId, cartelaId) });
    } catch (err) {
      if (err instanceof SiblingError) return sendError(reply, err.code === 'NOT_FOUND' ? 404 : 400, err.message, err.code);
      throw err;
    }
  });

  app.post('/:cartelaId/clone-siblings', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { cartelaId } = req.params as { cartelaId: string };
    const body = z.object({
      colors: z.array(z.object({ itemId: z.string().uuid(), colorId: z.string().uuid() })).min(1).max(200),
    }).safeParse(req.body);
    if (!z.string().uuid().safeParse(cartelaId).success || !body.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      const data = await cloneCartelaToSiblings(client, companyId, userId, cartelaId, body.data.colors);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data });
    } catch (err) {
      await client.query('ROLLBACK');
      if (err instanceof SiblingError) return sendError(reply, err.code === 'NOT_FOUND' ? 404 : 400, err.message, err.code);
      const code = (err as { code?: string }).code;
      if (code === 'CARTELA_AUTO_SERIAL_FULL') return sendError(reply, 409, (err as Error).message, code);
      throw err;
    } finally {
      client.release();
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const row = await getPool().query(
      `SELECT * FROM cartela_labels WHERE id = $1 AND company_id = $2`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'الكارتيلا غير موجودة', 'NOT_FOUND');
    return reply.send({ ok: true, data: mapCartelaRow(row.rows[0]) });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = cartelaBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, describeValidationError(parsed.error), 'VALIDATION');
    const payload = parseCartelaPayload(parsed.data);
    if ('error' in payload && payload.error) {
      return sendError(reply, 400, payload.error, 'VALIDATION');
    }
    const d = payload.data!;

    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);
      await assertNoDuplicateCartela(client, companyId, { artCode: d.artCode.trim(), designNo: cleanCartelaDesignNo(d.designNo) }, null);
      const autoSerial = d.serialNo.trim() || await allocateCartelaSerialNo(client, companyId);
      const serialNo = resolveCartelaSerialNo(d.serialNo, autoSerial);
      const row = await client.query(
        `INSERT INTO cartela_labels (
           company_id, title, art_code, design_no, colour,
           width_value, width_unit, width_tolerance_enabled, width_tolerance_percent,
           weight_value, weight_unit, weight_tolerance_enabled, weight_tolerance_percent,
           composition, composition_lines, care_symbols, serial_no, show_logo, font_size_pt,
           created_by_user_id, updated_by_user_id
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16::jsonb,$17,$18,$19,$20,$20
         )
         RETURNING *`,
        [
          companyId,
          d.title.trim(),
          d.artCode.trim(),
          cleanCartelaDesignNo(d.designNo),
          d.colour.trim(),
          d.widthValue.trim(),
          d.widthUnit.trim(),
          d.widthToleranceEnabled,
          d.widthTolerancePercent,
          d.weightValue.trim(),
          d.weightUnit.trim(),
          d.weightToleranceEnabled,
          d.weightTolerancePercent,
          d.compositionText,
          JSON.stringify(d.compositionLines),
          JSON.stringify(d.careSymbols),
          serialNo,
          d.showLogo,
          d.fontSizePt,
          userId,
        ],
      );
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: mapCartelaRow(row.rows[0]) });
    } catch (err) {
      await client.query('ROLLBACK');
      const code = (err as { code?: string }).code;
      if (code === 'CARTELA_AUTO_SERIAL_FULL') {
        return sendError(reply, 409, (err as Error).message, 'CARTELA_AUTO_SERIAL_FULL');
      }
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = cartelaBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, describeValidationError(parsed.error), 'VALIDATION');
    const payload = parseCartelaPayload(parsed.data);
    if ('error' in payload && payload.error) {
      return sendError(reply, 400, payload.error, 'VALIDATION');
    }
    const d = payload.data!;
    const nextSerial = d.serialNo.trim();

    const client = await getPool().connect();
    try {
      await beginCartelaWrite(client, req.user!.sub);

      const prev = await client.query<{ title: string | null; art_code:string;
        serial_no: string;
        design_no: string | null;
        fabric_item_id: string | null;
        fabric_variant_id: string | null;
        barcode_code: string | null;
      }>(
        `SELECT title, art_code, serial_no, design_no, fabric_item_id, fabric_variant_id, barcode_code
         FROM cartela_labels WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [id, companyId],
      );
      if (!prev.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الكارتيلا غير موجودة', 'NOT_FOUND');
      }
      const prevRow = prev.rows[0];
      const prevSerial = String(prevRow.serial_no ?? '').trim();

      if (!prevRow.fabric_item_id && (d.artCode.trim()!==prevRow.art_code || d.designNo!==prevRow.design_no)) {
        await assertNoDuplicateCartela(client,companyId,{artCode:d.artCode,designNo:d.designNo},id);
      }
      if (prevSerial!==nextSerial || prevRow.art_code.trim()!==d.artCode.trim() ||
          cleanCartelaDesignNo(prevRow.design_no)!==cleanCartelaDesignNo(d.designNo) ||
          (d.fabricItemId && prevRow.fabric_item_id!==d.fabricItemId)) {
        await client.query('ROLLBACK');
        return sendError(reply,409,'السيريال دائم. لتعديل الخامة أو الدسان استخدم تصحيح ارتباط التصنيف','CARTELA_IMMUTABLE');
      }
      const fabricItemId=prevRow.fabric_item_id;
      const fabricVariantId=prevRow.fabric_variant_id;
      const barcodeCode=prevRow.barcode_code;
      const preservedTitle = d.title.trim() || String(prevRow.title ?? '');
      const row = await client.query(
        `UPDATE cartela_labels
            SET title = $3,
                art_code = $4,
                design_no = $5,
                colour = $6,
                width_value = $7,
                width_unit = $8,
                width_tolerance_enabled = $9,
                width_tolerance_percent = $10,
                weight_value = $11,
                weight_unit = $12,
                weight_tolerance_enabled = $13,
                weight_tolerance_percent = $14,
                composition = $15,
                composition_lines = $16::jsonb,
                care_symbols = $17::jsonb,
                serial_no = $18,
                show_logo = $19,
                font_size_pt = $20,
                fabric_item_id = $21,
                fabric_variant_id = $22,
                barcode_code = $23,
                updated_by_user_id = $24,
                updated_at = now()
          WHERE id = $1 AND company_id = $2
          RETURNING *`,
        [
          id,
          companyId,
          preservedTitle,
          d.artCode.trim(),
          cleanCartelaDesignNo(d.designNo),
          d.colour.trim(),
          d.widthValue.trim(),
          d.widthUnit.trim(),
          d.widthToleranceEnabled,
          d.widthTolerancePercent,
          d.weightValue.trim(),
          d.weightUnit.trim(),
          d.weightToleranceEnabled,
          d.weightTolerancePercent,
          d.compositionText,
          JSON.stringify(d.compositionLines),
          JSON.stringify(d.careSymbols),
          nextSerial,
          d.showLogo,
          d.fontSizePt,
          fabricItemId,
          fabricVariantId,
          barcodeCode,
          userId,
        ],
      );
      if (!row.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الكارتيلا غير موجودة', 'NOT_FOUND');
      }

      if (fabricItemId) {
        await upsertFabricItemCartelaSpecs(client, companyId, fabricItemId, {
          compositionLines: d.compositionLines,
          careSymbols: d.careSymbols,
          widthValue: d.widthValue.trim(),
          widthUnit: d.widthUnit.trim(),
          widthToleranceEnabled: d.widthToleranceEnabled,
          widthTolerancePercent: d.widthTolerancePercent,
          weightValue: d.weightValue.trim(),
          weightUnit: d.weightUnit.trim(),
          weightToleranceEnabled: d.weightToleranceEnabled,
          weightTolerancePercent: d.weightTolerancePercent,
        });
      }

      await client.query('COMMIT');
      return reply.send({ ok: true, data: mapCartelaRow(row.rows[0]) });
    } catch (err) {
      await client.query('ROLLBACK');
      if (mapCartelaDbError(reply, err)) return reply;
      throw err;
    } finally {
      client.release();
    }
  });

};
