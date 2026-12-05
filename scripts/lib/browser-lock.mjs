// 跨仓浏览器互斥锁：只用一个本机端口做信号，不落盘（不违反"不写工作区外"）。
// 背景：番剧 / galgame / 轻小说 三仓的验收脚本各自 spawn headless Edge，单次 0.2-0.8GB；
// 三条自动化相位只差 4 分钟、单次 verify 要几分钟，边缘必然重叠，实测三并发 = 1.43GB。
// 这里让"同一时刻只有一轮验收能用浏览器"：抢不到端口就排队等待（默认最多 10 分钟）。
// 释放方式：进程退出（含 Ctrl-C / 异常）自动关闭监听端口；也可以显式 releaseBrowserLock()。
import net from 'node:net';
import { killSpawnedBrowsers } from './browser.mjs';

const LOCK_PORT = 47811;
let server = null;

function tryListen() {
  return new Promise((resolve) => {
    const s = net.createServer();
    // 只有 EADDRINUSE 才是「另一轮占用」。EACCES / Windows 排除端口段等错误
    // 继续排队只会白等满 10 分钟，最后给出误导性结论；这类错误必须立刻抛出。
    s.once('error', (err) => resolve({ server: null, code: (err && err.code) || 'UNKNOWN' }));
    s.listen(LOCK_PORT, '127.0.0.1', () => {
      s.removeAllListeners('error');
      // unref：监听端口不参与事件循环保活，脚本跑完能正常退出（端口随进程退出自动释放）。
      // 少了这一行，verify 跑完会挂在那里不退，锁永远不放，其它仓的验收排到超时。
      s.unref();
      resolve({ server: s, code: null });
    });
  });
}

export async function acquireBrowserLock({ waitMs = 600000, pollMs = 2000, label = '' } = {}) {
  if (server) return;
  const deadline = Date.now() + waitMs;
  let announced = false;
  for (;;) {
    const r = await tryListen();
    if (r.server) {
      server = r.server;
      if (announced) console.log(`[browser-lock]${label ? ' ' + label : ''} 拿到浏览器锁，继续`);
      return;
    }
    if (r.code !== 'EADDRINUSE') {
      throw new Error(`[browser-lock] 无法监听 ${LOCK_PORT}：${r.code}（不是端口占用，检查权限/端口排除范围）`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`[browser-lock] 等待浏览器锁超时（${Math.round(waitMs / 1000)}s）：另一轮验收仍在占用浏览器`);
    }
    if (!announced) {
      console.log(`[browser-lock]${label ? ' ' + label : ''} 另一轮验收正在用浏览器，排队等待…`);
      announced = true;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export function releaseBrowserLock() {
  if (!server) return;
  try { server.close(); } catch { /* 已关闭 */ }
  server = null;
}

// 进程结束即释放，避免异常路径把锁留下。
process.on('exit', releaseBrowserLock);
// Ctrl-C / SIGTERM 时不能只放锁：process.exit 会跳过各脚本 finally 里的 child.kill()，
// 端口一空出、旧浏览器还在跑，下一个仓的验收会再起一个 —— 正是这把锁要防的重叠。
// 先杀掉本次进程启动的浏览器进程树，再释放端口。
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { killSpawnedBrowsers(); } catch { /* 清理失败也要放锁 */ }
    releaseBrowserLock();
    process.exit(130);
  });
}
