// 命令行参数白名单：拼错的 --flag 直接报错退出，避免静默回落到默认模式
// （例如 enrich-ndl 把 --mode=dates 写成 --mod=dates，会去跑几十条无关请求）。
//
// valueFlags 必须显式列出「要带 =值」的参数：
//   - 布尔参数写成 --dry=true / --refresh=false 一律报错（以前只比 = 左侧，
//     值被丢掉后脚本按「没传」继续跑，反而更危险）
//   - 取值参数写成 --limit 100（空格分隔）也报错，因为现有脚本只认 --limit=100
export function assertKnownFlags(argv, allowed, valueFlags = []) {
  const unknown = [];
  const bad = [];
  for (const a of argv.slice(2)) {
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    const flag = eq >= 0 ? a.slice(0, eq) : a;
    if (!allowed.includes(flag)) {
      if (!unknown.includes(flag)) unknown.push(flag);
      continue;
    }
    const needsValue = valueFlags.includes(flag);
    if (needsValue && eq < 0) bad.push(`${flag} 需要 ${flag}=<值>`);
    else if (!needsValue && eq >= 0) bad.push(`${flag} 不接受值（写成 ${flag} 即可）`);
    else if (needsValue && eq === a.length - 1) bad.push(`${flag} 缺少值`);
  }
  if (!unknown.length && !bad.length) return;
  if (unknown.length) console.error(`未知参数：${unknown.join('、')}`);
  if (bad.length) console.error(`参数写法错误：${bad.join('；')}`);
  console.error(`可用参数：${allowed.length ? allowed.join('、') : '（无）'}`);
  process.exit(2);
}
