import Foundation
import LXDomain
import LXInterface
import LXLibrary

/// 仅由 verify_d02.cjs 在临时目录运行。旧端生成操作和期望值，原生端只读取操作。
@main
struct D02Reference {
    struct Mismatch: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }

    struct Move: Decodable {
        enum Side: String, Decodable { case top, bottom }
        let from: String
        let to: String
        let ids: [String]
        let side: Side
    }

    struct Snapshot: Encodable {
        let id: String
        let rows: [[String?]]
        let state: String?
    }

    struct Step: Encodable {
        let changed: Bool
        let lists: [Snapshot]
    }

    static func main() async {
        do {
            try await compare()
        } catch {
            FileHandle.standardError.write(Data("D02 对照失败，\(error)\n".utf8))
            exit(1)
        }
    }

    static func compare() async throws {
        let directory = URL(fileURLWithPath: FileManager.default.currentDirectoryPath, isDirectory: true)
        let decoder = JSONDecoder()
        let moves = try decoder.decode([Move].self, from: Data(contentsOf: directory.appending(path: "moves.json")))
        let ids = try decoder.decode([String].self, from: Data(contentsOf: directory.appending(path: "ids.json")))
        guard moves.count == 176, ids.count == 50_000 else { throw Mismatch("双端样本规模错误") }
        let source = directory.appending(path: "native.db")
        for (name, strategy) in [("online", SnapshotStrategy.onlineBackup(pagesPerStep: 19)), ("vacuum", .vacuumInto)] {
            let target = directory.appending(path: name + ".db")
            try SQLiteSnapshotService().snapshot(from: source, to: target, strategy: strategy, requireV7: true)
            try await verifyPages(target, ids: ids)
            print("D02 \(name) 500 页、50,000 个成员、定位 43,210 和冷重开末页一致")
        }
        let result = try await replay(moves, database: source)
        try JSONEncoder().encode(result).write(to: directory.appending(path: "native.json"), options: .withoutOverwriting)
    }

    static func verifyPages(_ url: URL, ids: [String]) async throws {
        let db = try LibraryDatabaseStore(at: url)
        let adapter = SQLitePlaylistAdapter(store: db, listId: "big")
        let version = try await adapter.playlistVersion()
        var cursor: PlaylistCursor?
        for offset in stride(from: 0, to: ids.count, by: 100) {
            let page = try await adapter.loadPage(expectedVersion: version, offset: offset, limit: 100, cursor: cursor)
            guard page.totalCount == ids.count, page.offset == offset, page.rows.count == 100,
                  page.cursor?.offset == (offset + 100 < ids.count ? offset + 100 : nil)
            else { throw Mismatch("分页边界不符，offset=\(offset)") }
            for (i, row) in page.rows.enumerated() {
                guard row.trackID?.value.utf8.elementsEqual(ids[offset + i].utf8) == true else {
                    throw Mismatch("成员顺序不符，index=\(offset + i)")
                }
            }
            cursor = page.cursor
        }
        let position = try await adapter.locateTrack(trackId: ids[43_210], expectedVersion: version)
        guard position?.rowIndex == 43_210 else { throw Mismatch("按 ID 定位不符") }
        try await db.close()
        let cold = try LibraryDatabaseStore(at: url)
        let last = try await SQLitePlaylistAdapter(store: cold, listId: "big").loadPage(offset: 49_900)
        guard last.rows.compactMap({ $0.trackID?.value }).elementsEqual(ids.suffix(100)) else {
            throw Mismatch("冷重开末页不符")
        }
        try await cold.close()
    }

    static func replay(_ moves: [Move], database: URL) async throws -> [Step] {
        var db = try LibraryDatabaseStore(at: database)
        var trace: [Step] = []
        for (index, move) in moves.enumerated() {
            let changed = try await db.moveTracks(
                from: move.from, to: move.to, ids: move.ids, location: move.side == .top ? .top : .bottom,
                expectedSourceVersion: db.playlistVersion(listId: move.from),
                expectedDestinationVersion: db.playlistVersion(listId: move.to)
            )
            if (index + 1).isMultiple(of: 11) {
                try await db.close()
                db = try LibraryDatabaseStore(at: database)
            }
            var lists: [Snapshot] = []
            for id in ["aa", "bb", "cc", "dd"] {
                let page = try await db.loadPage(listId: id, limit: 500)
                guard page.totalCount == page.rows.count else { throw Mismatch("第 \(index + 1) 步 \(id) 单页不完整") }
                let state = try await db.readSourceListState(listId: id)
                let rows = page.rows.map { [$0.trackID?.value, $0.name, $0.singer, $0.interval] }
                lists.append(Snapshot(id: id, rows: rows, state: state.map { String(decoding: $0.bytes, as: UTF8.self) }))
            }
            trace.append(Step(changed: changed, lists: lists))
        }
        try await db.close()
        return trace
    }
}
