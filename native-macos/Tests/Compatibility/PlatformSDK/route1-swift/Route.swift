import Foundation

typealias Object = [String: Any]

private func sign(_ text: String) -> String {
    let digest = sha1(text)
    let hash = Array(digest.hex)
    let mask: [UInt8] = [89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179]
    let encoded = Data(zip(digest, mask).map(^)).base64EncodedString().filter { !"/+=".contains($0) }
    func pick(_ indices: [Int]) -> String { String(indices.compactMap { $0 < hash.count ? hash[$0] : nil }) }
    return "zzc" + pick([23, 14, 6, 36, 16, 40, 7, 19]) + encoded.lowercased() + pick([16, 1, 32, 12, 19, 27, 8, 5])
}

private func count(_ value: Any?) -> Int? {
    if let n = value as? Int { return n }
    guard let text = value as? String else { return nil }
    return Int(text.trimmingCharacters(in: .whitespacesAndNewlines))
}

private func size(_ value: Int?) throws -> String {
    guard let value, value != 0 else { return "0 B" }
    let units = ["B", "KiB", "MiB", "GiB", "TiB"]
    guard value > 0, value < 1 << 50 else { throw Failure("文件大小越界") }
    let power = (Int.bitWidth - value.leadingZeroBitCount - 1) / 10
    let scale = 1 << (10 * power)
    let rounded = (value * 100 + scale / 2) / scale
    return String(format: "%ld.%02ld ", rounded / 100, rounded % 100) + units[power]
}

private func track(_ row: Object, search: Bool) throws -> Object? {
    let album = row["album"] as? Object
    let file = row["file"] as? Object
    let media = file?["media_mid"] as? String
    if search && (media ?? "").isEmpty { return nil }
    guard let file, let media, let title = row["title"] as? String,
          let id = row["id"], let mid = row["mid"] as? String, search || album != nil else {
        throw Failure("缺少曲目标识、标题或歌单专辑")
    }
    let albumID = album?["mid"] as? String ?? ""
    let albumName = album?["name"] as? String ?? ""
    let singers = row["singer"] as? [Object] ?? []
    let name = singers.compactMap { $0["name"] as? String }.filter { !$0.isEmpty }.joined(separator: "、")
    let entities = ["&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&apos;": "'", "&#039;": "'", "&nbsp;": " "]
    let singer = name.replacing(/&(?:amp|lt|gt|quot|apos|#039|nbsp);/) { entities[String($0.output)]! }
    let coverField = search ? albumID : albumName
    let prefix = "https://y.gtimg.cn/music/photo_new/"
    var image = prefix + "T002R500x500M000" + albumID + ".jpg"
    if coverField.isEmpty || coverField == "空" {
        image = (singers.first?["mid"] as? String).map { prefix + "T001R500x500M000" + $0 + ".jpg" } ?? ""
    }
    var types = [[String: String]](), byType = [String: [String: String]]()
    for (key, type) in [("128mp3", "128k"), ("320mp3", "320k"), ("flac", "flac"), ("hires", "flac24bit")] {
        let bytes = file["size_" + key] as? Int
        // 保留旧版对缺失字段的非零判断及 0 B 显示。
        if bytes == 0 { continue }
        let formatted = try size(bytes)
        types.append(["type": type, "size": formatted])
        byType[type] = ["size": formatted]
    }
    var result: Object = ["songId": id, "songmid": mid, "strMediaMid": media, "name": title, "singer": singer,
                          "source": "tx", "albumName": albumName, "albumMid": albumID, "albumId": albumID,
                          "img": image, "types": types, "_types": byType, "typeUrl": Object()]
    if let t = row["interval"] as? Int, t != 0 {
        result["interval"] = String(format: "%02ld:%02ld", t / 60, t % 60)
    } else {
        result["interval"] = search ? NSNull() as Any : "--/--"
    }
    if search {
        result["edition"] = row["title_extra"]
        result["versionHints"] = [row["name"] ?? NSNull(), row["subtitle"] ?? NSNull()]
        var recording: Object = ["lossless": [file["size_flac"] ?? NSNull(), file["size_hires"] ?? NSNull()]]
        recording["hq"] = file["size_320mp3"]
        result["recordingBytes"] = recording
    } else {
        result["lrc"] = NSNull()
        result["otherSource"] = NSNull()
    }
    return result
}

private func evaluate(_ item: Object) throws -> Any {
    switch item["kind"] as? String {
    case "sign":
        guard let text = item["text"] as? String else { throw Failure("缺少签名原文") }
        return sign(text)
    case "qrc":
        guard let hex = item["hex"] as? String else { throw Failure("缺少密文") }
        return try QRC.parse(hex)
    case "search":
        guard let body = item["body"] as? Object, body["code"] as? Int == 0,
              let req = (body["music.search.SearchCgiService"] ?? body["req"]) as? Object,
              req["code"] as? Int == 0, let data = req["data"] as? Object,
              let total = count((data["meta"] as? Object)?["sum"]), total >= 0 else { throw Failure("搜索响应无效") }
        let song = (data["body"] as? Object)?["song"] as? Object
        let rows = song?["list"] as? [Object] ?? []
        guard total == 0 || !rows.isEmpty else { throw Failure("搜索结果列表缺失") }
        return ["total": total, "list": try rows.compactMap { try track($0, search: true) }]
    case "playlist":
        guard let body = item["body"] as? Object, body["code"] as? Int == 0, body["subcode"] as? Int == 0,
              let cd = (body["cdlist"] as? [Object])?.first, let rows = cd["songlist"] as? [Object] else {
            throw Failure("歌单响应无效")
        }
        var ids = Set<String>()
        let unique = rows.allSatisfy { row in
            guard let id = row["mid"] as? String, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
            return ids.insert(id).inserted
        }
        let complete = ["songnum", "total_song_num"].allSatisfy {
            cd[$0] == nil || cd[$0] is NSNull || count(cd[$0]) == rows.count
        }
        return ["snapshotComplete": unique && complete, "list": try rows.compactMap { try track($0, search: false) }]
    default: throw Failure("未知任务")
    }
}

final class Route {
    var childPID: Int32? { nil }
    func start() throws {}
    func close() throws {}
    func call(_ input: String) throws -> String {
        guard let rows = try JSONSerialization.jsonObject(with: Data(input.utf8)) as? [Object] else {
            throw Failure("任务须为数组")
        }
        let output = try rows.map(evaluate)
        return String(decoding: try JSONSerialization.data(withJSONObject: output), as: UTF8.self)
    }
}
