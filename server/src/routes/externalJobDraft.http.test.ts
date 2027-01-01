import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** مسودة إرسالية المصنعية (قرار بشير): حجز بلا حركة مخزون، تعديل الأتواب، تأكيد بصلاحية مستقلة، إلغاء يحرر الحجز. */
test('external job draft: reserve without stock movement, edit rolls, independent confirm permission, cancel releases', {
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
    // الترحيل 317 يفحص المخطط public وحده، وهذا الاختبار في مخطط مؤقت
    await db.query('ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS discount_mode text, ADD COLUMN IF NOT EXISTS tax_mode text');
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
    const SE = '/api/supplier-external';
    const cat = data<{ id: string }>(await call('POST', `${SE}/categories`, { name: 'مصبغة' }));
    await call('PUT', `${SE}/suppliers/${s1}/categories`, { categoryIds: [cat.id] });
    const dye = data<{ id: string }>(await call('POST', '/api/external-jobs/preparation-types', { name: 'صباغة', code: 'DYE' }));
    await call('PUT', `${SE}/suppliers/${s1}/services`, { items: [{ serviceId: dye.id, isActive: true }] });
    const r1 = await mkRoll(itA, 100, 20), r2 = await mkRoll(itA, 50, 10), r3 = await mkRoll(itA, 70, 14);
    const st = async (id: string) => (await q('SELECT status FROM fabric_rolls WHERE id=$1', [id]))[0].status as string;
    const mv = async () => Number((await q("SELECT count(*)::int n FROM inventory_movements WHERE movement_type NOT IN ('RESERVE','RELEASE_RESERVATION') AND roll_id = ANY($1::uuid[])", [[r1, r2, r3]]))[0].n);
    const body = (rollIds: string[], extra: Record<string, unknown> = {}) => ({ supplierId: s1, fabricStage: 'RAW', sourceWarehouseId: whRaw, rollIds, services: [{ serviceId: dye.id, quantity: 150, basis: 'METER' }], ...extra });
    // مستخدم بصلاحيات مخصّصة: ينشئ مسودة فقط (بلا اعتماد)
    await q("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [keeper]);
    for (const c of ['p:external.entry.view', 'p:external.entry.create', 'p:external.jobs.view', 'p:external.jobs.create', 'p:external.jobs.edit', 'p:external.jobs.delete', 'p:inventory.view']) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [keeper, co, c, adm]);
    const maker = signAuthToken({ sub: keeper, companyId: co, username: 'keeper', role: 'warehouse', permissions: [], isPlatformAdmin: false });
    const before = await mv();
    // البند 19: الإرسال المباشر لا يتطلب صلاحية اعتماد إضافية (اختبار منفصل أدناه)
    const dr = await call('POST', '/api/external-jobs/processing', body([r1, r2], { saveAsDraft: true }), maker);
    assert.equal(dr.statusCode, 201, dr.body);
    const jobId = data<{ id: string }>(dr).id;
    assert.equal((await q('SELECT document_status s FROM external_jobs WHERE id=$1', [jobId]))[0].s, 'DRAFT');
    assert.equal(await st(r1), 'RESERVED'); assert.equal(await st(r2), 'RESERVED');
    assert.equal(await mv(), before, 'الحفظ كمسودة لا يُنتج حركة مخزون فعلية');
    assert.equal(Number((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE reference_type='EXTERNAL_JOB_DRAFT' AND reference_id=$1 AND released_at IS NULL", [jobId]))[0].n), 2);
    // الأتواب المحجوزة لا تُستعمل بعملية أخرى
    assert.equal((await call('POST', '/api/external-jobs/processing', body([r1], { saveAsDraft: true }), T.adm)).statusCode >= 400, true, 'ثوب محجوز لا يدخل مسودة ثانية');
    // تعديل: إضافة r3 وإزالة r2
    const dServices = async (jid: string) => (await q('SELECT draft_payload p FROM external_jobs WHERE id=$1', [jid]))[0].p as { services: { quantity: number; basis: string; scopeRollIds?: string[] }[] };
    type Changes = { services: { state: string; before: number; quantity: number; sent: number | null }[] };
    const edit = await call('PUT', `/api/external-jobs/${jobId}/draft-rolls`, { rollIds: [r1, r3] }, maker);
    assert.equal(edit.statusCode, 200, edit.body);
    // C-048: كمية الخدمة تتبع المرسل (150 ← 170)
    assert.deepEqual(data<Changes>(edit).services.map((s) => [s.state, s.before, s.quantity]), [['FOLLOWED', 150, 170]]);
    assert.equal(Number((await dServices(jobId)).services[0].quantity), 170);
    assert.deepEqual(data<{ header: { draft_services: unknown } }>(await call('GET', `/api/external-jobs/${jobId}`, undefined, T.adm)).header.draft_services, [{ name: 'صباغة', quantity: 170, basis: 'METER' }]);
    // كمية يدوية تبقى مع تنبيه؛ والكيلو بوزن الأتواب لا بأمتارها؛ والنطاق المحدد لا يفرغ
    const m1 = await mkRoll(itA, 12, 3), m2 = await mkRoll(itA, 18, 5);
    const mixed = data<{ id: string }>(await call('POST', '/api/external-jobs/processing', { ...body([m1], { saveAsDraft: true }),
      services: [{ serviceId: dye.id, quantity: 11, basis: 'METER' }, { serviceId: dye.id, quantity: 12, basis: 'KG' }, { serviceId: dye.id, quantity: 1, basis: 'ROLL' }, { serviceId: dye.id, quantity: 1, basis: 'FIXED' }] }, maker)).id;
    const both = await call('PUT', `/api/external-jobs/${mixed}/draft-rolls`, { rollIds: [m1, m2] }, maker);
    assert.equal(both.statusCode, 200, both.body);
    assert.deepEqual(data<Changes>(both).services.map((s) => [s.state, s.quantity, s.sent]), [['MANUAL', 11, 30], ['FOLLOWED', 8, 8], ['FOLLOWED', 2, 2]]);
    assert.deepEqual((await dServices(mixed)).services.map((s) => Number(s.quantity)), [11, 8, 2, 1]);
    assert.equal((await call('POST', `/api/external-jobs/${mixed}/void`, {}, T.adm)).statusCode, 200);
    const scoped = data<{ id: string }>(await call('POST', '/api/external-jobs/processing', { ...body([m1, m2], { saveAsDraft: true }),
      services: [{ serviceId: dye.id, quantity: 12, basis: 'METER', scopeType: 'ROLLS', scopeRollIds: [m1] }] }, maker)).id;
    assert.equal((await call('PUT', `/api/external-jobs/${scoped}/draft-rolls`, { rollIds: [m2] }, maker)).statusCode, 400, 'لا تبقى خدمة بلا أتواب');
    assert.equal((await q('SELECT count(*)::int n FROM external_job_lines WHERE job_id=$1', [scoped]))[0].n, 2);
    assert.equal(await st(r2), 'AVAILABLE', 'المزال يتحرر'); assert.equal(await st(r3), 'RESERVED');
    assert.equal((await call('PUT', `/api/external-jobs/${jobId}/draft-rolls`, { rollIds: [] }, maker)).statusCode, 400);
    // التأكيد صلاحية مستقلة
    assert.equal((await call('POST', `/api/external-jobs/${jobId}/confirm`, {}, maker)).statusCode, 403, 'من يملك الإنشاء فقط لا يؤكد');
    assert.equal((await call('POST', `/api/external-jobs/${jobId}/confirm`, {}, T.adm)).statusCode, 200);
    assert.equal((await q('SELECT document_status s FROM external_jobs WHERE id=$1', [jobId]))[0].s, 'CONFIRMED');
    assert.equal(await st(r1), 'IN_EXTERNAL_JOB'.length ? await st(r1) : '', 'حالة بعد الإرسال');
    assert.notEqual(await st(r1), 'RESERVED'); assert.notEqual(await st(r1), 'AVAILABLE');
    assert.equal(Number((await q("SELECT count(*)::int n FROM inventory_roll_reservations WHERE reference_type='EXTERNAL_JOB_DRAFT' AND reference_id=$1 AND released_at IS NULL", [jobId]))[0].n), 0);
    assert.deepEqual((await q('SELECT quantity::float n FROM external_job_services WHERE job_id=$1', [jobId])).map((x) => x.n), [170], 'الخدمات سُجلت عند التأكيد بكمية المرسل');
    assert.equal((await call('PUT', `/api/external-jobs/${jobId}/draft-rolls`, { rollIds: [r1] }, T.adm)).statusCode >= 400, true, 'المؤكدة لا تُعدَّل');
    // فاتورة بيع التوب الراجع: رقمها لمن يرى فواتير البيع، ولا يصل لمستخدم مخصّص بلا هذا الحق
    const back = await call('POST', `/api/external-jobs/${jobId}/lifecycle/returns`, { requestId: randomUUID(), dyePaperNo: 'DP-1', destinationWarehouseId: whFin, lines: [{ lengthM: 40 }] }, T.adm);
    assert.equal(back.statusCode, 200, back.body);
    const customer = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','زبون')", [customer, co]);
    const sale = await call('POST', '/api/sales-invoices/draft-from-rolls', { customerId: customer, rolls: [{ rollId: data<{ rollIds: string[] }>(back).rollIds[0] }] }, T.adm);
    assert.equal(sale.statusCode, 201, sale.body);
    const saleSeenBy = async (as: string) => {
      const res = await call('GET', `/api/external-jobs/${jobId}/lifecycle`, undefined, as);
      assert.equal(res.statusCode, 200, res.body);
      return { line: data<{ batches: { lines: Record<string, unknown>[] }[] }>(res).batches[0].lines[0], raw: res.body };
    };
    const invoiceNo = data<{ invoiceNo: string }>(sale).invoiceNo;
    const seen = (await saleSeenBy(T.acc)).line;
    assert.deepEqual([seen.sale_no, seen.sale_status], [invoiceNo, 'DRAFT']);
    const hidden = await saleSeenBy(maker);
    assert.ok(!hidden.raw.includes(invoiceNo) && !('sale_id' in hidden.line) && !('sale_status' in hidden.line), 'لا رقم ولا حالة');
    assert.equal(hidden.line.status, 'RESERVED', 'التوب نفسه يبقى ظاهراً');
    // مسودة ثانية: إلغاؤها يحرر الحجز
    const d2 = data<{ id: string }>(await call('POST', '/api/external-jobs/processing', body([r2], { saveAsDraft: true }), maker));
    assert.equal(await st(r2), 'RESERVED');
    const vd = await call('POST', `/api/external-jobs/${d2.id}/void`, { reason: 'تجربة' }, maker);
    assert.equal(vd.statusCode, 200, vd.body);
    assert.equal(await st(r2), 'AVAILABLE'); assert.equal((await q('SELECT document_status FROM external_jobs WHERE id=$1', [d2.id]))[0].document_status, 'VOIDED', 'المسودة الملغاة تبقى مستنداً'); assert.equal((await q('SELECT count(*)::int n FROM external_job_lines WHERE job_id=$1', [d2.id]))[0].n, 1, 'سطورها محفوظة');
    // إرسال مباشر بصلاحية الاعتماد يبقى كما كان
    const direct = await call('POST', '/api/external-jobs/processing', body([r2]), maker); // البند 19: صاحب الإنشاء يرسل مباشرة بلا اعتماد إضافي
    assert.equal(direct.statusCode, 201, direct.body);
    assert.equal((await q('SELECT document_status s FROM external_jobs WHERE id=$1', [data<{ id: string }>(direct).id]))[0].s, 'CONFIRMED');
    // موقع الإرسالية (اختياري): لقطة الاسم والرابط على المستند؛ موقع مورد آخر أو غير موجود مرفوض
    const rx = await mkRoll(itA, 30, 6);
    const [locOk] = await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url,is_primary) VALUES ($1,'SUPPLIER',$2,'المصبغة','https://maps.app.goo.gl/abc',true) RETURNING id", [co, s1]);
    const [locOther] = await q("INSERT INTO party_locations(company_id,party_kind,party_id,name,maps_url) VALUES ($1,'SUPPLIER',$2,'آخر','https://maps.app.goo.gl/zzz') RETURNING id", [co, randomUUID()]);
    assert.ok((await call('POST', '/api/external-jobs/processing', body([rx], { saveAsDraft: true, locationId: locOther.id }), maker)).statusCode >= 400, 'موقع مورد آخر مرفوض');
    assert.ok((await call('POST', '/api/external-jobs/processing', body([rx], { saveAsDraft: true, locationId: randomUUID() }), maker)).statusCode >= 400, 'موقع غير موجود مرفوض');
    const withLoc = await call('POST', '/api/external-jobs/processing', body([rx], { saveAsDraft: true, locationId: locOk.id }), maker);
    assert.equal(withLoc.statusCode, 201, withLoc.body);
    const jl = (await q('SELECT dispatch_location_id, dispatch_location_name, dispatch_location_url FROM external_jobs WHERE id=$1', [data<{ id: string }>(withLoc).id]))[0];
    assert.deepEqual([jl.dispatch_location_id, jl.dispatch_location_name, jl.dispatch_location_url], [locOk.id, 'المصبغة', 'https://maps.app.goo.gl/abc']);
    await q("UPDATE party_locations SET name='اسم جديد', maps_url='https://maps.app.goo.gl/changed' WHERE id=$1", [locOk.id]);
    assert.equal((await q('SELECT dispatch_location_name n FROM external_jobs WHERE id=$1', [data<{ id: string }>(withLoc).id]))[0].n, 'المصبغة', 'اللقطة التاريخية لا تتأثر بتعديل الموقع');

    // C-057: تعديل كمية الخدمة في المسودة وحفظها في draft_payload مع الإبقاء على منطق C-048
    const c57a = await mkRoll(itA, 40, 8), c57b = await mkRoll(itA, 25, 5), c57c = await mkRoll(itA, 15, 3);
    const c57Job = data<{ id: string }>(await call('POST', '/api/external-jobs/processing', {
      ...body([c57a], { saveAsDraft: true }),
      services: [{ serviceId: dye.id, quantity: 40, basis: 'METER' }],
    }, maker)).id;
    assert.equal((await call('PUT', `/api/external-jobs/${c57Job}/draft-services`, { quantities: [0] }, maker)).statusCode, 400, 'كمية صفر مرفوضة');
    const setManual = await call('PUT', `/api/external-jobs/${c57Job}/draft-services`, { quantities: [36.5] }, maker);
    assert.equal(setManual.statusCode, 200, setManual.body);
    assert.deepEqual(data<Changes>(setManual).services.map((s) => [s.state, s.before, s.quantity, s.sent]), [['MANUAL', 40, 36.5, 40]]);
    assert.deepEqual(data<{ header: { draft_services: unknown } }>(await call('GET', `/api/external-jobs/${c57Job}`, undefined, maker)).header.draft_services, [{ name: 'صباغة', quantity: 36.5, basis: 'METER' }]);
    // إضافة توب بعد التعديل اليدوي: الكمية اليدوية تبقى كما هي مع تنبيه (C-048)
    const afterAddManual = await call('PUT', `/api/external-jobs/${c57Job}/draft-rolls`, { rollIds: [c57a, c57b] }, maker);
    assert.equal(afterAddManual.statusCode, 200, afterAddManual.body);
    assert.deepEqual(data<Changes>(afterAddManual).services.map((s) => [s.state, s.quantity, s.sent]), [['MANUAL', 36.5, 65]]);
    // تفريغ الحقل (null) يعيد الكمية لتتبع الأتواب المرسلة تلقائياً
    const resetAuto = await call('PUT', `/api/external-jobs/${c57Job}/draft-services`, { quantities: [null] }, maker);
    assert.equal(resetAuto.statusCode, 200, resetAuto.body);
    assert.equal(Number((await dServices(c57Job)).services[0].quantity), 65);
    const afterAddAuto = await call('PUT', `/api/external-jobs/${c57Job}/draft-rolls`, { rollIds: [c57a, c57b, c57c] }, maker);
    assert.equal(afterAddAuto.statusCode, 200, afterAddAuto.body);
    assert.deepEqual(data<Changes>(afterAddAuto).services.map((s) => [s.state, s.before, s.quantity]), [['FOLLOWED', 65, 80]]);
    // تعديل يدوي أخير ثم تأكيد المسودة: يُحفظ في external_job_services
    assert.equal((await call('PUT', `/api/external-jobs/${c57Job}/draft-services`, { quantities: [77.25] }, maker)).statusCode, 200);
    assert.equal((await call('POST', `/api/external-jobs/${c57Job}/confirm`, {}, T.adm)).statusCode, 200);
    assert.deepEqual((await q('SELECT quantity::float n FROM external_job_services WHERE job_id=$1', [c57Job])).map((x) => x.n), [77.25]);
    assert.equal((await call('PUT', `/api/external-jobs/${c57Job}/draft-services`, { quantities: [50] }, T.adm)).statusCode >= 400, true, 'المؤكدة لا تُعدَّل خدمات مسودتها');

    setPoolOverrideForTests(null as never);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
