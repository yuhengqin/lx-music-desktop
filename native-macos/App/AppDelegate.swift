import AppKit
import LXDomain
import LXInterface
import LXPlayback
import OSLog

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private lazy var window = MainWindowController()
    private var session: PlayerSession?
    private var panel: PlayerPanel?
    private var playerTask: Task<Void, Never>?
    private var terminating = false
    private var shutdownComplete = false
    private let menu = NSMenu()
    private let reopen = NSMenuItem(
        title: "重新打开主窗口", action: #selector(showWindow), keyEquivalent: "0"
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        let mainMenu = NSMenu()
        let appItem = mainMenu.addItem(withTitle: "LXMusicNative", action: nil, keyEquivalent: "")
        appItem.submenu = menu
        reopen.target = self
        menu.addItem(reopen)
        menu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出 LXMusicNative", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        if listProbe || playerOptions != nil {
            let edit = NSMenu(title: "编辑")
            edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
            edit.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
            edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
            edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
            mainMenu.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
        }
        NSApp.mainMenu = mainMenu

        window.onClose = { lifecycle.emitEvent("WindowWillClose") }
        if let options = playerOptions {
            do {
                let player = try options.session(directory: dataDirectory)
                session = player
                let controls = window.installPlayer(options: options, session: player)
                panel = controls
                if options.probe {
                    playerTask = Task {
                        await probe(options, session: player, panel: controls)
                        playerTask = nil
                        requestTerminate()
                    }
                }
            } catch { fail("无法创建播放会话，\(error)") }
        }
        presentWindow()
        if selfCheck {
            Task { await checkLifecycle() }
        } else if startupProbe {
            Task { await measureStartup() }
        } else if let listOptions {
            Task { await measureList(listOptions) }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return false
    }

    @objc private func showWindow() {
        let reopening = !window.isVisible
        presentWindow()
        if reopening && window.isVisible { lifecycle.emitEvent("WindowReopened") }
    }

    private func presentWindow() {
        window.show()
        if window.isVisible { lifecycle.emitEvent("WindowVisible") }
    }

    private func shutdownSession() async {
        if listProbe {
            do { try await window.finishPlaylist() }
            catch { fail("清理歌单样本失败，\(error)") }
            shutdownComplete = true
            return
        }
        guard let session, !shutdownComplete else { return }
        let active = playerTask
        playerTask = nil
        active?.cancel()
        await active?.value
        await panel?.finish()
        do { try await session.shutdown() }
        catch { fail("清理播放会话失败，\(error)") }
        shutdownComplete = true
    }

    private func requestTerminate() {
        // 先完成异步清理并跳出 DispatchQueue.main，再由主 RunLoop 发起 NSApp.terminate，避免嵌套事件循环死锁。
        Task { @MainActor in
            await self.shutdownSession()
            CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) {
                NSApp.terminate(nil)
            }
            CFRunLoopWakeUp(CFRunLoopGetMain())
        }
    }

    private func checkLifecycle() async {
        do {
            try await Task.sleep(for: .milliseconds(300))
            guard window.isVisible else { fail("主窗口未显示") }
            logCheck("主窗口可见，已加载 \(LXDomainModule.name)")
            window.hide()
            guard !window.isVisible && window.model.state == .hidden else { fail("隐藏主窗口失败") }
            showWindow()
            guard window.isVisible && window.model.state == .visible else { fail("恢复主窗口失败") }
            window.close()
            try await Task.sleep(for: .milliseconds(300))
            guard !window.isVisible && NSApp.isRunning else { fail("关窗存活检查失败") }
            logCheck("主窗口已关闭，应用仍在运行")
            menu.performActionForItem(at: menu.index(of: reopen))
            try await Task.sleep(for: .milliseconds(300))
            guard window.isVisible else { fail("重开后主窗口不可见") }
            logCheck("通过菜单重开主窗口，窗口可见")
            requestTerminate()
        } catch {
            fail("生命周期自检中断，\(error)")
        }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard session != nil || listProbe, !shutdownComplete else { return .terminateNow }
        guard !terminating else { return .terminateLater }
        terminating = true
        Task {
            await shutdownSession()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        window.terminate()
        lifecycle.emitEvent("ApplicationWillTerminate")
        logCheck("应用即将退出")
    }
}

private struct Usage: Encodable {
    let cpuUserMs: Double?
    let cpuSysMs: Double?
    let wakeups: UInt64?

    init() {
        func milliseconds(_ time: timeval) -> Double {
            Double(time.tv_sec) * 1000 + Double(time.tv_usec) / 1000
        }
        var usage = rusage()
        let measured = getrusage(RUSAGE_SELF, &usage) == 0
        cpuUserMs = measured ? milliseconds(usage.ru_utime) : nil
        cpuSysMs = measured ? milliseconds(usage.ru_stime) : nil

        var power = task_power_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: power) / MemoryLayout<integer_t>.stride)
        let status = withUnsafeMutablePointer(to: &power) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_POWER_INFO), $0, &count)
            }
        }
        wakeups = status == KERN_SUCCESS ? power.task_interrupt_wakeups : nil
    }
}

private struct StartupMark: Encodable {
    let pid = getpid()
    // 绝对纳秒以十进制字符串传输，长时间开机也不丢精度。
    let processStartNs: String
    let interactiveNs: String
    var syncNs: String?
    var hiddenCompleteNs: String?
    var hiddenSampleNs: String?
    var before: Usage?
    var after: Usage?

    func emit() throws {
        var data = try JSONEncoder().encode(self)
        data.append(0x0A)
        try FileHandle.standardOutput.write(contentsOf: data)
    }
}

private extension AppDelegate {
    func measureList(_ options: ListOptions) async {
        do {
            let deadline = ContinuousClock.now + .seconds(10)
            while !window.isInteractive {
                guard ContinuousClock.now < deadline else { fail("列表窗口未能接受操作") }
                try await Task.sleep(for: .milliseconds(5))
            }
            let output = FileHandle.standardOutput
            var commands = FileHandle.standardInput.bytes.lines.makeAsyncIterator()
            var sampleMemory = false
            if ProcessInfo.processInfo.environment["LX_NATIVE_PROBE_CONTROL"] == "1" {
                try output.write(contentsOf: Data("准备就绪\n".utf8))
                let request = try await commands.next()
                sampleMemory = request == "sync-memory" && options.scenario == .open50k
                guard request == "sync" || sampleMemory else { fail("列表探针时钟握手失败") }
                try output.write(contentsOf: Data("\(DispatchTime.now().uptimeNanoseconds)\n".utf8))
            }
            if var data = try await window.runPlaylist(
                directory: options.directory, workspace: dataDirectory, scenario: options.scenario, round: options.round
            ) {
                data.append(0x0A)
                try output.write(contentsOf: data)
                // C04 在首行和刷新时间均已上报后采集驻留值。普通时延探针不等待。
                if sampleMemory {
                    guard try await commands.next() == "finish", window.isVisible else {
                        try await window.finishPlaylist()
                        fail("首开内存采样中断")
                    }
                }
                requestTerminate()
            }
        } catch {
            if terminating { return }
            do { try await window.finishPlaylist() }
            catch { fail("清理歌单样本失败，\(error)") }
            fail("列表探针中断，\(error)")
        }
    }

    func measureStartup() async {
        let controlled = ProcessInfo.processInfo.environment["LX_NATIVE_PROBE_CONTROL"] == "1"
        do {
            // 在启动回调返回、主事件循环可将关闭命令路由到此窗口后计时。
            let deadline = ContinuousClock.now + .seconds(10)
            while !window.isInteractive {
                guard ContinuousClock.now < deadline else { fail("主窗口未能接受操作") }
                try await Task.sleep(for: .milliseconds(5))
            }
            let interactive = DispatchTime.now().uptimeNanoseconds
            guard window.model.requiredResources.isEmpty else { fail("空窗口请求了音源或音频资源") }
            var mark = StartupMark(processStartNs: String(processStartNs), interactiveNs: String(interactive))
            try mark.emit()
            var commands = FileHandle.standardInput.bytes.lines.makeAsyncIterator()
            if controlled {
                guard try await commands.next() == "sync" else { fail("启动探针时钟握手失败") }
                mark.syncNs = String(DispatchTime.now().uptimeNanoseconds)
                try mark.emit()
            }
            if let hideSeconds {
                if controlled {
                    guard try await commands.next() == "hide" else { fail("启动探针未收到隐藏指令") }
                }
                window.hide()
                guard !window.isVisible else { fail("主窗口隐藏失败") }
                mark.hiddenCompleteNs = String(DispatchTime.now().uptimeNanoseconds)
                mark.before = Usage()
                try await Task.sleep(for: .seconds(hideSeconds), tolerance: .zero)
                mark.after = Usage()
                mark.hiddenSampleNs = String(DispatchTime.now().uptimeNanoseconds)
                guard !window.isVisible && window.model.state == .hidden else { fail("采样时主窗口未隐藏") }
                try mark.emit()
            }
            if controlled {
                guard try await commands.next() == "finish" else { fail("采集器提前离开") }
            }
            requestTerminate()
        } catch {
            fail("启动探针中断，\(error)")
        }
    }
}
