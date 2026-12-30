import Foundation
import LXDomain
import Testing

@Test("内部 MusicInfo、扁平 IPC 和领域请求字段一致")
func sourceIPCMapping() throws {
    let result = try golden(SourceResult.self, "source-result")
    let failure = try golden(SourceResult.self, "source-error")
    let request = try roundTrip(result.request)
    let legacy = try LegacyJSON(fixture("legacy-source"))
    let music = try elements(LegacyJSON(fixture("legacy-music")))[1]
    let data = try #require(legacy["request"]?["data"])
    let ipc = try #require(data["info"]?["musicInfo"])
    #expect(ipc["meta"] == nil)
    #expect(try ipc.rawID("songmid") == request.target.songId)
    #expect(try ipc.rawID("albumAudioId") == request.target.albumAudioId)
    #expect(try ipc.rawID("hash")?.value == request.target.hash)
    #expect(try data.rawID("source")?.value == request.target.track.source.rawValue)
    #expect(try data.rawID("action")?.value == request.action.rawValue)
    #expect(try data["info"]?.rawID("type")?.value == request.target.quality?.rawValue)
    #expect(try legacy["request"]?.rawID("requestKey")?.value == request.requestId)
    #expect(try legacy["response"]?["data"]?.rawID("requestKey")?.value == request.requestId)
    for (flat, key) in [("types", "qualitys"), ("_types", "_qualitys")] {
        let actual = try #require(ipc[flat])
        let expected = try #require(music["meta"]?[key])
        let parsed = try JSONSerialization.jsonObject(with: actual.bytes) as? NSObject
        #expect(try parsed == JSONSerialization.jsonObject(with: expected.bytes) as? NSObject)
    }
    #expect(try ReleaseIdentity(musicInfo: music, quality: .k128) == request.target)
    #expect(request.requestId == "r1")
    #expect(result.expiresAt == nil)
    #expect(result.outcome == .musicUrl(url: "https://media.invalid/a"))
    #expect(failure.request == request)
    #expect(failure.outcome == .failure(code: .ssrfBlocked))
    let expiry = try roundTrip(SourceResult(request: request, outcome: result.outcome, expiresAt: 1700000000000))
    #expect(expiry.expiresAt == 1700000000000)
}

@Test("每种音源错误均可单独诊断", arguments: SourceErrorCode.allCases)
func sourceFailures(code: SourceErrorCode) throws {
    let request = try JSONDecoder().decode(SourceResult.self, from: fixture("source-result")).request
    let result = try roundTrip(SourceResult(request: request, outcome: .failure(code: code), expiresAt: nil))
    #expect(result.outcome == .failure(code: code))
}

@Test("取消结果的请求字段区分加载代次与账号")
func cancellationRequestFields() throws {
    let result = try golden(SourceResult.self, "source-result")
    let request = result.request
    let cancelled = try roundTrip(SourceResult(request: request, outcome: .cancelled, expiresAt: nil))
    #expect(cancelled.outcome == .cancelled)
    #expect(throws: ContractError.self) {
        try SourceResult(request: request, outcome: .cancelled, expiresAt: 1)
    }
    func changed(generation: UInt64 = 2, scope: String = "anonymous") throws -> SourceRequest {
        try SourceRequest(
            requestId: request.requestId, scriptId: request.scriptId, scriptVersion: request.scriptVersion,
            scriptRevision: request.scriptRevision, generation: generation, action: request.action,
            target: request.target, accountScope: scope
        )
    }
    #expect(try cancelled.request != changed(generation: 3))
    #expect(try cancelled.request != changed(scope: "profile2"))
}

private func sourceRequest(_ target: ReleaseIdentity, action: SourceAction = .musicUrl) throws -> SourceRequest {
    try SourceRequest(
        requestId: "r", scriptId: "s", scriptVersion: nil, scriptRevision: "a", generation: 1,
        action: action, target: target, accountScope: "anonymous"
    )
}

private func playbackIntent(_ target: ReleaseIdentity) throws -> PlaybackIntent {
    try PlaybackIntent(attemptId: "a", target: target, queueVersion: 1, outputDevice: "d", preloadId: "p")
}

private func localRelease() throws -> ReleaseIdentity {
    let music = try LegacyJSON(Data(#"{"source":"local","meta":{"filePath":"/synthetic/a.flac"}}"#.utf8))
    return try ReleaseIdentity(musicInfo: music)
}

@Test("取址和播放可往返完整在线、本地和无成员 ID 的路径发行")
func completeReleaseTargets() throws {
    let music = try elements(LegacyJSON(fixture("legacy-music")))
    let targets = try music.map { item in
        let local = try item.rawID("source")?.value == "local"
        return try ReleaseIdentity(musicInfo: item, quality: local ? nil : .k128)
    }
    for target in targets + [try localRelease()] {
        try roundTrip(sourceRequest(target))
        try roundTrip(playbackIntent(target))
    }
}

@Test("取址和播放在构造及解码时均拒绝摘要和伪造发行键")
func invalidReleaseTargets() throws {
    func reject(_ target: ReleaseIdentity) throws {
        #expect(throws: ContractError.invalidField("releaseKey")) { try sourceRequest(target) }
        #expect(throws: ContractError.invalidField("releaseKey")) { try playbackIntent(target) }
        let json = String(decoding: try JSONEncoder().encode(target), as: UTF8.self)
        let request = #"{"requestId":"r","scriptId":"s","scriptRevision":"a","generation":1,"action":"musicUrl","accountScope":"anonymous","target":\#(json)}"#
        let intent = #"{"attemptId":"a","queueVersion":1,"outputDevice":"d","target":\#(json)}"#
        #expect(throws: ContractError.invalidField("releaseKey")) {
            try JSONDecoder().decode(SourceRequest.self, from: Data(request.utf8))
        }
        #expect(throws: ContractError.invalidField("releaseKey")) {
            try JSONDecoder().decode(PlaybackIntent.self, from: Data(intent.utf8))
        }
    }
    let track = try TrackIdentity(source: .kw, id: RawID(token: "1"))
    try reject(ReleaseIdentity(track: track, quality: .k128))
    for key in [
        "{}", #"[1,"kw","n","s",{}]"#, #"[1,"kw","n","s",null,{},0]"#,
        #"[2,"kw","n","s",null,{"songId":1}]"#, #"["1","kw","n","s",null,{"songId":1}]"#,
        #"[1.0,"kw","n","s",null,{"songId":1}]"#, #"[1,"kg","n","s",null,{"songId":1}]"#,
        #"[1,"kw","n","s",null,null]"#, #"[1,"kw","n","s",null,{"songId":1,"picUrl":null}]"#,
        #"[1,"kw","n","s",null,{"songId":1,"toggleMusicInfo":{}}]"#,
        #"[1,"kw","n","s",null,{}]"#,
        #"[1,"kw","n","s",null,{"songId":999}]"#,
    ] {
        try reject(ReleaseIdentity(track: track, songId: track.id, quality: .k128, releaseKey: LegacyJSON(Data(key.utf8))))
    }
    let metaKey = try LegacyJSON(Data(#"[1,"kw","n","s",null,{"songId":1,"albumName":"A","hash":"h1","_qualitys":{"128k":{"hash":"qh1"}}}]"#.utf8))
    try reject(ReleaseIdentity(track: track, songId: track.id, albumName: "B", hash: "h1", quality: .k128, qualityHash: "qh1", releaseKey: metaKey))
    try reject(ReleaseIdentity(track: track, songId: track.id, albumName: "A", hash: "h2", quality: .k128, qualityHash: "qh1", releaseKey: metaKey))
    try reject(ReleaseIdentity(track: track, songId: track.id, albumName: "A", hash: "h1", quality: .k128, qualityHash: "qh2", releaseKey: metaKey))
    try reject(ReleaseIdentity(track: track, songId: nil, albumName: "A", hash: "h1", quality: .k128, qualityHash: "qh1", releaseKey: metaKey))
    let local = try localRelease()
    try reject(ReleaseIdentity(track: local.track))
    let other = try LegacyJSON(Data(#"[null,"local",null,null,null,{"filePath":"/other"}]"#.utf8))
    try reject(ReleaseIdentity(track: local.track, releaseKey: other))
    let localConflict = try LegacyJSON(Data(#"[null,"local",null,null,null,{"filePath":"/synthetic/a.flac"}]"#.utf8))
    try reject(ReleaseIdentity(track: local.track, songId: RawID(text: "/synthetic/other.flac"), releaseKey: localConflict))
    try reject(ReleaseIdentity(track: local.track, songId: nil, releaseKey: localConflict))
}

@Test("本地动作支持歌词、封面与取址，返回值必须匹配动作")
func localSource() throws {
    let target = try localRelease()
    func request(_ action: SourceAction) throws -> SourceRequest {
        try sourceRequest(target, action: action)
    }
    let lyric = SourceOutcome.lyric(lyric: "合成", tlyric: nil, rlyric: nil, lxlyric: nil)
    try roundTrip(SourceResult(request: request(.lyric), outcome: lyric, expiresAt: nil))
    try roundTrip(SourceResult(request: request(.pic), outcome: .pic(url: "https://image.invalid/a"), expiresAt: nil))
    let url = "https://media.invalid/"
    let maxURL = url + String(repeating: "a", count: 2048 - url.utf16.count)
    try roundTrip(SourceResult(request: request(.musicUrl), outcome: .musicUrl(url: maxURL), expiresAt: 0))
    for invalid in [lyric, .musicUrl(url: "file:///a"), .musicUrl(url: maxURL + "a")] {
        #expect(throws: ContractError.self) {
            try SourceResult(request: request(.musicUrl), outcome: invalid, expiresAt: nil)
        }
    }
}

@Test("取址拒绝未知或不匹配的动作、非法音质、过期时间和结果")
func invalidSource() throws {
    let source = String(decoding: try fixture("source-result"), as: UTF8.self)
    for (field, replacement) in [
        (#""action": "musicUrl""#, #""action": "unknown""#),
        (#""action": "musicUrl""#, #""action": "lyric""#),
        (#""128k""#, #""192k""#), (#""128k""#, #""invalid""#),
        (#""expiresAt": null"#, #""expiresAt": -1"#),
        (#""expiresAt": null"#, #""omitted": null"#),
        (#""musicUrl": {"#, #""unknown": {"#),
        (#""url": "https://media.invalid/a""#, #""url": 0"#),
    ] {
        let input = source.replacingOccurrences(of: field, with: replacement)
        #expect(throws: (any Error).self) { try JSONDecoder().decode(SourceResult.self, from: Data(input.utf8)) }
    }
}

@Test("播放事件携带完整意图，每个阶段都独立编码")
func playbackPhases() throws {
    let event = try golden(PlaybackEvent.self, "playback-event")
    let intent = try roundTrip(event.intent)
    let legacy = try LegacyJSON(fixture("legacy-playback"))
    let music = try #require(legacy["musicInfo"])
    #expect(try intent.target == ReleaseIdentity(musicInfo: music, quality: .k128, downloadId: "d1"))
    #expect(event.phase == .started)
    let phases = PlaybackEvent.Phase.allCases
    #expect(Set(phases.map(\.rawValue)) == [
        "selected", "resolving", "resolved", "buffering", "mediaReady", "started",
        "paused", "resumed", "stopped", "ended", "failed", "cancelled", "superseded",
    ])
    for phase in phases where phase != .failed {
        try roundTrip(PlaybackEvent(intent: intent, phase: phase, monotonicNs: 123))
    }
}

@Test("缺失播放尝试 ID 必须定位到相应字段")
func missingAttempt() throws {
    let source = String(decoding: try fixture("playback-event"), as: UTF8.self)
    let input = source.replacingOccurrences(of: "attemptId", with: "absent")
    do {
        _ = try JSONDecoder().decode(PlaybackEvent.self, from: Data(input.utf8))
        Issue.record("缺少 attemptId 仍解码成功")
    } catch DecodingError.keyNotFound(let key, let context) {
        #expect(key.stringValue == "attemptId")
        #expect(context.codingPath.map(\.stringValue) == ["intent"])
    }
}

@Test("分页与播放锚点分别检查内容版本和排序版本")
func pagination() throws {
    let page = try golden(PlaylistPage.self, "playlist-page")
    let anchor = try golden(PlaybackAnchor.self, "playback-anchor")
    let cursor = try #require(page.cursor)
    let row = try #require(page.rows.first)
    let list = page.listId
    let previous = row.coordinate
    let another = PlaylistCoordinate(order: -1024, rowid: 10)
    #expect(anchor.id == row.trackID)
    #expect(cursor.status(listId: list, version: "v4", offset: 1, previous: previous, totalCount: 1) == .invalidCursor)
    #expect(cursor.status(listId: list, version: "v4", offset: 1, previous: previous, totalCount: page.totalCount) == .valid)
    #expect(cursor.status(listId: list, version: "v5", offset: 1, previous: previous, totalCount: page.totalCount) == .staleVersion)
    #expect(cursor.status(listId: list, version: "v4", offset: 2, previous: previous, totalCount: page.totalCount) == .invalidCursor)
    #expect(cursor.status(listId: list, version: "v4", offset: 1, previous: another, totalCount: page.totalCount) == .invalidCursor)
    #expect(cursor.status(listId: list, version: "v4", offset: 1, previous: nil, totalCount: page.totalCount) == .invalidCursor)
    #expect(cursor.status(listId: anchor.id, version: "v4", offset: 1, previous: previous, totalCount: page.totalCount) == .invalidCursor)
    #expect(anchor.status(listId: list, orderRevision: "v2", current: previous) == .valid)
    #expect(anchor.status(listId: list, orderRevision: "v2", current: nil) == .anchorMissing)
    #expect(anchor.status(listId: list, orderRevision: "v3", current: previous) == .staleVersion)
    #expect(anchor.status(listId: list, orderRevision: "v2", current: another) == .needsRelocation)
    #expect(anchor.status(listId: anchor.id, orderRevision: "v2", current: previous) == .needsRelocation)
    try roundTrip(PlaylistPage(listId: list, version: "v1", totalCount: 0, offset: 0, rows: [], cursor: nil))
    #expect(throws: ContractError.self) {
        try PlaylistPage(listId: list, version: "v4", totalCount: 1, offset: 0, rows: [row], cursor: cursor)
    }
    #expect(throws: ContractError.self) {
        try PlaylistPage(listId: list, version: "v4", totalCount: Int.max, offset: Int.max, rows: [row], cursor: nil)
    }
    let unsafe = PlaylistCoordinate(order: 1, rowid: .max)
    let bad = PlaylistCursor(listId: list, version: "v4", offset: 1, coordinate: unsafe)
    #expect(bad.status(listId: list, version: "v4", offset: 1, previous: unsafe, totalCount: page.totalCount) == .invalidCursor)
}

@Test("旧版 page 与 anchor 黄金样本的数值、键和坐标可对应到新契约")
func legacyPageAndAnchorFields() throws {
    let page = try golden(PlaylistPage.self, "playlist-page")
    let anchor = try golden(PlaybackAnchor.self, "playback-anchor")
    let oldPage = try LegacyJSON(fixture("legacy-page"))
    let oldAnchor = try LegacyJSON(fixture("legacy-anchor"))
    let next = try #require(oldPage["next"])
    let cursor = try #require(page.cursor)
    let summaries = try elements(oldPage["rows"])
    #expect(summaries.count == page.rows.count)
    for (old, row) in zip(summaries, page.rows) {
        let release = try #require(row.release)
        #expect(release.releaseKey == nil)
        #expect(try old.rawID("id") == release.track.id)
        #expect(try old.rawID("songId") == release.songId)
        #expect(try old.rawID("albumAudioId") == release.albumAudioId)
        #expect(try old.rawID("albumId") == release.albumId)
        #expect(try old["source"]?.bytes == JSONEncoder().encode(release.track.source))
        #expect(try old["albumName"]?.bytes == JSONEncoder().encode(release.albumName))
        #expect(try old["name"]?.bytes == JSONEncoder().encode(row.name))
        #expect(try old["singer"]?.bytes == JSONEncoder().encode(row.singer))
        #expect(try old["interval"]?.bytes == JSONEncoder().encode(row.interval))
    }
    #expect(try oldPage["offset"]?.bytes == JSONEncoder().encode(page.offset))
    #expect(try next["revision"]?.bytes == JSONEncoder().encode(cursor.version))
    #expect(try next.rawID("listId") == page.listId)
    #expect(try oldPage["revision"]?.bytes == JSONEncoder().encode(page.version))
    #expect(oldPage["total"]?.bytes == Data(String(page.totalCount).utf8))
    #expect(next["offset"]?.bytes == Data(String(cursor.offset).utf8))
    #expect(try oldAnchor.rawID("id") == anchor.id)
    #expect(try oldAnchor.rawID("listId") == anchor.listId)
    #expect(try oldAnchor["orderRevision"]?.bytes == JSONEncoder().encode(anchor.orderRevision))
    for (node, position) in [(next, cursor.coordinate), (oldAnchor, anchor.coordinate)] {
        #expect(node["order"]?.bytes == Data(String(position.order).utf8))
        #expect(node["rowid"]?.bytes == Data(String(position.rowid).utf8))
    }
}

@Test("歌词可选字段规范化前后按 UTF-16 单元检查")
func lyricUTF16Boundary() throws {
    let request = try sourceRequest(localRelease(), action: .lyric)
    let limit = String(repeating: "\u{1D11E}", count: 2560)
    let extended = String(repeating: "字", count: 8192)
    let legal = String(limit.dropLast()) + "字"
    let main = String(repeating: "词", count: 51200)
    func result(_ t: String?, _ r: String?, _ lx: String?) throws -> SourceResult {
        try SourceResult(
            request: request, outcome: .lyric(lyric: main, tlyric: t, rlyric: r, lxlyric: lx), expiresAt: nil
        )
    }
    #expect(limit.utf16.count == 5120)
    #expect(throws: ContractError.self) { try result(limit, nil, nil) }
    #expect(throws: ContractError.self) { try result(nil, limit, nil) }
    #expect(throws: ContractError.self) { try result(nil, nil, extended) }
    try roundTrip(result(legal, legal, String(extended.dropLast())))
    // A01 对超限翻译置 null，其余字段保留。
    let normalized = try roundTrip(result(nil, legal, "逐字"))
    #expect(normalized.outcome == .lyric(lyric: main, tlyric: nil, rlyric: legal, lxlyric: "逐字"))
}

@Test("失败事件须带原因和诊断信息，其他阶段不能携带失败")
func playbackFailureContract() throws {
    let event = try golden(PlaybackEvent.self, "playback-failed")
    #expect(event.phase == .failed)
    #expect(event.failure?.reason == .deviceBindFailed)
    for reason in PlaybackFailureReason.allCases {
        try roundTrip(PlaybackEvent(
            intent: event.intent, phase: .failed, monotonicNs: 1, failure: .init(reason: reason, message: "诊断")
        ))
    }
    let input = String(decoding: try fixture("playback-failed"), as: UTF8.self)
    for (key, replacement) in [("failure", "missing"), ("failed", "started"), ("无法绑定指定输出设备", "")] {
        let data = Data(input.replacingOccurrences(of: key, with: replacement).utf8)
        #expect(throws: ContractError.invalidField("failure")) { try JSONDecoder().decode(PlaybackEvent.self, from: data) }
    }
}

@Test("历史平台行摘要（xm/bd）往返编解码并拒绝非法平台或双字段冲突")
func legacyTrackSummaryContract() throws {
    #expect(throws: ContractError.invalidField("release/legacy")) {
        _ = try JSONDecoder().decode(PlaylistPage.Row.self, from: Data(#"{"name":"空","singer":"无"}"#.utf8))
    }
    let xm = try LegacyTrackSummary(
        source: "xm", id: RawID(text: "xm_101"), songId: RawID(token: "101"),
        albumId: RawID(token: "202"), albumName: "旧虾米专辑"
    )
    let row = PlaylistPage.Row(
        legacy: xm, name: "历史曲目", singer: "旧歌手", interval: "03:21",
        coordinate: PlaylistCoordinate(order: 1024, rowid: 9)
    )
    #expect(!row.isPlayableSource)
    #expect(row.sourceName == "xm")
    #expect(row.trackID == (try RawID(text: "xm_101")))
    #expect(row.albumName == "旧虾米专辑")
    let decoded = try roundTrip(row)
    #expect(decoded == row)
    #expect(decoded.release == nil && decoded.legacy == xm)

    let bd = try LegacyTrackSummary(source: "bd", id: RawID(text: "bd_1"))
    #expect(bd.source == "bd")
    #expect(throws: ContractError.invalidField("source")) {
        _ = try LegacyTrackSummary(source: "kw", id: RawID(text: "kw_1"))
    }
    #expect(throws: ContractError.invalidField("source")) {
        _ = try LegacyTrackSummary(source: "unknown", id: RawID(text: "u_1"))
    }
    // 活跃行编码不包含 legacy 键，保持既有黄金样本键集不变。
    let activePage = try golden(PlaylistPage.self, "playlist-page")
    let activeJSON = try LegacyJSON(JSONEncoder().encode(activePage.rows[0]))
    #expect(activeJSON["legacy"] == nil && activeJSON["release"] != nil)
    let bothJSON = """
    {"release":\(String(decoding: try JSONEncoder().encode(try #require(activePage.rows[0].release)), as: UTF8.self)),
     "legacy":\(String(decoding: try JSONEncoder().encode(xm), as: UTF8.self)),
     "name":"冲突","singer":"甲"}
    """
    #expect(throws: ContractError.invalidField("release/legacy")) {
        _ = try JSONDecoder().decode(PlaylistPage.Row.self, from: Data(bothJSON.utf8))
    }
}

@Test("同一 order 的连续两页分别验证前一行 rowid")
func equalOrderPages() throws {
    let first = try golden(PlaylistPage.self, "playlist-page")
    let row = try #require(first.rows.first)
    let previous = try #require(row.coordinate)
    let next = PlaylistCoordinate(order: previous.order, rowid: previous.rowid + 1)
    let second = PlaylistPage.Row(
        release: try ReleaseIdentity(musicInfo: elements(LegacyJSON(fixture("legacy-music")))[0]),
        name: "下一首", singer: "歌手", interval: nil, coordinate: next
    )
    var cursor: PlaylistCursor?
    for (index, item) in [row, second].enumerated() {
        let coordinate = try #require(item.coordinate)
        let end = index + 1
        let page = try roundTrip(PlaylistPage(
            listId: first.listId, version: first.version, totalCount: 3, offset: index, rows: [item],
            cursor: PlaylistCursor(listId: first.listId, version: first.version, offset: end, coordinate: coordinate)
        ))
        if let cursor {
            #expect(cursor.status(listId: page.listId, version: page.version, offset: index,
                                  previous: previous, totalCount: 3) == .valid)
        }
        cursor = page.cursor
        #expect(cursor?.status(listId: page.listId, version: page.version, offset: end,
                               previous: coordinate, totalCount: 3) == .valid)
        #expect(cursor?.status(listId: page.listId, version: page.version, offset: end,
                               previous: index == 0 ? next : previous, totalCount: 3) == .invalidCursor)
    }
}

@Test("播放锚点超出 JS 安全整数时即使成员已删除也必须重新定位")
func anchorSafeIntegers() throws {
    let original = try golden(PlaybackAnchor.self, "playback-anchor")
    let limit: Int64 = 9_007_199_254_740_991
    for coordinate in [
        PlaylistCoordinate(order: -limit, rowid: limit),
        PlaylistCoordinate(order: 1, rowid: 9_007_199_254_740_993),
        PlaylistCoordinate(order: -limit - 1, rowid: 1),
    ] {
        let anchor = try roundTrip(PlaybackAnchor(
            listId: original.listId, id: original.id, orderRevision: "v2", coordinate: coordinate
        ))
        let safe = coordinate.rowid == limit
        #expect(anchor.status(listId: anchor.listId, orderRevision: "v2", current: coordinate)
                == (safe ? .valid : .needsRelocation))
        #expect(anchor.status(listId: anchor.listId, orderRevision: "v2", current: nil)
                == (safe ? .anchorMissing : .needsRelocation))
    }
}
