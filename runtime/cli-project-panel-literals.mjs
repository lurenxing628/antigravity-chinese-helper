import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';

const model = 'google3/third_party/jetski/cli/model/model.';
const projects = model + 'ProjectsModel.';
function group(name, literals, verifiedCalls = []) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup, literals, verifiedCalls};
}
function string(method, text, pointer, length, distance, verifiedCalls) {
  return group(projects + method, [[0, distance, pointer, length, text]], verifiedCalls);
}

// Only displayed labels are localized. The selected row kind, provider ID,
// resource path and user-supplied project name stay in their own fields.
export const cliProjectPanelLiteralProfiles = [
  string('create', 'Creating ', 1, 2, -16, [[8, 'runtime.concatstring2']]),
  {name:projects + 'save', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0,-16,1,2,'Saving ']], verifiedCalls:[[8,'runtime.concatstring2']]},
    {literals:[[0,8,1,2,'Saving ']], verifiedCalls:[[20,'runtime.concatstring2']]},
  ]},
  string('header', 'New Project', 3, 4, -4),
  ...['Folders', 'Connections'].map(title => ({
    ...group(projects + 'header', [
      [0, 8, 5, 2, 'Name', undefined, 'cli-project-tab:'], [20, 28, 5, 6, title],
    ]),
    resolve(buffer, metadata, profile) {
      const located = relocateStatusLiteralGroup(buffer, metadata, profile);
      // The first iteration also uses this length for its four-byte checkmark.
      return {...located, sharedLengths:[located.literals[0][1]]};
    },
  })),
  string('header', 'Setup Script', 5, 6, 8),
  ...['Bash script run after cloning repositories (or configure with /env-setup).',
    'No setup script configured (e.g. npm ci && npm run build).'].map(text => string('setupScriptBody', text, 0, 1, 8)),
  {name:projects + 'setupScriptBody', optional:true, formats:['... (%d more lines)']},
  string('setupScriptBody', 'Open in editor...', 2, 3, 8),
  string('setupScriptBody', 'Edit in editor...', 4, 5, 8),
  string('setupScriptBody', 'Clear script', 4, 5, 8),
  string('handleSetupScriptEdited', 'fallback editor ', 3, 0, -20),
  ...['setup script must be valid UTF-8', 'setup script must be at most 64 KiB'].map(text =>
    group(model + 'readSetupScriptFile', [[0, 8, 3, 4, text]])),
  ...[
    [projects + 'openSetupScriptEditor', 'creating temporary setup script directory: %w'],
    [projects + 'openSetupScriptEditor', 'creating temporary setup script: %w'],
    [projects + 'openSetupScriptEditor', 'writing temporary setup script: %w'],
    [projects + 'handleSetupScriptEdited', 'editor %q failed: %w'],
  ].map(([name, text]) => group(name, [[0, 8, 0, 1, text], [56, 64, 3, 4, text]], [[24, 'fmt.errorf']])),
  {...group(model + 'readSetupScriptFile', [[0, 8, 0, 1, 'reading setup script: %w'], [56, 64, 3, 4, 'reading setup script: %w']],
    [[24, 'fmt.errorf']]), occurrences:2},
  string('body', '(error)', 0, 1, -4),
  string('connectionsBody', "  Couldn't load connections: ", 1, 2, -16, [[8, 'runtime.concatstring2']]),
  ...['+ Add a local file...', '+ Add a folder...', '+ Add a Drive file by link...'].map(text =>
    string('connectionsBody', text, 13, 12, -4)),
  {name:model + '(*projectEditor).rows', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, -12, 8, 5, 'No matching resources found.'], [8, -8, 9, 8, 'No resources found.']]},
    {literals:[[0, 20, 5, 8, 'No matching resources found.'], [8, 24, 8, 9, 'No resources found.']]},
  ]},
  group(model + '(*ProjectsModel).validateName', [[0, -36, 1, 1, 'Enter a project name.']]),
  group(model + '(*ProjectsModel).validateName', [[0, -32, 1, 1, 'A project with this name already exists.']]),
  group(projects + 'exitPrompt', [[0, -12, 0, 0, 'Cancel project creation?'], [8, -8, 2, 1, 'Discard changes?']],
    [[20, 'runtime.convTstring']]),
  // fmt.Errorf has a fallback string for the nil-error branch.
  {name:projects + 'Update', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 8, 0, 1, 'connecting %s: %w'], [56, 64, 3, 4, 'connecting %s: %w']], verifiedCalls:[[24, 'fmt.errorf']]},
    {literals:[[0, 8, 0, 1, 'connecting %s: %w'], [60, 68, 3, 4, 'connecting %s: %w']], verifiedCalls:[[28, 'fmt.errorf']]},
    {occurrences:2, literals:[[0, 8, 0, 1, 'connecting %s: %w'], [60, 68, 3, 4, 'connecting %s: %w']], verifiedCalls:[[28, 'fmt.errorf']]},
  ]},
  group(model + '(*projectEditor).addLocalFolder',
    [[0, 8, 0, 1, '%s is not a folder'], [56, 64, 3, 4, '%s is not a folder']], [[24, 'fmt.errorf']]),
];
