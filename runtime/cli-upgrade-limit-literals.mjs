import { CliCompatibilityError } from './cli-compatibility.mjs';
import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';

const cli = 'google3/third_party/jetski/cli/';
const commands = cli + 'commands/commands.';
const model = cli + 'model/model.';
const store = cli + 'store/store.(*Manager).';
const entrypoints = cli + 'entrypoints/entrypoints.';
const swarmLive = cli + 'swarm/live/live.';
const printmode = cli + 'printmode/printmode.';
const limit = model + 'LimitOptionsModel.';
const settings = model + 'SettingsModel.';
const concat2 = 'runtime.concatstring2';
const concat3 = 'runtime.concatstring3';
const addOutputOptions = store + 'addCommandOutputWithOptions';

function group(name, literals, verifiedCalls = [], guards = []) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup, literals, verifiedCalls, guards};
}
function str(name, text, pointer, {length = 8, lengthRegister = pointer + 1, call, namespace, occurrences} = {}) {
  return {
    ...group(name, [[0, length, pointer, lengthRegister, text, undefined, namespace]], call ? [call] : []),
    ...(occurrences ? {occurrences} : {}),
  };
}
function formats(name, ...values) {
  return {name, optional:true, formats:values};
}
function since1527(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (current.formats) {
        const fn = metadata.functions.get(current.name);
        if (!fn) return {...current, formats:undefined, literals:[]};
        return {...current, formats:[], optionalFormats:current.formats};
      }
      try { return relocateStatusLiteralGroup(buffer, metadata, current); }
      catch (error) {
        if (error instanceof CliCompatibilityError) return {...current, literals:[], verifiedCalls:[], guards:[]};
        throw error;
      }
    },
  };
}

function optional164(profile) {
  return since1527(profile);
}

const openLimitLinkCmd = model + 'openLimitLinkCmd';
function limitLinkLegacy(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (metadata.functions.has(openLimitLinkCmd)) return {...current, literals:[], verifiedCalls:[], guards:[]};
      return relocateStatusLiteralGroup(buffer, metadata, current);
    },
  };
}
function limitLinkModern(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (!metadata.functions.has(openLimitLinkCmd)) return {...current, literals:[], verifiedCalls:[], guards:[]};
      return relocateStatusLiteralGroup(buffer, metadata, current);
    },
  };
}
function limitEnableClosure(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      const name = limit + (metadata.functions.has(openLimitLinkCmd) ? 'choose.func1' : 'choose.func3');
      if (current.formats) return {...current, name};
      if (current.layouts) return relocateStatusLiteralLayouts(buffer, metadata, {...current, name});
      return relocateStatusLiteralGroup(buffer, metadata, {...current, name});
    },
  };
}

// 1.5.27–1.5.29 user-facing strings: /upgrade, removed /codesearch, quota limit
// dialog, custom themes, usage indicators, unified login, hooks, swarm & print mode.
export const cliUpgradeLimitLiteralProfiles = [
  // /upgrade & removed /codesearch
  str(commands + 'formatUnavailableModelError', 'Run /upgrade to unlock.', 5, {call:[12, concat3]}),
  str(commands + '(*removedCodeSearchCommand).Execute.func1', 'The code search feature has been removed.', 5,
    {call:[0x48, addOutputOptions]}),
  str(commands + '(*upgradeCommand).Execute.func1', 'Checking your plan…', 3,
    {call:[16, store + 'addRunningCommandOutput']}),
  str(commands + '(*upgradeCommand).Execute.func1', 'Plan upgrades are not available for this account.', 4,
    {call:[20, store + 'updateCommandOutput']}),
  str(commands + '(*upgradeCommand).Execute.func1', 'Could not check your plan right now. Please try again later.', 4,
    {call:[20, store + 'updateCommandOutput']}),
  str(commands + 'upgradeBlockedOutput', 'Checking account eligibility. Please try /upgrade again in a moment.', 0),
  str(commands + 'upgradeBlockedOutput', 'Plan upgrades are not available for this account.', 0, {occurrences:2}),
  str(commands + 'formatUpgradeOutput', 'Current plan: ', 1, {call:[12, concat2]}),
  str(commands + 'formatUpgradeOutput', "Opening the upgrade page in your browser. If it doesn't open, visit:", 6,
    {length:-32, lengthRegister:6}),
  str(commands + 'formatUpgradeOutput', 'Your plan has no upgrade available. Run /usage to see your quota.', 6),
  // 1.6.0 replaced the short fallback with PlanInfo.InfoLink().
  since1527(str(commands + 'formatUpgradeOutput', 'Your plan has no upgrade available.', 8)),

  // LimitOptionsModel (quota / AI credits limit dialog)
  ...['Out of AI credits', 'Upgrade to keep going', 'Quota limit reached'].flatMap(text => [
    str(limit + 'RenderHeader', text, 3, {length:-4, lengthRegister:2}),
    str(limit + 'renderContent', text, 1, {length:-4, lengthRegister:0}),
  ]),
  {name:limit + 'options', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 20, 3, 4, 'Subscribe to a paid consumer plan to unlock access']]},
    {literals:[[0, 8, 0, 1, 'Subscribe to a paid consumer plan to unlock access']]},
  ]},
  {name:limit + 'options', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 16, 4, 5, 'Higher rate limits and faster quota refreshes']]},
    {literals:[[0, 8, 0, 1, 'Higher rate limits and faster quota refreshes']]},
  ]},
  {name:limit + 'options', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 12, 7, 7, 'Upgrade your plan']]},
    {literals:[[0, 16, 3, 4, 'Upgrade your plan']]},
  ]},
  str(limit + 'options', 'Use existing AI credits when plan quota runs out', 3, {occurrences:2}),
  formats(limit + 'options', 'You have %d AI credits available'),
  {name:limit + 'options', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[8, 9, 10].map(pointer => ({literals:[[0, 8, pointer, pointer + 1, 'Use AI credits']]}))},
  str(limit + 'options', 'Wait until quota resets ', 1, {length:-16, lengthRegister:2, call:[8, concat2]}),
  str(limit + 'options', 'Not now', 6),
  {name:limit + 'choose', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 16, 4, 4, 'Upgrade your plan']]},
    {literals:[[0, -12, 3, 3, 'Upgrade your plan']]},
  ]},
  // 1.6.4 routes all three limit-dialog links through openLimitLinkCmd and shifts enable-AI-credits to choose.func1.
  limitLinkModern(str(limit + 'choose', 'Add AI credits', 3, {call:[44, openLimitLinkCmd]})),
  limitLinkModern(str(limit + 'choose', "Opening the AI credits page in your browser. If it doesn't open, visit:\n", 7,
    {call:[24, openLimitLinkCmd]})),
  limitLinkModern(str(limit + 'choose', "Opening the page in your browser. If it doesn't open, visit:\n", 7,
    {call:[28, openLimitLinkCmd]})),
  limitLinkModern(str(limit + 'choose', "Opening the upgrade page in your browser. If it doesn't open, visit:\n", 7,
    {call:[24, openLimitLinkCmd]})),
  limitLinkLegacy(str(limit + 'choose.func1', "Opening the upgrade page in your browser. If it doesn't open, visit:\n", 1,
    {call:[20, concat2]})),
  limitLinkLegacy(str(limit + 'choose.func2', "Opening the AI credits page in your browser. If it doesn't open, visit:\n", 1,
    {call:[16, concat2]})),
  limitLinkLegacy(str(limit + 'choose.func2', 'Add AI credits:\n', 1, {call:[16, concat2]})),
  limitEnableClosure(formats(limit + 'choose.func3', 'Failed to enable AI credits: %v')),
  limitEnableClosure({name:limit + 'choose.func3', optional:true, layouts:[
    {literals:[[0, 8, 3, 4, 'AI Credits']], verifiedCalls:[[0x24, store + 'addAlertForConv']]},
    {literals:[[0, -16, 1, 2, 'AI Credits']], verifiedCalls:[[8, store + 'AddErrorAlert']]},
  ]}),
  limitEnableClosure(str(limit + 'choose.func3', 'AI credits are on. Send your message again to continue.', 6,
    {call:[0x48, addOutputOptions]})),
  optional164(str(model + 'CreditsModel.renderContent', 'AI Credits not enabled (enable in /settings)', 4,
    {length:-4, lengthRegister:3})),
  optional164(str(model + 'CreditsModel.renderContent', "\n\nAI credits aren't available for this account.", 3,
    {call:[20, concat2]})),

  // Custom theme creation / import / deletion in SettingsModel
  formats(settings + 'renderFieldLinesWithLimit', '  Delete custom color scheme %q?'),
  str(settings + 'renderFieldLinesWithLimit', '  New custom theme', 3),
  str(settings + 'renderFieldLinesWithLimit', 'Creating theme...', 4),
  str(settings + 'renderFieldLinesWithLimit', 'Importing theme...', 4),
  {name:settings + 'renderFieldLinesWithLimit', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {
      literals:[
        [0x5a4, 0x598, 6, 6, 'Import custom theme (local path or GitHub file URL)'],
        [0x5ac, 0x59c, 9, 9, 'New custom theme name'],
        [0x5b8, 0x58c, 6, 5, '    Paste path or https://github.com/.../blob/... URL, %s to import, %s to go back'],
        [0x5c0, 0x590, 9, 6, '    Type theme name, %s to create & edit, %s to go back'],
        [0x5dc, 0x5d8, 6, 5, '    Type value, %s to save, %s to cancel'],
      ],
      guards:[[0x594, 0x9a8600a5], [0x5a0, 0x9a8900c8], [0x5b4, 0x9a8900c7], [0x5c8, 0x9a8900c6]],
    },
    {
      literals:[
        [0x5ec, 0x5d4, 6, 5, 'Import custom theme (local path or GitHub file URL)'],
        [0x5f4, 0x5d8, 9, 6, 'New custom theme name'],
        [0x600, 0x5e0, 6, 5, '    Paste path or https://github.com/.../blob/... URL, %s to import, %s to go back'],
        [0x608, 0x5e4, 9, 6, '    Type theme name, %s to create & edit, %s to go back'],
        [0x62c, 0x628, 6, 5, '    Type value, %s to save, %s to cancel'],
      ],
      guards:[[0x5dc, 0x9a8600a8], [0x5e8, 0x9a8600a5], [0x5fc, 0x9a8900c7], [0x610, 0x9a8900c6]],
    },
    {
      literals:[
        [0x5e8, 0x5dc, 6, 6, 'Import custom theme (local path or GitHub file URL)'],
        [0x5f0, 0x5e0, 9, 9, 'New custom theme name'],
        [0x5fc, 0x5d0, 6, 5, '    Paste path or https://github.com/.../blob/... URL, %s to import, %s to go back'],
        [0x604, 0x5d4, 9, 6, '    Type theme name, %s to create & edit, %s to go back'],
        [0x628, 0x624, 6, 5, '    Type value, %s to save, %s to cancel'],
      ],
      guards:[[0x5d8, 0x9a8600a5], [0x5e4, 0x9a8900c8], [0x5f8, 0x9a8900c7], [0x60c, 0x9a8900c6]],
    },
  ]},
  str(settings + 'startImportCustomTheme', 'Themes directory is unavailable', 1),
  str(settings + 'startImportCustomTheme', 'Enter a local file path or https://github.com/... file URL', 1),
  str(settings + 'createNewCustomTheme', 'Themes directory is unavailable', 1),
  str(settings + 'createNewCustomTheme', 'Theme name cannot be empty', 1),
  formats(settings + 'updateConfirmDeleteTheme.func1', 'Failed to delete %q: %v', 'Deleted custom color scheme %q (%s)'),
  formats(settings + 'handleCustomThemeImportResult.func1', 'Imported %q to %s'),

  // Status quota, /usage details, copy status, unified auth, remote control, hooks, swarm & print mode
  str(model + 'formatStatusQuota', 'resets ', 1, {length:-16, lengthRegister:2, call:[8, concat2]}),
  since1527(formats(model + 'UsageModel.renderQuotaGroup', '%d remaining')),
  since1527(str(model + 'UsageModel.renderQuotaGroup', 'Quota info unavailable', 3)),
  group(model + 'formatCopyStatusMessage', [
    [0xb4, 0xa4, 6, 5, 'character', undefined, 'cli-copy:'],
    [0xbc, 0xa8, 7, 6, 'characters', undefined, 'cli-copy:'],
  ], [], [[0xac, 0x9a8600a5], [0xc4, 0x9a8700c6]]),
  ...['Copied %s (%d lines, %d %s)', 'Copied %s (%d %s)', 'Copied %d lines (%d %s)', 'Copied %d %s'].map(text =>
    group(model + 'formatCopyStatusMessage', [[0, 8, 0, 1, text, 24, 'cli-copy:']])),
  str(model + 'AuthModel.unifiedOptions', 'Continue with ', 1, {call:[20, concat2]}),
  str(model + 'AuthModel.unifiedOptions', 'Other sign-in options', 5, {length:12, lengthRegister:4}),
  str(model + 'AuthModel.unifiedOptions', 'Continue with Google', 4),
  str(model + 'AuthModel.unifiedOptions', 'Use enterprise SSO', 5, {length:-36, lengthRegister:6}),
  since1527(str(entrypoints + 'maybeRemoteControlStartupNotice.func1', 'Remote control is not enabled for your account.', 3,
    {call:[16, store + 'addCommandOutputAtEnd']})),
  since1527(formats(store + 'SaveHooks', 'Failed to save hooks: %s')),
  formats(swarmLive + 'loadInteractiveForOpen', 'Error reading the swarm board: %v'),
  str(swarmLive + 'loadInteractiveForOpen', 'No swarm in this conversation. Start one with /swarm <task>.', 3),
  since1527(str(printmode + 'applyAgentMode',
    'warning: --mode %s is not supported in print mode; continuing in the default mode.\n', 2, {call:[24, 'fmt.Fprintf']})),
  ...[
    'warning: --mode %s is not available for this account; continuing in the default mode.\n',
    'warning: --mode %s is not available because the %s; continuing in the default mode.\n',
    'warning: --mode %s is not available: %s; continuing in the default mode.\n',
  ].map(text => since1527(str(printmode + 'applyAgentMode.func1', text, 2, {call:[24, 'fmt.Fprintf']}))),
];
