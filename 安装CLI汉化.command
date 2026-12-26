#!/bin/zsh
set -euo pipefail
umask 077

source_dir="${0:A:h}"
state_dir="$HOME/Library/Application Support/AntigravityChineseHelper/cli"
runtime_dir="$state_dir/application/runtime"
bin_dir="$HOME/.local/bin"
launcher="$bin_dir/agy-zh"
marker='# AntigravityChineseHelper CLI launcher'
temporary_hud_client=""
temporary_launcher=""
cleanup_temp() {
    if [[ -n "$temporary_hud_client" ]]; then
        /bin/rm -f "$temporary_hud_client"
    fi
    if [[ -n "$temporary_launcher" ]]; then
        /bin/rm -f "$temporary_launcher"
    fi
}
trap cleanup_temp EXIT

for entry in agy-zh agyzh agyz; do
    path_to_check="$bin_dir/$entry"
    if [[ -e "$path_to_check" || -L "$path_to_check" ]]; then
        if ! /usr/bin/grep -Fqx "$marker" "$path_to_check" 2>/dev/null; then
            echo "CLI 入口已被现有文件占用：$path_to_check" >&2
            exit 1
        fi
    fi
done

runtime_files=(
    "$source_dir"/runtime/cli*.mjs(:t)
    context-policy.mjs
    native-copy.mjs native-title.mjs native-strings.mjs backend-metadata.mjs backend-layout.mjs
    backend-runtime.mjs backend-hook.js backend-mach.c cli-launch.c cli-hud-client.c
    translations.json cli-release-notes.zh-CN.json
)
for file in "${runtime_files[@]}"; do
    if [[ ! -f "$source_dir/runtime/$file" ]]; then
        echo "缺少 CLI 运行文件：$source_dir/runtime/$file" >&2
        exit 1
    fi
done

mkdir -p "$runtime_dir" "$bin_dir"
for file in "${runtime_files[@]}"; do
    /bin/cp "$source_dir/runtime/$file" "$runtime_dir/$file"
done
# The launcher includes cli-*.mjs files in its build-cache inputs.
/bin/rm -f "$runtime_dir/cli-title-localization.mjs"

# Compile the native HUD client if clang is available; gracefully fall back to Node.js on failure.
hud_client_src="$runtime_dir/cli-hud-client.c"
hud_client_bin="$runtime_dir/cli-hud-client"
if [[ -f "$hud_client_src" ]]; then
    if /usr/bin/xcode-select -p >/dev/null 2>&1 && /usr/bin/xcrun --find clang >/dev/null 2>&1; then
        temporary_hud_client=$(/usr/bin/mktemp "$runtime_dir/.cli-hud-client.XXXXXX")
        if /usr/bin/xcrun clang -O2 -Wall -Wextra "$hud_client_src" -o "$temporary_hud_client" && \
           /bin/chmod 755 "$temporary_hud_client" && \
           /usr/bin/codesign --force --sign - --timestamp=none "$temporary_hud_client"; then
            /bin/mv -f "$temporary_hud_client" "$hud_client_bin"
            temporary_hud_client=""
        else
            /bin/rm -f "$temporary_hud_client" "$hud_client_bin"
            temporary_hud_client=""
            echo '提示：未能编译原生 HUD 客户端，状态栏将自动回退至 Node.js 模式。' >&2
        fi
    else
        /bin/rm -f "$hud_client_bin"
        echo '提示：未检测到 Xcode Command Line Tools（clang），状态栏将自动回退至 Node.js 模式。' >&2
    fi
fi

temporary_launcher=$(/usr/bin/mktemp "$bin_dir/.agy-zh.XXXXXX")
cat > "$temporary_launcher" <<'LAUNCHER'
#!/bin/zsh
# AntigravityChineseHelper CLI launcher
set -euo pipefail

runtime_dir="$HOME/Library/Application Support/AntigravityChineseHelper/cli/application/runtime"
export ANTIGRAVITY_HELPER_CLI_LAUNCHER="${0:A}"
candidates=()
if [[ -n "${ANTIGRAVITY_HELPER_NODE:-}" ]]; then
    candidates+=("$ANTIGRAVITY_HELPER_NODE")
fi
path_node=$(command -v node 2>/dev/null || true)
if [[ -n "$path_node" ]]; then
    candidates+=("$path_node")
fi
candidates+=("$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node)

for candidate in "${candidates[@]}"; do
    if [[ -x "$candidate" && -f "$candidate" ]] && "$candidate" --experimental-sqlite --disable-warning=ExperimentalWarning -e \
        'const major=Number(process.versions.node.split(".")[0]);if(!Number.isInteger(major)||major<22)process.exit(1);require("node:sqlite")' \
        >/dev/null 2>&1; then
        if [[ "${1:-}" == "remote-control" && "${2:-}" == "serve" ]] || \
           [[ "${1:-}" == "server" && ( "${2:-}" == "run" || $# -eq 1 ) ]]; then
            resolved_binary="$("$candidate" "$runtime_dir/cli.mjs" --resolve-binary)"
            export AGY_CLI_DISABLE_AUTO_UPDATE=true
            exec "$resolved_binary" "$@"
        fi
        exec "$candidate" "$runtime_dir/cli.mjs" "$@"
    fi
done

echo '未找到支持内置 SQLite 的 Node.js 22 或更新版本。请安装 Node.js，或用 ANTIGRAVITY_HELPER_NODE 指定路径。' >&2
exit 1
LAUNCHER
/bin/chmod 755 "$temporary_launcher"
"$temporary_launcher" --help
/bin/mv -f "$temporary_launcher" "$launcher"
temporary_launcher=""
for entry in agyzh agyz; do
    /bin/ln -sfn agy-zh "$bin_dir/$entry"
done

echo "已安装 CLI 入口：$launcher"
echo '也可使用：agyzh、agyz'
echo '启动中文 CLI：agy-zh'

# Clean up historical CLI build/HUD caches safely and notify if an unlocalized background daemon/server is active.
for post_node in "${ANTIGRAVITY_HELPER_NODE:-}" "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -n "$post_node" && -x "$post_node" && -f "$post_node" ]]; then
        AGH_RUNTIME_DIR="$runtime_dir" AGH_STATE_DIR="$state_dir" "$post_node" --input-type=module -e '
          import { join } from "node:path";
          import { pathToFileURL } from "node:url";
          const runtimeDir = process.env.AGH_RUNTIME_DIR;
          const stateDir = process.env.AGH_STATE_DIR;
          const [{ pruneOldCliBuilds }, { cleanupCliCache }, { readRunningCliServer }] = await Promise.all([
            import(pathToFileURL(join(runtimeDir, "cli-build.mjs")).href),
            import(pathToFileURL(join(runtimeDir, "cli-copy-cache.mjs")).href),
            import(pathToFileURL(join(runtimeDir, "cli-server-daemon.mjs")).href),
          ]);
          let pruned = { removedVersions: [], removedOrphanCopies: [], skippedActive: [], skippedErrors: [], freedBytes: 0 };
          let cleaned = { removedVersions: 0, removedTmpFiles: 0, removedIdentityFiles: 0 };
          try {
            pruned = await pruneOldCliBuilds({ stateDir });
          } catch {}
          try {
            cleaned = await cleanupCliCache({
              stateDir,
              keepPreviousVersions: 1,
              // Build directory deletion is handled above with full ps -axo args= protection.
              isRetainedPath: () => true,
            });
          } catch {}
          const parts = [];
          if (pruned.removedVersions.length > 0) parts.push(`${pruned.removedVersions.length} 个旧版 CLI 缓存`);
          if (pruned.removedOrphanCopies.length > 0) parts.push(`${pruned.removedOrphanCopies.length} 个孤立临时副本`);
          if (cleaned.removedTmpFiles > 0) parts.push(`${cleaned.removedTmpFiles} 个过期临时文件`);
          if (cleaned.removedIdentityFiles > 0) parts.push(`${cleaned.removedIdentityFiles} 个遗留索引文件`);
          if (parts.length > 0) {
            const freedText = pruned.freedBytes > 0 ? `（释放 ${(pruned.freedBytes / (1024 * 1024)).toFixed(1)} MB）` : "";
            console.log(`已清理历史缓存：${parts.join("、")}${freedText}`);
          }
          if (pruned.skippedActive.length > 0) {
            console.log(`提示：跳过 ${pruned.skippedActive.length} 个正在运行中的 CLI 缓存目录。`);
          }
          try {
            const running = await readRunningCliServer({ stateDir });
            if (running && !running.localized) {
              const isRemote = running.mode === "remote-control";
              const cmd = isRemote ? "agy-zh remote-control restart" : "agy-zh server restart";
              console.log(`\n提示：当前后台${isRemote ? "远程控制" : "共享"}服务仍运行官方原版 CLI（${running.version ? `v${running.version}` : "未知版本"}，PID ${running.pid}）。`);
              console.log(`待活跃对话结束后，下次启动 agy-zh 会自动切换，也可直接运行：${cmd}`);
            }
          } catch {}
        ' 2>/dev/null && break || true
    fi
done
