import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * C-042: شيك بغير الدولار في فرع أستاذه بالدولار: يخرج من الحسابات بما دخل به (المبلغ والعملة المقيَّدان)، سواء ارتدّ أو تحصّل،
 * ويبقى كشف العميل والمورد كما كان. وفرع مصر لا يتغير.
 */
test('C-042: قيود الشيك بغير الدولار تُعكس بما قُيِّد فعلاً عند التظهير والارتجاع والتحصيل', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c42_' + randomUUID().replaceAll('-', '');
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
    const { signAuthToken } = await import('../middleware/auth.js');
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { getPartyBalances } = await import('../services/partyBalancesService.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    type Opts = { convert?: boolean; endorse?: 'supplier' | 'customer'; endorseConvert?: boolean; viaVoucher?: boolean; end: 'return' | 'clear' | 'clear+return'; before?: (checkId: string) => Promise<void> };
    /** فرع كامل؛ يعيد دالة تنفّذ دورة شيك وتعطي أرصدة الأستاذ المتبقية وأرصدة الطرفين في الكشف والجدول والكشف الموحّد. */
    const branch = async (code: string, base: string, ccy: string) => {
      const co = randomUUID(), user = randomUUID();
      await q('INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$2,true,$3)', [co, code, base]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)", [user, co, `adm${code}`]);
      await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
      const token = signAuthToken({ sub: user, companyId: co, username: `adm${code}`, role: 'admin', permissions: [], isPlatformAdmin: false });
      const setRate = async (rate: number) => {
        await q('DELETE FROM exchange_rates WHERE company_id=$1 AND currency_code=$2', [co, ccy]);
        await q("INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd,is_active) VALUES ($1,$2,'عملة',$3,true)", [co, ccy, rate]);
      };
      const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
        const r = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
        assert.ok(r.statusCode < 300, `${url}: ${r.body}`);
        return r.json().data;
      };
      const bank = randomUUID();
      await q("INSERT INTO cashboxes(id,company_id,name,code,currency_code,account_kind,current_balance,is_active) VALUES ($1,$2,'بنك','BNK',$3,'BANK',0,true)", [bank, co, ccy]);
      let n = 0;
      const run = async (o: Opts) => {
        await setRate(40);
        const cu = randomUUID(), other = randomUUID(), no = `${code}${++n}`, kind = o.endorse ?? 'supplier';
        await q('INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,$3,$3)', [cu, co, `CU${no}`]);
        await q(`INSERT INTO ${kind}s(id,company_id,code,name) VALUES ($1,$2,$3,$3)`, [other, co, `PY${no}`]);
        const seen = (await q('SELECT COALESCE(array_agg(id),$1::uuid[]) a FROM journal_entries', [[]]))[0].a;
        const ledger = async () => Object.fromEntries((await q(
          `SELECT REPLACE(ga.system_key,'GL_','') || ' ' || jl.currency_code AS k, SUM(jl.debit-jl.credit)::float8 v FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id
            WHERE jl.company_id=$1 AND NOT jl.entry_id = ANY($2::uuid[]) GROUP BY 1 HAVING SUM(jl.debit-jl.credit)<>0 ORDER BY 1`, [co, seen])).map((x) => [x.k, x.v]));
        const party = async (k: 'customer' | 'supplier', id: string) => {
          const by = (await call('GET', `/api/${k}s/${id}/statement-by-currency`)).byCurrency as Array<{ currency: string; totals: { closingBalance: number } }>;
          const unified = (await call('GET', `/api/${k}s/${id}/statement`)).rows.at(-1)?.balance ?? 0;
          const table = (await getPartyBalances(fakeClient as never, co, k.toUpperCase() as 'CUSTOMER')).rows.find((x) => x.id === id)?.currencies ?? [];
          return { statement: by.map((x) => [x.currency, x.totals.closingBalance + 0]), unified: unified + 0, table: table.map((x) => [x.currency, x.balance + 0]) };
        };
        const v = await call('POST', '/api/vouchers', {
          voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cu, partyName: 'c', amount: 4000, currencyCode: ccy, convertToUsd: o.convert, exchangeRateToUsd: o.convert === false ? undefined : 40,
          paymentMethod: 'OTHER', lines: [{ paymentMethod: 'CHECK', amount: 4000, checkDetails: { checkNo: no, bankName: 'b', dueDate: '2027-01-15' } }],
        });
        await call('PATCH', `/api/vouchers/${v.id}/confirm`, {});
        const id = (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string;
        await setRate(50); // تغيّر السعر بين القبض والتظهير: لا يؤثر
        const to = { partyType: kind.toUpperCase(), partyId: other, partyName: 'p' };
        if (o.viaVoucher) {
          const box = (await q("SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS' AND currency_code=$2", [co, ccy]))[0].id;
          const p = await call('POST', '/api/vouchers', { voucherType: 'PAYMENT', ...to, amount: 4000, currencyCode: ccy, convertToUsd: o.endorseConvert, paymentMethod: 'OTHER', lines: [{ paymentMethod: 'CHECK', cashboxId: box, amount: 4000, checkId: id }] });
          await call('PATCH', `/api/vouchers/${p.id}/confirm`, {});
        } else if (o.endorse) await call('POST', '/api/vouchers/endorse-check', { checkId: id, ...to, convertToUsd: o.endorseConvert });
        else if (o.end !== 'return') await call('POST', `/api/checks/${id}/deposit`, { bankCashboxId: bank });
        const mid = await ledger();
        for (const step of o.end.split('+')) {
          if (step === 'return') await o.before?.(id);
          await call('POST', `/api/checks/${id}/${step}`, {});
        }
        return { mid, ledger: await ledger(), customer: await party('customer', cu), payee: o.endorse || o.viaVoucher ? await party(kind, other) : null };
      };
      return { co, run };
    };
    const zero = (ccy: string) => ({ statement: [[ccy, 0]], unified: 0, table: [[ccy, 0]] });

    const tr = await branch('TR', 'USD', 'TRY');
    // أ) سند قبض محوَّل للدولار، ب) سند قبض بلا تحويل والتظهير يطلب التحويل، ج) كلاهما بلا تحويل
    for (const [name, o, ccy, amt] of [
      ['أ', { convert: true }, 'USD', 100], ['أ مع طلب عدم التحويل', { convert: true, endorseConvert: false }, 'USD', 100],
      ['ب', { convert: false, endorseConvert: true }, 'TRY', 4000], ['ب بلا طلب', { convert: false }, 'TRY', 4000], ['ج', { convert: false, endorseConvert: false }, 'TRY', 4000],
    ] as Array<[string, Partial<Opts>, string, number]>) {
      const back = await tr.run({ ...o, endorse: 'supplier', end: 'return' });
      assert.deepEqual(back.mid, { [`AP ${ccy}`]: amt, [`CHECKS_ENDORSED ${ccy}`]: -amt, [`CHECKS_RECEIVABLE ${ccy}`]: amt, [`CUSTOMER_ADVANCES ${ccy}`]: -amt }, `${name}: التظهير بوضع سند القبض وسعره`);
      assert.deepEqual(back.ledger, {}, `${name}: بعد الارتجاع كل الحسابات صفر بكل عملة`);
      assert.deepEqual([back.customer, back.payee], [zero('TRY'), zero('TRY')], `${name}: كشف العميل والمورد (بالعملة وبالدولار الموحّد) والجدول صفر`);
      const paid = await tr.run({ ...o, endorse: 'supplier', end: 'clear' });
      assert.deepEqual(paid.ledger, { [`AP ${ccy}`]: amt, [`CUSTOMER_ADVANCES ${ccy}`]: -amt }, `${name}: بعد التحصيل حسابا الشيكات صفر والطرفان وحدهما`);
      assert.deepEqual([paid.customer.table, paid.payee!.table], [[['TRY', -4000]], [['TRY', -4000]]]);
    }
    // الشيك لعميل آخر بدل مورد
    const cc = await tr.run({ convert: true, endorse: 'customer', end: 'return' });
    assert.deepEqual([cc.ledger, cc.customer, cc.payee], [{}, zero('TRY'), zero('TRY')], 'مظهَّر لعميل ثم مرتجع');

    // قيود بعملتين مختلفتين (كالشيكات المظهّرة قبل الإصلاح): كل طرف يُعكس بما قُيِّد له
    const oldBack = await tr.run({ convert: false, endorseConvert: true, viaVoucher: true, end: 'return' });
    assert.deepEqual(oldBack.mid, { 'AP USD': 80, 'CHECKS_ENDORSED USD': -80, 'CHECKS_RECEIVABLE TRY': 4000, 'CUSTOMER_ADVANCES TRY': -4000 });
    assert.deepEqual([oldBack.ledger, oldBack.customer, oldBack.payee], [{}, zero('TRY'), zero('TRY')], 'قديم مرتجع: لا يبقى شيء');
    const oldPaid = await tr.run({ convert: false, endorseConvert: true, viaVoucher: true, end: 'clear' });
    assert.deepEqual(oldPaid.ledger, { 'AP USD': 80, 'CHECKS_ENDORSED TRY': 4000, 'CHECKS_ENDORSED USD': -80, 'CUSTOMER_ADVANCES TRY': -4000 }, 'قديم متحصّل: 1104 صفر، ووضع العملتين داخل «شيكات مظهّرة» بلا أثر على الأرباح');
    const rates = await tr.run({ convert: true, endorseConvert: true, viaVoucher: true, end: 'clear' });
    assert.deepEqual(rates.ledger, { 'AP USD': 80, 'CUSTOMER_ADVANCES USD': -100, 'FX_GAIN_LOSS USD': 20 }, 'سعران مختلفان: الفرق وحده في فروقات الصرف');

    // شيك لم يُظهَّر: ارتجاع، وتحصيل بالبنك، وارتجاع بعد التحصيل
    for (const [convert, ccy, amt] of [[true, 'USD', 100], [false, 'TRY', 4000]] as const) {
      const back = await tr.run({ convert, end: 'return' });
      assert.deepEqual([back.ledger, back.customer], [{}, zero('TRY')], `ارتجاع عادي ${ccy}`);
      assert.deepEqual((await tr.run({ convert, end: 'clear' })).ledger, { [`BANK ${ccy}`]: amt, [`CUSTOMER_ADVANCES ${ccy}`]: -amt }, `تحصيل بالبنك ${ccy}`);
      assert.deepEqual((await tr.run({ convert, end: 'clear+return' })).ledger, {}, `ارتجاع بعد التحصيل ${ccy}`);
    }
    // تحصيل قديم قُيِّد بمبلغ الليرة كأنه دولار: ارتجاعه يعيد كل حساب إلى صفر
    const oldBank = await tr.run({ convert: true, end: 'clear+return', before: async (id) => {
      await q("UPDATE journal_lines SET debit=CASE WHEN debit>0 THEN 4000 ELSE 0 END, credit=CASE WHEN credit>0 THEN 4000 ELSE 0 END WHERE entry_id=(SELECT id FROM journal_entries WHERE source_type='CHECK_DEPOSIT' AND source_id=$1)", [id]);
    } });
    assert.deepEqual(oldBank.ledger, {}, 'تحصيل قديم خاطئ ثم ارتجاع');

    // شيك بالدولار في الفرع نفسه، ومصر بالجنيه: كما كانا
    for (const [code, base, ccy] of [['TU', 'USD', 'USD'], ['EG', 'EGP', 'EGP']] as const) {
      const b = await branch(code, base, ccy);
      for (const convert of [true, undefined]) {
        const back = await b.run({ convert, endorse: 'supplier', end: 'return' });
        assert.deepEqual(back.mid, { [`AP ${ccy}`]: 4000, [`CHECKS_ENDORSED ${ccy}`]: -4000, [`CHECKS_RECEIVABLE ${ccy}`]: 4000, [`CUSTOMER_ADVANCES ${ccy}`]: -4000 });
        assert.deepEqual([back.ledger, back.customer, back.payee], [{}, zero(ccy), zero(ccy)], `${code} ارتجاع`);
        assert.deepEqual((await b.run({ convert, endorse: 'supplier', end: 'clear' })).ledger, { [`AP ${ccy}`]: 4000, [`CUSTOMER_ADVANCES ${ccy}`]: -4000 }, `${code} تحصيل`);
        assert.deepEqual((await b.run({ convert, end: 'clear+return' })).ledger, {}, `${code} بنك`);
      }
    }
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
