// 文档数字对账：README / HANDOVER 里写的规模、字段覆盖、版本，必须与当前数据一致
// 用法：node scripts/check-docs.mjs
// 只读；数据刷新后先跑它，按提示改文档，避免出现「页码写 5377、数据已经 5388」这类漂移
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function parseGlobal(text, name, re) {
  const m = text.match(re || new RegExp(`window\\.${name}\\s*=\\s*(\\[[\\s\\S]*?\\]|\\{[\\s\\S]*?\\});`));
  return m ? JSON.parse(m[1]) : null;
}

const coreText = await readFile(path.join(ROOT, 'data', 'light-novels.js'), 'utf8');
const core = parseGlobal(coreText, 'LN_DATA');
const meta = JSON.parse(coreText.match(/window\.LN_META\s*=\s*(\{[\s\S]*?\});/)[1]);
const extra = parseGlobal(await readFile(path.join(ROOT, 'data', 'light-novels-extra.js'), 'utf8'), 'LN_EXTRA') || {};
const volumes = parseGlobal(await readFile(path.join(ROOT, 'data', 'light-novels-volumes.js'), 'utf8'), 'LN_VOLUMES') || [];

const has = (x, key) => String((extra[String(x.i)] || {})[key] || '').trim();
let isbn = 0;
let fisbn = 0;
let anyIsbn = 0;
let jd = 0;
core.forEach((x) => {
  const f = extra[String(x.i)] || {};
  if (f.isbn) isbn += 1;
  if (f.fisbn) fisbn += 1;
  if (f.isbn || f.fisbn) anyIsbn += 1;
  if (f.jd) jd += 1;
});

const facts = {
  core: core.length,
  general: meta.general,
  series: core.filter((x) => x.sv).length,
  singles: core.filter((x) => !x.sv).length,
  children: core.filter((x) => x.c).length,
  visible: core.filter((x) => !x.c && !x.gn && !x.ver).length,
  versions: meta.versions,
  volumes: volumes.length,
  volDated: volumes.filter((v) => v.d).length,
  physical: meta.physicalVolumes,
  story: meta.storyVolumes,
  au: core.filter((x) => has(x, 'au')).length,
  il: core.filter((x) => has(x, 'il')).length,
  line: core.filter((x) => has(x, 'line')).length,
  pub: core.filter((x) => has(x, 'pub')).length,
  d: core.filter((x) => x.d).length,
  cn: core.filter((x) => x.cn).length,
  isbn,
  fisbn,
  jd,
  anyIsbn,
  pct: ((anyIsbn / core.length) * 100).toFixed(1),
};

const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
const handover = await readFile(path.join(ROOT, 'HANDOVER.md'), 'utf8');
const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
const sw = await readFile(path.join(ROOT, 'sw.js'), 'utf8');
const swName = (sw.match(/yuc-ln-shell-v\d+/) || [''])[0];
const manifest = JSON.parse(await readFile(path.join(ROOT, 'manifest.webmanifest'), 'utf8'));
const lock = JSON.parse(await readFile(path.join(ROOT, 'package-lock.json'), 'utf8'));
const page = await readFile(path.join(ROOT, 'index.html'), 'utf8');

const problems = [];
const expect = (label, ok, detail) => { if (!ok) problems.push(`${label}：${detail}`); };
const hasText = (text, s) => text.includes(s);
// swName 取不到时是空串，而 hasText(x, '') 恒为 true —— 下面两条缓存名断言会
// 全部空过，末尾仍打印「均一致」。先单独守一次格式。
expect('sw.js CACHE 名称格式', swName !== '', 'sw.js 未找到 yuc-ln-shell-vN');

const readmeScale = readme.split('\n').find((l) => l.startsWith('- 规模：')) || '';
const readmeVols = readme.split('\n').find((l) => l.startsWith('- 卷包：')) || '';
const readmeStats = readme.split('\n').find((l) => l.startsWith('- 统计：')) || '';
const readmeFields = readme.split('\n').find((l) => l.startsWith('- 字段：')) || '';
expect('README 核心条数', hasText(readme, `${facts.core} 条核心数据`), `应含「${facts.core} 条核心数据」`);
expect('README 一般小说', hasText(readme, `${facts.general} 条为仅`), `应含「${facts.general} 条为仅」`);
expect('README 卷包数', hasText(readme, `${facts.volumes} 卷懒加载`), `应含「${facts.volumes} 卷懒加载」`);
// 断言限定到具体条目行：同一数字在 changelog 里也出现，全文 includes 会互相顶替
expect('README 合计', hasText(readmeVols, `展开后共 ${facts.core + facts.volumes} 条`), `卷包行应含「展开后共 ${facts.core + facts.volumes} 条」`);
expect('README 系列/单册/子卷',
  hasText(readmeScale, `${facts.series} / 单册 ${facts.singles} / 子卷 ${facts.children}`),
  `应为 ${facts.series} / ${facts.singles} / ${facts.children}`);
expect('README 默认可见', hasText(readmeScale, `默认可见 ${facts.visible}`), `规模行应为 ${facts.visible}`);
expect('README 重复版本', hasText(readmeScale, `重复版本 ${facts.versions}`), `规模行应为 ${facts.versions}`);
expect('README 册 / 故事卷',
  hasText(readmeStats, `${facts.physical} 册`) && hasText(readmeStats, `${facts.story} 故事卷`),
  `应为 ${facts.physical} / ${facts.story}`);
expect('README 卷包带发售日', hasText(readmeVols, `${facts.volDated} 条带发售日`), `卷包行应为 ${facts.volDated}`);
expect('README 字段覆盖',
  hasText(readmeFields, `作者 ${facts.au} 条`) && hasText(readmeFields, `插图 ${facts.il} 条`) &&
  hasText(readmeFields, `书系 ${facts.line} 条`) && hasText(readmeFields, `出版社 ${facts.pub} 条`) &&
  hasText(readmeFields, `发售日 ${facts.d} 条`) && hasText(readmeFields, `中文名 ${facts.cn} 条`),
  `应为 作者${facts.au}/插图${facts.il}/书系${facts.line}/出版社${facts.pub}/发售日${facts.d}/中文名${facts.cn}`);
expect('README ISBN',
  hasText(readmeFields, `ISBN ${facts.isbn} 条`) && hasText(readmeFields, `系列首卷 ISBN ${facts.fisbn} 条`) &&
  hasText(readmeFields, `任一 ISBN 覆盖 ${facts.anyIsbn} 条，${facts.pct}%`),
  `应为 ${facts.isbn} / ${facts.fisbn} / ${facts.anyIsbn}（${facts.pct}%）`);
expect('README 日文版发售日', hasText(readmeFields, `日文版发售日 ${facts.jd} 条`), `字段行应为 ${facts.jd}`);
expect('README SW 缓存名', hasText(readme, swName), `应含 ${swName}`);
expect('HANDOVER 状态行版本', hasText(handover, `**v${pkg.version} 完成**`), `应含 v${pkg.version}`);
expect('HANDOVER SW 缓存名', hasText(handover, swName), `应含 ${swName}`);

// 发版清单第 1 条「版本五处」此前全靠每轮人工 grep：package.json、package-lock（root 与
// packages[""] 两处）、manifest.webmanifest、index.html 的 meta 与页脚。历史事故是 meta
// 停在 1.0.0（HANDOVER 第 469 行），而且这五处分屬四种语言/格式，改漏一处不会报错，
// 只会让浏览器装到「版本号说旧、缓存名是新」的壳。这里一次性对账，任何一处不同步直接红。
const pageMeta = (page.match(/<meta\s+name="version"\s+content="([^"]+)"/) || [])[1];
const pageFooter = (page.match(/title="项目版本">\s*v?([\d.]+)\s*</) || [])[1];
const lockRoot = lock.version;
const lockPkg = lock.packages && lock.packages[''] && lock.packages[''].version;
const versionPlaces = [
  ['package-lock.json root', lockRoot],
  ['package-lock.json packages[""]', lockPkg],
  ['manifest.webmanifest', manifest.version],
  ['index.html meta', pageMeta],
  ['index.html 页脚', pageFooter],
];
for (const [where, got] of versionPlaces) {
  expect(`版本一致（${where}）`, got === pkg.version, `${got == null ? '未取到' : got}，package.json 是 ${pkg.version}`);
}
expect('README 状态行版本', hasText(readme, `v${pkg.version} 已完成`), `应含「v${pkg.version} 已完成」`);

// 运行时包体积（README「文件」行）：raw 大小精确断言；gzip 受 zlib 版本影响，不做硬断言
const packBytes = async (name) =>
  (await readFile(path.join(ROOT, 'data', `light-novels-${name}.js`))).length;
const kbOf = (n) => Math.round(n / 1024);
const mbOf = (n, digits) => (n / 1024 / 1024).toFixed(digits);
const liteKB = kbOf(await packBytes('lite'));
const restKB = kbOf(await packBytes('rest'));
const chKB = kbOf(await packBytes('ch'));
const extraKB = kbOf(await packBytes('extra'));
const volumesMB = mbOf(await packBytes('volumes'), 2);
const rnMB = mbOf(await packBytes('rn'), 1);
expect('README 包体积 lite', hasText(readme, `约 ${liteKB} KB`), `应为 ${liteKB} KB`);
expect('README 包体积 rest', hasText(readme, `约 ${restKB} KB`), `应为 ${restKB} KB`);
expect('README 包体积 ch', hasText(readme, `约 ${chKB} KB`), `应为 ${chKB} KB`);
expect('README 包体积 extra', hasText(readme, `约 ${extraKB} KB`), `应为 ${extraKB} KB`);
expect('README 包体积 volumes', hasText(readme, `约 ${volumesMB} MB`), `应为 ${volumesMB} MB`);
expect('README 包体积 rn', hasText(readme, `约 ${rnMB} MB`), `应为 ${rnMB} MB`);

// 部署边界的三项计数也写在 HANDOVER §10.1，以前没人对账：第 3 条一度停在
// 「21 项排除」，而实际已是 22（2026-11-29 实见）。直接拿 check-deploy 的汇总行
// 做单一来源，不把 _config.yml 的解析逻辑再抄一份到这里。
const deploy = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-deploy.mjs')], {
  cwd: ROOT,
  encoding: 'utf8',
});
const deployOut = `${deploy.stdout || ''}${deploy.stderr || ''}`;
const dm = deployOut.match(/(\d+) 项排除，(\d+) 个运行时文件，(\d+) 个运行时数据包/);
expect('check-deploy 汇总行', deploy.status === 0 && !!dm,
  `未通过或未取到汇总行：${deployOut.trim().slice(-160)}`);
if (dm) {
  const [, ex, rt, pk] = dm;
  expect('HANDOVER §10.1 部署边界（第 3 条）',
    hasText(handover, `${ex} 项排除 / ${rt} 个运行时文件 / ${pk} 个运行时数据包`),
    `应含「${ex} 项排除 / ${rt} 个运行时文件 / ${pk} 个运行时数据包」`);
  expect('HANDOVER §10.1 部署边界（第 9 条）',
    hasText(handover, `校验 ${ex} 项排除、${rt} 个运行时文件（其中 ${pk} 个数据包）`),
    `应含「校验 ${ex} 项排除、${rt} 个运行时文件（其中 ${pk} 个数据包）」`);
}

// 验收项数散在六处手写：README 状态行、README 脚本表的三条命令注释、HANDOVER 第 4 行、
// §10.1 第 3 条、§11 交接提示词。历史上每加一条断言都要四处改（HANDOVER 里 278→293
// 的待办反复写「四处统一」），但 README 脚本表从来没人对账——2026-12-01 实见它停在
// 「verify（265 项）/ check-shards（27 项）/ 全库 5076 条」，与状态行的 293/28/5388
// 差了整整一轮数据刷新，而 check-docs 一直是绿的。
//
// 这里只对账「这些位置彼此一致」：真实项数以跑一遍 verify / check-shards / audit-search
// 的输出为准，但那三个都要拉起浏览器，不适合塞进本脚本。全库条数有离线真值（核心 LN_DATA），
// 所以那一条查的是事实而不是一致性。
const one = (text, re) => {
  const m = text.match(re);
  return m ? Number(m[1]) : null;
};
const pair = (text, re) => {
  const m = text.match(re);
  return m ? [Number(m[1]), Number(m[2])] : null;
};
const cmdLine = (name) => (readme.match(new RegExp(`npm run ${name}\\s[^\\n]*`)) || [''])[0];
const readmeStatus = readme.split('\n').find((l) => l.startsWith('状态：')) || '';
const h4 = handover.split('\n').slice(0, 8).join('\n');
const s101 = (handover.match(/## 10\.1[\s\S]*?(?=\n## 1[12]\.)/) || [''])[0];
const s11 = (handover.match(/\n## 11\.[\s\S]*/) || [''])[0];

const countRows = [];
const addCount = (where, name, got) => {
  const value = Array.isArray(got) ? got[0] : got;
  const total = Array.isArray(got) ? got[1] : got;
  countRows.push({ where, name, value, total });
};
addCount('README 状态行', 'verify', one(readmeStatus, /自动化验收\s*(\d+)\s*项/));
addCount('README 状态行', 'check-shards', one(readmeStatus, /分片失败回归\s*(\d+)\s*项/));
addCount('README 状态行', 'audit-search', one(readmeStatus, /全量搜索审计\s*(\d+)\s*项/));
addCount('README 脚本表 verify', 'verify', one(cmdLine('verify'), /（(\d+)\s*项）/));
addCount('README 脚本表 check-shards', 'check-shards', one(cmdLine('check-shards'), /（(\d+)\s*项/));
addCount('README 脚本表 audit-search', 'audit-search', one(cmdLine('audit-search'), /逐条验\s*(\d+)\s*项/));
addCount('README 脚本表 test-merge', 'test-merge', one(cmdLine('test-merge'), /（(\d+)\s*项）/));
addCount('HANDOVER 第 4 行', 'verify', pair(h4, /自动化验收\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER 第 4 行', 'check-shards', pair(h4, /分片失败回归\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER 第 4 行', 'audit-search', pair(h4, /全量搜索审计\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER §10.1', 'verify', pair(s101, /`verify`\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER §10.1', 'check-shards', pair(s101, /`check-shards`\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER §10.1', 'audit-search', pair(s101, /`audit-search`\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER §10.1', 'test-merge', pair(s101, /`test-merge`\s*(\d+)\s*\/\s*(\d+)/));
addCount('HANDOVER §11', 'verify', one(s11, /`verify`（(\d+)\s*项）/));
addCount('HANDOVER §11', 'check-shards', one(s11, /`check-shards`（(\d+)\s*项）/));
addCount('HANDOVER §11', 'audit-search', one(s11, /`audit-search`（(\d+)\s*项）/));

for (const name of ['verify', 'check-shards', 'audit-search', 'test-merge']) {
  const group = countRows.filter((r) => r.name === name);
  const broken = group.filter((r) => r.value == null || r.total == null || r.value !== r.total);
  const distinct = [...new Set(group.map((r) => r.value))];
  expect(`验收项数（${name}）各处一致`, broken.length === 0 && distinct.length === 1,
    group.map((r) => `${r.where}=${r.value == null ? '未取到' : `${r.value}/${r.total}`}`).join('；'));
}
const auditCore = one(cmdLine('audit-search'), /全库\s*(\d+)\s*条/);
expect('README audit-search 全库条数', auditCore === facts.core,
  `${auditCore == null ? '未取到' : auditCore}，应为核心 ${facts.core}`);

// §9.x 标题的日期没有门禁时整片写错了一整天（§9.93–9.100 都写 2026-11-30，
// 而对应提交全在 11-29），后来每轮都得重新推理一遍「今天到底是哪天」。
// 硬线只有一条：章节日期不得晚于 HEAD 提交日期。历史日期写早了不管，
// 只有「未来日期」这种笔误当场红。
const headDate = (spawnSync('git', ['log', '-1', '--format=%ad', '--date=short'], {
  cwd: ROOT,
  encoding: 'utf8',
}).stdout || '').trim();
// 拿不到日期时以前整段静默跳过、仍打印通过；这里先单独记账
expect('git HEAD 日期可取', /^\d{4}-\d{2}-\d{2}$/.test(headDate),
  `git log 未返回 YYYY-MM-DD：${JSON.stringify(headDate)}`);
if (/^\d{4}-\d{2}-\d{2}$/.test(headDate)) {
  const dated = [...handover.matchAll(/^## 9\.(\d+) .*?[（(](\d{4}-\d{2}-\d{2})/gm)];
  const future = dated.filter((m) => m[2] > headDate);
  expect('HANDOVER §9.x 标题日期不晚于 HEAD 提交日', future.length === 0,
    `${future.slice(0, 3).map((m) => `9.${m[1]} 写 ${m[2]}`).join('、')}${future.length > 3 ? ` 等 ${future.length} 处` : ''}，HEAD 是 ${headDate}`);
}

if (problems.length) {
  console.error('文档数字与数据不一致：');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`文档数字核对通过：核心 ${facts.core} / 卷包 ${facts.volumes} / 字段与 ISBN 覆盖、v${pkg.version}、${swName} 均一致`);