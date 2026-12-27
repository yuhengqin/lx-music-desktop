import Foundation

public typealias ScriptHTTPCompletion = @Sendable (Result<ScriptHTTPResponse, ScriptHTTPError>) -> Void
public typealias ScriptHTTPCancel = @Sendable () -> Void

public protocol ScriptRequestExecutor: Sendable {
    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel
}

public struct ScriptHTTPRequest: Sendable, Codable {
    public static let bodyLimit = 5 * 1024 * 1024
    public static let headerLimit = 64 * 1024
    public let url: String
    public let method: String
    public let headers: [String: String]
    public let timeout: Double?
    public let body: Data?
    public let formEncoded: Bool

    public init(url: String, method: String = "GET", headers: [String: String] = [:],
                timeout: Double? = nil, body: Data? = nil, formEncoded: Bool = false) {
        self.url = url
        self.method = method
        self.headers = headers
        self.timeout = timeout
        self.body = body
        self.formEncoded = formEncoded
    }

    // 进程间只传值。即使来自已握手的宿主也必须重新校验，不接受脚本指定路由或报文分帧。
    public func validated() throws(ScriptHTTPError) -> URLRequest {
        let target = try RequestGuard.validateUserApiUrl(url)
        func token(_ text: String) -> Bool {
            !text.isEmpty && text.utf8.allSatisfy {
                (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) ||
                    "!#$%&'*+-.^_`|~".utf8.contains($0)
            }
        }
        guard method.utf8.count <= 32, token(method), method.uppercased() != "CONNECT",
              headers.count <= 128, (body?.count ?? 0) <= Self.bodyLimit else { throw .invalidOptions }
        var result = URLRequest(url: target)
        result.httpMethod = method.uppercased()
        result.timeoutInterval = Double(max(1, RequestGuard.normalizeRequestTimeout(timeout))) / 1000
        var total = 0
        var seen = Set<String>()
        for (key, value) in headers {
            total += key.utf8.count + value.utf8.count
            let name = key.lowercased()
            guard total <= Self.headerLimit, token(key), seen.insert(name).inserted,
                  !["host", "content-length", "transfer-encoding", "connection", "upgrade"].contains(name),
                  !name.hasPrefix("proxy-"), value.utf8.allSatisfy({ ($0 >= 32 && $0 != 127) || $0 == 9 })
            else { throw .invalidOptions }
            result.setValue(value, forHTTPHeaderField: key)
        }
        if let body {
            if result.httpMethod == "GET" && formEncoded {
                guard var parts = URLComponents(url: target, resolvingAgainstBaseURL: false),
                      let query = String(data: body, encoding: .utf8),
                      let encoded = query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed.union(CharacterSet(charactersIn: "%"))),
                      encoded.removingPercentEncoding != nil else { throw .invalidOptions }
                parts.percentEncodedQuery = encoded
                guard let url = parts.url, url.host == target.host else { throw .invalidOptions }
                result.url = url
            } else {
                result.httpBody = body
                if !seen.contains("content-type") {
                    result.setValue(formEncoded ? "application/x-www-form-urlencoded" : "application/json",
                                    forHTTPHeaderField: "Content-Type")
                }
            }
        }
        return result
    }
}

public struct ScriptHTTPResponse: Sendable, Codable {
    public let statusCode: Int
    public let statusMessage: String
    public let headers: [String: String]
    public let raw: Data
    public var bytes: Int { raw.count }

    public init(statusCode: Int, statusMessage: String, headers: [String: String], raw: Data) {
        self.statusCode = statusCode
        self.statusMessage = statusMessage
        self.headers = headers
        self.raw = raw
    }

    public func checkSize() throws(ScriptHTTPError) {
        var guardSize = ResponseSizeGuard()
        try guardSize.checkContentLength(headers)
        try guardSize.addChunk(bytes)
    }
}
