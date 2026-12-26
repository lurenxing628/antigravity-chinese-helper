  const createContextRingController = (function createContextRingController(document, createView, createTitles, runtimeOptions) {
  'use strict';
  const contextOverridesEnabled = runtimeOptions?.contextOverridesEnabled === true;
  const selector = '[data-testid="model-selector-trigger"]';
  const instances = new Map();
  const clients = new WeakMap();
  const contextLimits = new Map();
  const contextSettings = new Map();
  const storagePrefix = 'antigravityChineseHelper.contextLimit.';
  let sharedLayoutStyle = null, layoutUsers = 0;
  let usageSeq = 0;
  const MAX_SUBAGENT_INFLIGHT = 3;
  const MAX_REQUEST_HISTORY = 200;
  const CACHE_TTL_WINDOW_MS = 300000;
  const STREAM_THROTTLE_MS = 120;
  const emptyStepDetails = new Map();
  let detailsBuildCount = 0;
  let stopped = false;
  const quotaHubs = new Map();
  const appWindow = document.defaultView;
  const mainBridge = contextOverridesEnabled ? appWindow.__antigravitySubagentContext : null;
  let nativeStatus = null, nativeRevision = 0, mainRequestRevision = 0, mainSyncError = null;
  function acceptNativeStatus(next) {
    nativeStatus = next; mainSyncError = null; publishContextSettings();
  }
  const nativeSubscription = mainBridge?.subscribe?.(next => {
    if (!stopped) { nativeRevision++; acceptNativeStatus(next); }
  });
  const initialNativeRevision = nativeRevision;
  if (typeof mainBridge?.getStatus === 'function') Promise.resolve().then(() => mainBridge.getStatus()).then(next => {
    if (!stopped && nativeRevision === initialNativeRevision) acceptNativeStatus(next);
  }, () => {});
  async function mainSettingsChanged() {
    if (!contextOverridesEnabled || stopped) return;
    const revision = nativeRevision, requestRevision = ++mainRequestRevision;
    try {
      if (typeof mainBridge?.mainSettingsChanged !== 'function') throw new Error('原生上下文服务未连接');
      const next = await mainBridge.mainSettingsChanged();
      if (!stopped && nativeRevision === revision) acceptNativeStatus(next);
    } catch (failure) {
      // A failed reread may publish its status before rejecting this request.
      // Keep that same request's failure visible even after the broadcast.
      if (!stopped && mainRequestRevision === requestRevision) {
        mainSyncError = `设置已保存，后端同步失败：${failure?.message ?? String(failure)}`;
        publishContextSettings();
      }
    }
  }
  let nativeGlobalsBound = false, sideQuestionType, nativeQuotaReader = null, createCheckpoint = null;
  let boundNativeSymbols = {functionKeys: [], objectKeys: []};
  function bindNativeGlobals(snapshot) {
    if (nativeGlobalsBound) return boundNativeSymbols;
    nativeGlobalsBound = true;
    const found = {functionKeys: [], objectKeys: []};
    const objects = snapshot?.objects;
    const functions = snapshot?.functions;
    if (objects && functions) {
      const startSchemaEntry = objects.find(({value}) => value?.kind === 'message' && value.typeName === 'exa.language_server_pb.StartCascadeRequest');
      if (startSchemaEntry) found.objectKeys.push(startSchemaEntry.key);
      const startSchema = startSchemaEntry?.value;
      sideQuestionType = startSchema?.fields.find(field => field.localName === 'trajectoryType')?.enum
        ?.values.find(value => value.localName === 'SIDE_QUESTION')?.number;
      const quotaReaderEntry = functions.find(({source}) =>
        source.includes('retrieveUserQuotaSummary') && source.includes('Promise.resolve') && /5E3|5000/.test(source));
      if (quotaReaderEntry) found.functionKeys.push(quotaReaderEntry.key);
      nativeQuotaReader = quotaReaderEntry?.original ?? null;
      if (contextOverridesEnabled) {
        const messageSchemaEntry = objects.find(({value}) => value?.kind === 'message' && value.typeName === 'exa.language_server_pb.SendUserCascadeMessageRequest');
        if (messageSchemaEntry) found.objectKeys.push(messageSchemaEntry.key);
        const messageSchema = messageSchemaEntry?.value;
        const checkpointSchema = messageSchema?.fields.find(field => field.localName === 'cascadeConfig')?.message
          ?.fields.find(field => field.localName === 'checkpointConfig')?.message;
        const createMessageEntry = functions.find(({source}) =>
          ['Object.create', '$typeName', '.members', '.localName', '.typeName', '.fieldKind'].every(part => source.includes(part)));
        if (createMessageEntry) found.functionKeys.push(createMessageEntry.key);
        const createMessage = createMessageEntry?.original ?? null;
        createCheckpoint = checkpointSchema && createMessage ? () => createMessage(checkpointSchema) : null;
      }
      boundNativeSymbols = found;
      return found;
    }
    // A child-frame WindowProxy is not a schema and rejects cross-origin reads.
    // Its window property remains accessible and identifies the browsing context.
    let startSchema = null, messageSchema = null, createMessage = null;
    for (const key of Object.getOwnPropertyNames(appWindow)) {
      const value = Object.getOwnPropertyDescriptor(appWindow, key)?.value;
      if (!value || value.window === value) continue;
      if (typeof value === 'function') {
        if (!nativeQuotaReader || (contextOverridesEnabled && !createMessage)) {
          const source = Function.prototype.toString.call(value);
          if (!nativeQuotaReader && source.includes('retrieveUserQuotaSummary') && source.includes('Promise.resolve') && /5E3|5000/.test(source)) {
            nativeQuotaReader = value;
            found.functionKeys.push(key);
          }
          if (contextOverridesEnabled && !createMessage && ['Object.create', '$typeName', '.members', '.localName', '.typeName', '.fieldKind'].every(part => source.includes(part))) {
            createMessage = value;
            found.functionKeys.push(key);
          }
        }
      } else if (value.kind === 'message') {
        if (!startSchema && value.typeName === 'exa.language_server_pb.StartCascadeRequest') { startSchema = value; found.objectKeys.push(key); }
        else if (contextOverridesEnabled && !messageSchema && value.typeName === 'exa.language_server_pb.SendUserCascadeMessageRequest') { messageSchema = value; found.objectKeys.push(key); }
      }
    }
    sideQuestionType = startSchema?.fields.find(field => field.localName === 'trajectoryType')?.enum
      ?.values.find(value => value.localName === 'SIDE_QUESTION')?.number;
    if (contextOverridesEnabled) {
      const checkpointSchema = messageSchema?.fields.find(field => field.localName === 'cascadeConfig')?.message
        ?.fields.find(field => field.localName === 'checkpointConfig')?.message;
      createCheckpoint = checkpointSchema && createMessage ? () => createMessage(checkpointSchema) : null;
    }
    boundNativeSymbols = found;
    return found;
  }
  if (runtimeOptions?.deferNativeScan !== true) bindNativeGlobals(runtimeOptions?.windowSnapshot);
  const sidebarSelector = '[data-testid="conversation-list-sidebar"]';
  let titles = null;
  function bindTitleClient(client, store) {
    if (!titles || !client || !store || titles.hasClient(client)) return;
    // The context wrapper is scoped to a mounted selector. Keep it outside
    // the title wrapper when a sidebar or the fallback mode appears later.
    const users = contextOverridesEnabled ? [...clientCache(client).users] : [];
    for (const instance of users) releaseContextClient(instance);
    titles.bind(client, store);
    for (const instance of users) bindContextClient(instance, client);
  }
  function setFallbackTitles(enabled) {
    if (stopped || (enabled === true) === Boolean(titles)) return;
    if (enabled === true) {
      if (!nativeGlobalsBound) bindNativeGlobals();
      titles = createTitles(async client => { await catalog(client); return clientCache(client).titleModel; }, {sideQuestionType});
      for (const instance of instances.values()) bindTitleClient(instance.client, instance.summaryStore);
      for (const sidebar of document.querySelectorAll(sidebarSelector)) {
        const {client, summaryStore} = bindings(sidebar);
        bindTitleClient(client, summaryStore);
      }
    } else {
      if (contextOverridesEnabled) for (const instance of instances.values()) releaseContextClient(instance);
      titles.dispose();
      titles = null;
      if (contextOverridesEnabled) for (const instance of instances.values()) bindContextClient(instance, instance.client);
    }
  }
  const copyMessage = (message, changes) => Object.assign(Object.create(Object.getPrototypeOf(message)), message, changes);
  function quotaFamily(label) {
    if (/gemini/i.test(label ?? '')) return 'gemini';
    if (/claude|gpt|openai|\bo[134]\b/i.test(label ?? '')) return '3p';
    return null;
  }
  function quotaValues(instance, modelLabel) {
    const selected = instance.selected;
    const family = quotaFamily(selected?.label) ?? (!selected || selected.modelAlias ? quotaFamily(modelLabel) : null);
    const buckets = (instance.quotaHub?.groups ?? []).flatMap(group => group.buckets.filter(bucket =>
      family === 'gemini' ? bucket.bucketId.startsWith('gemini-') : family === '3p' ? bucket.bucketId.startsWith('3p-') : false));
    return {weeklyQuota:buckets.find(bucket => bucket.window === 'weekly') ?? null,
      fiveHourQuota:buckets.find(bucket => bucket.window === '5h') ?? null,
      quotaModelLabel:selected?.label ?? modelLabel ?? null};
  }
  function quotaHub(client, service) {
    const key = client ?? service;
    if (!key || typeof service?.retrieveUserQuotaSummary !== 'function') return null;
    let hub = quotaHubs.get(key);
    if (hub) { hub.service = service; return hub; }
    hub = {groups:[], listeners:new Set(), service, active:true, pending:null, requestedAt:-Infinity};
    const descriptor = Object.getOwnPropertyDescriptor(client ?? {}, 'retrieveUserQuotaSummary');
    const owner = descriptor?.writable && typeof descriptor.value === 'function' ? client : service;
    const methodDescriptor = Object.getOwnPropertyDescriptor(owner, 'retrieveUserQuotaSummary');
    const original = owner.retrieveUserQuotaSummary;
    function publish(result) {
      if (!hub.active) return;
      const groups = Array.isArray(result) ? result : result?.response?.groups ?? result?.groups;
      if (!Array.isArray(groups)) return;
      hub.groups = groups.map(group => ({buckets:(group.buckets ?? []).map(bucket => {
        const fraction = bucket.remaining?.case === 'remainingFraction' ? bucket.remaining.value : null;
        const seconds = bucket.resetTime?.seconds;
        return {bucketId:bucket.bucketId ?? '', window:bucket.window ?? '', disabled:bucket.disabled === true,
          remainingFraction:typeof fraction === 'number' && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : null,
          resetAtMs:seconds !== undefined ? Number(seconds)*1000 + Number(bucket.resetTime.nanos ?? 0)/1000000 : null};
      })}));
      for (const listener of hub.listeners) listener();
    }
    const wrapper = function quotaResponse(...args) {
      const result = original.apply(this,args);
      if (result?.then) result.then(publish, () => {});
      else publish(result);
      return result;
    };
    const hooked = methodDescriptor?.writable === true;
    if (hooked) owner.retrieveUserQuotaSummary = wrapper;
    hub.refresh = urgent => {
      if (!hub.active || hub.pending || (!urgent && Date.now()-hub.requestedAt < 30000)) return;
      hub.requestedAt = Date.now();
      const read = Promise.resolve().then(() => nativeQuotaReader
        ? nativeQuotaReader(hub.service,false)
        : hub.service.retrieveUserQuotaSummary(undefined,false));
      hub.pending = read;
      read.then(publish, () => {}).finally(() => { if (hub.pending === read) hub.pending = null; });
    };
    hub.dispose = () => {
      hub.active = false; hub.listeners.clear();
      if (hooked && owner.retrieveUserQuotaSummary === wrapper) owner.retrieveUserQuotaSummary = original;
      quotaHubs.delete(key);
    };
    quotaHubs.set(key, hub);
    return hub;
  }
  function bindQuota(instance, service) {
    if (instance.quotaService === service && instance.quotaClient === instance.client) return;
    releaseQuota(instance);
    instance.quotaService = service; instance.quotaClient = instance.client;
    const hub = quotaHub(instance.client,service);
    if (!hub) return;
    instance.quotaHub = hub;
    instance.quotaListener = () => queueUpdate(instance);
    hub.listeners.add(instance.quotaListener);
    hub.refresh(true);
  }
  function releaseQuota(instance) {
    const hub = instance.quotaHub;
    if (hub) {
      hub.listeners.delete(instance.quotaListener);
      if (!hub.listeners.size) hub.dispose();
    }
    instance.quotaHub = null; instance.quotaListener = null;
  }

  const positive = value => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : null; };
  const count = value => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? n : null; };
  const storage = appWindow.nativeStorage;
  let storageError = null, storageLoaded = false;
  function readStoredLimits(items) {
    const changed = [];
    for (const [key, value] of Object.entries(items ?? {})) {
      if (!key.startsWith(storagePrefix)) continue;
      const modelKey = key.slice(storagePrefix.length), tokens = value === null ? null : Number(value);
      if (Number.isSafeInteger(tokens) && tokens > 0 && tokens <= 4294967295) contextLimits.set(modelKey, tokens);
      else contextLimits.delete(modelKey);
      changed.push(modelKey);
    }
    return changed;
  }
  const storageReady = (contextOverridesEnabled ? Promise.resolve().then(() => {
    if (typeof storage?.getItems !== 'function' || typeof storage?.updateItems !== 'function') throw new Error();
    return storage.getItems();
  }).then(readStoredLimits).catch(() => { storageError = '无法读取已保存设置，请重新加载助手后重试'; })
    .finally(() => { storageLoaded = true; }) : Promise.resolve());
  const storageSubscription = contextOverridesEnabled ? storage?.onChanged?.(changes => {
    storageReady.then(() => {
      if (stopped) return;
      let externalChange = false;
      for (const key of readStoredLimits(changes)) {
        const setting = contextSettings.get(key);
        // A local save notifies only after updateItems succeeds. Its broadcast
        // may arrive before that promise resolves; another window notifies here.
        if (!setting?.applying) {
          externalChange = true;
          if (setting) refreshContextSetting(setting);
        }
      }
      if (externalChange) void mainSettingsChanged();
    });
  }) : null;
  const currentFiber = element => {
    const key = Object.keys(element).find(key => key.startsWith('__reactFiber$'));
    let fiber = key && element[key];
    let root = fiber;
    while (root?.return) root = root.return;
    if (root?.stateNode?.current && root.stateNode.current !== root && fiber?.alternate) fiber = fiber.alternate;
    return fiber;
  };
  function bindings(element) {
    let fiber = currentFiber(element), provider, client, selected, quotaService, summaryStore, agentRegistry;
    while (fiber) {
      const props = fiber.memoizedProps, value = props?.value;
      provider ??= value?.cascadeContext?.state?.agentStateProvider;
      selected ??= value?.selectedModel;
      if (typeof value?.store?.getState === 'function' && typeof value.store.subscribe === 'function') summaryStore ??= value.store;
      if (typeof value?.getAgentStates === 'function' && typeof value.peek === 'function' && typeof value.subscribe === 'function') agentRegistry ??= value;
      const services = props?.services ?? (value?.core ? value : null);
      quotaService ??= services?.core?.cloudCodeService;
      const raw = services?.core?.authService?._lsClient;
      if (raw && !client) client = typeof raw.getState === 'function' ? raw.getState() : raw;
      fiber = fiber.return;
    }
    return {provider, client, selected, quotaService, summaryStore, agentRegistry};
  }
  function clientCache(client) {
    let cache = clients.get(client);
    if (!cache) { cache = {catalog:null, models:null, configs:new Map(), histories:new Map(), users:new Set(), hooks:[]}; clients.set(client, cache); }
    return cache;
  }
  function bindContextClient(instance, client) {
    if (!client) return;
    const cache = clientCache(client);
    cache.users.add(instance);
    if (!contextOverridesEnabled || cache.users.size !== 1 || !createCheckpoint) return;
    for (const method of ['sendUserCascadeMessage', 'sendAllQueuedMessages']) {
      const descriptor = Object.getOwnPropertyDescriptor(client, method), original = descriptor?.value;
      if (!descriptor?.writable || typeof original !== 'function') continue;
      const wrapper = function contextLimitedRequest(...args) {
        let baselineLimit = null;
        const send = () => {
          const request = args[0], planner = request?.cascadeConfig?.plannerConfig;
          const model = cache.models?.get(String(planner?.planModel)) ?? cache.models?.get(planner?.modelName);
          const modelKey = model?.key ?? (planner?.planModel ? String(planner.planModel) : null);
          const existing = request?.cascadeConfig?.checkpointConfig;
          // A consumed message needs an explicit budget even when returning to
          // default. Reuse the already resolved model baseline; an unknown
          // default leaves the native request intact rather than guessing one.
          const limit = contextLimits.get(modelKey) ?? positive(existing?.maxTokenLimit) ?? contextSettings.get(modelKey)?.view.defaultLimit ?? baselineLimit;
          if (!stopped && cache.users.size && Number.isSafeInteger(limit) && limit > 0 && limit <= 4294967295 && existing?.maxTokenLimit !== limit) {
            // Native installation applies this at message consumption and keeps
            // the final model capacity, output reserve and checkpoint rules.
            const checkpointConfig = existing ? copyMessage(existing, {maxTokenLimit:limit}) : Object.assign(createCheckpoint(), {maxTokenLimit:limit});
            args[0] = copyMessage(request, {cascadeConfig:copyMessage(request.cascadeConfig, {checkpointConfig})});
          }
          return original.apply(this, args);
        };
        const prepareDefault = () => {
          const request = args[0], planner = request?.cascadeConfig?.plannerConfig;
          const model = cache.models?.get(String(planner?.planModel)) ?? cache.models?.get(planner?.modelName);
          const modelKey = model?.key ?? (planner?.planModel ? String(planner.planModel) : null);
          if (contextLimits.has(modelKey) || positive(request?.cascadeConfig?.checkpointConfig?.maxTokenLimit)) return send();
          const setting = contextSettings.get(modelKey);
          // Reload may remove a preference while the backend still has its
          // previous budget. Wait for this model's existing baseline lookup,
          // including a numeric model whose catalog has not finished loading.
          // Other sends do not start a new default query.
          const pending = setting?.client === client ? setting.ready :
            cache.configs.get(configKey({planModel:model?.id ?? planner?.planModel, modelName:planner?.planModel ? undefined : planner?.modelName}));
          if (!pending) return send();
          return Promise.resolve(pending).then(config => {
            baselineLimit = setting?.client === client ? setting.view.defaultLimit : config?.enabled ? positive(config.limit) : null;
          }, () => {}).then(send);
        };
        // Saved preferences and an already pending default must resolve before
        // the first message can replace a previous backend execution's budget.
        const readyToSend = () => {
          const planner = args[0]?.cascadeConfig?.plannerConfig;
          return !planner?.planModel && planner?.modelName && !cache.models?.has(planner.modelName)
            ? catalog(client, Boolean(cache.models)).then(prepareDefault) : prepareDefault();
        };
        return storageLoaded ? readyToSend() : storageReady.then(readyToSend);
      };
      client[method] = wrapper;
      cache.hooks.push({method, original, wrapper});
    }
  }
  function releaseContextClient(instance) {
    const client = instance.client;
    if (!client) return;
    const cache = clientCache(client);
    cache.users.delete(instance);
    if (cache.users.size) return;
    for (const {method, original, wrapper} of cache.hooks) if (client[method] === wrapper) client[method] = original;
    cache.hooks.length = 0;
  }
  function catalog(client, forceRefresh = false) {
    const cache = clientCache(client);
    if (!cache.catalog || forceRefresh && !cache.catalogPending) {
      cache.catalogPending = true;
      cache.catalog = Promise.resolve().then(() => client.getAvailableModels({forceRefresh})).then(result => {
        const response = result?.response ?? result;
        const values = response?.models ?? {};
        const tiers = response?.tieredModelIds;
        const titleNames = [...(tiers?.flashLite ?? []), ...(tiers?.flash ?? []),
          ...Object.keys(values).filter(name => /flash.*lite/i.test(name))];
        cache.titleModel = titleNames.map(name => values[name]?.model).find(model => model > 0) ?? null;
        // All open selectors and send hooks share this catalog. Refresh it when
        // a newly selected model is absent, without leaving older views stale.
        const models = cache.models ?? new Map();
        models.clear();
        for (const [name, value] of Object.entries(values)) {
          const experiments = value.modelExperiments?.experiments ?? {};
          let checkpoint = null;
          const experiment = experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.value;
          // New servers removed the resolved-config RPC. Their model catalog
          // exposes the active checkpoint experiment; keep only its budget fields.
          if (experiment?.case === 'stringValue' && !experiments['checkpoint-variant'] &&
              !Object.keys(experiments).some(key => key.startsWith('CASCADE_USE_EXPERIMENT_CHECKPOINTER_'))) {
            try {
              const config = JSON.parse(experiment.value);
              checkpoint = {enabled:typeof config.enabled === 'boolean' ? config.enabled : null, limit:positive(config.max_token_limit),
                modelCount:typeof config.use_model_reported_token_count === 'boolean' ? config.use_model_reported_token_count : null};
            } catch {}
          }
          const model = {key:String(value.model ?? name), id:value.model, capacity:positive(value.maxTokens), output:positive(value.maxOutputTokens),
            checkpoint, label:value.displayName || name};
          models.set(String(value.model), model);
          models.set(name, model);
        }
        cache.models = models;
        if (forceRefresh) {
          cache.configs.clear();
          for (const instance of cache.users) {
            instance.models = models; instance.config = null;
            instance.configPending = instance.configAttempted = null;
            queueUpdate(instance);
          }
        }
        return models;
      }).catch(error => { cache.catalog = null; throw error; }).finally(() => { cache.catalogPending = false; });
    }
    return cache.catalog;
  }
  function requestModels(instance) {
    const client = instance.client, epoch = instance.epoch;
    if (typeof client?.getAvailableModels !== 'function') return;
    const selected = selectedModel(instance), key = selected == null ? '' : String(selected);
    if (instance.catalogSelection === key) return;
    instance.catalogSelection = key;
    if (instance.models?.has(key)) return;
    catalog(client).then(models => {
      if (!valid(instance, epoch) || instance.catalogSelection !== key) return;
      return key && !models.has(key) ? catalog(client, true) : models;
    }).then(models => {
      if (!models || !valid(instance, epoch)) return;
      instance.models = models; update(instance);
    }).catch(() => {
      if (valid(instance, epoch)) { instance.lastError = 'models'; render(instance); }
    });
  }
  function configKey(planner) {
    return [planner?.planModel, planner?.modelName, planner?.truncationThresholdTokens,
      planner?.maxOutputTokens, planner?.customModelInfoOverride?.maxTokens,
      planner?.customModelInfoOverride?.maxOutputTokens].join('|');
  }
  function resolvedConfig(client, planner, checkpointLimit = null) {
    const cache = clientCache(client), key = configKey(planner) + (checkpointLimit === null ? '' : `|checkpoint:${checkpointLimit}`);
    if (!cache.configs.has(key)) {
      const overrideConfig = {plannerConfig:planner};
      if (checkpointLimit !== null) overrideConfig.checkpointConfig = {maxTokenLimit:checkpointLimit};
      const promise = (typeof client.getResolvedCascadeConfig !== 'function' ? catalog(client).then(models => {
        const model = models.get(String(planner?.planModel)) ?? models.get(planner?.modelName);
        const capacity = positive(planner?.customModelInfoOverride?.maxTokens) ?? model?.capacity ?? null;
        // Current native defaults reserve min(model output, 16384), then merge
        // an explicit planner output. The catalog output is the model ceiling.
        const modelOutput = positive(planner?.customModelInfoOverride?.maxOutputTokens) ?? model?.output;
        const output = positive(planner?.maxOutputTokens) ?? Math.min(modelOutput ?? 16384, 16384);
        const maxLimit = capacity === null ? null : output < capacity ? capacity - output : capacity;
        const limit = checkpointLimit ?? model?.checkpoint?.limit ?? null;
        return {key, catalog:true, enabled:model?.checkpoint?.enabled !== false, modelCount:model?.checkpoint?.modelCount ?? null,
          limit:limit === null || maxLimit === null ? limit : Math.min(limit, maxLimit), output, maxLimit};
      }) : Promise.resolve().then(() => client.getResolvedCascadeConfig({overrideConfig}))
        .then(result => {
          const config = result?.cascadeConfig;
          const checkpoint = config?.checkpointConfig;
          // Retain only numeric configuration, never prompts or conversation text.
          return {key, modelCount:checkpoint?.useModelReportedTokenCount === true, enabled:checkpoint?.enabled === true, limit:positive(checkpoint?.maxTokenLimit),
            output:positive(config?.plannerConfig?.maxOutputTokens)};
        })).catch(error => { cache.configs.delete(key); throw error; });
      cache.configs.set(key, promise);
    }
    return cache.configs.get(key);
  }
  function publishContextSettings() {
    if (!stopped) for (const instance of instances.values()) render(instance);
  }
  function checkedContextLimit(config) {
    if (!config.enabled || config.limit === null) throw new Error('该模型未返回可用的上下文上限');
    return config.limit;
  }
  function refreshContextSetting(setting) {
    const revision = ++setting.revision, view = setting.view;
    view.pending = true; view.error = null;
    const ready = (async () => {
      try {
        await storageReady;
        const planner = {planModel:setting.model.id};
        const custom = contextLimits.get(view.modelKey) ?? null;
        if (!stopped && setting.revision === revision) view.customLimit = custom;
        const baseline = await resolvedConfig(setting.client, planner);
        const config = custom === null ? baseline : await resolvedConfig(setting.client, planner, custom);
        const effective = config.catalog ? config.limit : checkedContextLimit(config);
        if (stopped || setting.revision !== revision) return;
        view.defaultLimit = baseline.catalog ? baseline.limit : checkedContextLimit(baseline);
        view.maxLimit = baseline.catalog ? baseline.maxLimit : setting.model.capacity === null ? null : Math.max(0, setting.model.capacity - (baseline.output ?? 0));
        view.customLimit = custom; view.effectiveLimit = effective;
        view.error = createCheckpoint ? storageError : '当前版本的上下文配置接口不可用';
      } catch {
        if (!stopped && setting.revision === revision) view.error = '无法读取该模型的上下文设置，请重新加载助手后重试';
      } finally {
        if (!stopped && setting.revision === revision) { view.pending = false; publishContextSettings(); }
      }
    })();
    setting.ready = ready;
    return ready;
  }
  function contextSetting(instance) {
    if (!contextOverridesEnabled) return null;
    const model = instance.models?.get(String(selectedModel(instance)));
    if (!model || !instance.client) return null;
    let setting = contextSettings.get(model.key);
    if (!setting) {
      setting = {model, client:instance.client, revision:0, applying:false, view:{
        modelKey:model.key, modelLabel:model.label, defaultLimit:null, customLimit:null,
        effectiveLimit:null, maxLimit:null, pending:true, error:null, supported:Boolean(createCheckpoint)}};
      contextSettings.set(model.key, setting);
      refreshContextSetting(setting);
    } else if (!setting.applying && (setting.client === instance.client && setting.model !== model ||
        setting.client !== instance.client && !clientCache(setting.client).users.size)) {
      setting.client = instance.client; setting.model = model;
      refreshContextSetting(setting);
    }
    const view = {...setting.view, nativeReady:nativeStatus?.nativeReady === true};
    const messages = [];
    if (mainSyncError) messages.push(mainSyncError);
    else if (nativeStatus?.mainMessage) messages.push(nativeStatus.mainMessage);
    else if (view.customLimit !== null) messages.push(view.nativeReady
      ? '已接入后端，后续新消息使用已保存设置。'
      : '设置已保存，原生上下文服务尚未接入。');
    if (!view.pending && view.customLimit === null && view.defaultLimit === null) {
      messages.push('后端默认上下文上限未知，正在运行或排队中的消息暂无法恢复为默认值。');
    }
    view.message = messages.filter(Boolean).join('；');
    return view;
  }
  async function setContextLimit(instance, tokens) {
    if (!contextOverridesEnabled) return false;
    const current = contextSetting(instance), setting = current && contextSettings.get(current.modelKey);
    if (!setting || setting.applying || stopped || instance.disposed) return false;
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens > 4294967295)) {
      setting.view.error = '请输入大于 0 且不超过 4294967.295 K 的上下文上限'; publishContextSettings(); return false;
    }
    await setting.ready;
    if (stopped || instance.disposed || setting.applying) return false;
    const revision = ++setting.revision, view = setting.view;
    setting.applying = true; view.pending = true; view.error = null; publishContextSettings();
    let error = '无法确认该上限，原设置已保留';
    try {
      if (storageError) throw new Error();
      if (clientCache(instance.client).hooks.length !== 2) {
        error = '当前窗口的发送接口不可用，请重新加载助手后重试'; throw new Error();
      }
      // Restoring the default only removes our local override. It does not
      // require a numeric default or a successful resolved-config RPC.
      const config = tokens === null ? null : await resolvedConfig(setting.client, {planModel:setting.model.id}, tokens);
      const effective = tokens === null ? view.defaultLimit : checkedContextLimit(config);
      if (stopped || setting.revision !== revision) return false;
      error = '保存失败，原设置已保留，请重试';
      await storage.updateItems({[storagePrefix + view.modelKey]:tokens === null ? null : String(tokens)});
      if (stopped || setting.revision !== revision) return false;
      if (tokens === null) contextLimits.delete(view.modelKey); else contextLimits.set(view.modelKey, tokens);
      view.customLimit = tokens; view.effectiveLimit = effective;
      if (tokens === null) view.defaultLimit = effective;
      // Persistence has committed. Native connection errors must not roll back
      // the saved preference or report it as a failed save.
      await mainSettingsChanged();
      return true;
    } catch {
      if (!stopped && setting.revision === revision) view.error = error;
      return false;
    } finally {
      if (!stopped && setting.revision === revision) {
        setting.applying = false; view.pending = false; publishContextSettings();
      }
    }
  }
  function timestampMs(ts) {
    if (ts == null) return null;
    if (typeof ts === 'number') return Number.isFinite(ts) && ts > 0 ? Math.round(ts) : null;
    if (typeof ts === 'string') {
      const parsed = Date.parse(ts);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    if (typeof ts === 'object' && (ts.seconds !== undefined || ts.nanos !== undefined)) {
      const ms = Number(ts.seconds ?? 0) * 1000 + Number(ts.nanos ?? 0) / 1000000;
      return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
    }
    return null;
  }
  function sanitizeToolName(name) {
    if (typeof name !== 'string') return null;
    const trimmed = name.trim();
    return trimmed ? trimmed.slice(0, 64) : null;
  }
  function mergeUniqueStrings(a, b, limit = 12) {
    if (!a?.length && !b?.length) return [];
    const seen = new Set();
    const out = [];
    for (const list of [a, b]) {
      if (!list) continue;
      for (let i = 0; i < list.length && out.length < limit; i++) {
        const item = list[i];
        if (typeof item === 'string' && item && !seen.has(item)) {
          seen.add(item); out.push(item);
        }
      }
    }
    return out;
  }
  function sameStringArray(a, b) {
    if (a === b) return true;
    const la = a?.length ?? 0, lb = b?.length ?? 0;
    if (la !== lb) return false;
    for (let i = 0; i < la; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function extractStepInfo(step) {
    if (!step || typeof step !== 'object') return null;
    const meta = step.metadata;
    const finishedAtMs = meta?.finishedGeneratingAt != null ? timestampMs(meta.finishedGeneratingAt) : null;
    const stepVal = step.step?.value;
    const hasRawTools = Boolean(
      meta?.toolCall?.name ||
      meta?.toolCalls?.length ||
      stepVal?.toolCall?.name ||
      stepVal?.toolName ||
      step.toolCall?.name
    );
    const stepCase = step.step?.case;
    const stepType = step.type;
    let isCompaction = meta?.isCompaction === true || meta?.compaction === true ||
      (typeof stepCase === 'string' && /compact|checkpoint/i.test(stepCase)) ||
      (typeof stepType === 'string' && /compact|checkpoint/i.test(stepType));
    if (finishedAtMs === null && !hasRawTools && !isCompaction) return null;
    let tools = null;
    if (hasRawTools) {
      tools = [];
      const pushTool = name => {
        const clean = sanitizeToolName(name);
        if (clean && !tools.includes(clean) && tools.length < 12) tools.push(clean);
      };
      pushTool(meta?.toolCall?.name);
      if (Array.isArray(meta?.toolCalls)) {
        for (let i = 0; i < meta.toolCalls.length; i++) {
          const tc = meta.toolCalls[i];
          pushTool(tc?.name ?? tc?.toolName);
        }
      }
      pushTool(stepVal?.toolCall?.name);
      pushTool(stepVal?.toolName);
      pushTool(step.toolCall?.name);
      if (!isCompaction && tools.length) {
        for (let i = 0; i < tools.length; i++) {
          if (/compact|checkpoint/i.test(tools[i])) { isCompaction = true; break; }
        }
      }
    }
    if (finishedAtMs === null && (!tools || !tools.length) && !isCompaction) return null;
    return {finishedAtMs, tools: tools ?? [], isCompaction};
  }
  function usageTotal(usage) {
    if (!usage) return null;
    const input = count(usage.inputTokens), output = count(usage.outputTokens), cache = count(usage.cacheReadTokens ?? 0);
    if (input === null || output === null || cache === null) return null;
    const total = input + cache + output;
    return total > 0 ? total : null;
  }
  function usageFrom(meta) {
    for (let i = (meta?.retryInfos?.length ?? 0) - 1; i >= 0; i--) {
      const total = usageTotal(meta.retryInfos[i].usage);
      if (total !== null) return total;
    }
    return usageTotal(meta?.usage);
  }
  function usageParts(usage) {
    if (!usage) return null;
    const input = count(usage.inputTokens), output = count(usage.outputTokens), cache = count(usage.cacheReadTokens ?? 0);
    if (input === null || output === null || cache === null) return null;
    const cacheWrite = count(usage.cacheCreationInputTokens ?? usage.cacheWriteTokens ?? usage.cacheCreationTokens ?? 0) ?? 0;
    const thinking = count(usage.thinkingOutputTokens ?? usage.thinkingTokens ?? 0) ?? 0;
    const rawResponse = usage.responseOutputTokens ?? usage.responseTokens;
    const responseOutput = rawResponse !== undefined && rawResponse !== null
      ? (count(rawResponse) ?? 0)
      : Math.max(0, output - thinking);
    return {input, output, cache, cacheWrite, thinking, responseOutput};
  }
  function modelMetrics(generator, history = null, modelsMap = null) {
    const metaCase = generator?.metadata?.case ?? null;
    const meta = generator?.metadata?.value ?? null;
    if (!meta || typeof meta !== 'object') return null;
    const retryList = Array.isArray(meta.retryInfos) ? meta.retryInfos : [];
    // Match native d7: a generator contributes one selected usage, never both
    // its top-level usage and the repeated retry snapshots.
    const selected = [...retryList].reverse().find(retry => retry?.usage)?.usage ?? meta.usage ?? null;
    const parts = usageParts(selected);
    const modelId = meta.model ?? selected?.model ?? generator.plannerConfig?.planModel ?? null;
    const responseModel = typeof meta.responseModel === 'string' && meta.responseModel.trim() ? meta.responseModel.trim() : null;
    const displayName = typeof meta.modelDisplayName === 'string' && meta.modelDisplayName.trim() ? meta.modelDisplayName.trim() : null;
    if (metaCase !== 'chatModel' && !parts && modelId === null && !displayName && !responseModel) return null;
    const duration = value => value ? count(Number(value.seconds ?? 0) * 1000 + Number(value.nanos ?? 0) / 1000000) : null;
    const streamingMs = duration(meta.streamingDuration), ttftMs = duration(meta.timeToFirstToken);
    const stepIndices = Array.isArray(generator.stepIndices) ? generator.stepIndices.map(Number).filter(Number.isInteger) : [];
    let stepFinishedAtMs = null, stepTools = [], stepCompaction = false;
    const stepDetails = history?.state?.stepDetails;
    if (stepDetails?.size && stepIndices.length) {
      for (const stepIndex of stepIndices) {
        const info = stepDetails.get(stepIndex);
        if (!info) continue;
        if (info.finishedAtMs !== null && (stepFinishedAtMs === null || info.finishedAtMs > stepFinishedAtMs)) stepFinishedAtMs = info.finishedAtMs;
        if (info.tools?.length) stepTools = mergeUniqueStrings(stepTools, info.tools);
        if (info.isCompaction) stepCompaction = true;
      }
    }
    const isChatModel = metaCase === 'chatModel';
    const isCompaction = stepCompaction || meta.isCompaction === true || meta.compaction === true ||
      (typeof metaCase === 'string' && /compact|checkpoint|summar/i.test(metaCase)) ||
      /compact|checkpoint/i.test(String(meta.callPurpose ?? meta.purpose ?? meta.kind ?? ''));
    const kind = isCompaction ? 'compaction' : isChatModel ? 'chat' : 'background';
    const metaFinishedAtMs = timestampMs(meta.finishedGeneratingAt ?? meta.finishedAt ?? meta.completedAt ?? meta.endTime ?? meta.timestamp ?? meta.createdAt);
    const finishedAtMs = stepFinishedAtMs ?? metaFinishedAtMs ?? null;
    const finishedAtSource = stepFinishedAtMs !== null ? 'step' : metaFinishedAtMs !== null ? 'meta' : null;
    const ctxMeta = meta.chatStartMetadata?.contextWindowMetadata;
    const contextUsed = count(ctxMeta?.estimatedTokensUsed);
    const contextMax = positive(ctxMeta?.maxContextTokens);
    const catalogLabel = modelId !== null ? modelsMap?.get(String(modelId))?.label ?? null : null;
    const modelLabel = displayName || catalogLabel || responseModel || null;
    return {
      parts, metaCase, isChatModel, kind, modelId, modelLabel, responseModel,
      retries:retryList.length, ttftMs, streamingMs,
      finishedAtMs, finishedAtSource, contextUsed, contextMax,
      stepIndices, tools:stepTools
    };
  }
  function metricsPayload(metrics) {
    return {
      ...(metrics.parts ?? {}),
      ttftMs:metrics.ttftMs, streamingMs:metrics.streamingMs,
      isChatModel:metrics.isChatModel, kind:metrics.kind, modelId:metrics.modelId, modelLabel:metrics.modelLabel, responseModel:metrics.responseModel,
      retries:metrics.retries, finishedAtMs:metrics.finishedAtMs, finishedAtSource:metrics.finishedAtSource,
      contextUsed:metrics.contextUsed, contextMax:metrics.contextMax,
      stepIndices:metrics.stepIndices, tools:metrics.tools
    };
  }
  function historyStats(history) {
    if (!history.historyStats) {
      if (!history.recentTimed) {
        history.recentTimed = [...history.usageHistory]
          .filter(([, value]) => value.isChatModel !== false && value.tps !== null && value.tps !== undefined)
          .sort((a, b) => b[0] - a[0]).slice(0, 10);
      }
      const replies = history.recentTimed.map(([, value]) => value);
      const average = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
      history.historyStats = {totals:{...history.usageTotals},
        ttftMs:average(replies.map(value => value.ttftMs).filter(value => value !== null && value !== undefined)),
        tps:average(replies.map(value => value.tps)), samples:replies.length};
    }
    return history.historyStats;
  }
  function metricsFrom(totals, timing) {
    const input = totals ? totals.input + totals.cache : 0;
    return {ttftMs:timing?.ttftMs ?? null, tps:timing?.tps ?? null, samples:timing?.samples ?? 0,
      inputTokens:totals ? input : null, outputTokens:totals?.output ?? null,
      conversationTokens:totals ? input + totals.output : null,
      cacheHitRate:input > 0 ? totals.cache / input : null};
  }
  function conversationMetrics(instance) {
    if (!completeHistory(instance)) return instance.lastMetrics ?? metricsFrom(null,null);
    const stats = historyStats(instance), state = instance.state;
    let native = state?.cost;
    if (native && state.subagentCost) {
      native = Object.fromEntries(['input', 'output', 'cache'].map(key => [key, native[key] - state.subagentCost[key]]));
      if (Object.values(native).some(value => value < 0)) native = null;
    } else if (instance.subagents.size) native = null;
    instance.lastMetrics = metricsFrom(native ?? stats.totals,stats);
    return instance.lastMetrics;
  }
  function subagentMetrics(instance) {
    if (!instance.subagents.size) {
      if (!instance.state?.hasTrajectory) return instance.lastSubagentMetrics;
      instance.lastSubagentMetrics = null;
      return null;
    }
    let complete = true, samples = 0, tps = 0, ttftMs = 0;
    const totals = {input:0, output:0, cache:0};
    for (const child of instance.subagents.values()) {
      const ready = completeHistory(child);
      if (!ready) { complete = false; continue; }
      const stats = historyStats(child);
      for (const key of ['input', 'output', 'cache']) totals[key] += stats.totals[key];
      samples += stats.samples;
      tps += (stats.tps ?? 0) * stats.samples;
      ttftMs += (stats.ttftMs ?? 0) * stats.samples;
    }
    if (!complete) return instance.lastSubagentMetrics ?? {count:instance.subagents.size,...metricsFrom(null,null)};
    // Each child's own generators are counted once, including nested children.
    // Indices are local to a trajectory, so combine its last-ten sample totals.
    const metrics = metricsFrom(instance.state?.subagentCost ?? totals,
      {samples, tps:samples ? tps / samples : null, ttftMs:samples ? ttftMs / samples : null});
    instance.lastSubagentMetrics = {count:instance.subagents.size, ...metrics};
    return instance.lastSubagentMetrics;
  }
  function storeUsage(instance, index, values, fromStep = false) {
    const previous = instance.usageHistory.get(index);
    const next = {
      input:previous?.input ?? 0,
      output:previous?.output ?? 0,
      cache:previous?.cache ?? 0,
      cacheWrite:previous?.cacheWrite ?? 0,
      thinking:previous?.thinking ?? 0,
      responseOutput:previous?.responseOutput ?? 0,
      fromStep:previous?.fromStep ?? false,
      ttftMs:previous?.ttftMs ?? null,
      streamingMs:previous?.streamingMs ?? null,
      tps:previous?.tps ?? null,
      modelId:previous?.modelId ?? null,
      modelLabel:previous?.modelLabel ?? null,
      responseModel:previous?.responseModel ?? null,
      isChatModel:previous?.isChatModel ?? true,
      kind:previous?.kind ?? 'chat',
      retries:previous?.retries ?? 0,
      finishedAtMs:previous?.finishedAtMs ?? null,
      finishedAtSource:previous?.finishedAtSource ?? null,
      contextUsed:previous?.contextUsed ?? null,
      contextMax:previous?.contextMax ?? null,
      stepIndices:previous?.stepIndices ?? [],
      tools:previous?.tools ?? [],
      seq:previous?.seq ?? ++usageSeq,
    };
    const keepStepCounters = !fromStep && previous?.fromStep;
    if (fromStep) next.fromStep = true;
    if (!keepStepCounters) {
      if (values.input !== undefined) next.input = values.input;
      if (values.output !== undefined) next.output = values.output;
      if (values.cache !== undefined) next.cache = values.cache;
    }
    if (values.cacheWrite !== undefined && (!keepStepCounters || values.cacheWrite > next.cacheWrite)) next.cacheWrite = values.cacheWrite;
    if (values.thinking !== undefined && (!keepStepCounters || values.thinking > next.thinking)) next.thinking = values.thinking;
    if (values.responseOutput !== undefined && !keepStepCounters) next.responseOutput = values.responseOutput;
    else if (next.output >= 0) next.responseOutput = Math.max(0, next.output - next.thinking);
    if (values.modelId !== undefined && values.modelId !== null) next.modelId = values.modelId;
    if (values.modelLabel) next.modelLabel = values.modelLabel;
    if (values.responseModel) next.responseModel = values.responseModel;
    if (values.isChatModel !== undefined) next.isChatModel = Boolean(values.isChatModel);
    else if (previous?.isChatModel === undefined && values.kind === 'background') next.isChatModel = false;
    if (values.kind === 'compaction' || previous?.kind === 'compaction') next.kind = 'compaction';
    else if (values.kind) next.kind = values.kind;
    if (typeof values.retries === 'number' && values.retries > next.retries) next.retries = values.retries;
    if (values.contextUsed !== undefined && values.contextUsed !== null) next.contextUsed = values.contextUsed;
    if (values.contextMax !== undefined && values.contextMax !== null) next.contextMax = values.contextMax;
    if (values.stepIndices?.length) next.stepIndices = [...values.stepIndices];
    if (values.tools?.length) next.tools = mergeUniqueStrings(next.tools, values.tools);
    // PROD_UI may omit timing already received from the metadata endpoint.
    if (values.ttftMs != null) next.ttftMs = values.ttftMs;
    if (values.streamingMs > 0) next.streamingMs = values.streamingMs;
    else if (next.streamingMs === null && values.streamingMs !== undefined) next.streamingMs = values.streamingMs;
    // Recompute from the selected counters, including time before the first stream event.
    next.tps = next.streamingMs > 0 && next.ttftMs !== null && next.output > 0
      ? next.output * 1000 / (next.ttftMs + next.streamingMs) : null;
    if (values.finishedAtSource === 'step' && values.finishedAtMs > 0) {
      next.finishedAtMs = values.finishedAtMs; next.finishedAtSource = 'step';
    } else if (values.finishedAtMs > 0 && next.finishedAtSource !== 'step') {
      next.finishedAtMs = values.finishedAtMs; next.finishedAtSource = values.finishedAtSource ?? 'meta';
    } else if (next.finishedAtMs === null && fromStep && values.finished === true) {
      next.finishedAtMs = Date.now(); next.finishedAtSource = 'observed';
    }

    const scalarFields = ['input', 'output', 'cache', 'cacheWrite', 'thinking', 'responseOutput', 'fromStep',
      'ttftMs', 'streamingMs', 'tps', 'modelId', 'modelLabel', 'responseModel', 'isChatModel', 'kind', 'retries',
      'finishedAtMs', 'contextUsed', 'contextMax'];
    const stepIndicesChanged = !sameStringArray(previous?.stepIndices, next.stepIndices);
    if (previous && scalarFields.every(key => previous[key] === next[key]) &&
        sameStringArray(previous.tools, next.tools) && !stepIndicesChanged) return;

    if (stepIndicesChanged) {
      if (previous?.stepIndices?.length) {
        for (let i = 0; i < previous.stepIndices.length; i++) {
          const oldStep = previous.stepIndices[i];
          if (instance.stepIndexMap.get(oldStep) === index) instance.stepIndexMap.delete(oldStep);
        }
      }
      if (next.stepIndices?.length) {
        for (let i = 0; i < next.stepIndices.length; i++) {
          instance.stepIndexMap.set(next.stepIndices[i], index);
        }
      }
    }

    const prevCounted = Boolean(previous) && previous.isChatModel !== false;
    const nextCounted = next.isChatModel !== false;
    for (const key of ['input', 'output', 'cache']) {
      const prevValue = prevCounted ? (previous[key] ?? 0) : 0;
      const nextValue = nextCounted ? (next[key] ?? 0) : 0;
      if (prevValue !== nextValue) instance.usageTotals[key] += nextValue - prevValue;
    }
    if (nextCounted) {
      if (instance.mainLastIndex !== -2) {
        if (index > instance.mainLastIndex) {
          instance.mainPrevIndex = instance.mainLastIndex;
          instance.mainPrevEntry = instance.mainLastEntry;
          instance.mainLastIndex = index;
          instance.mainLastEntry = next;
        } else if (index === instance.mainLastIndex) {
          instance.mainLastEntry = next;
        } else if (index > instance.mainPrevIndex) {
          instance.mainPrevIndex = index;
          instance.mainPrevEntry = next;
        } else if (index === instance.mainPrevIndex) {
          instance.mainPrevEntry = next;
        }
      }
      if (instance.mainLastFinishedAtMs !== undefined) {
        if (next.finishedAtMs > 0) {
          if (instance.mainLastFinishedAtMs === null || next.finishedAtMs > instance.mainLastFinishedAtMs) {
            instance.mainLastFinishedAtMs = next.finishedAtMs;
          } else if (prevCounted && previous.finishedAtMs === instance.mainLastFinishedAtMs && next.finishedAtMs < previous.finishedAtMs) {
            instance.mainLastFinishedAtMs = undefined;
          }
        } else if (prevCounted && previous.finishedAtMs === instance.mainLastFinishedAtMs && previous.finishedAtMs > 0) {
          instance.mainLastFinishedAtMs = undefined;
        }
      }
    } else if (prevCounted) {
      if (index === instance.mainLastIndex || index === instance.mainPrevIndex) {
        instance.mainLastIndex = -2;
        instance.mainLastEntry = null;
        instance.mainPrevIndex = -1;
        instance.mainPrevEntry = null;
      }
      if (previous.finishedAtMs > 0 && previous.finishedAtMs === instance.mainLastFinishedAtMs) {
        instance.mainLastFinishedAtMs = undefined;
      }
    }
    if (instance.recentTimed) {
      const pos = instance.recentTimed.findIndex(([entryIndex]) => entryIndex === index);
      const timed = nextCounted && next.tps !== null && next.tps !== undefined;
      if (pos !== -1) {
        if (timed) instance.recentTimed[pos] = [index, next];
        else instance.recentTimed = null;
      } else if (timed && (instance.recentTimed.length < 10 || index > instance.recentTimed[instance.recentTimed.length - 1][0])) {
        let insert = instance.recentTimed.findIndex(([entryIndex]) => index > entryIndex);
        if (insert === -1) insert = instance.recentTimed.length;
        instance.recentTimed.splice(insert, 0, [index, next]);
        if (instance.recentTimed.length > 10) instance.recentTimed.pop();
      }
    }
    instance.usageHistory.set(index, next); instance.historyStats = null; instance.usageRevision++;
  }
  function captureUsage(instance, state) {
    const record = instance.record, usage = state?.usage;
    if (record && usage?.parts && record.steps.includes(usage.step) &&
        (usage.model === undefined || String(usage.model) === String(record.model))) {
      const targetIndex = record.generation - 1;
      const stepInfo = state?.stepDetails?.get(usage.step);
      const existing = instance.usageHistory.get(targetIndex);
      const parts = usage.parts;
      let unchanged = false;
      if (existing && existing.fromStep === true &&
          existing.input === parts.input && existing.output === parts.output && existing.cache === parts.cache &&
          existing.cacheWrite === parts.cacheWrite && existing.thinking === parts.thinking &&
          existing.responseOutput === parts.responseOutput &&
          (!stepInfo?.isCompaction || existing.kind === 'compaction')) {
        const finishedSame = usage.finishedAtMs
          ? (existing.finishedAtSource === 'step' && existing.finishedAtMs === usage.finishedAtMs)
          : !(usage.finished === true && existing.finishedAtMs === null);
        if (finishedSame) {
          unchanged = true;
          if (stepInfo?.tools?.length && existing.tools.length < 12) {
            for (let i = 0; i < stepInfo.tools.length; i++) {
              if (!existing.tools.includes(stepInfo.tools[i])) { unchanged = false; break; }
            }
          }
        }
      }
      if (!unchanged) {
        storeUsage(instance, targetIndex, {
          ...parts,
          finished:usage.finished,
          ...(usage.finishedAtMs ? {finishedAtMs:usage.finishedAtMs, finishedAtSource:'step'} : {}),
          ...(stepInfo?.tools?.length ? {tools:stepInfo.tools} : {}),
          ...(stepInfo?.isCompaction ? {kind:'compaction'} : {}),
        }, true);
      }
    }
    const stepDetails = state?.stepDetails;
    if (stepDetails?.size && instance.stepIndexMap.size) {
      let touchedEntries = null;
      for (const [stepIdx, info] of stepDetails) {
        const entryIndex = instance.stepIndexMap.get(stepIdx);
        if (entryIndex === undefined) continue;
        const entry = instance.usageHistory.get(entryIndex);
        if (!entry) continue;
        const needsFinished = info.finishedAtMs !== null &&
          (entry.finishedAtSource !== 'step' || info.finishedAtMs > (entry.finishedAtMs ?? 0));
        let needsTools = false;
        if (info.tools?.length && entry.tools.length < 12) {
          for (let i = 0; i < info.tools.length; i++) {
            if (!entry.tools.includes(info.tools[i])) { needsTools = true; break; }
          }
        }
        const needsCompaction = info.isCompaction && entry.kind !== 'compaction';
        if (!needsFinished && !needsTools && !needsCompaction) continue;
        if (!touchedEntries) touchedEntries = new Map();
        let agg = touchedEntries.get(entryIndex);
        if (!agg) {
          agg = {finishedAtMs:null, tools:null, isCompaction:false};
          touchedEntries.set(entryIndex, agg);
        }
        if (needsFinished && (agg.finishedAtMs === null || info.finishedAtMs > agg.finishedAtMs)) {
          agg.finishedAtMs = info.finishedAtMs;
        }
        if (needsTools) {
          agg.tools = agg.tools ? mergeUniqueStrings(agg.tools, info.tools) : info.tools;
        }
        if (needsCompaction) agg.isCompaction = true;
      }
      if (touchedEntries) {
        for (const [entryIndex, agg] of touchedEntries) {
          storeUsage(instance, entryIndex, {
            ...(agg.finishedAtMs !== null ? {finishedAtMs:agg.finishedAtMs, finishedAtSource:'step'} : {}),
            ...(agg.tools?.length ? {tools:agg.tools} : {}),
            ...(agg.isCompaction ? {kind:'compaction'} : {}),
          }, false);
        }
      }
    }
  }
  function scanSteps(steps, start) {
    const len = steps.length;
    if (len === 0) return {latestUsage:null, stepDetails:emptyStepDetails};
    let latestUsage = null;
    let stepDetails = null;
    for (let i = len - 1; i >= 0; i--) {
      const stepIndex = start + i;
      const step = steps[i];
      const info = extractStepInfo(step);
      if (info) {
        if (!stepDetails) stepDetails = new Map();
        stepDetails.set(stepIndex, info);
      }
      if (latestUsage === null) {
        const metadata = step?.metadata, usage = metadata?.modelUsage, total = usageTotal(usage);
        if (total !== null) {
          const finishedAt = metadata.finishedGeneratingAt;
          const finishedAtMs = timestampMs(finishedAt);
          const finished = Number(finishedAt?.seconds ?? 0) > 0 || Number(finishedAt?.nanos ?? 0) > 0;
          latestUsage = {step:stepIndex, total, model:usage.model, parts:usageParts(usage), finished, finishedAtMs};
        }
      }
    }
    return {latestUsage, stepDetails:stepDetails ?? emptyStepDetails};
  }
  function scalarState(state) {
    const slice = state?.trajectorySlice ?? {};
    const metas = slice.generatorMetadatasInSlice ?? [];
    const generator = metas[metas.length - 1];
    const steps = slice.stepsInSlice ?? [];
    const start = count(slice.stepsSlice?.startIndex) ?? Math.max(0, (count(slice.totalStepsLength) ?? steps.length) - steps.length);
    const {latestUsage, stepDetails} = scanSteps(steps, start);
    const costParts = section => {
      if (!section || !(section.input || section.cacheRead || section.output)) return null;
      const parts = {input:count(section.input?.tokens ?? 0), cache:count(section.cacheRead?.tokens ?? 0), output:count(section.output?.tokens ?? 0)};
      return Object.values(parts).every(value => value !== null) ? parts : null;
    };
    return {id:state?.conversationId, trajectoryId:slice.trajectoryId || null, generation:count(slice.totalGeneratorMetadataLength) ?? 0,
      stepCount:count(slice.totalStepsLength) ?? steps.length,
      generator, usage:latestUsage, stepDetails, idle:state?.fullyIdle === true, hasTrajectory:Boolean(state?.trajectorySlice),
      cost:costParts(state?.costSummary?.total?.cumulativeTotal), subagentCost:costParts(state?.costSummary?.total?.subagent)};
  }
  function disposeSubscription(subscription) {
    if (typeof subscription === 'function') subscription();
    else subscription?.dispose?.();
  }
  function createHistory() {
    return {state:null, record:null, revision:0, disposed:false,
      wanted:null, requested:null, completedRequest:null, requestedKeys:new Set(), requestBase:null, inFlight:false,
      usageHistory:new Map(), stepIndexMap:new Map(), usageTotals:{input:0, output:0, cache:0}, recentTimed:[], usageRevision:0,
      mainLastIndex:-1, mainLastEntry:null, mainPrevIndex:-1, mainPrevEntry:null, mainLastFinishedAtMs:null,
      historyNext:0, historyReady:false, historyStats:null,
      cacheClient:null, cacheId:null, cachedSnapshot:null, cachedUsageRevision:-1,
      trajectoryId:null, knownGeneration:null, lastMetrics:null, lastSubagentMetrics:null};
  }
  function resetHistory(history) {
    history.revision++;
    history.state = history.record = history.wanted = history.requested = history.completedRequest = history.requestBase = null;
    history.requestedKeys.clear(); history.inFlight = false;
    history.usageHistory.clear(); history.stepIndexMap.clear();
    history.usageTotals = {input:0, output:0, cache:0}; history.recentTimed = []; history.usageRevision = 0;
    history.mainLastIndex = -1; history.mainLastEntry = null;
    history.mainPrevIndex = -1; history.mainPrevEntry = null;
    history.mainLastFinishedAtMs = null;
    history.historyNext = 0; history.historyReady = false; history.historyStats = null;
    history.cacheClient = history.cacheId = history.cachedSnapshot = history.trajectoryId = history.knownGeneration = null;
    history.cachedUsageRevision = -1;
    history.lastMetrics = history.lastSubagentMetrics = null;
    if ('lastDetailsVersionKey' in history) {
      history.lastDetailsVersionKey = null;
      history.lastDetailsKey = null;
      history.lastDetails = null;
    }
  }
  function rebuildMainCacheTrack(history) {
    let lastIdx = -1, lastEntry = null, prevIdx = -1, prevEntry = null, maxFinished = null;
    for (const [idx, entry] of history.usageHistory) {
      if (entry.isChatModel === false) continue;
      if (idx > lastIdx) {
        prevIdx = lastIdx; prevEntry = lastEntry;
        lastIdx = idx; lastEntry = entry;
      } else if (idx > prevIdx) {
        prevIdx = idx; prevEntry = entry;
      }
      if (entry.finishedAtMs > 0 && (maxFinished === null || entry.finishedAtMs > maxFinished)) {
        maxFinished = entry.finishedAtMs;
      }
    }
    history.mainLastIndex = lastIdx;
    history.mainLastEntry = lastEntry;
    history.mainPrevIndex = prevIdx;
    history.mainPrevEntry = prevEntry;
    history.mainLastFinishedAtMs = maxFinished;
  }
  function completeHistory(history) {
    const state = history.state;
    return Boolean(state?.hasTrajectory && (state.generation === 0 || history.historyReady && history.historyNext >= state.generation));
  }
  function numericHistory(values) {
    // A step snapshot wins only during its current attachment. Its fromStep
    // flag must not hide the final metadata of a call completed while away.
    return new Map([...values].map(([index,{fromStep, tools, stepIndices, ...parts}]) => [index,{
      ...parts,
      tools:tools?.length ? [...tools] : [],
      stepIndices:stepIndices?.length ? [...stepIndices] : [],
    }]));
  }
  const MAX_HISTORY_CACHE = 64;
  function getCachedHistory(cache, id) {
    if (!cache || !cache.has(id)) return undefined;
    const value = cache.get(id);
    cache.delete(id);
    cache.set(id, value);
    return value;
  }
  function setCachedHistory(cache, id, value) {
    if (cache.has(id)) cache.delete(id);
    cache.set(id, value);
    while (cache.size > MAX_HISTORY_CACHE) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
    }
  }
  function restoreHistory(instance, history, next) {
    const id = next.id && next.id !== '_new' ? next.id : null;
    const cache = instance.client && id ? clientCache(instance.client).histories : null;
    let saved = getCachedHistory(cache, id);
    const replaced = next.hasTrajectory && (
      (next.trajectoryId && (history.trajectoryId || saved?.trajectoryId) && next.trajectoryId !== (history.trajectoryId || saved?.trajectoryId)) ||
      next.generation < (history.knownGeneration ?? saved?.generation ?? next.generation));
    if (replaced) {
      cache?.delete(id); resetHistory(history); saved = null;
      if (history !== instance) instance.lastSubagentMetrics = null;
    }
    if (history.cacheClient !== instance.client || history.cacheId !== id) {
      history.cacheClient = instance.client; history.cacheId = id;
      if (saved) {
        history.usageHistory = numericHistory(saved.usageHistory);
        history.stepIndexMap.clear();
        for (const [entryIndex, entry] of history.usageHistory) {
          if (entry.stepIndices?.length) {
            for (let i = 0; i < entry.stepIndices.length; i++) {
              history.stepIndexMap.set(entry.stepIndices[i], entryIndex);
            }
          }
        }
        rebuildMainCacheTrack(history);
        if (saved.usageTotals) history.usageTotals = {...saved.usageTotals};
        else {
          const totals = {input:0, output:0, cache:0};
          for (const parts of history.usageHistory.values()) if (parts.isChatModel !== false) for (const key of ['input', 'output', 'cache']) totals[key] += parts[key];
          history.usageTotals = totals;
        }
        history.recentTimed = saved.recentTimed ? saved.recentTimed.map(([entryIndex, parts]) => [entryIndex, {...parts}]) : null;
        history.historyNext = saved.historyNext; history.historyReady = saved.historyReady;
        history.trajectoryId = saved.trajectoryId; history.knownGeneration = saved.generation;
        history.lastMetrics = saved.metrics ? {...saved.metrics} : saved.historyReady && saved.historyNext >= saved.generation
          ? metricsFrom(historyStats(history).totals,historyStats(history)) : null;
        history.lastSubagentMetrics = saved.subagentMetrics ? {...saved.subagentMetrics} : null;
        history.cachedSnapshot = saved; history.cachedUsageRevision = history.usageRevision;
      }
    }
    if (next.hasTrajectory) {
      history.knownGeneration = next.generation;
      if (next.trajectoryId) history.trajectoryId = next.trajectoryId;
    }
  }
  function cacheHistory(history) {
    if (history.disposed || !history.cacheClient || !history.cacheId || !history.state?.hasTrajectory) return;
    const cache = clientCache(history.cacheClient).histories, previous = cache.get(history.cacheId);
    if (previous && (previous.generation > history.knownGeneration ||
      previous.generation === history.knownGeneration && previous.historyNext > history.historyNext)) return;
    const reused = previous === history.cachedSnapshot && history.cachedUsageRevision === history.usageRevision;
    const usageHistory = reused ? previous.usageHistory : numericHistory(history.usageHistory);
    const usageTotals = reused && previous.usageTotals ? previous.usageTotals : {...history.usageTotals};
    const recentTimed = reused && previous.recentTimed !== undefined ? previous.recentTimed
      : history.recentTimed ? history.recentTimed.map(([entryIndex, {fromStep, ...parts}]) => [entryIndex, {...parts}]) : null;
    const saved = {generation:history.knownGeneration,trajectoryId:history.trajectoryId,usageHistory,usageTotals,recentTimed,
      historyNext:history.historyNext,historyReady:history.historyReady,
      metrics:history.lastMetrics ? {...history.lastMetrics} : previous?.metrics ?? null,
      subagentMetrics:history.lastSubagentMetrics ? {...history.lastSubagentMetrics} : null,
      settledRevision:history.settledRevision};
    setCachedHistory(cache, history.cacheId, saved);
    history.cachedSnapshot = saved; history.cachedUsageRevision = history.usageRevision;
  }
  function sameMetricsSummary(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.count === b.count && a.ttftMs === b.ttftMs && a.tps === b.tps && a.samples === b.samples &&
      a.inputTokens === b.inputTokens && a.outputTokens === b.outputTokens &&
      a.conversationTokens === b.conversationTokens && a.cacheHitRate === b.cacheHitRate;
  }
  function maybeCacheHistory(history) {
    if (history.disposed || !history.cacheClient || !history.cacheId || !history.state?.hasTrajectory) return;
    const prev = history.cachedSnapshot;
    if (prev && history.cachedUsageRevision === history.usageRevision &&
        prev.generation === history.knownGeneration &&
        prev.historyNext === history.historyNext &&
        prev.historyReady === history.historyReady &&
        prev.settledRevision === history.settledRevision &&
        sameMetricsSummary(prev.metrics, history.lastMetrics) &&
        sameMetricsSummary(prev.subagentMetrics, history.lastSubagentMetrics)) return;
    cacheHistory(history);
  }
  function detachSubagent(child) {
    disposeSubscription(child.subscription);
    child.hold?.unsubscribe();
    child.subscription = child.hold = child.provider = null;
  }
  function releaseSubagent(child) {
    child.disposed = true;
    detachSubagent(child);
  }
  function releaseSubagents(instance) {
    for (const child of instance.subagents.values()) releaseSubagent(child);
    instance.subagents.clear();
    instance.subagentSummaryKeys.clear();
    instance.activeSubagentSlots.clear();
    instance.subagentQueue.length = 0;
    instance.subagentQueued.clear();
  }
  function subagentRevision(summary) {
    return summary ? [summary.trajectoryId ?? '', summary.stepCount ?? '',
      summary.lastModifiedTime?.seconds ?? '', summary.lastModifiedTime?.nanos ?? ''].join(':') : null;
  }
  function subagentSummaryKey(summary) {
    return summary ? `${summary.notFullyIdle ? 1 : 0}:${subagentRevision(summary)}` : null;
  }
  const emptyDescendantIds = new Set();
  function descendantIds(summaries, rootId) {
    const byParent = summaries?.indexes?.byParent;
    if (!rootId || !byParent || !byParent[rootId]) return emptyDescendantIds;
    const descendants = new Set(), visited = new Set([rootId]), pending = [rootId];
    while (pending.length) {
      for (const childId of Object.keys(byParent[pending.pop()] ?? {})) {
        if (visited.has(childId)) continue;
        visited.add(childId); descendants.add(childId); pending.push(childId);
      }
    }
    return descendants;
  }
  function summaryAffectsInstance(instance) {
    const id = instance.state?.id;
    if (!id || id === '_new') return false;
    const summaries = instance.summaryStore?.getState?.().trajectorySummaries;
    const summariesMap = summaries?.summaries ?? null;
    const byParent = summaries?.indexes?.byParent ?? null;
    if (summariesMap === instance.lastSummariesMap && byParent === instance.lastByParent && id === instance.lastSummariesId) return false;
    const descendants = descendantIds(summaries, id);
    if (descendants.size !== instance.subagents.size) return true;
    for (const childId of descendants) {
      if (!instance.subagents.has(childId)) return true;
      if (instance.subagentSummaryKeys.get(childId) !== subagentSummaryKey(summariesMap?.[childId])) return true;
    }
    instance.lastSummariesMap = summariesMap;
    instance.lastByParent = byParent;
    instance.lastSummariesId = id;
    return false;
  }
  function settleSubagent(instance, child) {
    if (!child.state?.hasTrajectory || !child.state.idle) return;
    const summary = instance.summaryStore?.getState?.().trajectorySummaries?.summaries?.[child.state.id];
    if (summary?.notFullyIdle || (count(summary?.stepCount) ?? 0) > child.state.stepCount ||
        summary?.trajectoryId && child.state.trajectoryId && summary.trajectoryId !== child.state.trajectoryId) return;
    const revision = subagentRevision(summary);
    if (!child.hold && child.detachedRevision !== revision) return;
    // Idle trajectories no longer need a provider or backend stream. Numeric
    // metadata can finish independently, including a slow or failed final read.
    child.detachedRevision = revision;
    child.state = {...child.state, generator:null};
    detachSubagent(child);
    if (child.inFlight || !completeHistory(child) ||
        child.state.generation > 0 && (child.historyNext !== child.state.generation || child.completedRequest !== child.wanted?.key)) return;
    // Only confirmed final metadata may be reused without a read on re-entry.
    child.settledRevision = revision;
    child.state = {...child.state, usage:null};
    child.record = null;
    cacheHistory(child);
  }
  function restoredSubagent(instance, id, summary) {
    const saved = instance.client && getCachedHistory(clientCache(instance.client).histories, id);
    if (summary?.notFullyIdle || saved?.settledRevision === undefined ||
        saved.settledRevision !== subagentRevision(summary)) return null;
    const child = {...createHistory(), provider:null, hold:null, subscription:null,
      detachedRevision:saved.settledRevision, settledRevision:saved.settledRevision};
    const next = {id, trajectoryId:saved.trajectoryId, generation:saved.generation,
      stepCount:count(summary?.stepCount) ?? 0, idle:true, hasTrajectory:true, generator:null, usage:null};
    restoreHistory(instance, child, next);
    child.state = next;
    return child;
  }
  function syncSubagents(instance) {
    const id = instance.state?.id;
    const summaries = instance.summaryStore?.getState?.().trajectorySummaries;
    instance.lastSummariesMap = summaries?.summaries ?? null;
    instance.lastByParent = summaries?.indexes?.byParent ?? null;
    instance.lastSummariesId = id ?? null;
    const descendants = descendantIds(summaries, id);
    for (const [childId, child] of instance.subagents) {
      if (!descendants.has(childId) || !instance.agentRegistry) {
        releaseSubagent(child); instance.subagents.delete(childId); instance.subagentSummaryKeys.delete(childId);
      }
    }
    if (!instance.agentRegistry) return;
    for (const childId of descendants) {
      const summary = summaries?.summaries?.[childId];
      const previous = instance.subagents.get(childId);
      if (previous?.hold || previous && !summary?.notFullyIdle && previous.detachedRevision === subagentRevision(summary)) {
        instance.subagentSummaryKeys.set(childId, subagentSummaryKey(summary));
        continue;
      }
      const saved = !previous && restoredSubagent(instance, childId, summary);
      if (saved) {
        instance.subagents.set(childId, saved);
        instance.subagentSummaryKeys.set(childId, subagentSummaryKey(summary));
        continue;
      }
      const hold = instance.agentRegistry.subscribe(childId);
      if (!hold) continue;
      if (previous) releaseSubagent(previous);
      const child = {...createHistory(), provider:hold.agentStateProvider, hold, subscription:null};
      instance.subagents.set(childId, child);
      instance.subagentSummaryKeys.set(childId, subagentSummaryKey(summary));
      child.subscription = child.provider.onDidChange(() => queueUpdate(instance));
    }
    for (const [childId, child] of instance.subagents) {
      if (!child.provider) continue;
      const next = scalarState(child.provider.getState());
      updateHistory(instance,child,next.id === childId ? next : {id:childId,trajectoryId:null,generation:0,hasTrajectory:false});
      settleSubagent(instance, child);
    }
  }
  function releaseLayout(instance) {
    const layout = instance.layout;
    if (!layout) return;
    if (layout.toolbar.getAttribute('data-ch-metrics-toolbar') === '1') {
      if (layout.previous === null) layout.toolbar.removeAttribute('data-ch-metrics-toolbar');
      else layout.toolbar.setAttribute('data-ch-metrics-toolbar', layout.previous);
    }
    instance.layout = null;
    layoutUsers = Math.max(0, layoutUsers - 1);
    if (layoutUsers === 0 && sharedLayoutStyle) {
      sharedLayoutStyle.remove?.();
      sharedLayoutStyle = null;
    }
  }
  function placeView(instance) {
    const {anchor, view} = instance;
    const placement = anchor.closest('.no-focus-agent-input') ?? anchor;
    if (view.host.previousSibling !== placement) placement.after(view.host);
    if (!view.metricsHost) return;
    const footer = anchor.closest('[class*="@container/input-footer"]');
    let toolbar = anchor;
    while (footer && toolbar.parentElement && toolbar.parentElement !== footer) toolbar = toolbar.parentElement;
    if (!footer || toolbar.parentElement !== footer) {
      releaseLayout(instance);
      if (view.metricsHost.previousSibling !== view.host) view.host.after(view.metricsHost);
      return;
    }
    if (instance.layout?.toolbar !== toolbar) {
      releaseLayout(instance);
      if (!sharedLayoutStyle || !sharedLayoutStyle.isConnected) {
        sharedLayoutStyle = document.querySelector?.('style[data-ch-metrics-layout="1"]') ?? null;
        if (!sharedLayoutStyle && typeof document.createElement === 'function') {
          sharedLayoutStyle = document.createElement('style');
          sharedLayoutStyle.setAttribute('data-ch-keep', 'true');
          sharedLayoutStyle.setAttribute('data-ch-metrics-layout', '1');
          sharedLayoutStyle.textContent = '[data-ch-metrics-toolbar] { flex-wrap:wrap; row-gap:4px; }';
          document.head?.appendChild(sharedLayoutStyle);
        }
      }
      layoutUsers++;
      instance.layout = {toolbar, previous:toolbar.getAttribute('data-ch-metrics-toolbar')};
      toolbar.setAttribute('data-ch-metrics-toolbar', '1');
    }
    if (view.metricsHost.parentElement !== toolbar) toolbar.appendChild(view.metricsHost);
  }
  function mount(anchor) {
    let instance;
    const view = createView(document, anchor, {contextOverridesEnabled,
      ...(contextOverridesEnabled ? {setContextLimit:tokens => setContextLimit(instance, tokens)} : {})});
    instance = {...createHistory(), anchor, view, provider:null, client:null, selected:null, subscription:null,
      summaryStore:null, summarySubscription:null, agentRegistry:null, subagents:new Map(), subagentSummaryKeys:new Map(),
      activeSubagentSlots:new Set(), subagentQueue:[], subagentQueued:new Set(),
      lastDetailsKey:null, lastDetails:null, lastDetailsVersionKey:null, detailsRevision:0,
      lastSummariesMap:null, lastByParent:null, lastSummariesId:null,
      throttleTimer:null, throttleRaf:null, lastUpdateAt:-Infinity,
      epoch:0, queued:false, models:null, config:null, lastError:null, snapshot:null};
    instances.set(anchor, instance);
    rebind(instance);
    return instance;
  }
  function valid(instance, epoch) {
    return !stopped && !instance.disposed && instance.epoch === epoch && instance.anchor.isConnected;
  }
  function selectedModel(instance) { return instance.selected?.value ?? instance.selected?.modelAlias; }
  function subagentName(instance, childId) {
    const summary = instance.summaryStore?.getState?.().trajectorySummaries?.summaries?.[childId];
    const spec = summary?.trajectoryMetadata?.subagentSpec;
    const raw = (typeof spec?.name === 'string' && spec.name.trim()) ||
      (typeof spec?.role === 'string' && spec.role.trim()) ||
      (typeof summary?.annotations?.title === 'string' && summary.annotations.title.trim()) ||
      String(childId).slice(0, 12);
    return raw.slice(0, 48);
  }
  function resolveEntryModelLabel(instance, entry) {
    return entry.modelLabel ||
      (entry.modelId !== null && entry.modelId !== undefined ? instance.models?.get(String(entry.modelId))?.label : null) ||
      entry.responseModel ||
      (entry.modelId !== null && entry.modelId !== undefined ? String(entry.modelId) : '未知模型');
  }
  function classifyColdMiss(input, cache, contextUsed, kind, finishedAtMs, currModelKey, prev) {
    const totalIn = input + cache;
    const hitRate = totalIn > 0 ? cache / totalIn : null;
    if (!(totalIn > 0 && hitRate < 0.25)) return {coldMiss:false, missReason:null};
    const prevCtx = prev ? (prev.contextUsed || ((prev.input ?? 0) + (prev.cache ?? 0))) : null;
    const currCtx = contextUsed || totalIn;
    const contextDropped = prevCtx > 0 && currCtx > 0 && (prevCtx - currCtx) / prevCtx > 0.35;
    const modelSwitched = prev !== null && Boolean(prev.modelKey) && Boolean(currModelKey) && prev.modelKey !== currModelKey;
    const ttlExpired = prev !== null && prev.finishedAtMs > 0 && finishedAtMs > 0 && (finishedAtMs - prev.finishedAtMs) >= CACHE_TTL_WINDOW_MS;
    if (!prev) return {coldMiss:true, missReason:'cold-start'};
    if (kind === 'compaction' || contextDropped) return {coldMiss:true, missReason:'compaction'};
    if (modelSwitched) return {coldMiss:true, missReason:'model-switch'};
    if (ttlExpired) return {coldMiss:true, missReason:'ttl-expired'};
    if (totalIn >= 1000) return {coldMiss:true, missReason:'prefix-change'};
    return {coldMiss:false, missReason:null};
  }
  function computeCacheSummary(instance) {
    if (instance.mainLastIndex === -2 || instance.mainLastFinishedAtMs === undefined) {
      rebuildMainCacheTrack(instance);
    }
    const totals = instance.usageTotals;
    const denom = totals.input + totals.cache;
    const overallHitRate = denom > 0 ? totals.cache / denom : null;
    const last = instance.mainLastEntry;
    let lastTurnColdMiss = false;
    if (last) {
      const prev = instance.mainPrevEntry;
      const currModelKey = last.modelId !== null && last.modelId !== undefined
        ? String(last.modelId) : resolveEntryModelLabel(instance, last);
      const prevModelKey = prev
        ? (prev.modelId !== null && prev.modelId !== undefined ? String(prev.modelId) : resolveEntryModelLabel(instance, prev))
        : null;
      const prevRef = prev
        ? {input:prev.input ?? 0, cache:prev.cache ?? 0, contextUsed:prev.contextUsed ?? null, modelKey:prevModelKey, finishedAtMs:prev.finishedAtMs ?? null}
        : null;
      lastTurnColdMiss = classifyColdMiss(
        last.input ?? 0, last.cache ?? 0, last.contextUsed ?? null,
        last.kind ?? 'chat', last.finishedAtMs ?? null, currModelKey, prevRef,
      ).coldMiss;
    }
    return {
      lastFinishedAtMs:instance.mainLastFinishedAtMs,
      ttlWindowMs:CACHE_TTL_WINDOW_MS,
      lastTurnColdMiss,
      overallHitRate,
    };
  }
  function detailsVersionKey(instance) {
    let key = `${instance.cacheId ?? instance.state?.id ?? ''}|${instance.usageRevision}|${instance.models?.size ?? 0}|${instance.subagents.size}`;
    if (instance.subagents.size) {
      for (const [childId, child] of instance.subagents) {
        key += `,${childId}:${child.usageRevision}:${subagentName(instance, childId)}`;
      }
    }
    return key;
  }
  function buildDetails(instance) {
    detailsBuildCount++;
    const detailsKey = detailsVersionKey(instance);
    if (instance.lastDetailsKey === detailsKey && instance.lastDetails) return instance.lastDetails;

    const turns = [];
    const requests = [];
    const groupMap = new Map();
    const subagentRows = [];
    let cacheRead = 0, uncachedInput = 0, cacheWrite = 0, coldMissCount = 0;
    let mainLastFinishedAtMs = null;

    function processStream(entries, source, streamKey, agentName, subagentId = null) {
      const sorted = [...entries].sort((a, b) => a[0] - b[0]);
      let prev = null;
      let subCalls = 0, subInput = 0, subCache = 0, subOutput = 0, subThinking = 0, subTpsSum = 0, subTpsCount = 0;

      for (const [index, entry] of sorted) {
        const input = entry.input ?? 0;
        const cache = entry.cache ?? 0;
        const cw = entry.cacheWrite ?? 0;
        const output = entry.output ?? 0;
        const thinking = entry.thinking ?? 0;
        const totalIn = input + cache;
        const hitRate = totalIn > 0 ? cache / totalIn : null;
        const modelLabel = resolveEntryModelLabel(instance, entry);
        const currModelKey = entry.modelId !== null && entry.modelId !== undefined ? String(entry.modelId) : modelLabel;
        const kind = entry.kind ?? (source === 'background' ? 'background' : 'chat');
        const finishedAtMs = entry.finishedAtMs ?? null;

        const {coldMiss, missReason} = classifyColdMiss(input, cache, entry.contextUsed ?? null, kind, finishedAtMs, currModelKey, prev);
        prev = {input, cache, contextUsed:entry.contextUsed ?? null, modelKey:currModelKey, finishedAtMs};

        if (source === 'main') {
          cacheRead += cache;
          uncachedInput += input;
          cacheWrite += cw;
          if (coldMiss) coldMissCount++;
          if (finishedAtMs > 0 && (mainLastFinishedAtMs === null || finishedAtMs > mainLastFinishedAtMs)) mainLastFinishedAtMs = finishedAtMs;
          turns.push({
            index, source, modelLabel, hitRate, input, cache, output, thinking,
            contextUsed:entry.contextUsed ?? null, coldMiss, missReason, finishedAtMs,
            _seq:entry.seq ?? index,
          });
        }

        requests.push({
          id:`${streamKey}:${index}`, index, source, agentName, kind, modelLabel,
          ttftMs:entry.ttftMs ?? null, streamingMs:entry.streamingMs ?? null, tps:entry.tps ?? null,
          input, cache, cacheWrite:cw, output, thinking, hitRate,
          retries:entry.retries ?? 0, coldMiss, missReason,
          contextUsed:entry.contextUsed ?? null, finishedAtMs,
          tools:entry.tools?.length ? [...entry.tools] : [],
          _seq:entry.seq ?? index, _stream:streamKey,
        });

        const groupKey = `${source}\0${modelLabel}`;
        let group = groupMap.get(groupKey);
        if (!group) {
          group = {source, modelLabel, calls:0, agents:new Set(), input:0, cache:0, cacheWrite:0, output:0, thinking:0,
            ttftSum:0, ttftCount:0, tpsSum:0, tpsCount:0, retries:0};
          groupMap.set(groupKey, group);
        }
        group.calls++;
        group.agents.add(subagentId ?? source);
        group.input += input;
        group.cache += cache;
        group.cacheWrite += cw;
        group.output += output;
        group.thinking += thinking;
        group.retries += entry.retries ?? 0;
        if (entry.ttftMs !== null && entry.ttftMs !== undefined) { group.ttftSum += entry.ttftMs; group.ttftCount++; }
        if (entry.tps !== null && entry.tps !== undefined) { group.tpsSum += entry.tps; group.tpsCount++; }

        if (subagentId !== null && source === 'subagent') {
          subCalls++; subInput += input; subCache += cache; subOutput += output; subThinking += thinking;
          if (entry.tps !== null && entry.tps !== undefined) { subTpsSum += entry.tps; subTpsCount++; }
        }
      }

      if (subagentId !== null && source === 'subagent') {
        const subIn = subInput + subCache;
        subagentRows.push({
          id:subagentId, name:agentName, calls:subCalls, input:subInput, cache:subCache,
          hitRate:subIn > 0 ? subCache / subIn : null,
          output:subOutput, thinking:subThinking,
          avgTps:subTpsCount ? subTpsSum / subTpsCount : null,
        });
      }
    }

    const mainChatEntries = [], mainBgEntries = [];
    for (const pair of instance.usageHistory) {
      if (pair[1].isChatModel === false) mainBgEntries.push(pair);
      else mainChatEntries.push(pair);
    }
    processStream(mainChatEntries, 'main', `main:${instance.state?.id ?? ''}`, '主智能体');
    if (mainBgEntries.length) processStream(mainBgEntries, 'background', `bg:${instance.state?.id ?? ''}`, '后台任务');
    for (const [childId, child] of instance.subagents) {
      const subChatEntries = [], subBgEntries = [];
      for (const pair of child.usageHistory) {
        if (pair[1].isChatModel === false) subBgEntries.push(pair);
        else subChatEntries.push(pair);
      }
      const name = subagentName(instance, childId);
      processStream(subChatEntries, 'subagent', `sub:${childId}`, name, childId);
      if (subBgEntries.length) processStream(subBgEntries, 'background', `subbg:${childId}`, name, childId);
    }

    turns.sort((a, b) => {
      if (a.finishedAtMs > 0 && b.finishedAtMs > 0 && a.finishedAtMs !== b.finishedAtMs) return a.finishedAtMs - b.finishedAtMs;
      return a.index !== b.index ? a.index - b.index : a._seq - b._seq;
    });
    const cleanTurns = turns.map(({_seq, ...rest}) => rest);
    const lastTurn = cleanTurns.at(-1) ?? null;
    const totalCacheDenom = cacheRead + uncachedInput;
    const cacheDiagnostics = {
      cacheRead, uncachedInput, cacheWrite, savedTokens:cacheRead,
      overallHitRate:totalCacheDenom > 0 ? cacheRead / totalCacheDenom : null,
      lastFinishedAtMs:mainLastFinishedAtMs,
      ttlWindowMs:CACHE_TTL_WINDOW_MS,
      coldMissCount,
      lastTurnColdMiss:Boolean(lastTurn?.coldMiss),
      lastTurnHitRate:lastTurn?.hitRate ?? null,
      turns:cleanTurns,
    };

    const sourceOrder = {main:0, subagent:1, background:2};
    const groups = [...groupMap.values()]
      .sort((a, b) => (sourceOrder[a.source] - sourceOrder[b.source]) || (b.calls - a.calls) || a.modelLabel.localeCompare(b.modelLabel))
      .map(g => {
        const denom = g.input + g.cache;
        return {
          source:g.source, modelLabel:g.modelLabel, calls:g.calls, agentCount:g.agents.size,
          input:g.input, cache:g.cache, cacheWrite:g.cacheWrite,
          hitRate:denom > 0 ? g.cache / denom : null,
          output:g.output, thinking:g.thinking,
          avgTtftMs:g.ttftCount ? g.ttftSum / g.ttftCount : null,
          avgTps:g.tpsCount ? g.tpsSum / g.tpsCount : null,
          retries:g.retries,
        };
      });
    const modelBreakdown = {groups, subagents:subagentRows};

    requests.sort((a, b) => {
      if (a.finishedAtMs > 0 && b.finishedAtMs > 0 && a.finishedAtMs !== b.finishedAtMs) return b.finishedAtMs - a.finishedAtMs;
      if (a._stream === b._stream && a.index !== b.index) return b.index - a.index;
      return b._seq - a._seq;
    });
    const cleanRequests = requests.slice(0, MAX_REQUEST_HISTORY).map(({_seq, _stream, ...rest}) => rest);

    const details = {cacheDiagnostics, modelBreakdown, requests:cleanRequests};
    instance.lastDetailsKey = detailsKey;
    instance.lastDetails = details;
    return details;
  }
  function render(instance) {
    if (instance.disposed) return;
    const state = instance.state, record = instance.record;
    const modelId = record?.model ?? selectedModel(instance);
    const model = instance.models?.get(String(modelId));
    const capacity = record?.customCapacity ?? model?.capacity ?? null;
    const config = instance.config;
    const maxContext = record?.maxContext ?? positive(instance.anchor.getAttribute('data-context-window'));
    const output = config?.output ?? null;
    // Native ClampCheckpointConfigForModelInfo clamps checkpoint.maxTokenLimit
    // to model capacity minus the planner output limit. The converter then uses
    // the smaller model/checkpoint budget; tokenThreshold and overhead are not
    // subtracted from that budget. Respect the actual request window as well.
    // Returned metadata is the budget of that actual call, including a saved
    // checkpoint override. Future settings must never rewrite this history.
    let compaction = config?.enabled ? record?.maxContext ?? config.limit : null;
    if (compaction !== null) {
      if (capacity !== null) compaction = Math.min(compaction, Math.max(0, capacity - (output ?? 0)));
      if (maxContext !== null) compaction = Math.min(compaction, maxContext);
    }
    let used = record?.usage ?? null;
    if (record && state?.usage && record.steps.includes(state.usage.step) &&
        (state.usage.model === undefined || String(state.usage.model) === String(modelId))) used = state.usage.total;
    const estimated = used === null && record?.estimated !== null && record?.estimated !== undefined;
    if (estimated) used = record.estimated;
    const current = record && state && record.generation === state.generation;
    const snapshotLabel = record
      ? `${current ? '本次调用' : '上次调用'} · ${estimated ? '后端估算' : '模型统计'}${state?.idle === false ? ' · 运行中' : ''}`
      : state?.generation ? (instance.lastError ? '读取失败，可随下次调用重试' : '等待本次调用数据') : '尚未开始调用';
    const label = record?.label || model?.label || record?.responseLabel || (String(modelId) === String(selectedModel(instance)) ? instance.selected?.label : null);
    const dKey = detailsVersionKey(instance);
    if (instance.lastDetailsVersionKey !== dKey) {
      instance.lastDetailsVersionKey = dKey;
      instance.detailsRevision = (instance.detailsRevision ?? 0) + 1;
    }
    const detailsRevision = instance.detailsRevision;
    const cacheSummary = computeCacheSummary(instance);
    let lazyDetails = null;
    const getDetails = () => lazyDetails ?? (lazyDetails = buildDetails(instance));
    const conversationId = state?.id && state.id !== '_new' ? state.id : null;
    const snapshot = {conversationId, used, maxContext, modelCapacity:capacity, compactionReference:compaction,
      outputReserve:output, estimatedTokens:record?.estimated ?? null,
      compactionBasisLabel:config?.modelCount === true ? '模型统计用量' : config?.modelCount === false ? '后端估算' : null,
      snapshotLabel, modelLabel:label ?? null,
      selectedLabel:instance.selected?.label ?? null, contextSetting:contextSetting(instance),
      metrics:conversationMetrics(instance), subagentMetrics:subagentMetrics(instance),
      cacheSummary, detailsRevision,
      ...quotaValues(instance,label)};
    Object.defineProperties(snapshot, {
      getDetails: {value:getDetails, enumerable:false, configurable:true},
      cacheDiagnostics: {enumerable:true, configurable:true, get() { return getDetails().cacheDiagnostics; }},
      modelBreakdown: {enumerable:true, configurable:true, get() { return getDetails().modelBreakdown; }},
      requests: {enumerable:true, configurable:true, get() { return getDetails().requests; }},
    });
    maybeCacheHistory(instance);
    for (const child of instance.subagents.values()) maybeCacheHistory(child);
    instance.snapshot = snapshot;
    viewUpdate(instance, snapshot);
  }
  function viewUpdate(instance, snapshot) { instance.view.update(snapshot); }
  function requestConfig(instance, planner, epoch) {
    if (!instance.client || !planner) return;
    const key = configKey(planner);
    if (instance.config?.key === key || instance.configPending === key) return;
    const attempt = `${key}:${instance.state?.generation ?? 0}`;
    if (instance.configAttempted === attempt) return;
    instance.configAttempted = attempt; instance.config = null;
    instance.configPending = key;
    resolvedConfig(instance.client, planner).then(config => {
      if (!valid(instance, epoch) || instance.configPending !== key) return;
      instance.configPending = null; instance.config = config; render(instance);
    }).catch(() => {
      if (valid(instance, epoch) && instance.configPending === key) { instance.configPending = null; instance.lastError = 'config'; render(instance); }
    });
  }
  function acceptHistoryRecord(history, generator, generation, modelsMap = null) {
    const metrics = modelMetrics(generator, history, modelsMap);
    if (!metrics) return null;
    if (metrics.parts || !metrics.isChatModel || history.usageHistory.has(generation - 1)) {
      storeUsage(history, generation - 1, metricsPayload(metrics));
    }
    if (!metrics.isChatModel) return null;
    const meta = generator.metadata.value;
    history.record = {generation, model:meta.model, steps:Array.from(generator.stepIndices ?? [])};
    captureUsage(history, history.state);
    return meta;
  }
  function acceptRecord(instance, generator, generation, epoch) {
    const meta = acceptHistoryRecord(instance, generator, generation, instance.models);
    if (!meta) return false;
    const context = meta.chatStartMetadata?.contextWindowMetadata;
    Object.assign(instance.record, {label:meta.modelDisplayName || null, responseLabel:meta.responseModel || null,
      usage:usageFrom(meta), estimated:count(context?.estimatedTokensUsed),
      maxContext:positive(context?.maxContextTokens), planner:generator.plannerConfig, customCapacity:positive(generator.plannerConfig?.customModelInfoOverride?.maxTokens)});
    requestConfig(instance, generator.plannerConfig, epoch);
    instance.lastError = null;
    return true;
  }
  function drainSubagentQueue(instance) {
    if (stopped || instance.disposed) return;
    while (instance.activeSubagentSlots.size < MAX_SUBAGENT_INFLIGHT && instance.subagentQueue.length) {
      const nextChild = instance.subagentQueue.shift();
      instance.subagentQueued.delete(nextChild);
      if (nextChild.disposed || nextChild.inFlight || !nextChild.wanted || nextChild.requestedKeys.has(nextChild.wanted.key)) continue;
      void requestLatest(instance, nextChild);
    }
  }
  async function requestLatest(instance, history = instance) {
    if (history.inFlight || !history.wanted || history.requestedKeys.has(history.wanted.key) || !instance.client ||
        typeof instance.client.getCascadeTrajectoryGeneratorMetadata !== 'function') return;
    const isSubagent = history !== instance;
    if (isSubagent && instance.activeSubagentSlots.size >= MAX_SUBAGENT_INFLIGHT) {
      if (!instance.subagentQueued.has(history)) {
        instance.subagentQueued.add(history);
        instance.subagentQueue.push(history);
      }
      return;
    }
    history.inFlight = true;
    const slotToken = isSubagent ? Symbol('subagent-slot') : null;
    if (slotToken) instance.activeSubagentSlots.add(slotToken);
    const epoch = instance.epoch, revision = history.revision, wanted = history.wanted;
    const current = () => valid(instance, epoch) && !history.disposed && history.revision === revision && history.state?.id === wanted.id;
    history.requested = wanted.key; history.requestedKeys.add(wanted.key);
    try {
      // The previously read tail can still have been generating at that snapshot.
      let offset = Math.max(0, Math.min(history.historyNext - 1, wanted.generation - 1));
      do {
        const response = await instance.client.getCascadeTrajectoryGeneratorMetadata({cascadeId:wanted.id,
          generatorMetadataOffset:offset, includeMessages:false});
        if (!current()) return;
        const records = response?.generatorMetadata ?? [];
        if (!records.length) break;
        for (let i = 0; i < records.length; i++) {
          const metrics = modelMetrics(records[i], history, instance.models);
          if (metrics && (metrics.parts || !metrics.isChatModel || history.usageHistory.has(offset + i))) {
            storeUsage(history, offset + i, metricsPayload(metrics));
          }
        }
        if (offset <= history.historyNext) history.historyNext = Math.max(history.historyNext, offset + records.length);
        for (let i = records.length - 1; i >= 0; i--) {
          if (offset + i >= (history.state?.generation ?? 0)) continue;
          const accepted = history === instance ? acceptRecord(instance, records[i], offset + i + 1, epoch)
            : acceptHistoryRecord(history, records[i], offset + i + 1, instance.models);
          if (accepted) break;
        }
        maybeCacheHistory(history);
        offset += records.length;
      } while (offset < wanted.generation);
      if (history.historyNext >= wanted.generation) history.historyReady = true;
      if (offset >= wanted.generation) history.completedRequest = wanted.key;
      if (current()) {
        captureUsage(history, history.state);
        render(instance);
      }
    } catch {
      if (current()) { if (history === instance) instance.lastError = 'metadata'; render(instance); }
    } finally {
      const releasedSlot = slotToken ? instance.activeSubagentSlots.delete(slotToken) : false;
      if (current()) {
        history.inFlight = false;
        if (history.wanted && !history.requestedKeys.has(history.wanted.key)) requestLatest(instance, history);
        else if (isSubagent) settleSubagent(instance, history);
      } else {
        history.inFlight = false;
      }
      if (releasedSlot) drainSubagentQueue(instance);
    }
  }
  function updateHistory(instance, history, next) {
    if (history.state?.id && next.id !== history.state.id) resetHistory(history);
    restoreHistory(instance,history,next);
    const inMemory = next.generator;
    if (history.record?.generation === next.generation && inMemory?.stepIndices?.length) {
      history.record.steps = Array.from(inMemory.stepIndices);
    }
    captureUsage(history, next);
    history.state = next;
    if (inMemory?.metadata?.case === 'chatModel') {
      if (history === instance) acceptRecord(instance, inMemory, next.generation, instance.epoch);
      else acceptHistoryRecord(history, inMemory, next.generation, instance.models);
    } else if (inMemory?.metadata?.value && next.generation > 0) {
      acceptHistoryRecord(history, inMemory, next.generation, instance.models);
    }
    if (next.id && next.id !== '_new' && next.generation > 0) {
      const hasCurrentUsage = next.usage && inMemory?.stepIndices?.includes(next.usage.step);
      const base = `${next.id}:${next.generation}`;
      if (history.requestBase !== base) { history.requestBase = base; history.requestedKeys.clear(); }
      const usageAvailable = history.record?.generation !== next.generation && hasCurrentUsage && history.requestedKeys.has(`${base}:start`);
      const phase = next.idle || (hasCurrentUsage && next.usage.finished) ? 'complete' : usageAvailable ? 'usage' : 'start';
      const key = `${base}:${phase}`;
      history.wanted = {id:next.id, generation:next.generation, key};
      if (!history.requestedKeys.has(key)) requestLatest(instance, history);
    } else history.wanted = null;
  }
  function clearThrottle(instance) {
    if (instance.throttleTimer !== null) {
      appWindow?.clearTimeout?.(instance.throttleTimer);
      instance.throttleTimer = null;
    }
    if (instance.throttleRaf !== null) {
      appWindow?.cancelAnimationFrame?.(instance.throttleRaf);
      instance.throttleRaf = null;
    }
  }
  function shouldThrottleUpdate(instance) {
    if (typeof appWindow?.requestAnimationFrame !== 'function' || typeof appWindow?.setTimeout !== 'function') return false;
    const prevState = instance.state;
    if (!prevState || prevState.idle !== false) return false;
    let raw = null;
    try { raw = instance.provider?.getState?.(); } catch { return false; }
    if (!raw || raw.fullyIdle === true) return false;
    if (raw.conversationId !== prevState.id) return false;
    const viewId = instance.anchor.closest?.('[data-cascade-id]')?.getAttribute?.('data-cascade-id');
    if (viewId && viewId !== prevState.id) return false;
    return true;
  }
  function update(instance) {
    if (instance.disposed || stopped) return;
    clearThrottle(instance);
    instance.lastUpdateAt = Date.now();
    let state;
    try { state = instance.provider?.getState?.(); } catch { instance.lastError = 'state'; }
    const next = scalarState(state);
    const viewId = instance.anchor.closest('[data-cascade-id]')?.getAttribute('data-cascade-id');
    if (viewId && next.id !== viewId) {
      releaseSubagents(instance); instance.config = null;
      updateHistory(instance,instance,{id:viewId,trajectoryId:null,generation:0,hasTrajectory:false});
      render(instance); return;
    }
    if (instance.state?.id && next.id !== instance.state.id) {
      // A reused native provider must not carry the previous conversation's data.
      releaseSubagents(instance); instance.config = null;
    }
    updateHistory(instance, instance, next);
    syncSubagents(instance);
    const quotaEvent = `${next.id}:${next.generation}:${next.idle}`;
    if (instance.quotaEvent !== quotaEvent) {
      const finished = next.idle && instance.quotaIdle === false;
      instance.quotaEvent = quotaEvent; instance.quotaIdle = next.idle; instance.quotaHub?.refresh(finished);
    }
    const epoch = instance.epoch;
    const inMemory = next.generator;
    const planner = instance.record?.planner ?? inMemory?.plannerConfig ?? (instance.selected ? {planModel:selectedModel(instance)} : null);
    requestConfig(instance, planner, epoch);
    render(instance);
  }
  function queueUpdate(instance) {
    if (stopped || instance.disposed) return;
    if (shouldThrottleUpdate(instance)) {
      if (instance.queued || instance.throttleTimer !== null || instance.throttleRaf !== null) return;
      const elapsed = Date.now() - instance.lastUpdateAt;
      if (elapsed < STREAM_THROTTLE_MS) {
        const delay = Math.max(0, STREAM_THROTTLE_MS - elapsed);
        instance.throttleTimer = appWindow.setTimeout(() => {
          instance.throttleTimer = null;
          if (instance.disposed || stopped) return;
          instance.throttleRaf = appWindow.requestAnimationFrame(() => {
            instance.throttleRaf = null;
            if (!instance.disposed && !stopped) update(instance);
          });
        }, delay);
        return;
      }
    } else {
      clearThrottle(instance);
    }
    if (instance.queued) return;
    instance.queued = true;
    queueMicrotask(() => { instance.queued = false; if (!instance.disposed && !stopped) update(instance); });
  }
  function rebind(instance) {
    if (stopped || instance.disposed || !instance.anchor.isConnected) return;
    placeView(instance);
    const next = bindings(instance.anchor);
    const changed = next.provider !== instance.provider || next.client !== instance.client ||
      next.summaryStore !== instance.summaryStore || next.agentRegistry !== instance.agentRegistry;
    const previousModel = selectedModel(instance);
    instance.selected = next.selected;
    if (changed) {
      disposeSubscription(instance.subscription);
      disposeSubscription(instance.summarySubscription);
      releaseSubagents(instance);
      releaseContextClient(instance);
      instance.subscription = instance.summarySubscription = null;
      instance.epoch++;
      instance.provider = next.provider; instance.client = next.client;
      instance.summaryStore = next.summaryStore; instance.agentRegistry = next.agentRegistry;
      instance.lastSummariesMap = null; instance.lastByParent = null; instance.lastSummariesId = null;
      bindTitleClient(next.client, next.summaryStore);
      bindContextClient(instance, next.client);
      resetHistory(instance); instance.config = null;
      instance.configPending = null; instance.configAttempted = null; instance.models = null; instance.catalogSelection = null;
      if (typeof next.provider?.onDidChange === 'function') instance.subscription = next.provider.onDidChange(() => queueUpdate(instance));
      if (next.summaryStore) instance.summarySubscription = next.summaryStore.subscribe(() => {
        if (summaryAffectsInstance(instance)) queueUpdate(instance);
      });
    }
    requestModels(instance);
    bindQuota(instance,next.quotaService);
    if (previousModel !== selectedModel(instance)) instance.quotaHub?.refresh(true);
    update(instance);
  }
  function disposeInstance(instance) {
    if (instance.disposed) return;
    instance.disposed = true; instance.epoch++;
    clearThrottle(instance);
    disposeSubscription(instance.subscription);
    disposeSubscription(instance.summarySubscription);
    releaseSubagents(instance);
    releaseContextClient(instance);
    releaseQuota(instance);
    releaseLayout(instance);
    instance.view.dispose(); instances.delete(instance.anchor);
  }
  if (runtimeOptions?.deferNativeScan !== true) setFallbackTitles(runtimeOptions?.fallbackTitles);
  return {
    bindNativeGlobals(snapshot) {
      return bindNativeGlobals(snapshot);
    },
    resetNativeGlobals() {
      if (titles) setFallbackTitles(false);
      nativeGlobalsBound = false;
      sideQuestionType = undefined;
      nativeQuotaReader = null;
      createCheckpoint = null;
      boundNativeSymbols = {functionKeys: [], objectKeys: []};
    },
    get selector() { return titles ? `${selector},${sidebarSelector}` : selector; },
    setFallbackTitles,
    titleStatus:() => titles?.status() ?? null,
    discover(element) {
      if (stopped) return;
      if (!element.matches(selector)) {
        if (titles) {
          const {client, summaryStore} = bindings(element);
          bindTitleClient(client, summaryStore);
        }
        return;
      }
      const existing = instances.get(element);
      if (existing) rebind(existing); else mount(element);
    },
    mutations(mutations) {
      if (stopped || !instances.size) return;
      let dirty = null;
      const total = instances.size;
      for (let i = 0; i < mutations.length; i++) {
        if (dirty && dirty.size === total) break;
        const mutation = mutations[i];
        const type = mutation.type;
        const raw = mutation.target;
        if (type === 'characterData') {
          const target = raw?.parentElement;
          if (!target || target.isConnected === false) continue;
          for (const instance of instances.values()) {
            if (dirty?.has(instance)) continue;
            if (instance.anchor === target || (typeof instance.anchor.contains === 'function' && instance.anchor.contains(target))) {
              if (!dirty) dirty = new Set();
              dirty.add(instance);
            }
          }
          continue;
        }
        const target = raw?.nodeType === 1 ? raw : raw?.parentElement;
        if (!target || target.isConnected === false) continue;
        if (type === 'attributes') {
          if (mutation.attributeName === 'data-cascade-id') {
            for (const instance of instances.values()) {
              if (dirty?.has(instance)) continue;
              if ((typeof target.contains === 'function' && target.contains(instance.anchor)) ||
                  instance.anchor === target || (typeof instance.anchor.contains === 'function' && instance.anchor.contains(target))) {
                if (!dirty) dirty = new Set();
                dirty.add(instance);
              }
            }
          } else {
            if (target.getAttribute?.('data-ch-keep') === 'true') continue;
            for (const instance of instances.values()) {
              if (dirty?.has(instance)) continue;
              if (instance.anchor === target || (typeof instance.anchor.contains === 'function' && instance.anchor.contains(target))) {
                if (!dirty) dirty = new Set();
                dirty.add(instance);
              }
            }
          }
          continue;
        }
        if (target.getAttribute?.('data-ch-keep') === 'true') continue;
        for (const instance of instances.values()) {
          if (dirty?.has(instance)) continue;
          if (instance.anchor === target || (typeof instance.anchor.contains === 'function' && instance.anchor.contains(target))) {
            if (!dirty) dirty = new Set();
            dirty.add(instance);
          }
        }
      }
      if (dirty) for (const instance of dirty) rebind(instance);
    },
    cleanup() { for (const instance of instances.values()) if (!instance.anchor.isConnected) disposeInstance(instance); },
    dispose() {
      stopped = true; disposeSubscription(storageSubscription); disposeSubscription(nativeSubscription);
      for (const instance of instances.values()) disposeInstance(instance);
      sharedLayoutStyle?.remove?.(); sharedLayoutStyle = null; layoutUsers = 0;
      titles?.dispose(); titles = null;
    },
    status() { return [...instances.values()].map(instance => ({bound:Boolean(instance.provider && instance.client), ...instance.snapshot})); },
    get detailsBuildCount() { return detailsBuildCount; },
    get size() { return instances.size; }
  };
});
