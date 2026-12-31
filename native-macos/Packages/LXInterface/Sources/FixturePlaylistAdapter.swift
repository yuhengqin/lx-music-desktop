import CryptoKit
import Foundation
import LXDomain
import LXLibrary
import LXPlayback

enum FixtureList: Int, CaseIterable, Sendable {
    case empty, thousand, tenThousand, fiftyThousand, releaseA, releaseB, favorites

    var sqliteID: String { self == .favorites ? "love" : "c02-\(rawValue)" }

    var title: String {
        ["空歌单", "1,000 首", "10,000 首", "50,000 首", "短歌单一", "短歌单二", "我的收藏"][rawValue]
    }

    func read(from root: URL) throws -> FixturePlaylistAdapter {
        if self == .favorites {
            // 操作循环从隔离的空收藏单开始，不读取用户收藏。
            return try FixturePlaylistAdapter.decode(Data(#"{"id":"love","list":[]}"#.utf8))[0]
        }
        let file = ["0", "1000", "10000", "50000", "releases", "releases"][rawValue]
        let data = try PlayerFiles.read(root.appending(path: "library/\(file).json"))
        try Task.checkCancellation()
        if self == .fiftyThousand, data.starts(with: #"{"format":"lx-fixture-pages-1","#.utf8) {
            return try FixturePlaylistAdapter.paged(data, directory: root.appending(path: "library"))
        }
        let lists = try FixturePlaylistAdapter.decode(data, multiple: file == "releases")
        guard lists.count == (file == "releases" ? 2 : 1) else { throw ContractError.invalidField("歌单数量") }
        return lists[self == .releaseB ? 1 : 0]
    }
}

// P0-03 批量文件使用文本标识。额外支持整数样本，不经浮点数转换。
private struct Identifier: Decodable {
    let raw: RawID

    init(from decoder: any Decoder) throws {
        try Task.checkCancellation()
        let field = try decoder.singleValueContainer()
        if let text = try? field.decode(String.self) {
            raw = try RawID(text: text)
        } else {
            raw = try RawID(token: String(field.decode(Int64.self)))
        }
    }
}

private struct FixtureFile: Decodable {
    let id: Identifier
    let list: [Member]

    struct Meta: Decodable {
        let songId, albumId, albumAudioId, id: Identifier?
        let albumName, filePath, hash, copyrightId, strMediaMid, albumMid: String?
    }

    struct Member: Decodable {
        let id: Identifier
        let name, singer: String
        let interval: String?
        let order, rowid: Int64?
        let source: MusicSource
        let meta: Meta

        func project(at index: Int) throws -> PlaylistPage.Row {
            let path = meta.filePath ?? (source == .local && meta.songId?.raw.kind == .text ? meta.songId?.raw.value : nil)
            let track = try TrackIdentity(source: source, id: id.raw, filePath: path)
            let songId = try meta.songId?.raw ?? path.map { try RawID(text: $0) }
            guard let songId else { throw ContractError.invalidField("meta.songId") }
            let release = ReleaseIdentity(
                track: track, songId: songId, albumId: meta.albumId?.raw, albumName: meta.albumName,
                hash: meta.hash, albumAudioId: meta.albumAudioId?.raw, copyrightId: meta.copyrightId,
                strMediaMid: meta.strMediaMid, txSongId: source == .tx ? meta.id?.raw : nil, albumMid: meta.albumMid
            )
            // 批量文件没有数据库坐标，用原始位置补齐，过滤时不重新编号。
            let coordinate = PlaylistCoordinate(order: order ?? Int64(index), rowid: rowid ?? Int64(index + 1))
            return PlaylistPage.Row(
                release: release, name: name, singer: singer, interval: interval, coordinate: coordinate
            )
        }
    }
}

enum PageError: Error, Equatable {
    case staleVersion, invalidCursor
}

// 分片只包含验证样本，不访问用户曲库。始终由偏移推导文件名，清单不能指定读取路径。
struct FixturePages: Sendable {
    struct Manifest: Decodable {
        let format, id: String
        let ids: String
        let pages: [String]
        let count: Int
        let fields: String
    }

    let directory: URL
    let manifest: Manifest

    init(_ data: Data, directory: URL) throws {
        let index = try JSONDecoder().decode(Manifest.self, from: data)
        guard index.format == "lx-fixture-pages-1", index.count == 50000,
              index.pages.count == index.count / FixturePlaylistAdapter.pageSize,
              (index.pages + [index.fields, index.ids]).allSatisfy({ Data(base64Encoded: $0)?.count == 32 })
        else { throw ContractError.invalidField("无效样本分页清单") }
        self.directory = directory
        manifest = index
    }

    func read(_ name: String, hash: String, limit: Int) throws -> Data {
        try Task.checkCancellation()
        let data = try PlayerFiles.read(directory.appending(path: name), limit: limit)
        guard Data(SHA256.hash(data: data)).base64EncodedString() == hash else {
            throw ContractError.invalidField("样本摘要不符 \(name)")
        }
        return data
    }

    func searchIndex() throws -> PlaylistSearchIndex {
        let data = try read("search.utf8", hash: manifest.fields, limit: 16 << 20)
        return try PlaylistSearchIndex(prepared: data, count: manifest.count)
    }

    func locate(_ id: RawID) throws -> Int? {
        guard id.kind == .text else { return nil }
        let data = try read("ids.json", hash: manifest.ids, limit: 2 << 20)
        let ids = try JSONDecoder().decode([String].self, from: data)
        guard ids.count == manifest.count, !ids.contains(""), Set(ids).count == ids.count
        else { throw ContractError.invalidField("分页标识索引") }
        return ids.firstIndex(of: id.value)
    }

    func pageData(_ number: Int) throws -> Data {
        try read("page-\(number).json", hash: manifest.pages[number], limit: 1 << 20)
    }

    func page(_ number: Int) throws -> [PlaylistPage.Row] {
        let size = FixturePlaylistAdapter.pageSize
        let data = try pageData(number)
        let members = try JSONDecoder().decode([FixtureFile.Member].self, from: data)
        guard members.count == size, Set(members.map(\.id.raw)).count == size else {
            throw ContractError.invalidField("样本分页长度或重复标识")
        }
        return try members.enumerated().map { offset, member in
            let index = number * size + offset
            guard member.id.raw.kind == .text,
                  member.order == nil, member.rowid == nil else { throw ContractError.invalidField("分页标识或位置") }
            return try member.project(at: index)
        }
    }
}

/// prototypeFixtureAdapter 支持原始 JSON 与已分页的只读样本，不能用作 D02 的 SQLite 读写耗时。
struct FixturePlaylistAdapter: Sendable {
    static let kind = "prototypeFixtureAdapter"
    static let pageSize = 200
    let listId: RawID
    let revision: String
    private let members: [PlaylistPage.Row]
    private let positions: [RawID: Int]
    private var pageFiles: FixturePages?
    private var searchIndex: PlaylistSearchIndex?
    private var matches: [Int]?
    private(set) var keyword = ""
    var version: String { keyword.isEmpty ? revision : revision + "/" + keyword }
    var totalCount: Int { matches?.count ?? originalCount }
    var originalCount: Int { pageFiles?.manifest.count ?? members.count }
    var isPaged: Bool { pageFiles != nil }

    static func paged(_ data: Data, directory: URL) throws -> Self {
        let files = try FixturePages(data, directory: directory)
        return Self(listId: try RawID(text: files.manifest.id), revision: Data(SHA256.hash(data: data)).base64EncodedString(),
                    members: [], positions: [:], pageFiles: files)
    }

    static func decode(_ data: Data, multiple: Bool = false, revision: String? = nil) throws -> [Self] {
        let decoder = JSONDecoder()
        let files = try multiple ? decoder.decode([FixtureFile].self, from: data) : [decoder.decode(FixtureFile.self, from: data)]
        let version = revision ?? Data(SHA256.hash(data: data)).base64EncodedString()
        guard !version.isEmpty else { throw ContractError.invalidField("歌单版本") }
        return try files.map { file in
            var positions = [RawID: Int](minimumCapacity: file.list.count)
            let rows = try file.list.enumerated().map { index, member in
                if index.isMultiple(of: 128) { try Task.checkCancellation() }
                guard positions.updateValue(index, forKey: member.id.raw) == nil else {
                    throw ContractError.invalidField("歌单成员标识重复")
                }
                return try member.project(at: index)
            }
            return Self(listId: file.id.raw, revision: version, members: rows, positions: positions)
        }
    }

    func filtering(_ text: String) throws -> Self {
        try Task.checkCancellation()
        var result = self
        result.keyword = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if result.keyword.isEmpty {
            result.matches = nil
            return result
        }
        // 首次输入时才建立索引，预热后复用。每次只生成匹配位置数组。
        let fields = try searchIndex ?? pageFiles?.searchIndex() ?? PlaylistSearchIndex(members)
        result.searchIndex = fields
        result.matches = try fields.matches(result.keyword)
        return result
    }

    func member(at offset: Int) throws -> PlaylistPage.Row {
        guard (0..<totalCount).contains(offset) else { throw PageError.invalidCursor }
        let index = matches?[offset] ?? offset
        guard let pageFiles else { return members[index] }
        return try pageFiles.page(index / Self.pageSize)[index % Self.pageSize]
    }

    private func rows(in range: Range<Int>) throws -> [PlaylistPage.Row] {
        guard let pageFiles else { return range.map { members[matches?[$0] ?? $0] } }
        var loaded = -1, page = [PlaylistPage.Row]()
        return try range.map { offset in
            let index = matches?[offset] ?? offset
            let number = index / Self.pageSize
            if loaded != number {
                page = try pageFiles.page(number)
                loaded = number
            }
            return page[index % Self.pageSize]
        }
    }

    func loadPage(
        listId: RawID, expectedVersion: String, offset: Int, pageSize: Int = pageSize,
        cursor: PlaylistCursor? = nil
    ) throws -> PlaylistPage {
        guard listId == self.listId, (0...totalCount).contains(offset), (100...500).contains(pageSize)
        else { throw PageError.invalidCursor }
        guard expectedVersion == version else { throw PageError.staleVersion }
        if let cursor {
            let status = cursor.status(
                listId: listId, version: version, offset: offset,
                previous: offset > 0 ? try anchor(at: offset - 1)?.coordinate : nil, totalCount: totalCount
            )
            if status == .staleVersion { throw PageError.staleVersion }
            guard status == .valid else { throw PageError.invalidCursor }
        }
        let end = min(offset + pageSize, totalCount)
        let rows = try rows(in: offset..<end)
        var next: PlaylistCursor?
        if end < totalCount, let coordinate = rows.last?.coordinate {
            next = PlaylistCursor(listId: listId, version: version, offset: end, coordinate: coordinate)
        }
        return try PlaylistPage(
            listId: listId, version: version, totalCount: totalCount, offset: offset, rows: rows, cursor: next
        )
    }

    func anchor(at offset: Int) throws -> PlaybackAnchor? {
        guard (0..<totalCount).contains(offset) else { return nil }
        return try originalAnchor(at: matches?[offset] ?? offset)
    }

    private func originalAnchor(at index: Int) throws -> PlaybackAnchor? {
        let row = try pageFiles?.page(index / Self.pageSize)[index % Self.pageSize] ?? members[index]
        guard let id = row.trackID, let coordinate = row.coordinate else { return nil }
        return PlaybackAnchor(listId: listId, id: id, orderRevision: revision, coordinate: coordinate)
    }

    func locate(_ anchor: PlaybackAnchor) throws -> (status: PlaylistPositionStatus, anchor: PlaybackAnchor?, row: Int?) {
        if pageFiles != nil, anchor.listId == listId, anchor.orderRevision == revision,
           let index = Int(exactly: anchor.coordinate.order), (0..<originalCount).contains(index),
           let actual = try originalAnchor(at: index), actual == anchor {
            return (.valid, anchor, matches == nil ? index : matches?.firstIndex(of: index))
        }
        guard let index = try positions[anchor.id] ?? pageFiles?.locate(anchor.id),
              let current = try originalAnchor(at: index) else { return (.anchorMissing, nil, nil) }
        guard current.id == anchor.id else { throw ContractError.invalidField("分页锚点不符") }
        let status = anchor.status(listId: listId, orderRevision: revision, current: current.coordinate)
        return (status, current, matches == nil ? index : matches?.firstIndex(of: index))
    }
}
