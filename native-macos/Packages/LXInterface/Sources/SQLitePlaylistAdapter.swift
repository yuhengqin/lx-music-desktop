import Foundation
import LXDomain
import LXLibrary

/// 连接 D02 真实 SQLite 曲库与界面分页契约，仅按需读取当前窗口与定位结果。
public struct SQLitePlaylistAdapter: Sendable {
    public static let kind = "sqliteLibraryAdapter"
    public static let defaultPageSize = 100

    private let store: LibraryDatabaseStore
    public let listId: String

    public init(store: LibraryDatabaseStore, listId: String) {
        self.store = store
        self.listId = listId
    }

    public func playlistVersion() async throws -> String {
        try await store.playlistVersion(listId: listId)
    }

    public func orderRevision() async throws -> String {
        try await store.orderRevision(listId: listId)
    }

    public func totalCount() async throws -> Int {
        try await store.totalCount(listId: listId)
    }

    public func loadPage(
        expectedVersion: String? = nil,
        offset: Int = 0,
        limit: Int = defaultPageSize,
        cursor: PlaylistCursor? = nil
    ) async throws -> PlaylistPage {
        do {
            return try await store.loadPage(
                listId: listId,
                expectedVersion: expectedVersion,
                offset: offset,
                limit: limit,
                cursor: cursor
            )
        } catch LibraryError.staleVersion {
            throw PageError.staleVersion
        } catch LibraryError.invalidCursor {
            throw PageError.invalidCursor
        }
    }

    public func locateTrack(
        trackId: String,
        expectedVersion: String? = nil
    ) async throws -> LibraryTrackPosition? {
        do {
            return try await store.locateTrack(
                listId: listId,
                trackId: trackId,
                expectedVersion: expectedVersion
            )
        } catch LibraryError.staleVersion {
            throw PageError.staleVersion
        }
    }

    public func validateAnchor(
        _ anchor: PlaybackAnchor
    ) async throws -> (status: PlaylistPositionStatus, position: LibraryTrackPosition?) {
        try await store.validateAnchor(anchor)
    }
}

extension SQLitePlaylistAdapter {
    func readContext() async throws -> (version: String, orderRevision: String?) {
        try await store.playlistReadContext(listId: listId)
    }

    func search(_ keyword: String, version: String, reusing previous: LibraryPlaylistSearch?) async throws -> LibraryPlaylistSearch {
        do {
            return try await store.searchPlaylist(listId: listId, expectedVersion: version,
                                                  keyword: keyword, reusing: previous)
        } catch LibraryError.staleVersion {
            throw PageError.staleVersion
        }
    }

    func loadPage(search: LibraryPlaylistSearch, offset: Int, limit: Int) async throws -> PlaylistPage {
        do {
            return try await store.loadSearchPage(search, offset: offset, limit: limit)
        } catch LibraryError.staleVersion {
            throw PageError.staleVersion
        }
    }
}

/// 一轮查询使用同一个内容版本。筛选只保存命中位置，续页和定位仍回到数据库。
struct SQLitePlaylistQuery: Sendable {
    let adapter: SQLitePlaylistAdapter
    let version: String
    let orderRevision: String?
    let search: LibraryPlaylistSearch?

    func loadPage(
        offset: Int, cursor: PlaylistCursor?, limit: Int = SQLitePlaylistAdapter.defaultPageSize
    ) async throws -> PlaylistPage {
        if let search { return try await adapter.loadPage(search: search, offset: offset, limit: limit) }
        return try await adapter.loadPage(expectedVersion: version, offset: offset, limit: limit, cursor: cursor)
    }

    func locate(_ anchor: PlaybackAnchor) async throws -> (PlaylistPositionStatus, PlaybackAnchor?, Int?) {
        guard anchor.id.kind == .text,
              let position = try await adapter.locateTrack(trackId: anchor.id.value, expectedVersion: version)
        else { return (.anchorMissing, nil, nil) }
        guard let current = position.anchor else { return (.needsRelocation, nil, nil) }
        let status = anchor.status(listId: current.listId, orderRevision: current.orderRevision, current: current.coordinate)
        let row = search == nil ? position.rowIndex : search?.row(forOriginalIndex: position.rowIndex)
        return (status, current, row)
    }
}
