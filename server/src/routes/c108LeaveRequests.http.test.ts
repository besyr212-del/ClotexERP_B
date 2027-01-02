import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';
import { todayYmd } from '../utils/businessDate.js';

const API = '/api/attendance/leave-requests';
const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

test('C-108: طلب الإجازة وموافقة المدير وإلغاؤها', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const clerk = await eg.as('clerk', 'custom', ['attendance.manage']);
    const boss = await eg.as('boss', 'custom', ['attendance.approve']);
    await q('INSERT INTO hr_settings(company_id,default_weekly_rest_day) VALUES ($1,5) ON CONFLICT (company_id) DO UPDATE SET default_weekly_rest_day=5', [eg.co]);
    const e = await eg.employee({ hireDate: '2020-01-01' });
    // أول سبت بعد شهر: السبت إلى السبت ثمانية أيام فيها جمعة واحدة.
    let sat = add(todayYmd(), 30);
    while (new Date(sat).getUTCDay() !== 6) sat = add(sat, 1);
    const fri = add(sat, 6), mon = add(sat, 2), tue = add(sat, 3);
    const body = { employeeId: e.id, leaveType: 'ANNUAL', from: sat, to: add(sat, 7), reason: 'سفر' };
    const day = async (d: string, emp = e.id) => (await q('SELECT to_jsonb(r) j FROM attendance_daily_records r WHERE employee_id=$1 AND attendance_date=$2', [emp, d]))[0]?.j ?? null;
    const strip = (r: any) => { if (!r) return r; const { updated_at, late_minutes, late_source, needs_shift_decision, suggested_shift_type_id, ...x } = r; return x; };

    // يوم له بصمة قبل الطلب
    await q("INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date,check_in_time,check_out_time) VALUES ($1,$2,$3,'09:00','17:00')", [eg.co, e.id, mon]);
    const monBefore = await day(mon);

    const p = await clerk.call('POST', `${API}/preview`, { employeeId: e.id, leaveType: 'ANNUAL', from: body.from, to: body.to });
    assert.equal(p.days.length, 7);
    assert.deepEqual(p.restDays, [fri]);
    assert.deepEqual(p.recordedDays.map((d: any) => d.date), [mon]);
    assert.equal(p.balances.reduce((s: number, b: any) => s + b.taken, 0), 7);
    for (const b of p.balances) assert.equal(b.after, b.before - b.taken);
    assert.equal(p.shortage, false);
    assert.equal(p.afterDate, false);

    await boss.refused('POST', API, body, 403); // الموافق لا يقدّم بلا صلاحية الإدارة
    const r = await clerk.call('POST', API, body);
    assert.equal(await day(sat), null, 'الطلب وحده لا يكتب في الدوام');
    assert.match(await clerk.refused('POST', API, { ...body, from: tue, to: tue }, 409), /متداخلتان/);
    await clerk.refused('POST', `${API}/${r.id}/approve`, {}, 403);

    const list = await boss.call('GET', `${API}?status=PENDING`);
    assert.equal(list.total, 1);
    assert.equal(list.rows[0].requestedBy, 'clerk');
    assert.equal(list.canDecide, true);
    assert.equal((await boss.call('GET', `${API}/${r.id}`)).impact.days.length, 7);

    // بلا تأكيد اليوم المسجل: لا شيء يُكتب
    const ask = await boss.raw('POST', `${API}/${r.id}/approve`, {});
    assert.equal(ask.statusCode, 409);
    assert.equal(ask.json().code, 'DAYS_RECORDED');
    assert.equal(await day(sat), null);
    assert.equal((await boss.call('POST', `${API}/${r.id}/approve`, { confirmedDates: [mon] })).days, 7);
    await boss.refused('POST', `${API}/${r.id}/approve`, { confirmedDates: [mon] }, 409); // مرة ثانية
    const written = await day(sat);
    assert.equal(written.status_code, 'ANNUAL');
    assert.equal(written.leave_approved_by, 'boss');
    assert.equal(written.leave_approved_on, todayYmd());
    assert.equal(written.leave_request_id, r.id);
    assert.equal(await day(fri), null, 'الراحة لا تُكتب');

    // بعد الموافقة: الثلاثاء غُيّرت حالته بطريق آخر، والأحد أُضيفت له بصمة
    await clerk.call('PUT', '/api/attendance/status', { employeeId: e.id, date: tue, statusCode: 'SICK' });
    await q("UPDATE attendance_daily_records SET check_in_time='10:00' WHERE employee_id=$1 AND attendance_date=$2", [e.id, add(sat, 1)]);
    await clerk.refused('POST', `${API}/${r.id}/revoke/approve`, { reason: 'تغير السفر' }, 403);
    await clerk.refused('POST', `${API}/${r.id}/withdraw`, { reason: 'تغير السفر' }, 403);
    await boss.refused('POST', `${API}/${r.id}/revoke/approve`, {});
    const back = await boss.call('POST', `${API}/${r.id}/revoke/approve`, { reason: 'تغير السفر' });
    assert.deepEqual(back.kept, [tue]);
    assert.equal(await day(sat), null);
    assert.deepEqual(strip(await day(mon)), strip(monBefore));
    assert.equal((await day(tue)).status_code, 'SICK');
    const sun = await day(add(sat, 1));
    assert.equal(sun.status_code, null);
    assert.equal(sun.check_in_time, '10:00:00');
    assert.equal(sun.leave_request_id, null);

    // صاحب الطلب لا يقرر فيه، حتى المدير العام
    const own = await eg.admin.call('POST', API, { ...body, from: add(sat, 14), to: add(sat, 14) });
    await eg.admin.refused('POST', `${API}/${own.id}/approve`, {}, 403);
    await boss.refused('POST', `${API}/${own.id}/reject/approve`, {});
    await boss.call('POST', `${API}/${own.id}/reject/approve`, { reason: 'ضغط عمل' });
    await boss.refused('POST', `${API}/${own.id}/approve`, {}, 409);
    const mine = await clerk.call('POST', API, { ...body, from: add(sat, 14), to: add(sat, 14) });
    await clerk.call('POST', `${API}/${mine.id}/withdraw`, {});

    // حفظ اليوم بلا تغيير ليس تعديلاً: الإلغاء يحذف اليوم الفارغ، وبصمته المستوردة بعدها تدخل
    const eT = await eg.employee({ hireDate: '2020-01-01' });
    const tr1 = await clerk.call('POST', API, { ...body, employeeId: eT.id, from: sat, to: add(sat, 1) });
    await boss.call('POST', `${API}/${tr1.id}/approve`, {});
    const same = { lateMinutes: 0, permissionMinutes: 0, dayType: 'WORK', otDayHours: 0, otNightHours: 0, otHoliday1Hours: 0, otHoliday2Hours: 0, reason: 'حفظ' };
    await clerk.call('PUT', `/api/attendance/${(await day(sat, eT.id)).id}`, same);
    await clerk.call('PUT', `/api/attendance/${(await day(add(sat, 1), eT.id)).id}`, { ...same, permissionMinutes: 30 });
    await boss.call('POST', `${API}/${tr1.id}/revoke/approve`, { reason: 'تغير السفر' });
    assert.equal(await day(sat, eT.id), null);
    assert.equal(Number((await day(add(sat, 1), eT.id)).permission_minutes), 30, 'ما أُضيف بعد الموافقة يبقى');
    await q("UPDATE payroll_employees SET fingerprint_code='9901' WHERE id=$1", [eT.id]);
    await clerk.call('POST', '/api/attendance/import', { fileName: 'f.xlsx', rows: [{ fingerprintCode: '9901', attendanceDate: sat, checkInTime: '09:00', checkOutTime: '17:00' }] });
    assert.equal((await day(sat, eT.id))?.check_in_time, '09:00:00');

    // نقص الرصيد: يُقدَّم ويظهر النقص، والموافقة بسبب مكتوب فقط
    const big = { ...body, from: add(sat, 21), to: add(sat, 21 + 55) };
    const short = await clerk.call('POST', API, big);
    assert.equal(short.impact.shortage, true);
    const no = await boss.raw('POST', `${API}/${short.id}/approve`, { overrideReason: ' ' });
    assert.equal(no.json().code, 'OVERRIDE_REASON_REQUIRED');
    assert.equal(await day(big.from), null);
    await boss.call('POST', `${API}/${short.id}/approve`, { overrideReason: 'ظرف عائلي' });
    const log = await q("SELECT details->>'overrideReason' r FROM audit_logs WHERE company_id=$1 AND action='LEAVE_REQUEST_APPROVED' ORDER BY created_at, details->>'from'", [eg.co]);
    assert.ok(log.some((x) => x.r === 'ظرف عائلي'));

    // القواعد القائمة: اليوم السابق، أيام كلها راحة، الشهر المعتمد
    const today = todayYmd();
    const e2 = await eg.employee({ hireDate: '2020-01-01' });
    let work = today; while (new Date(work).getUTCDay() === 5) work = add(work, -1);
    // اليوم نفسه (أو آخر يوم عمل): تُقبل بموافقة المدير وبتاريخها الحقيقي. والتسجيل المباشر يبقى مرفوضاً.
    assert.match(await clerk.refused('PUT', '/api/attendance/status', { employeeId: e2.id, date: work, statusCode: 'ANNUAL', approvedBy: 'مدير', approvedOn: today }), /تسبق موعد الإجازة/);
    const sameDay = await clerk.call('POST', API, { ...body, employeeId: e2.id, from: work, to: work });
    assert.equal(sameDay.impact.afterDate, true);
    assert.equal((await boss.call('GET', `${API}?status=PENDING&employeeId=${e2.id}`)).rows[0].afterDate, true);
    await clerk.refused('POST', `${API}/${sameDay.id}/approve`, {}, 403);
    await boss.call('POST', `${API}/${sameDay.id}/approve`, {});
    const wrote = await day(work, e2.id);
    assert.deepEqual([wrote.status_code, wrote.leave_approved_by, wrote.leave_approved_on], ['ANNUAL', 'boss', today]);

    // غياب مسجل الشهر الماضي ثم إجازة: خصمه يسقط، والعدّ التصاعدي للغياب الثاني يُعاد. والإلغاء يرجع الغياب.
    const prev = add(`${today.slice(0, 7)}-01`, -1).slice(0, 7);
    const [abs1, abs2] = [10, 11, 12, 13].map((n) => `${prev}-${n}`).filter((d) => new Date(d).getUTCDay() !== 5) as [string, string];
    const e3 = await eg.employee({ hireDate: '2020-01-01' });
    for (const d of [abs1, abs2]) await clerk.call('PUT', '/api/attendance/status', { employeeId: e3.id, date: d, statusCode: 'UNAUTH_ABSENCE' });
    const { computeMonthDetail } = await import('../services/hr/hrReportService.js');
    const absence = async () => (await computeMonthDetail(hr.client as never, eg.co, e3.id, Number(prev.slice(0, 4)), Number(prev.slice(5))))!.absence;
    const balance = async () => (await clerk.call('POST', `${API}/preview`, { ...body, employeeId: e3.id, from: abs2, to: abs2 })).balances[0].before;
    const [two, had] = [await absence(), await balance()];
    assert.deepEqual(two.dates, [abs1, abs2]);
    const retro = await clerk.call('POST', API, { ...body, employeeId: e3.id, from: abs1, to: abs1 });
    assert.equal((await boss.raw('POST', `${API}/${retro.id}/approve`, {})).json().code, 'DAYS_RECORDED');
    await boss.call('POST', `${API}/${retro.id}/approve`, { confirmedDates: [abs1] });
    const one = await absence();
    assert.deepEqual(one.dates, [abs2]);
    assert.equal(one.wageDeduction * 2, two.wageDeduction);
    assert.ok(one.penaltyDeduction <= two.penaltyDeduction / 2, 'الغياب الثاني صار الأول');
    assert.equal(await balance(), had - 1);
    await boss.call('POST', `${API}/${retro.id}/revoke/approve`, { reason: 'خطأ بالطلب' });
    assert.deepEqual(await absence(), two);
    assert.equal(await balance(), had);
    await q("INSERT INTO monthly_attendance_reviews(company_id,employee_id,period_year,period_month,status) VALUES ($1,$2,$3,$4,'APPROVED')", [eg.co, e3.id, Number(prev.slice(0, 4)), Number(prev.slice(5))]);
    assert.match(await clerk.refused('POST', API, { ...body, employeeId: e3.id, from: abs1, to: abs1 }), /معتمد/);
    await clerk.refused('POST', API, { ...body, employeeId: e2.id, from: fri, to: fri });
    await clerk.refused('POST', API, { ...body, employeeId: e2.id, from: sat, to: add(sat, 62) });
    await clerk.refused('POST', API, { ...body, employeeId: e2.id, from: sat, to: add(sat, -1) });
    const m = await clerk.call('POST', API, { ...body, employeeId: e2.id, from: sat, to: sat });
    await q("INSERT INTO monthly_attendance_reviews(company_id,employee_id,period_year,period_month,status) VALUES ($1,$2,$3,$4,'APPROVED')", [eg.co, e2.id, Number(sat.slice(0, 4)), Number(sat.slice(5, 7))]);
    assert.match(await boss.refused('POST', `${API}/${m.id}/approve`, {}), /معتمد/);
    assert.equal(await day(sat, e2.id), null);

    // راتب الشهر الماضي خرج بلا اعتماد الدوام، والفرع بلا قواعد مؤرخة: مرفوض أيضاً
    const e4 = await eg.employee({ hireDate: '2020-01-01' });
    const run = await eg.admin.call('POST', '/api/payroll/runs', { periodMonth: Number(prev.slice(5)), periodYear: Number(prev.slice(0, 4)), lines: [{ employeeId: e4.id, baseSalary: 6000, allowances: 0, deductions: 0 }] });
    await q("UPDATE payroll_runs SET status='PAID', paid_at=now() WHERE id=$1", [run.id]);
    assert.match(await clerk.refused('POST', API, { ...body, employeeId: e4.id, from: abs1, to: abs1 }), /مؤكد أو مدفوع/);

    // سنوية قبل الإتاحة
    const fresh = await eg.employee({ hireDate: todayYmd() });
    const early = await clerk.call('POST', API, { ...body, employeeId: fresh.id, from: sat, to: sat });
    assert.ok(early.impact.annualUsableFrom);
    await boss.refused('POST', `${API}/${early.id}/approve`, {}, 409);
    await boss.call('POST', `${API}/${early.id}/approve`, { overrideReason: 'استثناء' });

    // فرع آخر، وفرع ليس مصر
    const eg2 = await hr.branch('EG2', 'مصر ٢', 'EGP');
    await eg2.admin.refused('POST', `${API}/${m.id}/approve`, {}, 404);
    await eg2.admin.refused('POST', API, body, 404);
    assert.equal((await eg2.admin.call('GET', API)).total, 0);
    const tr = await hr.branch('TR', 'تركيا', 'TRY');
    const te = await tr.employee({ hireDate: '2020-01-01' });
    await tr.admin.refused('POST', API, { ...body, employeeId: te.id });
    assert.deepEqual(await tr.admin.call('GET', API), { enabled: false, canCreate: true, canDecide: true, total: 0, rows: [] });

    // حساب مخصّص من المصفوفة: «اعتماد» يوافق ويرفض ويلغي، و«عرض» وحده لا
    const grant = async (name: string, codes: string[]) => {
      const u = await eg.as(name, 'viewer');
      await q("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [u.id]);
      for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u.id, eg.co, c]);
      return u;
    };
    const approver = await grant('approver', ['p:hr.attendance.view', 'p:hr.attendance.approve']);
    const looker = await grant('looker', ['p:hr.attendance.view']);
    const c1 = await clerk.call('POST', API, { ...body, employeeId: fresh.id, leaveType: 'SICK', from: mon, to: mon });
    await looker.refused('POST', `${API}/${c1.id}/approve`, {}, 403);
    await looker.refused('POST', `${API}/${c1.id}/reject/approve`, { reason: 'سبب' }, 403);
    const seen = await looker.call('GET', API);
    assert.deepEqual([seen.canCreate, seen.canDecide], [false, false]);
    await (await eg.as('none', 'custom', ['payroll.view'])).refused('GET', API, undefined, 403);
    await approver.call('POST', `${API}/${c1.id}/approve`, {});
    await approver.call('POST', `${API}/${c1.id}/revoke/approve`, { reason: 'خطأ بالطلب' });
    await approver.refused('POST', API, body, 403);

    const audit = await eg.admin.raw('GET', '/api/payroll/audit-log');
    if (audit.statusCode === 200) assert.ok(!JSON.stringify(audit.json()).includes('"OTHER"'));
  } finally {
    await hr.close();
  }
});
