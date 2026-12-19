// 薄包装：调用公开共享 submodule pwa-kit 的 checkCsp，消除本仓重复实现。
// 用法：node scripts/check-csp.mjs [--write]
// 规则与输出与 pwa-kit/check-csp 一致；--write 时重算并写回 index.html 的 CSP 哈希。
import path from 'node:path';
import { checkCsp } from '../.pwa-kit/check-csp.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const write = process.argv.includes('--write');
const res = await checkCsp({ root: ROOT, file: 'index.html', write });
if (res.fatal) {
  console.error('FAIL ' + res.fatal);
  process.exit(1);
}
if (res.fails.length) {
  console.error('FAIL ' + res.fails.join('；'));
  if (!write) process.exit(1);
}
if (write) {
  console.log('已写回 index.html');
} else {
  console.log(`OK 内联脚本 ${res.inlineCount} 个，CSP 哈希 ${res.cspHashes.length} 条`);
}