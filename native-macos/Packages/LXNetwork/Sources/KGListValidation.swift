import LXDomain

/// 只合并指向同一歌单的字段。分页、转接和备用请求都必须遵守已经确认的总数与身份。
struct KGListValidation {
    static let globalKeys = ["global_collection_id", "global_specialid"]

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
        var selected: LegacyJSON?
        for item in candidates {
            let global = try Self.identifier(item, keys: Self.globalKeys)
            let list = try Self.identifier(item, keys: listKeys)
            let special = try Self.identifier(item, keys: ["specialid"])
            if candidates.count > 1 {
                let matchesList = listID != nil && list == listID
                let matchesTarget = globalID.map { $0 == global } ?? matchesList
                guard matchesTarget else {
                    // 主编号未命中但次级编号指向目标时，无法将此行安全排除。
                    if matchesList || (specialID != nil && special == specialID) { throw incompleteOnlineList }
                    continue
                }
            }
            guard selected == nil else { throw incompleteOnlineList }
            selected = item
        }
        guard let selected else { throw incompleteOnlineList }
        try bind(listID: Self.identifier(selected, keys: listKeys))
        try check([selected], page: page)
        return selected
    }
}
