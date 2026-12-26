import { relocateStatusLiteralGroup } from './cli-panel-status-profiles.mjs';

const cli = 'google3/third_party/jetski/cli/';
const model = cli + 'model/model.';
const render = cli + 'render/render.';
const creds = model + '(*CloudCredentialsModel).';
const byoc = model + '(*cloudPluginBYOCForm).';
const panel = 'cli-panel:';

function group(name, literals, verifiedCalls = [], guards = []) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup, literals, verifiedCalls, guards};
}
function literal(name, text, pointer, length = pointer + 1, distance = 8, {namespace, calls = [], occurrences} = {}) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup,
    literals:[[0, distance, pointer, length, text, undefined, namespace]],
    verifiedCalls:calls, ...(occurrences ? {occurrences} : {})};
}
function inlinedError(name, text) {
  return group(name, [[0, 8, 0, 1, text, undefined, panel], [0x38, 0x40, 3, 4, text, undefined, panel]], [[24, 'fmt.errorf']]);
}

// Only display captions, field labels, placeholders and error notices are localized.
// Internal credential kinds (raw_secret / http_secret) and protocol header names stay intact.
export const cliCredentialsLiteralProfiles = [
  literal(creds + 'RenderHeader', 'Cloud Credentials › New', 2, 1, -4, {namespace:panel}),
  literal(creds + 'RenderHeader', 'Cloud Credentials › Replace ', 1, 2, 8, {namespace:panel, calls:[[12, 'runtime.concatstring2']]}),
  literal(creds + 'RenderHeader', 'Cloud Credentials', 2, 1, -4, {namespace:panel, occurrences:2}),

  {name:creds + 'Update', optional:true, formats:['Replaced secret for %s', 'Saved credential %s', 'Deleted credential %s']},
  group(creds + 'Update', [
    [0, 8, 0, 1, '%w (re-enter secret to retry)', undefined, panel],
    [0x3c, 0x44, 3, 4, '%w (re-enter secret to retry)', undefined, panel],
  ], [[28, 'fmt.errorf']]),
  literal(creds + 'handleKey', 'Reconfigure plugin credentials via /plugin.', 1, 1, -32, {namespace:panel}),
  inlinedError(creds + 'handleRotateKey', 'secret value is required'),
  ...['label is required', 'env var name is required', 'header name is required',
    'at least one allowed host is required', 'secret value is required'].map(text => inlinedError(creds + 'submitAdd', text)),
  group(creds + 'submitAdd', [
    [0, 8, 0, 1, '%s name is required', undefined, panel],
    [0x3c, 0x44, 3, 4, '%s name is required', undefined, panel],
  ], [[28, 'fmt.errorf']]),

  group(creds + 'renderList', [
    [0, -16, 16, 10, 'Project', undefined, panel],
    [8, -12, 17, 16, 'Global', undefined, panel],
  ], [], [[-8, 0x9a90114a], [16, 0x9a911210]]),
  literal(creds + 'renderList', 'Env var', 3, 2, -4, {namespace:panel}),
  literal(creds + 'renderList', 'Plugin: ', 1, 2, 8, {namespace:panel, calls:[[16, 'runtime.concatstring2']]}),
  {name:creds + 'renderList', optional:true, formats:['Delete credential %s? [y/N]: ']},
  literal(creds + 'renderList', '  Deleting credential...', 5, 4, -4, {namespace:panel}),
  group(creds + 'renderList', [
    [0, -12, 5, 4, '  Refreshing credentials...', undefined, panel],
    [8, -8, 6, 5, '  No credentials saved yet. Press Enter to add one.', undefined, panel],
  ], [], [[-4, 0x9a851084], [16, 0x9a8610a5]]),

  group(creds + 'renderRotateForm', [
    [0, -20, 14, 7, 'Project', undefined, panel],
    [8, -16, 15, 14, 'Global', undefined, panel],
  ], [], [[-12, 0x9a8e10e7], [16, 0x9a8f11ce]]),
  literal(creds + 'renderRotateForm', 'Env var', 4, 3, -4, {namespace:panel}),
  literal(creds + 'renderRotateForm', 'Paste new secret (masked)', 3, 4, 8, {namespace:panel}),

  literal(creds + 'renderAddForm', 'Raw env secret (exposed directly)', 14, 9, -4, {namespace:panel}),
  literal(creds + 'renderAddForm', 'HTTP secret (host-scoped)', 14, 9, -4, {namespace:panel, occurrences:3}),
  literal(creds + 'renderAddForm', 'Scope: ', 7, 8, 8, {namespace:panel}),
  literal(creds + 'renderAddForm', 'Project (', 1, 2, 8, {namespace:panel, calls:[[40, 'runtime.concatstring3']]}),
  literal(creds + 'renderAddForm', 'Global (all projects)', 7, 7, -16, {namespace:panel}),
  literal(creds + 'renderAddForm', 'Paste secret (masked)', 3, 4, 8, {namespace:panel}),
  ...[
    ['Label', 17, 16], ['e.g. OpenAI API Key', 13, 12],
    ['Env var', 17, 16], ['e.g. OPENAI_API_KEY', 13, 12],
    ['Allowed hosts', 17, 16], ['e.g. api.openai.com, *.example.com', 13, 12],
    ['Username', 17, 16], ['optional Basic auth username', 13, 12],
    ['Query param', 17, 16], ['e.g. api_key', 13, 12],
    ['Cookie name', 17, 16], ['e.g. session_id', 13, 12],
    ['Header name', 17, 16], ['e.g. X-API-Key or Authorization', 13, 12],
    ['Header prefix', 17, 16], ['optional, e.g. Api-Token ', 13, 12],
  ].map(([text, ptr, len]) => literal(creds + 'renderAddForm', text, ptr, len, -4, {namespace:panel})),

  ...[
    ['Value:', 4, 5, 8],
    ['Hosts:', 4, 2, -8],
    ['Username:', 4, 5, 8],
    ['Query param:', 2, 1, -4],
    ['Cookie:', 2, 1, -4],
  ].map(([text, ptr, len, dist]) => literal(model + 'renderCredentialDetails', text, ptr, len, dist, {namespace:panel})),
  literal(model + 'renderCredentialDetails', 'Header:', 2, 1, -4, {namespace:panel, occurrences:2}),

  literal(byoc + 'render', 'Configure ', 1, 2, 8, {namespace:panel, calls:[[16, 'runtime.concatstring2']]}),
  literal(byoc + 'render', 'Allowed hosts: ', 1, 2, -16, {namespace:panel, calls:[[8, 'runtime.concatstring2']]}),
  literal(byoc + 'render', 'Paste secret (masked)', 3, 4, 8, {namespace:panel}),

  {name:render + 'formatCredentialCard', optional:true, formats:[
    '⚠ Environment secret needed: %s ($%s). Open /credentials to add it.',
    '⚠ Environment secret needed: %s. Open /credentials to add it.',
    '⚠ Credential needed: %s (%s). Open /credentials to add it.',
    '⚠ Credential needed: %s. Open /credentials to add it.',
    '⚠ The %s plugin needs credentials. Open /plugin to configure it.',
    '⚠ The %s plugin (%s) needs credentials. Open /plugin to configure it.',
  ]},
  literal(render + 'formatCredentialCard', 'hosts: ', 1, 2, -16, {namespace:panel, calls:[[8, 'runtime.concatstring2']]}),
  literal(render + 'formatCredentialCard', ' Reason: ', 3, 4, 8, {namespace:panel, calls:[[20, 'runtime.concatstring3']]}),
  {name:model + 'windowFormLines', optional:true, formats:[], optionalFormats:['  ↑ %d more above', '  ↓ %d more below']},
];
