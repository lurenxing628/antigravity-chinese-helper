(function installSwarmChinese(dictionary) {
  'use strict';
  const VERSION = '0.3.50';
  const doc = window.document;
  if (window.location?.protocol !== 'plugin:' || !/^swarm--swarm_board-\d+$/.test(window.location?.hostname || '') || window.location?.pathname !== '/') {
    return null;
  }
  const isSwarmDomReady = () => Boolean(
    window.sidecar &&
    doc.getElementById('board')?.getAttribute('data-testid') === 'swarm-board' &&
    doc.getElementById('loading') &&
    doc.getElementById('empty')
  );
  const earlyBoot = !isSwarmDomReady();
  if (earlyBoot && (doc.readyState !== 'loading' || typeof doc.addEventListener !== 'function')) return null;

  let strings, normalizedStrings, stopped = false, activated = false, queued = false, needFullScan = true, needNonFeedScan = false, snapshot = null;
  let originalLang = null, langApplied = false, incrementalCount = 0, hasRemovals = false, feedScannedWithoutSnapshot = false, fallbackTimer = null;
  const dirtyRoots = new Set();
  const textRecords = new Map(), attributeRecords = new Map(), hiveHooks = [];
  const own = (value,key) => Object.prototype.hasOwnProperty.call(value,key);
  const normalize = value => value.trim().replace(/\s+/g,' ').replace(/[‘’]/g,"'").replace(/[“”]/g,'"');
  const setStrings = value => {
    strings = value?.strings || value || {};
    normalizedStrings = new Map();
    for (const [key,text] of Object.entries(strings)) {
      if (!key.startsWith('swarm-ui:')) continue;
      normalizedStrings.set(normalize(key),text);
    }
  };
  setStrings(dictionary);
  function phrase(key, values = {}, original = key) {
    const name = 'swarm-ui:'+key;
    const translated = own(strings,name) ? strings[name] : normalizedStrings.get('swarm-ui:'+normalize(key));
    return typeof translated === 'string' ? translated.replace(/\{([a-zA-Z]+)\}/g,(token,name) =>
      own(values,name) ? String(values[name]) : token) : original;
  }
  const exact = raw => phrase(raw,{},raw);
  function whole(raw, project) {
    const trimmed = raw.trim();
    if (!trimmed) return raw;
    const next = project(trimmed);
    return next === trimmed ? raw : raw.slice(0,raw.indexOf(trimmed))+next+raw.slice(raw.indexOf(trimmed)+trimmed.length);
  }
  function template(raw, pattern, key, names) {
    const match = pattern.exec(raw);
    if (!match) return raw;
    return phrase(key,Object.fromEntries(names.map((name,index) => [name,match[index+1]])),raw);
  }

  // Per-snapshot O(1) lookup caches so large swarms never do O(M^2) or O(M*N) scans.
  let snapCache = null;
  function getSnapCache() {
    if (snapCache && snapCache.snapshot === snapshot) return snapCache;
    const memberList = Array.isArray(snapshot?.members) ? snapshot.members : [];
    const messageList = Array.isArray(snapshot?.messages) ? snapshot.messages : [];
    const memberByName = new Map();
    const memberByConv = new Map();
    let coordinator = null;
    for (const member of memberList) {
      if (member?.name && !memberByName.has(member.name)) memberByName.set(member.name,member);
      if (member?.conversation_id && !memberByConv.has(member.conversation_id)) memberByConv.set(member.conversation_id,member);
      if (!coordinator && member?.role === 'coordinator') coordinator = member;
    }
    const messageBySeq = new Map();
    for (const message of messageList) {
      if (message && message.seq !== undefined) messageBySeq.set(String(message.seq),message);
    }
    const value = snapshot?.view?.json;
    const view = value && typeof value === 'object' ? value : null;
    const plan = !view && snapshot?.plan && typeof snapshot.plan === 'object' ? snapshot.plan : null;
    const workstreams = Array.isArray(view?.workstreams) ? view.workstreams.filter(item => item?.title) : [];
    const workstreamOwners = new Set();
    const workstreamShortLineIds = new Set();
    const attentionShortLineIds = new Set();
    const viewAlertTexts = new Set();
    const viewTaskTitles = new Set();
    const addAlertText = text => {
      if (typeof text !== 'string') return;
      viewAlertTexts.add(text);
      if (text.endsWith('.')) viewAlertTexts.add(text.slice(0,-1));
    };
    if (Array.isArray(view?.attention)) {
      for (const item of view.attention) {
        if (!item) continue;
        if (item.short?.line && item.id) attentionShortLineIds.add(item.id);
        if (typeof item.title === 'string') viewTaskTitles.add(item.title);
        if (typeof item.short?.title === 'string') viewTaskTitles.add(item.short.title);
        addAlertText(item.title); addAlertText(item.why); addAlertText(item.short?.title); addAlertText(item.short?.line);
      }
    }
    if (Array.isArray(view?.workstreams)) {
      for (const item of view.workstreams) {
        if (!item) continue;
        if (item.title && Array.isArray(item.owners)) for (const owner of item.owners) workstreamOwners.add(owner);
        if (item.short?.line && item.id) workstreamShortLineIds.add(item.id);
        if (typeof item.title === 'string') viewTaskTitles.add(item.title);
        if (typeof item.short?.title === 'string') viewTaskTitles.add(item.short.title);
        addAlertText(item.title); addAlertText(item.note); addAlertText(item.short?.title); addAlertText(item.short?.line);
      }
    }
    const viewThreadIds = new Set();
    const viewThreadTitles = new Set();
    if (Array.isArray(view?.threads)) {
      for (const thread of view.threads) {
        if (thread?.id) viewThreadIds.add(thread.id);
        if (thread?.title) viewThreadTitles.add(thread.title);
      }
    }
    const planThreadIds = new Set();
    const planThreadTitles = new Set();
    if (Array.isArray(plan?.threads)) {
      for (const thread of plan.threads) {
        if (thread?.id) planThreadIds.add(thread.id);
        if (thread?.title) planThreadTitles.add(thread.title);
      }
    }
    snapCache = {
      snapshot, memberList, messageList, memberByName, memberByConv, coordinator,
      hasDefaultCoordinator: memberByName.get('coordinator')?.role === 'coordinator',
      messageBySeq, view, plan, workstreams, workstreamOwners, workstreamShortLineIds,
      attentionShortLineIds, viewAlertTexts, viewTaskTitles,
      viewThreadIds, viewThreadTitles, planThreadIds, planThreadTitles,
      boardMessages: null, boardAuthors: null, briefCache: new Map(),
    };
    return snapCache;
  }
  let snapshotDomainsState = null;
  function computeSnapshotDomains(next) {
    if (!next) return null;
    const memberList = Array.isArray(next.members) ? next.members : [];
    let lead = null, hasDefaultCoord = false;
    for (const member of memberList) {
      if (!member) continue;
      if (!lead && member.role === 'coordinator') lead = member;
      if (member.name === 'coordinator' && member.role === 'coordinator') hasDefaultCoord = true;
    }
    const leadSig = lead
      ? `${lead.name || ''}|${lead.role || ''}|${lead.killed ? 1 : 0}|${lead.local === false ? 0 : 1}|${lead.owner?.label || ''}`
      : '';
    const hasViewJson = Boolean(next.view?.json && typeof next.view.json === 'object');
    return {
      feedSig: hasDefaultCoord ? '1' : '0',
      titleSig: `${next.title || ''}\0${next.id || ''}`,
      nonFeedSig: `${next.source?.label || ''}\0${next.source?.error || ''}\0${memberList.length}\0${leadSig}\0${hasDefaultCoord ? 1 : 0}\0${hasViewJson ? 1 : 0}`,
    };
  }
  function setSnapshot(next) {
    snapshot = next;
    snapCache = null;
    hiveThreadSource = null;
    nativeThreadCount = 0;
    snapshotDomainsState = computeSnapshotDomains(next);
  }

  const gifFrameSummary = raw => template(raw,/^(\d+) frames? · (.+)$/,'{count} frames · {size}',['count','size']);
  function gifReplayLabel(raw) {
    const title = /^(.*) graph replay$/.exec(raw)?.[1];
    return raw === 'Exported swarm graph replay' || !title ? exact(raw) : phrase('{title} graph replay',{title},raw);
  }
  function duration(raw) {
    for (const [pattern,key,names] of [
      [/^(\d+)s$/,'{seconds}s',['seconds']],
      [/^(\d+)m$/,'{minutes}m',['minutes']],
      [/^(\d+)h$/,'{hours}h',['hours']],
      [/^(\d+)d$/,'{days}d',['days']],
      [/^(\d+)m (\d+)s$/,'{minutes}m {seconds}s',['minutes','seconds']],
      [/^(\d+)h (\d+)m$/,'{hours}h {minutes}m',['hours','minutes']],
      [/^(\d+)d (\d+)h$/,'{days}d {hours}h',['days','hours']]
    ]) { const next = template(raw,pattern,key,names); if (next !== raw) return next; }
    if (normalizedStrings.size && /^\d+[dhms](?: \d+[dhms])*$/.test(raw)) {
      const units = { d: '天', h: '小时', m: '分钟', s: '秒' };
      return raw.split(' ').map(part => {
        const match = /^(\d+)([dhms])$/.exec(part);
        return match ? `${match[1]} ${units[match[2]]}` : part;
      }).join(' ');
    }
    return raw;
  }
  function elapsed(raw) {
    const match = /^(.+) ago$/.exec(raw);
    return match ? phrase('{duration} ago',{duration:duration(match[1])},raw) : duration(raw);
  }
  function ui(raw) {
    const keys = { 'The team':'team',Coordinator:'lead',Blocked:'blocked',Running:'running','Planned next':'planned',Done:'done',
      Goal:'goal',Threads:'threads',Now:'now',Progress:'progress','Compare with now':'compare','Open full timeline':'expand',
      'Nothing blocked':'none_blocked','Nothing running':'none_running','Nothing planned':'none_planned',Reply:'reply',Open:'open',
      'Needs you':'needs','Waiting on @coordinator':'waiting',Stuck:'stuck','Nothing waiting':'none_waiting',
      'Nothing stuck':'none_stuck','Nothing needs you':'none_needs' };
    const custom = window.SwarmHive?.viewCopy?.ui;
    // A narrator can supply a caption identical to a different built-in label.
    if (custom && (own(keys,raw) && custom[keys[raw]] || Object.values(custom).includes(raw))) return raw;
    if (/^\+\d+ more$/.test(raw)) return custom?.more ? raw : template(raw,/^\+(\d+) more$/,'+{count} more',['count']);
    return exact(raw);
  }
  const members = () => getSnapCache().memberList;
  const nativeRole = member => member.role && member.role !== 'worker' ? member.role :
    /^(narrator|monitor)(?:-\d+)?$/.exec(member.name || '')?.[1] || member.role || '';
  // Hive derives its last posts and briefs from this same non-system board.
  function boardMessages() {
    const cache = getSnapCache();
    if (!cache.boardMessages) {
      const list = [];
      const authors = new Set();
      for (const message of cache.messageList) {
        const member = cache.memberByName.get(message.agent);
        if (!member?.roleWorker && !member?.narrator && !(message.control && typeof message.control === 'object')) {
          list.push(message);
          if (message.agent) authors.add(message.agent);
        }
      }
      cache.boardMessages = list;
      cache.boardAuthors = authors;
    }
    return cache.boardMessages;
  }
  function hasBoardAuthor(name) {
    boardMessages();
    return getSnapCache().boardAuthors.has(name);
  }
  function hasCoordinatorBrief(name) {
    const cache = getSnapCache();
    if (cache.briefCache.has(name)) return cache.briefCache.get(name);
    const lead = cache.coordinator?.name;
    let result = false;
    if (lead) {
      const match = new RegExp('^@'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\b');
      const post = boardMessages().find(message => message.agent === lead && match.test(String(message.text || '')));
      if (post) {
        // Presence of an @mention alone is not a title: Hive removes these brief
        // introductions before choosing its missing-title fallback.
        let text = String(post.text).replace(/^@\S+[\s,:]*/,'').replace(/\*\*([^*]+)\*\*/g,'$1').split(/(?<=[.!?])\s|\n/)[0];
        text = text.replace(/\s*\((?:you\b|your\b)[^)]*\)/gi,'').replace(/\s*\((?:you\b|your\b)[^)]*$/gi,'')
          .replace(/^(?:you\s+(?:are|own|handle|drive|run|lead|manage)|your\s+(?:role|job|task|assignment|goal|focus)\s+is(?:\s+to)?|assignment\s*:|role\s*:|task\s*:)\s*/i,'')
          .replace(/^(?:the|a|an|this\s+swarm's)\s+/i,'');
        result = Boolean(text.replace(/\s+/g,' ').trim().replace(/[,;:.]+$/,''));
      }
    }
    cache.briefCache.set(name,result);
    return result;
  }
  const memberName = name => name === 'coordinator' && getSnapCache().hasDefaultCoordinator ? exact('coordinator') : name;
  const memberLabel = raw => raw.startsWith('@') ? '@'+memberName(raw.slice(1)) : memberName(raw);
  // Hive uses the coordinator alias internally even when the lead has a custom name.
  const hiveMember = name => name === 'coordinator' ? exact(name) : name;
  function waitingLabel(raw) {
    const wait = /^Waiting on @(.+)$/.exec(raw);
    if (wait) return phrase('Waiting on @{name}',{name:hiveMember(wait[1])},raw);
    return template(raw,/^Waiting on (\d+)$/,'Waiting on {count}',['count']);
  }
  function nativeAttribute(element,name) {
    const current = element?.getAttribute(name), record = element && attributeRecords.get(element)?.get(name);
    return record && current === record.translated ? record.original : current;
  }
  function taskOwner(element) {
    const row = element.closest('.o2-runrow,li,.o2-card');
    const badge = row?.querySelector('.o2-wchip'), who = row?.querySelector('.o2-who')?.childNodes?.[0];
    const record = who && textRecords.get(who);
    const name = nativeAttribute(badge,'title')?.slice(1) ||
      (record && who.data === record.translated ? record.original : who?.data)?.trim().replace(/^@/,'');
    return name === 'coordinator' ? getSnapCache().coordinator?.name || name : name;
  }
  const boardActions = ['Waiting for posts','Reading the board','Posting to the board'];
  function memberText(raw,name) {
    const member = getSnapCache().memberByName.get(name);
    const hasActivity = member?.status === 'working' && member.activity;
    if (raw === 'No posts yet' && member && !hasActivity && !hasBoardAuthor(name)) return exact(raw);
    return member?.status === 'working' && member.activityKind === 'tool' && raw === member.activity &&
      boardActions.includes(raw) ? exact(raw) : raw;
  }
  function liveActivity(raw,element) {
    const tip = nativeAttribute(element.parentElement,'title');
    return boardActions.includes(raw) && (tip === 'Latest action: '+raw || tip?.startsWith('Latest action: '+raw+'\n')) ? exact(raw) : raw;
  }
  function liveTip(raw) {
    const match = /^(Thinking|Latest action): ([^\n]*)([\s\S]*)$/.exec(raw);
    if (!match) return raw;
    const text = match[1] === 'Latest action' && boardActions.includes(match[2]) ? exact(match[2]) : match[2];
    return phrase(match[1]+': {text}',{text},match[1]+': '+match[2])+match[3];
  }
  function hasSuppliedMemberTitle(name) {
    if (!snapshot) return true;
    const cache = getSnapCache(), task = cache.plan?.tasks?.[name];
    return Boolean(typeof task === 'string' && task.trim()) ||
      cache.workstreamOwners.has(name) || hasCoordinatorBrief(name);
  }
  function isFallbackTask(name) {
    return Boolean(snapshot && name && !getSnapCache().workstreams.length && !hasSuppliedMemberTitle(name));
  }
  function systemAlert(raw, name, replySlot = false) {
    const cache = getSnapCache();
    // Hive clips the trailing period when showing short cards.
    if (cache.viewAlertTexts.has(raw)) return raw;
    const lead = cache.coordinator;
    if (replySlot && lead?.replied && !lead.killed && lead.status === 'waiting' && (!name || name === lead.name) &&
      ['The coordinator is waiting for your reply','Answer it in the coordinator chat','Waiting for your reply in chat'].includes(raw)) return exact(raw);
    for (const item of snapshot?.systemAttention || []) {
      if (name && item.member !== name) continue;
      const custom = window.SwarmHive?.viewCopy?.items?.[item.id];
      if (custom?.title || custom?.line) continue;
      const key = item.kind === 'quota' ? '@{name} ran out of quota' : item.kind === 'stuck' ? '@{name} looks stuck' : '@{name} hit an error';
      const title = key.replace('{name}',() => item.member);
      const detail = text => {
        const source = item.member+': last step failed';
        if (text === source && item.text === source+' ('+(item.kind === 'quota' ? 'quota' : 'error')+')')
          return phrase('{name}: last step failed',{name:item.member},text);
        return item.kind === 'stuck' && text === item.text ? systemText(text) : text;
      };
      if (raw === title) return phrase(key,{name:item.member},raw);
      if (raw.startsWith(title+' — ')) return phrase(key,{name:item.member},title)+' — '+detail(raw.slice(title.length+3));
      if (raw === item.member+': last step failed' || (item.kind === 'stuck' && raw === item.text)) return detail(raw);
    }
    return raw;
  }
  function taskText(raw, element) {
    if (!snapshot) return raw;
    if (getSnapCache().viewTaskTitles.has(raw)) return raw;
    // These titles are data. Only the source's proven missing-title fallback is UI.
    if (raw === 'Task') {
      if (isFallbackTask(taskOwner(element))) return exact(raw);
    }
    return systemAlert(raw,null,element.matches('.o2-askb > b,.o2-cb > b'));
  }
  function taskNote(raw, element) {
    const notice = systemAlert(raw,null,element.matches('.o2-cb > p'));
    if (notice !== raw) return notice;
    const cache = getSnapCache();
    if (!snapshot || cache.workstreams.length) return raw;
    const name = taskOwner(element);
    if (window.SwarmHive?.viewCopy?.items?.[name]?.line ||
      cache.workstreamShortLineIds.has(name) || cache.attentionShortLineIds.has(name)) return raw;
    return memberText(raw,name);
  }
  function memberStatus(raw, element) {
    const row = element.closest('.o2-mrow');
    if (raw.startsWith('→ @')) return '→ '+memberLabel(raw.slice(2));
    if (row?.matches('.coord') || element.matches('.info,.warn,.bad')) return element.matches('.warn') && raw.startsWith('Waiting on @') ? waitingLabel(raw) : ui(raw);
    const name = row?.getAttribute('data-open-member');
    const member = getSnapCache().memberByName.get(name);
    if (raw === 'Retired' && member?.killed && !hasSuppliedMemberTitle(name)) return exact(raw);
    return raw === 'Task' && isFallbackTask(name) ? exact(raw) : raw;
  }
  function memberNow(raw, element) {
    const name = element.closest('.o2-mrow')?.getAttribute('data-open-member');
    const member = getSnapCache().memberByName.get(name);
    const owned = memberText(raw,name);
    if (owned !== raw) return owned;
    return member ? systemAlert(raw,name,element.closest('.o2-mrow')?.matches('.coord.needs_you')) : raw;
  }
  function leadNow(raw) {
    if (window.SwarmHive?.viewCopy?.lead?.doing) return raw;
    const lead = getSnapCache().coordinator;
    return lead ? memberText(raw,lead.name) : raw;
  }
  function headlineFallback(raw, element) {
    if (!snapshot || !['Waiting for the first post.','Waiting for the first post'].includes(raw)) return raw;
    const {view,plan} = getSnapCache(), goal = view?.goal || plan?.goal;
    if (view?.headline || plan?.goal?.line || boardMessages().length) return raw;
    if (element.matches('.o2-goal > b') && goal?.title) return raw;
    // Running summaries prefer an explicit summary, then the headline unless
    // the goal already contains it. A different goal does not own this fallback.
    if (element.matches('.o2-runsum') && (view?.running_summary ||
      goal?.title === 'Waiting for the first post.' || goal?.line === 'Waiting for the first post.')) return raw;
    return exact(raw);
  }
  function threadTitle(raw, element) {
    if (!snapshot) return raw;
    const id = element.closest('[data-o2t]')?.getAttribute('data-o2t');
    const cache = getSnapCache();
    // The native synthetic threads for asks and issues have no toggle or id.
    if (!id && element.closest('.o2-thh') && !cache.viewThreadTitles.has(raw) &&
      !cache.planThreadTitles.has(raw) && ['Needs you','Stuck','Waiting on @coordinator'].includes(raw)) return ui(raw);
    if (!['t-asks','t-other'].includes(id) || cache.viewThreadIds.has(id) || cache.planThreadIds.has(id)) return raw;
    return ['Needs you','Other','Tasks'].includes(raw) ? exact(raw) : raw;
  }
  function sourceText(raw) {
    let next = template(raw,/^([\s\S]+) · (\d+) machines?$/,'{source} · {count} machines',['source','count']);
    if (next === raw) next = template(raw,/^([\s\S]+) · (reconnecting|connecting|unavailable)$/,'{source} · {status}',['source','status']);
    if (next !== raw && snapshot?.source && !snapshot.source.label) next = next.replace('Remote',() => exact('Remote'));
    // Status is a native enum in this slot, while the source label is data.
    if (/ · (reconnecting|connecting|unavailable)$/.test(raw)) {
      const match = /^([\s\S]+) · (reconnecting|connecting|unavailable)$/.exec(raw);
      return phrase('{source} · {status}',{source:snapshot?.source && !snapshot.source.label ? exact('Remote') : match[1],status:exact(match[2])},raw);
    }
    return next;
  }
  function sourceError(raw) {
    const missing = /^board CLI not found \(([\s\S]*)\)(?:; set ([\s\S]+))?$/.exec(raw);
    if (missing) return phrase('board CLI not found ({command})',{command:missing[1]},'board CLI not found ('+missing[1]+')')+
      (missing[2] ? phrase('; set {variable}',{variable:missing[2]},'; set '+missing[2]) : '');
    const exited = /^swarm watcher exited \(([\s\S]+)\)$/.exec(raw);
    return exited ? phrase('swarm watcher exited ({reason})',{reason:exited[1]},raw) :
      raw === 'swarm watcher exited' ? exact(raw) : raw;
  }
  function sourceTip(raw) {
    const match = /^Shared ([^\n]+) board ([^\n]*)([\s\S]*)$/.exec(raw);
    if (!match) return raw;
    const label = snapshot?.source && !snapshot.source.label ? exact('Remote') : match[1];
    let rest = match[3];
    const error = snapshot?.source?.error;
    if (error && rest.endsWith('\nError: '+error)) rest = rest.slice(0,-('\nError: '+error).length)+'\n'+phrase('Error: {detail}',{detail:sourceError(error)},'Error: '+error);
    return phrase('Shared {source} board {id}',{source:label,id:match[2]},'Shared '+match[1]+' board '+match[2])+rest;
  }
  function memberMeta(raw, element) {
    const name = element.closest('.o2-mrow')?.getAttribute('data-open-member');
    const member = getSnapCache().memberByName.get(name);
    if (!member?.posts || hasBoardAuthor(name)) return raw;
    const match = /^(.*?)(\d+) posts?$/.exec(raw);
    return match && Number(match[2]) === member.posts ? match[1]+phrase('{count} posts',{count:match[2]},match[2]+' posts') : raw;
  }
  function chipName(raw, element) {
    const name = element.closest('[data-agent]')?.getAttribute('data-agent');
    return name && raw === name+' (you)' ? phrase('{name} (you)',{name:memberName(name)},raw) : raw === name ? memberName(name) : raw;
  }
  function chipTip(raw, element) {
    const name = element.getAttribute('data-agent');
    const member = getSnapCache().memberByName.get(name);
    const match = /^([\s\S]+) · (Active|Waiting|Killed) · (\d+) posts?\n(Hidden from the board; click to show|Click to hide from the board)$/.exec(raw);
    if (!match) return raw;
    let prefix = match[1];
    if (member) {
      const role = nativeRole(member), suffix = ' · '+role+(member.model ? ' · '+member.model : '');
      if (prefix.endsWith(suffix)) prefix = prefix.slice(0,-suffix.length)+' · '+exact(role)+(member.model ? ' · '+member.model : '');
    }
    if (name && prefix.startsWith(name+' (you)')) prefix = phrase('{name} (you)',{name:memberName(name)},name+' (you)')+prefix.slice((name+' (you)').length);
    else if (name && (prefix === name || prefix.startsWith(name+' · '))) prefix = memberName(name)+prefix.slice(name.length);
    return prefix+' · '+exact(match[2])+' · '+phrase('{count} posts',{count:match[3]},match[3]+' posts')+'\n'+exact(match[4]);
  }
  // The hub and the synthetic cells have fixed names. Every plan/narrator
  // thread keeps its own title, including a real thread named "Other" or "Done".
  let hiveThreadSource, nativeThreadCount = 0;
  function hiveCellLabel(raw,cell) {
    const slot = cell?.getAttribute('data-c');
    if (slot == null) return raw;
    if (slot === '-1') return raw === 'Coordinator' ? exact(raw) : raw;
    if (!snapshot) return raw;
    const view = snapshot.view?.json, threads = (view ?? snapshot.plan)?.threads;
    if (threads !== hiveThreadSource) {
      hiveThreadSource = threads;
      nativeThreadCount = Array.isArray(threads) ? Math.min(400,threads.filter(t =>
        t?.title && Array.isArray(view ? t.workstreams : t.tasks)).length) : 0;
    }
    if (nativeThreadCount) return Number(slot) === nativeThreadCount && raw === 'Other' ? exact(raw) : raw;
    return ['Working','Waiting','Resting','Done'].includes(raw) ? exact(raw) : raw;
  }
  function hiveCellTip(raw,cell) {
    const match = /^([\s\S]+) · (\d+ of \d+ done|\d+\/\d+ done|\d+|no tasks)(?: · ([\s\S]+))?$/.exec(raw);
    if (!match) return raw;
    const title = hiveCellLabel(match[1],cell);
    let tail = match[3];
    if (tail) tail = cell.getAttribute('data-c') === '-1'
      ? window.SwarmHive?.viewCopy?.ui?.needs ? tail : exact(tail)
      : tail.replace(/@coordinator(?=,|\s|$)/g,() => '@'+hiveMember('coordinator'));
    return [title,hiveCount(match[2]),tail].filter(Boolean).join(' · ');
  }
  function hiveCount(raw) {
    const done = /^(\d+)(?: of |\/)(\d+) done$/.exec(raw);
    if (done) return phrase('{done} of {total} tasks done',{done:done[1],total:done[2]},raw);
    const count = /^(\d+) (bees?|working|waiting|stuck|done)$/.exec(raw);
    return count ? phrase('{count} '+(count[2] === 'bee' ? 'bees' : count[2]),{count:count[1]},raw) : exact(raw);
  }
  function hiveStatus(raw,element) {
    if (element?.matches('.needs') && window.SwarmHive?.viewCopy?.ui?.needs) return raw;
    const work = /^Working for @(.+)$/.exec(raw);
    if (work) return phrase('Working for @{name}',{name:hiveMember(work[1])},raw);
    const waiting = waitingLabel(raw);
    return waiting === raw ? exact(raw) : waiting;
  }
  function hiveBeeTip(raw,element) {
    const name = element.getAttribute('data-n');
    if (!name || !raw.startsWith('@'+name+' · ')) return raw;
    const parts = raw.slice(name.length+4).split(' · ');
    const status = hiveStatus(parts.pop(),element);
    if (parts.length === 1 && parts[0] === 'Task' && isFallbackTask(name)) parts[0] = exact('Task');
    return ['@'+hiveMember(name), ...parts, status].join(' · ');
  }
  // Native writes one SVG title per cell, followed by a separate layer of
  // visible text rows. Associate each consecutive group of title rows with its
  // cell once per scan; the hub has a title row only at full size.
  function hiveTitleRows(nodes, svgs) {
    for (const svg of svgs) {
      const size = svg.closest('.hv')?.getAttribute('data-size');
      if (size !== 'full' && size !== 'mid') continue;
      const cells = [...svg.querySelectorAll('.hv-cell')].filter(cell => size === 'full' || cell.getAttribute('data-c') !== '-1');
      const groups = [];
      let group = [];
      for (const element of svg.querySelectorAll('.hv-t,.hv-n')) {
        if (element.matches('.hv-t')) group.push(element);
        else if (group.length) { groups.push(group); group = []; }
      }
      if (cells.length !== groups.length) continue;
      groups.forEach((rows,index) => {
        // Fixed cell labels are a single word; longer labels are user prose.
        if (rows.length !== 1) return;
        const element = rows[0], node = element.childNodes[0];
        if (node?.nodeType === 3) nodes.set(node,{order:Infinity,element,project:raw => hiveCellLabel(raw,cells[index])});
      });
    }
  }
  function graphTip(raw, element) {
    const direct = /^([\s\S]+) → ([\s\S]+): (\d+) direct$/.exec(raw);
    const edge = /^([\s\S]+) → ([\s\S]+): (\d+) direct, (\d+) via @all$/.exec(raw);
    if (edge) return phrase('{from} → {to}: {direct} direct, {broadcast} via @all',{from:memberName(edge[1]),to:memberName(edge[2]),direct:edge[3],broadcast:edge[4]},raw);
    if (direct) return phrase('{from} → {to}: {count} direct',{from:memberName(direct[1]),to:memberName(direct[2]),count:direct[3]},raw);
    const conv = element.parentElement?.getAttribute('data-conv');
    const member = getSnapCache().memberByConv.get(conv);
    if (!member) return template(raw,/^([\s\S]+) \(not on the roster\)$/,'{name} (not on the roster)',['name']);
    if (typeof member.role !== 'string') return raw;
    const prefix = member.name+' · '+member.role+(member.model ? ' · '+member.model : '')+' · ';
    if (!raw.startsWith(prefix)) return raw;
    const match = /^(Active|Waiting|Killed|) · (\d+) steps · (\d+) posts · (\d+) unread([\s\S]*)$/.exec(raw.slice(prefix.length));
    if (!match) return raw;
    let tail = match[5];
    tail = tail.replace(/^ · (\d+) unaddressed/,(_,count) => ' · '+phrase('{count} unaddressed',{count},count+' unaddressed'));
    if (member.owner?.label) tail = tail.replace('\non '+member.owner.label,() => '\n'+phrase('on {machine}',{machine:member.owner.label},'on '+member.owner.label));
    if (tail.endsWith('\nClick to open conversation')) tail = tail.slice(0,-'\nClick to open conversation'.length)+'\n'+exact('Click to open conversation');
    return memberName(member.name)+' · '+exact(member.role)+(member.model ? ' · '+member.model : '')+' · '+exact(match[1])+' · '+
      phrase('{steps} steps · {posts} posts · {unread} unread',{steps:match[2],posts:match[3],unread:match[4]},match[2]+' steps · '+match[3]+' posts · '+match[4]+' unread')+tail;
  }
  function filterOption(raw, element) {
    const value = element.getAttribute('value') ?? '';
    const id = element.parentElement?.id;
    if (!value || ['@none','@all'].includes(value)) return exact(raw);
    if (id === 'f-channel' && value === 'main' && raw === '#main') return '#'+exact('main');
    if (id === 'f-agent' && raw === 'From '+value) return phrase('From {name}',{name:memberName(value)},raw);
    if (id === 'f-mention' && raw === 'To '+value) return phrase('To {name}',{name:memberName(value)},raw);
    return id === 'f-channel' && raw === '#'+value+' (archived)' ? phrase('#{channel} (archived)',{channel:value},raw) : raw;
  }
  function channelTip(raw) {
    for (const [pattern,key,names] of [
      [/^#([\s\S]+) is archived: this addresses nobody$/,'#{channel} is archived: this addresses nobody',['channel']],
      [/^Everyone in #([\s\S]+)$/,'Everyone in #{channel}',['channel']],
      [/^Posted in #([\s\S]+); click to show only #\1$/,'Posted in #{channel}; click to show only #{channel}',['channel']]
    ]) { const next = template(raw,pattern,key,names); if (next !== raw) return next; }
    if (raw === 'main: the whole swarm reads it' || raw === 'Posts in every channel') return exact(raw);
    const lines = raw.split('\n');
    return lines.map((line,index) => index && line.startsWith('created by ') ? phrase('created by {name}',{name:line.slice(11)},line) :
      index && line === 'archived' ? exact(line) : line).join('\n');
  }
  function frameReason(raw) {
    if (raw.startsWith('error: ')) return phrase('error: {detail}',{detail:raw.slice(7)},raw);
    return template(raw,/^no (READY|RENDERED) within (\d+)s$/,'no {event} within {seconds}s',['event','seconds']) !== raw
      ? template(raw,/^no (READY|RENDERED) within (\d+)s$/,'no {event} within {seconds}s',['event','seconds']) : exact(raw);
  }
  function overviewText(raw) {
    let match = /^paused: (quota|error)$/.exec(raw);
    if (match) return phrase('paused: {reason}',{reason:exact(match[1])},raw);
    match = /^read #(\d+)(?: · updated (.+))?$/.exec(raw);
    if (match) return phrase('read #{sequence}',{sequence:match[1]},'read #'+match[1])+
      (match[2] ? ' · '+phrase('updated {time}',{time:elapsed(match[2])},'updated '+match[2]) : '');
    match = /^Last change: “([\s\S]*)”$/.exec(raw);
    if (match) return phrase('Last change: “{text}”',{text:match[1]},raw);
    const prefix = "overview · from the narrator's notes";
    if (raw.startsWith(prefix+' · ')) {
      let reason = raw.slice(prefix.length+3);
      const failure = /^the narrator's view failed \(([\s\S]*)\)$/.exec(reason);
      reason = failure ? phrase("the narrator's view failed ({reason})",{reason:frameReason(failure[1])},reason) : exact(reason);
      return exact(prefix)+' · '+reason;
    }
    return exact(raw);
  }
  function overviewTip(raw) {
    let next = template(raw,/^The narrator's last step failed: ([\s\S]*)$/,"The narrator's last step failed: {detail}",['detail']);
    if (next !== raw) return next;
    next = template(raw,/^(\d+) posts? since the view was updated$/,'{count} posts since the view was updated',['count']);
    if (next !== raw) return next;
    return template(raw,/^Narrator read up to #(\d+) of (\d+)$/,'Narrator read up to #{read} of {total}',['read','total']) !== raw
      ? template(raw,/^Narrator read up to #(\d+) of (\d+)$/,'Narrator read up to #{read} of {total}',['read','total']) : exact(raw);
  }
  function systemText(raw) {
    const failed = /^([\s\S]+): last step failed \((quota|error)\)$/.exec(raw);
    if (failed) return phrase('{name}: last step failed ({reason})',{name:failed[1],reason:exact(failed[2])},raw);
    const stuck = /^([\s\S]+): no progress, and not waiting on the board(?: for ([\dhms ]+))?$/.exec(raw);
    if (stuck) {
      if (stuck[2]) {
        const dur = duration(stuck[2].trim());
        const full = phrase('{name}: no progress, and not waiting on the board for {duration}',{name:stuck[1],duration:dur},'');
        if (full) return full;
        if (normalizedStrings.size) return `${stuck[1]}：已连续 ${dur} 无进展，且未在留言板等待消息`;
        return raw;
      }
      return phrase('{name}: no progress, and not waiting on the board',{name:stuck[1]},raw);
    }
    return raw;
  }
  function earlierPostsText(raw) {
    for (const [pattern,key,names] of [
      [/^Show (\d+) earlier posts? \((\d+) older\)$/,'Show {count} earlier posts ({older} older)',['count','older']],
      [/^Loading earlier posts… \((\d+) older\)$/,'Loading earlier posts… ({older} older)',['older']],
      [/^Retry loading (\d+) earlier posts?$/,'Retry loading {count} earlier posts',['count']],
      [/^Loading (\d+) earlier posts?\.$/,'Loading {count} earlier posts.',['count']],
      [/^(\d+) earlier posts? could not be loaded\.$/,'{count} earlier posts could not be loaded.',['count']]
    ]) {
      const next = template(raw,pattern,key,names);
      if (next !== raw) return next;
    }
    return exact(raw);
  }
  function toastText(raw) {
    const remote = members().find(member => member.local === false && raw === `${member.name} runs on ${member.owner?.label || 'another machine'}; open it there.`);
    if (remote) return phrase('{name} runs on {machine}; open it there.',{name:remote.name,machine:remote.owner?.label || exact('another machine')},raw);
    for (const [pattern,key,names] of [
      [/^Post #(\d+) was not found$/,'Post #{sequence} was not found',['sequence']],
      [/^Exported (.+) \((\d+) frames?, (.+)\)$/,'Exported {filename} ({count} frames, {size})',['filename','count','size']],
      [/^GIF ready \((\d+) frames?, (.+)\) — right-click image to save\.$/,'GIF ready ({count} frames, {size}) — right-click image to save.',['count','size']],
      [/^Copied "([\s\S]*)"\. Paste it in the chat\.$/,'Copied "{text}". Paste it in the chat.',['text']],
      [/^Type "([\s\S]*)" in the chat\.$/,'Type "{text}" in the chat.',['text']],
      [/^Opening ([\s\S]*)'s conversation needs the app\.$/,"Opening {name}'s conversation needs the app.",['name']],
      [/^Copied “([\s\S]*)”\. Paste it to the coordinator and say what you want changed\.$/,'Copied “{text}”. Paste it to the coordinator and say what you want changed.',['text']],
      [/^Tell the coordinator: “([\s\S]*) …”$/,'Tell the coordinator: “{text} …”',['text']],
      [/^Copied “([\s\S]*)”\. Paste it to the coordinator on ([\s\S]*)\.$/,'Copied “{text}”. Paste it to the coordinator on {machine}.',['text','machine']],
      [/^Tell it “([\s\S]*) …” to the coordinator on ([\s\S]*)\.$/,'Tell it “{text} …” to the coordinator on {machine}.',['text','machine']]
    ]) {
      const match = pattern.exec(raw);
      if (!match) continue;
      const values = Object.fromEntries(names.map((name,index) => [name,match[index+1]]));
      const lead = getSnapCache().coordinator;
      if (values.machine === 'its machine' && lead?.local === false && !lead.owner?.label) values.machine = exact('its machine');
      const next = phrase(key,values,raw);
      if (next !== raw) return next;
    }
    return exact(raw);
  }
  function countText(raw) {
    if (raw.startsWith('Now · ') && window.SwarmHive?.viewCopy?.ui?.now) return raw;
    const waiting = /^(\d+) waiting on @(.+)$/.exec(raw);
    if (waiting) return phrase('{count} waiting on @{name}',{count:waiting[1],name:hiveMember(waiting[2])},raw);
    for (const [pattern,key,names] of [
      [/^(\d+) of (\d+)$/,'{done} of {total}',['done','total']],
      [/^(\d+) of (\d+) tasks done$/,'{done} of {total} tasks done',['done','total']],
      [/^(\d+) needs? you$/,'{count} need you',['count']],
      [/^(\d+) blocked$/,'{count} blocked',['count']],
      [/^(\d+) threads? open$/,'{count} threads open',['count']],
      [/^(\d+) active$/,'{count} active',['count']],
      [/^(\d+) in review$/,'{count} in review',['count']],
      [/^(\d+) stuck$/,'{count} stuck',['count']],
      [/^Up next · (\d+)$/,'Up next · {count}',['count']],
      [/^(\d+) posts?$/,'{count} posts',['count']],
      [/^Now · (\d+) \/ (\d+)$/,'Now · {index} / {total}',['index','total']],
      [/^last seen (\d+)([mhd]) ago$/,'last seen {count}{unit} ago',['count','unit']]
    ]) {
      if (key === 'last seen {count}{unit} ago') {
        const match = pattern.exec(raw);
        if (match) {
          const unit = exact({m:'minutes',h:'hours',d:'days'}[match[2]]);
          const translated = phrase(key,{count:match[1],unit},raw);
          return translated === `最后在线于 ${match[1]}${unit}前` ? `${match[1]} ${unit}前在线` : translated;
        }
      } else { const next = template(raw,pattern,key,names); if (next !== raw) return next; }
    }
    return exact(raw);
  }
  function replayText(raw) {
    let match = /^over (.+)$/.exec(raw);
    if (match) return phrase('over {duration}',{duration:duration(match[1])},raw);
    match = /^of (\d+)(?: · #(\d+) at (.+) \(\+(.+)\))?$/.exec(raw);
    if (match) {
      const ofPart = phrase('of {total}',{total:match[1]},'of '+match[1]);
      const normalizedOf = ofPart === `共 ${match[1]} 条` ? `/ ${match[1]}` : ofPart;
      return normalizedOf+(match[2] ? ' · '+
        phrase('#{sequence} at {time} (+{duration})',{sequence:match[2],time:match[3],duration:duration(match[4])},'#'+match[2]+' at '+match[3]+' (+'+match[4]+')') : '');
    }
    return countText(raw);
  }
  function messageAria(raw,element) {
    const message = getSnapCache().messageBySeq.get(element.getAttribute('data-seq'));
    if (!message) return raw;
    const recipients = (message.mentions || []).filter(name => name !== message.agent);
    const addressed = recipients.length || message.all;
    const prefix = message.agent+(addressed ? ' to '+[...recipients,...(message.all ? ['all'] : [])].join(', ') : '');
    const translated = addressed ? phrase('{name} to {recipients}',{
      name:memberName(message.agent),recipients:[...recipients.map(memberName),...(message.all ? [exact('all')] : [])].join('、')
    },prefix) : memberName(message.agent);
    return raw.startsWith(prefix+', ') && translated !== prefix ? translated+'，'+raw.slice(prefix.length+2) : raw;
  }

  // Match native UI slots; authored prose, file contents and routing values stay original.
  const textRules = [];
  const texts = (selector,project = exact) => textRules.push({order:textRules.length,selector,project});
  texts('head > title,#loading .loading-caption,#live-label,#tabbtn-overview,#tabbtn-feed,#tabbtn-members,#tabbtn-graph,#tabbtn-raw,'+
    '#empty-title,#empty-body,.empty-hint,#ov-mode,#ov-footer .ov-hint > span,#ov-open-coord,#ov-system .ghost-btn,#ov-system .ov-sys-text > b,'+
    '#tab-feed .switch > span,#tab-graph .switch > span,#jump-latest,#replay-live,#replay-timing > option,.graph-legend > .legend-item,'+
    '#raw-copy-label,#feed .msg-more,#feed .msg-note,#feed .divider,#feed [data-clear-filters],'+
    '.o2-doneempty,.o2-tprog.rev,.o2-msec > span,.o2-mret > span,.o2-onb-h,.o2-onb-steps > li > div > b,.o2-onb-steps > li > div > span,'+
    '.o2-onb-wait .animate-shimmer-text,.o2-m.all > span,.o2-mtag[data-testid="swarm-member-channels"]');
  texts('#swarm-title',raw => snapshot && !snapshot.title && raw === 'Untitled swarm' ? exact(raw) : raw);
  texts('#f-agent > option,#f-mention > option,#f-channel > option',filterOption);
  texts('#channel-tabs [data-channel=""]',exact);
  texts('#channel-tabs [data-channel="main"]',raw => raw === '#main' ? '#'+exact('main') : raw);
  texts('#agents .chip-name',chipName);
  texts('#feed .msg-head .msg-author,#feed .msg-head .msg-to > span,'+
    '#replay-caption .msg-head .msg-author,#replay-caption .msg-head .msg-to > span',memberLabel);
  texts('#ov-label .ov-label-text,#ov-status .badge,#ov-status .ov-fresh,#ov-notice,#ov-ack',overviewText);
  texts('#ov-system .ov-sys-text',systemText);
  texts('.o2-sttop > b');
  texts('#feed .feed-empty-title,#feed .feed-empty > div,#feed [data-load-earlier]',earlierPostsText);
  texts('#toast',toastText);
  texts('#replay-label,#replay-label > b',replayText);
  texts('#raw-meta .size',raw => template(raw,/^([\s\S]*?) · (\d+) lines?$/,'{size} · {count} lines',['size','count']));
  texts('#raw',raw => {
    // Both placeholders are drawn with a zero-byte size. A real file can
    // contain their literal text, even when the snapshot omitted its raw data.
    if (raw !== '(empty)' && raw !== 'Loading…') return raw;
    const size = doc.querySelector('#raw-meta .size')?.textContent || '';
    return /^· 0 B(?:$| · )/.test(size) ? exact(raw) : raw;
  });
  texts('.o2-h,.o2-lb > b,.o2-runh > b,.o2-glbl,.o2-none,.o2-more,.o2-btn,.o2-rtag,.o2-thn > span,.o2-tvh > b',ui);
  texts('.o2-progt,.o2-progt > b,.o2-pchip,.o2-qhdr,.o2-rmeta,.o2-tvmeta,.o2-tvpos,[data-testid="swarm-member-seen"]',countText);
  texts('.o2-rcmp',raw => raw === 'Hide compare' ? exact(raw) : ui(raw));
  texts('.o2-src',sourceText);
  texts('.o2-mstat,.o2-mrole',memberStatus);
  texts('.o2-mts',memberMeta);
  texts('.o2-mnow',memberNow);
  texts('.o2-live > .animate-shimmer-text,.o2-mact > .animate-shimmer-text',liveActivity);
  texts('.o2-lb > p',leadNow);
  texts('.o2-mrow.coord .o2-mauth,.o2-who',raw => raw === '@coordinator' ? '@'+exact('coordinator') : raw);
  texts('.o2-wchip > span',(raw,element) => nativeAttribute(element.parentElement,'title') === '@coordinator' && raw === 'coordinator' ? exact('coordinator') : raw);
  texts('#gview-hive,#gview-mentions,.hv-key > span,.hv-re,#gif-modal-open,.gif-modal-hint');
  texts('.hv-cht > b',(raw,el) => hiveCellLabel(raw,el.closest('.hv')?.querySelector('.hv-cell.sel')));
  texts('.hv-rh > i',(raw,el) => {
    const name = el.closest('.hv-row')?.getAttribute('data-n');
    return name === 'coordinator' && raw === 'Coordinator' || raw === 'Task' && isFallbackTask(name) ? exact(raw) : raw;
  });
  texts('.hv-rl',(raw,el) => memberText(raw,el.closest('.hv-row')?.getAttribute('data-n')));
  texts('.hv-cc,.hv-sum > span',hiveCount);
  texts('.hv-n',(raw,el) => el.matches('.warn') && window.SwarmHive?.viewCopy?.ui?.needs ? raw : hiveCount(raw));
  texts('.hv-rs',hiveStatus);
  texts('.hv-nm,.hv-rh > b',raw => raw.replace(/^(@?)coordinator$/,(_,prefix) => prefix+hiveMember('coordinator')));
  texts('.hv-cell > title',(raw,element) => hiveCellTip(raw,element.parentElement));
  texts('#graph-export-gif-label',raw => raw.startsWith('Exporting ') ? template(raw,/^Exporting (\d+)%$/,'Exporting {percent}%',['percent']) : exact(raw));
  texts('#gif-modal-meta',gifFrameSummary);
  texts('#graph .node .node-label',(raw,element) => {
    const conv = element.closest('.node')?.getAttribute('data-conv');
    const member = getSnapCache().memberByConv.get(conv);
    const label = member && memberName(member.name);
    return member && label !== member.name && (raw === member.name || raw.endsWith('…') && member.name.startsWith(raw.slice(0,-1))) ? label : raw;
  });
  texts('.o2-goal > b,.o2-runsum',headlineFallback);
  texts('.o2-tht > em',raw => raw.startsWith('Waiting on ') ? waitingLabel(raw) : ui(raw));
  texts('.o2-tw,.o2-askon',waitingLabel);
  texts('.o2-tht > b',threadTitle);
  texts('.o2-runt,.o2-tt,.o2-donem > b,.o2-cb > b,.o2-ask > div > b,.o2-askb > b',taskText);
  texts('.o2-donem > span,.o2-runnote,.o2-cb > p',taskNote);
  texts('.o2-ask > div > p,.o2-askl',raw => systemAlert(raw,null,true));

  const attributeRules = [];
  const attrs = (selector,names = ['title','aria-label','placeholder'],project = exact) => attributeRules.push({order:attributeRules.length,selector,names,project});
  attrs('#live,#board > .header .tabs,#ov-system,#f-search,#f-toggle,#channel-tabs,#f-agent,#f-mention,#f-channel,#agents,'+
    '#tab-feed .switch,#tab-graph .switch,#tab-graph .btn-group,#replay-start,#replay-back,#replay-play,#replay-fwd,#replay-slider,#replay-live,'+
    '#replay-timing,#replay-speed,#graph,.raw-toolbar .segmented,#raw-copy,.o2-msin,.o2-crew,.o2-m.all,.o2-ti,.o2-rswipe,.o2-rscrub,'+
    '.o2-tvx,.o2-tvnav,.o2-tvstrip,#ov-frame > iframe');
  attrs('.o2-rexp,.o2-tv',['title','aria-label'],ui);
  attrs('#agents [data-agent]',['title'],chipTip);
  attrs('.o2-wchip',['title'],raw => raw === '@coordinator' ? '@'+exact('coordinator') : raw);
  attrs('#swarm-title',['title'],raw => {
    if (!snapshot) return raw;
    const name = snapshot.title || 'Untitled swarm', prefix = name+'\nswarm '+snapshot.id+'\n';
    return raw.startsWith(prefix) ? (snapshot.title ? name : exact(name))+'\n'+phrase('swarm {id}',{id:snapshot.id},'swarm '+snapshot.id)+'\n'+raw.slice(prefix.length) : raw;
  });
  attrs('#feed .msg',['aria-label'],messageAria);
  attrs('#feed .mention,#replay-caption .mention',['title'],raw => {
    const match = /^([\s\S]+) · (Active|Waiting|Killed)$/.exec(raw);
    return match ? phrase('{name} · {status}',{name:memberName(match[1]),status:exact(match[2])},raw) : raw;
  });
  attrs('#channel-tabs [data-channel],#feed .msg-channel,#feed .mention.channel,#replay-caption .mention.channel',['title'],channelTip);
  attrs('#feed .msg-author',['title'],exact);
  attrs('#feed .seq-ref,#replay-caption .seq-ref',['title'],raw => {
    const match = /^Go to #(\d+) \(([\s\S]*)\)$/.exec(raw);
    return match ? phrase('Go to #{sequence} ({name})',{sequence:match[1],name:memberName(match[2])},raw) :
      template(raw,/^Go to #(\d+)$/,'Go to #{sequence}',['sequence']);
  });
  attrs('#feed .msg-system .sys-text',['title'],(raw,element) => {
    const message = getSnapCache().messageBySeq.get(element.closest('[data-seq]')?.getAttribute('data-seq'));
    const prefix = message && '#'+message.seq+' · '+message.agent+' · ';
    return prefix && raw.startsWith(prefix) ? '#'+message.seq+' · '+memberName(message.agent)+' · '+raw.slice(prefix.length) : raw;
  });
  texts('#graph title',graphTip);
  attrs('#tab-graph .segmented,#gview-hive,#gview-mentions,#graph-export-gif,#gif-modal-close,.hv-zoom,.hv-zoom button,.hv-svg,.hv-ch [data-hvx]');
  attrs('#gif-modal-img',['alt'],gifReplayLabel);
  attrs('.hv-bee',['title','aria-label'],hiveBeeTip);
  attrs('.hv-row',['title'],(raw,element) => {
    const n = element.getAttribute('data-n');
    return raw === 'Open @'+n ? phrase('Open @{name}',{name:hiveMember(n)},raw) : raw;
  });
  attrs('#ov-status .badge,#ov-status .ov-fresh',['title'],overviewTip);
  attrs('.o2-sttag',['title'],raw => template(raw,/^Go to #(\d+) on the Board$/,'Go to #{sequence} on the Board',['sequence']));
  attrs('.o2-src',['title'],sourceTip);
  attrs('[data-testid="swarm-member-owner"]',['title'],raw => template(raw,/^Runs on ([\s\S]*)$/,'Runs on {machine}',['machine']));
  attrs('.o2-tprog',['title'],raw => {
    const match = /^([\s\S]*) done$/.exec(raw);
    if (!match) return raw;
    const label = match[1].replace(/(\d+)(?: of |\/)(\d+)/g,(_,done,total) =>
      phrase('{done} of {total}',{done,total},`${done} / ${total}`));
    return phrase('{label} done',{label},raw);
  });
  attrs('.o2-runnote',['title'],taskNote);
  attrs('.o2-live,.o2-mact',['title'],liveTip);
  attrs('.o2-crew [data-o2who]',['title'],(raw,element) => {
    const name = element.getAttribute('data-o2who'), prefix = name+': ';
    if (!name || !raw.startsWith(prefix) || window.SwarmHive?.viewCopy?.members?.[name]) return name ? raw : exact(raw);
    const displayName = memberName(name);
    const body = memberText(raw.slice(prefix.length),name);
    return displayName === name && body === raw.slice(prefix.length) ? raw : displayName+'：'+body;
  });

  // Partition rules once so full scans touch each region (especially #feed) at most
  // once, and incremental MutationObserver scans only inspect dirty subtrees.
  function createBucket() { return { text: [], attr: [], selector: '' }; }
  const idTextRules = new Map(), idAttrRules = new Map();
  const containerBuckets = new Map();
  const feedBucket = createBucket(), o2Bucket = createBucket(), hiveBucket = createBucket(), headerBucket = createBucket(), miscBucket = createBucket();
  const nonIdNonFeedBucket = createBucket();
  const nonFeedTextRules = [], nonFeedAttrRules = [];
  const allTextSelectors = [], allAttrSelectors = [];

  function addToBucket(bucket, kind, entry) {
    bucket[kind].push(entry);
  }
  function classifyBranch(branch) {
    const exactId = /^#([\w-]+)$/.exec(branch);
    if (exactId) return { type: 'id', id: exactId[1] };
    if (branch.startsWith('#feed ') || branch.startsWith('#feed>')) return { type: 'feed' };
    if (/^\.o2-/.test(branch) || branch.startsWith('[data-testid="swarm-member-')) return { type: 'o2' };
    if (/^\.hv-/.test(branch)) return { type: 'hive' };
    if (branch === '#board > .header .tabs') return { type: 'header' };
    const scopedId = /^#([\w-]+)(?:\s|>)/.exec(branch);
    if (scopedId) {
      if (scopedId[1] === 'tab-feed') return { type: 'container', id: 'filters', fallback: 'tab-feed' };
      return { type: 'container', id: scopedId[1] };
    }
    if (branch === '.empty-hint') return { type: 'container', id: 'empty' };
    if (branch === '.graph-legend > .legend-item') return { type: 'container', id: 'tab-graph', fallback: 'board' };
    if (branch === '.gif-modal-hint') return { type: 'container', id: 'gif-modal', fallback: 'board' };
    if (branch === '.raw-toolbar .segmented') return { type: 'container', id: 'tab-raw', fallback: 'board' };
    return { type: 'misc' };
  }
  function registerRule(kind, rule) {
    const grouped = new Map();
    for (const rawBranch of rule.selector.split(',')) {
      const branch = rawBranch.trim();
      if (!branch) continue;
      const cls = classifyBranch(branch);
      const key = cls.type === 'id' ? 'id:'+cls.id : cls.type === 'container' ? 'c:'+cls.id+':'+(cls.fallback || '') : cls.type;
      let group = grouped.get(key);
      if (!group) { group = { cls, branches: [] }; grouped.set(key, group); }
      group.branches.push(branch);
    }
    for (const { cls, branches } of grouped.values()) {
      const selector = branches.join(',');
      const entry = kind === 'text'
        ? { order: rule.order, selector, project: rule.project }
        : { order: rule.order, selector, names: rule.names, project: rule.project };
      if (cls.type === 'feed') {
        addToBucket(feedBucket, kind, entry);
      } else {
        (kind === 'text' ? nonFeedTextRules : nonFeedAttrRules).push(entry);
        if (cls.type === 'id') {
          const map = kind === 'text' ? idTextRules : idAttrRules;
          let list = map.get(cls.id);
          if (!list) { list = []; map.set(cls.id, list); }
          list.push(entry);
        } else {
          addToBucket(nonIdNonFeedBucket, kind, entry);
          if (cls.type === 'o2') {
            addToBucket(o2Bucket, kind, entry);
          } else if (cls.type === 'hive') {
            addToBucket(hiveBucket, kind, entry);
          } else if (cls.type === 'header') {
            addToBucket(headerBucket, kind, entry);
          } else if (cls.type === 'container') {
            const key = cls.id+':'+(cls.fallback || '');
            let bucket = containerBuckets.get(key);
            if (!bucket) { bucket = { ...createBucket(), id: cls.id, fallback: cls.fallback || null }; containerBuckets.set(key, bucket); }
            addToBucket(bucket, kind, entry);
          } else {
            addToBucket(miscBucket, kind, entry);
          }
        }
      }
      (kind === 'text' ? allTextSelectors : allAttrSelectors).push(selector);
    }
  }
  for (const rule of textRules) registerRule('text', rule);
  for (const rule of attributeRules) registerRule('attr', rule);

  function finalizeBucket(bucket) {
    const parts = [];
    for (const r of bucket.text) parts.push(r.selector);
    for (const r of bucket.attr) parts.push(r.selector);
    bucket.selector = parts.join(',');
  }
  finalizeBucket(feedBucket);
  finalizeBucket(o2Bucket);
  finalizeBucket(hiveBucket);
  finalizeBucket(headerBucket);
  finalizeBucket(miscBucket);
  finalizeBucket(nonIdNonFeedBucket);
  // Safe self-contained containers whose descendants never hold separate pure-#id rules.
  const isolatedContainerIds = new Set(['agents', 'channel-tabs', 'ov-status', 'ov-label', 'ov-system', 'ov-footer', 'raw-meta', 'replay-caption', 'graph', 'loading', 'f-agent', 'f-mention', 'f-channel', 'replay-timing', 'ov-frame']);
  const containerBucketById = new Map();
  for (const bucket of containerBuckets.values()) {
    finalizeBucket(bucket);
    if (isolatedContainerIds.has(bucket.id) && !containerBucketById.has(bucket.id)) {
      containerBucketById.set(bucket.id, bucket);
    }
  }
  const nonFeedCombinedSelector = [...nonFeedTextRules.map(r => r.selector), ...nonFeedAttrRules.map(r => r.selector)].join(',');

  function applyIdRulesToElement(element, nodes, attributes) {
    const id = element.id;
    if (!id) return false;
    let matched = false;
    const tRules = idTextRules.get(id);
    if (tRules) {
      matched = true;
      for (const rule of tRules) recordTextMatch(nodes, element, rule.order, rule.project);
    }
    const aRules = idAttrRules.get(id);
    if (aRules) {
      matched = true;
      for (const rule of aRules) recordAttrMatch(attributes, element, rule.order, rule.names, rule.project);
    }
    return matched;
  }
  function applyNonFeedElement(element, nodes, attributes) {
    applyIdRulesToElement(element, nodes, attributes);
    if (nonIdNonFeedBucket.selector && element.matches(nonIdNonFeedBucket.selector)) {
      applyBucketToElement(nonIdNonFeedBucket, element, nodes, attributes);
    }
  }
  function scanNonFeedInRoot(root, nodes, attributes) {
    if (!root) return;
    if (!root.children?.length) {
      // Fast O(1) leaf path: avoid testing 70+ rules for single ID-tagged controls like #live-label or #toast.
      applyNonFeedElement(root, nodes, attributes);
      return;
    }
    applyNonFeedElement(root, nodes, attributes);
    if (nonFeedCombinedSelector) {
      for (const element of root.querySelectorAll(nonFeedCombinedSelector)) {
        applyNonFeedElement(element, nodes, attributes);
      }
    }
  }
  function findIsolatedContainerBucket(element) {
    for (let node = element, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
      const id = node.id;
      if (id) {
        const bucket = containerBucketById.get(id);
        if (bucket) return bucket;
      }
    }
    return null;
  }

  function recordTextMatch(nodes, element, order, project) {
    for (const node of element.childNodes) {
      if (node.nodeType !== 3) continue;
      const prev = nodes.get(node);
      if (!prev || order >= prev.order) nodes.set(node, { order, element, project });
    }
  }
  function recordAttrMatch(attributes, element, order, names, project) {
    let fields = attributes.get(element);
    if (!fields) { fields = new Map(); attributes.set(element, fields); }
    for (const name of names) {
      const prev = fields.get(name);
      if (!prev || order >= prev.order) fields.set(name, { order, project });
    }
  }
  function applyBucketToElement(bucket, element, nodes, attributes) {
    for (const rule of bucket.text) {
      if (element.matches(rule.selector)) recordTextMatch(nodes, element, rule.order, rule.project);
    }
    for (const rule of bucket.attr) {
      if (element.matches(rule.selector)) recordAttrMatch(attributes, element, rule.order, rule.names, rule.project);
    }
  }
  function scanBucketInRoot(bucket, root, nodes, attributes, includeSelf = false) {
    if (!root || !bucket.selector) return;
    if (includeSelf && root.matches?.(bucket.selector)) applyBucketToElement(bucket, root, nodes, attributes);
    if (root.children?.length || root === doc) {
      for (const element of root.querySelectorAll(bucket.selector)) {
        applyBucketToElement(bucket, element, nodes, attributes);
      }
    }
  }
  const elCache = new Map();
  function getEl(id) {
    const cached = elCache.get(id);
    if (cached && cached.isConnected) return cached;
    const found = doc.getElementById(id) || null;
    if (found) elCache.set(id, found);
    else elCache.delete(id);
    return found;
  }
  function o2Roots() {
    const ov = getEl('tab-overview'), mem = getEl('tab-members');
    if (!ov && !mem) return [getEl('board') || doc];
    const roots = [];
    if (ov) roots.push(ov);
    if (mem) roots.push(mem);
    for (const child of doc.body?.children ?? []) {
      if (child.matches?.('.o2-tv')) roots.push(child);
    }
    return roots;
  }
  function hiveRoots() {
    const hive = getEl('hive') || getEl('tab-graph');
    return [hive || getEl('board') || doc];
  }

  function patchText(node,project,element) {
    const previous = textRecords.get(node), raw = previous && node.data === previous.translated ? previous.original : node.data;
    const translated = whole(raw,value => project(value,element));
    if (translated === raw) {
      if (previous && node.data === previous.translated) node.data = raw;
      textRecords.delete(node);
    } else {
      textRecords.set(node,{original:raw,translated});
      if (node.data !== translated) node.data = translated;
    }
  }
  function patchAttribute(element,name,project) {
    const current = element.getAttribute(name), record = attributeRecords.get(element), previous = record?.get(name);
    if (current === null) { record?.delete(name); return; }
    const raw = previous && current === previous.translated ? previous.original : current;
    const translated = project(raw,element);
    if (translated === raw) {
      if (previous && current === previous.translated) element.setAttribute(name,raw);
      record?.delete(name);
    } else {
      const next = record || new Map();
      next.set(name,{original:raw,translated}); attributeRecords.set(element,next);
      if (current !== translated) element.setAttribute(name,translated);
    }
  }

  // The sandboxed board hands the GIF to its own same-origin blank popup.
  // Keep the native popup, blob, download attributes and automatic click.
  const gifPreviews = new Map(), nativeOpen = window.open;
  function observeGifPreview(popup) {
    const preview = popup.document;
    if (preview.URL !== 'about:blank' || gifPreviews.has(popup)) return;
    let filename;
    const text = (element,project) => {
      for (const node of element?.childNodes ?? []) if (node.nodeType === 3) patchText(node,project,element);
    };
    const fixedCopy = (element,original,key) => text(element,raw => raw === original ? phrase(key,{filename},raw) : raw);
    function scanPreview() {
      if (stopped) return;
      const link = preview.querySelector('body > div > a[download]'), image = preview.querySelector('body > img');
      const href = link?.getAttribute('href');
      const downloadName = href?.startsWith('blob:') && href === image?.getAttribute('src') ? link.getAttribute('download') : null;
      filename ??= /^Exporting ([a-z0-9-]+-graph\.gif)…$/.exec(preview.title)?.[1] ??
        (/^[a-z0-9-]+-graph\.gif$/.test(downloadName ?? '') ? downloadName : undefined);
      if (!filename) return;
      if (downloadName === filename) {
        fixedCopy(link,'Download '+filename,'Download {filename}');
        text(link.parentElement.querySelector('span'),gifFrameSummary);
        patchAttribute(image,'alt',gifReplayLabel);
      } else {
        fixedCopy(preview.querySelector('title'),'Exporting '+filename+'…','Exporting {filename}…');
        fixedCopy(preview.body,'Rendering '+filename+'…','Rendering {filename}…');
      }
      previewObserver.takeRecords?.();
    }
    const previewObserver = new MutationObserver(scanPreview);
    const stop = () => {
      previewObserver.disconnect();
      gifPreviews.delete(popup);
      for (const [node] of textRecords) if (node.ownerDocument === preview) textRecords.delete(node);
      for (const [element] of attributeRecords) if (element.ownerDocument === preview) attributeRecords.delete(element);
    };
    popup.addEventListener('pagehide',stop,{once:true});
    previewObserver.observe(preview.documentElement,{subtree:true,childList:true,characterData:true});
    gifPreviews.set(popup,{scanPreview,stop});
  }
  function openSwarmGifPreview(...args) {
    const popup = Reflect.apply(nativeOpen,this,args);
    if (!stopped && popup && args.length === 2 && args[0] === '' && args[1] === '_blank' &&
      doc.getElementById('graph-export-gif')?.disabled) {
      try { observeGifPreview(popup); }
      catch { /* The native site already handles unavailable popup documents. */ }
    }
    return popup;
  }
  if (typeof nativeOpen === 'function') window.open = openSwarmGifPreview;

  function enqueueScan(full = false, root = null) {
    if (stopped || !activated) return;
    if (full) {
      needFullScan = true;
      needNonFeedScan = false;
      dirtyRoots.clear();
    } else if (!needFullScan && root) {
      if (root === doc || root === doc.documentElement || root === doc.body || root === getEl('board') || dirtyRoots.size >= 48) {
        needFullScan = true;
        needNonFeedScan = false;
        dirtyRoots.clear();
      } else {
        dirtyRoots.add(root);
      }
    }
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (!stopped && activated) scan(); });
  }
  function enqueueNonFeedScan() {
    if (stopped || !activated) return;
    if (!needFullScan) needNonFeedScan = true;
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; if (!stopped && activated) scan(); });
  }
  function scheduleSnapshotScan(oldDomains, hadSnapshot, nextDomains, container, allowSkipFeedWithoutContainer = false) {
    const feedChanged = (!hadSnapshot && feedScannedWithoutSnapshot) ||
      Boolean(oldDomains && oldDomains.feedSig !== nextDomains.feedSig);
    const nonFeedChanged = !hadSnapshot || !oldDomains || oldDomains.nonFeedSig !== nextDomains.nonFeedSig;
    const titleChanged = !hadSnapshot || !oldDomains || oldDomains.titleSig !== nextDomains.titleSig;
    if (feedChanged || (!container && !allowSkipFeedWithoutContainer)) {
      enqueueScan(true, null);
      return;
    }
    if (nonFeedChanged || !container) {
      enqueueNonFeedScan();
      if (container) enqueueScan(false, container);
      return;
    }
    if (titleChanged) {
      const titleEl = getEl('swarm-title');
      if (titleEl) enqueueScan(false, titleEl);
    }
    enqueueScan(false, container);
    if (container.id === 'ov-plain') {
      for (const extraId of ['ov-status', 'ov-label', 'ov-system']) {
        const extra = getEl(extraId);
        if (extra) enqueueScan(false, extra);
      }
    }
  }
  function hookHiveMethod(owner, key) {
    if (typeof owner[key] !== 'function' || hiveHooks.some(hook => hook.owner === owner && hook.key === key && hook.wrapper === owner[key])) return;
    const original = owner[key];
    function wrappedSwarmDisplay(...args) {
      let updatedSnapshot = false, hadSnapshot = false, oldDomains = null, nextDomains = null;
      if (!stopped && Array.isArray(args[0]?.members) && Array.isArray(args[0]?.messages)) {
        hadSnapshot = Boolean(snapshot);
        oldDomains = snapshotDomainsState;
        setSnapshot(args[0]);
        nextDomains = snapshotDomainsState;
        updatedSnapshot = true;
      }
      const result = Reflect.apply(original,this,args);
      hasRemovals = true;
      const container = args[1]?.nodeType === 1 ? args[1] : null;
      if (updatedSnapshot) {
        scheduleSnapshotScan(oldDomains, hadSnapshot, nextDomains, container);
      } else if (container) {
        enqueueScan(false, container);
      } else {
        enqueueNonFeedScan();
      }
      return result;
    }
    owner[key] = wrappedSwarmDisplay;
    hiveHooks.push({owner,key,original,wrapper:wrappedSwarmDisplay});
  }
  function hookHive() {
    const owner = window.SwarmHive;
    if (!owner || typeof owner !== 'object') return;
    hookHiveMethod(owner,'update');
    hookHiveMethod(owner,'map');
  }

  function pruneRecords() {
    for (const [node] of textRecords) if (!node.isConnected) textRecords.delete(node);
    for (const [element,record] of attributeRecords) if (!element.isConnected || !record.size) attributeRecords.delete(element);
  }
  function scanFull(nodes, attributes, includeFeed = true) {
    for (const [id, rules] of idTextRules) {
      const element = getEl(id);
      if (!element) continue;
      for (const rule of rules) recordTextMatch(nodes, element, rule.order, rule.project);
    }
    for (const [id, rules] of idAttrRules) {
      const element = getEl(id);
      if (!element) continue;
      for (const rule of rules) recordAttrMatch(attributes, element, rule.order, rule.names, rule.project);
    }
    for (const bucket of containerBuckets.values()) {
      const container = getEl(bucket.id) || (bucket.fallback ? getEl(bucket.fallback) : null);
      if (container) scanBucketInRoot(bucket, container, nodes, attributes, false);
    }
    for (const root of o2Roots()) scanBucketInRoot(o2Bucket, root, nodes, attributes, true);
    const hRoots = hiveRoots();
    for (const root of hRoots) scanBucketInRoot(hiveBucket, root, nodes, attributes, true);
    const svgs = [];
    for (const root of hRoots) {
      if (root.matches?.('.hv-svg')) svgs.push(root);
      for (const svg of root.querySelectorAll('.hv-svg')) svgs.push(svg);
    }
    if (svgs.length) hiveTitleRows(nodes, svgs);
    if (includeFeed) {
      const feed = getEl('feed');
      if (feed) {
        if (!snapshot) {
          if (feed.children?.length) feedScannedWithoutSnapshot = true;
        } else {
          feedScannedWithoutSnapshot = false;
        }
        scanBucketInRoot(feedBucket, feed, nodes, attributes, false);
      }
    }
    if (headerBucket.selector) {
      const board = getEl('board');
      for (const child of board?.children ?? []) {
        if (child.matches?.('.header')) { scanBucketInRoot(headerBucket, child, nodes, attributes, false); break; }
      }
    }
    if (miscBucket.selector) {
      const head = doc.head || doc.querySelector('head');
      if (head) scanBucketInRoot(miscBucket, head, nodes, attributes, false);
      const board = getEl('board');
      if (board && !getEl('tab-overview')) scanBucketInRoot(miscBucket, board, nodes, attributes, false);
    }
  }
  function scanIncremental(roots, nodes, attributes, onlyFeed = false) {
    const feed = getEl('feed');
    const hiveEl = getEl('hive');
    const hive = hiveEl || getEl('tab-graph');
    const ov = getEl('tab-overview'), mem = getEl('tab-members');
    const hasTabContainers = Boolean(ov || mem || hive);
    const svgs = new Set();
    const list = [];
    for (const root of roots) {
      if (root && root.nodeType === 1 && root.isConnected) list.push(root);
    }
    // Skip any dirty root already contained within another dirty root.
    const topRoots = list.length <= 1 ? list : list.filter(root => !list.some(other => other !== root && other.contains?.(root)));

    for (const root of topRoots) {
      if (feed && feed.contains?.(root)) {
        if (!snapshot && (root !== feed || feed.children?.length)) feedScannedWithoutSnapshot = true;
        else if (snapshot && root === feed) feedScannedWithoutSnapshot = false;
        scanBucketInRoot(feedBucket, root, nodes, attributes, root !== feed);
        continue;
      }
      if (onlyFeed) continue;
      if (hasTabContainers && hive && hive.contains?.(root)) {
        const checkAllGraph = root.id === 'tab-graph' || !hiveEl?.contains?.(root);
        if (checkAllGraph) scanNonFeedInRoot(root, nodes, attributes);
        else scanBucketInRoot(hiveBucket, root, nodes, attributes, true);
        const ownerSvg = root.closest?.('.hv-svg');
        if (ownerSvg) svgs.add(ownerSvg);
        else if (root.children?.length) for (const svg of root.querySelectorAll('.hv-svg')) svgs.add(svg);
        continue;
      }
      if (hasTabContainers && ((ov && ov.contains?.(root) && root !== ov && !root.closest?.('#ov-status,#ov-system,#ov-label,#ov-footer,#ov-frame')) ||
          (mem && mem.contains?.(root)) || root.closest?.('.o2-tv'))) {
        scanBucketInRoot(o2Bucket, root, nodes, attributes, true);
        continue;
      }
      const isolated = findIsolatedContainerBucket(root);
      if (isolated) {
        applyIdRulesToElement(root, nodes, attributes);
        scanBucketInRoot(isolated, root, nodes, attributes, true);
        continue;
      }
      scanNonFeedInRoot(root, nodes, attributes);
      const ownerSvg = root.closest?.('.hv-svg');
      if (ownerSvg) svgs.add(ownerSvg);
      else if (root.children?.length) for (const svg of root.querySelectorAll('.hv-svg')) svgs.add(svg);
    }
    if (svgs.size) hiveTitleRows(nodes, svgs);
  }

  let observer = null;
  function scan() {
    hookHive();
    const full = needFullScan;
    const nonFeed = !full && needNonFeedScan;
    const roots = full ? null : [...dirtyRoots];
    needFullScan = false;
    needNonFeedScan = false;
    dirtyRoots.clear();

    const nodes = new Map(), attributes = new Map();
    if (full) {
      scanFull(nodes, attributes, true);
    } else if (nonFeed) {
      scanFull(nodes, attributes, false);
      if (roots.length) scanIncremental(roots, nodes, attributes, true);
    } else if (roots.length) {
      scanIncremental(roots, nodes, attributes, false);
    }

    for (const [node,{project,element}] of nodes) patchText(node,project,element);
    for (const [element,fields] of attributes) for (const [name,{project}] of fields) patchAttribute(element,name,project);
    // Discard mutations caused by our own text/attribute patches so scan() never retriggers itself.
    observer?.takeRecords?.();
    if (full || (hasRemovals && ++incrementalCount >= 16)) {
      incrementalCount = 0;
      hasRemovals = false;
      pruneRecords();
    }
  }

  function handleMutations(records) {
    if (stopped || !activated) return;
    if (!Array.isArray(records) || records.length === 0) {
      enqueueScan(true);
      return;
    }
    let sawDirty = false;
    for (const record of records) {
      if (record.type === 'characterData') {
        const parent = record.target?.parentElement;
        if (parent) {
          enqueueScan(false, parent);
          sawDirty = true;
          if (parent.closest?.('#raw-meta')) enqueueScan(false, getEl('raw'));
        }
      } else if (record.type === 'attributes') {
        const target = record.target;
        if (target?.nodeType === 1) {
          const scope = target.matches?.('.hv,.hv-cell') ? (target.closest?.('.hv') || target) : target;
          enqueueScan(false, scope);
          sawDirty = true;
        }
      } else if (record.type === 'childList') {
        if (record.addedNodes?.length) {
          for (const node of record.addedNodes) {
            const target = node?.nodeType === 1 ? node : record.target;
            if (target?.nodeType === 1) { enqueueScan(false, target); sawDirty = true; }
          }
        }
        if (record.removedNodes?.length) {
          hasRemovals = true;
          sawDirty = true;
          if (record.target?.matches?.('.hv-svg,.hv')) enqueueScan(false, record.target);
        }
        if (record.target?.closest?.('#raw-meta')) {
          enqueueScan(false, getEl('raw'));
          sawDirty = true;
        }
      }
    }
    if (!sawDirty) enqueueScan(true);
  }

  function fetchInitialSnapshotOnce() {
    if (stopped || snapshot || !window.sidecar) return;
    const read = window.sidecar.fetch || window.fetch;
    if (typeof read !== 'function') return;
    const conv = window.sidecar.conversationId || (typeof URLSearchParams === 'function' ? new URLSearchParams(window.location.search || '').get('conversationId') : '') || '';
    const path = '/api/swarm'+(conv ? '?conversationId='+encodeURIComponent(conv) : '');
    Promise.resolve().then(() => stopped || snapshot ? null : read.call(window.sidecar.fetch ? window.sidecar : window,path,{method:'GET'})).then(response => response?.ok ? response.json() : null).then(value => {
      if (!stopped && !snapshot && Array.isArray(value?.members) && Array.isArray(value?.messages)) {
        const oldDomains = snapshotDomainsState;
        setSnapshot(value);
        scheduleSnapshotScan(oldDomains, false, snapshotDomainsState, null, true);
      }
    }).catch(() => {});
  }

  let bootObserver = null;
  function cleanupBoot() {
    if (bootObserver) { bootObserver.disconnect(); bootObserver = null; }
    if (typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('DOMContentLoaded', onDomContentLoaded);
      doc.removeEventListener('readystatechange', checkBootReady);
    }
  }
  function activate(isLateAttach) {
    if (stopped || activated || !isSwarmDomReady()) return false;
    activated = true;
    if (bootObserver) { bootObserver.disconnect(); bootObserver = null; }
    if (typeof doc.removeEventListener === 'function') doc.removeEventListener('readystatechange', checkBootReady);
    if (!langApplied && doc.documentElement) {
      originalLang = doc.documentElement.getAttribute('lang');
      doc.documentElement.setAttribute('lang','zh-CN');
      langApplied = true;
    }
    observer = new MutationObserver(handleMutations);
    observer.observe(doc.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['title','aria-label','placeholder','alt']});
    needFullScan = true;
    scan();
    if (isLateAttach) {
      // A pane already open at installation may return unchanged polls forever.
      // Read its existing snapshot once; later native updates remain authoritative.
      fetchInitialSnapshotOnce();
    } else if (typeof setTimeout === 'function') {
      // On early boot, app.js usually delivers the snapshot via SwarmHive.update/map.
      // Fall back to a single read only if the pane opened on a non-Hive tab (e.g. Board).
      fallbackTimer = setTimeout(() => { fallbackTimer = null; fetchInitialSnapshotOnce(); }, 150);
    }
    return true;
  }
  function checkBootReady() {
    if (stopped || activated) return;
    if (isSwarmDomReady()) activate(false);
    else if (doc.readyState !== 'loading') cleanupBoot();
  }
  function onDomContentLoaded() {
    if (stopped) return;
    if (!activated) {
      if (!activate(false)) cleanupBoot();
      return;
    }
    // hive.js and app.js finish just before DOMContentLoaded: hook SwarmHive before /api/swarm resolves.
    hookHive();
  }

  if (!earlyBoot) {
    activate(true);
  } else {
    if (doc.documentElement) {
      originalLang = doc.documentElement.getAttribute('lang');
      doc.documentElement.setAttribute('lang','zh-CN');
      langApplied = true;
    }
    if (typeof MutationObserver === 'function') {
      bootObserver = new MutationObserver(checkBootReady);
      bootObserver.observe(doc, { childList: true, subtree: true });
    }
    doc.addEventListener('readystatechange', checkBootReady);
    doc.addEventListener('DOMContentLoaded', onDomContentLoaded, { once: true });
  }

  return {
    version:VERSION,
    refresh(nextDictionary) {
      if (stopped) return;
      setStrings(nextDictionary);
      if (activated) {
        needFullScan = true;
        scan();
      }
      for (const {scanPreview} of gifPreviews.values()) scanPreview();
    },
    uninstall() {
      if (stopped) return;
      stopped = true;
      cleanupBoot();
      if (fallbackTimer !== null) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      observer?.disconnect();
      observer = null;
      dirtyRoots.clear();
      needFullScan = false; needNonFeedScan = false; hasRemovals = false; feedScannedWithoutSnapshot = false;
      for (const [node,record] of textRecords) if (node.data === record.translated) node.data = record.original;
      for (const [element,record] of attributeRecords) for (const [name,value] of record)
        if (element.getAttribute(name) === value.translated) element.setAttribute(name,value.original);
      for (const [popup,{stop}] of gifPreviews) {
        try { popup.removeEventListener('pagehide',stop); } catch {}
        stop();
      }
      if (window.open === openSwarmGifPreview) window.open = nativeOpen;
      for (const hook of hiveHooks.reverse()) if (hook.owner[hook.key] === hook.wrapper) hook.owner[hook.key] = hook.original;
      if (langApplied && doc.documentElement?.getAttribute('lang') === 'zh-CN') originalLang === null
        ? doc.documentElement.removeAttribute('lang') : doc.documentElement.setAttribute('lang',originalLang);
      textRecords.clear(); attributeRecords.clear(); elCache.clear(); setSnapshot(null);
    }
  };
})
