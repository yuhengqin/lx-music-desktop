import Foundation
import LXDomain
import LXPlatformJS
import Testing
@testable import LXNetwork

private actor CommentBridge: PlatformJSBridge {
    private let engine = PlatformJSEngine()
    private(set) var forms = [LegacyJSON]()

    func invoke(_ invocation: PlatformBridgeInvocation) async throws -> Data {
        if invocation.operation == "weapi" { forms.append(try LegacyJSON(invocation.payload).field("data")) }
        return try await engine.invoke(invocation)
    }
}

private actor TXCommentHTTP: PlatformHTTPTransport {
    let gate = F03Gate()
    private let failure: Bool
    private(set) var lookups = 0
    private(set) var tabs = [String]()

    init(failure: Bool) { self.failure = failure }

    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        let body = request.body.map(jsonString) ?? ""
        if body.contains("get_song_detail_yqq") {
            lookups += 1
            if lookups == 1 {
                await gate.pause()
                if failure { throw PlatformError.timeout }
            }
            return .init(#"{"code":0,"req":{"code":0,"data":{"track_info":{"id":9,"mid":"m","title":"曲","file":{"media_mid":"media"}}}}}"#)
        }
        if body.contains("GetHotCommentList") {
            tabs.append("热评")
            return .init(#"{"code":0,"req":{"code":0,"data":{"CommentList":{"Total":0,"Comments":[]}}}}"#)
        }
        tabs.append("最新")
        return .init(#"{"code":0,"comment":{"commenttotal":0,"commentlist":[]}}"#)
    }
}

@Suite("评论与游标")
struct OnlineCommentTests {
    @Test("QQ 补查返回另一首歌时不发评论请求，重试按当前歌曲编号加载", arguments: [CommentTab.hot, .latest])
    func mismatchedCommentSong(_ tab: CommentTab) async throws {
        let f = try F03Fixtures(.tx)
        let wrong = PlatformHTTPResponse(#"{"code":0,"req":{"code":0,"data":{"track_info":{"id":71001,"mid":"S01","title":"甲","file":{"media_mid":"M01"}}}}}"#)
        let right = PlatformHTTPResponse(#"{"code":0,"req":{"code":0,"data":{"track_info":{"id":71002,"mid":"S02","title":"乙","file":{"media_mid":"M02"}}}}}"#)
        let http = try FixedPlatformHTTP([wrong, right] + f.responses(tab.rawValue))
        let session = CommentSession(service: .init(transport: http, bridge: f.bridge))
        let track = PlatformTrack(source: .tx, songmid: "S02")
        await #expect(throws: PlatformError.self) { try await session.load(track: track, tab: tab, limit: 1) }
        #expect(await session.current == nil)
        #expect(await session.failedPage == 1)
        try #require(await http.requests.count == 1)
        let page = try await session.retry()
        try f.compare(page.list, tab.rawValue)
        #expect(await session.current == page)
        let requests = await http.requests
        try #require(requests.count == 3)
        if tab == .hot {
            let query = try LegacyJSON(#require(requests[2].body))
            #expect(query["req"]?["param"]?["BizId"]?.scalar == "71002")
        } else {
            #expect(try form(requests[2])["topid"] == "71002")
        }
    }

    @Test("QQ 并发热评与最新共用一次编号查询，单方取消不影响另一方，失败后可重查",
          arguments: ["成功", "取消热评", "失败重试"])
    func sharedSongID(_ scenario: String) async throws {
        let http = TXCommentHTTP(failure: scenario == "失败重试")
        let service = PlatformCommentService(transport: http, bridge: PlatformJSEngine())
        let track = PlatformTrack(source: .tx, songmid: "m")
        let hot = Task { try await service.getHotComments(track: track) }
        await http.gate.waitForStart()
        let latest = Task { try await service.getLatestComments(track: track) }
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while await service.txLookups.waiterCount(for: "m") < 2 && ContinuousClock.now < deadline { await Task.yield() }
        #expect(await service.txLookups.waiterCount(for: "m") == 2)
        if scenario == "取消热评" { hot.cancel() }
        await http.gate.release()
        if scenario == "失败重试" {
            await #expect(throws: PlatformError.timeout) { try await hot.value }
            await #expect(throws: PlatformError.timeout) { try await latest.value }
            #expect(await http.tabs.isEmpty)
            _ = try await service.getLatestComments(track: track)
            #expect(await http.lookups == 2)
        } else {
            if scenario == "取消热评" {
                await #expect(throws: CancellationError.self) { try await hot.value }
            } else {
                _ = try await hot.value
            }
            _ = try await latest.value
            #expect(await http.lookups == 1)
            let tabs = await http.tabs
            #expect(tabs.count == (scenario == "取消热评" ? 1 : 2))
            #expect(tabs.contains("最新"))
        }
        #expect(await service.txLookups.waiterCount(for: "m") == 0)
    }

    @Test("旧版缺省图片和属地的评论仍可读取")
    func compatibility() throws {
        let raw = Data(#"{"id":"1","text":"正文","userName":"甲","replies":[]}"#.utf8)
        let comment = try JSONDecoder().decode(MusicComment.self, from: raw)
        #expect(comment.images.isEmpty && comment.location == nil)
    }

    @Test("热评、最新、楼层与分页", arguments: PlatformID.allCases)
    func comments(_ source: PlatformID) async throws {
        let f = try F03Fixtures(source)
        let http = try FixedPlatformHTTP(f.responses("hot") + f.responses("latest"))
        let service = PlatformCommentService(transport: http, bridge: f.bridge)
        let track = PlatformTrack(source: source, songmid: "1", songId: "1", hash: "h1")
        let hot = try await service.getHotComments(track: track, limit: 1)
        let latest = try await service.getLatestComments(track: track, limit: 1)
        try f.compare(hot.list, "hot")
        try f.compare(latest.list, "latest")
        #expect(latest.source == source && latest.hasMore && latest.allPage == 2)
        #expect(hot.source == source && hot.page == 1 && hot.total == 2)
        #expect(hot.list.first?.replies.isEmpty == false)
        let requests = await http.requests
        switch source {
        case .kw:
            #expect(requests[0].url.contains("get_rec_comment"))
            #expect(latest.list.first?.timeStr?.isEmpty == false)
            #expect(hot.list.first?.text == "" && hot.list.first?.images == ["https://img.invalid/kw-main.jpg"])
            #expect(hot.list.first?.replies.first?.images == ["https://img.invalid/kw-reply.jpg"])
        case .kg:
            #expect(requests[0].url.contains("topliked") && requests[1].url.contains("newest"))
            #expect(requests[1].url.contains("&signature="))
            #expect(hot.list.first?.replies.first?.location == "浙江")
            #expect(latest.list.first?.text == "" && latest.list.first?.images.count == 2)
        case .tx:
            #expect(latest.list.first?.replies.map(\.userName) == ["乙", "丙"])
            #expect(hot.list.first?.location == "福建" && hot.list.first?.images.count == 1)
            #expect(hot.list.first?.replies.first?.images == ["https://img.invalid/tx-reply.jpg"])
            let fields = try form(requests[1])
            #expect(fields["topid"] == "1" && fields["pagenum"] == "0")
        case .wy:
            #expect(latest.nextCursor == "next")
            #expect(latest.list.first?.location == "山东" && latest.list.first?.replies.first?.location == "吉林")
        case .mg: #expect(latest.nextCursor == "1")
        }
    }

    @Test("最新游标跨页成环时保留原页，重试、回退重访和刷新仍有效", arguments: [PlatformID.mg, .wy])
    func cursorCycle(source: PlatformID) async throws {
        func page(_ cursor: String) -> PlatformHTTPResponse {
            if source == .mg {
                return .init(#"{"code":"000000","data":{"commentNums":90,"comments":[{"commentId":"\#(cursor)","commentInfo":"正文"}]}}"#)
            }
            return .init(#"{"code":200,"data":{"totalCount":90,"comments":[{"commentId":"\#(cursor)","content":"正文","user":{"nickname":"甲"}}],"cursor":"\#(cursor)"}}"#)
        }
        let http = FixedPlatformHTTP(["A", "B", "A", "C", "B", "C", "A", "B"].map(page))
        let session = CommentSession(service: .init(transport: http, bridge: PlatformJSEngine()))
        let track = PlatformTrack(source: source, songmid: "42")
        try await session.load(track: track, tab: .latest, limit: 1)
        let second = try await session.load(track: track, tab: .latest, page: 2, limit: 1)
        await #expect(throws: PlatformError.invalidResponse("评论游标循环")) {
            try await session.load(track: track, tab: .latest, page: 3, limit: 1)
        }
        #expect(await session.current == second)
        #expect(await session.failedPage == 3)
        let third = try await session.retry()
        #expect(third.page == 3 && third.nextCursor == "C")
        #expect(await session.failedPage == nil)
        #expect(try await session.load(track: track, tab: .latest, page: 2, limit: 1) == second)
        #expect(try await session.load(track: track, tab: .latest, page: 3, limit: 1) == third)
        #expect(try await session.refresh().nextCursor == "A")
        #expect(try await session.load(track: track, tab: .latest, page: 2, limit: 1) == second)
    }

    @Test("咪咕连续补页遇到长环立即停在最后有效游标，重试不重复已补页")
    func mgFillCycle() async throws {
        let http = FixedPlatformHTTP(["A", "B", "C", "A", "D", "E"].map { id in
            PlatformHTTPResponse(#"{"code":"000000","data":{"commentNums":90,"comments":[{"commentId":"\#(id)","commentInfo":"正文"}]}}"#)
        })
        let session = CommentSession(service: .init(transport: http, bridge: PlatformJSEngine()))
        let track = PlatformTrack(source: .mg, songmid: "42")
        let first = try await session.load(track: track, tab: .latest, limit: 1)
        await #expect(throws: PlatformError.invalidResponse("评论游标循环")) {
            try await session.load(track: track, tab: .latest, page: 5, limit: 1)
        }
        #expect(await http.requests.count == 4)
        #expect(await session.current == first)
        #expect(await session.failedPage == 5)
        let last = try await session.retry()
        #expect(last.page == 5 && last.nextCursor == "E")
        let calls = await http.requests
        try #require(calls.count == 6)
        #expect(calls[3].url.contains("commentId=C") && calls[4].url.contains("commentId=C"))
    }

    @Test("咪咕刷新、切换页宽和试探另一首歌失败时保留原游标，展示信息变化不影响翻页")
    func mgFailedQuery() async throws {
        func page(_ id: String) -> PlatformHTTPResponse {
            .init(#"{"code":"000000","data":{"commentNums":100,"comments":[{"commentId":"\#(id)","commentInfo":"正文"}]}}"#)
        }
        let failure = PlatformHTTPResponse("", status: 500)
        let http = FixedPlatformHTTP([page("1"), failure, failure, page("2"), page("3"), failure, failure, page("4")])
        let session = CommentSession(service: .init(transport: http, bridge: PlatformJSEngine()))
        let track = PlatformTrack(source: .mg, songmid: "A", name: "原名")
        let same = PlatformTrack(source: .mg, songmid: "A", name: "新名")
        let other = PlatformTrack(source: .mg, songmid: "B")
        let first = try await session.load(track: track, tab: .latest, limit: 1)
        await #expect(throws: PlatformError.httpStatus(500, nil)) { try await session.refresh() }
        await #expect(throws: PlatformError.httpStatus(500, nil)) {
            try await session.load(track: track, tab: .latest, limit: 2)
        }
        #expect(await session.current == first)
        await #expect(throws: PlatformError.self) { try await session.load(track: same, tab: .latest, page: 2, limit: 2) }
        try await session.load(track: same, tab: .latest, page: 2, limit: 1)
        await #expect(throws: PlatformError.httpStatus(500, nil)) {
            try await session.load(track: same, tab: .latest, page: 4, limit: 1)
        }
        await #expect(throws: PlatformError.httpStatus(500, nil)) { try await session.load(track: other, tab: .latest, limit: 1) }
        await #expect(throws: PlatformError.self) { try await session.load(track: other, tab: .latest, page: 4, limit: 1) }
        let last = try await session.load(track: track, tab: .latest, page: 4, limit: 1)
        #expect(last.page == 4 && last.nextCursor == "4")
        let requests = await http.requests
        try #require(requests.count == 8)
        #expect(requests[3].url.contains("commentId=1"))
        #expect(requests[7].url.contains("resourceId=A") && requests[7].url.contains("commentId=3"))
    }

    @Test("网易失败保留原页与游标，显式重试、跨页、回退和刷新")
    func wyCursor() async throws {
        func page(_ cursor: String) -> PlatformHTTPResponse {
            .init(#"{"code":200,"data":{"totalCount":9,"comments":[{"commentId":"\#(cursor)","content":"正文","user":{"nickname":"甲"}}],"cursor":"\#(cursor)"}}"#)
        }
        let bridge = CommentBridge()
        let http = FixedPlatformHTTP([page("A"), .init("", status: 500), page("C"), page("B"), page("D")])
        let session = CommentSession(service: .init(transport: http, bridge: bridge))
        let track = PlatformTrack(source: .wy, songmid: "42")
        let old = try await session.load(track: track, tab: .latest, limit: 1)
        await #expect(throws: PlatformError.httpStatus(500, nil)) {
            try await session.load(track: track, tab: .latest, page: 3, limit: 1)
        }
        #expect(await session.current == old)
        #expect(await session.failedPage == 3)
        let third = try await session.retry()
        #expect(third.nextCursor == "C" && third.page == 3)
        #expect(await session.failedPage == nil)
        try await session.load(track: track, tab: .latest, page: 2, limit: 1)
        try await session.refresh()
        let forms = await bridge.forms
        #expect(forms[1]["cursor"]?.scalar == "A" && forms[1]["offset"]?.scalar == "1")
        #expect(forms[2]["cursor"]?.scalar == "A")
        #expect(forms[3]["cursor"]?.scalar == "C" && forms[3]["orderType"]?.scalar == "0")
        #expect(forms[4]["cursor"]?.scalar != "C" && forms[4]["pageNo"]?.scalar == "1")
    }

    @Test("咪咕补页失败从最近游标重试，禁止跨页宽、重复游标和过远跳转")
    func mgCursor() async throws {
        func page(_ id: String) -> PlatformHTTPResponse {
            .init(#"{"code":"000000","data":{"commentNums":90,"comments":[{"commentId":"\#(id)","commentInfo":"正文"}]}}"#)
        }
        let http = FixedPlatformHTTP([page("A"), page("B"), .init("", status: 500), page("C"), page("C")])
        let session = CommentSession(service: .init(transport: http, bridge: PlatformJSEngine()))
        let track = PlatformTrack(source: .mg, songmid: "song")
        try await session.load(track: track, tab: .latest, limit: 1)
        await #expect(throws: PlatformError.self) { try await session.load(track: track, tab: .latest, page: 12, limit: 1) }
        await #expect(throws: PlatformError.httpStatus(500, nil)) {
            try await session.load(track: track, tab: .latest, page: 3, limit: 1)
        }
        #expect(await session.current?.page == 1)
        let third = try await session.retry()
        #expect(third.page == 3 && third.nextCursor == "C")
        await #expect(throws: PlatformError.self) { try await session.load(track: track, tab: .latest, page: 4, limit: 1) }
        await #expect(throws: PlatformError.self) { try await session.load(track: track, tab: .latest, page: 2, limit: 2) }
        let calls = await http.requests.map(\.url)
        #expect(calls.count == 5)
        #expect(calls[2].contains("commentId=B") && calls[3].contains("commentId=B"))
    }

    @Test("切歌、切页签、刷新、关闭时隔离旧请求", arguments: ["切歌", "页签", "刷新", "关闭"])
    func late(_ action: String) async throws {
        let f = try F03Fixtures(.kw)
        let http = try LateHTTP(f.responses("latest") + f.responses(action == "页签" ? "hot" : "latest"))
        let session = CommentSession(service: .init(transport: http, bridge: f.bridge))
        let track = PlatformTrack(source: .kw, songmid: "A")
        let task = Task { try await session.load(track: track, tab: .latest, limit: 1) }
        await http.gate.waitForStart()
        let current: CommentPage?
        switch action {
        case "切歌": current = try await session.load(track: .init(source: .kw, songmid: "B"), tab: .latest, limit: 1)
        case "页签": current = try await session.load(track: track, tab: .hot, limit: 1)
        case "刷新": current = try await session.refresh()
        default:
            await session.close()
            current = nil
        }
        await http.gate.release()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(await session.current == current)
        #expect(await session.failedPage == nil)
        #expect(await http.gate.cancelled)
    }

    @Test("旧咪咕版权编号补查不一致时停止，重试只请求正确歌曲的评论")
    func mismatchedCopyright() async throws {
        let f = try F03Fixtures(.mg)
        let wrong = PlatformHTTPResponse(#"{"code":"000000","resource":[{"copyrightId":"other","songId":"wrong","songName":"乙"}]}"#)
        let right = PlatformHTTPResponse(#"{"code":"000000","resource":[{"copyrightId":"cp","songId":"real","songName":"甲"}]}"#)
        let http = try FixedPlatformHTTP([wrong, right] + f.responses("latest"))
        let session = CommentSession(service: .init(transport: http, bridge: f.bridge))
        let track = PlatformTrack(source: .mg, songmid: "cp", copyrightId: "cp")
        await #expect(throws: PlatformError.self) { try await session.load(track: track, tab: .latest, limit: 1) }
        #expect(await session.current == nil)
        try #require(await http.requests.count == 1)
        let page = try await session.retry()
        try f.compare(page.list, "latest")
        #expect(await http.requests.last?.url.contains("resourceId=real&") == true)
    }

    @Test("旧咪咕版权编号先查歌曲，取消后不继续访问评论")
    func resolveSong() async throws {
        let response = PlatformHTTPResponse(#"{"code":"000000","data":{"resource":[{"copyrightId":"cp","songId":"real","songName":"曲"}]}}"#)
        let track = PlatformTrack(source: .mg, songmid: "cp", copyrightId: "cp")
        let f = try F03Fixtures(.mg)
        let http = try FixedPlatformHTTP([response] + f.responses("latest"))
        let service = PlatformCommentService(transport: http, bridge: f.bridge)
        _ = try await service.getLatestComments(track: track)
        #expect(await http.requests.last?.url.contains("resourceId=real") == true)
        let delayed = LateHTTP([response])
        let cancelled = PlatformCommentService(transport: delayed, bridge: f.bridge)
        let pending = Task { try await cancelled.getHotComments(track: track) }
        await delayed.gate.waitForStart()
        pending.cancel()
        await delayed.gate.release()
        await #expect(throws: CancellationError.self) { try await pending.value }
    }
}
