import Darwin
import Foundation
import JavaScriptCore
import Security
import os

enum SourceGlobalPolicy {
    case minimal
    case probe
}

/// 每个 VM 独占一条线程，创建、计时唤醒、桥调用及销毁均在同一 RunLoop。
private final class ScriptExecutor {
    private let thread: Thread

    init(onExit: @escaping @Sendable () -> Void = {}) {
        thread = Thread {
            defer { onExit() }
            let port = Port()
            RunLoop.current.add(port, forMode: .default)
            while !Thread.current.isCancelled {
                autoreleasepool { _ = RunLoop.current.run(mode: .default, before: .distantFuture) }
            }
            port.invalidate()
        }
        thread.name = "com.lxmusic.source.js"
        thread.start()
    }

    private final class Job: NSObject {
        var action: (() -> Void)?

        @objc func execute() {
            action?()
            action = nil
        }
    }

    func check() { precondition(Thread.current === thread) }

    func sync<T>(_ body: () -> T) -> T {
        if Thread.current === thread { return body() }
        // waitUntilDone 等待 execute 返回，返回前已释放借用的闭包。
        return withoutActuallyEscaping(body) { operation in
            var result: T!
            let job = Job()
            job.action = { result = operation() }
            job.perform(#selector(Job.execute), on: thread, with: nil, waitUntilDone: true)
            return result
        }
    }

    func async(_ body: @escaping () -> Void) {
        let job = Job()
        job.action = body
        job.perform(#selector(Job.execute), on: thread, with: nil, waitUntilDone: false)
    }

    func activate(_ timer: DispatchSourceTimer, _ action: @escaping () -> Void) {
        timer.setEventHandler { [weak self] in self?.async(action) }
        timer.activate()
    }

    deinit {
        sync {
            Thread.current.cancel()
            CFRunLoopStop(CFRunLoopGetCurrent())
        }
    }
}

final class SourceHostEngine {
    private let executor = ScriptExecutor()
    private let policy: SourceGlobalPolicy
    private var runtime: ScriptRuntime?
    private var source: String?
    private var generation: UInt64?
    private var requestIDs = Set<String>()
    // 退役 VM 仍占用名额，避免连续取消时积压执行监听器的线程。
    private let slots = DispatchSemaphore(value: 8)
    private var pending: [String: IsolatedRequest] = [:]
    private let counters = OSAllocatedUnfairLock(initialState: RuntimeCounters())

    init(policy: SourceGlobalPolicy = .minimal) {
        self.policy = policy
    }

    var timerStatistics: (active: Int, fired: Int, errors: Int) {
        // 请求线程可能正向引擎提交终态，不能在引擎线程上同步等待它。
        let (main, requests) = executor.sync { (runtime?.timerCount ?? 0, Array(pending.values)) }
        let active = requests.reduce(main) { $0 + $1.timerCount }
        return counters.withLock { (active, $0.fired, $0.errors) }
    }

    func perform(_ command: HostCommand) -> HostResult {
        executor.sync { execute(command) }
    }

    deinit { executor.sync { reset(reason: .hostUnavailable) } }

    private func reset(reason: SourceHostError = .superseded) {
        executor.check()
        runtime?.close()
        runtime = nil
        source = nil
        for request in pending.values { request.finish(.failure(reason)) }
        pending.removeAll()
        requestIDs.removeAll()
    }

    private func execute(_ command: HostCommand) -> HostResult {
        executor.check()
        do throws(SourceHostError) {
            try command.validate()
            switch command {
            case .checkSandbox:
                return .failure(.invalidRequest) // 仅 XPC 入口处理。
            case .ping:
                guard let start = try? processStartTime(getpid()) else { throw SourceHostError.hostUnavailable }
                return .pid(getpid(), startTime: start)
            case .loadScript(let next, _, let text):
                guard generation.map({ next > $0 }) ?? true else { throw SourceHostError.superseded }
                reset()
                generation = next
                let fresh = try ScriptRuntime(executor: executor, policy: policy, counters: counters)
                _ = try Self.run(text, in: fresh.context)
                runtime = fresh
                source = text
                return .done
            case .unloadScript(let current):
                guard generation == current else { throw SourceHostError.superseded }
                reset()
                return .done
            case .evaluate(let current, let id, let text, _):
                guard generation == current, let context = runtime?.context else { throw SourceHostError.superseded }
                guard requestIDs.insert(id).inserted else { throw SourceHostError.duplicateRequest }
                let result = try Self.run(text, in: context)
                return .json(try Self.serialize(result, in: context))
            }
        } catch {
            return .failure(error)
        }
    }

    // MARK: - A05 可复用的宿主内入口。同步 evaluate 及现有 XPC 信封保持原契约。

    struct RequestBinding {
        let generation: UInt64
        let requestId: String
        let signal: JSValue
    }

    /// install 仅供受信任的桥在重放原文前绑定闭包。不得将请求键或控制器注入全局。
    /// JSValue 只在专用线程使用，完成回调在其他线程接收已序列化的终态。
    func startIsolated(
        _ command: HostCommand,
        install: (JSContext, RequestBinding) -> Void = { _, _ in },
        completion: @escaping @Sendable (HostResult) -> Void
    ) {
        let start = DispatchTime.now()
        do { try command.validate() } catch {
            return DispatchQueue.global().async { completion(.failure(error)) }
        }
        guard case .evaluate(let current, let id, let text, let timeout) = command else {
            return DispatchQueue.global().async { completion(.failure(.invalidRequest)) }
        }
        let deadline = start + .milliseconds(timeout)
        let admission = executor.sync { () -> (IsolatedRequest, String)? in
            do throws(SourceHostError) {
                guard generation == current, let source else { throw SourceHostError.superseded }
                guard !requestIDs.contains(id) else { throw SourceHostError.duplicateRequest }
                guard DispatchTime.now() < deadline else { throw SourceHostError.timeout }
                guard slots.wait(timeout: .now()) == .success else { throw SourceHostError.hostUnavailable }
                requestIDs.insert(id)
                let request = IsolatedRequest(slots: slots, deadline: deadline, completion: completion)
                pending[id] = request
                executor.activate(request.timeout) { [weak self, weak request] in
                    guard let self, let request, self.pending[id] === request else { return }
                    self.stop(id, reason: .timeout)
                }
                return (request, source)
            } catch {
                DispatchQueue.global().async { completion(.failure(error)) }
                return nil
            }
        }
        guard let (request, source) = admission else { return }
        // 调用方等待 install 返回，引擎线程始终可以处理其他请求的取消、超时与结算。
        request.executor.sync {
            guard !request.timeout.isCancelled else { return }
            do throws(SourceHostError) {
                let vm = try ScriptRuntime(executor: request.executor, policy: policy, counters: counters,
                                           requestTimeout: request.timeout)
                request.runtime = vm
                guard !request.timeout.isCancelled else { return }
                install(vm.context, RequestBinding(generation: current, requestId: id, signal: vm.signal))
                guard vm.context.exception == nil else {
                    vm.context.exception = nil
                    throw SourceHostError.hostUnavailable
                }
                guard !request.timeout.isCancelled else { return }
                _ = try Self.run(source, in: vm.context)
                guard !request.timeout.isCancelled else { return }
                guard DispatchTime.now() < deadline else { throw SourceHostError.timeout }
                let result = try Self.run(text, in: vm.context)
                guard !request.timeout.isCancelled else { return }
                try vm.watch(result) { [weak self, weak request, weak vm] ok, value in
                    guard let request, !request.timeout.isCancelled, let vm else { return }
                    request.executor.check()
                    do throws(SourceHostError) {
                        guard ok else { throw SourceHostError.scriptException }
                        let data = try Self.serialize(value, in: vm.context)
                        self?.settle(id, request, .json(data))
                    } catch {
                        self?.settle(id, request, .failure(error))
                    }
                }
            } catch {
                settle(id, request, .failure(error))
            }
        }
    }

    private func settle(_ id: String, _ request: IsolatedRequest, _ outcome: HostResult) {
        executor.sync {
            guard pending[id] === request else { return }
            if outcome == .failure(.timeout) { return stop(id, reason: .timeout) }
            pending.removeValue(forKey: id)
            request.finish(outcome)
        }
    }

    func cancelIsolated(generation current: UInt64, requestId: String) {
        executor.sync {
            executor.check()
            if generation == current { stop(requestId, reason: .cancelled) }
        }
    }

    private func stop(_ id: String, reason: SourceHostError) {
        executor.check()
        guard let request = pending.removeValue(forKey: id) else { return }
        // 先撤销定时器并提交唯一终态。监听器即使兑现原 Promise 也不能再次结算。
        request.finish(.failure(reason)) { $0.notifyAbort() }
    }

    private static func run(_ text: String, in context: JSContext) throws(SourceHostError) -> JSValue {
        defer { context.exception = nil }
        let script = JSStringCreateWithCFString(text as CFString)
        defer { JSStringRelease(script) }
        guard JSCheckScriptSyntax(context.jsGlobalContextRef, script, nil, 1, nil) else { throw .syntaxError }
        // 只取异常标志，不读取异常内容。
        var exception: JSValueRef?
        guard let result = JSEvaluateScript(context.jsGlobalContextRef, script, nil, nil, 1, &exception),
              exception == nil, let value = JSValue(jsValueRef: result, in: context)
        else { throw .scriptException }
        return value
    }

    private static func serialize(_ value: JSValue, in context: JSContext) throws(SourceHostError) -> Data {
        defer { context.exception = nil }
        guard !value.isUndefined, !value.isNumber || value.toDouble().isFinite else { throw .invalidResponse }
        var exception: JSValueRef?
        guard let json = JSValueCreateJSONString(context.jsGlobalContextRef, value.jsValueRef, 0, &exception)
        else { throw .invalidResponse }
        defer { JSStringRelease(json) }
        guard JSStringGetLength(json) <= HostCommand.resultLimit else { throw .responseTooLarge }
        let text = JSStringCopyCFString(nil, json) as String
        guard text.utf8.count <= HostCommand.resultLimit else { throw .responseTooLarge }
        return Data(text.utf8)
    }
}

private final class IsolatedRequest {
    let executor: ScriptExecutor
    let timeout = DispatchSource.makeTimerSource(queue: .global())
    // runtime 仅由请求线程访问。跨线程只传递宿主终态和计时源的取消标志。
    var runtime: ScriptRuntime?
    var timerCount: Int { executor.sync { runtime?.timerCount ?? 0 } }
    private let deadline: DispatchTime
    private let completion: @Sendable (HostResult) -> Void

    init(slots: DispatchSemaphore, deadline: DispatchTime, completion: @escaping @Sendable (HostResult) -> Void) {
        executor = ScriptExecutor { slots.signal() }
        self.deadline = deadline
        self.completion = completion
        timeout.schedule(deadline: deadline)
    }

    // 仅由引擎线程在移除归属时调用。清理和通知不占用引擎线程。
    // 仅显式中止路径传入通知，避免主程序经析构路径链接 JSC 执行限时逻辑。
    func finish(_ result: HostResult, afterClose: ((ScriptRuntime) -> Void)? = nil) {
        timeout.cancel()
        let outcome = DispatchTime.now() < deadline ? result : .failure(.timeout)
        DispatchQueue.global().async { [completion] in completion(outcome) }
        executor.async { [self] in
            guard let vm = runtime else { return }
            runtime = nil
            vm.close()
            afterClose?(vm)
        }
    }
}

private struct RuntimeCounters {
    var fired = 0
    var errors = 0
}

// MARK: - 一个 VM 只持有一个唤醒源。按截止时间和登记顺序逐个进入 JS。

private final class ScriptRuntime {
    let context: JSContext
    private let executor: ScriptExecutor
    private let wakeup: DispatchSourceTimer
    private var armed = DispatchTime.distantFuture
    private let counters: OSAllocatedUnfairLock<RuntimeCounters>
    private let requestTimeout: DispatchSourceTimer?
    private var isClosed: Bool { wakeup.isCancelled || requestTimeout?.isCancelled == true }
    private var control: JSValue!
    private var nextID: Int32 = 0
    private struct Timer {
        var deadline: DispatchTime
        let interval: Int?
        let callback: JSValue
    }
    private var timers: [Int32: Timer] = [:]
    var timerCount: Int { executor.check(); return timers.count }
    var signal: JSValue { control.forProperty("signal") }

    init(executor: ScriptExecutor, policy: SourceGlobalPolicy, counters: OSAllocatedUnfairLock<RuntimeCounters>,
         requestTimeout: DispatchSourceTimer? = nil) throws(SourceHostError) {
        executor.check()
        self.executor = executor
        guard let context = JSContext() else { throw .hostUnavailable }
        self.context = context
        self.counters = counters
        self.requestTimeout = requestTimeout
        wakeup = DispatchSource.makeTimerSource(queue: .global())
        executor.activate(wakeup) { [weak self] in self?.fire() }

        // 只向引导函数传参，不在全局留下原生对象或临时桥名。反向引用必须为弱引用。
        let schedule: @convention(block) (JSValue, Int32, Bool) -> Int32 = { [weak self] fn, delay, repeats in
            self?.schedule(fn, delay: Int(delay), repeats: repeats) ?? 0
        }
        let clear: @convention(block) (Int32) -> Void = { [weak self] id in
            self?.executor.check()
            self?.timers.removeValue(forKey: id)
        }
        let report: @convention(block) () -> Void = { [weak self] in
            self?.executor.check()
            self?.counters.withLock { $0.errors += 1 }
        }
        let random: @convention(block) (Int32) -> String? = { count in
            guard (1...65536).contains(count) else { return nil }
            var bytes = Data(count: Int(count))
            let status = bytes.withUnsafeMutableBytes {
                SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!)
            }
            return status == errSecSuccess ? bytes.base64EncodedString() : nil
        }
        let host: @convention(block) (String) -> String? = { Self.canonicalHost($0) }
        defer { context.exception = nil }
        guard let bootstrap = context.evaluateScript(Self.bootstrap),
              let api = bootstrap.call(withArguments: [schedule, clear, report, random, host, policy == .probe]),
              context.exception == nil, api.isObject else { throw .hostUnavailable }
        control = api
    }

    func watch(_ value: JSValue, settle: @escaping @convention(block) (Bool, JSValue) -> Void) throws(SourceHostError) {
        defer { context.exception = nil }
        control.invokeMethod("watch", withArguments: [value, settle])
        guard context.exception == nil else { throw .scriptException }
    }

    // macOS JSC 导出此限时接口，但公开 SDK 头文件未声明。缺失时不执行无保护的通知。
    private typealias Terminate = @convention(c) (JSContextRef?, UnsafeMutableRawPointer?) -> Bool
    private typealias SetLimit = @convention(c) (JSContextGroupRef, Double, Terminate?, UnsafeMutableRawPointer?) -> Void
    private static let setLimit: SetLimit? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "JSContextGroupSetExecutionTimeLimit")
        else { return nil }
        return unsafeBitCast(symbol, to: SetLimit.self)
    }()

    func notifyAbort() {
        executor.check()
        guard let limit = Self.setLimit, let group = JSContextGetGroup(context.jsGlobalContextRef) else { return }
        // 独立 VM 已退役，限时覆盖监听器和退出 JS 前的微任务，不再恢复或复用该 VM。
        limit(group, 0.010, nil, nil)
        control.invokeMethod("abort", withArguments: [])
        context.exception = nil
    }

    func close() {
        executor.check()
        wakeup.cancel()
        context.exception = nil
        timers.removeAll()
    }

    deinit { wakeup.cancel() }

    private func schedule(_ fn: JSValue, delay: Int, repeats: Bool) -> Int32 {
        executor.check()
        guard !isClosed, timers.count < 1024 else { return 0 }
        repeat { nextID = nextID == .max ? 1 : nextID + 1 } while timers[nextID] != nil
        let deadline = DispatchTime.now() + .milliseconds(max(delay, 0))
        timers[nextID] = Timer(deadline: deadline, interval: repeats ? max(delay, 1) : nil, callback: fn)
        if deadline < armed {
            armed = deadline
            wakeup.schedule(deadline: deadline)
        }
        return nextID
    }

    private func fire() {
        executor.check()
        armed = .distantFuture
        guard !isClosed, let (id, timer) = timers.min(by: {
            ($0.value.deadline, $0.key) < ($1.value.deadline, $1.key)
        }) else { return }
        guard timer.deadline <= .now() else {
            armed = timer.deadline
            wakeup.schedule(deadline: timer.deadline)
            return
        }
        if let interval = timer.interval {
            timers[id]?.deadline = .now() + .milliseconds(interval)
        } else {
            timers.removeValue(forKey: id)
        }
        counters.withLock { $0.fired += 1 }
        // 定时器脱离了 XPC 单次命令的看门狗，异步死循环也须能结束宿主。
        let watchdog = DispatchSource.makeTimerSource(queue: .global())
        watchdog.schedule(deadline: .now() + .milliseconds(HostCommand.defaultTimeout + 1000))
        watchdog.setEventHandler { _exit(EXIT_FAILURE) }
        watchdog.activate()
        defer { watchdog.cancel() }
        timer.callback.call(withArguments: [])
        if context.exception != nil {
            counters.withLock { $0.errors += 1 }
            context.exception = nil
        }
        if !isClosed, let next = timers.values.lazy.map(\.deadline).min(), next < armed {
            armed = next
            wakeup.schedule(deadline: next)
        }
    }
}

// MARK: - 无 I/O 的脚本环境。XPC 目标与辅助进程均直接编译此文件。

private extension ScriptRuntime {
    static let bootstrap = #"""
    ((schedule, clear, report, random, canonicalHost, probe) => {
      'use strict'
      const root = globalThis
      Object.defineProperty(root, 'WebAssembly', { value: undefined, writable: false, configurable: false })
      const namedError = (name, message) => Object.assign(new Error(message), { name })
      const then = Function.call.bind(Promise.prototype.then)
      const resolved = Promise.resolve()
      const invoke = (fn, receiver, args) => {
        try {
          const result = Reflect.apply(fn, receiver, args)
          if (result instanceof Promise) then(result, undefined, () => report())
        } catch { report() }
      }
      const register = repeats => (fn, delay = 0, ...args) => {
        if (typeof fn !== 'function') throw new TypeError('Expected timer callback')
        const id = schedule(() => invoke(fn, root, args), Math.max(0, delay | 0), repeats)
        if (!id) throw new RangeError('Timer limit (1024)')
        return id
      }
      const cancel = id => { clear(id | 0) }
      const queueMicrotask = fn => {
        if (typeof fn !== 'function') throw new TypeError('Expected microtask callback')
        then(resolved, () => invoke(fn, undefined, []))
      }
      const discard = () => {}
      const console = Object.freeze({ log: discard, info: discard, warn: discard, debug: discard,
        error: discard, trace: discard, assert: discard, dir: discard, table: discard })
      if (probe) {
        function blocked() { throw namedError('SecurityError', 'Direct network access disabled') }
        function needsDOM() { throw namedError('NotSupportedError', 'Requires DOM') }
        const document = new Proxy(Object.create(null), {
          get: needsDOM, set: needsDOM, has: needsDOM, defineProperty: needsDOM, deleteProperty: needsDOM,
          getOwnPropertyDescriptor: needsDOM, ownKeys: needsDOM, getPrototypeOf: needsDOM,
          setPrototypeOf: needsDOM, isExtensible: needsDOM, preventExtensions: needsDOM
        })
        Object.assign(root, { window: root, document, fetch: blocked, XMLHttpRequest: blocked, WebSocket: blocked })
      }

      const token = {}
      let abortSignal
      class AbortSignal {
        #aborted = false
        #reason
        #listeners = []
        #removals = new Set()
        #onabort = null
        #dispatch = event => this.#onabort?.call(this, event)
        constructor(key) {
          if (key !== token) throw new TypeError('Illegal constructor')
        }
        get aborted() { return this.#aborted }
        get reason() { return this.#reason }
        get onabort() { return this.#onabort }
        set onabort(fn) {
          this.#onabort = typeof fn === 'function' ? fn : null
          if (this.#onabort) this.addEventListener('abort', this.#dispatch)
          else this.removeEventListener('abort', this.#dispatch)
        }
        throwIfAborted() { if (this.#aborted) throw this.#reason }
        addEventListener(type, fn, options) {
          if (type !== 'abort' || fn == null || this.#aborted) return
          const capture = typeof options === 'boolean' ? options : !!options?.capture
          const signal = options?.signal
          if (signal !== undefined && signal.#aborted) return
          if (this.#listeners.some(l => l.fn === fn && l.capture === capture)) return
          const listener = { fn, capture, signal }
          if (signal) {
            listener.remove = () => this.#remove(listener)
            signal.#removals.add(listener.remove)
          }
          this.#listeners.push(listener)
        }
        removeEventListener(type, fn, options) {
          if (type !== 'abort') return
          const capture = typeof options === 'boolean' ? options : !!options?.capture
          const listener = this.#listeners.find(l => l.fn === fn && l.capture === capture)
          if (listener) this.#remove(listener)
        }
        #remove(listener) {
          if (listener.signal) listener.signal.#removals.delete(listener.remove)
          this.#listeners = this.#listeners.filter(l => l !== listener)
        }
        static abort(reason) {
          const signal = new AbortSignal(token)
          abortSignal(signal, reason)
          return signal
        }
        static {
          abortSignal = (signal, reason) => {
            if (signal.#aborted) return
            signal.#aborted = true
            signal.#reason = reason === undefined ? namedError('AbortError', 'Aborted') : reason
            // 先执行关联信号的移除算法，防止 onabort 重入目标信号时触发旧监听。
            for (const remove of signal.#removals) remove()
            const event = { type: 'abort', target: signal, currentTarget: signal }
            for (const listener of signal.#listeners) {
              if (!signal.#listeners.includes(listener)) continue
              if (listener.signal) listener.signal.#removals.delete(listener.remove)
              const fn = listener.fn
              if (typeof fn === 'function') invoke(fn, signal, [event])
              else invoke(() => fn.handleEvent(event), signal, [])
            }
            signal.#listeners = []
          }
        }
      }
      class AbortController {
        #signal = new AbortSignal(token)
        get signal() { return this.#signal }
        abort(reason) { abortSignal(this.#signal, reason) }
      }

      \#(textCodecs)
      \#(urlAPI)

      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
      function btoa(input) {
        if (!arguments.length) throw new TypeError('Missing input')
        const s = String(input)
        let result = '', bits = 0, buffer = 0
        for (let i = 0; i < s.length; i++) {
          const byte = s.charCodeAt(i)
          if (byte > 255) throw namedError('InvalidCharacterError', 'Expected Latin-1')
          buffer = (buffer << 8) | byte
          bits += 8
          while (bits >= 6) result += alphabet[(buffer >> (bits -= 6)) & 63]
        }
        if (bits) result += alphabet[(buffer << (6 - bits)) & 63]
        return result.padEnd(Math.ceil(result.length / 4) * 4, '=')
      }
      function atob(input) {
        if (!arguments.length) throw new TypeError('Missing input')
        let s = String(input).replace(/[\t\n\f\r ]/g, '')
        if (s.length % 4 === 0) s = s.replace(/={1,2}$/, '')
        if (s.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(s))
          throw namedError('InvalidCharacterError', 'Invalid Base64')
        let result = '', bits = 0, buffer = 0
        for (const ch of s) {
          buffer = (buffer << 6) | alphabet.indexOf(ch)
          bits += 6
          if (bits >= 8) result += String.fromCharCode((buffer >> (bits -= 8)) & 255)
        }
        return result
      }

      const typed = Object.getPrototypeOf(Uint8Array.prototype)
      const getter = key => Function.call.bind(Object.getOwnPropertyDescriptor(typed, key).get)
      const kind = getter(Symbol.toStringTag), byteLength = getter('byteLength')
      const buffer = getter('buffer'), offset = getter('byteOffset')
      const crypto = Object.freeze({
        getRandomValues(view) {
          if (!/^(?:(?:Int|Uint)(?:8|16|32)|Uint8Clamped|BigInt64|BigUint64)Array$/.test(kind(view)))
            throw namedError('TypeMismatchError', 'Expected integer typed array')
          const n = byteLength(view)
          if (n > 65536) throw namedError('QuotaExceededError', 'Random byte limit (65536)')
          if (!n) return view
          const encoded = random(n)
          if (typeof encoded !== 'string') throw namedError('OperationError', 'Random source unavailable')
          const binary = atob(encoded), out = new Uint8Array(buffer(view), offset(view), n)
          for (let i = 0; i < n; i++) out[i] = binary.charCodeAt(i)
          return view
        }
      })

      Object.assign(root, { setTimeout: register(false), setInterval: register(true),
        clearTimeout: cancel, clearInterval: cancel, console, queueMicrotask,
        AbortController, AbortSignal, TextEncoder, TextDecoder, URL, URLSearchParams, atob, btoa, crypto })
      const signal = new AbortSignal(token)
      return {
        signal,
        abort: () => abortSignal(signal),
        async watch(value, settle) {
          try { settle(true, await value) } catch { settle(false, undefined) }
        }
      }
    })
    """#

    static let textCodecs = #"""
    // Web IDL USVString 会替换孤立的 UTF-16 代理码元。
    const usv = value => String(value).replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
      s => s.length === 2 ? s : '\uFFFD')
    class TextEncoder {
      get encoding() { return 'utf-8' }
      encode(input = '') {
        const binary = unescape(encodeURIComponent(usv(input)))
        const out = new Uint8Array(binary.length)
        for (let i = 0; i < out.length; i++) out[i] = binary.charCodeAt(i)
        return out
      }
      encodeInto(input, destination) {
        if (kind(destination) !== 'Uint8Array') throw new TypeError('Expected Uint8Array')
        let read = 0, written = 0
        for (const ch of usv(input)) {
          const bytes = this.encode(ch)
          if (written + bytes.length > destination.length) break
          destination.set(bytes, written)
          written += bytes.length
          read += ch.length
        }
        return { read, written }
      }
    }
    class TextDecoder {
      #fatal
      #ignoreBOM
      #start = true
      #tail = new Uint8Array()
      constructor(label = 'utf-8', options) {
        if (!['utf-8','utf8','unicode-1-1-utf-8','unicode11utf8','unicode20utf8','x-unicode20utf8']
            .includes(String(label).trim().toLowerCase())) throw new RangeError('Unsupported encoding')
        this.#fatal = !!options?.fatal
        this.#ignoreBOM = !!options?.ignoreBOM
      }
      get encoding() { return 'utf-8' }
      get fatal() { return this.#fatal }
      get ignoreBOM() { return this.#ignoreBOM }
      decode(input = new Uint8Array(), options) {
        let bytes
        if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input)
        else throw new TypeError('Expected BufferSource')
        if (this.#tail.length) {
          const joined = new Uint8Array(this.#tail.length + bytes.length)
          joined.set(this.#tail)
          joined.set(bytes, this.#tail.length)
          bytes = joined
          this.#tail = new Uint8Array()
        }
        const stream = !!options?.stream
        let result = ''
        const emit = cp => {
          if (!this.#start || this.#ignoreBOM || cp !== 0xfeff) result += String.fromCodePoint(cp)
          this.#start = false
        }
        const invalid = () => {
          if (this.#fatal) {
            this.#start = true
            throw new TypeError('Invalid UTF-8')
          }
          emit(0xfffd)
        }
        scan: for (let i = 0; i < bytes.length;) {
          const start = i, lead = bytes[i++]
          if (lead < 128) { emit(lead); continue }
          if (lead < 0xc2 || lead > 0xf4) { invalid(); continue }
          let need = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3
          let cp = lead & (0x3f >> need)
          let low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80
          let high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf
          while (need--) {
            if (i === bytes.length) {
              if (stream) this.#tail = bytes.slice(start)
              else invalid()
              break scan
            }
            // 非法续字节须由下一轮重新处理，不能吞掉后续 ASCII。
            if (bytes[i] < low || bytes[i] > high) { invalid(); continue scan }
            cp = (cp << 6) | (bytes[i++] & 63)
            low = 0x80
            high = 0xbf
          }
          emit(cp)
        }
        if (!stream) this.#start = true
        return result
      }
    }
    """#

    /// inet_pton 和 Foundation 只做字面量与 IDNA 转换，不解析 DNS，也不作地址准入判定。
    static func canonicalHost(_ name: String) -> String? {
        // C 字符串在 NUL 处截断，不能只验证输入的有效前缀。
        guard !name.isEmpty, !name.utf8.contains(0) else { return nil }
        if name.hasPrefix("[") && name.hasSuffix("]") {
            var address = in6_addr()
            guard inet_pton(AF_INET6, String(name.dropFirst().dropLast()), &address) == 1 else { return nil }
            let words = withUnsafeBytes(of: address) { bytes in
                stride(from: 0, to: 16, by: 2).map { Int(bytes[$0]) * 256 + Int(bytes[$0 + 1]) }
            }
            var best = 0..<0
            var start = 0
            for (index, word) in words.enumerated() {
                if word != 0 { start = index + 1 }
                else if index + 1 - start > best.count { best = start..<(index + 1) }
            }
            var parts = words.map { String($0, radix: 16) }
            if best.count > 1 {
                parts.replaceSubrange(best, with: [""])
                if best.lowerBound == 0 { parts.insert("", at: 0) }
                if best.upperBound == 8 { parts.append("") }
            }
            return "[" + parts.joined(separator: ":") + "]"
        }
        guard let url = URL(string: "http://" + name + "/"),
              let ascii = url.host(percentEncoded: false)?.lowercased(),
              !ascii.isEmpty, ascii.utf8.allSatisfy({ $0 < 128 }) else { return nil }
        return ascii
    }

    static let urlAPI = #"""
    const escapeByte = ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
    const formEncode = s => encodeURIComponent(s).replace(/[!'()~]/g, escapeByte).replace(/%20/g, '+')
    const formDecode = s => {
      s = s.replace(/\+/g, ' ')
      try { return decodeURIComponent(s) } catch {
        const bytes = new TextEncoder().encode(s), out = []
        for (let i = 0; i < bytes.length; i++) {
          if (bytes[i] === 37 && i + 2 < bytes.length) {
            const hex = String.fromCharCode(bytes[i+1], bytes[i+2])
            if (/^[\da-f]{2}$/i.test(hex)) { out.push(parseInt(hex, 16)); i += 2; continue }
          }
          out.push(bytes[i])
        }
        return new TextDecoder('utf-8', { ignoreBOM: true }).decode(Uint8Array.from(out))
      }
    }
    const parseQuery = query => query.split('&').filter(Boolean).map(field => {
      const i = field.indexOf('=')
      return i < 0 ? [formDecode(field), ''] : [formDecode(field.slice(0, i)), formDecode(field.slice(i+1))]
    })
    let bindParams, replaceParams
    class URLSearchParams {
      #pairs = []
      #changed = () => {}
      static {
        bindParams = (params, changed) => { params.#changed = changed }
        replaceParams = (params, query) => { params.#pairs = parseQuery(query) }
      }
      constructor(init = '') {
        if (init !== null && typeof init === 'object') {
          for (const pair of (init[Symbol.iterator] ? init : Object.entries(init))) {
            if (pair == null || !pair[Symbol.iterator]) throw new TypeError('Expected pair')
            const entries = Array.from(pair, usv)
            if (entries.length !== 2) throw new TypeError('Expected pair')
            this.#pairs.push(entries)
          }
        } else this.#pairs = parseQuery(usv(init ?? '').replace(/^\?/, ''))
      }
      get size() { return this.#pairs.length }
      append(key, value) {
        if (arguments.length < 2) throw new TypeError('Expected name and value')
        this.#pairs.push([usv(key), usv(value)])
        this.#changed()
      }
      delete(key, value) {
        if (!arguments.length) throw new TypeError('Expected name')
        key = usv(key)
        if (value !== undefined) value = usv(value)
        this.#pairs = this.#pairs.filter(([k, v]) => k !== key || (value !== undefined && v !== value))
        this.#changed()
      }
      get(key) {
        if (!arguments.length) throw new TypeError('Expected name')
        return this.getAll(key)[0] ?? null
      }
      getAll(key) {
        if (!arguments.length) throw new TypeError('Expected name')
        key = usv(key)
        return this.#pairs.filter(([k]) => k === key).map(pair => pair[1])
      }
      has(key, value) {
        if (!arguments.length) throw new TypeError('Expected name')
        const all = this.getAll(key)
        return value === undefined ? all.length > 0 : all.includes(usv(value))
      }
      set(key, value) {
        if (arguments.length < 2) throw new TypeError('Expected name and value')
        key = usv(key)
        value = usv(value)
        let found = false
        this.#pairs = this.#pairs.filter(pair => {
          if (pair[0] !== key) return true
          if (found) return false
          pair[1] = value
          found = true
          return true
        })
        if (!found) this.#pairs.push([key, value])
        this.#changed()
      }
      sort() {
        this.#pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        this.#changed()
      }
      *entries() { for (let i = 0; i < this.size; i++) yield [...this.#pairs[i]] }
      *keys() { for (const [key] of this) yield key }
      *values() { for (const [, value] of this) yield value }
      [Symbol.iterator]() { return this.entries() }
      forEach(fn, receiver) {
        if (typeof fn !== 'function') throw new TypeError('Expected callback')
        for (const [k, v] of this) fn.call(receiver, v, k, this)
      }
      toString() { return this.#pairs.map(([k, v]) => formEncode(k) + '=' + formEncode(v)).join('&') }
    }

    const invalidURL = () => { throw new TypeError('Invalid URL') }
    const defaults = new Map([['http:',80],['https:',443],['ws:',80],['wss:',443],['ftp:',21]])
    const encodePart = (s, reserved) => s.replace(/[^\x21-\x7e]/gu, encodeURIComponent).replace(reserved, escapeByte)
    const stripTabsAndNewlines = s => s.replace(/[\t\n\r]/g, '')
    const queryPart = s => encodePart(s, /["#'<>]/g)
    const fragmentPart = s => encodePart(s, /["<>\x60]/g)
    const pathPart = path => {
      const segments = path.split('/'), result = []
      for (let i = 0; i < segments.length; i++) {
        const part = segments[i], dot = part.replace(/%2e/ig, '.')
        if (dot === '.' || dot === '..') {
          if (dot === '..' && result.length > 1) result.pop()
          if (i === segments.length - 1) result.push('')
        } else result.push(encodePart(part, /["#<>?^\x60{}]/g))
      }
      return result.join('/')
    }
    const hostName = raw => {
      if (raw.startsWith('[')) return canonicalHost(raw) || invalidURL()
      try { raw = decodeURIComponent(raw) } catch { invalidURL() }
      if (!raw || /[\x00-\x20\x7f#%\/:<>?@\[\\\]\^|]/.test(raw)) invalidURL()
      const name = canonicalHost(raw) || invalidURL()
      // 特殊协议的数字主机可使用短写、八进制和十六进制。
      const fields = name.replace(/\.$/, '').split('.')
      if (!/^(?:\d+|0x[\da-f]*)$/.test(fields.at(-1))) return name
      if (fields.length > 4) invalidURL()
      let address = 0
      fields.forEach((field, i) => {
        if (!/^(?:0x[\da-f]*|0[0-7]*|[1-9]\d*)$/.test(field)) invalidURL()
        const n = field === '0x' ? 0 : /^0[0-7]/.test(field) ? parseInt(field, 8) : Number(field)
        const last = i === fields.length - 1
        if (n >= (last ? 256 ** (4-i) : 256)) invalidURL()
        address += last ? n : n * 256 ** (3-i)
      })
      return [24,16,8,0].map(bits => (address >>> bits) & 255).join('.')
    }
    const parseURL = (input, base) => {
      let text = stripTabsAndNewlines(usv(input).replace(/^[\0- ]+|[\0- ]+$/g, ''))
      const scheme = /^[a-z][a-z\d+.-]*:/i.exec(text)?.[0].toLowerCase()
      const protocol = scheme || base?.protocol || invalidURL()
      const special = defaults.has(protocol)
      if (scheme) text = text.slice(scheme.length)
      const [, main, query, fragment] = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(text)
      let path = special ? main.replace(/\\/g, '/') : main
      let search = query ? '?' + queryPart(query.slice(1)) : ''
      const hash = fragment ? '#' + fragmentPart(fragment.slice(1)) : ''
      let username = '', password = '', hostname = '', port = '', authority = false
      if (path.startsWith('//') || (special && scheme && scheme !== base?.protocol)) {
        authority = true
        path = special ? path.replace(/^\/+/, '') : path.slice(2)
        const end = path.indexOf('/')
        let server = end < 0 ? path : path.slice(0, end)
        path = end < 0 ? (special ? '/' : '') : path.slice(end)
        const at = server.lastIndexOf('@')
        if (at >= 0) {
          const [user, ...pass] = server.slice(0, at).split(':')
          username = encodePart(user, /["#<>?@\[\]\\^|:;=\x60{}]/g)
          password = encodePart(pass.join(':'), /["#<>?@\[\]\\^|:;=\x60{}]/g)
          server = server.slice(at+1)
        }
        const match = /^(\[[^\]]+\]|[^:]*)(?::(\d*))?$/.exec(server)
        if (!match || Number(match[2]) > 65535) invalidURL()
        if (match[1] || special || at >= 0 || match[2]) hostname = hostName(match[1])
        if (match[2] && +match[2] !== defaults.get(protocol)) port = String(+match[2])
      } else if (!scheme || special) {
        if (!base || !base.authority) invalidURL()
        username = base.username
        password = base.password
        hostname = base.hostname
        port = base.port
        authority = true
        if (!path) {
          path = base.pathname
          if (!query) search = base.search
        } else if (!path.startsWith('/')) path = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1) + path
      }
      const pathname = authority ? pathPart(path) : encodePart(path, /["<>]/g)
      return { protocol, username, password, hostname, port, pathname, search, hash, authority }
    }
    class URL {
      #parts
      #params = new URLSearchParams()
      constructor(input, base) {
        this.#parts = parseURL(input, base === undefined ? undefined : parseURL(base))
        replaceParams(this.#params, this.search.slice(1))
        bindParams(this.#params, () => {
          const q = this.#params.toString()
          this.#parts.search = q ? '?' + q : ''
        })
      }
      get protocol() { return this.#parts.protocol }
      get username() { return this.#parts.username }
      get password() { return this.#parts.password }
      get host() { return this.hostname + (this.port ? ':' + this.port : '') }
      get hostname() { return this.#parts.hostname }
      get port() { return this.#parts.port }
      get origin() { return defaults.has(this.protocol) ? this.protocol + '//' + this.host : 'null' }
      get pathname() { return this.#parts.pathname }
      set pathname(value) {
        let path = stripTabsAndNewlines(usv(value))
        if (defaults.has(this.protocol)) path = path.replace(/\\/g, '/')
        this.#parts.pathname = pathPart(path.startsWith('/') ? path : '/' + path)
      }
      get searchParams() { return this.#params }
      get search() { return this.#parts.search === '?' ? '' : this.#parts.search }
      set search(value) {
        const s = usv(value)
        this.#parts.search = s ? '?' + queryPart(stripTabsAndNewlines(s.replace(/^\?/, ''))) : ''
        replaceParams(this.#params, this.search.slice(1))
      }
      get hash() { return this.#parts.hash === '#' ? '' : this.#parts.hash }
      set hash(value) {
        const s = usv(value)
        this.#parts.hash = s ? '#' + fragmentPart(stripTabsAndNewlines(s.replace(/^#/, ''))) : ''
      }
      get href() {
        const auth = this.username + (this.password ? ':' + this.password : '')
        const prefix = this.#parts.authority ? '//' + (auth ? auth + '@' : '') + this.host : ''
        return this.protocol + prefix + this.pathname + this.#parts.search + this.#parts.hash
      }
      set href(value) {
        this.#parts = parseURL(value)
        replaceParams(this.#params, this.search.slice(1))
      }
      toString() { return this.href }
      toJSON() { return this.href }
    }
    """#
}
