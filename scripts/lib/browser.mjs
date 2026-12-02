// 验收/测量脚本共用的浏览器启动与端口工具。
//
// 三个脚本（verify、check-shards、audit-search、measure-first-screen）此前各写一份启动代码，
// 已经漂移过两次：缺 --disable-extensions（Edge 内置扩展会抛假错误）、缺端口兜底（端口被占时
// 卡在等 listening 的 Promise 上）。这里把「启动参数」「端口顺延」「CDP 探测」收成一份，
// 新脚本直接引用，不再复制。
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// 浏览器 profile 一律落在项目内 .loop/tmp，不再写系统临时目录。
// 以前每个脚本用 os.tmpdir()：一次验收就在 %TEMP% 留几十 MB，脚本被 Ctrl-C 或
// taskkill 掐断时还会永久留下；.loop 已 gitignore，profile 跟项目走、跟项目删。
export function profileDir(name) {
  const parent = path.join(ROOT, '.loop', 'tmp');
  mkdirSync(parent, { recursive: true });
  return path.join(parent, name);
}

// Edge 在 Windows 上即使全新 profile 也会加载内置组件扩展，其 content script 会抛
// 「listener indicated an asynchronous response … message channel closed」，被误判成页面缺陷。
export const BROWSER_ARGS = [
  '--headless=new',
  '--disable-gpu',
  '--hide-scrollbars',
  '--no-first-run',
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
];

export function browserArgs({ cdpPort, profile, url, windowSize = '1440,1100' }) {
  return [
    ...BROWSER_ARGS,
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    `--window-size=${windowSize}`,
    url,
  ];
}

export function launchBrowser(exe, options) {
  return spawn(exe, browserArgs(options), { stdio: 'ignore' });
}

// 静态服务：基线端口被占就向后顺延，端口不进页面（页面走相对路径），换端口不影响断言
export async function listenWithFallback(server, basePort, setPort = () => {}, span = 12) {
  for (let i = 0; i < span; i += 1) {
    const port = basePort + i;
    const ok = await new Promise((resolve) => {
      const onErr = (e) => { server.removeListener('listening', onOk); resolve(e.code !== 'EADDRINUSE'); };
      const onOk = () => { server.removeListener('error', onErr); resolve(true); };
      server.once('error', onErr);
      server.once('listening', onOk);
      server.listen(port, '127.0.0.1');
    });
    if (ok && server.listening) { setPort(port); return port; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`端口 ${basePort}~${basePort + span - 1} 都被占用，无法启动静态服务`);
}

// CDP 端口：浏览器绑定失败时只会静默退出，表现为「无法连接调试端口」，先探一个空闲的
export async function pickFreePort(base, span = 12) {
  for (let i = 0; i < span; i += 1) {
    const port = base + i;
    const free = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.once('listening', () => probe.close(() => resolve(true)));
      probe.listen(port, '127.0.0.1');
    });
    if (free) return port;
  }
  throw new Error(`CDP 端口 ${base}~${base + span - 1} 都被占用`);
}