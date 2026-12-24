# STATUS · light-novel-library

- 状态：已完成
- 一句话说明：本地优先的轻小说文库浏览与阅读记录（暖纸 · 朱红 · 衬线书名 · 书本题材），单文件 `index.html` + CSP 哈希白名单。
- 规范来源：`frontend-opt/specs/modern-ux-20261221.md`（五仓「克制高级 · 现代交互」改造 v1）。

## 2026-12-21 现代克制改版

**裁决登记：放宽零圆角 / 无阴影 / 无过渡的旧限制，收敛配色。** 裁决顺序：可访问性硬底线 > 现代克制 > 题材身份 > 既有装饰。旧宪章 / 旧 pilot 里与规范冲突的「零圆角、无阴影、无过渡、纸纹装饰、靛蓝第二强调色」自本条起让位；纸色、朱红、衬线书名、书脊竖排（我的书架）与书签母题保留。

**风格放宽（只改视觉层，不动数据层 / URL 契约 / localStorage key / 功能入口）**：

- **圆角刻度**：`--radius-lg: 12px`（弹层 / 面板 / 空态卡）、`--radius: 10px`（卡片 / 菜单 / 提示）、`--radius-sm: 8px`（按钮 / 输入 / 侧栏项 / 分段控件）、`--radius-xs: 6px`（封面 / 徽标 / 小件）、`--radius-pill: 999px`（胶囊 / 回顶）。卡片 10、封面 6。
- **阴影**：只保留极浅三层 token（`--shadow-1` 卡片静置 / `--shadow-2` hover 抬升与菜单 / `--shadow-3` 弹层）+ `--shadow-header`（吸顶头部滚动后）。
- **动效**：`--ease: cubic-bezier(.2, 0, 0, 1)` + `--dur-1: 140ms`（颜色 / 边框 / 悬停 / 按压）+ `--dur-2: 220ms`（浮层 / 面板）；`--ease-1` 别名指向 `--ease`；只动 `transform / opacity / color / background-color / border-color / box-shadow`。`prefers-reduced-motion: reduce` 下过渡压到 0.01ms、新进入动画全部关闭；`html[data-motion="reduce"]` 的 blanket 保留。
- **配色收敛**：朱红是唯一强调色（`--accent: var(--vermilion)`：焦点环、选中态、主操作、徽标、进度条）；靛蓝只做链接（`a` / `.linkbtn` / 页脚链接），状态徽标、同步 pill、相似推荐、格式选中、批量选择框等原靛蓝位改用墨 / 朱 / 纸底差。
- **分隔线降噪**：`--rule` `#cbbd95 → #d9cea9`、`--rule-2` `#b3a57b → #c7b993`；控件边界仍用 `--rule-field`（3.51:1 ≥ 3:1，守住 1.4.11）。去掉封面占位纸纹与虚线框（书签槽改实线浅线）。
- **保留**：暖纸底（`--paper` / `--paper-2` / `--paper-edge`）、朱红、衬线书名与标题（`--serif` 仍只做书名 / 标题 / 刊头）、我的书架竖排书脊与朱红书签、`--fs` 字号档位、卡高与首卡预算、全部功能入口与快捷键。

**交互基线（规范 §3.4 必改 ①–⑦ + §2 T1–T12）**：

- **① 侧栏**：桌面左栏去竖排（`vertical-rl`）改现代侧栏（196px，图标 + 文字左对齐，hover 浅底，选中浅底 + 左条 + 轻阴影）；移动底栏改现代 tabbar（图标 + 文字，顶部 2px 选中指示，56px 高与 `--tabbar-total` 对齐）；四个入口与 `.spine-item[data-tab]` 契约不变，新增 nav 内方向键 roving 焦点（`tabindex` 当前项 0、其余 -1，同步于 `syncControls` / `setTab`）。
- **② 卡片**：圆角 10、封面圆角 6、浅边（`--paper-edge`）+ 静置 `--shadow-1` + hover 抬 1px / `--shadow-2` / 边界强化；操作行轻量（`＋ 加入` 改浅底细圆角小按钮，图标按钮弱化，不再纯文字）；徽标改圆角浮片。
- **③ 搜索**：圆角 10 + 浅底差；有值时右侧出现清除按钮（`#searchClear`，显隐由 `:not(:placeholder-shown)` 驱动，程序性赋值同步）；`/` 聚焦保留；`Esc` 清空并失焦。
- **④ 分隔线转浅**：见上。
- **⑤ 朱红唯一强调、靛蓝仅链接**：见上。
- **⑥ 弹层 / 面板**：筛选 sheet、详情、设置、同步、帮助统一圆角 12 + 遮罩淡入 + 面板 `opacity + translateY(8px)` 220ms 进入；`:has()` 在任一模态层可见时锁 body 滚动；Esc 关 / 点遮罩关 / 归还焦点 / 焦点陷阱沿用既有实现。菜单 / 联想面板圆角 10 + 轻阴影 + 140ms 淡入。
- **⑦ T1–T12**：T1 动效 token 与降级；T2 hover / active `scale(.98)` / 触屏去 tap highlight；T3 `:focus-visible` 统一 2px `--accent` + 2px 偏移；T4 弹层；T5 搜索清除 + `/` + Esc + 空态引导与清除动作（空态改紧凑居中卡，不占半屏）；T6 吸顶头部滚 >8px 加 `--shadow-header`（`html.scrolled`）；T7 空态 / 加载统一紧凑居中；T8 键盘（`/`、`Esc`、`?`、`Z`、`J/K`、方向键、nav roving 保留 / 新增）；T9 触屏 ≥44 / 输入 ≥16 / safe-area 保留；T10 首屏信息架构不变（桌面刊头 + 筛选行 + 内容，移动首行 ≤1 行控件）；T11 toast 墨底纸字、普通提示 2000ms（带撤销仍 8000ms）、底部居中；T12 视图 / tab 切换 140ms 淡入（去 3D 翻页旋转），筛选结果即时重绘不闪跳。

**不破（逐项核对）**：

- 卡高 390 = 397、320 = 347（与改前一致，逐像素未变）；首卡 y 390/320 = 216/216；桌面 `--chrome-top` 192、移动 103 与 header 实测一致。
- `html[data-motion="reduce"]` blanket、`prefers-reduced-motion` 降级、`--fs` 三档真断言、320 无横向溢出、命中区（桌面 ≥24 / 触屏 ≥44）、可见字 ≥12 均保持；`npm run audit -- --check`（contrast-audit）通过：覆盖文字实例 13864 / 去重组合 210 / 不达标 0。
- 不新增硬编码颜色：新颜色全部是 `:root` token（`--radius-*` / `--shadow-*` / `--accent`），组件规则只引 `var(--*)`；内联脚本改动后已重算 CSP 哈希；CSS 注释不含字面脚本标签。

**验收**：`check-csp` 通过（3 个内联脚本 / 3 条 sha256）；`check-docs` 通过；`check-deploy` 通过（32 项排除 / 120 个运行时文件 / 10 个运行时数据包，新增 `STATUS.md` 已加入 `_config.yml` exclude，HANDOVER §10.1 计数同步）；`verify` 298/298；`audit -- --check` 通过（210/210）；`audit-rules` 四视口（1280 / 1024 / 390 / 320）文字 <12px = 0、桌面命中 <24px = 0、触屏命中 <44px = 0、横向溢出 0px。实测卡高 390 = 397 / 320 = 347、首卡 y = 216 / 216、header 192 / 103、tabbar 56px。截图见 `frontend-opt/evidence/modern-ux-20261221/after/light-novel/`（d1440 / m390 / m390b / hover / overlay / n320）。

**已知缺口 / 风险（不阻断）**：

- 筛选结果「即时重绘」而非逐卡淡入（规范 T12 允许瞬时，避免输入时 60 张卡反复闪）。
- 下拉选项列表仍是系统控件（沿用 12-19 的纯 CSS 重绘 select）。
- 桌面 1024 视口因侧栏加宽（196px），网格列数由 6 列变 5 列；1280 / 1440 列数不变（7 列）。
- toast 收起态加 `visibility: hidden`：淡入保留、淡出瞬时隐藏（换掉 220ms 淡出，避免不可见文字仍被对比度审计/读屏读到）。

### 2026-12-21 晚：第三轮竞品驱动 UX（v1.28.5 / v1.28.6）

- v1.28.5：年份尺（14px 数字 + 10 年刻线 + 朱红 active 药丸）、作者 600 / meta 12px 表格数字、操作按钮去填充（hover/focus 抬朱）、页脚行/列 gap 8px；几何盒不变。
- v1.28.6：详情 `#detailContinue`「继续读 · 第 N 卷」主动作（读满隐藏并归焦，避开既有 `#detailNext`）；新增第五状态「搁置」，贯通状态行 / 菜单 / 批量 / 分组 / 筛选。
- 验证：`npm run verify` 305/305（302 + 3 条真断言）、test-merge 41/41、check-docs/csp/deploy 通过；`ux-round2-20261221/release-light-novel` gatekeeper PASSED（APCA 0 / 遮挡 0 / 拥挤 0）。README 当前验收项数已同步为 305。

### 2026-12-21 R4-E 收口（v1.28.6，未升版）

三处 UX 收敛，只动视觉层与加载态交互，不动数据层 / URL 契约 / localStorage key / 功能入口：

- **加载三态（加载中 / 失败 / 超时）+ 重试**：新增顶部提示条 `#dataStatus`（`role=status` `aria-live=polite`）。加载中「正在补齐书目 · 已载入 N 本…」；失败「全库数据加载失败，已载入 N 本仍可浏览。」+「重试」；脚本既不 onload 也不 onerror 时由 18s 看门狗升级为「网络较慢，全库仍在加载中（已载入 N 本）。」+「重试」。lite 基础包失败时提示「书目数据加载失败…」并带 `loadLite()` 重试。**失败/超时绝不覆盖已载入数据，只在顶部一条提示，列表照常可用**；横幅仅在 `restLoaded` 后收起。重试按钮 44px 命中（`.datastatus .btn { min-height/width:44px }`），rest 走原 `loadRest(true)`，lite 走动态重拉 + `adoptData()`。
- **首屏焦点归还**：新增 `reclaimInitialFocus()`。加载完成后若 `document.activeElement` 非用户主动地落在 `.years .pill` / `.card` 上，退回 `body`；一旦检测到真实键盘/指针交互（`keydown/pointerdown/mousedown/touchstart/wheel`）即整体停用，不动 K-4d 的 `restoreFocus`、不动 roving tabindex（当前项 `tabindex=0` 仍在，但不自动 `focus()`）。自检：手动聚焦年份 pill → 派发 `ln-rest-ready` → `activeElement` 由 pill 变为 `BODY`。
- **卡片动作行降噪**：`.ctool` 只改视觉权重、不动尺寸/内边距——「卷」降为纯文字（去边框底色、`--ink-2`）；「＋加入」默认仅 `--rule-field` 浅描边（守 3:1），hover / 卡片聚焦 / 自身焦点才落朱红实心；「⋯」降到 `--ink-2`（opacity .7），hover/focus 提亮到 `--ink`。**卡高 390=397 / 320=347、首卡 y=216/216 逐像素未变**。

验证：`check-csp` 3 内联脚本 / 3 条 sha256 通过（改动后 `--write` 重算）；`check-docs`、`check-deploy`（32 排除 / 120 运行时文件 / 10 数据包）通过；`npm run verify` **305/305**（含「全库失败区分并给重试」「点击重试恢复检索」「加载中不误报」「无 JS 异常」「详情翻页焦点」等全 PASS）。

截图：`frontend-opt/evidence/audit-round3-20261221/r4e/`（`desktop-1440.png` / `mobile-390.png` / `offline-fail.png`（rest 503，列表保留 240 张）/ `loading-slow.png`（rest 延迟 40s，18s 看门狗触发慢网态））。

### 2026-12-22 R5-C 书评「含剧透」标记与默认折叠（数据向后兼容）

书评/短评新增可选「含剧透」标记：写入侧详情书评表单加勾选（触屏 44px / 桌面 24px、label 可点）；展示侧「笔记 · 统计」页书评汇总区，`sp` 为真的评论默认折叠成一行「含剧透，点击展开」，点击展开全文、再次点击收起。**不改 sync 协议与 localStorage key，`sp` 为内部记录可选字段（0/1），仅当为真时导出/推送补一个 `spoiler: true`，非剧透条目数据形状与旧版完全一致。**

- **数据兼容**：`normalizeEntry` 缺 `sp` 视为 0；导入 `importedEntryFrom` / 合并 `mergeImportedEntry`、云同步 `buildPayload` / `mergeRemoteState`（含 `sameRecord` / `sameContent` / 逐字段取新）均透传 `sp`，未知字段不报错不丢；跨标签页 `adoptForeignState` 随 `rvU` 一起并回 `sp`。
- **可访问性**：折叠按钮 `aria-expanded` + `aria-controls`（`spoilerBody-<id>`），展开后焦点不移走；`prefers-reduced-motion` 下淡入沿用既有降级；触屏命中 ≥44、桌面 ≥24。
- **不破**：卡高 390=397 / 320=347、首卡 y=216/216、320 无横向溢出、`--fs` 档位、命中区均未动。
- **验收**：`check-csp --write` 重算（3 脚本 / 3 哈希）；`test-merge` 41/41；`check-docs` / `check-deploy` 通过；`npm run verify` **305/305**（新增 3 条真断言：`sp` 落库、导出保留 `spoiler`、书评区默认折叠且展开后正文可读）。README / HANDOVER 验收项数已同步为 305。

### 2026-12-22 R8 收尾：拼音子序列模糊兜底 + 剧透展开正文可辨（v1.28.6 未升版）

- **拼音模糊兜底（不再「拼错一点就静默空」）**：`searchRank` / `filteredList` 新增最后一档「子序列模糊」。仅当严格匹配与宽松（去标点）匹配**都 0 命中**时启用，且只对**单 token、纯 ASCII 字母、长度 ≥4** 的查询生效——查询字母按顺序出现在 `pyFull` 或 `rpyFull` 中即命中（`langyuxiangliao ⊂ langyuxiangxinliao`、`lyxl ⊂ lyxxl`），不放宽到乱序。噪声控制：按「多打几个字母」的差距排序，命中上限 30 条；精确/前缀命中的正常结果完全不经过此档、行为不变。
- **近似结果提示**：模糊档有结果时，结果区顶部输出一行 `.hint`「未找到精确匹配，以下为拼音近似结果（N 条）」（超 30 时补「显示前 30 条」），复用现有 hint 样式，不新增视觉体系；精确查询下该行隐藏。
- **placeholder 与能力对齐**：搜索框 placeholder「搜索书名 / 作者」→「搜索书名 / 作者 / 拼音」；title 改为准确说明 `支持 作者: 出版社: 评: 年: 分: 题材: 语法；拼音可全拼（langyuxiangxinliao）或首字母（lyxxl）`；语法 chips 未动。
- **剧透展开正文可辨**：`.review-item.is-spoiler .spoiler-body:not([hidden])` 加 `border-left: 2px solid var(--vermilion)` + `padding-left:10px` + `color-mix(in srgb, var(--vermilion) 6%, transparent)` 极浅底色（走 token，无硬编码色），只在该区生效，不动折叠/展开与 aria。
- **验收**：`check-csp --write` 重算（3 脚本 / 3 哈希，`check-csp` OK）；`check-docs` / `check-deploy`（32 排除 / 120 运行时文件 / 10 数据包）通过；`npm run verify` **308/308**（新增 3 条真断言：拼错的拼音有子序列近似结果并显示近似提示、精确全拼不出现近似提示、展开的剧透正文有左侧朱红标记）。README / HANDOVER 验收项数已同步为 308。
- **截图**：`frontend-opt/evidence/ux-walkthrough-20261222/r8-ln/`（`01-desktop-1280-fuzzy-langyuxiangliao.png` 3 条近似 + 提示、`02-desktop-1280-exact-lyxxl.png` 正常结果无提示、`03/04-desktop-1280-spoiler-*.png` 剧透展开正文带左侧朱红标记、`05-mobile-390-fuzzy-langyuxiangliao.png` 390 无横向溢出）。

### 2026-12-22 暗色主题（跟随系统偏好）

**裁决登记：放宽「单浅色主题」约束。** 自本条起，本仓在 `prefers-color-scheme: dark` 下提供暗色主题；浅色仍是权威默认（`index.html` 的 `:root` 6 位 hex 未动），**无手动开关、无设置项、不做切换按钮**——只跟随系统偏好。落地方式为单个 `@media (prefers-color-scheme: dark)` 块覆盖 `:root` token（含 `color-scheme: dark`），`<head>` 追加暗色 `theme-color` meta。外部依据：MAL 长期无官方深色被反复抱怨、PWA 最佳实践要求响应系统偏好。

- **色相**：暗羊皮 `--paper:#1b1710`，hue≈38°，保留暖色相（比冷峻 cyber 更暖、偏橄榄），非纯黑；正文 `--ink:#ecdfc4`。
- **影响面**：仅视觉层——token 覆盖 + 封面图 1px 墨线（`outline`，不占盒、不改卡高 390=397 / 320=347 / 首卡 y=216）+ 暗色 `theme-color`。不动数据层 / URL 契约 / localStorage key / 功能入口 / `--mask-solid`（仍纯黑）/ 纸纹（暗色 `--paper-grain:none`，因 data URI stroke 写死 `%232e2418` 会发亮成噪点）。
- **对比度（WCAG 实算，暗色）**：正文 13.53:1 / 副文 7.48:1 / 控件边界 3.39:1（守 1.4.11）/ 朱红强调 6.48:1 / 朱墨强调字 8.97:1 / 链接 7.20:1；书脊首字 `--ink-2` 对四档 band 最低 4.81:1（band3）全部 ≥4.5；`::selection`（纸暗字/朱墨浅底）8.97:1。全站可见文本节点自动扫描 4 态 `totalFails=0`。
- **浅色零变化**：逐元素计算样式比对（baseline `HEAD:index.html` vs 当前），mine / stats / tools 三态 0 处差异；library 唯一差异是封面 `<img>` 异步 `.loaded` class 的时序（视觉属性 `rgb(46,36,24)|rgb(230,218,187)|…` 完全一致）——纯属图片加载时序，非样式变化。
- **验收**：`check-csp` 3 脚本 / 3 哈希不变（无内联脚本改动）；`check-docs` / `check-deploy` 通过；`npm run verify` 全 PASS（无主题相关断言，未改 verify 断言）。
- **截图**：`frontend-opt/evidence/userpov-20261222/dark-ln/`（`1-library` / `2-mine` / `3-detail` / `4-review-spoiler` / `5-tools` × `-light` / `-dark`，另含 `-baseline-light` 回归对照）。
- **复查时间**：2027-03 复查（系统配色媒体查询在主流浏览器的行为、封面图 1px 墨线在超浅封面上的观感）；届时若需独立手动主题，另立条目再议。

### 2026-12-22 数据快照徽标（结果条 · 与页脚同源）

**问题**：本仓全库 2543 条是 Bangumi/RanobeDB 的镜像快照，快照来源与日期此前只写在页脚（`#dataUpdated`），结果列表里看不到 → 用户容易误当实时数据、据此做错决定。

- **位置与文案**：`.resultbar` 内、`#resultLabel` 之后插入 `.snapshot-badge`，静态文案「快照 <time id="snapshotDate">2026-12-18</time> · Bangumi/RanobeDB」，`title="镜像快照，非官网实时数据"`。桌面/≥431 显示来源，≤430 及窄屏隐藏来源（`.snapshot-src{display:none}`）只留「快照 日期」，`max-width:42vw` + 省略号兜底。
- **同源实现**：`renderDataUpdated()` 内对页脚与徽标用**同一次** `META.generatedAt` 读取（不二次读 META）。徽标写 `datetime="YYYY-MM-DD"` 并显示 `YYYY-MM-DD` 文本；页脚显示 `YYYY-MM-DD HH:MM`。二者日期前缀恒等（本地时区一致派生），`META` 缺失时两处同步显示「时间未知」。
- **超期弱提示**：数据年龄 > 180 天时徽标加 `.is-stale`（`opacity:.8`）并追加「（N 个月前）」，**不用红色警报**（静态产物，弱化即可）。当前快照 2026-12-18（约 5 天）不触发；用响应拦截把 `generatedAt` 改到 2026-06-05 实测 stale 生效、日期与页脚仍一致。
- **断点取舍（关键）**：原拟 ≤380 隐藏来源，但实测 **390** 下「2543 本 · 全部年份」+ 完整来源徽标因 flex `gap:8px` 叠加 `margin-left:8px` 会换到第二行，把结果条从 49px 撑到 76px、**首卡 y 由 216 下移到 243**；故把断点放宽到 **430px**（覆盖 390/412/428 常见移动宽度），隐藏来源后徽标约 94px，结果条恒为一行、首卡 y 稳定 216。来源信息页脚仍完整可见。
- **对比度（WCAG 实算）**：徽标 `--ink-2` 对 `--paper` —— 浅色 **7.49:1** / 暗色 **7.48:1**；`is-stale` 时 `opacity:.8` 叠加后浅色 4.57:1 / 暗色 5.23:1，均 ≥ 4.5。字号 `--t-xs`（12px 底线）、命中区未动、不新增硬编码色（全程 `var(--ink-2)` / `var(--t-xs)`）。
- **不破（逐像素实测，baseline HEAD vs 当前）**：卡高 1440 = 343.8 / 390 = 396.8 / 320 = 347.3（dH=0）；首卡 y 390/320 = 216.3（dY=0）、1440 = 305.3（dY=0）。三档视口徽标/计数/标签矩形重叠面积 = 0，320/390/1440 均无横向溢出（`scrollWidth==clientWidth`）。
- **验收**：`check-csp --write` 重算（3 脚本 / 3 哈希，改后 `check-csp` OK）；`check-docs` / `check-deploy`（32 排除 / 120 运行时文件 / 10 数据包）通过；`npm run verify` **308/308**（未新增/改动 verify 断言，项数不变）。headless Edge（Playwright）浅/暗 × 1440/390/320 截图与矩形实测见下。
- **截图**：`frontend-opt/evidence/userpov-20261222/badge-ln/`（`resultbar-{1440,390,320}-{light,dark}.png`、`fullpage-top-*`、`stale-resultbar-*` 超期态；`measure-results.json` 为矩形/对比原始数据）。

## 代码封板声明（2026-12-24 · B 方案）

- **代码改动冻结**：前端代码与逻辑不再改动；紧急修复须显式解封后修改并跑完整门禁。
- **数据刷新保留**：定时数据刷新继续运行（不 Archive，仍属活跃维护面）；自动提交仅限数据文件与 README/HANDOVER 等统计文案。
- **封板时点 CI**：五仓 CI 全绿（2026-12-24）。
