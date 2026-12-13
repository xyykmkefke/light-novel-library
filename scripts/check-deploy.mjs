// 部署边界校验：只允许运行时文件进入 Pages，构建输入与开发文件必须排除
// 只读检查，供 CI 与本地 npm run check-deploy 使用
import { access, readdir, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const FULL_CORE = 'data/light-novels.js';

// 必须出现在 _config.yml exclude 中的非运行时路径
const DEPLOY_EXCLUDES = [
  'BUG-加载期搜索假无结果.md',
  'data/*.tmp-*',
  'data/*.corrupt-*',
  'node_modules',
  'scripts',
  'reports',
  'screenshots',
  'data/build',
  FULL_CORE,
  'data/bgm-detail-fills.json',
  'data/manual-relations.json',
  'data/ranobedb-cn.json',
  'data/ranobedb-cn-blocklist.json',
  'data/ranobedb-volume-fixes.json',
  'data/ranobedb-counts.json',
  'data/volume-fills.json',
  'data/cn-fills.json',
  'data/ndl-date-fills.json',
  '.github',
  '.automation',
  '.gitattributes',
  'package.json',
  'package-lock.json',
  'README.md',
  'HANDOVER.md',
  'LICENSE',
];

const FONT_FILES = [
  'fonts/noto-serif-sc-400.css',
  ...(await readdir(path.join(ROOT, 'fonts', 'files'))).sort().map((f) => `fonts/files/${f}`),
];

// 站点运行必需的文件；任何一个被 exclude 都视为错误
const RUNTIME_FILES = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  'icon.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'data/light-novels-lite.js',
  'data/light-novels-rest.js',
  'data/light-novels-extra.js',
  'data/light-novels-ch.js',
  'data/light-novels-volumes.js',
  'data/light-novels-rn.js',
  'data/light-novels-pyf.js',
  'data/light-novels-rpy.js',
  'data/light-novels-au.js',
  'vendor/opencc-t2cn.js',
  ...FONT_FILES,
];

const problems = [];
const read = (file) => readFile(path.join(ROOT, file), 'utf8');

function parseExcludes(config) {
  const block = config.split(/^exclude:\s*$/m)[1] || '';
  const set = new Set();
  for (const line of block.split('\n')) {
    if (!line.trim()) continue;
    const item = line.match(/^\s+-\s*(.+?)\s*$/);
    if (item) {
      set.add(item[1].replace(/^['"]|['"]$/g, '').trim());
    } else if (!line.startsWith(' ')) {
      break;
    }
  }
  return set;
}

const excludes = parseExcludes(await read('_config.yml').catch(() => ''));
for (const entry of DEPLOY_EXCLUDES) {
  if (!excludes.has(entry)) problems.push(`_config.yml 未排除 ${entry}`);
}

const isExcluded = (file) => [...excludes].some((entry) => {
  const clean = entry.replace(/\/+$/, '');
  return file === clean || file.startsWith(`${clean}/`);
});

for (const file of RUNTIME_FILES) {
  try {
    await access(path.join(ROOT, file));
  } catch {
    problems.push(`缺少运行时文件 ${file}`);
  }
  if (isExcluded(file)) problems.push(`运行时文件被误排除：${file}`);
}

const index = await read('index.html');
const sw = await read('sw.js');
const runtimeRefs = new Set(
  // 分片名可能带数字（light-novels-ch2.js 之类）；原来只写 [a-z]+，带数字的名字
  // 直接漏出扫描范围，后面的「存在/排除」检查也就看不到它。
  [...`${index}\n${sw}`.matchAll(/(?:data\/light-novels-[a-z0-9_-]+\.js|vendor\/[a-z0-9-]+\.js)/g)].map((m) => m[0]),
);

if (`${index}\n${sw}`.includes(FULL_CORE)) {
  problems.push(`${FULL_CORE} 不应被页面或 SW 引用`);
}

// SW 预缓存分类：除了明确按需加载的分片，所有运行时文件都必须进 SHELL。
// 新增一个运行时文件却忘了加进 SHELL，离线首次打开就会缺它；只靠人工比对发现不了。
const LAZY_RUNTIME = new Set([
  'data/light-novels-rest.js',
  'data/light-novels-volumes.js',
  'data/light-novels-rn.js',
  'data/light-novels-au.js',
  'data/light-novels-pyf.js',
  'data/light-novels-rpy.js',
  ...FONT_FILES,
]);
const shellMatch = sw.match(/var SHELL = \[([\s\S]*?)\];/);
const shell = new Set(
  (shellMatch ? shellMatch[1] : '')
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean),
);
if (!shellMatch) problems.push('sw.js 未找到 SHELL 列表');
for (const file of RUNTIME_FILES) {
  if (file === 'sw.js') continue; // 自身由浏览器注册机制管理，不预缓存
  const inShell = shell.has(file) || shell.has(`./${file}`);
  if (LAZY_RUNTIME.has(file) && inShell) {
    problems.push(`按需加载的分片不应进预缓存：${file}`);
  } else if (!LAZY_RUNTIME.has(file) && !inShell) {
    problems.push(`运行时文件未进 SW 预缓存：${file}`);
  }
}
for (const url of shell) {
  const rel = url.replace(/^\.\//, '');
  if (rel && rel !== '' && !RUNTIME_FILES.includes(rel)) {
    problems.push(`SHELL 含非运行时路径：${url}`);
  }
}

for (const file of runtimeRefs) {
  try {
    await access(path.join(ROOT, file));
  } catch {
    problems.push(`页面/SW 引用了不存在的 ${file}`);
  }
  if (isExcluded(file)) problems.push(`页面/SW 引用的文件被排除：${file}`);
  // 上面的预缓存检查是按 RUNTIME_FILES 遍历的：新增一个分片时只改了页面引用、
  // 忘了加进清单，它就既不在遍历范围、也不在任何报错里，离线首次打开会缺文件。
  if (!RUNTIME_FILES.includes(file)) {
    problems.push(`页面/SW 引用了未列入运行时清单的 ${file}`);
  }
}

// 反向对账：git 里跟踪的每个文件都必须有明确归属（运行时清单或 _config.yml 排除）。
// 上面两组检查都是「清单 → 文件」方向：新增一个 data/romaji-cache.json 之类可部署文件时，
// 两份手写清单都不会提到它，门禁照样全绿，文件却会被发布出去。
const globMatch = (file, pattern) => new RegExp(
  '^' + pattern.split('*').map((s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('.*') + '$',
).test(file);
let tracked = [];
try {
  tracked = execFileSync('git', ['-C', ROOT, '-c', 'core.quotepath=false', 'ls-files'], { encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
} catch {
  problems.push('无法读取 git 跟踪文件列表（部署反向对账未执行）');
}
for (const file of tracked) {
  // .gitkeep 只是目录占位，Pages 复制空文件无意义；_config.yml / .gitignore 由 Pages 自行处理
  if (path.basename(file) === '.gitkeep' || file === '_config.yml' || file === '.gitignore') continue;
  if (RUNTIME_FILES.includes(file) || runtimeRefs.has(file)) continue;
  if ([...excludes].some((entry) => isExcluded(file) || globMatch(file, entry))) continue;
  problems.push(`未归类文件：${file}（既非运行时也未在 _config.yml 排除）`);
}

// 封面图源有两份判据，必须列同一批主机：
//   sw.js 的 IMG_RE        —— 哪些缓存算封面、受 400 张上限回收；
//   index.html 的 IMG_CACHE_RE —— 设置面板里「封面 N 张」的计数。
// 只改一处没有任何脚本会红，现象只是「面板数字与真实回收范围不一致」——
// 不报错、不掉数据，所以能静默漂很久。sw.js 那段注释写了「必须一起改」，
// 但 2026-12-01 之前没有任何门禁，这次补上（两处当前都是 bgmimg|anibt|ranobedb）。
const imgHosts = (src, name) => {
  const m = src.match(new RegExp(`var ${name} = /([^/\\n]+)/`));
  if (!m) {
    problems.push(`${name} 未找到（封面图源判据缺失）`);
    return null;
  }
  return new Set(m[1].split('|').map((s) => s.trim()).filter(Boolean));
};
const swHosts = imgHosts(sw, 'IMG_RE');
const pageHosts = imgHosts(index, 'IMG_CACHE_RE');
if (swHosts && pageHosts) {
  const onlySw = [...swHosts].filter((h) => !pageHosts.has(h));
  const onlyPage = [...pageHosts].filter((h) => !swHosts.has(h));
  if (onlySw.length || onlyPage.length) {
    problems.push(`封面图源两处不一致：sw.js 独有 [${onlySw.join(', ')}]，index.html 独有 [${onlyPage.join(', ')}]`);
  }
}

// 上限也是两份：sw.js 的 IMG_LIMIT 决定真的留多少张，设置面板标题里「封面缓存最多保留 N 张」
// 决定用户看到的承诺。改了上限不改文案，面板就长期说错话；两处都在同一功能里，
// 顺手一起对账（2026-12-02 实见两处都是 400）。
const imgLimit = (sw.match(/var IMG_LIMIT = (\d+)/) || [])[1];
const tipLimit = (index.match(/封面缓存最多保留\s*(\d+)\s*张/) || [])[1];
if (!imgLimit || !tipLimit || imgLimit !== tipLimit) {
  problems.push(`封面缓存上限不一致：sw.js IMG_LIMIT=${imgLimit || '未取到'}，面板文案=${tipLimit || '未取到'}`);
}

// 文档结构：同一节只能出现一次。2026-11-30 实际出现过 HANDOVER 整份文档被复制一遍
// （且被复制的 §9.83 截断在行中间）；文档不进部署、所有验收都不读它，于是静默存活了 5 个版本。
try {
  const handover = await readFile(path.join(ROOT, 'HANDOVER.md'), 'utf8');
  if ((handover.match(/^# /gm) || []).length !== 1) {
    problems.push('HANDOVER.md 顶层标题不唯一（疑似整份文档被重复粘贴）');
  }
  const seenSection = new Set();
  for (const line of handover.split('\n')) {
    const m = line.match(/^## (9\.\d+) /);
    if (!m) continue;
    if (seenSection.has(m[1])) problems.push(`HANDOVER.md 章节 ${m[1]} 重复`);
    else seenSection.add(m[1]);
  }
  const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
  if ((readme.match(/^# /gm) || []).length !== 1) problems.push('README.md 顶层标题不唯一');
} catch { /* 文档缺失不影响部署，跳过 */ }

if (problems.length) {
  console.error('部署边界校验失败：');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`部署边界校验通过：${excludes.size} 项排除，${RUNTIME_FILES.length} 个运行时文件，${runtimeRefs.size} 个运行时数据包`);
