import AppKit
import OSLog

let lifecycle = OSSignposter(subsystem: "com.lxmusic.native.validation", category: "Lifecycle")
lifecycle.emitEvent("Launch")

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(EXIT_FAILURE)
}

if CommandLine.arguments.contains("--source-host-check") {
    Task { await checkSourceHost() }
    dispatchMain()
}

let selfCheck = CommandLine.arguments.contains("--lifecycle-check")
func logCheck(_ event: String) {
    if selfCheck { FileHandle.standardOutput.write(Data("\(event)\n".utf8)) }
}

let override = ProcessInfo.processInfo.environment["LX_NATIVE_DATA_DIR"]
if selfCheck && override == nil {
    fail("生命周期自检需要指定 LX_NATIVE_DATA_DIR。")
}
do {
    try DataDirectory.prepare(override: override)
} catch {
    fail("LX_NATIVE_DATA_DIR 初始化失败，\(error)")
}

lifecycle.emitEvent("DataDirectoryReady")
logCheck("数据目录已就绪，开始初始化 NSApplication")
let app = NSApplication.shared
lifecycle.emitEvent("ApplicationReady")
logCheck("NSApplication 已初始化")
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
