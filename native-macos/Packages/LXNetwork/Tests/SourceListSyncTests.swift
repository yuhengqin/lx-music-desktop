import Foundation
import LXDomain
import LXPlatformJS
import Testing
@testable import LXNetwork

private func remote(_ ids: [String], _ platform: PlatformID = .kw) throws -> SourceListRemote {
    try SourceListRemote(tracks: ids.map { PlatformTrack(source: platform, songmid: $0, name: "远端" + $0) }, total: ids.count)
}

private actor FixtureStore: SourceListStore {
    private(set) var records = [String: SourceListRecord]()
    private(set) var detached = [String: [String]]()
    private(set) var updates = [SourceListUpdate]()
    private(set) var creations = 0
    private var failWrite = false

    func failNextWrite() { failWrite = true }

    func sourceList(id: String) -> SourceListRecord? { records[id] }

    func sourceList(source: PlatformID, sourceListId: String) -> SourceListRecord? {
        records.values.first { $0.source == source && $0.sourceListId == sourceListId }
    }

    @discardableResult
    func seed(_ id: String, music: [String] = [], snapshot: SourceListSnapshot? = nil,
              source: PlatformID = .kw, sourceListId: String? = nil) -> SourceListRecord {
        let record = SourceListRecord(id: id, revision: UUID().uuidString, name: "本地", source: source,
            sourceListId: sourceListId ?? id, musicIds: music, snapshot: snapshot)
        records[id] = record
        return record
    }

    func createIncomplete(preferredId: String, name: String, source: PlatformID, sourceListId: String) -> SourceListRecord {
        if let existing = sourceList(source: source, sourceListId: sourceListId) { return existing }
        let id = detached[preferredId] == nil ? preferredId : UUID().uuidString
        let record = SourceListRecord(id: id, revision: UUID().uuidString, name: name, source: source,
            sourceListId: sourceListId, musicIds: [], isIncomplete: true)
        records[id] = record
        creations += 1
        return record
    }

    func apply(_ update: SourceListUpdate, expected: SourceListRecord) throws -> SourceListRecord {
        try Task.checkCancellation()
        guard records[expected.id] == expected else { throw SourceListError.changed }
        if failWrite {
            failWrite = false
            throw PlatformError.invalidResponse("测试写入失败")
        }
        let value = SourceListRecord(id: expected.id, revision: UUID().uuidString, name: expected.name, source: expected.source,
            sourceListId: expected.sourceListId, musicIds: update.snapshot.appliedIds, snapshot: update.snapshot, updatedAt: update.updatedAt)
        records[value.id] = value
        updates.append(update)
        return value
    }

    func uncollect(_ mode: SourceListRemoval, expected: SourceListRecord) throws {
        guard records[expected.id] == expected else { throw SourceListError.changed }
        switch mode {
        case .keep: detached[expected.id] = expected.musicIds
        case .remove(let ids):
            guard ids == records[expected.id]?.musicIds else { throw SourceListError.changed }
        }
        records[expected.id] = nil
    }
}

private actor BatchFetch {
    private(set) var calls = [String]()
    private var active = 0
    private(set) var peak = 0

    func run(_ id: String) async throws -> SourceListRemote {
        active += 1
        peak = max(active, peak)
        defer { active -= 1 }
        calls.append(id)
        await Task.yield()
        if id == "2" { throw PlatformError.timeout }
        return try remote([id])
    }
}

@Suite("来源收藏和同步")
struct SourceListSyncTests {
    @Test("网易矛盾的空单、越界明细和无依据空单均不可覆盖已有收藏")
    func wyProtectLocal() async throws {
        let store = FixtureStore()
        let record = await store.seed("42", music: ["wy_1"], source: .wy)
        let responses = [
            #"{"code":200,"playlist":{"name":"单","trackCount":0,"trackIds":[],"tracks":[{"id":1}]},"privileges":[]}"#,
            #"{"code":200,"playlist":{"name":"单","trackCount":0,"trackIds":[]},"privileges":[{"id":1}]}"#,
            #"{"code":200,"playlist":{"name":"单","trackIds":[],"tracks":[]},"privileges":[]}"#,
            #"{"code":200,"playlist":{"name":"单","trackIds":[{"id":1}],"tracks":[{"id":1},{"id":2}]},"privileges":[{"id":1}]}"#,
            #"{"code":200,"playlist":{"name":"单","trackIds":[{"id":1},{"id":2}],"tracks":[{"id":1}]},"privileges":[{"id":2}]}"#
        ]
        let empty = #"{"code":200,"playlist":{"name":"空单","trackCount":0,"trackIds":[],"tracks":[]},"privileges":[]}"#
        let http = FixedPlatformHTTP((responses + [empty]).map { PlatformHTTPResponse($0) })
        let bridge = PlatformJSEngine()
        let sync = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: http, bridge: bridge),
                                             songLists: .init(transport: http, bridge: bridge))
        for _ in responses {
            await #expect(throws: incompleteOnlineList) { try await sync.update(record, mode: .overwrite) }
            #expect(await store.sourceList(id: record.id) == record)
        }
        #expect(await store.updates.isEmpty)
        let cleared = try await sync.update(record, mode: .overwrite)
        #expect(cleared.musicIds.isEmpty)
    }

    @Test("覆盖确认期间删除重建、换源均在请求前拒绝")
    func confirmation() async throws {
        let store = FixtureStore()
        let calls = BatchFetch()
        let sync = SourceListSyncCoordinator(store: store) { _, id in try await calls.run(id) }
        let before = await store.seed("42", music: ["kw_a"])
        let recreated = await store.seed("42", music: before.musicIds)
        await #expect(throws: SourceListError.changed) { try await sync.update(before, mode: .overwrite) }
        let changed = await store.seed("42", music: before.musicIds, source: .wy)
        await #expect(throws: SourceListError.changed) { try await sync.update(recreated, mode: .overwrite) }
        #expect(await calls.calls.isEmpty)
        #expect(await store.sourceList(id: "42") == changed)
    }

    @Test("旧版裸数字酷狗码仅在读取已存记录时恢复，保留前导零和原始来源键")
    func legacyCode() async throws {
        let store = FixtureStore()
        let record = await store.seed("local", source: .kg, sourceListId: "00123")
        let f = try F03Fixtures(.kg)
        let command = PlatformHTTPResponse(#"{"errcode":0,"data":{"info":{"name":"旧单","count":2},"list":[{"hash":"h1"},{"hash":"h2"}]}}"#)
        let http = try FixedPlatformHTTP([command, f.responses("detail")[1]])
        let sync = SourceListSyncCoordinator(store: store, leaderboards: .init(transport: http, bridge: f.bridge),
                                             songLists: .init(transport: http, bridge: f.bridge))
        await #expect(throws: SongListLinkError.kugouID) {
            try await sync.collect(source: .kg, sourceListId: "00123", name: "不允许")
        }
        let saved = try await sync.update(record, mode: .merge)
        #expect(saved.sourceListId == "00123" && saved.musicIds == ["1_h1", "2_h2"])
        let found = try await sync.collected(source: .kg, sourceListId: "酷狗码:00123")
        #expect(found == saved)
        let first = try #require(await http.requests.first)
        #expect(first.url.contains("/command/"))
        let body = try LegacyJSON(#require(first.body))
        #expect(body["data"]?.scalar == "00123")
    }

    @Test("删除后立即收藏可复用同一本地 ID，旧请求结束不能释放新任务的占用")
    func recollect() async throws {
        actor Steps {
            let old = F03Gate()
            let fresh = F03Gate()
            var count = 0

            func fetch() async throws -> SourceListRemote {
                count += 1
                let index = count
                if index == 2 { await old.pause() }
                if index == 4 { await fresh.pause() }
                return try remote([String(index)])
            }
        }
        let store = FixtureStore()
        let steps = Steps()
        let sync = SourceListSyncCoordinator(store: store) { _, _ in try await steps.fetch() }
        let original = try #require(try await sync.collect(source: .kw, sourceListId: "42", name: "旧单"))
        let pending = Task { try await sync.update(original, mode: .overwrite) }
        await steps.old.waitForStart()
        try await store.uncollect(.remove(expectedMusicIds: original.musicIds), expected: original)
        let saved = try #require(try await sync.collect(source: .kw, sourceListId: "42", name: "重建"))
        #expect(saved.id == original.id && saved.musicIds == ["kw_3"])
        let current = Task { try await sync.update(saved, mode: .merge) }
        await steps.fresh.waitForStart()
        await steps.old.release()
        await #expect(throws: SourceListError.changed) { try await pending.value }
        await #expect(throws: SourceListError.busy) { try await sync.update(saved, mode: .overwrite) }
        #expect(await store.sourceList(id: saved.id) == saved)
        await steps.fresh.release()
        let updated = try await current.value
        #expect(updated.musicIds == ["kw_4"])
    }

    @Test("自动更新记录单项取消并继续，只有批次自身取消才中断")
    func batchCancellation() async throws {
        let store = FixtureStore()
        for id in ["1", "2", "3"] { await store.seed(id) }
        let sync = SourceListSyncCoordinator(store: store) { _, id in
            if id == "1" { throw PlatformError.cancelled }
            if id == "2" { throw CancellationError() }
            return try remote([id])
        }
        let failures = try await sync.autoUpdate(listIds: ["1", "2", "3"])
        #expect(failures.map(\.listId) == ["1", "2"])
        #expect(await store.sourceList(id: "3")?.musicIds == ["kw_3"])
        let gate = F03Gate()
        let cancellable = SourceListSyncCoordinator(store: store) { _, id in
            if id == "1" { await gate.pause() }
            return try remote([id])
        }
        let task = Task { try await cancellable.autoUpdate(listIds: ["1", "2"]) }
        await gate.waitForStart()
        task.cancel()
        await gate.release()
        await #expect(throws: CancellationError.self) { try await task.value }
        #expect(await store.updates.count == 1)
    }

    @Test("旧版十组有序快照与本地增删意图逐字段相符")
    func golden() throws {
        let f = try F03Fixtures(.kw)
        let examples = try f.raw.list("merges")
        let expected = try f.raw.field("output").list("snapshots")
        var snapshots = [SourceListSnapshot]()
        #expect(expected.count == examples.count)
        for (index, example) in examples.enumerated() {
            let base = example["base"]?.scalar.flatMap(Int.init).map { snapshots[$0] }
            let original = try example.list("local").compactMap(\.scalar).map { "kw_" + $0 }
            let input = try remote(example.list("remote").compactMap(\.scalar))
            let merged = try SourceListMerge.merge(base: base, local: original, remote: input,
                mode: example["mode"]?.scalar == "overwrite" ? .overwrite : .merge,
                location: example["location"]?.scalar == "top" ? .top : .bottom)
            let reference = try JSONDecoder().decode(SourceListSnapshot.self, from: expected[index].bytes)
            #expect(merged == reference)
            snapshots.append(merged)
        }
    }

    @Test("拒绝残缺、重复和坏基线，编辑删除后重加与恢复旧单")
    func integrity() throws {
        let track = PlatformTrack(source: .kw, songmid: "1")
        #expect(throws: SourceListError.incompleteRemote) { try SourceListRemote(tracks: [], total: 2) }
        #expect(throws: SourceListError.incompleteRemote) { try SourceListRemote(tracks: [track, track], total: 2) }
        for source in [PlatformID.kg, .mg, .tx] {
            let missing = PlatformTrack(source: source, songmid: "1")
            #expect(throws: SourceListError.incompleteRemote) { try SourceListRemote(tracks: [missing], total: 1) }
        }
        let tx = PlatformTrack(source: .tx, songmid: "mid", strMediaMid: "media")
        let complete = try SourceListRemote(tracks: [tx], total: 1)
        #expect(complete.musicIds == ["tx_mid"])
        let base = SourceListSnapshot(remoteIds: ["kw_a"], appliedIds: ["kw_a"])
        let deleted = try SourceListMerge.accountEdits(base, local: [])
        let added = try SourceListMerge.accountEdits(deleted, local: ["kw_a"])
        let merged = try SourceListMerge.merge(base: added, local: ["kw_a"], remote: remote([]))
        #expect(merged.appliedIds == ["kw_a"] && merged.localRemovedIds.isEmpty)
        let legacy = SourceListSnapshot(remoteIds: [], appliedIds: ["old"], hasRemoteSnapshot: false, resetId: "恢复")
        let first = try SourceListMerge.merge(base: legacy, local: ["old"], remote: remote(["a"]))
        #expect(first.appliedIds == ["old", "kw_a"] && first.resetId == "恢复")
        let bad = SourceListSnapshot(remoteIds: ["kw_a"], appliedIds: [], localAddedIds: ["kw_a"])
        #expect(throws: SourceListError.invalidSnapshot) { try SourceListMerge.merge(base: bad, local: [], remote: remote([])) }
    }

    @Test("连续点击与酷我编号别名去重，首批写入失败后原地重试")
    func collect() async throws {
        let store = FixtureStore()
        let gate = F03Gate()
        let pending = SourceListSyncCoordinator(store: store) { _, _ in
            await gate.pause()
            return try remote(["a"])
        }
        await store.failNextWrite()
        let first = Task { try await pending.collect(source: .kw, sourceListId: "digest-8__42", name: "收藏") }
        await gate.waitForStart()
        let duplicate = try await pending.collect(source: .kw, sourceListId: "42", name: "重复")
        #expect(duplicate == nil)
        await gate.release()
        await #expect(throws: PlatformError.self) { try await first.value }
        let incomplete = try #require(await store.records.values.first)
        #expect(incomplete.isIncomplete && incomplete.updatedAt == nil)
        let missing = try await pending.collected(source: .kw, sourceListId: "42")
        #expect(missing == nil)
        let retry = SourceListSyncCoordinator(store: store) { source, _ in try remote(["a"], source) }
        let saved = try await retry.collect(source: .kw, sourceListId: "42", name: "新名称")
        #expect(saved?.id == incomplete.id && saved?.name == "收藏")
        #expect(saved?.isIncomplete == false && saved?.musicIds == ["kw_a"])
        let again = try await retry.collect(source: .kw, sourceListId: "42", name: "再次")
        #expect(again == nil)
        #expect(await store.creations == 1)
        let other = try await retry.collect(source: .wy, sourceListId: "42", name: "另一平台")
        #expect(other?.id != saved?.id)
    }

    @Test("更新保留本地顺序和元数据，覆盖清除意图，写入失败无副作用")
    func update() async throws {
        let store = FixtureStore()
        let base = SourceListSnapshot(remoteIds: ["kw_a", "kw_b"], appliedIds: ["kw_a", "kw_b"])
        await store.seed("42", music: ["kw_a", "local"], snapshot: base)
        let sync = SourceListSyncCoordinator(store: store) { _, _ in try remote(["a", "b", "c"]) }
        let merged = try await sync.update(listId: "42", mode: .merge)
        #expect(merged.musicIds == ["kw_a", "kw_c", "local"])
        #expect(await store.updates.first?.tracks.map(\.songmid) == ["c"])
        #expect(merged.snapshot?.localRemovedIds == ["kw_b"])
        await store.failNextWrite()
        await #expect(throws: PlatformError.self) { try await sync.update(listId: "42", mode: .overwrite) }
        #expect(await store.sourceList(id: "42") == merged)
        let written = try await sync.update(listId: "42", mode: .overwrite)
        #expect(written.musicIds == ["kw_a", "kw_b", "kw_c"])
        #expect(written.snapshot?.resetId != nil && written.snapshot?.localRemovedIds.isEmpty == true)
        #expect(await store.updates.last?.tracks.count == 3)
    }

    @Test("同单重入、取消及删除重建保护", arguments: [true, false])
    func race(_ cancel: Bool) async throws {
        let store = FixtureStore()
        let record = await store.seed("42", music: ["旧"])
        let gate = F03Gate()
        let sync = SourceListSyncCoordinator(store: store) { _, _ in
            await gate.pause()
            return try remote(["a"])
        }
        let first = Task { try await sync.update(listId: "42", mode: .overwrite) }
        await gate.waitForStart()
        await #expect(throws: SourceListError.busy) { try await sync.update(listId: "42", mode: .merge) }
        await #expect(throws: SourceListError.busy) { try await sync.uncollect(record, mode: .keep) }
        if cancel { first.cancel() }
        else { await store.seed("42", music: ["新"]) }
        await gate.release()
        if cancel {
            await #expect(throws: CancellationError.self) { try await first.value }
            #expect(await store.sourceList(id: "42") == record)
        } else {
            await #expect(throws: SourceListError.changed) { try await first.value }
            #expect(await store.sourceList(id: "42")?.musicIds == ["新"])
        }
        #expect(await store.updates.isEmpty)
    }

    @Test("自动更新逐单串行，单项失败继续处理并只回写成功时间")
    func batch() async throws {
        let store = FixtureStore()
        let fetch = BatchFetch()
        let ids = ["1", "2", "3"]
        for id in ids { await store.seed(id, music: ["本地"]) }
        let sync = SourceListSyncCoordinator(store: store) { _, id in try await fetch.run(id) }
        let failures = try await sync.autoUpdate(listIds: ids)
        #expect(failures.map(\.listId) == ["2"])
        #expect(failures.first?.error as? PlatformError == .timeout)
        #expect(await fetch.peak == 1)
        #expect(await fetch.calls == ids)
        let records = await store.records
        #expect(records["2"]?.updatedAt == nil)
        #expect(records["1"]?.updatedAt != nil && records["3"]?.updatedAt != nil)
        #expect(records["3"]?.musicIds == ["本地", "kw_3"])
    }

    @Test("取消收藏保留本地，移除时核对确认版本与有序歌曲键")
    func detach() async throws {
        let store = FixtureStore()
        let sync = SourceListSyncCoordinator(store: store) { _, _ in try remote(["a"]) }
        let saved = try #require(try await sync.collect(source: .kw, sourceListId: "42", name: "歌单"))
        try await sync.uncollect(saved, mode: .keep)
        #expect(await store.detached[saved.id] == ["kw_a"])
        let fresh = try #require(try await sync.collect(source: .kw, sourceListId: "42", name: "再收藏"))
        #expect(fresh.id != saved.id)
        let changed = await store.seed(fresh.id, music: ["a", "b"])
        await #expect(throws: SourceListError.changed) {
            try await sync.uncollect(fresh, mode: .remove(expectedMusicIds: fresh.musicIds))
        }
        await #expect(throws: SourceListError.changed) {
            try await sync.uncollect(changed, mode: .remove(expectedMusicIds: ["b", "a"]))
        }
        try await sync.uncollect(changed, mode: .remove(expectedMusicIds: ["a", "b"]))
        #expect(await store.records.isEmpty)
    }

    @Test("通过真实榜单与歌单入口收藏，拉全失败不建单也不覆盖")
    func services() async throws {
        let f = try F03Fixtures(.kg)
        let store = FixtureStore()
        let first = try f.responses("board")[0]
        let detail = try f.responses("detail")
        let verifiedHTML = PlatformHTTPResponse(#"global = { name: "入夜", pic: "封面", songcount: 2 }; global.data = [{"hash":"h1"},{"hash":"h2"}];"#)
        let failure = PlatformHTTPResponse("", status: 500)
        let http = FixedPlatformHTTP([first, verifiedHTML, detail[1], failure])
        let sync = SourceListSyncCoordinator(store: store,
            leaderboards: .init(transport: http, bridge: f.bridge), songLists: .init(transport: http, bridge: f.bridge))
        await #expect(throws: incompleteOnlineList) {
            try await sync.collect(source: .kg, sourceListId: "board__kg__8888", name: "榜单")
        }
        #expect(await store.records.isEmpty)
        let saved = try #require(try await sync.collect(source: .kg, sourceListId: "id_42", name: "歌单"))
        #expect(saved.musicIds == ["1_h1", "2_h2"])
        await #expect(throws: PlatformError.httpStatus(500, nil)) {
            try await sync.update(listId: saved.id, mode: .overwrite)
        }
        #expect(await store.sourceList(id: saved.id) == saved)
    }

    @Test("未确认总数的响应拒绝首次收藏与未完成占位重试，补齐独立总数后可完成收藏并更新")
    func unverifiedTotalRejectedForCollectAndRetry() async throws {
        let store = FixtureStore()
        let unverified = PlatformHTTPResponse(#"global = { name: "入夜", pic: "封面" }; global.data = [{"hash":"h1"}];"#)
        let verified = PlatformHTTPResponse(#"global = { name: "入夜", pic: "封面", songcount: 2 }; global.data = [{"hash":"h1"},{"hash":"h2"}];"#)
        let oneAudio = PlatformHTTPResponse(#"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"audio_group_id":6,"hash":"h1","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲1"}]]}"#)
        let twoAudio = PlatformHTTPResponse(#"{"errcode":0,"data":[[{"audio_info":{"audio_id":1,"audio_group_id":6,"hash":"h1","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲1"}],[{"audio_info":{"audio_id":2,"audio_group_id":7,"hash":"h2","filesize":"1024"},"album_info":{"album_name":"专","album_id":8},"author_name":"甲","songname":"曲2"}]]}"#)
        let http = FixedPlatformHTTP([unverified, oneAudio, unverified, oneAudio, verified, twoAudio, verified, twoAudio])
        let bridge = PlatformJSEngine()
        let sync = SourceListSyncCoordinator(
            store: store,
            leaderboards: .init(transport: http, bridge: bridge),
            songLists: .init(transport: http, bridge: bridge)
        )
        await #expect(throws: SourceListError.incompleteRemote) {
            try await sync.collect(source: .kg, sourceListId: "id_42", name: "入夜")
        }
        #expect(await store.creations == 0)
        #expect(try await sync.collected(source: .kg, sourceListId: "id_42") == nil)

        // 模拟已有未完成占位：无总数重试必须失败且保持未完成。
        let pending = await store.createIncomplete(preferredId: "kg_42", name: "入夜", source: .kg, sourceListId: "id_42")
        await #expect(throws: SourceListError.incompleteRemote) {
            try await sync.collect(source: .kg, sourceListId: "id_42", name: "入夜")
        }
        let stillPending = try #require(await store.sourceList(id: pending.id))
        #expect(stillPending.isIncomplete)

        // 提供带独立 songcount 的完整响应后可完成收藏并继续合并更新。
        let completed = try #require(try await sync.collect(source: .kg, sourceListId: "id_42", name: "入夜"))
        #expect(!completed.isIncomplete && completed.musicIds == ["1_h1", "2_h2"])
        let updated = try await sync.update(listId: completed.id, mode: .merge)
        #expect(updated.musicIds == ["1_h1", "2_h2"])
    }
}
