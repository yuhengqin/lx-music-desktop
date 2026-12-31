import Foundation

public enum SongListLinkError: Error, Equatable, Sendable, LocalizedError {
    case invalid, wrongSource, kugouID, kugouConcept, privateLink, redirect

    public var errorDescription: String? {
        switch self {
        case .invalid: "歌单链接或编号格式无效"
        case .wrongSource: "歌单链接与所选来源不匹配"
        case .kugouID: "酷狗不支持纯歌单编号，请粘贴普通版分享链接或输入带“酷狗码”前缀的分享码"
        case .kugouConcept: "酷狗概念版链接不受支持，请使用普通版分享链接"
        case .privateLink: "此入口不接受带登录凭据的私人歌单链接"
        case .redirect: "短链未返回有效的同平台歌单地址"
        }
    }
}

struct KGLinkIdentity: Equatable, Sendable {
    var specialID: String?
    var chain: String?
    var gcid: String?
}

public struct ExternalSongListLink: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        case identifier, shortLink, kugouCode(String), kugouShare, bodian
    }

    public let source: PlatformID
    public let input: String
    public let id: String
    public let kind: Kind
    private var redirected = false
    private(set) var kugouRoute: URLComponents?
    private(set) var kugouIdentity = KGLinkIdentity()
    struct BodianList: Equatable, Sendable {
        let id: String
        let source: String
        let user: String?
    }
    private(set) var bodian: BodianList?

    public static func parse(source: String, input: String) throws -> Self {
        try parse(source: onlinePlatform(source), input: input)
    }

    public static func parse(source: PlatformID, input: String) throws -> Self {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.utf16.count <= 4096 else { throw SongListLinkError.invalid }
        func link(_ id: String, _ kind: Kind = .identifier) -> Self {
            Self(source: source, input: input, id: id, kind: kind)
        }
        if text.contains("###") { throw SongListLinkError.privateLink }
        if text.utf8.allSatisfy({ (48...57).contains($0) }) {
            guard source != .kg else { throw SongListLinkError.kugouID }
            guard text.isOnlineNumber else { throw SongListLinkError.invalid }
            return link(text)
        }
        if let code = text.firstGroup(#"^(?:酷狗码|[Kk][Gg][Cc][Oo][Dd][Ee])\s*[:：]?\s*([0-9]+)$"#) {
            guard source == .kg else { throw SongListLinkError.wrongSource }
            return link("酷狗码:" + code, .kugouCode(code))
        }
        // 允许普通版复制出的分享文案，只提取其中一个完整地址。
        let address = text.firstGroup(#"(?:^|\s)(https?://[^\s]+)\s*$"#) ?? text
        guard !address.contains("\\"), !address.contains(where: \.isWhitespace),
              let url = try? platformURL(address), url.port == nil, let host = url.host?.lowercased(),
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw SongListLinkError.invalid }
        func belongs(_ domain: String) -> Bool { host == domain || host.hasSuffix("." + domain) }
        let actual: PlatformID
        if belongs("kuwo.cn") { actual = .kw }
        else if belongs("kugou.com") { actual = .kg }
        else if belongs("y.qq.com") || host == "url.cn" || host == "qm.qq.com" { actual = .tx }
        else if belongs("music.163.com") || belongs("163cn.tv") { actual = .wy }
        else if belongs("migu.cn") { actual = .mg }
        else { throw SongListLinkError.invalid }
        guard actual == source else { throw SongListLinkError.wrongSource }
        let (fragment, replacePath) = try Self.parseFragment(parts.percentEncodedFragment, source: source)
        let path = (replacePath ? fragment?.path : nil) ?? parts.path
        // 同一平台可能同时带外层路径、查询和片段路由。只在已识别的歌单入口合并其身份字段。
        func parameter(_ names: [String], pathPattern: String? = nil) throws -> String? {
            var result: String?
            func accept(_ value: String) throws {
                if let result, result != value { throw incompleteOnlineList }
                result = value
            }
            for route in [parts, fragment].compactMap({ $0 }) {
                if let pathPattern, let value = route.path.firstGroup(pathPattern) { try accept(value) }
                var seen = Set<String>()
                for item in route.queryItems ?? [] where names.contains(item.name) {
                    guard seen.insert(item.name).inserted, let value = item.value, value.isOnlineNumber else {
                        throw SongListLinkError.invalid
                    }
                    try accept(value)
                }
            }
            return result
        }
        func playlistID(_ pathPattern: String, queryPath: String? = nil, keys: [String]) throws -> String? {
            guard path.firstGroup(pathPattern) != nil ||
                    queryPath.map({ path.range(of: $0, options: .regularExpression) != nil }) == true else { return nil }
            return try parameter(keys, pathPattern: pathPattern)
        }
        let short = path.firstGroup(#"^/(?:s/)?([a-zA-Z0-9_-]+)/?$"#) != nil
        switch source {
        case .kw:
            let pattern = #"/playlist(?:_detail)?/([1-9]\d*)/?$"#
            if path.contains("/bodian/") {
                guard let id = try parameter(["playlistId"], pathPattern: pattern),
                      let kind = try parameter(["source"]), ["4", "5"].contains(kind) else { throw SongListLinkError.invalid }
                var result = link(address, .bodian)
                result.bodian = try BodianList(id: id, source: kind, user: kind == "5" ? parameter(["uid"]) : nil)
                return result
            }
            if let id = try playlistID(pattern, keys: ["pid", "playlistId", "playlistid", "id"]) { return link(id) }
            if short && (host == "t.kuwo.cn" || path.hasPrefix("/s/")) { return link(address, .shortLink) }
        case .kg:
            // 片段路由与外层查询共同约束同一歌单。保留原始收藏键，实际请求只用此处解析的路径和参数。
            let (route, identity) = try kugouShareRoute(parts, fragment: fragment, replacePath: replacePath)
            let items = route.queryItems ?? []
            let fragPath = replacePath ? (fragment?.path ?? "") : ""
            let conceptHosts = ["gn", "gainian", "concept", "kgconcept", "kg-concept"]
            let conceptPath = (parts.path + "/" + fragPath).lowercased().split(separator: "/").contains {
                ["concept", "concept.html", "kgconcept", "gainian", "概念版"].contains($0)
            }
            let conceptApp = items.contains { item in
                let name = item.name.lowercased()
                let value = item.value?.lowercased() ?? ""
                return (name == "appid" && value == "3116") ||
                    (["appname", "app"].contains(name) && ["kg_lite", "concept", "kgconcept", "gainian", "概念版"].contains(value))
            }
            if conceptHosts.contains(where: { belongs($0 + ".kugou.com") }) || conceptPath || conceptApp {
                throw SongListLinkError.kugouConcept
            }
            let shareKeys = ["chain"] + KGListValidation.globalKeys
            if let id = route.kugouSpecialID, identity.specialID == id, identity.chain == nil, identity.gcid == nil,
               !items.contains(where: { ["specialid", "listid"].contains($0.name) || shareKeys.contains($0.name) }) {
                return link("id_" + id)
            }
            let routePath = route.path
            if items.contains(where: { shareKeys.contains($0.name) }) ||
                route.kugouSpecialID != nil || identity.specialID != nil || identity.chain != nil || identity.gcid != nil ||
                routePath.range(of: #"/(?:share/\w+\.html|songlist/[\w-]+/?|(?:[^/]+/)*zlist\.html)$"#, options: .regularExpression) != nil {
                var result = link(address, .kugouShare)
                result.kugouRoute = route
                result.kugouIdentity = identity
                return result
            }
            if short && (host.range(of: #"^t\d*\.kugou\.com$"#, options: .regularExpression) != nil ||
                         routePath.hasPrefix("/s/")) { return link(address, .shortLink) }
        case .tx:
            if let id = try playlistID(#"/(?:playlist|playsquare)/([1-9]\d*)(?:\.html)?/?$"#,
                queryPath: #"/(?:taoge|playlist|playsquare)(?:\.html)?/?$"#, keys: ["id", "disstid", "dissid"]) { return link(id) }
            if short && (path.hasPrefix("/s/") || host == "url.cn") || path == "/base/fcgi-bin/u" {
                return link(address, .shortLink)
            }
        case .wy:
            if let id = try playlistID(#"/playlist/([1-9]\d*)(?:/\d+/.*|/?)$"#,
                queryPath: #"/playlist(?:/|Detail)?$"#, keys: ["id", "playlistId"]) { return link(id) }
            if short && (belongs("163cn.tv") || path.hasPrefix("/s/")) { return link(address, .shortLink) }
        case .mg:
            if let id = try playlistID(#"/playlist/([1-9]\d*)/?$"#,
                queryPath: #"/playlist(?:/index\.html)?/?$"#, keys: ["playlistId", "id"]) { return link(id) }
            if short && (host == "c.migu.cn" || path.hasPrefix("/s/")) { return link(address, .shortLink) }
        }
        throw SongListLinkError.invalid
    }

    private static func parseFragment(_ rawFragment: String?, source: PlatformID) throws -> (URLComponents?, Bool) {
        guard let rawFragment, !rawFragment.isEmpty else { return (nil, false) }
        let identityPrefixes = source == .kg
            ? ["chain=", "listid=", "specialid=", "global_collection_id=", "global_specialid="]
            : ["id=", "playlistId=", "source="]
        if rawFragment.hasPrefix("/") {
            guard let parsed = URLComponents(string: rawFragment), parsed.host == nil, parsed.scheme == nil else {
                throw SongListLinkError.invalid
            }
            return (parsed, true)
        }
        if rawFragment.hasPrefix("?") {
            guard let parsed = URLComponents(string: "/" + rawFragment), parsed.host == nil, parsed.scheme == nil else {
                throw SongListLinkError.invalid
            }
            return (parsed, false)
        }
        if rawFragment.contains("="), identityPrefixes.contains(where: rawFragment.contains) {
            guard let parsed = URLComponents(string: "/?" + rawFragment), parsed.host == nil, parsed.scheme == nil else {
                throw SongListLinkError.invalid
            }
            return (parsed, false)
        }
        return (nil, false)
    }

    private static func kugouShareRoute(
        _ outer: URLComponents, fragment: URLComponents?, replacePath: Bool
    ) throws -> (route: URLComponents, identity: KGLinkIdentity) {
        var route = outer
        guard fragment?.host == nil, fragment?.scheme == nil else { throw SongListLinkError.invalid }
        func merge(_ lhs: String?, _ rhs: String?, numeric: Bool = false) throws -> String? {
            let left = try numeric ? lhs.map(KGListValidation.normalizedNumericID) : lhs
            let right = try numeric ? rhs.map(KGListValidation.normalizedNumericID) : rhs
            if let left, let right, left != right { throw incompleteOnlineList }
            return left ?? right
        }
        let outerSpecial = outer.kugouSpecialID
        let outerChain = outer.kugouPathChain
        let outerGCID = outer.kugouPathGCID
        let fragSpecial = replacePath ? fragment?.kugouSpecialID : nil
        let fragChain = replacePath ? fragment?.kugouPathChain : nil
        let fragGCID = replacePath ? fragment?.kugouPathGCID : nil
        var specialID = try merge(outerSpecial, fragSpecial, numeric: true)
        var chain = try merge(outerChain, fragChain)
        let gcid = try merge(outerGCID, fragGCID)
        if replacePath, let fragment { route.percentEncodedPath = fragment.percentEncodedPath }
        route.fragment = nil
        let keys = ["chain", "listid", "specialid"] + KGListValidation.globalKeys
        var query = [URLQueryItem]()
        var globalID: String?
        var listID: String?
        for layer in [outer.queryItems, fragment?.queryItems] {
            var seen = Set<String>()
            for item in layer ?? [] {
                if keys.contains(item.name) {
                    guard seen.insert(item.name).inserted,
                          let value = item.value, value.range(of: #"^[a-zA-Z0-9_]+$"#, options: .regularExpression) != nil
                    else { throw SongListLinkError.invalid }
                    if item.name == "specialid" {
                        specialID = try merge(specialID, value, numeric: true)
                    } else if item.name == "chain" {
                        chain = try merge(chain, value)
                    } else if item.name == "listid" {
                        listID = try merge(listID, value, numeric: true)
                    } else if KGListValidation.globalKeys.contains(item.name) {
                        globalID = try merge(globalID, value)
                    }
                    if let prior = query.first(where: { $0.name == item.name }) {
                        let numeric = item.name == "specialid" || item.name == "listid"
                        _ = try merge(prior.value, value, numeric: numeric)
                        continue
                    }
                }
                query.append(item)
            }
        }
        if replacePath {
            if let outerChain, fragChain == nil,
               !query.contains(where: { $0.name == "chain" && $0.value == outerChain }) {
                throw incompleteOnlineList
            }
            if outerGCID != nil, fragGCID == nil {
                throw incompleteOnlineList
            }
        }
        route.queryItems = query.isEmpty ? nil : query
        return (route, KGLinkIdentity(specialID: specialID, chain: chain, gcid: gcid))
    }

    /// 旧版已存的纯数字酷狗来源是命令码，不能将它转换成整数或用于新输入。
    static func storedID(source: PlatformID, id: String) -> String {
        guard source == .kg, !id.isEmpty, id.utf8.allSatisfy({ (48...57).contains($0) }) else { return id }
        return "酷狗码:" + id
    }

    // 浏览卡片使用带类型的内部编号，不能据此放开外部酷狗纯数字。
    static func resolve(_ id: String, runtime: PlatformRuntime) async throws -> Self {
        if (runtime.id == .kg && id.range(of: #"^id_[1-9]\d*$"#, options: .regularExpression) != nil) ||
            (runtime.id == .kw && id.range(of: #"^digest-\d+__[1-9]\d*$"#, options: .regularExpression) != nil) {
            return Self(source: runtime.id, input: id, id: id, kind: .identifier)
        }
        let parsed = try parse(source: runtime.id, input: id)
        guard parsed.kind == .shortLink else { return parsed }
        let response = try await runtime.send(parsed.id, inspectOnlineStatus: true)
        return try parsed.following(response)
    }

    func following(_ response: PlatformHTTPResponse) throws -> Self {
        guard !redirected, (300..<400).contains(response.statusCode),
              let location = response.headers.first(where: { $0.key.lowercased() == "location" })?.value,
              !location.isEmpty, let destination = URL(string: location, relativeTo: URL(string: id))?.absoluteURL else {
            throw SongListLinkError.redirect
        }
        var result = try Self.parse(source: source, input: destination.absoluteString)
        guard result.kind != .shortLink else { throw SongListLinkError.redirect }
        result.redirected = true
        return result
    }
}

extension URLComponents {
    var kugouSpecialID: String? { path.firstGroup(#"/special/single/([1-9]\d*)(?:-5-9999)?\.html$"#) }
    var kugouPathChain: String? {
        path.hasSuffix("/zlist.html") ? nil : path.firstGroup(#"/share/([a-zA-Z0-9_]+)\.html$"#)
    }
    var kugouPathGCID: String? { path.firstGroup(#"(?:^|/)(gcid_[a-zA-Z0-9_]+)(?:/|$)"#) }
}

extension String {
    func firstGroup(_ pattern: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: self, range: NSRange(startIndex..., in: self)),
              let range = Range(match.range(at: 1), in: self) else { return nil }
        return String(self[range])
    }
}
