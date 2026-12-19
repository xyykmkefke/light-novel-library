# light-novel-library · 仓库维护要求（AGENTS）

> 本文件是本仓的硬性维护约定，AI 与协作者进入前必读。

## ⚠️ 部署归类敏感（最易踩，务必牢记）
本仓通过 **GitHub Pages + Jekyll(legacy) + `_config.yml` 白名单** 部署：站点只包含「运行时文件」与 `_config.yml` 显式 `exclude` 之外被排除的文件。

**任何新增的「非运行时文件」（脚本 / 文档 / 配置 / 报告 / 临时文件）都必须同时把其路径加入 `_config.yml` 的 `exclude`，否则：**
- `npm run check-docs` 会报 **「未归类文件：xxx（既非运行时也未在 _config.yml 排除）」并失败**；
- 部署边界（check-deploy 统计）也会错。

**铁律：新增文件 = ①写文件 ②加进 `_config.yml` exclude ③跑 `check-docs` 通过 —— 三件事缺一不可。**

已因此踩过的例子（都是真实教训）：
- `.pwabump.json`、`data/README.md`（新增时必须 exclude）
- `docs/archive/*`、`BUG-*.md`、`reports/*`（历史记录类，全部要 exclude）
- `AGENTS.md`（本文件自身也已加入 exclude）

## 其它关键约束（速记）
- **CSP 哈希**：单文件内联 `<script>` 受白名单保护，只改 `<style>`/CSS，不动内联脚本；CSS 注释里不要出现字面 `<script>`（会被 `check-csp` 正则误判）。
- **文档数字漂移**：README/HANDOVER 的统计数字随数据刷新会变，已由 `npm run sync-readme`（接入 `refresh-data` pipeline）自动对齐；数据刷新后不要手改，跑 `sync-readme` 即可。
- **data/ 是快照**：由云端定时自动刷新，不要手改（见 `data/README.md`）。
- **发版**：用 `npm run bump`（pwa-kit + `.pwabump.json`，已排除 data/）。
- **门禁**：`check-data` / `check-csp` / `check-docs` / `verify`（verify 需浏览器）。
## 前端设计硬底线（2026-12-19 落地）

工作区守则：`../../frontend-opt/design-rules-and-references.md`。改动用户可见界面时至少守住：

- **字号**：正文默认档 ≥14px、任何可见文字 ≥12px、移动端表单输入 ≥16px（防 iOS Safari 聚焦自动缩放）。
- **命中区**：桌面 ≥24×24 CSS px、触屏 ≥44×44、相邻 ≥8px；视觉元素可以小，用 padding 撑命中区。
- **对比度**：正文 ≥4.5:1、大字与非文本部件（含焦点指示器）≥3:1；状态不能只靠颜色。
- **响应式**：320 CSS px 宽度无横向滚动；键盘全流程可达，焦点可见且不被吸顶/浮层遮挡。
- **裁决顺序**：可访问性与可读性硬底线 > 既有题材身份 > 新增装饰。不达标又必须保留的，按守则 §4 在本仓 `STATUS.md` / 交接文档登记豁免（写清哪条、为什么、影响面、复查时间）。

机检（工作区根执行，四视口 1280/1024/390/320，产出 `audit.json` 与截图）：
`node frontend-opt/tools/audit-rules.mjs .repos/<本仓> "" frontend-opt/evidence/rules-audit-<日期>`
