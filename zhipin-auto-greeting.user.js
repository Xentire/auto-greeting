// ==UserScript==
// @name         BOSS直聘自动沟通助手（个人版）
// @namespace    https://github.com/Xentire/auto-greeting
// @version      0.6.3
// @description  在 BOSS 直聘搜索结果页自动选择岗位、发送常用语或自定义问候语，并可补发简历图片、按薪资/学历/经验/规模和关键词筛选岗位。
// @updateURL    https://cdn.jsdelivr.net/gh/Xentire/auto-greeting@main/zhipin-auto-greeting.user.js
// @downloadURL  https://cdn.jsdelivr.net/gh/Xentire/auto-greeting@main/zhipin-auto-greeting.user.js
// @match        https://www.zhipin.com/web/geek/jobs*
// @match        https://www.zhipin.com/web/geek/chat*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      127.0.0.1
// @connect      localhost
// @connect      *
// ==/UserScript==

/*
 * 项目说明：
 * - 这是运行在 Tampermonkey / 篡改猴中的 BOSS 直聘自动打招呼脚本。
 * - 面板在岗位列表页 `/web/geek/jobs` 的全部子路由和聊天页 `/web/geek/chat` 显示。
 * - 主流程：岗位列表选择岗位 -> 点击沟通按钮 -> 进入聊天页 -> 发送常用语或自定义文本 -> 返回岗位列表继续。
 * - 支持随机时间间隔、聊天/列表等待上限、已沟通跳过、岗位沟通记录导出与清理。
 * - 可选：招呼语发送成功后补发本地简历图片，并可追加一句自定义文本（图片存 IndexedDB）。
 * - 岗位条件筛选：薪资（月薪/日薪下限）、学历（不超过我的学历）、经验、公司规模，以及岗位名/技能标签/JD 关键词。
 * - 列表耗尽后可自动刷新页面续跑；沟通次数提醒弹窗会自动点击确定，硬限制则暂停。
 * - 点击沟通后出现“已向BOSS发送消息”弹窗时，会自动点击“留在本页”，避免重复发送并继续下一个岗位。
 * - 岗位记录存储在浏览器 IndexedDB，运行状态存储在 localStorage，用于跨页面跳转后恢复自动化。
 *
 * 维护定位：
 * - RunState：跨页面状态机的持久化，记录 list/chat/returning 阶段。
 * - JobRepository：接口岗位、详情页数据、DOM 卡片的归一化和匹配。
 * - Database / ContactedIndex：IndexedDB 存储和已沟通快速索引。
 * - UI：右侧控制面板、表单同步、状态提示、已沟通虚拟列表。
 * - FastReplyService / GreetingService：常用语、自定义文本、自定义接口和发送校验。
 * - ResumeImageService：打招呼后补发简历图片与追加文本，图片资产保存在 IndexedDB。
 * - Automation：自动点击岗位、进入聊天页、发送消息、返回列表的主流程。
 * - Exporter / RecordCleaner：岗位记录导出和清理。
 * - 文件后半部分：BOSS 页面 DOM 选择器、HTML 详情解析、点击/输入模拟、通用工具函数。
 */
(function () {
  'use strict';

  // 全局常量：集中维护脚本版本、存储 key、BOSS 接口特征和默认问候语。
  const APP = {
    name: 'BOSS自动沟通',
    version: '0.6.3',
    dbName: 'ZhipinAutoGreetingDB',
    dbVersion: 2,
    configKey: '__zhipin_auto_greeting_config__',
    // Tampermonkey 的 GM 存储 key：和 configKey 存同一份配置，用于跨版本记忆。
    gmConfigKey: 'zhipin_config_v1',
    runKey: '__zhipin_auto_greeting_run_state__',
    // 跨标签页通知：招聘页沟通成功后写一下这个 key，同源的其它标签页会收到 storage 事件。
    // 消息页的监听器靠它立刻醒来补发，不必干等轮询。
    inboxPingKey: '__zhipin_auto_greeting_inbox_ping__',
    // 简历图片发送台账：独立于 RunState。RunState 每轮「开始」都会被重写，
    // 台账不能跟着清，否则新起一轮就会把「这个岗位已经发过图」忘掉。
    resumeSentKey: '__zhipin_auto_greeting_resume_sent__',
    // 最近一次停止/暂停的现场（原因、时间、标签页、阶段）。排查「跑着跑着停了」全靠它。
    lastStopKey: '__zhipin_auto_greeting_last_stop__',
    // 风控节奏（v0.6.0）：按天累计的沟通/补发次数，跨标签页共享、跨版本保留、跨日期自动清零。
    dailyStatsKey: '__zhipin_auto_greeting_daily_stats__',
    // 消息页"本轮"已补发数量：只有用户主动点「开始」才清零，达到单次上限后必须手动再开。
    inboxSessionKey: '__zhipin_auto_greeting_inbox_session__',
    // 风控熔断：命中验证码/异常提示后写入冷却截止时间，冷却期内不允许启动。
    riskGuardKey: '__zhipin_auto_greeting_risk_guard__',
    debugEnabledKey: '__zhipin_auto_greeting_debug_enabled__',
    debugEventsKey: '__zhipin_auto_greeting_debug_events__',
    maxDebugEvents: 300,
    jobListApiPattern: /\/wapi\/zpgeek\/(?:search\/joblist|pc\/(?:recommend|search)\/job\/list)\.json/i,
    jobDetailApiPattern: /\/wapi\/zpgeek\/job\/detail\.json/i,
    fastReplyUrl: '/wapi/zpchat/fastReply/userFastReplyList/get',
    sheetJsUrl: 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
    defaultGreetingText: '您好，我对这个岗位比较感兴趣，希望可以进一步沟通，谢谢。',
    storageQuotaWarnRatio: 0.9,
  };

  // unsafeWindow 是篡改猴注入到页面真实环境的 window；优先用它才能拦截页面自己的 fetch/XHR/history。
  const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  // 提前保存原始 fetch，后续主动补拉岗位详情时可绕过脚本自己的 fetch 包装。
  const nativePageFetch = typeof pageWindow.fetch === 'function'
    ? pageWindow.fetch.bind(pageWindow)
    : null;
  // BOSS 页面或防调试脚本可能改写 history，这里保留原型上的 back/go 作为返回列表的兜底能力。
  const nativeHistoryNavigation = captureNativeHistoryNavigation();
  const BOSS_ACTIVE_BUILTIN_OPTIONS = [
    '在线',
    '刚刚活跃',
    '今日活跃',
    '3日内活跃',
    '本周活跃',
    '2周内活跃',
    '5月内活跃',
    '半年前活跃',
  ];
  const BOSS_ACTIVE_BUILTIN_KEYS = new Set(BOSS_ACTIVE_BUILTIN_OPTIONS.map((item) => normalizeBossActiveText(item)));
  const FEATURE_BLOCK_DEFINITIONS = [
    { id: 'greeting', title: '打招呼配置', defaultEnabled: true, readonly: true },
    { id: 'strategy', title: '运行策略', defaultEnabled: true, readonly: true },
    { id: 'riskPace', title: '风控节奏', defaultEnabled: true },
    { id: 'jobFilter', title: '岗位条件筛选', defaultEnabled: true },
    { id: 'companyFilter', title: '公司筛选', defaultEnabled: true },
    { id: 'companyBlacklist', title: '公司黑名单', defaultEnabled: true },
    { id: 'bossActive', title: 'Boss活跃度筛选', defaultEnabled: true },
    { id: 'export', title: '数据导出', defaultEnabled: true },
    { id: 'cleanup', title: '数据清理', defaultEnabled: true },
    { id: 'debugLog', title: '调试日志', defaultEnabled: false },
    { id: 'greetedList', title: '已沟通列表', defaultEnabled: true },
  ];
  const FEATURE_BLOCK_ID_SET = new Set(FEATURE_BLOCK_DEFINITIONS.map((item) => item.id));
  // 简历图片资产：保存在 IndexedDB 的 assets store，避免 localStorage 配额不足导致写入失败。
  const RESUME_IMAGE_ASSET_ID = 'resumeImage';
  const RESUME_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
  // 岗位条件筛选的可选值：展示值同时作为持久化值，匹配前统一归一化。
  const JOB_FILTER_EXPERIENCE_OPTIONS = ['在校生', '应届', '1年以内', '1-3年', '3-5年', '5-10年', '10年以上'];
  const JOB_FILTER_SCALE_OPTIONS = ['0-20人', '20-99人', '100-499人', '500-999人', '1000-9999人', '10000人以上'];
  const JOB_FILTER_DEGREE_RANK = {
    '初中及以下': 1,
    '初中': 1,
    '中专': 2,
    '中技': 2,
    '高中': 3,
    '大专': 4,
    '本科': 5,
    '硕士': 6,
    '博士': 7,
  };

  // 用户可在侧栏面板中修改的配置；保存到 localStorage 后会在下次打开页面时恢复。
  const DEFAULT_CONFIG = {
    // 面板和问候语来源。
    panelOpen: true,
    featurePanelOpen: false,
    featureBlocks: createDefaultFeatureBlocks(),
    greetingMode: 'fastReply',
    fastReplyIndex: 0,
    fastReplies: [],
    textSource: 'text',
    customText: APP.defaultGreetingText,
    // 招呼语模板池：一行一条，非空时优先于常用语/自定义文本。
    // 同一个岗位按哈希稳定取同一条，不同岗位会分散到不同模板，避免所有人收到一模一样的话。
    greetingPoolText: '',
    // 是否由脚本发送招呼语文本（放在简历图片之前）。
    // 关闭时脚本不写任何文本，只发简历图片和图片后的追加语句，招呼语交给 BOSS 自动打招呼。
    sendGreetingText: true,
    // 自定义接口配置：可从外部接口生成问候语，支持参数/请求头/请求体模板。
    customApiUrl: '',
    customApiMethod: 'GET',
    customApiParams: '',
    customApiHeaders: '',
    customApiBody: '',
    customApiResponsePath: '',
    // 自动化策略：跳过已沟通、采集记录、返回列表后是否允许刷新、等待/重试/数量上限。
    skipContacted: true,
    collectGreetedJobs: true,
    ignoreListRefresh: true,
    // 新标签页发送：点沟通让 BOSS 在新标签页打开聊天，由该标签页完成发送后自关，
    // 岗位列表页全程不跳转，筛选条件与求职期望不会丢。
    workerTabMode: true,
    // 只沟通模式：招聘页只点「沟通」（依靠 BOSS 自动打招呼发招呼语 + 弹窗留在此页），
    // 绝不进入聊天页；图片和追加语句统一留给消息页批量补发。
    listOnlyMode: true,
    // 消息页补发的时间窗口（分钟）：只处理这个时间段内沟通过的岗位。
    inboxWindowMinutes: 120,
    // 消息页自动监听：开着消息页就会一直盯着队列，招聘页一沟通完这边自动补图片和追加语句。
    inboxWatchMode: true,
    // 轮询间隔（秒）：storage 通知会立即触发，这个只是兜底（通知丢了 / 页面刚刷新）。
    inboxWatchIntervalSeconds: 20,
    // 沟通后至少等这么多秒再补发：BOSS 的消息列表要过一会儿才出现新会话，立刻去找一定失败。
    inboxMinWaitSeconds: 25,
    // 当前列表扫完后是否整页刷新续跑；刷新次数上限 0 表示不限制。
    autoRefreshOnExhausted: true,
    maxListRefresh: 5,
    delayMin: 4,
    delayMax: 8,
    // 随机长休息：按概率在两次沟通之间插入一段更长的停顿，降低固定节奏特征。
    randomBreakChance: 10,
    randomBreakMin: 20,
    randomBreakMax: 60,
    waitTimeout: 5,
    chatOpenRetries: 2,
    maxCount: 0,
    // ===== 风控节奏（v0.6.0 新增，只做加法：全部 0 或关闭时行为与 v0.5.0 完全一致）=====
    // 单次上限：本轮"沟通成功"达到这个数就停，要手动再点「开始」才继续。不符合条件的岗位不计入。
    // v0.6.2 从 40 降到 10：一个下午连着投 40 个，平台侧看就是机器人。
    sessionGreetLimit: 10,
    // 每日上限：当天"沟通成功"总数（按本地日期，跨标签页共享，第二天自动清零）。
    // v0.6.2 从 100 降到 25：普通求职者一天的主动沟通量就在这个区间。
    dailyGreetLimit: 25,
    // 消息页单次上限：一次「开始」之后最多补发多少个简历，到顶就停，要手动再开。
    sessionImageLimit: 10,
    // 消息页每日上限。
    dailyImageLimit: 25,
    // 沟通后多久才允许补发图片：每条记录在这段区间里按自己的哈希稳定取一个值（不会每次轮询重抽）。
    imageDelayMinSeconds: 120,
    imageDelayMaxSeconds: 900,
    // 消息页同一批里两条之间的间隔。
    inboxRecordGapMinSeconds: 40,
    inboxRecordGapMaxSeconds: 180,
    // 沟通间隔风格：human = 对数正态长尾（默认，中位数 paceMedianSeconds）；custom = 只用 delayMin/delayMax。
    paceProfile: 'human',
    paceMedianSeconds: 25,
    // 兜底轮询的随机抖动比例（0~90），以及空队列时的退避倍数上限。
    pollJitterPercent: 60,
    pollIdleBackoff: 4,
    // 风控熔断：检测到验证码/异常提示就停，并冷却一段时间。
    riskGuardEnabled: true,
    riskCooldownMinutes: 120,
    // 岗位条件筛选：0 或空表示不限，关键词留空表示不启用。
    jobFilterSalaryMinMonthly: 0,
    jobFilterSalaryMinDaily: 0,
    jobFilterDegree: '',
    jobFilterExperienceValues: [],
    jobFilterScaleValues: [],
    jobKeywordFilterText: '',
    jobKeywordMatchMode: 'any',
    // 排除词：岗位名或技能标签命中任意一个就跳过。
    // 正向关键词是「命中就投」，某个跑偏方向的 JD 里只要出现一个词（比如算法岗写了“熟悉 Java”）
    // 就会被投出去；排除词是「命中就不投」，才是控制方向的那把闸。
    // 之所以不扫 JD：JD 里一句「熟悉常用算法」会把正常的后端岗全部误杀。
    jobKeywordExcludeText: '',
    // 关键词匹配范围：title = 只看岗位名 + 技能标签（默认，最稳）；all = 连 JD 一起扫（宽松，容易误投）。
    jobKeywordScope: 'title',
    // 公司过滤和数据维护选项。
    companyFilterMode: 'partial',
    companyFilterValue: '',
    companyBlacklistMode: 'partial',
    companyBlacklistValue: '',
    companyBlacklistRules: [],
    bossActiveFilterValues: [],
    bossActiveCustomOptions: [],
    // 简历图片：打招呼文本发送成功后补发图片，可在图片后追加一句话。
    resumeImageEnabled: false,
    // 仅对方回复后才发简历图片：默认开启（v0.6.2）。
    // 无差别给陌生 HR 发图，是"模板群发"最明显的特征，也是被举报的主要原因；
    // BOSS 本身就限制"对方回复后才能发送图片"。关掉这个开关即回到旧的无条件补发。
    imageOnlyAfterReply: true,
    resumeImageFollowUpText: '',
    exportType: 'json',
    clearBeforeTime: '',
  };
  const CONFIG_FIELD_KEYS = Object.keys(DEFAULT_CONFIG);
  const CONFIG_FIELD_KEY_SET = new Set(CONFIG_FIELD_KEYS);
  const STRUCTURED_CONFIG_FIELD_KEYS = new Set(['customApiParams', 'customApiHeaders']);

  // 标签页身份：用 window.name 承载，因为它是唯一“同标签页保留、新标签页为空”的标记。
  // 注意：不能用 sessionStorage —— 浏览器打开新标签页（window.open / target="_blank"）时会把
  // opener 的 sessionStorage 复制一份过去，两个标签页会拿到同一个 id，归属判断直接失效。
  // 同一标签页内的路由跳转和刷新都会保留 window.name，正好用来判断“这一单是不是本页发起的”。
  function resolveTabId() {
    const prefix = '__za_tab__:';
    try {
      const current = String(pageWindow.name || '');
      if (current.startsWith(prefix)) return current.slice(prefix.length);
      const next = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      pageWindow.name = prefix + next;
      return next;
    } catch (_) {
      return `mem-${Math.random().toString(36).slice(2, 10)}`;
    }
  }

  // 页面级运行时缓存，只在当前页面生命周期内有效；跨页面恢复依赖 RunState(localStorage)。
  const runtime = {
    // 岗位数据池和索引：由接口/详情页/DOM 多路数据共同填充。
    jobPool: [],
    jobByKey: new Map(),
    jobBySignature: new Map(),
    jobByLooseSignature: new Map(),
    jobDetailByKey: new Map(),
    latestJobDetail: null,
    cardJobMap: new WeakMap(),
    seenApiBatches: new Set(),
    jobListContextKey: '',
    jobListLastBatchKey: '',
    jobListUpdatedAt: 0,
    jobListResponseSerial: 0,
    jobListFirstPageSerial: 0,
    latestJobListResponse: null,
    latestFirstPageJobListResponse: null,
    latestJobListRequest: null,
    // Resource Timing 兜底状态：记录真正完成的列表请求，解决 BOSS 缓存原生 fetch/XHR 后拦截器失效的问题。
    latestJobListResource: null,
    jobListResourceSerial: 0,
    jobListResourceObserver: null,
    initialPageUrl: location.href,
    latestRouteUrl: location.href,
    lastBossDialogDismissAt: 0,
    debugEvents: [],
    // 已沟通 Set 是 IndexedDB 的内存投影，用于列表循环中快速判重。
    contactedJobKeys: new Set(),
    contactedIndexReady: false,
    // 自动化运行锁和停止标记，避免重复启动多个并发循环。
    automationLoopActive: false,
    resumeInProgress: false,
    stopRequested: false,
    // 运行代次：每次启动/停止都 +1。老循环即使还卡在某个 await 里，回来也会发现代次变了而退出，
    // 不会因为新一轮 start 把 stopRequested 清成 false 就“复活”成两个循环同时跑。
    runEpoch: 0,
    // 消息页自动监听状态：manualStop 用来记住“用户按过停止”，刷新页面也不再自动接管。
    inboxWatchActive: false,
    inboxWatchManualStop: false,
    // 消息页补发批次重入锁：storage 通知和定时轮询可能同时进来，只允许一批在跑。
    inboxRunActive: false,
    // 图片发送台账是否已经从 IndexedDB 回填过（每次页面加载一次即可）。
    resumeLedgerSeeded: false,
    // 本次 processNextCard 是否真的点过「沟通」：决定后面走面板间隔还是短抖动。
    pendingJobDelay: false,
    statusLock: null,
    companyFilterEdited: false,
    configFormTouched: false,
    // 外部库、UI 和数据库连接缓存。
    xlsx: null,
    ui: null,
    db: null,
    // 简历图片资产缓存，避免每次打招呼都读 IndexedDB。
    resumeImageAsset: null,
    // 当前页面正在发送简历图片的岗位 key，用作进程内单飞锁。
    resumeImageSendingKey: '',
    // 脚本最近一次主动点击的时间戳，用于判断新标签页是不是脚本点击引起的。
    scriptClickAt: 0,
    // 本次点击允许打开新标签页的截止时间戳（工作标签页模式）。
    allowNewTabAt: 0,
    // 当前标签页是否为“工作标签页”（由列表页打开、发完消息后自动关闭）。
    workerMode: false,
    // 当前标签页的唯一标识；RunState.ownerTabId 与它比对，判断任务归哪个标签页。
    tabId: resolveTabId(),
  };

  // 脚本点击的“防新标签页”窗口：BOSS 的「沟通/继续沟通」可能是 target="_blank" 链接，
  // 一旦聊天页在新标签页打开，原标签页和聊天标签页会各自跑一份补图流程，同一个岗位就会发两张图片。
  const SCRIPT_CLICK_GUARD_MS = 4000;
  // 点「沟通」前的瞄准停顿区间（毫秒），随机取值，用来打散点与点之间的固定节奏。
  const AIM_DELAY_MIN_MS = 80;
  const AIM_DELAY_MAX_MS = 350;
  const nativeWindowOpen = typeof pageWindow.open === 'function' ? pageWindow.open : null;

  let config = loadConfig();

  cleanupLegacyDebugState();
  runtime.debugEvents = isDebugEnabled() ? loadStoredDebugEvents() : [];
  installDebugHelpers();
  rememberRouteUrl(location.href);
  // document-start 先拦截岗位相关接口，避免页面很早请求岗位列表时脚本拿不到接口数据。
  installNetworkInterceptors();
  // 同一时间点装好新标签页守卫，保证后面所有脚本点击都在守卫窗口内。
  installNewTabGuard();

  // 面板空闲时把「上一次为什么停」补到状态栏：用户经常是过一会儿才回来看，
  // 那时候原来的提示已经被别的状态覆盖了，于是只觉得「跑着跑着就停了」。
  function renderLastStopHint() {
    setTimeout(() => {
      const state = RunState.load() || {};
      if (state.active || runtime.inboxWatchActive || runtime.automationLoopActive) return;

      let last = null;
      try {
        last = JSON.parse(localStorage.getItem(APP.lastStopKey) || 'null');
      } catch (_) {}
      if (!last || !last.reason) return;

      const at = Date.parse(last.at);
      // 两小时前的旧记录不再提示，否则每次开页面都在说同一件事。
      if (!at || Date.now() - at > 2 * 60 * 60 * 1000) return;

      const time = new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
      UI.setStatus(`上次停止 ${time}：${last.reason}`, 'warn');
    }, 1800);
  }

  // 在允许的页面挂载面板，并在刷新/跳转后尝试恢复未完成的自动化流程。
  function bootWhenReady() {
    if (runtime.ui) {
      setUiDisplayEnabled(isAllowedDisplayPage());
      // SPA 路由从岗位列表切到消息页时面板已经挂好了，这里补一次自动接管。
      InboxWatcher.autoStart('route');
      return;
    }
    if (!isAllowedDisplayPage()) return;

    const mount = () => {
      if (runtime.ui || !document.body || !isAllowedDisplayPage()) return;
      Database.open().catch((error) => console.warn('[ZhipinAuto] IndexedDB 初始化失败', error));
      UI.mount();
      setUiDisplayEnabled(true);
      Automation.resumeIfNeeded('boot');
      // 消息页开着就该一直在监听，不用每次手动点开始。
      InboxWatcher.autoStart('boot');
      renderLastStopHint();
    };

    if (document.body) {
      mount();
      return;
    }

    document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  // 从 localStorage 恢复侧栏配置；解析失败时回退默认值，避免坏配置阻断脚本启动。
  function loadConfig() {
    const storedConfig = readStoredConfig();
    // GM 存储按脚本保存，更新脚本、清理站点数据后仍然在；作为 localStorage 的兜底记忆。
    const backupConfig = readGmConfig();

    // localStorage 优先，GM 备份补齐缺失字段，这样老版本配置不会因为升级丢字段。
    const merged = Object.assign({}, backupConfig || {}, storedConfig || {});
    const normalized = repairLoadedConfig(normalizeConfig(merged));

    // 任一侧缺失时把合并结果写回，完成一次性迁移，之后直接命中。
    if (!storedConfig || !backupConfig) persistConfig(normalized);
    return normalized;
  }

  // 读取 localStorage 里的配置；损坏的 JSON 视为没有配置，交给 GM 备份兜底。
  function readStoredConfig() {
    try {
      const raw = localStorage.getItem(APP.configKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  // 读取 Tampermonkey 的 GM 存储；没授权或读取失败时静默跳过。
  function readGmConfig() {
    try {
      if (typeof GM_getValue !== 'function') return null;
      const value = GM_getValue(APP.gmConfigKey, null);
      if (!value) return null;
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  // 同时写入 localStorage 和 GM 存储；任一失败都不影响另一侧。
  function persistConfig(nextConfig) {
    try {
      localStorage.setItem(APP.configKey, JSON.stringify(nextConfig));
    } catch (_) {}
    try {
      if (typeof GM_setValue === 'function') GM_setValue(APP.gmConfigKey, nextConfig);
    } catch (_) {}
  }

  // 保存表单配置。这里会和当前配置合并，因此新增字段不需要迁移旧配置。
  function saveConfig(nextConfig) {
    config = normalizeConfig(Object.assign({}, config, nextConfig || {}));
    persistConfig(config);
  }

  // 归一化新增数组配置，兼容旧版本 localStorage 和手动编辑过的异常值。
  function normalizeConfig(source) {
    const raw = source || {};
    const next = {};
    CONFIG_FIELD_KEYS.forEach((key) => {
      next[key] = raw[key] === undefined ? DEFAULT_CONFIG[key] : raw[key];
    });
    next.companyFilterMode = getCompanyMatchMode(next.companyFilterMode);
    next.companyBlacklistMode = getCompanyMatchMode(next.companyBlacklistMode);
    next.companyBlacklistValue = normalizeText(next.companyBlacklistValue);
    next.companyBlacklistRules = normalizeCompanyBlacklistRules(next.companyBlacklistRules);
    next.bossActiveCustomOptions = normalizeBossActiveOptions(next.bossActiveCustomOptions)
      .filter((item) => !BOSS_ACTIVE_BUILTIN_KEYS.has(normalizeBossActiveText(item)));

    const availableKeys = new Set(getBossActiveFilterOptions(next.bossActiveCustomOptions)
      .map((item) => normalizeBossActiveText(item)));
    next.bossActiveFilterValues = normalizeBossActiveOptions(next.bossActiveFilterValues)
      .filter((item) => availableKeys.has(normalizeBossActiveText(item)));
    next.featurePanelOpen = Boolean(next.featurePanelOpen);
    next.featureBlocks = normalizeFeatureBlocks(next.featureBlocks);
    next.jobFilterSalaryMinMonthly = Math.max(0, Number(next.jobFilterSalaryMinMonthly) || 0);
    next.jobFilterSalaryMinDaily = Math.max(0, Number(next.jobFilterSalaryMinDaily) || 0);
    next.jobFilterDegree = normalizeJobDegreeValue(next.jobFilterDegree);
    next.jobFilterExperienceValues = normalizeJobFilterSelection(next.jobFilterExperienceValues, JOB_FILTER_EXPERIENCE_OPTIONS);
    next.jobFilterScaleValues = normalizeJobFilterSelection(next.jobFilterScaleValues, JOB_FILTER_SCALE_OPTIONS);
    next.jobKeywordFilterText = normalizeText(next.jobKeywordFilterText);
    next.jobKeywordMatchMode = next.jobKeywordMatchMode === 'all' ? 'all' : 'any';
    next.jobKeywordExcludeText = normalizeText(next.jobKeywordExcludeText);
    // 缺字段（老配置）按最稳的 title 处理：宁可少投，也不能靠 JD 里一个词就把算法岗投出去。
    next.jobKeywordScope = next.jobKeywordScope === 'all' ? 'all' : 'title';
    next.randomBreakChance = Math.max(0, Math.min(100, Number(next.randomBreakChance) || 0));
    next.randomBreakMin = Math.max(1, Number(next.randomBreakMin) || DEFAULT_CONFIG.randomBreakMin);
    next.randomBreakMax = Math.max(next.randomBreakMin, Number(next.randomBreakMax) || DEFAULT_CONFIG.randomBreakMax);
    next.resumeImageEnabled = Boolean(next.resumeImageEnabled);
    // 招呼语模板池保留换行（一条模板一行），不能压成单行。
    next.greetingPoolText = normalizeTextPreserveLines(next.greetingPoolText);
    // 仅对方回复后才发简历：缺字段（老配置）按 true 处理，只有显式 false 才关闭。
    next.imageOnlyAfterReply = next.imageOnlyAfterReply !== false;
    // 招呼语发送默认开启：缺字段（老配置）按 true 处理，只有显式 false 才关闭。
    next.sendGreetingText = next.sendGreetingText !== false;
    // 新标签页发送默认开启：缺字段（老配置）时按 true 处理，只有显式 false 才关闭。
    next.workerTabMode = next.workerTabMode !== false;
    // 只沟通模式默认开启：缺字段按 true 处理。
    next.listOnlyMode = next.listOnlyMode !== false;
    // 消息页补发窗口：至少 1 分钟，默认 120。
    next.inboxWindowMinutes = Math.max(1, Number(next.inboxWindowMinutes) || DEFAULT_CONFIG.inboxWindowMinutes);
    // 自动监听默认开启：缺字段按 true 处理，只有显式 false 才关闭。
    next.inboxWatchMode = next.inboxWatchMode !== false;
    // 轮询间隔至少 5 秒，沟通后最短等待至少 5 秒。
    next.inboxWatchIntervalSeconds = Math.max(5, Number(next.inboxWatchIntervalSeconds) || DEFAULT_CONFIG.inboxWatchIntervalSeconds);
    next.inboxMinWaitSeconds = Math.max(5, Number(next.inboxMinWaitSeconds) || DEFAULT_CONFIG.inboxMinWaitSeconds);
    // 追加文本保留换行，避免和公司名归一化共用会压平换行的 normalizeText。
    next.resumeImageFollowUpText = normalizeMessageText(next.resumeImageFollowUpText);

    // ===== 风控节奏（v0.6.0）=====
    // 0 表示不限；老配置缺字段时补默认值，但绝不把用户已经设的 0（不限）改成有值。
    next.sessionGreetLimit = Math.max(0, Math.round(Number(next.sessionGreetLimit) || 0));
    next.dailyGreetLimit = Math.max(0, Math.round(Number(next.dailyGreetLimit) || 0));
    next.sessionImageLimit = Math.max(0, Math.round(Number(next.sessionImageLimit) || 0));
    next.dailyImageLimit = Math.max(0, Math.round(Number(next.dailyImageLimit) || 0));
    next.imageDelayMinSeconds = Math.max(0, Number(next.imageDelayMinSeconds) || 0);
    next.imageDelayMaxSeconds = Math.max(next.imageDelayMinSeconds, Number(next.imageDelayMaxSeconds) || 0);
    next.inboxRecordGapMinSeconds = Math.max(0, Number(next.inboxRecordGapMinSeconds) || 0);
    next.inboxRecordGapMaxSeconds = Math.max(next.inboxRecordGapMinSeconds, Number(next.inboxRecordGapMaxSeconds) || 0);
    next.paceProfile = next.paceProfile === 'custom' ? 'custom' : 'human';
    next.paceMedianSeconds = Math.max(1, Number(next.paceMedianSeconds) || DEFAULT_CONFIG.paceMedianSeconds);
    next.pollJitterPercent = Math.max(0, Math.min(90, Number(next.pollJitterPercent) || 0));
    next.pollIdleBackoff = Math.max(1, Math.min(10, Number(next.pollIdleBackoff) || 1));
    // 风控熔断默认开启：缺字段按 true 处理，只有显式 false 才关闭。
    next.riskGuardEnabled = next.riskGuardEnabled !== false;
    next.riskCooldownMinutes = Math.max(5, Number(next.riskCooldownMinutes) || DEFAULT_CONFIG.riskCooldownMinutes);

    return next;
  }

  // 板块管理显示状态集中归一；只读板块始终开启，避免核心流程被隐藏到无法启动。
  function normalizeFeatureBlocks(source) {
    const raw = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
    return FEATURE_BLOCK_DEFINITIONS.reduce((output, item) => {
      const defaultEnabled = item.readonly ? true : item.defaultEnabled !== false;
      output[item.id] = item.readonly
        ? true
        : raw[item.id] === undefined
          ? defaultEnabled
          : Boolean(raw[item.id]);
      return output;
    }, {});
  }

  // 默认值需要返回新对象，避免后续合并配置时共享同一份引用。
  function createDefaultFeatureBlocks() {
    return FEATURE_BLOCK_DEFINITIONS.reduce((output, item) => {
      output[item.id] = item.defaultEnabled !== false;
      return output;
    }, {});
  }

  // 公司匹配模式统一归一，避免旧配置或手动编辑的异常值影响过滤。
  function getCompanyMatchMode(mode) {
    return /^(?:exact|partial|regex)$/.test(String(mode || '')) ? String(mode) : 'partial';
  }

  // 黑名单列表中展示给用户看的匹配模式标签。
  function getCompanyMatchModeLabel(mode) {
    if (mode === 'exact') return '全量';
    if (mode === 'regex') return '正则';
    return '部分';
  }

  // 公司黑名单规则支持数组对象，也兼容用户手动写入的换行/逗号文本。
  function normalizeCompanyBlacklistRules(values) {
    const list = Array.isArray(values)
      ? values
      : String(values || '').split(/[\n,，]+/).map((value) => ({ mode: 'partial', value }));
    const seen = new Set();
    const output = [];

    list.forEach((item) => {
      const isObjectItem = item && typeof item === 'object';
      const mode = getCompanyMatchMode(isObjectItem ? item.mode : 'partial');
      const value = normalizeText(isObjectItem ? item.value : item);
      if (!value) return;

      const key = `${mode}:${value}`;
      if (seen.has(key)) return;
      seen.add(key);
      output.push({
        id: normalizeText(isObjectItem && item.id) || `black_${hashString(key)}`,
        mode,
        value,
      });
    });

    return output;
  }

  // 加载旧配置时清掉明显由浏览器自动填充/历史恢复写入的残留值。
  function repairLoadedConfig(source) {
    const next = Object.assign({}, source || {});
    STRUCTURED_CONFIG_FIELD_KEYS.forEach((key) => {
      if (!next[key] || isParsableKeyValueConfig(next[key])) return;
      next[key] = '';
    });
    if (next.customApiResponsePath && !isLikelyResponsePath(next.customApiResponsePath)) {
      next.customApiResponsePath = '';
    }
    return next;
  }

  // Boss 活跃度选项用清洗后的文本作为持久化值，避免 DOM 残留符号影响匹配。
  function normalizeBossActiveOptions(values) {
    const list = Array.isArray(values)
      ? values
      : String(values || '').split(/[\n,，、]+/);
    const seen = new Set();
    const output = [];

    list.forEach((item) => {
      const text = getBossActiveOptionLabel(item);
      const key = normalizeBossActiveText(text);
      if (!key || seen.has(key)) return;
      seen.add(key);
      output.push(text);
    });

    return output;
  }

  // 合并内置和自定义 Boss 活跃度选项，供下拉多选渲染使用。
  function getBossActiveFilterOptions(customOptions) {
    return BOSS_ACTIVE_BUILTIN_OPTIONS.concat(normalizeBossActiveOptions(customOptions || []));
  }

  // 将用户输入或 DOM 文本归一到展示标签；内置项保持原有中文文案。
  function getBossActiveOptionLabel(value) {
    const key = normalizeBossActiveText(value);
    if (!key) return '';
    return BOSS_ACTIVE_BUILTIN_OPTIONS.find((item) => normalizeBossActiveText(item) === key) || key;
  }

  // 当前配置中已选 Boss 活跃度的匹配 key，用于过滤岗位。
  function getSelectedBossActiveKeys() {
    return normalizeBossActiveOptions(config.bossActiveFilterValues)
      .map((item) => normalizeBossActiveText(item))
      .filter(Boolean);
  }

  // 判断用户是否启用了 Boss 活跃度过滤。
  function hasBossActiveFilter() {
    return getSelectedBossActiveKeys().length > 0;
  }

  // Tampermonkey 的 @match 负责第一层路由限制；这里再处理单页应用 history 跳转后的显示/隐藏。
  function isAllowedDisplayPage(href) {
    try {
      const url = new URL(href || location.href, location.href);
      if (url.origin !== 'https://www.zhipin.com') return false;
      const pathname = url.pathname.replace(/\/+$/, '');
      if (pathname === '/web/geek/chat') return true;
      return isJobListUrl(url.href);
    } catch (_) {
      return false;
    }
  }

  // 岗位页采用前缀判断，兼容 BOSS 后续增加的 jobs 子路由、查询参数和 hash 路由。
  function isJobListUrl(href) {
    try {
      const url = new URL(href || location.href, location.href);
      return url.origin === 'https://www.zhipin.com' && /^\/web\/geek\/jobs(?:\/|$)/.test(url.pathname);
    } catch (_) {
      return false;
    }
  }

  // 生成岗位筛选上下文签名；分页、追踪和随机参数不会影响“是否仍是同一筛选页”的判断。
  function makeJobListFilterSignature(href) {
    try {
      const url = new URL(href || location.href, location.href);
      if (!isJobListUrl(url.href)) return '';
      const params = Array.from(url.searchParams.entries())
        .filter(([name]) => !isVolatileJobListParam(name))
        .sort(([leftName, leftValue], [rightName, rightValue]) => {
          const nameResult = leftName.localeCompare(rightName);
          return nameResult || leftValue.localeCompare(rightValue);
        })
        .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
        .join('&');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      return `${url.origin}${pathname}?${params}${url.hash || ''}`;
    } catch (_) {
      return '';
    }
  }

  function isSameJobListFilterContext(href, expectedUrl, expectedSignature) {
    const expected = expectedSignature || makeJobListFilterSignature(expectedUrl);
    const current = makeJobListFilterSignature(href);
    return Boolean(expected && current && expected === current);
  }

  // BOSS 会在聊天页加载后清掉 URL 查询参数；document-start 和 history 阶段先保留原始路由。
  function rememberRouteUrl(href) {
    try {
      if (!href) return;
      const url = new URL(href, location.href);
      if (!isAllowedDisplayPage(url.href)) return;
      runtime.latestRouteUrl = url.href;
    } catch (_) {}
  }

  // 只控制脚本面板显隐，不销毁 UI；SPA 路由切回来时可复用已有节点和状态。
  function setUiDisplayEnabled(enabled) {
    if (!runtime.ui || !runtime.ui.root) return;
    runtime.ui.root.style.display = enabled ? '' : 'none';
  }

  // 路由变化后的统一入口：允许页面挂载/恢复，不允许页面隐藏面板。
  function syncAllowedPageUi() {
    const allowed = isAllowedDisplayPage();
    setUiDisplayEnabled(allowed);
    if (allowed) bootWhenReady();
    return allowed;
  }

  // BOSS 页面是 SPA，岗位列表和聊天页切换时不一定重新加载脚本，所以要监听 history 路由变化。
  function installAllowedPageRouteWatcher() {
    const history = pageWindow.history;
    if (history && !history.__zhipinAutoGreetingRouteWatcherPatched) {
      ['pushState', 'replaceState'].forEach((method) => {
        const raw = history[method];
        if (typeof raw !== 'function') return;

        const wrapped = function routeAwareHistoryMethod() {
          rememberRouteUrl(arguments[2]);
          const result = raw.apply(this, arguments);
          setTimeout(syncAllowedPageUi, 0);
          return result;
        };

        maskNative(wrapped, raw);
        history[method] = wrapped;
      });

      try {
        Object.defineProperty(history, '__zhipinAutoGreetingRouteWatcherPatched', {
          configurable: true,
          value: true,
        });
      } catch (_) {
        history.__zhipinAutoGreetingRouteWatcherPatched = true;
      }
    }

    pageWindow.addEventListener('popstate', () => setTimeout(syncAllowedPageUi, 0));
    pageWindow.addEventListener('hashchange', () => setTimeout(syncAllowedPageUi, 0));
  }

  // 当前搜索词会作为公司过滤输入框的默认值，但用户手动编辑后不再自动覆盖。
  function getCurrentSearchQuery() {
    try {
      return normalizeText(new URL(location.href).searchParams.get('query'));
    } catch (_) {
      return '';
    }
  }

  // 运行中锁定大部分配置，导出格式/清理时间不参与自动化流程，允许继续修改。
  function isRuntimeLockExemptField(fieldName) {
    return /^(?:exportType|clearBeforeTime)$/.test(String(fieldName || ''));
  }

  // 清理早期版本遗留的 debug key，避免旧数据影响当前诊断状态。
  function cleanupLegacyDebugState() {
    localStorage.removeItem('__zhipin_auto_greeting_debug__');
  }

  // 调试事件需要跨 SPA 跳转和聊天页跳转保留，否则第一条新日志会覆盖上一页的诊断上下文。
  function loadStoredDebugEvents() {
    try {
      const events = JSON.parse(localStorage.getItem(APP.debugEventsKey) || '[]');
      return Array.isArray(events) ? events.slice(-APP.maxDebugEvents) : [];
    } catch (_) {
      return [];
    }
  }

  // 默认关闭结构化诊断日志；排查偶发问题时可通过 helper 或 localStorage 开启。
  function isDebugEnabled() {
    try {
      return localStorage.getItem(APP.debugEnabledKey) === '1' ||
        pageWindow.__ZHIPIN_AUTO_GREETING_DEBUG__ === true;
    } catch (_) {
      return false;
    }
  }

  // 暴露调试工具，排查时可在 DevTools 控制台开启、导出或清理结构化日志。
  function installDebugHelpers() {
    try {
      pageWindow.__zhipinAutoGreetingDebug = {
        version: APP.version,
        enabledKey: APP.debugEnabledKey,
        key: APP.debugEventsKey,
        enabled() {
          return isDebugEnabled();
        },
        enable() {
          localStorage.setItem(APP.debugEnabledKey, '1');
          runtime.debugEvents = loadStoredDebugEvents();
          if (runtime.ui) UI.renderDebugLogControls();
          return true;
        },
        disable() {
          localStorage.removeItem(APP.debugEnabledKey);
          if (runtime.ui) UI.renderDebugLogControls();
          return true;
        },
        dump() {
          return loadStoredDebugEvents();
        },
        text() {
          return JSON.stringify(loadStoredDebugEvents(), null, 2);
        },
        clear() {
          runtime.debugEvents = [];
          localStorage.removeItem(APP.debugEventsKey);
          if (runtime.ui) UI.renderDebugLogControls();
          return true;
        },
        copy() {
          const text = JSON.stringify(loadStoredDebugEvents(), null, 2);
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            return navigator.clipboard.writeText(text).then(() => text.length);
          }
          console.log(text);
          return text.length;
        },
      };
    } catch (_) {}
  }

  // 跨页面自动化状态：记录当前阶段、已处理岗位标识、待发送岗位、固定列表地址和下一次运行时间。
  const RunState = {
    // 从 localStorage 读取运行状态，异常 JSON 直接视为空状态。
    load() {
      try {
        return JSON.parse(localStorage.getItem(APP.runKey) || 'null');
      } catch (_) {
        return null;
      }
    },
    // 持久化完整/局部运行状态，并自动合并最近更新时间。
    save(nextState) {
      const previous = this.load() || {};
      let patch = nextState;
      // 本页已经收到“停止”指令：之后任何 patch 都不允许再把 active 打开。
      // 否则停止时正好有异步流程收尾（写游标、重试点沟通、列表刷新），会把 active 写回 true，
      // SPA 路由一变就触发 resumeIfNeeded 重新把自动化拉起来，表现就是“停了又自己跑”。
      if (runtime.stopRequested && patch && patch.active === true) {
        patch = Object.assign({}, patch, { active: false });
      }
      const merged = Object.assign({}, previous, patch, { updatedAt: Date.now() });
      localStorage.setItem(APP.runKey, JSON.stringify(merged));
      return merged;
    },
    // 语义化别名：在流程中只更新少量字段时调用。
    patch(nextState) {
      return this.save(nextState);
    },
    // 停止自动化并保留停止原因，便于刷新后不再恢复。
    stop(reason) {
      const state = this.save({
        active: false,
        phase: 'stopped',
        pendingJob: null,
        pendingRawJob: null,
        nextRunAt: null,
        nextDelaySeconds: null,
        stopReason: reason || '已停止',
      });
      return state;
    },
    // 暂停自动化但保留现场，给用户确认后可以重新启动。
    pause(reason) {
      const state = this.save({
        active: false,
        phase: 'paused',
        nextRunAt: null,
        nextDelaySeconds: null,
        pauseReason: reason || '已暂停',
      });
      return state;
    },
    // 清掉跨页面状态，通常用于用户手动结束或重新开始前。
    clear() {
      localStorage.removeItem(APP.runKey);
    },
  };

  // 记录一次停止/暂停的现场。自动化「跑着跑着停了」时，这是唯一能事后确认是谁停的线索：
  // 用户按的、平台次数上限、列表扫完、状态被别的标签页踩掉，都会在这里留一条。
  function logStopEvent(type, reason, options) {
    const state = RunState.load() || {};
    const event = {
      type,
      reason: reason || '',
      manual: Boolean(options && options.manual),
      at: nowIso(),
      tabId: runtime.tabId,
      phase: state.phase || '',
      sentCount: Number(state.sentCount || 0),
      processedCount: Array.isArray(state.processedKeys) ? state.processedKeys.length : 0,
    };
    try {
      localStorage.setItem(APP.lastStopKey, JSON.stringify(event));
    } catch (_) {}
    logDebugEvent(`automation_${type}`, event, type === 'stop' ? 'warn' : 'info');
    return event;
  }

  // 统一写调试事件；默认关闭，开启后才写内存/localStorage/控制台。
  function logDebugEvent(type, data, level) {
    try {
      if (!isDebugEnabled()) return;

      const event = {
        time: nowIso(),
        type,
        href: location.href,
        data: safeDebugValue(data, 0),
      };

      runtime.debugEvents.push(event);
      runtime.debugEvents = runtime.debugEvents.slice(-APP.maxDebugEvents);
      localStorage.setItem(APP.debugEventsKey, JSON.stringify(runtime.debugEvents));
      if (runtime.ui) UI.renderDebugLogControls();

      const method = level || (/error|timeout|unknown|missing|failed/i.test(type) ? 'warn' : 'info');
      const logger = console[method] || console.log;
      logger.call(console, `[ZhipinAuto][${type}]`, event);
    } catch (_) {}
  }

  // 调试日志会存入 localStorage，因此对大对象、HTML 文本和循环嵌套做裁剪。
  function safeDebugValue(value, depth) {
    const currentDepth = Number(depth || 0);
    if (value == null) return value;
    if (typeof value === 'string') return value.length > 800 ? `${value.slice(0, 800)}...` : value;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (currentDepth >= 4) return '[depth-limit]';
    if (Array.isArray(value)) return value.slice(0, 12).map((item) => safeDebugValue(item, currentDepth + 1));
    if (typeof value !== 'object') return String(value);

    const output = {};
    Object.keys(value).slice(0, 50).forEach((key) => {
      if (/^(rawHtmlDetail|rawCompanyDetail|postDescription|companyIntroduce|businessScope)$/i.test(key)) {
        output[key] = summarizeLongText(value[key]);
        return;
      }
      if (/^(rawJob|rawDetail)$/i.test(key)) {
        output[key] = summarizeRawJob(value[key]);
        return;
      }
      output[key] = safeDebugValue(value[key], currentDepth + 1);
    });
    return output;
  }

  // 从原始接口岗位中抽取少量字段用于日志，避免把完整响应塞进 debug 事件。
  function summarizeRawJob(rawJob) {
    if (!rawJob || typeof rawJob !== 'object') return rawJob || null;
    return {
      jobName: pickFirstString(rawJob, ['jobName', 'jobTitle', 'positionName', 'name', 'title']),
      brandName: pickFirstString(rawJob, ['brandName', 'companyName', 'encryptBrandName', 'company']),
      salaryDesc: pickReadableSalary(rawJob, ['salaryDesc', 'salary', 'salaryName']),
      bossName: pickFirstString(rawJob, ['bossName', 'bossNickName', 'boss']),
      bossTitle: pickFirstString(rawJob, ['bossTitle', 'postDescription']),
      encryptJobId: pickFirstString(rawJob, ['encryptJobId', 'encryptId', 'jobId', 'job_id']),
      securityId: pickFirstString(rawJob, ['securityId']),
      lid: pickFirstString(rawJob, ['lid']),
      cityName: pickFirstString(rawJob, ['cityName', 'city']),
    };
  }

  // 将内部岗位对象裁剪成可读摘要，主要用于定位岗位匹配和详情合并问题。
  function summarizeJobForDebug(job) {
    if (!job) return null;
    return {
      jobKey: job.jobKey,
      id: job.id,
      jobName: job.jobName,
      company: job.company,
      salary: job.salary,
      bossName: job.bossName,
      bossTitle: job.bossTitle,
      bossActiveTimeDesc: getDisplayBossActiveTime(job),
      bossOnline: Boolean(job.bossOnline),
      encryptJobId: job.encryptJobId,
      securityId: job.securityId,
      lid: job.lid,
      source: job.source,
      sourceUrl: job.sourceUrl,
      detailSource: job.detailSource,
      detailSourceUrl: job.detailSourceUrl,
      domOnly: Boolean(job.domOnly),
      rawJob: summarizeRawJob(job.rawJob),
    };
  }

  // 说明等待详情阶段是否需要主动补拉接口，避免只有 true/false 看不出原因。
  function getJobDetailFetchDecision(job, detail, options) {
    const detailSalary = getReadableSalary(detail && detail.salary);
    const jobSalary = getDisplaySalary(job);
    const forceApiFetch = Boolean(options && options.forceApiFetch);

    if (!detail) {
      return {
        shouldFetch: true,
        reason: 'missing_detail',
        forceApiFetch,
        hasRawDetail: false,
        detailSalary,
        jobSalary,
      };
    }

    if (!forceApiFetch) {
      return {
        shouldFetch: false,
        reason: 'force_api_fetch_disabled',
        forceApiFetch,
        hasRawDetail: Boolean(detail.rawDetail),
        detailSalary,
        jobSalary,
      };
    }

    if (!detail.rawDetail) {
      return {
        shouldFetch: true,
        reason: 'missing_raw_detail',
        forceApiFetch,
        hasRawDetail: false,
        detailSalary,
        jobSalary,
      };
    }

    if (!detailSalary && !jobSalary) {
      return {
        shouldFetch: true,
        reason: 'missing_salary',
        forceApiFetch,
        hasRawDetail: true,
        detailSalary,
        jobSalary,
      };
    }

    return {
      shouldFetch: false,
      reason: 'detail_sufficient',
      forceApiFetch,
      hasRawDetail: true,
      detailSalary,
      jobSalary,
    };
  }

  // DOM 卡片摘要：用于排查“接口岗位”和“页面卡片”是否匹配错位。
  function summarizeDomInfoForDebug(domInfo) {
    if (!domInfo) return null;
    return {
      jobName: domInfo.jobName,
      company: domInfo.company,
      salary: domInfo.salary,
      city: domInfo.city,
      keys: domInfo.keys,
      signature: domInfo.signature,
      looseSignature: domInfo.looseSignature,
      text: summarizeLongText(domInfo.text),
    };
  }

  // 长文本字段只保留前 300 字，防止岗位描述/公司介绍撑爆 debug 事件。
  function summarizeLongText(value) {
    const text = normalizeTextPreserveLines(value);
    if (!text) return '';
    return text.length > 300 ? `${text.slice(0, 300)}...` : text;
  }

  // 聚合列表侧的核心状态，所有列表匹配异常日志都会带上这份快照。
  function getDebugListState() {
    return {
      poolSize: runtime.jobPool.length,
      contextKey: runtime.jobListContextKey,
      lastBatchKey: runtime.jobListLastBatchKey,
      responseSerial: runtime.jobListResponseSerial,
      firstPageSerial: runtime.jobListFirstPageSerial,
      latestJobListResponse: runtime.latestJobListResponse,
      latestFirstPageJobListResponse: runtime.latestFirstPageJobListResponse,
      latestJobListRequest: summarizeJobListRequest(runtime.latestJobListRequest),
      latestJobListResource: runtime.latestJobListResource,
      jobListResourceSerial: runtime.jobListResourceSerial,
      visibleCardCount: getJobCards().length,
    };
  }

  // 捕获岗位列表/详情接口响应，用接口数据补强 DOM 卡片信息，提升岗位匹配和记录质量。
  function installNetworkInterceptors() {
    // ResourceObserver 独立于 fetch/XHR 包装器，必须同时安装才能覆盖页面预缓存原生方法的情况。
    installJobListResourceObserver();
    const rawFetch = pageWindow.fetch;

    if (typeof rawFetch === 'function' && !rawFetch.__zhipinAutoGreetingPatched) {
      const wrappedFetch = function fetch(input, init) {
        const url = normalizeRequestUrl(input);
        const requestMeta = createFetchRequestMeta(input, init, url);
        rememberTrackedJobRequest(url, requestMeta);
        const result = rawFetch.apply(this, arguments);

        if (isTrackedJobApi(url)) {
          Promise.resolve(result)
            .then((response) => {
              try {
                response.clone().text().then((text) => ingestTrackedJobResponse(url, text, 'fetch', requestMeta));
              } catch (error) {
                console.warn('[ZhipinAuto] fetch 岗位响应读取失败', error);
              }
            })
            .catch(() => {});
        }

        return result;
      };

      maskNative(wrappedFetch, rawFetch);
      wrappedFetch.__zhipinAutoGreetingPatched = true;
      pageWindow.fetch = wrappedFetch;
    }

    const XHR = pageWindow.XMLHttpRequest;
    if (XHR && XHR.prototype && !XHR.prototype.__zhipinAutoGreetingPatched) {
      const rawOpen = XHR.prototype.open;
      const rawSend = XHR.prototype.send;
      const rawSetRequestHeader = XHR.prototype.setRequestHeader;

      XHR.prototype.open = function open(method, url) {
        this.__zhipinAutoGreetingUrl = normalizeRequestUrl(url);
        this.__zhipinAutoGreetingMethod = normalizeText(method || 'GET').toUpperCase() || 'GET';
        this.__zhipinAutoGreetingHeaders = {};
        return rawOpen.apply(this, arguments);
      };
      maskNative(XHR.prototype.open, rawOpen);

      if (typeof rawSetRequestHeader === 'function') {
        XHR.prototype.setRequestHeader = function setRequestHeader(name, value) {
          try {
            const key = normalizeText(name);
            if (key) {
              this.__zhipinAutoGreetingHeaders = this.__zhipinAutoGreetingHeaders || {};
              this.__zhipinAutoGreetingHeaders[key] = normalizeText(value);
            }
          } catch (_) {}
          return rawSetRequestHeader.apply(this, arguments);
        };
        maskNative(XHR.prototype.setRequestHeader, rawSetRequestHeader);
      }

      XHR.prototype.send = function send() {
        const url = this.__zhipinAutoGreetingUrl || '';
        const requestMeta = createXhrRequestMeta(this, arguments[0], url);
        rememberTrackedJobRequest(url, requestMeta);

        if (isTrackedJobApi(url)) {
          this.addEventListener('loadend', () => {
            try {
              let text = '';
              if (!this.responseType || this.responseType === 'text') {
                text = this.responseText || '';
              } else if (this.responseType === 'json') {
                text = JSON.stringify(this.response || {});
              }
              ingestTrackedJobResponse(url, text, 'xhr', requestMeta);
            } catch (error) {
              console.warn('[ZhipinAuto] XHR 岗位响应读取失败', error);
            }
          });
        }

        return rawSend.apply(this, arguments);
      };
      maskNative(XHR.prototype.send, rawSend);
      XHR.prototype.__zhipinAutoGreetingPatched = true;
    }
  }

  // 把 fetch/XMLHttpRequest 输入统一成绝对 URL，后面用正则判断是否是岗位接口。
  function normalizeRequestUrl(input) {
    try {
      if (!input) return '';
      if (typeof input === 'string') return new URL(input, location.href).href;
      if (input.url) return new URL(input.url, location.href).href;
      return String(input);
    } catch (_) {
      return String(input || '');
    }
  }

  // 把 fetch 的 Request/init 合并为可记录、可重放的统一请求元数据。
  function createFetchRequestMeta(input, init, url) {
    const request = input && typeof input === 'object' ? input : {};
    const requestInit = init || {};
    return {
      url,
      method: normalizeText(requestInit.method || request.method || 'GET').toUpperCase() || 'GET',
      headers: mergeHeadersToObject(request.headers, requestInit.headers),
      body: requestInit.body,
      source: 'fetch',
    };
  }

  // 从 XHR 实例上读取 open/setRequestHeader 阶段保存的信息，生成统一请求元数据。
  function createXhrRequestMeta(xhr, body, url) {
    return {
      url,
      method: normalizeText(xhr && xhr.__zhipinAutoGreetingMethod || 'GET').toUpperCase() || 'GET',
      headers: Object.assign({}, xhr && xhr.__zhipinAutoGreetingHeaders || {}),
      body,
      source: 'xhr',
    };
  }

  // 只保存岗位列表接口的最近发起记录；详情接口不参与求职期望列表恢复判断。
  function rememberTrackedJobRequest(url, requestMeta) {
    if (!APP.jobListApiPattern.test(url) || !requestMeta) return;
    runtime.latestJobListRequest = Object.assign({}, requestMeta, { capturedAt: Date.now() });
  }

  // BOSS 可能缓存脚本注入前的 fetch/XHR，导致包装器抓不到请求；Resource Timing 用于记录接口确已完成。
  function installJobListResourceObserver() {
    try {
      if (typeof performance !== 'undefined' && typeof performance.setResourceTimingBufferSize === 'function') {
        performance.setResourceTimingBufferSize(2000);
      }
      if (runtime.jobListResourceObserver || typeof PerformanceObserver !== 'function') return;

      const observer = new PerformanceObserver((entryList) => {
        entryList.getEntries().forEach((entry) => {
          if (!entry || !APP.jobListApiPattern.test(entry.name)) return;
          noteCompletedJobListResource(entry.name, getResourceEntryCompletedAt(entry), 'performance-observer');
        });
      });
      observer.observe({ type: 'resource', buffered: true });
      runtime.jobListResourceObserver = observer;
    } catch (error) {
      logDebugEvent('job_list_resource_observer_failed', {
        message: error && error.message || String(error),
      }, 'warn');
    }
  }

  // PerformanceEntry 使用相对 timeOrigin 的毫秒值，这里换算成可与 Date.now() 比较的绝对时间。
  function getResourceEntryCompletedAt(entry) {
    const timeOrigin = Number(performance && performance.timeOrigin || Date.now());
    const responseEnd = Number(entry && entry.responseEnd || entry && entry.startTime || 0);
    return Math.round(timeOrigin + responseEnd);
  }

  // 按完成时间更新“最后完成的列表请求”，避免较早请求的延迟观察回调覆盖较新的结果。
  function noteCompletedJobListResource(url, completedAt, source) {
    if (!APP.jobListApiPattern.test(url)) return null;
    const capturedAt = Number(completedAt || Date.now());
    const previous = runtime.latestJobListResource;
    if (previous && Number(previous.capturedAt || 0) > capturedAt) return previous;

    const record = {
      url,
      source: source || 'resource',
      capturedAt,
      pageNumber: getJobListPageNumber(url),
      contextKey: makeJobListContextKey(url),
      serial: runtime.jobListResourceSerial + 1,
    };
    runtime.jobListResourceSerial = record.serial;
    runtime.latestJobListResource = record;
    logDebugEvent('job_list_resource_completed', record);
    return record;
  }

  // 合并 Request 与 init 中可能重复的请求头，后传入者覆盖同名项。
  function mergeHeadersToObject() {
    const output = {};
    Array.from(arguments).forEach((headers) => {
      headersToObject(headers).forEach(([key, value]) => {
        if (key) output[key] = value;
      });
    });
    return output;
  }

  // 兼容 Headers、键值数组和普通对象三种浏览器请求头形态。
  function headersToObject(headers) {
    if (!headers) return [];
    try {
      if (typeof headers.forEach === 'function') {
        const rows = [];
        headers.forEach((value, key) => rows.push([normalizeText(key), normalizeText(value)]));
        return rows;
      }
      if (Array.isArray(headers)) {
        return headers.map((row) => [normalizeText(row && row[0]), normalizeText(row && row[1])]);
      }
      if (typeof headers === 'object') {
        return Object.keys(headers).map((key) => [normalizeText(key), normalizeText(headers[key])]);
      }
    } catch (_) {}
    return [];
  }

  // 调试日志只保存请求摘要，不直接展开请求体，避免日志过大或泄露完整业务数据。
  function summarizeJobListRequest(requestMeta) {
    if (!requestMeta) return null;
    return {
      url: requestMeta.url,
      method: requestMeta.method || 'GET',
      hasBody: requestMeta.body !== undefined && requestMeta.body !== null,
      bodyType: getBodyType(requestMeta.body),
      replayable: isReplayableJobListRequest(requestMeta),
      source: requestMeta.source,
    };
  }

  // 获取请求体的可读类型名称，用于判断一次列表请求是否具备重放条件。
  function getBodyType(body) {
    if (body === undefined || body === null) return '';
    try {
      const rawType = Object.prototype.toString.call(body).match(/\[object ([^\]]+)\]/);
      return rawType && rawType[1] || typeof body;
    } catch (_) {
      return typeof body;
    }
  }

  // 选择安全的列表重放来源：已完成请求优先，其次才是最近发起记录和 performance 缓冲区。
  function getLatestReplayableJobListRequest() {
    // 优先重放最近一次“已完成”的请求。并发切换标签时，最近发出的请求可能仍未完成，
    // 如果直接取它就可能把刚恢复好的求职期望再次覆盖成推荐。
    const completed = getLatestCompletedJobListRecord();
    if (isReplayableJobListRequest(completed)) return completed;
    if (isReplayableJobListRequest(runtime.latestJobListRequest)) return runtime.latestJobListRequest;

    const latestUrl = findLatestJobListApiUrl();
    const fallback = latestUrl ? {
      url: latestUrl,
      method: 'GET',
      headers: {},
      body: undefined,
      source: 'performance',
    } : null;
    return isReplayableJobListRequest(fallback) ? fallback : null;
  }

  // 只有携带有效筛选参数（或非 GET 请求体）的请求才允许重放，避免误拉无上下文的推荐列表。
  function isReplayableJobListRequest(requestMeta) {
    if (!requestMeta || !requestMeta.url) return false;

    const method = normalizeText(requestMeta.method || 'GET').toUpperCase();
    if (method && method !== 'GET' && method !== 'HEAD') {
      return requestMeta.body !== undefined && requestMeta.body !== null || hasMeaningfulJobListUrlParams(requestMeta.url);
    }

    return hasMeaningfulJobListUrlParams(requestMeta.url);
  }

  // 排除时间戳、页码等波动字段后，确认 URL 中仍存在城市/求职期望等业务筛选参数。
  function hasMeaningfulJobListUrlParams(url) {
    try {
      const target = new URL(url, location.href);
      let meaningful = false;
      target.searchParams.forEach((value, key) => {
        if (!isVolatileJobListParam(key) && normalizeText(value)) meaningful = true;
      });
      return meaningful;
    } catch (_) {
      return false;
    }
  }

  // 根据捕获元数据还原 fetch 配置；GET/HEAD 不携带 body，避免浏览器直接抛出异常。
  function buildJobListFetchInit(requestMeta) {
    const method = normalizeText(requestMeta && requestMeta.method || 'GET').toUpperCase() || 'GET';
    const headers = Object.assign({ Accept: 'application/json, text/plain, */*' }, requestMeta && requestMeta.headers || {});
    const init = {
      method,
      credentials: 'include',
      headers,
    };

    if (method !== 'GET' && method !== 'HEAD' && requestMeta && requestMeta.body !== undefined && requestMeta.body !== null) {
      init.body = requestMeta.body;
    }
    return init;
  }

  // 保持包装函数的 toString 接近原始实现，降低页面检测 monkey patch 的概率。
  function maskNative(wrapper, original) {
    try {
      Object.defineProperty(wrapper, 'toString', {
        configurable: true,
        value() {
          return Function.prototype.toString.call(original);
        },
      });
    } catch (_) {}
  }

  // 保存 History 原型方法，返回列表时优先调用原生实现，减少被页面覆写影响。
  function captureNativeHistoryNavigation() {
    const history = pageWindow.history;
    const prototype = pageWindow.History && pageWindow.History.prototype;
    const nativeBack = prototype && prototype.back;
    const nativeGo = prototype && prototype.go;

    return {
      back() {
        if (typeof nativeBack === 'function') {
          nativeBack.call(history);
          return;
        }
        if (history && typeof history.back === 'function') history.back();
      },
      go(delta) {
        if (typeof nativeGo === 'function') {
          nativeGo.call(history, delta);
          return;
        }
        if (history && typeof history.go === 'function') history.go(delta);
      },
    };
  }

  // 本脚本只关心岗位列表和岗位详情接口，其它请求不解析也不触碰。
  function isTrackedJobApi(url) {
    return APP.jobListApiPattern.test(url) || APP.jobDetailApiPattern.test(url);
  }

  // 网络拦截入口：根据 URL 分发到列表或详情解析流程。
  function ingestTrackedJobResponse(url, text, source, requestMeta) {
    if (APP.jobListApiPattern.test(url)) {
      ingestJobListResponse(url, text, source, requestMeta);
      return;
    }

    if (APP.jobDetailApiPattern.test(url)) {
      ingestJobDetailResponse(url, text, source);
    }
  }

  // 对同一批岗位生成批次指纹，避免同一响应被 fetch/XHR 或缓存重复处理。
  function makeJobListBatchKey(jobs) {
    const key = (jobs || [])
      .slice(0, 8)
      .map((job) => pickFirstString(job, ['encryptJobId', 'jobId', 'securityId', 'lid', 'jobName', 'brandName']))
      .filter(Boolean)
      .join('|');

    if (key) return key;
    return `count:${(jobs || []).length}:${hashString(JSON.stringify(jobs || []).slice(0, 1200))}`;
  }

  // 去掉页码、时间戳、随机数等波动参数，得到“这次搜索条件”的稳定上下文 key。
  function makeJobListContextKey(url) {
    try {
      const target = new URL(url, location.href);
      const params = [];
      target.searchParams.forEach((value, key) => {
        if (isVolatileJobListParam(key)) return;
        params.push([key, normalizeText(value)]);
      });
      params.sort((left, right) => {
        const keyCompared = left[0].localeCompare(right[0]);
        return keyCompared || left[1].localeCompare(right[1]);
      });
      const search = params
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join('&');
      return `${target.origin}${target.pathname}?${search}`;
    } catch (_) {
      return `unknown:${normalizeText(url).split(/[?#]/)[0]}`;
    }
  }

  // BOSS 不同接口可能用 page/offset 等不同分页字段，这里统一解析为页码。
  function getJobListPageNumber(url) {
    try {
      const target = new URL(url, location.href);
      const pageKeys = ['page', 'pageNo', 'pageNum', 'pageIndex', 'current', 'currentPage'];
      for (const key of pageKeys) {
        const page = Number(target.searchParams.get(key));
        if (Number.isFinite(page) && page > 0) return page;
      }

      const offset = Number(target.searchParams.get('offset') || target.searchParams.get('start') || target.searchParams.get('startIndex'));
      const limit = Number(target.searchParams.get('limit') || target.searchParams.get('pageSize'));
      if (Number.isFinite(offset) && offset > 0 && Number.isFinite(limit) && limit > 0) {
        return Math.floor(offset / limit) + 1;
      }
    } catch (_) {}

    return 1;
  }

  // 这些参数会随请求变化，不应参与搜索上下文判断。
  function isVolatileJobListParam(name) {
    return /^(?:_|t|ts|time|timestamp|callback|cb|r|random|ka|lid|securityId|sessionId|sid|traceId|page|pageNo|pageNum|pageIndex|current|currentPage|pageSize|limit|offset|start|startIndex)$/i.test(String(name || ''));
  }

  // 处理岗位列表响应：解析岗位数组、重置/追加当前列表数据池、并尝试重绑 DOM 卡片。
  function ingestJobListResponse(url, text, source, requestMeta) {
    if (!text) return;

    try {
      const payload = JSON.parse(text);
      const jobs = JobRepository.extractJobList(payload);
      if (!jobs.length) return;

      const contextKey = makeJobListContextKey(url);
      const pageNumber = getJobListPageNumber(url);
      const batchKey = makeJobListBatchKey(jobs);
      const scopedBatchKey = `${contextKey}::${batchKey}`;
      const shouldReplaceScope = JobRepository.shouldReplaceJobListScope(contextKey, pageNumber);

      JobRepository.noteJobListResponse({
        url,
        source,
        contextKey,
        pageNumber,
        batchKey,
        jobCount: jobs.length,
      });
      logDebugEvent('job_list_response', {
        url,
        source,
        pageNumber,
        contextKey,
        batchKey,
        scopedBatchKey,
        shouldReplaceScope,
        jobCount: jobs.length,
        firstJobs: jobs.slice(0, 5).map(summarizeRawJob),
        request: summarizeJobListRequest(requestMeta),
        listState: getDebugListState(),
      });

      if (runtime.seenApiBatches.has(scopedBatchKey) && !shouldReplaceScope) return;

      if (shouldReplaceScope) {
        JobRepository.resetJobListScope(contextKey);
      } else if (!runtime.jobListContextKey) {
        runtime.jobListContextKey = contextKey;
      }

      runtime.seenApiBatches.add(scopedBatchKey);
      runtime.jobListLastBatchKey = batchKey;
      runtime.jobListUpdatedAt = Date.now();

      jobs.forEach((rawJob, index) => {
        const job = JobRepository.normalizeJob(rawJob, runtime.jobPool.length + index, {
          source,
          sourceUrl: url,
        });

        JobRepository.rememberListJob(job);
      });

      // 接口通常比 DOM 后到；捕获到接口数据后立即重绑卡片，优先使用接口里的明文薪资。
      if (document.querySelector('li.job-card-box')) {
        JobRepository.syncCards();
      }

      UI.setStatus(`已捕获当前列表 ${runtime.jobPool.length} 条岗位接口数据`, 'ok');
    } catch (error) {
      console.warn('[ZhipinAuto] 岗位接口解析失败', error);
    }
  }

  // 处理岗位详情响应：保存最新详情并合并到列表池；HTML/工商信息由当前岗位按需补抓。
  function ingestJobDetailResponse(url, text, source) {
    if (!text) return;

    try {
      const payload = JSON.parse(text);
      const detail = JobRepository.normalizeJobDetail(payload, {
        source,
        sourceUrl: url,
      });
      if (!detail) {
        logDebugEvent('job_detail_response_empty', {
          source,
          url,
          code: payload && payload.code,
          message: normalizeText(payload && payload.message),
          payloadKeys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 12) : [],
        }, 'warn');
        return;
      }

      JobRepository.rememberJobDetail(detail);
      const matched = JobRepository.applyDetailToPool(detail);
      logDebugEvent('job_detail_response_ingested', {
        source,
        url,
        detail: summarizeJobForDebug(detail),
        matched: summarizeJobForDebug(matched),
        listState: getDebugListState(),
      });
      if (matched && document.querySelector('li.job-card-box')) {
        JobRepository.syncCards();
      }

      if (detail.salary) {
        UI.setStatus(`已捕获岗位详情：${detail.jobName || '未知岗位'} / ${detail.salary}`, 'ok');
      }

      // HTML/工商信息只在当前岗位需要保存或发送前按需补抓。
      // 连续按活跃度跳过时如果为每个详情响应都并发补抓，会把后续真正沟通岗位的补全请求排队到超时。
    } catch (error) {
      console.warn('[ZhipinAuto] 岗位详情接口解析失败', error);
    }
  }

  // 后到的详情数据会反向补全已保存记录，避免早期 clicked/sent 记录字段不完整。
  function syncSavedRecordsWithJob(job, source) {
    if (!job) return;
    Database.enrichSavedRecords(job).then((updated) => {
      if (!updated) return;
      logDebugEvent('saved_records_enriched', {
        source,
        updated,
        job: summarizeJobForDebug(job),
      });
      if (runtime.ui) UI.refreshGreetedList();
    }).catch((error) => {
      logDebugEvent('saved_records_enrich_failed', {
        source,
        message: error && error.message || String(error),
        job: summarizeJobForDebug(job),
      }, 'warn');
    });
  }

  // 岗位仓库：负责从接口响应中提取岗位，并把左侧 DOM 卡片绑定到对应接口数据。
  // BOSS 列表卡片上的字段不完整，接口/详情页数据会在这里归一化后合并到同一份岗位对象。
  const JobRepository = {
    // 记录每一次岗位列表响应，用于判断列表是否刷新、是否回到第一页。
    noteJobListResponse(info) {
      const record = Object.assign({}, info || {}, {
        serial: runtime.jobListResponseSerial + 1,
        capturedAt: Date.now(),
      });

      runtime.jobListResponseSerial = record.serial;
      runtime.latestJobListResponse = record;

      if (Number(record.pageNumber || 1) <= 1) {
        runtime.jobListFirstPageSerial += 1;
        runtime.latestFirstPageJobListResponse = Object.assign({}, record, {
          firstPageSerial: runtime.jobListFirstPageSerial,
        });
      }

      return record;
    },

    // 搜索条件变化或重新请求第一页时，旧的岗位池不再可信，需要整体替换。
    shouldReplaceJobListScope(contextKey, pageNumber) {
      if (!runtime.jobListContextKey) return true;
      if (contextKey && contextKey !== runtime.jobListContextKey) return true;
      return Number(pageNumber || 1) <= 1;
    },

    // 清空当前列表池和索引，通常发生在搜索条件变化、第一页刷新或接口数据错位时。
    resetJobListScope(contextKey) {
      logDebugEvent('job_list_scope_reset', {
        nextContextKey: contextKey || '',
        previous: getDebugListState(),
      });
      runtime.jobPool = [];
      runtime.jobByKey = new Map();
      runtime.jobBySignature = new Map();
      runtime.jobByLooseSignature = new Map();
      runtime.jobDetailByKey = new Map();
      runtime.latestJobDetail = null;
      runtime.cardJobMap = new WeakMap();
      runtime.seenApiBatches.clear();
      runtime.jobListContextKey = contextKey || '';
      runtime.jobListLastBatchKey = '';
      runtime.jobListUpdatedAt = 0;
    },

    // 将列表接口中的岗位放入池中，并维护各种强/弱索引。
    rememberListJob(job) {
      runtime.jobPool.push(job);
      this.addJobToIndexes(job);
    },

    // 建立岗位多维索引：强 ID、岗位+公司+薪资签名、岗位+公司弱签名。
    addJobToIndexes(job) {
      if (!job) return;

      runtime.jobByKey.set(job.jobKey, job);

      if (isMeaningfulCompositeKey(job.signature)) {
        if (!runtime.jobBySignature.has(job.signature)) {
          runtime.jobBySignature.set(job.signature, []);
        }
        runtime.jobBySignature.get(job.signature).push(job);
      }

      if (isMeaningfulCompositeKey(job.looseSignature)) {
        if (!runtime.jobByLooseSignature.has(job.looseSignature)) {
          runtime.jobByLooseSignature.set(job.looseSignature, []);
        }
        runtime.jobByLooseSignature.get(job.looseSignature).push(job);
      }
    },

    // 在批量合并详情后重建索引，避免旧签名还指向旧对象。
    rebuildJobIndexes() {
      runtime.jobByKey = new Map();
      runtime.jobBySignature = new Map();
      runtime.jobByLooseSignature = new Map();
      runtime.jobPool.forEach((job) => this.addJobToIndexes(job));
    },

    // 从 BOSS 不同版本的列表响应中找到真正的岗位数组；直接字段优先，兜底递归扫描。
    extractJobList(payload) {
      const directCandidates = [
        payload && payload.zpData && payload.zpData.jobList,
        payload && payload.zpData && payload.zpData.data && payload.zpData.data.jobList,
        payload && payload.data && payload.data.jobList,
        payload && payload.jobList,
      ];

      for (const candidate of directCandidates) {
        if (Array.isArray(candidate) && candidate.length) return candidate;
      }

      const found = [];
      walkObject(payload, (value) => {
        if (found.length) return;
        if (!Array.isArray(value) || !value.length) return;
        const score = value.slice(0, 5).reduce((total, item) => {
          if (!item || typeof item !== 'object') return total;
          return total + [
            'jobName',
            'brandName',
            'salaryDesc',
            'encryptJobId',
            'bossName',
            'securityId',
          ].filter((key) => key in item).length;
        }, 0);

        if (score >= 3) found.push(value);
      });

      return found[0] || [];
    },

    // 将列表接口岗位归一化为脚本内部字段，后续 UI、存储、发送模板都依赖这份结构。
    normalizeJob(rawJob, orderIndex, meta) {
      const jobName = pickFirstString(rawJob, ['jobName', 'jobTitle', 'positionName', 'name', 'title']);
      const company = pickFirstString(rawJob, ['brandName', 'companyName', 'encryptBrandName', 'company']);
      const salary = pickReadableSalary(rawJob, ['salaryDesc', 'salary', 'salaryName']);
      const bossName = pickFirstString(rawJob, ['bossName', 'bossNickName', 'boss']);
      const bossTitle = pickFirstString(rawJob, ['bossTitle', 'postDescription']);
      const rawBossActiveTimeDesc = pickFirstString(rawJob, ['activeTimeDesc', 'bossActiveTimeDesc', 'bossActiveDesc', 'lastActiveTimeDesc']);
      const bossOnline = Boolean(rawJob.bossOnline) || normalizeBossActiveText(rawBossActiveTimeDesc) === '在线';
      const bossActiveTimeDesc = bossOnline ? '在线' : getBossActiveOptionLabel(rawBossActiveTimeDesc);
      const encryptJobId = pickFirstString(rawJob, ['encryptJobId', 'jobId', 'job_id']);
      const securityId = pickFirstString(rawJob, ['securityId']);
      const lid = pickFirstString(rawJob, ['lid']);
      const brandId = pickFirstString(rawJob, ['encryptBrandId', 'brandId']);
      const city = pickFirstString(rawJob, ['cityName', 'city']);
      const experience = pickFirstString(rawJob, ['jobExperience', 'experienceName', 'experience']);
      const degree = pickFirstString(rawJob, ['jobDegree', 'degreeName', 'degree']);

      const strongKey = encryptJobId || pickFirstString(rawJob, ['jobId']);
      const fallbackKey = [jobName, company, salary, bossName, lid, securityId].filter(Boolean).join('|');
      const jobKey = strongKey || `sig_${hashString(fallbackKey || JSON.stringify(rawJob).slice(0, 300))}`;

      return {
        id: `job_${hashString(jobKey)}`,
        jobKey,
        signature: makeSignature(jobName, company, salary),
        looseSignature: makeLooseSignature(jobName, company),
        orderIndex,
        jobName,
        salary,
        company,
        bossName,
        bossTitle,
        bossActiveTimeDesc,
        bossOnline,
        bossAvatar: pickFirstString(rawJob, ['bossAvatar']),
        bossCertificated: Boolean(rawJob.bossCert || rawJob.bossCertificated),
        city,
        experience,
        degree,
        companyLogo: pickFirstString(rawJob, ['brandLogo', 'companyLogo']),
        companyStage: pickFirstString(rawJob, ['brandStageName', 'stageName', 'companyStage']),
        companyScale: pickFirstString(rawJob, ['brandScaleName', 'scaleName', 'companyScale']),
        companyIndustry: pickFirstString(rawJob, ['brandIndustry', 'industryName', 'companyIndustry']),
        companyLabels: normalizeStringArray(rawJob.welfareList || rawJob.companyLabels),
        encryptJobId,
        securityId,
        lid,
        brandId,
        source: meta.source,
        sourceUrl: meta.sourceUrl,
        rawJob,
        capturedAt: nowIso(),
      };
    },

    // 将岗位详情接口归一化；详情页比列表多 Boss 活跃状态、地址、技能、公司介绍等字段。
    normalizeJobDetail(payload, meta) {
      const data = payload && (payload.zpData || payload.data || payload);
      if (!data || typeof data !== 'object') return null;

      const jobInfo = data.jobInfo || data.job || {};
      const bossInfo = data.bossInfo || {};
      const brandInfo = data.brandComInfo || data.brandInfo || data.companyInfo || {};

      const jobName = pickFirstString(jobInfo, ['jobName', 'jobTitle', 'name', 'title']);
      const positionName = pickFirstString(jobInfo, ['positionName']);
      const company = pickFirstString(brandInfo, ['brandName', 'customerBrandName', 'companyName']) ||
        pickFirstString(bossInfo, ['brandName']);
      const salary = pickReadableSalary(jobInfo, ['salaryDesc', 'salary', 'salaryName']) ||
        pickReadableSalary(data, ['salaryDesc', 'salary', 'salaryName']);
      const bossName = pickFirstString(bossInfo, ['name', 'bossName', 'bossNickName']);
      const bossTitle = pickFirstString(bossInfo, ['title', 'bossTitle']);
      const bossActiveTimeDesc = pickFirstString(bossInfo, [
        'activeTimeDesc',
        'bossActiveTimeDesc',
        'bossActiveDesc',
        'lastActiveTimeDesc',
        'onlineDesc',
      ]) || pickFirstString(data, ['activeTimeDesc', 'bossActiveTimeDesc', 'bossActiveDesc']);
      const bossOnline = Boolean(bossInfo.bossOnline) || normalizeBossActiveText(bossActiveTimeDesc) === '在线';
      const encryptJobId = pickFirstString(jobInfo, ['encryptId', 'encryptJobId', 'jobId', 'job_id']);
      const securityId = pickFirstString(data, ['securityId']) || pickFirstString(jobInfo, ['securityId']);
      const lid = pickFirstString(data, ['lid']) || pickFirstString(jobInfo, ['lid']);
      const city = pickFirstString(jobInfo, ['locationName', 'cityName', 'city']);
      const experience = pickFirstString(jobInfo, ['experienceName', 'jobExperience', 'experience']);
      const degree = pickFirstString(jobInfo, ['degreeName', 'jobDegree', 'degree']);
      const address = pickFirstString(jobInfo, ['address']);
      const postDescription = normalizeTextPreserveLines(jobInfo.postDescription);
      const companyIntroduce = normalizeTextPreserveLines(brandInfo.introduce);
      const companyLabels = normalizeStringArray(brandInfo.labels);
      const showSkills = normalizeStringArray(jobInfo.showSkills);
      const longitude = Number(jobInfo.longitude || 0) || null;
      const latitude = Number(jobInfo.latitude || 0) || null;
      const fallbackKey = [jobName, company, salary, bossName, lid, securityId].filter(Boolean).join('|');
      const jobKey = encryptJobId || pickFirstString(jobInfo, ['jobId']) || `sig_${hashString(fallbackKey || JSON.stringify(data).slice(0, 300))}`;

      const detail = {
        id: `job_${hashString(jobKey)}`,
        jobKey,
        signature: makeSignature(jobName, company, salary),
        looseSignature: makeLooseSignature(jobName, company),
        jobName,
        positionName,
        salary,
        company,
        bossName,
        bossTitle,
        bossActiveTimeDesc: bossOnline ? '在线' : getBossActiveOptionLabel(bossActiveTimeDesc),
        bossOnline,
        bossAvatar: pickFirstString(bossInfo, ['large', 'tiny']),
        bossCertificated: Boolean(bossInfo.certificated),
        city,
        experience,
        degree,
        encryptJobId,
        securityId,
        lid,
        address,
        longitude,
        latitude,
        staticMapUrl: pickFirstString(jobInfo, ['pcStaticMapUrl', 'staticMapUrl']),
        encryptAddressId: pickFirstString(jobInfo, ['encryptAddressId']),
        postDescription,
        recruitmentCountDesc: pickFirstString(jobInfo, ['recruitmentCountDesc']),
        positionCode: pickFirstString(jobInfo, ['position']),
        jobType: pickFirstString(jobInfo, ['jobType']),
        jobStatusDesc: pickFirstString(jobInfo, ['jobStatusDesc']),
        showSkills,
        companyLogo: pickFirstString(brandInfo, ['logo']),
        companyStage: pickFirstString(brandInfo, ['stageName', 'customerBrandStageName']),
        companyScale: pickFirstString(brandInfo, ['scaleName']),
        companyIndustry: pickFirstString(brandInfo, ['industryName']),
        companyIntroduce,
        companyLabels,
        brandId: pickFirstString(brandInfo, ['encryptBrandId']),
        rawDetail: data,
        detailSource: meta.source,
        detailSourceUrl: meta.sourceUrl,
        detailCapturedAt: nowIso(),
      };

      if (!detail.jobName && !detail.company && !detail.salary) return null;
      return detail;
    },

    // 缓存最新详情，并按多种 key 建索引，供聊天页恢复 pendingJob 或列表页合并使用。
    rememberJobDetail(detail) {
      getJobDetailKeys(detail).forEach((key) => runtime.jobDetailByKey.set(key, detail));
      if (detail.signature) runtime.jobDetailByKey.set(`signature:${detail.signature}`, detail);
      if (detail.looseSignature) runtime.jobDetailByKey.set(`loose:${detail.looseSignature}`, detail);
      runtime.latestJobDetail = detail;
      syncSavedRecordsWithJob(detail, detail.detailSource || detail.source || 'detail');
    },

    // 根据强 ID、签名或弱签名查找某个岗位对应的最新详情。
    getDetailForJob(job, options) {
      const reliableKeys = getReliableJobIdentityKeys(job);
      for (const key of reliableKeys) {
        const matched = runtime.jobDetailByKey.get(key);
        if (matched) return matched;
      }

      // 当前岗位带有 encryptJobId/securityId/lid 时，不再退回到岗位名+公司弱匹配。
      // 连续切换详情时，弱匹配容易命中上一张相似岗位的半成品详情。
      if (reliableKeys.length && !(options && options.allowWeakWithReliableKey)) return null;

      const signature = job && (job.signature || makeSignature(job.jobName, job.company, job.salary));
      const looseSignature = job && (job.looseSignature || makeLooseSignature(job.jobName, job.company));
      const signatureDetail = runtime.jobDetailByKey.get(`signature:${signature}`);
      if (signatureDetail && isWeakDetailCompatible(job, signatureDetail)) return signatureDetail;

      const looseDetail = runtime.jobDetailByKey.get(`loose:${looseSignature}`);
      if (looseDetail && isWeakDetailCompatible(job, looseDetail)) return looseDetail;

      return null;
    },

    // 判断是否需要主动补拉详情接口，避免复用缺薪资/缺 rawDetail 的半成品详情。
    shouldFetchJobDetail(job, detail, options) {
      return getJobDetailFetchDecision(job, detail, options).shouldFetch;
    },

    // 点击岗位卡片后等待详情接口/HTML 数据到达；超时则主动补抓接口。
    async waitForJobDetail(job, timeout, resourceStartedAt, options) {
      const detailOptions = options || {};
      const includeHtml = detailOptions.includeHtml !== false;
      const totalTimeout = Math.max(800, Number(timeout || 2200));
      const startedAt = Date.now();
      let detail = this.getDetailForJob(job);
      logDebugEvent('job_detail_wait_start', {
        job: summarizeJobForDebug(job),
        cachedDetail: summarizeJobForDebug(detail),
        timeout: totalTimeout,
        resourceStartedAt,
        options: detailOptions,
      });

      if (!detail) {
        try {
          detail = await waitFor(
            () => this.getDetailForJob(job),
            Math.min(1800, totalTimeout),
            '岗位详情接口',
            { pollInterval: 120 },
          );
          logDebugEvent('job_detail_wait_initial_hit', {
            job: summarizeJobForDebug(job),
            detail: summarizeJobForDebug(detail),
            elapsedMs: Date.now() - startedAt,
          });
        } catch (error) {
          logDebugEvent('job_detail_wait_initial_timeout', {
            job: summarizeJobForDebug(job),
            message: error && error.message || String(error),
            elapsedMs: Date.now() - startedAt,
          }, 'warn');
        }
      }

      const fetchDecision = getJobDetailFetchDecision(job, detail, detailOptions);
      logDebugEvent('job_detail_fetch_decision', {
        job: summarizeJobForDebug(job),
        detail: summarizeJobForDebug(detail),
        decision: fetchDecision,
        resourceStartedAt,
        elapsedMs: Date.now() - startedAt,
      }, fetchDecision.shouldFetch ? 'warn' : 'info');

      // BOSS 页面会缓存原始 XHR 方法，导致后续切换岗位时响应偶尔绕过拦截器。
      // 此时用岗位列表中的 securityId/lid（或刚发生的详情资源 URL）主动补取一次。
      if (fetchDecision.shouldFetch) {
        detail = await this.fetchJobDetail(job, resourceStartedAt).catch((error) => {
          logDebugEvent('job_detail_active_fetch_failed', {
            job: summarizeJobForDebug(job),
            message: error && error.message || String(error),
            resourceStartedAt,
          }, 'warn');
          console.warn('[ZhipinAuto] 主动获取岗位详情失败', error);
          return detail || null;
        });
      }

      if (!detail && Date.now() - startedAt < totalTimeout) {
        try {
          detail = await waitFor(
            () => this.getDetailForJob(job),
            Math.min(1500, Math.max(300, totalTimeout - (Date.now() - startedAt))),
            '岗位详情接口',
            { pollInterval: 120 },
          );
          logDebugEvent('job_detail_wait_late_hit', {
            job: summarizeJobForDebug(job),
            detail: summarizeJobForDebug(detail),
            elapsedMs: Date.now() - startedAt,
          });
        } catch (error) {
          logDebugEvent('job_detail_wait_late_timeout', {
            job: summarizeJobForDebug(job),
            message: error && error.message || String(error),
            elapsedMs: Date.now() - startedAt,
          }, 'warn');
        }
      }

      if (!includeHtml || !detail || detail.htmlCapturedAt) {
        logDebugEvent(detail ? 'job_detail_wait_finish' : 'job_detail_wait_missing', {
          job: summarizeJobForDebug(job),
          detail: summarizeJobForDebug(detail),
          includeHtml,
          elapsedMs: Date.now() - startedAt,
        }, detail ? 'info' : 'warn');
        return detail;
      }

      if (!detail.htmlFetchPending) {
        this.enrichDetailWithHtml(detail).catch((error) => {
          logDebugEvent('job_detail_html_enrich_failed', {
            detail: summarizeJobForDebug(detail),
            message: error && error.message || String(error),
          }, 'warn');
          console.warn('[ZhipinAuto] 岗位 HTML 详情解析失败', error);
        });
      }

      const remaining = Math.max(0, totalTimeout - (Date.now() - startedAt));
      if (remaining <= 100) return detail;

      try {
        const htmlDetail = await waitFor(() => {
          const latest = this.getDetailForJob(job);
          return latest && latest.htmlCapturedAt ? latest : null;
        }, Math.min(remaining, 1800), '岗位 HTML 详情', { pollInterval: 120 });
        logDebugEvent('job_detail_html_wait_hit', {
          job: summarizeJobForDebug(job),
          detail: summarizeJobForDebug(htmlDetail),
          elapsedMs: Date.now() - startedAt,
        });
        return htmlDetail;
      } catch (error) {
        const fallbackDetail = this.getDetailForJob(job) || detail;
        logDebugEvent('job_detail_html_wait_timeout', {
          job: summarizeJobForDebug(job),
          detail: summarizeJobForDebug(fallbackDetail),
          message: error && error.message || String(error),
          elapsedMs: Date.now() - startedAt,
        }, 'warn');
        return fallbackDetail;
      }
    },

    // 主动请求岗位详情接口，用于 XHR 被页面缓存绕过或拦截器没拿到响应时的兜底。
    async fetchJobDetail(job, resourceStartedAt) {
      const fetcher = nativePageFetch || (typeof pageWindow.fetch === 'function' && pageWindow.fetch.bind(pageWindow));
      if (!fetcher) {
        logDebugEvent('job_detail_active_fetch_unavailable', {
          reason: 'missing_fetcher',
          job: summarizeJobForDebug(job),
        }, 'warn');
        return null;
      }
      const directUrl = buildJobDetailApiUrl(job);
      const latestUrl = findLatestJobDetailApiUrl(resourceStartedAt);
      const requestTargets = [];
      if (directUrl) requestTargets.push({ url: directUrl, direct: true });
      if (latestUrl && latestUrl !== directUrl) requestTargets.push({ url: latestUrl, direct: false });
      if (!requestTargets.length) {
        logDebugEvent('job_detail_active_fetch_unavailable', {
          reason: 'missing_request_targets',
          job: summarizeJobForDebug(job),
          requestIdentity: getJobDetailRequestIdentity(job),
          directUrl,
          latestUrl,
          resourceStartedAt,
        }, 'warn');
        return null;
      }

      const expectedJobId = normalizeText(job && job.encryptJobId);
      let lastError = null;
      logDebugEvent('job_detail_active_fetch_targets', {
        job: summarizeJobForDebug(job),
        requestIdentity: getJobDetailRequestIdentity(job),
        directUrl,
        latestUrl,
        resourceStartedAt,
        targets: requestTargets,
      });

      for (const target of requestTargets) {
        try {
          logDebugEvent('job_detail_active_fetch_request', {
            job: summarizeJobForDebug(job),
            target,
            expectedJobId,
          });
          const response = await fetcher(target.url, {
            credentials: 'include',
            headers: { Accept: 'application/json, text/plain, */*' },
          });
          logDebugEvent('job_detail_active_fetch_response', {
            target,
            status: response.status,
            ok: response.ok,
            redirected: response.redirected,
            responseUrl: response.url,
          }, response.ok ? 'info' : 'warn');
          if (!response.ok) throw new Error(`岗位详情请求失败：HTTP ${response.status}`);

          const payload = await response.json();
          logDebugEvent('job_detail_active_fetch_payload', {
            target,
            code: payload && payload.code,
            message: normalizeText(payload && payload.message),
            payloadKeys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 12) : [],
            hasData: Boolean(payload && (payload.zpData || payload.data)),
          }, Number(payload && payload.code) === 0 ? 'info' : 'warn');
          if (Number(payload && payload.code) !== 0) {
            throw new Error(`岗位详情请求失败：${normalizeText(payload && payload.message) || '未知错误'}`);
          }

          const detail = this.normalizeJobDetail(payload, {
            source: 'active-fetch',
            sourceUrl: target.url,
          });
          if (!detail) throw new Error('岗位详情响应为空');
          if (expectedJobId && detail.encryptJobId && detail.encryptJobId !== expectedJobId) {
            logDebugEvent('job_detail_active_fetch_expected_id_mismatch', {
              target,
              expectedJobId,
              detail: summarizeJobForDebug(detail),
            }, 'warn');
            throw new Error(`岗位详情不匹配：期望 ${expectedJobId}，实际 ${detail.encryptJobId}`);
          }
          const compatibility = getFetchedDetailCompatibilityReport(job, detail, { allowWeakWithReliableKey: target.direct });
          if (!compatibility.compatible) {
            logDebugEvent('job_detail_active_fetch_incompatible', {
              target,
              job: summarizeJobForDebug(job),
              detail: summarizeJobForDebug(detail),
              compatibility,
            }, 'warn');
            throw new Error(`岗位详情不匹配：${compatibility.reason || '响应内容不像当前岗位'}`);
          }

          this.rememberJobDetail(detail);
          const matched = this.applyDetailToPool(detail);
          logDebugEvent('job_detail_active_fetch_success', {
            target,
            detail: summarizeJobForDebug(detail),
            matched: summarizeJobForDebug(matched),
            compatibility,
          });
          return detail;
        } catch (error) {
          lastError = error;
          logDebugEvent('job_detail_active_fetch_target_failed', {
            target,
            job: summarizeJobForDebug(job),
            message: error && error.message || String(error),
          }, 'warn');
        }
      }

      throw lastError || new Error('岗位详情请求失败');
    },

    // 详情接口字段不完整时，额外抓岗位详情 HTML 和公司主页 HTML 补公司工商信息。
    async enrichDetailWithHtml(detail) {
      if (!detail || detail.htmlCapturedAt || detail.htmlFetchPending) return detail;

      const jobUrl = buildJobHtmlDetailUrl(detail);
      const companyUrl = buildCompanyHtmlUrl(detail);
      if (!jobUrl && !companyUrl) return detail;

      detail.htmlFetchPending = true;
      this.rememberJobDetail(detail);

      let merged = detail;
      let captured = false;
      let lastError = null;

      if (jobUrl) {
        try {
          const html = await fetchJobHtml(jobUrl);
          const htmlDetail = parseJobHtmlDetail(html, jobUrl);
          merged = mergeJobInfo(merged, htmlDetail);
          merged.htmlDetailUrl = jobUrl;
          merged.rawHtmlDetail = htmlDetail.rawHtmlDetail || null;
          captured = true;
        } catch (error) {
          lastError = error;
          console.warn('[ZhipinAuto] 岗位 HTML 详情解析失败', error);
        }
      }

      // 公司主页中的工商信息更完整，放在岗位详情之后合并以获得最高优先级。
      if (companyUrl) {
        try {
          const companyHtml = await fetchJobHtml(companyUrl);
          const companyDetail = parseCompanyBusinessHtml(companyHtml, companyUrl);
          merged = mergeJobInfo(merged, companyDetail);
          merged.companyDetailUrl = companyUrl;
          merged.companyDetailCapturedAt = nowIso();
          merged.rawCompanyDetail = companyDetail.rawCompanyDetail || null;
          captured = true;
        } catch (error) {
          lastError = error;
          console.warn('[ZhipinAuto] 公司工商信息解析失败', error);
        }
      }

      if (!captured) {
        detail.htmlFetchPending = false;
        this.rememberJobDetail(detail);
        throw lastError || new Error('岗位与公司 HTML 详情均获取失败');
      }

      merged.htmlFetchPending = false;
      merged.htmlCapturedAt = nowIso();
      this.rememberJobDetail(merged);
      this.applyDetailToPool(merged);

      if (merged.company || merged.salary) {
        UI.setStatus(`已补全岗位及公司详情：${merged.jobName || '未知岗位'} / ${merged.company || ''}`, 'ok');
      }

      return merged;
    },

    // 将详情合并回列表池中的对应岗位，保证后续存储和发送模板拿到最新字段。
    applyDetailToPool(detail) {
      let matched = null;
      const detailReliableKeys = new Set(getReliableJobIdentityKeys(detail));

      runtime.jobPool = runtime.jobPool.map((job) => {
        const jobReliableKeys = getReliableJobIdentityKeys(job);
        const keyMatched = jobReliableKeys.some((key) => detailReliableKeys.has(key));
        const allowCompositeFallback = !detailReliableKeys.size || !jobReliableKeys.length;
        const signatureMatched = allowCompositeFallback && detail.signature && detail.signature === job.signature;
        const looseMatched = allowCompositeFallback && detail.looseSignature && detail.looseSignature === job.looseSignature;

        if (!keyMatched && !signatureMatched && !looseMatched) return job;

        matched = mergeJobInfo(job, detail);
        return matched;
      });

      if (matched) this.rebuildJobIndexes();
      return matched;
    },

    // 把当前可见 DOM 卡片和接口岗位绑定到 WeakMap，自动化点击时从卡片反查岗位。
    syncCards() {
      const cards = getJobCards();
      const usedJobKeys = new Set();
      const allowIndexFallback = this.canUseIndexedFallback(cards);
      const incompleteSamples = [];
      let incompleteCount = 0;

      cards.forEach((card, index) => {
        const domInfo = extractCardInfo(card);
        let job = this.findApiJobForCard(domInfo, index, usedJobKeys, { allowIndexFallback });
        const matchedFromApi = Boolean(job);

        job = job
          ? this.mergeDomInfo(job, domInfo)
          : this.normalizeDomOnlyJob(card, index);

        usedJobKeys.add(job.jobKey);
        runtime.cardJobMap.set(card, job);
        card.dataset.zhipinAutoJobKey = job.jobKey;

        if (!matchedFromApi || !job.jobName || !job.company) {
          incompleteCount += 1;
          if (incompleteSamples.length < 6) {
            incompleteSamples.push({
              index,
              matchedFromApi,
              domInfo: summarizeDomInfoForDebug(domInfo),
              job: summarizeJobForDebug(job),
            });
          }
        }
      });

      if (incompleteCount) {
        logDebugEvent('sync_cards_incomplete_summary', {
          cardCount: cards.length,
          incompleteCount,
          allowIndexFallback,
          samples: incompleteSamples,
          listState: getDebugListState(),
        }, 'warn');
      }

      return cards;
    },

    // 判断是否可以按列表顺序匹配 DOM 和接口数据；只有前几个样本足够相似才允许。
    canUseIndexedFallback(cards) {
      if (!runtime.jobPool.length || !cards.length) return false;

      const sampleCount = Math.min(cards.length, runtime.jobPool.length, 5);
      let comparable = 0;
      let matched = 0;

      for (let index = 0; index < sampleCount; index += 1) {
        const result = this.cardLooksLikeJob(extractCardInfo(cards[index]), runtime.jobPool[index]);
        if (!result.comparable) continue;
        comparable += 1;
        if (result.matched) matched += 1;
      }

      if (comparable < 2) return false;
      return matched >= Math.ceil(comparable * 0.6);
    },

    // 样本比对函数：用岗位名/公司/薪资判断 DOM 卡片和接口岗位是否像同一条记录。
    cardLooksLikeJob(domInfo, job) {
      if (!domInfo || !job) return { comparable: false, matched: false };

      const domKeys = new Set((domInfo.keys || []).map(normalizeText).filter(Boolean));
      const jobKeys = getJobStrongIdentityKeys(job);
      if (domKeys.size && jobKeys.length) {
        return {
          comparable: true,
          matched: jobKeys.some((key) => domKeys.has(key)),
        };
      }

      const domLooseSignature = domInfo.looseSignature;
      const jobLooseSignature = job.looseSignature || makeLooseSignature(job.jobName, job.company);
      if (isMeaningfulCompositeKey(domLooseSignature) && isMeaningfulCompositeKey(jobLooseSignature)) {
        return {
          comparable: true,
          matched: domLooseSignature === jobLooseSignature,
        };
      }

      const domSignature = domInfo.signature;
      const jobSignature = job.signature || makeSignature(job.jobName, job.company, job.salary);
      if (isMeaningfulCompositeKey(domSignature) && isMeaningfulCompositeKey(jobSignature)) {
        return {
          comparable: true,
          matched: domSignature === jobSignature,
        };
      }

      return { comparable: false, matched: false };
    },

    // 当前接口池是否能服务当前可见卡片；如果搜索/刷新导致错位，会触发重置。
    isJobPoolUsableForCards(cards) {
      const visibleCards = cards || getJobCards();
      if (!visibleCards.length) return true;
      if (this.canUseIndexedFallback(visibleCards)) return true;

      const samples = visibleCards.slice(0, 5);
      return samples.some((card, index) => {
        const matched = this.findApiJobForCard(
          extractCardInfo(card),
          index,
          new Set(),
          { allowIndexFallback: false },
        );
        return Boolean(matched);
      });
    },

    // 列表自动化启动前等待接口数据；等不到时尝试主动补拉最近的岗位列表接口。
    async waitForApiData(timeout) {
      if (runtime.jobPool.length) {
        if (this.isJobPoolUsableForCards()) return true;

        this.resetJobListScope('');
      }

      try {
        await waitFor(
          () => runtime.jobPool.length > 0,
          timeout || 1800,
          '岗位接口数据',
          { pollInterval: 120 },
        );
        if (this.isJobPoolUsableForCards()) return true;
        this.resetJobListScope('');
      } catch (_) {}

      const fetched = await this.fetchLatestJobList().catch((error) => {
        logDebugEvent('job_list_active_fetch_failed', {
          message: error && error.message || String(error),
          latestUrl: findLatestJobListApiUrl(),
        }, 'warn');
        console.warn('[ZhipinAuto] 主动获取岗位列表失败', error);
        return false;
      });
      if (fetched && this.isJobPoolUsableForCards()) return true;

      return false;
    },

    // 主动补抓岗位列表：恢复求职期望时可指定已确认 URL，其它场景则从最近完成记录中安全选择。
    async fetchLatestJobList(requestOverride) {
      const fetcher = nativePageFetch || (typeof pageWindow.fetch === 'function' && pageWindow.fetch.bind(pageWindow));
      // 字符串覆盖值按 GET 请求处理；对象覆盖值可保留原方法、请求头和请求体。
      const override = typeof requestOverride === 'string'
        ? { url: requestOverride, method: 'GET', headers: {}, source: 'explicit-replay' }
        : requestOverride;
      const request = isReplayableJobListRequest(override) ? override : getLatestReplayableJobListRequest();
      if (!request || !fetcher) {
        logDebugEvent('job_list_active_fetch_skipped', {
          reason: !fetcher ? 'missing_fetcher' : 'missing_replayable_request',
          latestUrl: findLatestJobListApiUrl(),
          latestRequest: summarizeJobListRequest(runtime.latestJobListRequest),
        }, 'warn');
        return false;
      }

      logDebugEvent('job_list_active_fetch_request', {
        request: summarizeJobListRequest(request),
      });
      const response = await fetcher(request.url, buildJobListFetchInit(request));
      if (!response.ok) throw new Error(`岗位列表请求失败：HTTP ${response.status}`);

      const payload = await response.json();
      if (Number(payload && payload.code) !== 0) {
        throw new Error(`岗位列表请求失败：${normalizeText(payload && payload.message) || '未知错误'}`);
      }

      ingestJobListResponse(request.url, JSON.stringify(payload), 'active-fetch', request);
      return runtime.jobPool.length > 0;
    },

    // DOM 卡片匹配接口岗位的核心逻辑：强 key -> 完整签名 -> 弱签名 -> 顺序兜底。
    findApiJobForCard(domInfo, index, usedJobKeys, options) {
      // 优先用岗位 id/securityId/lid 这类强标识；没有强标识时再降级到签名和顺序。
      for (const key of domInfo.keys) {
        const matched = runtime.jobPool.find((item) => {
          if (usedJobKeys.has(item.jobKey)) return false;
          return key && (
            item.jobKey === key ||
            item.encryptJobId === key ||
            item.securityId === key ||
            item.lid === key ||
            String(item.rawJob && item.rawJob.jobId || '') === key
          );
        });
        if (matched) return matched;
      }

      if (isMeaningfulCompositeKey(domInfo.signature)) {
        const signatureMatches = runtime.jobBySignature.get(domInfo.signature) || [];
        const matched = signatureMatches.find((item) => !usedJobKeys.has(item.jobKey));
        if (matched) return matched;
      }

      if (isMeaningfulCompositeKey(domInfo.looseSignature)) {
        // DOM 中薪资可能是字体加密字符，所以这里增加“岗位名 + 公司”的弱签名匹配。
        const looseMatches = runtime.jobByLooseSignature.get(domInfo.looseSignature) || [];
        const matched = looseMatches.find((item) => !usedJobKeys.has(item.jobKey));
        if (matched) return matched;
      }

      if (!options || !options.allowIndexFallback) return null;

      const indexed = runtime.jobPool[index];
      if (indexed && !usedJobKeys.has(indexed.jobKey)) return indexed;
      return null;
    },

    // DOM 中可读字段作为补充，但薪资如果是 BOSS 私有字体字符，会优先保留接口明文。
    mergeDomInfo(job, domInfo) {
      const merged = Object.assign({}, job);
      const domSalary = getReadableSalary(domInfo.salary);

      if (!merged.jobName && domInfo.jobName) merged.jobName = domInfo.jobName;
      if (!merged.company && domInfo.company) merged.company = domInfo.company;
      if (!merged.city && domInfo.city) merged.city = domInfo.city;
      if ((!merged.salary || isEncryptedSalary(merged.salary)) && domSalary) merged.salary = domSalary;

      merged.signature = makeSignature(merged.jobName, merged.company, merged.salary);
      merged.looseSignature = makeLooseSignature(merged.jobName, merged.company);
      return merged;
    },

    // 当接口数据暂时不可用时，用 DOM 卡片构造临时岗位，保证流程仍可定位和记录。
    normalizeDomOnlyJob(card, index) {
      const domInfo = extractCardInfo(card);
      const fallback = {
        jobName: domInfo.jobName,
        brandName: domInfo.company,
        salaryDesc: domInfo.salary,
        encryptJobId: domInfo.keys[0] || '',
        cityName: domInfo.city,
      };
      const job = this.normalizeJob(fallback, index, {
        source: 'dom',
        sourceUrl: location.href,
      });
      job.domOnly = true;
      return job;
    },
  };

  // IndexedDB 只保存结构化岗位记录：
  // - jobRecords：点击、跳过、发送等完整岗位记录。
  // - greetedJobs：已沟通索引，启动时用于快速跳过重复岗位。
  // UI 的虚拟列表、导出、按时间清理都从这里读取。
  const Database = {
    // 打开或创建 IndexedDB。版本升级时只创建缺失的 object store 和索引。
    open() {
      if (runtime.db) return Promise.resolve(runtime.db);

      return new Promise((resolve, reject) => {
        const request = indexedDB.open(APP.dbName, APP.dbVersion);

        request.onupgradeneeded = () => {
          const db = request.result;

          if (!db.objectStoreNames.contains('jobRecords')) {
            const store = db.createObjectStore('jobRecords', { keyPath: 'id' });
            store.createIndex('jobKey', 'jobKey', { unique: false });
            store.createIndex('status', 'status', { unique: false });
            store.createIndex('company', 'company', { unique: false });
            store.createIndex('jobName', 'jobName', { unique: false });
            store.createIndex('createdAt', 'createdAt', { unique: false });
            store.createIndex('updatedAt', 'updatedAt', { unique: false });
            store.createIndex('sentAt', 'sentAt', { unique: false });
          }

          if (!db.objectStoreNames.contains('greetedJobs')) {
            const store = db.createObjectStore('greetedJobs', { keyPath: 'id' });
            store.createIndex('jobKey', 'jobKey', { unique: false });
            store.createIndex('company', 'company', { unique: false });
            store.createIndex('jobName', 'jobName', { unique: false });
            store.createIndex('sentAt', 'sentAt', { unique: false });
          }

          if (!db.objectStoreNames.contains('settings')) {
            db.createObjectStore('settings', { keyPath: 'key' });
          }

          // assets 存放简历图片等本地附件数据，与岗位记录分离，便于单独清理。
          if (!db.objectStoreNames.contains('assets')) {
            db.createObjectStore('assets', { keyPath: 'id' });
          }
        };

        request.onsuccess = () => {
          const db = request.result;
          runtime.db = db;
          // 其他标签页升级数据库版本时主动关闭旧连接，避免版本升级被长期阻塞。
          db.onversionchange = () => {
            try {
              db.close();
            } catch (_) {}
            if (runtime.db === db) runtime.db = null;
          };
          resolve(db);
        };

        request.onerror = () => reject(request.error);
        // 旧标签页仍持有低版本连接时会阻塞升级，这里快速失败并给出可操作提示，避免流程无限等待。
        request.onblocked = () => reject(new Error('数据库升级被其他 BOSS 标签页占用，请关闭其他页面后刷新重试'));
      });
    },

    // IndexedDB 事务包装器，所有基础读写都从这里统一处理成功/失败。
    withStore(storeName, mode, callback) {
      return this.open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;

        try {
          result = callback(store);
        } catch (error) {
          reject(error);
          return;
        }

        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      }));
    },

    // 写入单条记录，供岗位记录和已沟通投影共用。
    put(storeName, value) {
      return this.withStore(storeName, 'readwrite', (store) => store.put(value));
    },

    // 通过主键删除单条记录，目前用于清除本地保存的简历图片。
    remove(storeName, id) {
      return this.withStore(storeName, 'readwrite', (store) => store.delete(id));
    },

    // 通过主键读取单条记录。
    get(storeName, id) {
      return this.open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).get(id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      }));
    },

    // 读取整个 store，导出、清理前统计、虚拟列表刷新都会调用。
    getAll(storeName) {
      return this.open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      }));
    },

    // 统计 store 条数，用于清理后校验和提示。
    count(storeName) {
      return this.open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const request = tx.objectStore(storeName).count();
        request.onsuccess = () => resolve(Number(request.result || 0));
        request.onerror = () => reject(request.error);
      }));
    },

    // 清空指定 store，并返回删除前数量。
    clearStore(storeName) {
      return this.open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        let count = 0;

        const countRequest = store.count();
        countRequest.onsuccess = () => {
          count = Number(countRequest.result || 0);
          store.clear();
        };
        countRequest.onerror = () => reject(countRequest.error);

        tx.oncomplete = () => resolve(count);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      }));
    },

    // 游标遍历删除符合条件的记录，用于“按沟通时间清理”。
    deleteWhere(storeName, predicate) {
      return this.open().then((db) => new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const store = tx.objectStore(storeName);
        const request = store.openCursor();
        let deleted = 0;
        let predicateError = null;

        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          let shouldDelete = false;

          try {
            shouldDelete = Boolean(predicate(cursor.value));
          } catch (error) {
            predicateError = error;
            tx.abort();
            return;
          }

          if (!shouldDelete) {
            cursor.continue();
            return;
          }

          const deleteRequest = cursor.delete();
          deleteRequest.onsuccess = () => {
            deleted += 1;
            cursor.continue();
          };
          deleteRequest.onerror = () => {
            predicateError = deleteRequest.error;
            tx.abort();
          };
        };

        request.onerror = () => reject(request.error);
        tx.oncomplete = () => resolve(deleted);
        tx.onerror = () => reject(predicateError || tx.error);
        tx.onabort = () => reject(predicateError || tx.error || new Error('IndexedDB transaction aborted'));
      }));
    },

    // 写入前检查浏览器存储配额，接近上限时提前阻止继续采集。
    async ensureStorageAvailable() {
      const estimate = await getStorageEstimate();
      if (!estimate || !estimate.quota) return;

      const ratio = estimate.usage / estimate.quota;
      if (ratio >= APP.storageQuotaWarnRatio) {
        throw createStorageQuotaError(estimate);
      }
    },

    // 保存岗位沟通记录。patch 用来区分 clicked/sent/skipped 等不同阶段。
    async saveJobRecord(job, patch) {
      await this.ensureStorageAvailable();

      const time = nowIso();
      const id = job.id || `job_${hashString(job.jobKey || `${job.jobName}|${job.company}`)}`;
      const existing = await this.get('jobRecords', id).catch(() => null);
      const record = Object.assign({
        companyFullName: '',
        legalRepresentative: '',
        establishedDate: '',
        companyType: '',
        manageState: '',
        registeredCapital: '',
        registeredAddress: '',
        businessTerm: '',
        businessRegion: '',
        unifiedSocialCreditCode: '',
        approvalDate: '',
        formerName: '',
        registrationAuthority: '',
        businessIndustry: '',
        businessScope: '',
        businessInfo: {},
      }, existing || {}, compactObject(flattenJob(job)), patch || {}, {
        id,
        // 不能直接写 job.jobKey：消息页补发时传的是精简岗位对象，jobKey 缺失会把库里已有的
        // jobKey 覆盖成 undefined，之后按 jobKey 做的图片去重就全部失效，同一个岗位会被再发一遍。
        jobKey: job.jobKey || (existing && existing.jobKey) || '',
        rawJob: job.rawJob || (existing && existing.rawJob) || null,
        rawDetail: job.rawDetail || (existing && existing.rawDetail) || null,
        rawHtmlDetail: job.rawHtmlDetail || (existing && existing.rawHtmlDetail) || null,
        rawCompanyDetail: job.rawCompanyDetail || (existing && existing.rawCompanyDetail) || null,
        updatedAt: time,
      });

      record.createdAt = record.createdAt || time;
      try {
        await this.put('jobRecords', record);

        if (isContactedRecord(record)) {
          ContactedIndex.add(record);
        }

        if (record.status === 'sent' && config.collectGreetedJobs) {
          const greetedRecord = Object.assign({}, record);
          delete greetedRecord.rawJob;
          delete greetedRecord.rawDetail;
          delete greetedRecord.rawHtmlDetail;
          delete greetedRecord.rawCompanyDetail;
          await this.put('greetedJobs', greetedRecord);
        }
      } catch (error) {
        if (isStorageQuotaError(error)) {
          throw createStorageQuotaError(await getStorageEstimate(), error);
        }
        throw error;
      }

      return record;
    },

    // 详情后到时，按岗位 ID 回填 jobRecords/greetedJobs 中已存在的记录。
    async enrichSavedRecords(job) {
      if (!job) return 0;
      await this.ensureStorageAvailable();

      const flat = compactObject(flattenJob(job));
      const ids = Array.from(new Set([
        flat.id,
        job.id,
        job.jobKey ? `job_${hashString(job.jobKey)}` : '',
      ].map(normalizeText).filter(Boolean)));
      if (!ids.length) return 0;

      const now = nowIso();
      let updated = 0;
      for (const storeName of ['jobRecords', 'greetedJobs']) {
        for (const id of ids) {
          const existing = await this.get(storeName, id).catch(() => null);
          if (!existing) continue;

          const next = Object.assign({}, existing, flat, {
            id: existing.id,
            jobKey: existing.jobKey || job.jobKey,
            updatedAt: now,
          });

          if (storeName === 'jobRecords') {
            next.rawJob = job.rawJob || existing.rawJob || null;
            next.rawDetail = job.rawDetail || existing.rawDetail || null;
            next.rawHtmlDetail = job.rawHtmlDetail || existing.rawHtmlDetail || null;
            next.rawCompanyDetail = job.rawCompanyDetail || existing.rawCompanyDetail || null;
          }

          await this.put(storeName, next);
          updated += 1;
        }
      }

      return updated;
    },
  };

  // 已沟通索引：用 Set 存岗位强 ID，避免每个岗位都扫 IndexedDB 或依赖页面按钮文本。
  // 页面上的“继续沟通”文案只能作为兜底判断，本地记录才是跨刷新、跨会话的主要依据。
  const ContactedIndex = {
    // 首次使用前从 IndexedDB 重建内存索引。
    async ensureReady() {
      if (runtime.contactedIndexReady) return runtime.contactedJobKeys;
      return this.rebuild();
    },

    // 从 jobRecords 和 greetedJobs 两个 store 汇总已沟通 key。
    async rebuild() {
      runtime.contactedJobKeys.clear();

      const rows = await Database.getAll('jobRecords');
      rows.forEach((record) => {
        if (isContactedRecord(record)) this.add(record);
      });

      // greetedJobs 是 sent 记录的投影；单独读取是为了兼容旧版本只写入 greetedJobs 的情况。
      const greetedRows = await Database.getAll('greetedJobs').catch(() => []);
      greetedRows.forEach((record) => this.add(record));

      runtime.contactedIndexReady = true;
      return runtime.contactedJobKeys;
    },

    // 将某个岗位的所有可判重 key 加入内存 Set。
    add(job) {
      getContactedKeys(job).forEach((key) => runtime.contactedJobKeys.add(key));
    },

    // 判断岗位是否已沟通过；列表循环跳过重复岗位时调用。
    has(job) {
      const keys = getContactedKeys(job);
      return keys.length > 0 && keys.some((key) => runtime.contactedJobKeys.has(key));
    },

    // 清理 IndexedDB 后同步清空内存索引。
    reset() {
      runtime.contactedJobKeys.clear();
      runtime.contactedIndexReady = false;
    },
  };

  // 侧栏 UI：只负责配置收集、状态展示、记录列表渲染和按钮事件分发。
  // 自动选择岗位、发送消息、返回列表等业务动作放在 Service/Automation 中，避免 UI 直接驱动复杂流程。
  const UI = {
    // 创建侧边面板 DOM、注入样式、初始化表单和虚拟列表。
    mount() {
      injectStyle();

      const root = document.createElement('div');
      root.id = 'zhipin-auto-greeting-root';
      root.dataset.version = APP.version;
      root.innerHTML = `
        <button class="za-toggle" type="button" title="显示/隐藏 BOSS自动沟通">沟通</button>
        <aside class="za-panel" aria-label="BOSS自动沟通控制台">
          <header class="za-header">
            <div class="za-header-title">
              <strong>BOSS自动沟通</strong>
              <span class="za-subtitle">岗位问候自动化 · v${APP.version}</span>
            </div>
            <div class="za-header-actions">
              <button class="za-feature-button" type="button" data-action="toggleFeaturePanel" aria-expanded="false" title="板块管理">
                板块管理
              </button>
              <button class="za-icon-btn" type="button" data-action="toggle" title="收起">×</button>
            </div>
          </header>

          <div class="za-feature-panel" data-role="featurePanel" hidden>
            <div class="za-feature-panel-head">
              <strong>板块管理</strong>
              <button class="za-feature-panel-close" type="button" data-action="closeFeaturePanel" title="关闭板块管理" aria-label="关闭板块管理">×</button>
            </div>
            <div class="za-feature-list" data-role="featureBlockList"></div>
          </div>

          <div class="za-status" data-role="status">等待启动</div>

          <section class="za-section" data-feature-section="greeting">
            <h3>打招呼配置</h3>
            <div class="za-radio-row">
              <label><input type="radio" name="za-greeting-mode" value="fastReply"> 常用语</label>
              <label><input type="radio" name="za-greeting-mode" value="customText"> 自定义文本</label>
            </div>

            <div class="za-mode-block" data-mode-block="fastReply">
              <input data-field="fastReplyIndex" type="hidden">
              <div class="za-fast-reply-control">
                <button class="za-fast-reply-trigger" type="button" data-action="toggleFastReplyPicker" aria-expanded="false" aria-haspopup="dialog">
                  <span data-role="fastReplyTriggerText">选择常用语</span>
                  <span class="za-fast-reply-arrow">▾</span>
                </button>
                <button type="button" data-action="refreshFastReplies">刷新</button>
              </div>
              <div class="za-fast-reply-preview" data-role="fastReplyPreview"></div>
              <p class="za-hint" data-role="fastReplyHint">常用语会作为文本注入聊天框，接口失败时使用默认问候语。</p>
            </div>

            <div class="za-fast-reply-backdrop" data-role="fastReplyBackdrop" hidden>
              <div class="za-fast-reply-dialog" role="dialog" aria-modal="true" aria-label="选择常用语">
                <div class="za-fast-reply-head">
                  <div>
                    <strong>选择常用语</strong>
                    <span data-role="fastReplyCount">0 条</span>
                  </div>
                  <button class="za-icon-btn" type="button" data-action="closeFastReplyPicker" title="关闭">×</button>
                </div>
                <div class="za-fast-reply-search">
                  <input data-role="fastReplySearch" type="search" autocomplete="off" spellcheck="false" placeholder="搜索常用语内容">
                  <button type="button" data-action="clearFastReplySearch">清空</button>
                </div>
                <div class="za-fast-reply-list" data-role="fastReplyList"></div>
              </div>
            </div>

            <div class="za-mode-block" data-mode-block="customText">
              <div class="za-segment" aria-label="自定义文本来源">
                <label><input type="radio" name="za-text-source" value="text"> 手动输入</label>
                <label><input type="radio" name="za-text-source" value="api"> 接口返回</label>
              </div>

              <div class="za-source-block" data-text-source-block="text">
                <label class="za-label">问候文本</label>
                <textarea data-field="customText" rows="4" placeholder="支持 {jobName}、{company}、{salary}、{bossName} 等占位符"></textarea>
              </div>

              <div class="za-source-block za-api-panel" data-text-source-block="api">
                <div class="za-api-endpoint">
                  <label>接口地址
                    <input data-field="customApiUrl" type="url" placeholder="https://example.com/greeting?job={jobName}">
                  </label>
                  <label class="za-api-method">方法
                    <select data-field="customApiMethod">
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                      <option value="PUT">PUT</option>
                      <option value="PATCH">PATCH</option>
                    </select>
                  </label>
                </div>
                <label>URL 参数
                  <textarea data-field="customApiParams" rows="3" placeholder='JSON 对象或每行 key=value，例如：&#10;scene=boss&#10;job={jobName}'></textarea>
                </label>
                <label>请求头
                  <textarea data-field="customApiHeaders" rows="3" placeholder='JSON 对象或每行 key=value，例如：&#10;Authorization=Bearer xxx&#10;X-Source=zhipin'></textarea>
                </label>
                <label>请求体
                  <textarea data-field="customApiBody" rows="4" placeholder='POST/PUT/PATCH 可用；留空时发送默认岗位 JSON。支持 {jobName}、{company} 等占位符。'></textarea>
                </label>
                <label>返回文本路径
                  <input data-field="customApiResponsePath" type="text" placeholder="例如 data.text；留空则自动识别 message/text/content">
                </label>
                <p class="za-hint">参数、请求头和请求体都支持 JSON 对象，也支持每行 key=value。</p>
              </div>
            </div>

            <div class="za-mode-block">
              <label class="za-label">招呼语模板池（一行一条，留空则用上面的方式）</label>
              <textarea data-field="greetingPoolText" rows="4" placeholder="一行一条，按岗位稳定轮换，避免所有人收到同一句&#10;例如：&#10;您好，看到{jobName}在招人，我的项目经历和这个方向很契合&#10;老师好，想投{company}的{jobName}，方便看下我的简历吗"></textarea>
              <p class="za-hint">填了就优先用这里：同一个岗位重试仍用同一条，不同岗位会分散到不同模板。支持 {jobName}、{company} 等占位符。</p>
            </div>

            <div class="za-image-block">
              <label class="za-check"><input data-field="sendGreetingText" type="checkbox"> 发送我设置的招呼语（在简历图片之前）</label>
              <label class="za-check"><input data-field="resumeImageEnabled" type="checkbox"> 打招呼后自动发送简历图片</label>
              <label class="za-check"><input data-field="imageOnlyAfterReply" type="checkbox"> 仅对方回复后发简历（大幅降低被判群发的风险）</label>
              <div class="za-image-actions">
                <input data-role="resumeImageInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
                <button type="button" data-action="chooseResumeImage">选择图片</button>
                <button type="button" data-action="clearResumeImage">清除</button>
                <button type="button" data-action="testResumeImage" title="在当前聊天窗口试发一次图片">试发</button>
                <span class="za-image-status" data-role="resumeImageStatus">未设置</span>
              </div>
              <div class="za-image-preview" data-role="resumeImagePreviewWrap" hidden>
                <img data-role="resumeImagePreview" alt="简历图片预览">
              </div>
              <div class="za-hint za-image-result" data-role="resumeImageResult" hidden></div>
              <label class="za-label">图片后追加一句话（留空则只发图片）</label>
              <textarea data-field="resumeImageFollowUpText" rows="2" placeholder="支持 {jobName}、{company} 等占位符，例如：简历已附上，期待您的回复～"></textarea>
              <p class="za-hint">勾选「发送我设置的招呼语」时固定三步：招呼语文本 → 一张简历图片 → 下方追加语句；取消勾选则只发简历图片和追加语句（把招呼语交给 BOSS 自动打招呼）。开启「招聘页只沟通不跳转」后，这三步统一在消息页补发时执行（平台那条自动招呼已经在列表页发过了，这里的招呼语是你自己的常用语）。图片只保存在本机浏览器 IndexedDB；若平台限制发图，会在面板显示原因，不影响已发出的招呼语。</p>
            </div>
          </section>

          <section class="za-section" data-feature-section="strategy">
            <h3>运行策略</h3>
            <label class="za-check"><input data-field="skipContacted" type="checkbox"> 跳过已沟通 HR</label>
            <label class="za-check"><input data-field="listOnlyMode" type="checkbox"> 招聘页只沟通不跳转（图片和追加语句留给消息页补发）</label>
            <p class="za-hint">开启后招聘页只点「沟通」，靠 BOSS 自动打招呼发招呼语，平台弹「已向BOSS发送消息」时脚本点「留在本页」，全程不离开岗位列表，筛选条件和求职期望不会丢。图片和追加语句请在消息页点「开始」批量补发。<b>需要先在 BOSS 设置里打开「自动打招呼」</b>，否则点沟通仍会跳转。</p>
            <label class="za-check"><input data-field="inboxWatchMode" type="checkbox"> 消息页自动监听（招聘页一沟通，这边自动补图片）</label>
            <p class="za-hint">开启后只要停在消息页就会一直盯着队列：招聘页沟通成功会立刻通知这里，轮询间隔只是兜底。监听期间脚本会自己切换会话，<b>别在同一个消息页手动聊天</b>；想停就在面板点「停止」。</p>
            <label class="za-check"><input data-field="workerTabMode" type="checkbox"> 聊天页用新标签页发送（岗位列表不跳转）</label>
            <p class="za-hint">上一版的发送方式：点沟通时让 BOSS 在新标签页打开聊天，由那个标签页发完自动关闭。开启上面的「只沟通模式」后本项不再生效。</p>
            <label class="za-check"><input data-field="collectGreetedJobs" type="checkbox"> 收集已打招呼岗位信息</label>
            <label class="za-check"><input data-field="ignoreListRefresh" type="checkbox"> 无视列表刷新</label>
            <label class="za-check"><input data-field="autoRefreshOnExhausted" type="checkbox"> 列表耗尽后自动刷新</label>
            <div class="za-grid-2">
              <label>最小间隔(秒)<input data-field="delayMin" type="number" min="1" step="0.5" title="支持小数，如 3.5"></label>
              <label>最大间隔(秒)<input data-field="delayMax" type="number" min="1" step="0.5" title="支持小数，如 7.5"></label>
              <label>等待上限(秒)<input data-field="waitTimeout" type="number" min="2" step="1"></label>
              <label>聊天重试次数<input data-field="chatOpenRetries" type="number" min="0" step="1"></label>
              <label>最大沟通数<input data-field="maxCount" type="number" min="0" step="1"></label>
              <label title="消息页只补发这段时间内沟通过的岗位">补发窗口(分钟)<input data-field="inboxWindowMinutes" type="number" min="1" step="10"></label>
              <label title="自动监听时的兜底轮询间隔，通知会立即触发">监听间隔(秒)<input data-field="inboxWatchIntervalSeconds" type="number" min="5" step="5"></label>
              <label title="沟通后至少等这么久再补发，等 BOSS 把新会话排进消息列表">沟通后等待(秒)<input data-field="inboxMinWaitSeconds" type="number" min="5" step="5"></label>
              <label>列表刷新上限<input data-field="maxListRefresh" type="number" min="0" step="1" title="当前列表耗尽后最多整页刷新次数，0 表示不限制"></label>
              <label>长休息概率(%)<input data-field="randomBreakChance" type="number" min="0" max="100" step="1" title="每次沟通后按概率插入一次较长停顿，0 表示关闭"></label>
              <label>长休息最小(秒)<input data-field="randomBreakMin" type="number" min="1" step="1"></label>
              <label>长休息最大(秒)<input data-field="randomBreakMax" type="number" min="1" step="1"></label>
            </div>
            <p class="za-hint">间隔会在最小/最大之间取小数随机值；长休息按概率插入一段更长停顿，避免固定节奏。</p>
          </section>

          <section class="za-section" data-feature-section="riskPace">
            <h3>风控节奏（降低封号风险）</h3>
            <p class="za-hint">这一组只控制"投多少、慢多少"，不改变筛选和发送内容。全部设成 0 就等于不限制（旧行为）。</p>
            <div class="za-grid-2">
              <label title="本轮沟通成功达到这个数就停，需要手动点「开始」再继续；被条件筛掉的岗位不计入">单次沟通上限<input data-field="sessionGreetLimit" type="number" min="0" step="1" placeholder="0 表示不限"></label>
              <label title="当天沟通成功总数，按本地日期跨天清零，跨标签页共享">每日沟通上限<input data-field="dailyGreetLimit" type="number" min="0" step="1" placeholder="0 表示不限"></label>
              <label title="消息页一次「开始」之后最多补发多少个简历">单次补发上限<input data-field="sessionImageLimit" type="number" min="0" step="1" placeholder="0 表示不限"></label>
              <label title="当天最多补发多少个简历">每日补发上限<input data-field="dailyImageLimit" type="number" min="0" step="1" placeholder="0 表示不限"></label>
              <label title="沟通后至少要等这么久才补发图片">发图延迟下限(秒)<input data-field="imageDelayMinSeconds" type="number" min="0" step="10"></label>
              <label title="每个岗位在这段区间里按自己的哈希取一个固定值">发图延迟上限(秒)<input data-field="imageDelayMaxSeconds" type="number" min="0" step="10"></label>
              <label title="消息页同一批里两条补发之间的间隔">补发间隔下限(秒)<input data-field="inboxRecordGapMinSeconds" type="number" min="0" step="10"></label>
              <label title="消息页同一批里两条补发之间的间隔">补发间隔上限(秒)<input data-field="inboxRecordGapMaxSeconds" type="number" min="0" step="10"></label>
              <label title="兜底轮询在基础间隔上下浮动的比例">轮询抖动(%)<input data-field="pollJitterPercent" type="number" min="0" max="90" step="5"></label>
              <label title="连续空转后轮询最多放慢几倍">空转退避倍数<input data-field="pollIdleBackoff" type="number" min="1" max="10" step="1"></label>
              <label title="锚定节奏时长的中位数，长尾会明显更长">节奏中位数(秒)<input data-field="paceMedianSeconds" type="number" min="1" step="5"></label>
              <label title="冷却期内点「开始」会被拒绝，避免二次处罚">熔断冷却(分钟)<input data-field="riskCooldownMinutes" type="number" min="5" step="5"></label>
            </div>
            <label class="za-label">沟通间隔风格</label>
            <select data-field="paceProfile" title="沟通间隔风格">
              <option value="human">拟人长尾（推荐，对数正态，多数 20~30 秒，少数几分钟）</option>
              <option value="custom">自定义（只用上面的最小/最大间隔，等同旧版）</option>
            </select>
            <label class="za-check"><input data-field="riskGuardEnabled" type="checkbox"> 风控熔断（检测到验证码/异常提示就停，并冷却一段时间）</label>
            <p class="za-hint" data-risk-usage>今日额度统计会在刷新面板后更新。</p>
            <p class="za-hint">限额判断只看"沟通成功"和"补发成功"，被筛选掉的岗位不占用额度。单次上限达到后必须手动点「开始」才会继续，刷新页面也不会自动接着跑。</p>
          </section>

          <section class="za-section" data-feature-section="jobFilter">
            <h3>岗位条件筛选</h3>
            <div class="za-grid-2">
              <label>月薪下限(K)<input data-field="jobFilterSalaryMinMonthly" type="number" min="0" step="1" placeholder="0 表示不限"></label>
              <label>日薪下限(元/天)<input data-field="jobFilterSalaryMinDaily" type="number" min="0" step="1" placeholder="0 表示不限"></label>
            </div>
            <p class="za-hint">岗位薪资下限低于该值时跳过；「面议」、时薪和无法识别的薪资默认放行。日薪岗位只和日薪下限比较。</p>

            <label class="za-label">我的学历</label>
            <select data-field="jobFilterDegree">
              <option value="">不限（不按学历筛选）</option>
              <option value="高中">高中</option>
              <option value="中专">中专</option>
              <option value="大专">大专</option>
              <option value="本科">本科</option>
              <option value="硕士">硕士</option>
              <option value="博士">博士</option>
            </select>
            <p class="za-hint">只排除要求高于你学历的岗位；要求「学历不限」的岗位始终通过。</p>

            <label class="za-label">可接受的工作经验（多选，要求「经验不限」的岗位始终通过）</label>
            <div class="za-filter-grid" data-role="jobFilterExperience"></div>

            <label class="za-label">可接受的公司规模（多选）</label>
            <div class="za-filter-grid" data-role="jobFilterScale"></div>

            <label class="za-label">岗位关键词（匹配岗位名、技能标签和 JD，不区分大小写）</label>
            <input data-field="jobKeywordFilterText" type="text" autocomplete="off" spellcheck="false" placeholder="例如：Java，agent，AI应用">
            <select data-field="jobKeywordMatchMode" title="关键词匹配方式">
              <option value="any">命中任一关键词即投</option>
              <option value="all">必须命中全部关键词</option>
            </select>
            <p class="za-hint">多个关键词用中文或英文逗号分隔；留空则不按关键词过滤。</p>

            <label class="za-label">排除关键词（岗位名或技能标签命中就不投）</label>
            <input data-field="jobKeywordExcludeText" type="text" autocomplete="off" spellcheck="false" placeholder="例如：大模型，算法，推理，部署，NLP，计算机视觉">
            <p class="za-hint">只看岗位名称和技能标签，不扫 JD——JD 里一句「熟悉常用算法」会把正常后端岗误杀。用来挡住「JD 里顺便写了 Java，但方向是算法/大模型」的岗位。</p>

            <label class="za-label">关键词匹配范围</label>
            <select data-field="jobKeywordScope" title="关键词匹配范围">
              <option value="title">只看岗位名 + 技能标签（推荐，不扫 JD）</option>
              <option value="all">岗位名 + 技能标签 + JD（宽松，容易误投）</option>
            </select>
            <p class="za-hint">推荐「只看岗位名 + 技能标签」：JD 里出现关键词不算命中，避免算法岗 JD 里写了一句 Java 就被投出去。选宽松模式请务必配好上面的排除词。</p>
          </section>

          <section class="za-section" data-feature-section="companyFilter">
            <h3>公司筛选</h3>
            <div class="za-inline">
              <select data-field="companyFilterMode">
                <option value="exact">全量匹配</option>
                <option value="partial">部分匹配</option>
                <option value="regex">正则匹配</option>
              </select>
              <input data-field="companyFilterValue" type="text" autocomplete="off" spellcheck="false" placeholder="留空则不过滤">
            </div>
          </section>

          <section class="za-section" data-feature-section="companyBlacklist">
            <h3>公司黑名单</h3>
            <div class="za-inline">
              <select data-field="companyBlacklistMode">
                <option value="exact">全量匹配</option>
                <option value="partial">部分匹配</option>
                <option value="regex">正则匹配</option>
              </select>
              <input data-field="companyBlacklistValue" type="text" autocomplete="off" spellcheck="false" placeholder="输入公司黑名单">
              <button type="button" data-action="addCompanyBlacklistRule">添加</button>
            </div>
            <div class="za-multi-dropdown" data-role="companyBlacklistDropdown">
              <button class="za-multi-trigger" type="button" data-action="toggleCompanyBlacklistDropdown" aria-expanded="false">
                <span data-role="companyBlacklistDropdownText">查看已添加黑名单</span>
                <span class="za-multi-arrow">⌄</span>
              </button>
              <div class="za-multi-menu" data-role="companyBlacklistOptionMenu" hidden></div>
            </div>
            <div class="za-inline za-blacklist-actions" data-role="companyBlacklistActions">
              <button type="button" data-action="removeCompanyBlacklistRule">删除选中</button>
              <button type="button" class="za-danger-soft" data-action="clearCompanyBlacklistRules">全部删除</button>
            </div>
            <p class="za-hint">任意黑名单命中都会在沟通前跳过该公司。</p>
          </section>

          <section class="za-section" data-feature-section="bossActive">
            <h3>Boss活跃度筛选</h3>
            <div class="za-selected-area" data-role="bossActiveSelectedList"></div>
            <div class="za-multi-dropdown" data-role="bossActiveDropdown">
              <button class="za-multi-trigger" type="button" data-action="toggleBossActiveDropdown" aria-expanded="false">
                <span data-role="bossActiveDropdownText">选择 Boss 活跃度</span>
                <span class="za-multi-arrow">⌄</span>
              </button>
              <div class="za-multi-menu" data-role="bossActiveOptionMenu" hidden></div>
            </div>
            <div class="za-inline za-boss-active-add">
              <input data-role="bossActiveCustomInput" data-lock-field="bossActiveCustomInput" type="text" autocomplete="off" spellcheck="false" placeholder="添加自定义活跃度">
              <button type="button" data-action="addBossActiveOption">添加</button>
            </div>
            <div class="za-option-chips" data-role="bossActiveCustomList"></div>
            <p class="za-hint">不选择代表不过滤；内置选项固定，自定义选项可删除。</p>
          </section>

          <section class="za-section" data-feature-section="export">
            <h3>数据导出</h3>
            <div class="za-inline">
              <select data-field="exportType">
                <option value="json">JSON</option>
                <option value="xlsx">Excel</option>
              </select>
              <button type="button" data-action="export">导出岗位记录</button>
            </div>
          </section>

          <section class="za-section" data-feature-section="cleanup">
            <h3>数据清理</h3>
            <label class="za-cleanup-time">删除此时间前的记录
              <input data-field="clearBeforeTime" type="datetime-local">
            </label>
            <div class="za-inline">
              <button type="button" data-action="clearRecordsByTime">按时间删除</button>
              <button type="button" class="za-danger-soft" data-action="clearAllRecords">删除所有记录</button>
            </div>
            <p class="za-hint">按时间删除会使用发送时间，未发送记录使用点击或更新时间。</p>
          </section>

          <section class="za-section" data-feature-section="debugLog">
            <h3>调试日志</h3>
            <label class="za-check"><input data-role="debugLogEnabled" type="checkbox"> 记录诊断日志</label>
            <div class="za-inline">
              <button type="button" data-action="exportDebugLogs">导出日志</button>
              <button type="button" class="za-danger-soft" data-action="clearDebugLogs">清除日志</button>
            </div>
            <p class="za-hint" data-role="debugLogStatus">日志 0 条</p>
          </section>

          <section class="za-section za-list-section" data-feature-section="greetedList">
            <h3>已沟通列表</h3>
            <div class="za-list-viewport" data-role="listViewport">
              <div class="za-list-spacer" data-role="listSpacer"></div>
              <div class="za-list-items" data-role="listItems"></div>
            </div>
          </section>

          <footer class="za-footer">
            <button type="button" class="za-primary" data-action="start">启动</button>
            <button type="button" class="za-danger" data-action="stop">停止</button>
          </footer>
        </aside>
      `;

      document.body.appendChild(root);
      runtime.ui = {
        root,
        panel: root.querySelector('.za-panel'),
        toggle: root.querySelector('.za-toggle'),
        status: root.querySelector('[data-role="status"]'),
        featurePanel: root.querySelector('[data-role="featurePanel"]'),
        featureButton: root.querySelector('[data-action="toggleFeaturePanel"]'),
        featureBlockList: root.querySelector('[data-role="featureBlockList"]'),
        fastReplyInput: root.querySelector('[data-field="fastReplyIndex"]'),
        fastReplyTrigger: root.querySelector('[data-action="toggleFastReplyPicker"]'),
        fastReplyTriggerText: root.querySelector('[data-role="fastReplyTriggerText"]'),
        fastReplyPreview: root.querySelector('[data-role="fastReplyPreview"]'),
        fastReplyHint: root.querySelector('[data-role="fastReplyHint"]'),
        fastReplyBackdrop: root.querySelector('[data-role="fastReplyBackdrop"]'),
        fastReplyCount: root.querySelector('[data-role="fastReplyCount"]'),
        fastReplySearch: root.querySelector('[data-role="fastReplySearch"]'),
        fastReplyList: root.querySelector('[data-role="fastReplyList"]'),
        bossActiveDropdown: root.querySelector('[data-role="bossActiveDropdown"]'),
        bossActiveDropdownText: root.querySelector('[data-role="bossActiveDropdownText"]'),
        bossActiveSelectedList: root.querySelector('[data-role="bossActiveSelectedList"]'),
        bossActiveOptionMenu: root.querySelector('[data-role="bossActiveOptionMenu"]'),
        bossActiveCustomInput: root.querySelector('[data-role="bossActiveCustomInput"]'),
        bossActiveCustomList: root.querySelector('[data-role="bossActiveCustomList"]'),
        companyBlacklistDropdown: root.querySelector('[data-role="companyBlacklistDropdown"]'),
        companyBlacklistDropdownText: root.querySelector('[data-role="companyBlacklistDropdownText"]'),
        companyBlacklistOptionMenu: root.querySelector('[data-role="companyBlacklistOptionMenu"]'),
        companyBlacklistRemoveButton: root.querySelector('[data-action="removeCompanyBlacklistRule"]'),
        companyBlacklistClearButton: root.querySelector('[data-action="clearCompanyBlacklistRules"]'),
        companyBlacklistSelectedIds: new Set(),
        jobFilterExperience: root.querySelector('[data-role="jobFilterExperience"]'),
        jobFilterScale: root.querySelector('[data-role="jobFilterScale"]'),
        resumeImageInput: root.querySelector('[data-role="resumeImageInput"]'),
        resumeImageStatus: root.querySelector('[data-role="resumeImageStatus"]'),
        resumeImagePreviewWrap: root.querySelector('[data-role="resumeImagePreviewWrap"]'),
        resumeImagePreview: root.querySelector('[data-role="resumeImagePreview"]'),
        resumeImageResult: root.querySelector('[data-role="resumeImageResult"]'),
        debugLogEnabled: root.querySelector('[data-role="debugLogEnabled"]'),
        debugLogStatus: root.querySelector('[data-role="debugLogStatus"]'),
        listViewport: root.querySelector('[data-role="listViewport"]'),
        listSpacer: root.querySelector('[data-role="listSpacer"]'),
        listItems: root.querySelector('[data-role="listItems"]'),
        greetedRows: [],
        rowHeight: 66,
      };

      this.prepareConfigFields();
      this.renderFeatureBlockControls();
      this.bindEvents();
      this.applyConfigToForm();
      this.renderDebugLogControls();
      this.renderFastReplyOptions();
      this.renderCompanyBlacklistRules();
      this.renderBossActiveFilterOptions();
      this.renderJobFilterOptions();
      this.refreshResumeImageStatus();
      this.setFeaturePanelOpen(config.featurePanelOpen);
      this.setPanelOpen(config.panelOpen);
      this.scheduleConfigReapply();
      this.refreshGreetedList();

      if (!config.fastReplies || !config.fastReplies.length) {
        setTimeout(() => FastReplyService.refresh(false), 500);
      }
    },

    // 给脚本自己的配置控件设置独立字段名，并关闭浏览器自动填充/历史恢复。
    prepareConfigFields() {
      const root = runtime.ui.root;
      root.querySelectorAll('[data-field]').forEach((field) => {
        const key = field.dataset.field;
        if (!CONFIG_FIELD_KEY_SET.has(key)) return;
        field.setAttribute('autocomplete', 'off');
        field.setAttribute('autocorrect', 'off');
        field.setAttribute('autocapitalize', 'off');
        if (field.matches('input, textarea')) field.setAttribute('spellcheck', 'false');
        if (field.matches('input, textarea, select') && !field.name) {
          field.name = `zhipin-auto-${key}`;
        }
      });
    },

    // 渲染经验/规模多选组；选项值直接复用配置里的持久化值。
    renderJobFilterOptions() {
      this.renderJobFilterGroup('jobFilterExperience', JOB_FILTER_EXPERIENCE_OPTIONS, config.jobFilterExperienceValues);
      this.renderJobFilterGroup('jobFilterScale', JOB_FILTER_SCALE_OPTIONS, config.jobFilterScaleValues);
    },

    renderJobFilterGroup(role, options, selectedValues) {
      const container = runtime.ui && runtime.ui[role];
      if (!container) return;

      const selected = new Set(selectedValues || []);
      container.innerHTML = options.map((value) => `
        <label class="za-filter-option">
          <input type="checkbox" data-role="${role}Input" value="${escapeHtml(value)}"${selected.has(value) ? ' checked' : ''}>
          <span>${escapeHtml(value)}</span>
        </label>
      `).join('');
    },

    // 多选框变化后收集当前选中值并写入配置，保证刷新后仍保留。
    updateJobFilterSelection(role) {
      const containerRole = role === 'jobFilterExperienceInput' ? 'jobFilterExperience' : 'jobFilterScale';
      const container = runtime.ui && runtime.ui[containerRole];
      if (!container) return;

      const values = Array.from(container.querySelectorAll('input[type="checkbox"]:checked'))
        .map((input) => input.value);
      saveConfig(role === 'jobFilterExperienceInput'
        ? { jobFilterExperienceValues: values }
        : { jobFilterScaleValues: values });
    },

    // 读取并展示已保存的简历图片；面板挂载和保存图片后都会调用。
    async refreshResumeImageStatus() {
      if (!runtime.ui) return;
      await ResumeImageService.loadAsset();
      this.renderResumeImageStatus(runtime.resumeImageAsset);
    },

    // 根据 assets 记录刷新图片名称、大小和缩略预览。
    renderResumeImageStatus(asset) {
      if (!runtime.ui || !runtime.ui.resumeImageStatus) return;
      const valid = Boolean(asset && asset.dataUrl);
      runtime.ui.resumeImageStatus.textContent = valid
        ? `${asset.name || '简历图片'} · ${formatFileSize(asset.size)}`
        : '未设置';
      if (runtime.ui.resumeImagePreview) {
        if (valid) {
          runtime.ui.resumeImagePreview.src = asset.dataUrl;
        } else {
          runtime.ui.resumeImagePreview.removeAttribute('src');
        }
      }
      if (runtime.ui.resumeImagePreviewWrap) {
        runtime.ui.resumeImagePreviewWrap.hidden = !valid;
      }
    },

    // 在面板上保留最近一次图片发送结果，失败时用户不用开调试模式也能看到原因。
    renderResumeImageResult(ok, message) {
      const element = runtime.ui && runtime.ui.resumeImageResult;
      if (!element) return;
      element.hidden = false;
      element.dataset.state = ok ? 'ok' : 'warn';
      element.textContent = `上次图片发送：${ok ? '成功' : '未发送'}${message ? `（${message}）` : ''}`;
    },

    // 处理用户选择简历图片：读成 dataURL 存入 IndexedDB，并自动开启发送开关。
    async handleResumeImageSelection(event) {
      const input = event && event.target;
      const file = input && input.files && input.files[0];
      if (input) input.value = '';
      if (!file) return;

      const looksLikeImage = /^image\//.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name);
      if (!looksLikeImage) {
        this.setStatus('请选择 PNG/JPG/WEBP/GIF 图片', 'warn');
        return;
      }
      if (file.size > RESUME_IMAGE_MAX_BYTES) {
        this.setStatus('图片超过 5MB，请压缩后再选择', 'warn');
        return;
      }

      try {
        const dataUrl = await readFileAsDataUrl(file);
        const asset = {
          id: RESUME_IMAGE_ASSET_ID,
          name: normalizeImageFileName(file.name, file.type),
          type: file.type || 'image/png',
          size: file.size,
          dataUrl,
          updatedAt: nowIso(),
        };
        await Database.open();
        await Database.put('assets', asset);
        runtime.resumeImageAsset = asset;
        this.renderResumeImageStatus(asset);
        saveConfig({ resumeImageEnabled: true });
        const checkbox = runtime.ui.root.querySelector('[data-field="resumeImageEnabled"]');
        if (checkbox) checkbox.checked = true;
        this.setStatus('简历图片已保存，后续打招呼会自动发送', 'ok');
      } catch (error) {
        this.setStatus(`图片保存失败：${error.message || error}`, 'warn');
      }
    },

    // 清除本地保存的简历图片，避免误发旧简历。
    async clearResumeImage() {
      try {
        await Database.open();
        await Database.remove('assets', RESUME_IMAGE_ASSET_ID);
      } catch (_) {}
      runtime.resumeImageAsset = null;
      this.renderResumeImageStatus(null);
      this.setStatus('已清除简历图片', 'info');
    },

    // 面板“试发”按钮：在聊天页验证图片和追加文本能否正常发送。
    async testResumeImage() {
      if (!isChatPage()) {
        this.setStatus('请先进入聊天页再试发', 'warn');
        return;
      }
      this.setStatus('正在试发简历图片...', 'info');
      try {
        const followUpSent = await ResumeImageService.sendToCurrentChat();
        this.setStatus(followUpSent ? '试发完成：图片和追加文本已发送' : '试发完成：图片已发送', 'ok');
      } catch (error) {
        if (error && error.zhipinAutoPause) {
          this.setStatus(error.message || '平台限制，已暂停', 'warn');
          return;
        }
        this.setStatus(`试发失败：${error.message || error}`, 'warn');
      }
    },

    // 部分浏览器会在 DOM 插入后异步恢复旧表单值；用户未触碰前用配置值覆盖回去。
    scheduleConfigReapply() {
      [0, 120, 600].forEach((delay) => {
        setTimeout(() => {
          if (!runtime.ui || runtime.configFormTouched) return;
          this.applyConfigToForm();
          this.renderFastReplyOptions();
        }, delay);
      });
    },

    // 绑定面板按钮和表单事件；按钮只分发到对应 Service/Automation。
    bindEvents() {
      const root = runtime.ui.root;

      ['pointerdown', 'keydown', 'paste', 'drop'].forEach((eventName) => {
        root.addEventListener(eventName, (event) => this.noteConfigFieldInteraction(event), true);
      });

      root.addEventListener('click', (event) => {
        const eventTarget = event.target && event.target.nodeType === 1
          ? event.target
          : event.target && event.target.parentElement;

        if (eventTarget && eventTarget.dataset && eventTarget.dataset.role === 'fastReplyBackdrop') {
          this.setFastReplyPickerOpen(false);
          return;
        }

        const target = eventTarget && eventTarget.closest('[data-action], .za-toggle');
        if (!target) return;

        const action = target.dataset.action || 'toggle';
        if (action === 'toggleFeaturePanel') {
          this.setFastReplyPickerOpen(false);
          this.setBossActiveDropdownOpen(false);
          this.setCompanyBlacklistDropdownOpen(false);
          this.setFeaturePanelOpen(!this.isFeaturePanelOpen());
          return;
        }
        if (action === 'closeFeaturePanel') {
          this.setFeaturePanelOpen(false);
          return;
        }
        if (action === 'toggleFeatureBlock') {
          this.toggleFeatureBlock(target.dataset.featureId);
          return;
        }
        if (action === 'toggleFastReplyPicker') {
          this.setFeaturePanelOpen(false);
          this.setBossActiveDropdownOpen(false);
          this.setCompanyBlacklistDropdownOpen(false);
          this.setFastReplyPickerOpen(!this.isFastReplyPickerOpen());
          return;
        }
        if (action === 'closeFastReplyPicker') {
          this.setFastReplyPickerOpen(false);
          return;
        }
        if (action === 'selectFastReply') {
          this.selectFastReply(target.dataset.index);
          return;
        }
        if (action === 'clearFastReplySearch') {
          this.setFastReplySearch('');
          return;
        }
        if (action === 'chooseResumeImage') {
          if (runtime.ui.resumeImageInput) runtime.ui.resumeImageInput.click();
          return;
        }
        if (action === 'clearResumeImage') {
          this.clearResumeImage();
          return;
        }
        if (action === 'testResumeImage') {
          this.testResumeImage();
          return;
        }
        if (action === 'toggleBossActiveDropdown') {
          this.setFeaturePanelOpen(false);
          this.setFastReplyPickerOpen(false);
          this.setCompanyBlacklistDropdownOpen(false);
          this.setBossActiveDropdownOpen(!this.isBossActiveDropdownOpen());
          return;
        }
        if (action === 'toggleCompanyBlacklistDropdown') {
          this.setFeaturePanelOpen(false);
          this.setFastReplyPickerOpen(false);
          this.setBossActiveDropdownOpen(false);
          this.setCompanyBlacklistDropdownOpen(!this.isCompanyBlacklistDropdownOpen());
          return;
        }
        if (action !== 'stop') this.unlockStatus();
        if (action === 'toggle') this.setPanelOpen(!config.panelOpen);
        if (action === 'refreshFastReplies') FastReplyService.refresh(true);
        if (action === 'start') Automation.start();
        if (action === 'stop') Automation.stop('已停止', { manual: true });
        if (action === 'export') Exporter.exportRecords();
        if (action === 'exportDebugLogs') DebugLogService.exportLogs();
        if (action === 'clearRecordsByTime') RecordCleaner.clearByTime();
        if (action === 'clearAllRecords') RecordCleaner.clearAll();
        if (action === 'clearDebugLogs') DebugLogService.clearLogs();
        if (action === 'addCompanyBlacklistRule') this.addCompanyBlacklistRule();
        if (action === 'removeCompanyBlacklistRule') this.removeCompanyBlacklistRule(target.dataset.id);
        if (action === 'clearCompanyBlacklistRules') this.clearCompanyBlacklistRules();
        if (action === 'addBossActiveOption') this.addBossActiveCustomOption();
        if (action === 'deleteBossActiveOption') this.deleteBossActiveCustomOption(target.dataset.value);
        if (action === 'removeBossActiveSelection') this.removeBossActiveSelection(target.dataset.value);
        if (action !== 'toggleBossActiveDropdown' && !target.closest('[data-role="bossActiveDropdown"]')) {
          this.setBossActiveDropdownOpen(false);
        }
        if (
          action !== 'toggleCompanyBlacklistDropdown' &&
          !target.closest('[data-role="companyBlacklistDropdown"]') &&
          !target.closest('[data-role="companyBlacklistActions"]')
        ) {
          this.setCompanyBlacklistDropdownOpen(false);
        }
      });

      root.addEventListener('input', (event) => {
        if (event.target && event.target.dataset && event.target.dataset.role === 'fastReplySearch') {
          this.renderFastReplyPickerList();
          return;
        }
        if (this.shouldIgnoreConfigFieldEvent(event)) return;
        this.noteCompanyFilterEdit(event);
        this.saveFormToConfig({ event });
      });
      root.addEventListener('change', (event) => {
        if (event.target && event.target.dataset && event.target.dataset.role === 'resumeImageInput') {
          this.handleResumeImageSelection(event);
          return;
        }
        const changeRole = event.target && event.target.dataset && event.target.dataset.role;
        if (changeRole === 'jobFilterExperienceInput' || changeRole === 'jobFilterScaleInput') {
          this.updateJobFilterSelection(changeRole);
          return;
        }
        if (event.target && event.target.dataset && event.target.dataset.role === 'debugLogEnabled') {
          DebugLogService.setEnabled(event.target.checked);
          return;
        }
        if (this.shouldIgnoreConfigFieldEvent(event)) return;
        this.noteCompanyFilterEdit(event);
        if (event.target && event.target.dataset && event.target.dataset.role === 'companyBlacklistRuleOption') {
          this.setCompanyBlacklistRuleSelected(event.target.value, event.target.checked, true);
          return;
        }
        if (event.target && event.target.dataset && event.target.dataset.role === 'bossActiveOption') {
          this.setBossActiveOptionSelected(event.target.value, event.target.checked, true);
          return;
        }
        this.saveFormToConfig({ event });
        this.applyModeVisibility();
      });

      root.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && this.isFeaturePanelOpen()) {
          event.preventDefault();
          event.stopPropagation();
          this.setFeaturePanelOpen(false);
          return;
        }
        if (event.key === 'Escape' && this.isFastReplyPickerOpen()) {
          event.preventDefault();
          event.stopPropagation();
          this.setFastReplyPickerOpen(false);
          return;
        }
        if (event.key === 'Escape' && this.isCompanyBlacklistDropdownOpen()) {
          event.preventDefault();
          event.stopPropagation();
          this.setCompanyBlacklistDropdownOpen(false);
          return;
        }
        if (event.key === 'Escape' && this.isBossActiveDropdownOpen()) {
          event.preventDefault();
          event.stopPropagation();
          this.setBossActiveDropdownOpen(false);
          return;
        }

        if (event.key === 'Enter' && event.target && event.target.dataset && event.target.dataset.role === 'fastReplySearch') {
          const firstOption = runtime.ui.fastReplyList && runtime.ui.fastReplyList.querySelector('[data-action="selectFastReply"]');
          if (firstOption) {
            event.preventDefault();
            this.selectFastReply(firstOption.dataset.index);
          }
          return;
        }

        if (event.key !== 'Enter') return;
        if (event.target && event.target.dataset && event.target.dataset.field === 'companyBlacklistValue') {
          event.preventDefault();
          this.addCompanyBlacklistRule();
          return;
        }
        if (!event.target || !event.target.dataset || event.target.dataset.role !== 'bossActiveCustomInput') return;
        event.preventDefault();
        this.addBossActiveCustomOption();
      });

      runtime.ui.listViewport.addEventListener('scroll', () => this.renderVirtualList());

      pageWindow.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        if (this.isFeaturePanelOpen()) {
          this.setFeaturePanelOpen(false);
          return;
        }
        if (this.isFastReplyPickerOpen()) {
          this.setFastReplyPickerOpen(false);
          return;
        }
        if (this.isCompanyBlacklistDropdownOpen()) {
          this.setCompanyBlacklistDropdownOpen(false);
          return;
        }
        if (this.isBossActiveDropdownOpen()) {
          this.setBossActiveDropdownOpen(false);
          return;
        }
        Automation.stop('已停止', { manual: true });
      });

      pageWindow.addEventListener('click', (event) => {
        if (!runtime.ui || !runtime.ui.root || this.isEventFromUiRoot(event)) return;
        this.setFeaturePanelOpen(false);
        this.setFastReplyPickerOpen(false);
        this.setCompanyBlacklistDropdownOpen(false);
        this.setBossActiveDropdownOpen(false);
      });
    },

    // 记录用户真实触碰过配置控件，用于区分浏览器自动填充事件。
    noteConfigFieldInteraction(event) {
      const field = this.getConfigFieldFromTarget(event && event.target);
      if (!field) return;
      field.dataset.userTouched = 'true';
      runtime.configFormTouched = true;
    },

    // 拦截浏览器自动恢复的旧表单值，避免覆盖 localStorage 中的真实配置。
    shouldIgnoreConfigFieldEvent(event) {
      const field = this.getConfigFieldFromTarget(event && event.target);
      if (!field) return false;

      const key = field.dataset.field;
      if (!CONFIG_FIELD_KEY_SET.has(key)) return true;

      const hasUserSignal = field.dataset.userTouched === 'true' || document.activeElement === field || event.isTrusted === false;
      if (hasUserSignal) return false;

      this.restoreConfigFieldValue(field);
      logDebugEvent('ignored_config_autofill_event', {
        field: key,
        value: summarizeLongText(this.readConfigFieldValue(field)),
      }, 'warn');
      return true;
    },

    // 从任意事件目标向上查找脚本配置字段，并排除面板外元素。
    getConfigFieldFromTarget(target) {
      const root = runtime.ui && runtime.ui.root;
      if (!root || !target || !target.closest) return null;
      const field = target.closest('[data-field]');
      return field && root.contains(field) ? field : null;
    },

    // 判断事件是否起源于脚本 UI。composedPath 可覆盖点击后 DOM 被重绘移除的场景。
    isEventFromUiRoot(event) {
      const root = runtime.ui && runtime.ui.root;
      if (!root || !event) return false;
      const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
      if (path && path.includes(root)) return true;
      return Boolean(event.target && root.contains(event.target));
    },

    // 判断事件目标是否是问候模式/文本来源的单选项。
    isModeInput(target) {
      return Boolean(target && target.matches && target.matches('input[name="za-greeting-mode"], input[name="za-text-source"]'));
    },

    // 读取配置字段的 JS 值，统一处理 checkbox 和 number。
    readConfigFieldValue(field) {
      if (!field) return '';
      if (field.type === 'checkbox') return Boolean(field.checked);
      if (field.type === 'number') return Number(field.value || 0);
      return field.value;
    },

    // 将配置值写回表单字段，避免各处重复处理 checkbox/空值。
    setConfigFieldValue(field, value) {
      if (!field) return;
      if (field.type === 'checkbox') {
        field.checked = Boolean(value);
      } else {
        field.value = value == null ? '' : value;
      }
    },

    // 自动填充事件被忽略时，把字段恢复到当前配置值。
    restoreConfigFieldValue(field) {
      const key = field && field.dataset && field.dataset.field;
      if (!CONFIG_FIELD_KEY_SET.has(key)) return;
      this.setConfigFieldValue(field, config[key]);
    },

    // 判断板块管理选择区是否展开。
    isFeaturePanelOpen() {
      return Boolean(runtime.ui && runtime.ui.featurePanel && !runtime.ui.featurePanel.hidden);
    },

    // 展开/收起板块管理选择区；展开状态持久化，方便刷新后保持用户的工作上下文。
    setFeaturePanelOpen(open) {
      if (!runtime.ui || !runtime.ui.featurePanel) return;
      saveConfig({ featurePanelOpen: Boolean(open) });
      runtime.ui.featurePanel.hidden = !config.featurePanelOpen;
      runtime.ui.root.classList.toggle('za-feature-open', config.featurePanelOpen);
      if (runtime.ui.featureButton) {
        runtime.ui.featureButton.setAttribute('aria-expanded', config.featurePanelOpen ? 'true' : 'false');
      }
    },

    // 根据板块元数据渲染开关按钮；新增板块只需要补 FEATURE_BLOCK_DEFINITIONS。
    renderFeatureBlockControls() {
      if (!runtime.ui || !runtime.ui.featureBlockList) return;

      const blocks = normalizeFeatureBlocks(config.featureBlocks);
      runtime.ui.featureBlockList.innerHTML = FEATURE_BLOCK_DEFINITIONS.map((item) => {
        const enabled = blocks[item.id];
        const enabledClass = enabled ? ' za-enabled' : '';
        const readonlyClass = item.readonly ? ' za-readonly' : '';
        const stateText = item.readonly ? '固定' : enabled ? '开启' : '关闭';
        const disabled = item.readonly ? ' disabled' : '';
        const title = item.readonly
          ? `${item.title}固定开启`
          : `${enabled ? '关闭' : '开启'}${item.title}`;
        return `
          <button type="button" class="za-feature-switch${enabledClass}${readonlyClass}" data-action="toggleFeatureBlock" data-feature-id="${escapeHtml(item.id)}" aria-pressed="${enabled ? 'true' : 'false'}" title="${escapeHtml(title)}"${disabled}>
            <span>${escapeHtml(item.title)}</span>
            <span class="za-feature-state">${escapeHtml(stateText)}</span>
          </button>
        `;
      }).join('');
    },

    // 切换单个板块的显示状态，只读板块不允许关闭。
    toggleFeatureBlock(featureId) {
      const id = normalizeText(featureId);
      if (!FEATURE_BLOCK_ID_SET.has(id)) return;

      const definition = FEATURE_BLOCK_DEFINITIONS.find((item) => item.id === id);
      if (!definition || definition.readonly) return;

      const nextBlocks = normalizeFeatureBlocks(config.featureBlocks);
      nextBlocks[id] = !nextBlocks[id];
      saveConfig({ featureBlocks: nextBlocks });
      this.renderFeatureBlockControls();
      this.applyFeatureBlockVisibility();
    },

    // 把板块管理开关应用到实际 section；隐藏只影响面板展示，不清空已有配置。
    applyFeatureBlockVisibility() {
      if (!runtime.ui || !runtime.ui.root) return;

      const blocks = normalizeFeatureBlocks(config.featureBlocks);
      runtime.ui.root.querySelectorAll('[data-feature-section]').forEach((section) => {
        const id = section.dataset.featureSection;
        section.hidden = !blocks[id];
      });

      if (!blocks.companyBlacklist) this.setCompanyBlacklistDropdownOpen(false);
      if (!blocks.bossActive) this.setBossActiveDropdownOpen(false);
    },

    // 展开/收起面板并持久化到配置。
    setPanelOpen(open) {
      if (!open) {
        this.setFeaturePanelOpen(false);
        this.setFastReplyPickerOpen(false);
      }
      saveConfig({ panelOpen: Boolean(open) });
      runtime.ui.root.classList.toggle('za-open', config.panelOpen);
    },

    // 将配置写回表单控件，页面刷新或首次挂载时调用。
    applyConfigToForm() {
      const root = runtime.ui.root;
      this.clearAutoSyncedCompanyFilter();

      root.querySelectorAll('input[name="za-greeting-mode"]').forEach((input) => {
        input.checked = input.value === config.greetingMode;
      });
      root.querySelectorAll('input[name="za-text-source"]').forEach((input) => {
        input.checked = input.value === config.textSource;
      });

      for (const field of root.querySelectorAll('[data-field]')) {
        const key = field.dataset.field;
        if (key === 'fastReplyIndex') continue;
        this.setConfigFieldValue(field, config[key]);
      }

      this.applyModeVisibility();
      this.renderFeatureBlockControls();
      this.applyFeatureBlockVisibility();
      this.renderDebugLogControls();
      this.renderCompanyBlacklistRules();
      this.renderBossActiveFilterOptions();
      this.renderJobFilterOptions();
      renderRiskUsage();
    },

    // 调试日志不属于运行配置，单独同步本地开关和日志条数。
    renderDebugLogControls() {
      if (!runtime.ui) return;
      if (runtime.ui.debugLogEnabled) {
        runtime.ui.debugLogEnabled.checked = isDebugEnabled();
      }
      if (runtime.ui.debugLogStatus) {
        const count = loadStoredDebugEvents().length;
        runtime.ui.debugLogStatus.textContent = `日志 ${count} 条`;
      }
    },

    // 从表单读取配置并保存；运行中会跳过被锁定的字段。
    saveFormToConfig(options) {
      const root = runtime.ui.root;
      const next = {};
      const eventTarget = options && options.event && options.event.target;
      const eventField = this.getConfigFieldFromTarget(eventTarget);
      const selectedMode = root.querySelector('input[name="za-greeting-mode"]:checked');
      if (selectedMode) next.greetingMode = selectedMode.value;
      const selectedTextSource = root.querySelector('input[name="za-text-source"]:checked');
      if (selectedTextSource) next.textSource = selectedTextSource.value;

      if (eventTarget && !eventField && !this.isModeInput(eventTarget)) {
        return;
      }

      if (eventField) {
        const key = eventField.dataset.field;
        if (!CONFIG_FIELD_KEY_SET.has(key)) return;
        if (key === 'companyFilterValue' && !this.shouldSaveCompanyFilterValue(eventField, eventTarget)) {
          delete next.companyFilterValue;
        } else {
          next[key] = this.readConfigFieldValue(eventField);
        }
      } else if (!eventTarget) {
        // 无事件来源时只刷新模式开关，不把浏览器可能恢复的隐藏字段值写回配置。
        const changedKeys = Object.keys(next).filter((key) => next[key] !== config[key]);
        if (!changedKeys.length) return;
      }

      if (Object.prototype.hasOwnProperty.call(next, 'fastReplyIndex')) {
        next.fastReplyIndex = Number(next.fastReplyIndex || 0);
      }
      saveConfig(next);
    },

    // 标记公司过滤输入框是否被用户手动编辑，避免被搜索词自动覆盖。
    noteCompanyFilterEdit(event) {
      const target = event && event.target;
      if (target && target.dataset && target.dataset.field === 'companyFilterValue') {
        runtime.companyFilterEdited = true;
        target.dataset.userEdited = 'true';
      }
    },

    // 判断公司过滤值是否应该写入配置，区分自动同步和用户输入。
    shouldSaveCompanyFilterValue(field, eventTarget) {
      if (!field) return false;
      if (runtime.companyFilterEdited || field.dataset.userEdited === 'true') return true;
      if (eventTarget === field) return true;
      return normalizeText(field.value) !== normalizeText(getCurrentSearchQuery());
    },

    // 用户切换过滤模式时，如果过滤值只是自动同步的搜索词，则清空。
    clearAutoSyncedCompanyFilter() {
      const query = normalizeText(getCurrentSearchQuery());
      if (!query || !config.companyFilterValue) return;
      if (normalizeText(config.companyFilterValue) !== query) return;

      saveConfig({ companyFilterValue: '' });
    },

    // 根据问候语模式/自定义文本来源，显示或隐藏对应配置块。
    applyModeVisibility() {
      const root = runtime.ui.root;
      root.querySelectorAll('[data-mode-block]').forEach((block) => {
        block.hidden = block.dataset.modeBlock !== config.greetingMode;
      });

      root.querySelectorAll('[data-text-source-block]').forEach((block) => {
        block.hidden = block.dataset.textSourceBlock !== config.textSource;
      });
      if (config.greetingMode !== 'fastReply') this.setFastReplyPickerOpen(false);
    },

    // 渲染常用语选择入口和预览；弹层列表用普通 DOM 承载长文本，避免原生 select 撑宽面板。
    renderFastReplyOptions() {
      if (!runtime.ui) return;

      const replies = config.fastReplies || [];
      const selectedIndex = this.getSafeFastReplyIndex(replies);
      const selected = replies[selectedIndex];
      const selectedText = replies.length
        ? normalizeMessageText((selected && selected.text) || `常用语 ${selectedIndex + 1}`)
        : APP.defaultGreetingText;

      if (runtime.ui.fastReplyInput) {
        runtime.ui.fastReplyInput.value = String(selectedIndex);
      }
      if (runtime.ui.fastReplyTriggerText) {
        runtime.ui.fastReplyTriggerText.textContent = replies.length
          ? `已选 常用语 ${selectedIndex + 1}`
          : '未获取常用语';
      }
      if (runtime.ui.fastReplyTrigger) {
        const running = runtime.ui.root.classList.contains('za-running');
        runtime.ui.fastReplyTrigger.disabled = running || !replies.length;
        runtime.ui.fastReplyTrigger.setAttribute('aria-expanded', this.isFastReplyPickerOpen() ? 'true' : 'false');
      }
      if (runtime.ui.fastReplyPreview) {
        runtime.ui.fastReplyPreview.textContent = selectedText;
        runtime.ui.fastReplyPreview.dataset.empty = replies.length ? 'false' : 'true';
      }

      runtime.ui.fastReplyHint.textContent = replies.length
        ? `已获取 ${replies.length} 条常用语；发送时会把所选文本直接注入聊天框。`
        : '获取常用语失败或未刷新时，会把默认问候语直接注入聊天框。';
      this.renderFastReplyPickerList();
    },

    // 计算常用语安全索引，防止刷新后缓存数量变化造成越界。
    getSafeFastReplyIndex(replies) {
      const total = Array.isArray(replies) ? replies.length : 0;
      if (!total) return 0;

      const index = Number(config.fastReplyIndex || 0);
      if (!Number.isFinite(index)) return 0;
      return Math.min(Math.max(Math.floor(index), 0), total - 1);
    },

    // 渲染常用语弹层列表，并按搜索词过滤候选项。
    renderFastReplyPickerList() {
      if (!runtime.ui || !runtime.ui.fastReplyList) return;

      const replies = config.fastReplies || [];
      const selectedIndex = this.getSafeFastReplyIndex(replies);
      const keyword = normalizeText(runtime.ui.fastReplySearch && runtime.ui.fastReplySearch.value).toLowerCase();
      const matchedReplies = replies
        .map((item, index) => ({
          index,
          text: normalizeMessageText((item && item.text) || `常用语 ${index + 1}`),
        }))
        .filter((item) => !keyword || item.text.toLowerCase().includes(keyword));

      if (runtime.ui.fastReplyCount) {
        runtime.ui.fastReplyCount.textContent = keyword
          ? `${matchedReplies.length}/${replies.length} 条`
          : `${replies.length} 条`;
      }

      runtime.ui.fastReplyList.innerHTML = matchedReplies.length
        ? matchedReplies.map((item) => {
            const selectedClass = item.index === selectedIndex ? ' za-selected' : '';
            const selectedLabel = item.index === selectedIndex ? '<span class="za-fast-reply-selected-mark">当前选中</span>' : '';
            return `
              <button type="button" class="za-fast-reply-option${selectedClass}" data-action="selectFastReply" data-index="${item.index}" aria-pressed="${item.index === selectedIndex ? 'true' : 'false'}">
                <span class="za-fast-reply-option-meta">常用语 ${item.index + 1}${selectedLabel}</span>
                <span class="za-fast-reply-option-text">${escapeHtml(item.text)}</span>
              </button>
            `;
          }).join('')
        : `<div class="za-fast-reply-empty">${replies.length ? '没有匹配的常用语' : '暂无常用语，请先刷新'}</div>`;
    },

    // 判断常用语选择弹层是否打开。
    isFastReplyPickerOpen() {
      return Boolean(runtime.ui && runtime.ui.fastReplyBackdrop && !runtime.ui.fastReplyBackdrop.hidden);
    },

    // 打开/关闭常用语选择弹层，并在关闭时清空搜索框。
    setFastReplyPickerOpen(open) {
      if (!runtime.ui || !runtime.ui.fastReplyBackdrop) return;

      const replies = config.fastReplies || [];
      const trigger = runtime.ui.fastReplyTrigger;
      const shouldOpen = Boolean(open && replies.length && !(trigger && trigger.disabled));
      runtime.ui.fastReplyBackdrop.hidden = !shouldOpen;
      runtime.ui.root.classList.toggle('za-fast-reply-open', shouldOpen);
      if (trigger) trigger.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');

      if (shouldOpen) {
        this.renderFastReplyPickerList();
        setTimeout(() => {
          if (this.isFastReplyPickerOpen() && runtime.ui.fastReplySearch) runtime.ui.fastReplySearch.focus();
        }, 0);
        return;
      }

      if (runtime.ui.fastReplySearch && runtime.ui.fastReplySearch.value) {
        runtime.ui.fastReplySearch.value = '';
        this.renderFastReplyPickerList();
      }
    },

    // 更新常用语搜索词并重新渲染弹层列表。
    setFastReplySearch(value) {
      if (!runtime.ui || !runtime.ui.fastReplySearch) return;
      runtime.ui.fastReplySearch.value = value || '';
      this.renderFastReplyPickerList();
      runtime.ui.fastReplySearch.focus();
    },

    // 选择某条常用语并持久化索引。
    selectFastReply(index) {
      const replies = config.fastReplies || [];
      const nextIndex = Number(index);
      if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= replies.length) return;

      saveConfig({ fastReplyIndex: nextIndex });
      this.renderFastReplyOptions();
      this.setFastReplyPickerOpen(false);
    },

    // 渲染公司黑名单下拉多选，每条规则展示匹配模式，便于区分全量/部分/正则。
    renderCompanyBlacklistRules() {
      if (!runtime.ui || !runtime.ui.companyBlacklistOptionMenu) return;

      const rules = normalizeCompanyBlacklistRules(config.companyBlacklistRules);
      const selectedIds = this.getCompanyBlacklistSelectedIds(rules);
      const running = runtime.ui.root.classList.contains('za-running');
      runtime.ui.companyBlacklistOptionMenu.innerHTML = rules.length
        ? rules.map((rule) => {
            const checked = selectedIds.has(rule.id) ? ' checked' : '';
            const disabled = running ? ' disabled' : '';
            return `
              <div class="za-multi-option za-blacklist-option">
                <label class="za-blacklist-option-label">
                  <input data-role="companyBlacklistRuleOption" type="checkbox" value="${escapeHtml(rule.id)}"${checked}${disabled}>
                  <span title="${escapeHtml(rule.value)}">[${escapeHtml(getCompanyMatchModeLabel(rule.mode))}] ${escapeHtml(rule.value)}</span>
                </label>
                <button class="za-blacklist-delete" type="button" data-action="removeCompanyBlacklistRule" data-id="${escapeHtml(rule.id)}" title="删除该黑名单"${disabled}>×</button>
              </div>
            `;
          }).join('')
        : '<div class="za-empty-text">暂无公司黑名单</div>';

      if (runtime.ui.companyBlacklistDropdownText) {
        runtime.ui.companyBlacklistDropdownText.textContent = rules.length
          ? selectedIds.size
            ? `已选 ${selectedIds.size}/${rules.length} 条`
            : `已添加 ${rules.length} 条`
          : '暂无公司黑名单';
      }

      const trigger = runtime.ui.companyBlacklistDropdown &&
        runtime.ui.companyBlacklistDropdown.querySelector('[data-action="toggleCompanyBlacklistDropdown"]');
      if (trigger) {
        trigger.disabled = running || !rules.length;
        trigger.setAttribute('aria-expanded', this.isCompanyBlacklistDropdownOpen() ? 'true' : 'false');
      }
      runtime.ui.companyBlacklistOptionMenu.querySelectorAll('input[data-role="companyBlacklistRuleOption"]').forEach((input) => {
        input.disabled = running;
      });
      if (runtime.ui.companyBlacklistRemoveButton) {
        runtime.ui.companyBlacklistRemoveButton.disabled = running || !selectedIds.size;
      }
      if (runtime.ui.companyBlacklistClearButton) {
        runtime.ui.companyBlacklistClearButton.disabled = running || !rules.length;
      }
      if (!rules.length) this.setCompanyBlacklistDropdownOpen(false);
    },

    // 获取当前用于删除的黑名单勾选项，并清掉已不存在的规则 ID。
    getCompanyBlacklistSelectedIds(rules) {
      const availableIds = new Set((rules || normalizeCompanyBlacklistRules(config.companyBlacklistRules)).map((rule) => rule.id));
      const selectedIds = runtime.ui.companyBlacklistSelectedIds instanceof Set
        ? runtime.ui.companyBlacklistSelectedIds
        : new Set();
      Array.from(selectedIds).forEach((id) => {
        if (!availableIds.has(id)) selectedIds.delete(id);
      });
      runtime.ui.companyBlacklistSelectedIds = selectedIds;
      return selectedIds;
    },

    // 判断公司黑名单下拉是否打开。
    isCompanyBlacklistDropdownOpen() {
      return Boolean(runtime.ui && runtime.ui.companyBlacklistOptionMenu && !runtime.ui.companyBlacklistOptionMenu.hidden);
    },

    // 打开/关闭公司黑名单下拉，并同步 aria 状态。
    setCompanyBlacklistDropdownOpen(open) {
      if (!runtime.ui || !runtime.ui.companyBlacklistOptionMenu || !runtime.ui.companyBlacklistDropdown) return;
      const trigger = runtime.ui.companyBlacklistDropdown.querySelector('[data-action="toggleCompanyBlacklistDropdown"]');
      const rules = normalizeCompanyBlacklistRules(config.companyBlacklistRules);
      const shouldOpen = Boolean(open && rules.length && !(trigger && trigger.disabled));
      runtime.ui.companyBlacklistOptionMenu.hidden = !shouldOpen;
      runtime.ui.companyBlacklistDropdown.classList.toggle('za-open', shouldOpen);
      if (trigger) trigger.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    },

    // 勾选或取消某个黑名单规则，仅影响“删除选中”的临时选择状态。
    setCompanyBlacklistRuleSelected(id, selected, keepDropdownOpen) {
      const key = normalizeText(id);
      if (!key || !runtime.ui) return;

      const selectedIds = this.getCompanyBlacklistSelectedIds();
      if (selected) {
        selectedIds.add(key);
      } else {
        selectedIds.delete(key);
      }
      this.renderCompanyBlacklistRules();
      this.setCompanyBlacklistDropdownOpen(Boolean(keepDropdownOpen));
    },

    // 添加公司黑名单规则，保存前校验正则并按“模式+文本”去重。
    addCompanyBlacklistRule() {
      const root = runtime.ui && runtime.ui.root;
      if (!root) return;

      const modeField = root.querySelector('[data-field="companyBlacklistMode"]');
      const valueField = root.querySelector('[data-field="companyBlacklistValue"]');
      const mode = getCompanyMatchMode(modeField && modeField.value);
      const value = normalizeText(valueField && valueField.value);
      if (!value) {
        UI.setStatus('请输入公司黑名单文本', 'warn');
        return;
      }
      if (mode === 'regex') {
        try {
          new RegExp(value);
        } catch (error) {
          UI.setStatus(`公司黑名单正则无效：${error.message}`, 'error');
          return;
        }
      }

      const rules = normalizeCompanyBlacklistRules(config.companyBlacklistRules);
      const exists = rules.some((rule) => rule.mode === mode && rule.value === value);
      if (exists) {
        UI.setStatus('该公司黑名单已存在', 'warn');
        if (valueField) valueField.value = '';
        saveConfig({ companyBlacklistMode: mode, companyBlacklistValue: '' });
        return;
      }

      const key = `${mode}:${value}`;
      const nextRule = {
        id: `black_${hashString(`${key}:${Date.now()}`)}`,
        mode,
        value,
      };
      saveConfig({
        companyBlacklistMode: mode,
        companyBlacklistValue: '',
        companyBlacklistRules: rules.concat(nextRule),
      });
      if (valueField) valueField.value = '';
      this.renderCompanyBlacklistRules();
      UI.setStatus(`已添加公司黑名单：${getCompanyMatchModeLabel(mode)} / ${value}`, 'ok');
    },

    // 删除当前勾选的公司黑名单规则，支持一次删除多条。
    removeCompanyBlacklistRule(id) {
      const rules = normalizeCompanyBlacklistRules(config.companyBlacklistRules);
      const selectedIds = id
        ? new Set([normalizeText(id)].filter(Boolean))
        : new Set(this.getCompanyBlacklistSelectedIds(rules));
      if (!selectedIds.size) {
        UI.setStatus('请选择要移除的公司黑名单', 'warn');
        return;
      }

      const nextRules = rules.filter((rule) => !selectedIds.has(rule.id));
      if (nextRules.length === rules.length) return;

      if (id) {
        this.getCompanyBlacklistSelectedIds(rules).delete(normalizeText(id));
      } else {
        runtime.ui.companyBlacklistSelectedIds = new Set();
      }
      saveConfig({ companyBlacklistRules: nextRules });
      this.renderCompanyBlacklistRules();
      this.setCompanyBlacklistDropdownOpen(Boolean(nextRules.length));
      UI.setStatus(`已删除 ${rules.length - nextRules.length} 条公司黑名单`, 'ok');
    },

    // 删除全部公司黑名单规则。
    async clearCompanyBlacklistRules() {
      const rules = normalizeCompanyBlacklistRules(config.companyBlacklistRules);
      if (!rules.length) {
        UI.setStatus('暂无公司黑名单可删除', 'warn');
        return;
      }

      let confirmed = false;
      try {
        confirmed = await askConfirm(`确定删除全部 ${rules.length} 条公司黑名单吗？`);
      } catch (error) {
        UI.setStatus(error.message || '无法打开确认弹窗', 'error');
        return;
      }
      if (!confirmed) return;

      runtime.ui.companyBlacklistSelectedIds = new Set();
      saveConfig({ companyBlacklistRules: [] });
      this.renderCompanyBlacklistRules();
      this.setCompanyBlacklistDropdownOpen(false);
      UI.setStatus('已删除全部公司黑名单', 'ok');
    },

    // 渲染 Boss 活跃度下拉多选、已选标签和自定义选项标签。
    renderBossActiveFilterOptions() {
      if (!runtime.ui || !runtime.ui.bossActiveOptionMenu) return;

      const selectedKeys = new Set(getSelectedBossActiveKeys());
      const selectedOptions = normalizeBossActiveOptions(config.bossActiveFilterValues);
      const options = getBossActiveFilterOptions(config.bossActiveCustomOptions);
      runtime.ui.bossActiveOptionMenu.innerHTML = options.map((item) => {
        const checked = selectedKeys.has(normalizeBossActiveText(item)) ? ' checked' : '';
        return `
          <label class="za-multi-option">
            <input data-role="bossActiveOption" type="checkbox" value="${escapeHtml(item)}"${checked}>
            <span>${escapeHtml(item)}</span>
          </label>
        `;
      }).join('');

      runtime.ui.bossActiveDropdownText.textContent = selectedOptions.length
        ? `已选 ${selectedOptions.length} 项`
        : '选择 Boss 活跃度';
      runtime.ui.bossActiveSelectedList.innerHTML = selectedOptions.length
        ? selectedOptions.map((item) => `
          <span class="za-selected-chip">
            <span>${escapeHtml(item)}</span>
            <button type="button" data-action="removeBossActiveSelection" data-value="${escapeHtml(item)}" title="移除该活跃度">×</button>
          </span>
        `).join('')
        : '<span class="za-empty-text">未选择，默认不过滤 Boss 活跃度</span>';

      const customOptions = normalizeBossActiveOptions(config.bossActiveCustomOptions);
      runtime.ui.bossActiveCustomList.innerHTML = customOptions.length
        ? customOptions.map((item) => `
          <span class="za-option-chip">
            <span>${escapeHtml(item)}</span>
            <button type="button" data-action="deleteBossActiveOption" data-value="${escapeHtml(item)}" title="删除自定义活跃度">×</button>
          </span>
        `).join('')
        : '<span class="za-empty-text">暂无自定义选项</span>';
    },

    // 判断 Boss 活跃度下拉是否打开。
    isBossActiveDropdownOpen() {
      return Boolean(runtime.ui && runtime.ui.bossActiveOptionMenu && !runtime.ui.bossActiveOptionMenu.hidden);
    },

    // 打开/关闭 Boss 活跃度下拉，并同步 aria 状态。
    setBossActiveDropdownOpen(open) {
      if (!runtime.ui || !runtime.ui.bossActiveOptionMenu || !runtime.ui.bossActiveDropdown) return;
      const trigger = runtime.ui.bossActiveDropdown.querySelector('[data-action="toggleBossActiveDropdown"]');
      const shouldOpen = Boolean(open && !(trigger && trigger.disabled));
      runtime.ui.bossActiveOptionMenu.hidden = !shouldOpen;
      runtime.ui.bossActiveDropdown.classList.toggle('za-open', shouldOpen);
      if (trigger) trigger.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    },

    // 勾选或取消某个 Boss 活跃度选项，并保存到配置。
    setBossActiveOptionSelected(value, selected, keepDropdownOpen) {
      const key = normalizeBossActiveText(value);
      if (!key) return;

      const selectedOptions = normalizeBossActiveOptions(config.bossActiveFilterValues);
      const exists = selectedOptions.some((item) => normalizeBossActiveText(item) === key);
      let nextOptions = selectedOptions;
      if (selected && !exists) {
        nextOptions = selectedOptions.concat(getBossActiveOptionLabel(value));
      } else if (!selected) {
        nextOptions = selectedOptions.filter((item) => normalizeBossActiveText(item) !== key);
      }

      saveConfig({ bossActiveFilterValues: nextOptions });
      this.renderBossActiveFilterOptions();
      this.setBossActiveDropdownOpen(Boolean(keepDropdownOpen));
    },

    // 从已选列表中移除某个 Boss 活跃度。
    removeBossActiveSelection(value) {
      this.setBossActiveOptionSelected(value, false);
    },

    // 添加自定义 Boss 活跃度选项，去重后写入配置。
    addBossActiveCustomOption() {
      if (!runtime.ui || !runtime.ui.bossActiveCustomInput) return;
      const input = runtime.ui.bossActiveCustomInput;
      const text = getBossActiveOptionLabel(input.value);
      const key = normalizeBossActiveText(text);
      if (!key) {
        UI.setStatus('请输入 Boss 活跃度文本', 'warn');
        return;
      }
      if (BOSS_ACTIVE_BUILTIN_KEYS.has(key)) {
        UI.setStatus('该活跃度已是内置选项', 'warn');
        input.value = '';
        return;
      }

      const customOptions = normalizeBossActiveOptions(config.bossActiveCustomOptions);
      if (customOptions.some((item) => normalizeBossActiveText(item) === key)) {
        UI.setStatus('该自定义活跃度已存在', 'warn');
        input.value = '';
        return;
      }

      saveConfig({ bossActiveCustomOptions: customOptions.concat(text) });
      input.value = '';
      this.renderBossActiveFilterOptions();
      UI.setStatus(`已添加自定义活跃度：${text}`, 'ok');
    },

    // 删除自定义 Boss 活跃度，并同步清理已选过滤值。
    deleteBossActiveCustomOption(value) {
      const key = normalizeBossActiveText(value);
      if (!key || BOSS_ACTIVE_BUILTIN_KEYS.has(key)) return;

      const customOptions = normalizeBossActiveOptions(config.bossActiveCustomOptions)
        .filter((item) => normalizeBossActiveText(item) !== key);
      const selectedOptions = normalizeBossActiveOptions(config.bossActiveFilterValues)
        .filter((item) => normalizeBossActiveText(item) !== key);
      saveConfig({
        bossActiveCustomOptions: customOptions,
        bossActiveFilterValues: selectedOptions,
      });
      this.renderBossActiveFilterOptions();
    },

    // 更新面板状态条；被 lockStatus 锁定时，普通状态不会覆盖关键错误/暂停提示。
    setStatus(message, type, options) {
      if (!runtime.ui) return;
      if (runtime.statusLock && !(options && options.force)) return;
      runtime.ui.status.textContent = message || '';
      runtime.ui.status.dataset.type = type || 'info';
    },

    // 锁定状态提示，通常用于 fatal/pause，避免后续异步任务覆盖真正停机原因。
    lockStatus(message, type) {
      runtime.statusLock = {
        message: message || '',
        type: type || 'info',
        lockedAt: Date.now(),
      };
      this.setStatus(runtime.statusLock.message, runtime.statusLock.type, { force: true });
    },

    // 手动操作或重新启动前解除状态锁。
    unlockStatus() {
      runtime.statusLock = null;
    },

    // 切换运行态：禁用启动按钮、启用停止按钮，并锁定会影响流程的配置项。
    setRunning(running) {
      if (!runtime.ui) return;
      runtime.ui.root.classList.toggle('za-running', Boolean(running));
      const start = runtime.ui.root.querySelector('[data-action="start"]');
      const stop = runtime.ui.root.querySelector('[data-action="stop"]');
      if (start) start.disabled = Boolean(running);
      if (stop) stop.disabled = !running;
      this.setRuntimeConfigLocked(Boolean(running));
    },

    // 运行中锁定配置，防止正在循环时更改等待时间、问候语来源等关键参数。
    setRuntimeConfigLocked(locked) {
      const root = runtime.ui.root;
      if (locked) {
        this.setFastReplyPickerOpen(false);
        this.setCompanyBlacklistDropdownOpen(false);
        this.setBossActiveDropdownOpen(false);
      }

      root.querySelectorAll('[data-field]').forEach((field) => {
        if (isRuntimeLockExemptField(field.dataset.field)) return;
        field.disabled = locked;
      });

      root.querySelectorAll('input[name="za-greeting-mode"], input[name="za-text-source"]').forEach((field) => {
        field.disabled = locked;
      });

      root.querySelectorAll('[data-lock-field], [data-role="companyBlacklistRuleOption"], [data-role="bossActiveOption"], [data-action="toggleCompanyBlacklistDropdown"], [data-action="toggleBossActiveDropdown"], [data-action="removeBossActiveSelection"]').forEach((field) => {
        field.disabled = locked;
      });

      const refreshFastReplies = root.querySelector('[data-action="refreshFastReplies"]');
      if (refreshFastReplies) refreshFastReplies.disabled = locked;

      if (runtime.ui.fastReplyTrigger) {
        runtime.ui.fastReplyTrigger.disabled = Boolean(locked || !(config.fastReplies || []).length);
        runtime.ui.fastReplyTrigger.setAttribute('aria-expanded', 'false');
      }
      root.querySelectorAll('[data-role="fastReplySearch"], [data-action="clearFastReplySearch"]').forEach((field) => {
        field.disabled = locked;
      });

      root.querySelectorAll('[data-action="addCompanyBlacklistRule"], [data-action="removeCompanyBlacklistRule"], [data-action="clearCompanyBlacklistRules"], [data-action="addBossActiveOption"], [data-action="deleteBossActiveOption"]').forEach((button) => {
        button.disabled = locked;
      });
      this.renderCompanyBlacklistRules();
    },

    // 从 IndexedDB 读取已沟通记录并刷新虚拟列表。
    async refreshGreetedList(options) {
      try {
        const rows = await loadGreetedRows();
        runtime.ui.greetedRows = rows;
        if (options && options.scrollTop && runtime.ui.listViewport) {
          runtime.ui.listViewport.scrollTop = 0;
        }
        this.renderVirtualList();
      } catch (error) {
        console.warn('[ZhipinAuto] 读取已沟通列表失败', error);
      }
    },

    // 发送成功后把最新记录插入/更新到 UI 列表，不必全量重读 IndexedDB。
    upsertGreetedRecord(record) {
      if (!runtime.ui || !isContactedRecord(record)) return;

      const rows = runtime.ui.greetedRows || [];
      const index = rows.findIndex((item) => item.id === record.id);
      if (index >= 0) {
        rows[index] = Object.assign({}, rows[index], record);
      } else {
        rows.unshift(record);
      }

      runtime.ui.greetedRows = sortGreetedRows(rows);
      if (runtime.ui.listViewport) runtime.ui.listViewport.scrollTop = 0;
      this.renderVirtualList();
    },

    // 虚拟列表渲染：只生成当前视口附近的行，避免记录很多时拖慢页面。
    renderVirtualList() {
      if (!runtime.ui) return;

      const viewport = runtime.ui.listViewport;
      const rows = runtime.ui.greetedRows || [];
      const rowHeight = runtime.ui.rowHeight;
      const start = Math.max(0, Math.floor(viewport.scrollTop / rowHeight) - 2);
      const visibleCount = Math.ceil(viewport.clientHeight / rowHeight) + 5;
      const end = Math.min(rows.length, start + visibleCount);

      runtime.ui.listSpacer.style.height = `${rows.length * rowHeight}px`;
      runtime.ui.listItems.innerHTML = rows.slice(start, end).map((row, offset) => {
        const top = (start + offset) * rowHeight;
        const salary = getDisplaySalary(row) || '-';
        return `
          <div class="za-list-row" style="transform: translateY(${top}px)">
            <strong>${escapeHtml(row.jobName || '未知岗位')}</strong>
            <span>${escapeHtml(salary)} · ${escapeHtml(getDisplayCompany(row) || '未知公司')}</span>
          </div>
        `;
      }).join('');
    },
  };

  // 读取已沟通列表：优先使用 jobRecords 中的 sent/skipped 记录，再兼容 greetedJobs 旧投影。
  async function loadGreetedRows() {
    const [jobRows, greetedRows] = await Promise.all([
      Database.getAll('jobRecords').catch(() => []),
      Database.getAll('greetedJobs').catch(() => []),
    ]);
    const byId = new Map();

    jobRows.filter((record) => record && record.status === 'sent').forEach((record) => {
      byId.set(record.id, record);
    });
    greetedRows.filter(Boolean).forEach((record) => {
      byId.set(record.id, Object.assign({}, byId.get(record.id) || {}, record));
    });

    return sortGreetedRows(Array.from(byId.values()));
  }

  // 已沟通列表按沟通时间倒序展示，时间缺失时再按更新时间/创建时间兜底。
  function sortGreetedRows(rows) {
    return Array.from(rows || []).sort((a, b) => {
      const left = String(b.sentAt || b.updatedAt || b.clickedAt || '');
      const right = String(a.sentAt || a.updatedAt || a.clickedAt || '');
      return left.localeCompare(right);
    });
  }

  // 常用语接口：读取 BOSS 聊天侧的常用语列表。
  // 获取失败时不阻塞自动化流程，后续会退回默认问候语文本。
  const FastReplyService = {
    // 调用 BOSS 常用语接口并写入配置，UI 下拉框随之刷新。
    async refresh(showStatus) {
      if (showStatus) UI.setStatus('正在获取常用语...', 'info');

      try {
        const url = `${APP.fastReplyUrl}?_=${Date.now()}`;
        const response = await fetch(url, {
          credentials: 'include',
          headers: { accept: 'application/json, text/plain, */*' },
        });

        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = await response.json();
        const replies = this.extractReplies(payload);
        if (!replies.length) throw new Error('接口中没有识别到常用语');

        saveConfig({
          fastReplies: replies,
          fastReplyIndex: Math.min(config.fastReplyIndex || 0, replies.length - 1),
        });
        UI.renderFastReplyOptions();
        UI.setStatus(`常用语获取成功：${replies.length} 条`, 'ok');
      } catch (error) {
        saveConfig({ fastReplies: [] });
        UI.renderFastReplyOptions();
        UI.setStatus(`获取常用语失败，将使用默认问候语文本：${error.message}`, 'warn');
      }
    },

    // 从不稳定的接口结构中递归提取文本，去重后作为可选常用语。
    extractReplies(payload) {
      const replies = [];
      const seen = new Set();
      const textKeys = ['content', 'text', 'replyContent', 'sentence', 'sentenceContent', 'message', 'word'];

      walkObject(payload, (value) => {
        if (typeof value === 'string') return;

        if (Array.isArray(value)) {
          for (const item of value) {
            if (typeof item === 'string') {
              addReply(item);
              continue;
            }

            if (!item || typeof item !== 'object') continue;
            for (const key of textKeys) {
              if (typeof item[key] === 'string') {
                addReply(item[key], item.id || item.fastReplyId || item.replyId);
                break;
              }
            }
          }
        }
      });

      function addReply(text, id) {
        const normalized = normalizeText(text);
        if (!normalized || normalized.length > 500 || seen.has(normalized)) return;
        seen.add(normalized);
        replies.push({ id: id || hashString(normalized), text: normalized });
      }

      return replies.slice(0, 100);
    },
  };

  // 简历图片服务：打招呼文本确认发送后，把本地保存的简历图片补发到当前聊天窗口，并可选追加一句话。
  // 图片来自 IndexedDB 的 assets store；除平台硬限制外，任何失败都只记录日志，不影响打招呼主流程。
  const ResumeImageService = {
    // 读取面板里保存的简历图片；runtime 缓存避免每次发送都读 IndexedDB。
    async loadAsset() {
      if (runtime.resumeImageAsset && runtime.resumeImageAsset.dataUrl) return runtime.resumeImageAsset;
      try {
        await Database.open();
        runtime.resumeImageAsset = await Database.get('assets', RESUME_IMAGE_ASSET_ID) || null;
      } catch (_) {
        runtime.resumeImageAsset = null;
      }
      return runtime.resumeImageAsset;
    },

    // 打招呼后的统一入口：发图片 -> 发追加文本，失败返回错误对象而不是抛出。
    async sendAfterGreeting(job, options) {
      const opts = options || {};
      if (!config.resumeImageEnabled) return null;

      // 同一岗位只允许发一次图片：进程内单飞锁 + 台账多面判重双保险。
      // 列表页跳转、聊天页恢复、另一个标签页都可能调用到这里，任一处命中就跳过。
      const identityKeys = getResumeImageIdentityKeys(job);
      const jobKey = identityKeys[0] || 'unknown';
      if (runtime.resumeImageSendingKey === jobKey) return { skipped: 'sending' };

      // 先确认有图再抢锁：没有图片属于配置问题，不该占用该岗位的发送额度。
      const asset = await this.loadAsset();
      if (!asset || !asset.dataUrl) {
        logDebugEvent('resume_image_missing', { job: summarizeJobForDebug(job) }, 'warn');
        UI.renderResumeImageResult(false, '还没有选择简历图片');
        return { skipped: 'missing' };
      }

      const claim = claimResumeImageJob(job);
      if (!claim.ok) {
        UI.renderResumeImageResult(true, '本岗位已发过简历图片，跳过重复发送');
        logDebugEvent('resume_image_skip', {
          jobKey,
          reason: claim.reason,
          job: summarizeJobForDebug(job),
        });
        return { skipped: claim.reason };
      }

      runtime.resumeImageSendingKey = jobKey;
      runtime.resumeImageUploadedKey = '';
      try {
        const beforeImages = await this.sendImageMessage(asset, job, opts);
        const followUpSent = await this.sendFollowUpText(job);

        // 图片确认后再对比一次总数：>1 说明这张图被发了两次，写进调试日志便于定位。
        const imageCount = countNewConversationImages(beforeImages);
        if (imageCount > 1) {
          logDebugEvent('resume_image_duplicate', {
            job: summarizeJobForDebug(job),
            imageCount,
          }, 'warn');
        }

        logDebugEvent('resume_image_sent', {
          job: summarizeJobForDebug(job),
          fileName: asset.name,
          fileSize: asset.size,
          followUpSent,
          imageCount,
        });
        UI.renderResumeImageResult(
          imageCount <= 1,
          imageCount <= 1 ? (followUpSent ? '图片和追加文本已发送' : '图片已发送') : '图片发送了多次，请查看调试日志',
        );
        return { sent: true, followUpSent, imageCount };
      } catch (error) {
        // 会话级判重命中：这不是失败，是“这个会话本来就发过”。
        // 台账里的占位要保留，交给调用方按已发送收尾，绝不能撤销后再发一次。
        if (error && error.zhipinAlreadySent) {
          UI.renderResumeImageResult(true, '这个会话里已经有我们发过的内容，跳过重复发送');
          return { skipped: 'conversation_sent', reason: error.alreadySentReason || '' };
        }
        // 平台硬限制需要暂停脚本，其余失败（例如对方未回复不可发图）交给外层继续跑。
        if (error && error.zhipinAutoPause) throw error;
        const message = error && error.message || String(error);
        console.warn('[ZhipinAuto] 简历图片发送失败：', message, error);
        // 到底有没有真的上传过：决定外层能不能撤销占位再重试。
        const uploaded = Boolean(runtime.resumeImageUploadedKey) && runtime.resumeImageUploadedKey === jobKey;
        logDebugEvent('resume_image_error', {
          message,
          uploaded,
          job: summarizeJobForDebug(job),
        }, 'warn');
        UI.renderResumeImageResult(false, message);
        return { error: message, uploaded };
      } finally {
        runtime.resumeImageSendingKey = '';
        RunState.patch({ resumeImageSendingKey: '', resumeImageSendingAt: 0 });
      }
    },

    // 把 dataURL 还原成 File，写入聊天页隐藏的 file input，并等待聊天记录出现新图片。
    // 返回发送前的图片快照，供调用方事后核对本次到底新增了几张图。
    async sendImageMessage(asset, job, options) {
      const opts = options || {};
      await waitForChatReady();

      // 上传前最后一道闸：会话里已经有我们的追加语句，或者已经有一张同尺寸的简历图，
      // 就说明这个会话早就发过简历了。台账漏记（key 漂移、清缓存、换浏览器）时靠这里兜住。
      // prechecked：调用方刚在发招呼语之前查过一次文本判据（顺序见 InboxService.processRecord），
      // 这里再查纯属浪费几秒，而且招呼语刚发出去会污染文本判据，所以文本判据直接放行。
      if (!opts.prechecked) {
        const handledReason = getConversationHandledReason(job);
        if (handledReason) {
          logDebugEvent('resume_image_skip_conversation', {
            reason: handledReason,
            job: summarizeJobForDebug(job),
          }, 'warn');
          throw createAlreadySentError(handledReason);
        }
      }
      // 图片判据无论 prechecked 与否都重新查：招呼语刚发出去只影响文本，不影响图片；
      // 而这里漏判一次，就是真的多发一张图。
      if (await conversationHasOurResumeImage()) {
        logDebugEvent('resume_image_skip_conversation', {
          reason: 'sameSizeImage',
          job: summarizeJobForDebug(job),
        }, 'warn');
        throw createAlreadySentError('sameSizeImage');
      }

      const fileInput = await waitForChatImageFileInput();
      const file = dataUrlToFile(asset.dataUrl, asset.name, asset.type);
      // 给聊天记录一点渲染时间，避免历史图片还在加载时被误判为“本次新发送”。
      await sleep(500);
      const beforeImages = getConversationImageList();

      // 真正把文件塞进上传框之前先标记“已发起上传”：从这一刻起，无论确认超时还是页面刷新，
      // 都不允许再传第二次。确认失败只是没看清结果，重传才是事故。
      runtime.resumeImageUploadedKey = normalizeText(getResumeImageIdentityKeys(job)[0]) || 'unknown';
      setNativeFileInputFile(fileInput, file);

      const sent = await waitForConversationImageSent(beforeImages);
      if (!sent) throw new Error('简历图片发送结果未确认');
      // 确认发出后清空 file input：页面后续重渲染时不会拿着同一个 File 再触发一次上传。
      try {
        fileInput.value = '';
      } catch (_) {}
      // 记录上传刚完成时的图片增量，和发完追加文本后的增量对比就能区分“上传两次”还是“发送两次”。
      logDebugEvent('resume_image_uploaded', {
        added: countNewConversationImages(beforeImages),
      });
      // 留一点时间给图片上传和页面状态刷新，再发送追加文本。
      await sleep(800);
      return beforeImages;
    },

    // 图片之后追加一句话；文本为空或插值后为空时直接跳过。
    async sendFollowUpText(job) {
      const template = normalizeMessageText(config.resumeImageFollowUpText);
      if (!template) return false;

      const finalText = normalizeMessageText(interpolateText(template, job || {}));
      if (!finalText) return false;

      const beforeSend = await sendChatTextByEnter(finalText);
      await waitForMessageSent(finalText, beforeSend);
      return true;
    },

    // 面板“试发”入口：不依赖自动化状态，直接把当前图片发到当前聊天窗口。
    async sendToCurrentChat() {
      const asset = await this.loadAsset();
      if (!asset || !asset.dataUrl) throw new Error('还没有选择简历图片');
      await this.sendImageMessage(asset, null);
      return this.sendFollowUpText(null);
    },
  };

  // 发送服务：常用语、自定义文本、自定义接口返回文本都会先解析为最终文案，
  // 再统一注入聊天输入框并触发发送，发送后会校验聊天记录中是否出现新消息。
  const GreetingService = {
    // 根据当前配置解析最终问候语，并走统一发送流程。
    // 开启简历图片后固定三步：招呼语文本 -> 简历图片 -> 追加文本。
    // 两种跳过文本的情况：
    //   1. 用户取消勾选「发送我设置的招呼语」（sendGreetingText=false），招呼语交给平台；
    //   2. 平台已经自动发过招呼语（检测到“已向BOSS发送消息”弹窗），再发就是两条。
    async sendCurrent(job) {
      const textEnabled = Boolean(config.sendGreetingText);

      if (config.resumeImageEnabled) {
        await waitForChatReady(job);

        const runState = RunState.load() || {};
        // 平台已经自动发过招呼语时不能再补文本，否则同一岗位会出现两条招呼。
        const platformAlreadyGreeted = Boolean(runState.platformGreetingSent);
        const resolved = !textEnabled
          ? { messageType: 'imageOnly', text: '' }
          : platformAlreadyGreeted
            ? { messageType: 'platformGreeting', text: '' }
            : await this.resolveGreetingText(job);

        if (resolved.text) {
          const beforeSend = await sendChatTextByEnter(resolved.text);
          await waitForMessageSent(resolved.text, beforeSend);
        }

        await ResumeImageService.sendAfterGreeting(job);
        return {
          messageType: resolved.messageType,
          messagePreview: resolved.text
            ? resolved.text.slice(0, 120)
            : !textEnabled
              ? '未勾选发送招呼语，仅发简历图片与追加语句'
              : platformAlreadyGreeted
                ? 'BOSS 已自动发送招呼语，脚本仅补发简历图片'
                : '未配置招呼语，仅补发简历图片',
        };
      }

      // 没开图片又关了招呼语：没有可发送的内容，直接返回，避免空转一整个岗位。
      if (!textEnabled) {
        return {
          messageType: 'imageOnly',
          messagePreview: '未勾选发送招呼语，且未开启简历图片，本岗位不发送任何内容',
        };
      }

      const resolved = await this.resolveGreetingText(job);
      return this.sendText(resolved.text, job, resolved.messageType);
    },

    // 解析本轮要发的招呼语：模板池优先，其次常用语，最后自定义文本/外部接口。
    async resolveGreetingText(job) {
      // 模板池填了就按岗位哈希稳定轮换：不同 HR 收到不同的话，同一岗位重试仍用同一条。
      const poolText = pickGreetingFromPool(job);
      if (poolText) {
        return { messageType: 'poolText', text: poolText };
      }
      if (config.greetingMode === 'fastReply') {
        return this.resolveFastReplyText(job);
      }
      return {
        messageType: 'customText',
        text: await this.resolveCustomText(job),
      };
    },

    // 常用语模式：优先使用已缓存常用语，缺失时刷新接口，最后退回默认问候语。
    async resolveFastReplyText(job) {
      if (config.greetingMode === 'fastReply') {
        const selected = (config.fastReplies || [])[config.fastReplyIndex || 0];

        if (selected && selected.text) {
          return {
            messageType: 'fastReplyText',
            text: interpolateText(selected.text, job),
          };
        }

        try {
          await FastReplyService.refresh(false);
        } catch (_) {}

        const refreshed = (config.fastReplies || [])[config.fastReplyIndex || 0] || (config.fastReplies || [])[0];
        return {
          messageType: 'fastReplyText',
          text: interpolateText((refreshed && refreshed.text) || config.customText || APP.defaultGreetingText, job),
        };
      }

      return {
        messageType: 'customText',
        text: await this.resolveCustomText(job),
      };
    },

    // 自定义模式：可以直接使用文本模板，也可以请求外部 API 生成文本。
    async resolveCustomText(job) {
      if (config.textSource !== 'api') {
        return interpolateText(config.customText, job);
      }

      if (!config.customApiUrl) throw new Error('自定义文本接口为空');

      const payload = {
        job: flattenJob(job),
        location: location.href,
        time: nowIso(),
      };
      const text = await requestExternalText(config.customApiUrl, config.customApiMethod, payload);
      return interpolateText(text, job);
    },

    // 等待聊天页可用、写入消息、触发发送，并确认聊天记录中出现新消息。
    // 唯一调用方是 sendCurrent 的“未开启简历图片”分支；图片模式在 sendCurrent 里自己走三步流程。
    async sendText(text, job, messageType) {
      const finalText = normalizeMessageText(text);
      if (!finalText) throw new Error('问候语文本为空');

      await waitForChatReady(job);

      const beforeSend = await sendChatTextByEnter(finalText);
      await waitForMessageSent(finalText, beforeSend);

      return {
        messageType: messageType || 'customText',
        messagePreview: finalText.slice(0, 120),
      };
    },
  };

  // 安全读取元素文本，元素缺失时返回空串（会话项字段不保证都存在）。
  function textOf(element) {
    if (!element) return '';
    return String(element.textContent || '').replace(/\s+/g, ' ').trim();
  }

  // 双向包含：公司名/岗位名经常一边带城市或后缀、另一边是简称，单向 includes 会漏。
  function includesEither(a, b) {
    if (!a || !b) return false;
    return a.includes(b) || b.includes(a);
  }

  // HR 名核心部分：去掉「王女士」「李先生」「HR张」里的称呼，抹平写法差异。
  function normalizeBossNameCore(name) {
    const text = normalizeText(name).replace(/[（(].*?[)）]/g, '');
    if (!text) return '';
    return text.replace(/(女士|先生|小姐|同学|老师|经理|主管|总监|老板|招聘者|招聘|人事|HR)/gi, '').trim() || text;
  }

  // 公司主体：去掉城市前缀和「有限公司」这类后缀，让"星野"和"武汉星野科技有限公司"能对上。
  function normalizeCompanyCore(name) {
    let text = normalizeText(name).replace(/[（(].*?[)）]/g, '');
    if (!text) return '';
    text = text.replace(/^(北京|上海|广州|深圳|杭州|武汉|成都|南京|西安|苏州|长沙|郑州|重庆|天津|合肥|厦门|青岛|济南|大连|宁波|无锡|福州|东莞|佛山|珠海|中山|嘉兴|昆山)/, '');
    return text.replace(/(股份有限公司|有限责任公司|有限公司|集团|公司)$/, '').trim() || text;
  }

  // 消息页批量补发：把招聘页「只沟通」留下的岗位，按沟通时间从早到晚逐个补图片 + 追加语句。
  // 队列来自 IndexedDB 里的 greeted_pending_resume 记录（含 greetedAt），所以天然就是“最近这段时间的沟通”。
  // 会话定位依赖 BOSS 消息页结构：会话项 ul[role=group] li[role=listitem] 内含 .friend-content-warp，
  // HR 名在 .name-text，公司在 .name-box span:nth-child(2)，点头像 .figure 切会话。
  const InboxService = {
    // 找不到会话的累计次数（按 jobKey）。BOSS 的新会话要过一会儿才排进消息列表，
    // 重试几次仍然没有才提示用户刷新，避免第一轮就吓人。
    missingCounts: new Map(),
    // 本批次各跳过原因的计数，用于批次结束时汇总成一句人话。
    lastSkipReasons: {},

    // options.records：调用方已经筛好的一批记录（监听模式用），不传就自己读队列。
    // options.fromWatcher：监听模式，结束时不动 RunState（那是招聘页那边的运行状态）。
    async run(options) {
      const opts = options || {};
      const epoch = runtime.runEpoch;
      // 批次重入锁：tick 里 Database.open()/loadQueue() 都是 await，automationLoopActive
      // 在这段窗口内还没置起来，storage 通知和定时轮询可能同时进两个批次，
      // 同一批记录就会被两条流程各处理一次（并发抢锁前判重都可能读到“还没发过”）。
      if (runtime.inboxRunActive) return { skipped: true };
      runtime.inboxRunActive = true;
      runtime.automationLoopActive = true;
      UI.setRunning(true);
      UI.setStatus('消息页补发：正在读取待补发岗位...', 'info');

      try {
        // 只沟通模式把图片这一步推迟到了这里：没开图片就没有可补发的内容，早点说清楚。
        if (!config.resumeImageEnabled) {
          UI.setStatus('消息页补发需要先开启「简历图片」，否则没有可补发的内容', 'warn');
          this.finish();
          return;
        }

        await Database.open();
        await Database.ensureStorageAvailable();
        await this.seedLedger();

        const queue = Array.isArray(opts.records) ? opts.records : await this.loadQueue();
        if (!queue.length) {
          // 监听模式是常态空跑，不要每次都刷一条黄色提示。
          if (!opts.fromWatcher) UI.setStatus(`最近 ${config.inboxWindowMinutes} 分钟内没有待补发的岗位`, 'warn');
          this.finish();
          return;
        }

        // 会话列表没渲染出来就别开始，否则每个岗位都会匹配失败。
        if (!this.getConversations().length) {
          UI.setStatus('没找到消息页的会话列表，请确认停在「消息」页后重试', 'warn');
          this.finish();
          return;
        }

        UI.setStatus(`待补发 ${queue.length} 个岗位，按沟通时间从早到晚处理`, 'info');
        logDebugEvent('inbox_run_start', {
          count: queue.length,
          windowMinutes: Number(config.inboxWindowMinutes),
          fromWatcher: Boolean(opts.fromWatcher),
          first: queue.slice(0, 3).map((item) => ({
            jobName: item.jobName,
            company: item.company,
            greetedAt: item.greetedAt,
          })),
        });

        let sentCount = 0;
        let skippedCount = 0;
        const skipReasons = { missingConversation: 0, duplicate: 0, failed: 0, sending: 0, waitingReply: 0, unconfirmed: 0 };
        this.lastSkipReasons = skipReasons;

        // 风控节奏：单次/每日额度取最小，超出部分留着下一轮（不撤销，队列里还是 pending）。
        const sessionRemain = InboxSession.remaining(config.sessionImageLimit);
        const dailyRemain = DailyStats.remaining('images', config.dailyImageLimit);
        const quota = Math.min(queue.length, sessionRemain, dailyRemain);
        if (quota <= 0) {
          const message = dailyRemain <= 0
            ? `今日已补发 ${DailyStats.load().images} 个，达到每日上限 ${config.dailyImageLimit}（明天自动清零）`
            : `本轮已补发 ${InboxSession.load().sent} 个，达到单次上限 ${config.sessionImageLimit}；请在消息页手动点「开始」继续`;
          UI.setStatus(message, 'warn');
          logDebugEvent('inbox_quota_reached', {
            sessionRemain,
            dailyRemain,
            sessionSent: InboxSession.load().sent,
            dailyImages: DailyStats.load().images,
          }, 'warn');
          // 用独立标记而不是 manual：manual 是"用户自己按了停止"，语义不同。
          // quotaStop 只拦住自动监听重新接管，用户手动点「开始」就会清掉。
          runtime.inboxQuotaStop = true;
          InboxWatcher.stop('补发额度用完');
          this.finish();
          return { sentCount: 0, skippedCount: 0, quotaReached: true, message };
        }
        const batchQueue = queue.slice(0, quota);
        if (batchQueue.length < queue.length) {
          logDebugEvent('inbox_quota_partial', {
            queued: queue.length,
            batch: batchQueue.length,
            sessionRemain,
            dailyRemain,
          });
        }

        for (let index = 0; index < batchQueue.length; index += 1) {
          if (runtime.stopRequested || epoch !== runtime.runEpoch) break;
          const record = batchQueue[index];
          UI.setStatus(
            `补发 ${index + 1}/${batchQueue.length}：${record.jobName || record.company || '未知岗位'}`,
            'info',
          );
          const outcome = await this.processRecord(record, { quiet: Boolean(opts.fromWatcher) });
          if (outcome === 'sent') {
            sentCount += 1;
            DailyStats.bump('images');
            InboxSession.bump(1);
          } else {
            skippedCount += 1;
          }
          // 每个会话之间留一段随机间隔：不再是整齐的 1~2 秒，避免固定节奏。
          const gapMs = index < batchQueue.length - 1 ? getInboxRecordGapMs() : 0;
          if (gapMs > 0) {
            UI.setStatus(`下一条补发：等待 ${Math.round(gapMs / 1000)} 秒`, 'info');
            await sleepRespectingStop(gapMs);
          } else {
            await sleep(900 + Math.random() * 900);
          }
        }

        if (runtime.stopRequested || epoch !== runtime.runEpoch) return;

        // 把“为什么没发”说清楚：用户看到「有几个还没发」时，能直接分辨是会话没匹配上、
        // 还是此前已经发过、还是发送失败，不用去翻调试日志。
        const reasonParts = [];
        if (skipReasons.missingConversation) reasonParts.push(`${skipReasons.missingConversation} 个还没匹配到会话（会继续重试）`);
        if (skipReasons.duplicate) reasonParts.push(`${skipReasons.duplicate} 个此前已发过`);
        if (skipReasons.failed) reasonParts.push(`${skipReasons.failed} 个发送失败`);
        if (skipReasons.sending) reasonParts.push(`${skipReasons.sending} 个正在其它标签页发送`);
        if (skipReasons.waitingReply) reasonParts.push(`${skipReasons.waitingReply} 个等对方回复后再发（已开启「仅对方回复后发简历」）`);
        if (skipReasons.unconfirmed) reasonParts.push(`${skipReasons.unconfirmed} 个上传后没确认到结果，已按已发处理（不会重发）`);
        UI.setStatus(
          `补发完成：已发 ${sentCount} 个，跳过 ${skippedCount} 个${reasonParts.length ? `（${reasonParts.join('，')}）` : ''}`,
          sentCount ? 'ok' : 'warn',
        );
        logDebugEvent('inbox_run_done', {
          sentCount,
          skippedCount,
          skipReasons,
          fromWatcher: Boolean(opts.fromWatcher),
        });
        // 这里不写 RunState：RunState 是两个标签页共用的，补发流程本身从不把 active 置 true，
        // 所以没有任何需要“收尾”的运行状态；反之写 stop 会把招聘页正在跑的那一轮一起掐死。
        this.finish();
        return { sentCount, skippedCount, skipReasons };
      } catch (error) {
        console.warn('[ZhipinAuto] 消息页补发失败', error);
        logDebugEvent('inbox_run_error', { message: error && error.message || String(error) }, 'warn');
        UI.setStatus(error && error.message || '消息页补发失败', 'warn');
        this.finish();
        return { error: error && error.message || String(error) };
      } finally {
        // 无论成功、失败还是中途 return，锁都要放开，否则监听会永久停摆。
        runtime.inboxRunActive = false;
      }
    },

    finish() {
      runtime.automationLoopActive = false;
      UI.setRunning(false);
    },

    // 台账冷启动：把库里“已发送”的记录回填进图片台账。
    // 触发场景很现实：换浏览器配置、清了站点数据、第一次装 v0.4.8 时台账都是空的，
    // 但 IndexedDB 里的投递记录还在。用它把“这些岗位发过图”补回来，避免旧队列被重发一遍。
    async seedLedger() {
      if (runtime.resumeLedgerSeeded) return;
      runtime.resumeLedgerSeeded = true;
      try {
        const records = await Database.getAll('jobRecords');
        let added = 0;
        (Array.isArray(records) ? records : []).forEach((record) => {
          if (!record || record.status !== 'sent') return;
          const keys = getResumeImageIdentityKeys({
            id: record.id,
            jobKey: record.jobKey,
            encryptJobId: record.encryptJobId,
            jobName: record.jobName,
            company: record.company,
          });
          if (!keys.length || ResumeImageSentStore.hasAny(keys)) return;
          ResumeImageSentStore.addAll(keys, Date.parse(record.sentAt || record.updatedAt || '') || 0);
          added += 1;
        });
        if (added) logDebugEvent('resume_ledger_seeded', { added });
      } catch (error) {
        // 回填失败不影响补发：只是少一层保险。
        logDebugEvent('resume_ledger_seed_failed', {
          message: error && error.message || String(error),
        }, 'warn');
      }
    },

    // 队列：状态为「已沟通、待补发」的记录，按沟通时间升序（先补最早的）。
    // 注意窗口下限：这里捞的是**欠着没发**的记录，不是“最近聊过的人”。以前严格按
    // inboxWindowMinutes（默认 120 分钟）过滤，招聘页连着跑两小时以上，早期那批就会被静默滤掉，
    // 表现就是“今天沟通的几个一直没发”。所以窗口至少给 12 小时。
    async loadQueue() {
      const records = await Database.getAll('jobRecords');
      const windowMinutes = Math.max(720, Number(config.inboxWindowMinutes) || 0);
      const windowMs = windowMinutes * 60000;
      const now = Date.now();

      return (Array.isArray(records) ? records : [])
        .filter((record) => record && record.status === 'greeted_pending_resume')
        .filter((record) => {
          const at = this.timeOf(record);
          return at > 0 && now - at <= windowMs;
        })
        .sort((a, b) => this.timeOf(a) - this.timeOf(b));
    },

    timeOf(record) {
      const text = record && (record.greetedAt || record.updatedAt || record.createdAt) || '';
      return Date.parse(text) || 0;
    },

    // 读会话列表；BOSS 的会话项是 li[role=listitem]，正文包在 .friend-content-warp 里。
    // 每个字段都给兜底选择器：BOSS 改类名时至少还能靠剩下的字段命中，
    // 不至于整批都"匹配不到这个人"。
    getConversations() {
      const nodes = Array.from(document.querySelectorAll('ul[role="group"] li[role="listitem"]'));
      return nodes
        .filter((node) => node.querySelector('.friend-content-warp'))
        .map((node) => {
          const nameBox = node.querySelector('.name-box');
          const nameSpans = nameBox ? Array.from(nameBox.querySelectorAll('span')) : [];
          return {
            node,
            name: normalizeText(textOf(node.querySelector('.name-text'))) || normalizeText(textOf(nameSpans[0])),
            company: normalizeText(textOf(nameSpans[1])) || normalizeText(textOf(node.querySelector('[class*="company"]'))),
            jobName: normalizeText(textOf(node.querySelector('.job-name'))) || normalizeText(textOf(node.querySelector('[class*="position"]'))),
            // 整条会话的文本：只在其它字段都没命中时兜底，权重最低。
            raw: normalizeText(textOf(node)),
          };
        });
    },

    // 打分匹配：HR 名 4（核心名 3）/ 岗位名 3 / 公司主体 2 / 整条会话文本兜底 1。
    // 分数相同才算"并列"，并列的处理见下面——以前一律放弃，就是"沟通过的人被直接跳过"的主因。
    findConversation(record) {
      const items = this.getConversations();
      if (!items.length) return null;

      const bossName = normalizeText(record.bossName);
      const bossCore = normalizeBossNameCore(bossName);
      const company = normalizeCompanyCore(record.company);
      const jobName = normalizeText(record.jobName);

      const scored = items.map((item) => {
        let score = 0;
        if (bossName && item.name && includesEither(item.name, bossName)) {
          score += 4;
        } else if (bossCore && bossCore.length >= 2 && includesEither(normalizeBossNameCore(item.name), bossCore)) {
          // "王女士" 和 "陈静女士" 这类写法差异：只比核心名，且核心名至少两个字，
          // 免得一个姓就匹配到同公司的其它 HR。
          score += 3;
        }
        if (jobName && item.jobName && includesEither(item.jobName, jobName)) score += 3;
        if (company && includesEither(normalizeCompanyCore(item.company), company)) score += 2;
        if (!score && item.raw) {
          const rawHit = (company && item.raw.includes(company)) || (jobName && item.raw.includes(jobName));
          if (rawHit) score += 1;
        }
        return { item, score };
      }).filter((entry) => entry.score > 0);

      if (!scored.length) return null;

      // 稳定排序：同分保持列表原顺序，而 BOSS 是按最近消息倒序排的，越靠前越新。
      scored.sort((a, b) => b.score - a.score);
      const best = scored.filter((entry) => entry.score === scored[0].score);
      if (best.length === 1) return best[0].item;

      const candidateSummary = best.slice(0, 4).map((entry) => ({
        name: entry.item.name,
        company: entry.item.company,
        jobName: entry.item.jobName,
      }));

      // 记录里有 HR 名，却一个候选都没命中名字 → 列表里这个人大概率真的不在，
      // 或者同公司有多个同名会话，选谁都可能发错。
      if (bossName) {
        logDebugEvent('inbox_conversation_ambiguous', {
          jobKey: record.jobKey,
          reason: 'name_not_matched',
          bossName,
          score: scored[0].score,
          candidates: candidateSummary,
        }, 'warn');
        return null;
      }

      // 记录里没有 HR 名时只能靠公司/岗位名，同公司多个会话分不出来。
      // 刚沟通完的会话一定排在列表最前面，所以只对"最近 15 分钟内的沟通"取最靠前那条。
      const greetedAtMs = this.timeOf(record);
      const freshEnough = greetedAtMs > 0 && Date.now() - greetedAtMs <= 15 * 60000;
      if (!freshEnough || best.length > 3) {
        logDebugEvent('inbox_conversation_ambiguous', {
          jobKey: record.jobKey,
          reason: freshEnough ? 'too_many_candidates' : 'stale_record',
          score: scored[0].score,
          candidates: candidateSummary,
        }, 'warn');
        return null;
      }

      logDebugEvent('inbox_conversation_picked_recent', {
        jobKey: record.jobKey,
        score: scored[0].score,
        picked: candidateSummary[0],
        candidates: candidateSummary,
      }, 'warn');
      return best[0].item;
    },

    // 会话多时 BOSS 只渲染可视区域：找不到就往下滚，触发下一批渲染再找。
    // 判断"滚不动"要看最后一个会话项的文本，不能看数量——虚拟列表会回收节点，数量一直不变。
    async locateConversation(record) {
      let target = this.findConversation(record);
      let previousTail = '';
      for (let attempt = 0; attempt < 4 && !target; attempt += 1) {
        const items = this.getConversations();
        if (!items.length) break;
        const tailKey = textOf(items[items.length - 1].node).slice(0, 120);
        if (attempt > 0 && tailKey === previousTail) break;
        previousTail = tailKey;
        // 用 scrollIntoView 而不是改 scrollTop：滚动容器由 BOSS 决定，改错了就完全不动。
        items[items.length - 1].node.scrollIntoView({ block: 'end' });
        await sleep(700);
        target = this.findConversation(record);
      }
      return target;
    },

    // 点开会话；BOSS 消息页是 SPA，切会话不会刷新页面。
    async openConversation(item) {
      const clickTarget = item.node.querySelector('.figure') || item.node;
      clickElement(clickTarget);
      await waitForChatReady();
      // 给聊天记录一点渲染时间，避免把上一个会话的图片算到当前会话头上。
      await sleep(700);
    },

    // 把记录还原成最小可用岗位对象：图片判重用多面标识，追加语句插值只用 jobName/company。
    buildJob(record) {
      return {
        id: record.id,
        // 不要用 id 冒充 jobKey：两者在多面标识里是不同的面（rid: / key:），
        // 混用会让主键和队列记录算出的主键不一致，日志和发送锁都对不上。
        jobKey: record.jobKey || '',
        encryptJobId: record.encryptJobId || '',
        jobName: record.jobName,
        company: record.company,
        bossName: record.bossName,
        salary: record.salary,
        city: record.city,
      };
    },

    // 记录一次跳过原因：批次结束时汇总成一句人话，用户不用翻日志就知道“为什么还没发”。
    countSkip(reason) {
      const stats = this.lastSkipReasons;
      if (!stats || !reason) return;
      if (stats[reason] === undefined) stats[reason] = 0;
      stats[reason] += 1;
    },

    async processRecord(record, options) {
      const opts = options || {};
      const job = this.buildJob(record);
      const jobKey = getInboxRecordJobKey(record);

      // 台账里已有发送记录：直接跳过，保证跨轮次/重复启动不会二次发图。
      if (isResumeImageJobSent(job)) {
        logDebugEvent('inbox_skip_sent', {
          jobKey,
          identityKeys: getResumeImageIdentityKeys(job),
          job: summarizeJobForDebug(record),
        });
        // 已经发过就顺手把队列状态收干净，下次启动不用再判断一遍。
        await this.markDone(record, '此前已发送，跳过');
        this.countSkip('duplicate');
        return 'skipped';
      }

      const target = await this.locateConversation(record);
      if (!target) {
        // 会话还没出现在列表里（可能被折叠 / 需要滚动）：跳过并留痕，不猜着发。
        const attempts = (this.missingCounts.get(jobKey) || 0) + 1;
        this.missingCounts.set(jobKey, attempts);
        logDebugEvent('inbox_conversation_missing', {
          jobKey,
          attempts,
          jobName: record.jobName,
          company: record.company,
          bossName: record.bossName,
        }, 'warn');
        if (!opts.quiet || attempts >= 3) {
          // 把当时用的匹配依据一起显示出来：用户能立刻看出是"名字不对"还是"公司不对"。
          const wanted = `${record.bossName || 'HR'}（${record.company || '公司未知'}${record.jobName ? ' / ' + record.jobName : ''}）`;
          UI.setStatus(
            attempts >= 3
              ? `${wanted} 连续 ${attempts} 轮没匹配到会话：可能不在当前列表，或同公司有多个会话分不清，刷新消息页再试`
              : `${wanted} 的会话还没匹配上，先跳过，稍后重试`,
            'warn',
          );
        }
        this.countSkip('missingConversation');
        return 'skipped';
      }
      this.missingCounts.delete(jobKey);

      await this.openConversation(target);
      if (runtime.stopRequested) return 'skipped';

      // 诊断：进会话时如果已经有图，把数量记下来。之后再出现重复发图，
      // 一眼能分清是“这次真发了两张”还是“上次已经发过、台账没记住”。
      const existingImages = getConversationImageList().length;
      if (existingImages > 0) {
        logDebugEvent('inbox_conversation_has_image', {
          jobKey,
          existingImages,
          job: summarizeJobForDebug(record),
        }, 'warn');
      }

      const identityKeys = getResumeImageIdentityKeys(job);

      // 招呼语之前先看会话：会话里已经有我们发过的追加语句、或已经有一张同尺寸简历图，
      // 说明这个岗位整包流程早就走完了。必须挡在招呼语**前面**，否则台账漏记时会出现
      // “招呼语又发一遍、图片被拦下”的半截重复——比不发图还伤账号。
      const conversationText = getCurrentConversationText();
      const conversationReason = getConversationHandledReason(job, conversationText);
      if (conversationReason || await conversationHasOurResumeImage()) {
        const reason = conversationReason || 'sameSizeImage';
        logDebugEvent('inbox_conversation_already_sent', {
          jobKey,
          reason,
          job: summarizeJobForDebug(record),
        }, 'warn');
        await this.markDone(record, `会话里已有我们发过的内容（${reason}），按已发处理`);
        this.countSkip('duplicate');
        return 'skipped';
      }

      // 仅对方回复后才发简历：只发图、从不等人回话，是平台判定"骚扰/模板群发"最直接的依据，
      // 也最容易招来举报。判断结果未知（null，聊天区没渲染）时不拦，避免 BOSS 改版把所有人卡住。
      if (config.imageOnlyAfterReply) {
        const replied = conversationHasFriendMessage();
        if (replied === false) {
          logDebugEvent('inbox_waiting_reply', {
            jobKey,
            job: summarizeJobForDebug(record),
          });
          if (!opts.quiet) {
            UI.setStatus(
              `${record.bossName || 'HR'}（${record.company || '公司未知'}）还没回复，等对方回话后再发简历；不想等可关掉「仅对方回复后发简历」`,
              'warn',
            );
          }
          this.countSkip('waitingReply');
          return 'skipped';
        }
        if (replied === null) {
          logDebugEvent('inbox_reply_state_unknown', { jobKey }, 'warn');
        }
      }

      // 勾了「发送我设置的招呼语」时，平台那条自动招呼之后补一条自己的常用语，位置在图片之前。
      await this.sendGreetingTextIfNeeded(job);

      // prechecked：上面刚查过会话，图片阶段不用再查一次（也避免把刚发的招呼语当历史记录）。
      // 聊天记录没读出来（页面还没渲染）时不算查过，让图片阶段在 waitForChatReady 之后再查一遍。
      const result = await ResumeImageService.sendAfterGreeting(job, {
        prechecked: Boolean(normalizeText(conversationText)),
      });
      if (result && result.sent) {
        await this.markDone(record, result.followUpSent ? '图片和追加语句已发' : '图片已发');
        return 'sent';
      }

      // 抢占时被判成“已发过”：说明台账里有这个岗位，但队列记录还留着（上次发完没收尾，
      // 或者记录后来又被重写过）。这里必须把状态改成 sent，否则每条轮询都会再捞出来，
      // 一旦台账因为换轮次/清缓存丢了，就会真的重发一张图。
      if (result && result.skipped === 'duplicate') {
        logDebugEvent('inbox_skip_duplicate_claim', { jobKey, identityKeys, job: summarizeJobForDebug(record) });
        await this.markDone(record, '台账已记录发送，收尾跳过');
        this.countSkip('duplicate');
        return 'skipped';
      }

      // 别的标签页正在发这张图：不动队列，下一轮再判断。
      if (result && result.skipped === 'sending') {
        this.countSkip('sending');
        return 'skipped';
      }

      // 会话里已经有我们发过的内容：按已发送收尾，避免队列反复捞出来再试一次。
      if (result && result.skipped === 'conversation_sent') {
        logDebugEvent('inbox_conversation_already_sent', {
          jobKey,
          reason: result.reason || '',
          job: summarizeJobForDebug(record),
        }, 'warn');
        await this.markDone(record, `会话里已有我们发过的内容（${result.reason || '会话判重'}），按已发处理`);
        this.countSkip('duplicate');
        return 'skipped';
      }

      // 发送报错：只要已经发起过上传、或会话里已经有图，就按已发收尾，绝不撤销重试。
      // 撤销占位 = 下一轮再传一张，这正是"同一个 HR 收到 4 张简历图"的成因。
      if (result && result.error) {
        const hasImage = getConversationImageList().length > 0;
        const release = shouldReleaseClaimAfterError({ uploaded: Boolean(result.uploaded), hasImage });
        if (!release) {
          const reason = result.uploaded ? '已发起上传但结果未确认' : '会话里已有图片';
          await this.markDone(record, `${reason}，按已发处理（${result.error}）`);
          logDebugEvent('inbox_send_unconfirmed_keep_claim', {
            jobKey,
            uploaded: Boolean(result.uploaded),
            hasImage,
            message: result.error,
          }, 'warn');
          this.countSkip('unconfirmed');
          return 'skipped';
        }
        releaseResumeImageJobClaim(job);
        logDebugEvent('inbox_send_failed_retryable', { jobKey, message: result.error }, 'warn');
        this.countSkip('failed');
      }

      return 'skipped';
    },

    // 平台已经自动发过招呼，这里补的是用户自己配置的常用语，所以不做 platformGreeting 判断。
    async sendGreetingTextIfNeeded(job) {
      if (!config.sendGreetingText) return;
      try {
        const resolved = await GreetingService.resolveGreetingText(job);
        const text = normalizeMessageText(resolved && resolved.text);
        if (!text) return;
        // 只沟通模式下，平台点「沟通」时已经自动发过招呼语。如果脚本配的和平台发的是同一句，
        // 这里再发就成了"同一个 HR 连收两条一模一样的招呼语"——重复度极高，是最容易被判群发的特征。
        // 发放前先看当前会话：已经有这段文本就不发。
        const conversationText = compactForMatch(getCurrentConversationText());
        const targetText = compactForMatch(text);
        if (conversationText && targetText.length >= 6 && conversationText.includes(targetText)) {
          logDebugEvent('inbox_greeting_text_already_present', {
            job: summarizeJobForDebug(job),
            messageType: (resolved && resolved.messageType) || '',
          });
          return;
        }
        const beforeSend = await sendChatTextByEnter(text);
        await waitForMessageSent(text, beforeSend);
      } catch (error) {
        // 招呼语失败不阻塞图片：图片才是这个岗位的核心交付物。
        logDebugEvent('inbox_greeting_text_failed', {
          job: summarizeJobForDebug(job),
          message: error && error.message || String(error),
        }, 'warn');
      }
    },

    async markDone(record, message) {
      try {
        await Database.saveJobRecord(this.buildJob(record), {
          status: 'sent',
          sentAt: nowIso(),
          messageType: 'imageOnly',
          messagePreview: message,
          pageUrl: location.href,
        });
        await UI.refreshGreetedList();
      } catch (error) {
        console.warn('[ZhipinAuto] 消息页补发写记录失败', error);
      }
    },
  };

  // 招聘页沟通成功后打一下信号：localStorage 的写入会以 storage 事件的形式
  // 广播给同源的其它标签页（写入页自己收不到），正好用来叫醒消息页的监听器。
  function notifyInboxWatcher() {
    try {
      localStorage.setItem(APP.inboxPingKey, String(Date.now()));
    } catch (_) {}
  }

  // 消息页自动监听：一直盯着队列，招聘页一沟通完就自动补图片 + 追加语句。
  // 两路触发：storage 事件（跨标签页，立即）+ 定时轮询（兜底，间隔可配）。
  // 与一次性补发的区别只有三点：不写 RunState、支持空队列静默、批次之间保留监听状态。
  const InboxWatcher = {
    timer: 0,
    started: false,
    storageBound: false,
    // 连续空转次数：用来给兜底轮询退避，有活就归零。
    idleTicks: 0,

    start(reason) {
      // 监听属于「只沟通模式」的下半段：老流程（列表页直接跳聊天页发送）不能被它抢活。
      if (!config.listOnlyMode || !isChatPage() || !config.inboxWatchMode) return false;
      // 熔断冷却期内不接管：再补发只会加重处罚。
      if (getRiskCooldownRemainingSeconds() > 0) return false;
      if (this.started) return true;
      this.started = true;
      runtime.inboxWatchActive = true;
      runtime.inboxWatchManualStop = false;
      // 用户主动点「开始」= 新的一轮，单次补发额度重新计算；
      // 页面刷新/路由切换触发的 autoStart 不清零，否则"到顶就停"会被刷新绕过去。
      if (reason === 'manual') {
        InboxSession.reset();
        runtime.inboxQuotaStop = false;
      }
      this.idleTicks = 0;
      this.bindStorage();
      logDebugEvent('inbox_watch_start', {
        reason,
        intervalSeconds: Number(config.inboxWatchIntervalSeconds),
        minWaitSeconds: Number(config.inboxMinWaitSeconds),
        imageDelay: [Number(config.imageDelayMinSeconds), Number(config.imageDelayMaxSeconds)],
      });
      UI.setStatus(
        `消息页监听中（${config.inboxWatchIntervalSeconds} 秒兜底轮询，随机抖动）：招聘页一沟通，这里随机延迟后补图片`,
        'info',
      );
      this.tick('start');
      this.schedule();
      return true;
    },

    // 停掉定时器但保留“监听过”的状态判断，供 start/stop 复用。
    // schedule 用 setTimeout 链（需要随机间隔），两个清理函数都调一遍最稳。
    clearTimer() {
      if (this.timer) {
        clearTimeout(this.timer);
        clearInterval(this.timer);
        this.timer = 0;
      }
    },

    // 兜底轮询：间隔带 ±jitter% 随机；连续空转时按 pollIdleBackoff 逐步放慢，最多 4 倍。
    schedule() {
      this.clearTimer();
      const seconds = nextPollIntervalSeconds(config.inboxWatchIntervalSeconds, this.idleTicks);
      this.timer = setTimeout(() => {
        this.timer = 0;
        this.tick('timer');
      }, seconds * 1000);
    },

    // manual：用户按的「停止」，此时要记住“别再自动接管”，否则刷新一下又自己跑起来。
    stop(reason, options) {
      const manual = Boolean(options && options.manual);
      this.clearTimer();
      const wasStarted = this.started;
      this.started = false;
      runtime.inboxWatchActive = false;
      if (manual) runtime.inboxWatchManualStop = true;
      if (wasStarted) logDebugEvent('inbox_watch_stop', { reason, manual });
    },

    bindStorage() {
      if (this.storageBound) return;
      this.storageBound = true;
      pageWindow.addEventListener('storage', (event) => {
        if (!event || event.key !== APP.inboxPingKey) return;
        this.tick('notify');
      });
    },

    // 页面加载 / 刷新 / 路由切换后自动接管：只要开关开着、停在消息页、用户没按过停止。
    autoStart(reason) {
      if (!config.listOnlyMode || !config.inboxWatchMode || !isChatPage()) return false;
      if (this.started) return true;
      if (runtime.inboxWatchManualStop || runtime.stopRequested) return false;
      // 补发额度用完：不自动接管，等用户在消息页手动点「开始」重置本轮额度。
      if (runtime.inboxQuotaStop) return false;
      // 等聊天列表渲染出来再接管，否则第一轮必然读不到会话。
      setTimeout(() => this.start(reason || 'auto'), 1200);
      return true;
    },

    // 一次补发 = 一个批次。批次进行中不重入，避免通知和轮询各跑一遍。
    // 注意：所有 return 路径都由 finally 负责续上下一轮定时器，否则监听会"静默停摆"。
    async tick(reason) {
      if (!this.started || runtime.stopRequested) return;
      if (!isChatPage() || !config.listOnlyMode) return;
      if (runtime.automationLoopActive) {
        // 上一批还在发：过一会儿再看，别叠加批次。
        this.schedule();
        return;
      }

      try {
        // 熔断前置：消息页轮询每 60 秒最多扫一次页面文案，撞上验证码就先停。
        const riskReason = detectRiskChallengeThrottled();
        if (riskReason) {
          triggerRiskPause(riskReason);
          return;
        }

        await Database.open();
        const queue = await InboxService.loadQueue();
        if (!queue.length) {
          this.idleTicks += 1;
          return;
        }

        // 刚沟通的会话还没排进 BOSS 的消息列表，先等一会儿，避免每轮都白跑一次匹配。
        // 在此之上再叠一层「每条记录自己的随机延迟」：同样一个岗位要等 2~15 分钟不等，
        // 每条记录的延迟由它自己的哈希决定，轮询再多次也不会变，不会出现"越等越久"或"每次重抽"。
        const minWaitMs = Math.max(5, Number(config.inboxMinWaitSeconds) || 25) * 1000;
        const now = Date.now();
        const ready = queue.filter((record) => now - InboxService.timeOf(record) >= Math.max(minWaitMs, getRecordImageDelayMs(record)));
        if (!ready.length) {
          this.idleTicks += 1;
          const earliest = queue
            .map((record) => InboxService.timeOf(record) + getRecordImageDelayMs(record) - now)
            .sort((a, b) => a - b)[0];
          logDebugEvent('inbox_watch_waiting', {
            reason,
            pending: queue.length,
            nextInSeconds: Math.max(0, Math.ceil((earliest || 0) / 1000)),
          }, 'info');
          return;
        }
        this.idleTicks = 0;

        const result = await InboxService.run({ records: ready, fromWatcher: true });
        if (!this.started) return;
        if (result && typeof result.sentCount === 'number') {
          const pending = Math.max(0, queue.length - result.sentCount);
          UI.setStatus(
            `监听中：本轮已发 ${result.sentCount} 个${pending > 0 ? `，还有 ${pending} 个待补发` : ''}`,
            result.sentCount ? 'ok' : 'info',
          );
        }
      } catch (error) {
        console.warn('[ZhipinAuto] 消息页监听失败', error);
        logDebugEvent('inbox_watch_error', {
          reason,
          message: error && error.message || String(error),
        }, 'warn');
      } finally {
        // 批次跑完后重新排期（间隔随机 + 空转退避）；被主动停止时 started=false，不再续。
        if (this.started && !runtime.stopRequested) this.schedule();
        renderRiskUsage();
      }
    },
  };

  // 自动化状态机：list -> chat -> returning -> list。
  // list：遍历岗位卡片并点击沟通；chat：在聊天页发送问候；returning：发送后回到岗位列表。
  // BOSS 的沟通按钮会触发页面跳转，状态必须写入 localStorage，脚本重载后才能继续。
  const Automation = {
    // 手动点击“开始”后的入口：校验配置、初始化存储和索引，然后进入列表循环。
    async start() {
      if (runtime.automationLoopActive) return;

      // 风控冷却期内不允许启动：这是保护账号，不是故障。等时间过去，或者手动清掉冷却记录。
      const riskRemain = getRiskCooldownRemainingSeconds();
      if (riskRemain > 0) {
        const guard = readRiskGuard();
        UI.setStatus(
          `风控冷却中：还剩 ${formatCooldown(riskRemain)}（原因：${guard && guard.reason || '风控信号'}）。这段时间不要启动，避免二次处罚`,
          'error',
        );
        logDebugEvent('risk_cooldown_blocked', { remaining: riskRemain, reason: guard && guard.reason }, 'warn');
        return;
      }

      // 用户主动启动：先解除停止标记，否则下面写 active:true 会被停止闸门压回 false。
      runtime.stopRequested = false;
      // 代次 +1：上一轮还卡在 await 里的循环回来时会发现代次不符，直接退出。
      runtime.runEpoch = Number(runtime.runEpoch || 0) + 1;
      UI.unlockStatus();
      UI.saveFormToConfig();
      const validation = validateConfig();
      if (validation) {
        this.fatal(validation);
        return;
      }

      // 只沟通模式下，消息页点「开始」= 补发图片和追加语句。
      // 开了自动监听就转成常驻监听（内部会立刻跑一次），否则只跑这一轮。
      if (config.listOnlyMode && isChatPage()) {
        // 手动启动 = 新的一轮补发，单次额度重新计数（和招聘页「本轮沟通数」同源逻辑）。
        InboxSession.reset();
        if (!InboxWatcher.start('manual')) InboxService.run();
        else UI.setStatus('消息页监听已启动：招聘页一沟通，这里会自动延迟补图片', 'info');
        return;
      }

      UI.setRunning(true);
      UI.setStatus('正在准备自动沟通...', 'info');

      try {
        await Database.open();
        await Database.ensureStorageAvailable();
        await ContactedIndex.ensureReady();
        JobRepository.syncCards();
        // 开启图片补发却没有本地图片时直接拦截，避免运行后每个岗位都静默跳过。
        if (config.resumeImageEnabled) {
          const asset = await ResumeImageService.loadAsset();
          if (!asset || !asset.dataUrl) {
            this.fatal('已开启简历图片发送，但还没有选择图片');
            return;
          }
        }
      } catch (error) {
        this.fatal(error.message || String(error));
        return;
      }

      const startIndex = findSelectedCardIndex();
      const listUrl = getRestorableListUrl(location.href) || location.href;
      const listPosition = captureJobListPosition();
      // 同时冻结 active 标签和接口参数；仅保存列表 URL 无法区分“推荐”和具体求职期望。
      const listExpectationContext = captureActiveJobExpectationContext();
      // 一轮运行锁定同一个筛选 URL；先回扫顶部，再用岗位标识从上到下累计处理虚拟列表。
      RunState.save({
        active: true,
        phase: 'list',
        cursorIndex: Math.max(0, startIndex),
        sentCount: 0,
        processedKeys: [],
        scanPhase: 'seeking_top',
        scanNoProgressCount: 0,
        scanDiscoveredCount: 0,
        pendingJob: null,
        pendingJobKey: '',
        nextRunAt: null,
        nextDelaySeconds: null,
        pendingRawJob: null,
        chatButtonText: '',
        listUrl,
        listFilterSignature: makeJobListFilterSignature(listUrl),
        // BOSS 不会把“推荐/求职期望”标签写入 URL；单独冻结当前标签，返回列表后必须先恢复它。
        listExpectationContext,
        listScrollTop: listPosition.listScrollTop,
        listAnchorKey: listPosition.listAnchorKey,
        intentionalListRestoreAt: null,
        returnAttempts: 0,
        returnStartedAt: null,
        stopReason: '',
        pauseReason: '',
        listSnapshot: createJobListSnapshot(),
        chatOpenRetryCount: 0,
        listRefreshCount: 0,
        lastRefreshSentCount: null,
        refreshNoProgressCount: 0,
        // 跨页面防重复标记：平台招呼语标记和简历图片发送锁，避免重复打招呼/重复发图。
        platformGreetingSent: false,
        imageOnly: false,
        // 注意：这里绝不能重置 resumeImageSentKeys。以前在这里写 []，每点一次「开始」
        // 就把「哪些岗位已经发过图」全忘了，消息页监听于是会把旧岗位再发一遍。
        // 发送台账现在单独存在 APP.resumeSentKey（ResumeImageSentStore），跨轮次保留。
        resumeImageSendingKey: '',
        resumeImageSendingAt: 0,
        // 上一轮的工作标签页令牌必须清掉，否则新的一轮会以为任务已被别处认领而卡住。
        pendingTab: null,
        // 上一轮的归属标签页也要清掉：否则本轮 resumeIfNeeded 会因为“任务归别人”直接不跑。
        ownerTabId: '',
        startedAt: nowIso(),
      });

      runtime.stopRequested = false;
      this.runListLoop('start');
    },

    // 停止自动化：写入 RunState，并解锁 UI。
    stop(reason, options) {
      // 消息页的空闲监听可以单独停：不写 RunState，免得把招聘页那边正在跑的 active 一起抹掉。
      // 批次正在发送时（automationLoopActive）不走这条，按完整停止处理。
      if (isChatPage() && InboxWatcher.started && !runtime.automationLoopActive) {
        InboxWatcher.stop(reason || '已停止', { manual: Boolean(options && options.manual) });
        UI.setRunning(false);
        if (options && options.manual) UI.lockStatus('消息页监听已停止', 'warn');
        return;
      }

      runtime.stopRequested = true;
      runtime.automationLoopActive = false;
      // 停止也要掐掉消息页监听，否则停了之后定时器还在后台盯着队列。
      InboxWatcher.stop(reason || '已停止', { manual: Boolean(options && options.manual) });
      // 代次 +1：把当前还在跑的循环判为过期，避免它们回来继续。
      runtime.runEpoch = Number(runtime.runEpoch || 0) + 1;
      logStopEvent('stop', reason, options);
      RunState.stop(reason || '已停止');
      // 顺手清掉工作标签页令牌和归属：否则停止后残留的令牌会让下一次恢复流程继续认领这一单。
      RunState.patch({ pendingTab: null, ownerTabId: '' });
      UI.setRunning(false);
      renderRiskUsage();
      if (options && options.manual) {
        UI.lockStatus('已停止', 'warn');
      } else {
        UI.unlockStatus();
        UI.setStatus(reason || '已停止', 'warn');
      }
    },

    // 暂停自动化：保留当前状态给用户判断，但不再自动继续。
    pause(reason) {
      runtime.stopRequested = true;
      runtime.automationLoopActive = false;
      runtime.runEpoch = Number(runtime.runEpoch || 0) + 1;
      logStopEvent('pause', reason);
      UI.unlockStatus();
      RunState.pause(reason || '已暂停');
      RunState.patch({ pendingTab: null, ownerTabId: '' });
      UI.setRunning(false);
      UI.setStatus(reason || '已暂停', 'warn');
    },

    // 判断当前标签页是否是列表页打开的工作标签页，并原子认领本次发送任务。
    // 认领成功后把状态从 opening 改成 working，其他标签页再看到就不会重复发送。
    tryClaimWorkerTab(state) {
      const tab = state && state.pendingTab;
      if (!tab || tab.status !== 'opening') return false;
      if (!state.pendingJob || !isChatPage()) return false;

      // 关键判据：本页 tabId 必须和发起页不同，才说明这是“被打开的新标签页”。
      // 同标签页跳转进来的聊天页 tabId 不变，必须走原来的聊天页恢复流程。
      if (tab.starterTabId && tab.starterTabId === runtime.tabId) return false;
      // 老版本写入的令牌没有 starterTabId：退回 opener / 会话历史判断，避免旧状态卡住。
      if (!tab.starterTabId) {
        const openedByPage = Boolean(pageWindow.opener && !pageWindow.opener.closed);
        const freshHistory = Number(pageWindow.history.length) <= 1;
        if (!openedByPage && !freshHistory) return false;
      }

      const jobKey = getResumeImageJobKey(state.pendingJob);
      if (tab.jobKey && jobKey && tab.jobKey !== jobKey) return false;

      const workerId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      RunState.patch({
        // 认领成功后这一单归本标签页：别的标签页（包括慢启动的重复页）看到归属不同就什么都不做。
        ownerTabId: runtime.tabId,
        pendingTab: Object.assign({}, tab, { status: 'working', workerId, workerAt: Date.now() }),
      });

      // 回读确认自己抢到了：两个标签页同时认领时只有一个能拿到自己的 workerId。
      const claimed = (RunState.load() || {}).pendingTab || {};
      if (claimed.workerId !== workerId) return false;

      logDebugEvent('worker_tab_claimed', {
        workerId,
        token: tab.token,
        jobKey,
        job: summarizeJobForDebug(state.pendingJob),
      });
      return true;
    },

    // 工作标签页收尾：写记录 -> 通知列表页 -> 关掉自己。
    // 列表页只负责推进游标，列表 DOM 全程没有重新加载，所以筛选条件和滚动位置都还在。
    async finishWorkerTab(pendingJob, options) {
      const state = RunState.load() || {};
      const tab = state.pendingTab || {};
      const failed = Boolean(options && options.error);
      const message = options && options.message || '';

      if (!failed && pendingJob) {
        try {
          const record = await Database.saveJobRecord(pendingJob, {
            status: 'sent',
            sentAt: nowIso(),
            messageType: options && options.messageType || 'platformGreeting',
            messagePreview: options && options.messagePreview || '',
            chatButtonText: state.chatButtonText,
            pageUrl: location.href,
          });
          UI.upsertGreetedRecord(record);
        } catch (error) {
          console.warn('[ZhipinAuto] 工作标签页写记录失败', error);
        }
      }

      RunState.patch({
        pendingTab: Object.assign({}, tab, {
          status: failed ? 'failed' : 'done',
          message: message || '',
          finishedAt: Date.now(),
        }),
        // 岗位和防重复标记由列表页在拿到 done 后统一清理，这里只记录结果，避免两边抢着写。
        platformGreetingSent: false,
        imageOnly: false,
      });
      logDebugEvent(failed ? 'worker_tab_failed' : 'worker_tab_finished', {
        token: tab.token,
        message,
        job: summarizeJobForDebug(pendingJob),
      }, failed ? 'warn' : 'info');

      UI.setStatus(failed ? `工作标签页结束：${message || '发送失败'}` : '发送完成，正在关闭标签页...', failed ? 'warn' : 'ok');

      // 把焦点交还列表页再关自己，否则用户会停留在"一个已经关掉的标签页"的空白状态。
      try {
        if (pageWindow.opener && !pageWindow.opener.closed) {
          pageWindow.opener.focus();
        }
      } catch (_) {}
      await sleep(600);
      try {
        pageWindow.close();
      } catch (_) {}
      await sleep(300);
      if (!pageWindow.closed) {
        // 兜底：如果本页 tabId 和发起页相同，说明这根本不是新标签页（是同一页被误判），
        // 那就别停在这里，导航回岗位列表继续跑。
        const isOtherTab = Boolean(tab.starterTabId) && tab.starterTabId !== runtime.tabId;
        if (!isOtherTab) {
          // 但用户可能已经按了停止：此时绝不能回列表重新拉起循环，否则等于“停了又跑”。
          const latest = RunState.load() || {};
          if (!latest.active || latest.phase === 'stopped' || latest.phase === 'paused') {
            runtime.workerMode = false;
            UI.setRunning(false);
            UI.setStatus(latest.stopReason || latest.pauseReason || '已停止', 'warn');
            return;
          }
          runtime.workerMode = false;
          UI.setStatus('发送完成，正在返回岗位列表...', 'ok');
          await this.completeReturnToList(latest, 'worker-tab-not-closable');
          return;
        }
        // 确认是另一个标签页但浏览器拒绝关闭：提示用户手动关。
        // 注意这里绝不能导航去岗位列表，否则用户会看到「又跳到了一个新标签页」。
        UI.setStatus('发送完成，本标签页无法自动关闭，请手动关闭（岗位列表已继续运行）', 'warn');
      }
    },

    // 页面加载、pageshow 或路由切换时调用，根据 RunState 恢复 list/chat/returning 阶段。
    async resumeIfNeeded(reason) {
      let state = RunState.load();
      if (!state || !state.active || runtime.automationLoopActive || runtime.resumeInProgress) return;
      // 本页用户已经按过“停止”：任何 pageshow / 路由变化都不再触发恢复。
      if (runtime.stopRequested) return;
      // 熔断冷却期内不恢复：刷新/切页签都不该把自动化重新拉起来。
      if (getRiskCooldownRemainingSeconds() > 0) return;
      runtime.resumeInProgress = true;

      try {
        // 先抢占恢复锁，再异步初始化；防止 boot/pageshow 同时穿过 automationLoopActive 检查。
        await Database.open();
        await Database.ensureStorageAvailable();
        await ContactedIndex.ensureReady();
        state = RunState.load();
        if (!state || !state.active) return;

        // 工作标签页任务是“一次性”的，但要分三种情况：
        //   fallback + 本页就是发起页 → 列表页自己回落，清掉令牌按普通聊天页流程继续；
        //   working / done / failed → 这单已经被别的标签页认领或结束，本页一律不动；
        //   其它 + 停在列表页 → 过期令牌，清掉重来。
        const pendingTab = state.pendingTab;
        const pendingTabStatus = pendingTab && pendingTab.status;
        if (pendingTabStatus && pendingTabStatus !== 'opening') {
          const sameAsStarter = !pendingTab.starterTabId || pendingTab.starterTabId === runtime.tabId;
          if (pendingTabStatus === 'fallback' && sameAsStarter) {
            RunState.patch({ pendingTab: null });
          } else if (isJobListRoute()) {
            RunState.patch({ pendingTab: null });
          } else {
            logDebugEvent('resume_skipped_worker_task', {
              reason,
              pendingTabStatus,
              sameAsStarter,
            }, 'warn');
            return;
          }
        }

        // 任务已经归别的标签页所有（例如列表页刚跳进聊天页、用户又开了一个重复标签页）：
        // 本页什么都不做，避免同一个岗位被两个标签页各发一遍。
        if (state.ownerTabId && state.ownerTabId !== runtime.tabId) {
          logDebugEvent('resume_skipped_owner_tab', {
            reason,
            ownerTabId: state.ownerTabId,
            tabId: runtime.tabId,
          }, 'warn');
          return;
        }

        // 这里不再重置 stopRequested：用户按过“停止”就必须保持停止，
        // 之前的写法会在 resumeIfNeeded 里把标记清掉，等于自己解除了停止。
        UI.setRunning(true);

        // 工作标签页：由列表页新开出来的聊天标签页，认领后只负责发送，发完自关。
        // 认领必须放在 returning/list 判断之前，否则会被当成普通聊天页恢复。
        if (this.tryClaimWorkerTab(state)) {
          runtime.workerMode = true;
          UI.setStatus('工作标签页：正在发送招呼语与简历图片...', 'info');
          this.continueFromChat(reason || 'worker-tab');
          return;
        }

        if (state.phase === 'returning') {
          runtime.automationLoopActive = true;
          UI.setStatus('正在恢复返回岗位列表...', 'info');
          await this.completeReturnToList(state, reason || 'returning');
          return;
        }

        if ((state.phase === 'chat' || isChatPage()) && state.pendingJob) {
          this.continueFromChat(reason);
          return;
        }

        if (state.phase === 'chat' && !state.pendingJob) {
          this.fatal('运行状态缺少待沟通岗位，请重新启动脚本');
          return;
        }

        // 只沟通模式下不应该出现在聊天页（除非用户手动点进来）：回岗位列表继续，别在聊天页空等。
        if (config.listOnlyMode && isChatPage()) {
          runtime.automationLoopActive = true;
          UI.setStatus('检测到停留在聊天页，正在返回岗位列表...', 'warn');
          await this.completeReturnToList(state, reason || 'list-only-stray-chat');
          return;
        }

        this.runListLoop(reason);
      } catch (error) {
        runtime.automationLoopActive = false;
        this.fatal(error.message || String(error));
      } finally {
        runtime.resumeInProgress = false;
      }
    },

    // 列表页主循环：按稳定岗位标识处理卡片，直到停止、达到上限或列表结束。
    async runListLoop(reason) {
      if (runtime.automationLoopActive) return;
      // 已经按过“停止”：连 UI 运行态都不要点亮，否则面板又会显示“运行中”，
      // 用户以为没停住，只能反复再按一遍。
      if (runtime.stopRequested) return;

      // 记住本轮代次：停止或重新启动时代次会变，这个循环就自动作废。
      const loopEpoch = runtime.runEpoch;

      runtime.automationLoopActive = true;
      UI.setRunning(true);
      UI.setStatus(`自动沟通运行中：${reason || 'list'}`, 'info');

      try {
        // 列表页先等 DOM 卡片和接口数据都就绪，DOM 负责点击，接口数据负责准确记录岗位字段。
        await waitForElement('li.job-card-box', getWaitTimeout(), '岗位列表');
        // 每次进入/恢复列表循环都复核冻结的求职期望，不能只依赖启动时的 active 类。
        await ensureFrozenJobExpectationContext(RunState.load(), 'list-loop');
        await JobRepository.waitForApiData(1800);
        JobRepository.syncCards();

        // 状态被外部写掉时的自愈次数上限：一直被人踩就别硬撑，停下来并说清楚。
        let stateRestoreCount = 0;

        while (!runtime.stopRequested && loopEpoch === runtime.runEpoch) {
          const state = RunState.load();
          if (!state || !state.active) {
            // RunState 存在 localStorage 里，多个标签页共用。真正的停止一定会把 phase 改成
            // stopped/paused；只有 active 变 false、phase 还是 list，说明是别的页面/残留写入把状态踩了。
            // 以前这里直接 break —— 表现就是「运行着运行着停了」，面板也不说原因。
            const intentional = !state
              || runtime.stopRequested
              || state.phase === 'stopped'
              || state.phase === 'paused';

            if (intentional) {
              logDebugEvent('list_loop_state_stopped', {
                phase: state && state.phase,
                stopReason: state && state.stopReason,
                pauseReason: state && state.pauseReason,
              }, 'warn');
              if (state && (state.stopReason || state.pauseReason)) {
                UI.setStatus(`已停止：${state.stopReason || state.pauseReason}`, 'warn');
              }
              break;
            }

            stateRestoreCount += 1;
            logDebugEvent('list_loop_state_restored', {
              phase: state.phase,
              attempt: stateRestoreCount,
              tabId: runtime.tabId,
            }, 'warn');
            if (stateRestoreCount > 3) {
              this.stop('运行状态被其它标签页反复重置，已停止');
              break;
            }
            RunState.patch({ active: true });
            UI.setStatus('运行状态被其它标签页重置，已自动恢复继续运行', 'warn');
            continue;
          }

          if (Number(config.maxCount) > 0 && Number(state.sentCount || 0) >= Number(config.maxCount)) {
            this.stop(`已达到最大沟通数：${config.maxCount}`);
            break;
          }

          // 风控节奏：单次/每日限额。计数只包含"沟通成功"的岗位，
          // 被条件筛选掉的岗位在 skipJobConditionFilter 里就返回了，不会进 sentCount / DailyStats。
          const greetLimit = evaluateGreetLimit({
            sentCount: state.sentCount,
            sessionLimit: config.sessionGreetLimit,
            dailyCount: DailyStats.load().greeted,
            dailyLimit: config.dailyGreetLimit,
          });
          if (greetLimit) {
            logDebugEvent('greet_limit_stop', {
              kind: greetLimit.kind,
              message: greetLimit.message,
              sentCount: Number(state.sentCount || 0),
              dailyGreeted: DailyStats.load().greeted,
            }, 'warn');
            this.stop(greetLimit.message);
            break;
          }

          // 熔断：撞上验证码/异常提示立刻停，冷却期内不接受启动。每 60 秒最多扫一次页面。
          const riskReason = detectRiskChallengeThrottled();
          if (riskReason) {
            triggerRiskPause(riskReason);
            break;
          }

          runtime.pendingJobDelay = false;
          const processed = await this.processNextCard(state);
          if (processed === 'navigating') return;
          if (processed === 'done') {
            // 当前虚拟列表扫完后可整页刷新续跑；达到刷新上限或关闭开关时才真正停止。
            const refreshed = await this.refreshListAfterExhausted();
            if (refreshed) return;
            this.stop('没有更多符合条件的岗位');
            break;
          }

          // 真正点过沟通（只沟通模式就是不跳页的那条路径）：必须按面板设置的间隔走，
          // 并且保留长休息概率。以前这里只有 250~900ms 抖动，所以只沟通模式点得飞快。
          if (runtime.pendingJobDelay) {
            runtime.pendingJobDelay = false;
            const delaySeconds = nextAutomationDelaySeconds();
            UI.setStatus(`已沟通，等待 ${delaySeconds} 秒后继续下一个岗位...`, 'info');
            await this.waitBetweenJobs(delaySeconds);
            continue;
          }

          // 这里只发生在跳过/过滤后的下一次扫描，中间没有真实沟通，用短抖动即可，避免空等拖慢筛选。
          const waitMs = 250 + Math.round(Math.random() * 650);
          await sleep(waitMs);
        }
      } catch (error) {
        // 平台限制（今日沟通次数上限等）是“暂停”而不是脚本出错，没必要弹 alert 吓人。
        if (error && error.zhipinAutoPause) {
          this.pause(error.message || '平台限制，已暂停');
          return;
        }
        this.fatal(error.message || String(error));
      } finally {
        runtime.automationLoopActive = false;
        const state = RunState.load();
        UI.setRunning(Boolean(state && state.active && !runtime.stopRequested));
      }
    },

    // 两次真实沟通之间的等待。分段 sleep 并每段检查停止标记：
    // 间隔可能有几十秒（长休息），按停止后不该再傻等。
    async waitBetweenJobs(seconds) {
      const deadline = Date.now() + Math.max(0, Number(seconds) || 0) * 1000;
      while (Date.now() < deadline) {
        if (runtime.stopRequested) return false;
        await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
      }
      return !runtime.stopRequested;
    },

    // 处理下一个未扫描岗位：岗位标识负责去重，滚动窗口只负责提供当前可点击的 DOM 卡片。
    async processNextCard(state) {
      let currentState = state || RunState.load() || {};
      if (!runtime.jobPool.length) {
        await JobRepository.waitForApiData(1200);
      }

      if (currentState.scanPhase !== 'scanning_down') {
        UI.setStatus('正在向上恢复岗位列表顶部...', 'info');
        await scanJobListToTop();
        currentState = RunState.patch({
          scanPhase: 'scanning_down',
          scanNoProgressCount: 0,
          cursorIndex: 0,
          listScrollTop: 0,
        });
      }

      while (!runtime.stopRequested) {
        currentState = RunState.load() || currentState;
        const processedKeys = getProcessedJobKeySet(currentState);
        const entries = getVisibleJobScanEntries();
        const discoveredKeys = new Set(entries.map((entry) => entry.key).filter(Boolean));
        const nextEntry = entries.find((entry) => entry.key && !processedKeys.has(entry.key));

        RunState.patch({
          scanDiscoveredCount: Math.max(
            Number(currentState.scanDiscoveredCount || 0),
            processedKeys.size + Array.from(discoveredKeys).filter((key) => !processedKeys.has(key)).length,
          ),
        });

        if (!nextEntry) {
          const loaded = await scrollAndWaitForMore(discoveredKeys);
          const latestState = RunState.load() || currentState;
          const noProgressCount = loaded ? 0 : Number(latestState.scanNoProgressCount || 0) + 1;
          RunState.patch(Object.assign({ scanNoProgressCount: noProgressCount }, captureJobListPosition()));
          if (!loaded && noProgressCount >= 3) return 'done';
          continue;
        }

        const { card, job, domInfo, key } = nextEntry;
        const cursorIndex = Math.max(Number(currentState.cursorIndex || 0), processedKeys.size);
        logDebugEvent('process_card', {
          cursorIndex,
          scanKey: key,
          processedCount: processedKeys.size,
          job: summarizeJobForDebug(job),
          domInfo: summarizeDomInfoForDebug(domInfo),
          listState: getDebugListState(),
        });

        // 公司筛选、黑名单和已沟通跳过都在点击沟通前完成，减少无意义的详情页/聊天页跳转。
        if (!companyMatches(job.company || domInfo.company)) {
          RunState.patch(buildProcessedJobPatch(currentState, job, domInfo, captureJobListPosition(job)));
          continue;
        }

        const blacklistDecision = findCompanyBlacklistMatch(job, domInfo.company);
        if (blacklistDecision) {
          await this.skipCompanyBlacklist(job, cursorIndex, blacklistDecision, domInfo);
          return 'processed';
        }

        // 列表接口已带薪资/学历/经验/规模，先做一次快速筛选，避免为不匹配岗位点击卡片和抓详情。
        const preFilterDecision = evaluateJobConditionFilters(job, { includeKeywords: false });
        if (!preFilterDecision.ok) {
          await this.skipJobConditionFilter(job, cursorIndex, preFilterDecision, domInfo);
          return 'processed';
        }

        if (config.skipContacted && ContactedIndex.has(job)) {
          UI.setStatus(`本地记录已沟通，跳过：${job.jobName || ''} / ${job.company || ''}`, 'warn');
          await Database.saveJobRecord(job, {
            status: 'skipped_local_contacted',
            listIndex: cursorIndex,
            skippedAt: nowIso(),
            pageUrl: location.href,
          });
          RunState.patch(buildProcessedJobPatch(currentState, job, domInfo, captureJobListPosition(job)));
          scrollAheadByJobKey(key);
          return 'processed';
        }

        return this.communicateWithCard(card, job, cursorIndex, domInfo);
      }

      return 'done';
    },

    // 公司黑名单命中时记录跳过原因并推进游标；该状态不会加入已沟通判重集合。
    async skipCompanyBlacklist(job, cursorIndex, decision, domInfo) {
      const rule = decision && decision.rule || {};
      const matchedCompany = normalizeText(decision && decision.company) || getDisplayCompany(job) || '未知公司';
      const modeLabel = getCompanyMatchModeLabel(rule.mode);
      UI.setStatus(`公司黑名单命中，跳过：${matchedCompany}`, 'warn');
      logDebugEvent('skip_company_blacklist', {
        cursorIndex,
        matchedCompany,
        rule: {
          mode: rule.mode,
          modeLabel,
          value: rule.value,
        },
        job: summarizeJobForDebug(job),
      }, 'warn');
      await Database.saveJobRecord(job, {
        status: 'skipped_blacklist',
        listIndex: cursorIndex,
        skippedAt: nowIso(),
        skipReason: 'company_blacklist',
        blacklistMode: rule.mode,
        blacklistModeLabel: modeLabel,
        blacklistValue: rule.value,
        blacklistMatchedCompany: matchedCompany,
        pageUrl: location.href,
      });
      const state = RunState.load() || {};
      const scanKey = getJobScanKey(job, domInfo);
      RunState.patch(buildProcessedJobPatch(
        Object.assign({}, state, { pendingJobKey: scanKey || state.pendingJobKey || '' }),
        job,
        domInfo,
        Object.assign(captureJobListPosition(job), { pendingJobKey: '' }),
      ));
      scrollAheadByJobKey(scanKey);
      return 'processed';
    },

    // 岗位条件筛选命中时记录跳过原因并推进游标；该岗位不会进入聊天页。
    async skipJobConditionFilter(job, cursorIndex, decision, domInfo) {
      const message = decision && decision.message || '岗位条件不匹配';
      UI.setStatus(`岗位条件不匹配，跳过：${job.jobName || ''}（${message}）`, 'warn');
      logDebugEvent('skip_job_condition_filter', {
        cursorIndex,
        filterType: decision && decision.type,
        message,
        job: summarizeJobForDebug(job),
      }, 'warn');
      await Database.saveJobRecord(job, {
        status: 'skipped_job_filter',
        listIndex: cursorIndex,
        skippedAt: nowIso(),
        skipReason: 'job_condition_filter',
        filterType: decision && decision.type || '',
        filterMessage: message,
        pageUrl: location.href,
      });

      const scanKey = getJobScanKey(job, domInfo);
      const state = Object.assign({}, RunState.load() || {}, { pendingJobKey: scanKey });
      RunState.patch(buildProcessedJobPatch(
        state,
        job,
        domInfo,
        Object.assign(captureJobListPosition(job), { pendingJobKey: '' }),
      ));
      scrollAheadByJobKey(scanKey);
      return 'processed';
    },

    // 只沟通模式：点「沟通」→ 平台自动发招呼语并弹「已向BOSS发送消息」→ 点「留在本页」→ 留在列表页。
    // 图片和追加语句不在这里发，岗位记为待补发，由消息页按时间顺序补。
    async communicateListOnly(job, chatButton, cardDomInfo, cursorIndex, scanKey, buttonText) {
      // 不允许多开标签页：这条路径必须在当前页完成，且不能离开列表。
      // 点下去之前先补 80~350ms 的瞄准停顿，让「发现按钮 → 点击」的间隔不是一个常数。
      await humanAimDelay();
      clickElement(chatButton);
      // 点过沟通就标记一下：外层循环据此套用面板设置的最小/最大间隔（含长休息），
      // 否则只沟通模式会退化成 250~900ms 的短抖动，看起来就是"点得特别快"。
      runtime.pendingJobDelay = true;
      logDebugEvent('list_only_clicked', {
        cursorIndex,
        job: summarizeJobForDebug(job),
        chatButtonText: buttonText,
        chatLinkHref: findChatLinkHref(chatButton),
      });

      const outcome = await this.waitForListOnlyOutcome();
      if (outcome.reason === 'stopped') return 'processed';

      if (outcome.reason === 'navigated') {
        // 点完还是跳到聊天页：说明 BOSS 的自动打招呼没生效，这个模式没法保证“只沟通”。
        UI.renderResumeImageResult(false, '点沟通后仍跳转到聊天页');
        logDebugEvent('list_only_navigated', {
          job: summarizeJobForDebug(job),
          href: location.href,
        }, 'warn');
        this.pause('还是跳转到聊天页了：请先在 BOSS 设置里打开「自动打招呼」（招呼语可填你常用那句），然后重新启动');
        return 'processed';
      }

      if (outcome.reason === 'hard_limit') {
        throw createPauseError(formatBossDialogPauseMessage(outcome.dialog));
      }

      // 沟通成立：记录为“已打招呼、待补发图片与追加语句”，消息页按这个状态和时间捞出来处理。
      await Database.saveJobRecord(job, {
        status: 'greeted_pending_resume',
        listIndex: cursorIndex,
        greetedAt: nowIso(),
        chatButtonText: buttonText,
        platformGreeting: outcome.reason === 'greeting_sent',
        pageUrl: location.href,
      });

      UI.setStatus(
        outcome.reason === 'greeting_sent'
          ? `已沟通（平台已发招呼语），待消息页补发图片：${job.jobName || ''}`
          : `已点击沟通，未检测到平台弹窗，请确认 BOSS「自动打招呼」已开启：${job.jobName || ''}`,
        outcome.reason === 'greeting_sent' ? 'info' : 'warn',
      );
      if (outcome.reason !== 'greeting_sent') {
        logDebugEvent('list_only_no_dialog', {
          job: summarizeJobForDebug(job),
          chatButtonText: buttonText,
          href: location.href,
        }, 'warn');
      }

      const state = Object.assign({}, RunState.load() || {}, { pendingJobKey: scanKey });
      // 记一次"沟通成功"（不符合条件的岗位在筛选阶段就返回了，不会走到这里）。
      DailyStats.bump('greeted');
      RunState.patch(buildProcessedJobPatch(state, job, cardDomInfo, Object.assign(
        captureJobListPosition(job),
        {
          pendingJobKey: '',
          platformGreetingSent: false,
          imageOnly: false,
          pendingJob: null,
          pendingRawJob: null,
          // 只沟通模式没有 finishPlatformGreeting 帮忙累加，这里自己记一次，
          // 否则「最大沟通数」永远不会触发。
          sentCount: Number(state.sentCount || 0) + 1,
        },
      )));
      // 叫醒消息页的监听器：它读到这条记录就会自己去补图片和追加语句。
      notifyInboxWatcher();
      scrollAheadByJobKey(scanKey);
      return 'processed';
    },

    // 等待“只沟通”的结果：优先看到平台招呼语弹窗（点“留在本页”），其次判断是否被导航走。
    async waitForListOnlyOutcome(timeoutMs) {
      const deadline = Date.now() + Math.max(2500, Number(timeoutMs || 0) || getWaitTimeout() * 1000);

      while (Date.now() < deadline) {
        if (runtime.stopRequested) return { reason: 'stopped' };
        if (isChatPage()) return { reason: 'navigated' };

        const dialog = findBossPlatformDialog();
        if (dialog && dialog.kind === 'hard_limit') return { reason: 'hard_limit', dialog };
        if (dialog && dialog.kind === 'greeting_sent') {
          // 复用现有弹窗处理：点主动作「留在本页」，不进入聊天页。
          inspectBossPlatformDialog({ dismissSoft: true });
          return { reason: 'greeting_sent', dialog };
        }
        if (dialog && dialog.kind === 'soft_reminder') {
          inspectBossPlatformDialog({ dismissSoft: true });
        }
        await sleep(200);
      }

      return { reason: isChatPage() ? 'navigated' : 'no_dialog' };
    },

    // 点开卡片后，右侧详情没有在等待上限内切成目标岗位：先记录现场并重试一次点击，
    // 还是不行就判定这个岗位打不开，交给调用方跳过。
    // 以前这里直接抛错 → fatal → 整轮停掉，一个慢详情就能把整个海投打断。
    async resolveJobDetailForChat(card, job, cursorIndex) {
      const firstTimeout = Math.max(6000, getWaitTimeout() * 1000);
      try {
        return { job, ready: await waitForJobCommunicationDetail(job, firstTimeout) };
      } catch (error) {
        logDebugEvent('job_detail_wait_timeout', {
          cursorIndex,
          attempt: 1,
          timeout: firstTimeout,
          message: error && error.message || String(error),
          diagnose: collectJobDetailDiagnosis(job),
          job: summarizeJobForDebug(job),
        }, 'warn');
      }

      if (runtime.stopRequested) return { job, ready: null };

      // 列表重渲染经常把第一次点击吃掉：卡片节点已被替换，手里的 card 是旧节点，
      // 点上去没有反应，右侧还停在上一份详情，标题一直对不上。
      const scanKey = getJobScanKey(job);
      const freshEntry = scanKey
        ? getVisibleJobScanEntries().find((entry) => entry.key === scanKey)
        : null;
      const targetCard = freshEntry && freshEntry.card || card;
      UI.setStatus(`岗位详情未就绪，重试打开：${job.jobName || ''}`, 'warn');
      targetCard.scrollIntoView({ block: 'center', inline: 'nearest' });
      await sleep(300);
      clickElement(targetCard);

      const retryResourceStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      const retryApiDetail = await JobRepository.waitForJobDetail(
        job,
        Math.min(3000, Math.max(2000, getWaitTimeout() * 500)),
        retryResourceStartedAt,
        { includeHtml: false, forceApiFetch: true },
      );
      if (retryApiDetail) job = mergeJobInfo(job, retryApiDetail);

      const retryTimeout = Math.max(4000, getWaitTimeout() * 800);
      try {
        return { job, ready: await waitForJobCommunicationDetail(job, retryTimeout) };
      } catch (retryError) {
        logDebugEvent('job_detail_wait_timeout', {
          cursorIndex,
          attempt: 2,
          timeout: retryTimeout,
          message: retryError && retryError.message || String(retryError),
          diagnose: collectJobDetailDiagnosis(job),
          job: summarizeJobForDebug(job),
        }, 'warn');
        return { job, ready: null };
      }
    },

    // 详情始终打不开时只跳过这一个岗位：记一条 skipped_detail_timeout 并推进游标，
    // 与公司黑名单/条件筛选的跳过路径保持一致，整轮继续跑。
    async skipJobDetailTimeout(job, cursorIndex, domInfo, scanKey) {
      UI.setStatus(`岗位详情未就绪，跳过：${job.jobName || '未知岗位'}`, 'warn');
      logDebugEvent('skip_job_detail_timeout', {
        cursorIndex,
        scanKey,
        job: summarizeJobForDebug(job),
        diagnose: collectJobDetailDiagnosis(job),
      }, 'warn');
      await Database.saveJobRecord(job, {
        status: 'skipped_detail_timeout',
        listIndex: cursorIndex,
        skippedAt: nowIso(),
        skipReason: 'job_detail_timeout',
        pageUrl: location.href,
      });
      const state = Object.assign({}, RunState.load() || {}, { pendingJobKey: scanKey });
      RunState.patch(buildProcessedJobPatch(
        state,
        job,
        domInfo,
        Object.assign(captureJobListPosition(job), { pendingJobKey: '' }),
      ));
      scrollAheadByJobKey(scanKey);
      runtime.pendingJobDelay = false;
      return 'processed';
    },

    // 单个岗位的沟通流程：选中卡片、补详情、保存 clicked、点击沟通按钮。
    async communicateWithCard(card, job, cursorIndex, initialDomInfo) {
      // 停止是在异步流程中间按下的：这里先拦一道，别让“补详情”结束时又去点沟通。
      if (runtime.stopRequested) return 'processed';

      const cardDomInfo = initialDomInfo || extractCardInfo(card);
      const scanKey = getJobScanKey(job, cardDomInfo);
      UI.setStatus(`选择岗位：${job.jobName || '未知岗位'} / ${job.company || '未知公司'}`, 'info');
      logDebugEvent('communicate_start', {
        cursorIndex,
        job: summarizeJobForDebug(job),
        domInfo: summarizeDomInfoForDebug(cardDomInfo),
        runState: RunState.load(),
        listState: getDebugListState(),
      });

      card.scrollIntoView({ block: 'center', inline: 'nearest' });
      const detailResourceStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      // 先点岗位卡片让右侧详情刷新，再从详情接口/DOM 里补充岗位信息。
      clickElement(card);

      const apiDetail = await JobRepository.waitForJobDetail(
        job,
        Math.min(3200, getWaitTimeout() * 1000),
        detailResourceStartedAt,
        { includeHtml: false, forceApiFetch: true },
      );
      if (apiDetail) job = mergeJobInfo(job, apiDetail);
      // 接口详情先补全岗位 ID，再等待右侧标题和对应沟通按钮稳定，防止误点上一张卡片的残留按钮。
      // 详情没切成目标岗位时会先重试一次点击；仍然失败就跳过本岗位，不再让整轮 fatal 停摆。
      const detailOutcome = await this.resolveJobDetailForChat(card, job, cursorIndex);
      job = detailOutcome.job;
      if (!detailOutcome.ready) {
        return this.skipJobDetailTimeout(job, cursorIndex, cardDomInfo, scanKey);
      }
      const detailReady = detailOutcome.ready;
      const chatButton = detailReady.chatButton;
      const domDetail = detailReady.detail;
      const buttonText = normalizeText(chatButton.innerText || chatButton.textContent || '');
      logDebugEvent('chat_button_found', {
        cursorIndex,
        buttonText,
        buttonHref: chatButton.getAttribute('href'),
        buttonKa: chatButton.getAttribute('ka'),
        detailJobName: domDetail.jobName,
        job: summarizeJobForDebug(job),
      });
      job = mergeJobInfo(job, domDetail);
      if (apiDetail && !getDisplayBossActiveTime(job) && domDetail.bossActiveTimeDesc) {
        job = mergeJobInfo(job, {
          bossActiveTimeDesc: domDetail.bossActiveTimeDesc,
          bossOnline: domDetail.bossOnline,
        });
      }
      job = await enrichBossActiveInfoForFilter(job);
      logDebugEvent('job_detail_merged_before_chat', {
        cursorIndex,
        job: summarizeJobForDebug(job),
        apiDetail: summarizeJobForDebug(apiDetail),
        domDetail: summarizeJobForDebug(domDetail),
      });

      const blacklistDecision = findCompanyBlacklistMatch(job);
      if (blacklistDecision) {
        return this.skipCompanyBlacklist(job, cursorIndex, blacklistDecision, cardDomInfo);
      }

      const activeDecision = bossActiveMatches(job);
      if (!activeDecision.matched) {
        const activeText = activeDecision.activeText || '未识别';
        UI.setStatus(`Boss活跃度不匹配，跳过：${activeText}`, 'warn');
        logDebugEvent('skip_boss_active_filter', {
          cursorIndex,
          activeText,
          selectedText: activeDecision.selectedText,
          job: summarizeJobForDebug(job),
        }, 'warn');
        await Database.saveJobRecord(job, {
          status: 'skipped_boss_active',
          listIndex: cursorIndex,
          skippedAt: nowIso(),
          skipReason: 'boss_active_filter',
          bossActiveFilterValues: normalizeBossActiveOptions(config.bossActiveFilterValues),
          pageUrl: location.href,
        });
        const state = Object.assign({}, RunState.load() || {}, { pendingJobKey: scanKey });
        RunState.patch(buildProcessedJobPatch(state, job, cardDomInfo, Object.assign(
          captureJobListPosition(job),
          { pendingJobKey: '' },
        )));
        scrollAheadByJobKey(scanKey);
        return 'processed';
      }

      const fullDetail = await JobRepository.waitForJobDetail(
        job,
        Math.min(8000, Math.max(4500, getWaitTimeout() * 1000)),
        detailResourceStartedAt,
        { includeHtml: true, forceApiFetch: true },
      );
      if (fullDetail) {
        job = mergeJobInfo(job, fullDetail);
      }
      logDebugEvent('job_detail_completed_before_chat', {
        cursorIndex,
        job: summarizeJobForDebug(job),
        fullDetail: summarizeJobForDebug(fullDetail),
      });

      // 详情补全后再做一次完整筛选：JD 正文和技能标签此时才可用。
      const conditionDecision = evaluateJobConditionFilters(job);
      if (!conditionDecision.ok) {
        return this.skipJobConditionFilter(job, cursorIndex, conditionDecision, cardDomInfo);
      }

      await Database.saveJobRecord(job, {
        status: 'clicked',
        listIndex: cursorIndex,
        clickedAt: nowIso(),
        pageUrl: location.href,
      });

      if (/继续沟通/.test(buttonText) && config.skipContacted) {
        UI.setStatus(`跳过已沟通：${job.jobName || ''} / ${job.company || ''}`, 'warn');
        await Database.saveJobRecord(job, {
          status: 'skipped_contacted',
          chatButtonText: buttonText,
          skippedAt: nowIso(),
          pageUrl: location.href,
        });
        const state = Object.assign({}, RunState.load() || {}, { pendingJobKey: scanKey });
        RunState.patch(buildProcessedJobPatch(state, job, cardDomInfo, Object.assign(
          captureJobListPosition(job),
          { pendingJobKey: '' },
        )));
        scrollAheadByJobKey(scanKey);
        return 'processed';
      }

      // 真正点击沟通前的最后一道闸：补详情可能花好几秒，期间用户可能已经按了停止。
      if (runtime.stopRequested) return 'processed';

      // 只沟通模式：点完沟通就留在列表页，图片和追加语句交给消息页补发。
      if (config.listOnlyMode) {
        return this.communicateListOnly(job, chatButton, cardDomInfo, cursorIndex, scanKey, buttonText);
      }

      // 点击沟通前保存岗位和列表现场；本轮固定的 listUrl 不得被详情或聊天路由覆盖。
      const currentListState = RunState.load() || {};
      const listPosition = captureJobListPosition(job);
      const fixedListUrl = currentListState.listUrl || getRestorableListUrl(location.href) || location.href;
      // 工作标签页模式的令牌：列表页靠它认领“这个标签页本次要发哪个岗位”。
      const workerToken = config.workerTabMode ? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : '';
      RunState.patch({
        active: true,
        phase: 'chat',
        cursorIndex,
        pendingJob: flattenJob(job),
        pendingJobKey: scanKey,
        pendingRawJob: job.rawJob || null,
        chatButtonText: buttonText,
        // 每个新岗位开始时清空上一轮的防重复标记。
        platformGreetingSent: false,
        imageOnly: false,
        listUrl: fixedListUrl,
        listFilterSignature: currentListState.listFilterSignature || makeJobListFilterSignature(fixedListUrl),
        listScrollTop: listPosition.listScrollTop,
        listAnchorKey: listPosition.listAnchorKey || scanKey,
        listSnapshot: createJobListSnapshot(),
        chatOpenRetryCount: 0,
        // 同标签页流程由本页独占这一单；新标签页流程先留空，等聊天页认领后自己写上。
        ownerTabId: config.workerTabMode ? '' : runtime.tabId,
        pendingTab: workerToken
          ? {
            token: workerToken,
            jobKey: getResumeImageJobKey(job),
            openedAt: Date.now(),
            status: 'opening',
            // 记录发起页身份：新标签页的 tabId 一定和它不同，同标签页跳转则相同。
            starterTabId: runtime.tabId,
          }
          : null,
      });

      if (config.workerTabMode) {
        // 新标签页模式：让 BOSS 按原生行为新开聊天标签页，列表页保持不动。
        await humanAimDelay();
        clickElement(chatButton, { allowNewTab: true });
        logDebugEvent('chat_button_clicked_new_tab', {
          cursorIndex,
          job: summarizeJobForDebug(job),
          chatButtonText: buttonText,
          workerToken,
          tabId: runtime.tabId,
          // 有没有可识别的聊天页链接：没有的话 BOSS 很可能用 JS 直接跳转，这次就会走回落。
          chatLinkHref: findChatLinkHref(chatButton),
        });
        UI.setStatus(`正在新标签页打开聊天：${job.jobName || '未知岗位'}`, 'info');

        if (await this.waitForWorkerTabStart(workerToken)) {
          return this.awaitWorkerTabResult(workerToken, job, cardDomInfo, cursorIndex, scanKey);
        }

        // 等待期间被用户按了停止：不再回落点击，直接结束这一轮。
        if (runtime.stopRequested) return 'processed';

        // BOSS 没开新标签页（本页直接跳到聊天页），或者新标签页没被接管：回落到同标签页老流程。
        // 令牌改成 fallback 而不是清空：万一是新标签页启动慢了半拍，它看到 fallback 就不会再抢这单，
        // 本页（starterTabId 相同）看到 fallback 则继续按普通聊天页流程走。
        RunState.patch({
          pendingTab: Object.assign({}, RunState.load()?.pendingTab || {}, { status: 'fallback', fallbackAt: Date.now() }),
          ownerTabId: runtime.tabId,
        });
        logDebugEvent('worker_tab_fallback', { workerToken, job: summarizeJobForDebug(job) }, 'warn');
      } else {
        await humanAimDelay();
        clickElement(chatButton);
        logDebugEvent('chat_button_clicked', {
          cursorIndex,
          job: summarizeJobForDebug(job),
          chatButtonText: buttonText,
          listUrl: fixedListUrl,
        });
      }

      // 完整文档导航会把当前列表页放入 BFCache；先监听 pagehide，避免返回后旧超时器误停新流程。
      this.watchChatPageTransition(job);
      UI.setStatus('已进入聊天页，等待发送...', 'info');

      return 'navigating';
    },

    // 等待列表页打开的工作标签页认领任务；超时返回 false 表示这次没有走新标签页。
    // 窗口给足 12 秒：新标签页要重新跑一遍脚本启动、IndexedDB 和已沟通索引，慢的时候 8 秒不够。
    async waitForWorkerTabStart(token, timeoutMs) {
      if (!token) return false;
      const deadline = Date.now() + (timeoutMs || 12000);

      while (Date.now() < deadline) {
        // 用户按了停止：立刻收手，别在这里白等 12 秒。
        if (runtime.stopRequested) return false;
        // 已经在本标签页跳到聊天页了：说明 BOSS 没走新标签页，直接回落老流程。
        if (isChatPage()) return false;
        // 冒出平台弹窗（例如平台自己发了招呼语）：交回老流程处理，继续等只会白等。
        if (findBossPlatformDialog()) return false;

        const tab = (RunState.load() || {}).pendingTab || {};
        if (tab.token !== token) return false;
        if (tab.status === 'working' || tab.status === 'done') return true;
        if (tab.status === 'failed' || tab.status === 'fallback') return false;
        await sleep(250);
      }
      return false;
    },

    // 列表页等待工作标签页发送结果。列表页全程不跳转，筛选条件/求职期望/滚动位置都保留。
    async awaitWorkerTabResult(token, job, cardDomInfo, cursorIndex, scanKey) {
      const startedAt = Date.now();
      const waitEpoch = runtime.runEpoch;
      const timeoutMs = Math.max(45000, getChatWaitTimeout() * 2000);
      UI.setStatus(`新标签页发送中：${job.jobName || '未知岗位'}（列表页保持不动）`, 'info');

      while (!runtime.stopRequested && waitEpoch === runtime.runEpoch) {
        const state = RunState.load() || {};
        const tab = state.pendingTab || {};
        if (tab.token !== token) break;

        if (tab.status === 'done' || tab.status === 'failed') {
          if (tab.status === 'failed') {
            UI.renderResumeImageResult(false, tab.message || '新标签页发送失败');
            await UI.refreshGreetedList();
            this.pause(`新标签页发送失败：${tab.message || '未知原因'}。请在消息页确认后重新启动`);
            return 'processed';
          }

          logDebugEvent('worker_tab_done', {
            token,
            job: summarizeJobForDebug(job),
            result: tab.result || null,
          });
          // 记录是工作标签页写进 IndexedDB 的，本页内存里的已沟通集合不会自动更新，这里补上，
          // 否则本次刷新后续再扫到这个岗位时还会以为没沟通过。
          ContactedIndex.add(job);
          const patch = buildProcessedJobPatch(state, job, cardDomInfo, Object.assign(
            captureJobListPosition(job),
            { pendingJobKey: '' },
          ));
          DailyStats.bump('greeted');
          RunState.patch(Object.assign({}, patch, {
            phase: 'list',
            sentCount: Number(state.sentCount || 0) + 1,
            pendingJob: null,
            pendingRawJob: null,
            pendingTab: null,
            ownerTabId: '',
            platformGreetingSent: false,
            imageOnly: false,
          }));
          await UI.refreshGreetedList();
          scrollAheadByJobKey(scanKey);
          // 两次沟通之间照旧走随机间隔，节奏和同标签页流程保持一致。
          await this.waitBeforeNextCommunication();
          return 'processed';
        }

        if (Date.now() - startedAt > timeoutMs) {
          this.pause('新标签页超过等待时间没有返回结果，已暂停；请检查聊天标签页是否被关闭或被拦截');
          return 'processed';
        }
        await sleep(600);
      }

      return 'processed';
    },

    // 同时覆盖 SPA 跳转和完整文档导航；pagehide 会在 BFCache 冻结计时器前完成清理。
    // 点击沟通后若出现沟通次数提醒弹窗，会先点确定，避免一直等到聊天页超时。
    watchChatPageTransition(job) {
      // 开启简历图片补发时不能提前点“留在本页”，否则会错过进入聊天页补发图片的机会。
      const imageFlowEnabled = Boolean(config.resumeImageEnabled);
      waitFor(() => {
        const dialog = imageFlowEnabled
          ? findBossPlatformDialog()
          : inspectBossPlatformDialog({ dismissSoft: true });
        if (dialog && dialog.kind === 'hard_limit') {
          throw createPauseError(formatBossDialogPauseMessage(dialog));
        }
        // 图片模式下由这里统一处理软提醒，避免 find 不点击导致弹窗残留。
        if (imageFlowEnabled && dialog && dialog.kind === 'soft_reminder') {
          inspectBossPlatformDialog({ dismissSoft: true });
          return null;
        }
        // 未开启图片时弹窗已被点了“留在本页”；开启图片时保留弹窗继续走补发流程。
        if (dialog && dialog.kind === 'greeting_sent') {
          // 只要检测到平台已发招呼语，就先落盘标记，防止后续聊天页恢复流程再发一次文本。
          RunState.patch({ platformGreetingSent: true });
          return { type: 'greeting-sent', dialog };
        }
        return isChatPage() ? 'same-page' : null;
      }, getWaitTimeout(), '聊天页跳转', {
        observerRoot: getPageObserverRoot(),
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden'],
        pollInterval: 200,
        resolveOnPageHide: true,
        pageHideResult: 'pagehide',
      }).then((transition) => {
        const greetingSent = Boolean(transition && typeof transition === 'object' && transition.type === 'greeting-sent');
        logDebugEvent('chat_page_transition_observed', {
          transition: greetingSent ? 'greeting-sent' : transition,
          href: location.href,
          job: summarizeJobForDebug(job),
          runState: RunState.load(),
        });
        if (greetingSent) {
          if (config.resumeImageEnabled) {
            this.handlePlatformGreetingWithImage(transition.dialog, job, 'greeting-sent');
          } else {
            this.handlePlatformGreeting(transition.dialog, job, 'greeting-sent');
          }
          return;
        }
        if (transition !== 'same-page' || !isChatPage()) return;

        const latestState = RunState.load();
        if (latestState && latestState.active && latestState.phase === 'chat' && latestState.pendingJob) {
          setTimeout(() => {
            runtime.automationLoopActive = false;
            this.continueFromChat('same-page');
          }, 0);
        }
      }).catch((error) => {
        const latestState = RunState.load();
        if (error && error.zhipinGreetingSent) {
          this.handlePlatformGreeting(error.platformDialog, job, 'chat-transition-greeting-sent');
          return;
        }
        if (error && error.zhipinAutoPause) {
          runtime.automationLoopActive = false;
          this.pause(error.message || '已暂停');
          return;
        }

        // 超时前再尝试关闭一次软提醒弹窗；关闭后若仍停留在列表页，交给聊天重试机制。
        const dialog = inspectBossPlatformDialog({ dismissSoft: true });
        logDebugEvent('chat_page_transition_timeout', {
          message: error && error.message || String(error),
          href: location.href,
          job: summarizeJobForDebug(job),
          runState: latestState,
          dialog: dialog && {
            kind: dialog.kind,
            text: summarizeLongText(dialog.text),
          },
        }, 'warn');

        if (dialog && dialog.kind === 'greeting_sent') {
          this.handlePlatformGreeting(dialog, job, 'chat-transition-timeout');
          return;
        }

        if (dialog && dialog.kind === 'hard_limit') {
          runtime.automationLoopActive = false;
          this.pause(formatBossDialogPauseMessage(dialog));
          return;
        }

        // 点击未触发导航时交给现有的聊天渲染/重新点击机制处理，不再直接 fatal 停机。
        if (latestState && latestState.active && latestState.phase === 'chat' && latestState.pendingJob && isJobListRoute()) {
          setTimeout(() => {
            runtime.automationLoopActive = false;
            this.continueFromChat('chat-transition-timeout');
          }, 0);
        }
      });
    },

    // 聊天页续跑：从 RunState 恢复 pendingJob，发送问候语，写 sent 记录，再进入 returning。
    async continueFromChat(reason) {
      if (runtime.automationLoopActive) return;
      // 用户已经停止：不要因为路由跳转又在聊天页点亮运行态并继续发送。
      if (runtime.stopRequested) return;
      runtime.automationLoopActive = true;
      UI.setRunning(true);

      try {
        // 聊天页可能是新路由加载后的全新脚本实例，只能依赖 RunState 找回待发送岗位。
        const state = RunState.load();
        if (!state || !state.active) {
          runtime.automationLoopActive = false;
          UI.setRunning(false);
          logDebugEvent('continue_from_chat_ignored', { reason, state, cause: 'inactive' });
          return;
        }

        if (state.phase !== 'chat' || !state.pendingJob) {
          runtime.automationLoopActive = false;
          UI.setRunning(Boolean(state.active && !runtime.stopRequested));
          logDebugEvent('continue_from_chat_ignored', {
            reason,
            state,
            cause: 'not_chat_or_missing_pending_job',
          }, 'warn');
          return;
        }

        let pendingJob = revivePendingJob(state);
        const latestDetail = await JobRepository.waitForJobDetail(
          pendingJob,
          Math.min(8000, Math.max(4500, getWaitTimeout() * 1000)),
          0,
          { includeHtml: true, forceApiFetch: true },
        )
          .catch(() => JobRepository.getDetailForJob(pendingJob));
        if (latestDetail) {
          pendingJob = mergeJobInfo(pendingJob, latestDetail);
        }
        logDebugEvent('continue_from_chat', {
          reason,
          pendingJob: summarizeJobForDebug(pendingJob),
          runState: state,
          listState: getDebugListState(),
        });
        UI.setStatus(`聊天页发送中：${pendingJob.jobName || '未知岗位'}`, 'info');

        // 平台已经自动发送过招呼语，本轮只补发简历图片和追加文本，绝不能再注入问候语。
        // 恢复过程可能耗时，这里重新读取 RunState，确保拿到其他页面同步过来的标记。
        const resumeState = RunState.load() || state;
        if (resumeState.imageOnly || resumeState.platformGreetingSent) {
          UI.setStatus(`正在补发简历图片：${pendingJob.jobName || '未知岗位'}`, 'info');
          await ResumeImageService.sendAfterGreeting(pendingJob);
          if (runtime.workerMode) {
            await this.finishWorkerTab(pendingJob, {
              messageType: 'platformGreeting',
              messagePreview: 'BOSS 已自动发送招呼语，脚本仅补发简历图片',
            });
            return;
          }
          await this.finishPlatformGreeting(resumeState, pendingJob, 'image-only', '已补发简历图片，正在返回岗位列表...');
          return;
        }

        // 进入聊天发送前先消掉可能残留的沟通提醒弹窗，避免输入框等待被挡住。
        const dialog = inspectBossPlatformDialog({ dismissSoft: true });
        if (dialog && dialog.kind === 'hard_limit') {
          throw createPauseError(formatBossDialogPauseMessage(dialog));
        }
        // 弹窗选择“留在本页”后 BOSS 已经发过招呼语，不能再进入发送流程。
        if (dialog && dialog.kind === 'greeting_sent') {
          RunState.patch({ platformGreetingSent: true });
          await this.handlePlatformGreeting(dialog, pendingJob, 'continue-from-chat');
          return;
        }

        const sendResult = await this.sendCurrentWithChatOpenRetries(pendingJob, state);

        // 工作标签页：记录由 finishWorkerTab 统一写，写完通知列表页并自关，不返回列表。
        if (runtime.workerMode) {
          await this.finishWorkerTab(pendingJob, {
            messageType: sendResult.messageType,
            messagePreview: sendResult.messagePreview,
          });
          return;
        }

        // 只有发送确认通过后才写入 sent，并同步更新已沟通列表。
        const sentRecord = await Database.saveJobRecord(pendingJob, {
          status: 'sent',
          sentAt: nowIso(),
          messageType: sendResult.messageType,
          messagePreview: sendResult.messagePreview,
          chatButtonText: state.chatButtonText,
          pageUrl: location.href,
        });
        UI.upsertGreetedRecord(sentRecord);

        const nextDelaySeconds = nextAutomationDelaySeconds();
        DailyStats.bump('greeted');
        RunState.patch(buildProcessedJobPatch(state, pendingJob, null, {
          phase: 'returning',
          sentCount: Number(state.sentCount || 0) + 1,
          pendingJob: null,
          pendingJobKey: '',
          pendingRawJob: null,
          returnAttempts: 0,
          returnStartedAt: Date.now(),
          chatOpenRetryCount: 0,
          nextRunAt: Date.now() + nextDelaySeconds * 1000,
          nextDelaySeconds,
          imageOnly: false,
          platformGreetingSent: false,
        }));

        await UI.refreshGreetedList({ scrollTop: true });
        UI.setStatus('发送完成，正在返回岗位列表...', 'ok');
        await this.completeReturnToList(RunState.load(), reason || 'chat');
      } catch (error) {
        runtime.automationLoopActive = false;
        // 工作标签页出错必须把失败结果交回列表页，否则列表页会一直等到超时。
        if (runtime.workerMode) {
          const message = error && error.message || String(error);
          const pendingJob = revivePendingJob(RunState.load() || {});
          logDebugEvent('worker_tab_error', { message, job: summarizeJobForDebug(pendingJob) }, 'warn');
          await this.finishWorkerTab(pendingJob, { error: true, message });
          return;
        }
        if (error && error.zhipinGreetingSent) {
          await this.handlePlatformGreeting(error.platformDialog, null, 'chat-greeting-sent');
        } else if (error && error.zhipinAutoPause) {
          this.pause(error.message || '已暂停');
        } else {
          this.fatal(error.message || String(error));
        }
      }
    },

    // BOSS 已经自动发送招呼语时的统一收尾入口：记录岗位、恢复列表循环，异常转 fatal 防止悬挂。
    async handlePlatformGreeting(dialog, jobHint, reason) {
      runtime.automationLoopActive = false;
      try {
        await this.completePlatformGreeting(dialog, jobHint, reason);
      } catch (error) {
        this.fatal(error.message || String(error));
      }
    },

    // 平台弹窗选择“留在本页”后，本轮不会进入聊天页；这里记录已沟通并复用返回列表流程。
    async completePlatformGreeting(dialog, jobHint, reason) {
      const state = RunState.load();
      if (!state || !state.active || state.phase !== 'chat' || !state.pendingJob) {
        logDebugEvent('platform_greeting_ignored', {
          reason,
          state,
          dialog: dialog && {
            kind: dialog.kind,
            text: summarizeLongText(dialog.text),
          },
        }, 'warn');
        return;
      }

      const pendingJob = jobHint || revivePendingJob(state);
      logDebugEvent('platform_greeting_handled', {
        reason,
        pendingJob: summarizeJobForDebug(pendingJob),
        dialog: dialog && {
          kind: dialog.kind,
          text: summarizeLongText(dialog.text),
        },
      });
      const statusMessage = config.resumeImageEnabled
        ? 'BOSS 已自动发送招呼语（未进入聊天页，简历图片未补发）'
        : 'BOSS 已自动发送招呼语，已留在本页并继续下一个岗位';
      if (config.resumeImageEnabled) {
        console.warn('[ZhipinAuto] BOSS 自动发送招呼语后停留在列表页，未进入聊天，简历图片未补发');
        UI.renderResumeImageResult(false, '未进入聊天页');
      }
      await this.finishPlatformGreeting(state, pendingJob, reason || 'greeting-sent', statusMessage);
    },

    // 平台招呼语已经发送后的统一收尾：写 sent 记录、推进游标、返回岗位列表。
    async finishPlatformGreeting(state, pendingJob, reason, statusMessage) {
      const currentState = state || RunState.load() || {};
      const record = await Database.saveJobRecord(pendingJob, {
        status: 'sent',
        sentAt: nowIso(),
        messageType: 'platformGreeting',
        messagePreview: 'BOSS 已自动发送招呼语',
        chatButtonText: currentState.chatButtonText,
        pageUrl: location.href,
      });
      UI.upsertGreetedRecord(record);

      const nextDelaySeconds = nextAutomationDelaySeconds();
      DailyStats.bump('greeted');
      RunState.patch(buildProcessedJobPatch(currentState, pendingJob, null, {
        phase: 'returning',
        sentCount: Number(currentState.sentCount || 0) + 1,
        pendingJob: null,
        pendingJobKey: '',
        pendingRawJob: null,
        returnAttempts: 0,
        returnStartedAt: Date.now(),
        chatOpenRetryCount: 0,
        nextRunAt: Date.now() + nextDelaySeconds * 1000,
        nextDelaySeconds,
        // 清除本轮标记，避免下一轮恢复时误走图片流程或跳过正常打招呼。
        imageOnly: false,
        platformGreetingSent: false,
      }));

      await UI.refreshGreetedList({ scrollTop: true });
      UI.setStatus(statusMessage || '发送完成，正在返回岗位列表...', 'ok');
      await this.completeReturnToList(RunState.load(), reason || 'platform-greeting');
    },

    // BOSS 已自动发送招呼语且开启了简历图片时，点“继续沟通”进入聊天页只补发图片和追加文本。
    // 进入聊天页后通过 RunState.imageOnly 标记，保证恢复流程不会重复发送问候语。
    async handlePlatformGreetingWithImage(dialog, jobHint, reason) {
      runtime.automationLoopActive = false;
      const state = RunState.load();
      if (!state || !state.active || state.phase !== 'chat' || !state.pendingJob) {
        logDebugEvent('platform_greeting_ignored', { reason, state, cause: 'image_flow' }, 'warn');
        return;
      }

      const pendingJob = jobHint || revivePendingJob(state);
      const continueButton = findGreetingSentContinueButton(dialog);
      const asset = await ResumeImageService.loadAsset().catch(() => null);
      // 聊天页可能已经在弹窗背后打开；没有“继续沟通”按钮时也可以直接补发。
      const alreadyInChat = isChatPage();

      if ((!continueButton && !alreadyInChat) || !asset || !asset.dataUrl) {
        // 无法进入聊天页或没有图片时退回原逻辑：留在列表页记录已发送。
        logDebugEvent('resume_image_platform_greeting_fallback', {
          reason,
          hasContinueButton: Boolean(continueButton),
          alreadyInChat,
          hasAsset: Boolean(asset && asset.dataUrl),
          job: summarizeJobForDebug(pendingJob),
        }, 'warn');
        UI.renderResumeImageResult(false, '平台招呼语已发出，但未进入聊天页');
        await this.completePlatformGreeting(dialog, pendingJob, reason + '-image-fallback');
        return;
      }

      try {
        // 先标记 imageOnly，聊天页（含整页刷新后的恢复流程）只补图片，不再发问候语。
        RunState.patch({ imageOnly: true });

        if (continueButton) {
          clickElement(continueButton);
          logDebugEvent('resume_image_enter_chat', {
            reason,
            job: summarizeJobForDebug(pendingJob),
          });

          const transition = await waitFor(() => (isChatPage() ? 'chat' : null), getChatWaitTimeout(), '聊天页跳转（补发图片）', {
            observerRoot: getPageObserverRoot(),
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden'],
            pollInterval: 200,
            resolveOnPageHide: true,
            pageHideResult: 'pagehide',
          }).catch(() => null);

          if (transition === 'pagehide') {
            // 完整文档导航时交给新页面的 resumeIfNeeded 读取 imageOnly 继续补发。
            return;
          }

          if (transition !== 'chat') {
            // 点了“继续沟通”却停在列表页：此时聊天页可能已在别的标签页打开，
            // 继续跑下一个岗位会造成同一岗位两份流程各发一张图，直接暂停等人工确认更安全。
            RunState.patch({ imageOnly: false });
            logDebugEvent('resume_image_enter_chat_timeout', {
              reason,
              href: location.href,
              job: summarizeJobForDebug(pendingJob),
            }, 'warn');
            UI.renderResumeImageResult(false, '点击继续沟通后未进入聊天页');
            runtime.automationLoopActive = false;
            this.pause('点击“继续沟通”后没有进入聊天页，已暂停；请确认浏览器是否打开了其它标签页，然后重新启动');
            return;
          }
        }

        UI.setStatus('BOSS 已发送招呼语，正在补发简历图片...', 'info');
        await ResumeImageService.sendAfterGreeting(pendingJob);
        await this.finishPlatformGreeting(RunState.load() || state, pendingJob, 'image-only', '已补发简历图片，正在返回岗位列表...');
      } catch (error) {
        if (error && error.zhipinAutoPause) {
          this.pause(error.message || '已暂停');
          return;
        }
        console.warn('[ZhipinAuto] 平台招呼语后补发图片失败', error);
        try {
          await this.finishPlatformGreeting(RunState.load() || state, pendingJob, reason + '-image-error', 'BOSS 已发送招呼语（图片补发失败，已记录）');
        } catch (finishError) {
          this.fatal(finishError.message || String(finishError));
        }
      }
    },

    // 发送时如果聊天输入框渲染超时，可返回列表重新点击同一岗位进行有限重试。
    async sendCurrentWithChatOpenRetries(pendingJob, initialState) {
      const maxRetries = getChatOpenRetryLimit();
      let attempts = Math.max(0, Number(initialState && initialState.chatOpenRetryCount || 0));

      while (true) {
        try {
          return await GreetingService.sendCurrent(pendingJob);
        } catch (error) {
          logDebugEvent('send_current_error', {
            message: error && error.message || String(error),
            isChatRenderTimeout: isChatRenderTimeoutError(error),
            attempts,
            maxRetries,
            pendingJob: summarizeJobForDebug(pendingJob),
            runState: RunState.load(),
            listState: getDebugListState(),
          }, 'warn');

          if (error && error.zhipinGreetingSent) throw error;

          // 工作标签页里不能走“回列表重点沟通”的重试：那会把工作标签页导航成岗位列表。
          if (runtime.workerMode) throw error;

          if (!isChatRenderTimeoutError(error) || attempts >= maxRetries) {
            // 最后一次聊天超时时再尝试关闭软提醒；硬限制转暂停，招呼语已发送则交给上层收尾。
            const dialog = inspectBossPlatformDialog({ dismissSoft: true });
            if (dialog && dialog.kind === 'hard_limit') {
              throw createPauseError(formatBossDialogPauseMessage(dialog));
            }
            if (dialog && dialog.kind === 'greeting_sent') {
              throw createGreetingSentError(dialog);
            }
            throw error;
          }

          // 聊天页偶发不渲染输入框时，回岗位列表重新点击同一个沟通按钮，而不是直接跳过该岗位。
          attempts += 1;
          const latestState = RunState.load() || initialState || {};
          RunState.patch({ chatOpenRetryCount: attempts });
          await this.retryOpenChatForPendingJob(latestState, pendingJob, attempts, maxRetries);
        }
      }
    },

    // 聊天页打不开时的重试：回到列表，重新定位原岗位卡片并再次点击沟通。
    async retryOpenChatForPendingJob(state, pendingJob, attempt, maxRetries) {
      UI.setStatus(`聊天界面渲染超时，正在重新点击沟通 ${attempt}/${maxRetries}`, 'warn');
      logDebugEvent('chat_open_retry_start', {
        attempt,
        maxRetries,
        pendingJob: summarizeJobForDebug(pendingJob),
        runState: state,
        listState: getDebugListState(),
      }, 'warn');

      await navigateToJobList(state);
      await waitForVisibleJobList(Math.max(3000, getWaitTimeout() * 1000));
      await ensureFrozenJobExpectationContext(state, 'chat-open-retry');
      await restoreJobListPosition(state);
      await JobRepository.waitForApiData(Math.min(1800, getWaitTimeout() * 1000));
      const cards = JobRepository.syncCards();
      const card = findJobCardForRetry(pendingJob, cards, Number(state && state.cursorIndex || 0));

      if (!card) {
        logDebugEvent('chat_open_retry_card_missing', {
          attempt,
          pendingJob: summarizeJobForDebug(pendingJob),
          cursorIndex: Number(state && state.cursorIndex || 0),
          visibleCards: cards.slice(0, 8).map((item) => summarizeDomInfoForDebug(extractCardInfo(item))),
          listState: getDebugListState(),
        }, 'warn');
        throw new Error('聊天界面渲染 等待超时');
      }

      logDebugEvent('chat_open_retry_card_found', {
        attempt,
        pendingJob: summarizeJobForDebug(pendingJob),
        domInfo: summarizeDomInfoForDebug(extractCardInfo(card)),
      });

      card.scrollIntoView({ block: 'center', inline: 'nearest' });
      const detailResourceStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      clickElement(card);

      const apiDetail = await JobRepository.waitForJobDetail(
        pendingJob,
        Math.min(8000, Math.max(4500, getWaitTimeout() * 1000)),
        detailResourceStartedAt,
        { includeHtml: true, forceApiFetch: true },
      );
      let refreshedJob = mergeJobInfo(pendingJob, apiDetail);
      // 重试同样执行详情/按钮一致性校验，不能因为是第二次点击就复用可能过期的 DOM。
      const detailReady = await waitForJobCommunicationDetail(refreshedJob, getWaitTimeout() * 1000);
      const chatButton = detailReady.chatButton;
      const buttonText = normalizeText(chatButton.innerText || chatButton.textContent || '');
      refreshedJob = mergeJobInfo(refreshedJob, detailReady.detail);
      logDebugEvent('chat_open_retry_button_found', {
        attempt,
        buttonText,
        buttonHref: chatButton.getAttribute('href'),
        buttonKa: chatButton.getAttribute('ka'),
        detailJobName: detailReady.detail.jobName,
        pendingJob: summarizeJobForDebug(pendingJob),
      });

      RunState.patch({
        active: true,
        phase: 'chat',
        cursorIndex: Number(state && state.cursorIndex || 0),
        pendingJob: flattenJob(refreshedJob),
        pendingRawJob: refreshedJob.rawJob || pendingJob.rawJob || null,
        pendingJobKey: state && state.pendingJobKey || getJobScanKey(refreshedJob),
        chatButtonText: buttonText,
        listUrl: state && state.listUrl || getRestorableListUrl(location.href) || location.href,
        listFilterSignature: state && state.listFilterSignature || makeJobListFilterSignature(state && state.listUrl || location.href),
        listSnapshot: createJobListSnapshot(),
        chatOpenRetryCount: attempt,
      });

      await humanAimDelay();
      clickElement(chatButton);
      logDebugEvent('chat_open_retry_clicked', {
        attempt,
        refreshedJob: summarizeJobForDebug(refreshedJob),
        chatButtonText: buttonText,
        listUrl: state && state.listUrl || location.href,
      });
    },

    // 发送完成后先尝试历史返回；只有筛选上下文完全一致才算成功，否则恢复固定的原列表 URL。
    async completeReturnToList(state, reason) {
      // 用户已经停止/暂停：不再导航回列表，也不再拉起列表循环，避免“停了又跑”。
      if (runtime.stopRequested) return;
      const preState = state || RunState.load() || {};
      if (!preState.active || preState.phase === 'stopped' || preState.phase === 'paused') {
        UI.setRunning(false);
        return;
      }

      const currentState = preState;
      const attempts = Number(currentState.returnAttempts || 0);
      const returnStartedAt = Number(currentState.returnStartedAt || Date.now());
      logDebugEvent('complete_return_start', {
        reason,
        attempts,
        returnStartedAt,
        hasVisibleJobCards: hasVisibleJobCards(),
        isJobListRoute: isJobListRoute(),
        isChatPage: isChatPage(),
        listUrl: currentState.listUrl,
        listFilterSignature: currentState.listFilterSignature,
        ignoreListRefresh: Boolean(config.ignoreListRefresh),
        state: currentState,
      });

      RunState.patch({ phase: 'returning', returnAttempts: attempts + 1, returnStartedAt });
      const navigationResult = await navigateToJobList(currentState);
      // 短暂观察返回后是否发生第一页刷新，供后续扫描游标和刷新策略判断。
      await waitForReturnedJobListRefresh(returnStartedAt);
      // 恢复滚动位置之前先恢复求职期望，避免在“推荐”列表上按旧岗位锚点继续扫描。
      const expectationResult = await ensureFrozenJobExpectationContext(currentState, 'returning');
      await restoreJobListPosition(RunState.load() || currentState);
      logDebugEvent('complete_return_list_visible', {
        reason,
        attempts: attempts + 1,
        navigationResult,
        expectationResult,
        listState: getDebugListState(),
        snapshot: createJobListSnapshot(),
      });

      const latestState = RunState.load() || currentState;
      const refreshDecision = this.detectReturnedListRefresh(currentState, returnStartedAt);
      const intentionalRestore = Boolean(
        navigationResult && navigationResult.exactRestored ||
        Number(latestState.intentionalListRestoreAt || 0) >= returnStartedAt,
      );
      logDebugEvent('return_refresh_decision', {
        refreshDecision,
        intentionalRestore,
        ignoreListRefresh: Boolean(config.ignoreListRefresh),
        navigationResult,
        expectationResult,
      }, refreshDecision.refreshed ? 'warn' : 'info');
      let cursorIndex = Number(latestState.cursorIndex || currentState.cursorIndex || 0);

      // 主动恢复求职期望产生的刷新是受控行为；其它列表刷新仍交给“无视列表刷新”开关决定。
      if (refreshDecision.refreshed && !expectationResult.restored) {
        if (!config.ignoreListRefresh) {
          this.pause('岗位列表已刷新，脚本已暂停；请确认当前列表后重新启动');
          return;
        }

        cursorIndex = 0;
        const beforeRenderSignature = getVisibleJobListRenderSignature();
        const beforeResponseSerial = Number(runtime.jobListResponseSerial || 0);
        scrollJobListToTop();
        await waitForJobListRenderChange(beforeRenderSignature, beforeResponseSerial, 600);
        JobRepository.syncCards();
        UI.setStatus('检测到岗位列表刷新，已保留已处理岗位并从顶部继续', 'warn');
      } else if (expectationResult.restored) {
        UI.setStatus(`已恢复求职期望：${expectationResult.label || '原选择'}`, 'ok');
      } else if (intentionalRestore) {
        UI.setStatus('已恢复原岗位筛选页面和扫描进度', 'ok');
      }

      RunState.patch({
        phase: 'list',
        cursorIndex,
        returnAttempts: 0,
        returnStartedAt: null,
        intentionalListRestoreAt: null,
        listSnapshot: createJobListSnapshot(),
      });

      runtime.automationLoopActive = false;
      await UI.refreshGreetedList({ scrollTop: true });
      await this.waitBeforeNextCommunication();
      this.runListLoop(`returned:${reason || 'chat'}`);
    },

    // 判断返回列表后是否发生了第一页刷新或搜索上下文变化，避免游标指向错误岗位。
    detectReturnedListRefresh(state, returnStartedAt) {
      const previous = state && state.listSnapshot || {};
      const current = createJobListSnapshot();
      const latestFirstPage = runtime.latestFirstPageJobListResponse || {};
      const firstPageAfterReturn = Boolean(
        latestFirstPage.capturedAt &&
        Number(latestFirstPage.capturedAt) >= Number(returnStartedAt || 0),
      );
      const contextChanged = Boolean(
        previous.contextKey &&
        current.contextKey &&
        previous.contextKey !== current.contextKey,
      );

      return {
        refreshed: firstPageAfterReturn || contextChanged,
        firstPageAfterReturn,
        contextChanged,
        previous,
        current,
      };
    },

    // 两次沟通之间的随机等待，也负责检查最大沟通数上限。
    async waitBeforeNextCommunication() {
      const state = RunState.load() || {};
      const maxCount = Number(config.maxCount || 0);
      if (maxCount > 0 && Number(state.sentCount || 0) >= maxCount) {
        RunState.patch({ nextRunAt: null, nextDelaySeconds: null });
        return;
      }

      let nextRunAt = Number(state.nextRunAt || 0);
      let delaySeconds = Number(state.nextDelaySeconds || 0);
      if (!nextRunAt || nextRunAt <= Date.now()) {
        delaySeconds = nextAutomationDelaySeconds();
        nextRunAt = Date.now() + delaySeconds * 1000;
        RunState.patch({ nextRunAt, nextDelaySeconds: delaySeconds });
      }

      const completed = await waitWithStatusCountdown(nextRunAt, (remainingSeconds) => `已返回岗位列表，等待 ${remainingSeconds} 秒后继续沟通...`);
      if (!completed) return;

      RunState.patch({ nextRunAt: null, nextDelaySeconds: null });
    },

    // 当前列表无可沟通岗位时整页刷新续跑；依赖 RunState.active 在刷新后由 resumeIfNeeded 接上。
    async refreshListAfterExhausted() {
      if (!config.autoRefreshOnExhausted) return false;

      const state = RunState.load() || {};
      const refreshCount = Math.max(0, Number(state.listRefreshCount || 0));
      const maxRefresh = Math.max(0, Number(config.maxListRefresh || 0));
      if (maxRefresh > 0 && refreshCount >= maxRefresh) {
        UI.setStatus(`已达到列表刷新上限：${maxRefresh}`, 'warn');
        logDebugEvent('list_exhausted_refresh_limit', { refreshCount, maxRefresh }, 'warn');
        return false;
      }

      // 上一轮刷新后没有新增任何发送，说明当前筛选条件下已经没有可投岗位，继续刷新只会空转。
      const sentCount = Number(state.sentCount || 0);
      const lastRefreshSentCount = state.lastRefreshSentCount == null ? null : Number(state.lastRefreshSentCount);
      const refreshNoProgressCount = lastRefreshSentCount !== null && sentCount <= lastRefreshSentCount
        ? Number(state.refreshNoProgressCount || 0) + 1
        : 0;
      if (refreshNoProgressCount >= 1) {
        UI.setStatus('刷新后仍没有新的符合条件岗位，已停止（可调整筛选后重新开始）', 'warn');
        logDebugEvent('list_refresh_no_progress', {
          sentCount,
          lastRefreshSentCount,
          processedCount: Array.isArray(state.processedKeys) ? state.processedKeys.length : 0,
        }, 'warn');
        return false;
      }

      const nextCount = refreshCount + 1;
      const limitLabel = maxRefresh > 0 ? `${nextCount}/${maxRefresh}` : String(nextCount);
      UI.setStatus(`当前列表已处理完，正在刷新页面继续（${limitLabel}）...`, 'warn');
      logDebugEvent('list_exhausted_refresh', {
        refreshCount: nextCount,
        maxRefresh,
        processedCount: Array.isArray(state.processedKeys) ? state.processedKeys.length : 0,
        listUrl: state.listUrl,
      });

      // 清空本轮扫描进度，保留筛选 URL / 求职期望 / sentCount；已沟通去重仍靠 ContactedIndex。
      RunState.patch({
        active: true,
        phase: 'list',
        listRefreshCount: nextCount,
        // 记录本轮刷新前的发送数，下一次列表耗尽时用于判断刷新是否真的带来新岗位。
        lastRefreshSentCount: sentCount,
        refreshNoProgressCount,
        processedKeys: [],
        scanPhase: 'seeking_top',
        scanNoProgressCount: 0,
        scanDiscoveredCount: 0,
        cursorIndex: 0,
        pendingJob: null,
        pendingJobKey: '',
        pendingRawJob: null,
        chatButtonText: '',
        chatOpenRetryCount: 0,
        returnAttempts: 0,
        returnStartedAt: null,
        nextRunAt: null,
        nextDelaySeconds: null,
        listSnapshot: createJobListSnapshot(),
        stopReason: '',
        pauseReason: '',
      });

      runtime.stopRequested = false;
      await sleep(600);
      location.reload();
      return true;
    },

    // 统一停机入口：写停止状态、解锁 UI，并锁定错误提示。
    fatal(message) {
      logStopEvent('fatal', message);
      if (runtime.statusLock) {
        runtime.stopRequested = true;
        runtime.automationLoopActive = false;
        RunState.stop(runtime.statusLock.message || '已停止');
        UI.setRunning(false);
        UI.setStatus(runtime.statusLock.message || '已停止', runtime.statusLock.type || 'warn', { force: true });
        return;
      }

      runtime.stopRequested = true;
      runtime.automationLoopActive = false;
      UI.unlockStatus();
      RunState.stop(message);
      UI.setRunning(false);
      UI.setStatus(message, 'error');
      setTimeout(() => alert(`[${APP.name}] ${message}`), 0);
    },
  };

  // 导出器：JSON/Excel 都在前端生成，下载时强制补扩展名，避免保存成无后缀 blob。
  const Exporter = {
    // 读取 jobRecords，转换为适合人工查看的字段名，再按配置导出 JSON 或 Excel。
    async exportRecords() {
      UI.saveFormToConfig();
      UI.setStatus('正在读取岗位记录...', 'info');
      const exportExtension = config.exportType === 'xlsx' ? 'xlsx' : 'json';
      const outputFileName = ensureFileExtension(
        `zhipin-job-records-${dateFileName()}`,
        exportExtension,
      );
      // 必须在用户点击事件尚有激活状态时调用，否则浏览器会拒绝文件选择器。
      const saveHandlePromise = requestSaveFileHandle(outputFileName, exportExtension);

      try {
        const rows = await Database.getAll('jobRecords');
        const normalizedRows = rows
          .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
          .map((row) => ({
            岗位名称: row.jobName || '',
            薪资: getDisplaySalary(row) || '',
            公司: getDisplayCompany(row) || '',
            完整公司名: row.companyFullName || '',
            公司简称: row.companyShortName || '',
            Boss: getDisplayText(row.bossName),
            Boss职位: getDisplayText(row.bossTitle),
            Boss活跃状态: row.bossActiveTimeDesc || '',
            城市: row.city || '',
            经验: row.experience || '',
            学历: row.degree || '',
            职位分类: row.positionName || '',
            工作地址: row.workAddress || row.address || '',
            经度: row.longitude || '',
            纬度: row.latitude || '',
            岗位描述: row.postDescription || '',
            技能标签: (row.showSkills || []).join('、'),
            招聘人数: row.recruitmentCountDesc || '',
            岗位状态: row.jobStatusDesc || '',
            公司阶段: row.companyStage || '',
            公司规模: row.companyScale || '',
            公司行业: row.companyIndustry || '',
            公司福利: (row.companyLabels || []).join('、'),
            公司简介: row.companyIntroduce || '',
            工商信息: row.businessInfo && Object.keys(row.businessInfo).length
              ? JSON.stringify(row.businessInfo)
              : '',
            法定代表人: row.legalRepresentative || '',
            成立日期: row.establishedDate || '',
            企业类型: row.companyType || '',
            经营状态: row.manageState || '',
            注册资本: row.registeredCapital || '',
            注册地址: row.registeredAddress || '',
            营业期限: row.businessTerm || '',
            所属地区: row.businessRegion || '',
            统一社会信用代码: row.unifiedSocialCreditCode || '',
            核准日期: row.approvalDate || '',
            曾用名: row.formerName || '',
            登记机关: row.registrationAuthority || '',
            工商所属行业: row.businessIndustry || '',
            经营范围: row.businessScope || '',
            消息预览: row.messagePreview || '',
            点击时间: row.clickedAt || '',
            发送时间: row.sentAt || '',
            更新时间: row.updatedAt || '',
          }));

        if (config.exportType === 'xlsx') {
          await this.exportXlsx(normalizedRows, outputFileName, saveHandlePromise);
          return;
        }

        const fileName = await downloadBlob(
          `\uFEFF${JSON.stringify(normalizedRows, null, 2)}`,
          outputFileName,
          'application/json;charset=utf-8',
          'json',
          saveHandlePromise,
        );
        UI.setStatus(`导出完成：${rows.length} 条记录，文件 ${fileName}`, 'ok');
      } catch (error) {
        if (error && error.zhipinAutoExportCancelled) {
          UI.setStatus('已取消导出', 'info');
          return;
        }
        Automation.fatal(`导出失败：${error.message}`);
      }
    },

    // Excel 导出懒加载 SheetJS，避免正常自动沟通流程额外加载大型库。
    async exportXlsx(rows, outputFileName, saveHandlePromise) {
      const XLSX = await loadSheetJs();
      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, '岗位记录');
      const data = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
      const fileName = await downloadBlob(
        data,
        outputFileName,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'xlsx',
        saveHandlePromise,
      );
      UI.setStatus(`Excel 导出完成：${rows.length} 条记录，文件 ${fileName}`, 'ok');
    },
  };

  // 调试日志用于排查偶发页面/接口问题，默认写入 localStorage 的短期环形缓冲。
  const DebugLogService = {
    setEnabled(enabled) {
      const shouldEnable = Boolean(enabled);
      try {
        if (shouldEnable) {
          localStorage.setItem(APP.debugEnabledKey, '1');
          runtime.debugEvents = loadStoredDebugEvents();
          logDebugEvent('debug_logging_enabled', { source: 'ui' });
          UI.setStatus('已开启诊断日志', 'ok');
        } else {
          localStorage.removeItem(APP.debugEnabledKey);
          UI.setStatus('已关闭诊断日志', 'info');
        }
      } catch (error) {
        UI.setStatus(`切换诊断日志失败：${error.message || error}`, 'warn');
      }
      UI.renderDebugLogControls();
    },

    async exportLogs() {
      const events = loadStoredDebugEvents();
      if (!events.length) {
        UI.setStatus('暂无诊断日志可导出', 'warn');
        UI.renderDebugLogControls();
        return;
      }

      const outputFileName = ensureFileExtension(`zhipin-debug-logs-${dateFileName()}`, 'json');
      const saveHandlePromise = requestSaveFileHandle(outputFileName, 'json');
      const payload = {
        app: APP.name,
        version: APP.version,
        exportedAt: nowIso(),
        href: location.href,
        debugEnabled: isDebugEnabled(),
        eventCount: events.length,
        events,
      };

      try {
        const fileName = await downloadBlob(
          `\uFEFF${JSON.stringify(payload, null, 2)}`,
          outputFileName,
          'application/json;charset=utf-8',
          'json',
          saveHandlePromise,
        );
        UI.setStatus(`诊断日志导出完成：${events.length} 条，文件 ${fileName}`, 'ok');
      } catch (error) {
        if (error && error.zhipinAutoExportCancelled) {
          UI.setStatus('已取消导出诊断日志', 'info');
          return;
        }
        UI.setStatus(`导出诊断日志失败：${error.message || error}`, 'warn');
      }
    },

    async clearLogs() {
      try {
        const count = loadStoredDebugEvents().length;
        if (!count) {
          UI.setStatus('暂无诊断日志可清除', 'info');
          UI.renderDebugLogControls();
          return;
        }
        if (!(await askConfirm(`确定清除 ${count} 条诊断日志吗？`))) return;

        runtime.debugEvents = [];
        localStorage.removeItem(APP.debugEventsKey);
        UI.renderDebugLogControls();
        UI.setStatus(`已清除 ${count} 条诊断日志`, 'ok');
      } catch (error) {
        UI.setStatus(`清除诊断日志失败：${error.message || error}`, 'warn');
      }
    },
  };

  // 数据清理：只清理脚本写入 IndexedDB 的岗位记录，不动用户登录态和页面缓存。
  const RecordCleaner = {
    // 清空全部岗位记录和已沟通投影，适合重新开始一轮采集前使用。
    async clearAll() {
      try {
        if (!(await askConfirm('确定删除所有岗位记录和已沟通列表吗？此操作不可恢复。'))) return;

        UI.setStatus('正在删除所有岗位记录...', 'info');
        const jobCount = await Database.clearStore('jobRecords');
        const greetedCount = await Database.clearStore('greetedJobs');
        const remainingJobs = await Database.count('jobRecords');
        const remainingGreeted = await Database.count('greetedJobs');
        if (remainingJobs || remainingGreeted) {
          throw new Error(`删除后仍剩余 ${remainingJobs} 条岗位记录、${remainingGreeted} 条已沟通记录`);
        }

        ContactedIndex.reset();
        await UI.refreshGreetedList();
        runtime.ui.greetedRows = [];
        UI.renderVirtualList();
        UI.setStatus(`已删除 ${jobCount} 条岗位记录、${greetedCount} 条已沟通记录`, 'ok');
      } catch (error) {
        Automation.fatal(`清理数据失败：${error.message || error}`);
      }
    },

    // 按沟通时间删除旧记录，保留最近沟通过的岗位。
    async clearByTime() {
      try {
        UI.saveFormToConfig();
        const cutoff = parseDateTimeLocal(config.clearBeforeTime);
        if (!cutoff) {
          UI.setStatus('请选择要删除的截止沟通时间', 'warn');
          return;
        }

        const label = formatLocalDateTime(cutoff);
        if (!(await askConfirm(`确定删除 ${label} 之前的岗位记录和已沟通记录吗？此操作不可恢复。`))) return;

        UI.setStatus(`正在删除 ${label} 之前的记录...`, 'info');
        const shouldDelete = (record) => {
          const time = getRecordCommunicationTime(record);
          return time && Date.parse(time) <= cutoff.getTime();
        };
        const jobCount = await Database.deleteWhere('jobRecords', shouldDelete);
        const greetedCount = await Database.deleteWhere('greetedJobs', shouldDelete);
        await ContactedIndex.rebuild();
        await UI.refreshGreetedList();
        UI.setStatus(`已删除 ${jobCount} 条岗位记录、${greetedCount} 条已沟通记录`, 'ok');
      } catch (error) {
        Automation.fatal(`按时间清理失败：${error.message || error}`);
      }
    },
  };

  // 懒加载 SheetJS，并放到隔离 sandbox 中执行，避免污染 BOSS 页面全局变量。
  async function loadSheetJs() {
    if (runtime.xlsx) return runtime.xlsx;

    UI.setStatus('正在加载 Excel 导出模块...', 'info');
    const code = await fetchText(APP.sheetJsUrl).catch((error) => {
      console.warn('[ZhipinAuto] 页面 fetch 加载 SheetJS 失败，降级使用 GM_xmlhttpRequest', error);
      return gmGetText(APP.sheetJsUrl);
    });
    const sandbox = {};
    const loader = new Function('sandbox', `
      const window = sandbox;
      const self = sandbox;
      const global = sandbox;
      const globalThis = sandbox;
      ${code}
      return sandbox.XLSX || (typeof XLSX !== 'undefined' ? XLSX : null);
    `);
    const XLSX = loader(sandbox);
    if (!XLSX || !XLSX.utils) throw new Error('SheetJS 加载失败');
    runtime.xlsx = XLSX;
    return XLSX;
  }

  // 普通跨域文本请求，主要用于拉取 SheetJS CDN 脚本。
  async function fetchText(url) {
    const response = await fetch(url, {
      cache: 'force-cache',
      credentials: 'omit',
      mode: 'cors',
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  }

  // 抓取同源岗位/公司 HTML；页面 fetch 失败时用 GM_xmlhttpRequest 兜底。
  async function fetchJobHtml(url) {
    try {
      const response = await fetch(url, {
        cache: 'force-cache',
        credentials: 'include',
        mode: 'same-origin',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    } catch (error) {
      console.warn('[ZhipinAuto] 页面 fetch 加载岗位 HTML 失败，降级使用 GM_xmlhttpRequest', error);
      return gmGetText(url);
    }
  }

  // Tampermonkey 网络兜底，用于跨域 CDN 或同源 fetch 被页面策略影响时。
  function gmGetText(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 30000,
        onload(response) {
          if (response.status >= 200 && response.status < 300) {
            resolve(response.responseText);
          } else {
            reject(new Error(`HTTP ${response.status}`));
          }
        },
        onerror() {
          reject(new Error('网络请求失败'));
        },
        ontimeout() {
          reject(new Error('网络请求超时'));
        },
      });
    });
  }

  // 给侧栏配置留两个入口：严格 JSON 对象，或者更适合手填的每行 key=value。
  function parseKeyValueConfig(text, label) {
    const source = String(text || '').trim();
    if (!source) return {};

    try {
      const parsed = JSON.parse(source);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`${label} 必须是 JSON 对象`);
      }
      return parsed;
    } catch (jsonError) {
      const lines = source.split(/\n+/).map((line) => line.trim()).filter(Boolean);
      const output = {};

      for (const line of lines) {
        const match = line.match(/^([^:=\s][^:=]*)\s*[:=]\s*([\s\S]*)$/);
        if (!match) {
          throw new Error(`${label} 格式错误，请填写 JSON 对象或每行 key=value`);
        }
        output[match[1].trim()] = match[2].trim();
      }

      return output;
    }
  }

  // 校验 key=value/JSON 配置是否能解析，启动前用于提前提示用户。
  function isParsableKeyValueConfig(text) {
    try {
      parseKeyValueConfig(text, '配置');
      return true;
    } catch (_) {
      return false;
    }
  }

  // 判断自定义接口 responsePath 是否像合法路径，避免把大段配置误填到路径框。
  function isLikelyResponsePath(path) {
    const value = String(path || '').trim();
    if (!value) return true;
    if (value.length > 120 || /[\s=:：,，。！？!？]/.test(value)) return false;
    return /^[A-Za-z_$][\w$]*(?:(?:\.[A-Za-z_$][\w$]*)|(?:\.\d+)|(?:\[\d+\]))*$/.test(value);
  }

  // 请求体配置支持 JSON 或 key=value，最终在发送前做岗位字段插值。
  function parseRequestBodyConfig(text, label) {
    const source = String(text || '').trim();
    if (!source) return {};

    try {
      return JSON.parse(source);
    } catch (_) {
      if (/^[^:=\s][^:=]*\s*[:=]/m.test(source)) {
        return parseKeyValueConfig(source, label);
      }
      return source;
    }
  }

  // 对对象/数组/字符串递归执行 {field} 模板替换，用于自定义接口参数和请求体。
  function interpolateStructuredValue(value, job) {
    if (typeof value === 'string') return interpolateText(value, job);
    if (Array.isArray(value)) return value.map((item) => interpolateStructuredValue(item, job));
    if (value && typeof value === 'object') {
      return Object.keys(value).reduce((output, key) => {
        output[key] = interpolateStructuredValue(value[key], job);
        return output;
      }, {});
    }
    return value;
  }

  // GET/HEAD 自定义接口把配置参数拼到 URL 查询串中。
  function appendQueryParams(url, params) {
    const target = new URL(url, location.href);
    Object.keys(params || {}).forEach((key) => {
      const value = params[key];
      if (value == null || value === '') return;

      if (Array.isArray(value)) {
        value.forEach((item) => target.searchParams.append(key, String(item)));
      } else {
        target.searchParams.set(key, String(value));
      }
    });
    return target.href;
  }

  // 请求头配置归一化，过滤空 key，避免 fetch 抛无意义错误。
  function normalizeHeaderMap(headers) {
    return Object.keys(headers || {}).reduce((output, key) => {
      const value = headers[key];
      if (value != null && value !== '') output[key] = String(value);
      return output;
    }, {});
  }

  // 从自定义接口 JSON 中按 a.b.0.c 形式取值，用于 responsePath 配置。
  function getValueByPath(source, path) {
    const keys = String(path || '')
      .replace(/\[(\d+)\]/g, '.$1')
      .split('.')
      .map((key) => key.trim())
      .filter(Boolean);

    return keys.reduce((target, key) => (target == null ? undefined : target[key]), source);
  }

  // 请求外部接口生成问候语。接口可用岗位数据、当前页面地址和时间做上下文。
  async function requestExternalText(url, method, payload) {
    const requestMethod = String(method || 'GET').toUpperCase();
    const headers = normalizeHeaderMap(interpolateStructuredValue(parseKeyValueConfig(config.customApiHeaders, '请求头'), payload.job || {}));
    const params = interpolateStructuredValue(parseKeyValueConfig(config.customApiParams, 'URL 参数'), payload.job || {});
    const requestUrl = appendQueryParams(interpolateText(url, payload.job || {}), params);
    const requestBody = buildCustomApiBody(requestMethod, payload, headers);

    const responseText = await new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: requestMethod,
        url: requestUrl,
        headers: Object.keys(headers).length ? headers : undefined,
        data: requestBody,
        timeout: 30000,
        onload(response) {
          if (response.status >= 200 && response.status < 300) {
            resolve(response.responseText || '');
          } else {
            reject(new Error(`接口返回 HTTP ${response.status}`));
          }
        },
        onerror() {
          reject(new Error('自定义文本接口请求失败'));
        },
        ontimeout() {
          reject(new Error('自定义文本接口超时'));
        },
      });
    });

    try {
      const json = JSON.parse(responseText);
      return extractMessageFromJson(json, config.customApiResponsePath);
    } catch (_) {
      return responseText;
    }
  }

  // 根据请求方法和 Content-Type 构造请求体；GET/HEAD 不带 body。
  function buildCustomApiBody(method, payload, headers) {
    if (method === 'GET' || method === 'HEAD') return undefined;

    const bodySource = String(config.customApiBody || '').trim();
    const hasContentType = Object.keys(headers || {}).some((key) => key.toLowerCase() === 'content-type');

    if (!bodySource) {
      if (!hasContentType) headers['Content-Type'] = 'application/json';
      return JSON.stringify(payload);
    }

    const parsed = parseRequestBodyConfig(bodySource, '请求体');
    const value = interpolateStructuredValue(parsed, payload.job || {});
    if (typeof value === 'string') return value;

    if (!hasContentType) headers['Content-Type'] = 'application/json';
    return JSON.stringify(value);
  }

  // 从外部接口响应中提取最终问候语文本，支持显式路径和常见字段名兜底。
  function extractMessageFromJson(json, responsePath) {
    if (responsePath) {
      const selected = getValueByPath(json, responsePath);
      if (selected == null || selected === '') {
        throw new Error(`接口返回中未找到路径：${responsePath}`);
      }
      return typeof selected === 'string' ? selected : JSON.stringify(selected);
    }

    const directPaths = [
      ['message'],
      ['text'],
      ['content'],
      ['data', 'message'],
      ['data', 'text'],
      ['data', 'content'],
      ['data', 'greeting'],
    ];

    for (const path of directPaths) {
      const value = path.reduce((target, key) => target && target[key], json);
      if (typeof value === 'string' && value.trim()) return value;
    }

    let first = '';
    walkObject(json, (value) => {
      if (!first && typeof value === 'string' && value.trim().length >= 2) {
        first = value;
      }
    });
    return first;
  }

  // 岗位列表页左侧卡片选择器，自动化遍历岗位从这里开始。
  function getJobCards() {
    return Array.from(document.querySelectorAll('li.job-card-box')).filter(isVisible);
  }

  // 虚拟列表会反复销毁和创建卡片节点，因此扫描进度必须依赖稳定岗位标识而不是 DOM 下标。
  function getJobScanKey(job, domInfo) {
    const reliableKeys = getReliableJobIdentityKeys(job);
    if (reliableKeys.length) return `id:${reliableKeys[0]}`;

    const domKey = domInfo && (domInfo.keys || []).map(normalizeText).find(Boolean);
    if (domKey) return `dom:${domKey}`;

    const looseSignature = job && (job.looseSignature || makeLooseSignature(job.jobName, job.company)) ||
      domInfo && domInfo.looseSignature;
    if (isMeaningfulCompositeKey(looseSignature)) return `loose:${looseSignature}`;

    const signature = job && (job.signature || makeSignature(job.jobName, job.company, job.salary)) ||
      domInfo && domInfo.signature;
    return isMeaningfulCompositeKey(signature) ? `signature:${signature}` : '';
  }

  function getCardScanEntry(card, index) {
    const domInfo = extractCardInfo(card);
    const job = runtime.cardJobMap.get(card) || JobRepository.normalizeDomOnlyJob(card, index);
    return {
      card,
      domInfo,
      job,
      key: getJobScanKey(job, domInfo),
    };
  }

  function getVisibleJobScanEntries() {
    return JobRepository.syncCards().map((card, index) => getCardScanEntry(card, index));
  }

  function getProcessedJobKeySet(state) {
    return new Set(Array.isArray(state && state.processedKeys) ? state.processedKeys.filter(Boolean) : []);
  }

  function buildProcessedJobPatch(state, job, domInfo, extra) {
    const processedKeys = getProcessedJobKeySet(state);
    const key = getJobScanKey(job, domInfo);
    const pendingKey = normalizeText(state && state.pendingJobKey);
    if (pendingKey) processedKeys.add(pendingKey);
    if (key) processedKeys.add(key);
    return Object.assign({
      processedKeys: Array.from(processedKeys),
      cursorIndex: Math.max(Number(state && state.cursorIndex || 0) + 1, processedKeys.size),
      scanDiscoveredCount: Math.max(Number(state && state.scanDiscoveredCount || 0), processedKeys.size),
      scanNoProgressCount: 0,
    }, extra || {});
  }

  // 保存真实左栏滚动容器的位置和当前卡片锚点，聊天返回或完整恢复 URL 后可以继续扫描。
  function captureJobListPosition(preferredJob) {
    const cards = getJobCards();
    const preferredKey = getJobScanKey(preferredJob);
    const anchor = cards.find((card, index) => {
      if (!preferredKey) return false;
      return getCardScanEntry(card, index).key === preferredKey;
    }) || cards.find((card) => /active|selected|cur|current/.test(String(card.className || ''))) || cards[0];
    const scroller = findScrollParent(anchor) || document.scrollingElement || document.documentElement;
    const anchorIndex = anchor ? cards.indexOf(anchor) : -1;
    const anchorEntry = anchorIndex >= 0 ? getCardScanEntry(anchor, anchorIndex) : null;
    return {
      listScrollTop: Math.max(0, Number(scroller && scroller.scrollTop || 0)),
      listAnchorKey: anchorEntry && anchorEntry.key || preferredKey || '',
    };
  }

  async function restoreJobListPosition(state) {
    if (!state || !isJobListRoute()) return false;
    await waitForVisibleJobList(Math.max(3000, getWaitTimeout() * 1000));
    JobRepository.syncCards();

    const targetTop = Math.max(0, Number(state.listScrollTop || 0));
    const anchorKey = normalizeText(state.listAnchorKey);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const entries = getVisibleJobScanEntries();
      const anchored = anchorKey && entries.find((item) => item.key === anchorKey);
      if (anchored) {
        anchored.card.scrollIntoView({ block: 'center', inline: 'nearest' });
        return true;
      }

      const anchor = entries.length ? entries[0].card : document.querySelector('li.job-card-box');
      const scroller = findScrollParent(anchor) || document.scrollingElement || document.documentElement;
      if (!scroller || targetTop <= 0) break;
      const beforeTop = Number(scroller.scrollTop || 0);
      const beforeRenderSignature = getVisibleJobListRenderSignature();
      const beforeResponseSerial = Number(runtime.jobListResponseSerial || 0);
      scroller.scrollTop = targetTop;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      await waitForJobListRenderChange(beforeRenderSignature, beforeResponseSerial, 700);
      JobRepository.syncCards();
      if (Number(scroller.scrollTop || 0) >= targetTop - 2 || Number(scroller.scrollTop || 0) <= beforeTop) break;
    }
    return Boolean(targetTop > 0);
  }

  // 保留旧游标字段用于日志和记录兼容；实际扫描进度由 processedKeys 决定。
  function findSelectedCardIndex() {
    const cards = getJobCards();
    const selected = cards.findIndex((card) => {
      const className = String(card.className || '');
      return /active|selected|cur|current/.test(className);
    });
    return selected >= 0 ? selected : 0;
  }

  // 从 DOM 卡片提取岗位名、公司、薪资、城市和可用于匹配的 key。
  function extractCardInfo(card) {
    const text = normalizeText(card.innerText || card.textContent || '');
    const salary = normalizeText((card.querySelector('.job-salary, .salary, [class*="salary"]') || {}).textContent || '');
    const jobName = cleanDomJobName(readFirstElementText(card, [
      'a.job-name',
      '.job-name a',
      '.job-name',
      'a[class*="job-name"]',
      '.job-title a',
      '.job-title',
      '[class*="job-name"]',
    ]), salary);
    const company = normalizeText((card.querySelector('.boss-name, .company-name, .company-text') || {}).textContent || '');
    const city = normalizeText((card.querySelector('.company-location, [class*="location"]') || {}).textContent || '');
    const keys = [];

    for (const element of [card].concat(Array.from(card.querySelectorAll('a, [data-jobid], [data-job-id], [data-id], [data-lid], [data-securityid], [data-security-id]')))) {
      for (const attr of ['data-jobid', 'data-job-id', 'data-id', 'data-lid', 'data-securityid', 'data-security-id']) {
        const value = element.getAttribute && element.getAttribute(attr);
        if (value) keys.push(value);
      }

      const href = element.getAttribute && element.getAttribute('href');
      if (href) {
        const detailMatch = href.match(/\/job_detail\/([A-Za-z0-9_~-]+)(?:\.html)?/);
        if (detailMatch && detailMatch[1]) keys.push(detailMatch[1]);

        const matches = href.match(/(?:jobId=|encryptJobId=|securityId=)([A-Za-z0-9_~-]+)/g) || [];
        matches.forEach((match) => {
          const value = match.split(/[=/]/).pop();
          if (value) keys.push(value);
        });
      }
    }

    const fallbackLines = text.split(/\s+/).filter(Boolean);
    return {
      text,
      jobName: jobName || fallbackLines[0] || '',
      salary,
      company,
      city,
      keys: Array.from(new Set(keys.map(String))),
      signature: makeSignature(jobName || fallbackLines[0] || '', company, salary),
      looseSignature: makeLooseSignature(jobName || fallbackLines[0] || '', company),
    };
  }

  // 按选择器列表读取第一个非空文本，用来兼容 BOSS 多版 DOM 结构。
  function readFirstElementText(root, selectors) {
    for (const selector of selectors || []) {
      const element = root && root.querySelector && root.querySelector(selector);
      const text = normalizeText(element && (element.innerText || element.textContent));
      if (text) return text;
    }
    return '';
  }

  // DOM 中岗位名有时会拼接薪资，这里剥离薪资后再做签名匹配。
  function cleanDomJobName(jobName, salary) {
    let text = normalizeText(jobName);
    const salaryText = normalizeText(salary);
    if (salaryText) text = normalizeText(text.replace(salaryText, ''));
    text = text.replace(/[\uE000-\uF8FF][\uE000-\uF8FF\d.,+\-~Kk万年月薪\/·]*$/g, '');
    return normalizeText(text);
  }

  // 从详情 DOM/HTML 中读取 Boss 活跃度；在线标签和普通活跃时间位于不同节点。
  function extractBossActiveInfoFromRoot(root, hiddenClasses, options) {
    const container = root && root.querySelector
      ? (root.querySelector('.job-detail-body') || root)
      : null;
    if (!container) return {};

    const visibleOnly = !(options && options.visibleOnly === false);
    const onlineElement = findBossActiveElement(container, '.boss-online-tag', visibleOnly);
    if (onlineElement) {
      return {
        bossActiveTimeDesc: cleanBossActiveElementText(onlineElement, hiddenClasses) || '在线',
        bossOnline: true,
      };
    }

    const activeElement = findBossActiveElement(container, '.boss-active-time', visibleOnly);
    const activeText = cleanBossActiveElementText(activeElement, hiddenClasses);
    if (!activeText) return {};

    return {
      bossActiveTimeDesc: activeText,
      bossOnline: normalizeBossActiveText(activeText) === '在线',
    };
  }

  // 在指定根节点中查找活跃度元素，可按调用场景选择是否要求可见。
  function findBossActiveElement(root, selector, visibleOnly) {
    return Array.from(root ? root.querySelectorAll(selector) : [])
      .find((element) => !visibleOnly || isVisible(element));
  }

  // 清洗活跃度节点文本，移除图标/隐藏节点后归一成可匹配标签。
  function cleanBossActiveElementText(element, hiddenClasses) {
    if (!element) return '';

    const clone = element.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, iframe, svg, i, #zhipin-auto-greeting-root').forEach((item) => item.remove());
    const text = hiddenClasses
      ? cleanElementText(clone, hiddenClasses)
      : normalizeText(clone.textContent || clone.innerText || element.getAttribute('title') || element.getAttribute('aria-label') || '');
    return getBossActiveOptionLabel(text);
  }

  // 从右侧岗位详情 DOM 读取可见信息，作为详情接口缺失时的补充。
  function extractDetailInfo() {
    const root = Array.from(document.querySelectorAll('.job-detail-box'))
      .find((element) => isVisible(element));
    if (!root) return {};

    const detail = {};
    const jobName = normalizeText((root.querySelector('.job-detail-header .job-name') || {}).textContent || '');
    const salary = getReadableSalary((root.querySelector('.job-detail-header .job-salary') || {}).textContent || '');
    if (jobName) detail.jobName = jobName;
    if (salary) detail.salary = salary;

    const bossRoot = root.querySelector('.job-boss-info');
    if (bossRoot) {
      const nameElement = bossRoot.querySelector('h2.name');
      if (nameElement) {
        const clone = nameElement.cloneNode(true);
        clone.querySelectorAll('i, .boss-online-tag, .boss-active-time').forEach((item) => item.remove());
        detail.bossName = normalizeText(clone.textContent || '');
      }

      const attr = normalizeText((bossRoot.querySelector('.boss-info-attr') || {}).textContent || '');
      const parts = attr.split('·').map(normalizeText).filter(Boolean);
      if (parts[0]) detail.company = parts[0];
      if (parts.length > 1) detail.bossTitle = parts[parts.length - 1];
    }

    const bossActiveInfo = extractBossActiveInfoFromRoot(root);
    if (bossActiveInfo.bossActiveTimeDesc) detail.bossActiveTimeDesc = bossActiveInfo.bossActiveTimeDesc;
    if (bossActiveInfo.bossOnline) detail.bossOnline = true;

    const tags = Array.from(root.querySelectorAll('.job-detail-header .tag-list li'))
      .map((element) => normalizeText(element.textContent || ''))
      .filter(Boolean);
    if (tags[0]) detail.city = tags[0];
    if (tags[1]) detail.experience = tags[1];
    if (tags[2]) detail.degree = tags[2];

    const address = normalizeText((root.querySelector('.job-address-desc') || {}).textContent || '');
    if (address) detail.address = address;

    return detail;
  }

  // 根据岗位 key 组装详情接口 URL，用于主动补拉详情。
  function getJobDetailRequestIdentity(job) {
    const rawJob = job && job.rawJob || {};
    const rawDetail = job && job.rawDetail || {};
    const rawJobInfo = rawDetail.jobInfo || {};
    const identity = {
      encryptJobId: normalizeText(job && (
        job.encryptJobId ||
        rawJob.encryptJobId ||
        rawJob.encryptId ||
        rawJob.jobId ||
        rawJob.job_id ||
        rawJobInfo.encryptJobId ||
        rawJobInfo.encryptId ||
        rawJobInfo.jobId ||
        rawJobInfo.job_id
      )),
      securityId: normalizeText(job && (job.securityId || rawJob.securityId || rawDetail.securityId || rawJobInfo.securityId)),
      lid: normalizeText(job && (job.lid || rawJob.lid || rawDetail.lid || rawJobInfo.lid)),
    };

    getRouteJobDetailIdentities().some((routeIdentity) => {
      if (!isRouteIdentityCompatible(identity, routeIdentity)) return false;
      if (!identity.encryptJobId && routeIdentity.encryptJobId) identity.encryptJobId = routeIdentity.encryptJobId;
      if (!identity.securityId && routeIdentity.securityId) identity.securityId = routeIdentity.securityId;
      if (!identity.lid && routeIdentity.lid) identity.lid = routeIdentity.lid;
      return Boolean(identity.securityId && identity.lid);
    });

    return identity;
  }

  function buildJobDetailApiUrl(job) {
    const identity = getJobDetailRequestIdentity(job);
    const securityId = identity.securityId;
    const lid = identity.lid;
    if (!securityId || !lid) return '';

    const url = new URL('/wapi/zpgeek/job/detail.json', location.origin);
    url.searchParams.set('securityId', securityId);
    url.searchParams.set('lid', lid);
    url.searchParams.set('_', String(Date.now()));
    return url.href;
  }

  function getRouteJobDetailIdentities() {
    return [
      runtime.latestRouteUrl,
      runtime.initialPageUrl,
      location.href,
    ]
      .map(parseJobDetailIdentityFromUrl)
      .filter(Boolean);
  }

  function parseJobDetailIdentityFromUrl(href) {
    try {
      if (!href) return null;
      const url = new URL(href, location.href);
      if (url.origin !== location.origin) return null;

      const pathname = url.pathname.replace(/\/+$/, '');
      const detailMatch = pathname.match(/\/job_detail\/([A-Za-z0-9_~-]+)(?:\.html)?$/);
      const encryptJobId = normalizeText(
        url.searchParams.get('jobId') ||
        url.searchParams.get('encryptJobId') ||
        url.searchParams.get('encryptId') ||
        (detailMatch && detailMatch[1])
      );
      const securityId = normalizeText(url.searchParams.get('securityId'));
      const lid = normalizeText(url.searchParams.get('lid'));
      if (!encryptJobId && !securityId && !lid) return null;

      return { encryptJobId, securityId, lid, href: url.href };
    } catch (_) {
      return null;
    }
  }

  function isRouteIdentityCompatible(jobIdentity, routeIdentity) {
    if (!routeIdentity) return false;
    const jobId = normalizeText(jobIdentity && jobIdentity.encryptJobId);
    const routeJobId = normalizeText(routeIdentity.encryptJobId);
    if (jobId && routeJobId && jobId !== routeJobId) return false;
    return true;
  }

  // 从 performance 资源记录里找最近一次列表接口，主动补抓时使用。
  function findLatestJobListApiUrl() {
    const resource = findLatestJobListApiResource();
    return resource && resource.url || '';
  }

  // 返回最近列表资源的 URL 和完成时间；对象形式便于与 fetch/XHR 捕获记录按时间统一排序。
  function findLatestJobListApiResource() {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return null;

    const entries = performance.getEntriesByType('resource')
      .filter((entry) => APP.jobListApiPattern.test(entry.name))
      .sort((a, b) => b.startTime - a.startTime);
    if (!entries.length) return null;
    return {
      url: entries[0].name,
      capturedAt: getResourceEntryCompletedAt(entries[0]),
      source: 'performance-buffer',
    };
  }

  // 从 performance 资源记录里找点击岗位后出现的详情接口。
  function findLatestJobDetailApiUrl(resourceStartedAt) {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return '';

    const minimumStart = Math.max(0, Number(resourceStartedAt || 0) - 100);
    const entries = performance.getEntriesByType('resource')
      .filter((entry) => APP.jobDetailApiPattern.test(entry.name) && entry.startTime >= minimumStart)
      .sort((a, b) => b.startTime - a.startTime);
    return entries.length ? entries[0].name : '';
  }

  // 根据详情字段拼出岗位 HTML 页面地址，用于补抓描述和公司信息。
  function buildJobHtmlDetailUrl(detail) {
    const encryptJobId = normalizeText(detail && detail.encryptJobId);
    const securityId = normalizeText(detail && detail.securityId);
    if (!encryptJobId || !securityId) return '';

    const url = new URL(`/job_detail/${encodeURIComponent(encryptJobId)}.html`, location.origin);
    url.searchParams.set('securityId', securityId);
    url.searchParams.set('ka', `company_more_job_${encryptJobId}`);
    return url.href;
  }

  // 根据详情字段拼出公司主页地址，用于补抓工商信息。
  function buildCompanyHtmlUrl(detail) {
    const rawDetail = detail && detail.rawDetail || {};
    const brandInfo = rawDetail.brandComInfo || rawDetail.brandInfo || rawDetail.companyInfo || {};
    const brandId = normalizeText(detail && detail.brandId) ||
      normalizeText(detail && detail.rawJob && detail.rawJob.encryptBrandId) ||
      normalizeText(brandInfo.encryptBrandId);
    if (!brandId) return '';

    return new URL(`/gongsi/${encodeURIComponent(brandId)}.html`, location.origin).href;
  }

  // 解析岗位详情 HTML，提取接口没有给全的岗位描述、地址、公司链接等。
  function parseJobHtmlDetail(html, sourceUrl) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(html || ''), 'text/html');
    const hiddenClasses = getHtmlHiddenClassNames(doc);
    const businessInfo = extractBusinessInfo(doc, hiddenClasses);
    const jobInfo = extractInlineJobInfo(html);
    const bossInfo = parseBossHtmlInfo(doc, hiddenClasses);
    const sideCompany = parseSideCompanyInfo(doc, hiddenClasses);
    const mapElement = doc.querySelector('.company-address .job-location-map, .job-location-map');
    const mapPoint = parseMapPoint(mapElement && mapElement.getAttribute('data-lat'));
    const companyFullName = businessInfo['公司名称'] || businessInfo['企业名称'] || '';
    const companyShortName = normalizeText(jobInfo.company) ||
      firstTextFromSelectors(doc, [
        '.sider-company .company-info a[title]',
        '.sider-company .company-info a:last-child',
        '.smallbanner .detail-op .info',
      ], hiddenClasses);

    const postDescriptionElement = doc.querySelector('.job-detail .job-keyword-list + .job-sec-text') ||
      Array.from(doc.querySelectorAll('.job-detail > .job-detail-section .job-sec-text'))
        .find((element) => /岗位|职责|任职|要求|经验|开发|工作/.test(cleanElementText(element, hiddenClasses)));
    const companyIntroduceElement = doc.querySelector('.job-detail-company .company-info-box .job-sec-text');
    const addressElement = doc.querySelector('.company-address .location-address') ||
      doc.querySelector('.job-location .location-address');
    const htmlSalary = firstTextFromSelectors(doc, [
      '.job-primary .salary',
      '.smallbanner .salary',
      '.smallbanner .badge',
      '.job-banner .salary',
      'span.salary',
    ], hiddenClasses);

    const detail = {
      jobName: textFromSelector(doc, '.job-primary .name h1, .smallbanner .job-title', hiddenClasses) ||
        normalizeText(jobInfo.job_name),
      salary: getReadableSalary(htmlSalary || jobInfo.job_salary),
      company: companyFullName || companyShortName,
      companyShortName,
      companyFullName,
      city: textFromSelector(doc, '.job-primary .text-city', hiddenClasses),
      experience: textFromSelector(doc, '.job-primary .text-experiece, .job-primary .text-experience', hiddenClasses),
      degree: textFromSelector(doc, '.job-primary .text-degree', hiddenClasses),
      showSkills: textsFromSelector(doc, '.job-keyword-list li', hiddenClasses),
      companyLabels: textsFromSelector(doc, '.job-primary .tag-container-new > .job-tags:not(.tag-all) span', hiddenClasses)
        .concat(textsFromSelector(doc, '.smallbanner .tag-container-new > .job-tags:not(.tag-all) span', hiddenClasses)),
      postDescription: cleanElementText(postDescriptionElement, hiddenClasses),
      bossName: bossInfo.bossName,
      bossTitle: bossInfo.bossTitle,
      bossActiveTimeDesc: bossInfo.bossActiveTimeDesc,
      bossOnline: bossInfo.bossOnline,
      address: cleanElementText(addressElement, hiddenClasses),
      workAddress: cleanElementText(addressElement, hiddenClasses),
      longitude: mapPoint && mapPoint.longitude,
      latitude: mapPoint && mapPoint.latitude,
      encryptAddressId: mapElement && normalizeText(mapElement.getAttribute('data-addressid')),
      companyIntroduce: cleanElementText(companyIntroduceElement, hiddenClasses),
      businessInfo,
      legalRepresentative: businessInfo['法定代表人'] || businessInfo['法人'] || '',
      establishedDate: businessInfo['成立日期'] || businessInfo['成立时间'] || '',
      companyType: businessInfo['企业类型'] || businessInfo['公司类型'] || '',
      manageState: businessInfo['经营状态'] || businessInfo['登记状态'] || '',
      registeredCapital: businessInfo['注册资金'] || businessInfo['注册资本'] || '',
      companyStage: sideCompany.companyStage,
      companyScale: sideCompany.companyScale,
      companyIndustry: sideCompany.companyIndustry,
      htmlDetailUrl: sourceUrl,
      htmlCapturedAt: nowIso(),
      rawHtmlDetail: {
        title: normalizeText((doc.querySelector('title') || {}).textContent || ''),
        metaDescription: getMetaContent(doc, 'description'),
      },
    };

    detail.companyLabels = Array.from(new Set(detail.companyLabels.filter(Boolean)));
    detail.showSkills = Array.from(new Set(detail.showSkills.filter(Boolean)));
    return compactObject(detail);
  }

  // 解析公司主页 HTML 中的工商信息，最终会合并进岗位记录并导出。
  function parseCompanyBusinessHtml(html, sourceUrl) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(html || ''), 'text/html');
    const hiddenClasses = getHtmlHiddenClassNames(doc);
    const businessInfo = extractBusinessInfo(doc, hiddenClasses);
    const companyFullName = businessInfo['企业名称'] || businessInfo['公司名称'] || '';

    return compactObject({
      company: companyFullName,
      companyFullName,
      businessInfo,
      legalRepresentative: businessInfo['法定代表人'] || businessInfo['法人'] || '',
      establishedDate: businessInfo['成立时间'] || businessInfo['成立日期'] || '',
      companyType: businessInfo['企业类型'] || businessInfo['公司类型'] || '',
      manageState: businessInfo['经营状态'] || businessInfo['登记状态'] || '',
      registeredCapital: businessInfo['注册资本'] || businessInfo['注册资金'] || '',
      registeredAddress: businessInfo['注册地址'] || '',
      businessTerm: businessInfo['营业期限'] || '',
      businessRegion: businessInfo['所属地区'] || '',
      unifiedSocialCreditCode: businessInfo['统一社会信用代码'] || '',
      approvalDate: businessInfo['核准日期'] || '',
      formerName: businessInfo['曾用名'] || '',
      registrationAuthority: businessInfo['登记机关'] || '',
      businessIndustry: businessInfo['所属行业'] || '',
      businessScope: businessInfo['经营范围'] || '',
      companyDetailUrl: sourceUrl,
      companyDetailCapturedAt: nowIso(),
      rawCompanyDetail: {
        title: normalizeText((doc.querySelector('title') || {}).textContent || ''),
        metaDescription: getMetaContent(doc, 'description'),
      },
    });
  }

  // 从页面内联 JSON/脚本片段中兜底提取岗位信息。
  function extractInlineJobInfo(html) {
    const match = String(html || '').match(/var\s+_jobInfo\s*=\s*(\{[\s\S]*?\});/);
    if (!match) return {};

    try {
      const source = match[1]
        .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
        .replace(/'/g, '"');
      return JSON.parse(source);
    } catch (_) {
      return {};
    }
  }

  // BOSS HTML 里可能有隐藏节点；先收集隐藏 class，后续提取文本时跳过。
  function getHtmlHiddenClassNames(doc) {
    const hidden = new Set();
    const styles = Array.from(doc.querySelectorAll('style'))
      .map((style) => style.textContent || '')
      .join('\n');
    const pattern = /\.([A-Za-z_-][\w-]*)\s*\{([^}]*)\}/g;
    let match = pattern.exec(styles);

    while (match) {
      const body = match[2];
      if (/display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|width\s*:\s*0\.?1?px|height\s*:\s*0\.?1?px/i.test(body)) {
        hidden.add(match[1]);
      }
      match = pattern.exec(styles);
    }

    return hidden;
  }

  // 读取单个选择器文本，并过滤隐藏节点内容。
  function textFromSelector(root, selector, hiddenClasses) {
    return cleanElementText(root && root.querySelector(selector), hiddenClasses);
  }

  // 多选择器兜底读取第一个非空文本。
  function firstTextFromSelectors(root, selectors, hiddenClasses) {
    for (const selector of selectors) {
      const candidates = Array.from(root ? root.querySelectorAll(selector) : []);
      for (const candidate of candidates) {
        const text = cleanElementText(candidate, hiddenClasses);
        if (text) return text.replace(/\s*查看所有职位.*/g, '').trim();
      }
    }
    return '';
  }

  // 读取同类节点的文本列表，例如技能标签、福利标签。
  function textsFromSelector(root, selector, hiddenClasses) {
    return Array.from(root ? root.querySelectorAll(selector) : [])
      .map((element) => cleanElementText(element, hiddenClasses))
      .filter(Boolean);
  }

  // 克隆节点后移除隐藏子节点，避免把页面埋点/SEO 文本误采进记录。
  function cleanElementText(element, hiddenClasses) {
    if (!element) return '';

    const clone = element.cloneNode(true);
    clone.querySelectorAll('script, style, noscript, iframe, svg, #zhipin-auto-greeting-root').forEach((item) => item.remove());
    clone.querySelectorAll('*').forEach((item) => {
      const style = String(item.getAttribute('style') || '');
      const hiddenByStyle = /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
      const hiddenByClass = Array.from(item.classList || []).some((className) => hiddenClasses && hiddenClasses.has(className));
      if (hiddenByStyle || hiddenByClass || item.hidden) item.remove();
    });
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    return normalizeTextPreserveLines(clone.textContent || '');
  }

  // 从公司页中识别“法人/注册资本/经营范围”等工商字段。
  function extractBusinessInfo(doc, hiddenClasses) {
    const output = {};
    doc.querySelectorAll([
      '.business-info-box .level-list li',
      '.company-business .business-detail li',
    ].join(',')).forEach((item) => {
      const labelElement = item.querySelector('.t, span');
      const label = cleanElementText(labelElement, hiddenClasses).replace(/[：:]$/, '');
      if (!label) return;

      const clone = item.cloneNode(true);
      const clonedLabel = clone.querySelector('.t, span');
      if (clonedLabel) clonedLabel.remove();
      const value = cleanElementText(clone, hiddenClasses);
      if (value) output[label] = value;
    });
    return output;
  }

  // 从岗位 HTML 中解析 Boss 姓名、职位、活跃状态等聊天前有用字段。
  function parseBossHtmlInfo(doc, hiddenClasses) {
    const nameElement = doc.querySelector('.job-boss-info h2.name');
    let bossName = '';
    if (nameElement) {
      const clone = nameElement.cloneNode(true);
      clone.querySelectorAll('i, .boss-online-tag, .boss-active-time').forEach((item) => item.remove());
      bossName = cleanElementText(clone, hiddenClasses);
    }

    const attr = textFromSelector(doc, '.job-boss-info .boss-info-attr', hiddenClasses);
    const parts = attr.split('·').map(normalizeText).filter(Boolean);
    const bossActiveInfo = extractBossActiveInfoFromRoot(doc, hiddenClasses, { visibleOnly: false });
    return {
      bossName,
      bossTitle: parts.length > 1 ? parts[parts.length - 1] : '',
      bossActiveTimeDesc: bossActiveInfo.bossActiveTimeDesc,
      bossOnline: Boolean(bossActiveInfo.bossOnline),
    };
  }

  // 从岗位详情侧栏读取公司简称、阶段、规模等补充信息。
  function parseSideCompanyInfo(doc, hiddenClasses) {
    const side = doc.querySelector('.sider-company');
    const rows = Array.from(side ? side.querySelectorAll('p') : [])
      .map((row) => cleanElementText(row, hiddenClasses))
      .filter((text) => text && text !== '公司基本信息');

    return {
      companyStage: rows[0] || '',
      companyScale: rows[1] || '',
      companyIndustry: rows[2] || '',
    };
  }

  // 解析地图坐标字符串，导出时拆成经纬度字段。
  function parseMapPoint(value) {
    const parts = String(value || '').split(',').map((item) => Number(item));
    if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null;
    return {
      longitude: parts[0],
      latitude: parts[1],
    };
  }

  // 读取 HTML meta 内容，作为标题/描述等兜底来源。
  function getMetaContent(doc, name) {
    const element = doc.querySelector(`meta[name="${name}"]`);
    return normalizeText(element && element.getAttribute('content'));
  }

  // 合并岗位信息：后到的详情字段覆盖空值或更低质量字段，保留原始 raw 数据。
  function mergeJobInfo(job, detail) {
    if (!detail || !Object.keys(detail).length) return job;

    const merged = Object.assign({}, job);
    const readableDetailSalary = getReadableSalary(detail.salary);

    for (const key of ['jobName', 'company', 'bossName', 'bossTitle', 'city', 'experience', 'degree']) {
      if (detail[key] && (!merged[key] || merged.domOnly)) {
        merged[key] = detail[key];
      }
    }

    if (detail.company && merged.company !== detail.company) {
      merged.company = detail.company;
    }
    if (detail.bossName) merged.bossName = detail.bossName;
    if (detail.bossTitle) merged.bossTitle = detail.bossTitle;
    if (detail.jobName && (!merged.jobName || merged.domOnly)) merged.jobName = detail.jobName;
    if (readableDetailSalary) {
      merged.salary = readableDetailSalary;
    }

    [
      'positionName',
      'bossActiveTimeDesc',
      'bossOnline',
      'bossAvatar',
      'bossCertificated',
      'address',
      'longitude',
      'latitude',
      'staticMapUrl',
      'encryptAddressId',
      'postDescription',
      'recruitmentCountDesc',
      'positionCode',
      'jobType',
      'jobStatusDesc',
      'showSkills',
      'companyLogo',
      'companyFullName',
      'companyShortName',
      'companyStage',
      'companyScale',
      'companyIndustry',
      'companyIntroduce',
      'companyLabels',
      'businessInfo',
      'legalRepresentative',
      'establishedDate',
      'companyType',
      'manageState',
      'registeredCapital',
      'registeredAddress',
      'businessTerm',
      'businessRegion',
      'unifiedSocialCreditCode',
      'approvalDate',
      'formerName',
      'registrationAuthority',
      'businessIndustry',
      'businessScope',
      'brandId',
      'detailSource',
      'detailSourceUrl',
      'detailCapturedAt',
      'workAddress',
      'htmlDetailUrl',
      'htmlCapturedAt',
      'companyDetailUrl',
      'companyDetailCapturedAt',
    ].forEach((key) => {
      if (detail[key] !== undefined && detail[key] !== null && detail[key] !== '') {
        merged[key] = Array.isArray(detail[key])
          ? detail[key].slice()
          : (typeof detail[key] === 'object' ? Object.assign({}, detail[key]) : detail[key]);
      }
    });

    if (detail.encryptJobId) merged.encryptJobId = detail.encryptJobId;
    if (detail.securityId) merged.securityId = detail.securityId;
    if (detail.lid) merged.lid = detail.lid;
    if (detail.rawDetail) merged.rawDetail = detail.rawDetail;
    if (detail.rawHtmlDetail) merged.rawHtmlDetail = detail.rawHtmlDetail;
    if (detail.rawCompanyDetail) merged.rawCompanyDetail = detail.rawCompanyDetail;

    merged.signature = makeSignature(merged.jobName, merged.company, merged.salary);
    merged.looseSignature = makeLooseSignature(merged.jobName, merged.company);
    merged.rawJob = Object.assign({}, merged.rawJob || {}, {
      jobName: merged.jobName,
      brandName: merged.company,
      salaryDesc: merged.salary,
      bossName: merged.bossName,
      bossTitle: merged.bossTitle,
      positionName: merged.positionName,
      address: merged.address,
      postDescription: merged.postDescription,
      showSkills: merged.showSkills,
      brandComInfo: {
        stageName: merged.companyStage,
        scaleName: merged.companyScale,
        industryName: merged.companyIndustry,
        introduce: merged.companyIntroduce,
        labels: merged.companyLabels,
      },
    });

    return merged;
  }

  // 岗位卡片切换后，必须确认右侧详情标题和沟通按钮都属于目标岗位，避免误点上一条残留详情。
  function getJobCommunicationDetailReady(job) {
    const detail = extractDetailInfo();
    if (!detail || !detail.jobName || !areComparableTextsCompatible(job && job.jobName, detail.jobName)) return null;
    const chatButton = findChatButton(job);
    if (!chatButton) return null;
    return { detail, chatButton };
  }

  // 要求“详情标题 + 公司 + 按钮身份”持续稳定一段时间，吸收 SPA 中旧详情响应晚到造成的瞬时回写。
  function waitForJobCommunicationDetail(job, timeout, settleMs) {
    const stableDuration = Math.max(0, Number(settleMs === undefined ? 300 : settleMs));
    let stableSince = 0;
    let stableIdentity = '';
    return waitFor(
      () => {
        const ready = getJobCommunicationDetailReady(job);
        if (!ready) {
          stableSince = 0;
          stableIdentity = '';
          return null;
        }

        // 任一可识别字段发生变化都重新计时，只有整个详情组合稳定后才允许沟通。
        const identity = [
          normalizeText(ready.detail && ready.detail.jobName),
          normalizeText(ready.detail && ready.detail.company),
          normalizeText(ready.chatButton && ready.chatButton.getAttribute('ka')),
          normalizeText(ready.chatButton && ready.chatButton.getAttribute('href')),
        ].join('|');
        if (identity !== stableIdentity) {
          stableIdentity = identity;
          stableSince = Date.now();
        }
        return Date.now() - stableSince >= stableDuration ? ready : null;
      },
      Math.max(2000, Number(timeout || getWaitTimeout() * 1000)),
      '当前岗位详情与沟通按钮',
      {
        observerRoot: getJobDetailObserverRoot(),
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
        attributeFilter: ['class', 'href', 'ka', 'style', 'hidden'],
        // 稳定窗口结束时 DOM 可能不再变化，需要低频复核时间条件。
        pollInterval: 120,
      },
    );
  }

  // 收集页面上可见的“立即沟通/继续沟通”按钮。
  // BOSS 不同版本这里可能是 a 也可能是 button，class 有的只有 op-btn-chat、有的同时带 op-btn，
  // 所以选择器不能写死成 a.op-btn.op-btn-chat，否则某些岗位会一个按钮都找不到。
  function collectVisibleChatButtons() {
    const elements = Array.from(document.querySelectorAll('a.op-btn-chat, button.op-btn-chat, a.op-btn.op-btn-chat'));
    return elements.filter((element) => isVisible(element)
      && /立即沟通|继续沟通/.test(normalizeText(element.innerText || element.textContent || '')));
  }

  // 左侧岗位卡片里也有同名按钮，详情区的按钮才是当前详情岗位的沟通入口。
  function isChatButtonInJobList(element) {
    return Boolean(element.closest('.job-card-box, .job-list-box, .job-list-container, .job-list-wrapper'));
  }

  // 在岗位详情页查找“立即沟通/继续沟通”按钮，点击它会进入聊天页或直接发招呼语。
  function findChatButton(job) {
    const candidates = collectVisibleChatButtons();
    if (!candidates.length) return null;
    const encryptJobId = normalizeText(job && job.encryptJobId);
    if (!encryptJobId) return candidates[0] || null;

    const matched = candidates.find((element) => {
      const identityText = [
        element.getAttribute('ka'),
        element.getAttribute('href'),
        element.getAttribute('data-jobid'),
        element.getAttribute('data-job-id'),
      ].filter(Boolean).join('|');
      return identityText.includes(encryptJobId);
    });
    if (matched) return matched;

    // 按钮可能压根没带 ka/href，也可能换了加密参数名。此时只要详情区只有一个沟通按钮，
    // 就可以认定它是当前岗位的按钮——调用方已经校验过右侧标题属于目标岗位。
    const detailCandidates = candidates.filter((element) => !isChatButtonInJobList(element));
    if (detailCandidates.length === 1) {
      logDebugEvent('chat_button_identity_fallback', {
        encryptJobId,
        buttonText: normalizeText(detailCandidates[0].innerText || detailCandidates[0].textContent || ''),
        buttonKa: detailCandidates[0].getAttribute('ka') || '',
        buttonHref: detailCandidates[0].getAttribute('href') || '',
        candidateCount: candidates.length,
      }, 'warn');
      return detailCandidates[0];
    }
    return null;
  }

  // 详情等待失败时把现场信息一次性记进调试日志。
  // BOSS 禁止开 DevTools，出问题时只能靠这段快照判断是详情没渲染、按钮没了，还是标题没切过去。
  function collectJobDetailDiagnosis(job) {
    const detailRoot = Array.from(document.querySelectorAll('.job-detail-box')).find((element) => isVisible(element)) || null;
    const detail = detailRoot ? extractDetailInfo() : {};
    const dialog = findBossPlatformDialog();
    return {
      href: location.href,
      hasDetailRoot: Boolean(detailRoot),
      detailJobName: normalizeText(detail && detail.jobName),
      detailCompany: normalizeText(detail && detail.company),
      targetJobName: normalizeText(job && job.jobName),
      targetCompany: normalizeText(job && job.company),
      targetEncryptJobId: normalizeText(job && job.encryptJobId),
      chatButtons: collectVisibleChatButtons().map((element) => ({
        text: normalizeText(element.innerText || element.textContent || ''),
        ka: element.getAttribute('ka') || '',
        href: element.getAttribute('href') || '',
        inJobList: isChatButtonInJobList(element),
      })),
      dialogKind: normalizeText(dialog && dialog.kind),
    };
  }

  // 聊天页常用语按钮定位，当前发送流程主要使用文本注入，这里保留给兼容判断。
  function findCommonPhraseButton() {
    const selectors = [
      'div[aria-label="常用语"]',
      '[aria-label="常用语"]',
      '.btn-dict',
      '[class*="btn-dict"]',
    ];

    for (const selector of selectors) {
      const element = Array.from(document.querySelectorAll(selector)).find((item) => !isOwnUiElement(item) && isVisible(item));
      if (element) return element;
    }

    return Array.from(document.querySelectorAll('button, div, span, a'))
      .find((element) => !isOwnUiElement(element) && isVisible(element) && /常用语/.test(normalizeText(element.innerText || element.textContent || element.getAttribute('aria-label') || '')));
  }

  // 定位聊天输入框。BOSS 可能使用 contenteditable div，也可能包在不同容器里。
  function findChatInput() {
    const selectors = [
      '#chat-input.chat-input[contenteditable="true"]',
      '#chat-input.chat-input',
      '.chat-input[contenteditable="true"]',
      '[contenteditable="true"].chat-input',
      '.chat-input',
      '[class*="chat-input"]',
      'textarea',
      '[contenteditable="true"]',
    ];

    for (const selector of selectors) {
      const element = Array.from(document.querySelectorAll(selector))
        .find((item) => !isOwnUiElement(item) && isVisible(item));
      if (element) return element;
    }

    return null;
  }

  // 定位聊天页发送按钮；Enter 发送失败时会作为兜底点击。
  function findSendButton() {
    const selectors = [
      'button.btn-send',
      '.chat-op button',
      '.chat-op [class*="send"]',
      'button[class*="send"]',
    ];

    for (const selector of selectors) {
      const found = Array.from(document.querySelectorAll(selector)).find((element) => {
        const text = normalizeText(element.innerText || element.textContent || element.getAttribute('aria-label') || '');
        const className = String(element.className || '');
        return !isOwnUiElement(element) &&
          isVisible(element) &&
          !element.disabled &&
          !/(disabled|unable)/i.test(className) &&
          (/发送/.test(text) || /send/i.test(className));
      });
      if (found) return found;
    }

    return Array.from(document.querySelectorAll('button, a, div, span')).find((element) => {
      const text = normalizeText(element.innerText || element.textContent || element.getAttribute('aria-label') || '');
      const className = String(element.className || '');
      return !isOwnUiElement(element) &&
        isVisible(element) &&
        !element.disabled &&
        !/(disabled|unable)/i.test(className) &&
        text === '发送';
    });
  }

  // 判断节点是否属于脚本面板，发送校验和点击查找时要排除自己的 UI。
  function isOwnUiElement(element) {
    return Boolean(element && element.closest && element.closest('#zhipin-auto-greeting-root'));
  }

  // 定位聊天页的图片上传 input；必须排除脚本面板自己的文件选择框。
  function findChatImageFileInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'))
      .filter((input) => !isOwnUiElement(input) && !input.disabled);
    if (!inputs.length) return null;

    const acceptOf = (input) => String(input.getAttribute('accept') || '').toLowerCase();
    const imageInputs = inputs.filter((input) => /image|\.png|\.jpe?g|\.gif|\.webp/.test(acceptOf(input)));
    if (imageInputs.length) return imageInputs[0];

    // accept 缺失时优先选择位于聊天工具栏/编辑区内的文件框。
    return inputs.find((input) => input.closest('.chat-op, .chat-editor, [class*="chat-op"], [class*="chat-editor"], [class*="toolbar"]')) || inputs[0];
  }

  // 等待图片上传入口；页面没有直接渲染 file input 时，先点开“图片”按钮再等待。
  async function waitForChatImageFileInput() {
    const existing = findChatImageFileInput();
    if (existing) return existing;

    const trigger = findChatImageTrigger();
    if (trigger) clickNative(trigger);

    return waitFor(() => findChatImageFileInput(), Math.min(getChatWaitTimeout(), 6), '聊天图片上传入口', {
      observerRoot: getChatObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden'],
      pollInterval: 200,
    });
  }

  // 在聊天工具栏中查找图片入口；只匹配明确的图片语义，并限制在聊天编辑区附近，避免误点页面其他图片。
  function findChatImageTrigger() {
    const anchor = findChatInput();
    const scope = document.querySelector('.chat-op, .chat-editor, [class*="chat-op"], [class*="chat-editor"]')
      || (anchor && anchor.closest('[class*="editor"], [class*="chat"]'))
      || null;
    if (!scope) return null;

    const candidates = Array.from(scope.querySelectorAll('button, a, div, span, i, label'))
      .filter((element) => !isOwnUiElement(element) && isVisible(element));

    return candidates.find((element) => {
      const label = normalizeText([
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
        element.className,
      ].join(' '));
      if (/常用语|表情|emoji|expression|dict/i.test(label)) return false;
      // pic/upload/附件 覆盖 BOSS 常见的图标 class 命名，避免只认 image/photo。
      return /图片|照片|附件|image|photo|picture|pic\b|upload/i.test(label);
    }) || null;
  }

  // 用 DataTransfer 把 File 写入页面自己的 file input，再触发 change。
  // 只派发 change：部分上传组件同时监听 input/change，两个事件会各上传一次，导致图片重复发送。
  function setNativeFileInputFile(input, file) {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    input.files = dataTransfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 把面板保存的 dataURL 还原成可上传的 File 对象。
  function dataUrlToFile(dataUrl, name, type) {
    const match = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(String(dataUrl || ''));
    if (!match) throw new Error('简历图片数据无效');
    const mime = type || match[1] || 'image/png';
    const payload = match[2] ? atob(match[3]) : decodeURIComponent(match[3]);
    const bytes = new Uint8Array(payload.length);
    for (let index = 0; index < payload.length; index += 1) {
      bytes[index] = payload.charCodeAt(index);
    }
    return new File([bytes], normalizeImageFileName(name, mime), { type: mime });
  }

  // 保证上传文件名带图片扩展名，避免页面按后缀校验时拒绝。
  function normalizeImageFileName(name, mime) {
    const clean = String(name || '').trim() || 'resume';
    if (/\.(png|jpe?g|gif|webp)$/i.test(clean)) return clean;
    if (/jpe?g/i.test(mime)) return `${clean}.jpg`;
    if (/gif/i.test(mime)) return `${clean}.gif`;
    if (/webp/i.test(mime)) return `${clean}.webp`;
    return `${clean}.png`;
  }

  // 聊天记录根节点去重，避免 .chat-message 嵌套在 .chat-message-list 里重复统计。
  function getConversationMessageRoots() {
    const roots = Array.from(document.querySelectorAll('.chat-record, .chat-message-list, .chat-message, .chat-conversation'))
      .filter((element) => !isOwnUiElement(element) && isVisible(element));
    return roots.filter((element) => !roots.some((other) => other !== element && other.contains(element)));
  }

  // 收集聊天记录中的图片地址（多重集），用于判断发送后是否新增图片消息。
  function getConversationImageList() {
    const urls = [];
    getConversationMessageRoots().forEach((root) => {
      const clone = root.cloneNode(true);
      clone.querySelectorAll([
        '[class*="avatar"]',
        '[class*="figure"]',
        '[class*="emoji"]',
        '[class*="emotion"]',
        '[class*="expression"]',
        '.chat-input',
        'textarea',
        'input',
        '[contenteditable="true"]',
        '#zhipin-auto-greeting-root',
      ].join(',')).forEach((item) => item.remove());
      clone.querySelectorAll('img').forEach((img) => {
        const src = img.getAttribute('src');
        if (src) urls.push(src);
      });
    });
    return urls;
  }

  // 对比发送前后图片列表，统计聊天记录中新增的图片数量。
  function countNewConversationImages(beforeUrls) {
    const remaining = new Map();
    (beforeUrls || []).forEach((src) => remaining.set(src, (remaining.get(src) || 0) + 1));

    let added = 0;
    getConversationImageList().forEach((src) => {
      const left = remaining.get(src) || 0;
      if (left > 0) remaining.set(src, left - 1);
      else added += 1;
    });
    return added;
  }

  // 等待图片真正出现在聊天记录：先观察自动发送，再兜底点一次页面发送按钮（图片预览常在那里）。
  // 图片上传后的确认窗口（秒）：至少 15 秒。
  // 原来写死 min(等待上限, 10)，大图/弱网时 10 秒内渲染不出新图 → 判为“发送未确认” → 外层重试 → 又传一张。
  // 一个会话出现 4 张简历图就是这么来的。窗口放大只是让确认更准，真正防重复靠“上传后不重试”。
  function getImageConfirmTimeoutSeconds(baseSeconds) {
    const base = Math.max(1, Number(baseSeconds) || 0);
    return Math.min(30, Math.max(15, base));
  }

  async function waitForConversationImageSent(beforeImages) {
    const watchOptions = {
      observerRoot: getChatObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'src'],
      pollInterval: 300,
    };

    // 只等待页面自动发送图片，绝不点击发送按钮：BOSS 选择文件后会自行上传发送，
    // 再点一次会把同一张图发两遍。
    try {
      await waitFor(() => (countNewConversationImages(beforeImages) > 0 ? true : null), getImageConfirmTimeoutSeconds(getChatWaitTimeout()), '简历图片发送确认', watchOptions);
      return true;
    } catch (_) {}

    const dialog = inspectBossPlatformDialog({ dismissSoft: true });
    if (dialog && dialog.kind === 'hard_limit') {
      throw createPauseError(formatBossDialogPauseMessage(dialog));
    }

    // 超时后再确认一次平台限制弹窗：硬限制需要暂停，软提醒已被 dismissSoft 处理。
    const lateDialog = inspectBossPlatformDialog({ dismissSoft: true });
    if (lateDialog && lateDialog.kind === 'hard_limit') {
      throw createPauseError(formatBossDialogPauseMessage(lateDialog));
    }
    return false;
  }

  // 读取本地文件为 dataURL，用于把简历图片持久化到 IndexedDB。
  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }

  // 面板里展示图片大小，按 KB/MB 输出。
  function formatFileSize(bytes) {
    const size = Number(bytes || 0);
    if (!size) return '0KB';
    if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))}KB`;
    return `${(size / 1024 / 1024).toFixed(1)}MB`;
  }

  // 把文本压成“只留有效字符”的形式再比：BOSS 渲染时可能插入空格/换行，标点也可能不同。
  function compactForMatch(text) {
    return String(text || '').replace(/[\s\u3000]+/g, '').toLowerCase();
  }

  // 会话级判重：台账是我们自己记的，会因 key 漂移、清缓存、换浏览器而漏记；
  // 但聊天记录不会骗人。会话里已经出现我们配置的追加语句（它在图片之后发），
  // 就说明这个岗位的流程早就走完了，绝不能再发第二张简历图。
  //
  // 只认「追加语句」，不认招呼语：消息页补发的顺序是 招呼语 -> 图片 -> 追加语句，
  // 拿招呼语当判据会把**本轮刚发出去的那句**当成历史记录，直接把图片跳过 —— 图片永远发不出去。
  // 追加语句一定在图片之后，只要它在，图必然已经发过，作为判据既准又不会自伤。
  function getConversationHandledReason(job, textOverride) {
    const conversationText = compactForMatch(textOverride != null ? textOverride : getCurrentConversationText());
    if (!conversationText) return '';

    const followUp = compactForMatch(normalizeMessageText(interpolateText(config.resumeImageFollowUpText || '', job || {})));
    // 太短的文本容易误命中（比如“您好”），要求至少 8 个字符。
    if (followUp.length >= 8 && conversationText.includes(followUp)) return 'followUpText';

    return '';
  }

  // 读图片原始尺寸；跨域图片只读 naturalWidth/Height 不需要 canvas，不会被安全策略挡。
  function loadImageNaturalSize(url, timeoutMs) {
    return new Promise((resolve) => {
      if (!url) {
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const image = new Image();
      image.onload = () => finish({
        width: Number(image.naturalWidth || image.width || 0),
        height: Number(image.naturalHeight || image.height || 0),
      });
      image.onerror = () => finish(null);
      setTimeout(() => finish(null), Math.max(600, Number(timeoutMs) || 1500));
      image.src = url;
    });
  }

  // 第二道会话级判据：会话里已经有一张和本地简历图尺寸完全一致的图片。
  // 追加语句为空时只能靠这个兜底；正常情况优先用文本判据（更准）。
  async function conversationHasOurResumeImage() {
    let asset = runtime.resumeImageAsset;
    if (!asset || !asset.dataUrl) asset = await ResumeImageService.loadAsset();
    if (!asset || !asset.dataUrl) return false;

    const ours = await loadImageNaturalSize(asset.dataUrl, 1500);
    if (!ours || !ours.width || !ours.height) return false;

    // 只看最后几张：早期图片跟这次发送无关。
    const urls = getConversationImageList().slice(-4);
    for (const url of urls) {
      const size = await loadImageNaturalSize(url, 1200);
      if (size && Math.abs(size.width - ours.width) <= 2 && Math.abs(size.height - ours.height) <= 2) return true;
    }
    return false;
  }

  // 会话里已经有我们发过的内容：用特殊错误中断上传，由 sendAfterGreeting 转成“已发送”。
  function createAlreadySentError(reason) {
    const error = new Error('会话里已经有我们发过的内容，跳过重复发送');
    error.zhipinAlreadySent = true;
    error.alreadySentReason = reason || '';
    return error;
  }

  // 简历图片发送台账：多面标识 -> 发送时间戳。
  // 为什么不放 RunState：RunState 是「这一轮运行」的状态，招聘页每次点「开始」都会整体重写，
  // 里面那份 resumeImageSentKeys 会被清空，于是新起一轮就忘了哪些岗位已经发过图 —— 重复发图的根源。
  // 台账单独存，跨轮次、跨标签页、跨脚本升级都保留；旧版本的 RunState.resumeImageSentKeys 仍作为兼容源读取。
  const RESUME_SENT_LIMIT = 2000;
  const ResumeImageSentStore = {
    load() {
      try {
        const raw = localStorage.getItem(APP.resumeSentKey);
        const parsed = raw ? JSON.parse(raw) : null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        return parsed;
      } catch (_) {
        return {};
      }
    },

    save(map) {
      try {
        localStorage.setItem(APP.resumeSentKey, JSON.stringify(map));
      } catch (_) {}
    },

    // 命中任意一个标识就算发过。
    hasAny(keys) {
      const list = (Array.isArray(keys) ? keys : [keys]).map(normalizeText).filter(Boolean);
      if (!list.length) return false;
      const map = this.load();
      if (list.some((key) => map[key])) return true;
      // 兼容 v0.4.7 及更早：那时只写 RunState.resumeImageSentKeys。
      const runState = RunState.load() || {};
      const legacy = Array.isArray(runState.resumeImageSentKeys) ? runState.resumeImageSentKeys : [];
      return list.some((key) => legacy.includes(key));
    },

    // sentAt 可选：回填历史记录时用原始发送时间，按时间淘汰时不会把新记录挤掉。
    addAll(keys, sentAt) {
      const list = (Array.isArray(keys) ? keys : [keys]).map(normalizeText).filter(Boolean);
      if (!list.length) return;
      const map = this.load();
      const at = Number(sentAt);
      list.forEach((key) => { map[key] = at > 0 ? at : Date.now(); });
      const all = Object.keys(map);
      // 超量后按时间淘汰最旧的，避免 localStorage 无限膨胀。
      if (all.length > RESUME_SENT_LIMIT) {
        all.sort((a, b) => Number(map[a] || 0) - Number(map[b] || 0))
          .slice(0, all.length - RESUME_SENT_LIMIT)
          .forEach((item) => { delete map[item]; });
      }
      this.save(map);
    },

    removeAll(keys) {
      const list = (Array.isArray(keys) ? keys : [keys]).map(normalizeText).filter(Boolean);
      const map = this.load();
      let changed = false;
      list.forEach((key) => {
        if (!map[key]) return;
        delete map[key];
        changed = true;
      });
      if (changed) this.save(map);
    },

    size() {
      return Object.keys(this.load()).length;
    },
  };

  // ========================================================================
  // 风控节奏（v0.6.0）：按天/按轮次的硬限额、节奏随机化、轮询抖动、风控熔断
  //
  // 设计原则：全部是"加法"。
  //   - 限额默认给安全值，但设成 0 就等同于旧版（不限），不改旧行为；
  //   - 节奏随机化只在 paceProfile='human' 时生效，切成 custom 就回到 v0.5.0 的均匀随机；
  //   - 图片延迟、批内间隔、轮询抖动都只是"把动作摊开"，不改变发送内容和判定逻辑。
  // ========================================================================

  // 本地日期键（YYYY-MM-DD）：按用户时区跨天，不用 UTC，免得凌晨算错日子。
  function getLocalDateKey(date) {
    const target = date instanceof Date ? date : new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`;
  }

  // 当天计数：沟通成功数 / 已补发简历数。跨标签页共享（localStorage），跨日期自动归零。
  const DailyStats = {
    load() {
      const today = getLocalDateKey();
      let parsed = null;
      try {
        parsed = JSON.parse(localStorage.getItem(APP.dailyStatsKey) || 'null');
      } catch (_) {
        parsed = null;
      }
      if (!parsed || typeof parsed !== 'object' || parsed.date !== today) {
        return { date: today, greeted: 0, images: 0 };
      }
      return {
        date: today,
        greeted: Math.max(0, Number(parsed.greeted) || 0),
        images: Math.max(0, Number(parsed.images) || 0),
      };
    },

    save(stats) {
      try {
        localStorage.setItem(APP.dailyStatsKey, JSON.stringify(stats));
      } catch (_) {}
    },

    // 每次写之前重新读一遍：两个标签页可能同时在加，不能拿内存里的旧值覆盖。
    bump(field) {
      const stats = this.load();
      if (field === 'greeted') stats.greeted += 1;
      if (field === 'images') stats.images += 1;
      this.save(stats);
      return stats;
    },

    remaining(field, limit) {
      const max = Number(limit) || 0;
      if (max <= 0) return Infinity;
      return Math.max(0, max - Number(this.load()[field] || 0));
    },
  };

  // 消息页"本轮"已补发数：只有用户主动点「开始」才清零。
  // 自动监听重连、页面刷新、轮询批次都不清零，否则"到顶就停"形同虚设。
  const InboxSession = {
    load() {
      try {
        const parsed = JSON.parse(localStorage.getItem(APP.inboxSessionKey) || 'null');
        if (!parsed || typeof parsed !== 'object') return { startedAt: 0, sent: 0 };
        // 跨天自动归零：昨天的「本轮」不该把今天卡在 0 额度上。
        if (parsed.date !== getLocalDateKey()) return { startedAt: 0, sent: 0 };
        return { startedAt: Number(parsed.startedAt) || 0, sent: Math.max(0, Number(parsed.sent) || 0) };
      } catch (_) {
        return { startedAt: 0, sent: 0 };
      }
    },

    save(state) {
      try {
        localStorage.setItem(APP.inboxSessionKey, JSON.stringify(Object.assign({ date: getLocalDateKey() }, state)));
      } catch (_) {}
    },

    reset() {
      this.save({ startedAt: Date.now(), sent: 0 });
    },

    bump(count) {
      const state = this.load();
      state.sent += Math.max(0, Number(count) || 0);
      if (!state.startedAt) state.startedAt = Date.now();
      this.save(state);
      return state;
    },

    remaining(limit) {
      const max = Number(limit) || 0;
      if (max <= 0) return Infinity;
      return Math.max(0, max - Number(this.load().sent || 0));
    },
  };

  // 面板里的额度展示：让用户不用翻日志就知道今天投了多少、离上限还有多远。
  function renderRiskUsage() {
    const root = runtime.ui && runtime.ui.root;
    if (!root) return;
    const target = root.querySelector('[data-risk-usage]');
    if (!target) return;
    const today = DailyStats.load();
    const session = InboxSession.load();
    const runState = RunState.load() || {};
    const fmt = (used, limit) => (Number(limit) > 0 ? `${used}/${limit}` : `${used}/不限`);
    target.textContent = `今日：沟通 ${fmt(today.greeted, config.dailyGreetLimit)}，补发 ${fmt(today.images, config.dailyImageLimit)}；`
      + `本轮：沟通 ${fmt(Number(runState.sentCount || 0), config.sessionGreetLimit)}，补发 ${fmt(session.sent, config.sessionImageLimit)}`;
  }

  // 纯函数：沟通限额判定。返回 null 表示还能继续，否则返回停了的原因。  // 每次点击前调用，所以"不符合条件的岗位"根本不会进到这里（它们在筛选阶段就被跳过了）。
  function evaluateGreetLimit(input) {
    const data = input || {};
    const sentCount = Math.max(0, Number(data.sentCount) || 0);
    const sessionLimit = Math.max(0, Number(data.sessionLimit) || 0);
    const dailyCount = Math.max(0, Number(data.dailyCount) || 0);
    const dailyLimit = Math.max(0, Number(data.dailyLimit) || 0);

    if (dailyLimit > 0 && dailyCount >= dailyLimit) {
      return {
        kind: 'daily',
        message: `今日已沟通 ${dailyCount} 个，达到每日上限 ${dailyLimit}（明天自动清零）`,
      };
    }
    if (sessionLimit > 0 && sentCount >= sessionLimit) {
      return {
        kind: 'session',
        message: `本轮已沟通 ${sentCount} 个，达到单次上限 ${sessionLimit}；需要继续请手动点「开始」`,
      };
    }
    return null;
  }

  // 纯函数：任意字符串 -> [0,1) 的稳定比值。同一条记录每次算出来都一样，
  // 所以"这条记录等几分钟发图"不会因为轮询而反复重抽。
  function hashToRatio(input) {
    const text = String(input || '');
    let hash = 2166136261;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return (hash % 100000) / 100000;
  }

  // 招呼语模板池：一行一条。空行忽略，首尾空白裁掉。
  function parseGreetingPool(text) {
    return String(text || '')
      .split('\n')
      .map((line) => normalizeText(line))
      .filter(Boolean);
  }

  // 按岗位哈希从模板池稳定取一条：同一岗位每次取到同一条（重试不会换口吻），
  // 不同岗位会均匀散开到不同模板，避免当天几十个 HR 收到同一句话。
  function pickGreetingFromPool(job) {
    const pool = parseGreetingPool(config.greetingPoolText);
    if (!pool.length) return '';
    const seed = [
      (job && job.jobKey) || '',
      (job && job.company) || '',
      (job && job.jobName) || '',
    ].join('|');
    const index = Math.min(pool.length - 1, Math.floor(hashToRatio(seed) * pool.length));
    return interpolateText(pool[index], job || {});
  }

  // 某条待补发记录要等多久才允许发图：在 [min,max] 里按哈希稳定取值。
  // 作用是把"沟通完 25 秒立刻传图"摊成"2~15 分钟内随机传"，不再是整齐的机器节奏。
  function getRecordImageDelayMs(record) {
    const minSeconds = Math.max(0, Number(config.imageDelayMinSeconds) || 0);
    const maxSeconds = Math.max(minSeconds, Number(config.imageDelayMaxSeconds) || 0);
    if (maxSeconds <= 0) return 0;
    const seed = `${(record && record.id) || ''}|${(record && record.jobKey) || ''}|${(record && (record.greetedAt || record.updatedAt)) || ''}`;
    const ratio = hashToRatio(seed);
    return Math.round((minSeconds + ratio * (maxSeconds - minSeconds)) * 1000);
  }

  // 批内两条补发之间的间隔（毫秒）。
  function getInboxRecordGapMs() {
    const minSeconds = Math.max(0, Number(config.inboxRecordGapMinSeconds) || 0);
    const maxSeconds = Math.max(minSeconds, Number(config.inboxRecordGapMaxSeconds) || 0);
    if (maxSeconds <= 0) return 0;
    return Math.round((minSeconds + Math.random() * (maxSeconds - minSeconds)) * 1000);
  }

  // 沟通间隔采样：
  //   human（默认）——对数正态，中位数 paceMedianSeconds，长尾能拖到中位数的 4~8 倍；
  //   custom——沿用 delayMin/delayMax 的均匀随机，等于 v0.5.0 的行为。
  function samplePaceSeconds() {
    const min = Math.max(1, Number(config.delayMin) || DEFAULT_CONFIG.delayMin);
    const max = Math.max(min, Number(config.delayMax) || DEFAULT_CONFIG.delayMax);
    if (config.paceProfile === 'custom') return randomDelaySeconds(min, max);

    const median = Math.max(min, Number(config.paceMedianSeconds) || DEFAULT_CONFIG.paceMedianSeconds);
    // Box–Muller 取标准正态，再乘 sigma 做对数正态：多数落在中位数附近，少数明显偏长。
    const gauss = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
    const sigma = 0.75;
    const seconds = median * Math.exp(gauss * sigma);
    const upper = Math.max(median * 6, max);
    return Math.round(Math.min(upper, Math.max(min, seconds)) * 10) / 10;
  }

  // 纯函数：下一次兜底轮询的秒数。
  // base 秒 ± jitter%，空队列连续多少次后按 idleBackoff 退避（上限 4 倍，避免彻底不醒来）。
  function nextPollIntervalSeconds(baseSeconds, idleTicks) {
    const base = Math.max(5, Number(baseSeconds) || 20);
    const jitter = Math.max(0, Math.min(90, Number(config.pollJitterPercent) || 0)) / 100;
    const jittered = base * (1 + (Math.random() * 2 - 1) * jitter);
    const backoff = Math.max(1, Number(config.pollIdleBackoff) || 1);
    const idle = Math.max(0, Number(idleTicks) || 0);
    // 连续 3 次空转才开始退避，每次多一档，最多 backoff 倍。
    const factor = idle < 3 ? 1 : Math.min(backoff, 1 + (idle - 2) * 0.5);
    return Math.max(5, Math.round(jittered * factor * 10) / 10);
  }

  // 纯函数：风控提示文案匹配。只认平台风控/验证页面才会出现的强信号词。
  function matchRiskText(text) {
    const source = normalizeText(text);
    if (!source) return '';
    const patterns = [
      /安全验证/,
      /请完成验证/,
      /拖动.{0,4}滑块/,
      /滑动验证/,
      /操作(?:过于|太)频繁/,
      /账号存在异常/,
      /异常行为/,
      /访问受限/,
    ];
    const hit = patterns.find((pattern) => pattern.test(source));
    return hit ? hit.source : '';
  }

  // 现场检测：URL / 验证码元素 / 可见文案，三路任一命中即认为撞上风控。
  function detectRiskChallenge() {
    if (!config.riskGuardEnabled) return '';
    const url = String(location.href || '');
    if (/\/(?:verify|captcha|security-check|punish|appeal)/i.test(url)) return 'url';

    const nodes = Array.from(document.querySelectorAll(
      '[class*="captcha"], [id*="captcha"], iframe[src*="captcha"], [class*="verify-wrap"], [class*="security-check"]',
    )).filter((element) => !isOwnUiElement(element) && isVisible(element));
    if (nodes.length) return 'captchaElement';

    // innerText 比较贵，这里只在显式调用处检查（列表每轮一次、消息页每个批次一次），并且加了节流。
    const text = (document.body && document.body.innerText) || '';
    return matchRiskText(text.slice(0, 6000));
  }

  // 节流包装：同一标签页 60 秒内最多扫一次页面文案。
  function detectRiskChallengeThrottled() {
    const now = Date.now();
    if (now - Number(runtime.lastRiskCheckAt || 0) < 60000) return '';
    runtime.lastRiskCheckAt = now;
    return detectRiskChallenge();
  }

  function readRiskGuard() {
    try {
      const parsed = JSON.parse(localStorage.getItem(APP.riskGuardKey) || 'null');
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        until: Number(parsed.until) || 0,
        reason: normalizeText(parsed.reason),
        at: Number(parsed.at) || 0,
      };
    } catch (_) {
      return null;
    }
  }

  function clearRiskGuard() {
    try {
      localStorage.removeItem(APP.riskGuardKey);
    } catch (_) {}
  }

  // 冷却剩余秒数；没在冷却里返回 0。
  function getRiskCooldownRemainingSeconds() {
    const guard = readRiskGuard();
    if (!guard || !guard.until) return 0;
    return Math.max(0, Math.ceil((guard.until - Date.now()) / 1000));
  }

  function formatCooldown(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return minutes > 0 ? `${minutes} 分 ${rest} 秒` : `${rest} 秒`;
  }

  // 触发熔断：写冷却时间 -> 停掉招聘页和消息页 -> 状态栏说清楚。
  // 冷却期内 start() 会直接拒绝启动，必须等时间过去（这是保护账号，不是 bug）。
  function triggerRiskPause(reason) {
    const minutes = Math.max(5, Number(config.riskCooldownMinutes) || DEFAULT_CONFIG.riskCooldownMinutes);
    const until = Date.now() + minutes * 60000;
    try {
      localStorage.setItem(APP.riskGuardKey, JSON.stringify({ until, reason: normalizeText(reason), at: Date.now() }));
    } catch (_) {}
    logDebugEvent('risk_guard_triggered', { reason, minutes, until }, 'warn');
    UI.setStatus(
      `检测到平台风控信号（${reason || '未知'}），已自动停止并冷却 ${minutes} 分钟；这期间不要重新启动`,
      'error',
    );
    InboxWatcher.stop('风控熔断');
    Automation.stop('风控熔断');
    UI.setStatus(
      `已熔断：${reason || '风控信号'}，冷却 ${minutes} 分钟后再试`,
      'error',
      { force: true },
    );
    return { until, minutes };
  }


  // 岗位的「多面标识」：同一岗位在列表页流程、聊天页恢复、消息页补发里字段并不一致，
  // 用单一 key 判重一定会漏：
  //   - 拿不到加密 ID 时 jobKey 会退化成 dom:/loose:/signature:，跨会话不一样；
  //   - 昨天存的是 loose:岗位名|公司，今天补到详情接口后变成 id:xxx，同一个岗位会被当成两个；
  //   - 消息页补发传的是精简对象，可能连 jobKey 都没有。
  // 所以一次发送同时记多个面（加密 ID / jobKey / 记录 id / 岗位名+公司），命中任意一个就算发过。
  // 「岗位名+公司」这一面是最稳的跨流程标识：同公司同名岗位实际就是同一个岗位。
  function getResumeImageIdentityKeys(job) {
    const keys = [];
    const push = (prefix, value) => {
      const text = normalizeText(value);
      if (!text || text === 'unknown') return;
      const key = `${prefix}:${text}`;
      if (!keys.includes(key)) keys.push(key);
    };
    const rawJob = job && job.rawJob || {};
    const rawDetail = job && job.rawDetail || {};
    const rawJobInfo = rawDetail.jobInfo || {};

    push('id', job && (job.encryptJobId || rawJob.encryptJobId || rawJobInfo.encryptJobId));
    push('key', job && job.jobKey);
    push('rid', job && job.id);
    const jobTitle = normalizeText(job && job.jobName);
    const company = normalizeText(job && job.company);
    if (jobTitle && company) {
      push('sig', makeLooseSignature(jobTitle, company));
      // 再记一个归一化面：公司简称/全称、岗位名带括号后缀都会让原始文本对不上。
      // 归一化后同一条岗位在昨天的记录和今天的记录里就能对上。
      const companyCore = normalizeCompanyCore(company);
      const titleCore = jobTitle.replace(/[（(].*?[)）]/g, '').trim() || jobTitle;
      if (companyCore && titleCore) push('sigcore', `${titleCore}|${companyCore}`);
    }
    return keys;
  }

  // 主键：用于发送锁、日志和旧字段兼容，取第一个可用的面。
  function getResumeImageJobKey(job) {
    const keys = getResumeImageIdentityKeys(job);
    return keys[0] || 'unknown';
  }

  // 队列记录的图片去重键：必须和发送时算的键同源（同一套多面标识）。
  function getInboxRecordJobKey(record) {
    return getResumeImageJobKey({
      jobKey: record && record.jobKey,
      id: record && record.id,
      jobName: record && record.jobName,
      company: record && record.company,
      encryptJobId: record && record.encryptJobId,
    });
  }

  // 该岗位是否已经发过简历图片（台账 + 旧版 RunState 兼容读取）。
  function isResumeImageJobSent(job) {
    return ResumeImageSentStore.hasAny(getResumeImageIdentityKeys(job));
  }

  // 抢占某个岗位的图片发送权：抢到才允许上传，抢不到说明别处已经发过或在发。
  // 先落台账再上传——图片是一次性动作，页面中途跳转/刷新也不能再发第二遍。
  function claimResumeImageJob(job) {
    const keys = getResumeImageIdentityKeys(job);
    if (ResumeImageSentStore.hasAny(keys)) return { ok: false, reason: 'duplicate', keys };

    const jobKey = keys[0] || 'unknown';
    const runState = RunState.load() || {};
    const sendingAt = Number(runState.resumeImageSendingAt || 0);
    const sameJobSending = normalizeText(runState.resumeImageSendingKey) === jobKey;
    // 锁超过 2 分钟视为上次页面异常退出留下的残留，允许重新抢占。
    if (sameJobSending && Date.now() - sendingAt < 120000) return { ok: false, reason: 'sending', keys };

    ResumeImageSentStore.addAll(keys);
    const sentKeys = (Array.isArray(runState.resumeImageSentKeys) ? runState.resumeImageSentKeys : [])
      .filter((key) => key !== jobKey)
      .concat(jobKey)
      .slice(-50);
    RunState.patch({
      resumeImageSendingKey: jobKey,
      resumeImageSendingAt: Date.now(),
      resumeImageSentKeys: sentKeys,
    });
    logDebugEvent('resume_image_claim', {
      jobKey,
      keys,
      ledgerSize: ResumeImageSentStore.size(),
    });
    return { ok: true, keys, jobKey };
  }

  // 发送失败之后，是否允许撤销台账占位（撤销 = 允许下一次重试）。
  // 铁律：只要已经真的发起过上传，就绝不撤销——宁可这个岗位少发一张图，
  // 也绝不能让同一张图重传第二次（重复发图会被 HR 举报，代价是封号）。
  function shouldReleaseClaimAfterError(input) {
    const data = input || {};
    if (data.uploaded) return false;
    if (data.hasImage) return false;
    return true;
  }

  // 撤销某个岗位的图片发送占位：只在“确认没发出去”时调用，否则会造成重复发图。
  // 场景：消息页补发时聊天框还没准备好、file input 找不到，报错后必须放回去，下次启动才能重试。
  function releaseResumeImageJobClaim(job) {
    const keys = getResumeImageIdentityKeys(job);
    ResumeImageSentStore.removeAll(keys);
    const runState = RunState.load() || {};
    const keySet = keys.concat(normalizeText(runState.resumeImageSendingKey)).filter(Boolean);
    const sentKeys = (Array.isArray(runState.resumeImageSentKeys) ? runState.resumeImageSentKeys : [])
      .filter((key) => !keySet.includes(key));
    RunState.patch({ resumeImageSentKeys: sentKeys });
  }

  // 构造“需要人工处理”的暂停错误，区别于真正脚本异常。
  function createPauseError(message) {
    const error = new Error(message);
    error.zhipinAutoPause = true;
    return error;
  }

  // 平台已经自动发送招呼语时用于中断聊天等待；调用方负责记录岗位并回到列表。
  function createGreetingSentError(dialog) {
    const error = new Error('BOSS 已发送招呼语，留在本页');
    error.zhipinGreetingSent = true;
    error.platformDialog = dialog || null;
    return error;
  }

  // 读取弹窗按钮文案：兼容文字按钮和只有 aria-label/title 的图标按钮。
  function getDialogButtonLabel(button) {
    return normalizeText(button && (
      button.innerText || button.textContent || button.getAttribute('aria-label') || button.getAttribute('title') || ''
    ));
  }

  // 在弹窗根节点里找关闭控件；部分 BOSS 弹窗的关闭按钮不是 button/a，只在图标上挂事件。
  function findDialogCloseControl(root) {
    if (!root) return null;
    const selectors = '[class*="close"], [aria-label*="关闭"], [aria-label*="close"], [title*="关闭"], .icon-close';
    return Array.from(root.querySelectorAll(selectors))
      .filter((element) => !isOwnUiElement(element) && isVisible(element))
      .map((element) => element.closest('button, a, [role="button"]') || element)
      .find(Boolean) || null;
  }

  // “已向BOSS发送消息”表示 BOSS 已经自动发出招呼语；脚本只点击“留在本页”，
  // 避免进入聊天页后把配置的问候语再发一遍。找不到留在按钮时再尝试关闭弹窗。
  function findGreetingSentActionButton(root, buttons) {
    const stay = /^(留在本页|留在此页|留在当前页)$/;
    const dismiss = /^(知道了|确定|关闭)$/;
    return buttons.find((button) => stay.test(getDialogButtonLabel(button))) ||
      buttons.find((button) => /关闭|close/i.test(normalizeText(button.getAttribute('aria-label') || button.getAttribute('title') || ''))) ||
      findDialogCloseControl(root) ||
      buttons.find((button) => dismiss.test(getDialogButtonLabel(button)));
  }

  // 开启简历图片补发时，需要在“已向BOSS发送消息”弹窗里点“继续沟通”进入聊天页。
  function findGreetingSentContinueButton(dialog) {
    const root = dialog && dialog.root;
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const buttons = Array.from(scope.querySelectorAll('button, a, [role="button"], .btn, [class*="btn"], [class*="button"]'))
      .filter((element) => !isOwnUiElement(element) && isVisible(element));
    return buttons.find((button) => /^继续沟通$/.test(getDialogButtonLabel(button))) || null;
  }

  // 识别 BOSS 沟通相关平台弹窗（温馨提示 / 次数用尽 / 已向BOSS发送消息等），排除脚本自己的确认框。
  function findBossPlatformDialog() {
    const selectorRoots = Array.from(document.querySelectorAll([
      '[role="dialog"]',
      '.dialog-wrap',
      '.boss-dialog',
      '.common-dialog',
      '.dialog-container',
      '.dialog-layer',
      '.boss-popup',
      '[class*="boss-popup"]',
      '[class*="dialog-wrap"]',
      '[class*="boss-dialog"]',
      '.confirm-dialog',
      '.ui-dialog',
    ].join(','))).filter((element) => !isOwnUiElement(element) && isVisible(element));

    // 部分弹窗没有稳定 class，退回扫描看起来像浮层的节点，避免误伤整页容器。
    const overlayRoots = Array.from(document.querySelectorAll('body > div, .dialog, .popup, .modal'))
      .filter((element) => {
        if (isOwnUiElement(element) || !isVisible(element)) return false;
        if (selectorRoots.includes(element)) return false;
        const style = getComputedStyle(element);
        const position = style.position;
        const zIndex = Number(style.zIndex || 0);
        return (position === 'fixed' || position === 'absolute') && (zIndex >= 10 || style.backgroundColor !== 'rgba(0, 0, 0, 0)');
      });

    const roots = selectorRoots.concat(overlayRoots);
    let best = null;
    for (const root of roots) {
      const text = normalizeText(root.innerText || root.textContent || '');
      // 弹窗里可能带完整的招呼语预览，长度上限留足空间；整页容器仍会被这个阈值排除。
      if (!text || text.length < 6 || text.length > 800) continue;

      const softReminder = /温馨提示/.test(text) && /沟通/.test(text)
        || /还剩\s*\d+\s*次沟通/.test(text)
        || /您今天已与\s*\d+\s*位/.test(text)
        || /沟通机会/.test(text) && /今天已与|还剩/.test(text);
      const hardLimit = /今日沟通(?:次数)?已(?:用完|达上限)|沟通次数(?:已)?(?:用完|达上限)|无法继续沟通|今日无法再沟通|已达(?:到)?沟通上限/.test(text);
      // 点击沟通后 BOSS 会先自动发送招呼语，再弹出“已向BOSS发送消息”让用户选择留在本页或继续沟通。
      // 不处理这个弹窗时，页面不会跳转聊天页，流程会一直等到超时。
      const greetingSent = /已向\s*(?:boss|BOSS)\s*发送(?:了|过)?\s*消息/i.test(text)
        && /继续沟通|留在本页|留在此页|留在当前页|设置招呼语/.test(text);
      if (!softReminder && !hardLimit && !greetingSent) continue;

      const buttons = Array.from(root.querySelectorAll('button, a, [role="button"], .btn, [class*="btn"], [class*="button"]'))
        .filter((button) => !isOwnUiElement(button) && isVisible(button));
      const confirmButton = buttons.find((button) => {
        const label = getDialogButtonLabel(button);
        return /^(确定|知道了|我知道了|继续|关闭)$/.test(label);
      }) || buttons.find((button) => {
        const label = getDialogButtonLabel(button);
        return /确定|知道了|我知道了/.test(label) && !/取消|开通|升级|购买|查看权益/.test(label);
      });
      const actionButton = greetingSent ? findGreetingSentActionButton(root, buttons) : null;

      const kind = hardLimit ? 'hard_limit' : greetingSent ? 'greeting_sent' : 'soft_reminder';
      // 硬限制优先级最高：同屏同时出现多个弹窗时也要先暂停，不能继续点“继续沟通”。
      const score = (kind === 'hard_limit' ? 10 : 0) +
        (kind === 'greeting_sent' ? 6 : 0) +
        (softReminder ? 2 : 0) +
        (actionButton ? 1 : 0) +
        (confirmButton ? 1 : 0) +
        Math.min(text.length, 80) / 80;
      if (!best || score > best.score) {
        best = {
          root,
          text,
          kind,
          actionButton,
          confirmButton: confirmButton || null,
          score,
        };
      }
    }

    return best;
  }

  // 生成沟通上限暂停文案，避免把整段弹窗原文塞进状态栏。
  function formatBossDialogPauseMessage(dialog) {
    const text = normalizeText(dialog && dialog.text || '');
    const short = text.length > 60 ? `${text.slice(0, 60)}...` : text;
    return short ? `沟通受限，已暂停：${short}` : '沟通次数已达上限，已暂停';
  }

  // 检查并处理平台弹窗：软提醒点击确定；“已向BOSS发送消息”点击留在本页；硬限制只返回结果，由调用方 pause。
  function inspectBossPlatformDialog(options) {
    const settings = options || {};
    const dialog = findBossPlatformDialog();
    if (!dialog) return null;

    if (dialog.kind === 'greeting_sent' && settings.dismissSoft && dialog.actionButton) {
      const lastAt = Number(runtime.lastBossDialogDismissAt || 0);
      if (Date.now() - lastAt > 900) {
        const buttonText = getDialogButtonLabel(dialog.actionButton);
        UI.setStatus('检测到“已向BOSS发送消息”弹窗，正在留在本页...', 'info');
        logDebugEvent('boss_platform_dialog_stay', {
          kind: dialog.kind,
          text: summarizeLongText(dialog.text),
          buttonText,
        });
        clickElement(dialog.actionButton);
        runtime.lastBossDialogDismissAt = Date.now();
      }
    } else if (dialog.kind === 'soft_reminder' && settings.dismissSoft && dialog.confirmButton) {
      const lastAt = Number(runtime.lastBossDialogDismissAt || 0);
      if (Date.now() - lastAt > 900) {
        UI.setStatus('检测到沟通提醒弹窗，正在点击确定...', 'warn');
        logDebugEvent('boss_platform_dialog_dismiss', {
          kind: dialog.kind,
          text: summarizeLongText(dialog.text),
          buttonText: getDialogButtonLabel(dialog.confirmButton),
        });
        clickElement(dialog.confirmButton);
        runtime.lastBossDialogDismissAt = Date.now();
      }
    } else if (dialog.kind === 'hard_limit') {
      logDebugEvent('boss_platform_dialog_hard_limit', {
        kind: dialog.kind,
        text: summarizeLongText(dialog.text),
      }, 'warn');
    }

    return dialog;
  }

  // 聊天页输入框长期不出现时，允许走重新点击沟通的重试路径。
  function isChatRenderTimeoutError(error) {
    return Boolean(error && /聊天界面渲染\s*等待超时/.test(String(error.message || error)));
  }

  // 等待聊天页关键区域就绪：输入框、会话列表、当前会话匹配。
  // 等待过程中若出现沟通次数提醒弹窗，先点确定；硬限制则暂停。
  function waitForChatReady(job) {
    logDebugEvent('wait_chat_ready_start', {
      job: summarizeJobForDebug(job),
      timeoutSeconds: getWaitTimeout(),
      chatWaitTimeoutSeconds: getChatWaitTimeout(),
      hasChatInput: Boolean(findChatInput()),
      isChatPage: isChatPage(),
      runState: RunState.load(),
    });
    return waitFor(() => {
      const dialog = inspectBossPlatformDialog({ dismissSoft: true });
      if (dialog && dialog.kind === 'hard_limit') {
        throw createPauseError(formatBossDialogPauseMessage(dialog));
      }
      // 平台已经发过招呼语，继续等聊天输入框只会超时并触发重发，直接中断交给上层收尾。
      if (dialog && dialog.kind === 'greeting_sent') {
        throw createGreetingSentError(dialog);
      }

      if (!/\/chat\b|\/web\/geek\/chat/.test(location.pathname + location.hash) && !document.querySelector('.chat-input')) {
        return null;
      }

      if (document.readyState === 'loading') return null;

      const readyTarget = findChatInput();
      if (readyTarget) {
        logDebugEvent('wait_chat_ready_success', {
          job: summarizeJobForDebug(job),
          inputText: summarizeLongText(getEditableText(readyTarget)),
          href: location.href,
        });
        return readyTarget;
      }

      return null;
    }, getWaitTimeout(), '聊天界面渲染', {
      observerRoot: getChatObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'contenteditable'],
      // history 路由变化本身不一定产生 DOM mutation，低频轮询仅用于这一兜底。
      pollInterval: 200,
    });
  }

  // 向聊天输入框写入文本并按 Enter，返回发送前快照供后续确认。
  async function sendChatTextByEnter(messageText) {
    const input = await waitFor(() => findChatInput(), getChatWaitTimeout(), '聊天输入框', {
      observerRoot: getChatObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'contenteditable'],
    });

    // 发送前最后确认一次平台弹窗：BOSS 可能刚自动发过招呼语，此时不能再注入文本。
    const preSendDialog = inspectBossPlatformDialog({ dismissSoft: true });
    if (preSendDialog && preSendDialog.kind === 'hard_limit') {
      throw createPauseError(formatBossDialogPauseMessage(preSendDialog));
    }
    if (preSendDialog && preSendDialog.kind === 'greeting_sent') {
      throw createGreetingSentError(preSendDialog);
    }

    const snapshot = getSendVerificationSnapshot(messageText);

    // BOSS 聊天框是 contenteditable div。这里只负责写入草稿并触发 Enter，是否真的发出由后续聊天记录确认决定。
    setEditableText(input, messageText);
    await waitFor(() => inputContainsText(findChatInput(), messageText), 3000, '聊天输入框写入文本', {
      observerRoot: input.parentElement || input,
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['class', 'style', 'hidden', 'value'],
      // textarea.value 属于属性状态，不保证产生 MutationRecord。
      pollInterval: 120,
    });

    pressEnter(findChatInput() || input);

    // 如果 Enter 没有触发发送，观察聊天区域到短超时，再最多点击一次页面自己的发送按钮。
    const sentByEnter = await waitFor(() => {
      const current = getSendVerificationSnapshot(messageText);
      return isMessageActuallySent(snapshot, current) ? true : null;
    }, 800, 'Enter 发送结果', {
      observerRoot: getChatObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['class', 'style', 'hidden'],
      pollInterval: 120,
    }).then(() => true).catch(() => false);
    if (!sentByEnter && inputContainsText(findChatInput(), messageText)) {
      const sendButton = findSendButton();
      if (sendButton) clickNative(sendButton);
    }

    return snapshot;
  }

  // 等待输入框清空且聊天记录中新出现目标文本，确认消息确实发送。
  async function waitForMessageSent(messageText, beforeSend) {
    const snapshot = beforeSend || getSendVerificationSnapshot(messageText);

    await waitFor(() => {
      const input = findChatInput();
      const inputCleared = !normalizeText(getEditableText(input));
      const current = getSendVerificationSnapshot(messageText);

      if (inputCleared && isMessageActuallySent(snapshot, current)) {
        return true;
      }
      return null;
    }, getChatWaitTimeout(), '消息发送确认', {
      observerRoot: getChatObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['class', 'style', 'hidden'],
      pollInterval: 120,
    });
  }

  // 生成发送校验快照：目标 token 当前出现次数和“确认发送”次数。
  function getSendVerificationSnapshot(messageText) {
    const token = getMessageVerifyToken(messageText);
    const currentText = getCurrentConversationText();
    return {
      token,
      currentCount: countTextToken(currentText, token),
      currentConfirmedCount: countConfirmedToken(currentText, token),
    };
  }

  // 对比发送前后快照，判断消息是否新增到聊天内容区域。
  function isMessageActuallySent(before, after) {
    if (!before || !after) return false;

    // 只以右侧聊天内容区域为准；左侧会话预览、输入框草稿、脚本 UI 文本都不能作为成功依据。
    return after.currentCount > before.currentCount ||
      after.currentConfirmedCount > before.currentConfirmedCount;
  }

  // 只读取聊天内容区域文本，排除输入框草稿、左侧会话预览和脚本 UI。
  // 会话里有没有"对方发来的消息"，用来判断这个 HR 是否已经回复过。
  // 返回 true=已回复，false=只有我们的消息，null=聊天区没渲染出来（无法判断）。
  // 拿不准一律返回 null：宁可少拦，也不能因为 BOSS 改版把所有人的图都卡住。
  function conversationHasFriendMessage() {
    const containers = Array.from(document.querySelectorAll([
      '.chat-message .im-list',
      '.chat-record',
      '.chat-message-list',
      '.chat-message',
    ].join(','))).filter((element) => !isOwnUiElement(element) && isVisible(element));
    if (!containers.length) return null;

    const friendSelectors = [
      '.item-friend',
      '.message-friend',
      '.friend-message',
      '[class*="item-friend"]',
      '[class*="message-friend"]',
    ];
    return containers.some((element) => friendSelectors.some((selector) => element.querySelector(selector)));
  }

  function getCurrentConversationText() {
    const roots = Array.from(document.querySelectorAll([
      '.chat-record',
      '.chat-message-list',
      '.chat-message',
      '.chat-conversation',
    ].join(','))).filter((element) => !isOwnUiElement(element) && isVisible(element));

    return normalizeText(roots.map(cloneConversationText).join(' '));
  }

  // 克隆聊天区域后删除输入框/按钮/脚本 UI，再提取用于发送确认的纯文本。
  function cloneConversationText(element) {
    const clone = element.cloneNode(true);
    clone.querySelectorAll([
      '#chat-input',
      '.chat-input',
      'textarea',
      'input',
      '[contenteditable="true"]',
      '#zhipin-auto-greeting-root',
      '.chat-editor',
      '.editor-container',
      '.chat-op',
      '.message-controls',
      '.user-list-content',
      '.user-list',
      '.friend-list',
      '.chat-user',
      '.chat-user-list',
    ].join(',')).forEach((item) => item.remove());
    return normalizeText(clone.innerText || clone.textContent || '');
  }

  // 发送确认只使用消息前 60 个字符作为 token，减少长文本换行/裁剪带来的误差。
  function getMessageVerifyToken(messageText) {
    return normalizeText(messageText).slice(0, 24);
  }

  // 统计 token 在聊天文本中出现次数。
  function countTextToken(text, token) {
    const source = normalizeText(text);
    const target = normalizeText(token);
    if (!source || !target) return 0;

    let count = 0;
    let index = source.indexOf(target);
    while (index >= 0) {
      count += 1;
      index = source.indexOf(target, index + target.length);
    }
    return count;
  }

  // 更严格的 token 统计：排除输入框附近文本后，用于减少误判。
  function countConfirmedToken(text, token) {
    const source = normalizeText(text);
    const target = normalizeText(token);
    if (!source || !target) return 0;

    let count = 0;
    let index = source.indexOf(target);
    while (index >= 0) {
      const nearby = source.slice(Math.max(0, index - 80), Math.min(source.length, index + target.length + 80));
      if (/送达|已读|已发送/.test(nearby)) count += 1;
      index = source.indexOf(target, index + target.length);
    }
    return count;
  }

  // 判断草稿是否还留在输入框中，用于决定是否需要兜底点击发送按钮。
  function inputContainsText(input, expectedText) {
    const token = getMessageVerifyToken(expectedText);
    return token && normalizeText(getEditableText(input)).includes(token);
  }

  // 从最近一次列表请求提取“推荐/求职期望”相关参数。BOSS 不把这些参数同步到页面 URL。
  function parseJobExpectationRequestContext(url) {
    const context = {
      encryptExpectId: '',
      mixExpectType: '',
      expectInfo: '',
      jobType: '',
    };

    try {
      const target = new URL(url || '', location.href);
      Object.keys(context).forEach((key) => {
        context[key] = normalizeText(target.searchParams.get(key));
      });
    } catch (_) {}

    return context;
  }

  // 汇总“已发起/已解析/Resource Timing”三路记录，返回时间上最新的一次列表活动。
  function getLatestJobListRequestRecord() {
    const bufferedResource = findLatestJobListApiResource();
    const candidates = [
      runtime.latestJobListRequest,
      runtime.latestFirstPageJobListResponse,
      runtime.latestJobListResource,
      bufferedResource,
    ].filter((item) => item && item.url);
    candidates.sort((left, right) => Number(right.capturedAt || 0) - Number(left.capturedAt || 0));
    return candidates[0] || null;
  }

  // 只在已完成的响应和资源中选择，避免把尚未返回的推荐请求误当成当前最终列表。
  function getLatestCompletedJobListRecord() {
    const bufferedResource = findLatestJobListApiResource();
    const candidates = [
      runtime.latestFirstPageJobListResponse,
      runtime.latestJobListResource,
      bufferedResource,
    ].filter((item) => item && item.url);
    candidates.sort((left, right) => Number(right.capturedAt || 0) - Number(left.capturedAt || 0));
    return candidates[0] || null;
  }

  // 获取最近列表活动的 URL，供求职期望参数解析和异常日志使用。
  function getLatestJobListRequestUrl() {
    const record = getLatestJobListRequestRecord();
    return normalizeText(record && record.url);
  }

  // 冻结当前激活的求职期望。标签状态只存在于 BOSS 的 Vue 组件内，刷新/重挂载后会默认回到“推荐”。
  function captureActiveJobExpectationContext() {
    const root = document.querySelector('.c-expect-select');
    if (!root) return null;

    const active = root.querySelector([
      'a.synthesis.active',
      'a.expect-item.active',
      '.part-time-expect.active',
      '.temp-expect.active',
    ].join(','));
    const component = root.__vue__ || null;
    const requestContext = parseJobExpectationRequestContext(getLatestJobListRequestUrl());
    let mode = normalizeText(component && component.currentJobTab);

    if (!mode && active) {
      if (active.matches('a.synthesis')) mode = 'select';
      else if (active.matches('.part-time-expect')) mode = 'partTime';
      else if (active.matches('.temp-expect')) mode = 'temp-expect';
      else if (active.matches('a.expect-item')) mode = 'expect';
    }
    if (!mode) return null;

    let encryptExpectId = requestContext.encryptExpectId;
    if (mode === 'expect') {
      encryptExpectId = normalizeText(component && component.encryptExpectId) || encryptExpectId;
    } else if (mode === 'select') {
      encryptExpectId = normalizeText(component && component.mixEncryptExpectId) || encryptExpectId;
    } else if (mode === 'partTime') {
      encryptExpectId = normalizeText(component && component.partTimeExpect) || encryptExpectId;
    }

    return {
      mode,
      label: normalizeText(active && (active.innerText || active.textContent)),
      encryptExpectId,
      mixExpectType: normalizeText(component && component.mixExpectType) || requestContext.mixExpectType,
      expectInfo: requestContext.expectInfo,
      jobType: requestContext.jobType,
      capturedAt: Date.now(),
    };
  }

  // 比对标签层状态：mode、encryptExpectId 和可见文案共同一致才视为仍选中原求职期望。
  function isJobExpectationUiMatched(current, expected) {
    if (!expected || !expected.mode) return true;
    if (!current || current.mode !== expected.mode) return false;
    if (expected.encryptExpectId && current.encryptExpectId !== expected.encryptExpectId) return false;
    if (expected.label && current.label && current.label !== expected.label) return false;
    return true;
  }

  // 比对接口层状态；不同标签模式使用 BOSS 实际提交的不同参数作为身份标识。
  function isJobExpectationRequestMatched(url, expected) {
    if (!expected || !expected.mode) return true;
    if (!url) return false;
    const current = parseJobExpectationRequestContext(url);

    if (expected.mode === 'expect') {
      return Boolean(expected.encryptExpectId && current.encryptExpectId === expected.encryptExpectId);
    }
    if (expected.mode === 'partTime') {
      return Boolean(
        expected.encryptExpectId &&
        current.encryptExpectId === expected.encryptExpectId &&
        Number(current.jobType || expected.jobType || 0) === 1903,
      );
    }
    if (expected.mode === 'temp-expect') {
      return Boolean(expected.expectInfo && current.expectInfo === expected.expectInfo);
    }
    if (expected.mode === 'select') {
      return current.encryptExpectId === normalizeText(expected.encryptExpectId) &&
        current.mixExpectType === normalizeText(expected.mixExpectType) &&
        current.expectInfo === normalizeText(expected.expectInfo) &&
        current.jobType === normalizeText(expected.jobType);
    }
    return true;
  }

  // 找到冻结期望对应的可点击标签；优先文案匹配，再按 Vue expectList 中 encryptId 的索引兜底。
  function findFrozenJobExpectationElement(expected) {
    const root = document.querySelector('.c-expect-select');
    if (!root || !expected) return null;
    if (expected.mode === 'select') return root.querySelector('a.synthesis');
    if (expected.mode === 'partTime') return root.querySelector('.part-time-expect');

    const candidates = Array.from(root.querySelectorAll('a.expect-item'));
    const expectedLabel = normalizeText(expected.label);
    const textMatched = candidates.find((element) => (
      normalizeText(element.innerText || element.textContent) === expectedLabel
    ));
    if (textMatched) return textMatched;

    // 文案被页面截断或调整时，利用组件的期望列表按 encryptId 找到相同索引作为兜底。
    try {
      const component = root.__vue__;
      const expectList = component && Array.isArray(component.expectList) ? component.expectList : [];
      const index = expectList.findIndex((item) => (
        normalizeText(item && item.encryptId) === normalizeText(expected.encryptExpectId)
      ));
      if (index >= 0 && candidates[index]) return candidates[index];
    } catch (_) {}
    return null;
  }

  // 生成一次无副作用的恢复就绪快照，集中记录标签、最新完成请求、卡片和详情状态。
  function getJobExpectationReadyState(expected) {
    const current = captureActiveJobExpectationContext();
    const completedRequest = getLatestCompletedJobListRecord();
    const detail = extractDetailInfo();
    const chatButton = findChatButton(null);
    return {
      current,
      completedRequest,
      uiMatched: isJobExpectationUiMatched(current, expected),
      requestMatched: isJobExpectationRequestMatched(completedRequest && completedRequest.url, expected),
      cardsReady: hasVisibleJobCards(),
      detailReady: Boolean(detail && detail.jobName && chatButton),
      detailJobName: normalizeText(detail && detail.jobName),
    };
  }

  // 等待目标期望的标签与列表真正稳定；支持完成时间门槛、静默窗口和无 Resource Timing 时的 UI 兜底。
  async function waitForJobExpectationReady(expected, options) {
    const settings = options || {};
    const requiredCompletedAt = Number(settings.requiredCompletedAt || 0);
    const settleMs = Math.max(0, Number(settings.settleMs || 0));
    const allowStableUiFallback = Boolean(settings.allowStableUiFallback);
    const timeout = Math.max(1200, Number(settings.timeout || getWaitTimeout() * 1000));
    let stableSince = 0;
    let sawListReset = Boolean(settings.sawListReset);

    return waitFor(() => {
      const ready = getJobExpectationReadyState(expected);
      if (!ready.cardsReady) sawListReset = true;
      if (!ready.uiMatched || !ready.cardsReady) {
        stableSince = 0;
        return null;
      }

      // settleMs 是响应静默窗口：如果期间又完成了推荐请求，最新记录会变化并重新进入判断。
      const completedAt = Number(ready.completedRequest && ready.completedRequest.capturedAt || 0);
      const requestSettled = !settleMs || Date.now() - completedAt >= settleMs;
      if (ready.requestMatched && (!requiredCompletedAt || completedAt >= requiredCompletedAt) && requestSettled) {
        return Object.assign(ready, { confirmation: 'completed-request', sawListReset });
      }

      // 只有完全缺少本轮完成记录时才用 UI 稳定态兜底；若本轮最后完成的是推荐请求，绝不能绕过。
      const hasRelevantCompletedRequest = Boolean(
        completedAt && (!requiredCompletedAt || completedAt >= requiredCompletedAt),
      );
      if (
        allowStableUiFallback &&
        (!requiredCompletedAt || sawListReset) &&
        (!hasRelevantCompletedRequest || ready.requestMatched)
      ) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= 900) {
          return Object.assign(ready, { confirmation: 'stable-ui', sawListReset });
        }
      } else {
        stableSince = 0;
      }
      return null;
    }, timeout, '求职期望列表与详情', {
      observerRoot: getPageObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['class', 'style', 'hidden'],
      // 该条件同时依赖接口完成时间和静默窗口，DOM 不变化时也要复核。
      pollInterval: 120,
    });
  }

  // 目标列表稳定后，把可见选中卡片与右侧详情再对齐一次，阻断旧“推荐”详情的晚到响应。
  async function synchronizeVisibleJobDetailAfterExpectationRestore(expected, timeout) {
    const entries = getVisibleJobScanEntries();
    const selected = entries.find((entry) => /active|selected|cur|current/.test(String(entry.card.className || '')));
    const entry = selected || entries[0];
    if (!entry || !entry.job || !entry.job.jobName) {
      throw new Error('求职期望已恢复，但没有可同步的岗位卡片');
    }

    let job = entry.job;
    let ready = getJobCommunicationDetailReady(job);
    let clicked = false;
    if (!ready) {
      // 当前详情仍属于旧列表时主动点击目标卡片，并用接口数据补齐强身份后再校验按钮。
      clicked = true;
      entry.card.scrollIntoView({ block: 'center', inline: 'nearest' });
      const detailResourceStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
      clickElement(entry.card);

      const apiDetail = await JobRepository.waitForJobDetail(
        job,
        Math.min(4200, Math.max(2600, Number(timeout || getWaitTimeout() * 1000))),
        detailResourceStartedAt,
        { includeHtml: false, forceApiFetch: true },
      );
      if (apiDetail) job = mergeJobInfo(job, apiDetail);
    }

    // 恢复场景使用更长的 650ms 稳定窗口，专门覆盖推荐详情比目标列表更晚返回的竞态。
    ready = await waitForJobCommunicationDetail(
      job,
      Math.max(3000, Number(timeout || getWaitTimeout() * 1000)),
      650,
    );
    const result = {
      clicked,
      cardJobName: normalizeText(job.jobName),
      detailJobName: normalizeText(ready.detail && ready.detail.jobName),
      buttonKa: normalizeText(ready.chatButton && ready.chatButton.getAttribute('ka')),
    };
    logDebugEvent('job_expectation_detail_synchronized', { expected, result });
    return result;
  }

  // 返回列表或页面恢复时先核验求职期望；若 BOSS 重置为推荐，恢复正确列表后才允许继续扫描。
  async function ensureFrozenJobExpectationContext(state, reason) {
    const expected = state && state.listExpectationContext;
    if (!expected || !expected.mode) return { required: false, restored: false, matched: true, label: '' };

    await waitForElement('.c-expect-select', Math.max(3000, getWaitTimeout() * 1000), '求职期望标签');
    let current = captureActiveJobExpectationContext();
    const uiMatched = isJobExpectationUiMatched(current, expected);

    // 已经激活正确标签时绝不能重复点击：BOSS 会忽略激活项点击，也不会重新发列表请求。
    if (uiMatched) {
      try {
        // 正常返回只做短稳定检查，不额外点击标签，以免制造一次无响应的等待。
        const ready = await waitForJobExpectationReady(expected, {
          allowStableUiFallback: true,
          settleMs: 350,
          timeout: Math.min(2600, Math.max(1600, getWaitTimeout() * 350)),
        });
        const result = {
          required: true,
          restored: false,
          matched: true,
          label: expected.label || current && current.label || '',
          confirmation: ready.confirmation,
          requestUrl: normalizeText(ready.completedRequest && ready.completedRequest.url),
          detailJobName: ready.detailJobName,
        };
        logDebugEvent('job_expectation_already_ready', { reason, expected, result });
        return result;
      } catch (error) {
        logDebugEvent('job_expectation_active_not_ready', {
          reason,
          expected,
          current,
          ready: getJobExpectationReadyState(expected),
          message: error && error.message || String(error),
        }, 'warn');
        throw new Error(`求职期望已选中，但岗位列表或详情未就绪：${expected.label || expected.mode}`);
      }
    }

    const requestUrl = getLatestJobListRequestUrl();
    const target = findFrozenJobExpectationElement(expected);
    if (!target || !isVisible(target)) {
      logDebugEvent('job_expectation_restore_target_missing', {
        reason,
        expected,
        current,
        requestUrl,
      }, 'error');
      throw new Error(`无法恢复求职期望：${expected.label || expected.encryptExpectId || expected.mode}`);
    }

    const restoreStartedAt = Date.now();
    const sawListResetInitially = !hasVisibleJobCards();
    UI.setStatus(`检测到 BOSS 已切换标签，正在恢复：${expected.label || '原求职期望'}`, 'warn');
    logDebugEvent('job_expectation_restore_start', {
      reason,
      expected,
      current,
      requestUrl,
      restoreStartedAt,
    }, 'warn');

    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    clickElement(target);
    // 点击恢复后只接受本次点击之后完成、且参数属于目标期望的列表请求；800ms 用于吸收并发晚到响应。
    const ready = await waitForJobExpectationReady(expected, {
      requiredCompletedAt: restoreStartedAt,
      allowStableUiFallback: true,
      sawListReset: sawListResetInitially,
      settleMs: 800,
      timeout: Math.max(10000, getWaitTimeout() * 1400),
    });

    // 用已经确认属于目标求职期望的 URL 主动补抓一次，避免接口池仍残留“推荐”岗位。
    if (ready.requestMatched && ready.completedRequest && ready.completedRequest.url) {
      const fetched = await JobRepository.fetchLatestJobList(ready.completedRequest).catch((error) => {
        logDebugEvent('job_expectation_list_replay_failed', {
          expected,
          requestUrl: ready.completedRequest.url,
          message: error && error.message || String(error),
        }, 'warn');
        return false;
      });
      if (!fetched) throw new Error(`求职期望列表补抓失败：${expected.label || expected.mode}`);
    }

    current = ready.current;
    JobRepository.syncCards();
    // 接口池恢复正确后继续对齐右侧详情，只有卡片/详情/按钮一致才算完整恢复成功。
    const detailSync = await synchronizeVisibleJobDetailAfterExpectationRestore(
      expected,
      Math.max(4500, getWaitTimeout() * 1000),
    );
    const result = {
      required: true,
      restored: true,
      matched: true,
      label: expected.label || current && current.label || '',
      confirmation: ready.confirmation,
      requestUrl: normalizeText(ready.completedRequest && ready.completedRequest.url),
      detailJobName: detailSync.detailJobName || ready.detailJobName,
      detailSync,
    };
    logDebugEvent('job_expectation_restore_success', {
      reason,
      expected,
      result,
      listState: getDebugListState(),
    });
    return result;
  }

  // 从聊天页返回岗位列表。历史返回只有在筛选上下文一致时才成功，否则恢复本轮冻结的完整 URL。
  async function navigateToJobList(stateOrUrl) {
    const suppliedState = stateOrUrl && typeof stateOrUrl === 'object' ? stateOrUrl : null;
    const state = suppliedState || RunState.load() || {};
    const listUrl = suppliedState ? suppliedState.listUrl : stateOrUrl || state.listUrl;
    const timeout = Math.max(config.ignoreListRefresh ? 15000 : 8000, getWaitTimeout() * 1000);
    const targetListUrl = getRestorableListUrl(listUrl);
    const expectedSignature = state.listFilterSignature || makeJobListFilterSignature(targetListUrl);
    const intentionalRestoreAt = Number(state.intentionalListRestoreAt || 0);

    const currentContextMatches = () => Boolean(
      targetListUrl && isSameJobListFilterContext(location.href, targetListUrl, expectedSignature),
    );

    if (isJobListRoute() && currentContextMatches()) {
      await waitForVisibleJobList(timeout);
      return {
        exactRestored: intentionalRestoreAt > 0,
        usedHistory: false,
        href: location.href,
      };
    }

    if (isChatPage()) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        UI.setStatus(attempt === 0
          ? '发送完成，正在通过浏览器历史返回原筛选页...'
          : '尚未恢复原筛选页，再次执行浏览器历史返回...', 'info');
        const beforeHref = location.href;
        triggerBrowserHistoryBack(attempt);
        try {
          await waitForHistoryReturnOrJobList(beforeHref, Math.min(timeout, 5000 + attempt * 2000));
          if (isJobListRoute() && currentContextMatches()) {
            await waitForVisibleJobList(timeout);
            return { exactRestored: false, usedHistory: true, href: location.href };
          }
          if (isJobListRoute()) break;
        } catch (_) {}
      }
    }

    if (targetListUrl) {
      UI.setStatus('返回页面的筛选条件已变化，正在恢复原岗位筛选页...', 'warn');
      RunState.patch({
        phase: 'returning',
        intentionalListRestoreAt: Date.now(),
        listUrl: targetListUrl,
        listFilterSignature: expectedSignature || makeJobListFilterSignature(targetListUrl),
      });
      pageWindow.location.assign(targetListUrl);
      await waitFor(
        () => isJobListRoute() && currentContextMatches() && hasVisibleJobCards(),
        timeout,
        '原岗位筛选页恢复',
        {
          observerRoot: getPageObserverRoot(),
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden'],
          pollInterval: 200,
        },
      );
      return { exactRestored: true, usedHistory: false, href: location.href };
    }

    throw new Error('缺少可恢复的岗位筛选地址，请手动返回原搜索结果页后重新启动');
  }

  // 交替使用 back/go(-1)，应对页面 history 包装导致某一种方式失效。
  function triggerBrowserHistoryBack(attempt) {
    try {
      if (attempt % 2 === 0) {
        nativeHistoryNavigation.back();
      } else {
        nativeHistoryNavigation.go(-1);
      }
      return;
    } catch (error) {
      console.warn('[ZhipinAuto] 原生 history 返回失败，降级使用页面 history', error);
    }

    try {
      if (attempt % 2 === 0) {
        pageWindow.history.back();
      } else {
        pageWindow.history.go(-1);
      }
    } catch (error) {
      console.warn('[ZhipinAuto] 页面 history 返回失败', error);
    }
  }

  // 等待 URL 变化或岗位卡片出现，确认浏览器历史返回已经生效。
  function waitForHistoryReturnOrJobList(previousHref, timeout) {
    return waitFor(() => {
      if (hasVisibleJobCards()) return true;
      if (location.href !== previousHref && isJobListRoute()) return true;
      return null;
    }, timeout, '岗位列表恢复', {
      observerRoot: getPageObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden'],
      pollInterval: 200,
    });
  }

  // 生成可恢复的列表 URL，只作为极端兜底，不作为正常返回路径。
  function getRestorableListUrl(listUrl) {
    const source = normalizeText(listUrl);
    if (!source) return '';

    try {
      const url = new URL(source, location.href);
      if (url.origin !== location.origin || !isJobListUrl(url.href)) return '';
      return url.href;
    } catch (_) {
      return '';
    }
  }

  // 判断当前是否处于岗位列表路由。
  function isJobListRoute() {
    return isJobListUrl(location.href);
  }

  // 判断岗位列表是否真的渲染出可见卡片。
  function hasVisibleJobCards() {
    return Array.from(document.querySelectorAll('li.job-card-box')).some(isVisible);
  }

  // 等待岗位列表卡片出现，返回阶段和启动恢复都会使用。
  function waitForVisibleJobList(timeout) {
    return waitFor(() => {
      const card = Array.from(document.querySelectorAll('li.job-card-box')).find(isVisible);
      return card || null;
    }, timeout, '岗位列表', {
      // 完整导航/BFCache 返回时列表容器会被整体替换，必须监听稳定的 #wrap 应用根节点。
      observerRoot: getPageObserverRoot(),
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden'],
      pollInterval: 200,
    });
  }

  // 判断当前是否处于聊天路由。
  function isChatPage() {
    return Boolean(
      hasVisibleChatInputShell() ||
      findCommonPhraseButton() ||
      /\/web\/geek\/chat|\/chat/.test(location.pathname + location.hash),
    );
  }

  // 粗略判断聊天输入区域是否可见，用于区分聊天页未渲染和已进入聊天页。
  function hasVisibleChatInputShell() {
    return Array.from(document.querySelectorAll([
      '#chat-input.chat-input',
      '.chat-input[contenteditable="true"]',
      '[contenteditable="true"].chat-input',
      '.chat-input',
    ].join(','))).some((element) => !isOwnUiElement(element) && isVisible(element));
  }

  // 重试打开聊天时重新定位原岗位卡片，优先按岗位匹配，最后用旧游标兜底。
  function findJobCardForRetry(job, cards, fallbackIndex) {
    const candidates = cards && cards.length ? cards : getJobCards();
    for (const card of candidates) {
      if (isRetryCardMatch(card, job)) return card;
    }

    const fallback = candidates[Math.max(0, Number(fallbackIndex || 0))];
    return fallback && isRetryCardMatch(fallback, job) ? fallback : null;
  }

  // 判断重试时某张卡片是否像 pendingJob。
  function isRetryCardMatch(card, job) {
    if (!card || !job) return false;

    const domInfo = extractCardInfo(card);
    const match = JobRepository.cardLooksLikeJob(domInfo, job);
    if (match.comparable) return match.matched;

    const text = domInfo.text || normalizeText(card.innerText || card.textContent || '');
    const jobName = normalizeText(job.jobName);
    const company = normalizeText(job.company);
    const bossName = normalizeText(job.bossName);

    if (jobName && company) return text.includes(jobName) && text.includes(company);
    if (jobName && bossName) return text.includes(jobName) && text.includes(bossName);
    return Boolean(jobName && text.includes(jobName));
  }

  // 记录返回前列表快照，返回后用于判断列表是否刷新或上下文是否变化。
  function createJobListSnapshot() {
    const cards = getJobCards();
    const cardHeadItems = cards
      .slice(0, 8)
      .map((card) => makeCardSnapshotKey(extractCardInfo(card)))
      .filter(Boolean);
    const firstPage = runtime.latestFirstPageJobListResponse || {};

    return {
      href: location.href,
      contextKey: runtime.jobListContextKey || firstPage.contextKey || '',
      batchKey: runtime.jobListLastBatchKey || '',
      firstPageBatchKey: firstPage.batchKey || '',
      responseSerial: runtime.jobListResponseSerial || 0,
      firstPageSerial: runtime.jobListFirstPageSerial || 0,
      cardCount: cards.length,
      cardHeadKey: cardHeadItems.length ? hashString(cardHeadItems.join('||')) : '',
      capturedAt: Date.now(),
    };
  }

  // 生成当前可见卡片的简短签名，用于列表刷新检测。
  function makeCardSnapshotKey(domInfo) {
    if (!domInfo) return '';
    const key = (domInfo.keys || []).map(normalizeText).filter(Boolean)[0];
    if (key) return `key:${key}`;
    if (isMeaningfulCompositeKey(domInfo.looseSignature)) return `loose:${domInfo.looseSignature}`;
    if (isMeaningfulCompositeKey(domInfo.signature)) return `signature:${domInfo.signature}`;
    return '';
  }

  // 生成当前虚拟列表渲染签名，滚动后据此等待卡片真正换批，而不是固定 sleep。
  function getVisibleJobListRenderSignature() {
    return getVisibleJobScanEntries()
      .map((entry) => entry.key || makeCardSnapshotKey(entry.domInfo))
      .filter(Boolean)
      .join('||');
  }

  // 等待虚拟列表 DOM/接口批次变化；超时仅表示列表可能复用了同一批节点，调用方继续做状态兜底检查。
  async function waitForJobListRenderChange(previousSignature, previousResponseSerial, timeout) {
    try {
      await waitFor(() => {
        const currentSignature = getVisibleJobListRenderSignature();
        if (currentSignature && currentSignature !== previousSignature) return true;
        if (Number(runtime.jobListResponseSerial || 0) > Number(previousResponseSerial || 0)) return true;
        return null;
      }, Math.max(300, Number(timeout || 700)), '岗位列表渲染更新', {
        observerRoot: getJobListObserverRoot(),
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
        attributeFilter: ['class', 'style', 'hidden'],
        pollInterval: 120,
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  // 返回列表后短暂观察是否出现第一页接口响应，用于判断列表被刷新。
  async function waitForReturnedJobListRefresh(returnStartedAt) {
    const timeout = Math.min(Math.max(700, getWaitTimeout() * 250), 1800);

    try {
      await waitFor(() => {
        const latestFirstPage = runtime.latestFirstPageJobListResponse || {};
        if (latestFirstPage.capturedAt && Number(latestFirstPage.capturedAt) >= Number(returnStartedAt || 0)) {
          return latestFirstPage;
        }
        return null;
      }, timeout, '岗位列表刷新检测', { pollInterval: 120 });
    } catch (_) {}
  }

  // 启动扫描时先回到真实左栏顶部，确保从页面中部启动也不会遗漏上方岗位。
  async function scanJobListToTop() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cards = JobRepository.syncCards();
      const anchor = cards[0] || document.querySelector('li.job-card-box');
      const scroller = findScrollParent(anchor) || document.scrollingElement || document.documentElement;
      if (!scroller) return false;
      const beforeTop = Number(scroller.scrollTop || 0);
      if (beforeTop <= 1) return true;
      const beforeRenderSignature = getVisibleJobListRenderSignature();
      const beforeResponseSerial = Number(runtime.jobListResponseSerial || 0);

      if (anchor) anchor.scrollIntoView({ block: 'start', inline: 'nearest' });
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      try {
        pageWindow.scrollTo(0, 0);
      } catch (_) {}
      await waitForJobListRenderChange(beforeRenderSignature, beforeResponseSerial, 700);
      JobRepository.syncCards();
      if (Number(scroller.scrollTop || 0) <= 1) return true;
    }
    return false;
  }

  // 虚拟列表的 DOM 数量通常固定，改为等待新岗位标识、接口批次或真实滚动进展。
  async function scrollAndWaitForMore(previousKeys) {
    const entries = getVisibleJobScanEntries();
    const cards = entries.map((entry) => entry.card);
    const lastCard = cards[cards.length - 1];
    const scroller = findScrollParent(lastCard) || document.scrollingElement || document.documentElement;
    if (!scroller) return false;

    const knownKeys = previousKeys instanceof Set
      ? previousKeys
      : new Set(Array.from(previousKeys || []).filter(Boolean));
    const beforeTop = Number(scroller.scrollTop || 0);
    const beforeSerial = Number(runtime.jobListResponseSerial || 0);
    const beforeBatchKey = runtime.jobListLastBatchKey || '';

    if (lastCard) lastCard.scrollIntoView({ block: 'end', inline: 'nearest' });
    scroller.scrollTop += Math.max(Number(scroller.clientHeight || 0) * 0.8, 500);
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));

    const hasProgress = () => {
      const currentKeys = getVisibleJobScanEntries().map((entry) => entry.key).filter(Boolean);
      if (currentKeys.some((key) => !knownKeys.has(key))) return true;
      if (Number(runtime.jobListResponseSerial || 0) > beforeSerial) return true;
      if ((runtime.jobListLastBatchKey || '') !== beforeBatchKey) return true;
      return Number(scroller.scrollTop || 0) > beforeTop + 2;
    };

    try {
      await waitFor(hasProgress, Math.min(getWaitTimeout(), 6000), '加载更多岗位', {
        observerRoot: getJobListObserverRoot(),
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
        attributeFilter: ['class', 'style', 'hidden'],
        // 接口批次和 scrollTop 变化不一定对应 DOM MutationRecord。
        pollInterval: 120,
      });
      return true;
    } catch (_) {
      return hasProgress();
    }
  }

  // 跳过岗位后按稳定标识寻找下一张卡片，不再依赖会随虚拟滚动变化的数组游标。
  function scrollAheadByJobKey(currentKey) {
    const entries = getVisibleJobScanEntries();
    const currentIndex = entries.findIndex((entry) => entry.key === currentKey);
    const nextEntry = currentIndex >= 0 ? entries[currentIndex + 1] : null;
    if (nextEntry) {
      nextEntry.card.scrollIntoView({ block: 'center', inline: 'nearest' });
      return;
    }

    const anchor = entries.length ? entries[entries.length - 1].card : null;
    const scroller = findScrollParent(anchor);
    if (scroller) {
      scroller.scrollTop += 400;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    }
  }

  // 列表刷新后从顶部重新开始时使用。
  function scrollJobListToTop() {
    const cards = getJobCards();
    const anchor = cards[0] || document.querySelector('li.job-card-box');
    const scroller = findScrollParent(anchor) || document.scrollingElement || document.documentElement;

    if (scroller) {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    }

    try {
      pageWindow.scrollTo(0, 0);
    } catch (_) {
      window.scrollTo(0, 0);
    }
  }

  // 查找真实滚动容器；BOSS 列表不一定滚动 document。
  function findScrollParent(element) {
    let current = element && element.parentElement;
    while (current && current !== document.body) {
      const style = getComputedStyle(current);
      if (/(auto|scroll)/.test(style.overflowY) && current.scrollHeight > current.clientHeight) {
        return current;
      }
      current = current.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  // 岗位列表更新频繁，DOM 等待优先监听列表自身，找不到时才退回页面应用根节点。
  function getJobListObserverRoot() {
    const list = document.querySelector('.job-list-box, .search-job-result, .job-list-container');
    const card = document.querySelector('li.job-card-box');
    return list && list.parentElement ||
      card && card.parentElement ||
      getPageObserverRoot();
  }

  // 监听右侧详情的稳定父容器，既能捕获内容更新，也能覆盖详情盒子被整体替换的情况。
  function getJobDetailObserverRoot() {
    const detail = Array.from(document.querySelectorAll('.job-detail-box')).find(isVisible) ||
      document.querySelector('.job-detail-container, .job-detail-wrapper');
    return detail && detail.parentElement || detail || getPageObserverRoot();
  }

  // 聊天输入框和消息列表位于同一聊天区域；若尚未渲染则监听稳定的应用根节点。
  function getChatObserverRoot() {
    const input = findChatInput();
    const conversation = Array.from(document.querySelectorAll('.chat-record, .chat-message-list, .chat-message, .chat-conversation'))
      .find((element) => !isOwnUiElement(element) && isVisible(element));
    const commonRoot = findCommonElementAncestor(input, conversation);
    return commonRoot && commonRoot !== document.body && commonRoot !== document.documentElement
      ? commonRoot
      : input && input.closest('.chat-container, .chat-wrapper, .chat-box, .chat-content, .chat-main') ||
      document.querySelector('.chat-container, .chat-wrapper, .chat-box, .chat-content, .chat-main') ||
      getPageObserverRoot();
  }

  // 找到两个聊天节点的最近公共父元素，使一次 observer 同时覆盖输入框和消息列表。
  function findCommonElementAncestor(first, second) {
    if (!first || !second) return null;
    const ancestors = new Set();
    let current = first;
    while (current) {
      ancestors.add(current);
      current = current.parentElement;
    }
    current = second;
    while (current) {
      if (ancestors.has(current)) return current;
      current = current.parentElement;
    }
    return null;
  }

  // 页面级 SPA 切换才使用应用根节点，避免默认监听整个 documentElement。
  function getPageObserverRoot() {
    return document.querySelector('#wrap, #app, .app-main') || document.body || document.documentElement;
  }

  // 根据目标类型选择尽量小且稳定的观察根节点。
  function getElementObserverRoot(selector) {
    if (/job-card-box/.test(selector)) return getJobListObserverRoot();
    if (/job-detail|op-btn-chat/.test(selector)) return getJobDetailObserverRoot();
    if (/chat-input|contenteditable/.test(selector)) return getChatObserverRoot();
    if (/c-expect-select/.test(selector)) {
      const expectation = document.querySelector('.c-expect-select');
      return expectation && expectation.parentElement || getPageObserverRoot();
    }
    return getPageObserverRoot();
  }

  // 等待某个可见元素出现；纯 DOM 场景只由 MutationObserver 驱动，并由超时定时器兜底。
  function waitForElement(selector, timeout, label, options) {
    const settings = options || {};
    return waitFor(() => {
      const element = document.querySelector(selector);
      return element && isVisible(element) ? element : null;
    }, timeout, label || selector, {
      observerRoot: settings.observerRoot || getElementObserverRoot(selector),
      childList: true,
      subtree: settings.subtree !== false,
      attributes: settings.attributes !== false,
      attributeFilter: settings.attributeFilter || ['class', 'style', 'hidden'],
    });
  }

  // 通用条件等待器：DOM 变化和非 DOM 状态按需启用，结束时统一释放 observer/timer。
  function waitFor(predicate, timeout, label, options) {
    const rawTimeout = Number(timeout);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(1, rawTimeout > 100 ? rawTimeout : rawTimeout * 1000)
      : getWaitTimeout() * 1000;
    const settings = options || {};
    const observerRoot = settings.observerRoot && settings.observerRoot.nodeType
      ? settings.observerRoot
      : null;
    const pollInterval = Math.max(0, Number(settings.pollInterval || 0));

    return new Promise((resolve, reject) => {
      let done = false;
      let observer = null;
      let pollTimer = null;
      let timeoutTimer = null;
      let pageHideHandler = null;

      const cleanup = () => {
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (pageHideHandler) {
          pageWindow.removeEventListener('pagehide', pageHideHandler);
          pageHideHandler = null;
        }
      };

      const finish = (error, result) => {
        if (done) return;
        done = true;
        cleanup();
        if (error) {
          reject(error);
        } else {
          resolve(result);
        }
      };

      const check = () => {
        if (done) return;
        try {
          const result = predicate();
          if (result) finish(null, result);
        } catch (error) {
          if (error && (error.zhipinAutoPause || error.zhipinGreetingSent)) finish(error);
        }
      };

      // 先同步检查一次，已存在的元素不会创建无意义的 observer。
      check();
      if (done) return;

      if (settings.resolveOnPageHide) {
        pageHideHandler = () => finish(null, settings.pageHideResult || true);
        pageWindow.addEventListener('pagehide', pageHideHandler, { once: true });
      }

      if (observerRoot && typeof MutationObserver === 'function') {
        observer = new MutationObserver(check);
        const observerOptions = {
          childList: settings.childList !== false,
          subtree: settings.subtree !== false,
          attributes: Boolean(settings.attributes),
          characterData: Boolean(settings.characterData),
        };
        if (observerOptions.attributes && Array.isArray(settings.attributeFilter) && settings.attributeFilter.length) {
          observerOptions.attributeFilter = settings.attributeFilter;
        }
        observer.observe(observerRoot, observerOptions);
        // 补一次检查，覆盖首次检查与 observer.observe 之间发生的变化。
        check();
      }

      if (!done && pollInterval > 0) {
        pollTimer = setInterval(check, pollInterval);
      }

      if (!done) {
        timeoutTimer = setTimeout(() => {
          finish(new Error(`${label || '目标元素'} 等待超时`));
        }, timeoutMs);
      }
    });
  }

  // 记录“脚本正在点击”，window.open 守卫按这个时间窗口生效。
  function markScriptClickWindow(options) {
    runtime.scriptClickAt = Date.now();
    // 允许开新标签页时同时放行 window.open：沟通按钮走新标签页是“工作标签页模式”的前提。
    if (options && options.allowNewTab) runtime.allowNewTabAt = Date.now();
  }

  // 找沟通按钮自带的聊天页链接：BOSS 的「沟通 / 继续沟通」多数是 <a>，也是判断
  // “点击后会开新标签页还是本页跳转”的唯一线索，调试日志里会带上这个值。
  function findChatLinkHref(element) {
    let node = element;
    while (node && node !== document.body) {
      if (node.tagName === 'A') {
        const href = String(node.getAttribute('href') || '');
        if (/\/web\/geek\/chat\b/.test(href)) {
          try {
            return new URL(href, location.href).href;
          } catch (_) {
            return href;
          }
        }
      }
      node = node.parentElement;
    }
    return '';
  }

  // 脚本点击前把“聊天页链接”的 target 临时改成当前标签页，点击结束后恢复。
  // 只处理 /web/geek/chat 链接：岗位详情等其它链接保持原行为，避免误改页面自身的跳转逻辑。
  function neutralizeChatLinkTargets() {
    const links = Array.from(document.querySelectorAll('a[target]:not([target="_self"])'))
      .filter((link) => {
        const href = String(link.getAttribute('href') || '');
        return /\/web\/geek\/chat\b/.test(href);
      });
    const snapshots = links.map((link) => ({ link, target: link.getAttribute('target') }));
    snapshots.forEach((item) => {
      try {
        item.link.setAttribute('target', '_self');
      } catch (_) {}
    });
    return () => snapshots.forEach((item) => {
      try {
        if (item.link.getAttribute('target') === '_self') item.link.setAttribute('target', item.target);
      } catch (_) {}
    });
  }

  // 拦截页面在脚本点击期间调用的 window.open：同源地址改为当前标签页跳转，外链照旧开新窗口。
  function installNewTabGuard() {
    if (!nativeWindowOpen) return;

    try {
      Object.defineProperty(pageWindow, 'open', {
        configurable: true,
        writable: true,
        value: function guardedWindowOpen(url) {
          const scriptClickedRecently = Date.now() - Number(runtime.scriptClickAt || 0) < SCRIPT_CLICK_GUARD_MS;
          const newTabAllowed = Date.now() - Number(runtime.allowNewTabAt || 0) < SCRIPT_CLICK_GUARD_MS;
          const withinScriptClick = url && scriptClickedRecently && !newTabAllowed;
          if (withinScriptClick) {
            try {
              const target = new URL(String(url), location.href);
              if (target.origin === location.origin) {
                pageWindow.location.assign(target.href);
                return pageWindow;
              }
            } catch (_) {}
          }
          return nativeWindowOpen.apply(pageWindow, arguments);
        },
      });
    } catch (_) {}
  }

  // 在元素框内随机取一个落点：默认落在宽高的 30%~70% 之间，且离边缘至少 4px。
  // 以前每次都点在正中心、同一个像素上，是自动化最容易被统计出来的固定特征；
  // 这里保证落点始终在元素内部，所以不会点到旁边的岗位卡或按钮上去。
  function pickClickPoint(rect) {
    const width = Math.max(0, Number(rect && rect.width) || 0);
    const height = Math.max(0, Number(rect && rect.height) || 0);
    const offsetX = Math.min(Math.max(width * (0.3 + Math.random() * 0.4), 4), Math.max(width - 4, 4));
    const offsetY = Math.min(Math.max(height * (0.3 + Math.random() * 0.4), 4), Math.max(height - 4, 4));
    return { x: rect.left + offsetX, y: rect.top + offsetY };
  }

  // 点击前补一段鼠标移动轨迹：真人不会凭空出现「鼠标已经在按钮上」的 mouseover。
  // 整段同步派发，不引入任何 await，调用方的时序和返回值都保持不变。
  function dispatchMouseTrail(target, mouseInit, clientX, clientY) {
    const trail = [
      { x: clientX + (Math.random() - 0.5) * 40, y: clientY + (Math.random() - 0.5) * 28 },
      { x: clientX + (Math.random() - 0.5) * 10, y: clientY + (Math.random() - 0.5) * 8 },
    ];
    trail.forEach((point) => {
      const moveInit = Object.assign({}, mouseInit, {
        clientX: point.x,
        clientY: point.y,
        screenX: point.x,
        screenY: point.y,
        buttons: 0,
      });
      dispatchPointer(target, 'pointermove', moveInit);
      target.dispatchEvent(new MouseEvent('mousemove', moveInit));
    });
  }

  // 模拟用户点击，按真实坐标派发 pointer/mouse/click 事件。
  // options.allowNewTab = true 时不改写链接 target，让页面按原生行为打开新标签页（工作标签页模式用）。
  function clickElement(element, options) {
    if (!element) return;

    const allowNewTab = Boolean(options && options.allowNewTab);
    const rect = element.getBoundingClientRect();
    const point = pickClickPoint(rect);
    const clientX = point.x;
    const clientY = point.y;
    // 落点必须命中的是本元素或它的后代。随机落点万一被浮层、吸顶栏或别的卡片盖住，
    // elementFromPoint 会返回那个覆盖物；这时退回元素本身，绝不能把点击派发给别的东西。
    const hit = document.elementFromPoint(clientX, clientY);
    const target = hit && (hit === element || element.contains(hit)) ? hit : element;
    const mouseInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: pageWindow,
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY,
      button: 0,
      buttons: 1,
    };

    // BOSS 的部分列表项依赖真实坐标下的 pointer/mouse 事件，单纯 element.click() 不会触发。
    // 默认整段点击都处在“防新标签页”窗口内；只有允许开新标签页（工作标签页模式）时才放行。
    markScriptClickWindow({ allowNewTab });
    const restoreLinkTargets = allowNewTab ? null : neutralizeChatLinkTargets();
    try {
      dispatchMouseTrail(target, mouseInit, clientX, clientY);
      dispatchPointer(target, 'pointerover', mouseInit);
      target.dispatchEvent(new MouseEvent('mouseover', mouseInit));
      dispatchPointer(target, 'pointerdown', mouseInit);
      target.dispatchEvent(new MouseEvent('mousedown', mouseInit));
      dispatchPointer(target, 'pointerup', Object.assign({}, mouseInit, { buttons: 0 }));
      target.dispatchEvent(new MouseEvent('mouseup', Object.assign({}, mouseInit, { buttons: 0 })));
      target.dispatchEvent(new MouseEvent('click', Object.assign({}, mouseInit, { buttons: 0 })));

      if (target !== element) {
        try {
          element.click();
        } catch (_) {}
      }
    } finally {
      // 链接默认行为在派发时已经执行完，稍后恢复原始 target 即可。
      if (restoreLinkTargets) setTimeout(restoreLinkTargets, 300);
    }
  }

  // PointerEvent 不可用时降级为 MouseEvent。
  function dispatchPointer(target, type, init) {
    if (typeof PointerEvent !== 'function') return;

    try {
      target.dispatchEvent(new PointerEvent(type, Object.assign({
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      }, init)));
    } catch (_) {}
  }

  // 写入 input/textarea/contenteditable，并派发 beforeinput/input/change 让 BOSS 内部状态同步。
  function setEditableText(container, text) {
    const target = container.matches('textarea,input,[contenteditable="true"]')
      ? container
      : container.querySelector('textarea,input,[contenteditable="true"]') || container;

    target.focus();
    if (typeof target.click === 'function') {
      try {
        target.click();
      } catch (_) {}
    }

    if ('value' in target) {
      setNativeValue(target, text);
      target.dispatchEvent(createInputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: text,
      }));
      target.dispatchEvent(createInputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      target.dispatchEvent(createDomEvent('change', { bubbles: true }));
      return;
    }

    // BOSS 的聊天框是 contenteditable div，直接写入文本后再派发 input，让站点同步内部状态。
    target.textContent = '';
    target.textContent = text;
    placeCaretAtEnd(target);

    target.dispatchEvent(createInputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: text,
    }));
    target.dispatchEvent(createInputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  // 使用原生 value setter，避免 React/Vue 受控输入框读不到手动赋值。
  function setNativeValue(target, text) {
    const proto = target.tagName === 'TEXTAREA'
      ? pageWindow.HTMLTextAreaElement && pageWindow.HTMLTextAreaElement.prototype
      : pageWindow.HTMLInputElement && pageWindow.HTMLInputElement.prototype;
    const descriptor = proto && Object.getOwnPropertyDescriptor(proto, 'value');

    if (descriptor && descriptor.set) {
      descriptor.set.call(target, text);
    } else {
      target.value = text;
    }
  }

  // 把光标放到可编辑区域末尾，确保 Enter 发送的是完整文本。
  function placeCaretAtEnd(target) {
    try {
      const selection = pageWindow.getSelection && pageWindow.getSelection();
      const range = pageWindow.document.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch (_) {}
  }

  // 统一读取输入框或 contenteditable 的当前文本。
  function getEditableText(element) {
    if (!element) return '';
    if ('value' in element) return String(element.value || '');
    return String(element.innerText || element.textContent || '');
  }

  // 调用元素原生 click，绕过页面可能包装过的实例方法。
  function clickNative(element) {
    if (!element) return;
    markScriptClickWindow();
    const restoreLinkTargets = neutralizeChatLinkTargets();
    try {
      element.focus && element.focus();
      const nativeClick = pageWindow.HTMLElement && pageWindow.HTMLElement.prototype.click;
      if (nativeClick) {
        nativeClick.call(element);
      } else {
        element.click();
      }
    } catch (_) {
      clickElement(element);
    } finally {
      setTimeout(restoreLinkTargets, 300);
    }
  }

  // 创建 InputEvent，旧环境不支持时退回普通 Event。
  function createInputEvent(type, init) {
    const Ctor = pageWindow.InputEvent || InputEvent;
    try {
      return new Ctor(type, init);
    } catch (_) {
      return createDomEvent(type, init);
    }
  }

  // 普通 DOM 事件构造兜底。
  function createDomEvent(type, init) {
    const Ctor = pageWindow.Event || Event;
    return new Ctor(type, init || {});
  }

  // 在输入框上派发 Enter 键事件，触发页面自己的发送逻辑。
  function pressEnter(target) {
    const eventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      view: pageWindow,
    };
    const Ctor = pageWindow.KeyboardEvent || KeyboardEvent;
    target.focus && target.focus();
    target.dispatchEvent(new Ctor('keydown', eventInit));
    target.dispatchEvent(new Ctor('keypress', eventInit));
    target.dispatchEvent(new Ctor('keyup', eventInit));
  }

  // 公司名按模式匹配，供公司筛选和黑名单共用。
  function companyTextMatches(targetText, mode, valueText) {
    const target = normalizeText(targetText);
    const value = normalizeText(valueText);
    if (!target || !value) return false;

    const matchMode = getCompanyMatchMode(mode);
    if (matchMode === 'exact') return target === value;
    if (matchMode === 'regex') return new RegExp(value).test(target);
    return target.includes(value);
  }

  // 公司筛选逻辑，支持精确、包含、正则三种模式。
  function companyMatches(company) {
    const value = normalizeText(config.companyFilterValue);
    if (!value) return true;
    return companyTextMatches(company, config.companyFilterMode, value);
  }

  // 经验/规模多选值归一：只保留预设选项，兼容手动编辑过的旧配置。
  function normalizeJobFilterSelection(values, allowedOptions) {
    const allowed = new Set(allowedOptions);
    const list = Array.isArray(values) ? values : String(values || '').split(/[,，、\n]+/);
    return Array.from(new Set(list.map(normalizeText).filter((value) => allowed.has(value))));
  }

  // 学历值归一：BOSS 会返回“学历不限”“中专/中技”等不同写法。
  function normalizeJobDegreeValue(value) {
    const text = normalizeText(value);
    if (!text || /不限/.test(text)) return '';
    if (/博士/.test(text)) return '博士';
    if (/硕士|研究生/.test(text)) return '硕士';
    if (/本科/.test(text)) return '本科';
    if (/大专|专科/.test(text)) return '大专';
    if (/高中/.test(text)) return '高中';
    if (/中专|中技|中职/.test(text)) return '中专';
    if (/初中/.test(text)) return '初中';
    return '';
  }

  // 学历排序：数值越大要求越高；0 表示不限或无法识别，筛选时放行。
  function getJobDegreeRank(value) {
    return JOB_FILTER_DEGREE_RANK[normalizeJobDegreeValue(value)] || 0;
  }

  // 经验值归一为标签数组：BOSS 会把实习岗标成「在校生」或「在校/应届」，需要同时识别。
  // 返回空数组表示“经验不限”或无法识别，筛选时放行。
  function getJobExperienceTags(value) {
    const text = normalizeText(value).replace(/\s+/g, '').replace(/[—–~～]/g, '-');
    if (!text || /不限/.test(text)) return [];

    const tags = [];
    if (/在校/.test(text)) tags.push('在校生');
    if (/应届/.test(text)) tags.push('应届');
    if (/1年以内|一年以内/.test(text)) tags.push('1年以内');
    if (/1-3年/.test(text)) tags.push('1-3年');
    if (/3-5年/.test(text)) tags.push('3-5年');
    if (/5-10年/.test(text)) tags.push('5-10年');
    if (/10年以上/.test(text)) tags.push('10年以上');
    return tags;
  }

  // 公司规模值归一；只接受预设档位，无法识别时放行。
  function normalizeJobScaleValue(value) {
    const text = normalizeText(value).replace(/\s+/g, '');
    if (!text || /不限/.test(text)) return '';
    return JOB_FILTER_SCALE_OPTIONS.find((option) => option === text) || '';
  }

  // 解析 BOSS 薪资文本：支持 15-25K、15K-25K、200-300元/天、8000-12000元/月、20-40万/年。
  // 面议、时薪和无法识别的格式返回 unknown，由调用方默认放行。
  function parseJobSalary(value) {
    const text = normalizeText(value);
    if (!text || /面议/.test(text)) return { kind: 'unknown', min: 0, max: 0 };

    const sep = '[-~—–至]';
    const readRange = (match, scale) => {
      const first = Number(match[1]);
      const second = match[2] === undefined ? first : Number(match[2]);
      const low = Math.min(first, second);
      const high = Math.max(first, second);
      return {
        min: Math.round(low * scale * 100) / 100,
        max: Math.round(high * scale * 100) / 100,
      };
    };

    // 日薪：200-300元/天、200元/天
    let match = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:元\\s*)?${sep}\\s*(\\d+(?:\\.\\d+)?)\\s*(?:元)?\\s*\\/\\s*天`).exec(text);
    if (!match) match = /(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*天/.exec(text);
    if (match) return Object.assign({ kind: 'daily' }, readRange(match, 1));

    // 时薪暂不参与比较。
    if (/\/\s*(?:时|小时)/.test(text)) return { kind: 'unknown', min: 0, max: 0 };

    // 年薪折算月薪 K。
    match = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${sep}\\s*(\\d+(?:\\.\\d+)?)\\s*万\\s*\\/\\s*年`).exec(text);
    if (!match) match = /(\d+(?:\.\d+)?)\s*万\s*\/\s*年/.exec(text);
    if (match) return Object.assign({ kind: 'monthly' }, readRange(match, 10000 / 12 / 1000));

    // 元/月折算 K。
    match = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:元\\s*)?${sep}\\s*(\\d+(?:\\.\\d+)?)\\s*元\\s*\\/\\s*月`).exec(text);
    if (!match) match = /(\d+(?:\.\d+)?)\s*元\s*\/\s*月/.exec(text);
    if (match) return Object.assign({ kind: 'monthly' }, readRange(match, 1 / 1000));

    // K 月薪：15-25K·13薪、15K-25K、15K
    match = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*[Kk千]?\\s*${sep}\\s*(\\d+(?:\\.\\d+)?)\\s*[Kk千]`).exec(text)
      || new RegExp(`(\\d+(?:\\.\\d+)?)\\s*[Kk千]\\s*${sep}\\s*(\\d+(?:\\.\\d+)?)`).exec(text)
      || /(\d+(?:\.\d+)?)\s*[Kk千]/.exec(text);
    if (match) return Object.assign({ kind: 'monthly' }, readRange(match, 1));

    // 万/月：1.5-2万 折算成 15-20K。
    match = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${sep}\\s*(\\d+(?:\\.\\d+)?)\\s*万`).exec(text);
    if (!match) match = /(\d+(?:\.\d+)?)\s*万/.exec(text);
    if (match) return Object.assign({ kind: 'monthly' }, readRange(match, 10));

    return { kind: 'unknown', min: 0, max: 0 };
  }

  // 关键词支持中文逗号、英文逗号、分号和换行分隔。
  function parseJobKeywordList(value) {
    return Array.from(new Set(String(value || '')
      .split(/[,，;；\n]+/)
      .map((item) => item.trim())
      .filter(Boolean)));
  }

  // 关键词匹配范围：岗位名 + 技能标签 + JD 正文，统一转小写实现不区分大小写。
  function getJobKeywordSearchText(job) {
    return [
      job && job.jobName,
      ...(Array.isArray(job && job.showSkills) ? job.showSkills : []),
      job && job.postDescription,
    ].filter(Boolean).join('\n').toLowerCase();
  }

  // 只取“岗位名 + 技能标签”：JD 里常顺带写一堆技术栈，容易被跑偏方向蹭到关键词。
  function getJobTitleSearchText(job) {
    return [
      job && job.jobName,
      ...(Array.isArray(job && job.showSkills) ? job.showSkills : []),
    ].filter(Boolean).join('\n').toLowerCase();
  }

  // 关键词判定：any 命中任一即可，all 必须全部命中。
  function jobKeywordMatches(text, keywords, mode) {
    const source = String(text || '').toLowerCase();
    const list = (keywords || []).map((keyword) => String(keyword).toLowerCase()).filter(Boolean);
    if (!list.length) return true;
    const matched = list.filter((keyword) => source.includes(keyword));
    return mode === 'all' ? matched.length === list.length : matched.length > 0;
  }

  // 岗位条件统一判定：includeKeywords=false 时只检查薪资/学历/经验/规模，用于点击卡片前的快速跳过。
  // 字段无法识别时一律放行，避免数据缺失导致误杀岗位。
  function evaluateJobConditionFilters(job, options) {
    const settings = options || {};
    const monthlyMin = Number(config.jobFilterSalaryMinMonthly || 0);
    const dailyMin = Number(config.jobFilterSalaryMinDaily || 0);

    if (monthlyMin > 0 || dailyMin > 0) {
      const salary = parseJobSalary(job && job.salary);
      if (salary.kind === 'monthly' && monthlyMin > 0 && salary.min < monthlyMin) {
        return { ok: false, type: 'salary', message: `月薪 ${job.salary} 低于下限 ${monthlyMin}K` };
      }
      if (salary.kind === 'daily' && dailyMin > 0 && salary.min < dailyMin) {
        return { ok: false, type: 'salary', message: `日薪 ${job.salary} 低于下限 ${dailyMin}元/天` };
      }
    }

    const userRank = getJobDegreeRank(config.jobFilterDegree);
    const jobRank = getJobDegreeRank(job && job.degree);
    if (userRank && jobRank > userRank) {
      return { ok: false, type: 'degree', message: `要求 ${job.degree}，高于你的学历 ${config.jobFilterDegree}` };
    }

    const experienceValues = normalizeJobFilterSelection(config.jobFilterExperienceValues, JOB_FILTER_EXPERIENCE_OPTIONS);
    const experienceTags = getJobExperienceTags(job && job.experience);
    if (experienceValues.length && experienceTags.length && !experienceTags.some((tag) => experienceValues.includes(tag))) {
      return { ok: false, type: 'experience', message: `经验 ${job.experience} 不在可接受范围` };
    }

    const scaleValues = normalizeJobFilterSelection(config.jobFilterScaleValues, JOB_FILTER_SCALE_OPTIONS);
    const scale = normalizeJobScaleValue(job && job.companyScale);
    if (scaleValues.length && scale && !scaleValues.includes(scale)) {
      return { ok: false, type: 'scale', message: `公司规模 ${job.companyScale} 不在可接受范围` };
    }

    // 排除词先判，而且不受 includeKeywords 影响：列表预筛选阶段也要能砍掉跑偏方向的岗位。
    // 只看**岗位名 + 技能标签**，不扫 JD——JD 里一句「熟悉常用算法」会把正常的后端岗全误杀。
    // 技能标签必须算进来：岗位名写得很泛（「AI研发工程师」），方向其实全写在技能里（大模型/RAG）。
    const excludeKeywords = parseJobKeywordList(config.jobKeywordExcludeText);
    if (excludeKeywords.length) {
      const excludeText = getJobTitleSearchText(job);
      if (excludeText) {
        const excludeHit = excludeKeywords.find((keyword) => excludeText.includes(String(keyword).toLowerCase()));
        if (excludeHit) {
          return { ok: false, type: 'keyword_exclude', message: `岗位名/技能命中排除词「${excludeHit}」` };
        }
      }
    }

    if (settings.includeKeywords !== false) {
      const keywords = parseJobKeywordList(config.jobKeywordFilterText);
      if (keywords.length) {
        const scope = config.jobKeywordScope === 'all' ? 'all' : 'title';
        const titleText = getJobTitleSearchText(job);
        const text = scope === 'title' ? titleText : getJobKeywordSearchText(job);
        if (!jobKeywordMatches(text, keywords, config.jobKeywordMatchMode)) {
          // 以前 JD 没抓到就直接放行，等于关键词形同虚设，方向不对的岗位照样投。
          // 现在：JD 缺失时用岗位名 + 技能判定，只有这两项也完全为空才放行。
          if (scope === 'all' && !normalizeText(job && job.postDescription)) {
            if (!titleText) return { ok: true, keywordUnknown: true };
            return {
              ok: false,
              type: 'keyword',
              message: `岗位名/技能未命中关键词（JD 未抓到，按岗位名判定）：${keywords.join('，')}`,
            };
          }
          return {
            ok: false,
            type: 'keyword',
            message: scope === 'title'
              ? `岗位名/技能未命中关键词（已设置为不扫 JD）：${keywords.join('，')}`
              : `未命中关键词：${keywords.join('，')}`,
          };
        }
      }
    }

    return { ok: true };
  }

  // 收集岗位上可用于黑名单匹配的公司名，详情补全后会包含全称/简称。
  function getCompanyMatchCandidates(job, fallbackCompany) {
    const values = [
      job && job.company,
      job && job.companyFullName,
      job && job.companyShortName,
      fallbackCompany,
    ];
    return Array.from(new Set(values.map(normalizeText).filter(Boolean)));
  }

  // 任意一条公司黑名单规则命中即跳过，返回命中的规则和公司文本。
  function findCompanyBlacklistMatch(job, fallbackCompany) {
    const rules = normalizeCompanyBlacklistRules(config.companyBlacklistRules);
    if (!rules.length) return null;

    const candidates = getCompanyMatchCandidates(job, fallbackCompany);
    for (const rule of rules) {
      for (const company of candidates) {
        try {
          if (companyTextMatches(company, rule.mode, rule.value)) {
            return { rule, company };
          }
        } catch (error) {
          logDebugEvent('invalid_company_blacklist_rule', {
            rule,
            error: error.message || String(error),
          }, 'warn');
        }
      }
    }
    return null;
  }

  // 根据当前配置判断岗位 Boss 活跃度是否命中，并返回可用于日志/UI 的判定信息。
  function bossActiveMatches(job) {
    const selectedKeys = getSelectedBossActiveKeys();
    const activeText = getDisplayBossActiveTime(job);
    const activeKey = normalizeBossActiveText(activeText);
    if (!selectedKeys.length) {
      return { matched: true, activeText, selectedText: '' };
    }

    return {
      matched: Boolean(activeKey && selectedKeys.some((key) => activeKey === key || activeKey.includes(key))),
      activeText,
      selectedText: normalizeBossActiveOptions(config.bossActiveFilterValues).join('、'),
    };
  }

  // 活跃度字段缺失时，从右侧详情 DOM 轻量补充；这里只补活跃度，不触发完整工商抓取。
  async function enrichBossActiveInfoForFilter(job) {
    if (!hasBossActiveFilter() || getDisplayBossActiveTime(job)) return job;

    try {
      const domDetail = await waitFor(() => {
        const detail = extractDetailInfo();
        return detail && detail.bossActiveTimeDesc ? detail : null;
      }, Math.min(1800, getWaitTimeout() * 1000), 'Boss活跃度', {
        observerRoot: getJobDetailObserverRoot(),
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
        attributeFilter: ['class', 'style', 'hidden'],
      });
      return mergeJobInfo(job, {
        bossActiveTimeDesc: domDetail.bossActiveTimeDesc,
        bossOnline: domDetail.bossOnline,
      });
    } catch (_) {
      return job;
    }
  }

  // 启动前校验配置，发现问题时返回可直接显示给用户的错误文案。
  function validateConfig() {
    const min = Number(config.delayMin);
    const max = Number(config.delayMax);
    const wait = Number(config.waitTimeout);

    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 1 || max < 1) {
      return '时间间隔必须是大于 0 的数字';
    }

    if (min > max) return '最小间隔不能大于最大间隔';
    if (!Number.isFinite(wait) || wait < 2) return '等待上限不能小于 2 秒';

    const breakChance = Number(config.randomBreakChance);
    const breakMin = Number(config.randomBreakMin);
    const breakMax = Number(config.randomBreakMax);
    if (!Number.isFinite(breakChance) || breakChance < 0 || breakChance > 100) {
      return '长休息概率必须在 0-100 之间';
    }
    if (!Number.isFinite(breakMin) || !Number.isFinite(breakMax) || breakMin < 1 || breakMax < 1) {
      return '长休息时间必须是大于 0 的数字';
    }
    if (breakMin > breakMax) return '长休息最小时间不能大于最大时间';

    const maxListRefresh = Number(config.maxListRefresh);
    if (!Number.isFinite(maxListRefresh) || maxListRefresh < 0) {
      return '列表刷新上限不能小于 0';
    }

    if (config.companyFilterMode === 'regex' && config.companyFilterValue) {
      try {
        new RegExp(config.companyFilterValue);
      } catch (error) {
        return `公司正则无效：${error.message}`;
      }
    }

    for (const rule of normalizeCompanyBlacklistRules(config.companyBlacklistRules)) {
      if (rule.mode !== 'regex') continue;
      try {
        new RegExp(rule.value);
      } catch (error) {
        return `公司黑名单正则无效：${rule.value} / ${error.message}`;
      }
    }

    // 招呼语和简历图片都关掉时，点沟通后不会发出任何内容，直接拦住，避免白跑一轮。
    if (!config.sendGreetingText && !config.resumeImageEnabled) {
      return '「发送我设置的招呼语」和「打招呼后自动发送简历图片」至少开启一个，否则点沟通后不会发送任何内容';
    }

    // 关闭招呼语发送后，文本配置不再参与运行，也就不必校验。
    if (config.sendGreetingText && config.greetingMode === 'customText' && config.textSource === 'text' && !normalizeMessageText(config.customText)) {
      return '自定义文本不能为空';
    }

    if (config.sendGreetingText && config.greetingMode === 'customText' && config.textSource === 'api' && !config.customApiUrl) {
      return '自定义文本接口不能为空';
    }

    if (config.sendGreetingText && config.greetingMode === 'customText' && config.textSource === 'api') {
      try {
        parseKeyValueConfig(config.customApiParams, 'URL 参数');
        parseKeyValueConfig(config.customApiHeaders, '请求头');
        parseRequestBodyConfig(config.customApiBody, '请求体');
      } catch (error) {
        return error.message || String(error);
      }
    }

    return '';
  }

  // 列表/详情等待上限，配置单位是秒，这里转换为毫秒前做最小值保护。
  function getWaitTimeout() {
    return Math.max(2, Number(config.waitTimeout || DEFAULT_CONFIG.waitTimeout));
  }

  // 聊天页打开重试次数，负数或异常值按 0 处理。
  function getChatOpenRetryLimit() {
    return Math.max(0, Math.floor(Number(config.chatOpenRetries ?? DEFAULT_CONFIG.chatOpenRetries) || 0));
  }

  // 聊天页等待时间比列表更长，给路由和会话渲染留余量。
  function getChatWaitTimeout() {
    return Math.max(15, getWaitTimeout());
  }

  // 生成两次沟通之间的随机等待毫秒数。
  // 随机等待秒数：保留一位小数，避免整数秒形成过于固定的节奏。
  function randomDelaySeconds(minSeconds, maxSeconds) {
    const min = Math.max(1, Number(minSeconds || DEFAULT_CONFIG.delayMin));
    const max = Math.max(min, Number(maxSeconds || DEFAULT_CONFIG.delayMax));
    return Math.round((min + Math.random() * (max - min)) * 10) / 10;
  }

  // 下一次沟通前的等待：小概率插入长休息，模拟人看列表、临时离开的停顿。
  // 基础间隔交给 samplePaceSeconds：默认对数正态长尾，切成 custom 就退回旧的均匀随机。
  function nextAutomationDelaySeconds() {
    const chance = Math.max(0, Math.min(100, Number(config.randomBreakChance || 0)));
    if (chance > 0 && Math.random() * 100 < chance) {
      return randomDelaySeconds(config.randomBreakMin, config.randomBreakMax);
    }
    return samplePaceSeconds();
  }

  // 从 localStorage 中的 RunState 恢复 pendingJob，并补齐运行所需的派生字段。
  function revivePendingJob(state) {
    const pending = Object.assign({}, state.pendingJob || {});
    pending.rawJob = state.pendingRawJob || pending.rawJob || null;
    pending.id = pending.id || `job_${hashString(pending.jobKey || `${pending.jobName}|${pending.company}`)}`;
    pending.signature = pending.signature || makeSignature(pending.jobName, pending.company, pending.salary);
    return pending;
  }

  // 将岗位对象拍平成 IndexedDB/导出友好的结构，避免保存复杂引用和原型对象。
  function flattenJob(job) {
    return {
      id: job.id,
      jobKey: job.jobKey,
      signature: job.signature,
      orderIndex: job.orderIndex,
      jobName: job.jobName,
      salary: getDisplaySalary(job),
      company: job.company,
      bossName: job.bossName,
      bossTitle: job.bossTitle,
      bossActiveTimeDesc: getDisplayBossActiveTime(job),
      bossOnline: job.bossOnline,
      bossAvatar: job.bossAvatar,
      bossCertificated: job.bossCertificated,
      city: job.city,
      experience: job.experience,
      degree: job.degree,
      positionName: job.positionName,
      address: job.address,
      workAddress: job.workAddress,
      longitude: job.longitude,
      latitude: job.latitude,
      staticMapUrl: job.staticMapUrl,
      encryptAddressId: job.encryptAddressId,
      postDescription: job.postDescription,
      recruitmentCountDesc: job.recruitmentCountDesc,
      positionCode: job.positionCode,
      jobType: job.jobType,
      jobStatusDesc: job.jobStatusDesc,
      showSkills: Array.isArray(job.showSkills) ? job.showSkills.slice() : [],
      companyLogo: job.companyLogo,
      companyFullName: job.companyFullName,
      companyShortName: job.companyShortName,
      companyStage: job.companyStage,
      companyScale: job.companyScale,
      companyIndustry: job.companyIndustry,
      companyIntroduce: job.companyIntroduce,
      companyLabels: Array.isArray(job.companyLabels) ? job.companyLabels.slice() : [],
      businessInfo: job.businessInfo && typeof job.businessInfo === 'object' ? Object.assign({}, job.businessInfo) : null,
      legalRepresentative: job.legalRepresentative,
      establishedDate: job.establishedDate,
      companyType: job.companyType,
      manageState: job.manageState,
      registeredCapital: job.registeredCapital,
      registeredAddress: job.registeredAddress,
      businessTerm: job.businessTerm,
      businessRegion: job.businessRegion,
      unifiedSocialCreditCode: job.unifiedSocialCreditCode,
      approvalDate: job.approvalDate,
      formerName: job.formerName,
      registrationAuthority: job.registrationAuthority,
      businessIndustry: job.businessIndustry,
      businessScope: job.businessScope,
      brandId: job.brandId,
      encryptJobId: job.encryptJobId,
      securityId: job.securityId,
      lid: job.lid,
      source: job.source,
      sourceUrl: job.sourceUrl,
      detailSource: job.detailSource,
      detailSourceUrl: job.detailSourceUrl,
      detailCapturedAt: job.detailCapturedAt,
      htmlDetailUrl: job.htmlDetailUrl,
      htmlCapturedAt: job.htmlCapturedAt,
      companyDetailUrl: job.companyDetailUrl,
      companyDetailCapturedAt: job.companyDetailCapturedAt,
      domOnly: Boolean(job.domOnly),
    };
  }

  // 判断一条记录是否应视为“已沟通”，包括发送成功和本地/页面跳过。
  function isContactedRecord(record) {
    return Boolean(record && (
      record.status === 'sent' ||
      record.status === 'skipped_contacted' ||
      record.status === 'skipped_local_contacted' ||
      record.sentAt
    ));
  }

  // 为岗位生成一组稳定判重 key，优先使用加密岗位 ID、securityId、lid 等强标识。
  function getContactedKeys(job) {
    if (!job) return [];

    const rawJob = job.rawJob || {};
    const hasStableJobKey = job.jobKey && !isSyntheticJobKey(job.jobKey);
    const strongPairs = [
      ['jobKey', hasStableJobKey ? job.jobKey : ''],
      ['encryptJobId', job.encryptJobId],
      ['securityId', job.securityId],
      ['lid', job.lid],
      ['id', hasStableJobKey ? job.id : ''],
      ['rawJobId', rawJob.jobId],
      ['rawJobId', rawJob.job_id],
      ['rawEncryptJobId', rawJob.encryptJobId],
      ['rawSecurityId', rawJob.securityId],
      ['rawLid', rawJob.lid],
    ];

    const strongKeys = strongPairs
      .map(([type, value]) => makeContactedKey(type, value))
      .filter(Boolean);

    if (strongKeys.length) return Array.from(new Set(strongKeys));

    const looseSignature = job.looseSignature || makeLooseSignature(job.jobName, job.company);
    const fallbackKey = makeContactedKey('looseSignature', looseSignature);
    return fallbackKey ? [fallbackKey] : [];
  }

  // 给不同来源的判重值加前缀，避免不同字段值碰巧相同。
  function makeContactedKey(type, value) {
    const text = normalizeText(value);
    if (!text) return '';
    return `${type}:${text}`;
  }

  // synthetic key 是脚本用 DOM 字段拼出来的弱 key，不可当强身份使用。
  function isSyntheticJobKey(value) {
    return /^sig_/.test(normalizeText(value));
  }

  // 删除空值字段，避免保存记录时用空字符串覆盖后到的有效详情。
  function compactObject(source) {
    const output = {};
    Object.keys(source || {}).forEach((key) => {
      if (source[key] !== undefined && source[key] !== null && source[key] !== '') {
        output[key] = source[key];
      }
    });
    return output;
  }

  // 文本模板插值，例如 {jobName}、{company}、{bossName}。
  function interpolateText(template, job) {
    const source = String(template || '');
    const data = flattenJob(job || {});
    return source.replace(/\{(\w+)\}/g, (match, key) => {
      if (data[key] == null) return match;
      return String(data[key]);
    });
  }

  // 从一组候选字段中读取第一个非空字符串/数字。
  function pickFirstString(target, keys) {
    if (!target) return '';
    for (const key of keys) {
      const value = target[key];
      if (typeof value === 'string' && value.trim()) return normalizeText(value);
      if (typeof value === 'number') return String(value);
    }
    return '';
  }

  // 将接口中的标签数组归一化为字符串数组。
  function normalizeStringArray(value) {
    if (!Array.isArray(value)) return [];
    return value
      .map((item) => normalizeText(item && typeof item === 'object' ? item.name || item.text || item.label : item))
      .filter(Boolean);
  }

  // 清理文本但保留换行，用于岗位描述、经营范围等长文本。
  function normalizeTextPreserveLines(text) {
    return String(text || '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  // 读取薪资字段，并过滤 BOSS 私有字体加密后的不可读薪资。
  function pickReadableSalary(target, keys) {
    // 接口 salaryDesc 是首选；如果取到的是私有区字符，继续尝试其它薪资字段。
    const first = pickFirstString(target, keys);
    if (!isEncryptedSalary(first)) return first;

    for (const key of keys) {
      const value = getReadableSalary(target && target[key]);
      if (value) return value;
    }
    return '';
  }

  // 生成岗位详情匹配 key，允许列表岗位和详情岗位互相找到。
  function getJobIdentityKeys(job) {
    if (!job) return [];

    const rawJob = job.rawJob || {};
    const values = [
      job.jobKey,
      job.encryptJobId,
      job.securityId,
      job.lid,
      rawJob.encryptId,
      rawJob.encryptJobId,
      rawJob.jobId,
      rawJob.job_id,
      rawJob.securityId,
      rawJob.lid,
      job.rawDetail && job.rawDetail.jobInfo && job.rawDetail.jobInfo.encryptId,
      job.rawDetail && job.rawDetail.securityId,
      job.rawDetail && job.rawDetail.lid,
    ];

    if (job.signature) values.push(`signature:${job.signature}`);
    if (job.looseSignature) values.push(`loose:${job.looseSignature}`);
    return Array.from(new Set(values.map(normalizeText).filter(Boolean)));
  }

  // 可靠身份只包含真实接口 ID，不包含 DOM 拼出来的 sig_ 弱 key。
  function getReliableJobIdentityKeys(job) {
    if (!job) return [];

    const rawJob = job.rawJob || {};
    const rawDetail = job.rawDetail || {};
    const rawJobInfo = rawDetail.jobInfo || {};
    const values = [];
    const jobKey = normalizeText(job.jobKey);
    if (jobKey && !isSyntheticJobKey(jobKey)) values.push(jobKey);

    [
      job.encryptJobId,
      job.securityId,
      job.lid,
      rawJob.encryptId,
      rawJob.encryptJobId,
      rawJob.jobId,
      rawJob.job_id,
      rawJob.securityId,
      rawJob.lid,
      rawJobInfo.encryptId,
      rawJobInfo.encryptJobId,
      rawJobInfo.jobId,
      rawJobInfo.job_id,
      rawDetail.securityId,
      rawDetail.lid,
    ].forEach((value) => values.push(value));

    return Array.from(new Set(values.map(normalizeText).filter(Boolean)));
  }

  // 弱签名只能用于没有可靠 ID 的兜底匹配，并且文本字段不能明显冲突。
  function isWeakDetailCompatible(job, detail) {
    return getWeakDetailCompatibilityReport(job, detail).compatible;
  }

  function getWeakDetailCompatibilityReport(job, detail) {
    if (!job || !detail) {
      return { compatible: false, reason: 'missing_job_or_detail' };
    }

    if (!areComparableTextsCompatible(job.jobName, detail.jobName)) {
      return {
        compatible: false,
        reason: 'job_name_mismatch',
        jobName: job.jobName,
        detailJobName: detail.jobName,
      };
    }
    if (!areComparableTextsCompatible(job.company, detail.company)) {
      return {
        compatible: false,
        reason: 'company_mismatch',
        company: job.company,
        detailCompany: detail.company,
      };
    }

    const jobSalary = getReadableSalary(job.salary);
    const detailSalary = getReadableSalary(detail.salary);
    if (jobSalary && detailSalary && jobSalary !== detailSalary) {
      return {
        compatible: false,
        reason: 'salary_mismatch',
        jobSalary,
        detailSalary,
      };
    }

    return {
      compatible: true,
      reason: 'weak_text_match',
      jobSalary,
      detailSalary,
    };
  }

  // 主动补拉详情后的安全校验：优先要求可靠 ID 命中，必要时才退回文本兼容判断。
  function getFetchedDetailCompatibilityReport(job, detail, options) {
    const jobKeys = getReliableJobIdentityKeys(job);
    const detailKeyList = getReliableJobIdentityKeys(detail);
    const detailKeys = new Set(detailKeyList);
    const commonKeys = jobKeys.filter((key) => detailKeys.has(key));
    const allowWeakWithReliableKey = Boolean(options && options.allowWeakWithReliableKey);
    const weakReport = getWeakDetailCompatibilityReport(job, detail);

    if (jobKeys.length && detailKeyList.length) {
      if (commonKeys.length) {
        return Object.assign({}, weakReport, {
          compatible: true,
          reason: 'reliable_key_match',
          jobKeys,
          detailKeys: detailKeyList,
          commonKeys,
          allowWeakWithReliableKey,
        });
      }
      if (!allowWeakWithReliableKey) {
        return Object.assign({}, weakReport, {
          compatible: false,
          reason: 'reliable_key_mismatch',
          jobKeys,
          detailKeys: detailKeyList,
          commonKeys,
          allowWeakWithReliableKey,
        });
      }
    }

    return Object.assign({}, weakReport, {
      jobKeys,
      detailKeys: detailKeyList,
      commonKeys,
      allowWeakWithReliableKey,
    });
  }

  // 比较岗位名/公司名等文本字段；一边缺失时不阻断补全。
  function areComparableTextsCompatible(left, right) {
    const a = normalizeText(left);
    const b = normalizeText(right);
    if (!a || !b) return true;
    return a === b || a.includes(b) || b.includes(a);
  }

  // 只返回强身份 key，用于列表和详情之间高可信合并。
  function getJobStrongIdentityKeys(job) {
    return getReliableJobIdentityKeys(job);
  }

  // 详情对象入库索引用 key，和 getJobIdentityKeys 保持兼容。
  function getJobDetailKeys(detail) {
    if (!detail) return [];

    const rawDetail = detail.rawDetail || {};
    const rawJobInfo = rawDetail.jobInfo || {};
    const values = [
      detail.jobKey,
      detail.encryptJobId,
      detail.securityId,
      detail.lid,
      rawJobInfo.encryptId,
      rawJobInfo.encryptJobId,
      rawJobInfo.jobId,
      rawJobInfo.job_id,
      rawDetail.securityId,
      rawDetail.lid,
    ];

    return Array.from(new Set(values.map(normalizeText).filter(Boolean)));
  }

  // UI/导出展示薪资时优先使用明文薪资，避免展示私有字体字符。
  function getDisplaySalary(job) {
    return getReadableSalary(job && job.salary) ||
      getReadableSalary(job && job.salaryDesc) ||
      getReadableSalary(job && job.rawDetail && job.rawDetail.jobInfo && job.rawDetail.jobInfo.salaryDesc) ||
      getReadableSalary(job && job.rawDetail && job.rawDetail.salaryDesc) ||
      getReadableSalary(job && job.rawJob && job.rawJob.salaryDesc) ||
      getReadableSalary(job && job.rawJob && job.rawJob.salary) ||
      '';
  }

  // Boss 活跃时间可能来自接口、HTML 或原始字段，这里统一展示取值。
  function getDisplayBossActiveTime(job) {
    if (!job) return '';
    if (job.bossOnline) return '在线';
    const rawActiveText =
      pickFirstString(job.rawDetail && job.rawDetail.bossInfo, [
        'activeTimeDesc',
        'bossActiveTimeDesc',
        'bossActiveDesc',
        'lastActiveTimeDesc',
        'onlineDesc',
      ]) ||
      pickFirstString(job.rawDetail, ['activeTimeDesc', 'bossActiveTimeDesc', 'bossActiveDesc']) ||
      pickFirstString(job.rawJob, ['activeTimeDesc', 'bossActiveTimeDesc', 'bossActiveDesc', 'lastActiveTimeDesc']);
    return getBossActiveOptionLabel(job.bossActiveTimeDesc) ||
      getBossActiveOptionLabel(rawActiveText) ||
      '';
  }

  // 公司展示优先完整公司名，再退回简称/列表公司名。
  function getDisplayCompany(job) {
    return getDisplayText(job && job.company);
  }

  // 统一清理导出/UI 文本。
  function getDisplayText(value) {
    const text = normalizeText(value);
    return text && !isEncryptedSalary(text) ? text : '';
  }

  // 判断薪资是否可读；私有区字符返回空。
  function getReadableSalary(value) {
    const text = normalizeText(value);
    if (!text || isEncryptedSalary(text)) return '';
    return text;
  }

  // BOSS 私有字体薪资一般落在 Unicode 私有区，不能用于记录和匹配。
  function isEncryptedSalary(text) {
    // BOSS 部分 DOM 会用私有区字体映射展示薪资，如 “-K”；接口 salaryDesc 通常是明文。
    return /[\uE000-\uF8FF]/.test(String(text || ''));
  }

  // 有深度限制的对象遍历，用于从未知接口结构中找岗位/常用语字段。
  function walkObject(value, visitor, depth) {
    const currentDepth = depth || 0;
    if (currentDepth > 8 || value == null) return;
    visitor(value);

    if (Array.isArray(value)) {
      value.forEach((item) => walkObject(item, visitor, currentDepth + 1));
      return;
    }

    if (typeof value === 'object') {
      Object.keys(value).forEach((key) => walkObject(value[key], visitor, currentDepth + 1));
    }
  }

  // 完整签名：岗位名 + 公司 + 薪资，匹配精度较高。
  function makeSignature(jobName, company, salary) {
    return [jobName, company, salary].map(normalizeText).join('|');
  }

  // 弱签名：岗位名 + 公司，薪资不可读或缺失时使用。
  function makeLooseSignature(jobName, company) {
    return [jobName, company].map(normalizeText).join('|');
  }

  // 过滤只有分隔符的空签名。
  function isMeaningfulCompositeKey(value) {
    const text = normalizeText(value);
    return Boolean(text && text.replace(/[|:]/g, ''));
  }

  // 单行文本归一化。
  function normalizeText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  // Boss 活跃度匹配专用归一化：去掉 DOM/伪元素残留、标点和分隔符。
  function normalizeBossActiveText(text) {
    return normalizeText(text)
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '')
      .replace(/::?(?:before|after)/gi, '')
      .replace(/[^\u3400-\u9FFFA-Za-z0-9]/g, '')
      .replace(/^(?:BOSS|Boss|boss|HR|hr)+/, '')
      .trim();
  }

  // 发送消息归一化：保留换行，只去掉首尾空白。
  function normalizeMessageText(text) {
    return String(text || '').replace(/\r\n/g, '\n').trim();
  }

  // 把用户输入转义为安全的正则字面量。
  function escapeRegExp(text) {
    return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // 判断元素是否可见，避免点击/等待隐藏节点。
  function isVisible(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  }

  // Promise 版延时。
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // 分段 sleep：每 500ms 检查一次停止标记，几十秒到几分钟的等待也能立刻停下。
  async function sleepRespectingStop(ms) {
    const deadline = Date.now() + Math.max(0, Number(ms) || 0);
    while (Date.now() < deadline) {
      if (runtime.stopRequested) return false;
      await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    }
    return !runtime.stopRequested;
  }

  // 点「沟通」前补一段「瞄准」停顿：真人从看到按钮到按下去有 80~350ms 的迟滞，
  // 而脚本原来是上一帧刚拿到按钮就立刻点，点与点之间的间隔是同一个数。
  // 这里只在动作层加抖动，服务端能看到的请求节奏才有变化；点击本身仍然是同步的。
  // 用 sleepRespectingStop 实现，等待期间点「停止」能立刻中断。
  async function humanAimDelay() {
    const ms = AIM_DELAY_MIN_MS + Math.round(Math.random() * (AIM_DELAY_MAX_MS - AIM_DELAY_MIN_MS));
    return sleepRespectingStop(ms);
  }

  // 带状态栏刷新的一秒倒计时等待，用于自动沟通间隔提示。
  async function waitWithStatusCountdown(nextRunAt, createMessage) {
    while (!runtime.stopRequested) {
      const state = RunState.load();
      if (!state || !state.active) return false;

      const remainingMs = Math.max(0, Number(nextRunAt || 0) - Date.now());
      if (remainingMs <= 0) break;

      const remainingSeconds = Math.ceil(remainingMs / 1000);
      UI.setStatus(createMessage(remainingSeconds), 'info');
      await sleep(Math.min(1000, remainingMs));
    }
    return !runtime.stopRequested;
  }

  // 统一使用 ISO 时间写入记录，便于排序和导出。
  function nowIso() {
    return new Date().toISOString();
  }

  // 解析面板里的本地时间输入。
  function parseDateTimeLocal(value) {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  // 面板状态展示用的本地时间格式。
  function formatLocalDateTime(date) {
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  // 一条记录的沟通时间优先级，用于排序和按时间清理。
  function getRecordCommunicationTime(record) {
    return record && (record.sentAt || record.clickedAt || record.updatedAt || record.createdAt || '');
  }

  // 查询浏览器当前 origin 的存储使用量和配额。
  async function getStorageEstimate() {
    try {
      if (!navigator.storage || typeof navigator.storage.estimate !== 'function') return null;
      const estimate = await navigator.storage.estimate();
      return {
        usage: Number(estimate.usage || 0),
        quota: Number(estimate.quota || 0),
      };
    } catch (_) {
      return null;
    }
  }

  // 构造用户可读的存储空间不足错误。
  function createStorageQuotaError(estimate, cause) {
    const usage = estimate && Number(estimate.usage || 0);
    const quota = estimate && Number(estimate.quota || 0);
    const ratio = quota ? Math.round((usage / quota) * 100) : 0;
    const detail = quota
      ? `当前已使用 ${formatBytes(usage)} / ${formatBytes(quota)}（约 ${ratio}%）。`
      : '';
    const error = new Error(`浏览器本地存储空间已接近上限，${detail}请先导出并删除部分岗位记录后再继续。`);
    error.cause = cause || null;
    error.zhipinStorageQuota = true;
    return error;
  }

  // 兼容不同浏览器的 IndexedDB 配额错误名称和消息。
  function isStorageQuotaError(error) {
    const name = String(error && error.name || '');
    const message = String(error && error.message || '');
    return /QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED/i.test(name) ||
      /quota|storage|空间|配额/i.test(message);
  }

  // 存储配额提示里的字节格式化。
  function formatBytes(bytes) {
    const value = Number(bytes || 0);
    if (value < 1024) return `${value} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024;
      index += 1;
    }
    return `${size.toFixed(size >= 100 ? 0 : size >= 10 ? 1 : 2)} ${units[index]}`;
  }

  // 清理数据前的确认入口：优先使用脚本内弹窗，没有 UI 时退回浏览器 confirm。
  function askConfirm(message) {
    if (runtime.ui && runtime.ui.root) {
      return showConfirmDialog(message);
    }

    const confirmFn = window.confirm || pageWindow.confirm;
    if (typeof confirmFn !== 'function') {
      return Promise.reject(new Error('当前浏览器环境不支持确认弹窗'));
    }

    return Promise.resolve(confirmFn.call(window, message));
  }

  // 脚本内确认弹窗，避免页面样式或浏览器拦截影响确认流程。
  function showConfirmDialog(message) {
    return new Promise((resolve) => {
      const existing = runtime.ui.root.querySelector('.za-confirm-backdrop');
      if (existing) existing.remove();

      const backdrop = document.createElement('div');
      backdrop.className = 'za-confirm-backdrop';
      backdrop.innerHTML = `
        <div class="za-confirm-dialog" role="dialog" aria-modal="true" aria-label="确认操作">
          <div class="za-confirm-title">确认操作</div>
          <div class="za-confirm-message">${escapeHtml(message)}</div>
          <div class="za-confirm-actions">
            <button type="button" data-confirm="cancel">取消</button>
            <button type="button" class="za-danger" data-confirm="ok">确认删除</button>
          </div>
        </div>
      `;

      const cleanup = (value) => {
        backdrop.remove();
        resolve(value);
      };

      backdrop.addEventListener('click', (event) => {
        const action = event.target && event.target.dataset && event.target.dataset.confirm;
        if (action === 'ok') cleanup(true);
        if (action === 'cancel' || event.target === backdrop) cleanup(false);
      });

      backdrop.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') cleanup(false);
      });

      runtime.ui.root.appendChild(backdrop);
      const cancelButton = backdrop.querySelector('[data-confirm="cancel"]');
      if (cancelButton) cancelButton.focus();
    });
  }

  // 导出文件名中的时间戳。
  function dateFileName() {
    const date = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  }

  // FNV-1a 风格哈希，用于合成稳定短 id。
  function hashString(input) {
    const text = String(input || '');
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    return (hash >>> 0).toString(36);
  }

  // UI innerHTML 中插入文本前必须转义，避免记录内容破坏面板 DOM。
  function escapeHtml(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 优先使用系统“另存为”选择器；不可用时由 downloadBlob 降级成浏览器下载。
  function requestSaveFileHandle(fileName, extension) {
    const picker = pageWindow && pageWindow.showSaveFilePicker;
    if (typeof picker !== 'function') return null;

    const ext = String(extension || '').replace(/^\./, '').toLowerCase();
    const mimeType = ext === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'application/json';
    const description = ext === 'xlsx' ? 'Excel 工作簿' : 'JSON 数据';

    try {
      return Promise.resolve(picker.call(pageWindow, {
        suggestedName: ensureFileExtension(fileName, ext),
        excludeAcceptAllOption: true,
        types: [{
          description,
          accept: { [mimeType]: [`.${ext}`] },
        }],
      }));
    } catch (error) {
      console.warn('[ZhipinAuto] 系统另存为不可用，降级为浏览器下载', error);
      return null;
    }
  }

  // 写入用户选择的文件句柄，失败或不支持时创建 blob URL 触发下载。
  async function downloadBlob(content, fileName, type, extension, saveHandlePromise) {
    const safeFileName = ensureFileExtension(fileName, extension);
    const blob = createBlob(content, type);

    if (saveHandlePromise) {
      let handle = null;
      try {
        handle = await saveHandlePromise;
      } catch (error) {
        if (error && error.name === 'AbortError') {
          const cancelled = new Error('用户取消导出');
          cancelled.zhipinAutoExportCancelled = true;
          throw cancelled;
        }
        console.warn('[ZhipinAuto] 系统另存为失败，降级为浏览器下载', error);
      }

      if (handle) {
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return ensureFileExtension(handle.name || safeFileName, extension);
      }
    }

    const url = URL.createObjectURL(blob);

    try {
      triggerAnchorDownload(url, safeFileName);
      return safeFileName;
    } catch (error) {
      throw new Error(`浏览器下载失败：${error.message || error}`);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 15000);
    }
  }

  // 兼容字符串、ArrayBuffer 和已经构造好的 Blob。
  function createBlob(content, type) {
    if (content instanceof Blob) return content;
    return new Blob([content], { type });
  }

  // 清理非法文件名字符，并保证导出文件有正确扩展名。
  function ensureFileExtension(fileName, extension) {
    const normalized = String(fileName || `zhipin-job-records-${dateFileName()}`).replace(/[\\/:*?"<>|]+/g, '-');
    const ext = String(extension || '').replace(/^\./, '');
    if (!ext || new RegExp(`\\.${escapeRegExp(ext)}$`, 'i').test(normalized)) return normalized;
    return `${normalized}.${ext}`;
  }

  // 浏览器下载兜底：临时创建隐藏 a 标签并触发原生 click。
  function triggerAnchorDownload(url, fileName) {
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.setAttribute('download', fileName);
    link.rel = 'noopener';
    link.style.display = 'none';
    (document.body || document.documentElement).appendChild(link);

    const nativeClick = pageWindow.HTMLAnchorElement && pageWindow.HTMLAnchorElement.prototype.click;
    if (nativeClick) {
      nativeClick.call(link);
    } else {
      link.click();
    }

    link.remove();
  }

  // 注入侧栏样式；全部限定在 #zhipin-auto-greeting-root 下，避免影响 BOSS 页面。
  function injectStyle() {
    if (document.getElementById('zhipin-auto-greeting-style')) return;

    const style = document.createElement('style');
    style.id = 'zhipin-auto-greeting-style';
    style.textContent = `
      #zhipin-auto-greeting-root {
        --za-width: 430px;
        --za-bg: #ffffff;
        --za-border: #d7dde7;
        --za-text: #1f2937;
        --za-muted: #667085;
        --za-primary: #00a6a7;
        --za-danger: #d92d20;
        color: var(--za-text);
        font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        position: fixed;
        z-index: 2147483000;
        inset: 0 0 auto auto;
      }
      #zhipin-auto-greeting-root * {
        box-sizing: border-box;
      }
      #zhipin-auto-greeting-root [hidden] {
        display: none !important;
      }
      #zhipin-auto-greeting-root .za-toggle {
        position: fixed;
        right: 0;
        top: 45%;
        width: 42px;
        min-height: 88px;
        border: 1px solid var(--za-border);
        border-right: 0;
        border-radius: 8px 0 0 8px;
        background: var(--za-primary);
        color: #fff;
        cursor: pointer;
        writing-mode: vertical-rl;
        letter-spacing: 0;
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
      }
      #zhipin-auto-greeting-root .za-panel {
        position: fixed;
        right: 0;
        top: 0;
        width: var(--za-width);
        max-width: calc(100vw - 24px);
        height: 100vh;
        background: var(--za-bg);
        border-left: 1px solid var(--za-border);
        box-shadow: -12px 0 28px rgba(15, 23, 42, 0.16);
        transform: translateX(100%);
        transition: transform 180ms ease;
        display: flex;
        flex-direction: column;
      }
      #zhipin-auto-greeting-root.za-open .za-panel {
        transform: translateX(0);
      }
      #zhipin-auto-greeting-root.za-open .za-toggle {
        display: none;
      }
      #zhipin-auto-greeting-root .za-header,
      #zhipin-auto-greeting-root .za-footer {
        flex: 0 0 auto;
        padding: 12px 14px;
        border-bottom: 1px solid var(--za-border);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      #zhipin-auto-greeting-root .za-header {
        position: sticky;
        top: 0;
        z-index: 3;
        background: var(--za-bg);
        box-shadow: 0 1px 0 rgba(215, 221, 231, 0.85);
      }
      #zhipin-auto-greeting-root .za-header-title {
        flex: 1 1 auto;
        min-width: 0;
      }
      #zhipin-auto-greeting-root .za-header-title strong,
      #zhipin-auto-greeting-root .za-header-title span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #zhipin-auto-greeting-root .za-header-actions {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        gap: 6px;
      }
      #zhipin-auto-greeting-root .za-footer {
        border-top: 1px solid var(--za-border);
        border-bottom: 0;
      }
      #zhipin-auto-greeting-root .za-subtitle {
        display: block;
        color: var(--za-muted);
        font-size: 12px;
      }
      #zhipin-auto-greeting-root .za-icon-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        background: #fff;
        cursor: pointer;
        font-size: 18px;
        line-height: 1;
      }
      #zhipin-auto-greeting-root .za-feature-button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 86px;
        padding: 0 8px;
      }
      #zhipin-auto-greeting-root .za-feature-panel {
        position: fixed;
        top: 58px;
        right: 14px;
        z-index: 4;
        width: calc(var(--za-width) - 28px);
        max-width: calc(100vw - 52px);
        padding: 10px;
        border: 1px solid var(--za-border);
        border-radius: 8px;
        background: #fff;
        box-shadow: 0 18px 48px rgba(15, 23, 42, 0.22);
      }
      #zhipin-auto-greeting-root .za-feature-panel-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-feature-panel-close {
        width: 26px;
        min-height: 26px;
        padding: 0;
        border-radius: 6px;
        background: #fff;
        color: var(--za-muted);
        font-size: 18px;
        line-height: 1;
      }
      #zhipin-auto-greeting-root .za-feature-list {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      #zhipin-auto-greeting-root .za-feature-switch {
        width: 100%;
        min-width: 0;
        height: auto;
        min-height: 38px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 8px;
        background: #fff;
        text-align: left;
        white-space: normal;
      }
      #zhipin-auto-greeting-root .za-feature-switch > span:first-child {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #zhipin-auto-greeting-root .za-feature-switch.za-enabled {
        border-color: #b7e4e5;
        background: #ecfeff;
        color: #007f80;
      }
      #zhipin-auto-greeting-root .za-feature-switch.za-readonly {
        border-style: dashed;
      }
      #zhipin-auto-greeting-root .za-feature-state {
        flex: 0 0 auto;
        color: var(--za-muted);
        font-size: 12px;
      }
      #zhipin-auto-greeting-root .za-feature-switch.za-enabled .za-feature-state {
        color: #007f80;
      }
      #zhipin-auto-greeting-root .za-status {
        flex: 0 0 auto;
        position: sticky;
        top: 73px;
        z-index: 2;
        margin: 12px 14px 0;
        padding: 9px 10px;
        border: 1px solid #d7dde7;
        border-radius: 6px;
        background: #eef2f6;
        box-shadow: 0 0 0 14px var(--za-bg), 0 10px 18px rgba(15, 23, 42, 0.08);
        color: #344054;
        word-break: break-word;
      }
      #zhipin-auto-greeting-root .za-status[data-type="ok"] {
        background: #ecfdf3;
        border-color: #abefc6;
        color: #027a48;
      }
      #zhipin-auto-greeting-root .za-status[data-type="warn"] {
        background: #fffaeb;
        border-color: #fedf89;
        color: #b54708;
      }
      #zhipin-auto-greeting-root .za-status[data-type="error"] {
        background: #fef3f2;
        border-color: #fecdca;
        color: #b42318;
      }
      #zhipin-auto-greeting-root .za-section {
        padding: 12px 14px 0;
      }
      #zhipin-auto-greeting-root .za-status + .za-section {
        padding-top: 20px;
      }
      #zhipin-auto-greeting-root .za-panel {
        overflow-y: auto;
      }
      #zhipin-auto-greeting-root h3 {
        margin: 0 0 8px;
        font-size: 13px;
        font-weight: 700;
      }
      #zhipin-auto-greeting-root label {
        display: block;
        color: var(--za-text);
      }
      #zhipin-auto-greeting-root input,
      #zhipin-auto-greeting-root select,
      #zhipin-auto-greeting-root textarea {
        width: 100%;
        min-height: 32px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        padding: 6px 8px;
        background: #fff;
        color: var(--za-text);
        font: inherit;
      }
      #zhipin-auto-greeting-root textarea {
        resize: vertical;
        min-height: 76px;
      }
      #zhipin-auto-greeting-root select[data-field="companyFilterMode"]:focus,
      #zhipin-auto-greeting-root select[data-field="companyFilterMode"]:focus-visible,
      #zhipin-auto-greeting-root select[data-field="exportType"]:focus,
      #zhipin-auto-greeting-root select[data-field="exportType"]:focus-visible {
        outline: none;
        box-shadow: none;
        border-color: var(--za-border);
      }
      #zhipin-auto-greeting-root button {
        min-height: 32px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        padding: 0 10px;
        background: #fff;
        color: var(--za-text);
        cursor: pointer;
        font: inherit;
        white-space: nowrap;
      }
      #zhipin-auto-greeting-root button:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
      #zhipin-auto-greeting-root input:disabled,
      #zhipin-auto-greeting-root select:disabled,
      #zhipin-auto-greeting-root textarea:disabled {
        cursor: not-allowed;
        opacity: 0.72;
        background: #f3f4f6;
      }
      #zhipin-auto-greeting-root .za-primary {
        background: var(--za-primary);
        border-color: var(--za-primary);
        color: #fff;
        flex: 1;
      }
      #zhipin-auto-greeting-root .za-danger {
        background: #fff;
        border-color: #fecdca;
        color: var(--za-danger);
        flex: 1;
      }
      #zhipin-auto-greeting-root .za-danger-soft {
        border-color: #fecdca;
        color: var(--za-danger);
      }
      #zhipin-auto-greeting-root .za-cleanup-time {
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-radio-row,
      #zhipin-auto-greeting-root .za-inline {
        display: flex;
        gap: 8px;
        align-items: center;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-segment {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
        margin-bottom: 10px;
        padding: 3px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        background: #f8fafc;
      }
      #zhipin-auto-greeting-root .za-segment label {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        min-height: 30px;
        margin: 0;
        border-radius: 4px;
        cursor: pointer;
      }
      #zhipin-auto-greeting-root .za-segment label:has(input:checked) {
        background: #fff;
        border: 1px solid #b7e4e5;
        color: #007f80;
      }
      #zhipin-auto-greeting-root .za-source-block {
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-api-panel {
        display: grid;
        gap: 8px;
      }
      #zhipin-auto-greeting-root .za-api-panel label {
        margin: 0;
      }
      #zhipin-auto-greeting-root .za-api-panel textarea {
        min-height: 68px;
      }
      #zhipin-auto-greeting-root .za-api-endpoint {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 92px;
        gap: 8px;
        align-items: end;
      }
      #zhipin-auto-greeting-root .za-api-method {
        min-width: 0;
      }
      #zhipin-auto-greeting-root .za-fast-reply-control {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 8px;
        align-items: start;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-fast-reply-trigger {
        width: 100%;
        min-width: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        text-align: left;
      }
      #zhipin-auto-greeting-root .za-fast-reply-trigger span:first-child {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #zhipin-auto-greeting-root .za-fast-reply-arrow {
        flex: 0 0 auto;
        color: var(--za-muted);
      }
      #zhipin-auto-greeting-root.za-fast-reply-open .za-fast-reply-arrow {
        transform: rotate(180deg);
      }
      #zhipin-auto-greeting-root .za-fast-reply-preview {
        max-height: 118px;
        margin-bottom: 8px;
        overflow-y: auto;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        padding: 8px;
        background: #fbfcfd;
        color: #344054;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      #zhipin-auto-greeting-root .za-fast-reply-preview[data-empty="true"] {
        color: var(--za-muted);
        background: #f8fafc;
      }
      #zhipin-auto-greeting-root .za-fast-reply-backdrop {
        position: fixed;
        z-index: 2147483002;
        top: 0;
        right: 0;
        width: var(--za-width);
        max-width: calc(100vw - 24px);
        height: 100vh;
        display: flex;
        align-items: flex-start;
        justify-content: center;
        padding: 82px 14px 14px;
        background: rgba(15, 23, 42, 0.18);
      }
      #zhipin-auto-greeting-root .za-fast-reply-dialog {
        width: 100%;
        max-height: calc(100vh - 104px);
        min-height: 240px;
        display: flex;
        flex-direction: column;
        border: 1px solid var(--za-border);
        border-radius: 8px;
        background: #fff;
        box-shadow: 0 18px 48px rgba(15, 23, 42, 0.24);
      }
      #zhipin-auto-greeting-root .za-fast-reply-head {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 12px;
        border-bottom: 1px solid var(--za-border);
      }
      #zhipin-auto-greeting-root .za-fast-reply-head strong,
      #zhipin-auto-greeting-root .za-fast-reply-head span {
        display: block;
      }
      #zhipin-auto-greeting-root .za-fast-reply-head span {
        color: var(--za-muted);
        font-size: 12px;
      }
      #zhipin-auto-greeting-root .za-fast-reply-search {
        flex: 0 0 auto;
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 8px;
        padding: 10px 12px;
        border-bottom: 1px solid #eef2f6;
      }
      #zhipin-auto-greeting-root .za-fast-reply-list {
        flex: 1 1 auto;
        min-height: 0;
        max-height: min(68vh, 520px);
        overflow-y: auto;
        padding: 6px;
      }
      #zhipin-auto-greeting-root .za-fast-reply-option {
        width: 100%;
        height: auto;
        min-height: 0;
        display: block;
        margin: 0 0 6px;
        padding: 8px 10px;
        border-color: transparent;
        background: #fff;
        text-align: left;
        white-space: normal;
      }
      #zhipin-auto-greeting-root .za-fast-reply-option:hover {
        border-color: #e4e7ec;
        background: #f8fafc;
      }
      #zhipin-auto-greeting-root .za-fast-reply-option.za-selected {
        border-color: #b7e4e5;
        background: #ecfeff;
      }
      #zhipin-auto-greeting-root .za-fast-reply-option-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 4px;
        color: var(--za-muted);
        font-size: 12px;
      }
      #zhipin-auto-greeting-root .za-fast-reply-selected-mark {
        flex: 0 0 auto;
        color: #007f80;
      }
      #zhipin-auto-greeting-root .za-fast-reply-option-text {
        display: block;
        color: var(--za-text);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
      #zhipin-auto-greeting-root .za-fast-reply-empty {
        padding: 22px 10px;
        color: var(--za-muted);
        text-align: center;
      }
      #zhipin-auto-greeting-root .za-selected-area {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        min-height: 34px;
        margin-bottom: 8px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        padding: 5px;
        background: #fbfcfd;
      }
      #zhipin-auto-greeting-root .za-multi-dropdown {
        position: relative;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-multi-trigger {
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        text-align: left;
      }
      #zhipin-auto-greeting-root .za-multi-trigger span:first-child {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #zhipin-auto-greeting-root .za-multi-arrow {
        flex: 0 0 auto;
        color: var(--za-muted);
      }
      #zhipin-auto-greeting-root .za-multi-dropdown.za-open .za-multi-arrow {
        transform: rotate(180deg);
      }
      #zhipin-auto-greeting-root .za-multi-menu {
        position: absolute;
        z-index: 2;
        top: calc(100% + 4px);
        left: 0;
        right: 0;
        max-height: 220px;
        overflow-y: auto;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        padding: 4px;
        background: #fff;
        box-shadow: 0 8px 20px rgba(15, 23, 42, 0.12);
      }
      #zhipin-auto-greeting-root .za-multi-option {
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: 30px;
        margin: 0;
        border-radius: 4px;
        padding: 4px 6px;
        cursor: pointer;
      }
      #zhipin-auto-greeting-root .za-multi-option:hover {
        background: #f8fafc;
      }
      #zhipin-auto-greeting-root .za-multi-option span {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #zhipin-auto-greeting-root .za-blacklist-option {
        justify-content: space-between;
        cursor: default;
      }
      #zhipin-auto-greeting-root .za-blacklist-option-label {
        min-width: 0;
        flex: 1 1 auto;
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 0;
        cursor: pointer;
      }
      #zhipin-auto-greeting-root .za-blacklist-delete {
        flex: 0 0 24px;
        width: 24px;
        min-height: 24px;
        border: 0;
        padding: 0;
        background: transparent;
        color: var(--za-muted);
        line-height: 1;
      }
      #zhipin-auto-greeting-root .za-blacklist-delete:hover {
        color: #b91c1c;
        background: #fee2e2;
      }
      #zhipin-auto-greeting-root .za-boss-active-add {
        margin-top: 8px;
      }
      #zhipin-auto-greeting-root .za-blacklist-actions {
        margin-top: 8px;
      }
      #zhipin-auto-greeting-root .za-option-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        min-height: 24px;
        margin: 2px 0 4px;
      }
      #zhipin-auto-greeting-root .za-selected-chip,
      #zhipin-auto-greeting-root .za-option-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        max-width: 100%;
        min-height: 24px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        padding: 2px 3px 2px 8px;
        background: #f8fafc;
        color: var(--za-text);
      }
      #zhipin-auto-greeting-root .za-selected-chip {
        background: #ecfeff;
        border-color: #b7e4e5;
        color: #007f80;
      }
      #zhipin-auto-greeting-root .za-selected-chip > span,
      #zhipin-auto-greeting-root .za-option-chip > span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #zhipin-auto-greeting-root .za-selected-chip button,
      #zhipin-auto-greeting-root .za-option-chip button {
        width: 22px;
        min-height: 22px;
        border: 0;
        padding: 0;
        background: transparent;
        color: var(--za-muted);
        line-height: 1;
      }
      #zhipin-auto-greeting-root .za-empty-text {
        color: var(--za-muted);
        font-size: 12px;
      }
      #zhipin-auto-greeting-root .za-radio-row label,
      #zhipin-auto-greeting-root .za-check {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-image-block {
        margin-top: 10px;
        padding-top: 10px;
        border-top: 1px dashed var(--za-border);
      }
      #zhipin-auto-greeting-root .za-image-actions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-image-status {
        color: var(--za-muted);
        font-size: 12px;
        word-break: break-all;
      }
      #zhipin-auto-greeting-root .za-image-preview {
        margin: 6px 0 8px;
      }
      #zhipin-auto-greeting-root .za-image-preview img {
        display: block;
        max-width: 100%;
        max-height: 180px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        object-fit: contain;
        background: #fff;
      }
      #zhipin-auto-greeting-root .za-image-result[data-state="ok"] {
        color: #0f766e;
      }
      #zhipin-auto-greeting-root .za-image-result[data-state="warn"] {
        color: #b45309;
      }
      #zhipin-auto-greeting-root input[type="checkbox"],
      #zhipin-auto-greeting-root input[type="radio"] {
        width: 16px;
        min-height: 16px;
      }
      #zhipin-auto-greeting-root .za-inline > * {
        flex: 1 1 auto;
      }
      #zhipin-auto-greeting-root .za-inline > button {
        flex: 0 0 auto;
      }
      #zhipin-auto-greeting-root .za-grid-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      #zhipin-auto-greeting-root .za-filter-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 4px 8px;
        margin: 4px 0 10px;
      }
      #zhipin-auto-greeting-root .za-filter-option {
        display: flex;
        align-items: center;
        gap: 5px;
        margin: 0;
        font-size: 12px;
        color: var(--za-text);
      }
      #zhipin-auto-greeting-root .za-label,
      #zhipin-auto-greeting-root .za-hint {
        color: var(--za-muted);
        font-size: 12px;
        margin: 6px 0;
      }
      #zhipin-auto-greeting-root .za-list-section {
        padding-bottom: 24px;
      }
      #zhipin-auto-greeting-root .za-list-viewport {
        position: relative;
        height: 220px;
        border: 1px solid var(--za-border);
        border-radius: 6px;
        overflow-y: auto;
        background: #fbfcfd;
      }
      #zhipin-auto-greeting-root .za-list-spacer {
        width: 1px;
      }
      #zhipin-auto-greeting-root .za-list-items {
        position: absolute;
        inset: 0 0 auto 0;
      }
      #zhipin-auto-greeting-root .za-list-row {
        position: absolute;
        left: 0;
        right: 0;
        height: 66px;
        padding: 8px 10px;
        border-bottom: 1px solid #eef2f6;
        overflow: hidden;
      }
      #zhipin-auto-greeting-root .za-list-row strong,
      #zhipin-auto-greeting-root .za-list-row span {
        display: block;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      #zhipin-auto-greeting-root .za-list-row span {
        color: var(--za-muted);
        margin-top: 4px;
      }
      #zhipin-auto-greeting-root .za-confirm-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483001;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(15, 23, 42, 0.34);
      }
      #zhipin-auto-greeting-root .za-confirm-dialog {
        width: min(360px, calc(100vw - 32px));
        border: 1px solid var(--za-border);
        border-radius: 8px;
        background: #fff;
        box-shadow: 0 18px 48px rgba(15, 23, 42, 0.24);
        padding: 16px;
      }
      #zhipin-auto-greeting-root .za-confirm-title {
        font-size: 15px;
        font-weight: 700;
        margin-bottom: 8px;
      }
      #zhipin-auto-greeting-root .za-confirm-message {
        color: #344054;
        white-space: pre-wrap;
        word-break: break-word;
      }
      #zhipin-auto-greeting-root .za-confirm-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 16px;
      }
    `;

    document.documentElement.appendChild(style);
  }

  // 测试钩子：仅当浏览器测试页显式设置标记时暴露弹窗处理函数，正常页面不会挂载额外接口。
  if (pageWindow.__ZHIPIN_AUTO_GREETING_TEST_HOOK__) {
    pageWindow.__zhipinAutoGreetingTestApi = {
      findBossPlatformDialog,
      inspectBossPlatformDialog,
      getDialogButtonLabel,
      findGreetingSentContinueButton,
      // 简历图片 DOM 工具：仅供测试页验证上传入口定位和图片消息识别。
      findChatImageFileInput,
      getConversationImageList,
      countNewConversationImages,
      dataUrlToFile,
      normalizeImageFileName,
      formatFileSize,
      // 岗位条件筛选用例：只暴露纯函数，便于验证薪资解析、学历排序和关键词匹配。
      parseJobSalary,
      getJobDegreeRank,
      getJobExperienceTags,
      normalizeJobScaleValue,
      parseJobKeywordList,
      jobKeywordMatches,
      // 消息页补发用例：会话列表解析与匹配打分（返回纯对象，避免把 DOM 节点传出测试页）。
      inboxGetConversations() {
        return InboxService.getConversations().map((item) => ({
          name: item.name,
          company: item.company,
          jobName: item.jobName,
        }));
      },
      inboxFindConversation(record) {
        const found = InboxService.findConversation(record || {});
        return found ? { name: found.name, company: found.company, jobName: found.jobName } : null;
      },
      // 沟通按钮定位用例：只回传可序列化字段，验证选择器兼容性和身份兜底。
      findChatButton(job) {
        const found = findChatButton(job || {});
        if (!found) return null;
        return {
          text: normalizeText(found.innerText || found.textContent || ''),
          ka: found.getAttribute('ka') || '',
          href: found.getAttribute('href') || '',
          inJobList: isChatButtonInJobList(found),
        };
      },
      // 图片发送台账用例：验证跨轮次幂等，以及“换一套标识仍认得出是同一个岗位”。
      resumeImageClaim(job) {
        const claim = claimResumeImageJob(job || {});
        return { ok: claim.ok, reason: claim.reason || '', keys: claim.keys || [] };
      },
      resumeImageSent(job) {
        return isResumeImageJobSent(job || {});
      },
      resumeImageReset(job) {
        releaseResumeImageJobClaim(job || {});
      },
      inboxRecordJobKey(record) {
        return getInboxRecordJobKey(record || {});
      },
      resumeImageJobKey(job) {
        return getResumeImageJobKey(job || {});
      },
      resumeImageIdentityKeys(job) {
        return getResumeImageIdentityKeys(job || {});
      },
      // 岗位筛选用例：临时改几个配置字段跑一次判定，返回纯对象。
      evalJobFilter(job, overrides) {
        const backup = {};
        Object.keys(overrides || {}).forEach((key) => {
          backup[key] = config[key];
          config[key] = overrides[key];
        });
        try {
          const decision = evaluateJobConditionFilters(job || {}, {});
          return { ok: Boolean(decision.ok), type: decision.type || '', message: decision.message || '' };
        } finally {
          Object.keys(backup).forEach((key) => { config[key] = backup[key]; });
        }
      },
      inboxBuildJob(record) {
        const job = InboxService.buildJob(record || {});
        return { id: job.id, jobKey: job.jobKey, jobName: job.jobName, company: job.company };
      },
      // 会话级判重用例：直接喂一段“聊天记录文本”，不用真的去点开会话。
      conversationHandledReason(job, text, overrides) {
        const backup = {};
        Object.keys(overrides || {}).forEach((key) => {
          backup[key] = config[key];
          config[key] = overrides[key];
        });
        try {
          return getConversationHandledReason(job || {}, text || '');
        } finally {
          Object.keys(backup).forEach((key) => { config[key] = backup[key]; });
        }
      },
      // 老配置升级用例：确认缺省字段补出来的值符合预期（尤其是 jobKeywordScope 默认严格）。
      normalizeConfigForTest(raw) {
        const next = normalizeConfig(raw || {});
        return {
          jobKeywordScope: next.jobKeywordScope,
          jobKeywordExcludeText: next.jobKeywordExcludeText,
          jobKeywordFilterText: next.jobKeywordFilterText,
          resumeImageEnabled: next.resumeImageEnabled,
          listOnlyMode: next.listOnlyMode,
        };
      },
      // 风控节奏用例：限额判定、发图延迟稳定性、轮询抖动、熔断文案匹配。
      riskEvaluateLimit(input) {
        return evaluateGreetLimit(input || {});
      },
      riskMatchText(text) {
        return matchRiskText(text || '');
      },
      riskImageDelaySeconds(record, overrides) {
        return this.withConfigOverride(overrides, () => getRecordImageDelayMs(record || {}) / 1000);
      },
      riskPollInterval(baseSeconds, idleTicks, overrides) {
        return this.withConfigOverride(overrides, () => nextPollIntervalSeconds(baseSeconds, idleTicks));
      },
      riskPaceSample(overrides) {
        return this.withConfigOverride(overrides, () => samplePaceSeconds());
      },
      // 点击落点用例：验证随机落点始终在元素框内，且不再是固定的正中心。
      clickPickPoint(rect) {
        return pickClickPoint(rect || {});
      },
      clickAimDelayRange() {
        return { min: AIM_DELAY_MIN_MS, max: AIM_DELAY_MAX_MS };
      },
      // 招呼语模板池用例：验证分池解析、按岗位稳定取值、不同岗位会分散。
      greetingPoolParse(text) {
        return parseGreetingPool(text || '');
      },
      greetingPoolPick(job, poolText) {
        return this.withConfigOverride({ greetingPoolText: poolText || '' }, () => pickGreetingFromPool(job || {}));
      },
      // 仅回复后发图用例：会话里有没有对方消息（true / false / null）。
      conversationHasFriendMessage() {
        return conversationHasFriendMessage();
      },
      // 默认风控数值用例：确认 v0.6.2 的保守默认值没被改回去。
      riskDefaults() {
        return {
          dailyGreetLimit: DEFAULT_CONFIG.dailyGreetLimit,
          sessionGreetLimit: DEFAULT_CONFIG.sessionGreetLimit,
          dailyImageLimit: DEFAULT_CONFIG.dailyImageLimit,
          sessionImageLimit: DEFAULT_CONFIG.sessionImageLimit,
          imageOnlyAfterReply: DEFAULT_CONFIG.imageOnlyAfterReply,
        };
      },
      // 重复发图防线用例：失败后是否允许撤销占位、以及图片确认窗口下限。
      shouldReleaseClaimAfterError(input) {
        return shouldReleaseClaimAfterError(input || {});
      },
      imageConfirmTimeoutSeconds(baseSeconds) {
        return getImageConfirmTimeoutSeconds(baseSeconds);
      },
      // 统一的"临时改配置跑一次"包装，避免每个用例都抄一遍备份/恢复。
      // 参数名故意不叫 run：静态检查会把裸调用同名标识符当成漏写 this.。
      withConfigOverride(overrides, task) {
        const backup = {};
        Object.keys(overrides || {}).forEach((key) => {
          backup[key] = config[key];
          config[key] = overrides[key];
        });
        try {
          return task();
        } finally {
          Object.keys(backup).forEach((key) => { config[key] = backup[key]; });
        }
      },
      resetDialogThrottle() {
        runtime.lastBossDialogDismissAt = 0;
      },
    };
  }

  installAllowedPageRouteWatcher();

  // 所有模块都完成初始化后再挂载 UI，避免 document-start 下 body 已存在时触发 const TDZ。
  setTimeout(syncAllowedPageUi, 0);

  pageWindow.addEventListener('pageshow', () => {
    const wasMounted = Boolean(runtime.ui);
    const allowed = syncAllowedPageUi();
    // 恢复流程内部会按页面阶段等待对应 DOM，无需在 pageshow 后再盲等固定时间。
    if (wasMounted && allowed && isAllowedDisplayPage()) Automation.resumeIfNeeded('pageshow');
    // 从 BFCache 回来或前台切回来时，把消息页监听补上（定时器在后台会被浏览器节流）。
    if (wasMounted && allowed) InboxWatcher.autoStart('pageshow');
  });

  // 页面被卸载/进入 BFCache 时掐掉定时器，别让它在后台空转。
  pageWindow.addEventListener('pagehide', () => InboxWatcher.clearTimer());
})();
