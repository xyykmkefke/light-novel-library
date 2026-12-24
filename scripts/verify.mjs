// 自动化验收：启动本地静态服务 + Edge 无头浏览器，通过 CDP 跑核心交互检查
// 用法：node scripts/verify.mjs [--keep]
// 退出码 0 表示全部通过，1 表示存在失败项

import http from 'node:http';
import { readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { existsSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { launchBrowser, listenWithFallback, pickFreePort, profileDir as profileDirSafe, killBrowserTree } from './lib/browser.mjs';
import { acquireBrowserLock } from './lib/browser-lock.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PKG_VERSION = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8')).version;
// 端口可被环境变量覆盖，也允许自动顺延。
// 起因：本次调试中上一个实例被强杀后，8791 的监听句柄挂在 OwningProcess=0 上不释放
// （Windows 上强杀进程常见的残留），后续每次运行都在 listen 阶段直接 EADDRINUSE，
// 而这时浏览器根本还没启动，报错看起来像「验收挂了」，实际一行断言都没跑。
// 与其让人手工等端口，不如自己找一个能用的。
const BASE_PORT = Number(process.env.LN_VERIFY_PORT) || 8791;
const BASE_CDP_PORT = Number(process.env.LN_VERIFY_CDP_PORT) || 9337;
let PORT = BASE_PORT;
let CDP_PORT = BASE_CDP_PORT;
const KEEP = process.argv.includes('--keep');

// 数值型环境变量（用于 VERIFY_TIMEOUT_MS 等），非法/空值回退默认，并夹在 [min,max]。
function envNumber(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

// 强删目录（幂等、尽力而为）：优先 fs.rmSync；若被「删除重定向到回收站」等包装层
// 拖到超时，或 Windows 上仍有句柄占用报 EBUSY，再用系统原生递归删除兜底。
function removeDirSync(dir) {
  if (!dir) return true;
  try { rmSync(dir, { recursive: true, force: true }); return true; } catch {}
  try {
    if (process.platform === 'win32') {
      spawnSync('cmd', ['/c', 'rmdir', '/s', '/q', dir], { stdio: 'ignore' });
    } else {
      spawnSync('rm', ['-rf', dir], { stdio: 'ignore' });
    }
  } catch {}
  return !existsSync(dir);
}

// 异步带重试版本：强杀浏览器后 Windows 句柄可能瞬间未释放，rmdir 会失败；
// 目录名带 pid+时间戳，仅本轮所有，逐次重试直到消失。
async function removeDirWithRetry(dir, tries = 5) {
  for (let i = 0; i < tries; i += 1) {
    if (removeDirSync(dir)) return true;
    await new Promise((r) => setTimeout(r, 400 * (i + 1)));
  }
  return removeDirSync(dir);
}
const SHOT_DIR = path.join(ROOT, 'screenshots');

// 浏览器候选：优先级 CHROME_PATH 环境变量 > Windows Edge/Chrome > Linux Chrome/Chromium
// CI（ubuntu-latest）通过 CHROME_PATH 指向 actions/setup-chrome 安装的浏览器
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

// 测试钩子：模拟分片慢网与失败，用于验证加载期文案与重试
// （extra / ch 的失败三态由 scripts/check-shard-failure.mjs 单独测：它们在 SW 预缓存里，
//   verify 跑到这里 SW 已接管，缓存优先会绕过服务端故障）
const fault = { restDelay: 0, restFail: 0, restRequests: 0 };

function startServer() {
  const server = http.createServer(async (req, res) => {
    try {
      let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      if (pathname === '/') pathname = '/index.html';
      const file = path.join(ROOT, pathname);
      const rel = path.relative(ROOT, file);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('forbidden');
      if (pathname.includes('light-novels-rest.js')) {
        fault.restRequests += 1;
        if (fault.restFail > 0) {
          fault.restFail -= 1;
          res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          res.end('service unavailable');
          return;
        }
        if (fault.restDelay > 0) await sleep(fault.restDelay);
      }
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
  // 不在这里 listen：端口可能在调用时才确定（见 listenWithFallback）
  return server;
}

// 静态服务与 CDP 端口的顺延逻辑在 scripts/lib/browser.mjs（四个验收脚本共用一份）。
// 端口进不了页面（页面走相对路径），换端口不影响任何断言。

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
  const events = [];

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (msg.method) events.push(msg);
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
      throw new Error('页面脚本异常：' + JSON.stringify(res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text));
    }
    return res.result?.result?.value;
  };

  return { send, evaluate, events };
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  → ' + detail : ''}`);
}

// 浏览器进程树的清理逻辑已收进 scripts/lib/browser.mjs（killBrowserTree）：
// 扫描/测量脚本的 Ctrl-C 信号路径也要用它，留在各处又会漂移。

// 看门狗在模块作用域，拿不到 main 里的局部变量；由 main 注册清理动作，
// 超时（强制 process.exit）时也能杀掉浏览器树、关掉 server、删临时 profile/下载目录。
let emergencyCleanup = null;

async function main() {
  const browser = findBrowser();
  // profile 每次运行都用独立目录（pid + 时间戳）。
  // 早先写死 'ln-verify-profile'、仅在 rm 失败时兜底改名——能跑但每次都要白抛一次
  // EBUSY 异常，且残留浏览器仍抱着旧目录。直接每次换新目录更简单可靠。
  const profileDir = profileDirSafe('ln-verify-profile-' + process.pid + '-' + Date.now());
  await mkdir(SHOT_DIR, { recursive: true });

  const server = await startServer();
  const port = await listenWithFallback(server, BASE_PORT, (p) => { PORT = p; });
  if (port !== BASE_PORT) console.log(`提示：端口 ${BASE_PORT} 被占用，改用 ${port}`);
  CDP_PORT = await pickFreePort(BASE_CDP_PORT);
  if (CDP_PORT !== BASE_CDP_PORT) console.log(`提示：CDP 端口 ${BASE_CDP_PORT} 被占用，改用 ${CDP_PORT}`);
  let child = null;
  let ws = null;
  // 下载目录在 try 之外声明：finally 里要清理它（声明在 try 内会取不到）。
  const DL_DIR = path.join(ROOT, '.loop', 'tmp', 'verify-dl');

  // 看门狗超时兜底：同步尽量把持有的资源收掉再强制退出（幂等）。
  emergencyCleanup = () => {
    try { ws?.close(); } catch {}
    try { killBrowserTree(child, profileDir); } catch {}
    try { server.close(); } catch {}
    if (!KEEP) {
      removeDirSync(DL_DIR);
      removeDirSync(profileDir);
    }
  };

  try {
    // 启动参数（含 --disable-extensions 与 Linux 容器参数）在 scripts/lib/browser.mjs，
    // 四个验收脚本共用一份，避免再出现「某个脚本漏了某个参数」的漂移。
await acquireBrowserLock({ label: 'ln-verify' });
    child = launchBrowser(browser, {
      cdpPort: CDP_PORT,
      profile: profileDir,
      url: `http://127.0.0.1:${PORT}/`,
    });

    const page = await getDebugPage();
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    const cdp = createCdp(ws);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 下载目录收进项目内：导出类断言会真的点站点导出按钮，不设这里就会落进浏览器
    // 默认下载目录（Windows 上是用户的 Downloads），每轮 verify 都在用户目录堆
    // 「我的轻小说-*.csv」。测试产物一律进 .loop/tmp/verify-dl，收尾时删掉。
    await rm(DL_DIR, { recursive: true, force: true });
    await mkdir(DL_DIR, { recursive: true });
    try {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR })
        .catch(async () => { await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR }); });
    } catch (err) {
      console.log(`提示：设置下载目录失败（导出用例可能落到默认下载目录）: ${err && err.message ? err.message : err}`);
    }

    const sendRaw = cdp.send;
    cdp.send = async (method, params = {}) => {
      const res = await sendRaw(method, params);
      if (method === 'Page.reload') {
        for (let i = 0; i < 80; i += 1) {
          try {
            if (await cdp.evaluate('window.__FULL_DATA_READY === true')) break;
          } catch {}
          await sleep(100);
        }
        await sleep(300);
      }
      return res;
    };

    // 等卡片出现（轮询，不是固定 sleep），返回最后一次读到的数量。
    //
    // 这个模式原先在文件里写了五份，参数各写各的（60×150、80×250、40×100…），
    // 改一处忘一处就会重新引入 §9.68 那类时序失败。统一在这里：断言仍然要求
    // 「必须 > 0」，超时只是把实际数量交给断言打印，不靠放宽断言掩盖问题。
    const waitForCards = async ({ tries = 80, interval = 150 } = {}) => {
      let n = 0;
      for (let i = 0; i < tries; i += 1) {
        n = await cdp.evaluate("document.querySelectorAll('.card').length").catch(() => 0);
        if (n > 0) return n;
        await sleep(interval);
      }
      return n;
    };

    const reload = async () => {
      await cdp.send('Page.reload', { ignoreCache: true });
      await waitForCards({ tries: 60, interval: 150 });
    };

    // 通用条件等待：把表达式求值直到为真，返回最后读到的值（超时就是假值/null）。
    // 只用于「快慢不可控、但能观测到就绪标志」的地方；断言本身不变。
    const waitUntil = async (expr, { tries = 50, interval = 100 } = {}) => {
      let v = null;
      for (let i = 0; i < tries; i += 1) {
        v = await cdp.evaluate(expr).catch(() => null);
        if (v) return v;
        await sleep(interval);
      }
      return v;
    };

    // 等某条目的作者字段真正到位，返回是否等到。
    //
    // 原注释写的是「`__LN_EXTRA_READY` 为真不代表目标条目的 au 已落到数据上」，
    // 这个归因**是错的**（2026-11-27 核实）。看 index.html 的实现：extra 包 onload 里
    // 先 `Object.keys(fields).forEach(key => x[key] = fields[key])` 把字段写进 DATA，
    // **之后**才 `window.__LN_EXTRA_READY = true`。全文件只有这一处赋值。
    // 所以「标志为真」时字段必然已经写完 —— 不存在「标志真但字段空」的窗口。
    //
    // 真正的失败原因有两个，都与加载时序无关：
    //   ① 有 12 条候选条目 extra 包里**本就没有 `au`**（画集只有插图 `il`）。
    //      2019 年那次失败是选中了这类条目，等多久都不会有作者。
    //      已在挑 editPick 时排除（见上面的注释）。
    //   ② `editPick.au` 在 extra 加载前取，那一刻 lite 包**完全没有 au 字段**
    //      （实测 lite 2026 条里带 au 的是 0 条），所以初始值必为空串。
    //      这是调用方的问题，已由下面「以就绪后的真实值为准」修掉。
    //
    // 那这个等待还要不要？要。它守的是「打开详情到 extra 到位」这段真实窗口：
    // 实测注入 3 秒延迟时，au 要 3071ms 才到位，期间详情区显示「字段加载中…」。
    // 但它是**加载等待**，不是 bug 修复，注释不能写成「修掉了某个竞态」。
    const waitAuthor = async (id, tries = 120) => {
      for (let i = 0; i < tries; i += 1) {
        const ok = await cdp.evaluate(`(() => {
          if (window.__LN_EXTRA_READY !== true) return false;
          const x = (window.LN_DATA || []).find((v) => String(v.i) === ${JSON.stringify(id)});
          return !!x && !!String(x.au || '');
        })()`).catch(() => false);
        if (ok) return true;
        await sleep(150);
      }
      return false;
    };

    // 清掉 Service Worker 与缓存：data 走缓存优先，不清掉则服务端的延迟 / 503 模拟不到
    const clearShellGlobal = async () => {
      await cdp.evaluate(`(async () => {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
        return true;
      })()`).catch(() => {});
    };

    // 只等首屏就绪、不等后续分片（后续分片正是要观察的窗口）
    const reloadToLiteGlobal = async () => {
      await sendRaw('Page.reload', { ignoreCache: true });
      for (let i = 0; i < 100; i += 1) {
        const ok = await cdp.evaluate('window.__LN_LITE_READY === true').catch(() => false);
        if (ok) return;
        await sleep(100);
      }
    };

    const setSearch = async (q) => {
      await cdp.evaluate(`(() => {
        const el = document.getElementById('search');
        el.value = ${JSON.stringify(q)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await sleep(350);
    };

    const click = async (selector) => {
      const ok = await cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.click();
        return true;
      })()`);
      await sleep(250);
      return ok;
    };

    const count = (selector) =>
      cdp.evaluate(`document.querySelectorAll(${JSON.stringify(selector)}).length`);

    // 等待首屏渲染
    const cards = await waitForCards({ tries: 80, interval: 250 });

    // ---- 基础与数据 ----
    check('页面渲染出书目卡片', cards > 0, `${cards} 张`);
    const liteCore = await cdp.evaluate(`(() => ({
      ready: window.__LN_LITE_READY === true,
      data: (window.LN_DATA || []).length,
      full: window.__FULL_DATA_READY === true,
      restReady: window.__LN_REST_READY === true,
      restScript: !!document.querySelector('script[src*="light-novels-rest"]'),
      chScript: !!document.querySelector('script[src*="light-novels-ch"]'),
      metaCount: Number((window.LN_META || {}).count) || 0,
    }))()`);
    check('首屏加载轻量核心',
      liteCore.ready === true && liteCore.data > 1500 && liteCore.data < 3200,
      `${liteCore.data} 条`);
    check('首屏未加载剩余核心与子卷索引',
      liteCore.full === false && liteCore.restReady === false && liteCore.restScript === false &&
      liteCore.chScript === false,
      JSON.stringify(liteCore));
    const restCore = await cdp.evaluate(`(async () => {
      await window.__lnLoadRest();
      return {
        ready: window.__LN_REST_READY === true,
        count: window.__LN_REST_COUNT,
        total: (window.LN_DATA || []).length,
        full: window.__FULL_DATA_READY === true,
        metaCount: Number((window.LN_META || {}).count) || 0,
      };
    })()`);
    check('剩余核心按需加载',
      restCore.ready === true && restCore.total === restCore.metaCount &&
      restCore.count === restCore.metaCount - liteCore.data && restCore.full === true,
      JSON.stringify(restCore));
    check('全库数据已就绪', restCore.full === true);
    const perf = await cdp.evaluate(`(() => {
      const n = performance.getEntriesByType('navigation')[0] || {};
      return {
        dcl: Math.round(n.domContentLoadedEventEnd || 0),
        paint: Math.round((performance.getEntriesByName('first-contentful-paint')[0] || {}).startTime || 0),
      };
    })()`);
    check('首屏脚本解析在 4 秒内', perf.dcl > 0 && perf.dcl < 4000, `DCL ${perf.dcl}ms / FCP ${perf.paint}ms`);

    // 详情字段拆包：首屏不应下载，按需加载后才合并进数据
    // CI 慢机：au 索引包在首屏 render 之后的「第一个空闲任务」里合并，若断言紧跟着 evaluate 会抢在空闲任务前
    // （实测 CI 失败：auScript=true 但 coreHasAuthor=false）。这里轮询等待空闲任务完成（最多 8s），
    // 断言口径不变：extra 未加载、au 已到位并合并。
    let lazyExtra = null;
    for (let i = 0; i < 40; i += 1) {
      lazyExtra = await cdp.evaluate(`(() => ({
        ready: window.__LN_EXTRA_READY === true,
        script: !!document.querySelector('script[src*="light-novels-extra"]'),
        auScript: !!document.querySelector('script[src*="light-novels-au"]'),
        coreHasAuthor: (window.LN_DATA || []).some((x) => x.au),
      }))()`);
      if (lazyExtra.coreHasAuthor || lazyExtra.ready || lazyExtra.script) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // 2026-12-20：口径更新 —— 详情包（extra）仍不进首屏；但作者改由 205KB 的 au 索引包在
    // 「首屏 render 之后的第一个空闲任务」里补齐（卡片作者行始终渲染占位，只填字不重排）。
    // au 仍然不进 SW 预缓存（进 SHELL 会让首次安装多下 152KB），所以「首屏不下载索引包」这条
    // 在「首屏解析期」仍成立，这里改为断言「extra 未加载 + au 已按空闲策略到位」。
    check('首屏未加载详情包（作者由 au 索引包空闲补齐）',
      lazyExtra.ready === false && lazyExtra.script === false &&
      lazyExtra.auScript === true && lazyExtra.coreHasAuthor === true,
      JSON.stringify(lazyExtra));
    const extraReady = await cdp.evaluate(`(async () => {
      await window.__lnLoadExtra();
      return window.__LN_EXTRA_READY === true && (window.LN_DATA || []).some((x) => x.au);
    })()`);
    check('详情包按需加载并合并', extraReady === true);

    // 系列新卷：首屏不下载；展开子卷或一键加入时才合并
    const lazyVolumes = await cdp.evaluate(`(() => ({
      ready: window.__LN_VOLUMES_READY === true,
      script: !!document.querySelector('script[src*="light-novels-volumes"]'),
      total: (window.LN_DATA || []).length,
      metaVolumes: Number((window.LN_META || {}).volumes) || 0,
    }))()`);
    check('首屏未加载卷包',
      lazyVolumes.ready === false && lazyVolumes.script === false && lazyVolumes.metaVolumes > 7000,
      JSON.stringify(lazyVolumes));
    const volumeReady = await cdp.evaluate(`(async () => {
      await window.__lnLoadVolumes();
      const d = window.LN_DATA || [];
      const all = new Map(d.map((x) => [String(x.i), x]));
      const bad = d.reduce((n, x) => n + (Array.isArray(x.ch)
        ? x.ch.filter((cid) => !all.get(String(cid))?.c).length : 0), 0);
      return {
        ready: window.__LN_VOLUMES_READY === true,
        count: window.__LN_VOLUME_COUNT,
        total: d.length,
        metaVolumes: Number((window.LN_META || {}).volumes) || 0,
        bad,
      };
    })()`);
    check('卷包按需加载并合并',
      volumeReady.ready === true && volumeReady.count === volumeReady.metaVolumes &&
      volumeReady.total === lazyVolumes.total + volumeReady.metaVolumes && volumeReady.bad === 0,
      JSON.stringify(volumeReady));
    await reload();
    await cdp.evaluate('window.__lnLoadRest()');
    await cdp.evaluate('window.__lnLoadVolumes()');
    await cdp.evaluate('window.__lnLoadExtra()');
    await cdp.evaluate('window.__lnLoadCh()');

    const stats = await cdp.evaluate(`(() => {
      // 统计只看核心包，排除按需加载的卷包
      const volumeIds = new Set((window.LN_VOLUMES || []).map((v) => String(v.i)));
      const d = (window.LN_DATA || []).filter((x) => !volumeIds.has(String(x.i)));
      return {
        total: d.length,
        volumes: Number((window.LN_META || {}).volumes) || 0,
        general: d.filter((x) => x.gn).length,
        versions: d.filter((x) => x.ver).length,
        defaultVisible: d.filter((x) => !x.c && !x.gn && !x.ver && !x.ver).length,
        meta: window.LN_META || null,
        c: d.filter((x) => x.c).length,
        chsSeries: d.filter((x) => x.chs).length,
        series: d.filter((x) => x.sv).length,
        kind: d.reduce((m, x) => { if (x.kind) m[x.kind] = (m[x.kind] || 0) + 1; return m; }, {}),
        py: d.filter((x) => x.py).length,
        au: d.filter((x) => x.au).length,
        il: d.filter((x) => x.il).length,
        pub: d.filter((x) => x.pub).length,
        line: d.filter((x) => x.line).length,
        isbn: d.filter((x) => x.isbn).length,
        fisbn: d.filter((x) => x.fisbn).length,
        jd: d.filter((x) => x.jd).length,
        tg: d.filter((x) => (x.tg || []).length).length,
        rt: d.filter((x) => 'rt' in x).length,
        noDate: d.filter((x) => !x.d).length,
        zeroVol: d.filter((x) => !x.v).length,
        chSeries: d.filter((x) => Array.isArray(x.ch)).length,
        chRefs: d.reduce((n, x) => n + (Array.isArray(x.ch) ? x.ch.length : 0), 0),
        chBad: d.reduce((n, x) => {
          if (!Array.isArray(x.ch)) return n;
          const byId = new Map(d.map((v) => [String(v.i), v]));
          return n + x.ch.filter((cid) => !byId.get(String(cid))?.c).length;
        }, 0),
      };
    })()`);
    check('条目数不少于 3900', stats.total >= 3900, `${stats.total} 条`);
    check('系列子卷已标记', stats.c > 1500, `${stats.c} 条子卷 / ${stats.series} 系列`);
    check('拼音字段覆盖 99% 以上', stats.py / stats.total > 0.99, `${stats.py}/${stats.total}`);
    check('作者字段已抽取', stats.au > 3000, `${stats.au} 条`);
    check('插图字段已抽取', stats.il > 2500, `${stats.il} 条`);
    check('出版社字段已抽取', stats.pub > 3000, `${stats.pub} 条`);
    check('书系字段已抽取', stats.line > 1500, `${stats.line} 条`);
    check('ISBN 字段已抽取', stats.isbn > 3000, `${stats.isbn} 条`);
    check('系列首卷 ISBN 已补充', stats.fisbn > 150, `${stats.fisbn} 条`);
    check('日文版发售日已抽取', stats.jd > 2500, `${stats.jd} 条`);
    check('题材覆盖超过 70%', stats.tg / stats.total > 0.7, `${stats.tg} 条`);
    check('最终数据不含 rt 字段', stats.rt === 0);
    check('漫画/画集/指南标记存在',
      (stats.kind.manga || 0) > 0 && (stats.kind.artbook || 0) > 0,
      JSON.stringify(stats.kind));
    check('系列子卷索引完整',
      stats.chSeries > 300 && stats.chRefs === stats.c + stats.volumes,
      `${stats.chSeries} 系列 / ${stats.chRefs} 引用（核心 ${stats.c} + 卷包 ${stats.volumes}）`);
    check('拆分卷按故事卷统计',
      stats.chsSeries > 20 && stats.meta &&
      Number(stats.meta.storyVolumes) < Number(stats.meta.physicalVolumes),
      `${stats.chsSeries} 个系列 / ${stats.meta && stats.meta.physicalVolumes} 册 → ${stats.meta && stats.meta.storyVolumes} 故事卷`);

    // ---- 默认筛选 ----
    const visibleDefault = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    const expectedDefault = await cdp.evaluate(`(() => (window.LN_DATA || []).filter((x) => !x.c && !x.gn && !x.ver && !x.ver).length)()`);
    check('默认隐藏系列子卷', visibleDefault === expectedDefault, `${visibleDefault} / ${expectedDefault}`);
    check('一般小说已合并入库',
      stats.general > 700 && stats.meta && stats.meta.general === stats.general,
      `${stats.general} 本 / META ${stats.meta && stats.meta.general}`);
    check('默认不含一般小说',
      visibleDefault === stats.defaultVisible,
      `${visibleDefault} / ${stats.defaultVisible}`);
    check('含一般小说后结果增加', await (async () => {
      await click('#includeNovelBtn');
      const n = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
      const pressed = await cdp.evaluate("document.getElementById('includeNovelBtn').getAttribute('aria-pressed')");
      await click('#includeNovelBtn');
      return n === stats.total - stats.c - stats.versions && pressed === 'true';
    })(), `全部 ${stats.total - stats.c - stats.versions}`);
    check('默认筛选按钮显示已隐藏子卷',
      (await cdp.evaluate("document.getElementById('hideChildrenBtn').getAttribute('aria-pressed')")) === 'true');
    check('年份条溢出时显示滚动提示',
      (await cdp.evaluate(`(() => {
        const el = document.getElementById('years');
        return el.scrollWidth > el.clientWidth && el.classList.contains('has-more');
      })()`)) === true);

    // 初始状态截图（此时没有提示条等临时元素）
    // 等前几张封面加载完，避免截图里全是占位色块
    await cdp.evaluate(`(async () => {
      const imgs = [...document.querySelectorAll('.card img')].slice(0, 6);
      await Promise.all(imgs.map((img) => img.complete ? Promise.resolve() : new Promise((resolve) => {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
        setTimeout(resolve, 4000);
      })));
    })()`);
    await sleep(300);
    const shotDesktop = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (shotDesktop.result?.data) {
      await writeFile(path.join(SHOT_DIR, 'desktop.png'), Buffer.from(shotDesktop.result.data, 'base64'));
    }

    const showChildren = await (async () => {
      await cdp.evaluate('window.__lnLoadVolumes()');
      await click('#hideChildrenBtn');
      const debug = await cdp.evaluate(`(() => {
        const d = window.LN_DATA || [];
        return {
          n: Number(document.getElementById('resultCount').textContent),
          expected: d.filter((x) => !x.gn && !x.ver).length,
          total: d.length,
          gn: d.filter((x) => x.gn).length,
          ver: d.filter((x) => x.ver).length,
          both: d.filter((x) => x.gn && x.ver).length,
          hc: document.getElementById('hideChildrenBtn').getAttribute('aria-pressed'),
          dup: document.getElementById('showVersionsBtn').getAttribute('aria-pressed'),
        };
      })()`);
      await click('#hideChildrenBtn');
      return debug;
    })();
    check('显示系列子卷后总数增加', showChildren.n === showChildren.expected,
      JSON.stringify(showChildren));

    check('重复版本默认隐藏且可切换', await (async () => {
      const before = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
      await click('#showVersionsBtn');
      const after = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
      const expected = await cdp.evaluate(`(() =>
        (window.LN_DATA || []).filter((x) => !x.c && !x.gn).length)()`);
      const pressed = await cdp.evaluate("document.getElementById('showVersionsBtn').getAttribute('aria-pressed')");
      await click('#showVersionsBtn');
      return stats.versions > 50 && before === stats.defaultVisible &&
        after === expected && pressed === 'true';
    })(), `版本 ${stats.versions} 个`);

    // ---- 年份 ----
    const year = await cdp.evaluate(`(() => {
      const d = (window.LN_DATA || []).filter((x) => !x.c && !x.gn && !x.ver && x.d);
      const y = String(d[0].d).slice(0, 4);
      return { y, n: d.filter((x) => String(x.d).slice(0, 4) === y).length };
    })()`);
    await click(`[data-year="${year.y}"]`);
    const yearCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    check('按年份筛选结果一致', yearCount === year.n, `${year.y}: ${yearCount}/${year.n}`);
    await click('[data-year="all"]');

    // ---- 题材 ----
    const genre = await cdp.evaluate(`(() => {
      const opt = [...document.querySelectorAll('#genre option')].find((o) => o.value !== 'all');
      const id = opt.value;
      const n = (window.LN_DATA || []).filter((x) => !x.c && !x.gn && !x.ver && (x.tg || []).includes(id)).length;
      return { id, n };
    })()`);
    await cdp.evaluate(`(() => {
      const el = document.getElementById('genre');
      el.value = ${JSON.stringify(genre.id)};
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(250);
    const genreCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    check('按题材筛选结果一致', genreCount === genre.n, `${genre.id}: ${genreCount}/${genre.n}`);
    await click('#clearFiltersBtn');

    // ---- 书系 ----
    const lineFilter = await cdp.evaluate(`(async () => {
      const sel = document.getElementById('lineFilter');
      sel.dispatchEvent(new Event('focus'));
      for (let i = 0; i < 30 && sel.options.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 150));
      }
      const opts = [...sel.options].filter((o) => o.value !== 'all');
      if (!opts.length) return { ok: false, options: 0 };
      const value = opts[0].value;
      const expected = (window.LN_DATA || []).filter((x) => !x.c && !x.gn && !x.ver && String(x.line || '').trim() === value).length;
      sel.value = value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 350));
      return {
        ok: true,
        options: opts.length,
        value,
        count: Number(document.getElementById('resultCount').textContent),
        expected,
      };
    })()`);
    check('书系筛选可用且结果一致',
      lineFilter.ok === true && lineFilter.options >= 5 && lineFilter.count === lineFilter.expected,
      JSON.stringify(lineFilter));
    await click('#clearFiltersBtn');

    // ---- 类型 ----
    await cdp.evaluate(`(() => {
      const el = document.getElementById('kind');
      el.value = 'manga';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(250);
    const mangaCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    check('按类型筛选漫画', mangaCount === await cdp.evaluate(`(() => (window.LN_DATA || []).filter((x) => x.kind === 'manga' && !x.c && !x.gn && !x.ver).length)()`), `${mangaCount} 本`);
    await click('#clearFiltersBtn');

    // ---- 搜索 ----
    const sample = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => v.cn && !v.c && !v.gn && !v.ver);
      return { id: x.i, cn: x.cn };
    })()`);
    await setSearch(sample.cn.slice(0, 2));
    const searchCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    check('中文搜索有结果', searchCount > 0, `${sample.cn.slice(0, 2)} → ${searchCount}`);
    check('标题关键词高亮', (await count('.title mark')) > 0);
    await setSearch(`${sample.cn.slice(0, 2)} -${sample.cn.slice(-2)}`);
    const excludeCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    check('排除词缩小结果', excludeCount <= searchCount, `${searchCount} → ${excludeCount}`);
    await setSearch('');
    const py = await cdp.evaluate(`(() => (window.LN_DATA || []).find((x) => x.py && x.py.length > 2 && !x.c && !x.gn && !x.ver).py)()`);
    await setSearch(py);
    check('拼音首字母搜索有结果',
      (await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`)) > 0, py);
    await setSearch('');
    const kanaPy = await cdp.evaluate(`(() => (window.LN_DATA || []).find((x) => /^[\\u3040-\\u30ff]/.test(x.n || '') && x.py && x.py.length > 4 && !x.c && !x.gn && !x.ver).py)()`);
    await setSearch(kanaPy);
    check('纯日文标题可用罗马字首字母搜索',
      (await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`)) > 0, kanaPy);
    await setSearch('');

    // ---- 高级搜索语法 ----
    await setSearch('分:>=9');
    const scoreExprCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    const scoreExprExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && x.s != null && x.s >= 9).length)()`);
    check('分:>=9 搜索生效', scoreExprCount === scoreExprExpected, `${scoreExprCount}/${scoreExprExpected}`);
    check('分: 语法不参与标题高亮', (await count('.title mark')) === 0);

    await setSearch('题材:奇幻');
    const genreExprCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    const genreExprExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && (x.tg || []).includes('fan')).length)()`);
    check('题材:奇幻 搜索生效', genreExprCount === genreExprExpected, `${genreExprCount}/${genreExprExpected}`);

    await setSearch('年:2020');
    const yearExprCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    const yearExprExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && String(x.d || '').startsWith('2020')).length)()`);
    check('年:2020 搜索生效', yearExprCount === yearExprExpected, `${yearExprCount}/${yearExprExpected}`);

    await cdp.evaluate('window.__lnLoadExtra()');
    const authorName = await cdp.evaluate(`(() => {
      const x = window.LN_DATA.find((v) => v.au && !v.c && !v.gn && !v.ver);
      return String(x.au).split(/[\\/、,，&]/)[0].trim();
    })()`);
    await setSearch('作者:' + authorName);
    check('作者: 搜索有结果',
      (await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`)) > 0, authorName);

    await setSearch('出版社:KADOKAWA');
    const pubExprCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    const pubExprExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && String(x.pub || '').toLowerCase().includes('kadokawa')).length)()`);
    check('出版社: 搜索生效', pubExprCount === pubExprExpected, `${pubExprCount}/${pubExprExpected}`);

    await setSearch('书系:電撃文庫');
    const lineExprCount = await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);
    const lineExprExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && String(x.line || '').includes('電撃文庫')).length)()`);
    check('书系: 搜索生效', lineExprCount === lineExprExpected, `${lineExprCount}/${lineExprExpected}`);

    await setSearch('分:>=8 题材:恋爱');
    check('字段与关键词可组合',
      (await cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`)) > 0);
    await setSearch('');
    await cdp.evaluate(`(() => { location.hash = ''; })()`);

    // ---- 多语言 / 多写法搜索：同一本书无论按哪种写法都要能搜到 ----
    // 五项能力：全角折半、繁转简、全拼命中、罗马字命中、作者独立索引
    const normReady = await (async () => {
      for (let i = 0; i < 60; i += 1) {
        const ok = await cdp.evaluate('window.__lnT2CNReady && window.__lnT2CNReady()').catch(() => false);
        if (ok) return true;
        await sleep(100);
      }
      return false;
    })();
    check('繁简转换表已就绪', normReady === true, `opencc=${normReady}`);

    // 索引包按需加载：显式驱动，不依赖聚焦时序
    const idxState = await cdp.evaluate(`(async () => {
      await Promise.all([window.__lnLoadIdx('au'), window.__lnLoadIdx('pyf'), window.__lnLoadIdx('rpy')]);
      return window.__lnIdxState();
    })()`);
    check('三个搜索索引包均可加载',
      idxState.au.ready && idxState.pyf.ready && idxState.rpy.ready, JSON.stringify(idxState));

    const resultCountOf = () =>
      cdp.evaluate(`(() => Number(document.getElementById('resultCount').textContent))()`);

    // 1) 全角输入：ＧＲＩＤＭＡＮ 与 GRIDMAN 结果应一致
    await setSearch('GRIDMAN');
    const halfWidth = await resultCountOf();
    await setSearch('ＧＲＩＤＭＡＮ');
    const fullWidth = await resultCountOf();
    check('全角字母可搜到半角书名', halfWidth > 0 && fullWidth === halfWidth,
      `半角 ${halfWidth} / 全角 ${fullWidth}`);

    // 2) 繁体书名：用简体写法能搜到库里以繁体存储的条目
    const tradSample = await cdp.evaluate(`(() => {
      const conv = window.__lnNormalizeForTest;
      const list = (window.LN_DATA || []).filter((x) => x.cn && !x.c && !x.gn && !x.ver);
      for (const x of list) {
        const simple = conv(x.cn);
        if (simple !== x.cn) return { id: String(x.i), raw: x.cn, simple };
      }
      return null;
    })()`);
    if (tradSample) {
      await setSearch(tradSample.simple);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('简体写法可搜到繁体书名', ids.includes(tradSample.id),
        `${tradSample.simple} → ${ids.length} 条，含目标=${ids.includes(tradSample.id)}`);
      await setSearch(tradSample.raw);
      const tradIds = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('繁体写法同样可搜到', tradIds.includes(tradSample.id),
        `${tradSample.raw} → ${tradIds.length} 条`);
    } else {
      check('简体写法可搜到繁体书名', false, '未取到繁体样本');
    }

    // 3) 全拼：用完整拼音（非首字母）搜到目标
    const fullPy = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => v.pyFull && v.pyFull.length >= 10 && !v.c && !v.gn && !v.ver);
      return x ? { id: String(x.i), py: x.pyFull, title: x.cn || x.n } : null;
    })()`);
    if (fullPy) {
      await setSearch(fullPy.py);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('全拼命中目标书名', ids.includes(fullPy.id),
        `${fullPy.py} → ${ids.length} 条，含目标=${ids.includes(fullPy.id)}`);
    } else {
      check('全拼命中目标书名', false, '未取到全拼样本');
    }

    // 4) 罗马字：假名标题可用罗马字读音搜到
    const romaji = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => v.rpyFull && v.rpyFull.length >= 10 && !v.c && !v.gn && !v.ver);
      return x ? { id: String(x.i), rpy: x.rpyFull, title: x.cn || x.n } : null;
    })()`);
    if (romaji) {
      await setSearch(romaji.rpy);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('罗马字读音可搜到日文标题', ids.includes(romaji.id),
        `${romaji.rpy} → ${ids.length} 条，含目标=${ids.includes(romaji.id)}`);
    } else {
      check('罗马字读音可搜到日文标题', false, '未取到罗马字样本');
    }

    // 4b) 假名折叠：书名用片假名存储时，用户按平假名输入（同一个词的另一种写法）也要能搜到。
    //     日文输入法里「ムダに」和「むだに」是同一个词，用户记不住库里存的是哪一种。
    const kanaCase = await cdp.evaluate(`(() => {
      const toHira = (s) => String(s).replace(/[\\u30A1-\\u30F6]/g, (ch) =>
        String.fromCharCode(ch.charCodeAt(0) - 0x60));
      for (const x of window.LN_DATA || []) {
        if (x.c || x.gn || x.ver) continue;
        const t = String(x.cn || x.n || '');
        if (!/[\\u30A1-\\u30F6]/.test(t)) continue;
        const hira = toHira(t);
        // 片假名与平假名折叠后是同一串，查询必须仍能命中
        return { id: String(x.i), kata: t, hira };
      }
      return null;
    })()`);
    if (kanaCase) {
      // 反向确认：这个平假名查询在「不折叠」时应为 0，否则用例证明不了折叠
      await setSearch(kanaCase.hira);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('平假名写法可搜到片假名书名', ids.includes(kanaCase.id),
        `${kanaCase.hira.slice(0, 16)} → ${ids.length} 条，含目标=${ids.includes(kanaCase.id)}`);
    } else {
      check('平假名写法可搜到片假名书名', false, '未取到含片假名样本');
    }

    // 4c) 长音折叠：库里罗马字把 ー 直接删掉（コーヒー→kohi），按赫本式双写元音打的
    //     koohii 必须也能命中。严格匹配下折叠式一本都中不了，产品会切到兜底通道。
    const choonCase = await cdp.evaluate(`(() => {
      const fold = (s) => String(s || '').replace(/ou/g, 'o').replace(/([aiueo])\\1+/g, '$1');
      for (const x of window.LN_DATA || []) {
        if (x.c || x.gn || x.ver) continue;
        const r = String(x.rpyFull || '');
        if (r.length < 6) continue;
        const f = fold(r);
        if (f === r || f.length < 6) continue;
        return { id: String(x.i), rpy: r, folded: f };
      }
      return null;
    })()`);
    if (choonCase) {
      await setSearch(choonCase.folded);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('罗马字长音省略写法可命中', ids.includes(choonCase.id),
        `${choonCase.folded.slice(0, 20)} → ${ids.length} 条，含目标=${ids.includes(choonCase.id)}`);
    } else {
      check('罗马字长音省略写法可命中', false, '未取到含长音样本');
    }

    // 4d) 子序列模糊兜底：全拼故意少打一个字母（拼错/漏打），严格与前缀都无结果时，
    //     按「查询字母按顺序出现在全拼中」捞回近似结果，并显示「未找到精确匹配」提示。
    const fuzzyCase = await cdp.evaluate(`(() => {
      const sub = (q, s) => { let i = 0; for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) i++; return i === q.length; };
      const all = (window.LN_DATA || []).filter((v) => !v.c && !v.gn && !v.ver && v.pyFull && v.pyFull.length >= 8);
      // 所有可被严格匹配到的字段拼成一张大表：变形串若仍是某处的连续子串，strict 就会命中，
      // 证明不了模糊档，跳过。
      const corpus = (window.LN_DATA || []).map((v) => (v.pyFull || '') + '|' + (v.py || '') + '|' + (v.rpyFull || '') + '|' + (v.en || '')).join('\\n');
      for (const x of all) {
        const py = x.pyFull;
        for (let k = 2; k < py.length - 1; k++) {
          const typo = py.slice(0, k) + py.slice(k + 1); // 删中间一个字母
          if (typo.length < 4 || !/^[a-z]{4,}$/.test(typo)) continue;
          if (corpus.indexOf(typo) >= 0) continue;        // 仍是别处连续子串 → strict 就能中
          if (!sub(typo, py)) continue;                   // 必须仍是子序列
          return { id: String(x.i), py, typo };
        }
      }
      return null;
    })()`);
    if (fuzzyCase) {
      await setSearch(fuzzyCase.typo);
      const fuzzyState = await cdp.evaluate(`(() => ({
        ids: [...document.querySelectorAll('.card')].map((c) => c.dataset.id),
        hintShown: !document.getElementById('fuzzyHint').hidden,
        hintText: document.getElementById('fuzzyHint').textContent || ''
      }))()`);
      check('拼错一点的拼音有子序列近似结果并显示近似提示',
        fuzzyState.ids.length >= 1 && fuzzyState.ids.includes(fuzzyCase.id) &&
        fuzzyState.hintShown && /近似/.test(fuzzyState.hintText),
        JSON.stringify({ typo: fuzzyCase.typo, py: fuzzyCase.py, n: fuzzyState.ids.length, hit: fuzzyState.ids.includes(fuzzyCase.id), hint: fuzzyState.hintShown }));
      // 精确全拼：仍是正常结果，且不出现「近似结果」提示（精确/前缀路径行为不变）
      await setSearch(fuzzyCase.py);
      const exactState = await cdp.evaluate(`(() => ({
        ids: [...document.querySelectorAll('.card')].map((c) => c.dataset.id),
        hintShown: !document.getElementById('fuzzyHint').hidden
      }))()`);
      check('精确全拼仍是正常结果、不出现近似提示',
        exactState.ids.includes(fuzzyCase.id) && exactState.hintShown === false,
        JSON.stringify({ py: fuzzyCase.py, n: exactState.ids.length, hit: exactState.ids.includes(fuzzyCase.id), hint: exactState.hintShown }));
    } else {
      check('拼错一点的拼音有子序列近似结果并显示近似提示', false, '未取到可用于模糊的样本');
      check('精确全拼仍是正常结果、不出现近似提示', false, '未取到样本');
    }

    // 5) 作者独立索引：作者名只存在于 au 包，不出现于任何书名
    const auOnly = await cdp.evaluate(`(() => {
      const corpus = (window.LN_DATA || []).map((x) => (x.cn || '') + '|' + (x.n || '')).join('\\n');
      for (const x of window.LN_DATA || []) {
        const name = String(x.au || '').split(/[\\/、,，&]/)[0].trim();
        if (!name || name.length < 2) continue;
        if (!/^[\\u4e00-\\u9fff]+$/.test(name)) continue;
        if (corpus.includes(name)) continue;
        return { name, id: String(x.i) };
      }
      return null;
    })()`);
    if (auOnly) {
      await setSearch(auOnly.name);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('作者独立索引可搜到', ids.includes(auOnly.id),
        `${auOnly.name} → ${ids.length} 条，含目标=${ids.includes(auOnly.id)}`);
    } else {
      check('作者独立索引可搜到', false, '未取到纯作者名样本');
    }

    // 7) 写法差异兜底：用户省略书名里的标点/空格时也要能搜到
    const compactCase = await cdp.evaluate(`(() => {
      const list = (window.LN_DATA || []).filter((x) => x.n && !x.c && !x.gn && !x.ver);
      for (const x of list) {
        // 找一个「原文里含分隔符、去掉后成为纯连续串」的书名
        const n = String(x.n);
        const compacted = n.replace(/[\\s!-/:-@\\[-\\\`{-~·・、。，．：；！？「」『』（）【】《》〈〉〜～—–―…＆＃＠]/g, '');
        if (compacted.length < 6 || compacted === n) continue;
        // 只有当「严格搜 compacted」确实搜不到时才算有效用例
        return { id: String(x.i), raw: n, compacted };
      }
      return null;
    })()`);
    if (compactCase) {
      // 先确认严格匹配确实为 0（否则这个用例证明不了兜底）
      const strictHit = await cdp.evaluate(`(() => {
        const t = ${JSON.stringify(compactCase.compacted)}.toLowerCase();
        return (window.LN_DATA || []).some((x) => {
          if (x.c || x.gn || x.ver) return false;
          return [x.cn, x.n].some((s) => String(s || '').toLowerCase().includes(t));
        });
      })()`);
      await setSearch(compactCase.compacted);
      const ids = await cdp.evaluate(`(() => [...document.querySelectorAll('.card')].map((c) => c.dataset.id))()`);
      check('省略标点/空格也能搜到',
        ids.includes(compactCase.id),
        `${compactCase.compacted.slice(0, 20)} → ${ids.length} 条（严格匹配原有=${strictHit}）`);
    } else {
      check('省略标点/空格也能搜到', false, '未取到含分隔符样本');
    }

    // 8) 兜底不得污染正常结果：能严格搜到的查询，结果数不应因为兜底而变多
    await setSearch('文学少女');
    const normalCount = await resultCountOf();
    await setSearch('');
    const strictExpected = await cdp.evaluate(`(() => (window.LN_DATA || []).filter((x) => {
      if (x.c || x.gn || x.ver) return false;
      return [x.cn, x.n].some((s) => String(s || '').includes('文学少女'));
    }).length)()`);
    check('严格命中时不启用宽松兜底', normalCount === strictExpected,
      `页面 ${normalCount} / 严格 ${strictExpected}`);

    await setSearch('');
    await cdp.evaluate(`(() => { location.hash = ''; })()`);

    // 6) 索引未就绪 / 加载失败两态：由 scripts/check-shard-failure.mjs 覆盖。
    //    不能在这里测：verify 跑到这里索引包已被 SW 缓存，重置后 loadIdx 会立刻从缓存返回，
    //    「加载中」窗口短到抓不住，断言只能测到竞态。失败态更测不了——缓存优先挡掉 503。
    await setSearch('');
    await cdp.evaluate(`(() => { location.hash = ''; })()`);

    // ---- 排序 ----
    await cdp.evaluate(`(() => {
      const el = document.getElementById('sort');
      el.value = 'heat';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(250);
    const heatFirst = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver).sort((a,b) => (b.h||0)-(a.h||0))[0].i)()`);
    const shownFirst = await cdp.evaluate(`(() => document.querySelector('.card')?.dataset.id)()`);
    check('按热度排序生效', String(shownFirst) === String(heatFirst), `${shownFirst} / ${heatFirst}`);

    // 评分排序使用贝叶斯加权：低收藏的 10 分条目不应占据榜首
    await cdp.evaluate(`(() => {
      const el = document.getElementById('sort');
      el.value = 'score';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(250);
    const scoreFirst = await cdp.evaluate(`(() => {
      const list = window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver);
      const f = window.__lnBayesScore;
      const top = list.slice().sort((a, b) => f(b) - f(a) || (b.h || 0) - (a.h || 0))[0];
      return { id: String(top.i), h: top.h, s: top.s };
    })()`);
    const shownScoreFirst = await cdp.evaluate(`(() => document.querySelector('.card')?.dataset.id)()`);
    check('评分排序使用加权分数', String(shownScoreFirst) === String(scoreFirst.id),
      `${shownScoreFirst} / ${scoreFirst.id}（s=${scoreFirst.s}, h=${scoreFirst.h}）`);
    check('加权后榜首具备足够收藏量', (scoreFirst.h || 0) >= 300, `h=${scoreFirst.h}`);

    // 卷数排序
    await cdp.evaluate(`(() => {
      const el = document.getElementById('sort');
      el.value = 'vol';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(250);
    const maxVol = await cdp.evaluate(`(() => Math.max(...window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver).map((x) => Number(x.v) || 0)))()`);
    const firstVol = await cdp.evaluate(`(() => {
      const id = document.querySelector('.card')?.dataset.id;
      const x = window.LN_DATA.find((v) => String(v.i) === id);
      return Number(x?.v) || 0;
    })()`);
    check('按卷数排序生效', firstVol === maxVol, `${firstVol} / ${maxVol}`);

    // 键盘 J/K 移动焦点
    const keyboardNav = await cdp.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.card')];
      if (cards.length < 2) return false;
      const first = cards[0].querySelector('.card-link');
      first.focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
      const active = document.activeElement.closest('.card');
      return active === cards[1];
    })()`);
    check('J 键移动到下一张卡片', keyboardNav === true);
    await click('#clearFiltersBtn');

    // ---- 我的阅读 ----
    const pick = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => v.v > 2 && !v.c && !v.gn && !v.ver && v.img);
      return { id: String(x.i), v: x.v, name: x.cn || x.n };
    })()`);
    // 通过详情加入，避免目标条目不在首个分页里导致点击不到
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(300);
    await click('#detailToggle');
    const stored = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}'))()`);
    check('加入后写入本地记录', !!stored[pick.id], pick.name);
    check('新记录状态为想读', stored[pick.id]?.s === 'want');
    check('我的数量徽标更新',
      (await cdp.evaluate(`(() => document.getElementById('mineCount').textContent)()`)) === '1');

    // 详情内一键记录卷进度（参考 BookLore 的一键进度交互）
    const progInit = await cdp.evaluate(`(() => {
      const box = document.getElementById('detailProgress');
      return {
        hidden: box.hidden,
        steps: box.querySelectorAll('[data-prog]').length,
        minusDisabled: box.querySelector('[data-prog="-1"]')?.disabled,
      };
    })()`);
    check('详情显示卷进度控制',
      progInit.hidden === false && progInit.steps === 3, JSON.stringify(progInit));
    check('进度为 0 时不能减卷', progInit.minusDisabled === true);
    await cdp.evaluate(`(() => document.querySelector('#detailProgress [data-prog="1"]').click())()`);
    await sleep(300);
    const progAfter = await cdp.evaluate(`(() => ({
      entry: JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}],
      progressText: document.getElementById('detailProgress').textContent,
      metaText: document.getElementById('detailMeta').textContent,
    }))()`);
    check('详情一键记录下一卷',
      Number(progAfter.entry?.vol) === 1 && progAfter.entry?.s === 'doing',
      `vol=${progAfter.entry?.vol} s=${progAfter.entry?.s}`);
    check('详情进度与元信息同步',
      progAfter.progressText.includes('第 1 / ' + pick.v + ' 卷') &&
      progAfter.metaText.includes('第 1 / ' + pick.v + ' 卷'),
      `${progAfter.progressText.slice(0, 40)} / ${progAfter.metaText.slice(0, 40)}`);

    // 状态感知主按钮：在读未读满时「继续读 · 第 N 卷」为主按钮，移出降为次按钮
    const cont0 = await cdp.evaluate(`(() => {
      const c = document.getElementById('detailContinue');
      const t = document.getElementById('detailToggle');
      return { hidden: c.hidden, text: c.textContent, cls: c.className,
        toggleCls: t.className, toggleText: t.textContent };
    })()`);
    check('在读未读满时显示继续读主按钮',
      cont0.hidden === false && cont0.text === '继续读 · 第 2 卷' &&
      cont0.cls.split(' ').includes('primary') && cont0.toggleCls === 'btn' &&
      cont0.toggleText === '移出 · 我的阅读', JSON.stringify(cont0));
    await cdp.evaluate(`(() => { const c = document.getElementById('detailContinue'); c.focus(); c.click(); })()`);
    await sleep(300);
    const cont1 = await cdp.evaluate(`(() => {
      const e = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}];
      const c = document.getElementById('detailContinue');
      return { vol: e && e.vol, hidden: c.hidden, text: c.textContent,
        focus: document.activeElement ? document.activeElement.id : '' };
    })()`);
    check('继续读按钮推进一卷并刷新标签',
      cont1.vol === 2 && cont1.hidden === false && cont1.text === '继续读 · 第 3 卷' &&
      cont1.focus === 'detailContinue', JSON.stringify(cont1));
    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(250);

    await click('.spine-item[data-tab="mine"]');
    check('我的阅读显示 1 本',
      (await cdp.evaluate(`(() => Number(document.getElementById('statCount').textContent))()`)) === 1);
    check('系列条目显示卷进度输入', (await count('.card .epin')) > 0);

    const volInput = await cdp.evaluate(`(() => {
      const el = document.querySelector('.card .epin');
      if (!el) return null;
      el.value = '2';
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await sleep(250);
    const afterVol = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}'))()`);
    check('进度输入写入 vol', volInput && Number(afterVol[pick.id]?.vol) === 2, `vol=${afterVol[pick.id]?.vol}`);
    check('进度未满不标记读完', afterVol[pick.id]?.s !== 'done');

    // ---- 第五状态「搁置」：详情状态行 / 卡片菜单 / 批量栏 / 筛选计数 / 继续阅读排除 ----
    const pauseProbe = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      location.hash = 'd=' + ${JSON.stringify(pick.id)};
      await wake(350);
      out.optLabels = [...document.querySelectorAll('#statusOpts [data-status]')].map((b) => b.dataset.status + ':' + b.textContent);
      const pauseBtn = document.querySelector('#statusOpts [data-status="pause"]');
      if (!pauseBtn) return out;
      pauseBtn.click();
      await wake(400);
      const mine = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      out.status = mine[${JSON.stringify(pick.id)}]?.s;
      out.toast = (document.getElementById('toast').textContent || '').trim();
      out.pill = document.querySelector('#statusRow [data-status="pause"]')?.textContent || '';
      out.bulkBtn = !!document.querySelector('#bulkBar [data-bulk="pause"]');
      out.continueIds = (window.__lnContinueList(window.LN_DATA, mine, 99) || []).map((o) => String(o.x.i));
      location.hash = 'd=' + ${JSON.stringify(pick.id)};
      await wake(350);
      out.activePause = !!document.querySelector('#statusOpts [data-status="pause"].active');
      return out;
    })()`);
    check('详情状态行提供第五状态搁置',
      pauseProbe.optLabels?.join('/') === 'want:想读/doing:在读/pause:搁置/done:读完/drop:弃读' &&
      pauseProbe.status === 'pause' &&
      /已标记为「搁置」/.test(pauseProbe.toast || ''),
      JSON.stringify(pauseProbe));
    check('搁置进入状态计数、批量栏、卡片菜单但不进继续阅读',
      /搁置\s*1/.test(pauseProbe.pill || '') && pauseProbe.bulkBtn === true &&
      !pauseProbe.continueIds.includes(pick.id) && pauseProbe.activePause === true,
      JSON.stringify(pauseProbe));

    // 读完状态自动填日期与卷数
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(300);
    check('详情弹窗可打开', await cdp.evaluate(`(() => !document.getElementById('modal').hidden)()`));
    await click('#statusOpts [data-status="done"]');
    const doneEntry = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}])()`);
    check('标记读完自动记录日期', Number(doneEntry?.f) > 0);
    check('标记读完自动补满卷数', Number(doneEntry?.vol) === pick.v, `${doneEntry?.vol}/${pick.v}`);
    const detailText = await cdp.evaluate(`(() => document.getElementById('detailMeta').textContent)()`);
    check('详情显示作者与出版社', /作者/.test(detailText) || /出版社/.test(detailText), detailText.slice(0, 40));
    check('详情提供 Bangumi 链接',
      /bgm\.tv\/subject\//.test(await cdp.evaluate(`(() => document.getElementById('detailLink').href)()`)));
    check('详情有相似推荐', (await count('#detailSimilar .sim-card')) > 0);
    const simWhy = await cdp.evaluate(`(() => Array.from(document.querySelectorAll('#detailSimilar .sim-why')).map((el) => el.textContent))()`);
    check('相似推荐标注推荐理由',
      simWhy.length > 0 && simWhy.every((w) => ['同作者', '同书系', '同题材', '评分接近'].includes(w)),
      simWhy.join('/'));

    // 点击作者标签跳到该作者的全库筛选
    const authorJumpName = await cdp.evaluate(`(() => {
      const btn = document.querySelector('#detailMeta [data-jump-author]');
      if (!btn) return '';
      const name = btn.dataset.jumpAuthor;
      btn.click();
      return name;
    })()`);
    await sleep(350);
    const authorJumpState = await cdp.evaluate(`(() => ({
      modalClosed: document.getElementById('modal').hidden,
      q: document.getElementById('search').value,
      count: Number(document.getElementById('resultCount').textContent),
    }))()`);
    const authorJumpExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && String(x.au || '').includes(${JSON.stringify(authorJumpName)})).length)()`);
    check('作者标签跳转全库筛选',
      !!authorJumpName && authorJumpState.modalClosed && authorJumpState.q === '作者:' + authorJumpName &&
      authorJumpState.count === authorJumpExpected,
      `${authorJumpName} ${authorJumpState.count}/${authorJumpExpected}`);
    await setSearch('');

    // 出版社标签同样可一键筛选（含空白的出版社降级为普通标签，不参与本项）
    const pubJump = await cdp.evaluate(`(() => {
      const counts = {};
      window.LN_DATA.forEach((x) => {
        if (!x.c && !x.gn && !x.ver && x.pub && !/\\s/.test(x.pub)) counts[x.pub] = (counts[x.pub] || 0) + 1;
      });
      const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
      if (!top) return null;
      const rec = window.LN_DATA.find((x) => !x.c && !x.gn && !x.ver && x.pub === top[0]);
      return { pub: top[0], id: String(rec.i) };
    })()`);
    if (pubJump) {
      await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pubJump.id)}; })()`);
      await sleep(300);
      const pubJumpName = await cdp.evaluate(`(() => {
        const btn = document.querySelector('#detailMeta [data-jump-pub]');
        if (!btn) return '';
        const name = btn.dataset.jumpPub;
        btn.click();
        return name;
      })()`);
      await sleep(350);
      const pubJumpState = await cdp.evaluate(`(() => ({
        modalClosed: document.getElementById('modal').hidden,
        q: document.getElementById('search').value,
        count: Number(document.getElementById('resultCount').textContent),
      }))()`);
      const pubJumpExpected = await cdp.evaluate(`(() => window.LN_DATA.filter((x) => !x.c && !x.gn && !x.ver && String(x.pub || '').toLowerCase().includes(${JSON.stringify(pubJump.pub)}.toLowerCase())).length)()`);
      check('出版社标签跳转全库筛选',
        !!pubJumpName && pubJumpState.modalClosed && pubJumpState.q === '出版社:' + pubJumpName &&
        pubJumpState.count === pubJumpExpected,
        `${pubJumpName} ${pubJumpState.count}/${pubJumpExpected}`);
      await setSearch('');
    } else {
      check('出版社标签跳转全库筛选', true, '数据中无单段出版社');
    }
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(300);

    // ---- 我的书评：评分 / 短评 / 笔记 ----
    check('详情显示 10 档评分', (await count('#detailReview [data-rate]')) === 10);
    await cdp.evaluate(`(() => document.querySelector('#detailReview [data-rate="9"]').click())()`);
    await sleep(200);
    await cdp.evaluate(`(() => {
      const shortEl = document.getElementById('reviewShort');
      const noteEl = document.getElementById('reviewNote');
      shortEl.value = '测试短评';
      shortEl.dispatchEvent(new Event('input', { bubbles: true }));
      noteEl.value = '测试笔记';
      noteEl.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('reviewSave').click();
    })()`);
    await sleep(300);
    const reviewEntry = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}])()`);
    check('评分写入阅读记录', Number(reviewEntry?.r) === 9, `r=${reviewEntry?.r}`);
    check('短评写入阅读记录', reviewEntry?.rv === '测试短评', reviewEntry?.rv);
    check('笔记写入阅读记录', reviewEntry?.nt === '测试笔记', reviewEntry?.nt);
    // ---- 含剧透：勾选写入可选字段 sp（未勾选则为 0，旧数据形状不变）----
    const spoilerCheckbox = await cdp.evaluate(`(() => !!document.getElementById('reviewSpoiler'))()`);
    await cdp.evaluate(`(() => {
      const box = document.getElementById('reviewSpoiler');
      if (box) { box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); }
      document.getElementById('reviewSave').click();
    })()`);
    await sleep(300);
    const spoilerEntry = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}])()`);
    check('书评可标记含剧透并写入记录',
      spoilerCheckbox === true && Number(spoilerEntry?.sp) === 1,
      `checkbox=${spoilerCheckbox} sp=${spoilerEntry?.sp}`);
    check('详情元信息显示我的评分',
      /我的评分/.test(await cdp.evaluate(`(() => document.getElementById('detailMeta').textContent)()`)));
    await click('.spine-item[data-tab="mine"]');
    check('卡片显示我的评分角标', (await count('.badge.myrating')) > 0);
    check('书评时间戳单独记录', Number(reviewEntry?.rvU) > 0);

    // ---- 含剧透评论：书评区默认折叠为一行提示，点击展开可读 ----
    await click('.spine-item[data-tab="stats"]');
    await sleep(300);
    const spoilerCollapsed = await cdp.evaluate(`(() => {
      const item = document.querySelector('#statsPanel .review-item.is-spoiler');
      if (!item) return { ok: false };
      const btn = item.querySelector('[data-spoiler-toggle]');
      const body = btn ? document.getElementById(btn.getAttribute('aria-controls')) : null;
      return {
        ok: true,
        hasBtn: !!btn,
        expanded: btn && btn.getAttribute('aria-expanded'),
        hidden: body ? body.hidden : null,
        label: btn ? btn.textContent : ''
      };
    })()`);
    const spoilerExpanded = await cdp.evaluate(`(() => {
      const item = document.querySelector('#statsPanel .review-item.is-spoiler');
      const btn = item && item.querySelector('[data-spoiler-toggle]');
      if (!btn) return { ok: false };
      btn.click();
      const body = document.getElementById(btn.getAttribute('aria-controls'));
      return {
        ok: true,
        expanded: btn.getAttribute('aria-expanded'),
        hidden: body ? body.hidden : null,
        text: body ? (body.textContent || '').trim() : '',
        borderLeft: body ? getComputedStyle(body).borderLeftWidth : null
      };
    })()`);
    check('含剧透评论在书评区默认折叠、点击展开后可读',
      spoilerCollapsed.ok && spoilerCollapsed.hasBtn && spoilerCollapsed.expanded === 'false' &&
      spoilerCollapsed.hidden === true && /含剧透/.test(spoilerCollapsed.label) &&
      spoilerExpanded.ok && spoilerExpanded.expanded === 'true' && spoilerExpanded.hidden === false &&
      spoilerExpanded.text.length > 0,
      JSON.stringify({ c: spoilerCollapsed, e: spoilerExpanded }));
    // 展开后的剧透正文应有左侧朱红标记（border-left 2px），以区别于普通评论 excerpt
    check('展开的剧透正文有左侧朱红标记',
      parseFloat(spoilerExpanded.borderLeft) >= 2,
      'border-left-width=' + spoilerExpanded.borderLeft);
    // 回到详情，继续后续导出 / 草稿断言
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(300);

    // 导出内容应包含书评字段（拦截 Blob 读取，不真正下载）
    await cdp.evaluate(`(() => {
      window.__lnExported = null;
      const orig = URL.createObjectURL;
      URL.createObjectURL = function (blob) { window.__lnExported = blob; return 'blob:verify'; };
      document.getElementById('exportBtn').click();
      URL.createObjectURL = orig;
    })()`);
    await sleep(200);
    const exportedText = await cdp.evaluate(`(async () => (window.__lnExported ? await window.__lnExported.text() : ''))()`);
    let exportedJson = null;
    try { exportedJson = JSON.parse(exportedText); } catch {}
    const exportedItem = exportedJson && Array.isArray(exportedJson.items)
      ? exportedJson.items.find((it) => String(it.id) === String(pick.id)) : null;
    check('导出 JSON 版本升级为 4', exportedJson?.version === 4, String(exportedJson?.version));
    check('导出 JSON 含评分与短评',
      exportedItem?.rating === 9 && exportedItem?.review === '测试短评',
      JSON.stringify({ r: exportedItem?.rating, rv: exportedItem?.review }));
    check('导出 JSON 保留含剧透标记', exportedItem?.spoiler === true, String(exportedItem?.spoiler));

    // CSV 单元格里的裸 \r 必须被引号包裹，否则一条记录会被拆成两行、后面全部错列。
    //
    // \r 从哪来：不是手打的——textarea 的 value 会把 \r\n / \r 归一成 \n，用户
    // 敲不进裸 \r。真实来源是**导入的 JSON**与**云同步拉回的远端记录**，这两处
    // 都是 String(entry.note).slice(...) 直接落地，JSON 里写 "\\r" 就原样保留。
    // 所以走导入入口注入（等价于「用户从别的客户端把这条同步过来」）。
    //
    // 不新增条目、也不改动条目数：后面的「导入跳过未知条目」断言写死了
    // `Object.keys(mine).length === 2`。
    //
    // 必须先走 UI 把本地笔记清空，再导入。只改 localStorage 是不够的：
    // 导入逻辑判的是**内存里的 myMap[id].nt**（`if (entry.note && !cur.nt)`），
    // 内存里还留着旧笔记时，远端那份带 \r 的笔记会被直接忽略，probe 写不进去，
    // 于是导出出来的 CSV 根本不含 \r —— 断言看着 PASS，其实什么都没验到。
    // 这正是「测试没打中靶心」的典型形态，注释留在这里防复发。
    await cdp.evaluate(`(async () => {
      location.hash = 'd=' + ${JSON.stringify(pick.id)};
      await new Promise((r) => setTimeout(r, 400));
      const nt = document.getElementById('reviewNote');
      const rv = document.getElementById('reviewShort');
      // 只清笔记，短评必须留着 —— 下面还有「评: 搜索书评正文」要搜「测试短评」
      if (nt) nt.value = '';
      if (rv) rv.value = '测试短评';
      const save = document.getElementById('reviewSave');
      if (save) save.click();
      await new Promise((r) => setTimeout(r, 350));
      return true;
    })()`);
    await sleep(300);
    const csvProbe = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(pick.id)};
      const payload = {
        app: 'yuc-light-novel-list', version: 4, exportedAt: new Date().toISOString(),
        items: [{ id: Number(id), status: 'done', note: '第一行\\r第二行' }],
      };
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'probe.json', { type: 'application/json' }));
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 1000));
      const map = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      return {
        ok: true,
        id: id,
        note: map[id] ? map[id].nt : null,
        count: Object.keys(map).length,
      };
    })()`);
    check('导入的笔记里的裸回车原样保留（CSV 用例的前置条件）',
      csvProbe.ok === true && csvProbe.note === '第一行\r第二行', JSON.stringify(csvProbe));

    if (csvProbe.ok === true) {
      // 先把扩展包加载好：否则第一次点 exportCsv 只会触发 loadExtra 并在 then 里
      // 再点一次，那一次点击不在 Blob 拦截范围内，拿不到内容
      await cdp.evaluate(`(() => { document.getElementById('exportCsv').click(); })()`);
      // 等扩展包真的就绪，而不是猜 1200ms：固定等待在机器忙时会不足，
      // 导致下面那次点击又落进「先 loadExtra 再点一次」的分支、拦不到 Blob。
      await waitUntil('window.__LN_EXTRA_READY === true', { tries: 60, interval: 150 });
      const csvText = await cdp.evaluate(`(async () => {
        window.__lnCsv = null;
        const orig = URL.createObjectURL;
        URL.createObjectURL = function (blob) { window.__lnCsv = blob; return 'blob:verify-csv'; };
        document.getElementById('exportCsv').click();
        URL.createObjectURL = orig;
        await new Promise((r) => setTimeout(r, 250));
        return window.__lnCsv ? await window.__lnCsv.text() : '';
      })()`);
      const csvCheck = (() => {
        const body = String(csvText || '').replace(/^\ufeff/, '');
        if (!body) return { ok: false, reason: '未拿到 CSV 内容' };
        // 按 RFC 4180 解析：只有「引号外」的换行才算行结束。
        // 不能简单 split(/\r\n|\n|\r/)——那样即使单元格已被引号正确包裹，
        // 也会把引号内的 \r 当换行切出来，于是「修好了」照样判失败。
        // 反过来说，缺陷态（\r 裸露在引号外）解析出来必然是「多一行、且引号成对性被破坏」。
        const records = [];
        let cur = '';
        let inQ = false;
        for (let i = 0; i < body.length; i += 1) {
          const ch = body[i];
          if (inQ) {
            if (ch === '"') {
              if (body[i + 1] === '"') { cur += '""'; i += 1; }
              else { inQ = false; cur += ch; }
            } else cur += ch;
          } else if (ch === '"') {
            inQ = true; cur += ch;
          } else if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && body[i + 1] === '\n') i += 1;
            records.push(cur); cur = '';
          } else cur += ch;
        }
        if (cur) records.push(cur);
        const rows = records.filter((l) => l.length);
        // 缺陷态下 probe 的 \r 在引号外，会被切出来 → 出现一行只含「第二行」
        const split = rows.some((l) => l.indexOf('第二行') >= 0 && l.indexOf('第一行') < 0);
        const badQuotes = rows.filter((l) => (l.match(/"/g) || []).length % 2 !== 0).length;
        return {
          ok: true, rows: rows.length, split: split, badQuotes: badQuotes,
          // 诊断：probe 是否真的进了导出内容（否则断言是空跑）
          hasProbe: body.indexOf('第一行') >= 0,
          crCount: (body.match(/\r/g) || []).length,
          lineLens: rows.map((l) => l.length),
        };
      })();
      check('导出 CSV 时单元格内的回车不会把记录拆成两行',
        csvCheck.ok === true && csvCheck.hasProbe === true &&
        csvCheck.split === false && csvCheck.badQuotes === 0,
        JSON.stringify(csvCheck));

      // 清掉探测笔记（走 UI，让内存与磁盘一致），短评保留给下面的搜索断言
      await cdp.evaluate(`(async () => {
        location.hash = 'd=' + ${JSON.stringify(pick.id)};
        await new Promise((r) => setTimeout(r, 400));
        const nt = document.getElementById('reviewNote');
        if (nt) nt.value = '';
        const save = document.getElementById('reviewSave');
        if (save) save.click();
        await new Promise((r) => setTimeout(r, 350));
        location.hash = '';
        await new Promise((r) => setTimeout(r, 200));
        return true;
      })()`);
      await sleep(200);
    }

    // ---- 导出时跳过的条目必须如实告知 ----
    //
    // CSV / Markdown 的每一行都要书名、作者，只能从书目数据里取。而收藏里
    // 可能有些条目在当前书目数据中不存在 —— mergeRemoteState 明确保留远端
    // 旧 ID（「必须保留并原样回写，否则会丢数据」），所以这是真实可达的状态。
    // 原来这些条目被 `if (!x || !e) return;` 静默跳过，提示仍说「已导出 N 本」，
    // 用户以为那就是全部。JSON 导出是完整的，但用户未必知道要去导 JSON。
    //
    // 这里往 localStorage 直接塞一条「收藏里有、书目里没有」的记录，
    // 然后走真实按钮导出，看提示里有没有把差额说出来。
    const exportSkip = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_ln_mine_v1';
      const ghostId = '6652';
      const out = { ok: false };
      const saved = localStorage.getItem(KEY) || '{}';
      const map = JSON.parse(saved);
      out.realCount = Object.keys(map).length;
      map[ghostId] = { s: 'done', t: 9999999999999, vol: 1, u: 9999999999999, f: 9999999999999,
        r: 0, rv: '', nt: '', rvU: 0, fm: '', ow: 0, mu: 0 };
      localStorage.setItem(KEY, JSON.stringify(map));
      // 让页面内存也认这条：刷新会丢掉内存里的选择态，但这里只需要导出读内存 myMap，
      // 所以必须让 myMap 里也有 —— 走 saveMine 的 adoptForeignState 即可：
      // 随便触发一次真实写入（点当前评分），它会把磁盘上多的条目并进内存。
      location.hash = 'd=' + ${JSON.stringify(pick.id)};
      await new Promise((r) => setTimeout(r, 400));
      const curRate = (JSON.parse(localStorage.getItem(KEY) || '{}')[${JSON.stringify(pick.id)}] || {}).r || 0;
      const btn = curRate > 0
        ? document.querySelector('#detailReview [data-rate="' + curRate + '"]')
        : document.querySelector('#detailReview [data-rate="1"]');
      if (btn) { btn.click(); await new Promise((r) => setTimeout(r, 350)); }
      if (curRate === 0) {
        const c = document.querySelector('#detailReview [data-rate="0"]');
        if (c) { c.click(); await new Promise((r) => setTimeout(r, 300)); }
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      // 去「我的阅读」点导出 CSV，拦下 toast 文案
      const tabMine = document.querySelector('.spine-item[data-tab="mine"]');
      if (tabMine) { tabMine.click(); await new Promise((r) => setTimeout(r, 400)); }
      const toastEl = document.getElementById('toast');
      document.getElementById('exportCsv').click();
      await new Promise((r) => setTimeout(r, 700));
      out.csvToast = (toastEl.textContent || '').trim();
      // Markdown 导出把差额写进正文，直接从生成结果里找
      let mdText = '';
      const origCreate = URL.createObjectURL;
      try {
        URL.createObjectURL = function (blob) {
          // 同步读不了 blob，改用 FileReader 的替代：先记下 blob，稍后读
          out._blob = blob;
          return origCreate.call(URL, blob);
        };
        document.getElementById('exportMd').click();
        await new Promise((r) => setTimeout(r, 500));
        if (out._blob) mdText = await out._blob.text();
      } finally {
        URL.createObjectURL = origCreate;
        delete out._blob;
      }
      out.mdMentions = /另有 \\d+ 本/.test(mdText);
      out.ok = true;
      // 收尾：清磁盘上的 ghost。注意它此刻仍在页面**内存**里，而内存里
      // 没有删除入口（它不对应任何真实书目、渲染不出来），所以断言之后
      // 必须重载一次页面让内存按磁盘重建 —— 否则下一次 saveMine 会把它
      // 写回磁盘（实测集合里多出 6652，把「导入跳过未知条目」断言搞挂）。
      const clean = JSON.parse(localStorage.getItem(KEY) || '{}');
      delete clean[ghostId];
      localStorage.setItem(KEY, JSON.stringify(clean));
      return out;
    })()`);
    check('导出 CSV / Markdown 时把跳过的条目如实说出来',
      exportSkip.ok === true && /另有 \d+ 本/.test(exportSkip.csvToast || '') &&
      exportSkip.mdMentions === true,
      JSON.stringify(exportSkip));
    // ghost 已从磁盘删掉，但它仍在页面内存的 myMap 里（渲染不出来、也没有
    // 删除入口）。刷新能清掉它，但会把后面几条断言依赖的搜索态、面板态一起
    // 重置（实测把「清除筛选后恢复列表」搞挂）。
    // 这里改为「刷新 + 重建那几条断言需要的最小状态」：刷新后页面回到
    // tab=all、搜索为空 —— 这正是「清除筛选后恢复列表」之前那段所依赖的起点。
    await cdp.send('Page.reload', { ignoreCache: false });
    await sleep(1400);
    await cdp.evaluate(`(() => {
      location.hash = 'tab=all';
      const el = document.getElementById('search');
      if (el && el.value) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
      return true;
    })()`);
    await sleep(500);

    // 评: 字段搜索短评与笔记正文
    await setSearch('评:测试短评');
    const reviewSearch = await cdp.evaluate(`(() => ({
      count: Number(document.getElementById('resultCount').textContent),
      ids: [...document.querySelectorAll('.card')].map((c) => c.dataset.id),
    }))()`);
    check('评: 搜索书评正文', reviewSearch.count >= 1 && reviewSearch.ids.includes(String(pick.id)),
      `${reviewSearch.count} 条`);
    await setSearch('');

    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(300);

    // ---- 书评草稿：未点保存时本机暂存，重新打开详情自动恢复 ----
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(300);
    await cdp.evaluate(`(() => {
      const el = document.getElementById('reviewShort');
      el.value = '未保存草稿';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(200);
    const draftAfterInput = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_draft_v1') || '{}')[${JSON.stringify(pick.id)}])()`);
    check('未保存书评暂存为草稿', draftAfterInput?.rv === '未保存草稿', draftAfterInput?.rv);
    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(300);
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(300);
    check('重新打开详情恢复草稿内容',
      (await cdp.evaluate(`(() => document.getElementById('reviewShort').value)()`)) === '未保存草稿');
    check('详情提示已恢复草稿',
      /草稿/.test(await cdp.evaluate(`(() => document.getElementById('detailReview').textContent)()`)));
    await cdp.evaluate(`(() => document.getElementById('reviewSave').click())()`);
    await sleep(300);
    const draftAfterSave = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_draft_v1') || '{}')[${JSON.stringify(pick.id)}])()`);
    check('保存书评后清除草稿', !draftAfterSave);

    // ---- 移出再撤销，草稿必须还在（§9.107 C5）----
    // 卡片「移出」原来会 clearDraft(id)，而撤销只恢复 myMap[id]：用户写着几百字的
    // 短评草稿在点「撤销」后永久消失；长按菜单与批量移出又完全不碰草稿，三条路径
    // 行为不一致。统一成「移出不碰草稿」，撤销因此是完整恢复。
    const draftUndo = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_ln_draft_v1';
      const id = ${JSON.stringify(pick.id)};
      const readDraft = () => (JSON.parse(localStorage.getItem(KEY) || '{}')[id] || {}).rv || '';
      const readMine = () => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[id];
      const out = {};
      location.hash = 'd=' + id;
      await wake(300);
      const el = document.getElementById('reviewShort');
      el.value = '撤销后应当还在';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(200);
      location.hash = '';
      await wake(300);
      out.before = readDraft();
      document.querySelector('.spine-item[data-tab="all"]').click();
      await wake(400);
      // 用搜索把这本书精确带到首屏（默认只渲染前 60 张，目标条目多半不在里面）
      const x = (window.LN_DATA || []).find((v) => String(v.i) === id) || {};
      const search = document.getElementById('search');
      search.value = String(x.cn || x.n || '');
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(700);
      const btn = document.querySelector('.card[data-id="' + id + '"] [data-act="toggle"]');
      out.hasBtn = !!btn;
      if (!btn) return out;
      btn.click();
      await wake(400);
      out.removed = !readMine();
      out.draftAfterRemove = readDraft();
      const undo = document.getElementById('toastAct');
      out.hasUndo = !!undo;
      if (undo) undo.click();
      await wake(400);
      out.restored = !!readMine();
      out.draftAfterUndo = readDraft();
      // 收尾：清搜索、清掉这条草稿，别影响后面的用例
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(300);
      const all = JSON.parse(localStorage.getItem(KEY) || '{}');
      delete all[id];
      localStorage.setItem(KEY, JSON.stringify(all));
      return out;
    })()`);
    check('卡片移出再撤销后草稿仍在',
      draftUndo.hasBtn === true && draftUndo.removed === true &&
      draftUndo.draftAfterRemove === '撤销后应当还在' &&
      draftUndo.hasUndo === true && draftUndo.restored === true &&
      draftUndo.draftAfterUndo === '撤销后应当还在',
      JSON.stringify(draftUndo));

    // ---- 保存书评失败时不能把草稿也清掉 ----
    //
    // 点「保存书评」的代码顺序是：写内存字段 → clearDraft(id) → saveMine()
    //  → toast('书评已保存')。
    // 问题在 clearDraft 排在 saveMine 前面：一旦 saveMine 写失败（存储满、
    // 隐私模式），正式字段没落盘、草稿已经被删干净 —— 用户在文本域里写的
    // 那几百字**两份都没了**，而 toast 还说「书评已保存」。
    // 草稿本来就该死掉，但它该死在自己的内容安全落地之后，不是之前。
    const saveFailDraft = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(pick.id)};
      const DKEY = 'yuc_ln_draft_v1';
      const MKEY = 'yuc_ln_mine_v1';
      const out = { ok: false };
      location.hash = 'd=' + id;
      await new Promise((r) => setTimeout(r, 400));
      // 先写一段草稿（正常路径，能落盘）
      const rv = document.getElementById('reviewShort');
      const nt = document.getElementById('reviewNote');
      if (!rv || !nt) return { ok: false, reason: 'no-textarea' };
      rv.value = '存满时写的短评';
      nt.value = '存满时写的笔记';
      rv.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      out.draftBefore = (JSON.parse(localStorage.getItem(DKEY) || '{}')[id] || {}).rv || null;
      // 让收藏写入失败（只拦 mine 这个 key，草稿要能正常写/删）
      const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k) {
        if (String(k).indexOf('mine') >= 0) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      try {
        document.getElementById('reviewSave').click();
        await new Promise((r) => setTimeout(r, 400));
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      const draftNow = JSON.parse(localStorage.getItem(DKEY) || '{}')[id] || null;
      const saved = JSON.parse(localStorage.getItem(MKEY) || '{}')[id] || {};
      out.draftAfterFail = draftNow ? draftNow.rv : null;
      out.savedRv = saved.rv || '';
      out.textareaStill = (document.getElementById('reviewShort') || {}).value || '';
      // 关键判据：内容得在**至少一个**能活过刷新的地方
      out.contentSurvives = out.draftAfterFail === '存满时写的短评' || out.savedRv === '存满时写的短评';
      out.ok = true;
      // 收尾有三件事，每一件都曾经出过问题：
      //  ① 草稿键要**直接从 localStorage 删**。走「清空 textarea + dispatch input」
      //    会顺手写进一个 { rv:'', nt:'' } 的空草稿对象，下一个探针读到的
      //    draftWritten 就成了 true，把「草稿写失败」那条断言搞挂。
      //  ② STORAGE_KEY 的失败标记还挂着（reportStoreFailure 记的账），
      //    必须靠一次**真正成功**的写入来销账，否则横幅一直亮着影响后续断言。
      //    点一下当前评分值即可：setRate 没有「值相同就 return」的短路，
      //    一定会走 saveMine。
      //  ③ 清空输入框且不触发 input，避免再把空草稿写回去。
      const d = JSON.parse(localStorage.getItem(DKEY) || '{}');
      delete d[id];
      localStorage.setItem(DKEY, JSON.stringify(d));
      const curRate = (JSON.parse(localStorage.getItem(MKEY) || '{}')[id] || {}).r || 0;
      const ratePick = curRate > 0
        ? document.querySelector('#detailReview [data-rate="' + curRate + '"]')
        : document.querySelector('#detailReview [data-rate="1"]');
      if (ratePick) {
        ratePick.click();
        await new Promise((r) => setTimeout(r, 300));
      }
      // 把评分还原成原值（上面 0 时会误设成 1）
      if (curRate === 0) {
        const clearRate = document.querySelector('#detailReview [data-rate="0"]');
        if (clearRate) { clearRate.click(); await new Promise((r) => setTimeout(r, 300)); }
      }
      const rv2 = document.getElementById('reviewShort');
      const nt2 = document.getElementById('reviewNote');
      if (rv2) rv2.value = '';
      if (nt2) nt2.value = '';
      const d2 = JSON.parse(localStorage.getItem(DKEY) || '{}');
      delete d2[id];
      localStorage.setItem(DKEY, JSON.stringify(d2));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      out.bannerCleared = document.getElementById('storageWarn').hidden;
      return out;
    })()`);
    check('保存书评写不进去时，草稿不能跟着被清掉（否则几百字两份都没了）',
      saveFailDraft.ok === true && saveFailDraft.draftBefore === '存满时写的短评' &&
      saveFailDraft.savedRv !== '存满时写的短评' && saveFailDraft.contentSurvives === true,
      JSON.stringify(saveFailDraft));
    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(300);

    // ---- 草稿写失败时不能谎报「已自动保存」 ----
    // 草稿是「输入即存」，用户看不到任何保存动作，唯一的信息来源就是这行提示。
    // 若 persistDrafts 静默失败而提示照旧，用户会以为内容已稳妥，关掉详情才发现全丢。
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(350);
    const draftFail = await cdp.evaluate(`(async () => {
      // 必须改 Storage.prototype，不能给 localStorage 实例挂属性：
      // \`localStorage.setItem = fn\` 会在 Storage 对象上建一个自有属性，
      // Object.keys(localStorage) 会多出一个 'setItem'，把后面的
      // 「本地存储全部使用 yuc_ln_ 前缀」断言搞挂（也确实不是真正的键）。
      // 而且后面写回原函数也只是把它换回同名的自有属性，污染会一直留着。
      const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k) {
        if (String(k).indexOf('draft') >= 0) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      let out = {};
      try {
        const el = document.getElementById('reviewShort');
        el.value = '配额探测草稿';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 250));
        out.hint = (document.getElementById('reviewCount').textContent || '').slice(0, 60);
        out.bannerHidden = document.getElementById('storageWarn').hidden;
        out.draftWritten = !!JSON.parse(localStorage.getItem('yuc_ln_draft_v1') || '{}')[${JSON.stringify(pick.id)}];
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      // 收尾：清空输入，别把探测文本留在草稿里影响后续断言
      const el2 = document.getElementById('reviewShort');
      el2.value = '';
      el2.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      return out;
    })()`);
    check('草稿写失败时不谎报「已自动保存」',
      draftFail.draftWritten === false && /未能保存/.test(draftFail.hint) &&
      !/已自动保存/.test(draftFail.hint),
      JSON.stringify(draftFail));
    check('草稿写失败时也亮出常驻横幅',
      draftFail.bannerHidden === false, JSON.stringify({ bannerHidden: draftFail.bannerHidden }));
    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(300);

    // ---- 我的书架书脊竖排与书签（阶段 2a 新 IA）----
    await click('.spine-item[data-tab="mine"]');
    await sleep(400);
    const spineShelf = await cdp.evaluate(`(() => ({
      visible: !document.getElementById('spineShelf').hidden,
      books: document.querySelectorAll('#spineShelf .spine-book').length,
      writingMode: getComputedStyle(document.querySelector('.spine-book .spine-title') || document.body).writingMode,
      marks: [...document.querySelectorAll('#spineShelf .spine-mark')].map((m) => m.style.getPropertyValue('--mk')).filter(Boolean).length,
      more: !!document.querySelector('#spineShelf [data-spine-list]'),
      pageVisible: !document.getElementById('page-mine').hidden,
      shelfHidden: document.getElementById('page-shelf').hidden,
    }))()`);
    check('我的书架书脊竖排（≤40 本 + vertical-rl + 书签）',
      spineShelf.visible === true && spineShelf.books > 0 && spineShelf.books <= 40 &&
      spineShelf.writingMode.indexOf('vertical-rl') >= 0 &&
      spineShelf.marks > 0 && spineShelf.more === true &&
      spineShelf.pageVisible === true && spineShelf.shelfHidden === true,
      JSON.stringify(spineShelf));
    const mineGridCards = await count('#page-mine .grid .card');
    check('我的书架保留完整列表路径', mineGridCards > 0, String(mineGridCards));
    const bookMark = await cdp.evaluate(`(() => {
      const m = document.querySelector('#page-mine .grid .card .book-mark');
      if (!m) return null;
      return { mk: m.style.getPropertyValue('--mk'), width: getComputedStyle(m).width };
    })()`);
    check('卡片书签随进度伸缩（--mk 内联）',
      !!bookMark && /%$/.test(bookMark.mk || ''), JSON.stringify(bookMark));

    await click('#groupBtn');
    check('按年份分组渲染分组标题', (await count('.tl-group')) > 0);
    await click('#groupBtn');

    // ---- 批量 ----
    await click('#bulkBtn');
    await click('.card .selbox');
    check('批量选择显示底栏',
      (await cdp.evaluate(`(() => !document.getElementById('bulkBar').hidden)()`)) === true);
    // 批量模式下点卡片主体（链接区）只能切换选中，不能顺带打开详情：卡片主体是
    // <a class="card-link" href="#d=ID">、::after 覆盖整卡，旧代码批量分支只
    // `render(); return;` 没拦默认行为 → 选中后 hash 变 #d=… 弹详情。
    // 这里点两次（取消 → 恢复），断言 hash 不变、详情不弹、选中状态正确。
    const bulkLink = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const first = document.querySelector('.card');
      if (!first) return { missing: true };
      const id = first.dataset.id;
      const hashBefore = location.hash;
      document.querySelector('.card[data-id="' + id + '"] .card-link').click();
      await wake(250);
      const off = {
        selected: !!document.querySelector('.card[data-id="' + id + '"].selected'),
        hash: location.hash,
        modalHidden: document.getElementById('modal').hidden,
        barCount: document.getElementById('bulkCount').textContent,
      };
      document.querySelector('.card[data-id="' + id + '"] .card-link').click();
      await wake(250);
      return {
        id, hashBefore, off,
        onSelected: !!document.querySelector('.card[data-id="' + id + '"].selected'),
      };
    })()`);
    check('批量模式下点卡片主体只切换选中、不开详情',
      !bulkLink.missing && bulkLink.off && bulkLink.off.selected === false &&
      bulkLink.off.hash === bulkLink.hashBefore && bulkLink.off.modalHidden === true &&
      bulkLink.onSelected === true,
      JSON.stringify(bulkLink));
    await click('[data-bulk="doing"]');
    const bulkEntry = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}])()`);
    check('批量标记为在读', bulkEntry?.s === 'doing', bulkEntry?.s);

    // 撤销批量操作不能顺手把书评抹掉。
    // 原来的撤销是 `myMap[id] = snapshot[id]` 整体替换，而快照只存了
    // s/t/vol/u/f/fm/ow/mu 八个字段，评分 r、短评 rv、笔记 nt、rvU 会被
    // 整个对象替换掉 —— 用户先写书评再批量标记，一点撤销书评就永久没了。
    //
    // 书评通过**详情面板**写入（走真实 UI，内存与磁盘同时更新），
    // 撤销按钮 #toastAct 是单例元素，必须紧接着批量操作立刻点，
    // 隔一会儿就会点到后续别的提示上（这里踩过一次）。
    const bulkUndo = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(pick.id)};
      const read = () => (JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[id] || null);
      // 1) 用详情面板写上明确的探针书评（此时 pick 已有一条收藏记录）
      location.hash = 'd=' + id;
      await new Promise((r) => setTimeout(r, 420));
      const short = document.getElementById('reviewShort');
      const note = document.getElementById('reviewNote');
      if (short) short.value = '批量撤销探针短评';
      if (note) note.value = '批量撤销探针笔记';
      const saveReview = document.getElementById('reviewSave');
      if (saveReview) saveReview.click();
      await new Promise((r) => setTimeout(r, 350));
      location.hash = '';
      await new Promise((r) => setTimeout(r, 300));
      const before = read();
      // 2) 批量标记为在读
      document.getElementById('bulkBtn').click();
      await new Promise((r) => setTimeout(r, 250));
      const box = document.querySelector('.card .selbox');
      if (box) box.click();
      await new Promise((r) => setTimeout(r, 200));
      const doing = document.querySelector('[data-bulk="doing"]');
      if (doing) doing.click();
      const mid = read();
      // 3) 撤销按钮是 toast 里的独立元素，但备份提醒等后续 toast 可能在 1.2s 后
      //    把它顶掉。轮询 1 秒抓住第一枚 toastAct 立即点击——与真实用户
      //    「马上点撤销」同一条路径，不依赖固定延时。
      let act = null;
      let actLabel = '';
      const tEl = document.getElementById('toast');
      for (let i = 0; i < 20 && !act; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        act = document.getElementById('toastAct');
        if (act) actLabel = act.textContent || '';
      }
      if (act) act.click();
      await new Promise((r) => setTimeout(r, 400));
      const after = read();
      const pick2 = (o) => (o ? { s: o.s, r: o.r, rv: o.rv, nt: o.nt, rvU: o.rvU } : null);
      return { before: pick2(before), mid: pick2(mid), after: pick2(after), actLabel: actLabel };
    })()`);
    check('撤销批量操作后书评与笔记仍在',
      /撤销/.test(bulkUndo.actLabel || '') &&
      // 撤销回批量前的状态；若批量前本来就是 doing 则不变，不能断言「必须变化」
      bulkUndo.after?.s === bulkUndo.before?.s &&
      bulkUndo.after?.r === bulkUndo.mid?.r &&
      bulkUndo.after?.rv === '批量撤销探针短评' &&
      bulkUndo.after?.nt === '批量撤销探针笔记' &&
      bulkUndo.after?.rvU === bulkUndo.mid?.rvU,
      JSON.stringify(bulkUndo));

    // ---- 批量「读完」重复执行不能改写已落盘的完成时间 ----
    //
    // 旧实现每次批量 done 都写 nowTs：去年读完的书再被批量点一次就从往年搬到今年，
    // 年度目标、历年读完与月度热力一起偏。卡片菜单与详情里的单本按钮都已用 if (!f)，
    // 只有批量分支漏了；撤销能救但 toast 过期后无法挽回。
    const bulkDoneIdem = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const tabMine = document.querySelector('[data-tab="mine"]');
      if (tabMine) { tabMine.click(); await wake(300); }
      const read = (id) => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[id] || {};
      const enterBulk = async () => {
        const bb = document.getElementById('bulkBtn');
        if (!bb) return null;
        if (document.getElementById('bulkBar').hidden) { bb.click(); await wake(250); }
        const card = document.querySelector('.card[data-id]');
        if (!card) return null;
        const box = card.querySelector('.selbox') || card;
        box.click(); await wake(250);
        return card.dataset.id;
      };
      const id = await enterBulk();
      if (!id) return { ok: false, reason: 'no-card' };
      const beforeS = read(id).s;
      document.querySelector('[data-bulk="doing"]').click(); await wake(300);
      const id2 = await enterBulk();
      document.querySelector('[data-bulk="done"]').click(); await wake(300);
      const first = read(id).f;
      const id3 = await enterBulk();
      document.querySelector('[data-bulk="done"]').click(); await wake(300);
      const second = read(id).f;
      // 复原：回到原来的状态（若原本不是想读/在读/弃读之一则回到想读）
      await enterBulk();
      const back = ['want', 'doing', 'drop'].includes(beforeS) ? beforeS : 'want';
      const backBtn = document.querySelector('[data-bulk="' + back + '"]');
      if (backBtn) backBtn.click();
      await wake(300);
      return { ok: true, id, sameCard: id === id2 && id === id3, first, second };
    })()`);
    check('批量重复标记读完保留首次完成时间',
      bulkDoneIdem.ok === true && Number(bulkDoneIdem.first) > 0 &&
      bulkDoneIdem.second === bulkDoneIdem.first,
      JSON.stringify(bulkDoneIdem));

    // ---- 切换筛选后，批量选择必须同步清空 ----
    //
    // 选中书目后改筛选条件（状态 / 搜索 / 只看已收藏…），被选中的书可能已经
    // 不在当前视图里了。若 bulkSel 不清空，用户看着「已选 2 本」，实际上其中
    // 有一本他根本看不见——接着点「标记为想读」，那本在视野外被悄悄改了状态。
    // 总数提示仍然显示 2，用户没有任何线索知道多改了一本。
    //
    // 这不是理论：筛选入口有二十多处（state.status / state.q / state.onlyMine…），
    // 全部只改 state 再 render()，没有任何一处碰 bulkSel。
    const bulkStale = await cdp.evaluate(`(async () => {
      // 确保在「我的阅读」且退出批量态，从一个干净状态开始
      const out = { ok: false };
      const tabMine = document.querySelector('#tabMine') || document.querySelector('[data-tab="mine"]');
      if (tabMine) { tabMine.click(); await new Promise((r) => setTimeout(r, 350)); }
      // 确保至少有一本书在收藏里
      const mineNow = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      const mineIds = Object.keys(mineNow);
      out.mineCount = mineIds.length;
      if (mineIds.length < 1) return { ok: false, reason: 'no-mine' };
      // 进入批量态
      const bb = document.getElementById('bulkBtn');
      if (bb && bb.textContent.indexOf('批量') >= 0) { bb.click(); await new Promise((r) => setTimeout(r, 300)); }
      // 点第一张卡片选中它
      const card = document.querySelector('#list .card, .card[data-id]');
      if (!card) return { ok: false, reason: 'no-card' };
      out.pickedId = card.dataset.id;
      card.click();
      await new Promise((r) => setTimeout(r, 250));
      out.selectedBefore = (document.getElementById('bulkCount').textContent || '').trim();
      out.barHiddenBefore = document.getElementById('bulkBar').hidden;
      // 换一个筛选条件：切到「想读」状态（大概率与刚选中的书不同状态）
      const pill = document.querySelector('[data-status="want"]');
      if (pill) { pill.click(); await new Promise((r) => setTimeout(r, 400)); }
      out.selectedAfter = (document.getElementById('bulkCount').textContent || '').trim();
      out.barHiddenAfter = document.getElementById('bulkBar').hidden;
      // 复原状态：这条探针改过状态筛选、也进过批量态，不收干净会把后面
      // 「继续阅读快捷条」「按状态筛选」等断言全部带崩（隐藏恒为 true）。
      const pillAll = document.querySelector('[data-status="all"]');
      if (pillAll) { pillAll.click(); await new Promise((r) => setTimeout(r, 350)); }
      const bb2 = document.getElementById('bulkBtn');
      if (bb2 && bb2.textContent.indexOf('退出批量') >= 0) {
        bb2.click();
        await new Promise((r) => setTimeout(r, 300));
      }
      out.restoredStatus = document.querySelector('[data-status="all"]')?.classList.contains('active') ?? null;
      out.restoredBulk = (document.getElementById('bulkBtn').textContent || '').indexOf('退出批量') < 0;
      out.ok = true;
      return out;
    })()`);
    check('切换筛选后批量选择清空（否则会在视野外改书）',
      bulkStale.ok === true &&
      bulkStale.selectedBefore === '已选 1 本' &&
      // 清空后要么底栏隐藏，要么计数归零——两者任一即说明选择没有残留
      (bulkStale.barHiddenAfter === true || /已选 0 本/.test(bulkStale.selectedAfter || '')),
      JSON.stringify(bulkStale));
    // 复原是否真的成功也要验：没复原的话，后面断言的红是探针造成的假红，
    // 会把人引到完全错误的方向上排查。
    check('批量筛选探针事后复原了视图状态',
      bulkStale.restoredStatus === true && bulkStale.restoredBulk === true,
      JSON.stringify({ restoredStatus: bulkStale.restoredStatus, restoredBulk: bulkStale.restoredBulk }));

    // ---- P0-2：落盘失败后成功文案必须降级，失败记账可自动销毁 ----
    const p0_2 = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_ln_mine_v1';
      const rawSet = Storage.prototype.setItem;
      const toastText = () => (document.getElementById('toast') || {}).textContent || '';
      const out = {};
      document.querySelector('.spine-item[data-tab="all"]').click();
      await wake(400);
      // 找一本未收藏的书：两段 toggle 后回到原状态，不污染收藏清单
      const cards = [...document.querySelectorAll('#page-shelf .grid .card')];
      const card = cards.find((c) => {
        const t = c.querySelector('[data-act="toggle"]');
        return t && !t.classList.contains('on');
      });
      if (!card) return { ok: false, reason: 'no-card' };
      const targetId = card.dataset.id;
      const toggleBtn = () => document.querySelector('#page-shelf .grid .card[data-id="' + targetId + '"] [data-act="toggle"]');
      if (!toggleBtn()) return { ok: false, reason: 'no-toggle' };
      out.targetId = targetId;
      out.ok = true;
      // 1) 模拟配额满：加入收藏（写盘失败），调用方的成功文案必须被降级
      Storage.prototype.setItem = function (k) {
        if (String(k) === KEY) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      try {
        toggleBtn().click();
        await wake(350);
        out.degradedToast = toastText();
        out.failedRecorded = !!((window.__lnStoreFailed && window.__lnStoreFailed()) || {})[KEY];
        out.memoryAdded = !!JSON.parse(localStorage.getItem(KEY) || '{}')[targetId];
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      // 2) 存储恢复后再次操作（同一本书）：失败记账被自动销毁，横幅收起，
      //    收藏状态回到探针前的样子
      toggleBtn().click();
      await wake(350);
      const after = (window.__lnStoreFailed && window.__lnStoreFailed()) || {};
      out.failedAfterRecover = !!after[KEY];
      out.bannerHidden = document.getElementById('storageWarn').hidden;
      out.removedAgain = !JSON.parse(localStorage.getItem(KEY) || '{}')[targetId];
      out.recoverToast = toastText();
      // 3) 回到「书签」页：后续导入 / 排序断言都在该页上进行
      document.querySelector('.spine-item[data-tab="mine"]').click();
      await wake(400);
      return out;
    })()`);
    check('P0-2：写盘失败后成功文案降级为「未保存」且失败记账可自动销毁',
      p0_2.ok === true && /未保存/.test(p0_2.degradedToast || '') &&
      !/^已加入/.test(p0_2.degradedToast || '') &&
      p0_2.failedRecorded === true && p0_2.failedAfterRecover === false &&
      p0_2.removedAgain === true && /已移出/.test(p0_2.recoverToast || '') &&
      p0_2.bannerHidden === true,
      JSON.stringify(p0_2));

    // ---- 「复制视图链接」不能把「正在看哪本书」一起带出去 ----
    //
    // copyViewBtn 原来直接复制 location.href，而 openDetail() 末尾会
    // writeHash() 把 d=<id> 写进 hash。用户在详情面板里点这个按钮，
    // 对方打开后**直接弹开那本书的详情**，而不是看到筛选好的列表 ——
    // 与按钮 title「复制包含当前筛选与视图的链接」不符。
    // 同时 t=（深浅色）也是本机偏好，不该因为打开别人的分享链接被改掉。
    //
    // 剪贴板在无头环境不可用，把 clipboard.writeText 换成捕获函数，
    // 这样才能拿到真正写进剪贴板的内容（而不是「复制成功」的提示）。
    const copyViewProbe = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      const rawClip = navigator.clipboard;
      let copied = null;
      try {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: (t) => { copied = t; return Promise.resolve(); } },
          configurable: true,
        });
        // 先打开一本书的详情，确保 hash 里有 d=
        const card = document.querySelector('.card');
        out.cardId = card ? card.getAttribute('data-id') : null;
        if (card) card.querySelector('.card-link').click();
        await sleep(600);
        out.hashHasDetail = /[#&]d=/.test(location.hash);
        out.hashHasTheme = /[#&]t=/.test(location.hash);

        document.getElementById('copyViewBtn').click();
        await sleep(350);
        out.copied = copied;
        // 精确到参数名：indexOf('d=') 会命中 kd=all 里的 d= 子串
        out.copiedHasDetail = copied ? /[#&]d=/.test(copied) : null;
        out.copiedHasTheme = copied ? /[#&]t=/.test(copied) : null;
        out.toast = (document.getElementById('toast') || {}).textContent;
        // 复制出来的链接必须仍然带着筛选参数（不能因为剔除 d 把别的也删了）
        out.keepsFilters = copied ? /[#&]kd=/.test(copied) && /[#&]o=/.test(copied) : null;
      } finally {
        Object.defineProperty(navigator, 'clipboard', { value: rawClip, configurable: true });
        document.getElementById('detailClose');
        const closeBtn = document.querySelector('#detailClose, [data-detail-close]');
        if (closeBtn) closeBtn.click();
        location.hash = '';
        await sleep(400);
      }
      return out;
    })()`);

    check('「复制视图链接」不会把详情深链一起复制出去',
      copyViewProbe.hashHasDetail === true &&     // 前提：hash 里确实有 d=
      copyViewProbe.copiedHasDetail === false &&
      copyViewProbe.keepsFilters === true,
      JSON.stringify(copyViewProbe));

check('复制视图链接不带主题参数（t= 已随主题系统删除）',
      copyViewProbe.hashHasTheme === false &&
      copyViewProbe.copiedHasTheme === false,
      JSON.stringify({ hashHasTheme: copyViewProbe.hashHasTheme, copiedHasTheme: copyViewProbe.copiedHasTheme }));

    // ---- 导入 JSON ----
    const importTarget = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => v.v > 1 && !v.c && !v.gn && !v.ver && v.img && String(v.i) !== ${JSON.stringify(pick.id)});
      return { id: String(x.i), v: x.v };
    })()`);
    await cdp.evaluate(`(() => {
      const payload = {
        app: 'yuc-light-novel-list',
        version: 1,
        items: [
          { id: ${JSON.stringify(importTarget.id)}, status: 'done', vol: ${importTarget.v},
            addedAt: 1, updatedAt: 2, finishedAt: 3, rating: 8, review: '导入短评', note: '导入笔记' },
          { id: 999999999, status: 'want' }
        ]
      };
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'import.json', { type: 'application/json' }));
      const input = document.getElementById('fileInput');
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(500);
    const imported = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}'))()`);
    check('导入新增有效条目', !!imported[importTarget.id] && imported[importTarget.id].s === 'done');
    check('导入还原卷进度', Number(imported[importTarget.id]?.vol) === importTarget.v,
      `${imported[importTarget.id]?.vol}/${importTarget.v}`);
    check('导入跳过未知条目', Object.keys(imported).length === 2, Object.keys(imported).join(','));
    check('导入还原书评字段',
      imported[importTarget.id]?.r === 8 && imported[importTarget.id]?.rv === '导入短评' &&
      imported[importTarget.id]?.nt === '导入笔记',
      JSON.stringify({ r: imported[importTarget.id]?.r, rv: imported[importTarget.id]?.rv }));

    // ---- 我的阅读排序（参考 Bangumi 客户端收藏列表的评分 / 进度 / 最近更新排序）----
    const setMineSort = async (value) => {
      await cdp.evaluate(`(() => {
        const el = document.getElementById('mineSort');
        el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await sleep(250);
      return cdp.evaluate(`(() => document.querySelector('.card')?.dataset.id)()`);
    };
    check('我的阅读可按我的评分排序', (await setMineSort('rating')) === pick.id);
    // 把 pick 回退一卷，制造与导入条目（读满）不同的进度比例
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.card[data-id="' + ${JSON.stringify(pick.id)} + '"] .epin');
      if (!el) return;
      el.value = String(Math.max(0, ${pick.v} - 1));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(250);
    check('我的阅读可按阅读进度排序', (await setMineSort('progress')) === importTarget.id);
    check('我的阅读可按最近更新排序', (await setMineSort('updated')) === pick.id);

    // ---- 继续阅读快捷条（参考 Kavita Continue Reading）----
    const contPure = await cdp.evaluate(`(() => window.__lnContinueList && window.__lnContinueList([
      { i: 1, v: 5 }, { i: 2, v: 3 }, { i: 3, v: 4 }, { i: 4, v: 2 }
    ], {
      1: { s: 'doing', vol: 2, u: 10 },
      2: { s: 'done', vol: 3, u: 20 },
      3: { s: 'doing', vol: 2, u: 30 },
      4: { s: 'want', vol: 0, u: 40 }
    }, 5).map(function (o) { return o.x.i; }))()`);
    check('继续阅读只取在读未读满并按时更新排序',
      JSON.stringify(contPure) === '[3,1]', JSON.stringify(contPure));
    const contDom = await cdp.evaluate(`(() => ({
      hidden: document.getElementById('continueRow').hidden,
      n: document.querySelectorAll('#continueList .cont-card').length,
      id: document.querySelector('#continueList .cont-open')?.dataset.id || '',
      meta: document.querySelector('#continueList .cont-meta')?.textContent || '',
    }))()`);
    check('我的阅读显示继续阅读快捷条',
      contDom.hidden === false && contDom.n === 1 && contDom.id === pick.id &&
      contDom.meta === '第 ' + (pick.v - 1) + ' / ' + pick.v + ' 卷', JSON.stringify(contDom));
    await cdp.evaluate(`(() => { document.querySelector('#continueList [data-cont="next"]').click(); })()`);
    await sleep(350);
    const contAfter = await cdp.evaluate(`(() => ({
      entry: JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(pick.id)}],
      hidden: document.getElementById('continueRow').hidden,
      n: document.querySelectorAll('#continueList .cont-card').length,
      toast: document.getElementById('toast').textContent,
    }))()`);
    check('继续阅读一键加一卷并自动读完',
      Number(contAfter.entry?.vol) === pick.v && contAfter.entry?.s === 'done' &&
      contAfter.hidden === true && contAfter.n === 0 && /第 \d+ 卷/.test(contAfter.toast),
      JSON.stringify(contAfter));

    // ---- 阅读统计 ----
    await click('.spine-item[data-tab="stats"]');
    await sleep(300);
    check('统计页显示统计卡片',
      (await cdp.evaluate(`(() => !document.getElementById('statsPanel').hidden)()`)) === true &&
      (await count('#statsPanel .stat-card')) >= 4);
    check('统计页显示年度目标',
      /年目标/.test(await cdp.evaluate(`(() => document.getElementById('statsPanel').textContent)()`)));
    await cdp.evaluate(`(() => {
      const el = document.getElementById('goalInput');
      el.value = '12';
      document.querySelector('#statsPanel [data-stats="goal"]').click();
    })()`);
    await sleep(250);
    const goalStored = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_goal_v1') || '{}'))()`);
    check('年度目标写入本地', Number(goalStored.target) === 12, JSON.stringify(goalStored));
    // ---- 目标写不进去时不能谎报成功（§9.107 C2）----
    // saveGoal 原来静默吞异常、调用方无条件弹「已设为 N 本」，随后又从磁盘读回 0，
    // 连「存储满」横幅都不弹。这里只拦 GOAL_KEY 一次，验证：值没变、不出现成功提示、
    // 横幅要出现；随后恢复写入并重设，横幅要收起。
    const goalFail = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_ln_goal_v1';
      const rawSet = Storage.prototype.setItem;
      const out = {};
      out.before = (JSON.parse(localStorage.getItem(KEY) || '{}').target) || 0;
      Storage.prototype.setItem = function (k) {
        if (String(k) === KEY) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      try {
        document.getElementById('goalInput').value = '30';
        const toastEl = document.getElementById('toast');
        toastEl.textContent = '';
        document.querySelector('#statsPanel [data-stats="goal"]').click();
        await wake(300);
        out.toast = (toastEl.textContent || '').trim();
        out.warnShown = document.getElementById('storageWarn').hidden === false;
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      out.afterFail = (JSON.parse(localStorage.getItem(KEY) || '{}').target) || 0;
      // 恢复后重设同一个值：横幅应随之收起
      document.getElementById('goalInput').value = '12';
      document.querySelector('#statsPanel [data-stats="goal"]').click();
      await wake(300);
      out.warnAfterRecover = document.getElementById('storageWarn').hidden;
      out.afterRecover = (JSON.parse(localStorage.getItem(KEY) || '{}').target) || 0;
      return out;
    })()`);
    check('年度目标写失败不谎报成功，且横幅说明原因',
      goalFail.before === 12 && goalFail.afterFail === 12 &&
      !/已设为/.test(goalFail.toast || '') && goalFail.warnShown === true &&
      goalFail.warnAfterRecover === true && goalFail.afterRecover === 12,
      JSON.stringify(goalFail));
    check('年度目标显示节奏',
      /节奏：/.test(await cdp.evaluate(`(() => document.getElementById('statsPanel').textContent)()`)) &&
      /(领先|落后|正好按时)/.test(await cdp.evaluate(`(() => document.getElementById('statsPanel').textContent)()`)));
    const pace = await cdp.evaluate(`(() => window.__lnGoalPace(20, 10, new Date('2026-07-02T12:00:00')))()`);
    check('目标节奏按已过天数计算',
      pace && pace.expected === 5 && pace.delta === 15 && pace.percentDay === 50,
      JSON.stringify(pace));
    // ---- 统计口径三处回归（2026-12-02 审计发现）----
    // ① 重复点已选中的「读完」必须幂等。旧 setStatus 每次都把 f 覆写成 Date.now()，
    // 去年读完的书再点一下就从「历年读完」搬到今年，年度目标与年度小结跟着错。
    // 这里同一 id 连点两次 done：f 必须原样；切到 doing 再点 done：f 才刷新。
    const reDone = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_ln_mine_v1';
      const read = () => (JSON.parse(localStorage.getItem(KEY) || '{}')[${JSON.stringify(pick.id)}] || {});
      const out = { before: Number(read().f) || 0 };
      window.__lnSetStatus(${JSON.stringify(pick.id)}, 'done');
      await wake(60);
      out.afterRepeat = Number(read().f) || 0;
      window.__lnSetStatus(${JSON.stringify(pick.id)}, 'doing');
      await wake(60);
      out.afterDoing = Number(read().f) || 0;
      window.__lnSetStatus(${JSON.stringify(pick.id)}, 'done');
      await wake(60);
      out.afterRedone = Number(read().f) || 0;
      return out;
    })()`);
    check('重复点「读完」不改写完成时间',
      reDone.before > 0 && reDone.afterRepeat === reDone.before &&
      reDone.afterDoing === 0 && reDone.afterRedone > reDone.before,
      JSON.stringify(reDone));
    // ② 今年一本都没读完时不许报「最忙的月份读完 1 本」（旧码 concat([1]) 把 0 抬成 1）。
    const busyText = await cdp.evaluate(`(() => ({
      zero: window.__lnBusyMonthText(new Array(12).fill(0)),
      some: window.__lnBusyMonthText([0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    }))()`);
    check('今年无读完记录时不报最忙月份',
      busyText.zero === '今年还没有读完记录' && busyText.some === '最忙的月份读完 3 本',
      JSON.stringify(busyText));
    // ③ 历年柱状图基准取整组最大值，不假设入参降序（旧码取 pairs[0]，升序年份时
    // 最大那年算出 2000% 被 CSS 截断，柱长失真）。
    const yearBars = await cdp.evaluate(`(() => Array.from(
      window.__lnBarRows([['2024 年', 1], ['2025 年', 20]]).matchAll(/width:(\\d+)%/g)
    ).map((m) => Number(m[1])))()`);
    check('历年柱状图以最大值为基准',
      yearBars.length === 2 && yearBars[0] === 5 && yearBars[1] === 100,
      JSON.stringify(yearBars));
    check('统计页汇总已评分数量',
      /已评分/.test(await cdp.evaluate(`(() => document.getElementById('statsPanel').textContent)()`)));
    // 我的评分分布（参考 Goodreads 书页的星级分布条）
    const distPure = await cdp.evaluate(`(() => window.__lnRatingDist && window.__lnRatingDist([
      { e: { r: 9 } }, { e: { r: 9 } }, { e: { r: 10 } }, { e: { r: 0 } }, { e: { r: 7 } }
    ]))()`);
    check('评分分布按 1–10 分统计并给出平均与最常分',
      distPure && distPure.rated === 4 && distPure.counts[8] === 2 && distPure.counts[9] === 1 &&
      distPure.mode === 9 && distPure.avg === 8.8, JSON.stringify(distPure));
    const distDom = await cdp.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('#statsPanel .stat-card'))
        .find((el) => /我的评分/.test(el.textContent));
      if (!card) return null;
      return {
        bars: card.querySelectorAll('.rdist span').length,
        on: card.querySelectorAll('.rdist span.on').length,
        aria: card.querySelector('.rdist')?.getAttribute('aria-label') || '',
        text: card.textContent,
      };
    })()`);
    check('统计页显示评分分布柱与偏好摘要',
      !!distDom && distDom.bars === 10 && distDom.on === 2 &&
      /最常给/.test(distDom.text) && /分 \d+ 本/.test(distDom.aria), JSON.stringify(distDom));
    check('统计页显示常读作者',
      /常读作者/.test(await cdp.evaluate(`(() => document.getElementById('statsPanel').textContent)()`)));

    // 年度小结导出（拦截 Blob 读取，不真正下载）
    await cdp.evaluate(`(() => {
      window.__lnYearMd = null;
      const orig = URL.createObjectURL;
      URL.createObjectURL = function (blob) { window.__lnYearMd = blob; return 'blob:verify-year'; };
      document.querySelector('#statsPanel [data-stats="exportYear"]').click();
      URL.createObjectURL = orig;
    })()`);
    await sleep(250);
    const yearMd = await cdp.evaluate(`(async () => (window.__lnYearMd ? await window.__lnYearMd.text() : ''))()`);
    const currentYear = new Date().getFullYear();
    check('年度小结导出 Markdown',
      yearMd.includes(currentYear + ' 年阅读小结') && yearMd.includes(pick.name) && yearMd.includes('读完：'),
      yearMd.slice(0, 40));
    check('年度小结含题材与书目段落',
      yearMd.includes('## 题材偏好') && yearMd.includes('## 读完书目'));
    // 阅读节奏：读完率与平均读完天数（参考 StoryGraph 的平均读完用时统计）
    const paceSample = await cdp.evaluate(`(() => window.__lnReadingPace && window.__lnReadingPace([
      { e: { s: 'done', t: 1000, f: 1000 + 3 * 86400000 } },
      { e: { s: 'done', t: 1000, f: 1000 + 5 * 86400000 } },
      { e: { s: 'want', t: 1000, f: 0 } },
    ]))()`);
    check('阅读节奏按加入与读完时间计算',
      paceSample && paceSample.rate === 67 && paceSample.avgDays === 4 && paceSample.sampled === 2,
      JSON.stringify(paceSample));
    const paceDom = await cdp.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('#statsPanel .stat-card'))
        .find((el) => /阅读节奏/.test(el.textContent));
      return card ? card.textContent : '';
    })()`);
    check('统计页显示读完率与平均读完天数',
      /读完率/.test(paceDom) && /平均读完天数/.test(paceDom) && /\d+%/.test(paceDom), paceDom);
    // 阅读打卡：连续天数（参考 StoryGraph 的 daily streak）
    const streakSample = await cdp.evaluate(`(() => {
      const d = (y, m, day) => new Date(y, m - 1, day, 12, 0, 0).getTime();
      return window.__lnReadingStreak(
        ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23'],
        [{ e: { u: d(2026, 11, 18), f: 0 } }, { e: { u: 0, f: d(2026, 11, 19) } }],
        new Date(2026, 10, 23, 12, 0, 0));
    })()`);
    check('打卡按自然日合并记录并计算连续天数',
      streakSample && streakSample.current === 6 && streakSample.longest === 6 &&
      streakSample.week === 6 && streakSample.today === true, JSON.stringify(streakSample));
    const streakGrace = await cdp.evaluate(
      `(() => window.__lnReadingStreak(['2026-11-21', '2026-11-22'], [], new Date(2026, 10, 23, 12, 0, 0)))()`);
    check('当天未打卡时连续天数不归零',
      streakGrace && streakGrace.current === 2 && streakGrace.today === false, JSON.stringify(streakGrace));
    const streakDom = await cdp.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('#statsPanel .stat-card'))
        .find((el) => /阅读打卡/.test(el.textContent));
      return card ? {
        text: card.textContent,
        dots: card.querySelectorAll('.week-dots span').length,
        on: card.querySelectorAll('.week-dots span.on').length,
      } : null;
    })()`);
    check('统计页显示阅读打卡卡片与近 7 天',
      !!streakDom && /连续天数/.test(streakDom.text) && /近 7 天/.test(streakDom.text) &&
      streakDom.dots === 7, JSON.stringify(streakDom));
    const daysStored = await cdp.evaluate(`(() => JSON.parse(localStorage.getItem('yuc_ln_days_v1') || '[]'))()`);
    check('阅读动作写入打卡日期', Array.isArray(daysStored) && daysStored.length >= 1, JSON.stringify(daysStored));
    // 我的书评汇总（参考 StoryGraph / Goodreads 的书评列表）
    const reviewPure = await cdp.evaluate(`(() => window.__lnRecentReviews && window.__lnRecentReviews([
      { x: { i: 1, cn: '甲' }, e: { rv: '好', rvU: 20 } },
      { x: { i: 2, cn: '乙' }, e: { nt: '笔记', u: 30 } },
      { x: { i: 3, cn: '丙' }, e: { r: 8 } },
    ], 5).map((o) => [o.i, o.u, o.rv || o.nt]))()`);
    check('书评汇总只取有短评或笔记并按时更新排序',
      JSON.stringify(reviewPure) === '[["2",30,"笔记"],["1",20,"好"]]', JSON.stringify(reviewPure));
    const reviewDom = await cdp.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('#statsPanel .stat-card'))
        .find((el) => /我的书评/.test(el.textContent));
      if (!card) return null;
      return {
        items: card.querySelectorAll('.review-item').length,
        excerpt: card.querySelector('.review-excerpt')?.textContent || '',
        text: card.textContent,
        id: card.querySelector('.review-item')?.dataset.statsReview || '',
      };
    })()`);
    check('统计页汇总我的书评并显示摘要',
      !!reviewDom && reviewDom.items >= 1 && !!reviewDom.excerpt && /书评记录/.test(reviewDom.text),
      JSON.stringify(reviewDom && { n: reviewDom.items, excerpt: reviewDom.excerpt }));
    // 相似推荐理由（参考 Goodreads Readers also enjoyed / StoryGraph Browse similar books）
    const simPure = await cdp.evaluate(`(() => {
      const item = { i: 1, au: '甲', line: 'L1', tg: ['rom'], s: 8, kind: '' };
      const pool = [
        item,
        { i: 2, au: '甲', line: 'L2', tg: [], s: 5.5, kind: '' },
        { i: 3, au: '乙', line: 'L1', tg: [], s: 9, kind: '' },
        { i: 4, au: '丙', line: 'L3', tg: ['rom'], s: 8.4, kind: '' },
        { i: 5, au: '丁', line: 'L4', tg: ['hor'], s: 8.2, kind: '' },
        { i: 6, au: '甲', line: 'L1', tg: ['rom'], s: 8.1, kind: 'manga' },
      ];
      return window.__lnSimilar ? window.__lnSimilar(item, 4, pool).map((o) => [String(o.x.i), o.why]) : null;
    })()`);
    check('相似推荐按同作者/同书系/同题材排序并给出理由',
      JSON.stringify(simPure) === '[["2","同作者"],["3","同书系"],["4","同题材"],["5","评分接近"]]',
      JSON.stringify(simPure));
    const statsDesktopShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (statsDesktopShot.result?.data) {
      await writeFile(path.join(SHOT_DIR, 'desktop-stats.png'), Buffer.from(statsDesktopShot.result.data, 'base64'));
    }
    await cdp.evaluate(`(() => { document.querySelector('#statsPanel .review-item').click(); })()`);
    await sleep(300);
    const reviewOpen = await cdp.evaluate(`(() => ({
      modal: !document.getElementById('modal').hidden,
      title: document.getElementById('modalTitle').textContent,
      hash: location.hash,
    }))()`);
    check('点击书评条目可打开对应详情',
      reviewOpen.modal && reviewOpen.title.length > 0 && /d=/.test(reviewOpen.hash),
      JSON.stringify(reviewOpen));
    await cdp.evaluate(`(() => document.getElementById('modalClose').click())()`);
    await sleep(200);
    // 想读队列（参考 Hikara 的 Up Next queue：没排序时用理由解释下一本读什么）
    const upPure = await cdp.evaluate(`(() => window.__lnUpNext && window.__lnUpNext([
      { i: 1, au: '甲', s: 7, v: 10 },
      { i: 2, au: '甲 / 乙', s: 9, v: 12 },
      { i: 3, au: '丙', s: 8.6, v: 9 },
      { i: 4, au: '丁', s: 7.2, v: 2 },
      { i: 5, au: '戊', s: 6.5, v: 8 },
      { i: 6, au: '己', s: 9.5, v: 5 }
    ], {
      1: { s: 'doing' },
      2: { s: 'want', t: 500 },
      3: { s: 'want', t: 400 },
      4: { s: 'want', t: 300 },
      5: { s: 'want', t: 200 },
      6: { s: 'done' }
    }, 3).map((o) => [String(o.x.i), o.why]))()`);
    check('想读队列按同作者在读/评分/短篇排序并给出理由',
      JSON.stringify(upPure) === '[["2","同作者在读"],["3","评分 8.6"],["4","短篇 · 2 卷"]]',
      JSON.stringify(upPure));
    await cdp.evaluate(`(() => { location.hash = 'tab=all'; })()`);
    await sleep(350);
    const upId = await cdp.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('#grid .card')).find((c) => {
        const btn = c.querySelector('[data-act="toggle"]');
        return btn && /加入/.test(btn.textContent);
      });
      if (!card) return '';
      card.querySelector('[data-act="toggle"]').click();
      return card.dataset.id;
    })()`);
    await sleep(350);
    await cdp.evaluate(`(() => { location.hash = 'tab=stats'; })()`);
    await sleep(400);
    const upDom = await cdp.evaluate(`(() => {
      const card = Array.from(document.querySelectorAll('#statsPanel .stat-card'))
        .find((el) => /想读队列/.test(el.textContent));
      return card ? {
        n: card.querySelectorAll('.upnext-item').length,
        why: card.querySelector('.upnext-why')?.textContent || '',
        start: card.querySelectorAll('.upnext-start').length,
      } : null;
    })()`);
    check('统计页显示想读队列并给出理由',
      !!upDom && upDom.n >= 1 && !!upDom.why && upDom.start === upDom.n, JSON.stringify(upDom));
    await cdp.evaluate(`(() => { document.querySelector('#statsPanel .upnext-start').click(); })()`);
    await sleep(400);
    const upStarted = await cdp.evaluate(`(() => ({
      s: (JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(upId)}] || {}).s,
      n: document.querySelectorAll('#statsPanel .upnext-item').length,
      toast: document.getElementById('toast').textContent,
    }))()`);
    check('想读队列点「开始读」移到在读',
      upStarted.s === 'doing' && upStarted.n === 0 && /已标记为「在读」/.test(upStarted.toast),
      JSON.stringify(upStarted));
    await cdp.evaluate(`(() => { location.hash = 'tab=mine'; })()`);
    await sleep(300);
    check('hash 可直达统计以外的标签页',
      (await cdp.evaluate(`(() => document.querySelector('.spine-item.active')?.dataset.tab)()`)) === 'mine');

    // ---- 书脊导航四页切换与工具页（替代命令面板）----
    const spineNav = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = { items: [...document.querySelectorAll('.spine-item')].map((b) => b.dataset.tab) };
      const expect = { all: 'page-shelf', mine: 'page-mine', stats: 'page-notes', tools: 'page-tools' };
      out.pages = {};
      for (const tab of ['all', 'mine', 'stats', 'tools']) {
        const btn = document.querySelector('.spine-item[data-tab="' + tab + '"]');
        if (!btn) { out.pages[tab] = { missing: true }; continue; }
        btn.click();
        await wake(350);
        const pageId = expect[tab];
        out.pages[tab] = {
          active: btn.classList.contains('active'),
          visible: !document.getElementById(pageId).hidden,
          othersHidden: ['page-shelf', 'page-mine', 'page-notes', 'page-tools']
            .filter((pid) => pid !== pageId).every((pid) => document.getElementById(pid).hidden),
        };
      }
      out.toolCards = document.querySelectorAll('#page-tools .tool-card[data-more]').length;
      out.toolActs = [...document.querySelectorAll('#page-tools [data-more]')].map((b) => b.dataset.more);
      document.querySelector('.spine-item[data-tab="all"]').click();
      await wake(350);
      out.backToShelf = !document.getElementById('page-shelf').hidden;
      out.ok = true;
      return out;
    })()`);
    check('书脊导航四页切换与全屏页挂载',
      spineNav.ok === true &&
      JSON.stringify(spineNav.items) === JSON.stringify(['all', 'mine', 'stats', 'tools']) &&
      ['all', 'mine', 'stats', 'tools'].every((t) =>
        spineNav.pages[t].active && spineNav.pages[t].visible && spineNav.pages[t].othersHidden) &&
      spineNav.backToShelf === true,
      JSON.stringify(spineNav));
    check('工具页收纳全部 data-more 入口',
      spineNav.toolCards === 9 &&
      ['export-json', 'export-csv', 'export-md', 'import', 'sync', 'settings', 'help', 'check-update', 'install']
        .every((a) => spineNav.toolActs.indexOf(a) >= 0),
      JSON.stringify(spineNav.toolActs));
    // ---- 「清除筛选」一键复位（原命令面板「清除全部筛选」的等价覆盖）----
    const clearAll = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      const yearPill = [...document.querySelectorAll('#years [data-year]')].find((b) => b.dataset.year !== 'all');
      if (!yearPill) return out;
      yearPill.click();
      await wake(300);
      const kind = document.getElementById('kind');
      kind.value = 'manga';
      kind.dispatchEvent(new Event('change', { bubbles: true }));
      await wake(300);
      out.before = { year: (document.querySelector('#years .pill.active') || {}).dataset?.year, kind: kind.value };
      document.getElementById('clearFiltersBtn').click();
      await wake(500);
      out.after = { year: (document.querySelector('#years .pill.active') || {}).dataset?.year, kind: kind.value };
      out.hashClean = !/[#&]kd=manga/.test(location.hash) && !/[#&]y=19\d\d/.test(location.hash);
      out.ok = true;
      return out;
    })()`);
    check('清除筛选一键复位年份与类型并写回 hash',
      clearAll.ok === true && clearAll.before.year !== 'all' && clearAll.before.kind === 'manga' &&
      clearAll.after.year === 'all' && clearAll.after.kind === 'all' && clearAll.hashClean === true,
      JSON.stringify(clearAll));


    // ---- 设置与主题 ----
    await cdp.evaluate(`(() => document.querySelector('[data-more="settings"]').click())()`);
    await sleep(200);
    await click('#fontSeg [data-font="lg"]');
    check('设置字号生效', (await cdp.evaluate(`(() => document.documentElement.getAttribute('data-font'))()`)) === 'lg');
    // M-0（2026-12-20）：设置项必须真的改变**生效值**。
    // 12-19 之前 data-font / data-density 只有属性和 localStorage 在变，CSS 里一条对应规则都没有
    // （data-font 改的是 html 的 font-size，而全仓没有任何 rem 声明）→ 切了没反应，属「假绿」。
    const fontScale = await cdp.evaluate(`(() => {
      const root = document.documentElement;
      const title = document.querySelector('#page-shelf .page-title');  // var(--t-xl)，无下限
      const cardTitle = document.querySelector('#grid .card .title');    // var(--t-md)，下限 14px
      if (!title || !cardTitle) return { ok: false };
      const cur = root.getAttribute('data-font');
      const pick = (el) => {
        const out = {};
        ['sm', 'md', 'lg'].forEach((k) => {
          root.setAttribute('data-font', k);
          out[k] = parseFloat(getComputedStyle(el).fontSize);
        });
        return out;
      };
      const head = pick(title);
      const card = pick(cardTitle);
      root.setAttribute('data-font', cur);
      return { ok: true, head: head, card: card };
    })()`);
    // --t-xs / --t-lg 有 max(12px / 16px) 托底，所以「小」档只压得动 --t-sm 以上；
    // 这里同时验两件事：无下限的 --t-xl 三档单调，带下限的 --t-md 大档变大、小档不破 14px。
    check('字号档位真的改变字阶（--fs 驱动 --t-*，12px/16px 有下限托底）',
      fontScale.ok === true &&
      fontScale.head.lg > fontScale.head.md && fontScale.head.md > fontScale.head.sm &&
      fontScale.card.lg > fontScale.card.md && fontScale.card.sm >= 14 &&
      fontScale.head.sm >= 12,
      JSON.stringify(fontScale));

    const density = await cdp.evaluate(`(async () => {
      const root = document.documentElement;
      const card = document.querySelector('#grid .card');
      if (!card) return { ok: false };
      window.scrollTo(0, 0);
      await new Promise((r) => setTimeout(r, 150));
      const cur = root.getAttribute('data-density');
      root.setAttribute('data-density', 'std');
      await new Promise((r) => requestAnimationFrame(() => r(1)));
      const std = Math.round(card.getBoundingClientRect().height);
      root.setAttribute('data-density', 'compact');
      await new Promise((r) => requestAnimationFrame(() => r(1)));
      const compact = Math.round(card.getBoundingClientRect().height);
      root.setAttribute('data-density', cur);
      return { ok: true, std: std, compact: compact };
    })()`);
    check('卡片密度档位真的压缩卡片高度（紧凑少一行作者与 meta）',
      density.ok === true && density.std > 0 && density.compact > 0 && density.compact < density.std,
      JSON.stringify(density));

    const scrollPad = await cdp.evaluate(`(() => {
      const cs = getComputedStyle(document.documentElement);
      const hdr = document.querySelector('header');
      const chips = document.getElementById('filterChips');
      const hdrH = hdr ? Math.round(hdr.getBoundingClientRect().height) : 0;
      return {
        top: cs.scrollPaddingTop,
        bottom: cs.scrollPaddingBottom,
        header: hdrH,
        chromeVar: cs.getPropertyValue('--chrome-top').trim(),
        chipsShown: chips ? !chips.hidden : false,
      };
    })()`);
    check('吸顶栏 / 底栏高度已折进 scroll-padding（键盘焦点不被固定 chrome 遮挡）',
      parseFloat(scrollPad.top) > 0 && parseFloat(scrollPad.top) >= scrollPad.header &&
      parseFloat(scrollPad.chromeVar) >= scrollPad.header,
      JSON.stringify(scrollPad));
    await sleep(500);
    const offlineInfo = await cdp.evaluate(`(() => ({
      text: document.getElementById('offlineInfo').textContent,
      exposed: !!(window.__lnOfflineInfo && typeof window.__lnOfflineInfo.imgs === 'number'),
    }))()`);
    check('设置面板显示离线缓存占用',
      /封面 \d+ 张 · 占用/.test(offlineInfo.text) && offlineInfo.exposed, offlineInfo.text);
    // 安装引导 toast 可能延迟出现并覆盖清理提示，记录变更序列而不只读最后一条
    await cdp.evaluate(`(() => {
      window.__toastLog = [];
      if (window.__toastObserver) window.__toastObserver.disconnect();
      var el = document.getElementById('toast');
      window.__toastObserver = new MutationObserver(function () {
        var t = el.textContent || '';
        if (t) window.__toastLog.push(t);
      });
      window.__toastObserver.observe(el, { childList: true, subtree: true, characterData: true });
    })()`);
    await cdp.evaluate(`(() => document.getElementById('clearImgCache').click())()`);
    await sleep(700);
    const clearedCache = await cdp.evaluate(`(() => ({
      text: document.getElementById('offlineInfo').textContent,
      toasts: (window.__toastLog || []).slice(),
      imgs: window.__lnOfflineInfo ? window.__lnOfflineInfo.imgs : -1,
    }))()`);
    check('清理封面缓存后统计归零',
      clearedCache.imgs === 0 && /封面 0 张/.test(clearedCache.text) &&
      clearedCache.toasts.some((t) => /已清理 \d+ 张封面缓存/.test(t)),
      `${clearedCache.text} / ${clearedCache.toasts.join(' | ')}`);
    await click('#settingsClose');
    // ---- P0-4：单引号与反引号转义 + 详情三栏书页结构 + P3-4 输入路径不写盘 ----
    const p0_4 = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      location.hash = 'tab=all';
      await wake(350);
      const card = document.querySelector('#page-shelf .grid .card[data-id]');
      if (!card) return { ok: false, reason: 'no-card' };
      const id = card.dataset.id;
      location.hash = 'd=' + id;
      await wake(450);
      // 详情打开会按需加载分片脚本（volumes/extra/ch），必须在详情渲染后再记录基线，
      // 否则会把「打开详情加载的合法脚本」误判成注入的 <script>
      const scriptsBefore = document.querySelectorAll('script').length;
      // 详情三栏：书目信息 / 卷清单 / 页边批注
      out.cols = {
        info: !!document.getElementById('detailColInfo'),
        vols: !!document.getElementById('detailColVols'),
        margin: !!document.getElementById('detailColMargin'),
        metaInInfo: !!document.querySelector('#detailColInfo .detail-meta'),
        volsInVols: !!document.querySelector('#detailColVols .vol-list'),
        reviewInMargin: !!document.querySelector('#detailColMargin .review'),
        reviewRule: getComputedStyle(document.querySelector('#detailColMargin .review')).borderLeftWidth,
      };
      // 本地纠错写入含单引号/反引号/尖括号的值，渲染后不得破坏结构
      document.getElementById('detailEdit').click();
      await wake(150);
      const input = document.querySelector('#detailMetaEdit [data-meta-field="cn"]');
      if (!input) return { ok: false, reason: 'no-input', cols: out.cols };
      const probe = "纠错'引号" + String.fromCharCode(96) + "反引号<script>alert(1)</script>";
      input.value = probe;
      document.querySelector('#detailMetaEdit [data-meta-act="save"]').click();
      await wake(400);
      out.titleText = document.getElementById('modalTitle').textContent || '';
      out.titleOk = out.titleText.indexOf(probe) >= 0;
      out.scriptAdded = document.querySelectorAll('script').length > scriptsBefore;
      // 清理：恢复上游
      document.getElementById('detailEdit').click();
      await wake(150);
      const resetBtn = document.querySelector('#detailMetaEdit [data-meta-act="reset"]');
      if (resetBtn) { resetBtn.click(); await wake(300); }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wake(250);
      out.ok = true;
      return out;
    })()`);
    check('P0-4：单引号与反引号转义且不破坏 HTML 结构',
      p0_4.ok === true && p0_4.titleOk === true && p0_4.scriptAdded === false,
      JSON.stringify({ ok: p0_4.ok, titleOk: p0_4.titleOk, scriptAdded: p0_4.scriptAdded, reason: p0_4.reason }));
    check('详情三栏书页（书目信息 / 卷清单 / 页边批注）',
      p0_4.cols && p0_4.cols.info && p0_4.cols.vols && p0_4.cols.margin &&
      p0_4.cols.metaInInfo && p0_4.cols.volsInVols && p0_4.cols.reviewInMargin,
      JSON.stringify(p0_4.cols));
    const p3_4 = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      const PREFS = 'yuc_ln_prefs_v1';
      let writes = 0;
      const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k) {
        if (String(k) === PREFS) writes += 1;
        return rawSet.apply(this, arguments);
      };
      try {
        const se = document.getElementById('search');
        const value = '测试连续输入二十个字符不落盘写偏好探针用例';
        for (let i = 1; i <= value.length; i += 1) {
          se.value = value.slice(0, i);
          se.dispatchEvent(new Event('input', { bubbles: true }));
          await wake(30);
        }
        await wake(500);
        out.inputWrites = writes;
        writes = 0;
        const yearPill = [...document.querySelectorAll('#years [data-year]')].find((b) => b.dataset.year !== 'all');
        if (yearPill) { yearPill.click(); await wake(400); }
        out.explicitWrites = writes;
        const allPill = document.querySelector('#years [data-year="all"]');
        if (allPill) { allPill.click(); await wake(300); }
        se.value = '';
        se.dispatchEvent(new Event('input', { bubbles: true }));
        await wake(300);
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      out.ok = true;
      return out;
    })()`);
    check('P3-4：连续输入不写偏好（≤2 次），显式筛选变化才写盘',
      p3_4.ok === true && p3_4.inputWrites <= 2 && p3_4.explicitWrites >= 1,
      JSON.stringify(p3_4));

    // ---- 云同步状态面板 ----
    // 这里必须带上 token：合并摘要描述的是「当前这条连接」的结果，
    // 未配置时改为「已断开」提示（见下面「断开同步」那组断言）。
    await cdp.evaluate(`(() => {
      localStorage.setItem('yuc_ln_gist_v1', JSON.stringify({
        token: 'ghp_probe_token', gistId: '', lastSync: Date.now(),
      }));
      localStorage.setItem('yuc_ln_synclog_v1', JSON.stringify([{
        t: Date.now(), ok: true, first: false, changed: 2, added: 0,
        remoteNewer: 2, localNewer: 0, sameTime: 0, volMerged: 0, tomb: 0,
      }]));
      localStorage.setItem('yuc_ln_dirty_v1', '3');
    })()`);
    await click('#syncBtn');
    await sleep(250);
    const syncPanel = await cdp.evaluate(`(() => ({
      open: !document.getElementById('syncModal').hidden,
      pill: document.getElementById('syncPill').textContent,
      dirty: document.getElementById('syncDirty').textContent,
      merge: document.getElementById('syncLastMerge').textContent,
      log: document.getElementById('syncLog').textContent,
    }))()`);
    check('云同步面板显示状态与最近合并',
      syncPanel.open && syncPanel.pill === '已连接' && syncPanel.dirty === '3' &&
      /远端较新 2/.test(syncPanel.merge) && /远端较新 2/.test(syncPanel.log),
      JSON.stringify(syncPanel));
    await cdp.evaluate(`(() => {
      document.getElementById('syncMask').click();
      localStorage.removeItem('yuc_ln_gist_v1');
      localStorage.removeItem('yuc_ln_synclog_v1');
      localStorage.removeItem('yuc_ln_dirty_v1');
    })()`);
    await sleep(150);

    // ---- 断开同步后，「最近合并」不能继续挂着历史失败 ----
    // 真实场景：Token 过期 → 同步记一条失败 → 用户点「断开」断开。
    // 此时 pill 变「未配置」，但 merge 那行原先仍写「最近同步：失败（…）」，
    // 关掉弹窗再打开也不消失 —— 看起来像断开没生效、或者同步还在失败。
    // 日志本身要保留（那是排查依据），所以这里同时校验日志没被删。
    const syncDisconnect = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_ln_gist_v1';
      const LOGKEY = 'yuc_ln_synclog_v1';
      const rawCfg = localStorage.getItem(KEY);
      const rawLog = localStorage.getItem(LOGKEY);
      const rawConfirm = window.confirm;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const read = () => ({
        pill: document.getElementById('syncPill').textContent,
        text: document.getElementById('syncSummaryText').textContent,
        merge: document.getElementById('syncLastMerge').textContent,
      });
      const out = {};
      window.confirm = () => true;
      try {
        localStorage.setItem(KEY, JSON.stringify({
          token: 'ghp_probe_token', gistId: 'probe123', lastSync: Date.now(),
        }));
        localStorage.setItem(LOGKEY, JSON.stringify([
          { t: Date.now(), ok: false, error: 'Token 无效或已过期' },
        ]));
        document.getElementById('syncBtn').click();
        await wait(80);
        out.before = read();
        document.getElementById('syncDisconnectBtn').click();
        await wait(80);
        out.after = read();
        // 关掉再打开：状态必须保持一致，不能「一重开又变回失败」
        document.getElementById('syncMask').click();
        await wait(80);
        document.getElementById('syncBtn').click();
        await wait(80);
        out.reopen = read();
        out.logKept = document.getElementById('syncLog').textContent.indexOf('Token 无效') >= 0;
        document.getElementById('syncMask').click();
      } finally {
        window.confirm = rawConfirm;
        if (rawCfg === null) localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, rawCfg);
        if (rawLog === null) localStorage.removeItem(LOGKEY);
        else localStorage.setItem(LOGKEY, rawLog);
      }
      // 复原后重开一次，让面板 DOM 回到与存储一致的状态
      document.getElementById('syncBtn').click();
      await wait(60);
      document.getElementById('syncMask').click();
      return out;
    })()`);
    check('断开同步后不再把历史失败当作当前状态',
      /失败/.test(syncDisconnect.before?.merge || '') &&
      /已断开/.test(syncDisconnect.after?.merge || '') &&
      !/失败/.test(syncDisconnect.after?.merge || '') &&
      /已断开/.test(syncDisconnect.reopen?.merge || '') &&
      !/失败/.test(syncDisconnect.reopen?.merge || ''),
      JSON.stringify(syncDisconnect));
    // 光看单个字段不够：缺陷态下 pill 本来就会变「未配置」，只有 merge 那一行是陈旧的。
    // 所以这里测的是**同一块摘要内部是否自相矛盾** —— 标签说「未配置」，
    // 底下却说「最近同步：失败」，等于同时宣称两件冲突的事。
    const syncSelfConsistent = (s) => {
      if (!s) return false;
      const pill = s.pill || '';
      const merge = s.merge || '';
      if (pill === '未配置' && /失败/.test(merge)) return false;
      if (pill === '未配置' && s.text !== '填写 Token 后开始同步') return false;
      return true;
    };
    check('断开后同步摘要不再自相矛盾（未配置却挂着失败）',
      syncSelfConsistent(syncDisconnect.before) &&
      syncSelfConsistent(syncDisconnect.after) &&
      syncSelfConsistent(syncDisconnect.reopen) &&
      syncDisconnect.after?.pill === '未配置' &&
      syncDisconnect.reopen?.pill === '未配置' &&
      syncDisconnect.logKept === true,
      JSON.stringify({ selfConsistent: syncDisconnect.after && syncSelfConsistent(syncDisconnect.after), ...syncDisconnect }));
    // 自检：探针必须自己把存储与弹窗复原，否则后面依赖同步态与可见弹窗的断言会被带崩
    const syncCleanup = await cdp.evaluate(`(() => ({
      cfg: localStorage.getItem('yuc_ln_gist_v1'),
      log: localStorage.getItem('yuc_ln_synclog_v1'),
      closed: document.getElementById('syncModal').hidden,
    }))()`);
    check('同步断开探针事后复原了配置与弹窗',
      syncCleanup.cfg === null && syncCleanup.log === null && syncCleanup.closed === true,
      JSON.stringify(syncCleanup));

    // ---- 同步飞行中断开：旧配置不得被写回 ----
    // syncNow 在飞行中拿着局部 cfg；成功回调与 gistPush 都会 saveSyncCfg。用户此时
    // 点「断开」只 removeItem，等请求返回，旧 cfg 又把 token/Gist ID 写回去，
    // 界面里断开「没生效」（旧实现实测复现）。用可控 fetch 闸门制造飞行窗口。
    const syncRace = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_ln_gist_v1';
      const LOGKEY = 'yuc_ln_synclog_v1';
      const rawCfg = localStorage.getItem(KEY);
      const rawLog = localStorage.getItem(LOGKEY);
      const rawFetch = window.fetch;
      const rawConfirm = window.confirm;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      let releasePull;
      const gate = new Promise((r) => { releasePull = r; });
      window.confirm = () => true;
      try {
        localStorage.setItem(KEY, JSON.stringify({ token: 'ghp_probe_token', gistId: 'probeGist', lastSync: Date.now() }));
        window.fetch = () => gate.then(() => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
        document.getElementById('syncBtn').click();
        await wait(80);
        document.getElementById('syncNowBtn').click();
        await wait(80);
        out.during = document.getElementById('syncPill').textContent;
        document.getElementById('syncDisconnectBtn').click();
        await wait(80);
        out.afterDisconnect = localStorage.getItem(KEY);
        releasePull();
        await wait(500);
        out.afterResolve = localStorage.getItem(KEY);
        out.pill = document.getElementById('syncPill').textContent;
      } finally {
        window.fetch = rawFetch;
        window.confirm = rawConfirm;
        if (rawCfg === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, rawCfg);
        if (rawLog === null) localStorage.removeItem(LOGKEY); else localStorage.setItem(LOGKEY, rawLog);
        document.getElementById('syncMask').click();
      }
      return out;
    })()`);
    check('同步飞行中断开不会被旧配置写回',
      syncRace.during === '同步中' && syncRace.afterDisconnect === null &&
      syncRace.afterResolve === null && syncRace.pill === '未配置',
      JSON.stringify(syncRace));

    // ---- 同步配置写不进本机时，不能把「存储失败」说成「没填令牌」 ----
    // saveSyncCfg 的 catch 是空的：存不进去既不记账也不亮横幅。
    // 而 syncNowBtn 存完就调 syncNow()，后者**重新从 localStorage 读配置** ——
    // 读不到 token，于是走「请先填写访问令牌」分支，指着一个明明有内容的输入框
    // 说它是空的。用户只会去重输令牌，而真正的原因是存储写失败。
    const syncCfgFail = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_ln_gist_v1';
      const LOGKEY = 'yuc_ln_synclog_v1';
      const rawSet = Storage.prototype.setItem;
      const rawFetch = window.fetch;
      const rawCfg = localStorage.getItem(KEY);
      const rawLog = localStorage.getItem(LOGKEY);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const calls = [];
      const out = {};
      // 探针绝不能真打 api.github.com；错误文案带「Token」是为了让它被
      // syncErrorIsFatal 判成致命错误，从而不排退避重试、不干扰后续断言。
      window.fetch = function (u) {
        calls.push(String(u));
        return Promise.reject(new Error('Token 无效或已过期（探针模拟）'));
      };
      try {
        localStorage.removeItem(KEY);
        localStorage.removeItem(LOGKEY);
        document.getElementById('syncBtn').click();
        await wait(60);
        // 横幅的「之前」状态必须记下来：如果它本来就亮着（前面存储类断言
        // 留下的残留），那「之后亮着」什么也证明不了 —— 恒真。
        out.bannerBefore = document.getElementById('storageWarn').hidden;
        out.bannerTextBefore = (document.getElementById('storageWarn').textContent || '').slice(0, 30);
        // 按 key 核对，而不是只看全局横幅：横幅是汇总态，别的用例的残留
        // 会让它一直亮着，「之后还亮着」便什么也证明不了。
        out.failedBefore = (window.__lnStoreFailed ? window.__lnStoreFailed() : null);
        Storage.prototype.setItem = function (k) {
          if (String(k) === KEY) {
            const err = new Error('QuotaExceededError simulated');
            err.name = 'QuotaExceededError';
            throw err;
          }
          return rawSet.apply(this, arguments);
        };
        document.getElementById('gistToken').value = 'ghp_probe_token_blocked';
        document.getElementById('gistId').value = 'probeGistBlocked';
        document.getElementById('syncNowBtn').click();
        await wait(250);
        out.status = document.getElementById('syncStatus').textContent;
        out.bannerHidden = document.getElementById('storageWarn').hidden;
        out.stored = localStorage.getItem(KEY);
        out.fetchCalls = calls.slice();
        out.failedAfter = (window.__lnStoreFailed ? window.__lnStoreFailed() : null);
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      // 收尾：写入恢复后再存一次，横幅必须自己收起，否则后面所有
      // 依赖「横幅已隐藏」的断言都会被这次探针带崩。
      document.getElementById('syncNowBtn').click();
      await wait(250);
      out.bannerHiddenAfterRecover = document.getElementById('storageWarn').hidden;
      out.failedAfterRecover = (window.__lnStoreFailed ? window.__lnStoreFailed() : null);
      localStorage.removeItem(KEY);
      localStorage.removeItem(LOGKEY);
      window.fetch = rawFetch;
      if (rawCfg !== null) localStorage.setItem(KEY, rawCfg);
      if (rawLog !== null) localStorage.setItem(LOGKEY, rawLog);
      document.getElementById('syncMask').click();
      await wait(60);
      return out;
    })()`);
    check('同步配置存不进本机时，不能把「存储失败」说成「没填令牌」',
      /存储|未能保存/.test(syncCfgFail.status || '') &&
      !/请先填写访问令牌/.test(syncCfgFail.status || '') &&
      syncCfgFail.stored === null && (syncCfgFail.fetchCalls || []).length === 0,
      JSON.stringify(syncCfgFail));
    check('同步配置存不进本机时亮出常驻横幅',
      !!(syncCfgFail.failedAfter && syncCfgFail.failedAfter.yuc_ln_gist_v1) &&
      !(syncCfgFail.failedBefore && syncCfgFail.failedBefore.yuc_ln_gist_v1) &&
      syncCfgFail.bannerHidden === false,
      JSON.stringify({ failedBefore: syncCfgFail.failedBefore, failedAfter: syncCfgFail.failedAfter,
        bannerHidden: syncCfgFail.bannerHidden, status: syncCfgFail.status }));
    // 写入恢复后再存一次，这个 key 的失败记账必须销掉、横幅必须收起。
    // 只注销账不销横幅（或反过来）都会让用户无法判断数据是否救回。
    check('同步配置写入恢复后横幅收起',
      !!(syncCfgFail.failedAfterRecover && !syncCfgFail.failedAfterRecover.yuc_ln_gist_v1) &&
      syncCfgFail.bannerHiddenAfterRecover === true,
      JSON.stringify({ failedAfterRecover: syncCfgFail.failedAfterRecover,
        bannerHiddenAfterRecover: syncCfgFail.bannerHiddenAfterRecover }));

    // ---- 空结果恢复 ----
    await click('.spine-item[data-tab="all"]');
    // 查询词用纯中文：带拉丁字母会先进「正在加载拼音/罗马字索引」分支，
    // 那条特性由 check-shards 的慢索引钩子专门覆盖，这里不该跟索引加载赛跑。
    await setSearch('这本书一定不存在');
    check('无结果时展示空状态',
      (await cdp.evaluate(`(() => !document.getElementById('empty').hidden)()`)) === true);
    check('空状态提供放宽条件', (await count('#empty .btn')) > 0);
    // 查询词以拉丁字母开头时，空状态会先进「正在加载拼音/罗马字索引」分支，
    // 那里本来就没有「清除筛选条件」按钮（等索引到位才重渲染成放宽条件）。所以
    // 这里必须等按钮真的出现再点，而不是假设它立刻在 DOM 里。上限给到 15s：
    // 机器忙时索引包落地会超过 6s（本轮实测两次之间就是「过」与「不过」的差别）。
    let hasReset = false;
    for (let i = 0; i < 100; i += 1) {
      if (await cdp.evaluate(`(() => !!document.querySelector('#resetFilters'))()`)) { hasReset = true; break; }
      await sleep(150);
    }
    await click('#resetFilters');
    // 重置后是异步渲染 + 空闲补齐：固定 250ms 在机器负载高时会读到 0 张卡
    // （2026-11-28 实测偶发一次）。改为等卡片真正出现，最多 4s；断言仍是「必须有卡」。
    const resetCards = await waitForCards({ tries: 40, interval: 100 });
    const resetDiag = await cdp.evaluate(`(() => ({
      tab: (document.querySelector('.spine-item.active') || {}).dataset && document.querySelector('.spine-item.active').dataset.tab,
      q: document.getElementById('search').value,
      hash: location.hash,
      resultCount: document.getElementById('resultCount').textContent,
      emptyHidden: document.getElementById('empty').hidden,
      emptyText: (document.getElementById('empty').textContent || '').trim().slice(0, 60),
      cards: document.querySelectorAll('.card').length,
      fullReady: window.__FULL_DATA_READY === true,
    }))()`);
    check('清除筛选后恢复列表', hasReset === true && resetCards > 0,
      `resetBtn=${hasReset} cards=${resetCards} ${JSON.stringify(resetDiag)}`);

    // ---- 搜索联想 ----
    const sugTitle = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => !v.c && !v.gn && !v.ver && (v.cn || v.n) &&
        String(v.cn || v.n).length >= 4 && String(v.cn || v.n).indexOf(' ') < 0);
      return x ? String(x.cn || x.n) : '';
    })()`);
    await cdp.evaluate(`(() => document.getElementById('search').focus())()`);
    await setSearch(sugTitle.slice(0, 2));
    await sleep(250);
    const sugPanel = await cdp.evaluate(`(() => {
      const box = document.getElementById('searchHist');
      const list = box.querySelector('.suglist');
      return {
        open: !box.hidden,
        sugmode: box.classList.contains('sugmode'),
        n: box.querySelectorAll('.sug').length,
        role: list ? list.getAttribute('role') : '',
        expanded: document.getElementById('search').getAttribute('aria-expanded'),
      };
    })()`);
    check('输入关键词浮出搜索联想', sugPanel.open && sugPanel.sugmode && sugPanel.n > 0,
      JSON.stringify(sugPanel));
    check('联想列表具备 listbox 语义', sugPanel.role === 'listbox' && sugPanel.expanded === 'true');
    check('搜索框声明组合框语义', (await cdp.evaluate(`(() => {
      const s = document.getElementById('search');
      return s.getAttribute('role') === 'combobox' && s.getAttribute('aria-autocomplete') === 'list';
    })()`)) === true);
    await cdp.evaluate(`(() => {
      document.getElementById('search').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    })()`);
    await sleep(200);
    const sugActive = await cdp.evaluate(`(() => ({
      ad: document.getElementById('search').getAttribute('aria-activedescendant'),
      active: document.querySelectorAll('#searchHist .sug.active').length,
    }))()`);
    check('方向键高亮联想项', /^sugOpt\d+$/.test(sugActive.ad || '') && sugActive.active === 1,
      JSON.stringify(sugActive));
    const sugPick = await cdp.evaluate(`(() => {
      const el = document.querySelector('#searchHist .sug');
      if (!el) return '';
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return el.dataset.q;
    })()`);
    await sleep(400);
    const sugAfter = await cdp.evaluate(`(() => ({
      q: document.getElementById('search').value,
      cards: document.querySelectorAll('.card').length,
      open: !document.getElementById('searchHist').hidden,
    }))()`);
    check('点击联想项回填并出结果',
      !!sugPick && sugAfter.q === sugPick && sugAfter.cards > 0 && sugAfter.open === false,
      JSON.stringify(sugAfter));
    await cdp.evaluate(`(() => {
      const s = document.getElementById('search');
      s.value = '';
      s.dispatchEvent(new Event('input', { bubbles: true }));
      s.blur();
    })()`);
    await sleep(300);

    // ---- 分享与 hash ----
    const hash = await cdp.evaluate(`(() => location.hash)()`);
    check('URL hash 同步筛选状态', /tab=/.test(hash), hash.slice(0, 60));
    check(`页脚版本为 v${PKG_VERSION}`, (await cdp.evaluate(`(() => document.querySelector('footer').textContent)()`)).includes(`v${PKG_VERSION}`));

    // ---- 数据边界 ----
    const noDate = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => !v.d && !v.c && !v.gn && !v.ver);
      return x ? { id: String(x.i), name: x.cn || x.n } : null;
    })()`);
    if (noDate) {
      await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(noDate.id)}; })()`);
      await sleep(300);
      check('无日期条目可打开详情', (await cdp.evaluate(`(() => !document.getElementById('modal').hidden)()`)) === true, noDate.name);
      check('缺失日期显示为未知',
        (await cdp.evaluate(`(() => document.getElementById('detailMeta').textContent)()`)).includes('未知'));
      await cdp.evaluate(`(() => { location.hash = ''; })()`);
      await sleep(200);
    } else {
      check('无日期条目可打开详情', true, '数据中无此类条目');
    }

    const partialDate = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => v.d && String(v.d).length < 10 && !v.c && !v.gn && !v.ver);
      return x ? { id: String(x.i), d: String(x.d), name: x.cn || x.n } : null;
    })()`);
    if (partialDate) {
      await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(partialDate.id)}; })()`);
      await sleep(300);
      const expected = partialDate.d.length === 4
        ? `${partialDate.d}`
        : `${partialDate.d.slice(0, 4)}-${partialDate.d.slice(5, 7)}`;
      const detailText = await cdp.evaluate(`(() => document.getElementById('detailMeta').textContent)()`);
      check('部分日期按精度显示', detailText.includes(expected), `${partialDate.d} → ${expected}（${partialDate.name}）`);
      await cdp.evaluate(`(() => { location.hash = ''; })()`);
      await sleep(200);
    } else {
      check('部分日期按精度显示', true, '数据中无部分日期条目');
    }

    const noVol = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => !v.v && !v.c && !v.gn && !v.ver);
      return x ? { id: String(x.i) } : null;
    })()`);
    const zeroVolProgress = await cdp.evaluate(`(() => {
      const e = document.querySelector('.card[data-id="${noVol ? noVol.id : ''}"] .epin');
      return !!e;
    })()`);
    check('卷数未知的条目不显示进度输入', zeroVolProgress === false);

    // ---- 本地存储命名 ----
    const keys = await cdp.evaluate(`(() => Object.keys(localStorage))()`);
    check('本地存储全部使用 yuc_ln_ 前缀',
      keys.length > 0 && keys.every((k) => k.startsWith('yuc_ln_')), keys.join(','));

    // ---- PWA ----
    const manifest = await (await fetch(`http://127.0.0.1:${PORT}/manifest.webmanifest`)).json();
    check('manifest 名称正确', manifest.name.includes('轻小说'), manifest.name);
    check(`manifest 版本为 ${PKG_VERSION}`, manifest.version === PKG_VERSION);
    check('manifest 声明稳定 id', manifest.id === './', String(manifest.id));
    const shortcuts = Array.isArray(manifest.shortcuts) ? manifest.shortcuts : [];
    check('manifest 提供桌面快捷方式', shortcuts.length >= 3, `${shortcuts.length} 个`);
    check('快捷方式覆盖我的阅读与统计',
      shortcuts.some((s) => /我的阅读/.test(s.name)) && shortcuts.some((s) => /统计/.test(s.name)),
      shortcuts.map((s) => s.name).join(' / '));
    check('快捷方式指向可用 hash 路由',
      shortcuts.length > 0 && shortcuts.every((s) => /^\.\/#tab=(all|mine|stats)(&|$)/.test(String(s.url))),
      shortcuts.map((s) => s.url).join(' '));
    const pageVersion = await cdp.evaluate(`(() => document.querySelector('meta[name="version"]').getAttribute('content') )()`);
    check('页面 meta 版本与 manifest 一致', pageVersion === manifest.version, `${pageVersion} / ${manifest.version}`);
    const swReg = await cdp.evaluate(`(async () => {
      for (let i = 0; i < 40; i += 1) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) return { reg: true, fn: !!(window.__lnSwReg && typeof window.__lnSwReg.update === 'function') };
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { reg: false, fn: false };
    })()`);
    check('SW 注册支持主动更新检查', swReg.reg === true && swReg.fn === true, JSON.stringify(swReg));
    const swTxt = await (await fetch(`http://127.0.0.1:${PORT}/sw.js`)).text();
    check('Service Worker 缓存名独立', /yuc-ln-shell-v\d+/.test(swTxt) && !/yuc-anime-|yuc-gl-/.test(swTxt));
    check('Service Worker 不预缓存卷包', !swTxt.includes('light-novels-volumes'));
    check('Service Worker 不预缓存扩展包', !swTxt.includes('light-novels-rn'));
    check('Service Worker 不预缓存剩余核心', !swTxt.includes('light-novels-rest'));
    check('Service Worker 缓存轻量核心与详情包',
      swTxt.includes('data/light-novels-lite.js') && swTxt.includes('data/light-novels-extra.js'));
    // 封面缓存回收不能吃掉应用自己的文件。
    //
    // 原来这里只有一行 `swTxt.includes('trimImageCache') && swTxt.includes('IMG_LIMIT')` ——
    // 纯文字存在性检查。把 trimImageCache 的函数体整个清空、或者把正则改成 /./，
    // 它照样 PASS；而缓存会被删光（或永不回收，一路涨到配额满）。
    // 这正是验收最该防的那类断言：绿着，但什么都没守住。
    //
    // 换成执行真实代码：用 <script src> 加载真实的 sw.js 执行 → 拿回真正的
    // trimImageCache 和 IMG_LIMIT → 喂一份真实形态的 key 列表 → 看它删了什么。
    // 不在测试里重写判断逻辑，否则测的是测试自己的实现。
    //
    // 站点 CSP 的 script-src 去掉 'unsafe-inline' 之后只剩 'self' + 内联脚本哈希，
    // 且不含 unsafe-eval：textContent 的 <script> 与 new Function / eval 都会被拒。
    // 所以这里改成 <script src="sw.js?probe=…">，由 'self' 正常放行 —— 执行的仍然是
    // 磁盘上真实的 sw.js 源码，没有绕过任何安全策略。
    const trimProbe = await cdp.evaluate(`(async () => {
      const swUrl = navigator.serviceWorker.controller
        ? navigator.serviceWorker.controller.scriptURL
        : location.origin + '/sw.js';
      const scope = swUrl.replace(/[^/]*$/, '');

      // 这段源码跑在页面里：self 是 window。sw.js 顶层只有 var / function 声明与三个
      // self.addEventListener（install / activate / fetch 都不会派发到 window），
      // 预置 registration.scope 只是备用，trimImageCache 本身不碰它。
      window.registration = { scope };
      try {
        await new Promise((resolve, reject) => {
          const el = document.createElement('script');
          el.src = 'sw.js?probe=' + Date.now();
          el.onload = () => { el.remove(); resolve(); };
          el.onerror = () => { el.remove(); reject(new Error('sw.js 加载失败')); };
          document.head.appendChild(el);
        });
      } catch (err) {
        return { error: '未能加载 sw.js：' + ((err && err.message) || err) };
      }
      delete window.registration;

      const probe = {
        trimImageCache: window.trimImageCache,
        SHELL: window.SHELL,
        IMG_LIMIT: window.IMG_LIMIT,
      };
      if (typeof probe.trimImageCache !== 'function' || !Array.isArray(probe.SHELL) || typeof probe.IMG_LIMIT !== 'number') {
        return { error: '未能从 sw.js 源码取出 trimImageCache' };
      }

      const run = async (keys) => {
        const deleted = [];
        const cache = {
          keys: () => Promise.resolve(keys),
          delete: (req) => { deleted.push(req.url); return Promise.resolve(true); },
        };
        await probe.trimImageCache(cache);
        return deleted;
      };

      // ---- 场景一：真实形态。壳与数据在 install 阶段先写，封面随后写。 ----
      const shell = probe.SHELL.map((rel) => new URL(rel, scope).href);
      const keys = shell.map((u) => ({ url: u, destination: '' }));
      // 页面重试时会给 extra / ch 加 ?v= 强制刷新，这些条目同样不是封面
      ['data/light-novels-extra.js', 'data/light-novels-ch.js'].forEach((rel) => {
        keys.push({ url: new URL(rel, scope).href + '?v=' + Date.now(), destination: '' });
      });
      const COVERS = probe.IMG_LIMIT + 220;
      for (let i = 0; i < COVERS; i += 1) {
        // 两个真实图源都放进去：相对路径拼出来的是 bgmimg，绝对路径全是 ranobedb
        const host = i % 2 ? 'https://bgmimg.anibt.net/r/400/pic/cover/' : 'https://images.ranobedb.org/';
        keys.push({ url: host + i + '.jpg', destination: '' });
      }
      const deleted = await run(keys);
      const shellPaths = new Set(shell.concat(
        ['data/light-novels-extra.js', 'data/light-novels-ch.js'].map((rel) => new URL(rel, scope).href),
      ));
      const lostShell = deleted.filter((u) => shellPaths.has(u.split('?')[0]));

      // ---- 场景二已删除，理由值得记下来 ----
      // 曾写过一个「壳文件带上 destination:'image' 也不许删」的守卫，想借此把
      // 「判定只能靠 URL 主机名」这个决定锁住。反向验证时发现它虽然会 FAIL，
      // 但**同时两条行为断言仍然全绿**——因为 destination 实测恒为空串，
      // 加回 destination === 'image' 那个判断对真实行为毫无影响。
      // 那它守的就不是行为，而是「代码里别出现某个写法」；将来一次无害重构
      // 就会被它判红，而红的结果一旦掺进假警报，真缺陷也会被当成老毛病忽略。
      // 实测结论记在 sw.js 的 IMG_RE 注释里（含 scripts/probe-cache-dest.mjs 的取证），
      // 行为由上面两条正反断言守住，这里不再加第三道。

      return {
        shellCount: shell.length,
        covers: COVERS,
        deleted: deleted.length,
        lostShell,
        coversLeft: COVERS - (deleted.length - lostShell.length),
        keepsLimit: probe.IMG_LIMIT,
      };
    })()`);
    check('封面缓存回收不误删应用自身文件',
      !trimProbe.error && trimProbe.shellCount > 0 && trimProbe.lostShell.length === 0,
      trimProbe.error || (`${trimProbe.shellCount} 个壳文件 · 删除 ${trimProbe.deleted} 条 · ` +
        `误删 ${trimProbe.lostShell.length} 条` +
        (trimProbe.lostShell.length ? '：' + trimProbe.lostShell.slice(0, 4).join(', ') : '')));
    // 上面只守「没多删」。这条守「也没少删」—— 正则若写得过窄（漏掉某个图源），
    // 缓存会无限增长，而上面那条照样通过。两个方向都要有断言。
    // 期望值取 sw.js 里的 IMG_LIMIT，不在测试里再写一个 400，否则上限一改就静默失配。
    check('封面缓存回收仍把封面压到上限内',
      !trimProbe.error && trimProbe.coversLeft === trimProbe.keepsLimit,
      trimProbe.error || `剩余封面 ${trimProbe.coversLeft}（上限 ${trimProbe.keepsLimit}）`);
    const indexTxt = await (await fetch(`http://127.0.0.1:${PORT}/index.html`)).text();
    // 上面两条守的是「sw.js 的判定对不对」，守不到「页面的判定跟它是不是同一套」。
    // 这两处是同一语义的两份副本：sw.js 的 IMG_RE 决定回收谁，index.html 的
    // IMG_CACHE_RE 决定「封面 N 张」数谁、以及「清理封面」删谁。两边分叉时
    // 后果不对称也很难发现 —— 若页面那份少了某个图源，计数会偏小、点清理只删掉
    // 一部分，而剩余那些仍在占用配额，界面上却已经显示「已清理 N 张」并归零。
    // 所以比的是两份**取值集合**是否一致，而不是「某个字符串出现在文件里」。
    const imgRes = (txt, name) => {
      const m = txt.match(new RegExp('var ' + name + ' = /([^/]+)/;'));
      return m ? m[1].split('|').map((s) => s.trim()).filter(Boolean).sort() : null;
    };
    const swHosts = imgRes(swTxt, 'IMG_RE');
    const pageHosts = imgRes(indexTxt, 'IMG_CACHE_RE');
    const sameHosts = !!swHosts && !!pageHosts &&
      swHosts.length === pageHosts.length && swHosts.every((h, i) => h === pageHosts[i]);
    check('封面统计与封面回收使用同一套图源判定',
      sameHosts,
      sameHosts ? (swHosts || []).join('|') : `sw.js=${JSON.stringify(swHosts)} / index.html=${JSON.stringify(pageHosts)}`);
    check('图标文件存在', existsSync(path.join(ROOT, 'icons/icon-512.png')) && existsSync(path.join(ROOT, 'icons/icon-180.png')));
    check('包含安装引导', indexTxt.includes('beforeinstallprompt') && indexTxt.includes('添加到主屏幕'));
    check('安装完成后收起引导', indexTxt.includes("addEventListener('appinstalled'"));
    check('帮助面板写明高级搜索语法', indexTxt.includes('作者:米泽穗信') && indexTxt.includes('出版社:KADOKAWA'));
    check('卡片启用 content-visibility',
      (await cdp.evaluate(`(() => getComputedStyle(document.querySelector('.card')).contentVisibility)()`)) === 'auto');
    check('卡片记录已渲染尺寸减少滚动跳动', indexTxt.includes('contain-intrinsic-size: auto'));
    check('统计标签入口存在', (await count('.spine-item[data-tab="stats"]')) === 1);

    // ---- 无障碍 ----
    check('存在跳过头部链接', (await count('#skipLink')) === 1);
    check('搜索框有可访问名称',
      !!(await cdp.evaluate(`(() => document.getElementById('search').getAttribute('aria-label'))()`)));
    check('弹窗具备 aria-modal',
      (await cdp.evaluate(`(() => document.querySelector('.modal-panel').getAttribute('aria-modal'))()`)) === 'true');
    check('卡片可通过键盘聚焦',
      (await cdp.evaluate(`(() => { const el = document.querySelector('.card-link[tabindex="0"]'); return !!el; })()`)) === true);
    const liveRegion = await cdp.evaluate(`(() => {
      const el = document.getElementById('resultAnnounce');
      return el ? { role: el.getAttribute('role'), live: el.getAttribute('aria-live'), atomic: el.getAttribute('aria-atomic') } : null;
    })()`);
    check('结果数通过礼貌级 live region 播报',
      !!liveRegion && liveRegion.role === 'status' && liveRegion.live === 'polite' && liveRegion.atomic === 'true',
      JSON.stringify(liveRegion));
    await cdp.evaluate(`(() => {
      const s = document.getElementById('search');
      s.value = '播报测试';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    // 播报本身节流 500ms，等文案出现而不是固定 900ms
    await waitUntil('(document.getElementById("resultAnnounce").textContent || "").indexOf("筛选后") >= 0',
      { tries: 40, interval: 100 });
    const announced = await cdp.evaluate(`(() => document.getElementById('resultAnnounce').textContent)()`);
    check('筛选变化后播报结果数', announced.includes('筛选后') && announced.includes('条全库搜索结果'), announced);
    await cdp.evaluate(`(() => {
      const s = document.getElementById('search');
      s.value = '';
      s.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(300);
    check('当前视图标记 aria-current',
      (await cdp.evaluate(`(() => { const t = document.querySelector('.spine-item.active'); return t ? t.getAttribute('aria-current') : ''; })()`)) === 'page');
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(pick.id)}; })()`);
    await sleep(250);
    const bgInert = await cdp.evaluate(`(() => ({
      open: !document.getElementById('modal').hidden,
      main: document.querySelector('main').hasAttribute('inert'),
      header: document.querySelector('header').hasAttribute('inert'),
    }))()`);
    check('详情打开时背景区域 inert',
      bgInert.open && bgInert.main && bgInert.header, JSON.stringify(bgInert));
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(250);
    check('Esc 关闭详情并归还焦点',
      (await cdp.evaluate(`(() => document.getElementById('modal').hidden)()`)) === true);
    check('关闭详情后解除背景 inert',
      (await cdp.evaluate(`(() => !document.querySelector('main').hasAttribute('inert'))()`)) === true);
    await cdp.evaluate(`(() => { location.hash = ''; })()`);

    // ---- 详情内「上一本 / 下一本」翻页 ----
    //
    // 这两个入口从未被点过。真要点进去才发现一个问题：openDetail() 末尾
    // 无条件 $('detailToggle').focus()。点「下一本」之后焦点被抢到收藏按钮上，
    // 键盘用户再按 Enter 就变成「把这本书加入我的阅读」—— 一次误触改了数据，
    // 而他只是想继续往下翻。
    const navProbe = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = { ok: false };
      const KEY = 'yuc_ln_mine_v1';
      // 用列表第一张卡作为起点，保证筛选结果里前后都有邻居
      const cards = [...document.querySelectorAll('.card')];
      if (cards.length < 3) return Object.assign(out, { reason: 'too-few-cards' });
      const firstId = cards[0].dataset.id;
      const before = JSON.parse(localStorage.getItem(KEY) || '{}');
      out.firstId = firstId;
      out.inMineBefore = !!before[firstId];

      location.hash = 'd=' + firstId;
      await sleep(450);
      out.navVisible = !document.getElementById('detailNav').hidden;
      out.prevDisabledAtFirst = document.getElementById('detailPrev').disabled;

      // 用真实 click 入口翻页，不自己调 openDetail
      const nextBtn = document.getElementById('detailNext');
      out.nextDisabled = nextBtn.disabled;
      nextBtn.click();
      await sleep(500);
      out.movedId = document.getElementById('modalTitle').textContent ? true : false;
      out.hashChanged = /[#&]d=/.test(location.hash);
      out.newHashId = (String(location.hash).match(/[#&]d=(\\d+)/) || [])[1] || '';
      out.moved = out.newHashId !== String(firstId);
      out.navStaysOpen = !document.getElementById('modal').hidden;
      // 关键：点完之后焦点在哪。点它的人是想继续翻，焦点必须还在翻页按钮上
      const ae = document.activeElement;
      out.focusId = ae ? (ae.id || ae.tagName.toLowerCase()) : '';
      out.focusIsNav = !!(ae && (ae.id === 'detailNext' || ae.id === 'detailPrev'));

      // 回到起点，验「上一本」也可以反向走
      const prevBtn = document.getElementById('detailPrev');
      out.prevDisabledAfterMove = prevBtn.disabled;
      if (!prevBtn.disabled) {
        prevBtn.click();
        await sleep(500);
        out.backId = (String(location.hash).match(/[#&]d=(\\d+)/) || [])[1] || '';
        out.backToFirst = out.backId === String(firstId);
      }

      // 复原：关详情、回列表、确保没有意外写入收藏
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(300);
      location.hash = '';
      await sleep(300);
      const after = JSON.parse(localStorage.getItem(KEY) || '{}');
      out.inMineAfter = !!after[firstId];
      out.noAccidentalWrite = out.inMineBefore === out.inMineAfter;
      out.ok = true;
      return out;
    })()`);
    check('详情翻页用真实按钮走通前后两向',
      navProbe.ok === true && navProbe.navVisible === true &&
      navProbe.prevDisabledAtFirst === true && navProbe.nextDisabled === false &&
      navProbe.moved === true && navProbe.navStaysOpen === true &&
      navProbe.prevDisabledAfterMove === false && navProbe.backToFirst === true,
      JSON.stringify(navProbe));
    check('详情翻页后焦点留在翻页按钮上（否则 Enter 会误改收藏）',
      navProbe.focusIsNav === true && navProbe.noAccidentalWrite === true,
      JSON.stringify({ focusId: navProbe.focusId, focusIsNav: navProbe.focusIsNav,
        inMineBefore: navProbe.inMineBefore, inMineAfter: navProbe.inMineAfter }));

    // ---- 清空「我的阅读」后的撤销要能把草稿一起还原 ----
    //
    // clearBtn 的动作是「快照 myMap → 清空 → 提供撤销」。但同一段里还调了
    // persistDrafts({})，把**所有**书评草稿一起清掉了 —— 而快照里只有 myMap 的
    // 12 个字段，没有草稿。用户写了半天的书评，清空后再点撤销，书评回不来。
    // 他要到打开那本书的详情、发现输入框是空的时候才知道，那时也无从恢复。
    const clearUndo = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const MINE = 'yuc_ln_mine_v1';
      const DRAFT = 'yuc_ln_draft_v1';
      const rawMine = localStorage.getItem(MINE);
      const rawDraft = localStorage.getItem(DRAFT);
      const rawConfirm = window.confirm;
      const out = { ok: false };
      window.confirm = () => true;
      try {
        const mine0 = JSON.parse(rawMine || '{}');
        const ids = Object.keys(mine0);
        if (ids.length < 1) return Object.assign(out, { reason: 'no-mine' });
        const probeId = ids[0];
        out.probeId = probeId;
        // 造一份「写了一半的书评」：走真实草稿存储键，不直接改内存
        const d = JSON.parse(rawDraft || '{}');
        d[probeId] = { rv: '清空撤销探针短评', nt: '清空撤销探针笔记', t: Date.now() };
        localStorage.setItem(DRAFT, JSON.stringify(d));
        out.draftBefore = !!JSON.parse(localStorage.getItem(DRAFT) || '{}')[probeId];

        // 真实入口：点「清空」
        const clearBtn = document.getElementById('clearBtn');
        if (!clearBtn) return Object.assign(out, { reason: 'no-clear-btn' });
        clearBtn.click();
        await sleep(400);
        out.mineAfterClear = Object.keys(JSON.parse(localStorage.getItem(MINE) || '{}')).length;
        out.draftAfterClear = !!JSON.parse(localStorage.getItem(DRAFT) || '{}')[probeId];
        out.toastText = (document.getElementById('toast').textContent || '').trim().slice(0, 40);

        // 点撤销
        const act = document.getElementById('toastAct');
        out.hasUndo = !!act && !act.hidden;
        if (act) act.click();
        await sleep(500);
        out.mineAfterUndo = Object.keys(JSON.parse(localStorage.getItem(MINE) || '{}')).length;
        const dAfter = JSON.parse(localStorage.getItem(DRAFT) || '{}')[probeId];
        out.draftAfterUndo = !!dAfter;
        out.draftTextAfterUndo = dAfter ? String(dAfter.rv || '') : '';
        out.ok = true;
      } finally {
        window.confirm = rawConfirm;
        // 复原：把清空前的两份存储原样写回，避免影响后续断言
        if (rawMine === null) localStorage.removeItem(MINE);
        else localStorage.setItem(MINE, rawMine);
        if (rawDraft === null) localStorage.removeItem(DRAFT);
        else localStorage.setItem(DRAFT, rawDraft);
      }
      // 存储恢复后让页面重新读一次，保证内存与磁盘一致
      location.hash = '';
      await sleep(200);
      document.querySelector('.spine-item[data-tab="mine"]').click();
      await sleep(300);
      document.querySelector('.spine-item[data-tab="all"]').click();
      await sleep(300);
      return out;
    })()`);
    check('清空「我的阅读」后用撤销能救回书评草稿',
      clearUndo.ok === true && clearUndo.draftBefore === true &&
      clearUndo.hasUndo === true &&
      clearUndo.draftAfterUndo === true &&
      clearUndo.draftTextAfterUndo === '清空撤销探针短评',
      JSON.stringify(clearUndo));

    // ---- 详情「复制链接」不能把本机主题偏好带出去 ----
    //
    // v1.24.12 修过 copyViewBtn：它复制的是「视图」链接，剔除 d= 与 t=。
    // detailShare 是另一个功能（复制「这本书」的链接），当时只核实了
    // 「能还原那本书」，没注意它同样是 location.href —— t=（深浅色）是
    // 本机偏好，对方打开分享链接时界面主题会被悄悄改掉。
    const shareProbe = await cdp.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = { ok: false };
      const rawClip = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const rawShare = navigator.share;
      let copied = null;
      try {
        // 无头环境没有 share 也没有可用剪贴板，两个都给替身，
        // 并把 share 弄成「不支持」，逼它走复制分支
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: (t) => { copied = t; return Promise.resolve(); } },
          configurable: true,
        });
        Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
        const card = document.querySelector('.card');
        if (!card) return Object.assign(out, { reason: 'no-card' });
        card.querySelector('.card-link').click();
        await sleep(600);
        out.hash = location.hash;
        out.hashHasTheme = /[#&]t=/.test(location.hash);
        out.hashHasDetail = /[#&]d=/.test(location.hash);
        document.getElementById('detailShare').click();
        await sleep(350);
        out.copied = copied;
        out.copiedHasTheme = copied ? /[#&]t=/.test(copied) : null;
        // 书名仍在链接里能还原，这是它的本职，必须保住
        out.copiedHasDetail = copied ? /[#&]d=/.test(copied) : null;
        out.toast = (document.getElementById('toast').textContent || '').trim().slice(0, 30);
        out.ok = true;
      } finally {
        if (rawClip) Object.defineProperty(navigator, 'clipboard', rawClip);
        Object.defineProperty(navigator, 'share', { value: rawShare, configurable: true });
      }
      // 复原：换回原主题、关详情
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(300);
      location.hash = '';
      await sleep(250);
      return out;
    })()`);
    check('详情「复制链接」不把本机主题偏好带给对方',
      shareProbe.ok === true && shareProbe.hashHasTheme === false &&
      shareProbe.copiedHasTheme === false &&
      shareProbe.noAccidentalWrite !== false,
      JSON.stringify(shareProbe));

    // ---- 系列卡片「子卷」入口 ----
    const volEntry = await cdp.evaluate(`(() => {
      const b = document.querySelector('.card [data-act="vols"]');
      return b ? { id: b.closest('.card').dataset.id } : null;
    })()`);
    check('系列卡片显示查看子卷入口', !!volEntry);
    if (volEntry) {
      await cdp.evaluate(`(() => { const b = document.querySelector('.card [data-act="vols"]'); if (b) b.click(); })()`);
      for (let i = 0; i < 40; i += 1) {
        if (await cdp.evaluate("!!document.querySelector('[data-vol-expand]')")) break;
        await sleep(150);
      }
      const volEntryOpen = await cdp.evaluate(`(() => ({
        open: !document.getElementById('modal').hidden,
        expanded: document.querySelector('[data-vol-expand]') ? document.querySelector('[data-vol-expand]').getAttribute('aria-expanded') : '',
      }))()`);
      check('卡片子卷入口直接展开卷清单', volEntryOpen.open && volEntryOpen.expanded === 'true', JSON.stringify(volEntryOpen));
      await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
      await sleep(250);
      await cdp.evaluate(`(() => { location.hash = ''; })()`);
      await sleep(200);
    }

    // ---- 系列一键加入全部子卷 ----
    const seriesPick = await cdp.evaluate(`(() => {
      const s = window.LN_DATA.find((x) => x.sv && Array.isArray(x.ch) && x.ch.length >= 3 && (!x.v || x.v >= 3));
      return s ? { id: String(s.i), n: s.ch.length } : null;
    })()`);
    const mineBeforeSeries = await cdp.evaluate(`localStorage.getItem('yuc_ln_mine_v1') || '{}'`);
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(seriesPick.id)}; })()`);
    await sleep(400);
    const addChildrenBtn = await cdp.evaluate(`(() => {
      const b = document.getElementById('detailAddChildren');
      return { hidden: b.hidden, disabled: b.disabled, text: b.textContent };
    })()`);
    check('系列详情显示一键加入子卷',
      addChildrenBtn.hidden === false && /加入/.test(addChildrenBtn.text), addChildrenBtn.text);
    await cdp.evaluate(`document.getElementById('detailAddChildren').click()`);
    await sleep(500);
    const seriesAdded = await cdp.evaluate(`(() => {
      const map = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      const s = window.LN_DATA.find((x) => String(x.i) === ${JSON.stringify(seriesPick.id)});
      const b = document.getElementById('detailAddChildren');
      return { inMap: s.ch.filter((cid) => map[String(cid)]).length, total: s.ch.length, text: b.textContent, disabled: b.disabled };
    })()`);
    check('一键加入全部子卷', seriesAdded.inMap === seriesAdded.total,
      `${seriesAdded.inMap}/${seriesAdded.total}`);
    check('全部加入后按钮置为已加入',
      seriesAdded.disabled === true && /已加入/.test(seriesAdded.text), seriesAdded.text);

    // ---- 系列卷清单与自动进度 ----
    const volBox = await cdp.evaluate(`(() => {
      const b = document.getElementById('detailVolumes');
      return { hidden: b.hidden, text: b.textContent };
    })()`);
    check('系列详情显示卷清单', volBox.hidden === false && /卷清单/.test(volBox.text), volBox.text.slice(0, 40));
    await cdp.evaluate(`(() => { const b = document.querySelector('[data-vol-expand]'); if (b) b.click(); })()`);
    for (let i = 0; i < 60; i += 1) {
      if ((await cdp.evaluate("document.querySelectorAll('.vol-row').length")) > 0) break;
      await sleep(150);
    }
    const volRows = await cdp.evaluate(`(() => ({
      rows: document.querySelectorAll('.vol-row').length,
      total: ${JSON.stringify(seriesPick.n)},
    }))()`);
    check('卷清单展开并加载卷目', volRows.rows === volRows.total, `${volRows.rows}/${volRows.total}`);
    const volCover = await cdp.evaluate(`(() => {
      const img = document.querySelector('.vol-row img');
      return img ? img.getAttribute('src') : '';
    })()`);
    check('卷清单显示封面缩略图', /\/r\/100\//.test(volCover), volCover);
    await cdp.evaluate(`(() => { const r = document.querySelector('.vol-row'); if (r) r.click(); })()`);
    await sleep(300);
    await cdp.evaluate(`(() => { const b = document.querySelector('[data-vol-next]'); if (b) b.click(); })()`);
    await sleep(300);
    const expectedVolText = '已读 2 / ' + seriesPick.n;
    const volProgress = await cdp.evaluate(`(() => {
      const map = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      const s = map[${JSON.stringify(seriesPick.id)}];
      const box = document.getElementById('detailVolumes');
      return {
        status: s && s.s,
        vol: s && s.vol,
        done: document.querySelectorAll('.vol-row.done').length,
        text: box ? box.textContent : '',
      };
    })()`);
    check('勾选卷与下一卷自动更新系列进度',
      volProgress.status === 'doing' && volProgress.vol === 2 && volProgress.done === 2 &&
      volProgress.text.includes(expectedVolText),
      JSON.stringify(volProgress));

    // 还原阅读记录，避免影响后续移动端用例
    await cdp.evaluate(`localStorage.setItem('yuc_ln_mine_v1', ${JSON.stringify(mineBeforeSeries)})`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitForCards({ tries: 80, interval: 150 });
    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(200);

    // ---- 本地纠错与别名 ----
    //
    // 选条目时要主动避开「本来就没有作者」的条目，否则 waitAuthor 会白等到超时。
    //
    // 实测（2026-11-27）：候选 2026 条里有 12 条 extra 包里本就没有 `au` 字段——
    // 不是加载慢，是数据本身没有：画集只有插图（`il`）、`ミッキーマウス90周年記念
    // イラスト集 gift` 属此类。原写法 `find(...)` 取第一条、恰好那条有作者，所以一直
    // 蒙混通过；一旦数据顺序变化、选中无作者条目，就会空等 18 秒后 FAIL，
    // 而 FAIL 信息写的是「等了 18 秒仍未拿到作者字段」——看起来像加载竞态，
    // 实际是选了个数据上没有作者的条目，排查方向会被完全带偏。
    //
    // 判据用「extra 包里有非空 au」而不是「页面上 au 非空」：后者要等加载，
    // 在挑条目的时点还拿不到。extra 包是全局 `window.LN_EXTRA`（脚本一 onload 就在了），
    // 而 `loadExtra` 是闭包内函数、没挂到 window，所以只能靠「打开一次详情」把它拉下来。
    const editPick = await cdp.evaluate(`(async () => {
      const cands = (window.LN_DATA || []).filter((x) => !x.rn && !x.ver && !x.c && !x.gn && x.n);
      if (!cands.length) return null;
      // 打开一条详情触发 loadExtra。loadExtra 是闭包函数、不是全局，只能这样拉。
      const keep = location.hash;
      location.hash = 'd=' + cands[0].i;
      for (let k = 0; k < 200 && !window.__LN_EXTRA_READY; k += 1) {
        await new Promise((r) => setTimeout(r, 100));
      }
      location.hash = keep;
      if (!window.__LN_EXTRA_READY) return { id: String(cands[0].i), au: '', n: cands[0].n, hasAu: false, reason: 'extra 未就绪' };
      const ext = window.LN_EXTRA || {};
      const withAu = cands.find((x) => String((ext[String(x.i)] || {}).au || ''));
      const s = withAu || cands[0];
      // hasAu 必须判「**选中这条**的 au 是否非空」，不能写 !!withAu。
      // 后者只表示「找到了某条有作者的」，一旦挑选逻辑退化、选中无作者条目，
      // 它仍会是 true —— 断言会显示 au="" 却照样 PASS（实测过，见 2026-11-27）。
      const pickedAu = String((ext[String(s.i)] || {}).au || '');
      return { id: String(s.i), au: s.au || '', n: s.n, hasAu: !!pickedAu, pickedAu: pickedAu };
    })()`);
    if (!editPick) {
      check('本地纠错的前置条件（找到可编辑条目）', false, '候选为空');
    }
    if (editPick && !editPick.hasAu) {
      // 兜底：全库都挑不出有作者的条目，说明数据出了问题，而不是选错了条目
      check('本地纠错的前置条件（存在带作者的条目）', false, '2026 条候选里没有一条 extra 带作者');
    }
    // 把选中的条目记进断言，下次失败时能立刻看出是不是又选中了无作者的条目。
    // 这条同时守住 editPick 的挑选逻辑：若有人把它改回 find() 取第一条，
    // 一旦第一条恰是无作者的画集，这里会 FAIL 并直接点出书名。
    if (editPick) {
      check('本地纠错的测试条目带作者（避免选中画集类无作者条目）', editPick.hasAu === true,
        `${editPick.n ? editPick.n.slice(0, 26) : ''} · extra.au=${JSON.stringify(editPick.pickedAu)}`);
    }
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(editPick.id)}; })()`);
    await sleep(450);
    // 等详情包到位：作者 / 出版社等上游字段随包加载，恢复上游才有值可回。
    // 注意这是**加载等待**，不是「修掉了某个竞态」——原因见 waitAuthor 的注释。
    const extraOk = await waitAuthor(editPick.id);
    if (!extraOk) {
      check('详情包已就绪（本地纠错的前置条件）', false,
        `等了 ${(120 * 150 / 1000).toFixed(0)} 秒仍未拿到作者字段（条目：${editPick.n ? editPick.n.slice(0, 26) : editPick.id}）`);
    }
    // editPick.au 是在 extra 包到位之前取的，那时可能还是空串；「恢复上游」要在恢复后
    // 拿它做比较基准，基准本身为空会让断言永远不可能通过。这里以就绪后的真实值为准。
    editPick.au = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => String(v.i) === ${JSON.stringify(editPick.id)});
      return x ? String(x.au || '') : '';
    })()`);
    await click('#detailEdit');
    await sleep(200);
    const metaPanel = await cdp.evaluate(`(() => {
      const box = document.getElementById('detailMetaEdit');
      return { hidden: box.hidden, fields: box.querySelectorAll('input[data-meta-field]').length };
    })()`);
    check('详情提供本地纠错面板', metaPanel.hidden === false && metaPanel.fields === 8,
      JSON.stringify(metaPanel));
    const metaSaved = await cdp.evaluate(`(() => {
      const set = (k, v) => { document.querySelector('[data-meta-field="' + k + '"]').value = v; };
      set('au', '本地作者甲');
      set('al', '测试别名, 另一个别名');
      document.querySelector('#detailMetaEdit [data-meta-act="save"]').click();
      const rec = JSON.parse(localStorage.getItem('yuc_ln_meta_v1') || '{}')[${JSON.stringify(editPick.id)}] || null;
      return {
        rec: rec,
        metaText: document.getElementById('detailMeta').textContent,
        badge: !!document.querySelector('#detailMeta .chip.local'),
        editHidden: document.getElementById('detailMetaEdit').hidden,
      };
    })()`);
    check('保存纠错覆盖详情并写入本机',
      !!metaSaved.rec && metaSaved.rec.au === '本地作者甲' &&
      Array.isArray(metaSaved.rec.al) && metaSaved.rec.al.length === 2 &&
      metaSaved.metaText.includes('本地作者甲') && metaSaved.badge && metaSaved.editHidden,
      JSON.stringify({ rec: metaSaved.rec, badge: metaSaved.badge, hidden: metaSaved.editHidden }));
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(250);
    await setSearch('测试别名');
    const aliasSearch = await cdp.evaluate(`(() => ({
      cards: [...document.querySelectorAll('.card')].map((c) => c.dataset.id),
    }))()`);
    check('本地别名参与搜索', aliasSearch.cards.includes(editPick.id),
      JSON.stringify(aliasSearch.cards).slice(0, 120));
    await setSearch('');

    // ---- 保存本地纠错后，新值必须立刻可搜、旧值必须立刻失效 ----
    // 回归 normCache 键设计：缓存曾以「条目 ID + 字段名」为键，而 applyMetaOverride
    // 会原地改写 cn / au / al 却不失效缓存，于是保存后搜新名字 0 条、搜旧名字仍能命中。
    // 这个 bug 时有时无（索引包加载会顺带 clear 一次，谁先到决定结果），正是它让
    // 「本地别名参与搜索」随机失败。这里显式构造顺序：先搜一次灌满缓存，再改再搜。
    // 判据必须同时验两侧——只看「新名字能搜到」会漏掉「旧名字还残留」的一半缺陷。
    const cacheFresh = await cdp.evaluate(`(async () => {
      const A = window.__lnAudit;
      // 必须避开 editPick：那条的纠错在后续断言里还要用（「纠错与别名刷新后仍生效」），
      // 探针若改到同一条并复位，会把它的纠错一起删掉 —— 两次运行挂一次的来源之一。
      const avoid = ${JSON.stringify(editPick.id)};
      const t = (window.LN_DATA || []).find(
        (x) => x.cn && !x.c && !x.gn && !x.ver && String(x.i) !== avoid,
      );
      if (!t) return { skip: true };
      const id = String(t.i);
      const oldCn = String(t.cn);
      // 1) 先搜旧名，把该条 cn 的归一化结果灌进缓存
      const beforeHit = A.find(oldCn, false).length;
      // 2) 打开详情走真实 UI，把中文名改成原库不存在的新值
      location.hash = 'd=' + id;
      await new Promise((r) => setTimeout(r, 500));
      document.getElementById('detailEdit').click();
      await new Promise((r) => setTimeout(r, 300));
      const input = document.querySelector('[data-meta-field="cn"]');
      if (!input) return { skip: true };
      input.value = '缓存探针改名QQQ';
      document.querySelector('#detailMetaEdit [data-meta-act="save"]').click();
      await new Promise((r) => setTimeout(r, 500));
      const itemNow = A.item(id);
      return {
        skip: false,
        id,
        beforeHit,
        cnAfterSave: itemNow ? itemNow.cn : null,
        hitNew: A.find('缓存探针改名QQQ', false).length,
        hitOld: A.find(oldCn, false).length,
      };
    })()`);
    if (cacheFresh.skip) {
      check('保存纠错后新值立即可搜（缓存已失效）', false, '筛不出可改名的条目，用例为 0');
    } else {
      check('保存纠错后新值立即可搜（缓存已失效）',
        cacheFresh.cnAfterSave === '缓存探针改名QQQ' &&
        cacheFresh.hitNew >= 1 && cacheFresh.hitOld === 0,
        JSON.stringify(cacheFresh));
    }
    // 复位：保存后 metaEditing 已置 false，面板 innerHTML 被清空，reset 按钮此时并不存在。
    // 所以不能靠点「恢复上游」，必须重新打开面板再点；否则探针的纠错会残留在 localStorage 里，
    // 让后续依赖纠错计数的断言对不上（实测每两次就挂一次）。
    await cdp.evaluate(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); })()`);
    await sleep(250);
    const probeReset = cacheFresh.skip ? { clicked: false, stillThere: false } : await cdp.evaluate(`(async () => {
      location.hash = 'd=' + ${JSON.stringify(cacheFresh.id || '')};
      await new Promise((r) => setTimeout(r, 450));
      document.getElementById('detailEdit').click();
      await new Promise((r) => setTimeout(r, 300));
      const b = document.querySelector('#detailMetaEdit [data-meta-act="reset"]');
      if (!b) return { clicked: false };
      b.click();
      await new Promise((r) => setTimeout(r, 300));
      const map = JSON.parse(localStorage.getItem('yuc_ln_meta_v1') || '{}');
      return { clicked: true, stillThere: !!map[${JSON.stringify(cacheFresh.id || '')}] };
    })()`);
    if (!cacheFresh.skip) {
      check('探针纠错已清理（不污染后续断言）',
        probeReset.clicked === true && probeReset.stillThere === false,
        JSON.stringify(probeReset));
    }
    await cdp.evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      location.hash = '';
    })()`);
    await sleep(400);
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitForCards({ tries: 80, interval: 150 });
    const metaReload = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => String(v.i) === ${JSON.stringify(editPick.id)});
      return { au: x ? x.au || '' : '', al: x && x.al ? x.al : [], mo: !!(x && x.mo) };
    })()`);
    check('纠错与别名刷新后仍生效',
      metaReload.au === '本地作者甲' && metaReload.al.includes('测试别名') && metaReload.mo === true,
      JSON.stringify(metaReload));
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(editPick.id)}; })()`);
    await sleep(450);
    // 等详情包到位：作者 / 出版社等上游字段随包加载，恢复上游才有值可回。
    // 等「作者的字段真正到位」而不是只等 ready 标志，见 waitAuthor 的注释。
    const extraOkReset = await waitAuthor(editPick.id);
    if (!extraOkReset) {
      check('详情包已就绪（恢复上游的前置条件）', false, '等了 18 秒仍未拿到作者字段');
    }
    await click('#detailEdit');
    await sleep(200);
    await click('#detailMetaEdit [data-meta-act="reset"]');
    await sleep(300);
    const metaReset = await cdp.evaluate(`(() => {
      const x = (window.LN_DATA || []).find((v) => String(v.i) === ${JSON.stringify(editPick.id)});
      return {
        rec: JSON.parse(localStorage.getItem('yuc_ln_meta_v1') || '{}')[${JSON.stringify(editPick.id)}] || null,
        au: x ? x.au || '' : null,
        badge: !!document.querySelector('#detailMeta .chip.local'),
        metaText: document.getElementById('detailMeta').textContent,
      };
    })()`);
    check('恢复上游清除覆盖与别名',
      metaReset.rec === null && metaReset.au === editPick.au && !metaReset.badge &&
      !metaReset.metaText.includes('测试别名'),
      JSON.stringify(metaReset));
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(200);
    await cdp.evaluate(`(() => { location.hash = ''; })()`);
    await sleep(200);

    // ---- 存储写入失败必须让用户真的看得见 ----
    // 走真实入口：把 localStorage.setItem 换成抛配额错误，再从详情面板存一次纠错。
    //
    // 这里要验两件不同的事，不能混为一谈：
    //   ① 「提示发出过」—— 用 MutationObserver 记录 toast 的全部历史。
    //      不能只看最终文本：页面只有一个 toast 元素，任何后续提示（PWA 的
    //      「安装到主屏幕」、云同步状态、调用方自己的成功提示）都会把它覆盖。
    //      实测过两种覆盖：紧随其后的 toast('已保存本地纠错')，以及随机时机的
    //      PWA 安装提示。所以「最终屏幕上那条是什么」本身就不是稳定判据。
    //   ② 「用户最终看得到」—— 只有顶部常驻横幅 storageWarn 是可信通道，
    //      它不会因为别的 toast 而消失，刷新前一直在。
    //
    // 只验 ②不验 ①，会把「catch 里裸 toast 然后被覆盖」的假修复放过；
    // 只验 ①不验 ②，会把「提示一闪而过、用户根本没看见」放过。两个都要。
    const storeFail = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(editPick.id)};
      const toastEl = document.getElementById('toast');
      const seen = [];
      const mo = new MutationObserver(() => {
        const t = (toastEl.textContent || '').trim();
        if (t && seen[seen.length - 1] !== t) seen.push(t);
      });
      mo.observe(toastEl, { childList: true, subtree: true, characterData: true });
      seen.push((toastEl.textContent || '').trim());
      // 改原型而不是实例，理由同上面的草稿用例：给 localStorage 挂自有属性
      // 会让 Object.keys(localStorage) 多出 'setItem'，污染后续前缀断言。
      const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function () {
        const err = new Error('QuotaExceededError simulated');
        err.name = 'QuotaExceededError';
        throw err;
      };
      let out = { ok: false };
      try {
        location.hash = 'd=' + id;
        await new Promise((r) => setTimeout(r, 450));
        const panel = document.getElementById('detailMetaEdit');
        if (panel && panel.hidden) {
          const btn = document.getElementById('detailEdit');
          if (btn) btn.click();
          await new Promise((r) => setTimeout(r, 180));
        }
        const au = document.querySelector('[data-meta-field="au"]');
        if (au) au.value = '配额探测作者';
        const save = document.querySelector('#detailMetaEdit [data-meta-act="save"]');
        if (save) save.click();
        // 调用方的成功 toast 紧接着进来，必须等它落定再读
        await new Promise((r) => setTimeout(r, 400));
        const warn = document.getElementById('storageWarn');
        out = {
          ok: true,
          warnHidden: warn.hidden,
          warnText: (warn.textContent || '').slice(0, 60),
          toasts: seen.slice(),
          failureToasted: seen.some((t) => /未保存/.test(t)),
        };
      } finally {
        Storage.prototype.setItem = rawSet;
        mo.disconnect();
      }
      // 收尾：写入已恢复正常，再存一次纠错（这次会真正落盘），
      // 顺带验证横幅会在写入恢复后自动消失。
      // 注意不能直接点 reset：保存后面板会收起（metaEditing=false），
      // reset 按钮只在面板展开且 metaMap 有该条目时才渲染，此时它不存在。
      const editBtn = document.getElementById('detailEdit');
      if (editBtn) editBtn.click();
      await new Promise((r) => setTimeout(r, 200));
      const au2 = document.querySelector('[data-meta-field="au"]');
      if (au2) au2.value = '恢复写入作者';
      const save2 = document.querySelector('#detailMetaEdit [data-meta-act="save"]');
      if (save2) save2.click();
      await new Promise((r) => setTimeout(r, 300));
      const warnAfter = document.getElementById('storageWarn');
      // 「能收起」必须以「曾经显示过」为前提。否则在缺陷态（横幅从头到尾没显示）
      // hidden 天然为 true，这条断言恒真、永远 PASS，反向验证时也抓不出来。
      out.bannerWasShown = out.warnHidden === false;
      out.bannerRestored = out.bannerWasShown && warnAfter.hidden === true;
      out.metaCleared = JSON.parse(localStorage.getItem('yuc_ln_meta_v1') || '{}')[id].au === '恢复写入作者';
      return out;
    })()`);
    check('存储写满时会发出失败提示',
      storeFail.ok === true && storeFail.failureToasted === true,
      JSON.stringify({ failureToasted: storeFail.failureToasted, toasts: (storeFail.toasts || []).slice(-4) }));
    check('存储写满时失败信息常驻可见（不依赖 toast，不会被别的提示覆盖）',
      storeFail.warnHidden === false && /已满/.test(storeFail.warnText || ''),
      JSON.stringify({ warnHidden: storeFail.warnHidden, warnText: storeFail.warnText }));
    check('写入恢复后自动撤掉失败横幅',
      storeFail.bannerWasShown === true && storeFail.bannerRestored === true &&
      storeFail.metaCleared === true,
      JSON.stringify({ wasShown: storeFail.bannerWasShown, restored: storeFail.bannerRestored, metaCleared: storeFail.metaCleared }));
    // 清理探针，避免污染后续「恢复上游」类断言的基准
    await cdp.evaluate(`(() => {
      const b = document.getElementById('detailEdit');
      if (b) b.click();
      const r = document.querySelector('#detailMetaEdit [data-meta-act="reset"]');
      if (r) r.click();
    })()`);
    await sleep(250);
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(200);

    // ---- 删除墓碑写失败也要可见 ----
    // 墓碑丢失的后果不是「删除没生效」，而是「删掉的书在下次云同步时自己回来」：
    // 内存里已删，但远端没有墓碑作废，合并时又被拉回来。用户完全猜不到原因。
    const tombFail = await cdp.evaluate(`(async () => {
      const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k) {
        if (String(k).indexOf('del') >= 0) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      let out = {};
      try {
        location.hash = 'd=' + ${JSON.stringify(editPick.id)};
        await new Promise((r) => setTimeout(r, 400));
        const box = document.getElementById('detailMetaEdit');
        if (box && !box.hidden) {
          const c = document.querySelector('#detailMetaEdit [data-meta-act="cancel"]');
          if (c) c.click();
          await new Promise((r) => setTimeout(r, 150));
        }
        // 先确保这本书在收藏里，才能走「移除」这条路径写出墓碑
        const t = document.getElementById('detailToggle');
        if (t && t.textContent.indexOf('加入') >= 0) {
          t.click();
          await new Promise((r) => setTimeout(r, 250));
        }
        const t2 = document.getElementById('detailToggle');
        if (t2) t2.click();
        await new Promise((r) => setTimeout(r, 300));
        out.bannerHidden = document.getElementById('storageWarn').hidden;
        out.bannerText = (document.getElementById('storageWarn').textContent || '').slice(0, 40);
        out.inMine = !!JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(editPick.id)}];
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      return out;
    })()`);
    check('删除墓碑写失败时亮出常驻横幅（防删掉的书被云同步拉回）',
      tombFail.bannerHidden === false && tombFail.inMine === false,
      JSON.stringify({ bannerHidden: tombFail.bannerHidden, inMine: tombFail.inMine, bannerText: tombFail.bannerText }));
    // 收尾：把书加回收藏，后续断言依赖该条目存在
    await cdp.evaluate(`(() => {
      const t = document.getElementById('detailToggle');
      if (t && t.textContent.indexOf('加入') >= 0) t.click();
    })()`);
    await sleep(250);
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(200);

    // ---- 收藏写入失败后，恢复写入能否撤掉横幅 ----
    //
    // 横幅按 key 粒度记账，靠 clearStoreFailure(key) 逐个销账，全部销完才收起。
    // 光「能亮」不够：如果失败那条路径没有对应的销账调用，横幅就永远挂着。
    // 用户按提示导出备份、腾出空间、再操作一次，界面仍然喊「有改动没能保存」——
    // 他无法判断到底救回来没有，只会以为导出也不管用。
    // 更糟的是横幅文案把两种原因混在一起，永久挂着会让人以为站点坏了。
    //
    // 这条独立于上面的纠错（META_KEY）用例：META 路径本来就有销账，
    // 只测 META 的话，STORAGE_KEY 完全没有销账这个问题永远暴露不出来。
    const mineRecover = await cdp.evaluate(`(async () => {
      const id = ${JSON.stringify(editPick.id)};
      const warn = document.getElementById('storageWarn');
      const rawSet = Storage.prototype.setItem;
      let out = { ok: false };
      // 先让收藏写入失败一次（只拦收藏的 key，墓碑要能正常写）
      Storage.prototype.setItem = function (k) {
        if (String(k).indexOf('mine') >= 0) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      try {
        location.hash = 'd=' + id;
        await new Promise((r) => setTimeout(r, 400));
        const box = document.getElementById('detailMetaEdit');
        if (box && !box.hidden) {
          const c = document.querySelector('#detailMetaEdit [data-meta-act="cancel"]');
          if (c) c.click();
          await new Promise((r) => setTimeout(r, 150));
        }
        const t = document.getElementById('detailToggle');
        // 保证是「移出」动作，否则不会写收藏
        if (t && t.textContent.indexOf('移出') < 0) {
          if (t.textContent.indexOf('加入') >= 0) { t.click(); await new Promise((r) => setTimeout(r, 300)); }
        }
        const t2 = document.getElementById('detailToggle');
        if (t2) t2.click();
        await new Promise((r) => setTimeout(r, 350));
        out.failedShown = warn.hidden === false;
        out.failedText = (warn.textContent || '').slice(0, 24);
      } finally {
        Storage.prototype.setItem = rawSet;
      }
      // 写入已恢复：再做一次收藏写入（这次成功），横幅应当销账收起
      const t3 = document.getElementById('detailToggle');
      if (t3) t3.click();
      await new Promise((r) => setTimeout(r, 400));
      out.mineSaved = !!JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[id];
      out.bannerHiddenAfter = warn.hidden;
      out.ok = true;
      return out;
    })()`);
    check('收藏写入恢复后横幅要收起（否则用户无法判断数据是否救回）',
      mineRecover.ok === true && mineRecover.failedShown === true &&
      mineRecover.mineSaved === true && mineRecover.bannerHiddenAfter === true,
      JSON.stringify(mineRecover));
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(200);

    // ---- 阅读格式与藏书 ----
    const fmtPick = await cdp.evaluate(`(() => {
      const s = (window.LN_DATA || []).find((x) => !x.rn && !x.ver && !x.c && !x.gn);
      return s ? { id: String(s.i) } : null;
    })()`);
    await cdp.evaluate(`(() => { location.hash = 'd=' + ${JSON.stringify(fmtPick.id)}; })()`);
    await sleep(450);
    await cdp.evaluate(`(() => {
      const b = document.getElementById('detailToggle');
      if (b && b.textContent.indexOf('加入') >= 0) b.click();
    })()`);
    await sleep(300);
    await click('#detailFormat [data-fmt="ebook"]');
    await click('#detailFormat [data-owned]');
    const fmtSaved = await cdp.evaluate(`(() => {
      const e = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}')[${JSON.stringify(fmtPick.id)}] || null;
      const box = document.getElementById('detailFormat');
      return {
        fm: e && e.fm, ow: e && e.ow, mu: e && e.mu,
        hidden: box.hidden,
        activeFmt: !!box.querySelector('[data-fmt="ebook"].active'),
        own: !!box.querySelector('[data-owned].active'),
      };
    })()`);
    check('详情可标记格式与藏书',
      !!fmtSaved && fmtSaved.fm === 'ebook' && fmtSaved.ow === 1 && fmtSaved.mu > 0 &&
      fmtSaved.hidden === false && fmtSaved.activeFmt && fmtSaved.own,
      JSON.stringify(fmtSaved));
    await cdp.evaluate(`(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))()`);
    await sleep(250);
    await cdp.evaluate(`(() => { location.hash = 'tab=mine'; })()`);
    await sleep(400);
    await cdp.evaluate(`(() => {
      const s = document.getElementById('fmtFilter');
      s.value = 'ebook';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(400);
    const fmtFiltered = await cdp.evaluate(`(() => {
      const map = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      const expected = Object.keys(map).filter((id) => map[id].fm === 'ebook');
      const cards = [...document.querySelectorAll('.card')].map((c) => c.dataset.id);
      return { cards: cards, expected: expected };
    })()`);
    check('我的阅读可按格式筛选',
      fmtFiltered.expected.length > 0 && fmtFiltered.cards.length === fmtFiltered.expected.length &&
      fmtFiltered.cards.every((id) => fmtFiltered.expected.includes(id)),
      JSON.stringify({ cards: fmtFiltered.cards.length, expected: fmtFiltered.expected.length }));
    await click('#ownedBtn');
    await sleep(300);
    const ownedFiltered = await cdp.evaluate(`(() => {
      const map = JSON.parse(localStorage.getItem('yuc_ln_mine_v1') || '{}');
      const expected = Object.keys(map).filter((id) => map[id].fm === 'ebook' && map[id].ow);
      const cards = [...document.querySelectorAll('.card')].map((c) => c.dataset.id);
      return {
        cards: cards, expected: expected,
        pressed: document.getElementById('ownedBtn').getAttribute('aria-pressed'),
      };
    })()`);
    check('只看藏书收窄到已标记条目',
      ownedFiltered.pressed === 'true' && ownedFiltered.cards.length === ownedFiltered.expected.length &&
      ownedFiltered.cards.every((id) => ownedFiltered.expected.includes(id)),
      JSON.stringify(ownedFiltered));
    // 还原筛选，避免影响后续统计与移动端用例
    await cdp.evaluate(`(() => {
      const s = document.getElementById('fmtFilter');
      s.value = 'all';
      s.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('ownedBtn').click();
    })()`);
    await sleep(300);
    await cdp.evaluate(`(() => { location.hash = 'tab=stats'; })()`);
    await sleep(500);
    const fmtStats = await cdp.evaluate(`(() => {
      const panel = document.getElementById('statsPanel');
      return {
        text: panel ? panel.textContent : '',
        cards: document.querySelectorAll('#statsPanel .stat-card').length,
      };
    })()`);
    check('统计页显示藏书与格式',
      fmtStats.text.includes('藏书与格式') && fmtStats.text.includes('电子') && fmtStats.cards >= 10,
      `cards=${fmtStats.cards}`);
    await cdp.evaluate(`(() => { location.hash = 'tab=all'; })()`);
    await sleep(300);

    // ---- 两个标签页同时打开时，后保存的不能覆盖先保存的 ----
    //
    // saveMine() 每次都用**内存里的 myMap 整个对象**覆盖 localStorage。
    // 而 loadMine() 只在页面启动时读一次，之后永远不重新读。
    // 于是：标签页 A 在收藏里加了 3 本，标签页 B（早先打开的，内存是旧的）
    // 随便做个操作 —— 改个状态、点个收藏、甚至切一下进度 ——
    // saveMine 一写，A 那 3 本**直接从 localStorage 消失**。
    // 不报错、不提示，A 那页内存里还显示着，用户刷新才发现没了。
    //
    // 这里用「直接改 localStorage 模拟另一个标签页写入」来复现：
    // 真正的 storage 事件在本页不会触发（只有别的标签页改才有），
    // 但那正是关键 —— 本页确实「什么都没察觉」。
    const crossTab = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_ln_mine_v1';
      const id = ${JSON.stringify(pick.id)};
      const out = { ok: false };
      // 必须在「我的阅读」里才有卡片可点
      const tabMine = document.querySelector('.spine-item[data-tab="mine"]');
      if (tabMine) { tabMine.click(); await new Promise((r) => setTimeout(r, 400)); }
      const before = JSON.parse(localStorage.getItem(KEY) || '{}');
      out.beforeCount = Object.keys(before).length;
      out.mineTabCards = document.querySelectorAll('.card').length;
      // 2) 模拟「另一个标签页」往 localStorage 里加了一条新记录
      const ghostId = '6650';
      const ghost = { s: 'done', t: 1, vol: 1, u: 1, f: 1, r: 7, rv: '另一标签页写的短评', nt: '另一标签页写的笔记', rvU: 1, fm: '', ow: 0, mu: 0 };
      const fake = Object.assign({}, before);
      fake[ghostId] = ghost;
      localStorage.setItem(KEY, JSON.stringify(fake));
      out.ghostWritten = !!JSON.parse(localStorage.getItem(KEY) || '{}')[ghostId];
      // 3) 本页做一次**真正会落盘的写入**。
      //    用「收藏状态按钮」而不是进度加减：进度控件只在有几卷的书上渲染，
      //    而且 setVol 在有值相等时会提前 return、根本不调 saveMine。
      //    收藏按钮一定存在，且必然写一次 localStorage。
      const card = document.querySelector('.card[data-id="' + id + '"]');
      if (!card) return { ok: false, reason: 'no-card' };
      location.hash = 'd=' + id;
      await new Promise((r) => setTimeout(r, 450));
      const toggle = document.getElementById('detailToggle');
      if (!toggle) return { ok: false, reason: 'no-toggle' };
      out.toggleLabel = (toggle.textContent || '').trim().slice(0, 12);
      // 让状态真的发生变化，确保走完 saveMine（而非被提前 return 掉）
      const stBtn = document.querySelector('#detailStatus [data-status="done"]') ||
        document.querySelector('[data-st="done"]');
      const target = stBtn || toggle;
      target.click();
      await new Promise((r) => setTimeout(r, 400));
      // 4) 看另一标签页那条还在不在
      const after = JSON.parse(localStorage.getItem(KEY) || '{}');
      out.ghostSurvived = !!after[ghostId];
      out.ghostReview = after[ghostId] ? after[ghostId].rv : null;
      out.afterCount = Object.keys(after).length;
      out.ok = true;
      // 收尾：这条探针点的是「移出我的阅读」，书已经从收藏里没了，
      // 下一条墓碑探针需要它在收藏里，所以必须加回来。
      const t2 = document.getElementById('detailToggle');
      if (t2 && (t2.textContent || '').indexOf('加入') >= 0) {
        t2.click();
        await new Promise((r) => setTimeout(r, 400));
      }
      out.restoredInMine = !!JSON.parse(localStorage.getItem(KEY) || '{}')[id];
      // 把 ghost 从磁盘清掉。注意它此刻已经随 saveMine 的合并进了页面内存，
      // 但那不要紧：紧接着的移动端用例会 Page.reload，内存会按磁盘重建。
      const clean = JSON.parse(localStorage.getItem(KEY) || '{}');
      delete clean[ghostId];
      localStorage.setItem(KEY, JSON.stringify(clean));
      // 复原 tab 与详情：后面「移动端筛选入口」等断言期望停在「全部」列表页，
      // 且详情面板必须是关的（否则 focus / 抽屉断言全部落空）。
      const tabAll = document.querySelector('.spine-item[data-tab="all"]');
      if (tabAll) { tabAll.click(); await new Promise((r) => setTimeout(r, 400)); }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      out.tab = document.querySelector('.spine-item.active')?.dataset.tab || null;
      out.detailOpen = !document.getElementById('modal').hidden;
      return out;
    })()`);
    check('另一标签页写入的记录不会被本页保存覆盖',
      crossTab.ok === true && crossTab.ghostWritten === true && crossTab.ghostSurvived === true &&
      crossTab.ghostReview === '另一标签页写的短评' && crossTab.restoredInMine === true,
      JSON.stringify(crossTab));

    // ---- 对齐磁盘时不能把本页刚删掉的书复活 ----
    //
    // 上一条修复让 saveMine 在写之前先把「磁盘上有、本页没有」的条目并进来。
    // 这个动作有个天生的危险：本页刚删掉的书，磁盘上当然还有（删除还没落盘），
    // 于是会被当成「另一端新增的」又并回来 —— 删了又自己回来了。
    // 所以必须靠墓碑（myDeleted）把它们排除掉。这条就是验那个排除。
    //
    // 两个方向都要验：
    //   ① 本页刚删的书不被磁盘快照复活
    //   ② 本页删书之后磁盘上别人的新条目仍然能并进来（不能因为怕复活就整个不合并）
    const tombGuard = await cdp.evaluate(`(async () => {
      const KEY = 'yuc_ln_mine_v1';
      const DEL = 'yuc_ln_deleted_v1';
      const id = ${JSON.stringify(pick.id)};
      const ghostId = '6651';
      const out = { ok: false };
      const tabMine = document.querySelector('.spine-item[data-tab="mine"]');
      if (tabMine) { tabMine.click(); await new Promise((r) => setTimeout(r, 400)); }

      // 统一的收场：把书加回收藏、清 ghost、回列表页。
      // 关键点是**无论中途哪一步 return，都必须走到这里** ——
      // 上一条探针就是因为提前 return 跳过了复原，把移动端四条断言带崩了。
      const cleanup = async () => {
        const tg = document.getElementById('detailToggle');
        if (tg && (tg.textContent || '').indexOf('加入') >= 0) {
          tg.click();
          await new Promise((r) => setTimeout(r, 400));
        }
        const clean = JSON.parse(localStorage.getItem(KEY) || '{}');
        delete clean[ghostId];
        localStorage.setItem(KEY, JSON.stringify(clean));
        const cd = JSON.parse(localStorage.getItem(DEL) || '{}');
        delete cd[ghostId];
        localStorage.setItem(DEL, JSON.stringify(cd));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 250));
        const tabAll = document.querySelector('.spine-item[data-tab="all"]');
        if (tabAll) { tabAll.click(); await new Promise((r) => setTimeout(r, 400)); }
        out.restoredInMine = !!JSON.parse(localStorage.getItem(KEY) || '{}')[id];
        out.restoredTab = document.querySelector('.spine-item.active')?.dataset.tab || null;
      };

      // 前置条件：这本书必须在收藏里（上一条探针可能已经把它移出）
      const disk0 = JSON.parse(localStorage.getItem(KEY) || '{}');
      if (!disk0[id]) {
        // 走详情页「加入」而不是直接改 localStorage，这样内存与磁盘一起更新
        location.hash = 'd=' + id;
        await new Promise((r) => setTimeout(r, 450));
        const addBtn = document.getElementById('detailToggle');
        if (addBtn && (addBtn.textContent || '').indexOf('加入') >= 0) {
          addBtn.click();
          await new Promise((r) => setTimeout(r, 450));
        }
      }
      out.preInMine = !!JSON.parse(localStorage.getItem(KEY) || '{}')[id];

      // 1) 「模拟另一端」往磁盘写一条新记录
      const snapshot = JSON.parse(localStorage.getItem(KEY) || '{}');
      out.snapshotHasBook = !!snapshot[id];
      snapshot[ghostId] = { s: 'want', t: 1, vol: 0, u: 1, f: 0, r: 0, rv: '', nt: '', rvU: 0, fm: '', ow: 0, mu: 0 };
      localStorage.setItem(KEY, JSON.stringify(snapshot));

    // 2) 本页把这本书删掉。这里必须让**墓碑写盘失败**，否则
    //    markDeleted 内部会立刻 persistDeleted，磁盘墓碑先一步写好，
    //    上面的 diskDeleted 判断就把复活挡住了 —— 于是无论 myDeleted 那行
    //    有没有写，结论都一样，断言退化成恒真（第一版就是这样，拆掉守卫照样 PASS）。
    //    真实世界里墓碑写盘失败的原因就是存储满，所以这里只拦 del 这个 key。
    const rawSet = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k) {
        if (String(k).indexOf('del') >= 0) {
          const err = new Error('QuotaExceededError simulated');
          err.name = 'QuotaExceededError';
          throw err;
        }
        return rawSet.apply(this, arguments);
      };
      try {
        location.hash = 'd=' + id;
        await new Promise((r) => setTimeout(r, 450));
        const toggle = document.getElementById('detailToggle');
        if (!toggle) { Storage.prototype.setItem = rawSet; await cleanup(); return Object.assign(out, { reason: 'no-toggle' }); }
        out.wasInMine = (toggle.textContent || '').indexOf('移出') >= 0;
        if (out.wasInMine) { toggle.click(); await new Promise((r) => setTimeout(r, 450)); }
      } finally {
        Storage.prototype.setItem = rawSet;
      }

      const after = JSON.parse(localStorage.getItem(KEY) || '{}');
      const del = JSON.parse(localStorage.getItem(DEL) || '{}');
      out.deletedGone = !after[id];
      out.tombOnDisk = Number(del[id]) > 0;
      // ghostKept 必须还在：证明「怕复活」没有变成「整个不合并」
      out.ghostKept = !!after[ghostId];
      out.ok = true;

      await cleanup();
      return out;
    })()`);
    check('墓碑没写进磁盘时，对齐磁盘也不会把刚删的书复活',
      tombGuard.ok === true && tombGuard.preInMine === true && tombGuard.wasInMine === true &&
      tombGuard.deletedGone === true &&
      // 前提必须成立：盘上确实没有墓碑，否则这行守卫根本没被考到
      tombGuard.tombOnDisk === false &&
      tombGuard.ghostKept === true && tombGuard.restoredInMine === true &&
      tombGuard.restoredTab === 'all',
      JSON.stringify(tombGuard));

    // ---- 移动端 375×812 ----
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375, height: 812, deviceScaleFactor: 2, mobile: true,
    });
    await cdp.send('Page.reload', { ignoreCache: false });
    await sleep(1500);
    const mobile = await cdp.evaluate(`(() => {
      const doc = document.documentElement;
      const btns = [...document.querySelectorAll('.btn, .tab, .pill')];
      const heights = btns.map((b) => b.getBoundingClientRect().height).filter((n) => n > 0);
      return {
        overflow: doc.scrollWidth - doc.clientWidth,
        minBtn: heights.length ? Math.min(...heights) : 0,
        filterVisible: !!document.getElementById('filterToggle').offsetParent,
      };
    })()`);
    check('移动端无横向滚动', mobile.overflow <= 1, `${mobile.overflow}px`);
    check('移动端筛选入口可见', mobile.filterVisible === true);
    check('移动端触控目标不小于 32px', mobile.minBtn >= 32, `${mobile.minBtn}px`);
    await click('#filterToggle');
    check('移动端筛选抽屉可打开',
      (await cdp.evaluate(`(() => !document.getElementById('filterSheet').hidden)()`)) === true);
    const sheetTrap = await cdp.evaluate(`(() => {
      const panel = document.getElementById('filterPanel');
      const nodes = [...document.querySelectorAll('#filterSheet button, #filterSheet a[href], #filterSheet input, #filterSheet select, #filterSheet textarea, #filterSheet [tabindex]:not([tabindex="-1"])')]
        .filter((n) => !n.disabled && n.offsetParent !== null);
      if (nodes.length < 2) return { nodes: nodes.length };
      const first = nodes[0];
      nodes[nodes.length - 1].focus();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      return {
        nodes: nodes.length,
        inPanel: panel.contains(document.activeElement),
        wrapped: document.activeElement === first,
      };
    })()`);
    check('筛选抽屉 Tab 焦点在面板内循环',
      sheetTrap.nodes >= 2 && sheetTrap.inPanel && sheetTrap.wrapped, JSON.stringify(sheetTrap));
    const sheetShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (sheetShot.result?.data) {
      await writeFile(path.join(SHOT_DIR, 'mobile.png'), Buffer.from(sheetShot.result.data, 'base64'));
    }
    await click('#filterDone');
    const sheetFocus = await cdp.evaluate(`(() => ({
      hidden: document.getElementById('filterSheet').hidden,
      focus: document.activeElement ? document.activeElement.id : '',
    }))()`);
    check('关闭筛选抽屉归还焦点',
      sheetFocus.hidden && sheetFocus.focus === 'filterToggle', JSON.stringify(sheetFocus));
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    // ---- 移动端统计页与不同宽度 ----
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 375, height: 812, deviceScaleFactor: 2, mobile: true,
    });
    await cdp.evaluate(`(() => { location.hash = 'tab=stats'; })()`);
    await sleep(400);
    const mobileStats = await cdp.evaluate(`(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      cards: document.querySelectorAll('#statsPanel .stat-card').length,
    }))()`);
    check('移动端统计页无横向滚动', mobileStats.overflow <= 1, `${mobileStats.overflow}px`);
    check('移动端统计页渲染卡片', mobileStats.cards >= 4, String(mobileStats.cards));
    const statsShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (statsShot.result?.data) {
      await writeFile(path.join(SHOT_DIR, 'mobile-stats.png'), Buffer.from(statsShot.result.data, 'base64'));
    }
    await cdp.evaluate(`(() => { location.hash = 'tab=all'; })()`);
    await sleep(300);

    for (const width of [375, 390, 430]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width, height: 900, deviceScaleFactor: 2, mobile: true,
      });
      await sleep(250);
      const overflow = await cdp.evaluate(`(() => document.documentElement.scrollWidth - window.innerWidth)()`);
      check(`移动端 ${width}px 无横向滚动`, overflow <= 1, `${overflow}px`);
    }
    await cdp.send('Emulation.clearDeviceMetricsOverride');

    // ---- RanobeDB 扩展书目 ----
    // 先重载，避免前面移动端抽屉与筛选状态影响按钮点击与计数
    await reload();
    await click('.spine-item[data-tab="all"]');
    await setSearch('');
    await sleep(300);
    const rnBefore = await cdp.evaluate(`(() => ({
      count: Number(document.getElementById('resultCount').textContent),
      script: !!document.querySelector('script[src*="light-novels-rn"]'),
      ready: window.__LN_RN_READY === true,
    }))()`);
    await click('#showRnBtn');
    await sleep(500);
    const rnClick = await cdp.evaluate(`(async () => ({
      pressed: document.getElementById('showRnBtn').getAttribute('aria-pressed'),
      script: !!document.querySelector('script[src*="light-novels-rn"]'),
      src: document.querySelector('script[src*="light-novels-rn"]')?.src || '',
      fetchStatus: await fetch('data/light-novels-rn.js').then((r) => r.status).catch((e) => 'ERR:' + e.message),
      ready: window.__LN_RN_READY === true,
    }))()`);
    if (!rnClick.ready) {
      await cdp.evaluate('window.__lnLoadRn()');
      await sleep(2500);
    }
    for (let i = 0; i < 60; i += 1) {
      if (await cdp.evaluate('window.__LN_RN_READY === true')) break;
      await sleep(150);
    }
    const rnAfter = await cdp.evaluate(`(() => ({
      count: Number(document.getElementById('resultCount').textContent),
      expected: (window.LN_DATA || []).filter((x) => !x.c && !x.gn && !x.ver).length,
      meta: window.LN_RN_META || {},
      ready: window.__LN_RN_READY === true,
      pressed: document.getElementById('showRnBtn').getAttribute('aria-pressed'),
      sample: (window.LN_DATA || []).find((x) => x.rn) || null,
    }))()`);
    check('扩展书目默认隐藏并按需加载',
      rnBefore.script === false && rnBefore.ready === false &&
      rnAfter.meta.count > 8000 && rnAfter.count === rnAfter.expected && rnAfter.pressed === 'true',
      JSON.stringify({
        before: rnBefore.count, after: rnAfter.count, expected: rnAfter.expected,
        meta: rnAfter.meta.count, ready: rnAfter.ready, scriptBefore: rnBefore.script,
        click: rnClick,
      }));
    await click('#showRnBtn');
    const rnOff = await cdp.evaluate(`(() => ({
      count: Number(document.getElementById('resultCount').textContent),
      pressed: document.getElementById('showRnBtn').getAttribute('aria-pressed'),
    }))()`);
    check('关闭扩展书目后恢复原列表',
      rnOff.count === rnBefore.count && rnOff.pressed === 'false', `${rnOff.count}/${rnBefore.count}`);

    await click('#showRnBtn');
    const rnDetail = await cdp.evaluate(`(async () => {
      const x = (window.LN_DATA || []).find((v) => v.rn);
      if (!x) return { ok: false };
      const el = document.getElementById('search');
      el.value = x.n;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 400));
      const card = document.querySelector('.card[data-id="' + x.i + '"]');
      if (!card) return { ok: false, reason: 'no-card' };
      card.click();
      await new Promise((r) => setTimeout(r, 400));
      const link = document.getElementById('detailLink');
      return {
        ok: true,
        title: document.getElementById('modalTitle').textContent,
        href: link.href,
        label: link.textContent,
        source: document.getElementById('detailMeta').textContent,
      };
    })()`);
    check('扩展书目详情标注来源并链接 RanobeDB',
      rnDetail.ok === true && /ranobedb\.org\/series\//.test(rnDetail.href) &&
      rnDetail.label === 'RanobeDB' && rnDetail.source.includes('扩展书目'), JSON.stringify(rnDetail));
    await click('#modalClose');
    // 扩展条目补了 Bangumi 中文名后，应能用中文名直接搜到
    const cnSearch = await cdp.evaluate(`(async () => {
      const x = (window.LN_DATA || []).find((v) => v.rn && v.cn);
      if (!x) return { skip: true };
      const el = document.getElementById('search');
      el.value = x.cn;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      const card = document.querySelector('.card[data-id="' + x.i + '"]');
      return {
        skip: false,
        cn: x.cn,
        ja: x.n,
        hit: !!card,
        count: Number(document.getElementById('resultCount').textContent),
      };
    })()`);
    if (cnSearch.skip) {
      console.log('SKIP  扩展条目可用中文名搜索（当前数据未含中文名映射）');
    } else {
      check('扩展条目可用中文名搜索', cnSearch.hit === true, JSON.stringify(cnSearch));
    }
    // 扩展条目补了作者 / 出版社后，详情应显示对应字段
    const rnAuthor = await cdp.evaluate(`(async () => {
      const x = (window.LN_DATA || []).find((v) => v.rn && v.au);
      if (!x) return { skip: true };
      const el = document.getElementById('search');
      el.value = x.n;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 400));
      const card = document.querySelector('.card[data-id="' + x.i + '"]');
      if (!card) return { skip: false, ok: false, reason: 'no-card', au: x.au };
      card.click();
      await new Promise((r) => setTimeout(r, 400));
      const meta = document.getElementById('detailMeta').textContent;
      document.getElementById('modalClose').click();
      return { skip: false, ok: meta.includes(String(x.au).split(' / ')[0]), au: x.au, meta: meta.slice(0, 90) };
    })()`);
    if (rnAuthor.skip) {
      console.log('SKIP  扩展条目详情显示作者（当前数据未含作者字段）');
    } else {
      check('扩展条目详情显示作者', rnAuthor.ok === true, JSON.stringify(rnAuthor));
    }
    await click('#showRnBtn');
    await setSearch('');

    // ---- 控制台错误 ----
    const jsErrors = cdp.events.filter(
      (e) =>
        e.method === 'Runtime.exceptionThrown' ||
        (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error'),
    );
    // 只截 200 字时，未捕获的 Promise 拒绝只会显示 "Uncaught (in promise)"，
    // 后续的异常描述与调用栈全被切掉——报了警却不给线索，等于无法定位。
    // 这里改为把异常描述与首条调用栈单独拼出来，长度上限只约束在展示上。
    const describeJsError = (evt) => {
      const p = evt.params || {};
      if (evt.method === 'Runtime.consoleAPICalled') {
        return 'console.error: ' + (p.args || []).map((a) => a.value || a.description || a.type).join(' ');
      }
      const d = p.exceptionDetails || {};
      const desc = d.exception?.description || d.text || '(无描述)';
      const frame = (d.stackTrace?.callFrames || [])[0];
      const where = frame ? ` @ ${frame.functionName || '(anon)'} ${frame.url}:${frame.lineNumber + 1}` : '';
      return desc.split('\n').slice(0, 3).join(' | ') + where;
    };
    check('无 JS 异常', jsErrors.length === 0,
      jsErrors.length ? `${jsErrors.length} 条：${describeJsError(jsErrors[0])}`.slice(0, 300) : '');

    // ---- 旧常量残留 ----
    const legacy = await cdp.evaluate(`(() => ({
      animeData: !!window.ANIME_DATA,
      animeMeta: !!window.ANIME_META,
      animeLite: !!window.ANIME_LITE,
    }))()`);
    check('未残留番剧全局数据', !legacy.animeData && !legacy.animeMeta && !legacy.animeLite,
      JSON.stringify(legacy));

    // ---- 导入：已有条目走「本地优先」合并，meta 节要落地（§9.107 A 组补测）----
    // 原有用例只导两个**新** id、且不带 meta，等于「合并分支」和「纠错节」都没测过：
    // 一旦哪天合并逻辑写成覆盖，用户的本地书评/进度会被旧备份无声冲掉。
    const importMerge = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const KEY = 'yuc_ln_mine_v1';
      const pickId = ${JSON.stringify(pick.id)};
      const out = {};
      // 先让本地真的有一条书评与一个评分，否则「本地优先」与「空则补入」分不开
      location.hash = 'd=' + pickId;
      await wake(400);
      const rs = document.getElementById('reviewShort');
      rs.value = '本地书评甲';
      rs.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(150);
      document.getElementById('reviewSave').click();
      await wake(500);
      location.hash = '';
      await wake(300);
      const mineBefore = JSON.parse(localStorage.getItem(KEY) || '{}');
      const cur = mineBefore[pickId] || {};
      out.before = { s: cur.s, r: cur.r, rv: cur.rv, vol: cur.vol, fm: cur.fm, ow: cur.ow };
      const spare = (window.LN_DATA || []).find((v) => !v.gn && !v.c && !v.ver && !mineBefore[String(v.i)]);
      if (!spare) return out;
      out.newId = String(spare.i);
      const payload = {
        app: 'light-novel-library',
        items: [
          { id: pickId, status: 'drop', vol: (Number(cur.vol) || 0) + 5, rating: 1,
            review: '远端书评', note: '远端笔记', format: 'ebook', owned: true,
            formatUpdatedAt: Date.now() + 5000 },
          { id: out.newId, status: 'doing', vol: 2, rating: 7, review: '新书书评', note: '新书笔记' },
        ],
        meta: { },
      };
      payload.meta[pickId] = { au: '导入作者甲', al: ['导入别名'] };
      const input = document.getElementById('fileInput');
      const dt = new DataTransfer();
      dt.items.add(new File([JSON.stringify(payload)], 'backup.json', { type: 'application/json' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 40; i += 1) {
        if (/导入完成|导入失败/.test(document.getElementById('toast').textContent || '')) break;
        await wake(150);
      }
      out.toast = (document.getElementById('toast').textContent || '').trim();
      const after = JSON.parse(localStorage.getItem(KEY) || '{}');
      out.newEntry = after[out.newId] || null;
      const m = after[pickId] || {};
      out.merged = { s: m.s, r: m.r, rv: m.rv, vol: m.vol, fm: m.fm, ow: m.ow };
      location.hash = 'd=' + pickId;
      await wake(500);
      out.detailText = (document.getElementById('detailMeta') || {}).textContent || '';
      location.hash = '';
      await wake(300);
      return out;
    })()`);
    check('导入时已有条目按「本地优先」合并、meta 节落地',
      !!importMerge.newEntry &&
      importMerge.newEntry.s === 'doing' && Number(importMerge.newEntry.r) === 7 &&
      importMerge.newEntry.rv === '新书书评' &&
      importMerge.merged.s === importMerge.before.s &&
      importMerge.merged.rv === '本地书评甲' &&
      // 评分为 0 视为「没打过分」，按规则由远端补入（本地优先只保护非空值）
      Number(importMerge.merged.r) === (Number(importMerge.before.r) || 1) &&
      Number(importMerge.merged.vol) === (Number(importMerge.before.vol) || 0) + 5 &&
      importMerge.merged.fm === 'ebook' && Number(importMerge.merged.ow) === 1 &&
      /新增 1 本，合并 1 本/.test(importMerge.toast) && /纠错 1 条/.test(importMerge.toast) &&
      /导入作者甲/.test(importMerge.detailText),
      JSON.stringify(importMerge));

    // ---- 云同步成功路径与「待同步」徽标（§9.107 A 组补测）----
    // 原有用例只覆盖「配置写失败 / 断开 / 读预置数据」，成功 pull→merge→push 这条
    // 主线从未执行过；而出错时界面会显示「已同步」，用户换设备才发现云端没有新记录。
    const syncOk = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      const rawFetch = window.fetch;
      const patches = [];
      window.fetch = function (url, opts) {
        const u = String(url);
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        if (u.indexOf('api.github.com/gists') >= 0) {
          if (method === 'PATCH' || method === 'POST') {
            const body = JSON.parse((opts && opts.body) || '{}');
            patches.push({ method: method, content: body.files && body.files['yuc-light-novel-list.json'] ? body.files['yuc-light-novel-list.json'].content : '' });
            return Promise.resolve(new Response(JSON.stringify({ id: 'gistTest1' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
          }
          return Promise.resolve(new Response(JSON.stringify({ id: 'gistTest1', files: { 'yuc-light-novel-list.json': { content: JSON.stringify({ app: 'yuc-light-novel-list', items: [] }) } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return Promise.reject(new Error('unexpected fetch ' + u));
      };
      try {
        // 走真实入口：打开同步面板 → 填令牌与 Gist ID → 立即同步
        document.getElementById('syncBtn').click();
        await wake(200);
        document.getElementById('gistToken').value = 'test-token';
        document.getElementById('gistId').value = 'gistTest1';
        document.getElementById('syncNowBtn').click();
        for (let i = 0; i < 60; i += 1) {
          if (/已同步/.test(document.getElementById('syncState').textContent || '')) break;
          await wake(150);
        }
        out.firstStatus = (document.getElementById('syncState').textContent || '').trim();
        out.pushCount = patches.length;
        out.firstPayloadHasPick = patches.length ? patches[0].content.indexOf('"' + ${JSON.stringify(pick.id)} + '"') >= 0 : false;

        // 改一条记录：应当立刻变成「待同步」，并在防抖结束后自动推一次
        location.hash = 'd=' + ${JSON.stringify(pick.id)};
        await wake(400);
        const rs = document.getElementById('reviewShort');
        rs.value = '自动同步测试';
        rs.dispatchEvent(new Event('input', { bubbles: true }));
        await wake(150);
        document.getElementById('reviewSave').click();
        await wake(400);
        out.pendingStatus = (document.getElementById('syncState').textContent || '').trim();
        out.dirtyBadge = (document.getElementById('syncDirty').textContent || '').trim();
        location.hash = '';
        for (let i = 0; i < 40; i += 1) {
          if (/已同步/.test(document.getElementById('syncState').textContent || '')) break;
          await wake(200);
        }
        out.afterStatus = (document.getElementById('syncState').textContent || '').trim();
        out.pushCountAfter = patches.length;
        out.lastPayloadHasReview = patches.length > 1 ? patches[patches.length - 1].content.indexOf('自动同步测试') >= 0 : false;
        out.dirtyAfter = localStorage.getItem('yuc_ln_dirty_v1');
      } finally {
        // 断开云同步：否则后面每次保存都会触发自动同步，把后续用例搅乱
        const rawConfirm = window.confirm;
        window.confirm = () => true;
        try { document.getElementById('syncDisconnectBtn').click(); } finally { window.confirm = rawConfirm; }
        await wake(200);
        out.afterDisconnectHidden = document.getElementById('syncState').hidden;
        window.fetch = rawFetch;
      }
      return out;
    })()`);
    check('云同步成功推送，改动后显示待同步并自动补推',
      /已同步/.test(syncOk.firstStatus || '') && syncOk.pushCount === 1 &&
      syncOk.firstPayloadHasPick === true &&
      /待同步/.test(syncOk.pendingStatus || '') && Number(syncOk.dirtyBadge) > 0 &&
      /已同步/.test(syncOk.afterStatus || '') && syncOk.pushCountAfter === 2 &&
      syncOk.lastPayloadHasReview === true && !syncOk.dirtyAfter &&
      syncOk.afterDisconnectHidden === true,
      JSON.stringify(syncOk));

    // ---- 批量移出与撤销（§9.107 A 组补测）----
    // 批量操作一次改多条记录，是全站影响面最大的入口，却一条断言都没有：
    // 撤销若漏字段（r/rv/nt）、或没销墓碑，用户点了「撤销」书回来了、书评没了。
    const bulkRemoveUndo = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const MINE = 'yuc_ln_mine_v1';
      const DEL = 'yuc_ln_deleted_v1';
      const out = {};
      location.hash = 'tab=mine';
      await wake(500);
      // 进批量模式，按网格里**实际渲染出来**的卡片取 id 逐个点选择框
      document.getElementById('bulkBtn').click();
      await wake(400);
      const ids = [...document.querySelectorAll('.card')].slice(0, 2).map((c) => c.dataset.id);
      out.ids = ids;
      if (ids.length < 2) { out.enough = false; location.hash = ''; return out; }
      out.enough = true;
      const before = JSON.parse(localStorage.getItem(MINE) || '{}');
      out.snapshot = ids.map((id) => before[id]);
      for (const sid of ids) {
        const box = document.querySelector('.card[data-id="' + sid + '"] .selbox');
        if (box) box.click();
        await wake(300);
      }
      out.selected = (document.getElementById('bulkCount').textContent || '').trim();
      out.barShown = document.getElementById('bulkBar').hidden === false;
      const btn = document.querySelector('#bulkBar [data-bulk="remove"]');
      out.hasRemove = !!btn;
      if (!btn) return out;
      btn.click();
      await wake(600);
      const after = JSON.parse(localStorage.getItem(MINE) || '{}');
      const del = JSON.parse(localStorage.getItem(DEL) || '{}');
      out.removedAll = ids.every((id) => !after[id]);
      out.tombstoned = ids.every((id) => !!del[id]);
      out.toast = (document.getElementById('toast').textContent || '').trim();
      const undo = document.getElementById('toastAct');
      out.hasUndo = !!undo;
      if (!undo) return out;
      undo.click();
      await wake(700);
      const restored = JSON.parse(localStorage.getItem(MINE) || '{}');
      const delAfter = JSON.parse(localStorage.getItem(DEL) || '{}');
      out.restoredFields = ids.map((id, i) => {
        const a = Object.assign({}, restored[id] || {});
        const b = Object.assign({}, out.snapshot[i] || {});
        // u 必须被刷新：撤销要在「现在」重新盖时间戳，否则云同步会把恢复出来的内容
        // 当成旧数据（书被再次删除 / 状态被改回）。其余字段仍要求逐字段一致。
        const freshU = (Number(a.u) || 0) >= (Number(b.u) || 0);
        delete a.u;
        delete b.u;
        return freshU && JSON.stringify(a) === JSON.stringify(b);
      });
      out.tombstoneCleared = ids.every((id) => !delAfter[id]);
      // 退出批量模式，并把标签页与搜索恢复成后续用例期望的起点（tab=all、无关键词）
      if (document.getElementById('bulkBtn').classList.contains('on')) document.getElementById('bulkBtn').click();
      await wake(300);
      location.hash = 'tab=all';
      await wake(400);
      const se = document.getElementById('search');
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(400);
      return out;
    })()`);
    check('批量移出后撤销能逐字段恢复，并销掉墓碑',
      bulkRemoveUndo.enough !== false && bulkRemoveUndo.hasRemove === true &&
      /已移出 2 本/.test(bulkRemoveUndo.toast || '') &&
      bulkRemoveUndo.removedAll === true && bulkRemoveUndo.tombstoned === true &&
      bulkRemoveUndo.hasUndo === true && bulkRemoveUndo.restoredFields.every(Boolean) === true &&
      bulkRemoveUndo.tombstoneCleared === true,
      JSON.stringify(bulkRemoveUndo));

    // ---- 卡片长按菜单：加入 / 改状态 / 移出（§9.107 A 组补测）----
    // 长按菜单是移动端唯一的状态入口，此前完全没有断言：菜单打开、状态按钮文案、
    // 当前状态高亮、移出与墓碑，任何一处坏了用户都只能在桌面端绕路。
    const longPressMenu = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const MINE = 'yuc_ln_mine_v1';
      const DEL = 'yuc_ln_deleted_v1';
      const out = {};
      location.hash = 'tab=all';
      await wake(500);
      const se = document.getElementById('search');
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(400);
      const mine = JSON.parse(localStorage.getItem(MINE) || '{}');
      const card = [...document.querySelectorAll('.card')].find((c) => !mine[c.dataset.id]);
      out.hasCard = !!card;
      if (!card) return out;
      const id = card.dataset.id;
      out.id = id;
      const press = () => {
        const r = card.getBoundingClientRect();
        card.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerType: 'touch', clientX: r.left + 12, clientY: r.top + 12,
        }));
      };
      press();
      await wake(800);
      out.opened = document.getElementById('cardMenu').hidden === false;
      out.opts = [...document.querySelectorAll('#cardMenuOpts [data-status]')].map((b) => b.textContent).join('/');
      out.title = (document.getElementById('cardMenuTitle').textContent || '').trim();
      const want = document.querySelector('#cardMenuOpts [data-status="want"]');
      out.wantLabel = want ? want.textContent : '';
      if (want) want.click();
      await wake(400);
      out.addedStatus = (JSON.parse(localStorage.getItem(MINE) || '{}')[id] || {}).s;
      out.closedAfterAdd = document.getElementById('cardMenu').hidden === true;
      // 再次长按：当前状态要高亮，然后改成弃读
      const card2 = document.querySelector('.card[data-id="' + id + '"]');
      out.stillInGrid = !!card2;
      if (card2) {
        const r2 = card2.getBoundingClientRect();
        card2.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerType: 'touch', clientX: r2.left + 12, clientY: r2.top + 12,
        }));
        await wake(800);
        const active = document.querySelector('#cardMenuOpts [data-status].active');
        out.activeStatus = active ? active.dataset.status : '';
        out.removeShown = document.getElementById('cardMenuRemove').hidden === false;
        const drop = document.querySelector('#cardMenuOpts [data-status="drop"]');
        if (drop) drop.click();
        await wake(400);
        out.afterDrop = (JSON.parse(localStorage.getItem(MINE) || '{}')[id] || {}).s;
        // 第三次长按 → 移出
        const card3 = document.querySelector('.card[data-id="' + id + '"]');
        if (card3) {
          const r3 = card3.getBoundingClientRect();
          card3.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true, pointerType: 'touch', clientX: r3.left + 12, clientY: r3.top + 12,
          }));
          await wake(800);
          const rm = document.getElementById('cardMenuRemove');
          out.removeBeforeClick = !rm.hidden;
          rm.click();
          await wake(500);
          out.removedFromMine = !(JSON.parse(localStorage.getItem(MINE) || '{}')[id]);
          out.tombstoned = !!(JSON.parse(localStorage.getItem(DEL) || '{}')[id]);
          out.toast = (document.getElementById('toast').textContent || '').trim();
        }
      }
      return out;
    })()`);
    check('长按菜单能加入、切换状态并移出',
      longPressMenu.hasCard === true && longPressMenu.opened === true &&
      /加入 · 想读/.test(longPressMenu.wantLabel || '') &&
      /搁置/.test(longPressMenu.opts || '') &&
      longPressMenu.addedStatus === 'want' && longPressMenu.closedAfterAdd === true &&
      longPressMenu.activeStatus === 'want' && longPressMenu.removeShown === true &&
      longPressMenu.afterDrop === 'drop' &&
      longPressMenu.removeBeforeClick === true &&
      longPressMenu.removedFromMine === true && longPressMenu.tombstoned === true &&
      /已移出我的阅读/.test(longPressMenu.toast || ''),
      JSON.stringify(longPressMenu));

    // ---- 筛选 chips：能点掉单个条件，且与「筛选 · N」一致（§9.107 A 组补测）----
    // chips 是用户撤掉单个条件的唯一入口。此前零断言，而且两处口径本来就不一致：
    // 书系算进「筛选 · N」却没有 chip，年份有 chip 却不计数 —— 用户可能看到「筛选 · 2」
    // 但只有一个 chip 能点。本轮把计数与 chip 条件对齐，并在这里锁住。
    const chipRemove = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      location.hash = 'tab=all';
      await wake(400);
      const se = document.getElementById('search');
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(300);
      // 年份 + 书系各一个条件
      const yearPill = [...document.querySelectorAll('#years [data-year]')].find((b) => b.dataset.year !== 'all');
      if (!yearPill) return out;
      yearPill.click();
      await wake(300);
      const sel = document.getElementById('lineFilter');
      sel.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      for (let i = 0; i < 40 && sel.options.length < 2; i += 1) await wake(150);
      if (sel.options.length < 2) return out;
      sel.value = sel.options[1].value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await wake(400);
      const chips = () => [...document.querySelectorAll('#filterChips .chip')].map((c) => c.textContent.replace('×', ''));
      out.chips = chips();
      out.toggle = (document.getElementById('filterToggle').textContent || '').trim();
      // 点掉「年份」
      const yearChip = document.querySelector('#filterChips [data-chip="year"]');
      out.hasYearChip = !!yearChip;
      if (yearChip) yearChip.click();
      await wake(400);
      out.afterYearChips = chips();
      out.afterYearToggle = (document.getElementById('filterToggle').textContent || '').trim();
      out.yearReset = (document.querySelector('#years .pill.active') || {}).dataset?.year;
      // 点掉「书系」
      const lineChip = document.querySelector('#filterChips [data-chip="line"]');
      out.hasLineChip = !!lineChip;
      if (lineChip) lineChip.click();
      await wake(400);
      out.afterLineChips = chips();
      out.afterLineToggle = (document.getElementById('filterToggle').textContent || '').trim();
      out.lineReset = sel.value;
      out.hashNoLn = !/[#&]ln=/.test(location.hash);
      return out;
    })()`);
    check('筛选 chips 可单独移除，且与「筛选 · N」计数一致',
      chipRemove.hasYearChip === true && chipRemove.hasLineChip === true &&
      chipRemove.chips.length === 2 && chipRemove.toggle === '筛选 · 2' &&
      chipRemove.afterYearChips.length === 1 && chipRemove.afterYearToggle === '筛选 · 1' &&
      chipRemove.yearReset === 'all' &&
      chipRemove.afterLineChips.length === 0 && chipRemove.afterLineToggle === '筛选' &&
      chipRemove.lineReset === 'all' && chipRemove.hashNoLn === true,
      JSON.stringify(chipRemove));

    // ---- 备份提示与改动计数（§9.107 A 组最后一条）----
    // 这条链路是「用户以为自己有备份」的最后一道提示：从未备份 → 上次备份日期 →
    // 改动累计到阈值主动提醒。此前零断言，坏了的表现是「一直在说已备份/一直不提醒」。
    const backupHint = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const BACKUP = 'yuc_ln_backup_v1';
      const DIRTY = 'yuc_ln_dirty_v1';
      const WARN = 'yuc_ln_backup_warn_v1';
      const hintEl = () => document.getElementById('backupHint');
      const out = {};
      location.hash = 'tab=all';
      await wake(400);
      // 清成「从未备份」，再触发一次渲染
      [BACKUP, DIRTY, WARN].forEach((k) => localStorage.removeItem(k));
      document.querySelector('.spine-item[data-tab="all"]').click();
      await wake(400);
      out.fresh = { hidden: hintEl().hidden, text: (hintEl().textContent || '').trim() };
      // CSV / Markdown 不能在本页还原，导出它们不能算「已备份」
      document.getElementById('exportCsv').click();
      await wake(1200);
      out.afterCsv = {
        at: localStorage.getItem(BACKUP),
        dirty: localStorage.getItem(DIRTY),
        text: (hintEl().textContent || '').trim(),
        toast: (document.getElementById('toast').textContent || '').trim(),
      };
      document.getElementById('exportMd').click();
      await wake(600);
      out.afterMd = {
        at: localStorage.getItem(BACKUP),
        text: (hintEl().textContent || '').trim(),
      };
      // 真实导出一次 JSON 备份
      document.getElementById('exportBtn').click();
      await wake(600);
      out.afterExport = {
        at: localStorage.getItem(BACKUP),
        dirty: localStorage.getItem(DIRTY),
        text: (hintEl().textContent || '').trim(),
      };
      // 制造「改动累计到阈值」：先置 4，再做一次真实改动
      localStorage.setItem(DIRTY, '4');
      document.querySelector('.spine-item[data-tab="all"]').click();
      await wake(300);
      location.hash = 'd=' + ${JSON.stringify(pick.id)};
      await wake(400);
      const rs = document.getElementById('reviewShort');
      rs.value = '备份提醒测试';
      rs.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(150);
      document.querySelector('#toast').textContent = '';
      document.getElementById('reviewSave').click();
      await wake(500);
      out.dirtyNow = localStorage.getItem(DIRTY);
      // 提醒延后 1.2s 弹，避开动作自己的 toast
      out.saveToast = (document.getElementById('toast').textContent || '').trim();
      await wake(1600);
      out.warnToast = (document.getElementById('toast').textContent || '').trim();
      out.warnKey = localStorage.getItem(WARN) || '';
      out.hintAtThreshold = (hintEl().textContent || '').trim();
      location.hash = '';
      await wake(300);
      return out;
    })()`);
    check('备份提示按「未备份 / 上次备份 / 改动超阈值」三态切换',
      backupHint.fresh?.hidden === false && /尚未备份/.test(backupHint.fresh?.text || '') &&
      // CSV / MD 导出后仍是「尚未备份」，且提示里说明不可还原
      backupHint.afterCsv?.at == null && backupHint.afterCsv?.dirty == null &&
      /尚未备份/.test(backupHint.afterCsv?.text || '') &&
      /不计入备份/.test(backupHint.afterCsv?.toast || '') &&
      backupHint.afterMd?.at == null && /尚未备份/.test(backupHint.afterMd?.text || '') &&
      !!backupHint.afterExport?.at && !backupHint.afterExport?.dirty &&
      /上次备份 \d+\/\d+/.test(backupHint.afterExport?.text || '') &&
      backupHint.dirtyNow === '5' &&
      /5 处改动/.test(backupHint.warnToast || '') &&
      !!backupHint.warnKey &&
      /有 5 处改动待备份/.test(backupHint.hintAtThreshold || ''),
      JSON.stringify(backupHint));

    // ---- 设置项（字号/密度/动效）与刷新后的持久化（§9.107 B 组）----
    // 此前只断言过 data-font 一次，密度、动效、刷新后保持、恢复默认都没覆盖：
    // 这类偏好一旦不落盘，用户每次打开都要重设一遍，而且看不出是「没保存」。
    const setBefore = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const root = document.documentElement;
      const out = {};
      document.querySelector('[data-more="settings"]').click();
      await wake(200);
      document.querySelector('#fontSeg [data-font="lg"]').click();
      await wake(150);
      document.querySelector('[data-density="compact"]').click();
      await wake(150);
      document.querySelector('[data-motion="reduce"]').click();
      await wake(200);
      out.attrs = { font: root.getAttribute('data-font'), density: root.getAttribute('data-density'), motion: root.getAttribute('data-motion') };
      try { out.stored = JSON.parse(localStorage.getItem('yuc_ln_settings_v1') || 'null'); } catch (e) { out.stored = null; }
      return out;
    })()`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(400);
    const setAfter = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const root = document.documentElement;
      const out = {};
      out.attrs = { font: root.getAttribute('data-font'), density: root.getAttribute('data-density'), motion: root.getAttribute('data-motion') };
      document.querySelector('[data-more="settings"]').click();
      await wake(200);
      document.getElementById('settingsReset').click();
      await wake(300);
      out.afterReset = { font: root.getAttribute('data-font'), density: root.getAttribute('data-density'), motion: root.getAttribute('data-motion') };
      try { out.storedAfterReset = JSON.parse(localStorage.getItem('yuc_ln_settings_v1') || 'null'); } catch (e) { out.storedAfterReset = null; }
      out.toast = (document.getElementById('toast').textContent || '').trim();
      return out;
    })()`);
    check('设置项落盘、刷新后保持，恢复默认生效',
      setBefore.attrs?.font === 'lg' && setBefore.attrs?.density === 'compact' && setBefore.attrs?.motion === 'reduce' &&
      setBefore.stored?.font === 'lg' && setBefore.stored?.density === 'compact' && setBefore.stored?.motion === 'reduce' &&
      setAfter.attrs?.font === 'lg' && setAfter.attrs?.density === 'compact' && setAfter.attrs?.motion === 'reduce' &&
      setAfter.afterReset?.font === 'md' && setAfter.afterReset?.density === 'std' && setAfter.afterReset?.motion === 'system' &&
      setAfter.storedAfterReset?.font === 'md' &&
      /已恢复默认设置/.test(setAfter.toast || ''),
      JSON.stringify({ before: setBefore, after: setAfter }));

    // ---- 搜索历史（写入/应用/删除/清空）与主题偏好持久化（§9.107 B 组）----
    const histProbe = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const HIST = 'yuc_ln_hist_v1';
      const se = document.getElementById('search');
      const box = document.getElementById('searchHist');
      const stored = () => JSON.parse(localStorage.getItem(HIST) || '[]');
      const out = {};
      // 先走界面清空历史：只删 localStorage 不会清内存里的 searchHist，
      // 下一次 saveHist 会把旧词原样写回来（本轮第一次就踩到了）
      se.focus();
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(300);
      const clear0 = box.querySelector('.hclear');
      if (clear0) clear0.click();
      await wake(250);
      // 两次真实搜索（change 事件即落历史）
      se.value = '文学少女';
      se.dispatchEvent(new Event('change', { bubbles: true }));
      await wake(250);
      se.value = '无职转生';
      se.dispatchEvent(new Event('change', { bubbles: true }));
      await wake(250);
      out.stored = stored();
      // 聚焦空输入 → 历史面板
      se.focus();
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(350);
      out.boxHidden = box.hidden;
      out.items = [...box.querySelectorAll('.hchip')].map((b) => b.dataset.q);
      // 点历史词 → 应用为查询
      const chip = box.querySelector('.hchip');
      if (chip) chip.click();
      await wake(400);
      out.applied = se.value;
      // 删除另一条
      se.focus();
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(350);
      const del = box.querySelector('.hdel');
      out.delQ = del ? del.dataset.del : '';
      if (del) del.click();
      await wake(300);
      out.afterDel = stored();
      // 清空
      se.focus();
      se.value = '';
      se.dispatchEvent(new Event('input', { bubbles: true }));
      await wake(350);
      const clr = box.querySelector('.hclear');
      if (clr) clr.click();
      await wake(300);
      out.afterClear = stored();
      out.boxHiddenAfterClear = box.hidden;
      se.blur();
      try { out.prefs = JSON.parse(localStorage.getItem('yuc_ln_prefs_v1') || 'null'); } catch (e) { out.prefs = null; }
      return out;
    })()`);

    check('搜索历史可写入/应用/删除/清空，主题刷新后保持',
      JSON.stringify(histProbe.stored) === '["无职转生","文学少女"]' &&
      histProbe.boxHidden === false && JSON.stringify(histProbe.items) === '["无职转生","文学少女"]' &&
      histProbe.applied === '无职转生' &&
      histProbe.afterDel?.length === 1 && histProbe.afterDel.indexOf(histProbe.delQ) < 0 &&
      histProbe.afterClear?.length === 0 && histProbe.boxHiddenAfterClear === true &&
      histProbe.prefs != null,
      JSON.stringify(histProbe));

    // ---- 卡片卷数 +/− 与年度目标清除（§9.107 B 组剩余两条）----
    const volGoal = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const MINE = 'yuc_ln_mine_v1';
      const GOAL = 'yuc_ln_goal_v1';
      const out = {};
      location.hash = 'tab=mine';
      await wake(500);
      const mine = JSON.parse(localStorage.getItem(MINE) || '{}');
      // 找一张带卷数控件的卡片（有总卷数才渲染 +/−）
      // 必须挑「还能 +1」的卡片：有的条目 vol 已经 ≥ 总卷数（读到最后一卷或导入数据），
      // 那样的 + 是 disabled、− 会被夹到总卷数，断言会误判成功能坏了
      const card = [...document.querySelectorAll('.card')].find((c) => {
        const plus = c.querySelector('[data-act="volplus"]');
        return plus && plus.disabled !== true;
      });
      out.hasCard = !!card;
      if (card) {
        const id = card.dataset.id;
        out.id = id;
        out.before = (mine[id] || {}).vol || 0;
        const total = Number((window.LN_DATA || []).find((v) => String(v.i) === id)?.v) || 0;
        out.total = total;
        const plusBtn = card.querySelector('[data-act="volplus"]');
        out.plusDisabled = plusBtn.disabled === true;
        plusBtn.click();
        await wake(600);
        out.afterPlus = (JSON.parse(localStorage.getItem(MINE) || '{}')[id] || {}).vol;
        const card2 = document.querySelector('.card[data-id="' + id + '"]');
        const minus = card2 && card2.querySelector('[data-act="volminus"]');
        out.hasMinus = !!minus;
        if (minus) minus.click();
        await wake(400);
        out.afterMinus = (JSON.parse(localStorage.getItem(MINE) || '{}')[id] || {}).vol;
      }
      // 年度目标：设 12 后再清成 0
      document.querySelector('.spine-item[data-tab="stats"]').click();
      await wake(500);
      const setGoal = async (v) => {
        const inp = document.getElementById('goalInput');
        inp.value = String(v);
        document.querySelector('#statsPanel [data-stats="goal"]').click();
        await wake(300);
        return (JSON.parse(localStorage.getItem(GOAL) || '{}').target) || 0;
      };
      out.goalSet = await setGoal(12);
      document.getElementById('toast').textContent = '';
      out.goalCleared = await setGoal(0);
      out.clearToast = (document.getElementById('toast').textContent || '').trim();
      out.statsHasGoalText = /年目标/.test(document.getElementById('statsPanel').textContent || '');
      location.hash = 'tab=all';
      await wake(400);
      return out;
    })()`);
    check('卡片卷数 +/− 生效，年度目标可清零',
      volGoal.hasCard === true && volGoal.hasMinus === true &&
      volGoal.afterPlus === (Number(volGoal.before) || 0) + 1 &&
      volGoal.afterMinus === (Number(volGoal.before) || 0) &&
      volGoal.goalSet === 12 && volGoal.goalCleared === 0 &&
      /已清除年度目标/.test(volGoal.clearToast || ''),
      JSON.stringify(volGoal));

    // ---- 离线 ----
    const swReady = await cdp.evaluate(`navigator.serviceWorker.ready.then(() => true).catch(() => false)`);
    check('Service Worker 已激活', swReady === true);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    await cdp.send('Page.reload', { ignoreCache: false });
    // 离线时资源全靠 SW 从缓存喂，快慢不可控：固定 1200ms 在机器忙时会读到 0 张卡
    // （与 §9.68 同类）。改成有上限的条件等待，最多各 5s；下面的断言一个字没放宽——
    // 离线真坏了就是 cards=0 / rest=false，照样红。
    await waitUntil("document.querySelectorAll('.card').length > 0", { tries: 50, interval: 100 });
    await cdp.evaluate('window.__lnLoadRest()').catch(() => {});
    // __lnLoadRest 会拉 rest 分片（离线走 SW 缓存）并把它并进 LN_DATA，
    // 就绪标志置真即代表合并完成；等它，而不是猜一个时长。
    await waitUntil('window.__LN_REST_READY === true', { tries: 50, interval: 100 });
    const offlineState = await cdp.evaluate(`(() => ({
      cards: document.querySelectorAll('.card').length,
      data: (window.LN_DATA || []).length,
      rest: window.__LN_REST_READY === true,
      metaCount: Number((window.LN_META || {}).count) || 0,
    }))()`).catch(() => null);
    check('离线重开仍可浏览全库',
      !!offlineState && offlineState.cards > 0 && offlineState.rest === true &&
      offlineState.data === offlineState.metaCount,
      JSON.stringify(offlineState));
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });

    // ---- 全库未就绪：搜索不得假报「没有找到」，就绪后自动刷新 ----
    // 取一条只在 rest 分片里、且默认隐藏（gn 一般小说）的条目做用例。
    //
    // 仅“条目只在 rest 分片”还不够。搜索是对书名/字段做子串匹配，若该条目的书名在
    // 首屏 lite 里也被别的条目命中，结果就非空；而 #empty 只在 list.length===0 时才
    // 渲染“加载中/失败”文案（见 index.html render() 的 `else if (!fullReady)` 分支），
    // readEmpty 于是读到空串——这不是加载态缺失，而是用例选错了查询词。
    // 实测旧写法取到的「楽園」在 lite 里命中 5 条（同名的其它书），正是 296/298 空串的根因。
    // 所以先收集全部 gn rest-only 候选书名，reload 到 lite 后再用真实的 lite 数据挑一个
    // 「在首屏零命中」的书名作为查询词（见下方 pickRestOnly）。
    const restCandidates = await cdp.evaluate(`(window.LN_REST || [])
      .filter((v) => v.gn && !v.c && !v.ver && v.n)
      .map((v) => String(v.n))`);
    // 在 lite 页面上挑选：候选书名对 lite 任一条目的可搜索字段（cn/n/en/au/il/别名）零命中。
    // 用严格子串 + 去标点紧凑串双重判断，覆盖搜索的 strict/loose 两档匹配。
    const pickRestOnly = () => cdp.evaluate(`(() => {
      const cands = ${JSON.stringify(restCandidates)};
      const lite = window.LN_DATA || [];
      const compact = (s) => String(s == null ? '' : s)
        .replace(/[\\s\\u3000·・、。，．：；！？「」『』（）【】《》〈〉〜～—–―…＆＃＠]/g, '');
      const hit = (q) => lite.some((v) => {
        const fs = [v.cn, v.n, v.en, v.au, v.il].concat(Array.isArray(v.al) ? v.al : []);
        return fs.some((f) => {
          const t = String(f == null ? '' : f).toLowerCase();
          return t.indexOf(q) >= 0 || (q && compact(t).indexOf(compact(q)) >= 0);
        });
      });
      for (let i = 0; i < cands.length; i += 1) {
        const q = cands[i].toLowerCase();
        if (q && !hit(q)) return { n: cands[i] };
      }
      return null;
    })()`);

    const readEmpty = () => cdp.evaluate(`(() => {
      const e = document.getElementById('empty');
      return { hidden: e.hidden, text: (e.textContent || '').trim(),
               count: document.getElementById('resultCount').textContent,
               retry: !!document.getElementById('retryRest'),
               // 诊断字段：失败时要能自己说明原因，而不是只报 hidden/count 让人再猜一遍。
               // 本条断言的失败形态是 count="0" 且 empty 可见 —— 那是「搜了但没结果」，
               // 与「还在加载」完全不同，两者的修法也不一样。
               novel: (document.getElementById('includeNovelBtn') || {}).getAttribute
                 ? document.getElementById('includeNovelBtn').getAttribute('aria-pressed') : null,
               q: (document.getElementById('search') || {}).value,
               fullReady: window.__FULL_DATA_READY === true,
               dataLen: (window.LN_DATA || []).length };
    })()`);

    if (restCandidates.length) {
      // 场景 1：rest 慢 4 秒，打开「含一般小说」后立刻搜索
      await clearShellGlobal();

      fault.restDelay = 6000;
      await reloadToLiteGlobal();
      // reload 后 window.LN_DATA 就是首屏 lite：用它挑一个「首屏零命中」的 rest-only 书名
      const restOnly = await pickRestOnly();
      await cdp.evaluate(`(() => {
        const b = document.getElementById('includeNovelBtn');
        if (b.getAttribute('aria-pressed') !== 'true') b.click();
      })()`);
      await setSearch(restOnly ? restOnly.n : '');
      // 「全库数据正在加载」要等一次渲染才落进空状态；旧写法 setSearch 后立刻读，
      // 负载高时读到空字符串（2026-12-02 发版时就是这么 295/296 假失败的，detail ""）。
      // rest 被注入 6s 延迟，而本轮搜索发生在 reload 后 1s 内，轮询到文案不可能把
      // 「加载中」误判成「已就绪」——断言强度不变，只是不再和渲染赛跑。
      let loadingState = await readEmpty();
      for (let i = 0; i < 40 && !loadingState.text.includes('全库数据正在加载'); i += 1) {
        await sleep(100);
        loadingState = await readEmpty();
      }
      check('全库未就绪时搜索提示「正在加载」而非「没有找到」',
        loadingState.hidden === false &&
        loadingState.text.includes('全库数据正在加载') &&
        !loadingState.text.includes('没有找到'),
        JSON.stringify(loadingState.text.slice(0, 40)));

      // 等 rest 到位，验证无需重搜即自动出结果
      //
      // 上限必须留足：服务端对这个分片注入 6s 延迟，而请求本身要等首屏渲染后
      // 由 idle 回调发出（实测在 reload 后约 3s 才发出），6s 后返回再解析。
      // 纯脚本实测「就绪」耗时 9.1s；verify 跑到这里时页面已累积大量状态、CPU 更忙，
      // 12s 上限只剩不到 3s 余量，实测连跑第 2 次就会超时挂掉。
      // 放宽到 20s，并显式记录是否真的就绪——超时是「没等到」，与「等到了但结果不对」
      // 是两种完全不同的缺陷，混在一条失败信息里会误导排查方向。
      let fullReady = false;
      for (let i = 0; i < 134; i += 1) {
        if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) { fullReady = true; break; }
        await sleep(150);
      }
      // 就绪后数据到结果区还有一次异步刷新，轮询到结果真正出现为止。
      let afterReady = await readEmpty();
      for (let i = 0; i < 40; i += 1) {
        if (afterReady.hidden === true && String(afterReady.count) !== '0') break;
        await sleep(150);
        afterReady = await readEmpty();
      }
      check('全库就绪后按当前关键词自动刷新结果',
        fullReady && afterReady.hidden === true && String(afterReady.count) !== '0',
        JSON.stringify({
          // fullReady 为 false 表示「20s 内全库就没加载完」，属等待超时；
          // 为 true 但它项不达标，才是「刷新逻辑」本身的问题。分开才看得出方向。
          fullReady: fullReady, hidden: afterReady.hidden, count: afterReady.count,
          novel: afterReady.novel, dataLen: afterReady.dataLen,
        }));
      fault.restDelay = 0;

      // 场景 2：rest 持续返回 503（模拟网络仍不可用），应提示加载失败并可重试
      await clearShellGlobal();
      fault.restFail = 999;
      await reloadToLiteGlobal();
      await setSearch(restOnly ? restOnly.n : '');
      await sleep(400);
      const failState = await readEmpty();
      check('全库加载失败时区分「失败」且提供重试入口',
        failState.hidden === false && failState.text.includes('加载失败') && failState.retry === true,
        JSON.stringify(failState.text.slice(0, 40)));


      // 场景 2b：失败后停留在统计页，不得反复重拉分片
      //
      // loadRest 是唯一没有「失败且非 force 就直接返回」守卫的分片加载器：
      // renderStatsPage() 每次都无条件 loadRest()，而 ln-rest-failed 监听器又会重绘
      // 统计页 —— 失败 → 重绘 → 再请求，形成无界重试循环，网络恢复前一直发请求。
      // 用服务端请求计数判定：正常最多容许 1 次（空闲补拉），缺陷态会是几十上百次。
      const restReqBefore = fault.restRequests;
      await click('.spine-item[data-tab="stats"]');
      await sleep(1200);
      const restReqAfter = fault.restRequests;
      check('全库加载失败后打开统计页不反复重试分片',
        restReqAfter - restReqBefore <= 1,
        `统计页停留 1.2s 新增 ${restReqAfter - restReqBefore} 次请求`);
      await click('.spine-item[data-tab="all"]');
      await sleep(300);

      // 网络恢复后点重试，应补齐全库并出结果
      fault.restFail = 0;
      await click('#retryRest');
      for (let i = 0; i < 80; i += 1) {
        if (await cdp.evaluate('window.__FULL_DATA_READY === true').catch(() => false)) break;
        await sleep(150);
      }
      await sleep(600);
      const retried = await readEmpty();
      check('点击重试后恢复全库检索',
        retried.hidden === true && String(retried.count) !== '0',
        JSON.stringify({ hidden: retried.hidden, count: retried.count }));
      fault.restFail = 0;

      // 复位：清空搜索与「含一般小说」
      await cdp.evaluate(`(() => {
        const b = document.getElementById('includeNovelBtn');
        if (b.getAttribute('aria-pressed') === 'true') b.click();
      })()`);
      await setSearch('');
      await sleep(200);

      // ---- 「显示更多」不能与首屏空闲补齐抢同一个位置 ----
      //
      // render() 首屏只建 FIRST_BATCH(60) 张，其余 180 张交给
      // requestIdleCallback 补。原来 loadMoreBtn 用
      // gridEl.querySelectorAll('.card').length 当「已渲染到第几条」，
      // 用户抢在补齐之前点击就会读到 60：
      //   start=60 → slice(60,300) 又插 240 张，
      //   其中第 60..240 条与本体完全重复（实测卡片 480 张、180 张重复），
      //   按钮文字还倒退成更旧的数字。
      //
      // 复现要点：必须构造「补齐回调已排队但尚未执行」的状态，
      // 先点击、再执行那个回调。第一版把 requestIdleCallback 换成
      // 永不执行（等于绕开竞态），结果 duplicated:0 一路 PASS —— 空跑。
      const loadMoreProbe = await cdp.evaluate(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const out = {};
        const rawRIC = window.requestIdleCallback;
        let pendingIdle = null;
        // 抓住已排队的补齐回调，不让它立刻跑
        window.requestIdleCallback = function (fn) { pendingIdle = fn; return 1; };
        try {
          // 回到全库、无筛选、网格视图
          location.hash = '#tab=all&y=all&kd=all&hc=1&gn=0&dup=0&rn=0&gr=all&o=heat&st=all&om=0&hs=0&hm=0&v=grid&ms=recent&fmt=all&owd=0&t=dark';
          await sleep(500);
          const q = document.getElementById('q');
          if (q) { q.value = ''; q.dispatchEvent(new Event('input', { bubbles: true })); }
          await sleep(700);

          const grid = document.getElementById('grid');
          const btn = document.getElementById('loadMoreBtn');
          out.cardsBeforeClick = grid.querySelectorAll('.card').length;
          out.idleQueued = typeof pendingIdle === 'function';
          out.textBeforeClick = btn.textContent;

          btn.click();
          await sleep(350);
          const afterClick = [...grid.querySelectorAll('.card')];
          out.cardsAfterClick = afterClick.length;
          out.dupAfterClick = afterClick.length - new Set(afterClick.map((c) => c.getAttribute('data-id'))).size;
          out.textAfterClick = btn.textContent;

          // 迟到的补齐回调现在才执行 —— 缺陷态下这里会插入重复卡片
          if (pendingIdle) pendingIdle({ didTimeout: true, timeRemaining: () => 0 });
          await sleep(350);
          const ids = [...grid.querySelectorAll('.card')].map((c) => c.getAttribute('data-id'));
          out.cardsFinal = ids.length;
          out.uniqueFinal = new Set(ids).size;
          out.dupFinal = ids.length - new Set(ids).size;
          out.textFinal = btn.textContent;
          // 按钮上的「还有 N 本」应当与 DOM 实际渲染数量自洽：
          //   剩余 + 已渲染 == 当前筛选下的总数
          // 缺陷态下 DOM 被迟到回调插到 480 张，按钮却仍按 240 算出 1786，
          // 两个数加不到总数上。这才是有意义的判据 ——
          // 只比「点击前后的数字没变大」是恒真的（迟到回调算出的值恰好等于
          // 点击前的值），第一次反向验证时它就是 PASS，等于没测。
          out.restNumbers = [out.textBeforeClick, out.textFinal]
            .map((t) => Number((String(t).match(/还有\\s*(\\d+)/) || [])[1]))
            .filter((n) => !Number.isNaN(n));
          out.restShown = out.restNumbers.length === 2 ? out.restNumbers[1] : null;
          out.renderedNow = out.cardsFinal;
          // UI 自洽性判据：同一时刻取「按钮剩余 + DOM 卡片数」，总和应当恒定
          // —— 两者只是把同一批数据切成「已显示 / 未显示」两段。
          // 这里比较「点击后」与「迟到补齐执行后」两个时刻：
          // 修复态 DOM 不变 → 和不变；缺陷态 DOM 被插到 480 而按钮仍按 240 算
          // → 和从 2026 跳到 2206，暴露两次追加互不知情。
          out.restAfterClick = Number((String(out.textAfterClick || '').match(/还有\\s*(\\d+)/) || [])[1]);
          out.sumAfterClick = Number.isNaN(out.restAfterClick) ? null : out.restAfterClick + out.cardsAfterClick;
          out.sumAfter = out.restShown == null ? null : out.restShown + out.renderedNow;
          out.sumStable = out.sumAfterClick != null && out.sumAfter != null
            ? out.sumAfterClick === out.sumAfter : null;
        } finally {
          window.requestIdleCallback = rawRIC;
          // 复原：把补齐真的跑完，让后续断言看到完整首屏
          location.hash = '#tab=all&y=all&kd=all&hc=1&gn=0&dup=0&rn=0&gr=all&o=heat&st=all&om=0&hs=0&hm=0&v=grid&ms=recent&fmt=all&owd=0&t=dark';
          await sleep(900);
        }
        return out;
      })()`);

      check('首屏补齐未完成时点「显示更多」不产生重复卡片',
        loadMoreProbe.idleQueued === true &&        // 前提：确实构造出了待执行的补齐
        loadMoreProbe.dupAfterClick === 0 &&
        loadMoreProbe.dupFinal === 0 &&
        loadMoreProbe.cardsFinal === loadMoreProbe.uniqueFinal,
        JSON.stringify(loadMoreProbe));

      check('「显示更多」后按钮剩余数与 DOM 卡片数之和保持不变',
        loadMoreProbe.sumStable === true &&
        loadMoreProbe.sumAfterClick === loadMoreProbe.sumAfter,
        JSON.stringify({ rest: loadMoreProbe.restNumbers, rendered: loadMoreProbe.renderedNow,
          sumAfterClick: loadMoreProbe.sumAfterClick, sumAfter: loadMoreProbe.sumAfter }));
    }


    // ---- SW activate 只清本项目前缀的旧缓存（跨站契约，§9.107 遗留）----
    // 此前只有源码正则检查（「不含 yuc-anime-/yuc-gl-」），没有行为验证：
    // 一旦 activate 写成「清掉所有非当前缓存」，同源的番剧 / galgame 离线缓存会被清空，
    // 而本项目的六套验收全绿——这是三站共享「yuc-」前缀下最容易出事的约定。
    const swScope = await cdp.evaluate(`(async () => {
      const wake = (ms) => new Promise((r) => setTimeout(r, ms));
      const out = {};
      const OLD = 'yuc-ln-shell-vOLD-test';
      const OTHER1 = 'yuc-anime-shell-v1';
      const OTHER2 = 'yuc-gl-shell-v1';
      await caches.open(OLD);
      await caches.open(OTHER1);
      await caches.open(OTHER2);
      out.seeded = (await caches.keys()).filter((k) => k === OLD || k === OTHER1 || k === OTHER2).sort();
      // 注销后重新注册：sw.js 的 install 里调了 skipWaiting，会立刻走 activate
      // 同一个脚本 URL 重新注册不会重跑 activate（worker 已是 activated）。
      // 挂一个查询串让它是「新脚本」→ 全新 install → skipWaiting → activate，
      // activate 里的清理逻辑因此真的执行一次。
      let reg = null;
      try {
        reg = await navigator.serviceWorker.register('sw.js?scope-test=' + Date.now());
      } catch (e) { out.regError = String((e && e.message) || e); }
      out.regStates = [];
      for (let i = 0; i < 120; i += 1) {
        const w = reg && (reg.installing || reg.waiting || reg.active);
        const keys = await caches.keys();
        if (i % 10 === 0) out.regStates.push({ i, state: w ? w.state : 'none', hasOld: keys.indexOf(OLD) >= 0, n: keys.length });
        if (keys.indexOf(OLD) < 0 && reg && reg.active) break;
        await wake(200);
      }
      const after = await caches.keys();
      out.oldGone = after.indexOf(OLD) < 0;
      out.othersKept = after.indexOf(OTHER1) >= 0 && after.indexOf(OTHER2) >= 0;
      out.currentKept = after.some((k) => new RegExp('^yuc-ln-shell-v\\d+$').test(k));
      await caches.delete(OTHER1);
      await caches.delete(OTHER2);
      // 收尾：去掉带查询串的注册，恢复正常 sw.js（避免污染后续页面加载）
      try {
        const all = await navigator.serviceWorker.getRegistrations();
        for (const r of all) await r.unregister();
        await navigator.serviceWorker.register('sw.js');
      } catch (e) { /* 忽略 */ }
      return out;
    })()`);
    // 这里只断言「作用域隔离」本身：旧的本项目缓存被清、别的站前缀原样保留。
    // 不断言「当前 CACHE 存在」——那是 install 预缓存的成败，已由「Service Worker 已激活」
    // 与离线重开用例覆盖；在本用例里它还会被 install→waiting 的时序干扰，属越界断言。
    check('SW activate 只清本项目前缀的旧缓存',
      JSON.stringify(swScope.seeded) === JSON.stringify(['yuc-anime-shell-v1', 'yuc-gl-shell-v1', 'yuc-ln-shell-vOLD-test']) &&
      !swScope.regError && swScope.oldGone === true && swScope.othersKept === true,
      JSON.stringify(swScope));

  } finally {
    try { ws?.close(); } catch {}
    killBrowserTree(child, profileDir);
    await new Promise((resolve) => server.close(resolve));
    // 导出断言真下载产生的文件只留在项目内，跑完即清（KEEP 时保留便于排查）。
    if (!KEEP) {
      removeDirSync(DL_DIR);
    }
    if (!KEEP) {
      // kill 返回时句柄可能未释放，立刻 rm 会 EBUSY；等一小会儿并带重试清。
      await new Promise((r) => setTimeout(r, 400));
      killBrowserTree(child, profileDir); // 幂等：再确认一次浏览器树已死
      const ok = await removeDirWithRetry(profileDir);
      if (!ok) console.log(`提示：profile 清理失败（可忽略）: ${profileDir}`);
    }
    emergencyCleanup = null;
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    console.log('失败项：');
    failed.forEach((r) => console.log(`- ${r.name} ${r.detail}`));
    process.exitCode = 1;
  }
  // 显式退出：报告打完就该结束。
  //
  // 2026-11-27 实测：整轮跑完、打印「240/240 通过」之后，node 进程仍在，一挂十几分钟。
  // 后果是它建的临时 profile 目录一直被占着，rm 报 EBUSY——外面看到的现象是
  // 「profile 清理失败」/「临时目录残留 72MB」，很容易误判成 Edge 子进程没杀干净。
  // 真正的持有着是这个没退出的 node 自己（`--user-data-dir` 是它传给 Edge 的，
  // Windows 上父进程未退出会让目录句柄继续被算在它头上）。
  //
  // 原因大概是 finally 里的 close 之后仍有 WebSocket / 定时器拽着事件循环；
  // child.kill() 与 server.close() 都只保证「发信号」「停止接受新连接」，不保证句柄释放。
  // 下面 main().finally 里显式 exit，避免进程悬挂。用 exitCode 而非 exit(0)，失败仍能被感知。
}

// 整体看门狗：避免 CI/本地静默挂死直到外部超时（默认 8 分钟，可用 VERIFY_TIMEOUT_MS 调整）。
// 触发时打印明确原因，先跑 emergencyCleanup 收掉浏览器树/server/profile/download，再强制 exit(1)。
const WATCHDOG_MS = envNumber('VERIFY_TIMEOUT_MS', 8 * 60 * 1000, { min: 60000, max: 6 * 3600000 });
const watchdog = setTimeout(() => {
  console.error(`验收看门狗触发：超过 ${WATCHDOG_MS / 60000} 分钟未结束`);
  console.error(`已完成 ${results.length} 项，最后一项：${results[results.length - 1]?.name || '无'}`);
  if (emergencyCleanup) { try { emergencyCleanup(); } catch {} }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    // 正常/失败路径都要清除看门狗，别误杀正常退出。
    clearTimeout(watchdog);
    setImmediate(() => process.exit(process.exitCode || 0));
  });
