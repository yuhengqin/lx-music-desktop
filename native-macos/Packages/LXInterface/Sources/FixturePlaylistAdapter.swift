import CryptoKit
import Darwin
import Foundation
import LXDomain
import LXPlayback

enum FixtureList: Int, CaseIterable, Sendable {
    case empty, thousand, tenThousand, fiftyThousand, releaseA, releaseB, favorites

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

private struct PlaylistSearchIndex: Sendable {
    private var storage = ""
    private var offsets = [0]

    init(_ rows: [PlaylistPage.Row]) throws {
        // 按长歌单样本的每行字节数预留容量，实际行长由相邻偏移量确定。
        storage.reserveCapacity(rows.count * 104)
        offsets.reserveCapacity(rows.count + 1)
        for (index, row) in rows.enumerated() {
            if index.isMultiple(of: 128) { try Task.checkCancellation() }
            let text = "\(row.name)\n\(row.singer)\n\(row.release.albumName ?? "")"
            storage.append(text.lowercased().precomposedStringWithCanonicalMapping)
            // 隔开相邻行的组合字符。行界只由偏移量决定，字段本身也可以含有空字符。
            storage.append("\0")
            offsets.append(storage.utf8.count)
        }
    }

    func matches(_ keyword: String) throws -> [Int] {
        // 两侧统一为 NFC，让预组字符与分解写法具有相同的字节序列。
        var word = keyword.precomposedStringWithCanonicalMapping
        var text = storage
        var matches: [Int] = []
        try text.withUTF8 { buffer in
            try word.withUTF8 { pattern in
                guard let base = buffer.baseAddress, let key = pattern.baseAddress else { return }
                for index in 0..<(offsets.count - 1) {
                    if index.isMultiple(of: 128) { try Task.checkCancellation() }
                    var start = offsets[index]
                    let end = offsets[index + 1] - 1
                    while end - start >= pattern.count,
                          let hit = memmem(base + start, end - start, key, pattern.count) {
                        let offset = UnsafeRawPointer(base).distance(to: hit)
                        let lower = storage.utf8.index(storage.startIndex, offsetBy: offset)
                        let upper = storage.utf8.index(lower, offsetBy: pattern.count)
                        if lower.samePosition(in: storage) != nil && upper.samePosition(in: storage) != nil {
                            matches.append(index)
                            break
                        }
                        // 若命中切开了组合字符（如 İ 小写后的 i 和点），继续查找，保留重叠候选。
                        start = offset + 1
                    }
                }
            }
        }
        return matches
    }
}

/// prototypeFixtureAdapter 仅把只读样本解码到内存，不能用作 D02 的 SQLite 读写耗时。
struct FixturePlaylistAdapter: Sendable {
    static let kind = "prototypeFixtureAdapter"
    static let pageSize = 200
    let listId: RawID
    let revision: String
    private let members: [PlaylistPage.Row]
    private let positions: [RawID: Int]
    private var searchIndex: PlaylistSearchIndex?
    private var matches: [Int]?
    private(set) var keyword = ""
    var version: String { keyword.isEmpty ? revision : revision + "/" + keyword }
    var totalCount: Int { matches?.count ?? members.count }
    var originalCount: Int { members.count }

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
        let fields = try searchIndex ?? PlaylistSearchIndex(members)
        result.searchIndex = fields
        result.matches = try fields.matches(result.keyword)
        return result
    }

    func member(at offset: Int) -> PlaylistPage.Row {
        members[matches?[offset] ?? offset]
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
                previous: offset > 0 ? member(at: offset - 1).coordinate : nil, totalCount: totalCount
            )
            if status == .staleVersion { throw PageError.staleVersion }
            guard status == .valid else { throw PageError.invalidCursor }
        }
        let end = min(offset + pageSize, totalCount)
        let rows = (offset..<end).map(member(at:))
        var next: PlaylistCursor?
        if end < totalCount, let coordinate = rows.last?.coordinate {
            next = PlaylistCursor(listId: listId, version: version, offset: end, coordinate: coordinate)
        }
        return try PlaylistPage(
            listId: listId, version: version, totalCount: totalCount, offset: offset, rows: rows, cursor: next
        )
    }

    func anchor(at offset: Int) -> PlaybackAnchor? {
        guard (0..<totalCount).contains(offset) else { return nil }
        return originalAnchor(at: matches?[offset] ?? offset)
    }

    private func originalAnchor(at index: Int) -> PlaybackAnchor? {
        let row = members[index]
        guard let id = row.release.track.id, let coordinate = row.coordinate else { return nil }
        return PlaybackAnchor(listId: listId, id: id, orderRevision: revision, coordinate: coordinate)
    }

    func locate(_ anchor: PlaybackAnchor) -> (status: PlaylistPositionStatus, anchor: PlaybackAnchor?, row: Int?) {
        guard let index = positions[anchor.id],
              let current = originalAnchor(at: index) else { return (.anchorMissing, nil, nil) }
        let status = anchor.status(listId: listId, orderRevision: revision, current: current.coordinate)
        return (status, current, matches == nil ? index : matches?.firstIndex(of: index))
    }
}
