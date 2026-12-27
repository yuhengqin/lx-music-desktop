import Foundation

/// 每行一个原始观测值。跨端共享格式见 benchmark-sample.schema.json。
public struct BenchmarkSample: Codable, Equatable, Sendable {
    public enum Scenario: String, Codable, Sendable, CaseIterable {
        case emptyStartup, coldLaunch, firstInstall, open50k, search20, pasteCold
        case localPlayback, controlledOnline, backgroundSource, backgroundAfterSearch
        case desktopLyrics, effects, spectrum, effectsSpectrum, pausedHidden, operationLoop
        case scroll120, scroll60, continuous8h
    }

    public enum Point: String, CaseIterable, Sendable {
        case launch, interactive, input, firstRow, firstFrame, click, selected, resolving, resolved
        case mediaReady, started, mediaClock, digitalLoopback, audible, peak, steady
        case hidden5, hidden6, hidden60, hidden150, reopen, window, idle

        fileprivate init?(label: String) {
            let parts = label.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 1 || parts[1].wholeMatch(of: /[1-9][0-9]*/) != nil else { return nil }
            self.init(rawValue: String(parts[0]))
        }
    }

    public enum Build: String, Codable, Sendable, CaseIterable {
        case electron = "Electron v0.0.13 Release"
        case native = "native-macos Release"
    }

    public enum Cache: String, Codable, Sendable, CaseIterable {
        case cold, warm, bypass
    }

    public enum Status: String, Codable, Sendable, CaseIterable {
        case ok, failed, cancelled, unmeasured
    }

    public enum AudioOutput: String, Codable, Sendable, CaseIterable {
        case none, muted, device, loopback
    }

    public enum Unit: String, Codable, Sendable, CaseIterable {
        case bytes, ms, joules, watts, percent, count
    }

    public enum Metric: String, Codable, Sendable, CaseIterable {
        case footprint, networkBytes, latency, duration, energy, idleEnergy, power
        case cpu, gpu, wakeups, sourceRequests, mediaRequests, frames, missedFrames

        public var unit: Unit {
            switch self {
            case .footprint, .networkBytes: .bytes
            case .latency, .duration: .ms
            case .energy, .idleEnergy: .joules
            case .power: .watts
            case .cpu, .gpu: .percent
            case .wakeups, .sourceRequests, .mediaRequests, .frames, .missedFrames: .count
            }
        }
    }

    public struct Process: Codable, Equatable, Hashable, Sendable {
        public let pid: Int32
        public let type: String

        public init(pid: Int32, type: String) {
            self.pid = pid
            self.type = type
        }

        public init(from decoder: any Decoder) throws {
            try rejectUnknownKeys(decoder, allowed: ["pid", "type"])
            let fields = try decoder.container(keyedBy: CodingKeys.self)
            pid = try fields.decode(Int32.self, forKey: .pid)
            type = try fields.decode(String.self, forKey: .type)
        }
    }

    public let schemaVersion: Int
    public let scenario: Scenario
    public let build: Build
    public let commit: String
    public let round: Int32
    public let point: String
    public let monotonicNs: UInt64
    public let cache: Cache
    public let audioOutput: AudioOutput
    public let outputPath: String
    public let processGroup: String
    public let processes: [Process]
    public let metric: Metric
    public let unit: Unit
    public let status: Status
    public let value: Double?
    public let reason: String?

    public init(
        scenario: Scenario, build: Build, commit: String, round: Int32, point: String,
        monotonicNs: UInt64, cache: Cache, audioOutput: AudioOutput, outputPath: String,
        processGroup: String, processes: [Process], metric: Metric,
        status: Status, value: Double? = nil, reason: String? = nil
    ) throws {
        guard commit.wholeMatch(of: /[a-f0-9]{7,40}/) != nil else { throw ContractError.invalidField("commit") }
        guard round > 0, monotonicNs <= 9_007_199_254_740_991
        else { throw ContractError.invalidField("round/monotonicNs") }
        guard let base = Point(label: point),
              metric != .energy || base == .window,
              metric != .idleEnergy || base == .idle,
              base != .idle || metric == .idleEnergy || metric == .duration
        else { throw ContractError.invalidField("point") }
        if base == .idle && !processes.isEmpty { throw ContractError.invalidField("idle.processes") }
        guard !outputPath.isEmpty, !processGroup.isEmpty else { throw ContractError.invalidField("outputPath/processGroup") }
        guard processes.allSatisfy({ $0.pid > 0 && !$0.type.isEmpty }),
              Set(processes.map(\.pid)).count == processes.count
        else { throw ContractError.invalidField("processes") }
        if status == .ok {
            if scenario == .backgroundSource, audioOutput != .device && audioOutput != .loopback {
                throw ContractError.invalidField("audioOutput")
            }
            guard base == .idle || !processes.isEmpty, reason == nil, let value, value.isFinite, value >= 0,
                  value <= 9_007_199_254_740_991,
                  (metric.unit != .count && metric.unit != .bytes) || value.rounded() == value
            else { throw ContractError.invalidField("processes/value/reason") }
        } else {
            guard value == nil, let reason, !reason.isEmpty else { throw ContractError.invalidField("value/reason") }
        }
        self.schemaVersion = 1
        self.scenario = scenario
        self.build = build
        self.commit = commit
        self.round = round
        self.point = point
        self.monotonicNs = monotonicNs
        self.cache = cache
        self.audioOutput = audioOutput
        self.outputPath = outputPath
        self.processGroup = processGroup
        self.processes = processes
        self.metric = metric
        self.unit = metric.unit
        self.status = status
        self.value = value
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case schemaVersion, scenario, build, commit, round, point, monotonicNs, cache
        case audioOutput, outputPath, processGroup, processes, metric, unit, status, value, reason
    }

    public init(from decoder: any Decoder) throws {
        try rejectUnknownKeys(decoder, allowed: CodingKeys.allCases.map(\.rawValue))
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        guard try fields.decode(Int.self, forKey: .schemaVersion) == 1 else {
            throw ContractError.invalidField("schemaVersion")
        }
        let metric = try fields.decode(Metric.self, forKey: .metric)
        guard try fields.decode(Unit.self, forKey: .unit) == metric.unit else {
            throw ContractError.invalidField("unit")
        }
        try self.init(
            scenario: fields.decode(Scenario.self, forKey: .scenario),
            build: fields.decode(Build.self, forKey: .build),
            commit: fields.decode(String.self, forKey: .commit),
            round: fields.decode(Int32.self, forKey: .round),
            point: fields.decode(String.self, forKey: .point),
            monotonicNs: fields.decode(UInt64.self, forKey: .monotonicNs),
            cache: fields.decode(Cache.self, forKey: .cache),
            audioOutput: fields.decode(AudioOutput.self, forKey: .audioOutput),
            outputPath: fields.decode(String.self, forKey: .outputPath),
            processGroup: fields.decode(String.self, forKey: .processGroup),
            processes: fields.decode([Process].self, forKey: .processes),
            metric: metric,
            status: fields.decode(Status.self, forKey: .status),
            value: fields.contains(.value) ? fields.decode(Double.self, forKey: .value) : nil,
            reason: fields.contains(.reason) ? fields.decode(String.self, forKey: .reason) : nil
        )
    }
}

// 合成的 keyed container 会静默略过拼错的字段，基准格式需与封闭的 Schema 一致。
private struct FieldName: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

private func rejectUnknownKeys(_ decoder: any Decoder, allowed: [String]) throws {
    let fields = try decoder.container(keyedBy: FieldName.self)
    if let key = fields.allKeys.first(where: { !allowed.contains($0.stringValue) }) {
        throw ContractError.invalidField(key.stringValue)
    }
}
