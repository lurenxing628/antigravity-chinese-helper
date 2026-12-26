import Darwin
import Foundation

@main
struct RuntimeSupportTests {
    struct Failure: Error, CustomStringConvertible { let description: String }

    static func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        if !condition() { throw Failure(description: message) }
    }

    static func main() throws {
        let files = FileManager.default
        let home = files.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("helper-runtime-\(UUID().uuidString)")
        try files.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? files.removeItem(at: home) }
        let environment = ["HOME": home.path, "PATH": "/usr/bin:/bin"]
        func node(_ relativePath: String, version: String, body: String? = nil) throws -> URL {
            let url = home.appendingPathComponent(relativePath)
            try files.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try ("#!/bin/sh\n" + (body ?? "printf '%s\\n' '\(version)'\n")).write(to: url, atomically: false, encoding: .utf8)
            try files.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
            return url
        }
        let explicit = try node("chosen/node", version: "v22.11.0")
        let old = try node(".local/bin/node", version: "v20.10.0")
        let nvmDefault = try node(".nvm/versions/node/v22.10.0/bin/node", version: "v22.10.0")
        let nvmNewest = try node(".nvm/versions/node/v24.1.0/bin/node", version: "v24.1.0")
        try files.createDirectory(at: home.appendingPathComponent(".nvm/alias"), withIntermediateDirectories: true)
        try "work\n".write(to: home.appendingPathComponent(".nvm/alias/default"), atomically: false, encoding: .utf8)
        try "22\n".write(to: home.appendingPathComponent(".nvm/alias/work"), atomically: false, encoding: .utf8)
        var configured = environment
        configured["ANTIGRAVITY_HELPER_NODE"] = explicit.path
        try expect(NodeRuntime.executable(home: home, environment: configured, workingDirectory: home) == explicit,
                   "explicit Node path must take priority")
        try expect(NodeRuntime.executable(home: home, environment: environment, workingDirectory: home)?.resolvingSymlinksInPath() == nvmDefault.resolvingSymlinksInPath(),
                   "skip Node 20 and respect nvm default alias over a higher installed version")

        let fnm = home.appendingPathComponent("Library/Application Support/fnm")
        let fnmNode = try node("Library/Application Support/fnm/node-versions/v23.2.0/installation/bin/node", version: "v23.2.0")
        try files.createDirectory(at: fnm.appendingPathComponent("aliases"), withIntermediateDirectories: true)
        try files.createSymbolicLink(at: fnm.appendingPathComponent("aliases/default"), withDestinationURL: fnmNode.deletingLastPathComponent().deletingLastPathComponent())
        try files.removeItem(at: home.appendingPathComponent(".nvm/alias/default"))
        try expect(NodeRuntime.executable(home: home, environment: environment, workingDirectory: home)?.resolvingSymlinksInPath() == fnmNode.resolvingSymlinksInPath(),
                   "fnm macOS default alias must resolve its installation/bin/node")

        try files.removeItem(at: fnm.appendingPathComponent("aliases/default"))
        let miseNode = try node(".local/share/mise/installs/node/22.9.0/bin/node", version: "v22.9.0")
        let candidates = NodeRuntime.candidates(home: home, environment: environment).map { $0.resolvingSymlinksInPath() }.filter {
            $0.resolvingSymlinksInPath().path.hasPrefix(home.path) && $0.resolvingSymlinksInPath().path != old.path
        }
        try expect(candidates.firstIndex(of: nvmNewest)! < candidates.firstIndex(of: fnmNode)!, "fallback uses descending major version")
        try expect(candidates.firstIndex(of: nvmDefault)! < candidates.firstIndex(of: miseNode)!, "fallback uses numeric minor version order")
        try expect(NodeRuntime.validatedExecutable(in: candidates, environment: environment, workingDirectory: home)?.resolvingSymlinksInPath() == nvmNewest.resolvingSymlinksInPath(),
                   "fallback finds the highest installed compatible version")

        try Data().write(to: home.appendingPathComponent("working-directory-marker"))
        let shim = try node(".local/share/mise/shims/node", version: "", body: "[ -f ./working-directory-marker ] && [ \"$MISE_NOT_FOUND_AUTO_INSTALL\" = false ] && printf 'v22.12.0\\n'\n")
        try expect(NodeRuntime.executable(home: home, environment: environment, workingDirectory: home) == shim,
                   "mise shim runs in the runtime working directory without auto-installing")
        let hung = try node("hung/node", version: "", body: "exec /bin/sleep 10\n")
        let start = Date()
        try expect(NodeRuntime.validatedExecutable(in: [hung, old, explicit], environment: environment, workingDirectory: home) == explicit,
                   "skip hung and old candidates")
        try expect(Date().timeIntervalSince(start) < 3, "a hung shim must not block discovery")

        let log = home.appendingPathComponent("helper.log")
        let original = Data("first line\n".utf8)
        try original.write(to: log)
        let small = try HelperLog.open(at: log)
        try small.write(contentsOf: Data("next line\n".utf8))
        try small.close()
        let smallData = try Data(contentsOf: log)
        try expect(smallData == Data("first line\nnext line\n".utf8), "small logs are preserved and appended")
        let lines = (0..<12000).map { "line \($0): 汉化日志 " + String(repeating: "x", count: 48) + "\n" }.joined()
        try Data(lines.utf8).write(to: log)
        let large = try HelperLog.open(at: log)
        try large.write(contentsOf: Data("appended\n".utf8))
        try large.close()
        let retained = try Data(contentsOf: log)
        let text = String(data: retained, encoding: .utf8) ?? ""
        try expect(retained.count <= 256 * 1024 + 9, "large log keeps only the bounded tail")
        try expect(text.hasPrefix("line ") && text.hasSuffix("line 11999: 汉化日志 " + String(repeating: "x", count: 48) + "\nappended\n"),
                   "log tail starts at a complete UTF-8 line and retains the latest output")

        try testHelperIPC()
        print("RuntimeSupport: Node selection, manager defaults, timeout, log retention and Unix socket IPC passed")
    }

    private struct StatusPayload: Decodable, Equatable {
        let status: String
        let translatedWindows: Int
    }

    private struct LaunchPayload: Decodable, Equatable {
        let launched: Bool
        let message: String
    }

    private static func makeUnixServer(at socketPath: String) throws -> Int32 {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure(description: "failed to create test unix socket: errno \(errno)") }
        var address = sockaddr_un()
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(socketPath.utf8)
        withUnsafeMutableBytes(of: &address.sun_path) { buffer in
            buffer.initializeMemory(as: UInt8.self, repeating: 0)
            buffer.copyBytes(from: bytes)
        }
        _ = Darwin.unlink(socketPath)
        let bindRes = withUnsafePointer(to: &address) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindRes == 0 else {
            let err = errno
            Darwin.close(fd)
            throw Failure(description: "failed to bind test unix socket \(socketPath): errno \(err)")
        }
        guard Darwin.listen(fd, 16) == 0 else {
            let err = errno
            Darwin.close(fd)
            throw Failure(description: "failed to listen on test unix socket: errno \(err)")
        }
        return fd
    }

    private static func writeResponse(_ text: String, to clientFD: Int32) {
        let data = Data(text.utf8)
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < data.count {
                let written = Darwin.write(clientFD, base.advanced(by: offset), data.count - offset)
                if written <= 0 { break }
                offset += written
            }
        }
    }

    private static func testHelperIPC() throws {
        // 1. Missing socket (ENOENT)
        let missingURL = URL(fileURLWithPath: "/tmp/agh-missing-\(UUID().uuidString.prefix(8)).sock")
        do {
            _ = try HelperIPC.send(.status, socketURL: missingURL, timeout: 1)
            throw Failure(description: "missing socket must fail with notConnected")
        } catch let error as HelperIPC.IPCError {
            guard case .notConnected(let code, _) = error, code == ENOENT else {
                throw Failure(description: "expected ENOENT notConnected, got \(error)")
            }
        }

        // 2. Oversized socket path validation (>= 104 bytes)
        let tooLongURL = URL(fileURLWithPath: "/tmp/" + String(repeating: "a", count: 120) + ".sock")
        do {
            _ = try HelperIPC.send(.status, socketURL: tooLongURL, timeout: 1)
            throw Failure(description: "oversized socket path must fail with invalidSocketPath")
        } catch let error as HelperIPC.IPCError {
            guard case .invalidSocketPath = error else {
                throw Failure(description: "expected invalidSocketPath, got \(error)")
            }
        }

        // 3. Spin up real Unix Domain Socket server in /tmp
        let socketPath = "/tmp/agh-ipc-\(UUID().uuidString.prefix(8)).sock"
        let socketURL = URL(fileURLWithPath: socketPath)
        let serverFD = try makeUnixServer(at: socketPath)
        var serverClosed = false
        let closeServer: () -> Void = {
            guard !serverClosed else { return }
            serverClosed = true
            Darwin.shutdown(serverFD, SHUT_RDWR)
            Darwin.close(serverFD)
        }
        defer {
            closeServer()
            _ = Darwin.unlink(socketPath)
        }

        let serverStopped = DispatchSemaphore(value: 0)
        var keepServing = true
        let lock = NSLock()
        func shouldServe() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            return keepServing
        }

        DispatchQueue.global(qos: .userInitiated).async {
            while shouldServe() {
                let clientFD = Darwin.accept(serverFD, nil, nil)
                if clientFD < 0 {
                    if errno == EINTR { continue }
                    break
                }
                var noSigPipe: Int32 = 1
                _ = Darwin.setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
                var buffer = [UInt8](repeating: 0, count: 4096)
                let count = Darwin.read(clientFD, &buffer, buffer.count)
                if count > 0 {
                    let request = String(bytes: buffer.prefix(count), encoding: .utf8) ?? ""
                    let firstLine = request.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
                    if firstLine.hasPrefix("GET /status ") {
                        let body = #"{"status":"running","translatedWindows":2}"#
                        writeResponse("HTTP/1.0 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)", to: clientFD)
                    } else if firstLine.hasPrefix("POST /reload ") {
                        let body = #"{"status":"running","translatedWindows":3}"#
                        writeResponse("HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n\(body)", to: clientFD)
                    } else if firstLine.hasPrefix("POST /launch ") {
                        let body = #"{"launched":true,"message":"已启动汉化 Antigravity"}"#
                        writeResponse("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)", to: clientFD)
                    } else if firstLine.hasPrefix("POST /stop ") {
                        let body = #"{"status":"stopped","translatedWindows":0}"#
                        let chunkHex = String(body.utf8.count, radix: 16)
                        writeResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n\(chunkHex)\r\n\(body)\r\n0\r\n\r\n", to: clientFD)
                    } else if firstLine.hasPrefix("POST /error500 ") {
                        let body = #"{"error":"词库语法错误"}"#
                        writeResponse("HTTP/1.0 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)", to: clientFD)
                    } else if firstLine.hasPrefix("GET /slow ") {
                        Thread.sleep(forTimeInterval: 0.7)
                        let body = #"{"status":"late"}"#
                        writeResponse("HTTP/1.0 200 OK\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)", to: clientFD)
                    } else if firstLine.hasPrefix("GET /chunked-truncated ") {
                        writeResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n", to: clientFD)
                    } else if firstLine.hasPrefix("GET /chunked-empty ") {
                        writeResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n", to: clientFD)
                    } else if firstLine.hasPrefix("GET /chunked-incomplete-end ") {
                        writeResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n", to: clientFD)
                    } else if firstLine.hasPrefix("GET /chunked-signed ") {
                        writeResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n+5\r\nhello\r\n0\r\n\r\n", to: clientFD)
                    } else if firstLine.hasPrefix("GET /chunked-trailer ") {
                        writeResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX-Trailer: 1\r\n\r\n", to: clientFD)
                    } else if firstLine.hasPrefix("GET /overflow-int-max ") {
                        writeResponse("HTTP/1.0 200 OK\r\nContent-Length: \(Int.max)\r\n\r\nhi", to: clientFD)
                    } else if firstLine.hasPrefix("GET /overflow-huge ") {
                        writeResponse("HTTP/1.0 200 OK\r\nContent-Length: 99999999999999999999999999\r\n\r\nhi", to: clientFD)
                    } else if firstLine.hasPrefix("GET /lf-headers-crlf-body ") {
                        writeResponse("HTTP/1.0 200 OK\nContent-Type: text/plain\n\nline1\r\n\r\nline2", to: clientFD)
                    } else {
                        let body = #"{"error":"unknown-command"}"#
                        writeResponse("HTTP/1.0 404 Not Found\r\nContent-Length: \(body.utf8.count)\r\n\r\n\(body)", to: clientFD)
                    }
                }
                Darwin.close(clientFD)
            }
            serverStopped.signal()
        }

        // GET /status -> 200 JSON
        let status = try HelperIPC.sendJSON(.status, as: StatusPayload.self, socketURL: socketURL, timeout: 2)
        try expect(status == StatusPayload(status: "running", translatedWindows: 2), "GET /status must decode 200 JSON")

        // POST /reload -> 200 JSON without Content-Length (EOF-delimited)
        let reloaded = try HelperIPC.sendJSON(.reload, as: StatusPayload.self, socketURL: socketURL, timeout: 2)
        try expect(reloaded == StatusPayload(status: "running", translatedWindows: 3), "POST /reload must read until EOF")

        // POST /launch -> 200 UTF-8 JSON
        let launched = try HelperIPC.sendJSON(.launch, as: LaunchPayload.self, socketURL: socketURL, timeout: 2)
        try expect(launched == LaunchPayload(launched: true, message: "已启动汉化 Antigravity"), "POST /launch must decode UTF-8 JSON")

        // POST /stop -> 200 chunked JSON
        let stopped = try HelperIPC.sendJSON(.stop, as: StatusPayload.self, socketURL: socketURL, timeout: 2)
        try expect(stopped == StatusPayload(status: "stopped", translatedWindows: 0), "POST /stop must decode chunked JSON")

        // 500 error with {"error": "..."}
        do {
            _ = try HelperIPC.request(method: "POST", path: "/error500", socketURL: socketURL, timeout: 2)
            throw Failure(description: "500 response must throw serverError")
        } catch let error as HelperIPC.IPCError {
            try expect(error == .serverError(statusCode: 500, message: "词库语法错误"),
                       "500 error must extract JSON error message, got \(error)")
        }

        // Truncated / malformed chunked responses must fail with invalidResponse
        for path in ["/chunked-truncated", "/chunked-empty", "/chunked-incomplete-end", "/chunked-signed"] {
            do {
                _ = try HelperIPC.request(method: "GET", path: path, socketURL: socketURL, timeout: 2)
                throw Failure(description: "\(path) must fail with invalidResponse")
            } catch let error as HelperIPC.IPCError {
                guard case .invalidResponse = error else {
                    throw Failure(description: "\(path) expected invalidResponse, got \(error)")
                }
            }
        }

        // Chunked response with trailer headers decodes cleanly
        let trailerResp = try HelperIPC.request(method: "GET", path: "/chunked-trailer", socketURL: socketURL, timeout: 2)
        try expect(String(data: trailerResp.body, encoding: .utf8) == "hello", "chunked response with trailer must decode body")

        // Oversized Content-Length (Int.max and beyond) must be rejected without trapping
        for path in ["/overflow-int-max", "/overflow-huge"] {
            do {
                _ = try HelperIPC.request(method: "GET", path: path, socketURL: socketURL, timeout: 2)
                throw Failure(description: "\(path) must fail with invalidResponse")
            } catch let error as HelperIPC.IPCError {
                try expect(error == .invalidResponse("响应体积过大"),
                           "\(path) expected oversized invalidResponse, got \(error)")
            }
        }

        // LF-delimited headers whose body contains CRLFCRLF must split at the earlier LF delimiter
        let lfResp = try HelperIPC.request(method: "GET", path: "/lf-headers-crlf-body", socketURL: socketURL, timeout: 2)
        try expect(String(data: lfResp.body, encoding: .utf8) == "line1\r\n\r\nline2",
                   "LF headers with CRLFCRLF in body must preserve complete body")

        // Timeout control on slow endpoint
        let timeoutStart = Date()
        do {
            _ = try HelperIPC.request(method: "GET", path: "/slow", socketURL: socketURL, timeout: 0.2)
            throw Failure(description: "slow response must time out")
        } catch let error as HelperIPC.IPCError {
            try expect(error == .timedOut, "slow endpoint must throw .timedOut, got \(error)")
        }
        try expect(Date().timeIntervalSince(timeoutStart) < 0.9, "timeout must return promptly without waiting for slow server")

        // Shut down listening socket while leaving stale file behind -> ECONNREFUSED
        lock.lock()
        keepServing = false
        lock.unlock()
        closeServer()
        _ = serverStopped.wait(timeout: .now() + 2)

        do {
            _ = try HelperIPC.send(.status, socketURL: socketURL, timeout: 1)
            throw Failure(description: "closed listening socket must fail with ECONNREFUSED")
        } catch let error as HelperIPC.IPCError {
            guard case .notConnected(let code, _) = error, code == ECONNREFUSED else {
                throw Failure(description: "expected ECONNREFUSED notConnected, got \(error)")
            }
        }
    }
}
