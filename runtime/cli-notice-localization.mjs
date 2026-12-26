import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';
import { CliCompatibilityError } from './cli-compatibility.mjs';
import { inspectNativeBinary } from './backend-metadata.mjs';
import { applyCliContentDisplayStrings } from './cli-display.mjs';

const nuxRenderer = 'google3/third_party/jetski/cli/model/model.(*ConversationModel).nuxCard';
const styleSetter = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.(*Style).set';
const noticePrefix = 'cli-notice:';
const masked = (word, mask, value) => ((word & mask) >>> 0) === (value >>> 0);
const signed = (value, bits) => value >= 2 ** (bits - 1) ? value - 2 ** bits : value;
const branchTarget = (word, pc) => masked(word, 0xfc000000, 0x94000000)
  ? pc + signed(word & 0x3ffffff, 26) * 4 : null;

const cli = 'google3/third_party/jetski/cli/';
const model = cli + 'model/model.';
const commands = cli + 'commands/commands.';
const plugins = cli + 'plugins/plugins.';
const followUp = commands + 'installFollowUpNotice';
const signInAction = 'open /plugin, expand %s under Installed, and choose Sign in';

// Keep articles and punctuation scoped to plugin notices. These expressions
// assemble the message around the original account, plugin and server names.
const noticeSyntax = 'cli-plugin-notice:';
function noticeLiteral(name, text, pointer, length, displacement, namespace, call) {
  return {name, optional:true, resolve:relocateStatusLiteralGroup,
    literals:[[0, displacement, pointer, length, text, undefined, namespace]],
    ...(call ? {verifiedCalls:[call]} : {})};
}
function noticeLayouts(name, text, layouts, namespace) {
  return {name, optional:true, resolve:relocateStatusLiteralLayouts,
    layouts:layouts.map(([pointer, length, displacement, offset, callee]) => ({
      literals:[[0, displacement, pointer, length, text, undefined, namespace]],
      ...(callee ? {verifiedCalls:[[offset, callee]]} : {}),
    }))};
}
const manager = cli + 'store/store.(*Manager).';
const unsandboxedPermissionsWarning = cli + 'store/store.BuildUnsandboxedPermissionsWarning';
const invalidPermissions = 'Invalid "unsandboxed" permission rules found; they are ignored and grant nothing:';
const repairPermissions = '\nFix: replace "unsandboxed" with "command" (e.g. command(git status)), or remove the rule. Edit the file directly or use /permissions.';
const unknownModel = 'model %s is not recognized as a known model or custom model in settings';
// Alert titles and bodies can share their literal bytes with logs and command IDs.
// Match each displayed argument together with its consumer in the owning function.
const alertProfiles = [
  ...[
    [manager+"selectAgentByName", ["%v. Using the default agent instead."]],
    [manager+"handleTransition", ["Failed to warm up agent: %v"]],
    [manager+"forkOrStartConversation", ["Failed to fork current conversation: %v. Starting fresh conversation."]],
    [manager+"startNewConversationInternal", ["Error: %v"]],
    [manager+"startConversationForSend", ["Failed to start a conversation: %v"]],
    [manager+"startConversationForSendWithFence", ["Failed to start a conversation: %v"]],
    [manager+"sendMessageOrSteer", ["Failed to send message: %v", "Failed to send message to battle arm: %v"]],
    [manager+"sendMessageOrSteerForConv", ["Failed to send message to battle arm: %v"]],
    [manager+"reportSendErrorForFence", ["Failed to send message: %v"]],
    [cli+"backend/backend.(*UnavailableModelError).Error", ["%q is unavailable: %s", "%q is unavailable"]],
    [manager+"sendImmediateMidTurn", ["Failed to send message: %v"]],
    [manager+"applySavedModel", ["%s. Using %q.", "%q is no longer available"]],
    [manager+"warnFlagErrorOnce", ["%s. Ignoring the flag.", "%s. Using %q instead."]],
    [cli+"commands/commands.(*logoutCommand).Execute.func1", ["You are connected to an Enterprise LLM Gateway, so there is no session to log out of.\nTo switch back to signing in, unset %s (or remove gateway configuration from settings) and restart the CLI."]],
    [cli+"entrypoints/entrypoints.launchCLI", ["Project %s not found"]],
    [cli+"entrypoints/entrypoints.maybeLegacyDaemonCleanupWarning", ["Unregistered the deprecated remote-control installer service that was running in the background.\nRun `%s remote-control start` to re-enable background remote control using the supported daemon."]],
  ].map(([name, formats]) => ({name, formats, optional:true})),
  ...[
    [manager+"selectAgentByName", "Agent Not Found", [[5, 2, 8, 56, manager+"addAlert"], [5, 4, 8, 56, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddWarningAlert"]]],
    [manager+"forkOrStartConversation", "Failed to fork current conversation (empty ID returned). Starting fresh conversation.", [[3, 4, 8, 36, manager+"addAlert"], [5, 6, 8, 44, manager+"addAlertForConv"], [3, 4, 8, 12, manager+"AddWarningAlert"]]],
    [manager+"forkOrStartConversation", "Failed to start new conversation.", [[3, 4, 8, 20, manager+"addAlert"], [5, 6, 8, 20, manager+"addAlertForConv"], [3, 4, 8, 12, manager+"AddErrorAlert"]]],
    [manager+"warnMissingAICodeScope", "Sign-in update needed", [[1, 2, 8, 28, manager+"addAlertAtEnd"]]],
    [manager+"warnMissingAICodeScope", "Sign-in update needed", [[7, 2, 8, 52, manager+"addAlert"], [9, 4, 8, 60, manager+"addAlertForConv"], [1, 2, 8, 24, manager+"AddWarningAlert"]]],
    [manager+"warnMissingAICodeScope", "Your sign-in is missing permissions that are now required, so some requests may fail. Run /logout to sign in again.", [[3, 4, 8, 16, manager+"addAlertAtEnd"]]],
    [manager+"warnMissingAICodeScope", "Your sign-in is missing permissions that are now required, so some requests may fail. Run /logout to sign in again.", [[3, 4, 8, 36, manager+"addAlert"], [5, 6, 8, 44, manager+"addAlertForConv"], [3, 4, 8, 12, manager+"AddWarningAlert"]]],
    [manager+"applySessionSettings", "Session Settings Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [manager+"startConversationForSend", "Send Message Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"]]],
    [manager+"startConversationForSendWithFence", "Send Message Error", [[3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [manager+"sendMessageOrSteer", "Send Message Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"]]],
    [manager+"reportSendErrorForFence", "Send Message Error", [[5, 6, 8, -96, manager+"addAlertIf"]]],
    [manager+"sendImmediateMidTurn", "Send Message Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"], [5, 6, 8, 72, manager+"addAlertIf"]]],
    [manager+"sendMessageOrSteer", "Message not sent: ", [[1, 2, -16, 8, "runtime.concatstring2"]]],
    [manager+"reportSendErrorForFence", "Message not sent: ", [[1, 2, -16, 8, "runtime.concatstring2"]]],
    [cli+"backend/backend.FormatEligibilityError", "\n\nRun /logout to sign in with another account.", [[3, 4, 8, 12, "runtime.concatstring2"]]],
    [manager+"sendMessageOrSteer", "Input Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"]]],
    [manager+"sendMessageOrSteerForConv", "Input Error", [[3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [cli+"store/store.NewManager", "Keybindings Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [cli+"model/model.(*RootModel).update.func5", "Keybindings Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [manager+"applySavedModel", ". Please use the /model command to select a valid model.", [[3, 4, 8, 20, "runtime.concatstring2"]]],
    [manager+"initAuth.func1", "Eligibility Check", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [manager+"startStreaming.func16", "Lost connection to agent updates", [[7, 2, 8, 52, manager+"addAlert"], [9, 4, 8, 60, manager+"addAlertForConv"]]],
    [manager+"startStreaming.func16", "Stopped receiving updates for this conversation after repeated errors. The agent may still be running.", [[3, 4, 8, 36, manager+"addAlert"], [5, 6, 8, 44, manager+"addAlertForConv"]]],
    [manager+"startStreamingForFence.func20", "Lost connection to agent updates", [[1, 2, 8, 24, manager+"AddWarningAlert"]]],
    [manager+"startStreamingForFence.func20", "Stopped receiving updates for this conversation after repeated errors. The agent may still be running.", [[3, 4, 8, 12, manager+"AddWarningAlert"]]],
    [manager+"initStatusLine.func1", "Statusline Error", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [cli+"commands/commands.(*logoutCommand).Execute.func1", "Gemini API Key Mode", [[7, 2, 8, 52, manager+"addAlert"], [9, 4, 8, 60, manager+"addAlertForConv"], [1, 2, 8, 24, manager+"AddWarningAlert"]]],
    [cli+"commands/commands.(*logoutCommand).Execute.func1", "You are using the Gemini API directly with GEMINI_API_KEY, so there is no session to log out of.\nTo switch back to signing in, remove \"modelProvider\" from settings.json and restart the CLI.", [[3, 4, 8, 36, manager+"addAlert"], [5, 6, 8, 44, manager+"addAlertForConv"], [3, 4, 8, 12, manager+"AddWarningAlert"]]],
    [cli+"commands/commands.(*logoutCommand).Execute.func1", "Enterprise Gateway Mode", [[5, 2, 8, 56, manager+"addAlert"], [5, 4, 8, 56, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddWarningAlert"]]],
    [cli+"commands/commands.(*logoutCommand).Execute.func1", "ADC Logout Instructions", [[7, 2, 8, 52, manager+"addAlert"], [9, 4, 8, 60, manager+"addAlertForConv"], [1, 2, 8, 24, manager+"AddWarningAlert"]]],
    [cli+"commands/commands.(*logoutCommand).Execute.func1", "You are logged in using Application Default Credentials (ADC).\nTo log out, please run `unset AGY_ADC_AUTH` in your terminal and restart the CLI.", [[3, 4, 8, 36, manager+"addAlert"], [5, 6, 8, 44, manager+"addAlertForConv"], [3, 4, 8, 12, manager+"AddWarningAlert"]]],
    [cli+"model/model.GcpSetupModel.applyLicenseSelection.func1", "License Selection Failed", [[1, 2, -24, 8, manager+"addAlert"], [3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    [cli+"entrypoints/entrypoints.launchCLI", "Project Not Found", [[3, 4, 8, 92, manager+"addAlert"], [3, 4, 8, 84, manager+"addAlertForConv"], [1, 2, 8, 12, manager+"AddWarningAlert"]]],
    [cli+"entrypoints/entrypoints.maybeLegacyDaemonCleanupWarning", "Deprecated Remote-Control Service Removed", [[1, 2, -20, 8, manager+"addAlertAtEnd"]]],
    [cli+"entrypoints/entrypoints.maybeLegacyDaemonCleanupWarning", "Deprecated Remote-Control Service Removed", [[7, 2, 8, 52, manager+"addAlert"], [9, 4, 8, 56, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddWarningAlert"]]],
    [cli+"entrypoints/entrypoints.launchCLI.func10", "Invalid Project", [[1, 2, 8, 28, manager+"addAlertAtEnd"]]],
    [cli+"entrypoints/entrypoints.launchCLI.func10", "The project associated with this conversation is no longer valid.\nUse /fork to continue in a new project.", [[3, 4, 8, 16, manager+"addAlertAtEnd"]]],
    [manager+"acquireConversationPresence", "Conversation already open", [[1, 2, 8, 28, manager+"addAlertAtEnd"]]],
    [manager+"acquireConversationPresence", "When you opened this conversation it was already open in another CLI instance on this machine. Sending messages from both may cause conflicts. Use /fork to continue here separately.", [[3, 4, 8, 16, manager+"addAlertAtEnd"]]],
  ].map(([name, text, layouts]) => noticeLayouts(name, text, layouts)),
  ...[
    [manager+'AddWarning', [[7, 8, 8, 52, manager+'addAlert'], [9, 4, 8, 52, manager+'addAlertForConv'], [1, 2, 8, 12, manager+'AddWarningAlert']]],
    [manager+'WarnUnsandboxedPermissions', [[1, 2, 8, 24, manager+'addAlertAtEnd']]],
  ].map(([name, layouts]) => noticeLayouts(name, 'Warning', layouts)),
  // 1.6.4 extracts single-turn send error reporting into reportSendErrorForFence.
  {name:manager+"sendMessageOrSteerForConv", optional:true, formats:["Failed to send message: %v"],
    resolve:(buffer, metadata, profile) => metadata.functions.has(manager+"reportSendErrorForFence")
      ? {...profile, formats:[]} : profile},
  ...[
    ["Send Message Error", [[3, 4, 8, 36, manager+"addAlertForConv"], [1, 2, -16, 8, manager+"AddErrorAlert"]]],
    ["Message not sent: ", [[1, 2, -16, 8, "runtime.concatstring2"]]],
  ].map(([text, layouts]) => ({
    ...noticeLayouts(manager+"sendMessageOrSteerForConv", text, layouts),
    resolve:(buffer, metadata, profile) => metadata.functions.has(manager+"reportSendErrorForFence")
      ? {...profile, literals:[], verifiedCalls:[]} : relocateStatusLiteralLayouts(buffer, metadata, profile),
  })),
  ...[
    ["Pairing cancelled.", 2],
    ["Pairing is not supported in this mode.", 1],
    ["Remote control is off or still starting up. Run /remote-control on, then try /remote-control pair again.", 1],
    ["Could not reach the local session; try /remote-control pair again.", 2],
    ["The local session rejected the pairing request; try restarting the CLI.", 1],
    ["Couldn't prepare a pairing code; try again.", 1],
  ].map(([text, occurrences]) => ({
    name:commands+"remoteControlPairErrorMessage", optional:true, occurrences,
    resolve:relocateStatusLiteralGroup, literals:[[0, 8, 0, 1, text]],
  })),
  ...[
    [commands+"RemoteControlDisabledOutput", "Remote control is disabled by organization policy.", 0, 1, 8],
    [commands+"RemoteControlDisabledOutput", "Remote control is not enabled for your account.", 0, 1, 8],
    [commands+"(*remoteControlCommand).runPair.func3", "Waiting for remote control to finish starting…", 0, 2, 8],
    [commands+"formatRemoteControlPairOutput", "Pairing code: %s (expires at %s)", 0, 1, 8, 24],
    [commands+"formatRemoteControlPairOutput", "One-time link (don't share in chat; stays in terminal scrollback):", 6, 7, 8, undefined, undefined, 2],
    [commands+"formatRemoteControlPairOutput", "Single-use: using either expires both; requests without a valid code or link are denied. New code: /remote-control pair (replaces the code; earlier unused QR links stay valid until they expire).", 6, 7, 8],
    [commands+"formatRemoteControlPairOutput", "Single-use: using either expires both; requests without a valid code or link are denied.", 6, 7, 8],
    [commands+"formatRemoteControlPairOutput", "New code: /remote-control pair (replaces the code; earlier unused QR links stay valid until they expire).", 6, 7, 8],
    [commands+"remoteControlStatusMessage", "Remote control (Preview)", 1, 0, -4],
    [commands+"remoteControlStatusMessage", "Remote control", 1, 0, -4],
    [commands+"remoteControlStatusMessage", " off for this session.", 3, 4, 8, undefined, [16,"runtime.concatstring2"]],
    [commands+"remoteControlStatusMessage", " on for this session.", 3, 4, 8, undefined, [12,"runtime.concatstring2"]],
    [commands+"remoteControlStatusMessage", "\nHostname: ", 3, 4, 8, undefined, [20,"runtime.concatstring3"]],
    [commands+"remoteControlStatusMessage", "\nRun /remote-control unpair <number> to remove a device.", 3, 4, 8, undefined, [20,"runtime.concatstring2"]],
    [commands+"RemoteControlUnpairResult", "Couldn't unpair %s. Try again, or turn off remote control with /remote-control off.", 0, 1, 8, 24],
    [commands+"RemoteControlUnpairResult", "Unpaired %s.", 0, 1, 8, 24],
    [commands+"RemoteControlUnpairResult", "Unpair isn't available for this account.", 0, 1, 8],
  ].map(([name, text, pr, lr, delta, formatCall, verifiedCall, occurrences]) => ({
    name, optional:true, ...(occurrences ? {occurrences} : {}),
    resolve:relocateStatusLiteralGroup,
    literals:[[0, delta, pr, lr, text, formatCall]],
    ...(verifiedCall ? {verifiedCalls:[verifiedCall]} : {}),
  })),
  ...[
    ["plugin %q from marketplace %q is not installed", 0x58, 0x90, 0x70],
    ["plugin %q is not installed", 0xcc, 0x104, 0xe4],
  ].map(([text, first, second, call]) => ({
    name:cli+"printmode/printmode.formatNotInstalledError", optional:true,
    resolve:relocateStatusLiteralGroup,
    literals:[[first, first + 8, 0, 1, text], [second, second + 8, 3, 4, text]],
    verifiedCalls:[[call, "fmt.errorf"]],
  })),
  ...[
    "the %s tool(s) required approval that headless mode cannot prompt for, so they were auto-denied. Settings allow-rules do not apply; re-run with --dangerously-skip-permissions to auto-approve all tools.",
    "%s required the %s %s that headless mode cannot prompt for, so %s auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. %s)",
    "; the %s tool(s) instead require approval that settings cannot grant",
  ].map(text => noticeLiteral(cli+"printmode/printmode.headlessDenialNotice", text, 2, 3, 8, undefined, [24, "fmt.Fprintf"])),
  // Both "it was" and "a tool" share the 6-byte length in X4; keep their
  // Chinese translations at exactly 6 UTF-8 bytes.
  {name:cli+"printmode/printmode.headlessDenialNotice", optional:true,
    resolve(buffer, metadata, profile) {
      const located = relocateStatusLiteralGroup(buffer, metadata, profile);
      return {...located, sharedLengths:[located.literals[1][1]]};
    },
    literals:[
      [0x508, 0x4e0, 3, 3, "they were", undefined, "cli-headless:"],
      [0x510, 0x4e4, 4, 4, "it was", undefined, "cli-headless:"],
      [0x520, 0x4f0, 3, 3, "permissions", undefined, "cli-headless:"],
      [0x528, 0x4f4, 4, 5, "permission", undefined, "cli-headless:"],
      [0x538, 0x500, 3, 3, "one or more tools", undefined, "cli-headless:"],
      [0x540, 0x4e4, 4, 4, "a tool", undefined, "cli-headless:"],
    ],
    guards:[[0x4e8, 0x9a84c063], [0x4f8, 0x9a85c063], [0x504, 0x9a84c061],
      [0x518, 0x9a84c063], [0x530, 0x9a84c063], [0x548, 0x9a84c060]],
    verifiedCalls:[[0x54c, "runtime.convTstring"]]},
  // Inlined strings.Builder.WriteString reserves 86 bytes before memmove.
  {name:cli+"printmode/printmode.headlessDenialNotice", optional:true,
    resolve(buffer, metadata, profile) {
      const located = relocateStatusLiteralGroup(buffer, metadata, profile);
      return {...located, sharedLengths:[located.literals[0][1]]};
    },
    literals:[[0x6ac, 0x6b4, 1, 2, ". Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools."]],
    guards:[[0x67c, 0x910158c1], [0x68c, 0xd2800ac3]],
    verifiedCalls:[[0x698, "runtime.growslice"]]},
  {name:manager+'applySavedModel', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0,8,4,2,'Warning']], verifiedCalls:[[64,manager+'addAlert']]},
    {literals:[[0,8,4,5,'Warning']], verifiedCalls:[[68,manager+'addAlertForConv']]},
    {literals:[[0,8,4,5,'Warning']], verifiedCalls:[[60,manager+'addAlertForConv']]},
    {literals:[[0,-16,1,2,'Warning']], verifiedCalls:[[-20,'fmt.Sprintf'],[8,manager+'AddWarningAlert']]},
  ]},
  {name:manager+'applySavedModel', optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0,8,5,2,'Warning']], verifiedCalls:[[64,manager+'addAlert']]},
    {literals:[[0,8,5,4,'Warning']], verifiedCalls:[[64,manager+'addAlertForConv']]},
    {literals:[[0,8,5,4,'Warning']], verifiedCalls:[[56,manager+'addAlertForConv']]},
    {literals:[[0,-16,1,2,'Warning']], verifiedCalls:[[-20,'runtime.concatstring2'],[8,manager+'AddWarningAlert']]},
  ]},
  {name:manager+'warnFlagErrorOnce', optional:true, resolve:relocateStatusLiteralGroup,
    literals:[[0,-16,1,2,'Warning'],[0x74,0x64,1,2,'Warning']],
    verifiedCalls:[[8,manager+'warnOnce'],[0x7c,manager+'warnOnce']]},
  noticeLiteral(cli+'printmode/printmode.(*session).warnUnsandboxed', 'warning: %s\n', 2, 3, 8, undefined, [24,'fmt.Fprintf']),
  {name:cli+'backend/backend.ResolveModel', optional:true, resolve:relocateStatusLiteralGroup,
    literals:[[0,8,0,1,unknownModel],[0x38,0x40,3,4,unknownModel]], verifiedCalls:[[24,'fmt.errorf']]},
  ...[
    ['CLI settings (settings.json)', 6],
    ['Shared configuration (config.json)', 7],
    ['Project configuration (project.json)', 7],
  ].map(([text, register]) => noticeLayouts(manager+'unsandboxedRuleSourcesUnlocked', text, [
    [register, register, -8],
    [register, register + 1, 16],
  ])),
  noticeLiteral(manager+'unsandboxedRuleSourcesUnlocked', 'Project configuration (%s)', 0, 1, 8, undefined, [24,'fmt.Sprintf']),
  // Both Builder writes reserve capacity using the source byte counts before
  // copying. Keep those counts and the direct-return header the same length.
  {name:unsandboxedPermissionsWarning, optional:true, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0xb4,0xbc,1,2,invalidPermissions],[0x100,0x108,0,1,invalidPermissions],
      [0x260,0x268,2,3,'    ... and %d more\n'],[0x2f4,0x2fc,1,2,repairPermissions]],
      sharedLengths:[0xbc,0x108,0x2fc],
      guards:[[0x7c,0x910144c1],[0x90,0xd2800a23],[0x2c4,0x910218c1],[0x2d4,0xd28010c3]],
      verifiedCalls:[[0x278,'fmt.Fprintf']]},
    {literals:[[0xb4,0xbc,1,2,invalidPermissions],[0x100,0x108,0,1,invalidPermissions],
      [0x254,0x25c,2,3,'    ... and %d more\n'],[0x2e8,0x2f0,1,2,repairPermissions]],
      sharedLengths:[0xbc,0x108,0x2f0],
      guards:[[0x7c,0x910144c1],[0x90,0xd2800a23],[0x2b8,0x910218c1],[0x2c8,0xd28010c3]],
      verifiedCalls:[[0x26c,'fmt.Fprintf']]},
  ]},
];

export const cliNoticeLiteralProfiles = [
  ...alertProfiles,
  // Match the slash command's terminal output format, leaving its arguments and
  // similarly worded logging calls untouched.
  ...[
    ['(*openCommand).Execute.func4', ['File not found: %s']],
    ['(*modelCommand).Execute.func2', ['Invalid model %q (available: %s)', 'Invalid model %q', 'Model already set to %s']],
    ['runPromptOnModel', ['Model already set to %s']],
    ['(*effortCommand).Execute.func1', ["Effort isn't adjustable for %s.", 'Invalid effort %q (valid: %s)']],
    ['(*pluginCommand).Execute.func1', ['Unknown subcommand %q. Usage: /plugin <%s>']],
    ['(*skillsCommand).Execute.func1', ['Unknown subcommand %q.\n%s']],
    ['(*themeCommand).Execute.func1', ['Unknown color scheme %q (available: %s)']],
  ].map(([name,formats]) => ({name:commands+name, formats, optional:true})),
  noticeLayouts(commands+'(*openCommand).Execute.func3',
    'No workspace active. Please specify absolute path or use /add-dir first.', [
      [2, 3, 8, 20, manager+'addCommandOutputWith'],
      [7, 8, 8, 84, manager+'addCommandOutputWithOptions'],
      [6, 7, 8, 68, manager+'addCommandOutputWithOptions'],
    ]),
  {...noticeLiteral(commands+'(*pluginCommand).Execute.func1', 'Invalid format. ', 1, 2, 8, undefined,
    [12,'runtime.concatstring2']),
    resolve:(buffer, metadata, profile) => metadata.functions.has(commands + 'formatInstalledItem')
      ? {...profile, literals:[], verifiedCalls:[]} : relocateStatusLiteralGroup(buffer, metadata, profile)},
  ...['runPluginInstall', 'runPluginUninstall', 'runPluginToggle'].map(name => ({
    ...noticeLiteral(commands + name, 'Invalid format. ', 1, 2, 8, undefined, [12,'runtime.concatstring2']),
    resolve:(buffer, metadata, profile) => metadata.functions.has(commands + 'formatInstalledItem')
      ? relocateStatusLiteralGroup(buffer, metadata, profile) : {...profile, literals:[], verifiedCalls:[]},
  })),
  // The public method delegates to switchToConversation (1.5.14) or switchToConversationWithFence (1.5.25).
  {name:manager + 'SwitchToConversation', optional:true,
    literals:[[0,8,1,2,'Warning'],[12,20,3,4,'The project associated with this conversation is no longer valid.\nUse /fork to continue in a new project.']],
    verifiedCalls:[[28,manager + 'addAlertAtEnd']],
    resolve(buffer, metadata, profile) {
      const target = [manager + 'switchToConversationInternal', manager + 'switchToConversationWithFence', manager + 'switchToConversation']
        .find(name => metadata.functions.has(name));
      return relocateStatusLiteralGroup(buffer, metadata, target ? {...profile, name:target} : profile);
    }},
  ...[
    [model+'cloudPluginDisconnectedMsg.notice', ['Disconnected %s', 'Disconnected %s from %s']],
    [model+'connectedNotice', ['Connected %s as %s', 'Connected %s']],
    [model+'(*pluginSetupForm).busyNotice', ['Saving and restarting the MCP servers of %s...', 'Enabling %s and starting its MCP servers...']],
    [model+'(*pluginSetupForm).savedNotice', ['%s saved; MCP servers restarted', '%s saved; press space to enable it']],
    [plugins+'SignInNotice', [signInAction]],
    [plugins+'(*Manager).McpSignInNoticeFor', [signInAction, 'If %s, %s.']],
    [plugins+'signInSubject', ['%s %s plugin needs you to sign in to %s']],
    [plugins+'mcpSignInSubject', ['%s %s MCP server needs you to sign in', '%s %s MCP servers need you to sign in']],
  ].map(([name,formats]) => ({name,formats,optional:true})),
  {name:followUp, formats:[' It is disabled pending permission review: its sidecars request permissions. Review the plugin, then run /plugin enable %s.'], optional:true,
    resolve:(buffer, metadata, profile) => metadata.functions.has(cli + 'store/store.(*PluginsManager).PermissionReviewNotice')
      ? {...profile, formats:[]} : profile},
  ...[' It is disabled pending review: it defines lifecycle hooks. Review its hooks in /plugin before enabling.',
    ' It is disabled pending review: it defines lifecycle hooks and its sidecars request permissions. Review it in /plugin before enabling.',
    ' It is disabled pending permission review: its sidecars request permissions. Review it in /plugin before enabling.',
  ].map(text => noticeLiteral(cli + 'store/store.(*PluginsManager).PermissionReviewNotice', text, 0, 1, 8)),
  {name:cli + 'store/store.(*PluginsManager).PermissionReviewNotice', optional:true, occurrences:3,
    resolve:relocateStatusLiteralGroup, literals:[[0, 8, 0, 1, ' It is disabled pending review. Review %s in /plugin before enabling.', 24]]},
  noticeLiteral(nuxRenderer, 'Learn more: ', 1, 2, 8, undefined, [16, 'runtime.concatstring2']),
  noticeLiteral(followUp, ' It is disabled until its MCP servers are configured: open /plugin and turn it on to fill them in.', 0, 1, 8),
  noticeLiteral(model+'(*pluginSetupForm).busyNotice', 'Saving...', 0, 1, 8),
  noticeLiteral(plugins+'SignInNotice', 'The', 0, 1, 8, noticeSyntax, [12, plugins+'signInSubject']),
  noticeLayouts(model+'(*pluginSignIn).render', 'The', [
    [0, 1, 8, 28, plugins+'signInSubject'],
    [0, 1, 8, 24, plugins+'signInSubject'],
  ], noticeSyntax),
  noticeLiteral(plugins+'(*Manager).McpSignInNoticeFor', 'the', 0, 1, 8, noticeSyntax, [24, plugins+'mcpSignInSubject']),
  noticeLiteral(plugins+'SignInNotice', '%s: %s.', 0, 1, 8, noticeSyntax, [24, 'fmt.Sprintf']),
  noticeLiteral(plugins+'signInSubject', 'its MCP server', 8, 8, -32),
  noticeLiteral(plugins+'signInSubject', 'its MCP servers', 8, 8, -32),
  noticeLiteral(plugins+'joinNames', ' and ', 3, 4, 8, noticeSyntax, [20, 'runtime.concatstring3']),
];

function uniqueFunction(metadata, name) {
  const fn = metadata.functions.get(name);
  if (!fn || metadata.ambiguousFunctions?.has(name)) throw new CliCompatibilityError(`CLI 显示入口未找到：${name}`);
  return fn;
}

// Frame size changes move spill slots and stack objects. Match their addressing
// instructions and registers while accepting the compiler-chosen displacement.
const frame = opcode => word => masked(word, 0xffc003ff, opcode);
const frameBase = frame(0x914003fb); // add x27, sp, #imm, lsl #12
const styleObject = [frame(0x914003e0), frame(0x91000000)];
const globalAddress = register => [
  word => masked(word, 0x9f00001f, 0x90000000 | register),
  word => masked(word, 0xffc003ff, 0x91000000 | (register << 5) | register),
];
const call = target => (word, rva) => branchTarget(word, rva) === target.rva;

function findDisplaySite(buffer, fn, pattern, word, {pointerRegister = 6, lengthRegister = 7, replayFirst = true} = {}) {
  let site;
  const contextSize = pattern.length * 4;
  for (let offset = 0; offset + contextSize <= fn.size; offset += 4) {
    const contextFileOffset = fn.fileOffset + offset;
    const matches = pattern.every((expected, i) => {
      const instruction = buffer.readUInt32LE(contextFileOffset + i * 4);
      return typeof expected === 'number' ? instruction === expected : expected(instruction, fn.rva + offset + i * 4);
    });
    if (!matches) continue;
    if (site) throw new CliCompatibilityError(`CLI 显示入口不唯一：${fn.name}`);
    const relativeOffset = offset + pattern.indexOf(word) * 4;
    site = { rva:fn.rva + relativeOffset, fileOffset:fn.fileOffset + relativeOffset,
      word, pointerRegister, lengthRegister, replayFirst, contextFileOffset,
      originalContext:Buffer.from(buffer.subarray(contextFileOffset, contextFileOffset + contextSize)) };
  }
  if (!site) throw new CliCompatibilityError(`CLI 显示布局已变化：${fn.name}`);
  return site;
}

function contentEntries(dictionary, prefix) {
  const strings = dictionary?.strings ?? dictionary;
  if (!strings || typeof strings !== 'object') throw new TypeError('CLI UI translations must be an object');
  return Object.entries(strings).filter(([key, value]) => key.startsWith(prefix) &&
    key.length > prefix.length && typeof value === 'string' && value.length > 0)
    .map(([key, translated]) => {
      const original = key.slice(prefix.length);
      return {original, translated, sourceLength:Buffer.byteLength(original)};
    });
}

/** NUX title/body are system UI fields; their source object and ID stay intact. */
export function collectCliNoticeDisplayStrings(buffer, dictionary, metadata = inspectNativeBinary(buffer)) {
  const fn = uniqueFunction(metadata, nuxRenderer), setStyle = uniqueFunction(metadata, styleSetter);
  const growSlice = uniqueFunction(metadata, 'runtime.growslice');
  const titleLoad = 0xa9449ca6, bodyLoad = 0xa9401cc6;
  let title, body;
  try {
    // Follow ConversationModel -> Store.nux -> current NUX -> Title in x6/x7,
    // through its nil/default branches to the first style call. x9..x17 are free.
    title = findDisplaySite(buffer, fn, [
      frameBase, frame(0xf9400365), 0xf94000a5, 0xf94000a5,
      word => masked(word, 0xffc003ff, 0x910000bb), // add x27, x5, #Store.nux
      0xa9401b65, 0xb5000066, 0xaa1f03e5, 0x14000002, 0xf94000a5, 0xb4000065,
      titleLoad, 0x14000003, 0xaa1f03e7, 0xaa1f03e6, frameBase, frame(0xf9000365),
      0xb50000a7, 0xaa1f03e0, 0xaa1f03e4, 0xaa1f03e1, 0x14000047, frameBase,
      frame(0xf9000366), frameBase, frame(0xf9000367), ...styleObject, 0xd2800144,
      0xa8817c1f, 0xa8817c1f, 0xa8817c1f, 0xa8817c1f, 0xd1000484, 0xb5ffff64,
      0xf900001f, ...styleObject, 0xb24003e1, ...globalAddress(2), ...globalAddress(3), call(setStyle),
    ], titleLoad);
    // Reload the very same NUX saved by the title path, read Body's optional
    // string into x6/x7, then append it to the rendered card's slice.
    const savedBase = buffer.readUInt32LE(title.fileOffset + 16);
    const savedStore = buffer.readUInt32LE(title.fileOffset + 20);
    body = findDisplaySite(buffer, fn, [
      savedBase, (savedStore | 0x00400000) >>> 0, 0xb27f03e0, 0xb24003e1,
      0xb40000a5, 0xf9402ca6, 0xb4000066, bodyLoad, 0x14000003,
      0xaa1f03e7, 0xaa1f03e6, 0xb4000407, 0x91000421, 0xeb01001f, 0x54000262,
      frameBase, frame(0xf9000366), frameBase, frame(0xf9000367),
      0xaa0003e2, 0xb24003e3, 0xaa0403e0, ...globalAddress(4), call(growSlice),
    ], bodyLoad);
  } catch (error) {
    if (!(error instanceof CliCompatibilityError)) throw error;
    // 1.6.0+ uses a compact (<4 KiB) stack frame without split x27 bases.
    title = findDisplaySite(buffer, fn, [
      frame(0xf94003e5),
      word => masked(word, 0xffc003ff, 0x910000bb), // add x27, x5, #Store.nux
      0xa9401b65, word => masked(word, 0xff00001f, 0xb4000006),
      0xf94000a5, 0xb4000065, titleLoad, 0x14000003,
      0xaa1f03e7, 0xaa1f03e6, frame(0xf90003e5),
      0xb50000a7, 0xaa1f03e0, 0xaa1f03e4, 0xaa1f03e1,
      word => masked(word, 0xfc000000, 0x14000000),
      frame(0xf90003e6), frame(0xf90003e7), frame(0x910003e0), 0xd2800144,
      0xa8817c1f, 0xa8817c1f, 0xa8817c1f, 0xa8817c1f, 0xd1000484, 0xb5ffff64,
      0xf900001f, frame(0x910003e0), 0xb24003e1, ...globalAddress(2), ...globalAddress(3), call(setStyle),
    ], titleLoad);
    const savedStore = buffer.readUInt32LE(title.fileOffset + 16);
    body = findDisplaySite(buffer, fn, [
      (savedStore | 0x00400000) >>> 0, 0xb27f03e0, 0xb24003e1,
      0xb40000a5, 0xf9402ca6, 0xb4000066, bodyLoad, 0x14000003,
      0xaa1f03e7, 0xaa1f03e6, word => masked(word, 0xff00001f, 0xb4000007),
      0x91000421, 0xeb01001f, word => masked(word, 0xff00001f, 0x54000002),
      frame(0xf90003e6), frame(0xf90003e7),
      0xaa0003e2, 0xb24003e3, 0xaa0403e0, ...globalAddress(4), call(growSlice),
    ], bodyLoad);
  }
  const entries = contentEntries(dictionary, noticePrefix);
  return { imageBase:metadata.imageBase, entries, sites:[title, body], matchContent:true };
}

/** Translate recognized service errors as the terminal transcript adds its warning prefix. */
export function collectCliErrorDisplayStrings(buffer, dictionary, metadata = inspectNativeBinary(buffer)) {
  const entries = contentEntries(dictionary, 'cli-error:');
  const plan = {imageBase:metadata.imageBase, entries, sites:[], matchContent:true};
  if (!entries.length) return plan;
  const errorMessage = uniqueFunction(metadata, cli + 'steps/steps.ErrorMessage');
  const concat = uniqueFunction(metadata, 'runtime.concatstring2');
  const errorStep = metadata.functions.get(cli + 'render/render.renderErrorStep');
  if (errorStep && !metadata.ambiguousFunctions?.has(errorStep.name)) {
    // 1.5.29+ moves error step rendering to renderErrorStep and selects
    // between override text and ErrorMessage into X3/X4 via CSEL.
    const selectPtr = 0x9a8010a3;
    const head = [call(errorMessage), word => masked(word, 0xff00001f, 0xb4000001),
      frame(0x910003fb), frame(0x9140037b), 0xa9401b65];
    const tail = [0xf10000df, 0x9a8110c4, selectPtr,
      0xaa1f03e0, ...globalAddress(1), 0xb27e03e2, call(concat)];
    try {
      // 1.6.2+ elides the two stack-zeroing instructions before CMP X6, #0.
      plan.sites.push(findDisplaySite(buffer, errorStep, [...head, ...tail],
        selectPtr, {pointerRegister:3, lengthRegister:4, replayFirst:true}));
    } catch (error) {
      if (!(error instanceof CliCompatibilityError)) throw error;
      plan.sites.push(findDisplaySite(buffer, errorStep, [...head, frame(0x910003fb), 0xa9007f7f, ...tail],
        selectPtr, {pointerRegister:3, lengthRegister:4, replayFirst:true}));
    }
    return plan;
  }
  const fn = uniqueFunction(metadata, cli + 'render/render.stepContent');
  // The error message is also used by machine-readable output. Here X0/X1
  // hold the text just before it is copied into the terminal's concatenation.
  const copyText = 0xaa0003e3;
  plan.sites.push(findDisplaySite(buffer, fn, [
    call(errorMessage), 0xb4000ae1, frame(0x910003fb), frame(0x9140037b), 0xa9007f7f,
    0xb27e03e2, copyText, 0xaa0103e4, 0xaa1f03e0, ...globalAddress(1), call(concat),
  ], copyText, {pointerRegister:0, lengthRegister:1, replayFirst:false}));
  return plan;
}

/** Match known system announcement text, including its server-owned heap string. */
export function applyCliNoticeDisplayStrings(buffer, plan, options) {
  return applyCliContentDisplayStrings(buffer, plan, options);
}
