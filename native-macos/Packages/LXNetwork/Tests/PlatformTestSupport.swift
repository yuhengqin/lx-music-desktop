import Foundation
import LXDomain
import Testing
@testable import LXNetwork
#if canImport(LXPlatformJS)
@testable import LXPlatformJS
#endif

struct PlatformFixtures {
    let data: LegacyJSON
    let a08: LegacyJSON
    let engine = PlatformJSEngine()

    static var sources: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
    }

    init() throws {
        let root = Self.sources.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Tests/Compatibility/PlatformSDK")
        data = try LegacyJSON(Data(contentsOf: root.appendingPathComponent("f01-golden-fixtures.json")))
        a08 = try LegacyJSON(Data(contentsOf: root.appendingPathComponent("golden-fixtures.json")))
    }

    func node(_ path: String) throws -> LegacyJSON {
        let old = path.hasPrefix("a08.")
        let keys = path.split(separator: ".").dropFirst(old ? 1 : 0)
        return try keys.reduce(old ? a08 : data) { item, key in
            if let index = Int(key), let values = item.elements, values.indices.contains(index) { return values[index] }
            return try item.field(String(key))
        }
    }

    func string(_ path: String) throws -> String { try required(node(path).scalar, path) }

    func lyric(_ path: String) throws -> PlatformLyric {
        let value = try node(path)
        return try PlatformLyric(lyric: value.require("lyric"), tlyric: value["tlyric"]?.scalar ?? "",
                                 rlyric: value["rlyric"]?.scalar ?? "", lxlyric: value["lxlyric"]?.scalar ?? "")
    }

    func fixed(_ path: String) throws -> PlatformHTTPResponse {
        try PlatformHTTPResponse(body: node(path).bytes)
    }

    func service(_ responses: [PlatformHTTPResponse]) -> (PlatformService, FixedPlatformHTTP) {
        let http = FixedPlatformHTTP(responses)
        return (PlatformService(transport: http, bridge: engine), http)
    }
}

extension PlatformHTTPResponse {
    init(_ value: String, status: Int = 200, headers: [String: String] = [:]) {
        self.init(statusCode: status, headers: headers, body: Data(value.utf8))
    }
}

actor FixedPlatformHTTP: PlatformHTTPTransport {
    private var responses: [PlatformHTTPResponse]
    private(set) var requests = [PlatformHTTPRequest]()

    init(_ responses: [PlatformHTTPResponse] = []) { self.responses = responses }

    func send(_ request: PlatformHTTPRequest) throws -> PlatformHTTPResponse {
        requests.append(request)
        guard !responses.isEmpty else {
            Issue.record("发生预期外请求")
            throw PlatformError.network("固定响应已耗尽")
        }
        return responses.removeFirst()
    }
}

func unhex(_ value: String) throws -> Data {
    let chars = Array(value.utf8)
    guard chars.count.isMultiple(of: 2) else { throw PlatformError.invalidResponse("测试十六进制长度不正确") }
    return try Data(stride(from: 0, to: chars.count, by: 2).map {
        try #require(UInt8(String(decoding: chars[$0..<($0 + 2)], as: UTF8.self), radix: 16))
    })
}

func form(_ request: PlatformHTTPRequest) throws -> [String: String] {
    var parts = URLComponents()
    parts.percentEncodedQuery = try jsonString(#require(request.body))
    var result = [String: String]()
    for item in parts.queryItems ?? [] { result[item.name] = item.value }
    return result
}
