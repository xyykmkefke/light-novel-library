// 文档数字对账：README / HANDOVER 里写的规模、字段覆盖、版本，必须与当前数据一致
// 用法：node scripts/check-docs.mjs
// 只读；数据刷新后先跑它，按提示改文档，避免出现「页码写 5377、数据已经 5388」这类漂移
import { readFile } from 'node:fs/promises';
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

if (problems.length) {
  console.error('文档数字与数据不一致：');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`文档数字核对通过：核心 ${facts.core} / 卷包 ${facts.volumes} / 字段与 ISBN 覆盖、v${pkg.version}、${swName} 均一致`);