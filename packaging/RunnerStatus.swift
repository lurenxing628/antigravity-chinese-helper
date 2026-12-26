import Darwin
import Foundation

struct RunnerStatus: Decodable {
    let status: String
    let translatedWindows: Int
    let lastError: String?
    let pid: pid_t?
    let state: String?
    let discoveredAt: String?
    let nativeChineseTitles: Bool?

    var titleModeDescription: String? {
        guard status == "running" || status == "waiting" else { return nil }
        switch nativeChineseTitles {
        case true:
            return "会话标题 · 直接生成中文"
        case false:
            return state == "connected" && translatedWindows > 0
                ? "会话标题 · 由主窗口自动改为中文"
                : "会话标题 · 等待主窗口连接"
        default:
            return "会话标题 · 等待确认后端状态"
        }
    }

    private static let discoveryDateFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    func canOfferManualRestart(since launchDate: Date?, now: Date) -> Bool {
        guard status == "waiting", state == "waiting-for-app", translatedWindows == 0 else { return false }
        guard let discoveredAt else { return true } // Older runners only reported the waiting state.
        guard let launchDate, let date = Self.discoveryDateFormatter.date(from: discoveredAt) else { return false }
        return date >= launchDate && (0...10).contains(now.timeIntervalSince(date))
    }

    private static let knownErrorDescriptions: [String: String] = [
        "window-connect-failed": "无法连接 Antigravity 窗口",
        "dictionary-reload-failed": "词库加载失败",
        "renderer-reload-failed": "窗口汉化刷新失败",
        "native-ui-reload-failed": "原生界面翻译刷新失败",
        "renderer-reconnect-failed": "窗口汉化重连失败",
        "helper-refresh-failed": "状态刷新失败",
    ]

    private static func localizedErrorDescription(_ code: String?) -> String {
        guard let trimmed = code?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return "请点击“打开使用说明”查看日志"
        }
        return knownErrorDescriptions[trimmed] ?? trimmed
    }

    var menuTitle: String {
        if status == "error" {
            return "汉化遇到问题：" + Self.localizedErrorDescription(lastError)
        }
        if status == "stopped" {
            return "汉化助手已停止"
        }
        if translatedWindows > 0 {
            return "已汉化 \(translatedWindows) 个窗口"
        }
        if status == "waiting" || status == "running" {
            return "运行中 · 等待 Antigravity 窗口"
        }
        return "汉化运行中"
    }
}

struct AntigravityRun {
    let pid: pid_t
    let launchDate: Date
    var restartFailure: String?

    // LaunchServices can omit launchDate for Desktop processes started from an executable.
    static func launchDate(of pid: pid_t) -> Date? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return Date(timeIntervalSince1970: Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000)
    }

    static func hasExited(pid: pid_t, launchedAt: Date?) -> Bool {
        if let launchedAt, let current = launchDate(of: pid) { return current != launchedAt }
        return kill(pid, 0) == -1 && errno == ESRCH
    }
}
