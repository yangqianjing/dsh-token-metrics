# 更新日志

本文件记录本仓库的显著变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.5.0] - 2026-12-11

首个公开发布版本：基于 MIT 许可的 `dsh-token-metrics` 深度改造，与上游仓库脱钩，改由本仓库独立维护和发布。

### 新增

- **明细视图按供应商一行**：8 列口径（供应商 / 请求数 / 成本 / Tokens / 命中率 / 成功率 / 速度 / 首字），同供应商的多条路由合并显示，色点仍按路由着色
- **悬浮窗 Tokens 列**：「今日供应商花费」每行显示 供应商 / Tokens / 花费 三项
- **两级模型筛选**：先选供应商，再选该供应商下的具体模型；支持整组全选、部分选择、清除
- **成功请求数**：由失败记录反推 `calls / (calls + failures)`，明细表与悬浮窗都可用
- **未定价折叠入口**：未定价模型收进「定价 · 未定价 N」按钮，展开后按「未定价 / 通用价 / 已覆盖」分组列出全部条目
- **路由级分桶**：新增 `byHourRoute` / `byDayRouteFacets`（schema v6），模型/供应商筛选下的成本、成功率、趋势按路由精确计算

### 改动

- 统计存储 schema 升到 v6；从旧版本升级会触发一次全量回扫
- 重建统计时保留当前账号归属，不再把历史全部变成 `unknown`
- 价格入口、明细表、趋势图在筛选状态下的口径统一到「按路由求和」

### 移除

- 面板右上角「点个 Star」按钮与仓库外链
- 版本号按钮、检查更新 / 更新并重载 / 重载插件入口与版本弹窗
- 自更新通道：`src/updater.js`、`GET /version`、`GET /update/check`、`POST /update/apply`、更新检查定时器、插件新版本通知、`autoUpdate` 配置
- `package.json` 中指向上游仓库的 `repository` / `homepage` / `bugs` / `author` 字段

### 保留

- 本地开发用的 `POST /api/dsh-token-metrics/reload` 热重载与 `watchFiles` 文件监视
- 其余统计、成本核算、供应商管理、订阅额度、预算与通知功能
