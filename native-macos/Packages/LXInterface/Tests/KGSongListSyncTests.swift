import Foundation
import LXDomain
import LXInterface
import LXLibrary
import LXNetwork
import LXPlatformJS
import Testing

@Suite("酷狗不完整的远端快照不得改变 SQLite 收藏")
struct KGSongListSyncTests {
    private typealias Step = (String, PlatformHTTPResponse)

    private func response(_ path: String, _ body: String, status: Int = 200) -> Step {
        let headers = status == 206 ? ["Content-Range": "bytes 0-\(body.utf8.count - 1)/4096"] : [:]
        return (path, .init(statusCode: status, headers: headers, body: Data(body.utf8)))
    }

    private func verifyRejection(_ id: String, _ steps: [Step], sourceLocation: SourceLocation = #_sourceLocation) async throws {
        let engine = PlatformJSEngine()
        let seed = try SourceListRemote(tracks: [
            .init(source: .kg, songmid: "1", name: "原曲一", singer: "甲", hash: "h1"),
            .init(source: .kg, songmid: "2", name: "原曲二", singer: "乙", hash: "h2"),
        ], total: 2)
        enum Operation: CaseIterable { case first, merge, overwrite, auto }
        for operation in Operation.allCases {
            let (root, url) = try makeTempDB("kg")
            defer { try? FileManager.default.removeItem(at: root) }
            let db = try LibraryDatabaseStore(at: url)
            let store = SQLiteSourceListStore(db: db)
            let http = FixedPlatformTransport()
            for (path, response) in steps { http.setResponses(for: path, [response]) }
            let sync = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: http, bridge: engine),
                                                 songLists: .init(transport: http, bridge: engine))
            if operation != .first {
                let writer = SourceListSyncCoordinator(store: store) { _, _ in seed }
                let saved = try #require(try await writer.collect(source: .kg, sourceListId: id, name: "原歌单"))
                let meta = try LegacyJSON(Data(#"{"filePath":"/synthetic/custom.flac","songId":"/synthetic/custom.flac"}"#.utf8))
                try await db.addTracks(to: saved.id, tracks: [
                    .init(id: "local_custom", name: "本地歌曲", singer: "我", source: "local", meta: meta)
                ], location: .bottom)
            }
            let before = try await store.sourceList(source: .kg, sourceListId: id)
            let rejection: (any Error)?
            do {
                if let before {
                    if operation == .auto {
                        let failures = try await sync.autoUpdate(listIds: [before.id])
                        #expect(failures.map(\.listId) == [before.id], sourceLocation: sourceLocation)
                        rejection = failures.first?.error
                    } else {
                        try await sync.update(before, mode: operation == .merge ? .merge : .overwrite)
                        rejection = nil
                    }
                } else {
                    try await sync.collect(source: .kg, sourceListId: id, name: "新收藏")
                    rejection = nil
                }
            } catch { rejection = error }
            // 夹具耗尽或请求走错路径会返回 404，不能充当内容校验通过的证据。
            switch rejection as? PlatformError {
            case .invalidResponse, .httpStatus(206, _): break
            default: Issue.record("\(operation) 未正确拒绝异常响应 \(String(describing: rejection))", sourceLocation: sourceLocation)
            }
            #expect(try await store.sourceList(source: .kg, sourceListId: id) == before, sourceLocation: sourceLocation)
            try await db.close()

            let cold = try LibraryDatabaseStore(at: url)
            let record = try await SQLiteSourceListStore(db: cold).sourceList(source: .kg, sourceListId: id)
            if operation == .first {
                #expect(try await cold.listPlaylists().isEmpty, sourceLocation: sourceLocation)
            } else {
                #expect(record?.musicIds == ["1_h1", "2_h2", "local_custom"], sourceLocation: sourceLocation)
                #expect(record?.snapshot == before?.snapshot, sourceLocation: sourceLocation)
                #expect(record?.updatedAt == before?.updatedAt, sourceLocation: sourceLocation)
            }
            try await cold.close()
        }
    }

    private let global = "https://m.kugou.com/share/?global_collection_id=gcid_1"
    private let chain = "https://m.kugou.com/share/?chain=abc"
    private let code = "酷狗码:123456"
    private var empty: Step { response("special/info_v2", #"{"errcode":0,"data":{"specialname":"单","songcount":0,"global_collection_id":"gcid_1"}}"#) }

    @Test("榜单外层页码、总数或内层同义数量矛盾")
    func board() async throws {
        for body in [
            #"{"errcode":0,"page":2,"data":{"page":1,"total":0,"info":[]}}"#,
            #"{"errcode":0,"total":2,"data":{"page":1,"total":0,"info":[]}}"#,
            #"{"errcode":0,"data":{"page":1,"total":0,"songcount":2,"info":[]}}"#
        ] {
            try await verifyRejection("board__kg__8888", [response("rank/song", body)])
        }
    }

    @Test("酷狗码直返错页或转接信息与已返回的歌曲冲突")
    func command() async throws {
        try await verifyRejection(code, [response("/command/", #"{"errcode":0,"page":1,"data":{"page":2,"info":{"name":"码","count":0},"list":[]}}"#)])
        try await verifyRejection(code, [response("/command/", #"{"errcode":0,"data":{"info":{"global_collection_id":"gcid_1","count":0},"list":[{"hash":"h1"}]}}"#), empty])
    }

    @Test("分享页同义总数冲突，主接口和 PC 备用均不得清空收藏")
    func share() async throws {
        let initial = response("schain/transfer", #"{"errcode":0,"data":{"id":42,"info":{"count":0}}}"#)
        let html = response("m.kugou.com/share/", #"var phpParam = {"specialname":"单","songcount":0,"total":2};"#)
        try await verifyRejection(chain, [initial, html, response("get_other_list_file", #"{"errcode":0,"data":{"info":[]}}"#)])
        try await verifyRejection(chain, [initial, html, response("get_other_list_file", "", status: 502),
                                          response("www.kugou.com/share/", "var dataFromSmarty = [];")])
    }

    @Test("同一目标多条元信息互相矛盾，或响应明确属于另一歌单")
    func identity() async throws {
        let zlist = "https://m.kugou.com/share/zlist.html?listid=42"
        for (link, info) in [
            (zlist, #"[{"listid":42,"name":"甲","count":0},{"listid":42,"name":"甲","count":2}]"#),
            (zlist, #"[{"listid":99,"name":"乙","count":0}]"#),
            (chain + "&global_collection_id=gcid_1", #"[{"name":"甲","global_collection_id":"gcid_1","count":0},{"name":"甲","global_collection_id":"gcid_1","count":2}]"#),
            (chain + "&global_collection_id=gcid_1", #"[{"name":"乙","global_collection_id":"gcid_9","count":0}]"#)
        ] {
            try await verifyRejection(link, [response("zlist/list", #"{"errcode":0,"data":{"info":\#(info),"list":{"info":[]}}}"#)])
        }
        try await verifyRejection(global, [response("special/info_v2", #"{"errcode":0,"data":{"specialname":"乙","global_collection_id":"gcid_9","songcount":0}}"#)])
        try await verifyRejection(global, [response("special/info_v2", #"{"errcode":0,"data":{"specialname":"甲","songcount":0,"info":[{"global_collection_id":"gcid_1","count":2}]}}"#)])
    }

    @Test("解码和分享落地页不得丢弃同一目标的已知总数")
    func resolvedTotal() async throws {
        let meta = #"{"global_collection_id":"gcid_1","songcount":2}"#
        try await verifyRejection("https://m.kugou.com/songlist/gcid_1", [
            response("batch_decode", #"{"errcode":0,"data":{"list":[\#(meta)]}}"#), empty
        ])
        try await verifyRejection("https://m.kugou.com/songlist/example", [response("/songlist/example", meta), empty])
    }

    @Test("失败业务码和部分 HTTP 响应均不能作为完整快照")
    func status() async throws {
        try await verifyRejection(global, [response("special/info_v2", #"{"error_code":0,"errcode":8,"data":{"specialname":"单","songcount":0}}"#)])
        try await verifyRejection(global, [response("special/info_v2", #"{"errcode":0,"data":{"specialname":"单","songcount":0}}"#, status: 206)])
        try await verifyRejection("id_42", [response("special/single/42", #"global = {name:"单",songcount:0}; global.data = [];"#, status: 206)])
        for key in ["err_code", "error_code"] {
            try await verifyRejection(global, [
                response("special/info_v2", #"{"errcode":0,"data":{"specialname":"单","songcount":1}}"#),
                response("get_other_list_file", #"{"\#(key)":22,"data":{"page":1,"info":[{"hash":"h1"}]}}"#),
                response("album_audio/audio", #"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"hash":"h1","filesize":"1024"},"album_info":{"album_id":8,"album_name":"专"},"songname":"曲","author_name":"甲"}]]}"#)
            ])
        }
    }

    @Test("普通页多个有效列表赋值不能只采用第一个空数组")
    func ambiguousHTML() async throws {
        try await verifyRejection("id_42", [response("special/single/42",
            #"global = {name:"单",songcount:0}; global.data = []; global.data = [{"hash":"h1"}];"#)])
    }
}
