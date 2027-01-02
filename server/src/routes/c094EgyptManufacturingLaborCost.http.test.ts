import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-094 (item 1): Egypt native EGP payroll labor charge uses branch costRate in USD production cost while keeping legacy run rate and Syria/Turkey unchanged', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c094_mfg_' + randomUUID().replaceAll('-', '');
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
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const makeBranch = async (code: string, name: string, defaultCurrency: 'EGP' | 'USD') => {
      const co = randomUUID();
      const adm = randomUUID();
      const spec = randomUUID();
      const ver = randomUUID();
      await q('INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)', [co, code, name, defaultCurrency]);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,$3,'x','admin',true)", [adm, co, `adm_${code}`]);
      await q("INSERT INTO manufacturing_specifications(id,company_id,code,name) VALUES ($1,$2,'SPEC-1','مواصفة إنتاج')", [spec, co]);
      await q(
        `INSERT INTO manufacturing_specification_versions(id,company_id,specification_id,version_no,status,source_file_name,source_file_content,source_file_size,source_file_sha256,parsed_data,approved_at)
         VALUES ($1,$2,$3,1,'APPROVED','spec.xlsx',decode('00','hex'),1,repeat('0',64),'{}',now())`,
        [ver, co, spec],
      );
      await setCompanyActivationStatus(fakeClient as never, co, {
        planCode: 'FULL',
        activatedAt: new Date().toISOString(),
        keySuffix: `M_${code}`,
      } as never);
      const token = signAuthToken({ sub: adm, companyId: co, username: `adm_${code}`, role: 'admin', permissions: [], isPlatformAdmin: false });
      const raw = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) =>
        app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, ...(payload !== undefined ? { payload: payload as never } : {}) });
      const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, payload?: unknown) => {
        const r = await raw(method, path, payload);
        assert.ok(r.statusCode >= 200 && r.statusCode < 300, `[${code}] ${method} ${path} (${r.statusCode}): ${r.body}`);
        return r.json().data;
      };
      const createOrder = async (no: string) => {
        const oid = randomUUID();
        await q(
          `INSERT INTO manufacturing_work_orders(id,company_id,work_order_no,specification_id,specification_version_id,status,target_length_m,released_at,released_by_user_id)
           VALUES ($1,$2,$3,$4,$5,'IN_PROGRESS',100,now(),$6)`,
          [oid, co, no, spec, ver, adm],
        );
        return oid;
      };
      return { co, adm, raw, call, createOrder };
    };

    // 1) فرع مصر: مسير بالجنيه 3,000 معتمد بعد C-094 (يُحفظ بسعر 1 في المسير)
    const eg = await makeBranch('EG', 'فرع مصر', 'EGP');
    const egEmp = await eg.call('POST', '/api/payroll/employees', {
      employeeCode: 'EG-W1',
      fullName: 'عامل نسيج مصر',
      baseSalary: 3000,
      currencyCode: 'EGP',
      salaryPeriod: 'monthly',
      hireDate: '2026-01-01',
    });
    const egRun = await eg.call('POST', '/api/payroll/runs', {
      periodMonth: 12,
      periodYear: 2026,
      lines: [{ employeeId: egEmp.id, baseSalary: 3000, allowances: 0, deductions: 0 }],
    });
    await eg.call('PATCH', `/api/payroll/runs/${egRun.id}/confirm`, {});
    assert.equal(Number((await q('SELECT exchange_rate_to_usd::float AS r FROM payroll_runs WHERE id=$1', [egRun.id]))[0].r), 1);
    const egLineId = (await q('SELECT id FROM payroll_run_lines WHERE payroll_run_id=$1', [egRun.id]))[0].id as string;

    // أ) إذا لم يوجد سعر صرف EGP نشط للفرع: يُرفض التوزيع برسالة «سعر الصرف غير صالح»
    await q("DELETE FROM exchange_rates WHERE company_id=$1 AND currency_code='EGP'", [eg.co]);
    const egOrder1 = await eg.createOrder('WO-EG-1');
    const noRateRes = await eg.raw('POST', `/api/manufacturing/costing/${egOrder1}/charges`, {
      requestId: randomUUID(),
      kind: 'LABOR',
      amount: 3000,
      payrollLineId: egLineId,
      payrollBasis: 'APPROVED_NET_SNAPSHOT',
      currencyCode: 'EGP',
      notes: 'تحميل أجر عامل بدون سعر فرع',
    });
    assert.equal(noRateRes.statusCode, 400, noRateRes.body);
    assert.match(noRateRes.json().message, /سعر الصرف غير صالح/);

    // ب) ضبط سعر الفرع = 50: التوزيع يحفظ 50 في الحركة وفي payroll_source_snapshot، وكلفة العمل في تقرير الأمر = 60 دولاراً
    await q(
      "INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd,is_active) VALUES ($1,'EGP','جنيه مصري',50,true)",
      [eg.co],
    );
    const egCharge = await eg.call('POST', `/api/manufacturing/costing/${egOrder1}/charges`, {
      requestId: randomUUID(),
      kind: 'LABOR',
      amount: 3000,
      payrollLineId: egLineId,
      payrollBasis: 'APPROVED_NET_SNAPSHOT',
      currencyCode: 'EGP',
      notes: 'تحميل أجر عامل على سعر الفرع 50',
    });
    const savedCharge = (
      await q('SELECT exchange_rate::float AS r, payroll_source_snapshot AS snap FROM manufacturing_cost_charges WHERE id=$1', [egCharge.id])
    )[0];
    assert.equal(savedCharge.r, 50, 'exchange_rate على الحركة = 50');
    assert.equal(Number(savedCharge.snap.exchangeRate), 50, 'exchangeRate داخل payroll_source_snapshot = 50');

    await eg.call('POST', `/api/manufacturing/costing/${egOrder1}/approve-charge`, { chargeId: egCharge.id });
    const egReport1 = await eg.call('GET', `/api/manufacturing/costing/${egOrder1}`);
    assert.equal(egReport1.breakdown.chargeUsd, 60, 'كلفة العمل في تقرير الأمر = 60 دولاراً (3000 ÷ 50)');
    assert.equal(egReport1.totalUsd, 60);

    // ج) مسير مصري قديم محفوظ بسعره الحقيقي 48: يبقى على سعره 48 ولا يُستبدل بسعر الفرع 50
    const egLegacyRunId = randomUUID();
    const egLegacyLineId = randomUUID();
    await q(
      `INSERT INTO payroll_runs(id,company_id,payroll_no,period_month,period_year,status,total_base,total_deductions,total_net,currency_code,exchange_rate_to_usd,created_by_user_id)
       VALUES ($1,$2,'PR-LEG-48',11,2026,'CONFIRMED',2400,0,2400,'EGP',48,$3)`,
      [egLegacyRunId, eg.co, eg.adm],
    );
    await q(
      `INSERT INTO payroll_run_lines(id,company_id,payroll_run_id,employee_id,base_salary,allowances,deductions,net_salary)
       VALUES ($1,$2,$3,$4,2400,0,0,2400)`,
      [egLegacyLineId, eg.co, egLegacyRunId, egEmp.id],
    );
    const egOrder2 = await eg.createOrder('WO-EG-LEG');
    const egLegCharge = await eg.call('POST', `/api/manufacturing/costing/${egOrder2}/charges`, {
      requestId: randomUUID(),
      kind: 'LABOR',
      amount: 2400,
      payrollLineId: egLegacyLineId,
      payrollBasis: 'APPROVED_NET_SNAPSHOT',
      currencyCode: 'EGP',
      notes: 'تحميل مسير قديم محفوظ بسعر 48',
    });
    const legRow = (
      await q('SELECT exchange_rate::float AS r, payroll_source_snapshot AS snap FROM manufacturing_cost_charges WHERE id=$1', [egLegCharge.id])
    )[0];
    assert.equal(legRow.r, 48, 'المسير القديم يحتفظ بسعره 48');
    assert.equal(Number(legRow.snap.exchangeRate), 48, 'payroll_source_snapshot للمسير القديم يحتفظ بـ 48');
    await eg.call('POST', `/api/manufacturing/costing/${egOrder2}/approve-charge`, { chargeId: egLegCharge.id });
    const egReport2 = await eg.call('GET', `/api/manufacturing/costing/${egOrder2}`);
    assert.equal(egReport2.breakdown.chargeUsd, 50, '2400 ÷ 48 = 50 دولاراً');

    // 2) تركيا وسوريا: تبقيان على سعر المسير المحفوظ كما كانتا تماماً
    for (const [brCode, ccy, runRate, branchRateNow, amt] of [
      ['TR', 'TRY', 40, 50, 4000],
      ['SY', 'SYP', 14000, 15000, 1400000],
    ] as const) {
      const br = await makeBranch(brCode, `فرع ${brCode}`, 'USD');
      await q(
        'INSERT INTO exchange_rates(company_id,currency_code,currency_name_ar,exchange_rate_to_usd,is_active) VALUES ($1,$2,$2,$3,true)',
        [br.co, ccy, runRate],
      );
      const emp = await br.call('POST', '/api/payroll/employees', {
        employeeCode: `${brCode}-W1`,
        fullName: `عامل ${brCode}`,
        baseSalary: amt,
        currencyCode: ccy,
        salaryPeriod: 'monthly',
        hireDate: '2026-01-01',
      });
      const run = await br.call('POST', '/api/payroll/runs', {
        periodMonth: 12,
        periodYear: 2026,
        lines: [{ employeeId: emp.id, baseSalary: amt, allowances: 0, deductions: 0 }],
      });
      await br.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
      await q('UPDATE exchange_rates SET exchange_rate_to_usd=$3 WHERE company_id=$1 AND currency_code=$2', [br.co, ccy, branchRateNow]);
      const lineId = (await q('SELECT id FROM payroll_run_lines WHERE payroll_run_id=$1', [run.id]))[0].id as string;
      const wo = await br.createOrder(`WO-${brCode}-1`);
      const ch = await br.call('POST', `/api/manufacturing/costing/${wo}/charges`, {
        requestId: randomUUID(),
        kind: 'LABOR',
        amount: amt,
        payrollLineId: lineId,
        payrollBasis: 'APPROVED_NET_SNAPSHOT',
        currencyCode: ccy,
        notes: `أجر ${brCode}`,
      });
      await br.call('POST', `/api/manufacturing/costing/${wo}/approve-charge`, { chargeId: ch.id });
      const rep = await br.call('GET', `/api/manufacturing/costing/${wo}`);
      assert.equal(rep.breakdown.chargeUsd, 100, `${brCode}: يبقى على سعر المسير ${runRate} (${amt} ÷ ${runRate} = 100 USD)`);
    }

    await app.close();
    await db.query('ROLLBACK');
  } finally {
    setPoolOverrideForTests(null as never);
    await db.end();
  }
});
