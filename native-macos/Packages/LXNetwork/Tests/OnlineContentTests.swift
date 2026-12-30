import Foundation
import LXDomain
import LXPlatformJS
import os
import Testing
@testable import LXNetwork

struct F03Fixtures {
    let raw: LegacyJSON
    let input: LegacyJSON
    let output: LegacyJSON
    let bridge = PlatformJSEngine()

    init(_ source: PlatformID) throws {
        let file = PlatformFixtures.sources.deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Tests/Compatibility/PlatformSDK/f03-golden-fixtures.json")
        raw = try LegacyJSON(Data(contentsOf: file))
        input = try raw.field("input").field(source.rawValue)
        output = try raw.field("output").field(source.rawValue)
    }

    func responses(_ key: String) throws -> [PlatformHTTPResponse] {
        try input.list(key).map { node in
            if let string = node.scalar { return PlatformHTTPResponse(string) }
            return PlatformHTTPResponse(body: node.bytes)
        }
    }

    /// 旧端没有原始节点、独立的数值播放量和发行提示，只对照黄金文件列出的全部字段。
    func compare(_ actual: some Encodable, _ key: String) throws {
        try compareNodes(LegacyJSON(JSONEncoder().encode(actual)), output.field(key), path: key)
    }

    private func compareNodes(_ actual: LegacyJSON, _ expected: LegacyJSON, path: String) throws {
        switch expected.value {
        case .object(let fields):
            for field in fields {
                try compareNodes(actual.field(field.key), field.value, path: path + "." + field.key)
            }
        case .array(let list):
            let values = try #require(actual.elements)
            #expect(values.count == list.count, "\(path)")
            for (index, pair) in zip(values, list).enumerated() {
                try compareNodes(pair.0, pair.1, path: "\(path)[\(index)]")
            }
        case .string(let value): #expect(actual.scalar == value, "\(path)")
        default: #expect(actual == expected, "\(path)")
        }
    }
}

/// 故意忽略任务取消，精确控制迟到响应到达的顺序。
actor F03Gate {
    private var start: CheckedContinuation<Void, Never>?
    private var pending: CheckedContinuation<Void, Never>?
    private var entered = false
    private(set) var cancelled = false

    func pause() async {
        entered = true
        start?.resume()
        start = nil
        await withCheckedContinuation { pending = $0 }
        cancelled = Task.isCancelled
    }

    func waitForStart() async {
        if !entered { await withCheckedContinuation { start = $0 } }
    }

    func release() {
        pending?.resume()
        pending = nil
    }
}

actor LateHTTP: PlatformHTTPTransport {
    let gate = F03Gate()
    private var responses: [PlatformHTTPResponse]
    private let delayedIndex: Int
    private let lateError: PlatformError?
    private(set) var requests = [PlatformHTTPRequest]()

    init(_ responses: [PlatformHTTPResponse], delayedIndex: Int = 0, lateError: PlatformError? = nil) {
        self.responses = responses
        self.delayedIndex = delayedIndex
        self.lateError = lateError
    }

    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        guard !responses.isEmpty else { throw PlatformError.emptyResponse }
        let response = responses.removeFirst()
        requests.append(request)
        if requests.count == delayedIndex + 1 {
            await gate.pause()
            if let lateError { throw lateError }
        }
        return response
    }
}

private actor BudgetHTTP: PlatformHTTPTransport {
    private var responses: [PlatformHTTPResponse]
    private let delay: Duration
    private(set) var timeouts = [TimeInterval]()

    init(_ responses: [PlatformHTTPResponse], delay: Duration = .milliseconds(10)) {
        self.responses = responses
        self.delay = delay
    }

    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        timeouts.append(request.timeout)
        guard !responses.isEmpty else { throw PlatformError.emptyResponse }
        try await Task.sleep(for: delay)
        return responses.removeFirst()
    }
}

@Suite("五平台在线内容")
struct OnlineContentTests {
    @Test("翻页在途刷新同一目标，榜单和歌单的迟到错误只通知取消")
    func refreshTarget() async throws {
        let kg = try F03Fixtures(.kg)
        let pages = try kg.responses("board")
        let http = LateHTTP(pages + [pages[1]], delayedIndex: 1, lateError: .timeout)
        let board = LeaderboardSession(service: .init(transport: http, bridge: kg.bridge))
        try await board.load(platform: .kg, boardId: "8888", page: 1, limit: 1)
        let second = Task { try await board.load(platform: .kg, boardId: "8888", page: 2, limit: 1) }
        await http.gate.waitForStart()
        let refreshed = try await board.refresh()
        await http.gate.release()
        await #expect(throws: CancellationError.self) { try await second.value }
        #expect(refreshed.page == 2 && refreshed.list.first?.songmid == "2")
        #expect(await http.requests.last?.url.contains("page=2&") == true)
        #expect(await board.current == refreshed)

        let kw = try F03Fixtures(.kw)
        let delayed = try LateHTTP(kw.responses("detail"), lateError: .httpStatus(500, nil))
        let lists = SongListSession(service: .init(transport: delayed, bridge: kw.bridge))
        let old = Task { try await lists.load(platform: .kw, id: "1", limit: 1) }
        await delayed.gate.waitForStart()
        let current = try await lists.load(platform: .kw, id: "2", page: 2, limit: 1)
        await delayed.gate.release()
        await #expect(throws: CancellationError.self) { try await old.value }
        #expect(await lists.current == current)
    }

    @Test("全量请求按同一截止时间递减，分页、备用和补查均继承剩余时间")
    func sharedBudget() async throws {
        let kg = try F03Fixtures(.kg)
        let boardHTTP = try BudgetHTTP(kg.responses("board"))
        let board = PlatformLeaderboardService(transport: boardHTTP, bridge: kg.bridge)
        _ = try await board.getAllLeaderboardTracks(platform: .kg, boardId: "8888", limit: 1)
        let boardTimes = await boardHTTP.timeouts
        try #require(boardTimes.count == 2)
        #expect(boardTimes[0] <= 10 && boardTimes[0] > boardTimes[1] && boardTimes[1] > 0)

        let backup = PlatformHTTPResponse(#"{"code":0,"req_1":{"code":0,"data":{"dirinfo":{"title":"备用"},"total_song_num":0,"songlist":[]}}}"#)
        let redirect = PlatformHTTPResponse("", status: 302, headers: ["Location": "https://y.qq.com/n/ryqq/playlist/42"])
        let txHTTP = BudgetHTTP([redirect, .init("", status: 502), backup])
        let tx = PlatformSongListService(transport: txHTTP, bridge: kg.bridge, fullFetchTimeout: 4)
        _ = try await tx.getAllSongListDetail(platform: .tx, id: "https://y.qq.com/s/test")
        let times = await txHTTP.timeouts
        try #require(times.count == 3)
        #expect(times[0] <= 4 && times[0] > times[1] && times[1] > times[2] && times[2] > 0)

        let kgHTTP = try BudgetHTTP(kg.responses("detail"))
        let lists = PlatformSongListService(transport: kgHTTP, bridge: kg.bridge, fullFetchTimeout: 4)
        _ = try await lists.getAllSongListDetail(platform: .kg, id: "id_42")
        let kgTimes = await kgHTTP.timeouts
        try #require(kgTimes.count == 2)
        #expect(kgTimes[0] <= 4 && kgTimes[0] > kgTimes[1] && kgTimes[1] > 0)
    }

    @Test("整单超时取消在途请求，不再进入备用")
    func fullFetchTimeout() async throws {
        let http = BudgetHTTP([.init("", status: 502)], delay: .seconds(2))
        let lists = PlatformSongListService(transport: http, bridge: PlatformJSEngine(), fullFetchTimeout: 0.1)
        await #expect(throws: PlatformError.timeout) { try await lists.getAllSongListDetail(platform: .tx, id: "42") }
        #expect(await http.timeouts.count <= 1)
    }

    @Test("QQ 缺发行编号仍可浏览，歌单、整榜和外部快照均拒收", arguments: ["", #","file":{}"#, #","file":{"media_mid":"  "}"#, #","file":{"media_mid":12}"#])
    func txRelease(_ suffix: String) async throws {
        let f = try F03Fixtures(.tx)
        let row = #"{"mid":"m","id":1,"title":"仍可展示"\#(suffix)}"#
        let detail = PlatformHTTPResponse(#"{"code":0,"subcode":0,"cdlist":[{"dissname":"单","songnum":1,"songlist":[\#(row)]}]}"#)
        let board = PlatformHTTPResponse(#"{"code":0,"toplist":{"data":{"totalNum":1,"songInfoList":[\#(row)]}}}"#)
        let period = try f.responses("board")[0]
        let http = FixedPlatformHTTP([detail, detail, period, board, period, board])
        let lists = PlatformSongListService(transport: http, bridge: f.bridge)
        let boards = PlatformLeaderboardService(transport: http, bridge: f.bridge)
        let page = try await lists.getSongListDetail(platform: .tx, id: "42")
        #expect(page.list.first?.name == "仍可展示")
        #expect(throws: SourceListError.incompleteRemote) { try SourceListRemote(tracks: page.list, total: 1) }
        await #expect(throws: incompleteOnlineList) { try await lists.getAllSongListDetail(platform: .tx, id: "42") }
        let top = try await boards.getLeaderboardTracks(platform: .tx, boardId: "4")
        #expect(top.list.first?.songmid == "m")
        await #expect(throws: incompleteOnlineList) { try await boards.getAllLeaderboardTracks(platform: .tx, boardId: "4") }
    }

    @Test("QQ 主接口损坏不走备用，明确业务失败才切换，备用必须声明总数")
    func txFallbackIntegrity() async throws {
        let malformed = ["[]", "{}", "null", #""错误""#].map { value in
            PlatformHTTPResponse(#"{"code":0,"subcode":0,"cdlist":\#(value)}"#)
        } + [PlatformHTTPResponse(#"{"code":0}"#)]
        let unavailable = PlatformHTTPResponse(#"{"code":0,"subcode":1}"#)
        let missing = PlatformHTTPResponse(#"{"code":0,"req_1":{"code":0,"data":{"dirinfo":{"title":"备用","songnum":1},"songlist":[{"mid":"m","title":"曲","file":{"media_mid":"ok"}}]}}}"#)
        let http = FixedPlatformHTTP(malformed + [unavailable, missing])
        let lists = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
        for _ in malformed {
            await #expect(throws: PlatformError.self) { try await lists.getAllSongListDetail(platform: .tx, id: "42") }
        }
        #expect(await http.requests.count == malformed.count)
        await #expect(throws: incompleteOnlineList) { try await lists.getAllSongListDetail(platform: .tx, id: "42") }
        #expect(await http.requests.filter { $0.url.contains("musicu.fcg") }.count == 1)
    }

    @Test("网易业务限流同时识别两种提示字段和 HTTP 等待时间")
    func wyRateLimit() async throws {
        let inputs = [#"{"code":200,"msg":"请求频繁"}"#, #"{"code":500,"message":"操作过于频繁"}"#, #"{"code":429}"#]
        let http = FixedPlatformHTTP(inputs.map { PlatformHTTPResponse($0, headers: ["Retry-After": "17"]) })
        let service = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
        for _ in inputs {
            await #expect(throws: PlatformError.rateLimited(retryAfterSeconds: 17)) {
                try await service.getAllSongListDetail(platform: .wy, id: "42")
            }
        }
    }

    @Test("旧版目录、分页和整榜", arguments: PlatformID.allCases)
    func boards(_ platform: PlatformID) async throws {
        let f = try F03Fixtures(platform)
        let board = try platform.rawValue + "__" + f.input.require("bangid")
        let rows = try f.responses("board")
        var single = rows
        var full = rows
        if platform == .kw || platform == .kg { single = [rows[1]] }
        if platform == .wy {
            let data = try f.input.list("board")[1]
            let songs = try data.list("songs")
            let privileges = try data.list("privileges")
            let batches = (0...1).map { index in
                PlatformHTTPResponse(#"{"code":200,"songs":[\#(jsonString(songs[index].bytes))],"privileges":[\#(jsonString(privileges[1-index].bytes))]}"#)
            }
            single = [rows[0], batches[1]]
            full = [rows[0]] + batches
        }
        let http = FixedPlatformHTTP(single + full)
        let service = PlatformLeaderboardService(transport: http, bridge: f.bridge)
        try await f.compare(service.getLeaderboards(platform: platform), "directory")
        let page = try await service.getLeaderboardTracks(platform: platform, boardId: board, page: 2, limit: 1)
        #expect(page.page == 2 && page.total == 2 && page.allPage == 2)
        #expect(page.boardId == board && page.source == platform)
        let all = try await service.getAllLeaderboardTracks(platform: platform, boardId: board, limit: 1)
        try f.compare(all, "board")
        #expect(page.list.map(\.songmid) == [all[1].songmid])
        let requests = await http.requests
        #expect(requests.count == single.count + full.count)
        if platform == .kw { #expect(requests[0].url.contains("&sign=")) }
        if platform == .kg { #expect(requests[0].url.contains("page=2&rankid=8888")) }
        if platform == .tx {
            let payload = try LegacyJSON(#require(requests[1].body))
            #expect(payload["toplist"]?["param"]?["period"]?.scalar == "2030")
        }
    }

    @Test("分类、热门标签、排序和第二页", arguments: PlatformID.allCases)
    func lists(_ platform: PlatformID) async throws {
        let f = try F03Fixtures(platform)
        let http = try FixedPlatformHTTP(f.responses("tags") + f.responses("lists"))
        let service = PlatformSongListService(transport: http, bridge: f.bridge)
        try f.compare(service.getSongListSorts(platform: platform), "sorts")
        try await f.compare(service.getSongListTags(platform: platform), "tags")
        let page = try await service.getSongLists(platform: platform, sortId: f.input.require("sort"),
                                                   tagId: f.input.require("tag"), page: 2, limit: 1)
        try f.compare(page.list, "lists")
        #expect(page.page == 2)
        let total = try f.output.countValue("total")
        #expect(page.total == total && page.allPage == pageCount(total, page.limit))
        if platform != .mg { #expect(page.list.first?.playCount == 12555) }
    }

    @Test("详情按页与全量结果对齐", arguments: PlatformID.allCases)
    func detail(_ platform: PlatformID) async throws {
        let f = try F03Fixtures(platform)
        let id = try f.input.require("id")
        let rows = try f.responses("detail")
        var single = rows
        var full = rows
        switch platform {
        case .kw: single = [rows[1]]
        case .mg:
            single = [rows[2], rows[1]]
            full = [rows[0], rows[2], rows[1]]
        case .kg:
            let second = try f.input.list("detail")[1].list("data")[1]
            single = [rows[0], .init(#"{"errcode":0,"data":[\#(jsonString(second.bytes))]}"#)]
        default: break
        }
        let http = FixedPlatformHTTP(single + full)
        let service = PlatformSongListService(transport: http, bridge: f.bridge)
        let page = try await service.getSongListDetail(platform: platform, id: id, page: 2, limit: 1)
        let all = try await service.getAllSongListDetail(platform: platform, id: id, limit: 1)
        #expect(page.page == 2 && page.allPage == 2 && page.total == all.total)
        #expect(all.list.count == all.total && all.total == 2)
        #expect(page.list.map(\.songmid) == [all.list[1].songmid])
        try f.compare(all.info, "info")
        try f.compare(all.list, "tracks")
        #expect(await http.requests.count == single.count + full.count)
    }

    @Test("排行榜拒收空中间页、重复页、总数漂移和失败页")
    func incompleteBoards() async throws {
        let f = try F03Fixtures(.kg)
        let first = try f.responses("board")[0]
        for last in [PlatformHTTPResponse(#"{"errcode":0,"data":{"total":2,"info":[]}}"#),
                     .init(#"{"errcode":0,"data":{"total":3,"info":[{"audio_id":2,"hash":"v","songname":"曲"}]}}"#),
                     .init(#"{"errcode":0,"data":{"total":2,"info":[{"audio_id":1,"hash":"h1","songname":"曲"}]}}"#),
                     .init("", status: 502)] {
            let service = PlatformLeaderboardService(transport: FixedPlatformHTTP([first, last]), bridge: f.bridge)
            await #expect(throws: PlatformError.self) {
                try await service.getAllLeaderboardTracks(platform: .kg, boardId: "8888", limit: 1)
            }
        }
    }

    @Test("歌单首个响应确认实际页宽，后续页宽不得变化")
    func adjustedWidth() async throws {
        let f = try F03Fixtures(.kw)
        let rows = try f.responses("detail")
        let changed = PlatformHTTPResponse(#"{"result":"ok","rn":2,"title":"歌单","total":2,"musiclist":[{"id":2,"name":"曲"}]}"#)
        let http = FixedPlatformHTTP(rows + [rows[0], changed])
        let service = PlatformSongListService(transport: http, bridge: f.bridge)
        let result = try await service.getAllSongListDetail(platform: .kw, id: "42", limit: 100)
        try f.compare(result.list, "tracks")
        let calls = await http.requests
        #expect(calls[1].url.contains("&pn=1&rn=1&"))
        await #expect(throws: incompleteOnlineList) {
            try await service.getAllSongListDetail(platform: .kw, id: "42", limit: 100)
        }
    }

    @Test("调用者取消刷新，仍保留同一榜单的成功页")
    func cancelRefresh() async throws {
        let f = try F03Fixtures(.kg)
        let http = try LateHTTP(f.responses("board"))
        let session = LeaderboardSession(service: .init(transport: http, bridge: f.bridge))
        let task = Task { try await session.load(platform: .kg, boardId: "8888", limit: 1) }
        await http.gate.waitForStart()
        task.cancel()
        await http.gate.release()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(await http.gate.cancelled)
        #expect(await session.current == nil)
        let saved = try await session.load(platform: .kg, boardId: "8888", page: 2, limit: 1)
        await #expect(throws: PlatformError.emptyResponse) { try await session.refresh() }
        #expect(await session.current == saved)
    }

    @Test("QQ 允许浏览但拒收冲突的多份总数与缺失的歌曲明细")
    func txCountConflicts() async throws {
        let f = try F03Fixtures(.tx)
        let period = try f.responses("board")[0]
        let invalid = PlatformHTTPResponse(#"{"code":0,"toplist":{"data":{"songInfoList":[],"totalNum":0,"data":{"song":[{}]}}}}"#)
        let board = PlatformLeaderboardService(transport: FixedPlatformHTTP([period, invalid]), bridge: f.bridge)
        await #expect(throws: incompleteOnlineList) { try await board.getAllLeaderboardTracks(platform: .tx, boardId: "4") }
        let conflict = PlatformHTTPResponse(#"{"code":0,"subcode":0,"cdlist":[{"dissname":"歌单","songnum":2,"total_song_num":0,"songlist":[]}]}"#)
        let empty = PlatformHTTPResponse(#"{"code":0,"subcode":0,"cdlist":[{"dissname":"歌单","songnum":0,"songlist":[]}]}"#)
        let service = PlatformSongListService(transport: FixedPlatformHTTP([conflict, conflict, empty]), bridge: f.bridge)
        let page = try await service.getSongListDetail(platform: .tx, id: "42")
        #expect(page.list.isEmpty)
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .tx, id: "42") }
        let result = try await service.getAllSongListDetail(platform: .tx, id: "42")
        #expect(result.total == 0 && result.list.isEmpty)
    }

    @Test("分页歌单中断、重复歌曲和权限缺失均不返回残缺结果")
    func incompleteDetail() async throws {
        let kw = try F03Fixtures(.kw)
        let first = try kw.responses("detail")[0]
        for last in [PlatformHTTPResponse("", status: 500), .init(#"{"result":"ok","title":"歌单","total":2,"musiclist":[]}"#),
                     .init(#"{"result":"ok","title":"歌单","total":2,"musiclist":[{"id":1,"name":"重复"}]}"#)] {
            let service = PlatformSongListService(transport: FixedPlatformHTTP([first, last]), bridge: kw.bridge)
            await #expect(throws: PlatformError.self) { try await service.getAllSongListDetail(platform: .kw, id: "42", limit: 1) }
        }
        let data = PlatformHTTPResponse(#"{"code":200,"playlist":{"trackIds":[{"id":1}],"name":"歌单"},"privileges":[]}"#)
        let missing = PlatformHTTPResponse(#"{"code":200,"songs":[{"id":1}],"privileges":[]}"#)
        let wy = PlatformSongListService(transport: FixedPlatformHTTP([data, missing]), bridge: kw.bridge)
        await #expect(throws: incompleteOnlineList) { try await wy.getAllSongListDetail(platform: .wy, id: "42") }
        let partial = PlatformHTTPResponse(#"{"code":200,"playlist":{"name":"单","trackCount":2,"trackIds":[{"id":1},{"id":2}],"tracks":[{"id":1}]},"privileges":[{"id":1}]}"#)
        let f = try F03Fixtures(.wy)
        let complete = try FixedPlatformHTTP([partial, f.responses("board")[1]])
        let service = PlatformSongListService(transport: complete, bridge: f.bridge)
        let all = try await service.getAllSongListDetail(platform: .wy, id: "42")
        try f.compare(all.list, "tracks")
    }

    @Test("迟到榜单和歌单不能覆盖新页，底层收到取消")
    func generations() async throws {
        let f = try F03Fixtures(.kg)
        let http = try LateHTTP(f.responses("board"))
        let board = LeaderboardSession(service: .init(transport: http, bridge: f.bridge))
        let old = Task { try await board.load(platform: .kg, boardId: "6666", limit: 1) }
        await http.gate.waitForStart()
        let next = try await board.load(platform: .kg, boardId: "8888", page: 2, limit: 1)
        await http.gate.release()
        await #expect(throws: CancellationError.self) { try await old.value }
        #expect(await board.current == next)
        #expect(await http.gate.cancelled)
        let kw = try F03Fixtures(.kw)
        let delayed = try LateHTTP(kw.responses("detail"))
        let songs = SongListSession(service: .init(transport: delayed, bridge: kw.bridge))
        let previous = Task { try await songs.load(platform: .kw, id: "41", limit: 1) }
        await delayed.gate.waitForStart()
        let current = try await songs.load(platform: .kw, id: "42", page: 2, limit: 1)
        await delayed.gate.release()
        await #expect(throws: CancellationError.self) { try await previous.value }
        #expect(await songs.current == current)
        await songs.close()
        #expect(await songs.current == nil)
    }

    @Test("历史平台与非法分页不发请求")
    func invalidRequests() async throws {
        let http = FixedPlatformHTTP()
        let boards = PlatformLeaderboardService(transport: http, bridge: PlatformJSEngine())
        let lists = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
        for source in ["xm", "bd"] {
            await #expect(throws: PlatformError.unsupportedLegacyPlatform(source)) { try await boards.getLeaderboards(platform: source) }
            await #expect(throws: PlatformError.unsupportedLegacyPlatform(source)) { try await lists.getSongListTags(platform: source) }
        }
        await #expect(throws: PlatformError.self) { try await boards.getLeaderboardTracks(platform: .kw, boardId: "kg__4") }
        await #expect(throws: PlatformError.self) { try await lists.getSongListDetail(platform: .kw, id: "1", page: .max, limit: 3) }
        #expect(await http.requests.isEmpty)
    }

    @Test("缺少独立声明总数时允许浏览但拒收全量结果")
    func missingDeclaredTotals() async throws {
        let wyFixture = try F03Fixtures(.wy)
        let wyNoCount = PlatformHTTPResponse(#"{"code":200,"playlist":{"name":"单","trackIds":[{"id":1}],"tracks":[{"id":1,"name":"曲1","ar":[{"name":"甲"}],"al":{"name":"专","id":8},"dt":125000}]},"privileges":[{"id":1}]}"#)
        let wyService = PlatformSongListService(transport: FixedPlatformHTTP([wyNoCount, wyNoCount]), bridge: wyFixture.bridge)
        #expect(try await wyService.getSongListDetail(platform: .wy, id: "42").list.count == 1)
        await #expect(throws: incompleteOnlineList) { try await wyService.getAllSongListDetail(platform: .wy, id: "42") }

        let txFixture = try F03Fixtures(.tx)
        let txNoCount = PlatformHTTPResponse(#"{"code":0,"subcode":0,"cdlist":[{"dissname":"单","songlist":[{"id":1,"mid":"s1","title":"曲1","album":{"name":"专","mid":"a8"},"singer":[{"name":"甲"}],"interval":125,"file":{"media_mid":"m1"}}]}]}"#)
        let txService = PlatformSongListService(transport: FixedPlatformHTTP([txNoCount, txNoCount]), bridge: txFixture.bridge)
        #expect(try await txService.getSongListDetail(platform: .tx, id: "42").list.count == 1)
        await #expect(throws: incompleteOnlineList) { try await txService.getAllSongListDetail(platform: .tx, id: "42") }

        let mgFixture = try F03Fixtures(.mg)
        let mgNoCount = PlatformHTTPResponse(#"{"code":"000000","columnInfo":{"contents":[{"objectInfo":{"songId":"1","copyrightId":"c1","songName":"曲1","album":"专","albumId":8,"length":"00:02:05","artists":[{"name":"甲"}]}}]}}"#)
        let mgBoard = PlatformLeaderboardService(transport: FixedPlatformHTTP([mgNoCount, mgNoCount]), bridge: mgFixture.bridge)
        #expect(try await mgBoard.getLeaderboardTracks(platform: .mg, boardId: "1").list.count == 1)
        await #expect(throws: incompleteOnlineList) { try await mgBoard.getAllLeaderboardTracks(platform: .mg, boardId: "1") }
    }

    private final class HangingTransport: PlatformHTTPTransport, Sendable {
        private struct State {
            var calls = 0
            var entered = false
            var exited = false
            var aborted = false
            var released = false
            var enterWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
            var exitWaiters: [UUID: CheckedContinuation<Bool, Never>] = [:]
            var releaseContinuation: CheckedContinuation<Void, Never>?
        }
        private let lateResponse: PlatformHTTPResponse
        private let state = OSAllocatedUnfairLock(initialState: State())

        init(lateResponse: PlatformHTTPResponse = PlatformHTTPResponse("", status: 502)) {
            self.lateResponse = lateResponse
        }

        var calls: Int { state.withLock { $0.calls } }

        func abortWaiters() {
            let (enters, exits) = state.withLock { slot -> ([CheckedContinuation<Bool, Never>], [CheckedContinuation<Bool, Never>]) in
                slot.aborted = true
                defer {
                    slot.enterWaiters.removeAll()
                    slot.exitWaiters.removeAll()
                }
                return (Array(slot.enterWaiters.values), Array(slot.exitWaiters.values))
            }
            for waiter in enters { waiter.resume(returning: false) }
            for waiter in exits { waiter.resume(returning: false) }
        }

        func waitEntered(timeout: Duration = .seconds(5)) async -> Bool {
            let id = UUID()
            let timer = Task { [state] in
                do { try await Task.sleep(for: timeout) } catch { return }
                let waiter = state.withLock { $0.enterWaiters.removeValue(forKey: id) }
                waiter?.resume(returning: false)
            }
            defer { timer.cancel() }
            return await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    let immediate = state.withLock { slot -> Bool? in
                        if slot.entered { return true }
                        if slot.aborted || Task.isCancelled { return false }
                        slot.enterWaiters[id] = continuation
                        return nil
                    }
                    if let immediate { continuation.resume(returning: immediate) }
                }
            } onCancel: {
                let waiter = state.withLock { $0.enterWaiters.removeValue(forKey: id) }
                waiter?.resume(returning: false)
            }
        }

        func releaseAndWaitExit(timeout: Duration = .seconds(5)) async -> Bool {
            let (pending, shouldWait) = state.withLock { slot -> (CheckedContinuation<Void, Never>?, Bool) in
                slot.released = true
                let cont = slot.releaseContinuation
                slot.releaseContinuation = nil
                return (cont, slot.entered && !slot.exited)
            }
            pending?.resume()
            guard shouldWait else { return true }
            let id = UUID()
            let timer = Task { [state] in
                do { try await Task.sleep(for: timeout) } catch { return }
                let waiter = state.withLock { $0.exitWaiters.removeValue(forKey: id) }
                waiter?.resume(returning: false)
            }
            defer { timer.cancel() }
            return await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    let immediate = state.withLock { slot -> Bool? in
                        if slot.exited { return true }
                        if Task.isCancelled { return false }
                        slot.exitWaiters[id] = continuation
                        return nil
                    }
                    if let immediate { continuation.resume(returning: immediate) }
                }
            } onCancel: {
                let waiter = state.withLock { $0.exitWaiters.removeValue(forKey: id) }
                waiter?.resume(returning: false)
            }
        }

        func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
            let waiters = state.withLock { slot -> [CheckedContinuation<Bool, Never>] in
                slot.calls += 1
                slot.entered = true
                defer { slot.enterWaiters.removeAll() }
                return Array(slot.enterWaiters.values)
            }
            for waiter in waiters { waiter.resume(returning: true) }
            // 故意忽略取消，直至测试显式放行。
            await withCheckedContinuation { continuation in
                let shouldResume = state.withLock { slot -> Bool in
                    if slot.released { return true }
                    slot.releaseContinuation = continuation
                    return false
                }
                if shouldResume { continuation.resume() }
            }
            let exitWaiters = state.withLock { slot -> [CheckedContinuation<Bool, Never>] in
                slot.exited = true
                defer { slot.exitWaiters.removeAll() }
                return Array(slot.exitWaiters.values)
            }
            for waiter in exitWaiters { waiter.resume(returning: true) }
            return lateResponse
        }
    }

    @Test("已进入非协作慢传输后在总超时预算内立即返回 timeout 且迟到 HTTP 502 不触发备用请求")
    func uncooperativeTimeoutAfterEnteringTransport() async throws {
        let transport = HangingTransport(lateResponse: PlatformHTTPResponse("", status: 502))
        let service = PlatformSongListService(transport: transport, bridge: PlatformJSEngine(), fullFetchTimeout: 0.3)
        let fetch = Task {
            defer { transport.abortWaiters() }
            return try await service.getAllSongListDetail(platform: .tx, id: "42")
        }
        let entered = await transport.waitEntered(timeout: .seconds(5))
        #expect(entered)
        #expect(transport.calls == 1)
        // 传输仍处于挂起状态，若未独立结算则会一直阻塞此处。
        await #expect(throws: PlatformError.timeout) {
            try await fetch.value
        }
        let exited = await transport.releaseAndWaitExit(timeout: .seconds(5))
        #expect(exited)
        try await Task.sleep(for: .milliseconds(30))
        #expect(transport.calls == 1)
    }

    @Test("未进入传输前预算已耗尽时直接返回 timeout，等待器不挂起且不发起请求")
    func zeroBudgetTimeoutBeforeTransport() async throws {
        let transport = HangingTransport()
        let service = PlatformSongListService(transport: transport, bridge: PlatformJSEngine(), fullFetchTimeout: 0)
        let fetch = Task {
            defer { transport.abortWaiters() }
            return try await service.getAllSongListDetail(platform: .tx, id: "42")
        }
        let entered = await transport.waitEntered(timeout: .seconds(1))
        #expect(!entered)
        await #expect(throws: PlatformError.timeout) {
            try await fetch.value
        }
        let exited = await transport.releaseAndWaitExit(timeout: .seconds(1))
        #expect(exited)
        #expect(transport.calls == 0)
    }

    @Test("等待传输进入的任务被提前取消时立即返回而不挂起")
    func cancelledWaitEnteredReturnsImmediately() async throws {
        let transport = HangingTransport()
        let waiter = Task { await transport.waitEntered(timeout: .seconds(30)) }
        try await Task.sleep(for: .milliseconds(20))
        waiter.cancel()
        let entered = await waiter.value
        #expect(!entered)
        #expect(transport.calls == 0)
    }
}
