import Foundation
import LXDomain
import Testing

private typealias Sample = BenchmarkSample

@Test("双端性能样本区分实测和未测")
func benchmarkGoldens() throws {
    let measured = try golden(Sample.self, "benchmark-sample")
    let missing = try golden(Sample.self, "benchmark-unmeasured")
    #expect(measured.metric == .footprint)
    #expect(measured.build == .electron)
    #expect(measured.value == 123456789)
    #expect(measured.processes.count == 4)
    #expect(missing.build == .native)
    #expect(missing.status == .unmeasured)
    #expect(missing.reason == "noPowerReading")
    #expect(missing.value == nil)
}

@Test("双端 Schema 枚举、必填字段和指标单位与 Swift 保持一致")
func benchmarkSchemaDeclarations() throws {
    let schema = try #require(JSONSerialization.jsonObject(with: fixture("benchmark-sample.schema")) as? [String: Any])
    let properties = try #require(schema["properties"] as? [String: [String: Any]])
    let required = try #require(schema["required"] as? [String])
    let branches = try #require(schema["oneOf"] as? [[String: [String: [String: Any]]]])
    func check<T: CaseIterable & RawRepresentable>(_ name: String, _ type: T.Type) throws where T.RawValue == String {
        let values = try #require(properties[name]?["enum"] as? [String])
        #expect(Set(values) == Set(T.allCases.map(\.rawValue)))
    }
    try check("scenario", Sample.Scenario.self)
    try check("build", Sample.Build.self)
    try check("status", Sample.Status.self)
    try check("cache", Sample.Cache.self)
    try check("audioOutput", Sample.AudioOutput.self)
    try check("metric", Sample.Metric.self)
    try check("unit", Sample.Unit.self)
    let points = Sample.Point.allCases.map(\.rawValue).joined(separator: "|")
    #expect(properties["point"]?["pattern"] as? String == "^(\(points))(/[1-9][0-9]*)?$")
    var units: [String: String] = [:]
    for branch in branches {
        let rule = try #require(branch["properties"])
        let unit = try #require(rule["unit"]?["const"] as? String)
        let names = try #require(rule["metric"]?["enum"] as? [String])
        for name in names {
            #expect(units[name] == nil)
            units[name] = unit
        }
    }
    #expect(units == Dictionary(uniqueKeysWithValues: Sample.Metric.allCases.map { ($0.rawValue, $0.unit.rawValue) }))
    let input = try #require(JSONSerialization.jsonObject(with: fixture("benchmark-sample")) as? [String: Any])
    #expect(Set(input.keys) == Set(required + ["value"]))
    #expect(Set(properties.keys) == Set(required + ["value", "reason"]))
    for key in input.keys {
        var incomplete = input
        incomplete.removeValue(forKey: key)
        let data = try JSONSerialization.data(withJSONObject: incomplete)
        #expect(throws: (any Error).self) { try JSONDecoder().decode(Sample.self, from: data) }
    }
}

@Test("各指标取值、单位和失败状态往返", arguments: BenchmarkSample.Metric.allCases)
func benchmarkMetric(metric: BenchmarkSample.Metric) throws {
    let point = metric == .energy ? "window/1" : metric == .idleEnergy ? "idle/1" : "firstRow/1"
    for status in Sample.Status.allCases {
        let sample = try Sample(
            scenario: .open50k, build: .native, commit: "abcdef0", round: 1, point: point,
            monotonicNs: 0, cache: .cold, audioOutput: .none, outputPath: "run/1", processGroup: "app",
            processes: metric == .idleEnergy ? [] : [.init(pid: 1, type: "main")],
            metric: metric, status: status,
            value: status == .ok ? 0 : nil, reason: status == .ok ? nil : "scenarioInterrupted"
        )
        let decoded = try roundTrip(sample)
        #expect(decoded.unit == metric.unit)
    }
}

@Test("拒绝非法指标、计数、状态、时间戳和进程归属")
func invalidBenchmarkRows() throws {
    let input = try #require(JSONSerialization.jsonObject(with: fixture("benchmark-sample")) as? [String: Any])
    let invalid: [[String: Any]] = [
        ["point": ""], ["point": "hidden-150"], ["point": "hidden150/0"], ["point": "firstRow/01"],
        ["point": "firstRow/1/2"], ["point": "click/"], ["audioOutput": "none"], ["audioOutput": "muted"],
        ["metric": "idleEnergy", "unit": "joules", "point": "idle"],
        ["metric": "duration", "unit": "ms", "point": "window", "processes": []],
        ["metric": "energy", "unit": "joules", "point": "idle", "processes": []],
        ["unit": "unknown"], ["unit": "ms"], ["value": -1], ["value": 1.5],
        ["metric": "latency", "unit": "ms", "value": -0.1],
        ["metric": "duration", "unit": "ms", "value": -1],
        ["metric": "unknown"], ["scenario": "unknown"], ["status": "unknown"],
        ["value": NSNull()], ["reason": "unexpected"], ["reason": NSNull()],
        ["status": "failed", "reason": "bad"], ["status": "cancelled"], ["extra": true],
        ["monotonicNs": -1], ["monotonicNs": 9_007_199_254_740_992], ["round": 0],
        ["schemaVersion": 2], ["processes": []], ["processes": [["pid": 0, "type": "main"]]],
        ["processes": [["pid": 1, "type": "main"], ["pid": 1, "type": "helper"]]],
    ]
    for patch in invalid {
        let data = try JSONSerialization.data(withJSONObject: input.merging(patch) { _, new in new })
        #expect(throws: (any Error).self) { try JSONDecoder().decode(Sample.self, from: data) }
    }
}

@Test("双端配对示例逐行解码与编码，跨行关联另由 Node 检查")
func pairedExampleRowFormat() throws {
    let data = try fixture("benchmark-paired-example", extension: "jsonl")
    let rows = try data.split(separator: 10).map { try roundTrip(JSONDecoder().decode(Sample.self, from: Data($0))) }
    #expect(Set(rows.map(\.build)) == Set(Sample.Build.allCases))
    #expect(rows.contains { $0.status == .unmeasured })
    for metric in [Sample.Metric.duration, .idleEnergy] {
        #expect(rows.contains { $0.point == "idle" && $0.metric == metric && $0.processes.isEmpty })
    }
}
