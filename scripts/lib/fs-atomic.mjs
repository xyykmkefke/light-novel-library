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
