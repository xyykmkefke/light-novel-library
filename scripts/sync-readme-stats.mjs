// 自动把 README / HANDOVER 里「随数据刷新的统计数字」对齐到当前数据（治本：数据刷新后不再漂移）。
// 复用 check-docs 的 facts 口径；改完再跑 `node scripts/check-docs.mjs` 应通过。
// 用法：node scripts/sync-readme-stats.mjs [--dry]
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const dry = process.argv.includes('--dry');

function parseGlobal(text, name) {
  const m = text.match(new RegExp(`window\\.${name}\\s*=\\s*(\\[[\\s\\S]*?\\]|\\{[\\s\\S]*?\\});`));
  return m ? JSON.parse(m[1]) : null;
}

const coreText = await readFile(path.join(ROOT, 'data', 'light-novels.js'), 'utf8');
const core = parseGlobal(coreText, 'LN_DATA');
const meta = JSON.parse(coreText.match(/window\.LN_META\s*=\s*(\{[\s\S]*?\});/)[1]);
const extra = parseGlobal(await readFile(path.join(ROOT, 'data', 'light-novels-extra.js'), 'utf8'), 'LN_EXTRA') || {};
const volumes = parseGlobal(await readFile(path.join(ROOT, 'data', 'light-novels-volumes.js'), 'utf8'), 'LN_VOLUMES') || [];
const has = (x, key) => String((extra[String(x.i)] || {})[key] || '').trim();
let isbn = 0; let fisbn = 0; let anyIsbn = 0; let jd = 0;
core.forEach((x) => {
  const f = extra[String(x.i)] || {};
  if (f.isbn) isbn += 1; if (f.fisbn) fisbn += 1;
  if (f.isbn || f.fisbn) anyIsbn += 1; if (f.jd) jd += 1;
});
const facts = {
  core: core.length, general: meta.general,
  series: core.filter((x) => x.sv).length, singles: core.filter((x) => !x.sv).length,
  children: core.filter((x) => x.c).length, visible: core.filter((x) => !x.c && !x.gn && !x.ver).length,
  versions: meta.versions, volumes: volumes.length, volDated: volumes.filter((v) => v.d).length,
  physical: meta.physicalVolumes, story: meta.storyVolumes,
  au: core.filter((x) => has(x, 'au')).length, il: core.filter((x) => has(x, 'il')).length,
  line: core.filter((x) => has(x, 'line')).length, pub: core.filter((x) => has(x, 'pub')).length,
  d: core.filter((x) => x.d).length, cn: core.filter((x) => x.cn).length,
  isbn, fisbn, jd, anyIsbn, pct: ((anyIsbn / core.length) * 100).toFixed(1),
};
const total = facts.core + facts.volumes;
const kbOf = (n) => Math.round(n / 1024);
const mbOf = (n, d) => (n / 1024 / 1024).toFixed(d);
const packBytes = async (name) => (await readFile(path.join(ROOT, 'data', `light-novels-${name}.js`))).length;
const liteKB = kbOf(await packBytes('lite')); const restKB = kbOf(await packBytes('rest'));
const chKB = kbOf(await packBytes('ch')); const extraKB = kbOf(await packBytes('extra'));
const volumesMB = mbOf(await packBytes('volumes'), 2); const rnMB = mbOf(await packBytes('rn'), 1);
const deploy = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-deploy.mjs')], { cwd: ROOT, encoding: 'utf8' });
const dm = `${deploy.stdout || ''}${deploy.stderr || ''}`.match(/(\d+) 项排除，(\d+) 个运行时文件，(\d+) 个运行时数据包/);

let md = await readFile(path.join(ROOT, 'README.md'), 'utf8');
let ho = await readFile(path.join(ROOT, 'HANDOVER.md'), 'utf8');
const log = [];
function sub(which, re, to) {
  const src = which === 'ho' ? ho : md;
  const m = src.match(re);
  if (!m) return;
  const out = src.replace(re, to);
  if (which === 'ho') ho = out; else md = out;
  log.push(`${which}: ${m[0]} -> ${to}`);
}
const M = (re, to) => sub('md', re, to);
const H = (re, to) => sub('ho', re, to);

// README 概览句
M(/\d+ 条核心数据/g, `${facts.core} 条核心数据`);
M(/\d+ 卷懒加载/g, `${facts.volumes} 卷懒加载`);
M(/合计 \d+ 条/g, `合计 ${total} 条`);
M(/\d+ 条为仅/g, `${facts.general} 条为仅`);
// README 规模行
M(/核心 \d+ 条（轻小说 \d+ \/ 一般小说 \d+）/g, `核心 ${facts.core} 条（轻小说 ${facts.core - facts.general} / 一般小说 ${facts.general}）`);
M(/系列 \d+ \/ 单册 \d+ \/ 子卷 \d+/g, `系列 ${facts.series} / 单册 ${facts.singles} / 子卷 ${facts.children}`);
M(/默认可见 \d+ 条/g, `默认可见 ${facts.visible} 条`);
M(/重复版本 \d+ 条/g, `重复版本 ${facts.versions} 条`);
// README 卷包行
M(/卷包：\d+ 条/g, `卷包：${facts.volumes} 条`);
M(/\d+ 条带发售日/g, `${facts.volDated} 条带发售日`);
M(/展开后共 \d+ 条/g, `展开后共 ${total} 条`);
// README 统计行
M(/系列内 \d+ 册/g, `系列内 ${facts.physical} 册`);
M(/\d+ 故事卷/g, `${facts.story} 故事卷`);
// README 字段行（ISBN 相关一次性整段替换，避免与「系列首卷 ISBN」互相顶替）
M(/作者 \d+ 条/g, `作者 ${facts.au} 条`);
M(/插图 \d+ 条/g, `插图 ${facts.il} 条`);
M(/书系 \d+ 条/g, `书系 ${facts.line} 条`);
M(/出版社 \d+ 条/g, `出版社 ${facts.pub} 条`);
M(/发售日 \d+ 条/g, `发售日 ${facts.d} 条`);
M(/中文名 \d+ 条、ISBN \d+ 条、系列首卷 ISBN \d+ 条/g,
  `中文名 ${facts.cn} 条、ISBN ${facts.isbn} 条、系列首卷 ISBN ${facts.fisbn} 条`);
M(/日文版发售日 \d+ 条/g, `日文版发售日 ${facts.jd} 条`);
M(/任一 ISBN 覆盖 \d+ 条，[\d.]+%/g, `任一 ISBN 覆盖 ${facts.anyIsbn} 条，${facts.pct}%`);
// README 文件行：仅在该行内替换、按包名锚定、用回调（避免 $1 与数字粘连），并以全角 ）界定
md = md.replace(/^- 文件：.*$/m, (line) => {
  const out = line
    .replace(/(light-novels-lite\.js`[^）]*?约 )\d+( KB)/, (m, a, c) => a + liteKB + c)
    .replace(/(light-novels-rest\.js`[^）]*?约 )\d+( KB)/, (m, a, c) => a + restKB + c)
    .replace(/(light-novels-ch\.js`[^）]*?约 )\d+( KB)/, (m, a, c) => a + chKB + c)
    .replace(/(light-novels-extra\.js`[^）]*?约 )\d+( KB)/, (m, a, c) => a + extraKB + c)
    .replace(/(light-novels-volumes\.js`[^）]*?约 )[\d.]+( MB)/, (m, a, c) => a + volumesMB + c)
    .replace(/(light-novels-rn\.js`[^）]*?约 )[\d.]+( MB)/, (m, a, c) => a + rnMB + c);
  if (out !== line) log.push('README 文件行包体积已同步');
  return out;
});
// README audit-search 全库条数
M(/全库 \d+ 条/g, `全库 ${facts.core} 条`);
// HANDOVER §10.1 部署边界两处
if (dm) {
  const [, ex, rt, pk] = dm;
  H(/\d+ 项排除 \/ \d+ 个运行时文件 \/ \d+ 个运行时数据包/g, `${ex} 项排除 / ${rt} 个运行时文件 / ${pk} 个运行时数据包`);
  H(/校验 \d+ 项排除、\d+ 个运行时文件（其中 \d+ 个数据包）/g, `校验 ${ex} 项排除、${rt} 个运行时文件（其中 ${pk} 个数据包）`);
}

console.log(`\n[${dry ? 'DRY' : 'SYNC'}] 共拟修改 ${log.length} 处：`);
log.forEach((l) => console.log('  ' + l));
if (!dry) {
  await writeFile(path.join(ROOT, 'README.md'), md);
  await writeFile(path.join(ROOT, 'HANDOVER.md'), ho);
  console.log('已写回 README.md / HANDOVER.md');
}