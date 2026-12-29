import Foundation
import SQLite3

enum SQLiteV7Schema {
    static let currentVersion: Int64 = 7

    // 仅比对旧版 tables.ts 声明的对象。不可重排列、去掉引号或修正 isComplate。
    static let definitions: [(name: String, sql: String)] = [
        ("db_info", """
            CREATE TABLE "db_info" (
                "id" INTEGER NOT NULL UNIQUE,
                "field_name" TEXT,
                "field_value" TEXT,
                PRIMARY KEY("id" AUTOINCREMENT)
            );
            """),
        ("my_list", """
            CREATE TABLE "my_list" (
                "id" TEXT NOT NULL,
                "name" TEXT NOT NULL,
                "source" TEXT,
                "sourceListId" TEXT,
                "position" INTEGER NOT NULL,
                "locationUpdateTime" INTEGER,
                PRIMARY KEY("id")
            );
            """),
        ("my_list_source_sync", """
            CREATE TABLE "my_list_source_sync" (
                "listId" TEXT NOT NULL,
                "source" TEXT NOT NULL,
                "sourceListId" TEXT NOT NULL,
                "state" TEXT NOT NULL,
                PRIMARY KEY("listId")
            );
            """),
        ("my_list_music_info", """
            CREATE TABLE "my_list_music_info" (
                "id" TEXT NOT NULL,
                "listId" TEXT NOT NULL,
                "name" TEXT NOT NULL,
                "singer" TEXT NOT NULL,
                "source" TEXT NOT NULL,
                "interval" TEXT,
                "meta" TEXT NOT NULL,
                UNIQUE("id","listId")
            );
            """),
        ("index_my_list_music_info", #"CREATE INDEX "index_my_list_music_info" ON "my_list_music_info" ( "id", "listId" );"#),
        ("my_list_music_info_order", """
            CREATE TABLE "my_list_music_info_order" (
                "listId" TEXT NOT NULL,
                "musicInfoId" TEXT NOT NULL,
                "order" INTEGER NOT NULL
            );
            """),
        ("index_my_list_music_info_order", #"CREATE INDEX "index_my_list_music_info_order" ON "my_list_music_info_order" ( "listId", "musicInfoId" );"#),
        ("music_info_other_source", """
            CREATE TABLE "music_info_other_source" (
                "source_id" TEXT NOT NULL,
                "id" TEXT NOT NULL,
                "source" TEXT NOT NULL,
                "name" TEXT NOT NULL,
                "singer" TEXT NOT NULL,
                "meta" TEXT NOT NULL,
                "order" INTEGER NOT NULL,
                UNIQUE("source_id","id")
            );
            """),
        ("index_music_info_other_source", #"CREATE INDEX "index_music_info_other_source" ON "music_info_other_source" ( "source_id", "id" );"#),
        ("lyric", """
            CREATE TABLE "lyric" (
                "id" TEXT NOT NULL,
                "source" TEXT NOT NULL,
                "type" TEXT NOT NULL,
                "text" TEXT NOT NULL
            );
            """),
        ("music_url_cache", """
            CREATE TABLE "music_url_cache" (
                "musicId" TEXT NOT NULL,
                "source" TEXT NOT NULL,
                "quality" TEXT NOT NULL,
                "providerId" TEXT NOT NULL,
                "providerRevision" TEXT NOT NULL,
                "url" TEXT NOT NULL,
                "resolvedAt" INTEGER NOT NULL,
                "expiresAt" INTEGER,
                "lastUsedAt" INTEGER NOT NULL,
                "requestSeq" INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY("musicId", "source", "quality", "providerId", "providerRevision")
            );
            """),
        ("music_url", """
            CREATE TABLE "music_url" (
                "id" TEXT NOT NULL,
                "url" TEXT NOT NULL
            );
            """),
        ("download_list", """
            CREATE TABLE "download_list" (
                "id" TEXT NOT NULL,
                "isComplate" INTEGER NOT NULL,
                "status" TEXT NOT NULL,
                "statusText" TEXT NOT NULL,
                "progress_downloaded" INTEGER NOT NULL,
                "progress_total" INTEGER NOT NULL,
                "url" TEXT,
                "quality" TEXT NOT NULL,
                "ext" TEXT NOT NULL,
                "fileName" TEXT NOT NULL,
                "filePath" TEXT NOT NULL,
                "musicInfo" TEXT NOT NULL,
                "position" INTEGER NOT NULL,
                PRIMARY KEY("id")
            );
            """),
        ("dislike_list", """
            CREATE TABLE "dislike_list" (
                "type" TEXT NOT NULL,
                "content" TEXT NOT NULL,
                "meta" TEXT
            );
            """),
        ("recent_play", """
            CREATE TABLE "recent_play" (
                "sequence" INTEGER PRIMARY KEY AUTOINCREMENT,
                "musicId" TEXT NOT NULL UNIQUE,
                "playedAt" INTEGER NOT NULL,
                "musicInfo" TEXT NOT NULL,
                "downloadId" TEXT
            );
            """),
        ("idx_music_url_id", #"CREATE INDEX "idx_music_url_id" ON "music_url" ("id");"#),
        ("idx_lyric_lookup", #"CREATE INDEX "idx_lyric_lookup" ON "lyric" ("id", "source", "type");"#),
        ("idx_music_list_lookup", #"CREATE INDEX "idx_music_list_lookup" ON "my_list_music_info" ("listId", "id");"#),
        ("idx_playlist_order_range", #"CREATE INDEX "idx_playlist_order_range" ON "my_list_music_info_order" ("listId", "order");"#),
    ]

    static func version(in db: SQLiteDatabase, requireV7: Bool = false) throws -> Int64 {
        let rows: [String?]
        do {
            rows = try db.rows("SELECT field_value FROM main.db_info WHERE field_name = 'version' LIMIT 2") {
                try $0.optionalText(0)
            }
        } catch LibraryError.invalidValue {
            throw LibraryError.invalidSchemaVersion("版本字段必须为文本")
        } catch LibraryError.sqlite(_, SQLITE_ERROR) {
            throw LibraryError.invalidSchemaVersion("缺少 db_info 或版本字段")
        }
        guard rows.count == 1, let value = rows[0] else {
            throw LibraryError.invalidSchemaVersion("需要且只能有一条非空版本记录")
        }
        guard value.wholeMatch(of: /[1-9][0-9]*/) != nil,
              let number = Int64(value), number <= 9_007_199_254_740_991 else {
            throw LibraryError.invalidSchemaVersion("需要无前导零的正整数且不能超出安全整数范围")
        }
        guard number <= currentVersion else { throw LibraryError.unsupportedFutureVersion(number) }
        guard !requireV7 || number == currentVersion else { throw LibraryError.requiresV7(number) }
        return number
    }

    private static func normalize(_ sql: String) -> String {
        sql.replacingOccurrences(of: #"\n|\s|;|--.+"#, with: "", options: .regularExpression)
    }

    @discardableResult
    static func verify(in db: SQLiteDatabase) throws -> [String] {
        let rows = try db.rows("SELECT name, sql FROM main.sqlite_master WHERE sql IS NOT NULL") {
            try ($0.text(0), $0.text(1))
        }
        let byName = Dictionary(rows, uniquingKeysWith: { _, last in last })
        for (name, expected) in definitions {
            guard let sql = byName[name], normalize(sql) == normalize(expected) else {
                throw LibraryError.schemaMismatch(name)
            }
        }
        return definitions.map(\.name)
    }
}
