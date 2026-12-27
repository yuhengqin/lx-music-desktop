import AppKit
import OSLog

let processStartNs = DispatchTime.now().uptimeNanoseconds
let lifecycle = OSSignposter(subsystem: "com.lxmusic.native.validation", category: "Lifecycle")
lifecycle.emitEvent("Launch")

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(EXIT_FAILURE)
}

let selfCheck = CommandLine.arguments.contains("--lifecycle-check")
let startupProbe = CommandLine.arguments.contains("--startup-probe")
let sourceCheck = CommandLine.arguments.contains("--source-host-check")
if [selfCheck, startupProbe, sourceCheck].filter({ $0 }).count > 1 {
    fail("启动探针、生命周期自检与音源自检不能同时运行。")
}
if sourceCheck {
    Task { await checkSourceHost() }
    dispatchMain()
}

let hideSeconds: Int? = {
    guard let index = CommandLine.arguments.firstIndex(of: "--hide-seconds") else { return nil }
    guard startupProbe, CommandLine.arguments.indices.contains(index + 1),
          let seconds = Int(CommandLine.arguments[index + 1]), (1...60).contains(seconds)
    else { fail("--hide-seconds 仅用于启动探针，取值为 1 至 60 秒。") }
    return seconds
}()
func logCheck(_ event: String) {
    if selfCheck { FileHandle.standardOutput.write(Data("\(event)\n".utf8)) }
}

let override = ProcessInfo.processInfo.environment["LX_NATIVE_DATA_DIR"]
if selfCheck && override == nil {
    fail("生命周期自检需要指定 LX_NATIVE_DATA_DIR。")
}
if startupProbe && override == nil { fail("启动探针需要指定 LX_NATIVE_DATA_DIR。") }
do {
    try DataDirectory.prepare(override: override)
} catch {
    fail("LX_NATIVE_DATA_DIR 初始化失败，\(error)")
}

lifecycle.emitEvent("DataDirectoryReady")
logCheck("数据目录已就绪，开始初始化 NSApplication")
if (startupProbe || selfCheck) && CGSessionCopyCurrentDictionary() == nil {
    FileHandle.standardError.write(Data("当前无可用图形会话\n".utf8))
    exit(77)
}
let app = NSApplication.shared
lifecycle.emitEvent("ApplicationReady")
logCheck("NSApplication 已初始化")
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
