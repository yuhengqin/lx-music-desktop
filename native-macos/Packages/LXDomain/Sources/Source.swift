import Foundation

public enum SourceAction: String, Sendable, Codable, CaseIterable {
    case musicUrl, lyric, pic
}

public struct SourceRequest: Codable, Equatable, Sendable {
    public let requestId: String
    public let scriptId: String
    public let scriptVersion: String?
    public let scriptRevision: String
    public let generation: UInt64
    public let action: SourceAction
    public let target: ReleaseIdentity
    public let accountScope: String

    public init(
        requestId: String, scriptId: String, scriptVersion: String?, scriptRevision: String,
        generation: UInt64, action: SourceAction, target: ReleaseIdentity, accountScope: String
    ) throws {
        guard !requestId.isEmpty, !scriptId.isEmpty, !scriptRevision.isEmpty, !accountScope.isEmpty
        else { throw ContractError.invalidField("requestId/scriptId/scriptRevision/accountScope") }
        try target.validateCompleteReleaseKey()
        if target.track.source == .local {
            guard target.quality == nil else { throw ContractError.invalidField("local.quality") }
        } else {
            guard action == .musicUrl else { throw ContractError.invalidField("action") }
            switch target.quality {
            case .k128, .k320, .flac, .flac24bit: break
            default: throw ContractError.invalidField("quality")
            }
        }
        self.requestId = requestId
        self.scriptId = scriptId
        self.scriptVersion = scriptVersion
        self.scriptRevision = scriptRevision
        self.generation = generation
        self.action = action
        self.target = target
        self.accountScope = accountScope
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            requestId: fields.decode(String.self, forKey: .requestId),
            scriptId: fields.decode(String.self, forKey: .scriptId),
            scriptVersion: fields.decodeIfPresent(String.self, forKey: .scriptVersion),
            scriptRevision: fields.decode(String.self, forKey: .scriptRevision),
            generation: fields.decode(UInt64.self, forKey: .generation),
            action: fields.decode(SourceAction.self, forKey: .action),
            target: fields.decode(ReleaseIdentity.self, forKey: .target),
            accountScope: fields.decode(String.self, forKey: .accountScope)
        )
    }
}

public enum SourceErrorCode: String, Error, Codable, Sendable, CaseIterable {
    case timeout, ssrfBlocked, responseTooLarge, scriptException, invalidResponse
    case unsupportedAction, unsupportedQuality, hostUnavailable, network, superseded
}

public enum SourceOutcome: Codable, Equatable, Sendable {
    case musicUrl(url: String)
    case lyric(lyric: String, tlyric: String?, rlyric: String?, lxlyric: String?)
    case pic(url: String)
    case failure(code: SourceErrorCode)
    case cancelled
}

public struct SourceResult: Codable, Equatable, Sendable {
    public let request: SourceRequest
    public let outcome: SourceOutcome
    /// Unix 毫秒，null 表示未提供有效期。
    public let expiresAt: UInt64?

    public init(request: SourceRequest, outcome: SourceOutcome, expiresAt: UInt64?) throws {
        switch outcome {
        case .failure, .cancelled:
            guard expiresAt == nil else { throw ContractError.invalidField("expiresAt") }
        case .musicUrl(let url), .pic(let url):
            let action: SourceAction = if case .pic = outcome { .pic } else { .musicUrl }
            guard request.action == action, url.utf16.count <= 2048,
                  let parts = URLComponents(string: url),
                  ["http", "https"].contains(parts.scheme?.lowercased()), parts.host?.isEmpty == false
            else { throw ContractError.invalidField("action/url") }
        // A01 先按旧 preload 将非字符串或超限的可选字段单独置 null，保留合法主歌词。
        // 这里严格校验规范化结果，长度按 UTF-16 单元计，主歌词允许恰好 51200。
        case .lyric(let lyric, let translation, let romanized, let extended):
            guard request.action == .lyric, lyric.utf16.count <= 51200,
                  (translation?.utf16.count ?? 0) < 5120, (romanized?.utf16.count ?? 0) < 5120,
                  (extended?.utf16.count ?? 0) < 8192
            else { throw ContractError.invalidField("action/lyric") }
        }
        self.request = request
        self.outcome = outcome
        self.expiresAt = expiresAt
    }

    private enum CodingKeys: CodingKey { case request, outcome, expiresAt }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            request: fields.decode(SourceRequest.self, forKey: .request),
            outcome: fields.decode(SourceOutcome.self, forKey: .outcome),
            expiresAt: fields.decode(UInt64?.self, forKey: .expiresAt)
        )
    }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: CodingKeys.self)
        try fields.encode(request, forKey: .request)
        try fields.encode(outcome, forKey: .outcome)
        try fields.encode(expiresAt, forKey: .expiresAt)
    }
}
