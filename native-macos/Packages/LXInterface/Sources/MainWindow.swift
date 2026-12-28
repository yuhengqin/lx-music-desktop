import AppKit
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
    private let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 800, height: 500),
        styleMask: [.titled, .closable, .miniaturizable, .resizable],
        backing: .buffered, defer: false
    )
    public private(set) var model = MainWindowModel()
    private weak var panel: PlayerPanel?
    public var onClose: (() -> Void)?
    public var isVisible: Bool { window.isVisible }
    public var isInteractive: Bool {
        // 命令行或合盖启动时 macOS 未必授予前台激活焦点，因此不强求 isKeyWindow/isActive。
        NSApp.isRunning && window.isVisible && !window.isMiniaturized && window.contentView != nil
    }

    public override init() {
        super.init()
        window.title = "LX Music 原生验证版"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.center()
    }

    public func show() {
        guard model.state != .terminated else { return }
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        if window.isVisible { model.show(); panel?.visibility(false) }
    }

    public func hide() {
        window.orderOut(nil)
        if !window.isVisible { model.hide(); panel?.visibility(true) }
    }

    public func close() {
        window.performClose(nil)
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
        window.contentViewController = controller
        window.contentMinSize = NSSize(width: 700, height: 360)
        return controller
    }

    public func terminate() {
        model.terminate()
    }
}

extension MainWindowController {
    func installPlaylist(directory: URL) -> PlaylistViewController {
        let controller = PlaylistViewController(directory: directory)
        window.contentViewController = controller
        window.contentMinSize = NSSize(width: 660, height: 320)
        return controller
    }
}
