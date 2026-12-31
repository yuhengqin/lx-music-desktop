import AppKit
import LXDomain
@testable import LXInterface
import LXLibrary
import SQLite3
import Testing

@Suite("D02 真实曲库驱动 C02 列表")
@MainActor
struct SQLitePlaylistViewTests {
    private func withLibrary(_ body: (LibraryDatabaseStore, URL) async throws -> Void) async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString).resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try LibraryDatabaseStore(at: root.appending(path: "v7.db"))
        for (list, count) in [(FixtureList.empty, 0), (.thousand, 411), (.releaseB, 2)] {
            try await store.createPlaylist(id: list.sqliteID, name: list.title)
            let tracks = try (0..<count).map { index in
                LibraryTrackInput(id: "wy_\(index)", name: "\(list.title) · \(index)", singer: "歌手 \(index % 2)",
                                  source: "wy", meta: try LegacyJSON(Data("""
                {"songId":\(index),"albumName":"Cafe\u{301} \(index)"}
                """.utf8)))
            }
            try await store.addTracks(to: list.sqliteID, tracks: tracks, location: .bottom)
        }
        try await body(store, root)
        try await store.close()
    }

    @Test("没有 JSON 也可驱动真实表格，异步补页不复用旧标题，不跳回顶部，选中未到达的行")
    func tablePages() async throws {
        try await withLibrary { store, root in
            _ = NSApplication.shared
            let panel = PlaylistViewController(directory: root, store: store)
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 480),
                                  styleMask: .borderless, backing: .buffered, defer: false)
            window.contentViewController = panel
            let table = panel.table, model = panel.model
            panel.picker.selectItem(at: FixtureList.thousand.rawValue)
            await panel.request().value
            #expect(model.result?.adapterKind == SQLitePlaylistAdapter.kind)
            #expect(model.pages.map(\.offset) == [0] && model.pages.first?.rows.count == 100)
            #expect(table.numberOfRows == 411)
            panel.view.layoutSubtreeIfNeeded()
            for index in [99, 100, 199, 200, 410, 0] {
                table.scrollRowToVisible(index)
                table.layoutSubtreeIfNeeded()
                let title = try #require(table.view(atColumn: 1, row: index, makeIfNecessary: true) as? NSTextField)
                let expected = "\(FixtureList.thousand.title) · \(index)"
                #expect(title.stringValue.isEmpty || title.stringValue == expected)
                table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
                let row = try #require(try await model.readyRow(at: index))
                #expect(row.coordinate?.order == Int64(index + 1) * 1024)
                #expect(title.stringValue == expected && title.toolTip == expected)
                #expect(title.accessibilityLabel() == "歌曲名，" + expected)
                #expect(table.rows(in: table.visibleRect).contains(index))
                #expect(model.selection?.id.value == "wy_\(index)")
                #expect(model.pages.count <= 2)
            }
            #expect(model.failure == nil && model.maxResidentRows == 200)
        }
    }

    @Test("从空表打开及清除零命中筛选后显示真实首行，连续换词复用行并恢复选择")
    func emptyToVisibleRows() async throws {
        try await withLibrary { store, root in
            _ = NSApplication.shared
            let panel = PlaylistViewController(directory: root, store: store)
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 480),
                                  styleMask: .borderless, backing: .buffered, defer: false)
            window.contentViewController = panel
            let table = panel.table
            @MainActor func show(_ list: FixtureList, _ word: String = "") async throws -> NSTextField? {
                panel.picker.selectItem(at: list.rawValue)
                panel.search.stringValue = word
                await panel.request().value
                panel.view.layoutSubtreeIfNeeded()
                table.layoutSubtreeIfNeeded()
                #expect(panel.model.failure == nil && panel.displayError == nil)
                guard table.numberOfRows > 0 else { return nil }
                let field = try #require(table.view(atColumn: 1, row: 0, makeIfNecessary: true) as? NSTextField)
                #expect(!field.visibleRect.isEmpty)
                let first = try #require(try panel.model.row(at: 0))
                #expect(field.stringValue == first.name)
                return field
            }
            #expect(try await show(.empty) == nil)
            let initial = try #require(try await show(.thousand))
            #expect(table.numberOfRows == 411 && panel.model.pages.count == 1)
            table.selectRowIndexes(IndexSet(integer: 3), byExtendingSelection: false)
            let filtered = try #require(try await show(.thousand, "歌手 1"))
            #expect(filtered === initial && filtered.stringValue == "\(FixtureList.thousand.title) · 1")
            #expect(table.selectedRow == 1)
            #expect(try await show(.thousand, "无匹配") == nil)
            #expect(table.numberOfRows == 0 && table.selectedRow == -1)
            let restored = try #require(try await show(.thousand))
            #expect(restored.stringValue == "\(FixtureList.thousand.title) · 0")
            #expect(table.numberOfRows == 411 && table.selectedRow == 3)
            #expect(panel.model.selection?.id.value == "wy_3")
        }
    }

    @Test("查询沿用数据库坐标，筛除、恢复及跨单按成员重定位，旧页不能覆盖新一代")
    func searchAndSwitch() async throws {
        try await withLibrary { store, root in
            let model = PlaylistViewModel(store: store)
            func open(_ list: FixtureList = .thousand, _ keyword: String = "") async {
                await model.request(list, from: root, keyword: keyword).value
            }
            await open()
            model.select(1)
            let original = try #require(model.selection)
            await open(.thousand, " CAFÉ 410 ")
            #expect(model.result?.totalCount == 1 && model.result?.originalCount == 411)
            #expect(try model.row(at: 0)?.trackID?.value == "wy_410")
            #expect(model.selection == original && model.selectedRow == nil)
            await open(.thousand, "歌手 1")
            #expect(model.result?.totalCount == 205 && model.selectedRow == 0)
            #expect(try await model.readyRow(at: 100)?.trackID?.value == "wy_201")
            #expect(try await model.readyRow(at: 204)?.coordinate?.order == 410 * 1024)
            #expect(try await model.readyRow(at: 205) == nil)
            await open()
            #expect(model.selection == original && model.selectedRow == 1)
            _ = try model.row(at: 351)
            let old = model.request(.thousand, from: root, keyword: "歌手 0")
            await open(.releaseB)
            await old.value
            #expect(model.cancelled == 1 && model.selectionStatus == .needsRelocation)
            #expect(model.selectedRow == 1 && model.selection?.listId.value == FixtureList.releaseB.sqliteID)
            #expect(model.pages.count == 1 && model.pages.first?.totalCount == 2)
            #expect(try model.row(at: 1)?.name == "\(FixtureList.releaseB.title) · 1")
            await open(.empty)
            #expect(model.selectionStatus == .anchorMissing && model.selection == nil && model.selectedRow == nil)
        }
    }

    @Test("写后旧续页拒读，重查时丢弃旧索引并按真实排序重新定位")
    func staleAndReload() async throws {
        try await withLibrary { store, root in
            let model = PlaylistViewModel(store: store)
            let list = FixtureList.thousand
            await model.request(list, from: root, keyword: "歌手").value
            model.select(3)
            let moved = try LibraryTrackInput(id: "new", name: "新增", singer: "歌手", source: "wy",
                                              meta: LegacyJSON(Data(#"{"songId":"x"}"#.utf8)))
            try await store.addTracks(to: list.sqliteID, tracks: [moved], location: .top)
            await #expect(throws: PageError.staleVersion) { try await model.readyRow(at: 300) }
            #expect(model.pages.map(\.offset) == [0])
            await model.request(list, from: root, keyword: "歌手").value
            #expect(model.failure == nil && model.result?.totalCount == 412)
            #expect(model.selectedRow == 4 && model.selection?.id.value == "wy_3")
            #expect(try model.row(at: 0)?.trackID?.value == "new")
            await model.request(list, from: root, keyword: "").value
            try await store.removeTracks(from: list.sqliteID, ids: ["wy_3"])
            await #expect(throws: PageError.staleVersion) { try await model.readyRow(at: 100) }
            await model.request(list, from: root, keyword: "").value
            #expect(model.selectionStatus == .anchorMissing && model.selectedRow == nil)
        }
    }

    @Test("未补页时立即选中再换词，或连续跳到别页，不能丢失已选歌曲")
    func pendingSelection() async throws {
        try await withLibrary { store, root in
            let model = PlaylistViewModel(store: store)
            await model.request(.thousand, from: root, keyword: "").value
            model.select(309)
            await model.request(.thousand, from: root, keyword: "歌手 1").value
            #expect(model.selection?.id.value == "wy_309" && model.selectedRow == 154)
            await model.request(.thousand, from: root, keyword: "").value
            model.select(406)
            _ = try model.row(at: 123)
            _ = try model.row(at: 223)
            _ = try await model.readyRow(at: 223)
            await model.request(.thousand, from: root, keyword: "歌手 0").value
            #expect(model.selection?.id.value == "wy_406" && model.selectedRow == 203)
            model.select(150)
            model.select(0)
            await model.request(.thousand, from: root, keyword: "").value
            #expect(model.selection?.id.value == "wy_0" && model.selectedRow == 0)
        }
    }

    @Test("坏元数据只影响实际读取的页，异常排序的兼容行不能生成虚假播放锚点")
    func legacyPages() async throws {
        try await withLibrary { store, root in
            var connection: OpaquePointer?
            try #require(sqlite3_open(root.appending(path: "v7.db").path, &connection) == SQLITE_OK)
            defer { sqlite3_close(connection) }
            let id = FixtureList.thousand.sqliteID
            try #require(sqlite3_exec(connection, """
                DELETE FROM my_list_music_info_order WHERE listId='\(id)' AND musicInfoId='wy_403';
                UPDATE my_list_music_info SET meta='{' WHERE listId='\(id)' AND id='wy_402';
                """, nil, nil, nil) == SQLITE_OK)
            let model = PlaylistViewModel(store: store)
            await model.request(.thousand, from: root, keyword: "").value
            #expect(model.failure == nil)
            #expect(try model.row(at: 0)?.trackID?.value == "wy_403")
            #expect(try model.row(at: 1)?.trackID?.value == "wy_0")
            model.select(1)
            #expect(model.selection == nil && model.selectionStatus == .needsRelocation)
            await #expect(throws: LibraryError.self) { try await model.readyRow(at: 400) }
            #expect(model.pages.count == 1 && model.pages.first?.offset == 0)
            await model.request(.thousand, from: root, keyword: "歌手").value
            #expect(model.failure == nil && model.result?.skippedCount == 1 && model.result?.totalCount == 410)
            #expect(try await model.readyRow(at: 409)?.trackID?.value == "wy_410")
            await model.request(.thousand, from: root, keyword: "歌手 0").value
            #expect(model.result?.skippedCount == 1 && model.result?.totalCount == 205)
            try #require(sqlite3_exec(connection, """
                UPDATE my_list_music_info SET meta='{"songId":402}' WHERE listId='\(id)' AND id='wy_402';
                """, nil, nil, nil) == SQLITE_OK)
            await model.request(.thousand, from: root, keyword: "歌手 0").value
            #expect(model.result?.skippedCount == 0 && model.result?.totalCount == 206)
        }
    }

    @Test("无效 v7 样本必须报错，保留输入并清理已创建的临时库")
    func invalidSeed() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString).resolvingSymlinksInPath()
        let directory = root.appending(path: "library")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = directory.appending(path: "c02.db")
        let invalid = Data("不是数据库".utf8)
        try invalid.write(to: file)
        await #expect(throws: LibraryError.self) { try await SQLitePlaylistSample.open(from: root, workspace: root) }
        #expect(try Data(contentsOf: file) == invalid)
        try FileManager.default.removeItem(at: file)
        try Data(#"{"list":[]}"#.utf8).write(to: directory.appending(path: "0.json"))
        await #expect(throws: ContractError.self) { try await SQLitePlaylistSample.open(from: root, workspace: root) }
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.path) == ["library"])
    }

    @Test("探针读写本轮 SQLite 副本，退出只清理本轮目录且原库逐字节不变")
    func isolatedSeed() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString).resolvingSymlinksInPath()
        let directory = root.appending(path: "library")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = directory.appending(path: "c02.db")
        let seed = try LibraryDatabaseStore(at: file)
        let list = FixtureList.fiftyThousand
        try await seed.createPlaylist(id: list.sqliteID, name: "独立输入")
        let member = try LibraryTrackInput(id: "wy_660", name: "只在库里的标题", singer: "甲", source: "wy",
                                           meta: LegacyJSON(Data(#"{"songId":660,"albumName":"同单发行"}"#.utf8)))
        try await seed.addTracks(to: list.sqliteID, tracks: [member], location: .bottom)
        try await seed.close()
        let before = try Data(contentsOf: file)
        let sample = try await SQLitePlaylistSample.open(from: root, workspace: root)
        let model = PlaylistViewModel(store: sample.store)
        await model.request(list, from: root, keyword: "同单发行").value
        #expect(try model.row(at: 0)?.name == "只在库里的标题")
        try await sample.store.removeTracks(from: list.sqliteID, ids: ["wy_660"])
        await model.request(list, from: root, keyword: "同单发行").value
        #expect(model.result?.totalCount == 0)
        try await sample.close()
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.path) == ["library"])
        _ = NSApplication.shared
        let controller = MainWindowController()
        let startup = try controller.beginPlaylist(directory: root, workspace: root)
        try await controller.finishPlaylist()
        #expect(startup.isCancelled)
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.path) == ["library"])
        _ = try await controller.beginPlaylist(directory: root, workspace: root).value
        try await controller.finishPlaylist()
        try await controller.finishPlaylist()
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.path) == ["library"])
        #expect(try Data(contentsOf: file) == before)
        let cold = try LibraryDatabaseStore(at: file)
        #expect(try await cold.totalCount(listId: list.sqliteID) == 1)
        try await cold.close()
    }
}
