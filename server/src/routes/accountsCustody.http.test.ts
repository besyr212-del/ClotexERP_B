import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('accounts tree management + direct-account vouchers + custody lifecycle (settlements, supplier invoice, multi-currency, isolation, permissions)', {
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
    const bal = async (accId: string, ccy: string) => {
      const tree = (await adm('GET', '/api/accounts-tree/balances/tree')).json().data as any[];
      return tree.find((n) => n.id === accId)?.byCurrency?.[ccy]?.balance ?? 0;
    };

    // ───── 1) شجرة الحسابات ─────
    const seed = await adm('POST', '/api/accounts-tree/seed-operating', {}); assert.equal(seed.statusCode, 200, seed.body);
    assert.deepEqual(j(await adm('POST', '/api/accounts-tree/seed-operating', {})).data.created, [], 'البذر idempotent');
    const struct = async () => (await adm('GET', '/api/accounts-tree/structure')).json().data as any[];
    const tree = await struct();
    const byCode = (c: string) => tree.find((n) => n.code === c);
    const g1160 = byCode('1160'), c1161 = byCode('1161'), c2311 = byCode('2311'), grp1150 = byCode('1150');
    assert.ok(g1160 && !g1160.isPosting && c1161.isPosting && c1161.voucherUsable && c2311 && grp1150);
    const maint = tree.find((n) => n.systemKey === 'GL_OPERATING_EXPENSE_MAINTENANCE'); assert.ok(maint?.voucherUsable, 'مصروف الصيانة مفعَّل للسندات');
    const mk = await adm('POST', '/api/accounts-tree', { parentId: g1160.id, name: 'تأمينات مستردة', isPosting: true }); assert.equal(mk.statusCode, 201, mk.body);
    const newAcc = j(mk).data.id as string;
    assert.equal((await adm('POST', '/api/accounts-tree', { parentId: g1160.id, name: 'تأمينات مستردة', isPosting: true })).statusCode, 409, 'منع تكرار الاسم');
    assert.equal((await adm('POST', '/api/accounts-tree', { parentId: newAcc, name: 'تحت قابل للترحيل', isPosting: true })).statusCode, 400);
    assert.equal((await adm('POST', '/api/accounts-tree', { parentId: g1160.id, name: 'كود مكرر', code: '1161', isPosting: true })).statusCode, 409);
    assert.equal((await adm('PATCH', `/api/accounts-tree/${maint.id}`, { name: 'x', reason: 'اختبار' })).statusCode, 400, 'حساب نظام محمي');
    assert.equal((await adm('PATCH', `/api/accounts-tree/${newAcc}`, { name: 'اسم جديد' })).statusCode, 400, 'سبب التعديل مطلوب');
    assert.equal((await adm('PATCH', `/api/accounts-tree/${newAcc}`, { name: 'تأمينات لدى الغير - مستردة', reason: 'توضيح الاسم' })).statusCode, 200);
    assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE action='GL_ACCOUNT_UPDATED' AND details->>'reason'='توضيح الاسم'"))[0].n, 1);

    const cashAcc = tree.find((n) => n.systemKey === 'GL_CASH');
    const manual = await adm('POST', '/api/finance/journal-entries', { entryDate: '2026-12-01', description: 't', lines: [{ glAccountId: g1160.id, debit: 10, currencyCode: 'USD' }, { glAccountId: cashAcc.id, credit: 10, currencyCode: 'USD' }] });
    assert.equal(manual.statusCode, 400, manual.body);
    await q('SAVEPOINT guard');
    await assert.rejects(async () => {
      const e = (await q("INSERT INTO journal_entries(company_id,entry_no,source_type) VALUES ($1,'X1','MANUAL') RETURNING id", [co]))[0].id;
      await q('INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,debit) VALUES ($1,$2,1,$3,5)', [co, e, g1160.id]);
    }, /تجميعي/, 'حارس القاعدة يمنع الترحيل للتجميعي');
    await q('ROLLBACK TO SAVEPOINT guard');

    // ───── 2) سندات القبض والصرف إلى حساب مباشر ─────
    const cbUsd = randomUUID(), cbEgp = randomUUID();
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$3,'CU','صندوق دولار','USD',100000,'CASH'),($2,$3,'CE','صندوق جنيه','EGP',500000,'CASH')", [cbUsd, cbEgp, co]);
    const payVoucher = (partyId: string, amount: number, type = 'PAYMENT', who: keyof typeof T = 'admin') =>
      as(who)('POST', '/api/vouchers', { voucherType: type, cashboxId: cbEgp, partyType: 'GL_ACCOUNT', partyId, partyName: 'x', amount, currencyCode: 'EGP', convertToUsd: false, purpose: 'OTHER' });
    const confirm = (r: { json(): any }) => adm('PATCH', `/api/vouchers/${j(r).data.id}/confirm`, {});
    const v1 = await payVoucher(maint.id, 5000); assert.equal(v1.statusCode, 201, v1.body);
    assert.equal((await confirm(v1)).statusCode, 200);
    assert.equal(await bal(maint.id, 'EGP'), 5000, 'مدين مصروف الصيانة');
    assert.equal(await bal(cashAcc.id, 'EGP'), -5000, 'دائن الصندوق');
    assert.equal((await payVoucher(g1160.id, 10)).statusCode, 400, 'لا سند إلى تجميعي');
    assert.equal((await payVoucher(cashAcc.id, 10)).statusCode, 400, 'لا سند إلى حساب رقابي');
    assert.equal((await payVoucher(tree.find((n) => n.systemKey === 'GL_AR').id, 10)).statusCode, 400, 'لا سند لذمم العملاء');
    const v2 = await payVoucher(newAcc, 10000); assert.equal(v2.statusCode, 201, v2.body); await confirm(v2);
    assert.equal(await bal(newAcc, 'EGP'), 10000, 'تأمين مسترد: مدين تأمينات');
    const v3 = await payVoucher(c2311.id, 700, 'RECEIPT'); await confirm(v3);
    assert.equal(await bal(c2311.id, 'EGP'), 700, 'قبض: دائن دائنون متنوعون');
    assert.equal(await bal(g1160.id, 'EGP'), 10000, 'المجموعة تجمع تابعيها بلا تكرار');
    await adm('PATCH', `/api/accounts-tree/${newAcc}`, { voucherUsable: false, reason: 'إيقاف الاستخدام المباشر' });
    assert.equal((await payVoucher(newAcc, 10)).statusCode, 400, 'غير مفعَّل للسندات');
    await adm('PATCH', `/api/accounts-tree/${newAcc}`, { voucherUsable: true, reason: 'تفعيل' });
    assert.equal((await as('nb')('GET', '/api/accounts-tree/structure')).statusCode, 403, 'دور غير مالي');
    assert.equal((await payVoucher(maint.id, 1, 'PAYMENT', 'nb')).statusCode >= 400, true);
    assert.equal((await adm('PATCH', `/api/accounts-tree/${newAcc}/status`, { active: false, reason: 'اختبار' })).statusCode, 400, 'رصيد غير صفري');
    assert.equal((await adm('DELETE', `/api/accounts-tree/${newAcc}`, { reason: 'اختبار' })).statusCode, 400, 'عليه حركات');
    const unused = j(await adm('POST', '/api/accounts-tree', { parentId: g1160.id, name: 'غير مستعمل', isPosting: true })).data.id;
    assert.equal((await adm('PATCH', `/api/accounts-tree/${unused}/status`, { active: false, reason: 'اختبار' })).statusCode, 200);
    assert.equal((await payVoucher(unused, 1)).statusCode, 400, 'موقوف');
    assert.equal((await adm('DELETE', `/api/accounts-tree/${unused}`, { reason: 'تنظيف حساب غير مستعمل' })).statusCode, 200);

    // ───── 3) كشف الحساب = دفتر الأستاذ ─────
    const st = (await adm('GET', `/api/accounts-tree/statement/${maint.id}`)).json().data;
    assert.equal(st.rows.length, 1); assert.equal(st.rows[0].debit, 5000); assert.equal(st.rows[0].balance, 5000); assert.equal(st.rows[0].typeLabel, 'سند'); assert.ok(st.rows[0].voucherId);
    const stg = (await adm('GET', `/api/accounts-tree/statement/${g1160.id}`)).json().data;
    assert.equal(stg.closing.EGP, 10000); assert.ok(stg.note);
    const stDate = (await adm('GET', `/api/accounts-tree/statement/${maint.id}?dateFrom=2999-01-01`)).json().data;
    assert.equal(stDate.rows.length, 0); assert.equal(stDate.opening.EGP, 5000);

    // ───── 4) العهد ─────
    const emp = randomUUID();
    await q("INSERT INTO payroll_employees(id,company_id,employee_code,full_name) VALUES ($1,$2,'E1','أحمد')", [emp, co]);
    const advBefore = (await q('SELECT count(*)::int n FROM payroll_employee_advances'))[0].n;
    const person = await adm('POST', '/api/custody/persons', { name: 'محمد الخارجي', phone: '0100', relationType: 'سائق' }); assert.equal(person.statusCode, 201, person.body);
    assert.equal((await adm('POST', '/api/custody/persons', { name: 'محمد الخارجي', phone: '0100' })).statusCode, 409, 'منع تكرار الشخص');
    const personId = j(person).data.id as string;
    const mkCustody = (holder: any, purpose = 'مشتريات مكتبية', ccy = 'EGP') => adm('POST', '/api/custody', { holder, purpose, currencyCode: ccy, department: 'المشتريات', expectedSettlementDate: '2026-01-01' });
    const c1 = await mkCustody({ type: 'EMPLOYEE', id: emp }); assert.equal(c1.statusCode, 201, c1.body);
    const c2 = await mkCustody({ type: 'EMPLOYEE', id: emp }, 'عهدة ثانية');
    const c3 = await mkCustody({ type: 'EXTERNAL', id: personId }, 'نقل');
    const [id1, id2, id3] = [j(c1).data.id, j(c2).data.id, j(c3).data.id];
    assert.equal((await q('SELECT count(*)::int n FROM custody_accounts WHERE employee_id=$1', [emp]))[0].n, 1, 'حساب تحليلي واحد للموظف');
    assert.equal((await q("SELECT count(*)::int n FROM gl_accounts WHERE account_role='CUSTODY_PERSON'"))[0].n, 2);
    const empAcc = (await q('SELECT gl_account_id FROM custody_accounts WHERE employee_id=$1', [emp]))[0].gl_account_id as string;
    assert.equal((await q('SELECT parent_id FROM gl_accounts WHERE id=$1', [empAcc]))[0].parent_id, grp1150.id);
    assert.equal((await payVoucher(empAcc, 5)).statusCode, 400, 'حساب العهدة لا يُستعمل بسند مباشر');
    assert.equal((await adm('POST', `/api/custody/${id1}/disburse`, { cashboxId: cbUsd, amount: 100 })).statusCode, 400, 'عملة الصندوق مختلفة');
    const d1 = await adm('POST', `/api/custody/${id1}/disburse`, { cashboxId: cbEgp, amount: 20000 }); assert.equal(d1.statusCode, 201, d1.body);
    assert.equal(await bal(empAcc, 'EGP'), 20000, 'مدين حساب عهدة الشخص وليس مصروفاً');
    assert.equal(await bal(maint.id, 'EGP'), 5000, 'لا أثر على المصروفات عند التسليم');
    assert.equal((await adm('POST', `/api/custody/${id1}/disburse`, { cashboxId: cbEgp, amount: 1000 })).statusCode, 201, 'دفعة إضافية');
    await adm('POST', `/api/custody/${id2}/disburse`, { cashboxId: cbEgp, amount: 3000 });
    await adm('POST', `/api/custody/${id3}/disburse`, { cashboxId: cbEgp, amount: 2500 });
    const pb = (await adm('GET', '/api/custody/reports/by-person')).json().data as any[];
    const pe = pb.find((p) => p.glAccountId === empAcc);
    assert.equal(pe.byCurrency.EGP.balance, 24000); assert.equal(pe.ledger.EGP, 24000); assert.equal(pe.reconciled, true, 'مطابقة العهد مع الأستاذ');

    const transport = tree.find((n) => n.systemKey === 'GL_OPERATING_EXPENSE_TRANSPORT'), general = tree.find((n) => n.systemKey === 'GL_OPERATING_EXPENSE_GENERAL'), other = byCode('6290');
    const s1 = await adm('POST', '/api/custody-settlements', { custodyId: id1, date: '2026-12-02', lines: [{ kind: 'EXPENSE', amount: 8000, glAccountId: general.id, description: 'شراء مستلزمات' }] });
    assert.equal(s1.statusCode, 201, s1.body);
    assert.equal(await bal(empAcc, 'EGP'), 24000, 'التسجيل لا يرحّل قبل الاعتماد');
    const ap1 = await adm('POST', `/api/custody-settlements/${j(s1).data.id}/approve`, {}); assert.equal(ap1.statusCode, 200, ap1.body);
    assert.equal(j(ap1).data.remaining, 13000);
    const s2 = await adm('POST', '/api/custody-settlements', { custodyId: id1, lines: [{ kind: 'EXPENSE', amount: 3000, glAccountId: transport.id }, { kind: 'EXPENSE', amount: 5000, glAccountId: other.id }] });
    await adm('POST', `/api/custody-settlements/${j(s2).data.id}/approve`, {});
    assert.equal(await bal(empAcc, 'EGP'), 8000);
    const over = await adm('POST', '/api/custody-settlements', { custodyId: id1, lines: [{ kind: 'EXPENSE', amount: 5000.01, glAccountId: general.id }] });
    assert.equal(over.statusCode, 201, over.body); assert.equal(j(over).data.expectedExcess, 0.01, 'التجاوز يظهر كمستحق للموظف لا كرفض');
    assert.equal((await adm('POST', `/api/custody-settlements/${j(over).data.id}/cancel`, { reason: 'اختبار التجاوز' })).statusCode, 200);
    assert.equal((await adm('POST', '/api/custody-settlements', { custodyId: id1, lines: [{ kind: 'EXPENSE', amount: 10, glAccountId: g1160.id }] })).statusCode, 400, 'تجميعي مرفوض');
    assert.equal((await adm('POST', `/api/custody-settlements/${j(s2).data.id}/cancel`, { reason: 'خطأ بالتصنيف' })).statusCode, 200);
    assert.equal(await bal(empAcc, 'EGP'), 16000); assert.equal(await bal(transport.id, 'EGP'), 0, 'عُكس مصروف النقل');
    const s2b = await adm('POST', '/api/custody-settlements', { custodyId: id1, lines: [{ kind: 'EXPENSE', amount: 3000, glAccountId: transport.id }, { kind: 'EXPENSE', amount: 5000, glAccountId: other.id }] });
    await adm('POST', `/api/custody-settlements/${j(s2b).data.id}/approve`, {});
    assert.equal((await adm('POST', `/api/custody/${id1}/close`, {})).statusCode, 400, 'لا إقفال قبل الصفر');
    assert.equal((await adm('POST', `/api/custody/${id1}/return`, { cashboxId: cbEgp, amount: 5000.01 })).statusCode, 400, 'لا إعادة أكثر من المتبقي');
    assert.equal((await adm('POST', `/api/custody/${id1}/return`, { cashboxId: cbEgp, amount: 5000 })).statusCode, 201);
    assert.equal((await adm('POST', `/api/custody/${id1}/close`, {})).statusCode, 200);
    const detail = (await adm('GET', `/api/custody/${id1}`)).json().data;
    assert.equal(detail.custody.balance.balance, 0); assert.equal(detail.custody.status, 'CLOSED'); assert.ok(detail.audit.length >= 6);
    assert.equal((await q('SELECT status FROM custodies WHERE id=$1', [id2]))[0].status, 'OPEN', 'عهدة مقفلة وأخرى مفتوحة للشخص نفسه');
    const dv = (await q('SELECT voucher_id FROM custody_movements WHERE custody_id=$1 LIMIT 1', [id2]))[0].voucher_id;
    assert.equal((await adm('PATCH', `/api/vouchers/${dv}/cancel`, { reason: 'سبب الإلغاء' })).statusCode, 409, 'سند العهدة لا يُلغى من السندات');
    const sum = (await adm('GET', '/api/custody/summary')).json().data;
    assert.equal(sum.byCurrency.EGP.overdueCount, 2); assert.equal(sum.byCurrency.EGP.openBalance, 5500);
    const mvId = (await q("SELECT id FROM custody_movements WHERE custody_id=$1 AND kind='DISBURSEMENT' ORDER BY created_at LIMIT 1", [id1]))[0].id;
    assert.equal((await adm('POST', `/api/custody/${id1}/movements/${mvId}/cancel`, { reason: 'اختبار' })).statusCode, 409, 'مقفلة');
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [cbEgp]))[0].current_balance), 500000 - 5000 - 10000 + 700 - 20000 - 1000 - 3000 - 2500 + 5000);

    // ───── 5) فاتورة مورد مسجلة سابقاً ─────
    const sup = randomUUID(); await q("INSERT INTO suppliers(id,company_id,code,name,is_active) VALUES ($1,$2,'S1','مورد قماش',true)", [sup, co]);
    const inv = async (no: string, total: number, ccy = 'EGP') => (await q("INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,invoice_date,document_status,currency_code,subtotal,total_amount,paid_amount,remaining_amount) VALUES ($1,$2,$3,'2026-12-01','CONFIRMED',$4,$5,$5,0,$5) RETURNING id", [co, no, sup, ccy, total]))[0].id as string;
    const invA = await inv('FS-A', 1000), invB = await inv('FS-B', 800), invUsd = await inv('FS-U', 50, 'USD');
    const pv = await adm('POST', '/api/vouchers', { voucherType: 'PAYMENT', cashboxId: cbEgp, partyType: 'SUPPLIER', partyId: sup, partyName: 'مورد قماش', amount: 800, currencyCode: 'EGP', convertToUsd: false, purpose: 'INVOICE_PAYMENT', referenceDocumentType: 'PURCHASE_INVOICE', referenceDocumentNo: 'FS-B' });
    assert.equal(pv.statusCode, 201, pv.body); assert.equal((await confirm(pv)).statusCode, 200);
    assert.equal(Number((await q('SELECT remaining_amount FROM purchase_invoices WHERE id=$1', [invB]))[0].remaining_amount), 0);
    await adm('POST', `/api/custody/${id2}/disburse`, { cashboxId: cbEgp, amount: 1000 });
    const sB = await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 800, purchaseInvoiceId: invB }] });
    assert.equal(sB.statusCode, 400, sB.body); assert.match(sB.body, /مدفوعة فعلياً من الصندوق/, 'الحالة الرابعة');
    assert.equal((await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 10, purchaseInvoiceId: invUsd }] })).statusCode, 400, 'عملة مختلفة');
    const sA1 = await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 400, purchaseInvoiceId: invA, documentRef: 'FS-A' }] }); assert.equal(sA1.statusCode, 201, sA1.body);
    assert.equal((await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 700, purchaseInvoiceId: invA }] })).statusCode, 400, 'يتجاوز المستحق مع المسودة');
    const cashMoves = (await q('SELECT count(*)::int n FROM cashbox_movements'))[0].n;
    assert.equal((await adm('POST', `/api/custody-settlements/${j(sA1).data.id}/approve`, {})).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int n FROM cashbox_movements'))[0].n, cashMoves, 'بلا حركة صندوق');
    const piOf = async (id: string) => { const r = (await q('SELECT paid_amount, remaining_amount, payment_status FROM purchase_invoices WHERE id=$1', [id]))[0]; return [Number(r.paid_amount), Number(r.remaining_amount), r.payment_status]; };
    assert.deepEqual(await piOf(invA), [400, 600, 'partial']);
    const jeBefore = (await q('SELECT count(*)::int n FROM journal_entries'))[0].n;
    const link = await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'LINK_ONLY', amount: 400, purchaseInvoiceId: invA }] }); assert.equal(link.statusCode, 201, link.body);
    assert.equal((await adm('POST', `/api/custody-settlements/${j(link).data.id}/approve`, {})).statusCode, 200);
    assert.equal((await q('SELECT count(*)::int n FROM journal_entries'))[0].n, jeBefore, 'التوثيق بلا قيد مكرر');
    assert.equal((await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'LINK_ONLY', amount: 100, purchaseInvoiceId: invA }] })).statusCode, 400);
    const sA2 = await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 600, purchaseInvoiceId: invA }] });
    await adm('POST', `/api/custody-settlements/${j(sA2).data.id}/approve`, {});
    assert.deepEqual(await piOf(invA), [1000, 0, 'paid']);
    assert.equal((await adm('POST', '/api/custody-settlements', { custodyId: id2, lines: [{ kind: 'SUPPLIER_INVOICE', amount: 1, purchaseInvoiceId: invA }] })).statusCode, 400, 'لا دفع مكرر');
    const supStmt = await app.inject({ method: 'GET', url: `/api/suppliers/${sup}/statement`, headers: { authorization: `Bearer ${T.admin}` } });
    assert.equal(supStmt.statusCode, 200, supStmt.body); assert.match(supStmt.body, /تسوية عهدة|CUSTODY/, 'التسوية بكشف المورد');
    assert.equal((await adm('POST', `/api/custody-settlements/${j(sA2).data.id}/cancel`, { reason: 'خطأ مورد' })).statusCode, 200);
    assert.deepEqual(await piOf(invA), [400, 600, 'partial'], 'عكس التسوية يعيد الفاتورة');

    // ───── 6) تعدد العملات ─────
    const cu = await mkCustody({ type: 'EXTERNAL', id: personId }, 'سفر', 'USD'); await adm('POST', `/api/custody/${j(cu).data.id}/disburse`, { cashboxId: cbUsd, amount: 300 });
    const ext = ((await adm('GET', '/api/custody/reports/by-person')).json().data as any[]).find((p) => p.holderType === 'EXTERNAL');
    assert.equal(ext.byCurrency.USD.balance, 300); assert.equal(ext.byCurrency.EGP.balance, 2500); assert.equal(ext.reconciled, true); assert.equal(ext.ledger.USD, 300);
    assert.equal((await q("SELECT count(*)::int n FROM gl_accounts WHERE account_role='CUSTODY_PERSON'"))[0].n, 2, 'لا حساب جديد لعملة أخرى');

    // ───── 7) عزل الفروع ─────
    const co2 = randomUUID(), u2 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','سوريا',true,'USD')", [co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm2','x','admin',true)", [u2, co2]);
    await setCompanyActivationStatus(fakeClient as never, co2, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const t2 = tok(u2, co2, 'admin');
    const a2 = (method: any, path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${t2}` }, payload: payload as never });
    assert.equal(((await a2('GET', '/api/custody')).json().data as any[]).length, 0, 'لا عهد من فرع آخر');
    assert.equal((await a2('GET', `/api/custody/${id1}`)).statusCode, 404);
    assert.equal((await a2('POST', '/api/custody', { holder: { type: 'EMPLOYEE', id: emp }, purpose: 'تسلل', currencyCode: 'USD' })).statusCode, 404, 'موظف فرع آخر');
    assert.equal((await a2('GET', `/api/accounts-tree/statement/${maint.id}`)).statusCode, 404);
    assert.equal((await a2('PATCH', `/api/accounts-tree/${maint.id}`, { name: 'x', reason: 'اختبار' })).statusCode, 404);
    assert.equal((await a2('POST', '/api/custody/persons', { name: 'محمد الخارجي', phone: '0100' })).statusCode, 201, 'الاسم نفسه مسموح بفرع آخر');

    // ───── 8) الصلاحيات (وضع مخصّص) ─────
    const cust = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,'cust','x','accountant',true,'CUSTOM')", [cust, co]);
    for (const c of ['p:finance.custody.view', 'p:finance.custody.create', 'p:finance.custody_settlements.view', 'p:finance.custody_settlements.create']) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [cust, co, c]);
    const tc = tok(cust, co, 'accountant');
    const asC = (method: any, path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${tc}` }, payload: payload as never });
    assert.equal((await asC('GET', '/api/custody')).statusCode, 200);
    assert.equal((await asC('POST', '/api/custody', { holder: { type: 'EMPLOYEE', id: emp }, purpose: 'بلا صرف', currencyCode: 'EGP' })).statusCode, 201);
    assert.equal((await asC('POST', `/api/custody/${id2}/disburse`, { cashboxId: cbEgp, amount: 1 })).statusCode, 403, 'الصرف صلاحية مستقلة');
    assert.equal((await asC('POST', `/api/custody/${id2}/close`, {})).statusCode, 403, 'الإقفال اعتماد');
    assert.equal((await asC('POST', `/api/custody-settlements/${j(sA1).data.id}/approve`, {})).statusCode, 403, 'اعتماد التسوية منفصل');
    assert.equal((await asC('GET', '/api/accounts-tree/balances/tree')).statusCode, 403);
    assert.equal((await asC('GET', '/api/accounts-tree/structure')).statusCode, 403);

    // ───── 9) لا تأثير على سلف الموظفين ─────
    assert.equal((await q('SELECT count(*)::int n FROM payroll_employee_advances'))[0].n, advBefore);

    // ───── 10) ميزان المراجعة متوازن لكل عملة ─────
    for (const r of await q('SELECT currency_code, SUM(debit) d, SUM(credit) c FROM journal_lines WHERE company_id=$1 GROUP BY 1', [co])) assert.equal(Number(r.d).toFixed(2), Number(r.c).toFixed(2), 'توازن ' + r.currency_code);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
