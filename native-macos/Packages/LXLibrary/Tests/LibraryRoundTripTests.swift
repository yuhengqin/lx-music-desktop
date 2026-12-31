import CryptoKit
import Foundation
import LXDomain
@testable import LXLibrary
import Testing

@Test("与旧版 tables.ts 的 19 个定义逐字符对齐")
func checkLegacyDefinitions() {
    // 固定从旧版 tables.ts 提取、按 verifyDB.ts 归一化并按声明顺序换行连接的摘要。
    let ddl = SQLiteV7Schema.definitions.map {
        $0.sql.replacingOccurrences(of: #"\n|\s|;|--.+"#, with: "", options: .regularExpression)
    }.joined(separator: "\n")
    let digest = SHA256.hash(data: Data(ddl.utf8)).map { String(format: "%02x", $0) }.joined()
    #expect(digest == "23f18885f1b7594b946fc6591056a716b1d2320c8e94aac31cb415e1b4f59565")
}

@Test("空 v7 库可替换已有目标，读取后不增加侧车", arguments: strategies)
func emptySnapshot(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    try fixture.seed()
    try Data("旧目标".utf8).write(to: fixture.destination)
    let before = try fixture.digests(in: fixture.inputDirectory)
    let version = try SQLiteSnapshotService().snapshot(
        from: fixture.source, to: fixture.destination, strategy: strategy, requireV7: true
    )
    #expect(version == 7)
    #expect(try fixture.reader.version(at: fixture.destination) == 7)
    let result = try fixture.reader.read(from: fixture.destination)
    #expect(result.report.version == 7)
    #expect(result.report.verifiedSchemaObjects.count == 19)
    #expect(result.report.rowCounts.count == 12)
    #expect(result.report.rowCounts["db_info"] == 1)
    #expect(result.report.rowCounts.values.reduce(0, +) == 1)
    #expect(result.report.orphanOrderCount == 0)
    #expect(result.report.missingOrderCount == 0)
    #expect(result.report.duplicateOrderCount == 0)
    #expect(result.report.duplicateLyricCount == 0)
    #expect(result.report.pendingDownloadCount == 0)
    #expect(result.report.lyricDiagnostics.isEmpty)
    #expect(result.playerLyric(for: "无").lyric.isEmpty)
    #expect(try fixture.digests(in: fixture.inputDirectory) == before)
    #expect(try fixture.names(in: fixture.root) == [fixture.inputDirectory.lastPathComponent, fixture.destination.lastPathComponent].sorted())
}

@Test("两种快照都保留歌词键和正文开头的 U+FEFF", arguments: strategies)
func snapshotLeadingScalar(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    let id = "\u{FEFF}曲目", text = "\u{FEFF}记录一"
    try fixture.seed("""
        INSERT INTO lyric VALUES ('\(id)','raw','lyric','\(Data(text.utf8).base64EncodedString())');
        """)
    try SQLiteSnapshotService().snapshot(from: fixture.source, to: fixture.destination, strategy: strategy)
    let snapshot = try fixture.reader.read(from: fixture.destination)
    let row = try #require(snapshot.lyrics.first)
    #expect(row.id.utf8.elementsEqual(id.utf8))
    #expect(row.text.utf8.elementsEqual(text.utf8))
    #expect(snapshot.playerLyric(for: id).lyric.utf8.elementsEqual(text.utf8))
}

@Test("下载待核对摘要优先嵌套有效路径，显式空值或空串仍核对旧顶层路径", arguments: strategies)
func pendingDownloadFallback(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    try fixture.seed("""
        INSERT INTO download_list VALUES
        ('a',0,'暂停','待恢复',0,0,NULL,'flac','flac','一','目标一','{"__lxDownload":{"tempPath":null},"tempPath":"旧一"}',0),
        ('b',0,'暂停','待恢复',0,0,NULL,'flac','flac','二','目标二','{"__lxDownload":{"tempPath":""},"tempPath":"旧二"}',1),
        ('c',0,'暂停','待恢复',0,0,NULL,'flac','flac','三','目标三','{"__lxDownload":{"tempPath":"新三"},"tempPath":"旧三"}',2),
        ('d',1,'完成','已下载',1,1,NULL,'flac','flac','四','目标四','{"tempPath":"旧四"}',3),
        ('e',0,'暂停','待恢复',0,0,NULL,'flac','flac','五','目标五','{"tempPath":""}',4);
        """)
    try SQLiteSnapshotService().snapshot(from: fixture.source, to: fixture.destination, strategy: strategy)
    let snapshot = try fixture.reader.read(from: fixture.destination)
    #expect(snapshot.pendingDownloads.map(\.id) == ["a", "b", "c"])
    #expect(snapshot.pendingDownloads.map(\.tempPath) == ["旧一", "旧二", "新三"])
    #expect(snapshot.report.pendingDownloadCount == 3)
    #expect(snapshot.downloads.count == 5)
}

private let allTables = """
    INSERT INTO db_info (field_name, field_value) VALUES (NULL,''), ('',NULL);
    INSERT INTO my_list VALUES
        ('甲','第一单',NULL,NULL,0,NULL),
        ('乙','第二单','','',10,0),
        ('丙','第三单','kw','7.0',30,9007199254740993);
    INSERT INTO my_list_source_sync VALUES ('丙','kw','7.0','{"id":7,"key":"7.0","items":[]}');
    INSERT INTO my_list_music_info VALUES
        ('123','甲','曲"名','歌手','kg',NULL,'{"songId":9007199254740993,"albumId":99,"hash":"A"}'),
        ('123','乙','曲"名','歌手','kg','','{"songId":9007199254740993,"albumId":98,"hash":"B"}'),
        ('123.0','甲','第三首','歌手','tx','01:23','{"songId":"123.0","id":123.0}'),
        ('本地','乙','第四首','','local',NULL,'{"filePath":"/样本/本地.flac"}'),
        ('旧甲','丙','第五首','','xm','','{"songId":5}'),
        ('旧乙','丙','第六首','','bd','','{"songId":6}');
    INSERT INTO my_list_music_info_order VALUES
        ('甲','123',5000), ('甲','123',9000), ('甲','123.0',-9007199254740993),
        ('乙','123',200), ('乙','本地',800), ('丙','旧甲',33), ('丙','不存在',44);
    INSERT INTO dislike_list VALUES ('规则','歌手',NULL),('歌曲','旧歌','');
    INSERT INTO music_info_other_source VALUES
        ('123','换源二','bd','曲二','歌手二','{"songId":"2.0"}',9),
        ('123','换源一','wy','曲一','歌手一','{"songId":1}',1);
    INSERT INTO music_url VALUES ('123','样本地址'),('123','');
    INSERT INTO music_url_cache VALUES
        ('123','kg','flac','提供方','版本甲','地址一',9007199254740993,NULL,9007199254740995,9007199254740997),
        ('123','kg','flac','提供方','版本乙','地址二',5,8,7,9);
    INSERT INTO download_list VALUES
        ('已完成',1,'完成','已下载',80,80,'','128k','mp3','文件二','目标二','{"__lxDownload":{"tempPath":"应忽略"}}',2),
        ('待核对',0,'暂停','待恢复',4,9007199254740993,NULL,'flac','flac','文件一','目标一',
         '{"id":123,"__lxDownload":{"tempPath":"临时文件","listId":"甲"}}',0),
        ('空路径',0,'等待','等待',0,0,'','flac','flac','文件三','目标三','{"__lxDownload":{"tempPath":""}}',3),
        ('无路径',0,'等待','等待',0,0,'','flac','flac','文件四','目标四','{}',4);
    INSERT INTO recent_play (musicId, playedAt, musicInfo, downloadId) VALUES
        ('123',9007199254740993,'{"id":123}',NULL),
        ('123.0',5,'{"id":"123.0"}',''),
        ('本地',5,'{"id":"本地"}','下载一');
    """

private func lyricSQL() -> String {
    let rows = [
        ("甲", "raw", "lyric", "被覆盖"), ("甲", "raw", "lyric", "原词\n第二行"),
        ("甲", "raw", "tlyric", "原译"), ("甲", "raw", "rlyric", "原罗马音"),
        ("甲", "raw", "lxlyric", "原逐字"), ("甲", "edited", "lyric", "旧编辑"),
        ("甲", "edited", "lyric", "新编辑"), ("甲", "edited", "tlyric", "新译"),
        ("甲", "edited", "lxlyric", ""), ("甲", "其他", "lyric", "未知来源"),
        ("甲", "raw", "其他", "未知类型"), ("乙", "raw", "lyric", "原词乙"),
        ("乙", "edited", "lyric", ""), ("乙", "edited", "tlyric", "仅有译文"),
    ]
    return rows.map { id, source, type, text in
        let encoded = Data(text.utf8).base64EncodedString()
        return "INSERT INTO lyric VALUES ('\(id)','\(source)','\(type)','\(encoded)');"
    }.joined(separator: "\n")
}

@Test("全部核心表及索引往返，保留字段类型和异常原行", arguments: strategies)
func fullRoundTrip(strategy: SnapshotStrategy) throws {
    let fixture = try LibraryFixture()
    try fixture.seed(allTables + lyricSQL())
    let before = try fixture.digests(in: fixture.inputDirectory)
    try SQLiteSnapshotService().snapshot(from: fixture.source, to: fixture.destination, strategy: strategy)
    let snapshotHash = try digest(fixture.destination)
    let result = try fixture.reader.read(from: fixture.destination)
    let report = result.report
    try #require(report.rowCounts == [
        "db_info": 3, "my_list": 3, "my_list_source_sync": 1, "my_list_music_info": 6,
        "my_list_music_info_order": 7, "music_info_other_source": 2, "dislike_list": 2, "music_url": 2,
        "music_url_cache": 2, "download_list": 4, "lyric": 14, "recent_play": 3,
    ])
    #expect(report.verifiedSchemaObjects.count == 19)
    #expect(report.orphanOrderCount == 1)
    #expect(report.missingOrderCount == 1)
    #expect(report.duplicateOrderCount == 1)
    #expect(report.pendingDownloadCount == 1)
    #expect(result.dbInfo.map(\.id) == [1, 2, 3])
    #expect(result.dbInfo.map(\.fieldName) == ["version", nil, ""])
    #expect(result.dbInfo.map(\.fieldValue) == ["7", "", nil])
    #expect(result.lists.map(\.source) == [nil, "", "kw"])
    #expect(result.lists.map(\.sourceListId) == [nil, "", "7.0"])
    #expect(result.lists.map(\.locationUpdateTime) == [nil, 0, 9_007_199_254_740_993])
    #expect(result.lists.map(\.position) == [0, 10, 30])
    #expect(result.sourceSync[0].sourceListId == "7.0")
    #expect(try result.sourceSync[0].state.rawID("id") == RawID(token: "7"))
    #expect(try result.sourceSync[0].state.rawID("key") == RawID(text: "7.0"))
    try checkMusic(result)
    try checkDownloadsAndCache(result)
    checkLyrics(result)
    #expect(try fixture.digests(in: fixture.inputDirectory) == before)
    #expect(try digest(fixture.destination) == snapshotHash)
}

private func checkMusic(_ result: LibrarySnapshot) throws {
    let music = result.musicInfo
    #expect(music.map(\.id) == ["123", "123", "123.0", "本地", "旧甲", "旧乙"])
    #expect(music.map(\.interval) == [nil, "", "01:23", nil, "", ""])
    let first = try #require(music[0].releaseIdentity())
    let second = try #require(music[1].releaseIdentity())
    try first.validateCompleteReleaseKey()
    #expect(first.track == second.track)
    #expect(first != second)
    #expect(first.albumId?.token == "99")
    #expect(first.songId?.token == "9007199254740993")
    #expect(first.track.id?.kind == .text)
    #expect(second.hash == "B")
    let third = try #require(music[2].releaseIdentity())
    #expect(try third.songId == RawID(text: "123.0"))
    #expect(try third.txSongId == RawID(token: "123.0"))
    #expect(music[3].releaseIdentity()?.track.filePath == "/样本/本地.flac")
    #expect(music[4].source == "xm" && music[4].releaseIdentity() == nil)
    #expect(music[5].source == "bd" && music[5].releaseIdentity() == nil)
    #expect(result.orders.contains { $0.musicInfoId == "123.0" && $0.order == -9_007_199_254_740_993 })
    #expect(result.orders.filter { $0.listId == "甲" }.map(\.order) == [-9_007_199_254_740_993, 5000, 9000])
    #expect(result.dislikes.map(\.type) == ["规则", "歌曲"])
    #expect(result.dislikes.map(\.content) == ["歌手", "旧歌"])
    #expect(result.dislikes.map(\.meta) == [nil, ""])
    #expect(result.otherSources.map(\.order) == [1, 9])
    #expect(result.otherSources.map(\.id) == ["换源一", "换源二"])
    #expect(result.otherSources[0].sourceId == "123")
    #expect(try result.otherSources[0].meta.rawID("songId") == RawID(token: "1"))
    #expect(try result.otherSources[1].meta.rawID("songId") == RawID(text: "2.0"))
}

private func checkDownloadsAndCache(_ result: LibrarySnapshot) throws {
    #expect(result.musicURLs.map(\.id) == ["123", "123"])
    #expect(result.musicURLs.map(\.url) == ["样本地址", ""])
    let cache = result.urlCache[0]
    #expect(cache.musicId == "123" && cache.source == "kg" && cache.quality == "flac")
    #expect(cache.providerId == "提供方" && cache.providerRevision == "版本甲" && cache.url == "地址一")
    #expect(cache.resolvedAt == 9_007_199_254_740_993)
    #expect(cache.lastUsedAt == 9_007_199_254_740_995)
    #expect(cache.requestSeq == 9_007_199_254_740_997)
    #expect(result.urlCache.map(\.expiresAt) == [nil, 8])
    #expect(result.downloads.map(\.isComplate) == [0, 1, 0, 0])
    #expect(result.downloads.map(\.url) == [nil, "", "", ""])
    let download = result.downloads[0]
    #expect(download.status == "暂停" && download.statusText == "待恢复")
    #expect(download.progressDownloaded == 4 && download.progressTotal == 9_007_199_254_740_993)
    #expect(download.fileName == "文件一" && download.ext == "flac" && download.quality == "flac")
    #expect(try download.musicInfo.rawID("id") == RawID(token: "123"))
    #expect(result.pendingDownloads == [PendingDownload(id: "待核对", tempPath: "临时文件", filePath: "目标一")])
    #expect(result.recentPlays.map(\.sequence) == [3, 2, 1])
    #expect(result.recentPlays.map(\.musicId) == ["本地", "123.0", "123"])
    #expect(result.recentPlays.map(\.downloadId) == ["下载一", "", nil])
    #expect(result.recentPlays[2].playedAt == 9_007_199_254_740_993)
    #expect(try result.recentPlays[1].musicInfo.rawID("id") == RawID(text: "123.0"))
}

private func checkLyrics(_ result: LibrarySnapshot) {
    #expect(result.report.duplicateLyricCount == 2)
    #expect(result.report.lyricDiagnostics == [
        .unknownSource(rowid: 10, value: "其他"), .unknownType(rowid: 11, value: "其他"),
    ])
    #expect(result.lyrics.map(\.rowid) == Array(Int64(1)...14))
    let raw = result.rawLyric(for: "甲")
    #expect(raw.lyric == "原词\n第二行" && raw.tlyric == "原译")
    #expect(raw.rlyric == "原罗马音" && raw.lxlyric == "原逐字")
    #expect(result.editedLyric(for: "甲").lyric == "新编辑")
    let player = result.playerLyric(for: "甲")
    #expect(player.lyric == "新编辑" && player.tlyric == "新译")
    #expect(player.rlyric == nil && player.lxlyric == "")
    #expect(player.rawlrcInfo == raw)
    let fallback = result.playerLyric(for: "乙")
    #expect(fallback.lyric == "原词乙" && fallback.tlyric == nil)
    #expect(fallback.rawlrcInfo == result.rawLyric(for: "乙"))
}
