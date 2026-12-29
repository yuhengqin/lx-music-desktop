import Foundation

// SQLite 的 TEXT 主键按 UTF-8 字节比较，不能用 Swift 字符串的规范等价规则去重。
struct LibraryKey: Hashable, Codable, Sendable {
    let value: String

    init(_ value: String) { self.value = value }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.value.utf8.elementsEqual(rhs.value.utf8)
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(Data(value.utf8))
    }

    init(from decoder: any Decoder) throws {
        try self.init(decoder.singleValueContainer().decode(String.self))
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(value)
    }
}

struct LibraryRevisionTracker {
    // 每个入口至多编辑一张歌单的内容。目录内部调位不影响其余歌单的内容版本。
    struct Change {
        let listId: String?
        var directory = false
        var rewrite = false
        var verifiedCount: Int?

        static var directoryOnly: Self { Self(listId: nil, directory: true) }
        static func identity(_ id: String) -> Self { Self(listId: id, directory: true, rewrite: true) }
    }

    private let session = UUID().uuidString + "/"
    private var sequence: UInt64 = 0
    private var initial: String
    private(set) var library: String
    private(set) var directory: String
    private var versions: [LibraryKey: (version: String, order: String)] = [:]

    init() {
        initial = session + "0"
        library = initial
        directory = initial
    }

    func version(_ id: String) -> String { versions[LibraryKey(id)]?.version ?? initial }
    func order(_ id: String) -> String { versions[LibraryKey(id)]?.order ?? initial }

    mutating func publish(_ change: Change) {
        sequence += 1
        let current = session + String(sequence)
        if change.directory { directory = current }
        if change.listId != "temp" { library = current }
        if let id = change.listId {
            versions[LibraryKey(id)] = (current, change.rewrite ? current : order(id))
        }
    }

    // 其他连接提交时无法可靠分类，保守地使所有旧坐标和版本失效。
    mutating func invalidateAll() {
        sequence += 1
        initial = session + String(sequence)
        library = initial
        directory = initial
        versions.removeAll()
    }
}
