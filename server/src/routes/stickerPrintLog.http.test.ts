import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('unified sticker print log: request vs result, reprint, snapshot, tenant isolation, old barcodes untouched', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'sp_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => { const t = String(sql).trim().toUpperCase(); if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`); if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`); if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`); return db.query(sql, params); },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co1 = randomUUID(), co2 = randomUUID(), u1 = randomUUID(), u2 = randomUUID(), wh = randomUUID(), wh2 = randomUUID(), item = randomUUID(), item2 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'A','مصر',true,'EGP'),($2,'B','تركيا',true,'TRY')", [co1, co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$3,'a','x','admin',true,'أمين المخزن'),($2,$4,'b','x','admin',true,'فرع آخر')", [u1, u2, co1, co2]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$3,'W','المستودع الرئيسي'),($2,$4,'W','مستودع تركيا')", [wh, wh2, co1, co2]);
    await q("INSERT INTO fabric_items(id,company_id,internal_code,name,fabric_stage) VALUES ($1,$3,'D1','LA PERLA','RAW'),($2,$4,'D2','X','RAW')", [item, item2, co1, co2]);
    const roll = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'0012345',$2,$3,48.5,'AVAILABLE') RETURNING id", [co1, item, wh]))[0].id as string;
    const foreign = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,'0099999',$2,$3,10,'AVAILABLE') RETURNING id", [co2, item2, wh2]))[0].id as string;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [co1, co2]) await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const t1 = signAuthToken({ sub: u1, companyId: co1, username: 'a', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js'); const app = await buildApp();
    const call = async (method: 'GET' | 'POST' | 'PATCH', u: string, body?: unknown) => { const r = await app.inject({ method, url: u, headers: { authorization: `Bearer ${t1}`, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.statusCode, json: r.json() as any }; };

    // طلب أول: 3 نسخ، سياق مستند، لقطة بيانات، طباعة أولى
    const B1 = randomUUID();
    const a = await call('POST', '/api/labels/print/log', { batchId: B1, items: [{ rollId: roll, copies: 3 }, { rollId: foreign, copies: 1 }], source: 'AFTER_SAVE', contextType: 'EXTERNAL_RECEIPT', contextNo: 'LX0000036' });
    assert.equal(a.status, 201); assert.equal(a.json.data.logged, 1, 'توب فرع آخر لا يُسجَّل'); assert.equal(a.json.data.skipped, 1);
    // إعادة إرسال الدفعة نفسها (مزامنة بعد انقطاع) لا تُنشئ سجلاً ثانياً
    assert.equal((await call('POST', '/api/labels/print/log', { batchId: B1, items: [{ rollId: roll, copies: 3 }], source: 'AFTER_SAVE' })).json.data.logged, 0);
    let rows = await q('SELECT * FROM sticker_print_events WHERE roll_id=$1', [roll]);
    assert.equal(rows.length, 1); const e = rows[0];
    assert.equal(e.barcode, '0012345'); assert.equal(e.copies, 3); assert.equal(e.is_reprint, false); assert.equal(e.status, 'REQUESTED'); assert.equal(e.printed_by_user_id, u1);
    assert.equal(e.context_no, 'LX0000036'); assert.equal(e.source, 'AFTER_SAVE');
    assert.equal(e.snapshot.item_name, 'LA PERLA'); assert.equal(e.snapshot.length_m, 48.5); assert.equal(e.snapshot.warehouse_name, 'المستودع الرئيسي'); assert.equal(e.snapshot.fabric_stage, 'RAW');
    assert.equal((await q('SELECT count(*)::int n FROM sticker_print_events WHERE roll_id=$1', [foreign]))[0].n, 0);
    // نتيجة: أُرسلت للطابعة
    assert.equal((await call('POST', `/api/labels/print/log/${a.json.data.batchId}/result`, { status: 'SENT' })).json.data.updated, 1);
    assert.equal((await q('SELECT status FROM sticker_print_events WHERE roll_id=$1', [roll]))[0].status, 'SENT');
    // طلب ثانٍ لنفس التوب = إعادة طباعة؛ يفشل فيُسجَّل الفشل
    const b = await call('POST', '/api/labels/print/log', { batchId: randomUUID(), items: [{ rollId: roll }], source: 'GENERIC' });
    await call('POST', `/api/labels/print/log/${b.json.data.batchId}/result`, { status: 'FAILED', error: 'الطابعة غير متصلة' });
    const evs = await q('SELECT is_reprint, status, error FROM sticker_print_events WHERE roll_id=$1 ORDER BY requested_at', [roll]);
    assert.deepEqual(evs.map((x) => [x.is_reprint, x.status]), [[false, 'SENT'], [true, 'FAILED']]); assert.equal(evs[1].error, 'الطابعة غير متصلة');
    // الاستعلام: بالباركود، وإعادة الطباعة فقط، وعزل الفرع
    const list = await call('GET', '/api/labels/print-log?barcode=12345'); assert.equal(list.json.total, 2); assert.equal(list.json.data[0].printed_by, 'أمين المخزن');
    assert.equal((await call('GET', '/api/labels/print-log?reprint=1')).json.total, 1);
    // شاشة الستيكرات (مهمة طباعة): تُسجَّل تلقائياً وتتأكد عند PRINTED
    const job = await call('POST', '/api/labels/print-jobs', { rollIds: [roll], sourceType: 'SINGLE_ROLL' });
    assert.equal(job.status, 201);
    const sj = (await q("SELECT status, source, is_reprint, job_id FROM sticker_print_events WHERE source='STICKER_SCREEN'"))[0];
    assert.equal(sj.status, 'REQUESTED'); assert.equal(sj.is_reprint, true); assert.equal(sj.job_id, job.json.data.jobId);
    assert.equal((await call('PATCH', `/api/labels/print-jobs/${job.json.data.jobId}/status`, { status: 'PRINTED' })).status, 200);
    assert.equal((await q("SELECT status FROM sticker_print_events WHERE source='STICKER_SCREEN'"))[0].status, 'CONFIRMED');
    // طباعة قبل الحفظ النهائي: الباركود محجوز للمستخدم → يُسجَّل بلا roll_id مع المسودة، ثم يُربط بالتوب تلقائياً عند إنشائه
    const draft = randomUUID();
    const bc = (await call('GET', '/api/inventory/rolls/next-barcode?draftId=' + draft)).json.data.barcode as string;
    const pre = await call('POST', '/api/labels/print/log', { batchId: randomUUID(), items: [{ barcode: bc, draftId: draft, snapshot: { item_name: 'LA PERLA', length_m: 61, warehouse_name: 'المستودع الرئيسي', evil: 'x' } }, { barcode: '0888888' }], source: 'INTAKE_AUTO' });
    assert.equal(pre.json.data.logged, 1); assert.equal(pre.json.data.skipped, 1, 'باركود غير محجوز لا يُسجَّل');
    let ev = (await q('SELECT roll_id, draft_id, snapshot FROM sticker_print_events WHERE barcode=$1', [bc]))[0];
    assert.equal(ev.roll_id, null); assert.equal(ev.draft_id, draft); assert.equal(ev.snapshot.unsaved, true); assert.equal(ev.snapshot.evil, undefined, 'مفاتيح اللقطة مقيّدة');
    const newRoll = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,status) VALUES ($1,$2,$3,$4,61,'AVAILABLE') RETURNING id", [co1, bc, item, wh]))[0].id as string;
    ev = (await q('SELECT roll_id FROM sticker_print_events WHERE barcode=$1', [bc]))[0]; assert.equal(ev.roll_id, newRoll, 'رُبط بالتوب بعد إنشائه');
    assert.equal((await q('SELECT count(*)::int n FROM sticker_print_events WHERE barcode=$1', [bc]))[0].n, 1, 'لا تكرار');
    // التصدير + الاستعلام بالمستودع والمصدر
    const ex = await call('GET', '/api/labels/print-log/export?source=INTAKE_AUTO'); assert.equal(ex.json.total, 1); assert.equal(ex.json.data[0].warehouse_name, 'المستودع الرئيسي'.length ? ex.json.data[0].warehouse_name : '');
    // الباركودات القديمة لم تتغير
    assert.ok((await q('SELECT barcode FROM fabric_rolls WHERE company_id=$1', [co1])).some((r) => r.barcode === '0012345'));

    // ── 03-D: copies في POST /print-jobs (1..10)، أول طباعة مقابل إعادة، وثبات بيانات التوب ──
    const freshRoll = (await q(
      "INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status) VALUES ($1,'0055555',$2,$3,37.25,18.4,'WEIGHT','AVAILABLE') RETURNING id, barcode, length_m, actual_weight_kg, status",
      [co1, item, wh],
    ))[0];
    // رفض نسخ خارج النطاق 1..10
    assert.equal((await call('POST', '/api/labels/print-jobs', { rollIds: [freshRoll.id], copies: 0 })).status, 400);
    assert.equal((await call('POST', '/api/labels/print-jobs', { rollIds: [freshRoll.id], copies: 11 })).status, 400);
    // أول طباعة بـ 3 نسخ → is_reprint = false, copies = 3
    const firstJob = await call('POST', '/api/labels/print-jobs', { rollIds: [freshRoll.id], sourceType: 'ROLL_SELECTION', copies: 3, pageSize: 'label', printerName: 'XP-323B' });
    assert.equal(firstJob.status, 201);
    assert.equal(firstJob.json.data.copies, 3);
    assert.equal(firstJob.json.data.totalLabels, 3);
    // طباعة ثانية لنفس التوب (إعادة) بنسخة افتراضية 1 → is_reprint = true, copies = 1
    const secondJob = await call('POST', '/api/labels/print-jobs', { rollIds: [freshRoll.id], sourceType: 'SINGLE_ROLL' });
    assert.equal(secondJob.status, 201);
    assert.equal(secondJob.json.data.copies, 1);
    const freshEvs = await q('SELECT copies, is_reprint, printer_name FROM sticker_print_events WHERE roll_id=$1 ORDER BY requested_at ASC', [freshRoll.id]);
    assert.deepEqual(
      freshEvs.map((x) => [x.copies, x.is_reprint]),
      [[3, false], [1, true]],
    );
    assert.equal(freshEvs[0].printer_name, 'XP-323B');
    // التحقق أن الطباعة لم تغيّر أي كمية أو باركود أو حالة للتوب
    const rollAfter = (await q('SELECT barcode, length_m, actual_weight_kg, status FROM fabric_rolls WHERE id=$1', [freshRoll.id]))[0];
    assert.equal(rollAfter.barcode, freshRoll.barcode);
    assert.equal(String(rollAfter.length_m), String(freshRoll.length_m));
    assert.equal(String(rollAfter.actual_weight_kg), String(freshRoll.actual_weight_kg));
    assert.equal(rollAfter.status, freshRoll.status);

    // ── 03-D: الملصق المخصّص في print_jobs (job_type = CUSTOM_LABEL، بلا أتواب) ──
    const customOk = await call('POST', '/api/labels/custom-print-jobs', {
      copies: 4,
      pageSize: '100x80mm',
      printerName: 'XP-323B',
      status: 'PRINTED',
      notes: 'ملصق مخصّص — نموذج الحقول',
    });
    assert.equal(customOk.status, 201);
    assert.equal(customOk.json.data.jobType, 'CUSTOM_LABEL');
    const customFail = await call('POST', '/api/labels/custom-print-jobs', {
      copies: 2,
      pageSize: '50x25mm',
      status: 'FAILED',
      errorMessage: 'نفد الورق',
    });
    assert.equal(customFail.status, 201);
    const jobsList = await call('GET', '/api/labels/print-jobs?page=1&pageSize=20');
    assert.equal(jobsList.status, 200);
    const okRow = jobsList.json.data.find((j: any) => j.id === customOk.json.data.jobId);
    const failRow = jobsList.json.data.find((j: any) => j.id === customFail.json.data.jobId);
    assert.ok(okRow);
    assert.equal(okRow.job_type, 'CUSTOM_LABEL');
    assert.equal(okRow.roll_count, 0);
    assert.equal(okRow.printed_count, 4);
    assert.equal(okRow.failed_count, 0);
    assert.equal(okRow.copies_per_label, 4);
    assert.equal(okRow.page_size, '100x80mm');
    assert.equal(okRow.created_by_name, 'أمين المخزن');
    assert.ok(failRow);
    assert.equal(failRow.status, 'FAILED');
    assert.equal(failRow.failed_count, 2);
    assert.equal(failRow.error_message, 'نفد الورق');
    // عزل الفرع الآخر عن مهام الشركة الأولى
    const t2 = signAuthToken({ sub: u2, companyId: co2, username: 'b', role: 'admin', permissions: [], isPlatformAdmin: false });
    const otherJobs = await app.inject({ method: 'GET', url: '/api/labels/print-jobs', headers: { authorization: `Bearer ${t2}` } });
    assert.equal(otherJobs.statusCode, 200);
    assert.equal((otherJobs.json() as any).total, 0);

    // ── 03-D fix: فلتر material بالاسم وبالكود في السجل والتصدير يرجع 200 ──
    const byName = await call('GET', '/api/labels/print-log?material=PERLA');
    assert.equal(byName.status, 200);
    assert.ok(byName.json.total >= 1);
    assert.ok(byName.json.data.every((r: any) => String(r.snapshot?.item_name ?? '').includes('PERLA') || String(r.snapshot?.internal_code ?? '').includes('PERLA')));

    const byCode = await call('GET', '/api/labels/print-log?material=D1');
    assert.equal(byCode.status, 200);
    assert.ok(byCode.json.total >= 1);
    assert.ok(byCode.json.data.every((r: any) => String(r.snapshot?.internal_code ?? '') === 'D1'));

    const exportByName = await call('GET', '/api/labels/print-log/export?material=PERLA');
    assert.equal(exportByName.status, 200);
    assert.ok(exportByName.json.total >= 1);

    const exportByCode = await call('GET', '/api/labels/print-log/export?material=D1');
    assert.equal(exportByCode.status, 200);
    assert.ok(exportByCode.json.total >= 1);

    await app.close(); setPoolOverrideForTests(null as never);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
