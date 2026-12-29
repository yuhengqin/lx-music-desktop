import Foundation
import LXDomain

extension LegacyJSON {
    static func platformJSON(_ data: Data) throws -> LegacyJSON {
        guard !data.isEmpty else { throw PlatformError.emptyResponse }
        do { return try LegacyJSON(data) }
        catch { throw PlatformError.invalidResponse("JSON 格式错误") }
    }

    var scalar: String? {
        switch value {
        case .string(let text), .number(let text): text
        default: nil
        }
    }

    var elements: [LegacyJSON]? {
        if case .array(let list) = value { return list }
        return nil
    }

    var isNull: Bool {
        if case .null = value { return true }
        return false
    }

    func field(_ key: String) throws -> LegacyJSON {
        guard let item = self[key], !item.isNull else { throw PlatformError.missingField(key) }
        return item
    }

    func require(_ key: String) throws -> String {
        try required(self[key]?.scalar, key)
    }

    func list(_ key: String) throws -> [LegacyJSON] {
        guard let array = try field(key).elements else { throw PlatformError.invalidResponse("\(key) 应为数组") }
        return array
    }

    func success(_ key: String = "code", _ expected: String = "200") throws {
        guard try require(key) == expected else { throw PlatformError.invalidResponse("平台返回失败状态") }
    }

    func countValue(_ key: String) throws -> Int {
        let value = try require(key).trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.utf8.allSatisfy({ (48...57).contains($0) }), let count = Int(value),
              count <= 9_007_199_254_740_991 else { throw PlatformError.invalidResponse("\(key) 总数无效") }
        return count
    }
}

func required(_ text: String?, _ key: String) throws -> String {
    guard let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw PlatformError.missingField(key)
    }
    return text
}

func escape(_ value: String) -> String {
    let safe = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")
    return value.addingPercentEncoding(withAllowedCharacters: safe) ?? ""
}

func platformURL(_ value: String) throws -> URL {
    guard let url = try? RequestGuard.validateUserApiUrl(value), url.user == nil, url.password == nil else {
        throw PlatformError.invalidResponse("平台地址无效")
    }
    return url
}

func jsonData(_ value: Any) throws -> Data {
    do { return try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes]) }
    catch { throw PlatformError.invalidResponse("无法构造请求参数") }
}

func formData(_ fields: [String: String]) -> Data {
    Data(fields.sorted { $0.key < $1.key }.map { escape($0.key) + "=" + escape($0.value) }.joined(separator: "&").utf8)
}

func jsonString(_ data: Data) -> String { String(decoding: data, as: UTF8.self) }

struct PlatformPage {
    let page: Int
    let limit: Int
    let offset: Int

    init(_ page: Int, _ limit: Int) throws {
        guard page > 0, limit > 0, page - 1 <= Int.max / limit else {
            throw PlatformError.invalidResponse("页码或每页数量无效")
        }
        self.page = page
        self.limit = limit
        offset = (page - 1) * limit
    }

    func items(_ list: LegacyJSON?, total: Int, key: String) throws -> [LegacyJSON] {
        if list == nil || list?.isNull == true {
            guard offset >= total else { throw PlatformError.missingField(key) }
            return []
        }
        guard let rows = list?.elements, !rows.isEmpty || offset >= total else {
            throw PlatformError.invalidResponse("\(key) 和总数不一致")
        }
        return rows
    }
}

struct PlatformRuntime: Sendable {
    let id: PlatformID
    let transport: any PlatformHTTPTransport
    let bridge: any PlatformJSBridge

    func send(_ url: String, headers: [String: String] = [:], body: Data? = nil,
              inspectBadRequest: Bool = false) async throws -> PlatformHTTPResponse {
        try Task.checkCancellation()
        var request = PlatformHTTPRequest(url: url, method: body == nil ? "GET" : "POST", headers: headers, body: body)
        request.inspectBadRequest = inspectBadRequest
        do {
            let response = try await transport.send(request)
            try Task.checkCancellation()
            return try response.checked(inspectBadRequest: inspectBadRequest)
        } catch is CancellationError { throw CancellationError() }
        catch let error as PlatformError { throw error }
        catch let error as URLError where error.code == .cancelled { throw PlatformError.cancelled }
        catch let error as URLError where error.code == .timedOut { throw PlatformError.timeout }
        catch { throw PlatformError.network("平台连接失败") }
    }

    func json(_ url: String, headers: [String: String] = [:], body: Data? = nil) async throws -> LegacyJSON {
        let response = try await send(url, headers: headers, body: body)
        return try .platformJSON(response.body)
    }

    func invoke(_ operation: String, _ data: Data) async throws -> Data {
        try Task.checkCancellation()
        do {
            let result = try await bridge.invoke(.init(platform: id, operation: operation, payload: data))
            try Task.checkCancellation()
            return result
        } catch is CancellationError { throw CancellationError() }
        catch let error as PlatformError { throw error }
        catch { throw PlatformError.bridgeFailed("宿主没有完成计算") }
    }

    func decode<T: Decodable & Sendable>(_ operation: String, _ data: Data) async throws -> T {
        let output = try await invoke(operation, data)
        do { return try JSONDecoder().decode(T.self, from: output) }
        catch { throw PlatformError.bridgeFailed("宿主返回的数据格式无效") }
    }

    func search(_ rows: [LegacyJSON], page: PlatformPage, total: Int, txBody: Data? = nil) async throws -> PlatformSearchPage {
        let tracks = try await project(rows, operation: txBody == nil ? "tracks" : "parseSearch", payload: txBody)
        return .init(source: id, list: tracks, page: page.page, limit: page.limit, total: total)
    }

    func info(_ row: LegacyJSON, fallback: PlatformTrack, payload: Data? = nil) async throws -> PlatformTrack {
        guard let track = try await project([row], operation: "info", payload: payload, fallback: fallback).first else {
            throw PlatformError.missingField("track")
        }
        return track
    }

    // 脚本逐项映射，同位置的 null 表示旧端过滤的条目。身份字段直接读取原始节点，避免 JS 数值舍入。
    private func project(_ rows: [LegacyJSON], operation: String, payload: Data?,
                         fallback: PlatformTrack? = nil) async throws -> [PlatformTrack] {
        let input = payload ?? Data(("[" + rows.map { jsonString($0.bytes) }.joined(separator: ",") + "]").utf8)
        let output = try await invoke(operation, input)
        guard let values = try LegacyJSON.platformJSON(output).elements, values.count == rows.count else {
            throw PlatformError.bridgeFailed("歌曲映射数量不一致")
        }
        return try zip(rows, values).compactMap { raw, item in
            if item.isNull {
                if id == .tx && fallback == nil { return nil }
                throw PlatformError.missingField("file.media_mid")
            }
            let mid: String
            var albumId: String?
            var songId: String?
            var albumAudioId: String?
            switch id {
            case .kw:
                if let fallback {
                    mid = raw["rid"]?.scalar ?? fallback.songmid
                } else {
                    mid = try raw.require("MUSICRID").replacingOccurrences(of: "MUSIC_", with: "")
                }
                albumId = raw["ALBUMID"]?.scalar ?? raw["albumid"]?.scalar ?? raw["albumId"]?.scalar
            case .kg:
                let audio = raw["audio_info"]
                mid = try required(audio?["audio_id"]?.scalar ?? raw["Audioid"]?.scalar, "Audioid")
                albumId = raw["album_info"]?["album_id"]?.scalar ?? raw["AlbumID"]?.scalar
                albumAudioId = audio?["audio_group_id"]?.scalar ?? raw["MixSongID"]?.scalar
                _ = try item.require("hash")
            case .tx:
                mid = try raw.require("mid")
                songId = raw["id"]?.scalar
                albumId = raw["album"]?["mid"]?.scalar
            case .wy:
                mid = try raw.require("id")
                albumId = raw["al"]?["id"]?.scalar
            case .mg:
                mid = try raw.require("songId")
                songId = mid
                albumId = raw["albumId"]?.scalar
                _ = try raw.require("copyrightId")
            }
            let qualities = try (item["types"]?.elements ?? []).map {
                try PlatformQuality(type: $0.require("type"), size: $0["size"]?.scalar, hash: $0["hash"]?.scalar)
            }
            let recording = item["recordingBytes"].map {
                PlatformRecordingBytes(hq: $0["hq"]?.scalar.flatMap(Int.init),
                                       lossless: $0["lossless"]?.elements?.map { $0.scalar.flatMap(Int.init) } ?? [])
            }
            return try PlatformTrack(
                source: id, songmid: required(mid, "songmid"), songId: songId, name: item.require("name"),
                singer: item["singer"]?.scalar ?? "", albumId: albumId ?? fallback?.albumId,
                albumName: item["albumName"]?.scalar, interval: item["interval"]?.scalar, img: item["img"]?.scalar,
                types: qualities, hash: item["hash"]?.scalar, albumAudioId: albumAudioId,
                copyrightId: raw["copyrightId"]?.scalar, strMediaMid: item["strMediaMid"]?.scalar,
                albumMid: item["albumMid"]?.scalar, edition: item["edition"]?.scalar,
                versionHints: item["versionHints"]?.elements?.map(\.scalar) ?? [], recordingBytes: recording,
                mrcUrl: item["mrcUrl"]?.scalar, lrcUrl: item["lrcUrl"]?.scalar, trcUrl: item["trcUrl"]?.scalar,
                raw: raw
            )
        }
    }
}
