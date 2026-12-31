import Foundation
import LXDomain
import LXPlatformJS
import Testing
@testable import LXNetwork

@Suite("酷狗歌单与榜单元信息")
struct KGListValidationTests {
    // 并发请求共用宿主队列，每次计算仍由引擎创建独立的 JS 上下文。
    private static let bridge = PlatformJSEngine()

    @Test("酷狗普通页只从有效赋值取歌单，忽略注释、字符串和歌曲自身的数量")
    func kgActiveAssignments() async throws {
        let f = try F03Fixtures(.kg)
        let page = #"""
        <script>const unrelated = /[}]/;</script>
        <script>
        /* global = {name:"旧",songcount:0}; global.data = []; */
        // global.data = [];
        const example = "global.data = [];";
        global = { name: "入夜", pic: "https://example.invalid/cover", songcount: 2, status: 1 };
        global.data = [{"hash":"h1","count":10,"status":0},{"hash":"h2"}];
        </script>
        """#
        let http = try FixedPlatformHTTP([.init(page), f.responses("detail")[1]])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        let result = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
        #expect(result.info.name == "入夜")
        #expect(result.hasVerifiedTotal && result.total == 2)
        #expect(try result.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
    }

    @Test("读取长度、首项、哈希或无关属性不改变两首歌单", arguments: [
        "const first=global.data[0];const name=first.hash;",
        "const first=global.data[0];const name=((first.hash));",
        "const first=global.data[0];const names=[first.hash];",
        "const first=global.data[0];const seen={};const known=first.hash in seen;",
        "const first=global.data[0];const cache={};cache[((first.hash))]=1;",
        "const first=global.data[0];</script><script>const cache={};cache[first.hash]=1;",
        "const first=global.data[0];const cache={};if (first.hash in cache) {}",
        "const seen={};const known=global.data[0].hash in seen;",
        "const cache={};cache[global.data[0].hash]=1;",
        "const hash=global.data[0].hash;",
        "const ids=global.data.map((item) => item.hash);",
        "const n=`${global.data.length}`;",
        "const w=window;const len=w.global.data.length;",
        "const w=window;const locale=w.navigator.language;",
        #"</script><script>const text=labels;const brace=/[}]/;"#,
        "const len=global.data.length;",
        "const first=global.data[0];",
        "const ids=global.data.map(item=>item.hash);",
        "const lang='locale';const text=window[lang];",
        #"const len=window?.["global"]?.data?.length;"#,
        #"function demo(window){window.global.status=0;}const ui={demo:1};"#,
        #"</script><script>const labels=['Can\'t'];"#,
        #"</script><script>function pick(k){return this[k];}pick('a');"#,
        #"</script><script>const o={get(k){return this[k];}};o.get('a');"#,
        #"</script><script>var self=this;var re=/[}]/;"#,
        #"var u=location.href.replace(/^https?:\/\//,"");"#,
        "\nconst lang=\"locale\"\nconst text=window[lang];",
        #"const title=`global playlist ${1}`;"#,
        #"const first=global.data[0];const label=first.hash+"!";"#
    ])
    func kgPureReads(_ extra: String) async throws {
        let f = try F03Fixtures(.kg)
        let page = #"<script>var global={name:"甲",specialid:42,songcount:2};global.data=[{"hash":"h1"},{"hash":"h2"}];\#(extra)</script>"#
        let http = try FixedPlatformHTTP([.init(page), f.responses("detail")[1]])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        let result = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
        #expect(result.hasVerifiedTotal && result.total == 2 && result.info.name == "甲")
        #expect(try result.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
    }

    @Test("首项哈希在分组、解构或独立脚本中被改写时不能按原歌单返回", arguments: [
        "((first.hash))='h3';",
        "((first.hash))+='3';",
        "delete ((first.hash));",
        "[first.hash,other]=values;",
        "({key:first.hash}=entry);",
        "({items:[first.hash]}=entry);",
        "for ([first.hash] of entries) {}",
        "for ((first.hash) in entries) {}",
        "for ([first.hash] in entries) {}",
        "for ({key:first.hash} of entries) {}",
        "if (flag) [first.hash]=values;",
        "function change(){ return [first.hash]=values; } change();",
        "</script><script>for (first.hash in entries) {}",
        "</script><script>((first.hash))='h3';",
        "</script><script>({key:first.hash}=entry);"
    ])
    func kgChangedAlias(_ edit: String) async throws {
        let f = try F03Fixtures(.kg)
        let page = #"<script>var global={name:"甲",specialid:42,songcount:2};global.data=[{"hash":"h1"},{"hash":"h2"}];const first=global.data[0];\#(edit)</script>"#
        let http = try FixedPlatformHTTP([.init(page), f.responses("detail")[1]])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        await #expect(throws: PlatformError.invalidResponse("无效或不唯一的酷狗歌单数据")) {
            try await service.getAllSongListDetail(platform: .kg, id: "id_42")
        }
        #expect(await http.requests.count == 1)
    }

    @Test("歌曲列表包含负数字段时词法器仍可交由 JSON 完整解析")
    func kgNegativeJSONNumber() async throws {
        let f = try F03Fixtures(.kg)
        let page = #"<script>var global={name:"甲",specialid:42,songcount:2};global.data=[{"hash":"h1","offset":-1},{"hash":"h2","offset":0}];</script>"#
        let http = try FixedPlatformHTTP([.init(page), f.responses("detail")[1]])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        let result = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
        #expect(result.hasVerifiedTotal && result.total == 2 && result.info.name == "甲")
        #expect(try result.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
    }

    @Test("大量无关脚本中仅有一次跨脚本调用也不能漏检")
    func kgLargeScriptReference() async throws {
        let extra = String(repeating: "sum+=1;", count: 60_000)
        let target = #"var global={name:"甲",specialid:42,songcount:0};global.data=[];function revise(){global.status=0;}"#
        for prefix in ["var sum=0;", "var self=this;var sum=0;"] {
            for call in ["", "revise();"] {
                let page = "<script>\(target)</script><script>\(prefix)\(extra)\(call)</script>"
                let http = FixedPlatformHTTP([.init(page)])
                let service = PlatformSongListService(transport: http, bridge: Self.bridge)
                if call.isEmpty {
                    let result = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
                    #expect(result.hasVerifiedTotal && result.total == 0 && result.list.isEmpty)
                } else {
                    await #expect(throws: PlatformError.invalidResponse("无效或不唯一的酷狗歌单数据")) {
                        try await service.getAllSongListDetail(platform: .kg, id: "id_42")
                    }
                }
            }
        }
    }

    @Test("酷狗普通页支持 window.global 及混合写法，忽略其他对象的同名属性")
    func kgWindowDetail() async throws {
        let f = try F03Fixtures(.kg)
        for root in ["window.global", #"window["global"]"#, "global"] {
            let page = #"""
            <script>other.global.status=0; other.window.global.data=[];
            \#(root)={name:"甲",specialid:42,songcount:2};window.global.total=2;
            window.global.data=[{"hash":"h1"},{"hash":"h2"}];</script>
            """#
            let http = try FixedPlatformHTTP([.init(page), f.responses("detail")[1]])
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let detail = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
            #expect(detail.info.name == "甲" && detail.hasVerifiedTotal && detail.total == 2)
            #expect(try detail.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
        }
    }

    @Test("酷狗普通页不把未调用函数的参数和局部变量当作页面歌单")
    func kgLocalScopes() async throws {
        let f = try F03Fixtures(.kg)
        for local in [
            #"function preview(window) { window.global.status=0; }"#,
            #"/* preview */ function preview(window) { window.global.status=0; }"#,
            #"function preview() { window.global.status=0; }"#,
            #"const preview = (globalThis) => { globalThis.global.total=0; };"#,
            #"function preview() { const global={name:"局部"}; global.data=[]; }"#,
            #"const preview = window => window.global.status=0;"#,
            #"const demo = {preview(self) { self.global.data=[]; }};"#
        ] {
            let html = #"""
            <script>var global={name:"A",specialid:42,songcount:2};
            \#(local)
            global.data=[{"hash":"h1"},{"hash":"h2"}];</script>
            """#
            let http = try FixedPlatformHTTP([.init(html), f.responses("detail")[1]])
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let detail = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
            #expect(detail.info.name == "A" && detail.total == 2 && detail.hasVerifiedTotal)
            #expect(try detail.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
        }
    }

    @Test("落地页、分享页和 PC 备用页忽略未调用函数中的局部样例")
    func kgShareLocalScopes() async throws {
        let landing = PlatformHTTPResponse(#"function demo(){var x={"global_collection_id":"g2"};}var target={"global_collection_id":"g1"};"#)
        let meta = PlatformHTTPResponse(#"{"errcode":0,"data":{"global_collection_id":"g1","specialname":"甲","songcount":0}}"#)
        let initial = PlatformHTTPResponse(#"{"errcode":0,"data":{"id":42,"info":{"count":0}}}"#)
        let share = PlatformHTTPResponse(#"function demo(){var phpParam={"songcount":1};}var phpParam={"specialname":"甲","songcount":0};"#)
        let pc = PlatformHTTPResponse(#"function demo(){var dataFromSmarty=[{"hash":"h1"}];}var dataFromSmarty=[];"#)
        let http = FixedPlatformHTTP([landing, meta, initial, share, .init("", status: 502), pc])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        for path in ["songlist/example", "share/?chain=abc"] {
            let detail = try await service.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/" + path)
            #expect(detail.info.name == "甲" && detail.list.isEmpty && detail.hasVerifiedTotal && detail.total == 0)
        }
        #expect(await http.requests.count == 6)
    }

    @Test("读取页面歌单的长度和数量不等于修改歌单")
    func kgReadOnlyReferences() async throws {
        let f = try F03Fixtures(.kg)
        let page = #"""
        <script>var global={name:"A",specialid:42,songcount:2};global.data=[{"hash":"h1"},{"hash":"h2"}];
        if (window.global && window.global.data.length === window.global.songcount) { showCount(global.songcount); }</script>
        """#
        let http = try FixedPlatformHTTP([.init(page), f.responses("detail")[1]])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        let detail = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
        #expect(detail.total == 2 && detail.hasVerifiedTotal)
        #expect(try detail.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
    }

    @Test("酷狗普通页支持带括号的静态目标、计算属性和带引号的下标")
    func kgStaticTarget() async throws {
        let f = try F03Fixtures(.kg)
        let html = #"""
        <script>(window).global={name:"A",["specialid"]:42,["songcount"]:2,["status"]:1};
        ((window)["global"])["data"]=[{"hash":"h1"},{"hash":"h2"}];</script>
        """#
        let http = try FixedPlatformHTTP([.init(html), f.responses("detail")[1]])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        let detail = try await service.getAllSongListDetail(platform: .kg, id: "id_42")
        #expect(detail.hasVerifiedTotal && detail.total == 2)
        #expect(try detail.list.map { try $0.sourceMusicId } == ["1_h1", "2_h2"])
    }

    @Test("片段内全局编号和 zlist 路径沿用到实际请求，同值别名不冲突")
    func kgFragmentRoute() async throws {
        let meta = PlatformHTTPResponse(#"{"errcode":0,"data":{"global_specialid":"g1","specialname":"甲","songcount":0}}"#)
        let list = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":[{"listid":75,"name":"甲","count":0}],"list":{"info":[]}}}"#)
        for (link, expected, reply) in [
            ("https://m.kugou.com/#/share/?global_specialid=g1", "global_specialid=g1", meta),
            ("https://m.kugou.com/?global_specialid=g1#/share/?global_collection_id=g1", "global_specialid=g1", meta),
            ("https://m.kugou.com/#/share/zlist.html?listid=75", "/zlist/list?listid=75", list),
            ("https://m.kugou.com/yy/special/single/42.html#/share/?global_collection_id=g1", "global_specialid=g1",
             PlatformHTTPResponse(#"{"errcode":0,"data":{"global_collection_id":"g1","specialid":42,"specialname":"甲","songcount":0}}"#)),
            ("https://m.kugou.com/share/zlist.html?global_collection_id=g1", "/zlist/list?global_collection_id=g1",
             PlatformHTTPResponse(#"{"errcode":0,"data":{"info":[{"id":75,"listid":75,"global_collection_id":"g1","name":"甲","count":0}],"list":{"info":[]}}}"#))
        ] {
            let http = FixedPlatformHTTP([reply])
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let result = try await service.getAllSongListDetail(platform: .kg, id: link)
            #expect(result.hasVerifiedTotal && result.total == 0 && result.info.name == "甲")
            let requests = await http.requests
            #expect(requests.count == 1 && requests.first?.url.contains(expected) == true)
        }
        let chainHTTP = FixedPlatformHTTP([.init(#"{"errcode":0,"data":{"info":{"name":"甲","count":0},"list":[]}}"#)])
        let chainService = PlatformSongListService(transport: chainHTTP, bridge: Self.bridge)
        let chainResult = try await chainService.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/share/abc.html?chain=abc")
        #expect(chainResult.hasVerifiedTotal && chainResult.total == 0 && chainResult.info.name == "甲")
        #expect(await chainHTTP.requests.first?.url.contains("chain=abc") == true)
    }

    @Test("歌单类型的完整数字表示保留普通页入口，其他类别的 id 继续独立")
    func kgNumericTypeRoute() async throws {
        for type in ["2.0", "2e0", "20e-1", #""2""#] {
            let info = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":{"type":\#(type),"id":42,"count":0}}}"#)
            let page = PlatformHTTPResponse(#"global={name:"甲",specialid:42,songcount:0};global.data=[];"#)
            let http = FixedPlatformHTTP([info, page])
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let result = try await service.getAllSongListDetail(platform: .kg, id: "酷狗码:123456")
            #expect(result.hasVerifiedTotal && result.total == 0 && result.info.name == "甲")
            #expect(await http.requests.last?.url.contains("special/single/42") == true)
        }
    }

    @Test("酷狗码与普通页身份相同时允许明确的空单")
    func kgCodeEmptyMatch() async throws {
        let http = FixedPlatformHTTP([
            .init(#"{"errcode":0,"data":{"info":{"type":2,"id":42,"specialid":42,"count":0}}}"#),
            .init(#"global={name:"甲",specialid:42,songcount:0};window.global.songcount=0;global.data=[];"#)
        ])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        let detail = try await service.getAllSongListDetail(platform: .kg, id: "酷狗码:123456")
        #expect(detail.hasVerifiedTotal && detail.total == 0 && detail.list.isEmpty)
    }

    @Test("酷狗码歌单类型的 id 可与全局接口吻合，其他类型的 id 不当作歌单编号")
    func kgCodeGlobalMatch() async throws {
        for (type, id) in [(2, 42), (4, 99)] {
            let http = FixedPlatformHTTP([
                .init(#"{"errcode":0,"data":{"info":{"type":\#(type),"id":\#(id),"global_collection_id":"g1","count":0}}}"#),
                .init(#"{"errcode":0,"data":{"global_specialid":"g1","specialid":42,"specialname":"甲","songcount":0}}"#)
            ])
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let detail = try await service.getAllSongListDetail(platform: .kg, id: "酷狗码:123456")
            #expect(detail.info.name == "甲" && detail.hasVerifiedTotal && detail.total == 0 && detail.list.isEmpty)
            #expect(await http.requests.count == 2)
        }
    }

    @Test("酷狗普通页与落地页不得忽略目标中声明的失败状态")
    func kgHTMLStatus() async throws {
        let special = PlatformHTTPResponse(#"global = {name:"单",err_code:5,songcount:0}; global.data = [];"#)
        let landing = PlatformHTTPResponse(#"{"global_collection_id":"one","songcount":0,"error_code":3}"#)
        let empty = PlatformHTTPResponse(#"{"errcode":0,"data":{"specialname":"单","songcount":0}}"#)
        let invalid = PlatformHTTPResponse(#"global = {name:"单",status:null,songcount:0}; global.data = [];"#)
        let failed = PlatformHTTPResponse(#"{"global_collection_id":"one","songcount":0,"status":0}"#)
        let link = "https://m.kugou.com/songlist/example"
        for (id, responses) in [("id_42", [special]), ("id_42", [invalid]), (link, [landing, empty]), (link, [failed, empty])] {
            let http = FixedPlatformHTTP(responses)
            let lists = PlatformSongListService(transport: http, bridge: Self.bridge)
            await #expect(throws: PlatformError.invalidResponse("酷狗列表请求失败")) {
                try await lists.getAllSongListDetail(platform: .kg, id: id)
            }
            #expect(await http.requests.count == 1)
        }
    }

    @Test("酷狗按请求身份选择元信息，其他目标的总数不覆盖合法空单")
    func kgMatchingMetadata() async throws {
        let zlist = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":[{"listid":99,"name":"另一单","count":2},{"listid":42,"name":"目标","count":0}],"list":{"info":[]}}}"#)
        let transfer = PlatformHTTPResponse(#"{"errcode":0,"data":{"id":42,"info":{"name":"目标"}}}"#)
        let html = PlatformHTTPResponse(#"var phpParam = {"specialname":"目标","song_count":0};"#)
        let rows = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":[]}}"#)
        let landing = PlatformHTTPResponse(#"<script>var data = {"other":{"songcount":3},"list":{"global_collection_id":"one","songcount":0}};</script>"#)
        let meta = PlatformHTTPResponse(#"{"error_code":0,"errcode":0,"data":{"global_collection_id":"one","specialname":"目标","songcount":0}}"#)
        let http = FixedPlatformHTTP([zlist, transfer, html, rows, landing, meta])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        for path in ["share/zlist.html?listid=42", "share/?chain=abc", "songlist/example"] {
            let detail = try await service.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/" + path)
            #expect(detail.info.name == "目标")
            #expect(detail.list.isEmpty && detail.total == 0 && detail.hasVerifiedTotal)
        }
    }

    @Test("酷狗落地页核对目标的上层状态，忽略旁支，合法空单仍可读")
    func kgLandingEnvelopeControls() async throws {
        let id = "https://m.kugou.com/songlist/example"
        let empty = PlatformHTTPResponse(#"{"errcode":0,"data":{"specialname":"空单","global_collection_id":"g1","songcount":0}}"#)
        for page in [
            #"{"status":1,"errcode":0,"data":{"global_collection_id":"g1","songcount":0}}"#,
            #"<script>var state={other:{status:0,songcount:2},status:1,data:{list:[{global_specialid:"g1",songcount:0}]}};</script>"#,
            #"<script>(function(){const state={specialid:42,data:{specialid:"042",global_collection_id:"g1"}};})();</script>"#
        ] {
            let http = FixedPlatformHTTP([.init(page), empty])
            let detail = try await PlatformSongListService(transport: http, bridge: Self.bridge)
                .getAllSongListDetail(platform: .kg, id: id)
            #expect(detail.total == 0 && detail.hasVerifiedTotal && detail.list.isEmpty)
        }
        let failed = PlatformHTTPResponse(#"{"status":0,"data":{"status":1,"encode_gic":"gcid_1"}}"#)
        let decoded = PlatformHTTPResponse(#"{"errcode":0,"data":{"list":[{"global_collection_id":"g1"}]}}"#)
        let http = FixedPlatformHTTP([failed, decoded, empty])
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        await #expect(throws: PlatformError.self) { try await service.getAllSongListDetail(platform: .kg, id: id) }
        #expect(await http.requests.count == 1)
    }

    @Test("酷狗唯一匹配的全局别名可用，其他歌单的总数不影响合法空单")
    func kgGlobalAliasMatch() async throws {
        for (key, other) in [("global_specialid", "global_collection_id"), ("global_collection_id", "global_specialid")] {
            let rows = #"[{"name":"乙","\#(other)":"g2","count":2},{"name":"甲","\#(key)":"g1","count":0}]"#
            let http = FixedPlatformHTTP([.init(#"{"errcode":0,"data":{"info":\#(rows),"list":{"info":[]}}}"#)])
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let id = "https://m.kugou.com/share/zlist.html?global_collection_id=g1"
            let detail = try await service.getAllSongListDetail(platform: .kg, id: id)
            #expect(detail.info.name == "甲" && detail.total == 0 && detail.hasVerifiedTotal && detail.list.isEmpty)
        }
    }

    @Test("酷狗全局编号的别名在分享页、解码结果与入口链接中均绑定同一歌单")
    func kgAliasTransfers() async throws {
        let meta = #"{"global_specialid":"g1","songcount":0}"#
        let final = PlatformHTTPResponse(#"{"errcode":0,"data":{"global_collection_id":"g1","specialname":"甲","songcount":0}}"#)
        let decoded = PlatformHTTPResponse(#"{"errcode":0,"data":{"list":[\#(meta)]}}"#)
        for (path, replies) in [("songlist/example", [PlatformHTTPResponse(meta), final]),
                                ("songlist/gcid_1", [decoded, final]), ("share/?global_specialid=g1", [final])] {
            let http = FixedPlatformHTTP(replies)
            let service = PlatformSongListService(transport: http, bridge: Self.bridge)
            let detail = try await service.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/" + path)
            #expect(detail.info.name == "甲" && detail.total == 0 && detail.hasVerifiedTotal && detail.list.isEmpty)
            #expect(await http.requests.last?.url.contains("global_specialid=g1") == true)
        }
    }

    @Test("酷狗码转接携带相同数量但不同歌曲时拒绝覆盖")
    func kgCodeDifferentHashes() async throws {
        let initial = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":{"type":2,"id":42,"count":2},"list":[{"hash":"h1"},{"hash":"bad"}]}}"#)
        let f = try F03Fixtures(.kg)
        let http = try FixedPlatformHTTP([initial] + f.responses("detail"))
        let service = PlatformSongListService(transport: http, bridge: Self.bridge)
        await #expect(throws: incompleteOnlineList) {
            try await service.getAllSongListDetail(platform: .kg, id: "酷狗码:123456")
        }
    }

    @Test("酷狗榜单第二页外层页码仍为 1 时拒收，即使内层正确且歌曲未重复")
    func kgBoardOuterPage() async throws {
        let f = try F03Fixtures(.kg)
        var pages = try f.responses("board")
        var second = try #require(try JSONSerialization.jsonObject(with: pages[1].body) as? [String: Any])
        second["page"] = 1
        pages[1] = try PlatformHTTPResponse(body: jsonData(second))
        let service = PlatformLeaderboardService(transport: FixedPlatformHTTP(pages), bridge: Self.bridge)
        await #expect(throws: incompleteOnlineList) {
            try await service.getAllLeaderboardTracks(platform: .kg, boardId: "8888", limit: 1)
        }
    }

}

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

    @Test("酷狗全局分页省略 errcode 且返回 status 0 时立即拒收")
    func kgGlobalPageStatusZeroRejected() async throws {
        let meta = PlatformHTTPResponse(#"{"errcode":0,"data":{"specialname":"全球","songcount":1}}"#)
        let badPage = PlatformHTTPResponse(#"{"status":0,"data":{"page":1,"total":1,"info":[{"hash":"h1"}]}}"#)
        let service = PlatformSongListService(transport: FixedPlatformHTTP([meta, badPage]), bridge: PlatformJSEngine())
        await #expect(throws: PlatformError.invalidResponse("酷狗列表请求失败")) {
            try await service.getAllSongListDetail(platform: .kg, id: "https://m.kugou.com/share/?global_collection_id=gcid_status0")
        }
    }
}
