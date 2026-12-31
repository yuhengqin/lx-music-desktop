import Foundation
import LXDomain
import LXLibrary
import LXPlayback

/// 基准只打开本轮独占的 v7 副本。手动检查亦可传入 P0-03 JSON，导入关库后走相同读取路径。
struct SQLitePlaylistSample: Sendable {
    let store: LibraryDatabaseStore
    private let folder: URL

    static func open(from root: URL, workspace: URL) async throws -> Self {
        try Task.checkCancellation()
        let directory = root.appending(path: "library")
        try PlayerFiles.checkDirectory(directory)
        try PlayerFiles.checkDirectory(workspace)
        let folder = workspace.appending(path: "c02-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        do {
            let file = folder.appending(path: "library.db")
            try await prepare(directory: directory, database: file)
            return try Self(store: LibraryDatabaseStore(at: file), folder: folder)
        } catch {
            try FileManager.default.removeItem(at: folder)
            throw error
        }
    }

    func close() async throws {
        try await store.close()
        try FileManager.default.removeItem(at: folder)
    }

    private static func prepare(directory: URL, database: URL) async throws {
        if try FileManager.default.contentsOfDirectory(atPath: directory.path).contains("c02.db") {
            let seed = directory.appending(path: "c02.db")
            try PlayerFiles.checkFile(seed)
            try SQLiteSnapshotService().snapshot(from: seed, to: database, requireV7: true)
        } else {
            let store = try LibraryDatabaseStore(at: database)
            do {
                for list in FixtureList.allCases where list != .favorites {
                    try await store.createPlaylist(id: list.sqliteID, name: list.title)
                    try await importList(list, directory: directory, store: store)
                }
            } catch {
                try await store.close()
                throw error
            }
            try await store.close()
        }
    }

    private static func importList(_ list: FixtureList, directory: URL, store: LibraryDatabaseStore) async throws {
        let name = ["0", "1000", "10000", "50000", "releases", "releases"][list.rawValue]
        let data = try PlayerFiles.read(directory.appending(path: "\(name).json"), limit: 32 << 20)
        var expected = 0
        func add(_ members: LegacyJSON?) async throws {
            guard case .array(let items) = members?.value else { throw ContractError.invalidField("样本成员") }
            let tracks = try items.map { item -> LibraryTrackInput in
                try Task.checkCancellation()
                guard case .string(let id) = item["id"]?.value,
                      case .string(let name) = item["name"]?.value,
                      case .string(let singer) = item["singer"]?.value,
                      case .string(let source) = item["source"]?.value,
                      let meta = item["meta"] else { throw ContractError.invalidField("样本曲目") }
                let interval: String?
                switch item["interval"]?.value {
                case .string(let text): interval = text
                case .null, .none: interval = nil
                default: throw ContractError.invalidField("样本时长")
                }
                return LibraryTrackInput(id: id, name: name, singer: singer, source: source, interval: interval, meta: meta)
            }
            try await store.addTracks(to: list.sqliteID, tracks: tracks, location: .bottom)
            expected += tracks.count
        }
        if list == .fiftyThousand, data.starts(with: #"{"format":"lx-fixture-pages-1","#.utf8) {
            let files = try FixturePages(data, directory: directory)
            for number in files.manifest.pages.indices {
                try await add(LegacyJSON(files.pageData(number)))
            }
            guard expected == files.manifest.count else { throw ContractError.invalidField("分页数量") }
        } else {
            let file = try LegacyJSON(data)
            if name == "releases" {
                guard case .array(let lists) = file.value, lists.count == 2 else { throw ContractError.invalidField("发行歌单") }
                try await add(lists[list == .releaseA ? 0 : 1]["list"])
            } else {
                try await add(file["list"])
            }
        }
        guard try await store.totalCount(listId: list.sqliteID) == expected else {
            throw ContractError.invalidField("歌单成员标识重复")
        }
    }
}
