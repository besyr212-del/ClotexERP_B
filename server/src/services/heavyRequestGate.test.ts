import assert from 'node:assert/strict';
import { test } from 'node:test';

// الإعداد قبل استيراد الوحدة (الثوابت تُقرأ عند التحميل)
process.env.HEAVY_GATE_FORCE = '1'; process.env.HEAVY_MAX = '3'; process.env.HEAVY_MAX_WAIT_MS = '1200';

test('heavy gate: caps concurrency, queues the rest, rejects clearly on timeout, never touches daily routes', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerHeavyGate, heavyStats } = await import('./heavyRequestGate.js');
  const app = Fastify();
  registerHeavyGate(app);
  let cur = 0, peak = 0;
  app.get('/api/reports/slow', async () => { cur++; peak = Math.max(peak, cur); await new Promise((r) => setTimeout(r, 500)); cur--; return { ok: true }; });
  app.get('/api/sales-invoices', async () => ({ ok: true, daily: true }));
  app.post('/api/reports/slow', async () => ({ ok: true })); // الكتابة لا تدخل البوابة
  app.get('/api/party-logs/customers/export', async () => { await new Promise((r) => setTimeout(r, 400)); return { ok: true }; });
  app.get('/api/customers/c1/statement', async () => ({ ok: true }));
  await app.ready();
  // 12 كشفاً ثقيلاً معاً + عمل يومي أثناء ذلك
  const heavy = Array.from({ length: 12 }, () => app.inject({ method: 'GET', url: '/api/reports/slow' }));
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  const daily = await Promise.all(Array.from({ length: 20 }, () => app.inject({ method: 'GET', url: '/api/sales-invoices' })));
  const dailyMs = Date.now() - t0;
  assert.ok(daily.every((r) => r.statusCode === 200), 'العمل اليومي لا يُحجب');
  assert.ok(dailyMs < 300, `العمل اليومي بلا انتظار (${dailyMs}ms) رغم الطلبات الثقيلة`);
  assert.equal((await app.inject({ method: 'POST', url: '/api/reports/slow' })).statusCode, 200);
  const res = await Promise.all(heavy);
  assert.ok(peak <= 3, `التزامن الأقصى ${peak} ≤ 3`);
  const ok = res.filter((r) => r.statusCode === 200), busy = res.filter((r) => r.statusCode === 503);
  // 12 طلباً × 500ms بسعة 3 = 4 دفعات = 2s > مهلة الانتظار 1.2s: الأخيرة تُرفض برسالة واضحة، والباقي ينجح
  assert.equal(ok.length + busy.length, 12);
  assert.ok(ok.length >= 6 && busy.length >= 1, `نجح ${ok.length} ورُفض ${busy.length}`);
  for (const b of busy) { const j = b.json(); assert.equal(j.code, 'BUSY'); assert.match(j.message, /مشغول/); assert.equal(b.headers['retry-after'], '5'); }
  assert.ok(ok.some((r) => Number(r.headers['x-queue-wait-ms']) > 300), 'ترويسة مدة الانتظار تظهر لمن انتظر');
  const st = heavyStats();
  assert.equal(st.max, 3); assert.equal(st.active, 0); assert.equal(st.queued, 0, 'لا تسريب أذونات');
  assert.equal(st.rejected, busy.length); assert.ok(st.queuedEver >= 6 && st.maxQueueLength >= 5 && st.maxObservedWaitMs > 300);
  // بعد الانتهاء: الإعادة تنجح فوراً (لا حالة عالقة)
  assert.equal((await app.inject({ method: 'GET', url: '/api/reports/slow' })).statusCode, 200);

  // تصدير سجل الأطراف لا يحجز كامل البوابة أمام كشوف الحساب (MAX=3 => MAX_PARTY_EXPORT=2، يبقى 1 لكشف الحساب)
  const exportsFlood = Array.from({ length: 4 }, () => app.inject({ method: 'GET', url: '/api/party-logs/customers/export' }));
  await new Promise((r) => setTimeout(r, 50));
  const tStmt = Date.now();
  const stmtRes = await app.inject({ method: 'GET', url: '/api/customers/c1/statement' });
  const stmtMs = Date.now() - tStmt;
  assert.equal(stmtRes.statusCode, 200);
  assert.ok(stmtMs < 150, `كشف الحساب لا ينتظر طابور التصدير (${stmtMs}ms)`);
  await Promise.all(exportsFlood);

  await app.close();
});
