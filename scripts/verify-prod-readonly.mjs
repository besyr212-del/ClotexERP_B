#!/usr/bin/env node
/**
 * verify-prod-readonly.mjs
 *
 * سكربت موحّد وثابت للقراءة فقط للتحقق من سلامة قاعدة البيانات والخدمات
 * قبل النشر وبعده دون أي كتابة أو تعديل على بيانات الإنتاج.
 *
 * الاستخدام:
 *   node scripts/verify-prod-readonly.mjs --snapshot /tmp/pre.json
 *   node scripts/verify-prod-readonly.mjs --compare /tmp/pre.json [--out /tmp/post.json]
 *   node scripts/verify-prod-readonly.mjs --print-only
 *
 * خيارات إضافية:
 *   --api-url <url>          فحص /api/health واستجابة 401 لمسارات محمية (اختياري)
 *   --release-dir <path>     فحص الرمز الرمزي للإصدار الحالي وعدد الإصدارات (اختياري)
 *   --migrations-dir <path>  مقارنة ملفات الترحيل بجدول schema_migrations (اختياري)
 *   --allow-git-path         السماح بكتابة اللقطة داخل مسار مستودع (غير مستحسن)
 *
 * يعتمد على متغير البيئة DATABASE_URL ولا يطبعه أو يطبع أي سر مطلقاً.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const DEFAULT_PROTECTED_ENDPOINTS = [
  { method: 'GET', path: '/api/inventory/taxonomy/import-audit/items', expect: 401 },
  { method: 'POST', path: '/api/inventory/taxonomy/import-audit/batch-preview', expect: 401 },
  { method: 'POST', path: '/api/inventory/taxonomy/import-audit/batch-apply', expect: 401 },
  { method: 'GET', path: '/api/cartela/stock-reconcile-summary', expect: 401 },
  { method: 'GET', path: '/api/inventory/rolls', expect: 401 },
  { method: 'POST', path: '/api/inventory/rolls/bulk-status', expect: 401 },
];

function parseArgs(argv) {
  const args = {
    snapshot: null,
    compare: null,
    out: null,
    apiUrl: null,
    releaseDir: null,
    migrationsDir: null,
    allowGitPath: false,
    printOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--snapshot') args.snapshot = argv[++i];
    else if (a === '--compare') args.compare = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--api-url') args.apiUrl = argv[++i];
    else if (a === '--release-dir') args.releaseDir = argv[++i];
    else if (a === '--migrations-dir') args.migrationsDir = argv[++i];
    else if (a === '--allow-git-path') args.allowGitPath = true;
    else if (a === '--print-only') args.printOnly = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/verify-prod-readonly.mjs [--snapshot file | --compare before.json [--out after.json]] [--api-url url] [--release-dir path] [--migrations-dir path]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!args.snapshot && !args.compare) args.printOnly = true;
  return args;
}

function assertSafeOutputPath(filePath, allowGitPath) {
  if (!filePath || allowGitPath) return;
  const resolved = path.resolve(filePath);
  const cwd = process.cwd();
  if (resolved.startsWith(cwd + path.sep) && fs.existsSync(path.join(cwd, '.git'))) {
    throw new Error(`Refusing to write snapshot inside a git repository (${filePath}). Use /tmp or pass --allow-git-path.`);
  }
}

function readEnvUrl() {
  const direct = process.env.DATABASE_URL;
  if (direct && direct.trim()) return direct.trim();
  const candidates = [
    path.resolve(process.cwd(), 'server/.env'),
    path.resolve(process.cwd(), '.env'),
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    const raw = fs.readFileSync(p, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*DATABASE_URL\s*=\s*(.+?)\s*$/);
      if (m) {
        return m[1].replace(/^['"]|['"]$/g, '');
      }
    }
  }
  throw new Error('DATABASE_URL is not set (and not found in server/.env or .env).');
}

function sanitizeError(err) {
  const msg = err?.message || String(err);
  return msg
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/password\s*=\s*[^\s&'"]+/gi, 'password=[REDACTED]');
}

async function checkReleaseDir(releaseDir) {
  if (!releaseDir) return null;
  const currentLink = path.join(releaseDir, 'current');
  const releasesRoot = path.join(releaseDir, 'releases');
  const out = { currentTarget: null, releasesCount: null, latestBundle: null };
  try {
    if (fs.existsSync(currentLink)) {
      out.currentTarget = fs.realpathSync(currentLink);
      const assetsDir = path.join(out.currentTarget, 'assets');
      if (fs.existsSync(assetsDir)) {
        const idx = fs.readdirSync(assetsDir).find((f) => /^index-.*\.js$/.test(f));
        out.latestBundle = idx || null;
      }
    }
    if (fs.existsSync(releasesRoot)) {
      out.releasesCount = fs.readdirSync(releasesRoot).filter((n) => !n.startsWith('.')).length;
    }
  } catch (e) {
    out.error = sanitizeError(e);
  }
  return out;
}

async function checkApi(apiUrl) {
  if (!apiUrl) return null;
  const base = apiUrl.replace(/\/+$/, '');
  const result = { rootStatus: null, health: null, protectedEndpoints: [] };
  try {
    const r = await fetch(`${base}/`, { redirect: 'manual' });
    result.rootStatus = r.status;
  } catch (e) {
    result.rootError = sanitizeError(e);
  }
  try {
    const h = await fetch(`${base}/api/health`);
    const body = await h.json().catch(() => null);
    result.health = {
      status: h.status,
      ok: Boolean(body?.ok),
      database: body?.database || null,
    };
  } catch (e) {
    result.healthError = sanitizeError(e);
  }
  for (const ep of DEFAULT_PROTECTED_ENDPOINTS) {
    try {
      const opts = { method: ep.method };
      if (ep.method === 'POST') {
        opts.headers = { 'Content-Type': 'application/json' };
        opts.body = '{}';
      }
      const res = await fetch(`${base}${ep.path}`, opts);
      result.protectedEndpoints.push({
        method: ep.method,
        path: ep.path,
        status: res.status,
        expected: ep.expect,
        ok: res.status === ep.expect,
      });
    } catch (e) {
      result.protectedEndpoints.push({
        method: ep.method,
        path: ep.path,
        status: null,
        expected: ep.expect,
        ok: false,
        error: sanitizeError(e),
      });
    }
  }
  return result;
}

async function collectDbSnapshot(pool, migrationsDir) {
  // Verify read-only session explicitly before touching any table
  const ro = await pool.query('SHOW transaction_read_only');
  const roVal = String(ro.rows[0]?.transaction_read_only || '').toLowerCase();
  if (roVal !== 'on') {
    throw new Error(`SAFETY ABORT: expected transaction_read_only=on, got '${roVal}'`);
  }

  const [
    companiesRes,
    jeByCompanyRes,
    tbByCompanyCurrencyRes,
    rollsByCompanyStatusRes,
    reservationsByCompanyStatusRes,
    countsRes,
    sharedColorsByCompanyRes,
    hashesRes,
    timestampsRes,
    migrationsRes,
  ] = await Promise.all([
    pool.query(`SELECT id, code, name, base_currency_code, is_active FROM companies ORDER BY name, id`),
    pool.query(`
      SELECT je.company_id, c.name AS company_name, COUNT(*)::int AS entries_count
        FROM journal_entries je
        JOIN companies c ON c.id = je.company_id
       GROUP BY je.company_id, c.name
       ORDER BY c.name, je.company_id
    `),
    pool.query(`
      SELECT jl.company_id,
             c.name AS company_name,
             COALESCE(NULLIF(btrim(jl.currency_code), ''), 'UNKNOWN') AS currency_code,
             COUNT(*)::int AS lines_count,
             COALESCE(ROUND(SUM(COALESCE(jl.debit, 0)), 4), 0)::text AS total_debit,
             COALESCE(ROUND(SUM(COALESCE(jl.credit, 0)), 4), 0)::text AS total_credit,
             COALESCE(ROUND(SUM(COALESCE(jl.debit, 0)) - SUM(COALESCE(jl.credit, 0)), 4), 0)::text AS diff
        FROM journal_lines jl
        JOIN companies c ON c.id = jl.company_id
       GROUP BY jl.company_id, c.name, COALESCE(NULLIF(btrim(jl.currency_code), ''), 'UNKNOWN')
       ORDER BY c.name, currency_code
    `),
    pool.query(`
      SELECT fr.company_id,
             c.name AS company_name,
             COALESCE(fr.status, 'NULL') AS status,
             COALESCE(fr.entry_basis, 'NULL') AS entry_basis,
             COUNT(*)::int AS rolls_count,
             COALESCE(ROUND(SUM(COALESCE(fr.length_m, 0)), 3), 0)::text AS total_meters,
             COALESCE(ROUND(SUM(CASE WHEN fr.entry_basis = 'WEIGHT' THEN COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0) ELSE 0 END), 3), 0)::text AS total_weight_kg
        FROM fabric_rolls fr
        JOIN companies c ON c.id = fr.company_id
       GROUP BY fr.company_id, c.name, COALESCE(fr.status, 'NULL'), COALESCE(fr.entry_basis, 'NULL')
       ORDER BY c.name, status, entry_basis
    `),
    pool.query(`
      SELECT sr.company_id,
             c.name AS company_name,
             COALESCE(sr.status, 'NULL') AS status,
             COUNT(*)::int AS reservations_count
        FROM stock_reservations sr
        JOIN companies c ON c.id = sr.company_id
       GROUP BY sr.company_id, c.name, COALESCE(sr.status, 'NULL')
       ORDER BY c.name, status
    `),
    pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM fabric_items) AS items_total,
        (SELECT COUNT(*)::int FROM fabric_items WHERE is_active = true) AS items_active,
        (SELECT COUNT(*)::int FROM fabric_colors) AS colors_total,
        (SELECT COUNT(*)::int FROM fabric_colors WHERE is_active = true) AS colors_active,
        (SELECT COUNT(*)::int FROM fabric_categories) AS categories_total,
        (SELECT COUNT(*)::int FROM fabric_categories WHERE is_active = true) AS categories_active,
        (SELECT COUNT(*)::int FROM cartela_labels) AS cartelas_total,
        (SELECT COUNT(*)::int FROM cartela_label_colors) AS cartela_colors_total,
        (SELECT COUNT(*)::int FROM fabric_rolls) AS rolls_total,
        (SELECT COUNT(*)::int FROM fabric_rolls WHERE status = 'INACTIVE') AS rolls_inactive,
        (SELECT COUNT(*)::int FROM fabric_rolls WHERE status = 'RESERVED') AS rolls_reserved,
        (SELECT COUNT(*)::int FROM inventory_movements) AS inventory_movements_total,
        (SELECT COUNT(*)::int FROM journal_entries) AS journal_entries_total,
        (SELECT COUNT(*)::int FROM audit_logs) AS audit_logs_total
    `),
    pool.query(`
      SELECT c.id AS company_id, c.name AS company_name, COALESCE(s.cnt, 0)::int AS distinct_shared_colors
        FROM companies c
        LEFT JOIN (
          SELECT company_id, COUNT(*)::int AS cnt
            FROM (
              SELECT company_id, color_id
                FROM fabric_rolls
               WHERE color_id IS NOT NULL
               GROUP BY company_id, color_id
              HAVING COUNT(DISTINCT item_id) > 1
            ) x
           GROUP BY company_id
        ) s ON s.company_id = c.id
       ORDER BY c.name, c.id
    `),
    pool.query(`
      SELECT
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(barcode, ''), ',' ORDER BY id), '')) FROM fabric_rolls) AS rolls_barcodes_md5,
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(barcode, '') || ':' || COALESCE(item_id::text, '') || ':' || COALESCE(color_id::text, '') || ':' || COALESCE(status, '') || ':' || COALESCE(length_m::text, '') || ':' || COALESCE(actual_weight_kg::text, ''), ',' ORDER BY id), '')) FROM fabric_rolls) AS rolls_core_md5,
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(barcode_code, ''), ',' ORDER BY id), '')) FROM cartela_labels) AS cartela_barcodes_md5,
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(barcode_code, ''), ',' ORDER BY id), '')) FROM cartela_label_colors) AS cartela_color_barcodes_md5,
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(internal_code, '') || ':' || COALESCE(supplier_code, '') || ':' || COALESCE(design_code, '') || ':' || COALESCE(design_no, '') || ':' || COALESCE(fabric_stage, ''), ',' ORDER BY id), '')) FROM fabric_items) AS item_codes_md5,
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(color_code, '') || ':' || COALESCE(supplier_color_code, '') || ':' || COALESCE(name_ar, '') || ':' || is_active::text, ',' ORDER BY id), '')) FROM fabric_colors) AS colors_core_md5,
        (SELECT md5(COALESCE(string_agg(id::text || ':' || COALESCE(parent_id::text, '') || ':' || COALESCE(code, '') || ':' || COALESCE(name, '') || ':' || COALESCE(fabric_stage, '') || ':' || is_active::text, ',' ORDER BY id), '')) FROM fabric_categories) AS categories_core_md5
    `),
    pool.query(`
      SELECT
        (SELECT MAX(updated_at) FROM fabric_rolls) AS rolls_max_updated_at,
        (SELECT MAX(updated_at) FROM fabric_items) AS items_max_updated_at,
        (SELECT MAX(updated_at) FROM fabric_colors) AS colors_max_updated_at,
        (SELECT MAX(updated_at) FROM fabric_categories) AS categories_max_updated_at,
        (SELECT MAX(updated_at) FROM cartela_labels) AS cartelas_max_updated_at,
        (SELECT MAX(updated_at) FROM cartela_label_colors) AS cartela_colors_max_updated_at,
        (SELECT MAX(created_at) FROM inventory_movements) AS movements_max_created_at,
        (SELECT MAX(created_at) FROM journal_entries) AS journal_entries_max_created_at,
        (SELECT MAX(created_at) FROM audit_logs) AS audit_logs_max_created_at
    `),
    pool.query(`SELECT filename FROM schema_migrations ORDER BY filename`),
  ]);

  const appliedFiles = migrationsRes.rows.map((r) => r.filename);
  const draft306307 = appliedFiles.filter((f) => /^(306|307)[_.-]/.test(f));
  let pendingFiles = null;
  if (migrationsDir && fs.existsSync(migrationsDir)) {
    const dirFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    const appliedSet = new Set(appliedFiles);
    pendingFiles = dirFiles.filter((f) => !appliedSet.has(f));
  }

  return {
    transactionReadOnly: roVal,
    companies: companiesRes.rows,
    journalEntriesByCompany: jeByCompanyRes.rows,
    trialBalanceByCompanyCurrency: tbByCompanyCurrencyRes.rows,
    rollsByCompanyStatus: rollsByCompanyStatusRes.rows,
    reservationsByCompanyStatus: reservationsByCompanyStatusRes.rows,
    counts: countsRes.rows[0],
    sharedColorsByCompany: sharedColorsByCompanyRes.rows,
    hashes: hashesRes.rows[0],
    timestamps: normalizeTimestampMap(timestampsRes.rows[0]),
    migrations: {
      count: appliedFiles.length,
      last5: appliedFiles.slice(-5),
      draft306307Applied: draft306307,
      pendingFiles,
      appliedAll: appliedFiles,
    },
  };
}

function normalizeTimestamp(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const raw = String(v).trim();
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? raw : parsed.toISOString();
}

function normalizeTimestampMap(tsMap) {
  const out = {};
  for (const [k, v] of Object.entries(tsMap || {})) {
    out[k] = normalizeTimestamp(v);
  }
  return out;
}

function indexBy(rows, keyFn) {
  const m = new Map();
  for (const r of rows || []) m.set(keyFn(r), r);
  return m;
}

function compareSnapshots(before, after) {
  const critical = [];
  const natural = [];
  const info = [];

  // 1) Trial balance per company & currency MUST be 0.0000
  for (const row of after.db.trialBalanceByCompanyCurrency) {
    const diff = Number(row.diff);
    if (Math.abs(diff) > 0.0001) {
      critical.push(`IMBALANCE: ${row.company_name} [${row.currency_code}] diff=${row.diff} (debit=${row.total_debit}, credit=${row.total_credit})`);
    }
  }

  // 2) Draft migrations 306/307 guard
  if (after.db.migrations.draft306307Applied.length > 0) {
    critical.push(`FORBIDDEN MIGRATIONS APPLIED: ${after.db.migrations.draft306307Applied.join(', ')}`);
  }
  const beforeMigSet = new Set(before.db.migrations.appliedAll || []);
  const newMigs = (after.db.migrations.appliedAll || []).filter((f) => !beforeMigSet.has(f));
  if (newMigs.length > 0) {
    info.push(`NEW MIGRATIONS APPLIED (${newMigs.length}): ${newMigs.join(', ')}`);
  }

  // 3) Check natural activity window via normalized ISO timestamps
  const tsChanged = [];
  for (const [k, vAfter] of Object.entries(after.db.timestamps || {})) {
    const normAfter = normalizeTimestamp(vAfter);
    const normBefore = normalizeTimestamp(before.db.timestamps?.[k] ?? null);
    if (normAfter !== normBefore) {
      tsChanged.push({ key: k, before: normBefore, after: normAfter });
    }
  }
  const hasOperationalActivity = tsChanged.some((t) =>
    ['movements_max_created_at', 'journal_entries_max_created_at', 'rolls_max_updated_at', 'audit_logs_max_created_at'].includes(t.key)
  );
  if (tsChanged.length > 0) {
    natural.push(`Timestamps advanced during window (${tsChanged.map((t) => t.key).join(', ')}) — review deltas below to confirm expected live branch operations.`);
  }

  // 4) Hash comparisons (strict for barcodes, item codes, colors, categories)
  const hashChecks = [
    { key: 'rolls_barcodes_md5', label: 'Roll barcodes MD5', strict: true },
    { key: 'cartela_barcodes_md5', label: 'Cartela header barcodes MD5', strict: true },
    { key: 'cartela_color_barcodes_md5', label: 'Cartela color barcodes MD5', strict: true },
    { key: 'item_codes_md5', label: 'Item codes/stages MD5', strict: true },
    { key: 'colors_core_md5', label: 'Colors core MD5', strict: false },
    { key: 'categories_core_md5', label: 'Categories tree MD5', strict: false },
    { key: 'rolls_core_md5', label: 'Rolls core state MD5', strict: false },
  ];
  for (const hc of hashChecks) {
    const bVal = before.db.hashes?.[hc.key];
    const aVal = after.db.hashes?.[hc.key];
    if (bVal !== aVal) {
      if (hc.strict && !hasOperationalActivity) {
        critical.push(`HASH CHANGED (no new activity timestamps): ${hc.label} (${bVal} -> ${aVal})`);
      } else if (hc.strict) {
        natural.push(`HASH CHANGED WITH LIVE ACTIVITY: ${hc.label} (${bVal} -> ${aVal}) — verify no unintended rewrite.`);
      } else if (!hasOperationalActivity) {
        critical.push(`STATE HASH CHANGED (no new activity timestamps): ${hc.label}`);
      } else {
        natural.push(`State hash changed alongside live timestamps: ${hc.label}`);
      }
    }
  }

  // 5) Global counts deltas
  for (const [k, aVal] of Object.entries(after.db.counts || {})) {
    const bVal = before.db.counts?.[k];
    if (bVal !== aVal) {
      const msg = `COUNT ${k}: ${bVal} -> ${aVal} (delta ${aVal - bVal >= 0 ? '+' : ''}${aVal - bVal})`;
      if (hasOperationalActivity && aVal >= bVal) natural.push(msg);
      else if (aVal < bVal) critical.push(`DECREASED ${msg}`);
      else natural.push(msg);
    }
  }

  // 6) Per-company journal entries deltas
  const jeB = indexBy(before.db.journalEntriesByCompany, (r) => r.company_id);
  const jeA = indexBy(after.db.journalEntriesByCompany, (r) => r.company_id);
  for (const [cid, rowA] of jeA) {
    const cB = jeB.get(cid)?.entries_count ?? 0;
    if (cB !== rowA.entries_count) {
      const msg = `JE ${rowA.company_name}: ${cB} -> ${rowA.entries_count}`;
      if (rowA.entries_count < cB) critical.push(`DECREASED ${msg}`);
      else natural.push(msg);
    }
  }

  // 7) Per-company & status rolls deltas
  const rKey = (r) => `${r.company_id}|${r.status}|${r.entry_basis}`;
  const rB = indexBy(before.db.rollsByCompanyStatus, rKey);
  const rA = indexBy(after.db.rollsByCompanyStatus, rKey);
  const allRollKeys = new Set([...rB.keys(), ...rA.keys()]);
  for (const k of allRollKeys) {
    const b = rB.get(k);
    const a = rA.get(k);
    if (!b || !a || b.rolls_count !== a.rolls_count || b.total_meters !== a.total_meters || b.total_weight_kg !== a.total_weight_kg) {
      const name = (a || b).company_name;
      const st = (a || b).status;
      const basis = (a || b).entry_basis;
      const msg = `ROLLS ${name} [${st}/${basis}]: count ${b?.rolls_count ?? 0}->${a?.rolls_count ?? 0}, m ${b?.total_meters ?? '0'}->${a?.total_meters ?? '0'}, kg ${b?.total_weight_kg ?? '0'}->${a?.total_weight_kg ?? '0'}`;
      if (hasOperationalActivity) natural.push(msg);
      else critical.push(`UNEXPECTED ${msg}`);
    }
  }

  // 8) Shared colors per company
  const scB = indexBy(before.db.sharedColorsByCompany, (r) => r.company_id);
  for (const rowA of after.db.sharedColorsByCompany) {
    const cB = scB.get(rowA.company_id)?.distinct_shared_colors ?? 0;
    if (cB !== rowA.distinct_shared_colors) {
      (hasOperationalActivity ? natural : critical).push(
        `SHARED_COLORS ${rowA.company_name}: ${cB} -> ${rowA.distinct_shared_colors}`
      );
    }
  }

  // 9) API & release checks
  if (after.api) {
    if (after.api.rootStatus !== 200) critical.push(`API root HTTP=${after.api.rootStatus} (expected 200)`);
    if (after.api.health?.database !== 'connected') critical.push(`API health database=${after.api.health?.database}`);
    for (const ep of after.api.protectedEndpoints || []) {
      if (!ep.ok) critical.push(`PROTECTED ENDPOINT ${ep.method} ${ep.path} HTTP=${ep.status} (expected ${ep.expected})`);
    }
  }
  if (before.release?.releasesCount != null && after.release?.releasesCount != null) {
    if (after.release.releasesCount < before.release.releasesCount) {
      critical.push(`RELEASES DECREASED: ${before.release.releasesCount} -> ${after.release.releasesCount}`);
    } else if (after.release.currentTarget !== before.release.currentTarget) {
      info.push(`Release switched: ${before.release.currentTarget} -> ${after.release.currentTarget} (bundle: ${after.release.latestBundle || 'n/a'})`);
    }
  }

  return {
    status: critical.length === 0 ? 'OK' : 'CRITICAL_ALERTS',
    critical,
    natural,
    info,
    timestampsChanged: tsChanged,
  };
}

function printSummary(snap, cmp) {
  console.log(`=== CLOTEX READ-ONLY VERIFY (${snap.capturedAt}) ===`);
  console.log(`transaction_read_only: ${snap.db.transactionReadOnly}`);
  console.log(`migrations: ${snap.db.migrations.count} applied | last: ${snap.db.migrations.last5.at(-1) || 'none'} | draft 306/307: ${snap.db.migrations.draft306307Applied.length}`);
  if (snap.db.migrations.pendingFiles) {
    console.log(`pending migrations in dir: ${snap.db.migrations.pendingFiles.length ? snap.db.migrations.pendingFiles.join(', ') : 'none'}`);
  }
  const c = snap.db.counts;
  console.log(`counts: items=${c.items_active}/${c.items_total} | categories=${c.categories_active}/${c.categories_total} | colors=${c.colors_active}/${c.colors_total} | cartelas=${c.cartelas_total} (colors=${c.cartela_colors_total}) | rolls=${c.rolls_total} (inactive=${c.rolls_inactive}, reserved=${c.rolls_reserved}) | movements=${c.inventory_movements_total} | JE=${c.journal_entries_total}`);
  console.log('trial_balance_by_company_currency:');
  for (const r of snap.db.trialBalanceByCompanyCurrency) {
    console.log(`  - ${r.company_name} [${r.currency_code}]: lines=${r.lines_count} debit=${r.total_debit} credit=${r.total_credit} diff=${r.diff}`);
  }
  console.log('shared_colors_by_company:');
  for (const r of snap.db.sharedColorsByCompany) {
    console.log(`  - ${r.company_name}: ${r.distinct_shared_colors}`);
  }
  if (snap.release) {
    console.log(`release: current=${snap.release.currentTarget} | count=${snap.release.releasesCount} | bundle=${snap.release.latestBundle}`);
  }
  if (snap.api) {
    console.log(`api: root=${snap.api.rootStatus} | health.db=${snap.api.health?.database} | protected_ok=${snap.api.protectedEndpoints.every((e) => e.ok)}`);
  }
  if (cmp) {
    console.log(`\n=== COMPARISON RESULT: ${cmp.status} ===`);
    if (cmp.info.length) console.log('INFO:\n' + cmp.info.map((x) => `  - ${x}`).join('\n'));
    if (cmp.natural.length) console.log('POSSIBLE NATURAL ACTIVITY:\n' + cmp.natural.map((x) => `  ~ ${x}`).join('\n'));
    if (cmp.critical.length) console.log('CRITICAL ALERTS:\n' + cmp.critical.map((x) => `  ! ${x}`).join('\n'));
    if (!cmp.critical.length && !cmp.natural.length) console.log('  ALL METRICS & HASHES IDENTICAL.');
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.snapshot) assertSafeOutputPath(args.snapshot, args.allowGitPath);
  if (args.out) assertSafeOutputPath(args.out, args.allowGitPath);

  const dbUrl = readEnvUrl();
  const pool = new Pool({
    connectionString: dbUrl,
    options: '-c default_transaction_read_only=on',
    max: 6,
  });

  try {
    const [db, release, api] = await Promise.all([
      collectDbSnapshot(pool, args.migrationsDir),
      checkReleaseDir(args.releaseDir),
      checkApi(args.apiUrl),
    ]);
    const snap = {
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      db,
      release,
      api,
    };

    if (args.snapshot) {
      fs.writeFileSync(args.snapshot, JSON.stringify(snap, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      console.log(`Snapshot saved (read-only): ${args.snapshot}`);
    }

    let cmp = null;
    if (args.compare) {
      const before = JSON.parse(fs.readFileSync(args.compare, 'utf8'));
      cmp = compareSnapshots(before, snap);
      if (args.out) {
        fs.writeFileSync(args.out, JSON.stringify({ snapshot: snap, comparison: cmp }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
        console.log(`Post-check + comparison saved: ${args.out}`);
      }
    }

    printSummary(snap, cmp);
    if (cmp && cmp.critical.length > 0) process.exitCode = 2;
  } finally {
    await pool.end();
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((err) => {
    console.error('ERROR:', sanitizeError(err));
    process.exit(1);
  });
}

export { normalizeTimestamp, normalizeTimestampMap, compareSnapshots };
