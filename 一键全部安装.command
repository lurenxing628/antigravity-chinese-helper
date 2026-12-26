#!/bin/zsh
set -euo pipefail

source_dir="${0:A:h}"
skip_build=0
skip_usage_hub=0
skip_cli=0

for arg in "$@"; do
    case "$arg" in
        --skip-build)
            skip_build=1
            ;;
        --skip-usage-hub)
            skip_usage_hub=1
            ;;
        --skip-cli)
            skip_cli=1
            ;;
    esac
done

step_log=$(/usr/bin/mktemp)
trap '/bin/rm -f "$step_log"' EXIT

extract_freed_mb() {
    /usr/bin/awk '
      {
        line = $0
        while (match(line, /释放[[:space:]]*[0-9]+(\.[0-9]+)?[[:space:]]*MB/)) {
          segment = substr(line, RSTART, RLENGTH)
          gsub(/[^0-9.]/, "", segment)
          total += segment + 0
          line = substr(line, RSTART + RLENGTH)
        }
      }
      END { printf "%.1f\n", total + 0 }
    ' "$1"
}

add_mb() {
    /usr/bin/awk -v a="$1" -v b="$2" 'BEGIN { printf "%.1f\n", a + b }'
}

find_node() {
    for candidate in "${ANTIGRAVITY_HELPER_NODE:-}" "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
        if [[ -n "$candidate" && -x "$candidate" && -f "$candidate" ]]; then
            echo "$candidate"
            return 0
        fi
    done
    return 1
}

find_agy() {
    for candidate in "${ANTIGRAVITY_HELPER_CLI:-}" "$(command -v agy 2>/dev/null || true)" "$HOME/.local/bin/agy" /opt/homebrew/bin/agy /usr/local/bin/agy; do
        if [[ -n "$candidate" && -x "$candidate" && -f "$candidate" ]]; then
            echo "$candidate"
            return 0
        fi
    done
    return 1
}

echo "================================================"
echo "  Antigravity 汉化助手 · 一键全部安装与更新"
echo "================================================"

if /bin/ps -axo comm=,args= | /usr/bin/awk 'index($0, "/Antigravity汉化助手.app/Contents/MacOS/AntigravityChineseHelper") && !index($0, "--watch-antigravity") { found = 1 } END { exit !found }'; then
    echo "请先从菜单栏退出汉化助手，再重新安装。" >&2
    exit 1
fi

total_freed_mb="0.0"
desktop_status="未执行"
usage_hub_status="已跳过"
cli_status="未检测到官方 agy，已跳过"
cli_installed=0

# 1. Build Desktop App & runtime assets
echo ""
echo "[1/4] 构建桌面汉化助手与运行时资源..."
if (( skip_build == 0 )); then
    if [[ -f "$source_dir/build-app.sh" ]] && /usr/bin/xcode-select -p >/dev/null 2>&1 && /usr/bin/xcrun --find swiftc >/dev/null 2>&1 && /usr/bin/xcrun --find clang >/dev/null 2>&1; then
        /bin/zsh "$source_dir/build-app.sh"
    else
        if [[ -f "$source_dir/scripts/build-runtime-assets.mjs" ]]; then
            node_bin=$(find_node || true)
            if [[ -n "$node_bin" ]]; then
                "$node_bin" "$source_dir/scripts/build-runtime-assets.mjs"
            fi
        fi
        if [[ -d "$source_dir/Antigravity汉化助手.app" ]]; then
            echo "提示：未检测到完整 Xcode Command Line Tools，将复用仓库内预构建的 Antigravity汉化助手.app。"
        else
            echo "错误：未找到 Antigravity汉化助手.app，且当前环境缺少 Xcode Command Line Tools，无法构建。" >&2
            exit 1
        fi
    fi
else
    echo "已跳过构建（--skip-build）。"
fi

# 2. Install Desktop Chinese Helper (and clean unused backend/ bundles)
echo ""
echo "[2/4] 安装桌面汉化助手并清理旧版后端缓存..."
: > "$step_log"
/bin/zsh "$source_dir/安装汉化助手.command" --skip-usage-hub | /usr/bin/tee "$step_log"
desktop_freed=$(extract_freed_mb "$step_log")
total_freed_mb=$(add_mb "$total_freed_mb" "$desktop_freed")
desktop_status="已安装（~/Applications/Antigravity汉化助手.app）"

# 3. Sync MCP Usage Hub plugin
echo ""
echo "[3/4] 同步 MCP 用量与缓存驾驶舱插件..."
if (( skip_usage_hub == 0 )) && [[ -f "$source_dir/安装用量大盘插件.command" ]]; then
    /bin/zsh "$source_dir/安装用量大盘插件.command" --quiet
    usage_hub_status="已安装/更新（${USAGE_HUB_INSTALL_DIR:-~/.gemini/config/plugins/antigravity-usage-hub}）"
elif (( skip_usage_hub == 1 )); then
    echo "已跳过 MCP 用量与缓存驾驶舱插件（--skip-usage-hub）。"
    usage_hub_status="已跳过（--skip-usage-hub）"
else
    echo "提示：未找到 安装用量大盘插件.command，已跳过。"
    usage_hub_status="未找到安装脚本，已跳过"
fi

# 4. Detect agy CLI and install/update CLI localization + native C HUD client
echo ""
echo "[4/4] 检测官方 agy CLI 并同步 CLI 汉化与状态栏 HUD..."
if (( skip_cli == 1 )); then
    echo "已跳过 CLI 汉化安装（--skip-cli）。"
    cli_status="已跳过（--skip-cli）"
else
    agy_bin=$(find_agy || true)
    if [[ -n "$agy_bin" ]]; then
        echo "检测到官方 CLI：$agy_bin"
        : > "$step_log"
        /bin/zsh "$source_dir/安装CLI汉化.command" | /usr/bin/tee "$step_log"
        cli_freed=$(extract_freed_mb "$step_log")
        total_freed_mb=$(add_mb "$total_freed_mb" "$cli_freed")
        cli_installed=1
        hud_bin="$HOME/Library/Application Support/AntigravityChineseHelper/cli/application/runtime/cli-hud-client"
        if [[ -x "$hud_bin" ]]; then
            cli_status="已安装（agy-zh / agyzh / agyz，原生 C HUD 客户端就绪）"
        else
            cli_status="已安装（agy-zh / agyzh / agyz，Node.js HUD 回退模式）"
        fi
    else
        echo "未检测到官方 agy CLI，已跳过 CLI 汉化安装（安装官方 agy 后重新运行本脚本即可）。"
    fi
fi

# 5. Summary Report
echo ""
echo "================================================"
echo "  安装汇总报告"
echo "================================================"
echo "  • 桌面汉化助手 ：$desktop_status"
echo "  • 用量大盘插件 ：$usage_hub_status"
echo "  • CLI 汉化与HUD：$cli_status"
if /usr/bin/awk -v m="$total_freed_mb" 'BEGIN { exit !(m > 0) }'; then
    echo "  • 磁盘缓存清理 ：共释放 ${total_freed_mb} MB 旧版缓存"
else
    echo "  • 磁盘缓存清理 ：未发现需要清理的多余旧缓存"
fi
echo ""
echo "打开方式："
echo "  1. 桌面汉化助手：打开 ~/Applications/Antigravity汉化助手.app（已开启随 Antigravity 自动启动）"
if (( skip_usage_hub == 0 )); then
    echo "  2. 用量与缓存大盘：右侧栏点击「+」→「用量与缓存驾驶舱」/ 左侧边栏「用量与缓存大盘」/ 对话中调用 open_usage_dashboard"
fi
if (( cli_installed == 1 )); then
    echo "  3. 中文 CLI 终端：运行 agy-zh（或 agyzh / agyz）"
fi
echo "================================================"
