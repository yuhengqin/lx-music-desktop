import Foundation
import LXDomain

private struct KGList {
    let meta: LegacyJSON
    let entries: [LegacyJSON]
    let declared: Int?
    var transferCount: Int?
    var complete = true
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
        let hasVerifiedTotal = result.declared != nil || result.transferCount != nil
        let total = result.declared ?? result.transferCount ?? hashes.count
        if page == nil {
            guard result.complete, total == hashes.count, result.transferCount == nil || result.transferCount == total,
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
        let code = raw["error_code"] ?? raw["errcode"] ?? raw["err_code"]
        guard code?.scalar == "0" else { throw PlatformError.invalidResponse("酷狗歌单请求失败") }
        let payload: LegacyJSON
        if let value = raw["data"], !value.isNull { payload = value }
        else if raw["info"]?.elements != nil { payload = raw }
        else { payload = try raw.field("info") }
        return (raw, payload)
    }

    private func kgData(_ url: String, headers: [String: String] = shareHeaders, body: Data? = nil) async throws -> LegacyJSON {
        try await kgEnvelope(url, headers: headers, body: body).payload
    }

    @discardableResult
    private func kgValidatePage(raw: LegacyJSON, payload: LegacyJSON, expectedPage: Int? = nil,
                                expectedTotal: Int? = nil, extraNodes: [LegacyJSON] = []) throws -> Int? {
        let nodes = [raw, payload] + extraNodes
        if let expectedPage {
            for node in nodes { try node.validatePage("page", expectedPage) }
        }
        var resolved = expectedTotal
        for node in nodes {
            for key in ["total", "count", "songcount", "song_count", "songnum", "total_song_num"] {
                guard let value = try node.optionalCount(key) else { continue }
                if let resolved, value != resolved { throw incompleteOnlineList }
                resolved = value
            }
        }
        return resolved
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

    private func kgSpecial(_ id: String) async throws -> KGList {
        guard id.isOnlineNumber else { throw SongListLinkError.invalid }
        let raw = try await kgHTML("http://www2.kugou.kugou.com/yueku/v9/special/single/\(id)-5-9999.html", "specialHTML")
        return try KGList(meta: raw, entries: raw.list("list"), declared: raw.optionalCount("songcount"))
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
        let total = try kgValidatePage(raw: raw, payload: result, expectedTotal: nil, extraNodes: [info])
        if let global = info["global_collection_id"]?.scalar {
            var detail = try await kgGlobal(global)
            if let total, let declared = detail.declared, total != declared { throw incompleteOnlineList }
            detail.transferCount = total
            return detail
        }
        if info["type"]?.scalar == "2" {
            var detail = try await kgSpecial(info.require("id"))
            if let total, let declared = detail.declared, total != declared { throw incompleteOnlineList }
            detail.transferCount = total
            return detail
        }
        if let user = info["userid"]?.scalar {
            let expected = try info.countValue("count")
            if let total, total != expected { throw incompleteOnlineList }
            let args: [String: Any] = ["id": try info.require("id"), "type": 3, "userid": user,
                                       "collect_type": 0, "page": 1, "pagesize": expected]
            let (rowsRaw, rows) = try await query("http://www2.kugou.kugou.com/apps/kucodeAndShare/app/", data: args)
            try kgValidatePage(raw: rowsRaw, payload: rows, expectedPage: 1, expectedTotal: expected)
            guard let entries = rows.elements else { throw incompleteOnlineList }
            return KGList(meta: info, entries: entries, declared: expected)
        }
        return try KGList(meta: info, entries: result.list("list"), declared: total)
    }

    private func kgShare(_ link: ExternalSongListLink) async throws -> KGList {
        guard let parts = URLComponents(string: link.id) else { throw SongListLinkError.invalid }
        func field(_ key: String) -> String? { parts.queryItems?.first { $0.name == key }?.value }
        // zlist.html 也是合法的 share 路径，必须先于普通分享码分派。
        if parts.path.hasSuffix("/zlist.html") {
            var url = URLComponents()
            url.scheme = "https"
            url.host = "m3ws.kugou.com"
            url.path = "/zlist/list"
            let fields = (parts.queryItems ?? []).filter { !["page", "pagesize"].contains($0.name) }
            var entries = [LegacyJSON]()
            var first: LegacyJSON?
            var total = 0
            var page = 1
            repeat {
                url.queryItems = fields + [URLQueryItem(name: "page", value: String(page)), URLQueryItem(name: "pagesize", value: "90")]
                let (raw, response) = try await kgEnvelope(required(url.string, "url"))
                if first == nil {
                    first = try response.list("info").first
                    guard let first else { throw incompleteOnlineList }
                    total = try first.countValue("count")
                }
                let rows = try kgSharePage(raw: raw, data: response, page: page, total: total)
                guard rows.count == min(90, total - entries.count) else { throw incompleteOnlineList }
                entries += rows
                page += 1
            } while entries.count < total
            guard let first else { throw incompleteOnlineList }
            return KGList(meta: first, entries: entries, declared: total)
        }
        let global = field("global_collection_id")
        if let chain = field("chain") ?? parts.path.firstGroup(#"/share/([a-zA-Z0-9_]+)\.html$"#) {
            return try await kgChain(chain, global: global)
        }
        if let global { return try await kgGlobal(global) }
        if let gcid = link.id.firstGroup(#"(gcid_[a-zA-Z0-9_]+)"#) { return try await kgDecoded(gcid) }
        let response = try await send(link.id, headers: shareHeaders, inspectOnlineStatus: true)
        if (300..<400).contains(response.statusCode) {
            let target = try link.following(response)
            switch target.kind {
            case .identifier: return try await kgSpecial(String(target.id.dropFirst(3)))
            case .kugouShare: return try await kgShare(target)
            default: throw SongListLinkError.redirect
            }
        }
        let share = try await LegacyJSON.platformJSON(invoke("shareId", jsonData(jsonString(response.body))))
        if let global = share["id"]?.scalar { return try await kgGlobal(global) }
        return try await kgDecoded(share.require("gcid"))
    }

    private func kgSharePage(raw: LegacyJSON, data: LegacyJSON, page: Int, total: Int) throws -> [LegacyJSON] {
        let list = try data.field("list")
        let meta = data["info"] == nil ? nil : try data.list("info").first
        try kgValidatePage(raw: raw, payload: data, expectedPage: page, expectedTotal: total,
                           extraNodes: [list, meta].compactMap { $0 })
        return try list.list("info")
    }

    private func kgDecoded(_ gcid: String) async throws -> KGList {
        let params = "dfid=-&appid=1005&mid=0&clientver=20109&clienttime=640612895&uuid=-"
        let body = try jsonData(["ret_info": 1, "data": [["id": gcid, "id_type": 2]]])
        let signature = try await kg.signatureParams(params, body: jsonString(body))
        let data = try await kgData("https://t.kugou.com/v1/songlist/batch_decode?\(params)&signature=\(signature)", body: body)
        return try await kgGlobal(required(data.list("list").first?["global_collection_id"]?.scalar, "global_collection_id"))
    }

    private func kgChain(_ chain: String, global: String?) async throws -> KGList {
        var globalId = global
        var transfer: LegacyJSON?
        var transferCount: Int?
        if global == nil {
            let (raw, response) = try await kgEnvelope("http://m.kugou.com/schain/transfer?pagesize=10000&chain=\(escape(chain))&su=1&page=1&n=0.7928855356604456")
            if let rows = response["list"]?.elements {
                let info = try response.field("info")
                let declared = try kgValidatePage(raw: raw, payload: response, expectedPage: 1, expectedTotal: nil, extraNodes: [info])
                return KGList(meta: info, entries: rows, declared: declared)
            }
            globalId = response["global_collection_id"]?.scalar
            transfer = response
            transferCount = try kgValidatePage(
                raw: raw, payload: response, expectedPage: 1, expectedTotal: nil,
                extraNodes: [response["info"], response["list"]].compactMap { $0 }
            )
        }
        if let globalId {
            var detail = try await kgGlobalChain(globalId, chain: chain)
            detail.transferCount = transferCount
            return detail
        }
        guard let id = transfer?["id"]?.scalar, id.isOnlineNumber else { throw SongListLinkError.invalid }
        let meta = try await kgHTML("https://m.kugou.com/share/?chain=\(escape(chain))&id=\(escape(chain))", "shareHTML")
        let count = try meta.optionalCount("songcount")
        if let count, let transferCount, count != transferCount { throw incompleteOnlineList }
        var resolvedTotal = count ?? transferCount
        var entries = [LegacyJSON]()
        var page = 1
        do {
            repeat {
                let args = try jsonData(["appid": 1058, "type": 0, "module": "playlist", "page": page, "pagesize": 100, "specialid": id])
                let sign = try await kg.infSign(.platformJSON(args))
                let (raw, data) = try await kgEnvelope("https://pubsongscdn.kugou.com/v2/get_other_list_file?srcappid=2919&clientver=20000" +
                    "&appid=1058&type=0&module=playlist&page=\(page)&pagesize=100&specialid=\(id)&signature=\(sign)")
                resolvedTotal = try kgValidatePage(raw: raw, payload: data, expectedPage: page, expectedTotal: resolvedTotal)
                let rows = try data.list("info")
                if let expected = resolvedTotal {
                    guard rows.count == min(100, expected - entries.count) else { throw incompleteOnlineList }
                }
                entries += rows
                if rows.count < 100 { break }
                page += 1
            } while entries.count < (resolvedTotal ?? 0)
            return KGList(meta: meta, entries: entries, declared: count ?? resolvedTotal, transferCount: transferCount,
                          complete: resolvedTotal != nil || entries.count < 100)
        } catch PlatformError.httpStatus(let status, _) where page == 1 && [500, 502, 503, 504].contains(status) {
            try Task.checkCancellation()
            let raw = try await kgHTML("http://www.kugou.com/share/\(escape(chain)).html", "pcHTML")
            guard let rows = raw.elements else { throw incompleteOnlineList }
            return KGList(meta: meta, entries: rows, declared: count, transferCount: transferCount)
        }
    }

    private func kgGlobalChain(_ id: String, chain: String) async throws -> KGList {
        var entries = [LegacyJSON]()
        var first: LegacyJSON?
        var total = 0
        var page = 1
        repeat {
            let params = "srcappid=2919&clientver=20000&clienttime=1789566751657&mid=1789566751657&uuid=1789566751657" +
                "&dfid=-&listid=15&type=0&pagesize=50&global_collection_id=\(escape(id))&page=\(page)&share_type=collect&appid=1058&chain=\(escape(chain))"
            let sign = try await kg.signatureParams(params, platform: "web")
            let raw: LegacyJSON
            let data: LegacyJSON
            do {
                (raw, data) = try await kgEnvelope("https://m3ws.kugou.com/v2/zlist/list?\(params)&signature=\(sign)")
            } catch PlatformError.httpStatus(let code, _) where page == 1 && [500, 502, 503, 504].contains(code) {
                try Task.checkCancellation()
                return try await kgGlobal(id)
            }
            if page == 1 {
                first = try data.list("info").first
                guard let first else { throw incompleteOnlineList }
                total = try first.countValue("count")
            }
            let rows = try kgSharePage(raw: raw, data: data, page: page, total: total)
            guard rows.count == min(50, total - entries.count) else { throw incompleteOnlineList }
            entries += rows
            page += 1
        } while entries.count < total
        guard let first else { throw incompleteOnlineList }
        return KGList(meta: first, entries: entries, declared: total)
    }

    private func kgGlobal(_ id: String) async throws -> KGList {
        guard (1...1000).contains(id.utf8.count) else { throw SongListLinkError.invalid }
        let params = "appid=1058&specialid=0&global_specialid=\(escape(id))&format=jsonp&srcappid=2919&clientver=20000" +
            "&clienttime=1586163242519&mid=1586163242519&uuid=1586163242519&dfid=-"
        let sign = try await kg.signatureParams(params, platform: "web")
        let (metaRaw, meta) = try await kgEnvelope("https://mobiles.kugou.com/api/v5/special/info_v2?\(params)&signature=\(sign)")
        let total = try meta.countValue("songcount")
        try kgValidatePage(raw: metaRaw, payload: meta, expectedTotal: total,
                           extraNodes: [meta["info"]].compactMap { $0 })
        let limit = min(300, total)
        var entries = [LegacyJSON]()
        var page = 1
        while entries.count < total {
            let query = "specialid=0&need_sort=1&module=CloudMusic&clientver=11409&pagesize=\(limit)" +
                "&global_collection_id=\(escape(id))&userid=0&page=\(page)&type=1&area_code=1&appid=1005"
            let signature = try await kg.signatureParams(query)
            let raw = try await json("http://pubsongscdn.tx.kugou.com/v2/get_other_list_file?\(query)&signature=\(signature)")
            if raw["errcode"] != nil { try raw.success("errcode", "0") }
            let data = try raw.field("data")
            try kgValidatePage(raw: raw, payload: data, expectedPage: page, expectedTotal: total)
            let rows = try data.list("info")
            guard rows.count == min(limit, total - entries.count) else { throw incompleteOnlineList }
            entries += rows
            page += 1
        }
        return KGList(meta: meta, entries: entries, declared: total)
    }
}
