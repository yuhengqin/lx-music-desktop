import Foundation
import LXDomain

struct PlaylistResult: Sendable {
    let adapter: FixturePlaylistAdapter
    fileprivate var pages: [PlaylistPage]
    let fixtureLoadMs: Double
    let queryMs: Double

    init(_ adapter: FixturePlaylistAdapter, keyword: String, fixtureLoadMs: Double) throws {
        let start = DispatchTime.now().uptimeNanoseconds
        let filtered = try adapter.filtering(keyword)
        pages = [try filtered.loadPage(listId: filtered.listId, expectedVersion: filtered.version, offset: 0)]
        queryMs = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
        self.adapter = filtered
        self.fixtureLoadMs = fixtureLoadMs
    }
}

struct ReuseCount {
    private(set) var created = 0
    private(set) var reused = 0

    mutating func record(reusing: Bool) {
        if reusing { reused += 1 }
        else { created += 1 }
    }
}

/// 所有可见状态在主线程按代次一次提交。即使旧任务忽略取消，也不能回写结果或错误。
@MainActor
final class PlaylistViewModel {
    private(set) var generation = 0
    private(set) var cancelled = 0
    private(set) var result: PlaylistResult?
    private(set) var selection: PlaybackAnchor?
    private(set) var selectedRow: Int?
    private(set) var selectionStatus: PlaylistPositionStatus?
    private(set) var failure: (any Error)?
    var pages: [PlaylistPage] { result?.pages ?? [] }
    private var pending: Task<PlaylistResult, any Error>?
    private var source: FixtureList?
    var isLoading: Bool { pending != nil }
    var onChange: (() -> Void)?

    @discardableResult
    func request(_ list: FixtureList, from directory: URL, keyword: String) -> Task<Void, Never> {
        let current = source == list ? result?.adapter : nil
        return submit(list) {
            try Task.checkCancellation()
            let start = DispatchTime.now().uptimeNanoseconds
            let adapter = try current ?? list.read(from: directory)
            let loaded = DispatchTime.now().uptimeNanoseconds
            return try PlaylistResult(
                adapter, keyword: keyword, fixtureLoadMs: current == nil ? Double(loaded - start) / 1e6 : 0
            )
        }
    }

    @discardableResult
    func submit(
        _ list: FixtureList, operation: @escaping @Sendable () async throws -> PlaylistResult
    ) -> Task<Void, Never> {
        if let pending {
            pending.cancel()
            cancelled += 1
        }
        generation += 1
        failure = nil
        let ticket = generation
        let task = Task.detached(priority: .userInitiated, operation: operation)
        pending = task
        onChange?()
        return Task { [weak self] in
            let response = await task.result
            guard let self, ticket == generation else { return }
            pending = nil
            do {
                let next = try response.get()
                let position = try selection.map(next.adapter.locate)
                selectionStatus = position?.status
                selection = position?.anchor
                selectedRow = position?.row
                source = list
                result = next
            } catch {
                failure = error
            }
            onChange?()
        }
    }

    func select(_ row: Int) {
        do { selection = try result?.adapter.anchor(at: row) }
        catch {
            failure = error
            selection = nil
            selectedRow = nil
            selectionStatus = nil
            onChange?()
            return
        }
        selectedRow = selection == nil ? nil : row
        selectionStatus = selection == nil ? nil : .valid
    }

    private func page(_ adapter: FixturePlaylistAdapter, offset: Int) throws -> PlaylistPage {
        let previous = pages.first { $0.cursor?.offset == offset }
        return try adapter.loadPage(
            listId: adapter.listId, expectedVersion: adapter.version, offset: offset, cursor: previous?.cursor
        )
    }

    // 同时保留跨页视口的两页，远距离跳转直接按偏移读取。
    func row(at index: Int) throws -> PlaylistPage.Row? {
        guard let adapter = result?.adapter, (0..<adapter.totalCount).contains(index) else { return nil }
        let start = index - index % FixturePlaylistAdapter.pageSize
        if let cached = pages.first(where: { $0.offset == start }) {
            return cached.rows[index - start]
        }
        let loaded = try page(adapter, offset: start)
        if pages.count == 2 { result?.pages.removeFirst() }
        result?.pages.append(loaded)
        return loaded.rows[index - start]
    }
}
