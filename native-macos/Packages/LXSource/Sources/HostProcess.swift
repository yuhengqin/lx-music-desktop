import Foundation

/// PID 只取自连接，对端返回的 PID 仅供比对。启动时间用于识别 PID 复用。
@_spi(HostCheck) public struct HostProcess: Equatable, Sendable {
    public let pid: Int32
    let startTime: UInt64

    public static func lookup(_ pid: Int32) throws -> Self? {
        guard pid > 1, pid != getpid() else { throw SourceHostError.invalidResponse }
        guard let startTime = try processStartTime(pid) else { return nil }
        return Self(pid: pid, startTime: startTime)
    }

    public func terminate() async throws {
        guard try Self.lookup(pid) == self else { return }
        if kill(pid, SIGKILL) != 0 {
            let code = errno
            guard code == ESRCH else { throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO) }
        }
        let deadline = ContinuousClock.now + .seconds(1)
        while try Self.lookup(pid) == self {
            guard ContinuousClock.now < deadline else { throw POSIXError(.ETIMEDOUT) }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    /// 自检在确认宿主开始持续消耗 CPU 后才模拟崩溃，避免靠固定延时猜测派发顺序。
    public func userTime() throws -> UInt64 {
        var info = proc_taskinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        guard proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &info, size) == size,
              try Self.lookup(pid) == self else { throw SourceHostError.hostUnavailable }
        return info.pti_total_user
    }

    public func waitForExecution(since start: UInt64) async throws {
        let deadline = ContinuousClock.now + .seconds(3)
        while try userTime() < start + 30_000_000 {
            guard ContinuousClock.now < deadline else { throw SourceHostError.timeout }
            try await Task.sleep(for: .milliseconds(10))
        }
    }
}
