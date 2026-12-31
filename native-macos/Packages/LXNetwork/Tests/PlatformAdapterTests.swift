import Foundation
import LXDomain
import Testing
@testable import LXNetwork

private func checkDetail(_ service: PlatformService, _ track: PlatformTrack, _ expected: String) throws {
    let detail = try service.getSourceDetail(track)
    #expect(detail.track == track)
    #expect(detail.source == track.source)
    #expect(detail.url.absoluteString == expected)
    #expect(try service.getMusicDetailPageUrl(track) == detail.url)
}

@Test("专辑编号不匹配不能套用请求编号，拒收后仍能查询正确专辑")
func albumIdentity() async throws {
    let f = try PlatformFixtures()
    let cases: [(PlatformID, String, String)] = [
        (.kw, #"{"albumid":99,"name":"乙"}"#, #"{"albumId":"42","name":"甲"}"#),
        (.kg, #"{"errcode":0,"data":[{"album_id":99,"album_name":"乙"}]}"#,
         #"{"errcode":0,"data":[{"album_id":"42","album_name":"甲"}]}"#),
        (.mg, #"{"code":"000000","data":{"albumId":"99","title":"乙"}}"#,
         #"{"code":"000000","data":{"albumId":42,"title":"甲"}}"#)
    ]
    for (source, wrong, correct) in cases {
        let (service, _) = f.service([.init(wrong), .init(correct)])
        let track = PlatformTrack(source: source, songmid: "7", albumId: "42")
        await #expect(throws: PlatformError.invalidResponse("专辑编号与请求不一致")) {
            try await service.getAlbumInfo(track)
        }
        let album = try await service.getAlbumInfo(track)
        #expect(album.source == source && album.albumId == "42" && album.name == "甲")
    }
}

@Test("专辑外层、别名或显式空编号不能和当前发行矛盾")
func conflictingAlbumFields() async throws {
    let f = try PlatformFixtures()
    for (source, json) in [
        (PlatformID.kw, #"{"albumid":42,"albumId":99,"name":"乙"}"#),
        (.kw, #"{'albumid':'99','name':'乙'}"#),
        (.kg, #"{"errcode":0,"album_id":99,"data":[{"album_id":42,"album_name":"乙"}]}"#),
        (.kg, #"{"error_code":0,"data":[{"album_id":null,"album_name":"乙"}]}"#),
        (.mg, #"{"returnCode":"000000","albumId":99,"data":{"albumId":42,"title":"乙"}}"#),
        (.mg, #"{"code":"000000","data":{"albumId":false,"title":"乙"}}"#)
    ] {
        let (service, _) = f.service([.init(json)])
        await #expect(throws: PlatformError.invalidResponse("专辑编号与请求不一致")) {
            try await service.getAlbumInfo(.init(source: source, songmid: "7", albumId: "42"))
        }
    }
}

@Test("歌曲编号相同也不能用另一发行的单曲详情补全专辑、歌词或封面")
func mismatchedReleaseDetail() async throws {
    let f = try PlatformFixtures()
    let cases: [(PlatformTrack, String)] = [
        (.init(source: .kw, songmid: "101", albumId: "42"),
         #"{"code":200,"data":{"rid":101,"name":"乙","albumid":99}}"#),
        (.init(source: .kg, songmid: "102", albumId: "42", hash: "HA"),
         #"{"error_code":0,"data":[[{"audio_info":{"hash":"HA","audio_id":102},"album_info":{"album_id":99},"songname":"乙"}]]}"#),
        (.init(source: .tx, songmid: "S01", albumMid: "A01"),
         #"{"code":0,"req":{"code":0,"data":{"track_info":{"mid":"S01","title":"乙","file":{"media_mid":"M01"},"album":{"mid":"A02","name":"乙"}}}}}"#),
        (.init(source: .tx, songmid: "S01", albumId: "A01", albumMid: ""),
         #"{"code":0,"req":{"code":0,"data":{"track_info":{"mid":"S01","title":"乙","file":{"media_mid":"M01"},"album":{"mid":"A02","name":"乙"}}}}}"#),
        (.init(source: .wy, songmid: "104", albumId: "42"),
         #"{"code":200,"songs":[{"id":104,"name":"乙","al":{"id":99,"name":"乙"}}],"privileges":[{"id":104,"maxbr":320000}]}"#),
        (.init(source: .mg, songmid: "105", albumId: "42", copyrightId: "C105"),
         #"{"code":"000000","resource":[{"songId":"105","copyrightId":"C105","songName":"乙","albumId":99}]}"#)
    ]
    for (track, json) in cases {
        let (service, _) = f.service([.init(json)])
        await #expect(throws: PlatformError.invalidResponse("专辑编号与请求不一致")) {
            if track.source == .tx || track.source == .wy { _ = try await service.getAlbumInfo(track) }
            else { _ = try await service.getMusicInfo(track) }
        }
    }
}

@Test("酷我专辑编号不能经过 JS 数值舍入后与目标误匹配")
func albumNumberPrecision() async throws {
    let f = try PlatformFixtures()
    let (service, _) = f.service([
        .init(#"{"albumid":9007199254740993,"name":"乙"}"#),
        .init(#"{'albumid':9007199254740993,'name':'甲&amp;乙'}"#)
    ])
    await #expect(throws: PlatformError.invalidResponse("专辑编号与请求不一致")) {
        try await service.getAlbumInfo(.init(source: .kw, songmid: "7", albumId: "9007199254740992"))
    }
    let valid = try await service.getAlbumInfo(.init(source: .kw, songmid: "7", albumId: "9007199254740993"))
    #expect(valid.name == "甲&乙" && valid.raw?["albumid"]?.scalar == "9007199254740993")
}

@Test("酷狗同曲同哈希不能偷换专辑或专辑音轨，缺省时保留已知发行")
func kugouReleaseAliases() async throws {
    let f = try PlatformFixtures()
    let track = PlatformTrack(source: .kg, songmid: "102", albumId: "42", hash: "HA", albumAudioId: "202")
    func reply(_ fields: String) -> PlatformHTTPResponse {
        .init(#"{"error_code":0,"data":[[{"songname":"单曲",\#(fields)}]]}"#)
    }
    for fields in [
        #""audio_info":{"hash":"HA","audio_id":102},"AlbumID":99"#,
        #""audio_info":{"hash":"HA","audio_id":102},"AlbumID":99,"album_info":{"album_id":42}"#,
        #""audio_info":{"hash":"HA","audio_id":102,"audio_group_id":999},"album_info":{"album_id":42}"#,
        #""audio_info":{"hash":"HA","audio_id":102,"audio_group_id":202},"MixSongID":999"#,
        #""audio_info":{"hash":"HA","audio_id":102},"album_audio_id":null"#
    ] {
        let (service, _) = f.service([reply(fields)])
        await #expect(throws: PlatformError.invalidResponse("专辑编号与请求不一致")) {
            try await service.getMusicInfo(track)
        }
    }
    for fields in [
        #""audio_info":{"hash":"HA","audio_id":102}"#,
        #""audio_info":{"hash":"HA","audio_id":102,"audio_group_id":202},"AlbumID":"42","MixSongID":"202""#
    ] {
        let (service, _) = f.service([reply(fields)])
        let received = try await service.getMusicInfo(track)
        #expect(received.albumId == "42" && received.albumAudioId == "202")
    }
}

@Test("酷狗和咪咕同时声明多种状态时，成功字段不能遮住失败，仍接受一致状态")
func contradictoryPlatformCodes() async throws {
    let f = try PlatformFixtures()
    for (source, bad, good) in [
        (PlatformID.kg, #"{"error_code":0,"errcode":3,"data":[{"album_id":42,"album_name":"乙"}]}"#,
         #"{"error_code":0,"errcode":0,"err_code":0,"status":1,"data":[{"album_id":42,"album_name":"甲"}]}"#),
        (.kg, #"{"status":0,"err_code":0,"data":[{"album_id":42,"album_name":"乙"}]}"#,
         #"{"err_code":0,"data":[{"album_id":42,"album_name":"甲"}]}"#),
        (.mg, #"{"code":"000000","returnCode":"999","data":{"albumId":42,"title":"乙"}}"#,
         #"{"code":"000000","returnCode":"000000","data":{"albumId":42,"title":"甲"}}"#),
    ] {
        let track = PlatformTrack(source: source, songmid: "7", albumId: "42")
        let (service, _) = f.service([.init(bad), .init(good)])
        await #expect(throws: PlatformError.self) { try await service.getAlbumInfo(track) }
        #expect(try await service.getAlbumInfo(track).name == "甲")
    }
}

@Test("五平台歌曲详情不得用其他曲目的响应补全当前歌曲")
func mismatchedTrackDetail() async throws {
    let f = try PlatformFixtures()
    let cases: [(PlatformTrack, String)] = [
        (.init(source: .kw, songmid: "101"),
         #"{"code":200,"data":{"rid":999,"name":"乙","artist":"歌手"}}"#),
        (.init(source: .kg, songmid: "102", hash: "HA"),
         #"{"error_code":0,"data":[[{"audio_info":{"hash":"HB","audio_id":102},"songname":"乙"}]]}"#),
        (.init(source: .kg, songmid: "102", hash: "HA"),
         #"{"error_code":0,"data":[[{"audio_info":{"hash":"HA","audio_id":999},"songname":"乙"}]]}"#),
        (.init(source: .tx, songmid: "S02"),
         #"{"code":0,"req":{"code":0,"data":{"track_info":{"id":71001,"mid":"S01","title":"乙","file":{"media_mid":"M01"}}}}}"#),
        (.init(source: .tx, songmid: "S02", songId: "71002"),
         #"{"code":0,"req":{"code":0,"data":{"track_info":{"id":71001,"mid":"S02","title":"乙","file":{"media_mid":"M02"}}}}}"#),
        (.init(source: .tx, songmid: "S02", strMediaMid: "M02"),
         #"{"code":0,"req":{"code":0,"data":{"track_info":{"id":71002,"mid":"S02","title":"乙","file":{"media_mid":"M01"}}}}}"#),
        (.init(source: .wy, songmid: "104"),
         #"{"code":200,"songs":[{"id":999,"name":"乙","al":{"id":888,"name":"乙"}}],"privileges":[{"id":999,"maxbr":320000}]}"#),
        (.init(source: .wy, songmid: "104"),
         #"{"code":200,"songs":[{"id":104,"name":"乙","privilege":{"id":999,"maxbr":320000}}]}"#),
        (.init(source: .mg, songmid: "105", copyrightId: "C105"),
         #"{"code":"000000","resource":[{"songId":"999","copyrightId":"C105","songName":"乙"}]}"#),
        (.init(source: .mg, songmid: "C105", songId: "105", copyrightId: "C105"),
         #"{"code":"000000","resource":[{"songId":"999","copyrightId":"C105","songName":"乙"}]}"#),
        (.init(source: .mg, songmid: "C105", copyrightId: "C105"),
         #"{"code":"000000","resource":[{"songId":"105","copyrightId":"C999","songName":"乙"}]}"#)
    ]
    for (track, json) in cases {
        let (service, _) = f.service([.init(json)])
        do {
            _ = try await service.getMusicInfo(track)
            Issue.record("\(track.source) 接受了另一首歌的详情")
        } catch PlatformError.invalidResponse { }
    }
}

@Test("酷我详情缺失或无效的 rid 不得用请求编号补出一致性")
func missingDetailIdentifier() async throws {
    let f = try PlatformFixtures()
    for json in [#"{"code":200,"data":{"name":"未知"}}"#, #"{"code":200,"data":{"name":"未知","rid":false}}"#] {
        let (service, _) = f.service([.init(json)])
        await #expect(throws: PlatformError.missingField("rid")) {
            try await service.getMusicInfo(.init(source: .kw, songmid: "101"))
        }
    }
}

@Test("旧酷狗哈希与咪咕版权编号允许解析为对应的歌曲编号")
func legacyDetailIdentifiers() async throws {
    let hash = "0123456789ABCDEF0123456789ABCDEF"
    let f = try PlatformFixtures()
    let (service, _) = f.service([
        .init(#"{"error_code":0,"data":[[{"audio_info":{"hash":"\#(hash.lowercased())","audio_id":102},"songname":"甲"}]]}"#),
        .init(#"{"code":"000000","resource":[{"songId":"105","copyrightId":"C105","songName":"乙"}]}"#)
    ])
    #expect(try await service.getMusicInfo(.init(source: .kg, songmid: hash, hash: hash)).songmid == "102")
    #expect(try await service.getMusicInfo(.init(source: .mg, songmid: "C105", copyrightId: "C105")).songmid == "105")
}

@Test("五平台搜索与原始 JS 黄金结果逐项对照", arguments: PlatformID.allCases)
func platformSearch(_ platform: PlatformID) async throws {
    let f = try PlatformFixtures()
    let id = platform.rawValue
    let body = try f.fixed(platform == .tx ? "a08.input.1.body" : "input.search." + id)
    let (service, http) = f.service([body])
    let page = try await service.searchMusic(platform, query: "样曲 / 甲+乙&丙")
    #expect(page.source == platform)
    #expect(page.page == 1 && page.allPage == 1)
    #expect(page.total == (platform == .tx ? 5 : 1))
    let expected = try #require(f.node("output.search." + id).elements)
    #expect(page.list.count == expected.count)
    for (track, row) in zip(page.list, expected) {
        #expect(track.raw != nil)
        #expect(try track.songmid == row.require("songmid"))
        #expect(try track.name == row.require("name"))
        #expect(track.singer == row["singer"]?.scalar)
        #expect(track.interval == row["interval"]?.scalar)
        #expect(track.albumName == row["albumName"]?.scalar)
        #expect((track.albumId ?? "") == (row["albumId"]?.scalar ?? ""))
        #expect(track.img == row["img"]?.scalar)
        #expect(track.edition == row["edition"]?.scalar)
        #expect(track.versionHints == (row["versionHints"]?.elements?.map(\.scalar) ?? []))
        #expect(track.recordingBytes?.hq == row["recordingBytes"]?["hq"]?.scalar.flatMap(Int.init))
        let lossless = row["recordingBytes"]?["lossless"]?.elements?.map { $0.scalar.flatMap(Int.init) }
        #expect(track.recordingBytes?.lossless == lossless)
        let types = try JSONDecoder().decode([PlatformQuality].self, from: row.field("types").bytes)
        #expect(track.types == types)
        for type in track.types { #expect(track.qualitySizes[type.type] == row["_types"]?[type.type]?["size"]?.scalar) }
        #expect(try JSONDecoder().decode(PlatformTrack.self, from: JSONEncoder().encode(track)) == track)
    }
    let requests = await http.requests
    let request = try #require(requests.first)
    #expect(requests.count == 1)
    let query = "样曲 / 甲+乙&丙"
    switch platform {
    case .kw, .kg:
        #expect(request.url.contains("%20%2F%20"))
        #expect(request.url.contains("%2B") && request.url.contains("%26"))
    case .tx:
        let text = try jsonString(#require(request.body))
        let sign = try await TXPlatformAdapter(transport: http, bridge: f.engine).zzcSign(text)
        #expect(request.url == "https://u.y.qq.com/cgi-bin/musics.fcg?sign=\(sign)")
        let data = try LegacyJSON(Data(text.utf8)).field("music.search.SearchCgiService").field("param")
        #expect(try data.require("query") == query)
        #expect(try data.require("searchid").count == 37)
    case .wy:
        let params = try #require(form(request)["params"])
        let text = try await WYPlatformAdapter(transport: http, bridge: f.engine).eapiDecrypt(params)
        #expect(text.hasPrefix("/api/search/song/list/page-36cd479b6b5-"))
        #expect(text.contains(query))
    case .mg:
        let time = try #require(request.headers["timestamp"])
        let values = try await MGPlatformAdapter(transport: http, bridge: f.engine).createSignature(time: time, query: query)
        #expect(request.headers["sign"] == values["sign"])
        #expect(request.headers["deviceId"] == values["deviceId"])
    }
}

@Test("搜索去除高亮并解码十进制和十六进制实体，KRC 保留字面标记和时间标签")
func platformTextSemantics() async throws {
    let f = try PlatformFixtures()
    let kw = PlatformHTTPResponse(#"{"TOTAL":1,"abslist":[{"MUSICRID":"MUSIC_1","SONGNAME":"<em>甲</em>&#38;&#x66f2;","ARTIST":"甲&#38;乙","ALBUM":"<b>专</b>辑","N_MINFO":"level:p,bitrate:128,format:mp3,size:3m"}]}"#)
    let kg = PlatformHTTPResponse(#"{"error_code":0,"data":{"total":1,"lists":[{"Audioid":2,"FileHash":"HA","OriSongName":"<em>甲</em>&#38;&#x66f2;","AlbumName":"<strong>专</strong>辑","Singers":[{"name":"<em>甲</em>"}]}]}}"#)
    let (service, _) = try f.service([
        kw, kg, .init(#"{"candidates":[{"id":1,"accesskey":"本地","krctype":1,"contenttype":0}]}"#),
        .init(body: jsonData(["fmt": "krc", "content": f.string("input.kg.literal")]))
    ])
    let first = try #require(await service.searchMusic(.kw, query: "甲").list.first)
    let second = try #require(await service.searchMusic(.kg, query: "甲").list.first)
    #expect(first.name == "甲&曲" && second.name == "甲&曲")
    #expect(first.singer == "甲、乙" && second.singer == "甲")
    #expect(first.albumName == "专辑" && second.albumName == "专辑")
    #expect(try await service.getLyric(second) == f.lyric("output.kg.literal"))
}

@Test("酷我输入建议、逐字和普通歌词、封面、歌曲、单引号专辑与来源详情")
func kwActions() async throws {
    let f = try PlatformFixtures()
    let (service, http) = try f.service([
        f.fixed("input.search.kw"), .init(#"{"WORDITEMS":[{"RELWORD":"甲"},{"RELWORD":"乙"}]}"#),
        .init(body: #require(Data(base64Encoded: f.string("input.kw.raw")))),
        .init(body: #require(Data(base64Encoded: f.string("input.kw.plain")))),
        .init("http://pic.example.invalid/kw.jpg"),
        .init(#"{"code":200,"data":{"rid":101,"name":"样曲","artist":"甲&乙","album":"样本集","pic":"http://pic.example.invalid/kw.jpg"}}"#),
        .init("{'name':'样本集','albumid':'1001','artist':'甲','songnum':'1','hts_img':'封面','info':'简介','musiclist':[]}")
    ])
    let track = try #require(await service.searchMusic(.kw, query: "样曲").list.first)
    #expect(try await service.tipSearch(.kw, query: "甲&乙") == ["甲", "乙"])
    #expect(try await service.getLyric(track) == f.lyric("output.kw.lyric"))
    let adapter = KWPlatformAdapter(transport: http, bridge: f.engine)
    #expect(try await adapter.getLyric(track, lyricx: false) == f.lyric("output.kw.plain"))
    #expect(try await service.getPic(track).absoluteString == "http://pic.example.invalid/kw.jpg")
    let info = try await service.getMusicInfo(track)
    #expect(info.songmid == "101" && info.singer == "甲、乙")
    let album = try await service.getAlbumInfo(track)
    #expect(album.name == "样本集" && album.img == "封面" && album.total == 1)
    try checkDetail(service, track, "http://www.kuwo.cn/play_detail/101")
    let requests = await http.requests
    #expect(requests.count == 7)
    #expect(requests[1].url.contains("%26"))
    #expect(requests[2].url.contains("lrcx=1"))
    #expect(requests[3].url.contains("lrcx=0"))
}

@Test("酷狗候选选择与下载、KRC 翻译及罗马音、音质身份、专辑与封面")
func kgActions() async throws {
    let f = try PlatformFixtures()
    let (service, http) = try f.service([
        f.fixed("input.search.kg"),
        .init(#"{"candidates":[{"id":11,"accesskey":"合成+键","krctype":1,"contenttype":0},{"id":12}]}"#),
        .init(body: jsonData(["fmt": "krc", "content": f.string("input.kg.content")])),
        .init(#"{"error_code":0,"data":[{"info":{"image":"https://pic.example.invalid/{size}/kg.jpg","imgsize":[500]}}]}"#),
        .init(#"{"error_code":0,"data":[[{"audio_info":{"hash":"HA","audio_id":102,"audio_group_id":202,"filesize":"1024","hash_320":"HB","filesize_320":"2048","timelength":"185000"},"songname":"样曲","author_name":"甲","album_info":{"album_name":"样本集","album_id":"1002"}}]]}"#),
        .init(#"{"errcode":0,"data":[{"album_name":"样本集","author_name":"甲","sizable_cover":"https://pic.example.invalid/{size}/a.jpg","intro":"简介"}]}"#),
        .init(#"{"candidates":[{"id":"1","accesskey":"本地","krctype":1,"contenttype":1}]}"#),
        .init(body: jsonData(["fmt": "lrc", "content": Data("[00:01]甲".utf8).base64EncodedString()]))
    ])
    let track = try #require(await service.searchMusic(.kg, query: "样曲").list.first)
    #expect(track.albumAudioId == "202" && track.hash == "HA")
    #expect(track.types.compactMap(\.hash) == ["HA", "HB", "HC", "HD"])
    #expect(try await service.getLyric(track) == f.lyric("output.kg.lyric"))
    #expect(try await service.getPic(track).absoluteString == "https://pic.example.invalid/500/kg.jpg")
    let info = try await service.getMusicInfo(track)
    #expect(info.interval == "03:05" && info.albumId == track.albumId && info.albumAudioId == "202")
    #expect(info.types.last?.hash == "HB")
    let album = try await service.getAlbumInfo(track)
    #expect(album.name == "样本集" && album.img == "https://pic.example.invalid/240/a.jpg")
    try checkDetail(service, track, "https://www.kugou.com/song/#hash=HA&album_id=1002")
    #expect(try await service.getLyric(track) == PlatformLyric(lyric: "[00:01]甲"))
    let requests = await http.requests
    #expect(requests.count == 8)
    #expect(requests[1].url.contains("hash=HA&timelength=185"))
    #expect(requests[2].url.contains("id=11&accesskey=") && requests[2].url.contains("%2B") && requests[2].url.contains("fmt=krc"))
    #expect(requests[7].url.contains("fmt=lrc"))
    let picBody = try LegacyJSON(#require(requests[3].body))
    #expect(picBody["resource"]?.elements?.first?["album_audio_id"]?.scalar == "102")
}

@Test("QQ 音乐备用响应键、补齐歌曲编号、QRC 译文与罗马音、专辑和歌手封面")
func txActions() async throws {
    let f = try PlatformFixtures()
    let serviceData = try f.node("a08.input.1.body").field("music.search.SearchCgiService").field("data")
    let song = try #require(serviceData["body"]?["song"]?["list"]?.elements?.first)
    let detail = PlatformHTTPResponse(#"{"code":0,"req":{"code":0,"data":{"track_info":\#(jsonString(song.bytes))}}}"#)
    let lyrics = try jsonData(["lyric": f.string("input.tx.hex"), "trans": f.string("input.tx.trans"), "roma": f.string("input.tx.roma")])
    let (service, http) = try f.service([
        f.fixed("a08.input.1.body"), f.fixed("a08.input.6.body"), detail,
        .init(#"{"code":0,"req":{"code":0,"data":\#(jsonString(lyrics))}}"#), detail, detail
    ])
    let track = try #require(await service.searchMusic(.tx, query: "测量点").list.first)
    #expect(track.strMediaMid == "M01" && track.albumMid == "A01" && track.songId == "71001")
    #expect(track.edition == "合成版" && track.recordingBytes?.hq == 8388608)
    #expect(try await service.searchMusic(.tx, query: "空").list.isEmpty)
    var missingId = track
    missingId.songId = nil
    #expect(try await service.getLyric(missingId) == f.lyric("output.tx.combined"))
    #expect(try await service.getPic(track).absoluteString.hasSuffix("T002R500x500M000A01.jpg"))
    var singer = track
    singer.albumId = nil
    singer.albumMid = "空"
    #expect(try await service.getPic(singer).absoluteString.hasSuffix("T001R500x500M000P01.jpg"))
    #expect(try await service.getMusicInfo(track).strMediaMid == "M01")
    #expect(try await service.getAlbumInfo(track).name == "合成专辑")
    try checkDetail(service, track, "https://y.qq.com/n/yqq/song/S01.html")
    let requests = await http.requests
    #expect(requests.count == 6)
    let request = try LegacyJSON(#require(requests[3].body))
    #expect(request["req"]?["param"]?["songID"]?.scalar == "71001")
}

@Test("QQ 封面与详情共用有效专辑 mid，空值和占位符继续查 albumId", arguments: ["", "空"])
func txAlbumFallback(placeholder: String) async throws {
    let (service, http) = try PlatformFixtures().service([])
    var track = PlatformTrack(source: .tx, songmid: "S01", albumId: "A01", albumMid: placeholder)
    #expect(try await service.getPic(track).absoluteString.hasSuffix("T002R500x500M000A01.jpg"))
    track.albumMid = "A02"
    #expect(try await service.getPic(track).absoluteString.hasSuffix("T002R500x500M000A02.jpg"))
    track.albumMid = placeholder
    track.albumId = "空"
    await #expect(throws: PlatformError.missingField("singer.mid")) { try await service.getPic(track) }
    #expect(await http.requests.isEmpty)
}

@Test("QQ 歌词遇到空编号时先查同曲详情，再用补齐的数值编号")
func txEmptySongID() async throws {
    let f = try PlatformFixtures()
    let search = try f.node("a08.input.1.body").field("music.search.SearchCgiService").field("data")
    let song = try #require(search["body"]?["song"]?["list"]?.elements?.first)
    let lyrics = try jsonData(["lyric": f.string("input.tx.hex")])
    let (service, http) = f.service([
        .init(#"{"code":0,"req":{"code":0,"data":{"track_info":\#(jsonString(song.bytes))}}}"#),
        .init(#"{"code":0,"req":{"code":0,"data":\#(jsonString(lyrics))}}"#)
    ])
    let track = PlatformTrack(source: .tx, songmid: "S01", songId: "", albumId: "A01", albumMid: "")
    let lyric = try await service.getLyric(track)
    #expect(!lyric.lyric.isEmpty)
    let requests = await http.requests
    try #require(requests.count == 2)
    let info = try LegacyJSON(#require(requests[0].body))
    let request = try LegacyJSON(#require(requests[1].body))
    #expect(info["req"]?["param"]?["song_mid"]?.scalar == "S01")
    #expect(request["req"]?["param"]?["songID"]?.scalar == "71001")
}

@Test("网易详情缺省或显式空权限时只采用当前歌曲权限，并保留原文")
func wyNullPrivilege() async throws {
    let f = try PlatformFixtures()
    let (service, _) = f.service([
        .init(#"{"code":200,"songs":[{"id":104,"name":"甲","privilege":null}],"privileges":[{"id":105,"maxbr":128000},{"id":104,"maxbr":320000}]}"#),
        .init(#"{"code":200,"songs":[{"id":104,"name":"甲","privilege":{"id":104,"maxbr":128000}}],"privileges":[{"id":104,"maxbr":320000}]}"#)
    ])
    let track = PlatformTrack(source: .wy, songmid: "104")
    let restored = try await service.getMusicInfo(track)
    #expect(restored.types.map(\.type) == ["128k", "320k"])
    #expect(restored.raw?["privilege"]?.isNull == true)
    let inline = try await service.getMusicInfo(track)
    #expect(inline.types.map(\.type) == ["128k"])
}

@Test("网易普通和逐字歌词、歌曲权限、专辑封面与来源详情")
func wyActions() async throws {
    let f = try PlatformFixtures()
    let detail = PlatformHTTPResponse(#"{"code":200,"songs":[{"id":104,"name":"样曲","ar":[{"name":"甲"}],"al":{"id":1004,"name":"样本集","picUrl":"https://pic.example.invalid/wy.jpg"}}],"privileges":[{"id":104,"maxbr":320000}]}"#)
    let (service, http) = try f.service([
        f.fixed("input.search.wy"), f.fixed("input.wy.lyric"), f.fixed("input.wy.yrc"), detail, detail, detail
    ])
    let track = try #require(await service.searchMusic(.wy, query: "样曲").list.first)
    #expect(try await service.getLyric(track) == f.lyric("output.wy.lyric"))
    #expect(try await service.getLyric(track) == f.lyric("output.wy.yrc"))
    #expect(try await service.getPic(track).absoluteString == "https://pic.example.invalid/wy.jpg")
    let info = try await service.getMusicInfo(track)
    #expect(info.types.map(\.type) == ["128k", "320k"])
    #expect(info.raw?["privilege"] == nil)
    #expect(try await service.getAlbumInfo(track).albumId == "1004")
    try checkDetail(service, track, "https://music.163.com/#/song?id=104")
    let requests = await http.requests
    try #require(requests.count == 6)
    let wy = WYPlatformAdapter(transport: http, bridge: f.engine)
    for request in requests[1...2] {
        #expect(request.method == "POST" && request.url == "https://interface3.music.163.com/eapi/song/lyric/v1")
        #expect(request.headers["Content-Type"] == "application/x-www-form-urlencoded")
        let fields = try form(request)
        #expect(Array(fields.keys) == ["params"])
        let clear = try await wy.eapiDecrypt(#require(fields["params"])).components(separatedBy: "-36cd479b6b5-")
        try #require(clear.count == 3)
        #expect(clear[0] == "/api/song/lyric/v1")
        #expect(clear[1] == #"{"id":104,"cp":false,"tv":0,"lv":0,"rv":0,"kv":0,"yv":0,"ytv":0,"yrv":0}"#)
    }
    for request in requests.dropFirst(3) {
        #expect(try form(request)["encSecKey"]?.count == 256)
    }
    #expect(requests.allSatisfy { $0.headers["Cookie"] == nil })
}

@Test("咪咕时间签名、MRC 解密、TRC 翻译、LRC 回退、专辑与封面")
func mgActions() async throws {
    let f = try PlatformFixtures()
    let detail = PlatformHTTPResponse(#"{"returnCode":"000000","data":{"resource":[{"songId":"105","copyrightId":"C105","artists":[{"name":"甲"}],"songName":"样曲","length":"00:03:05","album":"样本集","albumId":"1005","albumImgs":[{"img":"https://pic.example.invalid/5.jpg"}],"lrcUrl":"https://lyrics.example.invalid/5.lrc","newRateFormats":[{"formatType":"ZQ","androidSize":2048}]}]}}"#)
    let (service, http) = try f.service([
        f.fixed("input.search.mg"), .init(f.string("input.mg.mrc")), .init("[00:01]译"),
        detail, detail, .init(#"{"code":"000000","data":{"title":"样本集","imgItems":[{"img":"封面"}],"summary":"简介","totalCount":7,"singer":"甲"}}"#),
        .init("损坏"), .init("普通行"), .init("译文"), detail, .init("普通行二")
    ])
    let track = try #require(await service.searchMusic(.mg, query: "样曲").list.first)
    #expect(track.songId == "105" && track.copyrightId == "C105")
    var expected = try f.lyric("output.mg.lyric")
    expected.tlyric = "[00:01]译"
    #expect(try await service.getLyric(track) == expected)
    #expect(try await service.getPic(track).absoluteString == "https://pic.example.invalid/5.jpg")
    let info = try await service.getMusicInfo(track)
    #expect(info.interval == "03:05" && info.types.first?.type == "flac24bit")
    let album = try await service.getAlbumInfo(track)
    #expect(album.name == "样本集" && album.total == 7)
    try checkDetail(service, track, "http://music.migu.cn/v3/music/song/C105")
    #expect(try await service.getLyric(track) == PlatformLyric(lyric: "普通行", tlyric: "译文"))
    #expect(try await service.getLyric(info) == PlatformLyric(lyric: "普通行二"))
    let requests = await http.requests
    try #require(requests.count == 11)
    #expect(try form(requests[3])["resourceId"] == "105")
    #expect(requests[9].url.contains("resourceinfo.do"))
    #expect(requests[10].url == info.lrcUrl)
}

@Test("咪咕已知普通歌词仍补查逐字地址，短 MRC 原文保留，详情失败时沿用普通歌词")
func mgRefreshLyric() async throws {
    let f = try PlatformFixtures()
    let track = PlatformTrack(source: .mg, songmid: "105", lrcUrl: "https://lyrics.example.invalid/known.lrc")
    let detail = PlatformHTTPResponse(#"{"code":"000000","resource":[{"songId":"105","copyrightId":"C105","songName":"样曲","mrcUrl":"https://lyrics.example.invalid/new.mrc"}]}"#)
    let short = "[1000,300]甲(1000,300)\r\n"
    let (service, http) = f.service([detail, .init(short), .init("", status: 500), .init("普通行"), .init("", status: 429)])
    #expect(try await service.getLyric(track) == PlatformLyric(lyric: "[00:01.000]甲", lxlyric: "[00:01.000]<0,300>甲"))
    let input = try PlatformBridgeInvocation(platform: .mg, operation: "decodeMrc", payload: jsonData(short))
    let output = try await LegacyJSON(f.engine.invoke(input))
    #expect(try output.require("plain").utf8.elementsEqual(short.utf8))
    #expect(try await service.getLyric(track) == PlatformLyric(lyric: "普通行"))
    await #expect(throws: PlatformError.rateLimited(retryAfterSeconds: nil)) { try await service.getLyric(track) }
    let requests = await http.requests
    try #require(requests.count == 5)
    #expect(requests[0].url.contains("resourceinfo.do"))
    #expect(requests[1].url == "https://lyrics.example.invalid/new.mrc")
    #expect(requests[3].url == track.lrcUrl)
}

private struct CancelledDetail: PlatformHTTPTransport {
    func send(_ request: PlatformHTTPRequest) async throws -> PlatformHTTPResponse {
        #expect(request.url.contains("resourceinfo.do"))
        throw PlatformError.cancelled
    }
}

@Test("咪咕补查被取消时不再下载已知的普通歌词")
func mgCancelledRefresh() async throws {
    let track = PlatformTrack(source: .mg, songmid: "105", lrcUrl: "https://lyrics.example.invalid/known.lrc")
    let service = try PlatformService(transport: CancelledDetail(), bridge: PlatformFixtures().engine)
    await #expect(throws: PlatformError.cancelled) { try await service.getLyric(track) }
}

@Test("输入建议能力矩阵和全部历史平台动作均在请求前判定")
func platformCapabilities() async throws {
    let f = try PlatformFixtures()
    let (service, http) = f.service([])
    for id in LegacyPlatformID.allCases {
        for action in PlatformAction.allCases {
            #expect(throws: PlatformError.unsupportedLegacyPlatform(id.rawValue)) {
                try service.adapter(for: id.rawValue, action: action)
            }
        }
    }
    for platform in PlatformID.allCases {
        for action in PlatformAction.allCases {
            if action == .tipSearch, platform != .kw {
                await #expect(throws: PlatformError.unsupportedAction(platform, .tipSearch)) {
                    try await service.tipSearch(platform, query: "甲")
                }
                #expect(throws: PlatformError.unsupportedAction(platform, action)) {
                    try service.adapter(for: platform.rawValue, action: action)
                }
            } else {
                #expect(try service.adapter(for: platform.rawValue, action: action).platform == platform)
            }
        }
    }
    #expect(await http.requests.isEmpty)
}
