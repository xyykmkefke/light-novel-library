// 命令行参数白名单：拼错的 --flag 直接报错退出，避免静默回落到默认模式
// （例如 enrich-ndl 把 --mode=dates 写成 --mod=dates，会去跑几十条无关请求）
export function assertKnownFlags(argv, allowed) {
  const unknown = argv
    .slice(2)
    .filter((a) => a.startsWith('--'))
    .map((a) => a.split('=')[0])
    .filter((flag) => !allowed.includes(flag));
  if (!unknown.length) return;
  console.error(`未知参数：${unknown.join('、')}`);
  console.error(`可用参数：${allowed.length ? allowed.join('、') : '（无）'}`);
  process.exit(2);
}