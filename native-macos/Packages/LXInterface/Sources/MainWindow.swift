import AppKit
import LXDomain
import LXLibrary
import LXPlayback

public struct MainWindowModel: Sendable {
    public enum State: Sendable { case initial, visible, hidden, terminated }
    public enum Resource: Sendable { case sourceHost, audio }

    public private(set) var state: State = .initial
    public let requiredResources: Set<Resource> = []

    public init() {}

    public mutating func show() {
        if state != .terminated { state = .visible }
    }

    public mutating func hide() {
        if state == .visible { state = .hidden }
    }

    public mutating func terminate() {
        state = .terminated
    }
}

@MainActor
public final class MainWindowController: NSObject, NSWindowDelegate {
    private var currentWindow: NSWindow?
    private var window: NSWindow {
        if let currentWindow { return currentWindow }
        let created = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 800, height: 500),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false
        )
        created.title = "LX Music 原生验证版"
        created.delegate = self
        created.isReleasedWhenClosed = false
        created.isRestorable = false
        created.center()
        currentWindow = created
        if let panel { attach(panel, to: created) }
        return created
    }

    public private(set) var model = MainWindowModel()
    private weak var panel: PlayerPanel?
    private var playlistStartup: Task<SQLitePlaylistSample, any Error>?
    public var onClose: (() -> Void)?
    public var isVisible: Bool { currentWindow?.isVisible == true }
    public var isInteractive: Bool {
        // 命令行或合盖启动时 macOS 未必授予前台激活焦点，因此不强求 isKeyWindow/isActive。
        guard let window = currentWindow else { return false }
        return NSApp.isRunning && window.isVisible && !window.isMiniaturized && window.contentView != nil
    }

    public override init() {
        super.init()
        _ = window
    }

    // 单独释放隐藏窗口，保留正在使用的播放器面板、歌单和会话。
    func releaseHiddenWindow() {
        guard model.state == .hidden, !isVisible, panel != nil else { return }
        currentWindow?.contentViewController = nil
        currentWindow?.close()
        currentWindow = nil
    }

    public func show() {
        guard model.state != .terminated else { return }
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        if window.isVisible { model.show(); panel?.visibility(false) }
    }

    public func hide() {
        guard let window = currentWindow else { return }
        window.orderOut(nil)
        if !window.isVisible { model.hide(); panel?.visibility(true) }
    }

    public func close() {
        currentWindow?.performClose(nil)
    }

    public func windowWillClose(_ notification: Notification) {
        model.hide()
        panel?.visibility(true)
        onClose?()
    }

    public func installPlayer(options: PlayerOptions, session: PlayerSession) -> PlayerPanel {
        let controller = PlayerPanel(options: options, session: session)
        controller.owner = self
        panel = controller
        attach(controller, to: window)
        return controller
    }

    private func attach(_ controller: PlayerPanel, to window: NSWindow) {
        window.contentViewController = controller
        window.contentMinSize = NSSize(width: 700, height: 360)
    }

    public func terminate() {
        model.terminate()
    }
}

extension MainWindowController {
    func beginPlaylist(directory: URL, workspace: URL) throws -> Task<SQLitePlaylistSample, any Error> {
        guard playlistStartup == nil else { throw ContractError.invalidField("歌单窗口已启动") }
        let task = Task { try await SQLitePlaylistSample.open(from: directory, workspace: workspace) }
        playlistStartup = task
        return task
    }

    public func finishPlaylist() async throws {
        guard let task = playlistStartup else { return }
        playlistStartup = nil
        task.cancel()
        // 退出可能发生在导入期间。失败路径由 open 清理，已开库的路径由窗口负责。
        if case .success(let sample) = await task.result { try await sample.close() }
    }

    func installPlaylist(directory: URL, store: LibraryDatabaseStore) -> PlaylistViewController {
        let controller = PlaylistViewController(directory: directory, store: store)
        window.contentViewController = controller
        window.contentMinSize = NSSize(width: 660, height: 320)
        return controller
    }
}
