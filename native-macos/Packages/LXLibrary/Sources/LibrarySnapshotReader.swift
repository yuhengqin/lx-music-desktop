import Foundation
import LXDomain

public struct LibrarySnapshotReader: Sendable {
    private let pathGuard: LegacyPathGuard

    public init(pathGuard: LegacyPathGuard = LegacyPathGuard()) {
        self.pathGuard = pathGuard
    }

    /// 只识别版本，不迁移旧表。完整读取要求通过 v7 结构校验。
    public func version(at snapshot: URL) throws -> Int64 {
        let db = try SQLiteDatabase(pathGuard.sourceURL(snapshot), mode: .offline)
        return try SQLiteV7Schema.version(in: db)
    }

    public func read(from snapshot: URL) throws -> LibrarySnapshot {
        let db = try SQLiteDatabase(pathGuard.sourceURL(snapshot), mode: .offline)
        let version = try SQLiteV7Schema.version(in: db, requireV7: true)
        let verified = try SQLiteV7Schema.verify(in: db)

        let dbInfo = try db.rows("SELECT id, field_name, field_value FROM db_info ORDER BY id") {
            try LibraryDBInfo(id: $0.integer(0), fieldName: $0.optionalText(1), fieldValue: $0.optionalText(2))
        }
        let lists = try db.rows("""
            SELECT id, name, source, sourceListId, position, locationUpdateTime
            FROM my_list ORDER BY position, rowid
            """) {
            try LibraryList(
                id: $0.text(0), name: $0.text(1), source: $0.optionalText(2), sourceListId: $0.optionalText(3),
                position: $0.integer(4), locationUpdateTime: $0.optionalInteger(5)
            )
        }
        let sourceSync = try db.rows("SELECT listId, source, sourceListId, state FROM my_list_source_sync ORDER BY rowid") {
            try LibrarySourceSync(
                listId: $0.text(0), source: $0.text(1), sourceListId: $0.text(2),
                state: $0.json(3, "my_list_source_sync.state")
            )
        }
        let musicInfo = try db.rows("""
            SELECT id, listId, name, singer, source, interval, meta FROM my_list_music_info ORDER BY rowid
            """) {
            try LibraryMusicInfo(
                id: $0.text(0), listId: $0.text(1), name: $0.text(2), singer: $0.text(3),
                source: $0.text(4), interval: $0.optionalText(5), meta: $0.json(6, "my_list_music_info.meta")
            )
        }
        let orders = try db.rows("""
            SELECT rowid, listId, musicInfoId, "order" FROM my_list_music_info_order ORDER BY listId, "order", rowid
            """) {
            try LibraryMusicOrder(rowid: $0.integer(0), listId: $0.text(1), musicInfoId: $0.text(2), order: $0.integer(3))
        }
        let dislikes = try db.rows("SELECT type, content, meta FROM dislike_list ORDER BY rowid") {
            try LibraryDislike(type: $0.text(0), content: $0.text(1), meta: $0.optionalText(2))
        }
        let otherSources = try db.rows("""
            SELECT source_id, id, source, name, singer, meta, "order" FROM music_info_other_source ORDER BY "order" ASC, rowid
            """) {
            try LibraryOtherSource(
                sourceId: $0.text(0), id: $0.text(1), source: $0.text(2), name: $0.text(3),
                singer: $0.text(4), meta: $0.json(5, "music_info_other_source.meta"), order: $0.integer(6)
            )
        }
        let musicURLs = try db.rows("SELECT id, url FROM music_url ORDER BY rowid") {
            try LibraryMusicURL(id: $0.text(0), url: $0.text(1))
        }
        let urlCache = try db.rows("""
            SELECT musicId, source, quality, providerId, providerRevision, url, resolvedAt, expiresAt, lastUsedAt, requestSeq
            FROM music_url_cache ORDER BY rowid
            """) {
            try LibraryURLCacheEntry(
                musicId: $0.text(0), source: $0.text(1), quality: $0.text(2), providerId: $0.text(3),
                providerRevision: $0.text(4), url: $0.text(5), resolvedAt: $0.integer(6),
                expiresAt: $0.optionalInteger(7), lastUsedAt: $0.integer(8), requestSeq: $0.integer(9)
            )
        }
        let downloads = try db.rows("""
            SELECT id, isComplate, status, statusText, progress_downloaded, progress_total, url, quality,
                   ext, fileName, filePath, musicInfo, position
            FROM download_list ORDER BY position, rowid
            """) {
            try LibraryDownload(
                id: $0.text(0), isComplate: $0.integer(1), status: $0.text(2), statusText: $0.text(3),
                progressDownloaded: $0.integer(4), progressTotal: $0.integer(5), url: $0.optionalText(6),
                quality: $0.text(7), ext: $0.text(8), fileName: $0.text(9), filePath: $0.text(10),
                musicInfo: $0.json(11, "download_list.musicInfo"), position: $0.integer(12)
            )
        }
        let pending = downloads.compactMap(\.pending)
        var diagnostics: [LibraryLyricDiagnostic] = []
        let lyrics = try db.rows("SELECT rowid, id, source, type, text FROM lyric ORDER BY rowid ASC") { row in
            let rowid = try row.integer(0)
            let source = try row.text(2)
            let type = try row.text(3)
            if source != "raw" && source != "edited" {
                diagnostics.append(.unknownSource(rowid: rowid, value: source))
            }
            if !["lyric", "tlyric", "rlyric", "lxlyric"].contains(type) {
                diagnostics.append(.unknownType(rowid: rowid, value: type))
            }
            let encoded = try row.text(4)
            guard let data = Data(base64Encoded: encoded), data.base64EncodedString() == encoded else {
                throw LibraryError.invalidLyric(rowid: rowid, encoding: "Base64")
            }
            guard let text = String(legacyUTF8: data) else {
                throw LibraryError.invalidLyric(rowid: rowid, encoding: "UTF-8")
            }
            return try LibraryLyricRow(rowid: rowid, id: row.text(1), source: source, type: type, text: text)
        }
        let recentPlays = try db.rows("""
            SELECT sequence, musicId, playedAt, musicInfo, downloadId FROM recent_play ORDER BY sequence DESC
            """) {
            try LibraryRecentPlay(
                sequence: $0.integer(0), musicId: $0.text(1), playedAt: $0.integer(2),
                musicInfo: $0.json(3, "recent_play.musicInfo"), downloadId: $0.optionalText(4)
            )
        }

        // 按 SQLite 的二进制文本键计数，避免 Swift 字符串等价规则合并不同键。
        func count(_ sql: String) throws -> Int {
            let counts = try db.rows(sql) { try $0.integer(0) }
            guard let count = counts.first else { throw LibraryError.integrityCheckFailed("COUNT") }
            return Int(count)
        }
        let report = try LibraryIntegrityReport(
            version: version, verifiedSchemaObjects: verified,
            rowCounts: [
                "db_info": dbInfo.count, "my_list": lists.count, "my_list_source_sync": sourceSync.count,
                "my_list_music_info": musicInfo.count, "my_list_music_info_order": orders.count,
                "dislike_list": dislikes.count, "music_info_other_source": otherSources.count,
                "music_url": musicURLs.count, "music_url_cache": urlCache.count,
                "download_list": downloads.count, "lyric": lyrics.count, "recent_play": recentPlays.count,
            ],
            orphanOrderCount: count("""
                SELECT COUNT(*) FROM my_list_music_info_order o WHERE NOT EXISTS
                (SELECT 1 FROM my_list_music_info m WHERE m.listId=o.listId AND m.id=o.musicInfoId)
                """),
            missingOrderCount: count("""
                SELECT COUNT(*) FROM my_list_music_info m WHERE NOT EXISTS
                (SELECT 1 FROM my_list_music_info_order o WHERE o.listId=m.listId AND o.musicInfoId=m.id)
                """),
            duplicateOrderCount: orders.count - count(
                "SELECT COUNT(*) FROM (SELECT DISTINCT listId, musicInfoId FROM my_list_music_info_order)"
            ),
            duplicateLyricCount: lyrics.count - count(
                "SELECT COUNT(*) FROM (SELECT DISTINCT id, source, type FROM lyric)"
            ),
            pendingDownloadCount: pending.count, lyricDiagnostics: diagnostics
        )
        return LibrarySnapshot(
            dbInfo: dbInfo, lists: lists, sourceSync: sourceSync, musicInfo: musicInfo, orders: orders,
            dislikes: dislikes, otherSources: otherSources, musicURLs: musicURLs, urlCache: urlCache,
            downloads: downloads, pendingDownloads: pending, lyrics: lyrics, recentPlays: recentPlays, report: report
        )
    }
}
