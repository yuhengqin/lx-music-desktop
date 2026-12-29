import Foundation

public protocol PlatformAdapter: Sendable {
    var platform: PlatformID { get }
    func searchMusic(_ query: String, page: Int, limit: Int?) async throws -> PlatformSearchPage
    func tipSearch(_ query: String) async throws -> [String]
    func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric
    func getPic(_ track: PlatformTrack) async throws -> URL
    func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack
    func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo
    func getMusicDetailPageUrl(_ track: PlatformTrack) throws -> URL
    func getSourceDetail(_ track: PlatformTrack) throws -> PlatformSourceDetail
}

public extension PlatformAdapter {
    func tipSearch(_ query: String) async throws -> [String] {
        throw PlatformError.unsupportedAction(platform, .tipSearch)
    }

    func getSourceDetail(_ track: PlatformTrack) throws -> PlatformSourceDetail {
        try PlatformSourceDetail(track: track, url: getMusicDetailPageUrl(track))
    }

    func getMusicDetailPageUrl(_ track: PlatformTrack) throws -> URL {
        guard track.source == platform else { throw PlatformError.invalidResponse("歌曲与来源平台不一致") }
        let mid = try escape(required(track.songmid, "songmid"))
        switch platform {
        case .kw: return try platformURL("http://www.kuwo.cn/play_detail/\(mid)")
        case .kg:
            let hash = try escape(required(track.hash, "hash"))
            let album = try escape(required(track.albumId, "albumId"))
            return try platformURL("https://www.kugou.com/song/#hash=\(hash)&album_id=\(album)")
        case .tx: return try platformURL("https://y.qq.com/n/yqq/song/\(mid).html")
        case .wy: return try platformURL("https://music.163.com/#/song?id=\(mid)")
        case .mg:
            let copyright = try escape(required(track.copyrightId, "copyrightId"))
            return try platformURL("http://music.migu.cn/v3/music/song/\(copyright)")
        }
    }
}

public struct PlatformService: Sendable {
    private let transport: any PlatformHTTPTransport
    private let bridge: any PlatformJSBridge

    public init(transport: any PlatformHTTPTransport = URLSessionPlatformTransport(), bridge: any PlatformJSBridge) {
        self.transport = transport
        self.bridge = bridge
    }

    /// 旧数据从字符串入口分派。历史来源可识别，但不进入现役平台枚举和扇出搜索。
    public func adapter(for id: String, action: PlatformAction) throws -> any PlatformAdapter {
        if LegacyPlatformID(rawValue: id) != nil { throw PlatformError.unsupportedLegacyPlatform(id) }
        guard let platform = PlatformID(rawValue: id) else { throw PlatformError.invalidResponse("未知平台标识") }
        guard platform.supports(action) else { throw PlatformError.unsupportedAction(platform, action) }
        return adapter(for: platform)
    }

    public func adapter(for id: PlatformID) -> any PlatformAdapter {
        switch id {
        case .kw: KWPlatformAdapter(transport: transport, bridge: bridge)
        case .kg: KGPlatformAdapter(transport: transport, bridge: bridge)
        case .tx: TXPlatformAdapter(transport: transport, bridge: bridge)
        case .wy: WYPlatformAdapter(transport: transport, bridge: bridge)
        case .mg: MGPlatformAdapter(transport: transport, bridge: bridge)
        }
    }

    public func searchMusic(_ platform: PlatformID, query: String, page: Int = 1,
                            limit: Int? = nil) async throws -> PlatformSearchPage {
        try await adapter(for: platform).searchMusic(query, page: page, limit: limit)
    }

    public func tipSearch(_ platform: PlatformID, query: String) async throws -> [String] {
        try await adapter(for: platform).tipSearch(query)
    }

    public func getLyric(_ track: PlatformTrack) async throws -> PlatformLyric {
        try await adapter(for: track.source).getLyric(track)
    }

    public func getPic(_ track: PlatformTrack) async throws -> URL {
        try await adapter(for: track.source).getPic(track)
    }

    public func getMusicInfo(_ track: PlatformTrack) async throws -> PlatformTrack {
        try await adapter(for: track.source).getMusicInfo(track)
    }

    public func getAlbumInfo(_ track: PlatformTrack) async throws -> PlatformAlbumInfo {
        try await adapter(for: track.source).getAlbumInfo(track)
    }

    public func getSourceDetail(_ track: PlatformTrack) throws -> PlatformSourceDetail {
        try adapter(for: track.source).getSourceDetail(track)
    }

    public func getMusicDetailPageUrl(_ track: PlatformTrack) throws -> URL {
        try adapter(for: track.source).getMusicDetailPageUrl(track)
    }

    public func findMusic(_ track: PlatformTrack, targetSource: PlatformID? = nil) async throws -> [PlatformTrack] {
        try await findMusic(PlatformFindMusic.Query(track), targetSource: targetSource)
    }

    public func findMusic(_ input: PlatformFindMusic.Query, targetSource: PlatformID? = nil) async throws -> [PlatformTrack] {
        try await PlatformFindMusic.find(input, targetSource: targetSource) { platform, query, limit in
            if targetSource == .wy {
                return try await WYPlatformAdapter(transport: transport, bridge: bridge).searchForMatch(query, limit: limit)
            }
            return try await searchMusic(platform, query: query, limit: limit).list
        }
    }
}
