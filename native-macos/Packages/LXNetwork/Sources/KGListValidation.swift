import LXDomain

/// 只合并指向同一歌单的字段。分页、转接和备用请求都必须遵守已经确认的总数与身份。
struct KGListValidation {
    var total: Int?
    var globalID: String?
    var listID: String?
    var specialID: String?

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
            for key in ["global_collection_id", "global_specialid"] where node[key] != nil {
                try Self.confirm(node.require(key), against: &globalID)
            }
            if node["listid"] != nil { try Self.confirm(node.require("listid"), against: &listID) }
            if node["specialid"] != nil { try Self.confirm(node.require("specialid"), against: &specialID) }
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
        let matches = candidates.filter { item in
            if candidates.count == 1 { return true }
            if let globalID { return item["global_collection_id"]?.scalar == globalID }
            if let listID { return (item["listid"] ?? item["id"])?.scalar == listID }
            return false
        }
        guard matches.count == 1, let selected = matches.first else { throw incompleteOnlineList }
        if let listID, let id = selected["listid"] ?? selected["id"], id.scalar != listID {
            throw incompleteOnlineList
        }
        try check([selected], page: page)
        return selected
    }
}
