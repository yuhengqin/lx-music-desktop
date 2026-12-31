import Foundation
import LXDomain
import LXInterface
import LXLibrary
import LXNetwork
import LXPlatformJS
import Testing

@Suite("不完整或目标不符的远端快照不得改变 SQLite 收藏")
struct SourceListRejectionTests {
    private typealias Step = (String, PlatformHTTPResponse)

    private func response(_ path: String, _ body: String, status: Int = 200) -> Step {
        let headers = status == 206 ? ["Content-Range": "bytes 0-\(body.utf8.count - 1)/4096"] : [:]
        return (path, .init(statusCode: status, headers: headers, body: Data(body.utf8)))
    }

    private func verifyRejection(_ id: String, _ steps: [Step], platform: PlatformID = .kg,
                                 sourceLocation: SourceLocation = #_sourceLocation) async throws {
        let engine = PlatformJSEngine()
        let tracks = ["1", "2"].map { mid in
            PlatformTrack(source: platform, songmid: mid, name: "原曲" + mid, singer: "甲",
                          hash: platform == .kg ? "h" + mid : nil, copyrightId: platform == .mg ? "c" + mid : nil,
                          strMediaMid: platform == .tx ? "m" + mid : nil)
        }
        let seed = try SourceListRemote(tracks: tracks, total: 2)
        let remoteIDs = platform == .kg ? ["1_h1", "2_h2"] : ["\(platform.rawValue)_1", "\(platform.rawValue)_2"]
        let expectedIDs = remoteIDs + ["local_custom"]
        enum Operation: CaseIterable { case first, merge, overwrite, auto }
        for operation in Operation.allCases {
            let (root, url) = try makeTempDB(platform.rawValue)
            defer { try? FileManager.default.removeItem(at: root) }
            let db = try LibraryDatabaseStore(at: url)
            let store = SQLiteSourceListStore(db: db)
            let http = FixedPlatformTransport()
            for (path, response) in steps { http.setResponses(for: path, [response]) }
            let sync = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: http, bridge: engine),
                                                 songLists: .init(transport: http, bridge: engine))
            if operation != .first {
                let writer = SourceListSyncCoordinator(store: store) { _, _ in seed }
                let saved = try #require(try await writer.collect(source: platform, sourceListId: id, name: "原歌单"))
                let meta = try LegacyJSON(Data(#"{"filePath":"/synthetic/custom.flac","songId":"/synthetic/custom.flac"}"#.utf8))
                try await db.addTracks(to: saved.id, tracks: [
                    .init(id: "local_custom", name: "本地歌曲", singer: "我", source: "local", meta: meta)
                ], location: .bottom)
            }
            let before = try await store.sourceList(source: platform, sourceListId: id)
            if operation != .first {
                try #require(before?.musicIds == expectedIDs)
                try #require(before?.snapshot?.remoteIds == remoteIDs)
            }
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
                    try await sync.collect(source: platform, sourceListId: id, name: "新收藏")
                    rejection = nil
                }
            } catch { rejection = error }
            // 夹具耗尽或请求走错路径会返回 404，不能充当内容校验通过的证据。
            switch rejection as? PlatformError {
            case .invalidResponse, .httpStatus(206, _): break
            default: Issue.record("\(operation) 未正确拒绝异常响应 \(String(describing: rejection))", sourceLocation: sourceLocation)
            }
            #expect(try await store.sourceList(source: platform, sourceListId: id) == before, sourceLocation: sourceLocation)
            try await db.close()

            let cold = try LibraryDatabaseStore(at: url)
            let record = try await SQLiteSourceListStore(db: cold).sourceList(source: platform, sourceListId: id)
            if operation == .first {
                #expect(try await cold.listPlaylists().isEmpty, sourceLocation: sourceLocation)
            } else {
                #expect(record?.musicIds == expectedIDs, sourceLocation: sourceLocation)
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

    @Test("酷狗落地页不能丢掉包裹目标的失败状态、页码、数量或编号")
    func kgLandingEnvelope() async throws {
        let id = "https://m.kugou.com/songlist/example"
        for page in [
            #"{"status":0,"errcode":5,"data":{"global_collection_id":"gcid_1","songcount":0}}"#,
            #"{"status":1,"errcode":0,"songcount":2,"data":{"global_collection_id":"gcid_1","songcount":0}}"#,
            #"{"status":1,"data":{"error_code":9,"info":{"global_specialid":"gcid_1"}}}"#,
            #"<script>var result={err_code:3,data:[{global_collection_id:"gcid_1"}]};</script>"#,
            #"<script>var result={page:2,data:{list:{global_specialid:"gcid_1"}}};</script>"#,
            #"{"specialid":99,"data":{"global_specialid":"gcid_1","specialid":42}}"#,
            #"{"song_count":2,"data":{"global_collection_id":"gcid_1"}}"#
        ] {
            try await verifyRejection(id, [response("songlist/example", page), empty])
        }
    }

    @Test("酷狗普通页内联或单独赋值的失败状态不能清空收藏")
    func kgFailedStatus() async throws {
        for page in [
            #"global = {name:"单",specialid:42,songcount:0,status:0}; global.data=[];"#,
            #"global = {name:"单",specialid:42,songcount:0}; global.status=0; global.data=[];"#
        ] {
            try await verifyRejection("id_42", [response("special/single/42", page)])
        }
    }

    @Test("酷狗普通页的复合赋值不能按左侧对象清空收藏", arguments: [
        #"&& {status:0,songcount:2}"#,
        #"? {status:0,songcount:2} : {}"#,
        #".metadata"#
    ])
    func kgCompoundMetadata(_ suffix: String) async throws {
        let page = #"<script>var global={name:"甲",specialid:42,songcount:0} \#(suffix);global.data=[];</script>"#
        try await verifyRejection("id_42", [response("special/single/42", page)])
    }

    @Test("咪咕歌曲页和详情的外层编号不能被内层正确编号掩盖")
    func miguEnvelope() async throws {
        for (page, info) in [(99, 42), (42, 99)] {
            try await verifyRejection("42", [
                response("/resource/playlist/song/", #"{"code":"000000","playlistId":\#(page),"data":{"playlistId":42,"pageNo":1,"totalCount":0,"songList":[]}}"#),
                response("/resource/playlist/v2.0", #"{"code":"000000","playlistId":\#(info),"data":{"title":"单","playlistId":42,"totalCount":0}}"#)
            ], platform: .mg)
        }
    }

    @Test("酷我专辑请求失败或波点错页时不得写入空单")
    func kuwoInvalidEmpty() async throws {
        try await verifyRejection("digest-13__42", [
            response("stype=albuminfo", #"{"albumid":42,"result":"error","name":"专辑","songnum":0,"musiclist":[]}"#)
        ], platform: .kw)
        try await verifyRejection("https://h5app.kuwo.cn/m/bodian/collection.html?playlistId=42&source=4", [
            response("&pn=1&", #"{"code":200,"data":{"playlistId":42,"pn":2,"pageSize":50,"total":0,"list":[]}}"#),
            response("/playlist/info/", #"{"code":200,"data":{"playlistId":42,"name":"单"}}"#)
        ], platform: .kw)
    }

    @Test("网易外层与片段编号冲突时不得采用片段指向的空单")
    func neteaseFragmentConflict() async throws {
        try await verifyRejection("https://music.163.com/playlist?id=42#/playlist?id=99", [
            response("interface.music.163.com", #"{"code":200,"playlist":{"id":99,"name":"另一单","trackCount":0,"trackIds":[],"tracks":[]},"privileges":[]}"#)
        ], platform: .wy)
    }

    @Test("百分号编码的片段键仍约束网易歌单编号")
    func encodedFragmentConflict() async throws {
        try await verifyRejection("https://music.163.com/playlist?id=99#%69d=42", [
            response("interface.music.163.com", #"{"code":200,"playlist":{"id":99,"name":"另一单","trackCount":0,"trackIds":[]},"privileges":[]}"#)
        ], platform: .wy)
    }

    @Test("QQ 主接口及备用接口每层给出的曲数都必须与完整列表一致")
    func qqCountConflict() async throws {
        let path = "fcg_ucc_getcdinfo_byids_cp.fcg"
        try await verifyRejection("42", [
            response(path, #"{"code":0,"subcode":0,"songnum":2,"cdlist":[{"dissid":"42","dissname":"单","songnum":0,"songlist":[]}]}"#)
        ], platform: .tx)
        for layer in ["root", "req", "dirinfo"] {
            let root = layer == "root" ? 2 : 0
            let req = layer == "req" ? 2 : 0
            let info = layer == "dirinfo" ? 2 : 0
            try await verifyRejection("42", [
                response(path, #"{"code":0,"subcode":1}"#),
                response("u.y.qq.com", """
                    {"code":0,"total_song_num":\(root),"req_1":{"code":0,"songnum":\(req),"data":{
                    "dirinfo":{"disstid":42,"total_song_num":\(info),"title":"单"},"total_song_num":0,"songlist":[]}}}
                    """)
            ], platform: .tx)
        }
    }

    @Test("咪咕曲目页或详情的别名业务码失败时不能发布空单")
    func miguStatusConflict() async throws {
        for (list, meta) in [("900001", "000000"), ("000000", "900001")] {
            try await verifyRejection("42", [
                response("/resource/playlist/song/", #"{"code":"000000","returnCode":"\#(list)","data":{"playlistId":42,"pageNo":1,"totalCount":0,"songList":[]}}"#),
                response("/resource/playlist/v2.0", #"{"code":"000000","returnCode":"\#(meta)","data":{"playlistId":42,"title":"单","totalCount":0}}"#)
            ], platform: .mg)
        }
    }

    @Test("波点个人收藏的用户身份和酷我专辑行的发行不能被请求覆盖")
    func kuwoSecondaryIdentity() async throws {
        try await verifyRejection("https://h5app.kuwo.cn/m/bodian/collection.html?playlistId=42&source=5&uid=55", [
            response("/playlist/42/musicList", #"{"code":200,"data":{"playlistId":42,"pn":1,"total":0,"list":[]}}"#),
            response("/users/pub/55", #"{"code":200,"data":{"userInfo":{"uid":99,"nickname":"另一用户"}}}"#)
        ], platform: .kw)
        try await verifyRejection("digest-13__42", [
            response("stype=albuminfo", """
                {"albumid":42,"name":"专辑","songnum":1,"musiclist":[
                    {"albumid":99,"id":17,"name":"歌曲","artist":"歌手","duration":180,"formats":"MP3128"}]}
                """)
        ], platform: .kw)
    }

    @Test("请求 42 却返回 99 的完整空单，首次收藏和三种更新均拒绝")
    func wrongPlaylist() async throws {
        try await verifyRejection("42", [
            response("nplserver.kuwo.cn", #"{"result":"ok","pid":99,"pn":0,"rn":50,"total":0,"title":"B","musiclist":[]}"#)
        ], platform: .kw)
        try await verifyRejection("42", [
            response("interface.music.163.com", #"{"code":200,"playlist":{"id":99,"name":"B","trackCount":0,"trackIds":[],"tracks":[]},"privileges":[]}"#)
        ], platform: .wy)
        for key in ["dissid", "disstid"] {
            try await verifyRejection("42", [
                response("fcg_ucc_getcdinfo_byids_cp.fcg", #"{"code":0,"subcode":0,"cdlist":[{"\#(key)":"99","dissname":"B","songnum":0,"songlist":[]}]}"#)
            ], platform: .tx)
        }
        for (page, info) in [(99, 42), (42, 99)] {
            try await verifyRejection("42", [
                response("/resource/playlist/song/", #"{"code":"000000","data":{"pageNo":1,"playlistId":"\#(page)","totalCount":0,"songList":[]}}"#),
                response("/resource/playlist/v2.0", #"{"code":"000000","data":{"title":"B","playlistId":\#(info),"totalCount":0}}"#)
            ], platform: .mg)
        }
    }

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

    @Test("酷狗码转接普通页或全局接口时不得丢弃已知身份")
    func kgCodeIdentity() async throws {
        try await verifyRejection(code, [
            response("/command/", #"{"errcode":0,"data":{"info":{"type":2,"id":42,"specialid":99,"count":0}}}"#),
            response("special/single/42", #"global={name:"乙",specialid:42,songcount:0};global.data=[];"#)
        ])
        try await verifyRejection(code, [
            response("/command/", #"{"errcode":0,"data":{"info":{"type":2,"global_collection_id":"g1","specialid":42,"count":0}}}"#),
            response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g1","specialid":99,"specialname":"乙","songcount":0}}"#)
        ])
    }

    @Test("片段内的酷狗身份不能被落地页、外层参数或另一张全局歌单替换")
    func kgFragmentIdentity() async throws {
        let wrong = response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g99","specialname":"乙","songcount":0}}"#)
        let landing = response("m.kugou.com/", #"{"global_collection_id":"g99","songcount":0}"#)
        for id in [
            "https://m.kugou.com/#/share/?global_specialid=g1",
            "https://m.kugou.com/#/share/?global_collection_id=g1",
            "https://m.kugou.com/share/?global_collection_id=g99#/share/?global_specialid=g1",
            "https://m.kugou.com/share/?global_specialid=g99#/share/?global_specialid=g1"
        ] {
            try await verifyRejection(id, [landing, wrong])
        }
    }

    @Test("先从命中行取得次级编号再排除其他候选，任一顺序均拒收同单不同总数")
    func kgDerivedIdentity() async throws {
        let id = "https://m.kugou.com/share/zlist.html?global_collection_id=g1"
        let first = #"{"name":"甲","global_collection_id":"g1","specialid":42,"listid":75,"count":0}"#
        for keys in [#""specialid":42,"listid":75"#, #""specialid":42"#, #""global_specialid":"g2","listid":75"#] {
            let second = #"{"name":"甲",\#(keys),"count":2}"#
            for rows in ["\(first),\(second)", "\(second),\(first)"] {
                let payload = #"{"errcode":0,"data":{"info":[\#(rows)],"list":{"info":[]}}}"#
                try await verifyRejection(id, [response("zlist/list", payload)])
            }
        }
        let listOnly = "https://m.kugou.com/share/zlist.html?listid=75"
        let peer = #"{"global_specialid":"g1","listid":76,"count":2}"#
        try await verifyRejection(listOnly, [
            response("zlist/list", #"{"errcode":0,"data":{"info":[\#(peer),\#(first)],"list":{"info":[]}}}"#)
        ])
    }

    @Test("酷狗码歌单类型的等值写法与损坏类型均不能放行另一张歌单")
    func kgNumericIdentity() async throws {
        let other = response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g1","specialid":99,"specialname":"乙","songcount":0}}"#)
        for type in ["2.0", "2e0", "20e-1", #""2.0""#, "2.1", "false", "null", #""2bad""#] {
            let payload = #"{"errcode":0,"data":{"info":{"type":\#(type),"id":42,"global_collection_id":"g1","count":0}}}"#
            try await verifyRejection(code, [response("/command/", payload), other])
        }
    }

    @Test("酷狗码指定全局编号时仍要核对歌单类型的 id 与同页或后续 specialid")
    func kgCodeGlobalSpecialIdentity() async throws {
        let other = response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g1","specialid":99,"specialname":"乙","songcount":0}}"#)
        for extra in [#","specialid":99"#, ""] {
            try await verifyRejection(code, [
                response("/command/", #"{"errcode":0,"data":{"info":{"type":2,"id":42,"global_collection_id":"g1","count":0\#(extra)}}}"#),
                other
            ])
        }
    }

    @Test("酷狗落地页、解码与分享接口降级不得换成另一张歌单")
    func kgShareIdentity() async throws {
        let meta = #"{"global_collection_id":"g1","listid":42,"songcount":0}"#
        let other = response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g1","listid":99,"specialname":"乙","songcount":0}}"#)
        try await verifyRejection("https://m.kugou.com/share/?global_collection_id=g1&listid=42", [other])
        try await verifyRejection("https://m.kugou.com/songlist/example", [response("/songlist/example", meta), other])
        try await verifyRejection("https://m.kugou.com/songlist/gcid_1", [
            response("batch_decode", #"{"errcode":0,"data":{"list":[\#(meta)]}}"#), other
        ])
        try await verifyRejection(chain, [
            response("schain/transfer", #"{"errcode":0,"data":\#(meta)}"#),
            response("zlist/list", "", status: 502), other
        ])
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

    @Test("酷狗候选中的同一身份不能借别名隐藏重复、数量或编号冲突")
    func kgAliasConflicts() async throws {
        let zlist = "https://m.kugou.com/share/zlist.html?global_collection_id=g1"
        let first = #"{"name":"甲","global_collection_id":"g1","count":0}"#
        let duplicate = #"{"name":"甲","global_specialid":"g1","count":2}"#
        for rows in [
            "[\(first),\(duplicate)]", "[\(duplicate),\(first)]",
            #"[{"name":"甲","global_collection_id":"g1","count":0},{"global_collection_id":"g2","global_specialid":"g1","count":2}]"#
        ] {
            try await verifyRejection(zlist, [
                response("zlist/list", #"{"errcode":0,"data":{"info":\#(rows),"list":{"info":[]}}}"#)
            ])
        }
        try await verifyRejection("https://m.kugou.com/share/zlist.html?listid=42", [
            response("zlist/list", #"{"errcode":0,"data":{"info":[{"listid":42,"id":99,"name":"甲","count":0}],"list":{"info":[]}}}"#)
        ])
        try await verifyRejection(code, [
            response("/command/", #"{"errcode":0,"data":{"info":{"type":2,"global_collection_id":"g1","count":0}}}"#),
            response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g1","specialname":"甲","songcount":0,"info":[\#(first),\#(duplicate)]}}"#)
        ])
        try await verifyRejection(global + "&global_specialid=gcid_2", [empty])
        try await verifyRejection(chain + "&specialid=42", [
            response("schain/transfer", #"{"errcode":0,"data":{"id":99,"info":{"specialname":"乙","count":0},"list":[]}}"#)
        ])
        try await verifyRejection(zlist + "&listid=42", [
            response("zlist/list", #"{"errcode":0,"data":{"info":[\#(first),{"listid":42,"count":2}],"list":{"info":[]}}}"#)
        ])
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

    @Test("酷狗普通页混用 global 与 window.global 时仍须校验状态、数量、身份和列表唯一性")
    func kgWindowConflict() async throws {
        for extra in [
            "window.global.songcount=2;", "window.global.total=2;", "window.global.status=0;",
            "window.global.specialid=99;", #"window.global.data=[{"hash":"h1"}];"#,
            #"</script><script>window.global.songcount=2;"#, #"window["global"]["total"]=2;"#
        ] {
            let html = #"<script>var global={name:"甲",specialid:42,songcount:0};global.data=[];\#(extra)</script>"#
            try await verifyRejection("id_42", [response("special/single/42", html)])
        }
    }

    @Test("构造、隐式调用及模板表达式中的写入也不能作为未调用的局部样例跳过")
    func kgImplicitWrites() async throws {
        let base = #"var global={name:"A",specialid:42,songcount:0};global.data=[];"#
        for extra in [
            "class Load { constructor(){global.status=0;} } new Load();",
            #"class Fill { constructor(){global.data=[{"hash":"h1"}];} } new Fill();"#,
            "JSON.stringify({toJSON(){global.songcount=2;return 1;}});",
            "String({toString(){global.status=0;return 'ok';}});",
            #"const message=`${global.status=0}`;"#,
            #"function fill(){global.total=2;}const t=`${fill()}`;"#,
            #"const ui={refresh(){global.status=0;}};const key="refresh";ui[key]();"#,
            #"function bad(){global.status=0;}</script><script>window["bad"]();"#
        ] {
            try await verifyRejection("id_42", [response("special/single/42", "<script>\(base)\(extra)</script>")])
        }
    }

    @Test("跨脚本的转义属性、计算目标与隐式调用不可绕过校验")
    func kgComputedWrites() async throws {
        let base = #"var global={name:"甲",specialid:42,songcount:0};global.data=[];"#
        for extra in [
            #"</script><script>window["glo\u0062al"].status=0;"#,
            #"</script><script>window["glo"+"bal"].total=2;"#,
            #"const key="global";</script><script>window[key].status=0;"#,
            #"function fill(){global.status=0;}</script><script>window?.["fill"]();"#,
            #"function fill(){global.status=0;}</script><script>window["fi"+"ll"]();"#,
            #"const load=function(){global.status=0;}?.();"#,
            #"global.data.length ||= 2;"#
        ] {
            try await verifyRejection("id_42", [response("special/single/42", "<script>\(base)\(extra)</script>")])
        }
    }

    @Test("标签模板调用及顶层全局对象别名中的写入不能被跳过")
    func kgTaggedAndAliasedWrites() async throws {
        let base = #"var global={name:"甲",specialid:42,songcount:0};global.data=[];"#
        for extra in [
            "const result=function(){global.status=0;}`now`;",
            "const w=window;w.global.status=0;",
            #"const a=self;const b=a;b["global"].data=[{"hash":"h1"}];"#,
            "</script><script>const root=globalThis;</script><script>root.global.total=2;"
        ] {
            try await verifyRejection("id_42", [response("special/single/42", "<script>\(base)\(extra)</script>")])
        }
    }

    @Test("外层路径与片段路径、查询 chain 及非斜杠片段身份冲突均拒绝")
    func kgRoutePathConflicts() async throws {
        let wrongSpecial = response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g1","specialid":99,"specialname":"乙","songcount":0}}"#)
        let emptySpecial = response("special/single/99", #"global={name:"乙",specialid:99,songcount:0};global.data=[];"#)
        let emptyChain = response("schain/transfer", #"{"errcode":0,"data":{"info":{"name":"乙","count":0},"list":[]}}"#)
        let emptyGlobal = response("special/info_v2", #"{"errcode":0,"data":{"global_collection_id":"g99","specialname":"乙","songcount":0}}"#)
        let decoded = response("batch_decode", #"{"errcode":0,"data":{"list":[{"global_collection_id":"g2","songcount":0}]}}"#)
        for (id, steps) in [
            ("https://m.kugou.com/yy/special/single/42.html#/yy/special/single/99.html", [emptySpecial]),
            ("https://m.kugou.com/yy/special/single/42.html#/share/?global_collection_id=g1", [wrongSpecial]),
            ("https://m.kugou.com/songlist/gcid_1/#/songlist/gcid_2/", [decoded]),
            ("https://m.kugou.com/share/abc.html#/share/zlist.html?listid=75", [response("zlist/list", #"{"errcode":0,"data":{"info":[{"listid":75,"name":"乙","count":0}],"list":{"info":[]}}}"#)]),
            ("https://m.kugou.com/share/abc.html?chain=xyz", [emptyChain]),
            ("https://m.kugou.com/share/?global_collection_id=g99#?global_collection_id=g1", [emptyGlobal]),
            ("https://m.kugou.com/share/?global_collection_id=g99#global_specialid=g1", [emptyGlobal]),
            ("https://m.kugou.com/songlist/gcid_1/#/share/?global_collection_id=g2", [wrongSpecial])
        ] {
            try await verifyRejection(id, steps)
        }
    }

    @Test("候选数值等价与派生 listid 后的 id 别名冲突均不可掩盖同单差异")
    func kgDerivedNumericAndIDAliasConflicts() async throws {
        let listURL = "https://m.kugou.com/share/zlist.html?listid=75"
        let globalURL = "https://m.kugou.com/share/zlist.html?global_collection_id=g1"
        for (id, rows) in [
            (listURL, #"[{"name":"甲","listid":75,"count":0},{"name":"甲","listid":75.0,"count":2}]"#),
            (listURL, #"[{"name":"甲","listid":75.0,"count":2},{"name":"甲","listid":75,"count":0}]"#),
            (globalURL, #"[{"name":"甲","specialid":42.0,"count":2},{"name":"甲","global_collection_id":"g1","specialid":42,"count":0}]"#),
            (globalURL, #"[{"name":"甲","id":75,"count":2},{"name":"甲","global_collection_id":"g1","listid":75,"count":0}]"#),
            (globalURL, #"[{"name":"甲","global_collection_id":"g1","listid":75,"id":99,"count":0}]"#)
        ] {
            try await verifyRejection(id, [response("zlist/list", #"{"errcode":0,"data":{"info":\#(rows),"list":{"info":[]}}}"#)])
        }
    }

    @Test("正则吞行、全局根传参、表达式逃逸、模板转义与解构赋值均不得清空收藏")
    func kgLexicalAndEscapeWrites() async throws {
        let base = #"var global={name:"甲",specialid:42,songcount:0};global.data=[];"#
        for extra in [
            "var r=/^https?:\\/\\//;global.status=0;",
            "</script><script>const x=1,w=window;</script><script>w.global.status=0;",
            "</script><script>const w=window // comment\n</script><script>w.global.status=0;",
            "</script><script>const w=window /* ok */;</script><script>w.global.status=0;",
            "let w;w=window;w.global.status=0;",
            "const w=window.self;w.global.status=0;",
            "(function(w){w.global.status=0;})(window);",
            "(function(w){w.global.status=0;})(this);",
            #"function patch(w){w.global.data=[{"hash":"h1"}];}patch(window);"#,
            "const g=global||{};g.status=0;",
            #"const d=global.data||[];d.push({"hash":"h1"});"#,
            #"const d=true&&global.data;d.push({"hash":"h1"});"#,
            #"const d=true?global.data:[];d.push({"hash":"h1"});"#,
            #"const d=[global.data][0];d.push({"hash":"h1"});"#,
            "const {global:g}=window;g.status=0;",
            "[global.status]=[0];",
            "({status:global.status}={status:0});",
            "for (global.status of [0]) {}",
            #"const s=`${window["glo\u0062al"].status=0}`;"#,
            #"const s=`${window["glo"+"bal"].status=0}`;"#,
            #"const k="global";const s=`${window[k].status=0}`;"#
        ] {
            try await verifyRejection("id_42", [response("special/single/42", "<script>\(base)\(extra)</script>")])
        }
        try await verifyRejection("id_42", [response("special/single/42",
            #"<script>var global={name:"甲",specialid:42,songcount:2};global.data=[{"hash":"h1"},{"hash":"h2"}];const first=global.data[0];(first.hash)="evil";</script>"#)])
        let initial = response("schain/transfer", #"{"errcode":0,"data":{"id":42,"info":{"count":0}}}"#)
        let meta = #"var phpParam={"specialname":"甲","songcount":0};"#
        try await verifyRejection(chain, [
            initial, response("m.kugou.com/share/", meta + "const p=phpParam||{};p.songcount=2;"),
            response("get_other_list_file", #"{"errcode":0,"data":{"info":[]}}"#)
        ])
        for pc in [
            #"var dataFromSmarty=[];dataFromSmarty.push?.({"hash":"h1"});"#,
            #"var dataFromSmarty=[];const a=dataFromSmarty||[];a.push({"hash":"h1"});"#
        ] {
            try await verifyRejection(chain, [
                initial, response("m.kugou.com/share/", meta), response("get_other_list_file", "", status: 502),
                response("www.kugou.com/share/", pc)
            ])
        }
    }

    @Test("可选链、下标赋值和间接列表写入均不得提交快照")
    func kgIndirectWrites() async throws {
        let base = #"var global={name:"A",specialid:42,songcount:0};global.data=[];"#
        for extra in [
            #"global.data?.push({"hash":"h1"});"#,
            #"global?.data.push({"hash":"h1"});"#,
            #"window?.["global"]?.data?.["push"]({"hash":"h1"});"#,
            #"global.data[0]={"hash":"h1"};"#,
            "global.data.length++;",
            "global.data.map(item=>global.data.push(item));",
            "const k='global';window[k].status=0;",
            "const k=unknown;window[k].data=[];"
        ] {
            try await verifyRejection("id_42", [response("special/single/42", base + extra)])
        }
        let initial = response("schain/transfer", #"{"errcode":0,"data":{"id":42,"info":{"count":0}}}"#)
        let meta = response("m.kugou.com/share/", #"var phpParam={"specialname":"甲","songcount":0};"#)
        try await verifyRejection(chain, [
            initial, meta, response("get_other_list_file", "", status: 502),
            response("www.kugou.com/share/", #"var dataFromSmarty=[];dataFromSmarty?.push({"hash":"h1"});"#)
        ])
    }

    @Test("酷狗普通页括号、计算属性及不确定的列表写入不得生成空快照")
    func kgStaticConflicts() async throws {
        let base = #"window.global={name:"A",specialid:42,songcount:0};window.global.data=[];"#
        for page in [
            base + "(window.global).status=0;",
            base + "(window.global).total=2;",
            base + #"(window.global).data=[{"hash":"h1"}];"#,
            #"window.global={name:"A",specialid:42,songcount:0,["status"]:0};window.global.data=[];"#,
            #"window.global={name:"A",specialid:42,songcount:0,data:[{"hash":"h1"}]};window.global.data=[];"#,
            base + #"((window)["global"])["specialid"]=99;"#,
            base + #"window.global["sta"+"tus"]=0;"#,
            base + #"window.global['sta\x74us']=0;"#,
            base + #"window.global.st\u0061tus=0;"#,
            base + "++window.global.songcount;",
            base + "globalThis.window.global.status=0;",
            base + "this.global.total=2;",
            base + #"window.global.data.push({"hash":"h1"});"#,
            base + #"Object.assign(window.global, {status:0});"#,
            base + "if (true) { window.global.status=0; }"
        ] {
            try await verifyRejection("id_42", [response("special/single/42", "<script>\(page)</script>")])
        }
    }

    @Test("不能把调用中的函数、立即执行表达式或条件分支中的写入当作可信顶层数据")
    func kgAmbiguousScope() async throws {
        for page in [
            #"<script>var global={name:"A",songcount:0};global.data=[];function change(){window.global.status=0;}</script><script>change();</script>"#,
            #"var global={name:"A",songcount:0};global.data=[];(function change(){global.total=2;})();"#,
            #"function init(){var global={name:"局部",songcount:0};global.data=[];}init();"#,
            #"if (enabled) { var global={name:"条件",songcount:0};global.data=[]; }"#,
            #"if (enabled) window.global={name:"条件",songcount:0};if (enabled) window.global.data=[];"#,
            """
            var global={name:"A",songcount:0};global.data=[];
            const preview = window => window.global.status=1
            window.global.total=2;
            """,
            #"const init = () => {var global={name:"局部",songcount:0};global.data=[];};init();"#
        ] {
            try await verifyRejection("id_42", [response("special/single/42", page)])
        }
    }

    @Test("分享与备用页不能忽略全局别名对有效元信息或列表的再次写入")
    func kgShareScopeConflicts() async throws {
        let initial = response("schain/transfer", #"{"errcode":0,"data":{"id":42,"info":{"count":0}}}"#)
        let meta = #"var phpParam={"specialname":"甲","songcount":0};"#
        try await verifyRejection(chain, [
            initial, response("m.kugou.com/share/", meta + "(window.phpParam).songcount=2;"),
            response("get_other_list_file", #"{"errcode":0,"data":{"info":[]}}"#)
        ])
        try await verifyRejection(chain, [
            initial, response("m.kugou.com/share/", meta), response("get_other_list_file", "", status: 502),
            response("www.kugou.com/share/", #"var dataFromSmarty=[];window.dataFromSmarty=[{"hash":"h1"}];"#)
        ])
    }
}
