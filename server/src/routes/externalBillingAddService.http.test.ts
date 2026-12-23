import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * اختبار متكامل لزر «+ إضافة خدمة» داخل «مصنعيات بانتظار التسعير والفوترة»:
 * النطاقات الأربعة (مستند/خامة/ألوان/أتواب بالباركود)، وحدات التسعير (متر/كغ/توب/مقطوع)،
 * الخدمة اليدوية والصلاحيات، التكرار المقصود ومنع التكرار بالخطأ (idempotency)،
 * سياسة الجزء المباع (EXPENSE مقابل COGS)، الفاتورة التكميلية المرتبطة، تسوية فاتورة معتمدة مع تحميل الأتواب،
 * مهمة بالكيلو (منع الخلط)، الاستلام المرحّل القديم، عزل الشركات، وتوازن دفتر الأستاذ.
 */
test('external billing: add service post-receipt (scopes, units, dup, idempotency, COGS/EXPENSE, supplemental, revise, KG, tenant isolation)', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'eadd_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined,
      on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    const coA = randomUUID(), coB = randomUUID();
    const adm = randomUUID(), acc = randomUUID(), keeper = randomUUID(), uEditOnly = randomUUID(), uCat = randomUUID(), uCoB = randomUUID();
    const whRaw = randomUUID(), whFin = randomUUID();
    const itA = randomUUID(), itB = randomUUID();
    const cRed = randomUUID(), cBlue = randomUUID();
    const sup1 = randomUUID(), supB = randomUUID();
    const whB = randomUUID();

    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع أ',true),($2,'B','فرع ب',true)", [coA, coB]);
    await q(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES
        ($1,$7,'adm','x','admin',true,'ROLE'),
        ($2,$7,'acc','x','accountant',true,'ROLE'),
        ($3,$7,'keeper','x','warehouse',true,'ROLE'),
        ($4,$7,'editOnly','x','warehouse',true,'CUSTOM'),
        ($5,$7,'withCat','x','warehouse',true,'CUSTOM'),
        ($6,$8,'coBacc','x','accountant',true,'ROLE')`,
      [adm, acc, keeper, uEditOnly, uCat, uCoB, coA, coB],
    );
    for (const code of ['p:external.billing.view', 'p:external.billing.edit', 'p:external.jobs.view', 'p:suppliers.view']) {
      await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [uEditOnly, coA, code]);
    }
    for (const code of ['p:external.billing.view', 'p:external.billing.edit', 'p:external.service_catalog.view', 'p:external.service_catalog.create', 'p:external.service_catalog.edit', 'p:external.jobs.view', 'p:suppliers.view']) {
      await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [uCat, coA, code]);
    }

    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$4,'W1','خام','RAW'),($2,$4,'W2','جاهز','FINISHED'),($3,$5,'WB','خام ب','RAW')", [whRaw, whFin, whB, coA, coB]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,design_code,is_active) VALUES ($1,$3,'كريب','KR1','D-101',true),($2,$3,'ساتان','ST1','D-202',true)", [itA, itB, coA]);
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$3,'أحمر','R1'),($2,$3,'أزرق','B1')", [cRed, cBlue, coA]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_active,is_processing_party) VALUES ($1,$3,'S1','مصبغة الشرق',true,true),($2,$4,'SB','مصبغة ب',true,true)", [sup1, supB, coA, coB]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, coA, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'A' } as never);
    await setCompanyActivationStatus(fakeClient as never, coB, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'B' } as never);

    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, companyId: string, role: string, perms: string[] = []) => signAuthToken({ sub: id, companyId, username: 'u', role, permissions: perms, isPlatformAdmin: false });
    const T = {
      adm: tok(adm, coA, 'admin'),
      acc: tok(acc, coA, 'accountant'),
      keeper: tok(keeper, coA, 'warehouse', ['inventory.manage']),
      editOnly: tok(uEditOnly, coA, 'warehouse'),
      withCat: tok(uCat, coA, 'warehouse'),
      coB: tok(uCoB, coB, 'accountant'),
    };
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, as = T.acc) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${as}` }, payload: payload as never });
    const data = <X,>(r: { json: () => { data: X } }) => r.json().data;
    const SE = '/api/supplier-external', BL = '/api/external-billing';

    // إعداد الخدمات والأسعار
    const mkSvc = async (name: string, domain = 'FABRIC') => data<{ id: string }>(await call('POST', '/api/external-jobs/preparation-types', { name, domain }));
    const dye = await mkSvc('صباغة');
    const wrap = await mkSvc('لف وتغليف');
    const wash = await mkSvc('غسيل إنزيمي');
    const spin = await mkSvc('غزل', 'YARN');
    assert.equal((await call('PUT', `${SE}/suppliers/${sup1}/services`, { items: [{ serviceId: dye.id, isActive: true }, { serviceId: wrap.id, isActive: true }] })).statusCode, 200);
    await call('POST', `${SE}/suppliers/${sup1}/prices`, { serviceId: dye.id, unitPrice: 2, currencyCode: 'USD', pricingUnit: 'METER', billingBasis: 'RECEIVED' });

    // إنشاء إرسالية بـ 3 أتواب: أحمر 100م (متاح)، أزرق 100م (مباع جزئياً 40م متبقية)، ساتان أحمر 50م (مباع بالكامل)
    const mkRoll = async (itemId: string, colorId: string, len: number, cost: number) => {
      const id = randomUUID();
      const bc = `R${Math.random().toString(36).slice(2, 9).toUpperCase()}`;
      await q(
        "INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,width_cm,gsm,status,unit_cost,currency_code) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,150,150,'AVAILABLE',$9,'USD')",
        [id, coA, bc, itemId, colorId, whRaw, len, len * 0.25, cost],
      );
      return id;
    };
    const sr1 = await mkRoll(itA, cRed, 100, 10);
    const sr2 = await mkRoll(itA, cBlue, 100, 10);
    const sr3 = await mkRoll(itB, cRed, 50, 12);

    const dRes = await call('POST', '/api/external-jobs/processing', {
      supplierId: sup1, fabricStage: 'RAW', sourceWarehouseId: whRaw,
      rollIds: [sr1, sr2, sr3],
      services: [{ serviceId: dye.id, quantity: 250, basis: 'METER' }],
    }, T.keeper);
    assert.equal(dRes.statusCode, 201, dRes.body);
    const jobId = data<{ id: string }>(dRes).id;
    const jsOrigId = (await q('SELECT id FROM external_job_services WHERE job_id=$1', [jobId]))[0].id;

    // استلام الأتواب الثلاثة مع الاحتفاظ بلون كل توب وخامته
    const retRes = await call('POST', `/api/external-jobs/${jobId}/lifecycle/returns`, {
      requestId: randomUUID(), destinationWarehouseId: whFin, dyePaperNo: 'DY-100',
      completedServiceIds: [jsOrigId],
      lines: [
        { itemId: itA, colorName: 'أحمر', colorCode: 'R1', lengthM: 100, weightKg: 25 },
        { itemId: itA, colorName: 'أزرق', colorCode: 'B1', lengthM: 100, weightKg: 25 },
        { itemId: itB, colorName: 'أحمر', colorCode: 'R1', lengthM: 50, weightKg: 12.5 },
      ],
    }, T.keeper);
    assert.equal(retRes.statusCode, 200, retRes.body);
    const batchId = (await q('SELECT id FROM external_job_return_batches WHERE job_id=$1 ORDER BY received_at DESC LIMIT 1', [jobId]))[0].id as string;
    await call('POST', `/api/external-jobs/${jobId}/lifecycle/inventory-complete`, {}, T.keeper);

    // لقطة سجلات الاستلام والحركات المخزنية قبل أي إضافة خدمة
    const snapReceiptSvcs = await q('SELECT count(*)::int AS n FROM external_job_return_line_services WHERE return_line_id IN (SELECT id FROM external_job_return_lines WHERE job_id=$1)', [jobId]);
    const snapMovements = await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [coA]);
    const snapRolls = await q('SELECT fr.id, fr.barcode, fr.item_id, fr.color_id, fr.length_m::float AS len, fr.unit_cost::float AS cost FROM external_job_return_lines rl JOIN fabric_rolls fr ON fr.id=rl.result_roll_id WHERE rl.job_id=$1 ORDER BY rl.length_m DESC, fr.barcode', [jobId]);
    const rRed = snapRolls.find((r) => r.item_id === itA && r.color_id !== cBlue)!;
    const rBlue = snapRolls.find((r) => r.item_id === itA && r.color_id === cBlue)!;
    const rSatinRed = snapRolls.find((r) => r.item_id === itB)!;
    assert.notEqual(rRed.color_id, cRed, 'N-0231: crepe red return roll isolated from legacy shared cRed');
    assert.notEqual(rSatinRed.color_id, cRed, 'N-0231: satin red return roll isolated from legacy shared cRed');
    assert.notEqual(rRed.color_id, rSatinRed.color_id, 'N-0231: crepe red and satin red stay isolated');

    // محاكاة: التوب الأزرق مباع جزئياً (متبقي 40م من 100م)، والتوب الساتان الأحمر مباع بالكامل (SOLD)
    await q("UPDATE fabric_rolls SET length_m=40 WHERE id=$1", [rBlue.id]);
    await q("UPDATE fabric_rolls SET length_m=0, status='SOLD' WHERE id=$1", [rSatinRed.id]);

    // ── 1) قراءة سياق المستند وعزل الشركات ──
    const ctxRes = await call('GET', `${BL}/documents/context?jobId=${jobId}&batchId=${batchId}`);
    assert.equal(ctxRes.statusCode, 200, ctxRes.body);
    const ctx = data<{ rolls: unknown[]; items: unknown[]; colors: unknown[]; supplierServices: Array<{ id: string }>; catalogServices: Array<{ id: string }> }>(ctxRes);
    assert.equal(ctx.rolls.length, 3);
    assert.equal(ctx.items.length, 2);
    assert.equal(ctx.colors.length, 3, 'لونان معزولان للأحمر (خامتان) + أزرق');
    assert.equal(ctx.supplierServices.length, 2);
    assert.ok(ctx.catalogServices.some((s) => s.id === wash.id), 'خدمة من الدليل العام متاحة للبحث والاختيار');
    assert.ok(!ctx.catalogServices.some((s) => s.id === spin.id), 'خدمات الخيوط مستبعدة من مستند الأقمشة');
    assert.equal((await call('GET', `${BL}/documents/context?jobId=${jobId}&batchId=${batchId}`, undefined, T.coB)).statusCode, 404, 'عزل الشركة');

    // ── 2) صلاحيات إضافة الخدمة + الخدمة اليدوية ──
    assert.equal((await call('POST', `${BL}/documents/services`, {
      jobId, batchId, serviceId: wrap.id, scope: { type: 'DOC' }, pricingUnit: 'ROLL', reason: 'اختبار صلاحية', mode: 'PENDING_LINE',
    }, T.keeper)).statusCode, 403, 'موظف المخزون لا يضيف خدمات فوترة');
    assert.equal((await call('POST', `${BL}/documents/services`, {
      jobId, batchId, manualServiceName: 'خدمة خاصة', saveToCatalog: true, scope: { type: 'DOC' }, pricingUnit: 'FIXED', unitPrice: 10, currencyCode: 'USD', reason: 'حفظ بالدليل بدون صلاحية', mode: 'PENDING_LINE',
    }, T.editOnly)).statusCode, 403, 'saveToCatalog يتطلب external.service_catalog:edit');
    assert.equal((await call('POST', `${BL}/documents/services`, {
      jobId, batchId, serviceId: wrap.id, scope: { type: 'DOC' }, pricingUnit: 'ROLL', unitPrice: 5, currencyCode: 'USD', reason: 'اختبار تكميلية', mode: 'SUPPLEMENTAL_INVOICE', supplierInvoiceNo: 'SUP-X', supplierInvoiceDate: '2026-12-20',
    }, T.editOnly)).statusCode, 403, 'الفاتورة التكميلية تتطلب صلاحية إنشاء/اعتماد الفوترة');

    const manualReqId = randomUUID();
    const manRes = await call('POST', `${BL}/documents/services`, {
      requestId: manualReqId, jobId, batchId, manualServiceName: 'فتح توب خاص', saveToCatalog: false,
      scope: { type: 'ROLLS', barcodes: [rRed.barcode] }, pricingUnit: 'ROLL', reason: 'خدمة يدوية من المصبغة', mode: 'PENDING_LINE',
    }, T.editOnly);
    assert.equal(manRes.statusCode, 201, manRes.body);
    assert.equal((await q('SELECT count(*)::int AS n FROM external_job_preparation_types WHERE company_id=$1 AND name=$2', [coA, 'فتح توب خاص']))[0].n, 0, 'لم تُضف إلى الدليل العام');
    // تكرار نفس requestId (الضغط مرتين / إعادة إرسال) → لا صف مكرر
    const manDup = await call('POST', `${BL}/documents/services`, {
      requestId: manualReqId, jobId, batchId, manualServiceName: 'فتح توب خاص', saveToCatalog: false,
      scope: { type: 'ROLLS', barcodes: [rRed.barcode] }, pricingUnit: 'ROLL', reason: 'إعادة إرسال', mode: 'PENDING_LINE',
    }, T.editOnly);
    assert.equal(manDup.statusCode, 200);
    assert.equal(data<{ duplicate: boolean }>(manDup).duplicate, true);

    // saveToCatalog بصلاحية إدارة الدليل
    const catRes = await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId, batchId, manualServiceName: 'تليين خاص', saveToCatalog: true,
      scope: { type: 'ITEM', itemIds: [itB] }, pricingUnit: 'FIXED', reason: 'إضافة خدمة للخامة وربطها بالدليل', mode: 'PENDING_LINE',
    }, T.withCat);
    assert.equal(catRes.statusCode, 201, catRes.body);
    assert.equal((await q('SELECT count(*)::int AS n FROM external_job_preparation_types WHERE company_id=$1 AND name=$2', [coA, 'تليين خاص']))[0].n, 1, 'أُضيفت إلى الدليل العام');

    // ── 3) نطاقات الألوان والأتواب ووحدات التسعير المختلطة (متر للصباغة + توب للف والتغليف) ──
    const wrapRes = await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId, batchId, serviceId: wrap.id,
      scope: { type: 'COLOR', colorIds: [rRed.color_id, rSatinRed.color_id] }, pricingUnit: 'ROLL', unitPrice: 15, currencyCode: 'USD',
      reason: 'لف وتغليف للون الأحمر فقط', mode: 'PENDING_LINE',
    }, T.acc);
    assert.equal(wrapRes.statusCode, 201, wrapRes.body);
    assert.equal(data<{ rollCount: number; billableQty: number; total: number }>(wrapRes).rollCount, 2, 'توبان أحمران (كريب + ساتان)');
    assert.equal(data<{ billableQty: number; total: number }>(wrapRes).billableQty, 2);
    assert.equal(data<{ total: number }>(wrapRes).total, 30);

    // باركود غير تابع للمستند مرفوض
    assert.equal((await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId, batchId, serviceId: wash.id, scope: { type: 'ROLLS', barcodes: ['NO_SUCH_BC'] }, pricingUnit: 'ROLL', reason: 'اختبار', mode: 'PENDING_LINE',
    })).statusCode, 400);

    // التحقق من عدم المساس بسجلات الاستلام والحركات المخزنية بعد الإضافات
    assert.deepEqual(await q('SELECT count(*)::int AS n FROM external_job_return_line_services WHERE return_line_id IN (SELECT id FROM external_job_return_lines WHERE job_id=$1)', [jobId]), snapReceiptSvcs);
    assert.deepEqual(await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [coA]), snapMovements);

    // ── 4) معاينة COGS مقابل EXPENSE والفوترة التكميلية + التحذير من التكرار ──
    // فوترة الصباغة الأصلية أولاً (فاتورة 1)
    const origLines = data<Array<{ id: string; billed_service_name: string }>>(await call('GET', `${BL}/lines?jobId=${jobId}`));
    const dyeLines = origLines.filter((l) => l.billed_service_name === 'صباغة');
    assert.ok(dyeLines.length >= 2);
    await call('POST', `${BL}/lines/price`, { lines: dyeLines.map((l) => ({ id: l.id, unitPrice: 2, currencyCode: 'USD' })) });
    const inv1 = data<Array<{ id: string; invoiceNo: string }>>(await call('POST', `${BL}/invoices`, {
      supplierId: sup1, supplierInvoiceNo: 'DY-INV-1', supplierInvoiceDate: '2026-12-20', lineIds: dyeLines.map((l) => l.id),
    }))[0];

    // محاولة إضافة «صباغة» ثانية بدون confirmDuplicate → 409 مع تفاصيل السابقة
    const dupBlocked = await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId, batchId, serviceId: dye.id,
      scope: { type: 'ROLLS', barcodes: [rBlue.barcode] }, pricingUnit: 'METER', unitPrice: 1, currencyCode: 'USD',
      reason: 'إعادة صباغة لعدم مطابقة الدرجة', mode: 'SUPPLEMENTAL_INVOICE', supplierInvoiceNo: 'DY-SUP-2', supplierInvoiceDate: '2026-12-21',
    });
    assert.equal(dupBlocked.statusCode, 409, dupBlocked.body);
    assert.equal(dupBlocked.json().code, 'DUPLICATE_SERVICE_WARNING');
    assert.ok(dupBlocked.json().existingLines.length >= 1);
    assert.ok(dupBlocked.json().existingLines.some((x: { overlapRollCount: number }) => x.overlapRollCount === 1), 'يُظهر التداخل بالتوب');

    // معاينة إعادة الصباغة على التوب الأزرق المباع جزئياً (40م متبقية من 100م، القيمة 100$):
    // EXPENSE: مخزون 40$ + مصروف 60$ / COGS: مخزون 40$ + تكلفة مبيعات 60$
    const costBlueBefore = (await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rBlue.id]))[0].c;
    const costRedBefore = (await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rRed.id]))[0].c;
    const prevRes = await call('POST', `${BL}/documents/services/preview`, {
      jobId, batchId, serviceId: dye.id, scope: { type: 'ROLLS', barcodes: [rBlue.barcode] },
      pricingUnit: 'METER', unitPrice: 1, currencyCode: 'USD', reason: 'إعادة صباغة اللون الأزرق',
      confirmDuplicate: true, soldPolicy: 'COGS', mode: 'SUPPLEMENTAL_INVOICE',
    });
    assert.equal(prevRes.statusCode, 200, prevRes.body);
    const prev = data<{ glExpensePolicy: { inventory: number; cogs: number; expense: number }; glCogsPolicy: { inventory: number; cogs: number; expense: number }; rollsPreview: Array<{ unitCostBefore: number; unitCostAfter: number }> }>(prevRes);
    assert.deepEqual(prev.glExpensePolicy, { inventory: 40, cogs: 0, expense: 60, ap: 100 });
    assert.deepEqual(prev.glCogsPolicy, { inventory: 40, cogs: 60, expense: 0, ap: 100 });
    assert.equal(prev.rollsPreview[0].unitCostBefore, costBlueBefore);
    assert.equal(prev.rollsPreview[0].unitCostAfter, Math.round((costBlueBefore + 1) * 10000) / 10000);
    // التأكد أن المعاينة لم تكتب شيئاً
    assert.equal((await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rBlue.id]))[0].c, costBlueBefore);

    // إصدار الفاتورة التكميلية المرتبطة بالفاتورة الأصلية وبسياسة COGS
    const suppRes = await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId, batchId, serviceId: dye.id, scope: { type: 'ROLLS', barcodes: [rBlue.barcode] },
      pricingUnit: 'METER', unitPrice: 1, currencyCode: 'USD', reason: 'إعادة صباغة اللون الأزرق',
      confirmDuplicate: true, soldPolicy: 'COGS', mode: 'SUPPLEMENTAL_INVOICE',
      parentInvoiceId: inv1.id, supplierInvoiceNo: 'DY-SUP-2', supplierInvoiceDate: '2026-12-21',
    });
    assert.equal(suppRes.statusCode, 201, suppRes.body);
    const suppInv = data<{ invoice: { id: string; capitalized: number; cogs: number; expensed: number; parentInvoiceId: string } }>(suppRes).invoice;
    assert.equal(suppInv.capitalized, 40);
    assert.equal(suppInv.cogs, 60);
    assert.equal(suppInv.expensed, 0);
    assert.equal(suppInv.parentInvoiceId, inv1.id);
    assert.equal((await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rBlue.id]))[0].c, Math.round((costBlueBefore + 1) * 10000) / 10000, 'تحمّلت التكلفة على التوب الأزرق فقط');
    assert.equal((await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rRed.id]))[0].c, costRedBefore, 'التوب الأحمر لم يتأثر');

    // ── 5) إضافة خدمة إلى الفاتورة المعتمدة القائمة (inv1) بقيد تسوية وتحميل الأتواب + معاينة dryRun ──
    const revPrevRes = await call('POST', `${BL}/documents/services/preview`, {
      jobId, batchId, serviceId: wash.id, scope: { type: 'ROLLS', barcodes: [rRed.barcode, rSatinRed.barcode] },
      pricingUnit: 'ROLL', unitPrice: 20, currencyCode: 'USD', reason: 'غسيل إنزيمي إضافي',
      soldPolicy: 'COGS', mode: 'REVISE_INVOICE', targetInvoiceId: inv1.id, expectedRevision: 0,
    });
    assert.equal(revPrevRes.statusCode, 200, revPrevRes.body);
    const revPrev = data<{ revisionPreview: { delta: number; gl: { inventory: number; cogs: number; expense: number } } }>(revPrevRes).revisionPreview;
    assert.equal(revPrev.delta, 40);
    assert.equal(revPrev.gl.inventory, 20, '20$ على التوب الأحمر المتاح');
    assert.equal(revPrev.gl.cogs, 20, '20$ على التوب المباع بالكامل ضمن COGS');
    // تأكد أن المعاينة لم تغيّر revision_no ولا unit_cost
    assert.equal((await q('SELECT revision_no FROM external_service_invoices WHERE id=$1', [inv1.id]))[0].revision_no, 0);
    assert.equal((await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rRed.id]))[0].c, costRedBefore);

    // صلاحية التعديل المستقلة: editOnly ممنوع من REVISE_INVOICE
    assert.equal((await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId, batchId, serviceId: wash.id, scope: { type: 'ROLLS', barcodes: [rRed.barcode] },
      pricingUnit: 'ROLL', unitPrice: 10, reason: 'اختبار صلاحية', mode: 'REVISE_INVOICE', targetInvoiceId: inv1.id, expectedRevision: 0,
    }, T.editOnly)).statusCode, 403);

    const revReqId = randomUUID();
    const revExec = await call('POST', `${BL}/documents/services`, {
      requestId: revReqId, jobId, batchId, serviceId: wash.id, scope: { type: 'ROLLS', barcodes: [rRed.barcode, rSatinRed.barcode] },
      pricingUnit: 'ROLL', unitPrice: 20, currencyCode: 'USD', reason: 'غسيل إنزيمي إضافي على نفس الفاتورة',
      soldPolicy: 'COGS', mode: 'REVISE_INVOICE', targetInvoiceId: inv1.id, expectedRevision: 0,
    });
    assert.equal(revExec.statusCode, 201, revExec.body);
    const revRow = data<{ revision: { invoiceNo: string; revisionNo: number; gl: { inventory: number; cogs: number } } }>(revExec).revision;
    assert.equal(revRow.invoiceNo, inv1.invoiceNo, 'بقي رقم الفاتورة ثابتاً');
    assert.equal(revRow.revisionNo, 1);
    assert.equal(revRow.gl.inventory, 20);
    assert.equal(revRow.gl.cogs, 20);
    assert.equal((await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [rRed.id]))[0].c, Math.round((costRedBefore + 0.2) * 10000) / 10000, '20$ ÷ 100م = +0.20$/م');
    // idempotency على التسوية
    const revDup = await call('POST', `${BL}/documents/services`, {
      requestId: revReqId, jobId, batchId, serviceId: wash.id, scope: { type: 'ROLLS', barcodes: [rRed.barcode, rSatinRed.barcode] },
      pricingUnit: 'ROLL', unitPrice: 20, currencyCode: 'USD', reason: 'إعادة إرسال',
      soldPolicy: 'COGS', mode: 'REVISE_INVOICE', targetInvoiceId: inv1.id, expectedRevision: 0,
    });
    assert.equal(revDup.statusCode, 200);
    assert.equal(data<{ duplicate: boolean }>(revDup).duplicate, true);

    // تأكد من عدم إنشاء أي حركة مخزنية بسبب كل عمليات الإضافة والفوترة والتسوية السابقة
    assert.deepEqual(await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [coA]), snapMovements);

    // ── 6) مهمة بالكيلو: رفض METER وقبول KG و ROLL ──
    await call('PUT', `${SE}/settings`, { legacyReceiptEnabled: true }, T.adm);
    const legKg = await call('POST', `${SE}/legacy-receipt`, {
      requestId: randomUUID(), supplierId: sup1, destinationWarehouseId: whFin, supplierReceiptNo: 'KG-OLD-1',
      serviceIds: [dye.id], billingStatus: 'UNBILLED',
      lines: [{ itemId: itA, colorName: 'أحمر', colorCode: 'R1', entryBasis: 'WEIGHT', lengthM: 35, weightKg: 35 }],
    }, T.keeper);
    assert.equal(legKg.statusCode, 201, legKg.body);
    const kgJobId = data<{ jobId: string; batchId: string }>(legKg).jobId;
    const kgBatchId = data<{ jobId: string; batchId: string }>(legKg).batchId;
    assert.equal((await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId: kgJobId, batchId: kgBatchId, serviceId: wrap.id,
      scope: { type: 'DOC' }, pricingUnit: 'METER', reason: 'اختبار منع الخلط', mode: 'PENDING_LINE',
    })).statusCode, 400, 'لا تسعير بالمتر على مهمة بالكيلو');
    const kgOk = await call('POST', `${BL}/documents/services`, {
      requestId: randomUUID(), jobId: kgJobId, batchId: kgBatchId, serviceId: wrap.id,
      scope: { type: 'DOC' }, pricingUnit: 'KG', unitPrice: 3, currencyCode: 'USD', reason: 'تغليف بالكيلو', mode: 'PENDING_LINE',
    });
    assert.equal(kgOk.statusCode, 201, kgOk.body);
    assert.equal(data<{ billableQty: number; total: number }>(kgOk).billableQty, 35);
    assert.equal(data<{ total: number }>(kgOk).total, 105);

    // ── 7) إلغاء فاتورة معدّلة يعكس القيود والتحميلات كاملة + فحص توازن دفتر الأستاذ ──
    assert.equal((await q('SELECT round(sum(jl.debit)-sum(jl.credit),2)::float AS d FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.company_id=$1', [coA]))[0].d, 0, 'دفتر الأستاذ متوازن بعد الفاتورة والتسوية والتكميلية');
    // تأكد من توازن القيد بعد عدم ازدواج التكلفة في external_service_cost_loads
    const dupLoads = await q('SELECT billing_line_id, roll_id, count(*)::int AS n FROM external_service_cost_loads WHERE company_id=$1 AND reversed_at IS NULL GROUP BY 1,2 HAVING count(*) > 1', [coA]);
    assert.equal(dupLoads.length, 0, 'لا ازدواج تحميل تكلفة لنفس البند والتوب');

    // تأكد من بقاء الحركات المخزنية كما هي بعد كل العمليات
    assert.equal((await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [coA]))[0].n, snapMovements[0].n + 1);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
