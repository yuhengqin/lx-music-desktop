import Foundation
import LXDomain

extension PlatformRuntime {
    func kwAlbum(id: String, page: PlatformPage, mismatch: PlatformError = incompleteOnlineList) async throws
        -> (raw: LegacyJSON, display: LegacyJSON) {
        let response = try await send("http://search.kuwo.cn/r.s?pn=\(page.page - 1)&rn=\(page.limit)" +
            "&stype=albuminfo&albumid=\(escape(id))&show_copyright_off=0&encoding=utf&vipver=MUSIC_9.1.0")
        let input = try (try? LegacyJSON(response.body))?.bytes ?? jsonData(jsonString(response.body))
        let result = try await LegacyJSON.platformJSON(invoke("album", input))
        let album = try result.field("raw")
        // 旧版单引号响应可能不含 result。存在时不能把失败页当作零首专辑。
        if album["result"] != nil { try album.success("result", "ok") }
        try album.validateTarget(id, keys: "albumid", "albumId", "ALBUMID", mismatch: mismatch)
        try album.validateDeclaredCount("pn", page.page - 1)
        return try (album, result.field("display"))
    }

    func kwDetail(_ link: ExternalSongListLink, page: PlatformPage?, limit: Int) async throws -> OnlineTracks {
        if let target = link.bodian { return try await bodianDetail(link.id, target: target, page: page, limit: limit) }
        let parts = link.id.components(separatedBy: "__")
        let digest = parts.count == 2 ? parts[0] : "digest-8"
        let id = parts.last ?? link.id
        var playlist = id
        if digest != "digest-8" && digest != "digest-13" {
            let node = try await json("http://qukudata.kuwo.cn/q.k?op=query&cont=ninfo&node=\(id)&pn=0&rn=1&fmt=json&src=mbox&level=2")
            try node.validateTarget(id, keys: "node")
            try node.validateDeclaredCount("pn", 0)
            if node["result"] != nil { try node.success("result", "ok") }
            playlist = try required(node.list("child").first?["sourceid"]?.scalar, "sourceid")
            guard playlist.isOnlineNumber else { throw SongListLinkError.invalid }
        }
        return try await OnlineTracks.pages(page, limit: limit) { request in
            if digest == "digest-13" {
                let (album, display) = try await kwAlbum(id: id, page: request)
                let total = try album.countValue("songnum")
                let name = try display.require("name")
                let rows = try album.list("musiclist")
                for row in rows {
                    try row.validateTarget(id, keys: "albumid", "albumId", "ALBUMID")
                }
                var list = try await contentTracks(rows)
                for index in list.indices {
                    list[index].albumId = album["albumid"]?.scalar ?? id
                    list[index].albumName = name
                }
                let info = try await summary(link.id, name: name, img: album["img"]?.scalar ?? album["hts_img"]?.scalar,
                    author: display["artist"]?.scalar, desc: display["info"]?.scalar, total: total)
                return try OnlineTracks(list: list, total: total, info: info, pageSize: album.optionalCount("rn"))
            }
            let data = try await json("http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=\(playlist)&pn=\(request.page - 1)" +
                "&rn=\(request.limit)&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=MUSIC_9.0.5.0_W1&newver=1")
            try data.success("result", "ok")
            try data.validateTarget(playlist, keys: "pid", "playlistid", "playlistId")
            try data.validateDeclaredCount("pn", request.page - 1)
            let total = try data.countValue("total")
            let info = try await summary(link.id, name: data.require("title"), img: data["pic"]?.scalar, author: data["uname"]?.scalar,
                                         desc: data["info"]?.scalar, count: data["playnum"]?.scalar, total: total)
            return try await OnlineTracks(list: contentTracks(data.list("musiclist")), total: total, info: info,
                                          pageSize: data.optionalCount("rn"))
        }
    }

    private func bodianDetail(_ address: String, target: ExternalSongListLink.BodianList,
                              page: PlatformPage?, limit: Int) async throws -> OnlineTracks {
        let id = target.id
        let source = target.source
        let base = "https://bd-api.kuwo.cn/api/"
        let headers = ["plat": "h5", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 Chrome/86.0.4240.198"]
        func requestId() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }
        var result = try await OnlineTracks.pages(page, limit: limit) { request in
            let body = try await json(base + "service/playlist/\(id)/musicList?reqId=\(requestId())&source=\(source)" +
                "&pn=\(request.page)&rn=\(request.limit)", headers: headers)
            try body.success()
            let data = try body.field("data")
            for node in [body, data] {
                try node.validateTarget(id, keys: "playlistId")
                try node.validateDeclaredCount("pn", request.page)
            }
            let total = try data.countValue("total")
            try body.validateDeclaredCount("total", total)
            return try await OnlineTracks(list: contentTracks(data.list("list")), total: total,
                                          pageSize: data.optionalCount("pageSize"))
        }
        let user = target.user ?? id
        let path = source == "4" ? "service/playlist/info/\(id)?reqId=\(requestId())&source=4" : "ucenter/users/pub/\(user)?reqId=\(requestId())"
        let body = try await json(base + path, headers: headers)
        try body.success()
        let data = try body.field("data")
        if source == "4" {
            try body.validateTarget(id, keys: "playlistId")
            try data.validateTarget(id, keys: "playlistId", "id")
            if page == nil {
                try body.validateDeclaredCount("total", result.total)
                try data.validateDeclaredCount("total", result.total)
            }
            result.info = try await summary(address, name: data.require("name"), img: data["pic"]?.scalar,
                author: data["creatorName"]?.scalar, desc: data["description"]?.scalar, count: data["playNum"]?.scalar, total: result.total)
        } else {
            let owner = try data.field("userInfo")
            try owner.validateTarget(user, keys: "uid", "userId", "id")
            let name = try owner.require("nickname")
            result.info = try await summary(address, name: name + "喜欢的音乐", img: owner["headImg"]?.scalar, author: name, total: result.total)
        }
        return result
    }

    func txDetail(_ id: String, page: PlatformPage?) async throws -> OnlineTracks {
        let headers = ["Origin": "https://y.qq.com", "Referer": "https://y.qq.com/n/yqq/playsquare/\(id).html"]
        let url = "https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0" +
            "&new_format=1&disstid=\(id)&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0"
        var primary: LegacyJSON?
        var envelopes: [LegacyJSON] = []
        do {
            let response = try await send(url, headers: headers, inspectOnlineStatus: true)
            let body = try LegacyJSON.platformJSON(response.checked().body)
            try body.success("code", "0")
            try body.validateTarget(id, keys: "dissid", "disstid")
            guard let subcode = try Int(body.require("subcode")) else {
                throw PlatformError.invalidResponse("QQ 音乐歌单业务状态无效")
            }
            if subcode == 0 {
                let entries = try body.list("cdlist")
                guard entries.count == 1 else { throw incompleteOnlineList }
                primary = entries[0]
                envelopes = [body]
            }
        } catch PlatformError.httpStatus(let status, _) where [500, 502, 503, 504].contains(status) {
            try Task.checkCancellation()
        }
        let data: LegacyJSON
        let meta: LegacyJSON
        if let primary {
            data = primary
            meta = primary
        } else {
            guard let number = Int(id) else { throw SongListLinkError.invalid }
            let payload = try jsonData([
                "comm": ["cv": 4747474, "ct": 24, "format": "json", "inCharset": "utf-8", "outCharset": "utf-8",
                         "platform": "yqq.json", "needNewCode": 1, "uin": 0],
                "req_1": ["module": "music.srfDissInfo.aiDissInfo", "method": "uniform_get_Dissinfo",
                          "param": ["disstid": number, "userinfo": 1, "tag": 1, "orderlist": 1, "song_begin": 0,
                                    "song_num": 100000, "onlysonglist": 0, "enc_host_uin": ""]]
            ])
            let body = try await json("https://u.y.qq.com/cgi-bin/musicu.fcg", headers: headers, body: payload)
            try body.success("code", "0")
            let req = try body.field("req_1")
            try req.success("code", "0")
            try body.validateTarget(id, keys: "dissid", "disstid")
            try req.validateTarget(id, keys: "dissid", "disstid")
            data = try req.field("data")
            meta = try data.field("dirinfo")
            try meta.validateTarget(id, keys: "dissid", "disstid")
            envelopes = [body, req]
        }
        try data.validateTarget(id, keys: "dissid", "disstid")
        let rows = try data.list("songlist")
        let declared = try data.optionalCount("total_song_num")
        if primary == nil && declared == nil { throw incompleteOnlineList }
        let counts = try [declared, data.optionalCount("songnum"), meta.optionalCount("songnum"),
                          meta.optionalCount("total_song_num")].compactMap { $0 }
        if page == nil {
            guard !counts.isEmpty, counts.allSatisfy({ $0 == rows.count }) else { throw incompleteOnlineList }
            for envelope in envelopes {
                try envelope.validateDeclaredCount("songnum", rows.count)
                try envelope.validateDeclaredCount("total_song_num", rows.count)
            }
        }
        let total = counts.first ?? rows.count
        let info = try await summary(id, name: meta.require(primary == nil ? "title" : "dissname"),
            img: meta["logo"]?.scalar ?? meta["picurl"]?.scalar, author: meta["nickname"]?.scalar ?? meta["host_nick"]?.scalar,
            desc: meta["desc"]?.scalar, count: meta["visitnum"]?.scalar ?? meta["listennum"]?.scalar, total: total)
        return try await OnlineTracks(list: contentTracks(page?.slice(rows) ?? rows), total: total, info: info)
    }
}

public actor SongListSession {
    private let service: PlatformSongListService
    private var detailRequest = OnlineRequest<SongListDetail>()
    private var listRequest = OnlineRequest<SongListPage>()
    private var selection: String?
    public private(set) var current: SongListDetail?
    public private(set) var lists: SongListPage?

    public init(service: PlatformSongListService) { self.service = service }

    @discardableResult
    public func load(platform: PlatformID, id: String, page: Int = 1, limit: Int = 50) async throws -> SongListDetail {
        listRequest.cancel()
        if current?.info.source != platform || current?.info.id != id { current = nil }
        let token = detailRequest.start { [service] in
            try await service.getSongListDetail(platform: platform, id: id, page: page, limit: limit)
        }
        let outcome = await detailRequest.result()
        let result = try detailRequest.accept(outcome, for: token)
        current = result
        return result
    }

    @discardableResult
    public func browse(platform: PlatformID, sortId: String, tagId: String? = nil,
                       page: Int = 1, limit: Int = 30) async throws -> SongListPage {
        detailRequest.cancel()
        current = nil
        let key = platform.rawValue + ":" + sortId + ":" + (tagId ?? "")
        if key != selection { lists = nil }
        selection = key
        let token = listRequest.start { [service] in
            try await service.getSongLists(platform: platform, sortId: sortId, tagId: tagId, page: page, limit: limit)
        }
        let outcome = await listRequest.result()
        let result = try listRequest.accept(outcome, for: token)
        lists = result
        return result
    }

    public func close() {
        detailRequest.cancel()
        listRequest.cancel()
        current = nil
        lists = nil
    }
}
