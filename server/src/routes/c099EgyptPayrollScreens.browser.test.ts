import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import * as XLSX from 'xlsx';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

const chrome = [process.env.CHROME_PATH, '/opt/pw-browsers/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:/Program Files/Google/Chrome/Application/chrome.exe']
  .filter(Boolean).find((p) => existsSync(p as string)) as string;

/** ورقة «الاجر» بعناوين الملف الحقيقية التي يقرؤها المستورد. */
const SHEET = (code: string, net: number) => [
  ['', ''], ['', ''], ['', ''],
  ['الكود', 'الاسم', 'طريقة القبض ', 'الاجر الاساسى ', 'الاجر الشامل', 'إجمالي الإستحقاقات', 'خصم التأخير', 'المستقطع', 'الصافى بعد التقريب'],
  [code, 'موظف وهمي', 'تحويل بنكى', 5000, 8100, 8100, 0, 0, net],
];

test('C-099 إلى C-106 من الشاشة: القواعد، القرارات، بدل الانتقال، بنود المسير، ومقارنة الشهر التجريبي وقفله', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..').replace(/^[a-z]:/, (m) => m.toUpperCase());
  const fixture = path.join(root, `c099-${randomUUID().slice(0, 8)}.tmp.html`);
  const tmp = await mkdtemp(path.join(tmpdir(), 'c099-'));
  let server: import('vite').ViteDevServer | undefined;
  let browser: import('puppeteer-core').Browser | undefined;
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'فرع مصر', 'EGP');
    const tr = await hr.branch('TR', 'فرع تركيا', 'USD');
    await tr.employee({ hireDate: '2025-01-01', baseSalary: 500, currencyCode: 'USD' });
    await eg.admin.call('POST', '/api/attendance/shift-types/egypt-defaults', {});
    const shifts = await eg.admin.call('GET', '/api/attendance/shift-types');
    const adm = shifts.find((s: { code: string }) => s.code === 'EG-ADM').id;
    const emp = await eg.employee({ fullName: 'موظف وهمي', employeeCode: 'T-1', hireDate: '2025-01-01', baseSalary: 8100, workdayHours: 9, fingerprintCode: 'F1', currencyCode: 'EGP', shiftTypeId: adm });
    const code = (await q('SELECT employee_code FROM payroll_employees WHERE id=$1', [emp.id]))[0].employee_code as string;
    const month = new Date().toISOString().slice(0, 7);
    const [y, m] = month.split('-').map(Number) as [number, number];

    await writeFile(fixture, `<!doctype html><html dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { ToastProvider } from '/src/components/NonBlockingToast.tsx';
import { Salaries } from '/src/pages/Salaries.tsx';
import { Attendance } from '/src/pages/hr/Attendance.tsx';
import { Employees } from '/src/pages/hr/Employees.tsx';
import { HrHome } from '/src/pages/hr/HrHome.tsx';
import { PayrollTrial } from '/src/pages/hr/PayrollTrial.tsx';
import '/src/i18n/config.ts';
import '/src/index.css';
const h = React.createElement;
createRoot(document.getElementById('root')).render(h(MemoryRouter, { initialEntries: [decodeURIComponent(location.hash.slice(1))] }, h(ToastProvider, null, h(Routes, null,
  h(Route, { path: '/salaries', element: h(Salaries) }), h(Route, { path: '/hr', element: h(HrHome) }), h(Route, { path: '/hr/attendance', element: h(Attendance) }), h(Route, { path: '/hr/employees', element: h(Employees) }), h(Route, { path: '/hr/payroll-trial', element: h(PayrollTrial) })))));
</script></body></html>`, 'utf8');
    const { createServer } = await import('vite');
    const { default: puppeteer } = await import('puppeteer-core');
    const port = 52300 + Math.floor(Math.random() * 100);
    server = await createServer({ root, server: { host: '127.0.0.1', port, strictPort: true }, logLevel: 'error' });
    await server.listen();
    browser = await puppeteer.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const errors: string[] = [];
    type Page = import('puppeteer-core').Page;
    const open = async (br: typeof eg, route: string, width = 1280) => {
      const page = await browser!.newPage();
      page.setDefaultTimeout(15000);
      await page.setViewport({ width, height: 900 });
      page.on('pageerror', (e) => errors.push((e as Error).message));
      page.on('dialog', (d) => void d.accept());
      await page.evaluateOnNewDocument((tok, p) => {
        localStorage.setItem('fabric_erp_api_base_url', `http://127.0.0.1:${p}`);
        localStorage.setItem('fabric_erp_api_token', tok);
      }, 'test', port);
      await page.setRequestInterception(true);
      page.on('request', async (r) => {
        const u = new URL(r.url());
        if (u.pathname.startsWith('/api/')) {
          const body = r.postData();
          const res = await br.admin.raw(r.method() as 'GET', u.pathname + u.search, body ? JSON.parse(body) : undefined);
          await r.respond({ status: res.statusCode, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: res.body });
        } else if (r.url().startsWith('blob:')) await r.continue();
        else if (u.hostname !== '127.0.0.1' || u.pathname === '/favicon.ico') await r.respond({ status: 204 });
        else await r.continue();
      });
      await page.goto(`http://127.0.0.1:${port}/${path.basename(fixture)}#${encodeURIComponent(route)}`, { waitUntil: 'domcontentloaded' });
      return page;
    };
    const shot = async (page: Page, name: string) => { if (process.env.C099_SHOTS) await page.screenshot({ path: `${process.env.C099_SHOTS}/${name}.png`, fullPage: true }); };
    const click = (page: Page, text: string, scope = 'body') => page.waitForFunction((t, s) => {
      const b = [...document.querySelectorAll<HTMLButtonElement>(`${s} button`)].find((x) => x.offsetParent && !x.disabled && x.textContent?.trim().startsWith(t));
      b?.click();
      return Boolean(b);
    }, {}, text, scope);
    const see = (page: Page, text: string) => page.waitForFunction((t) => document.body.innerText.includes(t), {}, text);
    /** حقل بعنوانه: يكتب القيمة كما يكتبها المستخدم. */
    const fill = (page: Page, label: string, value: string, scope = 'body') => page.waitForFunction((l, v, s) => {
      const box = [...document.querySelectorAll<HTMLLabelElement>(`${s} label`)].find((x) => x.textContent?.trim().startsWith(l));
      const el = box?.querySelector<HTMLInputElement | HTMLSelectElement>('input,select') ?? box?.parentElement?.querySelector<HTMLInputElement>('input,select');
      if (!el || el.disabled) return false;
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') { if (el.checked !== (v === 'true')) el.click(); return true; }
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v);
      el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
      return true;
    }, {}, label, value, scope);

    // ١) القواعد من صفحة الرواتب
    const settings = '[data-testid="egypt-payroll-settings"]';
    const sal = await open(eg, '/salaries');
    await sal.waitForSelector(settings);
    await click(sal, 'قواعد حساب الرواتب', settings);
    await fill(sal, 'احسب التأخير', 'true', settings);
    await fill(sal, 'تقريب الصافي', '5', settings);
    await shot(sal, '1-settings');
    await click(sal, 'حفظ القاعدة', settings);
    await see(sal, 'التأخير يُخصم بعد 15 دقيقة، تقريب لأقل 5');
    await fill(sal, 'اليوم من الشهر', String(new Date().getUTCDate() <= 28 ? new Date().getUTCDate() : 28), settings);
    await sal.close();
    assert.deepEqual((await q('SELECT effective_from::text AS f, late_enabled AS l, rounding_step::float8 AS s FROM hr_payroll_rules WHERE company_id=$1', [eg.co])), [{ f: `${month}-01`, l: true, s: 5 }]);

    // ٢) بدل الانتقال من ملف الموظف
    const em = await open(eg, '/hr/employees');
    await em.waitForSelector('button[title="تعديل"]');
    await em.click('button[title="تعديل"]');
    const dated = '[data-testid="employee-dated-amounts"]';
    await em.waitForSelector(dated);
    await fill(em, 'لليوم الواحد', '20', dated);
    await click(em, 'حفظ بدل الانتقال', dated);
    await em.waitForFunction((s) => document.querySelector(s)?.textContent?.includes('20 EGP'), {}, dated);
    await shot(em, '2-transport');
    await em.close();
    // تاريخ اليوم هو الافتراضي؛ نجعله من أول الشهر للحساب.
    await eg.admin.call('POST', `/api/payroll/employees/${emp.id}/dated-amounts`, { kind: 'DAILY_TRANSPORT', effectiveFrom: `${month}-01`, amount: 20 });

    // ٣) أيام بدها قرار، ومسح وقت بسبب
    const day = (d: string, i: string | null, o: string | null) => ({ fingerprintCode: 'F1', nameInFile: 'وهمي', attendanceDate: `${month}-${d}`, checkInTime: i, checkOutTime: o, totalHours: i && o ? 8 : 0 });
    await eg.admin.call('POST', '/api/attendance/import', { fileName: 'x.xlsx', rows: [day('01', '08:20', '16:30'), day('02', '15:40', '23:30'), day('03', '08:00', null)] });
    const att = await open(eg, `/hr/attendance`);
    const dec = '[data-testid="attendance-decisions"]';
    await att.waitForSelector(dec);
    await shot(att, '3-decisions');
    await click(att, 'تأكيد', dec);
    await click(att, 'حضر هذا اليوم', dec);
    await att.waitForFunction((s) => document.querySelector(s)?.textContent?.includes('لا يوجد شيء يحتاج قراراً'), {}, dec);
    await click(att, 'الورديات');
    await att.waitForSelector('[data-testid="egypt-shift-tools"]');
    await shot(att, '3-shifts');
    await att.close();
    const phone = await open(eg, '/hr/attendance', 390);
    await phone.waitForSelector(dec);
    await shot(phone, '3-phone');
    await phone.close();

    // ٤) مسير: البنود المحسوبة للعرض، وما يضيفه المحاسب يُحفظ مرة واحدة
    const run = await eg.admin.call('POST', '/api/payroll/runs', { periodMonth: m, periodYear: y, currencyCode: 'EGP', lines: [{ employeeId: emp.id, baseSalary: 1, allowances: 0, deductions: 0 }] });
    assert.equal(run.serverComputed, true);
    const rp = await open(eg, '/salaries');
    await click(rp, 'طباعة الكشوف');
    await click(rp, 'بنود الراتب');
    await rp.waitForSelector('[data-testid="auto-items"]');
    await see(rp, 'بنود حسبها البرنامج');
    await click(rp, 'مكافأة');
    await rp.waitForSelector('ul li input[type="number"]');
    await rp.type('ul li input[type="number"]', '100');
    await shot(rp, '4-items');
    await click(rp, 'حفظ البنود');
    await rp.waitForFunction(() => !document.querySelector('[data-testid="auto-items"]'));
    await rp.close();
    const kinds = (await q('SELECT i.kind, i.amount::float8 AS a, i.is_auto FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id=i.payroll_run_line_id WHERE l.payroll_run_id=$1', [run.id]));
    assert.deepEqual(kinds.filter((k) => !k.is_auto), [{ kind: 'BONUS', a: 100, is_auto: false }]);
    assert.ok(kinds.some((k) => k.kind === 'ATTENDANCE_LATE_DEDUCTION' && k.is_auto) && kinds.some((k) => k.kind === 'TRANSPORT' && k.is_auto));
    await eg.admin.call('PATCH', `/api/payroll/runs/${run.id}/cancel`, { reason: 'تجربة' });

    // ٥) الفترة التجريبية: المقارنة والسبب والقفل
    await eg.admin.call('PUT', '/api/payroll/egypt/trial', { from: `${month}-01`, to: `${month}-01` });
    await eg.admin.call('POST', `/api/payroll/employees/${emp.id}/advance`, { amount: 300, advanceDate: `${month}-02`, installmentCount: 1, installmentStartMonth: m, installmentStartYear: y });
    const clotex = (await eg.admin.call('GET', `/api/payroll/employees/${emp.id}/payroll-summary?year=${y}&month=${m}`)).remainingPayable as number;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(SHEET(code, clotex + 50)), 'الاجر');
    const file = path.join(tmp, 'salaries.xlsx');
    await writeFile(file, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    const t = await open(eg, '/hr/payroll-trial');
    await t.waitForSelector('[data-testid="trial-close"]');
    await (await t.$('input[type="file"]'))!.uploadFile(file);
    await see(t, 'فرق بلا سبب');
    await t.waitForSelector('button[aria-expanded="false"]');
    await t.click('button[aria-expanded="false"]');
    await t.waitForSelector('input[placeholder="سبب الفرق"]');
    await t.type('input[placeholder="سبب الفرق"]', 'مكافأة في الإكسل فقط');
    await shot(t, '5-compare');
    await click(t, 'الفرق مفهوم');
    await see(t, 'لا فروق بلا سبب');
    await click(t, 'الشهر دُفع من الإكسل', '[data-testid="trial-close"]');
    await shot(t, '5-close');
    await click(t, 'نعم، الشهر دُفع');
    await t.waitForFunction(() => document.querySelector('[data-testid="trial-close"]')?.textContent?.includes('مقفل في'));
    await t.close();
    assert.deepEqual((await q("SELECT status, count(*)::int AS n FROM advance_installments WHERE company_id=$1 GROUP BY 1", [eg.co])), [{ status: 'PAID', n: 1 }]);
    assert.deepEqual((await q('SELECT difference::float8 AS d, understood AS u FROM payroll_trial_notes WHERE company_id=$1', [eg.co])), [{ d: -50, u: true }]);
    const home = await open(eg, '/hr');
    await see(home, 'مقارنة الإكسل وكلوتكس');
    // علامة «تجريبي» على كشف الراتب في الشهر التجريبي فقط
    const marks = await home.evaluate(async () => {
      const src = '/src/lib/printing/renderPayslipA4.ts';
      const { renderPayslipA4Html } = await import(/* @vite-ignore */ src);
      const d = { payrollNo: 'P', periodMonth: 1, periodYear: 2027, employeeCode: 'T', fullName: 'وهمي', baseSalary: 1, allowances: 0, deductions: 0, netSalary: 1, currencyCode: 'EGP', items: [{ kind: 'ROUNDING_DIFF', amount: 4.5 }] };
      return [true, false].map((trial) => { const h = renderPayslipA4Html({ ...d, trial }); return [h.includes('>تجريبي<'), h.includes('فرق تقريب')]; });
    });
    assert.deepEqual(marks, [[true, true], [false, true]]);
    await home.close();

    // ٦) تركيا: لا شيء من هذا
    for (const [route, wait] of [['/salaries', 'الرواتب'], ['/hr/attendance', 'الحضور'], ['/hr', 'الموارد البشرية']] as const) {
      const p = await open(tr, route);
      await see(p, wait);
      await new Promise((r) => setTimeout(r, 800));
      assert.equal(await p.evaluate(() => document.querySelectorAll('[data-testid="egypt-payroll-settings"],[data-testid="attendance-decisions"],[data-testid="egypt-shift-tools"],a[href="/hr/payroll-trial"]').length), 0, route);
      await p.close();
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close().catch(() => undefined);
    await server?.close().catch(() => undefined);
    await unlink(fixture).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
    await hr.close();
  }
});
