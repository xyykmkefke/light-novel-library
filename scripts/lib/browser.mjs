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
import { spawn, spawnSync } from 'node:child_process';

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
  const child = spawn(exe, browserArgs(options), { stdio: 'ignore' });
  spawned.push({ child, profile: options && options.profile });
  // 不要在这里移除记录：Edge launcher 拉起真正的 browser 后自身先退出，此时
  // spawned 一空，Ctrl-C 的 killSpawnedBrowsers 就杀不到那个仍在运行的浏览器。
  // 记录随进程结束一起消失，单次脚本启动的浏览器数量本来就很少。
  return child;
}

// 本次进程启动过的浏览器。用于异常/信号退出时补杀 —— 否则端口锁释放了、
// 0.2–0.8GB 的浏览器还在跑，同一时刻又起一个，正是锁要防的重叠。
const spawned = [];

// 杀掉浏览器进程树。
//
// 不能只 taskkill /PID child.pid /T：Edge 首次用新的 --user-data-dir 启动时，
// spawn 出来的可能只是 launcher，它拉起真正的 browser 后自己就退了；pid 一失效，
// /T 展开不到任何子进程（taskkill 仍可能返回 0，看起来像处理过了）。
// 兜底按「命令行里含本轮 profile 目录名」匹配进程，不依赖父子关系与 pid 是否还活着。
export function killBrowserTree(child, profileDir) {
  if (process.platform !== 'win32') {
    try { child?.kill(); } catch {}
    return;
  }
  if (child && child.pid) {
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
  if (!profileDir) return;
  // 用目录名而非完整路径：profile 目录名带 pid + 时间戳，本身唯一且不含反斜杠；
  // 拼完整路径时 `\` 在 PowerShell -like 里是字面量，替换成 `\\` 反而永远匹配不到。
  const tag = path.basename(profileDir);
  const ps = [
    // 不按进程名过滤：CHROME_PATH 指向 Chrome 时不叫 msedge.exe，写死名字会漏杀；
    // 但必须以 Get-CimInstance 开头 —— 上一轮只删了过滤条件、把这条也一起删了，
    // 命令以空管道开头，PowerShell 直接报「不允许使用空管道元素」并退出 1。
    'Get-CimInstance Win32_Process',
    // 排除 PowerShell 自己：它的命令行也含 tag，否则 Stop-Process 会把自己也杀掉（exit -1）。
    `| Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${tag}*' }`,
    '| ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }',
  ].join(' ');
  try {
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' });
    if (r && r.status !== 0) console.warn('[browser] PowerShell 清理失败（status ' + r.status + '）');
  } catch {}
}

export function killSpawnedBrowsers() {
  const list = spawned.splice(0, spawned.length);
  list.forEach(({ child, profile }) => killBrowserTree(child, profile));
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