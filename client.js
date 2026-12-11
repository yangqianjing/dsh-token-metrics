/**
 * Token 用量统计 —— Client 侧。
 *
 * 两个贡献：
 *   1. `sidebar.panellist` —— 侧边栏的全局面板入口（图标按钮），id 与
 *      `main` 面板的 key 相同，点击即切换中央面板。
 *   2. `main` —— 独立统计页，key 与上面一致。
 *
 * 数据走插件自己的同源 `/api/dsh-token-metrics/summary` 路由，而不是类型化
 * Remote：聚合在 Host 侧完成，浏览器只负责渲染。
 *
 * 手写 ModuleLoader bundle，无构建步骤；除 shell 已提供的 `react` 外无依赖。
 * 所有颜色走主题 token，因此亮/暗色切换自动跟随。
 */
window.__ModuleLoader__.load({
  id: 'dsh-token-metrics',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, useState, useEffect, useCallback, useMemo, useRef } = React

    /** 可选的自动刷新间隔（毫秒）。0 表示只在打开页面时读一次。 */
    const REFRESH_OPTIONS = [
      { id: 0, labelKey: 'refresh.off' },
      { id: 10_000, labelKey: 'refresh.10s' },
      { id: 30_000, labelKey: 'refresh.30s' },
      { id: 60_000, labelKey: 'refresh.60s' },
      { id: 300_000, labelKey: 'refresh.5m' },
    ]
    /** 默认刷新间隔。Host 侧有快照缓存，轮询本身很轻，但仍然默认放宽。 */
    const DEFAULT_REFRESH_MS = 30_000
    /** 记住用户选择的 key。 */
    const REFRESH_STORAGE_KEY = 'dsh-token-metrics:refresh-ms'

    /** 与 Host 侧路由、locale 命名空间保持一致。 */
    /**
     * 全局刷新用的页面处理器槽位（跨组件共享）。
     * `refresh()` 位于 useSummary 内，而各页面在 TokenUsagePanel 内注册，
     * 只有提到这一层才能同时被两边看到。
     */
    const MODULE_REFRESH_HANDLERS = { current: [] }
    /**
     * 打开统计页时希望落在哪个内部页签。
     *
     * 悬浮窗点「明细」/ 供应商行时，面板可能还没挂载；只发事件会丢。
     * 所以先写这个槽位，面板挂载时读一次；已挂载时由事件即时切换。
     * 槽位带写入时间：宿主没切成功时（面板早已挂好或事件不支持），请求
     * 会一直滞留——过期就丢弃，避免用户很久以后打开统计页被莫名跳走。
     */
    const MODULE_VIEW_REQUEST = { current: null }
    /** 悬浮窗的面板页签请求在这么久内有效；面板挂载间隔通常在几百毫秒内。 */
    const MODULE_VIEW_REQUEST_TTL_MS = 10_000

    const NS = 'settings.tokenUsage'
    const PANEL_ID = 'token-metrics'
    const SUMMARY_ROUTE = '/api/dsh-token-metrics/summary'
    const FLUSH_ROUTE = '/api/dsh-token-metrics/flush'
  const PRICING_OVERRIDE_ROUTE = '/api/dsh-token-metrics/pricing/override'
  const PRICING_MULTIPLIER_ROUTE = '/api/dsh-token-metrics/pricing/multiplier'
  const PRICING_REFRESH_ROUTE = '/api/dsh-token-metrics/pricing/refresh'
  const BALANCE_ROUTE = '/api/dsh-token-metrics/balance'
  const EVENTS_ROUTE = '/api/dsh-token-metrics/events'
  const BALANCE_SITE_ROUTE = '/api/dsh-token-metrics/balance/site'
  const BALANCE_REMOVE_ROUTE = '/api/dsh-token-metrics/balance/remove'
  const BALANCE_PROBE_ROUTE = '/api/dsh-token-metrics/balance/probe'
  const PRICING_ALIAS_ROUTE = '/api/dsh-token-metrics/pricing/alias'
  const PROVIDER_NAME_ROUTE = '/api/dsh-token-metrics/provider-name'
  const QUOTA_ROUTE = '/api/dsh-token-metrics/quota/summary'
  const QUOTA_PLAN_ROUTE = '/api/dsh-token-metrics/quota/plan'
  const QUOTA_PROBE_ROUTE = '/api/dsh-token-metrics/quota/probe'

    /** 悬浮窗设置存 localStorage：位置、勾选的站点、币种都按用户记忆。 */
    const WIDGET_STORAGE_KEY = 'dsh-token-metrics:widget'
    /** 卡片基准宽度；空间不足时会缩到这个下限与 300 之间。 */
    const WIDGET_WIDTH = 300
    const WIDGET_MIN_WIDTH = 250
    /** 卡片与正文之间至少留出的呼吸距离。 */
    const WIDGET_GAP = 16

    /**
     * 桌面端自绘标题栏占用的高度（含 8px 余量）。
     *
     * 窗口顶部那条 36–44px 被宿主设为 -webkit-app-region: drag，指针事件会被
     * 系统拿去拖窗口 —— 卡片贴到那里就「拖不动」「按钮点不动」。
     * 高度从宿主 CSS 变量读，读不到用 44px 兜底（Web 端多这点边距也无害）。
     */
    function widgetTopInset() {
      try {
        const raw = window.getComputedStyle(document.documentElement)
          .getPropertyValue('--dsh-windows-titlebar-height')
        const parsed = Number.parseFloat(raw)
        return Number.isFinite(parsed) && parsed > 0 ? parsed + 8 : 44
      } catch {
        return 44
      }
    }
    /** 订阅制平台：这些站点的「今日花费」按 0 计，行内显示「订阅内」。 */
    const WIDGET_QUOTA_PLATFORMS = new Set(['kimi', 'glm', 'minimax', 'codex', 'mimo', 'opencode-go'])
    /** 打开统计页 / 模型接入页的跨组件事件。 */
    const WIDGET_VIEW_EVENT = 'dsh-token-metrics:view'
    /**
     * 悬浮窗显隐变更事件。
     *
     * 主面板与悬浮窗是两个独立的 slot 组件，各自持有 settings 状态。
     * 主面板里切换开关后，悬浮窗必须立刻响应 —— 否则用户点了「显示」
     * 却要刷新页面才看到，体验是断的。
     */
    const WIDGET_VISIBLE_EVENT = 'dsh-token-metrics:widget-visible'
  /**
   * 各家服务的预设连接信息。
   *
   * 客户端独立维护一份：让用户先选「服务」，自动填好地址与协议，
   * 避免把 Anthropic 的地址配成 OpenAI 协议这类错误。
   * `balance` 说明该服务的余额能否用 API key 查询。
   */
  /**
   * 各家服务的接入预设。
   *
   * 关键区分：同一家厂商的「按量计费 API」与「Coding Plan」用的是**不同地址**
   * 与**不同协议**。例如智谱：
   *   - 按量计费： https://open.bigmodel.cn/api/paas/v4      (OpenAI 协议)
   *   - Coding Plan: https://open.bigmodel.cn/api/anthropic   (Anthropic 协议)
   * 填错地址会直接 404，所以拆成两条独立预设，让用户按自己买的套餐选。
   *
   * `balance` 说明余额/配额能否用 API key 查询。
   */
  const SERVICE_PRESETS = [
    // ═══ 国内 · 国产模型（优先展示）═══
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', api: 'openai-completions', balance: 'yes' },
    { id: 'kimi', label: 'Kimi (Moonshot)', baseUrl: 'https://api.moonshot.cn/v1', api: 'openai-completions', balance: 'yes' },
    { id: 'glm', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', api: 'openai-completions', balance: 'yes' },
    { id: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1', api: 'openai-completions', balance: 'yes' },
    { id: 'qwen', label: '阿里百炼（通义千问）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', api: 'openai-completions', balance: 'no', keyHint: '无公开余额接口，请到百炼控制台查看' },
    { id: 'volcano', label: '火山方舟（豆包）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', api: 'openai-completions', balance: 'yes', keyHint: '余额走 /api/v3/billing/balance' },
    { id: 'qianfan', label: '百度千帆', baseUrl: 'https://qianfan.baidubce.com/v2', api: 'openai-completions', balance: 'no' },
    // 小米 MiMo：地址取自 pi-ai 的官方目录（api.xiaomimimo.com 实测 401 存在）。
    // 余额接口实测全是 404，没有公开端点，所以标为不可查。
    { id: 'mimo', label: '小米 MiMo', baseUrl: 'https://api.xiaomimimo.com/v1', api: 'openai-completions', balance: 'no', keyHint: '无公开余额接口' },
    // MiMo Token Plan（订阅制）：独立域名，同样是 OpenAI 兼容协议
    { id: 'mimo-plan', label: '小米 MiMo Token Plan', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', api: 'openai-completions', balance: 'no', plan: true, keyHint: '订阅制；额度请在 MiMo 控制台查看' },
    { id: 'hunyuan', label: '腾讯混元', baseUrl: 'https://hunyuan.tencentcloudapi.com/v1', api: 'openai-completions', balance: 'no' },
    { id: 'baichuan', label: '百川智能', baseUrl: 'https://api.baichuan-ai.com/v1', api: 'openai-completions', balance: 'no' },
    { id: 'stepfun', label: '阶跃星辰', baseUrl: 'https://api.stepfun.com/v1', api: 'openai-completions', balance: 'yes' },
    { id: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', api: 'openai-completions', balance: 'yes' },

    // ═══ 国内 · Coding Plan（订阅制）═══
    //
    // 地址标注规则：**实测存在**的写真实地址（401/400 表示需鉴权而非不存在），
    // 无法验证的留空让用户按官方文档填——给一个填了就 404 的地址比留空更糟。
    { id: 'glm-coding', label: '智谱 GLM Coding Plan', baseUrl: 'https://open.bigmodel.cn/api/anthropic', api: 'anthropic-messages', balance: 'yes', plan: true, keyHint: '与按量计费的 /api/paas/v4 不同' },
    { id: 'kimi-coding', label: 'Kimi Coding Plan', baseUrl: '', api: 'anthropic-messages', balance: 'yes', plan: true, keyHint: '额度可查（/coding/v1/usages）；推理地址请按官方文档填写' },
    { id: 'minimax-coding', label: 'MiniMax Coding Plan', baseUrl: '', api: 'anthropic-messages', balance: 'yes', plan: true, keyHint: '推理地址请按官方文档填写' },
    { id: 'qwen-coding', label: '阿里百炼 Coding Plan', baseUrl: 'https://dashscope.aliyuncs.com/apps/anthropic', api: 'anthropic-messages', balance: 'no', plan: true },
    { id: 'volcano-coding', label: '火山方舟 Coding Plan', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/anthropic', api: 'anthropic-messages', balance: 'no', plan: true },

    // ═══ 国际主流 ═══
    { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-completions', balance: 'admin', keyHint: 'sk- 开头；查用量需 sk-admin- 组织密钥' },
    { id: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', api: 'anthropic-messages', balance: 'no', keyHint: 'sk-ant- 开头' },
    { id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', api: 'openai-completions', balance: 'no', keyHint: 'Google AI Studio 的 key' },
    { id: 'xai', label: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1', api: 'openai-completions', balance: 'no' },
    { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', api: 'openai-completions', balance: 'no' },
    { id: 'mistral', label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', api: 'openai-completions', balance: 'no' },
    { id: 'together', label: 'Together AI', baseUrl: 'https://api.together.xyz/v1', api: 'openai-completions', balance: 'no' },
    { id: 'fireworks', label: 'Fireworks', baseUrl: 'https://api.fireworks.ai/inference/v1', api: 'openai-completions', balance: 'no' },
    { id: 'deepinfra', label: 'DeepInfra', baseUrl: 'https://api.deepinfra.com/v1/openai', api: 'openai-completions', balance: 'no' },
    { id: 'cerebras', label: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1', api: 'openai-completions', balance: 'no' },
    { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', api: 'openai-completions', balance: 'yes' },
    { id: 'novita', label: 'Novita AI', baseUrl: 'https://api.novita.ai/v3/openai', api: 'openai-completions', balance: 'yes' },
    // OpenCode Go（opencode.ai）：订阅制，没有「余额」概念；
    // 配额走 `{base}/usage`，返回 rolling / weekly / monthly 三个窗口的已用百分比。
    { id: 'opencode-go', label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/v1', api: 'openai-completions', balance: 'yes', plan: true, keyHint: '订阅制；配额走 /usage（rolling / weekly / monthly）' },

    // ═══ 自定义中转站 ═══
    // 按网关类型区分，从源头决定用哪个余额接口——不自动探测，
    // 省掉「先试 sub2api 404 再试 new-api」的白等。
    { id: 'custom-sub2api', label: '自定义 · Sub2API 中转', baseUrl: '', api: 'openai-completions', balance: 'yes', balanceKind: 'sub2api', keyHint: '余额走 /v1/usage' },
    { id: 'custom-newapi', label: '自定义 · new-api 中转', baseUrl: '', api: 'openai-completions', balance: 'yes', balanceKind: 'newapi', keyHint: '余额走 /api/user/self' },
    { id: 'custom-oneapi', label: '自定义 · one-api 中转', baseUrl: '', api: 'openai-completions', balance: 'yes', balanceKind: 'oneapi', keyHint: '余额走 /dashboard/billing' },
    { id: 'custom', label: '自定义端点（不查余额）', baseUrl: '', api: 'openai-completions', balance: 'none', balanceKind: 'none' },
  ]

  const SUPPLIER_MODELS_ROUTE = '/api/dsh-token-metrics/supplier/models'
  const BUDGET_ROUTE = '/api/dsh-token-metrics/budget'
  const SUPPLIER_SYNC_ROUTE = '/api/dsh-token-metrics/supplier/sync'
  const PRICING_MULTIPLIER_ROUTE2 = '/api/dsh-token-metrics/pricing/multiplier'

    const name = 'dsh-token-metrics-client'
    // 只声明真正使用的服务：slots 承载两个注册，locale 提供文案。
    // 不声明 layout —— 侧边栏条目的 id 本身就是 main 面板的 key，
    // 宿主自己负责切换，插件不需要主动 selectPanel。
    const inject = ['slots', 'locale']

    //#region 文案

    const zh = {
      'panel.title': 'Token 用量统计',
      'panel.subtitle': '统计所有经过 dsh 的模型调用',
      'range.today': '今日',
      'range.week': '近 7 天',
      'range.all': '全部',
      'filter.model': '模型',
      'filter.allModels': '全部模型',
      'filter.pickModels': '选择模型',
      'filter.selectedCount': '已选',
      'filter.clear': '清除选择',
      'filter.allProviders': '全部供应商',
      'filter.providerGroupHint': '点供应商名可全选该供应商下的模型',
      'filter.providerModels': '{n} 个模型',
      'filter.routeTokens': '累计 {tokens} tokens',
      'filter.unused': '未使用',
      'field.total': '总量',
      'field.cost': '总成本',
      'budget.daily': '今日预算',
      'budget.monthly': '本月预算',
      'budget.used': '已用',
      'budget.left': '剩',
      'budget.over': '已超',
      'budget.set': '设置预算',
      'budget.current': '当前用量',
      'budget.title': '预算管理',
      'budget.subtitle': '给花销一个参照系：今天用了多少、还剩多少，心里有数才好规划',
      'budget.global': '全局预算',
      'budget.dailyLabel': '每日预算（USD）',
      'budget.monthlyLabel': '每月预算（USD）',
      'budget.dailyHint': '留空或 0 表示不启用',
      'budget.monthlyHint': '留空或 0 表示不启用',
      'budget.warnLabel': '提醒阈值（%）',
      'budget.warnHint': '已用超过这个比例时提醒，默认 80',
      'budget.groupsTitle': '按模型分组',
      'budget.groupsHint': '一个分组可包含单个或多个模型，组内额度是这些模型的合计',
      'budget.addGroup': '添加分组',
      'budget.groupName': '分组名称',
      'budget.groupModels': '包含的模型',
      'budget.groupModelsHint': '从已有模型中选，可多选',
      'budget.groupDaily': '每日（USD）',
      'budget.groupMonthly': '每月（USD）',
      'budget.removeGroup': '删除分组',
      'budget.save': '保存预算',
      'budget.saved': '已保存',
      'budget.emptyModels': '还没有可选的模型',
      'budget.noGroups': '还没有分组。给某几个模型单独设额度时再添加。',
      'heat.title': '活动热力图',
      'heat.subtitle': '过去一年每天用了多少，颜色越深用得越多',
      'heat.less': '少',
      'heat.more': '多',
      'heat.click': '点击某天可筛选当天数据',
      'heat.today': '今天',
      'month.short.1': '1月',
      'month.short.2': '2月',
      'month.short.3': '3月',
      'month.short.4': '4月',
      'month.short.5': '5月',
      'month.short.6': '6月',
      'month.short.7': '7月',
      'month.short.8': '8月',
      'month.short.9': '9月',
      'month.short.10': '10月',
      'month.short.11': '11月',
      'month.short.12': '12月',
      'heat.days': '活跃天数',
      'heat.average': '日均',
      'heat.peak': '单日峰值',
      'filter.year': '年份',
      'filter.yearAll': '全部年份',
      'heat.ttft': '首字延迟',
      'heat.tps': '输出速度',
      'balance.title': '供应商余额',
      'view.stats': '统计',
      'view.suppliers': '模型接入',
      'view.quota': '订阅额度',
      'view.budget': '预算',
      // —— 订阅额度页（OpenCode Go）——
      'quota.title': '订阅额度',
      'quota.subtitle': '按 5h / 周 / 月窗口把 token 折算成额度：哪个模型吃了多少、还剩多少',
      'quota.plan': '档位',
      'quota.refresh': '刷新额度',
      'quota.refreshing': '查询中…',
      'quota.calibrate': '校准额度',
      'quota.calibrating': '校准中…',
      'quota.calibrateHint': '对每个模型发一条 2-token 请求，读回官方额度系数；约 $0.0001/模型',
      'quota.calibrated': '已校准',
      'quota.calibratedUnit': '个模型',
      'quota.empty': '还没有可归因的订阅站点',
      'quota.emptyHint': '先到「模型接入」添加 OpenCode Go，再回来这里',
      'quota.window.rolling': '5 小时',
      'quota.window.weekly': '本周',
      'quota.window.monthly': '本月',
      'quota.perPct': '每 1%',
      'quota.remaining': '剩余',
      'quota.model': '模型',
      'quota.tokens': 'Token',
      'quota.allowance': '额度',
      'quota.share': '占比',
      'quota.points': '点',
      'quota.monthlyCap': '占月额度',
      'quota.granularity': '10 分钟粒度 · 本地会话记录 · 按官方价目折算',
      'quota.partial': '账本还没覆盖窗口起点，数字可能偏小（历史回扫中）',
      'quota.uncalibrated': '该档位还没有额度系数，先点「校准额度」再折算',
      'quota.planHint': '非 Go 档位的每模型月额度官方未给全表，需要校准后才能精确折算',
      'quota.backfilling': '正在用历史会话补额度账本…',
      'quota.stale': '额度数据已过期，点「刷新额度」',
      'quota.noModels': '这个窗口还没有调用',
      'quota.tokensTip': '输入 {input} · 输出 {output} · 缓存读 {cache}',
      'quota.samples': '采样',
      'quota.samplesUnit': '条',
      'quota.footnote': '额度列与 OpenCode 的 allowance 同口径（list_cost × 60 / 月额度）；「占月额度」按官方每月美元上限计算。',
      'quota.capacityTitle': '单模型额度换算',
      'quota.capacityHint': '假设只用这一个模型：窗口额度能换多少 token。实际取决于输入 / 输出 / 缓存读的比例',
      'quota.capacityMonthly': '月额度',
      'quota.capacityFactor': '额度系数',
      'quota.capacityWindow': '窗口',
      'quota.capacityBudget': '窗口额度',
      'quota.capacityInput': '纯输入',
      'quota.capacityOutput': '纯输出',
      'quota.capacityCache': '纯缓存读',
      'quota.capacityMixed': '按你的结构',
      'quota.capacityComposition': '你的历史构成',
      'quota.capacityNoComposition': '没有这个模型的历史调用，先看三种极端值；跑几次后这里会按你的缓存命中率折算',
      'quota.capacityPeak': 'DeepSeek 峰时（UTC 01–04 / 06–10）表中 token 数减半',
      'quota.capacityTier': 'prompt 超过该模型的长上下文档位时单价翻倍，表中按低档价',
      'quota.capacityCalls': '次调用',
      'quota.failed': '个失败',
      'quota.capacityRemaining': '剩',

      'supplier.title': '模型接入',
      'supplier.subtitle': '接入第三方中转站与官方平台：余额、可用模型，并同步到 DSH 模型配置',
      'supplier.add': '添加供应商',
      'supplier.added': '已添加',
      'supplier.sectionBalance': '余额',
      'supplier.sectionBalanceHint': '预充值、按量扣减的站点',
      'supplier.sectionQuota': '限额用量',
      'supplier.sectionQuotaHint': '订阅制，按 5h / 周 / 月窗口限流',
      'supplier.sectionBothHint': '同时有余额与订阅额度',
      'supplier.noBalance': '还没有可查余额的站点',
      'supplier.noQuota': '还没有订阅制站点',
      'supplier.discovered': '可添加',
      'supplier.models': '个模型',
      'models.title': '可用模型',
      'models.empty': '该供应商还没有配置模型。点「编辑」添加。',
      'models.inDsh': '已写入 DSH',
      'models.context': '上下文',
      'models.manualMark': '(手填)',
      'models.images': '读图',
      'models.documents': '读文档',
      'models.webSearch': '联网',
      'models.maxOutput': '输出上限',
      'models.thinking': '思考档位',
      'models.copy': '复制 ID',
      'models.copied': '已复制',
      'models.viewTitle': '点击查看可用模型',
      'supplier.default': '默认',
      'supplier.current': '当前默认',
      'supplier.setDefault': '设为默认',
      'supplier.balance': '余额',
      'supplier.edit': '编辑',
      'supplier.sync': '同步到 DSH',
      'supplier.syncing': '同步中…',
      'supplier.synced': '已同步',
      'supplier.empty': '还没有供应商。可以从下方「可添加」里选一个，或手动添加。',
      'supplier.formTitle': '添加供应商',
      'supplier.formEdit': '编辑供应商',
      'supplier.name': '名称',
      'supplier.baseUrl': '接口地址',
      'supplier.apiKey': 'API 密钥',
      'supplier.apiFormat': '接口格式',
      'supplier.apiHint': '按上游实际协议选择，选错会导致调用失败',
      'api.openai-completions': 'OpenAI Chat Completions',
      'api.openai-responses': 'OpenAI Responses',
      'api.anthropic-messages': 'Anthropic Messages',
      'supplier.fetchModels': '获取列表',
      'supplier.fetching': '获取中…',
      'supplier.modelList': '该服务的模型',
      'supplier.modelSettings': '模型设置',
      'supplier.selected': '已选',
      'supplier.alias': '别名',
      'supplier.context': '上下文窗口',
      'supplier.maxOutput': '最大输出',
      'supplier.reasoning': '思考等级',
      'supplier.noModels': '还没有选择模型。先在左侧列表里勾选。',
      'supplier.needUrl': '填写地址后即可获取模型列表。',
      'supplier.save': '保存',
      'supplier.saveAndSync': '保存并同步',
      'supplier.cancel': '取消',
      'supplier.remove': '移除',
      'supplier.moveUp': '上移',
      'supplier.moveDown': '下移',
      'supplier.keyHint': '密钥只保存在 DSH 凭据里，不会写入配置文件，也不会显示在此页面。',
      'supplier.syncOk': '已同步到 DSH 模型配置',
      'supplier.syncFail': '同步失败',
      'supplier.fetchFail': '获取模型列表失败',
      'supplier.probeAll': '刷新全部余额',
      'supplier.groupBasic': '基础信息',
      'supplier.service': '服务',
      'supplier.required': '必填',
      'err.nameRequired': '请填写名称',
      'err.urlRequired': '请填写接口地址',
      'err.urlInvalid': '接口地址必须以 http:// 或 https:// 开头',
      'err.keyRequired': '请填写 API 密钥（编辑时留空表示沿用已保存的）',
      'err.modelsRequired': '请至少选择一个模型，否则无法写入 DSH 配置',
      'err.serviceRequired': '请选择服务类型',
      'err.dupId': '已存在同名的供应商，请换个名称',
      'supplier.serviceHint': '选择服务后会自动填好地址与接口格式',
      'supplier.servicePick': '选择服务',
      'supplier.customEndpoint': '自定义端点',
      'supplier.balanceCap': '余额查询',
      'supplier.quotaCap': '用量与限额查询',
      'supplier.balanceYes': '支持',
      'supplier.balanceNo': '不支持',
      'supplier.balanceAdmin': '需管理员密钥',
      'supplier.balanceOauth': '需账号登录态',
      'supplier.keyHintLabel': '凭据要求',
      'supplier.groupService': '服务与凭据',
      'supplier.groupModels': '模型选择',
      'supplier.optional': '可选',
      'supplier.keyPlaceholder': '粘贴访问令牌，留空则沿用已保存的',
      'supplier.urlPlaceholder': 'https://api.example.com/v1',
      'supplier.namePlaceholder': '例如：某某中转站',
      'supplier.searchModel': '搜索模型 ID…',
      'supplier.noResult': '没有匹配的模型',
      'supplier.fetchHint': '填好地址和密钥后点「获取列表」，从服务端拉取可用模型。',
      'supplier.pickHint': '勾选需要的模型，右侧可为每个模型设置别名与容量。',
      'supplier.syncExplain': '「保存并同步」会把该供应商写入 DSH 的模型配置，之后就能在选择器里直接选它的模型。',
      'supplier.editing': '编辑中',
      'supplier.addNew': '新建',
      'supplier.secretNote': '密钥经 DSH 凭据服务保存，不会写进配置文件，也不会回显。',
      'supplier.keyReuse': 'DSH 里已有该凭据，留空即复用，不用再粘贴',
      'supplier.preset': '常用',
      'supplier.custom': '自定义',
      'providerName.title': '路由显示名',
      'providerName.hint': '「供应商」列、悬浮窗和补价入口按这里显示。留空则用 DSH 模型接入里配的显示名，再没有就用路由名。只影响展示，不影响计费。',
      'providerName.saved': '显示名已保存',
      'providerName.saveFail': '保存显示名失败',
      'providerName.source.manual': '手动',
      'providerName.source.dsh': 'DSH',
      'providerName.source.route': '路由名',
      'providerName.unnamed': '未命名',
      'providerName.empty': '还没有可命名的路由',
      'supplier.thinking': '思考',
      'supplier.attach': '附件',
      'supplier.attachImage': '图片',
      'supplier.attachPdf': 'PDF',
      'supplier.addCustomModel': '手动添加模型 ID',
      'supplier.customModelPlaceholder': '如 my-model-v2',
      'supplier.add': '添加',
      'supplier.capacity': '容量',
      'supplier.noCapacity': '未声明',
      'supplier.modelCountHint': '勾选后会写入 DSH 模型配置；未勾选的模型不会出现在选择器里。',
      'supplier.pickOne': '在左侧选一个模型来设置它的参数',
      'supplier.notPicked': '未勾选',
      'supplier.picked': '已勾选（未配置参数）',
      'supplier.ready': '已配置',
      'supplier.autoDetected': '端点报告',
      'supplier.fromCatalog': '目录',
      'supplier.notReasoning': '该模型不是推理模型（目录判定）',
      'supplier.levelsFromCatalog': '目录推荐的档位已勾选，也可自行增删',
      'supplier.levelsRecommended': '目录推荐',
      'supplier.levelsAll': '全部档位',
      'supplier.levelsManual': '目录未给出档位，请按模型实际能力勾选',
      'supplier.levelsShowAll': '显示全部档位',
      'supplier.levelsHideAll': '只看推荐',
      'supplier.wire': '协议值',
      'supplier.wireHint': '网关不认档位名时，在这里填它实际接受的词（如 ultra）',
      'supplier.wireSame': '同档位名',
      'supplier.noCatalogEntry': '目录里没有这个模型，档位请手动确认',
      'supplier.adopt': '采用',
      'supplier.pickHint': '勾选后才会写入 DSH 配置',
      'supplier.contextHint': '模型能接受的最大输入长度',
      'supplier.outputHint': '单次回复的最大 token 数',
      'supplier.thinkingHint': '勾选模型支持的思考档位，对话里就能在这些档位间切换',
      'supplier.thinkingNone': '未声明（非推理模型）',
      'supplier.thinkingPick': '勾选该模型支持的档位',
      'level.off': '关闭',
      'level.minimal': '极简',
      'level.low': '低',
      'level.medium': '中',
      'level.high': '高',
      'level.xhigh': '超高',
      'level.max': '最高',
      'supplier.attachHint': '该模型支持的输入类型',
      'supplier.autoDispatch': '可供 AI 自动调度',
      'supplier.setBalance': '手动填写余额',
      'supplier.balanceUsd': '余额（USD）',
      'quota.used': '已用',
      'quota.left': '剩余',
      'quota.resetsIn': '后重置',
      'quota.resetAt': '重置于',
      'quota.expired': '数据已过期，请刷新',
      'unit.day': '天',
      'unit.hour': '小时',
      'unit.minute': '分',
      'quota.exhausted': '已用尽',
      'quota.noPlan': '无订阅',
      'quota.official': '官方余额',
      'quota.balanceOnly': '余额',
      'kind.balance': '余额',
      'kind.quota': '订阅额度',
      'kind.balanceHint': '预充值，按用量扣减',
      'kind.quotaHint': '订阅制，按时间窗口限流',
      'supplier.balanceSaved': '余额已保存',
      'supplier.probeUnsupported': '该站点没有标准的余额接口，可手动填写余额',
      'balance.add': '添加站点',
      'balance.empty': '还没有配置任何站点。可以从下面自动发现的地址一键添加，或手动填写。',
      'balance.discovered': '自动发现的站点',
      'balance.adopt': '添加',
      'balance.probe': '查询余额',
      'balance.probeQuota': '刷新用量',
      'balance.probeQuotaHint': '订阅制按时间窗口限流，没有「余额」概念，这里刷新的是各窗口的用量',
      'balance.probing': '查询中…',
      'balance.remove': '移除',
      'balance.remaining': '剩余',
      'balance.used': '已用',
      'balance.limit': '总额度',
      'balance.noData': '尚未查询',
      'balance.lastChecked': '查询于',
      'balance.manual': '手动配置',
      'balance.name': '名称',
      'balance.baseUrl': '站点地址',
      'balance.keyEnv': '密钥环境变量',
      'balance.keyHint': '插件不会保存密钥。请在环境变量或 DSH 凭据里配置，这里只填变量名。',
      'balance.save': '保存',
      'balance.cancel': '取消',
      'balance.error': '查询失败',
      'balance.kind': '类型',
      'currency.usd': 'USD',
      'currency.cny': 'RMB',
      'currency.toggleTitle': '点击换算为人民币 / 美元',
      'cost.unpriced': '未定价',
      'cost.partialUnpriced': '还有 {n} 个模型未定价，金额偏低',
      'cost.priced': '已定价',
      'cost.overrideTitle': '补价',
      'cost.overrideHint': '填每百万 token 的美元单价，留空表示恢复自动匹配',
      'cost.inputPerM': '输入 $/M',
      'cost.outputPerM': '输出 $/M',
      'cost.cacheReadPerM': '缓存读取 $/M',
      'cost.cacheReadHint': '留空 = 同输入价',
      'cost.multiplierLabel': '分组倍率',
      'cost.multiplierHint': '作用于该供应商全部模型；留空 = 1×',
      'cost.overridden': '已补价',
      'cost.shared': '通用价',
      'cost.sharedSuffix': '通用',
      'cost.pricing': '定价',
      'cost.pricingSummary': '{n} 个模型待补价',
      'cost.pricingHint': '点任意模型可单独补价（供应商名取自「模型接入」的显示名）。',
      'cost.unpricedHint': '这些模型还没匹配到价格，金额按 0 计',
      'cost.sharedHint': '这些模型在用跨供应商的通用价；点进去可给当前供应商设专属价',
      'cost.overriddenHint': '这些是按供应商单独设过价的模型',
      'cost.pricingEmpty': '所有用到的模型都有价格',
      'cost.scopeModel': '通用价：对所有供应商生效',
      'cost.scopeProvider': '仅对该供应商生效',
      'cost.scopeInherited': '当前继承通用价；保存后仅对该供应商生效',
      'cost.scopeNotPriced': '当前未定价；保存后仅对该供应商生效',
      'cost.removeScoped': '恢复通用价',
      'cost.peakTitle': '峰谷定价',
      'cost.peakHint': '上面 = 峰时价，下面 = 谷时价；这里指定哪些时段用哪一套（星期都不选 = 每天）。保存后今天的用量会按新时段重算，更早的日期不动。',
      'cost.peakModeOff': '这些时段按谷时价',
      'cost.peakModePeak': '这些时段按峰时价',
      'cost.peakAddRow': '添加时段',
      'cost.peakAddWorkday': '工作日',
      'cost.peakWeekend': '周末全天',
      'cost.peakAllDay': '全天',
      'cost.peakRemove': '删除该时段',
      'cost.peakPreview': '预览：',
      'cost.peakApplyOff': '按谷时价',
      'cost.peakApplyPeak': '按峰时价',
      'cost.peakRestOff': '其余时间按谷时价',
      'cost.peakRestPeak': '其余时间按峰时价',
      'cost.peakEveryDay': '每天',
      'cost.peakAllDaySuffix': '全天',
      'cost.peakGap': '；',
      'cost.peakListSep': '、',
      'cost.peakWarnAllCovered': '这些时段覆盖了全部时间，另一档价格不会生效',
      'cost.peakWarnSameTime': '有行没勾「全天」但起止时间相同，会按全天计算',
      'cost.peakPeakInputPerM': '峰时输入 $/M',
      'cost.peakPeakOutputPerM': '峰时输出 $/M',
      'cost.peakPeakCacheReadPerM': '峰时缓存读取 $/M',
      'cost.weekdayNames': '一 二 三 四 五 六 日',
      'cost.weekdayNamesLong': '周一 周二 周三 周四 周五 周六 周日',
      'cost.offPeakStart': '谷时开始',
      'cost.offPeakEnd': '谷时结束',
      'cost.offPeakInputPerM': '谷时输入 $/M',
      'cost.offPeakOutputPerM': '谷时输出 $/M',
      'cost.offPeakCacheRead': '谷时缓存读取 $/M',
      'cost.save': '保存',
      'cost.remove': '恢复自动',
      'cost.refresh': '刷新价目表',
      'cost.refreshHint': '从 LiteLLM 拉取最新价目表与汇率',
      'cost.status': '价目表',
      'cost.models': '个模型',
      'cost.updatedAt': '更新于',
      'cost.fx': '汇率',
      'cost.neverUpdated': '尚未更新',
      'cost.multiplier': '倍率',
      'alias.title': '模型别名',
      'alias.hint': '部分供应商上报的是内部代号（如 Qoder 的 qfmodel），不是真实模型名。填写真实模型名后，所有视图都会按它显示。',
      'alias.raw': '原始代号',
      'alias.display': '显示为',
      'alias.save': '保存',
      'alias.remove': '清除',
      'alias.none': '暂无可设置的别名。',
      'alias.manage': '管理别名',
      'column.cost': '成本',
      'column.ttft': '首字',
      'column.tps': '速度',
      'field.input': '输入',
      'field.output': '输出',
      'field.cacheRead': '缓存读',
      'field.cacheWrite': '缓存写',
      'field.avgTtft': '平均首字',
      'field.reasoning': '推理',
      'field.calls': '调用次数',
      // 成功率相关：请求数 = 成功调用 + 失败尝试，成功率 = 成功 / 请求数。
      'field.requests': '请求数',
      'field.successRate': '成功率',
      // 明细表里这一列叫「Tokens」（与参考图一致），指标卡仍用「总量」。
      'field.tokens': 'Tokens',
      'hint.requests': '{calls} 次成功 · {failed} 次失败',
      'hint.successRate': '成功调用 / 全部请求。失败尝试来自会话日志里的 assistant/attempt 事件（含重试与你手动中断的那次）',
      'hint.hitRate': '缓存读取 token /（新读入 + 缓存读取），越高越省',
      'hint.ttft': '首个内容分片的平均等待时间。只有实时调用能量到，历史回扫补不出来，所以可能为空',
      'hint.tps': '输出 token / 解码时长。同样只有实时调用能量到',
      'hint.costEstimated': '按每天各维度 token 占比折算的估算值：峰谷价差与缓存价差无法还原',
      'section.byModel': '按模型',
      'section.byProvider': '按供应商',
      'section.byDay': '按日期',
      'section.bySession': '按会话',
      'field.cacheHitRate': '缓存命中率',
      // 明细表列头用「命中率」（与参考图一致、也省一列宽），指标卡仍写全称。
      'field.hitRate': '命中率',
      'unit.tokps': 'tok/s',
      'chart.title': '用量趋势',
      'chart.granularity.hour': '按小时',
      'chart.granularity.day': '按天',
      'chart.granularity.month': '按月',
      'chart.granularity.year': '按年',
      'chart.mode.total': '总量',
      'chart.mode.cache': '命中率',
      'chart.mode.cost': '成本',
      'chart.mode.compose': '构成',
      'chart.mode.model': '按模型',
      'chart.modelDisabled': '先在「模型」下拉里选择一个或多个模型，再切到「按模型」查看各模型曲线',
      'chart.groupRest': '其他',
      'chart.pie.share': '占比',
      'chart.tip.total': '总量',
      'chart.tip.cache': '命中率',
      'table.tabs': '明细视图',
      'table.model': '模型',
      'table.provider': '供应商',
      'table.project': '项目',
      'table.origin': '来源',
      'table.day': '按日期',
      'pager.prev': '上一页',
      'pager.next': '下一页',
      'pager.info': '第',
      'pager.of': '/',
      'pager.pages': '页',
      'pager.rows': '条',
      'day.from': '起',
      'day.to': '止',
      'day.clear': '全部日期',
      'day.range': '日期范围',
      'table.account': '账号',
      'chart.pie.title': '模型用量占比',
      'chart.pie.total': '总计',
      'chart.pie.rest': '其他',
      'chart.trend': '每日用量趋势',
      'chart.stacked': '输入构成（堆积）',
      'chart.cache': '缓存命中趋势',
      'chart.legend.input': '新输入',
      'chart.legend.cacheRead': '缓存命中',
      'chart.legend.output': '输出',
      'chart.empty': '数据不足以绘制图表',
      'chart.points': '天',
      'sessions.hidden': '「按会话」明细已隐藏（可在插件配置里打开 showSessions）',
      'section.byProject': '按项目',
      'section.byOrigin': '按来源',
      'section.accounts': '账号用量',
      'column.project': '项目目录',
      'column.origin': '来源',
      'column.account': '账号',
      'column.firstSeen': '首次记录',
      'origin.main': '主会话',
      'origin.subagent': '子代理',
      'origin.workflow': 'Workflow',
      'account.current': '当前登录',
      'account.none': '未登录',
      'account.unknown': '未知（历史数据无账号信息）',
      'account.currentNoName': '当前登录账号',
      'account.otherAccount': '其他账号（{id}）',
      'account.balance': '余额',
      'account.usagePage': '查看官方用量',
      'account.topUp': '充值',
      'account.note': '日志不含账号归属，切换账号前的历史数据无法回溯；此处仅区分切换后的用量。',
      'failed.title': '失败请求',
      'failed.count': '失败次数',
      'failed.billable': '已计费失败',
      'failed.note': '当前适配器在失败路径上报全 0 的 usage，因此失败请求通常只有次数、没有 token 计入。若上游开始上报，这里会自动出现用量。',
      'failed.tokens': '失败消耗',
      // 本地改造版已移除 Star / 检查更新 / 自更新入口，不再关联上游仓库。
      'dialog.ok': '知道了',
      'refresh.label': '自动刷新',
      'refresh.off': '关闭',
      'refresh.10s': '10 秒',
      'refresh.30s': '30 秒',
      'refresh.60s': '1 分钟',
      'refresh.5m': '5 分钟',
      'column.model': '模型',
      'column.provider': '供应商',
      'column.providerKind': '供应商类别',
      'providerKind.apikey': '官方 API Key',
      'providerKind.balance': '余额',
      'providerKind.unknown': '其他',
      'column.date': '日期',
      'column.session': '会话',
      'column.lastUsed': '最近使用',
      'empty': '还没有记录到任何模型调用。发一条消息后再回来看看。',
      'loading': '正在读取…',
      'scan.title': '正在扫描历史会话',
      'scan.hint': '首次安装需要把已有的会话日志补算进来，请稍候…',
      'scan.progress': '已扫描',
      'scan.done': '历史补算完成',
      'error': '读取统计失败',
      'retry': '重试',
      'refresh': '刷新',
      'refreshing': '刷新中…',
      'updatedAt': '更新于',
      'storePath': '数据文件',
      'scanned': '已回扫会话',
      'noTitle': '（未命名会话）',
      'integrityWarn': '数据自检未通过：计数与去重记录不一致，建议重启 DSH 后重建。',
      'widget.title': '用量',
      'widget.live': '实时',
      'widget.todayTokens': '今日 Token',
      'widget.todayCost': '今日花费',
      'widget.calls': '次调用',
      'widget.balance': '余额',
      'widget.quota': '订阅',
      'widget.subscription': '订阅内',
      'widget.noPlan': '未订阅',
      'widget.error': '查询失败',
      'widget.unpriced': '未定价',
      'widget.settings': '悬浮窗设置',
      'widget.sites': '显示的供应商',
      'widget.currency': '币种',
      'widget.cny': '人民币',
      'widget.usd': '美元',
      'widget.auto': '自动避让',
      'widget.autoHint': '展开时让出正文空间，不覆盖内容',
      'widget.reset': '重置位置',
      'widget.empty': '还没有可显示的供应商',
      'widget.emptyHint': '先到「模型接入」添加余额或订阅',
      // 没配站点时，用量区改成「今日各供应商花费」；今天确实没用量才落到这两句
      'widget.noUsageToday': '今天还没有用量',
      'widget.noUsageTodayHint': '用一次模型后，这里会按供应商列出今日花费',
      'widget.updated': '更新于',
      'widget.detail': '明细',
      'widget.refresh': '刷新余额',
      'widget.collapse': '收起',
      'widget.expand': '展开',
      'widget.closeSettings': '关闭设置',
      'widget.hide': '隐藏悬浮窗',
      'widget.hideHint': '隐藏后可从统计页头部的「悬浮窗」按钮重新打开',
      'widget.hideTip': '点击隐藏悬浮窗',
      'widget.showTip': '点击显示悬浮窗',
      'widget.on': '悬浮窗 ✓',
      'widget.off': '悬浮窗 ✕',

      'widget.left': '剩余',
      'widget.scope': '统计范围',
      'widget.scopeSelected': '所选供应商',
      'widget.scopeAll': '全部',
      'widget.quotaMain': '主窗口',
      'widget.dragHint': '拖动标题可移动；双击恢复自动避让',
      'widget.noSitesHint': '勾选后才会显示',
      'widget.loading': '读取中…',
      'widget.offline': '离线',
      'widget.pinned': '已固定',
      'widget.unpin': '恢复自动避让',
      'widget.todayShort': '今日',
      'widget.openPanel': '打开统计页',
    }

    const en = {
      'panel.title': 'Token Usage Stats',
      'panel.subtitle': 'Every model call routed through dsh',
      'range.today': 'Today',
      'range.week': 'Last 7 days',
      'range.all': 'All time',
      'filter.model': 'Model',
      'filter.allModels': 'All models',
      'filter.pickModels': 'Pick models',
      'filter.selectedCount': 'selected',
      'filter.clear': 'Clear',
      'filter.allProviders': 'All providers',
      'filter.providerGroupHint': 'Click a provider name to pick all of its models',
      'filter.providerModels': '{n} models',
      'filter.routeTokens': '{tokens} tokens total',
      'filter.unused': 'no usage yet',
      'field.total': 'Total',
      'field.cost': 'Cost',
      'budget.daily': 'Daily budget',
      'budget.monthly': 'Monthly budget',
      'budget.used': 'used',
      'budget.left': 'left',
      'budget.over': 'over',
      'budget.set': 'Set budget',
      'budget.current': 'Current usage',
      'budget.title': 'Budget',
      'budget.subtitle': 'Give your spending a reference point: how much today, how much left.',
      'budget.global': 'Global budget',
      'budget.dailyLabel': 'Daily budget (USD)',
      'budget.monthlyLabel': 'Monthly budget (USD)',
      'budget.dailyHint': 'Leave empty or 0 to disable',
      'budget.monthlyHint': 'Leave empty or 0 to disable',
      'budget.warnLabel': 'Warn threshold (%)',
      'budget.warnHint': 'Warn when usage exceeds this share; default 80',
      'budget.groupsTitle': 'Per-model groups',
      'budget.groupsHint': 'A group holds one or more models; its limit is their combined budget',
      'budget.addGroup': 'Add group',
      'budget.groupName': 'Group name',
      'budget.groupModels': 'Models',
      'budget.groupModelsHint': 'Pick from your models; multi-select',
      'budget.groupDaily': 'Daily (USD)',
      'budget.groupMonthly': 'Monthly (USD)',
      'budget.removeGroup': 'Remove group',
      'budget.save': 'Save budget',
      'budget.saved': 'Saved',
      'budget.emptyModels': 'No models available yet',
      'budget.noGroups': 'No groups yet. Add one to budget specific models separately.',
      'heat.title': 'Activity heatmap',
      'heat.subtitle': 'Daily usage over the past year; darker means more',
      'heat.less': 'less',
      'heat.more': 'more',
      'heat.click': 'Click a day to filter to it',
      'heat.today': 'today',
      'month.short.1': 'Jan',
      'month.short.2': 'Feb',
      'month.short.3': 'Mar',
      'month.short.4': 'Apr',
      'month.short.5': 'May',
      'month.short.6': 'Jun',
      'month.short.7': 'Jul',
      'month.short.8': 'Aug',
      'month.short.9': 'Sep',
      'month.short.10': 'Oct',
      'month.short.11': 'Nov',
      'month.short.12': 'Dec',
      'heat.days': 'Active days',
      'heat.average': 'Daily avg',
      'heat.peak': 'Peak day',
      'filter.year': 'Year',
      'filter.yearAll': 'All years',
      'heat.ttft': 'First token',
      'heat.tps': 'Output speed',
      'balance.title': 'Provider balance',
      'view.stats': 'Stats',
      'view.suppliers': 'Model Access',
      'view.quota': 'Plan Usage',
      'view.budget': 'Budget',
      // —— Subscription quota page (OpenCode Go) ——
      'quota.title': 'Plan usage',
      'quota.subtitle': 'Turn tokens into allowance for 5h / weekly / monthly windows: who ate it, and what is left',
      'quota.plan': 'Plan',
      'quota.refresh': 'Refresh usage',
      'quota.refreshing': 'Checking…',
      'quota.calibrate': 'Calibrate',
      'quota.calibrating': 'Calibrating…',
      'quota.calibrateHint': 'Sends one 2-token request per model to read the official allowance factor (~$0.0001 each)',
      'quota.calibrated': 'Calibrated',
      'quota.calibratedUnit': 'models',
      'quota.empty': 'No subscription site to attribute yet',
      'quota.emptyHint': 'Add OpenCode Go in Model Access first',
      'quota.window.rolling': '5 hours',
      'quota.window.weekly': 'This week',
      'quota.window.monthly': 'This month',
      'quota.perPct': 'per 1%',
      'quota.remaining': 'left',
      'quota.model': 'Model',
      'quota.tokens': 'Tokens',
      'quota.allowance': 'Allowance',
      'quota.share': 'Share',
      'quota.points': 'pts',
      'quota.monthlyCap': 'Monthly cap',
      'quota.granularity': '10-minute buckets · local session logs · official list prices',
      'quota.partial': 'Ledger does not cover the window start yet; numbers may be low while history is scanned',
      'quota.uncalibrated': 'No factors for this plan yet — run Calibrate before trusting the split',
      'quota.planHint': 'Per-model caps for non-Go plans are not published; calibrate to derive them',
      'quota.backfilling': 'Backfilling the quota ledger from history…',
      'quota.stale': 'Usage data is stale — refresh',
      'quota.noModels': 'No calls in this window yet',
      'quota.tokensTip': 'Input {input} · Output {output} · Cache read {cache}',
      'quota.samples': 'Samples',
      'quota.samplesUnit': '',
      'quota.footnote': 'Allowance matches OpenCode\'s allowance (list_cost × 60 / monthly cap); "Monthly cap" uses the official per-model USD limit.',
      'quota.capacityTitle': 'Single-model capacity',
      'quota.capacityHint': 'If you only used this model: how many tokens each window buys. Depends on input / output / cache-read mix',
      'quota.capacityMonthly': 'Monthly cap',
      'quota.capacityFactor': 'Factor',
      'quota.capacityWindow': 'Window',
      'quota.capacityBudget': 'Window budget',
      'quota.capacityInput': 'All input',
      'quota.capacityOutput': 'All output',
      'quota.capacityCache': 'All cache read',
      'quota.capacityMixed': 'Your mix',
      'quota.capacityComposition': 'Your composition',
      'quota.capacityNoComposition': 'No history for this model yet — the three extremes are shown; once you use it, this column follows your cache-hit ratio',
      'quota.capacityPeak': 'DeepSeek peak hours (UTC 01–04 / 06–10) halve these token counts',
      'quota.capacityTier': 'Above the long-context tier price doubles; this table uses the low tier',
      'quota.capacityCalls': 'calls',
      'quota.failed': 'failed',
      'quota.capacityRemaining': 'left',

      'supplier.title': 'Model Access',
      'supplier.subtitle': 'Add relay stations and official platforms: balances, models, and DSH config sync',
      'supplier.add': 'Add supplier',
      'supplier.added': 'Added',
      'supplier.sectionBalance': 'Balance',
      'supplier.sectionBalanceHint': 'Prepaid sites that deduct by usage',
      'supplier.sectionQuota': 'Quota usage',
      'supplier.sectionQuotaHint': 'Subscription sites rate-limited by 5h / week / month windows',
      'supplier.sectionBothHint': 'Has both balance and subscription quota',
      'supplier.noBalance': 'No sites with a queryable balance yet',
      'supplier.noQuota': 'No subscription sites yet',
      'supplier.discovered': 'Available',
      'supplier.models': 'models',
      'models.title': 'Available models',
      'models.empty': 'No models configured for this supplier yet. Click "Edit" to add some.',
      'models.inDsh': 'in DSH',
      'models.context': 'Context',
      'models.manualMark': '(manual)',
      'models.images': 'images',
      'models.documents': 'documents',
      'models.webSearch': 'web search',
      'models.maxOutput': 'Max output',
      'models.thinking': 'Thinking',
      'models.copy': 'Copy ID',
      'models.copied': 'Copied',
      'models.viewTitle': 'Click to view models',
      'supplier.default': 'Default',
      'supplier.current': 'Current default',
      'supplier.setDefault': 'Set default',
      'supplier.balance': 'Balance',
      'supplier.edit': 'Edit',
      'supplier.sync': 'Sync to DSH',
      'supplier.syncing': 'Syncing…',
      'supplier.synced': 'Synced',
      'supplier.empty': 'No suppliers yet. Pick one from "Available" below, or add manually.',
      'supplier.formTitle': 'Add supplier',
      'supplier.formEdit': 'Edit supplier',
      'supplier.name': 'Name',
      'supplier.baseUrl': 'Base URL',
      'supplier.apiKey': 'API key',
      'supplier.apiFormat': 'Interface format',
      'supplier.apiHint': 'Pick the protocol the endpoint actually speaks; a mismatch breaks calls',
      'api.openai-completions': 'OpenAI Chat Completions',
      'api.openai-responses': 'OpenAI Responses',
      'api.anthropic-messages': 'Anthropic Messages',
      'supplier.fetchModels': 'Fetch list',
      'supplier.fetching': 'Fetching…',
      'supplier.modelList': 'Models offered',
      'supplier.modelSettings': 'Model settings',
      'supplier.selected': 'selected',
      'supplier.alias': 'Alias',
      'supplier.context': 'Context window',
      'supplier.maxOutput': 'Max output',
      'supplier.reasoning': 'Reasoning',
      'supplier.noModels': 'No models selected yet. Pick them from the list on the left.',
      'supplier.needUrl': 'Enter a URL to fetch the model list.',
      'supplier.save': 'Save',
      'supplier.saveAndSync': 'Save and sync',
      'supplier.cancel': 'Cancel',
      'supplier.remove': 'Remove',
      'supplier.moveUp': 'Move up',
      'supplier.moveDown': 'Move down',
      'supplier.keyHint': 'Keys are stored only in DSH credentials, never in config files, and never shown on this page.',
      'supplier.syncOk': 'Synced to DSH model config',
      'supplier.syncFail': 'Sync failed',
      'supplier.fetchFail': 'Could not fetch model list',
      'supplier.probeAll': 'Refresh all balances',
      'supplier.groupBasic': 'Basics',
      'supplier.service': 'Service',
      'supplier.required': 'required',
      'err.nameRequired': 'Please enter a name',
      'err.urlRequired': 'Please enter the base URL',
      'err.urlInvalid': 'Base URL must start with http:// or https://',
      'err.keyRequired': 'Please enter the API key (leave blank when editing to keep the saved one)',
      'err.modelsRequired': 'Select at least one model, otherwise the DSH config cannot be written',
      'err.serviceRequired': 'Please pick a service',
      'err.dupId': 'A supplier with this name already exists',
      'supplier.serviceHint': 'Picking a service fills in the URL and protocol',
      'supplier.servicePick': 'Select a service',
      'supplier.customEndpoint': 'Custom endpoint',
      'supplier.balanceCap': 'Balance',
      'supplier.quotaCap': 'Usage & quota',
      'supplier.balanceYes': 'supported',
      'supplier.balanceNo': 'not supported',
      'supplier.balanceAdmin': 'needs admin key',
      'supplier.balanceOauth': 'needs sign-in',
      'supplier.keyHintLabel': 'Credential',
      'supplier.groupService': 'Service & credentials',
      'supplier.groupModels': 'Model selection',
      'supplier.optional': 'optional',
      'supplier.keyPlaceholder': 'Paste the token; leave blank to keep the saved one',
      'supplier.urlPlaceholder': 'https://api.example.com/v1',
      'supplier.namePlaceholder': 'e.g. My relay station',
      'supplier.searchModel': 'Search model ID…',
      'supplier.noResult': 'No matching models',
      'supplier.fetchHint': 'Fill in the URL and key, then click "Fetch list" to load models from the endpoint.',
      'supplier.pickHint': 'Tick the models you need; set an alias and capacity for each on the right.',
      'supplier.syncExplain': '"Save and sync" writes this supplier into the DSH model config so its models appear in the picker.',
      'supplier.editing': 'Editing',
      'supplier.addNew': 'New',
      'supplier.secretNote': 'The key is stored via DSH credentials; it is never written to config files or echoed back.',
      'supplier.keyReuse': 'DSH already has this credential — leave it blank to reuse',
      'supplier.preset': 'Presets',
      'supplier.custom': 'Custom',
      'providerName.title': 'Provider display names',
      'providerName.hint': "Used by the Provider column, the floating widget and price entry points. Leave empty to use the display name from Model access, then the raw route name. Display only — billing is unaffected.",
      'providerName.saved': 'Display name saved',
      'providerName.saveFail': 'Failed to save display name',
      'providerName.source.manual': 'Custom',
      'providerName.source.dsh': 'DSH',
      'providerName.source.route': 'Route',
      'providerName.unnamed': 'Unnamed',
      'providerName.empty': 'No routes to name yet',
      'supplier.thinking': 'Thinking',
      'supplier.attach': 'Attachments',
      'supplier.attachImage': 'Image',
      'supplier.attachPdf': 'PDF',
      'supplier.addCustomModel': 'Add model ID manually',
      'supplier.customModelPlaceholder': 'e.g. my-model-v2',
      'supplier.add': 'Add',
      'supplier.capacity': 'Capacity',
      'supplier.noCapacity': 'not declared',
      'supplier.modelCountHint': 'Checked models are written to the DSH model config; unchecked ones never appear in the picker.',
      'supplier.pickOne': 'Pick a model on the left to configure it',
      'supplier.notPicked': 'not selected',
      'supplier.picked': 'selected (no params yet)',
      'supplier.ready': 'configured',
      'supplier.autoDetected': 'endpoint reports',
      'supplier.fromCatalog': 'catalog',
      'supplier.notReasoning': 'Not a reasoning model (per catalog)',
      'supplier.levelsFromCatalog': 'Catalog-recommended levels are ticked; you can add or remove any',
      'supplier.levelsRecommended': 'recommended',
      'supplier.levelsAll': 'all levels',
      'supplier.levelsManual': 'The catalog lists no levels; tick what the model actually supports',
      'supplier.levelsShowAll': 'Show all levels',
      'supplier.levelsHideAll': 'Recommended only',
      'supplier.wire': 'Wire value',
      'supplier.wireHint': 'If the gateway uses a different word (e.g. ultra), set it here',
      'supplier.wireSame': 'same as level',
      'supplier.noCatalogEntry': 'Not in the catalog — please set levels manually',
      'supplier.adopt': 'use it',
      'supplier.pickHint': 'Only checked models are written to the DSH config',
      'supplier.contextHint': 'Maximum input length the model accepts',
      'supplier.outputHint': 'Maximum tokens per reply',
      'supplier.thinkingHint': 'Tick the levels this model supports; chat will offer them',
      'supplier.thinkingNone': 'not declared (non-reasoning model)',
      'supplier.thinkingPick': 'Tick the levels this model supports',
      'level.off': 'off',
      'level.minimal': 'minimal',
      'level.low': 'low',
      'level.medium': 'medium',
      'level.high': 'high',
      'level.xhigh': 'xhigh',
      'level.max': 'max',
      'supplier.attachHint': 'Input types this model accepts',
      'supplier.autoDispatch': 'Available for AI auto-dispatch',
      'supplier.setBalance': 'Set balance manually',
      'supplier.balanceUsd': 'Balance (USD)',
      'quota.used': 'used',
      'quota.left': 'left',
      'quota.resetsIn': 'until reset',
      'quota.resetAt': 'resets',
      'quota.expired': 'stale — refresh',
      'unit.day': 'd',
      'unit.hour': 'h',
      'unit.minute': 'm',
      'quota.exhausted': 'used up',
      'quota.noPlan': 'no plan',
      'quota.official': 'Official balance',
      'quota.balanceOnly': 'Balance',
      'kind.balance': 'Balance',
      'kind.quota': 'Subscription',
      'kind.balanceHint': 'Prepaid, deducted by usage',
      'kind.quotaHint': 'Subscription, rate-limited by time window',
      'supplier.balanceSaved': 'Balance saved',
      'supplier.probeUnsupported': 'This site has no standard balance endpoint; you can enter the balance manually',
      'balance.add': 'Add site',
      'balance.empty': 'No sites configured yet. Add one from the discovered endpoints below, or fill it in manually.',
      'balance.discovered': 'Discovered endpoints',
      'balance.adopt': 'Add',
      'balance.probe': 'Check balance',
      'balance.probeQuota': 'Refresh usage',
      'balance.probeQuotaHint': 'Subscription plans are rate-limited by time window; this refreshes per-window usage, not a balance',
      'balance.probing': 'Checking…',
      'balance.remove': 'Remove',
      'balance.remaining': 'Remaining',
      'balance.used': 'Used',
      'balance.limit': 'Limit',
      'balance.noData': 'Not checked yet',
      'balance.lastChecked': 'Checked',
      'balance.manual': 'Manual setup',
      'balance.name': 'Name',
      'balance.baseUrl': 'Base URL',
      'balance.keyEnv': 'Key env var',
      'balance.keyHint': 'Keys are never stored by this plugin. Configure them in the environment or DSH credentials; enter only the variable name here.',
      'balance.save': 'Save',
      'balance.cancel': 'Cancel',
      'balance.error': 'Check failed',
      'balance.kind': 'Type',
      'currency.usd': 'USD',
      'currency.cny': 'RMB',
      'currency.toggleTitle': 'Click to switch between USD and RMB',
      'cost.unpriced': 'Unpriced',
      'cost.partialUnpriced': '{n} models are still unpriced, so the amount is lower than reality',
      'cost.priced': 'Priced',
      'cost.overrideTitle': 'Set price',
      'cost.overrideHint': 'USD per million tokens; leave blank to restore auto matching',
      'cost.inputPerM': 'Input $/M',
      'cost.outputPerM': 'Output $/M',
      'cost.cacheReadPerM': 'Cache read $/M',
      'cost.cacheReadHint': 'blank = same as input',
      'cost.multiplierLabel': 'Group multiplier',
      'cost.multiplierHint': 'Applies to all models of this provider; blank = 1x',
      'cost.overridden': 'Manual',
      'cost.shared': 'Shared price',
      'cost.sharedSuffix': 'shared',
      'cost.pricing': 'Pricing',
      'cost.pricingSummary': '{n} models need a price',
      'cost.pricingHint': 'Click any model to set its price (provider names come from Model access).',
      'cost.unpricedHint': 'No price matched yet, so their cost counts as 0',
      'cost.sharedHint': 'These use a shared cross-provider price; open one to scope it to this provider',
      'cost.overriddenHint': 'These have a provider-specific price',
      'cost.pricingEmpty': 'Every model in use has a price',
      'cost.scopeModel': 'Shared price: applies to every provider',
      'cost.scopeProvider': 'Applies to this provider only',
      'cost.scopeInherited': 'Inherited shared price; saving applies to this provider only',
      'cost.scopeNotPriced': 'Not priced yet; saving applies to this provider only',
      'cost.removeScoped': 'Restore shared price',
      'cost.peakTitle': 'Peak / off-peak',
      'cost.peakHint': 'Prices above = peak, prices below = off-peak; pick which hours use which (no weekday selected = every day). Saving re-prices the usage already recorded today; earlier days stay as they are.',
      'cost.peakModeOff': 'These hours use off-peak',
      'cost.peakModePeak': 'These hours use peak',
      'cost.peakAddRow': 'Add hours',
      'cost.peakAddWorkday': 'Weekdays',
      'cost.peakWeekend': 'Weekend all day',
      'cost.peakAllDay': 'All day',
      'cost.peakRemove': 'Remove this window',
      'cost.peakPreview': 'Preview: ',
      'cost.peakApplyOff': 'off-peak',
      'cost.peakApplyPeak': 'peak',
      'cost.peakRestOff': 'all other hours use off-peak',
      'cost.peakRestPeak': 'all other hours use peak',
      'cost.peakEveryDay': 'Every day',
      'cost.peakAllDaySuffix': ' all day',
      'cost.peakGap': '; ',
      'cost.peakListSep': ', ',
      'cost.peakWarnAllCovered': 'These windows cover every hour, so the other price never applies',
      'cost.peakWarnSameTime': 'A row has equal start and end without All day; it counts as all day',
      'cost.peakPeakInputPerM': 'Peak input $/M',
      'cost.peakPeakOutputPerM': 'Peak output $/M',
      'cost.peakPeakCacheReadPerM': 'Peak cache read $/M',
      'cost.weekdayNames': 'Mon Tue Wed Thu Fri Sat Sun',
      'cost.weekdayNamesLong': 'Mon Tue Wed Thu Fri Sat Sun',
      'cost.offPeakStart': 'Off-peak start',
      'cost.offPeakEnd': 'Off-peak end',
      'cost.offPeakInputPerM': 'Off-peak input $/M',
      'cost.offPeakOutputPerM': 'Off-peak output $/M',
      'cost.offPeakCacheRead': 'Off-peak cache read $/M',
      'cost.save': 'Save',
      'cost.remove': 'Restore auto',
      'cost.refresh': 'Refresh price table',
      'cost.refreshHint': 'Fetch the latest price table and FX rate from LiteLLM',
      'cost.status': 'Price table',
      'cost.models': 'models',
      'cost.updatedAt': 'Updated',
      'cost.fx': 'FX',
      'cost.neverUpdated': 'never',
      'cost.multiplier': 'Multiplier',
      'alias.title': 'Model aliases',
      'alias.hint': 'Some providers report internal codes (e.g. Qoder\'s qfmodel) instead of real model names. Set the real name here and every view will use it.',
      'alias.raw': 'Raw code',
      'alias.display': 'Show as',
      'alias.save': 'Save',
      'alias.remove': 'Clear',
      'alias.none': 'No aliases to configure.',
      'alias.manage': 'Manage aliases',
      'column.cost': 'Cost',
      'column.ttft': 'TTFT',
      'column.tps': 'TPS',
      'field.input': 'Input',
      'field.output': 'Output',
      'field.cacheRead': 'Cache read',
      'field.cacheWrite': 'Cache write',
      'field.avgTtft': 'Avg TTFT',
      'field.reasoning': 'Reasoning',
      'field.calls': 'Calls',
      'field.requests': 'Requests',
      'field.successRate': 'Success',
      'field.tokens': 'Tokens',
      'hint.requests': '{calls} succeeded · {failed} failed',
      'hint.successRate': 'Successful calls / all requests. Failures come from assistant/attempt events in the session log (including retries and manual aborts)',
      'hint.hitRate': 'Cache-read tokens / (fresh input + cache read); higher is cheaper',
      'hint.ttft': 'Average wait before the first content chunk. Measured live only — historical sessions cannot provide it',
      'hint.tps': 'Output tokens / decode time. Also measured live only',
      'hint.costEstimated': 'Estimated from each dimension\'s share of daily tokens; peak/off-peak and cache price gaps cannot be reproduced',
      'section.byModel': 'By model',
      'section.byProvider': 'By provider',
      'section.byDay': 'By day',
      'section.bySession': 'By session',
      'field.cacheHitRate': 'Cache hit rate',
      'field.hitRate': 'Hit rate',
      'unit.tokps': 'tok/s',
      'chart.title': 'Usage trend',
      'chart.granularity.hour': 'by hour',
      'chart.granularity.day': 'by day',
      'chart.granularity.month': 'by month',
      'chart.granularity.year': 'by year',
      'chart.mode.total': 'Total',
      'chart.mode.cache': 'Hit rate',
      'chart.mode.cost': 'Cost',
      'chart.mode.compose': 'Composition',
      'chart.mode.model': 'By model',
      'chart.modelDisabled': 'Pick one or more models in the filter first, then switch to "By model"',
      'chart.groupRest': 'Other',
      'chart.pie.share': 'Share',
      'chart.tip.total': 'Total',
      'chart.tip.cache': 'Hit rate',
      'table.tabs': 'Detail views',
      'table.model': 'Model',
      'table.provider': 'Provider',
      'table.project': 'Project',
      'table.origin': 'Origin',
      'table.day': 'By day',
      'pager.prev': 'Prev',
      'pager.next': 'Next',
      'pager.info': 'Page',
      'pager.of': 'of',
      'pager.pages': '',
      'pager.rows': 'rows',
      'day.from': 'From',
      'day.to': 'To',
      'day.clear': 'All dates',
      'day.range': 'Date range',
      'table.account': 'Account',
      'chart.pie.title': 'Model share',
      'chart.pie.total': 'Total',
      'chart.pie.rest': 'Other',
      'chart.trend': 'Daily usage trend',
      'chart.stacked': 'Input composition (stacked)',
      'chart.cache': 'Cache hit trend',
      'chart.legend.input': 'Fresh input',
      'chart.legend.cacheRead': 'Cache hits',
      'chart.legend.output': 'Output',
      'chart.empty': 'Not enough data to draw a chart',
      'chart.points': 'days',
      'sessions.hidden': 'Per-session details are hidden (enable showSessions in the plugin config)',
      'section.byProject': 'By project',
      'section.byOrigin': 'By origin',
      'section.accounts': 'Account usage',
      'column.project': 'Project directory',
      'column.origin': 'Origin',
      'column.account': 'Account',
      'column.firstSeen': 'First seen',
      'origin.main': 'Main',
      'origin.subagent': 'Subagent',
      'origin.workflow': 'Workflow',
      'account.current': 'Signed in',
      'account.none': 'Signed out',
      'account.unknown': 'Unknown (history has no account info)',
      'account.currentNoName': 'Current account',
      'account.otherAccount': 'Other account ({id})',
      'account.balance': 'Balance',
      'account.usagePage': 'Official usage',
      'account.topUp': 'Top up',
      'account.note': 'Session logs carry no account attribution, so history from before a switch cannot be reassigned; only usage after the switch is separated here.',
      'failed.title': 'Failed requests',
      'failed.count': 'Failures',
      'failed.billable': 'Billed failures',
      'failed.note': 'Adapters currently report all-zero usage on the failure path, so failed requests usually contribute only a count, no tokens. If an upstream starts reporting, usage appears here automatically.',
      'failed.tokens': 'Failed tokens',
      // Star / update-check UI removed: this is a locally customised build with
      // no connection to the upstream GitHub repository.
      'dialog.ok': 'OK',
      'refresh.label': 'Auto refresh',
      'refresh.off': 'Off',
      'refresh.10s': '10s',
      'refresh.30s': '30s',
      'refresh.60s': '1 min',
      'refresh.5m': '5 min',
      'column.model': 'Model',
      'column.provider': 'Provider',
      'column.providerKind': 'Provider type',
      'providerKind.apikey': 'Official API Key',
      'providerKind.balance': 'Balance',
      'providerKind.unknown': 'Other',
      'column.date': 'Date',
      'column.session': 'Session',
      'column.lastUsed': 'Last used',
      'empty': 'No model calls recorded yet. Send a message and come back.',
      'loading': 'Loading…',
      'scan.title': 'Scanning past sessions',
      'scan.hint': 'First install backfills your existing session logs. This can take a moment.',
      'scan.progress': 'Scanned',
      'scan.done': 'Backfill complete',
      'error': 'Could not read usage',
      'retry': 'Retry',
      'refresh': 'Refresh',
      'refreshing': 'Refreshing…',
      'updatedAt': 'Updated',
      'storePath': 'Data file',
      'scanned': 'Sessions scanned',
      'noTitle': '(untitled session)',
      'integrityWarn': 'Self-check failed: counts disagree with the dedupe log. Restart DSH to rebuild.',
      'widget.title': 'Usage',
      'widget.live': 'Live',
      'widget.todayTokens': 'Tokens today',
      'widget.todayCost': 'Cost today',
      'widget.calls': 'calls',
      'widget.balance': 'Balance',
      'widget.quota': 'Plan',
      'widget.subscription': 'In plan',
      'widget.noPlan': 'No plan',
      'widget.error': 'Query failed',
      'widget.unpriced': 'Unpriced',
      'widget.settings': 'Floating widget settings',
      'widget.sites': 'Providers shown',
      'widget.currency': 'Currency',
      'widget.cny': 'CNY',
      'widget.usd': 'USD',
      'widget.auto': 'Avoid content',
      'widget.autoHint': 'Reserve space instead of covering the page',
      'widget.reset': 'Reset position',
      'widget.empty': 'No providers to show yet',
      'widget.emptyHint': 'Add a balance or plan in Model access first',
      'widget.noUsageToday': 'No usage today',
      'widget.noUsageTodayHint': 'Once you use a model, today\'s cost per provider shows up here',
      'widget.updated': 'Updated',
      'widget.detail': 'Details',
      'widget.refresh': 'Refresh balance',
      'widget.collapse': 'Collapse',
      'widget.expand': 'Expand',
      'widget.closeSettings': 'Close settings',
      'widget.hide': 'Hide widget',
      'widget.hideHint': 'Reopen it from the "Widget" button in the stats page header',
      'widget.hideTip': 'Hide the floating widget',
      'widget.showTip': 'Show the floating widget',
      'widget.on': 'Widget ✓',
      'widget.off': 'Widget ✕',

      'widget.left': 'left',
      'widget.scope': 'Scope',
      'widget.scopeSelected': 'Selected',
      'widget.scopeAll': 'All',
      'widget.quotaMain': 'Main window',
      'widget.dragHint': 'Drag the header to move; double-click to restore auto-avoid',
      'widget.noSitesHint': 'Check a provider to show it',
      'widget.loading': 'Loading…',
      'widget.offline': 'Offline',
      'widget.pinned': 'Pinned',
      'widget.unpin': 'Restore auto-avoid',
      'widget.todayShort': 'Today',
      'widget.openPanel': 'Open stats',
    }

    //#endregion

    //#region 样式

    /**
     * 页面样式。容器、表格、数值都继承宿主主题 token，因此亮/暗色、
     * 字号偏好都能自动跟随；只有图标是固定配色。
     */
    const STYLE_TEXT = `
/* 分类色：亮色模式用中饱和度，保证相邻色可区分且在白底上不刺眼；
   暗色模式整体提亮，避免低亮度色在深底上糊成一团。 */
.tu-root {
  --tu-c1: #3b7dd8;
  --tu-c2: #18a45f;
  --tu-c3: #e08a2a;
  --tu-c4: #d94a5a;
  --tu-c5: #8358c9;
  --tu-c6: #2aa5b0;
  --tu-c7: #8a7f64;
}
/* 热力图色阶：5 档，用 DSH 标志蓝（#4D6BFE）的同源色阶。

   为什么不用 brand-primary：它在 DSH 里是**前景反差色**——
   浅色主题下是接近纯黑的深色、深色主题下接近纯白。拿它做色阶，
   浅色下会变成一片灰黑、深浅难分，这正是之前「配色怪」的根源。
   分类/色阶必须用固定色值，不能用会随主题反转的语义 token。 */
.tu-root,
.tu-modal-backdrop,
.tu-toasts {
  /* 蓝色阶：与 DSH 标志蓝 #4D6BFE 同源。
     空格子取极淡的灰（不是淡蓝）——淡蓝会让人误以为「有一点数据」。 */
  --tu-heat-0: #f0f1f4;
  --tu-heat-1: #d6defb;
  --tu-heat-2: #a8b8f8;
  --tu-heat-3: #7b92f5;
  --tu-heat-4: #4d6bfe;
}

/* 分类色在深色下另取一套。
   选择器不只限定 .tu-root：弹窗与通知挂在 document.body 下，
   虽然它们当前只用语义 token，但放宽选择器可避免以后加分类色时踩坑。

   深色标记是 body[data-ds-dark-theme]（DSH 用
   document.body.toggleAttribute('data-ds-dark-theme', dark) 设置），
   不是 data-theme="dark"。早先写成后者，导致这一整块从未生效：
   深色下用的还是浅色的分类色与热力色阶，热力图才会显示成一片白方块。 */
body[data-ds-dark-theme] .tu-root,
body[data-ds-dark-theme] .tu-modal-backdrop,
body[data-ds-dark-theme] .tu-toasts,
[data-theme='dark'] .tu-root,
[data-theme='dark'] .tu-modal-backdrop,
[data-theme='dark'] .tu-toasts {
  --tu-c1: #66aaf0;
  --tu-c2: #47cf8c;
  --tu-c3: #f2b053;
  --tu-c4: #f0778a;
  --tu-c5: #ab8bef;
  --tu-c6: #52d0d9;
  --tu-c7: #b6ab8e;
  /* 深色。三条原则：
     ① 空格子几乎等于底色 —— 156 个格子同时出现时，稍亮一点就是
        一片视觉噪音（之前比底色略亮一档就踩了这个坑）
     ② 有数据的档位单调递增，跨度拉开，让人一眼分出「多/少」
     ③ 最高档不取纯 #4D6BFE —— 它在暗底上偏闷，用略提亮的版本 */
  --tu-heat-0: #171a20;
  --tu-heat-1: #1f2a47;
  --tu-heat-2: #2b3d70;
  --tu-heat-3: #3a55a8;
  --tu-heat-4: #5c7cff;
}
.tu-root {
  height: 100%;
  overflow-y: auto;
  padding: 28px 32px 48px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  box-sizing: border-box;
}
.tu-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 20px;
}
.tu-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  letter-spacing: 0.01em;
}
.tu-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}
.tu-button {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 13px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}
.tu-button:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l2);
}
.tu-button:disabled { opacity: 0.55; cursor: default; }
.tu-refresh {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-refresh-label {
  white-space: nowrap;
}
.tu-select {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 5px 9px;
  font-size: 12.5px;
  cursor: pointer;
}
.tu-select:hover {
  border-color: var(--dsw-alias-border-l2);
}
.tu-tabs {
  display: inline-flex;
  padding: 3px;
  gap: 2px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  margin-bottom: 20px;
}
.tu-tab {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-radius: 6px;
  padding: 5px 14px;
  font-size: 13px;
  cursor: pointer;
}
.tu-tab[data-active='true'] {
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px rgb(0 0 0 / 12%);
}
.tu-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
  gap: 10px;
  margin-bottom: 26px;
}
.tu-card {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 11px;
  padding: 13px 15px;
}
.tu-card-label {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin-bottom: 6px;
  white-space: nowrap;
}
.tu-card-value {
  font-size: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
  word-break: break-all;
}
.tu-card[data-accent='true'] .tu-card-value {
  color: var(--dsw-alias-brand-primary);
}
.tu-section { margin-bottom: 26px; }
.tu-section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  margin: 0 0 9px;
}
.tu-table-wrap {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1);
}
.tu-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.tu-table th {
  text-align: right;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  padding: 9px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  white-space: nowrap;
  font-size: 12px;
}
.tu-table th:first-child, .tu-table td:first-child { text-align: left; }
.tu-table td {
  text-align: right;
  padding: 9px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tu-table tr:last-child td { border-bottom: 0; }
.tu-table tbody tr:hover td { background: var(--dsw-alias-bg-layer-2); }
.tu-table td.tu-cell-main {
  text-align: left;
  font-variant-numeric: normal;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 文本列（模型名等）不靠右：数字列才需要右对齐+等宽数字。 */
.tu-table td.tu-cell-left {
  text-align: left;
  font-variant-numeric: normal;
}
/* 表头里的口径说明图标：不抢眼，但鼠标停上去有完整解释。 */
.tu-th-info {
  margin-left: 4px;
  font-size: 0.82em;
  opacity: 0.5;
  cursor: help;
}
/* 供应商身份色点：与悬浮窗用同一套哈希色相，扫一眼就能对上是谁。 */
.tu-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-right: 6px;
  vertical-align: middle;
  flex: none;
}
/* 主列里「圆点 + 名字」要一行排开，否则点会掉到下一行。 */
.tu-cell-main .tu-dot { vertical-align: 1px; }
.tu-cell-main-text { display: inline-block; overflow: hidden; text-overflow: ellipsis; max-width: 280px; vertical-align: bottom; }
.tu-muted { color: var(--dsw-alias-label-secondary); }
.tu-note {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 18px;
  line-height: 1.7;
  display: flex;
  justify-content: flex-end;
}
.tu-note code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 5px;
  padding: 1px 5px;
}
.tu-scan {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 12px 15px;
  margin-bottom: 16px;
}
.tu-scan-head {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 10px;
}
.tu-scan-title {
  font-size: 13px;
  font-weight: 600;
}
.tu-scan-hint {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 2px;
  line-height: 1.6;
}
.tu-scan-bar {
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}
.tu-scan-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  transition: width 200ms ease;
}
/* 总数未知时用循环动画表示进行中，不假装有确定进度 */
.tu-scan-fill[data-indeterminate='true'] {
  width: 35%;
  animation: tu-scan-slide 1.1s ease-in-out infinite;
}
@keyframes tu-scan-slide {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(320%); }
}
.tu-scan-meta {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 7px;
  font-variant-numeric: tabular-nums;
}
.tu-spinner {
  width: 13px;
  height: 13px;
  flex: none;
  margin-top: 2px;
  border-radius: 50%;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-brand-primary);
  animation: tu-spin 720ms linear infinite;
}
@keyframes tu-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .tu-spinner { animation: none; }
  .tu-scan-fill[data-indeterminate='true'] { animation: none; width: 100%; }
}
.tu-balance {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.tu-balance-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.tu-balance-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
}
.tu-balance-subtitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin-bottom: 8px;
}
.tu-balance-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 12px;
}
.tu-balmeta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-balmeta-time { margin-left: auto; }
.tu-kindtag {
  font-size: 10.5px;
  font-weight: 500;
  border-radius: 999px;
  padding: 1px 8px;
  line-height: 15px;
  flex: none;
}
.tu-kindtag[data-kind='balance'] {
  color: var(--dsw-alias-state-success-primary);
  border: 1px solid var(--dsw-alias-state-success-primary);
}
.tu-kindtag[data-kind='quota'] {
  color: var(--dsw-alias-state-warn-primary);
  border: 1px solid var(--dsw-alias-state-warn-primary);
}
.tu-balprovider {
  font-size: 10.5px;
  color: var(--dsw-alias-brand-primary);
  border: 1px solid var(--dsw-alias-brand-primary);
  border-radius: 999px;
  padding: 0 7px;
  line-height: 15px;
}
.tu-balnoplan {
  color: var(--dsw-alias-label-secondary);
  font-style: italic;
}

/* 配额窗口（Kimi / GLM 的 Coding Plan） */
.tu-quotas {
  display: flex;
  flex-direction: column;
  gap: 9px;
  margin-bottom: 10px;
}
.tu-quota { display: flex; flex-direction: column; gap: 5px; }
.tu-quota-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
}
.tu-quota-label {
  color: var(--dsw-alias-label-secondary);
  font-weight: 600;
}
.tu-quota-pct {
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}
.tu-quota-bar {
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}
.tu-quota-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 200ms ease;
}
/* 用绿/黄/红三色表达「充裕 / 吃紧 / 将尽」。
   之前 ok 档用 brand-primary，在亮色主题下是黑色——既不表意也不好看。 */
.tu-quota-fill[data-level='ok'] { background: var(--dsw-alias-state-success-primary); }
.tu-quota-fill[data-level='warn'] { background: var(--dsw-alias-state-warn-primary); }
.tu-quota-fill[data-level='danger'] { background: var(--dsw-alias-state-error-primary); }
.tu-quota-reset {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

/* —— 订阅额度页（OpenCode Go）—— */
.tu-quota-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 18px 20px 32px;
}
.tu-quota-headbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.tu-quota-title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  color: var(--dsw-alias-label-primary);
}
.tu-quota-sub {
  margin-top: 4px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.tu-quota-toolbar {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}
.tu-quota-plan {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.tu-quota-plan .tu-select { min-width: 170px; }
.tu-quota-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.tu-quota-notice,
.tu-quota-warn {
  padding: 8px 11px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
}
.tu-quota-notice {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.tu-quota-warn {
  background: color-mix(in oklab, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.tu-quota-grid {
  display: grid;
  /* 固定两列：三列时表头和「51% · 20.6 点」会被挤到换行。
     窄屏退成一列。 */
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}
@media (max-width: 760px) {
  .tu-quota-grid { grid-template-columns: 1fr; }
}
.tu-qcard {
  display: flex;
  /* 三个窗口排成两列时，最后一张（本月）横跨整行，避免右下留空。 */
  grid-column: auto;
  flex-direction: column;
  gap: 10px;
  padding: 14px 15px 12px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.tu-qcard-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.tu-qcard-title {
  font-size: 13px;
  font-weight: 650;
  color: var(--dsw-alias-label-primary);
}
.tu-qcard-reset {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-qcard-main {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
}
.tu-qcard-pct {
  font-size: 30px;
  line-height: 1;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}
.tu-qcard-side {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 3px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.tu-qcard-rate { color: var(--dsw-alias-label-primary); }
.tu-qbar {
  height: 6px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}
.tu-qbar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 240ms ease;
}
.tu-qbar-fill[data-level='ok'] { background: var(--dsw-alias-state-success-primary); }
.tu-qbar-fill[data-level='warn'] { background: var(--dsw-alias-state-warn-primary); }
.tu-qbar-fill[data-level='danger'] { background: var(--dsw-alias-state-error-primary); }
.tu-qcard:last-child:nth-child(odd) { grid-column: 1 / -1; }
.tu-qtable {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.tu-qtable th {
  padding: 4px 6px;
  text-align: right;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.tu-qtable th:first-child,
.tu-qtable td:first-child { text-align: left; }
.tu-qtable td {
  padding: 5px 6px;
  text-align: right;
  color: var(--dsw-alias-label-primary);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.tu-qtable tr:last-child td { border-bottom: 0; }
.tu-qtable-model {
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-qtable-dim { color: var(--dsw-alias-label-secondary); }
.tu-qempty {
  padding: 10px 0;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-qnote {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}

/* 单模型额度换算 */
.tu-qcap {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 15px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.tu-qcap-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.tu-qcap-title {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
  color: var(--dsw-alias-label-primary);
}
.tu-qcap-sub {
  margin-top: 3px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.tu-qcap-select { min-width: 200px; }
.tu-qcap-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-qcap-note {
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.tu-qcap-mixed { font-weight: 650; }


.tu-serviceinfo {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: -4px 0 12px;
  font-size: 11.5px;
}
.tu-captag {
  border-radius: 999px;
  padding: 1px 8px;
  line-height: 16px;
  font-size: 11px;
}
.tu-captag-ok {
  color: var(--dsw-alias-state-success-primary);
  border: 1px solid var(--dsw-alias-state-success-primary);
}
.tu-captag-no {
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l2);
}
.tu-servicehint { color: var(--dsw-alias-label-secondary); }
.tu-balnoplan-note {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-balerror {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--dsw-alias-state-error-primary);
}
.tu-balance-discovered,
.tu-balform {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 13px 15px;
}
.tu-baldiscover {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 0;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.tu-baldiscover:first-of-type { border-top: none; }
.tu-baldiscover-name {
  font-size: 12.5px;
  font-weight: 600;
}
.tu-balform-fields {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 10px 0 12px;
}
.tu-sheet {
  /* 之前 920x760 对「模型参数」这种信息量偏挤：左右两栏各自要塞下
     列表与多个字段。放大到 1120x880 后每栏宽裕些，纵向也不再频繁滚动。 */
  width: min(1120px, 96vw);
  max-height: min(92vh, 880px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 16px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 24px 70px -18px rgb(0 0 0 / 55%);
  overflow: hidden;
}
.tu-sheet-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 22px 28px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  flex: none;
}
.tu-sheet-headings { min-width: 0; }
.tu-sheet-title { font-size: 15px; font-weight: 600; margin: 0 0 5px; }
.tu-sheet-sub {
  font-size: 12px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  max-width: 600px;
}
.tu-sheet-body {
  padding: 22px 28px 10px;
  overflow-y: auto;
  flex: 1 1 auto;
  min-height: 0;
  scrollbar-width: thin;
}
.tu-sheet-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 15px 28px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  flex: none;
}
.tu-sheet-foot-note {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-sheet-foot-actions { display: flex; gap: 8px; flex: none; }

/* 行/列：连接信息一次排开，不再切碎成两个分组 */
.tu-row {
  display: flex;
  gap: 12px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}
.tu-col { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 0 1 200px; }
.tu-col-wide { flex: 1 1 260px; }
.tu-col-grow { flex: 2 1 320px; }
.tu-req {
  color: var(--dsw-alias-state-error-primary);
  margin-left: 2px;
  font-weight: 600;
}
.tu-flabel {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}

/* 输入 */
.tu-input {
  appearance: none;
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px;
  /* 用 layer-2 而不是 base：base 在深色下是最暗的底色（950），
     放在弹窗（overlay=700）里会显得像被挖空的洞。
     layer-2 在深色下是 850、浅色下仍是白，两种主题都协调。 */
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.4;
  padding: 8px 11px;
  transition: border-color 130ms ease, box-shadow 130ms ease;
}
.tu-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: 0.6; }
.tu-input:focus {
  outline: none;
  border-color: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
}
.tu-input:disabled {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  opacity: 0.55;
  cursor: not-allowed;
}
.tu-input-xs { padding: 5px 8px; font-size: 12px; border-radius: 6px; }
.tu-select {
  appearance: none;
  background-image: linear-gradient(45deg, transparent 50%, currentColor 50%),
    linear-gradient(135deg, currentColor 50%, transparent 50%);
  background-position: calc(100% - 16px) 52%, calc(100% - 11px) 52%;
  background-size: 5px 5px, 5px 5px;
  background-repeat: no-repeat;
  padding-right: 30px;
  cursor: pointer;
}

.tu-readonly {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  padding: 8px 11px;
  font-family: var(--dsw-alias-font-mono, monospace);
}
.tu-readonly-dot {
  width: 6px; height: 6px; border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
  flex: none;
}
.tu-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0 0 18px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  padding: 9px 12px;
}
.tu-note-icon { flex: none; opacity: 0.85; }

/* 模型区 */
.tu-sec { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 16px; }
.tu-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 11px;
  flex-wrap: wrap;
}
.tu-sec-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
}
.tu-sec-actions { display: flex; gap: 8px; align-items: center; }
.tu-sec-hint { margin: 9px 0 14px; }
.tu-count {
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-brand-primary);
  border: 1px solid var(--dsw-alias-brand-primary);
  border-radius: 999px;
  padding: 0 7px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}
.tu-search { width: 200px; padding: 6px 10px; font-size: 12px; border-radius: 7px; }

/* 模型：左列表 + 右详情 */
.tu-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr);
  gap: 16px;
  min-height: 340px;
  max-height: 440px;
}
.tu-list-pane,
.tu-detail-pane {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  min-width: 0;
  overflow: hidden;
}
.tu-mlist {
  flex: 1 1 auto;
  overflow-y: auto;
  min-height: 0;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  scrollbar-width: thin;
}
.tu-mlist-row {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12.5px;
  cursor: pointer;
  min-width: 0;
  border: 1px solid transparent;
  transition: background 110ms ease, border-color 110ms ease;
}
.tu-mlist-row:hover { background: var(--dsw-alias-bg-layer-2); }
.tu-mlist-row[data-picked='true'] {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent);
}
.tu-mlist-row[data-active='true'] {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, transparent);
}
.tu-mlist-id {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--dsw-alias-font-mono, monospace);
  font-size: 12px;
}
/* 模型别名：ID 之后的次要文字 */
.tu-mlist-alias {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
}
/* 右侧容量数值：上下文 · 输出上限。等宽字体对齐，一眼可比 */
.tu-mlist-cap {
  flex: none;
  font-family: var(--dsw-alias-font-mono, monospace);
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  letter-spacing: 0.01em;
}
.tu-detail-order {
  display: flex;
  gap: 2px;
  margin-left: auto;
  margin-right: 4px;
}
.tu-mlist-tag {
  flex: none;
  font-size: 10px;
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  padding: 0 6px;
  line-height: 15px;
}
.tu-mlist-foot {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  flex: none;
}
.tu-mlist-foot .tu-input { font-size: 12px; padding: 6px 9px; }
.tu-mlist-foot .tu-btn-ghost { padding: 6px 11px; font-size: 14px; line-height: 1; }

/* 详情面板 */
.tu-detail {
  padding: 16px 18px;
  overflow-y: auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 18px;
  scrollbar-width: thin;
}
.tu-detail-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 9px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.tu-detail-id {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--dsw-alias-font-mono, monospace);
  font-size: 12.5px;
  font-weight: 600;
}
.tu-dfield { display: flex; flex-direction: column; gap: 7px; }
.tu-dfield-label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.tu-dfield-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  opacity: 0.85;
}
.tu-input-sm { padding: 6px 9px; font-size: 12px; border-radius: 7px; }

/* 分段选择器：预设值一眼可选，比只给输入框好用 */
.tu-segmented { display: flex; gap: 4px; flex-wrap: wrap; }
.tu-seg {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11.5px;
  line-height: 1;
  padding: 5px 9px;
  border-radius: 7px;
  cursor: pointer;
  transition: all 110ms ease;
  font-variant-numeric: tabular-nums;
}
.tu-seg:hover { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-primary); }
.tu-seg[data-active='true'] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
  font-weight: 600;
}
.tu-levels {
  display: flex;
  gap: 5px;
  flex-wrap: wrap;
}
.tu-level {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 7px;
  padding: 5px 9px;
  font-size: 11.5px;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
  transition: all 110ms ease;
}
.tu-level:hover { border-color: var(--dsw-alias-border-l2); }
/* 目录推荐的档位加一层淡背景，与「手动加的」区分开 */
.tu-level[data-rec='true']:not([data-on='true']) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, transparent);
}
.tu-wire {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: 8px;
  align-items: flex-start;
}
.tu-wire-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}
.tu-wire-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
}
.tu-wire-level {
  min-width: 56px;
  color: var(--dsw-alias-label-secondary);
}
.tu-wire-arrow { color: var(--dsw-alias-label-secondary); }
.tu-wire-row .tu-input { width: 130px; }
.tu-level-toggle {
  appearance: none;
  border: 1px dashed var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  padding: 4px 9px;
  border-radius: 7px;
  cursor: pointer;
  transition: border-color 120ms ease, color 120ms ease;
}
.tu-level-toggle:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.tu-level[data-on='true'] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
}
.tu-checks { display: flex; gap: 14px; flex-wrap: wrap; }
.tu-checkrow {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  cursor: pointer;
}

/* 空状态：给出下一步，而不是干瞪眼 */
.tu-empty-block {
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 11px;
  padding: 26px 20px;
  text-align: center;
  display: flex;
  flex-direction: column;
  gap: 7px;
  align-items: center;
}
.tu-empty-title { font-size: 12.5px; }
.tu-empty-hint {
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
  max-width: 420px;
}
.tu-empty-action { display: flex; gap: 8px; margin-top: 6px; width: min(360px, 100%); }
.tu-center { text-align: center; margin: 16px auto; }
.tu-empty-inline {
  border: none;
  border-radius: 0;
  padding: 28px 18px;
  flex: 1 1 auto;
  justify-content: center;
}

.tu-checkbox {
  appearance: none;
  width: 14px; height: 14px;
  flex: none;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-2);
  cursor: pointer;
  position: relative;
  transition: background 110ms ease, border-color 110ms ease;
}
.tu-checkbox:checked {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.tu-checkbox:checked::after {
  content: '';
  position: absolute;
  left: 4px; top: 1px;
  width: 4px; height: 8px;
  border: solid var(--dsw-alias-bg-base);
  border-width: 0 2px 2px 0;
  transform: rotate(45deg);
}
.tu-checkbox:disabled { opacity: 0.4; cursor: not-allowed; }

/* 按钮 */
.tu-btn {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1;
  padding: 9px 15px;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
  white-space: nowrap;
}
.tu-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.tu-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.tu-btn-primary {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
  font-weight: 600;
}
.tu-btn-primary:hover:not(:disabled) { filter: brightness(1.08); }
.tu-btn-ghost {
  background: transparent;
  border-color: var(--dsw-alias-border-l1);
  padding: 6px 11px;
  font-size: 11.5px;
}
.tu-chip {
  flex: none;
  font-size: 11px;
  line-height: 18px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}
.tu-chip[data-tone='brand'] {
  color: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.tu-balance-set {
  appearance: none;
  border: 1px dashed var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.tu-balance-set:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}

@media (max-width: 780px) {
  .tu-col, .tu-col-wide, .tu-col-grow { flex: 1 1 100%; }
  .tu-search { width: 100%; }
  .tu-split { grid-template-columns: minmax(0, 1fr); max-height: none; }
  .tu-list-pane { max-height: 240px; }
}

/* 顶层视图切换：与工具栏同排，做成分段控件而不是下划线标签——
   下划线标签适合页面内的内容分区，工具栏里用分段控件更协调 */
.tu-viewtabs {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  flex: none;
}
.tu-viewtab {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1;
  padding: 7px 13px;
  border-radius: 7px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
  white-space: nowrap;
}
.tu-viewtab:hover { color: var(--dsw-alias-label-primary); }
.tu-viewtab[data-active='true'] {
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px var(--dsw-alias-border-l2);
}
.tu-page { display: flex; flex-direction: column; gap: 18px; }
.tu-page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.tu-page-title { font-size: 15px; font-weight: 600; margin: 0 0 4px; }
.tu-page-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); margin: 0; }
.tu-page-actions { display: flex; gap: 8px; flex: none; }
.tu-page-grouphead {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin-bottom: 9px;
}
/* 分组说明：解释这一组是什么口径，避免「余额」与「限额」混为一谈 */
.tu-group-hint {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
  opacity: 0.75;
}
.tu-suplist { display: flex; flex-direction: column; gap: 10px; }
.tu-supcard {
  /* 三栏网格：信息 | 余额/配额 | 操作。
     之前用 flex + flex-wrap，窄屏时余额块会被按钮挤到重叠，
     网格显式声明列宽与换行规则更可控。 */
  display: grid;
  grid-template-columns: minmax(180px, 1.1fr) minmax(220px, 1.4fr) auto;
  align-items: center;
  gap: 16px 20px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 14px 17px;
  transition: border-color 140ms ease;
}
.tu-supcard:hover { border-color: var(--dsw-alias-border-l2); }
.tu-supcard-discovered { border-style: dashed; }

.tu-supcard-main { min-width: 0; }
.tu-supcard-name {
  font-size: 13.5px;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}
/* 模型清单弹窗 */
/* 右下角通知：与 our-free-model 插件同一位置与观感，
   保证同一界面里的通知风格一致 */
.tu-toasts {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 1200;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: min(380px, calc(100vw - 36px));
  font-family: inherit;
  pointer-events: none;
}
.tu-toast {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 12px 14px 12px 16px;
  border-radius: 13px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 94%, transparent);
  backdrop-filter: blur(14px) saturate(150%);
  -webkit-backdrop-filter: blur(14px) saturate(150%);
  box-shadow: 0 14px 40px var(--dsw-alias-shadow-l2, rgb(0 0 0 / 26%));
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  animation: tu-toast-rise 0.32s cubic-bezier(0.16, 1, 0.3, 1);
  overflow: hidden;
  pointer-events: auto;
}
/* 左侧色条表达级别：红=用尽、黄=将尽、绿=恢复 */
.tu-toast::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--dsw-alias-state-warn-primary);
}
.tu-toast[data-level='error']::before { background: var(--dsw-alias-state-error-primary); }
.tu-toast[data-level='ok']::before { background: var(--dsw-alias-state-success-primary); }
.tu-toast-title {
  font-weight: 600;
  font-size: 12.5px;
  padding-right: 18px;
}
.tu-toast-body {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
}
.tu-toast-close {
  position: absolute;
  top: 8px;
  right: 8px;
  appearance: none;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 5px;
  border-radius: 5px;
}
.tu-toast-close:hover { background: var(--dsw-alias-bg-layer-2); }
@keyframes tu-toast-rise {
  from { opacity: 0; transform: translateY(10px) scale(0.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .tu-toast { animation: none; }
}

/* 模型列表的状态灯：绿点=已配置，空心点=只勾选未配置，无灯=未勾选 */
.tu-mlist-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  margin-left: 2px;
}
.tu-mlist-dot[data-state='ready'] { background: var(--dsw-alias-state-success-primary); }
.tu-mlist-dot[data-state='picked'] {
  background: transparent;
  border: 1px solid var(--dsw-alias-border-l3);
}
/* 「端点报告了容量」的一键采用按钮 */
.tu-autofill {
  appearance: none;
  align-self: flex-start;
  border: 1px dashed var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11px;
  padding: 3px 9px;
  border-radius: 6px;
  cursor: pointer;
  transition: border-color 120ms ease, color 120ms ease;
}
.tu-autofill:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
/* 未勾选模型的详情提示 */
.tu-detail-warn {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent);
  border-radius: 7px;
  padding: 7px 10px;
}

.tu-sheet-narrow { width: min(560px, 100%); }
.tu-models-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tu-model-item {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 10px 12px;
}
.tu-model-item-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tu-model-item-id {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--dsw-alias-font-mono, monospace);
  font-size: 12.5px;
  font-weight: 600;
}
.tu-btn-xs { padding: 3px 8px; font-size: 10.5px; }
.tu-model-item-alias {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 3px;
}
.tu-model-item-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 6px;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}

.tu-supcard-badge {
  font-size: 10.5px;
  font-weight: 400;
  color: var(--dsw-alias-label-secondary);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 999px;
  padding: 1px 7px;
}
/* 可点的模型数徽标：hover 时给出可交互的暗示 */
.tu-supcard-badge-btn {
  appearance: none;
  background: transparent;
  font-family: inherit;
  cursor: pointer;
  transition: border-color 120ms ease, color 120ms ease;
}
.tu-supcard-badge-btn:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.tu-supcard-url {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  margin-top: 3px;
}

/* 中栏：余额或配额 */
.tu-supcard-value { min-width: 0; }
.tu-supcard-money {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}
.tu-supcard-money-label { font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
/* 余额可点：提示可切换货币，与统计页的金额卡片行为一致 */
.tu-supcard-money-click {
  cursor: pointer;
  border-radius: 8px;
  padding: 4px 8px;
  margin: -4px -8px;
  transition: background 130ms ease;
}
.tu-supcard-money-click:hover {
  background: var(--dsw-alias-bg-layer-2);
}
.tu-supcard-money-click:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.tu-supcard-money-value {
  font-size: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-state-success-primary);
}
.tu-supcard-quotas {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* 右栏：操作按钮，始终同一行 */
.tu-supcard-actions {
  display: flex;
  gap: 6px;
  flex: none;
  justify-content: flex-end;
}

/* 状态说明横跨整行 */
.tu-supcard-note {
  grid-column: 1 / -1;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  padding-top: 2px;
}
.tu-supcard-note-error { color: var(--dsw-alias-state-error-primary); }

@media (max-width: 900px) {
  .tu-supcard {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .tu-supcard-value { grid-column: 1 / -1; }
  .tu-supcard-money { align-items: flex-start; }
}

.tu-notice {
  border-radius: 9px;
  padding: 9px 13px;
  font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l1);
}
.tu-notice[data-kind='ok'] {
  color: var(--dsw-alias-state-success-primary);
  border-color: var(--dsw-alias-state-success-primary);
}
.tu-notice[data-kind='error'] {
  color: var(--dsw-alias-state-error-primary);
  border-color: var(--dsw-alias-state-error-primary);
}
/* 宽弹窗：模型勾选与设置需要并排 */
.tu-modal-wide { max-width: 920px; width: min(920px, 94vw); }
.tu-aliaslist {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 14px;
  max-height: 320px;
  overflow-y: auto;
}
.tu-aliasrow {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.tu-aliasraw {
  min-width: 110px;
  font-family: var(--dsw-alias-font-mono, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-aliasarrow { color: var(--dsw-alias-label-secondary); }
/* 路由显示名：路由名 → 输入框 → 来源徽标（手动 / DSH / 路由名） */
.tu-aliaslist .tu-priceinput {
  flex: 1 1 auto;
  min-width: 0;
  /* 输入框别撑满整行：右侧要留出徽标位置，宽屏下也不至于拉伸成长条 */
  max-width: 320px;
}
.tu-aliasbadge {
  flex: none;
  margin-left: auto;
  font-size: 10px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}
.tu-aliasbadge[data-source='manual'] {
  color: var(--dsw-alias-brand-primary);
  border-color: currentColor;
}
/* —— 预算进度 ——
   给「花了多少」一个参照系。与 Coding Plan 额度条同一套视觉语言，
   用户不必学第二套理解方式。 */
.tu-budget {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
}
.tu-budget-bar {
  height: 4px;
  border-radius: 2px;
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}
.tu-budget-fill {
  height: 100%;
  border-radius: 2px;
  background: var(--dsw-alias-state-success-primary);
  transition: width 200ms ease, background 200ms ease;
}
.tu-budget[data-level='warn'] .tu-budget-fill { background: var(--dsw-alias-state-warn-primary); }
.tu-budget[data-level='over'] .tu-budget-fill { background: var(--dsw-alias-state-error-primary); }
.tu-budget-text {
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--dsw-alias-label-secondary);
}
/* 金额单独一行，避免被 nowrap + 省略号截掉 */
.tu-budget-amount {
  font-variant-numeric: tabular-nums;
  opacity: 0.9;
}
.tu-budget[data-level='warn'] .tu-budget-text { color: var(--dsw-alias-state-warn-primary); }
.tu-budget[data-level='over'] .tu-budget-text { color: var(--dsw-alias-state-error-primary); }
/* 热力图：竖排。标题 → 网格（含月份）→ 图例 → 三个数字。
   放在右侧栏（环形图下方），宽度约 500px，10~26 周刚好铺满。 */
.tu-heat {
  margin-top: 18px;
  /* 下方留白：明细视图紧贴热力图时，两块内容会糊在一起分不清 */
  margin-bottom: 26px;
  padding: 16px 18px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.tu-heat-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 14px;
  flex-wrap: wrap;
}
.tu-heat-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  align-items: center;
}
/* 月份与格子共用同一套列宽，标签自然对齐到对应周 */
.tu-heat-months,
.tu-heat-grid {
  display: grid;
  /* 列宽用 1fr 均分容器宽度；配合格子的 aspect-ratio: 1，
     格子始终是正方形并铺满整行——这是「热力图永远填满卡片」的关键。 */
  grid-template-columns: repeat(var(--tu-heat-weeks, 53), minmax(0, 1fr));
  gap: 3px;
  width: 100%;
  max-width: var(--tu-heat-maxw, 100%);
  margin: 0 auto;
}
.tu-heat-grid {
  grid-auto-flow: column;
  grid-template-rows: repeat(7, auto);
}
.tu-heat-month {
  font-size: 9.5px;
  line-height: 1;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  /* 1fr 列可能在标签多的月份被压窄，允许溢出到右侧空白而不是撑列 */
  overflow: visible;
  min-width: 0;
}
/* 三个关键数字：横排一行，紧跟图例 */
.tu-heat-summary {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: 1fr;
  gap: 0;
  /* 与热力图拉开距离，不要紧贴 */
  margin-top: 16px;
  /* 独立面板：淡背景 + 圆角，读成一块整体而不是「一排浮着的数字」 */
  padding: 14px 16px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
}
.tu-heat-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: flex-start;
  min-width: 0;
  padding: 0 16px;
}
.tu-heat-stat:first-child { padding-left: 0; }
.tu-heat-stat:last-child { padding-right: 0; }
.tu-heat-stat-value {
  font-size: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
  line-height: 1.15;
}
.tu-heat-stat-label {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
/* 预算项的告警色：超过阈值转黄、超支转红 */
.tu-heat-stat-value[data-level='warn'] { color: var(--dsw-alias-state-warn-primary); }
.tu-heat-stat-value[data-level='over'] { color: var(--dsw-alias-state-error-primary); }
.tu-heat-stat-hint {
  font-size: 10px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.tu-heat-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.tu-heat-sub {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-heat-cell {
  appearance: none;
  /* 宽度由 grid 的 1fr 决定，aspect-ratio 保证正方形；
     不再写死 13px，否则在宽卡片里格子会缩成一小撮。 */
  width: 100%;
  aspect-ratio: 1;
  padding: 0;
  border: none;
  border-radius: 2px;
  cursor: pointer;
  background: var(--dsw-alias-bg-layer-2);
  transition: transform 90ms ease;
}
.tu-heat-cell:hover { transform: scale(1.25); }
/* 空格子：几乎融进底色，只留极淡的轮廓让人看出「这天没数据」 */
.tu-heat-cell[data-level='0'] {
  background: var(--tu-heat-0);
  box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l1);
}
.tu-heat-cell[data-level='1'] { background: var(--tu-heat-1); }
.tu-heat-cell[data-level='2'] { background: var(--tu-heat-2); }
.tu-heat-cell[data-level='3'] { background: var(--tu-heat-3); }
.tu-heat-cell[data-level='4'] { background: var(--tu-heat-4); }
.tu-heat-cell[data-active='true'] {
  outline: 2px solid var(--dsw-alias-label-primary);
  outline-offset: 1px;
}
.tu-heat-foot {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 10px;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-heat-dot {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  background: var(--dsw-alias-bg-layer-2);
}
.tu-heat-dot[data-level='0'] { background: var(--tu-heat-0); }
.tu-heat-dot[data-level='1'] { background: var(--tu-heat-1); }
.tu-heat-dot[data-level='2'] { background: var(--tu-heat-2); }
.tu-heat-dot[data-level='3'] { background: var(--tu-heat-3); }
.tu-heat-dot[data-level='4'] { background: var(--tu-heat-4); }
.tu-heat-hint { margin-left: 6px; opacity: 0.75; }

.tu-budget-section {
  margin-top: 18px;
  padding: 16px 18px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.tu-budget-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.tu-budget-h3 {
  margin: 0 0 4px;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.tu-budget-fields {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 320px;
}
.tu-budget-fields .tu-input { margin-bottom: 4px; }
.tu-budget-group-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
}
.tu-budget-group-card {
  padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
}
.tu-budget-group-top {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.tu-budget-name { flex: 1 1 auto; }
.tu-budget-group-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.tu-budget-group-row .tu-flabel { min-width: auto; }
.tu-budget-models {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
  max-height: 130px;
  overflow-y: auto;
}
.tu-budget-model {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 7px;
  font-size: 11.5px;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
.tu-budget-model[data-on='true'] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
}

.tu-budget-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
}
.tu-budget-group {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 11.5px;
}
.tu-budget-group-name {
  flex: none;
  min-width: 76px;
  color: var(--dsw-alias-label-secondary);
}
.tu-budget-group .tu-budget { flex: 1 1 auto; margin-top: 0; }

.tu-card-cost {
  cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
}
.tu-card-cost:hover {
  border-color: var(--dsw-alias-brand-primary);
}
.tu-card-cost:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
/* 顶部工具栏：页签 + 未定价模型 + 价目表操作同排。
   常驻显示（不再只在有未定价模型时出现），否则页签会跟着消失。 */
.tu-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.tu-toolbar-spacer { flex: 1 1 auto; }
.tu-toolbar-actions {
  display: flex;
  gap: 8px;
  flex: none;
  margin-left: auto;
}
/* 工具栏里的未定价条不再自带边框与背景，改由工具栏统一承载 */
.tu-toolbar .tu-unpriced {
  border: none;
  background: transparent;
  padding: 0;
  margin: 0;
  flex: 1 1 auto;
  min-width: 0;
}

.tu-unpriced {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  padding: 10px 14px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
}
.tu-unpriced-label {
  color: var(--dsw-alias-label-secondary);
  font-weight: 600;
}
.tu-unpriced-item {
  border: 1px dashed var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 3px 9px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}
.tu-unpriced-item:hover {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.tu-unpriced-refresh { margin-left: auto; }
/* ── 定价入口（折叠） ──
   未定价 / 通用价 / 已补价三组默认收成一个按钮，展开后在浮层里列全清单。
   常驻 chip 在模型多时会折成两三行，把页签和指标卡一起往下挤。 */
.tu-toolbar .tu-pricing {
  position: relative;
  margin-left: auto;
  flex: none;
}
.tu-pricing-toggle {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12.5px;
  font-family: inherit;
  cursor: pointer;
}
.tu-pricing-toggle:hover {
  border-color: var(--dsw-alias-border-l2);
}
/* 有未定价模型：文字与边框转成警告色，提示「金额偏低」 */
.tu-pricing-toggle[data-warn='true'] {
  border-color: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-state-warn-primary);
}
.tu-pricing-toggle[data-open='true'] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.tu-price-panel {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 6;
  width: min(560px, calc(100vw - 48px));
  max-height: 320px;
  overflow-y: auto;
  padding: 10px 12px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 11px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 10px 28px rgb(0 0 0 / 26%);
  text-align: left;
}
.tu-price-panel-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tu-price-panel-head .tu-dropclear {
  margin-left: auto;
}
.tu-price-panel-title {
  font-size: 12.5px;
  font-weight: 650;
}
.tu-price-panel-hint {
  margin: 4px 0 8px;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.tu-price-group + .tu-price-group { margin-top: 10px; }
.tu-price-group-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 6px;
}
.tu-price-group-label {
  font-size: 12px;
  font-weight: 650;
}
.tu-price-group[data-kind='unpriced'] .tu-price-group-label {
  color: var(--dsw-alias-state-warn-primary);
}
.tu-price-group-hint {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
}
.tu-price-group-items {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tu-peak-modes { display: flex; gap: 6px; margin: 2px 0 10px; }
.tu-peak-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.tu-peak-days { display: flex; gap: 3px; }
.tu-peak-day {
  min-width: 24px;
  padding: 3px 0;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
  font-family: inherit;
  cursor: pointer;
}
.tu-peak-day[data-on='true'] {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.tu-peak-range { display: flex; align-items: center; gap: 4px; }
.tu-peak-time { width: 92px; }
.tu-peak-allday { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tu-peak-dash { color: var(--dsw-alias-label-secondary); }
.tu-peak-check {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.tu-peak-remove {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-size: 16px;
  line-height: 1;
  padding: 0 4px;
  cursor: pointer;
}
.tu-peak-remove:hover { color: var(--dsw-alias-state-error-primary); }
.tu-peak-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 2px 0 10px; }
.tu-peak-day-all { padding: 3px 6px; }
.tu-peak-preview {
  margin: 0 0 10px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.tu-peak-preview-text { margin: 0; color: var(--dsw-alias-label-primary); }
.tu-peak-preview-warn { margin: 4px 0 0; color: var(--dsw-alias-state-warn-primary); }
.tu-priceform {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 14px;
}
.tu-pricefield {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.tu-priceinput {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 6px 9px;
  font-size: 13px;
  font-family: inherit;
  font-variant-numeric: tabular-nums;
  width: 130px;
}
.tu-daterange {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-datefield {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tu-dateinput {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 4px 8px;
  font-size: 12.5px;
  font-family: inherit;
}
.tu-daterange-meta {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}
.tu-pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-pager-info {
  font-variant-numeric: tabular-nums;
  min-width: 90px;
  text-align: center;
}
.tu-empty {
  padding: 40px 20px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
  border: 1px dashed var(--dsw-alias-border-l1);
  border-radius: 11px;
}
.tu-headtools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: none;
}
.tu-filterbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 18px;
}
.tu-filterbar .tu-tabs {
  margin-bottom: 0;
}
.tu-dropdown {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-dropbtn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12.5px;
  cursor: pointer;
  min-width: 130px;
  max-width: 240px;
}
.tu-dropbtn:hover {
  border-color: var(--dsw-alias-border-l2);
}
.tu-dropbtn[data-open='true'] {
  border-color: var(--dsw-alias-brand-primary);
}
.tu-dropbtn-text {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.tu-caret {
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
  flex: none;
}
.tu-dropmenu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 5;
  min-width: 220px;
  max-height: 300px;
  overflow-y: auto;
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 9px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 8px 24px rgb(0 0 0 / 26%);
}
.tu-dropitem {
  appearance: none;
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  align-items: center;
  gap: 6px;
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-dropitem:hover {
  background: var(--dsw-alias-bg-layer-2);
}
.tu-dropitem[data-checked='true'] {
  color: var(--dsw-alias-brand-primary);
}
.tu-check {
  color: var(--dsw-alias-brand-primary);
  font-size: 11px;
  text-align: center;
}
/* ── 两级筛选下拉（供应商 → 该供应商的模型） ──
   平铺的模型名列表在同名模型挂多家时只能显示一条，用户既看不出有几家，
   也选不到具体渠道；这里按供应商分组，组头可一键全选。 */
.tu-dropmenu-tree {
  min-width: 300px;
  max-width: 380px;
  /* 两级列表比单列长（组头 + 组内行），给到能一次看全 6 组 9 行的空间 */
  max-height: 440px;
  padding: 6px;
}
.tu-dropmenu-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tu-dropmenu-head .tu-dropitem {
  flex: 1 1 auto;
}
.tu-dropclear {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 11.5px;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
  flex: none;
}
.tu-dropclear:hover {
  color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-bg-layer-2);
}
.tu-dropmenu-hint {
  padding: 2px 8px 6px;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
}
.tu-dropgroup {
  border-top: 1px solid var(--dsw-alias-border-l1);
  margin-top: 4px;
  padding-top: 4px;
}
.tu-dropgroup-head {
  appearance: none;
  display: grid;
  grid-template-columns: 16px 9px minmax(0, 1fr) auto;
  align-items: center;
  gap: 6px;
  width: 100%;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  border-radius: 6px;
  padding: 6px 8px;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.tu-dropgroup-head:hover {
  background: var(--dsw-alias-bg-layer-2);
}
.tu-dropgroup-head[data-state='some'] {
  color: var(--dsw-alias-brand-primary);
}
.tu-dropgroup-head .tu-dot {
  margin-right: 0;
  vertical-align: middle;
}
.tu-dropgroup-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-dropgroup-count {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
/* 组内模型行：缩进 + 右侧用量，一眼看清「这个模型用了多少」 */
.tu-dropitem-sub {
  grid-template-columns: 16px minmax(0, 1fr) auto;
  padding-left: 30px;
  font-weight: 450;
}
.tu-dropitem-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-dropitem-tokens {
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-dropitem-tokens[data-unused='true'] {
  opacity: 0.65;
}
.tu-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 42%);
  padding: 24px;
}
.tu-modal {
  width: min(420px, 100%);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-overlay);
  padding: 18px 20px 16px;
  box-shadow: 0 18px 60px -14px rgb(0 0 0 / 45%);
}
.tu-modal-title {
  font-size: 14px;
  font-weight: 600;
  margin-bottom: 8px;
}
/* 弹窗里的就地错误（补价保存失败等）：早先这类错误被塞进别的组件状态，
   页面上完全没有反馈，表现成「点了保存没反应」。 */
.tu-modal-error {
  margin: 0 0 10px;
  padding: 6px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 11.5px;
  line-height: 1.55;
  word-break: break-word;
}
.tu-modal-body {
  font-size: 13px;
  line-height: 1.7;
  color: var(--dsw-alias-label-secondary);
  margin-bottom: 16px;
  overflow-wrap: anywhere;
}
.tu-modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.tu-button-primary {
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-brand-primary);
}
.tu-account {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
  padding: 11px 15px;
  margin-bottom: 18px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 13px;
}
.tu-account-label {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.tu-account-name {
  font-weight: 600;
}
.tu-account-balance {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-link {
  color: var(--dsw-alias-brand-primary);
  text-decoration: none;
  font-size: 12.5px;
}
.tu-link:hover {
  text-decoration: underline;
}
.tu-failed {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 12px;
  padding: 10px 15px;
  margin-bottom: 18px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-failed-note {
  flex: 1 1 100%;
  font-size: 11.5px;
  line-height: 1.6;
  opacity: 0.85;
}
.tu-hint {
  margin: 7px 2px 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--dsw-alias-label-secondary);
}
.tu-section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 9px;
  /* 固定标题行高度：左列有模式切换按钮（更高），右列只有标题；
     不锁高度两列卡片顶部会错开。 */
  min-height: 26px;
}
/* 图表与饼图都撑满各自单元格，配合网格的等高拉伸实现上下对齐 */
.tu-grid-2 > .tu-section {
  display: flex;
  flex-direction: column;
  margin-bottom: 0;
}
.tu-grid-2 .tu-chart,
.tu-grid-2 .tu-pie {
  flex: 1 1 auto;
}
.tu-section-head .tu-section-title {
  margin-bottom: 0;
}
.tu-tabs-sm {
  margin-bottom: 0;
  padding: 2px;
}
.tu-tabs-sm .tu-tab {
  padding: 3px 10px;
  font-size: 12px;
}
.tu-tabs-wrap {
  flex-wrap: wrap;
}
.tu-chart-canvas {
  position: relative;
}
.tu-chart-tip {
  position: absolute;
  top: 6px;
  /* 不用 translateX(-50%)：贴近图表左右边缘时提示框会被推出容器。
     改由 JS 按位置比例计算偏移，并留出最小边距。 */
  max-width: 220px;
  pointer-events: none;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 12px;
  line-height: 1.5;
  white-space: nowrap;
  box-shadow: 0 4px 14px rgb(0 0 0 / 22%);
  z-index: 2;
}
.tu-chart-tip-label {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.tu-chart-tip-value {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.tu-chart-tip-multi {
  max-width: 220px;
  white-space: normal;
}
.tu-chart-tip-row {
  display: grid;
  grid-template-columns: 9px minmax(0, 1fr) auto;
  align-items: center;
  gap: 7px;
  font-variant-numeric: tabular-nums;
}
.tu-chart-tip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-chart-tip-num {
  font-weight: 600;
}
.tu-chart-tip-sub {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.tu-pie {
  /* 用 Grid 而不是 flex-wrap：显式两列，容器再窄也不会换行成上下堆叠，
     图例始终在圆环右侧。flex-basis 会被内容与宿主全局样式左右，Grid 不会。 */
  display: grid;
  align-content: center;
  grid-template-columns: 116px minmax(0, 1fr);
  /* 图例可滚动时，顶部对齐比垂直居中更稳——居中会让滚动区上下都留白 */
  align-items: start;
  gap: 16px;
  /* 兜底：无论图例多长，容器都不超过这个高度 */
  max-height: 190px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 14px;
  min-width: 0;
}
/* 容器确实放不下两列时才退化为上下排布（罕见，例如极窄的可视区域） */
@media (max-width: 380px) {
  .tu-pie {
    grid-template-columns: minmax(0, 1fr);
    justify-items: center;
  }
}
.tu-pie-figure {
  position: relative;
  flex: 0 0 116px;
  width: 116px;
  height: 116px;
}
.tu-pie-svg {
  display: block;
  width: 116px;
  height: 116px;
}
.tu-pie-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  text-align: center;
}
.tu-pie-total {
  font-size: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}
.tu-pie-total-label {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 1px;
}
.tu-pie-legend {
  list-style: none;
  margin: 0;
  padding: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  /* 模型多时图例会撑高卡片并顶出容器。给它自己的滚动区，
     而不是让整个卡片跟着变高——卡片高度由圆环决定。 */
  max-height: 150px;
  overflow-y: auto;
  overscroll-behavior: contain;
  /* 滚动条不挤占内容宽度；Firefox 与 WebKit 各写一条 */
  scrollbar-width: thin;
  scrollbar-gutter: stable;
}
.tu-pie-legend::-webkit-scrollbar {
  width: 6px;
}
.tu-pie-legend::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l2);
  border-radius: 999px;
}
.tu-pie-legend::-webkit-scrollbar-track {
  background: transparent;
}
.tu-pie-legend-item {
  display: grid;
  grid-template-columns: 9px minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  transition: opacity 120ms ease;
}
.tu-pie-legend-item[data-dim='true'] {
  opacity: 0.45;
}
.tu-pie-legend-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 图例在窄容器里换行成单列，而不是挤成一团 */

.tu-pie-legend-pct {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-pie-legend-value {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  min-width: 54px;
  text-align: right;
}
.tu-chart {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 12px 14px 8px;
}
.tu-chart-svg {
  display: block;
  width: 100%;
  height: 160px;
}
.tu-chart-axis {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 6px;
  font-variant-numeric: tabular-nums;
}
/* 刻度标签：DOM 叠加在 canvas 内（svg 被横向拉伸，里面的文字会变形）。
   字号小于轴标签，避免喧宾夺主。 */
.tu-tick {
  position: absolute;
  font-size: 10px;
  line-height: 1;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  white-space: nowrap;
}
.tu-tick-y {
  left: 6px;
  transform: translateY(-50%);
  opacity: 0.85;
}
.tu-tick-x {
  bottom: 6px;
  transform: translateX(-50%);
}
.tu-year-select {
  margin-left: 10px;
  font-size: 12px;
  padding: 5px 8px;
}
.tu-chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 8px;
}
.tu-chart-legend span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tu-dot {
  width: 9px;
  height: 9px;
  border-radius: 2px;
  display: inline-block;
  flex: none;
}
.tu-dot-input { background: var(--dsw-alias-brand-primary); }
.tu-dot-cache { background: var(--dsw-alias-state-success-primary); }
.tu-dot-output { background: var(--dsw-alias-state-warn-primary); }
.tu-chart-empty {
  border: 1px dashed var(--dsw-alias-border-l1);
  border-radius: 11px;
  padding: 28px 16px;
  text-align: center;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-grid-2 {
  display: grid;
  /* 主图占大头（趋势曲线需要横向空间），饼图占固定偏窄一列。
     显式比例比 auto-fit 更可预测：饼图那列不会被压到放不下图例。 */
  grid-template-columns: minmax(0, 1.55fr) minmax(260px, 1fr);
  gap: 14px;
  /* 等高拉伸：两列卡片上下边缘对齐，看起来是一个整体而不是两块拼图。
     早先用 align-items: start，两张卡片各自高度不同、底部参差不齐。 */
  align-items: stretch;
}
@media (max-width: 760px) {
  .tu-grid-2 {
    grid-template-columns: minmax(0, 1fr);
  }
}
.tu-card[data-rate='true'] .tu-card-value {
  color: var(--dsw-alias-state-success-primary);
}
.tu-warn {
  margin-top: 14px;
  padding: 10px 14px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-state-warn-primary);
  font-size: 12.5px;
}
.tu-error {
  padding: 14px 16px;
  border-radius: 11px;
  border: 1px solid var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
/* ═══ 悬浮用量窗 ═══
   挂在 shell.overlay 上，跨页面常驻。位置由组件算好后写 right / bottom，
   所以这里的定位只负责「在 overlay 坐标系里绝对定位」。 */
/* 桌面端窗口顶部那条标题栏是 -webkit-app-region: drag：落在它里面的指针
   事件会被系统拿去拖窗口，React 收不到 pointerdown。卡片显式声明 no-drag，
   即使与拖拽带重叠也保持可交互。 */
.tu-float,
.tu-float * {
  -webkit-app-region: no-drag;
}
.tu-float {
  position: absolute;
  z-index: 30;
  font-family: inherit;
  color: var(--dsw-alias-label-primary);
  pointer-events: auto;
}
.tu-float[data-mode='card'] {
  width: var(--tu-float-w, 300px);
}
.tu-float[data-mode='pill'] {
  width: auto;
}
.tu-float[data-dragging='true'] {
  transition: none;
}
.tu-float[data-dragging='true'] .tu-float-pill {
  cursor: grabbing;
}
.tu-float-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 15px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 16px 40px rgb(0 0 0 / 18%);
  backdrop-filter: blur(16px) saturate(1.2);
  -webkit-backdrop-filter: blur(16px) saturate(1.2);
  overflow: hidden;
}
body[data-ds-dark-theme] .tu-float-card,
[data-theme='dark'] .tu-float-card {
  box-shadow: 0 18px 44px rgb(0 0 0 / 46%);
}
.tu-float-head {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 9px 10px 8px 12px;
  cursor: grab;
  user-select: none;
  touch-action: none;
}
.tu-float-head:active {
  cursor: grabbing;
}
.tu-float-pulse {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent);
  animation: tu-float-breathe 3.2s ease-in-out infinite;
}
@keyframes tu-float-breathe {
  0%, 100% {
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 16%, transparent);
  }
  50% {
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--dsw-alias-state-success-primary) 5%, transparent);
  }
}
.tu-float-title {
  font-size: 12.5px;
  font-weight: 650;
  letter-spacing: 0.01em;
}
.tu-float-live {
  font-size: 10px;
  color: var(--dsw-alias-label-secondary);
  opacity: 0.8;
}
.tu-float-actions {
  margin-left: auto;
  display: flex;
  gap: 1px;
}
.tu-float-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  width: 25px;
  height: 25px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  cursor: pointer;
  font: inherit;
  font-size: 13px;
  line-height: 1;
}
.tu-float-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.tu-float-btn[data-busy='true'] {
  animation: tu-float-spin 0.9s linear infinite;
}
@keyframes tu-float-spin {
  to { transform: rotate(360deg); }
}
.tu-float-hero {
  display: grid;
  grid-template-columns: 1fr 1fr;
  padding: 3px 0 12px;
}
.tu-float-stat {
  padding: 0 12px;
  min-width: 0;
}
.tu-float-stat + .tu-float-stat {
  border-left: 1px solid var(--dsw-alias-border-l1);
}
.tu-float-label {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
  letter-spacing: 0.02em;
}
.tu-float-value {
  margin-top: 3px;
  font-size: 22px;
  line-height: 1.1;
  font-weight: 650;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tu-float-value[data-size='small'] {
  font-size: 18px;
}
.tu-float-value .tu-float-unit {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin-left: 1px;
}
.tu-float-value .tu-float-cur {
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin-right: 1px;
}
.tu-float-sub {
  margin-top: 3px;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tu-float-rows {
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.tu-float-row {
  padding: 9px 12px 10px;
  cursor: pointer;
  transition: background 130ms ease;
}
.tu-float-row + .tu-float-row {
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.tu-float-row:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
/* ── 今日供应商花费：供应商 + 金额 ──
   行里只放两项文本，视觉全靠伪元素：
   · 左侧 3px 色条 = 供应商身份，色相由名字哈希决定（--tu-hue），每次一致；
   · 底部 3px 细条 = 该供应商占今日花费的比例（实色到 --tu-share，之后是淡轨道）。
   比「整行铺色带」干净：色带会在行中间切一刀，看起来像图表碎片。 */
.tu-float-rows[data-kind='today'] {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 5px 6px 7px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.tu-float-row[data-static='true'] {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 8px 10px;
  /* 不要行间硬分割线：圆角 + 间距已经能区分，细线会把小卡片切碎 */
  border-top: 0;
  border-radius: 8px;
  cursor: default;
}
.tu-float-row[data-static='true'] + .tu-float-row[data-static='true'] {
  border-top: 0;
}
.tu-float-row[data-static='true']:hover {
  background-color: var(--dsw-alias-bg-layer-1);
}
.tu-float-row[data-static='true']::before {
  content: '';
  flex: none;
  width: 3px;
  height: 15px;
  border-radius: 2px;
  background: hsl(var(--tu-hue, 220) 62% 56%);
}
.tu-float-row[data-static='true']::after {
  content: '';
  position: absolute;
  left: 21px;
  right: 8px;
  bottom: 4px;
  height: 3px;
  border-radius: 3px;
  background: linear-gradient(
    to right,
    hsl(var(--tu-hue, 220) 62% 58% / 66%) var(--tu-share, 0%),
    hsl(var(--tu-hue, 220) 62% 58% / 10%) var(--tu-share, 0%)
  );
}
/* 未定价：没有金额，色条弱化、不画占比条，免得比已定价的还抢眼 */
.tu-float-row[data-dim='true']::before {
  background: var(--dsw-alias-label-secondary);
  opacity: 0.45;
}
.tu-float-row[data-dim='true']::after {
  display: none;
}
.tu-float-row[data-static='true'] .tu-float-name {
  flex: 1 1 auto;
  font-size: 12.5px;
  font-weight: 600;
}
.tu-float-row[data-static='true'] .tu-float-amount {
  font-size: 13px;
  font-weight: 650;
}
.tu-float-row[data-static='true'] .tu-float-amount[data-dim='true'] {
  font-size: 12px;
  font-weight: 550;
}
/* 用量列：夹在供应商名与金额之间。次要色 + 等宽数字，金额仍是视觉主角；
   名字过长时由名字列省略，用量与金额不参与收缩。 */
.tu-float-row[data-static='true'] .tu-float-tokens {
  flex: none;
  font-size: 11.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.tu-float-rowtop {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.tu-float-name {
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tu-float-tag {
  flex: none;
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  padding: 3px 5px;
  border-radius: 5px;
  letter-spacing: 0.02em;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-interactive-bg-hover);
  border: 1px solid var(--dsw-alias-border-l1);
}
.tu-float-tag[data-kind='balance'] {
  color: var(--dsw-alias-state-success-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent);
  border-color: transparent;
}
.tu-float-tag[data-kind='quota'] {
  color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);
  border-color: transparent;
}
.tu-float-amount {
  margin-left: auto;
  flex: none;
  font-size: 14px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.01em;
}
.tu-float-amount[data-dim='true'] {
  font-size: 12.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary);
}
.tu-float-amount[data-level='warn'] {
  color: var(--dsw-alias-state-warn-primary);
}
.tu-float-amount[data-level='error'] {
  color: var(--dsw-alias-state-error-primary);
}
.tu-float-rowsub {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--dsw-alias-label-secondary);
}
.tu-float-dot {
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.55;
  flex: none;
}
.tu-float-bar {
  margin-top: 6px;
  height: 3px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover);
  overflow: hidden;
}
.tu-float-barfill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary);
  transition: width 220ms ease;
}
.tu-float-barfill[data-level='warn'] {
  background: var(--dsw-alias-state-warn-primary);
}
.tu-float-barfill[data-level='danger'] {
  background: var(--dsw-alias-state-error-primary);
}
.tu-float-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px 8px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
}
.tu-float-link {
  margin-left: auto;
  color: var(--dsw-alias-brand-primary);
  text-decoration: none;
  font-weight: 550;
  cursor: pointer;
  background: transparent;
  border: 0;
  padding: 0;
  font-family: inherit;
  font-size: inherit;
}
.tu-float-link:hover {
  text-decoration: underline;
}
.tu-float-empty {
  padding: 14px 13px 15px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
}
.tu-float-empty strong {
  display: block;
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 2px;
}
.tu-float-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  /* 折叠态现在也支持拖动，光标与触屏行为要和展开态的标题栏一致 */
  cursor: grab;
  user-select: none;
  touch-action: none;
  padding: 7px 12px 7px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 12px 30px rgb(0 0 0 / 16%);
  backdrop-filter: blur(16px) saturate(1.2);
  -webkit-backdrop-filter: blur(16px) saturate(1.2);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: transform 130ms ease;
}
body[data-ds-dark-theme] .tu-float-pill,
[data-theme='dark'] .tu-float-pill {
  box-shadow: 0 14px 34px rgb(0 0 0 / 42%);
}
.tu-float-pill:hover {
  transform: translateY(-1px);
}
.tu-float-pill .tu-float-pulse {
  width: 6px;
  height: 6px;
}
.tu-float-pill b {
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.tu-float-pill .tu-float-pillsub {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.tu-float-pill .tu-float-pillsep {
  width: 1px;
  height: 11px;
  background: var(--dsw-alias-border-l1);
}
.tu-float-pill .tu-float-chev {
  color: var(--dsw-alias-label-secondary);
  font-size: 10px;
}
.tu-float-settings {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  width: 268px;
  max-height: min(60vh, 430px);
  overflow: auto;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: 0 16px 40px rgb(0 0 0 / 22%);
  backdrop-filter: blur(16px) saturate(1.2);
  -webkit-backdrop-filter: blur(16px) saturate(1.2);
  padding: 11px 12px 12px;
  font-size: 11.5px;
}
body[data-ds-dark-theme] .tu-float-settings,
[data-theme='dark'] .tu-float-settings {
  box-shadow: 0 18px 44px rgb(0 0 0 / 50%);
}
.tu-float-sethead {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 650;
  margin-bottom: 8px;
}
.tu-float-sethint {
  margin: -2px 0 8px;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.tu-float-setlabel {
  font-size: 10px;
  letter-spacing: 0.04em;
  color: var(--dsw-alias-label-secondary);
  margin: 10px 0 4px;
}
.tu-float-check {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 0;
  cursor: pointer;
}
.tu-float-check input {
  accent-color: var(--dsw-alias-brand-primary);
  width: 13px;
  height: 13px;
  margin: 0;
  flex: none;
}
.tu-float-check span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tu-float-check .tu-float-checkval {
  margin-left: auto;
  flex: none;
  color: var(--dsw-alias-label-secondary);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.tu-float-check[data-disabled='true'] {
  cursor: default;
  opacity: 0.45;
}
.tu-float-seg {
  display: flex;
  gap: 4px;
}
.tu-float-segbtn {
  appearance: none;
  flex: 1;
  min-width: 0;
  border: 1px solid var(--dsw-alias-border-l2);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  border-radius: 7px;
  font: inherit;
  font-size: 10.5px;
  padding: 5px 4px;
  cursor: pointer;
  white-space: nowrap;
}
.tu-float-segbtn:hover {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
}
.tu-float-segbtn[data-on='true'] {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-label-primary));
}
.tu-float-setrow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
}
.tu-float-setrow .tu-float-setlabel {
  margin: 0;
}
.tu-float-setrow .tu-float-btn {
  margin-left: auto;
  width: auto;
  padding: 0 7px;
  font-size: 10.5px;
}
.tu-float-skeleton {
  height: 11px;
  border-radius: 6px;
  background: var(--dsw-alias-interactive-bg-hover);
  margin: 6px 0;
  animation: tu-float-pulse 1.4s ease-in-out infinite;
}
.tu-float-skeleton[data-w='70'] { width: 70%; }
.tu-float-skeleton[data-w='50'] { width: 50%; }
@keyframes tu-float-pulse {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 0.9; }
}
.tu-float[data-overlap='true'] .tu-float-card {
  border-style: dashed;
}
@media (prefers-reduced-motion: reduce) {
  .tu-float-pulse,
  .tu-float-skeleton {
    animation: none;
  }
  .tu-float-card,
  .tu-float-settings,
  .tu-float-pill,
  .tu-float-barfill {
    transition: none;
  }
}

`

    //#endregion

    //#region 格式化

    /** 千分位 + 紧凑单位。统计页要能一眼读出量级。 */
    function formatNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '0'
      return Math.round(value).toLocaleString()
    }

    /** 大数用 1.2M / 34.5K 之类的紧凑写法。 */
    /**
     * 紧凑数值：K / M / B / T 四档。
     *
     * 为什么要 T：长期累积后总量会到万亿级，早先只到 B，5 万亿会显示成
     * `5000.0B` —— 位数多、读起来费劲，还可能把 Y 轴刻度挤在一起。
     *
     * 小数位按量级自适应并去掉无意义的尾零（530.0B -> 530B），
     * 保证刻度短、不浪费宽度。
     */
    /**
     * token 容量（上下文 / 输出上限）的紧凑写法：1.05M、393.2K。
     *
     * 与 formatCompact 分开：那个用于「用量」这类会到 B/T 的量级并且要丢
     * 尾零；这里表达的是「模型能力参数」，习惯上保留两位小数更精确
     * （131.1K 与 131K 对用户是不同信息）。缺失时显示「—」。
     */
    function formatTokens(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '—'
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
      if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`
      return String(n)
    }

    function formatCompact(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return '0'
      const abs = Math.abs(value)
      const trim = (text) => (text.includes('.') ? text.replace(/\.0+$/, '') : text)
      const scaled = (unit, suffix) => trim((value / unit).toFixed(abs / unit >= 100 ? 0 : 1)) + suffix
      if (abs >= 1e12) return scaled(1e12, 'T')
      if (abs >= 1e9) return scaled(1e9, 'B')
      if (abs >= 1e6) return scaled(1e6, 'M')
      if (abs >= 1e4) return scaled(1e3, 'K')
      return formatNumber(value)
    }

    /**
     * 明细表的一行 token 列：紧凑显示 + 精确值提示。
     *
     * 表格原本用千分位全量（1,381,495），列一多就是一排等长数字，量级反而
     * 看不出来；而顶部指标卡用的是 formatCompact（1.4M），两处口径还不一致。
     * 现在列里统一走紧凑写法（M / K），精确值放进 title，悬停仍能核对。
     */
    function tokenCells(counters) {
      const compact = (value) => formatCompact(Number(value) || 0)
      const exact = (value) => formatNumber(Number(value) || 0)
      return {
        value: {
          input: compact(counters?.inputTokens),
          output: compact(counters?.outputTokens),
          cacheRead: compact(counters?.cacheReadTokens),
          reasoning: compact(counters?.reasoningTokens),
          total: compact(counters?.totalTokens),
        },
        hint: {
          input: exact(counters?.inputTokens),
          output: exact(counters?.outputTokens),
          cacheRead: exact(counters?.cacheReadTokens),
          reasoning: exact(counters?.reasoningTokens),
          total: exact(counters?.totalTokens),
        },
      }
    }

    /** token 列 + 精确值提示，直接展开进行对象里。 */
    function tokenColumns(counters) {
      const tokens = tokenCells(counters)
      return { ...tokens.value, hints: tokens.hint }
    }
/**
 * 格式化金额。
 *
 * 平台返回的余额常是高精度小数字符串（如 `10.00000000000000000`），
 * 直接渲染会拖出一长串无意义的零。这里按数值大小取合理位数：
 *   - 0：显示 `0`
 *   - < 1：保留 4 位（小额余额需要精度，例如 $0.0082）
 *   - 其余：保留 2 位
 *
 * 接受字符串或数字；无法解析时原样返回，避免丢信息。
 */
/** "HH:MM" -> 当天分钟数；非法返回 undefined。 */
function clockMinutes(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return undefined
  return hours * 60 + minutes
}

/** 分钟数 -> "HH:MM"（按 24 小时取模）。 */
function clockText(minutes) {
  const wrapped = ((Math.round(minutes) % 1440) + 1440) % 1440
  const hours = String(Math.floor(wrapped / 60)).padStart(2, '0')
  const mins = String(wrapped % 60).padStart(2, '0')
  return `${hours}:${mins}`
}

/**
 * 把 "HH:MM" 时段转成 [start,end] 分钟段。
 * 跨零点拆成两段（22:00-02:00 -> [22:00,24:00] + [00:00,02:00]）；
 * 首尾相同（00:00-00:00）按「全天」处理，与 Host 的 isOffPeak 语义一致。
 */
function minuteSegments(startText, endText) {
  const start = clockMinutes(startText)
  const end = clockMinutes(endText)
  if (start === undefined || end === undefined) return undefined
  if (start === end) return [[0, 1440]]
  return start < end ? [[start, end]] : [[start, 1440], [0, end]]
}

/** 合并重叠或相邻的分钟区间。 */
function mergeMinuteRanges(ranges) {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0])
  const merged = []
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

/** 求 [0,1440) 内的补集。 */
function complementMinuteRanges(ranges) {
  const merged = mergeMinuteRanges(ranges)
  const out = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) out.push([cursor, start])
    cursor = Math.max(cursor, end)
  }
  if (cursor < 1440) out.push([cursor, 1440])
  return out.filter(([start, end]) => end > start)
}

/**
 * 编辑器行 -> Host 的 windows 结构。
 *
 * rows 描述「这些时段应用第二套价格」。当它描述的是**峰时**时，Host 只认
 * 谷时窗口，所以要先取补集再存 —— 否则语义正好反了。
 */
function peakWindowsFromRows(rows, mode) {
  const usable = (Array.isArray(rows) ? rows : []).filter((row) => row !== null && row !== undefined)
  const windows = []
  if (mode === "peak") {
    const perDay = new Map()
    for (let day = 1; day <= 7; day += 1) perDay.set(day, [])
    for (const row of usable) {
      const segments = row.allDay === true ? [[0, 1440]] : minuteSegments(row.start, row.end)
      if (segments === undefined) continue
      const days = Array.isArray(row.days) && row.days.length > 0 ? row.days : [1, 2, 3, 4, 5, 6, 7]
      for (const day of days) {
        if (!perDay.has(day)) continue
        perDay.get(day).push(...segments)
      }
    }
    const grouped = new Map()
    for (let day = 1; day <= 7; day += 1) {
      const key = JSON.stringify(complementMinuteRanges(perDay.get(day)))
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(day)
    }
    for (const [key, days] of grouped) {
      const ranges = JSON.parse(key)
      if (ranges.length === 0) continue
      const hours = ranges.map(([start, end]) => `${clockText(start)}-${clockText(end)}`)
      const entry = { hours_utc: hours.length === 1 ? hours[0] : hours }
      if (days.length !== 7) entry.weekdays = days
      windows.push(entry)
    }
    return windows
  }
  for (const row of usable) {
    const segments = row.allDay === true ? [[0, 1440]] : minuteSegments(row.start, row.end)
    if (segments === undefined) continue
    const hours = segments.map(([start, end]) => `${clockText(start)}-${clockText(end)}`)
    const days = (Array.isArray(row.days) ? row.days : [])
      .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
    const entry = { hours_utc: hours.length === 1 ? hours[0] : hours }
    if (days.length > 0 && days.length < 7) entry.weekdays = [...new Set(days)].sort((a, b) => a - b)
    windows.push(entry)
  }
  return windows
}

/**
 * 把编辑行按「星期集合」归并，供预览使用。
 *
 * 同一组星期上的多段时间合并成一条：
 *   周一~周五 09:00-12:00 + 周一~周五 14:00-18:00
 *   -> [{ days: [1,2,3,4,5], entries: [{start:'09:00',end:'12:00'}, {start:'14:00',end:'18:00'}] }]
 * days 为空表示每天（7 天），与 Host「不填 weekdays 即每天」一致。
 */
function groupPeakRows(rows) {
  const groups = new Map()
  const order = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || row === undefined) continue
    const picked = (Array.isArray(row.days) ? [...new Set(row.days)] : [])
      .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
      .sort((left, right) => left - right)
    const days = picked.length === 0 ? [1, 2, 3, 4, 5, 6, 7] : picked
    const key = days.join(',')
    if (!groups.has(key)) {
      groups.set(key, { days, entries: [] })
      order.push(key)
    }
    const group = groups.get(key)
    const entry = row.allDay === true
      ? { allDay: true }
      : { start: typeof row.start === 'string' ? row.start : '00:00', end: typeof row.end === 'string' ? row.end : '00:00' }
    const signature = entry.allDay === true ? 'all' : `${entry.start}-${entry.end}`
    if (!group.entries.some((item) => (item.allDay === true ? 'all' : `${item.start}-${item.end}`) === signature)) {
      group.entries.push(entry)
    }
  }
  return order.map((key) => groups.get(key))
}

/**
 * ISO 星期 -> 可读文字：周一~周五 / 周一、周三 / 每天。
 * 连续 3 天以上连写，两天仍逐个列出（两天连写反而更绕）。
 */
function describePeakDays(days, everyDayText, names) {
  const unique = (Array.isArray(days) ? [...new Set(days)] : [])
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
    .sort((left, right) => left - right)
  if (unique.length === 0 || unique.length === 7) return everyDayText
  const runs = []
  let begin = unique[0]
  let previous = unique[0]
  for (let index = 1; index <= unique.length; index += 1) {
    const day = unique[index]
    if (day === previous + 1) {
      previous = day
      continue
    }
    runs.push([begin, previous])
    begin = day
    previous = day
  }
  const label = (day) => names[day - 1] ?? String(day)
  return runs
    .map(([from, to]) => {
      if (from === to) return label(from)
      if (to - from >= 2) return `${label(from)}~${label(to)}`
      return `${label(from)}、${label(to)}`
    })
    .join('、')
}

/**
 * 峰谷配置的实时预览（纯函数，便于单测）。
 *
 * rows = 周一~周五 09:00-12:00 + 14:00-18:00、mode = 'peak' 时输出：
 *   预览：周一~周五 09:00-12:00、14:00-18:00 按峰时价；其余时间按谷时价
 * 同时给出警告：时段覆盖全部时间 / 起止相同会按全天算。
 */
function peakSchedulePreview(rows, mode, t) {
  const groups = groupPeakRows(rows)
  const names = t('cost.weekdayNamesLong').split(' ')
  const listSep = t('cost.peakListSep')
  const gap = t('cost.peakGap')
  const applyText = mode === 'peak' ? t('cost.peakApplyPeak') : t('cost.peakApplyOff')
  const restText = mode === 'peak' ? t('cost.peakRestOff') : t('cost.peakRestPeak')
  const parts = groups.map((group) => {
    const dayText = describePeakDays(group.days, t('cost.peakEveryDay'), names)
    const onlyAllDay = group.entries.length > 0
      && group.entries.every((entry) => entry.allDay === true)
    if (onlyAllDay) return `${dayText}${t('cost.peakAllDaySuffix')}`
    const timeText = group.entries
      .map((entry) => (entry.allDay === true ? t('cost.peakAllDay') : `${entry.start}-${entry.end}`))
      .join(listSep)
    return `${dayText} ${timeText}`
  })
  const text = parts.length === 0
    ? restText
    : `${t('cost.peakPreview')}${parts.join(gap)} ${applyText}${gap}${restText}`
  const allCovered = groups.some((group) => group.days.length === 7
    && group.entries.some((entry) => entry.allDay === true))
  const sameTime = groups.some((group) => group.entries.some((entry) => (
    entry.allDay !== true && entry.start === entry.end
  )))
  const warn = allCovered
    ? t('cost.peakWarnAllCovered')
    : (sameTime ? t('cost.peakWarnSameTime') : '')
  return { text, warn }
}

/**
 * 「+ 添加时段」的默认新行：沿用上一行的星期，时间紧接上一段结束（最多 3 小时）。
 * 于是「周一~周五 上午 + 下午」只需点两次按钮、改一次时间。
 */
function nextPeakRow(last) {
  const days = (Array.isArray(last?.days) ? [...new Set(last.days)] : [])
    .filter((day) => Number.isInteger(day) && day >= 1 && day <= 7)
    .sort((left, right) => left - right)
  const fallback = { days, start: '09:00', end: '12:00', allDay: false }
  if (last === null || last === undefined || last.allDay === true) return fallback
  const end = clockMinutes(last.end)
  if (end === undefined) return fallback
  const start = Math.min(end, 21 * 60)
  const finish = Math.min(start + 180, 23 * 60 + 59)
  return { days, start: clockText(start), end: clockText(finish), allDay: false }
}

/**
 * 切到「峰时」语义时的默认行。
 *
 * 没动过的默认行是「每天 00:30-08:30」，那是谷时折扣的常见写法；在峰时语义下
 * 它会把凌晨算成高峰，留着等于白填。用户通常想看的是工作日白天，于是换成
 * 国内常见的两段：09:00-12:00、14:00-18:00（午休不计入高峰）。
 * 用户改过任何一处就原样保留。
 */
function peakModeSuggestRows(rows) {
  const list = Array.isArray(rows) ? rows : []
  const untouched = list.length === 1
    && (Array.isArray(list[0]?.days) ? list[0].days.length : 0) === 0
    && list[0]?.allDay !== true
    && list[0]?.start === '00:30'
    && list[0]?.end === '08:30'
  if (!untouched) return list
  return [
    { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00', allDay: false },
    { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00', allDay: false },
  ]
}

/** 存档 -> 编辑器行（优先用 editorRows，老数据按 windows 反推）。 */
function peakRowsFromStored(offPeak) {
  const fallback = [{ days: [], start: '00:30', end: '08:30', allDay: false }]
  if (offPeak === undefined || offPeak === null) return fallback
  if (Array.isArray(offPeak.editorRows) && offPeak.editorRows.length > 0) {
    return offPeak.editorRows.map((row) => ({
      days: Array.isArray(row.days) ? row.days : [],
      start: typeof row.start === 'string' ? row.start : '00:00',
      end: typeof row.end === 'string' ? row.end : '00:00',
      allDay: row.allDay === true,
    }))
  }
  const windows = Array.isArray(offPeak.windows) ? offPeak.windows : []
  if (windows.length === 0) return fallback
  // 一个窗口可能带多段时间（工作日 09:00-12:00 + 14:00-18:00 取补集后就是三段），
  // 全部摊平成行；否则再次保存时只留下第一段，等于悄悄丢配置。
  const rows = []
  for (const window of windows) {
    if (window === null || typeof window !== 'object') continue
    const ranges = Array.isArray(window.hours_utc) ? window.hours_utc : [window.hours_utc]
    const days = Array.isArray(window.weekdays) ? window.weekdays : []
    for (const range of ranges) {
      const [start, end] = typeof range === 'string' ? range.split('-') : []
      if (typeof start !== 'string' || typeof end !== 'string') continue
      rows.push({ days: [...days], start, end, allDay: start === end })
    }
  }
  return rows.length > 0 ? rows : fallback
}

function formatMoneyText(value) {
  if (value === null || value === undefined || value === '') return '0'
  const n = Number(value)
  if (!Number.isFinite(n)) return String(value)
  if (n === 0) return '0'
  const abs = Math.abs(n)
  if (abs < 1) return n.toFixed(4)
  if (abs < 1000) return n.toFixed(2)
  // 大额也保留 2 位，但不加千分位（余额通常不会很大）
  return n.toFixed(2)
}

    function formatTime(timestamp, locale) {
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '—'
      try {
        return new Date(timestamp).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch {
        return new Date(timestamp).toISOString().slice(5, 16).replace('T', ' ')
      }
    }

    /**
     * 跟踪宿主当前语言 id。
     *
     * 初始值由 slot inject 传入（注册时读一次），之后通过
     * `ctx.locale.subscribe` 跟随变化——这样用户切语言时页面立刻重渲染。
     */
    function useLocaleId(initial) {
      const [id, setId] = useState(initial ?? 'zh')
      useEffect(() => {
        const subscribe = localeSubscribeRef.current
        if (typeof subscribe !== 'function') return undefined
        return subscribe(() => {
          const next = localeReaderRef.current?.()
          if (typeof next === 'string') setId(next)
        })
      }, [])
      return id
    }

    /** 路径只保留末两段，避免长目录撑破表格。 */
    function shortPath(path) {
      if (typeof path !== 'string' || path === '') return '—'
      const parts = path.split(/[/\\]/).filter(Boolean)
      if (parts.length <= 2) return path
      return `…/${parts.slice(-2).join('/')}`
    }

    /** 与 Host 同口径的命中率兜底（Host 未提供时使用）。 */
    function hitRateOf(counters) {
      if (counters === undefined || counters === null) return 0
      const read = counters.cacheReadTokens ?? 0
      const input = counters.inputTokens ?? 0
      const denominator = read + input
      return denominator > 0 ? read / denominator : 0
    }

    /** 计数器全为 0 时视为空。 */
    function isEmpty(counters) {
      return counters === undefined
        || counters === null
        || (counters.calls ?? 0) === 0 && (counters.totalTokens ?? 0) === 0
    }

    //#endregion

    //#region 数据

    /** 读取一次快照。失败时返回带 error 的对象，不抛出。 */
    async function readSummary() {
      const response = await fetch(SUMMARY_ROUTE, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    /**
     * 全局唯一的快照源（统计面板与悬浮窗共用）。
     *
     * 为什么必须共享：面板和悬浮窗原本各跑一份 useSummary、各自 30s 轮询，
     * 两份快照的生成时刻最多差一个刷新周期。而一次带缓存读取的请求就能进账
     * 上百万 token —— 用户会看到「面板 80.2M / 悬浮窗 79.4M」，以为统计算错
     * 了（实测反馈）。其实两边各自都算对，只是比的根本不是同一份数据。
     *
     * 现在只有一个轮询器 + 一组订阅者：同一时刻全界面渲染同一次读到的快照；
     * 面板打开时若快照已过期就顺手读一次，读数也立刻同步给悬浮窗。
     */
    const SUMMARY_STORE_KEY = '__dshTokenMetricsSummaryStore'
    /** 订阅时顺带读一次的冷却：重复挂载或严格模式不该连发请求。 */
    const SUBSCRIBE_READ_COOLDOWN_MS = 1_000
    /** 本次客户端代码加载的标识。热重载后不该复用旧模块闭包里的实例。 */
    const SUMMARY_STORE_EPOCH = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

    function createSummaryStore() {
      const listeners = new Set()
      /** listener -> 期望的轮询间隔；取最小非零值，谁想更勤就按谁。 */
      const intervals = new Map()
      let snapshot = { status: 'loading', data: undefined, error: undefined }
      let pending = null
      let timer
      let refreshing = false
      let lastLoadedAt = 0

      const emit = () => {
        for (const listener of [...listeners]) {
          try {
            listener(snapshot, { refreshing })
          } catch { /* 单个订阅者渲染失败不影响其它订阅者 */ }
        }
      }

      /** 读一次快照。并发调用共用同一个请求：面板与悬浮窗不会各读一遍。 */
      const read = () => {
        if (pending !== null) return pending
        pending = (async () => {
          try {
            const data = await readSummary()
            snapshot = { status: 'ready', data, error: undefined }
          } catch (error) {
            snapshot = {
              status: snapshot.data === undefined ? 'error' : 'ready',
              data: snapshot.data,
              error: error instanceof Error ? error.message : String(error),
            }
          } finally {
            lastLoadedAt = Date.now()
            pending = null
          }
          emit()
          return snapshot
        })()
        return pending
      }

      const clearTimer = () => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
      }

      /** 所有订阅者里最短的轮询间隔；没有非零值表示关掉自动刷新。 */
      const pollInterval = () => {
        let min
        for (const ms of intervals.values()) {
          if (!Number.isFinite(ms) || ms <= 0) continue
          min = min === undefined ? ms : Math.min(min, ms)
        }
        return min
      }

      const schedule = () => {
        clearTimer()
        const ms = pollInterval()
        if (ms === undefined) return
        // 页面隐藏时不空转；重新可见时 onVisibility 会立刻补一次。
        if (typeof document !== 'undefined' && document.hidden === true) return
        timer = setTimeout(async () => {
          await read()
          schedule()
        }, ms)
        timer?.unref?.()
      }

      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.hidden === false) {
          read().then(schedule)
        }
      }

      /**
       * 手动刷新：先让 Host 落盘再读，读数会通知所有订阅者；
       * 各页面特有的动作（查询余额 / 重读预算）由页面自己注册。
       */
      const refresh = async () => {
        if (refreshing === true) return
        refreshing = true
        emit()
        try {
          try {
            await fetch(FLUSH_ROUTE, {
              method: 'GET',
              headers: { accept: 'application/json' },
              credentials: 'same-origin',
              cache: 'no-store',
            })
          } catch {
            // 落盘失败不影响读取：内存里的数据已经是完整的。
          }
          // 先等掉在途的自动轮询再读：否则可能复用它那份「落盘之前」的结果，
          // 用户点了刷新却看到旧数字。
          if (pending !== null) {
            try {
              await pending
            } catch { /* 在途请求失败不影响这次读取 */ }
          }
          await read()
          for (const handler of MODULE_REFRESH_HANDLERS.current) {
            try {
              await handler()
            } catch { /* 单个页面处理器失败不影响统计刷新 */ }
          }
        } finally {
          refreshing = false
          emit()
        }
      }

      return {
        getSnapshot: () => snapshot,
        isRefreshing: () => refreshing,
        refresh,
        /** 这次代码加载的标识：热重载后不复用上一个模块实例持有的快照。 */
        epoch: SUMMARY_STORE_EPOCH,
        /** 彻底停表：清订阅、清定时器（热重载或插件卸载时调用）。 */
        stop() {
          clearTimer()
          listeners.clear()
          intervals.clear()
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibility)
          }
        },
        /**
         * 订阅快照，返回退订函数。
         *
         * 第一个订阅者启动轮询、最后一个离开时停表：面板关掉后悬浮窗还在，
         * 轮询继续；两者都卸载就彻底停掉，不残留定时器。
         */
        subscribe(listener, intervalMs) {
          listeners.add(listener)
          intervals.set(listener, intervalMs)
          if (listeners.size === 1 && typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', onVisibility)
          }
          // 快照缺失、或已经放了超过冷却时间（面板刚打开时最常见）就顺手
          // 读一次：面板进来即最新，悬浮窗也随之同步，两处数字不会错开。
          const stale = snapshot.data === undefined
            || Date.now() - lastLoadedAt > SUBSCRIBE_READ_COOLDOWN_MS
          if (stale) read().then(schedule)
          else schedule()
          return () => {
            listeners.delete(listener)
            intervals.delete(listener)
            if (listeners.size > 0) {
              schedule()
              return
            }
            clearTimer()
            if (typeof document !== 'undefined') {
              document.removeEventListener('visibilitychange', onVisibility)
            }
          }
        },
      }
    }

    /**
     * 进程内唯一实例。挂在 window 上是为了挡住「同一份 bundle 被加载两次」：
     * 那种情况下不该冒出第二个轮询器和第二份快照。带上本次加载的 epoch，
     * 真发生热重载时新建实例并停掉旧实例，避免沿用旧模块闭包里的
     * 刷新处理器（那会指向已卸载面板注册的回调）。
     */
    const summaryStore = (() => {
      if (typeof window !== 'undefined') {
        const existing = window[SUMMARY_STORE_KEY]
        if (existing !== undefined
          && existing.epoch === SUMMARY_STORE_EPOCH
          && typeof existing.subscribe === 'function') return existing
        const created = createSummaryStore()
        try {
          if (typeof existing?.stop === 'function') existing.stop()
          window[SUMMARY_STORE_KEY] = created
        } catch { /* window 不可写时退回模块局部实例 */ }
        return created
      }
      return createSummaryStore()
    })()

    /**
     * 快照订阅 hook。
     *
     * 统计面板与悬浮窗都走这里：不再各自持有 state + 定时器，两个视图永远
     * 渲染同一份快照，「今日总量」这类数字在两边必然一致。
     */
    function useSummary(intervalMs) {
      const [state, setState] = useState(() => summaryStore.getSnapshot())
      const [refreshing, setRefreshing] = useState(() => summaryStore.isRefreshing())

      useEffect(() => {
        const unsubscribe = summaryStore.subscribe((next, meta) => {
          setState(next)
          setRefreshing(meta.refreshing === true)
        }, intervalMs)
        // 订阅前可能刚好生成过快照：先对齐一次，避免首帧停在 loading。
        setState(summaryStore.getSnapshot())
        setRefreshing(summaryStore.isRefreshing())
        return unsubscribe
      }, [intervalMs])

      const refresh = useCallback(() => summaryStore.refresh(), [])

      return { ...state, refreshing, refresh }
    }

    //#endregion

    //#region 视图

    /** 一张指标卡。`suffix` 用于百分比，`rate` 给它一个强调色。 */
    /**
     * 指标卡。
     *
     * `raw: true` 表示 value 已经是格式化好的文本（如 `245ms`），
     * 直接显示，不再过 formatCompact —— 否则字符串会被当成 0。
     */
    function MetricCard({ label, value, accent, rate, suffix, raw }) {
      const text = raw === true
        ? String(value)
        : suffix === undefined ? formatCompact(value) : `${value}${suffix}`
      return h('div', {
        className: 'tu-card',
        'data-accent': accent === true ? 'true' : 'false',
        'data-rate': rate === true ? 'true' : 'false',
      },
      h('div', { className: 'tu-card-label' }, label),
      h('div', {
        className: 'tu-card-value',
        title: raw === true ? undefined : formatNumber(value),
      }, text),
      )
    }

    //#region 图表
    //
    // 全部手写 SVG，不引第三方图表库：插件保持零依赖、无构建步骤，
    // 且颜色全部走主题 token，亮/暗色自动跟随。

    /** 图表通用尺寸。 */
    const CHART = { width: 720, height: 180, padTop: 12, padBottom: 26, padLeft: 46, padRight: 10 }

    /**
     * X 轴刻度下标：不超过 maxTicks 个、均匀分布、保证含首尾。
     *
     * 之前轴上只有首尾两个标签，「按小时」视图里等于没有时间参考。
     */
    /**
     * 把数据最大值抬成「好看」的刻度上限。
     *
     * 两个目的：
     *  ① 留白：直接拿 max 当轴顶，峰值会贴在最上沿，视觉上像被截断；
     *  ② 取整：把上限抬到 1/2/5 × 10^n 这类刻度，Y 轴数字好读
     *    （237.4M -> 250M）。
     *
     * 随数据自增长：没有任何固定常量，长期累积到百亿/万亿也一样工作，
     * 不会因为写死上限导致可视化失效。
     */
    function niceMax(rawMax) {
      if (!Number.isFinite(rawMax) || rawMax <= 0) return 1
      const padded = rawMax * 1.05
      const magnitude = 10 ** Math.floor(Math.log10(padded))
      const normalized = padded / magnitude
      const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10
      return step * magnitude
    }

    function xAxisTicks(count, maxTicks = 6) {
      if (count <= 1) return [0]
      const step = Math.ceil(count / maxTicks)
      const out = []
      for (let i = 0; i < count; i += step) out.push(i)
      if (out[out.length - 1] !== count - 1) out.push(count - 1)
      return out
    }

    /**
     * 图表刻度叠加层（DOM，不是 SVG 文本）。
     *
     * svg 用 preserveAspectRatio=none 横向拉满，SVG 里的 <text> 会跟着
     * 拉伸变形，所以轴标签一律用绝对定位的 DOM 叠在 canvas 上。
     * 坐标按 viewBox 比例换算：x% = x/720、y% = y/180。
     */
    function ChartTicks({ count, labelOf, max, formatValue }) {
      const innerW = CHART.width - CHART.padLeft - CHART.padRight
      const innerH = CHART.height - CHART.padTop - CHART.padBottom
      const xPct = (index) => (CHART.padLeft
        + (count > 1 ? (index / (count - 1)) * innerW : 0)) / CHART.width * 100
      const yPct = (ratio) => (CHART.padTop + innerH * (1 - ratio)) / CHART.height * 100
      return [
        // 纵轴：顶/中/底三个数值，贴左
        ...[1, 0.5, 0].map((ratio) => h('span', {
          key: `y${ratio}`, className: 'tu-tick tu-tick-y',
          style: { top: `${yPct(ratio)}%` },
        }, formatValue(max * ratio))),
        // 横轴：按粒度取若干刻度，贴画布底部
        ...xAxisTicks(count).map((index) => h('span', {
          key: `x${index}`, className: 'tu-tick tu-tick-x',
          style: { left: `${xPct(index)}%` },
        }, labelOf(index))),
      ]
    }

    /** 把数据点映射成折线路径（尖角，用于需要精确对齐的场合）。 */
    function linePath(points) {
      if (points.length === 0) return ''
      return points
        .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
        .join(' ')
    }

    /**
     * 平滑曲线路径。
     *
     * 原本用直线段连接，折角明显、观感生硬。这里用 Catmull-Rom 转三次
     * 贝塞尔：控制点取相邻点的差分，得到的曲线**穿过每个数据点**（这点
     * 很重要——如果只是普通平滑，悬停定位会与曲线对不上）。
     *
     * 张力系数 1/6 是 Catmull-Rom 的标准取值；整体乘 0.65 让曲线更收敛，
     * 避免在峰值附近冲过头（overshoot）造成「假高点」。
     */
    function smoothPath(points, options = {}) {
      if (points.length === 0) return ''
      if (points.length < 3) return linePath(points)
      // 面积图的上下边界必须用**同一条**平滑曲线，否则一条顺滑、一条是
      // 直线段，接缝处会显得生硬。张力也调小一些：面积图靠面积表达量级，
      // 过冲会在峰值处造出「假高点」。
      const tension = (options.tension ?? 0.65) / 6
      let path = `M${points[0].x.toFixed(2)},${points[0].y.toFixed(2)}`
      for (let index = 0; index < points.length - 1; index += 1) {
        const p0 = points[index - 1] ?? points[index]
        const p1 = points[index]
        const p2 = points[index + 1]
        const p3 = points[index + 2] ?? p2
        const c1x = p1.x + (p2.x - p0.x) * tension
        const c1y = p1.y + (p2.y - p0.y) * tension
        const c2x = p2.x - (p3.x - p1.x) * tension
        const c2y = p2.y - (p3.y - p1.y) * tension
        path += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2.x.toFixed(2)},${p2.y.toFixed(2)}`
      }
      return path
    }

    /**
     * 多序列趋势图：每日用量按模型拆分。
     *
     * 参照同类工具的「每日 Token 趋势」：每个模型一条曲线，共用一条时间轴，
     * 悬停显示当天各模型的数值。所有序列按同一个最大值缩放，这样曲线的
     * 高低可以直接比较——若各自归一化，视觉上就失去意义。
     */
    function ModelTrendChart({ modelTrend, t, seriesLabel }) {
      const [hoverIndex, setHoverIndex] = useState(-1)
      const [tipLeft, setTipLeft] = useState(50)
      const days = modelTrend?.days ?? []
      const series = modelTrend?.series ?? []

      // 只有 1 天也要画：今日视图按模型看，本来就只有一个时间点。
      // 早先 days.length < 2 直接返回「数据不足」，导致「今日 + 按模型」
      // 永远空白 —— 切到今日就看不到当天各模型的占比了。
      if (series.length === 0) {
        return h('div', { className: 'tu-chart-empty' }, t('chart.empty'))
      }

      const innerWidth = CHART.width - CHART.padLeft - CHART.padRight
      const innerHeight = CHART.height - CHART.padTop - CHART.padBottom
      // 单点时 stepX 取整段宽度，点会落在左侧起点（与主曲线一致）
      const stepX = days.length > 1 ? innerWidth / (days.length - 1) : 0
      const toX = (index) => CHART.padLeft + index * stepX

      // 单一缩放基准：所有序列共用一个 max，曲线高低才可比较。
      const max = niceMax(Math.max(
        ...series.flatMap((item) => days.map((day) => item.values[day] ?? 0)),
        0,
      ))
      const toY = (value) => CHART.padTop + innerHeight - (value / max) * innerHeight

      const onMove = (event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = (event.clientX - rect.left) / rect.width
        const x = ratio * CHART.width
        setHoverIndex(Math.max(0, Math.min(days.length - 1, Math.round((x - CHART.padLeft) / (stepX || 1)))))
        // 同一套钳制：多序列提示框更宽，也绝不能越出容器。
        const half = Math.min(110, rect.width / 2)
        const center = Math.max(half, Math.min(rect.width - half, ratio * rect.width))
        setTipLeft((center / rect.width) * 100)
      }
      const onLeave = () => setHoverIndex(-1)

      const hoverDay = hoverIndex >= 0 ? days[hoverIndex] : undefined

      return h('div', { className: 'tu-chart' },
        h('div', { className: 'tu-chart-canvas' },
          h('svg', {
            viewBox: `0 0 ${CHART.width} ${CHART.height}`,
            preserveAspectRatio: 'none',
            className: 'tu-chart-svg',
            role: 'img',
            onMouseMove: onMove,
            onMouseLeave: onLeave,
          },
          // 网格线
          [0, 0.5, 1].map((ratio) => h('line', {
            key: `grid${ratio}`,
            x1: CHART.padLeft, x2: CHART.padLeft + innerWidth,
            y1: CHART.padTop + innerHeight * (1 - ratio),
            y2: CHART.padTop + innerHeight * (1 - ratio),
            stroke: 'var(--dsw-alias-border-l1)',
            strokeWidth: 1,
            strokeDasharray: '3 5',
            opacity: 0.5,
          })),
          series.map((item, seriesIndex) => {
            const color = seriesColor(seriesIndex)
            const coords = days.map((day, dayIndex) => ({
              x: toX(dayIndex),
              y: toY(item.values[day] ?? 0),
            }))
            return h('path', {
              key: item.key,
              d: smoothPath(coords),
              fill: 'none',
              stroke: color,
              strokeWidth: 2,
              strokeLinejoin: 'round',
              strokeLinecap: 'round',
              opacity: 0.95,
            })
          }),
          /**
           * 单点时额外画圆点。
           *
           * 今日按模型只有一个时间点，`stepX` 为 0 —— 所有点挤在同一条竖线上，
           * 路径退化成一个零宽的形状，屏幕上什么都看不到（只剩坐标轴和图例，
           * 用户实测截图就是这个现象）。这里为每个序列补一个可见圆点，
           * 让「当天各模型各用了多少」真的能看见。
           */
          days.length <= 1
            ? series.map((item, seriesIndex) => h('circle', {
              key: `single-${item.key}`,
              cx: toX(0),
              cy: toY(item.values[days[0]] ?? 0),
              r: 3.5,
              fill: seriesColor(seriesIndex),
            }))
            : null,
          hoverIndex >= 0
            ? h('line', {
              x1: toX(hoverIndex), x2: toX(hoverIndex),
              y1: CHART.padTop, y2: CHART.padTop + innerHeight,
              stroke: 'var(--dsw-alias-label-primary)', strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.6,
            })
            : null,
          // 悬停点：每条序列标一个圆点
          hoverDay !== undefined
            ? series.map((item, seriesIndex) => h('circle', {
              key: `dot-${item.key}`,
              cx: toX(hoverIndex),
              cy: toY(item.values[hoverDay] ?? 0),
              r: 3,
              fill: seriesColor(seriesIndex),
              stroke: 'var(--dsw-alias-bg-layer-1)',
              strokeWidth: 1,
            }))
            : null,
          ),
          hoverDay !== undefined
            ? h('div', {
              className: 'tu-chart-tip tu-chart-tip-multi',
              style: { left: `${tipLeft}%`, transform: 'translateX(-50%)' },
            },
            h('div', { className: 'tu-chart-tip-label' }, hoverDay.slice(5)),
            series.map((item, seriesIndex) => h('div', {
              key: item.key,
              className: 'tu-chart-tip-row',
            },
            h('i', { className: 'tu-dot', style: { background: seriesColor(seriesIndex) } }),
            h('span', { className: 'tu-chart-tip-name', title: item.key },
              item.label === 'rest' ? t('chart.groupRest') : item.label),
            h('span', { className: 'tu-chart-tip-num' }, formatCompact(item.values[hoverDay] ?? 0)),
            )),
            )
            : null,
          ...ChartTicks({
            count: days.length,
            // 标签形态随粒度变化：日期（2026-10-19）取 MM-DD；
            // 小时（09:00）已经是可读标签，直接用，不能再 slice(5) ——
            // 那会把它截成空字符串，x 轴一片空白。
            labelOf: (index) => {
              const raw = days[index] ?? ''
              return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw.slice(5) : raw
            },
            max,
            formatValue: formatCompact,
          }),
        ),
        h('div', { className: 'tu-chart-legend' },
          series.map((item, seriesIndex) => h('span', { key: item.key },
            h('i', { className: 'tu-dot', style: { background: seriesColor(seriesIndex) } }),
            item.label === 'rest' ? t('chart.groupRest') : item.label,
          )),
        ),
        // 首/尾时间标签已在画布内的 x 刻度里，这里只居中给个峰值摘要
        h('div', { className: 'tu-chart-axis' },
          h('span', null, `${formatCompact(max)} ↑`),
        ),
      )
    }

    /**
     * 交互式趋势图。一张图承载三种视角，用模式切换取代三个独立图表。
     *
     * 关键点：
     *   - 悬停显示具体数值（这是之前缺的），用一条竖直参考线 + 数据点强调；
     *   - 命中率是百分比量纲，所以按模式单独缩放，不能和 token 混在一个 Y 轴；
     *   - 图表宽度随容器走，但内部坐标固定，保证鼠标定位与绘制一致。
     */
    function TrendChart({ points, mode, t, modelTrend, seriesLabel }) {
      const [hoverIndex, setHoverIndex] = useState(-1)
      // 提示框的水平位置（百分比）。用实际容器宽度钳制，避免贴边时被推出。
      const [tipLeft, setTipLeft] = useState(50)
      const svgRef = useRef(null)

      // 「按模型」模式：多条曲线共用一张图，与单曲线模式分开实现——
      // 多序列需要自己的色板、图例与缩放基准。
      if (mode === 'model') {
        // modelTrend 由调用方按当前范围算好后传入（见 scopedModelTrend）——
        // 组件内部不能引用面板作用域的变量，那是跨作用域引用，实际拿不到。
        return h(ModelTrendChart, { modelTrend, t, seriesLabel })
      }

      if (points.length < 2) {
        return h('div', { className: 'tu-chart-empty' }, t('chart.empty'))
      }

      const innerWidth = CHART.width - CHART.padLeft - CHART.padRight
      const innerHeight = CHART.height - CHART.padTop - CHART.padBottom
      const stepX = points.length > 1 ? innerWidth / (points.length - 1) : 0

      const toX = (index) => CHART.padLeft + index * stepX
      const baseY = CHART.padTop + innerHeight
      const toY = (value, max) => baseY - (value / max) * innerHeight

      // 鼠标定位：按容器宽度换算到内部坐标，与 preserveAspectRatio=none 一致。
      // 必须定义在 compose 分支之前——那个分支也会用它，放到后面会触发
      // 「Cannot access 'onMove' before initialization」，整张图渲染不出来。
      const onMove = (event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        if (rect.width <= 0) return
        const ratio = (event.clientX - rect.left) / rect.width
        const x = ratio * CHART.width
        const index = Math.round((x - CHART.padLeft) / (stepX || 1))
        setHoverIndex(Math.max(0, Math.min(points.length - 1, index)))
        // 钳制：提示框约 220px 宽，让它整体留在容器内。
        const half = Math.min(110, rect.width / 2)
        const center = Math.max(half, Math.min(rect.width - half, ratio * rect.width))
        setTipLeft(rect.width > 0 ? (center / rect.width) * 100 : 50)
      }
      const onLeave = () => setHoverIndex(-1)

      // compose 模式画三层堆叠面积（新输入 / 缓存命中 / 输出），
      // 与其它模式共用同一张图，因此不需要第三个独立图表。
      if (mode === 'compose') {
        const totals = points.map((point) => point.input + point.cacheRead + point.output)
        const max = Math.max(...totals, 1)
        const layers = [
          { key: 'input', color: 'var(--dsw-alias-brand-primary)', value: (p) => p.input },
          { key: 'cacheRead', color: 'var(--dsw-alias-state-success-primary)', value: (p) => p.cacheRead },
          { key: 'output', color: 'var(--dsw-alias-state-warn-primary)', value: (p) => p.output },
        ]
        // 自下而上累积，每一层画成闭合区域。
        //
        // 关键：上下边界必须用**同一套**平滑参数。早先只把上边界做了
        // 贝塞尔、下边界仍是折线，两者曲率不一致，接缝处看起来就很生硬。
        // 面积图的张力也调小（0.45）——过冲会在峰值处造出假高点。
        const AREA_TENSION = 0.45
        let lower = points.map(() => 0)
        const layerPaths = layers.map((layer) => {
          const upper = points.map((point, index) => lower[index] + layer.value(point))
          const topPoints = points.map((point, index) => ({
            x: toX(index),
            y: toY(upper[index], max),
          }))
          // 下边界反向拼回，形成闭合区域；同样走平滑曲线
          const bottomPoints = points.map((point, index) => ({
            x: toX(index),
            y: toY(lower[index], max),
          })).reverse()
          // smoothPath 返回的路径以 M 开头，拼到闭合区域里要换成 L 续接
          const topPath = smoothPath(topPoints, { tension: AREA_TENSION })
          const bottomPath = smoothPath(bottomPoints, { tension: AREA_TENSION })
          const path = `${topPath} ${bottomPath.replace(/^M/, 'L')} Z`
          lower = upper
          return { key: layer.key, color: layer.color, path }
        })
        const hoverPoint = hoverIndex >= 0 ? points[hoverIndex] : undefined
        return h('div', { className: 'tu-chart' },
          h('div', { className: 'tu-chart-canvas' },
            h('svg', {
              viewBox: `0 0 ${CHART.width} ${CHART.height}`,
              preserveAspectRatio: 'none',
              className: 'tu-chart-svg',
              role: 'img',
              onMouseMove: onMove,
              onMouseLeave: onLeave,
            },
            layerPaths.map((layer) => h('path', {
              key: layer.key, d: layer.path, fill: layer.color, opacity: 0.75, stroke: 'none',
            })),
            hoverIndex >= 0
              ? h('line', {
                x1: toX(hoverIndex), x2: toX(hoverIndex),
                y1: CHART.padTop, y2: baseY,
                stroke: 'var(--dsw-alias-label-primary)', strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.7,
              })
              : null,
            ),
            hoverPoint !== undefined
              ? h('div', {
                className: 'tu-chart-tip',
                style: { left: `${tipLeft}%`, transform: 'translateX(-50%)' },
              },
              h('div', { className: 'tu-chart-tip-label' }, hoverPoint.label),
              h('div', { className: 'tu-chart-tip-value' },
                `${t('chart.tip.total')} ${formatCompact(hoverPoint.input + hoverPoint.cacheRead + hoverPoint.output)}`),
              h('div', { className: 'tu-chart-tip-sub' },
                `${t('chart.legend.input')} ${formatCompact(hoverPoint.input)}`),
              h('div', { className: 'tu-chart-tip-sub' },
                `${t('chart.legend.cacheRead')} ${formatCompact(hoverPoint.cacheRead)}`),
              h('div', { className: 'tu-chart-tip-sub' },
                `${t('chart.legend.output')} ${formatCompact(hoverPoint.output)}`),
              )
              : null,
            ...ChartTicks({
              count: points.length,
              labelOf: (index) => points[index]?.label ?? '',
              max,
              formatValue: formatCompact,
            }),
          ),
          h('div', { className: 'tu-chart-legend' },
            h('span', null, h('i', { className: 'tu-dot tu-dot-input' }), t('chart.legend.input')),
            h('span', null, h('i', { className: 'tu-dot tu-dot-cache' }), t('chart.legend.cacheRead')),
            h('span', null, h('i', { className: 'tu-dot tu-dot-output' }), t('chart.legend.output')),
          ),
          h('div', { className: 'tu-chart-axis' },
            h('span', null, `${formatCompact(Math.max(...totals, 0))} ↑`),
          ),
        )
      }

      // 其它模式：单条曲线，按自己的量纲缩放。
      const rawValues = points.map((point) => (
        mode === 'cache' ? point.rate * 100
          // 成本模式：点位上带 costUsd（由调用方按天算好）
          : mode === 'cost' ? (point.costUsd ?? 0) * 1000
            : point.total
      ))
      // 用 niceMax 而不是裸的 Math.max：留白 + 取整，且完全跟随数据自增长，
      // 不存在会让长期累积数据「撑爆」的固定上限。
      const max = niceMax(Math.max(...rawValues, 0))
      const formatValue = mode === 'cache'
        ? (value) => `${value.toFixed(1)}%`
        // 成本内部按「毫美元」放大画图（否则 0.03 这种值在图上贴底），
        // 显示时还原成美元
        : mode === 'cost' ? (value) => `$${(value / 1000).toFixed(3)}`
          : formatCompact

      const coords = rawValues.map((value, index) => ({
        x: toX(index), y: toY(value, max), value, point: points[index],
      }))
      const path = smoothPath(coords)
      const area = `${path} L${coords[coords.length - 1].x.toFixed(2)},${baseY.toFixed(2)}`
        + ` L${coords[0].x.toFixed(2)},${baseY.toFixed(2)} Z`
      /**
       * 曲线颜色。
       *
       * 总量模式用分类色 --tu-c1（蓝）而不是 brand-primary：
       * 后者是前景反差色，浅色主题下接近黑、深色下接近白，
       * 画在浅色背景上就是一条黑线 —— 与「用量趋势」的语义也不搭。
       *
       * 命中率/成本用语义色是合适的：这两者表达的是「好/需注意」的状态。
       */
      const stroke = mode === 'cache' ? 'var(--dsw-alias-state-success-primary)'
        : mode === 'cost' ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--tu-c1)'
      const gradientId = `tu-grad-${mode}`

      const hovered = hoverIndex >= 0 ? coords[hoverIndex] : undefined

      return h('div', { className: 'tu-chart' },
        h('div', { className: 'tu-chart-canvas' },
          h('svg', {
            ref: svgRef,
            viewBox: `0 0 ${CHART.width} ${CHART.height}`,
            preserveAspectRatio: 'none',
            className: 'tu-chart-svg',
            role: 'img',
            onMouseMove: onMove,
            onMouseLeave: onLeave,
          },
          h('defs', null,
            h('linearGradient', { id: gradientId, x1: 0, y1: 0, x2: 0, y2: 1 },
              h('stop', { offset: '0%', stopColor: stroke, stopOpacity: 0.3 }),
              h('stop', { offset: '100%', stopColor: stroke, stopOpacity: 0.02 }),
            ),
          ),
          // 网格线：让数值可估读
          [0, 0.5, 1].map((ratio) => h('line', {
            key: `grid${ratio}`,
            x1: CHART.padLeft, x2: CHART.padLeft + innerWidth,
            y1: CHART.padTop + innerHeight * (1 - ratio),
            y2: CHART.padTop + innerHeight * (1 - ratio),
            stroke: 'var(--dsw-alias-border-l1)',
            strokeWidth: 1,
            strokeDasharray: '3 5',
            opacity: 0.5,
          })),
          h('path', { d: area, fill: `url(#${gradientId})`, stroke: 'none' }),
          h('path', { d: path, fill: 'none', stroke, strokeWidth: 2, strokeLinejoin: 'round', strokeLinecap: 'round' }),
          // 悬停参考线
          hovered !== undefined
            ? h('line', {
              x1: hovered.x, x2: hovered.x,
              y1: CHART.padTop, y2: CHART.padTop + innerHeight,
              stroke: stroke, strokeWidth: 1, strokeDasharray: '3 3', opacity: 0.6,
            })
            : null,
          // 数据点：悬停时全部显示，否则只标首尾与峰值
          coords.map((coord, index) => {
            const isEdge = index === 0 || index === points.length - 1
            const isPeak = coord.value === max
            if (!isEdge && !isPeak && index !== hoverIndex) return null
            return h('circle', {
              key: `p${index}`,
              cx: coord.x, cy: coord.y,
              r: index === hoverIndex ? 4 : 2.5,
              fill: stroke,
              stroke: 'var(--dsw-alias-bg-layer-1)',
              strokeWidth: index === hoverIndex ? 1.5 : 0,
            })
          }),
          ),
          // 悬停提示：用 DOM 而非 SVG 文本，避免被 preserveAspectRatio 拉伸变形
          hovered !== undefined
            ? h('div', {
              className: 'tu-chart-tip',
              style: { left: `${tipLeft}%`, transform: 'translateX(-50%)' },
            },
            h('div', { className: 'tu-chart-tip-label' }, hovered.point.label),
            h('div', { className: 'tu-chart-tip-value' },
              `${t(mode === 'cache' ? 'chart.tip.cache' : 'chart.tip.total')} ${formatValue(hovered.value)}`),
            mode === 'compose'
              ? null
              : h('div', { className: 'tu-chart-tip-sub' },
                `${t('field.calls')} ${formatNumber(hovered.point.calls ?? 0)}`),
            mode === 'total'
              ? h('div', { className: 'tu-chart-tip-sub' },
                `${t('chart.tip.cache')} ${(hovered.point.rate * 100).toFixed(1)}%`)
              : null,
            )
            : null,
          ...ChartTicks({
            count: points.length,
            labelOf: (index) => points[index]?.label ?? '',
            max,
            formatValue,
          }),
        ),
        h('div', { className: 'tu-chart-axis' },
          h('span', null, `${formatValue(max)} ↑`),
        ),
      )
    }

    /** 图表配色。按索引取，保证同一份数据每次渲染颜色一致。 */
    /**
     * 分类色板。
     *
     * 不用 `--dsw-alias-*` 语义 token：它们表达的是状态（成功/警告/错误），
     * 不是分类，深色主题里 `brand-primary` 甚至会渲染成近白色，画环形图
     * 会出现一条白弧。分类色因此用自己声明的 CSS 变量，并在样式表里给出
     * 亮/暗两套值（见 STYLE_TEXT 的 `[data-theme='dark']` 块）。
     */
    const SERIES_COLORS = [
      'var(--tu-c1)',
      'var(--tu-c2)',
      'var(--tu-c3)',
      'var(--tu-c4)',
      'var(--tu-c5)',
      'var(--tu-c6)',
      'var(--tu-c7)',
    ]

    /** 取第 index 个分类色。 */
    function seriesColor(index) {
      return SERIES_COLORS[index % SERIES_COLORS.length]
    }

    /**
     * 环形图（甜甜圈）。用于「模型用量占比」。
     *
     * 用 SVG 的 stroke-dasharray 画圆弧，不引入任何图表库；中点图标显示总量。
     * 图例单独用 DOM 渲染，因此长模型名可以换行、可以悬停高亮。
     */
    /**
     * 活动热力图：过去 8 周每天一格，颜色深浅代表当天用量。
     *
     * 一眼看出「我什么时候在用 AI」——趋势图看的是量，热力图看的是节奏。
     * 点击某天可以筛选到那天。
     */
    /**
     * 活动热力图。
     *
     * 布局取舍：热力图本身只有 8 周 × 7 天，约 150px 宽。独占一整行卡片
     * 会让右侧留下大片空白（就是之前「不协调」的来源）。这里做成两栏：
     * 左边热力图，右边配一组当期关键数字，把这条横向空间用满。
     *
     * @param {object} props
     * @param {object} props.byDay day -> counters
     * @param {object} props.summary 当期汇总（活跃天数、日均、峰值）
     */
    function ActivityHeatmap({ byDay, t, onPickDay, activeDay, summary, today }) {
      const WEEK = 7
      const days = Object.keys(byDay ?? {}).sort()
      // 固定 53 周（一年）。参考 GitHub 日历风：格子边长由容器宽度反算，
      // 一年 53 列正好把整行铺满（约 22px/格）；若只显示 10 周，
      // 每格会被撑到 100px 以上，变成一堆大方块。
      const WEEKS = 53
      // 格子边长上限 22px：超宽屏下不让格子无限变大，居中留白即可
      const MAX_CELL = 22
      const GAP = 3

      /** 月份标签：只在对齐月份第一周时显示，避免堆满。 */
      /**
       * 月份标签。
       *
       * 早先硬编码 `${n}月`，英文界面会显示成「10月」。现在按语言取格式：
       * 中文用 `{n}月`，其它语言用 locale 的短月份名。
       */
      const monthLabel = (date) => {
        const index = date.getMonth()
        if (typeof t === 'function') {
          const label = t(`month.short.${index + 1}`)
          // t() 对未知 key 会原样返回 key 本身，此时退回英文短名
          if (typeof label === 'string' && label !== `month.short.${index + 1}`) return label
        }
        return new Date(2000, index, 1).toLocaleString('en-US', { month: 'short' })
      }

      const head = h('div', { className: 'tu-heat-head' },
        h('span', { className: 'tu-heat-title' }, t('heat.title')),
        h('span', { className: 'tu-heat-sub' }, t('heat.subtitle')),
      )

      if (days.length === 0) {
        return h('div', { className: 'tu-heat' }, head,
          h('p', { className: 'tu-chart-empty' }, t('chart.empty')))
      }

      // 网格对齐到「周」：每一列必须是从周日开始的连续 7 天，
      // 否则行不对应固定星期（第 1 行有时是周三、有时是周六），
      // 热力图就失去了「每周节奏」这个最重要的读法。
      //
      // 窗口锚点用**今天**，而不是「最后一条有数据的日期」。
      //
      // 为什么：早先 anchor 取 days 末尾，等于「有调用才滚动」。用户若停用
      // 一段时间（例如已经是 2027 年、但最后一次调用在 2026-10），热力图会
      // 一直停在 2026-10，看起来像坏掉了。以今天为锚点，月份标签（8月…10月）
      // 才会随时间自然前移。
      //
      // 兜底：如果今天早于所有数据（时钟异常/导入旧数据），退回用最后有
      // 数据的日期，免得窗口滑到未来、一格数据都看不到。
      // 用 prop 传入的 today。早先写成 data?.today —— 那个 `data` 在本组件
      // 作用域里不存在（props 只有 byDay/t/onPickDay/activeDay/summary），
      // 直接抛 ReferenceError，整个面板渲染失败（插件打不开）。
      const todayStr = today
      const lastWithData = days[days.length - 1]
      const anchor = (typeof todayStr === 'string' && todayStr > lastWithData)
        ? todayStr
        : lastWithData
      const anchorDate = new Date(`${anchor}T00:00:00`)
      /**
       * 起点 = 锚点所在周的**周日**，再往回铺 WEEKS 周。
       *
       * 顺序很重要：先把锚点对齐到它那周的周日，再整体回退 (WEEKS-1) 周。
       * 早先是「先回退 371 天、再对齐周日」，两者叠加会让窗口末尾落到
       * 今天之前好几天 —— 本周的格子被挤出窗口，今天的用量根本画不出来。
       *
       * 这样算出来的最后一列恰好覆盖锚点那一整周（周日到周六），
       * 今天一定在窗口内。
       */
      const weekStart = new Date(anchorDate)
      weekStart.setDate(weekStart.getDate() - weekStart.getDay()) // 0=周日
      const start = new Date(weekStart)
      start.setDate(start.getDate() - (WEEKS - 1) * WEEK)

      const cells = []
      const cursor = new Date(start)
      let max = 0
      for (let i = 0; i < WEEKS * WEEK; i += 1) {
        const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`
        const value = byDay[key]?.totalTokens ?? 0
        if (value > max) max = value
        cells.push({
          key,
          value,
          // 每列的第一天用于画月份标签；具体显示与否还要看月份有没有变
          isWeekStart: i % WEEK === 0,
          month: cursor.getMonth(),
          date: new Date(cursor),
        })
        cursor.setDate(cursor.getDate() + 1)
      }

      // 分 5 档着色。用「相对峰值」而不是绝对分位：
      // 用户关心的是「哪天比平常多」，不是精确的分位统计。
      const levelOf = (value) => {
        if (value <= 0 || max <= 0) return 0
        const ratio = value / max
        if (ratio <= 0.2) return 1
        if (ratio <= 0.4) return 2
        if (ratio <= 0.7) return 3
        return 4
      }

      return h('div', { className: 'tu-heat' },
        head,
        h('div', {
          className: 'tu-heat-body',
          style: {
            '--tu-heat-weeks': String(WEEKS),
            // 网格最大宽度 = 列数 × 上限边长 + 间隙，超宽屏时居中而不撑大格子
            '--tu-heat-maxw': `${WEEKS * MAX_CELL + (WEEKS - 1) * GAP}px`,
          },
        },
          h('div', { className: 'tu-heat-months' },
            // 月份标签两条规则同时满足才显示：
            //   ① 月份变了（同一月只标一次）
            //   ② 与上一个标签至少隔 2 列（否则跨月时「8月9月」会叠字）
            ...(() => {
              const labels = []
              let lastMonth = -1
              let lastColumn = -99
              cells.forEach((c, index) => {
                if (!c.isWeekStart) return
                const column = Math.floor(index / WEEK) + 1
                if (c.month === lastMonth) return
                if (column - lastColumn < 2) return
                lastMonth = c.month
                lastColumn = column
                labels.push(h('span', {
                  key: c.key,
                  className: 'tu-heat-month',
                  style: { gridColumn: String(column) },
                }, monthLabel(c.date)))
              })
              return labels
            })(),
          ),
          h('div', { className: 'tu-heat-grid' },
            ...cells.map((cell) => h('button', {
              key: cell.key,
              type: 'button',
              className: 'tu-heat-cell',
              'data-level': String(levelOf(cell.value)),
              'data-active': activeDay === cell.key ? 'true' : 'false',
              title: `${cell.key} · ${formatCompact(cell.value)} tokens`,
              onClick: () => onPickDay?.(cell.key),
            })),
          ),
          h('div', { className: 'tu-heat-foot' },
            h('span', null, t('heat.less')),
            ...[0, 1, 2, 3, 4].map((lv) =>
              h('i', { key: lv, className: 'tu-heat-dot', 'data-level': String(lv) })),
            h('span', null, t('heat.more')),
          ),
        ),
        // 三个关键数字：横排在热力图下方，不占右侧空间
        summary === undefined
          ? null
          : h('div', { className: 'tu-heat-summary' },
            ...(summary ?? []).map((item) => h('div', {
              key: item.label, className: 'tu-heat-stat',
            },
            h('span', {
              className: 'tu-heat-stat-value',
              'data-level': item.level,
            }, item.value),
            h('span', { className: 'tu-heat-stat-label' }, item.label),
            item.hint === undefined
              ? null
              : h('span', { className: 'tu-heat-stat-hint' }, item.hint),
            )),
          ),
      )
    }

    function DonutChart({ items, t, centerLabel }) {
      const total = items.reduce((sum, item) => sum + item.value, 0)
      if (total <= 0) {
        return h('div', { className: 'tu-chart-empty' }, t('chart.empty'))
      }
      const radius = 54
      const circumference = 2 * Math.PI * radius
      const [hoverIndex, setHoverIndex] = useState(-1)

      let offset = 0
      const arcs = items.map((item, index) => {
        const fraction = item.value / total
        const arc = {
          key: item.key,
          color: seriesColor(index),
          dash: `${(fraction * circumference).toFixed(3)} ${(circumference * (1 - fraction)).toFixed(3)}`,
          offset: -offset,
          fraction,
        }
        offset += fraction * circumference
        return arc
      })

      // 拆成局部变量再组装：深层嵌套的 h(...) 很容易数错括号，
      // 早先图例就被多出的一个右括号挤到 tu-pie 之外，导致它换行到圆环下方。
      const figure = h('div', { className: 'tu-pie-figure' },
        h('svg', {
          viewBox: '0 0 140 140',
          className: 'tu-pie-svg',
          role: 'img',
          'aria-label': t('chart.pie.title'),
        },
        h('g', { transform: 'translate(70,70) rotate(-90)' },
          h('circle', {
            r: radius, fill: 'none',
            stroke: 'var(--dsw-alias-border-l1)',
            strokeWidth: 16,
          }),
          arcs.map((arc, index) => h('circle', {
            key: arc.key,
            r: radius, fill: 'none',
            stroke: arc.color,
            strokeWidth: index === hoverIndex ? 20 : 16,
            strokeDasharray: arc.dash,
            strokeDashoffset: arc.offset,
            opacity: hoverIndex === -1 || hoverIndex === index ? 1 : 0.35,
            onMouseEnter: () => setHoverIndex(index),
            onMouseLeave: () => setHoverIndex(-1),
            style: { cursor: 'default', transition: 'stroke-width 120ms ease, opacity 120ms ease' },
          })),
        ),
        ),
        h('div', { className: 'tu-pie-center' },
          h('div', { className: 'tu-pie-total' }, formatCompact(total)),
          h('div', { className: 'tu-pie-total-label' }, centerLabel ?? t('chart.pie.total')),
        ),
      )

      const legend = h('ul', { className: 'tu-pie-legend' },
        items.map((item, index) => h('li', {
          key: item.key,
          className: 'tu-pie-legend-item',
          onMouseEnter: () => setHoverIndex(index),
          onMouseLeave: () => setHoverIndex(-1),
          'data-dim': hoverIndex !== -1 && hoverIndex !== index ? 'true' : 'false',
        },
        h('i', { className: 'tu-dot', style: { background: seriesColor(index) } }),
        h('span', { className: 'tu-pie-legend-name', title: item.label }, item.label),
        h('span', { className: 'tu-pie-legend-pct' }, `${((item.value / total) * 100).toFixed(1)}%`),
        h('span', { className: 'tu-pie-legend-value' }, formatCompact(item.value)),
        )),
      )

      return h('div', {
        className: 'tu-pie',
        style: {
          display: 'grid',
          gridTemplateColumns: '116px minmax(0, 1fr)',
          alignItems: 'center',
          gap: '16px',
          minWidth: 0,
        },
      }, figure, legend)

    }

    /**
     * 由 apply 填充：读当前语言、订阅语言变化。
     *
     * 放在 factory 作用域而不是 apply 里，因为面板组件要用它们注册订阅；
     * 用 ref 对象而不是普通变量，是为了让 apply 后写入的值能被已定义的
     * 闭包读到。
     */
    const localeReaderRef = { current: undefined }
    const localeSubscribeRef = { current: undefined }
    const localeNotifierRef = { current: undefined }

    /** 稳定的小哈希，用来生成唯一的 gradient id。 */
    function hashString(value) {
      let hash = 0
      for (let index = 0; index < value.length; index += 1) {
        hash = (hash * 31 + value.charCodeAt(index)) | 0
      }
      return hash
    }

    //#endregion

    /**
     * 配额进度条：展示「已用 / 上限」与重置时间。
     *
     * Kimi 与 GLM 的 Coding Plan 用时间窗口限流（5 小时、每周），
     * 只给一个百分比是不够的——用户更关心「什么时候恢复」。
     */
    function QuotaBar({ entry, t, locale }) {
      const used = Number(entry.used)
      const limit = Number(entry.limit)
      if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null
      const ratio = Math.max(0, Math.min(1, used / limit))
      const percent = Math.round(ratio * 100)
      const left = Math.max(0, 100 - percent)

      // 重置时间：给绝对时间 + 相对倒计时，两者互补
      let resetText
      if (Number.isFinite(entry.resetsAt) && entry.resetsAt > 0) {
        const remainMs = entry.resetsAt - Date.now()
        if (remainMs > 0) {
          // 超过一天用「天」表达：周限/月限显示成 120h、432h 没法读
          const days = Math.floor(remainMs / 86_400_000)
          const hours = Math.floor((remainMs % 86_400_000) / 3_600_000)
          const minutes = Math.floor((remainMs % 3_600_000) / 60_000)
          let relative
          if (days > 0) relative = `${days}${t('unit.day')} ${hours}${t('unit.hour')}`
          else if (hours > 0) relative = `${hours}${t('unit.hour')} ${minutes}${t('unit.minute')}`
          else relative = `${minutes}${t('unit.minute')}`
          resetText = `${relative} ${t('quota.resetsIn')}`
        } else {
          // 已过重置点：数据已过期，提示重新查询（而不是留一个「重置于」空标签）
          resetText = t('quota.expired')
        }
      }

      return h('div', { className: 'tu-quota' },
        h('div', { className: 'tu-quota-head' },
          h('span', { className: 'tu-quota-label' }, entry.label ?? 'Quota'),
          h('span', { className: 'tu-quota-pct' },
            // 用「剩余」表述更直观；用尽时改用明确措辞
            left === 0 ? t('quota.exhausted') : `${left}% ${t('quota.left')}`),
        ),
        h('div', { className: 'tu-quota-bar' },
          h('div', {
            className: 'tu-quota-fill',
            'data-level': percent >= 95 ? 'danger' : percent >= 75 ? 'warn' : 'ok',
            style: { width: `${percent}%` },
          }),
        ),
        resetText === undefined
          ? null
          : h('div', { className: 'tu-quota-reset' }, resetText),
      )
    }

    /**
     * 历史扫描进度条。
     *
     * 首次安装要把已有会话日志全部补算一遍，耗时随会话数增长。这里给出
     * 明确进度（已扫描 / 总数 + 百分比），而不是让用户对着空统计猜。
     */
    function ScanProgress({ scan, t }) {
      if (scan === undefined || scan === null || scan.active !== true) return null
      const total = scan.total > 0 ? scan.total : 0
      const rawDone = scan.done ?? 0
      // total 已知时不该出现「已扫 > 总数」的读数
      const done = total > 0 ? Math.min(rawDone, total) : rawDone
      const percent = total > 0 ? Math.round((done / total) * 100) : 0
      return h('div', { className: 'tu-scan', role: 'status', 'aria-live': 'polite' },
        h('div', { className: 'tu-scan-head' },
          h('span', { className: 'tu-spinner', 'aria-hidden': true }),
          h('div', null,
            h('div', { className: 'tu-scan-title' }, t('scan.title')),
            h('div', { className: 'tu-scan-hint' }, t('scan.hint')),
          ),
        ),
        h('div', { className: 'tu-scan-bar' },
          h('div', {
            className: 'tu-scan-fill',
            // total 未知时用满格动画表示「进行中」，不假装有确定进度。
            'data-indeterminate': total > 0 ? 'false' : 'true',
            style: total > 0 ? { width: `${percent}%` } : undefined,
          }),
        ),
        h('div', { className: 'tu-scan-meta' },
          `${t('scan.progress')} ${done}${total > 0 ? ` / ${total}（${percent}%）` : ''}`,
        ),
      )
    }

    /** 通用表格。columns 描述列，rows 是已经投影好的行。 */
    function UsageTable({ columns, rows, emptyText }) {
      if (rows.length === 0) {
        return h('div', { className: 'tu-empty' }, emptyText)
      }
      return h('div', { className: 'tu-table-wrap' },
        h('table', { className: 'tu-table' },
          h('thead', null,
            h('tr', null, columns.map((column) =>
              h('th', { key: column.key, title: column.hint },
                column.label,
                // 口径说明：命中率 / 成功率 / 速度 / 首字 都是有算法的数字，
                // 悬停能说清分子分母，比在页脚堆一段长注释好。
                column.hint === undefined
                  ? null
                  : h('span', { className: 'tu-th-info', 'aria-hidden': 'true' }, 'ⓘ'))))),
          h('tbody', null,
            rows.map((row, index) =>
              h('tr', { key: row.key ?? index },
                columns.map((column) => {
                  // 紧凑显示的 token 列把精确值放 title（1.4M ↔ 1,381,495），
                  // 其余列沿用「title 就是单元格文本」的老行为。
                  const hint = row.hints?.[column.key]
                    ?? (typeof row[column.key] === 'string' ? row[column.key] : undefined)
                  const classes = []
                  if (column.main === true) classes.push('tu-cell-main')
                  if (column.align === 'left') classes.push('tu-cell-left')
                  return h('td', {
                    key: column.key,
                    className: classes.length > 0 ? classes.join(' ') : undefined,
                    title: hint,
                  }, row[column.key])
                })))),
        ),
      )
    }

    /** 统计页主体。 */
    //#region 悬浮用量窗

    /** 悬浮窗设置的默认值。 */
    const WIDGET_DEFAULTS = {
      /**
       * 用户主动隐藏整个悬浮窗。
       *
       * 与 `collapsed` 不同：collapsed 是折叠成一条小药丸（仍常驻可见），
       * 这个是把整块 UI 从 DOM 里移除。由 issue #10 提出 —— 有用户不需要
       * 常驻占用屏幕角落。
       */
      visible: true,
      collapsed: false,
      /** null 表示「还没手动勾选过」，此时显示全部已配置站点。 */
      sites: null,
      scope: 'selected',
      currency: 'cny',
      autoAvoid: true,
      pinned: false,
      right: 16,
      bottom: 30,
    }

    function readWidgetSettings() {
      try {
        const raw = window.localStorage?.getItem(WIDGET_STORAGE_KEY)
        if (raw === null || raw === undefined || raw === '') return { ...WIDGET_DEFAULTS }
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return { ...WIDGET_DEFAULTS }
        return {
          ...WIDGET_DEFAULTS,
          // 默认**显示**：老用户升级后不该突然消失。只有明确存了 false 才隐藏。
          visible: parsed.visible !== false,
          collapsed: parsed.collapsed === true,
          sites: Array.isArray(parsed.sites) ? parsed.sites.filter(Boolean).map((id) => String(id)) : null,
          scope: parsed.scope === 'all' ? 'all' : 'selected',
          currency: parsed.currency === 'usd' ? 'usd' : 'cny',
          autoAvoid: parsed.autoAvoid !== false,
          pinned: parsed.pinned === true,
          right: Number.isFinite(Number(parsed.right)) ? Number(parsed.right) : WIDGET_DEFAULTS.right,
          bottom: Number.isFinite(Number(parsed.bottom)) ? Number(parsed.bottom) : WIDGET_DEFAULTS.bottom,
        }
      } catch {
        return { ...WIDGET_DEFAULTS }
      }
    }

    /** 卡片几何记忆的有效期：太久之前的位置不一定适配当前视口，过期不用。 */
    const WIDGET_GEO_TTL_MS = 10 * 60 * 1000

    /**
     * 记住最近一次算好的卡片几何（sessionStorage，只活在本标签页）。
     *
     * 页面刷新 / 从统计页切回时组件会重建，若第一帧回落到默认位置、
     * 等 80ms 后测量完成再跳到算好的位置，悬浮窗就会「闪动」一下。
     * 把上次的 right / bottom / width / overlap 带回第一帧，首帧即是原位。
     */
    function readPersistedGeometry() {
      try {
        const raw = window.sessionStorage?.getItem(`${WIDGET_STORAGE_KEY}-geo`)
        if (raw === null || raw === undefined || raw === '') return undefined
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return undefined
        const at = Number(parsed.at)
        if (!Number.isFinite(at) || Date.now() - at > WIDGET_GEO_TTL_MS) return undefined
        const right = Number(parsed.right)
        const bottom = Number(parsed.bottom)
        if (!Number.isFinite(right) || !Number.isFinite(bottom) || right < 0 || bottom < 0) return undefined
        const width = Number(parsed.width)
        return {
          right,
          bottom,
          width: Number.isFinite(width) && width >= WIDGET_MIN_WIDTH && width <= WIDGET_WIDTH ? width : WIDGET_WIDTH,
          overlap: parsed.overlap === true,
        }
      } catch {
        return undefined
      }
    }

    function persistGeometry(geometry) {
      try {
        window.sessionStorage?.setItem(
          `${WIDGET_STORAGE_KEY}-geo`,
          JSON.stringify({ ...geometry, at: Date.now() }),
        )
      } catch { /* 隐私模式下跳过，退回首帧从默认位置起 */ }
    }

    function saveWidgetSettings(settings) {
      try {
        window.localStorage?.setItem(WIDGET_STORAGE_KEY, JSON.stringify(settings))
      } catch { /* 隐私模式下只在本次生效 */ }
    }

    function clampNumber(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    /** 货币符号：CNY 用 ¥，其余用代码前缀，避免把人民币余额标成美元。 */
    function currencySymbol(currency) {
      const code = String(currency ?? 'USD').toUpperCase()
      if (code === 'CNY' || code === 'RMB') return '¥'
      if (code === 'USD') return '$'
      return `${code} `
    }

    /**
     * 供应商的展示名：插件里手填的名字 / 宿主 displayName → 路由名兜底。
     *
     * 只用于展示。byProvider、补价作用域、计费这些键仍然必须用路由名
     * （`y` / `yang-3`），否则跟账本和 DSH 配置对不上 —— 显示名可以重名。
     */
    function providerLabelOf(data, provider) {
      const route = typeof provider === 'string' ? provider : String(provider ?? '')
      const names = data?.providerNames
      if (names === null || typeof names !== 'object') return route
      const name = names[route]
      return typeof name === 'string' && name !== '' ? name : route
    }

    /**
     * 由供应商名稳定地取一个色相（0-359）。
     *
     * 今日花费列表给每家一个颜色：同一家每次渲染颜色一致，不同家尽量分散。
     * 一列金额里靠颜色就能扫出「哪家花得多」，比纯文字列表好认。
     */
    function providerHue(name) {
      let hash = 0
      for (const char of String(name ?? '')) {
        hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 360
      }
      return hash
    }

    function WidgetIcon({ name, size = 14 }) {
      const common = {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.8,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      }
      if (name === 'refresh') {
        return h('svg', common,
          h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }),
          h('path', { d: 'M20 5v6h-6' }))
      }
      if (name === 'collapse') return h('svg', common, h('path', { d: 'm6 15 6-6 6 6' }))
      if (name === 'expand') return h('svg', common, h('path', { d: 'm6 9 6 6 6-6' }))
      // 齿轮（cog）：外圈是轮齿轮廓，内圈是轴孔。之前误用了「太阳」形状
      // （圆点 + 八向光芒），看起来像亮度/主题切换，不像设置。
      return h('svg', common,
        h('path', { d: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z' }),
        h('circle', { cx: 12, cy: 12, r: 3 }))
    }

    /** 把若干段文本用圆点分隔，空段自动省略。 */
    function widgetParts(parts) {
      const list = []
      for (const part of parts) {
        if (part === null || part === undefined || part === '') continue
        if (list.length > 0) list.push(h('span', { key: `dot-${list.length}`, className: 'tu-float-dot' }))
        list.push(part)
      }
      return list
    }

    /**
     * 悬浮用量窗。
     *
     * 注册在 `shell.overlay`，跨页面常驻。三个数字：所选供应商的今日
     * token / 花费，以及每个站点的余额或订阅主窗口剩余。
     *
     * 位置不是写死的右下角：每次布局变化都会测一次正文列右边缘，空隙
     * 不够时用 `translate` 把正文列往左挪一点（列宽不变，长代码块不会
     * 换行），而不是盖在内容上。只有窄屏 / 全宽页面才退化为覆盖模式。
     */
    function FloatingUsageWidget(props) {
      const t = typeof props?.t === 'function' ? props.t : (key) => key
      const openPanel = typeof props?.openPanel === 'function' ? props.openPanel : () => {}
      const localeId = useLocaleId(props?.locale)

      const [settings, setSettings] = useState(readWidgetSettings)
      const [settingsOpen, setSettingsOpen] = useState(false)
      /**
       * 监听主面板的显隐开关。
       *
       * 用事件而不是轮询：主面板点一下就变，没有延迟感，也不需要额外定时器。
       */
      useEffect(() => {
        const onVisibleChange = () => setSettings(readWidgetSettings())
        const canListen = typeof window !== 'undefined'
          && typeof window.addEventListener === 'function'
        if (canListen) window.addEventListener(WIDGET_VISIBLE_EVENT, onVisibleChange)
        return () => {
          if (canListen) window.removeEventListener(WIDGET_VISIBLE_EVENT, onVisibleChange)
        }
      }, [])
      const [probing, setProbing] = useState(false)
      const [hiddenForPanel, setHiddenForPanel] = useState(false)
      const [geometry, setGeometry] = useState(() => readPersistedGeometry()
        ?? {
          right: WIDGET_DEFAULTS.right,
          bottom: WIDGET_DEFAULTS.bottom,
          width: WIDGET_WIDTH,
          overlap: false,
        })
      const rootRef = useRef(null)
      const shiftRef = useRef({ el: null, mode: '', base: '', shift: 0 })
      /**
       * 最近一次拖拽是否真的移动过。
       *
       * 指针事件之后浏览器还会派发 click。折叠态药丸的 click 是「展开」，
       * 若不区分，用户拖动药丸换个位置会被当成点击而展开 —— 想挪位置却
       * 展开了，很意外。用这个标记把「拖过」的 click 吞掉。
       */
      const dragMovedRef = useRef(false)
      const geometryRef = useRef(geometry)
      geometryRef.current = geometry

      /**
       * 写一次几何：与当前值差 1px 内视为没变（500ms 轮询下大部分是重复
       * 测量），变了才落盘并更新状态。落盘让下次刷新页面时第一帧就在原位。
       */
      const commitGeometry = useCallback((next) => {
        const current = geometryRef.current
        if (current !== undefined
          && Math.abs(current.right - next.right) < 1
          && Math.abs(current.bottom - next.bottom) < 1
          && current.width === next.width
          && current.overlap === next.overlap) return
        geometryRef.current = next
        persistGeometry(next)
        setGeometry(next)
      }, [])

      const refreshMs = useMemo(() => {
        try {
          const saved = Number(window.localStorage?.getItem(REFRESH_STORAGE_KEY))
          if (Number.isFinite(saved) && saved >= 0) return saved
        } catch { /* 读取失败用默认值 */ }
        return DEFAULT_REFRESH_MS
      }, [])

      const { status, data, error, refreshing, refresh } = useSummary(refreshMs)

      const updateSettings = useCallback((patch) => {
        setSettings((previous) => {
          const next = { ...previous, ...patch }
          saveWidgetSettings(next)
          return next
        })
      }, [])

      const allSites = Array.isArray(data?.balance?.sites) ? data.balance.sites : []
      const selectedIds = settings.sites === null ? allSites.map((site) => site.id) : settings.sites
      const selectedSites = selectedIds
        .map((id) => allSites.find((site) => site.id === id))
        .filter(Boolean)

      const today = data?.today
      const todayModels = (today !== undefined && data?.byDayModel?.[today]) || {}
      const todayCostModels = data?.cost?.todayByModel ?? {}
      const todayCostProviders = data?.cost?.todayByProvider ?? {}
      // 不做任何币种换算：Host 算出来是多少就显示多少，不乘汇率、不加符号。
      const money = (usd) => formatMoneyText(Number(usd) || 0)

      /**
       * 把用量里的 provider 键归到「模型接入」站点。
       *
       * DSH 的 provider 路由名不一定等于站点的 id：实测 DeepSeek 的站点 id
       * 是 `deepseek`，用量键却是 `deepseek-account`。只做全等匹配会让余额
       * 显示正常、今日用量却永远是 0。这里按「全等 > 前缀」打分，并让每个
       * provider 只归一个站点，避免两个相似站点重复计数。
       */
      const providerOwners = (() => {
        const owners = new Map()
        const providers = new Set()
        for (const key of Object.keys(todayModels)) {
          const slash = key.indexOf('/')
          providers.add((slash === -1 ? key : key.slice(0, slash)).toLowerCase())
        }
        for (const key of Object.keys(todayCostProviders)) providers.add(String(key).toLowerCase())
        for (const provider of providers) {
          let best
          for (const site of selectedSites) {
            const bases = [site.id, site.provider]
              .filter((value) => typeof value === 'string' && value !== '')
              .map((value) => value.toLowerCase())
            let score = 0
            for (const base of bases) {
              if (provider === base) score = Math.max(score, 1000 + base.length)
              else if (provider.startsWith(`${base}-`) || provider.startsWith(`${base}_`)) {
                score = Math.max(score, 100 + base.length)
              } else if (base.startsWith(`${provider}-`) || base.startsWith(`${provider}_`)) {
                score = Math.max(score, 90 + provider.length)
              }
            }
            if (score > 0 && (best === undefined || score > best.score)) best = { id: site.id, score }
          }
          if (best !== undefined) owners.set(provider, best.id)
        }
        return owners
      })()

      const isQuotaSite = (site) => {
        const quotas = site?.lastBalance?.quotas
        return (Array.isArray(quotas) && quotas.length > 0)
          || site?.noPlan === true
          || WIDGET_QUOTA_PLATFORMS.has(site?.provider)
      }

      const usageOf = (site) => {
        let tokens = 0
        let calls = 0
        let usd = 0
        let priced = false
        let unpriced = false
        for (const [key, counters] of Object.entries(todayModels)) {
          const slash = key.indexOf('/')
          const provider = (slash === -1 ? key : key.slice(0, slash)).toLowerCase()
          if (providerOwners.get(provider) !== site.id) continue
          tokens += Number(counters?.totalTokens) || 0
          calls += Number(counters?.calls) || 0
          const cost = todayCostModels[key]
          if (cost === undefined) continue
          usd += Number(cost.usd) || 0
          if (cost.priced === true) priced = true
          else unpriced = true
        }
        // 兜底：Host 的 provider 聚合键与 usage 键大小写不一致时也能取到。
        if (usd === 0 && tokens > 0) {
          for (const [provider, entry] of Object.entries(todayCostProviders)) {
            if (providerOwners.get(String(provider).toLowerCase()) !== site.id) continue
            usd += Number(entry?.usd) || 0
            if (entry?.priced === true) priced = true
            break
          }
        }
        return { tokens, calls, usd, priced, unpriced, quota: isQuotaSite(site) }
      }

      const usageBySite = new Map()
      for (const site of selectedSites) usageBySite.set(site.id, usageOf(site))

      let heroTokens = 0
      let heroCalls = 0
      let heroUsd = 0
      let heroUnpriced = false
      let heroReady = false
      // 一个站点都没配时口径退化为「全部」：否则今日 Token / 花费永远停在
      // 「—」，悬浮窗等于什么都没显示。配了站点但手动取消勾选时仍按所选走，
      // 尊重用户的显式选择。
      const scopeAll = settings.scope === 'all' || allSites.length === 0
      if (scopeAll && data !== undefined) {
        heroReady = true
        heroTokens = Number(data?.totals?.today?.totalTokens) || 0
        heroCalls = Number(data?.totals?.today?.calls) || 0
        heroUsd = Number(data?.cost?.byDay?.[today]) || 0
        // 「未定价」只看今天实际用到的模型：Host 的 cost.unpriced 是全量
        // 累计（历史补过的价格也在里面），拿它判断会让今天照常显示「+」。
        // todayByModel 覆盖了今天的每个键，未定价的键 priced 为 false。
        heroUnpriced = Object.values(todayCostModels).some((entry) => entry?.priced === false)
      } else if (selectedSites.length > 0 && data !== undefined) {
        heroReady = true
        for (const site of selectedSites) {
          const usage = usageBySite.get(site.id)
          heroTokens += usage.tokens
          heroCalls += usage.calls
          // 订阅制不按 token 扣钱：把估算金额排除在「今日花费」之外，
          // 行内仍显示「订阅内」，避免把预付费当成今天又花了一笔。
          heroUsd += usage.quota ? 0 : usage.usd
          heroUnpriced = heroUnpriced || (!usage.quota && usage.unpriced)
        }
      }

      const latestChecked = Math.max(
        0,
        ...selectedSites.map((site) => Number(site.lastCheckedAt) || 0),
        Number(data?.generatedAt) || 0,
      )
      const clock = (() => {
        if (latestChecked <= 0) return '—'
        try {
          return new Date(latestChecked).toLocaleTimeString(localeId === 'en' ? 'en-US' : 'zh-CN', {
            hour: '2-digit',
            minute: '2-digit',
          })
        } catch {
          return new Date(latestChecked).toISOString().slice(11, 16)
        }
      })()

      const pickMainQuota = (quotas) => quotas.find((entry) => String(entry?.label ?? '') === '5-hour')
        ?? quotas[0]

      const describeSite = (site) => {
        const usage = usageBySite.get(site.id) ?? { tokens: 0, calls: 0, usd: 0, priced: false, unpriced: false, quota: false }
        const tokensText = `${t('widget.todayShort')} ${formatCompact(usage.tokens)}`
        const costText = usage.tokens > 0
          ? (usage.quota
            ? t('widget.subscription')
            : (usage.priced || usage.usd > 0
              ? money(usage.usd)
              : (usage.unpriced ? t('widget.unpriced') : t('widget.subscription'))))
          : null

        const balance = site.lastBalance
        const quotas = Array.isArray(balance?.quotas) ? balance.quotas : []
        if (quotas.length > 0) {
          const main = pickMainQuota(quotas)
          const used = Number(main?.used)
          const limit = Number(main?.limit)
          const ratio = Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? used / limit : undefined
          const left = ratio === undefined ? undefined : Math.round(clampNumber(1 - ratio, 0, 1) * 100)
          return {
            tagKind: 'quota',
            tagLabel: t('widget.quota'),
            value: left === undefined ? '—' : `${left}%`,
            dim: left === undefined,
            level: left !== undefined && left <= 20 ? 'warn' : undefined,
            parts: widgetParts([main?.label, tokensText, costText].filter(Boolean)),
            bar: left,
            barLevel: left === undefined ? undefined : left <= 5 ? 'danger' : left <= 20 ? 'warn' : undefined,
          }
        }

        const native = (() => {
          if (typeof balance?.usd === 'number' && Number.isFinite(balance.usd)) {
            return { amount: balance.usd, currency: balance.currency ?? 'USD' }
          }
          if (typeof balance?.raw === 'number' && Number.isFinite(balance.raw)
            && typeof balance.currency === 'string' && balance.currency.trim() !== '') {
            return { amount: balance.raw, currency: balance.currency.trim() }
          }
          return undefined
        })()
        if (native !== undefined) {
          return {
            tagKind: 'balance',
            tagLabel: t('widget.balance'),
            value: `${currencySymbol(native.currency)}${formatMoneyText(native.amount)}`,
            level: native.amount <= 0 ? 'warn' : undefined,
            parts: widgetParts([tokensText, costText].filter(Boolean)),
          }
        }
        if (site.noPlan === true) {
          return {
            tagKind: 'quota',
            tagLabel: t('widget.quota'),
            value: t('widget.noPlan'),
            dim: true,
            parts: widgetParts([tokensText, costText].filter(Boolean)),
          }
        }
        if (typeof site.error === 'string' && site.error !== '') {
          return {
            tagKind: null,
            tagLabel: null,
            value: t('widget.error'),
            dim: true,
            level: 'error',
            title: site.error,
            parts: widgetParts([tokensText].filter(Boolean)),
          }
        }
        return {
          tagKind: null,
          tagLabel: null,
          value: '—',
          dim: true,
          parts: widgetParts([tokensText].filter(Boolean)),
        }
      }

      const toggleSite = (siteId) => {
        const current = settings.sites === null ? allSites.map((site) => site.id) : settings.sites
        const next = current.includes(siteId)
          ? current.filter((id) => id !== siteId)
          : [...current, siteId]
        updateSettings({ sites: next })
      }

      const doRefresh = async () => {
        if (probing) return
        setProbing(true)
        try {
          // 只探已经过期的站点，避免每次点刷新都对所有平台发请求。
          const targets = selectedSites
            .filter((site) => Date.now() - (Number(site.lastCheckedAt) || 0) > 30_000)
            .slice(0, 4)
          await Promise.all(targets.map(async (site) => {
            try {
              await fetch(BALANCE_PROBE_ROUTE, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ id: site.id }),
              })
            } catch { /* 单个站点失败不影响其余 */ }
          }))
        } finally {
          await refresh()
          setProbing(false)
        }
      }

      // —— 让位：测正文列右边缘，空间不够就把列往左挪 ——
      useEffect(() => {
        if (typeof document === 'undefined') return undefined
        const clearShift = () => {
          const ref = shiftRef.current
          if (ref.el === null) return
          ref.el.style.translate = ref.base
          ref.el.style.transition = ''
          shiftRef.current = { el: null, mode: '', base: '', shift: 0 }
        }
        /** 限宽列：整体左移。列宽不变，长代码块不会重新换行。 */
        const applyShift = (target, shift) => {
          if (target === null || target === undefined) return
          const ref = shiftRef.current
          if (ref.el !== target) {
            if (ref.el !== null) clearShift()
            ref.el = target
            ref.base = target.style.translate ?? ''
          }
          ref.shift = shift
          ref.el.style.translate = shift > 0.5 ? `-${shift}px 0` : ref.base
          ref.el.style.transition = 'translate 160ms ease'
        }

        if (settings.pinned) {
          clearShift()
          /**
           * 修正已保存的越界位置。
           *
           * 原来 bottom 的上限是硬编码的 innerHeight - 120，那个 120 只够
           * 露出卡片底部一小截。卡片展开时约 400px 高，一旦这个值被存下来，
           * 每次加载卡片顶部（含标题栏）都会顶出视口 —— 用户看到的是
           * 「卡在右上角，拖不动也关不掉」，只能清 localStorage。
           *
           * 现在按卡片**真实高度**钳制：bottom 最多留到「卡片完整可见」。
           * 首次渲染还没挂载（高度 0）时用保守估计 400px —— 宁可位置偏上，
           * 也不能让标题栏跑到视口外。
           */
          const measured = rootRef.current?.getBoundingClientRect?.().height ?? 0
          const cardHeight = measured > 0 ? measured : 400
          const minVisible = 56
          const maxBottom = Math.max(8, window.innerHeight - cardHeight - widgetTopInset())
          // 卡片比视口还高时（小窗口 + 展开态）无法整块可见：
          // bottom 取 8，让卡片顶部对齐视口顶部，至少保住标题栏可及。
          const safeBottom = cardHeight >= window.innerHeight - minVisible - 8
            ? 8
            : maxBottom
          commitGeometry({
            right: clampNumber(settings.right, 8, Math.max(8, window.innerWidth - WIDGET_MIN_WIDTH - 8)),
            bottom: clampNumber(settings.bottom, 8, Math.max(8, safeBottom)),
            width: WIDGET_WIDTH,
            overlap: false,
          })
          return () => clearShift()
        }

        let disposed = false
        /** 沿 DOM 找第一个有宽高的后代：槽位常是 display: contents。 */
        const firstMeasured = (node) => {
          if (node === null || node === undefined) return undefined
          const own = node.getBoundingClientRect()
          if (own.width > 0 && own.height > 0) return node
          for (const child of node.querySelectorAll('*')) {
            const rect = child.getBoundingClientRect()
            if (rect.width > 0 && rect.height > 0) return child
          }
          return undefined
        }

        const run = () => {
          if (disposed) return
          // 统计页本身就把这些数字全列出来了，再盖一层悬浮窗只会挡图表。
          // 切到统计页时隐藏，回到会话 / 其它页面自动出现。
          const statsPanelActive = typeof document !== 'undefined'
            && document.querySelector('[data-slot="main"] .tu-root') !== null
          setHiddenForPanel((previous) => (previous === statsPanelActive ? previous : statsPanelActive))
          if (statsPanelActive) {
            clearShift()
            return
          }
          const root = rootRef.current
          const overlay = root?.closest?.('[data-shell-overlay]') ?? root?.parentElement
          if (root === null || root === undefined || overlay === null || overlay === undefined) return
          const overlayRect = overlay.getBoundingClientRect()
          const main = document.querySelector('[data-slot="main"]')
          const center = main?.parentElement
          const boundary = center ?? overlay
          const boundaryRect = boundary.getBoundingClientRect()
          // 右边界不一定是 center 的右边：统计页的 center 比视口窄一截，
          // 右侧有空白却被算成「没有空间」。有右栏时停在右栏左边，否则
          // 一直贴到 frame 右边缘。
          const rightbar = document.querySelector('[data-rightbar-col]')
          const rightbarRect = rightbar?.getBoundingClientRect()
          const rightbarOpen = rightbarRect !== null && rightbarRect !== undefined
            && rightbarRect.width > 0 && rightbarRect.left > boundaryRect.left + 100
          const rightEdge = rightbarOpen ? rightbarRect.left : overlayRect.right

          // 正文列：conversation.chat.flow 的父级才是限宽列；缺失时退到
          // 第一个有盒子的内容节点（统计页 / 首屏 hero 等）。
          const flowSlot = document.querySelector('[data-slot="conversation.chat.flow"]')
          const flowColumn = flowSlot?.parentElement
          const columnMeasured = flowColumn !== null && flowColumn !== undefined
            && flowColumn.getBoundingClientRect().width > 0
            ? flowColumn
            : undefined
          const anchor = columnMeasured ?? firstMeasured(main) ?? firstMeasured(center) ?? overlay
          const expanded = settings.collapsed !== true
          const desired = WIDGET_WIDTH + WIDGET_GAP

          if (shiftRef.current.el !== null && shiftRef.current.el !== anchor) clearShift()
          const anchorRect = anchor === overlay ? boundaryRect : anchor.getBoundingClientRect()
          const currentShift = shiftRef.current.el === anchor ? shiftRef.current.shift : 0
          // 已经左移过的列，left 不能直接拿来算余量——要加回位移，
          // 否则每轮 maxShift 越来越小，列会被一点点推回右边。
          const leftGutter = Math.max(0, anchorRect.left - boundaryRect.left + currentShift)
          // 全宽页面没有可挪动的余量：直接覆盖，至少不破坏布局。
          const fullWidth = anchorRect.width >= (rightEdge - boundaryRect.left) - 40
          let free = rightEdge - anchorRect.right
          let shift = 0

          if (expanded && settings.autoAvoid) {
            // 已经挪过的量要从当前空隙里扣掉，才能判断「原始空隙」够不够。
            // 否则下一轮会把刚腾出的空隙当成天然空隙，清除位移后再挪——
            // 列会每 500ms 来回抖一次。
            const baseFree = free - (currentShift > 0 ? currentShift : 0)
            const want = Math.max(0, desired - baseFree)
            if (!fullWidth) {
              // 限宽列：最多推到左边距还剩 8px；再窄就只能覆盖了。
              shift = Math.min(want, Math.max(0, leftGutter - 8))
              if (shift > 1) {
                applyShift(anchor, shift)
                const moved = anchor.getBoundingClientRect()
                free = rightEdge - moved.right
              } else {
                clearShift()
                free = baseFree
              }
            } else {
              // 全宽页面没有可挪动的余量。hero 首屏改用右上角停靠（见下方
              // bottom 计算），其它页面保持覆盖，至少不破坏原有布局。
              clearShift()
            }
          } else {
            clearShift()
          }

          // 首屏 hero 的输入框贴着底部，右下角一定会压到它；这一屏改停右上，
          // 那里是空白区。进入会话后自动回到右下角。
          const heroPhase = anchor?.getAttribute?.('data-phase') === 'hero'
          const overlap = expanded && !heroPhase && free < WIDGET_MIN_WIDTH + WIDGET_GAP
          const width = heroPhase
            ? WIDGET_WIDTH
            : overlap
              ? WIDGET_WIDTH
              : Math.max(WIDGET_MIN_WIDTH, Math.min(WIDGET_WIDTH, free - WIDGET_GAP))
          const right = Math.max(8, overlayRect.right - rightEdge + 14)
          const toastHost = document.querySelector('.tu-toasts')
          const toastHeight = toastHost === null ? 0 : toastHost.getBoundingClientRect().height
          const cardHeight = root.getBoundingClientRect().height || 272
          // [data-shell-overlay] 的高度可能大于视口：直接拿它算 bottom 会
          // 超过视口高度、把卡片顶部顶出去。取两者较小值作为可用高度。
          const viewportHeight = Math.min(overlayRect.height, window.innerHeight)
          const bottom = heroPhase
            ? Math.max(96, viewportHeight - 96 - cardHeight)
            : Math.max(96, 18 + toastHeight + 12)
          commitGeometry({ right, bottom, width, overlap })
        }

        let timer = 0
        // 不用 requestAnimationFrame：无头/后台标签页里 rAF 会被节流甚至暂停，
        // 布局一旦在首帧之后变化（首屏 hero → 会话），就再也不会重新测量。
        const schedule = () => {
          clearTimeout(timer)
          timer = setTimeout(run, 80)
        }

        run()
        window.addEventListener('resize', schedule)
        let observer
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(schedule)
          const overlay = rootRef.current?.parentElement
          if (overlay !== null && overlay !== undefined) observer.observe(overlay)
          const main = document.querySelector('[data-slot="main"]')
          if (main !== null && main !== undefined) observer.observe(main)
        }
        const pollTimer = setInterval(schedule, 500)
        return () => {
          disposed = true
          clearTimeout(timer)
          window.removeEventListener('resize', schedule)
          if (observer !== undefined) observer.disconnect()
          clearInterval(pollTimer)
          clearShift()
        }
      }, [
        settings.collapsed,
        settings.pinned,
        settings.autoAvoid,
        settings.right,
        settings.bottom,
        selectedSites.length,
        today,
        settingsOpen,
      ])

      // 点设置外面 / Esc：关闭气泡。
      useEffect(() => {
        if (!settingsOpen) return undefined
        const onDown = (event) => {
          const root = rootRef.current
          if (root !== null && root !== undefined && typeof root.contains === 'function' && root.contains(event.target)) return
          setSettingsOpen(false)
        }
        const onKey = (event) => {
          if (event?.key === 'Escape') setSettingsOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [settingsOpen])

      const onHeadPointerDown = (event) => {
        if (event.button !== 0) return
        // 只有真正可交互的元素不触发拖拽：按钮、输入框、链接，以及标了
        // role="button" 的站点行（它的点击是「打开统计页」）。
        //
        // 例外：折叠态药丸自己也是 role="button"（点击展开），而它同时是
        // 唯一的拖拽手柄。命中它若也 return，收起后就永远拖不动（用户反馈：
        // 「悬浮窗收起后无法拖动」）。带 data-dragself 的元素显式放行，
        // 真正的按钮/链接不受影响。
        const interactive = event.target?.closest?.('button, a, input, select, textarea, [role="button"]')
        if (interactive !== null && interactive !== undefined
          && interactive.dataset?.dragself !== 'true') return
        const root = rootRef.current
        if (root === null || root === undefined) return
        /**
         * 找用来算边界与坐标系的容器。
         *
         * 早先只试 `[data-shell-overlay]` 与 `parentElement`，两者都拿不到
         * 就直接 return —— 表现是「完全拖不动」，且没有任何提示。现在补上
         * 两个更稳的兜底：直接用 root 自身尺寸，再不行退回视口。
         * 边界算得宽一点好过完全不能拖。
         */
        const overlay = root.closest?.('[data-shell-overlay]')
          ?? root.parentElement
          ?? root
        let overlayRect = overlay?.getBoundingClientRect?.()
        if (overlayRect === undefined || overlayRect === null
          || !(overlayRect.width > 0) || !(overlayRect.height > 0)) {
          // 容器尚未布局（或尺寸为 0）：退回视口尺寸，至少能拖动
          overlayRect = {
            width: typeof window !== 'undefined' ? window.innerWidth : 1024,
            height: typeof window !== 'undefined' ? window.innerHeight : 768,
          }
        }
        const start = {
          x: event.clientX,
          y: event.clientY,
          right: geometry.right,
          bottom: geometry.bottom,
          /**
           * 右边界钳制用的宽度必须是**当前实际宽度**。
           *
           * 折叠态 root 是 `width: auto`（只有药丸那么宽），而 geometry.width
           * 记的是展开卡片的宽度（300+）。拿它算 `overlayWidth - width - 8`
           * 会把药丸挡在离右边 300px 的地方 —— 拖到中途就像被粘住，是
           * 「收起后拖不动」的另一半原因。这里直接量，量不到才退回配置值。
           */
          width: (() => {
            const rect = root.getBoundingClientRect?.()
            return rect !== undefined && rect !== null && rect.width > 0 ? rect.width : geometry.width
          })(),
          height: root.getBoundingClientRect?.().height ?? 0,
          moved: false,
        }
        root.dataset.dragging = 'true'
        // 捕获指针：拖出浏览器窗口后松手，pointerup 仍会发到捕获元素，
        // 否则「dragging」态和三个监听器会一直残留。
        try {
          event.currentTarget?.setPointerCapture?.(event.pointerId)
        } catch { /* 不支持捕获时退回 window 监听，跟旧行为一致 */ }
        const onMove = (moveEvent) => {
          const dx = moveEvent.clientX - start.x
          const dy = moveEvent.clientY - start.y
          if (!start.moved && Math.abs(dx) + Math.abs(dy) < 4) return
          start.moved = true
          dragMovedRef.current = true
          /**
           * 上下钳制要留出卡片自身高度：bottom 最大 = 容器高 − 卡片高 − 边距。
           * 否则卡片顶部会顶出视口，标题栏（唯一的拖拽入口）随之消失，
           * 表现就是「拖不动」。原来是写死的 overlayRect.height - 90。
           */
          const maxBottom = Math.max(8, overlayRect.height - start.height - widgetTopInset())
          const right = clampNumber(start.right - dx, 8, Math.max(8, overlayRect.width - start.width - 8))
          const bottom = clampNumber(start.bottom - dy, 8, maxBottom)
          geometryRef.current = { ...geometryRef.current, right, bottom }
          setGeometry((previous) => ({ ...previous, right, bottom }))
        }
        const onUp = (upEvent) => {
          try {
            event.currentTarget?.releasePointerCapture?.(upEvent?.pointerId ?? event.pointerId)
          } catch { /* 没有捕获时就不用释放 */ }
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
          delete root.dataset.dragging
          if (start.moved) {
            persistGeometry(geometryRef.current)
            const latest = geometryRef.current
            const stored = { ...settings, pinned: true, right: latest.right, bottom: latest.bottom }
            saveWidgetSettings(stored)
            setSettings(stored)
            /**
             * click 在 pointerup 之后才派发，所以这里不能立刻清 dragged 标记
             * ——否则「拖到新位置松手」会被当成一次点击而展开。
             *
             * 但若松手发生在窗口外，浏览器不会补发 click，标记就会留到下一次
             * 真正的点击把它吞掉（表现为「拖完后再点要连点两次」）。下一轮
             * 事件循环兜底清一次：click 早已处理完，没处理掉的也不该再拦。
             */
            setTimeout(() => { dragMovedRef.current = false }, 0)
          }
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }

      const resetPosition = () => {
        const next = { ...settings, pinned: false, autoAvoid: true, right: WIDGET_DEFAULTS.right, bottom: WIDGET_DEFAULTS.bottom }
        saveWidgetSettings(next)
        setSettings(next)
      }

      /**
       * 救命快捷键：把悬浮窗拉回可见位置。
       *
       * 为什么需要：一旦卡片被拖/存到标题栏跑出视口的位置，用户既看不到
       * 标题栏（无法拖回），也点不到设置里的「复位」——只能清 localStorage。
       * 用 Cmd/Ctrl + Shift + Backspace：不与浏览器常用快捷键冲突，
       * 且不依赖鼠标位置（标题栏不可见时也能按）。
       */
      useEffect(() => {
        const onRescue = (event) => {
          const combo = (event?.metaKey === true || event?.ctrlKey === true)
            && event?.shiftKey === true
          if (!combo) return
          if (event?.key !== 'Backspace' && event?.key !== 'Delete') return
          event.preventDefault?.()
          resetPosition()
        }
        const canListen = typeof document !== 'undefined'
          && typeof document.addEventListener === 'function'
        if (canListen) document.addEventListener('keydown', onRescue)
        return () => {
          if (canListen) document.removeEventListener('keydown', onRescue)
        }
      }, [])

      const toggleCollapsed = () => updateSettings({ collapsed: !settings.collapsed })
      const openSite = () => openPanel('suppliers')
      const openStats = () => openPanel('stats')

      const busy = refreshing || probing
      const offline = data !== undefined && typeof error === 'string' && error !== ''
      const heroTokensText = heroReady ? formatCompact(heroTokens) : '—'
      // 直接显示 Host 算出来的数值，不做换算、不带币种符号。
      const heroCostNumber = heroReady
        ? `${formatMoneyText(heroUsd)}${heroUnpriced ? '+' : ''}`
        : null
      const heroCostText = heroCostNumber === null ? '—' : heroCostNumber
      // 不再有「≈ 另一种货币」的换算行。
      const secondaryCostText = null

      // 用户主动隐藏（issue #10）：整块 UI 不渲染。
      // 重新打开走主面板头部的「悬浮窗」开关 —— 必须有那个入口，
      // 否则隐藏后就没有地方能再打开它。
      if (settings.visible === false) return null
      if (hiddenForPanel) return null

      const head = h('div', {
        className: 'tu-float-head',
        // 标题栏只保留双击复位，拖拽改由根元素统一处理（避免两套监听器）
        onDoubleClick: resetPosition,
        title: t('widget.dragHint'),
      },
      h('span', { className: 'tu-float-pulse', 'aria-hidden': true }),
      h('span', { className: 'tu-float-title' }, t('widget.title')),
      h('span', { className: 'tu-float-live' }, offline ? t('widget.offline') : t('widget.live')),
      h('div', { className: 'tu-float-actions' },
        h('button', {
          type: 'button',
          className: 'tu-float-btn',
          title: t('widget.refresh'),
          'aria-label': t('widget.refresh'),
          'data-busy': busy ? 'true' : undefined,
          onClick: () => { void doRefresh() },
        }, h(WidgetIcon, { name: 'refresh' })),
        h('button', {
          type: 'button',
          className: 'tu-float-btn',
          title: t('widget.collapse'),
          'aria-label': t('widget.collapse'),
          onClick: toggleCollapsed,
        }, h(WidgetIcon, { name: 'collapse' })),
        h('button', {
          type: 'button',
          className: 'tu-float-btn',
          title: t('widget.settings'),
          'aria-label': t('widget.settings'),
          onClick: () => setSettingsOpen((open) => !open),
        }, h(WidgetIcon, { name: 'gear' }))))

      const hero = h('div', { className: 'tu-float-hero' },
        h('div', { className: 'tu-float-stat' },
          h('div', { className: 'tu-float-label' }, t('widget.todayTokens')),
          h('div', { className: 'tu-float-value' }, heroTokensText),
          h('div', { className: 'tu-float-sub' }, heroReady ? `${heroCalls} ${t('widget.calls')}` : '—')),
        h('div', { className: 'tu-float-stat' },
          h('div', { className: 'tu-float-label' }, t('widget.todayCost')),
          h('div', { className: 'tu-float-value' },
            heroCostNumber === null ? '—' : heroCostNumber),
          h('div', { className: 'tu-float-sub' },
            secondaryCostText ?? (heroUnpriced ? t('widget.unpriced') : '—'))))

      /**
       * 今日各供应商的花费（没配「模型接入」站点时显示）。
       *
       * 这块原来是「还没有可显示的供应商 / 先去模型接入添加余额」，但用量本来
       * 就跟站点配置没关系 —— 空状态等于把「今天花在谁身上」这条最有用的信息
       * 藏起来了。现在按供应商聚合今日花费，行里只放两列：供应商、花费。
       *
       * 数据完全来自 Host：用量取 byDayModel[today] 的前缀，金额取
       * cost.todayByProvider（未定价的条目 priced=false，行里标「未定价」）。
       */
      const todayProviderRows = (() => {
        if (data === undefined || today === undefined) return []
        const byProvider = new Map()
        const ensure = (provider) => {
          if (!byProvider.has(provider)) {
            byProvider.set(provider, {
              provider, tokens: 0, calls: 0, usd: 0, hasCost: false, priced: false,
            })
          }
          return byProvider.get(provider)
        }
        // 用量：模型桶的键是 `provider/model`，取前缀归并
        for (const [key, counters] of Object.entries(todayModels)) {
          const slash = key.indexOf('/')
          const provider = slash === -1 ? key : key.slice(0, slash)
          const row = ensure(provider)
          row.tokens += Number(counters?.totalTokens) || 0
          row.calls += Number(counters?.calls) || 0
        }
        // 花费：Host 已按供应商算好，直接取
        for (const [provider, entry] of Object.entries(todayCostProviders)) {
          const row = ensure(String(provider))
          row.hasCost = true
          row.usd += Number(entry?.usd) || 0
          row.priced = entry?.priced === true
        }
        const rows = [...byProvider.values()]
          .filter((row) => row.tokens > 0 || row.usd > 0)
          .map((row) => ({
            ...row,
            costText: row.hasCost
              ? (row.priced ? money(row.usd) : t('widget.unpriced'))
              : '—',
            dim: !(row.hasCost && row.priced),
          }))
        // 占比只在「已定价」的行之间算：未定价的没有金额，混进来会把比例算歪
        const pricedTotal = rows.reduce((sum, row) => sum + (row.priced ? row.usd : 0), 0)
        return rows
          .map((row) => ({
            ...row,
            // 显示名（宿主 displayName / 手填），行内用它；路由名进 tooltip
            label: providerLabelOf(data, row.provider),
            hue: providerHue(row.provider),
            /**
             * 用量列：原来每行只有「供应商 + 花费」，看不出谁在烧 token
             * （金额便宜的模型可能用量很大）。补一列紧凑用量，口径与顶部
             * 卡片一致（formatCompact，精确值放 title）。
             */
            tokensText: formatCompact(row.tokens),
            tokensHint: `${formatNumber(row.tokens)} tokens`,
            percent: row.priced && pricedTotal > 0 ? Math.round((row.usd / pricedTotal) * 100) : 0,
          }))
          // 有金额的在前（按金额降序），未定价 / 无价目表的后排（按用量降序）
          .sort((left, right) => {
            const rank = (row) => (row.hasCost ? (row.priced ? 2 : 1) : 0)
            if (rank(left) !== rank(right)) return rank(right) - rank(left)
            return rank(left) === 2 ? right.usd - left.usd : right.tokens - left.tokens
          })
      })()

      const rows = selectedSites.length === 0
        ? (todayProviderRows.length === 0
          ? h('div', { className: 'tu-float-empty' },
            h('strong', null, t('widget.noUsageToday')),
            h('div', null, t('widget.noUsageTodayHint')),
            h('button', {
              type: 'button',
              className: 'tu-float-link',
              style: { marginTop: '6px' },
              onClick: openSite,
            }, `${t('widget.openPanel')} →`))
          : h('div', { className: 'tu-float-rows', 'data-kind': 'today' },
            ...todayProviderRows.map((row) => h('div', {
              key: row.provider,
              className: 'tu-float-row',
              'data-static': 'true',
              'data-dim': row.dim ? 'true' : undefined,
              // 行里显示供应商 + 用量 + 花费；明细（次数 / 路由名）留给悬停提示
              title: [
                row.label === row.provider ? '' : row.provider,
                row.tokensHint,
                `${row.calls} ${t('widget.calls')}`,
              ].filter(Boolean).join(' · '),
              // 色条与占比条都由 CSS 伪元素画，行里只有三项文本
              style: { '--tu-hue': String(row.hue), '--tu-share': `${row.percent}%` },
            },
            h('span', { className: 'tu-float-name' }, row.label),
            h('span', { className: 'tu-float-tokens' }, row.tokensText),
            h('span', {
              className: 'tu-float-amount',
              'data-dim': row.dim ? 'true' : undefined,
            }, row.costText)))))
        : h('div', { className: 'tu-float-rows' },
          ...selectedSites.map((site) => {
            const info = describeSite(site)
            return h('div', {
              key: site.id,
              className: 'tu-float-row',
              role: 'button',
              tabIndex: 0,
              title: info.title,
              onClick: openSite,
              onKeyDown: (event) => {
                if (event?.key === 'Enter' || event?.key === ' ') openSite()
              },
            },
            h('div', { className: 'tu-float-rowtop' },
              h('span', { className: 'tu-float-name' },
                site.label || site.id,
                info.tagLabel === null || info.tagLabel === undefined
                  ? null
                  : h('span', { className: 'tu-float-tag', 'data-kind': info.tagKind }, info.tagLabel)),
              h('span', {
                className: 'tu-float-amount',
                'data-dim': info.dim ? 'true' : undefined,
                'data-level': info.level,
              }, info.value)),
            h('div', { className: 'tu-float-rowsub' }, ...info.parts),
            info.bar === undefined
              ? null
              : h('div', { className: 'tu-float-bar' },
                h('div', {
                  className: 'tu-float-barfill',
                  'data-level': info.barLevel,
                  style: { width: `${info.bar}%` },
                })))
          }))

      const foot = h('div', { className: 'tu-float-foot' },
        h('span', null, `${t('widget.updated')} ${clock}`),
        h('button', { type: 'button', className: 'tu-float-link', onClick: openStats },
          `${t('widget.detail')} →`))

      const card = h('div', { className: 'tu-float-card' },
        head,
        hero,
        rows,
        foot)

      const pill = h('div', {
        className: 'tu-float-pill',
        role: 'button',
        tabIndex: 0,
        /**
         * 折叠态也要能拖。
         *
         * 早先 pill 只绑了 onClick（展开），没法拖动 —— 折叠后想换个位置
         * 必须先展开、拖过去、再折叠，很别扭。这里绑上同一套拖拽处理。
         *
         * 但 pill 的 onClick 是「展开」，与拖拽会冲突：拖完松手会触发 click，
         * 于是「想挪个位置」变成「展开了」。用 onHeadPointerDown 里已有的
         * moved 标记区分 —— 拖动过就不展开。
         */
        // 拖拽守卫的放行标记：药丸自己是 role="button"，没有它 pointerdown
        // 会被当成「点在按钮上」直接 return，表现为收起后拖不动。
        'data-dragself': 'true',
        onPointerDown: onHeadPointerDown,
        onClick: (event) => {
          // 拖动结束时 click 仍会触发，用最近一次拖拽的移动量判断
          if (dragMovedRef.current) {
            dragMovedRef.current = false
            return
          }
          updateSettings({ collapsed: false })
        },
        onKeyDown: (event) => {
          if (event?.key === 'Enter' || event?.key === ' ') updateSettings({ collapsed: false })
        },
        title: t('widget.dragHint'),
      },
      h('span', { className: 'tu-float-pulse', 'aria-hidden': true }),
      h('span', null, `${t('widget.todayShort')} `, h('b', null, heroCostText)),
      h('span', { className: 'tu-float-pillsep' }),
      h('span', { className: 'tu-float-pillsub' }, heroTokensText),
      h('span', { className: 'tu-float-chev' }, '⌃'))

      const settingsPanel = settingsOpen
        ? h('div', { className: 'tu-float-settings' },
          h('div', { className: 'tu-float-sethead' },
            t('widget.settings'),
            h('button', {
              type: 'button',
              className: 'tu-float-btn',
              style: { marginLeft: 'auto' },
              title: t('widget.closeSettings'),
              onClick: () => setSettingsOpen(false),
            }, '✕')),
          h('div', { className: 'tu-float-sethint' }, t('widget.autoHint')),
          h('div', { className: 'tu-float-setlabel' }, t('widget.sites')),
          allSites.length === 0
            ? h('div', { className: 'tu-float-sethint', style: { marginTop: '4px' } }, t('widget.emptyHint'))
            : h('div', null, ...allSites.map((site) => {
              const configured = (site.lastBalance !== null && site.lastBalance !== undefined)
                || site.noPlan === true
                || (typeof site.error === 'string' && site.error !== '')
              const info = describeSite(site)
              const checked = selectedIds.includes(site.id)
              return h('label', {
                key: site.id,
                className: 'tu-float-check',
                'data-disabled': configured ? undefined : 'true',
              },
              h('input', {
                type: 'checkbox',
                checked,
                disabled: !configured,
                onChange: () => toggleSite(site.id),
              }),
              h('span', null, site.label || site.id),
              h('span', { className: 'tu-float-checkval' }, info.value))
            })),
          h('div', { className: 'tu-float-setlabel' }, t('widget.scope')),
          h('div', { className: 'tu-float-seg' },
            h('button', {
              type: 'button',
              className: 'tu-float-segbtn',
              'data-on': settings.scope === 'selected' ? 'true' : undefined,
              onClick: () => updateSettings({ scope: 'selected' }),
            }, t('widget.scopeSelected')),
            h('button', {
              type: 'button',
              className: 'tu-float-segbtn',
              'data-on': settings.scope === 'all' ? 'true' : undefined,
              onClick: () => updateSettings({ scope: 'all' }),
            }, t('widget.scopeAll'))),
          // 币种切换已移除：金额不再换算，留着开关只是死 UI。
          h('label', { className: 'tu-float-check', style: { marginTop: '8px' } },
            h('input', {
              type: 'checkbox',
              checked: settings.autoAvoid,
              onChange: (event) => updateSettings({ autoAvoid: event.target.checked, pinned: false }),
            }),
            h('span', null, t('widget.auto'))),
          h('div', { className: 'tu-float-setrow' },
            h('div', { className: 'tu-float-setlabel' }, settings.pinned ? t('widget.pinned') : ''),
            h('button', {
              type: 'button',
              className: 'tu-float-btn',
              style: { width: 'auto', padding: '0 7px', fontSize: '10.5px' },
              onClick: resetPosition,
            }, t('widget.reset'))),
          /**
           * 隐藏整个悬浮窗（issue #10）。
           *
           * 放在设置面板里是因为这里就是「调整悬浮窗本身」的地方，
           * 用户改完其它选项自然会看到它。隐藏后从主面板头部的
           * 「悬浮窗」开关重新打开 —— 两个入口互为兜底。
           */
          h('div', { className: 'tu-float-setrow' },
            h('button', {
              type: 'button',
              className: 'tu-float-btn',
              style: { width: '100%', padding: '5px 7px', fontSize: '11px' },
              title: t('widget.hideHint'),
              onClick: () => {
                updateSettings({ visible: false })
                setSettingsOpen(false)
              },
            }, t('widget.hide'))))
        : null

      const showSkeleton = status === 'loading' && data === undefined
      return h('div', {
        ref: rootRef,
        className: 'tu-float',
        'data-mode': settings.collapsed ? 'pill' : 'card',
        // 整张卡片都可拖：标题栏万一被别的层盖住 / 落在系统拖拽带里，
        // 用户还能从卡片任意空白处拖走。折叠态不绑，保留「点一下展开」。
        onPointerDown: settings.collapsed ? undefined : onHeadPointerDown,
        'data-overlap': geometry.overlap ? 'true' : undefined,
        style: {
          right: `${geometry.right}px`,
          bottom: `${geometry.bottom}px`,
          '--tu-float-w': `${geometry.width}px`,
        },
      },
      showSkeleton
        ? h('div', { className: 'tu-float-card' },
          h('div', { className: 'tu-float-head' },
            h('span', { className: 'tu-float-pulse', 'aria-hidden': true }),
            h('span', { className: 'tu-float-title' }, t('widget.title')),
            h('span', { className: 'tu-float-live' }, t('widget.loading'))),
          h('div', { className: 'tu-float-hero' },
            h('div', { className: 'tu-float-stat' },
              h('div', { className: 'tu-float-skeleton', 'data-w': '50' }),
              h('div', { className: 'tu-float-skeleton', 'data-w': '70' })),
            h('div', { className: 'tu-float-stat' },
              h('div', { className: 'tu-float-skeleton', 'data-w': '50' }),
              h('div', { className: 'tu-float-skeleton', 'data-w': '70' }))),
          h('div', { className: 'tu-float-rows' },
            h('div', { className: 'tu-float-row' },
              h('div', { className: 'tu-float-skeleton', 'data-w': '70' }),
              h('div', { className: 'tu-float-skeleton', 'data-w': '50' }))))
        : settings.collapsed ? pill : card,
      settingsOpen ? settingsPanel : null)
    }

    //#endregion

    /**
     * 订阅额度页的展示层。
     *
     * 纯组件：数据、忙碌标记与动作都由父组件注入。这样页面状态挂在面板
     * 组件上（与模型接入页一致），不必再引入第二套数据订阅。
     *
     * 百分比永远以服务器为准；本页只做「按本地额度消耗占比拆分」和
     * 「反推 1% 的当量」，不自己重算百分比。
     */
    function QuotaPage({
      t, locale, data, error, busy, notice, onPlan, onRefresh, onCalibrate,
      selectedModel, onPickModel,
    }) {
      const site = data?.site
      const factors = data?.factors ?? {}
      const needsCalibration = data !== undefined && data.plan !== 'go' && Object.keys(factors).length === 0

      const resetLabel = (resetsAt) => {
        const stamp = Number(resetsAt)
        if (!Number.isFinite(stamp) || stamp <= 0) return ''
        const remain = stamp - Date.now()
        if (remain <= 0) return t('quota.stale')
        const days = Math.floor(remain / 86_400_000)
        const hours = Math.floor((remain % 86_400_000) / 3_600_000)
        const minutes = Math.floor((remain % 3_600_000) / 60_000)
        let relative
        if (days > 0) relative = `${days}${t('unit.day')} ${hours}${t('unit.hour')}`
        else if (hours > 0) relative = `${hours}${t('unit.hour')} ${minutes}${t('unit.minute')}`
        else relative = `${minutes}${t('unit.minute')}`
        return `${relative} ${t('quota.resetsIn')}`
      }

      const card = (window) => {
        const percent = Number(window.percent)
        const hasPercent = Number.isFinite(percent)
        const level = !hasPercent ? 'ok' : percent >= 95 ? 'danger' : percent >= 75 ? 'warn' : 'ok'
        const rate = []
        if (window.perPct?.usd !== undefined) rate.push(`$${formatMoneyText(window.perPct.usd)}`)
        if (window.perPct?.tokens !== undefined) rate.push(`${formatCompact(window.perPct.tokens)} token`)
        return h('section', { className: 'tu-qcard', key: window.key },
          h('div', { className: 'tu-qcard-head' },
            h('span', { className: 'tu-qcard-title' }, t(`quota.window.${window.key}`)),
            h('span', { className: 'tu-qcard-reset' }, resetLabel(window.resetsAt)),
          ),
          h('div', { className: 'tu-qcard-main' },
            h('span', { className: 'tu-qcard-pct' }, hasPercent ? `${Math.round(percent)}%` : '—'),
            h('div', { className: 'tu-qcard-side' },
              hasPercent
                ? h('span', null, `${t('quota.remaining')} ${Math.max(0, Math.round(100 - percent))}%`)
                : null,
              rate.length > 0
                ? h('span', { className: 'tu-qcard-rate' }, `${t('quota.perPct')} ≈ ${rate.join(' ≈ ')}`)
                : null,
            ),
          ),
          h('div', { className: 'tu-qbar' },
            h('div', {
              className: 'tu-qbar-fill',
              'data-level': level,
              style: { width: `${hasPercent ? Math.max(0, Math.min(100, percent)) : 0}%` },
            }),
          ),
          window.models.length === 0
            ? h('div', { className: 'tu-qempty' }, t('quota.noModels'))
            : h('table', { className: 'tu-qtable' },
              h('thead', null, h('tr', null,
                h('th', null, t('quota.model')),
                h('th', null, t('quota.tokens')),
                h('th', null, t('quota.allowance')),
                h('th', null, t('quota.share')),
                h('th', null, t('quota.monthlyCap')),
              )),
              h('tbody', null, window.models.map((row) => h('tr', { key: row.model },
                h('td', { className: 'tu-qtable-model', title: row.model }, row.model),
                h('td', {
                  title: locale === 'en'
                    ? `Input ${formatCompact(row.inputTokens ?? 0)} · Output ${formatCompact(row.outputTokens ?? 0)} · Cache read ${formatCompact(row.cacheReadTokens ?? 0)}`
                    : `输入 ${formatCompact(row.inputTokens ?? 0)} · 输出 ${formatCompact(row.outputTokens ?? 0)} · 缓存读 ${formatCompact(row.cacheReadTokens ?? 0)}`,
                }, formatCompact(row.tokens)),
                h('td', null, `$${formatMoneyText(row.allowance)}`),
                h('td', null,
                  `${Math.round((row.share ?? 0) * 100)}%`,
                  Number.isFinite(row.points)
                    ? h('span', { className: 'tu-qtable-dim' }, ` · ${row.points.toFixed(1)}${t('quota.points')}`)
                    : null,
                ),
                h('td', null, Number.isFinite(row.monthlyUsedPct) ? `${row.monthlyUsedPct.toFixed(1)}%` : '—'),
              ))),
            ),
          window.partial === true
            ? h('div', { className: 'tu-qnote' }, t('quota.partial'))
            : null,
        )
      }

      /**
       * 单模型额度换算：把窗口额度按三种极端构成和「你的实际构成」折算成 token。
       * 选中模型默认取本周消耗最多的那个——通常是用户最关心的。
       */
      const capacitySection = () => {
        const catalog = data?.catalog ?? []
        if (catalog.length === 0) return null
        const weeklyTop = (data.windows ?? []).find((item) => item.key === 'weekly')?.models?.[0]?.model
        const selected = catalog.some((item) => item.model === selectedModel)
          ? selectedModel
          : (weeklyTop ?? catalog[0].model)
        const capacity = data.modelCapacity?.[selected]
        if (capacity === undefined) return null
        const comp = capacity.composition
        const compositionText = comp === null || comp === undefined
          ? t('quota.capacityNoComposition')
          : `${t('quota.capacityComposition')}：${t('quota.capacityInput')} ${Math.round((comp.inputTokens / comp.tokens) * 100)}% · ${t('quota.capacityOutput')} ${Math.round((comp.outputTokens / comp.tokens) * 100)}% · ${t('quota.capacityCache')} ${Math.round((comp.cacheReadTokens / comp.tokens) * 100)}%`
            + (comp.cacheWriteTokens > 0 ? ` · ${Math.round((comp.cacheWriteTokens / comp.tokens) * 100)}% write` : '')
            + `（${comp.calls} ${t('quota.capacityCalls')}）`
        const cell = (value) => (Number.isFinite(value) ? formatCompact(value) : '—')
        return h('section', { className: 'tu-qcap' },
          h('div', { className: 'tu-qcap-head' },
            h('div', null,
              h('h3', { className: 'tu-qcap-title' }, t('quota.capacityTitle')),
              h('div', { className: 'tu-qcap-sub' }, t('quota.capacityHint')),
            ),
            h('select', {
              className: 'tu-input tu-select tu-qcap-select',
              value: selected,
              onChange: (event) => onPickModel?.(event.target.value),
              'aria-label': t('quota.capacityTitle'),
            }, catalog.map((item) => h('option', {
              key: item.model, value: item.model,
            }, `${item.model} · $${formatMoneyText(item.cap)}`))),
          ),
          h('div', { className: 'tu-qcap-meta' },
            `${t('quota.capacityMonthly')} $${formatMoneyText(capacity.cap)} · ${t('quota.capacityFactor')} ${capacity.factor.toFixed(2)}×`,
            capacity.peak ? ` · ${t('quota.capacityPeak')}` : null,
          ),
          h('table', { className: 'tu-qtable' },
            h('thead', null, h('tr', null,
              h('th', null, t('quota.capacityWindow')),
              h('th', null, t('quota.capacityBudget')),
              h('th', null, t('quota.capacityInput')),
              h('th', null, t('quota.capacityOutput')),
              h('th', null, t('quota.capacityCache')),
              h('th', null, t('quota.capacityMixed')),
            )),
            h('tbody', null, capacity.windows.map((window) => h('tr', { key: window.key },
              h('td', null, t(`quota.window.${window.key}`)),
              h('td', null, `$${formatMoneyText(window.budget)}`),
              h('td', null, cell(window.tokens.input)),
              h('td', null, cell(window.tokens.output)),
              h('td', null, cell(window.tokens.cacheRead)),
              h('td', {
                className: 'tu-qcap-mixed',
                title: window.remaining?.tokens === undefined
                  ? undefined
                  : `${t('quota.capacityRemaining')} ${window.remaining.percent}% ≈ ${formatCompact(window.remaining.tokens)} token`,
              }, cell(window.tokens.mixed)),
            ))),
          ),
          h('div', { className: 'tu-qcap-note' }, compositionText),
          capacity.tiered ? h('div', { className: 'tu-qcap-note' }, t('quota.capacityTier')) : null,
        )
      }

      const header = h('div', { className: 'tu-quota-headbar' },
        h('div', null,
          h('h2', { className: 'tu-quota-title' }, t('quota.title')),
          h('div', { className: 'tu-quota-sub' }, t('quota.subtitle')),
        ),
      )

      if (data === undefined) {
        return h('div', { className: 'tu-quota-page' }, header,
          error === undefined
            ? h('div', { className: 'tu-empty' }, h('span', { className: 'tu-spinner' }), t('loading'))
            : h('div', { className: 'tu-error' },
              `${t('error')}：${error}`,
              h('button', { type: 'button', className: 'tu-button', onClick: onRefresh }, t('retry'))),
        )
      }
      if (site === null || site === undefined) {
        return h('div', { className: 'tu-quota-page' }, header,
          h('div', { className: 'tu-empty' },
            h('div', null, t('quota.empty')),
            h('div', { className: 'tu-empty-hint' }, t('quota.emptyHint')),
          ))
      }

      const notes = []
      if (notice !== '' && notice !== undefined) notes.push(h('div', { className: 'tu-quota-notice', key: 'notice' }, notice))
      if (needsCalibration) {
        notes.push(h('div', { className: 'tu-quota-warn', key: 'calibrate' },
          `${t('quota.uncalibrated')}（${t('quota.planHint')}）`))
      }
      if (data.backfilling) notes.push(h('div', { className: 'tu-quota-notice', key: 'scan' }, t('quota.backfilling')))

      return h('div', { className: 'tu-quota-page' },
        header,
        h('div', { className: 'tu-quota-toolbar' },
          h('label', { className: 'tu-quota-plan' },
            h('span', null, t('quota.plan')),
            h('select', {
              className: 'tu-input tu-select',
              value: data.plan,
              disabled: busy !== '' && busy !== undefined,
              onChange: onPlan,
            }, (data.plans ?? []).map((plan) => h('option', {
              key: plan.id, value: plan.id,
            }, `${plan.label} · $${plan.priceUsd}/mo`))),
          ),
          h('button', {
            type: 'button', className: 'tu-button', disabled: busy !== '' && busy !== undefined, onClick: onRefresh,
          }, busy === 'refresh' ? t('quota.refreshing') : t('quota.refresh')),
          h('button', {
            type: 'button',
            className: 'tu-button tu-button-primary',
            disabled: busy !== '' && busy !== undefined,
            onClick: onCalibrate,
            title: t('quota.calibrateHint'),
          }, busy === 'probe' ? t('quota.calibrating') : t('quota.calibrate')),
        ),
        h('div', { className: 'tu-quota-meta' },
          `${site.label} · ${t('quota.granularity')}`,
        ),
        notes,
        h('div', { className: 'tu-quota-grid' }, (data.windows ?? []).map(card)),
        capacitySection(),
        h('div', { className: 'tu-qnote' }, t('quota.footnote')),
      )
    }

    function TokenUsagePanel(props) {
      // 刷新间隔：从 localStorage 恢复用户上次的选择，读不到就用默认值。
      const [refreshMs, setRefreshMs] = useState(() => {
        try {
          const saved = window.localStorage?.getItem(REFRESH_STORAGE_KEY)
          if (saved !== null && saved !== undefined) {
            const parsed = Number(saved)
            if (Number.isFinite(parsed) && parsed >= 0) return parsed
          }
        } catch { /* 隐私模式下 localStorage 可能抛错 */ }
        return DEFAULT_REFRESH_MS
      })
      const changeRefresh = (next) => {
        setRefreshMs(next)
        try {
          window.localStorage?.setItem(REFRESH_STORAGE_KEY, String(next))
        } catch { /* 存不了就只在本次生效 */ }
      }

      const { status, data, error, refreshing, refresh } = useSummary(refreshMs)
      /**
       * 时间范围默认「今日」。
       *
       * 早先默认「全部」：每次点侧边栏进来看到的都是历史累计，而用户真正
       * 关心的是「今天用了多少」，还得每次手动切一下。面板每次打开都是新挂载，
       * 所以改初值即可；切到别的范围仍然只在本次打开内生效，不会写到 localStorage。
       */
      const [range, setRange] = useState('today')
      // 图表模式：合并一张图承载总量 / 命中率两种视角，省下纵向空间。
      const [chartMode, setChartMode] = useState('total')
      // 明细表当前视图：一次只显示一张表，用标签切换，取代纵向堆叠。
      const [tableView, setTableView] = useState('provider')
      /**
       * 模型筛选（可多选）：元素是 `provider/model` 路由键，空数组 = 全部。
       *
       * 为什么不再按「模型名」筛：同一个模型名常挂在多家供应商下
       * （deepseek-v4.1-flash 就有 4 条路由），按名字选会把不同渠道的用量、
       * 成本、成功率糊在一起。参考图的口径是一行一个供应商，筛选也必须能
       * 落到具体渠道上 —— 所以下拉改成「供应商 → 该供应商的模型」两级。
       */
      const [selectedRoutes, setSelectedRoutes] = useState([])
      // 下拉是否展开。
      const [modelMenuOpen, setModelMenuOpen] = useState(false)
      const dropdownRef = useRef(null)
      // 定价面板（未定价 / 通用价 / 已补价）是否展开。默认折叠：那一排 chip
      // 在模型多时会折成两三行，把页签和指标卡挤下去。
      const [pricingOpen, setPricingOpen] = useState(false)
      const pricingRef = useRef(null)

      // 点击组件外部 / 按 Esc 时收起下拉。
      // 用户不必先回到箭头那里再点一次——这是常见交互预期。
      useEffect(() => {
        if (!modelMenuOpen) return undefined
        const onDocClick = (event) => {
          const host = dropdownRef.current
          if (host === null || host === undefined) return
          // contains 判断点击是否落在下拉内部；内部点击由菜单自己处理。
          if (typeof host.contains === 'function' && host.contains(event?.target)) return
          setModelMenuOpen(false)
        }
        const onKey = (event) => {
          if (event?.key === 'Escape') setModelMenuOpen(false)
        }
        document.addEventListener('mousedown', onDocClick)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDocClick)
          document.removeEventListener('keydown', onKey)
        }
      }, [modelMenuOpen])
      // 定价面板同一套「点外面 / Esc 收起」行为。
      useEffect(() => {
        if (!pricingOpen) return undefined
        const onDocClick = (event) => {
          const host = pricingRef.current
          if (host === null || host === undefined) return
          if (typeof host.contains === 'function' && host.contains(event?.target)) return
          setPricingOpen(false)
        }
        const onKey = (event) => {
          if (event?.key === 'Escape') setPricingOpen(false)
        }
        document.addEventListener('mousedown', onDocClick)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDocClick)
          document.removeEventListener('keydown', onKey)
        }
      }, [pricingOpen])
      // 「按日期」表的时间范围与分页。日期多时一次全渲染会很卡，
      // 所以默认每页 20 条，且允许按起止日期收窄。
      const [dayFrom, setDayFrom] = useState('')
      const [dayTo, setDayTo] = useState('')
      const [page, setPage] = useState(0)
      // 成本显示货币：默认 USD，点击卡片换算 RMB（用户明确要求）。
      const [currency, setCurrency] = useState('usd')
      // 补价弹窗：{ model, input, output } 或 null
      const [priceDialog, setPriceDialog] = useState(null)
      // 余额页：站点列表、探测中标记、手动配置表单
      const [balanceState, setBalanceState] = useState({ sites: [], discovered: [] })
      const [balanceProbing, setBalanceProbing] = useState('')
      const [balanceForm, setBalanceForm] = useState(null)
      // 别名管理：{ raw, display } 或 null（null 表示面板关闭）
      const [aliasForm, setAliasForm] = useState(null)
      // 顶层视图：统计 / 供应商。供应商是完整页面，不是明细里的标签。
      const [topView, setTopView] = useState('stats')
      /**
       * 悬浮窗打开的面板页签。
       *
       * 面板可能还没挂载（用户停在会话页），所以除了监听事件，还要读一次
       * 模块级槽位——只发事件会在挂载前丢掉。
       */
      useEffect(() => {
        const applyView = (view) => {
          if (view === 'suppliers') setTopView('suppliers')
          else if (view === 'stats') setTopView('stats')
          else if (view === 'quota') setTopView('quota')
        }
        const takePendingView = () => {
          const pending = MODULE_VIEW_REQUEST.current
          MODULE_VIEW_REQUEST.current = null
          if (pending === null || pending === undefined) return null
          // 过期请求直接丢：那是一次没兑现的打开尝试，不该影响下次打开。
          if (Date.now() - pending.at > MODULE_VIEW_REQUEST_TTL_MS) return null
          return typeof pending.view === 'string' ? pending.view : null
        }
        const pending = takePendingView()
        if (pending !== null) {
          applyView(pending)
        }
        const onView = (event) => {
          const view = event?.detail?.view
          if (typeof view !== 'string') return
          if (MODULE_VIEW_REQUEST.current?.view === view) MODULE_VIEW_REQUEST.current = null
          applyView(view)
        }
        const canListen = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        if (canListen) window.addEventListener(WIDGET_VIEW_EVENT, onView)
        return () => {
          if (canListen) window.removeEventListener(WIDGET_VIEW_EVENT, onView)
        }
      }, [])
      // 供应商编辑表单：null 表示关闭
      /**
       * 悬浮窗显隐（issue #10）。
       *
       * 主面板是隐藏后唯一的唤回入口 —— 悬浮窗隐藏时它自己也看不见了。
       * 初值从同一份 localStorage 读，与悬浮窗组件共用配置。
       */
      const [widgetVisible, setWidgetVisible] = useState(() => readWidgetSettings().visible !== false)
      const toggleWidgetVisible = () => {
        setWidgetVisible((current) => {
          const next = current !== true
          try {
            const settings = readWidgetSettings()
            saveWidgetSettings({ ...settings, visible: next })
            // 通知悬浮窗组件立即响应，不必等页面刷新
            window.dispatchEvent(new CustomEvent(WIDGET_VISIBLE_EVENT, { detail: { visible: next } }))
          } catch { /* 隐私模式下只在本次生效 */ }
          return next
        })
      }
      const [supplierForm, setSupplierForm] = useState(null)
      /**
       * 预算编辑表单。
       *
       * null 表示还没打开过；打开时从 `data.config.budget` 初始化一份副本，
       * 用户改的是副本，点「保存预算」才写回 Host —— 中途取消不会影响已存配置。
       */
      const [budgetForm, setBudgetForm] = useState(null)
      /**
       * 跨年时的年份筛选（null = 不限年份）。
       *
       * 只在数据真的跨年时才显示选择器 —— 单一年份里放个「按年」下拉是噪音。
       */
      const [selectedYear, setSelectedYear] = useState(null)
      const [budgetBusy, setBudgetBusy] = useState(false)
      const [budgetNotice, setBudgetNotice] = useState('')
      // 查看某个供应商的模型清单：{ siteId, label, models } 或 null
      const [modelsDialog, setModelsDialog] = useState(null)
      const [supplierBusy, setSupplierBusy] = useState('')
      const [supplierNotice, setSupplierNotice] = useState({ kind: '', text: '' })
      const PAGE_SIZE = 20

      /**
       * 把原始模型名换成显示名。
       *
       * 明细表、占比图、趋势图、筛选器都要用同一套映射，否则同一个模型在不同
       * 视图里叫不同名字，看起来像两条独立记录。
       * （定义在这里是因为筛选器要先用它，后面的视图再复用同一个回调。）
       */
      const displayModel = useCallback((rawName) => {
        if (typeof rawName !== 'string') return rawName
        const aliases = data?.modelAliases ?? {}
        return aliases[rawName] ?? rawName
      }, [data])

      /**
       * 筛选下拉的两级结构：供应商 → 该供应商下的具体模型（路由）。
       *
       * 数据源必须用 `byModel`（`provider/model` 路由级），不能用 byModelName：
       * 后者跨供应商合并，同名模型会糊成一条，用户就选不到「星辰的
       * gpt-6.1-sol」，看起来像「只有几个模型」。
       *
       * 还要并上 `providerCatalog`：DSH「模型」页里刚新增、还没有任何调用的
       * 供应商与模型不会有 `byModel` 记录，只在用量里找的话用户就看不到它们。
       * 这类条目 `unused: true`，下拉里显示「未使用」而不是 0。
       */
      const modelGroups = useMemo(() => {
        const byModel = data?.byModel ?? {}
        const groups = new Map()
        for (const [key, counters] of Object.entries(byModel)) {
          const slash = key.indexOf('/')
          const route = slash === -1 ? key : key.slice(0, slash)
          const model = slash === -1 ? key : key.slice(slash + 1)
          if (!groups.has(route)) {
            groups.set(route, {
              route,
              // 显示名（宿主 displayName / 手填）；路由名留在 title 里
              label: providerLabelOf(data, route),
              tokens: 0,
              items: [],
            })
          }
          const group = groups.get(route)
          const tokens = Number(counters?.totalTokens) || 0
          group.tokens += tokens
          group.items.push({
            key,
            model,
            label: displayModel(model),
            tokens,
          })
        }
        // 宿主里已配置、但还没有用量的供应商 / 模型
        const catalog = Array.isArray(data?.providerCatalog) ? data.providerCatalog : []
        for (const provider of catalog) {
          const route = typeof provider?.route === 'string' ? provider.route : ''
          if (route === '') continue
          if (!groups.has(route)) {
            groups.set(route, {
              route,
              label: providerLabelOf(data, route),
              tokens: 0,
              items: [],
            })
          }
          const group = groups.get(route)
          const known = new Set(group.items.map((item) => item.key))
          for (const model of provider.models ?? []) {
            const id = typeof model?.id === 'string' ? model.id : ''
            if (id === '') continue
            const key = `${route}/${id}`
            if (known.has(key)) continue
            known.add(key)
            group.items.push({
              key,
              model: id,
              label: displayModel(model?.name ?? id),
              tokens: 0,
              unused: true,
            })
          }
        }
        return [...groups.values()]
          .map((group) => ({
            ...group,
            // 组内按用量降序；同样没有用量时按名字排，保证顺序稳定
            items: group.items.sort((a, b) => b.tokens - a.tokens
              || (a.unused === b.unused ? 0 : a.unused === true ? 1 : -1)
              || String(a.label).localeCompare(String(b.label), 'zh')),
          }))
          // 配置里只声明了供应商、还没加模型时不给空分组
          .filter((group) => group.items.length > 0)
          .sort((a, b) => b.tokens - a.tokens
            || String(a.label).localeCompare(String(b.label), 'zh'))
      }, [data, displayModel])

      const toggleRoute = (routeKey) => {
        setSelectedRoutes((current) => (current.includes(routeKey)
          ? current.filter((item) => item !== routeKey)
          : [...current, routeKey]))
      }

      /** 选了「全部模型」等价于清空筛选，并收起下拉。 */
      const pickAllModels = () => {
        setSelectedRoutes([])
        setModelMenuOpen(false)
      }

      /** 组头三态：none / some / all（决定 ✓ 还是 −）。 */
      const groupStateOf = (group) => {
        const picked = group.items.filter((item) => selectedRoutes.includes(item.key)).length
        if (picked === 0) return 'none'
        return picked === group.items.length ? 'all' : 'some'
      }

      /** 点供应商名 = 全选 / 取消该供应商下的全部模型。 */
      const toggleGroup = (group) => {
        const keys = group.items.map((item) => item.key)
        const allPicked = keys.every((key) => selectedRoutes.includes(key))
        setSelectedRoutes((current) => {
          const rest = current.filter((key) => !keys.includes(key))
          return allPicked ? rest : [...rest, ...keys]
        })
      }

      /** 单个路由的展示名：`供应商显示名 / 模型显示名`（按钮与图表图例共用）。 */
      const routeLabelOf = useCallback((routeKey) => {
        const slash = routeKey.indexOf('/')
        if (slash === -1) return routeKey
        const route = routeKey.slice(0, slash)
        const model = routeKey.slice(slash + 1)
        return `${providerLabelOf(data, route)} / ${displayModel(model)}`
      }, [data, displayModel])

      const chartModes = [
        { id: 'total', labelKey: 'chart.mode.total' },
        { id: 'cache', labelKey: 'chart.mode.cache' },
        { id: 'compose', labelKey: 'chart.mode.compose' },
        { id: 'model', labelKey: 'chart.mode.model' },
        { id: 'cost', labelKey: 'chart.mode.cost' },
      ]

      /** 保存模型别名（display 为空表示清除）。 */
      const saveAlias = useCallback(async (raw, display) => {
        try {
          const response = await fetch(PRICING_ALIAS_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ model: raw, alias: display === '' ? null : display }),
          })
          if (!response.ok) return
          setAliasForm(null)
          void refresh()
        } catch { /* 忽略：用户可重试 */ }
      }, [refresh])

      /**
       * 保存「路由 → 显示名」的手填覆盖。
       *
       * 传空串 = 清掉手填名，回落到宿主 displayName / 路由名。
       * 只影响展示：聚合键、补价作用域、计费仍用路由名。
       */
      const saveProviderName = useCallback(async (route, name) => {
        // 组件的 `t` 在更后面才绑定（先注册的副作用先跑），这里直接用 props。
        const translate = typeof props?.t === 'function' ? props.t : (key) => key
        try {
          const response = await fetch(PROVIDER_NAME_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ provider: route, name }),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`)
          setSupplierNotice({ kind: 'ok', text: translate('providerName.saved') })
          void refresh()
        } catch (error) {
          setSupplierNotice({
            kind: 'error',
            text: `${translate('providerName.saveFail')}：${error?.message ?? error}`,
          })
        }
      }, [refresh, props?.t])

      /** 读取余额站点列表与自动发现的端点。 */
      const loadBalance = useCallback(async () => {
        try {
          const response = await fetch(BALANCE_ROUTE, {
            headers: { accept: 'application/json' }, credentials: 'same-origin',
            cache: 'no-store',
          })
          if (!response.ok) return
          const body = await response.json()
          setBalanceState({
            sites: Array.isArray(body.sites) ? body.sites : [],
            discovered: Array.isArray(body.discovered) ? body.discovered : [],
          })
        } catch { /* 余额是辅助信息，加载失败不该影响主页面 */ }
      }, [])

      /** 查询某个站点的余额。 */
      const probeSite = useCallback(async (id) => {
        setBalanceProbing(id)
        try {
          const response = await fetch(BALANCE_PROBE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ id }),
          })
          const body = await response.json().catch(() => ({}))
          if (Array.isArray(body.sites)) {
            setBalanceState((previous) => ({ ...previous, sites: body.sites }))
          }
        } catch { /* 结果已记录在站点上，下次刷新可见 */ }
        finally { setBalanceProbing('') }
      }, [])






      /** 保存站点配置。 */
      const saveSite = useCallback(async (input) => {
        try {
          const response = await fetch(BALANCE_SITE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(input),
          })
          const body = await response.json().catch(() => ({}))
          if (Array.isArray(body.sites)) {
            setBalanceState((previous) => ({ ...previous, sites: body.sites }))
          }
          setBalanceForm(null)
        } catch { /* 静默：用户可重试 */ }
      }, [])

      /** 移除站点。 */
      const removeSite = useCallback(async (id) => {
        try {
          const response = await fetch(BALANCE_REMOVE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ id }),
          })
          const body = await response.json().catch(() => ({}))
          if (Array.isArray(body.sites)) {
            setBalanceState((previous) => ({ ...previous, sites: body.sites }))
          }
        } catch { /* 同上 */ }
      }, [])

      /**
       * 保存手工补价与分组倍率。
       *
       * 补价的键必须是**去掉 provider 前缀的模型名**：Host 侧
       * resolvePrice(modelName, …) 用模型名查 override，而 store.byModel 的键
       * 是 provider/model。早先这里直接提交了完整键 —— 保存成功却永远匹配不
       * 上，成本照旧是 0，这正是「补价不生效」的根因。
       *
       * 现在提交 `{model, provider, price}` 三段：`provider` 非空表示只给这条
       * 渠道定价（Host 写进 providerOverrides），为空则是通用价。同名的模型
       * 挂在多条渠道上时资费往往不同，只按模型名补价会让所有渠道共用一个价格。
       *
       * 分组倍率走独立接口且是**供应商级**的（Host 按 provider 取倍率），
       * 传空或 1 表示取消。
       */
      const savePriceOverride = useCallback(async (dialog, options = {}) => {
        try {
          const perM = (value) => {
            if (value === '' || value === undefined || value === null) return undefined
            const number = Number(value)
            return Number.isFinite(number) && number >= 0 ? number / 1e6 : undefined
          }
          const input = perM(dialog.input)
          const output = perM(dialog.output)
          const cacheRead = perM(dialog.cacheRead)
          const price = (input === undefined && output === undefined && cacheRead === undefined)
            ? null
            : {
              input: input ?? 0,
              output: output ?? 0,
              ...(cacheRead === undefined ? {} : { cacheRead }),
            }
          // 峰谷定价：按「星期 + 时段」算第二套价格。
          if (dialog.peakOn === true && price !== null) {
            const offInput = perM(dialog.offInput)
            const offOutput = perM(dialog.offOutput)
            if (offInput === undefined || offOutput === undefined) {
              throw new Error('启用峰谷定价时，请填好第二套价格（输入与输出）')
            }
            const rows = (Array.isArray(dialog.offRows) ? dialog.offRows : []).map((row) => ({
              days: Array.isArray(row.days) ? row.days : [],
              start: row.start,
              end: row.end,
              allDay: row.allDay === true,
            }))
            const mode = dialog.peakMode === 'peak' ? 'peak' : 'off'
            const windows = peakWindowsFromRows(rows, mode)
            if (windows.length === 0) {
              throw new Error(mode === 'peak'
                ? '这些时段把全部时间都占满了，等于没有峰谷之分：请至少留出一段「谷时」'
                : '峰谷时段不能为空：请至少填一个有效时段')
            }
            const offset = -new Date().getTimezoneOffset()
            const offCacheRead = perM(dialog.offCacheRead)
            price.offPeak = {
              input: offInput,
              output: offOutput,
              ...(offCacheRead === undefined ? {} : { cacheRead: offCacheRead }),
              // 窗口按**本地时钟**原样存，utcOffsetMinutes 记录这个本地时钟
              // 相对 UTC 的偏移；isOffPeak 会把 UTC 时刻平移成当地时间再比对。
              windows,
              utcOffsetMinutes: offset,
              definedAs: mode,
              editorRows: rows,
            }
          }
          const response = await fetch(PRICING_OVERRIDE_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
              model: dialog.modelName,
              // 空串 = 通用价；非空 = 只对这条渠道生效
              provider: dialog.provider ?? '',
              price,
            }),
          })
          if (!response.ok) {
            const body = await response.json().catch(() => ({}))
            throw new Error(body.error ?? `HTTP ${response.status}`)
          }
          if (!options.skipMultiplier && dialog.provider !== '') {
            const raw = dialog.multiplier === '' ? 1 : Number(dialog.multiplier)
            if (!Number.isFinite(raw) || raw < 0) throw new Error('分组倍率不是有效数字')
            const multiplierResponse = await fetch(PRICING_MULTIPLIER_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({
                provider: dialog.provider,
                multiplier: raw > 0 && raw !== 1 ? raw : null,
              }),
            })
            if (!multiplierResponse.ok) {
              const body = await multiplierResponse.json().catch(() => ({}))
              throw new Error(body.error ?? `HTTP ${multiplierResponse.status}`)
            }
          }
          setPriceDialog(null)
          void refresh()
        } catch (error) {
          /**
           * 失败必须写在补价弹窗自己身上。
           *
           * 早先这里的 catch 把错误塞进了别的组件状态，所以补价失败的表现
           * 是「点了保存没反应」。
           */
          const message = error?.message ?? String(error)
          setPriceDialog((current) => (current === null ? null : { ...current, error: message }))
        }
      }, [refresh])

      /**
       * 打开补价弹窗：把 provider/model 拆成「补价键」与「倍率键」，并预填现值。
       *
       * 三层口径：
       *   providerOverrides[provider][model]  渠道专属价（最高优先）
       *   overrides[model]                    通用价（老数据、跨渠道共用）
       *   都没有 → 未定价
       * 弹窗始终带着真实 provider，保存时据此决定写哪一层；scope 记录当前
       * 预填值来自哪一层，供弹窗说明「继承 / 专属 / 未定价」。
       */
      const openPriceDialog = useCallback((modelKey) => {
        const slash = modelKey.indexOf('/')
        // 空串 = 没有渠道信息（只有模型名），此时只能编辑通用价
        const provider = slash === -1 ? '' : modelKey.slice(0, slash)
        const providerKnown = provider !== '' && data?.byProvider?.[provider] !== undefined
        const modelName = slash === -1 ? modelKey : modelKey.slice(slash + 1)
        const book = data?.cost?.priceBook ?? {}
        const scoped = provider === '' ? undefined : book.providerOverrides?.[provider]?.[modelName]
        const shared = book.overrides?.[modelName]
        const existing = scoped ?? shared
        const scope = scoped !== undefined ? 'provider' : (shared !== undefined ? 'model' : 'none')
        const perM = (value) => (value === undefined || value === null
          ? ''
          : String(Math.round(Number(value) * 1e12) / 1e6))
        const multiplier = providerKnown ? book.multipliers?.[provider] : undefined
        // 峰谷价：优先还原编辑器行（星期 + 时段），老数据从 windows 反推。
        const offPeak = existing?.offPeak
        const peakMode = offPeak?.definedAs === 'peak' ? 'peak' : 'off'
        const offRows = peakRowsFromStored(offPeak)
        setPriceDialog({
          model: modelKey,
          modelName,
          provider,
          providerKnown,
          // 展示用：标题与说明里的供应商名走显示名，保存仍用 hostModel.provider
          providerLabel: provider === '' ? '' : providerLabelOf(data, provider),
          displayKey: provider === '' ? modelName : `${providerLabelOf(data, provider)}/${modelName}`,
          scope,
          error: '',
          input: existing === undefined ? '' : perM(existing.input),
          output: existing === undefined ? '' : perM(existing.output),
          cacheRead: existing === undefined ? '' : perM(existing.cacheRead),
          multiplier: Number.isFinite(multiplier) ? String(multiplier) : '1',
          peakOn: offPeak !== undefined,
          peakMode,
          offRows,
          offInput: offPeak === undefined ? '' : perM(offPeak.input),
          offOutput: offPeak === undefined ? '' : perM(offPeak.output),
          offCacheRead: offPeak === undefined ? '' : perM(offPeak.cacheRead),
        })
      }, [data])

      /** 触发价目表刷新（Host 是异步的，稍后自动重取快照）。 */
      const refreshPricing = useCallback(async () => {
        try {
          await fetch(PRICING_REFRESH_ROUTE, {
            method: 'POST', headers: { accept: 'application/json' }, credentials: 'same-origin',
          })
          // 拉取要几秒，稍等再刷新快照
          setTimeout(() => { void refresh() }, 4000)
        } catch { /* 忽略：轮询会补上 */ }
      }, [refresh])

      // 进入余额视图时才加载（避免每次打开面板都多一个请求）。
      useEffect(() => {
        if (tableView === 'balance') void loadBalance()
      }, [tableView, loadBalance])

      // 文案与语言来自宿主的 locale 服务。语言在面板内订阅，因此用户切换
      // 语言时本页立刻跟随，不需要重开页面。
      const t = props?.t ?? ((key) => zh[key] ?? key)
      const locale = useLocaleId(props?.locale)

      /**
       * 订阅额度页的状态与动作。
       *
       * 与模型接入页同一套做法：数据挂在面板组件上，进入页签才拉取并轮询；
       * 展示层 QuotaPage 是纯组件，方便单独断言渲染结果。
       */
      const [quotaState, setQuotaState] = useState({
        data: undefined, error: undefined, busy: '', notice: '',
      })
      const [quotaModel, setQuotaModel] = useState('')
      const quotaSeq = useRef(0)
      const loadQuota = useCallback(async (refresh) => {
        const id = ++quotaSeq.current
        try {
          const suffix = refresh === true ? '?refresh=1' : ''
          const response = await fetch(`${QUOTA_ROUTE}${suffix}`, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json()
          if (id !== quotaSeq.current) return
          setQuotaState((previous) => ({
            ...previous, data, error: undefined,
          }))
        } catch (error) {
          if (id !== quotaSeq.current) return
          setQuotaState((previous) => ({
            ...previous,
            error: error instanceof Error ? error.message : String(error),
          }))
        }
      }, [])

      useEffect(() => {
        if (topView !== 'quota') return undefined
        void loadQuota(true)
        const timer = setInterval(() => {
          // 页面隐藏时不轮询：百分比变化很慢，后台空转没有意义。
          if (typeof document !== 'undefined' && document.hidden === true) return
          void loadQuota(false)
        }, 30_000)
        // 测试/Node 环境里不让定时器拖住进程；浏览器没有 unref。
        timer?.unref?.()
        return () => clearInterval(timer)
      }, [topView, loadQuota])

      const postQuota = useCallback(async (route, body) => {
        const response = await fetch(route, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(body ?? {}),
        })
        const json = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(json?.error ?? `HTTP ${response.status}`)
        return json
      }, [])

      const changeQuotaPlan = useCallback(async (event) => {
        const plan = event.target.value
        setQuotaState((previous) => ({ ...previous, busy: 'plan', notice: '' }))
        try {
          const data = await postQuota(QUOTA_PLAN_ROUTE, { plan })
          setQuotaState((previous) => ({
            ...previous, data, busy: '', error: undefined,
          }))
        } catch (error) {
          setQuotaState((previous) => ({
            ...previous, busy: '', notice: error instanceof Error ? error.message : String(error),
          }))
        }
      }, [postQuota])

      const refreshQuota = useCallback(async () => {
        setQuotaState((previous) => ({ ...previous, busy: 'refresh', notice: '' }))
        await loadQuota(true)
        setQuotaState((previous) => ({ ...previous, busy: '' }))
      }, [loadQuota])

      const calibrateQuota = useCallback(async () => {
        const site = quotaState.data?.site
        if (site === undefined || site === null) return
        setQuotaState((previous) => ({ ...previous, busy: 'probe', notice: '' }))
        try {
          const data = await postQuota(QUOTA_PROBE_ROUTE, { id: site.id })
          const detail = data.details ?? []
          const ok = detail.filter((item) => item.ok === true).length
          const failed = detail.filter((item) => item.ok !== true).length
          // 探针整体失败（没 key / 没 baseURL / 全部模型失败）时必须显示真实原因，
          // 而不是一句「已校准 0 个模型」。
          const notice = data.ok !== true
            ? (typeof data.error === 'string' && data.error !== '' ? data.error : t('error'))
            : `${t('quota.calibrated')} ${ok} ${t('quota.calibratedUnit')}`
              + (failed > 0 ? ` · ${failed} ${t('quota.failed')}` : '')
          setQuotaState((previous) => ({
            ...previous,
            data,
            busy: '',
            notice,
          }))
        } catch (error) {
          setQuotaState((previous) => ({
            ...previous, busy: '', notice: error instanceof Error ? error.message : String(error),
          }))
        }
      }, [postQuota, quotaState.data, t])

      /** 空计数器工厂（与 Host 的 emptyCounters 字段一致）。 */
      const zeroCounters = () => ({
        calls: 0, inputTokens: 0, outputTokens: 0,
        cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
      })

      /** 把一组 counters 相加（就地累加进 target）。 */
      const accCounters = (target, counters) => {
        if (counters === undefined || counters === null) return target
        for (const field of Object.keys(target)) target[field] += counters[field] ?? 0
        return target
      }

      /**
       * 指标区数据。
       *
       * 未筛选时直接用 Host 算好的总量；选了路由（`provider/model`）时，用
       * 路由级的按天序列在**当前时间窗**内重新汇总，这样指标卡能跟着时间段
       * 与选中模型一起变。
       */
      const totals = useMemo(() => {
        if (data === undefined) return undefined
        const allDays = Object.keys(data.byDay ?? {}).sort()
        // 时间窗：选了年份就以该年为准（Host 预置的 all/today/week 都不对应）
        const windowDays = selectedYear !== null
          ? allDays.filter((day) => day.startsWith(selectedYear))
          : range === 'today'
            ? (data.today === undefined ? allDays.slice(-1) : [data.today])
            : range === 'week'
              ? allDays.slice(-7)
              : allDays
        // 未筛选且不是「年份」视角：Host 的快照就是准的，不必重算
        if (selectedRoutes.length === 0 && selectedYear === null) {
          return data.totals?.[range]
        }
        const sum = zeroCounters()
        /**
         * 按天累加。选中路由时读 `byDayModel`（day -> `provider/model`），
         * 它带全部字段（输入/输出/缓存/推理），筛选后指标不会只剩总量；
         * 没选路由（仅年份视角）时读 `byDay` 的合计。
         */
        for (const day of windowDays) {
          if (selectedRoutes.length === 0) {
            accCounters(sum, data.byDay?.[day])
            continue
          }
          for (const route of selectedRoutes) {
            accCounters(sum, data.byDayModel?.[day]?.[route])
          }
        }
        return { ...sum, cacheHitRate: hitRateOf(sum) }
      }, [data, range, selectedRoutes, selectedYear])

      const rangeTabs = [
        { id: 'today', label: t('range.today') },
        { id: 'week', label: t('range.week') },
        { id: 'all', label: t('range.all') },
      ]

      // 按模型：把 provider/model 拆成两列，按总量降序。
      /**
       * 按当前模型筛选取出某个维度的聚合。
       *
       * 未筛选时直接用 Host 算好的全局桶；选了模型则把各模型的 facets 相加。
       * 这样占比图、项目表、来源表、账号表、日期表都会跟着筛选一起变，
       * 而不是只有指标卡刷新（用户实际反馈的问题）。
       */
      /**
       * 把原始模型名换成显示名。
       *
       * 明细表、占比图、趋势图都要用同一套映射，否则同一个模型在不同
       * 视图里叫不同名字，看起来像两条独立记录。
       */
      /**
       * 从站点拉取模型列表（用于添加供应商时的勾选）。
       *
       * 不传凭据名字：新增供应商时站点还没保存，宿主会按 `id` 从 DSH 配置
       * 反查该 provider 的 `apiKeyEnv` 去凭据服务取 key（凭据复用）。让请求
       * 指定「用哪条凭据」等于开放任意凭据读取，所以这一层不提供该能力。
       */
      const fetchSupplierModels = useCallback(async (baseUrl, apiKey, id) => {
        setSupplierBusy('models')
        // 表单是覆盖层，页面级提示会被盖住：失败时同时写一份进表单。
        const fail = (text) => {
          setSupplierNotice({ kind: 'error', text })
          setSupplierForm((current) => (current === null
            ? null
            : { ...current, modelsError: text }))
        }
        try {
          const response = await fetch(SUPPLIER_MODELS_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ baseUrl, apiKey, id }),
          })
          const body = await response.json().catch(() => ({}))
          if (body.ok === true && Array.isArray(body.models)) {
            setSupplierForm((current) => (current === null
              ? null
              : { ...current, available: body.models, modelsError: '' }))
          } else {
            /**
             * 按失败类型给可操作的提示：
             * 笼统的「获取失败」让用户不知道该改地址、换密钥还是稍后重试。
             */
            const kindKey = {
              'not-found': 'supplier.fetchNotFound',
              unauthorized: 'supplier.fetchUnauthorized',
              'bad-status': 'supplier.fetchBadStatus',
              'invalid-response': 'supplier.fetchInvalidResponse',
            }[body.kind]
            const hint = kindKey === undefined ? t('supplier.fetchFail') : t(kindKey)
            fail(`${hint}：${body.error ?? ''}`)
          }
        } catch (error) {
          fail(`${t('supplier.fetchFail')}：${error?.message ?? error}`)
        } finally { setSupplierBusy('') }
      }, [t])

      /** 保存供应商并（可选）同步到 DSH 模型配置。 */
      const saveSupplier = useCallback(async (site, apiKey, doSync) => {
        setSupplierBusy('sync')
        try {
          const response = await fetch(SUPPLIER_SYNC_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ site, apiKey, sync: doSync !== false }),
          })
          const body = await response.json().catch(() => ({}))
          if (Array.isArray(body.sites)) {
            setBalanceState((previous) => ({ ...previous, sites: body.sites }))
          }
          if (body.ok === true) {
            setSupplierNotice({ kind: 'ok', text: t('supplier.syncOk') })
            setSupplierForm(null)
          } else {
            setSupplierNotice({ kind: 'error', text: `${t('supplier.syncFail')}：${body.error ?? ''}` })
          }
        } catch (error) {
          setSupplierNotice({ kind: 'error', text: `${t('supplier.syncFail')}：${error?.message ?? error}` })
        } finally { setSupplierBusy('') }
      }, [t])

      /**
       * 当前时间段覆盖的日期。
       *
       * 空数组表示「不按时间过滤」（全部）。`today` 用 Host 给出的今天，
       * 避免客户端时区与 Host 不一致。
       */
      const rangeDays = useMemo(() => {
        if (data === undefined) return []
        const days = Object.keys(data.byDay ?? {}).sort()
        // 选了具体年份就以该年的全部天为准，盖过范围
        if (selectedYear !== null) return days.filter((day) => day.startsWith(selectedYear))
        if (range === 'all') return []
        if (range === 'today') return data.today === undefined ? days.slice(-1) : [data.today]
        return days.slice(-7)
      }, [data, range, selectedYear])

      /** 数据里出现过的年份（升序）。多于一个才值得显示年份选择器。 */
      const availableYears = useMemo(() => [...new Set(
        Object.keys(data?.byDay ?? {}).map((day) => day.slice(0, 4)),
      )].sort(), [data])

      /**
       * 按当前模型筛选取出某个维度的聚合。
       *
       * 未筛选时直接用 Host 算好的全局桶（避免重复求和）；选中路由时按
       * `provider/model` 精确累加：
       *   · provider / model / day —— 读 `byDayModel`（day -> 路由 -> counters）
       *   · project / origin / account —— 读 `byDayRouteFacets`
       *     （day -> 路由 -> 维度 -> 键）。这是专为「路由 × 维度」交集补的桶：
       *     byDayFacets 只有各维度的边际合计，算不出「某家供应商在某个项目上
       *     用了多少」，硬套会把别家的用量算进来。
       */
      const facetOf = useCallback((facetKey) => {
        if (data === undefined) return {}
        const merged = {}
        const addTo = (key, counters) => {
          if (counters === undefined || counters === null) return
          accCounters(merged[key] ?? (merged[key] = zeroCounters()), counters)
        }
        if (selectedRoutes.length === 0) {
          // 全局视图：不需要时间过滤时直接用 Host 的桶，避免重复求和。
          if (facetKey !== 'day' && rangeDays.length === 0) {
            const map = {
              provider: data.byProvider,
              project: data.byProject,
              origin: data.byOrigin,
              account: data.accounts,
              day: data.byDay,
            }
            return map[facetKey] ?? {}
          }
          // day 维度特殊：`byDayFacets[day]` 里没有 day 这一层（它装的是
          // 该天内部的其他维度），日期本身就该直接读 byDay。
          // 早先这里统一走 byDayFacets，导致「按日期」视图恒为空。
          if (facetKey === 'day') {
            const source = data.byDay ?? {}
            const days = rangeDays.length === 0 ? Object.keys(source) : rangeDays
            for (const day of days) addTo(day, source[day])
            return merged
          }
          // 其他维度：把范围内每一天该维度的桶相加。
          for (const day of rangeDays.length === 0 ? Object.keys(data.byDay ?? {}) : rangeDays) {
            const byFacet = data.byDayFacets?.[day]?.[facetKey]
            if (byFacet === undefined) continue
            for (const [key, counters] of Object.entries(byFacet)) addTo(key, counters)
          }
          return merged
        }
        // —— 筛选视图：只累加选中的路由 ——
        const days = rangeDays.length === 0 ? Object.keys(data.byDay ?? {}) : rangeDays
        if (facetKey === 'provider') {
          // 供应商维度按路由前缀归并：模型名本身可能带斜杠
          // （happ/happycoding/xxx），所以只取第一个斜杠之前那一段。
          for (const day of days) {
            const byRoute = data.byDayModel?.[day] ?? {}
            for (const route of selectedRoutes) {
              const slash = route.indexOf('/')
              const provider = slash === -1 ? route : route.slice(0, slash)
              addTo(provider, byRoute[route])
            }
          }
          return merged
        }
        if (facetKey === 'model') {
          // 模型维度一行一个 `provider/model` 路由，键就是路由本身
          for (const day of days) {
            const byRoute = data.byDayModel?.[day] ?? {}
            for (const route of selectedRoutes) addTo(route, byRoute[route])
          }
          return merged
        }
        if (facetKey === 'day') {
          for (const day of days) {
            const byRoute = data.byDayModel?.[day] ?? {}
            for (const route of selectedRoutes) addTo(day, byRoute[route])
          }
          return merged
        }
        // 项目 / 来源 / 账号：路由 × 维度的交集桶
        for (const day of days) {
          const byRoute = data.byDayRouteFacets?.[day] ?? {}
          for (const route of selectedRoutes) {
            const buckets = byRoute[route]?.[facetKey]
            if (buckets === undefined) continue
            for (const [key, counters] of Object.entries(buckets)) addTo(key, counters)
          }
        }
        return merged
      }, [data, selectedRoutes, rangeDays])

      // 成本金额：按当前货币格式化。金额通常很小（几美元），
      // 用两位小数会显示成 0.00，所以小于 1 元时多给几位。
      const fx = data?.cost?.fx ?? {}
      const usdCny = Number(fx.usdCny) > 0 ? Number(fx.usdCny) : 7.2
      // 金额卡片跟随「今日/近 7 天/全部」：按范围内每天的成本相加。
      // Host 的 cost.byDay 已按峰谷分桶算好每天的成本（谷时价是峰时的一半），
      // 直接在客户端求和即可，不需要重算。选中路由时改用「按天 × 路由」金额，
      // 否则卡片会显示全部供应商的花费，与表格对不上。
      const costUsd = (() => {
        if (selectedRoutes.length > 0) {
          const byDayModel = data?.cost?.byDayModel ?? {}
          const days = rangeDays.length === 0 ? Object.keys(byDayModel) : rangeDays
          let sum = 0
          for (const day of days) {
            const byRoute = byDayModel[day] ?? {}
            for (const route of selectedRoutes) sum += Number(byRoute?.[route]?.usd) || 0
          }
          return sum
        }
        const total = data?.cost?.totalUsd ?? 0
        if (rangeDays.length === 0) return total
        const byDay = data?.cost?.byDay ?? {}
        let sum = 0
        let hit = false
        for (const day of rangeDays) {
          const value = byDay[day]
          if (value === undefined) continue
          sum += value
          hit = true
        }
        return hit ? sum : total
      })()
      const costValue = currency === 'cny' ? costUsd * usdCny : costUsd

      /**
       * 预算进度。
       *
       * 与「余额」不同：余额看账户还剩多少，预算看这段时间花得快不快。
       * 只有当前范围是「今日」或「全部」时才显示月预算——「近 7 天」
       * 对不上任何一个预算窗口，硬套会误导。
       */
      const budgetInfo = (() => {
        const budget = data?.config?.budget ?? {}
        const daily = Number(budget.dailyUsd) > 0 ? Number(budget.dailyUsd) : 0
        const monthly = Number(budget.monthlyUsd) > 0 ? Number(budget.monthlyUsd) : 0
        if (daily === 0 && monthly === 0) return undefined
        const warnPercent = Number(budget.warnPercent) > 0 ? Number(budget.warnPercent) : 80

        // 选窗口：今日看日预算，全部看月预算；近 7 天不显示
        let limit = 0
        let used = 0
        let scope = ''
        if (range === 'today' && daily > 0) {
          limit = daily
          used = costUsd
          scope = 'daily'
        } else if (range === 'all' && monthly > 0) {
          limit = monthly
          // 本月累计：按 byDay 里本月日期累加
          const monthKey = typeof data?.today === 'string' ? data.today.slice(0, 7) : ''
          const byDay = data?.cost?.byDay ?? {}
          for (const [day, usd] of Object.entries(byDay)) {
            if (monthKey !== '' && day.startsWith(monthKey)) used += Number(usd) || 0
          }
          if (currency === 'cny') used *= usdCny
          if (currency === 'cny') limit *= usdCny
          scope = 'monthly'
        } else if (monthly > 0) {
          // 其他范围（如近 7 天）显示月预算，用本月累计
          const monthKey = typeof data?.today === 'string' ? data.today.slice(0, 7) : ''
          const byDay = data?.cost?.byDay ?? {}
          for (const [day, usd] of Object.entries(byDay)) {
            if (monthKey !== '' && day.startsWith(monthKey)) used += Number(usd) || 0
          }
          if (currency === 'cny') { used *= usdCny; limit = monthly * usdCny } else limit = monthly
          scope = 'monthly'
        }
        if (limit <= 0) return undefined
        if (scope === 'daily' && currency === 'cny') limit *= usdCny
        const ratio = limit > 0 ? used / limit : 0
        const percent = Math.round(ratio * 100)
        return {
          scope,
          label: t(scope === 'daily' ? 'budget.daily' : 'budget.monthly'),
          used,
          limit,
          ratio,
          percent,
          over: ratio >= 1,
          warn: ratio >= warnPercent / 100,
        }
      })()
      const costSymbol = currency === 'cny' ? '¥' : '$'
      const formatMoney = (value) => {
        const n = Number(value) || 0
        if (n === 0) return `${costSymbol}0`
        if (n < 0.01) return `${costSymbol}${n.toFixed(4)}`
        if (n < 1) return `${costSymbol}${n.toFixed(3)}`
        return `${costSymbol}${n.toFixed(2)}`
      }


      /** 毫秒 -> 可读时长：<1s 用 ms，否则用 s。 */
      const formatDuration = (ms) => {
        if (!Number.isFinite(ms) || ms <= 0) return '—'
        return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
      }

      /** 百分比：一位小数，整数时不带 `.0`（97.3% / 100%）。 */
      const formatPercent = (ratio) => {
        const n = Number(ratio)
        if (!Number.isFinite(n)) return '—'
        return `${(n * 100).toFixed(1).replace(/\.0$/, '')}%`
      }

      /**
       * 请求数与成功率。
       *
       * 口径：请求数 = 成功调用 + 失败尝试，成功率 = 成功 / 请求数。
       * 失败数来自 Host 的失败归因桶（assistant/attempt 事件），历史数据在
       * 结构迁移回扫后补齐；没有失败记录时就是 100%。
       */
      const requestCells = (calls, failed) => {
        const success = Number(calls) || 0
        const failure = Number(failed) || 0
        const requests = success + failure
        return {
          requests: formatNumber(requests),
          successRate: requests > 0 ? formatPercent(success / requests) : '—',
          requestHint: failure > 0
            ? t('hint.requests')
              .replace('{calls}', formatNumber(success))
              .replace('{failed}', formatNumber(failure))
            : undefined,
        }
      }

      /**
       * 失败尝试次数（按当前时间段聚合）。
       *
       * 失败桶来自 Host 的 `failures.byDayFacets`（`assistant/attempt` 事件），
       * 与 `calls` 一起构成成功率的分母：请求数 = 成功 + 失败。
       *
       * 选中路由时，provider / model / day 三个维度的失败数按选中的路由精确
       * 过滤（失败桶的 model 键就是 `provider/model`），否则成功率会和同
       * 一行里的用量、成本对不上。来源 / 项目的失败桶没有路由粒度，只能
       * 整段统计 —— 这是数据源的限制，不是漏算。
       */
      const failedOf = useCallback((facet, key) => {
        const source = data?.failures?.byDayFacets ?? {}
        const days = rangeDays.length === 0 ? Object.keys(source) : rangeDays
        let sum = 0
        if (selectedRoutes.length > 0) {
          const picked = new Set(selectedRoutes)
          if (facet === 'provider' || facet === 'model') {
            for (const day of days) {
              for (const [routeKey, count] of Object.entries(source[day]?.model ?? {})) {
                if (!picked.has(routeKey)) continue
                if (facet === 'model' && routeKey !== key) continue
                if (facet === 'provider' && !routeKey.startsWith(`${key}/`)) continue
                sum += Number(count) || 0
              }
            }
            return sum
          }
          if (facet === 'day') {
            for (const [routeKey, count] of Object.entries(source[key]?.model ?? {})) {
              if (picked.has(routeKey)) sum += Number(count) || 0
            }
            return sum
          }
        }
        for (const day of days) sum += Number(source[day]?.[facet]?.[key] ?? 0) || 0
        return sum
      }, [data, rangeDays, selectedRoutes])

      /** 某一天的失败总数（供应商桶相加，每笔失败只会进一次，不会重复计）。 */
      const failedOnDay = useCallback((day) => {
        const bucket = data?.failures?.byDayFacets?.[day]?.provider ?? {}
        let sum = 0
        if (selectedRoutes.length > 0) {
          // 选中路由时只数这些路由的失败（按 model 键精确匹配）
          const byRoute = data?.failures?.byDayFacets?.[day]?.model ?? {}
          for (const route of selectedRoutes) sum += Number(byRoute[route] ?? 0) || 0
          return sum
        }
        for (const value of Object.values(bucket)) {
          sum += Number(value) || 0
        }
        return sum
      }, [data, selectedRoutes])

      /**
       * 供应商成本：把该路由下所有模型的金额相加。
       *
       * 有时间段时读按天×模型的金额（峰谷价差不会被 token 占比抹平），
       * 「全部」时直接用全量桶。只要有一个模型未定价就标记 unpriced 数量，
       * 让单元格能说清「这个数偏低是因为还有模型没补价」。
       *
       * 选中路由时只加选中的那些模型：否则「只选 happ 的一个模型」时，
       * 同一行的 Tokens / 请求数按选中算、金额却把这家 4 个模型全算上。
       */
      const providerCost = useCallback((route) => {
        const prefix = `${route}/`
        const inScope = (key) => key.startsWith(prefix)
          && (selectedRoutes.length === 0 || selectedRoutes.includes(key))
        let usd = 0
        let priced = false
        let unpriced = 0
        const fold = (entry) => {
          if (entry?.priced === true) {
            usd += Number(entry.usd) || 0
            priced = true
          } else {
            unpriced += 1
          }
        }
        if (rangeDays.length === 0) {
          for (const [key, entry] of Object.entries(data?.cost?.byModel ?? {})) {
            if (inScope(key)) fold(entry)
          }
        } else {
          for (const day of rangeDays) {
            for (const [key, entry] of Object.entries(data?.cost?.byDayModel?.[day] ?? {})) {
              if (inScope(key)) fold(entry)
            }
          }
        }
        return { usd, priced, unpriced }
      }, [data, rangeDays, selectedRoutes])

      /**
       * 按 token 占比折算成本（来源 / 项目 / 账号维度）。
       *
       * 这些维度没有逐模型的金额桶：用「当天该维度 token 占当天总量的比例」
       * 去分摊当天成本。峰谷价与缓存价差还原不了，所以列头带「≈」。
       *
       * 选中路由时，分母换成「当天选中路由的 token 与花费」，分子取
       * `byDayRouteFacets` 里这条路由在该维度上的那部分 —— 否则摊的是全部
       * 供应商的成本，比例会被别家稀释。
       */
      const sharedCost = useCallback((facet, key) => {
        if (selectedRoutes.length > 0) {
          const byDayModel = data?.byDayModel ?? {}
          const byDayCost = data?.cost?.byDayModel ?? {}
          const days = rangeDays.length === 0 ? Object.keys(byDayModel) : rangeDays
          let usd = 0
          for (const day of days) {
            const byRoute = byDayModel[day] ?? {}
            const facets = data?.byDayRouteFacets?.[day] ?? {}
            let routeTokens = 0
            let routeCost = 0
            let part = 0
            for (const route of selectedRoutes) {
              routeTokens += Number(byRoute[route]?.totalTokens) || 0
              routeCost += Number(byDayCost[day]?.[route]?.usd) || 0
              part += Number(facets[route]?.[facet]?.[key]?.totalTokens) || 0
            }
            if (routeTokens <= 0 || part <= 0) continue
            usd += routeCost * (part / routeTokens)
          }
          return { usd, priced: usd > 0 }
        }
        const byDay = data?.byDay ?? {}
        const days = rangeDays.length === 0 ? Object.keys(byDay) : rangeDays
        let usd = 0
        for (const day of days) {
          const dayTotal = byDay[day]?.totalTokens ?? 0
          if (dayTotal <= 0) continue
          const part = data?.byDayFacets?.[day]?.[facet]?.[key]?.totalTokens ?? 0
          if (part <= 0) continue
          usd += (data?.cost?.byDay?.[day] ?? 0) * (part / dayTotal)
        }
        return { usd, priced: usd > 0 }
      }, [data, rangeDays, selectedRoutes])

      /** 供应商身份色点：与悬浮窗同一套哈希色相。 */
      const providerDot = (route) => h('span', {
        className: 'tu-dot',
        'aria-hidden': 'true',
        style: { background: `hsl(${providerHue(route)} 70% 55%)` },
      })

      /** 主列文案：色点 + 名称（名称过长时省略，完整值交给 title）。 */
      const mainCell = (route, label) => h('span', null,
        providerDot(route),
        h('span', { className: 'tu-cell-main-text' }, label),
      )

      const modelRows = useMemo(() => {
        if (data === undefined) return []
        // 时间段内按 provider/model 重新汇总。范围是「全部」时直接用 Host 的
        // 全量桶；否则遍历范围内的每一天累加（byDayModel 的形状是
        // day -> `${provider}/${model}` -> counters）。
        const scopedByModel = (() => {
          if (rangeDays.length === 0) return data.byModel ?? {}
          const summed = {}
          for (const day of rangeDays) {
            const byDay = data.byDayModel?.[day]
            if (byDay === undefined) continue
            for (const [key, counters] of Object.entries(byDay)) {
              accCounters(summed[key] ?? (summed[key] = zeroCounters()), counters)
            }
          }
          return summed
        })()
        return Object.entries(scopedByModel)
          // 选中路由时，模型表也只显示这些行（否则筛「供应商」后模型表还是全量）
          .filter(([key]) => selectedRoutes.length === 0 || selectedRoutes.includes(key))
          .map(([key, counters]) => {
            const slash = key.indexOf('/')
            const rawModel = slash === -1 ? key : key.slice(slash + 1)
            // 别名：部分 provider 上报内部代号（Qoder 的 qfmodel 是队列
            // modelKey），不是真实模型名。映射后显示真实名，原始代号
            // 保留在 tooltip 里，避免信息丢失。
            const aliasedName = displayModel(rawModel)
            const aliased = aliasedName === rawModel ? undefined : aliasedName
            const tokens = tokenCells(counters)
            // 供应商列显示中文名（宿主 displayName / 手填），路由名留在 tooltip：
            // 补价、配置、排障认的都是路由名。
            const route = slash === -1 ? '' : key.slice(0, slash)
            const providerLabel = route === '' ? '—' : providerLabelOf(data, route)
            // 失败尝试按模型归因后，和成功调用一起算请求数 / 成功率。
            const failed = failedOf('model', key)
            const req = requestCells(counters.calls, failed)
            return {
              key,
              model: aliased ?? rawModel,
              modelHint: aliased === undefined ? undefined : `${rawModel} → ${aliased}`,
              // 主列是「色点 + 供应商名」（与悬浮窗同一套身份色）；路由名仍在 title。
              provider: route === '' ? '—' : mainCell(route, providerLabel),
              requests: req.requests,
              successRate: req.successRate,
              ...tokens.value,
              hints: {
                ...tokens.hint,
                ...(route === '' || providerLabel === route ? {} : { provider: route }),
                requests: req.requestHint,
              },
              // 命中率由 Host 统一算好；没有就用本地兜底，保证列不空。
              hitRate: formatPercent(counters.cacheHitRate ?? hitRateOf(counters)),
              // 成本：按当前货币显示；未定价的显示「—」并可点开补价。
              ...(() => {
                const costEntry = data?.cost?.byModel?.[key]
                const allCounters = data?.byModel?.[key]
                let usd = costEntry?.usd ?? 0
                // 按范围看时优先用 Host 算好的「每天 × 模型」成本：开了峰谷价
                // 后同一模型不同小时单价不同，按 token 占比折算会抹平价差
                // （明细表金额会比「今日花费」卡片小一截）。
                // 旧 Host 没这份字段时才退回 token 占比折算（估算值）。
                if (rangeDays.length > 0) {
                  const dayCost = data?.cost?.byDayModel
                  if (dayCost !== undefined) {
                    usd = 0
                    for (const day of rangeDays) {
                      usd += Number(dayCost?.[day]?.[key]?.usd ?? 0)
                    }
                  } else if (allCounters !== undefined) {
                    const all = allCounters.totalTokens ?? 0
                    const part = counters.totalTokens ?? 0
                    usd = all > 0 ? usd * (part / all) : 0
                  }
                }
                const value = currency === 'cny' ? usd * usdCny : usd
                return {
                  cost: costEntry?.priced === false || costEntry === undefined
                    ? '—'
                    : `${costSymbol}${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}`,
                  costRaw: value,
                  priced: costEntry?.priced === true,
                  modelName: slash === -1 ? key : key.slice(slash + 1),
                }
              })(),
              // 该模型的平均首字延迟与输出速度（按模型分桶）
              ...(() => {
                const perf = data?.performance?.byModel?.[key]
                return {
                  ttft: perf === undefined || perf.ttftMs === null
                    ? '—'
                    : formatDuration(perf.ttftMs),
                  tps: perf === undefined || perf.tps === null
                    ? '—'
                    : `${Math.round(perf.tps)} ${t('unit.tokps')}`,
                }
              })(),
              sortKey: counters.totalTokens ?? 0,
            }
          })
          .sort((a, b) => b.sortKey - a.sortKey)
      }, [data, currency, usdCny, costSymbol, displayModel, rangeDays, selectedRoutes])

      /**
       * 供应商视图：**一行一个路由**。
       *
       * 原来这里按「认证类别」归并（官方 API Key / 余额），把 `y`、`yang-3`
       * 这些路由名全吞成两行，看不出「哪条渠道花了多少、成功率多少」。
       * 类别信息在「模型接入」页仍然保留，这里换成参考图那套口径：
       * 供应商 / 请求数 / 成本 / Tokens / 命中率 / 成功率 / 速度 / 首字。
       */
      const providerRows = useMemo(() => {
        if (data === undefined) return []
        return Object.entries(facetOf('provider'))
          .map(([route, counters]) => {
            const label = providerLabelOf(data, route)
            const costEntry = providerCost(route)
            const failed = failedOf('provider', route)
            const req = requestCells(counters.calls, failed)
            // 速度 / 首字：Host 已把 byModel 的原始和按路由加总，这里只做除法
            const perf = data?.performance?.byProvider?.[route]
            const usd = currency === 'cny' ? costEntry.usd * usdCny : costEntry.usd
            return {
              key: route,
              provider: mainCell(route, label),
              requests: req.requests,
              successRate: req.successRate,
              cost: costEntry.priced ? formatMoney(usd) : '—',
              total: formatCompact(counters.totalTokens ?? 0),
              hitRate: formatPercent(counters.cacheHitRate ?? hitRateOf(counters)),
              tps: perf === undefined || perf.tps === null
                ? '—'
                : `${Math.round(perf.tps)} ${t('unit.tokps')}`,
              ttft: perf === undefined || perf.ttftMs === null ? '—' : formatDuration(perf.ttftMs),
              hints: {
                provider: route,
                requests: req.requestHint,
                // 有模型没补价时金额偏低，说清原因而不是默默少算
                cost: costEntry.unpriced > 0
                  ? t('cost.partialUnpriced').replace('{n}', String(costEntry.unpriced))
                  : undefined,
                total: formatNumber(counters.totalTokens ?? 0),
              },
              sortKey: counters.totalTokens ?? 0,
            }
          })
          .sort((a, b) => b.sortKey - a.sortKey)
      }, [data, facetOf, providerCost, failedOf, currency, usdCny])

      const dayRowsAll = useMemo(() => {
        if (data === undefined) return []
        return Object.entries(facetOf('day'))
          .map(([day, counters]) => {
            const failed = failedOnDay(day)
            const req = requestCells(counters.calls, failed)
            // 日期维度的成本是精确值：Host 按天算好（含峰谷价），直接读。
            // 选中路由时改读「按天 × 路由」金额，否则这一天显示的是所有供应商。
            let costOfDay = Number(data?.cost?.byDay?.[day] ?? 0)
            if (selectedRoutes.length > 0) {
              const byRoute = data?.cost?.byDayModel?.[day] ?? {}
              costOfDay = selectedRoutes.reduce(
                (sum, route) => sum + (Number(byRoute?.[route]?.usd) || 0),
                0,
              )
            }
            const usd = currency === 'cny' ? costOfDay * usdCny : costOfDay
            return {
              key: day,
              date: day,
              requests: req.requests,
              successRate: req.successRate,
              cost: usd > 0 ? formatMoney(usd) : '—',
              total: formatCompact(counters.totalTokens ?? 0),
              hitRate: formatPercent(counters.cacheHitRate ?? hitRateOf(counters)),
              hints: {
                requests: req.requestHint,
                total: formatNumber(counters.totalTokens ?? 0),
              },
              sortKey: day,
            }
          })
          .sort((a, b) => (a.sortKey < b.sortKey ? 1 : -1))
      }, [data, facetOf, failedOnDay, currency, usdCny, selectedRoutes])

      // 日期范围过滤（含边界）。
      const dayRowsFiltered = useMemo(() => {
        if (dayFrom === '' && dayTo === '') return dayRowsAll
        return dayRowsAll.filter((row) => {
          if (dayFrom !== '' && row.key < dayFrom) return false
          if (dayTo !== '' && row.key > dayTo) return false
          return true
        })
      }, [dayRowsAll, dayFrom, dayTo])

      // 只在「按日期」视图分页，其它视图数据量小、直接全渲染。
      const pageCount = Math.max(1, Math.ceil(dayRowsFiltered.length / PAGE_SIZE))
      const safePage = Math.min(page, pageCount - 1)
      const dayRows = useMemo(() => {
        if (tableView !== 'day') return dayRowsFiltered
        const start = safePage * PAGE_SIZE
        return dayRowsFiltered.slice(start, start + PAGE_SIZE)
      }, [dayRowsFiltered, safePage, tableView])

      const sessionRows = useMemo(() => {
        if (data === undefined) return []
        // 会话成本：Host 的 bySession 只带 token，成本按「该会话用量占
        // 该 provider/model 全量的比例」折算 —— 峰谷差异无法在客户端还原，
        // 所以是估算值，列头会标注。
        const byModel = data.byModel ?? {}
        const costByModel = data.cost?.byModel ?? {}
        return Object.values(data.bySession ?? {})
          // 选中路由时只列这些路由上的会话（对不上供应商/模型的会话直接隐藏）
          .filter((entry) => selectedRoutes.length === 0
            || selectedRoutes.includes(`${entry.provider ?? 'unknown'}/${entry.model ?? 'unknown'}`))
          .map((entry) => {
            const counters = entry.counters ?? {}
            const key = `${entry.provider ?? 'unknown'}/${entry.model ?? 'unknown'}`
            const modelTotal = byModel[key]?.totalTokens ?? 0
            const modelCost = costByModel[key]?.usd ?? 0
            const priced = costByModel[key]?.priced === true
            const share = modelTotal > 0 ? (counters.totalTokens ?? 0) / modelTotal : 0
            const usd = priced ? modelCost * share : 0
            const value = currency === 'cny' ? usd * usdCny : usd
            return {
              key: entry.id,
              session: entry.title || t('noTitle'),
              provider: entry.provider ?? '—',
              model: entry.model ?? '—',
              lastUsed: formatTime(entry.lastAt, locale),
              ...tokenColumns(counters),
              cost: priced ? `${costSymbol}${value < 0.01 ? value.toFixed(4) : value.toFixed(2)}` : '—',
              costRaw: value,
              sortKey: entry.lastAt ?? 0,
            }
          })
          .sort((a, b) => b.sortKey - a.sortKey)
          .slice(0, 200)
      }, [data, locale, t, currency, usdCny, costSymbol, selectedRoutes])


      // 按项目（工作目录）——路径太长，只显示末两段。
      const projectRows = useMemo(() => {
        if (data === undefined) return []
        return Object.entries(facetOf('project'))
          .map(([cwd, counters]) => {
            const failed = failedOf('project', cwd)
            const req = requestCells(counters.calls, failed)
            const costEntry = sharedCost('project', cwd)
            const usd = currency === 'cny' ? costEntry.usd * usdCny : costEntry.usd
            return {
              key: cwd,
              project: shortPath(cwd),
              requests: req.requests,
              successRate: req.successRate,
              cost: costEntry.priced ? formatMoney(usd) : '—',
              total: formatCompact(counters.totalTokens ?? 0),
              hitRate: formatPercent(counters.cacheHitRate ?? hitRateOf(counters)),
              hints: {
                project: cwd,
                requests: req.requestHint,
                cost: t('hint.costEstimated'),
                total: formatNumber(counters.totalTokens ?? 0),
              },
              sortKey: counters.totalTokens ?? 0,
              fullPath: cwd,
            }
          })
          .sort((a, b) => b.sortKey - a.sortKey)
      }, [data, facetOf, failedOf, sharedCost, currency, usdCny, t])

      // 按会话来源：主会话 / 子代理 / workflow。
      const originRows = useMemo(() => {
        if (data === undefined) return []
        return Object.entries(facetOf('origin'))
          .map(([origin, counters]) => {
            const failed = failedOf('origin', origin)
            const req = requestCells(counters.calls, failed)
            const costEntry = sharedCost('origin', origin)
            const usd = currency === 'cny' ? costEntry.usd * usdCny : costEntry.usd
            return {
              key: origin,
              origin: t(`origin.${origin}`),
              requests: req.requests,
              successRate: req.successRate,
              cost: costEntry.priced ? formatMoney(usd) : '—',
              total: formatCompact(counters.totalTokens ?? 0),
              hitRate: formatPercent(counters.cacheHitRate ?? hitRateOf(counters)),
              hints: {
                requests: req.requestHint,
                cost: t('hint.costEstimated'),
                total: formatNumber(counters.totalTokens ?? 0),
              },
              sortKey: counters.totalTokens ?? 0,
            }
          })
          .sort((a, b) => b.sortKey - a.sortKey)
      }, [data, t, facetOf, failedOf, sharedCost, currency, usdCny])

      // 账号分段。
      const accountRows = useMemo(() => {
        if (data === undefined) return []
        // 账号 id 是平台返回的 UUID，直接展示没有意义。当前登录账号有昵称时
        // 用它，否则退到一个可读的短标识；历史数据没有归属就标注清楚。
        const currentId = data?.currentAccount?.id
        const currentName = data?.currentAccount?.name
        return Object.entries(facetOf('account'))
          .map(([id, entry]) => {
            let account
            if (id === 'unknown') {
              account = t('account.unknown')
            } else if (currentId !== undefined && id === currentId && currentName) {
              // 就是当前登录账号 -> 显示昵称
              account = currentName
            } else if (currentId !== undefined && id === currentId) {
              // 是当前账号但没有昵称 -> 明确标注
              account = t('account.currentNoName')
            } else {
              // 别的账号（历史登录）-> 用短 id 便于区分，而不是整串 UUID
              account = t('account.otherAccount').replace('{id}', id.slice(0, 8))
            }
            // 失败尝试没有账号归属（事件里没有这个字段），所以这一维不算成功率。
            const costEntry = sharedCost('account', id)
            const usd = currency === 'cny' ? costEntry.usd * usdCny : costEntry.usd
            return {
              key: id,
              account,
              requests: formatNumber(entry.calls ?? 0),
              cost: costEntry.priced ? formatMoney(usd) : '—',
              total: formatCompact(entry.totalTokens ?? 0),
              hitRate: formatPercent(entry.cacheHitRate ?? hitRateOf(entry)),
              hints: {
                cost: t('hint.costEstimated'),
                total: formatNumber(entry.totalTokens ?? 0),
              },
              sortKey: entry.totalTokens ?? 0,
            }
          })
          .sort((a, b) => b.sortKey - a.sortKey)
      }, [data, locale, t, facetOf, sharedCost, currency, usdCny])

      // 环形图数据：按模型总量降序，取前 6 个，其余合并为「其他」，
      // 避免图例出现几十行、色板循环撞色。
      const modelPieItems = useMemo(() => {
        if (data === undefined) return []
        /**
         * 选中路由时，占比图只显示这些「供应商 / 模型」（其余隐藏），
         * 这样它与指标卡、明细表口径一致。值取路由级（byDayModel）在
         * 当前范围内的合计 —— 不能再用 byModelName，那会把别家的同名模型
         * 也算进这个扇区。
         */
        if (selectedRoutes.length > 0) {
          const byDayModel = data.byDayModel ?? {}
          const days = rangeDays.length === 0 ? Object.keys(byDayModel) : rangeDays
          const totals = new Map()
          for (const day of days) {
            const byRoute = byDayModel[day] ?? {}
            for (const route of selectedRoutes) {
              totals.set(route, (totals.get(route) ?? 0) + (byRoute[route]?.totalTokens ?? 0))
            }
          }
          return selectedRoutes
            .map((route) => ({ key: route, label: routeLabelOf(route), value: totals.get(route) ?? 0 }))
            .filter((item) => item.value > 0)
            .sort((a, b) => b.value - a.value)
        }
        // 用**模型名合并视图**：同一模型挂在多个供应商下时合并成一个扇区，
        // 否则环上会出现多个同名扇区、占比也被拆散。按供应商拆分看明细表。
        // 选了时间段就按范围内的每天重新汇总，让环图跟着变。
        const source = (() => {
          if (rangeDays.length === 0) return data.byModelName ?? {}
          const summed = {}
          for (const day of rangeDays) {
            const byName = data.byDayModelName?.[day]
            if (byName === undefined) continue
            for (const [name, counters] of Object.entries(byName)) {
              accCounters(summed[name] ?? (summed[name] = zeroCounters()), counters)
            }
          }
          return summed
        })()
        // 按显示名合并：两个代号映射到同一真实模型时应合成一个扇区。
        const mergedByName = {}
        for (const [rawName, counters] of Object.entries(source)) {
          const display = displayModel(rawName)
          const target = mergedByName[display] ?? { key: display, value: 0 }
          target.value += counters.totalTokens ?? 0
          mergedByName[display] = target
        }
        const entries = Object.values(mergedByName)
          .filter((item) => item.value > 0)
          .sort((a, b) => b.value - a.value)
        const top = entries.slice(0, 6).map((item) => ({
          key: item.key,
          label: item.key,
          value: item.value,
        }))
        const rest = entries.slice(6)
        if (rest.length > 0) {
          top.push({
            key: '__rest__',
            label: `${t('chart.pie.rest')} (${rest.length})`,
            value: rest.reduce((sum, item) => sum + item.value, 0),
          })
        }
        return top
      }, [data, t, selectedRoutes, displayModel, rangeDays, routeLabelOf])

      // 图表数据：按天升序。trend 由 Host 预先算好命中率，这里只做投影。
      /**
       * 按当前时间范围重建「按模型」趋势。
       *
       * 为什么必须在前端重建：Host 的 modelTrend 是**全量**（含所有天），
       * 直接透传会导致切到「今日」时曲线仍显示历史 —— 用户实测发现了这点。
       *
       * @returns {{days: string[], series: Array<{key,label,values}>}}
       */
      /**
       * 时间粒度：随范围自动切换。
       * **必须定义在 scopedModelTrend 之前** —— 后者依赖它判断今日是否按小时。
       * 顺序写反会触发暂时性死区（ReferenceError: Cannot access before
       * initialization），整个面板白屏。这个坑之前踩过一次。
       */
      const trendGranularity = (() => {
        // 选了具体年份就按月看：一年 12 个点，比把两年几百天挤一起可读
        if (selectedYear !== null) return 'month'
        if (range === 'today') return 'hour'
        if (range === 'week') return 'day'
        // 全部：跨年就按年，否则按月
        const years = new Set(Object.keys(data?.byDay ?? {}).map((day) => day.slice(0, 4)))
        if (years.size > 1) return 'year'
        return 'month'
      })()

      const scopedModelTrend = useMemo(() => {
        if (data === undefined) return { days: [], series: [] }

        /**
         * 选中路由：只画这些「供应商 / 模型」的曲线。
         *
         * 小时粒度读 `byHourRoute`（day -> hour -> 路由 -> counters），天/月/年
         * 读 `byDayModel` —— byHourModel / byDayModelName 只有模型名，同名模型
         * 挂在两家供应商时拆不开，画出来就不是用户选的那条线。
         */
        if (selectedRoutes.length > 0) {
          if (trendGranularity === 'hour') {
            const byHourRoute = data.byHourRoute?.[data.today] ?? {}
            const hourKeys = Object.keys(byHourRoute).length > 0
              ? Object.keys(byHourRoute).sort()
              : Object.keys(data.byHour?.[data.today] ?? {}).sort()
            if (hourKeys.length === 0) return { days: [], series: [] }
            const labelOfHour = (h) => `${h}:00`
            return {
              days: hourKeys.map(labelOfHour),
              series: selectedRoutes.map((route) => ({
                key: route,
                label: routeLabelOf(route),
                values: Object.fromEntries(hourKeys.map((h) => [
                  labelOfHour(h),
                  byHourRoute[h]?.[route]?.totalTokens ?? 0,
                ])),
              })),
            }
          }
          const byDayModel = data.byDayModel ?? {}
          const allDays = Object.keys(byDayModel).sort()
          const days = rangeDays.length > 0
            ? rangeDays.filter((day) => byDayModel[day] !== undefined)
            : allDays
          if (days.length === 0) return { days: [], series: [] }
          return {
            days,
            series: selectedRoutes.map((route) => ({
              key: route,
              label: routeLabelOf(route),
              values: Object.fromEntries(days.map((day) => [
                day,
                byDayModel[day]?.[route]?.totalTokens ?? 0,
              ])),
            })),
          }
        }

        /**
         * 今日（按小时）：用 byHourModel 画小时级分模型曲线。
         *
         * 之前这里只有 byDayModelName，今日只能拿到 1 个日期点，画出来是空的
         * —— 标题却写「按小时」（用户实测截图指出）。现在数据与粒度都对上了。
         */
        if (trendGranularity === 'hour') {
          const hoursMap = data.byHourModel?.[data.today] ?? {}
          const hourKeys = Object.keys(hoursMap).sort()
          if (hourKeys.length === 0) return { days: [], series: [] }
          // 排名用当天各模型的合计，保证曲线颜色顺序与图例稳定
          const totals = new Map()
          for (const h of hourKeys) {
            for (const [name, c] of Object.entries(hoursMap[h] ?? {})) {
              totals.set(name, (totals.get(name) ?? 0) + (c.totalTokens ?? 0))
            }
          }
          const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1])
          const limit = data.config?.maxTrendSeries ?? 6
          const top = ranked.slice(0, limit).map(([k]) => k)
          const topSet = new Set(top)
          const hasRest = ranked.length > top.length
          // 键必须与 days 完全一致（都用 HH:00）。早先 values 用 '09'、
          // days 用 '09:00'，取值全是 undefined，y 轴被 Math.max(...,1) 兜底成 1，
          // 曲线贴地不可见。
          const labelOfHour = (h) => `${h}:00`
          const series = top.map((name) => ({
            key: name,
            label: name,
            values: Object.fromEntries(hourKeys.map((h) => [
              labelOfHour(h), hoursMap[h]?.[name]?.totalTokens ?? 0,
            ])),
          }))
          if (hasRest) {
            series.push({
              key: '__rest__',
              label: 'rest',
              values: Object.fromEntries(hourKeys.map((h) => {
                let sum = 0
                for (const [name, c] of Object.entries(hoursMap[h] ?? {})) {
                  if (!topSet.has(name)) sum += c.totalTokens ?? 0
                }
                return [labelOfHour(h), sum]
              })),
            })
          }
          return { days: hourKeys.map(labelOfHour), series }
        }

        const byDayModelName = data.byDayModelName ?? {}
        // 范围天：全部 = 所有天；否则取 rangeDays（今日/近7天/年份已算好）
        const allDays = Object.keys(byDayModelName).sort()
        const days = rangeDays.length > 0 ? rangeDays.filter((d) => byDayModelName[d] !== undefined) : allDays
        if (days.length === 0) return { days: [], series: [] }

        // 先按模型名汇总，排名取前 N 条，其余合并为「其他」
        const totals = new Map()
        for (const day of days) {
          for (const [name, counters] of Object.entries(byDayModelName[day] ?? {})) {
            totals.set(name, (totals.get(name) ?? 0) + (counters.totalTokens ?? 0))
          }
        }
        const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1])
        const limit = data.config?.maxTrendSeries ?? 6
        const top = ranked.slice(0, limit).map(([k]) => k)
        const topSet = new Set(top)
        const hasRest = ranked.length > top.length

        const series = top.map((name) => ({
          key: name,
          label: name,
          values: Object.fromEntries(days.map((d) => [d, byDayModelName[d]?.[name]?.totalTokens ?? 0])),
        }))
        if (hasRest) {
          series.push({
            key: '__rest__',
            label: 'rest',
            values: Object.fromEntries(days.map((d) => {
              let sum = 0
              for (const [name, c] of Object.entries(byDayModelName[d] ?? {})) {
                if (!topSet.has(name)) sum += c.totalTokens ?? 0
              }
              return [d, sum]
            })),
          })
        }
        return { days, series }
      }, [data, rangeDays, trendGranularity, selectedRoutes, routeLabelOf])

      /**
       * 时间粒度：随范围自动切换。
       *
       *   今日   -> 按小时（一天只有一个点画不出曲线，看不出节奏）
       *   近7天  -> 按天
       *   全部   -> 按月；跨年时按年（点太多会挤成一团）
       *
       * 数据来源相应变化：小时用 byHour、天用 trend、月/年从 byDay 聚合。
       */

      /** 把一组 counters 折成趋势点。 */
      const toTrendPoint = (label, counters, extra = {}) => ({
        label,
        total: counters.totalTokens ?? 0,
        calls: counters.calls ?? 0,
        input: counters.inputTokens ?? 0,
        cacheRead: counters.cacheReadTokens ?? 0,
        output: counters.outputTokens ?? 0,
        /**
         * 命中率：cacheRead / (input + cacheRead)。
         *
         * 注意字段名必须是 `inputTokens` / `cacheReadTokens` —— 早先这里写成
         * `counters.input` / `counters.cacheRead`，两个字段都不存在，
         * `undefined + undefined` 得 NaN，而 `NaN > 0` 为 false，于是走 :0
         * 分支，命中率恒定 0.0%。顶部卡片显示的 70% 与图表全 0 的矛盾
         * 就是这么来的。
         */
        rate: counters.cacheHitRate ?? (() => {
          const read = counters.cacheReadTokens ?? 0
          const input = counters.inputTokens ?? 0
          return read + input > 0 ? read / (read + input) : 0
        })(),
        ...extra,
      })

      const trendSeries = useMemo(() => {
        if (data === undefined) return []

        // —— ① 今日：按小时 ——
        if (trendGranularity === 'hour') {
          const today = data.today
          const byHourToday = data.byHour?.[today] ?? {}
          const byHourRoute = data.byHourRoute?.[today] ?? {}
          /** 该小时的计数器：选中路由时只加这些路由的小时桶。 */
          const countersForHour = (key) => {
            if (selectedRoutes.length === 0) return byHourToday[key] ?? {}
            const sum = zeroCounters()
            for (const route of selectedRoutes) accCounters(sum, byHourRoute[key]?.[route])
            return sum
          }
          // 当天总成本与总 token：小时级成本按「该小时 token 占当天比例」分摊。
          // 早先这里硬编码 costUsd: 0，导致「今日 + 成本」模式是一条全平的零线
          // —— 用户实测发现的联动 bug。峰谷价差无法在小时粒度还原，故为估算值。
          let todayCost = (data.cost?.byDay ?? {})[today] ?? 0
          if (selectedRoutes.length > 0) {
            const byRouteCost = data.cost?.byDayModel?.[today] ?? {}
            todayCost = selectedRoutes.reduce(
              (sum, route) => sum + (Number(byRouteCost?.[route]?.usd) || 0),
              0,
            )
          }
          const countersByHour = new Map()
          let todayTokens = 0
          // 固定铺 0~23 点：只画有数据的时段会让「几点最忙」看不出来
          for (let hour = 0; hour < 24; hour += 1) {
            const key = String(hour).padStart(2, '0')
            const counters = countersForHour(key)
            countersByHour.set(key, counters)
            todayTokens += counters.totalTokens ?? 0
          }
          return Array.from({ length: 24 }, (_, hour) => {
            const key = String(hour).padStart(2, '0')
            const counters = countersByHour.get(key) ?? {}
            const tokens = counters.totalTokens ?? 0
            const costUsd = todayTokens > 0 ? todayCost * (tokens / todayTokens) : 0
            return toTrendPoint(
              `${key}:00`,
              counters,
              { day: `${today}T${key}`, costUsd },
            )
          })
        }

        // —— ② 近 7 天 / ③ 全部（月、年）：从 byDay 聚合 ——
        /**
         * 按给定分组键聚合。`bucketKeyOf(day)` 返回该天所属的桶键。
         *
         * 选中路由时改用 byDayModel（day -> 路由 -> counters）求和，成本也用
         * 「按天 × 路由」金额，保证与其它视图口径一致。
         */
        const bucketize = (bucketKeyOf, labelOf) => {
          const buckets = new Map()
          const source = data.byDay ?? {}
          const days = Object.keys(source).sort()
          for (const day of days) {
            const bucket = bucketKeyOf(day)
            if (bucket === undefined) continue
            const target = buckets.get(bucket) ?? {
              counters: zeroCounters(),
              costUsd: 0,
            }
            if (selectedRoutes.length === 0) {
              accCounters(target.counters, source[day])
              target.costUsd += (data.cost?.byDay ?? {})[day] ?? 0
            } else {
              const byRoute = data.byDayModel?.[day] ?? {}
              const byRouteCost = data.cost?.byDayModel?.[day] ?? {}
              for (const route of selectedRoutes) {
                accCounters(target.counters, byRoute[route])
                target.costUsd += Number(byRouteCost?.[route]?.usd) || 0
              }
            }
            buckets.set(bucket, target)
          }
          return [...buckets.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([bucket, entry]) => toTrendPoint(labelOf(bucket), entry.counters, {
              day: bucket,
              costUsd: entry.costUsd,
            }))
        }

        if (trendGranularity === 'day') {
          // 近 7 天：保留每一天的原始桶
          const allowed = new Set(rangeDays.length > 0 ? rangeDays : Object.keys(data.byDay ?? {}))
          return bucketize(
            (day) => (allowed.has(day) ? day : undefined),
            (day) => day.slice(5),
          )
        }

        if (trendGranularity === 'month') {
          return bucketize(
            // 选了年份就只保留该年的天：bucketKeyOf 返回 undefined 即跳过
            (day) => (selectedYear !== null && !day.startsWith(selectedYear)
              ? undefined
              : day.slice(0, 7)),
            // 月份标签走 i18n：早先硬编码 `${n}月`，英文界面会显示「10月」。
            // 与热力图共用同一套 month.short.N 键。
            (month) => {
              const index = Number(month.slice(5))
              const key = `month.short.${index}`
              const label = typeof t === 'function' ? t(key) : key
              return typeof label === 'string' && label !== key
                ? label
                : new Date(2000, index - 1, 1).toLocaleString('en-US', { month: 'short' })
            },
          )
        }

        // year
        return bucketize(
          (day) => day.slice(0, 4),
          (year) => year,
        )
      }, [data, selectedRoutes, rangeDays, range, trendGranularity, selectedYear])

      const head = h('div', { className: 'tu-head' },
        h('div', null,
          h('h1', { className: 'tu-title' }, t('panel.title')),
          h('p', { className: 'tu-subtitle' }, t('panel.subtitle')),
        ),
        h('div', { className: 'tu-headtools' },
          h('label', { className: 'tu-refresh' },
            h('span', { className: 'tu-refresh-label' }, t('refresh.label')),
            h('select', {
              className: 'tu-select',
              value: String(refreshMs),
              onChange: (event) => changeRefresh(Number(event.target.value)),
              'aria-label': t('refresh.label'),
            },
            REFRESH_OPTIONS.map((option) => h('option', {
              key: option.id,
              value: String(option.id),
            }, t(option.labelKey))),
            ),
          ),
          h('button', {
            type: 'button',
            className: 'tu-button',
            onClick: refresh,
            disabled: refreshing,
          }, refreshing ? t('refreshing') : t('refresh')),
          /**
           * 悬浮窗开关（issue #10）。
           *
           * 必须有这个入口：悬浮窗隐藏后自身不可见，若只把「隐藏」按钮
           * 放在悬浮窗的设置里，用户点完就再也找不回来了。
           * 用 aria-pressed 表达开关语义，读屏能读出「已开/已关」。
           */
          h('button', {
            type: 'button',
            className: 'tu-button',
            'aria-pressed': widgetVisible ? 'true' : 'false',
            'data-active': widgetVisible ? 'true' : 'false',
            title: widgetVisible ? t('widget.hideTip') : t('widget.showTip'),
            onClick: toggleWidgetVisible,
          }, widgetVisible ? t('widget.on') : t('widget.off')),
        ),
      )


      const scanBar = h(ScanProgress, { scan: data?.scan, t })

      if (status === 'loading') {
        return h('div', { className: 'tu-root' }, head,
          // 首次读取时也可能正处在回扫阶段，一并显示进度。
          h(ScanProgress, { scan: data?.scan, t }),
          h('div', { className: 'tu-empty' },
            h('span', { className: 'tu-spinner', 'aria-hidden': true }),
            t('loading')))
      }

      if (status === 'error') {
        return h('div', { className: 'tu-root' }, head,
          h('div', { className: 'tu-error' },
            h('span', null, `${t('error')}：${error ?? ''}`),
            h('button', { type: 'button', className: 'tu-button', onClick: refresh }, t('retry')),
          ))
      }

      const empty = isEmpty(data?.totals?.all)


      // 顶层视图切换：统计 / 模型接入。
      const viewTabs = h('div', { className: 'tu-viewtabs' },
        h('button', {
          type: 'button', className: 'tu-viewtab',
          'data-active': topView === 'stats' ? 'true' : 'false',
          onClick: () => setTopView('stats'),
        }, t('view.stats')),
        h('button', {
          type: 'button', className: 'tu-viewtab',
          'data-active': topView === 'suppliers' ? 'true' : 'false',
          onClick: () => {
            setTopView('suppliers')
            void loadBalance()
          },
        }, t('view.suppliers')),
        h('button', {
          type: 'button', className: 'tu-viewtab',
          'data-active': topView === 'quota' ? 'true' : 'false',
          onClick: () => setTopView('quota'),
        }, t('view.quota')),
        h('button', {
          type: 'button', className: 'tu-viewtab',
          'data-active': topView === 'budget' ? 'true' : 'false',
          onClick: () => setTopView('budget'),
        }, t('view.budget')),
      )

      const tabs = h('div', { className: 'tu-filterbar' },
        h('div', { className: 'tu-tabs' },
          rangeTabs.map((tab) =>
            h('button', {
              key: tab.id,
              type: 'button',
              className: 'tu-tab',
              // 选了年份时「全部」不再处于激活态——此时看的是某一年
              'data-active': range === tab.id && selectedYear === null ? 'true' : 'false',
              onClick: () => {
                setRange(tab.id)
                // 切范围就退出年份视角，两个筛选同时生效会说不清在看什么
                setSelectedYear(null)
              },
            }, tab.label)),
          // 跨年时才给年份入口：单一年份里放「按年」下拉是噪音。
          range === 'all' && availableYears.length > 1
            ? h('select', {
              className: 'tu-input tu-select tu-year-select',
              'aria-label': t('filter.year'),
              value: selectedYear ?? '__all__',
              onChange: (event) => {
                const value = event.target.value
                setSelectedYear(value === '__all__' ? null : value)
              },
            },
            h('option', { value: '__all__' }, t('filter.yearAll')),
            ...availableYears.map((year) => h('option', { key: year, value: year }, `${year}`)),
            )
            : null,
        ),
        // 模型筛选：两级下拉（供应商 → 该供应商的具体模型）。
        // 早先这里是扁平的「模型名」列表：同名模型挂在多家供应商时只会出现
        // 一条，用户看到的就是「只有几个模型」，也选不到渠道 —— 所以改成
        // 按供应商分组，组头可一键全选该供应商的模型。
        modelGroups.length > 0
          ? h('div', { className: 'tu-dropdown', ref: dropdownRef },
            h('span', { className: 'tu-refresh-label' }, t('filter.model')),
            h('button', {
              type: 'button',
              className: 'tu-dropbtn',
              'data-open': modelMenuOpen ? 'true' : 'false',
              onClick: () => {
                const next = !modelMenuOpen
                setModelMenuOpen(next)
                // 用户刚在 DSH 里加了供应商，会立刻点开这个下拉找它；
                // 顺手拉一次快照，不用等下一轮轮询。
                if (next) void refresh()
              },
              'aria-expanded': modelMenuOpen ? 'true' : 'false',
              title: selectedRoutes.length === 1 ? routeLabelOf(selectedRoutes[0]) : undefined,
            },
            h('span', { className: 'tu-dropbtn-text' },
              selectedRoutes.length === 0
                ? t('filter.allModels')
                : selectedRoutes.length === 1
                  ? routeLabelOf(selectedRoutes[0])
                  : `${t('filter.selectedCount')} ${selectedRoutes.length}`),
            h('span', { className: 'tu-caret', 'aria-hidden': true }, '▾'),
            ),
            modelMenuOpen
              ? h('div', { className: 'tu-dropmenu tu-dropmenu-tree' },
                h('div', { className: 'tu-dropmenu-head' },
                  h('button', {
                    type: 'button',
                    className: 'tu-dropitem',
                    'data-checked': selectedRoutes.length === 0 ? 'true' : 'false',
                    onClick: pickAllModels,
                  }, h('span', { className: 'tu-check' }, selectedRoutes.length === 0 ? '✓' : ''), t('filter.allModels')),
                  selectedRoutes.length === 0
                    ? null
                    : h('button', {
                      type: 'button',
                      className: 'tu-dropclear',
                      onClick: pickAllModels,
                    }, t('filter.clear')),
                ),
                h('div', { className: 'tu-dropmenu-hint' }, t('filter.providerGroupHint')),
                ...modelGroups.map((group) => {
                  const state = groupStateOf(group)
                  return h('div', { key: group.route, className: 'tu-dropgroup' },
                    h('button', {
                      type: 'button',
                      className: 'tu-dropgroup-head',
                      title: group.route,
                      'data-state': state,
                      onClick: () => toggleGroup(group),
                    },
                    h('span', { className: 'tu-check' },
                      state === 'all' ? '✓' : state === 'some' ? '−' : ''),
                    // 与明细表 / 悬浮窗同一套身份色，扫一眼能对上是谁
                    h('span', {
                      className: 'tu-dot',
                      'aria-hidden': 'true',
                      style: { background: `hsl(${providerHue(group.route)} 70% 55%)` },
                    }),
                    h('span', { className: 'tu-dropgroup-name' }, group.label),
                    h('span', { className: 'tu-dropgroup-count' },
                      t('filter.providerModels').replace('{n}', String(group.items.length))),
                    ),
                    ...group.items.map((item) => h('button', {
                      key: item.key,
                      type: 'button',
                      className: 'tu-dropitem tu-dropitem-sub',
                      'data-checked': selectedRoutes.includes(item.key) ? 'true' : 'false',
                      // 刚配置、还没调用过的模型没有 token 数，明确写「未使用」，
                      // 不要显示成 0 让人以为统计丢了数据。
                      title: `${item.key} · ${item.unused === true
                        ? t('filter.unused')
                        : t('filter.routeTokens').replace('{tokens}', formatNumber(item.tokens))}`,
                      onClick: () => toggleRoute(item.key),
                    },
                    h('span', { className: 'tu-check' },
                      selectedRoutes.includes(item.key) ? '✓' : ''),
                    h('span', { className: 'tu-dropitem-name' }, item.label),
                    h('span', {
                      className: 'tu-dropitem-tokens',
                      'data-unused': item.unused === true ? 'true' : undefined,
                    }, item.unused === true ? t('filter.unused') : formatCompact(item.tokens)),
                    )),
                  )
                }),
              )
              : null,
          )
          : null,
      )

      /**
       * 平均首字延迟。没有采样时返回 undefined，卡片显示「—」。
       *
       * 只从实时事件累计，历史数据补不出来——所以值很可能比调用次数少，
       * 这是预期行为，不是 bug。
       */
      const ttftAverage = (() => {
        const perf = data?.performance?.total
        if (perf === undefined || perf === null || perf.ttftMs === null) return undefined
        const ms = perf.ttftMs
        if (!Number.isFinite(ms) || ms <= 0) return undefined
        return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
      })()

      const cards = h('div', { className: 'tu-cards' },
        h(MetricCard, { label: t('field.total'), value: totals?.totalTokens ?? 0, accent: true }),
        // 成本卡片：整张卡可点，点击在 USD / RMB 之间切换。
        h('div', {
          className: 'tu-card tu-card-cost',
          title: t('currency.toggleTitle'),
          role: 'button',
          tabIndex: 0,
          onClick: () => setCurrency((current) => (current === 'usd' ? 'cny' : 'usd')),
          onKeyDown: (event) => {
            if (event?.key === 'Enter' || event?.key === ' ') {
              event.preventDefault?.()
              setCurrency((current) => (current === 'usd' ? 'cny' : 'usd'))
            }
          },
        },
        h('div', { className: 'tu-card-label' },
          `${t('field.cost')} · ${currency === 'cny' ? t('currency.cny') : t('currency.usd')}`),
        h('div', { className: 'tu-card-value' },
          formatMoney(costValue)),
        // 预算进度：给花费一个参照系。没有配置预算时完全不显示。
        ),
        h(MetricCard, {
          label: t('field.cacheHitRate'),
          value: Math.round((totals?.cacheHitRate ?? 0) * 100),
          rate: true,
          suffix: '%',
        }),
        h(MetricCard, { label: t('field.input'), value: totals?.inputTokens ?? 0 }),
        h(MetricCard, { label: t('field.output'), value: totals?.outputTokens ?? 0 }),
        h(MetricCard, { label: t('field.cacheRead'), value: totals?.cacheReadTokens ?? 0 }),
        // 「缓存写」换成「平均首字」：
        // DeepSeek 的计费只有「缓存命中 / 未命中」两档，没有独立的缓存写，
        // 各 provider 也都不上报 cacheWriteTokens —— 那个卡片恒为 0，
        // 占着位置没有信息量。首字延迟才是真正关心调用质量的指标。
        h(MetricCard, {
          label: t('field.avgTtft'),
          value: ttftAverage ?? '—',
          raw: true,
        }),
        h(MetricCard, { label: t('field.reasoning'), value: totals?.reasoningTokens ?? 0 }),
        h(MetricCard, { label: t('field.calls'), value: totals?.calls ?? 0 }),
      )

      /**
       * 分组预算进度条。
       *
       * 每个分组是「这些模型的合计额度」。模型名匹配同时接受原始名与
       * 别名后的显示名 —— 用户填 `deepseek-flash` 或 `deepseek-v4.1-flash`
       * 都能命中（别名在 displayModel 里统一）。
       */
      const budgetGroupBars = (() => {
        const groups = data?.config?.budget?.groups ?? []
        if (groups.length === 0) return null
        const byModel = data?.byModel ?? {}
        const rows = []
        // 该分组在当前时间段内的花销。
        //
        // 必须按范围算，不能拿全量历史去比日预算 —— 那会算出几千个百分点，
        // 数字本身没错，但语义完全错了。做法是逐天累加：当天成本 ×
        // 该组 token 占当天总量的比例。
        const dayCost = data?.cost?.byDay ?? {}
        const dayModel = data?.byDayModel ?? {}
        const costByModel = data?.cost?.byModel ?? {}
        const coveredDays = rangeDays.length === 0
          ? Object.keys(data?.byDay ?? {})
          : rangeDays

        for (const group of groups) {
          // 该分组覆盖哪些 provider/model 键
          const members = Object.keys(byModel).filter((key) => {
            const slash = key.indexOf('/')
            const rawName = slash === -1 ? key : key.slice(slash + 1)
            const shown = displayModel(rawName)
            return (group.models ?? []).some((name) => name === rawName || name === shown || name === key)
          })
          if (members.length === 0) continue
          // 组内全是未定价模型时没有可比的成本，跳过而不是显示 0
          if (!members.some((key) => costByModel[key]?.priced === true)) continue

          let used = 0
          for (const day of coveredDays) {
            const counters = dayModel[day]
            if (counters === undefined) continue
            const dayTotal = dayCost[day] ?? 0
            if (dayTotal <= 0) continue
            const allTokens = Object.values(counters).reduce((sum, c) => sum + (c.totalTokens ?? 0), 0)
            if (allTokens <= 0) continue
            let groupTokens = 0
            for (const key of members) groupTokens += counters[key]?.totalTokens ?? 0
            used += dayTotal * (groupTokens / allTokens)
          }

          // 窗口：今日看日预算（没设就跳过），其余看月预算
          const daily = Number(group.dailyUsd) > 0 ? Number(group.dailyUsd) : 0
          const monthly = Number(group.monthlyUsd) > 0 ? Number(group.monthlyUsd) : 0
          let limit = 0
          let label = ''
          if (range === 'today') {
            if (daily <= 0) continue
            limit = daily
            label = t('budget.daily')
          } else {
            if (monthly <= 0) continue
            limit = monthly
            label = t('budget.monthly')
          }
          let shownUsed = used
          if (currency === 'cny') { shownUsed *= usdCny; limit *= usdCny }
          const ratio = limit > 0 ? shownUsed / limit : 0
          const percent = Math.round(ratio * 100)
          const over = ratio >= 1
          const warn = ratio >= 0.8
          rows.push(h('div', { key: group.id, className: 'tu-budget-group' },
            h('span', { className: 'tu-budget-group-name', title: (group.models ?? []).join(', ') }, group.label),
            h('div', { className: 'tu-budget', 'data-level': over ? 'over' : warn ? 'warn' : 'ok' },
              h('div', { className: 'tu-budget-bar' },
                h('div', {
                  className: 'tu-budget-fill',
                  style: { width: `${Math.min(100, percent)}%` },
                }),
              ),
              h('div', { className: 'tu-budget-text' },
                // 超支后百分比的参考价值就没了（真实值可能上千），
                // 改成直接说超出多少钱，比一个吓人的百分比有用。
                over
                  ? `${label} · ${t('budget.over')} ${formatMoney(shownUsed - limit)}`
                  : `${label} ${percent}% · ${t('budget.left')} ${formatMoney(limit - shownUsed)}`),
            ),
          ))
        }
        return rows.length === 0 ? null : h('div', { className: 'tu-budget-groups' }, ...rows)
      })()

      /**
       * 明细表列序：供应商在最前，模型紧随其次。
       *
       * 同一个模型名常常同时挂多家接入（这台机器上有 4 个渠道都在跑
       * deepseek-v4.1-flash），先看到「哪家」才好读后面的量；模型名列退到
       * 第二列，仍在同一行里，不影响对照。
       */
      /**
       * 明细表列集合（按参考图重排）。
       *
       * 共同口径：请求数 = 成功调用 + 失败尝试，成功率 = 成功 / 请求数；
       * Tokens 用紧凑单位（精确值放 title）；成本跟随顶部货币切换。
       *
       * 「速度 / 首字」只有按模型、按供应商两个维度有数据源（来自实时事件
       * 计时，历史回扫补不出来），其它维度不硬凑一列「—」。
       */
      const requestColumn = { key: 'requests', label: t('field.requests'), hint: t('hint.requests') }
      const costColumn = { key: 'cost', label: t('column.cost') }
      const totalColumn = { key: 'total', label: t('field.tokens') }
      const hitRateColumn = { key: 'hitRate', label: t('field.hitRate'), hint: t('hint.hitRate') }
      const successColumn = { key: 'successRate', label: t('field.successRate'), hint: t('hint.successRate') }
      const tpsColumn = { key: 'tps', label: t('column.tps'), hint: t('hint.tps') }
      const ttftColumn = { key: 'ttft', label: t('column.ttft'), hint: t('hint.ttft') }
      const estimatedCostColumn = { key: 'cost', label: `${t('column.cost')}≈`, hint: t('hint.costEstimated') }

      const modelColumns = [
        { key: 'provider', label: t('column.provider'), main: true },
        // 模型名是文本列，跟着靠左：右对齐会把长模型名推成锯齿状
        { key: 'model', label: t('column.model'), align: 'left' },
        requestColumn,
        costColumn,
        totalColumn,
        hitRateColumn,
        successColumn,
        tpsColumn,
        ttftColumn,
      ]

      const providerColumns = [
        { key: 'provider', label: t('column.provider'), main: true },
        requestColumn,
        costColumn,
        totalColumn,
        hitRateColumn,
        successColumn,
        tpsColumn,
        ttftColumn,
      ]

      const dayColumns = [
        { key: 'date', label: t('column.date'), main: true },
        requestColumn,
        costColumn,
        totalColumn,
        hitRateColumn,
        successColumn,
      ]

      const projectColumns = [
        { key: 'project', label: t('column.project'), main: true },
        requestColumn,
        estimatedCostColumn,
        totalColumn,
        hitRateColumn,
        successColumn,
      ]

      const originColumns = [
        { key: 'origin', label: t('column.origin'), main: true },
        requestColumn,
        estimatedCostColumn,
        totalColumn,
        hitRateColumn,
        successColumn,
      ]

      const accountColumns = [
        { key: 'account', label: t('column.account'), main: true },
        requestColumn,
        estimatedCostColumn,
        totalColumn,
        hitRateColumn,
      ]

      const sessionColumns = [
        { key: 'session', label: t('column.session'), main: true },
        { key: 'model', label: t('column.model'), align: 'left' },
        { key: 'lastUsed', label: t('column.lastUsed') },
        { key: 'total', label: t('field.total') },
        // 成本按模型单价折算，峰谷差异还原不了，所以是估算
        { key: 'cost', label: `${t('column.cost')}≈` },
      ]

      // 账号条：当前登录身份、余额、官方用量入口。
      const account = data?.currentAccount
      const accountBar = account === undefined || account === null
        ? null
        : h('div', { className: 'tu-account' },
          h('span', { className: 'tu-account-label' }, t('account.current')),
          h('strong', { className: 'tu-account-name' }, account.name || account.id || '—'),
          (account.balance ?? []).map((wallet) =>
            h('span', { key: wallet.currency, className: 'tu-account-balance' },
              // 平台返回的是高精度小数字符串，格式化后再显示，
              // 否则会出现 10.00000000000000000 这种长尾
              `${t('account.balance')} ${formatMoneyText(wallet.balance)} ${wallet.currency}`)),
          account.usageUrl !== null && account.usageUrl !== undefined
            ? h('a', {
              className: 'tu-link',
              href: account.usageUrl,
              target: '_blank',
              rel: 'noreferrer noopener',
            }, t('account.usagePage'))
            : null,
          account.topUpUrl !== null && account.topUpUrl !== undefined
            ? h('a', {
              className: 'tu-link',
              href: account.topUpUrl,
              target: '_blank',
              rel: 'noreferrer noopener',
            }, t('account.topUp'))
            : null,
        )

      // 失败请求：次数（以及上游真计费时的 token）。
      // 失败请求：Host 默认不返回（适配器在失败路径上报全 0 usage，
      // 这个维度只能给次数、给不出消耗）。开启 trackFailedAttempts 后才渲染。
      const failed = data?.failedAttempts
      const failedBar = failed === null || failed === undefined || (failed.count ?? 0) === 0
        ? null
        : h('div', { className: 'tu-failed' },
          h('span', null, `${t('failed.count')}：${formatNumber(failed.count)}`),
          (failed.billable ?? 0) > 0
            ? h('span', null, `${t('failed.billable')}：${formatNumber(failed.billable)}（${t('failed.tokens')} ${formatCompact(failed.totalTokens ?? 0)}）`)
            : null,
          h('span', { className: 'tu-failed-note' }, t('failed.note')),
        )

      // 图表区块：两张折线 + 一张堆积图。数据点太少时不画（没有信息量）。
      // 「按模型」模式依赖 modelTrend，其它模式依赖 trendSeries。
      const hasModelTrend = (data?.modelTrend?.series?.length ?? 0) > 0
        && (data?.modelTrend?.days?.length ?? 0) >= 2
      const showCharts = !empty && (trendSeries.length >= 2 || hasModelTrend)
      // 图表区：一张可切换模式的主趋势图 + 一张模型占比环形图。
      // 原先三张独立图表占用大量纵向空间，合并后腾出的位置用于更多指标。
      /**
       * 活动热力图。
       *
       * 点击某天会切到「按日期」明细并定位到那天——比只看颜色更有用。
       */
      /**
       * 热力图右侧的关键数字。
       *
       * 热力图回答「什么时候在用」，但看颜色答不了「到底多少」。
       * 这组数字把当期（按 rangeDays 过滤）的量补上，顺便填满横向空间。
       */
      const heatSummary = (() => {
        if (data === undefined) return undefined
        const byDay = data.byDay ?? {}
        const days = (rangeDays.length > 0 ? rangeDays : Object.keys(byDay))
          .filter((day) => byDay[day] !== undefined)
        if (days.length === 0) return undefined
        let tokenSum = 0
        let activeDays = 0
        let peakDay = ''
        let peakValue = 0
        for (const day of days) {
          const value = byDay[day]?.totalTokens ?? 0
          tokenSum += value
          if (value > 0) activeDays += 1
          if (value > peakValue) { peakValue = value; peakDay = day }
        }
        const average = activeDays > 0 ? tokenSum / activeDays : 0
        const items = [
          { label: t('heat.days'), value: `${activeDays} / ${days.length}` },
          { label: t('heat.average'), value: formatCompact(average) },
          {
            label: t('heat.peak'),
            value: formatCompact(peakValue),
            hint: peakDay === '' ? undefined : peakDay.slice(5),
          },
        ]
        // 预算放在这里而不是成本卡片里：卡片高度一致，且这排本来就是
        // 「当期关键数字」——预算正是当期最该看的那个。
        // 性能指标：来自实时事件时间戳。历史数据没有分片时间戳，
        // 回扫补不出来，所以可能为 null —— 显示「—」而不是假 0。
        // 只放输出速度：平均首字已经提到上面的指标卡区了，
        // 两处都显示同一个数字是冗余。
        const perf = data?.performance?.total
        if (perf !== undefined && perf !== null) {
          items.push({
            label: t('heat.tps'),
            value: Number.isFinite(perf.tps) && perf.tps > 0
              ? `${Math.round(perf.tps)} tok/s`
              : '—',
          })
        }
        if (budgetInfo !== undefined) {
          items.push({
            label: budgetInfo.label,
            value: `${budgetInfo.percent}%`,
            hint: budgetInfo.over
              ? `${t('budget.over')} ${formatMoney(budgetInfo.used - budgetInfo.limit)}`
              : `${t('budget.left')} ${formatMoney(Math.max(0, budgetInfo.limit - budgetInfo.used))}`,
            level: budgetInfo.over ? 'over' : budgetInfo.warn ? 'warn' : 'ok',
          })
        }
        return items
      })()

      const heatmap = empty
        ? null
        : h(ActivityHeatmap, {
          // 热力图是**全局视图**：固定显示近一年，刻意不跟随顶部的
          // 范围/年份筛选。它的用途是看长期使用节奏，跟着筛选变反而会
          // 失去「一年里什么时候用得多」这个唯一的参照。
          byDay: data?.byDay,
          today: data?.today,
          t,
          summary: heatSummary,
          activeDay: dayFrom,
          onPickDay: (day) => {
            setTableView('day')
            setDayFrom(day)
            setDayTo(day)
            setPage(0)
          },
        })

      const charts = showCharts
        ? h('div', { className: 'tu-grid-2' },
          h('section', { className: 'tu-section' },
            h('div', { className: 'tu-section-head' },
              h('h2', { className: 'tu-section-title' },
                `${t('chart.title')} · ${t(`chart.granularity.${trendGranularity}`)}`),
              h('div', { className: 'tu-tabs tu-tabs-sm' },
                chartModes.map((option) => h('button', {
                  key: option.id,
                  type: 'button',
                  className: 'tu-tab',
                  'data-active': chartMode === option.id ? 'true' : 'false',
                  onClick: () => setChartMode(option.id),
                }, t(option.labelKey))),
              ),
            ),
            h(TrendChart, {
              points: trendSeries,
              mode: chartMode,
              t,
              // 传按范围重建的版本，而不是 Host 的全量 modelTrend ——
              // 否则切「今日」时曲线仍显示全部历史（用户实测发现）
              modelTrend: scopedModelTrend,
            }),
          ),
          /**
           * 右列：环形图 + 热力图竖排。
           *
           * 热力图天然是「小方块」——10~26 周也就 150~420px 宽，
           * 放进整行卡片会让左右失衡。放右侧栏（约 500px）正合适。
           */
          modelPieItems.length > 0
            ? h('section', { className: 'tu-section' },
              // 与左侧用同一个标题容器：左侧标题行含模式切换按钮、更高，
              // 若右侧直接放裸 h2，两列卡片顶部就会错位。
              h('div', { className: 'tu-section-head' },
                h('h2', { className: 'tu-section-title' }, t('chart.pie.title')),
              ),
              h(DonutChart, { items: modelPieItems, t, centerLabel: t('chart.pie.total') }),
            )
            : null,
        )
        : null

      // 明细区：一次只显示一张表，用标签切换。
      // 原先六张表纵向堆叠，页面要滚很久才能看到后面的维度。
      const tableViews = [
        // 供应商放第一位：参考图那套「一行一个供应商」的口径，也是用户
        // 最常看的一张表（哪条渠道花得多、成功率如何）。
        { id: 'provider', labelKey: 'table.provider', columns: providerColumns, rows: providerRows },
        { id: 'model', labelKey: 'table.model', columns: modelColumns, rows: modelRows },
        { id: 'origin', labelKey: 'table.origin', columns: originColumns, rows: originRows },
        { id: 'project', labelKey: 'table.project', columns: projectColumns, rows: projectRows },
        { id: 'account', labelKey: 'table.account', columns: accountColumns, rows: accountRows },
        { id: 'day', labelKey: 'table.day', columns: dayColumns, rows: dayRows },
        // 余额不在这里：它是「配置 + 状态」，与用量表性质不同，
        // 统一放在顶部的「供应商」页面，避免同一个东西两处入口。
      ]
      if (data?.config?.showSessions === true) {
        tableViews.push({ id: 'session', labelKey: 'column.session', columns: sessionColumns, rows: sessionRows })
      }
      const activeView = tableViews.find((view) => view.id === tableView) ?? tableViews[0]

      const emptyView = h('div', { className: 'tu-empty' }, t('empty'))
      const sections = empty
        ? emptyView
        : h('section', { className: 'tu-section' },
          h('div', { className: 'tu-section-head' },
            h('h2', { className: 'tu-section-title' }, t('table.tabs')),
            h('div', { className: 'tu-tabs tu-tabs-sm tu-tabs-wrap' },
              tableViews.map((view) => h('button', {
                key: view.id,
                type: 'button',
                className: 'tu-tab',
                'data-active': activeView.id === view.id ? 'true' : 'false',
                onClick: () => setTableView(view.id),
              }, t(view.labelKey)),
              ),
            ),
          ),
          // 「按日期」视图：日期范围选择 + 分页，避免一次渲染几百行。
          activeView.id === 'day'
            ? h('div', { className: 'tu-daterange' },
              h('label', { className: 'tu-datefield' },
                h('span', null, t('day.from')),
                h('input', {
                  type: 'date',
                  className: 'tu-dateinput',
                  value: dayFrom,
                  max: dayTo !== '' ? dayTo : undefined,
                  onChange: (event) => { setDayFrom(event.target.value); setPage(0) },
                }),
              ),
              h('label', { className: 'tu-datefield' },
                h('span', null, t('day.to')),
                h('input', {
                  type: 'date',
                  className: 'tu-dateinput',
                  value: dayTo,
                  min: dayFrom !== '' ? dayFrom : undefined,
                  onChange: (event) => { setDayTo(event.target.value); setPage(0) },
                }),
              ),
              dayFrom !== '' || dayTo !== ''
                ? h('button', {
                  type: 'button', className: 'tu-button',
                  onClick: () => { setDayFrom(''); setDayTo(''); setPage(0) },
                }, t('day.clear'))
                : null,
              h('span', { className: 'tu-daterange-meta' },
                `${formatNumber(dayRowsFiltered.length)} ${t('pager.rows')}`),
            )
            : null,
          h(UsageTable, {
            columns: activeView.columns,
            rows: activeView.rows,
            emptyText: t('empty'),
          }),
          // 只有日期视图需要分页。
          activeView.id === 'day' && pageCount > 1
            ? h('div', { className: 'tu-pager' },
              h('button', {
                type: 'button', className: 'tu-button',
                disabled: safePage <= 0,
                onClick: () => setPage((current) => Math.max(0, current - 1)),
              }, t('pager.prev')),
              h('span', { className: 'tu-pager-info' },
                `${t('pager.info')} ${safePage + 1} ${t('pager.of')} ${pageCount} ${t('pager.pages')}`),
              h('button', {
                type: 'button', className: 'tu-button',
                disabled: safePage >= pageCount - 1,
                onClick: () => setPage((current) => Math.min(pageCount - 1, current + 1)),
              }, t('pager.next')),
            )
            : null,
          activeView.id === 'account' ? h('p', { className: 'tu-hint' }, t('account.note')) : null,
        )

      const integrityOk = data?.integrity?.consistent !== false
      const warn = integrityOk
        ? null
        : h('div', { className: 'tu-warn' }, t('integrityWarn'))

      // 补价弹窗：为匹配不到价格的模型手工填单价（每百万 token，美元）。
      // 中转站常用自定义模型名（qfmodel 之类），自动匹配注定覆盖不到，
      // 没有这个入口这些模型的成本永远是 0。
      // 补价弹窗：单价（每百万 token，美元）+ 缓存读取价 + 供应商级分组倍率。
      // 中转站常用自定义模型名（qfmodel 之类），自动匹配注定覆盖不到，
      // 没有这个入口这些模型的成本永远是 0。
      const priceModal = priceDialog === null ? null : (() => {
        const field = (label, key, step) => h('label', { className: 'tu-pricefield' },
          h('span', null, label),
          h('input', {
            type: 'number', step, min: '0',
            className: 'tu-priceinput',
            value: priceDialog[key],
            placeholder: key === 'cacheRead' || key === 'offCacheRead' ? t('cost.cacheReadHint') : undefined,
            onChange: (event) => setPriceDialog((current) => (
              current === null ? null : { ...current, [key]: event.target.value })),
          }),
        )
        const timeInput = (value, onChange) => h('input', {
          type: 'time', step: '60',
          className: 'tu-priceinput tu-peak-time',
          value,
          onChange: (event) => onChange(event.target.value),
        })
        const updateRow = (index, patch) => setPriceDialog((current) => {
          if (current === null) return null
          const rows = Array.isArray(current.offRows) ? current.offRows.slice() : []
          rows[index] = { ...rows[index], ...patch }
          return { ...current, offRows: rows }
        })
        const rowDays = (row) => (Array.isArray(row?.days) ? row.days : [])
        const weekdayNames = t('cost.weekdayNames').split(' ')
        const peakRow = (row, index) => h('div', { className: 'tu-peak-row', key: `peak-row-${index}` },
          h('div', { className: 'tu-peak-days' },
            ...weekdayNames.map((name, dayIndex) => {
              const day = dayIndex + 1
              const on = rowDays(row).includes(day)
              return h('button', {
                key: `peak-day-${day}`,
                type: 'button',
                className: 'tu-peak-day',
                'data-on': on ? 'true' : undefined,
                title: name,
                onClick: () => {
                  const days = rowDays(row)
                  const next = on ? days.filter((value) => value !== day) : [...days, day].sort((a, b) => a - b)
                  updateRow(index, { days: next })
                },
              }, name)
            }),
            // 全不选 = 每天；给个显式按钮，省得挨个取消。
            h('button', {
              key: 'peak-day-all',
              type: 'button',
              className: 'tu-peak-day tu-peak-day-all',
              'data-on': rowDays(row).length === 0 ? 'true' : undefined,
              title: t('cost.peakEveryDay'),
              onClick: () => updateRow(index, { days: [] }),
            }, t('cost.peakEveryDay'))),
          h('span', { className: 'tu-peak-range' },
            row.allDay === true
              ? h('span', { className: 'tu-peak-allday' }, t('cost.peakAllDay'))
              : timeInput(row.start, (value) => updateRow(index, { start: value })),
            row.allDay === true
              ? null
              : h('span', { className: 'tu-peak-dash' }, '–'),
            row.allDay === true
              ? null
              : timeInput(row.end, (value) => updateRow(index, { end: value }))),
          h('label', { className: 'tu-peak-check' },
            h('input', {
              type: 'checkbox',
              checked: row.allDay === true,
              onChange: (event) => updateRow(index, { allDay: event.target.checked }),
            }),
            h('span', null, t('cost.peakAllDay'))),
          h('button', {
            type: 'button',
            className: 'tu-peak-remove',
            title: t('cost.peakRemove'),
            onClick: () => setPriceDialog((current) => {
              if (current === null) return null
              const rows = Array.isArray(current.offRows) ? current.offRows.slice() : []
              if (rows.length <= 1) return { ...current, offRows: [{ days: [], start: '00:30', end: '08:30', allDay: false }] }
              rows.splice(index, 1)
              return { ...current, offRows: rows }
            }),
          }, '×'))
        const appendRow = (row) => setPriceDialog((current) => {
          if (current === null) return null
          const rows = Array.isArray(current.offRows) ? current.offRows.slice() : []
          // row 也可以是函数：拿上一行算出新行，用于「沿用星期」的追加。
          rows.push(typeof row === 'function' ? row(rows[rows.length - 1]) : row)
          return { ...current, offRows: rows }
        })
        const offsetNow = -new Date().getTimezoneOffset()
        const tzSign = offsetNow >= 0 ? '+' : '-'
        const tzAbs = Math.abs(offsetNow)
        const tzLabel = `UTC${tzSign}${Math.floor(tzAbs / 60)}${tzAbs % 60 === 0 ? '' : `:${String(tzAbs % 60).padStart(2, '0')}`}`
        return h('div', {
          className: 'tu-modal-backdrop',
          onClick: (event) => { if (event?.target === event?.currentTarget) setPriceDialog(null) },
        },
        h('div', { className: 'tu-modal', role: 'dialog', 'aria-modal': 'true', style: { maxHeight: '82vh', overflow: 'auto' } },
          h('div', { className: 'tu-modal-title' },
            `${t('cost.overrideTitle')} · ${priceDialog.displayKey ?? priceDialog.model}`),
          // 作用域说明：这条价格是「只对这家供应商」还是「所有供应商共用」
          h('p', { className: 'tu-hint' },
            priceDialog.provider === ''
              ? t('cost.scopeModel')
              : priceDialog.scope === 'provider'
                ? `${t('cost.scopeProvider')}（${priceDialog.providerLabel || priceDialog.provider}）`
                : priceDialog.scope === 'model'
                  ? `${t('cost.scopeInherited')}（${priceDialog.providerLabel || priceDialog.provider}）`
                  : `${t('cost.scopeNotPriced')}（${priceDialog.providerLabel || priceDialog.provider}）`),
          // 保存失败就地显示：早先这里什么都不显示，表现成「点了没反应」
          priceDialog.error === undefined || priceDialog.error === ''
            ? null
            : h('p', { className: 'tu-modal-error' }, priceDialog.error),
          h('p', { className: 'tu-hint' }, t('cost.overrideHint')),
          h('div', { className: 'tu-priceform' },
            // 开了峰谷后，上面这套就是峰时价（Host 的 base 价），下面那套是谷时价。
            field(t(priceDialog.peakOn === true ? 'cost.peakPeakInputPerM' : 'cost.inputPerM'), 'input', '0.001'),
            field(t(priceDialog.peakOn === true ? 'cost.peakPeakOutputPerM' : 'cost.outputPerM'), 'output', '0.001'),
            field(t(priceDialog.peakOn === true ? 'cost.peakPeakCacheReadPerM' : 'cost.cacheReadPerM'), 'cacheRead', '0.0001'),
            priceDialog.provider === ''
              ? null
              : field(t('cost.multiplierLabel'), 'multiplier', '0.0001'),
          ),
          priceDialog.provider === ''
            ? null
            : h('p', { className: 'tu-hint' },
              `${t('cost.multiplierHint')}（${priceDialog.providerLabel || priceDialog.provider}）`),
          h('label', { className: 'tu-float-check', style: { marginTop: '10px' } },
            h('input', {
              type: 'checkbox',
              checked: priceDialog.peakOn === true,
              onChange: (event) => setPriceDialog((current) => (
                current === null ? null : { ...current, peakOn: event.target.checked })),
            }),
            h('span', null, t('cost.peakTitle'))),
          priceDialog.peakOn !== true ? null : h('div', { className: 'tu-peak' },
            h('p', { className: 'tu-hint' }, `${t('cost.peakHint')}（${tzLabel}）`),
            h('div', { className: 'tu-peak-modes' },
              h('button', {
                type: 'button', className: 'tu-float-segbtn',
                'data-on': priceDialog.peakMode !== 'peak' ? 'true' : undefined,
                onClick: () => setPriceDialog((current) => (current === null
                  ? null
                  : { ...current, peakMode: 'off' })),
              }, t('cost.peakModeOff')),
              h('button', {
                type: 'button', className: 'tu-float-segbtn',
                'data-on': priceDialog.peakMode === 'peak' ? 'true' : undefined,
                // 切到峰时语义时，没动过的「每天 00:30-08:30」默认行会变成
                // 「把凌晨算成高峰」，这里顺手换成工作日白天两段。
                onClick: () => setPriceDialog((current) => (current === null
                  ? null
                  : { ...current, peakMode: 'peak', offRows: peakModeSuggestRows(current.offRows) })),
              }, t('cost.peakModePeak'))),
            ...(Array.isArray(priceDialog.offRows) && priceDialog.offRows.length > 0
              ? priceDialog.offRows.map((row, index) => peakRow(row, index))
              : [peakRow({ days: [], start: '00:30', end: '08:30', allDay: false }, 0)]),
            h('div', { className: 'tu-peak-actions' },
              h('button', {
                type: 'button', className: 'tu-button',
                onClick: () => appendRow((last) => nextPeakRow(last)),
              }, `+ ${t('cost.peakAddRow')}`),
              h('button', {
                type: 'button', className: 'tu-button',
                onClick: () => appendRow({ days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00', allDay: false }),
              }, `+ ${t('cost.peakAddWorkday')}`),
              h('button', {
                type: 'button', className: 'tu-button',
                onClick: () => appendRow({ days: [6, 7], start: '00:00', end: '00:00', allDay: true }),
              }, `+ ${t('cost.peakWeekend')}`)),
            (() => {
              const preview = peakSchedulePreview(
                priceDialog.offRows,
                priceDialog.peakMode === 'peak' ? 'peak' : 'off',
                t,
              )
              return h('div', { className: 'tu-peak-preview' },
                h('p', { className: 'tu-peak-preview-text' }, preview.text),
                preview.warn === '' ? null : h('p', { className: 'tu-peak-preview-warn' }, preview.warn))
            })(),
            h('div', { className: 'tu-priceform' },
              field(t('cost.offPeakInputPerM'), 'offInput', '0.001'),
              field(t('cost.offPeakOutputPerM'), 'offOutput', '0.001'),
              field(t('cost.offPeakCacheRead'), 'offCacheRead', '0.0001'),
            )),
          h('div', { className: 'tu-modal-actions' },
            h('button', {
              type: 'button', className: 'tu-button',
              onClick: () => setPriceDialog(null),
            }, t('dialog.ok')),
            // 只有「这条渠道有专属价」或「正在编辑通用价」时才有可删的条目：
            // 继承态（用的是通用价）删专属价等于空操作，直接不给按钮。
            priceDialog.scope === 'provider' || (priceDialog.scope === 'model' && priceDialog.provider === '')
              ? h('button', {
                type: 'button', className: 'tu-button',
                onClick: () => { void savePriceOverride({ ...priceDialog, input: '', output: '', cacheRead: '' }, { skipMultiplier: true }) },
              }, priceDialog.scope === 'provider' ? t('cost.removeScoped') : t('cost.remove'))
              : null,
            h('button', {
              type: 'button', className: 'tu-button tu-button-primary',
              onClick: () => { void savePriceOverride(priceDialog) },
            }, t('cost.save')),
          ),
        ))
      })()

      // 添加/编辑供应商弹窗：名称、地址、密钥、接口格式，
      // 以及「该服务的模型」勾选与「模型设置」（别名 / 上下文 / 输出上限）。
      // 模型清单弹窗：点供应商卡片上的「N 个模型」打开。
      // 目的是快速确认「这个站点到底能用哪些模型」，而不是先点编辑再翻。
      const modelsModal = modelsDialog === null ? null : h('div', {
        className: 'tu-modal-backdrop',
        onClick: (event) => { if (event?.target === event?.currentTarget) setModelsDialog(null) },
      },
      h('div', { className: 'tu-sheet tu-sheet-narrow', role: 'dialog', 'aria-modal': 'true' },
        h('div', { className: 'tu-sheet-head' },
          h('div', { className: 'tu-sheet-headings' },
            h('h2', { className: 'tu-sheet-title' },
              `${modelsDialog.label} · ${modelsDialog.models.length} ${t('supplier.models')}`),
            h('p', { className: 'tu-sheet-sub' }, t('models.inDsh')),
          ),
        ),
        h('div', { className: 'tu-sheet-body' },
          modelsDialog.models.length === 0
            ? h('p', { className: 'tu-hint' }, t('models.empty'))
            : h('div', { className: 'tu-models-list' },
              ...modelsDialog.models.map((model) => h('div', {
                key: model.id, className: 'tu-model-item',
              },
              h('div', { className: 'tu-model-item-head' },
                h('span', { className: 'tu-model-item-id', title: model.id }, model.id),
                h('button', {
                  type: 'button', className: 'tu-btn tu-btn-ghost tu-btn-xs',
                  onClick: () => {
                    // 复制模型 ID：配置别处时常用
                    try { navigator.clipboard.writeText(model.id) } catch { /* 忽略 */ }
                  },
                }, t('models.copy')),
              ),
              model.name === undefined || model.name === ''
                ? null
                : h('div', { className: 'tu-model-item-alias' }, model.name),
              h('div', { className: 'tu-model-item-meta' },
                model.contextWindow === undefined
                  ? null
                  : h('span', null,
                    `${t('models.context')} ${model.contextWindow}`
                    // 标出来源：用户分不清这个值是自动识别的还是自己填的
                    + (model.contextWindowSource === 'manual' ? ` ${t('models.manualMark')}` : '')),
                model.maxOutput === undefined
                  ? null
                  : h('span', null,
                    `${t('models.maxOutput')} ${model.maxOutput}`
                    + (model.maxOutputSource === 'manual' ? ` ${t('models.manualMark')}` : '')),
                // 能力三角：分开表达，而不是一个 image 布尔
                model.supportsImages === true ? h('span', { className: 'tu-model-cap' }, t('models.images')) : null,
                model.supportsDocuments === true ? h('span', { className: 'tu-model-cap' }, t('models.documents')) : null,
                model.nativeWebSearch === true ? h('span', { className: 'tu-model-cap' }, t('models.webSearch')) : null,
                Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0
                  // 档位条目可能是 `{level, wire}` 对象，直接 join 会得到
                  // [object Object]，这里取档位名；自定义拼写单独标注。
                  ? h('span', null, `${t('models.thinking')} ${model.thinkingLevels
                    .map((item) => {
                      const level = typeof item === 'string' ? item : item?.level
                      const wire = typeof item === 'string' ? undefined : item?.wire
                      return wire !== undefined && wire !== level ? `${level}→${wire}` : level
                    })
                    .filter((x) => x !== undefined)
                    .join(' / ')}`)
                  : null,
              ),
              )),
            ),
        ),
        h('div', { className: 'tu-sheet-foot' },
          h('span', { className: 'tu-sheet-foot-note' }, ''),
          h('div', { className: 'tu-sheet-foot-actions' },
            h('button', {
              type: 'button', className: 'tu-btn',
              onClick: () => setModelsDialog(null),
            }, t('dialog.ok')),
          ),
        ),
      ))

      const supplierModal = supplierForm === null ? null : (() => {
        const form = supplierForm
        const available = form.available ?? []
        const selected = form.models ?? []
        const selectedIds = new Set(selected.map((model) => model.id))
        const keyword = String(form.keyword ?? '').trim().toLowerCase()
        const visible = keyword === ''
          ? available
          : available.filter((model) => model.id.toLowerCase().includes(keyword))

        // 上下文窗口的常用档位：比自由输入更快，也避免手滑填错量级。
        const CONTEXT_PRESETS = [128_000, 200_000, 256_000, 1_000_000]
        // DSH 底层 pi-ai 实际装载的协议适配器。选错会导致请求格式不符。
        const API_OPTIONS = [
          { id: 'openai-completions', labelKey: 'api.openai-completions' },
          { id: 'openai-responses', labelKey: 'api.openai-responses' },
          { id: 'anthropic-messages', labelKey: 'api.anthropic-messages' },
        ]
        // DSH 的思考等级全集（取自 pi-ai 的 EXTENDED_THINKING_LEVELS）。
        // 注意 xhigh / max 必须在 reasoningEfforts 里显式出现才算支持。
        const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

        const setField = (key, value) => setSupplierForm((current) => (
          current === null ? null : { ...current, [key]: value }))

        /** 端点比较用：忽略首尾空白与尾部斜杠。 */
        const normalizeUrl = (value) => String(value ?? '').trim().replace(/\/+$/u, '')

        /**
         * 「留空复用 DSH 凭据」是否仍然成立。
         *
         * 采纳发现项时把当时的地址记进 `keyReuseBaseUrl`：一旦用户换了服务
         * 或改了地址，这条 provider 已不是原来那条，必须重新要求密钥 ——
         * 否则会拿 A 平台的 key 去配 B 平台（保存/取模型时还会把 A 的凭据
         * 发给 B 的地址）。
         */
        const canReuseKey = (target = form) => target.keyReuse === true
          && String(target.keyEnv ?? '').trim() !== ''
          && normalizeUrl(target.baseUrl) === normalizeUrl(target.keyReuseBaseUrl)

        const toggleModel = (model) => setSupplierForm((current) => {
          if (current === null) return null
          const models = current.models ?? []
          const exists = models.some((entry) => entry.id === model.id)
          return {
            ...current,
            models: exists
              ? models.filter((entry) => entry.id !== model.id)
              : [...models, (() => {
                /**
                 * 自动填充优先级：**端点返回的 > 模型目录的 > 留空**。
                 *
                 * 注意端点数据要排第一：DSH 0.21 起 pi-ai 的模型能力目录不再
                 * 随 profile 安装，`catalogEntry` 实际上恒为 undefined，只靠它
                 * 就永远填不上思考档位。而端点（/v1/models）通常就带推理信息，
                 * 已在 normalizeModelList 里解析到 model.thinkingLevels。
                 *
                 * 填充只是**初值**：填好之后用户仍可在右侧逐档增删（走
                 * patchModel），自动填充不会覆盖用户的选择 —— 消勾再勾会重新
                 * 取端点值，这是显式的重新开始。
                 */
                const cap = catalogEntry(model.id)
                const endpointLevels = Array.isArray(model.thinkingLevels) ? model.thinkingLevels : undefined
                return {
                  id: model.id,
                  name: model.name ?? '',
                  contextWindow: model.contextWindow ?? cap?.contextWindow,
                  maxOutput: model.maxOutput ?? cap?.maxTokens,
                  thinkingLevels: endpointLevels ?? cap?.thinkingLevels ?? [],
                  // 端点显式给了推理标记时以它为准
                  reasoning: model.reasoning === true || cap?.reasoning === true,
                  image: cap?.input === undefined ? true : cap.input.includes('image'),
                }
              })()],
          }
        })
        const patchModel = (id, patch) => setSupplierForm((current) => (current === null ? null : {
          ...current,
          models: (current.models ?? []).map((entry) => (
            entry.id === id ? { ...entry, ...patch } : entry)),
        }))

        /**
         * 调整已选模型的顺序。
         *
         * 为什么需要：同步到 DSH 时按此顺序生成 models 数组，用户希望
         * 常用模型排在前面以便在选择器里快速找到。用上下移动而不是 HTML5
         * 拖拽：零依赖、可键盘操作、在移动端也能用。
         *
         * @param {string} id 要移动的模型
         * @param {-1|1} delta 负值上移，正值下移
         */
        const moveModel = (id, delta) => setSupplierForm((current) => {
          if (current === null) return null
          const models = [...(current.models ?? [])]
          const from = models.findIndex((entry) => entry.id === id)
          if (from === -1) return current
          const to = from + delta
          if (to < 0 || to >= models.length) return current
          const [moved] = models.splice(from, 1)
          models.splice(to, 0, moved)
          return { ...current, models }
        })

        /** 字段标题；required 为 true 时带红色星号。 */
        /**
         * 查模型目录里该模型的能力。
         *
         * 目录由 Host 从 pi-ai 的 providers/data 读取，含推理能力、支持的
         * 思考档位、上下文与输出上限、输入类型。拿不到返回 undefined。
         */
        /**
         * 取档位条目里的档位名。
         *
         * 历史数据是字符串（'high'），新数据是 `{ level, wire }` 对象。
         * 两种都要能读，否则旧配置会失效。
         */
        const levelOf = (item) => (typeof item === 'string' ? item : item?.level)

        /**
         * 取档位条目的协议拼写值。没有自定义时与档位名相同。
         */
        const wireOf = (item) => {
          if (typeof item === 'string') return item
          const wire = item?.wire
          return typeof wire === 'string' && wire !== '' ? wire : item?.level
        }

        const catalogEntry = (id) => {
          const catalog = data?.modelCatalog
          if (catalog === null || catalog === undefined) return undefined
          return catalog[id]
        }

        const fieldLabel = (text, required = false) => h('span', { className: 'tu-flabel' },
          text,
          required ? h('span', { className: 'tu-req', title: t('supplier.required') }, '*') : null,
        )
        const input = (value, placeholder, onInput, extra = {}) => h('input', {
          type: 'text',
          className: 'tu-input',
          value: value ?? '',
          placeholder,
          onChange: (event) => onInput(event.target.value),
          ...extra,
        })

        return h('div', {
          className: 'tu-modal-backdrop',
          onClick: (event) => { if (event?.target === event?.currentTarget) setSupplierForm(null) },
        },
        h('div', { className: 'tu-sheet', role: 'dialog', 'aria-modal': 'true' },

          // 头部
          h('div', { className: 'tu-sheet-head' },
            h('div', { className: 'tu-sheet-headings' },
              h('h2', { className: 'tu-sheet-title' },
                form.editing === true ? t('supplier.formEdit') : t('supplier.formTitle')),
              h('p', { className: 'tu-sheet-sub' }, t('supplier.syncExplain')),
            ),
            h('span', {
              className: 'tu-chip',
              'data-tone': form.editing === true ? 'neutral' : 'brand',
            }, form.editing === true ? t('supplier.editing') : t('supplier.addNew')),
          ),

          h('div', { className: 'tu-sheet-body' },

            // ① 先选服务：选完自动填地址与协议，比手抄 baseURL 可靠
            h('div', { className: 'tu-row' },
              h('div', { className: 'tu-col tu-col-grow' },
                fieldLabel(t('supplier.service'), true),
                h('select', {
                  className: 'tu-input tu-select',
                  value: form.service ?? 'custom',
                  onChange: (event) => {
                    const preset = SERVICE_PRESETS.find((entry) => entry.id === event.target.value)
                    if (preset === undefined) return
                    setSupplierForm((current) => {
                      if (current === null) return null
                      // 关键：切换服务必须**整组替换**地址与协议。
                      // 之前只在非 custom 时覆盖，导致「先选 DeepSeek 再切自定义」
                      // 会残留 deepseek 的地址，用户以为清空了其实没有。
                      // 「自定义」类的预设地址由用户填，其余用预设地址
                      const needsUrl = preset.baseUrl === ''
                      return {
                        ...current,
                        service: preset.id,
                        baseUrl: needsUrl ? '' : preset.baseUrl,
                        api: preset.api,
                        // 余额接口类型从预设直接带过来，不再让用户二次选
                        balanceKind: preset.balanceKind ?? 'auto',
                        // 名称跟随服务走；自定义时清空让用户自己填
                        label: needsUrl ? '' : preset.label,
                        // 换服务等于换站点，旧模型列表不再适用
                        models: [],
                        available: [],
                        keyword: '',
                        activeModel: undefined,
                        // 取列表的失败提示也属于旧站点，一起清掉
                        modelsError: '',
                        // 新站点上从「可添加」条目继承的凭据引用属于旧 provider，
                        // 必须一并丢弃；编辑已有站点时保留它自己的凭据引用。
                        ...(current.editing === true
                          ? {}
                          : { keyEnv: '', keyReuse: false, keyReuseBaseUrl: undefined }),
                      }
                    })
                  },
                },
                h('option', { value: 'custom' }, t('supplier.customEndpoint')),
                ...SERVICE_PRESETS.filter((entry) => entry.id !== 'custom')
                  .map((entry) => h('option', { key: entry.id, value: entry.id }, entry.label)),
                ),
              ),
              h('div', { className: 'tu-col tu-col-wide' },
                fieldLabel(t('supplier.name'), true),
                input(form.label, t('supplier.namePlaceholder'), (value) => setField('label', value)),
              ),
            ),

            // 选完服务后展示它的能力提示：余额能不能查、要什么凭据
            (() => {
              const preset = SERVICE_PRESETS.find((entry) => entry.id === (form.service ?? 'custom'))
              if (preset === undefined || preset.id === 'custom') return null
              const balanceText = preset.balance === 'yes' ? t('supplier.balanceYes')
                : preset.balance === 'admin' ? t('supplier.balanceAdmin')
                  : preset.balance === 'oauth' ? t('supplier.balanceOauth')
                    : t('supplier.balanceNo')
              // 订阅制查的是「用量与限额」，不是账户余额——措辞要分开，
              // 否则用户会以为 Coding Plan 也有余额概念。
              const capLabel = preset.plan === true ? t('supplier.quotaCap') : t('supplier.balanceCap')
              return h('p', { className: 'tu-serviceinfo' },
                h('span', { className: `tu-captag ${preset.balance === 'yes' ? 'tu-captag-ok' : 'tu-captag-no'}` },
                  `${capLabel}：${balanceText}`),
                preset.keyHint === undefined
                  ? null
                  : h('span', { className: 'tu-servicehint' }, `${t('supplier.keyHintLabel')}：${preset.keyHint}`),
              )
            })(),

            h('div', { className: 'tu-row' },
              h('div', { className: 'tu-col tu-col-grow' },
                fieldLabel(t('supplier.baseUrl'), true),
                input(form.baseUrl, t('supplier.urlPlaceholder'), (value) => setField('baseUrl', value), { type: 'url' }),
              ),
            ),
            h('div', { className: 'tu-row' },
              h('div', { className: 'tu-col tu-col-grow' },
                fieldLabel(t('supplier.apiKey'), form.editing !== true && !canReuseKey()),
                h('input', {
                  type: 'password',
                  className: 'tu-input',
                  value: form.apiKey,
                  placeholder: t('supplier.keyPlaceholder'),
                  onChange: (event) => setField('apiKey', event.target.value),
                }),
                canReuseKey()
                  ? h('p', { className: 'tu-hint' },
                    `${t('supplier.keyReuse')} · ${form.keyEnv}`)
                  : null,
              ),
              h('div', { className: 'tu-col' },
                fieldLabel(t('supplier.apiFormat')),
                h('select', {
                  className: 'tu-input tu-select',
                  value: form.api ?? 'openai-completions',
                  onChange: (event) => setField('api', event.target.value),
                },
                ...API_OPTIONS.map((option) => h('option', {
                  key: option.id, value: option.id,
                }, t(option.labelKey))),
                ),
              ),
            ),
            h('p', { className: 'tu-note' },
              h('span', { className: 'tu-note-icon' }, '🔒'),
              t('supplier.secretNote'),
            ),

            // 手动余额：站点没有标准余额接口时的兜底
            form.editing === true
              ? h('div', { className: 'tu-row' },
                h('div', { className: 'tu-col' },
                  fieldLabel(t('supplier.balanceUsd')),
                  h('input', {
                    type: 'number', step: '0.01', min: '0',
                    className: 'tu-input',
                    value: form.manualBalance ?? '',
                    placeholder: '0.00',
                    onChange: (event) => setField('manualBalance', event.target.value),
                  }),
                ),
                h('div', { className: 'tu-col tu-col-grow' },
                  h('p', { className: 'tu-hint' }, t('supplier.probeUnsupported')),
                ),
              )
              : null,

            // ② 模型：左侧列表勾选，右侧配置选中模型的参数。
            //    这种「列表 + 详情」比一行塞七列更容易看清：
            //    容量、思考等级、附件都属于「单模型属性」，不该挤在表格里。
            h('div', { className: 'tu-sec' },
              h('div', { className: 'tu-sec-head' },
                h('div', { className: 'tu-sec-title' },
                  t('supplier.modelList'),
                  selected.length > 0
                    ? h('span', { className: 'tu-count' }, `${selected.length}`)
                    : null,
                ),
                h('div', { className: 'tu-sec-actions' },
                  h('input', {
                    type: 'search',
                    className: 'tu-input tu-search',
                    placeholder: t('supplier.searchModel'),
                    value: form.keyword ?? '',
                    onChange: (event) => setField('keyword', event.target.value),
                  }),
                  h('button', {
                    type: 'button',
                    className: 'tu-btn tu-btn-ghost',
                    disabled: supplierBusy === 'models' || form.baseUrl === '',
                    onClick: () => { void fetchSupplierModels(form.baseUrl, form.apiKey, form.id) },
                  }, supplierBusy === 'models' ? t('supplier.fetching') : t('supplier.fetchModels')),
                ),
              ),

              h('div', { className: 'tu-split' },
                // ── 左：模型勾选列表 ──
                h('div', { className: 'tu-list-pane' },
                  available.length === 0 && selected.length === 0
                    ? h('div', { className: 'tu-empty-block tu-empty-inline' },
                      // 失败原因就地显示：表单是覆盖层，页面级提示会被挡住
                      form.modelsError !== undefined && form.modelsError !== ''
                        ? h('div', { className: 'tu-notice', 'data-kind': 'error' }, form.modelsError)
                        : null,
                      h('div', { className: 'tu-empty-title' }, t('supplier.needUrl')),
                      h('div', { className: 'tu-empty-hint' }, t('supplier.fetchHint')),
                    )
                    : h('div', { className: 'tu-mlist' },
                      ...visible.map((model) => {
                        const on = selectedIds.has(model.id)
                        const active = form.activeModel === model.id
                        return h('div', {
                          key: model.id,
                          className: 'tu-mlist-row',
                          'data-picked': on ? 'true' : 'false',
                          'data-active': active ? 'true' : 'false',
                          onClick: () => setField('activeModel', model.id),
                        },
                        h('input', {
                          type: 'checkbox',
                          className: 'tu-checkbox',
                          checked: on,
                          onClick: (event) => event.stopPropagation?.(),
                          onChange: () => toggleModel(model),
                        }),
                        // 主标题：模型 ID，与别名并排
                        h('span', { className: 'tu-mlist-id', title: model.id }, model.id),
                        typeof model.name === 'string' && model.name !== ''
                          ? h('span', { className: 'tu-mlist-alias' }, model.name)
                          : null,
                        // 右侧数值：上下文 · 输出上限。缺一个就画「—」，
                        // 让用户一眼看出这个模型的能力是否已被识别到。
                        h('span', { className: 'tu-mlist-cap' },
                          `${formatTokens(model.contextWindow)} · ${formatTokens(model.maxOutput)}`),
                        // 状态灯：勾选并配过参数的显示绿点，只勾选的显示空心点，
                        // 未勾选的不显示——一眼看出哪些已经配好了。
                        //
                        // 注意：这里必须用本行的 selected.find 取当前模型。
                        // 早先误用了下方详情区的 `picked`，它在另一个作用域且尚未
                        // 初始化，触发 ReferenceError 导致整个弹窗渲染失败（黑屏）。
                        (() => {
                          if (!on) return null
                          const entry = selected.find((item) => item.id === model.id)
                          const configured = entry !== undefined
                            && (entry.contextWindow !== undefined || entry.maxOutput !== undefined
                              || (entry.name ?? '') !== '' || (entry.thinkingLevels ?? []).length > 0)
                          return h('span', {
                            className: 'tu-mlist-dot',
                            'data-state': configured ? 'ready' : 'picked',
                            title: configured ? t('supplier.ready') : t('supplier.picked'),
                          })
                        })(),
                        )
                      },
                      ),
                      // 手填的模型也要出现在列表里
                      ...selected.filter((entry) => !available.some((m) => m.id === entry.id))
                        .map((entry) => h('div', {
                          key: `custom-${entry.id}`,
                          className: 'tu-mlist-row',
                          'data-picked': 'true',
                          'data-active': form.activeModel === entry.id ? 'true' : 'false',
                          onClick: () => setField('activeModel', entry.id),
                        },
                        h('input', {
                          type: 'checkbox', className: 'tu-checkbox', checked: true,
                          onClick: (event) => event.stopPropagation?.(),
                          onChange: () => toggleModel({ id: entry.id }),
                        }),
                        h('span', { className: 'tu-mlist-id' }, entry.id),
                        h('span', { className: 'tu-mlist-tag' }, t('supplier.custom')),
                        )),
                    ),

                  // 手填入口常驻在列表底部
                  h('div', { className: 'tu-mlist-foot' },
                    input(form.customModel ?? '', t('supplier.customModelPlaceholder'), (value) => setField('customModel', value)),
                    h('button', {
                      type: 'button', className: 'tu-btn tu-btn-ghost',
                      onClick: () => {
                        const id = String(form.customModel ?? '').trim()
                        if (id === '') return
                        setSupplierForm((current) => (current === null ? null : {
                          ...current,
                          customModel: '',
                          activeModel: id,
                          models: [...(current.models ?? []), { id, name: '', thinkingLevels: [], image: true }],
                        }))
                      },
                    }, '+'),
                  ),
                ),

                // ── 右：选中模型的详情 ──
                h('div', { className: 'tu-detail-pane' },
                  (() => {
                    // 先按 activeModel 找；找不到再退回第一个已选。
                    // 注意：点了未勾选的行时，activeModel 指向的是一个「还没加入
                    // selected」的模型——这时要能显示它的详情，否则用户会觉得
                    // 点了没反应。
                    const active = selected.find((entry) => entry.id === form.activeModel)
                      ?? (form.activeModel !== undefined
                        ? available.find((entry) => entry.id === form.activeModel)
                        : undefined)
                      ?? selected[0]
                    if (active === undefined) {
                      return h('div', { className: 'tu-empty-block tu-empty-inline' },
                        h('div', { className: 'tu-empty-hint' }, t('supplier.pickOne')),
                      )
                    }
                    const patch = (value) => patchModel(active.id, value)
                    // 这个模型可能还没勾选：右侧照样显示它的参数（只读预览），
                    // 但给出提示并提供一个「加入已选」的按钮。
                    const picked = selected.some((entry) => entry.id === active.id)
                    const ensurePicked = () => {
                      if (picked) return
                      setSupplierForm((current) => {
                        if (current === null) return null
                        if ((current.models ?? []).some((entry) => entry.id === active.id)) return current
                        return {
                          ...current,
                          models: [...(current.models ?? []), {
                            id: active.id,
                            name: active.name ?? '',
                            contextWindow: active.contextWindow,
                            maxOutput: active.maxOutput,
                            thinkingLevels: [],
                            image: true,
                          }],
                        }
                      })
                    }
                    return h('div', { className: 'tu-detail' },
                      h('div', { className: 'tu-detail-head' },
                        h('span', { className: 'tu-detail-id' }, active.id),
                        // 排序：同步到 DSH 时按此顺序生成 models 数组，
                        // 常用模型排在前面，选择器里更快找到。
                        picked
                          ? h('div', { className: 'tu-detail-order' },
                            h('button', {
                              type: 'button', className: 'tu-icon-btn',
                              title: t('supplier.moveUp'),
                              disabled: selected.findIndex((e) => e.id === active.id) === 0,
                              onClick: () => moveModel(active.id, -1),
                            }, '↑'),
                            h('button', {
                              type: 'button', className: 'tu-icon-btn',
                              title: t('supplier.moveDown'),
                              disabled: selected.findIndex((e) => e.id === active.id) === selected.length - 1,
                              onClick: () => moveModel(active.id, 1),
                            }, '↓'),
                          )
                          : null,
                        picked
                          ? h('button', {
                            type: 'button', className: 'tu-icon-btn',
                            title: t('supplier.remove'),
                            onClick: () => toggleModel({ id: active.id }),
                          }, '×')
                          : h('button', {
                            type: 'button', className: 'tu-btn tu-btn-primary tu-btn-xs',
                            onClick: ensurePicked,
                          }, '+ ' + t('supplier.selected')),
                      ),
                      picked
                        ? null
                        : h('p', { className: 'tu-detail-warn' }, t('supplier.pickHint')),

                      // 别名
                      h('div', { className: 'tu-dfield' },
                        h('div', { className: 'tu-dfield-label' }, t('supplier.alias')),
                        input(active.name, active.id, (value) => patch({ name: value })),
                      ),

                      // 上下文窗口：预设按钮 + 自定义
                      h('div', { className: 'tu-dfield' },
                        h('div', { className: 'tu-dfield-label' },
                          t('supplier.context'),
                          h('span', { className: 'tu-dfield-hint' }, t('supplier.contextHint')),
                        ),
                        // 端点报过容量但用户还没设时，给出「采用探测值」的提示
                        (() => {
                          const detected = available.find((m) => m.id === active.id)?.contextWindow
                          if (detected === undefined || active.contextWindow === detected) return null
                          return h('button', {
                            type: 'button', className: 'tu-autofill',
                            onClick: () => patch({ contextWindow: detected }),
                          }, `${t('supplier.autoDetected')} ${detected} · ${t('supplier.adopt')}`)
                        })(),
                        h('div', { className: 'tu-segmented' },
                          ...CONTEXT_PRESETS.map((preset) => h('button', {
                            key: preset,
                            type: 'button',
                            className: 'tu-seg',
                            'data-active': active.contextWindow === preset ? 'true' : 'false',
                            onClick: () => patch({ contextWindow: preset }),
                          }, preset >= 1_000_000 ? '1M' : `${preset / 1000}K`)),
                        ),
                        h('input', {
                          type: 'number',
                          className: 'tu-input tu-input-sm',
                          placeholder: '262144',
                          value: active.contextWindow ?? '',
                          onChange: (event) => patch({ contextWindow: Number(event.target.value) || undefined }),
                        }),
                      ),

                      // 最大输出
                      h('div', { className: 'tu-dfield' },
                        h('div', { className: 'tu-dfield-label' },
                          t('supplier.maxOutput'),
                          h('span', { className: 'tu-dfield-hint' }, t('supplier.outputHint')),
                        ),
                        (() => {
                          const detected = available.find((m) => m.id === active.id)?.maxOutput
                          if (detected === undefined || active.maxOutput === detected) return null
                          return h('button', {
                            type: 'button', className: 'tu-autofill',
                            onClick: () => patch({ maxOutput: detected }),
                          }, `${t('supplier.autoDetected')} ${detected} · ${t('supplier.adopt')}`)
                        })(),
                        h('div', { className: 'tu-segmented' },
                          ...[4_096, 8_192, 16_384, 32_768, 65_536].map((preset) => h('button', {
                            key: preset,
                            type: 'button',
                            className: 'tu-seg',
                            'data-active': active.maxOutput === preset ? 'true' : 'false',
                            onClick: () => patch({ maxOutput: preset }),
                          }, preset >= 1024 ? `${preset / 1024}K` : String(preset))),
                        ),
                        h('input', {
                          type: 'number',
                          className: 'tu-input tu-input-sm',
                          placeholder: '32768',
                          value: active.maxOutput ?? '',
                          onChange: (event) => patch({ maxOutput: Number(event.target.value) || undefined }),
                        }),
                      ),

                      // 思考等级。
                      //
                      // 目录（pi-ai 的 thinkingLevelMap）给出「推荐档位」，勾选时
                      // 自动填好；但目录未必覆盖自定义模型或中转站别名，所以
                      // **全部 7 档都保留可手动勾选**——推荐只是默认值，不是限制。
                      h('div', { className: 'tu-dfield' },
                        (() => {
                          const cap = catalogEntry(active.id)
                          if (cap === undefined) {
                            return h('div', { className: 'tu-dfield-label' },
                              t('supplier.thinking'),
                              h('span', { className: 'tu-dfield-hint' }, t('supplier.noCatalogEntry')),
                            )
                          }
                          if (cap.reasoning !== true) {
                            return h('div', { className: 'tu-dfield-label' },
                              t('supplier.thinking'),
                              h('span', { className: 'tu-dfield-hint' }, t('supplier.notReasoning')),
                            )
                          }
                          return h('div', { className: 'tu-dfield-label' },
                            t('supplier.thinking'),
                            h('span', { className: 'tu-dfield-hint' },
                              (cap.thinkingLevels ?? []).length > 0
                                ? t('supplier.levelsFromCatalog')
                                : t('supplier.levelsManual')),
                          )
                        })(),
                        (() => {
                          // 推荐档位（目录给出的）；没有则视为「全部可填」
                          const recommended = catalogEntry(active.id)?.thinkingLevels ?? []
                          const hasRecommended = recommended.length > 0
                          // 用户展开「全部档位」时列出 7 档，否则只列推荐档位。
                          // 手动加过一个非推荐档位时也自动展开，免得刚加的档位看不见。
                          const chosen = active.thinkingLevels ?? []
                          const showAll = form.showAllLevels === true
                            || chosen.some((item) => !recommended.includes(levelOf(item)))
                          const list = showAll || !hasRecommended ? THINKING_LEVELS : recommended
                          return h('div', { className: 'tu-levels' },
                            ...list.map((level) => {
                              const checked = chosen.some((item) => levelOf(item) === level)
                              const isRecommended = recommended.includes(level)
                              return h('label', {
                                key: level,
                                className: 'tu-level',
                                'data-on': checked ? 'true' : 'false',
                                // 推荐的档位加个标记，让用户知道目录建议值
                                'data-rec': isRecommended ? 'true' : 'false',
                              },
                              h('input', {
                                type: 'checkbox',
                                className: 'tu-checkbox',
                                checked,
                                onChange: () => {
                                  // 用 { level, wire } 形式记录，便于后续在界面上
                                  // 单独改「协议值」；wire 默认与档位名相同。
                                  const next = checked
                                    ? chosen.filter((item) => levelOf(item) !== level)
                                    : [...chosen, { level, wire: level }]
                                  const order = THINKING_LEVELS
                                  patch({
                                    thinkingLevels: order
                                      .map((item) => next.find((x) => levelOf(x) === item))
                                      .filter((x) => x !== undefined),
                                  })
                                },
                              }),
                              h('span', null, t(`level.${level}`)),
                              )
                            }),
                            // 展开/收起：目录有推荐值时给个开关，看全 7 档
                            hasRecommended
                              ? h('button', {
                                type: 'button',
                                className: 'tu-level-toggle',
                                onClick: () => setField('showAllLevels', !showAll),
                              }, showAll ? t('supplier.levelsHideAll') : t('supplier.levelsShowAll'))
                              : null,
                          )
                        })(),
                        (active.thinkingLevels ?? []).length === 0
                          ? h('span', { className: 'tu-dfield-hint' }, t('supplier.thinkingNone'))
                          : null,

                        // 协议值编辑：只有当某个档位的「拼写」与档位名不同
                        // 才有意义，所以默认折叠，需要时展开。
                        (active.thinkingLevels ?? []).length === 0 ? null : h('div', { className: 'tu-wire' },
                          h('button', {
                            type: 'button',
                            className: 'tu-level-toggle',
                            onClick: () => setField('showWire', form.showWire !== true),
                          }, form.showWire === true ? t('supplier.levelsHideAll') : t('supplier.wire')),
                          form.showWire !== true
                            ? null
                            : h('div', null,
                              h('span', { className: 'tu-dfield-hint' }, t('supplier.wireHint')),
                              h('div', { className: 'tu-wire-rows' },
                                ...(active.thinkingLevels ?? []).map((item) => {
                                  const level = levelOf(item)
                                  if (level === undefined) return null
                                  return h('div', { key: level, className: 'tu-wire-row' },
                                    h('span', { className: 'tu-wire-level' }, t(`level.${level}`)),
                                    h('span', { className: 'tu-wire-arrow' }, '→'),
                                    h('input', {
                                      type: 'text',
                                      className: 'tu-input tu-input-xs',
                                      // 占位符显示档位名，表示「不填就与档位名相同」
                                      placeholder: level,
                                      value: typeof item === 'object' && typeof item.wire === 'string'
                                        && item.wire !== level ? item.wire : '',
                                      onChange: (event) => {
                                        const next = (active.thinkingLevels ?? []).map((entry) => {
                                          if (levelOf(entry) !== level) return entry
                                          const wire = event.target.value
                                          return { level, wire: wire === '' ? level : wire }
                                        })
                                        patch({ thinkingLevels: next })
                                      },
                                    }),
                                  )
                                }),
                              ),
                            ),
                        ),
                      ),

                      // 附件
                      h('div', { className: 'tu-dfield' },
                        h('div', { className: 'tu-dfield-label' },
                          t('supplier.attach'),
                          h('span', { className: 'tu-dfield-hint' }, t('supplier.attachHint')),
                        ),
                        h('div', { className: 'tu-checks' },
                          h('label', { className: 'tu-checkrow' },
                            h('input', {
                              type: 'checkbox', className: 'tu-checkbox',
                              checked: active.image !== false,
                              onChange: () => patch({ image: active.image === false }),
                            }),
                            t('supplier.attachImage'),
                          ),
                        ),
                      ),
                    )
                  })(),
                ),
              ),
              h('p', { className: 'tu-hint tu-sec-hint' }, t('supplier.modelCountHint')),
            ),
          ),

          // 底部
          h('div', { className: 'tu-sheet-foot' },
            h('span', { className: 'tu-sheet-foot-note' },
              selected.length === 0
                ? t('supplier.noModels')
                : `${selected.length} ${t('supplier.selected')}`),
            h('div', { className: 'tu-sheet-foot-actions' },
              h('button', {
                type: 'button', className: 'tu-btn',
                onClick: () => setSupplierForm(null),
              }, t('supplier.cancel')),
              h('button', {
                type: 'button', className: 'tu-btn',
                disabled: supplierBusy === 'sync',
                onClick: () => {
                  const problem = validate()
                  if (problem !== '') { setSupplierNotice({ kind: 'error', text: problem }); return }
                  setSupplierNotice({ kind: '', text: '' })
                  /**
                   * 「保存」原本只写本地、不同步 DSH —— 于是用户在弹窗里
                   * 移除了模型，点保存后 DSH 里仍然保留，看起来像「移除没同步」。
                   *
                   * 现在：只要模型集合与已保存的版本不同，就自动带上同步。
                   * 其它字段（名称/地址）仍遵循「保存只存本地」的原语义，
                   * 避免用户只想改个显示名却意外动了 DSH 配置。
                   */
                  const next = collect()
                  const prevSite = (balanceState?.sites ?? []).find((x) => x.id === next.id)
                  const prevModels = (prevSite?.models ?? []).map((m) => m.id).sort().join(',')
                  const nextModels = (next.models ?? []).map((m) => m.id).sort().join(',')
                  /**
                   * 触发同步的两种情况：
                   *   · 编辑已有站点且模型集合变了（增/删模型都要同步）
                   *   · **新增站点**（prevSite 不存在）且带了模型 —— 插件里配好的
                   *     模型本就该出现在 DSH 里，否则用户还得再点一次「保存并同步」，
                   *     容易漏。
                   *
                   * 只改名称/地址不会触发，避免误动 DSH 配置。
                   */
                  const isNewSite = prevSite === undefined
                  const modelsChanged = (isNewSite && nextModels !== '')
                    || (prevSite !== undefined && prevModels !== nextModels)
                  void saveSupplier(next, form.apiKey, modelsChanged)
                },
              }, t('supplier.save')),
              h('button', {
                type: 'button', className: 'tu-btn tu-btn-primary',
                disabled: supplierBusy === 'sync',
                onClick: () => {
                  const problem = validate()
                  if (problem !== '') { setSupplierNotice({ kind: 'error', text: problem }); return }
                  setSupplierNotice({ kind: '', text: '' })
                  void saveSupplier(collect(), form.apiKey, true)
                },
              }, supplierBusy === 'sync' ? t('supplier.syncing') : t('supplier.saveAndSync')),
            ),
          ),
        ))

        /**
         * 校验表单，返回第一条错误信息；全部通过返回空串。
         *
         * 防呆的重点是「在提交前拦住」而不是让后端报错——用户填错时
         * 应该当场看到哪一项不对，而不是点完保存才看到一个笼统的失败。
         */
        function validate() {
          if (String(form.label ?? '').trim() === '') return t('err.nameRequired')
          const url = String(form.baseUrl ?? '').trim()
          if (url === '') return t('err.urlRequired')
          if (!/^https?:\/\//i.test(url)) return t('err.urlInvalid')
          // 新增时密钥必填——除非这条 provider 在 DSH 里已经有同名凭据，
          // 且用户没有把地址改到别的站点（改了就必须重新给 key）：
          // 宿主的 resolveSiteKey() 按 keyEnv 从凭据服务取值，再粘一遍没意义。
          const reuseKey = canReuseKey()
          if (form.editing !== true && reuseKey !== true && String(form.apiKey ?? '').trim() === '') {
            return t('err.keyRequired')
          }
          // DSH 的 provider 配置必须声明模型，否则写入会被拒绝
          if ((form.models ?? []).length === 0) return t('err.modelsRequired')
          // 同名站点会互相覆盖，提前拦住
          const id = (form.id || (form.label || form.baseUrl).trim().replace(/\s+/g, '-').toLowerCase())
          if (form.editing !== true
            && (balanceState.sites ?? []).some((site) => site.id === id)) {
            return t('err.dupId')
          }
          return ''
        }

        /** 把表单状态收敛成要提交的站点描述。 */
        function collect() {
          return {
            id: form.id || (form.label || form.baseUrl).trim().replace(/\s+/g, '-').toLowerCase(),
            label: form.label,
            baseUrl: form.baseUrl,
            // 只有「原样采纳、地址没改」时才把复用的凭据引用带下去；
            // 编辑已有站点沿用它的 keyEnv；其余情况让宿主按 id 生成默认名。
            keyEnv: canReuseKey() || form.editing === true ? form.keyEnv : '',
            api: form.api ?? 'openai-completions',
            service: form.service ?? 'custom',
            balanceKind: form.balanceKind ?? 'auto',
            // 手填余额：保存成 lastBalance，页面就按它显示
            ...(form.manualBalance !== undefined && form.manualBalance !== ''
              ? { lastBalance: { usd: Number(form.manualBalance) }, lastCheckedAt: Date.now() }
              : {}),
            models: (form.models ?? []).map((model) => ({
              id: model.id,
              name: model.name,
              contextWindow: model.contextWindow,
              maxOutput: model.maxOutput,
              // 只写用户勾选的档位。pi-ai 对空对象会直接拒绝整条配置，
              // 所以没有勾选时完全不写这个字段（= 非推理模型）。
              ...(Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0
                ? { thinkingLevels: model.thinkingLevels }
                : {}),
              ...(model.image === false ? { input: ['text'] } : {}),
            })),
          }
        }
      })()

      // 供应商管理页面（顶层视图，占满整页）。
      /**
       * 预算页：可视化配置全局预算与按模型分组预算。
       *
       * 保存走 POST /budget，Host 写到 `$DSH_HOME/token-metrics/budget.json`，
       * 不改用户的 cordis.patch.yml。
       */
      /**
       * 「预算」页挂载时注册刷新动作：重读预算配置与已用金额。
       * 与供应商页互斥（同一时刻只渲染一个页面），所以直接覆盖。
       */
      MODULE_REFRESH_HANDLERS.current = [async () => {
        try {
          const response = await fetch(BUDGET_ROUTE, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (!response.ok) return
          const payload = await response.json().catch(() => ({}))
          if (payload?.budget !== undefined) setBudgetForm(payload.budget)
        } catch { /* 读失败保留当前表单，不覆盖用户正在编辑的内容 */ }
      }]

      const budgetPage = (() => {
        // 未初始化时用当前配置填一份
        const saved = data?.config?.budget ?? {}
        const form = budgetForm ?? {
          dailyUsd: saved.dailyUsd ?? 0,
          monthlyUsd: saved.monthlyUsd ?? 0,
          warnPercent: saved.warnPercent ?? 80,
          groups: (saved.groups ?? []).map((g) => ({ ...g, models: [...(g.models ?? [])] })),
        }
        // 模型清单来自 byModelName（跨供应商合并的模型名）：预算是按模型名
        // 分组的，不能用筛选器里的「路由」列表（那是 provider/model 键）。
        const models = Object.keys(data?.byModelName ?? {}).sort()

        /** 字段标签（与弹窗里的同名函数一致，但作用域独立）。 */
        const fieldLabel = (text, required = false) => h('span', { className: 'tu-flabel' },
          text, required ? h('span', { className: 'tu-req' }, '*') : null)

        const setFormField = (key, value) => {
          setBudgetForm({ ...form, groups: form.groups ?? [], [key]: value })
        }
        const setGroupField = (index, key, value) => {
          const groups = (form.groups ?? []).map((g, i) => (i === index ? { ...g, [key]: value } : g))
          setBudgetForm({ ...form, groups })
        }
        const addGroup = () => {
          const groups = [...(form.groups ?? []), {
            id: `group-${Date.now()}`,
            label: '',
            models: [],
            dailyUsd: 0,
            monthlyUsd: 0,
          }]
          setBudgetForm({ ...form, groups })
        }
        const removeGroup = (index) => {
          setBudgetForm({ ...form, groups: (form.groups ?? []).filter((_, i) => i !== index) })
        }
        const toggleModel = (index, model) => {
          const group = (form.groups ?? [])[index]
          if (group === undefined) return
          const has = (group.models ?? []).includes(model)
          setGroupField(index, 'models', has
            ? (group.models ?? []).filter((m) => m !== model)
            : [...(group.models ?? []), model])
        }

        const save = async () => {
          setBudgetBusy(true)
          setBudgetNotice('')
          try {
            const response = await fetch(BUDGET_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(form),
              credentials: 'same-origin',
            })
            const payload = await response.json().catch(() => ({}))
            if (!response.ok || payload?.ok !== true) {
              throw new Error(payload?.error ?? `HTTP ${response.status}`)
            }
            setBudgetForm(payload.budget)
            setBudgetNotice(t('budget.saved'))
            void refresh()
          } catch (error) {
            setBudgetNotice(`${t('error')}：${error?.message ?? error}`)
          } finally {
            setBudgetBusy(false)
          }
        }

        return h('div', { className: 'tu-supplier-page' },
          h('div', { className: 'tu-supplier-head' },
            h('div', null,
              h('h2', { className: 'tu-supplier-title' }, t('budget.title')),
              h('p', { className: 'tu-supplier-sub' }, t('budget.subtitle')),
            ),
            h('button', {
              type: 'button', className: 'tu-button tu-button-primary',
              onClick: save, disabled: budgetBusy,
            }, budgetBusy ? t('saving') : t('budget.save')),
          ),

          budgetNotice === ''
            ? null
            : h('p', { className: 'tu-hint', style: { color: 'var(--dsw-alias-state-success-primary)' } }, budgetNotice),

          // —— 当前用量总览 ——
          // 从统计页挪过来：那一排进度条属于「结果」，和这里的「配置」放在一起
          // 正好对照着看；留在统计页则像一块和主视图无关的挂件。
          budgetGroupBars === null
            ? null
            : h('section', { className: 'tu-budget-section' },
              h('h3', { className: 'tu-budget-h3' }, t('budget.current')),
              budgetGroupBars,
            ),

          // —— 全局预算 ——
          h('section', { className: 'tu-budget-section' },
            h('h3', { className: 'tu-budget-h3' }, t('budget.global')),
            h('div', { className: 'tu-budget-fields' },
              fieldLabel(t('budget.dailyLabel')),
              h('input', {
                type: 'number', min: 0, step: 0.5, className: 'tu-input',
                value: form.dailyUsd ?? 0,
                onChange: (e) => setFormField('dailyUsd', Number(e.target.value) || 0),
              }),
              h('span', { className: 'tu-dfield-hint' }, t('budget.dailyHint')),
              fieldLabel(t('budget.monthlyLabel')),
              h('input', {
                type: 'number', min: 0, step: 1, className: 'tu-input',
                value: form.monthlyUsd ?? 0,
                onChange: (e) => setFormField('monthlyUsd', Number(e.target.value) || 0),
              }),
              h('span', { className: 'tu-dfield-hint' }, t('budget.monthlyHint')),
              fieldLabel(t('budget.warnLabel')),
              h('input', {
                type: 'number', min: 1, max: 100, step: 5, className: 'tu-input',
                value: form.warnPercent ?? 80,
                onChange: (e) => setFormField('warnPercent', Number(e.target.value) || 80),
              }),
              h('span', { className: 'tu-dfield-hint' }, t('budget.warnHint')),
            ),
          ),

          // —— 按模型分组 ——
          h('section', { className: 'tu-budget-section' },
            h('div', { className: 'tu-budget-section-head' },
              h('div', null,
                h('h3', { className: 'tu-budget-h3' }, t('budget.groupsTitle')),
                h('p', { className: 'tu-dfield-hint' }, t('budget.groupsHint')),
              ),
              h('button', {
                type: 'button', className: 'tu-button', onClick: addGroup,
              }, `+ ${t('budget.addGroup')}`),
            ),
            (form.groups ?? []).length === 0
              ? h('p', { className: 'tu-hint' }, t('budget.noGroups'))
              : h('div', { className: 'tu-budget-group-list' },
                ...(form.groups ?? []).map((group, index) => h('div', {
                  key: group.id ?? index, className: 'tu-budget-group-card',
                },
                h('div', { className: 'tu-budget-group-top' },
                  h('input', {
                    type: 'text', className: 'tu-input tu-budget-name',
                    placeholder: t('budget.groupName'),
                    value: group.label ?? '',
                    onChange: (e) => setGroupField(index, 'label', e.target.value),
                  }),
                  h('button', {
                    type: 'button', className: 'tu-icon-btn',
                    title: t('budget.removeGroup'),
                    onClick: () => removeGroup(index),
                  }, '×'),
                ),
                h('div', { className: 'tu-budget-group-row' },
                  fieldLabel(t('budget.groupDaily')),
                  h('input', {
                    type: 'number', min: 0, step: 0.5, className: 'tu-input tu-input-xs',
                    value: group.dailyUsd ?? 0,
                    onChange: (e) => setGroupField(index, 'dailyUsd', Number(e.target.value) || 0),
                  }),
                  fieldLabel(t('budget.groupMonthly')),
                  h('input', {
                    type: 'number', min: 0, step: 1, className: 'tu-input tu-input-xs',
                    value: group.monthlyUsd ?? 0,
                    onChange: (e) => setGroupField(index, 'monthlyUsd', Number(e.target.value) || 0),
                  }),
                ),
                h('div', { className: 'tu-dfield-hint' }, t('budget.groupModelsHint')),
                models.length === 0
                  ? h('p', { className: 'tu-hint' }, t('budget.emptyModels'))
                  : h('div', { className: 'tu-budget-models' },
                    ...models.map((model) => {
                      const picked = (group.models ?? []).includes(model)
                      return h('label', {
                        key: model, className: 'tu-budget-model',
                        'data-on': picked ? 'true' : 'false',
                      },
                      h('input', {
                        type: 'checkbox', className: 'tu-checkbox',
                        checked: picked,
                        onChange: () => toggleModel(index, model),
                      }),
                      h('span', null, model),
                      )
                    }),
                  ),
                )),
              ),
          ),
        )
      })()

      /**
       * 在「模型接入」页挂载时，把这个页面特有的刷新动作注册给顶栏刷新。
       * 串行查询所有站点余额（余额接口有速率限制，并发容易一起失败）。
       */
      MODULE_REFRESH_HANDLERS.current = [async () => {
        const sites = balanceState?.sites ?? []
        for (const site of sites) {
          if (site?.id === undefined) continue
          try {
            await probeSite(site.id)
          } catch { /* 单个站点失败不影响其余 */ }
        }
      }]

      const supplierPage = (() => {
        const sites = balanceState.sites ?? []
        const discovered = (balanceState.discovered ?? [])
          .filter((entry) => !sites.some((site) => site.id === entry.id))

        /**
         * 路由显示名编辑区。
         *
         * 列表取三方并集，用户不必猜「哪个路由才配了中文名」：
         *   · 已有显示名的路由（宿主 displayName 或插件里手填的）
         *   · 用量里实际出现过的路由
         *   · DSH 模型配置里能发现、但还没在插件里添加站点的路由
         * 输入框显示当前**生效**的名字，清空并失焦 = 清除手填覆盖。
         */
        const providerNameRows = (() => {
          const names = data?.providerNames ?? {}
          const manual = data?.providerAliases ?? {}
          const routes = new Set([
            ...Object.keys(names),
            ...Object.keys(manual),
            ...Object.keys(data?.byProvider ?? {}),
            ...discovered.map((entry) => entry.id),
          ])
          return [...routes]
            .filter((route) => typeof route === 'string' && route !== '' && !route.includes('/'))
            .sort()
            .map((route) => {
              const effective = typeof names[route] === 'string' ? names[route] : ''
              const custom = typeof manual[route] === 'string' ? manual[route] : ''
              return {
                route,
                value: effective,
                source: custom !== '' ? 'manual' : (effective !== '' ? 'dsh' : 'route'),
              }
            })
        })()

        /**
         * 订阅制平台：按时间窗口限流，没有「余额」概念。
         *
         * 必须声明在 supplierPage 这一层：`classifySite()` 与卡片里都要用。
         * 早先它只在 `card()` 内部声明，而 `classifySite()` 先于它执行 ——
         * 一旦存在站点就 `QUOTA_PLATFORMS is not defined`，整个面板渲染崩掉。
         */
        /**
         * 订阅制平台：按时间窗口限流，没有「余额」概念。
         *
         * **必须包含所有订阅制平台**：这个集合决定站点稳定归属哪一组。
         * 漏掉一个的后果不是「少显示一项」，而是分组会随查询状态来回跳 ——
         * 查询成功时因为 quotas 非空算限额型，查询失败时就掉进「已添加」，
         * 而同类的 kimi/glm 无论成败都稳定在限额组。用户看到站点自己换组，
         * 会以为配置出了问题。
         */
        const QUOTA_PLATFORMS = new Set([
          'kimi', 'glm', 'minimax', 'codex', 'mimo', 'opencode-go',
        ])

          /**
           * 已添加站点按**数据性质**分成两组：
           *   - 余额：能查账户余额的（预充值、按量扣减）
           *   - 限额用量：订阅制，按 5h / 周 / 月窗口限流
           *
           * 两者都支持的站点两边都出现——用户想看哪种数据就翻哪组，
           * 不必先记住「这个站点属于哪类」。
           *
           * 分类判据与卡片上的标签一致：有配额窗口、平台本身是订阅制、
           * 或明确回报「无订阅」都算限额型。
           */
          /**
           * 取站点的**原生币种**余额。
           *
           * 适配器对非美元余额只给 raw + currency（不做汇率换算），
           * 所以不能只看 usd —— 否则 CNY 余额的 DeepSeek 账号会被判成
           * 「没有余额」，卡片只剩一个「手动设置余额」按钮。
           */
          const nativeBalanceOf = (balance) => {
            if (balance === null || typeof balance !== 'object') return undefined
            if (typeof balance.usd === 'number' && Number.isFinite(balance.usd)) {
              return { amount: balance.usd, currency: balance.currency ?? 'USD' }
            }
            // 只有明确标了币种才算数：没有币种的 raw 无法判断该用 ¥ 还是 $，
            // 猜一个只会把金额标错。
            if (typeof balance.raw === 'number' && Number.isFinite(balance.raw)
              && typeof balance.currency === 'string' && balance.currency.trim() !== '') {
              return { amount: balance.raw, currency: balance.currency.trim().toUpperCase() }
            }
            return undefined
          }

          const classifySite = (site) => {
            const balance = site.lastBalance
            const quotas = Array.isArray(balance?.quotas) ? balance.quotas : []
            const provider = balance?.provider ?? site.provider
            const looksQuota = quotas.length > 0
              || site.noPlan === true
              || (provider !== undefined && QUOTA_PLATFORMS.has(provider))
            // 有数值余额才算余额型；报错的站点两边都不进，避免把「查不到」
            // 当成「没有」
            const hasBalance = nativeBalanceOf(balance) !== undefined
            return { hasBalance, looksQuota }
          }
          const balanceSites = sites.filter((site) => classifySite(site).hasBalance)
          const quotaSites = sites.filter((site) => classifySite(site).looksQuota)
          // 两类都不属于的站点（例如刚添加还没查过）：仍要出现在「已添加」里，
          // 否则用户加完就找不到它了。
          const otherSites = sites.filter((site) => {
            const c = classifySite(site)
            return !c.hasBalance && !c.looksQuota
          })

        /** 一张供应商卡片。 */
        /** 一张供应商卡片：左侧信息，右侧余额/配额，最右操作按钮。 */
        const card = (site) => {
          const balance = site.lastBalance
          const quotas = Array.isArray(balance?.quotas) ? balance.quotas : []
          // 注意命名：这里不能叫 currency，否则会遮蔽外层的货币切换状态，
          // 导致标签永远显示 USD、点击也不换算。
          const native = nativeBalanceOf(balance)
          const nativeCurrency = native?.currency
          const symbol = nativeCurrency === 'CNY' ? '¥' : '$'
          const money = (value) => (typeof value === 'number'
            ? `${symbol}${value < 1 ? value.toFixed(3) : value.toFixed(2)}` : '—')
          const modelCount = Array.isArray(site.models) ? site.models.length : 0
          const hasQuota = quotas.length > 0
          // 订阅型判定：有配额数据、或平台本身是订阅制、或明确回报「无订阅」。
          // 最后一条很关键：GLM 没订阅时也属于订阅平台，按钮该说「刷新用量」
          // 而不是「查询余额」。
          const looksLikeQuota = hasQuota
            || site.noPlan === true
            || (balance?.provider !== undefined && QUOTA_PLATFORMS.has(balance.provider))
            || (balance === undefined && QUOTA_PLATFORMS.has(site.provider))
            || QUOTA_PLATFORMS.has(site.provider)

          return h('div', { key: site.id, className: 'tu-supcard' },
            // ── 左：名称 / 地址 / 模型数 ──
            h('div', { className: 'tu-supcard-main' },
              h('div', { className: 'tu-supcard-name' },
                site.label || site.id,
                looksLikeQuota
                  ? h('span', { className: 'tu-kindtag', 'data-kind': 'quota' }, t('kind.quota'))
                  : (native !== undefined
                    ? h('span', { className: 'tu-kindtag', 'data-kind': 'balance' }, t('kind.balance'))
                    : null),
                modelCount > 0
                  // 徽标可点：直接看这批模型到底是什么，不用先进编辑弹窗
                  ? h('button', {
                    type: 'button',
                    className: 'tu-supcard-badge tu-supcard-badge-btn',
                    title: t('models.viewTitle'),
                    onClick: () => setModelsDialog({
                      siteId: site.id,
                      label: site.label || site.id,
                      models: Array.isArray(site.models) ? site.models : [],
                    }),
                  }, `${modelCount} ${t('supplier.models')}`)
                  : null,
              ),
              h('div', { className: 'tu-supcard-url' }, site.baseUrl),
            ),

            // ── 中：余额或配额窗口 ──
            h('div', { className: 'tu-supcard-value' },
              hasQuota
                // 配额型：每个窗口一条进度条，5 小时与周限都要看到
                ? h('div', { className: 'tu-supcard-quotas' },
                  ...quotas.map((entry) => h(QuotaBar, {
                    key: entry.label, entry, t, locale,
                  })),
                )
                : (native !== undefined
                  ? h('div', {
                    className: 'tu-supcard-money tu-supcard-money-click',
                    role: 'button',
                    tabIndex: 0,
                    title: t('currency.toggleTitle'),
                    onClick: () => setCurrency((current) => (current === 'usd' ? 'cny' : 'usd')),
                    onKeyDown: (event) => {
                      if (event?.key === 'Enter' || event?.key === ' ') {
                        event.preventDefault?.()
                        setCurrency((current) => (current === 'usd' ? 'cny' : 'usd'))
                      }
                    },
                  },
                  // 先算清「实际显示哪种货币、多少钱」，标签再跟着它走。
                  // 之前标签固定写切换模式，而 CNY 站点在 USD 模式下仍显示 ¥，
                  // 于是出现「余额 · USD  ¥128.50」这种自相矛盾的组合。
                  (() => {
                    const shown = (() => {
                      const amount = native.amount
                      // 余额本身是 CNY：换算成美元才符合「USD 模式」，
                      // 而不是把人民币数字贴上美元标签。
                      if (nativeCurrency === 'CNY') {
                        return currency === 'usd'
                          ? { text: `$${(amount / usdCny).toFixed(2)}`, unit: 'usd' }
                          : { text: `¥${amount.toFixed(2)}`, unit: 'cny' }
                      }
                      // 余额本身是 USD
                      return currency === 'cny'
                        ? { text: `¥${(amount * usdCny).toFixed(2)}`, unit: 'cny' }
                        : { text: `$${amount < 1 ? amount.toFixed(3) : amount.toFixed(2)}`, unit: 'usd' }
                    })()
                    return [
                      h('span', { key: 'label', className: 'tu-supcard-money-label' },
                        `${t('supplier.balance')} · ${shown.unit === 'cny' ? t('currency.cny') : t('currency.usd')}`),
                      h('span', { key: 'value', className: 'tu-supcard-money-value' }, shown.text),
                    ]
                  })(),
                  )
                  : (site.noPlan === true
                    ? h('span', { className: 'tu-balnoplan' }, t('quota.noPlan'))
                    : h('button', {
                      type: 'button', className: 'tu-balance-set',
                      onClick: () => setSupplierForm({
                        id: site.id, label: site.label ?? '', baseUrl: site.baseUrl ?? '',
                        apiKey: '', keyEnv: site.keyEnv ?? '',
                        models: Array.isArray(site.models) ? site.models : [],
                        available: Array.isArray(site.models) ? site.models : [],
                        manualBalance: '', editing: true,
                      }),
                    }, t('supplier.setBalance')))),
            ),

            // ── 右：操作 ──
            h('div', { className: 'tu-supcard-actions' },
              h('button', {
                type: 'button', className: 'tu-btn tu-btn-ghost',
                disabled: supplierBusy === site.id,
                title: looksLikeQuota ? t('balance.probeQuotaHint') : undefined,
                onClick: () => { void probeSite(site.id) },
              }, supplierBusy === site.id
                ? t('balance.probing')
                // 订阅制没有「余额」概念，说「刷新用量」才准确
                : (looksLikeQuota ? t('balance.probeQuota') : t('balance.probe'))),
              h('button', {
                type: 'button', className: 'tu-btn tu-btn-ghost',
                onClick: () => setSupplierForm({
                  id: site.id, label: site.label ?? '', baseUrl: site.baseUrl ?? '',
                  apiKey: '', keyEnv: site.keyEnv ?? '',
                  models: Array.isArray(site.models) ? site.models : [],
                  available: Array.isArray(site.models) ? site.models : [],
                  editing: true,
                }),
              }, t('supplier.edit')),
              h('button', {
                type: 'button', className: 'tu-btn tu-btn-ghost',
                onClick: () => { void removeSite(site.id) },
              }, t('supplier.remove')),
            ),

            // 状态说明横跨整行，避免挤在按钮之间
            site.error === ''
              ? null
              : site.noPlan === true
                ? h('div', { className: 'tu-supcard-note' }, site.error)
                : h('div', { className: 'tu-supcard-note tu-supcard-note-error' },
                  `${t('balance.error')}：${site.error}`),
          )
        }

        return h('section', { className: 'tu-page' },
          h('div', { className: 'tu-page-head' },
            h('div', null,
              h('h2', { className: 'tu-page-title' }, t('supplier.title')),
              h('p', { className: 'tu-page-sub' }, t('supplier.subtitle')),
            ),
            h('div', { className: 'tu-page-actions' },
              // 页内「刷新全部余额」已移除：顶栏刷新是全局的，在这个页面
              // 会自动执行「逐个查询余额」，同一个按钮各页各司其职。
              h('button', {
                type: 'button', className: 'tu-btn tu-btn-primary',
                onClick: () => setSupplierForm({
                  id: '', label: '', baseUrl: '', apiKey: '', keyEnv: '',
                  service: 'custom', api: 'openai-completions',
                  models: [], available: [], editing: false,
                }),
              }, t('supplier.add')),
            ),
          ),

          supplierNotice.text === ''
            ? null
            : h('div', {
              className: 'tu-notice',
              'data-kind': supplierNotice.kind,
            }, supplierNotice.text),

          // 已添加
          sites.length === 0
            ? h('div', { className: 'tu-page-group' },
              h('div', { className: 'tu-page-grouphead' },
                `${t('supplier.added')} · 0`),
              h('p', { className: 'tu-hint' }, t('supplier.empty')),
            )
            : null,

          // —— 余额分组 ——
          balanceSites.length === 0
            ? null
            : h('div', { className: 'tu-page-group' },
              h('div', { className: 'tu-page-grouphead' },
                h('span', null, `${t('supplier.sectionBalance')} · ${balanceSites.length}`),
                h('span', { className: 'tu-group-hint' }, t('supplier.sectionBalanceHint')),
              ),
              h('div', { className: 'tu-suplist' }, ...balanceSites.map(card)),
            ),

          // —— 限额用量分组 ——
          quotaSites.length === 0
            ? null
            : h('div', { className: 'tu-page-group' },
              h('div', { className: 'tu-page-grouphead' },
                h('span', null, `${t('supplier.sectionQuota')} · ${quotaSites.length}`),
                h('span', { className: 'tu-group-hint' }, t('supplier.sectionQuotaHint')),
              ),
              h('div', { className: 'tu-suplist' }, ...quotaSites.map(card)),
            ),

          // —— 尚未查询 / 两类都判不出的站点 ——
          otherSites.length === 0
            ? null
            : h('div', { className: 'tu-page-group' },
              h('div', { className: 'tu-page-grouphead' },
                `${t('supplier.added')} · ${otherSites.length}`),
              h('div', { className: 'tu-suplist' }, ...otherSites.map(card)),
            ),

          // 可添加（从 DSH 配置自动发现）
          discovered.length === 0
            ? null
            : h('div', { className: 'tu-page-group' },
              h('div', { className: 'tu-page-grouphead' },
                `${t('supplier.discovered')} · ${discovered.length}`),
              h('div', { className: 'tu-suplist' },
                ...discovered.map((entry) => {
                  /**
                   * 能对上内置预设时，把 service 设成预设 id：弹窗里的
                   * 「能否查余额 / 用量」说明、keyHint 才会按真实能力显示。
                   * 地址仍用 DSH 配置里的实际值（预设地址只在用户主动改
                   * 服务时才覆盖）。
                   */
                  const preset = SERVICE_PRESETS.find((candidate) => candidate.id === entry.id
                    && typeof candidate.baseUrl === 'string' && candidate.baseUrl !== ''
                    && candidate.baseUrl.replace(/\/+$/u, '') === String(entry.baseUrl ?? '').replace(/\/+$/u, ''))
                  return h('div', {
                    key: entry.id, className: 'tu-supcard tu-supcard-discovered',
                  },
                  h('div', { className: 'tu-supcard-main' },
                    h('div', { className: 'tu-supcard-name' }, entry.label || entry.id),
                    h('div', { className: 'tu-supcard-url' }, entry.baseUrl),
                  ),
                  h('div', { className: 'tu-supcard-actions' },
                    h('button', {
                      type: 'button', className: 'tu-btn tu-btn-ghost',
                      onClick: () => setSupplierForm({
                        id: entry.id,
                        label: entry.label ?? entry.id,
                        baseUrl: entry.baseUrl ?? '',
                        // DSH 里这条 provider 的凭据引用名带上：
                        // 宿主 resolveSiteKey() 按它读凭据，keyConfigured 为真时
                        // 用户不必把同一把 key 再粘贴一遍。
                        apiKey: '', keyEnv: entry.apiKeyEnv ?? '',
                        keyReuse: entry.keyConfigured === true,
                        // 记住采纳时的地址：之后改了地址，复用即失效，
                        // 避免把 A 平台的凭据发给 B 平台的地址。
                        keyReuseBaseUrl: entry.baseUrl ?? '',
                        service: preset?.id ?? 'custom',
                        api: entry.api ?? preset?.api ?? 'openai-completions',
                        models: [], available: [], editing: false,
                      }),
                    }, t('supplier.add')),
                  ),
                  )
                }),
              ),
            ),

          // —— 路由显示名：把 y 显示成「公益站-纪元」 ——
          providerNameRows.length === 0
            ? null
            : h('div', { className: 'tu-page-group' },
              // 说明单独占一行：路由名 + 输入框已经占满宽度，内联说明会被挤成两行
              h('div', { className: 'tu-page-grouphead' }, t('providerName.title')),
              h('p', { className: 'tu-hint' }, t('providerName.hint')),
              h('div', { className: 'tu-aliaslist' },
                ...providerNameRows.map((row) => h('div', { key: `${row.route}:${row.value}`, className: 'tu-aliasrow' },
                  h('span', { className: 'tu-aliasraw', title: row.route }, row.route),
                  h('span', { className: 'tu-aliasarrow' }, '→'),
                  h('input', {
                    type: 'text',
                    className: 'tu-priceinput',
                    // 显示「当前生效的名字」：清空即回落到宿主名 / 路由名
                    defaultValue: row.value,
                    placeholder: t('providerName.unnamed'),
                    'aria-label': `${row.route} ${t('providerName.title')}`,
                    onKeyDown: (event) => {
                      if (event?.key === 'Enter') event.currentTarget?.blur?.()
                    },
                    onBlur: (event) => {
                      const next = String(event?.currentTarget?.value ?? '').trim()
                      if (next === row.value) return
                      void saveProviderName(row.route, next)
                    },
                  }),
                  h('span', { className: 'tu-aliasbadge', 'data-source': row.source },
                    t(`providerName.source.${row.source}`)),
                ))),
            ),
        )
      })()

      // 顶部工具栏：左侧是视图切换，右侧是价目表相关操作。
      //
      // 把「未定价模型」与「刷新价目表」收进这一行、与页签同排：
      // 它们都属于「当前视图的辅助操作」，单独占一行既零散又浪费高度。
      // 工具栏**常驻**（不再只在有未定价模型时出现），否则页签会跟着消失，
      // 用户就没法从统计页切到模型接入页了。
      const unpriced = data?.cost?.unpriced ?? []
      // 三种口径，每一片都能点开补价弹窗：
      //   未定价 —— 完全没匹配到价格
      //   通用价 —— 命中模型级补价（跨渠道共用）；点进去可给这条渠道建专属价
      //   已补价 —— 渠道专属价（provider/model）；模型级补价标注「通用」
      // 早先只有「未定价」「已补价」两组，且已补价只按模型名列出，于是只要
      // 某模型名配了通用价，所有用它的渠道都会从两组里同时消失 —— 用户就再
      // 也没地方给「我正在用的那个供应商」定价了。
      const priceBook = data?.cost?.priceBook ?? {}
      const scopedOverridden = Object.entries(priceBook.providerOverrides ?? {})
        .flatMap(([provider, models]) => Object.keys(models ?? {}).map((model) => `${provider}/${model}`))
      const sharedOverridden = Object.keys(priceBook.overrides ?? {})
      // 目前只靠通用价兜底的「供应商 + 模型」组合
      const sharedOnly = data?.cost?.sharedPrice ?? []
      const priceChip = (fullKey, label) => h('button', {
        key: fullKey,
        type: 'button',
        className: 'tu-unpriced-item',
        onClick: () => openPriceDialog(fullKey),
      }, label)
      /**
       * 价格 chip / 弹窗标题里的「供应商/模型」：供应商换成显示名。
       * 点开弹窗时仍传原始 key —— 保存的是补价，键必须是路由名。
       */
      const priceLabel = (key) => {
        const slash = key.indexOf('/')
        if (slash === -1) return key
        return `${providerLabelOf(data, key.slice(0, slash))}/${key.slice(slash + 1)}`
      }
      const overriddenCount = scopedOverridden.length + sharedOverridden.length
      /**
       * 定价入口：默认折叠成一个按钮，点开后才列出三组模型。
       *
       * 早先这些 chip 常驻工具栏，模型一多就折成两三行、把页签和指标卡一起
       * 往下挤；现在折叠只显示计数，展开态给完整清单（不再截断到 6 条），
       * 每条都能点开补价弹窗。
       */
      const priceGroups = [
        {
          id: 'unpriced',
          label: t('cost.unpriced'),
          hint: t('cost.unpricedHint'),
          items: unpriced.map((entry) => ({ key: entry.model, label: priceLabel(entry.model) })),
        },
        {
          id: 'shared',
          label: t('cost.shared'),
          hint: t('cost.sharedHint'),
          items: sharedOnly.map((entry) => ({ key: entry.model, label: priceLabel(entry.model) })),
        },
        {
          id: 'overridden',
          label: t('cost.overridden'),
          hint: t('cost.overriddenHint'),
          items: [
            ...scopedOverridden.map((key) => ({ key, label: priceLabel(key) })),
            ...sharedOverridden.map((modelName) => ({
              key: modelName,
              label: `${modelName}（${t('cost.sharedSuffix')}）`,
            })),
          ],
        },
      ].filter((group) => group.items.length > 0)
      const pricingTotal = priceGroups.reduce((sum, group) => sum + group.items.length, 0)

      const pricingToggle = h('button', {
        type: 'button',
        className: 'tu-pricing-toggle',
        'data-open': pricingOpen ? 'true' : 'false',
        // 有未定价模型时标黄，提醒「金额偏低」这件事
        'data-warn': unpriced.length > 0 ? 'true' : undefined,
        'aria-expanded': pricingOpen ? 'true' : 'false',
        onClick: () => {
          const next = !pricingOpen
          setPricingOpen(next)
          // 与模型下拉同理：刚新增的供应商要在定价清单里立刻可见。
          if (next) void refresh()
        },
        title: t('cost.pricingHint'),
      },
      h('span', { className: 'tu-pricing-toggle-text' },
        t('cost.pricing'),
        unpriced.length > 0
          ? ` · ${t('cost.unpriced')} ${unpriced.length}`
          : ` · ${t('cost.overridden')} ${overriddenCount}`),
      h('span', { className: 'tu-caret', 'aria-hidden': true }, '▾'))

      const pricingPanel = pricingOpen
        ? h('div', { className: 'tu-price-panel' },
          h('div', { className: 'tu-price-panel-head' },
            h('span', { className: 'tu-price-panel-title' }, t('cost.pricing')),
            h('button', {
              type: 'button',
              className: 'tu-dropclear',
              onClick: () => setPricingOpen(false),
              title: t('dialog.ok'),
            }, '✕'),
          ),
          h('p', { className: 'tu-price-panel-hint' }, t('cost.pricingHint')),
          ...priceGroups.map((group) => h('div', {
            key: group.id,
            className: 'tu-price-group',
            'data-kind': group.id,
          },
          h('div', { className: 'tu-price-group-head' },
            h('span', { className: 'tu-price-group-label' },
              `${group.label} ${group.items.length}`),
            h('span', { className: 'tu-price-group-hint' }, group.hint),
          ),
          h('div', { className: 'tu-price-group-items' },
            ...group.items.map((item) => priceChip(item.key, item.label))),
          )),
        )
        : null

      const toolbar = h('div', { className: 'tu-toolbar' },
        viewTabs,
        h('span', { className: 'tu-toolbar-spacer' }),
        // 定价入口放在工具栏最右：与页签同排、默认折叠，不占纵向空间
        pricingTotal === 0
          ? null
          : h('div', { className: 'tu-pricing', ref: pricingRef },
            pricingToggle,
            pricingPanel),
      )

      // 别名管理弹窗：列出「看起来像内部代号」的模型，供用户确认真实名称。
      const aliasCandidates = (() => {
        if (data === undefined) return []
        const aliases = data?.modelAliases ?? {}
        const names = Object.keys(data?.byModelName ?? {})
        // 判断哪些可能是代号：没有斜杠、不含常见模型关键词、长度短。
        // 这只是给用户一个「可能需要处理」的提示，不自动改任何东西。
        const looksLikeCode = (name) => {
          if (aliases[name] !== undefined) return true   // 已配置的优先列出
          if (name.includes('/')) return false
          if (/deepseek|claude|gpt|glm|qwen|kimi|gemini|llama|grok|mistral/i.test(name)) return false
          return /^[a-z]{2,8}\d{0,3}$/i.test(name)
        }
        return names.filter(looksLikeCode).sort()
      })()

      const aliasModal = aliasForm === null ? null : h('div', {
        className: 'tu-modal-backdrop',
        onClick: (event) => { if (event?.target === event?.currentTarget) setAliasForm(null) },
      },
      h('div', { className: 'tu-modal', role: 'dialog', 'aria-modal': 'true' },
        h('div', { className: 'tu-modal-title' }, t('alias.title')),
        h('p', { className: 'tu-hint' }, t('alias.hint')),

        aliasCandidates.length === 0
          ? h('p', { className: 'tu-hint' }, t('alias.none'))
          : h('div', { className: 'tu-aliaslist' },
            ...aliasCandidates.map((raw) => h('div', { key: raw, className: 'tu-aliasrow' },
              h('span', { className: 'tu-aliasraw', title: raw }, raw),
              h('span', { className: 'tu-aliasarrow' }, '→'),
              h('input', {
                type: 'text',
                className: 'tu-priceinput',
                placeholder: t('alias.display'),
                value: aliasForm[raw] ?? (data?.modelAliases?.[raw] ?? ''),
                onChange: (event) => setAliasForm((current) => (
                  current === null ? null : { ...current, [raw]: event.target.value })),
              }),
              h('button', {
                type: 'button', className: 'tu-button',
                onClick: () => { void saveAlias(raw, aliasForm[raw] ?? '') },
              }, t('alias.save')),
            )),
          ),

        h('div', { className: 'tu-modal-actions' },
          h('button', {
            type: 'button', className: 'tu-button',
            onClick: () => setAliasForm(null),
          }, t('dialog.ok')),
        ),
      ))

      // 页脚只保留更新时间，并靠右下角。回扫会话数与数据文件路径是排障信息，
      // 放在主界面上属于噪音（而且「已回扫 26 / 21」这种比值本身会让人困惑）。
      const note = h('div', { className: 'tu-note' },
        h('span', null, `${t('updatedAt')} ${formatTime(data?.generatedAt, locale)}`),
      )

      /**
       * 非统计页：模型接入、订阅额度与预算都是完整页面，不叠在统计内容下面。
       *
       * 注意这里必须把**所有完整页面都纳入判断**。早先只在
       * topView === 'suppliers' 时进入这个分支，导致点「预算」仍落到统计页
       * —— 页签高亮了但内容没换。
       */
      // 非统计页只保留页签，不带「未定价 / 管理别名 / 刷新价目表」这些
      // 属于统计视图的辅助操作。
      const viewBar = h('div', { className: 'tu-toolbar' }, viewTabs)

      if (topView === 'suppliers' || topView === 'budget' || topView === 'quota') {
        return h('div', { className: 'tu-root' },
          head, viewBar,
          topView === 'budget'
            ? budgetPage
            : topView === 'quota'
              ? h(QuotaPage, {
                t,
                locale,
                data: quotaState.data,
                error: quotaState.error,
                busy: quotaState.busy,
                notice: quotaState.notice,
                onPlan: changeQuotaPlan,
                onRefresh: refreshQuota,
                onCalibrate: calibrateQuota,
                selectedModel: quotaModel,
                onPickModel: setQuotaModel,
              })
              : supplierPage,
          supplierModal, modelsModal)
      }

      return h('div', { className: 'tu-root' },
        head, scanBar, toolbar, tabs, accountBar, cards, charts, heatmap, sections,
        warn, note, priceModal, aliasModal)
    }

    //#endregion

    //#region 侧边栏图标

    /** 侧边栏入口图标：一个简化的“用量柱状”图形，用品牌色。 */
    function TokenUsageIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block' },
      },
      h('rect', { x: 3, y: 12, width: 4, height: 9, rx: 1.2, fill: 'currentColor', opacity: 0.55 }),
      h('rect', { x: 10, y: 7, width: 4, height: 14, rx: 1.2, fill: 'currentColor' }),
      h('rect', { x: 17, y: 3, width: 4, height: 18, rx: 1.2, fill: 'currentColor', opacity: 0.8 }),
      )
    }

    //#endregion

    /**
     * 插入本插件的样式表。
     *
     * 用 `document.createElement('style')` 而不是任何宿主样式服务：样式表
     * 随 effect 卸载一并移除，且不依赖宿主内部 API 的稳定性。
     */
    function insertStyles() {
      if (typeof document === 'undefined') return () => {}
      // 关键：不能「已存在就跳过」。浏览器 HMR 换掉 client 模块时不会走卸载
      // 流程，旧的 <style> 会留在 DOM 里；若此时直接返回，新样式永远不生效
      // （改了半天看不到变化，就是这个原因）。因此每次都以最新内容覆盖。
      const previous = document.querySelector('style[data-plugin="dsh-token-metrics"]')
      if (previous !== null) previous.remove()
      const tag = document.createElement('style')
      tag.setAttribute('data-plugin', 'dsh-token-metrics')
      tag.textContent = STYLE_TEXT
      document.head.appendChild(tag)
      return () => tag.remove()
    }

    /**
     * 右下角通知。
     *
     * 与 our-free-model 插件同一位置与观感：那里是 DSH 里已有的通知落点，
     * 用户的注意力已经习惯在右下角。用纯 DOM 而不是 React 渲染，
     * 因为通知要能在「用户正停在会话页、面板根本没挂载」时也出现。
     */
    const toastHostRef = { current: null }
    const toastTimers = new Set()

    /** 确保右下角容器存在。 */
    function ensureToastHost() {
      if (toastHostRef.current !== null && document.body.contains(toastHostRef.current)) {
        return toastHostRef.current
      }
      const host = document.createElement('div')
      host.className = 'tu-toasts'
      document.body.appendChild(host)
      toastHostRef.current = host
      return host
    }

    /**
     * 弹一条通知。
     *
     * @param {{title:string, body:string, level?:string}} alert
     * @param {object} [options] `ttl` 毫秒后自动消失，0 表示不自动关
     */
    function showToast(alert, options = {}) {
      const host = ensureToastHost()
      const ttl = options.ttl ?? 8000
      const card = document.createElement('div')
      card.className = 'tu-toast'
      card.dataset.level = alert.level ?? 'warn'

      const title = document.createElement('div')
      title.className = 'tu-toast-title'
      title.textContent = alert.title ?? ''
      card.appendChild(title)

      if (typeof alert.body === 'string' && alert.body !== '') {
        const body = document.createElement('div')
        body.className = 'tu-toast-body'
        body.textContent = alert.body
        card.appendChild(body)
      }

      const close = document.createElement('button')
      close.type = 'button'
      close.className = 'tu-toast-close'
      close.textContent = '×'
      close.addEventListener('click', () => dismiss())
      card.appendChild(close)

      let timer
      const dismiss = () => {
        if (timer !== undefined) { clearTimeout(timer); toastTimers.delete(timer) }
        card.remove()
        // 容器空了就一并移除，避免留下一个空的 fixed 层挡住点击
        if (host.childElementCount === 0) host.remove()
      }
      host.appendChild(card)
      if (ttl > 0) {
        timer = setTimeout(dismiss, ttl)
        toastTimers.add(timer)
      }
      return dismiss
    }

    /** 关掉所有通知（插件卸载时调用）。 */
    function clearToasts() {
      for (const timer of toastTimers) clearTimeout(timer)
      toastTimers.clear()
      toastHostRef.current?.remove()
      toastHostRef.current = null
    }

    function apply(ctx) {
      // 每个注册都独立兜底：一处失败不应该让整块 UI 消失。
      ctx.effect(() => insertStyles(), 'token-metrics: 样式')

      // —— 通知：订阅服务端推送 ——
      // 用 EventSource 长连接；它自带重连，热重载时服务端会关掉流，
      // 一秒后自动重连并收到新的 hello。
      ctx.effect(() => {
        if (typeof EventSource !== 'function') return () => {}
        let source
        try {
          source = new EventSource(EVENTS_ROUTE, { withCredentials: true })
        } catch {
          return () => {}
        }
        const onAlert = (event) => {
          try {
            const payload = JSON.parse(event.data)
            const list = Array.isArray(payload?.alerts) ? payload.alerts : []
            // 服务端有冷却，但页面可能刚刷新过（hello 已弹过同一批），
            // 所以这里同样要去重。
            presentAlerts(list, {})
          } catch { /* 脏数据忽略 */ }
        }
        // 本次页面会话里已经弹过的告警 id。放 localStorage 而不是内存：
        // 页面刷新也算同一个「会话」，不该因为刷新就把同一批通知再弹一遍。
        const SHOWN_KEY = 'dsh-token-metrics:shown-alerts'
        const shownAlerts = (() => {
          try {
            const raw = localStorage.getItem(SHOWN_KEY)
            const parsed = raw === null ? {} : JSON.parse(raw)
            return parsed !== null && typeof parsed === 'object' ? parsed : {}
          } catch { return {} }
        })()
        const SHOWN_TTL_MS = 6 * 60 * 60_000   // 6 小时内不重复弹同一条
        const persistShown = () => {
          try { localStorage.setItem(SHOWN_KEY, JSON.stringify(shownAlerts)) } catch { /* 隐私模式 */ }
        }
        /** 这条告警最近是否已经弹过（未过 TTL）。 */
        const recentlyShown = (alert) => {
          const at = shownAlerts[alert?.id]
          if (at === undefined) return false
          return Date.now() - Number(at) < SHOWN_TTL_MS
        }
        const markShown = (alert) => {
          if (alert?.id === undefined) return
          shownAlerts[alert.id] = Date.now()
        }

        /** 统一出口：去重后再弹。 */
        const presentAlerts = (list, options) => {
          const fresh = list.filter((alert) => !recentlyShown(alert))
          for (const alert of fresh.slice(0, 3)) {
            showToast(alert, options)
            markShown(alert)
          }
          if (fresh.length > 0) persistShown()
        }

        // hello 带的是「当前已有告警」。它不经过服务端冷却，所以客户端
        // 必须自己判断是否已经弹过——否则每次刷新页面都会重弹一遍。
        const onHello = (event) => {
          try {
            const payload = JSON.parse(event.data)
            const list = Array.isArray(payload?.alerts) ? payload.alerts : []
            presentAlerts(list, { ttl: 6000 })
          } catch { /* 忽略 */ }
        }
        source.addEventListener('alert', onAlert)
        source.addEventListener('hello', onHello)
        return () => {
          source.removeEventListener('alert', onAlert)
          source.removeEventListener('hello', onHello)
          try { source.close() } catch { /* 已关闭 */ }
          clearToasts()
        }
      }, 'token-metrics: 通知订阅')

      let t = (key) => key
      let currentLocale = () => 'zh'
      try {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'token-metrics: 文案')
        t = ctx.locale.bind(NS)
        // LocaleSnapshot 的当前语言字段是 `active`（不是 locale/id）。
        // 早先读错字段名，导致语言永远退回默认值、不跟随宿主设置。
        currentLocale = () => {
          try {
            const snapshot = ctx.locale.getSnapshot?.() ?? ctx.locale.getLocale?.()
            const id = snapshot?.active
            return typeof id === 'string' && id.startsWith('zh') ? 'zh' : 'en'
          } catch {
            return 'zh'
          }
        }
        // 暴露给面板：读当前语言 + 订阅变化。
        localeReaderRef.current = currentLocale
        if (typeof ctx.locale.subscribe === 'function') {
          // 订阅本身也是资源，必须随插件卸载释放。
          ctx.effect(() => ctx.locale.subscribe(() => {
            const next = currentLocale()
            // 通知已挂载的面板；具体重渲染由 React 的 state 更新完成。
            localeNotifierRef.current?.(next)
          }), 'token-metrics: 语言订阅')
          localeSubscribeRef.current = (fn) => {
            localeNotifierRef.current = fn
            return () => {
              if (localeNotifierRef.current === fn) localeNotifierRef.current = undefined
            }
          }
        }
      } catch (error) {
        console.error('[dsh-token-metrics] 文案注册失败，使用内置文案：', error)
      }

      // 统计页：注册到 main 面板，key 即侧边栏条目的 id。
      try {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          inject: () => ({ t, locale: currentLocale() }),
        }, TokenUsagePanel))
      } catch (error) {
        console.error('[dsh-token-metrics] 统计页注册失败：', error)
      }

      // 侧边栏入口：注册到全局面板图标列表。
      try {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: () => t('panel.title'),
        }, TokenUsageIcon))
      } catch (error) {
        console.error('[dsh-token-metrics] 侧边栏入口注册失败：', error)
      }

      // 悬浮窗：挂到 shell.overlay，跨页面常驻。
      try {
        let layoutService
        try {
          layoutService = typeof ctx.get === 'function' ? ctx.get('layout') : ctx.layout
        } catch { /* 布局服务不可用时只发事件，至少不会让页面崩 */ }
        const openPanel = (view) => {
          MODULE_VIEW_REQUEST.current = typeof view === 'string' ? { view, at: Date.now() } : null
          try {
            if (typeof window !== 'undefined' && typeof window.CustomEvent === 'function') {
              window.dispatchEvent(new window.CustomEvent(WIDGET_VIEW_EVENT, { detail: { view } }))
            }
          } catch { /* 事件失败不影响下面切面板 */ }
          try {
            layoutService?.selectPanel?.(PANEL_ID)
          } catch { /* 面板尚未注册时忽略，请求已写进槽位 */ }
        }
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: `${PANEL_ID}-widget`,
          order: 40,
          inject: () => ({ t, locale: currentLocale(), openPanel }),
        }, FloatingUsageWidget))
      } catch (error) {
        console.error('[dsh-token-metrics] 悬浮窗注册失败：', error)
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
