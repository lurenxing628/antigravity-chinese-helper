import { CliCompatibilityError } from './cli-compatibility.mjs';
import { fileOffsetFor, pageAddress } from './cli-localization.mjs';
import { relocateStatusLiteralLayouts } from './cli-panel-status-profiles.mjs';

const model = 'google3/third_party/jetski/cli/model/model.(*ToolConfirmationModel).';

// A choice has an action enum at +0 and a display string at +8. Inputs and
// permission rules are separate fields. In particular handleConfirm copies the
// label into its closure at +0x30/+0x38, but the sender never reads those two
// fields. It sends the enum and rule, and handles any typed amendment separately.
const readers = [
  ['canAmend', {384:[[0x48, 0xf8617801]], 400:[[0x54, 0xf8617801]]}],
  ['escDisabledHint', {240:[[0x38, 0xf8637803], [0x60, 0xf8647804]]}],
  ['autoModeSelected', {112:[[0x38, 0xf8617801]]}],
  ['Update', {
    336:[[0x9c, 0x9400002d]],
    368:[[0xa4, 0x94000033]],
    3776:[[0x1f0, 0xf100003f], [0x1f8, 0x9a810084]],
    3984:[[0x1f4, 0xf100003f], [0x1fc, 0x9a810084]],
    4160:[[0x1f4, 0xf100003f], [0x1fc, 0x9a810084]],
  }],
  ['update', {
    4880:[[0x2f4, 0xf100003f], [0x2fc, 0x9a810084]],
    5024:[[0x2a0, 0xf100003f], [0x2a8, 0x9a810084]],
  }, true],
  ['updateExpandedDiff', {1872:[[0x330, 0xeb02003f]], 1920:[[0x348, 0xeb02003f]], 1936:[[0x33c, 0xeb02003f]], 1968:[[0x350, 0xeb02003f]]}],
  ['handleConfirm', {
    1248:[[0x168, 0xa9409484], [0x174, 0xf8637803], [0x450, 0xa9028c01], [0x458, 0xa9039001]],
    1344:[[0x194, 0xa9409484], [0x1a0, 0xf8637803], [0x4a4, 0xa9028c01], [0x4ac, 0xa9039001]],
    1488:[[0x194, 0xa9409484], [0x1a0, 0xf8637803], [0x4cc, 0xa9009401], [0x4d4, 0xa9018402]],
    2976:[[0x1a0, 0xa9408c42], [0x1b4, 0xf8617801], [0xa5c, 0xa9009401], [0xa68, 0xa9018402]],
    3040:[[0x1ac, 0xa9408c42], [0x1c0, 0xf8617801], [0xa98, 0xa9009401], [0xaa4, 0xa9018402]],
  }],
  ['handleConfirm.func2', {
    480:[[0x20, 0xa9428f42], [0x24, 0xa9439744], [0x28, 0xa9449f46], [0x2c, 0xa945a748],
      [0x34, 0xa946ab49], [0x40, 0xa947ab49], [0x4c, 0xa9408740], [0x58, 0xf9404749]],
  }, true],
  ['handleConfirm.func1', {
    240:[],
    432:[[0x1c, 0xa9451b45], [0x28, 0xa940a347], [0x2c, 0xa9418b41],
      [0x30, 0xa9442740], [0x38, 0xf940174a], [0x40, 0xf940334b], [0x128, 0xa90b83e2], [0x134, 0x9102a3e1]],
    448:[[0x1c, 0xa9428f42], [0x20, 0xa9439744], [0x24, 0xa9449f46], [0x28, 0xa945a748],
      [0x30, 0xa946ab49], [0x3c, 0xa947ab49], [0x48, 0xa9408740], [0x54, 0xf9404749]],
    464:[[0x1c, 0xa9428f42], [0x20, 0xa9439744], [0x24, 0xa9449f46], [0x28, 0xa945a748],
      [0x30, 0xa946ab49], [0x3c, 0xa947ab49], [0x48, 0xa9408740], [0x54, 0xf9404749]],
  }],
];

function verifyReaders(buffer, metadata) {
  for (const [method, layouts, optional] of readers) {
    const name = model + method, fn = metadata.functions.get(name);
    if (optional && !fn) continue;
    const instructions = layouts[fn?.size];
    if (!instructions || metadata.ambiguousFunctions?.has(name) ||
        instructions.some(([offset, word]) => buffer.readUInt32LE(fn.fileOffset + offset) !== word)) {
      throw new CliCompatibilityError('CLI 工具确认选项的读取方式已变化');
    }
  }
}

function confirmationProfile(buffer, metadata, profile, dictionary) {
  verifyReaders(buffer, metadata);
  if (profile.name === model + 'choices') {
    // The length for "No, deny creation" and "Yes, allow access" is shared
    // by the two conditional selects. Both translations must still fit it.
    const strings = dictionary.strings ?? dictionary;
    const lengths = ['No, deny creation', 'Yes, allow access'].map(text =>
      Buffer.byteLength(strings['cli-ui:' + text] || strings[text] || text));
    if (lengths[0] !== lengths[1]) throw new CliCompatibilityError('CLI 文件操作选项需要等长的拒绝创建和允许访问译文');
    const blocks = choiceBlocks.map(block => relocateStatusLiteralLayouts(buffer, metadata, {
      name:profile.name, ...block, layouts:block.layouts ?? [{}],
    }));
    for (const block of optionalChoiceBlocks) {
      try {
        blocks.push(relocateStatusLiteralLayouts(buffer, metadata, {
          name:profile.name, ...block, layouts:block.layouts ?? [{}],
        }));
      } catch (error) {
        if (!(error instanceof CliCompatibilityError)) throw error;
      }
    }
    return {...profile, size:blocks[0].size, guards:blocks.flatMap(block => block.guards),
      literals:blocks.flatMap(block => block.literals)};
  }
  if (profile.name === model + 'standardChoices') {
    return relocateStatusLiteralLayouts(buffer, metadata, {
      ...profile, layouts:[{literals:[[0, -4, 2, 0, 'remote settings']]}],
    });
  }
  return profile;
}

// The edit and permission branches moved independently in 1.5.17. Each
// retains its own checked stores/selects; all three amendment labels call Sprintf.
// In 1.5.24 the two conditional selects share X2 instead of X1.
const fileChoiceLabels = [
  [0x1158,1,'No, deny creation',[0x1188,1],[0x118c,2]],
  [0x1160,2,'No, deny access',[0x118c,2],[0x1198,1]],
  [0x1170,1,'Yes, allow creation',[0x1198,2],[0x1188,1]],
  [0x1178,2,'Yes, allow access',[0x1188,1],[0x118c,2]],
];

const choiceBlocks = [
  {guards:[[0x110, 0xa9009003], [0x120, 0xa9019003]],
    literals:[
      [0x104,0x10c,3,4,'Yes, accept this change'], [0x118,0x124,4,3,'No, reject this change'],
      [0x1ec,0x1e4,8,8,'Yes, and always allow non-workspace access'],
    ]},
  {occurrences:3, literals:[[0,8,0,1,'No, and tell %s what to do differently',28]]},
  {layouts:[false,true].map(updated => ({
    guards:[[0xc54, 0xa9008c02], [0x1168, 0x9a821021], [0x1180, 0x9a821021],
      [0x1190, updated ? 0x9a821021 : 0x9a821022], [0x119c, 0x9a811041]],
    literals:[
      [0x638,0x640,3,4,'Yes, elevate'], [0x64c,0x658,4,3,'No, deny'], [0x8f0,0x8fc,5,4,'No, deny'],
      [0xc48,0xc50,2,3,'Yes, run command'], [0xddc,0xdbc,7,7,'No, cancel'],
      ...fileChoiceLabels.map(([pointer,pr,text,legacyLength,updatedLength]) => {
        const [lengthOffset,lengthRegister] = updated ? updatedLength : legacyLength;
        return [pointer,lengthOffset,pr,lengthRegister,text];
      }),
      [0x1224,0x1230,5,4,'Yes, and always allow non-workspace access'],
      ...[[0x6b0,'Yes, grant permission for %s in this conversation'],
        [0x764,'Yes, grant permission for %s (Persist to %s)'],
        [0x7b8,'No, and always deny for %s in this conversation'],
        [0x86c,'No, and always deny for %s (Persist to %s)'],
        [0xa50,"Yes, and always allow in this conversation for commands that start with '%s'"],
        [0xaa4,"No, and always deny for commands that start with '%s' in this conversation"],
        [0xb58,"Yes, and always allow for commands that start with '%s' (Persist to %s)"],
        [0xc0c,"No, and always deny for commands that start with '%s' (Persist to %s)"],
        [0x1038,'Yes, use Auto mode until you exit, and tell %s what to do next'],
        [0x10d4,'Yes, and tell %s what to do next'],
      ].map(([offset, text]) => [offset,offset+8,0,1,text,offset+28]),
      ...[[0x6f4,4], [0x7fc,4], [0xae8,3], [0xb9c,4]].map(([offset, reg]) =>
        [offset,offset-4,reg,reg-1,'remote settings']),
    ],
  }))},
];
const optionalChoiceBlocks = [
  {literals:[[0, -4, 1, 0, 'Yes, allow for this task']]},
  {occurrences:2, literals:[[0, -4, 1, 0, 'Yes, allow once']]},
  {literals:[[0, -32, 5, 5, 'Yes, allow for this conversation']]},
  {literals:[[0, -32, 4, 4, 'No, deny']]},
  {literals:[[0, 8, 3, 4, 'Allow'], [20, 32, 4, 3, 'Deny']]},
  {literals:[[0, 12, 4, 3, 'Dismiss']]},
  {literals:[[0, 12, 4, 3, "I'll enter it"]]},
  {literals:[[0, 12, 4, 3, 'No, decline']]},
];

const modelPkg = 'google3/third_party/jetski/cli/model/model.';
function optionalProfile(name, literals, verifiedCalls = [], occurrences) {
  return {
    name, optional:true, literals, verifiedCalls, ...(occurrences ? {occurrences} : {}),
    resolve(buffer, metadata, profile) {
      try { return relocateStatusLiteralLayouts(buffer, metadata, {...profile, layouts:[{}]}); }
      catch (error) {
        if (error instanceof CliCompatibilityError) return {...profile, literals:[], verifiedCalls:[], guards:[]};
        throw error;
      }
    },
  };
}

export const cliConfirmationLiteralProfiles = [
  {name:model + 'choices', optional:true, resolve:confirmationProfile},
  {name:model + 'withAutoModeChoice', optional:true, size:224, resolve:confirmationProfile,
    literals:[[0x8c,0x84,9,9,'Yes, and use Auto mode until you exit (auto-approve edits and safe commands)']]},
  {name:model + 'standardChoices', optional:true, resolve:confirmationProfile},
  optionalProfile(model + 'handleConfirmDone', [[0, -4, 2, 1, 'Take a moment to review, then try again.']]),
  optionalProfile(model + 'handleConfirmDone', [[0, -4, 2, 1, "This action can't be allowed."]]),
  optionalProfile(model + 'handleConfirmDone', [[0, -4, 2, 1, 'Already answered — nothing was performed.']], [], 2),
  optionalProfile(modelPkg + 'formatComputerConfirmationCard', [[0, 8, 1, 2, 'Agent note: ']], [[20, 'runtime.concatstring2']]),
  optionalProfile(modelPkg + 'formatComputerPermissionCardBody',
    [[0, 8, 0, 1, 'Open Antigravity to review and allow this action.']],
    [[20, 'google3/third_party/jetski/cli/render/render.WrapLine']]),
];

const accessOptions = ['Yes, allow access', 'No, deny access', "Yes, and always allow access to '%s' in this conversation",
  "Yes, and always allow access to '%s' (Persist to %s)", "No, and always deny access to '%s' in this conversation",
  "No, and always deny access to '%s' (Persist to %s)"];
const confirmationTexts = [
  ['Allow access to this file?', ...accessOptions],
  ['Allow access to this URL?', ...accessOptions],
  ['Allow calling this tool?', 'Yes, allow tool call', 'No, deny tool call',
    "Yes, and always allow tool '%s' in this conversation", "Yes, and always allow tool '%s' (Persist to %s)",
    "No, and always deny tool '%s' in this conversation", "No, and always deny tool '%s' (Persist to %s)"],
  ['Grant requested permission?', 'Yes, grant permission', 'No, deny permission',
    "Yes, and always grant permission for '%s' in this conversation", "Yes, and always grant permission for '%s' (Persist to %s)",
    "No, and always deny permission for '%s' in this conversation", "No, and always deny permission for '%s' (Persist to %s)"],
  ['Do you want to proceed?', 'Yes, proceed', 'No, cancel',
    "Yes, and always allow '%s' in this conversation", "Yes, and always allow '%s' (Persist to %s)",
    "No, and always deny '%s' in this conversation", "No, and always deny '%s' (Persist to %s)"],
];
const confirmationStarts = {
  1328:[0x104, 0x23c, 0x334, 0x434, 0x4d8],
  1344:[0x104, 0x240, 0x33c, 0x440, 0x4e4],
};

// copyFor returns seven strings in X0..X13. Lengths come from seven static
// headers, and pointers are materialized separately just before RET. Replace
// those return values only; the original tables and rule targets stay intact.
export function collectCliConfirmationCopy(buffer, metadata, collectGroup, add) {
  const name = model + 'copyFor', fn = metadata.functions.get(name);
  if (!fn) return;
  collectGroup(name, () => {
    verifyReaders(buffer, metadata);
    const mismatch = () => { throw new CliCompatibilityError('CLI 工具确认提示的布局已变化'); };
    const starts = confirmationStarts[fn.size];
    if (metadata.ambiguousFunctions?.has(name) || !starts) mismatch();
    const word = at => buffer.readUInt32LE(fn.fileOffset + at);
    for (const [blockIndex, captions] of confirmationTexts.entries()) {
      const start = starts[blockIndex];
      if (word(start + 64) !== 0xd65f03c0) mismatch();
      for (const [index, original] of captions.entries()) {
        const at = start + index * 8, lengthAt = at - 0x60, pr = index * 2, lr = pr + 1;
        const page = word(at), plus = word(at + 4), lengthPage = word(lengthAt), load = word(lengthAt + 4);
        if (((page & 0x9f00001f) >>> 0) !== ((0x90000000 | pr) >>> 0) ||
            ((plus & 0xffc003ff) >>> 0) !== ((0x91000000 | pr << 5 | pr) >>> 0) ||
            ((lengthPage & 0x9f00001f) >>> 0) !== 0x9000001b || ((load & 0xffc003ff) >>> 0) !== ((0xf9400360 | lr) >>> 0)) mismatch();
        const pc = metadata.imageBase + fn.rva + at, address = pageAddress(page, pc) + ((plus >>> 10) & 4095);
        const header = pageAddress(lengthPage, pc - 0x60) + ((load >>> 10) & 4095) * 8 - 8;
        const slot = fileOffsetFor(metadata, header, 16), bytes = Buffer.from(original);
        if (buffer.readBigUInt64LE(slot) !== BigInt(address) || buffer.readBigUInt64LE(slot + 8) !== BigInt(bytes.length)) mismatch();
        const src = fileOffsetFor(metadata, address, bytes.length);
        if (!bytes.equals(buffer.subarray(src, src + bytes.length))) mismatch();
        const contextFileOffset = fn.fileOffset + lengthAt;
        add({kind:'literal',functionName:name,original,sourceLength:bytes.length,sourceAddress:address,pointerPc:pc,
          pointerFileOffset:fn.fileOffset+at,lengthFileOffset:contextFileOffset+4,pointerRegister:pr,lengthRegister:lr,
          contextFileOffset,originalContext:Buffer.from(buffer.subarray(contextFileOffset,fn.fileOffset+at+8))});
      }
    }
  });
}
