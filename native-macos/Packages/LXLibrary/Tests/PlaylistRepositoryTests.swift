import Foundation
import LXDomain
@testable import LXLibrary
import SQLite3
import Testing

@Test("首尾增补、字段更新、删除与局部移动按实际变化写入，空批同样检查版本")
func libraryTrackEdits() async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let list = "default"
    let original = try await store.playlistVersion(listId: list)
    let directory = await store.directoryRevision
    try await store.addTracks(to: list, tracks: libraryTracks(["甲", "乙", "丙", "甲"]))
    let initial = try await store.loadPage(listId: list, limit: 2)
    let position = try await store.locateTrack(listId: list, trackId: "乙")
    let anchor = try #require(position?.anchor)
    let firstCursor = try #require(initial.cursor)
    #expect(initial.memberIDs == ["甲", "乙"])
    #expect(position?.rowIndex == 1)
    #expect(anchor.coordinate == firstCursor.coordinate)
    #expect(anchor.orderRevision == initial.version)
    await #expect(throws: LibraryError.staleVersion) {
        try await store.moveTracks(in: list, ids: [], to: 0, expectedVersion: original)
    }
    await #expect(throws: LibraryError.staleVersion) {
        try await store.removeTracks(from: list, ids: ["无"], expectedVersion: original)
    }
    await #expect(throws: LibraryError.staleVersion) {
        try await store.updateTracks(in: list, tracks: [], expectedVersion: original)
    }
    await #expect(throws: LibraryError.staleVersion) {
        try await store.addTracks(to: list, tracks: [], expectedVersion: original)
    }
    await #expect(throws: LibraryError.staleVersion) {
        try await store.deduplicate(in: list, expectedVersion: original)
    }
    try await store.installWriteCounters()
    try await store.addTracks(to: list, tracks: libraryTracks(["丁", "戊", "丙", "丁"]), location: .top)
    try await store.addTracks(to: list, tracks: libraryTracks(["乙", "己"]), location: .bottom)
    let extended = try await store.loadPage(listId: list)
    #expect(extended.memberIDs == ["丁", "戊", "甲", "乙", "丙", "己"])
    #expect(extended.rows.compactMap { $0.coordinate?.order } == [-1024, 0, 1024, 2048, 3072, 4096])
    #expect(try await store.readWriteCounts() == [3, 3, 0])
    let valid = try await store.validateAnchor(anchor)
    #expect(valid.status == .valid)
    #expect(valid.position?.rowIndex == 3)
    await #expect(throws: LibraryError.staleVersion) {
        try await store.loadPage(listId: list, offset: 2, cursor: firstCursor)
    }
    await #expect(throws: LibraryError.staleVersion) {
        try await store.locateTrack(listId: list, trackId: "甲", expectedVersion: initial.version)
    }
    await #expect(throws: LibraryError.staleVersion) {
        try await store.loadPage(listId: list, expectedVersion: original)
    }
    try await store.updateTracks(in: list, tracks: [libraryTrack("乙", name: "新名称"), libraryTrack("无")])
    #expect(await store.hasVerifiedOrder(list))
    let updated = try await store.loadPage(listId: list)
    #expect(updated.rows[3].name == "新名称")
    #expect(updated.rows[3].coordinate == anchor.coordinate)
    #expect(updated.version != extended.version)
    #expect(try await store.readWriteCounts() == [4, 3, 0])
    try await store.removeTracks(from: list, ids: ["丁", "缺失", "丁"])
    #expect(try await store.validateAnchor(anchor).status == .valid)
    let before = try await store.playlistVersion(listId: list)
    try await store.resetWriteCounts()
    try await store.removeTracks(from: list, ids: ["无"])
    try await store.moveTracks(in: list, ids: ["甲", "无", "乙", "乙"], to: 1)
    try await store.deduplicate(in: list)
    try await store.updateTracks(in: list, tracks: [libraryTrack("乙", name: "新名称")])
    #expect(try await store.playlistVersion(listId: list) == before)
    #expect(try await store.readWriteCounts() == [0, 0, 0])
    try await store.moveTracks(in: list, ids: ["己", "无", "甲", "己"], to: -1, expectedVersion: before)
    #expect(try await store.readWriteCounts() == [0, 2, 0])
    #expect(try await store.loadPage(listId: list).memberIDs == ["戊", "乙", "己", "甲", "丙"])
    let stale = try await store.validateAnchor(anchor)
    #expect(stale.status == .staleVersion)
    #expect(stale.position?.rowIndex == 1)
    let newAnchor = try #require(stale.position?.anchor)
    try await store.removeTracks(from: list, ids: ["乙"])
    let removed = try await store.validateAnchor(newAnchor)
    #expect(removed.status == .anchorMissing)
    #expect(removed.position == nil)
    #expect(await store.directoryRevision == directory)
    try await store.close()
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.report.orphanOrderCount == 0)
    #expect(snapshot.report.missingOrderCount == 0)
    #expect(snapshot.report.rowCounts["my_list_music_info"] == 4)
}

@Test("旧单重复关联、孤立行、缺行与无效位置按首次出现顺序只读展示并显式修复")
func libraryRepairOrder() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES
            ('甲','love','甲','','kw',NULL,'{"songId":1}'), ('乙','love','乙','','kw',NULL,'{"songId":2}'),
            ('丙','love','丙','','kw',NULL,'{"songId":3}'), ('丁','love','丁','','kw',NULL,'{"songId":4}'),
            ('戊','love','戊','','kw',NULL,'{"songId":5}');
        INSERT INTO my_list_music_info_order VALUES
            ('love','甲',1024), ('love','丙',3072), ('love','丙',0), ('love','孤立',1), ('love','戊','无效');
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.installWriteCounters()
    let ids = ["乙", "丁", "丙", "甲", "戊"]
    let first = try await store.loadPage(listId: "love", limit: 1)
    #expect(first.rows.first?.coordinate == nil)
    #expect(first.cursor == nil)
    #expect(try await store.loadPage(listId: "love").memberIDs == ids)
    #expect(try await store.locateTrack(listId: "love", trackId: "丁")?.rowIndex == 1)
    #expect(try await store.locateTrack(listId: "love", trackId: "孤立") == nil)
    try await store.addTracks(to: "love", tracks: libraryTracks(ids))
    #expect(try await store.readWriteCounts() == [0, 0, 0])
    #expect(try await store.deduplicate(in: "love", expectedVersion: first.version))
    let repaired = try await store.loadPage(listId: "love")
    #expect(repaired.memberIDs == ids)
    #expect(repaired.rows.compactMap { $0.coordinate?.order } == [1024, 2048, 3072, 4096, 5120])
    #expect(try await store.readWriteCounts() == [0, 10, 0])
    #expect(try await !store.deduplicate(in: "love"))
    #expect(try await store.playlistVersion(listId: "love") == repaired.version)
    try await store.close()
    let report = try fixture.readStoreSnapshot().report
    #expect(report.orphanOrderCount + report.duplicateOrderCount + report.missingOrderCount == 0)
}

@Test("旧单缺行时只为实际置顶的新成员预留空间，修复一次且全单从 1024 开始")
func libraryRepairAndPrepend() async throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES
            ('甲','love','甲','','kw',NULL,'{"songId":1}'), ('乙','love','乙','','kw',NULL,'{"songId":2}');
        INSERT INTO my_list_music_info_order VALUES ('love','甲',1);
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.installWriteCounters()
    try await store.addTracks(to: "love", tracks: libraryTracks(["丙", "甲", "丙", "丁"]), location: .top)
    let page = try await store.loadPage(listId: "love")
    #expect(page.memberIDs == ["丙", "丁", "乙", "甲"])
    #expect(page.rows.compactMap { $0.coordinate?.order } == [1024, 2048, 3072, 4096])
    #expect(try await store.readWriteCounts() == [2, 5, 0])
    try await store.close()
    #expect(try fixture.readStoreSnapshot().orders.map(\.order) == [1024, 2048, 3072, 4096])
}

@Test("首尾超界和整组选区重排均从 1024 归中", arguments: [LibraryTrackLocation.top, .bottom])
func libraryRecenter(location: LibraryTrackLocation) async throws {
    let fixture = try LibraryFixture()
    let bound = (location == .top ? -1 : 1) * (SparseOrderPlanner.orderLimit - 1024)
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES ('旧','love','旧','','kw',NULL,'{"songId":1}');
        INSERT INTO my_list_music_info_order VALUES ('love','旧',\(bound));
        """)
    let store = try LibraryDatabaseStore(at: fixture.source)
    let before = try await store.orderRevision(listId: "love")
    try await store.addTracks(to: "love", tracks: libraryTracks(["甲", "乙"]), location: location)
    let page = try await store.loadPage(listId: "love")
    #expect(page.memberIDs == (location == .top ? ["甲", "乙", "旧"] : ["旧", "甲", "乙"]))
    #expect(page.rows.compactMap { $0.coordinate?.order } == [1024, 2048, 3072])
    #expect(try await store.orderRevision(listId: "love") != before)
    let reverse = Array(page.memberIDs.reversed())
    try await store.moveTracks(in: "love", ids: reverse, to: 0)
    let reordered = try await store.loadPage(listId: "love")
    #expect(reordered.memberIDs == reverse)
    #expect(reordered.rows.compactMap { $0.coordinate?.order } == [1024, 2048, 3072])
    try await store.close()
    withExtendedLifetime(fixture) {}
}

private enum BatchEdit: CaseIterable, Sendable {
    case move, remove, update, deduplicate

    // 仅在同一批次已实际修改过前面的行时触发。
    var trigger: String {
        switch self {
        case .move:
            """
            BEFORE UPDATE ON main.my_list_music_info_order WHEN NEW.musicInfoId = '丁' AND EXISTS
                (SELECT 1 FROM my_list_music_info_order WHERE musicInfoId = '丙' AND "order" = -1024)
            """
        case .remove:
            """
            BEFORE DELETE ON main.my_list_music_info_order WHEN OLD.musicInfoId = '乙' AND NOT EXISTS
                (SELECT 1 FROM my_list_music_info_order WHERE musicInfoId = '甲')
            """
        case .update:
            """
            BEFORE UPDATE ON main.my_list_music_info WHEN NEW.id = '乙' AND EXISTS
                (SELECT 1 FROM my_list_music_info WHERE id = '甲' AND name = '改甲')
            """
        case .deduplicate:
            """
            BEFORE INSERT ON main.my_list_music_info_order WHEN NEW.musicInfoId = '乙' AND
                (SELECT count(*) FROM my_list_music_info_order) = 1
            """
        }
    }
}

@Test("批量操作中途报错或静默跳过均原子回滚，原始行与冷读版本对应", arguments: BatchEdit.allCases, [false, true])
private func libraryBatchRollback(edit: BatchEdit, ignore: Bool) async throws {
    let fixture = try LibraryFixture()
    let duplicate = edit == .deduplicate ? "INSERT INTO my_list_music_info_order VALUES ('love','乙',9999);" : ""
    try fixture.seed("""
        INSERT INTO my_list_music_info VALUES
            ('甲','love','甲','','kw',NULL,'{"songId":1}'), ('乙','love','乙','','kw',NULL,'{"songId":2}'),
            ('丙','love','丙','','kw',NULL,'{"songId":3}'), ('丁','love','丁','','kw',NULL,'{"songId":4}');
        INSERT INTO my_list_music_info_order VALUES
            ('love','甲',1024), ('love','乙',2048), ('love','丙',3072), ('love','丁',4096);
        \(duplicate)
        """)
    let original = try fixture.readStoreSnapshot()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let before = try await store.loadPage(listId: "love")
    let library = await store.libraryRevision
    let directory = await store.directoryRevision
    let order = try await store.orderRevision(listId: "love")
    let failure = ignore ? "RAISE(IGNORE)" : "RAISE(ABORT, '批量写入中断')"
    try await store.executeTestSQL("CREATE TEMP TRIGGER interrupt \(edit.trigger) BEGIN SELECT \(failure); END")
    let expected: LibraryError = ignore ? .unexpectedRowCount(expected: 1, actual: 0) : .sqlite("写入曲库", SQLITE_CONSTRAINT)
    await #expect(throws: expected) {
        switch edit {
        case .move:
            try await store.moveTracks(in: "love", ids: ["丙", "丁"], to: 0, expectedVersion: before.version)
        case .remove:
            try await store.removeTracks(from: "love", ids: ["甲", "乙"], expectedVersion: before.version)
        case .update:
            let items = try [libraryTrack("甲", name: "改甲"), libraryTrack("乙", name: "改乙")]
            try await store.updateTracks(in: "love", tracks: items, expectedVersion: before.version)
        case .deduplicate:
            try await store.deduplicate(in: "love", expectedVersion: before.version)
        }
    }
    #expect(await store.libraryRevision == library)
    #expect(await store.directoryRevision == directory)
    #expect(try await store.orderRevision(listId: "love") == order)
    #expect(try await store.loadPage(listId: "love", expectedVersion: before.version) == before)
    try await store.close()
    let after = try fixture.readStoreSnapshot()
    #expect(after.orders.map(\.rowid) == original.orders.map(\.rowid))
    #expect(after.orders.map(\.order) == original.orders.map(\.order))
    #expect(after.orders.map(\.musicInfoId) == original.orders.map(\.musicInfoId))
    #expect(after.musicInfo.map(\.meta) == original.musicInfo.map(\.meta))
    let cold = try LibraryDatabaseStore(at: fixture.source)
    let page = try await cold.loadPage(listId: "love")
    #expect(page.version != before.version)
    #expect(page.rows == before.rows)
    try await cold.close()
    withExtendedLifetime(fixture) {}
}

@Test("新增歌曲或排序时静默跳过任一行都不能留下半条关联", arguments: ["my_list_music_info", "my_list_music_info_order"])
func libraryIgnoredInsertion(table: String) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    let before = try await store.playlistVersion(listId: "love")
    try await store.executeTestSQL("""
        CREATE TEMP TRIGGER ignore_second BEFORE INSERT ON main.\(table)
        WHEN (SELECT count(*) FROM \(table)) = 1 BEGIN SELECT RAISE(IGNORE); END
        """)
    await #expect(throws: LibraryError.unexpectedRowCount(expected: 1, actual: 0)) {
        try await store.addTracks(to: "love", tracks: libraryTracks(["甲", "乙"]))
    }
    #expect(try await store.playlistVersion(listId: "love") == before)
    try await store.close()
    let snapshot = try fixture.readStoreSnapshot()
    #expect(snapshot.musicInfo.isEmpty)
    #expect(snapshot.orders.isEmpty)
}

@Test("排序写入中止与延迟约束导致的提交失败都回滚，下一笔写入可沿用旧版本", arguments: [false, true])
func libraryWriteRollback(onCommit: Bool) async throws {
    let fixture = try LibraryFixture()
    let store = try LibraryDatabaseStore(at: fixture.source)
    try await store.addTracks(to: "love", tracks: libraryTracks(["甲", "乙"]))
    let page = try await store.loadPage(listId: "love", limit: 1)
    let library = await store.libraryRevision
    let order = try await store.orderRevision(listId: "love")
    let abort = """
        CREATE TEMP TRIGGER interrupt BEFORE INSERT ON main.my_list_music_info_order
        WHEN NEW.musicInfoId = '中断' BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END;
        """
    let deferred = """
        PRAGMA foreign_keys = ON;
        CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
        CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TEMP TRIGGER interrupt AFTER INSERT ON main.my_list_music_info_order
        WHEN NEW.musicInfoId = '中断' BEGIN INSERT INTO child VALUES (1); END;
        """
    try await store.executeTestSQL(onCommit ? deferred : abort)
    let expected = LibraryError.sqlite(onCommit ? "执行数据库语句" : "写入曲库", SQLITE_CONSTRAINT)
    await #expect(throws: expected) {
        try await store.addTracks(to: "love", tracks: libraryTracks(["丙", "中断"]), location: .top)
    }
    #expect(await store.libraryRevision == library)
    #expect(try await store.orderRevision(listId: "love") == order)
    #expect(try await store.loadPage(listId: "love", limit: 1) == page)
    #expect(try await store.loadPage(listId: "love", offset: 1, cursor: page.cursor).memberIDs == ["乙"])
    #expect(try await store.testInteger("SELECT count(*) FROM my_list_music_info") == 2)
    #expect(try await store.testInteger("SELECT count(*) FROM my_list_music_info_order") == 2)
    try await store.addTracks(to: "love", tracks: libraryTracks(["丙"]), expectedVersion: page.version)
    #expect(try await store.loadPage(listId: "love").memberIDs == ["甲", "乙", "丙"])
    try await store.close()
    withExtendedLifetime(fixture) {}
}
