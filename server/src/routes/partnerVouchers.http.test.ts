import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('partners via real routes: draft voucher edit (PUT), personal expense paid by company, COA/trial-balance reflection', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'pv_' + randomUUID().replaceAll('-', '');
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
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES ($1,$2,'B1','صندوق ليرة','TRY')", [box, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    const mk = async (name: string, kind: string, extra: object = {}) => {
      const r = await call('POST', '/api/partner-accounts', { name, kind, ...extra });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().data as { id: string; glAccountId: string };
    };
    const P1 = await mk('شريك 1', 'PARTNER'), P2 = await mk('شريك 2', 'PARTNER');
    const bal = async (id: string) => (await call('GET', `/api/partner-accounts/${id}`)).json().data.balances as Record<string, number>;

    const voucherBody = (type: 'RECEIPT' | 'PAYMENT', partnerId: string, amount: number) => ({
      voucherType: type, voucherDate: '2026-12-05', cashboxId: box, partyType: 'PARTNER', partyId: partnerId, partyName: 'x',
      amount, currencyCode: 'TRY', exchangeRateToUsd: 1, convertToUsd: false, amountUsd: 0, purpose: 'OTHER', description: 'اختبار',
    });

    // ── 1) مسودة ثم تعديلها بـ PUT (المبلغ والشريك) قبل الاعتماد
    const cr = await call('POST', '/api/vouchers', voucherBody('RECEIPT', P1.id, 400));
    assert.equal(cr.statusCode, 201, cr.body);
    const vid = cr.json().data.id as string;
    assert.deepEqual(await bal(P1.id), {}, 'المسودة لا أثر لها على الأرصدة');
    const up = await call('PUT', `/api/vouchers/${vid}`, voucherBody('RECEIPT', P2.id, 650));
    assert.equal(up.statusCode, 200, 'تعديل مسودة سند شريك: ' + up.body);
    const got = (await call('GET', `/api/vouchers/${vid}`)).json().data;
    assert.equal(got.party_type, 'PARTNER'); assert.equal(got.party_id, P2.id); assert.equal(Number(got.amount), 650); assert.equal(got.party_name, 'شريك 2');
    // شريك غير موجود/مجهول يُرفض عند التعديل
    assert.notEqual((await call('PUT', `/api/vouchers/${vid}`, voucherBody('RECEIPT', randomUUID(), 650))).statusCode, 200);
    assert.equal((await call('PATCH', `/api/vouchers/${vid}/confirm`, {})).statusCode, 200);
    assert.deepEqual(await bal(P1.id), {}); assert.deepEqual(await bal(P2.id), { TRY: 650 }, 'الإيداع يُقيَّد للشريك المعدَّل');
    // بعد الاعتماد لا يُعدَّل
    assert.equal((await call('PUT', `/api/vouchers/${vid}`, voucherBody('RECEIPT', P1.id, 1))).statusCode, 400);

    // ── 2) مصروف شخصي للشريك تدفعه الشركة (سند دفع): مدين على الشريك، ويخفض الخزينة
    const exp = await call('POST', '/api/vouchers', { ...voucherBody('PAYMENT', P1.id, 120), description: 'مصروف شخصي: فاتورة كهرباء منزل الشريك' });
    assert.equal(exp.statusCode, 201, exp.body);
    assert.equal((await call('PATCH', `/api/vouchers/${exp.json().data.id}/confirm`, {})).statusCode, 200);
    assert.deepEqual(await bal(P1.id), { TRY: -120 }, 'مدين على الشريك (يدين للشركة)');
    const cash = (await q('SELECT current_balance::float b FROM cashboxes WHERE id=$1', [box]))[0].b;
    assert.equal(cash, 650 - 120, 'الخزينة: +650 −120');
    // وسداده لاحقاً بسند قبض يصفّر الرصيد
    const back = await call('POST', '/api/vouchers', voucherBody('RECEIPT', P1.id, 120));
    assert.equal((await call('PATCH', `/api/vouchers/${back.json().data.id}/confirm`, {})).statusCode, 200);
    assert.deepEqual(await bal(P1.id), { TRY: 0 });

    // ── 3) انعكاس الأرصدة في شجرة الحسابات وميزان المراجعة
    const coa = (await call('GET', '/api/finance/chart-of-accounts')).json().data as Array<{ id: string; code: string; name: string; type: string; parentId: string | null; balance: number; byCurrency: Record<string, number> }>;
    const eq = coa.find((a) => a.id === P1.glAccountId)!;
    assert.equal(eq.code, '3201'); assert.equal(eq.type, 'equity', 'جاري الشركاء ضمن حقوق الملكية');
    assert.equal(eq.byCurrency.TRY, -650, 'رصيد الأستاذ (مدين−دائن) = −650 أي دائن 650 للشريكين');
    const parent = coa.find((a) => a.id === eq.parentId);
    assert.ok(parent, 'الحساب تحت أب (حقوق الملكية) لا يتيم');
    assert.ok(parent!.byCurrency.TRY <= -650 + 1e-6, 'الأب يجمع رصيد الشركاء');
    // قرض/ممول والإدارة ضمن الالتزامات
    const L = await mk('ممول', 'FINANCER'), M = await mk('مدير', 'MANAGEMENT');
    const dep = await call('POST', '/api/vouchers', voucherBody('RECEIPT', L.id, 300));
    await call('PATCH', `/api/vouchers/${dep.json().data.id}/confirm`, {});
    const coa2 = (await call('GET', '/api/finance/chart-of-accounts')).json().data as typeof coa;
    const loan = coa2.find((a) => a.id === L.glAccountId)!, mg = coa2.find((a) => a.id === M.glAccountId)!;
    assert.equal(loan.type, 'liability'); assert.equal(mg.type, 'liability');
    assert.equal(loan.byCurrency.TRY, -300);
    assert.ok(coa2.find((a) => a.id === loan.parentId), 'حساب التمويلات تحت أب (الالتزامات)');
    const { getGlTrialBalance } = await import('../services/glReportService.js');
    const tb = await getGlTrialBalance(co);
    for (const t of tb.totals) assert.ok(t.balanced, `ميزان المراجعة متوازن بعملة ${t.currency_code}`);
    assert.ok(tb.rows.some((r) => r.code === '3201') && tb.rows.some((r) => r.code === '2301'), 'حسابات الشركاء ظاهرة بالميزان');

    // ── 4) الميزانية العمومية: تصنيف بطبيعة الرصيد، تفكيك لكل شريك، لكل عملة بلا تحويل
    const boxUsd = randomUUID();
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code) VALUES ($1,$2,'B2','صندوق دولار','USD')", [boxUsd, co]);
    const wd = await call('POST', '/api/vouchers', voucherBody('PAYMENT', P1.id, 50));
    assert.equal((await call('PATCH', `/api/vouchers/${wd.json().data.id}/confirm`, {})).statusCode, 200);
    const usd = await call('POST', '/api/vouchers', { ...voucherBody('RECEIPT', P2.id, 70), cashboxId: boxUsd, currencyCode: 'USD', convertToUsd: true, amountUsd: 70 });
    assert.equal(usd.statusCode, 201, usd.body);
    assert.equal((await call('PATCH', `/api/vouchers/${usd.json().data.id}/confirm`, {})).statusCode, 200);
    // السندات تأخذ تاريخ اليوم، فالميزانية تُطلب حتى الغد لا حتى تاريخ ثابت
    const asOf = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const bsRes = await call('GET', `/api/finance/balance-sheet?asOf=${asOf}`);
    assert.equal(bsRes.statusCode, 200, bsRes.body);
    const bs = bsRes.json().data as import('../services/balanceSheetService.js').BalanceSheet;
    const tryS = bs.currencies.find((c) => c.currency === 'TRY')!, usdS = bs.currencies.find((c) => c.currency === 'USD')!;
    assert.ok(tryS.balanced && usdS.balanced, 'متوازنة لكل عملة: ' + JSON.stringify(bs.currencies.map((c) => [c.currency, c.difference])));
    assert.equal(tryS.assets.total, 950); assert.equal(tryS.liabilities.total, 300); assert.equal(tryS.equity.total, 650);
    assert.ok(tryS.assets.lines.some((l) => l.name.includes('مستحق من شريك 1') && l.amount === 50), 'جاري الشريك المدين أصل لا يُقاص مع غيره');
    assert.ok(tryS.equity.lines.some((l) => l.name.includes('شريك 2') && l.amount === 650), 'جاري الشريك الدائن ضمن حقوق الملكية');
    assert.ok(tryS.liabilities.lines.some((l) => l.name.includes('ممول') && l.amount === 300), 'التمويل بصفة قرض التزام لا حقوق ملكية');
    assert.equal(usdS.equity.total, 70); assert.equal(usdS.assets.total, 70, 'الدولار مستقل عن الليرة');
    // تاريخ قبل أي حركة = لا شيء؛ وفلتر العملة
    assert.deepEqual((await call('GET', '/api/finance/balance-sheet?asOf=2026-12-01')).json().data.currencies, []);
    const onlyUsd = (await call('GET', `/api/finance/balance-sheet?asOf=${asOf}&currency=USD`)).json().data.currencies;
    assert.deepEqual(onlyUsd.map((c: { currency: string }) => c.currency), ['USD']);
    assert.equal((await call('GET', `/api/finance/balance-sheet/print?asOf=${asOf}`)).statusCode, 200);
    assert.equal((await call('GET', `/api/finance/balance-sheet/export?asOf=${asOf}`)).statusCode, 200);

    // نتيجة الفترة (إيراد/مصروف غير مقفل) وأصل برصيد دائن (يُعرض التزاماً)
    const { getGlAccountIdByKey, GL_KEYS } = await import('../services/glCoaService.js');
    const cashGl = await getGlAccountIdByKey(fakeClient as never, co, GL_KEYS.CASH);
    const revGl = await getGlAccountIdByKey(fakeClient as never, co, GL_KEYS.SALES_REVENUE);
    const arGl = await getGlAccountIdByKey(fakeClient as never, co, GL_KEYS.AR);
    const je = (await q("INSERT INTO journal_entries (company_id, entry_no, entry_date, description, source_type, status) VALUES ($1,'JE-BS-1','2026-12-06','t','MANUAL','POSTED') RETURNING id", [co]))[0].id;
    const ln = (no: number, gl: string, d: number, c: number) => q("INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, debit, credit, currency_code) VALUES ($1,$2,$3,$4,$5,$6,'TRY')", [co, je, no, gl, d, c]);
    await ln(1, cashGl, 500, 0); await ln(2, revGl, 0, 800); await ln(3, arGl, 300, 0);
    const je2 = (await q("INSERT INTO journal_entries (company_id, entry_no, entry_date, description, source_type, status) VALUES ($1,'JE-BS-2','2026-12-07','t','MANUAL','POSTED') RETURNING id", [co]))[0].id;
    await q("INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, debit, credit, currency_code) VALUES ($1,$2,1,$3,0,400,'TRY'),($1,$2,2,$4,400,0,'TRY')", [co, je2, arGl, cashGl]);
    const bs2 = (await call('GET', `/api/finance/balance-sheet?asOf=${asOf}&currency=TRY`)).json().data.currencies[0];
    assert.ok(bs2.balanced, 'متوازنة بعد الإيراد: ' + bs2.difference);
    assert.ok(bs2.equity.lines.some((l: { name: string; amount: number }) => l.name.includes('أرباح') && l.amount === 800), 'نتيجة الفترة ضمن حقوق الملكية');
    assert.ok(bs2.liabilities.lines.some((l: { name: string; amount: number }) => l.name.includes('دفعات مقدّمة') && l.amount === 100), 'العملاء برصيد دائن (300−400) يظهر التزاماً');

    await app.close();
  } finally {
    setPoolOverrideForTests(null);
    await db.query('ROLLBACK');
    await db.end();
  }
});
