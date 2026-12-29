import Foundation

public enum PlatformFindMusic {
    public static let matchToleranceSeconds = 5
    public static let versionChars = [
        "instrumental", "inst", "karaoke", "backing track", "minus one", "minus vocal", "no vocal",
        "off vocal", "vocal removed", "伴奏", "伴唱", "卡拉ok", "纯音乐", "无人声",
        "去人声", "消音", "オフボーカル", "インスト", "반주", "노래방", "live",
        "concert", "tour", "festival", "stage", "session", "现场", "演唱会",
        "巡演", "音乐会", "ライブ", "공연", "라이브", "cover", "tribute",
        "rendition", "remake", "翻唱", "致敬", "改编", "カバー", "커버",
        "remix", "mix", "club", "dance", "extended", "house", "edm",
        "dj", "dub", "trap", "混音", "重混", "电音", "リミックス",
        "리믹스", "acoustic", "unplugged", "stripped", "原声", "不插电", "アコースティック",
        "어쿠스틱", "demo", "小样", "试听", "デモ", "데모", "slowed",
        "slowed reverb", "sped up", "speed up", "nightcore", "慢速", "加速", "变速",
        "ナイトコア", "piano", "guitar", "orchestra", "symphony", "violin", "钢琴",
        "吉他", "管弦乐", "小提琴", "ピアノ", "ギター", "피아노", "기타",
    ]

    public typealias Search = @Sendable (PlatformID, String, Int) async throws -> [PlatformTrack]

    /// 本地歌曲没有在线来源，不需要虚构平台或歌曲编号。
    public struct Query: Sendable {
        public let name: String
        public let singer: String
        public let albumName: String?
        public let interval: String?
        public let source: PlatformID?

        public init(name: String, singer: String = "", albumName: String? = nil, interval: String? = nil,
                    source: PlatformID? = nil) {
            self.name = name
            self.singer = singer
            self.albumName = albumName
            self.interval = interval
            self.source = source
        }

        init(_ track: PlatformTrack) {
            self.init(name: track.name, singer: track.singer, albumName: track.albumName,
                      interval: track.interval, source: track.source)
        }
    }

    public static func find(_ track: PlatformTrack, targetSource: PlatformID? = nil,
                            search: @escaping Search) async throws -> [PlatformTrack] {
        try await find(Query(track), targetSource: targetSource, search: search)
    }

    public static func find(_ track: Query, targetSource: PlatformID? = nil,
                            search: @escaping Search) async throws -> [PlatformTrack] {
        try Task.checkCancellation()
        let sources = targetSource.map { [$0] } ?? PlatformID.allCases.filter { $0 != track.source }
        let query = (trim(track.name) + " " + track.singer).trimmingCharacters(in: whitespace)
        let lists = try await withThrowingTaskGroup(of: (Int, [PlatformTrack]).self) { group in
            for (index, source) in sources.enumerated() {
                group.addTask {
                    do {
                        let candidates = try await search(source, query, 25)
                        try Task.checkCancellation()
                        return (index, candidates)
                    } catch is CancellationError { throw CancellationError() }
                    catch PlatformError.cancelled { throw CancellationError() }
                    catch {
                        try Task.checkCancellation()
                        return (index, [])
                    }
                }
            }
            var lists = Array(repeating: [PlatformTrack](), count: sources.count)
            for try await (index, list) in group { lists[index] = list }
            return lists
        }
        try Task.checkCancellation()
        return match(track, lists: lists)
    }

    private static let whitespace = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{feff}"))
    private static let ignored = whitespace.union(CharacterSet(charactersIn: #"'.,，&"、()（）`~-<>|/][!！"#))
    private static let separators = CharacterSet(charactersIn: "、&;；/,，|")

    private static func trim(_ value: String) -> String { value.trimmingCharacters(in: whitespace) }

    static func sortSingle(_ singer: String) -> String {
        singer.components(separatedBy: separators).sorted {
            $0.compare($1, locale: Locale(identifier: "en_US")) == .orderedAscending
        }.joined(separator: "、")
    }

    static func filterStr(_ text: String) -> String {
        text.components(separatedBy: ignored).joined()
    }

    // 沿用 parseInt，非数字标记得到 NaN。匹配时模拟 JS 对 0、NaN 的短路规则。
    static func getIntv(_ interval: String?) -> Double {
        guard let interval, !interval.isEmpty else { return 0 }
        var result = 0.0
        var unit = 1.0
        for part in interval.components(separatedBy: ":").reversed() {
            let value = trim(part)
            let sign = value.hasPrefix("-") ? -1.0 : 1.0
            let number = value.dropFirst(value.hasPrefix("+") || value.hasPrefix("-") ? 1 : 0)
            let digits = number.prefix { $0.isASCII && $0.isNumber }
            guard let seconds = Double(digits) else { return .nan }
            result += sign * seconds * unit
            unit *= 60
        }
        return result
    }

    private struct Candidate {
        let interval: String?
        let name: String
        let singer: String
        let album: String
        let seconds: Double

        init(_ value: Query, original: Bool = false) {
            interval = value.interval
            func normalized(_ input: String) -> String {
                original ? filterStr(input).lowercased() : filterStr(input.lowercased())
            }
            name = normalized(value.name)
            singer = normalized(sortSingle(value.singer))
            album = normalized(value.albumName ?? "")
            seconds = getIntv(value.interval)
        }

        func accepts(_ other: Candidate) -> Bool {
            let lhs = seconds == 0 || seconds.isNaN ? other.seconds : seconds
            let rhs = other.seconds == 0 || other.seconds.isNaN ? seconds : other.seconds
            return abs(lhs - rhs) <= Double(matchToleranceSeconds)
        }

        func includesName(_ other: Candidate) -> Bool {
            (name.isEmpty || other.name.isEmpty || name.contains(other.name) || other.name.contains(name))
                && versionChars.allSatisfy { name.contains($0) == other.name.contains($0) }
        }

        func includesSinger(_ other: Candidate) -> Bool {
            singer.isEmpty || other.singer.isEmpty || singer.contains(other.singer) || other.singer.contains(singer)
        }

        func rank(_ other: Candidate) -> Int {
            let sameName = name == other.name
            let sameSinger = singer == other.singer
            let sameAlbum = album == other.album
            let sameTime = interval == other.interval
            if sameSinger && sameName && sameTime { return 1 }
            if sameSinger && sameName && sameAlbum { return 2 }
            if sameSinger && sameName { return 3 }
            if sameName && sameTime { return 4 }
            if sameSinger && sameTime { return 5 }
            if sameTime { return 6 }
            if sameName { return 7 }
            if sameSinger { return 8 }
            if sameAlbum { return 9 }
            return 10
        }
    }

    // 每个平台只取三轮中最先命中的一首。同级保持平台枚举顺序，与请求完成先后无关。
    static func match(_ track: PlatformTrack, lists: [[PlatformTrack]]) -> [PlatformTrack] {
        match(Query(track), lists: lists)
    }

    private static func match(_ track: Query, lists: [[PlatformTrack]]) -> [PlatformTrack] {
        let target = Candidate(track, original: true)
        let matches = lists.compactMap { list -> (track: PlatformTrack, rank: Int)? in
            let items = list.compactMap { item -> (track: PlatformTrack, value: Candidate)? in
                var copy = item
                copy.name = trim(item.name)
                copy.singer = trim(item.singer)
                let value = Candidate(Query(copy))
                return target.accepts(value) ? (copy, value) : nil
            }
            let chosen = items.first { $0.value.name == target.name && target.includesSinger($0.value) }
                ?? items.first { $0.value.singer == target.singer && target.includesName($0.value) }
                ?? items.first {
                    (target.album.isEmpty || target.album == $0.value.album)
                        && target.includesSinger($0.value) && target.includesName($0.value)
                }
            return chosen.map { ($0.track, target.rank($0.value)) }
        }
        return matches.sorted { $0.rank < $1.rank }.map(\.track)
    }
}
