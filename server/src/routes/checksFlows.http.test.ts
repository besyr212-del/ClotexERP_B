import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cheque flows: bank-only collection, deposited-return, endorse/recover/collect, cancel, per-action permissions, entries dump', {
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
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });

    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const cust = randomUUID(), sup = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل الشيكات')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد الأقمشة')", [sup, co]);
    const glNet = async (key: string, party: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key = ANY(string_to_array($2, ',')) AND jl.party_id=$3`, [co, key, party]))[0].n) || 0;
    const sysNet = async (key: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$2`, [co, key]))[0].n) || 0;
    const stClose = async (url: string) => { const r = (await call('GET', url)).json().data.rows as Array<Record<string, any>>; return r.length ? Number(r[r.length - 1].balance) : 0; };
    const { writeFile } = await import('node:fs/promises');
    const { saveUserPermissions } = await import('../services/userPermissionService.js');
    const bank = randomUUID(), cash = randomUUID();
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$3,'B1','بنك','USD',0,'BANK'),($2,$3,'C1','صندوق نقدي','USD',0,'CASH')", [bank, cash, co]);
    const boxBal = async (b: string) => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [b]))[0].current_balance);
    const sys = async (key: string) => (Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$2", [co, key]))[0].n)) || 0;
    const cnet = async (cu: string) => (Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key IN ('GL_AR','GL_CUSTOMER_ADVANCES') AND jl.party_id=$2", [co, cu]))[0].n)) || 0;
    const snet = async (su: string) => (Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key='GL_AP' AND jl.party_id=$2", [co, su]))[0].n)) || 0;
    const checksBox = () => 0;
    void checksBox;
    const seen = new Set<string>();
    const out: string[] = ['# قيود دورة الشيك — مستخرجة من اختبار آلي (قاعدة محلية)\n'];
    const dump = async (title: string) => {
      out.push('\n## ' + title + '\n', '| القيد | المصدر | الحساب | مدين | دائن |', '|---|---|---|---:|---:|');
      for (const r of (await q("SELECT je.entry_no, je.source_type, ga.code, ga.name, jl.debit, jl.credit FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE je.company_id=$1 ORDER BY je.entry_no, jl.line_no", [co])).filter((r) => !seen.has(r.entry_no)))
        out.push('| ' + r.entry_no + ' | ' + r.source_type + ' | ' + r.code + ' ' + r.name + ' | ' + Number(r.debit) + ' | ' + Number(r.credit) + ' |');
      for (const r of await q('SELECT entry_no FROM journal_entries WHERE company_id=$1', [co])) seen.add(r.entry_no);
      const bs = (await q("SELECT ga.code, COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.code IN ('1104','1105','1120','2196') GROUP BY 1 ORDER BY 1", [co])).map((r) => r.code + '=' + Number(r.n)).join('  ');
      out.push('\nالأرصدة بعد الخطوة: ' + bs);
    };
    const recv = async (cu: string, no: string, amt: number) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cu, partyName: 'عميل', amount: amt, currencyCode: 'USD', paymentMethod: 'OTHER',
        lines: [{ paymentMethod: 'CHECK', amount: amt, checkDetails: { checkNo: no, bankName: 'بنك', dueDate: '2027-02-01' } }] });
      assert.equal(v.statusCode, 201, v.body);
      assert.equal((await call('PATCH', `/api/vouchers/${v.json().data.id}/confirm`, {})).statusCode, 200);
      return { chk: (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string, voucher: v.json().data.id as string };
    };
    const endorse = async (chk: string, su: string, amt: number) => {
      const box = (await q("SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS'", [co]))[0].id as string;
      const pv = await call('POST', '/api/vouchers', { voucherType: 'PAYMENT', partyType: 'SUPPLIER', partyId: su, partyName: 'مورد', amount: amt, currencyCode: 'USD', paymentMethod: 'OTHER', lines: [{ cashboxId: box, paymentMethod: 'CHECK', amount: amt, checkId: chk }] });
      assert.equal(pv.statusCode, 201, pv.body);
      assert.equal((await call('PATCH', `/api/vouchers/${pv.json().data.id}/confirm`, {})).statusCode, 200);
      return pv.json().data.id as string;
    };
    const st = async (id: string) => (await q('SELECT status FROM checks WHERE id=$1', [id]))[0].status as string;
    const mkC = async (code: string) => { const id = randomUUID(); await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,$3,$3)", [id, co, code]); return id; };
    const mkS = async (code: string) => { const id = randomUUID(); await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,$3,$3)", [id, co, code]); return id; };

    // 1) الإيداع في حساب بنكي فقط: الصندوق النقدي مرفوض والشيك يبقى كما هو، ثم إيداع بنكي وتأكيد
    const c1 = await mkC('XC1'); const r1 = await recv(c1, 'N1', 1000); await dump('استلام شيك 1000 (سند قبض)');
    const toCash = await call('POST', `/api/checks/${r1.chk}/deposit`, { bankCashboxId: cash });
    assert.equal(toCash.statusCode, 400, toCash.body); assert.match(toCash.body, /حساب بنكي فقط/);
    assert.equal(await st(r1.chk), 'RECEIVED', 'الرفض لا يغيّر حالة الشيك');
    assert.equal((await call('POST', `/api/checks/${r1.chk}/deposit`, { bankCashboxId: bank })).statusCode, 200);
    assert.equal(await boxBal(bank), 0, 'الإيداع وحده لا يحرّك الرصيد');
    assert.equal((await call('POST', `/api/checks/${r1.chk}/clear`, {})).statusCode, 200);
    assert.equal(await boxBal(bank), 1000, 'التحصيل دخل الحساب المودَع به'); assert.equal(await boxBal(cash), 0, 'الصندوق النقدي لم يتأثر');
    assert.equal(await sys('GL_CHECKS_RECEIVABLE'), 0); assert.equal(await cnet(c1), -1000, 'لا أثر على العميل عند التحصيل');
    await dump('تحصيل بنكي');

    // 2) إيداع بنكي لم يُحصَّل ثم ارتجاع: لا يخفض البنك بقيمة لم تدخله
    const c2 = await mkC('XC2'); const r2 = await recv(c2, 'N2', 700); await dump('استلام شيك 700');
    assert.equal((await call('POST', `/api/checks/${r2.chk}/deposit`, { bankCashboxId: bank })).statusCode, 200);
    const bankBefore = await boxBal(bank); const bankGlBefore = await sys('GL_CHECKS_RECEIVABLE');
    assert.equal((await call('POST', `/api/checks/${r2.chk}/return`, { note: 'ارتد قبل التحصيل' })).statusCode, 200);
    assert.equal(await boxBal(bank), bankBefore, 'رصيد البنك لم يتغير'); assert.equal(await cnet(c2), 0, 'عادت ذمة العميل');
    assert.equal(await sys('GL_CHECKS_RECEIVABLE'), bankGlBefore - 700, 'خرج الشيك من 1104 فقط');
    await dump('ارتجاع شيك مودَع لم يُحصَّل');

    // 3) تظهير ثم استرداد من المورد قبل التحصيل (إلغاء سند الدفع)
    const c3 = await mkC('XC3'); const s3 = await mkS('XS3'); const r3 = await recv(c3, 'N3', 500); await dump('استلام شيك 500');
    const pv3 = await endorse(r3.chk, s3, 500); await dump('تظهير شيك 500 للمورد');
    assert.equal(await st(r3.chk), 'PAID_OUT'); assert.equal(await sys('GL_CHECKS_ENDORSED'), -500); assert.equal(await snet(s3), 500);
    const cancelPv = await call('PATCH', `/api/vouchers/${pv3}/cancel`, { reason: 'سبب الإلغاء' }); assert.equal(cancelPv.statusCode, 200, cancelPv.body);
    assert.equal(await st(r3.chk), 'RECEIVED', 'استُرد الشيك من المورد'); assert.equal(await sys('GL_CHECKS_ENDORSED'), 0, '1105 صفر بعد الاسترداد'); assert.equal(await snet(s3), 0, 'ذمة المورد عادت');
    assert.equal(await cnet(c3), -500, 'العميل لم يتأثر بالاسترداد');
    await dump('استرداد الشيك من المورد قبل التحصيل (إلغاء سند الدفع)');

    // 4) تظهير ثم تحصيل لدى المورد
    const pv3b = await endorse(r3.chk, s3, 500); void pv3b;
    assert.equal((await call('POST', `/api/checks/${r3.chk}/clear`, { note: 'تحصيل لدى المورد' })).statusCode, 200);
    assert.equal(await sys('GL_CHECKS_ENDORSED'), 0); assert.equal(await sys('GL_CHECKS_RECEIVABLE'), 0 + 0, '1104 تصفّى بلا ازدواج بعد تحصيل المورد');
    assert.equal(await snet(s3), 500, 'ذمة المورد انخفضت مرة واحدة'); assert.equal(await cnet(c3), -500);
    await dump('تظهير ثم تحصيل لدى المورد');

    // 5) إلغاء سند القبض: الشيك «ملغى» والقيود تُعكس
    const c5 = await mkC('XC5'); const r5 = await recv(c5, 'N5', 300);
    assert.equal(await cnet(c5), -300);
    const cx = await call('PATCH', `/api/vouchers/${r5.voucher}/cancel`, { reason: 'سبب الإلغاء' }); assert.equal(cx.statusCode, 200, cx.body);
    assert.equal(await st(r5.chk), 'CANCELLED'); assert.equal(await cnet(c5), 0, 'عُكس خصم العميل');
    const sumC = (await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key IN ('GL_CHECKS_RECEIVABLE') AND jl.party_id IS NULL", [co]))[0].n;
    void sumC;
    await dump('إلغاء سند قبض بشيك');

    // 6) الصلاحيات الفعلية بحسابات محدودة
    const base = ['p:treasury.checks.view', 'p:treasury.cashboxes.view'];
    const mkUser = async (name: string, extra: string[]) => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','viewer',true)", [id, co, name]);
      await saveUserPermissions(fakeClient as never, { companyId: co, targetUserId: id, changedBy: user, mode: 'CUSTOM', codes: [...base, ...extra] });
      return signAuthToken({ sub: id, companyId: co, username: name, role: 'viewer', permissions: [], isPlatformAdmin: false });
    };
    const cp = await mkC('XCP'); const pA = await recv(cp, 'PA', 100), pB = await recv(cp, 'PB', 100), pC = await recv(cp, 'PC', 100), pD = await recv(cp, 'PD', 100);
    assert.equal((await call('POST', `/api/checks/${pC.chk}/deposit`, { bankCashboxId: bank })).statusCode, 200);
    assert.equal((await call('POST', `/api/checks/${pD.chk}/return`, {})).statusCode, 200);
    const users = {
      deposit: await mkUser('u_dep', ['p:treasury.checks.deposit']), collect: await mkUser('u_col', ['p:treasury.checks.collect']),
      ret: await mkUser('u_ret', ['p:treasury.checks.recordReturn']), replace: await mkUser('u_rep', ['p:treasury.checks.replace']),
      settings: await mkUser('u_set', ['p:treasury.checks.settings']), viewer: await mkUser('u_view', []),
    };
    const hit = async (tk: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => (await app.inject({ method, url, headers: { authorization: `Bearer ${tk}` }, payload: payload as never })).statusCode;
    const calls: Record<string, () => [string, 'POST' | 'PUT', string, unknown]> = {
      deposit: () => ['deposit', 'POST', `/api/checks/${pA.chk}/deposit`, { bankCashboxId: bank }],
      collect: () => ['collect', 'POST', `/api/checks/${pC.chk}/clear`, {}],
      ret: () => ['ret', 'POST', `/api/checks/${pB.chk}/return`, {}],
      replace: () => ['replace', 'POST', `/api/checks/${pD.chk}/replace`, { kind: 'LEFT_ON_CUSTOMER' }],
      settings: () => ['settings', 'PUT', '/api/checks/accounting-settings', { collectionFeeAccountId: null, returnFeeAccountId: null }],
    };
    const matrix: string[] = [];
    for (const [who, tk] of Object.entries(users)) for (const [act, mk] of Object.entries(calls)) {
      const [, m, u, p] = mk(); const code = await hit(tk, m, u, p);
      const allowed = who === act; matrix.push(who + ' → ' + act + ': ' + code);
      if (!allowed) assert.equal(code, 403, who + ' يجب أن يُرفض في ' + act + ' (' + code + ')'); else assert.equal(code, 200, who + ' يجب أن يُسمح له في ' + act + ' (' + code + ')');
    }
    assert.equal(await hit(users.viewer, 'GET', '/api/checks'), 200, 'مشاهد: عرض فقط');
    out.push('\n## مصفوفة الصلاحيات (حساب بصلاحية واحدة)\n', ...matrix.map((x) => '- ' + x));
    if (process.env.CHEQUE_ENTRIES_DUMP) await writeFile(process.env.CHEQUE_ENTRIES_DUMP, out.join('\n'), 'utf8');

    const tb = (await q('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines WHERE company_id=$1', [co]))[0];
    assert.equal(Number(tb.d), Number(tb.c));
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
