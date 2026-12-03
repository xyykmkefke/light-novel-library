// 抓取脚本共用的落盘助手。
//
// 为什么需要：这些脚本的缓存都按「文件存在就跳过」续跑。writeFile 不是原子的，
// 中途被 Ctrl-C / 崩溃 / 磁盘写满时会留下半截 JSON，而 exists() 只看得见文件名，
// 那个系列会被永久当成「已完成」，之后再也不会重抓（也没有任何告警）。
// 先写同目录临时文件再 rename，中断时原文件要么还是旧的、要么是完整的新文件。
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';

export async function writeFileAtomic(file, text, encoding = 'utf8') {
  // 临时文件必须和目标同目录（同一文件系统），否则 rename 可能跨盘失败。
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, text, encoding);
    await rename(tmp, file);
  } catch (err) {
    try { await unlink(tmp); } catch { /* 临时文件可能根本没建出来 */ }
    throw err;
  }
}

// 缓存是否可复用：文件存在还不够，内容必须能解析成 JSON。
// 截断/损坏的缓存按「缺失」处理，让调用方重新抓取并覆盖。
export async function hasValidJson(file) {
  try {
    JSON.parse(await readFile(file, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

// 读 JSON 账本（补齐候选/已查清单）。
// 文件不存在按首次运行返回 fallback；但「能读到、解析不了」不能同样静默当成首次 ——
// 那样下一次落盘就把坏文件连同一整轮候选一起覆盖，历史进度永久丢失且无任何提示。
// 解析失败时先把坏文件改名保留，再按 fallback 继续，并在 stderr 说明。
export async function readJsonLedger(file, fallback = null) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const keep = `${file}.corrupt-${Date.now()}`;
    console.error(`[ledger] ${file} 解析失败（${err.message}），原文件另存为 ${keep}`);
    try { await rename(file, keep); } catch { /* 另存失败也不阻断本轮 */ }
    return fallback;
  }
}
