// 首屏性能实测：本地静态服务 + 无头浏览器，量首屏资源体积、FCP、首张卡片出现时间
// 用法：node scripts/measure-first-screen.mjs [--json]
// 只读：不改仓库文件，不写截图；用于评估「要不要继续拆包」而不是做发布门禁
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { launchBrowser, listenWithFallback, pickFreePort, profileDir as profileDirSafe } from './lib/browser.mjs';
import { acquireBrowserLock } from './lib/browser-lock.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const BASE_PORT = 8793;
const BASE_CDP_PORT = 9341;
let PORT = BASE_PORT;
let CDP_PORT = BASE_CDP_PORT;
const WANT_JSON = process.argv.includes('--json');

const BROWSERS = [
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      res.writeHead(404).end('Not Found');
    }
  });
  return server;
}

async function getDebugPage() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json`)).json();
      const page = pages.find((t) => t.type === 'page' && String(t.url).includes(`:${PORT}`));
      if (page && page.webSocketDebuggerUrl) return page;
    } catch { /* 浏览器还没起 */ }
    await sleep(250);
  }
  throw new Error('无法连接浏览器调试端口');
}

function createCdp(ws) {
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return res?.result?.result?.value;
  };
  return { send, evaluate };
}

const BROWSER = BROWSERS.find((p) => existsSync(p));
if (!BROWSER) {
  console.error('未找到 Edge/Chrome，可设置 CHROME_PATH');
  process.exit(1);
}

const server = startServer();
await listenWithFallback(server, BASE_PORT, (p) => { PORT = p; });
CDP_PORT = await pickFreePort(BASE_CDP_PORT);
const profile = profileDirSafe(`ln-perf-${Date.now()}`);
await acquireBrowserLock({ label: 'ln-measure-first-screen' });
const child = launchBrowser(BROWSER, { cdpPort: CDP_PORT, profile, url: `http://127.0.0.1:${PORT}/?perf=${Date.now()}` });

const record = {};
try {
  const page = await getDebugPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const cdp = createCdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });

  // 在文档开始执行前埋观察器：记录首张卡片与首屏数据到位的时间点
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__perf = { start: performance.now() };
      new MutationObserver(() => {
        if (window.__perf && !window.__perf.cardAt && document.querySelector('.card')) {
          window.__perf.cardAt = performance.now();
          window.__perf.cardCountAt = document.querySelectorAll('.card').length;
        }
      }).observe(document, { childList: true, subtree: true });`,
  });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/?perf=${Date.now()}` });
  for (let i = 0; i < 100; i += 1) {
    const ok = await cdp.evaluate("(window.__perf && window.__perf.cardAt) || document.querySelectorAll('.card').length > 0");
    if (ok) break;
    await sleep(100);
  }
  await sleep(600);

  const metrics = await cdp.evaluate(`(() => {
    const nav = performance.getEntriesByType('navigation')[0] || {};
    const fcp = (performance.getEntriesByName('first-contentful-paint')[0] || {}).startTime || 0;
    const res = performance.getEntriesByType('resource');
    const data = res.filter((r) => /data\\/light-novels-/.test(r.name));
    const sum = (list) => list.reduce((n, r) => n + (r.transferSize || r.encodedBodySize || 0), 0);
    return {
      cardAt: (window.__perf || {}).cardAt || 0,
      cardCountAt: (window.__perf || {}).cardCountAt || 0,
      fcp,
      dcl: nav.domContentLoadedEventEnd || 0,
      load: nav.loadEventEnd || 0,
      dataRequests: data.length,
      dataTransferKB: Math.round(sum(data) / 1024),
      imgRequests: res.filter((r) => r.initiatorType === 'img').length,
      imgTransferKB: Math.round(sum(res.filter((r) => r.initiatorType === 'img')) / 1024),
      totalRequests: res.length,
      totalTransferKB: Math.round(sum(res) / 1024),
      cards: document.querySelectorAll('.card').length,
      liteKB: Math.round((data.find((r) => r.name.includes('-lite.js')) || {}).encodedBodySize / 1024) || 0,
    };
  })()`);

  Object.assign(record, metrics);
  // 等待循环 10s 后是静默退出的：页面没渲染出卡片（数据 404、脚本报错）时
  // cardAt 仍是 0，旧实现照样打印「首张卡片出现：0 ms」并以退出码 0 结束，
  // 失败样本会被当成「极快结果」。用「是否真的出现过卡片」判定样本有效性。
  record.sampleValid = Number(record.cardAt) > 0 && Number(record.cards) > 0;
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  await new Promise((resolve) => server.close(resolve));
}

if (record.sampleValid === false) {
  console.error(`测量无效：10 秒内首张卡片未出现（cardAt=${record.cardAt}，cards=${record.cards}），` +
    '页面可能加载失败或观察器未生效；本次数据不可用');
  process.exitCode = 1;
}

if (WANT_JSON) {
  console.log(JSON.stringify(record, null, 2));
} else {
  console.log('首屏实测（无缓存、headless、本机 static server）：');
  console.log(`  首张卡片出现：${record.sampleValid ? Math.round(record.cardAt) + ' ms' : '未出现（测量无效）'}` +
    `（当时 ${record.cardCountAt} 张；FCP ${Math.round(record.fcp)} ms）`);
  console.log(`  DOMContentLoaded：${Math.round(record.dcl)} ms · load：${Math.round(record.load)} ms`);
  console.log(`  数据请求 ${record.dataRequests} 个 / ${record.dataTransferKB} KB（lite ${record.liteKB} KB）`);
  console.log(`  全部请求 ${record.totalRequests} 个 / ${record.totalTransferKB} KB；已渲染卡片 ${record.cards} 张`);
}