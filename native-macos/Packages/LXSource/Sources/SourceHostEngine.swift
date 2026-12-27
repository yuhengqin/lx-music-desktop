import CommonCrypto
import CryptoKit
import Darwin
import Foundation
import JavaScriptCore
import Security
import os
import zlib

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
        let isUtility: Bool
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
        let schedule: @convention(block) (JSValue, Int32, Bool, Bool) -> Int32 = { [weak self] fn, delay, repeats, isUtility in
            self?.schedule(fn, delay: Int(delay), repeats: repeats, isUtility: isUtility) ?? 0
        }
        let clear: @convention(block) (Int32) -> Void = { [weak self] id in
            self?.executor.check()
            guard self?.timers[id]?.isUtility == false else { return }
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
        let utility: @convention(block) (String, JSValue, JSValue, JSValue, JSValue) -> JSValue? = {
            [weak self] operation, input, mode, key, iv in
            guard let self else { return nil }
            self.executor.check()
            defer { self.context.exception = nil }
            do throws(SourceUtils.Failure) {
                return try SourceUtils.call(operation, input, mode, key, iv, in: self.context)
            } catch {
                return JSValue(newErrorFromMessage: error.message, in: self.context)
            }
        }
        defer { context.exception = nil }
        guard let bootstrap = context.evaluateScript(Self.bootstrap),
              let api = bootstrap.call(withArguments: [schedule, clear, report, random, host, policy == .probe, utility]),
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

    private func schedule(_ fn: JSValue, delay: Int, repeats: Bool, isUtility: Bool) -> Int32 {
        executor.check()
        guard !isClosed, timers.count < 1024 else { return 0 }
        repeat { nextID = nextID == .max ? 1 : nextID + 1 } while timers[nextID] != nil
        let deadline = DispatchTime.now() + .milliseconds(max(delay, 0))
        timers[nextID] = Timer(deadline: deadline, interval: repeats ? max(delay, 1) : nil, callback: fn, isUtility: isUtility)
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
    ((schedule, clear, report, random, canonicalHost, probe, utility) => {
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
        const id = schedule(() => invoke(fn, root, args), Math.max(0, delay | 0), repeats, false)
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

      \#(sourceUtils)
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

// MARK: - lx.utils。XPC 与辅助进程的编译清单均直接引用当前文件。

private enum SourceUtils {
    static let limit = 10 * 1024 * 1024
    static let randomLimit = 1024 * 1024
    static let cipherNameLimit = 32
    struct Failure: Error {
        let message: String
        init(_ message: String) { self.message = message }
    }

    // 不经 NSArray/NSNumber 桥接。以 JSC 实际视图和底层存储为准，脚本可遮蔽长度和偏移属性。
    private static func bytes(_ value: JSValue, limit: Int = limit) throws(Failure) -> Data {
        if value.isString {
            guard let text = value.toString(), text.utf8.count <= limit else { throw Failure("Input exceeds limit") }
            return Data(text.utf8)
        }
        let ctx = value.context.jsGlobalContextRef
        guard JSValueGetTypedArrayType(ctx, value.jsValueRef, nil) == kJSTypedArrayTypeUint8Array,
              let view = JSValueToObject(ctx, value.jsValueRef, nil),
              let storage = JSObjectGetTypedArrayBuffer(ctx, view, nil) else { throw Failure("Invalid byte view") }
        let count = JSObjectGetTypedArrayByteLength(ctx, view, nil)
        let offset = JSObjectGetTypedArrayByteOffset(ctx, view, nil)
        let capacity = JSObjectGetArrayBufferByteLength(ctx, storage, nil)
        guard (0...limit).contains(count), offset >= 0, offset <= capacity, count <= capacity - offset
        else { throw Failure("Input exceeds limit") }
        if count == 0 { return Data() }
        // 指针仅到下一次 JSC 调用前有效，立即拷贝到独立存储。
        guard let base = JSObjectGetArrayBufferBytesPtr(ctx, storage, nil) else { throw Failure("Invalid byte view") }
        return Data(bytes: base.advanced(by: offset), count: count)
    }

    private static func array(_ data: Data, in context: JSContext) throws(Failure) -> JSValue {
        let ctx = context.jsGlobalContextRef
        guard data.count <= limit,
              let view = JSObjectMakeTypedArray(ctx, kJSTypedArrayTypeUint8Array, data.count, nil)
        else { throw Failure("Output exceeds limit") }
        if !data.isEmpty {
            guard let base = JSObjectGetTypedArrayBytesPtr(ctx, view, nil) else { throw Failure("Invalid byte view") }
            data.copyBytes(to: base.assumingMemoryBound(to: UInt8.self), count: data.count)
        }
        return JSValue(jsValueRef: view, in: context)
    }

    static func call(_ operation: String, _ input: JSValue, _ mode: JSValue, _ key: JSValue, _ iv: JSValue,
                     in context: JSContext) throws(Failure) -> JSValue {
        if operation == "random" {
            guard input.isNumber, let count = Int(exactly: input.toDouble()), (0...randomLimit).contains(count)
            else { throw Failure("Invalid random byte count") }
            var data = Data(count: count)
            if count > 0 {
                let status = data.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, count, $0.baseAddress!) }
                guard status == errSecSuccess else { throw Failure("Random source unavailable") }
            }
            return try array(data, in: context)
        }
        let data = try bytes(input, limit: operation == "rsa" ? 128 : limit)
        switch operation {
        case "bytes": return try array(data, in: context)
        case "utf8": return JSValue(object: String(decoding: data, as: UTF8.self), in: context)
        case "base64": return JSValue(object: data.base64EncodedString(), in: context)
        case "md5": return JSValue(object: hex(Data(Insecure.MD5.hash(data: data))), in: context)
        case "hex": return JSValue(object: hex(data), in: context)
        case "aes":
            guard mode.isString, let text = JSValueToStringCopy(context.jsGlobalContextRef, mode.jsValueRef, nil)
            else { throw Failure("Unknown cipher") }
            defer { JSStringRelease(text) }
            // 转小写可能增加 UTF-16 长度。在创建 Swift 字符串和分割模式名之前复核。
            guard JSStringGetLength(text) <= cipherNameLimit else {
                throw Failure("Cipher name exceeds limit: \(cipherNameLimit)")
            }
            guard let name = mode.toString() else { throw Failure("Unknown cipher") }
            return try array(aes(data, name, bytes(key, limit: 32), bytes(iv, limit: 4096)), in: context)
        case "rsa": return try array(rsa(data, bytes(key, limit: 4096)), in: context)
        case "deflate", "inflate":
            return try array(compress(data, inflate: operation == "inflate").get(), in: context)
        default: throw Failure("Unknown utility")
        }
    }

    private static func hex(_ data: Data) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var result = [UInt8]()
        result.reserveCapacity(data.count * 2)
        for byte in data {
            result.append(digits[Int(byte >> 4)])
            result.append(digits[Int(byte & 15)])
        }
        return String(decoding: result, as: UTF8.self)
    }

    private static func aes(_ data: Data, _ name: String, _ key: Data, _ iv: Data) throws(Failure) -> Data {
        // Electron 43 的 BoringSSL 列出 17 种 AES，缺少 192 位 CFB。
        let parts = name.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "aes", ["128", "192", "256"].contains(parts[1]),
              let bits = Int(parts[1]) else { throw Failure("Unknown cipher") }
        let mode: CCMode
        switch parts[2] {
        case "ecb": mode = CCMode(kCCModeECB)
        case "cbc": mode = CCMode(kCCModeCBC)
        case "ctr": mode = CCMode(kCCModeCTR)
        case "cfb" where bits != 192: mode = CCMode(kCCModeCFB)
        case "ofb": mode = CCMode(kCCModeOFB)
        case "gcm":
            // preload 只拼接 update 和 final，没有附加 getAuthTag()。
            guard !iv.isEmpty else { throw Failure("Invalid initialization vector") }
            guard key.count == bits / 8 else { throw Failure("Invalid key length") }
            if iv.count < 12 { return try shortIVCiphertext(data, key, iv) }
            guard let nonce = try? AES.GCM.Nonce(data: iv) else { throw Failure("Invalid initialization vector") }
            do { return try AES.GCM.seal(data, using: SymmetricKey(data: key), nonce: nonce).ciphertext }
            catch { throw Failure("AES encryption failed") }
        default: throw Failure("Unknown cipher")
        }
        guard iv.count == (mode == kCCModeECB ? 0 : kCCBlockSizeAES128) else {
            throw Failure("Invalid initialization vector")
        }
        guard key.count == bits / 8 else { throw Failure("Invalid key length") }
        return try encrypt(data, mode, key, iv)
    }

    // CryptoKit 不接受短于 12 字节的 IV，Electron 接受 1...11 字节。仅为旧桥计算
    // SP 800-38D §7.1 的密文部分，短 IV 的 GHASH 输入恰好两块。AES 仍由系统执行。
    private static func shortIVCiphertext(_ data: Data, _ key: Data, _ iv: Data) throws(Failure) -> Data {
        let zero = Data(count: 16)
        let ctr = CCMode(kCCModeCTR)
        let hashKey = try encrypt(zero, ctr, key, zero)
        var counter = [UInt8](repeating: 0, count: 16)
        var blocks = [UInt8](repeating: 0, count: 32)
        blocks.replaceSubrange(0..<iv.count, with: iv)
        blocks[31] = UInt8(iv.count * 8)
        for start in [0, 16] {
            var v = Array(hashKey)
            var product = [UInt8](repeating: 0, count: 16)
            for i in 0..<16 {
                let byte = counter[i] ^ blocks[start + i]
                for bit in (0..<8).reversed() {
                    let mask = UInt8(0) &- ((byte >> bit) & 1)
                    let reduction = (UInt8(0) &- (v[15] & 1)) & 0xe1
                    for j in (0..<16).reversed() {
                        product[j] ^= v[j] & mask
                        v[j] = (v[j] >> 1) ^ (j == 0 ? reduction : v[j - 1] << 7)
                    }
                }
            }
            counter = product
        }
        // GCM 的 inc32 只递增最后四字节。跨越低位回绕时重新初始化系统 CTR。
        let first = counter.suffix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) } &+ 1
        let beforeWrap = (Int(UInt32.max) - Int(first) + 1) * 16
        var initial = Data(counter.prefix(12))
        withUnsafeBytes(of: first.bigEndian) { initial.append(contentsOf: $0) }
        if data.count <= beforeWrap { return try encrypt(data, ctr, key, initial) }
        var result = try encrypt(data.prefix(beforeWrap), ctr, key, initial)
        initial.resetBytes(in: 12..<16)
        result.append(try encrypt(data.dropFirst(beforeWrap), ctr, key, initial))
        return result
    }

    private static func encrypt(_ data: Data, _ mode: CCMode, _ key: Data, _ iv: Data) throws(Failure) -> Data {
        let padded = mode == kCCModeECB || mode == kCCModeCBC
        let size = padded ? (data.count / 16 + 1) * 16 : data.count
        guard size <= limit else { throw Failure("Output exceeds limit") }
        if size == 0 { return Data() }
        var ref: CCCryptorRef?
        let status = key.withUnsafeBytes { k in
            iv.withUnsafeBytes { v in
                CCCryptorCreateWithMode(CCOperation(kCCEncrypt), mode, CCAlgorithm(kCCAlgorithmAES),
                    CCPadding(padded ? ccPKCS7Padding : ccNoPadding), iv.isEmpty ? nil : v.baseAddress,
                    k.baseAddress, k.count, nil, 0, 0, mode == kCCModeCTR ? CCModeOptions(kCCModeOptionCTR_BE) : 0, &ref)
            }
        }
        guard status == kCCSuccess, let ref else { throw Failure("AES initialization failed") }
        defer { CCCryptorRelease(ref) }
        var output = Data(count: size)
        let ok = output.withUnsafeMutableBytes { dest in
            data.withUnsafeBytes { src in
                var used = 0, final = 0
                guard let start = dest.baseAddress,
                      CCCryptorUpdate(ref, src.baseAddress, src.count, start, size, &used) == kCCSuccess,
                      used <= size else { return false }
                return CCCryptorFinal(ref, start.advanced(by: used), size - used, &final) == kCCSuccess && used + final == size
            }
        }
        guard ok else { throw Failure("AES encryption failed") }
        return output
    }

    private static func rsa(_ data: Data, _ pem: Data) throws(Failure) -> Data {
        let text = String(decoding: pem, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        let label = text.hasPrefix("-----BEGIN RSA PUBLIC KEY-----") ? "RSA PUBLIC KEY" : "PUBLIC KEY"
        let start = "-----BEGIN \(label)-----", end = "-----END \(label)-----"
        let attributes = [kSecAttrKeyType: kSecAttrKeyTypeRSA, kSecAttrKeyClass: kSecAttrKeyClassPublic]
        guard text.hasPrefix(start), text.hasSuffix(end),
              let der = Data(base64Encoded: text.dropFirst(start.count).dropLast(end.count).filter { !$0.isWhitespace }),
              let key = SecKeyCreateWithData(der as CFData, attributes as CFDictionary, nil),
              SecKeyGetBlockSize(key) == 128 else { throw Failure("Invalid 1024-bit RSA public key") }
        // 旧版固定补到 128 字节，不随传入公钥的位数改变。
        var block = Data(count: 128 - data.count)
        block.append(data)
        guard let result = SecKeyCreateEncryptedData(key, .rsaEncryptionRaw, block as CFData, nil)
        else { throw Failure("RSA encryption failed") }
        return result as Data
    }

    private static func compress(_ data: Data, inflate: Bool) -> Result<Data, Failure> {
        var stream = z_stream()
        let status = inflate ? inflateInit_(&stream, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
                             : deflateInit_(&stream, Z_DEFAULT_COMPRESSION, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        guard status == Z_OK else { return .failure(Failure("zlib initialization failed")) }
        defer { _ = inflate ? inflateEnd(&stream) : deflateEnd(&stream) }
        return data.withUnsafeBytes { input in
            stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uInt(input.count)
            var output = Data()
            var scratch = [UInt8](repeating: 0, count: 32 * 1024)
            return scratch.withUnsafeMutableBufferPointer { chunk in
                repeat {
                    // 恰好到上限时仍允许读取尾部校验和。多产生一个字节就停止，不信任流内长度。
                    let capacity = min(chunk.count, limit - output.count + 1)
                    stream.next_out = chunk.baseAddress
                    stream.avail_out = uInt(capacity)
                    let code = inflate ? zlib.inflate(&stream, Z_NO_FLUSH) : zlib.deflate(&stream, Z_FINISH)
                    let written = capacity - Int(stream.avail_out)
                    guard written <= limit - output.count else { return .failure(Failure("zlib output exceeds 10 MiB limit")) }
                    output.append(chunk.baseAddress!, count: written)
                    if code == Z_STREAM_END { return .success(output) }
                    if code == Z_NEED_DICT { return .failure(Failure("Missing dictionary")) }
                    guard code == Z_OK else {
                        let reason = stream.msg.map { String(cString: $0) }
                        return .failure(Failure(reason ?? (code == Z_BUF_ERROR ? "unexpected end of file" : "zlib error \(code)")))
                    }
                } while true
            }
        }
    }
}

private extension ScriptRuntime {
    static let sourceUtils = #"""
    {
      const limit = \#(SourceUtils.limit), randomLimit = \#(SourceUtils.randomLimit)
      const Bytes = Uint8Array, isView = ArrayBuffer.isView, trunc = Math.trunc
      const cipherNameLimit = \#(SourceUtils.cipherNameLimit)
      const stringProto = String.prototype, toLowerCase = stringProto.toLowerCase
      const lower = Function.call.bind(toLowerCase), descriptor = Object.getOwnPropertyDescriptor
      const field = (ctor, key) => Function.call.bind(Object.getOwnPropertyDescriptor(ctor.prototype, key).get)
      const storageSize = field(ArrayBuffer, 'byteLength')
      const dvBuffer = field(DataView, 'buffer'), dvOffset = field(DataView, 'byteOffset'), dvSize = field(DataView, 'byteLength')
      const check = (n, max = limit) => {
        if (n > max) throw new RangeError('Input exceeds limit: ' + max)
      }
      function call(op, input, mode, key, iv) {
        const result = utility(op, input, mode, key, iv)
        if (result instanceof Error) {
          if (result.message === 'Invalid initialization vector') throw new TypeError(result.message)
          if (result.message === 'Invalid key length' || result.message.includes('exceeds limit'))
            throw new RangeError(result.message)
          throw result
        }
        if (result == null) throw new Error('Utility unavailable')
        return result
      }
      // Hash.update 和 Cipher.update 读取整个视图的原始字节，Buffer.from 则逐元素截取低八位。
      function raw(value, allowStorage = false, max = limit) {
        if (typeof value === 'string') { check(value.length, max); return value }
        if (isView(value)) {
          const typed = kind(value) !== undefined
          const n = typed ? byteLength(value) : dvSize(value)
          check(n, max)
          return typed ? new Bytes(buffer(value), offset(value), n) : new Bytes(dvBuffer(value), dvOffset(value), n)
        }
        if (allowStorage && value instanceof ArrayBuffer) {
          const n = storageSize(value)
          check(n, max)
          return new Bytes(value, 0, n)
        }
        throw new TypeError('Expected string or byte view')
      }
      function encoding(name) {
        if (name === undefined) return 'utf8'
        if (typeof name !== 'string' || name.length > 32) throw new TypeError('Unknown encoding')
        switch (name.toLowerCase()) {
          case 'utf8': case 'utf-8': return 'utf8'
          case 'latin1': case 'binary': return 'latin1'
          case 'ucs2': case 'ucs-2': case 'utf16le': case 'utf-16le': return 'utf16le'
          case 'hex': case 'ascii': case 'base64': case 'base64url': return name.toLowerCase()
          default: throw new TypeError('Unknown encoding: ' + name)
        }
      }
      function decodeDigits(text, hex) {
        // Node 的 hex 在首个非法半字节处截止。Base64 跳过杂字符，接受 URL 字母表和缺失补位。
        check(text.length, 2 * limit)
        const out = new Bytes(Math.min(limit, Math.floor(text.length * (hex ? 0.5 : 0.75))))
        let count = 0, bits = 0, acc = 0
        for (let i = 0; i < text.length; i++) {
          const c = text.charCodeAt(i) & 255
          let digit
          if (hex) {
            if (c >= 48 && c <= 57) digit = c - 48
            else if ((c | 32) >= 97 && (c | 32) <= 102) digit = (c | 32) - 87
            else break
            acc = (acc << 4) | digit
            bits += 4
          } else {
            if (c === 61) break
            digit = c === 45 ? 62 : c === 95 ? 63 : alphabet.indexOf(String.fromCharCode(c))
            if (digit < 0) continue
            acc = (acc << 6) | digit
            bits += 6
          }
          if (bits >= 8) {
            check(count + 1)
            out[count++] = acc >> (bits -= 8)
          }
        }
        return count === out.length ? out : out.slice(0, count)
      }
      function from(value, format, length) {
        if (typeof value === 'string') {
          const enc = encoding(typeof format === 'string' && format ? format : undefined)
          if (enc === 'hex' || enc === 'base64' || enc === 'base64url') return decodeDigits(value, enc === 'hex')
          const wide = enc === 'utf16le'
          check(value.length * (wide ? 2 : 1))
          if (enc === 'utf8') return call('bytes', value)
          const out = new Bytes(value.length * (wide ? 2 : 1))
          for (let i = 0, j = 0; i < value.length; ++i) {
            const code = value.charCodeAt(i)
            out[j++] = code
            if (wide) out[j++] = code >> 8
          }
          return out
        }
        if (isView(value)) {
          if (kind(value) === undefined) return new Bytes()
          check(byteLength(value))
          return new Bytes(value)
        }
        if (value instanceof ArrayBuffer) {
          const start = +format || 0
          const remaining = storageSize(value) - start
          const count = length === undefined ? undefined : Math.max(0, +length || 0)
          if (remaining < 0 || count > remaining) throw new RangeError('Outside of buffer bounds')
          const view = new Bytes(value, start, count)
          check(byteLength(view))
          return view
        }
        if (value && typeof value === 'object') {
          if (value.type === 'Buffer' && Array.isArray(value.data)) value = value.data
          const size = value.length
          if (size !== undefined) {
            const n = typeof size === 'number' && size > 0 ? Math.floor(size) : 0
            check(n)
            const out = new Bytes(n)
            for (let i = 0; i < n; i++) out[i] = value[i]
            return out
          }
        }
        throw new TypeError('Expected string, ArrayBuffer or array-like object')
      }
      function bufToString(buf, format) {
        const bytes = from(buf, 'binary')
        if (!bytes.length) return ''
        const enc = encoding(format)
        if (enc === 'hex' || enc === 'utf8' || enc === 'base64') return call(enc, bytes)
        if (enc === 'base64url') return call('base64', bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const wide = enc === 'utf16le', mask = enc === 'ascii' ? 127 : 255
        let text = '', chunk = []
        for (let i = 0; i < bytes.length - (wide ? 1 : 0); ++i) {
          chunk.push(wide ? bytes[i] | (bytes[++i] << 8) : bytes[i] & mask)
          if (chunk.length === 8192) { text += String.fromCharCode(...chunk); chunk = [] }
        }
        return text + String.fromCharCode(...chunk)
      }
      const utilsCrypto = Object.freeze({
        aesEncrypt(buffer, mode, key, iv) {
          if (typeof mode !== 'string') throw new TypeError('Expected cipher name')
          if (mode.length > cipherNameLimit) throw new RangeError('Cipher name exceeds limit: ' + cipherNameLimit)
          if (descriptor(stringProto, 'toLowerCase')?.value !== toLowerCase)
            throw new Error('Cipher name conversion modified')
          return call('aes', raw(buffer), lower(mode), raw(key, true), iv === null ? new Bytes() : raw(iv, true, 4096))
        },
        rsaEncrypt(buffer, key) {
          if (kind(buffer) !== 'Uint8Array') throw new TypeError('Expected Uint8Array')
          check(byteLength(buffer), 128)
          return call('rsa', buffer, undefined, raw(key, true, 4096))
        },
        randomBytes(size) {
          if (typeof size !== 'number') throw new TypeError('Expected numeric size')
          if (!(size >= 0 && size <= randomLimit)) throw new RangeError('Invalid random byte count')
          return call('random', trunc(size))
        },
        md5(str) { return call('md5', raw(str)) }
      })
      // 先复制调用时的视图，下一轮在本 VM 的专用线程处理。卸载时随定时器一同释放。
      let queuedBytes = 0
      function stream(op, input) {
        return new Promise((resolve, reject) => {
          const snapshot = call('bytes', raw(input, true))
          const size = byteLength(snapshot)
          if (queuedBytes + size > 2 * limit) throw new RangeError('zlib queue exceeds 20 MiB limit')
          const id = schedule(() => {
            queuedBytes -= size
            try { resolve(call(op, snapshot)) } catch (error) { reject(error) }
          }, 0, false, true)
          if (!id) reject(new RangeError('Timer limit (1024)'))
          else queuedBytes += size
        })
      }
      const utils = Object.freeze({
        crypto: utilsCrypto,
        buffer: Object.freeze({ from(...args) { return from(...args) }, bufToString }),
        zlib: Object.freeze({ inflate(buf) { return stream('inflate', buf) }, deflate(data) { return stream('deflate', data) } })
      })
      Object.defineProperty(root, 'lx', { value: Object.freeze({ utils }), enumerable: true })
    }
    """#
}
