import Foundation
import LXDomain
import os

extension PlatformError {
    static let albumMismatch = PlatformError.invalidResponse("专辑编号与请求不一致")
}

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

    func kugouSuccess(_ key: String) throws {
        _ = try require(key)
        try KGListValidation.checkStatus(self, required: true, failure: .invalidResponse("酷狗请求失败"))
    }

    func miguSuccess(allowReturnCodeOnly: Bool = false) throws {
        if allowReturnCodeOnly, self["code"] == nil { return try success("returnCode", "000000") }
        try success("code", "000000")
        if self["returnCode"] != nil { try success("returnCode", "000000") }
    }

    /// 旧响应可以省略编号。显式空值或任一别名与请求不符都拒绝。
    func validateTarget(_ expected: String, keys: String..., mismatch: PlatformError = incompleteOnlineList) throws {
        for key in keys {
            if let value = self[key], value.scalar != expected { throw mismatch }
        }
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
    var deadline: ContinuousClock.Instant?

    /// 整次拉取只启动一个计时器，签名、重定向、翻页和备用请求共用同一截止时间。
    /// 即使底层传输不响应取消，也能在截止时间立即返回 timeout，不再等待慢任务回收。
    static func fullFetch<Value: Sendable>(
        timeout: TimeInterval, operation: @escaping @Sendable (ContinuousClock.Instant) async throws -> Value
    ) async throws -> Value {
        try Task.checkCancellation()
        guard timeout > 0, timeout < Double(Int64.max) else { throw PlatformError.timeout }
        let end = ContinuousClock.now.advanced(by: .seconds(timeout))
        let state = OSAllocatedUnfairLock<FullFetchState<Value>>(initialState: FullFetchState())
        @Sendable func finish(_ result: Result<Value, any Error>) {
            let pending = state.withLock { slot -> (CheckedContinuation<Value, any Error>?, [Task<Void, Never>]) in
                guard !slot.settled else { return (nil, []) }
                slot.settled = true
                let tasks = [slot.work, slot.timer].compactMap { $0 }
                slot.work = nil
                slot.timer = nil
                let cont = slot.continuation
                slot.continuation = nil
                return (cont, tasks)
            }
            for task in pending.1 { task.cancel() }
            pending.0?.resume(with: result)
        }
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let alreadyCancelled = state.withLock { slot -> Bool in
                    if Task.isCancelled || slot.settled {
                        slot.settled = true
                        return true
                    }
                    slot.continuation = continuation
                    return false
                }
                if alreadyCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                let work = Task {
                    do {
                        let value = try await operation(end)
                        guard !Task.isCancelled else { return finish(.failure(CancellationError())) }
                        guard ContinuousClock.now < end else { return finish(.failure(PlatformError.timeout)) }
                        finish(.success(value))
                    } catch {
                        finish(.failure(error))
                    }
                }
                let timer = Task {
                    do { try await Task.sleep(until: end, clock: .continuous) } catch { return }
                    finish(.failure(PlatformError.timeout))
                }
                let cancelNow = state.withLock { slot -> Bool in
                    if slot.settled { return true }
                    slot.work = work
                    slot.timer = timer
                    return false
                }
                if cancelNow {
                    work.cancel()
                    timer.cancel()
                }
            }
        } onCancel: {
            finish(.failure(CancellationError()))
        }
    }

    private struct FullFetchState<Value: Sendable>: Sendable {
        var settled = false
        var continuation: CheckedContinuation<Value, any Error>?
        var work: Task<Void, Never>?
        var timer: Task<Void, Never>?
    }

    func send(_ url: String, headers: [String: String] = [:], body: Data? = nil,
              inspectBadRequest: Bool = false, inspectOnlineStatus: Bool = false) async throws -> PlatformHTTPResponse {
        try Task.checkCancellation()
        let timeout: TimeInterval
        if let deadline {
            let remaining = ContinuousClock.now.duration(to: deadline).components
            timeout = Double(remaining.seconds) + Double(remaining.attoseconds) / 1e18
            guard timeout > 0 else { throw PlatformError.timeout }
        } else {
            timeout = 30
        }
        var request = PlatformHTTPRequest(url: url, method: body == nil ? "GET" : "POST", headers: headers,
                                          body: body, timeout: timeout)
        request.inspectBadRequest = inspectBadRequest
        request.inspectOnlineStatus = inspectOnlineStatus
        do {
            let response = try await transport.send(request)
            try Task.checkCancellation()
            if let deadline, ContinuousClock.now >= deadline { throw PlatformError.timeout }
            if inspectOnlineStatus {
                if let delay = response.retryHeader, !(200..<300).contains(response.statusCode) {
                    throw PlatformError.rateLimited(retryAfterSeconds: PlatformHTTPResponse.retryAfterSeconds(delay))
                }
                if [301, 302, 303, 307, 308].contains(response.statusCode) {
                    guard response.body.count <= RequestGuard.maxResponseBytes else { throw PlatformError.responseTooLarge }
                    return response
                }
            }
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

    func info(_ row: LegacyJSON, fallback requested: PlatformTrack, payload: Data? = nil) async throws -> PlatformTrack {
        guard let track = try await project([row], operation: "info", payload: payload, fallback: requested).first else {
            throw PlatformError.missingField("track")
        }
        guard requested.source == id else { throw PlatformError.invalidResponse("歌曲与来源平台不一致") }
        func agrees(_ known: String?, _ actual: String?) -> Bool {
            guard let known, !known.isEmpty else { return true }
            return known == actual
        }

        // 详情会被评论、歌词和封面继续使用。旧酷狗和咪咕可能把哈希或版权号存作 songmid。
        let sameID = track.songmid == requested.songmid
        let matches: Bool
        switch id {
        case .kw:
            matches = sameID
        case .kg:
            let hash = requested.hash?.lowercased()
            let legacy = requested.songmid.count == 32 && requested.songmid.lowercased() == hash
            matches = track.hash?.lowercased() == hash && (sameID || legacy || requested.songmid.isEmpty)
        case .tx:
            matches = sameID && agrees(requested.songId, track.songId) && agrees(requested.strMediaMid, track.strMediaMid)
        case .wy:
            let privilegeID = row["privilege"]?["id"]
            matches = sameID && (privilegeID == nil || privilegeID?.scalar == requested.songmid)
        case .mg:
            matches = (sameID || requested.songmid == requested.copyrightId)
                && agrees(requested.copyrightId, track.copyrightId) && agrees(requested.songId, track.songId)
        }
        guard matches else { throw PlatformError.invalidResponse("歌曲详情与请求的歌曲标识不一致") }
        // QQ 的发行键是 album.mid，数值型 album.id 属于另一套编号。
        let expected = id == .tx
            ? [requested.albumMid, requested.albumId].compactMap { $0 }.first { !$0.isEmpty && $0 != "空" }
            : requested.albumId
        if let expected, !expected.isEmpty {
            switch id {
            case .kw: try row.validateTarget(expected, keys: "albumid", "albumId", "ALBUMID", mismatch: .albumMismatch)
            case .kg:
                try row.validateTarget(expected, keys: "AlbumID", "album_id", "albumId", mismatch: .albumMismatch)
                try row["album_info"]?.validateTarget(expected, keys: "album_id", "AlbumID", "albumId", mismatch: .albumMismatch)
            case .tx: try row["album"]?.validateTarget(expected, keys: "mid", mismatch: .albumMismatch)
            case .wy: try row["al"]?.validateTarget(expected, keys: "id", mismatch: .albumMismatch)
            case .mg: try row.validateTarget(expected, keys: "albumId", mismatch: .albumMismatch)
            }
        }
        if id == .kg, let audio = requested.albumAudioId, !audio.isEmpty {
            try row.validateTarget(audio, keys: "MixSongID", "album_audio_id", mismatch: .albumMismatch)
            try row["audio_info"]?.validateTarget(audio, keys: "audio_group_id", mismatch: .albumMismatch)
        }
        return track
    }

    // 脚本逐项映射，同位置的 null 表示旧端过滤的条目。身份字段直接读取原始节点，避免 JS 数值舍入。
    func project(_ rows: [LegacyJSON], operation: String, payload: Data?,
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
            var mediaMid = item["strMediaMid"]?.scalar
            switch id {
            case .kw:
                if operation == "boardTracks" || operation == "listTracks" {
                    mid = try raw.require("id")
                } else if fallback != nil {
                    mid = try raw.require("rid")
                } else {
                    mid = try raw.require("MUSICRID").replacingOccurrences(of: "MUSIC_", with: "")
                }
                albumId = raw["ALBUMID"]?.scalar ?? raw["albumid"]?.scalar ?? raw["albumId"]?.scalar
            case .kg:
                let audio = raw["audio_info"]
                if operation == "boardTracks" {
                    mid = try raw.require("audio_id")
                    albumId = raw["album_id"]?.scalar
                    albumAudioId = raw["album_audio_id"]?.scalar
                } else {
                    mid = try required(audio?["audio_id"]?.scalar ?? raw["Audioid"]?.scalar, "Audioid")
                    albumId = raw["album_info"]?["album_id"]?.scalar ?? raw["AlbumID"]?.scalar
                    albumAudioId = audio?["audio_group_id"]?.scalar ?? raw["MixSongID"]?.scalar
                    if let fallback, albumAudioId == nil {
                        albumAudioId = raw["album_audio_id"]?.scalar ?? fallback.albumAudioId
                    }
                }
                _ = try item.require("hash")
            case .tx:
                if operation == "boardTracks" || operation == "listTracks" {
                    guard case .string = raw["mid"]?.value else { throw PlatformError.invalidResponse("QQ 音乐歌曲标识无效") }
                    mediaMid = if case .string(let value) = raw["file"]?["media_mid"]?.value, value == mediaMid {
                        value
                    } else { nil }
                }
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
                copyrightId: raw["copyrightId"]?.scalar, strMediaMid: mediaMid,
                albumMid: item["albumMid"]?.scalar, edition: item["edition"]?.scalar,
                versionHints: item["versionHints"]?.elements?.map(\.scalar) ?? [], recordingBytes: recording,
                mrcUrl: item["mrcUrl"]?.scalar, lrcUrl: item["lrcUrl"]?.scalar, trcUrl: item["trcUrl"]?.scalar,
                raw: raw
            )
        }
    }
}
