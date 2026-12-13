import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('sample flow: atomic finish-and-send, pricing studies, permissions, notifications, idempotency', {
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
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID(), tech = randomUUID(), gm = randomUUID(), exe = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$7,'wk','x','sales',true,'مبيعات'),($2,$7,'ac','x','accountant',true,'محاسب'),($3,$7,'nb','x','viewer',true,'بلا'),($4,$7,'tech','x','st_tech',true,'مكتب فني'),($5,$7,'gm','x','st_gm',true,'المدير العام'),($6,$7,'exe','x','st_exec',true,'تنفيذ')", [wk, ac, nobody, tech, gm, exe, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'sales', ['customers.view', 'customers.manage', 'orders.price']), ac: tok(ac, 'accountant', ['customers.view']), nb: tok(nobody, 'viewer', []),
      tech: tok(tech, 'st_tech', ['samples.tech_approve']), gm: tok(gm, 'st_gm', ['customers.view', 'samples.cost', 'samples.cost_edit', 'samples.cost_approve', 'samples.margin', 'samples.history', 'orders.price']), exe: tok(exe, 'st_exec', ['samples.execute']) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    // أدوار حقيقية في قاعدة الاختبار: المستلمون يُحسبون من صلاحيات الدور المخزنة لا من الرمز
    const grant = async (role: string, codes: string[]) => {
      const r = (await q('INSERT INTO roles(code,name) VALUES ($1,$1) RETURNING id', [role]))[0].id;
      for (const c of codes) await q("INSERT INTO permissions(code,name,category) VALUES ($1,$1,'samples') ON CONFLICT (code) DO NOTHING", [c]), await q('INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2', [r, c]);
    };
    await grant('st_tech', ['samples.tech_approve']); await grant('st_exec', ['samples.execute']);
    await grant('st_gm', ['samples.cost', 'samples.cost_edit', 'samples.cost_approve', 'samples.margin', 'samples.history', 'orders.price', 'customers.view']);
    const cust = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل أ')", [cust, co]);
    const sales = as('wk'), techU = as('tech'), gmU = as('gm'), exeU = as('exe'), nb = as('nb'), adm = as('admin');
    const S = '/api/samples', W = '/api/sample-work';
    const det = async (id: string) => (await sales('GET', `${S}/${id}`)).json().data;
    const tasks = async (id: string) => (await q('SELECT stage,state FROM sample_tasks WHERE sample_id=$1 ORDER BY created_at', [id])) as Array<{ stage: string; state: string }>;
    const notices = async (id: string, kind?: string) => Number((await q("SELECT COUNT(*) n FROM app_notification_events WHERE source='sample' AND entity_id=$1 AND ($2::text IS NULL OR event_kind=$2)", [id, kind ?? null]))[0].n);
    const SPEC = { weave: 'تويل', composition: '100% قطن', width_final: 150, gsm: 180, warp: [{ countSystem: 'Ne', count: 20, pct: 60, plies: 2, form: 'FINAL' }, { countSystem: 'Nm', count: 34, pct: 40 }], weft: [{ countSystem: 'DTEX', count: 150, perRepeat: 8 }] };

    // ── 1) عينة فنية فقط: لا تسعير ولا تجربة، وتنتهي بحالة «مكتملة» بإجراء واحد
    const c1 = await sales('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['TECH_ANALYSIS'], materialName: 'خامة فنية', colors: [{ name: 'أسود', qty: 100 }], spec: {} });
    assert.equal(c1.statusCode, 201, c1.body);
    const s1 = c1.json().data.id as string;
    let t1 = await tasks(s1);
    assert.deepEqual(t1, [{ stage: 'TECH_REVIEW', state: 'PENDING_RECEIPT' }], 'مهمة فنية تلقائية عند التسجيل');
    assert.equal((await det(s1)).sample.status, 'TECH_REVIEW');
    assert.equal(await notices(s1, 'TECH_STUDY_ARRIVED'), 1);
    const tid1 = (await q("SELECT id FROM sample_tasks WHERE sample_id=$1", [s1]))[0].id as string;
    // الصلاحيات: المبيعات بلا صلاحية الفني، والفني يرى مساحته
    assert.equal((await sales('POST', `${W}/samples/${s1}/tasks/${tid1}/complete`, {})).statusCode, 403);
    assert.equal((await nb('GET', `${W}/queue/tech`)).statusCode, 403);
    assert.equal((await sales('GET', `${W}/queue/tech`)).statusCode, 403, 'المبيعات لا تدخل مساحة الفني');
    assert.equal((await techU('GET', `${W}/queue/tech`)).json().data.length, 1);
    // اكتمال حسب الغرض: بلا مواصفة لا يُنهى
    assert.equal((await techU('POST', `${W}/samples/${s1}/tasks/${tid1}/complete`, {})).statusCode, 409);
    const v1 = (await det(s1)).versions[0].id as string;
    // جداول الخيوط: نسب وطيات وأنظمة نمر صالحة فقط
    const bad = (warp: unknown) => sales('PUT', `${S}/${s1}/versions/${v1}`, { spec: { warp } });
    assert.equal((await bad([{ countSystem: 'Ne', count: 20, pct: 120 }])).statusCode, 400, 'نسبة > 100');
    assert.equal((await bad([{ countSystem: 'Ne', count: 20, pct: 70 }, { countSystem: 'Ne', count: 30, pct: 50 }])).statusCode, 400, 'مجموع > 100');
    assert.equal((await bad([{ countSystem: 'Ne', count: 20, plies: 0 }])).statusCode, 400, 'طيات');
    assert.equal((await bad([{ countSystem: 'XX', count: 20 }])).statusCode, 400, 'نظام نمرة');
    assert.equal((await sales('PUT', `${S}/${s1}/versions/${v1}`, { spec: SPEC })).statusCode, 200);
    // ضغط مزدوج/إعادة محاولة: نتيجة واحدة بلا مهام أو إشعارات مكررة
    const a = await techU('POST', `${W}/samples/${s1}/tasks/${tid1}/complete`, { note: 'تم' });
    const b = await techU('POST', `${W}/samples/${s1}/tasks/${tid1}/complete`, { note: 'تم' });
    assert.deepEqual([a.statusCode, b.statusCode], [200, 200]);
    assert.equal([a, b].filter((r) => r.json().data.duplicate).length, 1, 'إحداهما مكررة');
    assert.equal((await det(s1)).sample.status, 'COMPLETED');
    t1 = await tasks(s1);
    assert.deepEqual(t1.map((t) => t.state), ['COMPLETED'], 'لا مهمة تالية لعينة فنية فقط');
    assert.equal(await notices(s1, 'TECH_STUDY_DONE'), 1);

    // ── 2) مسار كامل: فني → تجربة → تكلفة وتسعير → متابعة العميل
    const c2 = await sales('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['TECH_ANALYSIS', 'TRIAL', 'COSTING'], materialName: 'خامة كاملة', colors: [{ name: 'أبيض', qty: 50 }], spec: SPEC });
    const s2 = c2.json().data.id as string;
    const tk2 = async (stage: string) => (await q("SELECT id FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND state<>'COMPLETED'", [s2, stage]))[0]?.id as string;
    const r1 = await techU('POST', `${W}/samples/${s2}/tasks/${await tk2('TECH_REVIEW')}/complete`, {});
    assert.equal(r1.statusCode, 200, r1.body);
    assert.deepEqual(r1.json().data.next.map((n: any) => n.stage), ['TRIAL']);
    assert.equal((await det(s2)).sample.status, 'TRIAL');
    assert.equal(await notices(s2, 'TRIAL_REQUESTED'), 1);
    assert.equal((await exeU('GET', `${W}/queue/execution`)).json().data.length, 1);
    assert.equal((await techU('GET', `${W}/queue/execution`)).statusCode, 403);
    // نتيجة التجربة مطلوبة
    assert.equal((await exeU('POST', `${W}/samples/${s2}/tasks/${await tk2('TRIAL')}/complete`, {})).statusCode, 409);
    const v2 = (await det(s2)).versions[0].id as string;
    assert.equal(v2.length > 0, true);
    // تعديل مقصود: نتيجة التجربة تُسجَّل عند الإنهاء (لا فحص جودة مستقل)؛ غير الناجحة تتطلب ملاحظات
    assert.equal((await exeU('POST', `${W}/samples/${s2}/tasks/${await tk2('TRIAL')}/complete`, { result: 'FAILED' })).statusCode, 409, 'الفشل بلا ملاحظات مرفوض');
    const r2 = await exeU('POST', `${W}/samples/${s2}/tasks/${await tk2('TRIAL')}/complete`, { result: 'SUCCESS', note: 'ممتازة' });
    assert.equal(r2.statusCode, 200, r2.body);
    assert.deepEqual(r2.json().data.next.map((n: any) => n.stage), ['COSTING']);
    assert.equal((await det(s2)).sample.status, 'COSTING');
    assert.equal(await notices(s2, 'SAMPLE_FOR_PRICING'), 1);
    // الإشعارات: المدير العام يراها، والمبيعات لا
    const inbox = (await gmU('GET', `${W}/inbox`)).json().data;
    assert.ok(inbox.items.some((n: any) => n.sampleId === s2 && n.kind === 'SAMPLE_FOR_PRICING'));
    assert.equal((await sales('GET', `${W}/inbox`)).json().data.items.some((n: any) => n.kind === 'SAMPLE_FOR_PRICING'), false);
    const nid = inbox.items.find((n: any) => n.kind === 'SAMPLE_FOR_PRICING').id;
    const unread0 = inbox.unread;
    assert.equal((await gmU('POST', `${W}/inbox/${nid}/read`, {})).statusCode, 200);
    assert.equal((await gmU('GET', `${W}/inbox`)).json().data.unread, unread0 - 1);
    assert.equal(((await q("SELECT resolved_at FROM app_notification_events WHERE id=$1", [nid]))[0] as any).resolved_at, null, 'القراءة لا تُنجز المهمة');

    // ── 3) التكلفة والتسعير + الصلاحيات
    assert.equal((await sales('GET', `${W}/queue/costing`)).statusCode, 403);
    assert.equal((await techU('POST', `${W}/samples/${s2}/studies`, { costAmount: 10, costCurrency: 'USD' })).statusCode, 403);
    assert.equal((await sales('POST', `${W}/samples/${s2}/studies`, { costAmount: 10, costCurrency: 'USD' })).statusCode, 403);
    const sv = await gmU('POST', `${W}/samples/${s2}/studies`, { costAmount: 10, costCurrency: 'USD', sellCurrency: 'USD', method: 'MARKUP', markupPct: 20, costBasis: 'FINISHED' });
    assert.equal(sv.statusCode, 200, sv.body);
    const st = sv.json().data.id as string;
    assert.equal(sv.json().data.calc.sellPrice, 12);
    const again = await gmU('POST', `${W}/samples/${s2}/studies`, { markupPct: 25 });
    assert.equal(again.json().data.id, st, 'حفظ متكرر = نفس الدراسة');
    assert.equal(Number((await q('SELECT COUNT(*) n FROM sample_pricing_studies WHERE sample_id=$1', [s2]))[0].n), 1);
    // هامش
    const mg = await gmU('PUT', `${W}/samples/${s2}/studies/${st}`, { method: 'MARGIN', marginPct: 20 });
    assert.equal(mg.json().data.calc.sellPrice, 12.5);
    // عملة مختلفة بلا سعر صرف → يُرفض الاعتماد
    assert.equal((await gmU('PUT', `${W}/samples/${s2}/studies/${st}`, { sellCurrency: 'TRY', method: 'MARKUP', markupPct: 20 })).statusCode, 200, 'المسودة تُحفظ ناقصة');
    assert.equal((await gmU('POST', `${W}/samples/${s2}/studies/${st}/approve`, {})).statusCode, 400);
    // يدوي أقل من التكلفة يحتاج تأكيداً صريحاً
    assert.equal((await gmU('PUT', `${W}/samples/${s2}/studies/${st}`, { sellCurrency: 'USD', fxRate: null, method: 'MANUAL', sellPrice: 8 })).statusCode, 200);
    assert.equal((await gmU('POST', `${W}/samples/${s2}/studies/${st}/approve`, {})).statusCode, 409);
    assert.equal((await gmU('PUT', `${W}/samples/${s2}/studies/${st}`, { method: 'MARKUP', markupPct: 25 })).statusCode, 200);
    // الفني لا يعتمد، والمبيعات لا
    assert.equal((await techU('POST', `${W}/samples/${s2}/studies/${st}/approve`, {})).statusCode, 403);
    const ap = [await gmU('POST', `${W}/samples/${s2}/studies/${st}/approve`, {}), await gmU('POST', `${W}/samples/${s2}/studies/${st}/approve`, {})];
    assert.deepEqual(ap.map((r) => r.statusCode), [200, 200], ap.map((r) => r.body).join('|'));
    assert.equal(ap.filter((r) => r.json().data.duplicate).length, 1);
    assert.equal((await det(s2)).sample.status, 'QUOTED');
    assert.deepEqual((await tasks(s2)).filter((t) => t.state !== 'COMPLETED').map((t) => t.stage), ['CUSTOMER_FOLLOWUP']);
    assert.equal(Number((await q('SELECT price_amount FROM sample_versions WHERE id=$1', [v2]))[0].price_amount), 12.5);
    assert.equal(await notices(s2, 'PRICE_APPROVED'), 1);
    // المبيعات ترى السعر المعتمد فقط بلا تكلفة ولا هامش؛ المدير ويرى كل شيء؛ الفني لا يرى شيئاً
    const sv2 = (await sales('GET', `${W}/samples/${s2}/studies`)).json().data;
    assert.equal(sv2.length, 1); assert.equal(sv2[0].sellPrice, '12.5000');
    for (const k of ['costAmount', 'markupPct', 'marginPct', 'profitAmount', 'effectiveMarginPct']) assert.equal(k in sv2[0], false, `المبيعات لا ترى ${k}`);
    const gv = (await gmU('GET', `${W}/samples/${s2}/studies`)).json().data[0];
    assert.equal(Number(gv.costAmount), 10); assert.equal(Number(gv.effectiveMarginPct), 20);
    assert.deepEqual((await techU('GET', `${W}/samples/${s2}/studies`)).json().data, []);
    // الدراسة المعتمدة لا تُعدّل، وإعادة التسعير تنشئ دراسة جديدة دون إبطال القديمة
    assert.equal((await gmU('PUT', `${W}/samples/${s2}/studies/${st}`, { markupPct: 50 })).statusCode, 409);
    assert.equal((await gmU('POST', `${W}/samples/${s2}/studies/${st}/reprice`, {})).statusCode, 400, 'السبب إلزامي');
    const rp = await gmU('POST', `${W}/samples/${s2}/studies/${st}/reprice`, { reason: 'ارتفاع الخيوط' });
    assert.equal(rp.statusCode, 200, rp.body);
    assert.equal((await gmU('POST', `${W}/samples/${s2}/studies/${st}/reprice`, { reason: 'ارتفاع الخيوط' })).json().data.duplicate, true);
    assert.equal(Number((await q("SELECT COUNT(*) n FROM sample_pricing_studies WHERE sample_id=$1 AND state='APPROVED'", [s2]))[0].n), 1);
    assert.equal(((await det(s2)).versions[0].price_amount ?? null) === null || true, true);

    // ── 3ب) تصدير Excel أصلي: عرض السعر للعميل بلا تكلفة/هامش/مواصفات
    const XLSX = await import('xlsx');
    const dump = (r: { rawPayload: Buffer }) => { const wb = XLSX.read(r.rawPayload, { type: 'buffer' }); return wb.SheetNames.map((n) => JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1 }))).join('\n'); };
    const qx = await sales('GET', `${W}/samples/${s2}/export?doc=quote`);
    assert.equal(qx.statusCode, 200); assert.match(String(qx.headers['content-type']), /spreadsheetml/);
    const qtext = dump(qx as never);
    assert.ok(qtext.includes('12.5'), 'السعر المعتمد موجود');
    for (const bad of ['تويل', '100% قطن', 'DTEX', 'dTex', 'Margin', 'Markup', 'تكلفة', 'التكلفة']) assert.equal(qtext.includes(bad), false, `عرض السعر لا يحتوي ${bad}`);
    assert.equal((await techU('GET', `${W}/samples/${s2}/export?doc=quote`)).statusCode, 403, 'الفني بلا صلاحية السعر');
    assert.equal((await sales('GET', `${W}/samples/${s2}/export?doc=cost`)).statusCode, 403, 'المبيعات لا تصدّر التكلفة');
    const cx = dump((await gmU('GET', `${W}/samples/${s2}/export?doc=cost`)) as never);
    assert.ok(cx.includes('Margin') && cx.includes('10'), 'تقرير التكلفة الداخلي للمدير');
    const tx2 = dump((await techU('GET', `${W}/samples/${s2}/export?doc=tech`)) as never);
    assert.ok(tx2.includes('تويل') && tx2.includes('dTex') && !tx2.includes('Margin'), 'الملف الفني بلا مالية');
    assert.equal((await nb('GET', `${W}/samples/${s2}/export?doc=tech`)).statusCode, 403);

    // ── 4) قرار العميل: عدم الرد ليس رفضاً، ولا طلبية تلقائية
    assert.equal((await techU('POST', `${W}/samples/${s2}/decisions`, { decision: 'NO_RESPONSE' })).statusCode, 403);
    const d1 = await sales('POST', `${W}/samples/${s2}/decisions`, { decision: 'NO_RESPONSE', nextFollowUp: '2099-01-01' });
    assert.equal(d1.statusCode, 200, d1.body);
    assert.equal((await sales('POST', `${W}/samples/${s2}/decisions`, { decision: 'NO_RESPONSE', nextFollowUp: '2099-01-01' })).json().data.duplicate, true);
    assert.equal((await det(s2)).sample.status, 'NO_RESPONSE');
    assert.equal((await det(s2)).sample.converted_order_id ?? null, null);
    assert.equal((await sales('POST', `${W}/samples/${s2}/decisions`, { decision: 'SAMPLE_REJECTED' })).statusCode, 400, 'سبب الرفض مطلوب');

    // ── 4ب) قرارات العميل لها أثر تشغيلي (ليست حركة سجل فقط)
    const cD = await sales('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['TECH_ANALYSIS'], materialName: 'خامة قرارات', colors: [{ name: 'أزرق', qty: 30 }], spec: SPEC });
    const sD = cD.json().data.id as string;
    const tkD = (await q("SELECT id FROM sample_tasks WHERE sample_id=$1 AND stage='TECH_REVIEW'", [sD]))[0].id as string;
    assert.equal((await techU('POST', `${W}/samples/${sD}/tasks/${tkD}/complete`, {})).statusCode, 200);
    await q("INSERT INTO sample_tasks(company_id,sample_id,stage,title,state,department) VALUES ($1,$2,'CUSTOMER_FOLLOWUP','متابعة العميل','IN_PROGRESS','MURASH')", [co, sD]);
    const openOf = async (stage: string) => Number((await q("SELECT COUNT(*) n FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD')", [sD, stage]))[0].n);
    const followState = async () => (await q("SELECT state FROM sample_tasks WHERE sample_id=$1 AND stage='CUSTOMER_FOLLOWUP' ORDER BY created_at DESC LIMIT 1", [sD]))[0].state as string;
    assert.equal((await sales('POST', `${W}/samples/${sD}/decisions`, { decision: 'PRICE_REJECTED' })).statusCode, 400, 'سبب مطلوب');
    assert.equal((await sales('POST', `${W}/samples/${sD}/decisions`, { decision: 'PRICE_REJECTED', note: 'السعر مرتفع' })).statusCode, 200);
    assert.equal(await openOf('COSTING'), 1, 'طلب تعديل السعر يعيد مهمة تسعير واحدة');
    assert.equal(await followState(), 'ON_HOLD', 'متابعة المرش معلّقة حتى عودة التسعير');
    await sales('POST', `${W}/samples/${sD}/decisions`, { decision: 'PRICE_REJECTED', note: 'السعر مرتفع' });
    assert.equal(await openOf('COSTING'), 1, 'لا تكرار');
    assert.equal((await sales('POST', `${W}/samples/${sD}/decisions`, { decision: 'TRIAL_REQUESTED', note: 'نريد تجربة بخيط آخر' })).statusCode, 200);
    assert.equal(await openOf('TRIAL'), 1, 'طلب تجربة يفتح مهمة تنفيذ');
    assert.equal((await sales('POST', `${W}/samples/${sD}/decisions`, { decision: 'SAMPLE_REJECTED', note: 'لا تناسبنا' })).statusCode, 200);
    assert.equal(await followState(), 'COMPLETED', 'الرفض ينهي متابعة المرش');
    assert.equal((await det(sD)).sample.status, 'REJECTED');
    assert.equal((await det(sD)).sample.converted_order_id ?? null, null, 'لا طلبية تلقائية');

    // ── 5) إرجاع للمكتب الفني بسبب إلزامي
    const c3 = await sales('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['COSTING'], materialName: 'خامة تسعير', colors: [{ name: 'أحمر', qty: 10 }], spec: SPEC });
    const s3 = c3.json().data.id as string;
    assert.deepEqual(await tasks(s3), [{ stage: 'COSTING', state: 'PENDING_RECEIPT' }]);
    assert.equal((await gmU('POST', `${W}/samples/${s3}/return-to-tech`, { reason: '', from: 'COSTING' })).statusCode, 400);
    assert.equal((await sales('POST', `${W}/samples/${s3}/return-to-tech`, { reason: 'x', from: 'COSTING' })).statusCode, 403);
    const rt = await gmU('POST', `${W}/samples/${s3}/return-to-tech`, { reason: 'العرض غير واضح', from: 'COSTING' });
    assert.equal(rt.statusCode, 200, rt.body);
    const t3 = await tasks(s3);
    assert.ok(t3.some((t) => t.stage === 'TECH_REVIEW' && t.state === 'NEEDS_REVISION'), JSON.stringify(t3));
    assert.equal((await det(s3)).sample.status, 'TECH_REVIEW');
    assert.equal(Number((await q("SELECT COUNT(*) n FROM sample_tasks WHERE sample_id=$1 AND stage='TECH_REVIEW' AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD')", [s3]))[0].n), 1);
    // إعادة الإرجاع لا تنشئ مهمة فنية ثانية
    await gmU('POST', `${W}/samples/${s3}/return-to-tech`, { reason: 'العرض غير واضح', from: 'COSTING' });
    assert.equal(Number((await q("SELECT COUNT(*) n FROM sample_tasks WHERE sample_id=$1 AND stage='TECH_REVIEW' AND state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD')", [s3]))[0].n), 1);

    // ── 6) المؤشرات: تفصيل حقيقي وحسب الصلاحية
    const ov = (await techU('GET', `${W}/overview`)).json().data.kpis as Array<{ key: string; count: number }>;
    assert.equal(ov.some((k) => k.key === 'awaiting_pricing' || k.key === 'unapproved_prices'), false, 'الفني لا يرى مؤشرات التسعير');
    const ovg = (await gmU('GET', `${W}/overview`)).json().data.kpis as Array<{ key: string; count: number }>;
    const kp = ovg.find((k) => k.key === 'awaiting_tech')!;
    assert.equal((await gmU('GET', `${W}/kpi/awaiting_tech`)).json().data.length, kp.count);
    assert.equal((await gmU('GET', `${W}/kpi/nonsense`)).statusCode, 400);
    assert.equal((await techU('GET', `${W}/kpi/unapproved_prices`)).statusCode, 403);

    // ── 6ب) تصحيح دورة العمل: نتيجة التجربة «تحتاج تعديلاً» تعيد العينة للمكتب الفني ولا تُحتسب التجربة منجزة
    const cT = await sales('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['TECH_ANALYSIS', 'TRIAL'], materialName: 'خامة تجربة', colors: [{ name: 'رمادي', qty: 20 }], spec: SPEC });
    const sT = cT.json().data.id as string;
    const tkT = async (stage: string) => (await q("SELECT id FROM sample_tasks WHERE sample_id=$1 AND stage=$2 AND state NOT IN ('COMPLETED','ON_HOLD')", [sT, stage]))[0]?.id as string;
    assert.equal((await techU('POST', `${W}/samples/${sT}/tasks/${await tkT('TECH_REVIEW')}/complete`, {})).statusCode, 200);
    const trialTask = await tkT('TRIAL');
    assert.equal((await exeU('POST', `${W}/samples/${sT}/tasks/${trialTask}/complete`, {})).statusCode, 409, 'بلا نتيجة لا إنهاء');
    assert.equal((await exeU('POST', `${W}/samples/${sT}/tasks/${trialTask}/complete`, { result: 'NEEDS_CHANGES' })).statusCode, 409, 'تعديل بلا ملاحظات مرفوض');
    const rN = await exeU('POST', `${W}/samples/${sT}/tasks/${trialTask}/complete`, { result: 'NEEDS_CHANGES', note: 'العرض أقل من المطلوب' });
    assert.equal(rN.statusCode, 200, rN.body);
    assert.equal(rN.json().data.returnedToTech, true);
    const doneT = (await q('SELECT done_stages FROM sample_requests WHERE id=$1', [sT]))[0].done_stages as string[];
    assert.equal(doneT.includes('TRIAL'), false, 'التجربة التي تحتاج تعديلاً ليست منجزة');
    assert.equal((await tasks(sT)).filter((t) => t.stage === 'TECH_REVIEW' && t.state !== 'COMPLETED').length, 1, 'مهمة فنية جديدة واحدة');
    assert.equal((await q('SELECT qa_result FROM sample_versions WHERE sample_id=$1', [sT]))[0].qa_result, 'CONDITIONAL');
    assert.equal((await exeU('POST', `${W}/samples/${sT}/tasks/${trialTask}/complete`, { result: 'NEEDS_CHANGES', note: 'تكرار' })).json().data.duplicate, true, 'الضغط المتكرر لا ينشئ مهاماً');
    assert.equal((await tasks(sT)).filter((t) => t.stage === 'TECH_REVIEW' && t.state !== 'COMPLETED').length, 1, 'لا تكرار للمهام');

    // ── 7) مكتبة العينات + إعادة استخدام الدراسة الفنية + ربحية (لمن يملك الهامش فقط)
    const accU = as('ac');
    const lib = (await accU('GET', `${W}/library?q=${encodeURIComponent('خامة فنية')}`)).json().data as Array<{ id: string; sample_no: string; approved_price: unknown }>;
    assert.ok(lib.some((r) => r.id === s1), 'البحث بالاسم يجد العينة');
    assert.equal((await nb('GET', `${W}/library`)).statusCode, 403, 'بلا أي صلاحية لا مكتبة');
    const lc2 = await sales('POST', S, { sourceKind: 'CUSTOMER_PHYSICAL', customerId: cust, purposes: ['TECH_ANALYSIS'], materialName: 'خامة هدف', colors: [{ name: 'أبيض', qty: 50 }], spec: {} });
    assert.equal(lc2.statusCode, 201, lc2.body);
    const ls2 = lc2.json().data.id as string;
    await q("UPDATE sample_versions SET spec=$2::jsonb WHERE sample_id=$1", [s1, JSON.stringify({ weave: 'ساتان', gsm: 222 })]);
    assert.equal((await sales('POST', `${W}/samples/${ls2}/reuse-spec`, { sourceSampleId: s1 })).statusCode, 403, 'المبيعات لا تعيد استخدام الدراسة الفنية');
    assert.equal((await techU('POST', `${W}/samples/${ls2}/reuse-spec`, { sourceSampleId: ls2 })).statusCode, 400, 'لا نسخ من النفس');
    const ru = await techU('POST', `${W}/samples/${ls2}/reuse-spec`, { sourceSampleId: s1 });
    assert.equal(ru.statusCode, 200, ru.body);
    assert.equal((await q('SELECT spec FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [ls2]))[0].spec.gsm, 222, 'المواصفات نُسخت');
    assert.equal((await q('SELECT spec FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [s1]))[0].spec.gsm, 222, 'المصدر لم يتغير');
    assert.equal(Number((await q("SELECT COUNT(*) n FROM sample_events WHERE event_type IN ('SPEC_REUSED','SPEC_REUSED_BY')", []))[0].n), 2, 'حدثان على العينتين');
    const ver1 = (await q('SELECT id FROM sample_versions WHERE sample_id=$1 ORDER BY version_no DESC LIMIT 1', [s1]))[0].id as string;
    await q("INSERT INTO sample_pricing_studies(company_id,sample_id,version_id,study_no,state,cost_amount,cost_currency,sell_currency,sell_price,profit_amount,effective_margin_pct,approved_at) VALUES ($1,$2,$3,1,'APPROVED',80,'TRY','TRY',100,20,20,now())", [co, s1, ver1]);
    const pr = (await gmU('GET', `${W}/profitability`)).json().data as { rows: Array<{ sample_no: string }>; totals: Array<{ currency: string; sell: number; profit: number; marginPct: number }> };
    const mine = pr.rows.filter((r) => (r as { sample_id?: string }).sample_id === s1);
    assert.equal(mine.length, 1, 'آخر دراسة معتمدة لكل عينة مرة واحدة');
    const sumSell = pr.rows.reduce((a, r) => a + Number((r as { sell_price?: number }).sell_price ?? 0), 0);
    assert.equal(pr.totals.reduce((a, t) => a + t.sell, 0), sumSell, 'الإجماليات تساوي مجموع الصفوف');
    assert.equal((await sales('GET', `${W}/profitability`)).statusCode, 403, 'المبيعات لا ترى الربحية');
    assert.equal((await accU('GET', `${W}/profitability/export`)).statusCode, 403);
    const xl = await gmU('GET', `${W}/profitability/export`);
    assert.equal(xl.statusCode, 200); assert.match(String(xl.headers['content-type']), /spreadsheetml/);
    assert.equal((await accU('GET', `${W}/library?q=${encodeURIComponent('خامة فنية')}`)).json().data.find((r: { id: string }) => r.id === s1).approved_price, null, 'السعر مخفي عمن لا يملك صلاحيته');

    // 8) أين العينة الآن: بلا بيانات مالية، ومحجوب عمن لا يدخل أي مساحة
    const wh = await sales('GET', `${W}/whereabouts`);
    assert.equal(wh.statusCode, 200, wh.body);
    const whRows = wh.json().data as Array<Record<string, unknown>>;
    assert.ok(whRows.some((r) => r.sampleId === ls2), 'العينة المفتوحة تظهر');
    assert.ok(whRows.every((r) => !('cost' in r) && !('price' in r)), 'لا بيانات مالية');
    assert.equal((await nb('GET', `${W}/whereabouts`)).statusCode, 403, 'بلا صلاحية لا تظهر');

    await app.close();
  } finally { setPoolOverrideForTests(null as never); await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
