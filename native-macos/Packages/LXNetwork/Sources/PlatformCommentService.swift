import Foundation
import LXDomain

public enum CommentTab: String, Codable, Sendable { case hot, latest }

public struct PlatformCommentService: Sendable {
    private let transport: any PlatformHTTPTransport
    private let bridge: any PlatformJSBridge
    let txLookups = TXCommentLookups()

    public init(transport: any PlatformHTTPTransport = URLSessionPlatformTransport(), bridge: any PlatformJSBridge) {
        self.transport = transport
        self.bridge = bridge
    }

    public func getHotComments(track: PlatformTrack, page: Int = 1, limit: Int = 20,
                               cursor: String? = nil) async throws -> CommentPage {
        try await load(track, tab: .hot, page: PlatformPage(page, limit), cursor: cursor)
    }

    public func getLatestComments(track: PlatformTrack, page: Int = 1, limit: Int = 20,
                                  cursor: String? = nil) async throws -> CommentPage {
        try await load(track, tab: .latest, page: PlatformPage(page, limit), cursor: cursor)
    }

    fileprivate func load(_ track: PlatformTrack, tab: CommentTab, page request: PlatformPage,
                          cursor: String?, offset: Int? = nil, backwards: Bool = false) async throws -> CommentPage {
        let runtime = PlatformRuntime(id: track.source, transport: transport, bridge: bridge)
        let hot = tab == .hot
        let page = request.page
        let limit = request.limit
        let data: LegacyJSON
        let key: String
        let total: Int
        var next: String?
        var hasMore: Bool?
        switch track.source {
        case .kw:
            let sid = try escape(required(track.songmid, "songmid"))
            let type = hot ? "get_rec_comment" : "get_comment"
            data = try await runtime.json("http://ncomment.kuwo.cn/com.s?f=web&type=\(type)&aapiver=1&prod=kwplayer_ar_10.5.2.0" +
                "&digest=15&sid=\(sid)&start=\(request.offset)&msgflag=1&count=\(limit)&newver=3&uid=0",
                headers: ["User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9;)"])
            try data.success()
            key = hot ? "hot_comments" : "comments"
            total = try data.countValue(key + "_counts")
        case .kg:
            let hash = try escape(required(track.hash, "hash"))
            let time = Int64(Date.now.timeIntervalSince1970 * 1000)
            let params = "dfid=0&mid=16249512204336365674023395779019&clienttime=\(time)&uuid=0&extdata=\(hash)" +
                "&appid=1005&code=fc4be23b4e972707f36b8a828a93ba8a&schash=\(hash)&clientver=11409&p=\(page)" +
                "&clienttoken=&pagesize=\(limit)&ver=10&kugouid=0"
            let sign = try await KGPlatformAdapter(transport: transport, bridge: bridge).signatureParams(params)
            let path = hot ? "topliked" : "newest"
            data = try await runtime.json("http://m.comment.service.kugou.com/r/v1/rank/\(path)?\(params)&signature=\(sign)",
                headers: ["User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/107.0.0.0 Safari/537.36"])
            try data.success("err_code", "0")
            total = try data.countValue("count")
            key = "list"
        case .tx:
            let id: String
            if let number = track.songId, !number.isEmpty { id = number }
            else {
                id = try await txLookups.songID(track, adapter: TXPlatformAdapter(transport: transport, bridge: bridge))
                try Task.checkCancellation()
            }
            if hot {
                let payload = try jsonData([
                    "comm": ["cv": 4747474, "ct": 24, "format": "json", "inCharset": "utf-8", "outCharset": "utf-8",
                             "notice": 0, "platform": "yqq.json", "needNewCode": 1, "uin": 0],
                    "req": ["module": "music.globalComment.CommentRead", "method": "GetHotCommentList",
                            "param": ["BizType": 1, "BizId": id, "LastCommentSeqNo": "", "PageSize": limit,
                                      "PageNum": page - 1, "HotType": 1, "WithAirborne": 0, "PicEnable": 1]]
                ])
                let body = try await runtime.json("https://u.y.qq.com/cgi-bin/musicu.fcg", headers: [
                    "Content-Type": "application/json", "Referer": "https://y.qq.com/", "Origin": "https://y.qq.com"
                ], body: payload)
                try body.success("code", "0")
                let req = try body.field("req")
                try req.success("code", "0")
                data = try req.field("data").field("CommentList")
                total = try data.countValue("Total")
                key = "Comments"
            } else {
                let form = formData(["uin": "0", "format": "json", "cid": "205360772", "reqtype": "2", "biztype": "1",
                                     "topid": id, "cmd": "8", "needmusiccrit": "1", "pagenum": String(page - 1), "pagesize": String(limit)])
                let body = try await runtime.json("http://c.y.qq.com/base/fcgi-bin/fcg_global_comment_h5.fcg",
                    headers: ["Content-Type": "application/x-www-form-urlencoded"], body: form)
                try body.success("code", "0")
                data = try body.field("comment")
                total = try data.countValue("commenttotal")
                key = "commentlist"
            }
        case .wy:
            let rid = try "R_SO_4_" + required(track.songmid, "songmid")
            let now = Int64(Date.now.timeIntervalSince1970 * 1000)
            if hot {
                data = try await runtime.wyRequest("/v1/resource/hotcomments/" + escape(rid), jsonData([
                    "rid": rid, "limit": limit, "offset": request.offset, "beforeTime": cursor ?? String(now)
                ]))
                key = "hotComments"
                total = try data.countValue("total")
            } else {
                var parameters: [String: Any] = [
                    "cursor": now, "offset": offset ?? (cursor == nil ? request.offset : 0),
                    "orderType": backwards ? 0 : 1, "pageNo": page, "pageSize": limit, "rid": rid, "threadId": rid
                ]
                if let cursor { parameters["cursor"] = try required(cursor, "cursor") }
                let body = try await runtime.wyRequest("/comment/resource/comments/get", jsonData(parameters))
                data = try body.field("data")
                key = "comments"
                total = try data.countValue("totalCount")
                next = data["cursor"]?.scalar
            }
            if case .boolean(let value) = data["hasMore"]?.value { hasMore = value }
        case .mg:
            let song: String
            if let id = track.songId, !id.isEmpty { song = id }
            else if track.songmid != track.copyrightId { song = try required(track.songmid, "songmid") }
            else {
                let detail = try await MGPlatformAdapter(transport: transport, bridge: bridge).getMusicInfo(track)
                song = try required(detail.songId, "songId")
            }
            if !hot && page > 1 { _ = try required(cursor, "commentId") }
            let args = hot ? "queryType=2&hotCommentStart=\(request.offset)" : "queryType=1&commentId=\(escape(cursor ?? ""))"
            let body = try await runtime.json("https://app.c.nf.migu.cn/MIGUM3.0/user/comment/stack/v1.0?pageSize=\(limit)" +
                "&resourceId=\(escape(song))&resourceType=2&\(args)", headers: mgHeaders)
            try body.success("code", "000000")
            data = try body.field("data")
            key = hot ? "hotComments" : "comments"
            total = try data.countValue(hot ? "cfgHotCount" : "commentNums")
        }
        let more = hasMore ?? (page < pageCount(total, limit))
        let rows = try request.items(data[key], total: total, key: key)
        let op = hot && track.source == .tx ? "hotComments" : "comments"
        let list: [MusicComment] = try await runtime.decode(op, data[key]?.elements == nil ? Data("[]".utf8) : data.field(key).bytes)
        guard list.count == rows.count else { throw PlatformError.invalidResponse("评论数量不一致") }
        if !hot && more && (track.source == .mg || track.source == .wy) {
            if track.source == .mg { next = list.last?.id }
            guard let next, !next.isEmpty, next != cursor else { throw PlatformError.invalidResponse("评论游标缺失或未前进") }
        }
        return CommentPage(source: track.source, list: list, page: page, limit: limit, total: total,
                           nextCursor: next, hasMore: more)
    }
}

/// 热评与最新只共享在途的歌曲编号查询。最后一个等待者离开时取消底层请求。
actor TXCommentLookups {
    private struct Lookup {
        let token: UUID
        let task: Task<Void, Never>
        var waiters: [UUID: CheckedContinuation<String, any Error>] = [:]
    }

    private var pending = [String: Lookup]()

    func waiterCount(for mid: String) -> Int { pending[mid]?.waiters.count ?? 0 }

    func songID(_ track: PlatformTrack, adapter: TXPlatformAdapter) async throws -> String {
        let mid = try required(track.songmid, "songmid")
        let waiter = UUID()
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                if pending[mid] == nil {
                    let task = Task {
                        let result: Result<String, any Error>
                        do {
                            let detail = try await adapter.getMusicInfo(track)
                            result = .success(try required(detail.songId, "songId"))
                        } catch { result = .failure(error) }
                        guard pending[mid]?.token == waiter, let lookup = pending.removeValue(forKey: mid) else { return }
                        for callback in lookup.waiters.values { callback.resume(with: result) }
                    }
                    pending[mid] = Lookup(token: waiter, task: task)
                }
                pending[mid]?.waiters[waiter] = continuation
            }
        } onCancel: {
            Task { await self.cancel(mid, waiter: waiter) }
        }
    }

    private func cancel(_ mid: String, waiter: UUID) {
        guard let callback = pending[mid]?.waiters.removeValue(forKey: waiter) else { return }
        if waiterCount(for: mid) == 0 { pending.removeValue(forKey: mid)?.task.cancel() }
        callback.resume(throwing: CancellationError())
    }
}

public actor CommentSession {
    private struct Query: Sendable {
        let track: PlatformTrack
        let tab: CommentTab
        let page: PlatformPage
        var cursor: String?
        var offset: Int?
        var backwards = false

        var song: String {
            if track.source == .mg, let id = track.songId, !id.isEmpty { return id }
            return track.source == .kg ? track.hash ?? track.songmid : track.songmid
        }
    }

    private let service: PlatformCommentService
    private var request = OnlineRequest<CommentPage>()
    private var active: Query?
    private var lastSuccess: Query?
    private var mgPosition: (song: String, limit: Int, cursors: [Int: String])?
    public private(set) var current: CommentPage?
    public private(set) var failedPage: Int?

    public init(service: PlatformCommentService) { self.service = service }

    @discardableResult
    public func load(track: PlatformTrack, tab: CommentTab, page: Int = 1, limit: Int = 20,
                     cursor: String? = nil) async throws -> CommentPage {
        let target = try PlatformPage(page, limit)
        var query = Query(track: track, tab: tab, page: target, cursor: cursor)
        if active?.track.source != track.source || active?.song != query.song || active?.tab != tab {
            current = nil
            lastSuccess = nil
        }
        if track.source == .wy, tab == .latest, cursor == nil, page > 1, let current, current.limit == limit {
            if page == current.page, let lastSuccess { query = lastSuccess }
            else if let next = current.nextCursor {
                query.cursor = next
                query.backwards = page < current.page
                query.offset = (abs(current.page - page) - 1) * limit
            }
        }
        return try await run(query)
    }

    @discardableResult
    public func retry() async throws -> CommentPage {
        guard failedPage != nil, let active else { throw PlatformError.invalidResponse("没有需要重试的评论页") }
        return try await run(active)
    }

    @discardableResult
    public func refresh() async throws -> CommentPage {
        guard let active else { throw PlatformError.invalidResponse("评论已关闭") }
        return try await load(track: active.track, tab: active.tab, limit: active.page.limit)
    }

    public func close() {
        request.cancel()
        current = nil
        active = nil
        lastSuccess = nil
        failedPage = nil
        mgPosition = nil
    }

    private func run(_ query: Query) async throws -> CommentPage {
        active = query
        failedPage = nil
        let token = request.start { try await self.fetch(query) }
        do {
            let outcome = await request.result()
            let response = try request.accept(outcome, for: token)
            current = response
            lastSuccess = query
            if query.track.source != .mg || query.tab != .latest { mgPosition = nil }
            return response
        } catch {
            guard request.token == token else { throw CancellationError() }
            if !(error is CancellationError), error as? PlatformError != .cancelled { failedPage = query.page.page }
            throw error
        }
    }

    private func fetch(_ query: Query) async throws -> CommentPage {
        guard query.track.source == .mg, query.tab == .latest else {
            return try await service.load(query.track, tab: query.tab, page: query.page,
                                          cursor: query.cursor, offset: query.offset, backwards: query.backwards)
        }
        let target = query.page.page
        var start = target
        // 先在本次查询内准备游标，失败的刷新、切歌或页宽试探不破坏上一份成功位置。
        var cursors = [Int: String]()
        if target > 1, let position = mgPosition, position.song == query.song, position.limit == query.page.limit {
            cursors = position.cursors
        }
        if target > 1 && query.cursor == nil {
            guard let known = cursors.keys.filter({ $0 <= target && target - $0 < 10 }).max() else {
                throw PlatformError.invalidResponse("没有可用的咪咕评论游标，请先加载较近的页")
            }
            start = known
        }
        for number in start...target {
            try Task.checkCancellation()
            let page = try PlatformPage(number, query.page.limit)
            let value = try await service.load(query.track, tab: .latest, page: page,
                                               cursor: query.cursor ?? cursors[number])
            try Task.checkCancellation()
            let next = value.hasMore ? value.nextCursor : nil
            if number < Int.max && cursors[number + 1] != next {
                cursors = cursors.filter { $0.key <= number }
                cursors[number + 1] = next
            }
            mgPosition = (query.song, query.page.limit, cursors)
            if number == target { return value }
            if next == nil { break }
        }
        throw PlatformError.invalidResponse("咪咕评论已到末页")
    }
}
