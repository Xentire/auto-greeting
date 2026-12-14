/*
 * 平台弹窗处理的浏览器侧测试。
 * 由 run-dialog-tests.mjs 在本地 file:// 测试页中加载：
 *   1. 页面先设置 window.__ZHIPIN_AUTO_GREETING_TEST_HOOK__，主脚本据此暴露弹窗函数；
 *   2. 本文件构造与 BOSS 页面结构一致的弹窗 DOM，验证识别、按钮选择与点击行为。
 */
(function () {
  'use strict';

  const api = window.__zhipinAutoGreetingTestApi;
  const stage = document.getElementById('test-stage');
  const results = [];

  function assert(name, condition, detail) {
    results.push({
      name,
      ok: Boolean(condition),
      detail: detail == null ? '' : String(detail),
    });
  }

  function render(html) {
    stage.innerHTML = html;
    return stage.firstElementChild;
  }

  function clearStage() {
    stage.innerHTML = '';
  }

  // 给弹窗内所有 button 记录 click，方便断言脚本真正点了哪个按钮。
  function trackClicks(root, clicks) {
    root.querySelectorAll('button').forEach((button) => {
      button.addEventListener('click', () => clicks.push(api.getDialogButtonLabel(button)));
    });
  }

  try {
    assert('测试钩子已暴露', Boolean(api), api ? 'ok' : 'window.__zhipinAutoGreetingTestApi 缺失');

    if (!api) {
      throw new Error('测试钩子缺失，主脚本可能未成功执行');
    }

    // 1. 复刻 issue #10 的“已向BOSS发送消息”弹窗；必须点“留在本页”，不能进聊天页重发。
    let popup = render(`
      <div class="boss-popup__wrapper" role="dialog">
        <div class="boss-popup__title">已向BOSS发送消息</div>
        <div class="boss-popup__content">HR您好，我具备全栈与AI工程落地能力，拿过算法竞赛奖...</div>
        <div class="boss-popup__hint">如需修改打招呼内容，请在【消息通知-设置招呼语】页面修改</div>
        <div class="boss-popup__footer">
          <button type="button" class="btn btn-outline">留在本页</button>
          <button type="button" class="btn btn-primary">继续沟通</button>
        </div>
        <button type="button" class="boss-popup__close" aria-label="关闭">×</button>
      </div>
    `);
    let clicks = [];
    trackClicks(popup, clicks);

    const detected = api.findBossPlatformDialog();
    assert('识别“已向BOSS发送消息”弹窗', detected && detected.kind === 'greeting_sent', detected && detected.kind);
    assert(
      '主动作选择“留在本页”',
      detected && detected.actionButton && api.getDialogButtonLabel(detected.actionButton) === '留在本页',
      detected && detected.actionButton && api.getDialogButtonLabel(detected.actionButton),
    );

    api.resetDialogThrottle();
    const handled = api.inspectBossPlatformDialog({ dismissSoft: true });
    assert('处理时返回 greeting_sent', handled && handled.kind === 'greeting_sent', handled && handled.kind);
    assert('自动点击“留在本页”', clicks.includes('留在本页'), clicks.join(','));
    assert('绝不点击“继续沟通”', !clicks.includes('继续沟通'), clicks.join(','));

    // 2. 招呼语预览很长时，弹窗文本可能接近 500 字，仍应被识别。
    clearStage();
    const longPreview = '我具备全栈与AI工程落地能力，'.repeat(35);
    render(`
      <div class="boss-popup__wrapper" role="dialog">
        <div class="boss-popup__title">已向BOSS发送消息</div>
        <div class="boss-popup__content">${longPreview}</div>
        <div class="boss-popup__hint">如需修改打招呼内容，请在【消息通知-设置招呼语】页面修改</div>
        <button type="button">留在本页</button>
      </div>
    `);
    const longDialog = api.findBossPlatformDialog();
    assert('长招呼语预览仍能识别', longDialog && longDialog.kind === 'greeting_sent', longDialog && longDialog.kind);

    // 3. 没有“留在本页”时退回关闭控件；即使“继续沟通”在 DOM 里，也绝不点它。
    clearStage();
    popup = render(`
      <div class="boss-popup__wrapper" role="dialog">
        <div class="boss-popup__title">已向BOSS发送消息</div>
        <div class="boss-popup__content">HR您好，我对这个岗位比较感兴趣...</div>
        <button type="button" class="btn btn-primary">继续沟通</button>
        <i class="boss-popup__close" aria-label="关闭">×</i>
      </div>
    `);
    clicks = [];
    trackClicks(popup, clicks);
    const closeIcon = popup.querySelector('.boss-popup__close');
    closeIcon.addEventListener('click', () => clicks.push('关闭图标'));
    api.resetDialogThrottle();
    const closeFallback = api.inspectBossPlatformDialog({ dismissSoft: true });
    assert(
      '缺少留在按钮时退回关闭图标',
      closeFallback && closeFallback.kind === 'greeting_sent' && clicks.length === 1 && !clicks.includes('继续沟通'),
      clicks.join(','),
    );

    // 4. 同一条弹窗在 900ms 节流窗口内不应重复点击。
    clearStage();
    popup = render(`
      <div class="boss-popup__wrapper" role="dialog">
        <div class="boss-popup__title">已向BOSS发送消息</div>
        <div class="boss-popup__content">HR您好，我具备全栈与AI工程落地能力...</div>
        <button type="button">留在本页</button>
        <button type="button">继续沟通</button>
      </div>
    `);
    api.resetDialogThrottle();
    clicks = [];
    trackClicks(popup, clicks);
    api.inspectBossPlatformDialog({ dismissSoft: true });
    const clicksAfterFirst = clicks.length;
    api.inspectBossPlatformDialog({ dismissSoft: true });
    assert('节流窗口内不重复点击', clicksAfterFirst === 1 && clicks.length === 1, clicks.join(','));

    // 5. “留在此页”等同“留在本页”。
    clearStage();
    popup = render(`
      <div class="dialog-wrap">
        <p>已向BOSS发送消息，请选择留在此页</p>
        <button type="button">留在此页</button>
        <button type="button">继续沟通</button>
      </div>
    `);
    clicks = [];
    trackClicks(popup, clicks);
    api.resetDialogThrottle();
    api.inspectBossPlatformDialog({ dismissSoft: true });
    assert('兼容“留在此页”文案', clicks.includes('留在此页'), clicks.join(','));

    // 6. 原有沟通次数软提醒仍点击“确定”。
    clearStage();
    popup = render(`
      <div class="dialog-wrap">
        <p>温馨提示：您今天已与 12 位BOSS沟通，还剩 3 次沟通机会</p>
        <button type="button">取消</button>
        <button type="button">确定</button>
      </div>
    `);
    clicks = [];
    trackClicks(popup, clicks);
    api.resetDialogThrottle();
    const soft = api.inspectBossPlatformDialog({ dismissSoft: true });
    assert('识别次数软提醒', soft && soft.kind === 'soft_reminder', soft && soft.kind);
    assert('软提醒点击“确定”', clicks.includes('确定'), clicks.join(','));

    // 7. 硬限制只返回结果，交给调用方暂停，不应误点按钮。
    clearStage();
    popup = render(`
      <div class="dialog-wrap">
        <p>今日沟通次数已用完，无法继续沟通</p>
        <button type="button">确定</button>
      </div>
    `);
    clicks = [];
    trackClicks(popup, clicks);
    api.resetDialogThrottle();
    const hard = api.inspectBossPlatformDialog({ dismissSoft: true });
    assert('识别沟通次数硬限制', hard && hard.kind === 'hard_limit', hard && hard.kind);
    assert('硬限制不点击按钮', clicks.length === 0, clicks.join(','));

    // 8. 同屏同时出现硬限制和“已向BOSS发送消息”时，硬限制优先，不能继续沟通。
    clearStage();
    render(`
      <div class="dialog-wrap"><p>今日沟通次数已用完，无法继续沟通</p><button type="button">确定</button></div>
      <div class="boss-popup__wrapper">
        <p>已向BOSS发送消息，请留在本页</p>
        <button type="button">留在本页</button>
        <button type="button">继续沟通</button>
      </div>
    `);
    const combined = api.findBossPlatformDialog();
    assert('硬限制优先于招呼语弹窗', combined && combined.kind === 'hard_limit', combined && combined.kind);

    // 9. 普通页面内容不能被误判成平台弹窗。
    clearStage();
    render('<div class="job-detail">已向BOSS发送消息，请勿重复沟通</div>');
    api.resetDialogThrottle();
    assert('普通页面内容不误判', api.findBossPlatformDialog() === null, '应返回 null');

    // 10. 简历图片：优先定位 accept=image 的文件上传框，跳过文档上传框。
    clearStage();
    render(`
      <div class="chat-op" style="width:400px;height:80px">
        <input type="file" accept=".pdf" id="doc-input">
        <input type="file" accept="image/png,image/jpeg" id="image-input">
      </div>
    `);
    const imageInput = api.findChatImageFileInput();
    assert('定位聊天图片上传框', imageInput && imageInput.id === 'image-input', imageInput && imageInput.id);

    // 11. 聊天记录图片识别：只统计消息气泡图片，跳过头像/表情，并能识别新增图片。
    clearStage();
    const conversation = render(`
      <div class="chat-record" style="width:500px;height:300px;overflow:hidden">
        <div class="chat-message">
          <img class="avatar" src="avatar-a.png">
          <div class="chat-item"><img src="old-image.png"></div>
        </div>
        <div class="chat-message">
          <img class="avatar" src="avatar-b.png">
          <img class="emoji" src="emoji.png">
        </div>
      </div>
    `);
    const beforeImages = api.getConversationImageList();
    assert('聊天图片只统计消息图片', beforeImages.length === 1 && beforeImages[0] === 'old-image.png', JSON.stringify(beforeImages));
    conversation.querySelectorAll('.chat-message')[1].insertAdjacentHTML('beforeend', '<div class="chat-item"><img src="new-image.png"></div>');
    assert('识别新增图片消息', api.countNewConversationImages(beforeImages) === 1, api.countNewConversationImages(beforeImages));

    // 12. dataURL 还原为 File，文件名补齐扩展名。
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const resumeFile = api.dataUrlToFile(tinyPng, '简历', 'image/png');
    assert('dataURL 还原为图片文件',
      resumeFile instanceof File && resumeFile.type === 'image/png' && resumeFile.name === '简历.png' && resumeFile.size > 0,
      `${resumeFile && resumeFile.name} / ${resumeFile && resumeFile.type} / ${resumeFile && resumeFile.size}`);
    assert('图片文件名补齐扩展名', api.normalizeImageFileName('resume', 'image/jpeg') === 'resume.jpg', api.normalizeImageFileName('resume', 'image/jpeg'));
    assert('图片大小格式化', api.formatFileSize(1536) === '2KB', api.formatFileSize(1536));

    // 13. 岗位条件筛选：薪资解析支持月薪、日薪、年薪和面议。
    const monthlySalary = api.parseJobSalary('15-25K·13薪');
    assert('解析月薪区间', monthlySalary.kind === 'monthly' && monthlySalary.min === 15 && monthlySalary.max === 25, JSON.stringify(monthlySalary));
    const dailySalary = api.parseJobSalary('200-300元/天');
    assert('解析日薪区间', dailySalary.kind === 'daily' && dailySalary.min === 200 && dailySalary.max === 300, JSON.stringify(dailySalary));
    const annualSalary = api.parseJobSalary('24-36万/年');
    assert('年薪折算月K', annualSalary.kind === 'monthly' && Math.round(annualSalary.min) === 20 && Math.round(annualSalary.max) === 30, JSON.stringify(annualSalary));
    const unknownSalary = api.parseJobSalary('薪资面议');
    assert('面议薪资不参与筛选', unknownSalary.kind === 'unknown', JSON.stringify(unknownSalary));

    // 14. 学历、经验、规模和关键词归一。
    assert('硕士要求高于本科学历', api.getJobDegreeRank('本科') < api.getJobDegreeRank('硕士'), `${api.getJobDegreeRank('本科')} < ${api.getJobDegreeRank('硕士')}`);
    assert('学历不限不参与筛选', api.getJobDegreeRank('学历不限') === 0, api.getJobDegreeRank('学历不限'));
    const internTags = api.getJobExperienceTags('在校/应届');
    assert('在校与应届可同时识别', internTags.length === 2 && internTags.includes('在校生') && internTags.includes('应届'), JSON.stringify(internTags));
    assert('在校生单独识别', api.getJobExperienceTags('在校生').join(',') === '在校生', JSON.stringify(api.getJobExperienceTags('在校生')));
    assert('经验不限不参与筛选', api.getJobExperienceTags('经验不限').length === 0, JSON.stringify(api.getJobExperienceTags('经验不限')));
    assert('公司规模归一', api.normalizeJobScaleValue('100-499人') === '100-499人', api.normalizeJobScaleValue('100-499人'));
    const keywords = api.parseJobKeywordList('Java，agent，AI应用');
    assert('关键词按中文逗号切分', keywords.length === 3 && keywords[0] === 'Java', JSON.stringify(keywords));
    assert('关键词不区分大小写', api.jobKeywordMatches('Java Spring AI应用', ['java', 'AI应用'], 'all') === true, 'java/AI应用');
    assert('关键词任一命中模式', api.jobKeywordMatches('Python 后端', ['java', 'python'], 'any') === true && api.jobKeywordMatches('Go 后端', ['java', 'python'], 'any') === false, 'any');

    // 15. 简历图片流程需要从招呼语弹窗里定位“继续沟通”，用于进入聊天页补发图片。
    clearStage();
    popup = render(`
      <div class="boss-popup__wrapper" role="dialog">
        <div class="boss-popup__title">已向BOSS发送消息</div>
        <div class="boss-popup__footer">
          <button type="button" class="btn btn-outline">留在本页</button>
          <button type="button" class="btn btn-primary">继续沟通</button>
        </div>
      </div>
    `);
    const greetingDialog = api.findBossPlatformDialog();
    const continueButton = api.findGreetingSentContinueButton(greetingDialog);
    assert('图片补发定位继续沟通', continueButton && api.getDialogButtonLabel(continueButton) === '继续沟通', continueButton && api.getDialogButtonLabel(continueButton));

    // 16. 消息页批量补发：会话列表解析 + 岗位与会话的匹配打分。
    clearStage();
    stage.innerHTML = `
      <ul role="group">
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">王女士</span><span>武汉星野科技</span></div>
            <div class="job-name">Java后端开发</div>
          </div>
        </li>
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">李先生</span><span>云栖网络</span></div>
            <div class="job-name">Go开发</div>
          </div>
        </li>
        <li role="listitem"><div class="notice">不是会话项</div></li>
      </ul>
    `;
    const conversations = api.inboxGetConversations();
    assert('会话列表只取会话项', conversations.length === 2, JSON.stringify(conversations));
    assert(
      '会话解析 HR 名与公司',
      conversations[0].name === '王女士' && conversations[0].company === '武汉星野科技',
      JSON.stringify(conversations[0]),
    );
    const matched = api.inboxFindConversation({ bossName: '王女士', company: '星野', jobName: 'Java' });
    assert('按 HR 名匹配会话', matched && matched.name === '王女士', JSON.stringify(matched));

    const byCompany = api.inboxFindConversation({ bossName: '', company: '云栖网络', jobName: '' });
    assert('HR 名缺失时按公司匹配', byCompany && byCompany.name === '李先生', JSON.stringify(byCompany));

    const noMatch = api.inboxFindConversation({ bossName: '张先生', company: '不存在的公司' });
    assert('无匹配会话返回 null', noMatch === null, JSON.stringify(noMatch));

    // 17. 同名同公司多个会话时分不出目标：必须拒绝发送，而不是猜一个。
    clearStage();
    stage.innerHTML = `
      <ul role="group">
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">王女士</span><span>某某科技</span></div>
          </div>
        </li>
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">王女士</span><span>某某科技</span></div>
          </div>
        </li>
      </ul>
    `;
    const ambiguous = api.inboxFindConversation({ bossName: '王女士', company: '某某科技', jobName: '' });
    assert('会话并列时拒绝匹配', ambiguous === null, JSON.stringify(ambiguous));

    // 18. 写法差异要能容忍：公司带城市和后缀、HR 名带称呼。
    clearStage();
    stage.innerHTML = `
      <ul role="group">
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">陈静女士</span><span>武汉星野科技有限公司</span></div>
          </div>
        </li>
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">李强先生</span><span>云栖网络</span></div>
          </div>
        </li>
      </ul>
    `;
    const companyFull = api.inboxFindConversation({ bossName: '', company: '星野', jobName: '' });
    assert('公司全称与简称能对上', companyFull && companyFull.name === '陈静女士', JSON.stringify(companyFull));

    // 两边称呼写法不同（女士 / 老师）时按核心名匹配；单个姓不算，避免匹配到同公司其它 HR。
    clearStage();
    stage.innerHTML = `
      <ul role="group">
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">陈静老师</span><span>武汉星野科技有限公司</span></div>
          </div>
        </li>
      </ul>
    `;
    const nameByCore = api.inboxFindConversation({ bossName: '陈静女士', company: '', jobName: '' });
    assert('称呼不同但核心名相同能匹配', nameByCore && nameByCore.name === '陈静老师', JSON.stringify(nameByCore));
    const surnameOnly = api.inboxFindConversation({ bossName: '王女士', company: '', jobName: '' });
    assert('只对得上姓氏时不臆测', surnameOnly === null, JSON.stringify(surnameOnly));

    // 19. 记录里没有 HR 名、同公司多个会话：最近 15 分钟内的沟通按"列表最前=最近"选一个。
    clearStage();
    stage.innerHTML = `
      <ul role="group">
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">张三</span><span>某某科技</span></div>
          </div>
        </li>
        <li role="listitem">
          <div class="friend-content-warp">
            <div class="figure"></div>
            <div class="name-box"><span class="name-text">李四</span><span>某某科技</span></div>
          </div>
        </li>
      </ul>
    `;
    const pickedRecent = api.inboxFindConversation({
      bossName: '',
      company: '某某科技',
      jobName: '',
      greetedAt: new Date().toISOString(),
    });
    assert('无 HR 名时并列取最近的会话', pickedRecent && pickedRecent.name === '张三', JSON.stringify(pickedRecent));

    const staleAmbiguous = api.inboxFindConversation({
      bossName: '',
      company: '某某科技',
      jobName: '',
      greetedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    assert('陈旧记录并列时仍拒绝匹配', staleAmbiguous === null, JSON.stringify(staleAmbiguous));

    // 19. 沟通按钮定位：BOSS 有的版本只给 op-btn-chat、且不带 ka/href，
    // 原来的 a.op-btn.op-btn-chat + 身份字段强匹配会一个都找不到，最终报“详情与沟通按钮等待超时”。
    clearStage();
    render(`
      <div class="job-detail-box">
        <div class="job-detail-header"><span class="job-name">Java后端开发</span></div>
        <a class="op-btn-chat" href="javascript:;">立即沟通</a>
      </div>
    `);
    const looseButton = api.findChatButton({ encryptJobId: 'abc123', jobName: 'Java后端开发' });
    assert('只有 op-btn-chat 类名也能定位按钮', Boolean(looseButton), JSON.stringify(looseButton));
    assert('按钮缺少身份字段时用详情区唯一按钮兜底', looseButton && looseButton.text === '立即沟通' && looseButton.inJobList === false, JSON.stringify(looseButton));

    // 20. 左侧列表卡片里的“立即沟通”不能抢走详情区的按钮。列表卡片在虚拟滚动里通常先渲染，
    // 之前按身份匹配失败就会直接返回 null，这里验证优先级仍然是“详情区优先”。
    clearStage();
    render(`
      <div class="job-list-box">
        <div class="job-card-box"><a class="op-btn-chat" href="javascript:;">立即沟通</a></div>
        <div class="job-card-box"><a class="op-btn-chat" href="javascript:;">立即沟通</a></div>
      </div>
      <div class="job-detail-box">
        <div class="job-detail-header"><span class="job-name">Java后端开发</span></div>
        <a class="op-btn-chat" href="javascript:;">继续沟通</a>
      </div>
    `);
    const detailButton = api.findChatButton({ encryptJobId: 'unknown-id', jobName: 'Java后端开发' });
    assert('列表同名按钮不会抢占详情按钮', detailButton && detailButton.text === '继续沟通' && detailButton.inJobList === false, JSON.stringify(detailButton));

    // 21. 图片发送台账：跨「重新开始一轮」仍然记得发过。
    // 旧实现把已发送 key 存在 RunState 里，而 RunState 每次点「开始」都会整体重写，等于清空记忆，
    // 于是消息页监听会把之前发过的岗位再发一遍——这就是重复发图的根源。
    const dupJob = {
      id: 'job_dup_guard_1',
      jobKey: 'id:enc_dup_guard_1',
      encryptJobId: 'enc_dup_guard_1',
      jobName: 'Java后端开发',
      company: '武汉星野科技',
    };
    api.resumeImageReset(dupJob);
    const firstClaim = api.resumeImageClaim(dupJob);
    assert('首次发图能抢到发送权', firstClaim && firstClaim.ok === true, JSON.stringify(firstClaim));
    const secondClaim = api.resumeImageClaim(dupJob);
    assert(
      '台账命中时拒绝重复发送',
      secondClaim && secondClaim.ok === false && secondClaim.reason === 'duplicate',
      JSON.stringify(secondClaim),
    );

    // 模拟招聘页点「开始」：RunState 被整体重写成一份全新状态（里面没有已发送记录）。
    try {
      localStorage.setItem('__zhipin_auto_greeting_run_state__', JSON.stringify({ active: true, resumeImageSentKeys: [] }));
    } catch (_) {}
    const afterRestartClaim = api.resumeImageClaim(dupJob);
    assert(
      '重新开始一轮后仍记得该岗位已发过',
      afterRestartClaim && afterRestartClaim.ok === false && afterRestartClaim.reason === 'duplicate',
      JSON.stringify(afterRestartClaim),
    );
    assert('台账查询接口能查到已发送', api.resumeImageSent(dupJob) === true, String(api.resumeImageSent(dupJob)));

    // 23. 关键回归：同一个岗位换一套标识也必须认出来。
    // 昨天列表页拿不到加密 ID 时 jobKey 是 loose:岗位名|公司、记录 id 也是另一个哈希；
    // 今天补到详情接口后变成 id:enc_xxx。用单一 key 判重就是这里漏的，于是昨天的岗位今天又发一张。
    const sameJobOtherShape = {
      id: 'job_dup_guard_9',
      jobKey: 'loose:Java后端开发|武汉星野科技',
      jobName: 'Java后端开发',
      company: '武汉星野科技',
    };
    const crossShapeClaim = api.resumeImageClaim(sameJobOtherShape);
    assert(
      '同一岗位换了 key/id 仍判为已发过',
      crossShapeClaim && crossShapeClaim.ok === false && crossShapeClaim.reason === 'duplicate',
      JSON.stringify(crossShapeClaim),
    );

    // 反过来：不同岗位（公司不同）不能被误判成同一个。
    const differentJob = {
      id: 'job_other_company',
      jobKey: 'id:enc_other_company',
      encryptJobId: 'enc_other_company',
      jobName: 'Java后端开发',
      company: '云栖网络',
    };
    const differentClaim = api.resumeImageClaim(differentJob);
    assert('不同公司的同名岗位不会被误判', differentClaim && differentClaim.ok === true, JSON.stringify(differentClaim));
    api.resumeImageReset(differentJob);
    api.resumeImageReset(dupJob);

    // 24. 队列记录的键必须和发送时算的键同源：记录缺 jobKey 时统一回退到记录 id。
    const recordWithoutJobKey = { id: 'job_abc123', jobName: 'Java后端开发', company: '某某科技' };
    const recordKey = api.inboxRecordJobKey(recordWithoutJobKey);
    const builtJob = api.inboxBuildJob(recordWithoutJobKey);
    assert(
      '记录缺 jobKey 时两边算出同一个键',
      recordKey === api.resumeImageJobKey(builtJob),
      `${recordKey} vs ${api.resumeImageJobKey(builtJob)}`,
    );
    assert('缺 jobKey 时回退到记录 id', recordKey === 'rid:job_abc123', recordKey);

    // 25. 关键词筛选：排除词只看岗位名，不能误伤 JD 里提到“算法”的正常后端岗。
    const backendJob = {
      jobName: 'Java后端开发',
      postDescription: '负责后端服务开发，要求熟悉常用算法与数据结构，掌握 Java、Spring。',
      salary: '15-25K',
    };
    const excluded = api.evalJobFilter(
      { jobName: '大模型算法工程师', postDescription: '熟悉 Java，负责推理部署。', salary: '30-50K' },
      { jobKeywordExcludeText: '大模型，算法，推理，部署', jobKeywordFilterText: 'Java', jobKeywordScope: 'all' },
    );
    assert('排除词命中岗位名就跳过', excluded.ok === false && excluded.type === 'keyword_exclude', JSON.stringify(excluded));

    const notExcluded = api.evalJobFilter(backendJob, {
      jobKeywordExcludeText: '大模型，算法，推理，部署',
      jobKeywordFilterText: 'Java',
      jobKeywordScope: 'all',
    });
    assert('JD 提到算法不误伤后端岗', notExcluded.ok === true, JSON.stringify(notExcluded));

    // 26. JD 没抓到以前会直接放行，等于关键词失效；现在要按岗位名判定。
    const noJdMiss = api.evalJobFilter(
      { jobName: '机器学习工程师', postDescription: '', salary: '20-40K' },
      { jobKeywordExcludeText: '', jobKeywordFilterText: 'Java，后端', jobKeywordScope: 'all' },
    );
    assert('JD 缺失时岗位名不命中就跳过', noJdMiss.ok === false && noJdMiss.type === 'keyword', JSON.stringify(noJdMiss));

    const noJdHit = api.evalJobFilter(
      { jobName: 'Java开发工程师', postDescription: '', salary: '15-25K' },
      { jobKeywordExcludeText: '', jobKeywordFilterText: 'Java', jobKeywordScope: 'all' },
    );
    assert('JD 缺失时岗位名命中仍可投', noJdHit.ok === true, JSON.stringify(noJdHit));

    // 27. 「不扫 JD」模式：JD 里写了 Java 但岗位名不对口，也要跳过。
    const jdOnlyHit = api.evalJobFilter(
      { jobName: '算法工程师', postDescription: '要求熟悉 Java 与 Python。', salary: '25-45K' },
      { jobKeywordExcludeText: '', jobKeywordFilterText: 'Java', jobKeywordScope: 'all' },
    );
    assert('默认模式 JD 命中关键词可投（宽松）', jdOnlyHit.ok === true, JSON.stringify(jdOnlyHit));
    const titleOnlyMiss = api.evalJobFilter(
      { jobName: '算法工程师', postDescription: '要求熟悉 Java 与 Python。', salary: '25-45K' },
      { jobKeywordExcludeText: '', jobKeywordFilterText: 'Java', jobKeywordScope: 'title' },
    );
    assert('只看岗位名时 JD 命中也不算', titleOnlyMiss.ok === false, JSON.stringify(titleOnlyMiss));

    // 28. 排除词也要看技能标签：岗位名泛化成「AI研发工程师」，方向其实全写在技能里。
    const skillExcluded = api.evalJobFilter(
      { jobName: 'AI研发工程师', showSkills: ['大模型', 'RAG'], postDescription: '', salary: '30-50K' },
      { jobKeywordExcludeText: '大模型，算法，推理，部署', jobKeywordFilterText: 'AI', jobKeywordScope: 'title' },
    );
    assert(
      '排除词命中技能标签也跳过',
      skillExcluded.ok === false && skillExcluded.type === 'keyword_exclude',
      JSON.stringify(skillExcluded),
    );

    // 29. 老配置升级后，缺省的关键词范围必须是严格的 title，不能退回扫 JD 的老行为。
    const configDefaults = api.normalizeConfigForTest({});
    assert('缺省关键词范围是只看岗位名', configDefaults.jobKeywordScope === 'title', configDefaults.jobKeywordScope);
    const explicitAll = api.normalizeConfigForTest({ jobKeywordScope: 'all' });
    assert('显式选择宽松模式会被保留', explicitAll.jobKeywordScope === 'all', explicitAll.jobKeywordScope);

    // 30. 会话判重只认追加语句。招呼语在图片之前发，拿它当判据会把本轮刚发的一句当成历史记录，
    //     结果就是“招呼语发了、图片永远发不出去”。
    const followUpJob = { jobName: 'Java后端开发', company: '星野科技' };
    const greetingOnly = api.conversationHandledReason(
      followUpJob,
      '您好，我对贵公司的Java后端开发岗位很感兴趣，方便聊聊吗？',
      { resumeImageFollowUpText: '简历已经发给您了，期待您的回复，谢谢！', sendGreetingText: true },
    );
    assert('刚发出的招呼语不会挡住发图', greetingOnly === '', greetingOnly);

    const alreadySentText = api.conversationHandledReason(
      followUpJob,
      '您好 HR 您好 简历已经发给您了，期待您的回复，谢谢！',
      { resumeImageFollowUpText: '简历已经发给您了，期待您的回复，谢谢！' },
    );
    assert('会话里已有追加语句时判为已发', alreadySentText === 'followUpText', alreadySentText);

    const tooShortText = api.conversationHandledReason(
      followUpJob,
      '好的 谢谢',
      { resumeImageFollowUpText: '谢谢' },
    );
    assert('过短的追加语句不参与判重', tooShortText === '', tooShortText);

    // 31. 公司简称/全称差异不能再骗过图片台账。
    const ledgerFullJob = {
      id: 'job_full_name',
      jobName: 'Java后端开发',
      company: '武汉星野科技有限公司',
    };
    const ledgerShortJob = {
      id: 'job_short_name',
      jobName: 'Java后端开发',
      company: '星野科技',
    };
    api.resumeImageReset(ledgerFullJob);
    assert('全称公司首次可发', api.resumeImageClaim(ledgerFullJob).ok === true, 'full');
    const shortClaim = api.resumeImageClaim(ledgerShortJob);
    assert(
      '公司简称与全称视为同一岗位',
      shortClaim.ok === false && shortClaim.reason === 'duplicate',
      JSON.stringify(shortClaim),
    );
    api.resumeImageReset(ledgerFullJob);

    // ===== 风控节奏（v0.6.0）=====

    // 32. 单次/每日上限：只看"沟通成功"计数，达到就停。
    const sessionHit = api.riskEvaluateLimit({ sentCount: 40, sessionLimit: 40, dailyCount: 40, dailyLimit: 100 });
    assert('单次上限到达就停', sessionHit && sessionHit.kind === 'session', JSON.stringify(sessionHit));

    const dailyHit = api.riskEvaluateLimit({ sentCount: 5, sessionLimit: 40, dailyCount: 100, dailyLimit: 100 });
    assert(
      '每日上限优先判定',
      dailyHit && dailyHit.kind === 'daily',
      JSON.stringify(dailyHit),
    );

    const underLimit = api.riskEvaluateLimit({ sentCount: 39, sessionLimit: 40, dailyCount: 99, dailyLimit: 100 });
    assert('没到上限继续跑', underLimit === null, JSON.stringify(underLimit));

    const noLimit = api.riskEvaluateLimit({ sentCount: 999, sessionLimit: 0, dailyCount: 999, dailyLimit: 0 });
    assert('上限设 0 等于不限', noLimit === null, JSON.stringify(noLimit));

    // 33. 发图延迟：同一条记录每次算出同一个值（轮询不会重抽），且落在区间内。
    const delayRecord = { id: 'job_delay_1', jobKey: 'key_delay_1', greetedAt: '2026-12-11T10:00:00.000Z' };
    const delayOverrides = { imageDelayMinSeconds: 120, imageDelayMaxSeconds: 900 };
    const delayA = api.riskImageDelaySeconds(delayRecord, delayOverrides);
    const delayB = api.riskImageDelaySeconds(delayRecord, delayOverrides);
    assert('同一条记录的发图延迟稳定', delayA === delayB, `${delayA} vs ${delayB}`);
    assert('发图延迟落在配置区间内', delayA >= 120 && delayA <= 900, String(delayA));

    const otherDelay = api.riskImageDelaySeconds(
      { id: 'job_delay_2', jobKey: 'key_delay_2', greetedAt: '2026-12-11T10:00:00.000Z' },
      delayOverrides,
    );
    assert('不同岗位的发图延迟不同', otherDelay !== delayA, `${delayA} vs ${otherDelay}`);

    const noDelay = api.riskImageDelaySeconds(delayRecord, { imageDelayMinSeconds: 0, imageDelayMaxSeconds: 0 });
    assert('延迟区间为 0 时不等待', noDelay === 0, String(noDelay));

    // 34. 轮询抖动与空转退避。
    let pollInRange = true;
    for (let i = 0; i < 40; i += 1) {
      const seconds = api.riskPollInterval(20, 0, { pollJitterPercent: 60, pollIdleBackoff: 4 });
      if (!(seconds >= 8 && seconds <= 32)) pollInRange = false;
    }
    assert('轮询间隔落在 ±60% 抖动区间', pollInRange, '20±60%');

    const idlePoll = api.riskPollInterval(20, 10, { pollJitterPercent: 60, pollIdleBackoff: 4 });
    assert('连续空转后轮询放慢', idlePoll > 20 * 1.5, String(idlePoll));

    // 35. 熔断文案：只认风控/验证页面的强信号。
    assert('识别"请完成安全验证"', api.riskMatchText('请完成安全验证后继续访问') !== '', 'hit');
    assert('识别"操作过于频繁"', api.riskMatchText('操作过于频繁，请稍后再试') !== '', 'hit');
    assert('普通岗位描述不误判', api.riskMatchText('岗位职责：负责后端服务开发，要求熟悉 Java') === '', 'miss');

    // 36. 沟通间隔：human 走长尾且不越界，custom 退回旧的均匀随机。
    let paceInRange = true;
    let paceHasLongTail = false;
    for (let i = 0; i < 200; i += 1) {
      const seconds = api.riskPaceSample({ paceProfile: 'human', paceMedianSeconds: 25, delayMin: 4, delayMax: 8 });
      if (!(seconds >= 4 && seconds <= 150)) paceInRange = false;
      if (seconds > 40) paceHasLongTail = true;
    }
    assert('拟人节奏不越界', paceInRange, '4~150');
    assert('拟人节奏存在长尾', paceHasLongTail, '>40s');

    let customInRange = true;
    for (let i = 0; i < 60; i += 1) {
      const seconds = api.riskPaceSample({ paceProfile: 'custom', delayMin: 4, delayMax: 8 });
      if (!(seconds >= 4 && seconds <= 8)) customInRange = false;
    }
    assert('自定义节奏沿用最小/最大间隔', customInRange, '4~8');

    // 37. 点击落点：始终落在元素框内、离边缘至少 4px、且不再是固定正中心。
    const clickRect = { left: 100, top: 50, width: 120, height: 40 };
    let pointInBox = true;
    let centerHits = 0;
    const seenPoints = new Set();
    for (let i = 0; i < 200; i += 1) {
      const point = api.clickPickPoint(clickRect);
      if (!(point.x >= 104 && point.x <= 216 && point.y >= 54 && point.y <= 86)) pointInBox = false;
      const key = `${Math.round(point.x)},${Math.round(point.y)}`;
      if (key === '160,70') centerHits += 1;
      seenPoints.add(key);
    }
    assert('随机落点始终在元素框内', pointInBox, 'left 104~216 / top 54~86');
    assert('随机落点不是固定正中心', seenPoints.size > 10, `${seenPoints.size} 个不同落点`);
    assert('正中心不再被每次都命中', centerHits < 5, `200 次里命中中心 ${centerHits} 次`);

    // 小元素（图标按钮）也不能把落点甩到框外。
    const tinyPoint = api.clickPickPoint({ left: 10, top: 10, width: 8, height: 8 });
    assert(
      '小元素落点不越界',
      tinyPoint.x >= 10 && tinyPoint.x <= 18 && tinyPoint.y >= 10 && tinyPoint.y <= 18,
      `${tinyPoint.x},${tinyPoint.y}`,
    );

    // 38. 瞄准停顿区间：有下限、有上限、且区间足够宽，能打散固定节奏。
    const aimRange = api.clickAimDelayRange();
    assert('瞄准停顿有正的下限', aimRange.min > 0, String(aimRange.min));
    assert('瞄准停顿区间有效', aimRange.max > aimRange.min, `${aimRange.min}~${aimRange.max}`);
    assert('瞄准停顿区间宽度不小于 200ms', aimRange.max - aimRange.min >= 200, String(aimRange.max - aimRange.min));

    // 39. 招呼语模板池：一行一条、空行忽略；同岗位稳定、不同岗位分散。
    const poolText = '您好，看到{jobName}在招人\n\n老师好，想投{company}的{jobName}\n   \n您好，我的项目正好对口{jobName}  ';
    const poolList = api.greetingPoolParse(poolText);
    assert('模板池按行解析并忽略空行', poolList.length === 3, JSON.stringify(poolList));

    const poolJob = { jobKey: 'key_pool_1', company: '武汉星野科技', jobName: 'Java后端开发' };
    const pickA = api.greetingPoolPick(poolJob, poolText);
    const pickB = api.greetingPoolPick(poolJob, poolText);
    assert('同一岗位每次取到同一条模板', pickA === pickB && Boolean(pickA), `${pickA} vs ${pickB}`);
    assert('模板里的占位符被替换', pickA.includes('Java后端开发') && !pickA.includes('{jobName}'), pickA);

    const usedTemplates = new Set();
    for (let i = 0; i < 40; i += 1) {
      usedTemplates.add(api.greetingPoolPick({ jobKey: `key_pool_${i}`, company: `公司${i}`, jobName: `岗位${i}` }, poolText));
    }
    assert('不同岗位会分散到不同模板', usedTemplates.size >= 2, `${usedTemplates.size} 种`);

    assert('模板池为空时不顶替原有招呼语', api.greetingPoolPick(poolJob, '') === '', 'empty');

    // 40. 仅对方回复后发图：识别聊天区里的对方消息。
    stage.innerHTML = '<div class="chat-message"><div class="im-list"><div class="item-myself">您好</div></div></div>';
    assert('只有自己的消息时判为未回复', api.conversationHasFriendMessage() === false, String(api.conversationHasFriendMessage()));

    stage.innerHTML = '<div class="chat-message"><div class="im-list"><div class="item-myself">您好</div><div class="item-friend">在的，发下简历</div></div></div>';
    assert('对方回过消息后判为已回复', api.conversationHasFriendMessage() === true, String(api.conversationHasFriendMessage()));

    clearStage();
    assert('聊天区不存在时不误拦（返回 null）', api.conversationHasFriendMessage() === null, String(api.conversationHasFriendMessage()));

    // 41. 默认值：降到正常求职者的量级，且默认只在对方回复后发图。
    const riskDefaults = api.riskDefaults();
    assert('默认每日沟通上限 25', riskDefaults.dailyGreetLimit === 25, String(riskDefaults.dailyGreetLimit));
    assert('默认单次沟通上限 10', riskDefaults.sessionGreetLimit === 10, String(riskDefaults.sessionGreetLimit));
    assert('默认每日补发上限 25', riskDefaults.dailyImageLimit === 25, String(riskDefaults.dailyImageLimit));
    assert('默认单次补发上限 10', riskDefaults.sessionImageLimit === 10, String(riskDefaults.sessionImageLimit));
    assert('默认仅对方回复后发简历', riskDefaults.imageOnlyAfterReply === true, String(riskDefaults.imageOnlyAfterReply));

    // 42. 重复发图防线：上传一旦发起就不许撤销占位重试（一个会话 4 张图的根因）。
    assert('已发起上传时禁止撤销占位', api.shouldReleaseClaimAfterError({ uploaded: true }) === false, 'uploaded');
    assert('会话里已有图片时禁止撤销占位', api.shouldReleaseClaimAfterError({ hasImage: true }) === false, 'hasImage');
    assert('既没上传也没图才允许重试', api.shouldReleaseClaimAfterError({ uploaded: false, hasImage: false }) === true, 'retryable');
    assert('上传过且已有图仍禁止撤销', api.shouldReleaseClaimAfterError({ uploaded: true, hasImage: true }) === false, 'both');

    // 43. 图片确认窗口：下限 15 秒，避免弱网/大图被误判为发送失败。
    assert('确认窗口不低于 15 秒', api.imageConfirmTimeoutSeconds(5) === 15, String(api.imageConfirmTimeoutSeconds(5)));
    assert('确认窗口上限 30 秒', api.imageConfirmTimeoutSeconds(120) === 30, String(api.imageConfirmTimeoutSeconds(120)));
    assert('确认窗口保留用户更长设置', api.imageConfirmTimeoutSeconds(20) === 20, String(api.imageConfirmTimeoutSeconds(20)));
  } catch (error) {
    results.push({ name: '测试执行异常', ok: false, detail: error && error.stack || String(error) });
  }

  if (window.__dialogTestErrors && window.__dialogTestErrors.length) {
    results.push({ name: '页面脚本异常', ok: false, detail: window.__dialogTestErrors.join(' | ') });
  }

  const payload = btoa(encodeURIComponent(JSON.stringify(results)));
  document.title = `RESULT:${payload}`;
  const output = document.getElementById('test-output');
  if (output) output.textContent = JSON.stringify(results, null, 2);
})();
