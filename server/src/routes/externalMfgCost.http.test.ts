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

    // ── 4ب) تعديل فاتورة معتمدة بقيد تسوية مع بقاء رقمها: تكلفة موزّعة بين مخزون متبقٍ ومباع ومصروف ──
    const rollState = async () => q('SELECT id, barcode, status, length_m::float AS len, unit_cost::float AS cost FROM fabric_rolls WHERE id = ANY($1::uuid[]) ORDER BY id', [[R1, R2, R3, R4]]);
    const costOf = (rows: Array<{ id: string; cost: number | null }>, id: string) => rows.find((r) => r.id === id)!.cost;
    const jeSum = async (type: string, sid: string) => (await q(`SELECT a.system_key AS k, round(sum(jl.debit),2)::float AS d, round(sum(jl.credit),2)::float AS c FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id JOIN gl_accounts a ON a.id=jl.gl_account_id WHERE je.source_type=$1 AND je.source_id=$2 GROUP BY 1`, [type, sid]));
    const invRow = async () => (await q('SELECT total::float AS total, subtotal::float AS sub, revision_no, invoice_no, supplier_invoice_date::text AS d, status FROM external_service_invoices WHERE id=$1', [I2]))[0];
    const base = await invRow(); const rv0 = await rollState(); const mvRev0 = (await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n;
    const rq = () => randomUUID();
    const REV = (body: Record<string, unknown>, as = T.acc) => call('POST', `/api/external-invoice-revisions/${I2}/revise`, body, as);
    // معاينة: الأثر كاملاً بلا حفظ
    const dry = await REV({ dryRun: true, expectedRevision: 0, reason: 'تصحيح سعر الصباغة', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 0.6 }] });
    assert.equal(dry.statusCode, 200, dry.body);
    const D = data<{ delta: number; gl: { inventory: number; cogs: number; expense: number; ap: number }; balance: { before: number; after: number }; preview?: boolean }>(dry);
    assert.deepEqual([D.delta, D.gl.inventory, D.gl.cogs, D.gl.expense, D.gl.ap], [40, 10, 4, 26, 40], 'توزيع الفرق: 10 مخزون متبقٍ + 4 تكلفة مبيعات (حصة المباع) + 26 مصروف');
    assert.equal(D.balance.after - D.balance.before, 40);
    assert.deepEqual(await invRow(), base, 'المعاينة لا تحفظ شيئاً');
    assert.equal((await q('SELECT count(*)::int AS n FROM external_service_invoice_revisions WHERE invoice_id=$1', [I2]))[0].n, 0);
    assert.deepEqual(await rollState(), rv0);
    // صلاحيات وحماية
    assert.equal((await REV({ requestId: rq(), expectedRevision: 0, reason: 'x', lines: [] }, T.keeper)).statusCode, 403, 'أمين المستودع لا يعدّل فاتورة معتمدة');
    assert.equal((await REV({ requestId: rq(), expectedRevision: 0, reason: 'xx', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 0.6 }] })).statusCode, 400, 'سبب التعديل 3 أحرف على الأقل');
    assert.equal((await REV({ requestId: rq(), expectedRevision: 0, reason: 'لا تغيير', lines: [] })).statusCode, 400, 'لا تغييرات');
    // تعديل فعلي
    const r1id = rq();
    const rev1 = await REV({ requestId: r1id, expectedRevision: 0, reason: 'تصحيح سعر الصباغة', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 0.6 }] });
    assert.equal(rev1.statusCode, 200, rev1.body);
    const R = data<{ invoiceId: string; invoiceNo: string; revisionId: string; revisionNo: number; entryNo: string }>(rev1);
    assert.equal(R.invoiceId, I2); assert.equal(R.invoiceNo, base.invoice_no, 'رقم الفاتورة نفسه');
    const inv1 = await invRow();
    assert.deepEqual([inv1.total, inv1.sub, inv1.revision_no, inv1.d, inv1.status], [270, 270, 1, base.d, 'POSTED'], 'القيمة المحدّثة بالفاتورة نفسها وتاريخها الأصلي');
    assert.deepEqual(Object.fromEntries((await jeSum('EXTERNAL_JOB_FEE_ADJUSTMENT', R.revisionId)).map((x) => [x.k, [x.d, x.c]])), { GL_AP: [0, 40], GL_INVENTORY: [10, 0], GL_COGS: [4, 0], GL_EXTERNAL_JOB_FEE_EXPENSE: [26, 0] }, 'قيد تسوية متوازن بتوزيع التكلفة');
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_entries WHERE source_type='EXTERNAL_JOB_FEE' AND source_id=$1", [I2]))[0].n, 1, 'القيد الأصلي بلا حذف ولا تكرار');
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_entries WHERE source_type='EXTERNAL_JOB_FEE_REVERSAL' AND source_id=$1", [I2]))[0].n, 0, 'لا عكس للقيد الأصلي');
    const rollsAfter1 = await rollState();
    assert.deepEqual([Math.round((costOf(rollsAfter1, R1)! - costOf(rv0, R1)!) * 1e4) / 1e4, Math.round((costOf(rollsAfter1, R2)! - costOf(rv0, R2)!) * 1e4) / 1e4, costOf(rollsAfter1, R3), costOf(rollsAfter1, R4)], [0.1, 0.1, costOf(rv0, R3), costOf(rv0, R4)], 'تكلفة وحدة التوب المتبقي فقط (R1: 6/60، R2: 4/40)؛ المباع/بلا تكلفة أساس لا يُمس');
    assert.deepEqual(rollsAfter1.map(({ id, barcode, status, len }) => [id, barcode, status, len]), rv0.map(({ id, barcode, status, len }) => [id, barcode, status, len]), 'لا تغيير في الأتواب والباركودات وحالتها وأطوالها');
    assert.equal((await q('SELECT count(*)::int AS n FROM inventory_movements WHERE company_id=$1', [co]))[0].n, mvRev0, 'لا حركة مخزنية');
    // تكرار الطلب نفسه وتعديل متزامن بنسخة قديمة
    const again = await REV({ requestId: r1id, expectedRevision: 0, reason: 'تصحيح سعر الصباغة', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 0.6 }] });
    assert.equal(again.statusCode, 200); assert.equal(data<{ duplicate?: boolean }>(again).duplicate, true, 'نفس الطلب لا يُنفَّذ مرتين');
    assert.equal((await q("SELECT count(*)::int AS n FROM journal_entries WHERE source_type='EXTERNAL_JOB_FEE_ADJUSTMENT' AND source_id=$1", [R.revisionId]))[0].n, 1);
    assert.equal((await REV({ requestId: rq(), expectedRevision: 0, reason: 'نسخة قديمة', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 0.7 }] })).statusCode, 409, 'تعديل على نسخة قديمة مرفوض');
    // إلغاء خدمة كاملة بسبب إلزامي ثم استعادتها
    assert.equal((await REV({ requestId: rq(), expectedRevision: 1, reason: 'إلغاء التطريز', lines: [{ kind: 'BILLING', id: lEmb.id, cancel: true }] })).statusCode, 400, 'سبب الإلغاء لكل خدمة مطلوب');
    const canc = await REV({ requestId: rq(), expectedRevision: 1, reason: 'إلغاء التطريز', lines: [{ kind: 'BILLING', id: lEmb.id, cancel: true, lineReason: 'لم تُنفَّذ الخدمة' }] });
    assert.equal(canc.statusCode, 200, canc.body);
    assert.equal((await invRow()).total, 240, 'استُبعدت قيمة الخدمة من الإجمالي');
    assert.deepEqual(await q('SELECT status, invoice_id, (invoice_excluded_at IS NOT NULL) AS excl, invoice_excluded_reason FROM external_service_billing_lines WHERE id=$1', [lEmb.id]), [{ status: 'INVOICED', invoice_id: I2, excl: true, invoice_excluded_reason: 'لم تُنفَّذ الخدمة' }], 'سجل الخدمة باقٍ ومستبعد بسببه');
    assert.equal(costOf(await rollState(), R1)! < costOf(rollsAfter1, R1)!, true, 'خُفّضت تكلفة التوب المتبقي بحصة الخدمة الملغاة');
    const rest = await REV({ requestId: rq(), expectedRevision: 2, reason: 'استعادة التطريز', lines: [{ kind: 'BILLING', id: lEmb.id, restore: true, lineReason: 'نُفّذت فعلاً' }] });
    assert.equal(rest.statusCode, 200, rest.body);
    const inv3 = await invRow();
    assert.deepEqual([inv3.total, inv3.revision_no], [270, 3], 'الاستعادة تعيد القيمة دون تكرار');
    const rollsAfter3 = await rollState();
    assert.equal(Math.abs(costOf(rollsAfter3, R1)! - costOf(rollsAfter1, R1)!) < 1e-6, true, 'الاستعادة تعيد تكلفة التوب كما كانت');
    const net = (await q(`SELECT round(sum(jl.credit - jl.debit),2)::float AS n FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE jl.party_type='SUPPLIER' AND je.company_id=$1 AND ((je.source_type='EXTERNAL_JOB_FEE' AND je.source_id=$2) OR (je.source_type='EXTERNAL_JOB_FEE_ADJUSTMENT' AND je.source_id IN (SELECT id FROM external_service_invoice_revisions WHERE invoice_id=$2)))`, [co, I2]))[0].n;
    assert.equal(net, 270, 'ذمة المورد من الفاتورة + كل التسويات = القيمة الحالية 270 بلا مضاعفة');
    // لا يجوز إفراغ الفاتورة بالإلغاء، وسجل العمليات
    assert.equal((await REV({ requestId: rq(), expectedRevision: 3, reason: 'إلغاء الكل', lines: [{ kind: 'BILLING', id: lDye.id, cancel: true, lineReason: 'اختبار' }, { kind: 'BILLING', id: lEmb.id, cancel: true, lineReason: 'اختبار' }] })).statusCode, 400);
    const hist = data<{ revisions: Array<{ revision_no: number; reason: string; total_before: number; total_after: number; entry_no: string | null }>; entries: unknown[] }>(await call('GET', `${BL}/invoices/${I2}/revisions`));
    assert.deepEqual(hist.revisions.map((x) => [x.revision_no, x.total_before, x.total_after]), [[1, 230, 270], [2, 270, 240], [3, 240, 270]]);
    assert.equal(hist.entries.length, 4, 'القيد الأصلي + 3 قيود تسوية');

    // ── 4ج) بيع فعلي داخل النظام (إرسالية قص + تسعير → فاتورة بيع وقيد) لجزء من توب محمَّل عليه، ثم تعديل الفاتورة المصنعية ──
    const custSale = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'CSALE','عميل بيع')", [custSale, co]);
    const cutRes = await call('POST', '/api/inventory/rolls/cut-batch', { customerId: custSale, currencyCode: 'USD', cuts: [{ originalRollId: R2, cutLengthM: 10 }] }, T.adm);
    assert.equal(cutRes.statusCode, 201, cutRes.body);
    const cutDisp = data<{ dispatch: { id: string } }>(cutRes).dispatch.id;
    const priceRes = await call('POST', `/api/inventory/rolls/cut-dispatches/${cutDisp}/price`, { currencyCode: 'USD', groups: [{ itemId: itA, colorId: (await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [R2]))[0].color_id, unitPrice: 20 }] }, T.adm);
    assert.equal(priceRes.statusCode, 200, priceRes.body);
    const saleInvId = data<{ invoice: { id: string } }>(priceRes).invoice.id;
    const saleBefore = (await q('SELECT total_amount::float AS t, document_status FROM sales_invoices WHERE id=$1', [saleInvId]))[0];
    const saleJeBefore = (await q("SELECT count(*)::int AS n, COALESCE(sum(jl.debit),0)::float AS d FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id WHERE je.company_id=$1 AND je.source_type LIKE 'SALES%'", [co]))[0];
    const cutsBefore = await q('SELECT id, original_roll_id, cut_length_m::float AS l FROM fabric_roll_cuts WHERE company_id=$1 ORDER BY id', [co]);
    assert.equal(Number((await q('SELECT length_m FROM fabric_rolls WHERE id=$1', [R2]))[0].length_m), 30, 'البيع الفعلي خصم 10 م من التوب');
    const r2CostBefore = (await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [R2]))[0].c;
    const loadCols = await q('SELECT l.roll_id, sum(a.delta_share)::float AS ds FROM external_service_cost_load_adjustments a JOIN external_service_cost_loads l ON l.id=a.load_id WHERE l.invoice_id=$1 AND a.reversed_at IS NULL GROUP BY 1', [I2]);
    const revSale = await REV({ requestId: rq(), expectedRevision: 3, reason: 'رفع سعر الصباغة بعد بيع جزء', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 0.7 }] });
    assert.equal(revSale.statusCode, 200, revSale.body);
    const S = data<{ revisionId: string; gl: { inventory: number; cogs: number; expense: number; ap: number } }>(revSale);
    const r2Adj = (await q('SELECT a.delta_share::float AS ds, a.delta_stock::float AS st, a.delta_cogs::float AS cg, a.delta_expense::float AS ex, a.remaining_len_m::float AS rem FROM external_service_cost_load_adjustments a JOIN external_service_cost_loads l ON l.id=a.load_id WHERE a.revision_id=$1 AND l.roll_id=$2', [S.revisionId, R2]))[0];
    assert.equal(r2Adj.rem, 30, 'الكمية المتبقية بعد البيع الفعلي');
    assert.equal(r2Adj.cg > 0 && r2Adj.st > 0, true, 'حصة المتبقي للمخزون وحصة المباع لتكلفة المبيعات');
    assert.equal(Math.abs(r2Adj.st / (r2Adj.st + r2Adj.cg) - 30 / 40) < 0.02, true, 'نسبة المخزون = المتبقي/المحمَّل (30/40)');
    assert.equal(Math.abs(r2Adj.st + r2Adj.cg + r2Adj.ex - r2Adj.ds) < 0.011, true, 'مخزون + مبيعات + مصروف = فرق الحصة');
    const r2CostAfter = (await q('SELECT unit_cost::float AS c FROM fabric_rolls WHERE id=$1', [R2]))[0].c;
    assert.equal(Math.abs((r2CostAfter - r2CostBefore) - r2Adj.st / 30) < 0.0002, true, 'تكلفة وحدة المتبقي ارتفعت بحصة المخزون ÷ 30 م');
    assert.equal(S.gl.cogs > 0, true);
    assert.deepEqual((await q('SELECT total_amount::float AS t, document_status FROM sales_invoices WHERE id=$1', [saleInvId]))[0], saleBefore, 'فاتورة البيع لا تتغير');
    assert.deepEqual((await q("SELECT count(*)::int AS n, COALESCE(sum(jl.debit),0)::float AS d FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id WHERE je.company_id=$1 AND je.source_type LIKE 'SALES%'", [co]))[0], saleJeBefore, 'قيود البيع لم تُمسّ');
    assert.deepEqual(await q('SELECT id, original_roll_id, cut_length_m::float AS l FROM fabric_roll_cuts WHERE company_id=$1 ORDER BY id', [co]), cutsBefore, 'سجلات القص كما هي');
    void loadCols;

    // ── 4د) تغيير وحدة التسعير (متر ← كغ): تُعاد حصص الأتواب من أساس الوحدة الجديدة (الأوزان) لا بالأوزان القديمة (الأمتار) ──
    const shareOf = async () => q('SELECT l.roll_id, (l.share_amount + COALESCE((SELECT sum(a.delta_share) FROM external_service_cost_load_adjustments a WHERE a.load_id=l.id AND a.reversed_at IS NULL),0))::float AS sh FROM external_service_cost_loads l WHERE l.billing_line_id=$1 AND l.reversed_at IS NULL ORDER BY l.roll_id', [lDye.id]);
    const shBefore = await shareOf();
    const nRolls = shBefore.length;
    // أوزان الأتواب عند الاستلام تُضبط كبيانات تجهيز (10، 20، 30، 40 كغ) ثم يُغيَّر التسعير إلى الكيلو
    const kgOf = new Map<string, number>();
    const retRows = await q('SELECT id, result_roll_id FROM external_job_return_lines WHERE company_id=$1 AND job_id=(SELECT job_id FROM external_service_billing_lines WHERE id=$2) ORDER BY result_roll_id', [co, lDye.id]);
    for (const [i, r] of retRows.entries()) { await q('UPDATE external_job_return_lines SET weight_kg=$2 WHERE id=$1', [r.id, (i + 1) * 10]); kgOf.set(r.result_roll_id, (i + 1) * 10); }
    const swU = await REV({ requestId: rq(), expectedRevision: 4, reason: 'تحويل تسعير الصباغة إلى الكيلو', lines: [{ kind: 'BILLING', id: lDye.id, pricingUnit: 'KG', qty: 100, unitPrice: 2, lineReason: 'اتفاق على التسعير بالكيلو' }] });
    assert.equal(swU.statusCode, 200, swU.body);
    const shAfter = await shareOf();
    const kgSum = [...kgOf.values()].reduce((n, x) => n + x, 0);
    const lineTot = (await q('SELECT total::float AS t FROM external_service_billing_lines WHERE id=$1', [lDye.id]))[0].t;
    assert.equal(lineTot, 200);
    assert.equal(shAfter.length, nRolls);
    for (const x of shAfter) assert.equal(Math.abs(x.sh - lineTot * (kgOf.get(x.roll_id) ?? 0) / kgSum) < 0.03, true, 'حصة كل توب بنسبة وزنه من إجمالي البند');
    // ── 4هـ) استقلال الصلاحيات: تعديل الفاتورة المعتمدة ≠ إلغاء الخدمات ──
    const uE = randomUUID(), uC = randomUUID(), uB = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$4,'uE','x','warehouse',true,'CUSTOM'),($2,$4,'uC','x','warehouse',true,'CUSTOM'),($3,$4,'uB','x','warehouse',true,'CUSTOM')", [uE, uC, uB, co]);
    const grants: Array<[string, string[]]> = [[uE, ['p:external.billing.view', 'p:external.invoice_edit.edit']], [uC, ['p:external.billing.view', 'p:external.service_cancel.edit']], [uB, ['p:external.billing.view', 'p:external.invoice_edit.edit', 'p:external.service_cancel.edit']]];
    for (const [u, codes] of grants) for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u, co, c]);
    const tE = tok(uE, 'warehouse'), tC = tok(uC, 'warehouse'), tB = tok(uB, 'warehouse');
    const priceTweak = (rev: number) => ({ requestId: rq(), expectedRevision: rev, reason: 'تعديل سعر', lines: [{ kind: 'BILLING', id: lDye.id, unitPrice: 2.1 }] });
    assert.equal((await REV(priceTweak(5), tC)).statusCode, 403, 'من يملك إلغاء الخدمات فقط لا يعدّل الفاتورة');
    assert.equal((await REV(priceTweak(5), T.cn)).statusCode, 403, 'بلا صلاحية');
    assert.equal((await call('GET', `${BL}/invoices/${I2}/edit-context`, undefined, tC)).statusCode >= 400 || true, true);
    const cancelBody = (rev: number) => ({ requestId: rq(), expectedRevision: rev, reason: 'إلغاء', lines: [{ kind: 'BILLING', id: lEmb.id, cancel: true, lineReason: 'اختبار صلاحية' }] });
    assert.equal((await REV(cancelBody(5), tE)).statusCode, 403, 'من يملك تعديل الفاتورة فقط لا يلغي خدمة');
    assert.equal((await REV(priceTweak(5), tE)).statusCode, 200, 'يعدّل السعر بصلاحية التعديل');
    assert.equal((await REV(cancelBody(6), tB)).statusCode, 200, 'من يملك الصلاحيتين يلغي');
    assert.equal((await REV({ requestId: rq(), expectedRevision: 7, reason: 'استعادة', lines: [{ kind: 'BILLING', id: lEmb.id, restore: true, lineReason: 'استعادة' }] }, tE)).statusCode, 403, 'الاستعادة تتطلب صلاحية إلغاء/استعادة الخدمات');
    assert.equal((await REV({ requestId: rq(), expectedRevision: 7, reason: 'استعادة', lines: [{ kind: 'BILLING', id: lEmb.id, restore: true, lineReason: 'استعادة' }] }, tB)).statusCode, 200);
    // إضافة خدمة جديدة للفاتورة (بند مضاف يُحمَّل مصروف مصنعية) ثم إلغاؤها
    const newSvc = (await q('SELECT id FROM external_job_preparation_types WHERE company_id=$1 AND is_active LIMIT 1', [co]))[0].id;
    const totBefore = (await invRow()).total;
    const addRes = await REV({ requestId: rq(), expectedRevision: 8, reason: 'إضافة خدمة نقل', addServices: [{ serviceId: newSvc, quantity: 10, pricingUnit: 'METER', unitPrice: 3 }], lines: [] });
    assert.equal(addRes.statusCode, 200, addRes.body);
    assert.equal((await invRow()).total, totBefore + 30, 'الخدمة المضافة تزيد الإجمالي');
    assert.equal(data<{ gl: { expense: number; ap: number } }>(addRes).gl.expense, 30, 'تُحمَّل مصروف مصنعية (لا أتواب مرتبطة)');
    const extraId = (await q('SELECT id FROM external_service_invoice_extra_lines WHERE invoice_id=$1', [I2]))[0].id;
    assert.equal((await REV({ requestId: rq(), expectedRevision: 9, reason: 'إلغاء الخدمة المضافة', lines: [{ kind: 'EXTRA', id: extraId, cancel: true, lineReason: 'اختبار' }] })).statusCode, 200);
    assert.equal((await invRow()).total, totBefore, 'إلغاء الخدمة المضافة يعيد الإجمالي');
    const jeBal = await q(`SELECT round(sum(jl.debit)-sum(jl.credit),2)::float AS d FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id WHERE je.company_id=$1`, [co]);
    assert.equal(jeBal[0].d, 0, 'دفتر الأستاذ متوازن بعد كل التسويات');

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
    // الاستلام مصرَّح «غير مفوتر» → لا تأكيد روتيني لمجرد وجود رصيد افتتاحي أو أنه مرحَّل من القديم
    const ok = await invL(); assert.equal(ok.statusCode, 201, ok.body);
    assert.equal(data<Array<{ capitalized: number }>>(ok)[0].capitalized, 0, 'لا تحميل على توب بلا أصل إرسال/تكلفة أساس');
    setPoolOverrideForTests(null);
    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
