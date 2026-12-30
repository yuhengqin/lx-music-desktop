import Foundation

public struct LeaderboardInfo: Codable, Sendable, Equatable {
    public let id: String
    public let bangid: String
    public let name: String
    public let source: PlatformID
    public let updateFrequency: String?
}

public struct LeaderboardPage: Codable, Sendable, Equatable {
    public let source: PlatformID
    public let boardId: String
    public let list: [PlatformTrack]
    public let page: Int
    public let limit: Int
    public let total: Int
    public var allPage: Int { pageCount(total, limit) }
}

public struct SongListSort: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let tid: String
}

public struct SongListTag: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let parentId: String?
    public let parentName: String?
    public let source: PlatformID
}

public struct SongListTagsResult: Codable, Sendable, Equatable {
    public let tags: [SongListTag]
    public let hotTag: [SongListTag]
}

public struct SongListSummary: Codable, Sendable, Equatable {
    public let id: String
    public let source: PlatformID
    public let name: String
    public let img: String?
    public let author: String?
    public let desc: String?
    public let playCount: Int?
    public let playCountText: String?
    public let total: Int?
    public let time: String?
}

public struct SongListPage: Codable, Sendable, Equatable {
    public let list: [SongListSummary]
    public let page: Int
    public let limit: Int
    public let total: Int
    public var allPage: Int { pageCount(total, limit) }
}

public struct SongListDetail: Codable, Sendable, Equatable {
    public let info: SongListSummary
    public let list: [PlatformTrack]
    public let page: Int
    public let limit: Int
    public let total: Int
    public let hasVerifiedTotal: Bool
    public var allPage: Int { pageCount(total, limit) }

    public init(info: SongListSummary, list: [PlatformTrack], page: Int, limit: Int, total: Int,
                hasVerifiedTotal: Bool = true) {
        self.info = info
        self.list = list
        self.page = page
        self.limit = limit
        self.total = total
        self.hasVerifiedTotal = hasVerifiedTotal
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            info: try fields.decode(SongListSummary.self, forKey: .info),
            list: try fields.decode([PlatformTrack].self, forKey: .list),
            page: try fields.decode(Int.self, forKey: .page),
            limit: try fields.decode(Int.self, forKey: .limit),
            total: try fields.decode(Int.self, forKey: .total),
            hasVerifiedTotal: try fields.decodeIfPresent(Bool.self, forKey: .hasVerifiedTotal) ?? true
        )
    }
}

public struct MusicComment: Codable, Sendable, Equatable {
    public let id: String
    public let text: String
    public let userName: String
    public let avatar: String?
    /// 保留各平台的时间原文。QQ 按旧版转换为毫秒。
    public let time: String?
    public let timeStr: String?
    public let likedCount: Int?
    public let images: [String]
    public let location: String?
    public let replies: [MusicComment]

    public init(id: String, text: String, userName: String, avatar: String? = nil, time: String? = nil,
                timeStr: String? = nil, likedCount: Int? = nil, images: [String] = [], location: String? = nil,
                replies: [MusicComment] = []) {
        self.id = id
        self.text = text
        self.userName = userName
        self.avatar = avatar
        self.time = time
        self.timeStr = timeStr
        self.likedCount = likedCount
        self.images = images
        self.location = location
        self.replies = replies
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(id: fields.decode(String.self, forKey: .id), text: fields.decode(String.self, forKey: .text),
                      userName: fields.decode(String.self, forKey: .userName), avatar: fields.decodeIfPresent(String.self, forKey: .avatar),
                      time: fields.decodeIfPresent(String.self, forKey: .time), timeStr: fields.decodeIfPresent(String.self, forKey: .timeStr),
                      likedCount: fields.decodeIfPresent(Int.self, forKey: .likedCount),
                      images: fields.decodeIfPresent([String].self, forKey: .images) ?? [],
                      location: fields.decodeIfPresent(String.self, forKey: .location),
                      replies: fields.decode([MusicComment].self, forKey: .replies))
    }
}

public struct CommentPage: Codable, Sendable, Equatable {
    public let source: PlatformID
    public let list: [MusicComment]
    public let page: Int
    public let limit: Int
    public let total: Int
    public var allPage: Int { max(1, pageCount(total, limit)) }
    public let nextCursor: String?
    public let hasMore: Bool
}

func pageCount(_ total: Int, _ limit: Int) -> Int {
    total > 0 && limit > 0 ? (total - 1) / limit + 1 : 0
}

func onlinePlatform(_ value: String) throws -> PlatformID {
    if LegacyPlatformID(rawValue: value) != nil { throw PlatformError.unsupportedLegacyPlatform(value) }
    guard let id = PlatformID(rawValue: value) else { throw PlatformError.invalidResponse("未知平台标识") }
    return id
}

public struct OnlineRequestToken: Sendable, Equatable {
    private let id = UUID()
    public init() {}
}

/// 由各会话在自己的隔离域内同步换代。即使传输层忽略取消，也不能提交旧值或旧错误。
struct OnlineRequest<Value: Sendable>: Sendable {
    private(set) var token = OnlineRequestToken()
    private var task: Task<Value, any Error>?

    mutating func cancel() {
        token = OnlineRequestToken()
        task?.cancel()
        task = nil
    }

    mutating func start(_ load: @escaping @Sendable () async throws -> Value) -> OnlineRequestToken {
        cancel()
        task = Task {
            try Task.checkCancellation()
            return try await load()
        }
        return token
    }

    // 等待期间会话可以换代。错误也必须回到会话核对代次后才能抛出。
    func result() async -> Result<Value, any Error> {
        guard let task else { return .failure(CancellationError()) }
        return await withTaskCancellationHandler {
            await task.result
        } onCancel: {
            task.cancel()
        }
    }

    func accept(_ result: Result<Value, any Error>, for expected: OnlineRequestToken) throws -> Value {
        guard token == expected, !Task.isCancelled, task?.isCancelled == false else { throw CancellationError() }
        return try result.get()
    }
}
