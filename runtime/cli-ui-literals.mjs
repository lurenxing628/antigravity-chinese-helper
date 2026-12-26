import { relocateStatusLiteralGroup, relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';
import { CliCompatibilityError } from './cli-compatibility.mjs';
import { inspectNativeBinary } from './backend-metadata.mjs';
import { pageAddress, stringLengthImmediate } from './cli-localization.mjs';

const modelPrefix = 'google3/third_party/jetski/cli/model/model.';
const agentViewPrefix = 'google3/third_party/jetski/cli/agentview/agentview.';
const agentViewDigestPrefix = 'google3/third_party/jetski/cli/agentview/digest/digest.';
const agentViewTuiPrefix = 'google3/third_party/jetski/cli/agentview/tui/tui.';
const keyboardHintView = 'google3/third_party/jetski/cli/layout/layout.Column.renderKeyboardHints';
const styleRender = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';
const inlineStyleRender = agentViewTuiPrefix + '(*inlineStyle).render';
const inlineStyleWriteTo = agentViewTuiPrefix + '(*inlineStyle).writeTo';
const labeledInline = agentViewTuiPrefix + 'labeledInline';
const labeledCommand = agentViewTuiPrefix + 'labeledCommand';
const masked = (word, mask, expected) => ((word & mask) >>> 0) === (expected >>> 0);
// Commands, locations and checkbox marks retain their literal spelling.
const displayedVerbatim = /^(?:https?:\/\/\S+|\[x\]|\/[a-z][\w-]*|~\/(?:[\w.+-]+\/)*[\w.+-]+)$/;
// Never localize control-character probe strings (e.g. newInlineStyle's "\x00a b\x01").
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

// Go emits a stack address in one or two ADDs, depending on the frame size.
function stackAddress(word, offset, register) {
  const displacement = instruction => ((instruction >>> 10) & 4095) * ((instruction & 0x400000) ? 4096 : 1);
  const first = word(offset);
  if (!masked(first, 0xff8003ff, 0x910003e0 | register)) return null;
  const second = word(offset + 4);
  if (masked(second, 0xff8003ff, 0x91000000 | (register << 5) | register)) {
    return {value:displacement(first) + displacement(second), next:offset + 8};
  }
  return {value:displacement(first), next:offset + 4};
}

function matchStyleCopy(word, offset, dst, src) {
  const copy = [
    0xd2800158, 0xacc14410 | (src << 5), 0xac814410 | (dst << 5),
    0xacc14410 | (src << 5), 0xac814410 | (dst << 5),
    0xd1000718, 0xb5ffff78, 0xf9400019 | (src << 5), 0xf9000019 | (dst << 5),
  ];
  return copy.every((expected, index) => word(offset + index * 4) === (expected >>> 0))
    ? offset + copy.length * 4 : null;
}

// Validate address/load/nil-check/spill setup before the first stage of a
// two-stage Lip Gloss style copy without reading the literal registers or tuple.
function safeStylePreCopy(word, start, end, pointer, length, tupleValue, dst1, src1) {
  let ptrDead = false, lenDead = false;
  const readsSafe = reg => (reg !== pointer || ptrDead) && (reg !== length || lenDead);
  const markWritten = reg => {
    if (reg === pointer) ptrDead = true;
    if (reg === length) lenDead = true;
  };
  for (let at = start; at < end; at += 4) {
    const ins = word(at), rd = ins & 31, rn = (ins >>> 5) & 31, rm = (ins >>> 16) & 31;
    if (masked(ins, 0xff8003e0, 0x910003e0)) {
      markWritten(rd);
    } else if (masked(ins, 0xff800000, 0x91000000)) {
      if (!readsSafe(rn)) return false;
      markWritten(rd);
    } else if (masked(ins, 0xffc003e0, 0xf94003e0)) {
      const disp = ((ins >>> 10) & 0xfff) * 8;
      if (disp >= tupleValue && disp < tupleValue + 16) return false;
      markWritten(rd);
    } else if (masked(ins, 0xffc00000, 0xf9400000)) {
      if (!readsSafe(rn)) return false;
      markWritten(rd);
    } else if (masked(ins, 0xffc003e0, 0xf90003e0)) {
      const disp = ((ins >>> 10) & 0xfff) * 8;
      if (disp >= tupleValue && disp < tupleValue + 16) return false;
      if (!readsSafe(rd)) return false;
    } else if (masked(ins, 0xffc00000, 0xf9000000)) {
      if (!readsSafe(rn) || !readsSafe(rd)) return false;
    } else if (masked(ins, 0xffc0001f, 0x3980001b)) {
      if (!readsSafe(rn)) return false;
    } else if (masked(ins, 0xff800000, 0xd2800000) || masked(ins, 0xff800000, 0xf2800000)) {
      markWritten(rd);
    } else if (masked(ins, 0xffe0fc00, 0x8b000000)) {
      if (!readsSafe(rn) || !readsSafe(rm)) return false;
      markWritten(rd);
    } else {
      return false;
    }
  }
  return readsSafe(dst1) && readsSafe(src1);
}

// Follow one literal into a one-element []string on the stack. The intervening
// copy (single-stage or two-stage via a stack temporary) passes the Lip Gloss
// style by value, then Style.Render receives that same []string. Neither
// literal register is read by any other consumer before the call.
function displayedLiteral(buffer, fn, offset, metadata, rodata, render) {
  const word = relative => relative + 4 <= fn.size ? buffer.readUInt32LE(fn.fileOffset + relative) : 0;
  const page = word(offset), pointer = page & 31;
  if (pointer > 7 || !masked(page, 0x9f000000, 0x90000000)) return null;
  const add = word(offset + 4);
  if (!masked(add, 0xffc003ff, 0x91000000 | (pointer << 5) | pointer)) return null;
  const lengthWord = word(offset + 8), length = lengthWord & 31;
  if (length > 7 || length === pointer) return null;
  const sourceLength = stringLengthImmediate(lengthWord, length);
  if (!sourceLength) return null;
  const tuple = stackAddress(word, offset + 12, 27);
  if (!tuple || word(tuple.next) !== (0xa9000360 | (length << 10) | pointer) >>> 0) return null;
  if (tuple.value < 656) return null;

  let callOffset = null;
  const limit = Math.min(fn.size - 12, tuple.next + 160);
  for (let at = tuple.next + 4; at <= limit; at += 4) {
    const ins = word(at);
    if ((ins >>> 26) === 0x25 || (ins >>> 26) === 0x05) break;
    const argument = stackAddress(word, at, 0);
    if (!argument || argument.value !== tuple.value) continue;
    if (stringLengthImmediate(word(argument.next), 1) !== 1 || word(argument.next + 4) !== 0xaa0103e2) continue;
    const callAt = argument.next + 8, call = word(callAt);
    if (call >>> 26 !== 0x25 || fn.rva + callAt + (call << 6 >> 6) * 4 !== render.rva) continue;

    const finalCopy = at - 36;
    if (finalCopy < tuple.next + 4) break;
    const dst2 = (word(finalCopy + 8) >>> 5) & 31, src2 = (word(finalCopy + 4) >>> 5) & 31;
    if (dst2 > 7 || src2 > 7 || dst2 === src2 || matchStyleCopy(word, finalCopy, dst2, src2) !== at) break;

    const destination = stackAddress(word, tuple.next + 4, dst2);
    const style = destination && destination.value === 8 ? stackAddress(word, destination.next, src2) : null;
    if (style && style.next === finalCopy && (tuple.value >= style.value + 648 || style.value >= tuple.value + 16)) {
      callOffset = callAt;
      break;
    }

    let firstCopy = -1;
    for (let cursor = tuple.next + 4; cursor < finalCopy; cursor += 4) {
      if (word(cursor) === 0xd2800158) { firstCopy = cursor; break; }
    }
    if (firstCopy < 0) break;
    const dst1 = (word(firstCopy + 8) >>> 5) & 31, src1 = (word(firstCopy + 4) >>> 5) & 31;
    if (dst1 > 7 || src1 > 7 || dst1 === src1) break;
    const afterFirst = matchStyleCopy(word, firstCopy, dst1, src1);
    const dest2 = afterFirst ? stackAddress(word, afterFirst, dst2) : null;
    const src2Addr = dest2 && dest2.value === 8 ? stackAddress(word, dest2.next, src2) : null;
    if (!src2Addr || src2Addr.next !== finalCopy ||
        (tuple.value < src2Addr.value + 648 && src2Addr.value < tuple.value + 16)) break;
    if (!safeStylePreCopy(word, tuple.next + 4, firstCopy, pointer, length, tuple.value, dst1, src1)) break;
    callOffset = callAt;
    break;
  }
  if (callOffset === null) return null;

  const pointerPc = metadata.imageBase + fn.rva + offset;
  const address = pageAddress(page, pointerPc) + ((add >>> 10) & 4095);
  if (address < rodata.address || address + sourceLength > rodata.address + rodata.size) return null;
  const fileOffset = rodata.fileOffset + address - rodata.address, pointerFileOffset = fn.fileOffset + offset;
  return {kind:'literal', functionName:fn.name, pointerPc, pointerRegister:pointer, lengthRegister:length,
    original:buffer.toString('utf8', fileOffset, fileOffset + sourceLength), sourceLength,
    pointerFileOffset, lengthFileOffset:pointerFileOffset + 8, contextFileOffset:pointerFileOffset,
    originalContext:Buffer.from(buffer.subarray(pointerFileOffset, fn.fileOffset + callOffset + 4))};
}

// Agent View's inlineStyle.render(text) and inlineStyle.writeTo(b, text) only
// emit ANSI-styled display text; literal loads immediately precede the BL.
function inlineStyleLiteral(buffer, fn, offset, metadata, rodata, renderFn, writeToFn) {
  const word = relative => relative + 4 <= fn.size ? buffer.readUInt32LE(fn.fileOffset + relative) : 0;
  const page = word(offset), pointer = page & 31;
  if ((pointer !== 1 && pointer !== 2) || !masked(page, 0x9f000000, 0x90000000)) return null;
  const add = word(offset + 4);
  if (!masked(add, 0xffc003ff, 0x91000000 | (pointer << 5) | pointer)) return null;
  const length = pointer + 1;
  const sourceLength = stringLengthImmediate(word(offset + 8), length);
  if (!sourceLength) return null;
  const call = word(offset + 12);
  if (call >>> 26 !== 0x25) return null;
  const target = fn.rva + offset + 12 + (call << 6 >> 6) * 4;
  const expected = pointer === 1 ? renderFn?.rva : writeToFn?.rva;
  if (expected === undefined || target !== expected) return null;

  const pointerPc = metadata.imageBase + fn.rva + offset;
  const address = pageAddress(page, pointerPc) + ((add >>> 10) & 4095);
  if (address < rodata.address || address + sourceLength > rodata.address + rodata.size) return null;
  const fileOffset = rodata.fileOffset + address - rodata.address, pointerFileOffset = fn.fileOffset + offset;
  return {kind:'literal', functionName:fn.name, pointerPc, pointerRegister:pointer, lengthRegister:length,
    original:buffer.toString('utf8', fileOffset, fileOffset + sourceLength), sourceLength,
    pointerFileOffset, lengthFileOffset:pointerFileOffset + 8, contextFileOffset:pointerFileOffset,
    originalContext:Buffer.from(buffer.subarray(pointerFileOffset, fn.fileOffset + offset + 16))};
}

// Agent View's labeledInline / labeledCommand format dock rows for display only.
// Collect literal label (X1/X2) and body (X3/X4) arguments set right before BL.
function labeledDockLiterals(buffer, fn, metadata, rodata, targets) {
  const word = relative => relative + 4 <= fn.size ? buffer.readUInt32LE(fn.fileOffset + relative) : 0;
  const hits = [];
  for (let callOffset = 12; callOffset + 4 <= fn.size; callOffset += 4) {
    const call = word(callOffset);
    if (call >>> 26 !== 0x25) continue;
    const target = fn.rva + callOffset + (call << 6 >> 6) * 4;
    if (!targets.has(target)) continue;
    for (const pointer of [1, 3]) {
      const length = pointer + 1;
      for (let at = callOffset - 12; at >= Math.max(0, callOffset - 40); at -= 4) {
        const ins = word(at);
        if ((ins >>> 26) === 0x25 || (ins >>> 26) === 0x05) break;
        if (!masked(ins, 0x9f00001f, 0x90000000 | pointer)) continue;
        const add = word(at + 4);
        if (!masked(add, 0xffc003ff, 0x91000000 | (pointer << 5) | pointer)) continue;
        const sourceLength = stringLengthImmediate(word(at + 8), length);
        if (!sourceLength) continue;
        // Verify no intervening branch/call or overwrite of pointer/length before BL.
        let clean = true;
        for (let check = at + 12; check < callOffset; check += 4) {
          const mid = word(check), top = mid >>> 26, rd = mid & 31;
          if (top === 0x25 || top === 0x05 || top === 0x15 || (mid >>> 24) === 0xb4 || (mid >>> 24) === 0xb5 ||
              (mid >>> 24) === 0x34 || (mid >>> 24) === 0x35 || (mid >>> 24) === 0x54) {
            clean = false; break;
          }
          const isStore = masked(mid, 0x3b000000, 0x39000000) && ((mid >>> 22) & 3) === 0 ||
            masked(mid, 0x3a000000, 0x28000000) && !((mid >>> 22) & 1);
          if (!isStore && (rd === pointer || rd === length)) { clean = false; break; }
        }
        if (!clean) break;
        const pointerPc = metadata.imageBase + fn.rva + at;
        const address = pageAddress(ins, pointerPc) + ((add >>> 10) & 4095);
        if (address < rodata.address || address + sourceLength > rodata.address + rodata.size) break;
        const fileOffset = rodata.fileOffset + address - rodata.address, pointerFileOffset = fn.fileOffset + at;
        hits.push({kind:'literal', functionName:fn.name, pointerPc, pointerRegister:pointer, lengthRegister:length,
          original:buffer.toString('utf8', fileOffset, fileOffset + sourceLength), sourceLength,
          pointerFileOffset, lengthFileOffset:pointerFileOffset + 8, contextFileOffset:pointerFileOffset,
          originalContext:Buffer.from(buffer.subarray(pointerFileOffset, fn.fileOffset + callOffset + 4))});
        break;
      }
    }
  }
  return hits;
}

const uiLiteral = (name, text, pointer, { lengthOffset = 8, length = pointer + 1, format, calls = [], guards = [], occurrences, namespace } = {}) => ({
  name, optional:true, occurrences,
  literals:[[0, lengthOffset, pointer, length, text, format, namespace]],
  verifiedCalls:calls, guards,
});

// Relocated display-only profiles for new 1.6.0 interactive TUI panels whose
// text is formatted, concatenated or wrapped rather than passed directly to
// Lip Gloss Style.Render. All profiles are optional so older binaries stay clean.
const botsView = modelPrefix + 'BotsModel.View';
const botsHeader = modelPrefix + 'BotsModel.RenderHeader';
const botsRow = modelPrefix + 'BotsModel.renderBotRow';
const botsToggleHide = modelPrefix + 'BotsModel.toggleHideSelectedBot';
const memoryCopy = modelPrefix + 'memoryPanelCopy';
const unpairContent = modelPrefix + 'UnpairPanelModel.renderContent';
const compCard = modelPrefix + '(*computerPermissionsCard).';
const settingsAskBar = modelPrefix + 'SettingsModel.renderAskSearchBar';
const settingsExplain = modelPrefix + 'SettingsModel.explainCardLines';
const settingsFieldLines = modelPrefix + 'SettingsModel.renderFieldLinesWithLimit';
const avListLine = agentViewTuiPrefix + '(*List).line';
const avListView = agentViewTuiPrefix + '(*List).View';
const avModel = agentViewTuiPrefix + '(*Model).';
const avDigest = agentViewTuiPrefix + 'buildDigest';
const avConcat2 = 'runtime.concatstring2';
const avConcat3 = 'runtime.concatstring3';
const avConcat4 = 'runtime.concatstring4';
const avConcat5 = 'runtime.concatstring5';
const ansiStringWidth = 'google3/third_party/golang/github_com/charmbracelet/x/ansi/v/v0/ansi.stringWidth';

const uiLiteralProfiles = [
  // Bots panel (/bots) & Bot decisions (1.6.2+)
  uiLiteral(botsHeader, 'Manage on web: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  {name:botsHeader, optional:true, verifiedCalls:[[8, avConcat3]],
    skipWhen:metadata => !metadata.functions.has(modelPrefix + 'BotsModel.botsCreateHintVisible'),
    literals:[
      [0, -28, 1, 2, 'Web: '], [-16, -8, 5, 6, '  ·  New: /bots <what you want>'],
    ]},
  ...[
    ['provisioning', 12], ['sleeping', 8], ['failed', 6], ['updating', 8], ['disabled', 8],
  ].map(([text]) => uiLiteral(botsRow, text, 9, {lengthOffset:-4, length:8})),
  uiLiteral(botsRow, '[%d decisions]', 0, {format:24}),
  {name:botsView, optional:true, verifiedCalls:[[24, avConcat3]], literals:[
    [0, 8, 1, 2, 'Failed to load bots: '], [12, 20, 5, 6, ' (press r to retry)'],
  ]},
  {...uiLiteral(botsView, 'or visit ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
    skipWhen:metadata => !metadata.functions.has(modelPrefix + 'BotsModel.botsCreateHintVisible')},
  uiLiteral(botsView, 'No bots yet. Create one at ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(botsView, '%s%d hidden', 0, {format:28}),
  {name:botsView, optional:true, guards:[[-4, 0x9a820021], [16, 0x9a830040]], verifiedCalls:[[20, 'runtime.convTstring']], literals:[
    [0, -12, 2, 1, 'shared bot'], [8, -8, 3, 2, 'shared bots'],
  ]},
  uiLiteral(botsView, '+ Show %d new %s', 0, {format:28}),
  uiLiteral(botsToggleHide, 'Hidden by hideNonAdmin in settings.json.', 1, {calls:[[24, modelPrefix + '(*BotsModel).adjustScroll']]}),
  uiLiteral(botsToggleHide, 'Cleared per-bot hide for %s; still hidden by hideNonAdmin in settings.json.', 0, {format:24}),
  uiLiteral(modelPrefix + 'BotsModel.Update.func2', 'Exited /bots command', 6, {calls:[[68, 'google3/third_party/jetski/cli/store/store.(*Manager).addCommandOutputWithOptions']]}),
  ...['Thread needs reply', 'Connector authorization', 'Thread decision'].map(text =>
    uiLiteral(modelPrefix + 'BotDecisionModel.View', text, 4, {lengthOffset:-4, length:3})),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Includes attachments or longer history — open in browser for full context.', 0, {calls:[[20, modelPrefix + 'renderBotDecisionLine']]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '[Review] ', 1, {calls:[[24, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '[Approval] ', 1, {calls:[[24, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', 'Due ', 1, {calls:[[20, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Surface: ', 1, {calls:[[12, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', ' · Sources: ', 3, {calls:[[32, avConcat3]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Connector authorization must be reviewed in the browser.', 0, {calls:[[20, modelPrefix + 'renderBotDecisionLine']]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Open in browser: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Failed to send reply: ', 1, {calls:[[12, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Sending reply to thread...', 0, {calls:[[20, modelPrefix + 'renderBotDecisionLine']]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Preview: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(modelPrefix + 'BotDecisionModel.View', '  Your reply:', 0, {calls:[[20, modelPrefix + 'renderBotDecisionLine']]}),
  uiLiteral(modelPrefix + 'botDecisionHintLine', '↑/↓ select', 6),
  uiLiteral(modelPrefix + 'botDecisionHintLine', '1-%d quick pick', 0, {format:24}),
  uiLiteral(modelPrefix + 'botDecisionHintLine', '←/→ switch thread', 7, {lengthOffset:-32, length:7}),
  uiLiteral(modelPrefix + 'botDecisionHintLine', 'enter send reply · esc cancel write-in', 0),
  uiLiteral(modelPrefix + 'botDecisionRows', 'Reply... (write-in)', 1),
  uiLiteral(modelPrefix + 'botDecisionRows', 'Acknowledge (👍)', 1),
  uiLiteral(modelPrefix + 'botDecisionRows', 'Mark done (✅)', 1, {length:3}),
  uiLiteral(modelPrefix + 'botDecisionRows', ' (Recommended)', 3, {calls:[[12, avConcat2]]}),
  {name:modelPrefix + 'styledDeferredBotDecisionsStatus', optional:true, guards:[[-4, 0x9a820021], [16, 0x9a830040]], verifiedCalls:[[20, 'runtime.convTstring']], literals:[
    [0, -12, 2, 1, 'pending decision'], [8, -8, 3, 2, 'pending decisions'],
  ]},
  uiLiteral(modelPrefix + 'styledDeferredBotDecisionsStatus', ' to review', 5, {calls:[[24, avConcat3]]}),
  ...['Reply to continue /bots setup (type cancel to exit)',
    'Reply to continue /bots setup (Esc to exit)',
    'Setting up bot… (Esc to cancel)'].map(text => ({
    ...uiLiteral(modelPrefix + 'PromptModel.getPlaceholderText', text, 0),
    skipWhen:metadata => !metadata.functions.has(modelPrefix + 'BotsModel.botsCreateHintVisible'),
  })),
  uiLiteral(modelPrefix + 'AskQuestionModel.renderQuestion', 'Later', 4, {lengthOffset:20, length:5}),
  {...uiLiteral('google3/third_party/jetski/cli/store/store.permissionHeader', 'Desktop foreground', 0),
    skipWhen:metadata => !metadata.functions.has('google3/third_party/jetski/cli/render/render.ToolDisplayName')},
  ...['Enter a message to send to %s', 'Failed to send message to %s: bots are unavailable',
    'Sending message to %s...', 'Sent message to %s: %s', 'Sent message to %s: %s (%d attachment(s))',
    'Sent %d attachment(s) to %s'].map(text =>
    uiLiteral('google3/third_party/jetski/cli/store/store.(*Manager).HandleBotMentionInput', text, 0, {format:24})),
  uiLiteral('google3/third_party/jetski/cli/store/store.(*Manager).HandleBotMentionInput', 'Failed to send message to %s: %s', 0, {format:24, occurrences:3}),
  uiLiteral('google3/third_party/jetski/cli/commands/commands.formatInstalledItem', ' from %q', 0, {format:24}),
  uiLiteral('google3/third_party/jetski/cli/commands/commands.formatInstalledItem', 'Installed plugin %q from %q, replacing the %q plugin that was already installed%s.', 0, {format:24}),
  uiLiteral('google3/third_party/jetski/cli/commands/commands.formatInstalledItem', 'Successfully installed plugin %q from %q.', 0, {format:24, occurrences:2}),
  uiLiteral('google3/third_party/jetski/cli/commands/commands.recordAndReportBulkInstall', 'Failed to install plugin %q: %v', 0, {format:24}),
  ...['No plugins found at %q.', 'Failed to query marketplace %q: %v'].map(text => ({
    ...uiLiteral('google3/third_party/jetski/cli/commands/commands.runPluginInstall', text, 0, {format:24}),
    skipWhen:metadata => !metadata.functions.has('google3/third_party/jetski/cli/commands/commands.formatInstalledItem'),
  })),
  ...['Installing plugin %q from %q...', 'Installing plugin %q...', 'Installing plugin from %q...', 'Fetching plugin from %q...'].map(text =>
    uiLiteral('google3/third_party/jetski/cli/commands/commands.runPluginInstall.func3', text, 0, {format:24})),
  {...uiLiteral('google3/third_party/jetski/cli/commands/commands.pathLikeHint', ' Only "install" accepts a URL; this takes an installed plugin\'s name. Run "/plugin list" to see the installed names.', 0),
    skipWhen:metadata => !metadata.functions.has('google3/third_party/jetski/cli/commands/commands.formatInstalledItem')},

  // Memory confirmation panel & settings (/memory)
  uiLiteral(memoryCopy, 'This permanently deletes all saved local memory files for project %q. Global and other project memories are kept. This cannot be undone.', 0, {format:24}),
  uiLiteral(memoryCopy, '⚠ Clear project saved memories?', 0, {occurrences:2}),
  uiLiteral(memoryCopy, 'This permanently deletes all saved local memory files for this project. Global and other project memories are kept. This cannot be undone.', 2),
  uiLiteral(memoryCopy, 'Clear project', 4, {occurrences:2}),
  uiLiteral(memoryCopy, '⚠ Clear all saved memories?', 0),
  uiLiteral(memoryCopy, 'This permanently deletes all saved local memory files across global and all project scopes. This cannot be undone.', 2),
  uiLiteral(memoryCopy, 'Clear all', 4),
  uiLiteral(memoryCopy, '⚠ Clear global saved memories?', 0),
  uiLiteral(memoryCopy, 'This permanently deletes all saved local memory files in the global scope. Project memories are kept. This cannot be undone.', 2),
  uiLiteral(memoryCopy, 'Clear global', 4),
  {...uiLiteral(modelPrefix + 'bindMemorySettingField', ' Memory is off for the current conversation; run /memory on to resume in this chat.', 3, {calls:[[12, avConcat2]]}),
    skipWhen:metadata => !metadata.functions.has('google3/third_party/jetski/cli/commands/commands.(*memoryCommand).Execute')},
  uiLiteral(modelPrefix + 'bindMemorySettingField', ' Overridden for this session by --disable-memory; changes apply to other sessions.', 3, {calls:[[12, avConcat2]]}),
  uiLiteral(modelPrefix + 'bindMemorySettingField.func2', ' (overridden by --disable-memory)', 0, {guards:[[12, 0xd65f03c0]]}),
  uiLiteral(modelPrefix + 'bindMemoryManageField.func2', 'Disabled for this session by --disable-memory.', 0, {guards:[[12, 0xd65f03c0]]}),
  uiLiteral(modelPrefix + 'memorySettingFields', 'Read and save memories across local chats.', 1, {length:3, guards:[[12, 0xa9020c01]]}),
  uiLiteral(modelPrefix + 'memorySettingFields', 'Stop reading and saving memories on the next turn. Saved files are kept until deleted.', 1, {length:3, guards:[[12, 0xa9078c01]]}),
  uiLiteral(modelPrefix + 'memorySettingFields.func1', 'Managed by the enabled memory plugin. Disable the memory plugin in /plugin to use built-in memory.', 0),
  uiLiteral(modelPrefix + 'memorySettingFields.func2', 'Warning: %s could not be parsed; memory is disabled until the file is fixed.', 0, {format:24}),
  uiLiteral(modelPrefix + 'memorySettingFields.func7', 'Turn on Memory to manage saved memories.', 0),
  uiLiteral(modelPrefix + 'terminalTitleField.func3', ' (/title off)', 0, {guards:[[12, 0xd65f03c0]]}),
  uiLiteral(modelPrefix + 'terminalTitleField.func3', ' (custom script)', 0, {guards:[[12, 0xd65f03c0]]}),
  uiLiteral('google3/third_party/jetski/cli/audio/audio.PlaybackUnavailableHint', 'No audio output device found. Connect speakers or headphones and make sure an output device is enabled in the system sound settings.', 0, {guards:[[12, 0xd65f03c0]]}),
  uiLiteral('google3/third_party/jetski/cli/live/live.unavailableText', "Live mode needs the CLI's in-process language server.", 0, {guards:[[20, 0xd65f03c0]]}),
  uiLiteral('google3/third_party/jetski/cli/live/live.unavailableText', "Live mode isn't available in this session.", 0, {guards:[[20, 0xd65f03c0]]}),
  uiLiteral(modelPrefix + 'bindSandboxModeField', 'Auto agent mode requires terminal sandboxing. Switch Agent Mode (or press Shift+Tab) to disable Sandbox Mode.', 9, {length:11}),
  uiLiteral(modelPrefix + 'bindSandboxModeField.func3', ' (required by auto mode)', 0, {guards:[[12, 0xd65f03c0]]}),
  ...[
    'Enables terminal sandbox restrictions. Required by admin policy and Auto agent mode.',
    'Enables terminal sandbox restrictions. Required in Auto agent mode; switch Agent Mode (or press Shift+Tab) to disable sandboxing.',
    "'request review': standard behavior. 'accept-edits': auto-approve file edits, prompt for commands. 'auto': auto-approve edits and safe commands (enforces terminal sandboxing), prompt on irreversible actions. 'plan': research and plan without making changes",
    "'request review': standard behavior. 'accept-edits': auto-approve file edits, prompt for commands. 'auto': auto-approve edits and safe commands (terminal sandbox unavailable on this host), prompt on irreversible actions. 'plan': research and plan without making changes",
  ].map(text => ({
    ...uiLiteral(modelPrefix + 'settingFields.func1', text, 0),
    namePattern:/^google3\/third_party\/jetski\/cli\/model\/model\.settingFields\.func1\.\d+$/,
    skipWhen:metadata => !metadata.functions.has(modelPrefix + 'bindSandboxModeField'),
  })),
  // Inline mode disabled badge (the body string is compared in syncFrame, so it is
  // translated at display time via cli-display.mjs dynamicSettingHints instead).
  uiLiteral(modelPrefix + '(*agentViewModel).inlineModeDisabled', 'disabled in Agent View', 0),

  // Remote control unpair confirmation panel
  uiLiteral(unpairContent, '⚠ Unpair ', 1, {calls:[[32, avConcat3]]}),
  uiLiteral(unpairContent, 'It will be disconnected and will need to pair again to connect.', 1, {calls:[[12, modelPrefix + 'wrapStyledLines']]}),

  // Computer Use permissions setup card (macOS)
  uiLiteral(compCard + 'render', 'your terminal app', 5, {lengthOffset:-12, length:4}),
  uiLiteral(compCard + 'render', 'Accessibility', 7, {lengthOffset:-12, length:6}),
  uiLiteral(compCard + 'render', 'this CLI', 1, {lengthOffset:-4, length:0}),
  uiLiteral(compCard + 'render', '%s and Screen Recording are enabled for %s.', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', 'Enable Screen Recording for %s in System Settings:', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', 'Enable %s for %s in System Settings:', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', 'Enable both permissions for %s in System Settings:', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', 'Opened — toggle on ', 1, {calls:[[20, avConcat2]]}),
  uiLiteral(compCard + 'renderSetupCard', 'Opened — Quit & Reopen %s', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', 'click & type', 5, {lengthOffset:-8, length:5, calls:[[24, modelPrefix + 'formatCompactPermissionRow']]}),
  uiLiteral(compCard + 'renderSetupCard', 'see screen', 9, {lengthOffset:12, length:9, calls:[[56, modelPrefix + 'formatCompactPermissionRow']]}),
  uiLiteral(compCard + 'renderSetupCard', '2. Screen Recording', 0, {calls:[[24, modelPrefix + 'formatCompactPermissionRow']]}),
  uiLiteral(compCard + 'renderSetupCard', 'Tip: open %s settings and toggle %s on.', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', 'Tip: choose "Quit & Reopen" for Screen Recording ("Later" won\'t apply), then restart %s.', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', '[1] Open %s settings', 0, {format:24}),
  uiLiteral(compCard + 'renderSetupCard', ' (granted)', 3, {calls:[[20, avConcat2]]}),
  uiLiteral(compCard + 'renderSetupCard', '[2] Open Screen Recording settings', 4, {lengthOffset:-4, length:2}),
  {name:compCard + 'renderSetupCard', optional:true, verifiedCalls:[[24, avConcat2]], literals:[
    [0, 8, 1, 2, '[2] Open Screen Recording settings'], [12, 20, 3, 4, ' (granted)'],
  ]},
  uiLiteral(compCard + 'renderSetupCard', '[r] Check permissions again', 5),
  uiLiteral(compCard + 'renderSetupCard', '[Esc] Dismiss', 5),
  uiLiteral(compCard + 'handleOpenResult', 'your terminal app', 4, {lengthOffset:-12, length:3}),
  uiLiteral(compCard + 'handleOpenResult', 'Accessibility', 5, {lengthOffset:-12, length:4}),
  uiLiteral(compCard + 'handleOpenResult', 'toggle %s on', 0, {format:24}),
  uiLiteral(compCard + 'handleOpenResult', 'drag %s in or toggle it on', 0, {format:24}),
  uiLiteral(compCard + 'handleOpenResult', ' + guide popup', 3, {lengthOffset:-4, length:2}),
  uiLiteral(compCard + 'handleOpenResult', '%s granted! Now enable Screen Recording below.', 0, {format:24}),
  uiLiteral(compCard + 'handleOpenResult', 'Opened %s%s — %s (checking automatically…).', 0, {format:24}),
  uiLiteral(compCard + 'handleOpenResult', 'Opened %s%s — %s, then enable Screen Recording.', 0, {format:24}),
  {...uiLiteral(compCard + 'handleOpenResult', 'Opened %s — %s, then press [r] to re-check.', 0, {format:24}),
    skipWhen:metadata => !metadata.functions.has(modelPrefix + 'BotDecisionModel.View')},
  uiLiteral(compCard + 'handleOpenResult', 'Screen Recording granted! Now enable %s below.', 0, {format:24}),
  uiLiteral(compCard + 'handleOpenResult', 'Opened Screen Recording%s — enable %s and choose "Quit & Reopen", then restart %s.', 0, {format:24}),
  uiLiteral(compCard + 'handlePoll', 'Accessibility', 3, {lengthOffset:-12, length:3, occurrences:2, calls:[[12, 'runtime.convTstring']]}),
  uiLiteral(compCard + 'handlePoll', 'Screen Recording granted! Now enable %s below.', 0, {format:24}),
  uiLiteral(compCard + 'handlePoll', '%s granted! Now enable Screen Recording below.', 0, {format:24}),
  {name:compCard + 'handleRecheckResult', optional:true, layouts:[
    {literals:[[0, -16, 8, 8, 'your terminal app']]},
    {literals:[[0, -12, 9, 9, 'your terminal app']]},
  ]},
  {name:compCard + 'handleRecheckResult', optional:true, layouts:[3, 1].map(occurrences => ({
    occurrences, literals:[[0, -12, 3, 3, 'Accessibility']], verifiedCalls:[[12, 'runtime.convTstring']],
  }))},
  uiLiteral(compCard + 'handleRecheckResult', 'Still missing %s — toggle %s on in System Settings (checking automatically…).', 0, {format:24}),
  {...uiLiteral(compCard + 'handleRecheckResult', 'Still missing %s — toggle %s on in System Settings, then press [r] to re-check.', 0, {format:24}),
    skipWhen:metadata => !metadata.functions.has(modelPrefix + 'BotDecisionModel.View')},
  uiLiteral(compCard + 'handleRecheckResult', 'Still missing Screen Recording — toggle on %s and choose "Quit & Reopen" (if you chose "Later", quit and reopen %s manually), then restart %s.', 0, {format:24}),
  uiLiteral(compCard + 'handleRecheckResult', ' and ', 3, {calls:[[12, 'strings.Join']]}),
  uiLiteral(compCard + 'handleRecheckResult', 'Still missing %s — toggle both on for %s, choose "Quit & Reopen" for %s, then restart %s.', 0, {format:24}),
  {name:compCard + 'update', optional:true, layouts:[4, 3].map(reg => ({
    occurrences:2, literals:[[0, 8, reg, reg + 1, 'Checking permissions…']],
  }))},

  // Bot model selector state view
  uiLiteral(modelPrefix + 'SelectorModel.botStateView', 'Failed to load bot models: ', 1, {calls:[[12, avConcat2]]}),

  // Settings Ask AI & Custom Theme picker (/config, /theme)
  uiLiteral(settingsAskBar, 'type to filter, or ? to ask', 2),
  {name:settingsAskBar, optional:true, guards:[[-4, 0x9a841063], [16, 0x9a851084]], literals:[
    [0, -12, 4, 3, 'type to filter, or ? to ask'], [8, -8, 5, 4, 'type to filter...'],
  ]},
  uiLiteral(settingsExplain, 'Ask ', 1, {calls:[[20, avConcat2]]}),
  {name:settingsExplain, optional:true, verifiedCalls:[[24, avConcat2]], literals:[
    [0, 8, 1, 2, '… (truncated) · '], [12, 20, 3, 4, 'Read-only · Enter explains or type question · Esc to search'],
  ]},
  uiLiteral(settingsExplain, 'Error: ', 1, {calls:[[20, avConcat2]]}),
  uiLiteral(settingsExplain, 'Thinking', 4, {lengthOffset:-12, length:4}),
  uiLiteral(settingsExplain, 'Read-only · Esc to search', 0, {calls:[[20, modelPrefix + 'wrappedHeight']]}),
  uiLiteral(settingsExplain, 'Read-only · Esc to search', 5, {lengthOffset:-4, length:6}),
  uiLiteral(settingsExplain, 'Read-only · Enter explains or type question · Esc to search', 0, {occurrences:2, calls:[[20, modelPrefix + 'wrappedHeight']]}),
  uiLiteral(settingsExplain, 'Read-only · Enter explains or type question · Esc to search', 5, {lengthOffset:-4, length:6}),
  uiLiteral(settingsExplain, 'Read-only · Enter explains or type question · Esc to search', 6, {occurrences:2, calls:[[20, modelPrefix + 'fitCardBody']]}),
  uiLiteral(settingsExplain, 'Read-only · Enter explains or type question · Esc to search', 6, {lengthOffset:16, length:7}),
  uiLiteral(settingsExplain, '%s Generating... · Read-only · Esc to search', 0, {format:24}),
  {name:settingsExplain, optional:true, verifiedCalls:[[36, avConcat2]], literals:[
    [0, -4, 3, 0, 'Read-only · type follow-up + Enter · Esc to search'], [16, 24, 1, 2, '… (truncated) · '],
  ]},
  uiLiteral(modelPrefix + '(*SettingsModel).syncAskPlaceholder', 'ask about %s (Enter explains)', 0, {format:24}),
  uiLiteral(modelPrefix + '(*SettingsModel).syncAskPlaceholder', 'ask about this setting (Enter explains)', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(modelPrefix + 'SettingsModel.askKeyboardHints', 'switch setting', 4),
  uiLiteral(settingsFieldLines, '  Delete custom color scheme %q?', 0, {format:28}),
  {name:settingsFieldLines, optional:true, layouts:[
    {
      guards:[[-16, 0x9a8600a8], [-4, 0x9a8600a5], [16, 0x9a8900c7], [36, 0x9a8900c6]],
      literals:[
        [0, -24, 6, 5, 'Import custom theme (local path or GitHub file URL)'],
        [8, -20, 9, 6, 'New custom theme name'],
        [20, -12, 6, 5, '    Paste path or https://github.com/.../blob/... URL, %s to import, %s to go back'],
        [28, -8, 9, 6, '    Type theme name, %s to create & edit, %s to go back'],
      ],
    },
    {
      guards:[[-16, 0x9a8600a5], [-4, 0x9a8900c8], [16, 0x9a8900c7], [36, 0x9a8900c6]],
      literals:[
        [0, -12, 6, 6, 'Import custom theme (local path or GitHub file URL)'],
        [8, -8, 9, 9, 'New custom theme name'],
        [20, -24, 6, 5, '    Paste path or https://github.com/.../blob/... URL, %s to import, %s to go back'],
        [28, -20, 9, 6, '    Type theme name, %s to create & edit, %s to go back'],
      ],
    },
  ]},
  uiLiteral(modelPrefix + 'SettingsModel.filteredFields', 'Import a theme from a local file or GitHub URL, or create a new custom theme in %s.', 0, {format:28}),
  uiLiteral(modelPrefix + 'SettingsModel.filteredFields', '+ New custom theme...', 7, {lengthOffset:12, length:5}),
  uiLiteral(modelPrefix + 'SettingsModel.startImportCustomTheme', 'Themes directory is unavailable', 1),
  uiLiteral(modelPrefix + 'SettingsModel.startImportCustomTheme', 'Enter a local file path or https://github.com/... file URL', 1),
  uiLiteral(modelPrefix + 'SettingsModel.createNewCustomTheme', 'Themes directory is unavailable', 1),
  uiLiteral(modelPrefix + 'SettingsModel.createNewCustomTheme', 'Theme name cannot be empty', 1),
  uiLiteral(modelPrefix + 'SettingsModel.cancelThemeCmd.func1', 'Exited /theme command', 3, {calls:[[12, 'google3/third_party/jetski/cli/store/store.(*Manager).AddCommandOutput']]}),
  uiLiteral(modelPrefix + 'SettingsModel.finishThemeCmd.func1', 'Kept saved color scheme %s (currently displaying %s fallback)', 0, {format:24}),
  uiLiteral(modelPrefix + 'SettingsModel.handleCustomThemeImportResult.func1', 'Imported %q to %s', 0, {format:24}),
  uiLiteral(modelPrefix + 'SettingsModel.updateConfirmDeleteTheme.func1', 'Failed to delete %q: %v', 0, {format:24}),
  uiLiteral(modelPrefix + 'SettingsModel.updateConfirmDeleteTheme.func1', 'Deleted custom color scheme %q (%s)', 0, {format:24}),
  uiLiteral(modelPrefix + 'SettingsModel.saveFieldCmd.func1', 'Memory save failed: %v', 0, {format:24}),

  // Agent View TUI (agentview/tui/tui.*)
  {name:avListLine, optional:true, guards:[[-4, 0x9a83c044], [16, 0x9a83c043]], verifiedCalls:[[32, avConcat2], [48, inlineStyleRender]], literals:[
    [0, -12, 2, 2, ' more older · ↓/enter to load more · / to search'],
    [8, -8, 3, 3, ' older · ↓/enter to load more · / to search'],
  ]},
  uiLiteral(avListLine, ' read', 9, {calls:[[24, avConcat5]]}),
  ...['Pinned', 'Needs you', 'Proactive', 'Working', 'Unread', 'Bots', 'Recent', 'Older'].map(text =>
    uiLiteral(avListLine, text, 3, {lengthOffset:-4, length:2})),
  uiLiteral(avListLine, 'Show less · enter to collapse', 3, {lengthOffset:-4, length:1}),
  {name:avListLine, optional:true, verifiedCalls:[[24, avConcat3], [44, inlineStyleRender]], literals:[
    [0, 8, 5, 6, ') · enter to expand'], [16, -12, 1, 2, 'Show more ('],
  ]},
  uiLiteral(avListLine, '+ Add team bot (1) · enter', 3, {lengthOffset:-4, length:1}),
  uiLiteral(avListLine, 'Manage team bots · enter', 3, {lengthOffset:-4, length:1}),
  {name:avListLine, optional:true, verifiedCalls:[[24, avConcat3], [44, inlineStyleRender]], literals:[
    [0, 8, 5, 6, ') · enter'], [16, -12, 1, 2, '+ Add team bots ('],
  ]},
  uiLiteral(avListView, 'Loading conversations…', 1, {lengthOffset:-4, length:2, calls:[[60, inlineStyleRender]]}),
  {name:avListView, optional:true, guards:[[-4, 0x9a841062], [16, 0x9a841061]], verifiedCalls:[[28, inlineStyleRender]], literals:[
    [0, -12, 3, 3, 'No matching conversations.'], [8, -8, 4, 4, 'No conversations yet'],
  ]},
  uiLiteral(avModel + 'headerWithCounts', 'Agent View', 0, {lengthOffset:12, length:1, calls:[[16, 'google3/third_party/jetski/cli/agentview/tui/pane/pane.Header']]}),
  uiLiteral(avModel + 'headerWithCounts', '⚑ 1 needs you', 2, {lengthOffset:-4, length:1}),
  uiLiteral(avModel + 'headerWithCounts', '⚑ %d need you', 0, {format:24}),
  uiLiteral(avModel + 'footerLine', ' Deny · reason: ', 4, {lengthOffset:-4, length:3}),
  uiLiteral(avModel + 'footerLine', ' Rename: ', 4, {lengthOffset:-4, length:3}),
  uiLiteral(avModel + 'footerLine', 'Delete ', 2, {calls:[[16, avModel + 'confirmLine']]}),
  uiLiteral(avModel + 'footerLine', 'Stop & archive ', 2, {calls:[[16, avModel + 'confirmLine']]}),
  uiLiteral(avModel + 'startDeny', ' Deny · reason: ', 1, {calls:[[12, agentViewTuiPrefix + 'footerInputWidth']]}),
  uiLiteral(avModel + 'startRename', ' Rename: ', 1, {calls:[[12, agentViewTuiPrefix + 'footerInputWidth']]}),
  uiLiteral(avModel + 'startRename', 'Not available for bots', 2, {lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'startRename', 'Open in another terminal', 2, {lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'startRename', 'Open briefing first', 2, {lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'syncInputWidth', ' Deny · reason: ', 2, {lengthOffset:-4, length:1}),
  uiLiteral(avModel + 'syncInputWidth', ' Rename: ', 2, {lengthOffset:-4, length:1}),
  uiLiteral(avModel + 'searchInput', ' Search: ', 1, {calls:[[12, ansiStringWidth]]}),
  uiLiteral(avModel + 'searchInput', '  (indexing conversations…)', 1, {occurrences:2, calls:[[12, ansiStringWidth]]}),
  uiLiteral(avModel + 'searchInput', '  (indexing conversations…)', 1, {calls:[[60, ansiStringWidth]]}),
  uiLiteral(avModel + 'searchInput', 'Type to search…', 1, {calls:[[12, ansiStringWidth]]}),
  uiLiteral(avModel + 'searchLine', ' edit', 3, {calls:[[12, avConcat2]]}),
  uiLiteral(avModel + 'searchLine', ' clear', 3, {calls:[[12, avConcat2]]}),
  uiLiteral(avModel + 'searchLine', ' Search: ', 1, {lengthOffset:-24, length:2, calls:[[8, avConcat3]]}),
  uiLiteral(avModel + 'startSearch', 'Type to search…', 4),
  uiLiteral(avModel + 'searchResult', 'Search: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(avModel + 'teamPickerInputWidth', ' Team bots: ', 1, {calls:[[12, ansiStringWidth]]}),
  {name:avModel + 'teamPickerView', optional:true, guards:[[-4, 0x9a841062], [16, 0x9a841061]], verifiedCalls:[[20, inlineStyleRender]], literals:[
    [0, -12, 3, 3, 'No matching team bots.'], [8, -8, 4, 4, 'No team bots available.'],
  ]},
  uiLiteral(avModel + 'startTeamPicker', 'Filter team bots…', 3),
  uiLiteral(avModel + 'teamPickerFooter.func1', 'move', 9),
  {name:avModel + 'handleBotVisibilityResult', optional:true, verifiedCalls:[[24, avConcat3]], literals:[
    [0, 8, 1, 2, 'Added '], [12, 20, 5, 6, ' to Bots'],
  ]},
  {name:avModel + 'handleBotVisibilityResult', optional:true, verifiedCalls:[[24, avConcat3]], literals:[
    [0, 8, 1, 2, 'Removed '], [12, 20, 5, 6, ' from Bots'],
  ]},
  uiLiteral(avModel + 'handleDeletedResult', 'Deleted', 3, {lengthOffset:-32, length:3, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'handleStoppedResult', 'Open in another terminal', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'handleStoppedResult', 'Not stopped: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(avModel + 'handleStoppedResult', 'Stopped', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'handleWriteErr', 'Open in another terminal', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'handleWriteErr', 'Not saved: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(avModel + 'commitArchive', 'Archived', 1, {calls:[[12, avModel + 'undoToast']]}),
  uiLiteral(avModel + 'renameKey', 'Name cannot be empty', 2, {lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'selectedLifecycleTarget', 'Open in another terminal', 3, {lengthOffset:-32, length:3, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'setTeamBotVisible', 'Team bot settings unavailable', 2, {lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'stopSelected', 'Not running', 2, {occurrences:2, lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'togglePin', 'Open briefing first', 2, {lengthOffset:-32, length:2, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'togglePin', 'Not available for bots', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'toggleUnread', 'Not available for bots', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'toggleUnread', 'Already read', 1, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avModel + 'undoToast', '%s · %s undo', 0, {format:24}),
  uiLiteral(avModel + 'update', 'Not sent: ', 1, {occurrences:2, lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(avModel + 'update', 'Sent to ', 1, {calls:[[12, avConcat2]]}),
  uiLiteral(avModel + 'update', 'Sent to ', 1, {calls:[[20, avConcat2]]}),
  uiLiteral(avModel + 'cachedGrownDock', 'space to show it whole', 3, {calls:[[12, avModel + 'measureDigest']]}),
  uiLiteral(avModel + 'expandKeysNote', ' to show it whole', 3, {calls:[[12, avConcat2]]}),
  uiLiteral(avModel + 'expandKeysNote', 'open to review it', 0, {guards:[[20, 0xd65f03c0]]}),
  uiLiteral(avModel + 'keysNote', 'space to show it whole', 0),
  uiLiteral(avModel + 'keysNote', 'arming…', 0),
  uiLiteral(avModel + 'keysNote', 'already sent', 0),
  uiLiteral(avModel + 'keyList', 'dismiss notice / hide team', 9, {lengthOffset:-12, length:9}),
  uiLiteral(avModel + 'hints', 'split', 3, {lengthOffset:-4, length:2}),
  uiLiteral(avModel + 'hints', 'list', 3, {lengthOffset:-4, length:2}),
  uiLiteral(avModel + 'hints', 'chat', 3, {lengthOffset:-4, length:2}),
  uiLiteral(avModel + 'hints', 'hide', 9),
  uiLiteral(agentViewTuiPrefix + 'proactiveDisplayHints', 'briefing', 5),
  uiLiteral(agentViewTuiPrefix + 'proactiveDisplayHints', 'action', 5, {lengthOffset:16, length:6}),
  uiLiteral(agentViewTuiPrefix + 'proactiveDisplayHints', 'dismiss', 5, {lengthOffset:16, length:6}),
  uiLiteral(agentViewTuiPrefix + 'approvalResult', 'Not sent: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(agentViewTuiPrefix + 'approvalResult', 'Not sent', 0),
  uiLiteral(agentViewTuiPrefix + 'approvalResult', 'Already answered in another terminal', 0),
  uiLiteral(agentViewTuiPrefix + 'approvalResult', 'Denied', 0),
  uiLiteral(agentViewTuiPrefix + 'approvalResult', 'Approved once', 0),
  uiLiteral(agentViewTuiPrefix + 'approvalSpans', 'allow once', 7, {lengthOffset:12, length:6}),
  uiLiteral(agentViewTuiPrefix + 'approvalSpans', 'deny…', 7),
  uiLiteral(avDigest, 'Answer', 1, {lengthOffset:-4, length:2, calls:[[36, avConcat3]]}),
  uiLiteral(avDigest, 'Answer', 9, {lengthOffset:-4, length:10, calls:[[52, avConcat3]]}),
  uiLiteral(avDigest, 'Answer', 1, {lengthOffset:-4, length:2, calls:[[32, avConcat3]]}),
  uiLiteral(avDigest, 'Goal', 1, {lengthOffset:-12, length:2, calls:[[8, labeledInline]]}),
  uiLiteral(avDigest, 'Main', 7, {length:4}),
  uiLiteral(avDigest, 'team bot', 5, {lengthOffset:-32, length:5, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avDigest, 'personal bot', 5, {lengthOffset:-32, length:5, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avDigest, 'active', 7, {lengthOffset:-32, length:7, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(avDigest, 'Bot', 1, {lengthOffset:-24, length:2, calls:[[12, labeledInline]]}),
  uiLiteral(avDigest, 'Error', 1, {lengthOffset:-28, length:2, calls:[[8, labeledInline]]}),
  uiLiteral(avDigest, 'open to review it', 3, {calls:[[12, agentViewTuiPrefix + 'renderAskAction']]}),
  uiLiteral(avDigest, 'Question', 4, {lengthOffset:-4, length:3}),
  uiLiteral(avDigest, 'Asks', 4, {lengthOffset:-4, length:3}),
  uiLiteral(avDigest, 'Ask', 4, {lengthOffset:-4, length:3}),
  uiLiteral(avDigest, 'interrupted', 5, {lengthOffset:-4, length:3}),
  uiLiteral(avDigest, 'Now', 0, {calls:[[12, agentViewTuiPrefix + 'padDockLabel']]}),
  uiLiteral(avDigest, 'Agents', 0),
  uiLiteral(avDigest, 'Context', 0),
  uiLiteral(agentViewTuiPrefix + 'buildDigest.func4', 'Steps', 6, {lengthOffset:-8, length:5}),
  uiLiteral(agentViewTuiPrefix + 'buildDigest.func6', 'Match', 1),
  uiLiteral(agentViewTuiPrefix + 'buildDigest.func6', 'Changed', 0),
  uiLiteral(agentViewTuiPrefix + 'changedFileNames', ' and ', 3, {calls:[[40, avConcat4]]}),
  uiLiteral(agentViewTuiPrefix + 'cloudProjectLabel', 'remote agent', 2),
  uiLiteral(agentViewTuiPrefix + 'compactAge', 'now', 0),
  uiLiteral(agentViewTuiPrefix + 'dockTitle', 'New conversation', 1, {lengthOffset:-12, length:1, calls:[[32, avConcat2]]}),
  uiLiteral(agentViewTuiPrefix + 'dockTitle', 'waiting ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(agentViewTuiPrefix + 'renderSubagents', 'subagent', 4, {lengthOffset:-8, length:3, calls:[[24, inlineStyleWriteTo]]}),
  uiLiteral(agentViewTuiPrefix + 'renderSubagents', ' more', 5, {calls:[[24, avConcat3], [44, inlineStyleWriteTo]]}),
  uiLiteral(agentViewTuiPrefix + 'rowActivity', 'Answer', 1, {lengthOffset:-4, length:2, calls:[[32, avConcat3]]}),
  uiLiteral(agentViewTuiPrefix + 'rowActivity', ' asks · ', 3, {calls:[[28, avConcat3]]}),
  uiLiteral(agentViewTuiPrefix + 'rowActivity', 'open in another terminal', 0),
  uiLiteral(agentViewTuiPrefix + 'rowLineWith', 'waiting ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),

  // Agent View status bar & desktop notifications (agentview/agentview.*)
  uiLiteral(agentViewPrefix + 'NeedsYouSegment', '⚑ 1 needs you', 3, {lengthOffset:-4, length:0}),
  uiLiteral(agentViewPrefix + 'NeedsYouSegment', '⚑ %d need you', 0, {format:24}),
  uiLiteral(agentViewPrefix + 'NeedsYouSegment', ' agents', 5, {calls:[[16, avConcat3]]}),
  uiLiteral(agentViewPrefix + 'Notices', 'Sign-in failed: ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
  uiLiteral(agentViewPrefix + 'Notices', 'Sign-in failed', 5, {lengthOffset:-32, length:5, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(agentViewPrefix + 'Notices', 'Not signed in: sign in from the conversation', 5, {lengthOffset:-32, length:5, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(agentViewPrefix + 'Notices', 'Trust this folder? Answer in the conversation', 4, {lengthOffset:-32, length:4, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(agentViewPrefix + 'notificationText', '%s and %d more need you', 0, {format:24}),
  uiLiteral(agentViewPrefix + 'notificationText', 'needs you', 4, {lengthOffset:-8, length:5, calls:[[36, avConcat3]]}),
  uiLiteral(agentViewPrefix + 'Title', '⚑ 1 needs you', 3, {lengthOffset:-4, length:0}),
  uiLiteral(agentViewPrefix + 'Title', '⚑ %d need you', 0, {format:24}),
  uiLiteral(agentViewPrefix + 'resolveConversationTitle', 'New conversation', 0),
  uiLiteral(agentViewPrefix + 'init', 'needs your approval', 3, {lengthOffset:-32, length:1, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(agentViewPrefix + 'init', 'asks you a question', 3, {lengthOffset:-32, length:3, calls:[[-8, 'runtime.gcWriteBarrier1']]}),
  uiLiteral(agentViewPrefix + 'mcpSignInText', '%d more', 0, {format:24, namespace:'cli-mcp-ui:'}),
  {name:agentViewPrefix + 'mcpSignInText', optional:true, guards:[[-8, 0x9a88c0e7], [16, 0x9a89c108]], literals:[
    [0, -16, 8, 7, 'need', undefined, 'cli-mcp-ui:'],
    [8, -12, 9, 8, 'needs', undefined, 'cli-mcp-ui:'],
  ]},
  uiLiteral(agentViewPrefix + 'mcpSignInText', ' sign-in: /mcp', 7, {calls:[[20, avConcat4]], namespace:'cli-mcp-ui:'}),
  uiLiteral(agentViewDigestPrefix + 'applyDoing', 'Running %d tools · %s', 0, {format:24}),
  uiLiteral(agentViewDigestPrefix + 'applyDoing', 'Running ', 1, {lengthOffset:-16, length:2, calls:[[8, avConcat2]]}),
];

function collectRelocatedUiLiterals(buffer, strings, metadata, claimed, patches, missing, unsupported) {
  for (const profile of uiLiteralProfiles) {
    if (profile.skipWhen?.(metadata)) continue;
    let fn, resolved;
    if (profile.namePattern) {
      const candidates = [...metadata.functions.values()].filter(candidate =>
        profile.namePattern.test(candidate.name) && !metadata.ambiguousFunctions?.has(candidate.name));
      if (!candidates.length) continue;
      const matches = [];
      for (const candidate of candidates) {
        try {
          const item = profile.layouts
            ? relocateStatusLiteralLayouts(buffer, metadata, {...profile, name:candidate.name})
            : relocateStatusLiteralGroup(buffer, metadata, {...profile, name:candidate.name});
          matches.push({fn:candidate, resolved:item});
        } catch (error) {
          if (!(error instanceof CliCompatibilityError)) throw error;
        }
      }
      if (matches.length !== 1) {
        const items = profile.literals ?? profile.layouts?.[0]?.literals ?? [];
        unsupported.push(`${profile.name}: ${items.map(item => item[4]).join(', ')}`);
        continue;
      }
      ({fn, resolved} = matches[0]);
    } else {
      fn = metadata.functions.get(profile.name);
      if (!fn || metadata.ambiguousFunctions?.has(profile.name)) continue;
      try {
        resolved = profile.layouts
          ? relocateStatusLiteralLayouts(buffer, metadata, profile)
          : relocateStatusLiteralGroup(buffer, metadata, profile);
      } catch (error) {
        if (!(error instanceof CliCompatibilityError)) throw error;
        const items = profile.literals ?? profile.layouts?.[0]?.literals ?? [];
        unsupported.push(`${profile.name}: ${items.map(item => item[4]).join(', ')}`);
        continue;
      }
    }
    const calls = [...(resolved.verifiedCalls ?? [])];
    for (const item of resolved.literals) if (item[5] !== undefined) calls.push([item[5]]);
    const first = Math.min(...resolved.literals.flatMap(item => [item[0], item[1]]),
      ...calls.map(([offset]) => offset), ...(resolved.guards ?? []).map(([offset]) => offset));
    const end = Math.max(...resolved.literals.flatMap(item => [item[0] + 8, item[1] + 4]),
      ...calls.map(([offset]) => offset + 4), ...(resolved.guards ?? []).map(([offset]) => offset + 4));
    const contextFileOffset = fn.fileOffset + first;
    const originalContext = Buffer.from(buffer.subarray(contextFileOffset, fn.fileOffset + end));
    for (const [pointer, length, pointerRegister, lengthRegister, original,, namespace] of resolved.literals) {
      const pointerFileOffset = fn.fileOffset + pointer;
      if (claimed.has(pointerFileOffset)) continue;
      claimed.add(pointerFileOffset);
      const translated = namespace ? strings[namespace + original] : (strings[`cli-ui:${original}`] ?? strings[original]);
      if (typeof translated === 'string' && translated) {
        if (translated !== original) {
          patches.push({kind:'literal', functionName:fn.name, pointerPc:metadata.imageBase + fn.rva + pointer,
            pointerRegister, lengthRegister, original, translated, sourceLength:Buffer.byteLength(original),
            pointerFileOffset, lengthFileOffset:fn.fileOffset + length, contextFileOffset, originalContext});
        }
      } else {
        missing.push({original, functionName:fn.name});
      }
    }
  }
}

/** Collect existing Go UI literals without depending on the reach of a shared style hook. */
export function collectCliUiLiterals(buffer, dictionary, metadata = inspectNativeBinary(buffer), claimedPatches = []) {
  const strings = dictionary?.strings ?? dictionary;
  if (!strings || typeof strings !== 'object') throw new TypeError('CLI translations must be an object');
  const render = metadata.functions.get(styleRender);
  const inlineRender = metadata.functions.get(inlineStyleRender);
  const inlineWriteTo = metadata.functions.get(inlineStyleWriteTo);
  const dockTargets = new Set([labeledInline, labeledCommand]
    .filter(name => !metadata.ambiguousFunctions?.has(name))
    .map(name => metadata.functions.get(name)?.rva)
    .filter(rva => rva !== undefined));
  const rodata = metadata.segments.find(segment => segment.name === '__TEXT')?.sections.find(section => section.name === '__rodata');
  const patches = [], missing = [], unsupported = [];
  const claimed = new Set(claimedPatches.map(patch => patch.pointerFileOffset));
  const record = patch => {
    if (!patch || claimed.has(patch.pointerFileOffset) || !/[a-zA-Z]/.test(patch.original) ||
        controlCharacters.test(patch.original) || displayedVerbatim.test(patch.original.trim())) return;
    claimed.add(patch.pointerFileOffset);
    const translated = strings[`cli-ui:${patch.original}`] ?? strings[patch.original];
    if (typeof translated === 'string' && translated) {
      if (translated !== patch.original) patches.push({...patch, translated});
    } else {
      missing.push({original:patch.original, functionName:patch.functionName});
    }
  };
  if (rodata) {
    const canStyleRender = Boolean(render && !metadata.ambiguousFunctions?.has(styleRender));
    const canInlineRender = Boolean(inlineRender && !metadata.ambiguousFunctions?.has(inlineStyleRender));
    const canInlineWriteTo = Boolean(inlineWriteTo && !metadata.ambiguousFunctions?.has(inlineStyleWriteTo));
    for (const fn of metadata.functions.values()) {
      const isAgentView = fn.name.startsWith(agentViewTuiPrefix);
      if ((!fn.name.startsWith(modelPrefix) && !isAgentView && fn.name !== keyboardHintView) ||
          metadata.ambiguousFunctions?.has(fn.name)) continue;
      for (let offset = 0; offset + 16 <= fn.size; offset += 4) {
        if (claimed.has(fn.fileOffset + offset)) continue;
        if (canStyleRender) record(displayedLiteral(buffer, fn, offset, metadata, rodata, render));
        if (isAgentView && (canInlineRender || canInlineWriteTo)) {
          record(inlineStyleLiteral(buffer, fn, offset, metadata, rodata,
            canInlineRender ? inlineRender : null, canInlineWriteTo ? inlineWriteTo : null));
        }
      }
      if (isAgentView && dockTargets.size) {
        for (const patch of labeledDockLiterals(buffer, fn, metadata, rodata, dockTargets)) record(patch);
      }
    }
  }
  collectRelocatedUiLiterals(buffer, strings, metadata, claimed, patches, missing, unsupported);
  collectInlineDisplayCopies(buffer, strings, metadata, rodata, patches, missing, unsupported);
  return {imageBase:metadata.imageBase, patches, missing, unsupported};
}

// The native helper capitalizes the first byte of the English reason and adds
// punctuation. Translate its completed string on return, after both operations.
export function collectCliUnavailableMessageStrings(buffer, dictionary, metadata = inspectNativeBinary(buffer)) {
  const name = 'google3/third_party/jetski/cli/commands/commands.unsupportedMessage';
  const plan = {imageBase:metadata.imageBase, entries:[], sites:[], matchContent:true};
  const fn = metadata.functions.get(name);
  if (!fn && !metadata.ambiguousFunctions?.has(name)) return plan; // Introduced in agy 1.5.11.
  const upper = metadata.functions.get('strings.ToUpper'), concat = metadata.functions.get('runtime.concatstring3');
  if (!fn || !upper || !concat || [name,upper.name,concat.name].some(key => metadata.ambiguousFunctions?.has(key))) {
    throw new CliCompatibilityError('CLI 命令不可用提示入口已变化');
  }
  const word = offset => buffer.readUInt32LE(fn.fileOffset + offset);
  let sawUpper = false;
  for (let offset = 0; offset + 16 <= fn.size; offset += 4) {
    const call = word(offset);
    if (call >>> 26 !== 0x25) continue;
    const target = fn.rva + offset + (call << 6 >> 6) * 4;
    if (target === upper.rva) sawUpper = true;
    if (!sawUpper || target !== concat.rva || word(offset + 4) !== 0xf85f83fd ||
        !masked(word(offset + 8),0xffe00fff,0xf84007fe) || word(offset + 12) !== 0xd65f03c0) continue;
    const fileOffset = fn.fileOffset + offset;
    plan.sites.push({functionName:name, rva:fn.rva + offset + 4, fileOffset:fileOffset + 4,
      word:word(offset + 4), pointerRegister:0, lengthRegister:1, contextFileOffset:fileOffset,
      originalContext:Buffer.from(buffer.subarray(fileOffset,fileOffset + 16))});
  }
  if (plan.sites.length !== 1) throw new CliCompatibilityError('CLI 命令不可用提示返回位置已变化');
  const strings = dictionary?.strings ?? dictionary;
  if (!strings || typeof strings !== 'object') throw new TypeError('CLI translations must be an object');
  const prefix = 'cli-unavailable:';
  for (const [key,translated] of Object.entries(strings)) {
    if (!key.startsWith(prefix) || typeof translated !== 'string' || !translated) continue;
    const original = key.slice(prefix.length);
    if (original && original !== translated) plan.entries.push({original,translated,sourceLength:Buffer.byteLength(original)});
  }
  return plan;
}

const feedbackView = modelPrefix + 'FeedbackModel.View';
export const feedbackLiteralProfiles = [
  '\n\nYour feedback helps improve %s. The following sanitized data will be sent:\n\n',
  'Trajectory ID: %s\n', '%s Submit Feedback', '%s Back',
].map(text => ({name:feedbackView, optional:true, resolve:relocateStatusLiteralGroup,
  literals:[[0,8,0,1,text,28]]}));

// Some fixed-length Builder.WriteString calls are lowered to two overlapping
// vector copies. Both chunks must come from the same translated resource.
function collectInlineDisplayCopies(buffer, strings, metadata, rodata, patches, missing, unsupported) {
  if (!rodata) return;
  for (const [name,original,tail,firstLoad,secondLoad,stores] of [
    [feedbackView,'\n\nWhat went wrong? Select a category to assist your report:\n\n',29,0xad400760,0xad400f62,[0xad0004a0,0x910074bb,0xad000f62]],
    [feedbackView,'\n\nMind telling us more?\n\n',9,0x3dc00360,0x3dc00361,[0x3d8000a0,0x3c8090a1]],
    [modelPrefix+'UsageModel.renderPlanSection', "  Gemini Code Assist's agent mode with Google AI Pro.\n",22,0xad400760,0xad400f62,[0xad0004c0,0x910058db,0xad000f62]],
  ]) {
    const fn = metadata.functions.get(name);
    if (!fn || metadata.ambiguousFunctions?.has(name)) continue;
    const word = at => buffer.readUInt32LE(fn.fileOffset + at);
    function literalAddress(at) {
      if (!masked(word(at),0x9f00001f,0x9000001b) || !masked(word(at+4),0xffc003ff,0x9100037b)) return null;
      return pageAddress(word(at),metadata.imageBase + fn.rva + at) + ((word(at+4) >>> 10) & 4095);
    }
    const bytes = Buffer.from(original), end = 24 + stores.length * 4;
    const hits = [];
    for (let at = 0; at + end <= fn.size; at += 4) {
      if (word(at+8) !== firstLoad || word(at+20) !== secondLoad ||
          !stores.every((value,index) => word(at+24+index*4) === value)) continue;
      const first = literalAddress(at);
      if (first === null || literalAddress(at+12) !== first + tail ||
          first < rodata.address || first + bytes.length > rodata.address + rodata.size) continue;
      const raw = rodata.fileOffset + first - rodata.address;
      if (buffer.subarray(raw,raw + bytes.length).equals(bytes)) hits.push(at);
    }
    if (hits.length !== 1) { unsupported.push(original.trim()); continue; }
    const text = strings['cli-ui:' + original];
    if (!text) { missing.push({original,functionName:fn.name}); continue; }
    if (text === original) continue;
    if (typeof text !== 'string' || Buffer.byteLength(text) !== bytes.length) {
      unsupported.push(original.trim()); continue;
    }
    const at = hits[0], fileOffset = fn.fileOffset + at;
    patches.push({kind:'inline-string-copy', original, translated:text, sourceLength:bytes.length,
      functionName:fn.name, contextFileOffset:fileOffset, originalContext:Buffer.from(buffer.subarray(fileOffset,fileOffset + end)),
      sources:[[0,0],[12,tail]].map(([offset,resourceOffset])=>({pointerFileOffset:fileOffset+offset,
        pointerPc:metadata.imageBase+fn.rva+at+offset,pointerRegister:27,resourceOffset}))});
  }
}

// Category labels also identify the report being submitted. Translate only the
// category copied for a numbered row and the selected category in its preview.
export function collectCliFeedbackDisplayStrings(buffer, dictionary, metadata = inspectNativeBinary(buffer)) {
  const fn = metadata.functions.get(feedbackView);
  const located = profile => relocateStatusLiteralGroup(buffer,metadata,{name:feedbackView,...profile}).literals[0][0];
  const numbered = located({literals:[[0,8,0,1,'%d. ',28]]});
  const review = located({literals:[[0,8,3,4,'Feedback: ']],verifiedCalls:[[0x58,styleRender],[0xe8,styleRender]]});
  const sites = [];
  function add(at,word,pointerRegister,lengthRegister,start,end) {
    const contextFileOffset = fn.fileOffset + start;
    sites.push({functionName:fn.name,rva:fn.rva+at,fileOffset:fn.fileOffset+at,word,pointerRegister,lengthRegister,
      replayFirst:true,contextFileOffset,originalContext:Buffer.from(buffer.subarray(contextFileOffset,fn.fileOffset + end))});
  }
  const word = at => buffer.readUInt32LE(fn.fileOffset+at);
  const row = numbered - 0x44, choice = review + 0x98;
  if (row < 0 || word(row) !== 0xa94008a1 ||
      !masked(word(row+4),0xffc003ff,0x914003fb) || !masked(word(row+8),0xffc003ff,0xf9000362) ||
      !masked(word(row+12),0xffc003ff,0x914003fb) || !masked(word(row+16),0xffc003ff,0xf9000361) ||
      word(row+28) !== 0xa9007f7f || word(row+32) !== 0x91000400 ||
      word(choice-4) !== 0x8b051063 || word(choice) !== 0xa9401063 ||
      word(choice+12) !== 0xa9001363) {
    throw new CliCompatibilityError('CLI 反馈分类列表与预览显示入口已变化');
  }
  add(row,word(row),1,2,row,numbered+32);
  add(choice,word(choice),3,4,review+0x58,review+0xec);
  const prefix = 'cli-feedback:', strings = dictionary?.strings ?? dictionary;
  const entries = Object.entries(strings).filter(([key,value]) => key.startsWith(prefix) && typeof value === 'string' && value)
    .map(([key,translated]) => ({original:key.slice(prefix.length),translated,sourceLength:Buffer.byteLength(key.slice(prefix.length))}));
  return {imageBase:metadata.imageBase,entries,sites,matchContent:true};
}
