import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyCliDisplayStrings, applyCliContentDisplayStrings,
  collectCliDisplayStrings, collectCliLiteralEntries, collectCliSettingsDisplayStrings, getCliRodataIndex } from '../runtime/cli-display.mjs';
import { addressInstructions, stringLengthImmediate } from '../runtime/native-strings.mjs';

test('a missing specialized renderer keeps the common string display path usable', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(512);
  const name = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';
  const renderer = {rva:0,fileOffset:0,size:16}, join = {rva:0x40};
  [0x94000010,0x910003fb,0xa9007f7f,0xf90003ff].forEach((word, i) => buffer.writeUInt32LE(word,i*4));
  buffer.write('Help',0x80);
  const metadata = {imageBase,functions:new Map([[name,renderer],['strings.Join',join]]),
    segments:[{name:'__TEXT',sections:[{name:'__rodata',fileOffset:0x80,address:imageBase+0x80,size:4}]}]};
  const plan = collectCliDisplayStrings(buffer,{'Help':'帮助'},metadata);
  assert.deepEqual(plan.sites.map(site => site.rva),[4]);
  assert.deepEqual(plan.entries.map(entry => entry.original),['Help']);
  assert.ok(plan.unsupported.includes('快捷键说明'));
});

test('shortcut descriptions follow their rune conversion across frame layouts', () => {
  const imageBase = 0x100000000, buffer = Buffer.alloc(0x900);
  const name = 'google3/third_party/jetski/cli/model/model.HelpModel.renderShortcutsTab';
  const shortcuts = {rva:0x100,fileOffset:0x100,size:0x500}, stringRunes = {rva:0x600};
  const metadata = {imageBase,functions:new Map([[name,shortcuts],['runtime.stringtoslicerune',stringRunes]]),
    segments:[{name:'__TEXT',sections:[{name:'__rodata',fileOffset:0x800,address:imageBase+0x800,size:17}]}]};
  buffer.write('Open shortcut tab',0x800);
  for (const [call, keyLength, keyPointer, descriptionLength, descriptionPointer] of [
    [0x35c,0xf90237e5,0xf9025be4,0xf90233e2,0xf9028fe1],
    [0x370,0xf9023be5,0xf9025fe4,0xf90237e2,0xf90293e1],
  ]) {
    const start = shortcuts.fileOffset + call - 0x20;
    const words = [0x8b0714c3,0xa9401464,keyLength,keyPointer,0xa9410861,descriptionLength,descriptionPointer,0x910cc3e0,
      0x94000000 + (stringRunes.rva - shortcuts.rva - call) / 4];
    buffer.fill(0,shortcuts.fileOffset,shortcuts.fileOffset + shortcuts.size);
    words.forEach((word,index) => buffer.writeUInt32LE(word,start + index * 4));
    const plan = collectCliDisplayStrings(buffer,{'Open shortcut tab':'打开快捷键页'},metadata);
    assert.deepEqual(plan.sites,[{rva:shortcuts.rva + call - 0x10,fileOffset:start + 0x10,word:0xa9410861,
      pointerRegister:1,lengthRegister:2,replayFirst:true,role:'快捷键说明'}]);
    assert.deepEqual(plan.entries.map(entry => entry.translated),['打开快捷键页']);
  }
});

function settingsFixture({ matched = 0x810, frameShift = 0 } = {}) {
  const imageBase = 0x100000000, buffer = Buffer.alloc(0x20000);
  const name = 'google3/third_party/jetski/cli/model/model.SettingsModel.renderFieldLines';
  const fn = {name,rva:0x100,fileOffset:0x100,size:5056};
  const words = [0x912b83fb,0x9140537b,0xa9400b61,0x912b43fb,0x9140537b,
    0xa9401b65,0xf100005f,0x9a861044,0x9a851023];
  const equal = {name:'runtime.memequal', rva:0x6000};
  const equalCall = matched - 0x2c;
  buffer.writeUInt32LE(0x94000000 + (equal.rva - fn.rva - equalCall) / 4, fn.fileOffset + equalCall);
  buffer.writeUInt32LE(0x37000140, fn.fileOffset + equalCall + 4);
  words[0] += frameShift * 1024;
  words[3] += frameShift * 1024;
  words.forEach((word,index) => buffer.writeUInt32LE(word,fn.fileOffset + matched + index * 4));
  const hintName = 'google3/third_party/jetski/cli/model/model.SettingsModel.wrapHint';
  const hint = {name:hintName,rva:0x3000,fileOffset:0x3000,size:496};
  [0xf9400b90,0xd12783f1,0xeb10023f,0x54000e09].forEach((word,index) => buffer.writeUInt32LE(word,hint.fileOffset + index * 4));
  const metadata = {imageBase,functions:new Map([[name,fn],[hintName,hint],[equal.name,equal]]),ambiguousFunctions:new Set()};
  const dictionary = {strings:{'cli-ui:slow':'慢速','cli-ui:colorblind-friendly dark':'色盲友好深色',
    'cli-ui:My editor':'我的编辑器'}};
  return {imageBase,buffer,metadata,dictionary};
}

test('settings content translation is limited to recognized option display text', () => {
  const f = settingsFixture(), before = Buffer.from(f.buffer);
  const plan = collectCliSettingsDisplayStrings(f.buffer,f.dictionary,f.metadata);
  assert.deepEqual(plan.entries.map(({original,translated}) => [original,translated]),
    [['colorblind-friendly dark','色盲友好深色'],['slow','慢速']]);
  assert.equal(plan.sites[0].rva,0x930,'unmatched/custom values jump past this site');
  assert.equal(plan.sites[0].pointerRegister,3);
  assert.equal(plan.sites[0].lengthRegister,4);
  assert.ok(f.buffer.equals(before));
});

test('option layout follows the built-in match and preserves hints when that match changes', () => {
  const f = settingsFixture({matched:0x818, frameShift:0x280});
  const collect = () => collectCliSettingsDisplayStrings(f.buffer,f.dictionary,f.metadata);
  assert.equal(collect().sites[0].rva,0x938);
  f.buffer.writeUInt32LE(0x37000141,0x100 + 0x818 - 0x28); // different condition register
  const plan = collect();
  assert.deepEqual(plan.unsupported,['设置选项']);
  assert.deepEqual(plan.sites.map(site => site.rva),[0x3000]);
  assert.equal(plan.entries.some(entry => entry.original === 'slow'),false);
});

test('settings heap values translate without modifying their original string or other registers', {
  skip:process.platform !== 'darwin' || process.arch !== 'arm64',
}, () => {
  const directory = mkdtempSync(join(tmpdir(),'agy-settings-display-'));
  try {
    const f = settingsFixture(), plan = collectCliSettingsDisplayStrings(f.buffer,f.dictionary,f.metadata);
    const site = plan.sites[0];
    f.buffer.writeUInt32LE(0xd65f03c0,site.fileOffset + 4);
    let pool = 0x7000;
    const result = applyCliContentDisplayStrings(f.buffer,plan,{
      codeAddress:f.imageBase + 0x9000,codeFileOffset:0x9000,capacity:4096,
      tableAddress:f.imageBase + 0xb000,
      allocateString(bytes) { const offset = pool; bytes.copy(f.buffer,pool); pool += bytes.length + 1; return f.imageBase + offset; },
    });
    result.table.copy(f.buffer,0xb000);
    const imagePath = join(directory,'image.bin'),sourcePath = join(directory,'probe.c'),executable = join(directory,'probe');
    writeFileSync(imagePath,f.buffer);
    writeFileSync(sourcePath,String.raw`
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <libkern/OSCacheControl.h>
__attribute__((naked)) static void probe(void *entry, const char *text, uint64_t length, uint64_t *out) {
  __asm__(
    "stp x29,x30,[sp,#-32]!\n"
    "stp x19,x20,[sp,#16]\n"
    "mov x29,sp\n"
    "mov x19,x3\n"
    "mov x20,x0\n"
    "mov x0,#0x50\n"
    "mov x4,x2\n"
    "mov x5,#0x55\n"
    "mov x6,#0x56\n"
    "mov x7,#0x57\n"
    "mov x8,#0x58\n"
    "cmp x2,#0\n"
    "blr x20\n"
    "stp x3,x4,[x19]\n"
    "stp x0,x1,[x19,#16]\n"
    "stp x2,x5,[x19,#32]\n"
    "stp x6,x7,[x19,#48]\n"
    "str x8,[x19,#64]\n"
    "mrs x17,nzcv\n"
    "str x17,[x19,#72]\n"
    "ldp x19,x20,[sp,#16]\n"
    "ldp x29,x30,[sp],#32\n"
    "ret\n"
  );
}
int main(int argc,char **argv) {
  if (argc != 2) return 2;
  int fd = open(argv[1],O_RDONLY); struct stat st;
  if (fd < 0 || fstat(fd,&st)) return 3;
  uint8_t *image = mmap(NULL,st.st_size,PROT_READ | PROT_WRITE,MAP_PRIVATE,fd,0);
  if (image == MAP_FAILED) return 4;
  close(fd); sys_icache_invalidate(image,st.st_size);
  if (mprotect(image,st.st_size,PROT_READ | PROT_EXEC)) return 5;
  const char *english[] = {"slow","colorblind-friendly dark","slow.json","colorblind-friendly dark!","slo"};
  const char *chinese[] = {"慢速","色盲友好深色"};
  for (unsigned i = 0; i < 5; i++) {
    char *text = strdup(english[i]); if (!text) return 6;
    uint64_t out[10] = {0}; size_t length = strlen(text);
    probe(image + 0x930,text,length,out);
    const char *want = i < 2 ? chinese[i] : text;
    if (out[1] != strlen(want) || memcmp((void *)out[0],want,strlen(want)) ||
        out[2] != 0x50 || out[3] != (uint64_t)text || out[4] != length || out[5] != 0x55 ||
        out[6] != 0x56 || out[7] != 0x57 || out[8] != 0x58 || out[9] != 0x20000000 ||
        strcmp(text,english[i]) || (i >= 2 && out[0] != (uint64_t)text)) return 7;
    free(text);
  }
  puts("5 settings display cases passed");
  munmap(image,st.st_size); return 0;
}
`);
    execFileSync('xcrun',['clang','-arch','arm64','-O0',sourcePath,'-o',executable],{stdio:'pipe'});
    assert.match(execFileSync(executable,[imagePath],{encoding:'utf8'}),/5 settings display cases passed/);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});

test('server notices match complete heap text only at their display sites', {
  skip:process.platform !== 'darwin' || process.arch !== 'arm64',
}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-notice-display-'));
  try {
    const imageBase = 0x100000000, buffer = Buffer.alloc(0x20000);
    let pool = 0x7000;
    const allocateString = bytes => {
      const offset = pool;
      bytes.copy(buffer, pool); pool += bytes.length + 1;
      return imageBase + offset;
    };
    const pairs = [['Auto is now the default agent mode', 'Auto 已成为默认代理模式'],
      ['Press Shift+Tab to switch agent modes, or change Agent Mode in /config.', '按 Shift+Tab 切换代理模式，也可在 /config 中修改代理模式。']];
    const entries = pairs.map(([original, translated]) => ({original, translated,
      sourceRva:allocateString(Buffer.from(original)) - imageBase, sourceLength:Buffer.byteLength(original)}));
    for (const [index, matchContent] of [true, false, true].entries()) {
      const site = {rva:0x1000 + index * 0x1000, fileOffset:0x1000 + index * 0x1000,
        word:0xa9401ca6, pointerRegister:6, lengthRegister:7, replayFirst:true};
      if (index === 2) site.requireBooleanField = {baseRegister:27,pointerOffset:8,fieldOffset:8};
      buffer.writeUInt32LE(site.word, site.fileOffset); // ldp x6,x7,[x5]
      buffer.writeUInt32LE(0xd65f03c0, site.fileOffset + 4);
      const result = applyCliDisplayStrings(buffer, {imageBase, entries, sites:[site], matchContent}, {
        codeAddress:imageBase + 0x9000 + index * 0x1000, codeFileOffset:0x9000 + index * 0x1000,
        capacity:4096, tableAddress:imageBase + 0xd000 + index * 0x1000, allocateString,
      });
      result.table.copy(buffer, 0xd000 + index * 0x1000);
    }
    const imagePath = join(directory, 'image.bin'), sourcePath = join(directory, 'probe.c');
    const executable = join(directory, 'probe');
    writeFileSync(imagePath, buffer);
    writeFileSync(sourcePath, String.raw`
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <libkern/OSCacheControl.h>

__attribute__((naked)) static void probe(void *entry, uint64_t *header, uint64_t *out, uint64_t *scope) {
  __asm__(
    "stp x29,x30,[sp,#-32]!\n"
    "stp x19,x20,[sp,#16]\n"
    "str x27,[sp,#-16]!\n"
    "mov x27,x3\n"
    "mov x29,sp\n"
    "mov x19,x2\n"
    "mov x20,x0\n"
    "mov x5,x1\n"
    "mov x0,#0x50\n"
    "mov x1,#0x51\n"
    "mov x2,#0x52\n"
    "mov x3,#0x53\n"
    "mov x4,#0x54\n"
    "mov x8,#0x58\n"
    "mov x17,#0x60000000\n"
    "msr nzcv,x17\n"
    "blr x20\n"
    "stp x6,x7,[x19]\n"
    "stp x0,x1,[x19,#16]\n"
    "stp x2,x3,[x19,#32]\n"
    "stp x4,x5,[x19,#48]\n"
    "str x8,[x19,#64]\n"
    "mrs x17,nzcv\n"
    "str x17,[x19,#72]\n"
    "ldr x27,[sp],#16\n"
    "ldp x19,x20,[sp,#16]\n"
    "ldp x29,x30,[sp],#32\n"
    "ret\n"
  );
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int fd = open(argv[1], O_RDONLY);
  struct stat st;
  if (fd < 0 || fstat(fd, &st)) return 3;
  uint8_t *image = mmap(NULL, st.st_size, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  if (image == MAP_FAILED) return 4;
  close(fd); sys_icache_invalidate(image, st.st_size);
  if (mprotect(image, st.st_size, PROT_READ | PROT_EXEC)) return 5;
  const char *english[] = {
    "Auto is now the default agent mode",
    "Press Shift+Tab to switch agent modes, or change Agent Mode in /config.",
    "Auto is now the default agent mod!", "User notice", "Auto is now the default agent mode"
  };
  const char *chinese[] = {
    "Auto 已成为默认代理模式", "按 Shift+Tab 切换代理模式，也可在 /config 中修改代理模式。"
  };
  unsigned checked = 0;
  for (unsigned mode = 0; mode < 5; mode++) for (unsigned c = 0; c < 5; c++) {
    char *text = strdup(english[c]);
    if (!text) return 6;
    uint64_t length = strlen(text) - (c == 4 ? 1 : 0);
    uint64_t header[] = {(uint64_t)text, length, 0x12345678}, before[3], out[10] = {0};
    memcpy(before, header, sizeof(header));
    uint64_t skill[] = {0, mode == 2 ? 1 : 0};
    uint64_t scope[] = {0, mode == 4 ? 0 : (uint64_t)skill};
    const size_t entry = mode < 2 ? (mode + 1) * 0x1000 : 0x3000;
    probe(image + entry, header, out, scope);
    const int matched = (mode == 0 || mode == 2) && c < 2;
    const char *expected = matched ? chinese[c] : text;
    const size_t expected_length = matched ? strlen(expected) : length;
    if (out[1] != expected_length || memcmp((void *)out[0], expected, expected_length) ||
        (!matched && out[0] != (uint64_t)text) ||
        out[2] != 0x50 || out[3] != 0x51 || out[4] != 0x52 || out[5] != 0x53 || out[6] != 0x54 ||
        out[7] != (uint64_t)header || out[8] != 0x58 || (mode != 1 && out[9] != 0x60000000) ||
        memcmp(before, header, sizeof(header)) || strcmp(text, english[c])) {
      fprintf(stderr,"notice mode %u case %u mismatch\n",mode,c); return 7;
    }
    free(text); checked++;
  }
  printf("%u notice display cases passed\n", checked);
  munmap(image, st.st_size);
  return 0;
}
`);
    execFileSync('xcrun', ['clang', '-arch', 'arm64', '-O0', sourcePath, '-o', executable], {stdio:'pipe'});
    assert.match(execFileSync(executable, [imagePath], {encoding:'utf8'}), /25 notice display cases passed/);
  } finally { rmSync(directory, {recursive:true, force:true}); }
});

test('renderNavHints replaces NavHints in 1.6.4+ while keeping legacy NavHints support', () => {
  const imageBase = 0x100000000;
  const renderName = 'google3/third_party/golang/charm_land/lipgloss/v/v2/lipgloss.Style.Render';
  const hintStyleCopy = [0xd2800158, 0xacc14490, 0xac814470, 0xacc14490, 0xac814470,
    0xd1000718, 0xb5ffff78, 0xf9400099, 0xf9000079];
  for (const [symbol, offset, ptrReg, lenReg, words] of [
    ['NavHints', 0x1f4, 3, 6, [0xa9411863, 0xf9029fe6, 0xf90537e3, 0x8b011003,
      0xf90533e3, 0x912aa3fb, 0xa9001764, 0x910023e3, 0x911523e4,
      ...hintStyleCopy, 0x912aa3e0, 0xb24003e1, 0xaa0103e2]],
    ['renderNavHints', 0x2c0, 5, 6, [0xa94118e5, 0xf902b7e6, 0xf90803e5, 0x8b081005,
      0xf907ffe5, 0x912b43fb, 0xa9001363, 0x910023e3, 0x9115e3e4,
      ...hintStyleCopy, 0x912b43e0, 0xb24003e1, 0xaa0103e2]],
  ]) {
    const buffer = Buffer.alloc(0x1000);
    const fnName = `google3/third_party/jetski/cli/render/render.${symbol}`;
    const helper = {rva:0x100, fileOffset:0x100, size:0x500};
    const styleRender = {rva:0x800, fileOffset:0x800, size:16};
    const bl = (0x94000000 | (((styleRender.rva - (helper.rva + offset + words.length * 4)) / 4) & 0x3ffffff)) >>> 0;
    [...words, bl].forEach((word, index) => buffer.writeUInt32LE(word >>> 0, helper.fileOffset + offset + index * 4));
    buffer.write('Help', 0x900);
    const metadata = {imageBase, functions:new Map([[fnName, helper], [renderName, styleRender]]),
      segments:[{name:'__TEXT', sections:[{name:'__rodata', fileOffset:0x900, address:imageBase + 0x900, size:4}]}]};
    const plan = collectCliDisplayStrings(buffer, {'Help':'帮助'}, metadata);
    const navSite = plan.sites.find(site => site.role === '导航提示 NavHints');
    assert.ok(navSite, `${symbol} should match 导航提示 NavHints`);
    assert.equal(navSite.rva, helper.rva + offset);
    assert.equal(navSite.pointerRegister, ptrReg);
    assert.equal(navSite.lengthRegister, lenReg);
    assert.equal(plan.unsupported.includes('导航提示 NavHints'), false);
  }
});

test('collectCliLiteralEntries extracts only referenced __text and static Go string headers, avoiding substring pollution', () => {
  const imageBase = 0x100000000;
  const buffer = Buffer.alloc(0x4000);
  // Layout: __text at 0x1000..0x1800, __rodata at 0x2000..0x2400, __DATA_CONST.__rodata at 0x3000..0x3200
  const roBase = 0x2000;
  const textOff = 0x1000;
  const dataOff = 0x3000;

  // Put "connection button option " (contains "on" 3 times unreferenced), then real literals:
  // "on" (referenced by ADRP+ADD+MOVZ), "Switch View" (referenced across write barrier), "Settings" (referenced by static header).
  buffer.write('connection button option ', roBase + 0x00);
  const onOff = 0x40;
  buffer.write('on', roBase + onOff);
  const switchOff = 0x60;
  buffer.write('Switch View', roBase + switchOff);
  const settingsOff = 0x80;
  buffer.write('Settings', roBase + settingsOff);

  // Code 1 at textOff + 0x00: ADRP X0, "on"; ADD X0, X0, #off; MOVZ X1, #2
  const [adrp1, add1] = addressInstructions(0, imageBase + roBase + onOff, imageBase + textOff);
  buffer.writeUInt32LE(adrp1, textOff);
  buffer.writeUInt32LE(add1, textOff + 4);
  buffer.writeUInt32LE((0xd2800001 | (2 << 5)) >>> 0, textOff + 8);

  // Code 2 at textOff + 0x40: MOVZ X3, #11; 8 NOPs (simulating GC write barrier); ADRP X4, "Switch View"; ADD X4, X4, #off
  buffer.writeUInt32LE((0xd2800003 | (11 << 5)) >>> 0, textOff + 0x40);
  for (let k = 1; k <= 8; k++) buffer.writeUInt32LE(0xd503201f, textOff + 0x40 + k * 4);
  const [adrp2, add2] = addressInstructions(4, imageBase + roBase + switchOff, imageBase + textOff + 0x64);
  buffer.writeUInt32LE(adrp2, textOff + 0x64);
  buffer.writeUInt32LE(add2, textOff + 0x68);

  // Static Go string header in __DATA_CONST.__rodata for "Settings" (ptr, len=8)
  buffer.writeBigUInt64LE(BigInt(imageBase + roBase + settingsOff), dataOff);
  buffer.writeBigUInt64LE(8n, dataOff + 8);

  const metadata = {
    imageBase,
    segments: [
      {
        name: '__TEXT',
        sections: [
          { name: '__text', fileOffset: textOff, address: imageBase + textOff, size: 0x200 },
          { name: '__rodata', fileOffset: roBase, address: imageBase + roBase, size: 0x200 },
        ],
      },
      {
        name: '__DATA_CONST',
        sections: [
          { name: '__rodata', fileOffset: dataOff, address: imageBase + dataOff, size: 0x100, zeroFill: false },
        ],
      },
    ],
  };

  const sources = new Map([
    ['on', '开'],
    ['Switch View', '切换视图'],
    ['Settings', '设置'],
    ['button', '按钮'], // only appears unreferenced inside "connection button option "
  ]);
  const entries = collectCliLiteralEntries(buffer, metadata, sources);
  const originals = entries.map(e => e.original).sort();
  assert.deepEqual(originals, ['Settings', 'Switch View', 'on']);
  assert.equal(entries.filter(e => e.original === 'on').length, 1, 'must not match unreferenced "on" substrings');
  assert.equal(entries.find(e => e.original === 'on').sourceRva, roBase + onOff);
});

test('matchContent ARM64 binary-search and 8-byte ldr lookup handles all lengths, buckets, mismatches and flags', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-match-bsearch-'));
  try {
    const imageBase = 0x100000000, buffer = Buffer.alloc(0x20000);
    let pool = 0x7000;
    const allocateString = bytes => {
      const offset = pool;
      bytes.copy(buffer, pool); pool += bytes.length + 1;
      return imageBase + offset;
    };
    // Intentionally unsorted lengths covering 1, 7, 8, 9, 16, 17, 24 bytes and duplicate lengths!
    const pairs = [
      ['123456789012345678901234', '二十四字节'],
      ['a', '单'],
      ['12345678', '八字节一'],
      ['1234567', '七字节'],
      ['abcdefgh', '八字节二'],
      ['123456789', '九字节一'],
      ['abcdefghi', '九字节二'],
      ['1234567890123456', '十六字节一'],
      ['abcdefghijklmnop', '十六字节二'],
      ['12345678901234567', '十七字节'],
    ];
    const entries = pairs.map(([original, translated]) => ({
      original, translated, sourceLength: Buffer.byteLength(original),
    }));
    const site = { rva: 0x1000, fileOffset: 0x1000, word: 0xa9401ca6, pointerRegister: 6, lengthRegister: 7, replayFirst: true };
    buffer.writeUInt32LE(site.word, site.fileOffset);
    buffer.writeUInt32LE(0xd65f03c0, site.fileOffset + 4);
    const result = applyCliContentDisplayStrings(buffer, { imageBase, entries, sites: [site], matchContent: true }, {
      codeAddress: imageBase + 0x9000, codeFileOffset: 0x9000, capacity: 4096,
      tableAddress: imageBase + 0xd000, allocateString,
    });
    result.table.copy(buffer, 0xd000);

    // Verify table is sorted by sourceLength
    let prevLen = -1;
    for (let i = 0; i < entries.length; i++) {
      const len = result.table.readUInt32LE(i * 16 + 4);
      assert.ok(len >= prevLen, 'matchContent table must be sorted by sourceLength');
      prevLen = len;
    }

    const imagePath = join(directory, 'image.bin'), sourcePath = join(directory, 'probe.c'), executable = join(directory, 'probe');
    writeFileSync(imagePath, buffer);
    writeFileSync(sourcePath, String.raw`
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#include <libkern/OSCacheControl.h>

__attribute__((naked)) static void probe(void *entry, uint64_t *header, uint64_t *out) {
  __asm__(
    "stp x29,x30,[sp,#-32]!\n"
    "stp x19,x20,[sp,#16]\n"
    "mov x29,sp\n"
    "mov x19,x2\n"
    "mov x20,x0\n"
    "mov x5,x1\n"
    "mov x17,#0xa0000000\n"
    "msr nzcv,x17\n"
    "blr x20\n"
    "stp x6,x7,[x19]\n"
    "mrs x17,nzcv\n"
    "str x17,[x19,#16]\n"
    "ldp x19,x20,[sp,#16]\n"
    "ldp x29,x30,[sp],#32\n"
    "ret\n"
  );
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  int fd = open(argv[1], O_RDONLY);
  struct stat st;
  if (fd < 0 || fstat(fd, &st)) return 3;
  uint8_t *image = mmap(NULL, st.st_size, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  if (image == MAP_FAILED) return 4;
  close(fd); sys_icache_invalidate(image, st.st_size);
  if (mprotect(image, st.st_size, PROT_READ | PROT_EXEC)) return 5;

  const char *inputs[] = {
    "", "a", "b", "1234567", "123456x", "12345678", "abcdefgh", "abcdefgx",
    "123456789", "abcdefghi", "abcdefghx", "1234567890123456", "abcdefghijklmnop",
    "123456789012345x", "x234567890123456", "12345678901234567", "1234567890123456x",
    "123456789012345678901234", "12345678901234567890123x", "way longer than any entry in the table"
  };
  const char *expected[] = {
    "", "单", "b", "七字节", "123456x", "八字节一", "八字节二", "abcdefgx",
    "九字节一", "九字节二", "abcdefghx", "十六字节一", "十六字节二",
    "123456789012345x", "x234567890123456", "十七字节", "1234567890123456x",
    "二十四字节", "12345678901234567890123x", "way longer than any entry in the table"
  };
  size_t n = sizeof(inputs) / sizeof(*inputs);
  for (size_t i = 0; i < n; i++) {
    char *text = strdup(inputs[i]);
    uint64_t header[] = {(uint64_t)text, strlen(text)};
    uint64_t out[3] = {0};
    probe(image + 0x1000, header, out);
    size_t wantLen = strlen(expected[i]);
    if (out[1] != wantLen || (wantLen && memcmp((void *)out[0], expected[i], wantLen)) || out[2] != 0xa0000000) {
      fprintf(stderr, "case %zu failed: got len=%llu flags=0x%llx\n", i, out[1], out[2]);
      return 7;
    }
    free(text);
  }
  printf("%zu bsearch+ldr cases passed\n", n);
  munmap(image, st.st_size);
  return 0;
}
`);
    execFileSync('xcrun', ['clang', '-arch', 'arm64', '-O0', sourcePath, '-o', executable], { stdio: 'pipe' });
    assert.match(execFileSync(executable, [imagePath], { encoding: 'utf8' }), /20 bsearch\+ldr cases passed/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('stringLengthImmediate and cached rodata index handle 32-bit/64-bit ORR immediates and reuse index across queries', () => {
  // Exhaustively verify 64-bit ORR Xr, XZR, #imm against reference bitmask decoding.
  function refOrr64(word) {
    const n = (word >>> 22) & 1, immr = (word >>> 16) & 63, imms = (word >>> 10) & 63;
    const length = 31 - Math.clz32((n << 6) | ((~imms) & 63));
    if (length < 1) return null;
    const levels = (1 << length) - 1, set = imms & levels, rotate = immr & levels;
    if (set === levels) return null;
    const width = 1 << length, mask = (1n << BigInt(width)) - 1n;
    const ones = (1n << BigInt(set + 1)) - 1n;
    const element = ((ones >> BigInt(rotate)) | (ones << BigInt(width - rotate))) & mask;
    let value = 0n;
    for (let bit = 0; bit < 64; bit += width) value |= element << BigInt(bit);
    return value <= 0xffffn ? Number(value) : null;
  }
  for (let n = 0; n <= 1; n++) {
    for (let immr = 0; immr < 64; immr++) {
      for (let imms = 0; imms < 64; imms++) {
        const word = (0xb20003e3 | (n << 22) | (immr << 16) | (imms << 10)) >>> 0;
        assert.equal(stringLengthImmediate(word, 3), refOrr64(word));
      }
    }
  }

  // Build a real-sized (>= 64 KB __text) synthetic binary to exercise caching + 32-bit/64-bit ORR + ADR + data headers.
  const imageBase = 0x100000000;
  const textOff = 0x1000, textSize = 0x10000;
  const roOff = 0x12000, roSize = 0x1000;
  const dataOff = 0x14000, dataSize = 0x200;
  const buffer = Buffer.alloc(0x15000);
  buffer.write('Alpha123', roOff + 0x00); // len 8 -> ORR X1, XZR, #8 (N=1, immr=61, imms=0)
  buffer.write('Beta', roOff + 0x20);     // len 4 -> ORR W2, WZR, #4 (N=0, immr=30, imms=0)
  buffer.write('OK', roOff + 0x40);       // len 2 -> MOVZ X1, #2
  buffer.write('Gamma', roOff + 0x60);    // len 5 -> static data header

  // ADRP+ADD + 64-bit ORR X1, XZR, #8
  const [a1, d1] = addressInstructions(0, imageBase + roOff + 0x00, imageBase + textOff);
  buffer.writeUInt32LE(a1, textOff);
  buffer.writeUInt32LE(d1, textOff + 4);
  buffer.writeUInt32LE((0xb24003e1 | (61 << 16)) >>> 0, textOff + 8);

  // ADRP+ADD + 32-bit ORR W2, WZR, #4
  const [a2, d2] = addressInstructions(0, imageBase + roOff + 0x20, imageBase + textOff + 0x40);
  buffer.writeUInt32LE(a2, textOff + 0x40);
  buffer.writeUInt32LE(d2, textOff + 0x44);
  buffer.writeUInt32LE((0x320003e2 | (30 << 16)) >>> 0, textOff + 0x48);

  // ADR X0, "OK" + MOVZ X1, #2 (within ±1 MiB)
  const adrDelta = (roOff + 0x40) - (textOff + 0x80);
  const adrWord = (0x10000000 | ((adrDelta & 3) << 29) | (((adrDelta >>> 2) & 0x7ffff) << 5)) >>> 0;
  buffer.writeUInt32LE(adrWord, textOff + 0x80);
  buffer.writeUInt32LE((0xd2800001 | (2 << 5)) >>> 0, textOff + 0x84);

  // Static Go string header for "Gamma"
  buffer.writeBigUInt64LE(BigInt(imageBase + roOff + 0x60), dataOff);
  buffer.writeBigUInt64LE(5n, dataOff + 8);

  const metadata = {
    imageBase,
    segments: [
      {
        name: '__TEXT',
        sections: [
          { name: '__text', fileOffset: textOff, address: imageBase + textOff, size: textSize },
          { name: '__rodata', fileOffset: roOff, address: imageBase + roOff, size: roSize },
        ],
      },
      {
        name: '__DATA_CONST',
        sections: [{ name: '__rodata', fileOffset: dataOff, address: imageBase + dataOff, size: dataSize, zeroFill: false }],
      },
    ],
  };

  const idx1 = getCliRodataIndex(buffer, metadata);
  const idx2 = getCliRodataIndex(buffer, metadata);
  assert.equal(idx1, idx2, 'real-sized binary should reuse cached rodata index per metadata');
  assert.deepEqual(idx1.adrOffs, [0x40]);

  const first = collectCliLiteralEntries(buffer, metadata, new Map([
    ['Alpha123', '甲'], ['Beta', '乙'], ['OK', '好'], ['Gamma', '丙'],
  ]));
  assert.deepEqual(first.map(e => e.original).sort(), ['Alpha123', 'Beta', 'Gamma', 'OK']);

  const second = collectCliLiteralEntries(buffer, metadata, new Map([['Gamma', '丙'], ['OK', '确定']]));
  assert.deepEqual(second.map(e => e.original).sort(), ['Gamma', 'OK']);
});
