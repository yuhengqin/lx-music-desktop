import AppKit
import UniformTypeIdentifiers
import LXAudio
import LXPlayback

@MainActor
public final class PlayerPanel: NSViewController {
    let list: PlaylistViewController
    let session: PlayerSession
    private let options: PlayerOptions
    private let source = NSPopUpButton()
    private lazy var importButton = NSButton(title: "导入音源…", target: self, action: #selector(importScript))
    private let output = NSPopUpButton()
    private let position = NSSlider()
    private let toggle = NSButton()
    private let current = NSTextField(labelWithString: "")
    private let time = NSTextField(labelWithString: "")
    private let message = NSTextField(labelWithString: "")
    private var choices: [PlayerSourceChoice] = []
    private var routes: [AudioDeviceSelection] = []
    private var clock: Task<Void, Never>?
    private var sourceAction: Task<Void, Never>?
    private var action: Task<Void, Never>?
    weak var owner: MainWindowController?

    init(options: PlayerOptions, session: PlayerSession) {
        self.options = options
        self.session = session
        list = PlaylistViewController(directory: options.playlistDirectory)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    public override func loadView() {
        view = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 500))
        addChild(list)
        let library = list.view
        list.picker.selectItem(at: FixtureList.fiftyThousand.rawValue)
        list.table.target = self
        list.table.action = #selector(click)
        source.addItem(withTitle: "本地合成音频")
        source.setAccessibilityLabel("音源")
        source.target = self
        source.action = #selector(changeSource)
        output.setAccessibilityLabel("输出设备")
        output.target = self
        output.action = #selector(changeOutput)
        output.addItem(withTitle: options.probe && options.outputUID == nil ? "离线验证" : "系统默认输出")
        NotificationCenter.default.addObserver(self, selector: #selector(refreshDevices),
            name: NSPopUpButton.willPopUpNotification, object: output)
        position.isContinuous = false
        position.target = self
        position.action = #selector(seek)
        position.setAccessibilityLabel("播放位置")
        toggle.title = "播放"
        toggle.bezelStyle = .rounded
        toggle.target = self
        toggle.action = #selector(playOrPause)
        for label in [current, message] {
            label.lineBreakMode = .byTruncatingTail
            label.maximumNumberOfLines = 1
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        time.font = .monospacedDigitSystemFont(ofSize: 12, weight: .regular)
        time.textColor = .secondaryLabelColor
        message.textColor = .systemRed
        message.setAccessibilityLabel("播放提示")
        func button(_ title: String, _ action: Selector) -> NSButton {
            NSButton(title: title, target: self, action: action)
        }
        let top = NSStackView(views: [source, importButton,
                                      NSView(), output, button("隐藏窗口", #selector(hide))])
        let status = NSStackView(views: [current, message, time])
        let controls = NSStackView(views: [button("上一首", #selector(previous)), toggle,
                                          button("下一首", #selector(next)), button("停止", #selector(stop)), position])
        for bar in [top, status, controls] {
            bar.orientation = .horizontal
            bar.alignment = .centerY
            bar.spacing = 10
            bar.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(bar)
            NSLayoutConstraint.activate([
                bar.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
                bar.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),
            ])
        }
        library.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(library)
        NSLayoutConstraint.activate([
            source.widthAnchor.constraint(equalToConstant: 180),
            output.widthAnchor.constraint(equalToConstant: 195),
            top.topAnchor.constraint(equalTo: view.topAnchor, constant: 12),
            library.topAnchor.constraint(equalTo: top.bottomAnchor),
            library.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            library.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            status.topAnchor.constraint(equalTo: library.bottomAnchor, constant: 10),
            controls.topAnchor.constraint(equalTo: status.bottomAnchor, constant: 6),
            controls.bottomAnchor.constraint(equalTo: view.bottomAnchor, constant: -12),
        ])
        render()
        message.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
        if !options.probe {
            list.request()
            performSource { try await self.refreshSources() }
        }
    }

    private func show(_ text: String) {
        message.stringValue = text
        message.toolTip = text
    }

    private func render() {
        let state = session.snapshot
        let label = switch state.state {
        case .idle: "点选歌曲播放"
        case .playing: "播放中"
        case .paused: "已暂停"
        case .failed: "播放失败"
        case .loading: "准备中"
        }
        current.stringValue = state.title.isEmpty ? label : label + " · " + state.title
        current.toolTip = current.stringValue
        if let error = state.error { show(error) }
        toggle.title = state.state == .playing ? "暂停" : state.state == .paused ? "继续" : "播放"
        toggle.isEnabled = state.state != .loading
        position.isEnabled = state.duration > 0 && [.playing, .paused].contains(state.state)
        if !position.isHighlighted {
            position.maxValue = max(1, state.duration)
            position.doubleValue = state.position
        }
        func stamp(_ seconds: Double) -> String {
            String(format: "%02d:%02d", Int(seconds) / 60, Int(seconds) % 60)
        }
        time.stringValue = stamp(state.position) + " / " + stamp(state.duration)
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        guard action == nil, !options.probe else { return }
        show("")
        output.isEnabled = false
        action = Task {
            defer {
                output.isEnabled = true
                action = nil
                render()
                runClock()
            }
            do { try await operation() }
            catch let error as AudioDeviceError { show(error.localizedDescription) }
            catch is CancellationError { return }
            catch { show("操作失败，请检查音源、样本或设备（\(error)）") }
        }
    }

    private func performSource(_ operation: @escaping @MainActor () async throws -> Void) {
        guard sourceAction == nil, !options.probe else { return }
        show("")
        source.isEnabled = false
        importButton.isEnabled = false
        sourceAction = Task {
            defer {
                source.isEnabled = true
                importButton.isEnabled = true
                sourceAction = nil
                render()
            }
            do { try await operation() }
            catch is CancellationError { return }
            catch { show("音源操作失败，请检查脚本或重试（\(error)）") }
        }
    }

    private func runClock() {
        guard clock == nil, [.loading, .playing].contains(session.snapshot.state) else { return }
        clock = Task {
            defer { clock = nil }
            while !Task.isCancelled && [.loading, .playing].contains(session.snapshot.state) {
                do {
                    try await session.advance()
                    _ = session.drainEvents()
                    if !session.snapshot.hidden { render() }
                    try await Task.sleep(for: .milliseconds(150))
                } catch is CancellationError { return }
                catch { render(); return }
            }
        }
    }

    func visibility(_ hidden: Bool) {
        session.setHidden(hidden)
        if !hidden { render() }
    }

    public func finish() async {
        sourceAction?.cancel()
        action?.cancel()
        clock?.cancel()
        await sourceAction?.value
        await action?.value
        await clock?.value
    }

    func refreshSources() async throws {
        choices = try await session.sources()
        source.removeAllItems()
        source.addItem(withTitle: "本地合成音频")
        for choice in choices {
            source.menu?.addItem(withTitle: choice.name, action: nil, keyEquivalent: "")
        }
        source.selectItem(at: (choices.firstIndex { $0.id == session.selectedSource?.id } ?? -1) + 1)
    }

    @objc private func importScript() {
        guard sourceAction == nil, let window = view.window else { return }
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [.javaScript]
        picker.beginSheetModal(for: window) { [weak self] result in
            guard let self, result == .OK, let url = picker.url else { return }
            self.performSource {
                _ = try await self.session.importSource(url)
                try await self.refreshSources()
                self.show("已导入，请从音源菜单选择")
            }
        }
    }

    @objc private func changeSource() {
        let index = source.indexOfSelectedItem - 1
        let id = choices.indices.contains(index) ? choices[index].id : nil
        performSource {
            do { try await self.session.selectSource(id) }
            catch { self.source.selectItem(at: 0); throw error }
        }
    }

    @objc private func refreshDevices() {
        guard !options.probe else { return }
        do {
            let devices = try CoreAudioBackend.outputDevices()
            routes = [.systemDefault] + devices.map { .device(uid: $0.uid) }
            output.removeAllItems()
            output.addItem(withTitle: "系统默认输出")
            for device in devices {
                output.menu?.addItem(withTitle: device.name, action: nil, keyEquivalent: "")
            }
            let selected = devices.firstIndex { "uid:" + $0.uid == session.outputDevice }
            output.selectItem(at: session.outputDevice == "default" ? 0 : selected.map { $0 + 1 } ?? -1)
        } catch { show(error.localizedDescription) }
    }

    @objc private func changeOutput() {
        let index = output.indexOfSelectedItem
        guard routes.indices.contains(index) else { return }
        let target = routes[index]
        perform { try await self.session.selectOutput(target) }
    }

    func play(row: Int) throws {
        guard let adapter = list.model.result?.fixtureAdapter, !list.model.isLoading else { return }
        try session.play(adapter.playerQueue(localOnly: session.selectedSource == nil), at: row)
        render()
    }

    @objc private func click() {
        let row = list.table.clickedRow
        guard row >= 0 else { return }
        perform { try self.play(row: row) }
    }

    @objc private func playOrPause() {
        perform {
            switch self.session.snapshot.state {
            case .playing: try await self.session.setPaused(true)
            case .paused: try await self.session.setPaused(false)
            default: try self.play(row: max(0, self.list.table.selectedRow))
            }
        }
    }

    @objc private func stop() { perform { self.session.stop() } }
    @objc private func previous() { perform { try self.session.skip(-1) } }
    @objc private func next() { perform { try self.session.skip(1) } }
    @objc private func hide() { owner?.hide() }
    @objc private func seek() {
        let value = min(position.doubleValue, position.maxValue - 0.01)
        perform { try await self.session.seek(to: value) }
    }
}
