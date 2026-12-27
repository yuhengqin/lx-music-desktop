public struct PlaybackIntent: Codable, Equatable, Sendable {
    public let attemptId: String
    public let target: ReleaseIdentity
    public let queueVersion: UInt64
    public let outputDevice: String
    public let preloadId: String?

    public init(
        attemptId: String, target: ReleaseIdentity, queueVersion: UInt64, outputDevice: String, preloadId: String?
    ) throws {
        guard !attemptId.isEmpty else { throw ContractError.invalidField("attemptId") }
        guard !outputDevice.isEmpty else { throw ContractError.invalidField("outputDevice") }
        guard preloadId?.isEmpty != true else { throw ContractError.invalidField("preloadId") }
        try target.validateCompleteReleaseKey()
        self.attemptId = attemptId
        self.target = target
        self.queueVersion = queueVersion
        self.outputDevice = outputDevice
        self.preloadId = preloadId
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            attemptId: fields.decode(String.self, forKey: .attemptId),
            target: fields.decode(ReleaseIdentity.self, forKey: .target),
            queueVersion: fields.decode(UInt64.self, forKey: .queueVersion),
            outputDevice: fields.decode(String.self, forKey: .outputDevice),
            preloadId: fields.decodeIfPresent(String.self, forKey: .preloadId)
        )
    }
}

public enum PlaybackFailureReason: String, Codable, Sendable, CaseIterable {
    case deviceUnavailable, deviceBindFailed, sourceResolveFailed, decodeFailed
    case networkFailed, cancelled, unknown
}

public struct PlaybackEvent: Codable, Equatable, Sendable {
    public enum Phase: String, Codable, Sendable, CaseIterable {
        case selected, resolving, resolved, buffering, mediaReady, started
        case paused, resumed, stopped, ended, failed, cancelled, superseded
    }

    public struct Failure: Codable, Equatable, Sendable {
        public let reason: PlaybackFailureReason
        public let message: String

        public init(reason: PlaybackFailureReason, message: String) {
            self.reason = reason
            self.message = message
        }
    }

    public let intent: PlaybackIntent
    public let phase: Phase
    public let monotonicNs: UInt64
    public let failure: Failure?

    public init(intent: PlaybackIntent, phase: Phase, monotonicNs: UInt64, failure: Failure? = nil) throws {
        guard (phase == .failed) == (failure != nil), failure?.message.isEmpty != true
        else { throw ContractError.invalidField("failure") }
        self.intent = intent
        self.phase = phase
        self.monotonicNs = monotonicNs
        self.failure = failure
    }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(
            intent: fields.decode(PlaybackIntent.self, forKey: .intent),
            phase: fields.decode(Phase.self, forKey: .phase),
            monotonicNs: fields.decode(UInt64.self, forKey: .monotonicNs),
            failure: fields.decodeIfPresent(Failure.self, forKey: .failure)
        )
    }
}
