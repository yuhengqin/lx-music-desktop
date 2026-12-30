import Foundation
import JavaScriptCore
import os
import Testing
@testable import LXSource

extension DispatchGroup {
    func waitForInitialEvaluation() async {
        await withCheckedContinuation { continuation in
            notify(queue: .global()) { continuation.resume() }
        }
    }
}

private func eventually(_ predicate: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(3)
    while !predicate() && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(5))
    }
    try #require(predicate())
}

@Test("同步、微任务、同截止顺序、延时、清除和重复定时器")
func timerOrder() async throws {
    let engine = SourceHostEngine()
    try #require(engine.load("""
        const calls = ['sync']
        setTimeout((a,b) => {
          calls.push(a+b)
          queueMicrotask(() => calls.push('inner'))
        }, 0, 't', 1)
        setTimeout(() => calls.push('t2'), 0)
        setTimeout(() => calls.push('later'), 20)
        clearTimeout(setTimeout(() => calls.push('removed'), 0))
        clearInterval(setInterval(() => calls.push('removed'), 1))
        let ticks = 0
        const interval = setInterval(() => { if (++ticks === 3) clearInterval(interval) }, 2)
        Promise.resolve().then(() => calls.push('promise'))
        queueMicrotask(() => calls.push('micro'))
        calls.push('end')
        """) == .done)
    try await eventually { engine.timerStatistics.active == 0 }
    engine.check("""
        return calls.join() === 'sync,end,promise,micro,t1,inner,t2,later' && ticks === 3
        """)
    #expect(engine.timerStatistics.fired == 6)
}

@Test("定时器回调异常、异步拒绝和微任务异常不会中断后续执行")
func timerErrors() async throws {
    let engine = SourceHostEngine()
    try #require(engine.load("""
        let done = false
        queueMicrotask(() => { throw 'synthetic' })
        setTimeout(() => { throw {toString(){throw 1}} }, 0)
        setTimeout(async () => { await Promise.resolve(); throw 1 }, 0)
        setTimeout(() => { done = true }, 5)
        """) == .done)
    try await eventually { engine.timerStatistics.active == 0 }
    #expect(engine.timerStatistics.errors == 3)
    engine.check("return done")
    #expect(engine.evaluate("setTimeout('1', 0)") == .failure(.scriptException))
}

@Test("单 VM 最多 1024 个定时器，释放槽位后继续注册")
func timerQuota() throws {
    let engine = SourceHostEngine()
    try #require(engine.load("const ids = Array.from({length:1024}, () => setTimeout(()=>{}, 60000))") == .done)
    #expect(engine.timerStatistics.active == 1024)
    engine.check("""
        try { setInterval(()=>{}, 1) } catch(e) {
          return e instanceof RangeError && e.message.includes('1024')
        }
        """)
    engine.check("clearInterval(ids.pop()); return setTimeout(()=>{}, 60000) > 0")
    #expect(engine.timerStatistics.active == 1024)
    #expect(engine.perform(.unloadScript(generation: 1)) == .done)
    #expect(engine.timerStatistics.active == 0)
}

@Test("卸载、换代和失败加载均停止旧 VM，宿主计数不再增长")
func timerTeardown() async throws {
    let engine = SourceHostEngine()
    let script = """
        let n = 0
        setInterval(() => ++n, 2)
        setTimeout(() => ++n, 100)
        """
    try #require(engine.load(script) == .done)
    try await eventually { engine.timerStatistics.fired > 0 }
    #expect(engine.perform(.unloadScript(generation: 1)) == .done)
    let unloaded = engine.timerStatistics
    #expect(unloaded.active == 0)
    try await Task.sleep(for: .milliseconds(120))
    #expect(engine.timerStatistics.fired == unloaded.fired)
    try #require(engine.load(script, generation: 2) == .done)
    try await eventually { engine.timerStatistics.fired > unloaded.fired }
    try #require(engine.load(generation: 3) == .done)
    let replaced = engine.timerStatistics
    #expect(replaced.active == 0)
    #expect(engine.load(script + "\nthrow 1", generation: 4) == .failure(.scriptException))
    try await Task.sleep(for: .milliseconds(120))
    #expect(engine.timerStatistics.fired == replaced.fired)
    #expect(engine.timerStatistics.active == 0)
}

// 测试桥在原生闭包内记录归属。JS 提供的标签只用作比对值，不参与选择请求。
private final class RequestLog: Sendable {
    private struct State {
        var events: [String: [String]] = [:]
        var results: [String: [HostResult]] = [:]
        var completedAt: [String: ContinuousClock.Instant] = [:]
        var released = false
    }
    private let state = OSAllocatedUnfairLock(initialState: State())

    func completedAt(_ id: String) -> ContinuousClock.Instant? { state.withLock { $0.completedAt[id] } }
    func release() { state.withLock { $0.released = true } }
    func events(_ id: String) -> [String] { state.withLock { $0.events[id] ?? [] } }
    func results(_ id: String) -> [HostResult] { state.withLock { $0.results[id] ?? [] } }

    @discardableResult
    func start(_ engine: SourceHostEngine, _ id: String, _ expression: String,
               generation: UInt64 = 1, timeout: Int = 5000) -> Thread? {
        var worker: Thread?
        let command = HostCommand.evaluate(generation: generation, requestId: id,
                                           expressionOrAction: expression, timeout: timeout)
        engine.startIsolated(command) { [self] context, binding in
            let owner = binding.requestId, thread = Thread.current
            worker = thread
            let record: @convention(block) (String) -> Void = { [self] value in
                #expect(Thread.current === thread)
                state.withLock { $0.events[owner, default: []].append(value) }
            }
            let ready: @convention(block) () -> Bool = { [self] in state.withLock { $0.released } }
            context.setObject(record, forKeyedSubscript: "record" as NSString)
            context.setObject(ready, forKeyedSubscript: "ready" as NSString)
            context.setObject(binding.signal, forKeyedSubscript: "testSignal" as NSString)
        } completion: { [self] result in
            state.withLock {
                $0.completedAt[id] = .now
                $0.results[id, default: []].append(result)
            }
        }?.wait()
        return worker
    }
}

@Test("三个交错请求跨 await、嵌套 Promise 和 Promise.all，仅 A 收到 abort")
func isolatedInterleaving() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    try #require(engine.load("""
        let shared = 0
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
        async function handle(label, ms) {
          const mark = phase => record([label,phase,testSignal.aborted].join(':'))
          ++shared
          testSignal.addEventListener('abort', () => mark('abort'))
          mark('start')
          await Promise.resolve()
          mark('await')
          const nested = async (stage, delay) => {
            await sleep(delay)
            await new Promise(resolve => Promise.resolve().then(() => resolve(Promise.resolve())))
            mark(stage)
          }
          await Promise.all([nested('left', ms), nested('right', ms+3)])
          try { await (async () => { await sleep(1); throw 42 })() }
          catch (e) { if (e === 42) mark('caught') }
          mark('waiting')
          while (!ready()) await sleep(3)
          mark('done')
          return [label, shared, testSignal.aborted]
        }
        """) == .done)
    let ids = ["A", "B", "C"]
    for (index, id) in ids.enumerated() {
        log.start(engine, id, "handle('\(id)', \(6-index*2))")
    }
    try await eventually { ids.allSatisfy { log.events($0).last == "\($0):waiting:false" } }
    #expect(engine.timerStatistics.active == 3)
    engine.cancelIsolated(generation: 2, requestId: "B")
    engine.cancelIsolated(generation: 1, requestId: "A")
    engine.cancelIsolated(generation: 1, requestId: "A")
    #expect(engine.timerStatistics.active == 2)
    log.release()
    try await eventually {
        ids.allSatisfy { !log.results($0).isEmpty } && log.events("A").last == "A:abort:true"
    }
    for id in ids {
        let stages = ["start", "await", "left", "right", "caught", "waiting"].map { "\(id):\($0):false" }
        #expect(log.events(id) == stages + [id == "A" ? "A:abort:true" : "\(id):done:false"])
        let expected: HostResult = id == "A" ? .failure(.cancelled) : .json(Data("[\"\(id)\",1,false]".utf8))
        #expect(log.results(id) == [expected])
    }
    #expect(engine.timerStatistics.active == 0)
    engine.check("return shared === 0 && typeof testSignal === 'undefined'")
}

@Test("跨 await 拒绝只返回脚本异常，取消监听同步兑现也只产生一个终态")
func isolatedFailure() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    try #require(engine.load() == .done)
    log.start(engine, "error", "(async()=>{await new Promise(r=>setTimeout(r,1));throw 'synthetic'})()")
    log.start(engine, "cancel", """
        new Promise(resolve => {
          testSignal.addEventListener('abort', () => {record('aborted');resolve('late')})
          setInterval(() => {}, 1000)
        })
        """)
    log.start(engine, "timeout", """
        new Promise(() => {
          testSignal.addEventListener('abort', () => record('timeout'))
          setInterval(() => {}, 1000)
        })
        """, timeout: 100)
    engine.cancelIsolated(generation: 1, requestId: "cancel")
    try await eventually {
        ["error", "cancel", "timeout"].allSatisfy { !log.results($0).isEmpty }
          && !log.events("cancel").isEmpty && !log.events("timeout").isEmpty
    }
    #expect(log.results("error") == [.failure(.scriptException)])
    #expect(log.results("cancel") == [.failure(.cancelled)])
    #expect(log.events("cancel") == ["aborted"])
    #expect(log.results("timeout") == [.failure(.timeout)])
    #expect(log.events("timeout") == ["timeout"])
    #expect(engine.timerStatistics.active == 0)
}

@Test("独立池限制并发，切换代次撤销全部旧任务，同键可重新使用")
func isolatedGeneration() async throws {
    let engine = SourceHostEngine(), old = RequestLog(), fresh = RequestLog()
    try #require(engine.load() == .done)
    let workers = (0..<9).compactMap { i in
        old.start(engine, "\(i)", "new Promise(r => setTimeout(r, 60000))")
    }
    #expect(Set(workers.map(ObjectIdentifier.init)).count == 8)
    try await eventually { old.results("8") == [.failure(.hostUnavailable)] }
    #expect(engine.timerStatistics.active == 8)
    try #require(engine.load(generation: 2) == .done)
    #expect(engine.timerStatistics.active == 0)
    let freshWorker = try #require(fresh.start(engine, "0", "Promise.resolve(42)", generation: 2))
    engine.cancelIsolated(generation: 1, requestId: "0")
    try await eventually { (0..<8).allSatisfy { old.results("\($0)") == [.failure(.superseded)] } }
    try await eventually { fresh.results("0") == [.json(Data("42".utf8))] }
    try await eventually { freshWorker.isFinished && workers.allSatisfy(\.isFinished) }
    #expect(engine.perform(.evaluate(generation: 2, requestId: "0", expressionOrAction: "0", timeout: 50))
            == .failure(.duplicateRequest))
}

@Test("同 VM 共享模块计数，包装 Promise.then 无法覆盖原生 await")
func isolatedTrackingControl() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    try #require(engine.load("""
        let shared = 0, current = null
        const observed = []
        const run = (id, fn) => {
          const old = current
          current = id
          try { return fn() } finally { current = old }
        }
        const then = Promise.prototype.then, timer = setTimeout
        Promise.prototype.then = function(ok, fail) {
          const owner = current
          const wrap = fn => typeof fn === 'function' ? v => run(owner, () => fn(v)) : fn
          return then.call(this, wrap(ok), wrap(fail))
        }
        globalThis.setTimeout = (fn, ms) => {
          const owner = current
          return timer(() => run(owner, fn), ms)
        }
        async function handle() {
          const count = ++shared
          Promise.resolve().then(() => observed.push('then:' + current))
          await Promise.resolve()
          observed.push('await:' + current)
          await new Promise(r => setTimeout(r, 2))
          observed.push('timer:' + current)
          return count
        }
        """) == .done)
    engine.check("run('A',handle);run('B',handle);return shared === 2")
    try await eventually { engine.timerStatistics.active == 0 }
    engine.check("""
        return observed.includes('then:A') && observed.includes('then:B')
          && observed.filter(s => s === 'await:null').length === 2
          && observed.filter(s => s === 'timer:null').length === 2
        """)
    for id in ["A", "B"] { log.start(engine, id, "handle()") }
    try await eventually { ["A","B"].allSatisfy { log.results($0) == [.json(Data("1".utf8))] } }
    engine.check("return shared === 2")
}

@Test("卸载与销毁引擎均结束等待中的独立任务，不执行迟到回调")
func isolatedTeardown() async throws {
    let log = RequestLog()
    var workers: [Thread] = []
    let wait = "new Promise(resolve => setTimeout(() => {record('late');resolve(1)},100))"
    do {
        let engine = SourceHostEngine()
        try #require(engine.load() == .done)
        workers.append(try #require(log.start(engine, "unload", wait)))
        try #require(engine.perform(.unloadScript(generation: 1)) == .done)
        try #require(engine.load(generation: 2) == .done)
        workers.append(try #require(log.start(engine, "destroy", wait, generation: 2)))
        #expect(engine.timerStatistics.active == 1)
    }
    try await eventually { workers.allSatisfy(\.isFinished) }
    try await eventually { !log.results("unload").isEmpty && !log.results("destroy").isEmpty }
    try await Task.sleep(for: .milliseconds(120))
    #expect(log.results("unload") == [.failure(.superseded)])
    #expect(log.results("destroy") == [.failure(.hostUnavailable)])
    #expect(log.events("unload").isEmpty && log.events("destroy").isEmpty)
}

@Test("两个策略下主 VM 与请求 VM 都不能恢复或调用 WebAssembly")
func isolatedWebAssemblyDisabled() async throws {
    let check = """
        (() => {
          if (typeof WebAssembly !== 'undefined' || Reflect.deleteProperty(globalThis, 'WebAssembly')
              || Reflect.set(globalThis, 'WebAssembly', {})
              || Reflect.defineProperty(globalThis, 'WebAssembly', {value: {}})) return false
          try { WebAssembly.compile(new Uint8Array([0])) }
          catch (e) { return e instanceof TypeError && typeof globalThis.WebAssembly === 'undefined' }
          return false
        })()
        """
    for policy in [SourceGlobalPolicy.minimal, .probe] {
        let engine = SourceHostEngine(policy: policy), log = RequestLog()
        try #require(engine.load() == .done)
        #expect(engine.evaluate(check) == .json(Data("true".utf8)))
        log.start(engine, "wasm", check)
        try await eventually { !log.results("wasm").isEmpty }
        #expect(log.results("wasm") == [.json(Data("true".utf8))])
    }
}

@Test("受控微任务与定时器回到安装线程，清除、报错和兑现互不干扰")
func deferredCallbacks() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    try #require(engine.load() == .done)
    log.start(engine, "micro", """
        Promise.resolve().then(() => {
          record('micro')
          clearTimeout(setTimeout(() => record('removed'), 0))
          queueMicrotask(() => { throw 1 })
          return new Promise(resolve => setTimeout(() => { record('timer'); resolve(42) }, 5))
        })
        """)
    try await eventually { !log.results("micro").isEmpty }
    #expect(log.events("micro") == ["micro", "timer"])
    #expect(log.results("micro") == [.json(Data("42".utf8))])
    #expect(engine.timerStatistics.errors == 1)
    #expect(engine.timerStatistics.fired == 1)
    #expect(engine.timerStatistics.active == 0)
}

@Test("微任务与取消、卸载和换代交错，旧 VM 无迟到定时器或重复结果")
func deferredTeardown() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    for generation in 1...8 {
        let g = UInt64(generation)
        try #require(engine.load(generation: g) == .done)
        log.start(engine, "\(g)", """
            new Promise(resolve => {
              const pending = setTimeout(resolve, 60000)
              queueMicrotask(() => {
                clearTimeout(pending)
                setTimeout(() => { record('late'); resolve(1) }, 60000)
              })
            })
            """, generation: g)
        if generation.isMultiple(of: 2) { engine.cancelIsolated(generation: g, requestId: "\(g)") }
        try #require(engine.perform(.unloadScript(generation: g)) == .done)
    }
    try await eventually { (1...8).allSatisfy { !log.results("\($0)").isEmpty } }
    for i in 1...8 {
        #expect(log.results("\(i)") == [.failure(i.isMultiple(of: 2) ? .cancelled : .superseded)])
        #expect(log.events("\(i)").isEmpty)
    }
    #expect(engine.timerStatistics.active == 0)
    #expect(engine.timerStatistics.fired == 0)
}

@Test("取消和超时先提交终态，慢监听、异常与微任务不能拖住其他请求")
func isolatedAbortBudget() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    try #require(engine.load() == .done)
    for id in ["cancel", "expire"] {
        log.start(engine, id, """
            new Promise(resolve => {
              testSignal.addEventListener('abort', () => { record('throw'); throw 1 })
              testSignal.addEventListener('abort', \(id == "expire" ? "async " : "")() => {
                record('begin')
                \(id == "expire" ? "await Promise.resolve()" : "")
                const end = Date.now() + 900
                while (Date.now() < end) {}
                record('overrun')
                resolve('late')
              })
            })
            """, timeout: id == "expire" ? 100 : 5000)
    }
    log.start(engine, "B", "new Promise(r => setTimeout(() => r(2), 50))", timeout: 500)
    log.start(engine, "C", "new Promise(r => setTimeout(() => r(3), 160))", timeout: 500)
    log.start(engine, "D", "new Promise(() => {})", timeout: 130)
    let start = ContinuousClock.now
    engine.cancelIsolated(generation: 1, requestId: "cancel")
    try await eventually { !log.results("cancel").isEmpty }
    #expect(start.duration(to: .now) < .milliseconds(250))
    try await eventually { ["expire", "B", "C", "D"].allSatisfy { !log.results($0).isEmpty } }
    #expect(start.duration(to: .now) < .milliseconds(500))
    #expect(log.results("cancel") == [.failure(.cancelled)])
    #expect(log.results("expire") == [.failure(.timeout)])
    #expect(log.results("B") == [.json(Data("2".utf8))])
    #expect(log.results("C") == [.json(Data("3".utf8))])
    #expect(log.results("D") == [.failure(.timeout)])
    #expect(log.events("cancel") == ["throw", "begin"])
    #expect(log.events("expire") == ["throw", "begin"])
    #expect(engine.timerStatistics.active == 0)
}

@Test("install 异常转换后释放请求上下文并退出专用线程")
func isolatedExceptionRelease() async throws {
    let engine = SourceHostEngine()
    try #require(engine.load() == .done)
    weak var observed: JSContext?
    var worker: Thread?
    let results = OSAllocatedUnfairLock(initialState: [HostResult]())
    await engine.startIsolated(.evaluate(generation: 1, requestId: "throw", expressionOrAction: "1", timeout: 1000)) {
        context, _ in
        observed = context
        worker = Thread.current
        context.evaluateScript("throw new Error('synthetic')")
        #expect(context.exception != nil)
    } completion: { result in
        results.withLock { $0.append(result) }
    }?.waitForInitialEvaluation()
    try await eventually { results.withLock { !$0.isEmpty } }
    #expect(results.withLock { $0 } == [.failure(.hostUnavailable)])
    try await eventually { observed == nil }
    try await eventually { worker?.isFinished == true }
    engine.check("return true")
}

@Test("取消监听器阻塞期间，5 ms 和 25 ms 定时请求在各自短截止前完成")
func isolatedShortDeadlines() async throws {
    let engine = SourceHostEngine(), log = RequestLog()
    try #require(engine.load() == .done)
    let expression = """
        new Promise(() => {
          testSignal.addEventListener('abort', () => { started(); waitRelease() })
        })
        """
    let release = DispatchSemaphore(value: 0)
    defer { release.signal() }
    let began = OSAllocatedUnfairLock<ContinuousClock.Instant?>(initialState: nil)
    let startedWaiter = OSAllocatedUnfairLock<CheckedContinuation<ContinuousClock.Instant, Never>?>(initialState: nil)
    let cancelled = OSAllocatedUnfairLock(initialState: [(HostResult, ContinuousClock.Instant)]())
    var worker: Thread?
    await engine.startIsolated(.evaluate(generation: 1, requestId: "A", expressionOrAction: expression, timeout: 5000)) {
        context, binding in
        worker = Thread.current
        let started: @convention(block) () -> Void = {
            let now = ContinuousClock.now
            let waiter = startedWaiter.withLock { slot -> CheckedContinuation<ContinuousClock.Instant, Never>? in
                defer { slot = nil }
                return slot
            }
            began.withLock { $0 = now }
            waiter?.resume(returning: now)
        }
        let waitRelease: @convention(block) () -> Void = {
            _ = release.wait(timeout: .now() + .seconds(3))
        }
        context.setObject(started, forKeyedSubscript: "started" as NSString)
        context.setObject(waitRelease, forKeyedSubscript: "waitRelease" as NSString)
        context.setObject(binding.signal, forKeyedSubscript: "testSignal" as NSString)
    } completion: { result in
        cancelled.withLock { $0.append((result, .now)) }
    }?.waitForInitialEvaluation()
    // 显式等待 A 的 abort 监听器进入阻塞区后再启动 B 与 C，消除定时器先于回调及 CPU 竞争。
    let aStart = ContinuousClock.now
    let sort: ContinuousClock.Instant = await withCheckedContinuation { continuation in
        let existing = began.withLock { $0 }
        if let existing {
            continuation.resume(returning: existing)
            return
        }
        startedWaiter.withLock { $0 = continuation }
        engine.cancelIsolated(generation: 1, requestId: "A")
    }
    // 先启动较长的定时器，保留远小于 A 3000 ms 阻塞周期的独立截止时间，避免 132 项并行线程冷启动抖动。
    let cStart = ContinuousClock.now
    log.start(engine, "C", "new Promise(r => setTimeout(() => r(3), 25))", timeout: 250)
    let bStart = ContinuousClock.now
    log.start(engine, "B", "new Promise(r => setTimeout(() => r(2), 5))", timeout: 200)
    try await eventually {
        !cancelled.withLock { $0.isEmpty } && log.completedAt("B") != nil && log.completedAt("C") != nil
    }
    let a = try #require(cancelled.withLock { $0.first?.1 })
    let b = try #require(log.completedAt("B")), c = try #require(log.completedAt("C"))
    print("A \(aStart.duration(to: a)), B \(bStart.duration(to: b)), C \(cStart.duration(to: c))")
    #expect(aStart.duration(to: a) < .milliseconds(45))
    #expect(bStart.duration(to: b) < .milliseconds(200))
    #expect(cStart.duration(to: c) < .milliseconds(250))
    #expect(log.results("B") == [.json(Data("2".utf8))])
    #expect(log.results("C") == [.json(Data("3".utf8))])
    #expect(sort < b && sort < c)
    #expect(worker?.isFinished == false)
    release.signal()
    try await eventually { worker?.isFinished == true }
    print("A 阻塞开始至观测到线程退出 \(sort.duration(to: .now))")
    #expect(cancelled.withLock { $0.map(\.0) } == [.failure(.cancelled)])
}

@Test("结果越过截止点但超时定时器尚未派发时，只提交超时并通知一次中止")
func lateIsolatedSettlement() async throws {
    let timers = DispatchQueue(label: "com.lxmusic.test.deferred-timeout")
    timers.suspend()
    defer { timers.resume() }
    let engine = SourceHostEngine(timeoutQueue: timers), log = RequestLog()
    try #require(engine.load() == .done)
    let worker = try #require(log.start(engine, "late", """
        testSignal.addEventListener('abort', () => record('abort'))
        new Promise(resolve => setTimeout(() => { record('result'); resolve(42) }, 150))
        """, timeout: 100))
    try await eventually { worker.isFinished && !log.results("late").isEmpty }
    #expect(log.results("late") == [.failure(.timeout)])
    #expect(log.events("late") == ["result", "abort"])
}
