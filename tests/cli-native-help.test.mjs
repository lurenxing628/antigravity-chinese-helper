import assert from 'node:assert/strict';
import test from 'node:test';
import { localizeCliNativeHelp, nativeCliHelpArgs, nativeUsageDescriptions } from '../runtime/cli-native-help.mjs';

test('native help routes root, aliases and nested commands through display-only arguments', () => {
  const valueFlags = new Set(['-p', '--model', '--print', '--prompt', '--prompt-interactive', '--hub-port']);
  const examples = [
    [['-h'], ['--help']],
    [['-help'], ['--help']],
    [['-helpfull'], ['-helpfull']],
    [['--helpshort'], ['--helpshort']],
    [['--helpxml'], ['--helpxml']],
    [['-p','--helpfull'], null],
    [['plugin','install','--helpshort'], null],
    [['--help=model'], ['--help=model']],
    [['-help=false'], ['-help=false']],
    [['--help','models'], ['--help']],
    [['--model','foo','models','-h'], ['help','models']],
    [['future-command','--help'], ['help','future-command']],
    [['--model','--help','future-command','-h'], ['help','future-command']],
    [['help','agents'], ['help','agents']],
    [['conversations'], ['conversations']],
    [['conversations','help'], ['help','conversations']],
    [['conversations','list','--help'], ['conversations','list','--help']],
    [['conversations','clean','--help'], ['conversations','clean','--help']],
    [['conversations','compact','--help'], ['conversations','compact','--help']],
    [['conversations','compact','--dry-run'], null],
    [['remote-control'], ['remote-control']],
    [['remote-control','pair','--help'], ['remote-control','pair','--help']],
    [['remote-control','pair'], null],
    [['remote-control','unpair','--help'], ['remote-control','unpair','--help']],
    [['remote-control','unpair','-h'], ['remote-control','unpair','--help']],
    [['remote-control','unpair'], null],
    [['remote-control','unpair','1'], null],
    [['server'], null],
    [['server','run'], null],
    [['server','status'], null],
    [['server','--help'], ['help','server']],
    [['server','help'], ['help','server']],
    [['server','start','--help'], ['server','start','--help']],
    [['server','status','--help'], ['server','status','--help']],
    [['server','stop','--help'], ['server','stop','--help']],
    [['server','restart','--help'], ['server','restart','--help']],
    [['server','run','--help'], ['server','run','--help']],
    [['--hub-port','4400','server','status','--help'], ['server','status','--help']],
    [['agentview'], null],
    [['agentview','query'], null],
    [['agentview','--help'], ['help','agentview']],
    [['mcp'], ['mcp']],
    [['plugin'], ['plugin']],
    [['plugins'], ['plugins']],
    [['mcp','add'], ['mcp','add']],
    [['plugins','uninstall'], ['plugins','uninstall']],
    [['mcp','list'], null],
    [['plugin','validate'], null],
    [['plugin','install','some-plugin'], null],
    [['mcp','help'], ['help','mcp']],
    [['mcp','add','--help'], ['mcp','add','--help']],
    [['mcp','add','-help'], ['mcp','add','--help']],
    [['mcp','--help','add'], ['help','mcp']],
    [['plugins','validate','-h'], ['plugins','validate','--help']],
    [['plugin','uninstall','--help'], ['help','plugin']],
    [['install','--help'], ['help','install']],
    [['login','--help'], ['help','login']],
    [['logout','--help'], ['help','logout']],
    [['update','--help'], ['help','update']],
    [['-p','--help'], null],
    [['--print','help'], null],
    [['--prompt','--help'], null],
    [['--prompt-interactive','--help'], null],
    [['-p','text','--','--help'], null],
    [['mcp','add','--env','--help'], null],
    [['models','--help=false'], null],
    [['--','--help'], null],
    [['--','help','models'], null],
    [['--print=--help'], null],
  ];
  for (const [args, expected] of examples) assert.deepEqual(nativeCliHelpArgs(args, valueFlags), expected);
});

test('full help translates whole multiline descriptions while preserving defaults and line endings', () => {
  const output = 'Usage of /tmp/agy:\r\n  -remote-control=false: Create a remote connection for the CLI session on start up\r\n' +
    '  -new="": First line\r\nSecond line\r\n  -v=0: log level for V logs\r\n';
  assert.equal(localizeCliNativeHelp(output, {'cli-help:First line\nSecond line':'第一行\n第二行'}),
    '/tmp/agy 用法：\r\n  -remote-control=false: 启动 CLI 会话时创建远程连接\r\n' +
    '  -new="": 第一行\r\n第二行\r\n  -v=0: V 日志的详细级别\r\n');
  const xml = '<AllFlags><usage>Usage of agy:</usage><meaning>Show help</meaning></AllFlags>';
  assert.equal(localizeCliNativeHelp(xml), xml);
});

test('help translates headings and prose while retaining usage, option values, examples and line endings', () => {
  const lines = [
    'Usage: agy mcp add [flags] <name> <commandOrUrl> [args...]',
    '',
    'Add or update an MCP server configuration',
    'Flags:',
    '  -H        Short alias for --header (default [])',
    '  --type    Server type: \'stdio\' or \'http\' (default stdio)',
    '  --extra   Criteria for this example',
    '  --other   New upstream option',
    'Examples:',
    '  agy mcp add --header "Authorization: Bearer TOKEN" api https://example.com/mcp',
    '',
  ];
  const result = localizeCliNativeHelp(lines.join('\r\n'), {strings:{'cli-help:Criteria for this example':'此示例的条件'}});
  assert.deepEqual(result.split('\r\n'), [
    '用法：agy mcp add [flags] <name> <commandOrUrl> [args...]',
    '',
    '添加或更新 MCP 服务器配置',
    '选项：',
    '  -H        --header 的简写（默认 []）',
    '  --type    服务器类型为 \'stdio\' 或 \'http\'（默认 stdio）',
    '  --extra   此示例的条件',
    lines[7],
    '示例：',
    lines[9],
    '',
  ]);
});

test('machine-readable and ordinary output bypass help translation', () => {
  const json = '{"message":"Usage: agy models [flags]"}\n';
  assert.equal(localizeCliNativeHelp(json), json);
  assert.equal(localizeCliNativeHelp('Show help\n'), 'Show help\n');
  assert.equal(localizeCliNativeHelp('Error: unknown subcommand: xyz\n'), '错误：未知子命令 xyz\n');
  assert.equal(localizeCliNativeHelp('Error: usage: mcp enable <name>\n'), '错误：用法 mcp enable <name>\n');
  assert.equal(localizeCliNativeHelp('flag: no flags match help pattern "abc"\n'), '找不到与 "abc" 匹配的选项。\n');
});

test('native usage includes the same quota description as explicit help', () => {
  const dictionary = {'cli-help:Show account quota usage':'查看账号额度用量'};
  assert.equal(nativeUsageDescriptions(dictionary).find(entry => entry.original === 'Show account quota usage')?.translated,
    '查看账号额度用量');
  assert.equal(localizeCliNativeHelp('Usage: agy\nAvailable subcommands:\n  usage  Show account quota usage\n', dictionary),
    '用法：agy\n可用子命令：\n  usage  查看账号额度用量\n');
});

test('1.5.29 login, logout, effort and remote-control help lines translate cleanly', () => {
  const input = [
    'Usage: agy login [flags]',
    '',
    'Sign in to your account',
    'Flags:',
    '  --no-browser  Print the sign-in URL and paste the authorization code instead of opening a browser',
    '  --status      Check current authentication status and exit (0 if signed in, 1 otherwise)',
    '  --effort      Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)',
    'Available subcommands:',
    '  login           Sign in to your account',
    '  logout          Sign out and clear saved credentials',
    '  remote-control  Connect this machine to web/mobile Remote Control (start, status, stop)',
  ].join('\n');
  const translated = localizeCliNativeHelp(input);
  assert.match(translated, /登录你的账号/);
  assert.match(translated, /输出登录链接并手动粘贴授权码/);
  assert.match(translated, /检查当前登录状态并退出/);
  assert.match(translated, /none\|low\|medium\|high\|xhigh\|max/);
  assert.match(translated, /退出登录并清除已保存的凭据/);
  assert.match(translated, /将本机连接到网页端\/移动端远程控制/);
});

test('1.6.0 hub, server, agentview and remote-control pair help lines translate cleanly', () => {
  const rootInput = [
    'Usage of agy:',
    '  --hub        Serve the Web UI on a local port instead of the terminal UI',
    '  --hub-port   Port for the web UI in --hub mode; 0 uses 4400 (default 0)',
    '  --no-server  Run with an embedded language server instead of attaching to or starting a shared server',
    '  --server     Attach to a running shared CLI server (fail if none is running)',
    'Available subcommands:',
    '  agentview    Open the CLI on the Agent View: every conversation, what waits on you',
    '  server       Manage the shared local CLI server (start, status, stop, restart, run)',
  ].join('\n');
  const rootOut = localizeCliNativeHelp(rootInput);
  assert.match(rootOut, /在本地端口提供 Web 界面/);
  assert.match(rootOut, /--hub 模式下 Web 界面的端口，0 表示使用 4400（默认 0）/);
  assert.match(rootOut, /使用内置语言服务器运行/);
  assert.match(rootOut, /连接到正在运行的共享 CLI 服务器/);
  assert.match(rootOut, /在智能体视图（Agent View）中打开 CLI/);
  assert.match(rootOut, /管理共享本地 CLI 服务器/);

  const serverInput = [
    'Usage: agy [global flags] server [start|status|stop|restart|run]',
    '',
    'Run or manage the shared local CLI server so conversations and Agent View',
    'state stay alive across terminal sessions.',
    '',
    'Subcommands:',
    '  start    Start the shared local CLI server in the background',
    "  status   Show the shared local CLI server's status, skew, and active turns",
    '  stop     Stop the running shared local CLI server',
    '  restart  Safely restart the server (warns & lists active turns; --wait / --force)',
    '  run      Run the shared local CLI server in the foreground (default)',
    '',
    'Pass global flags (such as --add-dir) before "server".',
    'Run "agy server <subcommand> --help" for flags.',
  ].join('\n');
  const serverOut = localizeCliNativeHelp(serverInput);
  assert.match(serverOut, /子命令：/);
  assert.match(serverOut, /在后台启动共享本地 CLI 服务器/);
  assert.match(serverOut, /在前台运行共享本地 CLI 服务器（默认）/);
  assert.match(serverOut, /全局选项（如 --add-dir）需放在 "server" 之前。/);

  const nestedInput = [
    'Usage: agy agentview [search] [flags]',
    'Flags:',
    '  --needs-you     Show only the conversations that wait on you',
    "  --remote-agent  Run this session's conversations using remote agents",
    '  --force         Restart immediately without prompting even if conversations are active',
    '  --wait          Wait until all active conversations finish before restarting (no hard timeout)',
    '  --no-qr         Omit the QR code and print only the pairing code and link',
    '  pair            Generate a one-time pairing code and link (Business)',
  ].join('\n');
  const nestedOut = localizeCliNativeHelp(nestedInput);
  assert.match(nestedOut, /仅显示等待你处理的对话/);
  assert.match(nestedOut, /使用远程智能体运行本次会话的对话/);
  assert.match(nestedOut, /即使有进行中的对话也不经确认立即重启/);
  assert.match(nestedOut, /等待所有进行中的对话结束后再重启/);
  assert.match(nestedOut, /不显示二维码，仅输出配对码和链接/);
  assert.match(nestedOut, /生成一次性配对码和链接（企业版）/);

  const usage = nativeUsageDescriptions();
  for (const desc of [
    'Serve the Web UI on a local port instead of the terminal UI',
    'Port for the web UI in --hub mode; 0 uses 4400',
    'Run with an embedded language server instead of attaching to or starting a shared server',
    'Attach to a running shared CLI server (fail if none is running)',
    'Open the CLI on the Agent View: every conversation, what waits on you',
    'Manage the shared local CLI server (start, status, stop, restart, run)',
  ]) {
    const entry = usage.find(item => item.original === desc);
    assert.ok(entry && entry.translated !== desc, `missing native usage translation for: ${desc}`);
  }
});

test('1.6.1 remote-control unpair help lines translate cleanly', () => {
  const overview = [
    'Usage: agy remote-control <subcommand>',
    '',
    'Available subcommands:',
    '  start    Register and start the remote-control daemon',
    "  status   Show the daemon's status",
    '  stop     Stop the daemon and unregister it',
    '  pair     Generate a one-time pairing code and link (Business)',
    '  unpair   Unpair a connected device by its number in status (Business)',
    '',
    'Run "agy remote-control <subcommand> --help" for flags.',
  ].join('\n');
  const overviewOut = localizeCliNativeHelp(overview);
  assert.match(overviewOut, /按 status 中的编号取消已连接设备的配对（企业版）/);

  const unpairHelp = [
    'Usage: agy remote-control unpair <number> [flags]',
    '',
    'Unpair a connected device by its number in `remote-control status` (Business)',
    '',
    'Flags:',
    '  -h      Show help',
    '  --help  Show help',
  ].join('\n');
  const unpairOut = localizeCliNativeHelp(unpairHelp);
  assert.match(unpairOut, /用法：agy remote-control unpair <number> \[flags\]/);
  assert.match(unpairOut, /按 `remote-control status` 中的编号取消已连接设备的配对（企业版）/);
  assert.match(unpairOut, /显示帮助/);
});
