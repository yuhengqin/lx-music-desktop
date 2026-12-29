import AppKit
import LXInterface
import LXPlayback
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
let listProbe = CommandLine.arguments.contains("--list-probe")
let playerProbe = CommandLine.arguments.contains("--player-probe")
let stabilityProbe = CommandLine.arguments.contains("--stability-probe")
if [selfCheck, startupProbe, sourceCheck, listProbe, playerProbe, stabilityProbe].filter({ $0 }).count > 1 {
    fail("播放探针、启动探针、列表探针、生命周期自检与音源自检不能同时运行。")
}
if sourceCheck {
    Task { await checkSourceHost() }
    dispatchMain()
}

struct ListOptions {
    let directory: URL
    let scenario: ListScenario?
    let round: Int

    init() {
        var args = CommandLine.arguments.dropFirst().filter { $0 != "--list-probe" }[...]
        var options: [String: String] = [:]
        while let key = args.popFirst() {
            guard ["--scenario", "--round", "--fixtures"].contains(key), options[key] == nil,
                  let value = args.popFirst(), !value.isEmpty, !value.hasPrefix("--")
            else { fail("列表探针参数错误。请指定 --fixtures 目录，可选 --scenario 和 --round。") }
            options[key] = value
        }
        guard let path = options["--fixtures"] else { fail("列表探针需要指定 --fixtures 目录。") }
        directory = URL(fileURLWithPath: path, isDirectory: true)
        scenario = options["--scenario"].flatMap(ListScenario.init(rawValue:))
        guard scenario != nil || (options["--scenario"] == nil && options["--round"] == nil),
              let number = Int(options["--round"] ?? "1"), (1...2_147_483_647).contains(number)
        else { fail("列表探针仅支持 open50k、pasteCold、search20、scroll60、scroll120，轮号须为正整数。") }
        round = number
    }
}
let listOptions = listProbe ? ListOptions() : nil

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
if listProbe && override == nil { fail("列表探针需要指定 LX_NATIVE_DATA_DIR。") }
if (playerProbe || stabilityProbe) && override == nil { fail("播放探针需要指定 LX_NATIVE_DATA_DIR。") }
let dataDirectory: URL
do {
    dataDirectory = try DataDirectory.prepare(override: override)
} catch {
    fail("LX_NATIVE_DATA_DIR 初始化失败，\(error)")
}

lifecycle.emitEvent("DataDirectoryReady")
logCheck("数据目录已就绪，开始初始化 NSApplication")
if (startupProbe || selfCheck || listProbe) && CGSessionCopyCurrentDictionary() == nil {
    FileHandle.standardError.write(Data("当前无可用图形会话\n".utf8))
    exit(77)
}
let playerOptions: PlayerOptions?
if selfCheck || startupProbe || listProbe {
    playerOptions = nil
} else {
    do {
        playerOptions = try PlayerOptions(arguments: Array(CommandLine.arguments.dropFirst()),
            bundled: Bundle.main.bundleURL.appending(path: "Contents/Resources/Fixtures"))
    } catch { fail("播放器参数错误，\(error)") }
}

@MainActor
func probe(_ options: PlayerOptions, session: PlayerSession, panel: PlayerPanel?) async {
    do {
        if let config = options.stability {
            try await StabilityProbe.run(config, options: options, session: session, panel: panel)
            return
        }
        var report = try await PlayerProbe.run(options: options, session: session, panel: panel)
        report.append(0x0A)
        try FileHandle.standardOutput.write(contentsOf: report)
    } catch {
        do { try await session.shutdown() }
        catch { fail("清理播放会话失败，\(error)") }
        fail("播放探针失败，\(error)")
    }
}

if let options = playerOptions, options.probe, options.headless || CGSessionCopyCurrentDictionary() == nil {
    Task { @MainActor in
        do {
            let session = try options.session(directory: dataDirectory)
            await probe(options, session: session, panel: nil)
            exit(EXIT_SUCCESS)
        } catch { fail("无法创建播放会话，\(error)") }
    }
    dispatchMain()
}
let app = NSApplication.shared
lifecycle.emitEvent("ApplicationReady")
logCheck("NSApplication 已初始化")
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
