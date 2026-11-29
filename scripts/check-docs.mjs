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

const problems = [];
const expect = (label, ok, detail) => { if (!ok) problems.push(`${label}：${detail}`); };
const hasText = (text, s) => text.includes(s);

expect('README 核心条数', hasText(readme, `${facts.core} 条核心数据`), `应含「${facts.core} 条核心数据」`);
expect('README 一般小说', hasText(readme, `${facts.general} 条为仅`), `应含「${facts.general} 条为仅」`);
expect('README 卷包数', hasText(readme, `${facts.volumes} 卷懒加载`), `应含「${facts.volumes} 卷懒加载」`);
expect('README 合计', hasText(readme, `${facts.core + facts.volumes} 条`), `应含「${facts.core + facts.volumes} 条」`);
expect('README 系列/单册/子卷',
  hasText(readme, `${facts.series} / 单册 ${facts.singles} / 子卷 ${facts.children}`),
  `应为 ${facts.series} / ${facts.singles} / ${facts.children}`);
expect('README 默认可见', hasText(readme, `默认可见 ${facts.visible}`), `应为 ${facts.visible}`);
expect('README 重复版本', hasText(readme, `重复版本 ${facts.versions}`), `应为 ${facts.versions}`);
expect('README 册 / 故事卷',
  hasText(readme, `${facts.physical} 册`) && hasText(readme, `${facts.story} 故事卷`),
  `应为 ${facts.physical} / ${facts.story}`);
expect('README 卷包带发售日', hasText(readme, `${facts.volDated} 条带发售日`), `应为 ${facts.volDated}`);
expect('README 字段覆盖',
  hasText(readme, `作者 ${facts.au} 条`) && hasText(readme, `插图 ${facts.il} 条`) &&
  hasText(readme, `书系 ${facts.line} 条`) && hasText(readme, `出版社 ${facts.pub} 条`) &&
  hasText(readme, `发售日 ${facts.d} 条`) && hasText(readme, `中文名 ${facts.cn} 条`),
  `应为 作者${facts.au}/插图${facts.il}/书系${facts.line}/出版社${facts.pub}/发售日${facts.d}/中文名${facts.cn}`);
expect('README ISBN',
  hasText(readme, `ISBN ${facts.isbn} 条`) && hasText(readme, `系列首卷 ISBN ${facts.fisbn} 条`) &&
  hasText(readme, `任一 ISBN 覆盖 ${facts.anyIsbn} 条，${facts.pct}%`),
  `应为 ${facts.isbn} / ${facts.fisbn} / ${facts.anyIsbn}（${facts.pct}%）`);
expect('README 日文版发售日', hasText(readme, `日文版发售日 ${facts.jd} 条`), `应为 ${facts.jd}`);
expect('README SW 缓存名', hasText(readme, swName), `应含 ${swName}`);
expect('HANDOVER 状态行版本', hasText(handover, `**v${pkg.version} 完成**`), `应含 v${pkg.version}`);
expect('HANDOVER SW 缓存名', hasText(handover, swName), `应含 ${swName}`);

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

// §9.x 标题的日期没有门禁时整片写错了一整天（§9.93–9.100 都写 2026-11-30，
// 而对应提交全在 11-29），后来每轮都得重新推理一遍「今天到底是哪天」。
// 硬线只有一条：章节日期不得晚于 HEAD 提交日期。历史日期写早了不管，
// 只有「未来日期」这种笔误当场红。
// 必须用 iso-strict 取「作者本地日期」：--date=short 会按**运行机器的时区**渲染，
// CI 是 UTC，于是 00:05 +0800 的提交在那边算成前一天，凡是当天第一条提交都会被误判
// （2026-11-30 本仓库自己的 §9.118 就这么被拦下过一次）。
const headDate = ((spawnSync('git', ['log', '-1', '--format=%ad', '--date=iso-strict'], {
  cwd: ROOT,
  encoding: 'utf8',
}).stdout || '').trim() || '').slice(0, 10);
if (/^\d{4}-\d{2}-\d{2}$/.test(headDate)) {
  const dated = [...handover.matchAll(/^## 9\.(\d+) .*?（(\d{4}-\d{2}-\d{2})/gm)];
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