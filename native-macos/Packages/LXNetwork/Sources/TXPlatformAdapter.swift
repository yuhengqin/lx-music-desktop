import Foundation
import LXDomain

extension PlatformTrack {
    /// 旧 QQ 曲目把专辑 mid 存在 albumId。数值型的 album.id 不参与回退。
    var txAlbumMid: String? {
        [albumMid, albumId].compactMap { $0 }.first { !$0.isEmpty && $0 != "空" }
    }
}

public struct TXPlatformAdapter: PlatformAdapter {
    public let platform = PlatformID.tx
    private let runtime: PlatformRuntime

    public init(transport: any PlatformHTTPTransport, bridge: any PlatformJSBridge) {
        runtime = PlatformRuntime(id: .tx, transport: transport, bridge: bridge)
    }

    public func zzcSign(_ text: String) async throws -> String {
        try await runtime.decode("zzcSign", jsonData(text))
    }

    public func searchMusic(_ query: String, page: Int = 1, limit: Int? = nil) async throws -> PlatformSearchPage {
        let request = try PlatformPage(page, limit ?? 50)
        let searchId = UUID().uuidString.replacingOccurrences(of: "-", with: "") + String(format: "%05d", Int.random(in: 0..<100000))
        let service = "music.search.SearchCgiService"
        let payload = try jsonData([
            "comm": [
                "_channelid": "0", "_os_version": "6.2.9200-2", "ct": "19", "cv": "2151",
                "guid": "1F70E520B2EAA7D25E11760783C53CA9", "patch": "118", "psrf_access_token_expiresAt": 0,
                "psrf_qqaccess_token": "", "psrf_qqopenid": "", "psrf_qqunionid": "", "tmeAppID": "qqmusic",
                "tmeLoginType": 0, "uin": "0", "wid": "7223299733393904640"
            ],
            service: [
                "module": service, "method": "DoSearchForQQMusicDesktop",
                "param": [
                    "grp": 1, "num_per_page": request.limit, "page_num": page, "query": query,
                    "remoteplace": "txt.newclient.top", "search_type": 0, "searchid": searchId
                ]
            ]
        ])
        // 对实际发送的同一份字节签名，不重新序列化字典。
        let sign = try await zzcSign(jsonString(payload))
        let body = try await runtime.json("https://u.y.qq.com/cgi-bin/musics.fcg?sign=\(escape(sign))",
                                          headers: ["User-Agent": "QQMusic 14090508(android 12)"], body: payload)
        try body.success("code", "0")
        guard let req = body[service] ?? body["req"] else { throw PlatformError.missingField("req") }
        try req.success("code", "0")
        let data = try req.field("data")
        let total = try data.field("meta").countValue("sum")
        let items = try request.items(data["body"]?["song"]?["list"], total: total, key: "body.song.list")
        return try await runtime.search(items, page: request, total: total, txBody: body.bytes)
    }

    private func detail(_ payload: Data, lyric: Bool = false) async throws -> LegacyJSON {
        let headers = lyric
            ? ["Referer": "https://y.qq.com", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36"]
            : ["User-Agent": "Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; WOW64; Trident/5.0)"]
        let body = try await runtime.json("https://u.y.qq.com/cgi-bin/musicu.fcg", headers: headers, body: payload)
        try body.success("code", "0")
        let req = try body.field("req")
        try req.success("code", "0")
        return try req.field("data")
    }

    public func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric {
        var id = track.songId
        if id?.isEmpty != false { id = try await getMusicInfo(track).songId }
        guard let songId = Int(try required(id, "songId")), songId > 0 else {
            throw PlatformError.invalidResponse("QQ 音乐歌曲编号无效")
        }
        let payload = try jsonData([
            "comm": ["ct": "19", "cv": "1859", "uin": "0"],
            "req": [
                "method": "GetPlayLyricInfo", "module": "music.musichallSong.PlayLyricInfo",
                "param": [
                    "format": "json", "crypt": 1, "ct": 19, "cv": 1873, "interval": 0, "lrc_t": 0,
                    "qrc": 1, "qrc_t": 0, "roma": 1, "roma_t": 0, "songID": songId, "trans": 1, "trans_t": 0, "type": -1
                ]
            ]
        ])
        let data = try await detail(payload, lyric: true)
        return try await runtime.decode("decodeQrc", jsonData([
            "lyric": data.require("lyric"), "trans": data["trans"]?.scalar ?? "", "roma": data["roma"]?.scalar ?? ""
        ]))
    }

    public func getPic(_ track: PlatformTrack) async throws -> URL {
        let base = "https://y.gtimg.cn/music/photo_new/"
        if let album = track.txAlbumMid {
            return try platformURL(base + "T002R500x500M000\(escape(album)).jpg")
        }
        let singer = try required(track.raw?["singer"]?.elements?.first?["mid"]?.scalar, "singer.mid")
        return try platformURL(base + "T001R500x500M000\(escape(singer)).jpg")
    }

    public func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack {
        let payload = try jsonData([
            "comm": ["ct": "19", "cv": "1859", "uin": "0"],
            "req": ["module": "music.pf_song_detail_svr", "method": "get_song_detail_yqq",
                    "param": ["song_type": 0, "song_mid": required(track.songmid, "songmid")]]
        ])
        let info = try await detail(payload).field("track_info")
        return try await runtime.info(info, fallback: track)
    }

    public func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo {
        let info = try await getMusicInfo(track)
        guard let album = info.raw?["album"] else { throw PlatformError.missingField("album") }
        return try PlatformAlbumInfo(source: platform, albumId: album.require("mid"), name: album.require("name"),
                                     img: info.img, author: info.singer, desc: album["desc"]?.scalar, total: nil, raw: album)
    }
}
