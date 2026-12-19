// 无障碍（a11y）深检：启动本地静态服务 + 无头浏览器，注入 axe-core 扫描 WCAG 2 A/AA。
// 用法：node scripts/a11y.mjs [--check] [--keep]
//   --check  存在 serious / critical 级 violations 时以 1 退出（用于 CI 门禁）
//   --keep   保留临时浏览器 profile，便于排查
//
// 思路：axe-core 是纯前端库，读 node_modules/axe-core/axe.min.js 源码经 CDP
// Runtime.evaluate 注入页面（不经过 <script> 标签，故不受页面 CSP script-src 限制），
// 再在页面里跑 axe.run(document, {runOnly: wcag2a/wcag2aa}) 收集 violations。
// 静态服务与浏览器启动复用 scripts/lib/browser.mjs，端口顺延/锁/清理与 verify 一致。
import http from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  launchBrowser, listenWithFallback, pickFreePort, profileDir as profileDirSafe, killBrowserTree,
} from './lib/browser.mjs';
import { acquireBrowserLock } from './lib/browser-lock.mjs';
import { assertKnownFlags } from './args.mjs';

assertKnownFlags(process.argv, ['--check', '--keep']);
const CHECK = process.argv.includes('--check');
const KEEP = process.argv.includes('--keep');

const ROOT = path.resolve(import.meta.dirname, '..');
// 端口与 verify 分开默认值，避免同机并行时互相顶掉；仍按占用自动顺延。
const BASE_PORT = Number(process.env.LN_A11Y_PORT) || 8811;
const BASE_CDP_PORT = Number(process.env.LN_A11Y_CDP_PORT) || 9357;
let PORT = BASE_PORT;
let CDP_PORT = BASE_CDP_PORT;

// 浏览器候选与 verify 保持一致：CHROME_PATH > Windows Edge/Chrome > Linux Chrome/Chromium
const EDGE_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
].filter(Boolean);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findBrowser() {
  const found = EDGE_CANDIDATES.find((p) => existsSync(p));
  if (!found) throw new Error('未找到 Edge/Chrome，可执行文件不存在');
  return found;
}

function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (pathname === '/') pathname = '/index.html';
      const file = path.join(ROOT, pathname);
      const rel = path.relative(ROOT, file);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('forbidden');
      const data = await readFile(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
  return server;
}

async function getDebugPage() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const pages = await res.json();
      const page = pages.find((t) => t.type === 'page' && String(t.url).includes(`:${PORT}`));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('无法连接到浏览器调试端口');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.result?.exceptionDetails) {
      const detail = res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text;
      throw new Error('页面脚本异常：' + JSON.stringify(detail));
    }
    return res.result?.result?.value;
  };
  return { send, evaluate };
}

// axe.min.js 一次性读入；只注入一次（SPA 换 hash 不重载文档，全局 axe 一直有效）。
const AXE_SRC = await readFile(path.join(ROOT, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8');

async function ensureAxe(cdp) {
  const t = await cdp.evaluate('typeof window.axe');
  if (t === 'object' || t === 'function') return;
  await cdp.evaluate(AXE_SRC);
  const t2 = await cdp.evaluate('typeof window.axe');
  if (t2 !== 'object' && t2 !== 'function') throw new Error('axe 注入失败（typeof window.axe=' + t2 + '）');
}

async function waitFor(cdp, expr, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await cdp.evaluate(expr)) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

// 在页面内跑 axe，返回精简后的 violations（目标选择器取前 3 个，避免超长）。
async function scan(cdp) {
  return cdp.evaluate(`(async () => {
    const r = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } });
    return r.violations.map((v) => ({
      id: v.id,
      impact: v.impact || 'unknown',
      help: v.help,
      helpUrl: v.helpUrl,
      count: v.nodes.length,
      targets: v.nodes.slice(0, 3).map((n) => Array.isArray(n.target) ? n.target.join(' ') : String(n.target)),
      sampleHtml: v.nodes[0] ? String(v.nodes[0].html).slice(0, 160) : '',
    }));
  })()`);
}

const IMPACT_ORDER = ['critical', 'serious', 'moderate', 'minor'];

async function main() {
  const browser = findBrowser();
  const profileDir = profileDirSafe('ln-a11y-profile-' + process.pid + '-' + Date.now());
  const server = startServer();
  const port = await listenWithFallback(server, BASE_PORT, (p) => { PORT = p; });
  if (port !== BASE_PORT) console.log(`提示：端口 ${BASE_PORT} 被占用，改用 ${port}`);
  CDP_PORT = await pickFreePort(BASE_CDP_PORT);
  if (CDP_PORT !== BASE_CDP_PORT) console.log(`提示：CDP 端口 ${BASE_CDP_PORT} 被占用，改用 ${CDP_PORT}`);

  let child = null;
  let ws = null;
  try {
    await acquireBrowserLock({ label: 'ln-a11y' });
    child = launchBrowser(browser, {
      cdpPort: CDP_PORT,
      profile: profileDir,
      url: `http://127.0.0.1:${PORT}/`,
    });

    const page = await getDebugPage();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    await waitFor(cdp, `window.__LN_LITE_READY === true && (window.LN_DATA || []).length > 0`);
    await ensureAxe(cdp);

    const detailId = await cdp.evaluate(`(() => {
      const d = (window.LN_DATA || []).filter((x) => x && /^\\d+$/.test(String(x.i)));
      return d.length ? String(d[0].i) : '';
    })()`);

    const views = [
      {
        name: '书架首页 (#/)',
        go: async () => {
          await cdp.evaluate(`(() => { location.hash = ''; })()`);
          await waitFor(cdp, `window.__LN_LITE_READY === true && (window.LN_DATA || []).length > 0`);
          await sleep(400);
        },
      },
      {
        name: `详情视图 (d=${detailId || '?'})`,
        go: async () => {
          if (!detailId) return;
          await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(detailId)}; })()`);
          await waitFor(cdp, `(() => {
            const m = document.getElementById('modal');
            const titleEl = document.getElementById('modalTitle');
            return m && !m.hidden && titleEl && titleEl.textContent.trim().length > 0;
          })()`);
          await sleep(700);
        },
      },
      {
        name: '工具/设置视图 (tab=tools)',
        go: async () => {
          await cdp.evaluate(`(() => { location.hash = 'tab=tools'; })()`);
          await sleep(700);
        },
      },
    ];

    const perView = [];
    for (const v of views) {
      await v.go();
      const violations = await scan(cdp);
      perView.push({ name: v.name, violations });
    }

    // 汇总输出
    const tally = { critical: 0, serious: 0, moderate: 0, minor: 0, unknown: 0 };
    for (const { name, violations } of perView) {
      console.log(`\n== ${name}：${violations.length} 类 violation`);
      const sorted = [...violations].sort(
        (a, b) => IMPACT_ORDER.indexOf(a.impact) - IMPACT_ORDER.indexOf(b.impact),
      );
      for (const v of sorted) {
        tally[v.impact] = (tally[v.impact] || 0) + 1;
        console.log(`  [${v.impact}] ${v.id} ×${v.count} —— ${v.help}`);
        for (const t of v.targets) console.log(`      选择器：${t}`);
        console.log(`      参考：${v.helpUrl}`);
      }
      if (!violations.length) console.log('  （无）');
    }

    const total = perView.reduce((n, v) => n + v.violations.length, 0);
    console.log(
      `\n汇总：${total} 类 violation —— critical ${tally.critical} / serious ${tally.serious} / `
      + `moderate ${tally.moderate} / minor ${tally.minor}`,
    );

    const blocking = tally.critical + tally.serious;
    if (CHECK && blocking > 0) {
      console.error(`\nFAIL：存在 ${blocking} 类 critical/serious violation（--check 门禁不通过）`);
      process.exitCode = 1;
    } else {
      console.log(CHECK ? '\nPASS：无 critical/serious violation' : '\n（未启用 --check，仅报告）');
    }
  } finally {
    try { ws?.close(); } catch {}
    killBrowserTree(child, profileDir);
    await new Promise((resolve) => server.close(resolve));
    if (!KEEP) {
      await sleep(600);
      try { await rm(profileDir, { recursive: true, force: true }); }
      catch (err) { console.log(`提示：profile 清理失败（可忽略）: ${err && err.code ? err.code : err}`); }
    }
  }
  // 显式退出，避免 WebSocket / 定时器拽住事件循环（与 verify 同因由）。
  process.exit(process.exitCode || 0);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
  process.exit(1);
});