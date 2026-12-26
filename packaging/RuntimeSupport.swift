import Darwin
import Foundation

enum NodeRuntime {
    static func executable(
        home: URL = FileManager.default.homeDirectoryForCurrentUser,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        workingDirectory: URL
    ) -> URL? {
        validatedExecutable(in: candidates(home: home, environment: environment),
                            environment: environment, workingDirectory: workingDirectory)
    }

    // Prefer the user's selected runtime before looking through installed versions.
    static func candidates(home: URL, environment: [String: String]) -> [URL] {
        func configured(_ name: String, fallback: URL) -> URL {
            environment[name].flatMap { path($0, home: home) } ?? fallback
        }
        let dataHome = configured("XDG_DATA_HOME", fallback: home.appendingPathComponent(".local/share"))
        let nvm = configured("NVM_DIR", fallback: home.appendingPathComponent(".nvm"))
        let volta = configured("VOLTA_HOME", fallback: home.appendingPathComponent(".volta"))
        let mise = configured("MISE_DATA_DIR", fallback: dataHome.appendingPathComponent("mise"))
        let fnmRoots = [
            environment["FNM_DIR"].flatMap { path($0, home: home) },
            home.appendingPathComponent("Library/Application Support/fnm"),
            dataHome.appendingPathComponent("fnm"),
        ].compactMap { $0 }
        let nvmVersions = installed(in: nvm.appendingPathComponent("versions/node"), suffix: "bin/node")
        var versions = nvmVersions
        for root in fnmRoots {
            versions += installed(in: root.appendingPathComponent("node-versions"), suffix: "installation/bin/node")
        }
        versions += installed(in: volta.appendingPathComponent("tools/image/node"), suffix: "bin/node")
        let miseInstalls = configured("MISE_INSTALLS_DIR", fallback: mise.appendingPathComponent("installs"))
        versions += installed(in: miseInstalls.appendingPathComponent("node"), suffix: "bin/node")

        var result: [URL] = []
        if let explicit = environment["ANTIGRAVITY_HELPER_NODE"].flatMap({ path($0, home: home) }) {
            result.append(explicit)
        }
        result.append(home.appendingPathComponent(".local/bin/node"))
        if let bin = environment["NVM_BIN"].flatMap({ path($0, home: home) }) {
            result.append(bin.appendingPathComponent("node"))
        }
        if let multishell = environment["FNM_MULTISHELL_PATH"].flatMap({ path($0, home: home) }) {
            result.append(multishell.appendingPathComponent("bin/node"))
        }
        result += [volta.appendingPathComponent("bin/node"),
                   configured("MISE_SHIMS_DIR", fallback: mise.appendingPathComponent("shims")).appendingPathComponent("node")]
        result += nvmDefault(in: nvm, versions: nvmVersions)
        result += fnmRoots.map { $0.appendingPathComponent("aliases/default/bin/node") }
        result += (environment["PATH"] ?? "").split(separator: ":").compactMap {
            path(String($0), home: home)?.appendingPathComponent("node")
        }
        result += ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].map { URL(fileURLWithPath: $0) }
        result += versions.sorted { $1.version.lexicographicallyPrecedes($0.version) }.map(\.executable)
        var seen = Set<String>()
        // Do not resolve symlinks: mise/Volta dispatch according to the shim's name.
        return result.filter { seen.insert($0.standardizedFileURL.path).inserted }
    }

    static func validatedExecutable(in candidates: [URL], environment: [String: String], workingDirectory: URL) -> URL? {
        for candidate in candidates where FileManager.default.isExecutableFile(atPath: candidate.path) {
            let process = Process()
            let output = Pipe()
            let finished = DispatchSemaphore(value: 0)
            process.executableURL = candidate
            process.arguments = ["--version"]
            process.currentDirectoryURL = workingDirectory
            var probeEnvironment = environment
            // Runtime discovery must not make mise download a missing version.
            probeEnvironment["MISE_NOT_FOUND_AUTO_INSTALL"] = "false"
            process.environment = probeEnvironment
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { _ in finished.signal() }
            do { try process.run() } catch { continue }
            if finished.wait(timeout: .now() + 1) == .timedOut {
                if process.isRunning { kill(process.processIdentifier, SIGKILL) }
                process.waitUntilExit()
                continue
            }
            guard process.terminationStatus == 0 else { continue }
            // A failed shim can leave descendants holding stdout; never wait for their EOF.
            let descriptor = output.fileHandleForReading.fileDescriptor
            _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
            var bytes = [UInt8](repeating: 0, count: 128)
            let count = read(descriptor, &bytes, bytes.count)
            guard count > 0,
                  let value = String(bytes: bytes.prefix(count), encoding: .utf8),
                  let version = versionNumbers(value.trimmingCharacters(in: .whitespacesAndNewlines)),
                  version[0] >= 22 else { continue }
            return candidate
        }
        return nil
    }

    private struct Installation {
        let version: [Int]
        let executable: URL
    }

    private static func installed(in directory: URL, suffix: String) -> [Installation] {
        let entries = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return entries.compactMap { entry in
            guard let version = versionNumbers(entry.lastPathComponent), version.count == 3 else { return nil }
            return Installation(version: version, executable: entry.appendingPathComponent(suffix))
        }.sorted { $1.version.lexicographicallyPrecedes($0.version) }
    }

    private static func nvmDefault(in root: URL, versions: [Installation]) -> [URL] {
        var alias = "default"
        var visited = Set<String>()
        while visited.insert(alias).inserted {
            if let prefix = versionNumbers(alias) {
                return versions.filter { $0.version.starts(with: prefix) }.map(\.executable)
            }
            if alias == "node" || alias == "stable" { return versions.map(\.executable) }
            guard let value = try? String(contentsOf: root.appendingPathComponent("alias/" + alias), encoding: .utf8) else { break }
            alias = value.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return []
    }

    private static func versionNumbers(_ value: String) -> [Int]? {
        let value = value.hasPrefix("v") ? String(value.dropFirst()) : value
        let parts = value.split(separator: ".", omittingEmptySubsequences: false)
        guard (1...3).contains(parts.count), parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }) else { return nil }
        let numbers = parts.compactMap { Int($0) }
        return numbers.count == parts.count ? numbers : nil
    }

    private static func path(_ value: String, home: URL) -> URL? {
        if value == "~" { return home }
        if value.hasPrefix("~/") { return home.appendingPathComponent(String(value.dropFirst(2))) }
        guard value.hasPrefix("/") else { return nil }
        return URL(fileURLWithPath: value)
    }
}

enum HelperLog {
    private static let maximumSize: UInt64 = 512 * 1024
    private static let retainedSize: UInt64 = 256 * 1024

    static func open(at url: URL) throws -> FileHandle {
        if !FileManager.default.fileExists(atPath: url.path) {
            FileManager.default.createFile(atPath: url.path, contents: nil)
        }
        let handle = try FileHandle(forUpdating: url)
        do {
            let size = try handle.seekToEnd()
            if size > maximumSize {
                // Include the preceding byte so a boundary at a line start keeps that line.
                try handle.seek(toOffset: size - retainedSize - 1)
                let tail = try handle.read(upToCount: Int(retainedSize + 1)) ?? Data()
                let retained: Data
                if let newline = tail.firstIndex(of: 0x0a) {
                    retained = Data(tail.suffix(from: tail.index(after: newline)))
                } else {
                    // A single oversized line has no complete line in the retained window.
                    retained = Data()
                }
                try handle.truncate(atOffset: 0)
                try handle.seek(toOffset: 0)
                try handle.write(contentsOf: retained)
            }
            try handle.seekToEnd()
            return handle
        } catch {
            try? handle.close()
            throw error
        }
    }
}

enum HelperIPC {
    enum Command: String {
        case status
        case reload
        case launch
        case stop

        var httpMethod: String {
            self == .status ? "GET" : "POST"
        }

        var path: String {
            "/\(rawValue)"
        }

        var defaultTimeout: TimeInterval {
            self == .launch ? 90 : 15
        }
    }

    enum IPCError: Error, LocalizedError, Equatable {
        case invalidSocketPath(String)
        case notConnected(code: Int32, message: String)
        case timedOut
        case ioError(code: Int32, message: String)
        case invalidResponse(String)
        case serverError(statusCode: Int, message: String)

        var errorDescription: String? {
            switch self {
            case .invalidSocketPath(let path):
                return "无效的助手通信套接字路径：\(path)"
            case .notConnected(_, let message):
                return message
            case .timedOut:
                return "汉化助手命令超时"
            case .ioError(_, let message):
                return message
            case .invalidResponse(let detail):
                return "无法解析汉化助手响应：\(detail)"
            case .serverError(_, let message):
                return message
            }
        }
    }

    struct Response: Equatable {
        let statusCode: Int
        let body: Data
    }

    private struct ErrorEnvelope: Decodable {
        let error: String?
    }

    private struct ParsedHeaders {
        let statusCode: Int
        let headerEndIndex: Int
        let contentLength: Int?
        let isChunked: Bool
    }

    private static let maximumResponseSize = 4 * 1024 * 1024
    private static let crlfDelimiter = Data([0x0D, 0x0A, 0x0D, 0x0A])
    private static let lfDelimiter = Data([0x0A, 0x0A])

    static func send(_ command: Command, socketURL: URL, timeout: TimeInterval? = nil) throws -> Data {
        try request(
            method: command.httpMethod,
            path: command.path,
            socketURL: socketURL,
            timeout: timeout ?? command.defaultTimeout
        ).body
    }

    static func sendJSON<T: Decodable>(
        _ command: Command,
        as type: T.Type,
        socketURL: URL,
        timeout: TimeInterval? = nil
    ) throws -> T {
        let body = try send(command, socketURL: socketURL, timeout: timeout)
        do {
            return try JSONDecoder().decode(T.self, from: body)
        } catch {
            throw IPCError.invalidResponse("JSON 解码失败：\(error.localizedDescription)")
        }
    }

    static func request(
        method: String,
        path: String,
        socketURL: URL,
        timeout: TimeInterval = 15
    ) throws -> Response {
        var address = sockaddr_un()
        let maxPathLength = MemoryLayout.size(ofValue: address.sun_path)
        let pathBytes = Array(socketURL.path.utf8)
        guard !pathBytes.isEmpty, !pathBytes.contains(0), pathBytes.count < maxPathLength else {
            throw IPCError.invalidSocketPath(socketURL.path)
        }
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            buffer.initializeMemory(as: UInt8.self, repeating: 0)
            buffer.copyBytes(from: pathBytes)
        }

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            let err = errno
            throw IPCError.ioError(code: err, message: "无法创建本地通信套接字（errno \(err)）")
        }
        defer { Darwin.close(fd) }

        var noSigPipe: Int32 = 1
        _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

        let clampedTimeout = max(0.05, timeout)
        let deadline = ProcessInfo.processInfo.systemUptime + clampedTimeout
        applyTimeout(clampedTimeout, to: fd, option: SO_SNDTIMEO)
        applyTimeout(clampedTimeout, to: fd, option: SO_RCVTIMEO)

        while true {
            let result = withUnsafePointer(to: &address) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.connect(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
                }
            }
            if result == 0 { break }
            let err = errno
            if err == EINTR {
                if deadline - ProcessInfo.processInfo.systemUptime <= 0 { throw IPCError.timedOut }
                continue
            }
            if err == ENOENT || err == ECONNREFUSED {
                let codeName = err == ENOENT ? "ENOENT" : "ECONNREFUSED"
                throw IPCError.notConnected(code: err, message: "汉化助手后台未连接（\(codeName)）")
            }
            if err == ETIMEDOUT || err == EAGAIN || err == EWOULDBLOCK {
                throw IPCError.timedOut
            }
            throw IPCError.ioError(code: err, message: "连接汉化助手失败（errno \(err)）")
        }

        let requestText = "\(method) \(path) HTTP/1.0\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        try writeAll(Data(requestText.utf8), to: fd, deadline: deadline)

        let rawResponse = try readResponse(from: fd, deadline: deadline)
        guard let headers = try parseHeaders(from: rawResponse) else {
            throw IPCError.invalidResponse("缺少完整的 HTTP 响应头")
        }

        var body = Data(rawResponse[headers.headerEndIndex...])
        if headers.isChunked {
            body = try decodeChunked(body)
        } else if let expectedLength = headers.contentLength {
            guard body.count >= expectedLength else {
                throw IPCError.invalidResponse("响应体不完整")
            }
            if body.count > expectedLength {
                body = Data(body.prefix(expectedLength))
            }
        }

        if headers.statusCode != 200 {
            if let envelope = try? JSONDecoder().decode(ErrorEnvelope.self, from: body),
               let message = envelope.error?.trimmingCharacters(in: .whitespacesAndNewlines),
               !message.isEmpty {
                throw IPCError.serverError(statusCode: headers.statusCode, message: message)
            }
            throw IPCError.serverError(
                statusCode: headers.statusCode,
                message: "汉化助手命令失败（HTTP \(headers.statusCode)）"
            )
        }

        return Response(statusCode: headers.statusCode, body: body)
    }

    private static func makeTimeval(_ seconds: TimeInterval) -> timeval {
        let clamped = max(0.001, seconds)
        let wholeSeconds = Int(clamped.rounded(.down))
        let remainingMicros = Int32(((clamped - Double(wholeSeconds)) * 1_000_000).rounded())
        if remainingMicros >= 1_000_000 {
            return timeval(tv_sec: wholeSeconds + 1, tv_usec: 0)
        }
        return timeval(tv_sec: wholeSeconds, tv_usec: max(0, remainingMicros))
    }

    private static func applyTimeout(_ seconds: TimeInterval, to fd: Int32, option: Int32) {
        var tv = makeTimeval(seconds)
        _ = Darwin.setsockopt(fd, SOL_SOCKET, option, &tv, socklen_t(MemoryLayout<timeval>.size))
    }

    private static func writeAll(_ data: Data, to fd: Int32, deadline: TimeInterval) throws {
        var offset = 0
        try data.withUnsafeBytes { rawBuffer in
            guard let base = rawBuffer.baseAddress else { return }
            while offset < data.count {
                let remaining = deadline - ProcessInfo.processInfo.systemUptime
                if remaining <= 0 { throw IPCError.timedOut }
                applyTimeout(remaining, to: fd, option: SO_SNDTIMEO)
                let written = Darwin.write(fd, base.advanced(by: offset), data.count - offset)
                if written > 0 {
                    offset += written
                    continue
                }
                let err = errno
                if err == EINTR { continue }
                if err == EAGAIN || err == EWOULDBLOCK || err == ETIMEDOUT {
                    throw IPCError.timedOut
                }
                throw IPCError.ioError(code: err, message: "发送汉化助手命令失败（errno \(err)）")
            }
        }
    }

    private static func readResponse(from fd: Int32, deadline: TimeInterval) throws -> Data {
        var response = Data()
        var chunk = [UInt8](repeating: 0, count: 8192)
        var parsedHeaders: ParsedHeaders?

        while true {
            let remaining = deadline - ProcessInfo.processInfo.systemUptime
            if remaining <= 0 { throw IPCError.timedOut }
            applyTimeout(remaining, to: fd, option: SO_RCVTIMEO)

            let count = Darwin.read(fd, &chunk, chunk.count)
            if count > 0 {
                response.append(chunk, count: count)
                if response.count > maximumResponseSize {
                    throw IPCError.invalidResponse("响应体积过大")
                }
                if parsedHeaders == nil {
                    parsedHeaders = try parseHeaders(from: response)
                }
                if let headers = parsedHeaders, !headers.isChunked, let expectedLength = headers.contentLength,
                   response.count - headers.headerEndIndex >= expectedLength {
                    break
                }
                continue
            }
            if count == 0 {
                break
            }
            let err = errno
            if err == EINTR { continue }
            if err == EAGAIN || err == EWOULDBLOCK || err == ETIMEDOUT {
                throw IPCError.timedOut
            }
            throw IPCError.ioError(code: err, message: "读取汉化助手响应失败（errno \(err)）")
        }

        return response
    }

    private static func parseHeaders(from data: Data) throws -> ParsedHeaders? {
        let delimiterRange: Range<Data.Index>
        switch (data.range(of: crlfDelimiter), data.range(of: lfDelimiter)) {
        case let (crlf?, lf?):
            delimiterRange = crlf.lowerBound <= lf.lowerBound ? crlf : lf
        case let (crlf?, nil):
            delimiterRange = crlf
        case let (nil, lf?):
            delimiterRange = lf
        case (nil, nil):
            return nil
        }

        guard delimiterRange.upperBound <= maximumResponseSize else {
            throw IPCError.invalidResponse("响应体积过大")
        }
        let maxBodyLength = maximumResponseSize - delimiterRange.upperBound

        let headerData = data[..<delimiterRange.lowerBound]
        guard let headerText = String(data: headerData, encoding: .utf8) ?? String(data: headerData, encoding: .isoLatin1) else {
            throw IPCError.invalidResponse("HTTP 响应头编码无效")
        }
        let lines = headerText.split(whereSeparator: \.isNewline)
        guard let statusLine = lines.first else {
            throw IPCError.invalidResponse("缺少 HTTP 状态行")
        }
        let statusParts = statusLine.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard statusParts.count >= 2,
              statusParts[0].hasPrefix("HTTP/"),
              let statusCode = Int(statusParts[1]) else {
            throw IPCError.invalidResponse("HTTP 状态行格式无效")
        }

        var contentLength: Int?
        var isChunked = false
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if name == "content-length" {
                guard !value.isEmpty, value.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else {
                    throw IPCError.invalidResponse("Content-Length 格式无效")
                }
                guard let length = Int(value), length <= maxBodyLength else {
                    throw IPCError.invalidResponse("响应体积过大")
                }
                contentLength = length
            } else if name == "transfer-encoding", value.lowercased().contains("chunked") {
                isChunked = true
            }
        }

        return ParsedHeaders(
            statusCode: statusCode,
            headerEndIndex: delimiterRange.upperBound,
            contentLength: contentLength,
            isChunked: isChunked
        )
    }

    private static func decodeChunked(_ data: Data) throws -> Data {
        var result = Data()
        var index = data.startIndex
        let crlf = Data([0x0D, 0x0A])

        while index < data.endIndex {
            guard let lineEnd = data.range(of: crlf, in: index..<data.endIndex) else {
                throw IPCError.invalidResponse("chunked 响应格式无效")
            }
            let sizeLine = String(data: data[index..<lineEnd.lowerBound], encoding: .ascii) ?? ""
            let hexPart = sizeLine.split(separator: ";", maxSplits: 1).first?.trimmingCharacters(in: .whitespaces) ?? ""
            guard !hexPart.isEmpty, hexPart.allSatisfy(\.isHexDigit),
                  let chunkSize = Int(hexPart, radix: 16), chunkSize >= 0 else {
                throw IPCError.invalidResponse("chunked 长度无效")
            }
            index = lineEnd.upperBound
            if chunkSize == 0 {
                let remaining = data[index...]
                let hasEmptyTrailer = remaining.starts(with: crlf)
                let hasTrailerTerminator = data.range(of: crlfDelimiter, in: index..<data.endIndex) != nil
                guard hasEmptyTrailer || hasTrailerTerminator else {
                    throw IPCError.invalidResponse("chunked 结束块不完整")
                }
                return result
            }
            guard let chunkEnd = data.index(index, offsetBy: chunkSize, limitedBy: data.endIndex) else {
                throw IPCError.invalidResponse("chunked 数据不完整")
            }
            result.append(data[index..<chunkEnd])
            index = chunkEnd
            guard let nextEnd = data.index(index, offsetBy: 2, limitedBy: data.endIndex),
                  data[index..<nextEnd] == crlf else {
                throw IPCError.invalidResponse("chunked 缺少结尾换行")
            }
            index = nextEnd
        }

        throw IPCError.invalidResponse("chunked 响应缺少结束块")
    }
}
