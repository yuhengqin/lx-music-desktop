import Foundation
import CryptoKit
import zlib

extension Data {
    var hex: String {
        let digits = Array("0123456789abcdef".utf8)
        return String(decoding: flatMap { [digits[Int($0 >> 4)], digits[Int($0 & 15)]] }, as: UTF8.self)
    }
}

func sha1(_ text: String) -> Data {
    Data(Insecure.SHA1.hash(data: Data(text.utf8)))
}

// 只接收完整的合成 zlib 流，限制输出。旧版对截断流的容错不在本实验内。
func unpackBytes(_ data: Data) throws -> [UInt8] {
    var count: uLong = 65536
    var output = [UInt8](repeating: 0, count: Int(count))
    let status = data.withUnsafeBytes {
        uncompress(&output, &count, $0.bindMemory(to: UInt8.self).baseAddress, uLong(data.count))
    }
    guard status == Z_OK else { throw Failure("解压失败，状态码 \(status)") }
    return Array(output.prefix(Int(count)))
}

func unpack(_ data: Data) throws -> String {
    guard let xml = String(bytes: try unpackBytes(data), encoding: .utf8) else {
        throw Failure("UTF-8 解码失败")
    }
    return xml
}
