import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { cliOutputCommand, commandLineTranslator } from '../runtime/cli-command-output.mjs';
import { localizeCliNativeHelp } from '../runtime/cli-native-help.mjs';

const dictionary = JSON.parse(readFileSync(new URL('../runtime/translations.json', import.meta.url)));
test('administrative output keeps JSON, prompts, endpoints and commands intact', () => {
  for (const args of [['plugins','validate','--json'], ['plugin','list','--json'], ['plugin','validate','-json'], ['plugins','list','-json']]) {
    assert.deepEqual(cliOutputCommand(args), {command:'plugin', action:args[1], machineOutput:true});
  }
  for (const args of [['-p','mcp'], ['remote-control','serve'], ['--print','plugin list']]) assert.equal(cliOutputCommand(args), null);
  assert.deepEqual(cliOutputCommand(['acp']), {command:'acp', action:undefined});
  assert.deepEqual(cliOutputCommand(['mic-serve']), {command:'mic-serve', action:undefined});
  assert.deepEqual(cliOutputCommand(['--model', 'dummy', 'mcp', 'list'], new Set(['--model'])), {command:'mcp', action:'list'});
  assert.deepEqual(cliOutputCommand(['agent']), {command:'agents', action:undefined});
  assert.deepEqual(cliOutputCommand(['remote-control','typo']), {command:'remote-control', action:'typo'});
  const mcp = commandLineTranslator('mcp', 'list', dictionary);
  const header = 'NAME        TYPE   STATUS    COMMAND/URL';
  assert.match(mcp(header, false), /名称.*类型.*状态.*命令\/URL/);
  assert.equal(mcp('my enabled  stdio  disabled  echo enabled disabled', false), 'my enabled  stdio  已停用    echo enabled disabled');
  const plugin = commandLineTranslator('plugin','list',dictionary);
  assert.equal(plugin('- My (enabled) (disabled, 1.0)', false), '- My (enabled)（已停用，1.0）');
  assert.equal(plugin('    Source:     enabled', false), '    来源：enabled');
  const pluginImport = commandLineTranslator('plugin','import',dictionary);
  assert.equal(pluginImport('          ✔ mcpServers  : 1 installed (echo)', false), '          ✔ MCP 服务器：已安装 1 (echo)');
});
test('plugin validation renders the diagnostic and retains the exact path and invalid value', () => {
  const validate = commandLineTranslator('plugin', 'validate', dictionary);
  assert.equal(validate('  ✗ plugin.json: a b is not a directory', false), '  ✗ plugin.json: a b 不是目录');
  assert.equal(validate('Error: validation failed: 1 error, 0 warnings', true), '错误：校验失败：1 个错误，0 条警告');
  assert.equal(validate('  ✗ plugin.json: (line 2:9): invalid value for string field name: 42. The loader skips this plugin', false),
    '  ✗ plugin.json: 第 2 行第 9 列的字符串字段 name 包含无效值 42。加载器将跳过此插件');
  assert.equal(validate('  ⚠ plugin.json: logo file "missing.svg" doesn\'t exist, so the plugin shows a generic icon and the Marketplace build fails', false),
    '  ⚠ plugin.json: 找不到 logo 文件 "missing.svg"，插件将显示通用图标，市场构建也会失败');
  assert.equal(localizeCliNativeHelp('Usage: agy plugin <command>\nError: missing plugin command\n', dictionary, validate),
    '用法：agy plugin <command>\n错误：缺少插件子命令\n');
});

test('plain-text changelog print translates Markdown while structured output and prompts follow the native path', () => {
  const flags = new Set(['--model','-p','--print','--prompt','--output-format','--input-format']);
  for (const args of [['-p','/changelog'], ['--print=/changelog','--output-format=text'],
    ['--model','example','--prompt','/changelog']]) {
    assert.deepEqual(cliOutputCommand(args,flags), {command:'changelog',action:'markdown'});
  }
  for (const args of [['-p','/changelog','--output-format','json'],
    ['-p','/changelog','--input-format','stream-json'], ['-p','/changelog','--disable-slash-commands'],
    ['-p','/changelog details']]) {
    assert.equal(cliOutputCommand(args,flags), null);
  }
  const translate = commandLineTranslator('changelog','markdown',dictionary);
  assert.equal(translate('# Antigravity CLI Changelog',false), '# Antigravity CLI 更新说明');
  const notes = JSON.parse(readFileSync(new URL('../runtime/cli-release-notes.zh-CN.json',import.meta.url)));
  const [original,translated] = Object.entries(notes)[0];
  assert.equal(translate('- ' + original,false), '- ' + translated);
});

test('usage translates text labels and preserves structured output, percentages and timestamps', () => {
  for (const args of [['usage','--json'], ['usage','-json=true'], ['usage','-output-format','stream-json'],
    ['--output-format=json','usage'], ['-output-format','json','usage']]) {
    assert.deepEqual(cliOutputCommand(args), {command:'usage', machineOutput:true});
  }
  for (const args of [['usage'], ['usage','--json','--json=false'],
    ['--output-format=json','usage','--output-format=text'], ['usage','--','--json']]) {
    assert.deepEqual(cliOutputCommand(args), {command:'usage', machineOutput:false});
  }
  const translate = commandLineTranslator('usage',undefined,dictionary);
  assert.equal(translate('Gemini Models\tWeekly Limit Remaining\t78%\t2026-12-01T01:02:03Z',false),
    'Gemini 模型\t每周剩余额度\t78%\t2026-12-01T01:02:03Z');
  assert.equal(translate('New Model Group\tFive Hour Limit Remaining\t0%\t2026-12-01T02:03:04Z',false),
    'New Model Group\t5 小时剩余额度\t0%\t2026-12-01T02:03:04Z');
  assert.equal(translate('Gemini Models\tWeekly Limit Remaining\tquota info unavailable\t-',false),
    'Gemini 模型\t每周剩余额度\t额度信息不可用\t-');
});

test('login, logout and new plugin validate warnings translate while preserving identities', () => {
  assert.deepEqual(cliOutputCommand(['login', '--status']), {command:'login', action:'--status'});
  assert.deepEqual(cliOutputCommand(['logout']), {command:'logout', action:undefined});
  const login = commandLineTranslator('login', '--status', dictionary);
  assert.equal(login('Signed in as alice@example.com (Google OAuth).', false),
    '已登录为 alice@example.com（Google OAuth）。');
  assert.equal(login("Error: not signed in; run 'agy login' to sign in", true),
    "错误：尚未登录；请运行 'agy login' 登录");
  const logout = commandLineTranslator('logout', undefined, dictionary);
  assert.equal(logout('Signed out.', false), '已退出登录。');
  assert.equal(logout('Signed out of alice@example.com.', false), '已退出 alice@example.com 的登录状态。');
  const validate = commandLineTranslator('plugin', 'validate', dictionary);
  assert.equal(
    validate("  ⚠ .hidden/skill.md: skill won't be packaged in the Marketplace bundle, so it's dropped when packaged: starts with '.'. Move it out", false),
    "  ⚠ .hidden/skill.md: skill 不会纳入市场安装包，打包时将被忽略：starts with '.'。Move it out",
  );
});

test('conversation output keeps IDs and titles and localizes the table and diagnostics', () => {
  assert.deepEqual(cliOutputCommand(['conversations','list']), {command:'conversations', action:'list'});
  const translate = commandLineTranslator('conversations','list',dictionary);
  assert.equal(translate('ID                                    SIZE    MODIFIED          STATUS  TITLE',false),
    'ID                                    大小    修改时间          状态    标题');
  assert.equal(translate('00000000-0000-4000-8000-000000000000  8.0 KB  1970-01-01 08:01  idle    idle',false),
    '00000000-0000-4000-8000-000000000000  8.0 KB  1970-01-01 08:01  空闲    idle');
  assert.equal(translate('Error: invalid --sort "bo gus" (want size or age)',true),
    '错误：--sort 的值 "bo gus" 无效，可选 size 或 age');
});

test('command diagnostics reuse help messages and keep quoted flag values', () => {
  const plugin = commandLineTranslator('plugin', 'install', dictionary);
  assert.equal(plugin('Error: install requires a target', true), dictionary.strings['cli-help:Error: install requires a target']);
  const strings = {...dictionary.strings, 'cli-help:strconv.ParseBool: parsing %q: invalid syntax':'布尔值 %q 的格式无效'};
  const usage = commandLineTranslator('usage', undefined, strings);
  assert.equal(usage('Error: invalid boolean value "bad\\\"value" for  -json: strconv.ParseBool: parsing "bad\\\"value": invalid syntax', true),
    '错误：布尔值 "bad\\\"value" 无法用于选项 -json：布尔值 "bad\\\"value" 的格式无效');
  assert.equal(usage('Error: invalid boolean flag -json: custom provider error', true),
    '错误：布尔选项 -json 无效：custom provider error');
});

test('ACP streams native JSON-RPC and translates only its stderr diagnostics', {timeout:5000}, async (t) => {
  const runner = new URL('../runtime/cli-command-output.mjs',import.meta.url);
  const program = `import {runCliOutputCommand} from ${JSON.stringify(runner.href)};
    process.exitCode = await runCliOutputCommand(process.execPath, ['-e', process.argv[2]],
      {command:'acp'}, JSON.parse(process.argv[1]));`;
  const protocol = '{"jsonrpc":"2.0","error":{"message":"Error: flags provided but not defined: -bad"}}\n';
  const diagnostic = 'Usage: agy acp [flags]\nFlags:\n  -h  Show help\nError: flags provided but not defined: -bad\n';
  const command = `process.stdout.write(${JSON.stringify(protocol)});
    process.stderr.write(${JSON.stringify(diagnostic)});
    process.exitCode = 6;`;
  const strings = {'cli-command:common:flags provided but not defined: {1}':'未知选项：{1}'};
  const child = spawn(process.execPath,['--input-type=module','-e',program,'--',JSON.stringify(strings),command],{stdio:'pipe'});
  t.after(() => child.kill());
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', text => { out += text; });
  child.stderr.setEncoding('utf8').on('data', text => { err += text; });
  assert.deepEqual(await once(child,'close'),[6,null]);
  assert.equal(out,protocol);
  assert.equal(err,'用法：agy acp [flags]\n选项：\n  -h  显示帮助\n错误：未知选项：-bad\n');
});

test('conversation confirmation is displayed before the command reads an answer', {timeout:5000}, async (t) => {
  const runner = new URL('../runtime/cli-command-output.mjs',import.meta.url);
  const command = `process.stdout.write('Proceed to delete 2 conversation(s)? ');
    setImmediate(() => process.stdout.write('[y/N]: '));
    process.stdin.on('data', input => process.exit(input.toString() === 'n\\n' ? 3 : 4));`;
  const program = `import {runCliOutputCommand} from ${JSON.stringify(runner.href)};
    const dictionary = JSON.parse(process.argv[1]);
    process.exitCode = await runCliOutputCommand(process.execPath, ['-e', process.argv[2]],
      {command:'conversations',action:'clean'}, dictionary);`;
  const prompt = 'Proceed to delete 2 conversation(s)? [y/N]: ';
  const strings = {['cli-command:conversations:' + prompt]: '确认删除 2 个对话？[y/N]：'};
  const child = spawn(process.execPath,['--input-type=module','-e',program,'--',JSON.stringify(strings),command],{stdio:'pipe'});
  t.after(() => child.kill());
  const exited = once(child,'close');
  child.stdout.setEncoding('utf8');
  let out = '';
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.endsWith('[y/N]：')) child.stdin.end('n\n');
  }
  assert.deepEqual(await exited,[3,null]);
  assert.equal(out,'确认删除 2 个对话？[y/N]：');
});

test('1.6.0 server and remote-control pair commands route and localize status, skew and prompts', {timeout:5000}, async (t) => {
  const flags = new Set(['--hub-port', '--add-dir']);
  assert.deepEqual(cliOutputCommand(['server'], flags), {command:'server', action:undefined});
  assert.deepEqual(cliOutputCommand(['server', 'status'], flags), {command:'server', action:'status'});
  assert.deepEqual(cliOutputCommand(['--hub-port', '4400', 'server', 'restart', '--force'], flags),
    {command:'server', action:'restart'});
  assert.deepEqual(cliOutputCommand(['remote-control', 'pair', '--no-qr'], flags),
    {command:'remote-control', action:'pair'});
  assert.equal(cliOutputCommand(['agentview'], flags), null);
  assert.equal(cliOutputCommand(['agentview', '--needs-you'], flags), null);

  const strings = {
    'cli-command:server:Status: running': '状态：运行中',
    'cli-command:server:Status: inactive': '状态：未运行',
    'cli-command:server:Mode: local': '模式：本地',
    'cli-command:server:Detail: {1}': '详情：{1}',
    'cli-command:server:process {1} is alive but Heartbeat probe to http://{2} failed': '进程 {1} 仍在运行，但对 http://{2} 的心跳探测失败',
    'cli-command:server:Update: available ({1}; run {2})': '更新：有可用更新（{1}；请运行 {2}）',
    'cli-command:server:updated binary installed on disk ({1} -> {2})': '磁盘上已安装更新版本（{1} -> {2}）',
    'cli-command:server:[WARN] {1}.': '[警告] {1}。',
    'cli-command:server:Active turns: {1}': '进行中的轮次：{1}',
    'cli-command:server:--wait cannot be combined with --force': '--wait 不能与 --force 同时使用',
    'cli-command:remote-control:One-time link:': '一次性链接：',
    'cli-command:remote-control:Expires at {1} (in {2})': '过期时间：{1}（剩余 {2}）',
    ...dictionary.strings,
  };
  const server = commandLineTranslator('server', 'status', strings);
  assert.equal(server('Status: running', false), '状态：运行中');
  assert.equal(server('Status: inactive', false), '状态：未运行');
  assert.equal(server('Mode: local', false), '模式：本地');
  assert.equal(server('Detail: process 42 is alive but Heartbeat probe to http://127.0.0.1:4400 failed', false),
    '详情：进程 42 仍在运行，但对 http://127.0.0.1:4400 的心跳探测失败');
  assert.equal(server('Update: available (updated binary installed on disk (1.5.29 -> 1.6.0); run `agy server restart`)', false),
    '更新：有可用更新（磁盘上已安装更新版本（1.5.29 -> 1.6.0）；请运行 `agy server restart`）');
  assert.equal(server('[WARN] updated binary installed on disk (1.5.29 -> 1.6.0).', false),
    '[警告] 磁盘上已安装更新版本（1.5.29 -> 1.6.0）。');
  assert.equal(server('Active turns: 2', false), '进行中的轮次：2');
  assert.equal(server('Error: --wait cannot be combined with --force', true),
    '错误：--wait 不能与 --force 同时使用');

  const pair = commandLineTranslator('remote-control', 'pair', strings);
  assert.equal(pair('One-time link:', false), '一次性链接：');
  assert.equal(pair('Expires at 14:30 (in 5m0s)', false), '过期时间：14:30（剩余 5m0s）');

  const runner = new URL('../runtime/cli-command-output.mjs', import.meta.url);
  const prompt = 'Stop pid 123 and start a new shared CLI server? [y/N]: ';
  const command = `process.stdout.write(${JSON.stringify(prompt)});
    process.stdin.on('data', input => process.exit(input.toString() === 'n\\n' ? 0 : 1));`;
  const program = `import {runCliOutputCommand} from ${JSON.stringify(runner.href)};
    process.exitCode = await runCliOutputCommand(process.execPath, ['-e', process.argv[2]],
      {command:'server',action:'restart'}, JSON.parse(process.argv[1]));`;
  const restartStrings = {['cli-command:server:' + prompt]: '停止 PID 123 并启动新的共享 CLI 服务器？[y/N]：'};
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, '--', JSON.stringify(restartStrings), command], {stdio:'pipe'});
  t.after(() => child.kill());
  const exited = once(child, 'close');
  child.stdout.setEncoding('utf8');
  let out = '';
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.endsWith('[y/N]：')) child.stdin.end('n\n');
  }
  assert.deepEqual(await exited, [0, null]);
  assert.equal(out, '停止 PID 123 并启动新的共享 CLI 服务器？[y/N]：');
});

test('1.6.1 remote-control connected devices and unpair commands localize output, errors and confirmation', {timeout:5000}, async (t) => {
  assert.deepEqual(cliOutputCommand(['remote-control', 'unpair', '1']), {command:'remote-control', action:'unpair'});
  assert.deepEqual(cliOutputCommand(['remote-control', 'unpair']), {command:'remote-control', action:'unpair'});

  const strings = {
    'cli-command:remote-control:Connected devices: {1}': '已连接设备：{1}',
    'cli-command:remote-control:No devices connected.': '当前没有已连接的设备。',
    'cli-command:remote-control:Remote device': '远程设备',
    'cli-command:remote-control:{1}, connected {2}': '{1}，已连接 {2}',
    'cli-command:remote-control:Run `{1} unpair <number>` to remove a device.': '运行 `{1} unpair <number>` 可移除设备。',
    'cli-command:remote-control:Unpair {1}?': '取消与 {1} 的配对？',
    'cli-command:remote-control:It will be disconnected and will need to pair again to connect.': '该设备将断开连接，之后需要重新配对才能连接。',
    'cli-command:remote-control:Unpair? [y/N]: ': '确认取消配对？[y/N]：',
    'cli-command:remote-control:Not unpaired.': '未取消配对。',
    'cli-command:remote-control:Unpaired {1}.': '已取消与 {1} 的配对。',
    'cli-command:remote-control:Warning: {1}': '警告：{1}',
    'cli-command:remote-control:expected one device number, as `{1} status` lists it': '需要提供 1 个设备编号（按 `{1} status` 中列出的编号）',
    "cli-command:remote-control:couldn't list the connected devices: the remote-control daemon did not answer": '无法列出已连接的设备：远程控制后台进程未响应',
    'cli-command:remote-control:no device {1}; run `{2} status` to see the connected devices': '没有编号为 {1} 的设备；请运行 `{2} status` 查看已连接的设备',
    "cli-command:remote-control:couldn't unpair {1}; try again, or stop the daemon with `{2} stop`": '无法取消与 {1} 的配对；请重试，或运行 `{2} stop` 停止后台进程',
    ...dictionary.strings,
  };

  const status = commandLineTranslator('remote-control', 'status', strings);
  assert.equal(status('No devices connected.', false), '当前没有已连接的设备。');
  assert.equal(status('Connected devices: 2', false), '已连接设备：2');
  assert.equal(status('  1. Remote device, connected 2026-12-19 10:00', false), '  1. 远程设备，已连接 2026-12-19 10:00');
  assert.equal(status('  2. Pixel 9, connected 2026-12-19 10:00', false), '  2. Pixel 9，已连接 2026-12-19 10:00');
  assert.equal(status('  3. Remote device', false), '  3. 远程设备');
  assert.equal(status('  4. iPhone', false), '  4. iPhone');
  assert.equal(status('Run `agy remote-control unpair <number>` to remove a device.', false),
    '运行 `agy remote-control unpair <number>` 可移除设备。');
  assert.equal(status("Warning: couldn't list the connected devices: the remote-control daemon did not answer", true),
    '警告：无法列出已连接的设备：远程控制后台进程未响应');
  assert.equal(status('Warning: could not verify credentials (timeout); continuing.', true),
    '警告：无法验证凭据（timeout），继续运行。');

  const unpair = commandLineTranslator('remote-control', 'unpair', strings);
  assert.equal(unpair('Unpair Remote device, connected 2026-12-19 10:00?', false),
    '取消与 远程设备，已连接 2026-12-19 10:00 的配对？');
  assert.equal(unpair('Unpair Pixel 9?', false), '取消与 Pixel 9 的配对？');
  assert.equal(unpair('It will be disconnected and will need to pair again to connect.', false),
    '该设备将断开连接，之后需要重新配对才能连接。');
  assert.equal(unpair('Not unpaired.', false), '未取消配对。');
  assert.equal(unpair('Unpaired Pixel 9.', false), '已取消与 Pixel 9 的配对。');
  assert.equal(unpair('Unpaired Remote device.', false), '已取消与 远程设备 的配对。');
  assert.equal(unpair('Error: expected one device number, as `agy remote-control status` lists it', true),
    '错误：需要提供 1 个设备编号（按 `agy remote-control status` 中列出的编号）');
  assert.equal(unpair('Error: no device 3; run `agy remote-control status` to see the connected devices', true),
    '错误：没有编号为 3 的设备；请运行 `agy remote-control status` 查看已连接的设备');
  assert.equal(unpair("Error: couldn't unpair Pixel 9; try again, or stop the daemon with `agy remote-control stop`", true),
    '错误：无法取消与 Pixel 9 的配对；请重试，或运行 `agy remote-control stop` 停止后台进程');

  const runner = new URL('../runtime/cli-command-output.mjs', import.meta.url);
  const command = `process.stdout.write('Unpair Pixel 9?\\nIt will be disconnected and will need to pair again to connect.\\nUnpair? [y/N]: ');
    process.stdin.on('data', input => { process.stdout.write(input.toString() === 'n\\n' ? 'Not unpaired.\\n' : 'Unpaired Pixel 9.\\n'); process.exit(0); });`;
  const program = `import {runCliOutputCommand} from ${JSON.stringify(runner.href)};
    process.exitCode = await runCliOutputCommand(process.execPath, ['-e', process.argv[2]],
      {command:'remote-control',action:'unpair'}, JSON.parse(process.argv[1]));`;
  const unpairStrings = {
    'cli-command:remote-control:Unpair {1}?': '取消与 {1} 的配对？',
    'cli-command:remote-control:It will be disconnected and will need to pair again to connect.': '该设备将断开连接，之后需要重新配对才能连接。',
    'cli-command:remote-control:Unpair? [y/N]: ': '确认取消配对？[y/N]：',
    'cli-command:remote-control:Not unpaired.': '未取消配对。',
    'cli-command:remote-control:Unpaired {1}.': '已取消与 {1} 的配对。',
  };
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, '--', JSON.stringify(unpairStrings), command], {stdio:'pipe'});
  t.after(() => child.kill());
  const exited = once(child, 'close');
  child.stdout.setEncoding('utf8');
  let out = '';
  for await (const chunk of child.stdout) {
    out += chunk;
    if (out.endsWith('[y/N]：')) child.stdin.end('n\n');
  }
  assert.deepEqual(await exited, [0, null]);
  assert.equal(out, '取消与 Pixel 9 的配对？\n该设备将断开连接，之后需要重新配对才能连接。\n确认取消配对？[y/N]：未取消配对。\n');
});

test('1.6.2 plugin archive/import diagnostics and 1.6.1 changelog notes localize cleanly', () => {
  const { strings } = dictionary;
  const plugin = commandLineTranslator('plugin', 'install', strings);
  assert.equal(plugin('Cloning plugin from https://example.com/repo...', false), '正在从 https://example.com/repo 克隆插件…');
  assert.equal(plugin('Downloading plugin from https://example.com/p.zip...', false), '正在从 https://example.com/p.zip 下载插件…');
  assert.equal(plugin('Extracting plugin...', false), '正在解压插件…');
  assert.equal(plugin('Plugin "demo" is already installed.', false), '插件 "demo" 已安装。');
  assert.equal(plugin('Error: plugin "demo" from "official" is not installed', true), '错误：来自 "official" 的插件 "demo" 未安装');
  assert.equal(plugin('Error: unknown import option "--bad": only --force is supported', true), '错误：未知的导入选项 "--bad"，仅支持 --force');
  assert.equal(plugin('Error: no graphical display is available to open a browser', true), '错误：当前环境无图形界面，无法打开浏览器');

  const changelog = commandLineTranslator('changelog', undefined, strings);
  assert.equal(
    changelog('· Fixed print mode (`-p`) leaving background and daemon tasks running and holding parent shell pipes open after cancellation or a stream error.', false),
    '· 修复打印模式（`-p`）在取消或遇到流错误后残留运行中的后台及守护任务、导致父级 Shell 管道保持打开的问题。',
  );
});

test('1.6.4 usage overage sections, new command diagnostics, and 1.6.2/1.6.3 changelog notes localize cleanly', () => {
  const strings = {
    'cli-usage:Quota': '额度',
    'cli-usage:Quota:': '额度：',
    'cli-usage:Overage': '超额用量',
    'cli-usage:Overage:': '超额用量：',
    'cli-usage:Pay-as-you-go enabled': '已启用按量付费',
    'cli-usage:disabled': '已停用',
    'cli-usage:Third-Party Models': '第三方模型',
    'cli-command:usage:timed out waiting for authentication': '等待身份验证超时',
    'cli-command:models:timed out waiting for available models': '等待可用模型列表超时',
    'cli-command:models:writing models: {1}': '输出模型列表失败：{1}',
    'cli-command:plugin:Plugin "{1}" is already enabled.': '插件 "{1}" 已处于启用状态。',
    'cli-command:plugin:Plugin "{1}" is already disabled.': '插件 "{1}" 已处于停用状态。',
    ...dictionary.strings,
  };

  const usage = commandLineTranslator('usage', undefined, strings);
  assert.equal(usage('Quota:', false), '额度：');
  assert.equal(usage('Overage:', false), '超额用量：');
  assert.equal(usage('Overage\tPay-as-you-go enabled', false), '超额用量\t已启用按量付费');
  assert.equal(usage('Pay-as-you-go enabled', false), '已启用按量付费');
  assert.equal(usage('Quota\tShared workspace pool', false), '额度\tShared workspace pool');
  assert.equal(usage('Third-Party Models\tWeekly Limit Remaining\tdisabled\t-', false), '第三方模型\t每周剩余额度\t已停用\t-');
  assert.equal(usage('', false), '');
  assert.equal(usage('Error: timed out waiting for authentication', true), '错误：等待身份验证超时');

  const models = commandLineTranslator('models', undefined, strings);
  assert.equal(models('Error: timed out waiting for available models', true), '错误：等待可用模型列表超时');
  assert.equal(models('Error: writing models: broken pipe', true), '错误：输出模型列表失败：broken pipe');

  const plugin = commandLineTranslator('plugin', 'enable', strings);
  assert.equal(plugin('Plugin "demo" is already enabled.', false), '插件 "demo" 已处于启用状态。');
  assert.equal(plugin('Plugin "demo" is already disabled.', false), '插件 "demo" 已处于停用状态。');

  const changelog = commandLineTranslator('changelog', undefined, strings);
  assert.equal(
    changelog('· Added `/rewind` (and `/undo`) and double-`Esc` rewind to `--remote-agent` sessions, returning a remote conversation to an earlier message and restoring your prompt draft if the rewind fails.', false),
    '· 在 `--remote-agent` 会话中新增 `/rewind`（及 `/undo`）和双击 `Esc` 回退功能，可将远程对话回退到较早的消息；若回退失败，则会恢复你的提示词草稿。',
  );
  assert.equal(
    changelog('· Added `/diff` to `--remote-agent` sessions, showing `All Changes` for remote Git repositories and `Per Turn` diffs without waking a stopped environment (`Commit Tree` is hidden). Custom status line scripts in `--remote-agent` sessions now also receive the remote workspace\'s `vcs` field (for Git repositories) instead of checking the local directory.', false),
    '· 在 `--remote-agent` 会话中新增 `/diff`，无需唤醒已停止的环境即可查看远程 Git 仓库的“全部更改”和“按轮次”差异（隐藏“提交树”）。`--remote-agent` 会话中的自定义状态栏脚本现在也会接收远程工作区的 `vcs` 字段（适用于 Git 仓库），而不再检查本地目录。',
  );
});

test('forwardOutput cursor handles multi-line chunks, split lines, and changelog without dictionary', {timeout:5000}, async (t) => {
  const changelog = commandLineTranslator('changelog', 'markdown', undefined);
  assert.equal(changelog('# Antigravity CLI Changelog', false), '# Antigravity CLI 更新说明');
  assert.equal(changelog('Error: network down', true), '错误：network down');

  const runner = new URL('../runtime/cli-command-output.mjs', import.meta.url);
  const command = `
    const lines = Array.from({length: 500}, (_, i) => 'Status: running #' + i);
    process.stdout.write(lines.slice(0, 490).join('\\n') + '\\nStatus: run');
    setImmediate(() => {
      process.stdout.write('ning #490\\n' + lines.slice(491).join('\\n') + '\\n');
    });
  `;
  const program = `import {runCliOutputCommand} from ${JSON.stringify(runner.href)};
    process.exitCode = await runCliOutputCommand(process.execPath, ['-e', process.argv[2]],
      {command:'server', action:'status'}, JSON.parse(process.argv[1]));`;
  const strings = {'cli-command:server:Status: running #{1}': '状态：运行中 #{1}'};
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, '--', JSON.stringify(strings), command], {stdio:'pipe'});
  t.after(() => child.kill());
  let out = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
  assert.deepEqual(await once(child, 'close'), [0, null]);
  const outLines = out.trimEnd().split('\n');
  assert.equal(outLines.length, 500);
  assert.equal(outLines[0], '状态：运行中 #0');
  assert.equal(outLines[490], '状态：运行中 #490');
  assert.equal(outLines[499], '状态：运行中 #499');
});
