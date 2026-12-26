import { CliCompatibilityError } from './cli-compatibility.mjs';
import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';

const cli = 'google3/third_party/jetski/cli/';
const model = cli + 'model/model.';
const commands = cli + 'commands/commands.';
const addOutputOptions = cli + 'store/store.(*Manager).addCommandOutputWithOptions';
const detail = model + 'renderDetailFieldBudget';
const signInText = model + 'signInText';
const render = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';

function group(method, literals, verifiedCalls = []) {
  return {name:model + method, optional:true, resolve:relocateStatusLiteralGroup, literals, verifiedCalls};
}
function displayed(method, text, pointer, consumer, callOffset) {
  return group(method, [[0, 8, pointer, pointer + 1, text]], consumer ? [[callOffset, consumer]] : []);
}
function optional164(profile) {
  return {
    ...profile,
    resolve(buffer, metadata, current) {
      if (current.formats) {
        if (!metadata.functions.has(current.name)) return {...current, formats:undefined, literals:[]};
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

// The format belongs to the native panel. Dynamic arguments remain server names,
// plugin IDs, configuration values or errors provided by the original CLI.
export const cliPluginPanelLiteralProfiles = [
  ...[
    ['CloudPluginsModel.renderDisconnectPrompt', 'Disconnect %s? [y/N]: ', 'Disconnect %s from %s? [y/N]: '],
    ['McpAuthModel.View',
      'Authenticate MCP Server: %s\n\n',
      'Press %s to return to the MCP panel.'],
    ['(*MCPModel).refreshSelections', 'Failed to resolve config directory: %v', 'Configured (%s)'],
    ['MCPModel.renderActions', 'Are you sure you want to sign out? [%s/%s]'],
    ['pluginAuthStatusLines', '✓ signed in to %s', 'not signed in to %s (optional)'],
    ['PluginsModel.handlePluginAuthStarted', "Couldn't sign in to %s: %v"],
    ['PluginsModel.handlePluginAuthSignedIn', "Couldn't sign in to %s: %v"],
    ['PluginsModel.handleSetupStep', 'Failed to save configuration: %v'],
    ['(*pluginSetupForm).showStartFailure', '%s failed to start: %s'],
    ['(*pluginSetupForm).render',
      'Configure %s',
      'The %s MCP server requires configuration parameters before it can be started.',
      '%s is enabled: its MCP servers restart with the new values after you save.',
      'Enter %s'],
    ['PluginsModel.updateSignIn', 'Sign in to %s later: expand it under Installed and choose Sign in'],
    ['PluginsModel.handleSignIn', "Couldn't connect: %v"],
    ['(*pluginSignIn).stepLabel', 'MCP server %d of %d', 'Sign-in %d of %d'],
    ['PluginsModel.renderSignInStatus', '✓ signed in to %s'],
    ['PluginsModel.handleSignedOut', 'Signed out of %s'],
    ['(*PluginsModel).updateLocalDirStatus', '✓ plugin.json found: %s (installed — press Enter to update)'],
    ['pluginPanelHeader.render', '(Error: %v)', '  (%s to cycle)'],
    ['PluginsModel.KeyboardHints', 'Show %d More'],
    ['PluginsModel.Update',
      '%q updated from local directory',
      'Signing out of %s...'],
    ['(*pluginHooksReview).title',
      'Review hooks before updating %s',
      'Review hooks before installing %s',
      'Review hooks before enabling %s'],
    ['(*pluginHooksReview).render', '(%d–%d of %d lines)'],
    ['PluginsModel.View', 'Sign out of %s? [y/N]: ', '⋯ %d more — enter to show'],
    ['PluginsModel.renderUninstallConfirm', 'Uninstall plugin %q? [y/N]: '],
    ['renderMcpSetupStatus', '⚠ needs %s'],
    ['MCPModel.Init.func2', 'Failed to load plugin MCP specs: %v'],
    ['MCPModel.Init.func1', 'Failed to reload MCP config: %v'],
    ['MCPModel.doSignOut.func1', 'Failed to sign out from %s: %v', 'Signed out from server: %s'],
    ['MCPModel.doRestart.func1', 'Failed to restart %s: %v', 'Restarted server: %s'],
    ['MCPModel.doToggle.func1',
      'Failed to resolve config directory: %v',
      'Failed to update config: %v',
      '%s %s (config updated), but reload failed: %v'],
  ].map(([method, ...formats]) => ({name:model + method, optional:true, formats})),
  {name:model + 'PluginsModel.Update', optional:true,
    formats:[' It is disabled pending permission review: its sidecars request permissions. Review the plugin, then run /plugin enable %s.'],
    resolve:(buffer, metadata, profile) => metadata.functions.has(model + '(*pluginHooksReview).title')
      ? {...profile, formats:['%q installed; sign in from the Installed tab.',
          ' It is disabled pending review. Review %s in /plugin before enabling.', '%q installed.%s']}
      : profile},
  displayed('(*pluginHooksReview).layout', '⚠ Hooks run local commands automatically during agent lifecycle events with access to conversation context.', 0, 'google3/third_party/jetski/cli/render/render.WrapAllCells', 16),
  group('(*pluginHooksReview).bodyLines', [[0, -4, 9, 8, 'When a session starts']]),
  group('(*pluginHooksReview).bodyLines', [[0, -4, 9, 8, 'Before a user prompt reaches the agent']]),
  group('(*pluginHooksReview).bodyLines', [[0, -4, 1, 0, '    [prompt] ']]),
  group('(*pluginHooksReview).bodyLines', [[0, -16, 1, 2, 'Tools: ']], [[8, 'runtime.concatstring2']]),
  group('(*MCPModel).refreshSelections', [
    [0, 8, 0, 1, 'Plugins (%s)', 24],
    [300, 308, 0, 1, 'Plugins (%s)', 324],
  ]),
  group('(*MCPModel).refreshSelections', [[0, -4, 7, 6, 'Configured', undefined, 'cli-mcp-ui:']]),
  group('pluginAuthStatusLines', [
    [0, 8, 0, 1, '⚠ needs sign-in to %s', 24],
    [252, 260, 0, 1, '⚠ needs sign-in to %s', 276],
  ]),
  {...group('PluginsModel.handlePluginAuthPolled', [[0, 8, 0, 1, "Couldn't sign in to %s: %v", 28]]), occurrences:2},
  {...group('MCPModel.doToggle.func1', [[0, 8, 0, 1, '%s server: %s', 24]]), occurrences:2},

  ...['No plugins connected yet. Press Tab to connect one from Discover.', 'No cloud plugins available.',
    'No cloud plugins match your search.', "Couldn't load cloud plugins. Reopen /plugin to try again.",
    'Loading cloud plugins...'].map(text => displayed('CloudPluginsModel.emptyMessage', text, 0)),
  optional164(displayed('CloudPluginsModel.emptyMessage', 'Updating cloud plugins...', 0)),
  optional164(group('PluginsModel.RenderHeader', [[0, -4, 2, 1, 'Added plugins sync with Antigravity remote.']])),
  optional164({name:model + 'McpAuthModel.View', optional:true, formats:[
    'Press %s to try again, or %s to return to the MCP panel.',
    'Press %s to cancel.',
  ]}),
  optional164(displayed('McpAuthModel.View', ' Waiting for you to sign in in your browser...\n\n', 5, 'runtime.concatstring4', 32)),
  optional164(displayed('(*cloudPluginSignIn).render',
    'Finished in the browser? Syncing can take up to ~45s — press Esc to keep working while it finishes.', 0, signInText, 20)),
  optional164({name:model + 'CloudPluginsModel.Update', optional:true, formats:['Configured %s']}),
  optional164(group('CloudPluginsModel.Update', [
    [0, 8, 0, 1, '%w (re-enter secret to retry)', undefined, 'cli-panel:'],
    [60, 68, 3, 4, '%w (re-enter secret to retry)', undefined, 'cli-panel:'],
  ], [[28, 'fmt.errorf']])),
  optional164({name:model + 'CloudPluginsModel.act', optional:true, formats:['%s requires no sign-in']}),
  optional164(group('CloudPluginsModel.act', [
    [0, 8, 0, 1, '%s requires a server URL; configure it in the web app'],
    [60, 68, 3, 4, '%s requires a server URL; configure it in the web app'],
  ], [[28, 'fmt.errorf']])),
  ...['Configured (BYOC credential)', 'Requires API key configuration',
    'Ready (no sign-in required)', 'Needs reconnect'].map(text =>
    optional164(group('renderCloudPluginDetails', [[0, -4, 2, 1, text]]))),
  ...[['Status:', 36], ['Author:', 16], ['Sidecars:', 36], ['Servers:', 36], ['Skills:', 36]].map(([text, offset]) =>
    optional164(displayed('renderCloudPluginDetails', text, 4, detail, offset))),
  ...['connected', 'configured', 'ready', 'needs reconnect'].map(text =>
    optional164(group('renderCloudPluginRow', [[0, -4, 3, 2, text]]))),
  // 1.6.4 cloud plugin subcommand & organization plugin policy notices.
  ...[
    {name:commands + 'runCloudPluginSubcommand', optional:true,
      literals:[[0, 8, 6, 7, 'Local disk plugin subcommands are unavailable in cloud sessions. Run /plugin to connect, configure, or disconnect cloud plugins, or /plugin list.']],
      verifiedCalls:[[0x48, addOutputOptions]]},
    {name:commands + 'runCloudPluginSubcommand', optional:true,
      literals:[[0, 8, 6, 7, 'Usage: /plugin disconnect <plugin-id>']],
      verifiedCalls:[[0x48, addOutputOptions]]},
    {name:commands + 'runCloudPluginSubcommand', optional:true,
      formats:['Unknown subcommand %q. Usage: /plugin [list|disconnect <plugin-id>]']},
    {name:commands + 'adminRefusalMessage', optional:true,
      formats:["Couldn't check your organization's plugin policy: %v"]},
    {name:commands + 'adminRefusalMessage', optional:true,
      literals:[[0, 8, 0, 1, "Plugins are unavailable until your organization's policy loads. Try again later."]]},
    {name:commands + 'adminRefusalMessage', optional:true,
      literals:[[0, 8, 0, 1, 'Plugins are disabled by your organization.']]},
  ].map(optional164),
  ...[' (default)', ' (needs reconnect)'].map(text =>
    displayed('cloudPluginAccountsText', text, 3, 'runtime.concatstring2', 12)),

  {name:model + 'McpAuthModel.View', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 8, 0, 1, 'Authentication failed: %v', 28]]},
    {literals:[[0, 8, 0, 1, 'Authentication failed: %v', 24]]},
    {literals:[[0, 8, 0, 1, 'Authentication failed: %s', 28]]},
  ]},
  displayed('McpAuthModel.View', 'Open the following URL in your local browser to authenticate:\n\n', 3, 'runtime.concatstring2', 12),
  displayed('McpAuthModel.View', 'Your browser should open automatically. If not:\n\n', 3, 'runtime.concatstring2', 12),
  displayed('McpAuthModel.View', 'Paste the authorization code below:\n\n', 3, 'runtime.concatstring3', 32),
  displayed('McpAuthModel.View', 'Please check the code and try again.\n\n', 3, 'runtime.concatstring2', 20),
  displayed('McpAuthModel.View', ' Completing authentication...', 5, 'runtime.concatstring3', 24),
  {name:model + 'NewMcpAuthModel', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[0, 1].map(pointer => ({literals:[[0, 8, pointer, pointer + 1, 'authorization code...']]}))},
  displayed('MCPModel.renderItem', 'Tools: ', 1, 'runtime.concatstring2', 28),
  ...[3, 2].map(pointer => group('MCPModel.renderItem', [[0, -4, pointer, pointer - 1, '(error)']])),
  // Status captions are composed before the MCP panel renders each row.
  // The server's actual error and the available tool names are separate values.
  {name:model + 'statusDetail', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[
      [0x34, 0x30, 2, 1, 'initializing...', undefined, 'cli-mcp-ui:'],
      [0x80, 0x78, 3, 4, 'unknown error'],
      [0x9c, 0xa4, 0, 1, 'error: %s', 0xb4, 'cli-mcp-ui:'],
      [0xd0, 0xcc, 0, 1, '[Authed]', undefined, 'cli-mcp-ui:'],
      [0xe0, 0xe8, 3, 4, ' [Authed]', undefined, 'cli-mcp-ui:'],
      [0x110, 0x10c, 0, 1, '[Auth Needed]', undefined, 'cli-mcp-ui:'],
      [0x120, 0x128, 3, 4, ' [Auth Needed]', undefined, 'cli-mcp-ui:'],
      [0x150, 0x158, 0, 1, 'disabled', undefined, 'cli-mcp-ui:'],
    ], verifiedCalls:[[0x8c, 'runtime.convTstring'], [0xf8, 'runtime.concatstring2'], [0x138, 'runtime.concatstring2']]},
    {literals:[
      [0x28, 0x30, 0, 1, 'disabled by admin', undefined, 'cli-mcp-ui:'],
      [0x5c, 0x58, 2, 1, 'initializing...', undefined, 'cli-mcp-ui:'],
      [0x98, 0x94, 3, 0, '[Authed]', undefined, 'cli-mcp-ui:'],
      [0xb0, 0xac, 3, 0, '[Auth Needed]', undefined, 'cli-mcp-ui:'],
      [0x12c, 0x134, 0, 1, 'disabled', undefined, 'cli-mcp-ui:'],
    ], verifiedCalls:[[0xf0, 'runtime.concatstring3'], [0x11c, model + 'fitMCPErrorDetail']]},
  ]},
  group('fitMCPErrorDetail', [
    [0x48, 0x40, 3, 3, 'unknown error'],
    [0x68, 0x64, 3, 2, '[Authed]', undefined, 'cli-mcp-ui:'],
    [0x80, 0x7c, 3, 2, '[Auth Needed]', undefined, 'cli-mcp-ui:'],
    [0xec, 0xf4, 1, 2, 'error: ', undefined, 'cli-mcp-ui:'],
    [0x150, 0x158, 1, 2, 'error: ', undefined, 'cli-mcp-ui:'],
    [0x198, 0x180, 1, 2, 'error: ', undefined, 'cli-mcp-ui:'],
  ], [[0xf8, 'google3/third_party/golang/github_com/charmbracelet/x/ansi/v/v0/ansi.stringWidth'],
    [0x168, 'runtime.concatstring3'], [0x1a0, 'runtime.concatstring3']]),
  group('formatTools', [
    [0x40, 0x48, 0, 1, 'no tools', undefined, 'cli-mcp-ui:'],
    [0x160, 0x168, 0, 1, ', +%d more', 0x178, 'cli-mcp-ui:'],
  ], [[0x190, 'runtime.concatstring2']]),
  group('MCPModel.renderActions', [
    [0, -4, 15, 12, 'Restart'], [40, 28, 13, 10, 'Enable'], [48, 32, 14, 11, 'Disable'],
    [76, 72, 15, 12, 'Authenticate'], [100, 96, 15, 12, 'Sign Out'],
  ]),

  group('MCPModel.doToggle.func1', [[0, -16, 1, 1, 'Disabled'], [8, -12, 2, 2, 'Enabled']]),
  group('PluginsModel.renderSignInStatus', [
    [0, -4, 4, 3, '⚠ needs sign-in'], [0x40, 0x48, 3, 4, ' to '], [0x58, 0x3c, 1, 2, '⚠ needs sign-in'],
  ], [[0x60, 'runtime.concatstring3']]),
  group('PluginsModel.renderSignInStatus', [[0, -8, 2, 2, 'Sign-in:']], [[12, 'runtime.convTstring']]),

  displayed('pluginAuthKeyDetails', 'Get an API key here:', 0, signInText, 20),
  ...['(*cloudPluginSignIn).render', '(*pluginSignIn).render'].map(method => group(method, [
    [0, -12, 3, 3, 'Open this URL in your local browser to sign in:'],
    [8, -8, 4, 4, "Your browser should open automatically. If it doesn't, open this URL:"],
  ])),
  ...[
    ['Then paste the authorization code from the page:', 0, signInText],
    ['authorization code...', 1, model + '(*pluginSignIn).inputLine'],
  ].map(([text, pointer, consumer]) => ({
    name:model + '(*pluginSignIn).render', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[2, 1].map(occurrences => ({
      occurrences, literals:[[0, 8, pointer, pointer + 1, text]], verifiedCalls:[[20, consumer]],
    })),
  })),
  {name:model + '(*pluginSignIn).render', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[
      [0, -8, 5, 3, 'username:password'], [8, -4, 6, 4, 'Enter your username and password:'],
      [28, 20, 5, 3, 'API key...'], [36, 24, 6, 4, 'Paste your API key:'],
    ]},
    {literals:[
      [0, -8, 7, 5, 'username:password'], [8, -4, 8, 6, 'Enter your username and password:'],
      [28, 20, 7, 5, 'API key...'], [36, 24, 8, 6, 'Paste your API key:'],
    ]},
  ]},
  ...['Starting sign-in...', 'Connecting...'].map(text => displayed('(*pluginSignIn).render', text, 0, signInText, 20)),
  {name:model + 'PluginsModel.handleSignIn', optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:[3, 4].map(pointer => ({
      literals:[[0, 8, pointer, pointer + 1, 'The sign-in link changed. Open the new one above, then paste its code.']],
    }))},
  {...displayed('findSignInPluginCmd.func1', 'no sign-in page is available', 0, 'errors.New', 12),
    resolve:(buffer, metadata, profile) => {
      try { return relocateStatusLiteralGroup(buffer, metadata, profile); }
      catch (error) {
        // 1.6.0 uses a static error variable patched via panelTables.
        if (error instanceof CliCompatibilityError &&
            metadata.functions.has('google3/third_party/jetski/cli/backend/backend.SanitizeWebURL')) {
          return {...profile, literals:[], verifiedCalls:[]};
        }
        throw error;
      }
    }},

  displayed('renderCloudPluginDetails', 'Description:', 4, detail, 32),
  displayed('renderCloudPluginDetails', 'Version:', 4, detail, 16),
  ...[
    ['Installed', 'Skills:', 44], ['Installed', 'Agents:', 44],
    ['Installed', 'Marketplace:', 20], ['Installed', 'Version:', 20], ['Installed', 'Notice:', 44],
    ['Discover', 'Components:', 44], ['Discover', 'Components:', 32],
    ['Discover', 'Marketplace:', 20], ['Discover', 'Version:', 20], ['Discover', 'Notice:', 44],
  ].map(([tab, text, offset]) => displayed('PluginsModel.renderExpandedDetails' + tab, text, 4, detail, offset)),
  displayed('PluginsModel.renderExpandedDetailsInstalled', 'MCP:', 4, detail, 44),
  // The English captions and the indentation each occupy six bytes. Go reuses
  // the indent length (X2) for the caption (X5); only the latter changes.
  ...['Rules:', 'Hooks:'].map(text => ({
    ...group('PluginsModel.renderExpandedDetailsInstalled', [[0, -8, 4, 2, text]], [[44, detail]]),
    resolve(buffer, metadata, profile) {
      const located = relocateStatusLiteralGroup(buffer, metadata, profile);
      const [pointer, indentLength] = located.literals[0];
      return {...located, literals:[[pointer, pointer + 8, 4, 5, text]], lengthAliases:[[pointer + 8, 2, indentLength]]};
    },
  })),
  displayed('PluginsModel.renderExpandedDetailsDiscover', 'loading...', 6, detail, 20),
  // Both focus states select one caption from these three actions.
  ...[2, 1].map(pointer => ({...group('PluginsModel.renderExpandedDetailsInstalled', [
    [0, -4, pointer, pointer - 1, 'Sign in...'], [24, 20, pointer, pointer - 1, 'Sign out...'],
    [40, 36, pointer, pointer - 1, 'Configure MCP servers...'],
  ], [[124, render]]), resolve:(buffer, metadata, profile) => relocateStatusLiteralLayouts(buffer,metadata,{
    ...profile, layouts:[{literals:profile.literals,verifiedCalls:profile.verifiedCalls},
      {literals:profile.literals,verifiedCalls:[[196,render]]}],
  })})),

  // Go emits an inline fallback for static errors as well as fmt.Errorf.
  // The two copies belong to the same error message in either path.
  ...[
    ['(*cloudPluginSignIn).timeoutError', 'timed out waiting for you to sign in to %s', 24, 56],
    ['CloudPluginsModel.act', '%s has no sign-in page', 28, 60],
    ['PluginsModel.handleSignedOut', 'couldn\'t sign out of %s: %w', 28, 60],
    ['PluginsModel.Update', '%q is not installed by the CLI; it is registered at %s', 28, 60],
    ['PluginsModel.Update', '%q is a built-in plugin and cannot be uninstalled', 28, 60],
    ['PluginsModel.Update', 'directory %q does not contain a valid plugin', 28, 60],
    ['(*PluginsModel).submitSetupForm.func1', 'failed to enable plugin %q: %w', 24, 56],
  ].map(([method, text, call, fallback]) => group(method, [
    [0, 8, 0, 1, text], [fallback, fallback + 8, 3, 4, text],
  ], [[call, 'fmt.errorf']])),
];
