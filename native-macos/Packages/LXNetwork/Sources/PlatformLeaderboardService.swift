import Foundation
import LXDomain

public struct PlatformLeaderboardService: Sendable {
    private let transport: any PlatformHTTPTransport
    private let bridge: any PlatformJSBridge
    private let fullFetchTimeout: TimeInterval

    public init(transport: any PlatformHTTPTransport = URLSessionPlatformTransport(), bridge: any PlatformJSBridge,
                fullFetchTimeout: TimeInterval = 10) {
        self.transport = transport
        self.bridge = bridge
        self.fullFetchTimeout = fullFetchTimeout
    }

    public func getLeaderboards(platform: PlatformID) async throws -> [LeaderboardInfo] {
        let runtime = PlatformRuntime(id: platform, transport: transport, bridge: bridge)
        return try await runtime.decode("boards", Data("{}".utf8))
    }

    public func getLeaderboardTracks(platform: PlatformID, boardId: String, page: Int = 1,
                                     limit: Int = 100) async throws -> LeaderboardPage {
        let request = try PlatformPage(page, limit)
        let result = try await load(platform, boardId, page: request, limit: limit)
        return LeaderboardPage(source: platform, boardId: boardId, list: result.list, page: page,
                               limit: result.pageSize ?? limit, total: result.total)
    }

    public func getAllLeaderboardTracks(platform: PlatformID, boardId: String,
                                        limit: Int = 100) async throws -> [PlatformTrack] {
        try await PlatformRuntime.fullFetch(timeout: fullFetchTimeout) { deadline in
            try await load(platform, boardId, page: nil, limit: limit, deadline: deadline).checked(for: platform).list
        }
    }

    public func getLeaderboards(platform: String) async throws -> [LeaderboardInfo] {
        try await getLeaderboards(platform: onlinePlatform(platform))
    }

    public func getLeaderboardTracks(platform: String, boardId: String, page: Int = 1,
                                     limit: Int = 100) async throws -> LeaderboardPage {
        try await getLeaderboardTracks(platform: onlinePlatform(platform), boardId: boardId, page: page, limit: limit)
    }

    public func getAllLeaderboardTracks(platform: String, boardId: String, limit: Int = 100) async throws -> [PlatformTrack] {
        try await getAllLeaderboardTracks(platform: onlinePlatform(platform), boardId: boardId, limit: limit)
    }

    private func load(_ platform: PlatformID, _ boardId: String, page: PlatformPage?, limit: Int,
                      deadline: ContinuousClock.Instant? = nil) async throws -> OnlineTracks {
        let prefix = platform.rawValue + "__"
        let id = boardId.hasPrefix(prefix) ? String(boardId.dropFirst(prefix.count)) : boardId
        guard id.isOnlineNumber, let number = Int(id), limit > 0 else {
            throw PlatformError.invalidResponse("榜单编号、来源或每页数量无效")
        }
        let runtime = PlatformRuntime(id: platform, transport: transport, bridge: bridge, deadline: deadline)
        switch platform {
        case .kw:
            let adapter = KWPlatformAdapter(transport: transport, bridge: bridge)
            return try await OnlineTracks.pages(page, limit: limit) { request in
                let input = try jsonData([
                    "uid": "", "devId": "", "sFrom": "kuwo_sdk", "user_type": "AP",
                    "carSource": "kwplayercar_ar_6.0.1.0_apk_keluze.apk", "id": id,
                    "pn": request.page - 1, "rn": request.limit
                ])
                let query = try await adapter.wbdEncode(.platformJSON(input))
                let response = try await runtime.send("https://wbd.kuwo.cn/api/bd/bang/bang_info?" + query)
                let body = try await adapter.wbdDecode(jsonString(response.body))
                try body.success()
                let data = try body.field("data")
                try body.validateTarget(id, keys: "bangid")
                try body.validateDeclaredCount("pn", request.page - 1)
                try data.validateTarget(id, keys: "id", "bangid")
                try data.validateDeclaredCount("pn", request.page - 1)
                let total = try data.countValue("total")
                try body.validateDeclaredCount("total", total)
                return try await OnlineTracks(list: runtime.contentTracks(data.list("musiclist"), board: true),
                                              total: total, pageSize: data.optionalCount("rn"))
            }
        case .kg:
            return try await OnlineTracks.pages(page, limit: limit) { request in
                let body = try await runtime.json("http://mobilecdnbj.kugou.com/api/v3/rank/song?version=9108" +
                    "&ranktype=1&plat=0&pagesize=\(request.limit)&area_code=1&page=\(request.page)&rankid=\(id)&with_res_tag=0&show_portrait_mv=1")
                try KGListValidation.checkStatus(body, required: true)
                let data = try body.field("data")
                let total = try data.countValue("total")
                var validation = KGListValidation(total: total)
                try validation.check([body, data], page: request.page)
                for node in [body, data] {
                    try node.validateTarget(id, keys: "rankid")
                }
                return try await OnlineTracks(list: runtime.contentTracks(data.list("info"), board: true),
                                              total: total, pageSize: data.optionalCount("pagesize"))
            }
        case .tx:
            // 每次请求独立读取期次，整榜只读一次，避免跨期拼接。
            let index = try await runtime.send("https://c.y.qq.com/node/pc/wk_v15/top.html")
            let period: String = try await runtime.decode("period", jsonData(["html": jsonString(index.body), "id": id]))
            let payload = try jsonData([
                "toplist": ["module": "musicToplist.ToplistInfoServer", "method": "GetDetail",
                            "param": ["topid": number, "num": 300, "period": period]],
                "comm": ["uin": 0, "format": "json", "ct": 20, "cv": 1859]
            ])
            let body = try await runtime.json("https://u.y.qq.com/cgi-bin/musicu.fcg",
                                              headers: ["Content-Type": "application/json"], body: payload)
            try body.success("code", "0")
            let top = try body.field("toplist")
            if top["code"] != nil { try top.success("code", "0") }
            let data = try top.field("data")
            for node in [body, top, data] { try node.validateTarget(id, keys: "topId", "topid") }
            try data["data"]?.validateTarget(id, keys: "topId", "topid")
            let rows = try data.list("songInfoList")
            let counts = try [data.optionalCount("totalNum"), data["data"]?.optionalCount("totalNum")].compactMap { $0 }
            if page == nil {
                for node in [body, top] { try node.validateDeclaredCount("totalNum", rows.count) }
                guard !counts.isEmpty, counts.allSatisfy({ $0 == rows.count }),
                      (data["data"]?["song"]?.elements?.count ?? 0) <= rows.count else { throw incompleteOnlineList }
            }
            return try await OnlineTracks(list: runtime.contentTracks(page?.slice(rows) ?? rows, board: true),
                                          total: counts.first ?? rows.count)
        case .wy:
            let body = try await runtime.wyRequest("/v3/playlist/detail", jsonData(["id": id, "n": 100000, "p": 1]))
            return try await runtime.wyTracks(body, expectedID: id, page: page, limit: limit, board: true)
        case .mg:
            let body = try await runtime.json("https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/querycontentbyId.do?columnId=\(id)&needAll=0")
            try body.success("code", "000000")
            let data = try body.field("columnInfo")
            try body.validateTarget(id, keys: "columnId")
            try data.validateTarget(id, keys: "columnId")
            let rows = try data.list("contents")
            let declared = try data.optionalCount("totalCount")
            if page == nil {
                try body.validateDeclaredCount("totalCount", rows.count)
                guard let declared, declared == rows.count else { throw incompleteOnlineList }
            }
            let selected = try (page?.slice(rows) ?? rows).map { try $0.field("objectInfo") }
            return try await OnlineTracks(list: runtime.contentTracks(selected, board: true),
                                          total: declared ?? rows.count)
        }
    }
}

public actor LeaderboardSession {
    private let service: PlatformLeaderboardService
    private var request = OnlineRequest<LeaderboardPage>()
    private var target: (platform: PlatformID, boardId: String, page: Int, limit: Int)?
    public private(set) var current: LeaderboardPage?

    public init(service: PlatformLeaderboardService) { self.service = service }

    @discardableResult
    public func refresh() async throws -> LeaderboardPage {
        guard let target else { throw PlatformError.invalidResponse("没有可刷新的榜单") }
        return try await load(platform: target.platform, boardId: target.boardId, page: target.page, limit: target.limit)
    }

    @discardableResult
    public func load(platform: PlatformID, boardId: String, page: Int = 1, limit: Int = 100) async throws -> LeaderboardPage {
        if current?.source != platform || current?.boardId != boardId { current = nil }
        target = (platform, boardId, page, limit)
        let token = request.start { [service] in
            try await service.getLeaderboardTracks(platform: platform, boardId: boardId, page: page, limit: limit)
        }
        let outcome = await request.result()
        let result = try request.accept(outcome, for: token)
        current = result
        return result
    }

    public func close() {
        request.cancel()
        target = nil
        current = nil
    }
}
