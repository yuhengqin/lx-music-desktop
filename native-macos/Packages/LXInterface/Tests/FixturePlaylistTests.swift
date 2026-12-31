import AppKit
import CryptoKit
import Foundation
import LXDomain
@testable import LXInterface
import Testing

private func sample(_ indices: [Int], id: String = "甲", revision: String = "一") throws -> FixturePlaylistAdapter {
    let tracks = indices.map { index in
        """
        {"id":"wy_\(index)","source":"wy","name":"长曲目 \(index) Acoustic","singer":"歌手 Artist \(index % 3)",
         "meta":{"songId":\(index),"albumName":"Album \(id)"}}
        """
    }
    let data = Data("{\"id\":\"\(id)\",\"list\":[\(tracks.joined(separator: ","))]}".utf8)
    return try #require(FixturePlaylistAdapter.decode(data, revision: revision).first)
}

private func result(_ adapter: FixturePlaylistAdapter) throws -> PlaylistResult {
    try PlaylistResult(adapter, keyword: adapter.keyword, fixtureLoadMs: 0)
}

private var fixtures: URL? {
    ProcessInfo.processInfo.environment["LX_FIXTURES_DIR"].map { URL(fileURLWithPath: $0) }
}

private func pagingFixture(_ list: FixtureList, count: Int) throws -> FixturePlaylistAdapter {
    // 五万首解码不能占用并行播放探针依赖的主线程。
    #expect(!Thread.isMainThread)
    return try fixtures.map { try list.read(from: $0) } ?? sample(Array(0..<count))
}

@Test("空单、各档首尾、跨页和随机跳转只保留两页摘要")
@MainActor
func fixturePages() async throws {
    for (list, count) in [(FixtureList.empty, 0), (.thousand, 1000), (.tenThousand, 10000), (.fiftyThousand, 50000)] {
        let model = PlaylistViewModel()
        await model.submit(list) { try result(pagingFixture(list, count: count)) }.value
        if let failure = model.failure { throw failure }
        let adapter = try #require(model.result?.adapter)
        #expect(adapter.totalCount == count)
        #expect(model.pages.count == 1)
        #expect(model.pages.first?.rows.count == min(count, 200))
        #expect(try model.row(at: -1) == nil)
        #expect(try model.row(at: count) == nil)
        if count == 0 { continue }
        for index in [0, 199, 200, count - 1, count / 2, 0] {
            let row = try #require(try model.row(at: index))
            let source = fixtures == nil ? "wy" : ["kw", "wy", "kg", "tx", "mg", "local"][index % 6]
            #expect(row.trackID?.value == "\(source)_\(index)")
            #expect(row.name.contains("Acoustic"))
            #expect(row.coordinate == PlaylistCoordinate(order: Int64(index), rowid: Int64(index + 1)))
            #expect(model.pages.count <= 2)
        }
        #expect(try model.row(at: 0)?.interval == nil)
        if fixtures != nil {
            for index in [5, 11] {
                let release = try #require(try model.row(at: index)?.release)
                #expect(release.track.filePath == "/synthetic/\(index).flac")
                #expect(release.songId?.value == release.track.filePath)
            }
        }
        if count == 50000 {
            let targets = try (4567...4587).map { try #require(try model.row(at: $0)) }
            await model.submit(list) {
                var filtered = adapter
                for target in targets {
                    let word = try #require(target.name.components(separatedBy: " (").first)
                    filtered = try filtered.filtering(word)
                    #expect(try filtered.anchor(at: 0)?.id == target.trackID)
                }
                return try result(filtered)
            }.value
            if let failure = model.failure { throw failure }
        }
    }
}

@Test("搜索保留行内分隔、大小写和字符边界，清空后恢复原始顺序")
func searchBoundaries() throws {
    let json = """
    {"id":"甲","list":[
      {"id":"wy_0","source":"wy","name":"TrAcK 1 (ÉTÉ · 夜)","singer":"İpek","meta":{"songId":0,"albumName":"甲\\u0000行尾"}},
      {"id":"wy_1","source":"wy","name":"行首星辰大海 4568","singer":"ПЕСНЯ","meta":{"songId":1,"albumName":"Cafe\u{301} İ I"}}
    ]}
    """
    let original = try #require(FixturePlaylistAdapter.decode(Data(json.utf8)).first)
    var filtered = original
    for (word, id) in [
        ("  tRacK 1  ", "wy_0"), ("(été · 夜)", "wy_0"), ("e\u{301}té", "wy_0"),
        ("İPEK", "wy_0"), ("i\u{307}pek", "wy_0"), ("夜)\nİpek", "wy_0"),
        ("甲\0行尾", "wy_0"), ("星辰大海 4568", "wy_1"), ("песня", "wy_1"),
        ("CAFÉ", "wy_1"), ("i", "wy_1"),
    ] {
        filtered = try filtered.filtering(word)
        #expect(filtered.totalCount == 1, "关键词 \(word)")
        #expect(try filtered.anchor(at: 0)?.id.value == id, "关键词 \(word)")
    }
    for word in ["行尾行首", "行尾\n行首", "行尾\0行首", "\u{307}", "cafe", "不存在"] {
        filtered = try filtered.filtering(word)
        #expect(filtered.totalCount == 0, "关键词 \(word)")
        #expect(try filtered.anchor(at: 0) == nil)
    }
    for word in ["", " \t\n　"] {
        let restored = try filtered.filtering(word)
        #expect(restored.totalCount == original.totalCount)
        #expect(restored.version == original.version)
        #expect(try restored.anchor(at: 0) == original.anchor(at: 0))
        #expect(try restored.anchor(at: 1) == original.anchor(at: 1))
    }
    #expect(try sample([]).filtering("空单").totalCount == 0)
}

@Test("P0-03 五万首逐词对照原字符串搜索的命中总数和首行标识", .enabled(if: fixtures != nil))
func fixtureSearchParity() throws {
    let source = try FixtureList.fiftyThousand.read(from: #require(fixtures))
    #expect(source.originalCount == 50_000)
    var fields: [(id: RawID?, text: String)] = []
    for offset in stride(from: 0, to: source.originalCount, by: FixturePlaylistAdapter.pageSize) {
        let page = try source.loadPage(listId: source.listId, expectedVersion: source.version, offset: offset)
        for row in page.rows {
            let text = [row.name, row.singer, row.albumName ?? ""].joined(separator: "\n").lowercased()
            fields.append((row.trackID, text))
        }
    }
    #expect(fields.count == source.originalCount)
    var filtered = source
    let words = (4567...4587).flatMap { ["Track \($0)", "星辰大海 \($0)"] } + ["星辰大海"]
    for word in words {
        let keyword = word.lowercased()
        let expected = fields.filter { $0.text.contains(keyword) }
        filtered = try filtered.filtering(word)
        #expect(filtered.totalCount == expected.count, "关键词 \(word)")
        #expect(try filtered.anchor(at: 0)?.id == expected.first?.id, "关键词 \(word)")
    }
}

@Test("分页校验版本、跨单、偏移、坐标和筛选快照")
func cursorChecks() throws {
    let a = try sample(Array(0..<405))
    let first = try a.loadPage(listId: a.listId, expectedVersion: a.version, offset: 0)
    let cursor = try #require(first.cursor)
    let next = try a.loadPage(listId: a.listId, expectedVersion: a.version, offset: 200, cursor: cursor)
    #expect(next.rows.first?.trackID?.value == "wy_200")
    let end = try a.loadPage(listId: a.listId, expectedVersion: a.version, offset: 400, cursor: next.cursor)
    #expect(end.rows.count == 5 && end.cursor == nil)
    #expect(throws: PageError.staleVersion) {
        try a.loadPage(listId: a.listId, expectedVersion: "旧", offset: 0)
    }
    let filtered = try a.filtering("ARTist")
    #expect(throws: PageError.staleVersion) {
        try filtered.loadPage(listId: a.listId, expectedVersion: filtered.version, offset: 200, cursor: cursor)
    }
    for offset in [-1, 0, 201, 405, Int.max] {
        #expect(throws: PageError.invalidCursor) {
            try a.loadPage(listId: a.listId, expectedVersion: a.version, offset: offset, cursor: cursor)
        }
    }
    for bad in [
        PlaylistCursor(listId: try RawID(text: "乙"), version: a.version, offset: 200, coordinate: cursor.coordinate),
        PlaylistCursor(listId: a.listId, version: a.version, offset: 200, coordinate: .init(order: 0, rowid: 1)),
    ] {
        #expect(throws: PageError.invalidCursor) {
            try a.loadPage(listId: a.listId, expectedVersion: a.version, offset: 200, cursor: bad)
        }
    }
    let singers = try a.filtering("artist 1")
    let page = try singers.loadPage(listId: a.listId, expectedVersion: singers.version, offset: 0, pageSize: 100)
    #expect(page.totalCount == 135 && page.rows.count == 100)
    #expect(page.cursor?.coordinate.order == 298)
    #expect(try a.filtering("album 甲").totalCount == 405)
    #expect(try a.filtering("不存在").totalCount == 0)
}

@Test("相同曲目标识的两张短单保留不同发行和原始顺序")
func releases() throws {
    let a: FixturePlaylistAdapter, b: FixturePlaylistAdapter
    if let fixtures {
        a = try FixtureList.releaseA.read(from: fixtures)
        b = try FixtureList.releaseB.read(from: fixtures)
        #expect(a.totalCount == 12 && b.totalCount == 12)
        #expect(try a.anchor(at: 0)?.id.value == "kw_0" && a.anchor(at: 11)?.id.value == "local_11")
        #expect(try b.anchor(at: 0)?.id.value == "mg_100000" && b.anchor(at: 11)?.id.value == "tx_100011")
    } else {
        a = try sample([0, 1])
        b = try sample([2, 1], id: "乙")
    }
    let first = try #require(a.loadPage(listId: a.listId, expectedVersion: a.version, offset: 1).rows[0].release)
    let second = try #require(b.loadPage(listId: b.listId, expectedVersion: b.version, offset: 1).rows[0].release)
    #expect(first.track == second.track && first.track.id?.value == "wy_1")
    #expect(first.albumName != second.albumName)
    #expect(try b.locate(try #require(try a.anchor(at: 1))).status == .needsRelocation)
}

@Test("原始坐标、缺省字段和非法成员")
func originalCoordinates() throws {
    let json = """
    {"id":7,"list":[{"id":2,"name":"短","singer":"甲","source":"kw","order":-20,"rowid":91,"meta":{"songId":2}}]}
    """
    let a = try #require(FixturePlaylistAdapter.decode(Data(json.utf8)).first)
    let anchor = try #require(try a.anchor(at: 0))
    #expect(anchor.coordinate == PlaylistCoordinate(order: -20, rowid: 91))
    #expect(anchor.id.kind == .integer)
    #expect(throws: ContractError.self) {
        try FixturePlaylistAdapter.decode(Data(json.replacingOccurrences(of: "\"songId\":2", with: "").utf8))
    }
}

@Test("过滤隐藏与恢复、同版本移位、跨版本全单重定位、切单丢失")
@MainActor
func keepSelection() async throws {
    let a = try sample(Array(0..<410))
    let model = PlaylistViewModel()
    await model.submit(.thousand) { try result(a) }.value
    model.select(409)
    await model.submit(.thousand) { try result(a.filtering("曲目 2")) }.value
    #expect(model.selectedRow == nil && model.selectionStatus == .valid)
    await model.submit(.thousand) { try result(a) }.value
    #expect(model.selectedRow == 409)
    await model.submit(.thousand) { try result(sample([409, 2])) }.value
    #expect(model.selectionStatus == .needsRelocation && model.selectedRow == 0)
    await model.submit(.thousand) { try result(sample([2, 409], revision: "二")) }.value
    #expect(model.selectionStatus == .staleVersion && model.selectedRow == 1)
    await model.submit(.releaseB) { try result(sample([3], id: "乙")) }.value
    #expect(model.selectionStatus == .anchorMissing)
    #expect(model.selectedRow == nil && model.selection == nil)
}

@Test("连续切单和二十次换词，最后才返回的旧结果不能覆盖新状态")
@MainActor
func supersededRequests() async throws {
    let model = PlaylistViewModel()
    let a = try sample(Array(0..<100))
    let stale = try result(sample([0], id: "乙"))
    let (gate, signal) = AsyncStream<Void>.makeStream()
    let wait = Task { for await _ in gate {} }
    let old = [FixtureList.thousand, .tenThousand, .fiftyThousand].map { list in
        model.submit(list) {
            await wait.value
            #expect(Task.isCancelled)
            return stale
        }
    }
    await model.submit(.thousand) { try result(a) }.value
    signal.finish()
    for task in old { await task.value }
    #expect(model.result?.adapter.listId == a.listId && model.cancelled == 3)
    let (delayed, finish) = AsyncStream<Void>.makeStream()
    let pause = Task { for await _ in delayed {} }
    let queries = try (1...20).map { number in
        let response = try PlaylistResult(a, keyword: "曲目 \(number)", fixtureLoadMs: 0)
        return model.submit(.thousand) {
            if number != 20 { await pause.value }
            return response
        }
    }
    await queries.last?.value
    finish.finish()
    for query in queries { await query.value }
    #expect(model.cancelled == 22 && model.generation == 24)
    #expect(model.failure == nil && !model.isLoading)
    #expect(try model.row(at: 0)?.trackID?.value == "wy_20")
}

@Test("按需创建和复用视图只计实际请求")
func reuseAccounting() {
    var rows = ReuseCount()
    var cells = ReuseCount()
    #expect(rows.created == 0 && cells.created == 0)
    for row in 0..<60 {
        rows.record(reusing: row >= 20)
        for _ in 0..<4 { cells.record(reusing: row >= 20) }
    }
    #expect(rows.created == 20 && rows.reused == 40)
    #expect(cells.created == 80 && cells.reused == 160)
}

@Test("实际请求路径冷搜索、复用快照和文件失败恢复")
@MainActor
func requestLifecycle() async throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    let library = directory.appending(path: "library")
    try FileManager.default.createDirectory(at: library, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let text = """
    {"id":"甲","list":[{"id":"kw_0","source":"kw","name":"长曲目","singer":"甲","meta":{"songId":"0"}}]}
    """
    try Data(text.utf8).write(to: library.appending(path: "1000.json"))
    let model = PlaylistViewModel()
    await model.request(.thousand, from: directory, keyword: "").value
    #expect(model.result?.adapter.totalCount == 1)
    model.select(0)
    await model.request(.thousand, from: directory, keyword: "未命中").value
    #expect(model.selectedRow == nil && model.selection != nil)
    #expect(model.result?.fixtureLoadMs == 0 && model.result?.adapter.totalCount == 0)
    await model.request(.empty, from: directory, keyword: "").value
    #expect(model.failure != nil && !model.isLoading)
    await model.request(.thousand, from: directory, keyword: "曲目").value
    #expect(model.failure == nil && model.selectedRow == 0)
}

@Test("只读分片按需加载，复核页摘要、跨页坐标、定位、搜索和损坏索引")
func pagedPlaylist() throws {
    let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString).resolvingSymlinksInPath()
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    func write(_ file: String, data: Data) throws -> String {
        try data.write(to: directory.appending(path: file))
        return Data(SHA256.hash(data: data)).base64EncodedString()
    }
    func makePage(_ number: Int) throws -> String {
        let names = (0..<200).map { offset in
            let index = number * 200 + offset
            return #"{"id":"kw_\#(index)","name":"曲目 \#(index)","singer":"歌手","source":"kw","meta":{"songId":"\#(index)"}}"#
        }
        return try write("page-\(number).json", data: Data("[\(names.joined(separator: ","))]".utf8))
    }
    let first = try makePage(0)
    var pages = Array(repeating: first, count: 250)
    pages[1] = try makePage(1)
    pages[249] = try makePage(249)
    let ids = (0..<50000).map { "kw_\($0)" }
    let keys = try write("ids.json", data: JSONEncoder().encode(ids))
    let text = (0..<50000).map { "曲目 \($0)\n歌手\n\0" }.joined()
    let fields = try write("search.utf8", data: Data(text.utf8))
    let manifest: [String: Any] = ["format": "lx-fixture-pages-1", "id": "list", "count": 50000,
                                   "ids": keys, "pages": pages, "fields": fields]
    let raw = try JSONSerialization.data(withJSONObject: manifest)
    let list = try FixturePlaylistAdapter.paged(raw, directory: directory)
    #expect(list.isPaged && list.totalCount == 50000)
    let open = try PlaylistResult(list, keyword: "", fixtureLoadMs: 0)
    #expect(open.adapter.originalCount == 50000)
    let page = try list.loadPage(listId: list.listId, expectedVersion: list.version, offset: 199)
    #expect(page.rows.first?.name == "曲目 199" && page.rows.last?.name == "曲目 398")
    let last = try #require(try list.anchor(at: 49999))
    let filtered = try list.filtering("曲目 49999")
    #expect(filtered.totalCount == 1)
    #expect(try filtered.anchor(at: 0) == last)
    let old = PlaybackAnchor(listId: last.listId, id: last.id, orderRevision: "old", coordinate: last.coordinate)
    #expect(try filtered.locate(old).status == .staleVersion)
    #expect(try filtered.locate(last).row == 0)
    #expect(try filtered.filtering("").locate(last).row == 49999)
    #expect(throws: ContractError.self) { try list.member(at: 400) }
    _ = try write("page-0.json", data: Data("[]".utf8))
    #expect(throws: ContractError.self) { try list.member(at: 0) }
    _ = try write("search.utf8", data: Data("伪造\0".utf8))
    #expect(throws: ContractError.self) { try list.filtering("曲目") }
    _ = try write("ids.json", data: Data("[]".utf8))
    #expect(throws: ContractError.self) { try list.locate(old) }
}

@Test("列表切换就地更新已有行和辅助文案，清空后不残留旧内容")
@MainActor
func refreshPlaylistRows() async throws {
    _ = NSApplication.shared
    let panel = PlaylistViewController(directory: FileManager.default.temporaryDirectory)
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 480),
                          styleMask: .borderless, backing: .buffered, defer: false)
    window.contentViewController = panel
    let table = panel.table
    func show(_ ids: [Int]) async throws {
        let list = try sample(ids)
        await panel.model.submit(.fiftyThousand) { try result(list) }.value
        panel.view.layoutSubtreeIfNeeded()
        table.layoutSubtreeIfNeeded()
        #expect(table.numberOfRows == ids.count)
    }
    try await show(Array(0..<40))
    let original = try #require(table.view(atColumn: 1, row: 0, makeIfNecessary: true) as? NSTextField)
    #expect(original.stringValue == "长曲目 0 Acoustic")
    for ids in [Array(40..<80), Array(1..<30), Array(20..<80)] {
        try await show(ids)
        let current = try #require(table.view(atColumn: 1, row: 0, makeIfNecessary: true) as? NSTextField)
        let title = "长曲目 \(ids[0]) Acoustic"
        #expect(current === original)
        #expect(current.stringValue == title)
        #expect(current.toolTip == title)
        #expect(current.accessibilityLabel() == "歌曲名，" + title)
        #expect((table.view(atColumn: 2, row: 0, makeIfNecessary: true) as? NSTextField)?.stringValue ==
                "歌手 Artist \(ids[0] % 3)")
    }
    try await show([])
    #expect(table.selectedRow == -1)
    try await show([7])
    #expect((table.view(atColumn: 1, row: 0, makeIfNecessary: true) as? NSTextField)?.stringValue == "长曲目 7 Acoustic")
}
