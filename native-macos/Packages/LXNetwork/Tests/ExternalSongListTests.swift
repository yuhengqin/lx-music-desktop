import Foundation
import LXDomain
import LXPlatformJS
import Testing
@testable import LXNetwork

@Suite("外部歌单")
struct ExternalSongListTests {
    @Test("酷狗普通页 HTML 声明总数与曲目数不符时禁止写入")
    func specialCount() async throws {
        let formats = [#"songcount:"2""#, #""song_count":2"#, "total: 2", "songnum: 0"]
        let http = FixedPlatformHTTP(formats.map { field in
            .init(#"global = { name:"普通单", \#(field) }; global.data = [{"hash":"h1"}];"#)
        })
        let lists = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
        for _ in formats {
            await #expect(throws: incompleteOnlineList) { try await lists.getAllSongListDetail(platform: .kg, id: "id_42") }
        }
        #expect(await http.requests.count == formats.count)
    }

    @Test("酷狗 zlist 优先分派并拒收第二页总数或页码漂移", arguments: [true, false])
    func zlistDrift(_ countChanged: Bool) async throws {
        func response(total: Int, page: Int, rows: Int) throws -> PlatformHTTPResponse {
            let info = (0..<rows).map { ["hash": "\(page)_\($0)"] }
            return try PlatformHTTPResponse(body: jsonData(["errcode": 0, "data": [
                "info": [["name": "普通分享", "count": total]], "list": ["info": info, "page": page]
            ]]))
        }
        let http = try FixedPlatformHTTP([response(total: 91, page: 1, rows: 90),
                                          response(total: countChanged ? 92 : 91, page: countChanged ? 2 : 1, rows: 1)])
        let service = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
        let link = "https://m3ws.kugou.com/share/zlist.html?chain=ordinary&pagesize=30&page=1"
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .kg, id: link) }
        let requests = await http.requests
        #expect(requests.count == 2)
        #expect(requests.allSatisfy { $0.url.contains("/zlist/list?") && $0.url.contains("pagesize=90") })
        #expect(requests.last?.url.contains("page=2") == true)
    }

    @Test("酷狗普通分享页只跟随一次同源重定向，标题文字不判断版本")
    func kgRedirect() async throws {
        let f = try F03Fixtures(.kg)
        let input = "新专辑 Concept https://www.kugou.com/songlist/code/?title=Concept"
        let redirect = PlatformHTTPResponse("", status: 302, headers: ["Location": "/yy/special/single/42.html"])
        let other = PlatformHTTPResponse("", status: 302, headers: ["location": "https://y.qq.com/n/ryqq/playlist/42"])
        let again = PlatformHTTPResponse("", status: 302, headers: ["location": "/songlist/other/"])
        let http = try FixedPlatformHTTP([redirect] + f.responses("detail") + [other, again, redirect])
        let lists = PlatformSongListService(transport: http, bridge: f.bridge)
        let result = try await lists.getAllSongListDetail(platform: .kg, id: input)
        try f.compare(result.list, "tracks")
        await #expect(throws: SongListLinkError.wrongSource) { try await lists.getAllSongListDetail(platform: .kg, id: input) }
        await #expect(throws: SongListLinkError.redirect) { try await lists.getAllSongListDetail(platform: .kg, id: input) }
        for path in ["concept/share/?chain=abc", "share/?chain=abc&appid=3116", "share/?chain=abc&appname=kg_lite"] {
            #expect(throws: SongListLinkError.kugouConcept) {
                try ExternalSongListLink.parse(source: .kg, input: "https://m.kugou.com/" + path)
            }
        }
    }

    @Test("普通版地址、片段、分享码和原文")
    func supported() throws {
        let examples: [(PlatformID, String, String)] = [
            (.kw, "https://www.kuwo.cn/playlist_detail/42", "42"),
            (.kw, "https://m.kuwo.cn/h5app/playlist/42?t=qq", "42"),
            (.kg, "https://www.kugou.com/yy/special/single/42.html", "id_42"),
            (.kg, "酷狗码： 012345", "酷狗码:012345"),
            (.tx, "https://y.qq.com/n/yqq/playlist/42.html", "42"),
            (.tx, "https://i.y.qq.com/n2/m/share/details/taoge.html?platform=11&id=42", "42"),
            (.wy, "https://music.163.com/#/playlist?id=42&uid=9", "42"),
            (.wy, "https://music.163.com/playlist/42/123/abc", "42"),
            (.mg, "https://music.migu.cn/v5/#/playlist?playlistId=42", "42"),
            (.mg, "https://h5.nf.migu.cn/app/v4/p/share/playlist/index.html?id=42", "42"),
            (.mg, "https://music.migu.cn/v3/music/playlist/42", "42")
        ]
        for (platform, address, expected) in examples {
            let input = "  " + address + "\n"
            let parsed = try ExternalSongListLink.parse(source: platform, input: input)
            #expect(parsed.id == expected)
            #expect(parsed.input == input)
        }
        for source in PlatformID.allCases where source != .kg {
            let link = try ExternalSongListLink.parse(source: source, input: "42")
            #expect(link.id == "42")
        }
        let share = try ExternalSongListLink.parse(source: .kg, input: "分享 https://m.kugou.com/share/?chain=abc")
        #expect(share.kind == .kugouShare)
        let code = try ExternalSongListLink.parse(source: .kg, input: "酷狗码123456")
        #expect(code.kind == .kugouCode("123456"))
    }

    @Test("拒绝纯酷狗编号、概念版、来源不符、歌曲地址和异常格式")
    func rejected() {
        #expect(throws: SongListLinkError.kugouID) { try ExternalSongListLink.parse(source: .kg, input: "123456") }
        #expect(throws: SongListLinkError.kugouConcept) {
            try ExternalSongListLink.parse(source: .kg, input: "https://concept.kugou.com/share/?chain=abc")
        }
        #expect(throws: SongListLinkError.wrongSource) {
            try ExternalSongListLink.parse(source: .mg, input: "https://music.163.com/playlist?id=42")
        }
        for input in ["", "0", "x42", "https://music.163.com/song?id=42", "https://music.163.com/playlist?id=1&id=2",
                      "https://music.163.com.invalid/playlist?id=42", "https://user@music.163.com/playlist?id=42"] {
            #expect(throws: SongListLinkError.invalid) { try ExternalSongListLink.parse(source: .wy, input: input) }
        }
    }

    @Test("短链仅接受一次同平台跳转")
    func redirect() async throws {
        let f = try F03Fixtures(.tx)
        let redirect = PlatformHTTPResponse("", status: 302, headers: ["Location": "https://y.qq.com/n/ryqq/playlist/42"])
        let external = PlatformHTTPResponse("", status: 302, headers: ["location": "https://music.163.com/playlist?id=42"])
        let http = try FixedPlatformHTTP([redirect] + f.responses("detail") + [external])
        let service = PlatformSongListService(transport: http, bridge: f.bridge)
        let detail = try await service.getAllSongListDetail(platform: .tx, id: "https://y.qq.com/s/test")
        #expect(detail.info.id == "42")
        await #expect(throws: SongListLinkError.wrongSource) {
            try await service.getAllSongListDetail(platform: .tx, id: "https://y.qq.com/s/test")
        }
        #expect(await http.requests.count == 3)
    }

    @Test("酷狗码、转接和普通分享全部补全哈希，冲突总数阻止更新")
    func kugou() async throws {
        let f = try F03Fixtures(.kg)
        let gateway = try f.responses("detail")[1]
        let transfer = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":{"name":"入夜","count":2},"list":[{"hash":"h1"},{"hash":"h2"}]}}"#)
        let redirect = PlatformHTTPResponse(#"{"errcode":0,"data":{"id":42,"info":{"count":2}}}"#)
        let meta = PlatformHTTPResponse(#"var phpParam = {"specialname":"入夜","songcount":2};"#)
        let primary = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":[{"hash":"h1"},{"hash":"h2"}]}}"#)
        let changed = PlatformHTTPResponse(#"{"errcode":0,"data":{"id":42,"info":{"count":3}}}"#)
        let http = FixedPlatformHTTP([transfer, gateway, transfer, gateway, redirect, meta, primary, gateway, changed, meta, primary])
        let service = PlatformSongListService(transport: http, bridge: f.bridge)
        for id in ["酷狗码：123456", "https://m.kugou.com/share/?chain=abc", "https://www.kugou.com/share/abc.html"] {
            let all = try await service.getAllSongListDetail(platform: .kg, id: id)
            try f.compare(all.list, "tracks")
        }
        await #expect(throws: incompleteOnlineList) {
            try await service.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/share/?chain=abc")
        }
        let requests = await http.requests
        #expect(requests[0].url.contains("/command/"))
        #expect(requests[6].url.contains("&signature="))
    }

    @Test("QQ 仅在指定错误下切换备用接口，限流和等待提示直接停止")
    func fallback() async throws {
        let f = try F03Fixtures(.tx)
        let backup = PlatformHTTPResponse(#"{"code":0,"req_1":{"code":0,"data":{"dirinfo":{"title":"测试"},"total_song_num":0,"songlist":[]}}}"#)
        let http = FixedPlatformHTTP([.init("", status: 502), backup, .init("", status: 429),
                                      .init("", status: 502, headers: ["Retry-After": "9"])])
        let service = PlatformSongListService(transport: http, bridge: f.bridge)
        let result = try await service.getAllSongListDetail(platform: .tx, id: "42")
        #expect(result.total == 0)
        for delay: Double? in [nil, 9] {
            await #expect(throws: PlatformError.rateLimited(retryAfterSeconds: delay)) {
                try await service.getAllSongListDetail(platform: .tx, id: "42")
            }
        }
        #expect(await http.requests.count == 4)
    }

    @Test("酷狗转接数量冲突不能被备用空单覆盖，后续页失败不切备用")
    func globalTransfer() async throws {
        let initial = PlatformHTTPResponse(#"{"errcode":0,"data":{"global_collection_id":"123","info":{"count":2}}}"#)
        let zero = PlatformHTTPResponse(#"{"errcode":0,"data":{"specialname":"备用","songcount":0}}"#)
        let hashes = (1...50).map { ["hash": String($0)] }
        let first = try PlatformHTTPResponse(body: jsonData(["errcode": 0, "data": [
            "info": [["count": 51, "name": "分享"]], "list": ["info": hashes]
        ]]))
        let failure = PlatformHTTPResponse("", status: 502)
        let http = FixedPlatformHTTP([initial, failure, zero, first, failure])
        let service = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
        let url = "https://m.kugou.com/share/?chain=abc"
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .kg, id: url) }
        await #expect(throws: PlatformError.httpStatus(502, nil)) {
            try await service.getAllSongListDetail(platform: .kg, id: url + "&global_collection_id=123")
        }
        let requests = await http.requests
        #expect(requests.count == 5)
        #expect(requests.last?.url.contains("&page=2&") == true)
    }

    @Test("酷狗全局歌单拒收页码矛盾与元信息/明细总数矛盾")
    func kgGlobalPageAndCountMismatch() async throws {
        let info = PlatformHTTPResponse(#"{"errcode":0,"data":{"specialname":"全球","songcount":1}}"#)
        let wrongPage = PlatformHTTPResponse(#"{"errcode":0,"page":2,"data":{"info":[{"hash":"h1","audio_info":{"hash":"h1","audio_id":1}}]}}"#)
        let wrongTotal = PlatformHTTPResponse(#"{"errcode":0,"page":1,"data":{"total":2,"info":[{"hash":"h1","audio_info":{"hash":"h1","audio_id":1}}]}}"#)
        let service = PlatformSongListService(
            transport: FixedPlatformHTTP([info, wrongPage, info, wrongTotal]), bridge: PlatformJSEngine()
        )
        let url = "https://m.kugou.com/share/?global_collection_id=gcid_test"
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .kg, id: url) }
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .kg, id: url) }
    }

    @Test("酷狗普通分享分支拒收外层与内层页码或总数矛盾")
    func kgOrdinaryShareEnvelopeMismatch() async throws {
        let transfer = PlatformHTTPResponse(#"{"errcode":0,"data":{"id":42,"info":{"name":"普通分享"}}}"#)
        let meta = PlatformHTTPResponse(#"var phpParam = {"specialname":"普通分享"};"#)
        let cases = [
            #"{"errcode":0,"page":2,"data":{"info":[{"hash":"h1"}]}}"#,
            #"{"errcode":0,"data":{"page":2,"info":[{"hash":"h1"}]}}"#,
            #"{"errcode":0,"total":2,"data":{"info":[{"hash":"h1"}]}}"#,
            #"{"errcode":0,"data":{"total":2,"info":[{"hash":"h1"}]}}"#,
        ]
        let queue = cases.flatMap { [transfer, meta, PlatformHTTPResponse($0)] }
        let service = PlatformSongListService(transport: FixedPlatformHTTP(queue), bridge: PlatformJSEngine())
        let link = "https://www.kugou.com/share/abc.html"
        for _ in cases {
            await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .kg, id: link) }
        }
    }

    @Test("酷狗转接响应页码错误时拒收直返、普通转接与全局转接分支")
    func kgTransferWrongPageRejected() async throws {
        let link = "https://www.kugou.com/share/abc.html"
        let directOuter = PlatformHTTPResponse(#"{"errcode":0,"page":2,"data":{"info":{"name":"t","count":1},"list":[{"hash":"h1"}]}}"#)
        let directInner = PlatformHTTPResponse(#"{"errcode":0,"page":1,"data":{"page":2,"info":{"name":"t","count":1},"list":[{"hash":"h1"}]}}"#)
        let directEmpty = PlatformHTTPResponse(#"{"errcode":0,"page":1,"data":{"page":2,"info":{"name":"t","count":0},"list":[]}}"#)
        let chainOrdinary = PlatformHTTPResponse(#"{"errcode":0,"page":2,"data":{"id":42,"info":{"name":"t","count":1}}}"#)
        let chainGlobal = PlatformHTTPResponse(#"{"errcode":0,"data":{"page":2,"global_collection_id":"gcid_1","info":{"name":"t","count":1}}}"#)
        for response in [directOuter, directInner, directEmpty, chainOrdinary, chainGlobal] {
            let service = PlatformSongListService(transport: FixedPlatformHTTP([response]), bridge: PlatformJSEngine())
            await #expect(throws: incompleteOnlineList) {
                try await service.getAllSongListDetail(platform: .kg, id: link)
            }
        }
    }

    @Test("酷狗全局歌单与酷狗码在宣称零首前拒收矛盾总数，并放行合法零首")
    func kgGlobalAndCodeTotalContradictions() async throws {
        let globalCases = [
            #"{"errcode":0,"total":2,"data":{"specialname":"全球","songcount":0}}"#,
            #"{"errcode":0,"data":{"specialname":"全球","total":2,"songcount":0}}"#,
        ]
        for body in globalCases {
            let http = FixedPlatformHTTP([PlatformHTTPResponse(body)])
            let service = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
            await #expect(throws: incompleteOnlineList) {
                try await service.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/share/?global_collection_id=gcid_test")
            }
            #expect(await http.requests.count == 1)
        }
        let codeCases = [
            #"{"errcode":0,"total":2,"data":{"info":{"name":"码","count":0},"list":[]}}"#,
            #"{"errcode":0,"data":{"total":2,"info":{"name":"码","count":0},"list":[]}}"#,
        ]
        for body in codeCases {
            let http = FixedPlatformHTTP([PlatformHTTPResponse(body)])
            let service = PlatformSongListService(transport: http, bridge: PlatformJSEngine())
            await #expect(throws: incompleteOnlineList) {
                try await service.getAllSongListDetail(platform: .kg, id: "酷狗码：123456")
            }
            #expect(await http.requests.count == 1)
        }
        // 酷狗码 userid 分支页码与总数矛盾也必须拒收。
        let userMeta = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":{"id":"12","userid":"7","name":"码","count":1}}}"#)
        let userBadPage = PlatformHTTPResponse(#"{"errcode":0,"page":2,"data":[{"hash":"h1"}]}"#)
        let userBadTotal = PlatformHTTPResponse(#"{"errcode":0,"total":2,"data":[{"hash":"h1"}]}"#)
        for bad in [userBadPage, userBadTotal] {
            let service = PlatformSongListService(transport: FixedPlatformHTTP([userMeta, bad]), bridge: PlatformJSEngine())
            await #expect(throws: incompleteOnlineList) {
                try await service.getAllSongListDetail(platform: .kg, id: "酷狗码：123456")
            }
        }
        // 合法零首对照组正常返回空单。
        let emptyGlobal = PlatformHTTPResponse(#"{"errcode":0,"data":{"specialname":"空全球","songcount":0}}"#)
        let emptyCode = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":{"name":"空码","count":0},"list":[]}}"#)
        let okService = PlatformSongListService(transport: FixedPlatformHTTP([emptyGlobal, emptyCode]), bridge: PlatformJSEngine())
        let globalResult = try await okService.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/share/?global_collection_id=gcid_empty")
        #expect(globalResult.total == 0 && globalResult.list.isEmpty)
        let codeResult = try await okService.getAllSongListDetail(platform: .kg, id: "酷狗码：000001")
        #expect(codeResult.total == 0 && codeResult.list.isEmpty)
    }
}
