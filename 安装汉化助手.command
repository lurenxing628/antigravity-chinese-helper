#!/bin/zsh
set -euo pipefail

source_dir="${0:A:h}"
state_dir="$HOME/Library/Application Support/AntigravityChineseHelper"
install_dir="$state_dir/application"
applications_dir="$HOME/Applications"
app_entry="$applications_dir/Antigravity汉化助手.app"
agent_label="local.antigravity.chinese-helper.watcher"
agent_plist="$HOME/Library/LaunchAgents/$agent_label.plist"
agent_target="gui/$(/usr/bin/id -u)/$agent_label"
skip_usage_hub=0

for arg in "$@"; do
    case "$arg" in
        --skip-usage-hub)
            skip_usage_hub=1
            ;;
    esac
done

if /bin/ps -axo comm=,args= | /usr/bin/awk 'index($0, "/Antigravity汉化助手.app/Contents/MacOS/AntigravityChineseHelper") && !index($0, "--watch-antigravity") { found = 1 } END { exit !found }'; then
    echo "请先从菜单栏退出汉化助手，再重新安装。" >&2
    exit 1
fi

if [[ -e "$app_entry" && ! -L "$app_entry" ]]; then
    echo "应用程序入口已被现有文件占用，请先移走：$app_entry" >&2
    exit 1
fi

if /bin/launchctl print "$agent_target" >/dev/null 2>&1; then
    /bin/launchctl bootout "$agent_target"
fi

mkdir -p "$install_dir"
/usr/bin/ditto "$source_dir/Antigravity汉化助手.app" "$install_dir/Antigravity汉化助手.app"
/usr/bin/ditto "$source_dir/runtime" "$install_dir/runtime"
/bin/cp "$source_dir/README.md" "$install_dir/README.md"
/bin/cp "$source_dir/关闭自动启动.command" "$install_dir/关闭自动启动.command"
/bin/chmod +x "$install_dir/关闭自动启动.command"

mkdir -p "$applications_dir"
/bin/ln -sfn "$install_dir/Antigravity汉化助手.app" "$app_entry"

mkdir -p "${agent_plist:h}"
/usr/bin/plutil -create xml1 "$agent_plist"
/usr/bin/plutil -insert Label -string "$agent_label" "$agent_plist"
/usr/bin/plutil -insert ProgramArguments -array "$agent_plist"
/usr/bin/plutil -insert ProgramArguments.0 -string "$install_dir/Antigravity汉化助手.app/Contents/MacOS/AntigravityChineseHelper" "$agent_plist"
/usr/bin/plutil -insert ProgramArguments.1 -string '--watch-antigravity' "$agent_plist"
/usr/bin/plutil -insert RunAtLoad -bool true "$agent_plist"
/usr/bin/plutil -insert ProcessType -string Background "$agent_plist"
/bin/chmod 644 "$agent_plist"
/bin/launchctl bootstrap "gui/$(/usr/bin/id -u)" "$agent_plist"

echo "已安装到：$install_dir"
echo "应用程序入口：$app_entry（可拖到程序坞，点击即可启动或切换至 Antigravity）。"
echo "已开启随 Antigravity 自动启动；Antigravity 已运行时会立即打开助手。"
echo "关闭自动启动：双击安装目录中的“关闭自动启动.command”。"

# Safely prune unused historical desktop backend bundles (skips any bundle referenced by a live process).
for post_node in "${ANTIGRAVITY_HELPER_NODE:-}" "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -n "$post_node" && -x "$post_node" && -f "$post_node" ]]; then
        AGH_RUNTIME_DIR="$install_dir/runtime" AGH_STATE_DIR="$state_dir" "$post_node" --input-type=module -e '
          import { join } from "node:path";
          import { pathToFileURL } from "node:url";
          const runtimeDir = process.env.AGH_RUNTIME_DIR;
          const stateDir = process.env.AGH_STATE_DIR;
          try {
            const [{ pruneUnusedBackendBundles }, { CONTEXT_OVERRIDES_ENABLED }] = await Promise.all([
              import(pathToFileURL(join(runtimeDir, "backend-manager.mjs")).href),
              import(pathToFileURL(join(runtimeDir, "context-policy.mjs")).href),
            ]);
            const result = await pruneUnusedBackendBundles({
              stateDir,
              contextOverridesEnabled: CONTEXT_OVERRIDES_ENABLED,
            });
            if (result.removed.length > 0) {
              const freedMb = (result.freedBytes / (1024 * 1024)).toFixed(1);
              console.log(`已安全清理 ${result.removed.length} 个旧版后端缓存（释放 ${freedMb} MB）`);
            }
            if (result.skippedActive.length > 0) {
              console.log(`提示：跳过 ${result.skippedActive.length} 个正在运行中的后端缓存目录。`);
            }
          } catch {}
        ' 2>/dev/null && break || true
    fi
done

if (( skip_usage_hub == 0 )) && [[ -f "$source_dir/安装用量大盘插件.command" ]]; then
    if ! /bin/zsh "$source_dir/安装用量大盘插件.command" --quiet; then
        echo "提示：同步安装 MCP 用量大盘插件未完成，可稍后单独运行“安装用量大盘插件.command”。" >&2
    fi
fi
