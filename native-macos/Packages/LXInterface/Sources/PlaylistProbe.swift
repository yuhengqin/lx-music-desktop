import AppKit
import LXDomain
import QuartzCore

private struct CheckFailure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

public enum ListScenario: String, Sendable {
    case open50k, pasteCold, search20, scroll60, scroll120

    var scrollHz: Double? {
        switch self {
        case .scroll60: 60
        case .scroll120: 120
        default: nil
        }
    }
}

private struct Observation: Encodable {
    let point: String
    let keyword: String
    let startNs: String
    let firstRowNs: String
    let firstRow: Double
    let queryMs: Double
    let matches: Int
    let firstID: String
}

private struct ListReport: Encodable {
    let pid = getpid()
    let adapterKind: String
    let databaseOpenMs: Double
    let firstPageRows: Int
    let firstOrder: Int64
    let lastOrder: Int64
    let maxResidentRows: Int
    let scenario: String
    let round: Int
    let loadedRows: Int
    let metadataMs: Double
    let paged: Bool
    let opening: Observation
    let firstFrameNs: String?
    let firstFrame: Double?
    let frameReason: String?
    let scroll: ScrollReport?
    let warmup: Observation?
    let searches: [Observation]
    let lastID: String
    let cancelled: Int
    let selectionStatus: String
    let createdRows: Int
    let createdCells: Int
    let reusedRows: Int
    let reusedCells: Int
}

// 仅取窗口提交绘制后的真实显示刷新回调，未回调时不用定时器模拟帧。
@MainActor
private final class RefreshObserver: NSObject {
    private var submitted = 0.0
    private var observed: UInt64?

    func firstRefresh(in window: NSWindow) async throws -> UInt64? {
        window.displayIfNeeded()
        CATransaction.flush()
        submitted = CACurrentMediaTime()
        let link = window.displayLink(target: self, selector: #selector(refresh(_:)))
        link.add(to: .main, forMode: .common)
        defer { link.invalidate() }
        let end = ContinuousClock.now + .seconds(1)
        while observed == nil && ContinuousClock.now < end {
            try await Task.sleep(for: .milliseconds(5))
        }
        return window.occlusionState.contains(.visible) ? observed : nil
    }

    @objc private func refresh(_ link: CADisplayLink) {
        if observed == nil, link.timestamp >= submitted {
            observed = DispatchTime.now().uptimeNanoseconds
        }
    }
}

private struct ScrollReport: Encodable {
    var reason: String?
    var hz = 0.0
    var height = 0.0
    var max = 0.0
    var finalY = 0.0
    var intervals = [Double]()
}

// 与 Electron 的 rAF 共用 20 秒三角形轨迹。刷新率来自当前屏幕，定时器只负责超时退出。
@MainActor
private final class ScrollObserver: NSObject {
    private let window: NSWindow
    private let scroll: NSScrollView
    private let screen: NSScreen
    private var start: Double?
    private var previous: Double?
    private var done = false
    private var report: ScrollReport

    static func frequency(_ screen: NSScreen) -> Double? {
        guard screen.minimumRefreshInterval == screen.maximumRefreshInterval,
              let id = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32,
              let rate = CGDisplayCopyDisplayMode(id)?.refreshRate, rate > 0 else { return nil }
        return rate
    }

    init(window: NSWindow, scroll: NSScrollView, screen: NSScreen, hz: Double) {
        self.window = window
        self.scroll = scroll
        self.screen = screen
        report = ScrollReport(hz: hz, height: scroll.contentView.bounds.height)
    }

    func run() async throws -> ScrollReport {
        guard report.height > 0, let document = scroll.documentView, document.isFlipped,
              document.frame.height >= 21 * report.height else { throw CheckFailure("滚动范围不足") }
        let link = window.displayLink(target: self, selector: #selector(tick(_:)))
        link.add(to: .main, forMode: .common)
        defer { link.invalidate() }
        let deadline = ContinuousClock.now + .seconds(24)
        while !done, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        if !done || Self.frequency(screen) != report.hz {
            return ScrollReport(reason: "显示刷新超时或刷新率变化")
        }
        guard report.reason != nil || (report.max >= report.height * 19.5 && report.finalY == 0)
        else { throw CheckFailure("滚动轨迹未覆盖目标距离或未回到顶部") }
        return report
    }

    @objc private func tick(_ link: CADisplayLink) {
        guard !done else { return }
        guard window.screen == screen, window.occlusionState.contains(.visible),
              scroll.contentView.bounds.height == report.height else {
            report.reason = "滚动期间屏幕、窗口可见性或视口变化"
            done = true
            return
        }
        let now = link.timestamp
        if let previous { report.intervals.append((now - previous) * 1000) }
        previous = now
        let origin = start ?? now
        start = origin
        let t = min(now - origin, 20)
        let y = min(t, 20 - t) * 2 * report.height
        scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
        scroll.reflectScrolledClipView(scroll.contentView)
        report.finalY = scroll.contentView.bounds.origin.y
        report.max = max(report.max, report.finalY)
        done = t >= 20
    }
}

extension MainWindowController {
    /// 省略场景时留在面板中供手动检查。只有显式的列表入口会创建面板和读取样本。
    public func runPlaylist(directory: URL, workspace: URL, scenario: ListScenario?, round: Int) async throws -> Data? {
        let start = DispatchTime.now().uptimeNanoseconds
        let task = try beginPlaylist(directory: directory, workspace: workspace)
        let sample = try await task.value
        guard !task.isCancelled else { throw CancellationError() }
        let databaseOpenMs = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
        let panel = installPlaylist(directory: directory, store: sample.store)
        _ = panel.view
        try await panel.open(.empty)
        guard let scenario else { return nil }
        return try await panel.measure(scenario, round: round, databaseOpenMs: databaseOpenMs)
    }
}

private extension PlaylistViewController {
    func checkResult() throws -> PlaylistResult {
        if let error = model.failure ?? displayError { throw error }
        guard let value = model.result, !model.isLoading else { throw CheckFailure("列表请求未完成") }
        return value
    }

    func open(_ source: FixtureList) async throws {
        picker.selectItem(at: source.rawValue)
        search.stringValue = ""
        await request().value
        _ = try checkResult()
    }

    func visibleRow(_ index: Int) throws -> PlaylistPage.Row {
        view.layoutSubtreeIfNeeded()
        table.layoutSubtreeIfNeeded()
        guard let row = try model.row(at: index), table.rows(in: table.visibleRect).contains(index),
              let field = table.view(atColumn: 1, row: index, makeIfNecessary: true) as? NSTextField,
              field.stringValue == row.name, !field.visibleRect.isEmpty
        else { throw CheckFailure("第 \(index + 1) 行的可见标题校验失败") }
        return row
    }

    func observation(_ point: String, since start: UInt64) throws -> Observation {
        let value = try checkResult()
        let row = try visibleRow(0)
        let ready = DispatchTime.now().uptimeNanoseconds
        guard let id = row.trackID, table.numberOfRows == value.totalCount else {
            throw CheckFailure("首行标识或总数有误")
        }
        return Observation(
            point: point, keyword: search.stringValue, startNs: String(start), firstRowNs: String(ready),
            firstRow: Double(ready - start) / 1e6, queryMs: value.queryMs, matches: table.numberOfRows, firstID: id.value
        )
    }

    func input(_ word: String, point: String, expected: String) async throws -> Observation {
        guard let editor = search.currentEditor() as? NSTextView else { throw CheckFailure("搜索框未进入编辑状态") }
        let generation = model.generation
        // 将完整的粘贴文本一次送入原生编辑器，不读取或覆盖系统剪贴板。
        let start = DispatchTime.now().uptimeNanoseconds
        editor.insertText(word, replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
        guard model.generation > generation, let searchUpdate else { throw CheckFailure("输入未触发查询") }
        await searchUpdate.value
        let reading = try observation(point, since: start)
        guard reading.keyword == word, reading.firstID == expected, try model.row(at: 0)?.name.hasPrefix(word + " (") == true
        else { throw CheckFailure("搜索首行与输入不符，\(word)") }
        return reading
    }

    func measure(_ scenario: ListScenario, round: Int, databaseOpenMs: Double) async throws -> Data {
        guard table.numberOfRows == 0, let window = view.window else { throw CheckFailure("初始歌单未清空或窗口不可用") }
        if let hz = scenario.scrollHz, let screen = NSScreen.screens.first(where: {
            ScrollObserver.frequency($0).map { abs($0 - hz) < 1 } ?? false
        }), window.screen != screen {
            let rect = screen.visibleFrame
            window.setFrameOrigin(NSPoint(x: rect.midX - window.frame.width / 2, y: rect.midY - window.frame.height / 2))
            window.orderFront(nil)
        }
        // 复现从已显示的空单点击另一张歌单。此时尚未请求五万首的版本、排序或任何一行。
        _ = try await RefreshObserver().firstRefresh(in: window)
        let start = DispatchTime.now().uptimeNanoseconds
        try await open(.fiftyThousand)
        let opening = try observation("firstRow", since: start)
        let adapterKind = try checkResult().adapterKind
        let metadataMs = try checkResult().loadMs
        guard adapterKind == SQLitePlaylistAdapter.kind,
              let firstPageRows = model.pages.first?.rows.count, firstPageRows == SQLitePlaylistAdapter.defaultPageSize,
              let firstOrder = model.pages.first?.rows.first?.coordinate?.order, firstOrder == 1024,
              model.pages.first?.cursor?.offset == firstPageRows,
              opening.firstID == "kw_0", opening.matches == 50000,
              try model.row(at: 0)?.name.contains("Acoustic") == true else { throw CheckFailure("五万首首屏有误") }
        let frame = try await RefreshObserver().firstRefresh(in: window)
        var warmup: Observation?
        var searches: [Observation] = []
        var scroll: ScrollReport?
        if let target = scenario.scrollHz {
            if let screen = window.screen, let hz = ScrollObserver.frequency(screen), abs(hz - target) < 1,
               let viewport = table.enclosingScrollView, frame != nil {
                scroll = try await ScrollObserver(window: window, scroll: viewport, screen: screen, hz: hz).run()
                if scroll?.reason == nil {
                    _ = try await model.readyRow(at: 0)
                    _ = try visibleRow(0)
                }
            } else {
                scroll = ScrollReport(reason: "没有可用的固定 \(Int(target)) Hz 屏幕或可见窗口")
            }
        } else if scenario != .open50k {
            // 读取实际标题。正式脚本另行核验词表与首行，直接传入旧版原始 JSON 时仅作诊断。
            var targets = [(String, String)]()
            for index in 4567...(scenario == .search20 ? 4587 : 4567) {
                guard let row = try await model.readyRow(at: index), let id = row.trackID,
                      let word = row.name.components(separatedBy: " (").first, word.hasSuffix(" \(index)")
                else { throw CheckFailure("缺少第 \(index) 个搜索目标") }
                targets.append((word, id.value))
            }
            guard window.makeFirstResponder(search) else { throw CheckFailure("搜索框无法接收输入") }
            if scenario == .search20 { try await Task.sleep(for: .milliseconds(180)) }
            for (index, target) in targets.enumerated() {
                let point = index == 0 ? "firstRow" : "firstRow/\(index)"
                let value = try await input(target.0, point: point, expected: target.1)
                if scenario == .search20 && index == 0 { warmup = value }
                else { searches.append(value) }
            }
            window.makeFirstResponder(table)
            try await open(.fiftyThousand)
        }

        // 正确性检查放在计时后。跨过页边界、跳至尾页并返回，再快速换单。
        for index in [99, 100, 199, 200, 25000, 49999] {
            table.scrollRowToVisible(index)
            _ = try await model.readyRow(at: index)
            let row = try visibleRow(index)
            guard row.coordinate?.order == Int64(index + 1) * 1024 else { throw CheckFailure("跨页位置错误") }
        }
        guard let tail = try model.row(at: 49999), let last = tail.trackID?.value, last == "wy_49999",
              let lastOrder = tail.coordinate?.order else {
            throw CheckFailure("尾行标识错误")
        }
        table.scrollRowToVisible(0)
        _ = try await model.readyRow(at: 1)
        table.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false)
        guard model.selection?.id.value == "wy_1" else { throw CheckFailure("未记录选中行") }
        for list in [FixtureList.fiftyThousand, .thousand, .tenThousand] {
            picker.selectItem(at: list.rawValue)
            request()
        }
        try await open(.fiftyThousand)
        guard try visibleRow(0).trackID?.value == "kw_0", table.numberOfRows == 50000,
              model.cancelled >= 3, model.selectionStatus == .valid, table.selectedRow == 1,
              model.selection?.id.value == "wy_1", rowCount.created < 50000, cellCount.created < 50000,
              rowCount.reused > 0, cellCount.reused > 0
        else { throw CheckFailure("换单取消、选中保持或视图复用校验失败") }
        let report = ListReport(
            adapterKind: adapterKind, databaseOpenMs: databaseOpenMs, firstPageRows: firstPageRows,
            firstOrder: firstOrder, lastOrder: lastOrder, maxResidentRows: model.maxResidentRows,
            scenario: scenario.rawValue, round: round, loadedRows: opening.matches, metadataMs: metadataMs,
            paged: firstPageRows < opening.matches, opening: opening, firstFrameNs: frame.map(String.init),
            firstFrame: frame.map { Double($0 - start) / 1e6 },
            frameReason: frame == nil ? "窗口不可见或绘制后未收到有效显示刷新回调" : nil,
            scroll: scroll, warmup: warmup, searches: searches, lastID: last, cancelled: model.cancelled,
            selectionStatus: PlaylistPositionStatus.valid.rawValue, createdRows: rowCount.created,
            createdCells: cellCount.created, reusedRows: rowCount.reused, reusedCells: cellCount.reused
        )
        return try JSONEncoder().encode(report)
    }
}
