import Foundation
import LXDomain

let incompleteOnlineList = PlatformError.invalidResponse("来源列表不完整，已停止收藏或更新")

extension PlatformPage {
    func slice<T>(_ rows: [T]) -> [T] {
        Array(rows.dropFirst(offset).prefix(limit))
    }
}

extension PlatformTrack {
    // 浏览页允许保留缺少发行信息的条目。收藏、覆盖和外部注入的远端快照共用此检查。
    var hasSourceIdentifiers: Bool {
        func present(_ value: String?) -> Bool {
            value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        }
        guard present(songmid) else { return false }
        switch source {
        case .kw, .wy: return true
        case .kg: return present(hash)
        case .tx:
            guard present(strMediaMid) else { return false }
            guard let raw else { return true }
            guard case .string(let media) = raw["file"]?["media_mid"]?.value else { return false }
            return media == strMediaMid
        case .mg: return present(copyrightId)
        }
    }

    /// 与旧版 toNewMusicInfo 的本地歌曲键一致。
    public var sourceMusicId: String {
        get throws {
            let mid = try required(songmid, "songmid")
            if source == .kg { return try mid + "_" + required(hash, "hash") }
            return source.rawValue + "_" + mid
        }
    }
}

struct OnlineTracks {
    let list: [PlatformTrack]
    let total: Int
    var info: SongListSummary?
    var pageSize: Int?
    var hasVerifiedTotal = true

    /// 只对有独立页码的接口循环。短页、重复项、总数漂移都不能作为覆盖依据。
    static func pages(_ page: PlatformPage?, limit: Int,
                      fetch: (PlatformPage) async throws -> OnlineTracks) async throws -> OnlineTracks {
        if let page {
            let batch = try await fetch(page)
            if let width = batch.pageSize, width <= 0 { throw incompleteOnlineList }
            return batch
        }
        var list = [PlatformTrack]()
        var seen = Set<String>()
        var first: OnlineTracks?
        var number = 1
        var width = limit
        repeat {
            try Task.checkCancellation()
            let result = try await fetch(PlatformPage(number, width))
            if first == nil {
                first = result
                width = result.pageSize ?? limit
            }
            guard width > 0, result.pageSize == nil || result.pageSize == width,
                  result.total == first?.total, result.total >= list.count,
                  result.list.count == min(width, result.total - list.count) else { throw incompleteOnlineList }
            for track in result.list {
                guard try seen.insert(track.sourceMusicId).inserted else { throw incompleteOnlineList }
            }
            list.append(contentsOf: result.list)
            if list.count == result.total {
                try Task.checkCancellation()
                return OnlineTracks(list: list, total: result.total, info: first?.info)
            }
            number += 1
        } while true
    }

    func checked(for platform: PlatformID) throws -> Self {
        try Task.checkCancellation()
        guard total == list.count, list.allSatisfy({ $0.source == platform && $0.hasSourceIdentifiers }),
              try Set(list.map { try $0.sourceMusicId }).count == total else { throw incompleteOnlineList }
        return self
    }
}

extension LegacyJSON {
    func optionalCount(_ key: String) throws -> Int? {
        guard let item = self[key], !item.isNull else { return nil }
        return try countValue(key)
    }

    func validateDeclaredCount(_ key: String, _ expected: Int) throws {
        if let number = try optionalCount(key), number != expected { throw incompleteOnlineList }
    }

    /// 旧响应可以省略列表编号。只核对当前节点的身份字段，显式空值或任一别名不符都拒绝。
    func validateTarget(_ expected: String, keys: String...) throws {
        for key in keys {
            if let value = self[key], value.scalar != expected { throw incompleteOnlineList }
        }
    }
}

extension PlatformRuntime {
    // 每批保留原始节点与映射的一一对应关系。单条过大仍由宿主按原有上限拒绝。
    func contentTracks(_ rows: [LegacyJSON], board: Bool = false) async throws -> [PlatformTrack] {
        var tracks = [PlatformTrack]()
        for start in stride(from: 0, to: rows.count, by: 80) {
            let batch = Array(rows[start..<min(start + 80, rows.count)])
            let mapped = try await project(batch, operation: board ? "boardTracks" : "listTracks", payload: nil)
            guard mapped.count == batch.count else { throw incompleteOnlineList }
            tracks += mapped
        }
        return tracks
    }

    func wyRequest(_ path: String, _ parameters: Data, eapi: Bool = false) async throws -> LegacyJSON {
        let adapter = WYPlatformAdapter(transport: transport, bridge: bridge)
        let input = try LegacyJSON.platformJSON(parameters)
        let form = try await eapi ? adapter.eapi("/api" + path, data: input) : adapter.weapi(input)
        let url = eapi ? "http://interface.music.163.com/eapi/batch" : "https://music.163.com/weapi" + path
        let response = try await send(url, headers: [
            "Origin": "https://music.163.com", "Referer": "https://music.163.com/",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/60.0.3112.90 Safari/537.36"
        ], body: formData(form))
        let body = try LegacyJSON.platformJSON(response.body)
        if ["405", "429"].contains(body["code"]?.scalar) ||
            ["message", "msg"].contains(where: { body[$0]?.scalar?.contains("频繁") == true }) {
            throw PlatformError.rateLimited(retryAfterSeconds: PlatformHTTPResponse.retryAfterSeconds(response.retryHeader))
        }
        try body.success()
        return body
    }

    // 先锁定 ID 序列，再按 ID 对齐曲目和权限。补查只请求当前页所需的曲目。
    func wyTracks(_ response: LegacyJSON, expectedID: String, page: PlatformPage?, limit: Int, board: Bool) async throws -> OnlineTracks {
        let playlist = try response.field("playlist")
        try response.validateTarget(expectedID, keys: "playlistId")
        try playlist.validateTarget(expectedID, keys: "id", "playlistId")
        let ids = try playlist.list("trackIds").map { try $0.require("id") }
        let declared = try playlist.optionalCount("trackCount")
        let total = declared ?? ids.count
        if page == nil {
            try response.validateDeclaredCount("trackCount", total)
            let expected = Set(ids)
            guard let declared, declared == ids.count, expected.count == total else {
                throw incompleteOnlineList
            }
            // 允许内嵌一部分曲目再分批补查，但明细和权限不得与主序列或彼此矛盾。
            func included(_ value: LegacyJSON?) throws -> Set<String>? {
                guard let value, !value.isNull else { return nil }
                guard let rows = value.elements else { throw incompleteOnlineList }
                let keys = try Set(rows.map { try $0.require("id") })
                guard keys.count == rows.count, keys.isSubset(of: expected) else { throw incompleteOnlineList }
                return keys
            }
            let songs = try included(playlist["tracks"])
            let rights = try included(response["privileges"])
            if let songs, let rights, songs != rights { throw incompleteOnlineList }
        }
        let selected = page?.slice(ids) ?? ids
        var list = [PlatformTrack]()
        let direct = !board && response["privileges"]?.elements?.count == ids.count
        if selected.isEmpty {
            return OnlineTracks(list: [], total: total)
        } else if direct {
            list = try await wyProject(ids: selected, songs: playlist.list("tracks"),
                                       privileges: response.list("privileges"), inline: true)
        } else {
            let size = min(limit, 1000)
            for start in stride(from: 0, to: selected.count, by: size) {
                let batch = Array(selected[start..<min(start + size, selected.count)])
                guard batch.allSatisfy({ $0.isOnlineNumber }) else { throw PlatformError.invalidResponse("网易歌曲编号无效") }
                let objects = batch.map { #"{"id":\#($0)}"# }.joined(separator: ",")
                let data = try await wyRequest("/v3/song/detail", jsonData([
                    "c": "[" + objects + "]", "ids": "[" + batch.joined(separator: ",") + "]"
                ]))
                let songs = try data.list("songs")
                let rights = try data.list("privileges")
                if page == nil && (songs.count != batch.count || rights.count != batch.count) { throw incompleteOnlineList }
                list += try await wyProject(ids: batch, songs: songs, privileges: rights, inline: false)
            }
        }
        return OnlineTracks(list: list, total: total)
    }

    private func wyProject(ids: [String], songs: [LegacyJSON], privileges: [LegacyJSON],
                           inline: Bool) async throws -> [PlatformTrack] {
        func indexed(_ items: [LegacyJSON]) throws -> [String: LegacyJSON] {
            var result = [String: LegacyJSON]()
            for item in items {
                let id = try item.require("id")
                guard result.updateValue(item, forKey: id) == nil else { throw incompleteOnlineList }
            }
            return result
        }
        let byId = try indexed(songs)
        let rights = try indexed(privileges)
        var result = [PlatformTrack]()
        for start in stride(from: 0, to: ids.count, by: 80) {
            let batch = ids[start..<min(start + 80, ids.count)]
            var rows = [LegacyJSON]()
            var payload = [String]()
            for id in batch {
                guard let song = byId[id], let privilege = rights[id] else { throw incompleteOnlineList }
                rows.append(song)
                payload.append(#"{"song":\#(jsonString(song.bytes)),"privilege":\#(jsonString(privilege.bytes))}"#)
            }
            result += try await project(rows, operation: inline ? "listTracks" : "boardTracks",
                                        payload: Data(("[" + payload.joined(separator: ",") + "]").utf8))
        }
        return result
    }
}

extension String {
    var isOnlineNumber: Bool {
        !isEmpty && utf8.allSatisfy { (48...57).contains($0) } && first != "0"
    }
}
