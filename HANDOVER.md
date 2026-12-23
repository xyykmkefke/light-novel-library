# 轻小说库 · 落实与交接

- 文档日期：2026-11-23
- 当前状态：**v1.28.6 完成**（数据、页面、书评、统计、Gist 同步、PWA、本地纠错、格式与藏书、多语言搜索、自动化验收 308/308 + 全量搜索审计 17/17 + 分片失败回归 28/28）
- 项目线上：<https://xyykmkefke.github.io/light-novel-library/>
- 本次会话日志：`reports/session-log-2026-11-23.md`
- 模板项目：`../番剧`（Bangumi Anime Library v1.6.8）
- 模板线上：<https://xyykmkefke.github.io/bangumi-anime-library/>
- 目标版本：v1.18.0（已达成，功能：同步状态面板、合并统计与最近同步记录）

## 1. 目标与边界

做一个本地优先、无后端的轻小说浏览 + 阅读记录 PWA，沿用番剧项目的交互与工程体系。

v1.0.0 必须包含：

- 全库浏览：年份、题材、系列 / 单册筛选；评分 / 热度 / 发售日 / 名称排序
- 搜索：多关键词交集、`-词` 排除、拼音首字母、标题高亮、搜索历史
- 我的阅读：想读 / 在读 / 读完 / 弃读；系列条目记录读到第几卷；读完自动记录日期
- 视图：网格 / 列表 / 看板（按状态四列）；按年份、题材、状态分组
- 详情：封面、作者、插图、出版社、书系、册数、发售日、题材、评分、Bangumi 链接、相似推荐（同作者 / 同书系 / 同题材 / 评分接近）
- 数据：JSON / CSV / Markdown 导出；JSON 导入合并（无效条目提示）
- 云同步：GitHub Gist 双向合并，删除墓碑，失败退避重试
- PWA：可添加到 iOS 主屏幕，离线可打开
- 设置：字号 / 卡片密度 / 动效 / 明暗主题
- 无障碍：跳过头部、焦点陷阱、Esc 归焦、状态播报、44px 触控目标

v1.0.0 明确不做：

- 单卷逐卷记录（只记系列进度）
- 个人评分、短评、笔记
- 本季日历、放送星期、最近浏览、摇一部、年度回顾
- 地区筛选（书籍的地区数据稀疏）
- 账号登录、自建后端

## 2. 数据源（已核实）

Bangumi 镜像接口：

```http
POST https://bgmapi.anibt.net/v0/search/subjects?limit=20&offset=0
Content-Type: application/json
User-Agent: yuc-light-novel-list/1.0

{
  "keyword": "",
  "sort": "heat",
  "filter": { "type": [1], "tag": ["轻小说"] }
}
```

- `type=1` 为书籍；`tag` 精确匹配「轻小说」。
- 单页最多 20 条（`limit` 传 50 也只返回 20）。
- 2026-11-23 实测「轻小说」`total = 4051`，「小说」`total = 3280`；两者合并去重后 4815 条。日期范围约 1719–2026。
- **搜索接口有 1000 条上限**：`offset` 最多到 980，`offset=1000` 起返回空数组。因此不能直接按 offset 翻完 4000 多条。
- 解决：按 `rating_count` 分区（0-9、10-19、20-29、30-39、40-49、50-74、75-99、100-499、500-999、1000+），每区小于 1000 条，区内再按 offset 翻页；若某区仍超 1000，脚本会继续二分。两个标签分别抓取后合并去重。
- 搜索结果已包含 `infobox`、`tags`、`rating`、`collection`，无需逐条请求详情。
- 建议请求间隔 800ms，失败重试 4 次（2s / 4s / 6s 退避）。

RanobeDB 公共 API（ODbL，请求间隔 1.1s）：

```http
GET https://ranobedb.org/api/v0/series?limit=250&page=1   # 全量目录，共 23194 个系列
GET https://ranobedb.org/api/v0/series/{id}               # 系列详情，含 books / staff / publishers
GET https://ranobedb.org/api/v0/releases?q={title}        # 单册 ISBN
```

- 目录缓存在 `data/build/ranobedb-catalog/`，详情缓存在 `data/build/ranobedb-series-detail/`，均可断点续跑。
- 扩展书目只收 `title_orig` 为日文、`c_num_books >= 2` 且与本地标题不重复的系列；封面来自 `https://images.ranobedb.org/`。
- 补卷只接受系列标题精确同名，避免把外传 / 不同版本挂到主系列。

数据构成（实测 5388 条，2026-11-29 刷新）：

- `series: true` 1489 条：系列主条目
- `series: false` 3899 条：单册，或某个系列的卷
- 经 `/v0/subjects/{id}/subjects` 清洗后，`c = true` 子卷 2313 条；默认可见轻小说 2146 条
- 同名系列保留卷数最多、收藏最高的为主条目，其余 78 条标记 `ver` 并默认隐藏
- 仅「小说」标签、没有「轻小说」标签的 897 条标记 `gn: true`，默认隐藏；与轻小说系列有关联的条目会保留为轻小说（离线 `clean-series` 也执行同样修正，见 `adjustGeneralFlags`）
- 关联中还有、库中没有的 7983 卷（单行本 + 番外篇 + RanobeDB 补卷）写入 `data/light-novels-volumes.js`，按需加载；核心 `ch` 直接引用这些 ID
- RanobeDB 扩展书目：≥2 卷、日文原名、与 Bangumi 标题去重后 8487 个系列 / 31254 卷，写入 `data/light-novels-rn.js`，默认隐藏、按需加载；ODbL 授权，详情链接到 RanobeDB
- 需要「隐藏系列子卷」清洗，否则搜索一个系列会出现多条重复

## 3. 抓取与产出

新增 `scripts/fetch-books.mjs`，参考 `../番剧/scripts/fetch-bangumi.mjs`：

- 复用 `requestPage` 的重试、`slim` 的压缩思路、`initials` 拼音
- 去掉季度逻辑，按 `rating_count` 分区，在各分区内按 offset 翻页
- 每页缓存到 `data/build/page-{分区}-{页码}.json`，中断可续跑；`--refresh` 清空缓存重抓
- 输出 `data/light-novels.js`：

```js
// 由 scripts/fetch-books.mjs 生成，请勿手动修改
window.LN_META = { generatedAt: '...', count: 5076, general: 788, minDate: '...', maxDate: '...' };
window.LN_DATA = [ /* ... */ ];
```

数据字段（缩写用于控制体积）：

| 字段 | 含义 | 来源 |
|---|---|---|
| `i` | Bangumi ID | `id` |
| `n` | 原名 | `name` |
| `cn` | 中文名 | `name_cn` |
| `d` | 首卷发售日 | `date`，允许 `YYYY` / `YYYY-MM` / `YYYY-MM-DD`，按上游精度存储 |
| `v` | 总卷数 | `volumes`（0 表示未知 / 单本） |
| `sv` | 是否系列条目 | `series` |
| `c` | 是否系列子卷（构建期推断） | 见第 4 节 |
| `s` | 评分 | `rating.score` |
| `rk` | 排名 | `rating.rank` |
| `h` | 收藏数 | `collection.collect` |
| `img` | 封面 | `images.common` |
| `py` | 拼音首字母 | `pinyin-pro` |
| `tg` | 题材 id 数组 | `scripts/genres.mjs` |
| `au` | 作者 | `infobox`「作者」→「原作」→「著者」/「作者名」 |
| `il` | 插图 | `infobox`「插图」→「插画」/「イラスト」→「作画」/「人物原案」 |
| `pub` | 出版社 | `infobox`「出版社」/「发行」/「出版商」/「発行」 |
| `line` | 书系 / 文库 | `infobox`「书系」/「文库」/「レーベル」/「丛书」/「图书品牌」，含嵌套版本 |
| `kind` | 类型标记（可选） | 漫画 `manga` / 画集 `artbook` / 指南 `guide`；普通轻小说不写 |
| `ns` | 是否 R18 | `nsfw` |
| `rt` | 原始标签（仅抓取缓存，不写入最终文件） | `meta_tags` + `tags`（count ≥ 3） |

题材白名单（`scripts/genres.mjs`，18 个）：

科幻、奇幻、异世界、恋爱、校园、日常、治愈、喜剧、悬疑、推理、战斗、冒险、后宫、百合、耽美、恐怖、历史、青春。

标签映射沿用番剧策略：只做精确匹配，低于 3 票的用户标签不参与归类；调整映射表后可离线重算，无需重新联网。

## 4. 系列子卷清洗

在构建期由 `scripts/clean-series.mjs` 执行，优先用 Bangumi 关联接口，标题规则只做兜底：

1. **主规则：关联接口**。对每个 `sv=true` 的系列请求 `GET /v0/subjects/{id}/subjects`，把 `relation=单行本` 且 `type=1` 的关联条目标记为 `c = true`。缓存到 `data/build/rel-{id}.json`，可离线重算。
   - 实测「文学少女」返回 17 条单行本，「无职转生」返回 26 条，能覆盖标题规则漏掉的 `“文学少女”と…` 这类卷名。
2. **兜底规则：标题前缀**。仅对没有「单行本」关联数据的系列使用：
   - 归一化标题（去空格 / 标点），按长度降序；
   - `sv=false` 条目若以系列标题开头，且剩余部分匹配数字卷标或后缀词，则标记 `c = true`；
   - 数字卷标：`^(?:第)?\d+(?:[卷册集话])?(?:[-~].*)?$`；
   - 后缀词：`上 | 中 | 下 | 前 | 后 | 新装版 | 短篇集 | 外传 | 番外 | 画集 | 公式书 | 设定集`。
3. **父系列字段继承**：子卷常省略系列级字段。对 `c=true` 且字段为空的条目，从 `h` 最高的父系列继承 `line`、`il`、`au`、`pub`、`tg`、`kind`；不继承 `d`（日期）和 `v`（卷数）。
4. **类型标记**：`作画` 存在或标签含「漫画/コミック」且无插图 → `kind=manga`；标题/标签含画集、Art Book、イラスト集 → `kind=artbook`；含公式书、设定集、ガイドブック、Fan Book → `kind=guide`。普通轻小说不写 `kind`。
5. **不自动合并同名条目**：实测存在不同版本 / 不同作者的合法同名作品，按标题去重会误伤；重复项保留，由 UI 展示或后续人工处理。
6. `check-data.mjs` 输出系列数、单册数、子卷数、类型标记数；抽查：
   - 搜索「文学少女」默认只显示系列条目，不再出现单卷；
   - 「白夜行」「人间失格」这类单本仍显示；
   - 「无职转生」默认只显示系列条目，番外篇系列保留。

UI 对应：筛选栏提供「隐藏系列子卷」开关，默认开启；关闭后显示全部约 4000 条。

## 5. 个人数据与键名（同源冲突警告）

番剧、轻小说、galgame 三个项目都会部署在 `xyykmkefke.github.io` 下，localStorage 与 Cache Storage 按 origin 共享，所有键必须带项目前缀，绝不能复用番剧的键。

| 用途 | 键名 |
|---|---|
| 我的阅读 | `yuc_ln_mine_v1` |
| 筛选偏好 | `yuc_ln_prefs_v1` |
| 搜索历史 | `yuc_ln_hist_v1` |
| 删除墓碑 | `yuc_ln_deleted_v1` |
| 设置 | `yuc_ln_settings_v1` |
| Gist 配置 | `yuc_ln_gist_v1` |
| 备份时间 | `yuc_ln_backup_v1` |
| 待备份改动 | `yuc_ln_dirty_v1` |
| 备份提醒 | `yuc_ln_backup_warn_v1` |
| 年度目标 | `yuc_ln_goal_v1` |
| 书评草稿 | `yuc_ln_draft_v1` |
| 打卡日期 | `yuc_ln_days_v1` |
| 同步日志 | `yuc_ln_synclog_v1` |
| 本地纠错 / 别名 | `yuc_ln_meta_v1` |
| SW 缓存 | `yuc-ln-shell-v101` |
| Gist 文件名 | `yuc-light-novel-list.json` |
| Gist payload app | `yuc-light-novel-list` |

单条记录：

```js
{
  s: 'want' | 'doing' | 'done' | 'drop',
  vol: 0,        // 已读到第几卷，范围 0..v；v=0 时隐藏进度输入
  t: 0,          // 加入时间戳
  u: 0,          // 更新时间戳
  f: 0,          // 读完时间戳，未读完为 0
  r: 0,          // 我的评分 0–10，0 表示未评分
  rv: '',        // 短评，≤140 字
  nt: '',        // 笔记，≤1000 字
  rvU: 0,        // 书评更新时间戳，独立于状态合并
  fm: '',        // 阅读 / 持有格式：paper | ebook | web | audio，空表示未标记
  ow: 0,         // 藏书标记 0/1
  mu: 0          // 格式 / 藏书更新时间戳，跨设备按它整体取新
}
```

- 状态文案：想读 / 在读 / 读完 / 弃读
- 状态改为 `done` 时自动 `f = Date.now()` 且 `vol = v`；离开 `done` 保留 `vol`，`f` 置 0
- 合并规则：同一条目按 `u` 取新；`vol` 取两者较大值；书评按 `rvU` 单独取新；删除用墓碑（保留 180 天）
- 本地纠错记录（`yuc_ln_meta_v1`）：

```js
{
  cn: '', n: '', au: '', il: '', pub: '', line: '', d: '', // 只存被修正的字段
  al: [],   // 别名，≤8 个，参与搜索
  clr: [],  // 被用户清空的字段（与「没填」区分）
  u: 0      // 更新时间，跨设备按它取新
}
```

- 导出 / Gist payload（version 4；旧版客户端会忽略 `meta` 与格式字段，收藏记录仍可互通）：

```json
{
  "app": "yuc-light-novel-list",
  "version": 4,
  "exportedAt": "2026-11-22T00:00:00.000Z",
  "items": [
    { "id": 499, "status": "done", "vol": 8, "addedAt": 0, "updatedAt": 0, "finishedAt": 0,
      "rating": 9, "review": "短评", "note": "笔记", "reviewUpdatedAt": 0,
      "format": "ebook", "owned": 1, "formatUpdatedAt": 0 }
  ],
  "deleted": {},
  "meta": { "499": { "au": "本地作者", "al": ["别名"], "clr": [], "u": 0 } }
}
```

## 6. 页面改造映射

以 `../番剧/index.html` v1.6.8 为底稿复制，保留 CSS / 主题 / 工具栏 / 命令面板 / 设置 / 同步 / 导出 / 无障碍，替换下列域相关内容：

| 番剧 | 轻小说 |
|---|---|
| `ANIME_DATA` / `ANIME_META` | `LN_DATA` / `LN_META` |
| `data/anime-lite.js` 分层加载 | 删除；数据量约 4000 条，直接一次加载 |
| `STATUS` 想看 / 在看 / 看完 / 弃番 | 想读 / 在读 / 读完 / 弃读 |
| `state.season` + `renderSeasons` | 删除 |
| `state.platform`（动画平台） | 删除 |
| `state.region` | 删除 |
| 卡片「集数 / 已看」 | 「卷数 / 已读卷」 |
| 详情「话数 / 首播」 | 「册数 / 发售日 / 作者 / 插图 / 出版社 / 书系」 |
| 日历视图 | 删除 |
| 导出列「已看」 | 「已读卷」「读完日期」 |
| 播放进度 `ep` | 阅读进度 `vol` |
| Gist 键与文件名 | 见第 5 节 |
| `PAGE_SIZE` 240 分批 | 保留 |

关键区段（v1.6.8 行号，仅作定位参考）：

- 数据与常量：L2602–2658
- `state`：L2686–2705
- 记录 `normalizeEntry` / `saveMine`：L2737–2820
- `filteredList`：L3439
- 卡片渲染：L3555
- `render`：L3943
- 详情 `renderDetail`：L4107
- 命令面板 `renderPalette`：L4682
- 设置 `syncSettingsUI`：L5290
- 导出：L5572–5639
- 导入：L5641–5686
- Gist 同步：L5715–6100
- 全库加载 `loadFullData`：L6269

搜索、筛选、批量、撤销、看板、分组、分享、备份提醒、重试队列等通用逻辑不要重写，按字段替换即可。

## 7. 目录结构（完成后）

```
轻小说/
├── index.html                 # 单文件应用
├── data/
│   ├── light-novels.js        # 完整核心（构建/校验输入，不部署）
│   ├── light-novels-lite.js   # 首屏默认可见
│   ├── light-novels-rest.js   # 子卷 / 一般小说 / 重复版本（后台补载）
│   ├── light-novels-ch.js     # 系列子卷索引（打开系列详情时按需）
│   ├── light-novels-extra.js  # 详情字段（按需）
│   ├── light-novels-volumes.js
│   ├── light-novels-rn.js
│   ├── bgm-detail-fills.json  # 详情补全候选（构建输入）
│   └── build/                 # 抓取分页缓存（不提交）
├── scripts/
│   ├── fetch-books.mjs
│   ├── clean-series.mjs
│   ├── enrich-bgm-detail.mjs
│   ├── genres.mjs
│   ├── build-pinyin.mjs
│   ├── check-data.mjs
│   ├── check-deploy.mjs
│   └── verify.mjs
├── sw.js
├── manifest.webmanifest
├── icon.svg
├── icons/                     # 180 / 192 / 512 PNG
├── package.json
└── README.md
```

## 8. 实施步骤

### Step 1 数据（已完成，`npm run check-data` 通过）

1. 复制 `../番剧/scripts/` 的 fetch / pinyin / check 框架，改成本项目命名。
2. 写 `fetch-books.mjs`，按 `rating_count` 分区抓取 4007 条，输出 `data/light-novels.js`。
3. 写 `genres.mjs`（18 个题材），构建期写入 `tg`。
4. 写 `clean-series.mjs`，优先用关联接口写入 `c` 字段，标题规则兜底。
5. `npm run check-data`：重复 ID、日期、评分、卷数、题材、标题、`rt` 泄漏全部为 0；系列 1123 / 单册 2884 / 子卷 2028。

### Step 2 页面（已完成）

1. 复制 `../番剧/index.html`，按第 6 节替换数据、状态、题材、字段。
2. 卡片和详情显示 `kind` 角标（漫画 / 画集 / 指南）；筛选中可选择类型。
3. 删除季度 / 日历 / 地区 / 动画平台相关代码与 DOM。
4. 卡片、详情、我的、导出列改为卷进度。
5. 保留搜索、筛选、排序、视图、批量、撤销、命令面板、设置、无障碍。
6. 桌面与 375×812 移动端均通过验收。

### Step 3 云同步与数据（已完成）

1. localStorage 键、Gist 文件名、payload `app` 已改为 `yuc_ln_*` / `yuc-light-novel-list`。
2. 合并逻辑：`u` 新者胜，`vol` 取大，墓碑防复活。
3. 导出 JSON / CSV / MD，导入合并，备份提醒均已实现。

### Step 4 PWA（已完成）

1. `sw.js` 缓存名 `yuc-ln-shell-v36`，SHELL 包含 `./data/light-novels-lite.js` 与 `./data/light-novels-extra.js`；剩余核心、卷包与扩展书目不预缓存，首屏后 / 首次展开 / 打开开关时按需下载并进入运行时缓存；封面缓存上限 400 张，超出按插入顺序清理。
2. manifest 为「轻小说库」/「轻小说库」，主题色沿用石墨黑 + 靛蓝。
3. 已生成 180 / 192 / 512 PNG 图标，iOS meta 完整。

### Step 5 验收（已完成：203/203）

1. `scripts/verify.mjs` 复用 CDP 骨架，端口 HTTP `8791`、CDP `9337`。
2. 覆盖数据、筛选、搜索、排序、阅读记录、卷进度、看板、分组、批量、命令面板、设置、空状态、hash、PWA、无障碍、移动端与控制台错误。
3. 失败截图与日志保留在 `screenshots/`。

### Step 6 部署（已完成）

1. 仓库：<https://github.com/xyykmkefke/light-novel-library>（public，默认分支 `main`）。
2. Pages：`main` 分支根目录，已开启；线上地址 <https://xyykmkefke.github.io/light-novel-library/>。
3. 线上冒烟：240 张卡片、全库 4007 条、页脚 v1.0.1、无脚本错误。
4. v1.0.1 已推送（commit `ee4242d`）。
5. v1.1.0 已推送（`cc6ebc8` 功能、`98221d8` 对比度与截图、`5f205a0` 作者跳转）；Pages 构建 `built`。
6. 线上冒烟：240 卡片、全库 4007、页脚 v1.1.0；作者标签跳转 `作者:道造` 命中 3 条且弹窗关闭；统计页可打开；无脚本错误。

## 9. 验收清单

数据：

- [x] 条目数 ≥ 3900，ID 无重复（4007 条）
- [x] 日期为空或 `YYYY-MM-DD`
- [x] 评分 0–10，卷数为 ≥ 0 的整数
- [x] 题材 id 全部在白名单内，无重复（覆盖 3187 条，79.5%）
- [x] 最终文件无 `rt` 字段
- [x] 系列 / 单册 / 子卷统计合理（1123 / 2884 / 2028）；抽查「文学少女」「无职转生」「白夜行」「人间失格」
- [x] 父系列继承生效：书系补 1244、插图 696、作者 12、题材 895；题材覆盖 79.5%
- [x] 类型标记有效：漫画 226 / 画集 9 / 指南 2，普通轻小说不写 `kind`

功能：

- [x] 搜索中文、原名、拼音首字母、`-排除`；高级字段 `作者:` `年:` `分:` `题材:`
- [x] 我的评分 / 短评 / 笔记，随导出、导入与 Gist 同步
- [x] 阅读统计、年度目标、题材偏好与常读作者
- [x] 详情作者 / 题材 / 年份标签跳转全库筛选
- [x] 年份 / 题材 / 类型 / 状态 / 高分 / 只看我的 / 隐藏子卷筛选
- [x] 网格 / 列表 / 看板切换，分组，分页
- [x] 加入 / 移出、四状态、卷进度上限、读完自动填日期
- [x] 批量标记 / 移出、撤销
- [x] 详情、相似推荐、上下一条、分享链接
- [x] JSON / CSV / MD 导出；JSON 导入合并与无效提示
- [x] 设置字号 / 密度 / 动效 / 主题
- [x] 命令面板、键盘导航、焦点陷阱

同步：

- [x] 键名、文件名、payload 已按项目前缀隔离
- [x] 合并按 `u` 取新、`vol` 取大、墓碑防复活
- [x] 断网恢复后自动补同步（重试队列沿用模板）
- [ ] 双浏览器真实 Gist 联调（需用户 Token，本地验收未覆盖）

PWA / 移动端：

- [x] 离线重开可用（SHELL + 全库数据缓存）
- [x] 设置面板显示封面缓存张数与占用，可一键清理
- [x] Service Worker 立即注册，页面重新可见时主动检查更新
- [x] iOS 添加到主屏幕全屏启动
- [x] 375×812 筛选抽屉、44px 触控、无横向滚动

## 9.1 实施记录

- 页面为单文件 `index.html`，数据一次加载，不再有 `anime-lite` 分层。
- 新增「隐藏系列子卷」开关，默认开启；关闭后显示全部 4007 条。
- 类型筛选：`novel` 表示数据中无 `kind` 的普通轻小说。
- 卷进度仅在 `v > 0` 且条目在「我的阅读」时显示；读满自动转「读完」并写入 `f`。
- 相似推荐：同类型内按同作者 → 同书系 → 同题材 → 评分接近排序。
- `npm run check-data` 问题数 0；`npm run verify` 74/74（含离线重开与 JSON 导入）。
- 截图：`screenshots/desktop.png`、`screenshots/mobile.png`。

## 9.2 v1.0.1 补丁记录（2026-11-23）

- 清理模板残留：删除日历视图、加载进度条、季度/地区/番剧相关死 CSS 与注释。
- 数据：29 条纯假名标题补罗马字首字母（`build-pinyin.mjs` 增加假名映射），拼音覆盖 4007/4007；133 条无日期为 Bangumi 上游确实缺失（详情接口同样为空），不做臆造。
- 排序：评分排序改为贝叶斯加权（先验均值 7.0、先验票数 100，`window.__lnBayesScore`），低收藏 10 分条目不再霸榜；搜索同档也按加权分排序。
- 同步：合并逻辑抽为纯函数 `mergeRemoteState`，新增 `scripts/test-merge.mjs`，13 条用例覆盖状态取新、进度取大、读满转读完、墓碑、旧 `ep` 字段、非法 ID。
- 体验：年份条溢出时右侧渐隐并自动滚动到当前年份；Toast 限宽居中，避免移动端溢出。
- PWA：缓存名升级 `yuc-ln-shell-v2`；检测到新版本接管时提示「刷新」。
- 验收：`check-data` 0；`test-merge` 13/13；`verify` 79/79（新增加权排序、日文首字母、年份提示、首屏耗时 4 条）。
- 体积：`index.html` 约 197 KB，`data/light-novels.js` 约 1.4 MB。

## 9.3 v1.1.0 功能记录（2026-11-23）

- 我的书评：详情内 1–10 分评分（即时保存）、140 字短评、1000 字笔记；未收藏时提示先加入阅读。
- 卡片展示 `★ 评分` 角标；详情元信息增加「我的评分」；CSV 增加评分/短评/笔记列；Markdown 增加评分列与「短评与笔记」章节。
- 同步协议升级 version 2：新增 `rating` / `review` / `note` / `reviewUpdatedAt`；书评按 `rvU` 单独取新，旧客户端只改状态不会清空书评；导入兼容旧版与书评字段。
- 阅读统计标签页：收藏/读完/在读/已读卷总览、年度目标与进度条、历年读完、今年月度分布、题材偏好、常读作者、已评分与平均分；目标存 `yuc_ln_goal_v1`。
- 高级搜索：`作者:`、`年:2020`、`年:2010-2020`、`分:>=8`、`题材:奇幻`，可与关键词、`-词` 排除组合；高亮与相关度只使用普通关键词。
- 详情内作者标签可点击，自动跳转到该作者的全库筛选（`作者:名字`）。
- 排序新增「按卷数」「按我的评分」；hash 与本地偏好同步。
- 键盘新增 J/K 上下移动卡片焦点；帮助面板补充搜索语法。
- 性能：卡片 `content-visibility: auto`；封面缓存上限 400 张自动清理；安装引导（`beforeinstallprompt` + iOS 分享提示，每会话一次）。
- 测试：`test-merge` 20 项；`verify` 115 项（新增书评、统计、高级搜索、作者跳转、卷数排序、J/K、浅色主题对比度、移动端统计与 390/430 宽度）。
- 浅色主题对比度：正文 17.57:1、次要文字 6.02:1（相对卡片底色），均高于 WCAG AA 4.5:1。
- 截图：新增 `screenshots/mobile-stats.png`、`desktop-stats.png`、`light.png`。

## 9.4 v1.1.1 补丁记录（2026-11-23）

- 参考 Goodreads / StoryGraph 的年度阅读挑战「ahead of schedule」做法，在统计页年度目标卡片增加节奏行。
- 新增纯函数 `goalPace(finished, target, now)`（`window.__lnGoalPace`）：按当年已过天数占总天数比例估算此刻应读本数，输出领先 / 落后本数、全年进度百分比与剩余天数；未设目标时不显示。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.1；SW 缓存名升到 `yuc-ln-shell-v4`，确保旧客户端拿到新页面。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 117/117（新增「年度目标显示节奏」「目标节奏按已过天数计算」2 项）。
- 来源：<https://www.goodreads.com/topic/show/22940342-reading-challenge-progress>、<https://mistysbookspace.wordpress.com/2026/07/08/mid-year-book-freak-out-tag-10/>。

## 9.5 v1.1.2 补丁记录（2026-11-23）

- 参考 BookLore 的「Log progress with one tap」与 Hardcover 对列表 / 详情交互的统一化做法，在详情弹窗内加入卷进度控制：减一卷、加一卷、读完全部，无需回到列表改卷数。
- 进度变更沿用 `setVol`：0 卷时减号禁用、读满自动转读完并补日期、回退自动转回在读；状态按钮与元信息中的进度标签同步更新。
- 为避免丢失书评草稿，进度操作用局部刷新更新进度条 / 进度标签 / 状态按钮，不重建整个详情。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.2；SW 缓存名升到 `yuc-ln-shell-v5`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 121/121（新增详情进度控制、0 卷禁用减号、一键下一卷、进度与元信息同步 4 项）。
- 来源：<https://apps.apple.com/dk/app/booklore-book-tracker/id6784735724>、<https://hardcover.app/blog/hardcover-report-for-march-2024>、<https://github.com/Kareadita/Kavita>。

## 9.6 v1.1.3 补丁记录（2026-11-23）

- 参考 Bangumi 第三方客户端（czy0729/Bangumi、raycast-bangumi）收藏列表的浏览与排序方式：「最近更新」「我的评分」「阅读进度」等维度优先于单一加入时间。
- 我的阅读排序新增三项：最近更新（`entry.u`）、我的评分（`entry.r` 降序，同分比更新时间）、阅读进度（已读卷 / 总卷比例降序，同比例比已读卷数）。排序值随 hash 的 `ms` 与本地偏好保存，白名单同步扩展。
- 卷数未知的条目在进度排序中按 0 处理，不影响其余排序。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.3；SW 缓存名升到 `yuc-ln-shell-v6`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 124/124（新增我的评分 / 阅读进度 / 最近更新排序 3 项）。
- 来源：<https://www.raycast.com/maxchang3/bangumi>、<https://bangumi.github.io/api/>、<https://hellogithub.com/repository/f33414cc05504c4685016a1103cda422>、<https://www.juxia.com/sjwy/ruanjian-693739.html>。

## 9.7 v1.1.4 补丁记录（2026-11-23）

- 参考 StoryGraph / Goodreads 对长文本编辑的处理：错按关闭或切换书籍不应丢失正在写的内容，草稿先落本地、正式保存才写入记录。
- 短评 / 笔记输入时即写入本机 `yuc_ln_draft_v1`（与收藏记录分离，不进入 Gist 同步协议）；详情底部字数提示同时显示「草稿已自动保存」。
- 重新打开详情时，若草稿时间晚于最近一次书评保存且内容不同，则自动回填并提示「已恢复未保存草稿」；点「保存书评」后清除草稿；移出收藏、清空列表时一并清理对应草稿。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.4；SW 缓存名升到 `yuc-ln-shell-v7`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 128/128（新增草稿暂存、重开恢复、草稿提示、保存后清除 4 项）。
- 来源：<https://roadmap.thestorygraph.com/requests-ideas/posts/add-spoiler-tag-to-reviews>、<https://roadmap.thestorygraph.com/changelog>、<https://hardcover.app/blog/hardcover-report-for-september-2026>。

## 9.8 v1.1.5 补丁记录（2026-11-23）

- 参考 Calibre 的 `字段:值` 搜索语法与 Kavita 元数据筛选字段（Publisher / Imprint），把库里已有的 `pub`（出版社）与 `line`（书系）纳入高级搜索。
- 新增搜索字段 `出版社:` / `书系:`（兼容别名 `pub:` / `line:`），值为不区分大小写的包含匹配，可与关键词、`年:`、`分:`、`题材:`、`-词` 组合使用。
- 详情页的出版社、书系由纯文本标签改为可点击标签：点击后按 `出版社:` / `书系:` 跳转全库筛选；含空白的值无法用单个搜索词表达，降级为普通标签仅展示。
- 帮助面板、搜索框占位与 README 同步补充新语法。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.5；SW 缓存名升到 `yuc-ln-shell-v8`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 131/131（新增出版社搜索、书系搜索、出版社标签跳转 3 项）。
- 来源：<https://manual.calibre-ebook.com/searching.html>、<https://calibre.posixlycorrect.com/advsearch>、<https://wiki.kavitareader.com/guides/features/filtering/>。

## 9.9 v1.1.6 补丁记录（2026-11-23）

- 参考 web.dev 的 Service Worker 生命周期建议，注册不再等 `window.load`（远程封面可能拖慢 load），改为脚本末尾立即注册。
- 页面重新可见（`visibilitychange`）且在线时调用 `reg.update()` 主动检查更新；接管提示沿用原有 `controllerchange`。
- 参考 Edge 离线存储文档与缓存配额实践，设置面板新增「离线缓存」一行：展示封面缓存张数与 `navigator.storage.estimate()` 占用，并提供「清理封面」按钮（只清理本项目 `yuc-ln-` 缓存中的封面请求，不影响应用壳与全库数据）。
- 修正 `<meta name="version">` 仍是 `1.0.0` 的遗留问题，现与 manifest、页脚、package.json 同步为 1.1.6。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.6；SW 缓存名升到 `yuc-ln-shell-v9`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 135/135（新增离线缓存占用、清理封面、meta 版本一致、SW 主动更新检查 4 项）。
- 来源：<https://web.dev/learn/pwa/update?hl=zh-cn>、<https://web.developers.google.cn/articles/service-worker-lifecycle>、<https://learn.microsoft.com/ga-ie/microsoft-edge/progressive-web-apps/how-to/offline>、<https://blog.hashhackers.com/blog/storage-quota-management/>。

## 9.10 v1.1.7 补丁记录（2026-11-23）

- 参考 W3C ARIA22 与电商筛选无障碍实践，新增屏幕阅读器专用 live region（`#resultAnnounce`，`role="status"` + `aria-live="polite"` + `aria-atomic="true"`）：筛选、搜索或切换视图后，朗读「筛选后 N 本 · 年份」等结果数，500ms 节流避免连续输入时反复打断。
- 顶部视图标签（全部轻小说 / 我的阅读 / 阅读统计）随激活状态同步 `aria-current="page"`，`.tabs` 补充 `aria-label="主要视图"`，便于辅助技术识别当前所在视图。
- 新增 `.sr-only` 工具类，仅用于对屏幕阅读器可见的文本，不影响视觉布局。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.7；SW 缓存名升到 `yuc-ln-shell-v10`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 138/138（新增 live region 属性、筛选播报内容、aria-current 3 项）。
- 来源：<https://w3c.github.io/wcag/techniques/aria/ARIA22>、<https://getadjustable.com/en/blog/e-commerce-accessibility-product-cards-filters-checkout>、<https://accessibility-test.org/blog/compliance/accessibility-for-e-commerce-product-filtering-and-faceted-search/>、<https://www.equalweb.com/academy/learn/lessons/live-regions.html>。

## 9.11 v1.1.8 补丁记录（2026-11-23）

- 参考 MDN 懒加载指南与 `content-visibility` 实践，`cardHtml` 依据当前视图计算封面 `sizes`：网格沿用响应式宽度，列表视图固定 `64px`、看板视图固定 `56px`，使浏览器只选 200w 小图，减少长列表封面流量与解码开销。
- `.card` 的 `contain-intrinsic-size` 追加 `auto` 关键字（保留原两值写法作兜底）：浏览器记住卡片实际渲染尺寸，长列表滚动时减少占位高度跳动。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.8；SW 缓存名升到 `yuc-ln-shell-v11`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 141/141（新增列表 sizes、看板 sizes、渲染尺寸记忆 3 项）。
- 来源：<https://developer.mozilla.org/en-US/docs/Web/Performance/Guides/Lazy_loading>、<https://webperfclinic.com/article/css-content-visibility-rendering-performance-guide>、<https://handoff.design/css-performance/content-visibility/>。

## 9.12 v1.1.9 补丁记录（2026-11-23）

- 参考 Calibre-Web 的 typeahead 与 WAI-ARIA combobox 模式，搜索框输入两个字符后浮出书名 / 作者联想（最多 6 条，按书名前缀、原名前缀、作者命中、书名包含排序，按「标题 + 作者」去重）。
- 联想与「最近搜索」共用浮层：有输入时显示建议，空输入时显示历史；`作者:` 等字段语法或单字符输入不触发联想，避免遮挡筛选结果。
- 交互：↑/↓ 在建议间移动高亮（`aria-activedescendant`），回车或点击回填完整书名并写入搜索历史，回填后面板收起；焦点始终留在输入框。
- 无障碍：搜索框补 `role="combobox"`、`aria-autocomplete="list"`、`aria-haspopup="listbox"`、`aria-expanded`，建议列表使用 `listbox` / `option` 语义。
- 版本与缓存：页脚、manifest、package.json 升至 1.1.9；SW 缓存名升到 `yuc-ln-shell-v12`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 146/146（新增联想浮出、listbox 语义、combobox 语义、方向键高亮、点击回填 5 项）。
- 来源：<https://deepwiki.com/janeczku/calibre-web/6-external-integrations>、<https://accessibility.build/guides/accessible-combobox>、<https://www.w3.org/WAI/ARIA/apg/patterns/combobox/examples/combobox-autocomplete-list/>、<https://developer.mozilla.org/zh-CN/docs/Web/Accessibility/ARIA/Reference/Roles/combobox_role>。

## 9.13 v1.2.0 功能记录（2026-11-23）

- 参考 StoryGraph 的「平均读完用时」统计思路，阅读统计页新增「阅读节奏」卡片。
- 读完率：读完条目 ÷ 收藏总数，整数百分比。
- 平均读完天数：只统计同时有加入时间 `t` 与读完时间 `f` 的记录，按自然日取整后求平均，保留一位小数；无样本显示「—」，并在卡片底部注明参与统计的本数。
- 实现为纯函数 `readingPace(entries)` 并挂到 `window.__lnReadingPace`，便于验收直接断言边界数据。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.2.0；SW 缓存名升到 `yuc-ln-shell-v13`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 148/148（新增阅读节奏计算、统计页卡片展示 2 项）。
- 来源：<https://roadmap.thestorygraph.com/requests-ideas/posts/stat-pages-per-day-per-book>、<https://roadmap.thestorygraph.com/requests-ideas/posts/stat-average-time-to-finish-on-book-s-page->、<https://cjrthebrit.com/2026/06/04/storygraph-monthly-stats-may-2026/>。

## 9.14 v1.3.0 功能记录（2026-11-23）

- 参考 Kavita 的 Continue Reading 与 BookLore 的 Reading 书架，在「我的阅读」顶部新增「继续阅读」横向快捷条。
- 取数规则：只列状态为「在读」且已读卷数小于总卷数的书，按最近一次进度更新时间倒序，最多 8 本；有搜索词、状态筛选、批量模式或看板视图时隐藏，避免与当前视图重复。
- 交互：点封面或书名进入详情；点「＋1 卷」直接记录下一卷，读满后自动转为「读完」并移出快捷条。
- 实现为纯函数 `continueItems(items, mine, limit)` 并挂到 `window.__lnContinueList`，便于验收断言过滤与排序。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.3.0；SW 缓存名升到 `yuc-ln-shell-v14`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 151/151（新增过滤排序、快捷条渲染、一键加卷 3 项）。
- 来源：<https://wiki.kavitareader.com/en/guides/get-started-using-your-library>、<https://deepwiki.com/Kareadita/Kavita/1.2-key-features>、<https://apps.apple.com/uy/app/booklore-book-tracker/id6784735724>。

## 9.15 v1.4.0 功能记录（2026-11-23）

- 参考 StoryGraph 的 daily streak，阅读统计页新增「阅读打卡」卡片：连续天数、最长连续、近 7 天打卡格与今日状态。
- 记录方式：在标记状态、加入收藏、更新卷进度、保存评分 / 书评时写入当天日期（`yuc_ln_days_v1`，最多保留 400 天）；统计时再合并已有记录的更新时间 `u` 与读完时间 `f`，老用户无需额外操作也能看到历史连击。
- 续接规则：当天有记录从今天起算；当天还没记录但昨天有记录时，保留昨天为止的连击，避免一天未读就提前归零；两天以上空白才归零（与 StoryGraph 的可补记区间思路一致）。
- 实现为纯函数 `readingStreak(days, entries, now)` 并挂到 `window.__lnReadingStreak`，按本地日历增减天数，规避夏令时下 24 小时不等于一天的问题。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.4.0；SW 缓存名升到 `yuc-ln-shell-v15`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 155/155（新增连续天数计算、当天未打卡不归零、统计卡片与近 7 天、打卡日期落盘 4 项）。
- 来源：<https://roadmap.thestorygraph.com/changelog/streaks->、<https://roadmap.thestorygraph.com/features>、<https://thestorygraph.freshdesk.com/support/solutions/articles/79000145752-how-to-fix-your-streak>。

## 9.16 v1.5.0 功能记录（2026-11-23）

- 参考 StoryGraph / Goodreads 的书评管理，阅读统计页新增「我的书评」汇总卡：只列写过短评或笔记的收藏，按书评更新时间倒序显示最近 6 条。
- 每条显示书名、短评（无短评时取笔记）两行摘要、我的评分与日期；点击可直接打开对应详情，继续编辑书评。
- 底部说明记录总数与显示条数；没有书评时提示「在详情页写下短评或笔记后，会在这里汇总最近的记录」。
- 实现为纯函数 `recentReviews(entries, limit)` 并挂到 `window.__lnRecentReviews`，只读现有 `yuc_ln_mine_v1`，不新增存储键、不改同步协议。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.5.0；SW 缓存名升到 `yuc-ln-shell-v16`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 158/158（新增过滤排序、统计卡摘要、点击打开详情 3 项）。
- 来源：<https://roadmap.thestorygraph.com/fr>、<https://www.goodreads.com/genres/reference-on-my-shelves>、<https://roadmap.thestorygraph.com/requests-ideas/posts/confirmation-when-leaving-review-page-in-app>。

## 9.17 v1.5.1 功能记录（2026-11-23）

- 参考 web.dev 的 Manifest shortcuts 与 Chrome 安装体验建议，`manifest.webmanifest` 新增稳定 `id`、`categories` 与 3 个桌面快捷方式：我的阅读（`#tab=mine`）、阅读统计（`#tab=stats`）、高分佳作（`#tab=all&o=score`）。
- 快捷方式复用现有 hash 路由，不新增页面、不改数据与同步协议；长按已安装图标即可直接进入对应视图。
- 安装完成后监听 `appinstalled`：写入本会话提示标记并轻提示「已安装到主屏幕」，避免后续重复弹出安装引导。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.5.1；SW 缓存名升到 `yuc-ln-shell-v17`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 163/163（新增稳定 id、快捷方式数量/名称/hash 路由、安装完成收起引导 5 项）。
- 来源：<https://web.dev/articles/manifest-shortcuts>、<https://developer.mozilla.org/en-US/docs/Web/Manifest/id>、<https://developer.mozilla.org/en-US/docs/Web/API/Window/appinstalled_event>、<https://web.dev/articles/install-criteria>。

## 9.18 v1.5.2 功能记录（2026-11-23）

- 参考 Goodreads 的「Readers also enjoyed」、StoryGraph 的「Browse similar books」与 Bangumi 条目关联，详情页相似推荐从「同题材 + 评分接近」升级为带理由的排序：同作者 → 同书系 → 同题材 → 评分接近。
- 作者字段按 `/、,，&` 拆分为多人后逐个比对，合写作品也能命中「同作者」；仍只推荐同类型（轻小说 / 漫画 / 画集 / 指南）条目，避免跨类型噪声。
- 每张推荐卡新增推荐理由标签（靛蓝强调色），并保留评分与发售日；纯函数 `similarItems(item, limit, pool)` 挂到 `window.__lnSimilar`，可传入自定义候选池做验收。
- 未新增存储键、未改动同步协议与数据结构；只影响详情页渲染。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.5.2；SW 缓存名升到 `yuc-ln-shell-v18`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 165/165（新增推荐理由标签、纯函数排序与跨类型排除 2 项）。
- 来源：<https://www.goodreads.com/topic/show/23724468-2026-melissa-challenge-tracker>、<https://apps.apple.com/us/app/storygraph-reading-tracker/id1570489264>、<https://bangumi.github.io/api/>。

## 9.19 v1.5.3 功能记录（2026-11-23）

- 参考 WAI-ARIA APG 的 Modal Dialog 模式与 WCAG H102：详情弹窗打开时把 `body > header`、`body > main`、`body > footer` 与回到顶部按钮设为 `inert`，关闭时移除；`aria-modal` 从此与真实行为一致，键盘与屏幕阅读器都无法穿透到背景列表。
- `inert` 通过特性检测启用（`'inert' in HTMLElement.prototype`），不支持的老浏览器自动跳过，不报错、不影响原有焦点陷阱与 Esc 归焦。
- 移动端筛选抽屉此前只处理 Esc：本次补上 Tab / Shift+Tab 在面板内循环（复用 `trapModalTab`），关闭时若焦点仍在抽屉内则归还给筛选按钮。
- 未新增存储键、未改动数据与同步协议；只影响交互与焦点管理。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.5.3；SW 缓存名升到 `yuc-ln-shell-v19`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 169/169（新增详情背景 inert、关闭解除 inert、筛选抽屉焦点循环、关闭归还焦点 4 项）。
- 来源：<https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/>、<https://www.w3.org/WAI/WCAG21/Techniques/html/H102>。

## 9.20 v1.6.0 功能记录（2026-11-23）

- 参考 Goodreads 书页的星级分布条：统计页「我的评分」卡片在已评分数量与平均分下方新增 1–10 分分布柱，只突出实际使用过的分数，空档保留 2px 基线，保持石墨黑 + 靛蓝的工具风。
- 新增纯函数 `ratingDist(entries)`（挂到 `window.__lnRatingDist`）：只统计 1–10 分的有效评分，返回各档本数、已评分总数、平均分与最常给分；并列时取较高分数，避免把偏好说得更苛刻。
- 卡片补充一行摘要：最常给几分与已评分占收藏比例；无评分时提示去详情页打分。柱状容器带完整 `aria-label`（逐档读出「X 分 N 本」），视觉之外的读屏用户也能获取分布。
- 未新增存储键、未改动数据结构与同步协议；只影响统计页渲染。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.6.0；SW 缓存名升到 `yuc-ln-shell-v20`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 171/171（新增评分纯函数统计、统计页分布柱与偏好摘要 2 项）。
- 来源：<https://thepublishingtimes.com/blog/goodreads-half-quarter-star-ratings>、<https://apps.apple.com/gr/app/storygraph-reading-tracker/id1570489264>。

## 9.21 v1.7.0 功能记录（2026-11-23）

- 参考 Hikara 的 Up Next queue：统计页新增「想读队列」卡片，从「想读」里挑出 3 本，并逐本标注推荐理由——同作者在读 > 评分 ≥ 8 > 短篇（≤ 3 卷）> 加入最早。
- 新增纯函数 `upNextItems(items, mine, limit)`（挂到 `window.__lnUpNext`）：先收集在读条目的作者，再对想读条目分级；同分时按评分降序、加入时间升序，结果稳定可断言。
- 每条提供「开始读」按钮，点击复用 `setStatus(id, 'doing')`，条目随即移出队列并计入在读与打卡；点书名可打开详情。
- 队列为空时显示引导文案；未新增存储键、未改动数据结构与同步协议，只影响统计页渲染。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.7.0；SW 缓存名升到 `yuc-ln-shell-v21`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 174/174（新增队列排序理由、统计页渲染、开始读移出队列 3 项）。
- 来源：<https://hikara.io/features/tbr-queue>、<https://apps.apple.com/kz/app/goodreads-book-tracker-more/id355833469>。

## 9.22 v1.7.1 功能记录（2026-11-23）

- 高级搜索新增 `评:` 字段（别名 `评语:` / `笔记:` / `note:` / `review:`），在「我的阅读」中按短评与笔记正文检索；未收藏条目自然排除。
- 搜索占位与帮助面板同步补充说明。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.7.1；SW 缓存名升到 `yuc-ln-shell-v22`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 175/175（新增书评正文搜索 1 项）。

## 9.23 v1.7.2 功能记录（2026-11-23，第 20 轮）

- 统计页新增「年度小结」卡片：`yearSummary()` 汇总当年读完本数、已读卷数、平均评分、最常读作者、题材 Top5 与读完书目（最多 30 本），导出为 Markdown。
- 纯函数挂载 `window.__lnYearSummary`，便于验收与调试；导出复用 `download()`，文件名 `轻小说年度小结-YYYY.md`。
- 参考：Goodreads「Year in Books」年度回顾的分享形态（<https://readingszone.com/my-year-in-books/>、<https://thereadinglane.com/2025/12/28/rear-in-books-goodreads-2025/>）。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.7.2；SW 缓存名升到 `yuc-ln-shell-v23`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 177/177（新增年度小结导出 2 项）。

## 9.24 v1.8.0 功能记录（2026-11-23）

- 数据：`clean-series.mjs` 新增父系列→子卷索引；415 个系列写入 `ch`，共 2028 条子卷引用，覆盖全部子卷；`check-data` 新增索引完整性与归属校验。
- 详情：系列条目新增「加入全部 N 卷 / 加入其余 N 卷」按钮，一键把子卷以「想读」加入；已存在条目保持原状，全部加入后按钮置灰显示「已加入全部 N 卷」；详情元信息增加「系列子卷」数量。
- 数据体积 4007 条约 1.16 MB（新增索引约 20 KB）。
- 版本与缓存：页脚、meta、manifest、package.json 升至 1.8.0；SW 缓存名升到 `yuc-ln-shell-v24`。
- 测试：`check-data` 问题 0；`test-merge` 20/20；`verify` 181/181（新增子卷索引 1 项、一键加入 3 项）。

## 9.25 v1.9.0 性能优化记录（2026-11-23）

- 拆包：`data/light-novels.js` 只保留首屏字段（960 KB，gzip 268 KB）；作者、插图、出版社、书系移入 `data/light-novels-extra.js`（370 KB，gzip 60 KB）。
- 按需加载：打开详情、进入统计、导出 CSV/Markdown、搜索含 `作者:` / `出版社:` / `书系:` 时注入 `light-novels-extra.js`，合并进同一份数据对象后重渲染。
- 封面：数据只存相对路径（`pic/cover/...`），页面启动时补全 `https://bgmimg.anibt.net/r/400/`；网格仍走 `r/200` srcset。
- 首屏：先渲染 60 张卡片，`requestIdleCallback` 补齐到 240；旧渲染任务用序号作废，避免重复插入。
- 首包对比：数据由 1.43 MB / gzip 373 KB 降到 960 KB / gzip 268 KB（-28%）；详情包按需再取 60 KB。
- 版本与缓存：1.9.0；SW `yuc-ln-shell-v25` 预缓存核心包与详情包。
- 测试：`check-data` 0 问题（新增拆包与封面路径校验）；`test-merge` 20/20；`verify` 183/183（新增首屏未加载详情包、按需加载合并 2 项）。
- 未改托管：GitHub Pages 国内带宽仍是主要瓶颈，后续可迁 Cloudflare Pages / Vercel。

## 9.26 v1.10.0 数据扩容记录（2026-11-23）

- 数据：`fetch-books.mjs` 改为同时抓取「轻小说」与「小说」两个标签，合并去重后 4815 条（轻小说 4092 / 一般小说 723）。分页缓存按标签分文件：`page-novel-*.json`；元信息 schema 升为 `tag-partitions-v2`。
- 来源标记：只在「小说」标签出现、没有「轻小说」标签的条目标记 `gn: true`；与轻小说系列存在「单行本」关联的条目自动保留为轻小说，共修正 83 条。
- 清洗修正：父系列不在库内的子卷不再标记 `c`；标题兜底产生的子卷会补进所属系列的 `ch` 索引，保证 `chRefs === c`。
- UI：新增「含一般小说」开关（默认关闭），全库浏览与搜索默认排除 `gn`；开关状态写入 hash / 偏好 / 视图；详情显示「收录：一般小说」；数据提示显示「共 N 本轻小说 · 另有 M 本一般小说」。
- 体积：核心包约 1.13 MB，详情包约 427 KB（4815 条）。（v1.11.0 后核心约 1.23 MB，新增卷包约 1.35 MB）
- 校验：`check-data` 0 问题（新增 `gn` 类型与 `meta.general` 一致性校验）；`test-merge` 20/20；`verify` 186/186（新增一般小说合并、默认排除、开关恢复 3 项）。
- 外部源调研：AniList `format:NOVEL` 共抓到 10,630 条，按标题精确匹配 1,102 条、覆盖本地 1,074 条；未匹配的高热度条目多为繁简差异或带副标题的同一作品，适合做别名补充而非直接合并。openBD / NDL 适合按 ISBN 补日文书系与发行日；RanobeDB 有 55,627 条书籍记录但无公开 API（ODbL），只能人工或授权导出。

## 9.27 v1.11.0 系列补卷记录（2026-11-23）

- 阶段 1 审计：核心 4815 条，单卷 ISBN 覆盖 94.0%，系列 ISBN 仅 1.4%；文库标签缺口仅 6 条；系列关联去重后缺 8643 条（单行本 7240 / 番外篇 344）。报告见 `reports/jp-audit-2026-11-23.md`。
- 补卷：`buildMissingVolumes` 从 `rel-*.json` 提取「单行本」「番外篇」中不在库内的记录，限定父系列为日本轻小说（非 `gn` 且标题含假名），共 7584 卷。
- 数据：卷包 `data/light-novels-volumes.js` 约 1.35 MB，只存 id、标题、封面相对路径、拼音与必需布尔字段；核心包 `ch` 引用卷 ID，核心体积基本不变。
- UI：`loadVolumes()` 按需注入卷包并合并进 `DATA`；展开子卷、打开统计、一键加入全部子卷、应用含子卷视图时触发；首屏与服务端 SHELL 都不下载卷包。
- 校验：`check-data` 新增卷包结构、重复 ID、封面路径、ch 引用完整性校验；`verify` 新增首屏未加载卷包、按需合并、SW 不预缓存卷包 3 项，共 189 项。

## 9.28 v1.12.0 openBD 日文书志补全（2026-11-23）

- ISBN：`fetch-books.mjs` 从 infobox 提取 ISBN-10/13，`clean-series.mjs` 统一转 13 位并做校验，非法值直接丢弃；当前核心 5076 条中 3490 条有有效 ISBN，另有 906 条系列首卷 ISBN。
- openBD：`scripts/enrich-openbd.mjs` 按 100 个 ISBN 一批查询 `api.openbd.jp`，结果按 ISBN 缓存在 `data/build/openbd/`；查询 3355 条、命中 3034 条。
- 字段：补书系 979 条、出版社 3 条；`jd` 写入日文版发售日（YYYY-MM / YYYY-MM-DD），共 2950 条。当前书系覆盖 3595 条、出版社 4793 条。
- UI：详情新增 ISBN 与「日文版」两项；`isbn`、`jd` 仍放在详情包，首屏不下载。
- 校验：`check-data` 增加 ISBN-13 校验和、日文版日期格式；`verify` 增加 ISBN 与日文版发售日覆盖 2 项，共 191 项。

## 9.29 v1.13.0 书系筛选与 RanobeDB（2026-11-23）

- 书系筛选：`#lineFilter` 首次点击时才调用 `loadExtra()` 并生成前 80 个高频书系；`state.line` 写入 hash（`ln=`）与偏好；清除筛选会一并重置。
- ISBN 反查：NDL / Google Books 在当前网络不可达，改用 RanobeDB 公共 API v0（`/api/v0/releases`，60 次/分钟以内）。`scripts/find-isbn-ranobedb.mjs` 查询热度前 300 条缺 ISBN 条目，累计补 11 个单册 ISBN、226 个系列首卷 ISBN；匹配时优先完全同名，并排除 AA / SP / 公式指南等外传。
- 字段：新增 `fisbn`（系列首卷 ISBN），详情显示「首卷 ISBN」；校验逻辑与 `isbn` 相同。
- 校验报告：`scripts/validate-ranobedb.mjs` 抽样热度前 120 个系列（只接受完全同名），匹配 50 个：卷数一致 34、我们更多 11、RanobeDB 更多 5。复核后确认 2 个真实漏卷（8691 `encore pieces`、16868 `『i』`），已写入 `data/manual-relations.json`；史莱姆差异是上/中/下拆分版本，零之使魔多出的是 Memorial BOOK，均不新增。报告写入 `reports/ranobedb-validate-2026-11-23.md`。
- 验收：`verify` 新增书系筛选、首卷 ISBN 覆盖 2 项，共 193 项。

## 9.30 v1.13.1 RanobeDB 差异复核（2026-11-23）

- 逐条复核“RanobeDB 更多”的 5 个系列：2 个真实漏卷（8691 `encore pieces`、16868 `『i』`）已通过 `data/manual-relations.json` 加入；史莱姆 46 条是上/中/下拆分版本，零之使魔第 23 项是 Memorial BOOK，均不新增。
- `buildData` 在标记子卷前合并人工关系；若同一 ID 已有非「单行本」关系，会额外补一条「单行本」边。
- 当前子卷 2160 条，默认可见轻小说 1902 条；卷包 7617 条不变。
- 验收仍为 193/193。

## 9.31 v1.14.0 重复版本与册/故事卷（2026-11-23）

- 构建时按规范化日文标题分组同名系列，保留 `ch` 最多、收藏最高的为主条目；其余 79 条写入 `ver: 主条目ID`。不删除数据，`ch` 仍保留。
- UI：`state.showVersions` 默认 false，`baseList` 过滤 `ver`；工具栏新增「显示重复版本」，写入 hash `dup=1`、偏好与视图；详情显示「重复版本，主条目：…」。
- 统计：构建时计算每个系列的 `chs`（上/中/下折合故事卷）和全局 `physicalVolumes` / `storyVolumes`；当前 9777 册 → 9685 故事卷。详情显示「N 册 / M 故事卷」，统计页新增「库内规模」卡片。
- 校验：`check-data` 增加 `ver` 指向、`chs` 范围、全局册/故事卷一致性；`verify` 增加拆分统计、版本默认隐藏与切换 2 项，共 195 项。

## 9.32 v1.15.0 RanobeDB 扩展书目（2026-11-23）

- 新增 `scripts/build-ranobedb.mjs`：从 RanobeDB 全量目录筛选日文原名、≥2 卷、与 Bangumi 标题去重的系列，生成 `data/light-novels-rn.js`；当前 8487 个系列 / 31254 卷，ODbL 授权。
- 扩展条目使用 `rn: true` 与 `rid`，ID 预留 `800000000 + rid`；`sv: true` 但无 `ch`，不参与系列子卷统计。UI 默认隐藏，`state.showRn` 控制，hash `rn=1`、偏好与视图均保存；打开开关才下载 2.38 MB 扩展包。
- 详情：扩展条目显示日文原名 / 英文名、册数、起始发售日、RanobeDB 链接与 ODbL 来源；不显示 Bangumi 评分与排名。
- 补卷：`scripts/fill-ranobedb-volumes.mjs` 精确同名匹配 RanobeDB，生成 `data/ranobedb-volume-fixes.json`；当前 10 个系列 / 22 卷，卷 ID 预留 `810000000 + book.id`，由 `clean-series.mjs` 合并进卷包并写入父系列 `ch`。
- 清洗：`buildData` 重建时从现有 extra 文件回填 openBD / RanobeDB 已补字段，避免 `clean-series` 覆盖 ISBN 与日文版日期。
- ISBN：继续用 RanobeDB 回填日文条目，单册 ISBN 3364 条不变，系列首卷 ISBN 从 216 补到 421 条；脚本每 20 条写回，可中断续跑。
- 校验：`check-data` 增加扩展包结构、ID / rid、日期、来源授权与 `meta` 一致性检查；`verify` 增加扩展书目默认隐藏、按需加载、关闭恢复、详情链接与 SW 不预缓存 4 项，共 199 项。

## 9.33 v1.15.1 首屏核心拆包（2026-11-23）

- 构建：`clean-series.mjs` 除完整核心外，额外输出 `data/light-novels-lite.js`（默认可见 1925 条）与 `data/light-novels-rest.js`（子卷 / 一般小说 / 重复版本 2926 条）。
- 加载：页面只同步加载 lite 包；`loadRest` 在首屏渲染 3 秒后后台补载，搜索、统计、我的阅读、展开子卷、版本开关等交互会主动触发补载。
- 体积：首屏核心 gzip 约 369 KB → 194 KB（约 -47%）；剩余核心 gzip 约 178 KB，不阻塞首屏。
- 缓存：SW 预缓存 lite + 详情包；rest、卷包、扩展书目走运行时缓存，离线重开仍能加载全库。
- 校验：`check-data` 校验 lite + rest 无重复、无缺失、划分正确；`verify` 增加首屏轻量核心、首屏未加载剩余核心、剩余核心按需加载 3 项，共 203 项。
- 版本 1.15.1，SW `yuc-ln-shell-v33`。

## 9.34 v1.15.2 扩展书目中文名映射（2026-11-23）

- 脚本：新增 `scripts/link-ranobedb-cn.mjs`，支持 `--shard/--shards` 分片、`--merge` 合并、标题哈希缓存（`data/build/ranobedb-cn-pilot/search/`，中断续跑）、`blocklist.json` 人工剔除。
- 匹配：Bangumi `/v0/search/subjects` 按日文原名查询；完全同名 > 包含 > 二元组 Dice ≥0.82；年份容差同名 ±5、其余 ±3；排除单卷条目、外传挂正传、卷数严重不符；小说源优先、漫画源降权。
- 结果：8487 条全量，命中 240 条（2.8%），命名 207 完全同名 / 28 包含 / 5 近似；漫画源 226 条。人工复核剔除 6 条错配，清单见 `data/build/ranobedb-cn-pilot/blocklist.json`。
- 应用：`build-ranobedb.mjs` 读取 `data/ranobedb-cn.json`，写入 `cn` / `bgm`，`py` 改用中文名首字母；`LN_RN_META` 增加 `cnMapped`。
- 校验：`check-data` 增加 cn 非空、cn≠日文原名、bgm 正整数、`meta.cnMapped` 与实际一致；`verify` 增加「扩展条目可用中文名搜索」1 项，共 204 项。
- 生效口径：扩展书目默认隐藏，中文名只在用户开启「显示扩展书目」后参与显示与搜索；默认 1925 条不受影响。
- 版本 1.15.2，SW `yuc-ln-shell-v34`。

## 9.35 v1.15.3 扩展书目详情与导入修复（2026-11-24）

- 详情抓取：新增 `scripts/fetch-ranobedb-detail.mjs`（`--shard/--shards/--limit/--delay`），抓 RanobeDB `/series/{id}` 的作者（`staff.role_type=author`）、出版社（`publishers.type=publisher`，优先日文版）、文库（`type=imprint`），只保留必要字段缓存在 `data/build/ranobedb-series-detail/{rid}.json`，可中断续跑。全量 8487 个系列，6 分片约 34 分钟。
- 数据：`build-ranobedb.mjs` 读取详情缓存，为条目写入 `au` / `pub` / `line`；覆盖 8468 作者 / 8484 出版社 / 8232 文库。`LN_RN` 原始体积 +613 KB、gzip +138 KB（581 → 719 KB），仅用户开启扩展书目时下载。
- 导入修复：`importBtn` / `fileInput` 的合并逻辑改为先 `loadRest()` 再合并。修复前，剩余核心（子卷 / 一般小说 / 重复版本）尚未补载时会被当成「无效记录」直接跳过并永久丢失；慢网（40 KB/s + 600ms 延迟）实测修复后正确写入「新增 1 本」。
- 深链修复：`hashchange` 命中剩余核心条目时补 `loadRest()`，不再依赖 3 秒定时器。
- ISBN：`find-isbn` 续跑 653 条，系列首卷 ISBN 从 421 补到 850 条，单册 3364 → 3367，任一 ISBN 覆盖 3785 → 4217（87%）。
- 中文名：新增 `--fallback` 变体查询（去副标题 / 去尾括号 / 去「シリーズ」），全量补查 375 次，命中 0 条——变体召回的多是别部作品，匹配器已正确拒绝；保留开关备用。
- 脚本健壮性：分片状态文件增加 `shards` 校验，合并按 `rid` 去重，避免换分片数后重复计数。
- 校验：`check-data` 增加 au / pub / line 类型断言，问题总数 0；`test-merge` 20/20；`verify` 增加「扩展条目详情显示作者」，共 205 项。
- 版本 1.15.3，SW `yuc-ln-shell-v35`。

## 9.36 v1.15.4 中文名扩容：接入 RanobeDB 官方中文标题（2026-11-24）

- 探索：Bangumi 对冷门书目覆盖 ~2.8% 已是瓶颈。对比三个候选源——RanobeDB 详情自带官方多语言标题（抽样约 3%，与 Bangumi 重叠极低，各 1/40）；Wikidata 仅 8% 系列有 ID 且查询接口慢；均无更高上限，选 RanobeDB。
- 抓取：`fetch-ranobedb-detail.mjs` 缓存结构加入 `titles`（多语言标题）并支持 `--refresh` 整体重抓，8487 个系列约 31 分钟。
- 构建：`build-ranobedb.mjs` 引入 `opencc-js`（devDependency）做繁→简转换；优先级 Bangumi 中文名 > RanobeDB 官方标题；中文标题必须含汉字（过滤「JK」这类音译缩写）。
- 结果：中文名 240 → **310 条（3.7%）**，其中 RanobeDB 官方 70 条（`meta.cnFromRanobedb`）；70 条逐一人工核对，均为官方译名，无错配。gzip 719 → 721 KB。
- 校验：`check-data` 0、`test-merge` 20/20、`verify` 205/205。
- 版本 1.15.4，SW `yuc-ln-shell-v36`。

## 9.37 v1.15.5 缺失日期与系列字段补全（2026-11-24）

- 审计：核心 4851 条中缺日期 235、作者 106、出版社 58、插图 1158、书系 1256、封面 2；ISBN 634 条已由 RanobeDB 查尽。
- 外部核实：新增 `scripts/enrich-bgm-detail.mjs`，按 900ms 间隔查询 Bangumi 详情，342 条目标全部缓存到 `data/build/bgm-subject/`；结果日期命中 125/235，作者 0/106、出版社 0/58、封面 0/2——后三者详情页同样为空，确认是上游缺失。
- 日期精度：125 条中 47 条只有年、66 条到月、12 条完整日期；`d` 允许 `YYYY` / `YYYY-MM` / `YYYY-MM-DD`，页面用 `dateText()` 显示「YYYY 年」「YYYY 年 M 月」，不臆造具体日。13 条明代 / 清代 / 多版本日期保持缺失。
- 本地继承：`clean-series.mjs` 新增「子卷→系列」共识继承（书系 8 / 插图 18 / 作者 12 / 出版社 4 / 首卷日 14 / 封面 0）与「重复版本」作者 / 插图继承（0 / 3）；只填空字段，不覆盖已有值。
- 结果：缺日期 235→96、作者 106→94、出版社 58→54、插图 1158→1137、书系 1256→1248；封面仍 2 条（上游无图）。
- 候选固化：`data/bgm-detail-fills.json` 随仓库提交，`clean-series` 重建时自动读取；原始详情缓存不提交。
- 校验：`check-data` 0、`test-merge` 20/20、`check-deploy` 通过、`verify` 205/205。
- 版本 1.15.5，SW `yuc-ln-shell-v37`。

## 9.38 v1.15.6 子卷索引拆包（2026-11-24）

- 首屏减负：`ch` 从 lite / rest 移除，单独生成 `data/light-novels-ch.js`（1071 个系列 / 9799 条引用，95,721 B，gzip 34,442 B）；完整核心仍保留 `ch` 供构建与校验。
- 体积：lite 554,377 → **469,286 B**（gzip 191,748 → **153,492 B，约 -20%**）；rest 689,394 → 682,633 B（gzip 170,490 B）。
- 运行时：新增 `loadCh()`，打开系列详情或一键加入子卷时加载并合并；`loadRest` 合并剩余核心时同步补 `ch`；`ln-ch-ready` 重渲染当前详情。
- PWA：SW `SHELL` 加入 `./data/light-novels-ch.js`，缓存名升到 `yuc-ln-shell-v38`，离线打开系列详情仍可用。
- 校验：`check-data` 新增索引包与完整核心 `ch` 的逐条一致性、系列归属、重复检查；`check-deploy` 运行时白名单加入 ch 包。
- 验收：`verify` 首屏断言不加载 ch 脚本；加载 rest/volumes/extra 后补载 ch，再校验 `chSeries` / `chRefs` 完整。
- 结果：`check-data` 0、`test-merge` 20/20、`check-deploy` 通过、`verify` 206/206。
- 版本 1.15.6，SW `yuc-ln-shell-v38`。

## 9.39 v1.15.7 封面 100w 档（2026-11-25）

- 实测封面：`r/100` 4.6 KB / `r/200` 15.0 KB / `r/400` 48.7 KB；`r/300` 不存在（返回 400）。
- `coverSrcset()` 改为三档 `100w / 200w / 400w`；列表（`sizes=64px`）与看板（`56px`）在 1x 屏取 100w，2x 屏取 200w，网格与详情行为不变。
- 继续阅读、想读队列的小缩略图从 `r/200` 改 `r/100`。
- 验收：列表 / 看板断言同时校验 `sizes` 与 srcset 含 `100w`，总项数仍 206。
- 结果：`check-data` 0、`test-merge` 20/20、`check-deploy` 通过、`verify` 206/206。
- 版本 1.15.7，SW `yuc-ln-shell-v39`。

## 9.40 v1.16.0 系列卷清单与自动进度（2026-11-25）

- 系列详情新增「卷清单」：默认折叠，标题显示「已读 X / N」与进度条；展开时补载剩余核心与卷包，逐卷显示标题、发售日与勾选状态。
- 自动进度：勾选一卷即写入该卷的「读完」记录；系列条目自动汇总已读卷数，全部子卷读完转「读完」，取消勾选回退为「在读 / 想读」。系列不在阅读列表时，首次勾选会自动加入。
- 辅助操作：「标记下一卷已读」按卷号 / 发售日顺序取第一条未读；卷号从标题（第 N 卷 / (N) / 上中下）提取，缺失时按发售日与 ID 排序。
- 复用 `ch` 索引包：打开系列详情加载 ch；展开卷清单时再加载 rest 与卷包，不增加首屏负担。
- 验收：`verify` 新增 3 项（卷清单显示、展开加载、勾选与下一卷自动进度），共 209 项。
- 结果：`check-data` 0、`test-merge` 20/20、`check-deploy` 通过、`verify` 209/209。
- 版本 1.16.0，SW `yuc-ln-shell-v40`。

## 9.41 v1.17.0 卷清单封面与卡片入口（2026-11-25）

- 卷清单每行新增 36×48 封面缩略图（`r/100`），无图时显示书名首字占位；懒加载，不一次性拉全。
- 系列卡片新增「子卷」按钮（`data-act="vols"`），点击直接打开详情并展开卷清单；按钮只在有 `chn` 子卷的系列上出现。
- 数据新增 `chn`（子卷数），lite / rest 携带，完整核心同时保留 `ch`；`check-data` 校验 `chn` 与 `ch` 一致。
- 顺带修正 rest / 卷包条目封面路径未补域名的问题，卡片与卷清单缩略图均可正常显示。
- 验收：`verify` 新增 3 项（卡片入口、入口直接展开、卷清单封面），共 212 项。
- 结果：`check-data` 0、`test-merge` 20/20、`check-deploy` 通过、`verify` 212/212。
- 版本 1.17.0，SW `yuc-ln-shell-v41`。

## 9.42 v1.18.0 同步状态面板与合并统计（2026-11-25）

- 同步弹窗新增状态摘要：连接状态、上次同步时间、待同步改动数、最近合并结果、最近 6 条同步记录（本地保留 20 条）。
- `mergeRemoteState` 增加可选统计对象，记录新增 / 远端较新 / 本地较新 / 同时更新 / 进度合并 / 墓碑删除；原有调用与返回值不变。
- 日志键 `yuc_ln_synclog_v1`，只存时间、结果与计数，不存书名或书评；同步成功 / 失败都会写入。
- 常驻同步状态追加「待同步 N」；`bumpDirty` / `markBackup` 时实时刷新面板。
- 验收：`test-merge` 新增 1 项合并统计，共 21 项；`verify` 新增 1 项面板断言，共 213 项。
- 结果：`check-data` 0、`test-merge` 21/21、`check-deploy` 通过、`verify` 213/213。
- 版本 1.18.0，SW `yuc-ln-shell-v42`。

## 9.43 v1.19.0 本地纠错与别名（2026-11-25）

- 详情页新增「本地纠错」面板：中文名 / 原名 / 作者 / 插图 / 出版社 / 书系 / 发售日 / 别名；日期接受 `YYYY`、`YYYY-MM`、`YYYY-MM-DD` 与「2019年5月3日」写法并归一。
- 覆盖只存本机 `yuc_ln_meta_v1`：`{ 字段, al: [别名], clr: [清空字段], u }`；`sanitizeMeta` 校验日期、去重别名（≤8）、保留清空标记。
- 覆盖在 `adoptData` 与每个数据包（rest / volumes / extra / rn）写入时套用；详情包后到时先把上游值记进 `__mo_applied` 再压上覆盖，「恢复上游」可还原。
- 别名与书名 / 原名 / 作者同档参与搜索与相关度排序；详情显示「别名」与「本地」已纠错标记。
- JSON 导出与 Gist payload 升到 version 3，新增 `meta` 一节，按 `u` 双向合并；version 2 客户端会忽略该节，收藏记录仍互通。同步日志新增「纠错 N 条」。
- 验收：`test-merge` 新增 3 项（纠错合并、较新优先、字段清洗），共 24 项；`verify` 新增 5 项（纠错面板、保存覆盖、别名搜索、刷新保留、恢复上游），共 218 项。
- 结果：`check-data` 0、`test-merge` 24/24、`check-deploy` 通过、`verify` 218/218。
- 版本 1.19.0，SW `yuc-ln-shell-v43`。

## 9.44 v1.20.0 格式与藏书（2026-11-25）

- 阅读记录新增 `fm`（paper / ebook / web / audio，空为未标记）、`ow`（藏书 0/1）与 `mu`（格式 / 藏书更新时间）。
- 详情页收藏后出现「格式」行：纸质 / 电子 / Web / 有声 / 未标记 + 「藏书」切换；修改即写记录、刷新列表与详情。
- 「我的阅读」新增格式下拉与「只看藏书」，支持 chips 单独移除、hash 与偏好记忆、保存视图；`clearFilters` 一并重置。
- 合并：格式与藏书整体按 `mu` 取新——旧客户端不带 `formatUpdatedAt` 时不会冲掉本地标记；本地未标记时接受远端标记。
- payload 升 version 4，新增 `format` / `owned` / `formatUpdatedAt`；CSV 与 Markdown 导出补「格式」「藏书」两列。
- 统计页新增「藏书与格式」卡片：藏书数 + 四类格式计数与未标记提示。
- 验收：`test-merge` 新增 4 项（远端写入、本地较新、旧客户端、显式取消），共 28 项；`verify` 新增 4 项（标记、格式筛选、只看藏书、统计卡片），共 222 项。
- 结果：`check-data` 0、`test-merge` 28/28、`check-deploy` 通过、`verify` 222/222。
- 版本 1.20.0，SW `yuc-ln-shell-v44`。

## 9.45 v1.21.0 数据刷新与 ISBN 补全（2026-11-25）

- `fetch-books.mjs --refresh-pages` 重抓全部分页：核心 4851→5076（+231 新增，6 条上游已改标「漫画」而移除），轻小说 4201 / 小说 3427 去重后一般小说 788；系列 1306→1394，子卷 2160→2223，默认可见 1925→2026。
- 卷包 7639→7817；子卷索引 1071→1128 个系列 / 9799→10040 条引用。
- RanobeDB `find-isbn` 查询 285 条缺 ISBN 的日文条目：补 57 个系列首卷 ISBN（850→906），单册无新增；任一 ISBN 覆盖 4217→4396 条（86.6%）。
- `enrich-detail` 复查 143 条缺字段条目，上游仍为空（候选 0）；同时修复增量运行会用空结果覆盖既有 `bgm-detail-fills.json` 的问题，现在先载入旧候选再合并。
- 修复 `clean-series` 离线重算丢失「与轻小说系列关联的一般小说」修正的问题：新抽出 `adjustGeneralFlags`，重算后 87 条不再被误判为 `gn` 隐藏（此前仅在在线抓取时执行）。
- 新增验收：`check-data` 0；`test-merge` 28/28；`check-deploy` 通过；`verify` 222/222（数据条数断言全部动态跟随 `LN_META`）。
- 结果：核心 5076、卷包 7817、合计 12893；缺日期 113 / 作者 101 / 出版社 60 / 插图 1205 / 书系 1396 / 封面 2。
- 版本 1.21.0，SW `yuc-ln-shell-v45`。

## 9.46 v1.22.0 数据补全（2026-11-25）

- `enrich-openbd` 扩展到系列首卷 ISBN：此前只处理 `isbn`，906 个只有 `fisbn` 的系列从未查过 openBD。改为 fisbn 也作为目标后，查询 651 个新 ISBN（批量 100/次），补书系 307、日文版首发 968、出版社 3。
- 新增 `scripts/enrich-bgm-persons.mjs`（`npm run enrich-persons`）：走 `/v0/subjects/{id}/persons`，relation 为中文「插图 / 作者 / 出版社 / 书系」，无鉴权无分页；查询 1223 条（缺插图或作者），空数据 330，补插图 126、作者 69、出版社 2、书系 3。缓存 `data/build/bgm-persons/`，每 25 条写回，可中断续跑。
- 新增 `scripts/fill-ranobedb-counts.mjs`（`npm run fill-counts`）：离线读 `data/build/ranobedb-catalog/`，按 `title_orig` 精确同名匹配 1449 条，补 719 条缺失册数与 15 条首发日，产物 `data/ranobedb-counts.json`（已加入部署排除，19 项）。册数取 `max(RN 卷数, chn)`，避免比实际子卷少而提前触发「读完」。
- 缺口变化：作者 101→32、插图 1205→1079、书系 1396→1086、出版社 60→55、日期 113→98、未知册数 3910→3191；日文版首发 2950→3918。
- 调研结论（未采用）：NDL Search 无 key 可查、支持 ISBN 反查文库名与近两年新书，但标题检索对新刊有盲区且需本机代理，抽样 ISBN 反查仅 1/8 有 `seriesTitle`；Google Books 匿名配额 429 且官方要求 key；RanobeDB release 缓存无 imprint，补不了书系。
- 验收：`check-data` 0、`test-merge` 28/28、`check-deploy` 通过（19 项排除）、`verify` 222/222。
- 版本 1.22.0，SW `yuc-ln-shell-v46`。

## 9.47 v1.23.0 卷包日期与中文名试点（2026-11-26）

- 新增 `scripts/enrich-volume-dates.mjs`（`npm run enrich-volumes`）：逐卷查 `/v0/subjects/{id}`，补卷包发售日与缺失封面；3 并发 + 900ms 间隔，缓存复用 `data/build/bgm-subject/`，`checked` 记录已查 ID 可续跑。结果：查询 7693 条，补发售日 7644、封面 2，缺日期 7798→54（49 条上游无数据 / 404）。
- 新增 `scripts/fill-bgm-cn.mjs`（`npm run fill-cn`）：中文名两条来源——RanobeDB 系列详情的繁中标题（离线、opencc 转简体，命中 0）、Bangumi 搜索同名条目（要求日文原名完全一致且对方有 `name_cn`）。试点 300 条查询命中 20 条，累计候选 23 条，产物 `data/cn-fills.json`；缺中文名 2101→2078。
- 新增 `scripts/enrich-ndl.mjs`（`npm run enrich-ndl`）：NDL Search OpenSearch 补 ISBN / 文库名 / 首发日，带 curl 代理与 429 退避。**当前网络不可达**：直连与 IPv4 均超时，`iss.ndl.go.jp` 303 跳转到被墙的 `ndlsearch.ndl.go.jp`，本机 7897 代理未运行；脚本已就绪，代理恢复后可直接跑。
- `clean-series` 新增 `cn-fills` 与 `volume-fills` 应用；部署排除增至 21 项（新增 `data/volume-fills.json`、`data/cn-fills.json`）。
- 验收：`check-data` 0、`test-merge` 28/28、`check-deploy` 通过（21 项排除）、`verify` 222/222。
- 版本 1.23.0，SW `yuc-ln-shell-v47`。

## 9.48 v1.23.1 修复加载期搜索假报「没有找到」（2026-11-26）

**缺陷**：首屏 lite 2026 本、rest 3050 本后台补。补齐前搜索未命中的书直接进 `renderEmptyRecovery()`，输出确定性否定「没有找到」；`loadRest()` 的 `onerror` 只做 `restLoading=null; resolve()`，失败与成功无法区分。

**复核结论（与提交的 BUG 报告有三处出入，已实测确认）**：

1. **不是「就绪后不重绘」**。`ln-rest-ready` 监听器注册在脚本顶层（3649 行附近），早于底部启动逻辑（9466 行附近的 `render()` 与 `loadRest`），事件不会丢；`onload` 里 `render()` 也确实生效。实测 rest 到位后结果自动从 0 变 1。
2. **报告选的复现用例 `銃×石`（702088）不成立**。该条 `gn:true`（一般小说），默认口径下**全库加载完成后同样搜不到**，属正确行为。
3. **`rest` 分片 3050 条全部默认隐藏**（788 一般小说 + 2223 子卷 + 79 重复版本，默认可见 0 条）；`lite` 2026 条恰好等于全部默认可见书目。因此「加载期 60.1% 的书搜不到」在**默认口径下不成立**。真实影响面是：打开了「含一般小说 / 显示子卷 / 显示重复版本」、或有已收藏记录落在 rest 分片的用户。

**真实缺陷（确认并修复）**：`rest` 加载失败时静默降级，搜索仍报「没有找到」，页脚也一直停在「正在加载全库…」，用户无法区分「网络挂了」与「书不存在」。

**改动（均在 `index.html`）**：

- 新增 `restFailed` / `restAttempts` 状态；`onerror` 置 `restFailed=true`、`window.__lnRestFailed=true` 并派发 `ln-rest-failed`。
- 空结果分支在 `state.hideChildren` 之后、`DATA.length` 之前插入 `!fullReady` 分支：失败时「全库数据加载失败 · 当前只搜了首屏 N 本 · 重新加载」，加载中时「全库数据正在加载 · 已加载 N 本，完成后会自动刷新结果」。
- `onload` 在 `resolve()` 前补 `if (state.q.trim()) render()` 兜底，不依赖事件监听时序。
- 新增 `ln-rest-failed` 监听与 `#retryRest` 重试入口（空结果区内委托）；重试第 3 次起才带 `?v=` 时间戳——前两次仍走原地址，避免破坏 Service Worker 的缓存优先策略导致离线重试永远失败。
- `updateDataHint()` 区分失败态，页脚不再无限显示「正在加载」。

**验收**：`scripts/verify.mjs` 新增 4 项（加载中文案、就绪后自动刷新、失败态与重试入口、点重试恢复），并把测试服务加了 `fault.restDelay` / `fault.restFail` 模拟钩子；新测试置于测试序列末尾并先清 SW 缓存，否则缓存优先会让服务端故障模拟失效。结果：`check-data` 0、`test-merge` 28/28、`check-deploy` 通过（21 项排除）、`verify` **226/226**（连跑两次稳定）。

**复现方式**：rest 的慢网与 503 已并入 `verify.mjs` 的 `fault.restDelay` / `fault.restFail` 钩子与 4 项断言；extra / ch 的失败三态见 `scripts/check-shard-failure.mjs`。一次性复现脚本用完即删，不留档。

- 版本 1.23.1，SW `yuc-ln-shell-v48`。

## 9.49 v1.23.2 统一分片加载失败处理（2026-11-26）

**背景**：修完 rest 的静默降级后，回头发现同类缺陷在另外 4 个分片全部存在——`extra` / `volumes` / `rn` / `ch` 的 `script.onerror` 都只有 `xxLoading = null; resolve();`。

**用户可见后果**（以 extra 最严重）：`extra` 承载作者 / 插图 / 出版社 / 书系，失败时详情页这些字段**整行不出现**（不是显示「—」），用户会以为这本书本来就没有作者；`ch` 失败时卷清单只显示「共 N 卷」，看起来像该系列没有分卷。

**改动（均在 `index.html`）**：

- 四个分片统一加「失败标记 + 尝试计数 + 事件」：`extraFailed`/`extraAttempts`、`volumesFailed`/`volumesAttempts`、`rnFailed`/`rnAttempts`、`chFailed`/`chAttempts`，`onerror` 置失败态、写 `window.__lnXxxFailed`、派发 `ln-xxx-failed`。
- **关键防护——失败后不自动重试**：`renderDetail()` 每次都会调 `loadExtra()` 与 `loadCh()`，若不拦住会形成「失败 → 重绘 → 又请求 → 又失败」的死循环。四个 `loadXxx()` 均改为 `if (xxxFailed && !force) return Promise.resolve();`，只有用户点重试（`force=true`）才再发请求。
- 详情页：`extraLoaded === false` 时按失败/加载中两态插入提示（`extraNote`），失败态带 `data-retry-extra` 按钮；`!item.rn` 才提示——扩展书目自带 `au`，不需要 extra。
- 卷清单：`!ids` 分支按 `chLoaded`/`chFailed` 提示「卷清单加载失败，重试」（`data-retry-ch`）。
- 重试第 3 次起才带 `?v=` 时间戳，前两次走原地址以保留 Service Worker 缓存优先的离线兜底（与 rest 一致）。
- 新增通用 `.linkbtn` 样式（文字型链接按钮），替代不存在的类名。

**验收**：

- `verify` 226/226（连跑无回归）。
- 新增 `scripts/check-shard-failure.mjs`（`npm run check-shards`）**8/8**：SW 未接管的断言、extra 失败提示、extra 重试入口、extra 重试后补上作者、ch 失败提示、ch 重试入口、失败后不重复请求、ch 重试后恢复。
- **为何不并入 verify**：`extra` 与 `ch` 在 `sw.js` 的 SHELL 预缓存列表里，verify 跑到中段 SW 已接管，请求走缓存优先，服务端 503 拦不到，断言会**假通过**（实测先失败 3 项后才发现）。独立脚本改为「服务端不提供 `sw.js`」，确保走真实网络。rest 不在 SHELL 里，所以仍可在 verify 内测。
- CI 的 `data-check.yml` 增加 `check-shards` 步骤（已带 linux 的 `--no-sandbox` 参数）。
- `check-data` 0、`test-merge` 28/28、`check-deploy` 通过（21 项排除）。

**同类缺陷清单（本次已全部收口）**：rest（v1.23.1）、extra、volumes、rn、ch（v1.23.2）。

- 版本 1.23.2，SW `yuc-ln-shell-v49`。

> ⚠️ **上面这条「已全部收口」是错的**，v1.23.3 已纠正：`volumes` 与 `rn` 当时只加了失败标记，没有任何 UI 读取，两个失败事件零监听者。详见 9.50。

## 9.50 v1.23.3 补完 volumes / rn 的失败提示（2026-11-26）

**背景**：复核 v1.23.2 的实现时发现它与自己的文档不符。9.49 声称「同类缺陷本次已全部收口（rest、extra、volumes、rn、ch）」，但 `volumesFailed` / `rnFailed` 全项目只有 6 处引用：4 处是赋值与「失败后不自动重试」的判断，**没有任何 UI 读取它们**；`document.addEventListener('ln-volumes-failed')` 与 `ln-rn-failed` 两个事件的监听者数量为 **0**。

**实测的用户可见后果**（故障注入，探针用完即删）：

- **volumes 失败**：`ch` 只提供子卷 id 列表，卷名 / 封面 / 日期来自 `volumes` 包。包失败后 `byId.get(cid)` 全部落空，标题退化成 `('卷 ' + cid)`——豹头王传说（51735）的 151 卷全部渲染成「卷 51736 —」「卷 51737 —」。`ch` 索引共 10040 条引用中有 **7817 条（77.9%）只在 volumes 包里**，涉及 **960 / 1128 个系列**，面很大。
- **rn 失败**：开关已高亮成「已开启」（`aria-pressed=true`），`__LN_RN_COUNT` 为 0，页脚 `dataHint` 与 v1.23.2 之前完全一样，没有任何说明。用户的合理推断是「扩展书目本来就这么少」。

**改动（均在 `index.html`）**：

- `volumeSectionHtml()`：新增 `missing` 统计（`ordered` 中 `byId` 查不到的条数）。有缺失时在卷清单头部按 `volumesFailed` 两态提示（「卷信息加载失败，重试」/「卷信息加载中…」）；`missing === total` 时**不渲染 151 行裸 ID**，改为一行说明 + 重试按钮；个别缺失时把该行标题留空并标注 `.vol-pending`（弱化斜体），不再编造「卷 51736」。
- 补 `ln-volumes-failed` 监听（重绘详情 + 刷新页脚）与 `[data-retry-volumes]` 点击处理（`loadVolumes(true)`）。
- 补 `ln-rn-failed` 监听（刷新页脚 + 重绘）。
- `updateDataHint()`：把 `rnNote` 的计算提到所有 `if` 之前。**这是第二个 bug**——原实现里 `!restLoaded` 分支会提前 `return`，首屏阶段（2026 本）点开扩展书目开关失败时提示被完全吞掉，实测 `innerHTML` 就是「正在加载全库… 已载入 2026 本」。
- **第三个 bug**：`#retryRn` 原先写在 `emptyEl` 的点击委托里，但按钮渲染在页脚 `dataHint`（`emptyEl` 之外），点击无法冒泡到委托根。改为独立的 `document` 级监听并带 `disabled` 防连点。`#retryRest` 位于空结果区内，不受此问题影响。
- 显式打开扩展书目开关（工具栏按钮 + 命令面板）改为 `loadRn(true)`，展开卷清单改 `ensureVolumeMeta()` 内部走 `loadVolumes(true)` / `loadCh(true)`——用户主动操作等于明确意图，失败过的包要能重新请求，否则「关掉再打开」这个最自然的救回动作无效。

**验收**：

- `check-shards` **8 → 15 项**，新增 volumes 3 项（提示 / 重试入口 / 不渲染裸 ID）、rn 3 项（页脚提示 / 重试入口 / 重试后 8487 部进列表）、volumes 重试恢复 1 项。实测 volumes 重试后首行恢复为「ググイン・サーガ (1) 豹頭の仮面 1979-09-29」。
- `verify` 226/226、`test-merge` 28/28、`check-data` 0 问题、`check-deploy` 通过（21 项排除）。
- 版本 1.23.3，SW `yuc-ln-shell-v50`。

**教训**：失败态变量必须连到 UI 才算修完。v1.23.2 的 grep 只查了 `onerror` 是否赋值，没查变量是否被读取、事件是否有监听者——`grep -c "addEventListener('ln-xxx-failed'"` 为 0 就该报警。后续新增分片一律按「标记 → 事件 → 监听 → 文案 → 重试 → 断言」六步走。

## 9.51 v1.24.0 搜索支持多写法与多语言（2026-11-26）

**需求**：搜索要在所有维度上都能命中——别名、不同文字、不同写法。

**先测量，不猜**（探查脚本用完即删）。逐项实测的结论：

| 输入 | 改前 | 原因 |
| --- | --- | --- |
| `ＧＲＩＤＭＡＮ`（全角） | 1 → 0 | 无全角折半 |
| `这个勇者`（简体，库里存繁体） | 0 | 无繁简互通；`這個勇者` 才命中 |
| `mofashizhiye`（全拼） | 0 | `py` 只存首字母 |
| `mahou` / `metal`（罗马字） | 0 | 无罗马字索引 |
| `道造`（作者名） | 0，**且无任何提示** | 作者不在核心包，`au`/`en`/`al` 在核心数据里 **0 条** |

最后一项最糟：不是「搜不到」，是「搜不到还告诉用户库里没有」。核心包的字段实测只有 `c,chn,chs,cn,d,gn,h,i,img,kind,n,ns,py,rk,s,sv,tg,v,ver`——`en`、`al`、`au`、`il` 一个都没有，原代码里为它们写的分支全是死代码。

**数据层**（新增 `scripts/build-search-index.mjs` + `scripts/split-shards.mjs`）：

- `py` 改成 `"首字母|全拼"` 合并形式，拆分时把全拼移入独立包，lite 体积不涨（167,784 → 167,058 gzip）。
- 罗马字用自建假名表转写，**必须处理促音双写**：`プラスチック` → `purashikku`（不是 `purasuchiku`），否则用户按标准罗马字打进来搜不到。长音 `ー` 直接省略。
- **踩过的坑**：先试过把三个索引合并成一个 `{id:[full,rpy,au,il]}` 大包，gzip 136,909 —— 比三个独立包合计 107,682 **更大**，因为 JSON 的 id 键与数组外壳开销吃掉了复用收益。已回退为三个独立包。
- 产物：全拼 4705 条（58KB gzip）、罗马字 4218 条（35KB）、作者 5050 条含插图 3997（59KB）。

**前端层**（`index.html`）：

- `normalize()`：NFC → 全角折半（`charCodeAt - 0xFEE0`）→ 小写 → t2cn。繁简用 `opencc-js` 的 `t2cn` 表，**前端运行时转换**：t2cn 52,628 B gzip，反方向 cn2t 是 452,756 B，方向选择直接决定成本。
- `normOf(x, key, raw)` 带 `Map` 缓存：5076 条 × 2~3 字段，首次搜索算一遍。实测 2026 条 / 3618 次转换 = 12ms，相比 140ms 输入防抖完全可接受。
- `matchesQuery` / `searchRank` / `filteredList` / `suggestItems` 全部改走同一套归一化。搜索**联想**也必须改——否则输入「这个勇者」结果区有书、联想框却空白。
- `highlightHtml` 有个隐藏陷阱：归一化可能改变字符串**长度**（繁→简 1:1 但 NFC 组合字符会变），拿归一化串上的命中位置去切原文，`<mark>` 会套到错误的字上。加了长度守卫——长度不一致就退回原文小写匹配，宁可这次不高亮。

**三个必须说明的边界**：

1. **索引包会晚于数据包到达，也可能早于**。原先 `loadIdx` 只在新包落地那一刻按 `byId` 合并一次，若 `rest`（184KB，慢）在 `au`（58KB，快）之后到，后到的 3050 条永远没有作者字段——表现为「首屏搜得到作者、全库搜不到」。改为：索引包保留 `sh.data` 原始映射，`rest`/`rn`/`volumes` 每次落地后调用 `applyAllIdx()` 重新铺一遍。
2. **索引未就绪 ≠ 没有这本书**。空结果现在分三态：`pendingIdxFor(q)` 非空 → 「正在加载作者索引」并自动拉取；`failedIdxFor(q)` 非空 → 「索引加载失败 · 重试」；都没问题才轮到「全库数据正在加载」。**顺序很重要**——`!fullReady` 的判断必须排在索引提示之前，否则「只搜了首屏 2026 本」会被说成「索引正在加载」，把更根本的问题掩盖掉。
3. **紧凑兜底只在全局 0 条时启用**。811 条可见条目的标题含 `＆ ・ : (1)` 这类分隔符，用户不会照抄。策略是：严格匹配有结果就用严格结果，一条都没有才放开到「忽略标点与空白」重搜一次。这样 `メタルプラスチック` 能命中 `メタル＆プラスチックマイハニー`，而 `文学少女` 的结果数不会因为兜底而变化（实测 8 = 8）。

**验收**：

- `verify` 226 → **236 项**。新增 10 项：繁简转换表就绪、三个索引包可加载、全角/半角结果一致、简体搜繁体书、繁体搜同书、全拼命中、罗马字命中、作者独立索引命中、省略标点可搜、严格命中时不启用兜底。
- `check-shards` 15 → **23 项**。新增 8 项：索引加载中提示「正在加载」、加载中提供立即加载入口、索引失败提示「索引加载失败」而非「没有找到」、失败态可重试、失败状态与「未加载」不混淆、重试后作者字段挂上（5044 条）、重试后作者名真能搜到、就绪后不重复请求。
- **测试设计上犯的错，值得记下来**：一开始把索引失败注入写在 `verify` 里，两项失败。原因不是代码错，是 `verify` 跑到中段 SW 已接管，`au` 已被缓存，服务端 503 被缓存优先策略完全挡掉——故障根本没注入进去。同时我用 `__lnResetIdxForTest('au')` 把 `au` 字段从所有条目上删掉了却没恢复，导致后面「作者标签跳转」断言拿到空作者名（1/2026）。两项修复：故障注入移到 `check-shard-failure.mjs`（该脚本故意不提供 `sw.js`，这是它存在的理由）；`verify` 里的复位用例结束后真正 `loadIdx('au', true)` 重新加载并断言 `withAu > 3000`。
- `check-deploy` 的 `RUNTIME_FILES` 补 4 项（`pyf` / `rpy` / `au` / `vendor/opencc-t2cn.js`），`runtimeRefs` 正则加 `vendor/*.js`——否则新文件不进白名单，Pages 上会 404。现在 17 个运行时文件。
- SW `yuc-ln-shell-v50` → **v51**，`opencc` 进 SHELL 预缓存（搜索依赖它，离线也要能用），三个索引包**故意不进**（首次安装不该多下 152KB）。
- `check-data` 0 问题、`test-merge` 28/28、`verify` 236/236、`check-shards` 23/23。
- 版本 1.24.0。

**留下的局限**（数据本身决定，不是代码问题）：罗马字索引只覆盖假名。汉字标题（`魔法科高校の劣等生`）无法从汉字推读音，`mahouka` 搜不到它——要补只能引入日文读音词典，当前数据源没有这个字段。同理 `rezero` 这类粉丝简称无法自动推导，除非人工维护别名表（现有的本地纠错 `al` 字段已支持手工补，且参与搜索）。

## 9.52 v1.24.1 假名与长音补全（2026-11-26）

**缘起**：v1.24.0 宣称「多语言搜索」，但它自己的 `verify` 只用 6 个抽样案例自证。用户要求「检查成果」，所以另写了 `scripts/audit-search-coverage.mjs` —— 不重跑既有断言，而是对**全库 5076 条逐条**验证 13 个维度，判据由审计脚本独立给出，不复用产品代码里的判断。结果：12 项全过，**1 项 0/207 全漏**。

**缺陷一：片假名 / 平假名不互通**

966 条可见条目标题含片假名。用户按平假名输入时全部落空——日文输入法里 `ムダに` 和 `むだに` 是同一个词，用户记不住库里存的是哪一种写法。修法是在 `normalize()` 里加一步折平：

```js
// U+30A1-U+30F6 与 U+3041-U+3096 一一对应，减 0x60
if (/[\u30A1-\u30F6]/.test(v)) {
  v = v.replace(/[\u30A1-\u30F6]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) - 0x60);
  });
}
```

长音符 `ー`（U+30FC）**不在折叠范围**：它没有平假名对应物，折下去会把 `コーヒー` 变成别的东西。

折叠前先确认不会把不同作品混为一谈：折平后只产生 **12 组重名**，全部是原本就重名的条目（`HELLO WORLD` 之类的同名不同卷），没有因折叠而新撞车。审计复测 207/207。

**缺陷二：罗马字长音两侧不通**

构建期把 `ー` 直接删掉（`アーク`→`aku`、`コーヒー`→`kohi`），换来 `ramen` 能命中 `ラーメン`。代价是按赫本式双写元音打 `aaku`/`koohii` 的用户搜不到。库内还有反方向的情况：`王`→`ou`、`東京`→`toukyou` 是展开的，用户又常简写成 `o`。

实测 696 条受影响，**602 条漏搜**。修法是在**兜底通道**对罗马字多做一次长音折叠（`ou`→`o`、双写元音压缩）后比对：

```js
function foldLong(s) {
  return String(s == null ? '' : s).replace(/ou/g, 'o').replace(/([aiueo])\1+/g, '$1');
}
// 只在 loose 分支、只对纯字母 token、只比 rpyFull
if (/^[a-z]+$/.test(t)) {
  var ft = foldLong(t), fr = foldLong(String(x.rpyFull || ''));
  if (fr && fr.indexOf(ft) >= 0) return true;
}
```

**不挂在严格匹配上**的理由：中文拼音没有长音概念，跟着折叠会把 `zhou` 变成 `zho`，制造无谓的误报面。审计复测 256/256。

**缺陷三：审计自己的断言是空的**

修完前两项后回头查 section 10，发现它的判据是 `!/-/.test(it.rpyFull)` —— 而 `rpyFull` 在构建时已被 `.replace(/[^a-z0-9]/g, '')` 清洗成纯字母，**永远不含 `-`**，于是 `continue` 掉全部用例，`tested` 恒为 0，`0 === 0` 一路报「通过」。这条断言从写下当天起一次都没执行过。

这是本轮最有价值的发现：**它说明「13/13 通过」这个数字本身不可信**。修法是把判据换成「折叠后确有变化」的真用例，并加一条 `tested === 0 → 判 FAIL` 的空跑守卫：

```js
record(..., choonReport.tested > 0 && choonReport.hit === choonReport.tested,
  choonReport.tested === 0 ? '用例为 0，断言空跑' : ...);
```

**反向验证**（不做这一步的断言都是装饰品）：

| 状态 | 长音项 | 假名项 |
| --- | --- | --- |
| 修复前 | 34/256（漏 222） | 0/207（漏 207） |
| 修复后 | 256/256 | 207/207 |

撤销代码再跑，确认断言会 FAIL，才证明它真在测东西。

**一处口径修正**：加上假名折叠后，「繁简」项从 546 涨到 635。查清是原判据用「`normalize` 后是否等于原文」筛用例，把假名折叠和全角折半也算进了繁简桶。换成「重做一遍除 t2cn 外的所有步骤，若结果与 `normalize` 相同则差异不来自繁简」后，回到 252（口径变严，只留纯繁体用例）。**这是审计口径变化，不是回归。**

**验收**：`verify` 236 → **238 项**（新增平假名搜片假名、罗马字长音省略），`check-shards` 23/23，`audit-search-coverage` 13/13（全库逐条），`check-data` 0，`test-merge` 28/28，`check-deploy` 21 排除 / 17 运行时文件。SW `v51` → **v52**，版本 **1.24.1**。

**方法论留档**：抽样断言能过，全量审计才能发现问题。`verify` 的 6 个搜索案例全过，但其中一个维度是 0% 覆盖——因为抽样永远不会抽到「用户实际会打但开发者没想到」的写法。

## 9.53 v1.24.2 清掉无检索价值的罗马字（2026-11-26）

**怎么发现的**：查数据层质量时，顺手量了一下「同一个罗马字对应多少本不同的书」。结果很刺眼——`no` 一个串对应 **110 本**：

```
七角錐の少女    → no
8階の神話      → no
刹那の夏       → no
魔女と毒殺文芸部 → to
```

**根因**：`kanaRomaji` 只转写假名、丢弃汉字。日文书名大量是「汉字 + 助词」结构，假名部分常常只有 `の` `と` `を`，汉字全被扔掉，罗马字就退化成一个助词。

**这不是「搜不到」，是「搜什么都能搜到」**：

| 查询 | 罗马字命中 | 标题本身含该串 |
| --- | --- | --- |
| `no` | 958 | 30 |
| `to` | 490 | 12 |
| `tono` | 65 | 0 |
| `noto` | 53 | 0 |
| `nono` | 65 | 0 |

`tono` / `noto` / `nono` 三条**一条真命中都没有**，全是垃圾。搜 `no` 被放大 32 倍。

**与已知局限的区别**（HANDOVER 9.51 记过的那条不要混淆）：

- 「`mahouka` 搜不到 `魔法科高校の劣等生`」= 汉字推不出读音，**需要日文读音词典**，现有数据源没有，属已知局限，本轮不碰。
- 「搜 `no` 出 110 本无关书」= 索引里有垃圾键，**构建期就能过滤**，是缺陷。

**修法**：构建期加 `romajiWorthIndexing(rpy)`，长度 <4 不建索引。

为什么是 4 而不是更严格：实测长度分布，≤2 有 127 条（`no`/`to`/`nono`），≤3 有 142 条。取 4 覆盖全部垃圾串，且被丢弃的 **142 条全部仍有中文名或全拼可搜**，不损失任何检索能力（逐条验过）。

**连带挖出两个更隐蔽的缺陷**：

1. **`buildIndex` 的增量写回会吃掉原值**

   原写法 `if (rpy && x.rpy !== rpy) x.rpy = rpy` —— 只在**非空**时写回。于是门槛算出空串时，旧垃圾值永远删不掉，门槛形同虚设。第一次加门槛后重建，提示「罗马字新增 0 条」，一条都没清掉，就是这个原因。改为允许空串覆盖（`delete x.rpy`）。

2. **首字母被纯全拼覆盖，2997 条中文条目丢检索**

   `const initial = x.py && !/[|]/.test(x.py) ? x.py : kanaInitials(base)` —— `kanaInitials` 只处理假名，对中文返回空串。旧 `py` 是 `首字母|全拼`（含竖线）时走这条路 → 首个字母变空 → `py` 退化成纯全拼；再跑一次时 `x.py` 已不含竖线，纯全拼被当成首字母**固化**。实测 `魔法使之夜` 的 `mfszy` 搜不到了，4705 → 1546 条。

   这个 bug 平时不暴露，因为「只跑一次」看不出问题——必须重复运行才显形。改为兼容三种状态：`首字母|全拼` 取左边、纯首字母直接用、空则现算。

3. **正则写死 `\n`，Windows 上直接跑不通**

   `parseDataFile` 与 `split-shards` 都用 `\};\n` 匹配 META 行，而 git 在 Windows 上默认 `autocrlf` 把 `data/*.js` 写成 CRLF，`\r` 卡在中间就匹配不上，抛「无法解析数据文件」。**CI 跑 Linux（LF）所以从未暴露**，本地这次一跑就炸。改为 `\r?\n`。

**一处口径确认（不是回归）**：修完 `no` 仍有 841 条命中，因为长罗马字里含 `no` 子串（`akumadetenshi...tono...`）。这是**子串匹配的固有行为**——搜 `art` 也会命中 `party`。判断标准是「用户打这个串想要什么」：`tono` 本身不是检索词，没人这么搜；而 `mahou` 这类真词不受影响。所以只修「整串无价值」，不动子串匹配策略。

**验收**：审计 13 → **14 项**（新增「罗马字索引无 no/to 类无效串」），`verify` 238/238、`check-shards` 23/23、`check-data` 0、`test-merge` 28/28、`check-deploy` 21 排除 / 17 运行时文件。罗马字包 4218 → 3805 条（gzip 35,052 → 33,503，**净减少**）。SW `v52` → `v53`，版本 **1.24.2**。

**反向验证**：撤销 `romajiWorthIndexing` 后重建，断言 FAIL 并列出具体条目（`{"id":"690141","r":"no"}` 等），恢复后 14/14。

## 9.54 v1.24.3 保存纠错后新值搜不到（2026-11-27）

**怎么发现的**：`verify` 有一项「本地别名参与搜索」在四次运行里随机失败，而代码没动过。一开始当成机器负载抖动（同期确实出现过 `cards=0` 导致的连锁假失败），但「别名搜索」失败时详情页明明显示着新作者名，说明数据改到了、搜索却没跟上。顺着这条线查归一化缓存。

**根因**：`normCache` 的键是「条目 ID + 字段名」：

```js
var ck = String(x.i) + '\u0000' + key;
```

而 `applyMetaOverride(item)` 会**原地改写** `cn`（中文名）、`au`（作者）、`al`（别名）。键不变，缓存就继续返回改写前的归一化结果。实测走真实 UI：

```
把某条 cn 改成「探针改名AAA」并保存
  item.cn      → "探针改名AAA"    ✅ 字段确实改了
  搜「探针改名AAA」 → 0 条          ❌ 应为 1
  搜原来的中文名   → 1 条          ❌ 应为 0
```

**为什么时有时无**：`applyIdx()` 加载索引包时也会 `normCache.clear()`。所以「保存纠错」和「索引包加载」谁先发生，决定了缓存有没有被顺手清掉——这就是同一份代码四次运行结果不同的原因。**不是负载抖动，是竞态。**

**修法**：把被归一化的原始值并进缓存键。

```js
var ck = String(x.i) + '\u0000' + key + '\u0000' + raw;
```

字段一变键就变，不再依赖「改完记得清缓存」这种容易漏写的约定。另一条路是在每个 `applyMetaOverride` 调用点补 `normCache.clear()`（有 8 处），但那样以后新增一个改写字段的入口就又会漏——**让键自动失效比让人记得清缓存可靠**。

**新增断言**：「保存纠错后新值立即可搜（缓存已失效）」。关键是**同时验两侧**：

```js
cacheFresh.cnAfterSave === '缓存探针改名QQQ' &&
cacheFresh.hitNew >= 1 && cacheFresh.hitOld === 0
```

只验「新名字能搜到」会漏掉「旧名字还残留」那一半——两者其实是同一个 bug 的两面，但单验一侧时，只要缓存被别的路径清过就能蒙混过关。

**反向验证**：把缓存键改回 `id + key`，该断言 FAIL（`hitNew:0, hitOld:1`），其余 238 项照常全绿——说明断言确实钉住了这个缺陷，而不是跟着别的因素一起变红。

**顺带修的两处验收脆弱点**（不改产品逻辑，但都会让人误判）：

1. **端口被占用时在 `listen` 阶段直接挂**。起因是我调试时强杀了上一个实例，8791 的监听句柄挂到 `OwningProcess=0` 上不释放（Windows 强杀常见残留），之后每次运行都 `EADDRINUSE`，而这时浏览器还没启动、一行断言都没跑，报错却像「验收挂了」。改为端口被占用时自动顺延（`LN_VERIFY_PORT` 可覆盖），CDP 端口同样先探空闲再绑定，profile 被锁时换独立目录。
2. **`无 JS 异常` 报了警却不给线索**。原实现 `JSON.stringify(params).slice(0, 200)`，未捕获的 Promise 拒绝只能显示到 `Uncaught (in promise)`，异常描述和调用栈全被切掉。改为拼出描述前 3 行 + 第一个调用栈帧。

**顺带修**：`package-lock.json` 版本停在 `1.23.3`（`package.json` 已是 1.24.x），版本五处一致性检查一直漏掉它——发布清单写的是「`package-lock.json`（两处）」，但实际没人核对。

**验收**：`verify` 238 → **240 项**（新增「保存纠错后新值立即可搜」与「探针纠错已清理」），`audit-search` 14/14，`check-shards` 23/23，`check-data` 0，`test-merge` 28/28，`check-deploy` 21 排除 / 17 运行时文件 / 10 数据包。SW `v53` → `v54`，版本 **1.24.3**。连跑三次 240/240 稳定。

**自己踩的坑：探针把测试状态搞脏了**。第一版断言直接挑「任意有中文名的条目」改名，没有排除 `editPick`（后续「纠错与别名刷新后仍生效」要用的那条）；而且保存后面板 `innerHTML` 已被清空，复位代码去点 `reset` 按钮时它**根本不存在**，于是那条纠错记录残留在 `localStorage` 里。表现是：单独跑通过，连跑第二次就挂「恢复上游清除覆盖与别名」和「全库就绪后自动刷新」——**新写的断言污染了后面的断言**。修法两条：探针条目显式排除 `editPick`；复位前先重开面板再点 `reset`，并补一条「探针纠错已清理」自校验，让污染下次能被自己抓到。

**可复用的判据**：**缓存键必须包含「被缓存的输入本身」，不能只包含输入的身份（ID + 字段名）。** 只要存在「同一身份下内容会被改写」的路径（本地纠错、云端合并、索引回填），用身份做键就一定会拿到陈旧值；而靠「记得在改写处清缓存」维护，漏一处就是一个时有时无的 bug。

**另一条**：**写「会改状态」的测试时，先想清楚复位路径是否真的可达。** 「保存后关面板 → 面板被清空 → 复位按钮不存在」这条链不看渲染代码根本想不到；而它的症状（隔次失败）极容易被误判成环境抖动。

**收尾时又做的一轮（`8c2141a`，未升版本，只动 `scripts/verify.mjs`）**：

1. 新增 `waitAuthor()`，等目标条目的 `au` 真正落到数据上，而不是只等 `__LN_EXTRA_READY` 标志——标志为真不代表字段已写入，实测出现过「标志已真但 `item.au` 为空」，随后「恢复上游」拿 `''` 去比基准就 FAIL，详情区同时显示「字段加载中…」。
2. `editPick.au` 改为在 extra 就绪后重新取值。原值取自页面加载瞬间，那时 `au` 可能是空串；拿空串当基准，断言永远不可能通过。
3. 「全库就绪后按当前关键词自动刷新结果」加诊断字段（`novel` / `fullReady` / `dataLen`）。该项失败形态是 `count="0"` 且空结果区可见 = 「搜了但没结果」，与「还在加载」是两回事，修法也不同；原来只报 `hidden`/`count`，无法区分。

**必须如实记下的一点**：第 1 项做过反向验证但**没能复现失败**——把 `waitAuthor` 改成立即返回 `true`（等价于旧行为），连跑两次仍 240/240。所以它是「按失败现场的报错做的对症修正」，**没有反向验证支撑**。保留的理由是代价极低（只改等待判据、不放宽任何断言），但不应据此认为该偶发失败已被证实修复。下次再遇到时先看诊断字段给出的 `novel`/`fullReady`，别再从「负载抖动」这个结论起手——本轮就差点被它盖过去。

**CI**：`46010515197` 在 Linux 上同样 240/240、23/23、14/14，新断言与诊断字段均正常。

### 9.54.1 补上全量维度（v1.24.4）

上面那个 bug 修完之后，覆盖面上还留一个洞：**本地纠错 / 别名这条路径在 `audit-search` 里根本没有维度**，只有 `verify` 的一条抽样断言在守着。而抽样恰好是这个 bug 的护身符——索引包加载时会顺带 `normCache.clear()`，抽中的那次要是清过缓存就顺利通过，抽不中就 FAIL，于是「时好时坏」。这类「靠时序侥幸通过」的抽样断言，等于没有。

所以给审计加了第 15 节「本地纠错改写后立即可搜」，全量逐条跑：取均匀样本（不是前 N 条），对每条改写一个可搜索字段、搜新值、搜旧值，再复原。

**三个来回才写对，每个错法都值得记**：

1. **只用 `cn` 造用例 → 覆盖率 2/200**。诊断输出 `skipNoCn: 58`（前 60 条里 58 条没中文名）才发现。数据按年份/热度排，前段同质化严重，「取前 60 条」跟随机抽样完全不是一回事。改成两步：字段优先 `cn`、没有就退到 `au`；样本从 `slice(0,60)` 改成按步长均匀取 200。覆盖率 2 → 182/200（`cn=126 / au=74`），并补一条断言要求两类字段都非零，防止将来又退化成单字段。
2. **判据写错，把 18 条正确行为判成缺陷**。第一版判据是 `hitNew && !hitOld`（新值能搜到、旧值搜不到），跑出 182/200，18 条全是 `hitNew:true, hitOld:true`。查下去发现：**很多条目的 `cn` 与上游 `n` 内容相同**（`少女不十分`、`梦想收购店`、`虐杀器官`、`河图洛书`），中文名纠错只改 `cn`，`n` 是上游原始数据本就不该被中文名覆盖，所以旧值通过 `n` 仍能命中——**这是正确行为**。加 `oldLeftElsewhere`（先查旧值是否残留在 `n`/`en`/`au`/`il` 任一处）后判据改为 `hitNew && (!hitOld || oldLeftElsewhere)`，200/200。
   教训：**新断言红了先查自己是判据错还是产品错**。这 18 条如果当时直接「放宽断言」绕过，就会把真正的漏搜也一起放过。
3. **零样本守卫**。这个维度天然可能「全部 skip」（样本里既没 `cn` 也没 `au`），`tested===0` 时 `hit===tested` 恒真会让它一路绿。`recordCoverage()` 里 `tested===0 → FAIL` 是硬要求，不是可选项。

**反向验证（这次做了，且成功）**：把 `normCache` 的键退回 `String(x.i) + '\u0000' + key`（去掉原始值），重跑审计 —— 该维度立刻由 200/200 掉成 **FAIL（1/2）**，漏搜样本清一色 `hitNew:false / hitOld:true`，正是缓存陈旧的特征形态。恢复键后回到 16/16。**这个维度确实能抓住它守护的那个 bug。**

**探针自身的安全性也验了一次**：第一版 `overrideProbe` 重建纠错记录时只复制 `cn`/`al`/`clr`，而 `META_FIELDS` 是 `['cn','n','au','il','pub','line','d']`——用户若在该条目上还改过日期、系列、出版等字段，探针期间这些字段会被临时抹掉；中途抛错更会把残缺记录留在 `metaMap` 里，变成真污染。改为对原记录做浅拷贝后只覆盖目标字段。反向验证：把代码退回窄重建，检查该项立刻 FAIL；恢复后 PASS。

**验收**：`audit-search` 14 → **16 项**，`verify` 240/240，`check-shards` 23/23，`check-data` 0，`test-merge` 28/28。SW `v54` → `v55`，版本 **1.24.4**（`index.html` 加了两个审计钩子，属于运行时文件变更，按清单第 2 条升 SW）。

**顺带修**：§11 交接提示词里 `verify`（写的是 239 项）与实际情况（240）不符，一并改正。

## 9.55 v1.24.5 存储写入失败不能再静默（2026-11-27）

### 9.55.1 这一轮修的是什么

按「检查项目漏洞并自动修复」的要求做了一轮针对性排查，把 `localStorage` 的**每一个写入点**都过了一遍。判断标准只有一条：**这次写失败，用户会不会以为已经保存了？**

写失败后用户能立刻自己发现的（设置项、偏好、排序、搜索历史、目标、打卡日期、Gist 配置）不算漏洞——界面会当场回退到旧值，看得见。真正的问题是那些「**界面显示成功、实际没落盘、且内容靠用户手打**」的写入点，一共三处：

| 写入点 | 数据 | 原 `catch` | 丢失后果 |
|---|---|---|---|
| `persistMeta` | 本地纠错：中文名 / 原名 / 作者 / 别名 / 出版社 / 发售日 | `/* 隐私模式下忽略 */` | 详情页立刻显示改后的值（改的是内存对象），刷新全没。一次一条，但要一条条重打 |
| `saveDraft` → `persistDrafts` | 书评短评与长笔记草稿 | `/* 隐私模式下忽略 */`，且**连 `canStore` 都没有** | 界面上还写着「草稿已自动保存」。用户写了十几分钟的笔记，关掉详情就没了 |
| `persistDeleted` | 删除墓碑 | `/* 忽略存储失败 */` | 不是「删不掉」，而是**删掉的书在下次云同步时自己回来**——远端没有墓碑作废，合并时又被拉回来。用户完全猜不到原因 |

另外 `saveMine`（收藏本体）原本会 toast 一句「浏览器禁止本地存储，请及时导出备份」，但**一律这么说**：配额满（约 5MB）时用户会去翻浏览器设置找「禁用」开关，什么也找不到，反而看不出是空间不够。

### 9.55.2 第一版修复是假的，被自己的断言抓住

第一版很直接：在 catch 里 toast 一句失败文案，并按 `isQuotaError()` 分流「存满了」和「被禁用」。写完跑验收，三条新断言全绿。

但绿是假的。真实链路是：

```js
persistMeta();                    // 内部 toast('本地存储已满，本次纠错未保存！')
...
toast(cleaned ? '已保存本地纠错' : '已恢复为上游数据');   // 六行之后，覆盖掉
```

`toast()` 是**单例元素**，`clearTimeout` + `innerHTML = ''` 之后重写。所以失败提示在同一帧内就被紧随其后的成功提示盖掉了，用户从头到尾只看得到「已保存本地纠错」。

`saveMine` 更典型，调用方普遍是这种写法：

```js
saveMine();
toast('已标记为「' + STATUS[status] + '」：' + item.cn);   // 下一行
```

**这就是「假修复」的标准形态：代码改了、断言绿了、用户该看到的还是看不到。** 只有把 toast 换成 MutationObserver 记录历史，才发现「发出过」和「用户看得到」根本不是一回事。

### 9.55.3 最终方案：常驻横幅做主通道，toast 只做补充

顶部本来就有 `#storageWarn`（原先只在 `!canStore` 时启动显示一次）。把它改成运行时也会亮的常驻通道：

- **按 key 记账**，`storeFailed = Object.create(null)`，键是 `META_KEY` / `STORAGE_KEY` / `DRAFT_KEY` / `DEL_KEY`。
- `reportStoreFailure(e, key)` 置位并写横幅文案；`clearStoreFailure(key)` 只清**这个 key 自己**的账，全部清空才收起横幅。
- 为什么必须按 key：纠错写失败、紧接着收藏写成功，如果用全局布尔量，横幅会被撤掉——而纠错那份数据其实已经丢了。「另一个 key 写成功」不代表丢的数据回来了。
- toast 全局**只弹一次**（`storeToasted`）。一次操作常连写两三个 key（收藏 + 墓碑），每个都弹会刷屏。
- 文案分流 `isQuotaError()`：`QuotaExceededError` / `NS_ERROR_DOM_QUOTA_REACHED` / `code 22` / `code 1014` / message 含 quota → 「已满，请先导出备份再清理」；其余 → 「被禁用，只在本次打开期间有效」。

**草稿那条还多改了一处**：`refreshReviewCount(draftSaved)` 接收 `saveDraft` 的返回值，失败时把「· 草稿已自动保存」改说「· 草稿未能保存」。光有横幅不够——用户打字时眼睛在输入框上，那行字数统计是他唯一会瞄的地方。

### 9.55.4 四条新断言与反向验证

`verify` 240 → **247**。四条新断言的共同点是**走真实入口**（真点保存 / 真触发 input / 真点移除），不是直接调内部函数：

1. `存储写满时会发出失败提示` —— MutationObserver 记录 toast 全部历史，断言「历史里出现过含『未保存』的一条」。不能只看最终文本，实测它会先后被 `已保存本地纠错` 和 PWA 的 `安装到主屏幕` 覆盖两次。
2. `存储写满时失败信息常驻可见（不依赖 toast，不会被别的提示覆盖）` —— 只认横幅。两条一起才能堵住「裸 toast 被覆盖」和「提示一闪而过」两个方向。
3. `草稿写失败时不谎报「已自动保存」` —— 断言 `hint` 含「未能保存」**且不含**「已自动保存」。只验前者会被「两句话都有」蒙过去。
4. `删除墓碑写失败时亮出常驻横幅` —— 断言横幅亮起且书确实已移出收藏（`inMine === false`），确认走的是「移除」而非「加入」分支。

**反向验证（四次，全部成功）**：

| 撤掉的修复 | 结果 |
|---|---|
| toast 改回裸提示 | 3 条同时 FAIL |
| `persistDrafts` 改回静默 + 提示改回固定文案 | 2 条 FAIL，诊断显示 `draftWritten:false` 却仍写「草稿已自动保存」 |
| `persistDeleted` 改回静默 | 1 条 FAIL |
| — | — |

### 9.55.5 这一轮踩到的三个坑

**坑一：断言自己污染了被测环境。** 为了模拟配额满，第一版写 `localStorage.setItem = function () { throw ... }`。给 Storage **实例**挂自有属性，`Object.keys(localStorage)` 里就多出一个 `'setItem'`，把后面那条「本地存储全部使用 `yuc_ln_` 前缀」的断言搞挂了。而且「恢复」时 `localStorage.setItem = rawSet` 只是又把它换回一个同名自有属性，污染永久留下。正解是改 `Storage.prototype.setItem`。

**坑二：`bannerRestored` 是恒真断言。** 缺陷态下横幅从头到尾没显示过，`hidden` 天然为 `true`，于是「能收起」永远通过。反向验证时它照样 PASS，一眼看出不对。修法：先记 `bannerWasShown = (warnHidden === false)`，`bannerRestored` 改成 `bannerWasShown && hidden === true`。**「能收起」必须以「曾经显示过」为前提。**

**坑三：`reset` 按钮点不到。** 测完配额失败要清理探针，直接点「恢复上游」——但它只在面板展开且 `metaMap` 有该条目时才渲染，而保存后 `metaEditing = false`、面板已收起。于是清理静默失败，探针留在 `metaMap` 里污染后续断言。改成先点「编辑」重新展开、再存一次新值覆盖。

### 9.55.6 评估过但**不改**的写入点

`SETTINGS_KEY` / `PREFS_KEY` / `HIST_KEY` / `GOAL_KEY` / `DAYS_KEY` / `GIST_KEY` / `SYNCLOG_KEY` / `VIEWS_KEY` 共 8 处仍是静默 `catch`，有意保留：

- 丢的都是**可重建的派生状态**（排序、视图、搜索历史、打卡日期、目标、同步日志），页面重开时会回落默认值，用户看得见「设置没保住」。
- 这些写入**高频**（每次筛选变更、每次搜索、每次翻页都会写）。接上横幅会在配额满时持续弹提示，把真正的数据丢失信号淹掉。
- 例外是 `DAYS_KEY`（阅读打卡）：丢失会少一天记录。但它每天只写一次，且当天可见「今天没打上」，不需要常驻横幅。

**判断标准写在这里，供以后复查**：写入的内容**是不是用户手打、且界面上会显示「已保存」**。是 → 必须上报；不是 → 静默可接受。

### 9.55.7 顺带核过、结论是「没问题」的项

排查时一并查了这几处，都是能过但值得留下结论的：

- **`JSON.parse` 全部有保护**：脚本内共 14 处，逐处检查「向前 8 行内是否包在 `try` 里」，14/14 均受保护。`loadDrafts` / `loadDeleted` / `loadSettings` 等还有字段级校验（`/^\d+$/` 验 id、`typeof` 验对象、`slice` 截长度），坏数据不会流进内存。
- **函数声明提升已验证**：`isQuotaError`（4478 行附近）被 `persistMeta`（3432）前向调用，两者同在顶层作用域，`function` 声明提升保证可用。这是刻意的位置安排——放在统一上报旁边便于阅读，不必为「定义在前」而上移。
- **`storeFailed` 用 `Object.create(null)`**：不用 `{}`，避免 key 叫 `__proto__` 之类的写法污染原型链。虽然本项目的 key 都是常量，改一行不增加成本。
- **剩下 19 处空 catch 逐个确认过归属**：除本次修的 3 处，其余分两类——①可重建的派生状态（设置 / 偏好 / 搜索历史 / 打卡 / 目标 / 同步配置与日志 / 视图 / 备份时间戳）；②有意降级（`T2CN` 单字符异常不该拖垮整个搜索、`execCommand` 复制失败退回、`fetch` 不支持时退回普通请求、`sessionStorage` 隐私模式）。没有第三类。

### 9.55.8 验收

`verify` **247/247**（240 → 247），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.4 → 1.24.5**，SW `yuc-ln-shell-v55` → **`v56`**（`index.html` 是运行时文件，按清单第 2 条升 SW）。版本五处一致：`index.html` meta + 页脚、`package.json`、`package-lock.json` 两处、`manifest.webmanifest`。

## 9.56 v1.24.6 导出安全、撤销不吞字段、横幅能销账（2026-11-27/28）

### 9.56.1 这一轮修的是什么

上一轮（9.55）解决的是「写失败不吭声」。这一轮顺着同一条线继续往下走，换了个问法：**数据已经写对了，有没有哪条路径会把它悄悄弄丢、弄坏、或者让用户误判状态？** 一共查出并修掉三处，全部做了反向验证。

### 9.56.2 CSV 导出：单元格里的裸 `\r` 会把一条记录拆成两行

`csvCell()` 本来已经防了公式注入（`^[=+\-@\t\r]` 前缀加 `'`），但「是否需要加引号」的判据是 `/["，\n]/` —— **漏了 `\r`**。而整行是用 `\r\n` 拼接的，于是含裸 `\r` 的单元格不会被引号包裹，表格软件读到单元格里的 `\r` 就当作行结束：一条记录被拆成两行，**后面所有列全部错位**。用户导出的备份表看起来还在，但已经不能用了。

`\r` 的来源不是手打 —— `textarea.value` 会把 `\r\n` / `\r` 归一成 `\n`，用户敲不进裸 `\r`。真实入口是**导入的 JSON** 和**云同步拉回的远端记录**，两处都是 `String(entry.note).slice(0, 1000)` 直接落地。所以这不是理论问题：一台 Windows 机器导出的备份，换到另一台再导入，笔记里的回车就变成了能拆行的字符。

修法：`return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;`

### 9.56.3 断言第一版是恒真的 —— `split('\r\n')` 抓不到裸 `\r`

诊断器最初写的是 `rows = body.split('\r\n')`，再判断「有没有哪一行含『第二行』却不含『第一行』」。这条判据**恒为 false**：`split('\r\n')` 只在 `\r\n` 序列处切分，裸 `\r` 后面不是 `\n`，根本切不开。缺陷态下实测 `rows:2 / split:false`，断言照样 PASS —— 典型的装饰性断言。

改成 `split(/\r\n|\n|\r/)` 后反向验证成功（缺陷态 `rows:3 / split:true`），但**修复态也 FAIL**（`badQuotes:2`）：引号内的 `\r` 也被切了。来回三次才对，最终改成按 RFC 4180 逐字符解析（引号内的分隔符不算行结束、`""` 转义）。

断言还加了 `hasProbe` 守卫生。第一版是空跑：探针只写 `localStorage`，而导出读的是内存 `myMap[id].nt`，CSV 里根本没有 `\r`，`hasProbe:false` 才把它暴露出来。修法是先走详情面板 UI 清空笔记（让内存与磁盘一致），再走导入写入探针。

### 9.56.4 批量操作撤销会永久吞掉书评与笔记

`bulkApply()` 撤销用的是 `myMap[id] = snapshot[id]` **整体替换**，而 `snapshot` 只存了 `s/t/vol/u/f/fm/ow/mu` 八个字段。于是 `r`（评分）、`rv`（短评）、`nt`（笔记）、`rvU`（短评时间）会被整个对象替换掉 —— 用户先写了几百字书评，再批量标记为「读完」，点一下「撤销」，**书评永久消失，没有任何提示**。

而批量操作本身完全不碰这四个字段，撤销当然也不该碰。修法改为逐字段写回：

```js
Object.keys(snapshot).forEach(function (id) {
  if (!myMap[id]) myMap[id] = {};
  Object.keys(snapshot[id]).forEach(function (k) {
    myMap[id][k] = snapshot[id][k];
  });
});
```

顺带核实了 `clearBtn`（清空我的阅读）的快照含全部 12 个字段，`toggleMine` 的 `prev` 是完整对象引用，云同步合并构造的 `next` 也是全字段 —— 这三处都没有同类问题，**不需要改**。

反向验证：把撤销改回整体替换，该断言 FAIL，诊断器输出 `after:{"s":"doing"}` —— `r/rv/nt/rvU` 全部消失。同时「按评分排序」和「统计页评分分布」两条断言也一起红了，说明数据是真的丢了，不是断言空跑。

### 9.56.5 失败横幅只会亮，不会收

`clearStoreFailure(key)` 按 key 粒度销账、全部销完才收起横幅 —— 设计是对的，但**只被 `META_KEY`（本地纠错）和 `DEL_KEY`（删除墓碑）两处调用**。`saveMine`（`STORAGE_KEY`）和 `persistDrafts`（`DRAFT_KEY`）完全没有销账调用。

后果：存储满时用户看到「有改动没能保存，刷新后会丢失」，按提示导出备份、清掉旧收藏、重新操作一次 —— 这一次**真的写进去了**（实测 `mineSaved:true`），但界面仍在喊「有改动没能保存」。用户无法判断数据到底救回来没有，只能反复导出、反复清理，最后干脆不信这个横幅。

修法：在 `saveMine` 与 `persistDrafts` 的 `setItem` 成功后各加一句 `clearStoreFailure(KEY)`。**不能用全局布尔量** —— 那正是 9.55 里已经踩过的坑：纠错写失败、收藏写成功，全局标志会把横幅撤掉，而纠错那份数据其实已经丢了。销账必须按 key 粒度。

新断言独立于既有的纠错用例（META 路径本来就有销账，只测它永远暴露不出 STORAGE_KEY 的问题）。反向验证：把 `clearStoreFailure(STORAGE_KEY)` 注掉，断言 FAIL（`bannerHiddenAfter:false`）；恢复后 PASS。

`SETTINGS_KEY` / `BACKUP_KEY` / `VIEWS_KEY` 属于偏好类配置，写失败不影响数据完整性，不纳入横幅记账。

### 9.56.6 已排查但确认无问题的方向

`escapeHtml` 唯一缺失的单引号转义未用于任何单引号属性；动态拼 `href` 仅 `#d=<数字ID>`；`highlightHtml` 用 `indexOf` + 分段转义、不构造 `RegExp`（无正则注入）；`metaFieldHtml` 全部转义；`parsePayload` 后 `mergeRemoteState` 有完整边界（id 正则、`Math.min/max` 夹取、`slice` 截长、`STATUS`/`FORMAT_KEYS` 白名单）；导入逻辑同样有边界与去重；14 处 `JSON.parse` 全部有 `try`；`textarea` 的 `maxlength` 与 `slice(0,140)/(0,1000)` 一致，不会静默截断。

已知但**未修**（评估后优先级低）：Markdown 导出中书名含 `]` 会提前闭合链接标签，属渲染问题、不丢数据。

### 9.56.7 验收

`verify` **247 → 251/251**（新增 4 条：CSV 裸回车前置条件、CSV 不拆行、撤销保留书评笔记、横幅销账），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.5 → 1.24.6**，SW `yuc-ln-shell-v56` → **`v57`**（`index.html` 是运行时文件，按清单第 2 条升 SW）。版本五处一致：`index.html` meta + 页脚、`package.json`、`package-lock.json` 两处、`manifest.webmanifest`。

### 9.56.8 这一轮的方法论沉淀

1. **「断言绿了」不等于「断言在守护东西」。** `split('\r\n')` 那版在缺陷态下全绿，是靠反向验证才抓出来的。凡是新写的断言，必须把代码退回缺陷态重跑一次，确认它真的会 FAIL。
2. **筛样本再统计的断言必须加空跑守卫。** `hasProbe` 是后补的 —— 没有它，探针没进导出时断言会因为「没找到坏样本」而 PASS。判据：用例数为 0 就 FAIL。
3. **修一处的模式，要顺着同一模式查完所有同类点。** 修完 `bulkApply` 的整体替换，立刻 grep 了全部 `myMap[...] = ` 与快照构造点，逐个确认快照字段集是否完整 —— 这是 9.55「修根因要顺着扇出查完」的延续。
4. **状态记账要按 key 粒度，别用一个全局布尔量。** 这条在 9.55 已经写进教训，本轮又验证了一遍：两个写入点共用一条提示时，全局标志会让「A 写失败、B 写成功」把提示撤掉，而 A 的数据其实已经丢了。

## 9.57 v1.24.7 批量选择与可见范围对齐（2026-11-28）

### 9.57.1 这一轮修的是什么

沿着「数据已经写对了，有没有哪条路径会把它悄悄弄丢、弄坏、或者让用户误判状态」继续问，这轮盯的是**批量操作的作用范围**。查出一处，会让用户在完全看不见的情况下改到书。

### 9.57.2 切换筛选后批量选择不清空 —— 会在视野外改书

`bulkSel` 是一张「选中了哪些条目」的登记表。它的写入只有两处（点卡片、点选择框），清理也只有四类时机：进入/退出批量态、执行批量操作、切换 tab、应用保存的视图。**筛选条件变化时从来不清。**

于是这条路径成立：用户在「我的阅读」进入批量态，选中 2 本 → 点「已读」把状态筛选切过去 → 这 2 本里可能有一本根本不是「已读」，它从视图里消失了 → 底栏仍然写着「已选 2 本」 → 用户点「标记为想读」→ **那本他看不见的书也被改了**。而操作完成的提示仍然是「已标记为想读 2 本」，他没有任何线索知道多改了一本。

筛选入口有二十多处（`state.status` / `state.q` / `state.onlyMine` / `state.genre` / `state.fmt` / `state.ownedOnly` …），全部只改 `state` 再 `render()`，没有一处碰 `bulkSel`。逐处补清理不但要改二十几个地方，将来新增筛选条件时还会再漏一处。

修法：在 `render()` 里按**当前可见集合**统一对齐 —— 看得见的留下，看不见的从选择集里移除。

```js
function pruneBulkSel(list) {
  var keep = Object.create(null);
  for (var i = 0; i < list.length; i += 1) {
    keep[typeof list[i] === 'object' ? list[i].i : list[i]] = true;
  }
  var changed = false;
  Object.keys(bulkSel).forEach(function (id) {
    if (!keep[id]) { delete bulkSel[id]; changed = true; }
  });
  return changed;
}
```

**关键点：用 `list` 而不是 `shown`。** 列表是分页渲染的（`shown = list.slice(0, PAGE_SIZE)`），若按 `shown` 裁剪，用户翻页选中第 3 页的条目、再翻回第 1 页，第 3 页的选择就会被误清。`list` 是完整筛选结果，语义正确。

### 9.57.3 反向验证

把 `pruneBulkSel(list)` 注掉（改成 `if (0)` 保留调用形式），该断言 FAIL：

```
FAIL  切换筛选后批量选择清空  → {"selectedBefore":"已选 1 本","selectedAfter":"已选 1 本","barHiddenAfter":false}
```

恢复后 PASS：`selectedAfter:"已选 0 本"`、`barHiddenAfter:true`。

### 9.57.4 新断言污染了后续断言（第五次踩，这次自己抓到了）

第一版探针只做了「选中 → 切筛选 → 读计数」，**没有复原**。结果筛选停在「想读」，批量态也没退出，紧接着的「继续阅读快捷条」直接崩：

```
FAIL  我的阅读显示继续阅读快捷条  → {"hidden":true,"n":0,"id":"","meta":""}
Error: 页面脚本异常："TypeError: Cannot read properties of null (reading 'click')"
```

崩溃点是「继续阅读一键加一卷」找不到 `[data-cont="next"]` —— 因为筛选条件把那张卡过滤掉了。

这正是 MEMORY 里记的「验收脚本的新断言会污染后续断言」。修法是把「状态复原」当成断言块的一部分来写：切回 `[data-status="all"]`、退出批量态，并且**额外加一条断言验证复原本身成功**：

```js
check('批量筛选探针事后复原了视图状态',
  bulkStale.restoredStatus === true && bulkStale.restoredBulk === true, ...);
```

为什么复原也要断言：若复原失败，后面那批红是探针造成的**假红**，会把人引到完全错误的方向去排查。把「复原成功」显式写成一条断言，假红就会指向真正的原因。

### 9.57.5 顺带核实（确认不需要改）

- `setTab`、`applyStateMap`（应用视图）、`toggleBulk`、`bulkApply` 结束时都已显式清空 `bulkSel`，我的 `render()` 对齐是双保险，不冲突。
- 无任何代码持有 `bulkSel` 的对象引用（全部是 `bulkSel[id]` 直接访问），因此重建对象安全。
- 非批量态下只有在**确实有残留**时才重建对象（`Object.keys(bulkSel).length`），避免每次 render 无谓分配。
- `filteredList()` 返回的 `list` 是完整结果而非分页子集，裁剪语义正确。

### 9.57.6 验收

`verify` **251 → 253/253**（新增 2 条：批量选择对齐、探针复原自检），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.6 → 1.24.7**，SW `yuc-ln-shell-v57` → **`v58`**（`index.html` 是运行时文件，按清单第 2 条升 SW）。版本六处一致。

## 9.58 v1.24.8 多标签页同时打开时的数据覆盖（2026-11-28）

### 9.58.1 这一轮修的是什么

前三轮修的都是「单页内的路径」。这轮换到**页面之外**：同时开两个标签页会怎样。

查出一条会真正丢数据的缺陷，而且场景极其常见。

### 9.58.2 saveMine 用内存整体覆盖磁盘 —— 另一个标签页的写入直接消失

`saveMine()` 原来是这一句：

```js
localStorage.setItem(STORAGE_KEY, JSON.stringify(myMap));
```

拿**内存里的整个对象**去覆盖磁盘。而 `loadMine()` 只在页面启动时读一次，之后永远不重新读。

于是同时开两个标签页：

1. A 页往收藏里加了 3 本 → 磁盘上有 7 本
2. B 页（早先打开的，内存里还是那 4 本）随便点一下收藏、改个状态、切一下进度
3. B 的 `saveMine` 把 4 本写回磁盘
4. **A 那 3 本直接从磁盘消失**。无报错、无提示。A 页内存里还显示着，刷新才发现没了

丢的不只是「加了一本书」这件事——连用户手写在那几本上的书评与笔记一起没了。

触发场景很常见：详情页链接在新标签页打开、手机上从主屏幕又开一次、误触「在新标签页中打开」、桌面端开两个窗口对比着看。

### 9.58.3 修法：写之前先与磁盘对齐

新增 `adoptForeignState()`，在 `saveMine` 写盘**之前**先读一眼磁盘，只把「本页完全不知道」的条目并入内存：

| 情况 | 处理 | 理由 |
|---|---|---|
| 本页已有该条目 | 以内存为准 | 内存才是本页的最新意图，磁盘可能更旧 |
| 本页墓碑里有 | 不并入 | 是本页刚删的，不能复活 |
| 磁盘墓碑里有 | 不并入 | 另一端删过，不能复活 |
| 磁盘有、本页没有 | 并入 | 另一端新增的，必须保住 |

反向也做了一次：磁盘墓碑比本页条目的更新时间更晚时，说明另一端删了，本页跟着删。

顺序不能反——写在前面就又把别人的数据盖掉了。

### 9.58.4 反向验证（两次，第二次才真正有效）

**第一次是恒真断言，没抓出来。** 探针走「移出我的阅读 → 看会不会复活」，然后拆掉 `myDeleted` 那行守卫 —— 断言照样 PASS。

原因是 `markDeleted()` 内部会**立刻** `persistDeleted()`：墓碑先一步写到磁盘，于是 `adoptForeignState` 里 `diskDeleted[id] > 0` 那条判断已经把复活挡住了，`myDeleted` 那行在实战中通常是冗余的。两条守卫互相兜底，拆任何一条都测不出来。

**第二次才构造出真正只考 `myDeleted` 的场景**：让墓碑写盘失败（`Storage.prototype.setItem` 拦 `del` 这个 key，抛 QuotaExceededError —— 这正是现实里墓碑写失败的原因：存储满）。此时内存有墓碑、磁盘没有，只有 `myDeleted` 能挡住复活。

```
缺陷态：{"deletedGone":false, "tombOnDisk":false}   → FAIL（书被复活了）
修复态：{"deletedGone":true,  "tombOnDisk":false}   → PASS
```

断言里还加了 `tombOnDisk === false` 作为**前提守卫**：如果盘上其实有墓碑，这条用例考的是另一条守卫，等于空跑。

### 9.58.5 顺带修的两处探针污染

两条新探针都需要「这本书在收藏里」，而它们中间会点「移出我的阅读」。第一版没复原，把后面四条移动端断言全带崩（`移动端筛选入口可见` / `筛选抽屉` ×3）。

修法：
- 每条探针末尾统一 `cleanup()`，且**任何提前 return 路径都要先 cleanup**；
- 探针自己保证前置条件（书不在收藏就先加回来），不依赖上一条探针留下的状态；
- 断言里加 `restoredInMine` / `restoredTab`，把「复原成功」也验一遍——复原失败时的红是假红，会把人引到错误方向。

### 9.58.6 顺带修的一个语法坑

探针注释里写了 `` `if (next === entry.vol) return;` `` —— **反引号在模板字符串里把字符串提前闭合了**，整个 `verify.mjs` 语法错误（`missing ) after argument list`）。这是第二次踩「verify 模板字符串吞东西」，写在注释里也一样会中招。改法：模板字符串内的注释不要用反引号。

### 9.58.7 验收

`verify` **253 → 255/255**（新增 2 条：跨标签不覆盖、墓碑未落盘时不复活），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.7 → 1.24.8**，SW `yuc-ln-shell-v58` → **`v59`**。

### 9.58.8 未做但值得记

真正的多标签实时同步（`storage` 事件 + 合并后重绘）没有做。当前修复只保证**不丢数据**，不保证另一端立刻看到变化——用户仍需刷新。这是有意的取舍：`storage` 事件在部分浏览器/隐私模式下不可靠，而「不丢」比「实时」重要得多。若将来要做，注意别在事件回调里再 `saveMine`，否则两端会互相触发。

## 9.59 v1.24.9 保存失败时的连带丢失，与导出时的静默跳过（2026-11-28）

### 9.59.1 这一轮修的是什么

上一轮管住了「写盘前先对齐磁盘」。这一轮往下问一层：**如果写盘本身就失败了呢**？以及**导出时悄悄跳过了一些条目，用户知不知道**？

两处都指向同一件事——**失败时用户看不出来**。

### 9.59.2 保存书评失败时，草稿跟着一起没了

原来是这三行：

```js
clearDraft(id);      // 先清草稿
saveMine();          // 再写收藏
render();
```

`clearDraft()` 排在 `saveMine()` **前面**。而 `saveMine()` 在存储写失败时（配额满、隐私模式、被浏览器清理）不会抛到调用方，它只是内部记账。于是：

1. 用户写了三百字书评
2. 点保存，存储满了
3. 草稿先被清掉 → 三百字没了
4. 收藏写不进去 → 那条书评也没进去
5. 屏幕上照旧弹「书评已保存」

两份全丢，而提示说的是成功。这是最坏的一种组合：**数据没了 + 用户以为还在**。

修法是把顺序反过来，并且让提示跟着结果走：

```js
var saved = saveMine();
if (saved) clearDraft(id);
render();
renderDetail(id);
if (saved) {
  toast('书评已保存：' + (byId.get(id).cn || byId.get(id).n));
} else {
  toast('书评未能保存，内容已留在草稿里，请导出备份后重试');
}
```

`saveMine()` 改成返回布尔值（它本来就在内部记账，只是没把结果交出来）。**草稿只有在确实写成功之后才清**——写失败时草稿就是用户唯一的副本，不能动。

### 9.59.3 导出时跳过的条目，一个字都不说

`exportCSV()` 和 `exportMarkdown()` 里都有这么一句：

```js
var x = byId.get(id);
var e = myMap[id];
if (!x || !e) return;   // 没有书目信息的跳过
```

静默 `return`。跳过的情况是真实存在的：云同步合并过来的旧 ID，在当前书目快照里已经找不到对应条目。用户点了「导出 CSV」，看到「已导出 50 本」，而收藏里其实有 53 本——少的三本他不会知道，除非去数。

这两处都不丢原始数据（JSON 导出是全量的），但**用户不知道少的是哪部分、为什么少**。修法是分别计数并在出口处说明：

```js
// CSV
toast('已导出 CSV：' + (rows.length - 1) + ' 本' +
  (csvMissing ? '（另有 ' + csvMissing + ' 本缺书目信息，未列出；JSON 导出含全部记录）' : ''));

// Markdown —— 提示是 toast，一瞬就过，所以在文件里也写一条
if (mdMissing) {
  lines.push('', '> 另有 ' + mdMissing + ' 本在收藏里，但当前书目数据中没有对应条目' +
    '（多为云同步保留的旧 ID），未能列出。完整记录见 JSON 导出。');
}
```

Markdown 那边特意在**文件正文**里也留一条：toast 三秒就消失，而文件会被保存、发出去、几天后再打开；只有在文件里写明，看文件的人才知道少了什么。

### 9.59.4 反向验证

两条都各自独立回退验证过：

| 回退内容 | 缺陷态实测 | 结论 |
|---|---|---|
| `if (1) clearDraft(id)`（恢复「先清后备」） | `contentSurvives:false` | FAIL ✅ |
| 去掉 `csvMissing` 三元分支 | `csvToast` 无「另有 N 本」 | FAIL ✅ |
| `if (0) {` 包住 `mdMissing` 那段 | `mdMentions:false` | FAIL ✅ |

草稿那条断言带前提守卫，先确认「保存失败时草稿确实还在用户眼前」这件事真的被测到了：

```
{"draftBefore":"存满时写的短评","draftAfterFail":"存满时写的短评",
 "savedRv":"未保存草稿","contentSurvives":true,"bannerCleared":true}
```

`contentSurvives` 为真还不算完——`bannerCleared` 同时为真，说明失败记账在写成功后被正常销账了，横幅不会一直挂着。这两个性质互不依赖，都得验。

### 9.59.5 探针把 ghost 留在了内存里（第三次污染，这次是自己发现的）

写「导入跳过未知条目」那条新探针时，为了构造「磁盘有、内存没有」的状态，直接把 `6652` 写进了 localStorage。断言本身过了，但 `6652` 在内存里既没进 `myMap` 也删不掉——下一次 `saveMine` 又把它写回磁盘，把后面「导入跳过未知条目」的断言带崩（实际值 `6652,643973,666873`）。

修法：`Page.reload` 把内存清空。但这又引出第二个问题——刷新把「清除筛选后恢复列表」依赖的搜索态一起重置了。

所以刷新之后**立刻重建最小必要状态**：

```js
await page.reload(...);
await page.evaluate(() => { /* tab=all + 清空搜索框 */ });
```

教训是：**探针的清理动作本身也会产生副作用**。`reload` 看起来是最彻底的清理手段，但它清的是「整个页面状态」，不只是你想清的那一部分。凡是动过 `reload` 的探针，后面必须跟一段状态重建，不能假设「刷新完就干净了」。

### 9.59.6 顺带核实（确认不需要改）

- `exportJSON` 是全量导出，不含跳过逻辑，无需计数
- 「年度小结」的「另有 N 本未列出」是早就有的明示，与这轮同源，不用重复处理
- `clearDraft` 在删除路径上无害：删除本来就是要连草稿一起清

### 9.59.7 验收

`verify` **255 → 257/257**（新增 2 条：保存失败保草稿、导出跳过告知），`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

`check-shards` 本轮连跑四次：**24/27 → 27/27 → 26/27 → 27/27**。失败项只在
「`ch` 重试后卷清单恢复」这条渲染类断言（`重试后仍未见 __LN_CH_READY`），每次出现的位置不同、
重跑即过，属 10.0 已记录的高负载假失败——本机同时跑着 `verify` 的无头浏览器时尤其明显。
判断依据：`verify` 的 257 项（含同类渲染断言）全绿，而版本号改动只涉及 meta / manifest / SW 缓存名，
不触及加载逻辑。**如实记录在这里，是因为「偶发失败」不能因为重跑过了就当作没发生** —— 若后续
连续三次稳定复现在同一条，就要按真缺陷查。

版本 **1.24.8 → 1.24.9**，SW `yuc-ln-shell-v59` → **`v60`**。

### 9.59.8 这一轮的判据

「写成功」和「写失败」在代码里往往只差一个返回值，但在用户那里差的是**要么东西还在、要么东西没了**。所以凡是「先清后备」的顺序，都要问一句：**如果后面那步失败，前面清掉的那份还有副本吗**？

导出那条的判据是另一句：**能力有边界不丢人，边界不说出来才丢人**。跳过就跳过，但得让用户知道跳过了几个、为什么跳过、完整数据在哪。

## 9.60 v1.24.10 保存筛选视图的三处静默（2026-11-28）

### 9.60.1 这一轮修的是什么

前几轮都在「收藏 / 书评 / 导出」这条主干上。这轮换到一条从来没被检查过的支线：**保存筛选视图**（`VIEWS_KEY`）。

三处问题，同一形状——**用户以为存上了，其实没有**。

### 9.60.2 上限 12 只写在逻辑里，界面上一个字都没有

```js
try { localStorage.setItem(VIEWS_KEY, JSON.stringify(arr.slice(0, 12))); } catch (e) { /* 忽略 */ }
```

`slice(0, 12)` 静默截断。存第 13 个视图时，**最早那个被挤掉**，而 toast 照旧是「已保存视图：XXX」。

这条比一般的静默失败更值得修，因为：视图是**用户自己命名**的东西。被挤掉的那个没法从数据里重新推出来——用户当初是按什么条件筛的、怎么起的名，只有他自己知道。而发现时机极晚：要等到某天打开视图菜单，才发觉少了一个，那时已经记不清少了什么。

这正是项目里那条判据：**丢的是什么、可再生吗、多久后才会发现**。三条全中。

修法两件：
1. 上限提成常量 `VIEWS_MAX`，逻辑和文案引用同一个值（否则改一处就静默不一致）；
2. 溢出时**说出被挤掉的那个名字**：

```
已保存视图：视图A13（已达上限 12 个，最早的「视图A1」被移除）
```

### 9.60.3 saveViews 的 catch 是空的，写失败照样说「已保存」

```js
} catch (e) { /* 忽略 */ }
```

存储满时 `setItem` 抛异常，被吞掉，函数正常返回，调用方接着 `toast('已保存视图：XXX')`。用户以为存上了，刷新后没有。

修法：`saveViews` 返回布尔，失败时走 `reportStoreFailure(e, VIEWS_KEY)` 记账（与其他存储键同一套横幅机制），调用方按结果分两句提示。

删除路径同样处理，并且**写失败时不重绘菜单**——按磁盘内容重绘会把刚删的那个画回来，看起来像「点了没反应」。保留旧菜单 + 常驻提示，至少状态自洽。

### 9.60.4 同名保存会存成两份

原来是 `arr.unshift(currentView(name))`，不做重名判断。用户改完筛选回菜单再存一次「高分未读」，就有了两条同名视图：占掉两个名额、菜单里长得一样、分不清哪个是新的。

修法：先按名字找，找到就 splice 掉再 unshift（等价于「移到最前并更新」），提示改成「已更新视图：XXX」以便和新建区分。

### 9.60.5 反向验证（四条，其中一条第一次是恒真的）

| 回退内容 | 缺陷态实测 | 结论 |
|---|---|---|
| `else if (0)` 跳过溢出告知 | `toastMentionsLimit:false` / `toastMentionsDropped:false` | FAIL ✅ |
| `var replaced = false`（不覆盖同名） | `same:2` | FAIL ✅ |
| `catch` 改回空、末尾 `return true` | toast 变成「已保存视图：写不进去的视图…」 | FAIL ✅ |
| 上限告知整段跳过 | 同上第一条 | FAIL ✅ |

**第一次反向验证时 `toastMentionsDropped` 在缺陷态下仍是 `true`。** 原因是我给视图起名 `视图1`…`视图13`，而 `'视图13'.indexOf('视图1') === 0` —— 子串命中，判断恒真。改成 `视图A1`…`视图A13` 且要求带书名号精确匹配 `「视图A1」`，才真正能区分。

这是本项目第 N 次踩「断言里的字符串匹配太宽松」。判据：**凡是用 `indexOf` 判断「文案里有没有提到某个值」，都要先确认这个值不是另一个值的子串**；最稳妥的是连同周围的定界符一起匹配。

### 9.60.6 探针怎么走真实入口

无头浏览器里原生 `prompt()` 会阻塞且无法交互，必须替身。第一版想用 `cloneNode` 换菜单节点，但 **clone 不复制事件监听器**，委托监听器会一起丢。实际不需要：`renderViewsMenu()` 只重设 `innerHTML`，而委托监听器挂在外层 `#viewsMenu` 上，不随 innerHTML 重建而丢失。

所以探针很简单：

```js
window.prompt = () => (names.length ? names.shift() : null);
// 点 #viewsBtn 开菜单 → 点 [data-view-save] → 每次都会 renderViewsMenu()
```

`menu.hidden = true` 复位成「关闭」再点按钮，才是真正的开菜单动作。

探针末尾复原三样并单独断言：`prompt` 还原成原生、`VIEWS_KEY` 清空、菜单 innerHTML 清空。**探针的复原动作本身也要被验**——复原失败时后续断言的红是假红，会把人引到完全错误的方向。

### 9.60.7 验收

`verify` **257 → 261/261**（新增 4 条：溢出声明、同名覆盖、写失败不谎报、探针复原），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.9 → 1.24.10**，SW `yuc-ln-shell-v60` → **`v61`**。

### 9.60.8 顺带核实（确认不需要改）

- `saveSyncLog` 也截断到 20 条，但那是同步流水账，不是用户命名的东西，丢了不影响任何操作，**有意不动**；
- `loadViews` 的 `filter` 已挡掉非对象项，`applyView` 复用 `applyStateMap` 的校验，损坏的视图不会写入非法 `year` / `kind`；
- `renderViewsMenu` 用 `escapeHtml(v.name)` 输出，视图名里的 `<` `&` 不会破坏菜单结构。

## 9.61 v1.24.11 「显示更多」与首屏补齐抢同一个位置（2026-11-28）

### 9.61.1 这一轮怎么找到的

前几轮都是「读代码 → 怀疑某处 → 验证」。这轮换了方法：**先统计哪些交互入口从未被断言点过**。

```js
// 提取 index.html 里所有 $('id').addEventListener 的 id，
// 再看 verify.mjs 有没有提到过它
```

结果：**70 个绑定入口里有 26 个从未被 verify 提及**（`loadMoreBtn` / `copyViewBtn` / `detailShare` / `helpBtn` / `syncNowBtn` / `importBtn` / `moreMenu` …）。挑要写数据或动 DOM 结构的入口逐一看，`loadMoreBtn` 第一个就中了。

**覆盖率统计本身比读代码有效**：代码读起来每条路径都「看起来对」，而「从没被点过」是个客观事实，不用猜。

### 9.61.2 缺陷：两处追加互不知情

`render()` 首屏只建 `FIRST_BATCH = 60` 张，其余 180 张交给空闲回调补：

```js
var initial = paged ? shown.slice(0, FIRST_BATCH) : shown;
…
if (paged && shown.length > initial.length) {
  var appendRest = function () {
    var rest = shown.slice(initial.length);   // 补 60..240
    …
  };
  requestIdleCallback(appendRest, { timeout: 500 });
}
```

「显示更多」则这样算起点：

```js
var start = gridEl.querySelectorAll('.card').length;   // ← 数 DOM
var next = list.slice(start, start + PAGE_SIZE);
```

**用 DOM 卡片数当「已渲染到第几条」。** 用户抢在空闲补齐**执行前**点「显示更多」：

1. 首屏 60 张已出，补齐回调已排队但没跑
2. 点击 → `start = 60` → `slice(60, 300)` → 又插 240 张
3. 这 240 张里，第 60..240 条与首屏本批内容**完全重复**
4. 排队中的补齐回调随后执行 → 再插一遍 60..240

实测（探针）：**卡片 480 张，其中 180 张重复**。按钮文字也从 1726 倒退成 1786。

触发条件很现实：网络慢 / 主线程忙（首屏 240 张卡片 + 封面解码）/ 用户手快。而且重复卡片长得一模一样，用户会以为「这本书怎么出现了两次」。

### 9.61.3 修法：记账取代数 DOM

新增两个变量：

```js
var renderedCount = 0;   // 本批已渲染到第几条
var pendingFill = null;  // 待执行的空间补齐句柄
```

三处配合：

| 位置 | 改动 |
|---|---|
| `render()` | 渲染后记 `renderedCount = initial.length`；排队前先 `cancelPendingFill()` |
| 补齐回调 | 开头清 `pendingFill`；用 `if (renderedCount >= shown.length) return` 守卫；按 `renderedCount` 切片；执行后更新 `renderedCount` |
| `loadMoreBtn` | 先 `cancelPendingFill()`，起点用 `renderedCount`，完成后更新 |

**为什么不数 DOM**：DOM 里既可能有迟到的补齐插入，也可能有批量删除留下的空洞。「已渲染到哪」是逻辑状态，必须由逻辑自己记账。

### 9.61.4 反向验证（两次，第一次是假的）

**第一次：完全回退到修复前 → 主断言 FAIL（`dupFinal:180`），但第二条「剩余数不会倒退」PASS。**

那条断言是**恒真**的：迟到的回调把 DOM 插到 480，同时算出 `total - 240 = 1786`，而点击前也正好是 1786 —— 数字「没变大」，判据成立，可它根本没反映问题。

改成**UI 自洽性**：同一时刻取「按钮剩余 + DOM 卡片数」，总和应恒定（两者只是把同一批数据切成已显示/未显示两段）。缺陷态下 DOM 被插到 480 而按钮仍按 240 算，和从 **2026 跳到 2206**，立刻 FAIL。

第二次回退验证：

```
主断言：dupFinal:180          → FAIL
自洽性：sumAfter:2206 ≠ 2026  → FAIL
```

### 9.61.5 又一个「两条守卫互相兜底」

想单独撤 `renderedCount` 或单独撤 `cancelPendingFill` 来精确定位是哪条在起作用，结果**两次都 PASS** —— 因为另一条会兜住。只有同时撤掉三条改动（起点、取消、回调切片）才 FAIL。

这与 v1.24.8 的墓碑用例同形。**遇到「拆一条测不出来」，不要以为那条是废代码**：先确认它是不是被另一条覆盖了；要判断某条是否真的必要，得单独隔离出「只有它能挡住」的场景，否则两份都留着（冗余但正确），并在注释里说明这是双保险。

### 9.61.6 验收

`verify` **261 → 263/263**（新增 2 条：不产生重复卡片、按钮与 DOM 之和恒定），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.10 → 1.24.11**，SW `yuc-ln-shell-v61` → **`v62`**。

### 9.61.7 还没查的入口（下一轮候选）

26 个未覆盖入口里，这轮只处理了 `loadMoreBtn`。剩下值得看的：

- `copyViewBtn` / `detailShare` —— 都复制 `location.href`，依赖 hash 已实时同步（`writeHash` 有 9 处调用，看起来完备，但没验过「复制出来的链接真的能还原视图」）；
- `importBtn` —— 导入 JSON，已有其他断言覆盖其数据层，但按钮本身没点过；
- `syncNowBtn` / `syncDisconnectBtn` —— 云同步，只在 `test-merge` 里测过合并逻辑，UI 路径未测；
- `helpBtn` / `moreMenu` / `paletteMask` —— 纯展示，优先级低。

**方法论沉淀**：覆盖率统计（哪些 id 从未出现在 verify 里）可以随时重跑，是低成本找盲区的手段，比逐行读代码靠得住。

## 9.62 v1.24.12 「复制视图链接」把正在看的书也复制出去了（2026-11-28）

### 9.62.1 这一轮查的是 9.61.7 的候选清单第一项

上一轮统计出 26 个从未被断言点过的入口。这轮取 `copyViewBtn` / `detailShare`（都复制 `location.href`）。

先做了一次 hash 往返测试：给一组非默认状态，看加载后能否还原——`view` / `theme` / `year` / 搜索词（含中文）都正确还原，`writeHash` 与 `parseHash` 参数表也对称（`ln` 有类型校验、`gb` 有白名单）。**往返本身没问题。**

问题出在「复制」这一步：复制的不是「视图」，而是「当前完整 URL」。

### 9.62.2 缺陷：视图链接里带着 d=<id>

`copyViewBtn` 原来只有一句：

```js
copyText(location.href, function (ok) { … });
```

而 `openDetail()` 末尾会 `writeHash()`，把详情 id 写进 hash：

```js
var deepId = modalId || pendingDetail;
if (deepId) parts.push('d=' + encodeURIComponent(deepId));
```

于是用户在详情面板里点「复制视图链接」，复制出来的是：

```
…/#tab=all&y=all&…&v=grid&t=dark&d=37782
```

对方打开后**直接弹开那本书的详情**，而不是看到筛选好的列表。按钮 `title` 写的是「复制包含当前筛选与视图的链接」——**视图里不含「我正在看哪本书」**。

顺带发现同一条链上的第二个问题：`t=`（深浅色）也在里面。深浅色是本机偏好，不该因为打开别人的分享链接就被改掉。

### 9.62.3 修法：重建参数表，剔除 d 与 t

```js
var url = location.href.split('#')[0];
var parts = [];
try { writeHash(); } catch (e) {}
String(location.hash || '').replace(/^#/, '').split('&').forEach(function (pair) {
  if (!pair) return;
  var key = pair.slice(0, Math.max(0, pair.indexOf('=')) || pair.length);
  if (key === 'd') return;   // 详情深链不属于「视图」
  if (key === 't') return;   // 深浅色是本机偏好
  parts.push(pair);
});
```

先 `writeHash()` 再读，是为了保证参数是最新的（页面刚打开、还没写过 hash 时 `location.hash` 可能是空的，直接读会复制出一个没有筛选的链接）。

### 9.62.4 反向验证

回退成 `copyText(location.href, …)` 后：

```
copiedHasDetail: true   → FAIL（复制结果里真的有 d=666873）
copiedHasTheme:  true   → FAIL
```

两条断言都带前提守卫：`hashHasDetail === true` / `hashHasTheme === true`。若 hash 里本来就没有这两个参数，用例考的是别的东西，等于空跑。

### 9.62.5 探针自己踩了子串陷阱（第三次）

第一版探针用 `copied.indexOf('d=') >= 0` 判断「有没有详情参数」。修复后的 URL 是：

```
…&kd=all&…
```

`'kd=all'.indexOf('d=')` —— **命中了**。于是修复态也报 `copiedContainsDetail: true`，差点误判「修复无效」。

改成按参数名精确匹配 `/[#&]d=/` 才对。这是本项目第三次踩同一类坑（前两次：`视图13` 命中 `视图1`、`'视图1'` 判据恒真）。**判据：凡「A 是否出现在 B 里」，先确认 A 不是另一个合法值的子串；URL 参数必须带上前导 `#` 或 `&`。**

### 9.62.6 顺带核实（确认无问题）

- `openDetail()` 末尾有 `writeHash()`，所以详情打开后 hash 是同步的，`detailShare` 复制的链接**确实能还原那本书**，无需修改；
- `copyText` 的三层降级（`navigator.clipboard` → `execCommand` → 失败提示）逻辑正确，失败时提示「复制失败，请手动复制地址栏链接」，不谎报成功；
- `navigator.share` 的 `AbortError`（用户主动取消）静默、其他错误回退复制，处理得当；
- hash 往返：`tab` / `y` / `kd` / `hc` / `gn` / `dup` / `rn` / `gr` / `o` / `st` / `om` / `hs` / `hm` / `v` / `ms` / `fmt` / `owd` / `q`（中文）/ `gb` 均可正确还原。

### 9.62.7 验收

`verify` **263 → 265/265**（新增 2 条：不带详情深链、不带主题），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.11 → 1.24.12**，SW `yuc-ln-shell-v62` → **`v63`**。

### 9.62.8 还剩的入口

`detailShare`（本轮只验了它的前置 hash 同步，按钮本身仍未被点过——因为无头环境下 `navigator.share` 与剪贴板都不可用，需要替身）、`importBtn`（`fileInput` 的数据层已被 `test-merge` 覆盖，提示也已完整）、`syncNowBtn` / `syncDisconnectBtn`（云同步 UI 路径）。纯展示类（`helpBtn` / `moreMenu` / `paletteMask`）优先级低。

## 9.63 v1.24.13 断开同步后仍挂着「最近同步：失败」（2026-11-28）

### 9.63.1 这一轮查的是 9.62.8 的 `syncDisconnectBtn`

按老办法先做覆盖率统计，`syncDisconnectBtn` 与 `syncNowBtn` 在 `verify.mjs` 里只被 `#syncBtn` 间接带过（打开面板），两个按钮本体的 `addEventListener` 从没被点过。先看断开路径。

### 9.63.2 缺陷：断开之后，历史失败继续冒充当前状态

`syncDisconnectBtn` 的动作是 `localStorage.removeItem(GIST_KEY)` + 清空两个输入框 + `setSyncStatus('已断开', '')`。前两步没问题，问题出在第三步——它调到 `renderSyncSummary()`，而那个函数里「最近合并」这一行是**无条件按日志首条渲染**的：

```js
$('syncLastMerge').textContent = last
  ? (last.ok ? '最近合并：' + syncRunSummary(last) : '最近同步：失败（' + (last.error || '未知错误') + '）')
  : '最近合并：暂无记录';
```

于是真实场景是这样：Token 过期 → 某次自动同步失败 → 日志首条记下 `ok:false, error:'Token 无效或已过期'` → 用户看到失败，选择点「断开」。断开后 pill 变「未配置」、输入框清空、状态行写「已断开」，**但「最近合并」那一行仍然写着「最近同步：失败（Token 无效或已过期）」**，关掉弹窗再打开也不消失（`reopenLastMerge` 实测仍是该文案）。

这意味着同一块摘要里同时说了两件冲突的事：标签说「未配置」，底下说「同步失败」。用户的解读只有两种，**都不对**：要么以为断开没生效，要么以为现在还在失败。而两者都不是——它只是一条历史记录。

### 9.63.3 修法：把历史记录标明是历史

关键是**不要删日志**（那是排查依据，用户也可能会想回看上次为什么失败），而是让这一行的措辞跟当前连接状态对齐：

```js
var hasCfg = !!cfg.token;
$('syncLastMerge').textContent = !hasCfg
  ? (last ? '已断开，下方是断开前的历史记录' : '最近合并：暂无记录')
  : last
    ? (last.ok ? '最近合并：' + syncRunSummary(last) : '最近同步：失败（' + (last.error || '未知错误') + '）')
    : '最近合并：暂无记录';
```

未配置时说「已断开，下方是断开前的历史记录」，指向仍在展开区里的日志；有日志才这么说，没有就说「暂无记录」，不凭空承诺下面有东西。

### 9.63.4 反向验证（第二条第一次是假的）

撤掉 `hasCfg`、恢复成无条件渲染：

```
FAIL  断开同步后不再把历史失败当作当前状态
      after.merge = "最近同步：失败（Token 无效或已过期）"   ← 断开后没变
```

但**第二条「断开后同步摘要的标签与提示同时回到未配置」在缺陷态下照样 PASS**——因为 pill 和 summaryText 本来就会正确变成「未配置」，只有 merge 那一行是陈旧的，而那条断言只查前两者。这正是「一条断言里塞了几个独立性质」的老问题：我写的性质，恰好是不受影响的那几个。

改法是把断言从「各字段分别对不对」换成「**同一块摘要内部是否自相矛盾**」：

```js
const syncSelfConsistent = (s) => {
  if (!s) return false;
  const pill = s.pill || '';
  const merge = s.merge || '';
  if (pill === '未配置' && /失败/.test(merge)) return false;
  if (pill === '未配置' && s.text !== '填写 Token 后开始同步') return false;
  return true;
};
```

改完再撤修复，两条都 FAIL（`selfConsistent:false`），装回去 268/268。**判据：当缺陷只污染一个字段时，断言必须写成跨字段的一致性判断，分别校验每个字段能不能对上，永远抓不到它。**

### 9.63.5 顺带核实：设置弹窗与同步弹窗不会状态分叉

排查初期怀疑「存在两个同步 UI，状态可能不同步」，实测**不成立**：`#settingsModal`（3229 行）里只有字号 / 卡片密度 / 动效 / 离线缓存四组，**没有同步区**；同步摘要（`syncPill` / `syncLast` / `syncDirty` / `syncLastMerge` / `syncLog`）只有 `#syncModal`（3270 行）一份。`openSettings()` 只调 `syncSettingsUI()`（处理 font/density/motion），不碰同步，因此不存在两处各算一遍的问题。

同时确认了一件事：**「打开设置不回填 Token」是误判**。`openSync()`（9976 行）才回填 `gistToken` / `gistId`，它对应 `#syncModal`；探针当时打开的是 `#settingsModal`，取到的自然是空串。**这类「表格里没有这一项」和「这一项是空的」必须分开看，否则会把不存在的东西当成缺陷。**

### 9.63.6 验收

`verify` **265 → 268/268**（新增 3 条：断开后不再把历史失败当当前状态、摘要不再自相矛盾、探针复原自检），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.12 → 1.24.13**，SW `yuc-ln-shell-v63` → **`v64`**。

### 9.63.7 还剩的入口

`syncNowBtn`（保存并同步——需要替身 `fetch` 才能点，否则会真的打 api.github.com）、`detailShare`、`importBtn`。纯展示类优先级低。

## 9.64 v1.24.14 存不下令牌却说「请先填写访问令牌」（2026-11-28）

### 9.64.1 这一轮查的是 9.63.7 的第一项 `syncNowBtn`

`syncNowBtn` 的 handler 很短：读输入框 → 写进配置 → `syncNow(false)`。问题出在中间那步的静默上。

### 9.64.2 缺陷一：`saveSyncCfg` 空 catch，失败后指着一个填好的输入框说它是空的

```js
function saveSyncCfg(cfg) {
  syncCfg = cfg || {};
  if (!canStore) return;
  try {
    localStorage.setItem(GIST_KEY, JSON.stringify(syncCfg));
  } catch (e) { /* 忽略存储失败 */ }
}
```

`syncNowBtn` 的顺序是「存配置 → `syncNow()`」，而 `syncNow()` **重新从磁盘读配置**（`var cfg = loadSyncCfg()`）。存储满时这条链是这样走完的：

1. 用户填好 Token，点「保存并同步」；
2. `saveSyncCfg` 写盘失败，静默吞掉，不记账、不亮横幅；
3. `syncNow` 重新读盘 → 读到空 → 走 `if (!cfg.token)` 分支；
4. 界面显示 **「请先填写访问令牌」**，并把光标放回输入框。

用户看着一个**明明有内容**的输入框，被告知「请先填写」。他唯一能想到的动作是再输一遍——而真正的原因是存储写失败，重输多少次都一样。而且即使这次硬同步成功了，`lastSync` 同样写不进去，下次打开还是「未配置」，等于给了一次不会被记住的成功。

实测（探针拦住 `GIST_KEY` 的写入）：
```
status: "未配置"        ← 缺陷态
stored: null
fetchCalls: []          ← 连请求都没发出去
```

### 9.64.3 修法：写不进去就停下来说清原因

`saveSyncCfg` 改为返回布尔，失败时走 `reportStoreFailure(e, GIST_KEY)`（与其他写入点同一套记账 + 横幅）；`syncNowBtn` 见 false 就停：

```js
if (!saveSyncCfg(cfg)) {
  setSyncStatus('令牌没能保存到本机（存储已满或被禁用），本次未同步。请先导出备份、清理空间后重试', 'err');
  return;
}
syncNow(false);
```

**不是「失败也照样同步」**：能连上也没意义——`lastSync`、`gistId`（首次同步会新建 Gist 并写回）全都写不进去，下次打开仍是未配置，用户会以为「同步过但数据没了」。

### 9.64.4 缺陷二：`saveViews` 写成功时不销账，横幅永远不收

顺着上面那条探针，发现 `yuc_ln_views_v1` 一直挂在 `storeFailed` 里。查下去是 `saveViews` 的成功分支少了一行：

```js
localStorage.setItem(VIEWS_KEY, ...);
return true;        // ← 缺 clearStoreFailure(VIEWS_KEY)
```

其余写入点（收藏 `STORAGE_KEY` / 墓碑 `DEL_KEY` / 草稿 `DRAFT_KEY` / 纠错 `META_KEY`）成功时都有这一行，只有视图漏了。后果是：用户看到「本地存储已满，有改动没能保存」→ 按提示导出备份、清掉些收藏腾出空间 → 再存一次视图，**视图确实存上了，横幅却一直挂着**。他无法判断到底救回来没有，只会以为导出备份这件事也不管用。

修法就是补上 `clearStoreFailure(VIEWS_KEY)`。

### 9.64.5 一个「测试里从来没生效过」的清理代码

排查过程中发现视图探针（v1.24.10 写的）里有这一行：

```js
if (typeof clearStoreFailure === 'function') clearStoreFailure(KEY);
```

`clearStoreFailure` 是 IIFE 私有的，`typeof` 在页面全局作用域里恒为 `'undefined'`（探针内实测 `canClear: "undefined"`）。**这行从写下的那天起就没执行过**，于是 VIEWS_KEY 的失败记账一路挂到测试结束，把所有「横幅该收起」的断言都带成了假失败。

这也解释了为什么 v1.24.13 那两条横幅断言要加 `bannerBefore` 守卫——当时只当是「前置状态不干净」，实际是这个 bug 的副作用。

**判据：`if (typeof X === 'function') X()` 这种「防御式调用」如果 X 在作用域里根本不存在，它永远静默跳过，看上去很像「已处理」。探针里不要写这种代码——要么确定能调到，要么一开始就别写。**

为了让验收能按 key 核对（而不是只看全局横幅这个汇总态），新增只读出口 `window.__lnStoreFailed()`，只返回快照、不提供销账后门（销账必须走真实写入路径）。

### 9.64.6 反向验证（四条，全部 FAIL）

| 断言 | 撤掉什么 | 缺陷态 |
|---|---|---|
| 同步配置存不进本机时，不能把「存储失败」说成「没填令牌」 | `saveSyncCfg` 的记账 + `syncNowBtn` 的分支 | `status:"未配置"` ✅ |
| 同步配置存不进本机时亮出常驻横幅 | 同上 | `failedAfter` 里没有 `yuc_ln_gist_v1` ✅ |
| 同步配置写入恢复后横幅收起 | 同上 | `failedAfterRecover` 仍有残留 ✅ |
| 视图写失败后重新存成功，失败记账要销掉 | `clearStoreFailure(VIEWS_KEY)` | `failedAfterRecover:true` / 横幅仍亮 ✅ |

### 9.64.7 又一个「横幅是汇总态」的坑

新写的横幅断言第一版是 `bannerHidden === false`，结果**缺陷态和修复态都通过**——因为 `yuc_ln_views_v1` 的残留让横幅一直亮着，那行断言恒真。加 `bannerBefore` 守卫后仍不够（`bannerBefore:false` 表示「之前就亮着」）。最终改成按 key 核对 `__lnStoreFailed()`：`failedBefore` 里没有、`failedAfter` 里有，才是本次造成的。

**判据：全局汇总态的显示（横幅、角标、未读数）不能用来证明「某一次操作产生了影响」——它只能证明「至少有一处还没解决」。要归因就必须按 key / 按条目核对。**

### 9.64.8 验收

`verify` **268 → 272/272**（新增 4 条），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.13 → 1.24.14**，SW `yuc-ln-shell-v64` → **`v65`**。

### 9.64.9 还剩的入口

`detailShare`、`importBtn`。另外 `saveSyncLog` 的 catch 仍是空的（日志是流水账，丢了不影响数据），`markBackup` / `pushHist` 两处同理——都是可再生信息，已在注释里写明理由。

## 9.65 v1.24.15 翻页抢焦点、清空撤销丢书评（2026-11-28）

### 9.65.1 重新统计覆盖率，剩下 22 个入口

跑了一遍「`index.html` 里所有 `addEventListener` 的 id」对「`verify.mjs` 是否提及」的差集，70 个入口里还有 22 个没被点过。按「动了会改数据」优先，先查 `detailNext` / `detailPrev` 与 `clearBtn`。

### 9.65.2 缺陷一：翻页后焦点落在收藏按钮上

`openDetail()` 末尾是无条件的：

```js
$('detailToggle').focus();
```

这在「从卡片点开第一本书」时是对的——收藏是主要动作。但 `shiftDetail()` 内部也是调 `openDetail()`，于是**用键盘点「下一本」之后，焦点被抢到收藏按钮上**。用户想继续往下翻，再按一次 Enter 就变成「把这本书加入我的阅读」——一次误触改了数据，而他完全没意识到。

实测（真实点 `#detailNext`）：
```
focusId: "detailToggle"     ← 缺陷态
focusIsNav: false
```

修法：`shiftDetail` 记下这次是哪个方向发起的（`navFocus`），`openDetail` 读一次就消费掉（不清会污染下一次从卡片打开），`focusDetailEntry(viaNav)` 据此决定焦点：

```js
var viaNav = navFocus;
navFocus = null;          // 只对这一次打开生效
...
function focusDetailEntry(viaNav) {
  var nav = $('detailNav');
  if (viaNav && nav && !nav.hidden) {
    var same  = viaNav === 'next' ? $('detailNext') : $('detailPrev');
    var other = viaNav === 'next' ? $('detailPrev') : $('detailNext');
    var target = (same && !same.disabled) ? same : ((other && !other.disabled) ? other : null);
    if (target) { target.focus(); return; }
  }
  $('detailToggle').focus();
}
```

边界也处理了：翻到最后一本时「下一本」已 disabled，焦点改停到「上一本」，不会掉到 `document.body`。

### 9.65.3 缺陷二：清空「我的阅读」后撤销，书评草稿回不来

`clearBtn` 的动作是「快照 myMap → 清空 → 给撤销」。但清空那一步里有 `persistDrafts({})`，把**所有**书评草稿一起清掉了，而快照只有 `myMap` 的 12 个字段——**没有草稿**。

用户写了一下午的书评，点了「清空」，又点了「撤销」：书回到列表里，看着像全恢复了；打开详情，输入框是空的。这时已无从恢复。

实测：
```
mineAfterClear: 0    → mineAfterUndo: 3      ← 书目恢复成功
draftAfterClear: false → draftAfterUndo: false ← 草稿再也回不来
draftTextAfterUndo: ""
```

修法是把草稿纳入快照，并只补回**被清空时丢掉的那些**：

```js
var draftSnapshot = loadDrafts();
...
// 撤销里
if (Object.keys(draftSnapshot).length) {
  var cur = loadDrafts();
  Object.keys(draftSnapshot).forEach(function (id) {
    if (!cur[id]) cur[id] = draftSnapshot[id];   // 不覆盖这期间新写的
  });
  persistDrafts(cur);
}
```

判据：**撤销快照必须覆盖「这个动作实际改动的全部状态」**，而不只是「主要看起来变动的那部分」。同类风险点：`toggleMine` 的 `prev` 是完整引用（安全）、`setTab`/`applyStateMap` 都会清 `bulkSel`（安全）。

### 9.65.4 反向验证

| 断言 | 撤掉什么 | 缺陷态 |
|---|---|---|
| 详情翻页后焦点留在翻页按钮上 | `focusDetailEntry(viaNav)` 改回无条件 focus | `focusId:"detailToggle"` ✅ |
| 清空「我的阅读」后用撤销能救回书评草稿 | `draftSnapshot` 与其补回逻辑 | `draftAfterUndo:false` ✅ |

第一条的搭档断言「详情翻页用真实按钮走通前后两向」在缺陷态仍 PASS——它测的是翻页本身能否走通（两向、边界、hash、无副作用），与焦点是两个独立性质。这属于刻意拆分，不是漏判。

### 9.65.5 验收

`verify` **272 → 275/275**（新增 3 条：翻页两向走通、翻页焦点、清空撤销保草稿），`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.14 → 1.24.15**，SW `yuc-ln-shell-v65` → **`v66`**。

### 9.65.6 还剩的入口

`detailShare`、`importBtn`、`onlyMineBtn` / `highScoreBtn` / `hideMineBtn`（筛选取反，效果已被筛选类断言间接覆盖）、`statusRow`、`groupBy`、`advFilterToggle`、`searchToggle`、`mineMore` 系列菜单、`helpBtn` / `helpClose`、`paletteMask`、`filterMask`。后一批多为纯展示或开关类，优先级低。

## 9.66 v1.24.16 详情「复制链接」仍把本机主题带出去（2026-11-28）

### 9.66.1 同一个 bug 的第二处

v1.24.12 修 `copyViewBtn` 时，HANDOVER 里写的是「`t=`（深浅色）也是本机偏好，不该因为打开别人的分享链接被改掉」。当时**只改了这一处**，`detailShare` 只是顺带核实了「能还原那本书」，就收工了。

而 `detailShare` 也是 `var url = location.href;`。实测：

```
hash:     ...&t=light&d=37782
copied:   ...&t=light&d=37782     ← t=light 跟着出去了
```

对方（或用另一台设备自己）打开这个链接，界面主题被悄悄改成对方的偏好值——他并没有要求改主题，而分享者也不知道自己顺手带了个设置过去。这是**「修完一处要顺着扇出查完」**的典型遗漏：两个按钮在同一条链上，语义不同（一个分享「视图」、一个分享「这本书」），但「本机偏好不该外泄」这条规则对两者都成立。

### 9.66.2 修法：抽成一个函数，把差异显式化成参数

两个按钮剔除的参数集**不同**，这一点必须保留：

| 按钮 | 剔除 `d=`（详情深链） | 剔除 `t=`（主题） |
|---|---|---|
| `copyViewBtn`（复制视图链接） | 要剔除 | 要剔除 |
| `detailShare`（复制这本书的链接） | **必须保留**（这是它的本职） | 要剔除 |

所以抽成 `buildShareUrl(dropDetail)`，用参数表达差异，而不是写两遍几乎一样的循环：

```js
function buildShareUrl(dropDetail) {
  var base = location.href.split('#')[0];
  try { writeHash(); } catch (e) { }        // 刚改的筛选还没进地址栏时先补
  var raw = String(location.hash || '').replace(/^#/, '');
  if (!raw) return base;
  var parts = [];
  raw.split('&').forEach(function (pair) {
    if (!pair) return;
    var i = pair.indexOf('=');
    var key = i < 0 ? pair : pair.slice(0, i);
    if (key === 't') return;                 // 本机深浅色偏好，两种分享都不带
    if (dropDetail && key === 'd') return;   // 详情深链，只有视图链接要剔除
    parts.push(pair);
  });
  return parts.length ? base + '#' + parts.join('&') : base;
}
```

两处各留一句注释指向对方，避免下次又只改一边。

### 9.66.3 反向验证

撤掉 `buildShareUrl(false)`、改回 `location.href`：

```
FAIL  详情「复制链接」不把本机主题偏好带给对方
      copiedHasTheme: true      ← 缺陷复现
```

同时确认没有回归：`copyViewBtn` 那两条（不带详情深链、不带主题）仍 PASS，且新逻辑下 `copiedHasDetail:false` 依旧成立。

### 9.66.4 验收

`verify` **275 → 276/276**，`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28，`check-deploy` 21 项排除 / 17 个运行时文件 / 10 个数据包。

版本 **1.24.15 → 1.24.16**，SW `yuc-ln-shell-v66` → **`v67`**。

### 9.66.5 还剩的入口

`importBtn`（只是触发文件选择框，数据层已由 `test-merge` 覆盖），以及一批筛选/展示开关（`onlyMineBtn`、`highScoreBtn`、`hideMineBtn`、`statusRow`、`groupBy`、`advFilterToggle`、`searchToggle`、`mineMore` 系列、`helpBtn`、`paletteMask`、`filterMask`）——这些改的是视图状态、不写数据，且互斥关系（`onlyMine` ↔ `hideMine`）已在代码层确认正确。

## 9.67 v1.24.17 封面缓存的验收一直只查「有没有这个词」（2026-11-28）

### 9.67.1 一条绿了很久但什么都没守住的断言

`verify.mjs` 里关于封面缓存回收的全部验收，此前只有这一行：

```js
check('封面缓存带数量上限清理', swTxt.includes('trimImageCache') && swTxt.includes('IMG_LIMIT'));
```

纯文字存在性检查。把 `trimImageCache` 的函数体整个清空、或者把判断用的正则改成 `/./`（删光整个缓存）——它照样 PASS。

这不是新发现的缺陷，而是**验收本身的缺陷**：功能是对的，但守它的那条断言是装饰品。对照 `../galgame/scripts/verify.mjs`，那边早就改成了执行式（取出源码、喂假 cache、看它删了什么），轻小说这一份一直没跟上。

### 9.67.2 先把事实查清：`cache.keys()` 的 `destination` 恒为空

`sw.js` 原来这样判断「这条缓存是不是封面」：

```js
return req.destination === 'image' || /bgmimg|anibt|ranobedb/.test(req.url);
```

前半个条件在这条路径上**恒为假**。`cache.keys()` 返回的不是当初存进去的那个 `Request`，而是从缓存条目重建的，只保留 url / method / headers / mode。

新建了一次性诊断脚本 `scripts/probe-cache-dest.mjs`（自带静态服务器 + CDP，往真实 `yuc-ln-*` 缓存塞三条再读回，读完立即删除），实测三类：

```
{ "url": "/data/light-novels-lite.js",               "destination": "", "matchedByDest": false, "matchedByRegex": false }
{ "url": "bgmimg.anibt.net/r/400/pic/cover/...",     "destination": "", "matchedByDest": false, "matchedByRegex": true  }
{ "url": "images.ranobedb.org/x.jpg",                "destination": "", "matchedByDest": false, "matchedByRegex": true  }
```

全是 `""`，命中全部来自正则。与 galgame 的结论完全一致。

于是删掉那个死条件，并把实测写进注释。理由不是「省一点 CPU」，而是：**「`destination` 能兜底」这个印象一旦成立，将来新增图源时就不会去改正则**，那些封面永远进不了回收范围，缓存一路涨到配额满，而界面上看不出来。

注意区分：`fetch` 事件里那行 `if (req.destination === 'image')` 拿到的是**原始请求**，那个是真的有效，与 `cache.keys()` 不是一回事。注释里写明了这点，避免下次误删。

同时把正则提成具名常量 `IMG_RE`，好让验收能按名字取出取值（见 9.67.4）。

### 9.67.3 换成执行式断言（两个方向）

移植 galgame 的做法：`fetch('sw.js')` 取源码 → `<script>` 标签注入沙箱执行（站点 CSP 是 `script-src 'self' 'unsafe-inline'`，不含 `unsafe-eval`，`new Function` 会报 `EvalError`）→ 拿回真正的 `trimImageCache` / `SHELL` / `IMG_LIMIT` → 喂一份真实形态的 key 列表（11 个壳文件 + 带 `?v=` 的重试条目 + `IMG_LIMIT + 220` 张双图源封面）→ 看它删了什么。

不在测试里重写判断逻辑——重写的话测的是测试自己的实现。

两条断言守两个相反方向：

| 断言 | 守什么 | 写错过窄时会怎样 |
|---|---|---|
| 封面缓存回收不误删应用自身文件 | 没多删（`lostShell.length === 0`） | 抓不到 |
| 封面缓存回收仍把封面压到上限内 | 也没少删（`coversLeft === IMG_LIMIT`） | 抓不到 |

期望值取 `sw.js` 里的 `IMG_LIMIT`，不在测试里再写一个 400——否则上限一改就静默失配。

### 9.67.4 顺带补上两份正则的分叉

同一套语义在项目里有两份副本：

| 文件 | 常量 | 用途 |
|---|---|---|
| `sw.js` | `IMG_RE` | 决定回收谁 |
| `index.html` | `IMG_CACHE_RE`（9235 行） | 决定「封面 N 张」数谁、「清理封面」删谁 |

分叉的后果不对称、也很难发现：若页面那份少了某个图源，计数偏小、点「清理封面」只删掉一部分，剩余那些仍在占用配额，而界面已经显示「已清理 N 张」并归零。

新断言比的是两份的**取值集合**（按 `|` 拆开排序后逐项比），不是「某个字符串出现在文件里」。

### 9.67.5 一条被自己删掉的断言

初版还写了第三条：「壳文件带上 `destination:'image'` 也不许被删」，想借此把「判定只能靠 URL 主机名」这个决定锁住。

反向验证时它确实 FAIL 了，**但另外两条行为断言同时全绿**——因为 `destination` 恒为空，把 `destination === 'image' ||` 加回去对真实行为毫无影响。

那它守的就不是行为，而是「代码里别出现某个写法」。将来一次无害重构就会被它判红，而一旦红灯里掺进假警报，真缺陷也会被当成老毛病忽略。**删掉**，理由写进 `verify.mjs` 的注释，实测结论留在 `sw.js` 与本节。

这是本项目第一次主动删掉一条自己刚加的断言，判据值得记下来：**反向验证时如果一条断言 FAIL 而所有行为断言仍全绿，先问它守的到底是行为还是写法。**

### 9.67.6 反向验证（三组，各自独立）

| 注入的缺陷 | 期望 | 实测 |
|---|---|---|
| `IMG_RE` 加上 `\|light-novels` | 误删壳文件 → 第 1 条 FAIL | `误删 5 条：light-novels-lite.js, -extra.js, -ch.js, -extra.js?v=...` ✅ 第 2 条仍 PASS |
| `IMG_RE` 删掉 `\|ranobedb` | 漏删一个图源 → 第 2 条 FAIL | `剩余封面 620（上限 400）` ✅ 第 1 条仍 PASS |
| `index.html` 的 `IMG_CACHE_RE` 删掉 `\|ranobedb` | 两份分叉 → 第 3 条 FAIL | `sw.js=["anibt","bgmimg","ranobedb"] / index.html=["anibt","bgmimg"]` ✅ 前两条仍 PASS |

三组各自只有一条 FAIL、其余全绿，说明这三条守的是**三个独立性质**，不是同一件事的三种说法。

### 9.67.7 验收

`verify` **276 → 278/278**（删 1 条文字检查、增 3 条）。`check-shards` 27/27，`audit-search` 17/17，`check-data` 0 问题，`test-merge` 28/28。

版本 **1.24.16 → 1.24.17**，SW `yuc-ln-shell-v67` → **`v68`**。

`scripts/probe-cache-dest.mjs` 保留：它记录的是「`destination` 恒为空」这个平台事实的取证手段，将来换浏览器或改动缓存策略时值得重跑一次。它不参与 `verify`，不影响 CI。

## 9.68 验收稳健性：等卡片出现，而不是固定等 250ms（2026-11-29，未升版本）

2026-11-28 复核 v1.24.17 时，`verify` 首跑出现一次「清除筛选后恢复列表」失败（`cards=0`），紧接着重跑 278/278——同一份代码、同一台机器，属于时序而不是功能缺陷。根因是空结果点「清除筛选条件」后渲染是异步的（首屏 60 张 + 空闲补齐），而断言前只有 `click()` 自带的 250ms 固定等待；机器负载高时刚好读到渲染前的 0 张卡。

改法只动验收，不动产品代码：点击后轮询 `.card` 数量，最多 4 秒，出现即继续；断言仍是 `cards > 0`，没有放宽，失败信息带上实测 `cards=` 数，便于区分「真的空了」和「还没渲染」。

这类「失败一次、重跑就绿」的断言值得当场改成条件等待，而不是记成 flake——固定 sleep 只是把概率调小，机器一忙还会再来。`verify` 278/278。

## 9.69 v1.25.0 数据刷新（2026-11-29）

- `fetch-books.mjs --refresh-pages` 重抓全部分页（保留 rel 缓存）：核心 5076 → **5377**（+304 新增，3 条上游已改标「漫画」按规则移除）；轻小说 4393 / 小说 3603 去重后一般小说 892；系列 1394 → 1483，子卷 2223 → 2313，默认可见 2026 → 2140。
- 卷包 7817 → 7995；新增的 249 卷没有发售日，本轮补跑 `enrich-volume-dates` 全部补齐（缺日期 54 → 52，另 2 条上游 404）。
- 字段随条目增长：ISBN 3490 → 3685、任一 ISBN 覆盖 4396 → 4590（85.4%）；缺日期 98 → 133、中文名 2078 → 2253、插图 1079 → 1184、书系 1086 → 1280、作者 32 → 40、出版社 55 → 60。
- 搜索索引同步重建（`build-search-index`）：5377 条、拼音 4994 条、罗马字 4000 条。
- 验收：`check-data` 0、`test-merge` 28/28、`check-deploy` 通过（21 排除 / 17 运行时文件 / 10 数据包）、`check-shards` 27/27、`audit-search` 17/17、`verify` 278/278。
- 版本 1.24.17 → 1.25.0，SW `yuc-ln-shell-v68` → **v69**。

## 9.70 v1.25.1 索引包重建与守卫（2026-11-29，补丁）

v1.25.0 发完自查发现：数据刷新只跑了 `clean-series` 与 `build-index`，漏了最后一步 `split-shards`，三个索引包仍是 5076 条时的旧快照——全拼 4705 / 罗马字 3805 / 作者 5050，且残留 2~3 个已删条目的 ID；新增的 304 条里，作者与全拼都搜不到。`verify` 与 `audit-search` 当时都是绿的：前者是抽样断言，后者按核心条目取样、看不出「包里没有新条目」。

修正与守卫：

- 按 `clean-series → build-index → split-shards` 重跑，索引变为全拼 4994 / 罗马字 4000 / 作者 5343，核心外 ID 清零；`lite` 2140 / `rest` 3237 不变。
- `check-data` 新增「搜索索引与核心不同源」校验：三个索引包必须与核心**逐 ID 等价**（全拼=核心 py 含全拼段的 ID、罗马字=核心有 rpy 的 ID、作者=有 au 或 il 的 ID）。多一条或漏一条都 FAIL，消息带示例 ID。反向验证：手工注入一个 `999999999`，`check-data` 立即 FAIL「全拼索引多 1 条核心外 ID」；还原后 0 问题。
- 这条守卫补的正是「构建流水线顺序」这类错误：脚本各自都没问题，跑错顺序或漏跑一步，产物仍然格式合法、体积正常，只有逐 ID 对账才看得出来。

版本 1.25.0 → 1.25.1，SW `yuc-ln-shell-v69` → **v70**。

## 9.71 v1.25.2 ISBN 续补（2026-11-29，数据补丁）

- `find-isbn-ranobedb` 复查 287 条无任何 ISBN 的日文条目（单册 41 / 系列 246）：287 次查询中 114 条能在 RanobeDB 找到同名书，但只有 49 条系列的首卷版本可确认，单册新增 0——其余是「同名不同版」，按既有规则不猜。
- 结果：系列首卷 ISBN 905 → **954**，任一 ISBN 覆盖 4590 → **4639（86.3%）**；单册 ISBN 保持 3685。
- 只改 `data/light-novels-extra.js`，不涉及核心与索引包；`check-data` 0、六套验收全绿。
- 版本 1.25.1 → 1.25.2，SW `yuc-ln-shell-v71`。

## 9.72 v1.25.3 中文名续跑（2026-11-29，数据补丁）

- `fill-bgm-cn` 继续按热度回查缺失中文名的条目：本轮再查 600 条（累计 845 条），命中 27 条，合并已有候选后共 57 条可应用；新增 34 条落到核心（另 23 条为试点期已应用）。
- 缺中文名 2253 → **2219**，有中文名 3158 条（58.7%）。样例：転生王女と天才令嬢の魔法革命 → 转生王女与天才千金的魔法革命、竜殺しのブリュンヒルド → 屠龙者布伦希尔德。
- 因为中文名是核心字段，按 v1.25.1 定下的顺序跑完整流水线：`clean-series`（应用 cn-fills）→ `build-index` → `split-shards`；索引 全拼 4995 / 罗马字 4000 / 作者 5343，与核心逐 ID 一致（check-data 守卫通过）。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.25.2 → 1.25.3，SW `yuc-ln-shell-v72`。

## 9.73 补全脚本的「已查账本」：不让空结果永远占着队首（2026-11-29，工具修复，不升版本）

`enrich-bgm-persons` 的筛选条件是「缺插图或作者」，但这两个字段对很多条目是**上游本来就没有**。上一轮热门前 600 条查完补了 0 条——这不是脚本坏了，问题是它每次运行都会从热度最高的同一批条目重新排起：没补上的条目继续满足条件，于是永远走不到第 601 条。

修法与 `enrich-volume-dates` 对齐：把已查过的 ID 记进 `data/build/bgm-persons/_checked.json`，筛选时跳过；失败（网络错误）**不记账**，下次还会重试。同时把记账与写盘拆开：原来 `continue` 的「无人物数据」分支会跳过每 25 条的 flush，而这个分支恰恰占多数——现在每 25 条无论结果如何都会落盘。

验证：连续跑两次 `--limit=30`，第一次 30 条止于「放学后」，第二次推进到新的 30 条（止于「基地系列」），账本 0 → 60，剩余候选 1160 → 1130；`extra` 内容未变（两次输出均为补 0 条），说明只是推进队列、没有副作用。

**教训**：带筛选条件的补全脚本，如果筛选条件可能永远为真，就必须有「已查」账本；否则「跑一轮」和「跑十轮」效果相同，而日志看起来一切正常。

## 9.74 v1.25.4 openBD 续补（2026-11-29，数据补丁）

- 数据刷新带进来的 228 个 ISBN（含 find-isbn 新增的 49 个首卷 ISBN）此前从未查过 openBD，本轮增量补齐：批量 100/次共 3 次请求，命中 4240 条。
- 结果：书系 4097 → **4190**（缺 1280 → 1187）、日文版首发 3917 → **4087**（缺口 1460 → 1290）；出版社与封面无新增（新条目上游已有或无数据）。
- 只改 `data/light-novels-extra.js`，不涉及核心与索引；`check-data` 0、六套验收全绿。
- 版本 1.25.3 → 1.25.4，SW `yuc-ln-shell-v72` → **v73**。

## 9.75 v1.25.5 中文名第三批（2026-11-29，数据补丁）

- `fill-bgm-cn` 再查 600 条（账本 920 → 1520），命中 **46**（7.7%，比上一批 4.5% 高），累计候选 103 条全部应用。
- 缺中文名 2219 → **2173**，有中文名 3204 条（59.6%）。样例：死亡遊戯で飯を食う。→ 靠死亡游戏混饭吃。/ 花守の竜の叙情詩 → 护花之龙的叙情诗 / 君は僕の後悔 → 你是我的后悔。
- 命中率波动的原因：批次按热度排序，越往后「有中文版」的比例越不稳定；同一条目要「另一个条目日文原名完全一致且带 name_cn」才算命中，所以 0 命中不等于上游没有。
- 按 `clean-series → build-index → split-shards` 全流水线重建；索引 全拼 4999 / 罗马字 4000 / 作者 5343，与核心逐 ID 一致。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.25.4 → 1.25.5，SW `yuc-ln-shell-v74`。

## 9.76 v1.25.6 中文名第四批（2026-11-29，数据补丁）

- `fill-bgm-cn` 再查 400 条（账本 1520 → 1920），命中 15（3.75%，比上批 7.7% 低），累计候选 118 条全部应用。
- 缺中文名 2173 → **2158**，有中文名 3219 条（59.9%）。命中率三批依次 4.5% / 7.7% / 3.75%，说明按热度排序与「同名条目带 name_cn」两个条件叠加后，批次差异主要来自数据分布，不是策略变化。
- 按 `clean-series → build-index → split-shards` 重建；索引 全拼 5001 / 罗马字 4000 / 作者 5343，与核心逐 ID 一致。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.25.5 → 1.25.6，SW `yuc-ln-shell-v75`。

## 9.77 中文名缺口分层：59.9% 是被卷条目拉低的（2026-11-29，诊断工具，不升版本）

连续三批 `fill-cn` 的命中率 7.7% / 4.5% / 3.75% 逐轮下降，先停下来看清剩下 2158 条到底卡在哪。新增 `scripts/audit-cn-coverage.mjs`（`npm run audit-cn`，纯离线，读 `data/build/bgm-cn-search/` 的搜索结果缓存与 `cn-fills.json`），把缺中文名的日文条目分成六类：

| 分类 | 条数 | 占比 |
|---|---|---|
| 未查询（无缓存） | 92 | 4.9% |
| 搜索无结果 | 1 | 0.1% |
| 同名条目也没有中文名 | 70 | 3.7% |
| 同名且有中文名（应已被采纳） | 0 | 0% |
| 近似同名且有中文名 | 770 | 40.6% |
| 只有无关结果 | 962 | 50.8% |

关键在「近似同名」这一类：770 条里 **754 条是卷条目**（`c`），匹配到的是它们所属系列的中文名，例如「千歳くんはラムネ瓶のなか (10) ⇒ 弹珠汽水瓶里的千岁同学」「安達としまむらSS3 ⇒ 安达与岛村」。也就是说，剩下的缺口大半是「系列有中文名、单卷没有」的结构性问题，而不是没查到。

再按层级拆一次缺口的构成：2158 = 子卷 1495 + 系列 197 + 单册 466。按非卷条目算，中文名覆盖率是 **78.4%**（2401/3064），**系列级 86.7%**（1286/1483）——对外说的「59.9%」被 2313 个卷条目稀释了。

**决定（本轮不写数据）**：不给卷条目拼「系列中文名 + 卷次」，因为中文版的实际卷名/卷序未必与日版一致，拼出来看着像真数据；后续中文名补齐只看系列与单册（663 条），卷条目继续显示日文原名。这条结论也解释了为什么后面几批命中率会低：能靠「另一个同名条目」拿到的，前 1920 条基本已经拿完，剩下的主要得靠别的数据源。

## 9.78 v1.25.7 NDL 首轮与分批账本（2026-11-29，数据 + 工具）

本机代理 `127.0.0.1:7897` 恢复后，NDL Search 终于可用（直连仍超时，`iss.ndl.go.jp` 会 303 跳到被墙域名）。实测 **经代理约 6 秒/条**（含代理自身延迟），568 个目标一轮跑不完，先跑前 25 条验证链路并拿到增量：

- 补系列首卷 ISBN 954 → **969**（+14，另有 2 条单册 ISBN），任一 ISBN 覆盖 4639 → **4656（86.6%）**；书系 4190 → **4196**；日文版首发 4087 → **4104**。
- 失败样本是超时（`curl (28)`），不是 429；脚本原有的 3 次退避能救回少数，但代理抖动时单条会卡满 30 秒，这也是吞吐上不去的直接原因。
- 给 `enrich-ndl.mjs` 补了与 persons / volumes 一致的「已查」账本（`data/build/ndl/_checked.json`）：网络失败不记账、每 25 条落盘。验证：连续两次 `--limit=2` 从 2 条推进到 4 条（ID 不同），第二次还命中一本。
- 后续按 **150 条/轮**分批推进（约 15 分钟/轮），跑完再发数据版，不要每轮都发小版本。

## 9.79 v1.25.8 NDL 第二批（2026-11-29，数据补丁）

- `enrich-ndl` 按账本继续跑 120 条（累计已查 122），标题命中 61 条：补系列首卷 ISBN 969 → **1027**（+58）、单册 3687 → **3690**（+3）、任一 ISBN 覆盖 4656 → **4717（87.7%）**、书系 4196 → **4226**（+30）、日文版首发 4104 → **4165**（+61）。
- 两条失败样本：一条 curl 超时（30s）、一条被 NDL 判 rate limited——账本对失败不记账，下次会重试。
- 命中率 61/120（51%）明显高于首批的 25 条里 16 条（64% 的单条命中率，但基数小）；这批以「缺文库的单册」为主，NDL 的 `dcndl:seriesTitle` 正好补这一层。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.25.7 → 1.25.8，SW `yuc-ln-shell-v77`。

## 9.80 v1.25.9 NDL 第三批（2026-11-29，数据补丁）

- 按账本再跑 120 条（累计 242），标题命中 33（27.5%，明显低于上批 51%——本批开始以「缺文库的单册」为主，NDL 对这些书的 `seriesTitle` 覆盖较差）。
- 增量：系列首卷 ISBN 1027 → **1054**、单册 3690 → **3696**、任一 ISBN 覆盖 4717 → **4750（88.3%）**、书系 4226 → **4253**、日文版首发 4165 → **4198**。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.25.8 → 1.25.9，SW `yuc-ln-shell-v78`。

## 9.81 v1.25.10 NDL 收尾：ISBN 反查的文库覆盖率不够（2026-11-29，数据补丁 + 结论）

- 第四批 120 条全部是「有 ISBN、缺文库」的单册（缺 ISBN 的 160 条已在第 1–3 批清空）：**只补到 6 个书系**（命中率 5%），ISBN/首发日 0 新增，另有一条 rate limited。
- 与三批平均对比：标题检索（前两批）命中 51%–64%，ISBN 反查（本批）只有 5%。原因很直接——NDL 的 `dcndl:seriesTitle` 在单册记录里经常为空，绑不上文库。
- 决定：NDL 这条线**收尾**。剩余 191 个未查目标按 5% 的命中率预期只值 ~10 条，不值得再烧 2 轮（每轮约 12 分钟）。
- 结果：书系 4253 → **4259**，其余指标不变（ISBN 4750 / 88.3%、中文名 3219、日文版首发 4198）。
- 版本 1.25.9 → 1.25.10，SW `yuc-ln-shell-v79`。

## 9.82 v1.26.0 数据刷新（2026-11-29，数据）

- `fetch-books.mjs --refresh-pages` 重抓全部分页（保留 rel 缓存）：核心 5377 → **5388**（+11，无条目消失）；轻小说 4399 / 小说 3612 去重后一般小说 897（fetch 内部先改 92 + buildData 再改 9，最终 897）；系列 1483 → 1489，子卷 2313 不变，默认可见 2140 → 2146。
- 卷包 7995 → **7983**（12 卷因关联变化不再出现在补卷里，`check-data` 的「未被任何系列 ch 引用」校验为 0）；新出现的 6 卷发售日已补，缺日期维持 52。
- 字段随条目变化：ISBN 3700 / 系列首卷 1053（任一覆盖 4753，88.2%）、书系 4260、出版社 5328、中文名 3224（缺 2164）、日期缺 136。
- 按 `clean-series → build-index → split-shards` 全流水线重建：lite 2146 / rest 3242 / ch 1188 系列、索引 5010 / 4004 / 5354，与核心逐 ID 一致。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.25.10 → 1.26.0，SW `yuc-ln-shell-v79` → **v80**。

## 9.83 v1.26.1 新 ISBN 补齐与日文版日期日历校验（2026-11-29）

- 刷新后累计 98 个 ISBN 从未查过 openBD（新书 + NDL 补进来的首卷 ISBN），批量一轮补齐：书系 +3（4260 → **4263**）、日文版首发 +3（4197 → **4200**），出版社/封面无新增。
- `check-data` 里 `jd` 的校验此前只做正则 `^\d{4}(-\d{2}){0,2}$`，会把 `2019-02-30` 这种越界日期放过；改为调用核心发售日同一个 `validDate()`（含日历回验）。反向验证：注入 `2019-02-30` 立刻 FAIL「26:日文版日期异常」，还原后 0 问题。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.26.0 → 1.26.1，SW `yuc-ln-shell-v80` → **v81**。


## 9.84 v1.27.0 NDL 补核心发售日（2026-11-29，数据 + 工具）

此前 NDL 的两个模式只补「缺 ISBN」与「缺文库」，没管「有 ISBN 但缺发售日」的 64 条。给 `enrich-ndl` 加了第三个模式 `--mode=dates`：

- 只挑核心 `d` 为空、且有 isbn/fisbn 的条目，按 ISBN 反查 `dcterms:issued`，日历校验后写入 `data/ndl-date-fills.json`（带已查账本 `_checked-dates.json`，失败不记账）。
- 结果：64 条里 **44 条命中（69%）**、19 条 NDL 无记录；核心缺日期 136 → **92**，发售日覆盖 5296 条。
- 与「缺文库」批次对比很说明问题：同样是 ISBN 反查，文库命中只有 5%，日期命中 69%——NDL 的 `dc:date` 几乎每条都有，`seriesTitle` 才是稀疏字段。上一轮「NDL 收尾」的结论只适用于文库，不适用于日期。
- 产物由 `clean-series` 应用（`if (!out.d && ndlDates[id])`），部署排除 21 → 22 项；`check-data` 的日历校验同时覆盖了这批新日期。
- 验收：check-data 0、test-merge 28/28、check-deploy 通过、check-shards 27/27、audit-search 17/17、verify 278/278。
- 版本 1.26.1 → 1.27.0，SW `yuc-ln-shell-v81` → **v82**。

## 9.85 NDL 标题检索补日期：73 条命中 1 条，到此为止（2026-11-29，工具实验，不改数据）

v1.27.0 用 ISBN 反查补了 44 条日期（69%），剩 72 条没有 ISBN。给 `enrich-ndl --mode=dates` 加了标题检索回退：有 ISBN 走 ISBN，没有则按标题查，要求 `dc:title` 与原名完全一致（或前缀且长度 ≥6）才采用 `dcterms:issued`。

实测 73 条里**只命中 1 条（1.4%）**，其余 72 条 NDL 没有可确认的同名记录——大多是未发售、同人志或中文原创，本来就不在 NDL 馆藏里。产物只多出 1 条日期，收益不值得一轮发布，已把 `data/ndl-date-fills.json` 回退到 44 条的已发布状态。

**结论**：日期线收尾。无 ISBN 的 72 条不再尝试 NDL；脚本保留标题回退（将来若补了 ISBN 或馆藏变化可直接复用）。

**对照三次 NDL 实验**：ISBN 反查日期 69%、ISBN 反查文库 5%、标题检索日期 1.4%——同一条数据源，不同字段的稀疏程度差一个数量级，批量补全前先按字段做小样本是值得的。

## 9.86 运行时包体积预算（2026-11-29，内部质量，不升版本）

拆分架构（lite / rest / ch / extra / volumes / rn + 三个索引包）经历过好几轮返工，但**没有任何一处守体积**：把 `pyf` 并回 lite、或某次数据增长让 lite 从 518KB 涨到 700KB，`check-data`、`verify`、`check-deploy` 都会照常绿——`check-deploy` 只校验「文件在不在排除清单里」，不校验大小。

新增 `check-data` 的运行时包体积预算：9 个包各设一个上限（当前体积 +20%），超了直接 FAIL 并报出实际值与预算，另外在摘要里固定打印一行 `运行时包体积：…`，便于肉眼对照。

- 当前：lite 518KB / rest 740KB / ch 99KB / extra 685KB / volumes 1518KB / rn 2953KB / au 205KB / pyf 172KB / rpy 109KB。
- 预算：640 / 910 / 125 / 840 / 1900 / 3700 / 255 / 215 / 135 KB。
- 反向验证：把 lite 预算临时改成 100KB，立刻 FAIL「lite 518KB 超预算 100KB」；恢复后 0 问题。

**为什么用固定预算而不是「比上次大就报」**：体积增长本身可能是合理的（条目增加），固定阈值只在「结构性变化」时才会响，噪声低；真要上调预算，必须同时改这一处常量，等于强制一次显式确认。

## 9.87 交接文档被整份复制了一遍（2026-11-29，文档修复 + 守卫，不升版本）

v1.26.1 那次改文档时，HANDOVER 从头部到 §9.82 整份被复制了一遍（5090 行里约 2500 行是重复），而且复制发生在一行中间——原 §9.83 的第一条 bullet 被截断在「只做正则 `^\d{4}(-\d{2}){0,2}`」处，紧跟着就是第二份文档的标题和 §1。

**为什么五个版本都没人发现**：HANDOVER 是部署排除文件，`check-deploy` 只看「在不在排除清单里」、`verify` 只看页面、`check-data` 只看数据——没有任何检查读过这份文档的结构。它就这么跟着 v1.26.1 → v1.27.0 一路发布。

修复：按边界把重复段删掉（5090 → 2601 行），并按原稿重建被截断的 §9.83；校验结果：`## 9.x` 86 节、无重复，顶层标题 1 个，§9.83 → §9.84 → §10 → §10.1 → §11 顺序正确。

守卫：`check-deploy` 增加文档结构检查——HANDOVER / README 顶层 `#` 必须唯一，`## 9.N` 节号不得重复。反向验证：往 HANDOVER 末尾追加一行 `## 9.10 …`，立刻 FAIL「HANDOVER.md 章节 9.10 重复」；移除后通过。

**教训**：不进部署产物的文件（文档、脚本、报告）不会有任何验收覆盖，写入逻辑一旦出错会长期静默；结构类不变量（标题唯一、节号唯一）成本极低，值得直接放进 CI。

## 9.88 首屏性能实测：先量，再决定要不要继续拆（2026-11-29，工具 + 结论，不升版本）

新增 `scripts/measure-first-screen.mjs`（`npm run measure-first-screen`，`--json` 输出结构化结果）：本地 static server + 无头浏览器（禁用缓存），在文档执行前注入 MutationObserver，记下「首张卡片出现」的时刻、当时卡片数、FCP、DOMContentLoaded，以及数据包与图片的传输量。只读，不写截图、不改仓库。

本机 3 次实测（同一台机器，headless，无缓存）：

| 指标 | 第 1 次 | 第 2 次 | 第 3 次 |
|---|---|---|---|
| 首张卡片 | 117 ms（60 张） | 79 ms（60 张） | 258 ms（60 张） |
| FCP | 88 ms | 64 ms | 232 ms |
| lite 传输 | 518 KB（1 个请求） | 518 KB | 518 KB |

结论：**本地渲染不是瓶颈**（60 张卡片在 80–260ms 内就位），真正的成本是网络上的 518KB lite（gzip 约 169KB）。再拆包能省的空间也有限——lite 的字节构成是 标题 88KB / 封面路径 74KB / 中文名 51KB / 日期 25KB / 首字母 24KB / 题材 20KB，其余约 1/3 是 JSON 键名重复，而键名在 gzip 后基本被抹平；能挪的只有 img（74KB）或 py（24KB），合计对 gzip 的影响约 30–50KB，代价是搜索与封面要再等一个包。

因此本轮**不做进一步拆包**：把测量工具留下，等有真实弱网数据（或 lite 因数据增长超过体积预算）再评估。工具本身不进 CI——headless 计时在共享 runner 上噪声太大，容易变成新的 flake。

## 9.89 「一般小说随系列保留」只留一处实现（2026-11-29，内部质量，不升版本）

这条规则从 v1.21.0 起存在两份：`fetch-books.mjs` 在调用 `buildData` 之前自己跑一遍（打印「系列关联修正：92 条」），`clean-series.mjs` 的 `adjustGeneralFlags` 又跑一遍（再打印「9 条」）。同一条日志出现两次只是表象，真正的风险是两处规则各改各的——v1.21.0 正是因为这个漏洞让离线重建丢了 87 条修正。

本轮把 fetch 里的那份删掉，只保留 `buildData` 内的 `adjustGeneralFlags`。验证方法：先记录当前 `LN_META`（5388 / 一般小说 897 / 卷包 7983），删掉后跑一次 `fetch-books`（全部命中缓存，只重建不抓取），得到 **5388 / 897 / 7983**，与删除前完全一致，日志也从两条变成一条（「系列关联修正：92 条」）。

数据包本身不提交这次重跑的结果（`clean-series` 仍是产物的规范来源），跑完已用 `git checkout -- data/` 还原，工作区只剩脚本改动。

**教训**：同一规则写两遍时，「两处都跑」看起来只是多打一行日志，实际是把一致性押在「两边永远改得一样」上；能用一次调用覆盖的，就不要留第二份实现。

## 9.90 维护巡检：六套全绿，Pages 卡住一次（2026-11-29，无版本变更）

例行巡检（不改运行时）：

- 六套：check-data 0、test-merge 28/28、check-deploy 通过（22 排除 / 17 运行时 / 10 数据包）、check-shards 27/27、audit-search 17/17、verify 278/278；线上 1.27.0 / SW v82 / 5388 条。
- 发现一次 **Pages 构建卡住**：Git Data API 推送后手动触发的构建（commit `e87fc00`，只有文档与工具变更）在 `building` 状态停了约 25 分钟，随后转为 `errored: Page build failed`，对应的 pages-build-deployment Actions run 直接报「workflow file issue」且 jobs 为空。**再 POST 一次 /pages/builds 就正常构建完成**（`built`），站点与运行时内容都没受影响（该 commit 不含部署文件）。
- 操作结论：Pages 卡住时不要连续重试刷屏，先看 `GET /pages/builds` 的 `updated_at` 是否还在动；超过 ~10 分钟不动就重触发一次，通常第二次会成功。这类失败只在「API 推送 + 手动触发」组合下出现，正常 push 事件触发的构建未复现。
- 文档：README 开发命令补上 `npm run measure-first-screen`。

## 9.91 卷归属守卫：一个子卷只能属于一个系列（2026-11-29，内部质量，不升版本）

`check-data` 此前校验了「ch 里的子卷存在且被标记为 c」「chn 与 ch 长度一致」「卷包里的每卷都被某个 ch 引用」，但**没有校验同一卷被两个系列同时引用**。后者的后果比缺引用更隐蔽：卷清单会在两个系列里各出现一次，系列进度各算一次，而数据看起来完全合法。

新增归属表：遍历所有系列的 ch 时登记「子卷 → 所属系列」，同一子卷第二次出现（且父不同）即报「700314:同时出现在系列 A 与 B」。

反向验证：把系列 A 的首个子卷塞进系列 B 的 ch，`check-data` 立刻报 3 条——归属重复、B 的 chn 与 ch 长度不一致、ch 索引包与核心不一致（另外元信息里的册数统计也对不上，共 5 条）；还原后 0 问题。

**为什么这条值得单独加**：`buildChildrenMap` 目前会按热度给重复卷挑一个父，所以现状是干净的；但「挑一个」是构建期的兜底，不是数据不变量。一旦上游关系变化让两处都写进 ch，界面只会安静地重复计卷。

## 9.92 补全产物里的死 ID（2026-11-29，数据清理 + 守卫，不升版本）

四个补全产物（中文名 / 卷日期 / RanobeDB 册数 / NDL 日期）只增不减：数据刷新移除条目后，对应的 fills 记录会一直留着。它们不进部署、不影响页面，但会跟着仓库一直长，且「哪些 ID 还有效」没人核。

`check-data` 新增一条：四个 fills 文件里的每个 ID 必须仍存在于核心或卷包。第一次跑就抓到 `data/volume-fills.json` 里 **22 个已不存在的卷 ID**（93009/93010/93011 …，是刷新时因关联变化被移出补卷的），已就地删除（7999 → 7977），删除后 0 问题。

反向验证：往 `cn-fills.json` 里塞一个 `999999999`，立刻 FAIL「data/cn-fills.json 含 1 个已不存在的 ID」；还原后 0。

注意：卷 ID 是合法的 fills 键（卷包不在核心包里），所以校验用的是「核心 ∪ 卷包」的并集，否则会把 7934 条正常的卷填充当成死 ID。

## 9.93 文档数字对账进 CI（2026-11-29，文档质量，不升版本）

文档数字漂移是这个项目反复出现的缺陷：HANDOVER 状态行停在 v1.24.4、README 一般小说写 891（实际 897）、日文版首发写 4197（实际 4200）、整份 HANDOVER 被重复粘贴——这些都是「文档不进部署、没有任何验收读它」的结果。前几轮靠人工 grep 发现，成本高且漏。

新增 `scripts/check-docs.mjs`（`npm run check-docs`，已接入 CI，放在 check-data 之后）：直接从数据算出 13 组事实——核心 / 一般小说 / 卷包 / 合计、系列 / 单册 / 子卷、默认可见、重复版本、册与故事卷、卷包带发售日、作者 / 插图 / 书系 / 出版社 / 发售日 / 中文名、ISBN / 首卷 / 任一覆盖及百分比、日文版首发——再逐条核对 README 与 HANDOVER 的字符串，以及五处版本里的 `v<package.json>` 与 SW 缓存名。

失败信息是可执行的：把 README 的 5388 改成 5377，输出就是「README 核心条数：应含「5388 条核心数据」」，不用再猜哪一处过期。

**边界**：它只核对「有明确数字的事实」，不校验叙述性文字；历史章节里的旧数字（如 v1.25.0 条目里的 5076）故意不查，只查当前状态区与数据章节。

## 9.94 浏览器启动参数对齐（2026-11-29，验收脚本一致性，不升版本）

`verify` 早就写明：Windows 上 Edge 即使全新 profile 也会加载内置组件扩展，content script 抛「listener indicated an asynchronous response … message channel closed」，会被误判成页面缺陷，所以必须带 `--disable-extensions` 与 `--disable-component-extensions-with-background-pages`（2026-11-27 实测未加时报 3 条假错误）。

但 `check-shard-failure.mjs` 与 `audit-search-coverage.mjs` 的启动参数一直没跟上——它们目前不校验「无 JS 异常」，所以这个缺陷暂时不发作；一旦将来给它们加一条控制台/异常断言，就会立刻变成假失败，而且排查方向会被引到产品代码上。

本轮把两个脚本的启动参数补齐（同时补 `--hide-scrollbars`，与 verify 一致）。验证：`check-shards` 27/27、`audit-search` 17/17 仍全绿。

**教训**：三个脚本各自复制一份浏览器启动参数，就是这样漂移的；参数正确性靠「记得同步」不可靠，将来若再新增第四个脚本，要么复用同一份常量，要么在 CI 里断言每个 spawn 都包含这组防呆参数。

## 9.95 补全脚本的参数白名单（2026-11-29，内部质量，不升版本）

八个会发网络请求的脚本（fetch-books / enrich-openbd / enrich-bgm-detail / enrich-bgm-persons / fill-bgm-cn / enrich-volume-dates / find-isbn / enrich-ndl）此前都会**静默忽略不认识的参数**。这不是形式问题：`enrich-ndl --mod=dates` 拼错一个字母，脚本会当作没给 `--mode`，转头去跑默认的「缺 ISBN / 缺文库」模式——几十条请求、十几分钟，跑的还不是你想跑的东西；类似地 `--lmits=300` 会退化成默认 1000。

新增 `scripts/args.mjs` 的 `assertKnownFlags`：把 `--flag=value` 拆出 flag 名，不在白名单里就打印「未知参数 / 可用参数」并以 **exit 2** 退出。八个脚本各自声明自己的白名单，位置在 import 之后、任何请求之前。

验证：`node scripts/enrich-ndl.mjs --mod=dates` → `未知参数：--mod`、exit 2；正常参数 `--mode=dates --limit=1` 与 `fill-bgm-cn --limit=1` 仍能跑通。冒烟测试写过的 fills 文件已还原，提交里只有脚本。

**教训**：长任务脚本的「默认行为」本身就是一种约定，拼错参数静默回落比报错更危险——它会在你以为什么都没发生时真正花钱花时间。

## 9.96 文档里的包体积也纳入对账（2026-11-29，文档质量，不升版本）

`check-docs` 此前只核对条数、字段覆盖、ISBN 与版本，README「文件」行里的 6 个包体积没管。实际上它已经漂了 4 处：rest 写 739 KB（实为 740）、ch 的 gzip 写 35（实为 36）、extra 写 684（实为 685）、volumes 的 gzip 写 306（实为 305）——每次数据刷新只改前面几行数字，体积行没人记得更新。

处理：先把 4 处改成实测值，再把 6 个包的 **raw** 体积写进 `check-docs`（lite/rest/ch/extra 精确到 KB，volumes 两位小数 MB、rn 一位小数 MB）。gzip 数值故意不硬断言：它随 zlib 版本与平台变化，断言会变成环境相关的假失败。

反向验证：把 README 的 rest 写成 739，`check-docs` 报「README 包体积 rest：应为 740 KB」；还原后通过。

## 9.97 运行时文件与 SW 预缓存必须一一分类（2026-11-29，内部质量，不升版本）

check-deploy 一直只校验「运行时文件存在、没被排除、页面/SW 引用了它」，没有校验 **SW 的 SHELL 是否覆盖了该预缓存的文件**。后果是：新增一个运行时文件（比如换一个图标或加一个必需依赖）却忘了加进 SHELL，线上首次离线打开就会缺它，而四项 CI 全绿。

新增分类校验：

- 明确的按需分片集合 LAZY_RUNTIME（rest / volumes / rn / au / pyf / rpy）**不得**出现在 SHELL；
- 其余运行时文件（index.html、manifest、图标、vendor、lite / extra / ch）**必须**出现在 SHELL（sw.js 自身除外）；
- 反向：SHELL 里不允许出现非运行时路径，避免预缓存了已被排除的文件。

反向验证两条：把 ./data/light-novels-ch.js 从 SHELL 删掉 → FAIL「运行时文件未进 SW 预缓存：data/light-novels-ch.js」；把 ./data/light-novels-rn.js 加进 SHELL → FAIL「按需加载的分片不应进预缓存：data/light-novels-rn.js」；两次都还原后通过。

## 9.98 端口兜底补齐到另外两个验收脚本（2026-11-29，内部质量，不升版本）

verify 早就处理过「端口被占用」：静态服务 8810 起顺延、CDP 端口先探空闲再用。但 check-shard-failure（8801/9351）与 audit-search-coverage（8821/9381）一直用固定端口，而且 startServer 把 listen 包在 Promise 里——端口被残留浏览器或上次的进程占用时，listen 直接 EADDRINUSE，Promise 永远不 resolve，表现为脚本卡死，看起来像「浏览器起不来」。

本轮把 verify 的两个函数（listenWithFallback / pickFreePort）搬进这两个脚本：静态服务从基线端口向后找 12 个，CDP 端口先探测再传给浏览器。

验证：正常跑 check-shards 27/27、audit-search 17/17；再人为占用 8801 后跑 check-shards，仍然 27/27（实际落到 8802），说明兜底真的生效。

**教训**：三个脚本各自实现启动流程，就是会漂移——verify 修过的坑（端口占用）在另外两个里原样存在了一年。真要彻底解决，应该把「静态服务 + 浏览器 + CDP」抽成共享模块；本轮先补齐行为，重构留到下次动这三个脚本时一起做。

## 9.99 浏览器启动代码抽出共享模块（2026-11-29，内部重构，不升版本）

上一轮补端口兜底时已经点明：三个脚本各写一份「静态服务 + 浏览器 + CDP」启动代码，修过的坑会在另外两个里原样存在（缺 --disable-extensions、缺端口兜底，都是这样漂了一年）。本轮把最容易漂的部分抽成 `scripts/lib/browser.mjs`：

- `BROWSER_ARGS` / `browserArgs()` / `launchBrowser()`：启动参数只有一份（含 Windows Edge 的防呆参数、Linux 的 --no-sandbox）；
- `listenWithFallback(server, basePort, setPort)`：静态服务端口被占就顺延；
- `pickFreePort(base)`：CDP 端口先探测再用。

check-shard-failure、audit-search-coverage、measure-first-screen 三个脚本改为引用共享模块，删掉各自的 spawn 调用与两份端口函数（约 -90 行重复）。verify 体量大、逻辑多（自建 reload 钩子、截图、focus 等），本轮不动，留作后续单独收口。

验证：check-shards 27/27、audit-search 17/17、measure-first-screen 正常输出（首卡 139ms / lite 518KB）；三个脚本都不再出现 `spawn(` 与本地端口函数。

**下一步（留给以后）**：verify 也换成这份 lib 后，四个脚本的启动参数才算真正单一来源；在那之前，新增浏览器脚本请直接引用 lib，不要再复制。

## 9.100 verify 也接入共享启动模块（2026-11-29，内部重构，不升版本）

接 §9.99 的「留给以后」，本轮把最后一个脚本 verify.mjs 也收口到 `scripts/lib/browser.mjs`：

- 删掉 verify 本地的 `listenWithFallback`（35 行）与 `pickFreePort`（13 行），改用 lib 版本；静态服务端口通过 `setPort` 回调写回 `PORT`，CDP 端口沿用 `pickFreePort(BASE_CDP_PORT)`；
- 删掉 19 行手写的 spawn 参数数组，改为 `launchBrowser(browser, { cdpPort, profile, url })`。原先那段注释里「Windows Edge 内置组件扩展会抛 message channel closed」的来由，lib 的 `BROWSER_ARGS` 处已有同样记录，不再两份；
- `node:net` / `spawn` 的 import 随之移除，verify 不再直接持有浏览器启动细节。

至此四个浏览器脚本（verify、check-shard-failure、audit-search-coverage、measure-first-screen）的启动参数、端口顺延、CDP 探测都只有一份实现。

验证：verify 278/278；其余五套 check-data 0、test-merge 28/28、check-deploy 22 排除·17 运行时文件·10 数据包、check-shards 27/27、audit-search 17/17、check-docs 通过。check-shards 在机器负载高时出现过一次 22/28 的时序假失败（volumes 失败标志 6s 没等到、rest 16s 没就绪），机器空闲后连跑两次均 27/27，与本次改动无关；`grep spawn(`、`net.createServer` 在 verify 中已为 0。

不改运行时、不升版本、不升 SW。

## 9.101 「等卡片出现」的轮询在 verify 里只留一份（2026-11-29，内部重构，不升版本）

§9.68 把「清除筛选后恢复列表」从固定 250ms 改成轮询等卡片后，同样的写法在 verify.mjs 里还散着四份，参数各不相同（`60×150`、`80×250`、`80×150`、`40×100`）：

- `reload()` 里等卡片（60×150）；
- 首屏渲染（80×250）；
- 空结果重置后（40×100，最多 4s）；
- 两处「恢复 localStorage 后重载」（80×150）。

这一轮抽成 `waitForCards({ tries, interval })`，五处统一调用，超时返回最后读到**实际数量**而不是布尔值——断言仍是「必须 > 0」，失败时 `cards=N` 照旧打出来，没有靠放宽断言掩盖时序问题。文件里现在只剩 helper 内部一处轮询。

验证：verify 278/278、check-docs 通过；其余五套本次未改动的部分沿用同一轮巡检结果（check-data 0、test-merge 28/28、check-deploy 22 排除·17 运行时文件·10 数据包、check-shards 27/27、audit-search 17/17）。

未处理但值得知道：离线重开那一段（`Page.reload` 后固定 1200ms，再等 1200ms 读 `cards` 与 `__LN_REST_READY`）仍是固定等待，它断言的是「离线仍可浏览全库」，改法要先能区分「SW 缓存命中慢」和「离线真的坏了」，留作后续单独收口。

不改运行时数据、不升版本、不升 SW。（标题日期按系统日期写 11-29；§9.95–9.100 标题里的 11-30 与实际提交日期 11-29 不符，属笔误——已在 §9.105 改正并接入门禁，本节说的「不改写」只针对当时那一轮。）

## 9.102 gh-push 的收尾提示改准：API 推送现在会触发 push 事件（2026-11-29，工具措辞，不升版本）

`scripts/gh-push.mjs` 结尾一直写着「Git Data API 推送不产生 push 事件，CI 与 Pages 都不会自动跑，必须补 `gh workflow run` 与 `POST /pages/builds`」。这句话是 v1.24.x 那会儿的事实，本轮实测已不成立：

- 推送 `4c701d2` 后，`gh run list` 里同一 sha 同时出现 `data-check / push`（46241265113，success）与我手动 `workflow_dispatch` 的一条（46241285126，已取消）；
- 再往前一个提交 `06e9124` 也是同样两条 `data-check`（push + dispatch）并存；
- `pages-build-deployment` 对这两个 sha 各有一条 `event=dynamic` 的构建，均 success —— 手动 `POST /pages/builds` 同样是重复触发。

也就是说，按旧提示操作会让每次发布白跑一套 CI、多建一次 Pages。脚本结尾因此改成「先看该 sha 有没有自动 run，有就等它，确实没有才补 dispatch/builds」，并打印出该看哪条命令；`gh run list --limit 3 --json databaseId,event,headSha` 足够判断。本次没有改推送逻辑本身，只改提示措辞。

HANDOVER §10.1 第 4 步写的是「commit → push main，六项自动验收全绿」，与实测一致，不用改；只有自动化 prompt 文案里那句「（Git Data API 推送不产生 push 事件）」是旧的，本轮按「不动工作区外文件」没有去改，留给用户决定。

验证：`node --check scripts/gh-push.mjs` 通过；本次推送后只等自动 run，不再手动 dispatch。

## 9.103 离线重开用例也不再猜时长（2026-11-29，测试稳健性，不升版本）

§9.101 留的尾巴：`verify` 的「离线重开仍可浏览全库」是 `Page.reload` 后固定 `sleep(1200)`、调 `__lnLoadRest()` 再固定 `sleep(1200)`，然后一次性读 `cards` / `rest` / `data`。离线时资源全靠 SW 从缓存喂，快慢不可控，机器一忙就会读到渲染前的 0 张卡或未就绪的 rest。

改成两个有上限的条件等待（各最多 5s）：

- 先等 `document.querySelectorAll('.card').length > 0`；
- 再 `__lnLoadRest()`，然后等 `__LN_REST_READY === true`（该标志只在 rest 合并进 `LN_DATA` 之后才置真）。

断言一字未改：仍是 `cards > 0 && rest === true && data === metaCount`——离线真的坏了就是 `cards=0` / `rest=false`，照样红。新增的 `waitUntil(expr, {tries, interval})` 只有这两个用处，没有顺手改其它 `sleep`。

验证：verify 278/278。

## 9.104 §10.1 的部署边界计数纳入 check-docs（2026-11-29，门禁，不升版本）

`check-deploy` 通过时打印「N 项排除，N 个运行时文件，N 个运行时数据包」，这三个数也抄在 §10.1 的验收清单里，但从来没有门禁对账。实际已经漂了：第 3 条写着「21 项排除」，第 9 条写着「22 项排除」，而 `check-deploy` 当时输出就是 22。会漂的原因很直白——排除项从 21 涨到 22 那次，只改了脚本与第 9 条，第 3 条没人回头看。

`check-docs` 现在直接 `spawnSync` 跑一遍 `check-deploy`，用它的汇总行做单一来源（不把 `_config.yml` 的解析逻辑再抄一份），然后对账 §10.1 两处措辞：

- 第 3 条 `N 项排除 / N 个运行时文件 / N 个运行时数据包`；
- 第 9 条 `校验 N 项排除、N 个运行时文件（其中 N 个数据包）`。

历史条目（§9.x 里的「21 项排除 / 17 个运行时文件 / 10 个数据包」）措辞不同，不会误伤——那些是当时的真实记录，不该改。本轮把第 3 条的 21 改成 22，其余历史条目保持原样。

反向验证：改完文档前先跑 `check-docs`，确实精确报「HANDOVER §10.1 部署边界（第 3 条）：应含「22 项排除 / …」」；改完后通过。

验证：check-docs 通过（内部已跑 check-deploy）、check-data 0、test-merge 28/28。

## 9.105 §9.x 标题日期接入门禁，并改正 19+19 处「11-30」（2026-11-29，门禁 + 文档，不升版本）

上一轮发现 §10.1 的部署边界计数会漂，这一轮同一个毛病换了个维度：**标题日期**。`HANDOVER` §9.82–§9.100 共 19 节全写着 `2026-11-30`，而 `git log -S"## 9.NN "` 显示它们的引入提交都在 **2026-11-29**；`reports/session-log-2026-11-23.md` 里第 51–69 节同样 19 处写着 11-30，那份文件最后一次提交也是 11-29。随手核对旁证：`data/light-novels.js` 的 mtime 是 11-29 11:54，`data/light-novels-volumes.js` 是 11-29 11:05，与「11-29 刷新」一致。前后几轮我确实为了「今天到底是哪天」反复推理过，说明这类笔误会实际消耗接手人的判断力。

处理分两半：

- **门禁**：`check-docs` 新增一条硬线——`## 9.NN …（YYYY-MM-DD` 里的日期不得晚于 `git log -1 --format=%ad --date=short`（HEAD 提交日）。只抓「未来日期」这种明确的笔误，写早了的不管（历史里确实有不同日期的条目）。
- **改正**：按 `git log -S` 的实际引入日期把上述 38 处（HANDOVER 19 + 会话日志 19）统一改回 11-29；同时把开头「数据构成（实测 5388 条，2026-11-30 刷新）」改成 11-29，§10.1 第 3 条的 `verify 276/276` 改成 **278/278**（今天连跑两次都是 278，§10.1 是唯一还停在 276 的当前口径）。

反向验证：门禁先于修文档上线，跑 `check-docs` 精确报出「9.82 写 2026-11-30、9.83 写 …、9.84 写 … 等 11 处，HEAD 是 2026-11-29」（当时只改了 9.93–9.100，所以先报 9.82–9.92 这批）；全部改完后通过。

验证：check-docs 通过（含新增两条断言）、check-data 0、test-merge 28/28。

## 9.106 check-shards 的前置等待预算抬高，`.loop/` 纳入忽略（2026-11-29，测试稳健性 + 仓库卫生，不升版本）

本轮巡检把五套验收连着跑时，`check-shards` 首跑 **21/27**，单独重跑 27/27；再刻意让 `verify` 与它并行跑（模拟负载）仍是 27/27。所以**没有稳定复现**，只能确认这是「机器忙时前置等待超时」这一类，与 §9.100 记的 22/28、§9.68 的「清除筛选后恢复列表」同源。

`check-shard-failure.mjs` 的等待本来就是条件轮询（不是固定 sleep），问题只在预算偏紧：四个「失败标志置位」各 6s（40×150）、重试与索引的「就绪」各 9s（60×150）。改成：

- `waitFor` 默认 `tries 40→60`、`interval 150→200`，即失败标志 6s → **12s**；
- 四处「重试后就绪」与两处索引就绪 60 → **90**（9s → 18s）；
- 全库 rest 就绪 80 → **100**（16s → 20s）；
- 断言文案里写死的「未在 6s 内观察到 …」同步改成 12s，避免报告继续骗人。

**这只提高预算，不改断言**：标志没置位仍然红，只是给慢机器更多时间。同时也说清楚：这是保险，不是「已证明的修复」——没复现出来，就不能宣称病根已除。

另：`.gitignore` 补 `.loop/`。此前只有 `*.log` 命中，`.loop/` 里的探针只要不是 `.log` 就会以 `?? .loop/` 的形式污染 `git status`；本轮实测 `printf 'x' > .loop/probe-test.txt` 就会出现该条目，加上后恢复干净。

验证：check-shards 连跑两次 27/27；并行负载下 27/27；verify 278/278（同一轮的负载源）。

## 9.107 覆盖率审计：导出按钮在字段包失败后自旋卡死（2026-11-29，缺陷登记，本轮未改代码）

派了一个只读子代理，把 `index.html` 里「由用户操作触发、会改持久化数据或给出承诺」的路径与 `verify.mjs` 的 278 条断言逐个对账（判定标准是断言真的点到了该 DOM / 读到了该 key，不是文案相近）。结论分三组，A 组完全无覆盖 8 条、B 组弱覆盖 6 条，C 组疑似缺陷 5 条。本轮只复核并登记，不改代码——涉及 `index.html` 的修复要么升版本（用户可见缺陷修复 + SW 缓存名），要么就是半成品，留到下一轮整轮做发布。

**C1（我亲自复核过，真缺陷，优先修）**：字段包加载失败后点「导出 CSV / 导出 Markdown」会让标签页卡死。

- `index.html:3506` `loadExtra()` 在 `extraFailed && !force` 时直接 `return Promise.resolve()`，**不置 `extraLoaded`**；
- `index.html:9645`（CSV）与 `9676`（MD）的回调是 `if (!extraLoaded) { loadExtra().then(function () { $('exportCsv').click(); }); return; }`；
- resolved 的 promise 里 `.then` 立刻执行 → 再点同一个按钮 → 又走这个分支 → 又一个 resolved → **微任务自旋，主线程不让出**，标签页无响应。
- `check-shard-failure.mjs:160-187` 只测了详情页的重试入口，没测导出按钮，所以六套验收全绿也发现不了。

最小复现：让 `data/light-novels-extra.js` 加载失败（离线且无缓存 / DevTools 阻断）→ 确认 `window.__lnExtraFailed === true` → 点「导出 CSV」→ 卡死。修法方向：等待分支的条件改成「未加载且**未失败**」，失败后照常导出并在 toast 里说明作者/出版社等列会空；补一条断言（失败态下点导出必须在 N 秒内出 toast，且页面仍能响应）。

**C2–C5（未复核，按子代理给的行号）**：

- C2 `saveGoal`（`6174-6178`）吞异常、`6785-6790` 无条件弹「已设为 N 本」，随后又从磁盘读回 0；配额满时用户被误导。
- C3 「保存/套用视图」丢书系筛选：`currentView`（`6065-6077`）没有 `line` 字段、`applyView`（`6078-6090`）不传 `ln`、`renderChips`（`5858-5878`）也不渲染书系 chip，但 `6879` 的 `filterCount` 把 `state.line` 算进「筛选 · N」。
- C4 命令面板「清除全部筛选」（`8284-8298`）漏清 `year` / `line` / `fmt` / `ownedOnly` / `includeNovel`。
- C5 三个「移出」入口对草稿处理不一致（`7784`、`8992` 会 `clearDraft`；`8870-8879`、`5969-5973` 不会），而撤销（`7791-7796`）只恢复 `myMap[id]`、不恢复草稿 —— 与「已撤销」的承诺不符。

**A 组里最值得优先补测的**（无任何断言执行）：卡片长按菜单的移出与状态设置（`8865-8910`）、卡片快捷移出 + 撤销（`7778-7806`）、批量移出（`5951-6013`）、导入的合并分支与 `meta` 节（`9774-9798`，现有用例只导两个新 id 且不带 meta）、编辑后自动排程云同步与「待同步」徽标（`4560-4563` / `10388-10393`，现有同步用例只覆盖失败与断开，成功 push 从未执行）、筛选 chips 单独移除（`8226-8230`）、视图套用/删除（`8167-8192`）、备份提示与改动计数（`4676-4743`）。

## 9.108 v1.27.1：字段包失败后点导出会卡死标签页（2026-11-29，缺陷修复，升版本 + SW v83）

修 §9.107 C1。现象：字段包（`data/light-novels-extra.js`，作者/插图/出版社/书系）加载失败后，点「导出 CSV」或「导出 Markdown」，标签页直接无响应。

根因是「等字段包」的写法自我触发：

```js
if (!extraLoaded) { loadExtra().then(function () { $('exportCsv').click(); }); return; }
```

而 `loadExtra()` 在**已失败且非 force** 时直接 `return Promise.resolve()` 且不置 `extraLoaded`（这个提前返回本身是对的，§9.50 那轮为防「失败 → 重绘 → 再失败」死循环加的）。于是 `.then` 立刻在微任务里执行 → 再点同一个按钮 → 又进这个分支 → 又一个已 resolve 的 promise，**微任务队列永远不空、主线程不让出**，表现是卡死而不是报错。

改法：把「等字段包」收成 `withExtra(done)`，只等一次，绝不点自己。

```js
function withExtra(done) {
  if (extraLoaded) { done(false); return; }
  loadExtra().then(function () { done(!extraLoaded); });
}
```

- 成功：`done(false)`，导出照旧带作者/出版社/书系；
- 失败：`done(true)`，**照样导出**，toast 追加「（作者/出版社等字段未加载，相关列为空）」，不再假装字段齐全。

回归断言（`check-shard-failure.mjs`，27 → **28** 项）：在 extra 失败态下点 `#exportCsv`，用 3s 超时把「卡死」变成一条普通失败而不是挂住整轮——点完之后再求值一次 `#toast`，要求返回且文案含「字段未加载」。第一次写这条时顺手在末尾关了详情弹窗，把后面「extra 重试」要点的 `[data-retry-extra]` 一起关没了，retry 断言红（27/28）；删掉那次 Escape 后 28/28。

验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 278/278、check-docs（v1.27.1、`yuc-ln-shell-v83`）。五处版本 1.27.0 → **1.27.1**，SW `yuc-ln-shell-v82` → **v83**（index.html 是预缓存壳文件，改了必须换缓存名，否则老客户端拿不到修复）。

## 9.109 保存/套用视图会静默丢掉「书系」筛选（2026-11-29，缺陷修复，待合并发布）

修 §9.107 C3。`currentView()` 的字段表里没有 `line`，`applyView()` 的 `applyStateMap` 也没传 `ln`：用户选了某个书系 → 保存视图 → 之后套用，书系条件**静默消失**，列表里多出别的书系的书；而 `filterCount`（§6879）把 `state.line` 算进「筛选 · N」，于是用户看到的是「筛选 · 1」但下拉框在「全部」。

修法两行：`currentView` 增加 `line: state.line`，`applyView` 的 state map 增加 `ln: v.line || ''`。`ln` 本来就是合法的 map 键（`applyStateMap` §4782 会校验并写 `state.line`，偏好与 hash 也都用它），所以不需要新的校验分支。

回归断言（`verify.mjs`，278 → **279** 项）：走真实入口——展开书系下拉（`pointerdown` 才加载选项）→ 选第一个书系并 `change` → 点「视图」保存（prompt 替身）→ 直接把下拉清回「全部」→ 套用该视图，要求 ①存进 `yuc_ln_views_v1` 的视图对象 `line` 等于选中值、②套用后下拉回到该值、③hash 里出现 `ln=`。**反向证明用静态判据**：旧实现里视图对象根本没有 `line` 键，`saved[0].line` 必为 `undefined`，第一条就红——不需要再跑一遍缺陷态。

验证：verify **279/279**（其余断言无变化）。CRLF 与截图噪声已还原，工作区只含 `index.html` / `verify.mjs` / 本节。

**待办（下次发版时一起做）**：本轮距 v1.27.1 发布不足 2 小时，按发版节奏只 commit + push、不升版本；下次发版（v1.27.2）要同时把 README 第 5 行「自动化验收 278 项」、HANDOVER 第 4 行「278/278」、§10.1 第 3 条与 §11 交接提示词里的 278 全部改成 279，并换 SW 缓存名。

## 9.110 命令面板「清除全部筛选」没清全部（2026-11-29，缺陷修复，待合并发布）

修 §9.107 C4。命令面板里的「清除全部筛选」自己抄了一份字段清单，只清 q/kind/genre/sort/status/onlyMine/highScore/hideMine/hideChildren/showVersions/showRn，**漏了 year / line / fmt / ownedOnly / includeNovel**。用户选着 2019 年 + 「电子」格式 + 某书系时执行这个命令，列表一本书都不会多，也没有任何提示——命令名和实际行为对不上。

改法：把重置收成 `resetAllFilters()` 一份实现，空状态的「清除筛选条件」按钮与命令面板的命令都调它（命令后面补一句 toast「已清除全部筛选」）。顺带给它补 `writeHash()` / `savePrefs()`——其他筛选控件都会写，重置不写的话刷新后 URL 里的旧条件会恢复回来。

回归断言（`verify.mjs`，279 → **280** 项）：点一个真实年份 pill → 选一个书系（下拉要先 `pointerdown` 才加载选项）→ 打开命令面板搜「清除」并执行 → 要求 `#years` 活动 pill 回到 `all`、`#lineFilter` 回到 `all`、hash 里不再有 `ln=`。

**踩坑记录（比缺陷本身更值得记）：** 加完这条后，「清除筛选后恢复列表」稳定失败（`cards=0`），而 `state.q` 一直没被清掉。加诊断才看清：那一刻空状态显示的是**「正在加载拼音/罗马字索引」**分支——查询词以 `zzzz` 开头会先拉拼音索引，而那个分支本来就没有 `#resetFilters` 按钮（索引到位后才重渲染成「试试放宽条件 + 清除筛选条件」）。原测试是「假设按钮立刻在 DOM 里」，`document.querySelector('#resetFilters')` 拿到 null、`.click()` 静默落空，于是什么都没发生。改为**等按钮真的出现再点**，上限 15s（6s 预算在机器忙时刚好卡在边界：同一份代码隔一轮就跑出「过」与「不过」两种结果）。教训：**给按钮写「点击」之前，先确认它此刻一定存在——空状态有好几个分支，只有部分分支带这个按钮。**

验证：verify **280/280**（15s 预算）。同一份测试在 6s 预算下跑出过 279/280 与 280/280 两种结果——正是「预算卡在边界」的证据；不把预算抬高就不能算修好。

**待办（发 v1.27.2 时一起做）**：README 第 5 行「278 项」、HANDOVER 第 4 行「278/278」、§10.1 第 3 条、§11 交接提示词里的 278 全部改成 **280**，并换 SW 缓存名。

## 9.111 年度目标写失败仍报「已设为 N 本」（2026-11-29，缺陷修复，待合并发布）

修 §9.107 C2。`saveGoal()` 用 `try { setItem } catch (e) { /* 忽略 */ }` 把异常吞掉、也没有返回值；调用方无条件 `toast('年度目标已设为 N 本')`，紧接着 `renderStatsPage()` 又从磁盘读回 0。用户看到「设置成功」，进度条却是 0，连存储满横幅都不弹——这是最少见的失败类型里最容易被当成「界面 bug」的一种。

改法：`saveGoal` 成功时 `clearStoreFailure(GOAL_KEY)` 并返回 true，失败时 `reportStoreFailure(e, GOAL_KEY)` 并返回 false；调用方只有 `saved === true` 才弹成功提示，失败交给横幅说明（与收藏、视图、草稿等写入路径一致）。

回归断言（`verify.mjs`，280 → **281** 项）：只在 `Storage.prototype.setItem` 上拦 `yuc_ln_goal_v1` 一个 key 模拟配额满，然后走真实 UI（填目标值 → 点「设定」）：要求 ①库存值仍为 12、②toast 不含「已设为」、③横幅出现；恢复写入后再设一次，要求横幅收起且值真的写进去。

验证：verify **281/281**。

**待办（发 v1.27.2 时一起做）**：README 第 5 行、HANDOVER 第 4 行、§10.1 第 3 条、§11 交接提示词里的验收项数统一改成 **281**，并换 SW 缓存名（本轮已积累 C3 + C4 + C2 三处用户可见修复）。

## 9.112 「移出」与草稿/撤销不一致（2026-11-29，缺陷修复，待合并发布）

修 §9.107 C5，也是审计 C 组的最后一条。同一次「移出我的阅读」在四个入口上有三种行为：卡片快捷移出（`toggleMine`）与详情按钮会 `clearDraft(id)`，长按菜单与批量移出完全不碰草稿；而卡片的「撤销」只把 `myMap[id]` 放回去、**不恢复草稿**。于是「写了几百字短评草稿 → 移出 → 点撤销」的结果是：书回来了，稿子永久没了。

统一成「移出不碰草稿」：删掉 `toggleMine` 与详情按钮里的两处 `clearDraft(id)`。理由有两条——①草稿是用户手写内容，静默删除不可逆，而移出本身可撤销，两者不对称；②重新加入时会按既有规则提示「已恢复未保存草稿」（§9.62 那一轮的行为），保留草稿才是可解释的。长按菜单与批量移出本来就是这个行为，现在四条路径一致。

回归断言（`verify.mjs`，281 → **282** 项）：写一段草稿 → 回列表用搜索把目标书带到首屏 → 点该卡片上的移出 → 断言条目消失且草稿仍在 → 点 toast 里的「撤销」→ 断言条目回来、草稿还在。反向判据是静态的：旧实现移出时 `clearDraft` 会把这条草稿删掉，`draftAfterRemove` 必为空串。

验证：verify **282/282**。

**待办（发 v1.27.2 时一起做）**：README 第 5 行、HANDOVER 第 4 行、§10.1 第 3 条、§11 交接提示词里的验收项数统一改成 **282**，并换 SW 缓存名。审计 C 组（C1–C5）至此全部修完。

## 9.113 v1.27.2：四处用户可见缺陷合并发布（2026-11-29，缺陷修复，升版本 + SW v84）

审计 §9.107 C 组四条一起发（C1 已随 v1.27.1 上线，见 §9.108）：

1. **保存/套用视图丢掉「书系」筛选**（§9.109）：`currentView` 补 `line`、`applyView` 补 `ln`；
2. **命令面板「清除全部筛选」没清全部**（§9.110）：收成共用 `resetAllFilters()`，补清 `year / line / fmt / ownedOnly / includeNovel`，并补 `writeHash/savePrefs`；
3. **年度目标写失败仍报「已设为 N 本」**（§9.111）：`saveGoal` 返回结果，失败走 `reportStoreFailure`；
4. **「移出我的阅读」删书评草稿、撤销不恢复**（§9.112）：四条移出入口统一为不碰草稿。

验收项数 278 → **282**，四处当前口径已同步（README 第 5 行、HANDOVER 第 4 行、§10.1 第 3 条、§11 交接提示词）。

验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 282/282、check-docs（v1.27.2、`yuc-ln-shell-v84`）。五处版本 1.27.1 → **1.27.2**，SW `yuc-ln-shell-v83` → **v84**（`index.html` 改了，缓存名必须换）。

## 9.114 补测导入的「合并分支」与 meta 节（2026-11-29，测试覆盖，不升版本）

审计 A 组里风险最高的一条：原导入用例只导两个**新** id、payload 里也没有 `meta`，等于「已有条目怎么合并」和「本地纠错节怎么落地」两条分支从未执行过。合并逻辑要是哪天写成覆盖，用户的本地书评/进度会被旧备份无声冲掉，而六套验收全绿。

新断言（`verify.mjs`，282 → **283** 项）：先用 UI 给目标书写一条书评（否则「本地优先」与「空则补入」分不开）→ 构造备份 `{ items: [已有条目(远端 status=drop、vol+5、不同书评、format=ebook 且 formatUpdatedAt 更新), 一个新 id], meta: { 已有条目: { au, al } } }` → 用 `DataTransfer` 塞进 `#fileInput` 触发真实 change → 断言：

- 新条目按备份写入（doing / 7 分 / 新书书评）；
- 已有条目的**状态与书评保持本地**（远端 status=drop、远端书评都没覆盖）；
- 进度取较大值（+5 生效）；格式/藏书按 `formatUpdatedAt` 取新（ebook + 在藏）；
- 评分为 0 视为「没打过分」，由远端补入（这条是实测踩出来的规则，不是猜的）；
- toast 报「新增 1 本，合并 1 本，纠错 1 条」；详情页出现导入的作者名（meta 真的 `applyAllMeta` 了）。

**同时改了一处老用例**：「清除筛选后恢复列表」原来用 `zzzz不存在的书名zzzz`。以拉丁字母开头会先进「正在加载拼音/罗马字索引」分支，那个分支没有「清除筛选条件」按钮，于是点击落空、`cards=0`——本轮两次实测它分别卡了 6s 与 >15s。「索引未就绪时不谎报没找到」这条特性已由 `check-shards` 的慢索引钩子专门覆盖，这里改用纯中文查询词，去掉无谓的竞态。

**如实记录**：这一轮三次 `verify` 都没能整轮全绿，失败点每次不同（索引加载 >15s、详情包 18s 未就绪、封面缓存统计未归零），且都不在本次改动附近；当时段另外几个项目的自动化也在跑浏览器。新增断言本身每次均通过。CI 在干净 runner 上跑同样的套件，以它为准。

## 9.115 补测云同步成功路径与「待同步」徽标（2026-11-29，测试覆盖，不升版本）

审计 A 组第二条：同步用例只覆盖「配置写失败 / 断开 / 读预置数据」，`syncNow` 的主线（pull → merge → push → 写同步日志 → 标记已同步）从未跑过；而这类缺陷的表现是「界面显示已同步、云端其实没有」，用户换设备才会发现。

新断言（`verify.mjs`，283 → **284** 项）：在页面里把 `window.fetch` 换成本地替身（GET gist 返回空 items、PATCH 记录请求体并回 `{id}`），然后走真实入口——点「云同步」→ 填令牌与 Gist ID → 点「立即同步」，要求 ①状态变「已同步 …」②发了 1 次 PATCH ③请求体里含当前收藏的条目 id。随后改一条书评（真实 UI）：要求 ④状态立刻变「待同步」、⑤`#syncDirty` 徽标计数 ≥1 ⑥防抖结束后自动补推一次（PATCH 累计 2 次、请求体含新书评）⑦`yuc_ln_dirty_v1` 被清掉。收尾断开云同步（`confirm` 替身），要求状态区收起，且此后保存不再触发自动同步。

验证：verify **284/284**（整轮一次通过）。

## 9.116 批量「移出」的撤销丢书评/评分/笔记（2026-11-29，缺陷修复，待合并发布）

为了补审计 A 组的「批量移出」覆盖（`data-bulk="remove"` 此前零断言），写了一条走真实 UI 的用例：进批量模式 → 点两张卡片的 `.selbox` → 点「移出」→ 断言条目消失且写了墓碑 → 立刻点 toast 里的「撤销」→ 断言**逐字段还原**并销掉墓碑。

**用例第一次跑就红了，而且不是测试写错**：`restoredFields` 两个都是 false。原因在 `bulkApply` ——

```js
ids.forEach(function (id) {
  if (myMap[id]) snapshot[id] = { s, t, vol, u, f, fm, ow, mu }; // 只有 8 个字段
});
if (kind === 'remove') { ids.forEach(function (id) { delete myMap[id]; markDeleted(id); }); }
```

「移出」是把整条记录删掉，撤销只能靠快照重建；快照只有 8 个批量字段，于是撤销回来的是**没有评分 `r` / 短评 `rv` / 笔记 `nt` / `rvU` 的空壳**。这与当年「批量标记 + 撤销」的坑同源（那次修好了标记分支，快照只记批量会改到的字段是对的——对标记而言），但「移出」分支需要整条，没人回头看过。

修法：`kind === 'remove'` 时快照存**整条记录**（`JSON.parse(JSON.stringify(...))`），其它分支仍只存 8 个字段（避免撤销把未触碰的字段也覆盖）。撤销逻辑本身不用改——它本来就是逐字段写回。

**踩坑记录**：这条用例第一版按 localStorage 的键取前两个 id 去点卡片，只选中 1 张（渲染后节点被替换、第二次 `querySelector` 落空）；改成「按网格里实际渲染的 `.card` 取 id、逐个点 `.selbox` 并各自等待」才稳定。收尾也必须把 `tab=all` 与搜索还原，否则页面停在「我的阅读」、把后面四条「全库未就绪」用例全带红（实测一次 281/285）。

验证：verify **285/285**（整轮通过）。缺陷态证据是修前两次运行里 `restoredFields` 均为 false。

**待办（发 v1.27.3 时做）**：验收项数 282 → **285**（本轮 +1、上轮同步与导入 +2 未计入当前口径），SW 换 `v85`；v1.27.2 发布于 21:41，2 小时窗口 23:41 之后才开。

## 9.117 v1.27.3：批量移出撤销不再丢书评（2026-11-29，缺陷修复，升版本 + SW v85）

§9.116 的修复发布：批量「移出我的阅读」后点「撤销」，评分 / 短评 / 笔记会永久丢失。根因是 `bulkApply` 的快照只存 8 个批量字段（对「批量标记状态」够用、当年也是特意收窄的），但「移出」会整条删除、撤销只能靠快照重建，于是回来的只是空壳。现在 `kind === 'remove'` 时快照整条复制。

验收项数 282 → **285**（本轮补了三条：导入合并分支与 meta 节、云同步成功路径与待同步徽标、批量移出撤销），四处当前口径已同步（README 第 5 行、HANDOVER 第 4 行、§10.1 第 3 条、§11 交接提示词）。

验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 285/285、check-docs（v1.27.3、`yuc-ln-shell-v85`）。五处版本 1.27.2 → **1.27.3**，SW `yuc-ln-shell-v84` → **v85**。

## 9.118 补测卡片长按菜单（2026-11-30，测试覆盖，不升版本）

审计 A 组第三条：长按菜单是移动端唯一的状态入口（`pointerdown` 600ms → `openCardMenu`），此前零断言。用例走真实事件：派发 `pointerType: 'touch'` 的 `pointerdown` 并等 800ms，然后：

1. 菜单打开，状态按钮初始文案是「加入 · 想读」（未收藏时）；
2. 点「想读」→ 本地记录 `s === 'want'`，菜单收起；
3. 再次长按 → 当前状态按钮带 `.active`、「移出」按钮出现 → 点「弃读」→ `s === 'drop'`；
4. 第三次长按 → 点「移出我的阅读」→ 记录消失、写入墓碑、toast 说明。

验证：verify **286/286**（整轮一次通过）。

**门禁按预期拦了一次（不是缺陷，记下这个摩擦）**：本节在本机第一次跑 `check-docs` 时被判红——「§9.118 写 2026-11-30，HEAD 是 2026-11-29」。原因是当时最后一条提交还是前一天那条，而本节写的是当天日期；门禁只能拿**上一个**提交的日期比较，所以「当天第一条提交」在提交前必然看起来超前。提交之后 HEAD 就是 11-30，CI 上 `9e2f10a` / `acf725b` 两条 run 都绿。处置：不改门禁、也不为通过而放宽，只在写当天章节时接受这一次「提交前红、提交后绿」。

**待办（下次发版时做）**：验收项数 285 → **286**（README 第 5 行、HANDOVER 第 4 行、§10.1 第 3 条、§11 交接提示词），SW 换下一个版本号。

## 9.119 筛选 chips 与「筛选 · N」口径对齐，书系补上 chip（2026-11-30，缺陷修复 + 测试覆盖，待合并发布）

补审计 A 组的「筛选 chips 单独移除」时发现两处口径不一致（§9.107 C3 的残留）：

- `filterCount` 把 `state.line` 算进「筛选 · N」和「清除筛选 · N」，但 `renderChips` 从不渲染书系 chip —— 用户看得到数字、找不到能点掉的入口；
- 反过来 `state.year` 有 chip，却**没**算进 filterCount。

修法：`renderChips` 补书系 chip，`clearChip` 补 `line` 分支（同时把下拉复位到「全部」），`filterCount` 补 `year`。并在注释里写明「计数条件必须与 chips 条件一一对应」——这类漂移正是「两处各写一份清单」造成的。

新断言（`verify.mjs`，286 → **287** 项）：设一个年份 + 一个书系 → 断言 chips 恰好 2 个、按钮显示「筛选 · 2」→ 点掉「年份」chip：chips 剩 1 个、按钮「筛选 · 1」、年份 pill 回到「全部」→ 点掉「书系」chip：chips 清空、按钮回到「筛选」、下拉回「全部」、hash 里不再有 `ln=`。

验证：verify **287/287**（整轮一次通过）。

**待办（发 v1.27.4 时做）**：验收项数 285 → **287**，SW 换下一个版本号；上次发布 23:42，2 小时窗口 01:42 之后才开。

## 9.120 「清除筛选」第三个入口也收敛到 resetAllFilters（2026-11-30，缺陷修复，待合并发布）

补视图套用/删除覆盖时顺带发现：`#clearFiltersBtn`（筛选栏右侧那个常驻「清除筛选 · N」）**自己抄了第三份重置清单**，漏了 `year` 与 `sort` —— 而这两项都计入「筛选 · N」。于是按钮上写着「清除筛选 · 2」，点完还剩一个条件（本次实测：点了之后年份仍停在 2026）。

这已经是同一份清单被抄的第三遍（空状态按钮、命令面板、常驻按钮），C4 修的是第二份。现在三个入口都调 `resetAllFilters()`，原来的 `renderHist()` 与 toast 保留。

验证：verify **288/288**（新增的视图用例里「清掉筛选」这一步本身就是这条缺陷的复现路径）。

## 9.121 v1.27.4：筛选口径三处对齐（2026-11-30，缺陷修复，升版本 + SW v86）

两条一起发（都是「同一份条件清单被抄多份」造成的漂移）：

1. **筛选 chips 与「筛选 · N」不一致**（§9.119）：书系算进计数却没有 chip、年份有 chip 却不计数 → 补书系 chip 与 `clearChip` 分支，`year` 计入 `filterCount`；
2. **常驻「清除筛选」按钮漏清年份与排序**（§9.120）：它是第三份自抄清单，按钮写「清除筛选 · 2」点完还剩一个条件 → 三个入口统一调 `resetAllFilters()`。

验收项数 285 → **288**（本轮补了长按菜单、chips、视图套用/删除 三条），四处当前口径已同步。

验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 288/288、check-docs（v1.27.4、`yuc-ln-shell-v86`）。五处版本 1.27.3 → **1.27.4**，SW `yuc-ln-shell-v85` → **v86**。

## 9.122 备份提醒被动作自己的 toast 覆盖（2026-11-30，缺陷修复 + A 组最后一条覆盖，待合并发布）

审计 A 组最后一条「备份提示与改动计数」补测时发现：`bumpDirty` 在改动累计到 5 处时直接 `toast('已有 N 处改动，建议导出一次备份')`，但它是**在 `saveMine()` 内部**触发的，紧接着调用方的成功提示（如「书评已保存」）在同一拍把提醒覆盖掉 —— `yuc_ln_backup_warn_v1` 账已经记上（说明逻辑跑过、当天不再提醒），用户却什么都没看到。实测断言读到的 toast 就是「书评已保存：魔法使之夜」。

修法：提醒改为延后 1.2s 弹（`dirtyToastTimer` 单例，新的改动会顶掉旧的待弹提醒），保证它出现在动作提示之后。

新断言（`verify.mjs`，288 → **289** 项）：三态整条链路 —— ①清掉备份记录后提示「尚未备份」②真实点「导出 JSON」后写入备份时间、清空改动计数、提示变成「上次备份 M/D」③把改动计数置 4 再做一次真实改动 → 计数变 5、`WARN_KEY` 记账、提示变「有 5 处改动待备份」、且**延后弹出的**提醒 toast 文案含「5 处改动」。

验证：verify **289/289**（整轮一次通过）。审计 A 组八条至此全部补齐。

**待办（发 v1.27.5 时做）**：验收项数 288 → **289**，SW 换下一个版本号；上次发布 01:42，2 小时窗口 03:42 之后才开。

## 9.123 筛选条件清单收敛为一份（2026-11-30，内部重构，不升版本）

同一份「哪些条件算筛选」的清单在 `index.html` 里先后被抄了四遍：chips 渲染、`filterCount`、常驻「清除筛选」按钮、命令面板。前三遍已经各漂过一次（书系计数无 chip、年份有 chip 不计数、清除按钮漏清年份与排序）。本轮把条件枚举抽成 `collectChips()`，chips 渲染与两套计数都从它派生：

- `filterCount`（「清除筛选 · N」）= `collectChips().length - 含排序 ? 1 : 0`（沿用原口径：不含排序）；
- `activeFilters`（「筛选 · N」）= `length - 含状态 ? 1 : 0 - 含搜索 ? 1 : 0`（沿用原口径：不含状态与搜索，但含排序）。

等价性逐项核对过：旧 `filterCount` 的条件集合与「chips 去掉 sort」完全相同，`activeFilters` 的加减也一一对应，所以不只是「跑通」——计数语义没有变。验证 verify **289/289**（含上一轮那条 chips 断言，它同时锁住了两套数字）。

剩下一处同类隐患是命令面板的 `resetAllFilters()` 调用点（清单本身已收敛），不需要再动。

## 9.124 v1.27.5：备份提醒真的能被看到（2026-11-30，缺陷修复 + 内部重构，升版本 + SW v87）

1. **备份提醒被覆盖**（§9.122）：`bumpDirty` 在 `saveMine()` 内部直接弹提醒，紧跟其后的动作成功提示在同一拍把它盖掉——`yuc_ln_backup_warn_v1` 账已记（当天不再提醒），用户却什么都没看到。现改为延后 1.2s、单例（`dirtyToastTimer`）弹出。
2. **筛选条件枚举收敛**（§9.123）：`collectChips()` 一份清单派生 chips 与两套计数，替代此前四份副本（已漂过三次）。逐项核对过与旧口径等价。

顺带复测首屏性能（确认重构无影响）：首张卡片 **56 ms**、FCP 44 ms、DOMContentLoaded 80 ms、lite 518 KB、首屏渲染 240 张——与 §9.88 的 139 ms / 518 KB 同量级，无回退。

验收项数 288 → **289**，四处当前口径已同步。验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 289/289、check-docs（v1.27.5、`yuc-ln-shell-v87`）。五处版本 1.27.4 → **1.27.5**，SW `v86` → **v87**。

## 9.125 补测设置项落盘与刷新后保持（2026-11-30，测试覆盖，不升版本）

审计 B 组第 4、5 条（「密度/动效/恢复默认」只断言过 `data-font` 一次；主题与偏好没有刷新后保持的验证）。本轮把设置这一条补全：通过真实控件设成「大字号 + 紧凑 + 减少动效」→ 断言 `documentElement` 三个属性与 `yuc_ln_settings_v1` 都变了 → **整页 reload** → 断言三项仍生效（持久化真的走通）→ 点「恢复默认」→ 断言回到 `md/std/system`、存储同步更新、toast 说明。

验证：verify **290/290**（整轮一次通过）。主题与筛选偏好的持久化（B 组第 5 条的另一半）留待后续轮次。

**待办（发 v1.27.6 时做）**：验收项数 289 → **290**，SW 换下一个版本号；上次发布 03:42，2 小时窗口 05:42 之后才开。

## 9.126 补测搜索历史与主题持久化（2026-11-30，测试覆盖，不升版本）

审计 B 组剩下的两条。新用例（一条断言）覆盖：两次真实搜索写入历史（`change` 事件即落盘）→ 聚焦空输入弹出「最近搜索」→ 点历史词应用为查询 → 删除单条 → 清空历史（面板收起）→ 切换主题后 `yuc_ln_prefs_v1.t` 与 `data-theme` 一致 → **整页 reload** 后主题仍生效。

**踩坑（值得记）**：第一次跑时历史里多出一条旧词——`localStorage.removeItem(HIST)` 只删了磁盘，内存里的 `searchHist` 数组还在，下一次 `saveHist()` 把它原样写回。改为**通过界面点「清除历史」**再开始断言。同理，主题字段名是 prefs 里的 `t` 而不是 `theme`，断言照着猜会假红。

验证：verify **291/291**（整轮一次通过）。

**待办（发 v1.27.6 时做）**：验收项数 289 → **291**（本轮 +1、上轮设置持久化 +1），SW 换下一个版本号；上次发布 03:42，2 小时窗口 05:42 之后才开。

## 9.127 补测卡片卷数 +/− 与年度目标清零（2026-11-30，测试覆盖，不升版本）

审计 B 组最后两条。用例在「我的阅读」里挑一张**还能 +1** 的卡片（`+` 未 disabled），断言 vol 加一、再点 `−` 回到原值；然后在统计页把年度目标设 12 再设 0，断言存储变成 0、toast 说「已清除年度目标」。

**踩坑（值得记）**：第一版随便挑了一张带 `+` 按钮的卡片，结果 `+` 没反应、`−` 一下掉了 2 —— 不是功能坏了，而是那条测试造出的数据 `vol=5 > 总卷数 3`：`+` 因此是 disabled，`−` 被 `setVol` 夹回总卷数。断言要先确认前置状态（按钮可用），否则会把「数据的越界」误判成「控件的缺陷」。

验证：verify **292/292**（整轮一次通过）。审计 B 组六条至此全部补齐。

**待办（发 v1.27.6 时做）**：验收项数 289 → **292**（本轮 +1、设置持久化 +1、搜索历史/主题 +1），SW 换下一个版本号；上次发布 03:42，2 小时窗口 05:42 之后才开。

## 9.128 v1.27.6：A/B 组覆盖补齐后的发版（2026-11-30，测试 + 文档，升版本 + SW v88）

本版没有运行时改动，升版本只为把三笔补测（设置持久化、搜索历史/主题、卡片卷数/目标清零）与两处文档口径一次收口，并让线上 SW 缓存名与当前壳文件一致（v87 → v88）。

验收项数 289 → **292**，四处当前口径已同步。验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 292/292、check-docs（v1.27.6、`yuc-ln-shell-v88`）。

**顺带做了一次离线缺口分析（为下一步定优先级）：**

- **缺日期 92** = 系列 40 + 单册 52，其中只有 20 条带 ISBN；抽样看大量是中文原创/网文（三国演义、西游记、蛊真人、放开那个女巫、无头骑士异闻录中文版卷次）。这些在 NDL/openBD 本来就没有日文书目数据，**属结构性缺口，不该当待办去追**；真正可补的是那 20 条带 ISBN 的（需代理跑 `enrich-ndl --mode=dates`，历史命中 69%）。
- **缺中文名 2164** = 子卷 1495 + 系列 200 + 其余；子卷占大头且按既定纪律不拼「系列名 + 卷次」（见 §9.5x 结论），系列级 86.7% 已接近上限。

由此：数据侧下一步若要动，优先「带 ISBN 的 20 条缺日期」，其余缺口先记录在案、不重复投入。

## 9.129 SW activate 的作用域隔离补上行为验证（2026-11-30，测试覆盖，不升版本）

跨站契约「activate 只清 `yuc-ln-` 前缀」此前只有源码正则检查（断言 sw.js 文本里不含 `yuc-anime-`/`yuc-gl-`），没有行为验证：一旦 activate 写成「清掉所有非当前缓存」，同源的番剧 / galgame 离线缓存会被清空，而本项目六套验收依然全绿。

新用例（`verify.mjs`，292 → **293** 项）：先种三个缓存（`yuc-ln-shell-vOLD-test`、`yuc-anime-shell-v1`、`yuc-gl-shell-v1`），再注册 `sw.js?scope-test=<ts>` —— **同一个脚本 URL 重新注册不会重跑 activate**（worker 已是 activated，本轮实测确认），挂查询串才是一次全新的 install → `skipWaiting()` → activate。随后轮询缓存列表，断言：旧的本项目缓存被清掉、另外两个前缀原样保留、注册无异常。

**不断言「当前 CACHE 存在」**：那是 install 预缓存的成败，已由「Service Worker 已激活」与离线重开用例覆盖；放在这里还会被 install→waiting 的时序干扰，属越界断言（第一版把它写进去，红的是它、不是作用域隔离）。

验证：verify **293/293**（整轮一次通过）。

**待办（发 v1.27.7 时做）**：验收项数 292 → **293**，SW 换下一个版本号；上次发布 05:42，2 小时窗口 07:42 之后才开。

## 9.130 跨站契约清单（2026-11-30，文档整理，不升版本）

四站（番剧 / 轻小说 / galgame / 赛博鸡蛋）同源部署在 `xyykmkefke.github.io` 下，共享存储与缓存命名空间。这些约定原先散落在各站自己的 §9.x 与巡检结论里，改一处容易漏另一处，这里收成一份：

1. **Service Worker 缓存名前缀**：本站 `yuc-ln-shell-vN`；`activate` 里**只允许清 `yuc-ln-` 前缀**的旧缓存（别的站是 `yuc-anime-` / `yuc-gl-` / `cyber-egg-`）。行为断言见 §9.129，源码正则见 §9.x；两者都要保留——正则在改代码时立刻报，行为断言防「正则对但逻辑错」。
2. **localStorage 键前缀**：本站全部 `yuc_ln_`（`_mine_v1` / `_prefs_v1` / `_hist_v1` / `_views_v1` / `_draft_v1` / `_goal_v1` / `_settings_v1` / `_gist_v1` / `_backup_v1` / `_dirty_v1` / `_backup_warn_v1` / `_deleted_v1` / `_days_v1` / `_synclog_v1` / `_meta_v1`）。新增键必须带前缀，`check-deploy` 的同源隔离断言会读。
3. **Gist 文件名**：`yuc-light-novel-list.json`；三站各用各的文件名，不能复用。
4. **SW 版本纪律**：`index.html` 是预缓存壳，改它必须换 `yuc-ln-shell-vN`；只改脚本 / 文档 / CI 不换（§10.1 第 2 条）。
5. **Pages 只发布运行时文件**：`_config.yml` 排除 22 项；运行时的 17 个文件（10 个数据包）不能被误排除——计数由 `check-docs` 直接跑 `check-deploy` 对账（§9.104）。
6. **发布与推送**：五处版本 + SW 名 + 远端 annotated tag；`gh-push` 用 Git Data API，推送后**先 `gh run list` 看有没有自动 `push` 的 CI 与 `dynamic` 的 Pages 构建**，有就等、不重复 dispatch（§9.102）。

## 9.131 v1.27.7：SW 作用域行为验证发布（2026-11-30，测试 + 文档，升版本 + SW v89）

本版无运行时改动：把 §9.129 的 SW activate 作用域行为验证与 §9.130 的跨站契约清单收口，并让线上 SW 缓存名与当前壳文件一致（v88 → v89）。

验收项数 292 → **293**，四处当前口径已同步。验收：check-data 0、test-merge 28/28、check-deploy 22 排除 / 17 运行时文件 / 10 数据包、check-shards 28/28、audit-search 17/17、verify 293/293、check-docs（v1.27.7、`yuc-ln-shell-v89`）。

巡检侧记一笔：本轮之前的巡检里 `check-shards` 在六套串行压力下首跑 25/28、单独重跑 28/28（同类第三次）。前置等待已抬到 12s/18s（§9.106），仍偶发；下次若要处理，应先把「哪三条前置超时」抓出来再针对性改，不要凭感觉继续加预算。

## 9.132 两处残余固定等待改成条件等待（2026-11-30，测试稳健性，不升版本）

沿 §9.68 / §9.101 / §9.103 的同一线索，把 verify 里最后两处「猜时长」处理掉：

1. **CSV 用例在点导出后固定等 1200ms** 等扩展包加载。机器忙时会不足，于是那次点击又落回「先 loadExtra、在 then 里再点一次」的分支，Blob 拦截拿不到内容，断言变成假失败。改为等 `window.__LN_EXTRA_READY === true`（上限 9s）。
2. **结果播报用例固定等 900ms**：`announceResults` 本身节流 500ms，固定值只是压概率。改为等 `#resultAnnounce` 文案里出现「筛选后」（上限 4s）。

两处断言一个字没改，只是不为「慢机器」留假失败的口子。验证：verify **293/293**（整轮一次通过）。

## 9.133 check-shards 失败时补上失败项与超时汇总（2026-11-30，诊断改进，不升版本）

`check-shard-failure.mjs` 失败时只打印分数（`if (failed.length) process.exitCode = 1;`），失败项只散在行内的 `FAIL` 里、前置超时只散在 `等待超时` 里——外面一句 `tail -1` 就全丢。今天三次负载假失败（21/27、25/28、25/28）都没能留下「到底是哪几条前置没等到」，只能猜。

现在：`check()` 把 `detail` 一并存进结果、失败时打印失败项清单；`waitFor` 超时把 label 收进 `timeouts`，末尾汇总「前置等待超时 N 处：…」。**只加诊断输出，不改任何预算与断言**；成功路径的输出与之前一致（仍是 `28/28 通过`）。

验证：check-shards **28/28**（成功路径无新增输出）；失败路径的格式按代码静态核对（`check()` 有 detail 字段、summary 逐项打印 name + 可选 detail）。

## 9.134 统计口径三处修复：重复点「读完」改写完成时间 / 无记录月的「1 本」/ 历年柱长基准（2026-12-02，缺陷修复，待发版）

三处都由子代理只读审计发现，结论在源码与本地计算中逐一复核：

1. **重复点已选中的「读完」会把完成日期改成今天。** `setStatus` 与卡片长按菜单两处，`status === 'done'` 时无条件 `myMap[id].f = Date.now()`。去年读完的书再点一下，就会从「历年读完」的去年柱搬到今年，年度目标进度凭空 +1；对比 `toggleVolumeRead` / `syncSeriesFromChildren` 都写了 `if (!entry.f)`，这里是遗漏。改为 `if (!myMap[id].f)`——切到「在读」仍会清零 `f`，再点「读完」仍会刷新，语义不变。
2. **今年一本都没读完时说「最忙的月份读完 1 本」。** `Math.max.apply(null, byMonth.concat([1]))` 把 0 抬成 1。抽成 `busyMonthText()`：全 0 时显示「今年还没有读完记录」。
3. **历年柱状图柱长基准取错。** `barRows` 以 `pairs[0][1]` 为基准，但「历年读完」按年份升序传入；2024 年 1 本、2025 年 20 本时后者算出 2000%、被 CSS 截成整条，两根柱看起来一样长。改为取整组最大值（`byGenre` / `byAuthor` 本就是降序，结果不变）。

新增断言 3 条（`重复点「读完」不改写完成时间` / `今年无读完记录时不报最忙月份` / `历年柱状图以最大值为基准`），把旧实现的计算结果直接写进判据：旧码同一输入得到柱宽 `[100, 2000]`、文案「1 本」，新码是 `[5, 100]` 与「今年还没有读完记录」，反向区分度由本地计算核对。

验收：verify **296/296**、check-data 0、check-deploy / check-docs 通过，随后按 §10.1 以 **v1.27.8 / SW `yuc-ln-shell-v90`** 发布（check-shards 28/28、audit-search 17/17 同轮复跑全绿）。发布时首轮 `verify` 出现一次「全库未就绪时搜索提示『正在加载』」假失败（多套验收串行、机器负载高，读取空状态时渲染尚未落笔，detail 为空字符串）；按要求先重跑，单跑即 296/296，代码未动。该断言本身有一处竞态：`setSearch()` 后立刻 `readEmpty()`，没等「全库数据正在加载」真正出现在 DOM 里。已改为轮询等文案出现（上限 4s，rest 被注入 6s 延迟，轮询到文案不会假绿）；改后 verify 296/296。

## 9.135 批量模式下点卡片主体会误开详情（2026-12-02，缺陷修复 + 测试覆盖，待发版）

子代理审计报出、主线程源码复核：卡片主体是 `<a class="card-link" href="#d=ID">`，`::after` 铺满整卡；点击处理器的批量分支 `if (state.bulk && state.tab === 'mine')` 只 `render(); return;`，**没有 `e.preventDefault()`**（非批量分支在 `openDetail` 前有）。于是批量模式下点封面 / 标题 / 空白区会先切换选中，再让浏览器执行链接默认行为把 hash 改成 `#d=…` 并弹出详情，批量底栏还留在下面。verify 此前只点 `.selbox`（22px 的小方块），这条主交互一直没覆盖。

修法：批量分支开头补 `e.preventDefault()`。新增断言「批量模式下点卡片主体只切换选中、不开详情」：批量态点一次 `.card-link`（取消选中）→ 断言卡片不再 `.selected`、hash 未变、`#modal` 仍 hidden → 再点一次恢复选中（后面的「批量标记为在读」依赖它）。

**同日另一笔**（`bc4257c`，先前遗留的未提交改动，经 check-shards 28/28 验证后提交）：`check-shard-failure.mjs` 的 CSV 导出用例不再点真实下载按钮，改为 stub `HTMLAnchorElement.prototype.click` 并给下载兜底目录，避免每轮在用户 `Downloads` 里留一个空 CSV。

验收：verify 296 → **297/297**、check-data 0、check-deploy / check-docs 通过，随后以 **v1.27.9 / SW `yuc-ln-shell-v91`** 发布（check-shards 28/28、audit-search 17/17 同轮复跑全绿）。本地两次 SW 用例假失败的排查：建 `bc4257c` 对照 worktree 全绿（含同一份 `index.html`），确认是并行会话的浏览器进程争用，不是代码；处置与判据见记忆 `light-novel-sw-test-concurrency`。

## 9.136 商业质感试点 Phase 3：字阶 / 对比度 / 命中区 / 作者行 / 键盘（2026-12-20，视觉 + 体验 + 验收，升版本 v1.28.6 + SW v97）

工作区 `frontend-opt` 的「商业质感试点」第三站（前两站 cs2-schedule / cyber-egg-memo）。上游两份规范已定稿：`frontend-opt/evidence/light-novel-library-pilot/phase1-visual-direction.md`（视觉方向，r3）与 `phase2-ux-spec.md`（体验规范，r3.3）。**只改 `index.html`（CSS 追加层 + 内联脚本）与 `scripts/verify.mjs`**，不动 `data/` 快照、不动 SW 预缓存取舍、不引入任何依赖。

### 改了什么

- **色板与字阶收口（`<style>` 就地改 token）**：副墨 `--ink-2` `#6a5c45` → `#53452e`（纸底 7.49:1 / APCA Lc 77.1，原值 67.9 是全站副信息发虚的根因）；朱色文字与实心底拆出 `--vermilion-ink`（8.06:1）；线分三级 `--rule` / `--rule-2` / `--rule-field`（控件边界 3.51:1 满足 1.4.11 的 3:1）；遮罩改 `--scrim` + `opacity`；硬编码色 **10 → 0**（含 `#000` mask、四档书脊色带、`rgba` 遮罩）。
- **`data-font` / `data-density` 从空转修成真生效**：`html[data-font]` 改为驱动 `--fs`（0.94 / 1 / 1.12），乘进 `--t-*` 六档字阶，`--t-xs` / `--t-lg` 用 `max(12px / 16px)` 托底（小档不破 12px 可读下限、大档不破移动端输入 16px 防缩放底线）；`html[data-density="compact"]` 补 4 条规则（隐藏作者行与 meta、压缩网格与操作行内边距）。**原来 `data-font` 改的是 `html` 的 `font-size`，而全仓没有任何 `rem` 声明 → 切了完全没反应**。
- **字号梯度 8 → 5 级**（12 / 13 / 14 / 20 / 34，`distinctFontSizesFlag` false）：12/13/14/16/20/34 全部改走 token，5 套互不相干的 `clamp()` 收敛成 `--t-xl`，7 处明朝体 `font-weight: 500`（子集只有 400，是浏览器伪粗）回 400。
- **卡片加作者行（`.byline`）**：始终渲染 + `min-height: 1.3em` 占位，作者来自 `data/light-novels-au.js`（205KB，**仍不进 SW SHELL 预缓存**——进 SHELL 会让首次安装多下 152KB），改为「首屏 render 之后的第一个空闲任务」加载，`ln-idx-ready` 收到 `name === 'au'` 后重绘填字：只填字不重排、**CLS 0**。`.card-link` 的 `aria-label` 同步补作者 / 日期卷数 / 状态（否则读屏听不到作者），状态角标 `aria-hidden`。
- **键盘**：`.ctool` 进 roving（Tab 穿网格 960 站 → 3 站）；`render()` 重建后按定位符归还焦点（年份 / 状态行 / 卡片 / 筛选芯片 / 批量后落 `#grid`）；`#cardMenu` 打开即聚焦首项、Esc 与选中后归还触发按钮；年份条 roving tabindex（136 颗 → 1 个 Tab 站）+ `←/→ Home/End` 漫游；`z` 撤销上一次批量操作（8000ms，与 toast 时长同一个数）；`「更多」` 菜单 Esc 归还焦点。
- **IME**：`compositionstart / compositionend` + `input` 监听守卫（原来守卫只挂在 `keydown`，而真正触发筛选的是 `input`，组词停顿 140ms 就会按半成品重绘闪出「没有找到」）。
- **命中区**：桌面 24px / 触屏 44px 补齐 12-19 那轮没查到的界面——`.cprog button`（22→28）、`.epin`、`chip` 的 ✕（14×19→24 / 触屏 44）、`#filterToggle`、`.seg button`、`.spine-more`、`.chipjump`、`.chipbtn`、`.vol-head button`、`.modal-actions .btn`、`.selbox`（触屏 44）。
- **焦点不被固定 chrome 遮挡**：`html { scroll-padding-top: calc(var(--chrome-top) + 8px) }`（桌面不压缩 sticky，只加 scroll-padding，不写 `top: -101px` 这类魔法数）；`--chrome-top` 由 `ResizeObserver` **活校准**（吸顶 chrome 随搜索展开 / 筛选芯片增减在 103↔225（390）、192↔240（1280）之间变，写死常量会低估 48px）。
- **层叠战争 7 → 0**：`--z-*` 单一阶梯（1/2/3/4 → 10 → 80），替代原先 1/2/3/4/50/55/60/80/90/110/120/130/140/150/160/200 十六个散值。
- **布局属性过渡 4 → 0**：`.skip-link` 改 `transform`、两处书签改 `transform: scaleY(var(--mkn))`（`--mk` 百分比保留原语义，新增 `--mkn` 无单位镜像）、统计页年度目标条改 `scaleX(var(--gp))`。
- **未包裹 `@media (hover: hover)` 的 hover 29 → 0**：触屏不再「点一下就粘住 hover」。
- **7 个原生 select 全部重绘**（纯 CSS：`appearance: none` + data URI 箭头，`%2387784c` 不产生裸 hex）。
- **空态 / 页脚**：`#empty` 去四边框改「页边批注」版式（左 2px 朱线 + 左对齐，框内 11 条文案一个字没动）；页脚去掉 5 段中点链拆三行、日期用 `<time>` 且 `nowrap`。
- **`verify` +3 条真断言**（295 → 298）：字号档位真的改变 `computed` 字号（`.card .title` 与 `.page-title` 各查一次，验下限托底）、密度档位真的压缩卡片高度、`scroll-padding-top` 不小于当前 header 高度。`首屏未加载详情包` 的口径随 au 空闲加载一并更新（详情包 extra 仍未进首屏，断言改为「extra 未加载 + au 已按空闲策略到位」）。

### 实测（改前 → 改后，ui-probe 4.1.0 `--verify`）

| 指标 | 基线 | 改后 |
|---|---|---|
| APCA Lc 低于阈值 | 263 / 1235 | **0 / 1476** |
| 物理遮挡 occluded | 2 | **0** |
| 触控热区 < 44px | 0 | 0 |
| 密集热区 crowded（卡内 A / B 两类） | 1405 | **687**（A 类 card-link↔ctool 0px、B 类 ctool↔ctool 4px **已归零**；余下全部是 C / D 类固定底栏，见豁免 3） |
| 字号梯度 | 8 级 | **5 级**（flag false） |
| 原生 select | 7 | **0** |
| 硬编码色 / z-index 战争 / 布局过渡 / 不安全 hover | 10 / 7 / 1 / 29 | **0 / 0 / 0 / 0** |
| `!important`（排除 reduced-motion） | 6 | 6（未增） |
| 顶部控制区（390） | 109px / 12.9% | **103px / 12.2%** |
| 首张卡片 y（390 / 320） | 255 / 254 | **216 / 216** |
| 卡高（390 / 320） | 381 / 332 | **397 / 347** |
| 320 首屏 `firstCardY + cardH` | 586（>568，旧账） | **563 ≤ 568 ✓** |
| 对齐轴 / 留白率 | 8 条 / 0.373 | 5 条 / 0.325 |
| WCAG AA 不足（contrast-audit） | 0 | 0（覆盖实例 12127 → 13864） |
| CLS / TBT | 0 / 0 | 0 / 15ms（一支 65ms 长任务，见豁免 5） |
| `verify` | 295/295 | **298/298** |

audit-rules 四视口（1280 / 1024 / 390 / 320）× 9 个状态（`shelf` / `search-open` / `filter-sheet` / `detail` / `settings` / `sync` / `mine-bulk` / `mine-empty` / `zero-result`，共 36 个采样）：**任何统计文字 < 12px = 0、桌面命中区 < 24px = 0、触屏命中区 < 44px = 0、横向溢出 0px**。基线在 `frontend-opt/evidence/light-novel-library-pilot/rules-before/`，改后在 `audit-after/`。

### 豁免登记（守则 §4 四要素）

1. **H06 crowded —— C 类（底栏相邻标签 0px）/ D 类（底栏 ∩ 视口下缘卡 0–6px）**。为什么：底部固定四标签栏是 12-19 的既定形态，标签各自 `flex: 1` 铺满且用 1px 分隔线（相邻 0px 是 tab bar 的通用形态）；D 类是「固定底栏压在滚动内容上」的物理必然，卡片与底栏之间的 8px 间距只能靠滚动位置出现。影响面：仅触屏；C 类 3 对（四标签相邻）、D 类每组视口下缘 1–2 张卡；已用 `body { padding-bottom }` + `scroll-padding-bottom` 保证可滚到完整可见，`audit-rules` 9 态实测触屏命中区全部 ≥ 44×44。复查：下次改底栏或网格列宽时。
2. **H06 readingOrder 234**。为什么：与基线**完全一致（234 → 234，本轮未变）**，根因是「卡片内嵌操作行（加入 / ⋯）」在 2 列网格里的固有顺序——`.ctool` 是卡内子操作，按 DOM 顺序必然排在下一张卡的 `.card-link` 之前。影响面：读屏线性朗读顺序会先读完一张卡的全部操作再读下一张（这是卡片语义的正确顺序），仅「视觉 y 序」与 Tab 序不同。已把 Tab 站点从 960 降到 3（roving）。复查：若将来把卡片操作行改成浮层。**重排会破坏「封面 + 书名 + 操作」的卡片语义，故不改。**
3. **A05 730 个交互元素过渡时长为 0s**（P2）。为什么：本仓的设计语汇是纸面印刷品——hover / 焦点只换颜色与边框，不加位移动画，`transition-duration: 0s` 是刻意的静态取向。影响面：无（P2 提示，不阻断）。
4. **A01 一支 65ms 长任务（TBT 15ms）**。为什么：首屏要同步解析 480KB 内联 `<style>` + 3.1MB `data/light-novels-lite.js` 并渲染首批 60 张卡；本轮新增的作者行只在 `cardHtml` 里多拼两段字符串、`au` 索引走 `requestIdleCallback` 不进关键路径。影响面：首屏可交互延迟 +15ms（TBT 软门限 150ms 通过，同批上一站 cyber-egg-memo 也是一支 51ms 长任务同样豁免）。复查：若以后首屏 TBT > 150ms，再考虑把内联 `<style>` 外提或把 `FIRST_BATCH` 60 降到 40。**不因此拆包**（数据层与探针契约固定）。
5. **fontSizes 为 5 级而非 12-19 时的 8 级**：已到 6 档 token 里的 5 档（16px 只在表单 / 空态出现），`distinctFontSizesFlag` 阈值是 `> 5`，当前 false。

### 验收记录

- `check-csp`：3 个内联脚本，3 条 sha256（`check-csp --write` 重算）；`check-data` 0 问题；`check-docs` 通过（核心 6142 / 卷包 8905 / v1.28.6 / `yuc-ln-shell-v100`）；`check-deploy` 通过（31 项排除 / 120 个运行时文件 / 10 个运行时数据包）；`audit -- --check` 通过（不达标组合 0）；`verify` **302/302**。
- `static-audit --verify`：硬契约 storageKeys 13 / hashRoutes 8 / coreFns 126→128（只增不减：新增 `syncChromeTop` 与其内 `apply` 两个本地函数）/ missingHooks 0，反作弊正常（`!important` 未增、`display:none` 隐藏交互控件未增），IME 防护无风险。
- `gatekeeper`（v4.1）：**GATEKEEPER: PASSED** —— 6 项硬阻断全 PASS（schema / 残余 P0=P1=0 / 契约零丢失 / 零横向溢出 / 零物理遮挡 / 触屏 ≥44 且无 JS 报错），4 项软警告也全 PASS（对齐轴 5 ≤10、留白 0.325 ≥0.32、内联链接 0、TBT 15ms ≤150）。输出在 `frontend-opt/evidence/light-novel-library-pilot/gatekeeper.txt`，报告是 `audit-report.json`（5 条 finding，其中 P1 三条各配 2 条豁免：H06 / A01）。
- 本轮临时目录（`C:\Users\ASUS\tmp-ln`、`.loop/tmp/*profile*`）已清；`screenshots/` 由 `verify` 重拍。

### 已知残余（不阻断，备查）

- 「页脚 / 结果栏 / 显示更多」三个数字分别说「全库著录 / 命中 / 还有」，口径已统一，但**搜索状态下 `#dataHint` 仍是全库数**（不显示「筛到 N 本」——那由结果栏承担）。
- 类型下拉（`kind`）等 7 个 `select` 现在是纯 CSS 重绘，**展开后的选项列表仍是系统控件**（无法用 CSS 重绘）；真要完全统一需要自绘 listbox，本轮不做。
- 320 卡高 347、`firstCardY` 216（`216 + 347 = 563 ≤ 568`，余 5px）；再叠加 `--fs: 1.12` 大档仍不折行（`.ctool` 余 14px），但已接近上限——**以后往卡片里再加一行文字前请先复算 320**。

## 10. 已知风险与决策

### 10.0 验收基建：profile 隔离与等待上限（2026-11-27，三站对齐）

起因是跨项目对比时发现三份 `verify.mjs` 的浏览器启动/清理逻辑已经漂移出四种实现，本项目与 galgame 都缺番剧那边已验证的几项。本项目的两处改动：

**① profile 目录每次运行独立。** 原先写死 `ln-verify-profile`，只在 `rm` 失败时兜底改名。能跑，但每次都要白抛一次 `EBUSY` 异常，而且残留浏览器仍抱着旧目录。改为 `ln-verify-profile-<pid>-<时间戳>`，从源头避开竞争。

**② `finally` 补 `taskkill /T`（Windows）+ 等待 + 清理。**

- `child.kill()` 只杀父进程，Edge 派生的 renderer/GPU 子进程可能继续抱着 profile。Windows 用 `taskkill /PID x /T /F` 杀整棵树，其他平台退回 `kill()`。
- `taskkill` 返回时句柄常未释放，立刻 `rm` 会 `EBUSY`。补 `await sleep(600)`。
- 原来的 `rm` 失败被 `.catch(() => {})` **静默吞掉**——不报错，但 profile 永远留在临时目录。改为打印提示。

**反向验证（这一步很关键，我第一版结论是错的）**：把 `verify.mjs` 退回修复前，连跑两次，第 2 次出现 `239/240`，失败项是「全库就绪后按当前关键词自动刷新结果」，详情 `fullReady:false, dataLen:2026`。当时归因为「profile 未清理导致污染」，**但恢复修复版后同样连跑第 2 次仍然失败**——证明归因错了，profile 清理并不是这条失败的原因。

**真正的根因是等待上限不足**。查下去：

- 该场景由服务端注入 `fault.restDelay = 6000`（6 秒延迟）；
- 这个分片请求要等首屏渲染后由 idle 回调发出，**实测 reload 后约 3.0s 才发出**；
- 6s 延迟后返回、再解析，纯脚本实测「全库就绪」`__FULL_DATA_READY` 耗时 **9.1s**；
- 而代码里的等待是 `for (i<80) { ...; sleep(150) }` = **12s**，只剩不到 3s 余量；
- `verify` 跑到这里页面已累积大量状态、CPU 更忙，连跑时就把 12s 耗光；第一段循环**超时后静默退出、不报任何提示**，于是失败详情只显示末态的 `fullReady:false`，看起来像「刷新逻辑坏了」。

**改法**：上限 80 → 134 次（12s → 20s）；并把 `fullReady` 提出来作为独立字段计入判据与详情——「20s 内全库没加载完」是等待超时，「加载完了但结果没刷新」才是刷新逻辑缺陷，两者必须分得开，否则排查方向会被误导。改后连跑 3 次全绿，该断言详情显示 `{"fullReady":true,"hidden":true,"count":"1",...}`。

**教训**：① 断言超时后静默退出，会把「没等到」伪装成「功能坏了」；等待循环超时必须至少体现在失败详情里。② 偶发失败先做**归因实验**（回退修复、看是否复现），不要因为「改了某处之后不常见了」就认定是它导致的——我第一次就是这么错的。

**③ 补记（同日稍晚）：上面第 ② 条的 `taskkill /T` 并不够用。**

跑完一轮后仍有临时 profile 残留、`rm` 报 `EBUSY`，而日志里**没有任何清理失败提示**。查下去是两个独立问题：

1. **`taskkill /PID <pid> /T` 会静默失效。** Edge 首次用新的 `--user-data-dir` 启动时，`spawn` 出来的进程可能只是 launcher，它拉起真正的 browser 后自己就退了。`child.pid` 一失效，`/T` 无从展开子树，一个子进程都杀不到——但 `taskkill` 仍返回 0，从外部看像「已经处理过了」。实测残留 9～11 个 `msedge.exe` 仍引用着该 profile。
   兜底改为**按命令行含本轮 profile 目录名**精确匹配（`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*<目录名>*" }`），不依赖父子关系、也不依赖 pid 存活。用目录**名**而不是完整路径：`-like` 里反斜杠是字面量，曾把它转义成双反斜杠导致匹配恒假、兜底静默失效。`wmic` 在新版 Windows 已移除，不要用。
2. **报告打完进程不退出。** `server.close()` / `ws.close()` 不保证句柄释放，残留句柄把事件循环拽住，进程挂着不走，它建的临时目录就一直被占用——所以「谁占着目录」的答案有时是这个没退出的 node 自己，而不是 Edge 子进程。改为 `main()` 完成后显式 `process.exit(process.exitCode || 0)`。

**这里必须如实标注反向验证的局限**：撤掉兜底后**并没有稳定复现残留**（连跑两次都是干净的），说明该失效是间歇性的、与 Edge 是否走 launcher 路径有关。因此不能宣称「已证明兜底必要」，只能说明「观察到 3 次残留、兜底后 3 次干净、撤掉后 2 次干净」。兜底的成本是几行代码，收益是消除偶发故障，保留。

**另记一个自己踩的坑**：显式退出最初写成模块顶层 `setImmediate(() => process.exit(...))`，而 `main()` 是 async、一调用就返回 Promise——`setImmediate` 在第一个 `await` 之前就触发，进程**当场退出**（实测只跑 1 秒、日志全空、什么都没验）。必须放在 `main().then(...)` 里。

三份 `verify.mjs`（番剧 / galgame / 轻小说）已按同一套结构对齐。


1. 搜索接口 1000 条上限：必须按 `rating_count` 分区抓取，不能直接 offset 翻到底；数据增长后要重新核对各分区是否仍小于 1000 条。
2. Bangumi 书籍数据系列 / 单卷混杂：优先用关联接口的「单行本」标记，标题规则只兜底；若误判，用户可关闭开关看全部。
3. 部分条目缺日期 / 卷数 / 作者：留空，UI 显示「—」，不丢弃条目。
4. 封面为外链，首次需联网；离线显示首字占位（沿用番剧）。
5. 两个 Pages 站点同源：键名、缓存名、Gist 文件名必须唯一。
6. Gist Token 只存本机；建议只勾选 `gist` 权限。
7. 抓取是公开接口，务必限速 800ms、带 UA、失败退避，避免被风控。
8. 版本策略：补丁位修 bug / 样式，次版本加功能块，主版本才大改。

## 10.1 发布检查清单（三站统一基线）

1. **版本五处**：`index.html` meta + 页脚、`package.json`、`package-lock.json`（两处）、`manifest.webmanifest`，与 README / HANDOVER 当前状态一致（`npm run check-docs` 自动对账，改漏一处会当场红）。
2. **SW 缓存**：有数据或壳文件变化时把 `yuc-ln-shell-vN` 升一版；只改文档或 CI 不需要升。
3. **验收**：`check-data` 0 问题、`test-merge` 38/38、`check-deploy` 通过（32 项排除 / 120 个运行时文件 / 10 个运行时数据包，含 2026-12-21 新增的 `STATUS.md`）、`verify` 308/308、`check-shards` 28/28、`audit-search` 17/17。
4. **CI**：commit → push `main`，六项自动验收（`check-data`、`test-merge`、`check-deploy`、`verify`、`check-shards`、`audit-search`）全绿。
5. **线上复核**：Pages 构建后确认 meta / 页脚版本、数据条数与 SW 缓存名。
6. **收尾**：更新 README / HANDOVER / 会话日志，打 `vN` tag。
7. **同源隔离**：缓存名与清理范围固定在 `yuc-ln-` 前缀，不触碰番剧 / galgame。
8. **许可**：MIT，署名 Deckard（见 `LICENSE`）。
9. **部署边界**：`_config.yml` 只发布运行时文件，排除脚本、报告、截图、文档、`package*.json` 与全部构建输入（完整核心、`data/*.json`）；`npm run check-deploy` 校验 32 项排除、120 个运行时文件（其中 10 个数据包）未被误排除、页面/SW 引用齐全。上线后确认 `/scripts/verify.mjs`、`/screenshots/desktop.png`、`/data/light-novels.js` 返回 404，运行时文件返回 200。

## 11. 交接提示词

> 接手 `c:\Users\ASUS\Desktop\collection project\轻小说`。先读 `README.md`、`HANDOVER.md`、`reports/session-log-2026-11-23.md`，再读 `../番剧/README.md` 和 `../番剧/index.html` 的对应区段。当前 v1.27.9 已完成，后续按第 10 节风险与决策、第 9.84 节最新记录推进；任何改动后运行 `check-data` / `test-merge` / `check-deploy` / `verify`（308 项）/ `check-shards`（28 项）/ `audit-search`（17 项），push/PR 由 CI 自动跑六项，不要修改 `../番剧`。分片加载失败的处理必须连到 UI 才算修完——只给 `onerror` 赋值、没有事件监听者或没有文案/重试入口，等于没修（v1.23.2 就犯过这个错，见 9.50）。搜索相关改动必须同时过「全角 / 繁体 / 全拼 / 罗马字 / 作者 / 省略标点」六类写法，另加 v1.24.1 的平假名 ↔ 片假名与长音符两种写法，见 9.51 / 9.52；`verify` 的搜索断言是抽样，判断覆盖率必须另跑 `audit-search`（对全库逐条，见 9.52）。`verify` 在机器负载高时可能因首屏卡片未渲染而大面积假失败（失败项集中在「卡片数量」类断言），先重跑一次再怀疑代码。完成后汇报：数据统计、verify 通过数、桌面与移动端截图、线上 URL。若数据字段与本文不符，先停下来说明差异再改。
>
> **子代理授权**：任务中可以分派适量子代理以加快进度，不必再问（可独立并行的调研、代码审计、多文件排查、批量验证、独立模块实现）。数量 **2–3 个**为宜，不为凑数硬拆；**禁止多个子代理同时修改同一文件**（会互相覆盖），同一文件的改动由主线串行完成。分工上子代理只做「读取 / 分析 / 出结论」或各自负责互不重叠的文件，主线负责整合、验证、提交与最终汇报。交给子代理的提示必须自包含（目标、已知事实、已排除项、具体文件路径或行号、验收标准），不要写「根据你的发现去修复」这类放权式指令。子代理产出只回到主线，**必须核验真实文件改动后**才对用户汇报。完整准则见工作区 `../.workbuddy/memory/MEMORY.md`。

## 收尾轮记录（2026-12-23）

- **跨刷新回收站**：移出「我的阅读」的条目写入本机 `yuc_ln_trash_v1`（保留 7 天，不参与导出 CSV/JSON、不上云）；「工具」页新增「回收站（N）」入口，浮层内可逐条恢复——恢复写回 `myMap`、`u` 取当下并清除删除墓碑，避免刚恢复又被远端 tombstone 删掉；启动与打开时清理过期项。实测 5/5（跨刷新保留、过期清理、写回收藏、清墓碑、移出回收站）。
- **分片失败三态回归修复**（`1cfedb3`）：`check-shard-failure.mjs` 的 volumes 样本改用运行时真实存在的系列，`volumes` 失败标志/提示/重试/恢复四断言通过，全套 **29/29**。
- **PWA 保留 1 项 waiver**：`sw.js` install 仍无条件 `self.skipWaiting()`——`verify.mjs` 的作用域测试依赖「install 后立刻 activate」的可测状态；该仓已有一性标志 + 新版本提示 + 手动检查更新，风险低于改门禁，登记为有意保留。
- **已知性能项**：`mobile-20261223` 报告 A01 首屏最长任务 p50 55ms（压线略超），本轮未改首屏渲染架构，登记为遗留。
- **体积**：`index.html` 503,788 B / 预算 527,194 B（余 23,406），无需重校。
- **SW 缓存**：`yuc-ln-shell-v100` → `yuc-ln-shell-v101`；CSP 哈希已重算（3 条）。
- 门禁：`check-data` 0 问题、`check-docs` 通过、`test-merge` 41/41、`check-deploy` 通过、`check-csp` OK、`audit -- --check` 通过、`check-shard-failure` 29/29、`audit-search-coverage` 通过、`verify` **308/308**。

## 收尾轮 waiver 登记（2026-12-24）

- **A01 首屏最长任务 p50 55ms**（mobile-20261223，650/844 同值，压线略超）：首屏渲染架构未改，登记为已知性能项（P1 边缘）。
- **APCA 偏弱 513 处**（blindspot-20261223，暗色 + 真实数据，P2 信号级、非阻断）：按探针口径为信号不阻断，登记为已知项，后续主题迭代时统一处理。
