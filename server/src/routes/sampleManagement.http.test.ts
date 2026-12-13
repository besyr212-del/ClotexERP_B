import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('samples: numbering, gates, versions, finance hiding, approve, convert to order, trial from order line, custody', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'sales', ['customers.view', 'customers.manage']), ac: tok(ac, 'accountant', ['customers.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    const cust = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ')", [cust, co]);
    const wkc = as('wk'), nb = as('nb'), adm = as('admin');
    const S = '/api/samples';
    assert.equal((await nb('GET', S)).statusCode, 403);
    assert.equal((await wkc('POST', S, { sourceKind: 'VERBAL', purposes: ['QUOTE'] })).statusCode, 400, 'عميل أو عميل محتمل مطلوب');
    const c1 = await wkc('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['TECH_ANALYSIS', 'COSTING', 'TRIAL'], materialName: 'COMO جديد',
      colors: [{ name: 'أسود', code: 'V5', qty: 1000 }, { name: 'بني', code: 'V7', qty: 500 }], spec: { gsm: 180, composition: '100% قطن' } });
    assert.equal(c1.statusCode, 201, c1.body);
    const s1 = c1.json().data.id as string;
    assert.equal(c1.json().data.sampleNo, 'SMP-00001'); assert.equal(c1.json().data.barcode, 'SMP000001');
    const c2 = await wkc('POST', S, { sourceKind: 'VERBAL', prospectName: 'عميل محتمل', purposes: ['QUOTE'], materialName: 'قماش عرض سعر' });
    assert.equal(c2.json().data.sampleNo, 'SMP-00002');
    const det = async (id: string, who = wkc) => (await who('GET', `${S}/${id}`)).json().data;
    assert.deepEqual((await det(s1)).sample.required_stages, ['TECH_REVIEW', 'COSTING', 'TRIAL']);

    // بوابات المراحل الإلزامية
    assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: 'AWAITING_DECISION' })).statusCode, 409);
    assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: 'QUOTED' })).statusCode, 409);
    assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: 'APPROVED' })).statusCode, 400, 'الاعتماد ليس عبر الحالة');
    // تعديل مقصود (تصحيح دورة العمل): الانتقال من سجل العينات لا يُنجز المراحل؛ الإنجاز فقط عبر إنهاء المهمة/اعتماد التسعير من مساحة القسم
    for (const st of ['TECH_REVIEW', 'COSTING', 'TRIAL', 'QC']) assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: st })).statusCode, 200, st);
    assert.deepEqual([...(await det(s1)).sample.done_stages], [], 'التنقل لا يعني إنجاز المراحل');
    assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: 'QUOTED' })).statusCode, 409, 'لا عرض سعر بلا تسعير معتمد');
    assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: 'AWAITING_DECISION' })).statusCode, 409, 'لا انتظار قرار والمراحل غير منجزة');
    // الإنجاز بلا مهمة يتطلب تخطياً صريحاً بسبب مكتوب
    assert.equal((await adm('POST', `${S}/${s1}/status`, { status: 'AWAITING_DECISION', skip: ['TECH_REVIEW', 'COSTING', 'TRIAL'] })).statusCode >= 400, true, 'التخطي بلا سبب مرفوض');
    assert.equal((await adm('POST', `${S}/${s1}/status`, { status: 'AWAITING_DECISION', skip: ['TECH_REVIEW', 'COSTING', 'TRIAL'], note: 'تخطي إداري موثق' })).statusCode, 200);

    // المالية: المبيعات لا تكتب التكلفة ولا ترى السعر؛ المدير يكتب ويرى
    const v1 = (await det(s1)).versions[0].id as string;
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { costAmount: 5 })).statusCode, 403);
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { priceAmount: 9 })).statusCode, 403);
    assert.equal((await adm('PUT', `${S}/${s1}/versions/${v1}`, { costAmount: 5, costCurrency: 'USD', priceAmount: 9, priceCurrency: 'USD' })).statusCode, 200);
    // جداول السدى/اللحمة: نظام النمرة إلزامي وصالح والنمرة رقم موجب
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { spec: { gsm: 180, warp: [{ yarn: 'قطن', countSystem: 'XX', count: 30 }] } })).statusCode, 400);
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { spec: { gsm: 180, weft: [{ yarn: 'قطن', countSystem: 'Ne', count: -1 }] } })).statusCode, 400);
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { spec: { gsm: 180, composition: '100% قطن', warp: [{ yarn: 'قطن', countSystem: 'Ne', count: 30, density: '120' }], weft: [{ yarn: 'بوليستر', countSystem: 'DENIER', count: 150 }] } })).statusCode, 200);
    assert.equal(((await det(s1)).versions[0].spec.warp as any[])[0].countSystem, 'Ne');
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { spec: { gsm: 180, finishing_services: [{ service: '  ' }] } })).statusCode, 400, 'خدمة بلا اسم');
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { spec: { gsm: 180, composition: '100% قطن', gsm_raw: '170', finishing_services: [{ service: 'صباغة', notes: 'تفاعلي' }] } })).statusCode, 200);
    assert.equal(((await det(s1)).versions[0].spec.finishing_services as any[])[0].service, 'صباغة');
    const asSales = (await det(s1)).versions[0], asAdmin = (await det(s1, adm)).versions[0];
    assert.equal('cost_amount' in asSales, false); assert.equal('price_amount' in asSales, false);
    assert.equal(Number(asAdmin.cost_amount), 5); assert.equal(Number(asAdmin.price_amount), 9);
    assert.equal(JSON.stringify((await wkc('GET', S)).json()).includes('cost_amount'), false);

    // تعديل مقصود: لا فحص جودة مستقل إلزامي؛ التجربة غير الناجحة وحدها تمنع الاعتماد
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { qaResult: 'FAIL', qaNotes: 'فشلت' })).statusCode, 200);
    assert.equal((await wkc('POST', `${S}/${s1}/versions/${v1}/approve`, { decision: 'APPROVED' })).statusCode, 409);
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { qaResult: 'PASS', qaNotes: 'ممتاز' })).statusCode, 200);
    assert.equal((await wkc('POST', `${S}/${s1}/versions/${v1}/approve`, { decision: 'APPROVED' })).statusCode, 200);
    assert.equal((await det(s1)).sample.status, 'APPROVED');
    // بعد القرار: لا تعديل على الإصدار، ويلزم إصدار جديد بسبب
    assert.equal((await wkc('PUT', `${S}/${s1}/versions/${v1}`, { qaNotes: 'x' })).statusCode, 409);

    // بعد الاعتماد: لا تغيير مرحلة اعتباطي
    assert.equal((await wkc('POST', `${S}/${s1}/status`, { status: 'TRIAL' })).statusCode, 409, 'مرحلة بعد الاعتماد');
    assert.equal((await det(s1)).sample.status, 'APPROVED');

    // سلامة التسجيل: عينة فارغة مرفوضة، والمسودة تُسجَّل بعد استكمالها
    assert.equal((await wkc('POST', S, { sourceKind: 'INTERNAL' })).statusCode, 400, 'بلا غرض');
    assert.equal((await wkc('POST', S, { sourceKind: 'INTERNAL', purposes: ['TECH_ANALYSIS'] })).statusCode, 400, 'بلا خامة ولا وصف');
    const dr = await wkc('POST', S, { sourceKind: 'INTERNAL', draft: true });
    assert.equal(dr.statusCode, 201, dr.body);
    const drId = dr.json().data.id as string;
    assert.equal((await det(drId)).sample.status, 'DRAFT');
    assert.equal((await wkc('POST', `${S}/${drId}/status`, { status: 'TECH_REVIEW' })).statusCode, 409, 'مسودة');
    assert.equal((await wkc('POST', `${S}/${drId}/submit`, {})).statusCode, 400, 'مسودة فارغة');
    assert.equal((await wkc('PUT', `${S}/${drId}`, { purposes: ['TECH_ANALYSIS'], materialName: 'خامة مسودة' })).statusCode, 200);
    assert.equal((await wkc('POST', `${S}/${drId}/submit`, {})).statusCode, 200);
    assert.equal((await det(drId)).sample.status, 'TECH_REVIEW');
    assert.equal((await wkc('POST', `${S}/${drId}/submit`, {})).statusCode, 409, 'ليست مسودة');
    // اعتماد عينة بلا بيانات فنية مرفوض
    assert.equal((await adm('POST', `${S}/${drId}/status`, { status: 'AWAITING_DECISION', skip: ['TECH_REVIEW'], note: 'تخطي موثق للاختبار' })).statusCode, 200);
    const vE = (await det(drId)).versions[0].id as string;
    assert.equal((await wkc('POST', `${S}/${drId}/versions/${vE}/approve`, { decision: 'APPROVED' })).statusCode, 409, 'عينة فارغة');

    // تحويل إلى طلبية: مسودة بسطرين، مرجع العينة بالمتابعة، والعينة CONVERTED
    const cv = await wkc('POST', `${S}/${s1}/convert`, {});
    assert.equal(cv.statusCode, 200, cv.body);
    const lines = await q('SELECT color_name,length::float,reference_barcode,price::float FROM customer_order_lines WHERE order_id=$1 ORDER BY line_no', [cv.json().data.orderId]);
    assert.deepEqual(lines.map((l) => [l.color_name, l.length, l.reference_barcode]), [['أسود', 1000, 'SMP000001'], ['بني', 500, 'SMP000001']]);
    assert.equal(lines[0].price, 0, 'سعر العينة لا ينتقل لمن لا يملك التسعير');
    assert.equal((await q("SELECT status FROM customer_orders WHERE id=$1", [cv.json().data.orderId]))[0].status, 'draft');
    assert.equal((await det(s1)).sample.status, 'CONVERTED');
    // منع التكرار: نفس مفتاح العملية يعيد نفس الطلبية، ومفتاح جديد = طلبية ثانية من نفس العينة
    const key = 'conv-key-0001';
    const k1 = await wkc('POST', `${S}/${s1}/convert`, { idempotencyKey: key, items: [{ colorIndex: 0, qty: 200 }], partial: true, notes: 'دفعة أولى' });
    const k2 = await wkc('POST', `${S}/${s1}/convert`, { idempotencyKey: key, items: [{ colorIndex: 0, qty: 200 }], partial: true });
    assert.equal(k1.statusCode, 200, k1.body); assert.equal(k2.statusCode, 200, k2.body);
    assert.equal(k1.json().data.orderId, k2.json().data.orderId); assert.equal(k2.json().data.duplicate, true);
    const par = [await wkc('POST', `${S}/${s1}/convert`, { idempotencyKey: 'conv-key-race', items: [{ colorIndex: 1, qty: 50 }] }), await wkc('POST', `${S}/${s1}/convert`, { idempotencyKey: 'conv-key-race', items: [{ colorIndex: 1, qty: 50 }] })];
    assert.equal(par[0].json().data.orderId, par[1].json().data.orderId, 'نقرتان بنفس المفتاح = طلبية واحدة (القفل FOR UPDATE يسلسل المتزامن)');
    assert.equal(Number((await q("SELECT count(*)::int AS n FROM customer_orders WHERE notes LIKE '%SMP-00001%'"))[0].n), 3);
    // إعادة الفتح: بصلاحية وسبب فقط
    assert.equal((await adm('POST', `${S}/${s1}/reopen`, { reason: '' })).statusCode, 400);
    assert.equal((await adm('POST', `${S}/${s1}/reopen`, { reason: 'ظهر خطأ في المواصفات' })).statusCode, 200);
    assert.equal((await det(s1)).sample.status, 'AWAITING_DECISION');
    await q("UPDATE customer_orders SET status='pending_supply' WHERE id=$1", [cv.json().data.orderId]);
    const tr = (await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[];
    assert.ok(tr.every((r) => r.sampleRef === 'SMP-00001 V1') && tr.length === 2);
    assert.equal((await wkc('POST', `${S}/${c2.json().data.id}/convert`, {})).statusCode, 409, 'غير معتمدة');

    // إصدار جديد: سبب إلزامي، يعيد المراحل، القديم محفوظ
    const s3 = (await wkc('POST', S, { sourceKind: 'INTERNAL', purposes: ['TECH_ANALYSIS'], materialName: 'تطوير داخلي' })).json().data.id as string;
    assert.equal((await wkc('POST', `${S}/${s3}/versions`, { reason: '' })).statusCode, 400);
    assert.equal((await wkc('POST', `${S}/${s3}/versions`, { reason: 'تعديل العرض' })).statusCode, 200);
    const d3 = await det(s3); assert.equal(d3.versions.length, 2); assert.equal(d3.versions[1].version_no, 2);
    assert.equal((await wkc('POST', `${S}/${s3}/versions/${d3.versions[0].id}/approve`, { decision: 'REJECTED', note: 'x' })).statusCode, 409, 'القرار على أحدث إصدار فقط');
    assert.equal((await wkc('POST', `${S}/${s3}/versions/${d3.versions[1].id}/approve`, { decision: 'REJECTED' })).statusCode, 400, 'سبب الرفض إلزامي');
    assert.equal((await wkc('POST', `${S}/${s3}/versions/${d3.versions[1].id}/approve`, { decision: 'REJECTED', note: 'سعر مرتفع' })).statusCode, 200);
    assert.equal((await det(s3)).sample.status, 'REJECTED');

    // تخطي مرحلة إلزامية: بسبب فقط
    const s4 = (await wkc('POST', S, { sourceKind: 'VERBAL', prospectName: 'ز', purposes: ['COSTING'], materialName: 'خامة ز' })).json().data.id as string;
    assert.equal((await wkc('POST', `${S}/${s4}/status`, { status: 'QUOTED', skip: ['COSTING'] })).statusCode, 400);
    assert.equal((await wkc('POST', `${S}/${s4}/status`, { status: 'QUOTED', skip: ['COSTING'], note: 'سعر جاهز من عينة مماثلة' })).statusCode, 200);

    // لا رد من العميل يتطلب موعد متابعة
    assert.equal((await wkc('POST', `${S}/${s4}/status`, { status: 'NO_RESPONSE' })).statusCode, 400);
    assert.equal((await wkc('POST', `${S}/${s4}/status`, { status: 'NO_RESPONSE', followUpDate: '2031-01-01' })).statusCode, 200);

    // عهدة وإعادة
    assert.equal((await wkc('POST', `${S}/${s4}/custody`, { toDepartment: 'القسم الفني', toLocation: 'رف 3' })).statusCode, 200);
    assert.equal((await wkc('POST', `${S}/${s4}/custody`, { returned: true })).statusCode, 400, 'غير مطلوب إعادتها');
    assert.equal((await det(s4)).sample.holder_department, 'القسم الفني');

    // الهامش: صلاحية مستقلة (المدير يراه، المبيعات لا)
    const mAdm = (await det(s1, adm)).versions[0], mWk = (await det(s1)).versions[0];
    assert.equal(mAdm.margin_pct, 44.4); assert.equal(mAdm.margin_amount, 4);
    assert.equal('margin_pct' in mWk, false);

    // الترميز المرن: رمز مخصص فريد
    assert.equal((await wkc('PUT', `${S}/${s4}/custom-code`, { code: 'ز/مش-01' })).statusCode, 200);
    assert.equal((await wkc('PUT', `${S}/${s3}/custom-code`, { code: 'ز/مش-01' })).statusCode, 409, 'رمز مكرر');
    assert.equal((await wkc('PUT', `${S}/${s3}/custom-code`, { code: '<bad>' })).statusCode, 400);

    // التفرعات: ترميز تلقائي، لا تفرع فارغ يُعتمد
    const br = await wkc('POST', `${S}/${s4}/branches`, { name: 'تفرع لون كحلي', colors: [{ name: 'كحلي', code: 'N1', qty: 300 }] });
    assert.equal(br.statusCode, 200, br.body); assert.equal(br.json().data.code, 'ز/مش-01-B1');
    const br2 = await wkc('POST', `${S}/${s4}/branches`, { name: 'فارغ' });
    assert.equal(br2.json().data.branchNo, 2);
    assert.equal((await wkc('POST', `${S}/${s4}/branches/${br2.json().data.id}/status`, { status: 'APPROVED' })).statusCode, 409, 'تفرع فارغ');
    assert.equal((await wkc('POST', `${S}/${s4}/branches/${br.json().data.id}/status`, { status: 'APPROVED' })).statusCode, 200);
    assert.equal((await det(s4)).branches.length, 2);

    // المهام: حالات، سبب إلزامي، منع التكرار، صندوق مهامي، والإنجاز لا ينقل العينة
    const tk = await adm('POST', `${S}/${s4}/tasks`, { stage: 'OTHER', title: 'دراسة التكلفة', assigneeUserId: wk });
    assert.equal(tk.statusCode, 200, tk.body);
    assert.equal((await adm('POST', `${S}/${s4}/tasks`, { stage: 'OTHER', assigneeUserId: wk })).statusCode, 409, 'مهمة مفتوحة مكررة');
    const tid = tk.json().data.id as string;
    assert.equal(((await wkc('GET', `${S}/my-tasks`)).json().data as any[]).some((t) => t.id === tid && t.state === 'PENDING_RECEIPT'), true);
    assert.equal((await wkc('POST', `${S}/${s4}/tasks/${tid}/state`, { state: 'ON_HOLD' })).statusCode, 400, 'سبب مطلوب');
    assert.equal((await wkc('POST', `${S}/${s4}/tasks/${tid}/state`, { state: 'IN_PROGRESS' })).statusCode, 200);
    const before = (await det(s4)).sample.status;
    assert.equal((await wkc('POST', `${S}/${s4}/tasks/${tid}/state`, { state: 'COMPLETED' })).statusCode, 200);
    assert.equal((await det(s4)).sample.status, before, 'إنجاز المهمة لا ينقل العينة');
    assert.equal((await wkc('POST', `${S}/${s4}/tasks/${tid}/state`, { state: 'IN_PROGRESS' })).statusCode, 409, 'مكتملة');
    assert.equal(((await wkc('GET', `${S}/my-tasks`)).json().data as any[]).some((t) => t.id === tid), false, 'المكتملة تغادر الصندوق');

    // التقرير
    const rep = (await wkc('GET', `${S}/report`)).json().data;
    assert.ok(rep.kpi.total >= 5 && Array.isArray(rep.byStatus) && rep.tasks.some((t: any) => t.state === 'COMPLETED'));

    // عينة تجريبية من بند طلبية
    const ord = (await q("INSERT INTO customer_orders(company_id,order_no,customer_id,status) VALUES ($1,'77',$2,'pending_supply') RETURNING id", [co, cust]))[0].id as string;
    const ln = (await q("INSERT INTO customer_order_lines(company_id,order_id,line_no,material_name,color_name,length,unit_type) VALUES ($1,$2,1,'خامة جديدة','أحمر',300,'meter') RETURNING id", [co, ord]))[0].id as string;
    const tri = await wkc('POST', `${S}/from-order-line`, { lineId: ln });
    assert.equal(tri.statusCode, 200, tri.body);
    assert.equal((await wkc('POST', `${S}/from-order-line`, { lineId: ln })).statusCode, 409);
    const row = ((await wkc('GET', '/api/customer-orders/tracking')).json().data.rows as any[]).find((r) => r.lineId === ln);
    assert.equal(row.awaitingSample.sampleNo, tri.json().data.sampleNo);
    // البحث: بلون داخل الإصدار وبالباركود
    assert.equal(((await wkc('GET', `${S}?q=${encodeURIComponent('بني')}`)).json().data.rows as any[]).length, 1);
    assert.equal(((await wkc('GET', `${S}?q=SMP000002`)).json().data.rows as any[]).length, 1);
    // سجل التواصل (قرار بشير): مستقل لكل عينة، append-only، موعد قادم، تأخر، إعادة جدولة بسجل سابق، تنبيه للمسؤول
    const s2 = c2.json().data.id as string; const wkId = wk;
    assert.equal((await wkc('PUT', `${S}/${s2}`, { followUpUserId: wkId })).statusCode, 200);
    const CT = (id: string, b: unknown) => wkc('POST', `${S}/${id}/contacts`, b);
    assert.equal((await nb('POST', `${S}/${s2}/contacts`, { outcome: 'INQUIRY' })).statusCode, 403);
    assert.equal((await CT(s2, { outcome: 'NO_RESPONSE' })).statusCode, 400, 'لا رد يتطلب موعداً قادماً');
    assert.equal((await CT(s2, { outcome: 'BOGUS' })).statusCode, 400);
    assert.equal((await CT(s2, { outcome: 'INQUIRY', contactedOn: '2999-01-01' })).statusCode, 400, 'لا تاريخ مستقبلي للتواصل');
    const c1x = await CT(s2, { outcome: 'NO_RESPONSE', channel: 'PHONE', note: 'لم يرد على الهاتف', nextFollowUpDate: '2099-01-01' });
    assert.equal(c1x.statusCode, 201, c1x.body);
    assert.equal((await det(s2)).sample.follow_up_date.slice(0, 10), '2099-01-01');
    assert.equal((await wkc('POST', `${S}/${s2}/follow-up/reschedule`, { nextFollowUpDate: '2020-01-01' })).statusCode, 400, 'السبب إلزامي');
    assert.equal((await wkc('POST', `${S}/${s2}/follow-up/reschedule`, { nextFollowUpDate: '2020-01-01', reason: 'طلب العميل التقديم' })).statusCode, 200);
    const d2c = (await det(s2)).contacts as any[];
    assert.equal(d2c.length, 2); assert.equal(d2c[0].kind, 'RESCHEDULE'); assert.equal(d2c[0].previousFollowUpDate, '2099-01-01'); assert.equal(d2c[1].outcome, 'NO_RESPONSE');
    assert.equal(((await wkc('GET', `${S}?overdueFollowUp=true`)).json().data.rows as any[]).some((r) => r.id === s2 && r.follow_up_overdue), true, 'العينة المتأخرة تظهر');
    const { syncAlerts, getAlertSettings } = await import('../services/alertCenterService.js');
    await syncAlerts(fakeClient as never, co, await getAlertSettings(fakeClient as never, co));
    const al = (await q("SELECT assignee_user_id,detail FROM alert_states WHERE company_id=$1 AND alert_key=$2", [co, `SAMPLE_FOLLOWUP_DUE:${s2}`]))[0];
    assert.ok(al, 'تنبيه موعد المتابعة'); assert.equal(al.assignee_user_id, wkId); assert.equal(String(al.detail).includes('متأخر'), true);
    assert.equal((await CT(s2, { outcome: 'APPROVED', note: 'وافق العميل' })).statusCode, 201);
    assert.equal((await det(s2)).sample.follow_up_date, null, 'نتيجة نهائية بلا موعد تنهي المتابعة');
    assert.equal((await det(s2)).contacts.length, 3);
    assert.equal((await wkc('GET', `${S}/${randomUUID()}`)).statusCode, 404);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
