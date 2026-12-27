import Foundation
import LXNetwork
import Testing

@Test("旧版公网、保留外示例、数字地址、内嵌地址和多尾点")
func addressMatrix() throws {
    for host in ["demo.invalid", "media.example.invalid", "source.example.invalid", "user:pass@example.com.",
                 "93.184.216.34", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0",
                 "192.0.2.1", "[2001:db8::1]", "[2606:2800:220:1:248:1893:25c8:1946]",
                 "[::ffff:93.184.216.34]", "[::93.184.216.34]", "[2606::ffff:7f00:1]", "[fec0::1]"] {
        _ = try RequestGuard.validateUserApiUrl("https://\(host)/")
    }
    for host in ["localhost", "sub.localhost", "LoCaLhOsT..", "printer.local", "Printer.LOCAL.",
                 "localhost。", "%6cocalhost", "local%EF%BD%88ost", "１２７。０。０。１", "%31%32%37.1",
                 "127.0.0.1", "127.0.0.2", "0.0.0.0", "0.1.2.3", "10.0.0.1", "172.16.0.1",
                 "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "100.127.255.255",
                 "224.0.0.1", "240.0.0.1", "255.255.255.255", "2130706433", "0x7f000001", "0177.0.0.1",
                 "127.1..", "127.1\\@demo.invalid", "[::1]", "[::]", "[fe80::1]", "[febf::1]",
                 "[fc00::1]", "[fd12::1]", "[ff02::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]",
                 "[::ffff:192.168.1.1]", "[::ffff:169.254.169.254]", "[::127.0.0.1]", "[::a00:1]",
                 "[0:0:0:0:0:ffff:6440:1]", "[::ffff:0:0]"] {
        #expect(throws: ScriptHTTPError.blocked, "\(host)") { try RequestGuard.validateUserApiUrl("http://\(host)/") }
    }
    for url in ["", "bad url", "https://", "http://[::", "http://127.0.0.1%00.com", "http://[::1%25lo0]",
                "http://%2flocalhost", "http://1.2.3.256", "http://demo.invalid:65536", "http://4294967296"] {
        #expect(throws: ScriptHTTPError.invalidURL, "\(url)") { try RequestGuard.validateUserApiUrl(url) }
    }
    for url in ["file:///etc/passwd", "ftp://example.com", "data:text/plain,hi", "javascript:alert(1)"] {
        #expect(throws: ScriptHTTPError.unsupported) { try RequestGuard.validateUserApiUrl(url) }
    }
    let prefix = "https://demo.invalid/"
    let limit = prefix.padding(toLength: 4096, withPad: "a", startingAt: 0)
    #expect(try RequestGuard.validateUserApiUrl(limit).absoluteString == limit)
    #expect(throws: ScriptHTTPError.invalidURL) { try RequestGuard.validateUserApiUrl(limit + "x") }
    let update = String(limit.prefix(1024))
    #expect(RequestGuard.isValidUpdateAlertUrl(update))
    #expect(!RequestGuard.isValidUpdateAlertUrl(update + "a"))
    #expect(!RequestGuard.isValidUpdateAlertUrl("http://localhost"))
}

@Test("超时取整与上限、头部大小写和分块累计边界")
func requestLimits() throws {
    #expect(RequestGuard.maxRequestTimeoutMs == 60_000)
    for n: Double? in [nil, 0, -1, .nan, .infinity, 60001, .greatestFiniteMagnitude] {
        #expect(RequestGuard.normalizeRequestTimeout(n) == 60000)
    }
    #expect(RequestGuard.normalizeRequestTimeout(0.5) == 0)
    #expect(RequestGuard.normalizeRequestTimeout(123.8) == 123)
    #expect(RequestGuard.maxResponseBytes == 5242880)
    var guardSize = ResponseSizeGuard()
    try guardSize.checkContentLength(["Content-Length": "5242880"])
    try guardSize.checkContentLength(["content-length": "无效"])
    #expect(throws: ScriptHTTPError.tooLarge) { try guardSize.checkContentLength(["cOntEnt-lenGth": "5242881"]) }
    try guardSize.addChunk(5242877)
    try guardSize.addChunk("乐".utf8.count)
    #expect(throws: ScriptHTTPError.tooLarge) { try guardSize.addChunk(1) }
    #expect(throws: ScriptHTTPError.tooLarge) { try guardSize.addChunk(Int.max) }
}
