import { CliCompatibilityError } from './cli-compatibility.mjs';
import { fileOffsetFor, pageAddress, stringLengthImmediate } from './cli-localization.mjs';

const model = 'google3/third_party/jetski/cli/model/model.';
const authView = model + 'AuthModel.renderFullView';
const authMenu = model + 'AuthModel.renderSelectionMenu';
const authOptions = model + 'AuthModel.getOptions';
const panelFunctions = new Set([
  model + 'ContextModel.header', model + 'ContextModel.footer',
  model + 'ContextModel.scrollableBody', model + 'UsageModel.header', model + '(*UsageModel).header',
  model + 'UsageModel.scrollableContent', model + '(*UsageModel).scrollableContent',
  'google3/third_party/jetski/cli/render/render.stepContent',
]);

const fieldLinesLegacy = model + 'SettingsModel.renderFieldLines';
const fieldLinesWithLimit = model + 'SettingsModel.renderFieldLinesWithLimit';
const settingsHeader = model + 'SettingsModel.RenderHeader';
const joinHorizontal = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.JoinHorizontal';
const styleRender = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';

function resolveFieldLinesProfile(buffer, metadata, profile) {
  const name = metadata.functions?.has(fieldLinesWithLimit) ? fieldLinesWithLimit : fieldLinesLegacy;
  return relocateStatusLiteralGroup(buffer, metadata, {...profile, name});
}

export const settingsStatusProfiles = [
  {name:fieldLinesLegacy,
    resolve(buffer, metadata, profile) {
      const name = metadata.functions?.has(fieldLinesWithLimit) ? fieldLinesWithLimit : fieldLinesLegacy;
      if (name === fieldLinesWithLimit) {
        return relocateStatusLiteralGroup(buffer, metadata, {name, literals:[[0,-4,6,5,'    Type value, %s to save, %s to cancel']]});
      }
      return {name, formats:['    Type value, %s to save, %s to cancel']};
    }},
  ...[
    {name:fieldLinesLegacy, resolve:resolveFieldLinesProfile, literals:[[0,8,3,4,' (disabled)']], verifiedCalls:[[20,'runtime.concatstring2']]},
    {name:fieldLinesLegacy, resolve:(buffer, metadata, profile) => {
      const name = metadata.functions?.has(fieldLinesWithLimit) ? fieldLinesWithLimit : fieldLinesLegacy;
      try {
        return relocateStatusLiteralLayouts(buffer, metadata, {name, layouts:[
          {literals:[[0,8,3,4,' (disabled by admin)']], verifiedCalls:[[12,'runtime.concatstring2']]},
          {literals:[[0,8,3,4,' (disabled by admin)']], verifiedCalls:[[20,'runtime.concatstring2']]},
        ]});
      } catch (error) {
        // 1.6.0 replaced the inline " (disabled by admin)" suffix with a per-field callback.
        if (error instanceof CliCompatibilityError && name === fieldLinesWithLimit) {
          return {...profile, name, literals:[], verifiedCalls:[]};
        }
        throw error;
      }
    }},
    {name:fieldLinesLegacy, resolve:resolveFieldLinesProfile, literals:[[0,-4,2,1,' (current)']], occurrences:2},
    {name:fieldLinesLegacy, resolve:resolveFieldLinesProfile, literals:[[0,-16,1,2,' (current)']], verifiedCalls:[[8,'runtime.concatstring2']]},
    {name:settingsHeader, resolve:relocateStatusLiteralLayouts, layouts:[
      {literals:[[0,-32,1,2,'  Search: ']], occurrences:2, verifiedCalls:[[8,'runtime.concatstring3']]},
      {literals:[[0,8,3,4,'  Search: ']], verifiedCalls:[[88,styleRender]]},
    ]},
    {name:settingsHeader, resolve:(buffer, metadata, profile) => {
      try { return relocateStatusLiteralGroup(buffer, metadata, profile); }
      catch (error) {
        if (!(error instanceof CliCompatibilityError)) throw error;
        // 1.5.26 renders the search label once via Style.Render above.
        relocateStatusLiteralGroup(buffer, metadata, {name:settingsHeader,
          literals:[[0,8,3,4,'  Search: ']], verifiedCalls:[[88,styleRender]]});
        return {...profile, literals:[], verifiedCalls:[]};
      }
    }, literals:[[0,8,3,4,'  Search: ']], verifiedCalls:[[56,joinHorizontal]]},
    {name:model + 'SelectorModel.renderSearchBar', literals:[[0,8,3,4,'  Search: ']], verifiedCalls:[[56,joinHorizontal]]},
  ].map(profile => ({...profile, resolve:profile.resolve ?? relocateStatusLiteralGroup})),
];

// Offsets describe the relationship between the two halves of a Go string;
// the matcher locates them in the current function. The selected auth method
// is an independent enum. Only option labels, hints and placeholders appear here.
export const authInstructionProfiles = [
  {name:authView, resolve:relocateStatusLiteralGroup,
    verifiedCalls:[[8,'runtime.concatstring3']], literals:[
      [0,-28,1,2,'Welcome to the '],
      [-16,-8,5,6,'. You are currently not signed in.\n\n'],
    ]},
  ...[
    [authView, 0, 'Welcome back! You are currently not signed in.\n\n', -4],
    [authView, 5, ' Signing in...'],
    [authView, 3, ' Signing in...'],
    [authView, 3, 'Got an error:'],
    [authView, 9, 'Press any key to go back.'],
    [authView, 3, "If you aren't automatically redirected, paste the authorization code below:\n\n"],
    [authView, 0, 'unknown error', -4],
    [authMenu, 3, 'ADC authentication failed. Please verify your Application Default Credentials:\n\n'],
    [authMenu, 3, '  1. Run: gcloud auth application-default login\n'],
    [authMenu, 3, '  2. Or check GOOGLE_APPLICATION_CREDENTIALS env var.\n'],
    [authMenu, 3, '  3. Or unset AGY_ADC_AUTH env var to use other sign in methods.\n\n'],
    [authMenu, 3, 'Press ctrl+c or ctrl+d twice to exit.'],
    [authMenu, 3, 'Back'],
    [authOptions, 0, 'Continue with Google Cloud', -4],
    [authOptions, 0, 'Continue with Advanced SSO', -4],
    [authOptions, 1, 'Continue with ', -16],
    [authOptions, 4, 'Other sign-in options', 12, 3],
    [authOptions, 3, 'Google OAuth'],
    [authOptions, 4, 'Use a Google Cloud project', -36],
  ].map(([name, pointer, text, lengthOffset = 8, length = pointer + 1]) => ({
    name, resolve:relocateStatusLiteralGroup, literals:[[0, lengthOffset, pointer, length, text]],
  })),
  {name:authView, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, 8, 4, 5, 'Open the URL below in your browser:']]},
    {literals:[[0, 8, 1, 2, 'Open the URL below in your browser:\n']]},
  ]},
  {name:authView, resolve:relocateStatusLiteralLayouts, layouts:[3, 7].map(pointer => ({
    literals:[[0, 8, pointer, pointer + 1, 'After authenticating, copy the code displayed in the browser and paste it below:\n\n']],
  }))},
  {name:authView, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, -28, 1, 2, 'Your browser should open automatically. If not:\n\n']]},
    {literals:[[0, 8, 0, 1, 'Your browser should open automatically. If not:']]},
  ]},
  {name:authMenu, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0, -4, 4, 3, 'Select login method:\n']]},
    {literals:[[0, 8, 3, 4, 'Select login method:\n']]},
  ]},
  {name:authMenu, resolve:relocateStatusLiteralLayouts, layouts:[
    {literals:[[0,8,2,3,'No authentication methods available.']]},
    {literals:[[0,8,1,2,'No authentication methods available.']],
      verifiedCalls:[[0x58,'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render']]},
  ]},
  {name:model + 'AuthModel.View', resolve:relocateStatusLiteralLayouts, layouts:[2,6].map(register => ({
    literals:[[0,-12,register,register,'Navigate']],
  }))},
  {name:model + 'AuthModel.updateStart', resolve:relocateStatusLiteralLayouts, layouts:[2, 3].map(occurrences => ({
    occurrences, literals:[[0,-48,1,1,'authorization code...']],
  }))},
  {name:model + 'AuthModel.updateStart', resolve:relocateStatusLiteralGroup,
    literals:[[0,-32,1,1,'authorization code...']]},
  {name:authView, optional:true, literals:[[0, 8, 3, 4, ' Cancelling sign-in...']],
    verifiedCalls:[[20, 'runtime.concatstring2']],
    resolve(buffer, metadata, profile) {
      try { return relocateStatusLiteralGroup(buffer, metadata, profile); }
      catch (error) {
        if (error instanceof CliCompatibilityError) return {...profile, literals:[], verifiedCalls:[]};
        throw error;
      }
    }},
];

// Relocate a whole display expression within its named Go function. Every
// pointer, length, guard and named consumer must move together, including repeated
// labels such as "(current)" that cannot identify a producer on their own.
// When several independent UI branches use the same expression, match each
// occurrence at its own position so their relative distance can change.
export function relocateStatusLiteralGroup(buffer, metadata, profile) {
  function findFunction(name) {
    const fn = metadata.functions instanceof Map ? metadata.functions.get(name) : metadata.functions.find(f => f.name === name);
    if (!fn || metadata.ambiguousFunctions?.has(name)) throw new CliCompatibilityError(`CLI 显示函数无法唯一识别：${name}`);
    return fn;
  }
  const fn = profile.variant ?? findFunction(profile.name);
  const calls = [...(profile.verifiedCalls ?? [])];
  const guards = profile.guards ?? [];
  const literals = profile.literals.map(([pointer, length, pointerRegister, lengthRegister, text, formatCall]) => {
    if (formatCall !== undefined) calls.push([formatCall, 'fmt.Sprintf']);
    return {pointer, length, pointerRegister, lengthRegister, bytes:Buffer.from(text)};
  });
  const targets = calls.map(([offset, name]) => ({offset, rva:findFunction(name).rva}));
  const first = Math.min(...literals.flatMap(l => [l.pointer, l.length]), ...targets.map(t => t.offset),
    ...guards.map(([offset]) => offset));
  const end = Math.max(...literals.flatMap(l => [l.pointer + 8, l.length + 4]), ...targets.map(t => t.offset + 4),
    ...guards.map(([offset]) => offset + 4));
  const word = offset => buffer.readUInt32LE(fn.fileOffset + offset);
  function matchesLiteral(delta, {pointer, length, pointerRegister, lengthRegister, bytes}) {
    const at = pointer + delta, adrp = word(at), add = word(at + 4);
    if (((adrp & 0x9f00001f) >>> 0) !== ((0x90000000 | pointerRegister) >>> 0) ||
        ((add & 0xffc003ff) >>> 0) !== ((0x91000000 | (pointerRegister << 5) | pointerRegister) >>> 0) ||
        stringLengthImmediate(word(length + delta), lengthRegister) !== bytes.length) return false;
    const address = pageAddress(adrp, metadata.imageBase + fn.rva + at) + ((add >>> 10) & 0xfff);
    try {
      const source = fileOffsetFor(metadata, address, bytes.length);
      return bytes.equals(buffer.subarray(source, source + bytes.length));
    } catch (error) {
      if (error instanceof CliCompatibilityError) return false;
      throw error;
    }
  }
  function matchesCall(delta, {offset, rva}) {
    const at = offset + delta, instruction = word(at);
    return ((instruction & 0xfc000000) >>> 0) === 0x94000000 && fn.rva + at + ((instruction << 6) >> 4) === rva;
  }
  const shifts = [], occurrences = profile.occurrences ?? 1;
  for (let delta = -first; delta <= fn.size - end; delta += 4) {
    if (!literals.every(l => matchesLiteral(delta, l)) || !targets.every(t => matchesCall(delta, t)) ||
        !guards.every(([offset, instruction]) => word(offset + delta) === instruction)) continue;
    shifts.push(delta);
    if (shifts.length > occurrences) throw new CliCompatibilityError(`CLI 显示文案匹配过多：${profile.name}`);
  }
  if (shifts.length !== occurrences) throw new CliCompatibilityError(`CLI 显示文案布局已变化：${profile.name}`);
  return {...profile, size:fn.size,
    literals:shifts.flatMap(shift => profile.literals.map(([pointer,length,pr,lr,text,formatCall,namespace]) =>
      [pointer + shift, length + shift, pr, lr, text, formatCall === undefined ? undefined : formatCall + shift, namespace])),
    guards:shifts.flatMap(shift => guards.map(([offset,instruction]) => [offset + shift,instruction])),
    verifiedCalls:shifts.flatMap(shift => (profile.verifiedCalls ?? []).map(([offset,name]) => [offset + shift,name])),
  };
}

// Go releases may allocate different registers for the same display expression.
// Each candidate still has to pass the complete literal and consumer checks.
export function relocateStatusLiteralLayouts(buffer, metadata, profile) {
  for (const layout of profile.layouts) {
    try { return relocateStatusLiteralGroup(buffer, metadata, {...profile, ...layout}); }
    catch (error) { if (!(error instanceof CliCompatibilityError)) throw error; }
  }
  throw new CliCompatibilityError(`CLI 显示文案布局已变化：${profile.name}`);
}

export function resolvePanelStatusProfile(buffer, metadata, profile) {
  return panelFunctions.has(profile.name) ? relocateStatusLiteralGroup(buffer, metadata, profile) : profile;
}
