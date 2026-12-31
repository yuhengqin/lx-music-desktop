import Foundation
import LXDomain
import LXPlatformJS
import Testing
@testable import LXNetwork

@Suite("来源列表的响应身份")
struct OnlineListIdentityTests {
    private let bridge = PlatformJSEngine()

    @Test("歌单路径、查询与片段中声明的所有目标必须一致")
    func conflictingListRoutes() async throws {
        let cases: [(PlatformID, String)] = [
            (.kw, "https://kuwo.cn/playlist_detail/42#/playlist/99"),
            (.kw, "https://kuwo.cn/bodian/list?playlistId=42&source=4#/bodian/list?playlistId=99&source=4"),
            (.tx, "https://y.qq.com/n/yqq/playlist/42.html?disstid=99"),
            (.tx, "https://y.qq.com/taoge.html?id=42#/playsquare/99"),
            (.wy, "https://music.163.com/playlist/42/123/abc#/playlist?id=99"),
            (.wy, "https://music.163.com/playlist?id=42#id=99"),
            (.wy, "https://music.163.com/playlist?id=42#%69d=99"),
            (.tx, "https://y.qq.com/taoge.html?id=42#diss%69d=99"),
            (.mg, "https://music.migu.cn/v3/music/playlist/42#play%6CistId=99"),
            (.kw, "https://kuwo.cn/playlist_detail/42#p%69d=99"),
            (.mg, "https://music.migu.cn/v5/?playlistId=42#/playlist?id=99"),
            (.mg, "https://music.migu.cn/v3/music/playlist/42#?playlistId=99")
        ]
        for (source, url) in cases {
            let http = FixedPlatformHTTP([])
            let service = PlatformSongListService(transport: http, bridge: bridge)
            await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: source, id: url) }
            #expect(await http.requests.isEmpty)
        }
        let redirect = FixedPlatformHTTP([.init("", status: 302, headers: ["Location": cases[3].1])])
        let service = PlatformSongListService(transport: redirect, bridge: bridge)
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .tx, id: "https://y.qq.com/s/abc") }
        #expect(await redirect.requests.count == 1)
    }

    @Test("网易、QQ、波点及咪咕的外层冲突，酷我转接和专辑错页均在下一请求前失败")
    func conflictingDetailEnvelope() async throws {
        let bodian = "https://kuwo.cn/bodian/list?playlistId=42&source=4"
        let cases: [(PlatformID, String, String)] = [
            (.wy, "42", #"{"code":200,"playlistId":99,"playlist":{"id":42,"name":"单","trackCount":0,"trackIds":[]}}"#),
            (.tx, "42", #"{"code":0,"subcode":0,"disstid":99,"cdlist":[{"dissid":42,"dissname":"单","songnum":0,"songlist":[]}]}"#),
            (.kw, bodian, #"{"code":200,"playlistId":99,"data":{"playlistId":42,"list":[],"total":0}}"#),
            (.kw, bodian, #"{"code":200,"pn":2,"data":{"pn":1,"playlistId":42,"list":[],"total":0}}"#),
            (.kw, "digest-5__42", #"{"node":99,"child":[{"sourceid":12}]}"#),
            (.kw, "digest-13__42", #"{"albumid":42,"pn":1,"name":"专辑","songnum":0,"musiclist":[]}"#),
            (.mg, "42", #"{"code":"000000","pageNo":2,"data":{"pageNo":1,"playlistId":42,"totalCount":0,"songList":[]}}"#),
            (.mg, "42", #"{"code":"000000","totalCount":2,"data":{"pageNo":1,"playlistId":42,"totalCount":0,"songList":[]}}"#)
        ]
        for (source, id, json) in cases {
            let http = FixedPlatformHTTP([.init(json)])
            let service = PlatformSongListService(transport: http, bridge: bridge)
            await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: source, id: id) }
            #expect(await http.requests.count == 1)
        }
    }

    @Test("波点歌单和作者使用片段中已校验的不同编号")
    func consistentBodianFragment() async throws {
        let link = "https://kuwo.cn/?playlistId=42#/bodian/list?playlistId=42&source=5&uid=99"
        let http = FixedPlatformHTTP([
            .init(#"{"code":200,"data":{"playlistId":42,"pn":1,"list":[],"total":0}}"#),
            .init(#"{"code":200,"data":{"userInfo":{"nickname":"作者","uid":"99"}}}"#)
        ])
        let service = PlatformSongListService(transport: http, bridge: bridge)
        let result = try await service.getAllSongListDetail(platform: .kw, id: link)
        #expect(result.total == 0 && result.info.id == link)
        let paths = await http.requests.compactMap { URL(string: $0.url)?.path }
        #expect(paths == ["/api/service/playlist/42/musicList", "/api/ucenter/users/pub/99"])
    }

    @Test("同值别名、同一专辑曲目、合法的备用接口空单仍可读取")
    func positiveNestedIdentities() async throws {
        let http = FixedPlatformHTTP([
            .init(#"{"albumid":42,"name":"专辑","songnum":1,"musiclist":[{"albumId":"42","id":17,"name":"曲","artist":"歌手","duration":180}]}"#),
            .init(#"{"code":0,"subcode":1}"#),
            .init(#"{"code":0,"total_song_num":0,"req_1":{"code":0,"songnum":0,"data":{"dirinfo":{"disstid":42,"total_song_num":0,"title":"单"},"total_song_num":0,"songlist":[]}}}"#),
        ])
        let service = PlatformSongListService(transport: http, bridge: bridge)
        let album = try await service.getAllSongListDetail(platform: .kw, id: "digest-13__42")
        #expect(album.total == 1 && album.list.first?.albumId == "42")
        let result = try await service.getAllSongListDetail(platform: .tx, id: "https://y.qq.com/taoge.html?id=42#diss%69d=42")
        #expect(result.total == 0 && result.info.id == "42")
        #expect(await http.requests.count == 3)
    }

    @Test("榜单及最新评论不能把互相矛盾的状态码当成空页")
    func mixedResultCodes() async throws {
        let http = FixedPlatformHTTP([
            .init(#"{"code":"000000","returnCode":"900001","columnInfo":{"columnId":42,"totalCount":0,"contents":[]}}"#),
            .init(#"{"code":"000000","returnCode":"900001","data":{"commentNums":0,"comments":[]}}"#),
            .init(#"{"err_code":0,"error_code":1,"count":0,"list":[]}"#)
        ])
        let service = PlatformLeaderboardService(transport: http, bridge: bridge)
        let comments = PlatformCommentService(transport: http, bridge: bridge)
        await #expect(throws: PlatformError.invalidResponse("平台返回失败状态")) {
            try await service.getAllLeaderboardTracks(platform: .mg, boardId: "mg__42")
        }
        await #expect(throws: PlatformError.invalidResponse("平台返回失败状态")) {
            try await comments.getLatestComments(track: .init(source: .mg, songmid: "1"))
        }
        await #expect(throws: PlatformError.invalidResponse("酷狗请求失败")) {
            try await comments.getLatestComments(track: .init(source: .kg, songmid: "2", hash: "abc"))
        }
    }

    @Test("明确匹配的空单仍可作为完整快照，酷我按转接后的歌单号核对")
    func matchingEmptyLists() async throws {
        let cases: [(PlatformID, String, [PlatformHTTPResponse])] = [
            (.kw, "digest-13__42", [.init(#"{"albumid":42,"result":"ok","pn":0,"name":"专辑","songnum":0,"musiclist":[]}"#)]),
            (.kw, "digest-13__42", [.init(#"{"name":"专辑","songnum":0,"musiclist":[]}"#)]),
            (.kw, "https://kuwo.cn/bodian/list?playlistId=42&source=4", [
                .init(#"{"code":200,"pn":1,"data":{"pn":"1","playlistId":42,"list":[],"total":0}}"#),
                .init(#"{"code":200,"data":{"name":"单","playlistId":42}}"#)
            ]),
            (.wy, "https://music.163.com/playlist?id=42#/playlist?id=42&uid=99", [
                .init(#"{"code":200,"playlist":{"id":42,"name":"单","trackCount":0,"trackIds":[]}}"#)
            ]),
            (.kw, "digest-1__7", [
                .init(#"{"child":[{"sourceid":"42"}]}"#),
                .init(#"{"result":"ok","pid":42,"pn":0,"total":0,"title":"单","musiclist":[]}"#)
            ]),
            (.kg, "id_42", [.init(#"global={name:"单",specialid:42,songcount:0}; global.status="1"; global.data=[];"#)]),
            (.wy, "42", [.init(#"{"code":200,"playlist":{"id":42,"name":"单","trackCount":0,"trackIds":[],"tracks":[]},"privileges":[]}"#)]),
            (.tx, "42", [.init(#"{"code":0,"subcode":0,"cdlist":[{"dissid":"42","disstid":42,"dissname":"单","songnum":0,"songlist":[]}]}"#)]),
            (.mg, "42", [
                .init(#"{"code":"000000","data":{"pageNo":1,"playlistId":42,"totalCount":0,"songList":[]}}"#),
                .init(#"{"code":"000000","data":{"title":"单","playlistId":"42","totalCount":0}}"#)
            ])
        ]
        for (platform, id, responses) in cases {
            let service = PlatformSongListService(transport: FixedPlatformHTTP(responses), bridge: bridge)
            let detail = try await service.getAllSongListDetail(platform: platform, id: id)
            #expect(detail.hasVerifiedTotal && detail.list.isEmpty && detail.total == 0)
        }
    }

    @Test("QQ 主接口同义字段矛盾或备用接口返回另一歌单")
    func txTarget() async throws {
        let primary = PlatformHTTPResponse(#"{"code":0,"subcode":0,"cdlist":[{"dissid":42,"disstid":99,"dissname":"单","songnum":0,"songlist":[]}]}"#)
        let unavailable = PlatformHTTPResponse(#"{"code":0,"subcode":1}"#)
        let http = FixedPlatformHTTP([primary, unavailable, .init(#"{"code":0,"req_1":{"code":0,"data":{"disstid":42,"dirinfo":{"dissid":99,"title":"单"},"total_song_num":0,"songlist":[]}}}"#)])
        let service = PlatformSongListService(transport: http, bridge: bridge)
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .tx, id: "42") }
        #expect(await http.requests.count == 1)
        await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: .tx, id: "42") }
        #expect(await http.requests.count == 3)
    }

    @Test("酷我后续页换单、专辑和波点歌单错号、网易显式空编号均被拒绝")
    func targetDrift() async throws {
        let pages = try F03Fixtures(.kw).responses("detail")
        let second = jsonString(pages[1].body).replacingOccurrences(of: "{", with: #"{"pid":99,"#, options: .anchored)
        let cases: [(PlatformID, String, [PlatformHTTPResponse])] = [
            (.kw, "digest-8__42", [pages[0], .init(second)]),
            (.kw, "digest-13__42", [.init(#"{"albumid":99,"name":"专","songnum":0,"musiclist":[]}"#)]),
            (.kw, "https://kuwo.cn/bodian/list?playlistId=42&source=4", [
                .init(#"{"code":200,"data":{"playlistId":42,"list":[],"total":0}}"#),
                .init(#"{"code":200,"data":{"playlistId":99,"name":"单"}}"#)
            ]),
            (.wy, "42", [.init(#"{"code":200,"playlist":{"id":null,"name":"单","trackCount":0,"trackIds":[]}}"#)])
        ]
        for (platform, id, responses) in cases {
            let service = PlatformSongListService(transport: FixedPlatformHTTP(responses), bridge: bridge)
            await #expect(throws: incompleteOnlineList) { try await service.getAllSongListDetail(platform: platform, id: id, limit: 1) }
        }
    }

    @Test("榜单内外层编号或总数冲突不能用来覆盖目标榜单")
    func wrongBoard() async throws {
        let kw = KWPlatformAdapter(transport: FixedPlatformHTTP([]), bridge: bridge)
        let input = try LegacyJSON(Data(#"{"code":200,"data":{"id":99,"pn":0,"total":0,"musiclist":[]}}"#.utf8))
        let encoded = try await kw.wbdEncode(input)
        let outer = try await kw.wbdEncode(LegacyJSON(Data(#"{"code":200,"bangid":99,"data":{"id":93,"pn":0,"total":0,"musiclist":[]}}"#.utf8)))
        let wrongTotal = try await kw.wbdEncode(LegacyJSON(Data(#"{"code":200,"total":2,"data":{"id":93,"pn":0,"total":0,"musiclist":[]}}"#.utf8)))
        let index = try F03Fixtures(.tx).responses("board")[0]
        let cases: [(PlatformID, String, [PlatformHTTPResponse])] = [
            (.kw, "kw__93", [.init(String(encoded.prefix { $0 != "&" }.dropFirst(5)))]),
            (.kw, "kw__93", [.init(String(outer.prefix { $0 != "&" }.dropFirst(5)))]),
            (.kw, "kw__93", [.init(String(wrongTotal.prefix { $0 != "&" }.dropFirst(5)))]),
            (.kg, "kg__8888", [.init(#"{"errcode":0,"data":{"rankid":99,"page":1,"total":0,"info":[]}}"#)]),
            (.tx, "tx__4", [index, .init(#"{"code":0,"toplist":{"data":{"data":{"topId":99,"totalNum":0},"songInfoList":[]}}}"#)]),
            (.tx, "tx__4", [index, .init(#"{"code":0,"toplist":{"topid":99,"data":{"data":{"topId":4,"totalNum":0},"songInfoList":[]}}}"#)]),
            (.tx, "tx__4", [index, .init(#"{"code":0,"toplist":{"totalNum":2,"data":{"data":{"topId":4,"totalNum":0},"songInfoList":[]}}}"#)]),
            (.wy, "wy__42", [.init(#"{"code":200,"playlist":{"id":99,"trackCount":0,"trackIds":[]}}"#)]),
            (.mg, "mg__42", [.init(#"{"code":"000000","columnId":99,"columnInfo":{"columnId":42,"totalCount":0,"contents":[]}}"#)]),
            (.mg, "mg__42", [.init(#"{"code":"000000","totalCount":2,"columnInfo":{"columnId":42,"totalCount":0,"contents":[]}}"#)]),
            (.mg, "mg__42", [.init(#"{"code":"000000","columnInfo":{"columnId":"99","totalCount":0,"contents":[]}}"#)])
        ]
        for (platform, id, responses) in cases {
            let service = PlatformLeaderboardService(transport: FixedPlatformHTTP(responses), bridge: bridge)
            await #expect(throws: incompleteOnlineList) { try await service.getAllLeaderboardTracks(platform: platform, boardId: id) }
        }
    }
}
