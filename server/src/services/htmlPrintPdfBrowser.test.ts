import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import i18n from '../../../src/i18n/config';
import { serverErrorText } from '../../../src/lib/serverTextTr';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { documentPdfRoutes } from '../routes/documentPdfRoutes.js';
import { PDF_BROWSER_UNAVAILABLE, findChromiumExecutable, isSnapChromiumExecutable } from './htmlPrintPdfService.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-browser-'));
const file = (name: string, text: string) => { const p = path.join(dir, name); fs.writeFileSync(p, text, { mode: 0o755 }); return p; };

test('C-038 متصفح الطباعة', async (t) => {
  const envBefore = process.env.PUPPETEER_EXECUTABLE_PATH;
  t.after(() => {
    if (envBefore === undefined) delete process.env.PUPPETEER_EXECUTABLE_PATH; else process.env.PUPPETEER_EXECUTABLE_PATH = envBefore;
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  });

  await t.test('ملف متصفح بحجم 300 ميغابايت لا يُقرأ كاملاً', () => {
    const big = file('chrome', '');
    fs.truncateSync(big, 300 * 1024 * 1024);
    const peak = process.resourceUsage().maxRSS;
    assert.equal(isSnapChromiumExecutable(big), false);
    const grownMb = (process.resourceUsage().maxRSS - peak) / 1024;
    assert.ok(grownMb < 30, `ارتفعت الذاكرة ${grownMb.toFixed(0)} ميغابايت`);
  });

  await t.test('سكربت snap مرفوض، وسكربت Chrome العادي مقبول', () => {
    const snap = file('chromium-browser', '#!/bin/sh\nexec /snap/bin/chromium "$@"\n');
    const chrome = file('google-chrome', '#!/bin/bash\nexec -a "$0" "$HERE/chrome" "$@"\n');
    assert.equal(isSnapChromiumExecutable(snap), true);
    process.env.PUPPETEER_EXECUTABLE_PATH = snap;
    assert.notEqual(findChromiumExecutable(), snap);
    process.env.PUPPETEER_EXECUTABLE_PATH = chrome;
    assert.equal(findChromiumExecutable(), chrome);
  });

  await t.test('متصفح لا يعمل: 503 برسالة مفهومة، والخادم يكمل', async () => {
    process.env.PUPPETEER_EXECUTABLE_PATH = file('broken', '#!/bin/sh\nexit 1\n');
    const user = { is_active: true, full_name: 'u', company_id: 'c', is_platform_admin: false, role: 'admin', perm_mode: 'ROLE', blocked_at: null, deleted_at: null };
    setPoolOverrideForTests({ query: async () => ({ rows: [user], rowCount: 1 }) });
    t.after(() => setPoolOverrideForTests(null as never));
    const app = Fastify();
    await app.register(documentPdfRoutes, { prefix: '/api/documents' });
    const headers = { authorization: `Bearer ${signAuthToken({ sub: 'u', companyId: 'c', username: 'u', role: 'admin', permissions: [], isPlatformAdmin: false })}` };
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/documents/render', headers, payload: { html: '<p>x</p>' } });
      assert.equal(r.statusCode, 503, r.body);
      assert.equal(r.json().message, PDF_BROWSER_UNAVAILABLE);
    }
    await app.close();
    await i18n.changeLanguage('tr');
    assert.doesNotMatch(serverErrorText(PDF_BROWSER_UNAVAILABLE), /[\u0600-\u06FF]/);
    await i18n.changeLanguage('ar');
  });
});
