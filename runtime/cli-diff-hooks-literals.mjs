import { CliCompatibilityError } from './cli-compatibility.mjs';
import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';

const model = 'google3/third_party/jetski/cli/model/model.';
const diff = model + '(*DiffModel).';
const hooks = model + 'HooksModel.';
const foldLabel = model + 'foldLabel';
const style = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';
const concat = n => 'runtime.concatstring' + n;
const format = (text, offset = 28) => [0, 8, 0, 1, text, offset];
const str = (text, register, length = register + 1, distance = 8) => [0, distance, register, length, text];

function expression(name, literals, verifiedCalls = []) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup, literals, verifiedCalls};
}
function formats(name, ...texts) {
  return texts.map(text => expression(name, [typeof text === 'string' ? format(text) : format(...text)]));
}
function labels(name, ...fields) {
  return fields.map(field => expression(name, [str(...field)]));
}
function rendered(name, text, register, offset, ...variants) {
  if (!variants.length) return expression(name, [str(text, register)], [[offset, style]]);
  const layouts = [[register, offset], ...variants].map(([reg, call]) => ({
    literals:[str(text, reg)], verifiedCalls:[[call, style]],
  }));
  return {name, optional:true, resolve:relocateStatusLiteralLayouts, layouts};
}
function argument(name, text, register, offset, consumer, length = register + 1, distance = 8) {
  return expression(name, [str(text, register, length, distance)], [[offset, consumer]]);
}
function argumentLayouts(name, text, consumer, layouts) {
  return {name, optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:layouts.map(([register, offset, length = register + 1, distance = 8]) => ({
      literals:[str(text, register, length, distance)], verifiedCalls:[[offset, consumer]],
    }))};
}
function formatLayouts(name, text, ...offsets) {
  return {name, optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:offsets.map(offset => ({literals:[format(text, offset)]}))};
}

// The native formatter appends "s" only when the count exceeds one. Keep that
// choice in the display expression: “钩子：1” / “钩子：2 个”.
function hookCount(name) {
  const layout = (offset, call, sprintf = 28) => ({
    literals:[format('  %d hook', sprintf),[offset,offset + 8,3,4,'s',undefined,'cli-hook-count:']],
    verifiedCalls:[[call,concat(2)]],
  });
  return {name, optional:true, resolve:relocateStatusLiteralLayouts, layouts:[layout(52,72),layout(48,68),layout(44,64,24)]};
}

export const cliDiffHooksLiteralProfiles = [
  {name:model + 'diffHeader', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0,-4,2,1,'Diff',undefined,'cli-panel:'], [64,72,1,2,'Diff',undefined,'cli-panel:']],
      verifiedCalls:[[76,concat(4)]]},
    {literals:[[0,-4,3,2,'Diff',undefined,'cli-panel:'], [24,56,1,2,'Diff',undefined,'cli-panel:']],
      verifiedCalls:[[68,concat(4)]]},
  ]},
  // The legend stores each status enum beside its caption and length.
  // The underlying changelist status and commit parser use separate data.
  {name:model + 'commitTreePalette.legend', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[
      [0,20,7,6,'LGTM',undefined,'cli-panel:'], [40,48,6,7,'pending',undefined,'cli-panel:'],
      [68,88,7,6,'submitted',undefined,'cli-panel:'], [104,112,6,7,'not mailed',undefined,'cli-panel:'],
    ]},
    {literals:[
      [0,16,7,6,'LGTM',undefined,'cli-panel:'], [32,40,6,7,'pending',undefined,'cli-panel:'],
      [56,72,7,6,'submitted',undefined,'cli-panel:'], [84,92,6,7,'not mailed',undefined,'cli-panel:'],
    ]},
  ]},
  expression(model + 'computeLineDiff', [[0,8,0,1,'@@ %d lines hidden @@',24,'cli-panel:']]),
  ...labels(diff + 'detailHints', ['discard edits', 3, 5], ['resume editing', 3],
    ['back', 3], ['next/prev diff', 4, 2, -4], ['search', 5], ['cycle file', 5],
    ['comment', 6, 6, -60], ['delete comment', 6], ['next conversation', 6, 6, -68],
    ['pick focused', 6], ['clear search', 4, 4, -48], ['back', 4, 4, -48]),
  ...formats(diff + 'detailHints', 'next/prev (%q)'),
  ...[['send and exit', [[5, 7], [6, 8]]], ['exit without sending', [[5, 6], [6, 7]]], ['cancel', [[5, 6], [6, 7]]]]
    .map(([text, pairs]) => ({
      name:diff + 'viewConfirm', optional:true, resolve:relocateStatusLiteralLayouts,
      layouts:pairs.map(([pr, lr]) => ({literals:[str(text, pr, lr)]})),
    })),
  ...formats(diff + 'viewBattleHeader', ['Best of %d │', 24]),
  ...labels(diff + 'appendBattleAndDismissHints', ['next conversation', 7, 6, -68],
    ['pick focused', 7], ['dismiss', 5, 5, -48]),
  formatLayouts(diff + 'viewFileList', '  %d file(s) changed', 28, 24),
  // 1.6.4 uses X9/X10 for both "dismiss" hints where older releases used X8/X10 + X9.
  {name:diff + 'viewFileList', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {occurrences:2, literals:[str('dismiss', 9)]},
    {literals:[str('dismiss', 9)]},
  ]},
  {name:diff + 'viewFileList', optional:true,
    resolve(buffer, metadata, profile) {
      try {
        relocateStatusLiteralGroup(buffer, metadata, {name:profile.name, occurrences:2, literals:[str('dismiss', 9)]});
        return {...profile, literals:[], verifiedCalls:[]};
      } catch (error) {
        if (!(error instanceof CliCompatibilityError)) throw error;
      }
      return relocateStatusLiteralLayouts(buffer, metadata, {
        ...profile, layouts:[str('dismiss', 8), str('dismiss', 10)].map(literal => ({literals:[literal]})),
      });
    }},
  ...labels(diff + 'viewFileList', ['dismiss', 5]),
  {name:diff + 'viewFileList', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[str('dismiss', 8, 8, -12), str('dismiss', 9, 9, -8)].map(literal => ({literals:[literal]}))},
  ...labels(diff + 'viewFileList', ['navigate', 5], ['view diff', 5]),
  argumentLayouts(diff + 'viewFileList', 'No commit history available', model + 'diffStatusView', [[3, 20], [4, 20]]),
  argument(diff + 'viewFileList', ' · checking for untracked files…', 3, 20, concat(2)),
  argumentLayouts(diff + 'viewFileList', 'Loading diff…', model + 'diffStatusView', [[3, 28], [4, 24]]),
  {name:diff + 'viewFileList', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[
      [0, -12, 8, 8, 'Checking for untracked files…'],
      [8, -8, 9, 9, 'No uncommitted changes'],
    ], verifiedCalls:[[52, model + 'diffStatusView']]},
    {literals:[
      [0, -12, 9, 9, 'Checking for untracked files…'],
      [8, -8, 10, 10, 'No uncommitted changes'],
    ], verifiedCalls:[[40, model + 'diffStatusView']]},
    {literals:[
      [0, -12, 9, 9, 'Checking for untracked files…'],
      [8, -8, 10, 10, 'No uncommitted changes'],
    ], verifiedCalls:[[240, model + 'diffStatusView']]},
  ]},
  ...['  %d turn(s), %d file(s) changed', ' · checking %d older turn(s)…', 'Turn %d'].map(text =>
    formatLayouts(diff + 'viewTurnFileList', text, 28, 24)),
  {name:diff + 'viewTurnFileList', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[str('dismiss', 8), str('dismiss', 9)].map(literal => ({literals:[literal]}))},
  {name:diff + 'viewTurnFileList', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[str('dismiss', 8, 8, -12), str('dismiss', 9, 9, -8)].map(literal => ({literals:[literal]}))},
  argumentLayouts(diff + 'viewTurnFileList', 'No file changes in conversation', model + 'diffStatusView', [[3, 20], [4, 20]]),
  argumentLayouts(diff + 'viewTurnFileList', 'Loading diff…', model + 'diffStatusView', [[3, 28], [4, 24]]),
  ...formats(diff + 'viewFileDetail', '  … %d more lines (↓ to scroll)', '(Turn %d)'),
  ...formats(model + 'renderDiffLines', ['  … %d more lines (f for full diff)', 24]),
  argument(foldLabel, '%d unchanged lines', 2, 24, 'fmt.Fprintf'),
  {
    ...expression(foldLabel, [str('1 unchanged line', 27, 3, -36)], [[-24, 'runtime.growslice']]),
    resolve(buffer, metadata, profile) {
      const located = relocateStatusLiteralGroup(buffer, metadata, profile);
      const [pointer, length] = located.literals[0];
      // Go copies one 16-byte vector straight into the folded-line label.
      return {...located, guards:[[pointer+8, 0x3dc00360], [pointer+12, 0x3d8000e0]],
        sharedLengths:[length]};
    },
  },
  ...labels(diff + 'viewFileDetail', ['No line-level diff data available', 2, 1, -4]),
  // 1.5.29 moved the inline "back" hint into detailHints.
  {...expression(diff + 'viewFileDetail', [str('back', 8, 8, -12)]),
    resolve:(buffer, metadata, profile) => {
      try { return relocateStatusLiteralGroup(buffer, metadata, profile); }
      catch (error) {
        if (error instanceof CliCompatibilityError) return {...profile, literals:[], verifiedCalls:[]};
        throw error;
      }
    }},
  argument(diff + 'viewFileDetail', 'Not shown: ', 1, 12, concat(2)),
  ...formats(diff + 'commitTreeSummary', ['latest %d commits shown', 24], ['%d commit(s) available', 24]),
  ...formats(diff + 'foldHints', ['show %d hidden matches', 24]),
  ...labels(diff + 'foldHints', ['show 1 hidden match', 0], ['full file', 0], ['changes only', 3], ['collapse', 6, 6, -20]),
  // The length of “expand” is also stored as the length of the key “ctrl+o”.
  {...expression(diff + 'foldHints', [str('expand', 5, 5, -28)]),
    resolve(buffer, metadata, profile) {
      const located = relocateStatusLiteralGroup(buffer, metadata, profile);
      return {...located, sharedLengths:[located.literals[0][1]]};
    }},
  ...[diff + 'readFullFile', diff + 'toggleFold'].flatMap(name =>
    labels(name, ["the full file isn't available for this turn's edits", 3, 2, -4],
      ["the edit isn't applied yet", 3, 2, -4])),
  // 1.6.4 remote /diff support (gated on loadRemoteVCSDiff for backward compatibility).
  ...[
    ...[diff + 'readFullFile', diff + 'toggleFold'].map(name =>
      expression(name, [str("the full file isn't available for this remote diff", 3, 2, -4)])),
    ...labels(model + 'loadRemoteVCSDiff',
      ['Remote environment is stopped', 4, 3, -4],
      ['No version control repository in remote workspace', 0, 0, 12],
      ['Remote workspace is not available yet', 3, 0, -12],
      ['Remote version control diff is not supported', 3, 0, -12],
      ['Diff is not available in bot sessions', 0, 0, 12],
      ['No remote conversation started yet', 0, 0, 12],
      ['remote version control is unavailable', 0, 0, 12],
      ['Remote workspace is not available yet', 0, 0, 12]),
    ...labels(model + 'remoteDiffEntry',
      ['remote environment is stopped', 1, 1, 16],
      ['binary file', 1, 1, 16]),
    ...formats(model + 'remoteDiffEntry', ['%d lines, over the %d line limit', 24], ['%.1f MB, over the %d MB limit', 24]),
    ...labels(model + 'remoteFileNotShown',
      ['timed out loading diff content', 0],
      ['diff content unavailable', 0],
      ['remote environment is stopped', 0],
      ['file too large to display', 0]),
  ].map(profile => ({
    ...profile,
    resolve:(buffer, metadata, current) => metadata.functions.has(model + 'loadRemoteVCSDiff')
      ? relocateStatusLiteralGroup(buffer, metadata, current) : {...current, literals:[], verifiedCalls:[]},
  })),
  ...[diff + 'readFullFile', diff + 'toggleFold', diff + 'foldHints'].map(name =>
    argument(name, "the file isn't shown (", 1, 24, concat(3))),
  expression(diff + 'readFullFile', [
    format('%s is too large to load (%.1f MB; the limit is %d MB)', 24),
    [808, 816, 0, 1, '%s is too large to load (%.1f MB; the limit is %d MB)', 832],
  ]),
  ...formats(diff + 'readFullFile', ['%s is too large to load (%d lines; the limit is %d)', 24]),
  ...labels(diff + 'readFullFile', ['no file selected', 3]),
  argument(diff + 'readFullFile', "can't read ", 1, 8, concat(2), 2, -16),
  argument(diff + 'readFullFile', "can't find ", 1, 8, concat(3), 2, -28),
  argument(diff + 'readFullFile', ' on disk', 5, 24, concat(3)),
  argument(diff + 'readFullFile', "can't read ", 1, 8, concat(4), 2, -28),
  argument(diff + 'readFullFile', ' at ', 5, 24, concat(4)),
  ...['toggleFullFile', 'expandFold'].map(method =>
    argument(diff + method, 'file changed on disk since the diff was loaded', 3, 12, diff + 'setDetailNotice')),
  argument(diff + 'toggleFold', 'no folded lines in this file', 3, 12, diff + 'setDetailNotice'),
  rendered(diff + 'detailPositionLabel', 'file ', 3, 88, [3, 132]),
  rendered(diff + 'detailPositionLabel', 'change ', 3, 88, [3, 132]),
  ...formats(diff + 'searchPositionLabel', ['+%d hidden', 24]),
  rendered(diff + 'searchPositionLabel', 'no matches', 3, 80, [3, 132]),
  rendered(diff + 'searchPositionLabel', 'match ', 3, 80, [3, 136]),
  rendered(diff + 'searchPositionLabel', 'wrapped', 3, 80, [4, 116]),
  ...formats(diff + 'searchSummary', ['%d matches', 24], ['%d matches in %d files', 24]),
  {name:diff + 'searchSummary', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[str('no matches', 0)]},
    {literals:[str('no matches', 0)], occurrences:2},
  ]},
  ...labels(diff + 'searchSummary', ['1 match', 0]),
  ...[expression(diff + 'searchSummary', [str('1 matching file', 0)]),
    expression(diff + 'searchSummary', [format('%d matching files', 24)])].map(profile => ({
    ...profile,
    resolve:(buffer, metadata, current) => {
      try { return relocateStatusLiteralGroup(buffer, metadata, current); }
      catch (error) {
        if (error instanceof CliCompatibilityError) return {...current, literals:[], verifiedCalls:[]};
        throw error;
      }
    },
  })),
  rendered(diff + 'searchPromptRow', '  Search:', 3, 88, [3, 140]),
  rendered(diff + 'listSearchCount', ' 1 match ', 3, 80, [3, 132]),
  ...formats(diff + 'listSearchCount', [' %d matches ', 24]),
  ...labels(diff + 'listHintBar', ['search', 8, 8, -48], ['clear search', 7, 7, -48]),

  ...['Edit hook', 'Add new hook'].map(text => argument(hooks + 'View', text, 0, 12, hooks + 'viewHookForm')),
  hookCount(hooks + 'viewTypeList'), hookCount(hooks + 'viewMatcherList'),
  argument(hooks + 'viewMatcherList', ' — Matchers', 3, 12, concat(2)),
  ...labels(hooks + 'viewMatcherList', ['+ Add new matcher...', 0], ['+ Match all (no filter)', 0], ['+ Add new hook...', 0]),
  argument(hooks + 'viewMatcherList', '  (workspace)', 3, 20, concat(2)),
  argument(hooks + 'viewMatcherList', '  (global)', 3, 12, concat(2)),
  ...[
    argument(hooks + 'viewMatcherList', '  (plugin, read-only)', 3, 20, concat(2)),
    ...formats(hooks + 'viewTypeList', '  %d hook types'),
    ...formats(hooks + 'updateHookDetails', 'Hook %q is managed by a plugin (read-only). Manage it in /plugin.'),
  ].map(profile => ({
    ...profile,
    resolve:(buffer, metadata, current) => metadata.functions.has(hooks + 'visibleHookTypes')
      ? relocateStatusLiteralGroup(buffer, metadata, current) : {...current, literals:[], verifiedCalls:[]},
  })),
  argumentLayouts(hooks + 'viewAddMatcher', 'Add new matcher for ', concat(2), [[1, 12, 2, 8], [1, 8, 2, -16]]),
  {name:hooks + 'viewHookForm', optional:true, resolve:relocateStatusLiteralLayouts,
    literals:[str('  Event: ', 1)], layouts:[24, 56].map(offset => ({verifiedCalls:[[offset, concat(4)]]}))},
  argument(hooks + 'viewHookForm', '  Matcher: ', 1, 12, concat(2)),
  ...[['Name:',-36,52],['Command:',-36,52],['Timeout (seconds):',-40,56]].map(([text, distance, call]) => ({
    name:hooks + 'viewHookForm', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
      {literals:[str(text,1,2,distance)], verifiedCalls:[[8,hooks + 'writeFormField']]},
      {literals:[str(text,2)], verifiedCalls:[[call,hooks + 'writeFormField']]},
    ],
  })),
  argument(hooks + 'viewHookForm', 'Switch field', 2, 12, hooks + 'newKeyHint'),
  ...formats(hooks + 'viewHookDetails', '  (timeout: %ds)'),
];
