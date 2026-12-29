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
