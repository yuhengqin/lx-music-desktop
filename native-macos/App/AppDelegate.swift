import AppKit
import LXDomain
import OSLog

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private lazy var window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 800, height: 500),
        styleMask: [.titled, .closable, .miniaturizable, .resizable],
        backing: .buffered, defer: false
    )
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
        NSApp.mainMenu = mainMenu

        window.title = "LX Music 原生验证版"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.center()
        presentWindow()
        if selfCheck {
            Task { await checkLifecycle() }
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
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        if window.isVisible { lifecycle.emitEvent("WindowVisible") }
    }

    func windowWillClose(_ notification: Notification) {
        lifecycle.emitEvent("WindowWillClose")
    }

    private func checkLifecycle() async {
        do {
            try await Task.sleep(for: .milliseconds(300))
            guard window.isVisible else { fail("主窗口未显示") }
            logCheck("主窗口可见，已加载 \(LXDomainModule.name)")
            window.performClose(nil)
            try await Task.sleep(for: .milliseconds(300))
            guard !window.isVisible && NSApp.isRunning else { fail("关窗存活检查失败") }
            logCheck("主窗口已关闭，应用仍在运行")
            menu.performActionForItem(at: menu.index(of: reopen))
            try await Task.sleep(for: .milliseconds(300))
            guard window.isVisible else { fail("重开后主窗口不可见") }
            logCheck("通过菜单重开主窗口，窗口可见")
            NSApp.terminate(nil)
        } catch {
            fail("生命周期自检中断，\(error)")
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        lifecycle.emitEvent("ApplicationWillTerminate")
        logCheck("应用即将退出")
    }
}
