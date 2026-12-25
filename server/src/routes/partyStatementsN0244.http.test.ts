/**
 * N-0244 — اختبارات حساسة على PostgreSQL معزول + HTTP:
 * 1) الرصيد الافتتاحي المستورد: يُعرض ببداية الفترة الفعلية لا يوم الاستيراد، ويحافظ على الرصيد بفترات مخصصة تسبق يوم الاستيراد.
 * 2) كامل الفترة: أقدم حركة بتاريخها الأصلي حتى اليوم، وتطابق الجماعي والفردي، وعزل الفروع الثلاثة.
 * 3) عملات متعددة (بما فيها عملة برصيد افتتاحي فقط).
 * 4) الشيكات قيد التحصيل حسب تاريخ نهاية الفترة (شيك حُصّل لاحقاً يبقى معلقاً بالفترة السابقة).
 * 5) الموردين: النطاق والاتجاه.
 * 6) مهام تحويل PDF بالأجزاء (gzip) وعزل الملكية.
 * 7) تيليغرام «لشخص آخر» يرفض ربط عميل/مورد أو chatId خام.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import pg from 'pg';

const WAIT = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('N-0244 statements, ranges, cheques as-of, isolation, render jobs, telegram recipient', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  const stmtSvc = await import('../services/partyStatementService.js');
  const { __resetRenderJobsForTests, createRenderJob, putRenderJobChunk, startRenderJob, getRenderJobStatus, getRenderJobPdf } = await import('../services/pdfRenderJobService.js');
  __resetRenderJobsForTests();

  try {
    await db.query('BEGIN');
    const schema = 'n244_' + randomUUID().replaceAll('-', '');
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
    stmtSvc.__setStatementDbForTests(db as never);
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;

    // 3 branches: EG, TR, SY
    const eg = randomUUID(), tr = randomUUID(), sy = randomUUID();
    const egAdmin = randomUUID(), egOther = randomUUID(), trAdmin = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_language,default_currency_code) VALUES ($1,'EG','CLOTEX EG',true,'ar','EGP'),($2,'TR','CLOTEX TR',true,'tr','TRY'),($3,'SY','CLOTEX SY',true,'ar','USD')", [eg, tr, sy]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'eg_adm','x','admin',true),($3,$2,'eg_u2','x','admin',true),($4,$5,'tr_adm','x','admin',true)", [egAdmin, eg, egOther, trAdmin, tr]);

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { ensureCompanyInvoiceGlAccounts } = await import('../services/glCoaService.js');
    for (const c of [eg, tr, sy]) {
      await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
      await ensureCompanyInvoiceGlAccounts(fakeClient as never, c);
    }

    const custEg = randomUUID(), custZero = randomUUID(), custTr = randomUUID(), suppEg = randomUUID(), boxEg = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C-EG','نيو اسد اختبار'),($3,$2,'C-0','عميل صفري'),($4,$5,'C-TR','Musteri TR')", [custEg, eg, custZero, custTr, tr]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S-EG','مورد اختبار')", [suppEg, eg]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES ($1,$2,'B1','صندوق','EGP')", [boxEg, eg]);

    const { signAuthToken } = await import('../middleware/auth.js');
    const egTok = signAuthToken({ sub: egAdmin, companyId: eg, username: 'eg_adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const egOtherTok = signAuthToken({ sub: egOther, companyId: eg, username: 'eg_u2', role: 'admin', permissions: [], isPlatformAdmin: false });
    const trTok = signAuthToken({ sub: trAdmin, companyId: tr, username: 'tr_adm', role: 'admin', permissions: [], isPlatformAdmin: false });

    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    // 1) Legacy import: opening dated 2026-12-06 (import day) while legacy movements start 2026-01-01
    const base = { debit: 0, credit: 0, netDebit: 0, netCredit: 0, raw: ['x'] };
    const importRes = await app.inject({
      method: 'POST',
      url: `/api/customers/${custEg}/legacy-statement-import`,
      headers: { authorization: `Bearer ${egTok}` },
      payload: {
        fileName: 'new_asad.xlsx',
        currencyCode: 'EGP',
        openingBalanceDebit: 840757.74,
        openingBalanceCredit: 0,
        rows: [
          { rowIndex: 1, headerRowIndex: 1, description: 'رصيد لتاريخه', ...base },
          { rowIndex: 2, headerRowIndex: 2, documentType: 'فاتورة بيع', documentNo: '501', documentDate: '2026-01-01', description: 'إذن', ...base, debit: 1000 },
          { rowIndex: 3, headerRowIndex: 2, description: 'قماش قطن', quantity: 10, unitPrice: 100, lineTotal: 1000, unit: 'متر', ...base },
          { rowIndex: 4, headerRowIndex: 4, documentType: 'قيد مالي', documentNo: '900', documentDate: '2026-01-15', description: 'دفعة بنكية', ...base, credit: 250 },
        ],
      },
    });
    assert.equal(importRes.statusCode, 201, importRes.body);
    // Simulate prod: OPENING journal entry_date = 2026-12-06 (import day)
    await q("UPDATE journal_entries SET entry_date='2026-12-06' WHERE company_id=$1 AND source_type='OPENING'", [eg]);

    // 2) Add an opening-only USD journal entry for custEg (must appear in statement-by-currency!)
    const usdJe = randomUUID();
    const usdAcct = (await q("SELECT gl_account_id FROM journal_lines WHERE company_id=$1 AND party_id=$2 LIMIT 1", [eg, custEg]))[0].gl_account_id;
    await q("INSERT INTO journal_entries(id,company_id,entry_no,entry_date,source_type,description,status) VALUES ($1,$2,'JE-USD-OP','2026-01-02','OPENING','افتتاحي دولار','POSTED')", [usdJe, eg]);
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,party_type,party_id,description,debit,credit,currency_code) VALUES ($1,$2,1,$3,'CUSTOMER',$4,'افتتاحي دولار',100,0,'USD')", [eg, usdJe, usdAcct, custEg]);

    // 3) Pending cheque received 2026-12-01 and cleared 2026-12-20
    const vId = randomUUID(), chkId = randomUUID();
    await q("INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'RV-1','RECEIPT','2026-12-01','CUSTOMER',$3,'نيو اسد اختبار',50000,'EGP','CONFIRMED',1000,0.02)", [vId, eg, custEg]);
    await q("INSERT INTO checks(id,company_id,check_no,bank_name,amount,currency_code,due_date,status) VALUES ($1,$2,'CH-1','بنك مصر',50000,'EGP','2026-12-20','CLEARED')", [chkId, eg]);
    await q("INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code,check_id) VALUES ($1,$2,$3,'CHECK',50000,'EGP',$4)", [eg, vId, boxEg, chkId]);
    await q("INSERT INTO check_status_history(check_id,from_status,to_status,changed_at) VALUES ($1,'RECEIVED','CLEARED','2026-12-20T10:00:00Z')", [chkId]);

    // Test statement-range
    const rRange = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement-range`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rRange.statusCode, 200, rRange.body);
    const rangeData = rRange.json().data;
    assert.equal(rangeData.firstMovementDate, '2026-01-01');
    assert.equal(rangeData.fullFrom, '2026-01-01');
    assert.ok(rangeData.currencies.includes('EGP') && rangeData.currencies.includes('USD'), JSON.stringify(rangeData.currencies));

    // Test full statement EGP: opening = 840757.74, debit = 1000, credit = 250 + 50000 = 50250
    const rFull = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement?period=full&currency=EGP`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rFull.statusCode, 200, rFull.body);
    const stFull = rFull.json().data;
    assert.equal(stFull.period.from, '2026-01-01');
    assert.equal(stFull.period.mode, 'full');
    assert.equal(Number(stFull.openingBalance.toFixed(2)), 840757.74);
    assert.equal(Number(stFull.totals.debit.toFixed(2)), 1000);
    assert.equal(Number(stFull.totals.credit.toFixed(2)), 50250);
    assert.equal(Number(stFull.totals.closingBalance.toFixed(2)), 791507.74);
    // Cheque cleared on 2026-12-20 → as of today (2026-12-24+) it is NOT pending
    assert.equal(Number((stFull.totals.pendingChecksTotal ?? 0).toFixed(2)), 0);

    // Test custom period BEFORE import date (2026-01-01..2026-02-01): opening STILL 840757.74!
    const rBefore = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement?fromDate=2026-01-01&toDate=2026-02-01&currency=EGP`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rBefore.statusCode, 200, rBefore.body);
    const stBefore = rBefore.json().data;
    assert.equal(Number(stBefore.openingBalance.toFixed(2)), 840757.74);
    assert.equal(Number(stBefore.totals.debit.toFixed(2)), 1000);
    assert.equal(Number(stBefore.totals.credit.toFixed(2)), 250);
    assert.equal(Number(stBefore.totals.closingBalance.toFixed(2)), 841507.74);

    // Test custom period ending 2026-12-10 (BEFORE cheque cleared on 2026-12-20): cheque IS pending!
    const rChkPending = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement?fromDate=2026-01-01&toDate=2026-12-10&currency=EGP`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rChkPending.statusCode, 200, rChkPending.body);
    assert.equal(Number((rChkPending.json().data.totals.pendingChecksTotal ?? 0).toFixed(2)), 50000);

    // Test statement-by-currency includes opening-only USD
    const rByCur = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement-by-currency?period=full`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rByCur.statusCode, 200, rByCur.body);
    const byCur = rByCur.json().data.byCurrency as Array<{ currency: string; totals: { closingBalance: number } }>;
    assert.ok(byCur.some((x) => x.currency === 'EGP'), 'EGP missing');
    const usdEntry = byCur.find((x) => x.currency === 'USD');
    assert.ok(usdEntry && Number(usdEntry.totals.closingBalance.toFixed(2)) === 100, 'opening-only USD missing: ' + JSON.stringify(byCur));

    // Test batch statement-ranges matches individual + isolates branches
    const rBatch = await app.inject({
      method: 'POST',
      url: '/api/customers/statement-ranges',
      headers: { authorization: `Bearer ${egTok}` },
      payload: { ids: [custEg, custZero, custTr] },
    });
    assert.equal(rBatch.statusCode, 200, rBatch.body);
    const batchList = rBatch.json().data as Array<{ partyId: string; fullFrom: string; rowCount: number }>;
    assert.equal(batchList.length, 2, 'TR customer must be excluded from EG batch');
    assert.equal(batchList.find((x) => x.partyId === custEg)?.fullFrom, rangeData.fullFrom);

    // Branch isolation: TR admin cannot query EG customer range
    const rIso = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement-range`, headers: { authorization: `Bearer ${trTok}` } });
    assert.equal(rIso.statusCode, 404);

    // Supplier range + batch ranges
    const rSuppRange = await app.inject({ method: 'GET', url: `/api/suppliers/${suppEg}/statement-range`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rSuppRange.statusCode, 200);
    const rSuppBatch = await app.inject({ method: 'POST', url: '/api/suppliers/statement-ranges', headers: { authorization: `Bearer ${egTok}` }, payload: { ids: [suppEg] } });
    assert.equal(rSuppBatch.statusCode, 200);
    assert.equal(rSuppBatch.json().data.length, 1);

    // Render job HTTP lifecycle (gzip chunks, ownership check, mock renderer for unit speed)
    const sampleHtml = '<html><body>' + '<tr><td>صف</td></tr>'.repeat(4000) + '</body></html>';
    const gz = gzipSync(Buffer.from(sampleHtml, 'utf8'));
    const createRes = await app.inject({
      method: 'POST', url: '/api/documents/render-jobs', headers: { authorization: `Bearer ${egTok}` },
      payload: { fileName: 'test.pdf', totalChunks: 1, encoding: 'gzip' },
    });
    assert.equal(createRes.statusCode, 200, createRes.body);
    const jobId = createRes.json().data.id as string;

    const putRes = await app.inject({
      method: 'PUT', url: `/api/documents/render-jobs/${jobId}/chunks/0`,
      headers: { authorization: `Bearer ${egTok}`, 'content-type': 'application/octet-stream' },
      payload: gz,
    });
    assert.equal(putRes.statusCode, 200, putRes.body);

    // Ownership isolation: another user in same company cannot access job
    const hijackRes = await app.inject({ method: 'GET', url: `/api/documents/render-jobs/${jobId}`, headers: { authorization: `Bearer ${egOtherTok}` } });
    assert.equal(hijackRes.statusCode, 404);

    // Service-level fast verification with deterministic renderer (no external Chromium wait here)
    const j2 = createRenderJob({ companyId: eg, userId: egAdmin, fileName: 'fast.pdf', totalChunks: 2, encoding: 'gzip' });
    const mid = Math.ceil(gz.length / 2);
    putRenderJobChunk(eg, egAdmin, j2.id, 0, gz.subarray(0, mid));
    putRenderJobChunk(eg, egAdmin, j2.id, 1, gz.subarray(mid));
    let seenLen = 0;
    startRenderJob(eg, egAdmin, j2.id, async (h) => { seenLen = h.length; return Buffer.from('%PDF-1.4\n%%EOF'); });
    for (let i = 0; i < 20; i++) {
      if (getRenderJobStatus(eg, egAdmin, j2.id).status === 'DONE') break;
      await WAIT(20);
    }
    assert.equal(seenLen, sampleHtml.length);
    assert.equal(getRenderJobPdf(eg, egAdmin, j2.id).pdf.subarray(0, 5).toString(), '%PDF-');

    // N-0244 review: future movement must NOT pull default fullTo beyond today
    const futureInvId = randomUUID();
    await q("INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,total_amount,total_amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'SI-FUT',$3,'2099-01-01','CONFIRMED','EGP',500,10,0.02)", [futureInvId, eg, custEg]).catch(() => undefined);
    const { todayYmd } = await import('../utils/businessDate.js');
    const rRangeToday = await app.inject({ method: 'GET', url: `/api/customers/${custEg}/statement-range`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rRangeToday.statusCode, 200);
    assert.equal(rRangeToday.json().data.fullTo, todayYmd(), 'fullTo must stay at today');

    // N-0244 review: supplier issued pending cheque (PAYMENT voucher) with historical status as of toDate
    const svId = randomUUID(), schkId = randomUUID();
    await q("INSERT INTO vouchers(id,company_id,voucher_no,voucher_type,voucher_date,party_type,party_id,party_name,amount,currency_code,status,amount_usd,exchange_rate_to_usd) VALUES ($1,$2,'PV-1','PAYMENT','2026-12-02','SUPPLIER',$3,'مورد اختبار',15000,'EGP','CONFIRMED',300,0.02)", [svId, eg, suppEg]);
    await q("INSERT INTO checks(id,company_id,check_no,bank_name,amount,currency_code,due_date,status) VALUES ($1,$2,'SCH-1','بنك مصر',15000,'EGP','2026-12-22','CLEARED')", [schkId, eg]);
    await q("INSERT INTO voucher_lines(company_id,voucher_id,cashbox_id,payment_method,amount,currency_code,check_id) VALUES ($1,$2,$3,'CHECK',15000,'EGP',$4)", [eg, svId, boxEg, schkId]);
    await q("INSERT INTO check_status_history(check_id,from_status,to_status,changed_at) VALUES ($1,'PAID_OUT','CLEARED','2026-12-22T10:00:00Z')", [schkId]);
    const rSuppChk = await app.inject({ method: 'GET', url: `/api/suppliers/${suppEg}/statement?fromDate=2026-12-01&toDate=2026-12-10&currency=EGP`, headers: { authorization: `Bearer ${egTok}` } });
    assert.equal(rSuppChk.statusCode, 200, rSuppChk.body);
    const suppPend = rSuppChk.json().data.pendingChecks as Array<{ status: string; amount: number }>;
    assert.equal(suppPend.length, 1, 'supplier issued cheque must be pending as of 2026-12-10');
    assert.equal(suppPend[0].status, 'PAID_OUT', 'historical status before clearing must be PAID_OUT');
    assert.equal(suppPend[0].amount, 15000);

    // Telegram recipientMode='other' rejects raw chatId and rejects CUSTOMER chat link (no external send!)
    await q("INSERT INTO system_settings(company_id,key,value) VALUES ($1,'mail',$2::jsonb)", [eg, JSON.stringify({ telegramBotToken: '000000:TEST-TOKEN-NO-EXTERNAL-CALL' })]);
    await q("INSERT INTO telegram_bot_settings(company_id,bot_token_encrypted,is_enabled,created_by_user_id,updated_by_user_id) VALUES ($1,'',true,$2,$2)", [eg, egAdmin]);
    const custLinkId = randomUUID();
    await q("INSERT INTO telegram_chat_links(id,company_id,chat_id,target_type,target_id,target_name,is_active) VALUES ($1,$2,'99999','CUSTOMER',$3,'عميل',true)", [custLinkId, eg, custEg]);
    const mgrLinkId = randomUUID();
    await q("INSERT INTO telegram_chat_links(id,company_id,chat_id,target_type,target_id,target_name,is_active,can_receive_reports) VALUES ($1,$2,'88888','USER',null,'مدير',true,true)", [mgrLinkId, eg]);
    const rTgRaw = await app.inject({
      method: 'POST', url: '/api/telegram/statement', headers: { authorization: `Bearer ${egTok}` },
      payload: { documentType: 'STATEMENT', recipientMode: 'other', chatId: '99999', message: 'msg' },
    });
    assert.equal(rTgRaw.statusCode, 502);
    assert.match(rTgRaw.body, /اختر المحادثة/);
    const rTgCust = await app.inject({
      method: 'POST', url: '/api/telegram/statement', headers: { authorization: `Bearer ${egTok}` },
      payload: { documentType: 'STATEMENT', recipientMode: 'other', chatLinkId: custLinkId, message: 'msg' },
    });
    assert.equal(rTgCust.statusCode, 502);
    assert.match(rTgCust.body, /تخص طرفاً/);
    // N-0244 review: recipientMode='party' for a party with NO chat link MUST fail instead of falling back to manager link!
    const rTgNoFallback = await app.inject({
      method: 'POST', url: '/api/telegram/statement', headers: { authorization: `Bearer ${egTok}` },
      payload: { documentType: 'STATEMENT', recipientMode: 'party', partyType: 'customer', partyId: custZero, targetType: 'CUSTOMER', targetId: custZero, eventType: 'STATEMENT_SHARE', message: 'msg' },
    });
    assert.equal(rTgNoFallback.statusCode, 502);
    assert.match(rTgNoFallback.body, /لن تُرسل نسخة بديلة للإدارة/);

    await app.close();
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
