import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import i18n from '../../i18n/config.js';
import type { PayrollAuditLogEntry } from '../api/payrollApi';
import { auditSentence } from './auditSentence';
import { HR_AUDIT_ACTIONS } from '../../../server/src/services/hr/hrAuditLog.js';

const empty: PayrollAuditLogEntry = { id: '1', action: 'OTHER', createdAt: '2026-11-01T10:00:00Z', userName: null, employeeName: null, employeeCode: null, documentNo: null, currency: null, before: null, after: null, amount: null, days: null, daysBefore: null, daysAfter: null, period: null, date: null, from: null, to: null, effectiveFrom: null, statusCode: null, count: null, missingDays: null, reason: null, exceptionReason: null };
const say = (lang: string, e: Partial<PayrollAuditLogEntry>) => auditSentence({ ...empty, ...e }, i18n.getFixedT(lang, 'salaries') as never);

test('C-071: السطر جملة مفهومة بالعربية والتركية', async () => {
  await i18n.loadLanguages(['ar', 'tr']);
  const wage = { action: 'PAYROLL_EMPLOYEE_WAGE_CHANGED', employeeName: 'أحمد', employeeCode: '7', before: 1000, after: 1200, currency: 'USD', reason: 'زيادة' };
  assert.equal(say('ar', wage), 'تعديل راتب موظف · أحمد (7) · من 1,000 إلى 1,200 USD · السبب: زيادة');
  assert.equal(say('tr', wage), 'Çalışan maaşı değiştirildi · أحمد (7) · 1,000 → 1,200 USD · Neden: زيادة');
  assert.equal(say('ar', { action: 'ATTENDANCE_STATUS_SET', employeeName: 'أحمد', date: '2026-11-25', statusCode: 'SICK' }), 'تسجيل حالة يوم · أحمد · يوم 2026-11-25 · إجازة مرضية');
  assert.equal(say('ar', {}), 'عملية أخرى');
});

test('C-071: كل عملية يكتبها النظام لها ترجمة باللغتين', () => {
  const types = /entityType: '(payroll_run|payroll_employee|payroll_employee_advance|advance_installment|attendance_daily_record|monthly_attendance_review)'/;
  const written = ['payrollRoutes', 'attendanceRoutes', 'leaveBalanceRoutes'].flatMap((f) => {
    const src = readFileSync(`server/src/routes/${f}.ts`, 'utf8');
    return [...src.matchAll(/action: '([A-Z_]+)',\s*(entityType: '[a-z_]+')/g)].filter((m) => types.test(m[2]!)).map((m) => m[1]!)
      .concat([...src.matchAll(/^\s*advanceStep\(.*'([A-Z_]+)'\);/gm)].map((m) => m[1]!));
  });
  assert.ok(written.length >= 25, String(written.length));
  assert.deepEqual(written.filter((a) => !(HR_AUDIT_ACTIONS as readonly string[]).includes(a)), []);
  for (const lang of ['ar', 'tr']) {
    const a = JSON.parse(readFileSync(`src/locales/${lang}/salaries.json`, 'utf8')).auditLog.actions;
    assert.deepEqual([...HR_AUDIT_ACTIONS, 'OTHER'].filter((k) => !a[k]), [], lang);
  }
});
