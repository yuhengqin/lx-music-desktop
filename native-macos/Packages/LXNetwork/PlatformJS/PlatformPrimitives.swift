import CommonCrypto
import CryptoKit
import Foundation
import LXNetwork
import Security
import zlib

// 字节穿过闭包时使用十六进制，避免向脚本暴露原生对象与可变内存。
enum PlatformPrimitives {
    static func call(_ operation: String, _ input: String, _ key: String, _ iv: String) throws -> String {
        switch operation {
        case "md5": return Data(Insecure.MD5.hash(data: Data(input.utf8))).hex
        case "sha1": return Data(Insecure.SHA1.hash(data: Data(input.utf8))).hex
        case "utf8": return Data(input.utf8).hex
        case "text":
            guard let text = String(data: try Data(hex: input), encoding: .utf8) else {
                throw PlatformError.invalidResponse("文本不是 UTF-8")
            }
            return text
        case "base64": return try Data(hex: input).base64EncodedString()
        case "unbase64":
            guard let data = Data(base64Encoded: input) else { throw PlatformError.invalidResponse("Base64 数据错误") }
            return data.hex
        case "randomBytes":
            guard let count = Int(input), (1...256).contains(count) else {
                throw PlatformError.bridgeFailed("随机字节数量无效")
            }
            var bytes = [UInt8](repeating: 0, count: count)
            guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else {
                throw PlatformError.bridgeFailed("系统随机数生成失败")
            }
            return Data(bytes).hex
        case "aesEncrypt", "aesDecrypt":
            return try aes(Data(hex: input), key: Data(hex: key), iv: Data(hex: iv), encrypt: operation == "aesEncrypt").hex
        case "rsaPublicEncryptNoPadding":
            return try rsaPublicEncryptNoPadding(Data(hex: input)).hex
        case "zlibInflate":
            let bytes = try zlibInflate(Data(hex: input), syncFlush: key == "sync")
            guard let text = String(data: bytes, encoding: .utf8) else {
                throw PlatformError.invalidResponse("解压后的文本不是 UTF-8")
            }
            return text
        default: throw PlatformError.bridgeFailed("未知宿主操作")
        }
    }

    // 两种模式都沿用旧端的 PKCS#7 填充，只有 ECB 不传初始向量。
    private static func aes(_ data: Data, key: Data, iv: Data, encrypt: Bool) throws -> Data {
        guard key.count == kCCKeySizeAES128, iv.isEmpty || iv.count == kCCBlockSizeAES128 else {
            throw PlatformError.bridgeFailed("AES 参数长度不正确")
        }
        if !encrypt && (data.isEmpty || !data.count.isMultiple(of: kCCBlockSizeAES128)) {
            throw PlatformError.invalidResponse("AES 密文分组长度不正确")
        }
        let capacity = data.count + kCCBlockSizeAES128
        var output = Data(count: capacity)
        var written = 0
        let options = CCOptions(kCCOptionPKCS7Padding | (iv.isEmpty ? kCCOptionECBMode : 0))
        let status = output.withUnsafeMutableBytes { out in
            data.withUnsafeBytes { bytes in
                key.withUnsafeBytes { k in
                    iv.withUnsafeBytes { vector in
                        CCCrypt(CCOperation(encrypt ? kCCEncrypt : kCCDecrypt), CCAlgorithm(kCCAlgorithmAES), options,
                                k.baseAddress, key.count, iv.isEmpty ? nil : vector.baseAddress,
                                bytes.baseAddress, bytes.count, out.baseAddress, capacity, &written)
                    }
                }
            }
        }
        guard status == kCCSuccess else { throw PlatformError.invalidResponse("AES 数据或填充无效") }
        return output.prefix(written)
    }

    // wyCrypto.js 中固定公钥的 PKCS#1 表示。旧协议将倒序的 16 字节左补零至 128 字节。
    private static func rsaPublicEncryptNoPadding(_ data: Data) throws -> Data {
        let attributes: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeRSA,
            kSecAttrKeyClass: kSecAttrKeyClassPublic,
            kSecAttrKeySizeInBits: 1024
        ]
        guard data.count == 16,
              let der = Data(base64Encoded: "MIGJAoGBAOC1CfYlnfhkLbw1ZikBR33yJnfsFStf9orOYVu3tyUVKzqxeodq6opap20uQXYp7E7jQfVhNfzPaVKAEE4DEuy9qSVXyThwEUr2ydBcT38MNoW3pGvuJVkyV1zOELQk2BPP5IddPoIEe5fd71J0HVRrjiidxpNbPs4EYtsKIrjnAgMBAAE="),
              let key = SecKeyCreateWithData(der as CFData, attributes as CFDictionary, nil),
              SecKeyGetBlockSize(key) == 128,
              let encoded = SecKeyCreateEncryptedData(key, .rsaEncryptionRaw, (Data(count: 112) + data) as CFData, nil)
        else { throw PlatformError.bridgeFailed("网易公钥加密失败") }
        return encoded as Data
    }

    static func zlibInflate(_ data: Data, syncFlush: Bool) throws -> Data {
        let limit = 4 * 1024 * 1024
        guard !data.isEmpty, data.count <= Int(UInt32.max) else { throw PlatformError.invalidResponse("压缩数据长度无效") }
        var stream = z_stream()
        guard inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else {
            throw PlatformError.bridgeFailed("无法初始化 zlib")
        }
        defer { inflateEnd(&stream) }
        return try data.withUnsafeBytes { (source: UnsafeRawBufferPointer) -> Data in
            stream.next_in = UnsafeMutablePointer(mutating: source.bindMemory(to: UInt8.self).baseAddress)
            stream.avail_in = uInt(data.count)
            var output = Data()
            var chunk = [UInt8](repeating: 0, count: 16384)
            while true {
                let status = chunk.withUnsafeMutableBufferPointer { buffer in
                    stream.next_out = buffer.baseAddress
                    stream.avail_out = uInt(buffer.count)
                    return inflate(&stream, syncFlush ? Z_SYNC_FLUSH : Z_NO_FLUSH)
                }
                let written = chunk.count - Int(stream.avail_out)
                guard written <= limit - output.count else { throw PlatformError.responseTooLarge }
                output.append(contentsOf: chunk.prefix(written))
                if status == Z_STREAM_END { return output }
                // 仅 QRC 允许缺少流尾。校验失败和损坏块仍须拒绝，文本结构由上层再次验证。
                if syncFlush, stream.avail_in == 0, stream.avail_out > 0, !output.isEmpty,
                   status == Z_OK || status == Z_BUF_ERROR { return output }
                guard status == Z_OK, written > 0 else { throw PlatformError.invalidResponse("压缩流损坏或不完整") }
            }
        }
    }
}

private extension Data {
    static let digits = Array("0123456789abcdef".utf8)

    var hex: String {
        var bytes = [UInt8]()
        bytes.reserveCapacity(count * 2)
        for value in self {
            bytes.append(Self.digits[Int(value >> 4)])
            bytes.append(Self.digits[Int(value & 15)])
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    init(hex: String) throws {
        guard hex.utf8.count.isMultiple(of: 2) else { throw PlatformError.invalidResponse("十六进制长度错误") }
        self.init()
        reserveCapacity(hex.utf8.count / 2)
        var high: UInt8?
        for byte in hex.utf8 {
            let value: UInt8
            switch byte {
            case 48...57: value = byte - 48
            case 65...70: value = byte - 55
            case 97...102: value = byte - 87
            default: throw PlatformError.invalidResponse("十六进制字符无效")
            }
            if let first = high {
                append(first << 4 | value)
                high = nil
            } else {
                high = value
            }
        }
    }
}
