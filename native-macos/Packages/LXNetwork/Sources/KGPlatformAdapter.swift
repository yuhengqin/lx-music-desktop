import Foundation
import LXDomain

public struct KGPlatformAdapter: PlatformAdapter {
    public let platform = PlatformID.kg
    private let runtime: PlatformRuntime

    public init(transport: any PlatformHTTPTransport, bridge: any PlatformJSBridge) {
        runtime = PlatformRuntime(id: .kg, transport: transport, bridge: bridge)
    }

    private var headers: [String: String] {
        ["KG-RC": "1", "KG-THash": "expand_search_manager.cpp:852736169:451",
         "User-Agent": "KuGou2012-9020-ExpandSearchManager"]
    }

    public func searchMusic(_ query: String, page: Int = 1, limit: Int? = nil) async throws -> PlatformSearchPage {
        let request = try PlatformPage(page, limit ?? 30)
        let body = try await runtime.json("http://songsearch.kugou.com/song_search_v2?platform=AndroidFilter&iscorrection=1" +
            "&keyword=\(escape(query))&hifiquality=0&pagesize=\(request.limit)&PrivilegeFilter=0&page=\(page)")
        try body.success("error_code", "0")
        let data = try body.field("data")
        let total = try data.countValue("total")
        let rows = try request.items(data["lists"], total: total, key: "lists")
        var seen = Set<String>()
        var list = [LegacyJSON]()
        for row in rows {
            let key = try row.require("Audioid") + row.require("FileHash")
            if !seen.insert(key).inserted { continue }
            list.append(row)
            for child in row["Grp"]?.elements ?? [] {
                let key = try child.require("Audioid") + child.require("FileHash")
                if seen.insert(key).inserted { list.append(child) }
            }
        }
        return try await runtime.search(list, page: request, total: total)
    }

    public func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric {
        let hash = try escape(required(track.hash, "hash"))
        let time = PlatformFindMusic.getIntv(track.interval)
        let seconds = time.isFinite && time >= 0 && time < Double(Int.max) ? Int(time) : 0
        let search = try await runtime.json("http://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=\(escape(track.name))" +
            "&hash=\(hash)&timelength=\(seconds)&lrctxt=1", headers: headers)
        guard let info = try search.list("candidates").first else { throw PlatformError.emptyResponse }
        let id = try escape(info.require("id"))
        let key = try escape(info.require("accesskey"))
        let format = info["krctype"]?.scalar == "1" && info["contenttype"]?.scalar != "1" ? "krc" : "lrc"
        let body = try await runtime.json("http://lyrics.kugou.com/download?ver=1&client=pc&id=\(id)&accesskey=\(key)&fmt=\(format)&charset=utf8",
                                          headers: headers)
        let content = try body.require("content")
        switch try body.require("fmt") {
        case "krc": return try await runtime.decode("decodeKrc", jsonData(content))
        case "lrc":
            guard let bytes = Data(base64Encoded: content), let lrc = String(data: bytes, encoding: .utf8), !lrc.isEmpty else {
                throw PlatformError.invalidResponse("酷狗 LRC 编码无效")
            }
            return PlatformLyric(lyric: lrc)
        default: throw PlatformError.invalidResponse("未知的酷狗歌词格式")
        }
    }

    public func getPic(_ track: PlatformTrack) async throws -> URL {
        let audioId: String
        if track.songmid.count == 32 {
            let original = track.raw?["audioId"]?.scalar?.split(separator: "_").first.map(String.init)
            audioId = try required(original ?? track.albumAudioId, "audioId")
        } else {
            audioId = try required(track.songmid, "songmid")
        }
        let resource: [String: Any] = [
            "album_audio_id": audioId, "album_id": try required(track.albumId, "albumId"),
            "hash": try required(track.hash, "hash"), "id": 0, "name": "\(track.singer) - \(track.name).mp3", "type": "audio"
        ]
        let payload = try jsonData([
            "appid": 1001, "area_code": "1", "behavior": "play", "clientver": "9020", "need_hash_offset": 1,
            "relate": 1, "resource": [resource], "token": "", "userid": 2626431536, "vip": 1
        ])
        let body = try await runtime.json("http://media.store.kugou.com/v1/get_res_privilege", headers: headers, body: payload)
        try body.success("error_code", "0")
        guard let info = try body.list("data").first?["info"] else { throw PlatformError.missingField("data.info") }
        var image = try info.require("image")
        if let size = info["imgsize"]?.elements?.first?.scalar { image = image.replacingOccurrences(of: "{size}", with: size) }
        return try platformURL(image)
    }

    private func firstRecord(_ body: LegacyJSON) throws -> LegacyJSON {
        let code = body["error_code"] ?? body["errcode"] ?? body["err_code"]
        guard try required(code?.scalar, "error_code") == "0" else { throw PlatformError.invalidResponse("酷狗请求失败") }
        guard let value = (body["data"] ?? body["info"])?.elements?.first else { throw PlatformError.missingField("data") }
        return value
    }

    public func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack {
        let payload = try jsonData([
            "data": [["hash": required(track.hash, "hash")]], "area_code": "1", "show_privilege": 1, "show_album_info": "1",
            "is_publish": "", "appid": 1005, "clientver": 11451, "mid": "1", "dfid": "-",
            "clienttime": Int64(Date.now.timeIntervalSince1970 * 1000), "key": "OIlwieks28dk2k092lksi2UIkp",
            "fields": "album_info,author_name,audio_info,ori_audio_name,base,songname,classification"
        ])
        let body = try await runtime.json("http://gateway.kugou.com/v3/album_audio/audio", headers: [
            "KG-THash": "13a3164", "KG-RC": "1", "KG-Fake": "0", "KG-RF": "00869891",
            "User-Agent": "Android712-AndroidPhone-11451-376-0-FeeCacheUpdate-wifi", "x-router": "kmr.service.kugou.com"
        ], body: payload)
        guard let info = try firstRecord(body).elements?.first else { throw PlatformError.missingField("data[0][0]") }
        return try await runtime.info(info, fallback: track)
    }

    public func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo {
        let id = try required(track.albumId, "albumId")
        let mid = "22945702112173152889429073101964063697"
        let body = try await runtime.json("http://kmrserviceretry.kugou.com/container/v1/album?dfid=1tT5He3kxrNC4D29ad1MMb6F" +
            "&mid=\(mid)&userid=0&appid=1005&clientver=11589", body: jsonData([
                "appid": 1005, "clienttime": 1681833686, "clientver": 11589, "data": [["album_id": id]],
                "fields": "language,grade_count,intro,mix_intro,heat,category,sizable_cover,cover,album_name,type,quality,publish_company,grade,special_tag,author_name,publish_date,language_id,album_id,exclusive,is_publish,trans_param,authors,album_tag",
                "isBuy": 0, "key": "e6f3306ff7e2afb494e89fbbda0becbf", "mid": mid, "show_album_tag": 0
            ]))
        let album = try firstRecord(body)
        for node in [body, album] {
            try node.validateTarget(id, keys: "album_id", "albumId", "AlbumID", mismatch: .albumMismatch)
        }
        return try PlatformAlbumInfo(source: platform, albumId: id, name: album.require("album_name"),
                                     img: album["sizable_cover"]?.scalar?.replacingOccurrences(of: "{size}", with: "240"),
                                     author: album["author_name"]?.scalar, desc: album["intro"]?.scalar, total: nil, raw: album)
    }

    public func signatureParams(_ params: String, platform: String = "android", body: String = "") async throws -> String {
        try await runtime.decode("signatureParams", jsonData(["params": params, "platform": platform, "body": body]))
    }

    public func infSign(_ params: LegacyJSON, body: LegacyJSON? = nil, isCDN: Bool = true,
                        time: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) async throws -> String {
        let data = body.map { jsonString($0.bytes) } ?? "null"
        let input = #"{"params":\#(jsonString(params.bytes)),"body":\#(data),"isCDN":\#(isCDN),"time":\#(time)}"#
        return try await runtime.decode("infSign", Data(input.utf8))
    }
}
