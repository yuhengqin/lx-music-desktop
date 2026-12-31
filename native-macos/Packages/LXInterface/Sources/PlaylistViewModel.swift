import Foundation
import LXDomain
import LXLibrary

struct PlaylistResult: Sendable {
    private enum Source: Sendable {
        case fixture(FixturePlaylistAdapter)
        case database(SQLitePlaylistQuery)
    }

    private let source: Source
    fileprivate var pages: [PlaylistPage]
    let loadMs: Double
    let queryMs: Double
    let originalCount: Int
    let keyword: String
    var totalCount: Int { pages[0].totalCount }
    var skippedCount: Int { database?.search?.skippedCount ?? 0 }
    var fixtureAdapter: FixturePlaylistAdapter? {
        if case .fixture(let adapter) = source { return adapter }
        return nil
    }
    fileprivate var database: SQLitePlaylistQuery? {
        if case .database(let query) = source { return query }
        return nil
    }
    var adapterKind: String { database == nil ? FixturePlaylistAdapter.kind : SQLitePlaylistAdapter.kind }
    var pageSize: Int { database == nil ? FixturePlaylistAdapter.pageSize : SQLitePlaylistAdapter.defaultPageSize }

    init(_ adapter: FixturePlaylistAdapter, keyword: String, fixtureLoadMs: Double) throws {
        let start = DispatchTime.now().uptimeNanoseconds
        let filtered = try adapter.filtering(keyword)
        pages = [try filtered.loadPage(listId: filtered.listId, expectedVersion: filtered.version, offset: 0)]
        queryMs = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
        source = .fixture(filtered)
        self.keyword = filtered.keyword
        originalCount = filtered.originalCount
        loadMs = fixtureLoadMs
    }

    init(_ adapter: SQLitePlaylistAdapter, keyword: String, previous: LibraryPlaylistSearch?) async throws {
        let start = DispatchTime.now().uptimeNanoseconds
        let (version, revision) = try await adapter.readContext()
        let loaded = DispatchTime.now().uptimeNanoseconds
        let word = keyword.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let search = word.isEmpty ? nil : try await adapter.search(word, version: version, reusing: previous)
        let query = SQLitePlaylistQuery(adapter: adapter, version: version, orderRevision: revision, search: search)
        let first = try await query.loadPage(offset: 0, cursor: nil)
        queryMs = Double(DispatchTime.now().uptimeNanoseconds - loaded) / 1e6
        loadMs = Double(loaded - start) / 1e6
        source = .database(query)
        pages = [first]
        self.keyword = word
        originalCount = search?.originalCount ?? first.totalCount
    }

    fileprivate func locate(_ anchor: PlaybackAnchor) async throws -> (PlaylistPositionStatus, PlaybackAnchor?, Int?) {
        switch source {
        case .fixture(let adapter): return try adapter.locate(anchor)
        case .database(let query): return try await query.locate(anchor)
        }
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
    private(set) var maxResidentRows = 0
    var pages: [PlaylistPage] { result?.pages ?? [] }
    private var pending: Task<PlaylistResult, any Error>?
    private var source: FixtureList?
    private let store: LibraryDatabaseStore?
    private var loadingPages: [(offset: Int, task: Task<Void, Never>)] = []
    private var pendingSelection: Task<Void, Never>?
    var isLoading: Bool { pending != nil }
    var onChange: (() -> Void)?
    var onPage: ((Range<Int>) -> Void)?

    init(store: LibraryDatabaseStore? = nil) { self.store = store }

    @discardableResult
    func request(_ list: FixtureList, from directory: URL, keyword: String) -> Task<Void, Never> {
        if let store {
            let previous = source == list ? result?.database?.search : nil
            return submit(list) {
                let adapter = SQLitePlaylistAdapter(store: store, listId: list.sqliteID)
                return try await PlaylistResult(adapter, keyword: keyword, previous: previous)
            }
        }
        let current = source == list ? result?.fixtureAdapter : nil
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
        for page in loadingPages { page.task.cancel() }
        loadingPages.removeAll()
        generation += 1
        failure = nil
        let ticket = generation
        let task = Task.detached(priority: .userInitiated, operation: operation)
        pending = task
        onChange?()
        return Task { [weak self] in
            let response = await task.result
            guard let self, ticket == generation else { return }
            do {
                let next = try response.get()
                // 定位可能挂起，期间用户仍可在旧表格选择另一首。
                while true {
                    if let pendingSelection {
                        await pendingSelection.value
                        guard ticket == generation else { return }
                        continue
                    }
                    guard let anchor = selection else {
                        selectedRow = nil
                        selectionStatus = nil
                        break
                    }
                    let position = try await next.locate(anchor)
                    guard ticket == generation else { return }
                    guard pendingSelection == nil, anchor == selection else { continue }
                    (selectionStatus, selection, selectedRow) = position
                    break
                }
                source = list
                result = next
                maxResidentRows = max(maxResidentRows, next.pages[0].rows.count)
            } catch {
                guard ticket == generation else { return }
                failure = error
            }
            pending = nil
            onChange?()
        }
    }

    func select(_ row: Int) {
        pendingSelection?.cancel()
        pendingSelection = nil
        selection = nil
        selectedRow = nil
        selectionStatus = nil
        guard let result, (0..<result.totalCount).contains(row) else { return }
        if let query = result.database {
            guard let revision = query.orderRevision else {
                selectionStatus = .needsRelocation
                return
            }
            if let page = pages.first(where: { $0.offset == row - row % result.pageSize }) {
                select(row, in: page, revision: revision)
                return
            }
            // 用户选择独立于视口。快速跳页和换词可以撤销渲染请求，只有下一次选择可撤销此定位。
            pendingSelection = Task { [weak self] in
                do {
                    let page = try await query.loadPage(offset: row, cursor: nil, limit: 1)
                    guard let self, !Task.isCancelled else { return }
                    pendingSelection = nil
                    select(row, in: page, revision: revision)
                } catch {
                    guard let self, !Task.isCancelled else { return }
                    pendingSelection = nil
                    if !isLoading {
                        failure = error
                        onChange?()
                    }
                }
            }
            return
        }
        do {
            selection = try result.fixtureAdapter?.anchor(at: row)
            selectedRow = selection == nil ? nil : row
            selectionStatus = selection == nil ? nil : .valid
        } catch {
            failure = error
            onChange?()
        }
    }

    private func select(_ row: Int, in page: PlaylistPage, revision: String) {
        let item = page.rows[row - page.offset]
        guard let id = item.trackID, let coordinate = item.coordinate else { return }
        selection = PlaybackAnchor(listId: page.listId, id: id, orderRevision: revision, coordinate: coordinate)
        selectedRow = row
        selectionStatus = .valid
    }

    private func cache(_ page: PlaylistPage) {
        if pages.count == 2 { result?.pages.removeFirst() }
        result?.pages.append(page)
        maxResidentRows = max(maxResidentRows, pages.reduce(0) { $0 + $1.rows.count })
    }

    // NSTableView 的同步回调只访问已到达的数据库页。跨页时合并同页请求，最多保留两页。
    func row(at index: Int) throws -> PlaylistPage.Row? {
        guard let result, (0..<result.totalCount).contains(index) else { return nil }
        let start = index - index % result.pageSize
        if let cached = pages.first(where: { $0.offset == start }) { return cached.rows[index - start] }
        let previous = pages.first { $0.cursor?.offset == start }?.cursor
        if let query = result.database {
            if !isLoading, failure == nil, !loadingPages.contains(where: { $0.offset == start }) {
                load(query, offset: start, cursor: previous)
            }
            return nil
        }
        guard let adapter = result.fixtureAdapter else { return nil }
        let page = try adapter.loadPage(listId: adapter.listId, expectedVersion: adapter.version,
                                        offset: start, cursor: previous)
        cache(page)
        return page.rows[index - start]
    }

    private func load(_ query: SQLitePlaylistQuery, offset: Int, cursor: PlaylistCursor?) {
        if loadingPages.count == 2 { loadingPages.removeFirst().task.cancel() }
        let ticket = generation
        let task = Task { [weak self] in
            let response: Result<PlaylistPage, any Error>
            do { response = .success(try await query.loadPage(offset: offset, cursor: cursor)) }
            catch { response = .failure(error) }
            guard let self, !Task.isCancelled, ticket == generation else { return }
            loadingPages.removeAll { $0.offset == offset }
            do {
                let page = try response.get()
                cache(page)
                let range = offset..<(offset + page.rows.count)
                onPage?(range)
            } catch {
                failure = error
                onChange?()
            }
        }
        loadingPages.append((offset, task))
    }

    func readyRow(at index: Int) async throws -> PlaylistPage.Row? {
        guard let result, (0..<result.totalCount).contains(index) else { return nil }
        let ticket = generation
        _ = try row(at: index)
        let offset = index - index % result.pageSize
        await loadingPages.first { $0.offset == offset }?.task.value
        await pendingSelection?.value
        guard ticket == generation else { throw CancellationError() }
        if let failure { throw failure }
        return pages.first { $0.offset == offset }?.rows[index - offset]
    }
}
