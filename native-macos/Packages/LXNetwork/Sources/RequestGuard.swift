import Darwin
import Foundation

public enum ScriptHTTPError: String, Error, Codable, Sendable, LocalizedError {
    case invalidURL = "Invalid request URL"
    case unsupported = "Unsupported URL protocol"
    case blocked = "Local or reserved address is not allowed"
    case tooLarge = "Response body size exceeded limit"
    case cancelled = "Cancel request"
    case invalidOptions = "请求选项无效或超限"
    case overloaded = "HTTP 请求数量或总字节数超限"
    case timeout = "请求超时"
    case network = "网络请求失败"

    public var errorDescription: String? { rawValue }
}

public enum RequestGuard {
    public static let maxResponseBytes = 5 * 1024 * 1024
    public static let maxRequestTimeoutMs = 60_000

    public static func normalizeRequestTimeout(_ timeout: Double?) -> Int {
        guard let timeout, timeout.isFinite, timeout > 0 else { return maxRequestTimeoutMs }
        return Int(min(timeout, Double(maxRequestTimeoutMs)))
    }

    public static func isValidUpdateAlertUrl(_ rawUrl: String) -> Bool {
        rawUrl.utf16.count <= 1024 && (try? validateUserApiUrl(rawUrl)) != nil
    }

    // 只判断字面地址。域名仍可能解析到内网，传输层必须禁止自动跟随重定向。
    public static func validateUserApiUrl(_ rawUrl: String) throws(ScriptHTTPError) -> URL {
        guard (1...4096).contains(rawUrl.utf16.count) else { throw .invalidURL }
        let input = rawUrl.trimmingCharacters(in: CharacterSet(charactersIn: "\0"..." "))
            .replacingOccurrences(of: "[\\t\\n\\r]", with: "", options: .regularExpression)
        guard let colon = input.firstIndex(of: ":"), let scheme = URLComponents(string: String(input[...colon]))?.scheme?.lowercased()
        else { throw .invalidURL }
        guard scheme == "http" || scheme == "https" else { throw .unsupported }
        let rest = input[input.index(after: colon)...]
        let main = rest.prefix { $0 != "?" && $0 != "#" }.replacingOccurrences(of: "\\", with: "/")
        let address = scheme + "://" + main.drop(while: { $0 == "/" }) + rest.dropFirst(main.count)
        guard var parts = URLComponents(string: String(address)), let decoded = parts.host, !decoded.isEmpty,
              (parts.port ?? 0) <= 65535, !decoded.utf8.contains(0) else { throw .invalidURL }

        if decoded.hasPrefix("[") && decoded.hasSuffix("]") {
            var ip = in6_addr()
            guard !decoded.contains("%"), inet_pton(AF_INET6, String(decoded.dropFirst().dropLast()), &ip) == 1 else { throw .invalidURL }
            let bytes = withUnsafeBytes(of: ip) { Array($0) }
            let embedded = bytes.prefix(10).allSatisfy { $0 == 0 } &&
                ((bytes[10] == 0 && bytes[11] == 0) || (bytes[10] == 255 && bytes[11] == 255))
            if bytes[0] & 0xfe == 0xfc || (bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80) ||
                bytes[0] == 0xff || (embedded && blocked(bytes[12], bytes[13])) { throw .blocked }
            parts.host = decoded.lowercased()
        } else {
            // 百分号解码后重新做 IDNA，禁止分隔符和二次解码造成校验主机与实际主机不一致。
            guard !decoded.unicodeScalars.contains(where: { $0.value <= 32 || "#%/:<>?@[\\]^|\u{7f}".unicodeScalars.contains($0) }),
                  let ascii = URL(string: "http://" + decoded + "/")?.host(percentEncoded: false)?.lowercased(),
                  ascii.utf8.allSatisfy({ $0 > 32 && $0 < 127 && !"#%/:<>?@[\\]^|".utf8.contains($0) })
            else { throw .invalidURL }
            var name = ascii
            while name.last == "." { name.removeLast() }
            guard !name.isEmpty else { throw .invalidURL }
            if name == "localhost" || name.hasSuffix(".localhost") || name.hasSuffix(".local") { throw .blocked }
            if let ip = try numericHost(name) {
                if blocked(UInt8(ip >> 24), UInt8(truncatingIfNeeded: ip >> 16)) { throw .blocked }
                parts.host = [24, 16, 8, 0].map { String(UInt8(truncatingIfNeeded: ip >> $0)) }.joined(separator: ".")
            } else {
                parts.host = ascii
            }
        }
        if parts.path.isEmpty { parts.path = "/" }
        if parts.port == (scheme == "https" ? 443 : 80) { parts.port = nil }
        guard let url = parts.url else { throw .invalidURL }
        return url
    }

    // 特殊协议按末段判断是否为数字地址，支持短写、十六进制和前导零八进制。
    private static func numericHost(_ name: String) throws(ScriptHTTPError) -> UInt32? {
        let fields = name.split(separator: ".", omittingEmptySubsequences: false)
        guard let last = fields.last, last.allSatisfy(\.isNumber) ||
                (last.hasPrefix("0x") && last.dropFirst(2).allSatisfy(\.isHexDigit)) else { return nil }
        guard fields.count <= 4 else { throw .invalidURL }
        var address: UInt32 = 0
        for (i, field) in fields.enumerated() {
            let hex = field.hasPrefix("0x")
            let digits = hex ? field.dropFirst(2) : field
            guard !field.isEmpty, digits.allSatisfy(\.isHexDigit),
                  let n = UInt32(hex && digits.isEmpty ? "0" : digits, radix: hex ? 16 : field.first == "0" ? 8 : 10)
            else { throw .invalidURL }
            if i == fields.count - 1 {
                guard n <= UInt32.max >> (8 * i) else { throw .invalidURL }
                address |= n
            } else {
                guard n < 256 else { throw .invalidURL }
                address |= n << (24 - 8 * i)
            }
        }
        return address
    }

    private static func blocked(_ first: UInt8, _ second: UInt8) -> Bool {
        first == 0 || first == 10 || first == 127 || first >= 224 ||
            (first == 100 && (64...127).contains(second)) || (first == 169 && second == 254) ||
            (first == 172 && (16...31).contains(second)) || (first == 192 && second == 168)
    }
}

public struct ResponseSizeGuard: Sendable {
    private var received = 0
    public init() {}

    public func checkContentLength(_ headers: [String: String]) throws(ScriptHTTPError) {
        for (key, value) in headers where key.lowercased() == "content-length" {
            if let n = Double(value.trimmingCharacters(in: .whitespacesAndNewlines)), n > Double(RequestGuard.maxResponseBytes) {
                throw .tooLarge
            }
        }
    }

    public mutating func addChunk(_ count: Int) throws(ScriptHTTPError) {
        guard count >= 0, count <= RequestGuard.maxResponseBytes - received else { throw .tooLarge }
        received += count
    }
}
