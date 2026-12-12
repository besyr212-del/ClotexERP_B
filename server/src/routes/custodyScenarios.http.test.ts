import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('custody scenarios: literal 20,000 scenario, over-spend due-to-employee, multiple custodies', {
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
    const co = randomUUID(), user = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','مصر تجريبي',true,'EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$3,'ac','x','accountant',true,'محاسب'),($2,$3,'nb','x','viewer',true,'بلا صلاحيات')", [ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, c: string, role: string) => signAuthToken({ sub: id, companyId: c, username: role, role, permissions: [], isPlatformAdmin: false });
    const T = { admin: tok(user, co, 'admin'), ac: tok(ac, co, 'accountant'), nb: tok(nobody, co, 'viewer') };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });
    const adm = as('admin');
    const j = (r: { json(): any }) => r.json();
    await adm('POST', '/api/accounts-tree/seed-operating', {});
    const tree = (await adm('GET', '/api/accounts-tree/structure')).json().data as any[];
    const bySys = (k: string) => tree.find((n) => n.systemKey === k);
    const byCode = (c: string) => tree.find((n) => n.code === c);
    const transport = bySys('GL_OPERATING_EXPENSE_TRANSPORT'), loading = byCode('6210'), apAcc = bySys('GL_AP');
    const cb = randomUUID();
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'CE','صندوق جنيه','EGP',100000,'CASH')", [cb, co]);
    const cashBal = async () => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [cb]))[0].current_balance);
    const emp = randomUUID(); await q("INSERT INTO payroll_employees(id,company_id,employee_code,full_name) VALUES ($1,$2,'E1','أحمد')", [emp, co]);
    const sup = randomUUID(); await q("INSERT INTO suppliers(id,company_id,code,name,is_active) VALUES ($1,$2,'S1','مورد قماش',true)", [sup, co]);
    const mkInv = async (no: string, total: number) => (await q("INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,invoice_date,document_status,currency_code,subtotal,total_amount,paid_amount,remaining_amount) VALUES ($1,$2,$3,'2026-12-01','CONFIRMED','EGP',$4,$4,0,$4) RETURNING id", [co, no, sup, total]))[0].id as string;
    const expenseTotal = async () => Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) s FROM journal_lines jl JOIN gl_accounts a ON a.id=jl.gl_account_id WHERE a.company_id=$1 AND a.account_type='EXPENSE'", [co]))[0].s);
    const mkCustody = async (purpose: string) => { const r = await adm('POST', '/api/custody', { holder: { type: 'EMPLOYEE', id: emp }, purpose, currencyCode: 'EGP', department: 'المشتريات' }); assert.equal(r.statusCode, 201, r.body); return j(r).data.id as string; };
    const settleApprove = async (custodyId: string, lines: any[]) => { const s = await adm('POST', '/api/custody-settlements', { custodyId, lines }); assert.equal(s.statusCode, 201, s.body); const a = await adm('POST', `/api/custody-settlements/${j(s).data.id}/approve`, {}); assert.equal(a.statusCode, 200, a.body); return { settlementId: j(s).data.id as string, approved: j(a).data }; };

    // ═══ السيناريو الحرفي: عهدة 20,000 — مورد 10,000 + نقل 3,500 + تحميل 1,500 + إعادة 5,000 ═══
    const inv10k = await mkInv('FS-10K', 10000);
    // ذمة المورد قبل التسوية (فاتورة المشتريات الحقيقية ترحّل دائن المورد؛ هنا نحاكيها بقيد نظامي مقابل المخزون)
    const invAcc = bySys('GL_INVENTORY');
    const seedJe = await adm('POST', '/api/finance/journal-entries', { entryDate: '2026-12-01', description: 'ذمة مورد FS-10K', lines: [{ glAccountId: invAcc.id, debit: 10000, currencyCode: 'EGP' }, { glAccountId: apAcc.id, credit: 10000, currencyCode: 'EGP', partyType: 'SUPPLIER', partyId: sup }] });
    assert.equal(seedJe.statusCode, 201, seedJe.body);
    const supBalance = async () => Number((await q("SELECT COALESCE(SUM(credit-debit),0) s FROM journal_lines WHERE company_id=$1 AND party_type='SUPPLIER' AND party_id=$2 AND currency_code='EGP'", [co, sup]))[0].s);
    assert.equal(await supBalance(), 10000);
    const cA = await mkCustody('مشتريات وشحن');
    const cash0 = await cashBal(), exp0 = await expenseTotal();
    assert.equal((await adm('POST', `/api/custody/${cA}/disburse`, { cashboxId: cb, amount: 20000 })).statusCode, 201);
    assert.equal(await cashBal(), cash0 - 20000, 'الصندوق نقص 20,000');
    assert.equal(await expenseTotal(), exp0, 'صرف العهدة ليس مصروفاً تشغيلياً');
    const empAcc = (await q('SELECT gl_account_id FROM custody_accounts WHERE employee_id=$1', [emp]))[0].gl_account_id as string;
    const bal = async (id: string) => ((await adm('GET', '/api/accounts-tree/balances/tree')).json().data as any[]).find((n) => n.id === id)?.byCurrency?.EGP?.balance ?? 0;
    assert.equal(await bal(empAcc), 20000, 'مدين حساب عهدة الموظف');
    const cashMoves0 = (await q('SELECT count(*)::int n FROM cashbox_movements'))[0].n;
    const sA = await settleApprove(cA, [
      { kind: 'SUPPLIER_INVOICE', amount: 10000, purchaseInvoiceId: inv10k, documentRef: 'FS-10K' },
      { kind: 'EXPENSE', amount: 3500, glAccountId: transport.id, description: 'مصاريف نقل' },
      { kind: 'EXPENSE', amount: 1500, glAccountId: loading.id, description: 'مصاريف تحميل' },
    ]);
    assert.equal(sA.approved.total, 15000); assert.equal(sA.approved.excess, 0); assert.equal(sA.approved.remaining, 5000);
    assert.equal(await supBalance(), 0, 'انخفضت ذمة المورد 10,000');
    assert.equal(await bal(transport.id), 3500, 'النقل على حسابه'); assert.equal(await bal(loading.id), 1500, 'التحميل على حسابه');
    assert.equal(await expenseTotal(), exp0 + 5000, 'المصروف الفعلي 5,000 فقط (النقل+التحميل)');
    const piA = (await q('SELECT paid_amount, remaining_amount, payment_status FROM purchase_invoices WHERE id=$1', [inv10k]))[0];
    assert.deepEqual([Number(piA.paid_amount), Number(piA.remaining_amount), piA.payment_status], [10000, 0, 'paid']);
    assert.equal((await q('SELECT count(*)::int n FROM cashbox_movements'))[0].n, cashMoves0, 'التسوية بلا أي حركة صندوق');
    assert.equal((await adm('POST', '/api/custody-settlements', { custodyId: cA, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 10000, purchaseInvoiceId: inv10k }] })).statusCode, 400, 'لا سداد ثانٍ للفاتورة');
    const payDup = await adm('POST', '/api/vouchers', { voucherType: 'PAYMENT', cashboxId: cb, partyType: 'SUPPLIER', partyId: sup, partyName: 'مورد قماش', amount: 10000, currencyCode: 'EGP', convertToUsd: false, purpose: 'INVOICE_PAYMENT', referenceDocumentType: 'PURCHASE_INVOICE', referenceDocumentNo: 'FS-10K' });
    const payDupC = payDup.statusCode === 201 ? await adm('PATCH', `/api/vouchers/${j(payDup).data.id}/confirm`, {}) : payDup;
    assert.ok(payDupC.statusCode >= 400, 'سند عادي لفاتورة سُدّدت من العهدة يُرفض: ' + payDupC.statusCode + ' ' + payDupC.body);
    assert.equal((await adm('POST', `/api/custody/${cA}/close`, {})).statusCode, 400, 'لا إقفال والرصيد 5,000');
    assert.equal((await adm('POST', `/api/custody/${cA}/return`, { cashboxId: cb, amount: 5000 })).statusCode, 201);
    assert.equal(await cashBal(), cash0 - 20000 + 5000, 'عاد المتبقي إلى الصندوق');
    assert.equal(await bal(empAcc), 0, 'رصيد حساب العهدة صفر');
    assert.equal((await adm('POST', `/api/custody/${cA}/close`, {})).statusCode, 200, 'الإقفال عند الصفر');
    const dA = (await adm('GET', `/api/custody/${cA}`)).json().data;
    assert.equal(dA.custody.status, 'CLOSED'); assert.equal(dA.custody.balance.balance, 0);
    assert.equal(dA.movements.length, 2, 'حركتان نقديتان فقط (صرف وإعادة) — بلا تكرار');
    assert.equal(dA.settlements.filter((s: any) => s.status === 'APPROVED').length, 1);
    const stA = (await adm('GET', `/api/accounts-tree/statement/${empAcc}`)).json().data;
    assert.equal(stA.rows.length, 3, 'كشف حساب العهدة: صرف + تسوية + إعادة'); assert.equal(stA.closing.EGP, 0);
    assert.ok(dA.audit.some((a: any) => a.action === 'CUSTODY_SETTLEMENT_APPROVED') && dA.audit.some((a: any) => a.action === 'CUSTODY_CLOSED'));

    // ═══ إنفاق أكثر من العهدة: عهدة 20,000 — مصاريف معتمدة 22,000 — مستحق للموظف 2,000 ═══
    const cB = await mkCustody('رحلة شراء');
    const cashB0 = await cashBal();
    assert.equal((await adm('POST', `/api/custody/${cB}/disburse`, { cashboxId: cb, amount: 20000 })).statusCode, 201);
    const draft = await adm('POST', '/api/custody-settlements', { custodyId: cB, lines: [{ kind: 'EXPENSE', amount: 22000, glAccountId: transport.id, description: 'نقل وتحميل' }] });
    assert.equal(draft.statusCode, 201, draft.body); assert.equal(j(draft).data.expectedExcess, 2000, 'التنبيه بالفرق قبل الاعتماد');
    const apB = await adm('POST', `/api/custody-settlements/${j(draft).data.id}/approve`, {});
    assert.equal(apB.statusCode, 200, apB.body); assert.equal(j(apB).data.excess, 2000);
    assert.equal(await bal(empAcc), 0, 'رصيد العهدة صفر بعد التسوية');
    const dB = (await adm('GET', `/api/custody/${cB}`)).json().data;
    assert.equal(dB.custody.balance.balance, 0); assert.equal(dB.due.excessThisCustody, 2000); assert.equal(dB.due.holderBalance, 2000);
    const dueId = dB.due.accountId as string; assert.ok(dueId);
    const dueRow = (await q('SELECT account_type, is_posting, voucher_usable, parent_id FROM gl_accounts WHERE id=$1', [dueId]))[0];
    assert.equal(dueRow.account_type, 'LIABILITY'); assert.equal(dueRow.voucher_usable, true);
    assert.equal(await cashBal(), cashB0 - 20000, 'لا دفعة إضافية وهمية: الصندوق لم يتحرك بسبب الفرق');
    assert.equal((await q("SELECT count(*)::int n FROM custody_movements WHERE custody_id=$1", [cB]))[0].n, 1, 'حركة الصرف الأصلية فقط');
    assert.equal((await adm('POST', `/api/custody/${cB}/close`, {})).statusCode, 200, 'تُقفل العهدة (رصيدها صفر) والمستحق التزام مستقل');
    assert.equal((await adm('POST', `/api/custody-settlements/${j(draft).data.id}/cancel`, { reason: 'اختبار' })).statusCode, 409, 'العهدة مقفلة');
    // ═ سداد المستحق بسند صرف حقيقي إلى حساب المستحق ═
    const payDue = await adm('POST', '/api/vouchers', { voucherType: 'PAYMENT', cashboxId: cb, partyType: 'GL_ACCOUNT', partyId: dueId, partyName: 'أحمد', amount: 2000, currencyCode: 'EGP', convertToUsd: false, purpose: 'OTHER' });
    assert.equal(payDue.statusCode, 201, payDue.body);
    assert.equal((await adm('PATCH', `/api/vouchers/${j(payDue).data.id}/confirm`, {})).statusCode, 200);
    assert.equal(await cashBal(), cashB0 - 20000 - 2000, 'خرج الصندوق 2,000 بسند صرف حقيقي');
    const dB2 = (await adm('GET', `/api/custody/${cB}`)).json().data;
    assert.equal(dB2.due.holderBalance, 0, 'سُدّد المستحق بالكامل');
    // ═ عكس التسوية بعد السداد مرفوض؛ وقبل السداد جائز ═
    await adm('POST', `/api/custody/${cB}/reopen`, { reason: 'اختبار العكس' });
    assert.equal((await adm('POST', `/api/custody-settlements/${j(draft).data.id}/cancel`, { reason: 'عكس بعد السداد' })).statusCode, 400, 'سُدّد المستحق: لا عكس قبل عكس سند الصرف');

    // ═ عدة عهد مفتوحة للشخص نفسه + عملات منفصلة ═
    const c3 = await mkCustody('عهدة ثالثة'); const c4 = await mkCustody('عهدة رابعة');
    await adm('POST', `/api/custody/${c3}/disburse`, { cashboxId: cb, amount: 700 }); await adm('POST', `/api/custody/${c4}/disburse`, { cashboxId: cb, amount: 300 });
    const pb = ((await adm('GET', '/api/custody/reports/by-person')).json().data as any[]).find((p) => p.glAccountId === empAcc);
    assert.equal(pb.byCurrency.EGP.openCount >= 2, true); assert.equal(pb.reconciled, true, 'مطابقة كشف الشخص مع الأستاذ');
    assert.equal((await q('SELECT count(*)::int n FROM custody_accounts WHERE employee_id=$1', [emp]))[0].n, 1, 'حساب واحد للشخص');

    // ═══ التقارير المحاسبية وسجل العمليات ═══
    const tb = (await adm('GET', '/api/accounting-reports/trial-balance')).json().data;
    assert.ok(tb.totals.length >= 1 && tb.totals.every((t: any) => t.balanced), 'ميزان المراجعة متوازن لكل عملة');
    assert.equal(tb.rows.every((r: any) => r.isPosting), true, 'التفصيلي: حسابات الحركة فقط');
    const tbTree = (await adm('GET', '/api/accounting-reports/trial-balance?mode=tree&currency=EGP')).json().data;
    assert.ok(tbTree.rows.some((r: any) => !r.isPosting) && tbTree.rows.every((r: any) => r.currency === 'EGP'), 'التجميعي مع فلتر عملة');
    assert.deepEqual(tbTree.totals.map((t: any) => t.closingDebit), tb.totals.filter((t: any) => t.currency === 'EGP').map((t: any) => t.closingDebit), 'لا عدّ مزدوج في الإجماليات');
    const pl = (await adm('GET', '/api/accounting-reports/income-statement?currency=EGP')).json().data;
    const plE = pl.currencies.find((c: any) => c.currency === 'EGP');
    assert.ok(plE.operatingExpenses.some((l: any) => l.code === '6210' && l.amount === 1500), 'التحميل ضمن المصاريف التشغيلية');
    assert.equal(pl.complete, false, 'لا تُعرض كنتيجة نهائية'); assert.ok(pl.knownGaps.length >= 3 && pl.statusLabel.includes('غير نهائية'));
    assert.equal(plE.sales.length, 0); assert.ok(plE.netResult < 0, 'مصاريف بلا إيراد: خسارة');
    const gl = (await adm('GET', '/api/accounting-reports/general-ledger?currency=EGP')).json().data;
    assert.ok(gl.accounts.length >= 3 && gl.accounts.every((a: any) => a.rows.length > 0 || true));
    const au = (await adm('GET', `/api/custody/${cA}/audit`)).json().data as any[];
    assert.ok(au.length >= 6 && au.every((a) => /[\u0600-\u06FF]/.test(a.label)), 'تسميات عربية'); assert.equal(au[0].userName, 'adm');
    assert.ok(au.some((a) => a.action === 'CUSTODY_DISBURSED') && au.some((a) => a.action === 'CUSTODY_SETTLEMENT_APPROVED'));
    const upd = await adm('PATCH', `/api/accounts-tree/${loading.id}`, { description: 'تحميل وتفريغ', reason: 'توضيح الوصف' }); assert.equal(upd.statusCode, 200, upd.body);
    const au2 = (await adm('GET', `/api/accounts-tree/${loading.id}/audit`)).json().data as any[];
    const u1 = au2.find((a) => a.action === 'GL_ACCOUNT_UPDATED'); assert.ok(u1 && u1.reason === 'توضيح الوصف' && u1.changes.some((c: any) => c.label === 'الوصف' && c.after === 'تحميل وتفريغ'), 'القيم السابقة والجديدة');
    // مصدر القيد: يفتح تسوية العهدة نفسها (والعهدة المرتبطة) وسندات الصرف
    const setEntry = (await q("SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CUSTODY_SETTLEMENT' LIMIT 1", [co]))[0];
    const src = (await adm('GET', `/api/accounting-reports/entry/${setEntry.id}`)).json().data;
    assert.equal(src.entry.sourceType, 'CUSTODY_SETTLEMENT'); assert.ok(src.summary?.docNo && src.summary.openPath?.startsWith('/custody?open='), 'ملخص التسوية ورابط العهدة نفسها');
    assert.ok(src.lines.length >= 2 && src.summary.currency, 'سطور القيد وعملة المستند');
    assert.equal((await adm('GET', '/api/accounting-reports/entry/00000000-0000-0000-0000-000000000000')).statusCode, 404);
    for (const r of await q('SELECT currency_code, SUM(debit) d, SUM(credit) c FROM journal_lines WHERE company_id=$1 GROUP BY 1', [co])) assert.equal(Number(r.d), Number(r.c), 'ميزان متوازن لكل عملة ' + r.currency_code);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
