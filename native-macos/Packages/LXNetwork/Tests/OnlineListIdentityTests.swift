import Foundation
import LXDomain
import LXPlatformJS
import Testing
@testable import LXNetwork

@Suite("来源列表的响应身份")
struct OnlineListIdentityTests {
    private let bridge = PlatformJSEngine()

    @Test("明确匹配的空单仍可作为完整快照，酷我按转接后的歌单号核对")
    func matchingEmptyLists() async throws {
        let cases: [(PlatformID, String, [PlatformHTTPResponse])] = [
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

    @Test("榜单响应中明确的另一榜单编号不能用来覆盖目标榜单")
    func wrongBoard() async throws {
        let kw = KWPlatformAdapter(transport: FixedPlatformHTTP([]), bridge: bridge)
        let input = try LegacyJSON(Data(#"{"code":200,"data":{"id":99,"pn":0,"total":0,"musiclist":[]}}"#.utf8))
        let encoded = try await kw.wbdEncode(input)
        let index = try F03Fixtures(.tx).responses("board")[0]
        let cases: [(PlatformID, String, [PlatformHTTPResponse])] = [
            (.kw, "kw__93", [.init(String(encoded.prefix { $0 != "&" }.dropFirst(5)))]),
            (.kg, "kg__8888", [.init(#"{"errcode":0,"data":{"rankid":99,"page":1,"total":0,"info":[]}}"#)]),
            (.tx, "tx__4", [index, .init(#"{"code":0,"toplist":{"data":{"data":{"topId":99,"totalNum":0},"songInfoList":[]}}}"#)]),
            (.wy, "wy__42", [.init(#"{"code":200,"playlist":{"id":99,"trackCount":0,"trackIds":[]}}"#)]),
            (.mg, "mg__42", [.init(#"{"code":"000000","columnInfo":{"columnId":"99","totalCount":0,"contents":[]}}"#)])
        ]
        for (platform, id, responses) in cases {
            let service = PlatformLeaderboardService(transport: FixedPlatformHTTP(responses), bridge: bridge)
            await #expect(throws: incompleteOnlineList) { try await service.getAllLeaderboardTracks(platform: platform, boardId: id) }
        }
    }
}
