import Foundation
import LXDomain

/// 只合并指向同一歌单的字段。分页、转接和备用请求都必须遵守已经确认的总数与身份。
struct KGListValidation {
    static let globalKeys = ["global_collection_id", "global_specialid"]

    var total: Int?
    var globalID: String?
    var listID: String?
    var specialID: String?

    /// 旧响应可省略类型。JSON 数字保留原拼法，2.0、2e0 和 2 均表示歌单。
    static func isPlaylistCode(_ type: LegacyJSON?) throws -> Bool {
        guard let type else { return false }
        guard let text = type.scalar else { throw incompleteOnlineList }
        let number: Int
        if text.utf8.allSatisfy({ (48...57).contains($0) }), let value = Int(text) {
            number = value
        } else {
            do { number = try JSONDecoder().decode(Int.self, from: Data(text.utf8)) }
            catch { throw incompleteOnlineList }
        }
        guard number > 0 else { throw incompleteOnlineList }
        return number == 2
    }

    static func checkStatus(_ node: LegacyJSON, required: Bool = false) throws {
        if let status = node["status"], status.scalar != "1" {
            throw PlatformError.invalidResponse("酷狗列表请求失败")
        }
        let codes = ["error_code", "errcode", "err_code"].compactMap { node[$0] }
        guard (!required || !codes.isEmpty), codes.allSatisfy({ $0.scalar == "0" }) else {
            throw PlatformError.invalidResponse("酷狗列表请求失败")
        }
    }

    private static func confirm<T: Equatable>(_ value: T?, against known: inout T?) throws {
        guard let value else { return }
        if let known, known != value { throw incompleteOnlineList }
        known = value
    }

    /// 筛选候选与最终校验共用同一套别名。不能用第一个非空字段掩盖另一个字段的冲突。
    static func identifier(_ node: LegacyJSON, keys: [String]) throws -> String? {
        var id: String?
        for key in keys where node[key] != nil {
            try confirm(node.require(key), against: &id)
        }
        return id
    }

    mutating func bind(globalID: String? = nil, listID: String? = nil, specialID: String? = nil) throws {
        try Self.confirm(globalID, against: &self.globalID)
        try Self.confirm(listID, against: &self.listID)
        try Self.confirm(specialID, against: &self.specialID)
    }

    mutating func check(_ nodes: [LegacyJSON?], page: Int = 1) throws {
        for case let node? in nodes {
            try Self.checkStatus(node)
            try node.validatePage("page", page)
            for key in ["total", "count", "songcount", "song_count", "songnum", "song_num", "total_song_num",
                        "total_song_count", "total_count", "songCount", "totalCount", "songNum", "totalSongCount", "totalSongNum"] {
                try Self.confirm(node.optionalCount(key), against: &total)
            }
            try bind(globalID: Self.identifier(node, keys: Self.globalKeys),
                     listID: Self.identifier(node, keys: ["listid"]),
                     specialID: Self.identifier(node, keys: ["specialid"]))
        }
    }

    /// 只在 info 表示歌单元信息的接口使用，明细中的 info 是歌曲数组。
    mutating func checkMetadata(_ node: LegacyJSON, envelope: LegacyJSON? = nil) throws {
        try check([envelope, node])
        if let candidates = node["info"]?.elements {
            _ = try select(candidates, page: 1)
        } else {
            try check([node["info"]])
        }
    }

    /// 单条旧响应允许省略身份。多条候选必须明确且唯一地匹配目标，不能按返回顺序猜测。
    mutating func select(_ candidates: [LegacyJSON], page: Int) throws -> LegacyJSON {
        // 只有按 listid 寻址的候选才把 id 视为 listid。转接和酷狗码中的 id 另有含义。
        let listKeys = listID == nil ? ["listid"] : ["listid", "id"]
        let identities = try candidates.map { item in
            (global: try Self.identifier(item, keys: Self.globalKeys),
             list: try Self.identifier(item, keys: listKeys),
             special: try Self.identifier(item, keys: ["specialid"]))
        }
        guard let index = identities.firstIndex(where: { row in
            if identities.count == 1 { return true }
            if let globalID { return row.global == globalID }
            return listID != nil && row.list == listID
        }) else { throw incompleteOnlineList }

        // 目标行可能首次提供其他编号。补齐身份后再与所有行比较，包括先于目标返回的行。
        let selected = identities[index]
        try bind(globalID: selected.global, listID: selected.list, specialID: selected.special)
        for (other, row) in identities.enumerated() where other != index {
            if (globalID != nil && row.global == globalID) ||
                (listID != nil && row.list == listID) ||
                (specialID != nil && row.special == specialID) { throw incompleteOnlineList }
        }
        try check([candidates[index]], page: page)
        return candidates[index]
    }
}
