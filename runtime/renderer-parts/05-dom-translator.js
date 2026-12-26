  const contextRings = createContextRingController(document, createContextRingView, createChineseTitleController, {...runtimeOptions, deferNativeScan: true});
  let statusFormatters = null;
  const texts = new Map();
  const attributes = new Map();
  const pendingRoots = new Set();
  const pendingTexts = new Set();
  const pendingAttributes = new Map();
  const nativeMenuHooks = [];
  let originalLang = document.documentElement ? document.documentElement.getAttribute('lang') : null;
  let langCaptured = Boolean(document.documentElement);
  let observerConnected = false;
  let allowedCache = null;
  let streamAllowedCache = new WeakMap();
  // The PDF SDK renders selectable document text and reader-authored comments
  // as ordinary DOM nodes. Keep those and marker IDs/names verbatim.
  const pdfContent = '.pdf-sdk-root :is([data-testid="pdf-text-layer"],.floating-comment-card,.scrollbar-markers-popover-title,.scrollbar-markers-popover-subtitle[title])';
  const contentEditable = '[contenteditable]:not([contenteditable="false"])';
  const outputExcluded = '[data-testid*="terminal-output"],[data-testid*="diff-content"],[data-testid*="file-content"]';
  const textExcluded = `script,style,noscript,pre,code,kbd,samp,svg,canvas,iframe,webview,input,textarea,${contentEditable},.monaco-editor,.xterm,.cm-editor,[data-ch-keep]`;
  const authored = '[role="article"],[data-testid="user-input-step"],[data-testid="turn-cards-container"],[data-testid="side-question-question"],[data-testid="side-question-answer"],[aria-label="User message"],[aria-label="Agent response"],.leading-relaxed.select-text';
  const named = '[data-testid="conversation-row-sidebar"],[data-testid="project-header"],[data-testid="breadcrumb-segment"],[data-testid="settings-nav-item-Account"],[data-testid="automation-name"],[data-testid="side-question-row"] .agy-hover-label,[data-testid="side-question-tab-header-name"]';
  // These strings belong to the application's progress/transition renderer.
  // Changing them after its width measurements makes the native animation flicker.
  // Its slots are empty-valued spans; named slots also belong to ordinary controls.
  const liveStatus = '[data-testid="agent-loading"],[data-testid="tool-group-collapsible"],.animate-shimmer-text:not([data-testid="idle-status-text"] .animate-shimmer-text),span[data-slot=""],[data-slot-in],[data-slot-out],span[class~="!text-clip"]';
  const hardExcluded = `${liveStatus},${pdfContent},${outputExcluded},script,style,svg,iframe,webview,pre,code,.monaco-editor,.xterm,.cm-editor,[data-ch-keep],[data-testid="project-header"],[data-testid="breadcrumb-segment"],[data-testid="settings-nav-item-Account"]`;
  const projectPlaceholders = new Set(['No Project','Select Project','Select Workspace','New Workspace']);
  const selectionActionLabel = 'button:is([data-testid="selection-quote-button"],[data-testid="selection-btw-button"]) > span:first-child';
  const sideQuestionPanelLabel = '[data-testid="side-question-question"] > span.shrink-0';
  const sidebarRowTime = '[data-testid="conversation-row-sidebar"] .agy-row-status > span[data-screenshot-volatile]';
  const toolPrefixSpan = 'div.flex.flex-row.items-center.gap-1.overflow-hidden.whitespace-nowrap.text-muted-foreground > span.text-muted-foreground:first-child';
  const toolContentSpan = 'div.flex.flex-row.items-center.gap-1.overflow-hidden.whitespace-nowrap.text-muted-foreground > span.text-muted-foreground:nth-child(2)';
  const toolPrefixVerbs = {
    Analyzing:'正在分析', Analyzed:'已分析', Found:'已找到', Finding:'正在查找',
    Killed:'已终止', Killing:'正在终止', Run:'运行', Running:'正在运行', Ran:'已运行',
    'Ran in the sandbox':'已在沙箱中运行', 'Running in the sandbox':'正在沙箱中运行', 'Timed out':'已超时',
    Executing:'正在执行', Executed:'已执行', Generating:'正在生成', Generated:'已生成',
    Scheduling:'正在计划', Scheduled:'已计划', Fired:'已触发',
    Rejected:'已拒绝', Canceled:'已取消', Cancelled:'已取消', Interrupted:'已中断',
    'Granted permission to':'已授权',
    'Failed to read':'无法读取', 'Failed to edit':'无法编辑', 'Failed to build':'无法构建',
    'Searching Moma for':'正在 Moma 中搜索', 'Searched Moma for':'已在 Moma 中搜索',
    Spawning:'正在启动', Spawned:'已启动', Switching:'正在切换', Switched:'已切换',
    Posting:'正在发布', Posted:'已发布', 'Subscribed to':'已订阅', 'Unsubscribed from':'已取消订阅',
    Checking:'正在检查', Checked:'已检查',
    Calling:'正在调用', Called:'已调用', 'Running workflow':'正在运行工作流', 'Ran workflow':'已运行工作流',
    Searching:'正在搜索', Searched:'已搜索', Reading:'正在读取', Read:'已读取',
    Editing:'正在编辑', Edited:'已编辑', Viewing:'正在查看', Viewed:'已查看',
    Listing:'正在列出', Listed:'已列出', Creating:'正在创建', Created:'已创建',
    Opening:'正在打开', Opened:'已打开', Writing:'正在写入', Written:'已写入', Wrote:'已写入',
    Deleting:'正在删除', Deleted:'已删除', Errored:'运行出错',
    Starting:'正在启动', Started:'已启动', Waiting:'等待中', Working:'处理中',
    Messaging:'正在发消息给', Messaged:'已发消息给', Thinking:'正在思考',
    Compacting:'正在压缩', Exploring:'正在查看', Explored:'已查看',
    Building:'正在构建', Built:'已构建', Testing:'正在测试', Tested:'已测试',
    Asking:'正在询问', Asked:'已询问', Scrolled:'已滚动',
    Fetching:'正在获取', Fetched:'已获取', Updating:'正在更新', Updated:'已更新',
    Installing:'正在安装', Installed:'已安装', Uninstalling:'正在卸载', Uninstalled:'已卸载',
    Enabling:'正在启用', Enabled:'已启用', Disabling:'正在禁用', Disabled:'已禁用',
    Adding:'正在添加', Added:'已添加', Removing:'正在移除', Removed:'已移除',
    Stopping:'正在停止', Stopped:'已停止', Pausing:'正在暂停', Paused:'已暂停',
    Retrying:'正在重试', Retried:'已重试', Invoking:'正在调用', Invoked:'已调用',
    Forking:'正在创建分支', Forked:'已创建分支', Importing:'正在导入', Imported:'已导入',
    Exporting:'正在导出', Exported:'已导出', Uploading:'正在上传', Uploaded:'已上传',
    Downloading:'正在下载', Downloaded:'已下载', Validating:'正在验证', Validated:'已验证',
    Verifying:'正在校验', Verified:'已校验', Inspecting:'正在检查', Inspected:'已检查',
    Clicking:'正在点击', Clicked:'已点击', Typing:'正在输入', Typed:'已输入',
    Navigating:'正在前往', Navigated:'已前往', Capturing:'正在捕获', Captured:'已捕获',
    Submitting:'正在提交', Submitted:'已提交', Evaluating:'正在执行', Evaluated:'已执行',
  };
  const generatedControl = '[data-testid="cleared-step-notice"],[data-testid="worked-for-collapsible"],[data-testid="thinking-collapsible-trigger"],[data-testid="step-plan-chip"],[data-testid="idle-status-text"],[data-testid="progress-updates-collapsible"],[data-testid="user-message-actions"] > span[data-screenshot-volatile],[data-testid="cascade-system-message-toolbar"] > span[data-screenshot-volatile],[data-testid="turn-cards-container"] .files-changed-header,[data-testid="side-question-answer"] > span.animate-pulse,[data-testid="side-question-answer"] button[aria-expanded]:is([aria-label="Thinking..."],[aria-label="Thought Process"],[aria-label^="Thought for "]) > span,[data-testid="side-question-followup-thinking"],[data-testid="side-question-waiting-status"] > span,'+sideQuestionPanelLabel+','+selectionActionLabel;
  const inputStatusVolatile = 'div.select-none > [data-screenshot-volatile]';
  const permissionScopeLabels = {once:'Allow once',session:'Allow for this session',always:'Always allow',decline:'Decline'};
  // The app also reads aria-label as an operation key (e.g. Cancel on blur).
  // Only translate accessible names on controls with an identified UI label.
  const attrs = ['aria-label', 'title', 'placeholder', 'data-placeholder', 'aria-placeholder', 'alt', 'data-tooltip'];
  const attrSelector = attrs.map(a => `[${a}]`).join(',');
  const protectedCandidates = `${generatedControl},${sidebarRowTime},${toolPrefixSpan},${toolContentSpan},button,${attrSelector},form,${inputStatusVolatile}`;
  const observation = {subtree:true, childList:true, characterData:true, attributes:true, attributeFilter:[...attrs,'data-context-window','data-cascade-id']};
  const parentMessageButton = el => {const button=el.closest('button,[role="button"]');const text=button?.textContent.trim();return Boolean(button && (/^Message from [\s\S]+$/.test(text) || text===strings['Message from Parent Agent']));};
  const inLiveStatus = node => (node?.nodeType===Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(liveStatus);

  function sourceText(node) {
    const record = texts.get(node);
    return record && node.data === record.translated ? record.original : node.data;
  }
  function isComputerUseControl(el) {
    const form = el.closest('form');
    const root = form ? form.parentElement : (el.tagName === 'P' ? el.parentElement : null);
    if (!root) return false;
    let prompt = null, hasScope = false;
    for (let child = root.firstChild; child; child = child.nextSibling) {
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      if (!prompt && child.tagName === 'P') prompt = child;
      if (!hasScope && child.tagName === 'FORM' && child.querySelector('select#scope')) hasScope = true;
      if (prompt && hasScope) break;
    }
    if (!prompt || !hasScope) return false;
    let text = '';
    for (let node = prompt.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE) text += sourceText(node);
    }
    return computerUseAppName(text.trim()) !== null;
  }
  function hasDirectVolatileChild(el) {
    for (let child = el.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.ELEMENT_NODE && child.hasAttribute('data-screenshot-volatile')) return true;
    }
    return false;
  }
  const textBlocked = `${liveStatus},${textExcluded},${pdfContent},${outputExcluded}`;
  const attrBlocked = `${liveStatus},${pdfContent},${outputExcluded},script,style,svg,iframe,webview,pre,code,.monaco-editor,.xterm,.cm-editor,[data-ch-keep],[data-testid="project-header"],[data-testid="breadcrumb-segment"],[data-testid="settings-nav-item-Account"]`;
  function hasSiblingForm(el) {
    const parent = el.parentElement;
    if (!parent) return false;
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'FORM') return true;
    }
    return false;
  }
  function isInputStatus(el) {
    for (let node = el.closest('div.select-none'); node; node = node.parentElement?.closest('div.select-none')) {
      if (node.tagName === 'DIV' && hasDirectVolatileChild(node)) {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === Node.TEXT_NODE && sourceText(child).trim() === 'Waiting for user input') return true;
        }
      }
    }
    return false;
  }
  function textAllowed(el) {
    if (!el) return false;
    if (el.closest(textBlocked)) { streamAllowedCache.set(el, false); return false; }
    if (el.matches(sidebarRowTime)) { streamAllowedCache.set(el, true); return true; }
    if (el.closest(named)) { streamAllowedCache.set(el, false); return false; }
    if (!el.closest(authored)) { streamAllowedCache.set(el, true); return true; }
    if (el.closest(generatedControl) || el.matches(toolPrefixSpan) || el.matches(toolContentSpan)) {
      streamAllowedCache.set(el, true);
      return true;
    }
    if (parentMessageButton(el) || isComputerUseControl(el) || isInputStatus(el)) return true;
    if (!el.closest('button,[role="button"],form,div.select-none') && (el.tagName !== 'P' || !hasSiblingForm(el))) {
      streamAllowedCache.set(el, false);
    }
    return false;
  }
  function isTextAllowed(el) {
    if (!el) return false;
    const persistent = streamAllowedCache.get(el);
    if (persistent !== undefined) return persistent;
    if (allowedCache) {
      const cached = allowedCache.get(el);
      if (cached !== undefined) return cached;
      const result = textAllowed(el);
      allowedCache.set(el, result);
      return result;
    }
    return textAllowed(el);
  }
  function attrAllowed(el, attr) {
    if (el.closest(attrBlocked)) return false;
    if (el.closest('[data-testid="conversation-row-sidebar"]') && el.tagName==='A') return false;
    if (el.closest(authored) && !el.matches('button,[role="button"]')) return false;
    if (el.closest(contentEditable) && attr !== 'data-placeholder' && attr !== 'aria-placeholder') return false;
    if (attr === 'aria-label') {
      const id = ariaControlId(el);
      return fixedAriaControls.has(id) || compoundAriaRules.has(id) || translationIndex.ariaControls.has(id) || Boolean(el.closest('.pdf-sdk-root'));
    }
    return true;
  }
  function computerUseAppName(text) {
    return /^Allow Computer Use to use ["“](.+)["”]\?$/.exec(text)?.[1] ?? null;
  }
  // These controls construct their accessible names from fixed interface text.
  // Other aria-label values can contain filenames, answers, or operation keys.
  const fixedAriaControls = new Set(`
    media-modal-video-center-toggle media-modal-video-hold-2x media-modal-zoom-controls pill-comment-edit
    scoped-fixed-copy
    artifact-card-url-split-button-caret artifact-card-split-button-caret
    browser-url-input browser-autocomplete-dropdown browser-history-delete-item preview-url-bar-open-new-tab
    mention-menu-searching-row selection-code-search-button url-security-close url-security-back
    webview-downloads-close builtin-browser-back builtin-browser-forward builtin-browser-reload
    webview-url-bar-draft-reopen webview-url-bar-draft-discard webview-url-bar-inspect-button webview-url-bar-screenshot
    webview-url-bar-open-external settings-error-messages-copy-button gcp-project-combobox-trigger setup-script-copy-button
    dynamic-oauth-copy-callback-uri
    browser-site-data-list voice-picker-close settings-upload-debug-bundle-button ssh-connect-host-input
    browser-site-data-chrome-list credential-dotenv-textarea dictation-languages-pills dictation-languages-toggle
    dictation-languages-popover banked-reset-success-banner-dismiss
    gemini-api-key-input gemini-api-key-visibility-toggle gemini-api-key-clear-button
    code-block-preview-toggle media-overflow-menu agent-embed-open-button comments-modal-close
    user-message-content ask-question-collapse-button ask-question-dismiss-button mcp-app-open-in-side-pane
    side-question-insert-to-main palette-delete-button onboarding-back lsp-peek-references-panel
    lsp-peek-references-close terminal-password-warning context-provider-hover-card-copy subagent-expand
    subagent-stop plugin-detail-footer csv-filter-input csv-filter-clear
    file-tree-filter-input file-tree-filter-clear file-diff-accordion-toggle rename-conversation-input
    group-name-input conversation-telemetry-switch conversation-kebab conversation-archive-button
    conversation-pin-button side-question-popout side-question-reply-input side-question-reply-send
    side-question-resize-handle side-question-tab-stop side-question-tab-delete side-question-tab-promote
    workspace-mismatch-menu jj-worktree-selector-trigger voice-mic-warning-dismiss
    voice-speed-panel voice-speed-slider voice-call-controls voice-call-end
    holiday-frost-dismiss-button
    send-button-loading send-button queued-messages-expand-button queued-messages-card
    live-docked marketplace-bundles-banner plugins-create-with-prompt add-mcp-button
    marketplace-footer plugins-tabs overview-panel-customize-trigger coordinator-icon-picker
    coordinator-name-input coordinator-goal-input coordinator-settings-name open-in-cider
    conversation-navigator permission-target-editor plugins-visibility-trigger project-location-toggle
    new-coordinator-button automations-status-dot new-tab-search-input voice-dock
    voice-dock-input voice-dock-send voice-dock-compose app-icon-new-conversation-button
    titlebar-more-actions toggle-overview-panel voice-start-button side-panel-new-tab-button
    sidebar-toggle sidebar-search-button toggle-maximize-pane toggle-aux-sidebar
    customize-sidebar-button customize-inbox-mode customize-archived-only customize-fold-working
    customize-auto-pin customize-filter-scheduled customize-filter-plugins remote-automation-chat-card
    titlebar-cloud-icon coordinator-name-input coordinator-goal-input new-coordinator-button conversation-resolve-button
    feed-details-expand marketplace-filter-button aux-pane-floating-composer app-logo-menu-trigger
    agent-remote-session-search-input agent-remote-session-search-clear agent-remote-session-search-prev
    agent-remote-session-search-next agent-remote-session-search-close session-copy-thread-link permissions-override-info-icon
    mobile-search-conversations mobile-toggle-aux-sidebar
    trigger-cel-tokens trigger-cel-functions cloud-trigger-detail-kebab sidecar-detail-close
    automation-untrusted-warning automation-error cloud-trigger-kebab new-sidecar-name
    new-sidecar-remove-trigger new-sidecar-steps cloud-trigger-renew-all-credentials instance-selector-set-up
    webview-url-bar-downloads conversations-palette-filter-trigger hover-card-status-item-copy model-selector-effort-info
    project-invites-close
  `.trim().split(/\s+/));
  const fixedAriaScopes = [
    ['.settings-modal-container, .settings-modal-container *', new Set([
      'Settings','Close','Interface Layout','Queue until after the current turn.','Send after the current tool call.',
      'Press Enter to send, Shift+Enter for a new line.','Press Cmd+Enter to send, Enter for a new line.',
      'Press Ctrl+Enter to send, Enter for a new line.','Device name','Show Remote Control QR code',
      'System','Light','Dark','Reset to preset','Background','Foreground','Accent','Search shortcuts',
      'Refresh quota and credits data'
    ])],
    [':is([data-testid="cascade-system-message-toolbar"], [data-testid="user-message-actions"]) button[data-tooltip-id]',
      new Set(['Copy','Copied','Good response','Bad response'])],
    ['.agy-composer-footer button[data-tooltip-id]', new Set(['Add context','Record voice memo','Stop recording'])],
    ['[data-testid="section-header"] button[data-tooltip-id]', new Set(['New Conversation'])],
    ['.agy-inset-shell button[data-tooltip-id]', new Set(['Go Back','Go Forward'])]
  ];
  // Only some parameters are themselves fixed UI labels. Other fields (file
  // names, commands, comments) go verbatim through the scoped dictionary.
  const compoundAriaRules = new Map([
    ['url-security-indicator', [/^([\s\S]+)\. View site information$/, m => `${interfaceLabel(m[1])}。查看网站信息`]],
    ['inline-keybinding-recorder', [/^Recording shortcut for ([\s\S]+)\. Press keys to bind, Enter to save, Escape to cancel\.$/, m => `正在录制“${interfaceLabel(m[1])}”的快捷键。按下要绑定的组合键，按 Enter 保存，按 Escape 取消。`]],
    ['hover-card-status-item-copy', [/^Copy ([\s\S]+)$/, m => `复制${interfaceLabel(m[1])}`]],
    ['skills-rules-filter', [/^Filter skills and rules: ([\s\S]+)$/, m => `筛选技能和规则：${interfaceLabel(m[1])}`]],
    ['voice-mic-warning-switch', [/^([\s\S]+)\. Switch mic$/, m => `${translate(m[1]) ?? m[1]}。切换麦克风`]],
    ['sidecar-new-button', [/^Add ([\s\S]+)$/, m => `添加${interfaceLabel(m[1])}`]],
    ['settings-app-version-caption', [/^Version [\w.+-]+$/, m => translate(m[0])]],
    ['comment-group-count', [/^\d+ comments?$/, m => translate(m[0])]],
    ['subagent-group-collapsible', [/^(Starting|Started) \d+ subagents$/, m => translate(m[0])]],
    ['shortcut-row', [/^(?:(Shortcut|Remove shortcut) (.+?) for (.+)|Add shortcut for (.+)|Reset (.+) to default)$/, m => {
      if (m[5]) return `将“${interfaceLabel(m[5])}”的快捷键重置为默认值`;
      if (m[4]) return `为“${interfaceLabel(m[4])}”添加快捷键`;
      return m[1] === 'Shortcut' ? `“${interfaceLabel(m[3])}”的快捷键：${m[2]}` : `移除“${interfaceLabel(m[3])}”的快捷键 ${m[2]}`;
    }]],
    ['model-selector-trigger', [/^Select model, current: /, (_, value) => translate(value)]],
    ['project-selector-trigger', [/^Select project, current: /, (_, value) => translate(value)]],
    ['permissions-selector-trigger', [/^Agent permissions preset(?: selector, current)?: ([^,]+)(?:, ([\s\S]+))?$/, m =>
      `智能体权限预设：${interfaceLabel(m[1])}${m[2] ? '，' + interfaceLabel(m[2]) : ''}`]],
    ['aux-pane-floating-composer-status', [/^([\s\S]+) — restore split view$/, m =>
      `${translate(m[1]) ?? interfaceLabel(m[1])} — 恢复分屏视图`]],
    ['automation-run-now', [/^Run ([\s\S]+) now$/, m => `立即运行 ${m[1]}`]],
    ['cloud-trigger-run-now', [/^Run ([\s\S]+) now$/, m => `立即运行 ${m[1]}`]],
  ]);

  function ariaControlId(el) {
    const id = el.getAttribute('data-testid') || '';
    for (const prefix of ['voice-picker-dot','trigger-remove-filter','resource-connect']) {
      if (id.startsWith(prefix + '-')) return prefix;
    }
    if (id) return id;
    if (el.matches('[data-testid^="shortcut-row-"] button')) return 'shortcut-row';
    const label = el.getAttribute('aria-label');
    return fixedAriaScopes.some(([selector,labels]) => labels.has(label) && el.matches(selector))
      ? 'scoped-fixed-copy' : '';
  }
  function translateControlAria(id, value) {
    if (fixedAriaControls.has(id)) {
      const fixed = strings['aria-label:' + value] ?? strings[value];
      if (typeof fixed === 'string' && fixed !== value) return fixed;
    }
    const rule = compoundAriaRules.get(id);
    const match = rule?.[0].exec(value);
    return match ? rule[1](match, value) : desktopTemplate(value, 'aria:' + id + ':');
  }
  function normalizeTranslationKey(value) {
    return value.trim().replace(/\s+/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  }
  var marketplaceRequested = false;
  function requestMarketplaceIfNeeded() {
    if (translationIndex?.hasMarketplace || marketplaceRequested) return;
    const req = globalThis.__aghRequestMarketplace;
    if (typeof req !== 'function') return;
    marketplaceRequested = true;
    try { req(''); } catch { marketplaceRequested = false; }
  }
  // Compile the desktop display templates when the dictionary changes. Match the
  // original whitespace and interpolate in a single pass so names stay verbatim.
  function setStrings(next) {
    strings = next.strings || next;
    const exact = new Map(), templates = new Map(), ariaControls = new Set();
    let hasMarketplace = false;
    const escape = part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixedKeyPattern = /^[a-z0-9_-]+:/;
    const nonPlainAsciiPattern = /[^\x20-\x7e]/;
    for (const [key, text] of Object.entries(strings)) {
      if (!hasMarketplace && key.startsWith('marketplace:')) hasMarketplace = true;
      const pdf = key.startsWith('pdf-template:');
      const aria = key.startsWith('aria-template:') ? /^aria-template:([\w,-]+):/.exec(key) : null;
      if (!pdf && !aria && !key.startsWith('desktop-template:')) {
        if (!prefixedKeyPattern.test(key) &&
            (nonPlainAsciiPattern.test(key) || key.startsWith(' ') || key.endsWith(' ') || key.includes('  '))) {
          const norm = normalizeTranslationKey(key);
          if (norm !== key) exact.set(norm, text);
        }
        continue;
      }
      if (typeof text !== 'string') continue;
      const source = key.slice(aria ? aria[0].length : key.indexOf(':') + 1);
      const parts = source.split(/(\{[a-z]+\})/g);
      if (parts.length === 1) continue;
      const fields = new Set();
      const pattern = parts.map((part, index) => {
        if (index % 2 === 0) return escape(part);
        const name = part.slice(1, -1);
        if (fields.has(name)) return '\\k<' + name + '>';
        fields.add(name);
        const value = ['port', 'count', 'remaining', 'total', 'attempt', 'page'].includes(name) ? '\\d+'
          : name === 'size' ? '\\d+(?:\\.\\d+)?' : '[\\s\\S]+?';
        return '(?<' + name + '>' + value + ')';
      }).join('');
      const lead = /^[A-Za-z]+\b/.exec(parts[0])?.[0] || '';
      let hint = '';
      if (!lead) {
        for (let i = 0; i < parts.length; i += 2) {
          if (parts[i].length > hint.length) hint = parts[i];
        }
      }
      const rule = {pattern:new RegExp('^' + pattern + '$'), text, hint};
      const scopes = aria ? aria[1].split(',').map(id => {
        ariaControls.add(id);
        return 'aria:' + id + ':';
      }) : [pdf ? 'pdf:' : ''];
      for (const scope of scopes) {
        const prefix = scope + lead;
        if (!templates.has(prefix)) templates.set(prefix, []);
        templates.get(prefix).push(rule);
      }
    }
    if (!hasMarketplace) marketplaceRequested = false;
    translationIndex = {exact, templates, ariaControls, negativeCache: new Set(), hasMarketplace};
  }
  function lookupExact(value) {
    if (typeof value === 'string' && value.startsWith('marketplace:')) requestMarketplaceIfNeeded();
    if (Object.prototype.hasOwnProperty.call(strings, value)) return strings[value];
    const norm = normalizeTranslationKey(value);
    if (norm !== value && Object.prototype.hasOwnProperty.call(strings, norm)) return strings[norm];
    return translationIndex.exact.get(norm);
  }
  function desktopTemplate(value, scope = '') {
    const first = /^[A-Za-z]+\b/.exec(value)?.[0];
    for (const prefix of first ? [first, ''] : ['']) {
      for (const rule of translationIndex.templates.get(scope + prefix) ?? []) {
        if (rule.hint && !value.includes(rule.hint)) continue;
        const match = rule.pattern.exec(value);
        if (match) return rule.text.replace(/\{([a-z]+)\}/g, (token, name) => match.groups[name] ?? token);
      }
    }
    return null;
  }
  function duration(value) {
    return value.replace(/\b(\d+)\s*(days?|hours?|minutes?|seconds?|d|h|m|s)\b/g, (_,n,unit) => `${n}${({d:'天',day:'天',days:'天',h:'小时',hour:'小时',hours:'小时',m:'分钟',minute:'分钟',minutes:'分钟',s:'秒',second:'秒',seconds:'秒'})[unit]}`).replace(/,\s*and\s+|,\s*|\s+and\s+/g,' ');
  }
  function localizeUpdatedTime(value) {
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'just now' || lower === 'now') return '刚刚';
    if (lower === 'today') return '今天';
    if (lower === 'yesterday') return '昨天';
    if (lower === 'tomorrow') return '明天';
    const singleAgo = /^(?:a|an)\s+(second|minute|hour|day|week|month|year)\s+ago$/i.exec(trimmed);
    if (singleAgo) return `1 ${({second:'秒',minute:'分钟',hour:'小时',day:'天',week:'周',month:'个月',year:'年'})[singleAgo[1].toLowerCase()]}前`;
    const monthYearAgo = /^(\d+)\s*(mo|months?|y|yrs?|years?)\s+ago$/i.exec(trimmed);
    if (monthYearAgo) return `${monthYearAgo[1]} ${/^m/i.test(monthYearAgo[2]) ? '个月' : '年'}前`;
    const relAgo = /^((?:\d+\s*(?:weeks?|days?|hours?|minutes?|seconds?|w|d|h|m|s)(?:,?\s+(?:and\s+)?|\s+)?)+)\s+ago$/i.exec(trimmed);
    if (relAgo) {
      const units = {w:'周',week:'周',weeks:'周',d:'天',day:'天',days:'天',h:'小时',hour:'小时',hours:'小时',m:'分钟',minute:'分钟',minutes:'分钟',s:'秒',second:'秒',seconds:'秒'};
      const body = relAgo[1].trim()
        .replace(/\b(\d+)\s*(weeks?|days?|hours?|minutes?|seconds?|w|d|h|m|s)\b/gi, (_,n,u) => `${n} ${units[u.toLowerCase()]}`)
        .replace(/,\s*and\s+|,\s*|\s+and\s+/gi, ' ');
      return `${body}前`;
    }
    const dayTime = /^(today|yesterday|tomorrow)(?:,?\s+(?:at\s+)?)(\d{1,2}:\d{2}(?:\s*[AP]M)?)$/i.exec(trimmed);
    if (dayTime) return `${({today:'今天',yesterday:'昨天',tomorrow:'明天'})[dayTime[1].toLowerCase()]} ${dayTime[2]}`;
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const enDate = /^([A-Z][a-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?(?:\s+(?:at\s+)?(\d{1,2}:\d{2}(?:\s*[AP]M)?))?$/.exec(trimmed);
    if (enDate) {
      const month = months.findIndex(name => name === enDate[1] || name.slice(0,3) === enDate[1]);
      if (month !== -1) return `${enDate[3] ? `${enDate[3]} 年 ` : ''}${month + 1} 月 ${enDate[2]} 日${enDate[4] ? ` ${enDate[4]}` : ''}`;
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/.test(trimmed)) return trimmed;
    if (/^\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?$/i.test(trimmed)) return trimmed;
    return null;
  }
  function interfaceLabel(value) {
    return lookupExact(value) || value;
  }
  function contextSegmentLabel(value) {
    let match = /^System Prompt: ([\s\S]+)$/.exec(value);
    if (match) return `系统提示词：${match[1].replace(/^Section #(\d+)$/, '分区 #$1')}`;
    match = /^Tool Definition: ([\s\S]+)$/.exec(value);
    if (match) return `工具定义：${match[1] === 'unknown' ? '未知' : match[1]}`;
    match = /^Step #(\d+)(?:: ([\s\S]+))? \(([^\n]+)\)$/.exec(value);
    if (match) return `步骤 #${match[1]}${match[2] === undefined ? '' : `：${match[2]}`}（${interfaceLabel(match[3])}）`;
    return interfaceLabel(value);
  }
  function pdfLabel(value) {
    const match = /^([\s\S]+) annotation on page (\d+)$/.exec(value);
    if (match) return `第 ${match[2]} 页的${strings['pdf-annotation:' + match[1]] ?? match[1]}批注`;
    return strings['pdf:' + value] ?? desktopTemplate(value, 'pdf:');
  }
  const dynamicRules = [
        [/^(Unfold|Fold) lines (\d+)-(\d+)$/, m => `${m[1] === 'Unfold' ? '展开' : '折叠'}第 ${m[2]}–${m[3]} 行`],
        [/^Proceed with implementation plan and (\d+) comments?$/, m => `按实施计划和 ${m[1]} 条批注继续执行`],
        [/^Couldn't load apps: ([\s\S]+)$/, m => `无法加载应用：${m[1]}`],
        [/^Couldn't disconnect ([\s\S]+)$/, m => `无法断开连接：${m[1]}`],
        [/^Move to Group: ([\s\S]+)$/, m => `移至分组：${m[1]}`],
        [/^Forked from ([\s\S]+)$/, m => `分支来源：${m[1]}`],
        [/^Failed to save (settings|project branch|VCS preference): ([\s\S]+)$/, m => `${({settings:'保存设置','project branch':'保存项目分支','VCS preference':'保存版本控制偏好'})[m[1]]}失败：${m[2]}`],
        [/^Error updating agent: ([\s\S]+)$/, m => `更新智能体时出错：${m[1]}`],
        [/^Could not open folder: ([\s\S]+)$/, m => `无法打开文件夹：${m[1]}`],
        [/^\+(\d+) attachments$/, m => `另有 ${m[1]} 个附件`],
        [/^Further action is required to use ([\s\S]+)$/, m => `还需完成验证才能使用 ${m[1]}`],
        [/^No apps found for "([\s\S]*)"\.$/, m => `未找到与“${m[1]}”匹配的应用。`],
        [/^Step at index (\d+) not found$/, m => `未找到索引为 ${m[1]} 的步骤`],
        [/^Failed to load (trajectory|skills|instances): ([\s\S]+)$/, m => `加载${({trajectory:'执行轨迹',skills:'技能',instances:'设备实例'})[m[1]]}失败：${m[2]}`],
        [/^(Failed to update agent|Failed to remove agent|Failed to remove plugin|Failed to toggle plugin|Failed to setup chat|Failed to save project Google3 configuration|Failed to unarchive project|Failed to select workspace): ([\s\S]+)$/, m => `${({
          'Failed to update agent':'更新智能体失败','Failed to remove agent':'移除智能体失败',
          'Failed to remove plugin':'移除插件失败','Failed to toggle plugin':'切换插件状态失败',
          'Failed to setup chat':'配置聊天失败','Failed to save project Google3 configuration':'保存项目 Google3 配置失败',
          'Failed to unarchive project':'取消归档项目失败','Failed to select workspace':'选择工作区失败'
        })[m[1]]}：${m[2]}`],
        [/^Could not attach folder ("[\s\S]+": [\s\S]+)$/, m => `无法将文件夹添加为附件：${m[1]}`],
        [/^(?:Couldn't|Failed to) (pin|unpin|archive|restore|mark as unread|move) conversation$/, m => ({pin:'置顶对话失败',unpin:'取消置顶对话失败',archive:'归档对话失败',restore:'恢复对话失败','mark as unread':'将对话标为未读失败',move:'移动对话失败'})[m[1]]],
        [/^A file already exists at ([\s\S]+)\.$/, m => `${m[1]} 已存在同名文件。`],
        [/^The folder “([\s\S]+)” does not exist\. Would you like to create it\?$/, m => `文件夹“${m[1]}”不存在。要创建吗？`],
        [/^“([\s\S]+)” isn’t a valid folder name\.$/, m => `“${m[1]}”不是有效的文件夹名称。`],
        [/^The certificate was rejected \(([\s\S]+)\)\.$/, m => `证书被拒绝（${m[1]}）。`],
        [/^Check if there is a typo in ([\s\S]+), or open the page in your external browser\.$/, m => `检查 ${m[1] === 'the address' ? '地址' : m[1]} 是否有拼写错误，或在外部浏览器中打开此页面。`],
        [/^([\s\S]+)’s server IP address could not be found\.$/, m => `找不到 ${m[1] === 'This site' ? '此网站' : m[1]} 的服务器 IP 地址。`],
        [/^([\s\S]+) refused to connect\.$/, m => `${m[1] === 'This site' ? '此网站' : m[1]} 拒绝连接。`],
        [/^([\s\S]+) took too long to respond\.$/, m => `${m[1] === 'This site' ? '此网站' : m[1]} 响应超时。`],
        [/^Sign in from the ([\s\S]+) panel\.$/, m => `请在 ${m[1]} 面板中登录。`],
        [/^File exceeds the 20MB display limit \(([\d.]+)MB\)\.$/, m => `文件超过 20MB 显示上限（${m[1]}MB）。`],
        [/^Recording exceeds 15MB limit \(([\d.]+)MB\)$/, m => `录音超过 15MB 上限（${m[1]}MB）`],
        [/^Could not read ([\s\S]+)\.$/, m => `无法读取 ${m[1]}。`],
        [/^(\d+) Comments?$/, m => `${m[1]} 条评论`],
        [/^HTTP ERROR (\d+)$/, m => `HTTP 错误 ${m[1]}`],
        [/^([\s\S]+?)\n\nFor ([\s\S]+), this setting is disabled\. This means ([\s\S]+) does not collect any of your prompts, content, or model responses, but will still collect general usage patterns \(e\.g\., feature adoption, active user counts\)\.$/, m => `${interfaceLabel(m[1])}\n\n对于 ${m[2].replace(/ accounts$/, ' 账号').replace(/^your plan$/, '你的套餐')}，此设置已禁用。这表示 ${m[3]} 不会收集你的提示词、内容或模型回答，但仍会收集功能使用情况、活跃用户数等一般使用模式。`],
        [/^For ([\s\S]+), this setting is disabled\.$/, m => `对于 ${m[1].replace(/ accounts$/, ' 账号').replace(/^your plan$/, '你的套餐')}，此设置已禁用。`],
        [/^For ([\s\S]+), telemetry is force disabled\.$/, m => `对于 ${m[1].replace(/ accounts$/, ' 账号').replace(/^your plan$/, '你的套餐')}，遥测已被强制禁用。`],
        [/^gates ([\s\S]+?) \+(\d+) more$/, m => `控制功能：${m[1]}，另有 ${m[2]} 项`],
        [/^gates ([\s\S]+)$/, m => `控制功能：${m[1]}`],
        [/^Shared with: ([\s\S]+)$/, m => `共用此额度：${m[1]}`],
        [/^Conflicts with "([\s\S]+)" \(press Enter to replace\)$/, m => `与“${m[1]}”冲突（按 Enter 替换）`],
        [/^Conflict: also assigned to ([\s\S]+)$/, m => `快捷键冲突：已分配给 ${m[1]}`],
        [/^Failed to write MCP config: ([\s\S]+)$/, m => `写入 MCP 配置失败：${m[1]}`],
        [/^Error (disconnecting|deleting|restarting|toggling) MCP server: ([\s\S]+)$/, m => m[1] === 'toggling' ? `更改 MCP 服务器启用状态失败：${m[2]}` : `${({disconnecting:'断开',deleting:'删除',restarting:'重启'})[m[1]]} MCP 服务器失败：${m[2]}`],
        [/^MCP server "([\s\S]+)" does not have a (remote|supported) configuration\.$/, m => `MCP 服务器“${m[1]}”${m[2] === 'remote' ? '没有远程配置' : '的配置不受支持'}。`],
        [/^No installation command found for MCP server "([\s\S]+)"\.$/, m => `未找到 MCP 服务器“${m[1]}”的安装命令。`],
        [/^MCP server "([\s\S]+)" does not have any installation commands\.$/, m => `MCP 服务器“${m[1]}”没有安装命令。`],
        [/^MCP server "([\s\S]+)" not found in the store\.$/, m => `未在商店中找到 MCP 服务器“${m[1]}”。`],
        [/^Server "([\s\S]+)" not found in config$/, m => `未在配置中找到服务器“${m[1]}”`],
        [/^Failed to save configuration: ([\s\S]+)$/, m => `保存配置失败：${m[1]}`],
        [/^Please fill in all required fields: ([\s\S]+)$/, m => `请填写所有必填项：${m[1]}`],
        [/^A project's private resources must all belong to one owner \(([\s\S]+)\)\.$/, m => `项目的全部私有资源必须属于同一个所有者（${m[1]}）。`],
        [/^Amended commit on ([\s\S]+)\.$/, m => `已修改 ${m[1]} 上的提交。`],
        [/^Can[’']t create this path — “([\s\S]+)” is a file, not a folder\.$/, m => `无法创建此路径：“${m[1]}”是文件，不是文件夹。`],
        [/^Failed to create (project|workspace): ([\s\S]+)$/, m => `创建${m[1] === 'project' ? '项目' : '工作区'}失败：${m[2]}`],
        [/^Comment \(([^\r\n]+)\)$/, m => `评论（${m[1]}）`],
        [/^(Enabled|Started|Failed to start) "([\s\S]+)"\.$/, m => m[1] === 'Failed to start' ? `无法启动“${m[2]}”。` : `${m[1] === 'Enabled' ? '已启用' : '已启动'}“${m[2]}”。`],
        [/^Marked (\d+) conversations? as read$/, m => `已将 ${m[1]} 个对话标为已读`],
        [/^Error restarting ([\s\S]+)$/, m => `重启出错：${m[1]}`],
        [/^Unable to search @([^\r\n]+)$/, m => `无法搜索 @${m[1]}`],
        [/^(\d+) tasks? running$/, m => `${m[1]} 个任务运行中`],
        [/^(\d+) active modes?$/, m => `${m[1]} 个已启用模式`],
        [/^Can't access "([\s\S]+)"\. macOS privacy settings are blocking Antigravity from this location\. Allow Antigravity in System Settings > Privacy & Security > Files and Folders \(or Full Disk Access\)\.$/, m => `无法访问“${m[1]}”。macOS 隐私设置阻止了 Antigravity 访问此位置。请在“系统设置 > 隐私与安全性 > 文件与文件夹”（或“完全磁盘访问权限”）中允许 Antigravity 访问。`],
        [/^Couldn't (add|remove) (\d+) plugins? from ([\s\S]+)\.$/, m => `从 ${m[3]} ${m[1] === 'add' ? '添加' : '移除'} ${m[2]} 个插件失败。`],
        [/^Search for "([\s\S]+)" in the Marketplace$/, m => `在插件市场搜索“${m[1]}”`],
        [/^See (more|less) in ([\s\S]+)$/, m => m[1] === 'more' ? `在 ${m[2]} 中查看更多` : `在 ${m[2]} 中收起`],
        [/^(\d+) matching bundles?$/, m => `${m[1]} 个匹配的插件包`],
        [/^Credentials expire in ([\s\S]+)\. Refresh credentials to keep this automation running$/, m => `凭据将在 ${duration(m[1])} 后过期。请刷新凭据，以保持此自动化正常运行`],
        [/^Managed by the ([\s\S]+) (automation|plugin)$/, m => `由${m[2] === 'automation' ? '自动化' : '插件'} ${m[1]} 管理`],
        [/^Search failed: ([\s\S]+)$/, m => `搜索失败：${m[1]}`],
        [/^Failed to scan skills config file: ([\s\S]+)$/, m => `扫描技能配置文件失败：${m[1]}`],
        [/^GitHub token validation failed \(status (\d+)\)\.$/, m => `GitHub 令牌校验失败（状态码 ${m[1]}）。`],
        [/^Push (\d+) commits? to ([\s\S]+)$/, m => `向 ${m[2]} 推送 ${m[1]} 个提交`],
        [/^Publish ([\s\S]+) to origin$/, m => `将 ${m[1]} 发布到 origin`],
        [/^Pushed (\d+) commits? to ([\s\S]+)\.$/, m => `已向 ${m[2]} 推送 ${m[1]} 个提交。`],
        [/^Pushed to ([\s\S]+)\.$/, m => `已推送到 ${m[1]}。`],
        [/^Published ([\s\S]+) to origin\.$/, m => `已将 ${m[1]} 发布到 origin。`],
        [/^Committed to ([\s\S]+)\.$/, m => `已提交到 ${m[1]}。`],
        [/^All changes since ([\s\S]+)$/, m => `相对于 ${m[1]} 的全部改动`],
        [/^Agents created by this (automation|scheduled task) run in a dedicated (project|workspace) with its own permissions\. You can change the permissions in the \2 settings page\.$/, m => `由此${m[1] === 'automation' ? '自动化' : '定时任务'}创建的智能体会在专用${m[2] === 'project' ? '项目' : '工作区'}中运行，并使用独立权限。你可以在${m[2] === 'project' ? '项目' : '工作区'}设置页修改权限。`],
        [/^Worked for (\d[\d\w .]*)$/, m => `耗时 ${duration(m[1])}`],
        [/^(?:Worked for (\d[\d\w .]*) · )?(\d+) updates?$/, m => `${m[1] ? `耗时 ${duration(m[1])} · ` : ''}${m[2]} 条更新`],
        [/^(\d+)\/(\d+) steps(?: · (\d+) failed)?(?: · (\d+) skipped)?$/, m => [
          `已完成 ${m[1]}/${m[2]} 步`,
          m[3] ? `${m[3]} 步失败` : '',
          m[4] ? `已跳过 ${m[4]} 步` : '',
        ].filter(Boolean).join(' · ')],
        [/^(\d+) failed(?: · (\d+) skipped)?$/, m => `${m[1]} 项失败${m[2] ? ` · 已跳过 ${m[2]} 项` : ''}`],
        [/^(\d+) skipped$/, m => `已跳过 ${m[1]} 项`],
        [/^Preparing tool calls \((\d+)\)$/, m => `正在准备工具调用（${m[1]}）`],
        [/^(\d+) (subagents\/tasks|subagents?|tasks?) running(?:, (\d+) blocked)?$/, m => `${m[1]} 个${({subagent:'子智能体',subagents:'子智能体',task:'任务',tasks:'任务','subagents/tasks':'子智能体/任务'})[m[2]]}运行中${m[3] ? `，${m[3]} 项已阻塞` : ''}`],
        [/^(\d+) subagents? blocked$/, m => `${m[1]} 个子智能体已阻塞`],
        [/^Waiting for (\d+) timers$/, m => `正在等待 ${m[1]} 个倒计时`],
        [/^Waiting for timer$/, () => '正在等待倒计时'],
        [/^Waiting for ([\d.]+)([smhd]) timer$/, m => `正在等待 ${m[1]} ${({s:'秒',m:'分钟',h:'小时',d:'天'})[m[2].toLowerCase()]}倒计时`],
        [/^Exited with code (\d+)\.?$/, m => `已退出，退出码为 ${m[1]}`],
        [/^Message from ([\s\S]+)$/, m => `来自 ${m[1] === 'Parent Agent' ? '主智能体' : m[1]} 的消息`],
        [/^正在思考（(\d+)\s*秒）(…)?$/, m => `正在思考 ${m[1]} 秒${m[2] ?? ''}`],
        [/^正在使用浏览器 · 正在思考（(\d+)\s*秒）(…)?$/, m => `正在使用浏览器 · 正在思考 ${m[1]} 秒${m[2] ?? ''}`],
        [/^Thought for (\d[\d\w .]*)$/, m => `已思考 ${duration(m[1])}`],
        [/^(\d+) files? changed$/, m => `${m[1]} 个文件已更改`],
        [/^(\d+) Side Questions?$/, m => `${m[1]} 个临时问题`],
        [/^View (\d+) side questions?$/, m => `查看 ${m[1]} 个临时问题`],
        [/^(\d+)(mo|y) ago$/, m => `${m[1]}${m[2]==='mo'?'个月':'年'}前`],
        [/^(\d+\s*(?:days?|hours?|minutes?|seconds?|d|h|m|s)) ago$/, m => `${duration(m[1])}前`],
        [/^Select model, current: (.+)$/, m => `选择模型，当前：${m[1]}`],
        [/^Send feedback as (.+)$/, m => `${interfaceLabel('Send feedback as')}${m[1]}`],
        [/^Select project, current: (.+)$/, m => `选择项目，当前：${projectPlaceholders.has(m[1])?(strings[m[1]]||m[1]):m[1]}`],
        [/^Agent permissions preset selector, current: (.+)$/, m => `选择智能体权限预设，当前：${interfaceLabel(m[1])}`],
        [/^(.+?) Sends immediately$/, m => `${m[1]} 立即发送`],
        [/^(.+?) Queues after the turn$/, m => `${m[1]} 排队，当前轮次结束后发送`],
        [/^(.+?) On empty prompt, sends next in queue$/, m => `${m[1]} 输入框为空时，发送下一条排队消息`],
        [/^Send Message (⏎|Enter)$/, m => `${interfaceLabel('Send Message')} ${m[1]}`],
        [/^(\d+) active conversations?$/, m => `${m[1]} 个进行中对话`],
        [/^(\d+) archived conversations?$/, m => `${m[1]} 个已归档对话`],
        [/^(\d+) active conversations? and (\d+) archived conversations?$/, m => `${m[1]} 个进行中对话和 ${m[2]} 个已归档对话`],
        [/^(.+) is now available to paid Pro plan subscribers\.$/, m => `${m[1]} 现已向付费 Pro 套餐订阅者开放。`],
        [/^Cancel \((.+)\)$/, m => `取消（${m[1]}）`],
        [/^You have used some of your weekly limit, it will fully refresh in (.+)\.$/, m => `本周额度已使用一部分，将在 ${duration(m[1])}后全部恢复。`],
        [/^You have used some of your 5-hour limit, it will fully refresh in (.+)\.$/, m => `5 小时额度已使用一部分，将在 ${duration(m[1])}后全部恢复。`],
        [/^Open ([\s\S]+) skill$/, m => `打开 ${m[1]} 技能`],
        [/^Source (\d+)$/, m => `来源 ${m[1]}`],
        [/^(\d+) comments?$/, m => `${m[1]} 条评论`],
        [/^(\d+) seconds?$/, m => `${m[1]} 秒`],
        [/^Select model with ([\s\S]+)$/, m => `按 ${m[1]} 选择模型`],
        [/^Set up ([\s\S]+)$/, m => `配置 ${m[1]}`],
        [/^Review permissions for ([\s\S]+)$/, m => `查看 ${m[1]} 的权限`],
        [/^On top of those defaults, ([\s\S]+) requests the access below\.$/, m => `在默认权限之外，${m[1]} 还请求以下访问权限。`],
        [/^Install folder "([\s\S]+)" is already in use$/, m => `安装文件夹“${m[1]}”已被占用`],
        [/^Configure ([\s\S]+)$/, m => `配置 ${m[1]}`],
        [/^The ([\s\S]+) MCP server requires configuration parameters before it can be started\.$/, m => `启动 ${m[1]} MCP 服务器前需要设置配置参数。`],
        [/^(Restarted|Deleted) "([\s\S]+)"\.$/, m => `已${m[1] === 'Restarted' ? '重启' : '删除'}“${m[2]}”。`],
        [/^Failed to (update|save|delete) "([\s\S]+)"$/, m => `${({update:'更新',save:'保存',delete:'删除'})[m[1]]}“${m[2]}”失败`],
        [/^No MCP servers found for "([\s\S]*)"$/, m => `未找到与“${m[1]}”匹配的 MCP 服务器`],
        [/^No plugins found for "([\s\S]*)"\.$/, m => `未找到与“${m[1]}”匹配的插件。`],
        [/^(\d+) tools? (enabled|disabled|excluded)$/, m => `已${({enabled:'启用',disabled:'禁用',excluded:'排除'})[m[2]]} ${m[1]} 个工具`],
        [/^(\d+) tools?$/, m => `${m[1]} 个工具`],
        [/^See (\d+) more$/, m => `再查看 ${m[1]} 项`],
        [/^See all \((\d+)\)$/, m => `查看全部（${m[1]}）`],
        [/^\+(\d+) more \(Show all\)$/, m => `另有 ${m[1]} 项（显示全部）`],
        [/^(\d+) accounts?$/, m => `${m[1]} 个账号`],
        [/^Add all · (\d+)$/, m => `全部添加 · ${m[1]}`],
        [/^(Add|Send all) \((\d+)\)$/, m => `${m[1] === 'Add' ? '添加' : '全部发送'}（${m[2]}）`],
        [/^Show (\d+) breakdowns?$/, m => `显示 ${m[1]} 项明细`],
        [/^Rule (\d+)$/, m => `规则 ${m[1]}`],
        [/^Open conversation ([\s\S]+)$/, m => `打开对话 ${m[1]}`],
        [/^Open the ([\s\S]+) plugin$/, m => `打开 ${m[1]} 插件`],
        [/^User uploaded media (\d+)$/, m => `用户上传的媒体 ${m[1]}`],
        [/^Artifact image ([\s\S]+)$/, m => `交付物图片 ${m[1]}`],
        [/^Agent needs permission to act on ([\s\S]+)$/, m => `智能体需要获得在 ${m[1]} 上操作的权限`],
        [/^Agent needs permission to execute JavaScript on ([\s\S]+)$/, m => `智能体需要获得在 ${m[1]} 上执行 JavaScript 的权限`],
        [/^Allow ((?:[\w-]+\.)+[\w-]+|localhost|\[[0-9a-fA-F:]+\])$/, m => `允许 ${m[1]}`],
        [/^Cancel questionnaire and stop the agent \(([^\n]+)\)$/, m => `取消问卷并停止智能体（${m[1]}）`],
        [/^Skip \(esc\), Skip All \(([^\n]+)\)$/, m => `跳过（esc），全部跳过（${m[1]}）`],
        [/^Permission: ([\s\S]+)$/, m => `权限：${m[1]}`],
        [/^([\s\S]+) \(disabled by admin\)$/, m => `${interfaceLabel(m[1])}（管理员已禁用）`],
        [/^([\s\S]+) \(Experimental\)$/, m => `${interfaceLabel(m[1])}（实验性）`],
        [/^Reset (\d+) overrides?$/, m => `重置 ${m[1]} 项覆盖设置`],
        [/^Available AI [Cc]redits: ([\d,.]+)$/, m => `可用 AI 点数：${m[1]}`],
        [/^Failed to (delete (?:project|workspace)|save project(?: settings| permissions)?): ([\s\S]+)$/, m => `${({
          'delete project':'删除项目','delete workspace':'删除工作区','save project':'保存项目',
          'save project settings':'保存项目设置','save project permissions':'保存项目权限'
        })[m[1]]}失败：${m[2]}`],
        [/^There was an error determining the code changes that this undo action will make: ([\s\S]+)$/, m => `无法确定此次撤销会产生哪些代码更改：${m[1]}`],
        [/^Are you sure you want to delete the hook "([\s\S]+)"\?$/, m => `确定要删除钩子“${m[1]}”吗？`],
        [/^Cannot add folder: "([\s\S]+)" is not a valid folder location\.$/, m => `无法添加文件夹：“${m[1]}”不是有效的文件夹位置。`],
        [/^Failed to resolve folder: ([\s\S]+) \(([\s\S]+)\)$/, m => `解析文件夹失败：${m[1]}（${m[2]}）`],
        [/^You have (\d+) conversations in progress\. Updating will interrupt them, and they will automatically resume once the update completes\.$/, m => `你有 ${m[1]} 个进行中的对话。更新会中断这些对话，更新完成后将自动恢复。`],
        [/^You have (\d+) conversations in progress\. Updating will cancel them and you'll need to manually restart them\.$/, m => `你有 ${m[1]} 个进行中的对话。更新会取消这些对话，需要手动重新开始。`],
        [/^Compare responses from (\d+) models side-by-side to find the best result\.$/, m => `并排比较 ${m[1]} 个模型的回答，找出最佳结果。`],
        [/^([\s\S]+?) · Context window$/, m => `${interfaceLabel(m[1])} · 上下文窗口`],
        [/^Error: ([\s\S]+)$/, m => `错误：${m[1]}`],
        [/^Use custom repository: "([\s\S]+)"$/, m => `使用自定义仓库：“${m[1]}”`],
        [/^Do you want to navigate to ([\s\S]+)\?\n\nWARNING: This link could potentially be dangerous$/, m =>
          (strings['native-confirm:dangerous-link'] || '是否前往 {url}？\n\n警告：此链接可能有危险').replace('{url}',() => m[1])],
        [/^Preview unavailable — ([\s\S]+)$/, m => {
          const prefix = 'Invalid notebook JSON: ', detail = m[1];
          const known = ['Invalid notebook JSON.','No notebook cells were found.','This notebook has no renderable cells.'];
          const message = detail.startsWith(prefix)
            ? interfaceLabel('Invalid notebook JSON:')+detail.slice(prefix.length)
            : known.includes(detail) ? interfaceLabel(detail) : detail;
          return `无法预览 — ${message}`;
        }],
        [/^Version ([\w.+-]+)$/, m => `版本 ${m[1]}`],
        [/^Model #(\d+)$/, m => `模型 #${m[1]}`],
        [/^Created automation "([\s\S]+)"\.$/, m => `已创建自动化“${m[1]}”。`],
        [/^Navigate to step (\d+)$/, m => `跳转到步骤 ${m[1]}`],
        [/^([\s\S]+): ([\d,]+) tokens$/, m => `${contextSegmentLabel(m[1])}：${m[2]} Token`],
        [/^(?:System Prompt: |Tool Definition: |Step #\d+)[\s\S]+$/, m => contextSegmentLabel(m[0])],
        [/^Copy (Execution ID|Termination|Start Snapshot|End Snapshot|Model|Trajectory ID|Cascade ID|Sherlog(?: \(Retry #\d+\))?)$/, m => `复制${m[1].startsWith('Sherlog') ? ' ' : ''}${interfaceLabel(m[1]).replace(/^Sherlog \(Retry #(\d+)\)$/, 'Sherlog（重试 #$1）')}`],
        [/^Copy entire (Execution Metadata|Cascade Config|Generator Metadata|Step Details|Trajectory Metadata|Battle Mode Infos) JSON$/, m => `复制完整的${interfaceLabel(m[1])} JSON`],
        [/^Section (\d+)$/, m => `分区 ${m[1]}`],
        [/^Sherlog \(Retry #(\d+)\)$/, m => `Sherlog（重试 #${m[1]}）`],
        [/^(Conversation|Subagent) ([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$/, m => `${m[1] === 'Conversation' ? '对话' : '子智能体'} ${m[2]}`],
        [/^(Execution Run|Invocation): ([\s\S]+)$/, m => `${m[1] === 'Execution Run' ? '执行轮次' : '调用'}：${m[2]}`],
        [/^([\d,.]+) bytes$/, m => `${m[1]} 字节`],
        [/^(Executions|Invocations) \((\d+)\)$/, m => `${m[1] === 'Executions' ? '执行' : '调用'}（${m[2]}）`],
        [/^Navigate up to parent: ([\s\S]+)$/, m => `跳转到父对话：${m[1]}`],
        [/^subagent of "([\s\S]+)"$/, m => `“${m[1]}”的子智能体`],
        [/^Low contrast ratio \((\d+\.\d):1\)\. Text may be hard to read\.$/, m => `对比度较低（${m[1]}:1），文字可能难以辨认。`],
        [/^(\d+) (demoted|excluded)$/, m => `${m[1]} 项已${m[2] === 'demoted' ? '降级' : '排除'}`],
        [/^(\d+) rules? exceeded the rules budget and (?:was|were) demoted from full inline content to a file-path pointer\.$/, m => `${m[1]} 条规则超出规则预算，已将完整内联内容降级为文件路径引用。`],
        [/^(\d+) items? in ([\s\S]+) exceeded the customization budget and (?:was|were) excluded from context\.$/, m => `${interfaceLabel(m[2])}中的 ${m[1]} 项内容超出自定义内容预算，已从上下文中排除。`],
        [/^Exceeded the rules token budget\. Full rule content \(([\d,]+) tokens\) was replaced with a lightweight file-path pointer in context\.$/, m => `超出规则 Token 预算。上下文中已将完整规则内容（${m[1]} Token）替换为简短的文件路径引用。`],
        [/^All tools in this MCP server \(([\d,]+) tokens\) exceeded the customization budget and were excluded from context\.$/, m => `此 MCP 服务器中的全部工具（${m[1]} Token）超出自定义内容预算，已从上下文中排除。`],
        [/^(\d+) tools? in this MCP server \(([\d,]+) tokens\) exceeded the customization budget and were excluded from context\.$/, m => `此 MCP 服务器中的 ${m[1]} 个工具（${m[2]} Token）超出自定义内容预算，已从上下文中排除。`],
        [/^Exceeded the customization token budget \(([\d,]+) tokens\) and was excluded from context\.$/, m => `超出自定义内容 Token 预算（${m[1]} Token），已从上下文中排除。`],
        [/^(\d+) computer steps?$/, m => `${m[1]} 个电脑操作步骤`],
        [/^Showing latest (\d+) computer steps$/, m => `显示最近 ${m[1]} 个电脑操作步骤`],
        [/^(\d+) new (team )?agents? available$/, m => `有 ${m[1]} 个新的${m[2] ? '团队' : ''}智能体可用`],
        [/^Added (\d+) team agents? to sidebar$/, m => `已将 ${m[1]} 个团队智能体添加到侧边栏`],
        [/^Added ([\s\S]+) to sidebar$/, m => `已将 ${m[1]} 添加到侧边栏`],
        [/^Hidden (\d+) team agents? from sidebar$/, m => `已从侧边栏隐藏 ${m[1]} 个团队智能体`],
        [/^Hidden ([\s\S]+) from sidebar$/, m => `已从侧边栏隐藏 ${m[1]}`],
        [/^(Hide|Show) ([\s\S]+) (?:from|in) sidebar$/, m => `${m[1] === 'Hide' ? '从侧边栏隐藏' : '在侧边栏显示'} ${m[2]}`],
        [/^([\s\S]+) is now the default account$/, m => `${m[1]} 现已设为默认账号`],
        [/^Couldn't make ([\s\S]+) the default: ([\s\S]+)$/, m => `无法将 ${m[1]} 设为默认账号：${m[2]}`],
        [/^Make default: ([\s\S]+)$/, m => `设为默认：${m[1]}`],
        [/^Enter credentials directly in ([\s\S]+), then reply in chat\.$/, m => `请直接在 ${m[1] === 'the app' ? '应用' : m[1]} 中输入凭据，然后在对话中回复。`],
        [/^Failed to (add server|load MCP servers): ([\s\S]+)$/, m => `${m[1] === 'add server' ? '添加服务器' : '加载 MCP 服务器'}失败：${m[2]}`],
        [/^Failed to remove ([\s\S]+?): ([\s\S]+)$/, m => `移除 ${m[1]} 失败：${m[2]}`],
        [/^Failed to start sign-in to ([\s\S]+?): ([\s\S]+)$/, m => `启动 ${m[1]} 登录失败：${m[2]}`],
        [/^([\s\S]+) file uploads are not currently supported in remote mode$/, m => `远程模式暂不支持上传 ${m[1]} 文件`],
        [/^No messages in last (\d+) steps, load older, showing (\d+) of (\d+)$/, m => `最近 ${m[1]} 步内没有消息，可加载更早记录（当前显示 ${m[2]}/${m[3]}）`],
        [/^Agent note: ([\s\S]+)$/, m => `智能体备注：${m[1]}`],
        [/^Couldn't start the coordinator: ([\s\S]+)$/, m => `无法启动协调员：${m[1]}`],
        [/^Keyboard input for ([\s\S]+)$/, m => `${m[1]} 的键盘输入`],
        [/^Added MCP server "([\s\S]+)"\.?$/, m => `已添加 MCP 服务器“${m[1]}”`],
        [/^Upload all local \((\d+)\)$/, m => `上传全部本地项（${m[1]}）`],
        [/^Saved Gemini API key ending in ([\s\S]+)$/, m => `已保存尾号为 ${m[1]} 的 Gemini API 密钥`],
        [/^Until Tomorrow, ([\s\S]+?)\.?$/, m => `直到明天 ${m[1]}`],
        [/^Until (Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([\s\S]+?)\.?$/, m => `直到${({Mon:'周一',Tue:'周二',Wed:'周三',Thu:'周四',Fri:'周五',Sat:'周六',Sun:'周日'})[m[1]]} ${m[2]}`],
        [/^Out of quota · resets in (.+)$/, m => `额度已用尽 · ${duration(m[1])}后恢复`],
        [/^Pages load without iframe restrictions\. Take control at any time to pause the agent, or open a ([\s\S]+) tab when a site needs your personal sign-in or security key\.$/, m => `页面加载不受 iframe 限制。可随时接管以暂停智能体，或在网站需要个人登录或安全密钥时打开${interfaceLabel(m[1])}标签页。`],
        [/^Imported (\d+) cookies? from (Chrome(?: [\s\S]+)?) and reloaded ([\s\S]+)\.$/, m => `已从 ${m[2]} 导入 ${m[1]} 个 Cookie，并已重新加载 ${m[3]}。`],
        [/^Imported (\d+) cookies? for (\d+) sites?; couldn't import ([\s\S]+)\.$/, m => `已为 ${m[2]} 个网站导入 ${m[1]} 个 Cookie；无法导入 ${m[3]}。`],
        [/^Imported (\d+) cookies? for ([\s\S]+?) from (Chrome(?: [\s\S]+)?)\.([\s\S]*)$/, m => `已从 ${m[3]} 为 ${m[2]} 导入 ${m[1]} 个 Cookie。${m[4].trim() ? interfaceLabel(m[4].trim()) : ''}`],
        [/^No cookies found for ([\s\S]+) in Chrome\.$/, m => `在 Chrome 中未找到 ${m[1]} 的 Cookie。`],
        [/^Couldn't import cookies for (\d+) sites\. Try again\.$/, m => `无法导入 ${m[1]} 个网站的 Cookie，请重试。`],
        [/^Couldn't import cookies for ([\s\S]+)\. Try again\.$/, m => `无法导入 ${m[1]} 的 Cookie，请重试。`],
        [/^Could not import cookies for ([\s\S]+)\.$/, m => `无法导入 ${m[1]} 的 Cookie。`],
        [/^Import cookies from Chrome \(([\s\S]+)\)$/, m => `从 Chrome 导入 Cookie（${m[1]}）`],
        [/^Deleted cookies for ([\s\S]+)\.$/, m => `已删除 ${m[1]} 的 Cookie。`],
        [/^Couldn't delete cookies for ([\s\S]+)\. Try again\.$/, m => `无法删除 ${m[1]} 的 Cookie，请重试。`],
        [/^(Import|Update|Delete) cookies for ([\s\S]+)$/, m => `${({Import:'导入',Update:'更新',Delete:'删除'})[m[1]]} ${m[2]} 的 Cookie`],
        [/^(\d+) cookies?$/, m => `${m[1]} 个 Cookie`],
        [/^No sites match “([\s\S]+)”$/, m => `没有与“${m[1]}”匹配的网站`],
        [/^Allow stays disabled until ([\s\S]+) verifies this app\. You can wait, retry, or deny\.$/, m => `${m[1] === 'the host' ? '宿主应用' : m[1]}完成验证前，暂不可点击“允许”。你可以等待、重试或拒绝。`],
        [/^Couldn[’']t verify this app with ([\s\S]+)\. Allow stays disabled — (retry or deny|deny this request)\.$/, m => `无法通过${m[1] === 'the host' ? '宿主应用' : ` ${m[1]} `}验证此应用，暂不可点击“允许”——请${m[2] === 'retry or deny' ? '重试或拒绝' : '拒绝此请求'}。`],
        [/^Always isn't offered for ([\s\S]+): it can reach your messages, files, or the web\.$/, m => `不对 ${m[1]} 提供“始终允许”：它可以访问你的消息、文件或网页。`],
        [/^Live browser view unavailable: ([\s\S]+)$/, m => `实时浏览器视图不可用：${interfaceLabel(m[1])}`],
        [/^Live preview unavailable · ([\s\S]+)$/, m => `实时预览不可用 · ${interfaceLabel(m[1])}`],
        [/^Live tab of ([\s\S]+)$/, m => `${m[1]} 的实时标签页`],
        [/^([\s\S]+) · paused$/, m => `${m[1] === 'browser' ? '浏览器' : m[1]} · 已暂停`],
        [/^([\s\S]+) waits while you use its tab; other agents keep working\. Select Done to hand the tab back\.$/, m => `你使用此标签页期间，${m[1]} 会暂停等待；其他智能体将继续运行。点击“完成”即可将标签页交回智能体。`],
        [/^([\s\S]+) has stopped; other agents keep working\. The tab is yours until you select Done\.$/, m => `${m[1]} 已停止；其他智能体将继续运行。点击“完成”前此标签页归你控制。`],
        [/^Show (\d+) more subagents?$/, m => `再显示 ${m[1]} 个子智能体`],
        [/^Show (\d+) earlier steps$/, m => `显示更早的 ${m[1]} 个步骤`],
        [/^Showing latest (\d+) browser steps$/, m => `显示最近 ${m[1]} 个浏览器操作步骤`],
        [/^Waiting for approval to ([\s\S]+)$/, m => {
          const rest = m[1];
          const downloadMatch = /^download from(?:: |\s+)([\s\S]+)$/.exec(rest);
          if (downloadMatch) return `正在等待你批准从 ${downloadMatch[1]} 下载`;
          if (rest === 'download from') return '正在等待你批准下载';
          const adminMatch = /^grant administrator access for(?:: |\s+)([\s\S]+)$/.exec(rest);
          if (adminMatch) return `正在等待你批准为 ${adminMatch[1]} 授予管理员权限`;
          if (rest === 'grant administrator access for') return '正在等待你批准授予管理员权限';
          const verbs = [
            ['run (unsandboxed)', '在沙箱外运行'],
            ['run', '运行'],
            ['read', '读取'],
            ['write', '写入'],
            ['use', '使用'],
            ['access', '访问'],
          ];
          for (const [en, zh] of verbs) {
            if (rest === en) return `正在等待你批准${zh}`;
            if (rest.startsWith(en + ': ')) return `正在等待你批准${zh}：${rest.slice(en.length + 2)}`;
            if (rest.startsWith(en + ' ')) return `正在等待你批准${zh} ${rest.slice(en.length + 1)}`;
          }
          return `正在等待你批准：${rest}`;
        }],
        [/^Run failed: ([\s\S]+)$/, m => `运行失败：${m[1]}`],
        [/^Automation error: ([\s\S]+)$/, m => `自动化错误：${m[1]}`],
        [/^Back to ([\s\S]+)$/, m => `返回 ${interfaceLabel(m[1])}`],
        [/^Details for ([\s\S]+)$/, m => `${m[1]} 的详情`],
        [/^More options for ([\s\S]+)$/, m => `${m[1]} 的更多选项`],
        [/^Retry loading sign-in for ([\s\S]+)$/, m => `重试加载 ${m[1]} 的登录界面`],
        [/^Decline invitation to ([\s\S]+)$/, m => `拒绝加入 ${m[1]} 的邀请`],
        [/^Invited by @([\s\S]+)$/, m => `由 @${m[1]} 邀请`],
        [/^Delete side question: ([\s\S]+)$/, m => `删除临时问题：${m[1]}`],
        [/^Secret for a new ([\s\S]+)$/, m => `用于新 ${m[1]} 的密钥`],
        [/^(New secret|Secret) for ([\s\S]+)$/, m => m[1] === 'New secret' ? `${m[2]} 的新密钥` : `${m[2]} 的密钥`],
        [/^Environment variable "([\s\S]+)" is reserved by the system and cannot be used\. Choose a different (key|name)\.$/, m => `环境变量“${m[1]}”为系统保留，不能使用。请换一个${m[2] === 'key' ? '键名' : '名称'}。`],
        [/^Environment variable "([\s\S]+)" is already used by an Environment Variable(?: \("([\s\S]+)"\))? in this scope\. Choose a different name or delete the existing credential\.$/, m => `环境变量“${m[1]}”已被当前作用域中的另一个环境变量${m[2] ? `（“${m[2]}”）` : ''}占用。请换一个名称或删除现有凭据。`],
        [/^Environment variable "([\s\S]+)" is already used by a Network Secret(?: \("([\s\S]+)"\))? in this scope\. Choose a different key or delete the existing credential\.$/, m => `环境变量“${m[1]}”已被当前作用域中的网络密钥${m[2] ? `（“${m[2]}”）` : ''}占用。请换一个键名或删除现有凭据。`],
        [/^Environment variable "([\s\S]+)" is already used by (?:"([\s\S]+)"|another credential) in this scope\. Choose a different (key|name) or (replace|update) the existing credential\.$/, m => `环境变量“${m[1]}”已被当前作用域中的${m[2] ? `“${m[2]}”` : '其他凭据'}占用。请换一个${m[3] === 'key' ? '键名' : '名称'}，或${m[4] === 'replace' ? '替换' : '更新'}现有凭据。`],
        [/^Project ([\s\S]+) already exists for this (combination of folders|folder)\. Would you like to continue using it or make a new one\?$/, m => `此${m[2] === 'folder' ? '文件夹' : '文件夹组合'}已存在项目 ${m[1]}。要继续使用该项目，还是新建一个？`],
        [/^Failed to save cloud permission settings: ([\s\S]+)$/, m => `保存云端权限设置失败：${m[1]}`],
        [/^Couldn't load plugin configuration: ([\s\S]+)$/, m => `无法加载插件配置：${m[1]}`],
        [/^Failed to enable plugin ([\s\S]+)$/, m => `启用插件 ${m[1]} 失败`],
        [/^([\s\S]+) needs you to sign in before it can be used\.$/, m => `需要先登录 ${m[1]} 才能使用。`],
        [/^([\s\S]+) needs a few details from you before it can run\.$/, m => `${m[1]} 运行前还需要你补充几项信息。`],
        [/^Sign in to ([\s\S]+)$/, m => `登录 ${m[1]}`],
        [/^Signed in: ([\s\S]+)$/, m => `已登录：${m[1]}`],
        [/^Plugin installed: ([\s\S]+)$/, m => `已安装插件：${m[1]}`],
        [/^Skill installed: ([\s\S]+)$/, m => `已安装技能：${m[1]}`],
        [/^Show all \((\d+)\)$/, m => `显示全部（${m[1]}）`],
        [/^Hide non-admin \((\d+)\)$/, m => `隐藏非管理员项（${m[1]}）`],
        [/^Reset \((\d+) cleared\)$/, m => `恢复已清除项（${m[1]}）`],
        [/^Script screenshots \((\d+)\)$/, m => `脚本截图（${m[1]}）`],
        [/^([\s\S]+), Offline$/, m => `${m[1]}，离线`],
        [/^([\s\S]+), (Blocked|Disabled|Installed|Installing)$/, m => `${m[1]}，${({Blocked:'已阻止',Disabled:'已禁用',Installed:'已安装',Installing:'正在安装'})[m[2]]}`],
        [/^Blocked: ([\s\S]+)$/, m => `已阻止：${m[1]}`],
        [/^Plugins in ([\s\S]+)$/, m => `${m[1]} 中的插件`],
        [/^Trust folders in ([\s\S]+)\?$/, m => `信任 ${m[1]} 中的文件夹吗？`],
        [/^Workflow confirmation \(([\s\S]+)\)$/, m => `工作流确认（${m[1]}）`],
        [/^Workflow app access \(([\s\S]+)\)$/, m => `工作流应用访问（${m[1]}）`],
        [/^Workflow permission \(([\s\S]+)\):$/, m => `工作流权限（${m[1]}）：`],
        [/^Use banked reset \((\d+) left\)$/, m => `使用备用重置次数（剩余 ${m[1]} 次）`],
        [/^(\d+) banked resets? available$/, m => `可用 ${m[1]} 次备用重置`],
        [/^(\d+) banked resets?$/, m => `${m[1]} 次备用重置`],
        [/^Your plan: ([\s\S]+)$/, m => `当前套餐：${m[1]}`],
        [/^When toggled on, ([\s\S]+) will use your AI credits to fulfill model requests once you're out of model quota\. \1 will always use your model quota first before using AI credits\.$/, m => `开启后，当模型额度用尽时，${m[1]} 将使用你的 AI 点数继续响应请求。${m[1]} 始终会优先使用模型额度，再消耗 AI 点数。`],
        [/^Couldn't (delete|respond to|revert|set permissions for|stop) conversation$/, m => ({delete:'删除对话失败','respond to':'回复对话失败',revert:'回退对话失败','set permissions for':'设置对话权限失败',stop:'停止对话失败'})[m[1]]],
        [/^Resets in (.+)$/, m => `${duration(m[1])}后恢复`],
        [/^Updated (.+)$/, m => {
          const time = localizeUpdatedTime(m[1]);
          if (!time) return null;
          return /^(?:刚刚|今天|昨天|明天)$/.test(time) ? `更新于${time}` : `更新于 ${time}`;
        }],
  ];
  const dynamicWordBuckets = new Map();
  const dynamicDigitRules = [];
  const dynamicPlusRules = [];
  const dynamicQuoteRules = [];
  const dynamicChineseRules = [];
  const dynamicWildcardRules = [];
  function extractDynamicHint(src) {
    let best = '', cur = '', depthParen = 0, inClass = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inClass) {
        if (ch === '\\') { i++; continue; }
        if (ch === ']') inClass = false;
        continue;
      }
      if (ch === '\\') {
        const next = src[i + 1];
        if (depthParen === 0 && next && !/[dDsSwWbBk0-9xu]/.test(next)) {
          const literal = next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
          const after = src[i + 2];
          if (after === '?' || after === '*' || (after === '{' && src[i + 3] === '0')) {
            if (cur.length > best.length) best = cur;
            cur = '';
          } else {
            cur += literal;
          }
        } else {
          if (cur.length > best.length) best = cur;
          cur = '';
        }
        i++;
        continue;
      }
      if (ch === '[') {
        if (cur.length > best.length) best = cur;
        cur = '';
        inClass = true;
        continue;
      }
      if (ch === '(') {
        if (cur.length > best.length) best = cur;
        cur = '';
        depthParen++;
        continue;
      }
      if (ch === ')') {
        if (depthParen > 0) depthParen--;
        continue;
      }
      if (depthParen > 0) continue;
      if (ch === '|') return '';
      if (ch === '^' || ch === '$' || ch === '.' || ch === '*' || ch === '+' || ch === '?') {
        if (cur.length > best.length) best = cur;
        cur = '';
        continue;
      }
      if (ch === '{') {
        if (cur.length > best.length) best = cur;
        cur = '';
        const close = src.indexOf('}', i + 1);
        if (close !== -1) i = close;
        continue;
      }
      const after = src[i + 1];
      if (after === '?' || after === '*' || (after === '{' && src[i + 2] === '0')) {
        if (cur.length > best.length) best = cur;
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.length > best.length) best = cur;
    return best;
  }
  function addWordBucketRule(word, entry) {
    let list = dynamicWordBuckets.get(word);
    if (!list) { list = []; dynamicWordBuckets.set(word, list); }
    list.push(entry);
  }
  for (let idx = 0; idx < dynamicRules.length; idx++) {
    const [pattern, render] = dynamicRules[idx];
    const src = pattern.source;
    const entry = {idx, pattern, render, hint: ''};
    if (/^\^[\u4e00-\u9fff]/.test(src)) {
      dynamicChineseRules.push(entry);
    } else if (src.startsWith('^\\+')) {
      dynamicPlusRules.push(entry);
    } else if (src.startsWith('^“')) {
      dynamicQuoteRules.push(entry);
    } else if (/^\^\(?\\d|^\^\(\[\\d/.test(src)) {
      dynamicDigitRules.push(entry);
    } else if (src.startsWith('^(?:Worked for ')) {
      addWordBucketRule('Worked', entry);
      dynamicDigitRules.push(entry);
    } else {
      const leadWord = /^\^([A-Za-z]+)(?:[^A-Za-z?*+{]|$)/.exec(src);
      if (leadWord) {
        addWordBucketRule(leadWord[1], entry);
      } else {
        const alt = /^\^\((?:\?:)?([^()]+)\)/.exec(src);
        const branches = alt ? alt[1].split('|') : null;
        if (branches && branches.length > 1 && branches.every(b => /^([A-Za-z]+)(?:[^A-Za-z?*+{]|$)/.test(b))) {
          const words = new Set(branches.map(b => /^[A-Za-z]+/.exec(b)[0]));
          for (const word of words) addWordBucketRule(word, entry);
        } else {
          entry.hint = extractDynamicHint(src);
          dynamicWildcardRules.push(entry);
        }
      }
    }
  }
  const hasCjkPattern = /[\u4e00-\u9fff]/;
  const hasLetterOrCjkPattern = /[A-Za-z\u4e00-\u9fff]/;
  const leadingAsciiWordPattern = /^[A-Za-z]+/;
  const MAX_NEGATIVE_CACHE = 512;
  function matchDynamic(originalValue) {
    let bestIdx = Infinity, bestMatch = null, bestRender = null;
    const ch = originalValue.charCodeAt(0);
    let bucket = null;
    if (ch >= 48 && ch <= 57) {
      bucket = dynamicDigitRules;
    } else if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      const firstWord = leadingAsciiWordPattern.exec(originalValue)[0];
      bucket = dynamicWordBuckets.get(firstWord);
    } else if (ch === 43) {
      bucket = dynamicPlusRules;
    } else if (ch === 8220) {
      bucket = dynamicQuoteRules;
    }
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        const rule = bucket[i];
        const m = originalValue.match(rule.pattern);
        if (m) { bestIdx = rule.idx; bestMatch = m; bestRender = rule.render; break; }
      }
    }
    for (let i = 0; i < dynamicWildcardRules.length; i++) {
      const rule = dynamicWildcardRules[i];
      if (rule.idx >= bestIdx) break;
      if (rule.hint && !originalValue.includes(rule.hint)) continue;
      const m = originalValue.match(rule.pattern);
      if (m) { bestIdx = rule.idx; bestMatch = m; bestRender = rule.render; break; }
    }
    return bestMatch ? bestRender(bestMatch) : null;
  }
  function rememberNegative(cache, key) {
    if (cache.size >= MAX_NEGATIVE_CACHE) {
      const oldest = cache.values().next().value;
      cache.delete(oldest);
    }
    cache.add(key);
  }
  function translate(raw, scope = '') {
    const originalValue = raw.trim();
    if (!originalValue) return null;
    const value = originalValue.replace(/\s+/g, ' ');
    // Prefer the original key; normalize quotes only for dictionary lookup so
    // model names and other dynamic values retain their original punctuation.
    let translated = scope === 'pdf' ? pdfLabel(originalValue) : null;
    translated ??= lookupExact(value);
    if (!translated) {
      const negCache = translationIndex.negativeCache;
      const negKey = scope ? `${scope}\0${originalValue}` : originalValue;
      if (negCache.has(negKey)) return null;
      if (originalValue.length > 400 || !hasLetterOrCjkPattern.test(originalValue)) {
        rememberNegative(negCache, negKey);
        return null;
      }
      if (hasCjkPattern.test(originalValue)) {
        if (originalValue.startsWith('正在思考') || originalValue.startsWith('正在使用浏览器')) {
          for (let i = 0; i < dynamicChineseRules.length; i++) {
            const m = originalValue.match(dynamicChineseRules[i].pattern);
            if (m) { translated = dynamicChineseRules[i].render(m); break; }
          }
        } else if (scope === 'fork-title') {
          const match = /^Open ([\s\S]+)$/.exec(originalValue);
          if (match) translated = `打开 ${match[1]}`;
        } else if (scope === 'trigger-field-placeholder') {
          const match = /^Enter ([\s\S]+)\.\.\.$/.exec(originalValue);
          if (match) translated = `输入 ${interfaceLabel(match[1])}…`;
        } else {
          rememberNegative(negCache, negKey);
          return null;
        }
      } else {
        translated = desktopTemplate(originalValue);
        if (!translated) {
          const appName = computerUseAppName(originalValue);
          if (appName !== null) translated = `是否允许电脑操作功能使用“${appName}”？`;
        }
        if (!translated) translated = matchDynamic(originalValue);
        if (!translated && scope === 'fork-title') {
          const match = /^Open ([\s\S]+)$/.exec(originalValue);
          if (match) translated = `打开 ${match[1]}`;
        }
        if (!translated && scope === 'trigger-field-placeholder') {
          const match = /^Enter ([\s\S]+)\.\.\.$/.exec(originalValue);
          if (match) translated = `输入 ${interfaceLabel(match[1])}…`;
        }
      }
      if (!translated) rememberNegative(negCache, negKey);
    }
    return translated && translated !== value ? raw.slice(0, raw.indexOf(originalValue)) + translated + raw.slice(raw.indexOf(originalValue) + originalValue.length) : null;
  }
  function translatedMenu(items) {
    if(!Array.isArray(items))return items;
    return items.map(item=>{
      if(!item || typeof item!=='object')return item;
      const next={...item};
      const suppliedGroupName = next.type === 'checkbox' && typeof next.id === 'string' && next.id.startsWith('group-') &&
        next.testId === `conversation-group-${next.label}`;
      if(typeof next.label==='string' && !suppliedGroupName)next.label=translate(next.label)||next.label;
      if(Array.isArray(next.items))next.items=translatedMenu(next.items);
      if(Array.isArray(next.submenu))next.submenu=translatedMenu(next.submenu);
      return next;
    });
  }
  function preserveTerminalMouseEncoding(prototype) {
    // Antigravity restores an xterm tab from this addon's snapshot. Its bundled
    // serializer saves mouse tracking but omits the encoding used by onData.
    const key = '_serializeModes';
    const original = prototype[key];
    function serializeModes(terminal) {
      const modes = original.apply(this, arguments);
      const encoding = terminal._core?.coreMouseService?.activeEncoding;
      const enable = encoding === 'SGR' ? '\x1b[?1006h' : encoding === 'SGR_PIXELS' ? '\x1b[?1016h' : '';
      return enable && !modes.includes(enable) ? modes + enable : modes;
    }
    prototype[key] = serializeModes;
    nativeMenuHooks.push({owner:prototype, key, original, wrapper:serializeModes, kind:'terminal-snapshot'});
  }
  function installNativeMenuHooks(windowSnapshot) {
    const discovered = [];
    // JavaScript confirmation dialogs never enter the page DOM. Reuse the same
    // dictionary and preserve the native call, decision and uninstall behavior.
    const confirmation = window.confirm;
    if (typeof confirmation === 'function') {
      const wrapper = function nativeConfirmation(...args) {
        if (typeof args[0] === 'string') args[0] = translate(args[0]) || args[0];
        return Reflect.apply(confirmation, this, args);
      };
      window.confirm = wrapper;
      nativeMenuHooks.push({key:'confirm',original:confirmation,wrapper,kind:'confirmation'});
    }
    // Find the UI's native-menu dispatch boundary by behavior, not its minified name.
    // Keep IDs, callbacks and menu actions intact; only clone and translate labels.
    const defaultText='Guide me through creating an automated task';
    const defaultPrompt=`[/automation](slashCommand;automation) ${defaultText}`;
    const inspectFunction = (key, original, cachedSource) => {
      if (typeof original.prototype?._serializeModes === 'function' &&
          typeof original.prototype._serializeBufferByRange === 'function') {
        preserveTerminalMouseEncoding(original.prototype);
        discovered.push(key);
        return;
      }
      const source = cachedSource ?? Function.prototype.toString.call(original);
      if(source.includes('window.electronNative') && /\.showContextMenu(?:\?\.)?\(/.test(source)) {
        const wrapper=function(items,...args){return original.call(this,translatedMenu(items),...args);};
        window[key]=wrapper;
        nativeMenuHooks.push({key,original,wrapper,kind:'menu'});
        discovered.push(key);
      }
      // Translate the application's built-in automation template before it becomes
      // an editor draft. The exact default is the boundary: arbitrary input is untouched.
      if(source.includes(defaultPrompt) && source.includes('useCallback')) {
        const parseCall=source.match(/=>\{var\s+[\w$]+=([\w$]+)\([\w$]+\);/);
        const parserKey=parseCall?.[1];
        const parserDescriptor=parserKey&&Object.getOwnPropertyDescriptor(window,parserKey);
        if(parserDescriptor?.writable && typeof parserDescriptor.value==='function' && !nativeMenuHooks.some(h=>h.key===parserKey)) {
          const parser=parserDescriptor.value;
          const wrapper=function(input,...args){
            const replacement=strings[defaultText];
            if(input===defaultPrompt && typeof replacement==='string')input=`[/automation](slashCommand;automation) ${replacement}`;
            return parser.call(this,input,...args);
          };
          window[parserKey]=wrapper;
          nativeMenuHooks.push({key:parserKey,original:parser,wrapper,kind:'default-prompt'});
          discovered.push(key);
        }
      }
    };
    if (windowSnapshot?.functions) {
      for (const entry of windowSnapshot.functions) {
        if (entry.writable) inspectFunction(entry.key, entry.original, entry.source);
      }
    } else {
      for(const key of Object.getOwnPropertyNames(window)) {
        const descriptor=Object.getOwnPropertyDescriptor(window,key);
        if(!descriptor?.writable || typeof descriptor.value!=='function')continue;
        inspectFunction(key, descriptor.value, null);
      }
    }
    return discovered;
  }
  function patchText(node, skipAllowed = false) {
    const el = node.parentElement;
    if (!el || (!skipAllowed && !isTextAllowed(el))) return;
    if(el.closest('[data-testid="project-selector-trigger"]') && !projectPlaceholders.has(node.data.trim())) return;
    const previous = texts.get(node);
    if (previous && node.data === previous.translated) return;
    if (el.matches(sidebarRowTime)) {
      const trimmed = node.data.trim();
      let compact = null;
      if (trimmed === 'now') compact = '刚刚';
      else {
        const m = /^(\d+)(m|h|d|w|mo|y)$/.exec(trimmed);
        if (m) compact = `${m[1]}${({m:'分钟',h:'小时',d:'天',w:'周',mo:'个月',y:'年'})[m[2]]}`;
      }
      if (!compact) { texts.delete(node); return; }
      const translated = node.data.replace(trimmed, compact);
      texts.set(node, {original:node.data, translated});
      node.data = translated;
      return;
    }
    if (el.matches(toolPrefixSpan)) {
      const trimmed = node.data.trim();
      const verb = Object.prototype.hasOwnProperty.call(toolPrefixVerbs, trimmed) ? toolPrefixVerbs[trimmed] : null;
      if (!verb) { texts.delete(node); return; }
      const translated = node.data.replace(trimmed, verb);
      texts.set(node, {original:node.data, translated});
      node.data = translated;
      return;
    }
    if (el.matches(toolContentSpan)) {
      const trimmed = node.data.trim();
      const m = /^(\d+) (subagents?|tasks?|files?|results?|matches|items?|commands?|lines?|steps?)$/.exec(trimmed);
      if (m) {
        const unit = {subagent:'个子智能体',subagents:'个子智能体',task:'个任务',tasks:'个任务',file:'个文件',files:'个文件',result:'条结果',results:'条结果',matches:'处匹配',item:'项',items:'项',command:'条命令',commands:'条命令',line:'行',lines:'行',step:'步',steps:'步'}[m[2]];
        const translated = node.data.replace(trimmed, `${m[1]} ${unit}`);
        texts.set(node, {original:node.data, translated});
        node.data = translated;
        return;
      }
      if (/^for\s+\S/.test(trimmed) && /^(?:正在搜索|已搜索|正在查找|已找到)$/.test(el.previousElementSibling?.textContent?.trim() || '')) {
        const translated = node.data.replace(trimmed, trimmed.replace(/^for\s+/, ''));
        texts.set(node, {original:node.data, translated});
        node.data = translated;
        return;
      }
      texts.delete(node);
      return;
    }
    let label = node.data;
    if (el.tagName === 'OPTION' && isComputerUseControl(el)) label = permissionScopeLabels[el.value] ?? label;
    if (label === 'Side Question' && el.matches(selectionActionLabel+','+sideQuestionPanelLabel)) label = 'side-question:default-title';
    if ((label === 'Help' || label === 'Help:') && el.matches(sideQuestionPanelLabel)) label = 'side-question:'+label;
    if (label === 'Working' && el.closest('[data-testid="section-header"][data-section-id="inbox-working"]')) label = 'sidebar-inbox:Working';
    const translated = translate(label, el.closest('.pdf-sdk-root') ? 'pdf' : '');
    if (!translated) { texts.delete(node); return; }
    texts.set(node, {original:node.data, translated});
    node.data = translated;
  }
  function translateAttribute(el, name, value, scope) {
    if (name !== 'aria-label') return translate(value, scope);
    return el.closest('.pdf-sdk-root') ? translate(value, 'pdf') : translateControlAria(ariaControlId(el), value);
  }
  function patchAttributes(el, names = attrs) {
    let record = attributes.get(el);
    for (const attr of names) {
      if (!el.hasAttribute(attr)) {
        record?.delete(attr);
        continue;
      }
      if (!attrAllowed(el, attr)) continue;
      const current = el.getAttribute(attr);
      if (record?.get(attr)?.translated === current) continue;
      let scope;
      if (attr === 'placeholder' && el.matches('input[data-testid^="trigger-field-"]')) scope = 'trigger-field-placeholder';
      if (attr === 'title' && current.trimStart().startsWith('Open ') && el.matches('button')) {
        for (let parent = el.parentElement; parent; parent = parent.parentElement) {
          const title = attributes.get(parent)?.get('title')?.original ?? parent.getAttribute('title');
          if (parent.tagName === 'DIV' && title === 'Open side-by-side view') { scope = 'fork-title'; break; }
        }
      }
      const translated = translateAttribute(el, attr, current, scope);
      if (!translated) { record?.delete(attr); continue; }
      if (!record) { record=new Map();attributes.set(el,record); }
      record.set(attr, {original:current, translated});
      el.setAttribute(attr,translated);
    }
    if(record?.size===0)attributes.delete(el);
  }
  function covered(node, roots) {
    for (let parent=node; parent; parent=parent.parentNode) if(roots.has(parent))return true;
    return false;
  }
  function outerRoots(roots) {
    return [...roots].filter(root=>root.isConnected && !covered(root.parentNode,roots));
  }
  function queueAttribute(el, attr) {
    if (!attrAllowed(el,attr)) return;
    let names=pendingAttributes.get(el);
    if(!names){names=new Set();pendingAttributes.set(el,names);}
    names.add(attr);
  }
  // Protected content can contain UI islands. Find those once at the boundary,
  // rather than querying all descendants again for every blocked ancestor.
  function protectedTargets(root) {
    const roots=new Set(), elements=new Set();
    const consider = el => {
      if (!el || el.closest(hardExcluded)) return;
      if (isTextAllowed(el)) roots.add(el);
      else if (attrs.some(attr => el.hasAttribute(attr) && attrAllowed(el, attr))) elements.add(el);
    };
    for(const el of [root,...root.querySelectorAll(protectedCandidates)]) {
      if(el.closest(hardExcluded))continue;
      if (el.tagName === 'FORM' && el.querySelector('select#scope') && el.parentElement) {
        for (let child = el.parentElement.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'P') consider(child);
        }
      }
      if (el.hasAttribute('data-screenshot-volatile') && el.parentElement?.matches('div.select-none')) {
        consider(el.parentElement);
      }
      if(isTextAllowed(el))roots.add(el);
      else if(attrs.some(attr=>el.hasAttribute(attr)&&attrAllowed(el,attr)))elements.add(el);
    }
    return {roots:new Set(outerRoots(roots)),elements};
  }
  function queueSubtree(node) {
    if(!node.isConnected)return;
    if(node.nodeType===Node.TEXT_NODE){if(isTextAllowed(node.parentElement))pendingTexts.add(node);return;}
    if(node.nodeType!==Node.ELEMENT_NODE || node.closest(hardExcluded))return;
    // Plain streamed leaf content has no UI islands to discover. Attributes on
    // inputs or protected buttons still use their own, smaller update queue.
    if(!node.firstElementChild && !isTextAllowed(node)) {
      for(const attr of attrs)if(node.hasAttribute(attr))queueAttribute(node,attr);
      return;
    }
    pendingRoots.add(node);
  }
  function scan(root) {
    if(!root?.isConnected || root.closest(hardExcluded))return;
    let node=root;
    while(node) {
      let descend=true;
      if(node.nodeType===Node.ELEMENT_NODE) {
        if(node.matches(contextRings.selector))contextRings.discover(node);
        if(node.matches(hardExcluded))descend=false;
        else if(!isTextAllowed(node)) {
          if (node.matches(contentEditable)) {
            patchAttributes(node, ['data-placeholder', 'aria-placeholder']);
            for (let child = node.firstChild; child; child = child.nextSibling) {
              if (child.nodeType === Node.ELEMENT_NODE && (child.hasAttribute('data-placeholder') || child.hasAttribute('aria-placeholder'))) {
                patchAttributes(child, ['data-placeholder', 'aria-placeholder']);
              }
            }
          } else {
            const targets=protectedTargets(node);
            for(const candidate of targets.roots)scan(candidate);
            for(const el of targets.elements)if(!covered(el,targets.roots))patchAttributes(el);
          }
          descend=false;
        } else patchAttributes(node);
      } else if(node.nodeType===Node.TEXT_NODE)patchText(node, node !== root);
      if(descend && node.firstChild){node=node.firstChild;continue;}
      while(node!==root && !node.nextSibling)node=node.parentNode;
      node=node===root?null:node.nextSibling;
    }
  }
  function scheduleCleanup() {
    if(cleanupTimer!==null || (!texts.size && !attributes.size && !contextRings.size))return;
    cleanupTimer=setTimeout(()=>{
      cleanupTimer=null;contextRings.cleanup();
      for(const node of texts.keys())if(!node.isConnected)texts.delete(node);
      for(const el of attributes.keys())if(!el.isConnected)attributes.delete(el);
    },1000);
  }
  function clearPending() {
    flushTask=null;pendingRoots.clear();pendingTexts.clear();pendingAttributes.clear();
  }
  function flush() {
    if(stopped) return;
    flushTask=null;
    const ownCache = !allowedCache;
    if (ownCache) allowedCache = new WeakMap();
    try {
      // Other microtasks may have committed UI since our observer callback.
      // Preserve those records before processing pending updates.
      if (observerConnected) enqueueMutations(observer.takeRecords());
      if (!pendingRoots.size && !pendingTexts.size && !pendingAttributes.size) {
        if (!observerConnected && document.documentElement) {
          observer.observe(document.documentElement, observation);
          observerConnected = true;
        }
        return;
      }
      const isSmallIncremental = observerConnected &&
        !pendingRoots.has(document.body) &&
        pendingRoots.size <= 8 && pendingTexts.size <= 32 && pendingAttributes.size <= 32;
      if (!isSmallIncremental && observerConnected) {
        observer.disconnect();
        observerConnected = false;
      }
      try {
        const candidates=new Set();
        // Merge the raw additions before discovering protected UI islands too.
        for(const root of outerRoots(pendingRoots)) {
          if(root.closest(hardExcluded))continue;
          if(isTextAllowed(root)){candidates.add(root);continue;}
          if (root.matches(contentEditable)) {
            patchAttributes(root, ['data-placeholder', 'aria-placeholder']);
            continue;
          }
          const targets=protectedTargets(root);
          for(const candidate of targets.roots)candidates.add(candidate);
          for(const el of targets.elements)if(!covered(el,targets.roots))for(const attr of attrs)if(el.hasAttribute(attr))queueAttribute(el,attr);
        }
        const roots=new Set(outerRoots(candidates));
        for(const root of roots)scan(root);
        for(const node of pendingTexts)if(node.isConnected && !covered(node,roots))patchText(node);
        for(const [el,names] of pendingAttributes)if(el.isConnected && !covered(el,roots))patchAttributes(el,names);
        if(roots.size || pendingTexts.size || pendingAttributes.size)batches++;
        clearPending();
        if (isSmallIncremental) observer.takeRecords();
      } finally {
        if(!stopped && !observerConnected && document.documentElement) {
          observer.observe(document.documentElement, observation);
          observerConnected = true;
        }
      }
    } finally {
      if (ownCache) allowedCache = null;
    }
  }
  function enqueueMutations(mutations) {
    if (!mutations.length) return;
    contextRings.mutations(mutations);
    let structural = false;
    for (let i = 0; i < mutations.length; i++) {
      if (mutations[i].type !== 'characterData') { structural = true; break; }
    }
    if (structural) streamAllowedCache = new WeakMap();
    const ownCache = structural && !allowedCache;
    if (ownCache) allowedCache = new WeakMap();
    try {
      for(const m of mutations) {
        const target = m.target;
        if(m.type==='characterData'){
          const parent = target.parentElement;
          if(parent && isTextAllowed(parent)) pendingTexts.add(target);
          continue;
        }
        if (inLiveStatus(target)) continue;
        if(m.type==='attributes'){
          if(attrs.includes(m.attributeName)) {
            if (m.attributeName !== 'data-placeholder' && m.attributeName !== 'aria-placeholder' && target.closest?.(contentEditable)) continue;
            queueAttribute(target,m.attributeName);
          }
        }
        else if(!target.closest?.(hardExcluded)) {
          const inEditable = Boolean(target.closest?.(contentEditable));
          if (!inEditable && m.removedNodes.length) scheduleCleanup();
          if (inEditable) {
            for (const n of m.addedNodes) {
              if (n.nodeType === Node.ELEMENT_NODE) {
                if (n.hasAttribute('data-placeholder')) queueAttribute(n, 'data-placeholder');
                if (n.hasAttribute('aria-placeholder')) queueAttribute(n, 'aria-placeholder');
              }
            }
          } else {
            for(const n of m.addedNodes)queueSubtree(n);
          }
        }
      }
    } finally {
      if (ownCache) allowedCache = null;
    }
  }
  const observer=new MutationObserver(mutations=>{
    enqueueMutations(mutations);
    if((pendingRoots.size || pendingTexts.size || pendingAttributes.size) && flushTask===null) {
      // Coalesce commits within this microtask checkpoint, before the browser
      // paints. No fixed delay and no work while the UI is unchanged.
      const task=()=>{if(!stopped && flushTask===task)flush();};
      flushTask=task;
      queueMicrotask(task);
    }
  });
  let bootListening = false;
  function cleanupBoot() {
    if (bootListening && typeof document.removeEventListener === 'function') {
      document.removeEventListener('DOMContentLoaded', start);
      bootListening = false;
    }
  }
  function restore() {
    cleanupBoot();
    observer.disconnect();
    observerConnected = false;
    if(cleanupTimer!==null)clearTimeout(cleanupTimer);
    cleanupTimer=null;
    for(const [node,record] of texts) if(node.isConnected && node.data===record.translated) node.data=record.original;
    for(const [el,record] of attributes) if(el.isConnected) for(const [attr,value] of record) if(el.getAttribute(attr)===value.translated) el.setAttribute(attr,value.original);
    texts.clear();attributes.clear();streamAllowedCache = new WeakMap();
  }
  function collectUnknown() {
    const unknown=new Set();
    const candidates=document.querySelectorAll('button,[role="menuitem"],[role="option"],[role="tooltip"] *,[role="listbox"] *,[role="menu"] *,h1,h2,h3,label,.settings-modal-container p,.settings-modal-container span');
    for(const el of candidates) {
      if(!textAllowed(el) || el.closest('[data-testid="model-selector-trigger"],[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"]')) continue;
      for(const n of el.childNodes) if(n.nodeType===Node.TEXT_NODE) {
        const s=n.data.trim();
        if(s.length>2 && s.length<240 && /^[A-Z][A-Za-z ,.'’():!?&+\-]+$/.test(s) && !translate(s)) unknown.add(s);
      }
    }
    for(const el of document.querySelectorAll(attrSelector))for(const attr of attrs){
      const s=el.getAttribute(attr)?.trim();
      if(s && attrAllowed(el,attr) && s.length>2 && s.length<240 && /^[A-Z][A-Za-z ,.'’():!?&+\-]+$/.test(s) && !translateAttribute(el,attr,s))unknown.add(s);
    }
    return [...unknown].sort();
  }
  const i18nPlaceholderPatternCache = new WeakMap();
  function getI18nPlaceholderPattern(placeholders) {
    let cached = i18nPlaceholderPatternCache.get(placeholders);
    if (cached !== undefined) return cached;
    const unique = [...new Set(Object.keys(placeholders).map(k => k.toLowerCase()).filter(Boolean))]
      .sort((a, b) => b.length - a.length);
    if (unique.length === 0) {
      cached = null;
    } else {
      const escaped = unique.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
      cached = new RegExp(`\\$(?:\\$|(${escaped})\\$|(\\d+))`, 'gi');
    }
    i18nPlaceholderPatternCache.set(placeholders, cached);
    return cached;
  }
  function formatI18nEntry(entry, substitutions, options) {
    if (!entry || typeof entry.message !== 'string') return '';
    const raw = options?.escapeLt ? entry.message.replace(/</g, '&lt;') : entry.message;
    if (!raw.includes('$')) return raw;
    const values = Array.isArray(substitutions) ? substitutions
      : substitutions !== undefined && substitutions !== null ? [substitutions] : [];
    const stringify = v => v === undefined || v === null ? '' : String(v);
    const placeholders = entry.placeholders && typeof entry.placeholders === 'object' ? entry.placeholders : null;
    const pattern = placeholders ? getI18nPlaceholderPattern(placeholders) : null;
    if (!pattern) {
      return raw.replace(/\$(\$|(\d+))/g, (_, token, num) => {
        if (token === '$') return '$';
        const index = Number(num) - 1;
        return index >= 0 && index < values.length ? stringify(values[index]) : '';
      });
    }
    const named = Object.create(null);
    for (const [key, spec] of Object.entries(placeholders)) {
      const content = typeof spec?.content === 'string' ? spec.content : '';
      named[key.toLowerCase()] = content.replace(/\$(\$|(\d+))/g, (_, token, num) => {
        if (token === '$') return '$';
        const index = Number(num) - 1;
        return index >= 0 && index < values.length ? stringify(values[index]) : '';
      });
    }
    pattern.lastIndex = 0;
    return raw.replace(pattern, (match, name, num) => {
      if (match === '$$') return '$';
      if (name) {
        const key = name.toLowerCase();
        return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : match;
      }
      if (num) {
        const index = Number(num) - 1;
        return index >= 0 && index < values.length ? stringify(values[index]) : '';
      }
      return match;
    });
  }
  let zhI18nCatalog = null;
  let zhI18nRawMessages = null;
  let zhI18nStaticCache = null;
  let zhI18nPrefetched = false;
  function rebuildI18nCatalogCache() {
    if (!zhI18nCatalog) return;
    const staticCache = new Map();
    for (const [id, entry] of Object.entries(zhI18nCatalog)) {
      if (!entry || typeof entry.message !== 'string') continue;
      const originalMsg = zhI18nRawMessages?.get(id) ?? entry.message;
      const override = strings[`i18n:${originalMsg}`] ??
        (!hasCjkPattern.test(originalMsg) ? strings[originalMsg] : undefined);
      const patched = typeof override === 'string' && override ? override : originalMsg;
      entry.message = patched;
      if (patched && !patched.includes('$')) {
        let resolved = patched;
        if (!hasCjkPattern.test(resolved)) {
          const templateOverride = strings[`i18n:${resolved}`];
          if (typeof templateOverride === 'string' && templateOverride) resolved = templateOverride;
          else {
            const translated = translate(resolved);
            if (translated) resolved = translated;
          }
        }
        staticCache.set(id, resolved);
      }
    }
    zhI18nStaticCache = staticCache;
  }
  function prefetchI18nCatalog() {
    if (zhI18nPrefetched || typeof fetch !== 'function') return;
    zhI18nPrefetched = true;
    let versionParam = '';
    try {
      for (const script of document.querySelectorAll?.('script[src]') ?? []) {
        const src = script.getAttribute('src') || '';
        if (!src.includes('/main.js')) continue;
        const parsed = new URL(src, location.href);
        if (parsed.pathname === '/main.js' && parsed.searchParams.has('v')) {
          versionParam = `?v=${encodeURIComponent(parsed.searchParams.get('v'))}`;
          break;
        }
      }
    } catch { /* Ignore invalid script URLs. */ }
    fetch(`/i18n/zh-CN.json${versionParam}`, { credentials: 'same-origin' })
      .then(res => res.ok ? res.json() : null)
      .then(data => {
        if (!stopped && data && typeof data === 'object' && !Array.isArray(data)) {
          const rawMessages = new Map();
          for (const [id, entry] of Object.entries(data)) {
            if (entry && typeof entry.message === 'string') rawMessages.set(id, entry.message);
          }
          zhI18nRawMessages = rawMessages;
          zhI18nCatalog = data;
          rebuildI18nCatalogCache();
          if (!bootListening && document.body && !stopped) {
            pendingRoots.add(document.body);
            flush();
          }
        }
      })
      .catch(() => {});
  }
  function installI18nAdapter() {
    const i18n = window.chrome?.i18n;
    const original = i18n?.getMessage;
    if (typeof original !== 'function' || nativeMenuHooks.some(h => h.kind === 'i18n')) return;
    prefetchI18nCatalog();
    const wrapped = function localizedChromeI18nGetMessage(id, substitutions, options) {
      const base = Reflect.apply(original, this, [id, substitutions, options]);
      if (stopped || typeof base !== 'string' || !base) return base;
      if (zhI18nStaticCache && !options?.escapeLt && typeof id === 'string') {
        const cached = zhI18nStaticCache.get(id);
        if (cached !== undefined) return cached;
      }
      let candidate = base;
      if (zhI18nCatalog && typeof id === 'string' && Object.prototype.hasOwnProperty.call(zhI18nCatalog, id)) {
        const official = formatI18nEntry(zhI18nCatalog[id], substitutions, options);
        if (official && official !== base) candidate = official;
      }
      if (!hasCjkPattern.test(candidate)) {
        const templateOverride = strings[`i18n:${candidate}`];
        if (typeof templateOverride === 'string' && templateOverride) return templateOverride;
        const translated = translate(candidate);
        if (translated) return translated;
      }
      return candidate;
    };
    try {
      i18n.getMessage = wrapped;
      nativeMenuHooks.push({ key: 'getMessage', original, wrapper: wrapped, kind: 'i18n', owner: i18n });
    } catch { /* Read-only chrome.i18n stays intact. */ }
  }
  function createWindowSnapshot(targetWindow) {
    const functions = [], objects = [];
    for (const key of Object.keys(targetWindow)) {
      const descriptor = Object.getOwnPropertyDescriptor(targetWindow, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) continue;
      const value = descriptor.value;
      if (typeof value === 'function') {
        const source = Function.prototype.toString.call(value);
        if (source.endsWith('{ [native code] }')) continue;
        const isClass = Boolean(value.prototype?.isReactComponent) || (source.charCodeAt(0) === 99 && /^class\b/.test(source));
        functions.push({key, original: value, source, isClass, writable: Boolean(descriptor.writable)});
      } else if (value && typeof value === 'object' && value.window !== value) {
        objects.push({key, value});
      }
    }
    return {functions, objects};
  }
  const SYMBOL_CACHE_STORAGE_KEY = '__agh_symbol_cache_v1';
  let symbolCacheHit = false;
  function getBundleCacheKey() {
    try {
      const src = document.querySelector?.('script[src*="/main.js"]')?.getAttribute?.('src');
      if (typeof src !== 'string' || !src.includes('/main.js')) return null;
      return `${src}|${VERSION}|${runtimeOptions?.contextOverridesEnabled === true ? 1 : 0}`;
    } catch {
      return null;
    }
  }
  function readSymbolCache(bundleCacheKey) {
    if (!bundleCacheKey) return null;
    try {
      const raw = window.localStorage?.getItem?.(SYMBOL_CACHE_STORAGE_KEY);
      if (typeof raw !== 'string' || !raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.v !== 1 || parsed.key !== bundleCacheKey) return null;
      if (!Array.isArray(parsed.f) || !Array.isArray(parsed.o)) return null;
      if (parsed.f.length === 0 && parsed.o.length === 0) return null;
      const c = parsed.counts;
      if (!c || typeof c.status !== 'number' || typeof c.menu !== 'number' || typeof c.prompt !== 'number' ||
          typeof c.terminal !== 'number' || typeof c.ring !== 'number' || typeof c.ctxF !== 'number' ||
          typeof c.ctxO !== 'number' || typeof c.ui !== 'number') {
        return null;
      }
      if (!parsed.mMap || typeof parsed.mMap !== 'object' || !parsed.uiMap || typeof parsed.uiMap !== 'object' || !Array.isArray(parsed.lexLinks)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }
  function writeSymbolCache(bundleCacheKey, result) {
    if (!bundleCacheKey || !result) return;
    const {counts, fnKeys, objKeys, mMap, uiMap, lexLinks} = result;
    if (fnKeys.length === 0 && objKeys.length === 0) return;
    if (counts.status === 0 && counts.menu === 0 && counts.prompt === 0 &&
        counts.terminal === 0 && counts.ring === 0 && counts.ctxF === 0 && counts.ctxO === 0) return;
    try {
      window.localStorage?.setItem?.(SYMBOL_CACHE_STORAGE_KEY, JSON.stringify({
        v: 1,
        key: bundleCacheKey,
        f: fnKeys,
        o: objKeys,
        mMap,
        uiMap,
        lexLinks,
        counts,
      }));
    } catch { /* Ignore quota or storage unavailability. */ }
  }
  function createCachedWindowSnapshot(targetWindow, cached) {
    const functions = [], objects = [];
    const seenF = new Set(), seenO = new Set();
    for (let i = 0; i < cached.f.length; i++) {
      const key = cached.f[i];
      if (typeof key !== 'string' || seenF.has(key)) continue;
      seenF.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(targetWindow, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      const value = descriptor.value;
      if (typeof value !== 'function') return null;
      const source = Function.prototype.toString.call(value);
      if (source.endsWith('{ [native code] }')) return null;
      const isClass = Boolean(value.prototype?.isReactComponent) || (source.charCodeAt(0) === 99 && /^class\b/.test(source));
      functions.push({key, original: value, source, isClass, writable: Boolean(descriptor.writable)});
    }
    for (let i = 0; i < cached.o.length; i++) {
      const key = cached.o[i];
      if (typeof key !== 'string' || seenO.has(key)) continue;
      seenO.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(targetWindow, key);
      if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
      const value = descriptor.value;
      if (!value || typeof value !== 'object' || value.window === value) return null;
      objects.push({key, value});
    }
    return {functions, objects};
  }
  function detectQuotaRingKey(windowSnapshot) {
    for (const entry of windowSnapshot.functions) {
      if (entry.isClass || entry.original === createContextRingView) continue;
      if (entry.source.includes('remainingFraction') && entry.source.includes('quota-progress-circle')) return entry.key;
    }
    return null;
  }
  function runNativeInstallers(windowSnapshot, symbolCache = null) {
    const hookStart = nativeMenuHooks.length;
    const ringKey = detectQuotaRingKey(windowSnapshot);
    const ctxFound = contextRings.bindNativeGlobals(windowSnapshot) ?? {functionKeys: [], objectKeys: []};
    const menuFnKeys = installNativeMenuHooks(windowSnapshot) ?? [];
    statusFormatters = installStatusFormatters({
      strings,
      translate,
      windowSnapshot,
      symbolCache,
      onMarketplaceQuery: () => { if (!stopped) requestMarketplaceIfNeeded(); },
      register: (key, original, wrapper, kind, owner) => nativeMenuHooks.push({key, original, wrapper, kind, owner}),
    });
    const addedHooks = nativeMenuHooks.slice(hookStart);
    const counts = {
      status: statusFormatters?.count ?? 0,
      ui: statusFormatters?.uiKeys?.length ?? 0,
      menu: addedHooks.filter(h => h.kind === 'menu').length,
      prompt: addedHooks.filter(h => h.kind === 'default-prompt').length,
      terminal: addedHooks.filter(h => h.kind === 'terminal-snapshot').length,
      ring: ringKey ? 1 : 0,
      ctxF: ctxFound.functionKeys.length,
      ctxO: ctxFound.objectKeys.length,
    };
    const discovered = statusFormatters?.discoveredSymbols;
    const fnSet = new Set([
      ...(discovered?.functions ?? []),
      ...menuFnKeys,
      ...ctxFound.functionKeys,
    ]);
    if (ringKey) fnSet.add(ringKey);
    const objSet = new Set([
      ...(discovered?.objects ?? []),
      ...ctxFound.objectKeys,
    ]);
    return {
      counts,
      fnKeys: [...fnSet],
      objKeys: [...objSet],
      mMap: discovered?.mMap ?? {},
      uiMap: discovered?.uiMap ?? {},
      lexLinks: discovered?.lexLinks ?? [],
      cacheMismatch: Boolean(statusFormatters?.cacheMismatch),
      hookStart,
    };
  }
  function rollbackNativeInstallers(hookStart) {
    for (let i = nativeMenuHooks.length - 1; i >= hookStart; i--) {
      const hook = nativeMenuHooks[i];
      const owner = hook.owner || window;
      if (owner[hook.key] === hook.wrapper) owner[hook.key] = hook.original;
    }
    nativeMenuHooks.length = hookStart;
    statusFormatters = null;
    contextRings.resetNativeGlobals?.();
  }
  function symbolCountsMatch(actual, expected) {
    return Boolean(expected) &&
      actual.status === expected.status &&
      actual.ui === expected.ui &&
      actual.menu === expected.menu &&
      actual.prompt === expected.prompt &&
      actual.terminal === expected.terminal &&
      actual.ring === expected.ring &&
      actual.ctxF === expected.ctxF &&
      actual.ctxO === expected.ctxO;
  }
  const MARKETPLACE_VIEW_SELECTOR = [
    '[data-testid="customizations-marketplace"]',
    '[data-testid="customization-card"]',
    '[data-testid="plugin-detail-footer"]',
    '[data-testid="plugin-suggested-prompt-row"]',
    '[data-testid="plugin-sidecar-modal"]',
    '[id*="plugin-detail-tabpanel"]',
  ].join(',');
  function isMarketplaceRoute() {
    const pathname = window.location?.pathname ?? '';
    return typeof pathname === 'string' && (pathname === '/customizations' || pathname.startsWith('/customizations/') || pathname.includes('marketplace'));
  }
  function findElementFiber(element) {
    if (!element || typeof element !== 'object') return null;
    const key = Object.keys(element).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    if (!key) return null;
    let fiber = element[key];
    let root = fiber;
    while (root?.return) root = root.return;
    if (root?.stateNode?.current && root.stateNode.current !== root && fiber?.alternate) fiber = fiber.alternate;
    return fiber || null;
  }
  function patchScopedTextNodes(root, lookup) {
    if (!root || typeof document.createTreeWalker !== 'function') return;
    let walker;
    try { walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); } catch { return; }
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      if (!el || !isTextAllowed(el)) continue;
      const previous = texts.get(node);
      const source = previous ? previous.original : node.data;
      const trimmed = source.trim();
      if (!trimmed) continue;
      const replacement = lookup(trimmed, el);
      if (typeof replacement !== 'string' || replacement === trimmed) continue;
      const translated = source.replace(trimmed, () => replacement);
      if (node.data === translated) continue;
      texts.set(node, {original: source, translated});
      node.data = translated;
    }
  }
  function refreshMarketplaceViews() {
    if (stopped || !document.body) return;
    let elements = [];
    try {
      const found = document.body.querySelectorAll?.(MARKETPLACE_VIEW_SELECTOR);
      if (found) elements = Array.from(found);
    } catch { /* Ignore unsupported selectors on minimal DOM shims. */ }
    if (!elements.length && isMarketplaceRoute() && document.body.firstElementChild) {
      elements = [document.body.firstElementChild];
    }
    const seenFibers = new Set();
    const updatedOwners = new Set();
    const detailRoute = /^\/customizations\/marketplaces\/antigravity-plugins-official\/plugins\/([^/]+)\/?$/.exec(window.location?.pathname ?? '');
    const detailRouteId = detailRoute ? `antigravity-plugins-official/plugin/${detailRoute[1]}` : null;
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const fiber = findElementFiber(el);
      if (!fiber) continue;
      let cursor = fiber, hops = 0, cardProps = null;
      while (cursor && hops < 80) {
        if (hops < 8 && !cardProps) {
          const p = cursor.memoizedProps;
          if (p?.search?.marketplace === 'antigravity-plugins-official' &&
              typeof p.search.id === 'string' && p.search.id.startsWith('antigravity-plugins-official/plugin/')) {
            cardProps = p;
          }
        }
        if (seenFibers.has(cursor)) {
          if (hops >= 8) break;
        } else {
          seenFibers.add(cursor);
          const stateNode = cursor.stateNode;
          if (stateNode && typeof stateNode.forceUpdate === 'function' && !updatedOwners.has(stateNode)) {
            updatedOwners.add(stateNode);
            try { stateNode.forceUpdate(); } catch { /* Ignore React update errors on unmounting fibers. */ }
          }
        }
        cursor = cursor.return;
        hops++;
      }
      if (cardProps) {
        const pluginId = cardProps.search.id;
        const exactCardMap = new Map();
        for (const field of ['name', 'description']) {
          const text = cardProps[field];
          if (typeof text !== 'string') continue;
          const key = `marketplace:${pluginId}:${field}:${text}`;
          const translated = Object.prototype.hasOwnProperty.call(strings, key) ? strings[key] : null;
          if (typeof translated === 'string' && translated !== text) exactCardMap.set(text.trim(), translated);
        }
        if (exactCardMap.size) patchScopedTextNodes(el, text => exactCardMap.get(text) ?? null);
      }
    }
    if (detailRouteId) {
      const detailFields = ['name', 'description', 'prompt', 'sidecar-name', 'sidecar-description', 'skill-name', 'skill-description', 'agent-description', 'rule-description', 'readme'];
      const targetRoots = elements.length ? elements : [document.body];
      for (let i = 0; i < targetRoots.length; i++) {
        patchScopedTextNodes(targetRoots[i], text => {
          for (let f = 0; f < detailFields.length; f++) {
            const key = `marketplace:${detailRouteId}:${detailFields[f]}:${text}`;
            if (Object.prototype.hasOwnProperty.call(strings, key)) return strings[key];
          }
          return null;
        });
      }
    }
  }
  const api={
    version:VERSION,
    contextOverridesEnabled:runtimeOptions?.contextOverridesEnabled === true,
    status:()=>({version:VERSION,active:!stopped,textNodes:texts.size,attributes:[...attributes.values()].reduce((n,m)=>n+m.size,0),batches,entries:Object.keys(strings).length,nativeMenuAdapters:nativeMenuHooks.filter(h=>h.kind==='menu').length,defaultPromptAdapters:nativeMenuHooks.filter(h=>h.kind==='default-prompt').length,statusAdapters:statusFormatters?.count??0,symbolCacheHit,contextUsage:contextRings.status(),chineseTitles:contextRings.titleStatus()}),
    setFallbackTitles:contextRings.setFallbackTitles,
    collectUnknown,
    mergeStrings(extra) {
      if (stopped || !extra || typeof extra !== 'object') return api.status();
      const incoming = extra.strings && typeof extra.strings === 'object' ? extra.strings : extra;
      let added = 0, addedMarketplace = false, needsReindex = false;
      const merged = Object.assign({}, strings);
      for (const [key, text] of Object.entries(incoming)) {
        if (typeof text !== 'string') continue;
        merged[key] = text;
        added++;
        if (key.startsWith('marketplace:')) addedMarketplace = true;
        else needsReindex = true;
      }
      if (!added) return api.status();
      strings = merged;
      if (needsReindex) {
        setStrings(strings);
        rebuildI18nCatalogCache();
      } else {
        if (addedMarketplace && translationIndex) translationIndex.hasMarketplace = true;
        translationIndex?.negativeCache?.clear();
      }
      statusFormatters?.setStrings(strings);
      if (!stopped && document.body) {
        pendingRoots.add(document.body);
        flush();
        if (addedMarketplace) refreshMarketplaceViews();
      }
      return api.status();
    },
    refresh(next) {
      if (stopped) return api.status();
      clearPending();restore();setStrings(next);rebuildI18nCatalogCache();statusFormatters?.setStrings(strings);
      if(document.body){pendingRoots.add(document.body);flush();if(translationIndex?.hasMarketplace)refreshMarketplaceViews();}
      return api.status();
    },
    uninstall() {
      stopped=true;
      clearPending();restore();contextRings.dispose();
      for(let i=nativeMenuHooks.length-1;i>=0;i--){const hook=nativeMenuHooks[i],owner=hook.owner||window;if(owner[hook.key]===hook.wrapper)owner[hook.key]=hook.original;}
      nativeMenuHooks.length=0;
      if(originalLang===null)document.documentElement?.removeAttribute('lang');else document.documentElement?.setAttribute('lang',originalLang);
      if(window.__antigravityChineseHelper===api)delete window.__antigravityChineseHelper;
      return {active:false};
    }
  };
  window.__antigravityChineseHelper=api;
  const start=()=>{
    bootListening = false;
    if(stopped || !document.documentElement || !document.body) return;
    if (!langCaptured) { originalLang = document.documentElement.getAttribute('lang'); langCaptured = true; }
    installI18nAdapter();
    const bundleCacheKey = getBundleCacheKey();
    const cached = bundleCacheKey ? readSymbolCache(bundleCacheKey) : null;
    let matchedCache = false;
    if (cached) {
      const cachedSnapshot = createCachedWindowSnapshot(window, cached);
      if (cachedSnapshot) {
        const result = runNativeInstallers(cachedSnapshot, cached);
        cachedSnapshot.functions.length = 0;
        cachedSnapshot.objects.length = 0;
        if (!result.cacheMismatch && symbolCountsMatch(result.counts, cached.counts)) {
          matchedCache = true;
        } else {
          rollbackNativeInstallers(result.hookStart);
        }
      }
    }
    if (!matchedCache) {
      const windowSnapshot = createWindowSnapshot(window);
      const result = runNativeInstallers(windowSnapshot);
      windowSnapshot.functions.length = 0;
      windowSnapshot.objects.length = 0;
      if (bundleCacheKey) writeSymbolCache(bundleCacheKey, result);
    }
    symbolCacheHit = matchedCache;
    if (runtimeOptions?.fallbackTitles === true) contextRings.setFallbackTitles(true);
    if (isMarketplaceRoute()) requestMarketplaceIfNeeded();
    document.documentElement.setAttribute('lang','zh-CN');
    pendingRoots.add(document.body);
    flush();
  };
  if(document.readyState==='loading') {
    if (document.documentElement) document.documentElement.setAttribute('lang','zh-CN');
    installI18nAdapter();
    prefetchI18nCatalog();
    bootListening = true;
    document.addEventListener('DOMContentLoaded',start,{once:true});
  } else start();
  return api;
})
