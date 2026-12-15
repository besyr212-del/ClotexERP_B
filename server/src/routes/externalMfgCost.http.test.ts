import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** تحميل تكلفة خدمات المصنعية على الأتواب (التكلفة الرسمية) + الفاتورة المستقلة + الصلاحيات المنفصلة + الموردون الحاليون + الرصيد الافتتاحي + نطاق الخيوط. */
test('external manufacturing: official cost loading, direct invoice, split permissions, existing suppliers, opening balance, yarn domain', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'ec_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), acc = randomUUID(), keeper = randomUUID(), adm = randomUUID(), cuGrant = randomUUID(), cuNone = randomUUID(), cuUse = randomUUID();
    const whRaw = randomUUID(), whFin = randomUUID(), itA = randomUUID(), c1 = randomUUID();
    const s1 = randomUUID(), s2 = randomUUID(), s3 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$7,'adm','x','admin',true,'ROLE'),($2,$7,'acc','x','accountant',true,'ROLE'),($3,$7,'keeper','x','warehouse',true,'ROLE'),($4,$7,'cg','x','warehouse',true,'CUSTOM'),($5,$7,'cn','x','warehouse',true,'CUSTOM'),($6,$7,'cu','x','warehouse',true,'CUSTOM')", [adm, acc, keeper, cuGrant, cuNone, cuUse, co]);
    for (const [u, codes] of [[cuGrant, ['p:external.service_catalog.view', 'p:external.service_catalog.edit', 'p:external.service_catalog.create', 'p:suppliers.view']], [cuUse, ['p:external.entry.view', 'p:external.entry.create', 'p:external.entry.edit', 'p:suppliers.view']]] as const)
      for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u, co, c]);
    await q("INSERT INTO warehouses(id,company_id,code,name,fabric_stage) VALUES ($1,$3,'W1','خام','RAW'),($2,$3,'W2','جاهز','FINISHED')", [whRaw, whFin, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة أ','A1',true)", [itA, co]);
    await q("INSERT INTO fabric_colors(id,company_id,name_ar,color_code) VALUES ($1,$2,'أحمر','R1')", [c1, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name,is_active,is_processing_party) VALUES ($1,$4,'S1','مصبغة النور',true,true),($2,$4,'S2','مصبغة قديمة',true,true),($3,$4,'S3','مورد بضائع',true,false)", [s1, s2, s3, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, perms: string[] = []) => signAuthToken({ sub: id, companyId: co, username: 'u', role, permissions: perms, isPlatformAdmin: false });
    const T = { adm: tok(adm, 'admin'), acc: tok(acc, 'accountant'), keeper: tok(keeper, 'warehouse', ['inventory.manage']), cg: tok(cuGrant, 'warehouse'), cn: tok(cuNone, 'warehouse'), cu: tok(cuUse, 'warehouse') };
    const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown, as = T.acc) => app.inject({ method, url: path, headers: { authorization: `Bearer ${as}` }, payload: payload as never });
    const data = <X,>(r: { json: () => { data: X } }) => r.json().data;
    const SE = '/api/supplier-external', BL = '/api/external-billing';

    // ── 1) صلاحيات: استخدام الخدمات منفصل عن إدارتها ──
    const mkSvc = async (name: string, domain?: string) => data<{ id: string }>(await call('POST', '/api/external-jobs/preparation-types', { name, domain }));
    const dye = await mkSvc('صباغة'), emb = await mkSvc('تطريز'), spin = await mkSvc('غزل', 'YARN');
    assert.equal((await call('POST', '/api/external-jobs/preparation-types', { name: 'كي' }, T.keeper)).statusCode, 403, 'مسؤول المخزون لا يدير دليل الخدمات');
    assert.equal((await call('PATCH', `/api/external-jobs/preparation-types/${dye.id}`, { name: 'x' }, T.keeper)).statusCode, 403);
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: dye.id, isActive: true }] }, T.keeper)).statusCode, 403);
    assert.equal((await call('POST', '/api/external-jobs/preparation-types', { name: 'كي' }, T.cn)).statusCode, 403, 'مخصّص بلا صلاحية الإدارة');
    assert.equal((await call('POST', '/api/external-jobs/preparation-types', { name: 'كي' }, T.cu)).statusCode, 403, 'صلاحية الاستخدام (الإدخال) لا تكفي للإدارة');
    assert.equal((await call('POST', '/api/external-jobs/preparation-types', { name: 'كي' }, T.cg)).statusCode, 201, 'صلاحية الإدارة المستقلة تكفي');
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: dye.id, isActive: true }, { serviceId: emb.id, isActive: true }] }, T.cg)).statusCode, 200);
    assert.equal((await call('GET', `${SE}/suppliers/${s1}/services?active=true`, undefined, T.cu)).statusCode, 200, 'مسؤول الإدخال يقرأ خدمات المورد (للاختيار)');
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: spin.id, isActive: true }] }, T.cu)).statusCode, 403, 'ولا يربط خدمات');

    // ── 2) الموردون الحاليون: تنبيه وربط جماعي صريح بلا تخمين ──
    assert.deepEqual(data<Array<{ name: string }>>(await call('GET', `${SE}/unlinked-suppliers`)).map((x) => x.name), ['مصبغة قديمة']);
    assert.equal((await call('PUT', `${SE}/bulk-services`, { supplierIds: [s2], serviceIds: [dye.id] }, T.keeper)).statusCode, 403);
    assert.equal((await call('PUT', `${SE}/bulk-services`, { supplierIds: [s2], serviceIds: [dye.id, emb.id] })).statusCode, 200);
    assert.equal(data<unknown[]>(await call('GET', `${SE}/unlinked-suppliers`)).length, 0);
    assert.equal((await q('SELECT count(*)::int AS n FROM supplier_external_services WHERE supplier_id=$1', [s3]))[0].n, 0, 'لا ربط تلقائي لمن لم يُختر');

    // ── 3) نطاق الخيوط: خدمة خيوط لا تُستخدم في إرسالية أقمشة؛ ومخزون الخيط منفصل ──
    assert.equal((await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: spin.id, isActive: true }] })).statusCode, 200);
    const mkRoll = async (m: number, cost: number | null) => { const id = randomUUID(); await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,actual_weight_kg,width_cm,gsm,status,unit_cost,currency_code) VALUES ($1,$2,$3,$4,$5,$6,$7,40,150,150,'AVAILABLE',$8,$9)", [id, co, `K${Math.random().toString(36).slice(2, 9)}`, itA, c1, whRaw, m, cost, cost == null ? null : 'USD']); return id; };
    const dispatch = (supplierId: string, services: unknown[], rollIds: string[]) => call('POST', '/api/external-jobs/processing', { supplierId, fabricStage: 'RAW', sourceWarehouseId: whRaw, rollIds, services }, T.keeper);
    assert.equal((await dispatch(s1, [{ serviceId: spin.id, quantity: 1, basis: 'METER' }], [await mkRoll(10, 5)])).statusCode, 400, 'خدمة خيوط مرفوضة بإرسالية أقمشة');

    // ── 4) تحميل التكلفة الرسمية: الأتواب المنفَّذ عليها فقط، المباع/الجزئي/بلا تكلفة أساس إلى المصروف ──
    const rolls = [await mkRoll(100, 10), await mkRoll(100, 10), await mkRoll(100, 10), await mkRoll(100, 10)];
    const d1 = await dispatch(s1, [{ serviceId: dye.id, quantity: 400, basis: 'METER' }, { serviceId: emb.id, quantity: 1, basis: 'ROLL', scopeType: 'ROLLS', scopeRollIds: [rolls[0]] }], rolls);
    assert.equal(d1.statusCode, 201, d1.body);
    const job = data<{ id: string }>(d1).id;
    const js = await q('SELECT id, name FROM external_job_services WHERE job_id=$1', [job]);
    const svcDye = js.find((x) => x.name === 'صباغة')!.id as string, svcEmb = js.find((x) => x.name === 'تطريز')!.id as string;
    const ret = await call('POST', `/api/external-jobs/${job}/lifecycle/returns`, { requestId: randomUUID(), destinationWarehouseId: whFin, dyePaperNo: 'P-1', completedServiceIds: [], lines: [
      { itemId: itA, lengthM: 100, weightKg: 40, serviceIds: [svcDye, svcEmb] }, { itemId: itA, lengthM: 100, weightKg: 40, serviceIds: [svcDye] }, { itemId: itA, lengthM: 100, weightKg: 40, serviceIds: [svcDye] }, { itemId: itA, lengthM: 100, weightKg: 40, serviceIds: [svcDye] }] }, T.keeper);
    assert.equal(ret.statusCode, 200, ret.body);
    assert.equal((await call('POST', `/api/external-jobs/${job}/lifecycle/inventory-complete`, {}, T.keeper)).statusCode, 200);
    const res = await q("SELECT r.id, r.barcode FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id WHERE q.job_id=$1 ORDER BY r.barcode", [job]);
    const [R1, R2, R3, R4] = res.map((x) => x.id as string);
    assert.equal((await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [R1]))[0].c, 10, 'التوب الراجع يرث تكلفته الأصلية');
    await q("UPDATE fabric_rolls SET status='SOLD' WHERE id=$1", [R3]);          // بيع قبل وصول فاتورة المصنعية
    await q('UPDATE fabric_rolls SET length_m=40 WHERE id=$1', [R2]);            // بيع جزء من التوب
    await q('UPDATE fabric_rolls SET unit_cost=NULL, currency_code=NULL WHERE id=$1', [R4]); // بلا تكلفة أساس معلومة
    const lines = data<Array<{ id: string; service_name: string; billable_qty: number }>>(await call('GET', `${BL}/lines?supplierId=${s1}`));
    const lDye = lines.find((l) => l.service_name === 'صباغة')!, lEmb = lines.find((l) => l.service_name === 'تطريز')!;
    assert.deepEqual([lDye.billable_qty, lEmb.billable_qty], [400, 1]);
    assert.equal((await call('POST', `${BL}/lines/price`, { lines: [{ id: lDye.id, unitPrice: 0.5, currencyCode: 'USD' }, { id: lEmb.id, unitPrice: 30, currencyCode: 'USD' }] })).statusCode, 200);
    const mv0 = (await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n;
    const inv = async (ids: string[], no: string, extra: Record<string, unknown> = {}) => call('POST', `${BL}/invoices`, { supplierId: s1, supplierInvoiceNo: no, supplierInvoiceDate: '2026-11-30', lineIds: ids, ...extra });
    const i1 = await inv([lDye.id, lEmb.id], 'SUP-1');
    assert.equal(i1.statusCode, 201, i1.body);
    const I1 = data<Array<{ id: string; total: number; capitalized: number; expensed: number }>>(i1)[0];
    assert.deepEqual([I1.total, I1.capitalized, I1.expensed], [230, 100, 130], 'محمَّل 100 على المخزون (R1: 50+30 و R2: 20) والباقي 130 للمصروف');
    const costs = Object.fromEntries((await q('SELECT id, unit_cost::float AS c FROM fabric_rolls WHERE id = ANY($1::uuid[])', [[R1, R2, R3, R4]])).map((r) => [r.id, r.c]));
    assert.deepEqual([costs[R1], costs[R2], costs[R3], costs[R4]], [10.8, 10.5, 10, null], 'الخدمة على التوب المنفَّذ عليه فقط، والمباع والبلا تكلفة أساس لا يُعدَّلان');
    const je = await q(`SELECT jl.debit::float AS d, jl.credit::float AS c, jl.party_type FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.source_type='EXTERNAL_JOB_FEE' AND je.source_id=$1 ORDER BY jl.line_no`, [I1.id]);
    assert.deepEqual(je.map((x) => [x.d, x.c, x.party_type]).sort(), [[0, 230, 'SUPPLIER'], [100, 0, null], [130, 0, null]], 'مدين مخزون 100 + مدين مصروف 130 / دائن ذمة المورد 230');
    assert.equal((await q('SELECT count(*)::int AS n FROM external_service_cost_loads WHERE invoice_id=$1 AND reversed_at IS NULL', [I1.id]))[0].n, 5);
    assert.deepEqual((await q("SELECT expense_reason FROM external_service_cost_loads WHERE invoice_id=$1 AND expense_reason IS NOT NULL ORDER BY expense_reason", [I1.id])).map((x) => x.expense_reason), ['NO_BASE_COST', 'PARTIAL_SOLD', 'SOLD']);
    assert.equal((await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n, mv0, 'لا حركة مخزنية ولا تعديل كميات');
    // لا تحميل مزدوج: الفوترة نفسها مرفوضة، والمسار القديم مغلق
    assert.equal((await inv([lDye.id], 'SUP-1B')).statusCode, 409);
    assert.equal((await call('POST', `/api/external-jobs/${job}/lifecycle/service-pricing`, { lines: [] })).statusCode, 400);
    assert.equal((await call('POST', `/api/external-jobs/${job}/post-fee`, {})).statusCode, 400, 'ترحيل الأجرة القديم مغلق');
    // إلغاء الفاتورة يعكس القيد والتحميل
    assert.equal((await call('POST', `${BL}/invoices/${I1.id}/void`, {})).statusCode, 200);
    const back = Object.fromEntries((await q('SELECT id, unit_cost::float AS c FROM fabric_rolls WHERE id = ANY($1::uuid[])', [[R1, R2]])).map((r) => [r.id, r.c]));
    assert.deepEqual([back[R1], back[R2]], [10, 10], 'عُكس التحميل');
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_entries WHERE source_type='EXTERNAL_JOB_FEE_REVERSAL' AND source_id=$1", [I1.id]))[0].n, 1);
    // إعادة الفوترة ثم بيع جزء من البضاعة المحمَّل عليها: الإلغاء مرفوض (لا تعديل تلقائي لتكلفة مستهلكة)
    const i2 = await inv([lDye.id, lEmb.id], 'SUP-2'); assert.equal(i2.statusCode, 201, i2.body);
    const I2 = data<Array<{ id: string }>>(i2)[0].id;
    await q('UPDATE fabric_rolls SET length_m=60 WHERE id=$1', [R1]);
    assert.equal((await call('POST', `${BL}/invoices/${I2}/void`, {})).statusCode, 400);

    // ── 5) عملات مختلفة: التحويل بسعر الصرف المحاسبي المعتمد، دون جمع عملات مختلفة ──
    await q("UPDATE exchange_rates SET exchange_rate_to_usd=50 WHERE company_id=$1 AND currency_code='EGP'", [co]);
    const r5 = await mkRoll(100, 10);
    const d2 = await dispatch(s2, [{ serviceId: dye.id, quantity: 100, basis: 'METER' }], [r5]); assert.equal(d2.statusCode, 201, d2.body);
    const job2 = data<{ id: string }>(d2).id; const sv2 = (await q('SELECT id FROM external_job_services WHERE job_id=$1', [job2]))[0].id;
    assert.equal((await call('POST', `/api/external-jobs/${job2}/lifecycle/returns`, { requestId: randomUUID(), destinationWarehouseId: whFin, dyePaperNo: 'P-2', completedServiceIds: [sv2], lines: [{ itemId: itA, lengthM: 100, weightKg: 40 }] }, T.keeper)).statusCode, 200);
    await call('POST', `/api/external-jobs/${job2}/lifecycle/inventory-complete`, {}, T.keeper);
    const l2 = data<Array<{ id: string }>>(await call('GET', `${BL}/lines?jobId=${job2}`))[0];
    await call('POST', `${BL}/lines/price`, { lines: [{ id: l2.id, unitPrice: 25, currencyCode: 'EGP' }] });
    const i3 = data<Array<{ capitalized: number; currency: string }>>(await call('POST', `${BL}/invoices`, { supplierId: s2, supplierInvoiceNo: 'EG-1', supplierInvoiceDate: '2026-11-30', lineIds: [l2.id] }));
    assert.deepEqual([i3[0].currency, i3[0].capitalized], ['EGP', 2500]);
    const r5res = (await q('SELECT r.unit_cost::float AS c, r.currency_code AS cur FROM external_job_return_lines q JOIN fabric_rolls r ON r.id=q.result_roll_id WHERE q.job_id=$1', [job2]))[0];
    assert.deepEqual([r5res.c, r5res.cur], [10.5, 'USD'], '2500 جنيه ÷ 50 = 50 دولاراً ÷ 100 م = +0.5/م بعملة التوب');

    // ── 6) فاتورة خدمات مستقلة بلا إرسالية/استلام ──
    const rollsBefore = (await q('SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n, mvBefore = (await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n;
    const direct = (b: Record<string, unknown>, as = T.acc) => call('POST', `${BL}/direct-invoices`, { supplierId: s1, supplierInvoiceNo: 'D-1', supplierInvoiceDate: '2026-11-30', currencyCode: 'USD', unlinkedReason: 'خدمة صيانة مقدمة دون إرسالية', lines: [{ serviceId: dye.id, quantity: 2, pricingUnit: 'FIXED', unitPrice: 150 }], ...b }, as);
    assert.equal((await direct({}, T.keeper)).statusCode, 403);
    assert.equal((await direct({ unlinkedReason: '' })).statusCode, 400, 'سبب عدم الربط مطلوب');
    assert.equal((await direct({ lines: [{ serviceId: dye.id, quantity: 1, pricingUnit: 'METER', unitPrice: 1 }], supplierId: s3 })).statusCode, 400, 'مورد بلا خدمات مرتبطة');
    const dr = await direct({}); assert.equal(dr.statusCode, 201, dr.body);
    const DI = data<{ id: string; total: number }>(dr);
    assert.equal(DI.total, 300);
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.source_id=$1 AND jl.party_type='SUPPLIER' AND jl.credit=300", [DI.id]))[0].n, 1);
    assert.equal((await direct({})).statusCode, 409, 'نفس فاتورة المورد والعملة لا تتكرر');
    assert.deepEqual([(await q('SELECT count(*)::int AS n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n, (await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n], [rollsBefore, mvBefore], 'لا حركة مخزنية ولا صنف/توب وهمي');
    assert.equal((await call('POST', `${BL}/invoices/${DI.id}/void`, {})).statusCode, 200, 'يُلغى كأي فاتورة');

    // ── 7) استلام مرحّل: نفس منطق الاستلام الحالي، ومراجعة الرصيد الافتتاحي قبل أي مديونية ──
    assert.equal((await call('PUT', `${SE}/settings`, { legacyReceiptEnabled: true }, T.adm)).statusCode, 200);
    const lr = await call('POST', `${SE}/legacy-receipt`, { requestId: randomUUID(), supplierId: s2, serviceIds: [dye.id], supplierReceiptNo: 'OLD-1', destinationWarehouseId: whFin, billingStatus: 'UNBILLED', lines: [{ itemId: itA, lengthM: 50, weightKg: 20, defective: true, defectReason: 'DYE_HOUSE', responsibleParty: 'المصبغة' }] }, T.keeper);
    assert.equal(lr.statusCode, 201, lr.body);
    assert.equal((await q("SELECT status FROM fabric_rolls WHERE supplier_id=$1 AND barcode NOT LIKE 'K%' AND status='RESERVED'", [s2])).length, 1, 'العيب يحجز التوب للفحص بنفس منطق الاستلام الحالي');
    assert.equal((await call('POST', `${SE}/legacy-receipt`, { requestId: randomUUID(), supplierId: s2, serviceIds: [dye.id], supplierReceiptNo: 'OLD-2', destinationWarehouseId: whFin, lines: [{ itemId: itA, lengthM: 5, defective: true }] }, T.keeper)).statusCode, 400, 'نفس تحقق الجودة الحالي');
    const ll = data<Array<{ id: string; job_kind: string }>>(await call('GET', `${BL}/lines?supplierId=${s2}&status=PENDING`)).filter((l) => l.job_kind === 'LEGACY_RECEIPT');
    await call('POST', `${BL}/lines/price`, { lines: ll.map((l) => ({ id: l.id, unitPrice: 2, currencyCode: 'USD' })) });
    const gl = (await q('SELECT id FROM gl_accounts WHERE company_id=$1 AND is_posting ORDER BY code LIMIT 1', [co]))[0].id;
    const je0 = (await q("INSERT INTO journal_entries(company_id,entry_no,source_type,status) VALUES ($1,'OB-1','OPENING','POSTED') RETURNING id", [co]))[0].id;
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,debit,credit,currency_code) VALUES ($1,$2,1,$3,'SUPPLIER',$4,0,500,'USD')", [co, je0, gl, s2]);
    assert.deepEqual(data<Array<{ balance: number }>>(await call('GET', `${SE}/suppliers/${s2}/opening-balance`)).map((x) => x.balance), [500]);
    const invL = (extra: Record<string, unknown> = {}) => call('POST', `${BL}/invoices`, { supplierId: s2, supplierInvoiceNo: 'L-1', supplierInvoiceDate: '2026-11-30', lineIds: ll.map((l) => l.id), ...extra });
    assert.equal((await invL()).statusCode, 400, 'رصيد افتتاحي للمورد يلزم تأكيد مراجعته');
    const ok = await invL({ acknowledgeOpeningBalance: true }); assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(data<Array<{ capitalized: number }>>(ok)[0].capitalized, 0, 'لا تحميل على توب بلا أصل إرسال/تكلفة أساس');
    setPoolOverrideForTests(null);
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
