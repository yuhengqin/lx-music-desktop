import Foundation
import JavaScriptCore
import LXNetwork
import os
import Testing
@_spi(HostCheck) @testable import LXSource
@testable import LXSourceHostRuntime

private let origin = "https://source.example.invalid/"

private func waitForHTTP(_ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(3)
    while !condition() && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(5)) }
    try #require(condition())
}

private final class HTTPStub: ScriptRequestExecutor {
    struct Entry: Sendable {
        let request: ScriptHTTPRequest
        let reply: ScriptHTTPCompletion
        var cancelled = 0
    }
    private let state = OSAllocatedUnfairLock(initialState: [Entry]())
    var entries: [Entry] { state.withLock { $0 } }

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        let index = state.withLock { entries in
            entries.append(Entry(request: request, reply: completion))
            return entries.count - 1
        }
        return { [weak self] in
            self?.state.withLock { $0[index].cancelled += 1 }
            completion(.failure(.network))
        }
    }

    func reply(_ index: Int, _ text: String) {
        entries[index].reply(.success(ScriptHTTPResponse(statusCode: 200, statusMessage: "OK",
            headers: ["content-type": "text/plain"], raw: Data(text.utf8))))
    }
}

@Test("请求策略只新增冻结对象上的 request，拒绝非法地址与有副作用的选项")
func requestSurface() async throws {
    let stub = HTTPStub(), engine = SourceHostEngine(requestExecutor: stub)
    try #require(engine.load("""
        let calls = [], accessed = 0, sync = true
        function fail(e, r, b) { calls.push([e instanceof Error, e.message, r, b, sync]) }
        const bad = { get method() { accessed++; throw 1 } }
        for (const url of [null, 1, '', 'http://127.1..', 'ftp://demo.invalid']) lx.request(url, bad, fail)()
        for (const options of [bad, {headers:{ get bad() { accessed++ } }},
          {body:{ get bad() { accessed++ } }}, {headers:{X:'a\\r\\nb'}}, {body:'a'.repeat(5242881)},
          {body:new Uint8Array(5242881)}, {body:new Array(10000000)}, {method:'CONNECT'},
          {headers:{x:'x'.repeat(65537)}}]) lx.request('\(origin)', options, fail)()
        const cycle = {}; cycle.loop = cycle
        lx.request('\(origin)', {body:cycle}, fail)()
        sync = false
        """) == .done)
    engine.check("""
        return Reflect.ownKeys(lx).join() === 'utils,request' && Object.isFrozen(lx) &&
          Object.getOwnPropertyDescriptor(globalThis,'lx').writable === false &&
          ['require','process','Buffer','utility','fetch','XMLHttpRequest','WebSocket','WebAssembly',
           'ObjC','FileManager','URLSession','signal','begin','stop','receive','validate'].every(k => typeof globalThis[k] === 'undefined') &&
          accessed === 0 && calls.length === 15 && calls.every(([e,m,r,b,s]) => e && m && r === null && b === null && !s) &&
          calls[3][1] === 'Local or reserved address is not allowed' && calls[4][1] === 'Unsupported URL protocol'
        """)
    #expect(stub.entries.isEmpty)
}

@Test("首个真值、JSON 与表单、原型篡改、二进制视图、响应解析和终态去重")
func requestPayloads() async throws {
    let stub = HTTPStub(), engine = SourceHostEngine(requestExecutor: stub)
    try #require(engine.load("""
        let calls = []
        function callback(e, r, b) {
          calls.push([e === null, r.statusCode, r.statusMessage, r.headers['content-type'],
            r.bytes, r.raw instanceof Uint8Array, r.body === b, b, this === lx])
        }
        const url = '\(origin)'
        lx.request(url, null, callback)
        lx.request(url, {method:'post', headers:{'Content-Type':'application/json','X-Test':1},
          timeout:123.9, body:{id:1, list:[2,null]},form:{id:2}}, callback)
        lx.request(url, {method:'post',body:'',form:{id:'乐 +',q:[1,2]},formData:{id:3}}, callback)
        lx.request(url, {formData:{id:3}}, callback)
        lx.request(url, {method:'post',body:'body',form:{id:2}}, callback)
        const bytes = new Uint8Array([1,2,3]).subarray(1)
        Object.defineProperty(bytes,'byteLength',{value:0})
        lx.request(url, {method:'put',body:bytes}, callback)
        bytes[0] = 9
        Object.prototype.method = 'CONNECT'
        Object.prototype.toJSON = () => {throw 1}
        Object.getOwnPropertyDescriptor = JSON.parse = JSON.stringify = () => {throw 1}
        lx.request(url, {form:{id:4}}, callback)
        delete Object.prototype.toJSON
        """) == .done)
    let entries = stub.entries
    try #require(entries.count == 7)
    let post = try entries[1].request.validated()
    #expect(post.httpBody == Data(#"{"id":1,"list":[2,null]}"#.utf8))
    #expect(post.value(forHTTPHeaderField: "X-Test") == "1")
    #expect(post.httpMethod == "POST" && post.timeoutInterval == 0.123)
    #expect(entries[2].request.body == Data("id=%E4%B9%90%20%2B&q[]=1&q[]=2".utf8))
    #expect(entries[2].request.formEncoded)
    #expect(try entries[3].request.validated().url?.query == "id=3")
    #expect(entries[4].request.body == Data("body".utf8))
    #expect(entries[5].request.body == Data([2, 3]))
    #expect(entries[6].request.method == "GET")
    let samples = [#"{"ok":true}"#, "文本", "null", "[1]", "42", "true", "\"a\""]
    for (i, sample) in samples.enumerated() {
        stub.reply(i, sample)
        entries[i].reply(.failure(.network))
    }
    try await waitForHTTP { engine.evaluate("calls.length") == .json(Data("7".utf8)) }
    engine.check("""
        return calls.every(([ok,status,message,type,n,raw,same,b,receiver]) =>
          ok && status === 200 && message === 'OK' && type === 'text/plain' && n > 0 && raw && same && receiver) &&
          calls[0][7].ok && calls[1][4] === 6 && calls[1][7] === '文本' && calls[2][7] === null &&
          calls[3][7][0] === 1 && calls[4][7] === 42 && calls[5][7] === true && calls[6][7] === 'a'
        """)
}

@Test("手动重复取消、迟到响应和最终原始数据超限均只回调一次")
func manualCancel() async throws {
    let stub = HTTPStub(), engine = SourceHostEngine(requestExecutor: stub)
    try #require(engine.load("""
        const calls = []
        const start = () => lx.request('\(origin)', {}, (err, r, b) => {
          if (err instanceof Error && r === null && b === null) calls.push(err.message)
          else calls.push('异常')
        })
        const cancel = start()
        cancel(); cancel()
        const cancelLate = start()
        """) == .done)
    try #require(stub.entries.count == 2)
    #expect(stub.entries[0].cancelled == 1)
    stub.reply(0, "迟到")
    stub.entries[1].reply(.success(ScriptHTTPResponse(statusCode: 200, statusMessage: "OK", headers: [:],
                                                     raw: Data(count: 5242881))))
    stub.reply(1, "迟到")
    try await waitForHTTP { engine.evaluate("calls.length") == .json(Data("2".utf8)) }
    engine.check("cancelLate(); return calls.join() === 'Cancel request,Response body size exceeded limit'")
}

@Test("三个 VM 跨 await 挂起后只中止 A，已取消上下文再次请求走微任务")
func isolatedHTTP() async throws {
    for manual in [true, false] {
        let stub = HTTPStub(), engine = SourceHostEngine(requestExecutor: stub)
        let callbacks = OSAllocatedUnfairLock(initialState: [String: [String]]())
        let results = OSAllocatedUnfairLock(initialState: [String: [HostResult]]())
        try #require(engine.load("""
            async function handle(id) {
              await Promise.resolve()
              await new Promise(resolve => setTimeout(resolve, 1))
              return new Promise(resolve => {
                const cancel = lx.request('\(origin)' + id, {}, (err, r, body) => {
                  record(err ? err.message : body)
                  if (err && !\(manual)) {
                    let sync = true
                    lx.request('http://127.1/', {}, e => record(sync ? '同步' : e.message + ' 异步'))()
                    sync = false
                  }
                  resolve(err ? err.message : body)
                })
                if (id === 'A' && \(manual)) {
                  const timer = setInterval(() => {
                    if (ready()) { clearInterval(timer); cancel(); cancel() }
                  }, 2)
                }
              })
            }
            """) == .done)
        for id in ["A", "B", "C"] {
            engine.startIsolated(.evaluate(generation: 1, requestId: id, expressionOrAction: "handle('\(id)')", timeout: 3000)) {
                context, binding in
                #expect(binding.requestId == id)
                let record: @convention(block) (String) -> Void = { value in
                    callbacks.withLock { $0[id, default: []].append(value) }
                }
                let ready: @convention(block) () -> Bool = { stub.entries.count == 3 }
                context.setObject(record, forKeyedSubscript: "record" as NSString)
                context.setObject(ready, forKeyedSubscript: "ready" as NSString)
            } completion: { outcome in results.withLock { $0[id, default: []].append(outcome) } }
        }
        try await waitForHTTP { stub.entries.count == 3 }
        if !manual {
            engine.cancelIsolated(generation: 1, requestId: "A")
            engine.cancelIsolated(generation: 1, requestId: "A")
        }
        try await waitForHTTP { stub.entries.contains { $0.cancelled > 0 } }
        for (i, entry) in stub.entries.enumerated() {
            let id = String(entry.request.url.suffix(1))
            #expect(entry.cancelled == (id == "A" ? 1 : 0))
            stub.reply(i, id)
            stub.reply(i, "迟到")
        }
        try await waitForHTTP { results.withLock { $0.count == 3 } && callbacks.withLock { $0.count == 3 } }
        let expected: HostResult = manual ? .json(Data(#""Cancel request""#.utf8)) : .failure(.cancelled)
        #expect(results.withLock { $0["A"] } == [expected])
        #expect(callbacks.withLock { $0["A"] } == (manual ? ["Cancel request"] : ["Cancel request","Cancel request 异步"]))
        for id in ["B","C"] {
            #expect(results.withLock { $0[id] } == [.json(Data("\"\(id)\"".utf8))])
            #expect(callbacks.withLock { $0[id] } == [id])
        }
        #expect(stub.entries.count == 3)
    }
}

@Test("卸载和换代撤销主 VM 和独立 VM 的传输，迟到结果不能复用旧键")
func httpTeardown() async throws {
    let stub = HTTPStub(), engine = SourceHostEngine(requestExecutor: stub)
    let results = OSAllocatedUnfairLock(initialState: [HostResult]())
    for generation: UInt64 in [1, 2] {
        try #require(engine.load("let n = 0; lx.request('\(origin)', {}, () => n++)", generation: generation) == .done)
        await engine.startIsolated(.evaluate(generation: generation, requestId: "same",
            expressionOrAction: "new Promise(() => {})", timeout: 3000)) { outcome in
                results.withLock { $0.append(outcome) }
            }?.waitForInitialEvaluation()
        if generation == 2 { #expect(engine.perform(.unloadScript(generation: 2)) == .done) }
    }
    try await waitForHTTP { results.withLock { $0.count == 2 } && stub.entries.filter { $0.cancelled == 1 }.count == 4 }
    #expect(results.withLock { $0 } == [.failure(.superseded), .failure(.superseded)])
    try #require(engine.load("let n = 0", generation: 3) == .done)
    for i in stub.entries.indices { stub.reply(i, "迟到") }
    #expect(engine.evaluate("n", generation: 3) == .json(Data("0".utf8)))
}

@Test("主进程复核反向信封的实例、代次、归属、地址与单次终态")
func brokerBoundary() async throws {
    let stub = HTTPStub(), broker = HTTPBroker(stub)
    let instance = UUID().uuidString
    func transfer(_ id: String?, instanceId: String, generation: UInt64 = 1, url: String = origin,
                  reply: @escaping @Sendable (Data) -> Void) throws {
        let identity = HTTPIdentity(instanceId: instanceId, generation: generation, requestId: id, transferId: UUID())
        broker.transfer(try PropertyListEncoder().encode(ScriptHTTPRequest(url: url)),
                        identity: try PropertyListEncoder().encode(identity), withReply: reply)
    }
    let replies = Replies()
    let reply: @Sendable (Data) -> Void = replies.receive
    try transfer(nil, instanceId: instance, reply: reply)
    let load = HostRequest(command: .loadScript(generation: 1, scriptId: "a", source: "1"), expectedInstanceId: instance)
    broker.prepare(load)
    try transfer(nil, instanceId: "旧实例", reply: reply)
    try transfer(nil, instanceId: instance, generation: 2, reply: reply)
    try transfer("A", instanceId: instance, reply: reply)
    try transfer(nil, instanceId: instance, url: "http://127.1", reply: reply)
    try await waitForHTTP { replies.values.count == 5 }
    #expect(stub.entries.isEmpty)
    #expect(replies.values == Array(repeating: "Cancel request", count: 4) + [ScriptHTTPError.blocked.rawValue])
    broker.revoke(load)
    func command(_ id: String, _ mode: HostRequest.Mode) -> HostRequest {
        HostRequest(command: .evaluate(generation: 1, requestId: id, expressionOrAction: "1", timeout: 2000),
                    expectedInstanceId: instance, mode: mode)
    }
    for id in ["A","B","C"] {
        broker.prepare(command(id, .isolated))
        try transfer(id, instanceId: instance, reply: reply)
    }
    try await waitForHTTP { stub.entries.count == 3 }
    broker.prepare(command("A", .cancel))
    stub.reply(0, "迟到")
    stub.reply(1, "B")
    stub.reply(1, "迟到")
    broker.invalidate()
    stub.reply(2, "迟到")
    broker.invalidate()
    #expect(stub.entries.map(\.cancelled) == [1, 0, 1])
    #expect(Array(replies.values.dropFirst(5)) == ["Cancel request","B","Cancel request"])
}

private let loadRequest = HostRequest(command: .loadScript(generation: 1, scriptId: "a", source: "1"),
                                      expectedInstanceId: "host")

private func owner(_ id: String) -> HostRequest {
    HostRequest(command: .evaluate(generation: 1, requestId: id, expressionOrAction: "1", timeout: 2000),
                expectedInstanceId: "host", mode: .isolated)
}

private func identity(_ id: String?) throws -> Data {
    try PropertyListEncoder().encode(HTTPIdentity(instanceId: "host", generation: 1, requestId: id, transferId: UUID()))
}

private final class Replies: Sendable {
    private let results = OSAllocatedUnfairLock(initialState: [String]())
    var values: [String] { results.withLock { $0 } }

    func receive(_ data: Data) {
        do {
            let value: String
            switch try PropertyListDecoder().decode(HTTPReply.self, from: data) {
            case .failure(let error): value = error.rawValue
            case .response(let response): value = String(decoding: response.raw, as: UTF8.self)
            }
            results.withLock { $0.append(value) }
        } catch { Issue.record(error) }
    }
}

private final class BlockedExecutor: ScriptRequestExecutor {
    let gate = DispatchSemaphore(value: 0)
    let stub = HTTPStub()

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        let cancel = stub.execute(request, completion: completion)
        if gate.wait(timeout: .now() + 4) != .success { Issue.record("控制操作被执行队列阻塞") }
        return cancel
    }
}

@Test("执行器阻塞时，正文解码前按归属、连接、总字节拒绝，控制操作直接回收积压")
func brokerBackpressure() async throws {
    let slow = BlockedExecutor(), broker = HTTPBroker(slow)
    defer { slow.gate.signal() }
    let payload = try PropertyListEncoder().encode(ScriptHTTPRequest(url: origin))
    let replies = Replies(), rejected = Replies()
    broker.prepare(loadRequest)
    for _ in 0..<16 { broker.transfer(payload, identity: try identity(nil), withReply: replies.receive) }
    try await waitForHTTP { slow.stub.entries.count == 1 }
    // 非法正文也应在解码之前得到额度错误。
    broker.transfer(Data(), identity: try identity(nil), withReply: rejected.receive)
    #expect(rejected.values == [ScriptHTTPError.overloaded.rawValue])
    let start = ContinuousClock.now
    broker.revoke(loadRequest)
    #expect(broker.usage.count == 0 && broker.usage.bytes == 0)
    for id in ["A", "B", "C", "D", "E"] { broker.prepare(owner(id)) }
    for id in ["A", "B", "C", "D"] {
        for _ in 0..<16 { broker.transfer(payload, identity: try identity(id), withReply: replies.receive) }
        if id == "A" { broker.transfer(Data(), identity: try identity(id), withReply: rejected.receive) }
    }
    #expect(broker.usage.count == 64)
    broker.transfer(Data(), identity: try identity("E"), withReply: rejected.receive)
    #expect(rejected.values == Array(repeating: ScriptHTTPError.overloaded.rawValue, count: 3))
    broker.revoke(owner("A"))
    #expect(broker.usage.count == 48)
    let large = Data(count: HTTPMessage.wireLimit)
    for _ in 0..<6 { broker.transfer(large, identity: try identity("E"), withReply: replies.receive) }
    #expect(broker.usage.count == 54 && broker.usage.bytes <= HTTPMessage.byteLimit)
    broker.transfer(large, identity: try identity("E"), withReply: rejected.receive)
    #expect(rejected.values == Array(repeating: ScriptHTTPError.overloaded.rawValue, count: 4))
    broker.invalidate()
    #expect(start.duration(to: .now) < .seconds(1))
    #expect(broker.usage.count == 0 && broker.usage.bytes == 0)
    #expect(replies.values == Array(repeating: ScriptHTTPError.cancelled.rawValue, count: 86))
    slow.gate.signal()
    try await waitForHTTP { slow.stub.entries.first?.cancelled == 1 }
    #expect(slow.stub.entries.count == 1)
}

@Test("加载授权关闭后，已撤销的 A 不能借用同代加载归属，B 仍能请求")
func brokerLoadScope() async throws {
    let stub = HTTPStub(), broker = HTTPBroker(stub), replies = Replies()
    let payload = try PropertyListEncoder().encode(ScriptHTTPRequest(url: origin))
    broker.prepare(loadRequest)
    broker.revoke(loadRequest)
    broker.prepare(owner("A"))
    broker.prepare(owner("B"))
    broker.revoke(owner("A"))
    for id: String? in ["A", nil] { broker.transfer(payload, identity: try identity(id), withReply: replies.receive) }
    #expect(replies.values == ["Cancel request", "Cancel request"])
    broker.transfer(Data(), identity: try identity("B"), withReply: replies.receive)
    broker.transfer(payload, identity: try identity("B"), withReply: replies.receive)
    try await waitForHTTP { stub.entries.count == 1 }
    #expect(broker.usage.count == 1)
    stub.entries[0].reply(.failure(.timeout))
    #expect(Array(replies.values.suffix(2)) == [ScriptHTTPError.invalidOptions.rawValue, ScriptHTTPError.timeout.rawValue])
    #expect(broker.usage.count == 0 && broker.usage.bytes == 0)
}

@Test("撤回后复用完全相同的传输 UUID，旧回包不能结算新登记")
func brokerToken() async throws {
    let stub = HTTPStub(), broker = HTTPBroker(stub), replies = Replies()
    broker.prepare(loadRequest)
    broker.revoke(loadRequest)
    broker.prepare(owner("A"))
    let id = try identity("A"), payload = try PropertyListEncoder().encode(ScriptHTTPRequest(url: origin))
    broker.transfer(payload, identity: id, withReply: replies.receive)
    try await waitForHTTP { stub.entries.count == 1 }
    broker.cancelTransfer(id)
    broker.transfer(payload, identity: id, withReply: replies.receive)
    try await waitForHTTP { stub.entries.count == 2 }
    stub.reply(0, "旧传输")
    #expect(broker.usage.count == 1 && replies.values == ["Cancel request"])
    stub.reply(1, "新传输")
    #expect(replies.values == ["Cancel request", "新传输"])
    #expect(broker.usage.count == 0 && broker.usage.bytes == 0)
}

@Test("撤销回包先到时不运行 JS，退役预算覆盖多个子请求及耗时回调")
func reverseCancellationOrder() async throws {
    let stub = HTTPStub(), engine = SourceHostEngine(requestExecutor: stub)
    let events = OSAllocatedUnfairLock(initialState: [String]())
    let results = OSAllocatedUnfairLock(initialState: [String: [HostResult]]())
    let cleaned = OSAllocatedUnfairLock(initialState: false)
    try #require(engine.load("1") == .done)
    let script = """
        new Promise(resolve => {
          for (let i = 0; i < 3; ++i) {
            lx.request('\(origin)' + i, {}, (e, r, b) => {
              record([i, e.message, r === null, b === null].join(':'))
              resolve(i)
              if (i === 2) {
                const end = Date.now() + 1200
                while (Date.now() < end) {}
                record('超出预算')
              }
            })
          }
        })
        """
    for id in ["A", "B", "C"] {
        let expression = id == "A" ? script : "new Promise(r => lx.request('\(origin)\(id)', {}, (_,__,b) => r(b)))"
        await engine.startIsolated(.evaluate(generation: 1, requestId: id, expressionOrAction: expression, timeout: 3000)) {
            context, _ in
            let record: @convention(block) (String) -> Void = { value in events.withLock { $0.append(value) } }
            context.setObject(record, forKeyedSubscript: "record" as NSString)
        } completion: { result in results.withLock { $0[id, default: []].append(result) } }?.waitForInitialEvaluation()
    }
    try #require(stub.entries.count == 5)
    stub.entries[0].reply(.failure(.cancelled))
    try await waitForHTTP { stub.entries[1].cancelled == 1 && stub.entries[2].cancelled == 1 }
    #expect(events.withLock { $0.isEmpty })
    let start = ContinuousClock.now
    engine.cancelIsolated(generation: 1, requestId: "A") { cleaned.withLock { $0 = true } }
    for i in 0..<3 { stub.entries[i].reply(.failure(.cancelled)) }
    stub.reply(3, "B")
    stub.reply(4, "C")
    try await waitForHTTP { cleaned.withLock { $0 } && results.withLock { $0.count == 3 } }
    #expect(start.duration(to: .now) < .milliseconds(500))
    #expect(events.withLock { $0 } == (0..<3).map { "\($0):Cancel request:true:true" })
    #expect(results.withLock { $0["A"] } == [.failure(.cancelled)])
    for id in ["B", "C"] { #expect(results.withLock { $0[id] } == [.json(Data("\"\(id)\"".utf8))]) }
}

// 使用真实引擎和 Broker，只替换正反向 XPC 传输。此用例的执行器只返回取消。
private struct LoopbackHTTP: ScriptRequestExecutor {
    let broker: HTTPBroker
    let id: String?

    func execute(_ request: ScriptHTTPRequest, completion: @escaping ScriptHTTPCompletion) -> ScriptHTTPCancel {
        do {
            let key = try identity(id)
            broker.transfer(try PropertyListEncoder().encode(request), identity: key) { data in
                guard case .failure(let error) = try? PropertyListDecoder().decode(HTTPReply.self, from: data)
                else { Issue.record("预期撤销回包"); return }
                completion(.failure(error))
            }
            return { broker.cancelTransfer(key) }
        } catch {
            Issue.record(error)
            completion(.failure(.network))
            return {}
        }
    }
}

@Test("加载撤权移除共享 VM 的回调登记，保留的取消函数和迟到响应均无效")
func revokedLoadCallbacks() async throws {
    let stub = HTTPStub(), broker = HTTPBroker(stub)
    let engine = SourceHostEngine { _, id in LoopbackHTTP(broker: broker, id: id) }
    broker.prepare(loadRequest)
    try #require(engine.load("""
        let calls = 0
        const cancel = () => lx.request('\(origin)', {}, () => ++calls)
        const first = cancel(), second = cancel()
        """) == .done)
    try await waitForHTTP { stub.entries.count == 2 }
    broker.revoke(loadRequest)
    #expect(broker.usage.count == 0 && broker.usage.bytes == 0)
    #expect(stub.entries.map(\.cancelled) == [1, 1])
    for i in 0..<2 { stub.reply(i, "迟到") }
    // 撤销回包已在 VM 队列中。取消函数只有在 pending[id] 仍存在时才会回调。
    engine.check("first(); second(); first(); return calls === 0")
}

private final class LoopbackHost: HostConnection {
    let engine: SourceHostEngine
    let broker: HTTPBroker
    let cleaned: OSAllocatedUnfairLock<Bool>

    init(_ broker: HTTPBroker, cleaned: OSAllocatedUnfairLock<Bool>) {
        self.broker = broker
        self.cleaned = cleaned
        engine = SourceHostEngine { _, id in LoopbackHTTP(broker: broker, id: id) }
    }

    func bindPeer(_ pid: Int32, startTime: UInt64) throws -> HostProcess {
        HostProcess(pid: pid, startTime: startTime)
    }

    func send(_ request: HostRequest, reply: @escaping HostCallback) {
        broker.prepare(request)
        let respond: @Sendable (HostResult) -> Void = { [broker] result in
            broker.revoke(request)
            reply(.success(HostReply(generation: request.command.generation, requestId: request.command.requestId,
                                     instanceId: "host", result: result)))
        }
        if request.mode == .isolated { engine.startIsolated(request.command, completion: respond) }
        else { respond(engine.perform(request.command)) }
    }

    func revokeHTTP() { broker.invalidate() }

    func invalidate() -> HostCleanup? {
        #expect(broker.usage.count == 0)
        _ = engine.perform(.unloadScript(generation: 1))
        return { [cleaned] in cleaned.withLock { $0 = true } }
    }
}

@Test("同步命令空闲且调用任务已取消，卸载与换代仍先撤权并终止旧宿主", arguments: [false, true])
func cancelledSupersede(replace: Bool) async throws {
    let stub = HTTPStub(), broker = HTTPBroker(stub)
    let cleaned = OSAllocatedUnfairLock(initialState: false)
    let host = SourceHostSession { _ in LoopbackHost(broker, cleaned: cleaned) }
    try await host.loadScript(generation: 1, scriptId: "test", source: """
        function pending() { return new Promise(r => lx.request('\(origin)', {}, r)) }
        """)
    let pending = Task {
        try await host.evaluateIsolated(generation: 1, requestId: "A", expressionOrAction: "pending()")
    }
    try await waitForHTTP { stub.entries.count == 1 }
    _ = try await host.ping()
    let change = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        if replace { try await host.loadScript(generation: 2, scriptId: "next", source: "1") }
        else { try await host.unloadScript(generation: 1) }
    }
    await #expect(throws: SourceHostError.cancelled) { try await change.value }
    await #expect(throws: SourceHostError.superseded) { try await pending.value }
    let replies = Replies()
    for id: String? in ["A", nil] {
        broker.transfer(try PropertyListEncoder().encode(ScriptHTTPRequest(url: origin)),
                        identity: try identity(id), withReply: replies.receive)
    }
    #expect(replies.values == ["Cancel request", "Cancel request"])
    try await waitForHTTP { cleaned.withLock { $0 } && stub.entries.first?.cancelled == 1 }
    #expect(stub.entries.count == 1 && broker.usage.bytes == 0)
}

@Test("已取消的请求不能领取提醒，重建连接仍沿用同代发送次数")
func alertClaimOwnership() throws {
    let claims = UpdateAlertClaims()
    let replies = OSAllocatedUnfairLock(initialState: [Bool]())
    let receive: @Sendable (Bool) -> Void = { value in replies.withLock { $0.append(value) } }
    for _ in 0..<2 {
        let broker = HTTPBroker(HTTPStub(), claims: claims)
        broker.prepare(loadRequest)
        broker.revoke(loadRequest)
        broker.prepare(owner("A"))
        broker.revoke(owner("A"))
        broker.claimAlert(try identity("A"), withReply: receive)
        broker.prepare(owner("B"))
        broker.claimAlert(try identity("B"), withReply: receive)
        broker.invalidate()
    }
    #expect(replies.withLock { $0 } == [false, true, false, false])
    #expect(claims.claim(2))
    #expect(!claims.claim(1))
}
