import Foundation
import LXDomain

public struct WYPlatformAdapter: PlatformAdapter {
    public let platform = PlatformID.wy
    private let runtime: PlatformRuntime

    public init(transport: any PlatformHTTPTransport, bridge: any PlatformJSBridge) {
        runtime = PlatformRuntime(id: .wy, transport: transport, bridge: bridge)
    }

    public func weapi(_ input: LegacyJSON, secretKey: String? = nil) async throws -> [String: String] {
        let key = try secretKey.map { jsonString(try jsonData($0)) } ?? "null"
        let payload = #"{"data":\#(jsonString(input.bytes)),"secretKey":\#(key)}"#
        return try await runtime.decode("weapi", Data(payload.utf8))
    }

    public func linuxapi(_ input: LegacyJSON) async throws -> [String: String] {
        try await runtime.decode("linuxapi", input.bytes)
    }

    public func eapi(_ url: String, data: LegacyJSON) async throws -> [String: String] {
        let payload = #"{"url":\#(try jsonString(jsonData(url))),"data":\#(jsonString(data.bytes))}"#
        return try await runtime.decode("eapi", Data(payload.utf8))
    }

    public func eapiDecrypt(_ hex: String) async throws -> String {
        try await runtime.decode("eapiDecrypt", jsonData(hex))
    }

    private static let searchEndpoint = "http://interface.music.163.com/eapi/batch"

    private func noResults(_ body: LegacyJSON) -> Bool {
        body["code"]?.scalar == "400" && body["message"]?.scalar?.contains("搜索结果空") == true
    }

    private func post(_ url: String, form: [String: String], referer: String? = nil,
                      primarySearch: Bool = false) async throws -> LegacyJSON {
        var headers = [
            "Content-Type": "application/x-www-form-urlencoded", "Origin": "https://music.163.com",
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/60.0.3112.90 Safari/537.36"
        ]
        headers["Referer"] = referer
        let response = try await runtime.send(url, headers: headers, body: formData(form),
                                              inspectBadRequest: url == Self.searchEndpoint)
        let body: LegacyJSON
        do { body = try LegacyJSON.platformJSON(response.body) }
        catch where response.statusCode == 400 { throw PlatformError.httpStatus(400, nil) }
        let message = [body["message"], body["msg"]].compactMap { $0?.scalar }.joined(separator: " ")
        if ["405", "429"].contains(body["code"]?.scalar) || message.contains("频繁") {
            throw PlatformError.rateLimited(retryAfterSeconds: PlatformHTTPResponse.retryAfterSeconds(response.retryHeader))
        }
        if response.statusCode == 400 && !(primarySearch && noResults(body)) {
            throw PlatformError.httpStatus(400, nil)
        }
        return body
    }

    private func loadPage(_ query: String, request: PlatformPage) async throws -> (rows: [LegacyJSON], page: LegacyJSON, key: String) {
        let keyword = try jsonString(jsonData(query))
        let args = #"{"keyword":\#(keyword),"needCorrect":"1","channel":"typing","offset":\#(request.offset),"scene":"normal","total":true,"limit":\#(request.limit)}"#
        let form = try await eapi("/api/search/song/list/page", data: .platformJSON(Data(args.utf8)))
        let body = try await post(Self.searchEndpoint, form: form, primarySearch: true)
        let code = try body.require("code")
        let data = body["data"]
        let resources = data?["resources"]
        if code == "200", let items = resources?.elements, !items.isEmpty, let data {
            return (items.compactMap { $0["baseInfo"]?["simpleSongData"] }, data, "totalCount")
        }
        let empty = code == "200" && (resources?.elements?.isEmpty == true ||
            ((resources == nil || resources?.isNull == true) && data?["totalCount"]?.scalar == "0"))
        guard empty || noResults(body) else {
            if code == "200", resources == nil { throw PlatformError.missingField("data.resources") }
            throw PlatformError.invalidResponse("网易搜索状态或列表无效")
        }
        // 补查只从原始空页进入一次，不对过滤后的列表或补查结果再作请求。
        try Task.checkCancellation()
        let cloudArgs = #"{"s":\#(keyword),"type":1,"limit":\#(request.limit),"total":true,"offset":\#(request.offset)}"#
        let cloudForm = try await eapi("/api/cloudsearch/pc", data: .platformJSON(Data(cloudArgs.utf8)))
        let cloud = try await post(Self.searchEndpoint, form: cloudForm)
        try cloud.success()
        let result = try cloud.field("result")
        if let songs = result["songs"]?.elements { return (songs, result, "songCount") }
        guard (result["songs"] == nil || result["songs"]?.isNull == true), result["songCount"]?.scalar == "0" else {
            throw PlatformError.missingField("result.songs")
        }
        return ([], result, "songCount")
    }

    private func validSongs(_ rows: [LegacyJSON]) -> [LegacyJSON] {
        rows.filter { item in
            guard let id = item["id"]?.scalar, id.utf8.allSatisfy({ (48...57).contains($0) }),
                  let number = Int(id), (1...9_007_199_254_740_991).contains(number),
                  case .string(let name) = item["name"]?.value, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let privilege = item["privilege"], privilege["id"]?.scalar == id else { return false }
            return true
        }
    }

    public func searchMusic(_ query: String, page: Int = 1, limit: Int? = nil) async throws -> PlatformSearchPage {
        let request = try PlatformPage(page, limit ?? 30)
        let result = try await loadPage(query, request: request)
        let total = try result.page.countValue(result.key)
        return try await runtime.search(validSongs(result.rows), page: request, total: total)
    }

    // 旧版定向找歌直接取候选列表，允许平台不提供分页总数。
    func searchForMatch(_ query: String, limit: Int) async throws -> [PlatformTrack] {
        let request = try PlatformPage(1, limit)
        let rows = try await loadPage(query, request: request).rows
        return try await runtime.search(validSongs(rows), page: request, total: rows.count).list
    }

    public func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric {
        let mid = try required(track.songmid, "songmid")
        let id: String
        if let raw = track.raw?["id"], raw.scalar == mid {
            id = jsonString(raw.bytes)
        } else {
            id = try jsonString(jsonData(mid))
        }
        let args = #"{"id":\#(id),"cp":false,"tv":0,"lv":0,"rv":0,"kv":0,"yv":0,"ytv":0,"yrv":0}"#
        let form = try await eapi("/api/song/lyric/v1", data: .platformJSON(Data(args.utf8)))
        let data = try await post("https://interface3.music.163.com/eapi/song/lyric/v1", form: form)
        try data.success()
        guard data["lrc"]?["lyric"]?.scalar != nil || data["yrc"]?["lyric"]?.scalar != nil else {
            throw PlatformError.missingField("lrc.lyric")
        }
        return try await runtime.decode("parseLyric", data.bytes)
    }

    public func getPic(_ track: PlatformTrack) async throws -> URL {
        let info = try await getMusicInfo(track)
        return try platformURL(required(info.img, "al.picUrl"))
    }

    public func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack {
        let id = try required(track.songmid, "songmid")
        guard let number = Int(id), number > 0, String(number) == id else { throw PlatformError.invalidResponse("网易歌曲编号无效") }
        let input = try jsonData(["c": #"[{"id":\#(id)}]"#, "ids": "[\(id)]"])
        let form = try await weapi(.platformJSON(input))
        let data = try await post("https://music.163.com/weapi/v3/song/detail", form: form, referer: "https://music.163.com/song?id=\(id)")
        try data.success()
        guard let song = try data.list("songs").first else { throw PlatformError.missingField("songs[0]") }
        var payload: Data?
        if song["privilege"]?.isNull != false,
           let privilege = data["privileges"]?.elements?.first(where: { $0["id"]?.scalar == id }),
           case .object(let members) = song.value {
            // 仅补展示用的权限，避免重复键，也不改动返回给调用方的歌曲原文。
            var fields = try members.filter { $0.key != "privilege" }.map {
                try jsonString(jsonData($0.key)) + ":" + jsonString($0.value.bytes)
            }
            fields.append(#""privilege":\#(jsonString(privilege.bytes))"#)
            payload = Data(("[{" + fields.joined(separator: ",") + "}]").utf8)
        }
        return try await runtime.info(song, fallback: track, payload: payload)
    }

    public func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo {
        let info = try await getMusicInfo(track)
        guard let album = info.raw?["al"] else { throw PlatformError.missingField("al") }
        return try PlatformAlbumInfo(source: platform, albumId: album.require("id"), name: album.require("name"),
                                     img: info.img, author: info.singer, desc: album["description"]?.scalar, total: nil, raw: album)
    }
}
