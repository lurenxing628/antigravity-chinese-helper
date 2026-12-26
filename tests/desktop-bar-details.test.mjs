import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import {fixture as controllerFixture, model, settle, deferred, usage, record, state} from './helpers/metrics-fixture.mjs';

const renderer = fs.readFileSync(new URL('../runtime/renderer.js', import.meta.url), 'utf8');
const viewStart = renderer.indexOf('(function createContextRingView');
const viewEnd = renderer.indexOf('\n});', viewStart);
assert.ok(viewStart >= 0 && viewEnd > viewStart, 'createContextRingView factory is present');
const viewSource = renderer.slice(viewStart, viewEnd + 3);

const ctrlStart = renderer.indexOf('(function createContextRingController');
const ctrlEnd = renderer.indexOf('\n});', ctrlStart);
assert.ok(ctrlStart >= 0 && ctrlEnd > ctrlStart, 'createContextRingController factory is present');
const ctrlSource = renderer.slice(ctrlStart, ctrlEnd + 3);

class MockElement {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.isConnected = true;
    this.style = {setProperty() {}};
    this.textContent = '';
    this.rectCalls = 0;
  }
  append(...children) { for (const child of children) this.appendChild(child); }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  prepend(child) {
    child.parentElement = this;
    this.children.unshift(child);
  }
  before(...nodes) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx === -1) return;
    for (const node of nodes) node.parentElement = this.parentElement;
    this.parentElement.children.splice(idx, 0, ...nodes);
  }
  after(node) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    node.parentElement = this.parentElement;
    this.parentElement.children.splice(idx + 1, 0, node);
  }
  get previousSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] : null;
  }
  get lastChild() { return this.children.at(-1); }
  get firstChild() { return this.children[0] ?? null; }
  replaceChildren(...nodes) {
    this.children.length = 0;
    for (const node of nodes) this.appendChild(node);
  }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  hasAttribute(key) { return this.attributes.has(key); }
  removeAttribute(key) { this.attributes.delete(key); }
  attachShadow() { return this.shadowRoot = new MockElement('shadow'); }
  createTHead() { return this.appendChild(new MockElement('thead')); }
  createTBody() { return this.appendChild(new MockElement('tbody')); }
  insertRow() { return this.appendChild(new MockElement('tr')); }
  insertCell() { return this.appendChild(new MockElement('td')); }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  matches(selector) {
    if (selector === '[data-testid="model-selector-trigger"]') return this.getAttribute('data-testid') === 'model-selector-trigger';
    return false;
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (selector === '.no-focus-agent-input' && (cur.className ?? '').includes('no-focus-agent-input')) return cur;
      if (selector === '[class*="@container/input-footer"]' && (cur.className ?? '').includes('@container/input-footer')) return cur;
      if (selector === '[data-cascade-id]' && cur.getAttribute('data-cascade-id') !== null) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  getBoundingClientRect() {
    this.rectCalls++;
    return {left:20, top:20, right:160, bottom:44, width:140, height:24};
  }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }
  removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
  emit(type, properties = {}) {
    const event = {
      target:this, defaultPrevented:false, propagationStopped:false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      composedPath() {
        const path = [];
        let cur = this;
        while (cur) { path.push(cur); cur = cur.parentElement; }
        return path;
      },
      ...properties,
    };
    let element = this;
    do {
      event.currentTarget = element;
      for (const callback of element.listeners.get(type) ?? []) callback(event);
      element = event.bubbles && !event.propagationStopped ? element.parentElement : null;
    } while (element);
    return event;
  }
  remove() {
    this.isConnected = false;
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx !== -1) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
  }
}

function walkTree(root, predicate, out = []) {
  if (!root) return out;
  if (predicate(root)) out.push(root);
  if (root.shadowRoot) walkTree(root.shadowRoot, predicate, out);
  for (const child of root.children ?? []) walkTree(child, predicate, out);
  return out;
}

function viewFixture({now = new Date(2026, 9, 22, 12, 0, 0).getTime(), windowGlobals = {}, useRaf = false} = {}) {
  let clock = now, timerSeq = 0, rafSeq = 0;
  const timers = new Map(), rafQueue = new Map(), elements = [];
  let resizeCallback = null;
  const clipboardWrites = [];
  const win = new MockElement('window');
  win.innerWidth = 1200;
  win.innerHeight = 800;
  win.navigator = {
    clipboard: {
      writeText(text) { clipboardWrites.push(text); return Promise.resolve(); }
    }
  };
  win.ResizeObserver = class {
    constructor(cb) { resizeCallback = cb; }
    observe() {}
    disconnect() { resizeCallback = null; }
  };
  win.setTimeout = (cb, delay = 0) => {
    const id = ++timerSeq;
    timers.set(id, {cb, at:clock + delay});
    return id;
  };
  win.clearTimeout = id => { timers.delete(id); };
  if (useRaf) {
    win.requestAnimationFrame = cb => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    };
    win.cancelAnimationFrame = id => { rafQueue.delete(id); };
  }
  Object.assign(win, windowGlobals);

  const doc = new MockElement('document');
  doc.defaultView = win;
  doc.documentElement = {clientWidth:1200, clientHeight:800};
  doc.createElement = tag => { const el = new MockElement(tag); elements.push(el); return el; };
  doc.createElementNS = (_ns, tag) => { const el = new MockElement(tag); elements.push(el); return el; };

  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  const view = vm.runInNewContext(viewSource, {Date:ClockDate})(doc, {}, {contextOverridesEnabled:false});
  const byTestId = id => {
    const list = [...walkTree(view.host, n => n.getAttribute('data-testid') === id),
      ...walkTree(view.metricsHost, n => n.getAttribute('data-testid') === id)];
    return list[0] ?? null;
  };
  const allByTestId = id => [
    ...walkTree(view.host, n => n.getAttribute('data-testid') === id),
    ...walkTree(view.metricsHost, n => n.getAttribute('data-testid') === id),
  ];
  return {
    view, win, doc, timers, rafQueue, elements, clipboardWrites,
    now:() => clock,
    byTestId, allByTestId,
    triggerResize(width) { resizeCallback?.([{contentRect:{width}}]); },
    flushRaf() {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb();
    },
    advance(ms) {
      const target = clock + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        clock = next[1].at;
        timers.delete(next[0]);
        next[1].cb();
      }
      clock = target;
    },
  };
}

// =========================================================================
// PART 1: Controller Data Layer & Performance Optimizations
// =========================================================================

test('controller enriches per-turn usage, thinking/cacheWrite, background/compaction kinds, tools, and cache miss reasons', async t => {
  const baseMs = 1_760_000_000_000;
  const ts = offsetSec => ({seconds:BigInt(Math.floor(baseMs / 1000) + offsetSec), nanos:0});
  const richUsage = (inp, out, cache, extra = {}) => ({
    model, inputTokens:BigInt(inp), outputTokens:BigInt(out), cacheReadTokens:BigInt(cache), ...extra,
  });

  const records = [
    // Turn 0: cold start (cache 0, input 10000) + cacheWrite + thinking + tool
    {
      stepIndices:[0], plannerConfig:{planModel:model},
      metadata:{case:'chatModel', value:{
        model, modelDisplayName:'Gemini 2.5 Pro', responseModel:'gemini-2.5-pro-001',
        usage:richUsage(10000, 400, 0, {cacheCreationInputTokens:BigInt(8000), thinkingOutputTokens:BigInt(250), responseOutputTokens:BigInt(150)}),
        retryInfos:[{usage:richUsage(10000, 400, 0, {cacheCreationInputTokens:BigInt(8000), thinkingOutputTokens:BigInt(250), responseOutputTokens:BigInt(150)})}],
        timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:3n, nanos:0},
        chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:10000, maxContextTokens:256000}},
        finishedAt:ts(0),
      }},
    },
    // Turn 1: cache hit (30s later, 90% hit)
    {
      stepIndices:[1], plannerConfig:{planModel:model},
      metadata:{case:'chatModel', value:{
        model, modelDisplayName:'Gemini 2.5 Pro',
        usage:richUsage(1000, 200, 9000),
        timeToFirstToken:{seconds:0n, nanos:500000000}, streamingDuration:{seconds:1n, nanos:500000000},
        chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:11000, maxContextTokens:256000}},
        finishedAt:ts(30),
      }},
    },
    // Turn 2: TTL expired (350s later >= 300s, low hit)
    {
      stepIndices:[2], plannerConfig:{planModel:model},
      metadata:{case:'chatModel', value:{
        model, modelDisplayName:'Gemini 2.5 Pro',
        usage:richUsage(12000, 300, 500),
        timeToFirstToken:{seconds:4n, nanos:0}, streamingDuration:{seconds:2n, nanos:0},
        chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:12500, maxContextTokens:256000}},
        finishedAt:ts(380),
      }},
    },
    // Turn 3: model switch (30s later, switched to Claude)
    {
      stepIndices:[3], plannerConfig:{planModel:1402},
      metadata:{case:'chatModel', value:{
        model:1402, modelDisplayName:'Claude Sonnet 4',
        usage:richUsage(13000, 250, 0),
        timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:1n, nanos:0},
        chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:13000, maxContextTokens:200000}},
        finishedAt:ts(410),
      }},
    },
    // Turn 4: compaction (context dropped > 35%: 13000 -> 4000)
    {
      stepIndices:[4], plannerConfig:{planModel:1402},
      metadata:{case:'chatModel', value:{
        model:1402, modelDisplayName:'Claude Sonnet 4',
        usage:richUsage(4000, 100, 0),
        timeToFirstToken:{seconds:0n, nanos:800000000}, streamingDuration:{seconds:1n, nanos:200000000},
        chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:4000, maxContextTokens:200000}},
        finishedAt:ts(440),
      }},
    },
    // Turn 5: prefix-change (same model, 20s later, high input >= 1000, low hit < 25%, no context drop)
    {
      stepIndices:[5], plannerConfig:{planModel:1402},
      metadata:{case:'chatModel', value:{
        model:1402, modelDisplayName:'Claude Sonnet 4',
        usage:richUsage(4500, 150, 500),
        timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:1n, nanos:0},
        chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:5000, maxContextTokens:200000}},
        finishedAt:ts(460),
      }},
    },
    // Turn 6: non-chatModel background call (title/summary model) — must NOT be discarded and must NOT pollute main metrics
    {
      stepIndices:[6],
      metadata:{case:'titleModel', value:{
        model:9001, modelDisplayName:'Gemini Flash Lite',
        usage:richUsage(500, 20, 0),
        timeToFirstToken:{seconds:0n, nanos:200000000}, streamingDuration:{seconds:0n, nanos:200000000},
        finishedAt:ts(465),
      }},
    },
  ];

  const st = state('A', records.length);
  st.trajectorySlice.stepsSlice = {startIndex:0};
  st.trajectorySlice.totalStepsLength = records.length;
  st.trajectorySlice.stepsInSlice = [
    {metadata:{finishedGeneratingAt:ts(1), toolCall:{name:'read_file', args:{path:'/secret/prompt.txt'}}}},
    {metadata:{toolCalls:[{name:'edit_file'}, {name:'run_command'}]}},
    {metadata:{}},
    {metadata:{}},
    {step:{case:'compactionCheckpoint'}, metadata:{isCompaction:true}},
    {metadata:{}},
    {metadata:{}},
  ];

  const f = controllerFixture(st, {
    childStates:{
      sub1:state('sub1', 1),
    },
    byParent:{A:{sub1:true}},
    summaries:{
      sub1:{trajectoryMetadata:{subagentSpec:{name:'代码审查助手'}}},
    },
    metadata:req => req.cascadeId === 'A'
      ? {generatorMetadata:records.slice(req.generatorMetadataOffset)}
      : {generatorMetadata:[{
          stepIndices:[0], plannerConfig:{planModel:1402},
          metadata:{case:'chatModel', value:{
            model:1402, modelDisplayName:'Claude Sonnet 4',
            usage:richUsage(2000, 300, 6000, {thinkingOutputTokens:BigInt(120)}),
            timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:2n, nanos:0},
            finishedAt:ts(470),
          }},
        }]},
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();

  const snap = f.snapshot();
  // Backward-compatible main metrics exclude the background titleModel call (500 in / 20 out)
  assert.equal(snap.metrics.outputTokens, 400 + 200 + 300 + 250 + 100 + 150);
  assert.equal(snap.metrics.inputTokens, (10000 + 1000 + 12000 + 13000 + 4000 + 4500) + (0 + 9000 + 500 + 0 + 0 + 500));

  // Verify cacheDiagnostics & miss reasons
  const diag = snap.cacheDiagnostics;
  assert.equal(diag.ttlWindowMs, 300000);
  assert.equal(diag.cacheWrite, 8000);
  assert.equal(diag.savedTokens, diag.cacheRead);
  const mainTurns = diag.turns.filter(turn => turn.source === 'main');
  assert.equal(mainTurns.length, 6);
  assert.equal(mainTurns[0].missReason, 'cold-start');
  assert.equal(mainTurns[0].coldMiss, true);
  assert.equal(mainTurns[0].finishedAtMs, baseMs + 1000, 'step finishedGeneratingAt takes priority over metadata timestamp');
  assert.equal(mainTurns[1].coldMiss, false);
  assert.equal(mainTurns[1].missReason, null);
  assert.equal(mainTurns[2].missReason, 'ttl-expired');
  assert.equal(mainTurns[3].missReason, 'model-switch');
  assert.equal(mainTurns[4].missReason, 'compaction');
  assert.equal(mainTurns[5].missReason, 'prefix-change');

  // Verify modelBreakdown groups & subagents
  const mb = snap.modelBreakdown;
  assert.ok(mb.groups.some(g => g.source === 'main' && g.modelLabel === 'Gemini 2.5 Pro' && g.calls === 3 && g.retries === 1 && g.thinking === 250 && g.cacheWrite === 8000));
  assert.ok(mb.groups.some(g => g.source === 'main' && g.modelLabel === 'Claude Sonnet 4' && g.calls === 3));
  assert.ok(mb.groups.some(g => g.source === 'background' && g.modelLabel === 'Gemini Flash Lite' && g.calls === 1));
  assert.ok(mb.groups.some(g => g.source === 'subagent' && g.modelLabel === 'Claude Sonnet 4' && g.calls === 1 && g.agentCount === 1));
  assert.equal(mb.subagents.length, 1);
  assert.equal(mb.subagents[0].name, '代码审查助手');
  assert.equal(mb.subagents[0].thinking, 120);
  assert.equal(mb.subagents[0].hitRate, 6000 / 8000);

  // Verify requests: sorted newest first, tools extracted cleanly with NO args/secrets leaked
  const reqs = snap.requests;
  assert.equal(reqs.length, 8);
  assert.equal(reqs[0].source, 'subagent');
  assert.equal(reqs[1].source, 'background');
  assert.equal(reqs[1].kind, 'background');
  const turn0Req = reqs.find(r => r.source === 'main' && r.index === 0);
  const turn1Req = reqs.find(r => r.source === 'main' && r.index === 1);
  const turn4Req = reqs.find(r => r.source === 'main' && r.index === 4);
  assert.deepEqual(turn0Req.tools, ['read_file']);
  assert.deepEqual(turn1Req.tools, ['edit_file', 'run_command']);
  assert.equal(turn4Req.kind, 'compaction');
  assert.equal(JSON.stringify(snap).includes('/secret/prompt.txt'), false, 'zero prompt/argument privacy leak');
});

test('controller caps requests list at 200 items sorted newest first', async t => {
  const total = 230;
  const records = Array.from({length:total}, (_, i) => record(i, {
    finishedAt:{seconds:BigInt(1_760_000_000 + i), nanos:0},
  }));
  const f = controllerFixture(state('A', total), {
    metadata:req => ({generatorMetadata:records.slice(req.generatorMetadataOffset)}),
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  const reqs = f.snapshot().requests;
  assert.equal(reqs.length, 200);
  assert.equal(reqs[0].index, 229);
  assert.equal(reqs[199].index, 30);
});

test('controller throttles subagent metadata RPCs to max 3 in-flight while main runs immediately', async t => {
  const gates = {};
  let activeSubagent = 0, peakSubagent = 0;
  const startedOrder = [];
  const childIds = ['s1', 's2', 's3', 's4', 's5', 's6'];
  const childStates = Object.fromEntries(childIds.map(id => [id, state(id, 1)]));
  const byParent = {A:Object.fromEntries(childIds.map(id => [id, true]))};

  const f = controllerFixture(state('A', 1), {
    childStates, byParent,
    metadata:req => {
      startedOrder.push(req.cascadeId);
      if (req.cascadeId !== 'A') {
        activeSubagent++;
        peakSubagent = Math.max(peakSubagent, activeSubagent);
      }
      const gate = deferred();
      gates[req.cascadeId] = gate;
      return gate.promise.finally(() => {
        if (req.cascadeId !== 'A') activeSubagent--;
      });
    },
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();

  assert.ok(startedOrder.includes('A'), 'main conversation RPC starts immediately');
  assert.equal(peakSubagent, 3, 'at most 3 subagent RPCs are in flight simultaneously');
  assert.equal(activeSubagent, 3);
  assert.equal(Object.keys(gates).filter(id => id !== 'A').length, 3);

  // Resolve main + first 3 subagents -> remaining 3 drain cleanly
  gates.A.resolve({generatorMetadata:[record(0)]});
  for (const id of ['s1', 's2', 's3']) gates[id].resolve({generatorMetadata:[record(0)]});
  await settle();
  assert.equal(peakSubagent, 3, 'concurrency cap never exceeded during drain');
  assert.equal(Object.keys(gates).filter(id => id !== 'A').length, 6);

  for (const id of ['s4', 's5', 's6']) gates[id].resolve({generatorMetadata:[record(0)]});
  await settle();
  assert.equal(activeSubagent, 0);
  assert.equal(f.snapshot().subagentMetrics.count, 6);
  assert.equal(f.snapshot().subagentMetrics.samples, 6);
});

test('controller shares a single global <style data-ch-metrics-layout="1"> and fast-path skips unrelated mutations', async t => {
  const doc = new MockElement('document');
  const head = new MockElement('head');
  doc.head = head;
  doc.createElement = tag => new MockElement(tag);
  doc.querySelector = sel => sel === 'style[data-ch-metrics-layout="1"]'
    ? head.children.find(el => el.getAttribute('data-ch-metrics-layout') === '1') ?? null
    : null;
  doc.defaultView = {nativeStorage:{getItems:async () => ({}), updateItems:async () => {}}};

  const makeComposer = id => {
    const root = new MockElement('div');
    root.setAttribute('data-cascade-id', id);
    const footer = new MockElement('div'); footer.className = '@container/input-footer';
    const toolbar = new MockElement('div');
    const anchor = new MockElement('button');
    anchor.setAttribute('data-testid', 'model-selector-trigger');
    anchor.className = 'no-focus-agent-input';
    toolbar.appendChild(anchor);
    footer.appendChild(toolbar);
    root.appendChild(footer);
    return {root, footer, toolbar, anchor};
  };

  let viewUpdates = 0;
  const createView = () => ({
    host:new MockElement('span'),
    metricsHost:new MockElement('span'),
    update() { viewUpdates++; },
    dispose() {},
  });
  const createCtrl = vm.runInNewContext(ctrlSource, {queueMicrotask});
  const ctrl = createCtrl(doc, createView, undefined, {contextOverridesEnabled:false, deferNativeScan:true});
  t.after(() => ctrl.dispose());

  const c1 = makeComposer('conv-1');
  const c2 = makeComposer('conv-2');
  ctrl.discover(c1.anchor);
  ctrl.discover(c2.anchor);

  const layoutStyles = head.children.filter(el => el.getAttribute('data-ch-metrics-layout') === '1');
  assert.equal(layoutStyles.length, 1, 'multiple composers share exactly one global layout <style>');
  assert.equal(c1.toolbar.getAttribute('data-ch-metrics-toolbar'), '1');
  assert.equal(c2.toolbar.getAttribute('data-ch-metrics-toolbar'), '1');

  // Unrelated mutations & data-ch-keep mutations are skipped without rebinding
  const updatesBefore = viewUpdates;
  const unrelated = new MockElement('div');
  const keepNode = new MockElement('span'); keepNode.setAttribute('data-ch-keep', 'true');
  ctrl.mutations([
    {type:'characterData', target:{nodeType:3, parentElement:unrelated}},
    {type:'childList', target:unrelated},
    {type:'attributes', attributeName:'class', target:keepNode},
  ]);
  assert.equal(viewUpdates, updatesBefore, 'unrelated mutations skip rebind');

  // data-cascade-id attribute change on ancestor still triggers rebind
  c1.root.setAttribute('data-cascade-id', 'conv-1-next');
  ctrl.mutations([{type:'attributes', attributeName:'data-cascade-id', target:c1.root}]);
  assert.ok(viewUpdates > updatesBefore, 'data-cascade-id ancestor change triggers rebind');

  // Disposing cleans up shared style and attributes
  ctrl.dispose();
  assert.equal(head.children.filter(el => el.getAttribute('data-ch-metrics-layout') === '1').length, 0);
  assert.equal(c1.toolbar.getAttribute('data-ch-metrics-toolbar'), null);
});

// =========================================================================
// PART 2: View, SVG Rings, Hover Intent, Zero-Reflow, Lazy 4-Tab Panel
// =========================================================================

test('view renders horizontal progress bar pills with 上下文/5h/7d labels and zero SVG rings or ReactDOM roots', t => {
  let createRootCalls = 0;
  const f = viewFixture({
    windowGlobals: {
      React: {createElement() { throw new Error('must not call React.createElement'); }},
      ReactDOM: {createRoot() { createRootCalls++; return {render() {}, unmount() {}}; }},
      NativeQuotaRing(p) { return p.remainingFraction + 'quota-progress-circle'; },
    },
  });
  t.after(() => f.view.dispose());

  f.view.update({
    used:204800, maxContext:256000, compactionReference:256000, modelCapacity:1048576,
    modelLabel:'Gemini 2.5 Pro', snapshotLabel:'本次调用 · 模型统计',
    fiveHourQuota:{remainingFraction:0.65, resetAtMs:f.now() + 3600000},
    weeklyQuota:{remainingFraction:0.08, resetAtMs:f.now() + 86400000},
  });

  assert.equal(createRootCalls, 0, 'zero ReactDOM.createRoot instances created');
  const ringButtons = walkTree(f.view.host, n => n.dataset?.ring);
  assert.deepEqual(ringButtons.map(b => b.dataset.ring), ['context', 'five-hour', 'weekly']);
  assert.deepEqual(
    ringButtons.map(b => b.children.find(c => c.className === 'ring-badge')?.textContent),
    ['上下文', '5h', '7d'],
  );
  assert.deepEqual(
    ringButtons.map(b => b.children.find(c => c.className === 'percentage')?.textContent),
    ['80%', '65%', '8%'],
  );
  // Zero <svg> or <circle> inside the three pill triggers
  for (const btn of ringButtons) {
    assert.equal(walkTree(btn, n => n.tagName === 'SVG' || n.tagName === 'CIRCLE').length, 0);
  }
  const fills = ringButtons.map(b => walkTree(b, n => n.className === 'bar-fill')[0]);
  assert.deepEqual(fills.map(el => el.getAttribute('data-tone')), ['yellow', 'green', 'red']);
  assert.deepEqual(fills.map(el => el.style.transform), ['scaleX(0.8)', 'scaleX(0.65)', 'scaleX(0.08)']);
  assert.deepEqual(fills.map(el => el.getAttribute('hidden')), [null, null, null]);
  assert.equal(f.byTestId('context-model-pill').textContent, 'Gemini 2.5 Pro');
  assert.equal(f.byTestId('context-basis-badge').textContent, '模型统计');
  assert.equal(f.byTestId('context-progress-bar').hidden, false);
});

test('hover intent delays mouse enter/leave, switches cards in 0ms, and keeps synthetic events immediate', t => {
  const f = viewFixture();
  t.after(() => f.view.dispose());
  f.view.update({
    used:100000, maxContext:256000, compactionReference:256000,
    fiveHourQuota:{remainingFraction:0.5, resetAtMs:f.now() + 3600000},
  });

  const ctxBtn = walkTree(f.view.host, n => n.dataset?.ring === 'context')[0];
  const fiveBtn = walkTree(f.view.host, n => n.dataset?.ring === 'five-hour')[0];

  // Mouse pointerenter waits 130ms
  ctxBtn.parentElement.emit('pointerenter', {pointerType:'mouse'});
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'false');
  f.advance(120);
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'false');
  f.advance(15);
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'true');

  // Switching to another card while one is open happens in 0ms
  fiveBtn.parentElement.emit('pointerenter', {pointerType:'mouse'});
  assert.equal(fiveBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'false');

  // Mouse pointerleave gives 100ms grace
  fiveBtn.parentElement.emit('pointerleave', {pointerType:'mouse'});
  assert.equal(fiveBtn.getAttribute('aria-expanded'), 'true');
  f.advance(90);
  assert.equal(fiveBtn.getAttribute('aria-expanded'), 'true');
  f.advance(15);
  assert.equal(fiveBtn.getAttribute('aria-expanded'), 'false');

  // Synthetic event without pointerType opens & closes synchronously
  ctxBtn.parentElement.emit('pointerenter');
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'true');
  ctxBtn.parentElement.emit('pointerleave');
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'false');
});

test('zero-reflow responsive density folding uses ResizeObserver without getBoundingClientRect calls', t => {
  const f = viewFixture();
  t.after(() => f.view.dispose());

  const trigger = f.byTestId('metrics-trigger');
  f.view.update({
    metrics:{ttftMs:1200, tps:42.5, inputTokens:125000, outputTokens:8400, conversationTokens:133400, cacheHitRate:0.84},
    subagentMetrics:{count:2, ttftMs:1000, tps:35, inputTokens:40000, outputTokens:3000, conversationTokens:43000, cacheHitRate:0.7},
  });

  assert.equal(f.byTestId('subagent-pill').textContent, '+2 子代理');
  assert.equal(f.byTestId('subagent-pill').hidden, false);

  f.triggerResize(500);
  assert.equal(f.view.metricsHost.getAttribute('data-density'), 'full');
  f.triggerResize(350);
  assert.equal(f.view.metricsHost.getAttribute('data-density'), 'compact');
  f.triggerResize(270);
  assert.equal(f.view.metricsHost.getAttribute('data-density'), 'minimal');
  f.triggerResize(120);
  assert.equal(f.view.metricsHost.getAttribute('data-density'), 'icon');

  assert.equal(trigger.rectCalls, 0, 'zero getBoundingClientRect calls during update and ResizeObserver folding');
  assert.equal(f.view.metricsHost.rectCalls, 0);
});

test('positionTooltip coalesces scroll and resize bursts via requestAnimationFrame', t => {
  const f = viewFixture({useRaf:true});
  t.after(() => f.view.dispose());
  const ctxBtn = walkTree(f.view.host, n => n.dataset?.ring === 'context')[0];
  ctxBtn.parentElement.emit('pointerenter');
  const initialCalls = ctxBtn.rectCalls;

  for (let i = 0; i < 10; i++) {
    f.win.emit('resize');
    f.doc.emit('scroll');
  }
  assert.equal(ctxBtn.rectCalls, initialCalls, 'burst scroll/resize events do not measure synchronously');
  assert.equal(f.rafQueue.size, 1, 'all scroll/resize events coalesce into a single rAF');
  f.flushRaf();
  assert.equal(ctxBtn.rectCalls, initialCalls + 1, 'exactly one position update executes on frame flush');
});

test('4-tab details panel lazily renders tabs, ticks TTL only on cache tab, filters requests, and copies Markdown', async t => {
  const baseNow = new Date(2026, 9, 22, 12, 0, 0).getTime();
  const f = viewFixture({now:baseNow});
  t.after(() => f.view.dispose());

  const makeReqs = count => Array.from({length:count}, (_, i) => ({
    id:`main:${count - 1 - i}`,
    index:count - 1 - i,
    source:i === 1 ? 'background' : i === 2 ? 'subagent' : 'main',
    agentName:i === 2 ? '审查代理' : i === 1 ? '后台任务' : '主智能体',
    kind:i === 1 ? 'background' : i === 3 ? 'compaction' : 'chat',
    modelLabel:i === 1 ? 'Gemini Flash Lite' : 'Gemini 2.5 Pro',
    ttftMs:i === 0 ? 4500 : 800,
    streamingMs:1200,
    tps:40,
    input:i === 0 ? 10000 : 1000,
    cache:i === 0 ? 0 : 9000,
    cacheWrite:0,
    output:200,
    thinking:50,
    hitRate:i === 0 ? 0 : 0.9,
    retries:i === 0 ? 1 : 0,
    coldMiss:i === 0,
    missReason:i === 0 ? 'ttl-expired' : null,
    contextUsed:10000,
    finishedAtMs:baseNow - 60000 - i * 1000,
    tools:i === 0 ? ['read_file', 'edit_file'] : [],
  }));

  f.view.update({
    used:100000, maxContext:256000, compactionReference:256000, modelCapacity:1048576,
    modelLabel:'Gemini 2.5 Pro',
    fiveHourQuota:{remainingFraction:0.8, resetAtMs:baseNow + 3600000},
    weeklyQuota:{remainingFraction:0.9, resetAtMs:baseNow + 86400000},
    metrics:{ttftMs:1200, tps:40, inputTokens:50000, outputTokens:4000, conversationTokens:54000, cacheHitRate:0.8},
    subagentMetrics:{count:1, ttftMs:900, tps:32, inputTokens:10000, outputTokens:1000, conversationTokens:11000, cacheHitRate:0.7},
    cacheDiagnostics:{
      cacheRead:40000, uncachedInput:10000, cacheWrite:5000, savedTokens:40000,
      overallHitRate:0.8, lastFinishedAtMs:baseNow - 60000, ttlWindowMs:300000,
      coldMissCount:1, lastTurnColdMiss:true, lastTurnHitRate:0,
      turns:[
        {index:0, source:'main', modelLabel:'Gemini 2.5 Pro', hitRate:0.9, input:1000, cache:9000, output:200, thinking:0, contextUsed:10000, coldMiss:false, missReason:null, finishedAtMs:baseNow - 120000},
        {index:1, source:'main', modelLabel:'Gemini 2.5 Pro', hitRate:0, input:10000, cache:0, output:200, thinking:50, contextUsed:10000, coldMiss:true, missReason:'ttl-expired', finishedAtMs:baseNow - 60000},
      ],
    },
    modelBreakdown:{
      groups:[
        {source:'main', modelLabel:'Gemini 2.5 Pro', calls:58, agentCount:1, input:10000, cache:40000, cacheWrite:5000, hitRate:0.8, output:4000, thinking:500, avgTtftMs:1200, avgTps:40, retries:1},
        {source:'subagent', modelLabel:'Claude Sonnet 4', calls:1, agentCount:1, input:3000, cache:7000, cacheWrite:0, hitRate:0.7, output:1000, thinking:200, avgTtftMs:900, avgTps:32, retries:0},
        {source:'background', modelLabel:'Gemini Flash Lite', calls:1, agentCount:1, input:500, cache:0, cacheWrite:0, hitRate:0, output:20, thinking:0, avgTtftMs:200, avgTps:60, retries:0},
      ],
      subagents:[
        {id:'sub-1', name:'审查代理', calls:1, input:3000, cache:7000, hitRate:0.7, output:1000, thinking:200, avgTps:32},
      ],
    },
    requests:makeReqs(65),
  });

  // Strict lazy rendering: while closed, Tab 2/3/4 are completely unbuilt and 0 timers run
  assert.equal(f.byTestId('cache-health-dot').getAttribute('data-health'), 'cold');
  assert.equal(f.byTestId('metrics-panel-cache').children.length, 0, 'cache tab not built while closed');
  assert.equal(f.byTestId('metrics-panel-models').children.length, 0, 'models tab not built while closed');
  assert.equal(f.byTestId('metrics-panel-requests').children.length, 0, 'requests tab not built while closed');
  assert.equal(f.timers.size, 0, 'no TTL timers while closed');

  // Open metrics panel -> defaults to Tab 1 (概览), Tab 2/3/4 remain unbuilt
  const trigger = f.byTestId('metrics-trigger');
  trigger.emit('click');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  const overviewText = walkTree(f.byTestId('metrics-panel-overview'), n => Boolean(n.textContent)).map(n => n.textContent).join(' ');
  assert.match(overviewText, /子智能体 \(1\)/);
  assert.match(overviewText, /总计/);
  assert.equal(f.byTestId('metrics-panel-cache').children.length, 0, 'cache tab still lazy when on overview');
  assert.equal(f.timers.size, 0);

  // Switch to Tab 2 (详细缓存) -> SVG sparkline built, red cold-miss dot present, 1s TTL timer active
  f.byTestId('metrics-tab-cache').emit('click');
  const spark = f.byTestId('cache-sparkline');
  assert.ok(spark, 'SVG sparkline lazily created on cache tab');
  const coldDots = walkTree(spark, n => n.getAttribute('data-cold-miss') === 'true');
  assert.equal(coldDots.length, 1);
  assert.equal(coldDots[0].getAttribute('data-miss-reason'), 'ttl-expired');
  const ttlNode = f.byTestId('cache-ttl-countdown');
  assert.match(ttlNode.textContent, /剩余 4:00/);
  assert.equal(f.timers.size, 1, '1s TTL timer runs while cache tab is open');
  f.advance(2000);
  assert.match(ttlNode.textContent, /剩余 3:58/);

  // Switch to Tab 3 (模型与后台) -> TTL timer IMMEDIATELY stopped, models rendered
  f.byTestId('metrics-tab-models').emit('click');
  assert.equal(f.timers.size, 0, 'TTL timer immediately stopped when leaving cache tab');
  const modelsText = walkTree(f.byTestId('metrics-panel-models'), n => Boolean(n.textContent)).map(n => n.textContent).join(' ');
  assert.match(modelsText, /Gemini 2\.5 Pro/);
  assert.match(modelsText, /Gemini Flash Lite/);
  assert.match(modelsText, /审查代理/);

  // Switch to Tab 4 (详细请求) -> renders 50 items + load-more + filter chips + copy Markdown
  f.byTestId('metrics-tab-requests').emit('click');
  assert.equal(f.allByTestId('request-row').length, 50, 'renders first 50 requests initially');
  const loadMore = f.byTestId('requests-load-more');
  assert.ok(loadMore);
  loadMore.emit('click');
  assert.equal(f.allByTestId('request-row').length, 65, 'load-more reveals remaining 15 requests');

  // Filter chips
  f.byTestId('req-filter-cold-miss').emit('click');
  assert.equal(f.allByTestId('request-row').length, 1);
  f.byTestId('req-filter-background-subagent').emit('click');
  assert.equal(f.allByTestId('request-row').length, 3, 'matches background, subagent, and compaction');
  f.byTestId('req-filter-slow-ttft').emit('click');
  assert.equal(f.allByTestId('request-row').length, 1);
  f.byTestId('req-filter-all').emit('click');
  assert.equal(f.allByTestId('request-row').length, 50);

  // Copy Markdown button
  const copyBtn = f.byTestId('copy-markdown-stats');
  copyBtn.emit('click');
  await settle();
  assert.equal(f.clipboardWrites.length, 1);
  assert.match(f.clipboardWrites[0], /# Antigravity 对话用量统计/);
  assert.match(f.clipboardWrites[0], /Gemini 2\.5 Pro/);
  assert.equal(copyBtn.textContent, '已复制');

  // Re-open cache tab then close panel -> TTL timer stops cleanly
  f.byTestId('metrics-tab-cache').emit('click');
  assert.ok(f.timers.size >= 1);
  trigger.emit('click'); // unpin & close
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  f.advance(2000); // expire copy feedback timer
  assert.equal(f.timers.size, 0, 'all timers cleared after closing panel');
});

// =========================================================================
// PART 3: Adversarial Review Regression Suite (P0 + P1 + P2)
// =========================================================================

test('P0: renderer VERSION is bumped to 0.3.61 for hot-reload and symbol cache invalidation', () => {
  assert.match(renderer, /const VERSION = '0\.3\.61';/);
});

test('P1 #2: historical replay without timestamps keeps finishedAtMs null instead of fabricating Date.now()', async t => {
  const records = [
    record(0, {usage:usage(10000, 200, 0)}),
    record(1, {usage:usage(1000, 200, 9000)}),
  ];
  const f = controllerFixture(state('old-conv', 2), {
    metadata:req => ({generatorMetadata:records.slice(req.generatorMetadataOffset)}),
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();

  const diag = f.snapshot().cacheDiagnostics;
  assert.equal(diag.lastFinishedAtMs, null, 'historical replay without timestamps must not fabricate Date.now()');
  assert.equal(diag.turns[0].finishedAtMs, null);
  assert.equal(diag.turns[1].finishedAtMs, null);
});

test('P1 #3 & #4 & P2 #8: cacheDiagnostics isolates main stream, non-chatModel compaction stays background, and null parts never zero-overwrite', async t => {
  const baseMs = 1_760_000_000_000;
  const ts = s => ({seconds:BigInt(Math.floor(baseMs / 1000) + s), nanos:0});
  const records = [
    // Turn 0: main chat with 90% cache hit
    record(0, {modelDisplayName:'Gemini 2.5 Pro', usage:usage(1000, 200, 9000), finishedAt:ts(10)}),
    // Turn 1: non-chatModel summaryModel (matches /summar/i -> kind='compaction', isChatModel=false)
    {
      stepIndices:[1],
      metadata:{case:'summaryModel', value:{
        model:9002, modelDisplayName:'Gemini Flash Summary',
        usage:usage(4000, 150, 0),
        timeToFirstToken:{seconds:0n, nanos:300000000}, streamingDuration:{seconds:0n, nanos:500000000},
        finishedAt:ts(15),
      }},
    },
    // Turn 2: main chat continuing with same model (must NOT be misclassified as model-switch!)
    record(2, {modelDisplayName:'Gemini 2.5 Pro', usage:usage(1000, 250, 9000), finishedAt:ts(25)}),
  ];
  const subRecords = [
    // Subagent cold-start chat turn + a subagent background call
    record(0, {modelDisplayName:'Claude Sonnet 4', model:1402, usage:usage(5000, 100, 0), finishedAt:ts(30)}),
    {
      stepIndices:[1],
      metadata:{case:'titleModel', value:{
        model:9001, modelDisplayName:'Gemini Flash Lite',
        usage:usage(300, 20, 0), finishedAt:ts(32),
      }},
    },
  ];
  const f = controllerFixture(state('A', 3), {
    childStates:{sub1:state('sub1', 2)},
    byParent:{A:{sub1:true}},
    metadata:req => ({generatorMetadata:(req.cascadeId === 'A' ? records : subRecords).slice(req.generatorMetadataOffset)}),
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();

  const snap = f.snapshot();
  // Main metrics exclude non-chatModel summaryModel (150 out)
  assert.equal(snap.metrics.outputTokens, 450);
  // Subagent metrics exclude subagent's non-chatModel titleModel (20 out)
  assert.equal(snap.subagentMetrics.outputTokens, 100);
  // cacheDiagnostics tracks main stream only: no false coldMiss from summaryModel or subagent cold-start
  assert.equal(snap.cacheDiagnostics.turns.length, 2);
  assert.equal(snap.cacheDiagnostics.turns.every(turn => turn.source === 'main'), true);
  assert.equal(snap.cacheDiagnostics.lastTurnColdMiss, false);
  assert.equal(snap.cacheDiagnostics.lastFinishedAtMs, baseMs + 25000, 'subagent timestamp must not override main TTL');
  // summaryModel lands in background group, NOT main group
  assert.ok(snap.modelBreakdown.groups.some(g => g.source === 'background' && g.modelLabel === 'Gemini Flash Summary' && g.input === 4000));
  assert.equal(snap.modelBreakdown.groups.some(g => g.source === 'main' && g.modelLabel === 'Gemini Flash Summary'), false);

  // P2 #8: in-memory background generator with parts === null at the tail must NOT zero out prior non-zero background usage
  records.push({
    stepIndices:[3],
    metadata:{case:'summaryModel', value:{
      model:9002, modelDisplayName:'Gemini Flash Summary',
      usage:usage(2500, 80, 0), finishedAt:ts(35),
    }},
  });
  f.emit(state('A', 4)); await settle();
  assert.equal(f.snapshot().modelBreakdown.groups.find(g => g.source === 'background' && g.modelLabel === 'Gemini Flash Summary').input, 6500);
  const tailNullState = state('A', 4);
  tailNullState.trajectorySlice.generatorMetadatasInSlice = [{
    stepIndices:[3],
    metadata:{case:'summaryModel', value:{model:9002, modelDisplayName:'Gemini Flash Summary'}},
  }];
  f.emit(tailNullState); await settle();
  const bgGroupAfter = f.snapshot().modelBreakdown.groups.find(g => g.source === 'background' && g.modelLabel === 'Gemini Flash Summary');
  assert.equal(bgGroupAfter.input, 6500, 'null parts in-memory update must not zero-overwrite fetched usage');
});

test('P1 #5: subagent concurrency slots isolate across conversation switches even when old RPCs hang', async t => {
  const gates = {};
  const childIdsA = ['a1', 'a2', 'a3'];
  const childIdsB = ['b1', 'b2', 'b3'];
  const childStates = Object.fromEntries([...childIdsA, ...childIdsB].map(id => [id, state(id, 1)]));
  const byParent = {
    A:Object.fromEntries(childIdsA.map(id => [id, true])),
    B:Object.fromEntries(childIdsB.map(id => [id, true])),
  };
  const f = controllerFixture(state('A', 0), {
    childStates, byParent,
    metadata:req => {
      const gate = deferred();
      gates[req.cascadeId] = gate;
      return gate.promise;
    },
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();
  assert.deepEqual(Object.keys(gates).sort(), ['a1', 'a2', 'a3']);

  // Switch to conversation B while A's 3 RPCs are still hanging!
  f.emit(state('B', 0), 'B'); await settle();
  assert.deepEqual(Object.keys(gates).filter(k => k.startsWith('b')).sort(), ['b1', 'b2', 'b3'],
    'new conversation gets all 3 fresh subagent slots immediately');

  // Resolve B's RPCs and then late-resolve A's hanging RPCs
  for (const id of childIdsB) gates[id].resolve({generatorMetadata:[record(0)]});
  for (const id of childIdsA) gates[id].resolve({generatorMetadata:[record(0, {usage:usage(9999, 9999, 9999)})]});
  await settle();
  assert.equal(f.snapshot().subagentMetrics.count, 3);
  assert.equal(f.snapshot().subagentMetrics.outputTokens, 9, 'stale A resolutions must not corrupt B');
});

test('P1 #3, #6, #7 & P2 #9, #10: TTL expiry dot, pinned hover protection, clipboard fallback, missing ResizeObserver, subagent rename & scrollTop preservation', async t => {
  const baseNow = new Date(2026, 9, 22, 12, 0, 0).getTime();
  // P2 #9: view works cleanly even without ResizeObserver
  const fNoRo = viewFixture({now:baseNow, windowGlobals:{ResizeObserver:undefined}});
  fNoRo.view.update({metrics:{ttftMs:500, tps:30, inputTokens:1000, outputTokens:200, conversationTokens:1200, cacheHitRate:0.5}});
  fNoRo.view.dispose();

  const f = viewFixture({now:baseNow});
  t.after(() => f.view.dispose());
  f.doc.body = new MockElement('body');

  // P1 #3: expired TTL (>5m) returns 'idle' even when lastTurnColdMiss is true
  const baseSnap = {
    used:100000, maxContext:256000, compactionReference:256000,
    fiveHourQuota:{remainingFraction:0.5, resetAtMs:baseNow + 3600000},
    metrics:{ttftMs:800, tps:40, inputTokens:10000, outputTokens:500, conversationTokens:10500, cacheHitRate:0.5},
    cacheDiagnostics:{
      cacheRead:5000, uncachedInput:5000, cacheWrite:0, savedTokens:5000,
      overallHitRate:0.5, lastFinishedAtMs:baseNow - 400000, ttlWindowMs:300000,
      coldMissCount:1, lastTurnColdMiss:true, lastTurnHitRate:0, turns:[],
    },
    modelBreakdown:{
      groups:[{source:'main', modelLabel:'Gemini 2.5 Pro', calls:1, agentCount:1, input:5000, cache:5000, cacheWrite:0, hitRate:0.5, output:500, thinking:0, avgTtftMs:800, avgTps:40, retries:0}],
      subagents:[{id:'s1', name:'旧名称', calls:1, input:1000, cache:1000, hitRate:0.5, output:100, thinking:0, avgTps:20}],
    },
    requests:Array.from({length:60}, (_, i) => ({
      id:`m:${i}`, index:59 - i, source:'main', agentName:'主智能体', kind:'chat', modelLabel:'Gemini 2.5 Pro',
      ttftMs:800, streamingMs:1000, tps:40, input:1000, cache:1000, cacheWrite:0, output:100, thinking:0,
      hitRate:0.5, retries:0, coldMiss:false, missReason:null, contextUsed:2000, finishedAtMs:baseNow - 400000, tools:[],
    })),
  };
  f.view.update(baseSnap);
  assert.equal(f.byTestId('cache-health-dot').getAttribute('data-health'), 'idle', 'expired TTL must clear red cold dot to idle');

  // P1 #6: hovering adjacent ring with mouse must NOT dismiss a pinned card
  const ctxBtn = walkTree(f.view.host, n => n.dataset?.ring === 'context')[0];
  const fiveBtn = walkTree(f.view.host, n => n.dataset?.ring === 'five-hour')[0];
  ctxBtn.emit('click'); // pin context card
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'true');
  fiveBtn.parentElement.emit('pointerenter', {pointerType:'mouse'});
  f.advance(200);
  assert.equal(ctxBtn.getAttribute('aria-expanded'), 'true', 'pinned card must stay open on mouse hover over sibling');
  assert.equal(fiveBtn.getAttribute('aria-expanded'), 'false');
  ctxBtn.emit('click'); // unpin

  // P2 #10: renaming a subagent updates detailsSignature & view
  const renamedSnap = structuredClone(baseSnap);
  renamedSnap.modelBreakdown.subagents[0].name = '代码审查新名称';
  assert.equal(f.view.update(renamedSnap), true, 'subagent name update must invalidate detailsSignature');

  // Open Tab 4, test P1 #7 clipboard sync throw -> execCommand fallback + cleanup, and P2 #10 scrollTop & copy feedback preservation
  f.byTestId('metrics-trigger').emit('click');
  f.byTestId('metrics-tab-requests').emit('click');

  let execCalls = 0;
  f.win.navigator.clipboard.writeText = () => { throw new Error('NotAllowedError'); };
  f.doc.execCommand = cmd => { execCalls++; return cmd === 'copy'; };
  f.byTestId('copy-markdown-stats').emit('click');
  await settle();
  assert.equal(execCalls, 1, 'sync throw from clipboard.writeText falls back to execCommand');
  assert.equal(f.byTestId('copy-markdown-stats').textContent, '已复制');
  assert.equal(f.doc.body.children.length, 0, 'temporary textarea is cleaned up');

  // Preserve scrollTop and active copy feedback across load-more re-render
  f.byTestId('requests-list').scrollTop = 180;
  f.byTestId('requests-load-more').emit('click');
  assert.equal(f.byTestId('requests-list').scrollTop, 180, 'scrollTop preserved on load-more');
  assert.equal(f.byTestId('copy-markdown-stats').textContent, '已复制', 'active copy feedback preserved on re-render');

  // Async rejection + execCommand throw still cleans up textarea and shows 复制失败
  f.win.navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
  f.doc.execCommand = () => { throw new Error('execCommand blocked'); };
  f.byTestId('copy-markdown-stats').emit('click');
  await settle();
  assert.equal(f.byTestId('copy-markdown-stats').textContent, '复制失败');
  assert.equal(f.doc.body.children.length, 0, 'textarea cleaned up in finally even when execCommand throws');
});

// =========================================================================
// PART 4: Deep Performance & Streaming Optimization Suite (0.3.60)
// =========================================================================

function integratedFixture({initialState, metadata, childStates = {}, byParent = {}, summaries = {}, now = new Date(2026, 9, 22, 12, 0, 0).getTime(), enableRaf = false} = {}) {
  let clock = now, timerSeq = 0, rafSeq = 0;
  let current = initialState;
  let viewId = initialState?.conversationId;
  const timers = new Map(), rafQueue = new Map();
  const listeners = new Set(), storeListeners = new Set();
  const childListeners = new Map(), childProviders = new Map();
  const win = new MockElement('window');
  win.innerWidth = 1200; win.innerHeight = 800;
  win.ResizeObserver = class { observe() {} disconnect() {} };
  win.setTimeout = (cb, delay = 0) => { const id = ++timerSeq; timers.set(id, {cb, at:clock + delay}); return id; };
  win.clearTimeout = id => { timers.delete(id); };
  if (enableRaf) {
    win.requestAnimationFrame = cb => { const id = ++rafSeq; rafQueue.set(id, cb); return id; };
    win.cancelAnimationFrame = id => { rafQueue.delete(id); };
  }
  win.nativeStorage = {getItems:async () => ({}), updateItems:async () => {}};
  const doc = new MockElement('document');
  doc.defaultView = win;
  doc.documentElement = {clientWidth:1200, clientHeight:800};
  doc.head = new MockElement('head');
  doc.createElement = tag => new MockElement(tag);
  doc.createElementNS = (_ns, tag) => new MockElement(tag);

  const provider = {
    getState:() => current,
    onDidChange(listener) { listeners.add(listener); return {dispose:() => listeners.delete(listener)}; },
  };
  const store = {
    getState:() => ({trajectorySummaries:{summaries, indexes:{byParent}}}),
    subscribe(listener) { storeListeners.add(listener); return () => storeListeners.delete(listener); },
  };
  function childProvider(id) {
    if (!childProviders.has(id)) {
      const set = new Set();
      childListeners.set(id, set);
      childProviders.set(id, {
        getState:() => childStates[id],
        onDidChange(listener) { set.add(listener); return {dispose:() => set.delete(listener)}; },
      });
    }
    return childProviders.get(id);
  }
  const registry = {
    getAgentStates:() => new Map([...childProviders].map(([id, p]) => [id, {provider:p}])),
    peek:id => childProviders.get(id),
    subscribe(id) { return {agentStateProvider:childProvider(id), unsubscribe() {}}; },
  };
  const client = {
    getAvailableModels:() => Promise.resolve({models:{fixture:{model, maxTokens:1048576, maxOutputTokens:65536, displayName:'Gemini Fixture'}}}),
    getResolvedCascadeConfig:() => Promise.resolve({cascadeConfig:{checkpointConfig:{enabled:true, maxTokenLimit:256000}, plannerConfig:{maxOutputTokens:65536}}}),
    getCascadeTrajectoryGeneratorMetadata:req => metadata(req),
  };

  const root = new MockElement('div'); root.setAttribute('data-cascade-id', viewId ?? 'A');
  const footer = new MockElement('div'); footer.className = '@container/input-footer';
  const toolbar = new MockElement('div');
  const anchor = new MockElement('button');
  anchor.setAttribute('data-testid', 'model-selector-trigger');
  anchor.className = 'no-focus-agent-input';
  anchor.__reactFiber$fixture = {
    memoizedProps:{value:{cascadeContext:{state:{agentStateProvider:provider}}, selectedModel:{value:model, label:'Gemini Fixture'}}},
    return:{memoizedProps:{value:{store}},
      return:{memoizedProps:{value:registry},
        return:{memoizedProps:{services:{core:{authService:{_lsClient:client}}}}, return:null}}},
  };
  toolbar.appendChild(anchor); footer.appendChild(toolbar); root.appendChild(footer);

  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  const createViewFn = vm.runInNewContext(viewSource, {Date:ClockDate});
  const createCtrlFn = vm.runInNewContext(ctrlSource, {Date:ClockDate, queueMicrotask});
  let mountedView = null;
  let viewUpdateCount = 0;
  const ctrl = createCtrlFn(doc, (d, a, actions) => {
    mountedView = createViewFn(d, a, actions);
    const origUpdate = mountedView.update;
    mountedView.update = snap => { viewUpdateCount++; return origUpdate(snap); };
    return mountedView;
  }, undefined, {contextOverridesEnabled:false, deferNativeScan:true});

  const byTestId = id => {
    if (!mountedView) return null;
    const list = [...walkTree(mountedView.host, n => n.getAttribute('data-testid') === id),
      ...walkTree(mountedView.metricsHost, n => n.getAttribute('data-testid') === id)];
    return list[0] ?? null;
  };
  return {
    ctrl, doc, win, timers, rafQueue, root, anchor,
    get view() { return mountedView; },
    get viewUpdateCount() { return viewUpdateCount; },
    now:() => clock,
    byTestId,
    mount:() => ctrl.discover(anchor),
    emit(next = current, id = next.conversationId ?? viewId) {
      current = next; viewId = id;
      root.setAttribute('data-cascade-id', viewId);
      for (const listener of listeners) listener();
    },
    advance(ms) {
      const target = clock + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        clock = next[1].at;
        timers.delete(next[0]);
        next[1].cb();
      }
      clock = target;
    },
    flushRaf() {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb();
    },
  };
}

test('lazy buildDetails: 200 turns + 15 subagents streaming 100 updates runs 0 buildDetails while closed and builds once on open', async t => {
  const baseNow = new Date(2026, 9, 22, 12, 0, 0).getTime();
  const ts = offsetSec => ({seconds:BigInt(Math.floor(baseNow / 1000) + offsetSec), nanos:0});
  const totalTurns = 200;
  const mainRecords = Array.from({length:totalTurns}, (_, i) => ({
    stepIndices:[i], plannerConfig:{planModel:model},
    metadata:{case:'chatModel', value:{
      model, modelDisplayName:'Gemini 2.5 Pro',
      usage:usage(i === 0 ? 10000 : 1000, 200 + (i % 50), i === 0 ? 0 : 9000),
      timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:2n, nanos:0},
      finishedAt:ts(-200 + i),
    }},
  }));
  const subIds = Array.from({length:15}, (_, i) => `sub-${i}`);
  const subRecords = Object.fromEntries(subIds.map((id, idx) => [id, Array.from({length:10}, (_, j) => ({
    stepIndices:[j], plannerConfig:{planModel:model},
    metadata:{case:'chatModel', value:{
      model, modelDisplayName:'Claude Sonnet 4',
      usage:usage(500, 100, 3000),
      timeToFirstToken:{seconds:1n, nanos:0}, streamingDuration:{seconds:1n, nanos:0},
      finishedAt:ts(-100 + idx * 5 + j),
    }},
  }))]));
  const childStates = Object.fromEntries(subIds.map(id => [id, {...state(id, 10), fullyIdle:true}]));
  const byParent = {A:Object.fromEntries(subIds.map(id => [id, true]))};
  const summaries = Object.fromEntries(subIds.map((id, i) => [id, {
    stepCount:10, notFullyIdle:false, trajectoryMetadata:{subagentSpec:{name:`子代理-${i + 1}`}},
  }]));

  const initialState = state('A', totalTurns, {stepUsage:usage(1000, 210, 9000)});
  const f = integratedFixture({
    initialState, childStates, byParent, summaries, now:baseNow,
    metadata:req => ({generatorMetadata:(req.cascadeId === 'A' ? mainRecords : subRecords[req.cascadeId]).slice(req.generatorMetadataOffset)}),
  });
  t.after(() => f.ctrl.dispose());
  f.mount(); await settle();
  // Drain subagent concurrency queue (15 subagents / 3 slots = 5 rounds)
  for (let r = 0; r < 6; r++) await settle();

  assert.equal(f.ctrl.detailsBuildCount, 0, 'initial load with closed panel must never invoke buildDetails');
  assert.equal(f.byTestId('cache-health-dot').getAttribute('data-health'), 'warm', 'O(1) cacheSummary keeps bottom-bar cache dot accurate while closed');

  // Stream 100 updates on the last turn while panel remains closed
  const t0 = performance.now();
  for (let i = 1; i <= 100; i++) {
    f.emit(state('A', totalTurns, {stepUsage:usage(1000, 210 + i, 9000)}));
    await settle();
  }
  const elapsedMs = performance.now() - t0;

  assert.equal(f.ctrl.detailsBuildCount, 0, '100 streaming updates with closed panel must invoke buildDetails 0 times');
  assert.ok(elapsedMs < 2000, `100 streaming updates on 200 turns + 15 subagents stayed fast (${elapsedMs.toFixed(2)}ms)`);

  // Opening the 4-Tab panel materializes details lazily exactly once
  f.byTestId('metrics-trigger').emit('click');
  assert.equal(f.ctrl.detailsBuildCount, 1, 'opening metrics panel builds details once lazily');
  f.byTestId('metrics-tab-cache').emit('click');
  f.byTestId('metrics-tab-models').emit('click');
  f.byTestId('metrics-tab-requests').emit('click');
  assert.equal(f.ctrl.detailsBuildCount, 1, 'switching across all 4 tabs reuses cached details without rebuilding');
  assert.equal(f.allByTestId?.('request-row')?.length ?? walkTree(f.view.metricsHost, n => n.getAttribute('data-testid') === 'request-row').length, 50);
});

test('O(1) stepIndexMap & zero-alloc captureUsage: captures non-last-step in-place mutations and decreasing retry thinking/cacheWrite', async t => {
  const baseMs = 1_760_000_000_000;
  const ts = offsetSec => ({seconds:BigInt(Math.floor(baseMs / 1000) + offsetSec), nanos:0});
  const records = [
    record(0, {finishedAt:ts(10)}),
    record(1, {finishedAt:ts(20)}),
    record(2, {finishedAt:ts(30)}),
  ];
  const st = state('A', 3);
  const stepsArr = [
    {metadata:{}},
    {metadata:{toolCall:{name:'grep_search'}}},
    {metadata:{modelUsage:{...usage(100, 150, 400), thinkingOutputTokens:BigInt(100), cacheCreationInputTokens:BigInt(80)}}},
  ];
  st.trajectorySlice.stepsSlice = {startIndex:0};
  st.trajectorySlice.totalStepsLength = 3;
  st.trajectorySlice.stepsInSlice = stepsArr;

  const f = controllerFixture(st, {
    metadata:req => ({generatorMetadata:records.slice(req.generatorMetadataOffset)}),
  });
  t.after(() => f.controller.dispose());
  f.mount(); await settle();

  const req1 = f.snapshot().requests.find(r => r.index === 1);
  assert.deepEqual(req1.tools, ['grep_search'], 'stepIndexMap maps step 1 to generator 1');
  const revBefore = f.snapshot().detailsRevision;

  // Emitting the exact same state again hits zero-alloc skip in captureUsage
  f.emit(st); await settle();
  assert.equal(f.snapshot().detailsRevision, revBefore, 'unchanged streaming tick does not bump detailsRevision');

  // In-place mutation of a NON-LAST step in the same stepsInSlice array must be captured immediately (no stale array cache)
  stepsArr[0].metadata.toolCall = {name:'read_file'};
  stepsArr[0].metadata.finishedGeneratingAt = ts(18);
  f.emit(st); await settle();
  const req0 = f.snapshot().requests.find(r => r.index === 0);
  assert.deepEqual(req0.tools, ['read_file'], 'non-last step in-place toolCall mutation is captured immediately');
  assert.equal(req0.finishedAtMs, baseMs + 18000, 'non-last step in-place finishedGeneratingAt mutation is captured immediately');

  // Decreasing thinkingOutputTokens / cacheCreationInputTokens on a retry with identical total tokens must NOT be skipped
  const revBeforeRetry = f.snapshot().detailsRevision;
  stepsArr[2].metadata.modelUsage = {...usage(100, 150, 400), thinkingOutputTokens:BigInt(40), cacheCreationInputTokens:BigInt(20)};
  stepsArr[2].metadata.toolCalls = [{name:'write_file'}];
  stepsArr[2].metadata.finishedGeneratingAt = ts(45);
  f.emit(st); await settle();

  assert.equal(f.snapshot().detailsRevision > revBeforeRetry, true, 'retry with lower thinking/cacheWrite bumps detailsRevision');
  const req2 = f.snapshot().requests.find(r => r.index === 2);
  assert.deepEqual(req2.tools, ['write_file']);
  assert.equal(req2.finishedAtMs, baseMs + 45000);
  assert.equal(req2.thinking, 40, 'lower retry thinkingOutputTokens overwrites previous value');
  assert.equal(req2.cacheWrite, 20, 'lower retry cacheCreationInputTokens overwrites previous value');
});

test('120ms streaming coalescing merges burst onDidChange events, flushes immediately on idle/switch, and cleans up on dispose', async t => {
  const baseNow = new Date(2026, 9, 22, 12, 0, 0).getTime();
  const f = integratedFixture({
    initialState:state('A', 1, {stepUsage:usage(100, 10, 400)}),
    metadata:() => ({generatorMetadata:[record(0)]}),
    now:baseNow,
    enableRaf:true,
  });
  t.after(() => f.ctrl.dispose());
  f.mount(); await settle();
  const afterMountUpdates = f.viewUpdateCount;

  // Burst 20 streaming updates across 100ms while fullyIdle === false
  for (let i = 1; i <= 20; i++) {
    f.advance(5);
    f.emit(state('A', 1, {stepUsage:usage(100, 10 + i, 400)}));
  }
  await settle();
  assert.equal(f.viewUpdateCount, afterMountUpdates, 'burst events within 120ms are coalesced without immediate update');
  assert.equal(f.timers.size, 1, 'single 120ms coalescing timer is scheduled');

  // Reaching 120ms triggers rAF -> single coalesced update
  f.advance(25);
  assert.equal(f.rafQueue.size, 1, 'timer hands off to requestAnimationFrame');
  f.flushRaf();
  assert.equal(f.viewUpdateCount, afterMountUpdates + 1, 'all 20 burst events coalesced into 1 update');

  // Schedule another streaming throttle, then transition to fullyIdle: true -> immediate microtask flush
  f.advance(10);
  f.emit(state('A', 1, {stepUsage:usage(100, 35, 400)}));
  assert.equal(f.timers.size, 1);
  const beforeIdleCount = f.viewUpdateCount;
  f.emit({...state('A', 1, {stepUsage:usage(100, 40, 400)}), fullyIdle:true});
  assert.equal(f.timers.size, 0, 'becoming idle cancels pending throttle timer');
  await settle();
  assert.ok(f.viewUpdateCount > beforeIdleCount, 'idle transition flushes immediately via microtask without waiting 120ms');

  // Switch back to streaming, schedule throttle, then switch conversation -> immediate flush
  f.advance(10);
  f.emit(state('A', 1, {stepUsage:usage(100, 45, 400)}));
  await settle(); // was idle, so immediate
  const beforeSwitchCount = f.viewUpdateCount;
  f.advance(10);
  f.emit(state('A', 1, {stepUsage:usage(100, 50, 400)}));
  assert.equal(f.timers.size, 1);
  f.emit(state('B', 0), 'B');
  assert.equal(f.timers.size, 0, 'conversation switch cancels pending throttle timer');
  await settle();
  assert.ok(f.viewUpdateCount > beforeSwitchCount, 'conversation switch flushes immediately');

  // Dispose cleans up pending throttle timer and pending rAF cleanly
  f.advance(10);
  f.emit(state('B', 1, {stepUsage:usage(100, 55, 400)}));
  await settle();
  f.advance(10);
  f.emit(state('B', 1, {stepUsage:usage(100, 60, 400)}));
  assert.equal(f.timers.size, 1);
  f.advance(120); // timer fires and queues rAF
  assert.equal(f.rafQueue.size, 1);
  f.ctrl.dispose();
  assert.equal(f.timers.size, 0, 'dispose cancels pending streaming throttle timer');
  assert.equal(f.rafQueue.size, 0, 'dispose cancels pending streaming rAF');
});

// =========================================================================
// PART 5: Bottom Bar Customization, Copy Conversation ID & Runtime Assets (0.3.61)
// =========================================================================

test('bar customization toggles left/right items, persists to localStorage, keeps fallback entry, and recalculates width', t => {
  const store = new Map();
  const localStorage = {
    getItem:key => store.has(key) ? store.get(key) : null,
    setItem:(key, value) => { store.set(key, String(value)); },
  };
  const f = viewFixture({windowGlobals:{localStorage}});
  t.after(() => f.view.dispose());

  f.view.update({
    used:128000, maxContext:256000, compactionReference:256000,
    fiveHourQuota:{remainingFraction:0.6, resetAtMs:f.now() + 3600000},
    weeklyQuota:{remainingFraction:0.8, resetAtMs:f.now() + 86400000},
    metrics:{ttftMs:1200, tps:42.5, inputTokens:125000, outputTokens:8400, conversationTokens:133400, cacheHitRate:0.84},
    subagentMetrics:{count:2, ttftMs:1000, tps:35, inputTokens:40000, outputTokens:3000, conversationTokens:43000, cacheHitRate:0.7},
  });

  // At 350px with all items visible, density folds to compact
  f.triggerResize(350);
  assert.equal(f.view.metricsHost.getAttribute('data-density'), 'compact');
  assert.equal(f.byTestId('metrics-fallback-icon').hidden, true);

  // Open overview tab and expand customization section
  f.byTestId('metrics-trigger').emit('click');
  assert.equal(f.byTestId('bar-prefs-body').hidden, true);
  f.byTestId('bar-prefs-toggle').emit('click');
  assert.equal(f.byTestId('bar-prefs-body').hidden, false);
  assert.equal(f.byTestId('bar-prefs-toggle').getAttribute('aria-expanded'), 'true');

  // Hide left 7d quota & right speed metrics -> width shrinks so 350px upgrades back to full!
  f.byTestId('bar-pref-weekly').emit('click');
  f.byTestId('bar-pref-ttftMs').emit('click');
  f.byTestId('bar-pref-tps').emit('click');
  const ringItems = walkTree(f.view.host, n => n.className === 'ring-item');
  assert.equal(ringItems[0].hidden, false, 'context ring stays visible');
  assert.equal(ringItems[1].hidden, false, '5h ring stays visible');
  assert.equal(ringItems[2].hidden, true, '7d ring hidden');
  assert.equal(f.view.metricsHost.getAttribute('data-density'), 'full', 'hiding speed metrics recalculates width so 350px fits full density');
  assert.equal(walkTree(f.view.metricsHost, n => n.className === 'metric-sep')[0].hidden, true, 'separator hidden when speed segment is empty');

  // Verify persistence in localStorage['__agh_bar_prefs_v1']
  const persisted = JSON.parse(store.get('__agh_bar_prefs_v1'));
  assert.equal(persisted.weekly, false);
  assert.equal(persisted.ttftMs, false);
  assert.equal(persisted.tps, false);

  // Hide ALL remaining right-side items -> fallback icon entry appears so user never loses popup trigger
  for (const key of ['inputTokens', 'outputTokens', 'cacheHitRate', 'subagentPill']) {
    f.byTestId(`bar-pref-${key}`).emit('click');
  }
  assert.equal(f.byTestId('subagent-pill').hidden, true);
  assert.equal(f.byTestId('cache-health-dot').hidden, true);
  assert.equal(f.byTestId('metrics-fallback-icon').hidden, false, 'fallback entry stays visible when all right-side metrics are hidden');

  // Hide ALL left-side rings too -> host hides cleanly while metrics trigger remains accessible
  f.byTestId('bar-pref-context').emit('click');
  f.byTestId('bar-pref-fiveHour').emit('click');
  assert.equal(f.view.host.hidden, true);
  assert.equal(f.byTestId('metrics-fallback-icon').hidden, false);

  // New view instance restores preferences from localStorage on boot
  const f2 = viewFixture({windowGlobals:{localStorage}});
  t.after(() => f2.view.dispose());
  assert.equal(f2.view.host.hidden, true, 'restored left-side hidden state from localStorage');
  assert.equal(f2.byTestId('metrics-fallback-icon').hidden, false, 'restored fallback entry on boot');

  // Reset restores all items to default visible state
  f2.byTestId('bar-prefs-reset').emit('click');
  assert.equal(f2.view.host.hidden, false);
  assert.equal(f2.byTestId('metrics-fallback-icon').hidden, true);
  assert.equal(JSON.parse(store.get('__agh_bar_prefs_v1')).weekly, true);

  // P1 #1: Both Shadow DOM stylesheets include :host([hidden]) { display:none !important; }
  const hostStyle = walkTree(f.view.host, n => n.tagName === 'STYLE')[0];
  const metricsStyleEl = walkTree(f.view.metricsHost, n => n.tagName === 'STYLE')[0];
  assert.match(hostStyle.textContent, /:host\(\[hidden\]\)\s*\{\s*display:none !important;\s*\}/);
  assert.match(metricsStyleEl.textContent, /:host\(\[hidden\]\)\s*\{\s*display:none !important;\s*\}/);

  // P1 #2 Repro A: hiding TPS while keeping ttftMs + inputTokens in compact density hides speedSeg & segSep (no orphan dot)
  const fNarrow = viewFixture();
  t.after(() => fNarrow.view.dispose());
  fNarrow.view.update({
    metrics:{ttftMs:1200, tps:42.5, inputTokens:125000, outputTokens:8400, conversationTokens:133400, cacheHitRate:0.84},
  });
  fNarrow.byTestId('bar-pref-tps').emit('click');
  fNarrow.triggerResize(260);
  assert.equal(fNarrow.view.metricsHost.getAttribute('data-density'), 'compact');
  assert.equal(walkTree(fNarrow.view.metricsHost, n => n.className === 'metric-seg metric-seg-speed')[0].hidden, true,
    'speedSeg must hide in compact density when TPS is disabled');
  assert.equal(walkTree(fNarrow.view.metricsHost, n => n.className === 'metric-sep')[0].hidden, true,
    'segSep must hide in compact density when speedSeg has no visible items');

  // P1 #2 Repro B: hiding cacheHitRate while keeping inputTokens in icon density hides usageSeg & shows fallback entry cleanly
  fNarrow.byTestId('bar-pref-cacheHitRate').emit('click');
  fNarrow.triggerResize(80);
  assert.equal(fNarrow.view.metricsHost.getAttribute('data-density'), 'icon');
  assert.equal(walkTree(fNarrow.view.metricsHost, n => n.className === 'metric-seg metric-seg-usage')[0].hidden, true,
    'usageSeg must hide in icon density when cacheHitRate is disabled');
  assert.equal(fNarrow.byTestId('metrics-fallback-icon').hidden, false,
    'fallback entry must appear in icon density when cacheHitRate is disabled');

  // Throwing localStorage must never break view creation or toggling
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  const f3 = viewFixture({windowGlobals:{localStorage:brokenStorage}});
  t.after(() => f3.view.dispose());
  f3.byTestId('bar-pref-ttftMs').emit('click');
  assert.equal(f3.byTestId('bar-pref-ttftMs').getAttribute('aria-pressed'), 'false');
});

test('controller forwards conversationId (null for _new) and panel header copies ID with feedback and fallback', async t => {
  // 1. Controller forwards real conversationId and normalizes _new to null
  const fCtrl = controllerFixture(state('conv-abc-123', 1), {
    metadata:() => ({generatorMetadata:[record(0)]}),
  });
  t.after(() => fCtrl.controller.dispose());
  fCtrl.mount(); await settle();
  assert.equal(fCtrl.snapshot().conversationId, 'conv-abc-123');

  fCtrl.emit(state('_new', 0), '_new'); await settle();
  assert.equal(fCtrl.snapshot().conversationId, null, '_new conversation must produce null conversationId');

  // 2. View hides copy-conversation-id button when absent, shows when present, copies with feedback
  const f = viewFixture();
  t.after(() => f.view.dispose());
  f.doc.body = new MockElement('body');
  const copyIdBtn = f.byTestId('copy-conversation-id');
  assert.equal(copyIdBtn.hidden, true, 'copy ID button hidden before conversationId arrives');

  f.view.update({conversationId:'_new'});
  assert.equal(copyIdBtn.hidden, true, '_new keeps copy ID button hidden');

  f.view.update({conversationId:'conv-xyz-789'});
  assert.equal(copyIdBtn.hidden, false, 'copy ID button shown for real conversationId');
  copyIdBtn.emit('click');
  await settle();
  assert.deepEqual(f.clipboardWrites, ['conv-xyz-789']);
  assert.equal(copyIdBtn.textContent, '已复制 ID');

  // After 1.8s feedback resets to 复制 ID
  f.advance(1900);
  assert.equal(copyIdBtn.textContent, '复制 ID');

  // Clipboard rejection falls back to document.execCommand('copy')
  let execCalls = 0;
  f.win.navigator.clipboard.writeText = () => Promise.reject(new Error('denied'));
  f.doc.execCommand = cmd => { execCalls++; return cmd === 'copy'; };
  copyIdBtn.emit('click');
  await settle();
  assert.equal(execCalls, 1);
  assert.equal(copyIdBtn.textContent, '已复制 ID');
});

test('build-runtime-assets matches renderer-parts assembly, renderer.min.js executes cleanly in vm, and translations.desktop.json stays complete', async () => {
  const buildMod = await import('../scripts/build-runtime-assets.mjs');
  const rootDir = new URL('..', import.meta.url).pathname;

  // 1. Check mode passes with 0 drift across renderer.js, renderer.min.js, translations.desktop.json
  const checkResult = buildMod.buildRuntimeAssets({rootDir, check:true});
  assert.equal(checkResult.version, '0.3.61');
  assert.equal(checkResult.partCount, 6);
  assert.ok(checkResult.sizes.rendererMinBytes < checkResult.sizes.rendererBytes,
    `renderer.min.js (${checkResult.sizes.rendererMinBytes}) must be smaller than renderer.js (${checkResult.sizes.rendererBytes})`);
  assert.ok(checkResult.sizes.desktopDictionaryBytes < checkResult.sizes.dictionaryBytes,
    `translations.desktop.json (${checkResult.sizes.desktopDictionaryBytes}) must be smaller than translations.json (${checkResult.sizes.dictionaryBytes})`);

  // 2. renderer.min.js preserves VERSION and runs cleanly inside vm with functional equivalence
  const minSource = fs.readFileSync(new URL('../runtime/renderer.min.js', import.meta.url), 'utf8');
  assert.equal(buildMod.extractRendererVersion(minSource), '0.3.61');
  const runInMockWindow = code => {
    const body = new MockElement('body');
    const span = new MockElement('span');
    const docEl = new MockElement('html');
    const doc = new MockElement('document');
    const textNode = {nodeType:3, data:'Settings', parentElement:span, parentNode:span, nextSibling:null, isConnected:true};
    span.appendChild(textNode);
    span.parentNode = body;
    span.nextSibling = null;
    body.appendChild(span);
    doc.documentElement = docEl;
    doc.body = body;
    doc.readyState = 'complete';
    doc.createElement = tag => new MockElement(tag);
    doc.querySelectorAll = () => [];
    doc.querySelector = () => null;
    const win = {
      location:{protocol:'https:', hostname:'127.0.0.1', pathname:'/'},
      electronNative:{getZoomLevel:() => 0},
      nativeStorage:{getItems:async () => ({}), updateItems:async () => {}},
      document:doc,
      Node:{ELEMENT_NODE:1, TEXT_NODE:3},
      NodeFilter:{SHOW_ELEMENT:1, SHOW_TEXT:4},
      Element:MockElement,
      HTMLElement:MockElement,
      MutationObserver:class { observe() {} disconnect() {} takeRecords() { return []; } },
      setTimeout:() => 1, clearTimeout:() => {},
      setInterval:() => 1, clearInterval:() => {},
      queueMicrotask,
      Date, Map, Set, WeakMap, WeakSet, Object, Array, RegExp, String, Number, Boolean, Symbol, Promise, Error, JSON, Math, BigInt, URL,
    };
    win.window = win; win.top = win; win.globalThis = win;
    doc.defaultView = win;
    const ctx = vm.createContext(win);
    const factory = vm.runInContext(`(${code.trim().replace(/;\s*$/, '')})`, ctx);
    assert.equal(typeof factory, 'function');
    const api = factory({strings:{'Settings':'设置', 'i18n:Working':'处理中'}}, {contextOverridesEnabled:false});
    assert.ok(api, 'renderer initialized cleanly');
    const status = api.status();
    const version = api.version;
    const translatedText = textNode.data;
    api.mergeStrings({'marketplace:demo':'插件示例'});
    const entriesAfterMerge = api.status().entries;
    api.uninstall();
    const restoredText = textNode.data;
    return {version, active:status.active, entries:status.entries, entriesAfterMerge, translatedText, restoredText, cleanedUp:win.__antigravityChineseHelper === undefined};
  };
  const srcRun = runInMockWindow(renderer);
  const minRun = runInMockWindow(minSource);
  assert.deepEqual(minRun, srcRun, 'renderer.min.js behaves identically to renderer.js in vm');
  assert.equal(minRun.version, '0.3.61');
  assert.equal(minRun.active, true);
  assert.equal(minRun.translatedText, '设置');
  assert.equal(minRun.restoredText, 'Settings');
  assert.equal(minRun.entriesAfterMerge, minRun.entries + 1);
  assert.equal(minRun.cleanedUp, true);

  // P1 #3: fallbackMinifyJs handles quoted backticks without state inversion & matches renderer.js in vm,
  // and --check succeeds cleanly when esbuild is unavailable (e.g. after /tmp cleanup on reboot)
  const fallbackMin = buildMod.fallbackMinifyJs(renderer);
  assert.equal(buildMod.extractRendererVersion(fallbackMin), '0.3.61');
  assert.ok(fallbackMin.length < renderer.length, 'fallbackMinifyJs shrinks renderer.js');
  assert.ok(fallbackMin.includes('`task__${'), 'quoted backtick literal stays verbatim');
  const setStringsPos = fallbackMin.indexOf('function setStrings(next)');
  assert.ok(setStringsPos > 0);
  assert.equal(fallbackMin.slice(setStringsPos - 250, setStringsPos).includes('Compile the desktop display templates'), false,
    'comments after quoted backticks in 04-status-formatters.js are still stripped cleanly');
  const fallbackRun = runInMockWindow(fallbackMin);
  assert.deepEqual(fallbackRun, srcRun, 'fallbackMinifyJs output behaves identically to renderer.js in vm');
  const noEsbuildCheck = buildMod.buildRuntimeAssets({rootDir, check:true, esbuildModule:null});
  assert.equal(noEsbuildCheck.version, '0.3.61');
  assert.equal(noEsbuildCheck.minifyEngine, 'preserved');

  // 3. translations.desktop.json drops CLI-only keys while preserving 100% of Desktop scopes + retained CLI key
  const fullDict = JSON.parse(fs.readFileSync(new URL('../runtime/translations.json', import.meta.url), 'utf8'));
  const desktopDict = JSON.parse(fs.readFileSync(new URL('../runtime/translations.desktop.json', import.meta.url), 'utf8'));
  const fullStrings = fullDict.strings || fullDict;
  const desktopStrings = desktopDict.strings || desktopDict;
  assert.ok(Object.hasOwn(desktopStrings, 'cli-ui:\n\n*No log output recorded yet.*'),
    'retained cli-ui key used by renderer.js must remain in translations.desktop.json');
  for (const [key, value] of Object.entries(fullStrings)) {
    const isDroppedCli = /^cli-[a-z-]+:/.test(key) && key !== 'cli-ui:\n\n*No log output recorded yet.*';
    if (isDroppedCli) {
      assert.equal(Object.hasOwn(desktopStrings, key), false, `CLI-only key ${key} must be excluded from translations.desktop.json`);
    } else {
      assert.equal(desktopStrings[key], value, `Desktop scope key ${key} must be preserved identically`);
    }
  }
  for (const requiredPrefix of ['swarm-ui:', 'aux-ui:', 'marketplace:', 'i18n:', 'desktop-native:']) {
    const fullCount = Object.keys(fullStrings).filter(k => k.startsWith(requiredPrefix)).length;
    const desktopCount = Object.keys(desktopStrings).filter(k => k.startsWith(requiredPrefix)).length;
    assert.ok(desktopCount > 0 && desktopCount === fullCount,
      `${requiredPrefix} count must match 100% (${desktopCount}/${fullCount})`);
  }
});
