import AppKit
import LXDomain
import QuartzCore

private struct CheckFailure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

public enum ListScenario: String, Sendable {
    case open50k, pasteCold, search20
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
    let adapterKind = FixturePlaylistAdapter.kind
    let scenario: String
    let round: Int
    let loadedRows: Int
    let fixtureLoadMs: Double
    let opening: Observation
    let firstFrameNs: String?
    let firstFrame: Double?
    let frameReason: String?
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

extension MainWindowController {
    /// 省略场景时留在面板中供手动检查。只有显式的列表入口会创建面板和读取样本。
    public func runPlaylist(directory: URL, scenario: ListScenario?, round: Int) async throws -> Data? {
        let panel = installPlaylist(directory: directory)
        _ = panel.view
        try await panel.open(.empty)
        guard let scenario else { return nil }
        return try await panel.measure(scenario, round: round)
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
        guard let id = row.release.track.id, table.numberOfRows == value.adapter.totalCount else {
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

    func measure(_ scenario: ListScenario, round: Int) async throws -> Data {
        guard table.numberOfRows == 0, let window = view.window else { throw CheckFailure("初始歌单未清空或窗口不可用") }
        let start = DispatchTime.now().uptimeNanoseconds
        try await open(.fiftyThousand)
        let opening = try observation("firstRow", since: start)
        let opened = try checkResult()
        guard opening.firstID == "kw_0", opening.matches == 50000,
              try model.row(at: 0)?.name.contains("Acoustic") == true else { throw CheckFailure("五万首首屏有误") }
        let frame = try await RefreshObserver().firstRefresh(in: window)
        var warmup: Observation?
        var searches: [Observation] = []
        if scenario != .open50k {
            // 固定样本使用 Track 或星辰大海，按规范中的序号取真实标题前缀，保留实际输入。
            let targets = try (4567...(scenario == .search20 ? 4587 : 4567)).map { index in
                guard let row = try model.row(at: index), let id = row.release.track.id,
                      let word = row.name.components(separatedBy: " (").first, word.hasSuffix(" \(index)")
                else { throw CheckFailure("缺少第 \(index) 个搜索目标") }
                return (word, id.value)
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
        for index in [199, 200, 25000, 49999] {
            table.scrollRowToVisible(index)
            let row = try visibleRow(index)
            guard row.coordinate?.order == Int64(index) else { throw CheckFailure("跨页位置错误") }
        }
        guard let last = try model.row(at: 49999)?.release.track.id?.value, last == "wy_49999" else {
            throw CheckFailure("尾行标识错误")
        }
        table.scrollRowToVisible(0)
        table.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false)
        guard model.selection?.id.value == "wy_1" else { throw CheckFailure("未记录选中行") }
        for list in [FixtureList.fiftyThousand, .thousand, .tenThousand] {
            picker.selectItem(at: list.rawValue)
            request()
        }
        try await open(.fiftyThousand)
        guard try visibleRow(0).release.track.id?.value == "kw_0", table.numberOfRows == 50000,
              model.cancelled >= 3, model.selectionStatus == .valid, table.selectedRow == 1,
              model.selection?.id.value == "wy_1", rowCount.created < 50000, cellCount.created < 50000,
              rowCount.reused > 0, cellCount.reused > 0
        else { throw CheckFailure("换单取消、选中保持或视图复用校验失败") }
        let report = ListReport(
            scenario: scenario.rawValue, round: round, loadedRows: opening.matches, fixtureLoadMs: opened.fixtureLoadMs,
            opening: opening, firstFrameNs: frame.map(String.init), firstFrame: frame.map { Double($0 - start) / 1e6 },
            frameReason: frame == nil ? "窗口不可见或绘制后未收到有效显示刷新回调" : nil,
            warmup: warmup, searches: searches, lastID: last, cancelled: model.cancelled,
            selectionStatus: PlaylistPositionStatus.valid.rawValue, createdRows: rowCount.created,
            createdCells: cellCount.created, reusedRows: rowCount.reused, reusedCells: cellCount.reused
        )
        return try JSONEncoder().encode(report)
    }
}
