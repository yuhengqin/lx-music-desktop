import Foundation
import LXDomain

private struct KGList {
    let meta: LegacyJSON
    let entries: [LegacyJSON]
    let declared: Int?
    var complete = true
}

/// 两种 zlist 接口的页宽和地址不同，选择元信息、检查分页与汇总成员的规则相同。
private struct KGSharePages {
    var validation: KGListValidation
    let limit: Int
    private(set) var page = 1
    private var first: LegacyJSON?
    private var entries = [LegacyJSON]()

    init(validation: KGListValidation, limit: Int) {
        self.validation = validation
        self.limit = limit
    }

    mutating func append(raw: LegacyJSON, data: LegacyJSON) throws -> KGList? {
        let list = try data.field("list")
        try validation.check([raw, data, list], page: page)
        if page == 1 || data["info"] != nil {
            let selected = try validation.select(data.list("info"), page: page, idAsListID: true)
            if first == nil {
                _ = try selected.countValue("count")
                first = selected
            }
        }
        guard let first, let total = validation.total else { throw incompleteOnlineList }
        let rows = try list.list("info")
        guard rows.count == min(limit, total - entries.count) else { throw incompleteOnlineList }
        entries += rows
        page += 1
        return entries.count == total ? KGList(meta: first, entries: entries, declared: total) : nil
    }
}

private let shareHeaders = [
    "Referer": "https://m3ws.kugou.com/share/index.php", "dfid": "-",
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 11_0 like Mac OS X) AppleWebKit/604.1.38 Mobile/15A372 Safari/604.1"
]

extension PlatformRuntime {
    func kgDetail(_ link: ExternalSongListLink, page: PlatformPage?) async throws -> OnlineTracks {
        let result: KGList
        switch link.kind {
        case .identifier: result = try await kgSpecial(String(link.id.dropFirst(3)))
        case .kugouCode(let code): result = try await kgCode(code)
        case .kugouShare: result = try await kgShare(link)
        default: throw SongListLinkError.invalid
        }
        let hashes = try result.entries.map { try $0.require("hash") }
        let hasVerifiedTotal = result.declared != nil
        let total = result.declared ?? hashes.count
        if page == nil {
            guard result.complete, total == hashes.count,
                  !hashes.isEmpty || hasVerifiedTotal,
                  Set(hashes).count == hashes.count else { throw incompleteOnlineList }
        }
        let data = result.meta
        let name = try required(data["specialname"]?.scalar ?? data["name"]?.scalar, "specialname")
        let image = data["img_size"]?.scalar ?? data["imgurl"]?.scalar ?? data["pic"]?.scalar ?? data["img"]?.scalar
        let author = data["nickname"]?.scalar ?? data["username"]?.scalar ?? data["list_create_username"]?.scalar
        let info = try await summary(link.id, name: name, img: image?.replacingOccurrences(of: "{size}", with: "240"),
            author: author, desc: data["intro"]?.scalar ?? data["desc"]?.scalar, count: data["playcount"]?.scalar, total: total)
        let tracks = try await kgSongs(page?.slice(hashes) ?? hashes)
        if page == nil && Set(tracks.map(\.songmid)).count != total { throw incompleteOnlineList }
        return OnlineTracks(list: tracks, total: total, info: info, hasVerifiedTotal: hasVerifiedTotal)
    }

    private var kg: KGPlatformAdapter { KGPlatformAdapter(transport: transport, bridge: bridge) }

    private func kgEnvelope(_ url: String, headers: [String: String] = shareHeaders,
                            body: Data? = nil) async throws -> (raw: LegacyJSON, payload: LegacyJSON) {
        let response = try await send(url, headers: headers, body: body, inspectOnlineStatus: true)
        let raw = try LegacyJSON.platformJSON(response.checked().body)
        try KGListValidation.checkStatus(raw, required: true)
        let payload: LegacyJSON
        if let value = raw["data"], !value.isNull { payload = value }
        else if raw["info"]?.elements != nil { payload = raw }
        else { payload = try raw.field("info") }
        try KGListValidation.checkStatus(payload)
        return (raw, payload)
    }

    private func kgData(_ url: String, headers: [String: String] = shareHeaders, body: Data? = nil) async throws -> LegacyJSON {
        try await kgEnvelope(url, headers: headers, body: body).payload
    }

    private func kgSongs(_ hashes: [String]) async throws -> [PlatformTrack] {
        var list = [PlatformTrack]()
        for start in stride(from: 0, to: hashes.count, by: 100) {
            let batch = hashes[start..<min(start + 100, hashes.count)]
            let payload = try jsonData([
                "data": batch.map { ["hash": $0] }, "area_code": "1", "show_privilege": 1, "show_album_info": "1",
                "is_publish": "", "appid": 1005, "clientver": 11451, "mid": "1", "dfid": "-",
                "clienttime": Int64(Date.now.timeIntervalSince1970 * 1000), "key": "OIlwieks28dk2k092lksi2UIkp",
                "fields": "album_info,author_name,audio_info,ori_audio_name,base,songname"
            ])
            let rows = try await kgData("http://gateway.kugou.com/v2/album_audio/audio", headers: [
                "KG-THash": "13a3164", "KG-RC": "1", "KG-Fake": "0", "KG-RF": "00869891",
                "User-Agent": "Android712-AndroidPhone-11451-376-0-FeeCacheUpdate-wifi", "x-router": "kmr.service.kugou.com"
            ], body: payload)
            guard let groups = rows.elements, groups.count == batch.count else { throw incompleteOnlineList }
            let entries = try zip(batch, groups).map { hash, group -> LegacyJSON in
                guard let first = group.elements?.first,
                      first["audio_info"]?["hash"]?.scalar?.lowercased() == hash.lowercased() else { throw incompleteOnlineList }
                return first
            }
            list += try await contentTracks(entries)
        }
        return list
    }

    private func kgHTML(_ url: String, _ operation: String) async throws -> LegacyJSON {
        let response = try await send(url, headers: shareHeaders)
        return try await LegacyJSON.platformJSON(invoke(operation, jsonData(jsonString(response.body))))
    }

    private func kgSpecial(_ id: String, validation prior: KGListValidation = .init()) async throws -> KGList {
        guard id.isOnlineNumber else { throw SongListLinkError.invalid }
        var validation = prior
        try validation.bind(specialID: id)
        let raw = try await kgHTML("http://www2.kugou.kugou.com/yueku/v9/special/single/\(id)-5-9999.html", "specialHTML")
        try validation.check([raw])
        return try KGList(meta: raw, entries: raw.list("list"), declared: validation.total)
    }

    private func kgCode(_ code: String) async throws -> KGList {
        func query(_ url: String, data: Any) async throws -> (raw: LegacyJSON, payload: LegacyJSON) {
            let body = try jsonData([
                "appid": 1001, "clientver": 9020, "mid": "21511157a05844bd085308bc76ef3343",
                "clienttime": 640612895, "key": "36164c4015e704673c588ee202b9ecb8", "data": data
            ])
            return try await kgEnvelope(url, headers: ["KG-RC": "1", "KG-THash": "network_super_call.cpp:3676261689:379"], body: body)
        }
        let (raw, result) = try await query("http://t.kugou.com/command/", data: code)
        let info = try result.field("info")
        var validation = KGListValidation()
        try validation.check([raw, result, info])
        // 只有歌单类型的 id 指向普通歌单。先绑定，再选择全局接口或普通页。
        let isPlaylist = try KGListValidation.isPlaylistCode(info["type"])
        if isPlaylist, info["id"] != nil {
            try validation.bind(specialID: info.require("id"))
        }
        let inline = try result["list"] == nil ? nil : result.list("list")
        if let inline, let total = validation.total, inline.count != total { throw incompleteOnlineList }
        let detail: KGList
        if validation.globalID != nil {
            detail = try await kgGlobal(validation)
        } else if isPlaylist {
            detail = try await kgSpecial(try validation.specialID ?? info.require("id"), validation: validation)
        } else if let user = info["userid"]?.scalar {
            let expected = try info.countValue("count")
            let args: [String: Any] = ["id": try info.require("id"), "type": 3, "userid": user,
                                       "collect_type": 0, "page": 1, "pagesize": expected]
            let (rowsRaw, rows) = try await query("http://www2.kugou.kugou.com/apps/kucodeAndShare/app/", data: args)
            try validation.check([rowsRaw, rows])
            guard let entries = rows.elements else { throw incompleteOnlineList }
            detail = KGList(meta: info, entries: entries, declared: expected)
        } else {
            guard let inline else { throw PlatformError.missingField("list") }
            return KGList(meta: info, entries: inline, declared: validation.total)
        }
        if let inline {
            let hashes = try inline.map { try $0.require("hash").lowercased() }
            guard try detail.entries.map({ try $0.require("hash").lowercased() }) == hashes else {
                throw incompleteOnlineList
            }
        }
        return detail
    }

    private func kgShare(_ link: ExternalSongListLink, validation prior: KGListValidation = .init()) async throws -> KGList {
        guard let parts = link.kugouRoute, let address = parts.string else { throw SongListLinkError.invalid }
        var validation = prior
        try validation.bind(specialID: link.kugouIdentity.specialID)
        for item in parts.queryItems ?? [] {
            switch item.name {
            case let key where KGListValidation.globalKeys.contains(key): try validation.bind(globalID: item.value)
            case "listid": try validation.bind(listID: item.value)
            case "specialid": try validation.bind(specialID: item.value)
            default: break
            }
        }
        if let id = parts.kugouSpecialID { return try await kgSpecial(id, validation: validation) }
        // zlist.html 也是合法的 share 路径，必须先于普通分享码分派。
        if parts.path.hasSuffix("/zlist.html") {
            var url = URLComponents()
            url.scheme = "https"
            url.host = "m3ws.kugou.com"
            url.path = "/zlist/list"
            let fields = (parts.queryItems ?? []).filter { !["page", "pagesize"].contains($0.name) }
            var pages = KGSharePages(validation: validation, limit: 90)
            while true {
                url.queryItems = fields + [URLQueryItem(name: "page", value: String(pages.page)),
                                           URLQueryItem(name: "pagesize", value: String(pages.limit))]
                let (raw, response) = try await kgEnvelope(required(url.string, "url"))
                if let result = try pages.append(raw: raw, data: response) { return result }
            }
        }
        if let chain = link.kugouIdentity.chain {
            return try await kgChain(chain, validation: validation)
        }
        if let gcid = link.kugouIdentity.gcid { return try await kgDecoded(gcid, validation: validation) }
        if validation.globalID != nil { return try await kgGlobal(validation) }
        if let gcid = address.firstGroup(#"(gcid_[a-zA-Z0-9_]+)"#) { return try await kgDecoded(gcid, validation: validation) }
        let response = try await send(address, headers: shareHeaders, inspectOnlineStatus: true)
        if (300..<400).contains(response.statusCode) {
            let target = try link.following(response)
            switch target.kind {
            case .identifier: return try await kgSpecial(String(target.id.dropFirst(3)), validation: validation)
            case .kugouShare: return try await kgShare(target, validation: validation)
            default: throw SongListLinkError.redirect
            }
        }
        let landing = try await LegacyJSON.platformJSON(invoke("shareId", jsonData(jsonString(response.body))))
        guard let layers = landing.elements, let share = layers.first else { throw incompleteOnlineList }
        try validation.check(layers)
        if validation.globalID != nil { return try await kgGlobal(validation) }
        return try await kgDecoded(share.require("gcid"), validation: validation)
    }

    private func kgDecoded(_ gcid: String, validation prior: KGListValidation) async throws -> KGList {
        let params = "dfid=-&appid=1005&mid=0&clientver=20109&clienttime=640612895&uuid=-"
        let body = try jsonData(["ret_info": 1, "data": [["id": gcid, "id_type": 2]]])
        let signature = try await kg.signatureParams(params, body: jsonString(body))
        let data = try await kgData("https://t.kugou.com/v1/songlist/batch_decode?\(params)&signature=\(signature)", body: body)
        // batch_decode 只请求了一个编号。外层数量是解码任务数，歌曲数只取目标节点。
        let items = try data.list("list")
        guard items.count == 1, let item = items.first else { throw incompleteOnlineList }
        for key in ["gcid", "encode_gic", "encode_src_gid"] where item[key] != nil {
            guard item[key]?.scalar == gcid else { throw incompleteOnlineList }
        }
        var validation = prior
        try validation.checkMetadata(item)
        guard try KGListValidation.identifier(item, keys: KGListValidation.globalKeys) != nil else {
            throw PlatformError.missingField("global_collection_id")
        }
        return try await kgGlobal(validation)
    }

    private func kgChain(_ chain: String, validation prior: KGListValidation) async throws -> KGList {
        var transfer: LegacyJSON?
        var validation = prior
        if validation.globalID == nil {
            let (raw, response) = try await kgEnvelope("http://m.kugou.com/schain/transfer?pagesize=10000&chain=\(escape(chain))&su=1&page=1&n=0.7928855356604456")
            try validation.checkMetadata(response, envelope: raw)
            try validation.check([response["list"]])
            if validation.globalID == nil, response["id"] != nil {
                try validation.bind(specialID: response.require("id"))
            }
            if let rows = response["list"]?.elements {
                let info = try response.field("info")
                return KGList(meta: info, entries: rows, declared: validation.total)
            }
            transfer = response
        }
        if let globalID = validation.globalID {
            return try await kgGlobalChain(globalID, chain: chain, validation: validation)
        }
        guard let id = transfer?["id"]?.scalar, id.isOnlineNumber else { throw SongListLinkError.invalid }
        let meta = try await kgHTML("https://m.kugou.com/share/?chain=\(escape(chain))&id=\(escape(chain))", "shareHTML")
        try validation.checkMetadata(meta)
        var entries = [LegacyJSON]()
        var page = 1
        do {
            repeat {
                let args = try jsonData(["appid": 1058, "type": 0, "module": "playlist", "page": page, "pagesize": 100, "specialid": id])
                let sign = try await kg.infSign(.platformJSON(args))
                let (raw, data) = try await kgEnvelope("https://pubsongscdn.kugou.com/v2/get_other_list_file?srcappid=2919&clientver=20000" +
                    "&appid=1058&type=0&module=playlist&page=\(page)&pagesize=100&specialid=\(id)&signature=\(sign)")
                try validation.check([raw, data], page: page)
                let rows = try data.list("info")
                if let expected = validation.total {
                    guard rows.count == min(100, expected - entries.count) else { throw incompleteOnlineList }
                }
                entries += rows
                if rows.count < 100 { break }
                page += 1
            } while entries.count < (validation.total ?? 0)
            return KGList(meta: meta, entries: entries, declared: validation.total,
                          complete: validation.total != nil || entries.count < 100)
        } catch PlatformError.httpStatus(let status, _) where page == 1 && [500, 502, 503, 504].contains(status) {
            try Task.checkCancellation()
            let raw = try await kgHTML("http://www.kugou.com/share/\(escape(chain)).html", "pcHTML")
            guard let rows = raw.elements else { throw incompleteOnlineList }
            return KGList(meta: meta, entries: rows, declared: validation.total)
        }
    }

    private func kgGlobalChain(_ id: String, chain: String, validation: KGListValidation) async throws -> KGList {
        var pages = KGSharePages(validation: validation, limit: 50)
        while true {
            let params = "srcappid=2919&clientver=20000&clienttime=1789566751657&mid=1789566751657&uuid=1789566751657" +
                "&dfid=-&listid=15&type=0&pagesize=\(pages.limit)&global_collection_id=\(escape(id))&page=\(pages.page)&share_type=collect&appid=1058&chain=\(escape(chain))"
            let sign = try await kg.signatureParams(params, platform: "web")
            let raw: LegacyJSON
            let data: LegacyJSON
            do {
                (raw, data) = try await kgEnvelope("https://m3ws.kugou.com/v2/zlist/list?\(params)&signature=\(sign)")
            } catch PlatformError.httpStatus(let code, _) where pages.page == 1 && [500, 502, 503, 504].contains(code) {
                try Task.checkCancellation()
                return try await kgGlobal(validation)
            }
            if let result = try pages.append(raw: raw, data: data) { return result }
        }
    }

    private func kgGlobal(_ prior: KGListValidation) async throws -> KGList {
        guard let id = prior.globalID else { throw incompleteOnlineList }
        guard (1...1000).contains(id.utf8.count) else { throw SongListLinkError.invalid }
        let params = "appid=1058&specialid=0&global_specialid=\(escape(id))&format=jsonp&srcappid=2919&clientver=20000" +
            "&clienttime=1586163242519&mid=1586163242519&uuid=1586163242519&dfid=-"
        let sign = try await kg.signatureParams(params, platform: "web")
        let (metaRaw, meta) = try await kgEnvelope("https://mobiles.kugou.com/api/v5/special/info_v2?\(params)&signature=\(sign)")
        let total = try meta.countValue("songcount")
        var validation = prior
        try validation.checkMetadata(meta, envelope: metaRaw)
        let limit = min(300, total)
        var entries = [LegacyJSON]()
        var page = 1
        while entries.count < total {
            let query = "specialid=0&need_sort=1&module=CloudMusic&clientver=11409&pagesize=\(limit)" +
                "&global_collection_id=\(escape(id))&userid=0&page=\(page)&type=1&area_code=1&appid=1005"
            let signature = try await kg.signatureParams(query)
            let raw = try await json("http://pubsongscdn.tx.kugou.com/v2/get_other_list_file?\(query)&signature=\(signature)")
            let data = try raw.field("data")
            try validation.check([raw, data], page: page)
            let rows = try data.list("info")
            guard rows.count == min(limit, total - entries.count) else { throw incompleteOnlineList }
            entries += rows
            page += 1
        }
        return KGList(meta: meta, entries: entries, declared: total)
    }
}
