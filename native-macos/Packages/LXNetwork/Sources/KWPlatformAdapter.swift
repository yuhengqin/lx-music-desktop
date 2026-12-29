import Foundation
import LXDomain

public struct KWPlatformAdapter: PlatformAdapter {
    public let platform = PlatformID.kw
    private let runtime: PlatformRuntime

    public init(transport: any PlatformHTTPTransport, bridge: any PlatformJSBridge) {
        runtime = PlatformRuntime(id: .kw, transport: transport, bridge: bridge)
    }

    public func searchMusic(_ query: String, page: Int = 1, limit: Int? = nil) async throws -> PlatformSearchPage {
        let request = try PlatformPage(page, limit ?? 30)
        let data = try await runtime.json("http://search.kuwo.cn/r.s?client=kt&all=\(escape(query))&pn=\(page - 1)&rn=\(request.limit)" +
            "&uid=794762570&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0" +
            "&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1&issubtitle=1")
        let total = try data.countValue("TOTAL")
        let rows = try request.items(data["abslist"], total: total, key: "abslist")
        if !rows.isEmpty, data["SHOW"]?.scalar == "0" { throw PlatformError.invalidResponse("酷我拒绝显示结果") }
        return try await runtime.search(rows, page: request, total: total)
    }

    public func tipSearch(_ query: String) async throws -> [String] {
        let data = try await runtime.json(
            "https://tips.kuwo.cn/t.s?corp=kuwo&newver=3&p2p=1&notrace=0&c=mbox&w=\(escape(query))&encoding=utf8&rformat=json",
            headers: ["Referer": "http://www.kuwo.cn/"])
        return try data.list("WORDITEMS").map { try $0.require("RELWORD") }
    }

    public func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric {
        try await getLyric(track, lyricx: true)
    }

    public func getLyric(_ track: PlatformTrack, lyricx: Bool) async throws -> PlatformLyric {
        let mid = try escape(required(track.songmid, "songmid"))
        let response = try await runtime.send("http://mlyric.kuwo.cn/mobi.s?f=web&type=lyric&lrcx=\(lyricx ? 1 : 0)&rid=\(mid)&encode=utf8")
        return try await runtime.decode("decodeLyric", jsonData(["raw": response.body.base64EncodedString(), "lyricx": lyricx]))
    }

    public func getPic(_ track: PlatformTrack) async throws -> URL {
        let mid = try escape(required(track.songmid, "songmid"))
        let response = try await runtime.send("http://artistpicserver.kuwo.cn/pic.web?corp=kuwo&type=rid_pic&pictype=500&size=500&rid=\(mid)")
        return try platformURL(jsonString(response.body).trimmingCharacters(in: .whitespacesAndNewlines))
    }

    public func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack {
        let mid = try escape(required(track.songmid, "songmid"))
        let body = try await runtime.json("http://www.kuwo.cn/api/www/music/musicInfo?mid=\(mid)")
        try body.success()
        return try await runtime.info(body.field("data"), fallback: track)
    }

    public func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo {
        let id = try required(track.albumId, "albumId")
        let response = try await runtime.send("http://search.kuwo.cn/r.s?pn=0&rn=1000&stype=albuminfo&albumid=\(escape(id))" +
            "&show_copyright_off=0&encoding=utf&vipver=MUSIC_9.1.0")
        let input = try (try? LegacyJSON(response.body))?.bytes ?? jsonData(jsonString(response.body))
        let data = try await LegacyJSON.platformJSON(runtime.invoke("album", input))
        return try PlatformAlbumInfo(source: platform, albumId: id, name: data.require("name"),
                                     img: data["img"]?.scalar ?? data["hts_img"]?.scalar,
                                     author: data["artist"]?.scalar, desc: data["info"]?.scalar,
                                     total: data["songnum"]?.scalar.flatMap(Int.init), raw: data)
    }

    public func wbdEncode(_ input: LegacyJSON, time: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) async throws -> String {
        try await runtime.decode("wbdEncode", Data(#"{"data":\#(jsonString(input.bytes)),"time":\#(time)}"#.utf8))
    }

    public func wbdDecode(_ encoded: String) async throws -> LegacyJSON {
        try await .platformJSON(runtime.invoke("wbdDecode", jsonData(encoded)))
    }
}
