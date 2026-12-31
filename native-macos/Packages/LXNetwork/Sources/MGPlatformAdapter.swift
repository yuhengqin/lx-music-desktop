import Foundation
import LXDomain

public struct MGPlatformAdapter: PlatformAdapter {
    public let platform = PlatformID.mg
    private let runtime: PlatformRuntime

    public init(transport: any PlatformHTTPTransport, bridge: any PlatformJSBridge) {
        runtime = PlatformRuntime(id: .mg, transport: transport, bridge: bridge)
    }

    public func createSignature(time: String, query: String) async throws -> [String: String] {
        try await runtime.decode("createSignature", jsonData(["time": time, "query": query]))
    }

    public func searchMusic(_ query: String, page: Int = 1, limit: Int? = nil) async throws -> PlatformSearchPage {
        let request = try PlatformPage(page, limit ?? 20)
        let time = String(Int64(Date.now.timeIntervalSince1970 * 1000))
        let sign = try await createSignature(time: time, query: query)
        let options = #"{"song":1,"album":0,"singer":0,"tagSong":1,"mvSong":0,"bestShow":1,"songlist":0,"lyricSong":0}"#
        let body = try await runtime.json("https://jadeite.migu.cn/music_search/v3/search/searchAll?isCorrect=0&isCopyright=1" +
            "&searchSwitch=\(escape(options))&pageSize=\(request.limit)&text=\(escape(query))&pageNo=\(page)&sort=0&sid=USS",
            headers: [
                "uiVersion": "A_music_3.6.1", "deviceId": required(sign["deviceId"], "deviceId"), "timestamp": time,
                "sign": required(sign["sign"], "sign"), "channel": "0146921",
                "User-Agent": "Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11 Build/OPR1.170623.032) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30"
            ])
        try body.success("code", "000000")
        guard let data = body["songResultData"], !data.isNull else {
            return try await runtime.search([], page: request, total: 0)
        }
        let total = try data.countValue("totalCount")
        let groups = try request.items(data["resultList"], total: total, key: "resultList")
        var seen = Set<String>()
        var rows = [LegacyJSON]()
        for group in groups {
            guard let items = group.elements else { throw PlatformError.invalidResponse("咪咕歌曲分组无效") }
            for item in items {
                guard let copyright = item["copyrightId"]?.scalar, !copyright.isEmpty,
                      let songId = item["songId"]?.scalar, !songId.isEmpty, seen.insert(copyright).inserted else { continue }
                rows.append(item)
            }
        }
        return try await runtime.search(rows, page: request, total: total)
    }

    private func text(_ url: String) async throws -> String {
        let target = try platformURL(url)
        let response = try await runtime.send(target.absoluteString, headers: [
            "Referer": "https://app.c.nf.migu.cn/", "channel": "0146921",
            "User-Agent": "Mozilla/5.0 (Linux; Android 5.1.1; Nexus 6 Build/LYZ28E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/59.0.3071.115 Mobile Safari/537.36"
        ])
        guard let string = String(data: response.body, encoding: .utf8) else {
            throw PlatformError.invalidResponse("咪咕歌词不是 UTF-8")
        }
        return string
    }

    public func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric {
        var info = track
        if track.mrcUrl == nil {
            do {
                let detail = try await getMusicInfo(track)
                info.mrcUrl = detail.mrcUrl
                if let lrc = detail.lrcUrl, !lrc.isEmpty { info.lrcUrl = lrc }
                if let trc = detail.trcUrl, !trc.isEmpty { info.trcUrl = trc }
            } catch let error as PlatformError {
                guard track.lrcUrl?.isEmpty == false else { throw error }
                // 只在详情不可用时沿用已有普通歌词，取消、限流和安全限制不再发起请求。
                switch error {
                case .network, .timeout, .httpStatus, .emptyResponse, .invalidResponse, .missingField: break
                default: throw error
                }
            }
        }
        let lrc = info.lrcUrl.flatMap { $0.isEmpty ? nil : $0 }
        var lyric: PlatformLyric
        if let url = info.mrcUrl, !url.isEmpty {
            do {
                let cipher = try await text(url)
                lyric = try await runtime.decode("decodeMrc", jsonData(cipher))
            } catch let error as PlatformError {
                guard let lrc else { throw error }
                switch error {
                case .invalidResponse, .httpStatus(404, _), .emptyResponse:
                    lyric = try await PlatformLyric(lyric: text(lrc))
                default: throw error
                }
            }
        } else if let lrc {
            lyric = try await PlatformLyric(lyric: text(lrc))
        } else {
            throw PlatformError.missingField("mrcUrl/lrcUrl")
        }
        if let url = info.trcUrl, !url.isEmpty { lyric.tlyric = try await text(url) }
        return lyric
    }

    private func content(_ body: LegacyJSON) throws -> LegacyJSON {
        try body.success(body["code"] == nil ? "returnCode" : "code", "000000")
        return body["data"] ?? body
    }

    public func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack {
        let body = try await runtime.json("https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do?resourceType=2",
                                          headers: ["Content-Type": "application/x-www-form-urlencoded"],
                                          body: formData(["resourceId": required(track.songmid, "songmid")]))
        guard let row = try content(body).list("resource").first else { throw PlatformError.missingField("resource[0]") }
        return try await runtime.info(row, fallback: track)
    }

    public func getPic(_ track: PlatformTrack) async throws -> URL {
        let info = try await getMusicInfo(track)
        return try platformURL(required(info.img, "albumImgs.img"))
    }

    public func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo {
        let id = try required(track.albumId, "albumId")
        let body = try await runtime.json("https://app.c.nf.migu.cn/MIGUM3.0/resource/album/v2.0?albumId=\(escape(id))")
        let data = try content(body)
        try body.validateTarget(id, keys: "albumId", mismatch: .albumMismatch)
        try data.validateTarget(id, keys: "albumId", "id", mismatch: .albumMismatch)
        return try PlatformAlbumInfo(source: platform, albumId: id, name: data.require("title"),
                                     img: data["imgItems"]?.elements?.first?["img"]?.scalar, author: data["singer"]?.scalar,
                                     desc: data["summary"]?.scalar, total: data["totalCount"]?.scalar.flatMap(Int.init), raw: data)
    }
}
