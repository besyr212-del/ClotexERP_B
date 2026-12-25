import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';

/**
 * (1) تحديث حيّ: بعد كل كتابة ناجحة نبثّ «مواضيع تغيّرت» (بلا بيانات) لكل نوافذ/أجهزة الشركة نفسها عبر SSE؛
 *     كل نافذة تعيد جلب ما تعرضه فقط بطلباتها المعتادة (فتُحترم الصلاحيات وعزل الفرع). الدمج 400ms يمنع العواصف.
 * (2) نسخة الصف: المستند الرئيسي يحمل row_version يرتفع بأي تعديل (trigger بقاعدة البيانات)؛ الحفظ بنسخة قديمة يُرفض بـ409 STALE_DOCUMENT
 *     مع اسم آخر معدِّل ووقته. الفحص الذرّي داخل معاملة الكتابة (assertFreshVersion) فوق قفل الصف.
 */

// ───────────────────────── SSE ─────────────────────────
type LiveClient = { write: (s: string) => void; end: () => void; userId: string; windowId: string; canSee: (topic: string) => boolean };

/** الموضوع → وحدات الصلاحيات التي تكفي إحداها لرؤيته (للحسابات «المخصّصة»). المدير وحسابات الدور يرون الكل. بلا بيانات: اسم الموضوع نفسه معلومة نحجبها عمّن لا يملك العرض. */
const TOPIC_MODULES: Record<string, string[]> = {
  sales: ['sales.invoices', 'sales.returns'], purchases: ['purchases.invoices', 'purchases.receiving', 'purchases.import'], inventory: ['inventory.rolls', 'inventory.transfers', 'inventory.stock_cut', 'inventory.items'],
  reservations: ['inventory.reservations'], orders: ['orders'], customers: ['customers', 'customers.finance', 'customers.balances'], suppliers: ['suppliers', 'suppliers.balances'],
  accounts: ['finance.accounts', 'finance.ledger', 'finance.account_balances', 'finance.gl_reports', 'customers.finance', 'suppliers.balances'],
  treasury: ['treasury.cashboxes', 'treasury.vouchers', 'treasury.checks', 'finance.expenses', 'finance.custody'], hr: ['hr.payroll', 'hr.advances', 'hr.attendance'],
  external: ['external.jobs', 'external.entry', 'external.billing'], production: ['manufacturing.workorders', 'manufacturing.dashboard', 'external.jobs'],
  samples: ['samples', 'directmfg'], pricing: ['sales.invoices', 'purchases.invoices', 'external.billing'],
};
function topicFilter(user: { role?: string; customPerms?: boolean; matrix?: string[] }): (t: string) => boolean {
  if (user.role === 'admin' || !user.customPerms) return () => true;
  const m = new Set(user.matrix ?? []);
  return (t) => { const mods = TOPIC_MODULES[t]; if (!mods) return t === 'notifications'; return mods.some((x) => m.has(`p:${x}.view`)); };
}
const clients = new Map<string, Set<LiveClient>>();
const pending = new Map<string, { topics: Set<string>; source: Set<string> }>();
let seq = 0;
const MAX_STREAMS_PER_USER = 8;
const tickets = new Map<string, { token: string; exp: number }>();

/** ذاكرة قصيرة (single-flight) لاستعلامات تخص الشركة كلها لا المستخدم (مثل عدّاد التسعير بالشريط): عشرات الشاشات المحدَّثة معاً تقرأ نتيجة واحدة. تُبطَل بأي كتابة ناجحة للشركة. معطّلة بالاختبارات. */
const memo = new Map<string, { exp: number; p: Promise<unknown> }>();
export function memoCompany<T>(companyId: string, key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  if (process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS === '1') return fn();
  const k = `${companyId}:${key}`; const hit = memo.get(k);
  if (hit && hit.exp > Date.now()) return hit.p as Promise<T>;
  const p = fn(); memo.set(k, { exp: Date.now() + ttlMs, p }); p.catch(() => memo.delete(k)); return p;
}
export function invalidateCompany(companyId: string) { for (const k of memo.keys()) if (k.startsWith(companyId + ':')) memo.delete(k); }

export function publishChange(companyId: string, topics: string[], sourceWindow?: string | null) {
  if (!topics.length || !clients.get(companyId)?.size) return;
  let p = pending.get(companyId);
  if (!p) {
    p = { topics: new Set(), source: new Set() };
    pending.set(companyId, p);
    setTimeout(() => {
      const cur = pending.get(companyId); pending.delete(companyId);
      if (!cur) return;
      const s = ++seq;
      for (const c of clients.get(companyId) ?? []) {
        const topics = [...cur.topics].filter((t) => c.canSee(t));
        if (!topics.length) continue;
        try { c.write(`event: change\ndata: ${JSON.stringify({ seq: s, topics, sources: [...cur.source], at: Date.now() })}\n\n`); } catch { /* يُنظَّف عند الإغلاق */ }
      }
    }, 400).unref?.();
  }
  for (const t of topics) p.topics.add(t);
  if (sourceWindow) p.source.add(sourceWindow);
}

/** يحوّل مسار كتابة ناجحة إلى المواضيع المتأثرة (ليس بيانات: أسماء وحدات فقط). */
export function topicsForWrite(method: string, url: string): string[] {
  if (method === 'GET' || method === 'OPTIONS' || method === 'HEAD') return [];
  const p = url.split('?')[0];
  const has = (...x: string[]) => x.some((e) => p.startsWith('/api/' + e));
  if (has('live', 'auth', 'chat', 'presence', 'edit-requests', 'entry-drafts', 'ai', 'v1/ai', 'platform', 'system', 'activation')) return [];
  const t = new Set<string>(['notifications']);
  const add = (...x: string[]) => x.forEach((e) => t.add(e));
  if (has('sales-invoices', 'returns', 'customer-discounts')) add('sales', 'inventory', 'customers', 'accounts', 'pricing', 'reservations', 'treasury');
  else if (has('purchase-invoices', 'purchase-receiving', 'purchases')) add('purchases', 'inventory', 'suppliers', 'accounts', 'pricing', 'treasury');
  else if (has('stock-reservations')) add('reservations', 'sales', 'inventory', 'pricing');
  else if (has('customer-orders')) add('orders', 'reservations', 'inventory', 'customers');
  else if (has('samples', 'sample-work', 'direct-mfg')) add('samples', 'orders', 'production', 'inventory');
  else if (has('supplier-external', 'external-jobs', 'external-billing', 'external-job-matching', 'intake-operations', 'intake-dispatch-slips', 'stock-cuts', 'inspection', 'inventory-movements-log', 'manufacturing')) add('external', 'inventory', 'suppliers', 'accounts', 'production', 'pricing');
  else if (has('cashboxes', 'cashbox-transfers', 'vouchers', 'checks', 'check-images', 'expenses', 'custody', 'custody-settlements', 'partner-accounts', 'exchange-rates', 'finance')) add('treasury', 'accounts', 'customers', 'suppliers');
  else if (has('payroll', 'attendance')) add('hr', 'treasury', 'accounts');
  else if (has('inventory', 'warehouses', 'warehouse-locations', 'warehouse-zones', 'stocktake', 'fabric', 'yarn', 'labels', 'cartela', 'cartela-custody')) add('inventory');
  else if (has('customers', 'party-logs')) add('customers', 'accounts');
  else if (has('suppliers')) add('suppliers', 'accounts');
  else if (has('accounts-tree', 'accounting-reports', 'accounting-period-lock', 'financial-audit', 'reports')) add('accounts');
  else add('misc');
  return [...t];
}

// ───────────────────────── row_version ─────────────────────────
const VERSIONED: Array<{ prefix: string; table: string }> = [
  { prefix: '/api/sales-invoices/', table: 'sales_invoices' },
  { prefix: '/api/purchase-invoices/', table: 'purchase_invoices' },
  { prefix: '/api/stock-reservations/', table: 'stock_reservations' },
  { prefix: '/api/external-jobs/', table: 'external_jobs' },
  { prefix: '/api/supplier-external/', table: 'external_jobs' },
  { prefix: '/api/returns/', table: 'return_invoices' },
  { prefix: '/api/vouchers/', table: 'vouchers' },
  { prefix: '/api/checks/', table: 'checks' },
  { prefix: '/api/expenses/', table: 'operating_expenses' },
  { prefix: '/api/customers/', table: 'customers' },
  { prefix: '/api/suppliers/', table: 'suppliers' },
  { prefix: '/api/customer-orders/', table: 'customer_orders' },
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function versionedTarget(url: string): { table: string; id: string } | null {
  const p = url.split('?')[0];
  for (const v of VERSIONED) if (p.startsWith(v.prefix)) { const id = p.slice(v.prefix.length).split('/').find((s) => UUID.test(s)); if (id) return { table: v.table, id }; }
  return null;
}

const ctx = new AsyncLocalStorage<{ table: string | null; id: string | null; expected: number | null; verified?: boolean; stale?: { message: string; info: unknown } }>();

/** النسخة التي رآها العميل لهذا الصف (للتعبيرات الشرطية ذات الجملة الواحدة UPDATE ... WHERE row_version=...). */
export function expectedVersionFor(table: string, id: string): number | null {
  const st = ctx.getStore(); return st && st.table === table && st.id === id ? st.expected : null;
}

/** يُستدعى داخل معاملة الكتابة (بعد قفل الصف أو قبله): يرفض إن كانت نسخة المستند أحدث مما رآه المستخدم. */
export async function assertFreshVersion(db: Pick<PoolClient, 'query'>, table: string, companyId: string, id: string, rowVersion?: number | null, lock = false): Promise<void> {
  const st = ctx.getStore();
  if (!st || st.expected == null || st.verified || st.table !== table || st.id !== id) return;
  let current = rowVersion;
  if (current == null) {
    const r = await db.query<{ row_version: number }>(`SELECT row_version FROM ${table} WHERE company_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`, [companyId, id]);
    current = r.rows[0]?.row_version;
  }
  if (current == null || current === st.expected) { st.verified = true; return; }
  const who = await db.query<{ name: string | null; at: string | null }>(
    `SELECT COALESCE(u.full_name,u.username) AS name, t.last_modified_at::text AS at FROM ${table} t LEFT JOIN users u ON u.id=t.last_modified_by WHERE t.company_id=$1 AND t.id=$2`, [companyId, id]);
  const name = who.rows[0]?.name ?? null; const at = who.rows[0]?.at ?? null;
  const when = at ? new Date(at).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'short' }) : null;
  const message = `عُدّل هذا المستند من ${name ? `الموظف «${name}»` : 'مستخدم آخر'}${when ? ` في ${when}` : ''} بعد أن فتحته؛ لم يُحفظ تعديلك. حدّث الشاشة ثم راجع تعديلاتك (ما أدخلته ما زال أمامك).`;
  const info = { currentVersion: current, expectedVersion: st.expected, lastEditor: name, lastEditedAt: at };
  st.stale = { message, info }; // تضمن onSend أن يبقى الرد 409 حتى لو حوّل معالج المسار الخطأ إلى 500
  throw Object.assign(new Error(message), { code: 'STALE_DOCUMENT', statusCode: 409, stale: info });
}

// ───────────────────────── تسجيل الخطاطيف والمسار ─────────────────────────
export function registerRealtime(app: FastifyInstance) {
  // إيقاف الخادم بسلاسة: إنهاء كل اتصالات البث (المتصفحات تعيد الاتصال تلقائياً وتجلب ما فاتها)
  app.addHook('onClose', async () => { for (const set of clients.values()) for (const c of set) c.end(); clients.clear(); });
  // النسخة التي رآها العميل (ترويسة X-Expected-Version) تُحمَل لطبقة الخدمات عبر AsyncLocalStorage
  app.addHook('onRequest', (request, _reply, done) => {
    const t = request.method === 'GET' ? null : versionedTarget(request.url);
    const raw = request.headers['x-expected-version'];
    const expected = t && typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
    ctx.run({ table: t?.table ?? null, id: t?.id ?? null, expected }, done); // run (لا enterWith): يبقى السياق حتى نهاية المعالج
  });

  // بعد كل كتابة ناجحة: وسم آخر معدِّل + نسخة الصف في الترويسة + بثّ التغيير
  app.addHook('onSend', async (request, reply, payload) => {
    const stale = ctx.getStore()?.stale;
    if (stale && reply.statusCode >= 400 && reply.statusCode !== 409) {
      reply.code(409).header('content-type', 'application/json; charset=utf-8');
      payload = JSON.stringify({ ok: false, message: stale.message, code: 'STALE_DOCUMENT', stale: stale.info });
    }
    try {
      const user = request.user;
      if (!user) return payload;
      const target = versionedTarget(request.url);
      if (target && reply.statusCode < 300) {
        const pool = getPool();
        if (request.method !== 'GET') {
          const c = await pool.connect();
          try {
            await c.query('BEGIN'); await c.query(`SET LOCAL clotex.skip_bump = 'on'`);
            await c.query(`UPDATE ${target.table} SET last_modified_by=$3, last_modified_at=now() WHERE company_id=$1 AND id=$2`, [user.companyId, target.id, user.sub]);
            await c.query(`SET LOCAL clotex.skip_bump = 'off'`); // لا يتسرّب خارج هذه المعاملة
            await c.query('COMMIT');
          } catch { await c.query('ROLLBACK').catch(() => undefined); } finally { c.release(); }
        }
        const v = await pool.query<{ row_version: number }>(`SELECT row_version FROM ${target.table} WHERE company_id=$1 AND id=$2`, [user.companyId, target.id]);
        if (v.rows[0]) reply.header('x-row-version', String(v.rows[0].row_version));
      }
      if (request.method !== 'GET' && reply.statusCode < 300) {
        invalidateCompany(user.companyId);
        const w = request.headers['x-window-id'];
        publishChange(user.companyId, topicsForWrite(request.method, request.url), typeof w === 'string' ? w : null);
      }
    } catch { /* لا يُعطّل الرد */ }
    return payload;
  });

  // تذكرة قصيرة العمر وأحادية الاستعمال بدل وضع التوكن في عنوان الاتصال (كي لا يظهر بسجلات الوسيط)
  app.post('/api/live/ticket', { preHandler: authenticateRequest }, async (req, reply) => {
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const ticket = randomBytes(24).toString('hex');
    tickets.set(ticket, { token: bearer, exp: Date.now() + 30_000 });
    for (const [k, v] of tickets) if (v.exp < Date.now()) tickets.delete(k);
    return reply.send({ ok: true, data: { ticket } });
  });

  app.get('/api/live/stream', async (req, reply) => {
    const q = req.query as { ticket?: string; w?: string };
    const tk = q.ticket ? tickets.get(q.ticket) : undefined;
    if (q.ticket) tickets.delete(q.ticket);
    if (tk && tk.exp > Date.now() && !req.headers.authorization) req.headers.authorization = `Bearer ${tk.token}`;
    await authenticateRequest(req, reply);
    if (reply.sent) return reply;
    const user = req.user!;
    const set = clients.get(user.companyId) ?? new Set<LiveClient>();
    clients.set(user.companyId, set);
    if ([...set].filter((c) => c.userId === user.sub).length >= MAX_STREAMS_PER_USER) {
      return reply.status(429).send({ ok: false, message: 'عدد النوافذ المفتوحة للتحديث الحيّ تجاوز الحد', code: 'TOO_MANY_STREAMS' });
    }
    reply.hijack();
    const raw = reply.raw;
    const origin = req.headers.origin;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no',
      ...(origin ? { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}),
    });
    raw.write(`retry: 5000\nevent: hello\ndata: {"ok":true}\n\n`);
    const client: LiveClient = { write: (s) => raw.write(s), end: () => { try { raw.end(); } catch { /* */ } }, userId: user.sub, windowId: q.w ?? '', canSee: topicFilter(user as never) };
    set.add(client);
    const hb = setInterval(() => { try { raw.write(': ping\n\n'); } catch { /* */ } }, 25_000);
    raw.on('close', () => { clearInterval(hb); set.delete(client); if (!set.size) clients.delete(user.companyId); });
    return reply;
  });
}

/** للمراقبة والاختبارات: عدد اتصالات البث المفتوحة حالياً. */
export function liveClientCount(): number { let n = 0; for (const s of clients.values()) n += s.size; return n; }
