import Foundation
import LXDomain

public struct PlatformSongListService: Sendable {
    private let transport: any PlatformHTTPTransport
    private let bridge: any PlatformJSBridge
    private let fullFetchTimeout: TimeInterval

    public init(transport: any PlatformHTTPTransport = URLSessionPlatformTransport(), bridge: any PlatformJSBridge,
                fullFetchTimeout: TimeInterval = 10) {
        self.transport = transport
        self.bridge = bridge
        self.fullFetchTimeout = fullFetchTimeout
    }

    public func getSongListSorts(platform: PlatformID) -> [SongListSort] {
        let values: [(String, String)] = switch platform {
        case .kw: [("new", "最新"), ("hot", "最热")]
        case .kg: [("5", "推荐"), ("6", "最热"), ("7", "最新"), ("3", "热藏"), ("8", "飙升")]
        case .tx: [("-1", "推荐"), ("3", "最热"), ("2", "最新")]
        case .wy: [("hot", "最热")]
        case .mg: [("15127315", "推荐")]
        }
        return values.map { SongListSort(id: $0.0, name: $0.1, tid: $0.0) }
    }

    public func getSongListTags(platform: PlatformID) async throws -> SongListTagsResult {
        let runtime = PlatformRuntime(id: platform, transport: transport, bridge: bridge)
        let tags: LegacyJSON
        let hot: Data
        switch platform {
        case .kw:
            let first = try await runtime.json(kwLists + "getTagList?cmd=rcm_keyword_playlist&user=0&prod=kwplayer_pc_9.0.5.0" +
                "&vipver=9.0.5.0&source=kwplayer_pc_9.0.5.0&" + kwGuest)
            try first.success()
            tags = try first.field("data")
            let next = try await runtime.json(kwLists + "getRcmTagList?" + kwGuest)
            try next.success()
            guard let group = try next.list("data").first else { throw PlatformError.missingField("data[0]") }
            hot = try group.field("data").bytes
        case .kg:
            let body = try await runtime.json(kgLists + "is_smarty=1&")
            try body.success("status", "1")
            return try await runtime.decode("tags", body.field("data").bytes)
        case .tx:
            let json = try jsonData(["tags": ["method": "get_all_categories", "param": ["qq": ""],
                                               "module": "playlist.PlaylistAllCategoriesServer"]])
            let body = try await runtime.json(txLists + escape(jsonString(json)))
            try body.success("code", "0")
            let group = try body.field("tags")
            if group["code"] != nil { try group.success("code", "0") }
            tags = try group.field("data").field("v_group")
            let html = try await runtime.send("https://c.y.qq.com/node/pc/wk_v15/category_playlist.html")
            hot = try jsonData(jsonString(html.body))
        case .wy:
            tags = try await runtime.wyRequest("/playlist/catalogue", Data("{}".utf8))
            hot = try await runtime.wyRequest("/playlist/hottags", Data("{}".utf8)).field("tags").bytes
        case .mg:
            let body = try await runtime.json(mgHost + "/pc/v1.0/template/musiclistplaza-taglist/release", headers: mgHeaders)
            try body.success("code", "000000")
            return try await runtime.decode("tags", body.field("data").bytes)
        }
        return try await runtime.decode("tags", Data(#"{"tags":\#(jsonString(tags.bytes)),"hot":\#(jsonString(hot))}"#.utf8))
    }

    public func getSongLists(platform: PlatformID, sortId: String, tagId: String? = nil,
                             page: Int = 1, limit: Int = 30) async throws -> SongListPage {
        guard getSongListSorts(platform: platform).contains(where: { $0.id == sortId }) else {
            throw PlatformError.invalidResponse("此平台不支持所选歌单排序")
        }
        let request = try PlatformPage(page, limit)
        let runtime = PlatformRuntime(id: platform, transport: transport, bridge: bridge)
        let tag = tagId ?? ""
        let items: LegacyJSON
        let total: Int
        var size = limit
        var recommended = [SongListSummary]()
        switch platform {
        case .kw:
            let url: String
            if tag.isEmpty {
                url = kwLists + "getRcmPlayList?" + kwGuest + "&pn=\(page)&rn=\(limit)&order=\(sortId)"
            } else {
                let parts = tag.components(separatedBy: "-")
                guard parts.count == 2, parts[0].isOnlineNumber else { throw PlatformError.invalidResponse("酷我标签无效") }
                if parts[1] == "43" {
                    let sections = try await runtime.send("http://mobileinterfaces.kuwo.cn/er.s?type=get_pc_qz_data&f=web&id=\(parts[0])&prod=pc")
                    let rows: [SongListSummary] = try await runtime.decode("sections", sections.body)
                    return SongListPage(list: request.slice(rows), page: page, limit: limit, total: rows.count)
                }
                guard parts[1] == "10000" else { throw PlatformError.invalidResponse("未知的酷我标签类型") }
                url = kwLists + "getTagPlayList?" + kwGuest + "&pn=\(page)&id=\(parts[0])&rn=\(limit)"
            }
            let body = try await runtime.json(url)
            try body.success()
            let data = try body.field("data")
            items = try data.field("data")
            total = try data.countValue("total")
            size = try data.optionalCount("rn") ?? limit
            try data.validateDeclaredCount("pn", page)
        case .kg:
            let body = try await runtime.json(kgLists + "is_ajax=1&cdn=cdn&t=\(sortId)&c=\(escape(tag))&p=\(page)")
            try body.success("status", "1")
            items = try body.field("special_db")
            let info = try await runtime.json(kgLists + "is_smarty=1&" + (tag.isEmpty ? "" : "cdn=cdn&t=5&c=\(escape(tag))"))
            try info.success("status", "1")
            let params = try info.field("data").field("params")
            size = try params.countValue("pagesize")
            total = try params.countValue("total")
            if tag.isEmpty && page == 1 && sortId == "5" {
                let extra = try await runtime.json("http://everydayrec.service.kugou.com/guess_special_recommend",
                    headers: ["User-Agent": "KuGou2012-8275-web_browser_event_handler"], body: jsonData([
                        "appid": 1001, "clienttime": 1566798337219, "clientver": 8275, "key": "f1f93580115bb106680d2375f8032d96",
                        "mid": "21511157a05844bd085308bc76ef3343", "platform": "pc", "userid": "262643156",
                        "return_min": 6, "return_max": 15
                    ]))
                try extra.success("status", "1")
                recommended = try await runtime.decode("summaries", extra.field("data").field("special_list").bytes)
            }
        case .tx:
            let category = tag.isEmpty ? sortId : tag
            guard let number = Int(category) else { throw PlatformError.invalidResponse("QQ 音乐标签编号无效") }
            let feed = tag.isEmpty && sortId == "-1"
            let playlist: [String: Any] = feed
                ? ["module": "music.playlist.PlaylistSquare", "method": "GetRecommendWhole",
                   "param": ["IsReqFeed": true, "FeedReq": ["From": request.offset, "Size": limit]]]
                : ["module": "playlist.PlayListCategoryServer", "method": "get_category_content",
                   "param": ["titleid": number, "caller": "0", "category_id": number,
                             "size": limit, "page": page - 1, "use_page": 1]]
            let payload = try jsonData(["comm": ["cv": 1602, "ct": 20], "playlist": playlist])
            let body = try await runtime.json(txLists + escape(jsonString(payload)))
            try body.success("code", "0")
            let response = try body.field("playlist")
            if response["code"] != nil { try response.success("code", "0") }
            let data = try response.field("data").field(feed ? "FeedRsp" : "content")
            items = try data.field(feed ? "List" : "v_item")
            total = try data.countValue(feed ? "FromLimit" : "total_cnt")
        case .wy:
            let body = try await runtime.wyRequest("/playlist/list", jsonData([
                "cat": tag.isEmpty ? "全部" : tag, "order": sortId, "limit": limit, "offset": request.offset, "total": true
            ]))
            items = try body.field("playlists")
            total = try body.countValue("total")
        case .mg:
            let path = tag.isEmpty ? "/pc/bmw/page-data/playlist-square-recommend/v1.0?templateVersion=2&pageNo=\(page)"
                : "/pc/v1.0/template/musiclistplaza-listbytag/release?pageNumber=\(page)&templateVersion=2&tagId=\(escape(tag))"
            let body = try await runtime.json(mgHost + path, headers: mgHeaders)
            try body.success("code", "000000")
            items = try body.field("data")
            // 模板接口没有可设置的页宽和可靠总量，缺省时仅为浏览沿用旧版分页上界。
            size = try items.optionalCount("pageSize") ?? 30
            total = try items.optionalCount("totalCount") ?? 99999
        }
        guard size > 0 else { throw PlatformError.invalidResponse("平台返回的歌单页宽无效") }
        let rows: [SongListSummary] = try await runtime.decode("summaries", items.bytes)
        return SongListPage(list: recommended + rows, page: page, limit: size, total: total)
    }

    public func getSongListDetail(platform: PlatformID, id: String, page: Int = 1,
                                  limit: Int = 50) async throws -> SongListDetail {
        try await load(platform, id, page: PlatformPage(page, limit), limit: limit)
    }

    public func getAllSongListDetail(platform: PlatformID, id: String, limit: Int = 50) async throws -> SongListDetail {
        try await PlatformRuntime.fullFetch(timeout: fullFetchTimeout) { deadline in
            try await load(platform, id, page: nil, limit: limit, deadline: deadline)
        }
    }

    public func getSongListTags(platform: String) async throws -> SongListTagsResult {
        try await getSongListTags(platform: onlinePlatform(platform))
    }

    public func getSongLists(platform: String, sortId: String, tagId: String? = nil,
                             page: Int = 1, limit: Int = 30) async throws -> SongListPage {
        try await getSongLists(platform: onlinePlatform(platform), sortId: sortId, tagId: tagId, page: page, limit: limit)
    }

    public func getSongListDetail(platform: String, id: String, page: Int = 1, limit: Int = 50) async throws -> SongListDetail {
        try await getSongListDetail(platform: onlinePlatform(platform), id: id, page: page, limit: limit)
    }

    public func getAllSongListDetail(platform: String, id: String, limit: Int = 50) async throws -> SongListDetail {
        try await getAllSongListDetail(platform: onlinePlatform(platform), id: id, limit: limit)
    }

    private func load(_ platform: PlatformID, _ id: String, page: PlatformPage?, limit: Int,
                      deadline: ContinuousClock.Instant? = nil) async throws -> SongListDetail {
        guard limit > 0 else { throw PlatformError.invalidResponse("每页数量无效") }
        let runtime = PlatformRuntime(id: platform, transport: transport, bridge: bridge, deadline: deadline)
        let link = try await ExternalSongListLink.resolve(id, runtime: runtime)
        var result: OnlineTracks
        switch platform {
        case .kw:
            result = try await runtime.kwDetail(link, page: page, limit: limit)
        case .kg:
            result = try await runtime.kgDetail(link, page: page)
        case .tx:
            result = try await runtime.txDetail(link.id, page: page)
        case .wy:
            let body = try await runtime.wyRequest("/v3/playlist/detail", jsonData(["id": link.id, "n": 100000, "s": 8]), eapi: true)
            let data = try body.field("playlist")
            result = try await runtime.wyTracks(body, expectedID: link.id, page: page, limit: limit, board: false)
            result.info = try await runtime.summary(link.id, name: data.require("name"), img: data["coverImgUrl"]?.scalar,
                author: data["creator"]?["nickname"]?.scalar, desc: data["description"]?.scalar,
                count: data["playCount"]?.scalar, total: result.total)
        case .mg:
            result = try await OnlineTracks.pages(page, limit: limit) { request in
                let body = try await runtime.json(mgHost + "/MIGUM3.0/resource/playlist/song/v2.0?pageNo=\(request.page)" +
                    "&pageSize=\(request.limit)&playlistId=\(link.id)", headers: mgHeaders)
                try body.success("code", "000000")
                let data = try body.field("data")
                for node in [body, data] {
                    try node.validateTarget(link.id, keys: "playlistId")
                    try node.validateDeclaredCount("pageNo", request.page)
                }
                let total = try data.countValue("totalCount")
                try body.validateDeclaredCount("totalCount", total)
                return try await OnlineTracks(list: runtime.contentTracks(data.list("songList")), total: total,
                                              pageSize: data.optionalCount("pageSize"))
            }
            let meta = try await runtime.json("https://c.musicapp.migu.cn/MIGUM3.0/resource/playlist/v2.0?playlistId=\(link.id)", headers: mgHeaders)
            try meta.success("code", "000000")
            let data = try meta.field("data")
            try meta.validateTarget(link.id, keys: "playlistId")
            try data.validateTarget(link.id, keys: "playlistId", "id")
            if page == nil {
                try meta.validateDeclaredCount("totalCount", result.total)
                try data.validateDeclaredCount("totalCount", result.total)
            }
            result.info = try await runtime.summary(link.id, name: data.require("title"), img: data["imgItem"]?["img"]?.scalar,
                author: data["ownerName"]?.scalar, desc: data["summary"]?.scalar, count: data["opNumItem"]?["playNum"]?.scalar,
                total: result.total)
        }
        guard let info = result.info else { throw PlatformError.missingField("info") }
        if page == nil { _ = try result.checked(for: platform) }
        return SongListDetail(info: info, list: result.list, page: page?.page ?? 1,
                              limit: result.pageSize ?? page?.limit ?? max(result.total, 1), total: result.total,
                              hasVerifiedTotal: result.hasVerifiedTotal)
    }
}

private let kwLists = "http://wapi.kuwo.cn/api/pc/classify/playlist/"
private let kwGuest = "loginUid=0&loginSid=0&appUid=76039576"
private let kgLists = "http://www2.kugou.kugou.com/yueku/v9/special/getSpecial?"
private let txLists = "https://u.y.qq.com/cgi-bin/musicu.fcg?loginUin=0&hostUin=0&format=json&inCharset=utf-8&outCharset=utf-8&notice=0&platform=wk_v15.json&needNewCode=0&data="
private let mgHost = "https://app.c.nf.migu.cn"
let mgHeaders = ["Referer": "https://m.music.migu.cn/",
                 "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1"]

extension PlatformRuntime {
    func summary(_ id: String, name: String, img: String? = nil, author: String? = nil, desc: String? = nil,
                 count: String? = nil, total: Int) async throws -> SongListSummary {
        let fields = ["id": id, "name": name, "img": img, "author": author, "desc": desc,
                      "count": count, "total": String(total)].compactMapValues { $0 }
        return try await decode("summary", jsonData(fields))
    }
}
