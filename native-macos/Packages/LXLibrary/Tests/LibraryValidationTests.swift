import Foundation
@testable import LXLibrary
import Testing

@Test("v1 至 v6 可以备份并独立识别，完整读取和严格备份拒绝旧库", arguments: Int64(1)...6)
func legacyVersions(version: Int64) throws {
    let fixture = try LibraryFixture()
    try fixture.seed(version: version)
    for strategy in strategies {
        let actual = try SQLiteSnapshotService().snapshot(from: fixture.source, to: fixture.destination, strategy: strategy)
        #expect(actual == version)
        #expect(try fixture.reader.version(at: fixture.destination) == version)
        #expect(throws: LibraryError.requiresV7(version)) { try fixture.reader.read(from: fixture.destination) }
        #expect(try fixture.failure(strategy: strategy, requireV7: true) == .requiresV7(version))
    }
}

@Test("合法但超出当前支持范围的版本单独报告", arguments: [Int64(8), 9_007_199_254_740_991])
func futureVersions(version: Int64) throws {
    let fixture = try LibraryFixture()
    try fixture.seed(version: version)
    #expect(try fixture.failure() == .unsupportedFutureVersion(version))
    #expect(throws: LibraryError.unsupportedFutureVersion(version)) { try fixture.reader.version(at: fixture.source) }
}

@Test("空值、非十进制文本、前导零和不安全整数均不能当作版本", arguments: [
    "NULL", "''", "'0'", "'-1'", "'01'", "'1.0'", "'+7'", "'七'", "'７'", "'7 '", "'7' || char(10)",
    "'7' || char(0)", "X'37'", "'9007199254740992'", "'9223372036854775808'",
])
func badVersion(value: String) throws {
    let fixture = try LibraryFixture()
    try fixture.seed("UPDATE db_info SET field_value = \(value);")
    guard case .invalidSchemaVersion = try fixture.failure() else {
        Issue.record("非法版本没有返回明确的版本错误")
        return
    }
}

@Test("版本记录缺失、重复或缺表时拒绝备份", arguments: [
    "DELETE FROM db_info;",
    "INSERT INTO db_info (field_name, field_value) VALUES ('version','7');",
    "DROP TABLE db_info;",
])
func missingVersion(sql: String) throws {
    let fixture = try LibraryFixture()
    try fixture.seed(sql)
    guard case .invalidSchemaVersion = try fixture.failure() else {
        Issue.record("错误的版本记录数量未被拒绝")
        return
    }
}

@Test("缺少任一核心表或索引都拒绝 v7 快照", arguments: SQLiteV7Schema.definitions.map(\.name))
func missingObject(name: String) throws {
    let fixture = try LibraryFixture()
    let kind = name.hasPrefix("idx_") || name.hasPrefix("index_") ? "INDEX" : "TABLE"
    try fixture.seed("DROP \(kind) \(name);")
    let error = try fixture.failure()
    if name == "db_info" {
        guard case .invalidSchemaVersion = error else { Issue.record("缺失版本表时应报告版本无效"); return }
    } else {
        #expect(error == .schemaMismatch(name))
        #expect(throws: LibraryError.schemaMismatch(name)) { try fixture.reader.read(from: fixture.source) }
    }
}

@Test("引号及字段顺序参与 DDL 比对", arguments: [
    #"CREATE INDEX idx_music_url_id ON "music_url" ("id");"#,
    #"CREATE INDEX "idx_music_url_id" ON "music_url" ("id","url");"#,
])
func changedIndex(ddl: String) throws {
    let fixture = try LibraryFixture()
    try fixture.seed("DROP INDEX idx_music_url_id; \(ddl)")
    #expect(try fixture.failure() == .schemaMismatch("idx_music_url_id"))
}

@Test("允许新客户端附加表和索引，忽略核心定义的空白及行注释")
func additionalObjects() throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        CREATE TABLE future_table (id TEXT);
        CREATE INDEX future_index ON future_table (id);
        DROP INDEX idx_music_url_id;
        CREATE INDEX "idx_music_url_id" ON "music_url" (
            -- 旧库附带的说明
            "id"  );
        """)
    try SQLiteSnapshotService().snapshot(from: fixture.source, to: fixture.destination)
    let result = try fixture.reader.read(from: fixture.destination)
    #expect(result.report.verifiedSchemaObjects.count == 19)
    #expect(result.report.rowCounts.count == 12)
}

@Test("损坏库不覆盖已有目标", arguments: strategies)
func corruptFile(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    try Data(repeating: 0x8f, count: 4096).write(to: fixture.source)
    guard case .sqlite = try fixture.failure(strategy: strategy) else {
        Issue.record("损坏的输入没有触发数据库错误")
        return
    }
}

@Test("表与索引不一致时，即使压缩可以重建索引也必须拒绝快照", arguments: strategies)
func corruptIndex(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    try fixture.seed("INSERT INTO music_url VALUES ('unique-index-entry','地址');")
    var bytes = try Data(contentsOf: fixture.source)
    let key = Data("unique-index-entry".utf8)
    let first = try #require(bytes.range(of: key))
    // 仅改表或索引其中一份键值，不破坏页面布局，专门验证完整性检查。
    bytes[first.lowerBound] ^= 1
    try #require(bytes.range(of: key) != nil)
    try bytes.write(to: fixture.source)
    let error = try fixture.failure(strategy: strategy)
    #expect(error == .integrityCheckFailed("integrity_check"))
}

@Test("拒绝非法 Base64、非规范填充位和非法 UTF-8，即使后面有有效歌词", arguments: [
    "非法编码", "Zh==", "YWJj\n", "/w==",
])
func invalidLyric(text: String) throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO lyric VALUES ('曲','raw','lyric','\(text)');
        INSERT INTO lyric VALUES ('曲','raw','lyric','YWJj');
        """)
    let before = try fixture.digests(in: fixture.inputDirectory)
    let encoding = text == "/w==" ? "UTF-8" : "Base64"
    #expect(throws: LibraryError.invalidLyric(rowid: 1, encoding: encoding)) { try fixture.reader.read(from: fixture.source) }
    #expect(try fixture.digests(in: fixture.inputDirectory) == before)
}

@Test("所有 JSON 列均拒绝非法内容", arguments: [
    ("my_list_source_sync.state", "INSERT INTO my_list_source_sync VALUES ('单','kw','7','');"),
    ("my_list_music_info.meta", "INSERT INTO my_list_music_info VALUES ('曲','单','名','人','xm',NULL,'{');"),
    ("my_list_music_info.meta", "INSERT INTO my_list_music_info VALUES ('曲','单','名','人','xm',NULL,'\u{FEFF}{}');"),
    ("my_list_music_info.meta", "INSERT INTO my_list_music_info VALUES ('曲','单','名','人','xm',NULL,CAST(X'7B226B223A22FF227D' AS TEXT));"),
    ("music_info_other_source.meta", "INSERT INTO music_info_other_source VALUES ('曲','换','wy','名','人','[',0);"),
    ("download_list.musicInfo", "INSERT INTO download_list VALUES ('下',0,'','',0,0,NULL,'','','','','无效',0);"),
    ("recent_play.musicInfo", "INSERT INTO recent_play VALUES (1,'曲',1,'{',NULL);"),
])
func invalidJSON(field: String, sql: String) throws {
    let fixture = try LibraryFixture()
    try fixture.seed(sql)
    #expect(throws: LibraryError.invalidValue(field)) { try fixture.reader.read(from: fixture.source) }
}

@Test("可空整数列的错误类型不能静默转换成零")
func invalidInteger() throws {
    let fixture = try LibraryFixture()
    try fixture.seed("INSERT INTO my_list VALUES ('单','名',NULL,NULL,0,'');")
    #expect(throws: LibraryError.invalidValue("locationUpdateTime")) { try fixture.reader.read(from: fixture.source) }
}
