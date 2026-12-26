import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';
import { CliCompatibilityError } from './cli-compatibility.mjs';

const cli = 'google3/third_party/jetski/cli/';
const model = cli + 'model/model.';
const detail = model + 'SubagentDetailModel.';
const agents = model + 'AgentsModel.';
const selections = model + '(*AgentsModel).refreshSelections';
const concat = 'runtime.concatstring2';
const applyOnExit = 'Prepared switch to default agent (will apply on exit).';

function literals(name, entries, verifiedCalls = []) {
  return { name, optional:true, resolve:relocateStatusLiteralGroup,
    literals:entries, verifiedCalls };
}

function literal(name, text, pointer, length = pointer + 1, lengthOffset = 8, consumer) {
  return literals(name, [[0, lengthOffset, pointer, length, text]], consumer ? [consumer] : []);
}

function formats(name, values) {
  return { name, optional:true, formats:values };
}

function optional164(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (current.formats) {
        if (!metadata.functions.has(current.name)) return {...current, formats:undefined, literals:[]};
        return {...current, formats:[], optionalFormats:current.formats};
      }
      try {
        return current.layouts
          ? relocateStatusLiteralLayouts(buffer, metadata, current)
          : relocateStatusLiteralGroup(buffer, metadata, current);
      } catch (error) {
        if (error instanceof CliCompatibilityError) return {...current, literals:[], verifiedCalls:[], guards:[]};
        throw error;
      }
    },
  };
}

// 1.6.4 computes the prepared-switch messages directly inside AgentsModel.Update
// and passes the resulting string into Update.func4/func6 (now 176 bytes).
function agentsPreparedInUpdate(metadata) {
  const fn = metadata.functions.get(agents + 'Update.func4');
  return Boolean(fn && fn.size <= 192);
}
function legacyAgentsPrepared(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (agentsPreparedInUpdate(metadata)) return {...current, formats:undefined, literals:[], verifiedCalls:[], guards:[]};
      if (current.formats) return current;
      return current.layouts
        ? relocateStatusLiteralLayouts(buffer, metadata, current)
        : relocateStatusLiteralGroup(buffer, metadata, current);
    },
  };
}
function modernAgentsPrepared(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (!agentsPreparedInUpdate(metadata)) return {...current, formats:undefined, literals:[], verifiedCalls:[], guards:[]};
      if (current.formats) return current;
      return current.layouts
        ? relocateStatusLiteralLayouts(buffer, metadata, current)
        : relocateStatusLiteralGroup(buffer, metadata, current);
    },
  };
}

// Each expression is anchored to its display owner. Agent names, keybinding IDs,
// tool arguments and generated text never pass through these replacements.
export const cliSubagentLiteralProfiles = [
  {name:agents + 'View', optional:true, resolve:relocateStatusLiteralLayouts,
    literals:[[0,8,1,2,'(active: ']], layouts:[24,28].map(at => ({verifiedCalls:[[at,'runtime.concatstring3']]}))},
  formats(selections, ['%d running, %d done', '%d done']),
  literal(selections, 'Subagents', 5, 5, -8),
  {name:agents + 'Update.func3', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0,8,2,3,'Already using default agent.']], verifiedCalls:[[20, cli + 'store/store.(*Manager).addCommandOutputWith']]},
    {literals:[[0,8,7,8,'Already using default agent.']], verifiedCalls:[[84, cli + 'store/store.(*Manager).addCommandOutputWithOptions']]},
    {literals:[[0,8,6,7,'Already using default agent.']], verifiedCalls:[[68, cli + 'store/store.(*Manager).addCommandOutputWithOptions']]},
  ]},
  legacyAgentsPrepared(formats(agents + 'Update.func4', ['Prepared switch to default agent (will %s on exit).'])),
  legacyAgentsPrepared({name:agents + 'Update.func4', optional:true, layouts:[
    {literals:[[0,-4,0,1,applyOnExit],[16,12,0,1,applyOnExit]]},
    {literals:[[0,-4,0,1,applyOnExit]], guards:[[8,0xf9400442],[12,0xd503201f]]},
    {literals:[[0,-4,0,1,applyOnExit]], guards:[[8,0xf94004c6],[12,0x910323e7]]},
    {literals:[[0,-4,0,1,applyOnExit]], guards:[[8,0xf94004c6],[12,0xd503201f]], verifiedCalls:[[96, cli + 'store/store.(*Manager).addCommandOutputWithOptions']]},
  ]}),
  literal(agents + 'Update.func5', 'Already selected agent: ', 1, 2, 8, [12, concat]),
  legacyAgentsPrepared(literals(agents + 'Update.func6', [
    [0, 8, 1, 2, 'Prepared selection: '],
    [12, 20, 5, 6, ' (will apply on exit).'],
  ], [[24, 'runtime.concatstring3']])),
  legacyAgentsPrepared(formats(agents + 'Update.func6', ['Prepared selection: %s (will %s on exit).'])),
  ...['Update.func4', 'Update.func6'].flatMap(method => ['fork the current conversation', 'create a new conversation']
    .map(text => legacyAgentsPrepared({name:agents + method, optional:true,
      layouts:[3, 2].map(reg => ({literals:[[0,8,reg,reg + 1,text]]}))}))),
  modernAgentsPrepared(formats(agents + 'Update', [
    'Prepared switch to default agent (will %s on exit).',
    'Prepared selection: %s (will %s on exit).',
  ])),
  modernAgentsPrepared(literal(agents + 'Update', applyOnExit, 0, 2, 8)),
  modernAgentsPrepared(literals(agents + 'Update', [
    [0, 8, 1, 2, 'Prepared selection: '],
    [20, 28, 5, 6, ' (will apply on exit).'],
  ], [[32, 'runtime.concatstring3']])),
  ...[2, 3].flatMap(reg => ['fork the current conversation', 'create a new conversation']
    .map(text => modernAgentsPrepared(literal(agents + 'Update', text, reg)))),

  {name:detail + 'buildHeaderLines', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 8, 1, 2, 'main › ']], verifiedCalls:[[12, concat]]},
    {literals:[[0, -16, 1, 2, 'main › ']], verifiedCalls:[[8, concat]]},
  ]},
  literal(detail + 'buildHeaderLines', 'ID: ', 1, 2, 8, [12, concat]),
  formats(detail + 'buildHeaderLines', ['worked %s', '%d steps']),
  formats(detail + 'View', ['  (%d–%d of %d lines)']),
  formats(detail + 'buildContentLines', ['Trajectory — %s (%d steps)']),
  ...[
    ['Prompt', [4, 3].map(reg => [0, 8, reg, reg + 1])],
    ['(no prompt available)', [3, 4].map(reg => [0, 8, reg, reg + 1])],
    ['  (no subagent data)', [[0, 8, 3, 4]]],
    ['Tools', [[0, 8, 3, 5], [0, 8, 4, 5]]],
    ['No tools used yet', [[0, 8, 4, 5]]],
    ['No steps yet', [[0, 8, 3, 4], [0, 8, 3, 5]]],
    ['⚠ Error', [[0, 8, 4, 5]]],
  ].map(([text, variants]) => ({
    name:detail + 'buildContentLines', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:variants.map(([p, l, pr, lr]) => ({literals:[[p, l, pr, lr, text]]})),
  })),
  // 1.6.0 extracted the approval section and choices from buildContentLines into
  // buildContentLines.func1 and subagentApprovalChoicesForStep.
  ...[
    ['Tool', detail + 'buildContentLines.func1', [0, -4, 13, 14], [0, -4, 1, 2]],
    ['⚠ Approval Required', detail + 'buildContentLines.func1', [4, 2, 1].map(r => [0, 8, r, r + 1]), [[0, 8, 1, 2]]],
    ['Yes, approve', model + 'subagentApprovalChoicesForStep', [0, 8, 5, 7], [0, 8, 3, 4]],
    ['No, deny', model + 'subagentApprovalChoicesForStep', [[0, 8, 5, 7]], [[0, 8, 3, 4]]],
    ['Answer', model + 'subagentApprovalChoicesForStep', [0, 8, 5, 7], [0, 8, 3, 4]],
    ['Skip', model + 'subagentApprovalChoicesForStep', [0, 8, 5, 7], [0, 8, 3, 4]],
  ].map(([text, splitName, legacy, modern]) => ({
    name:detail + 'buildContentLines', optional:true,
    resolve(buffer, metadata, profile) {
      if (text === 'Tool' && metadata.functions.has(cli + 'render/render.ToolDisplayName')) {
        return {...profile, literals:[], verifiedCalls:[]};
      }
      const useSplit = metadata.functions.has(splitName);
      const specs = Array.isArray((useSplit ? modern : legacy)[0]) ? (useSplit ? modern : legacy) : [useSplit ? modern : legacy];
      const layouts = specs.flatMap(([p, l, pr, lr]) => text === 'No, deny' && useSplit
        ? [{literals:[[p, l, pr, lr, text]], occurrences:2}, {literals:[[p, l, pr, lr, text]], occurrences:1}]
        : [{literals:[[p, l, pr, lr, text]]}]);
      return relocateStatusLiteralLayouts(buffer, metadata, {
        ...profile, name:useSplit ? splitName : detail + 'buildContentLines',
        layouts,
      });
    },
  })),
  literal(model + 'subagentApprovalChoicesForStep', 'No, deny', 4, 4, -44),
  {...literal(model + 'subagentApprovalChoicesForStep', 'Yes, allow until Exit split or Stop', 3),
    resolve:(buffer, metadata, profile) => metadata.functions.has(cli + 'render/render.ToolDisplayName')
      ? relocateStatusLiteralGroup(buffer, metadata, profile) : {...profile, literals:[], verifiedCalls:[]}},
  {name:model + '(*ToolConfirmationModel).choices', optional:true,
    resolve:(buffer, metadata, profile) => metadata.functions.has(cli + 'render/render.ToolDisplayName')
      ? relocateStatusLiteralLayouts(buffer, metadata, {
        ...profile, layouts:[
          {literals:[[0, 8, 3, 4, 'Yes, allow until Exit split or Stop'], [20, 32, 4, 3, 'No, deny']]},
          {literals:[[0, 8, 3, 4, 'Yes, allow until Exit split or Stop']]},
        ],
      }) : {...profile, literals:[], verifiedCalls:[]}},
  ...[
    literal(model + 'subagentApprovalChoicesForStep', 'Yes, allow for this task', 2, 1, -4),
    {...literal(model + 'subagentApprovalChoicesForStep', 'Yes, allow once', 2, 1, -4), occurrences:2},
    literal(model + 'subagentApprovalChoicesForStep', 'Yes, allow for this conversation', 5, 5, -68),
    ...['Allow', 'Deny', 'Dismiss', "I'll enter it", 'No, decline'].map(text =>
      literal(model + 'subagentApprovalChoicesForStep', text, 3)),
    formats(model + 'subagentApprovalCardHint', ['%s/%s navigate · %s select · %s confirm · %s deny']),
    literal(detail + 'Update', 'Take a moment to review, then try again.', 2, 1, -4),
    literal(detail + 'Update', "This action can't be allowed.", 2, 1, -4),
    {...literal(detail + 'Update', 'Already answered — nothing was performed.', 2, 1, -4), occurrences:2},
    literal(detail + 'handleApproval', 'Take a moment to review, then try again.', 2),
    ...['(*ConversationModel).update', '(*ConversationModel).handleSkippedMsg'].flatMap(method => [
      literal(model + method, 'Take a moment to review, then try again.', 4, 2, -4),
      literal(model + method, "This action can't be allowed.", 4, 2, -4),
      {...literal(model + method, 'Already answered — nothing was performed.', 4, 2, -4), occurrences:2},
    ]),
    literal(model + '(*ConversationModel).cancelRunningComputerSubagentsCmd.func1', 'Stopped computer subagent',
      1, 2, 8, [20, cli + 'store/store.(*Manager).SetStatusFlash']),
  ].map(optional164),
  {name:detail + 'renderHints', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 8, 4, 5, 'navigate']]},
    {literals:[[0, 8, 2, 3, 'navigate']]},
  ]},
  {name:detail + 'renderHints', optional:true, resolve:(buffer, metadata, profile) => {
    try { return relocateStatusLiteralGroup(buffer, metadata, profile); }
    catch (error) {
      if (error instanceof CliCompatibilityError && metadata.functions.has(detail + 'buildContentLines.func1')) {
        throw error;
      }
      if (error instanceof CliCompatibilityError) return {...profile, literals:[], verifiedCalls:[]};
      throw error;
    }
  }, literals:[[0, -56, 5, 4, 'navigate']]},
  {name:detail + 'renderHints', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, -60, 2, 4, 'select']]},
    {literals:[[0, -60, 2, 3, 'select']]},
  ]},
  {name:detail + 'renderHints', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, -48, 2, 4, 'confirm']]},
    {literals:[[0, -44, 6, 6, 'confirm']]},
  ]},
  {name:detail + 'renderHints', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, -44, 6, 6, 'cancel']]},
    {literals:[[0, -56, 6, 6, 'cancel']]},
  ]},
  {name:detail + 'renderHints', optional:true, resolve:(buffer, metadata, profile) => {
    try { return relocateStatusLiteralGroup(buffer, metadata, profile); }
    catch (error) {
      if (error instanceof CliCompatibilityError && metadata.functions.has(detail + 'buildContentLines.func1')) {
        throw error;
      }
      if (error instanceof CliCompatibilityError) return {...profile, literals:[], verifiedCalls:[]};
      throw error;
    }
  }, literals:[[0, -56, 7, 7, 'cancel']]},
  formats(detail + 'handleApproval.func1', ['Tool confirmation failed: %v']),
  {name:model + 'StatusLineModel.renderRight', optional:true,
    resolve:(buffer, metadata, profile) => {
      try {
        return relocateStatusLiteralGroup(buffer, metadata, {
          ...profile, formats:undefined,
          literals:[
            [0, -4, 20, 19, '1 subagent'],
            [0x2c, 0x34, 0, 1, '%d subagents', 0x44],
          ],
        });
      } catch (error) {
        if (error instanceof CliCompatibilityError) return profile;
        throw error;
      }
    },
    formats:['%d subagent(s)']},
];

// The header uses the status enum to choose a color and a duration first. Only
// translate the final status argument to concatstring3, in X5/X6.
export function collectCliSubagentStatusDisplayStrings(buffer, dictionary, metadata) {
  const name = detail + 'buildHeaderLines';
  const consumer = 'runtime.concatstring3';
  const fn = metadata.functions.get(name), target = metadata.functions.get(consumer);
  const plan = {imageBase:metadata.imageBase, matchContent:true, entries:[], sites:[], missing:[]};
  if (!fn && !metadata.ambiguousFunctions?.has(name)) return plan;
  if (!fn || !target || metadata.ambiguousFunctions?.has(name) || metadata.ambiguousFunctions?.has(consumer)) {
    throw new CliCompatibilityError('CLI 子智能体详情状态入口已变化');
  }
  const word = offset => buffer.readUInt32LE(fn.fileOffset + offset);
  const isStackLoad = (offset, register) => ((word(offset) & 0xffc003ff) >>> 0) === ((0xf94003e0 | register) >>> 0);
  for (let offset = 4; offset + 16 <= fn.size; offset += 4) {
    const call = word(offset + 12);
    if (call >>> 26 !== 0x25 || fn.rva + offset + 12 + (call << 6 >> 4) !== target.rva ||
        !isStackLoad(offset - 4, 5) || !isStackLoad(offset, 6) || word(offset + 4) !== 0xaa0003e1 ||
        word(offset + 8) !== 0xaa1f03e0) continue;
    const fileOffset = fn.fileOffset + offset;
    plan.sites.push({functionName:name, rva:fn.rva + offset, fileOffset, word:word(offset),
      pointerRegister:5, lengthRegister:6, replayFirst:true, contextFileOffset:fileOffset - 4,
      originalContext:Buffer.from(buffer.subarray(fileOffset - 4, fileOffset + 16))});
  }
  if (plan.sites.length !== 1) throw new CliCompatibilityError('CLI 子智能体详情状态入口已变化');
  const strings = dictionary.strings ?? dictionary;
  for (const original of ['running', 'done', 'idle', 'error', 'killed']) {
    const translated = strings['cli-subagent-status:' + original] ?? strings['cli-ui:' + original];
    if (!translated) plan.missing.push({functionName:name, original});
    else if (translated !== original) plan.entries.push({original, translated, sourceLength:Buffer.byteLength(original)});
  }
  return plan;
}
