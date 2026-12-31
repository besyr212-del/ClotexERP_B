import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  Browser,
  computeExecutablePath,
  detectBrowserPlatform,
  getInstalledBrowsers,
  install,
  resolveBuildId,
} from '@puppeteer/browsers';
import type { Browser as PuppeteerBrowser } from 'puppeteer-core';

let sharedBrowser: PuppeteerBrowser | null = null;
let sharedBrowserPromise: Promise<PuppeteerBrowser> | null = null;
let puppeteerChromeInstallPromise: Promise<string | null> | null = null;

/** أول بايتات الملف فقط: ملف Chrome نفسه مئات الميغابايت، وقراءته كاملاً كانت توقف الخادم. */
function readFileStart(filePath: string, bytes: number): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, bytes, 0));
  } finally {
    fs.closeSync(fd);
  }
}

export function isSnapChromiumExecutable(executablePath: string): boolean {
  if (executablePath.includes('/snap/')) return true;

  try {
    const resolved = fs.realpathSync(executablePath);
    if (resolved.includes('/snap/')) return true;

    const stat = fs.statSync(executablePath);
    if (!stat.isFile()) return false;

    const preview = readFileStart(executablePath, 600);
    if (/snap\/bin\/chromium/i.test(preview)) return true;
  } catch {
    /* ignore unreadable paths */
  }

  return false;
}

function isUsableBrowserExecutable(executablePath: string): boolean {
  if (!executablePath || !fs.existsSync(executablePath)) return false;
  return !isSnapChromiumExecutable(executablePath);
}

export function findChromiumExecutable(): string | null {
  const fromEnv = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
    process.env.GOOGLE_CHROME_BIN,
  ]
    .map((value) => value?.trim())
    .find(Boolean);

  if (fromEnv && isUsableBrowserExecutable(fromEnv)) return fromEnv;

  const candidates = [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];

  return candidates.find((candidate) => isUsableBrowserExecutable(candidate)) ?? null;
}

async function findPuppeteerCachedChrome(): Promise<string | null> {
  const platform = detectBrowserPlatform();
  if (!platform) return null;

  const cacheDir = process.env.PUPPETEER_CACHE_DIR?.trim() || path.join(os.homedir(), '.cache', 'puppeteer');
  const installed = await getInstalledBrowsers({ cacheDir });
  const chrome = installed.find((browser) => browser.browser === Browser.CHROME);
  if (!chrome) return null;

  const executablePath = computeExecutablePath({
    browser: Browser.CHROME,
    platform,
    buildId: chrome.buildId,
    cacheDir,
  });

  return isUsableBrowserExecutable(executablePath) ? executablePath : null;
}

async function ensurePuppeteerChrome(): Promise<string | null> {
  const cached = await findPuppeteerCachedChrome();
  if (cached) return cached;

  if (!puppeteerChromeInstallPromise) {
    puppeteerChromeInstallPromise = (async () => {
      const platform = detectBrowserPlatform();
      if (!platform) return null;

      const cacheDir = process.env.PUPPETEER_CACHE_DIR?.trim() || path.join(os.homedir(), '.cache', 'puppeteer');
      try {
        const buildId = await resolveBuildId(Browser.CHROME, platform, 'stable');
        await install({ browser: Browser.CHROME, buildId, platform, cacheDir });
        const executablePath = computeExecutablePath({
          browser: Browser.CHROME,
          platform,
          buildId,
          cacheDir,
        });
        return isUsableBrowserExecutable(executablePath) ? executablePath : null;
      } catch {
        return null;
      } finally {
        puppeteerChromeInstallPromise = null;
      }
    })();
  }

  return puppeteerChromeInstallPromise;
}

async function resolveChromiumExecutable(): Promise<string> {
  const systemExecutable = findChromiumExecutable();
  if (systemExecutable) return systemExecutable;

  const cachedExecutable = await findPuppeteerCachedChrome();
  if (cachedExecutable) return cachedExecutable;

  const installedExecutable = await ensurePuppeteerChrome();
  if (installedExecutable) return installedExecutable;

  throw new Error(
    'Chromium/Chrome غير متوفر على الخادم لتصدير PDF. ثبّت google-chrome-stable (deb) أو عيّن PUPPETEER_EXECUTABLE_PATH. تجنّب نسخة snap — لا تعمل مع PM2.',
  );
}

const CHROMIUM_LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-extensions',
  '--no-first-run',
  '--no-zygote',
  '--headless=new',
];

/** للمستخدم. السبب التقني (المسار أو خطأ التشغيل) في سجل الخادم فقط. ترجمتها في serverTextTr.ts */
export const PDF_BROWSER_UNAVAILABLE = 'تعذر تجهيز ملف PDF: متصفح الطباعة لا يعمل على الخادم. أبلغ مسؤول النظام.';

async function launchBrowser(): Promise<PuppeteerBrowser> {
  try {
    return await startBrowser();
  } catch (error) {
    console.error('[pdf] browser unavailable:', error instanceof Error ? error.message : error);
    throw Object.assign(new Error(PDF_BROWSER_UNAVAILABLE), { cause: error });
  }
}

async function startBrowser(): Promise<PuppeteerBrowser> {
  const puppeteer = await import('puppeteer-core');
  const executablePath = await resolveChromiumExecutable();

  return puppeteer.default.launch({
    executablePath,
    headless: true,
    args: CHROMIUM_LAUNCH_ARGS,
  });
}

async function getBrowser(): Promise<PuppeteerBrowser> {
  if (sharedBrowser?.connected) return sharedBrowser;
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = launchBrowser()
      .then((browser) => {
        sharedBrowser = browser;
        browser.on('disconnected', () => {
          sharedBrowser = null;
          sharedBrowserPromise = null;
        });
        return browser;
      })
      .catch((error) => {
        sharedBrowserPromise = null;
        throw error;
      });
  }
  return sharedBrowserPromise;
}

async function waitForDocumentAssets(page: import('puppeteer-core').Page): Promise<void> {
  await page.evaluate(`(() => {
    const waitImages = Array.from(document.images).map((img) => {
      if (img.complete) return Promise.resolve();
      return new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    });
    const waitFonts = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    return Promise.all([...waitImages, waitFonts]);
  })()`);
}

function isVoucherA5Html(html: string): boolean {
  return /data-clotex-doc\s*=\s*["']voucher-a5["']/.test(html);
}

function isAccountStatementHtml(html: string): boolean {
  return /class\s*=\s*["']stmt-page["']/.test(html);
}

function isInvoiceStatementA4Html(html: string): boolean {
  return /data-clotex-doc\s*=\s*["']invoice-statement-a4["']/.test(html);
}

function resolvePdfViewport(html: string): { width: number; height: number } {
  if (isVoucherA5Html(html)) return { width: 559, height: 794 };
  if (isAccountStatementHtml(html) || isInvoiceStatementA4Html(html)) return { width: 794, height: 1123 };
  return { width: 794, height: 1123 };
}

function attr(html: string, name: string): string {
  const m = new RegExp(`${name}\\s*=\\s*"([^"]*)"`).exec(html.slice(0, 600));
  return (m?.[1] ?? '').replace(/[<>&]/g, '');
}

/** كشف الذمم وكشف جرد الأتواب: تذييل بالتاريخ ورقم الصفحة «صفحة x من y» (الهوامش من @page بالمستند). */
export function buildPartyDuesFooter(html: string): string | null {
  if (!/data-clotex-doc\s*=\s*["'](party-dues-a4|party-balances|inventory-rolls-report)["']/.test(html.slice(0, 600))) return null;
  const page = attr(html, 'data-page-label') || 'Page';
  const of = attr(html, 'data-of-label') || '/';
  // التاريخ مرة واحدة بأعلى المستند؛ هنا رقم الصفحة فقط، أسفل اليسار.
  return `<div style="width:100%;font-size:9px;color:#475569;padding:0 7mm;direction:ltr;text-align:left;font-family:Tahoma,Arial,sans-serif;">`
    + `<span dir="rtl">${page} <span class="pageNumber"></span> ${of} <span class="totalPages"></span></span></div>`;
}

/** N-0244: حد تزامن تحويلات Chromium (يحمي ذاكرة الخادم عند تصدير جماعي أو كشوف كبيرة)؛ الزائد ينتظر دوره. */
const MAX_PARALLEL_RENDERS = Math.max(1, Number(process.env.PDF_RENDER_MAX ?? 2));
let activeRenders = 0;
const renderQueue: Array<() => void> = [];
async function acquireRenderSlot(): Promise<() => void> {
  const release = () => {
    const next = renderQueue.shift();
    if (next) next(); // تسليم الخانة مباشرة للمنتظر التالي
    else activeRenders--;
  };
  if (activeRenders < MAX_PARALLEL_RENDERS) {
    activeRenders++;
    return release;
  }
  await new Promise<void>((resolve) => renderQueue.push(resolve));
  return release;
}

/** نفس محرك الطباعة (Chromium) — يحترم @page و printBackground */
export async function renderHtmlToPrintPdf(html: string, opts: { large?: boolean } = {}): Promise<Buffer> {
  // المستندات الكبيرة (كشف آلاف الصفوف ≈ مئات الصفحات): مهلة أطول للتحميل والتحويل (الافتراضي 30ث لـpage.pdf لا يكفي).
  const large = opts.large || html.length > 1_500_000;
  const timeout = large ? 240_000 : 45_000;
  const release = await acquireRenderSlot();
  try {
    const browser = await getBrowser();
    const page = await browser.newPage();
    const viewport = resolvePdfViewport(html);

    try {
      page.setDefaultTimeout(timeout);
      await page.setViewport({ ...viewport, deviceScaleFactor: 1 });
      await page.setContent(html, { waitUntil: 'networkidle0', timeout });
      await waitForDocumentAssets(page);
      await page.emulateMediaType('print');

      const footer = buildPartyDuesFooter(html);
      const pdf = await page.pdf({
        printBackground: true,
        preferCSSPageSize: true,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
        timeout,
        ...(footer ? { displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: footer } : {}),
      });

      return Buffer.from(pdf);
    } finally {
      await page.close().catch(() => undefined);
    }
  } finally {
    release();
  }
}
