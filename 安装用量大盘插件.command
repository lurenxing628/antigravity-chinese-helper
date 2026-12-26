#!/bin/zsh
set -euo pipefail
umask 022

source_dir="${0:A:h}"
plugin_src="$source_dir/plugins/antigravity-usage-hub"
runtime_src="$source_dir/runtime"
install_dir="${USAGE_HUB_INSTALL_DIR:-$HOME/.gemini/config/plugins/antigravity-usage-hub}"
quiet=0

for arg in "$@"; do
  case "$arg" in
    --quiet|-q)
      quiet=1
      ;;
  esac
done

if (( quiet == 0 )); then
  echo "=========================================="
  echo "  Antigravity 用量与缓存驾驶舱 插件安装器"
  echo "=========================================="
fi

# 1. Verify required source artifacts exist
required_plugin_files=(
  "plugin.json"
  "mcp_config.json"
  "mcp-server.mjs"
  "bin/start-server"
  "dist/app.html"
  "assets/logo.svg"
)

for rel in "${required_plugin_files[@]}"; do
  if [[ ! -f "$plugin_src/$rel" ]]; then
    echo "错误：缺少插件文件 $plugin_src/$rel" >&2
    exit 1
  fi
done

required_runtime_files=(
  "analytics-ledger.mjs"
  "cli-hud-proto.mjs"
)

for rel in "${required_runtime_files[@]}"; do
  if [[ ! -f "$runtime_src/$rel" ]]; then
    echo "错误：缺少统计引擎文件 $runtime_src/$rel" >&2
    exit 1
  fi
done

# 2. Verify dist/app.html CSP & size compliance (default-src 'none', < 10 MiB)
html_path="$plugin_src/dist/app.html"
html_size=$(/usr/bin/stat -f%z "$html_path")
if (( html_size == 0 || html_size > 10485760 )); then
  echo "错误：dist/app.html 体积不合规（${html_size} 字节，须大于 0 且小于 10 MiB）" >&2
  exit 1
fi

if /usr/bin/grep -Eqi '(<script[^>]+src=|<link[^>]+href=|@import[[:space:]]+url\(|url\([[:space:]]*["'\'']?https?:|<img[^>]+src=["'\'']https?:)' "$html_path"; then
  echo "错误：dist/app.html 检测到外部资源引用，违反 Antigravity MCP App default-src 'none' CSP 规范！" >&2
  exit 1
fi

html_kib=$(( html_size / 1024 ))
if (( quiet == 0 )); then
  echo "✓ 前端单文件 CSP 校验通过（${html_kib} KiB，零外链）"
fi

# 3. Sync plugin files into ~/.gemini/config/plugins/antigravity-usage-hub/
mkdir -p "$install_dir/dist" "$install_dir/assets" "$install_dir/lib" "$install_dir/bin"

/bin/cp "$plugin_src/plugin.json" "$install_dir/plugin.json"
/bin/cp "$plugin_src/mcp_config.json" "$install_dir/mcp_config.json"
/bin/cp "$plugin_src/mcp-server.mjs" "$install_dir/mcp-server.mjs"
/bin/cp "$plugin_src/dist/app.html" "$install_dir/dist/app.html"
/bin/cp "$plugin_src/assets/logo.svg" "$install_dir/assets/logo.svg"

# Bundle runtime ledger modules inside plugin lib/ so installation is 100% self-contained
for rel in "${required_runtime_files[@]}"; do
  /bin/cp "$runtime_src/$rel" "$install_dir/lib/$rel"
done

# 4. Copy canonical bin/start-server from repo and ensure executable permissions
/bin/cp "$plugin_src/bin/start-server" "$install_dir/bin/start-server"
/bin/chmod 755 "$install_dir/bin/start-server"
if (( quiet == 0 )); then
  echo "✓ 已打包自包含插件到：$install_dir"
fi

# 5. Trigger Antigravity RefreshMcpServers if running inside an Antigravity environment
mcp_refreshed=0
if [[ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ]]; then
  ls_addr="${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}"
  if /usr/bin/curl -sf --max-time 3 \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName": "antigravity-usage-hub_usage-hub"}' \
    "http://${ls_addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" >/dev/null 2>&1; then
    mcp_refreshed=1
    if (( quiet == 0 )); then
      echo "✓ 已自动触发 Antigravity RefreshMcpServers（antigravity-usage-hub_usage-hub）"
    fi
  elif (( quiet == 0 )); then
    echo "提示：未能自动刷新运行中的 MCP 服务（可在 Antigravity → MCP Servers 中手动刷新）"
  fi
elif (( quiet == 0 )); then
  echo "提示：未检测到 ANTIGRAVITY_CSRF_TOKEN，新插件会被 Antigravity 自动发现；若之前已运行旧版，请在 MCP Servers 设置中刷新。"
fi

if (( quiet == 1 )); then
  if (( mcp_refreshed == 1 )); then
    echo "✓ MCP 用量与缓存驾驶舱插件已同步（${html_kib} KiB，零外链 → $install_dir，已刷新运行中的 MCP 服务）"
  else
    echo "✓ MCP 用量与缓存驾驶舱插件已同步（${html_kib} KiB，零外链 → $install_dir）"
  fi
  exit 0
fi

echo ""
echo "打开方式："
echo "  • 右侧栏（Side Pane）：点击右侧栏「+」→ 选择「用量与缓存驾驶舱」"
echo "  • 全页模式（Global） ：点击左侧边栏 → 选择「用量与缓存大盘」"
echo "  • 对话内呼出         ：直接让 Antigravity 调用 open_usage_dashboard"
echo ""
echo "全部数据 100% 本地只读解析，零外联网络请求，可随时安全重装。"
