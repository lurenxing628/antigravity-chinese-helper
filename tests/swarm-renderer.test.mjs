import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {setImmediate as nextTurn} from 'node:timers/promises';

const source = fs.readFileSync(new URL('../runtime/swarm-renderer.js', import.meta.url), 'utf8');
const nodeTypes = {ELEMENT_NODE:1, TEXT_NODE:3, DOCUMENT_NODE:9};

class TextNode {
  nodeType = nodeTypes.TEXT_NODE;
  constructor(data) { this.data = data; }
  get textContent() { return this.data; }
  set textContent(value) { this.data = String(value); }
  get isConnected() { return this.parentElement?.isConnected ?? false; }
}

// Match the adapter's UI selectors against a small, real-shaped document.
class Element {
  nodeType = nodeTypes.ELEMENT_NODE;
  constructor(tag, attributes = {}, children = []) {
    this.tagName = tag.toUpperCase();
    this.attributes = new Map(Object.entries(attributes));
    this.childNodes = [];
    this.append(...children);
  }
  append(...children) {
    for (let child of children) {
      if (typeof child === 'string') child = new TextNode(child);
      child.parentElement = this; child.parentNode = this; this.childNodes.push(child);
    }
  }
  get children() { return this.childNodes.filter(node => node.nodeType === nodeTypes.ELEMENT_NODE); }
  get id() { return this.getAttribute('id') ?? ''; }
  get className() { return this.getAttribute('class') ?? ''; }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.childNodes = []; this.append(String(value)); }
  get isConnected() { return this.parentElement?.isConnected ?? this.tagName === 'HTML'; }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  hasAttribute(key) { return this.attributes.has(key); }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  removeAttribute(key) { this.attributes.delete(key); }
  contains(node) { return node === this || this.childNodes.some(child => child === node || child.contains?.(node)); }
  matches(selector) {
    return selector.split(',').some(branch => {
      const parts = branch.trim().replace(/\s*>\s*/g, ' > ').split(/\s+/);
      const simple = (element, part) => {
        if (!element || element.nodeType !== nodeTypes.ELEMENT_NODE) return false;
        const tag = part.match(/^[a-z][\w-]*/i)?.[0];
        if (tag && element.tagName !== tag.toUpperCase()) return false;
        for (const [, id] of part.matchAll(/#([\w-]+)/g)) if (element.id !== id) return false;
        for (const [, cls] of part.matchAll(/\.([\w-]+)/g)) if (!element.className.split(/\s+/).includes(cls)) return false;
        for (const [, key, value] of part.matchAll(/\[([\w-]+)(?:=["']?([^\]"']*)["']?)?\]/g)) {
          if (!element.hasAttribute(key) || (value !== undefined && element.getAttribute(key) !== value)) return false;
        }
        return true;
      };
      let element = this, index = parts.length - 1;
      if (!simple(element, parts[index--])) return false;
      while (index >= 0) {
        const direct = parts[index] === '>';
        if (direct) index--;
        element = element.parentElement;
        while (element && !simple(element, parts[index])) {
          if (direct) return false;
          element = element.parentElement;
        }
        if (!element) return false;
        index--;
      }
      return true;
    });
  }
  closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches?.(selector)) return node; return null; }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

function fixture({protocol = 'plugin:', hostname = 'swarm--swarm_board-123', sidecar = {}} = {}) {
  const e = (tag, attrs, ...children) => new Element(tag, attrs, children);
  const elements = {
    title:e('title', {}, 'Swarm'),
    loading:e('div', {id:'loading', 'data-testid':'swarm-loading'}),
    board:e('div', {id:'board', 'data-testid':'swarm-board'}),
    empty:e('section', {id:'empty', 'data-testid':'swarm-empty-state'}),
    tab:e('button', {id:'tabbtn-feed', 'data-testid':'swarm-tab-feed', 'data-tab':'feed'}, 'Board'),
    search:e('input', {id:'f-search', placeholder:'Search', 'aria-label':'Search posts'}),
    live:e('span', {id:'live-label', class:'live-label'}, 'Live'),
    progress:e('b', {}, '2 of 5'),
    active:e('span', {class:'o2-pchip'}, '3 active'),
    acknowledgement:e('div', {id:'ov-ack'}, 'Last change: “Copy $& {text}”'),
    doneNote:e('span', {}, 'No posts yet'),
    memberNow:e('div', {class:'o2-mnow'}, 'Waiting for posts'),
    memberRole:e('div', {class:'o2-mrole'}, 'Task'),
    runNote:e('p', {class:'o2-runnote', title:'Waiting for posts'}, 'Waiting for posts'),
    retiredStatus:e('span', {class:'o2-mstat'}, 'Retired'),
    goal:e('b', {}, 'Waiting for the first post'),
    runningSummary:e('p', {class:'o2-runsum'}, 'Waiting for the first post.'),
    toast:e('div', {id:'toast'}, 'Copied “Copy $& {text}”. Paste it to the coordinator on its machine.'),
    member:e('span', {class:'o2-mauth'}, 'Live'),
    task:e('b', {class:'o2-runt'}, 'Board'),
    message:e('div', {class:'msg-body'}, 'Last change: “Copy $& {text}”'),
    raw:e('pre', {id:'raw', 'data-testid':'swarm-raw'}, 'Board'),
    narrator:e('div', {id:'ov-plain'}, 'Search'),
  };
  elements.loading.append(e('p', {class:'loading-caption'}, "Looking for this conversation's swarm…"));
  elements.liveRoot = e('span', {id:'live', title:'Updates automatically'}, elements.live);
  const doneRow = e('li', {}, e('div', {class:'o2-donem'}, elements.doneNote), e('span', {class:'o2-wchip', title:'@worker'}));
  const runRow = e('li', {class:'o2-runrow'}, elements.runNote, e('span', {class:'o2-wchip', title:'@active-worker'}));
  elements.board.append(e('h1', {id:'swarm-title'}, 'Live'), elements.tab, elements.search, elements.liveRoot,
    e('span', {class:'o2-progt'}, elements.progress), elements.active, elements.acknowledgement,
    e('ul', {}, doneRow, runRow), e('div', {class:'o2-mrow', 'data-open-member':'active-worker'}, elements.memberNow, elements.memberRole),
    e('div', {class:'o2-mrow retired', 'data-open-member':'worker'}, elements.retiredStatus),
    e('div', {class:'o2-goal'}, elements.goal), elements.runningSummary, elements.toast,
    elements.member, elements.task, e('div', {id:'feed'}, elements.message), elements.raw, elements.narrator);
  const html = e('html', {lang:'en'}, e('head', {}, elements.title), e('body', {}, elements.loading, elements.board, elements.empty));
  const document = {
    nodeType:nodeTypes.DOCUMENT_NODE, documentElement:html, body:html.children[1],
    querySelector:selector => html.matches(selector) ? html : html.querySelector(selector),
    querySelectorAll:selector => [...(html.matches(selector) ? [html] : []), ...html.querySelectorAll(selector)],
    getElementById:id => html.querySelector('#'+id),
  };
  Object.defineProperty(document, 'title', {get:() => elements.title.textContent, set:value => { elements.title.textContent = value; }});
  const observers = [];
  class MutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; this.connected = true; }
    disconnect() { this.connected = false; }
    takeRecords() { return []; }
  }
  const location = {protocol, hostname, pathname:'/'};
  const window = {document, location, sidecar, SwarmHive:{update() {}}}; window.window = window; document.defaultView = window;
  const install = vm.runInNewContext(source, {window, document, location, Node:nodeTypes,
    MutationObserver, queueMicrotask, setTimeout, clearTimeout});
  return {window, document, elements, observers, install,
    async mutate(records) { for (const observer of observers) if (observer.connected) observer.callback(records); await nextTurn(); }
  };
}

const dictionary = {strings:{
  'swarm-ui:Swarm':'协作群', 'swarm-ui:Board':'留言板', 'swarm-ui:Live':'实时',
  'swarm-ui:Reconnecting':'重新连接', 'swarm-ui:Search':'搜索', 'swarm-ui:Search posts':'搜索帖子',
  'swarm-ui:Updates automatically':'自动更新', 'swarm-ui:{count} active':'{count} 个正在执行',
  'swarm-ui:{done} of {total}':'{done} / {total}',
  'swarm-ui:Last change: “{text}”':'最近调整：“{text}”',
  'swarm-ui:No posts yet':'暂无留言',
  'swarm-ui:coordinator':'协调员',
  'swarm-ui:Task':'任务', 'swarm-ui:Tasks':'任务', 'swarm-ui:Waiting':'等待中',
  'swarm-ui:{name} to {recipients}':'{name} 发给 {recipients}',
  'swarm-ui:{name} · {status}':'{name} · {status}',
  'swarm-ui:Go to #{sequence} ({name})':'跳转到 #{sequence}（{name}）',
  'swarm-ui:To {name}':'发给 {name}',
  'swarm-ui:Waiting for posts':'等待留言', 'swarm-ui:its machine':'其所在机器',
  'swarm-ui:Copied “{text}”. Paste it to the coordinator on {machine}.':'已复制“{text}”。请粘贴给{machine}上的协调者。',
  'swarm-ui:Retired':'已退出', 'swarm-ui:Waiting for the first post':'等待第一条留言',
  'swarm-ui:Waiting for the first post.':'等待第一条留言。',
  'swarm-ui:Shared {source} board {id}':'共享 {source} 留言板 {id}',
  'swarm-ui:Error: {detail}':'错误：{detail}',
  'swarm-ui:board CLI not found ({command})':'找不到留言板命令（{command}）',
  'swarm-ui:; set {variable}':'；请设置 {variable}',
  'swarm-ui:swarm watcher exited':'协作群监听进程已退出',
  'swarm-ui:swarm watcher exited ({reason})':'协作群监听进程已退出（{reason}）',
}};

test('Swarm translation rejects an unrelated page before observing or changing content', () => {
  const f = fixture({hostname:'unrelated.invalid'});
  assert.equal(f.install(dictionary), null);
  assert.equal(f.document.title, 'Swarm');
  assert.equal(f.elements.tab.textContent, 'Board');
  assert.equal(f.observers.length, 0);
  const http = fixture({protocol:'http:'});
  assert.equal(http.install(dictionary), null, 'the matching hostname must belong to the plugin protocol');
  assert.equal(http.elements.tab.textContent, 'Board');
  assert.equal(http.observers.length, 0);
});

test('GIF preview follows the native popup export and preserves the download', async () => {
  const f = fixture(), file = 'demo-graph.gif', blobUrl = 'blob:plugin://swarm/demo';
  const title = new Element('title'), body = new Element('body');
  const html = new Element('html',{},[new Element('head',{},[title]),body]);
  const preview = {URL:'about:blank',body,documentElement:html,querySelector:selector=>html.querySelector(selector)};
  Object.defineProperty(preview,'title',{get:()=>title.textContent,set:value=>{title.textContent=value;}});
  const listeners = new Map();
  const popup = {document:preview,
    addEventListener:(name,callback)=>listeners.set(name,callback),
    removeEventListener:(name,callback)=>{if(listeners.get(name)===callback)listeners.delete(name);}
  };
  const calls = [];
  const nativeOpen = f.window.open = function (...args) {calls.push({receiver:this,args});return popup;};
  const exportButton = new Element('button',{id:'graph-export-gif'});
  f.elements.board.append(exportButton);
  const strings = {...dictionary.strings,
    'swarm-ui:Exporting {filename}…':'正在导出 {filename}…',
    'swarm-ui:Rendering {filename}…':'正在渲染 {filename}…',
    'swarm-ui:Download {filename}':'下载 {filename}',
    'swarm-ui:{title} graph replay':'{title}的协作图回放',
    'swarm-ui:{count} frames · {size}':'{count} 帧 · {size}',
  };
  const api = f.install({strings});
  assert.equal(f.window.open('https://example.invalid','_blank','noopener,noreferrer'),popup);
  assert.equal(f.observers.length,1);

  exportButton.disabled = true;
  assert.equal(f.window.open('','_blank'),popup);
  assert.equal(calls[1].receiver,f.window);
  assert.deepEqual(calls[1].args,['','_blank']);
  preview.title = 'Exporting '+file+'…';
  body.textContent = 'Rendering '+file+'…';
  await f.mutate([]);
  assert.equal(preview.title,'正在导出 '+file+'…');
  assert.equal(body.textContent,'正在渲染 '+file+'…');

  const image = new Element('img',{src:blobUrl,alt:'Demo $& {title} graph replay'});
  const link = new Element('a',{href:blobUrl,download:file},['Download '+file]);
  const meta = new Element('span',{},['1 frame · 2 KB']);
  preview.title = file;
  body.childNodes.length = 0;
  body.append(image,new Element('div',{},[link,meta]));
  await f.mutate([]);
  assert.equal(preview.title,file);
  assert.equal(image.getAttribute('alt'),'Demo $& {title}的协作图回放');
  assert.equal(link.textContent,'下载 '+file);
  assert.equal(meta.textContent,'1 帧 · 2 KB');
  assert.equal(link.getAttribute('href'),blobUrl);
  assert.equal(link.getAttribute('download'),file);
  api.refresh({strings:{...strings,'swarm-ui:Download {filename}':'保存 {filename}'}});
  assert.equal(link.textContent,'保存 '+file);
  api.uninstall();
  assert.equal(f.window.open,nativeOpen);
  assert.equal(listeners.size,0);
  assert.equal(image.getAttribute('alt'),'Demo $& {title} graph replay');
  assert.equal(link.textContent,'Download '+file);
  assert.equal(meta.textContent,'1 frame · 2 KB');
});

test('Swarm UI projection follows native updates, protects data, refreshes and restores cleanly', async () => {
  const f = fixture(), api = f.install(dictionary);
  assert.equal(api.version, '0.3.50');
  assert.equal(f.document.title, '协作群');
  assert.equal(f.elements.tab.textContent, '留言板');
  assert.equal(f.elements.tab.getAttribute('data-tab'), 'feed');
  assert.equal(f.elements.search.getAttribute('placeholder'), '搜索');
  assert.equal(f.elements.search.getAttribute('aria-label'), '搜索帖子');
  assert.equal(f.elements.liveRoot.getAttribute('title'), '自动更新');
  assert.equal(f.elements.live.textContent, '实时');
  assert.equal(f.elements.progress.textContent, '2 / 5');
  assert.equal(f.elements.active.textContent, '3 个正在执行');
  assert.equal(f.elements.acknowledgement.textContent, '最近调整：“Copy $& {text}”', 'curly-quote templates preserve captured text byte for byte');
  assert.deepEqual(['member','task','message','raw','narrator'].map(key => f.elements[key].textContent),
    ['Live','Board','Last change: “Copy $& {text}”','Board','Search'], 'same-word names, tasks, replies, Raw and narrator content stay native');
  assert.equal(f.document.getElementById('swarm-title').textContent, 'Live');

  const bodyPlaceholder = new TextNode('No posts yet');
  f.elements.message.append(bodyPlaceholder);
  f.window.SwarmHive.update({members:[{name:'worker',posts:0,status:'waiting'}],messages:[]});
  await nextTurn();
  assert.equal(f.elements.doneNote.textContent, '暂无留言', 'a completed-task note uses the native no-posts fallback');
  assert.equal(bodyPlaceholder.data, 'No posts yet', 'the same words in a reply remain supplied content');
  const controlPost = Object.freeze({seq:1,agent:'worker',control:Object.freeze({op:'create'}),text:'[channel] created #work'});
  const idleWorker = {name:'worker',posts:0,status:'waiting',activity:'Previous tool summary'};
  f.window.SwarmHive.update({members:[idleWorker],messages:[controlPost]});
  await nextTurn();
  assert.equal(f.elements.doneNote.textContent,'暂无留言','control events and idle activity do not replace the no-posts fallback');
  f.window.SwarmHive.update({members:[idleWorker],messages:[{seq:2,agent:'worker',text:'No posts yet'}]});
  await nextTurn();
  assert.equal(f.elements.doneNote.textContent,'No posts yet','an ordinary member post with the same words remains data');

  const activeWorker = {name:'active-worker',posts:0,status:'working',activityKind:'tool',activity:'Waiting for posts'};
  const retiredWorker = {name:'worker',posts:0,status:'waiting',killed:true};
  const coordinator = {name:'coordinator',role:'coordinator',local:false,conversation_id:'coordinator-conversation'};
  const leadCaption = new Element('p',{},['No posts yet']);
  const leadAlias = new Element('span',{class:'o2-mauth'},['@coordinator']);
  const leadRow = new Element('article',{class:'o2-mrow coord','data-open-member':'coordinator'},[leadAlias]);
  f.elements.board.append(new Element('div',{class:'o2-lb'},[leadCaption]),leadRow);
  f.window.SwarmHive.update({members:[activeWorker,retiredWorker,coordinator],messages:[]});
  await nextTurn();
  assert.equal(leadCaption.textContent,'暂无留言');
  assert.equal(leadAlias.textContent,'@协调员');
  assert.equal(leadRow.getAttribute('data-open-member'),'coordinator','the displayed role retains its native conversation key');
  assert.equal(f.elements.memberNow.textContent, '等待留言');
  assert.equal(f.elements.memberRole.textContent, '任务', 'the active member role uses the native missing-task fallback');
  assert.equal(f.elements.runNote.textContent, '等待留言');
  assert.equal(f.elements.runNote.getAttribute('title'), '等待留言');
  assert.equal(f.elements.retiredStatus.textContent, '已退出');
  assert.equal(f.elements.goal.textContent, '等待第一条留言');
  assert.equal(f.elements.runningSummary.textContent, '等待第一条留言。');
  assert.equal(f.elements.toast.textContent, '已复制“Copy $& {text}”。请粘贴给其所在机器上的协调者。');

  const baseSnapshot = {members:[activeWorker,retiredWorker,coordinator],messages:[]};
  const threadName = new Element('b',{},['Tasks']);
  f.elements.board.append(new Element('div',{'data-o2t':'t-other'},[new Element('span',{class:'o2-tht'},[threadName])]));
  const oldPlan = {tasks:{'active-worker':'Task',worker:'Retired'},goal:{title:'Old goal',line:'Old headline'},
    threads:[{id:'t-other',title:'Tasks',tasks:['active-worker']}]};
  const emptyView = {json:{version:1,workstreams:[]}};
  f.window.SwarmHive.update({...baseSnapshot,view:emptyView,plan:oldPlan});
  await nextTurn();
  assert.equal(f.elements.memberRole.textContent,'任务','a narrator view disables old plan task titles before choosing the fallback');
  assert.equal(f.elements.retiredStatus.textContent,'已退出');
  assert.equal(f.elements.goal.textContent,'等待第一条留言','the disabled plan also does not own the headline');
  assert.equal(threadName.textContent,'任务','the disabled plan also does not own a new view\'s fallback thread title');
  f.window.SwarmHive.update({...baseSnapshot,plan:oldPlan});
  await nextTurn();
  assert.equal(f.elements.memberRole.textContent,'Task','the active plan can supply a title equal to the fallback');
  assert.equal(f.elements.retiredStatus.textContent,'Retired','the active plan can supply a real retired member title');
  assert.equal(threadName.textContent,'Tasks','the active plan can supply a same-word thread title');

  const narrator = {name:'narrator',roleWorker:true,narrator:true};
  const goalView = {version:1,goal:{title:'Waiting for the first post',line:'An actual goal detail'},
    workstreams:[{id:'real-work',title:'Actual task',owners:['active-worker'],state:'active'}]};
  const narratorSnapshot = {...baseSnapshot,members:[...baseSnapshot.members,narrator],
    messages:[{seq:3,agent:'narrator',text:'Narrator notes'}],view:{json:goalView}};
  f.window.SwarmHive.update(narratorSnapshot);
  await nextTurn();
  assert.equal(f.elements.goal.textContent,'Waiting for the first post','the explicit goal title remains supplied content');
  assert.equal(f.elements.runningSummary.textContent,'等待第一条留言。','the separate missing-headline summary stays native UI despite a supplied goal');
  f.window.SwarmHive.update({...narratorSnapshot,view:{json:{...goalView,running_summary:'Waiting for the first post.'}}});
  await nextTurn();
  assert.equal(f.elements.runningSummary.textContent,'Waiting for the first post.','an explicit running summary remains data');

  const sourcePrefix = 'Shared Lab $& {source} board swarm-fixture';
  const sourceBadge = new Element('span',{class:'o2-src'},['Lab $& {source} · unavailable']);
  f.elements.board.append(sourceBadge);
  const command = '/tmp/board $& {command} (cli)';
  const rawError = 'native stderr with $& {reason}';
  for (const [error,expected] of [
    [`board CLI not found (${command}); set SWARM_CLI`,`找不到留言板命令（${command}）；请设置 SWARM_CLI`],
    ['swarm watcher exited (SIGTERM)','协作群监听进程已退出（SIGTERM）'],
    ['swarm watcher exited','协作群监听进程已退出'],
    [rawError,rawError],
  ]) {
    sourceBadge.setAttribute('title',sourcePrefix+'\nError: '+error);
    const sourceInfo = Object.freeze({label:'Lab $& {source}',error});
    f.window.SwarmHive.update({...baseSnapshot,source:sourceInfo});
    await nextTurn();
    assert.equal(sourceBadge.getAttribute('title'),'共享 Lab $& {source} 留言板 swarm-fixture\n错误：'+expected);
    assert.equal(sourceInfo.error,error,'only the watcher-owned tooltip copy changes; source data remains native');
  }

  const boardAuthor = new Element('span',{class:'msg-author'},['@coordinator']);
  const boardRecipient = new Element('span',{},['@fix-b1-r2']);
  const incomingAuthor = new Element('span',{class:'msg-author'},['@fix-b1-r2']);
  const incomingRecipient = new Element('span',{},['@coordinator']);
  const bodyMention = new Element('span',{class:'mention',title:'coordinator · Waiting'},['@coordinator']);
  const citation = new Element('button',{class:'seq-ref',title:'Go to #71 (coordinator)','data-seq-ref':'71'},['#71']);
  const body = new Element('div',{class:'msg-body'},['User text stays raw: ',bodyMention,' ',citation]);
  const outgoing = new Element('article',{class:'msg','data-seq':'71','aria-label':'coordinator to fix-b1-r2, 12:00'},[
    new Element('header',{class:'msg-head'},[boardAuthor,new Element('span',{class:'msg-to'},[boardRecipient])]),body]);
  const incoming = new Element('article',{class:'msg','data-seq':'72','aria-label':'fix-b1-r2 to coordinator, 12:01'},[
    new Element('header',{class:'msg-head'},[incomingAuthor,new Element('span',{class:'msg-to'},[incomingRecipient])])]);
  const systemMeta = new Element('span',{class:'sys-text',title:'#73 · coordinator · 12:02'},['coordinator created #main']);
  f.document.getElementById('feed').append(outgoing,incoming,new Element('div',{class:'msg msg-system','data-seq':'73'},[systemMeta]));
  const replayAuthor = new Element('span',{class:'msg-author'},['fix-b1-r2']);
  const replayRecipient = new Element('span',{},['@coordinator']);
  f.elements.board.append(new Element('div',{id:'replay-caption'},[
    new Element('div',{class:'msg-head'},[replayAuthor,new Element('span',{class:'msg-to'},[replayRecipient])])]));
  const waitingTarget = new Element('span',{class:'o2-mstat warn'},['→ @coordinator']);
  const graphName = new Element('text',{class:'node-label'},['coordina…']);
  const recipientOption = new Element('option',{value:'coordinator'},['To coordinator']);
  f.elements.board.append(waitingTarget,new Element('svg',{id:'graph'},[
    new Element('g',{class:'node','data-conv':'coordinator-conversation'},[graphName])]),
    new Element('select',{id:'f-mention'},[recipientOption]));
  const posted = Object.freeze([
    Object.freeze({seq:71,agent:'coordinator',mentions:Object.freeze(['fix-b1-r2']),text:'User text stays raw: @coordinator #71'}),
    Object.freeze({seq:72,agent:'fix-b1-r2',mentions:Object.freeze(['coordinator']),text:'A reply'}),
    Object.freeze({seq:73,agent:'coordinator',control:Object.freeze({type:'create'}),text:'[channel] coordinator created #main'})
  ]);
  const namedSnapshot = {members:[{...activeWorker,activityKind:'thinking'},retiredWorker,
    {...coordinator,owner:{label:'its machine'}},{name:'fix-b1-r2',role:'worker'}],messages:posted,
    plan:oldPlan,view:{json:{headline:'Waiting for the first post',workstreams:[
      {id:'retired-task',title:'Retired',owners:['worker'],state:'done'},
      {id:'active-task',title:'Task',owners:['active-worker'],state:'active',note:'Waiting for posts'},
    ]}}};
  f.window.SwarmHive.update(namedSnapshot);
  await nextTurn();
  assert.equal(f.elements.memberNow.textContent, 'Waiting for posts', 'thinking text remains activity data');
  assert.equal(f.elements.memberRole.textContent, 'Task', 'a supplied same-word task title remains data');
  assert.equal(f.elements.runNote.textContent, 'Waiting for posts');
  assert.equal(f.elements.runNote.getAttribute('title'), 'Waiting for posts');
  assert.equal(f.elements.retiredStatus.textContent, 'Retired', 'a same-word narrator task title remains supplied data');
  assert.equal(f.elements.goal.textContent, 'Waiting for the first post', 'a narrator headline is not a missing-post fallback');
  assert.equal(f.elements.runningSummary.textContent, 'Waiting for the first post.');
  assert.equal(f.elements.toast.textContent, '已复制“Copy $& {text}”。请粘贴给its machine上的协调者。', 'a real machine label remains verbatim');
  assert.deepEqual([boardAuthor.textContent,boardRecipient.textContent,incomingAuthor.textContent,incomingRecipient.textContent],
    ['@协调员','@fix-b1-r2','@fix-b1-r2','@协调员'], 'both Board header directions share the native member alias');
  assert.deepEqual([replayAuthor.textContent,replayRecipient.textContent],['fix-b1-r2','@协调员']);
  assert.equal(outgoing.getAttribute('aria-label'),'协调员 发给 fix-b1-r2，12:00');
  assert.equal(incoming.getAttribute('aria-label'),'fix-b1-r2 发给 协调员，12:01');
  assert.equal(bodyMention.getAttribute('title'),'协调员 · 等待中');
  assert.equal(citation.getAttribute('title'),'跳转到 #71（协调员）');
  assert.equal(systemMeta.getAttribute('title'),'#73 · 协调员 · 12:02');
  assert.equal(systemMeta.textContent,'coordinator created #main','the control message body stays supplied content');
  assert.equal(waitingTarget.textContent,'→ @协调员');
  assert.equal(graphName.textContent,'协调员','a clipped node label retains its proven member identity');
  assert.equal(recipientOption.textContent,'发给 协调员');
  assert.equal(recipientOption.getAttribute('value'),'coordinator');
  assert.equal(outgoing.getAttribute('data-seq'),'71');
  assert.equal(citation.getAttribute('data-seq-ref'),'71');
  assert.equal(body.textContent,'User text stays raw: @coordinator #71','authored mentions remain original message content');
  assert.equal(posted[0].agent,'coordinator');
  assert.equal(posted[1].mentions[0],'coordinator','snapshot identities and routing recipients remain untouched');

  replayAuthor.childNodes[0].data = 'coordinator';
  replayRecipient.childNodes[0].data = '@fix-b1-r2';
  await f.mutate([{type:'characterData',target:replayAuthor.childNodes[0]}, {type:'characterData',target:replayRecipient.childNodes[0]}]);
  assert.deepEqual([replayAuthor.textContent,replayRecipient.textContent],['协调员','@fix-b1-r2']);
  f.window.SwarmHive.update({...namedSnapshot,members:namedSnapshot.members.map(member => member.name === 'coordinator' ? {...member,role:'worker'} : member)});
  await nextTurn();
  assert.equal(boardAuthor.textContent,'@coordinator','an ordinary worker with the same name is not the default coordinator');
  assert.equal(incomingRecipient.textContent,'@coordinator');
  assert.equal(replayAuthor.textContent,'coordinator');
  assert.equal(graphName.textContent,'coordina…');
  f.window.SwarmHive.update(namedSnapshot);
  await nextTurn();

  const status = f.elements.live.childNodes[0];
  status.data = 'Reconnecting';
  const added = new Element('span', {class:'o2-pchip'}, ['5 active']);
  f.elements.board.append(added);
  f.elements.search.setAttribute('placeholder', 'Search');
  await f.mutate([{type:'characterData',target:status}, {type:'childList',target:f.elements.board,addedNodes:[added]},
    {type:'attributes',target:f.elements.search,attributeName:'placeholder'}]);
  assert.equal(f.elements.live.textContent, '重新连接');
  assert.equal(added.textContent, '5 个正在执行');
  assert.equal(f.elements.search.getAttribute('placeholder'), '搜索');

  api.refresh({strings:{...dictionary.strings, 'swarm-ui:Board':'公告板', 'swarm-ui:Search':'查找','swarm-ui:coordinator':'统筹员'}});
  assert.equal(f.elements.tab.textContent, '公告板');
  assert.equal(f.elements.search.getAttribute('placeholder'), '查找');
  assert.equal(f.elements.task.textContent, 'Board');
  assert.equal(boardAuthor.textContent,'@统筹员');
  assert.equal(incomingRecipient.textContent,'@统筹员');
  assert.equal(replayAuthor.textContent,'统筹员');
  assert.equal(bodyMention.getAttribute('title'),'统筹员 · 等待中');
  assert.equal(citation.getAttribute('title'),'跳转到 #71（统筹员）');
  assert.equal(body.textContent,'User text stays raw: @coordinator #71');

  api.uninstall();
  assert.equal(f.document.title, 'Swarm');
  assert.equal(f.elements.tab.textContent, 'Board');
  assert.equal(f.elements.search.getAttribute('placeholder'), 'Search');
  assert.equal(f.elements.search.getAttribute('aria-label'), 'Search posts');
  assert.equal(f.elements.liveRoot.getAttribute('title'), 'Updates automatically');
  assert.equal(f.elements.live.textContent, 'Reconnecting', 'restore the latest native state, rather than the initial state');
  assert.equal(f.elements.progress.textContent, '2 of 5');
  assert.equal(f.elements.acknowledgement.textContent, 'Last change: “Copy $& {text}”');
  assert.equal(f.elements.doneNote.textContent, 'No posts yet');
  assert.equal(leadCaption.textContent,'No posts yet');
  assert.equal(leadAlias.textContent,'@coordinator');
  assert.equal(f.elements.memberNow.textContent, 'Waiting for posts');
  assert.equal(f.elements.memberRole.textContent, 'Task');
  assert.equal(f.elements.runNote.textContent, 'Waiting for posts');
  assert.equal(f.elements.runNote.getAttribute('title'), 'Waiting for posts');
  assert.equal(f.elements.retiredStatus.textContent, 'Retired');
  assert.equal(f.elements.goal.textContent, 'Waiting for the first post');
  assert.equal(f.elements.runningSummary.textContent, 'Waiting for the first post.');
  assert.equal(f.elements.toast.textContent, 'Copied “Copy $& {text}”. Paste it to the coordinator on its machine.');
  assert.equal(threadName.textContent,'Tasks');
  assert.equal(sourceBadge.getAttribute('title'),sourcePrefix+'\nError: '+rawError);
  assert.deepEqual([boardAuthor.textContent,boardRecipient.textContent,incomingAuthor.textContent,incomingRecipient.textContent],
    ['@coordinator','@fix-b1-r2','@fix-b1-r2','@coordinator']);
  assert.deepEqual([replayAuthor.textContent,replayRecipient.textContent],['coordinator','@fix-b1-r2']);
  assert.equal(outgoing.getAttribute('aria-label'),'coordinator to fix-b1-r2, 12:00');
  assert.equal(incoming.getAttribute('aria-label'),'fix-b1-r2 to coordinator, 12:01');
  assert.equal(bodyMention.getAttribute('title'),'coordinator · Waiting');
  assert.equal(citation.getAttribute('title'),'Go to #71 (coordinator)');
  assert.equal(systemMeta.getAttribute('title'),'#73 · coordinator · 12:02');
  assert.equal(waitingTarget.textContent,'→ @coordinator');
  assert.equal(graphName.textContent,'coordina…');
  assert.equal(recipientOption.textContent,'To coordinator');
  assert.equal(recipientOption.getAttribute('value'),'coordinator');
  assert.equal(added.textContent, '5 active');
  assert.ok(f.observers.length > 0);
  assert.ok(f.observers.every(observer => !observer.connected));
  status.data = 'Live';
  await f.mutate([{type:'characterData',target:status}]);
  assert.equal(f.elements.live.textContent, 'Live', 'a disconnected observer cannot translate after uninstall');
});

test('current Hive wait groups and live tooltips keep member names, notes and thinking content intact', async () => {
  const f = fixture();
  const strings = {...dictionary.strings, 'swarm-ui:Waiting on @{name}':'等待 @{name}',
    'swarm-ui:{count} waiting on @{name}':'{count} 项等待 @{name}', 'swarm-ui:{count} in review':'{count} 项检查中',
    'swarm-ui:Latest action: {text}':'最近操作：{text}', 'swarm-ui:Thinking: {text}':'思考中：{text}',
    'swarm-ui:Stuck':'已卡住', 'swarm-ui:Waiting for your reply in chat':'等待你的回复'};
  const e = (tag,attrs,...children) => new Element(tag,attrs,children);
  const group = e('b',{},'Stuck'), waiting = e('span',{class:'o2-tw'},'Waiting on @other-agent');
  const chip = e('span',{class:'o2-pchip'},'2 waiting on @coordinator');
  const review = e('span',{class:'o2-pchip'},'1 in review');
  const activity = e('p',{class:'o2-runnote o2-live',title:'Latest action: Waiting for posts\nOriginal note'},
    e('span',{class:'animate-shimmer-text'},'Waiting for posts'));
  const thinking = e('div',{class:'o2-mnow o2-mact',title:'Thinking: Waiting for posts'},
    e('span',{class:'animate-shimmer-text'},'Waiting for posts'));
  const reply = e('div',{class:'o2-mnow'},'Waiting for your reply in chat');
  f.elements.board.append(e('div',{class:'o2-thh'},e('span',{class:'o2-tht'},group)), waiting,chip,review,activity,thinking,
    e('div',{class:'o2-mrow coord needs_you','data-open-member':'the-lead'},reply));
  const api = f.install({strings});
  const snap = {members:[{name:'the-lead',role:'coordinator',status:'waiting',replied:true}],messages:[]};
  f.window.SwarmHive.update(snap);
  await nextTurn();
  assert.deepEqual([group,waiting,chip,review,reply].map(el => el.textContent),
    ['已卡住','等待 @other-agent','2 项等待 @协调员','1 项检查中','等待你的回复']);
  assert.equal(activity.textContent,'等待留言');
  assert.equal(activity.getAttribute('title'),'最近操作：等待留言\nOriginal note');
  assert.equal(thinking.textContent,'Waiting for posts');
  assert.equal(thinking.getAttribute('title'),'思考中：Waiting for posts');
  f.window.SwarmHive.update({...snap,view:{json:{threads:[{title:'Stuck'}]}}});
  await nextTurn();
  assert.equal(group.textContent,'Stuck');
  api.uninstall();
  assert.equal(activity.getAttribute('title'),'Latest action: Waiting for posts\nOriginal note');
});

test('Swarm history keeps loading, retry, search and missing-post feedback in Chinese', async () => {
  const f = fixture();
  const heading = new Element('div',{class:'feed-empty-title'},['Searching earlier posts…']);
  const detail = new Element('div',{},['Loading 1 earlier post.']);
  const retry = new Element('button',{'data-load-earlier':''},['Retry loading earlier posts']);
  const banner = new Element('button',{'data-load-earlier':''},['Loading earlier posts… (21 older)']);
  const authored = new Element('div',{class:'msg-body'},['Searching earlier posts…']);
  f.document.getElementById('feed').append(new Element('div',{class:'feed-empty'},[heading,detail,retry]),banner,authored);
  f.elements.toast.textContent = 'Could not load earlier posts';

  const dict = JSON.parse(fs.readFileSync(new URL('../runtime/translations.json',import.meta.url),'utf8'));
  const api = f.install(dict);
  assert.deepEqual([heading,detail,retry,banner,authored,f.elements.toast].map(el => el.textContent),[
    '正在搜索更早的留言…','正在加载 1 条较早留言。','重试加载更早的留言','正在加载更早的留言…（还有 21 条）',
    'Searching earlier posts…','无法加载更早的留言'
  ]);

  heading.textContent = 'No loaded posts match';
  detail.textContent = '21 earlier posts could not be loaded.';
  banner.textContent = 'Retry loading 21 earlier posts';
  f.elements.toast.textContent = 'Post #744 was not found';
  await f.mutate([]);
  assert.deepEqual([heading,detail,banner,f.elements.toast].map(el => el.textContent),[
    '已加载的留言中没有匹配项','有 21 条较早留言未能加载。','重试加载 21 条较早留言','未找到留言 #744'
  ]);
  banner.textContent = 'Show 1 earlier post (21 older)';
  await f.mutate([]);
  assert.equal(banner.textContent,'显示更早的 1 条留言（还有 21 条）');
  api.uninstall();
  assert.equal(banner.textContent,'Show 1 earlier post (21 older)');
});

test('hive graph translates fixed roles, progress and legends while preserving custom thread labels and bee actions', async () => {
  const f = fixture(), e = (tag, attrs, ...children) => new Element(tag,attrs,children);
  const userCell = e('path',{class:'hv-cell sel','data-c':'0'},e('title',{},'Other · 1/1 done · @s2-od-1'));
  const otherCell = e('path',{class:'hv-cell','data-c':'1'},e('title',{},'Other · 1/1 done · @s2-od-2'));
  const hub = e('title',{},'Coordinator · 121 of 125 done');
  const user = e('text',{class:'hv-t'},'Other'), other = e('text',{class:'hv-t'},'Other');
  const count = e('text',{class:'hv-n'},'121 of 125 done');
  const graph = e('svg',{class:'hv-svg'},e('path',{class:'hv-cell','data-c':'-1'},hub),userCell,otherCell,
    e('text',{class:'hv-t'},'Coordinator'),count,user,e('text',{class:'hv-n'},'1/1'),other,e('text',{class:'hv-n'},'1/1'));
  const bee = e('button',{'data-n':'s2-od-1',class:'hv-bee',title:'@s2-od-1 · Review schema · Waiting on @coordinator'},
    e('span',{class:'hv-nm'},'s2-od-1'));
  const button = e('button',{id:'gview-hive','data-gview':'hive'},'Hive');
  const key = e('span',{},e('i',{class:'hv-km'}),'Message just sent');
  const card = e('b',{},'Other'), note = e('span',{},'Working');
  f.elements.board.append(button,e('div',{class:'hv','data-size':'full'},graph,bee,e('div',{class:'hv-key'},key),e('div',{class:'hv-cht'},card,note)));
  const dict = JSON.parse(fs.readFileSync(new URL('../runtime/translations.json',import.meta.url),'utf8'));
  const api = f.install(dict);
  f.window.SwarmHive.update({members:[],messages:[],plan:{threads:[{title:'Other',tasks:['s2-od-1']}]}});
  await nextTurn();
  assert.equal(button.textContent,'蜂巢图');
  assert.equal(button.getAttribute('data-gview'),'hive');
  assert.equal(key.textContent,'刚发出的留言');
  assert.equal(hub.textContent,'协调员 · 已完成 121 / 125 项任务');
  assert.equal(user.textContent,'Other');
  assert.equal(other.textContent,'其他');
  assert.equal(card.textContent,'Other');
  assert.equal(note.textContent,'Working');
  assert.equal(userCell.textContent,'Other · 已完成 1 / 1 项任务 · @s2-od-1');
  assert.equal(otherCell.textContent,'其他 · 已完成 1 / 1 项任务 · @s2-od-2');
  assert.equal(bee.getAttribute('title'),'@s2-od-1 · Review schema · 正在等待 @协调员');
  assert.equal(bee.getAttribute('data-n'),'s2-od-1');
  count.textContent = '4 of 125 done';
  await f.mutate([]);
  assert.equal(count.textContent,'已完成 4 / 125 项任务');
  api.uninstall();
  assert.equal(other.textContent,'Other');
  assert.equal(userCell.textContent,'Other · 1/1 done · @s2-od-1');
  assert.equal(count.textContent,'4 of 125 done');
});

test('early document-start bootstrap translates before DOMContentLoaded, hooks SwarmHive.map, and cleans up if uninstalled early', async () => {
  const e = (tag, attrs, ...children) => new Element(tag, attrs, children);
  const title = e('title', {}, 'Swarm');
  const head = e('head', {}, title);
  const body = e('body', {});
  const html = e('html', { lang: 'en' }, head, body);
  const listeners = new Map();
  const doc = {
    nodeType: nodeTypes.DOCUMENT_NODE,
    readyState: 'loading',
    documentElement: html,
    head,
    body,
    querySelector: selector => html.matches(selector) ? html : html.querySelector(selector),
    querySelectorAll: selector => [...(html.matches(selector) ? [html] : []), ...html.querySelectorAll(selector)],
    getElementById: id => html.querySelector('#' + id),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
  };
  const observers = [];
  let takeRecordsCalls = 0;
  class MutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target, options) { this.target = target; this.options = options; this.connected = true; }
    disconnect() { this.connected = false; }
    takeRecords() { takeRecordsCalls++; return []; }
  }
  const location = { protocol: 'plugin:', hostname: 'swarm--swarm_board-999', pathname: '/' };
  const window = { document: doc, location };
  window.window = window; doc.defaultView = window;
  const install = vm.runInNewContext(source, {
    window, document: doc, location, Node: nodeTypes, MutationObserver, queueMicrotask, setTimeout, clearTimeout,
  });

  // Installed at document-start before sidecar, #loading, #board, #empty or SwarmHive exist.
  const api = install(dictionary);
  assert.ok(api, 'early boot must arm during loading');
  assert.equal(html.getAttribute('lang'), 'zh-CN');
  assert.equal(observers.length, 1);

  // Simulate preload.js + HTML parser finishing #loading, #board, #empty while still loading.
  window.sidecar = {};
  const loading = e('div', { id: 'loading', 'data-testid': 'swarm-loading' }, e('p', { class: 'loading-caption' }, 'Swarm'));
  const tab = e('button', { id: 'tabbtn-feed' }, 'Board');
  const board = e('div', { id: 'board', 'data-testid': 'swarm-board' }, tab);
  const empty = e('section', { id: 'empty', 'data-testid': 'swarm-empty-state' });
  body.append(loading, board, empty);
  observers[0].callback([{ type: 'childList', target: body, addedNodes: [loading, board, empty] }]);

  // Already translated synchronously before DOMContentLoaded / first paint!
  assert.equal(title.textContent, '协作群');
  assert.equal(tab.textContent, '留言板');
  assert.ok(takeRecordsCalls > 0, 'scan must discard its own mutations via takeRecords');

  // Simulate hive.js defining SwarmHive with map() just before DOMContentLoaded.
  let mapped = 0;
  const hiveWrap = e('div', { id: 'hive' });
  board.append(hiveWrap);
  window.SwarmHive = {
    update() {},
    map(snap, el) {
      mapped++;
      el.append(e('span', { class: 'hv-nm' }, 'coordinator'));
    },
  };
  doc.readyState = 'interactive';
  for (const fn of [...(listeners.get('DOMContentLoaded') ?? [])]) fn();
  await nextTurn();

  // Trigger map() and confirm the hook captured snapshot and translated the rendered hive node.
  window.SwarmHive.map({ members: [{ name: 'coordinator', role: 'coordinator' }], messages: [] }, hiveWrap);
  await nextTurn();
  assert.equal(mapped, 1);
  assert.equal(hiveWrap.textContent, '协调员');

  api.uninstall();
  assert.equal(html.getAttribute('lang'), 'en');
  assert.equal(tab.textContent, 'Board');
  assert.ok(observers.every(o => !o.connected));

  // Uninstalling while still in loading state must cleanly cancel boot listeners/observers.
  const body2 = e('body', {});
  const html2 = e('html', { lang: 'en' }, e('head', {}, e('title', {}, 'Swarm')), body2);
  const listeners2 = new Map();
  const doc2 = {
    nodeType: nodeTypes.DOCUMENT_NODE, readyState: 'loading', documentElement: html2, body: body2,
    querySelector: s => html2.querySelector(s), querySelectorAll: s => html2.querySelectorAll(s), getElementById: id => html2.querySelector('#' + id),
    addEventListener(type, fn) { if (!listeners2.has(type)) listeners2.set(type, new Set()); listeners2.get(type).add(fn); },
    removeEventListener(type, fn) { listeners2.get(type)?.delete(fn); },
  };
  const win2 = { document: doc2, location };
  win2.window = win2; doc2.defaultView = win2;
  const install2 = vm.runInNewContext(source, {
    window: win2, document: doc2, location, Node: nodeTypes, MutationObserver, queueMicrotask, setTimeout, clearTimeout,
  });
  const api2 = install2(dictionary);
  assert.ok(api2);
  api2.uninstall();
  assert.equal(html2.getAttribute('lang'), 'en');
  assert.equal(listeners2.get('DOMContentLoaded')?.size ?? 0, 0);
  assert.equal(listeners2.get('readystatechange')?.size ?? 0, 0);
});

test('incremental MutationObserver scan skips unrelated #feed subtree for O(1) updates', async () => {
  const f = fixture();
  const e = (tag, attrs, ...children) => new Element(tag, attrs, children);
  const feed = f.document.getElementById('feed');
  // Populate #feed with many markdown-like nodes.
  for (let i = 0; i < 60; i++) {
    feed.append(e('article', { class: 'msg', 'data-seq': String(i + 1) }, e('div', { class: 'msg-body' }, e('code', {}, 'snippet ' + i))));
  }
  const ov = e('section', { id: 'tab-overview' }, e('div', { id: 'ov-plain' }));
  const mem = e('section', { id: 'tab-members' });
  const graphTab = e('section', { id: 'tab-graph' }, e('div', { id: 'hive' }));
  const chip = e('span', { class: 'o2-pchip' }, '2 active');
  ov.children[0].append(chip);
  f.elements.board.append(ov, mem, graphTab);

  const api = f.install(dictionary);
  assert.equal(chip.textContent, '2 个正在执行');

  // Spy on feed.querySelectorAll to prove unrelated mutations never touch #feed.
  let feedQsaCalls = 0;
  const origFeedQsa = feed.querySelectorAll.bind(feed);
  feed.querySelectorAll = (...args) => { feedQsaCalls++; return origFeedQsa(...args); };

  chip.childNodes[0].data = '7 active';
  await f.mutate([{ type: 'characterData', target: chip.childNodes[0] }]);
  assert.equal(chip.textContent, '7 个正在执行');
  assert.equal(feedQsaCalls, 0, 'an overview mutation must never scan #feed');

  f.elements.live.childNodes[0].data = 'Reconnecting';
  await f.mutate([{ type: 'characterData', target: f.elements.live.childNodes[0] }]);
  assert.equal(f.elements.live.textContent, '重新连接');
  assert.equal(feedQsaCalls, 0, 'a header status mutation must never scan #feed');

  api.uninstall();
});

test('SwarmHive.update with fresh polled snapshot and unchanged metadata skips #feed rescan', async () => {
  const f = fixture();
  const e = (tag, attrs, ...children) => new Element(tag, attrs, children);
  const feed = f.document.getElementById('feed');
  for (let i = 0; i < 120; i++) {
    feed.append(e('article', { class: 'msg', 'data-seq': String(i + 1) },
      e('header', { class: 'msg-head' }, e('span', { class: 'msg-author' }, '@coordinator')),
      e('div', { class: 'msg-body' }, 'Message body ' + i)));
  }
  const ovStatusBadge = e('span', { class: 'badge' }, 'Live');
  const ovStatus = e('div', { id: 'ov-status' }, ovStatusBadge);
  const ovLabelText = e('span', { class: 'ov-label-text' }, 'Board');
  const ovLabel = e('div', { id: 'ov-label' }, ovLabelText);
  const ovSystem = e('div', { id: 'ov-system' });
  const ovPlain = f.document.getElementById('ov-plain');
  const chip = e('span', { class: 'o2-pchip' }, '2 active');
  ovPlain.append(chip);
  const ovTab = e('section', { id: 'tab-overview' }, ovStatus, ovLabel, ovSystem);
  const memTab = e('section', { id: 'tab-members' });
  const graphTab = e('section', { id: 'tab-graph' }, e('div', { id: 'hive' }));
  // Move #ov-plain inside #tab-overview as in real DOM.
  f.elements.board.childNodes = f.elements.board.childNodes.filter(n => n !== ovPlain);
  ovTab.append(ovPlain);
  f.elements.board.append(ovTab, memTab, graphTab);

  // Simulate SwarmHive.update mutating #ov-plain and #ov-status with a fresh JSON.parse snapshot each poll.
  f.window.SwarmHive.update = (snap, container) => {
    if (container === ovPlain) {
      chip.textContent = `${snap.activeCount} active`;
      ovStatusBadge.textContent = snap.badge;
    }
  };

  const api = f.install(dictionary);
  const makeSnap = (activeCount, badge, overrides = {}) => ({
    id: 'swarm-1',
    title: 'Perf Swarm',
    source: { label: 'Local', error: '' },
    members: [
      { name: 'coordinator', role: 'coordinator', status: 'waiting', killed: false, local: true },
      { name: 'worker-1', role: 'worker', status: 'working', killed: false, local: true },
    ],
    messages: [{ seq: 1, agent: 'coordinator', text: 'hello' }],
    view: { json: { version: 1, workstreams: [] } },
    activeCount,
    badge,
    ...overrides,
  });

  // First snapshot establishes baseline metadata (performs full scan once).
  f.window.SwarmHive.update(makeSnap(3, 'Live'), ovPlain);
  await nextTurn();
  assert.equal(chip.textContent, '3 个正在执行');
  assert.equal(ovStatusBadge.textContent, '实时');

  // Spy on #feed.querySelectorAll for subsequent polled snapshots with unchanged metadata.
  let feedQsaCalls = 0;
  const origFeedQsa = feed.querySelectorAll.bind(feed);
  feed.querySelectorAll = (...args) => { feedQsaCalls++; return origFeedQsa(...args); };

  // Repeated polls create brand-new snapshot objects with identical metadata.
  f.window.SwarmHive.update(makeSnap(5, 'Reconnecting'), ovPlain);
  await nextTurn();
  assert.equal(chip.textContent, '5 个正在执行');
  assert.equal(ovStatusBadge.textContent, '重新连接');
  assert.equal(feedQsaCalls, 0, 'unchanged-metadata SwarmHive.update(snap, #ov-plain) must never scan #feed');

  f.window.SwarmHive.update(makeSnap(8, 'Live'), ovPlain);
  await nextTurn();
  assert.equal(chip.textContent, '8 个正在执行');
  assert.equal(ovStatusBadge.textContent, '实时');
  assert.equal(feedQsaCalls, 0, 'repeated polls must continue skipping #feed');

  // When metadata actually changes (e.g. coordinator role changes), full scan updates #feed too.
  f.window.SwarmHive.update(makeSnap(8, 'Live', {
    members: [
      { name: 'coordinator', role: 'worker', status: 'waiting', killed: false, local: true },
      { name: 'worker-1', role: 'worker', status: 'working', killed: false, local: true },
    ],
  }), ovPlain);
  await nextTurn();
  assert.ok(feedQsaCalls > 0, 'metadata change must trigger full scan including #feed');

  api.uninstall();
});

test('Swarm progress tooltip localizes X of Y done and duration localizes single-unit intervals', async () => {
  const f = fixture();
  const e = (tag, attrs, ...children) => new Element(tag, attrs, children);
  const progOf = e('span', { class: 'o2-tprog', title: '3 of 5 done' }, '3 of 5');
  const progSlash = e('span', { class: 'o2-tprog', title: '3/5 done' }, '3/5');
  const replayDur = e('span', { id: 'replay-label' }, 'over 5m');
  const replayHours = e('b', {}, 'over 2h');
  replayDur.append(replayHours);
  f.elements.board.append(progOf, progSlash, replayDur);

  const dict = JSON.parse(fs.readFileSync(new URL('../runtime/translations.json', import.meta.url), 'utf8'));
  const api = f.install(dict);
  assert.equal(progOf.getAttribute('title'), '3 / 5 已完成');
  assert.equal(progSlash.getAttribute('title'), '3 / 5 已完成');
  assert.equal(replayDur.childNodes[0].data, '持续 5 分钟');
  assert.equal(replayHours.textContent, '持续 2 小时');
  api.uninstall();
  assert.equal(progOf.getAttribute('title'), '3 of 5 done');
  assert.equal(replayDur.childNodes[0].data, 'over 5m');
  assert.equal(replayHours.textContent, 'over 2h');
});

test('first load avoids double #feed scan, member/view/removal updates skip #feed, and leaf #id updates stay O(1)', async () => {
  const f = fixture();
  const e = (tag, attrs, ...children) => new Element(tag, attrs, children);
  const feed = f.document.getElementById('feed');
  // Start with an empty #feed (fresh boot before app.js renders messages).
  feed.childNodes = [];
  const ovStatusBadge = e('span', { class: 'badge' }, 'Live');
  const ovStatus = e('div', { id: 'ov-status' }, ovStatusBadge);
  const ovPlain = f.document.getElementById('ov-plain');
  const chip = e('span', { class: 'o2-pchip' }, '1 active');
  ovPlain.append(chip);
  const ovTab = e('section', { id: 'tab-overview' }, ovStatus);
  const memTab = e('section', { id: 'tab-members' });
  const graphTab = e('section', { id: 'tab-graph' }, e('div', { id: 'hive' }));
  const agentsEl = e('div', { id: 'agents' });
  f.elements.board.childNodes = f.elements.board.childNodes.filter(n => n !== ovPlain);
  ovTab.append(ovPlain);
  f.elements.board.append(ovTab, memTab, graphTab, agentsEl);

  f.window.SwarmHive.update = (snap, container) => {
    if (container === ovPlain) {
      chip.textContent = `${snap.members.length} active`;
      ovStatusBadge.textContent = snap.badge || 'Live';
    }
  };

  const api = f.install(dictionary);

  let feedBucketQsaCalls = 0;
  const origFeedQsa = feed.querySelectorAll.bind(feed);
  feed.querySelectorAll = (sel, ...args) => {
    if (typeof sel === 'string' && sel.includes('#feed')) feedBucketQsaCalls++;
    return origFeedQsa(sel, ...args);
  };

  // First load: app.js renders #feed and synchronously calls SwarmHive.update(snap, #ov-plain).
  const msg1 = e('article', { class: 'msg', 'data-seq': '1' },
    e('header', { class: 'msg-head' }, e('span', { class: 'msg-author' }, '@coordinator')),
    e('div', { class: 'msg-body' }, 'Hello'));
  let msg1QsaCalls = 0;
  const origMsg1Qsa = msg1.querySelectorAll.bind(msg1);
  msg1.querySelectorAll = (sel, ...args) => {
    if (typeof sel === 'string' && sel.includes('#feed')) msg1QsaCalls++;
    return origMsg1Qsa(sel, ...args);
  };
  feed.append(msg1);
  const baseSnap = {
    id: 'swarm-perf',
    title: 'Perf',
    source: { label: 'Local', error: '' },
    members: [
      { name: 'coordinator', role: 'coordinator', status: 'waiting', killed: false, local: true },
      { name: 'worker-1', role: 'worker', status: 'working', killed: false, local: true },
    ],
    messages: [{ seq: 1, agent: 'coordinator', text: 'Hello' }],
    view: { json: { version: 1, workstreams: [] } },
    badge: 'Live',
  };
  f.window.SwarmHive.update(baseSnap, ovPlain);
  await f.mutate([{ type: 'childList', target: feed, addedNodes: [msg1], removedNodes: [] }]);
  assert.equal(msg1.querySelector('.msg-author').textContent, '@协调员');
  assert.equal(chip.textContent, '2 个正在执行');
  assert.equal(feedBucketQsaCalls, 0, 'first load must only scan the newly added message root, not rescan all of #feed');
  assert.equal(msg1QsaCalls, 1, 'newly added message must be scanned exactly once on first load');

  // Adding a new worker (member count changes, coordinator role unchanged) must NOT rescan #feed.
  const withWorker2 = {
    ...baseSnap,
    members: [
      ...baseSnap.members,
      { name: 'worker-2', role: 'worker', status: 'working', killed: false, local: true },
    ],
    badge: 'Reconnecting',
  };
  f.window.SwarmHive.update(withWorker2, ovPlain);
  await nextTurn();
  assert.equal(chip.textContent, '3 个正在执行');
  assert.equal(ovStatusBadge.textContent, '重新连接');
  assert.equal(feedBucketQsaCalls, 0, 'worker join/leave must never rescan #feed');

  // Switching view.json presence or source metadata must NOT rescan #feed.
  f.window.SwarmHive.update({ ...withWorker2, view: null, source: { label: 'Remote', error: '' } }, ovPlain);
  await nextTurn();
  assert.equal(feedBucketQsaCalls, 0, 'view/source change must never rescan #feed');

  // Pure removal childList mutation must NOT trigger a full scan of #feed.
  const tempBadge = e('span', {}, 'temp');
  agentsEl.append(tempBadge);
  agentsEl.childNodes = [];
  await f.mutate([{ type: 'childList', target: agentsEl, addedNodes: [], removedNodes: [tempBadge] }]);
  assert.equal(feedBucketQsaCalls, 0, 'pure removedNodes childList mutation must never trigger a full #feed scan');

  // Leaf ID-tagged update (#live-label) resolves via O(1) idTextRules without 70+ matches() calls.
  let liveMatchesCalls = 0;
  const origLiveMatches = f.elements.live.matches.bind(f.elements.live);
  f.elements.live.matches = sel => { liveMatchesCalls++; return origLiveMatches(sel); };
  f.elements.live.childNodes[0].data = 'Reconnecting';
  await f.mutate([{ type: 'characterData', target: f.elements.live.childNodes[0] }]);
  assert.equal(f.elements.live.textContent, '重新连接');
  assert.ok(liveMatchesCalls <= 5, `expected <= 5 matches() calls on leaf #live-label (vs 70+ before), got ${liveMatchesCalls}`);

  api.uninstall();
});
