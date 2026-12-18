import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** موردو المصنعية: تصنيفات، خدمات، أسعار، إرسال/استلام بخدمات لكل توب، تسعير وفوترة جزئية، منع التكرار، استلام مرحّل، وصلاحيات. */
test('external manufacturing: supplier services, prices, per-roll services, billing/invoices, legacy receipt, permissions', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'em_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const co = randomUUID(), adm = randomUUID(), acc = randomUUID(), keeper = randomUUID();
    const whRaw = randomUUID(), whFin = randomUUID(), itA = randomUUID(), itB = randomUUID(), c1 = randomUUID();
    const s1 = randomUUID(), s2 = randomUUID(), s3 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$4,'adm','x','admin',true),($2,$4,'acc','x','accountant',true),($3,$4,'keeper','x','warehouse',true)", [adm, acc, keeper, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'W1','خام','RAW'),($2,$3,'W2','جاهز','FINISHED')", [whRaw, whFin, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$3,'خامة أ','A1',true),($2,$3,'خامة ب','B2',true)", [itA, itB, co]);
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'أحمر','R1')", [c1, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_active) VALUES ($1,$4,'S1','مصبغة النور',true),($2,$4,'S2','مصبغة الأمل',true),($3,$4,'S3','مورد بضائع',true)", [s1, s2, s3, co]);
    let n = 0;
    const mkRoll = async (item: string, m: number, kg: number) => {
      const id = randomUUID();
      await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,width_cm,gsm,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,150,150,'AVAILABLE')", [id, co, `E${++n}`, item, c1, whRaw, m, kg]);
      return id;
    };
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, perms: string[] = []) => signAuthToken({ sub: id, companyId: co, username: 'u', role, permissions: perms, isPlatformAdmin: false });
    const T = { adm: tok(adm, 'admin'), acc: tok(acc, 'accountant'), keeper: tok(keeper, 'warehouse', ['inventory.manage', 'inventory.view']) };
    const call = (method: 'GET' | 'POST' | 'PUT', path: string, payload?: unknown, as = T.acc) => app.inject({ method, url: path, headers: { authorization: `Bearer ${as}` }, payload: payload as never });
    const data = <X,>(r: { json: () => { data: X } }) => r.json().data;
    const SE = '/api/supplier-external', BL = '/api/external-billing';

    // ── 1) تصنيفات الموردين (متعددة) وفصل مورد البضائع عن مورد الخدمات ──
    const cat1 = data<{ id: string }>(await call('POST', `${SE}/categories`, { name: 'مصبغة' }));
    const cat2 = data<{ id: string }>(await call('POST', `${SE}/categories`, { name: 'مصنع تطريز' }));
    assert.equal((await call('POST', `${SE}/categories`, { name: 'مصنع ستراس' }, T.keeper)).statusCode, 403, 'مسؤول المخزون لا يعرّف تصنيفات');
    assert.equal((await call('POST', `${SE}/categories`, { name: 'مصبغة' })).statusCode, 409, 'لا تصنيف مكرر');
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/categories`, { categoryIds: [cat1.id, cat2.id] })).statusCode, 200);
    assert.deepEqual((await q('SELECT category_id FROM supplier_category_links WHERE supplier_id=$1', [s1])).length, 2);
    assert.equal((await q('SELECT is_processing_party AS p FROM suppliers WHERE id=$1', [s3]))[0].p, false, 'مورد البضائع يبقى كما هو');

    // ── 2) دليل الخدمات (أنواع التجهيز) وربطها بالموردين؛ صلاحية الربط ──
    const mkSvc = async (name: string, code: string) => data<{ id: string }>(await call('POST', '/api/external-jobs/preparation-types', { name, code }));
    const dye = await mkSvc('صباغة', 'DYE'), emb = await mkSvc('تطريز', 'EMB'), strass = await mkSvc('ستراس', 'STR');
    assert.equal((await q('SELECT code FROM external_job_preparation_types WHERE id=$1', [dye.id]))[0].code, 'DYE');
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: dye.id, isActive: true }] }, T.keeper)).statusCode, 403, 'ربط الخدمات بصلاحية خاصة');
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: dye.id, isActive: true }, { serviceId: emb.id, isActive: true }] })).statusCode, 200);
    assert.equal((await call('PUT', `${SE}/suppliers/${s2}/services`, { items: [{ serviceId: dye.id, isActive: true }] })).statusCode, 200, 'الخدمة نفسها لعدة موردين');
    const k1 = data<Array<{ name: string }>>(await call('GET', `${SE}/suppliers/${s1}/services?active=true`, undefined, T.keeper));
    assert.deepEqual(k1.map((x) => x.name).sort(), ['تطريز', 'صباغة'], 'مسؤول المخزون يرى أسماء خدمات المورد فقط');
    assert.equal(JSON.stringify(k1).includes('price'), false);

    // ── 3) أسعار الخدمات: عام/خاص بخامة/مستقبلي، سجل append-only، وسرية عن مسؤول المخزون ──
    const price = (b: Record<string, unknown>) => call('POST', `${SE}/suppliers/${s1}/prices`, b);
    assert.equal((await price({ serviceId: dye.id, unitPrice: 5, currencyCode: 'USD', pricingUnit: 'KG', billingBasis: 'RECEIVED' })).statusCode, 200);
    assert.equal((await price({ serviceId: dye.id, fabricItemId: itA, unitPrice: 6, currencyCode: 'EGP', pricingUnit: 'METER', billingBasis: 'ACCEPTED' })).statusCode, 200);
    assert.equal((await price({ serviceId: dye.id, unitPrice: 99, currencyCode: 'USD', pricingUnit: 'KG', effectiveFrom: '2099-01-01' })).statusCode, 200);
    assert.equal((await price({ serviceId: strass.id, unitPrice: 1, currencyCode: 'USD', pricingUnit: 'METER' })).statusCode, 400, 'خدمة غير مرتبطة بالمورد');
    assert.equal((await call('POST', `${SE}/suppliers/${s1}/prices`, { serviceId: dye.id, unitPrice: 1, currencyCode: 'USD', pricingUnit: 'KG' }, T.keeper)).statusCode, 403);
    assert.equal((await call('GET', `${SE}/suppliers/${s1}/prices`, undefined, T.keeper)).statusCode, 403);
    const pr = data<{ current: Array<{ unit_price: number; fabric_item_id: string | null }>; history: unknown[] }>(await call('GET', `${SE}/suppliers/${s1}/prices`));
    assert.equal(pr.history.length, 3);
    assert.deepEqual(pr.current.map((p) => p.unit_price).sort(), [5, 6], 'السعر المستقبلي لا يسري اليوم');
    const { resolveSupplierPrice } = await import('../services/externalMfgService.js');
    const rA = await resolveSupplierPrice(fakeClient as never, co, s1, dye.id, itA);
    const rB = await resolveSupplierPrice(fakeClient as never, co, s1, dye.id, itB);
    assert.deepEqual([rA?.unitPrice, rA?.currencyCode, rA?.itemSpecific], [6, 'EGP', true], 'الخاص بالخامة يتقدم على العام');
    assert.deepEqual([rB?.unitPrice, rB?.currencyCode, rB?.pricingUnit], [5, 'USD', 'KG']);

    // ── 4) الإرسالية: خدمات المورد فقط، عدة خدمات، نطاق بأتواب، موعد استلام ──
    const rollsA = [await mkRoll(itA, 100, 40), await mkRoll(itA, 100, 40)], rollB = await mkRoll(itB, 100, 40);
    const dispatch = async (supplierId: string, services: unknown[], rollIds: string[]) => call('POST', '/api/external-jobs/processing', { supplierId, fabricStage: 'RAW', sourceWarehouseId: whRaw, rollIds, services, dueDate: '2020-01-01' }, T.keeper);
    assert.equal((await dispatch(s1, [{ serviceId: strass.id, quantity: 300, basis: 'METER' }], rollsA)).statusCode, 400, 'خدمة غير مرتبطة بالمورد مرفوضة');
    assert.equal((await dispatch(s1, [{ name: 'خدمة حرة', quantity: 300, basis: 'METER' }], rollsA)).statusCode, 400, 'مورد له خدمات لا تُقبل معه خدمة حرة');
    const d1 = await dispatch(s1, [{ serviceId: dye.id, quantity: 300, basis: 'KG' }, { serviceId: emb.id, quantity: 100, basis: 'ROLL', scopeType: 'ROLLS', scopeRollIds: [rollsA[0]] }], [...rollsA, rollB]);
    assert.equal(d1.statusCode, 201, d1.body);
    const job1 = data<{ id: string; jobNo: string }>(d1);
    const jsv = await q('SELECT id, service_id, name, basis, scope_type FROM external_job_services WHERE job_id=$1 ORDER BY name', [job1.id]);
    assert.deepEqual(jsv.map((x) => [x.name, x.basis, x.scope_type]), [['تطريز', 'ROLL', 'ROLLS'], ['صباغة', 'KG', 'JOB']]);
    assert.equal((await q('SELECT count(*)::int AS n FROM external_job_service_rolls WHERE service_id=$1', [jsv[0].id]))[0].n, 1);
    assert.equal((await q('SELECT due_date::text AS d FROM external_jobs WHERE id=$1', [job1.id]))[0].d, '2020-01-01');
    // TASK 002: نسبة الخيسان المتوقعة % تُحفظ داخلياً مع الإرسالية (اختيارية، 0..100)، بلا أثر مخزني
    assert.equal((await q('SELECT expected_shrinkage_percent AS p FROM external_jobs WHERE id=$1', [job1.id]))[0].p, null, 'اختيارية');
    const rShr = await mkRoll(itA, 100, 40);
    const shrBody = (pct: number) => ({ supplierId: s1, fabricStage: 'RAW', sourceWarehouseId: whRaw, rollIds: [rShr], services: [{ serviceId: dye.id, quantity: 100, basis: 'KG' }], expectedShrinkagePercent: pct });
    assert.equal((await call('POST', '/api/external-jobs/processing', shrBody(120), T.keeper)).statusCode, 400, 'أكبر من 100 مرفوضة');
    const dShr = await call('POST', '/api/external-jobs/processing', shrBody(12.5), T.keeper);
    assert.equal(dShr.statusCode, 201, dShr.body);
    const shrId = data<{ id: string }>(dShr).id;
    assert.equal(Number((await q('SELECT expected_shrinkage_percent AS p FROM external_jobs WHERE id=$1', [shrId]))[0].p), 12.5);
    const shrDetail = (await call('GET', `/api/external-jobs/${shrId}`, undefined, T.keeper)).json().data;
    assert.equal(Number(shrDetail.header.expected_shrinkage_percent), 12.5, 'تظهر بتفاصيل المهمة الداخلية');
    const svcDye = jsv.find((x) => x.name === 'صباغة')!.id as string, svcEmb = jsv.find((x) => x.name === 'تطريز')!.id as string;
    assert.equal((await call('GET', `/api/external-jobs/${job1.id}/lifecycle`, undefined, T.keeper)).json().data.services.some((s: Record<string, unknown>) => 'unit_price' in s), false, 'لا أسعار لمسؤول المخزون');

    // ── 5) الاستلام التفصيلي بخدمات لكل توب + خدمة إضافية موثّقة + استلام جزئي على دفعات ──
    const ret = (body: Record<string, unknown>, as = T.keeper) => call('POST', `/api/external-jobs/${job1.id}/lifecycle/returns`, { requestId: randomUUID(), destinationWarehouseId: whFin, ...body }, as);
    const b1 = await ret({ dyePaperNo: 'P-100', completedServiceIds: [], lines: [
      { itemId: itA, lengthM: 90, weightKg: 36, serviceIds: [svcDye] }, { itemId: itA, lengthM: 95, weightKg: 38, serviceIds: [svcDye, svcEmb] }] });
    assert.equal(b1.statusCode, 200, b1.body);
    const bid1 = data<{ id: string }>(b1).id;
    const per = await q('SELECT q.length_m::float AS len, array_agg(x.service_id ORDER BY x.service_id) AS svcs FROM external_job_return_lines q LEFT JOIN external_job_return_line_services x ON x.return_line_id=q.id WHERE q.batch_id=$1 GROUP BY q.id, q.length_m ORDER BY q.length_m', [bid1]);
    assert.deepEqual(per.map((r) => r.svcs.length), [1, 2], 'لا يُفترض تنفيذ كل الخدمات على كل الأتواب');
    assert.equal((await ret({ dyePaperNo: 'P-101', extraServices: [{ serviceId: strass.id, reason: 'طلب الزبون' }], lines: [{ itemId: itA, lengthM: 10, serviceIds: [svcDye] }] })).statusCode, 400, 'خدمة إضافية غير معتمدة للمورد');
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: strass.id, isActive: true }] })).statusCode, 200);
    const b2 = await ret({ dyePaperNo: 'P-102', extraServices: [{ serviceId: strass.id, reason: 'طلب الزبون' }], lines: [{ itemId: itB, lengthM: 100, weightKg: 40, serviceIds: [svcDye], extraServiceIds: [strass.id] }] });
    assert.equal(b2.statusCode, 200, b2.body);
    const extra = (await q('SELECT name, added_at_receipt, added_reason FROM external_job_services WHERE job_id=$1 AND service_id=$2', [job1.id, strass.id]))[0];
    assert.deepEqual([extra.name, extra.added_at_receipt, extra.added_reason], ['ستراس', true, 'طلب الزبون'], 'الخدمة الإضافية موثّقة');
    assert.equal((await ret({ dyePaperNo: 'P-103', extraServices: [{ serviceId: dye.id, reason: 'x' }], lines: [{ itemId: itA, lengthM: 1 }] })).statusCode, 400, 'خدمة موجودة بالإرسالية لا تُضاف كإضافية');
    // جزء من الكمية فقط استُلم: الباقي لدى المورد (جزئي)
    const rem = (await q(`SELECT COALESCE(sum(l.sent_length_m),0)::float - (SELECT COALESCE(sum(a.length_m),0)::float FROM external_job_return_allocations a WHERE a.job_id=$1) AS r FROM external_job_lines l WHERE l.job_id=$1`, [job1.id]))[0].r;
    assert.equal(rem, 300 - 285);
    assert.equal((await call('POST', `/api/external-jobs/${job1.id}/lifecycle/inventory-complete`, {}, T.keeper)).statusCode, 200);

    // ── 6) شاشة المحاسب: البنود من الاستلام دون إعادة إدخال؛ مسؤول المخزون ممنوع ──
    assert.equal((await call('GET', `${BL}/lines`, undefined, T.keeper)).statusCode, 403);
    const lines = data<Array<{ id: string; service_name: string; item_name: string; billable_qty: number; pricing_unit: string; suggested_price: number | null; suggested_currency: string | null; status: string; supplier_paper_no: string }>>(await call('GET', `${BL}/lines?supplierId=${s1}`));
    const dyeLines = lines.filter((l) => l.service_name === 'صباغة'), embLines = lines.filter((l) => l.service_name === 'تطريز'), strLines = lines.filter((l) => l.service_name === 'ستراس');
    assert.ok(dyeLines.every((l) => l.status === 'PENDING'));
    assert.ok(dyeLines.some((l) => l.supplier_paper_no === 'P-100') && dyeLines.some((l) => l.supplier_paper_no === 'P-102'));
    const dyeB1 = dyeLines.find((l) => l.supplier_paper_no === 'P-100')!;
    assert.deepEqual([dyeB1.pricing_unit, dyeB1.billable_qty, dyeB1.suggested_price, dyeB1.suggested_currency], ['METER', 185, 6, 'EGP'], 'خامة أ: السعر الخاص بها يُقترح (EGP/م) وأساسه المقبول');
    assert.equal(embLines.reduce((s, l) => s + l.billable_qty, 0), 1, 'التطريز نُفّذ على توب واحد فقط (وحدة توب)');
    assert.equal(strLines.length, 1);
    // ── 7) التسعير: كل بند مستقل، تعديل الكمية بسبب، وحفظ السعر للمورد اختياري ──
    const priceBody = (l: { id: string }, extra: Record<string, unknown> = {}) => ({ id: l.id, unitPrice: 7, currencyCode: 'EGP', ...extra });
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: [priceBody(dyeB1, { billableQty: 70 })] })).statusCode, 400, 'سبب اختلاف الكمية مطلوب');
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: [priceBody(dyeB1, { billableQty: 70, overrideReason: 'خصم وزن فاتورة المورد' })] })).statusCode, 200);
    const stockBefore = await q('SELECT id, length_m::text, actual_weight_kg::text FROM fabric_rolls WHERE company_id=$1 ORDER BY id', [co]);
    const histBefore = (await q('SELECT count(*)::int AS n FROM supplier_service_prices WHERE supplier_id=$1', [s1]))[0].n;
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: [priceBody(strLines[0], { unitPrice: 2, currencyCode: 'USD' }), priceBody(embLines[0], { unitPrice: 30, currencyCode: 'USD' })] })).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM supplier_service_prices WHERE supplier_id=$1', [s1]))[0].n, histBefore, 'تسعير عملية لا يغيّر سعر المورد الافتراضي');
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: [priceBody(dyeLines.find((l) => l.supplier_paper_no === 'P-102')!, { unitPrice: 8, currencyCode: 'USD', saveAsSupplierPrice: true })] })).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int AS n FROM supplier_service_prices WHERE supplier_id=$1', [s1]))[0].n, histBefore + 1, 'حفظ السعر للمورد صراحةً');
    assert.deepEqual(await q('SELECT id, length_m::text, actual_weight_kg::text FROM fabric_rolls WHERE company_id=$1 ORDER BY id', [co]), stockBefore, 'التسعير لا يغيّر الكميات المخزنية');
    const priced = data<Array<{ id: string; status: string; total: number; currency_code: string; service_name: string; billable_qty: number }>>(await call('GET', `${BL}/lines?supplierId=${s1}&status=PRICED`));
    assert.equal(priced.find((l) => l.id === dyeB1.id)!.total, 490);

    // ── 8) الفوترة الجزئية والمتعددة: فاتورة لكل عملة، قيد على ذمة المورد، منع التكرار ──
    const inv = (ids: string[], extra: Record<string, unknown> = {}) => call('POST', `${BL}/invoices`, { supplierId: s1, supplierInvoiceNo: 'SUP-77', supplierInvoiceDate: '2026-11-30', lineIds: ids, ...extra });
    assert.equal((await inv([embLines[0].id], { supplierInvoiceNo: '' })).statusCode, 400);
    const i1 = await inv([dyeB1.id, strLines[0].id, embLines[0].id]);
    assert.equal(i1.statusCode, 201, i1.body);
    const invs = data<Array<{ id: string; currency: string; total: number }>>(i1);
    assert.deepEqual(invs.map((x) => [x.currency, x.total]).sort(), [['EGP', 490], ['USD', 230]], 'عملتان = فاتورتان منفصلتان');
    for (const x of invs) {
      const jl = await q(`SELECT sum(credit)::float AS cr FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.source_type='EXTERNAL_JOB_FEE' AND je.source_id=$1 AND jl.party_type='SUPPLIER' AND jl.party_id=$2`, [x.id, s1]);
      assert.equal(jl[0].cr, x.total, 'ذمة المورد بقيد GL');
    }
    // المستحق يظهر في كشف حساب المورد مرة واحدة فقط لكل فاتورة (EXTERNAL_JOB_FEE ضمن دفتر المورد)
    for (const x of invs) {
      const st = data<{ rows: Array<{ documentNo?: string; description?: string; credit: number }> }>(await call('GET', `/api/suppliers/${s1}/statement?currency=${x.currency}`));
      const hits = st.rows.filter((r) => `${r.description ?? ''}`.includes('فاتورة خدمات مصنعية') && Number(r.credit) === x.total);
      assert.equal(hits.length, 1, `فاتورة ${x.currency} تظهر مرة واحدة في كشف المورد`);
      assert.equal(hits[0].credit, x.total);
    }
    assert.equal((await inv([dyeB1.id])).statusCode, 409, 'بند مفوتر لا يُفوتر ثانية');
    const rest = data<Array<{ id: string; status: string }>>(await call('GET', `${BL}/lines?supplierId=${s1}`));
    assert.ok(rest.some((l) => l.status === 'PRICED') && rest.filter((l) => l.status === 'INVOICED').length === 3, 'الخدمات المؤجلة تبقى مسعّرة غير مفوترة');
    const leftover = rest.find((l) => l.status === 'PRICED')!;
    assert.equal((await inv([leftover.id], { supplierInvoiceNo: 'sup-77' })).statusCode, 409, 'نفس فاتورة المورد والعملة لا تُكرَّر مديونية');
    assert.equal((await inv([leftover.id], { supplierInvoiceNo: 'SUP-ADJ', discount: { type: 'FIXED', value: 999999 } })).statusCode, 400, 'خصم أكبر من الإجمالي مرفوض');
    // منع تسعير المهمة بالمسار القديم بعد بدء فوترتها
    assert.equal((await call('POST', `/api/external-jobs/${job1.id}/lifecycle/service-pricing`, { lines: [] })).statusCode, 400);
    // إلغاء الفاتورة يعيد البنود ويعكس القيد
    const voidId = invs.find((x) => x.currency === 'USD')!.id;
    assert.equal((await call('POST', `${BL}/invoices/${voidId}/void`, {})).statusCode, 200);
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_entries WHERE source_type='EXTERNAL_JOB_FEE_REVERSAL' AND source_id=$1", [voidId]))[0].n, 1);
    assert.equal((await q("SELECT count(*)::int AS n FROM external_service_billing_lines WHERE invoice_id=$1", [voidId]))[0].n, 0);
    const adjRes = await inv([leftover.id, strLines[0].id, embLines[0].id], { supplierInvoiceNo: 'SUP-78', discount: { type: 'PERCENT', value: 10 }, tax: { type: 'PERCENT', value: 5 } });
    assert.equal(adjRes.statusCode, 201, 'إعادة الفوترة بعد الإلغاء (مع خصم وضريبة)');
    for (const x of data<Array<{ id: string; total: number }>>(adjRes)) {
      const row = (await q('SELECT subtotal::float AS sub, discount_amount::float AS d, tax_amount::float AS t, total::float AS tot FROM external_service_invoices WHERE id=$1', [x.id]))[0];
      assert.equal(Math.round((row.sub - row.d + row.t) * 100) / 100, row.tot, 'الإجمالي - الخصم + الضريبة = الصافي');
      assert.ok(row.d > 0 && row.t > 0 && row.tot === x.total);
      const je = await q(`SELECT sum(credit)::float AS cr, sum(debit)::float AS dr FROM journal_lines jl JOIN journal_entries e ON e.id=jl.entry_id WHERE e.source_type='EXTERNAL_JOB_FEE' AND e.source_id=$1`, [x.id]);
      assert.equal(je[0].cr, row.tot, 'القيد يرحّل الصافي لذمة المورد'); assert.equal(je[0].dr, row.tot, 'القيد متوازن');
    }
    // تعديل فاتورة مرحّلة من الكشف: إلغاء بقيد عكسي + إصدار جديدة بنفس العملية، بسبب إلزامي وسجل تدقيق
    const editTarget = data<Array<{ id: string; total: number; currency: string }>>(adjRes)[0];
    const editLines = await q('SELECT id, unit_price::float AS p, billable_qty::float AS qty FROM external_service_billing_lines WHERE invoice_id=$1 ORDER BY id', [editTarget.id]);
    assert.equal((await call('POST', `${BL}/invoices/${editTarget.id}/edit`, { reason: 'x' })).statusCode, 400, 'سبب التعديل مطلوب (3 أحرف على الأقل)');
    assert.equal((await call('POST', `${BL}/invoices/${editTarget.id}/edit`, { reason: 'تصحيح سعر', prices: [] }, T.keeper)).statusCode, 403, 'أمين المستودع لا يعدّل فواتير');
    const ed = await call('POST', `${BL}/invoices/${editTarget.id}/edit`, { reason: 'تصحيح سعر من ورقة المصبغة', supplierInvoiceNo: 'SUP-78B', prices: [{ lineId: editLines[0].id, unitPrice: editLines[0].p + 1 }], discount: null });
    assert.equal(ed.statusCode, 200, ed.body);
    const edr = data<{ id: string; invoiceNo: string; total: number; totalBefore: number }>(ed);
    assert.notEqual(edr.id, editTarget.id);
    assert.equal((await q('SELECT status FROM external_service_invoices WHERE id=$1', [editTarget.id]))[0].status, 'VOIDED', 'القديمة ملغاة');
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_entries WHERE source_type='EXTERNAL_JOB_FEE_REVERSAL' AND source_id=$1", [editTarget.id]))[0].n, 1, 'قيد عكسي ظاهر');
    const newInv = (await q('SELECT status, supplier_invoice_no, subtotal::float AS sub, total::float AS tot, discount_amount::float AS d, tax_amount::float AS t FROM external_service_invoices WHERE id=$1', [edr.id]))[0];
    assert.equal(newInv.status, 'POSTED'); assert.equal(newInv.supplier_invoice_no, 'SUP-78B'); assert.equal(newInv.d, 0, 'الحسم أُزيل');
    assert.equal(Math.round((newInv.sub + newInv.t) * 100) / 100, newInv.tot);
    assert.equal((await q('SELECT count(*)::int AS n FROM external_service_billing_lines WHERE invoice_id=$1 AND status=\'INVOICED\'', [edr.id]))[0].n, editLines.length, 'نفس البنود على الفاتورة الجديدة');
    const edJe = await q(`SELECT sum(credit)::float AS cr, sum(debit)::float AS dr FROM journal_lines jl JOIN journal_entries e ON e.id=jl.entry_id WHERE e.source_type='EXTERNAL_JOB_FEE' AND e.source_id=$1`, [edr.id]);
    assert.equal(edJe[0].cr, newInv.tot); assert.equal(edJe[0].dr, newInv.tot);
    assert.equal((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action='SERVICE_INVOICE_EDITED' AND entity_id=$1", [edr.id]))[0].n, 1, 'سجل تدقيق بالسبب والقيم');
    assert.equal((await call('POST', `${BL}/invoices/${editTarget.id}/edit`, { reason: 'تعديل ثانٍ' })).statusCode, 400, 'الملغاة لا تُعدَّل');

    // ── 9) استلام مصنعية من البرنامج القديم: معطّل افتراضياً، بلا إرسالية ولا حركة خروج ولا خصم ──
    const legacyBody = (extra: Record<string, unknown> = {}) => ({ requestId: randomUUID(), supplierId: s2, serviceIds: [dye.id], supplierReceiptNo: 'OLD-55', legacyDispatchNo: 'OLD-DISP-9', destinationWarehouseId: whFin, billingStatus: 'UNKNOWN',
      lines: [{ itemId: itA, lengthM: 120, weightKg: 45, colorId: c1, lotNo: 'LOT-77' }, { itemId: itB, lengthM: 80, weightKg: 30, colorId: c1 }], ...extra });
    assert.equal((await call('POST', `${SE}/legacy-receipt`, legacyBody(), T.keeper)).statusCode, 403, 'معطّل افتراضياً');
    assert.equal((await call('PUT', `${SE}/settings`, { legacyReceiptEnabled: true }, T.keeper)).statusCode, 403);
    assert.equal((await call('PUT', `${SE}/settings`, { legacyReceiptEnabled: true }, T.adm)).statusCode, 200);
    assert.equal((await call('PUT', `${SE}/suppliers/${s2}/services`, { items: [{ serviceId: emb.id, isActive: true }] })).statusCode, 200);
    const snap = JSON.stringify(await q("SELECT id, length_m::text, status FROM fabric_rolls WHERE company_id=$1 AND barcode LIKE 'E%' ORDER BY id", [co]));
    const body = legacyBody(); const lr = await call('POST', `${SE}/legacy-receipt`, body, T.keeper);
    assert.equal(lr.statusCode, 201, lr.body);
    const L = data<{ jobId: string; jobNo: string; batchId: string; duplicate: boolean }>(lr);
    assert.match(L.jobNo, /^LX\d{7}$/);
    assert.equal((await call('POST', `${SE}/legacy-receipt`, body, T.keeper)).json().data.duplicate, true, 'idempotent');
    assert.deepEqual((await q("SELECT r.lot_no FROM external_job_return_lines l JOIN fabric_rolls r ON r.id=l.result_roll_id WHERE l.job_id=$1 ORDER BY r.length_m DESC", [L.jobId])).map((r) => r.lot_no), ['LOT-77', null], 'اللوط يُحفظ على التوب');
    assert.equal(JSON.stringify(await q("SELECT id, length_m::text, status FROM fabric_rolls WHERE company_id=$1 AND barcode LIKE 'E%' ORDER BY id", [co])), snap, 'لا خصم من المخزون الحالي');
    assert.equal((await q("SELECT count(*)::int AS n FROM external_job_lines WHERE job_id=$1", [L.jobId]))[0].n, 0, 'لا بنود إرسال');
    assert.equal((await q("SELECT count(*)::int AS n FROM inventory_movements im JOIN fabric_rolls r ON r.id=im.roll_id WHERE im.reference_no=$1 AND im.movement_type='EXTERNAL_JOB_SENT'", [L.jobNo]))[0].n, 0, 'لا حركة خروج وهمية');
    assert.deepEqual((await q("SELECT movement_type, count(*)::int AS n FROM inventory_movements WHERE reference_no=$1 GROUP BY 1", [L.jobNo])).map((r) => [r.movement_type, r.n]), [['EXTERNAL_JOB_RETURNED', 2]]);
    assert.deepEqual(await q("SELECT status, warehouse_id FROM fabric_rolls WHERE supplier_id=$1 AND barcode NOT LIKE 'E%'", [s2]).then((r) => r.map((x) => [x.status, x.warehouse_id])), [['AVAILABLE', whFin], ['AVAILABLE', whFin]]);
    const sm = data<{ totals: { goodsAtSupplierM: number; legacyReceipts: number; actualShortageM: number } }>(await call('GET', `${SE}/suppliers/${s2}/summary`, undefined, T.keeper));
    assert.deepEqual([sm.totals.goodsAtSupplierM, sm.totals.legacyReceipts, sm.totals.actualShortageM], [0, 1, 0], 'لا خيسان ولا متبقٍّ لدى المورد للمرحّل');
    // الفوترة: حالة غير معروفة تتطلب تأكيداً، ومفوترة بالكامل تُستبعد تلقائياً، والجزئية تُستبعد يدوياً
    const ll = data<Array<{ id: string; status: string; job_id: string }>>(await call('GET', `${BL}/lines?supplierId=${s2}`));
    assert.ok(ll.length === 2 && ll.every((l) => l.status === 'PENDING' && l.job_id === L.jobId));
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: ll.map((l) => ({ id: l.id, unitPrice: 3, currencyCode: 'USD' })) })).statusCode, 200);
    const inv2 = (extra: Record<string, unknown> = {}) => call('POST', `${BL}/invoices`, { supplierId: s2, supplierInvoiceNo: 'OLD-INV', supplierInvoiceDate: '2026-11-30', lineIds: ll.map((l) => l.id), ...extra });
    // بلا رصيد افتتاحي: حالة «غير معروفة» وحدها لا تستدعي تأكيداً (لا تأكيد روتيني للمرحَّل)
    // مع رصيد افتتاحي بتاريخ لا يسبق الاستلام → تعارض/عدم يقين فعلي يلزم مراجعته
    const glx = (await q('SELECT id FROM gl_accounts WHERE company_id=$1 AND is_posting ORDER BY code LIMIT 1', [co]))[0].id;
    const jex = (await q("INSERT INTO journal_entries(company_id,entry_no,source_type,status,entry_date) VALUES ($1,'OB-ACK','OPENING','POSTED','2099-01-01') RETURNING id", [co]))[0].id;
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,debit,credit,currency_code) VALUES ($1,$2,1,$3,'SUPPLIER',$4,0,500,'USD')", [co, jex, glx, s2]);
    assert.equal((await inv2()).statusCode, 400, 'حالة الفوترة السابقة غير معروفة مع رصيد افتتاحي لا يسبق الاستلام');
    assert.equal((await call('POST', `${BL}/lines/exclude`, { ids: [ll[0].id], exclude: true, note: '' })).statusCode, 400, 'سبب الاستبعاد مطلوب');
    assert.equal((await call('POST', `${BL}/lines/exclude`, { ids: [ll[0].id], exclude: true, note: 'مفوترة بالبرنامج القديم' })).json().data.updated, 1);
    // إلغاء الخدمة يُسجَّل في سجل العمليات، ويمكن استعادتها قبل الاعتماد، ولا يمسّ الأتواب
    assert.equal((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action='EXTERNAL_BILLING_SERVICE_CANCELLED' AND entity_id=$1", [ll[0].id]))[0].n, 1, 'سجل الإلغاء');
    assert.equal((await call('POST', `${BL}/lines/exclude`, { ids: [ll[0].id], exclude: false, note: '' })).json().data.updated, 1, 'استعادة');
    assert.equal((await q("SELECT status FROM external_service_billing_lines WHERE id=$1", [ll[0].id]))[0].status, 'PENDING');
    assert.equal((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action='EXTERNAL_BILLING_SERVICE_RESTORED' AND entity_id=$1", [ll[0].id]))[0].n, 1, 'سجل الاستعادة');
    assert.equal((await call('POST', `${BL}/lines/exclude`, { ids: [ll[0].id], exclude: true, note: 'مفوترة بالبرنامج القديم' })).json().data.updated, 1);
    const rollsRes = await call('GET', `${BL}/rolls?jobId=${L.jobId}`);
    assert.equal(rollsRes.statusCode, 200, rollsRes.body);
    assert.ok(Array.isArray(rollsRes.json().data), 'أتواب المصنعية للعرض والتصدير');
    assert.equal((await inv2({ lineIds: [ll[1].id], acknowledgeUnknownBilling: true })).statusCode, 201);
    const ackRows = await q("SELECT kind, acknowledged_by FROM external_billing_acks WHERE company_id=$1 AND kind='UNKNOWN_BILLING'", [co]);
    assert.equal(ackRows.length, 1, 'تأكيد المراجعة محفوظ في قاعدة البيانات مع المستخدم');
    assert.ok(ackRows[0].acknowledged_by);
    if (ll[2] && ll[2].status !== 'EXCLUDED') assert.equal((await inv2({ supplierInvoiceNo: 'OLD-INV-2', lineIds: [ll[2].id] })).statusCode, 201, 'لا يُطلب التأكيد ثانية لنفس المستند');
    // خدمة غير مصنّفة تُكتب يدوياً: تُقيَّد بالدليل وتُربط بالمصبغة نفسها فقط
    const adhoc = await call('POST', `${SE}/legacy-receipt`, legacyBody({ serviceIds: [], newServices: ['خدمة يدوية اختبار'], supplierReceiptNo: 'OLD-ADHOC' }), T.keeper);
    assert.equal(adhoc.statusCode, 201, adhoc.body);
    assert.equal((await q("SELECT count(*)::int AS n FROM supplier_external_services l JOIN external_job_preparation_types p ON p.id=l.service_id WHERE p.name='خدمة يدوية اختبار' AND l.supplier_id=$1 AND l.is_active", [s2]))[0].n, 1, 'رُبطت بالمصبغة');
    assert.equal((await q("SELECT count(*)::int AS n FROM supplier_external_services l JOIN external_job_preparation_types p ON p.id=l.service_id WHERE p.name='خدمة يدوية اختبار' AND l.supplier_id<>$1", [s2]))[0].n, 0, 'لم تُربط بمصبغة أخرى');
    const ov = await call('GET', `${SE}/suppliers-overview`, undefined, T.adm);
    assert.equal(ov.statusCode, 200, ov.body);
    assert.ok(ov.json().data.some((x: { id: string; services: Array<{ name: string }> }) => x.id === s2 && x.services.some((v) => v.name === 'خدمة يدوية اختبار')), 'تظهر بالنظرة الشاملة');
    // استلام مرحّل بالكيلو: أتواب وزن (كمية = كغ)، ومهمة بوحدة KG؛ خلط الوحدتين مرفوض؛ وبند الفوترة بالكيلو
    const mixed = await call('POST', `${SE}/legacy-receipt`, legacyBody({ supplierReceiptNo: 'OLD-MIX', lines: [{ itemId: itA, lengthM: 20, entryBasis: 'WEIGHT', weightKg: 20 }, { itemId: itA, lengthM: 30 }] }), T.keeper);
    assert.equal(mixed.statusCode, 400, 'خلط متر وكيلو مرفوض');
    const kgr = await call('POST', `${SE}/legacy-receipt`, legacyBody({ supplierReceiptNo: 'OLD-KG', lines: [{ itemId: itA, lengthM: 25, entryBasis: 'WEIGHT', weightKg: 25 }, { itemId: itA, lengthM: 35, entryBasis: 'WEIGHT', weightKg: 35 }] }), T.keeper);
    assert.equal(kgr.statusCode, 201, kgr.body);
    const KJ = data<{ jobId: string }>(kgr).jobId;
    assert.equal((await q('SELECT qty_unit FROM external_jobs WHERE id=$1', [KJ]))[0].qty_unit, 'KG');
    assert.deepEqual((await q("SELECT r.entry_basis, r.length_m::float AS qty FROM external_job_return_lines l JOIN fabric_rolls r ON r.id=l.result_roll_id WHERE l.job_id=$1 ORDER BY r.length_m", [KJ])).map((r) => [r.entry_basis, r.qty]), [['WEIGHT', 25], ['WEIGHT', 35]]);
    const kgLines = data<Array<{ job_id: string; pricing_unit: string; billable_qty: number; received_qty: number }>>(await call('GET', `${BL}/lines?supplierId=${s2}&jobId=${KJ}`));
    assert.ok(kgLines.length >= 1 && kgLines.every((x) => x.pricing_unit === 'KG' && Number(x.billable_qty) === 60), 'بند الفوترة بالكيلو بمجموع 60 كغ');
    const full = await call('POST', `${SE}/legacy-receipt`, legacyBody({ billingStatus: 'FULL', supplierReceiptNo: 'OLD-56', lines: [{ itemId: itA, lengthM: 10 }] }), T.keeper);
    const fullId = data<{ jobId: string }>(full).jobId;
    assert.deepEqual((await q('SELECT status FROM external_service_billing_lines WHERE job_id=$1', [fullId])).length, 0, 'لا بنود قبل المزامنة');
    const fl = data<Array<{ status: string }>>(await call('GET', `${BL}/lines?jobId=${fullId}`));
    assert.deepEqual(fl.map((x) => x.status), ['EXCLUDED'], 'مفوترة بالكامل بالقديم = مستبعدة تلقائياً (لا مديونية مكررة)');
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: [{ id: (await q('SELECT id FROM external_service_billing_lines WHERE job_id=$1', [fullId]))[0].id, unitPrice: 1, currencyCode: 'USD' }] })).statusCode, 400);

    // ── 10) إيقاف الخدمة/ربطها لا يمسّ التاريخي؛ موردان لنفس الخدمة؛ مؤشرات بلا مبالغ لغير المخوّل ──
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: emb.id, isActive: false }] })).statusCode, 200);
    assert.equal((await dispatch(s1, [{ serviceId: emb.id, quantity: 1, basis: 'METER' }], [await mkRoll(itA, 10, 4)])).statusCode, 400, 'خدمة موقوفة لا تُختار');
    assert.equal((await q('SELECT count(*)::int AS n FROM external_job_services WHERE job_id=$1 AND service_id=$2', [job1.id, emb.id]))[0].n, 1, 'العملية التاريخية باقية');
    const { externalMfgIndicators } = await import('../services/externalMfgService.js');
    const opOnly = await externalMfgIndicators(fakeClient as never, co, false);
    assert.equal(JSON.stringify(opOnly).match(/costBySupplierService|priceComparison|unbilledAmounts/), null, 'المؤشرات المالية مخفية');
    const finInd = await externalMfgIndicators(fakeClient as never, co, true) as { priceComparison: Array<{ service: string }>; counts: { unbilled_services: number }; late: unknown[] };
    assert.ok(finInd.priceComparison.length >= 1);
    assert.ok(finInd.late.length >= 1, 'إرسالية متأخرة حسب موعد الاستلام');
    const keeperSummary = JSON.stringify(data(await call('GET', `${SE}/suppliers/${s1}/summary`, undefined, T.keeper)));
    assert.equal(/costByService|costByItem|invoiced|prices|pendingAmounts/.test(keeperSummary), false, 'كشف المصنعية بلا مبالغ لمسؤول المخزون');
    const accSummary = data<{ costByService: Array<{ service: string }>; invoices: unknown[] }>(await call('GET', `${SE}/suppliers/${s1}/summary`));
    assert.ok(accSummary.costByService.length >= 1 && accSummary.invoices.length >= 1);
    // تعارض باركود: يُرفض الاستلام كله قبل أي كتابة، ويُسمّى كل توب متعارض (لا استبدال صامت)، وغير المتعارض لا يُحفظ جزئياً.
    const usedBc = (await q("SELECT r.barcode FROM external_job_return_lines l JOIN fabric_rolls r ON r.id=l.result_roll_id WHERE l.job_id=$1 ORDER BY r.length_m DESC LIMIT 1", [L.jobId]))[0].barcode as string;
    const before = (await q("SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1", [co]))[0].n;
    const clash = await call('POST', `${SE}/legacy-receipt`, legacyBody({ supplierReceiptNo: 'OLD-CLASH', lines: [{ itemId: itA, lengthM: 10, colorId: c1, barcode: usedBc }, { itemId: itA, lengthM: 11, colorId: c1, barcode: '0999991' }, { itemId: itA, lengthM: 12, colorId: c1, barcode: '0999991' }] }), T.keeper);
    assert.equal(clash.statusCode, 409);
    assert.equal(clash.json().code, 'BARCODE_CONFLICT');
    assert.deepEqual(clash.json().conflicts.map((c: { index: number; reason: string }) => [c.index, c.reason]), [[0, 'EXISTS'], [2, 'DUPLICATE_IN_REQUEST']]);
    assert.ok(clash.body.includes(usedBc), 'الرسالة تسمّي الباركود');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1", [co]))[0].n, before, 'لم يُحفظ أي توب');
    // الحجز دائم: باركود محجوز لمستخدم آخر منذ ساعتين يبقى محجوزاً ولا يُعاد منحه، والإدخال اليدوي له يُرفض.
    const { reserveNextBarcode, generateBarcode } = await import('../utils/rollHelpers.js');
    const rc = db;
    {
      const resvA = await reserveNextBarcode(rc as never, co, null);
      await rc.query("UPDATE roll_barcode_reservations SET reserved_at = now() - interval '2 hours' WHERE company_id=$1 AND barcode=$2", [co, resvA]);
      const gen = await generateBarcode(rc as never, co);
      assert.notEqual(gen, resvA, 'الحجز القديم لا يُعاد منحه');
      assert.ok(Number(gen) > Number(resvA));
      const manualReserved = await call('POST', `${SE}/legacy-receipt`, legacyBody({ supplierReceiptNo: 'OLD-RSV', lines: [{ itemId: itA, lengthM: 10, colorId: c1, barcode: resvA }] }), T.keeper);
      assert.equal(manualReserved.statusCode, 409); assert.equal(manualReserved.json().conflicts[0].reason, 'RESERVED');
    }
    setPoolOverrideForTests(null);
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
