import Foundation
import LXDomain
import Testing
@testable import LXNetwork

@Test("网易原始空页仅补查当前页一次，主查和补查签名解密后页码一致", arguments: [
    PlatformHTTPResponse(#"{"code":200,"data":{"resources":[],"totalCount":120}}"#),
    PlatformHTTPResponse(#"{"code":400,"message":"该页搜索结果空，请重试"}"#),
    PlatformHTTPResponse(#"{"code":400,"message":"该页搜索结果空，请重试"}"#, status: 400),
    PlatformHTTPResponse(#"{"code":200,"data":{"totalCount":0}}"#)
])
func wyEmpty(_ first: PlatformHTTPResponse) async throws {
    let f = try PlatformFixtures()
    let row = try f.node("input.search.wy.data.resources.0.baseInfo.simpleSongData")
    let cloud = PlatformHTTPResponse(#"{"code":200,"result":{"songCount":45,"songs":[\#(jsonString(row.bytes))]}}"#)
    let (service, http) = f.service([first, cloud])
    let result = try await service.searchMusic(.wy, query: "样曲", page: 3, limit: 20)
    #expect(result.page == 3 && result.limit == 20 && result.total == 45 && result.allPage == 3)
    #expect(result.list.map(\.songmid) == ["104"])
    let requests = await http.requests
    try #require(requests.count == 2)
    let wy = WYPlatformAdapter(transport: http, bridge: f.engine)
    for (index, request) in requests.enumerated() {
        #expect(request.url == "http://interface.music.163.com/eapi/batch" && request.method == "POST")
        let params = try #require(form(request)["params"])
        let payload = try await wy.eapiDecrypt(params).components(separatedBy: "-36cd479b6b5-")
        try #require(payload.count == 3)
        #expect(payload[0] == (index == 0 ? "/api/search/song/list/page" : "/api/cloudsearch/pc"))
        let values = try LegacyJSON(Data(payload[1].utf8))
        #expect(try values.require(index == 0 ? "keyword" : "s") == "样曲")
        #expect(try values.countValue("offset") == 40)
        #expect(try values.countValue("limit") == 20)
    }
}

@Test("网易异常歌手字段不影响本页其他歌曲")
func wyMixedSingers() async throws {
    let f = try PlatformFixtures()
    let valid = try f.node("input.search.wy.data.resources.0")
    let mixed = PlatformHTTPResponse("""
        {"code":200,"data":{"totalCount":2,"resources":[
          {"baseInfo":{"simpleSongData":{"id":103,"name":"样曲二","ar":"甲","privilege":{"id":103}}}},
          \(jsonString(valid.bytes))
        ]}}
        """)
    let (service, http) = f.service([mixed])
    let list = try await service.searchMusic(.wy, query: "样曲").list
    #expect(list.map(\.songmid) == ["103", "104"])
    #expect(list.map(\.singer) == ["", "甲"])
    #expect(await http.requests.count == 1)
}

@Test("网易二次空页结束、过滤后无候选不补查、定向匹配不强求总数")
func wyEmptyCloud() async throws {
    let f = try PlatformFixtures()
    let row = try f.node("input.search.wy.data.resources.0")
    let missingCount = PlatformHTTPResponse(#"{"code":200,"data":{"resources":[\#(jsonString(row.bytes))]}}"#)
    let (service, http) = f.service([
        .init(#"{"code":200,"data":{"resources":[]}}"#),
        .init(#"{"code":200,"result":{"songCount":0}}"#),
        .init(#"{"code":200,"data":{"resources":[{}],"totalCount":1}}"#),
        missingCount, missingCount
    ])
    #expect(try await service.searchMusic(.wy, query: "空").total == 0)
    #expect(try await service.searchMusic(.wy, query: "过滤").list.isEmpty)
    await #expect(throws: PlatformError.missingField("totalCount")) {
        try await service.searchMusic(.wy, query: "缺少总数")
    }
    let track = PlatformTrack(source: .tx, songmid: "X", name: "样曲", singer: "甲")
    #expect(try await service.findMusic(track, targetSource: .wy).map(\.songmid) == ["104"])
    #expect(await http.requests.count == 5)
}

@Test("网易 HTTP 和正文限流优先于空结果，补查也不吞掉限流")
func wyRateLimit() async throws {
    let f = try PlatformFixtures()
    let cases: [(PlatformHTTPResponse, Double?)] = [
        (.init("", status: 429), nil),
        (.init("稍后", status: 429, headers: ["retry-after": "2"]), 2),
        (.init("", status: 503, headers: ["Retry-After": "17"]), 17),
        (.init(#"{"code":"405","data":{"resources":[]}}"#), nil),
        (.init(#"{"code":429}"#, headers: ["ReTry-aFTer": "19"]), 19),
        (.init(#"{"code":400,"message":"搜索结果空，操作太频繁"}"#), nil),
        (.init(#"{"code":400,"message":"搜索结果空，访问频繁"}"#, status: 400), nil),
        (.init(#"{"code":405,"message":"搜索结果空"}"#, status: 400, headers: ["Retry-After": "21"]), 21),
        (.init(#"{"code":429}"#, status: 400), nil),
        (.init(#"{"code":200,"data":{"resources":[]},"msg":"访问过于频繁"}"#), nil)
    ]
    for (response, seconds) in cases {
        for cloud in [false, true] {
            let responses: [PlatformHTTPResponse] = cloud ? [.init(#"{"code":200,"data":{"resources":[]}}"#), response] : [response]
            let (service, http) = f.service(responses)
            await #expect(throws: PlatformError.rateLimited(retryAfterSeconds: seconds)) {
                try await service.searchMusic(.wy, query: "样曲")
            }
            #expect(await http.requests.count == responses.count)
        }
    }
}

@Test("拒绝缺字段、未知状态、空响应和不完整原始页，不把失败解释为空搜索")
func platformMalformed() async throws {
    let f = try PlatformFixtures()
    let cases: [(PlatformID, PlatformHTTPResponse, PlatformError)] = [
        (.kw, .init(""), .emptyResponse),
        (.kw, .init("非 JSON"), .invalidResponse("JSON 格式错误")),
        (.kw, .init(#"{"TOTAL":1}"#), .missingField("abslist")),
        (.kw, .init(#"{"TOTAL":1,"abslist":[{"MUSICRID":"MUSIC_12"}]}"#), .missingField("N_MINFO")),
        (.kg, .init(#"{"error_code":0,"data":{"lists":[]}}"#), .missingField("total")),
        (.tx, .init(#"{"code":0,"req":{"code":0,"data":{"meta":{"sum":1}}}}"#), .missingField("body.song.list")),
        (.wy, .init(#"{"code":200,"data":{"totalCount":2}}"#), .missingField("data.resources")),
        (.wy, .init(#"{"code":400,"message":"无法查询"}"#), .invalidResponse("网易搜索状态或列表无效")),
        (.wy, .init(#"{"code":400,"message":"参数错误"}"#, status: 400), .httpStatus(400, nil)),
        (.wy, .init(#"{"code":200,"data":{"resources":[]}}"#, status: 400), .httpStatus(400, nil)),
        (.wy, .init("无效", status: 400), .httpStatus(400, nil)),
        (.kw, .init(#"{"code":400,"message":"搜索结果空"}"#, status: 400), .httpStatus(400, nil)),
        (.wy, .init("", status: 503), .httpStatus(503, nil)),
        (.mg, .init(#"{"code":"000000","songResultData":{"totalCount":"1"}}"#), .missingField("resultList"))
    ]
    for (id, response, error) in cases {
        let (service, http) = f.service([response])
        await #expect(throws: error) { try await service.searchMusic(id, query: "样曲") }
        #expect(await http.requests.count == 1)
    }
    let (service, http) = f.service([])
    for platform in PlatformID.allCases {
        await #expect(throws: PlatformError.self) { try await service.searchMusic(platform, query: "样曲", page: 0) }
        await #expect(throws: PlatformError.self) { try await service.searchMusic(platform, query: "样曲", limit: 0) }
    }
    #expect(await http.requests.isEmpty)
}

@Test("跨平台匹配与旧版完整版本词、三轮筛选和九级优先级相同")
func findMusicRanks() throws {
    let f = try PlatformFixtures()
    #expect(PlatformFindMusic.matchToleranceSeconds == 5)
    #expect(try PlatformFindMusic.versionChars == f.node("output.versions").list("versionChars").compactMap(\.scalar))
    func track(_ row: LegacyJSON) throws -> PlatformTrack {
        let id = try #require(PlatformID(rawValue: row.require("source")))
        return try PlatformTrack(source: id, songmid: row.require("songmid"), name: row.require("name"),
                                 singer: row.require("singer"), albumName: row.require("albumName"), interval: row.require("interval"))
    }
    let original = try track(f.node("input.match.target"))
    let lists = try f.node("input.match").list("candidates").map { try $0.list("list").map(track) }
    let matches = PlatformFindMusic.match(original, lists: lists)
    let expected = try f.node("output").list("match").map(track)
    #expect(matches == expected)
    #expect(matches.map(\.songmid) == (1...9).map(String.init))
    let rounds = [matches[8], matches[7], matches[6]]
    #expect(PlatformFindMusic.match(original, lists: [rounds]) == [matches[6]])
    #expect(PlatformFindMusic.match(original, lists: [Array(rounds.prefix(2))]) == [matches[7]])
    #expect(PlatformFindMusic.match(original, lists: [[matches[8]]]) == [matches[8]])
    #expect(PlatformFindMusic.getIntv("1:02:03.45") == 3723)
    #expect(PlatformFindMusic.getIntv("--/--").isNaN)
    #expect(PlatformFindMusic.filterStr("（甲） !！/ [乙]、\"-,'&，") == "甲乙")
    #expect(PlatformFindMusic.filterStr("甲,乙，丙") == "甲乙丙")
    #expect(PlatformFindMusic.sortSingle("b；a|d,c") == "a、b、c、d")
    for version in ["LIVE", "Cover", "伴奏", "翻唱", "カバー", "라이브", "Remix", "Demo"] {
        var other = original
        other.name += "（\(version)）"
        #expect(PlatformFindMusic.match(original, lists: [[other]]).isEmpty)
        #expect(PlatformFindMusic.match(other, lists: [[original]]).isEmpty)
    }
}

private actor MatchCalls {
    var ids = Set<PlatformID>()
    func record(_ id: PlatformID) { ids.insert(id) }
}

private struct LocalMatchHTTP: PlatformHTTPTransport {
    let fixtures: PlatformFixtures

    func send(_ request: PlatformHTTPRequest) throws -> PlatformHTTPResponse {
        switch URL(string: request.url)?.host {
        case "search.kuwo.cn": try fixtures.fixed("input.search.kw")
        case "songsearch.kugou.com": try fixtures.fixed("input.search.kg")
        case "interface.music.163.com": try fixtures.fixed("input.search.wy")
        case "jadeite.migu.cn": try fixtures.fixed("input.search.mg")
        case "u.y.qq.com":
            PlatformHTTPResponse(#"{"code":0,"req":{"code":0,"data":{"meta":{"sum":1},"body":{"song":{"list":[{"title":"样曲","mid":"S01","singer":[{"name":"甲"}],"file":{"media_mid":"M01"}}]}}}}}"#)
        default: throw PlatformError.network("未预期的测试平台")
        }
    }
}

@Test("本地歌曲不指定在线来源即可搜索全部五个平台，指定目标时仅查目标")
func findLocalMusic() async throws {
    let f = try PlatformFixtures()
    let service = PlatformService(transport: LocalMatchHTTP(fixtures: f), bridge: f.engine)
    let local = PlatformFindMusic.Query(name: "样,曲", singer: "甲")
    let list = try await service.findMusic(local)
    #expect(Set(list.map(\.source)) == [.kw, .kg, .tx, .wy, .mg])
    #expect(list.count == 5)
    let targeted = try await service.findMusic(local, targetSource: .kg)
    #expect(targeted.map(\.source) == [.kg])
    let online = PlatformFindMusic.Query(name: "样,曲", singer: "甲", source: .kw)
    #expect(try await service.findMusic(online, targetSource: .kw).map(\.source) == [.kw])
}

@Test("并发找歌排除原平台和历史来源，单平台失败不影响顺序，定向搜索可指定原平台")
func findMusicDispatch() async throws {
    let original = PlatformTrack(source: .kw, songmid: "X", name: " 样曲 ", singer: "乙&甲", interval: "03:00")
    let calls = MatchCalls()
    let results = try await PlatformFindMusic.find(original) { platform, query, limit in
        await calls.record(platform)
        #expect(query == "样曲 乙&甲" && limit == 25)
        if platform == .kg { throw PlatformError.timeout }
        if platform == .tx { try await Task.sleep(for: .milliseconds(15)) }
        return [PlatformTrack(source: platform, songmid: "1", name: " 样曲 ", singer: " 甲、乙 ", interval: "03:05")]
    }
    #expect(await calls.ids == [.kg, .tx, .wy, .mg])
    #expect(results.map(\.source) == [.tx, .wy, .mg])
    #expect(results.allSatisfy { $0.singer == "甲、乙" && $0.name == "样曲" })
    let selected = try await PlatformFindMusic.find(original, targetSource: .kw) { id, _, _ in
        #expect(id == .kw)
        return [original]
    }
    #expect(selected.map(\.source) == [.kw])
}

@Test("子任务与调用方取消都终止匹配")
func findMusicCancelled() async throws {
    let original = PlatformTrack(source: .tx, songmid: "X", name: "样曲")
    await #expect(throws: CancellationError.self) {
        try await PlatformFindMusic.find(original) { id, _, _ in
            if id == .kg { throw CancellationError() }
            return []
        }
    }
    await #expect(throws: CancellationError.self) {
        try await PlatformFindMusic.find(original) { _, _, _ in throw PlatformError.cancelled }
    }
    let task = Task {
        try await PlatformFindMusic.find(original) { _, _, _ in
            try await Task.sleep(for: .seconds(5))
            return []
        }
    }
    task.cancel()
    await #expect(throws: CancellationError.self) { try await task.value }
}
