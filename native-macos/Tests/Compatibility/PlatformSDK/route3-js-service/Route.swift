import Foundation

final class Route {
    private struct Request: Encodable { let id: Int; let input: String }
    private struct Response: Decodable { let id: Int; let result: String?; let error: String? }

    private var child: Process?
    private var writer: FileHandle?
    private var reader: FileHandle?
    private var buffer = [UInt8](repeating: 0, count: 16384)
    private var sequence = 0
    var childPID: Int32? {
        guard let child, child.isRunning else { return nil }
        return child.processIdentifier
    }

    func start() throws {
        guard CommandLine.arguments.count == 7 else { throw Failure("缺少 Node 服务参数") }
        signal(SIGPIPE, SIG_IGN)
    }

    private func launch() throws {
        let process = Process()
        let input = Pipe(), output = Pipe()
        process.executableURL = URL(fileURLWithPath: CommandLine.arguments[3])
        process.arguments = Array(CommandLine.arguments[4...])
        process.standardInput = input
        process.standardOutput = output
        try process.run()
        child = process
        writer = input.fileHandleForWriting
        reader = output.fileHandleForReading
    }

    func call(_ input: String) throws -> String {
        if childPID == nil {
            try close()
            try launch()
        }
        guard let writer, let reader else { throw Failure("子进程管道不可用") }
        sequence += 1
        var request = try JSONEncoder().encode(Request(id: sequence, input: input))
        request.append(10)
        try writer.write(contentsOf: request)
        // 同一时刻只有一个请求在途，必须收到一条完整回复。
        var line = Data()
        repeat {
            let count = buffer.withUnsafeMutableBytes { Darwin.read(reader.fileDescriptor, $0.baseAddress, $0.count) }
            if count < 0 && errno == EINTR { continue }
            guard count >= 0 else { throw Failure("读取响应失败，errno \(errno)") }
            guard count > 0 else { throw Failure("服务在响应完成前退出") }
            line.append(contentsOf: buffer.prefix(count))
            guard line.count <= 1 << 20 else { throw Failure("响应超过 1 MiB") }
        } while line.last != 10
        let reply = try JSONDecoder().decode(Response.self, from: line)
        guard reply.id == sequence else { throw Failure("回复序号不符") }
        guard let result = reply.result, reply.error == nil else { throw Failure(reply.error ?? "回复缺少结果") }
        return result
    }

    func close() throws {
        guard let child else { return }
        try writer?.close()
        child.waitUntilExit()
        try reader?.close()
        self.child = nil
        writer = nil
        reader = nil
        guard child.terminationReason == .exit, child.terminationStatus == 0 else {
            throw Failure("服务异常结束，状态码 \(child.terminationStatus)")
        }
    }
}
