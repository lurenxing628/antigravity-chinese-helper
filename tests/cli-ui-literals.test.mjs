import assert from 'node:assert/strict';
import test from 'node:test';
import { collectCliUiLiterals } from '../runtime/cli-ui-literals.mjs';
import { applyCliStatusLocalizationPatches } from '../runtime/cli-status-localization.mjs';
import { addressInstructions, pageAddress, stringLengthImmediate } from '../runtime/cli-localization.mjs';

test('only the renderer that consumes the literal gets its Chinese string', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(1024);
  const english = 'Quick Reference', chinese = '快速参考';
  const fn = {name:'google3/third_party/jetski/cli/model/model.SettingsErrorModel.errorBody', fileOffset:0, rva:0, size:84};
  const render = {name:'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render', rva:0x100};
  const meta = {imageBase, functions:new Map([[fn.name,fn],[render.name,render]]),
    segments:[{name:'__TEXT',sections:[{name:'__rodata',address:imageBase + 512,fileOffset:512,size:64}]}]};
  const instructions = [
    ...addressInstructions(3,imageBase + 512,imageBase),0xb2400fe4,0x911323fb,0xa9001363,
    0x910023e3,0x91400be4,0x91188084,0xd2800158,0xacc14490,0xac814470,0xacc14490,
    0xac814470,0xd1000718,0xb5ffff78,0xf9400099,0xf9000079,0x911323e0,0xb24003e1,0xaa0103e2,
    0x94000000 | (render.rva - 80) / 4,
  ];
  instructions.forEach((word, index) => buffer.writeUInt32LE(word >>> 0,index * 4));
  buffer.write(english,512);
  const dict = {strings:{'cli-ui:Quick Reference':chinese}};
  const collect = () => collectCliUiLiterals(buffer,dict,meta);
  const plan = collect();
  assert.deepEqual(plan.patches.map(p => p.original),[english]);
  assert.deepEqual(collectCliUiLiterals(buffer,dict,meta,plan.patches).patches,[]);
  // Another slice was passed to Style.Render. This producer has no proven UI consumer.
  buffer.writeUInt32LE(0x911363e0,68);
  assert.equal(collect().patches.length,0);
  buffer.writeUInt32LE(instructions[17],68);

  for (const spelling of ['/agents', '/keybindings', '  ~/path/to/plugin', 'https://docs.test', '[x]']) {
    buffer.write(spelling,512);
    buffer.writeUInt32LE((0xd2800004 | (Buffer.byteLength(spelling) << 5)) >>> 0,8);
    assert.deepEqual(collect().missing,[]);
    assert.deepEqual(collect().patches,[]);
  }
  buffer.write(english,512);
  buffer.writeUInt32LE(instructions[2],8);
  applyCliStatusLocalizationPatches(buffer,plan,bytes => { bytes.copy(buffer,768); return imageBase + 768; });
  const address = pageAddress(buffer.readUInt32LE(0),imageBase) + ((buffer.readUInt32LE(4) >>> 10) & 4095);
  const length = stringLengthImmediate(buffer.readUInt32LE(8),4);
  assert.equal(buffer.toString('utf8',address-imageBase,address-imageBase+length),chinese);
  assert.equal(buffer.toString('utf8',512,512+english.length),english);
});

test('two-stage Style.Render copy patches display literals and rejects unsafe or control-char probes', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(1024);
  const english = '[ Cancel ]', chinese = '[ 取消 ]';
  const fn = {name:'google3/third_party/jetski/cli/model/model.MemoryPanelModel.renderContent', fileOffset:0, rva:0, size:120};
  const render = {name:'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render', rva:0x200};
  const meta = {imageBase, functions:new Map([[fn.name,fn],[render.name,render]]),
    segments:[{name:'__TEXT',sections:[{name:'__rodata',address:imageBase + 512,fileOffset:512,size:64}]}]};
  const instructions = [
    ...addressInstructions(3, imageBase + 512, imageBase),
    0xd2800145, // MOV x5, #10
    0x912263fb, // ADD x27, SP, #0x898
    0xa9001763, // STP x3, x5, [x27]
    0x911843e3, // ADD x3, SP, #0x610 (overwrites x3 before first copy)
    0xd2800158, 0xacc14490, 0xac814470, 0xacc14490, 0xac814470, 0xd1000718, 0xb5ffff78, 0xf9400099, 0xf9000079,
    0x910023e3, // ADD x3, SP, #8
    0x911843e4, // ADD x4, SP, #0x610
    0xd2800158, 0xacc14490, 0xac814470, 0xacc14490, 0xac814470, 0xd1000718, 0xb5ffff78, 0xf9400099, 0xf9000079,
    0x912263e0, // ADD x0, SP, #0x898
    0xb24003e1, // MOV x1, #1
    0xaa0103e2, // MOV x2, x1
    0x94000000 | ((render.rva - 116) / 4),
  ];
  instructions.forEach((word, index) => buffer.writeUInt32LE(word >>> 0, index * 4));
  buffer.write(english, 512);
  const dict = {strings:{'cli-ui:[ Cancel ]':chinese}};
  const plan = collectCliUiLiterals(buffer, dict, meta);
  assert.deepEqual(plan.patches.map(p => p.original), [english]);
  assert.deepEqual(plan.missing, []);

  // Reading the length register (x5) before it is overwritten breaks display-only proof.
  buffer.writeUInt32LE(0x910040a4, 20); // ADD x4, x5, #16
  assert.equal(collectCliUiLiterals(buffer, dict, meta).patches.length, 0);
  buffer.writeUInt32LE(instructions[5], 20);

  // Control-character probe strings (like newInlineStyle's "\x00a b\x01") are never localized.
  const probe = '\x00a b\x01';
  buffer.write(probe, 512);
  buffer.writeUInt32LE((0xd2800005 | (Buffer.byteLength(probe) << 5)) >>> 0, 8);
  const probePlan = collectCliUiLiterals(buffer, dict, meta);
  assert.deepEqual(probePlan.patches, []);
  assert.deepEqual(probePlan.missing, []);

  // Restore and verify in-memory patch application.
  buffer.write(english, 512);
  buffer.writeUInt32LE(instructions[2], 8);
  applyCliStatusLocalizationPatches(buffer, plan, bytes => { bytes.copy(buffer, 768); return imageBase + 768; });
  const address = pageAddress(buffer.readUInt32LE(0), imageBase) + ((buffer.readUInt32LE(4) >>> 10) & 4095);
  const length = stringLengthImmediate(buffer.readUInt32LE(8), 5);
  assert.equal(buffer.toString('utf8', address - imageBase, address - imageBase + length), chinese);
});

test('Agent View inlineStyle and labeledInline display literals are collected and patched', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(1024);
  const s1 = 'open to answer', s2 = ' (working)', s3 = 'Waiting', s4 = 'No details yet';
  const fn = {name:'google3/third_party/jetski/cli/agentview/tui/tui.renderSample', fileOffset:0, rva:0, size:72};
  const inlineRender = {name:'google3/third_party/jetski/cli/agentview/tui/tui.(*inlineStyle).render', rva:0x100};
  const inlineWriteTo = {name:'google3/third_party/jetski/cli/agentview/tui/tui.(*inlineStyle).writeTo', rva:0x140};
  const labeledInline = {name:'google3/third_party/jetski/cli/agentview/tui/tui.labeledInline', rva:0x180};
  const meta = {imageBase,
    functions:new Map([[fn.name,fn],[inlineRender.name,inlineRender],[inlineWriteTo.name,inlineWriteTo],[labeledInline.name,labeledInline]]),
    segments:[{name:'__TEXT',sections:[{name:'__rodata',address:imageBase + 512,fileOffset:512,size:128}]}]};
  buffer.write(s1, 512);
  buffer.write(s2, 544);
  buffer.write(s3, 576);
  buffer.write(s4, 608);
  const bl = (at, target) => (0x94000000 | (((target - at) / 4) & 0x3ffffff)) >>> 0;
  const mov = (reg, len) => (0xd2800000 | (len << 5) | reg) >>> 0;
  const instructions = [
    ...addressInstructions(1, imageBase + 512, imageBase + 0), mov(2, s1.length), bl(12, inlineRender.rva),
    ...addressInstructions(2, imageBase + 544, imageBase + 16), mov(3, s2.length), bl(28, inlineWriteTo.rva),
    ...addressInstructions(1, imageBase + 576, imageBase + 32), mov(2, s3.length),
    ...addressInstructions(3, imageBase + 608, imageBase + 44), mov(4, s4.length),
    0xaa1f03e7, // MOV x7, XZR (unrelated arg setup)
    bl(60, labeledInline.rva),
  ];
  instructions.forEach((word, index) => buffer.writeUInt32LE(word >>> 0, index * 4));
  const dict = {strings:{
    'cli-ui:open to answer':'打开以回复',
    'cli-ui: (working)':'（运行中）',
    'cli-ui:Waiting':'等待中',
    'cli-ui:No details yet':'暂无详情',
  }};
  const plan = collectCliUiLiterals(buffer, dict, meta);
  assert.deepEqual(plan.patches.map(p => p.original), [s1, s2, s3, s4]);
  assert.deepEqual(plan.missing, []);
  assert.deepEqual(plan.unsupported, []);

  // Clobbering x1 before labeledInline rejects the label literal while keeping the body literal.
  buffer.writeUInt32LE(0xaa1f03e1, 56); // MOV x1, XZR
  assert.deepEqual(collectCliUiLiterals(buffer, dict, meta).patches.map(p => p.original), [s1, s2, s4]);
  buffer.writeUInt32LE(instructions[14], 56);

  let nextPool = 768;
  applyCliStatusLocalizationPatches(buffer, plan, bytes => {
    const start = nextPool;
    bytes.copy(buffer, start);
    nextPool += bytes.length;
    return imageBase + start;
  });
  for (const [offset, pr, lr, expected] of [[0,1,2,'打开以回复'],[16,2,3,'（运行中）'],[32,1,2,'等待中'],[44,3,4,'暂无详情']]) {
    const addr = pageAddress(buffer.readUInt32LE(offset), imageBase + offset) + ((buffer.readUInt32LE(offset + 4) >>> 10) & 4095);
    const len = stringLengthImmediate(buffer.readUInt32LE(offset + 8), lr);
    assert.equal(buffer.toString('utf8', addr - imageBase, addr - imageBase + len), expected);
  }
});

test('relocated 1.6.0 panel profiles patch verified display sites and stay optional on older binaries', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(1024);
  const english = 'Manage on web: ', chinese = '在网页管理：';
  const fn = {name:'google3/third_party/jetski/cli/model/model.BotsModel.RenderHeader', fileOffset:0, rva:0, size:32};
  const concat2 = {name:'runtime.concatstring2', rva:0x100};
  const meta = {imageBase, functions:new Map([[fn.name,fn],[concat2.name,concat2]]),
    segments:[{name:'__TEXT',address:imageBase + 512,fileOffset:512,fileSize:64,
      sections:[{name:'__rodata',address:imageBase + 512,fileOffset:512,size:64}]}]};
  buffer.write(english, 512);
  const instructions = [
    (0xd2800002 | (english.length << 5)) >>> 0, // +0: MOV x2, #15 (-16 from +16)
    0xd503201f, 0xd503201f, 0xd503201f,         // +4..+12: NOPs
    ...addressInstructions(1, imageBase + 512, imageBase + 16), // +16, +20
    (0x94000000 | (((concat2.rva - 24) / 4) & 0x3ffffff)) >>> 0, // +24: BL runtime.concatstring2
  ];
  instructions.forEach((word, index) => buffer.writeUInt32LE(word >>> 0, index * 4));
  const dict = {strings:{'cli-ui:Manage on web: ':chinese}};
  const plan = collectCliUiLiterals(buffer, dict, meta);
  assert.deepEqual(plan.patches.map(p => p.original), [english]);
  assert.deepEqual(plan.missing, []);
  assert.deepEqual(plan.unsupported, []);
  applyCliStatusLocalizationPatches(buffer, plan, bytes => { bytes.copy(buffer, 768); return imageBase + 768; });
  const addr = pageAddress(buffer.readUInt32LE(16), imageBase + 16) + ((buffer.readUInt32LE(20) >>> 10) & 4095);
  const len = stringLengthImmediate(buffer.readUInt32LE(0), 2);
  assert.equal(buffer.toString('utf8', addr - imageBase, addr - imageBase + len), chinese);
});

test('settingFields closure-pattern profiles survive closure index shifts and reject duplicates', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(1024);
  const english = 'Enables terminal sandbox restrictions. Required by admin policy and Auto agent mode.';
  const chinese = '启用终端沙箱限制。管理员策略与自动代理模式均要求开启。';
  const bindSandbox = {name:'google3/third_party/jetski/cli/model/model.bindSandboxModeField', fileOffset:0, rva:0, size:4};
  const fn42 = {name:'google3/third_party/jetski/cli/model/model.settingFields.func1.42', fileOffset:0x40, rva:0x40, size:16};
  const fn43 = {name:'google3/third_party/jetski/cli/model/model.settingFields.func1.43', fileOffset:0x80, rva:0x80, size:16};
  buffer.write(english, 512);
  const emit = at => [
    ...addressInstructions(0, imageBase + 512, imageBase + at),
    (0xd2800001 | (english.length << 5)) >>> 0,
  ].forEach((word, index) => buffer.writeUInt32LE(word >>> 0, at + index * 4));
  emit(0x40);
  const dict = {strings:{[`cli-ui:${english}`]:chinese}};
  const segments = [{name:'__TEXT', address:imageBase + 512, fileOffset:512, fileSize:128,
    sections:[{name:'__rodata', address:imageBase + 512, fileOffset:512, size:128}]}];
  const meta = {imageBase, functions:new Map([[bindSandbox.name, bindSandbox], [fn42.name, fn42]]), segments};
  const plan = collectCliUiLiterals(buffer, dict, meta);
  assert.deepEqual(plan.patches.map(p => [p.functionName, p.original]), [[fn42.name, english]]);

  // A second matching closure makes the pattern ambiguous and rejects it cleanly.
  emit(0x80);
  meta.functions.set(fn43.name, fn43);
  const ambiguous = collectCliUiLiterals(buffer, dict, meta);
  assert.equal(ambiguous.patches.some(p => p.original === english), false);
  assert.ok(ambiguous.unsupported.some(item => item.includes(english)));
});
