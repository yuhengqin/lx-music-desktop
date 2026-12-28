import Foundation

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

func elapsed(_ start: ContinuousClock.Instant) -> Int64 {
    let parts = start.duration(to: .now).components
    return parts.seconds * 1_000_000_000 + parts.attoseconds / 1_000_000_000
}

func pauseForSample(_ stage: String, _ pid: Int32?) throws {
    print("{\"sample\":\"\(stage)\",\"child\":\(pid.map(String.init) ?? "null")}")
    fflush(nil)
    guard readLine() == "继续" else { throw Failure("采样握手中断") }
}

func benchmark() throws {
    let args = CommandLine.arguments
    guard args.count >= 3 else { throw Failure("缺少输入文件或实验模式") }
    let file = URL(fileURLWithPath: args[1])
    let inputs = try JSONDecoder().decode([String].self, from: Data(contentsOf: file))
    guard let batch = inputs.first else { throw Failure("输入为空") }
    let mode = args[2]
    guard ["cold", "hot", "memory", "idle"].contains(mode) else { throw Failure("无效实验模式") }
    let begin = ContinuousClock.now
    let route = Route()
    try route.start()
    guard route.childPID == nil else { throw Failure("首次调用前不应启动服务") }
    let first: String
    do {
        first = try route.call(batch)
    } catch {
        try route.close()
        throw error
    }
    let cold = elapsed(begin)
    let child = route.childPID
    print("{\"cold\":\(cold),\"child\":\(child.map(String.init) ?? "null"),\"result\":\(first)}")
    if mode == "idle" {
        guard child != nil else { throw Failure("未启动服务") }
        let deadline = ContinuousClock.now + .seconds(5)
        while route.childPID != nil && ContinuousClock.now < deadline { Thread.sleep(forTimeInterval: 0.01) }
        guard route.childPID == nil else { throw Failure("空闲未退出") }
        let next = try route.call(batch)
        guard let pid = route.childPID, pid != child else { throw Failure("未重新启动服务") }
        print("{\"restart\":\(pid),\"result\":\(next)}")
    }
    if mode == "hot" || mode == "memory" {
        for (index, input) in inputs.enumerated() {
            let repetitions = mode == "memory" ? 1 : 120
            for iteration in -10..<repetitions {
                try autoreleasepool {
                    let start = ContinuousClock.now
                    let result = try route.call(input)
                    let ns = elapsed(start)
                    if mode == "memory" { return }
                    print("{\"index\":\(index),\"iteration\":\(iteration),\"ns\":\(ns),\"result\":\(result)}")
                }
            }
        }
    }
    if mode != "idle" && route.childPID != child { throw Failure("服务未保持复用") }
    if mode == "memory" { try pauseForSample("驻留", route.childPID) }
    let closing = ContinuousClock.now
    try route.close()
    print("{\"close\":\(elapsed(closing))}")
    guard route.childPID == nil else { throw Failure("关闭后仍有子进程") }
    if mode == "memory" && child != nil { try pauseForSample("回收后", nil) }
}

do {
    try benchmark()
} catch {
    FileHandle.standardError.write(Data("实验失败，\(error)\n".utf8))
    exit(1)
}
