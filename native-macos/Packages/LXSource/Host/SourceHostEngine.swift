import CommonCrypto
import CryptoKit
import Darwin
import Foundation
import JavaScriptCore
#if !LX_PIPE_TEST
import LXNetwork
import LXPlatformJS
#if SWIFT_PACKAGE
import LXSource
#endif
#endif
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

    func submit(_ body: @escaping () -> Void) -> DispatchGroup {
        let initial = DispatchGroup()
        initial.enter()
        async {
            defer { initial.leave() }
            body()
        }
        return initial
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

typealias SetUnhandledRejection = @convention(c) (
    JSGlobalContextRef, JSObjectRef, UnsafeMutablePointer<JSValueRef?>?
) -> Void

final class SourceHostEngine {
    private let executor = ScriptExecutor()
    private let policy: SourceGlobalPolicy
    private let timeoutQueue: DispatchQueue
    private let rejectionInstaller: SetUnhandledRejection?
    private let http: ((UInt64, String?) -> any ScriptRequestExecutor)?
    private var runtime: ScriptRuntime?
    // 串行消息入口和 VM 线程只在登记、撤权、裁决时持锁，锁内不等待 JS。
    private let requestLock = NSLock()
    private var source: (text: String, info: HostScriptInfo?)?
    private var generation: UInt64?
    private var requestIDs = HostRequestIDs()
    private let localClaims = UpdateAlertClaims()
    var retainedRequestIDCount: Int { requestLock.withLock { requestIDs.retainedCount } }
    // 退役 VM 仍占用名额，避免连续取消时积压执行监听器的线程。
    private let slots = DispatchSemaphore(value: 8)
    private var pending: [String: IsolatedRequest] = [:]
    // 终态先于线程退出。保留退出信号，使超时后才到达的 cancel 仍能等待真实清理。
    private var exits: [String: DispatchGroup] = [:]
    private let counters = OSAllocatedUnfairLock(initialState: RuntimeCounters())

    init(policy: SourceGlobalPolicy = .minimal, timeoutQueue: DispatchQueue = .global(),
         rejectionInstaller: SetUnhandledRejection? = ScriptRuntime.setUnhandledRejection) {
        self.timeoutQueue = timeoutQueue
        self.rejectionInstaller = rejectionInstaller
        self.policy = policy
        http = nil
    }

    convenience init(requestExecutor: any ScriptRequestExecutor) {
        self.init(http: { _, _ in requestExecutor })
    }

    init(http: @escaping (UInt64, String?) -> any ScriptRequestExecutor) {
        policy = .minimal
        timeoutQueue = .global()
        rejectionInstaller = ScriptRuntime.setUnhandledRejection
        self.http = http
    }

    var timerStatistics: (active: Int, fired: Int, errors: Int) {
        // 仅在锁内取得快照，查询计时器时各 VM 仍可提交终态。
        let main = executor.sync { runtime?.timerCount ?? 0 }
        let active = requestLock.withLock { Array(pending.values) }.reduce(main) { $0 + $1.timerCount }
        return counters.withLock { (active, $0.fired, $0.errors) }
    }

    func perform(_ command: HostCommand) -> HostResult {
        executor.sync { execute(command) }
    }

    @discardableResult
    func enqueueShared(_ command: HostCommand, completion: @escaping @Sendable (HostResult) -> Void) -> DispatchGroup {
        executor.submit { [self] in completion(execute(command)) }
    }

    deinit { executor.sync { reset(reason: .hostUnavailable) } }

    private func reset(reason: SourceHostError = .superseded) {
        executor.check()
        runtime?.close()
        runtime = nil
        requestLock.withLock {
            source = nil
            requestIDs = HostRequestIDs()
            for request in pending.values { request.finish(.failure(reason)) }
            pending.removeAll()
            exits.removeAll()
        }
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
            case .platformSDK(let input):
                return .json(try Self.txSearch(input))
            #if !LX_PIPE_TEST
            case .platformBridge(let invocation):
                do {
                    return .json(try PlatformJSEngine.evaluate(invocation, limit: HostCommand.platformBridgeLimit))
                } catch let error as PlatformError {
                    switch error {
                    case .responseTooLarge:
                        throw SourceHostError.responseTooLarge
                    case .missingField(let field):
                        return .platformFailure(.missingField(String(field.prefix(256))))
                    case .invalidResponse(let reason):
                        return .platformFailure(.invalidResponse(String(reason.prefix(256))))
                    case .bridgeFailed(let message):
                        return .platformFailure(.bridgeFailed(String(message.prefix(256))))
                    default:
                        return .platformFailure(error)
                    }
                } catch {
                    throw SourceHostError.scriptException
                }
            #endif
            case .checkSyntax(let text):
                guard let context = JSContext() else { throw SourceHostError.hostUnavailable }
                let script = JSStringCreateWithCFString(text as CFString)
                defer { JSStringRelease(script) }
                try Self.checkSyntax(script, in: context)
                return .done
            case .loadScript(let next, _, let text, let info):
                guard generation.map({ next > $0 }) ?? true else { throw SourceHostError.superseded }
                reset()
                requestLock.withLock { generation = next }
                // 托管音源在独立请求中初始化，允许跨 await 的 HTTP，避免在无归属的共享 VM 重跑顶层副作用。
                if let info {
                    requestLock.withLock { source = (text, info) }
                    return .done
                }
                let fresh = try ScriptRuntime(executor: executor, policy: policy, counters: counters,
                                              http: http?(next, nil))
                _ = try Self.run(text, in: fresh.context)
                fresh.endLoading()
                runtime = fresh
                requestLock.withLock { source = (text, nil) }
                return .done
            case .unloadScript(let current):
                guard generation == current else { throw SourceHostError.superseded }
                reset()
                return .done
            case .evaluate(let current, let id, let text, _):
                guard generation == current, let context = runtime?.context else { throw SourceHostError.superseded }
                do {
                    requestLock.lock()
                    defer { requestLock.unlock() }
                    try requestIDs.admit(id)
                }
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
    /// 返回的组仅标记初始执行结束，用于解除同步阶段看门狗。取消确认仍须等待 exit。
    @discardableResult
    func startIsolated(
        _ command: HostCommand,
        install: @escaping (JSContext, RequestBinding) -> Void = { _, _ in },
        completion: @escaping @Sendable (HostResult) -> Void
    ) -> DispatchGroup? {
        let start = DispatchTime.now()
        do { try command.validate() } catch {
            DispatchQueue.global().async { completion(.failure(error)) }
            return nil
        }
        guard case .evaluate(let current, let id, let text, let timeout) = command else {
            DispatchQueue.global().async { completion(.failure(.invalidRequest)) }
            return nil
        }
        let deadline = start + .milliseconds(timeout)
        let admission = requestLock.withLock { () -> (IsolatedRequest, (text: String, info: HostScriptInfo?))? in
            do throws(SourceHostError) {
                guard generation == current, let source else { throw SourceHostError.superseded }
                var admitted = requestIDs
                try admitted.admit(id)
                guard DispatchTime.now() < deadline else { throw SourceHostError.timeout }
                guard slots.wait(timeout: .now()) == .success else { throw SourceHostError.hostUnavailable }
                requestIDs = admitted
                let request = IsolatedRequest(slots: slots, deadline: deadline, queue: timeoutQueue,
                                              notifyAbort: { $0.notifyAbort() }, completion: completion)
                pending[id] = request
                exits = exits.filter { $0.value.wait(timeout: .now()) != .success }
                exits[id] = request.exit
                request.timeout.setEventHandler { [weak self, weak request] in
                    guard let request else { return }
                    self?.settle(id, request, .failure(.timeout))
                }
                request.timeout.activate()
                return (request, source)
            } catch {
                DispatchQueue.global().async { completion(.failure(error)) }
                return nil
            }
        }
        guard let (request, source) = admission else { return nil }
        // 串行入口只等登记完成。重放、初始求值及同步微任务均由请求线程自行推进。
        return request.executor.submit { [self, request] in
            guard !request.timeout.isCancelled else { return }
            do throws(SourceHostError) {
                let transport = http?(current, id)
                let claim: @convention(block) (Bool) -> Bool = { [weak self, weak request] inAction in
                    // 每个动作都重放原文，初始化阶段只重现本 VM 的发送结果。
                    if !inAction && text != "null" { return true }
                    guard let self, let request, DispatchTime.now() < deadline, !request.timeout.isCancelled else { return false }
                    if let remote = transport as? RemoteHTTPExecutor { return remote.claimAlert() }
                    return self.requestLock.withLock {
                        self.generation == current && self.pending[id] === request && self.localClaims.claim(current)
                    }
                }
                let vm = try ScriptRuntime(executor: request.executor, policy: policy, counters: counters,
                                           http: transport, requestTimeout: request.timeout, claimAlert: claim,
                                           rejectionInstaller: rejectionInstaller,
                                           script: source.info.map { info in
                                               ["name": info.name, "description": info.description, "version": info.version,
                                                "author": info.author, "homepage": info.homepage, "rawScript": source.text]
                                           })
                request.runtime = vm
                guard !request.timeout.isCancelled else { return }
                install(vm.context, RequestBinding(generation: current, requestId: id, signal: vm.signal))
                guard vm.context.exception == nil else {
                    vm.context.exception = nil
                    throw SourceHostError.hostUnavailable
                }
                guard !request.timeout.isCancelled else { return }
                do throws(SourceHostError) {
                    _ = try Self.run(source.text, in: vm.context)
                } catch {
                    guard error == .scriptException, source.info != nil, vm.didInitialize else { throw error }
                    // 与旧桥保持一致，已发布的有效声明不会因后续同步异常而撤回。
                    counters.withLock { $0.errors += 1 }
                }
                guard !request.timeout.isCancelled else { return }
                guard DispatchTime.now() < deadline else { throw SourceHostError.timeout }
                let settleBlock: @convention(block) (Bool, JSValue) -> Void = { [weak self, weak request, weak vm] ok, value in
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
                if source.info == nil {
                    let result = try Self.run(text, in: vm.context)
                    guard !request.timeout.isCancelled else { return }
                    try vm.watch(result, settle: settleBlock)
                } else {
                    // 托管动作将结算回调直接传入受控闭包，避免 Promise.prototype.then 被篡改后伪造错误信封。
                    try vm.dispatch(text, settle: settleBlock)
                }
            } catch {
                settle(id, request, .failure(error))
            }
        }
    }

    private func settle(_ id: String, _ request: IsolatedRequest, _ outcome: HostResult) {
        requestLock.withLock {
            guard pending[id] === request else { return }
            pending.removeValue(forKey: id)
            request.finish(outcome)
        }
    }

    func cancelIsolated(generation current: UInt64, requestId: String,
                        cleaned: @escaping @Sendable () -> Void = {}) {
        let exit: DispatchGroup? = requestLock.withLock {
            guard generation == current else { return nil }
            pending.removeValue(forKey: requestId)?.finish(.failure(.cancelled))
            return exits[requestId]
        }
        if let exit { exit.notify(queue: .global(), execute: cleaned) }
        else { cleaned() }
    }

    private static func checkSyntax(_ script: JSStringRef?, in context: JSContext) throws(SourceHostError) {
        guard let script, JSCheckScriptSyntax(context.jsGlobalContextRef, script, nil, 1, nil) else { throw .syntaxError }
    }

    private static func run(_ text: String, in context: JSContext) throws(SourceHostError) -> JSValue {
        defer { context.exception = nil }
        let script = JSStringCreateWithCFString(text as CFString)
        defer { JSStringRelease(script) }
        try checkSyntax(script, in: context)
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
    let exit = DispatchGroup()
    let timeout: DispatchSourceTimer
    // runtime 仅由请求线程访问。跨线程只传递宿主终态和计时源的取消标志。
    var runtime: ScriptRuntime?
    var timerCount: Int { executor.sync { runtime?.timerCount ?? 0 } }
    private let deadline: DispatchTime
    // 只在宿主创建请求时绑定，避免主程序通过引擎析构路径引入 JSC 限时接口。
    private let notifyAbort: (ScriptRuntime) -> Void
    private let completion: @Sendable (HostResult) -> Void

    init(slots: DispatchSemaphore, deadline: DispatchTime, queue: DispatchQueue,
         notifyAbort: @escaping (ScriptRuntime) -> Void, completion: @escaping @Sendable (HostResult) -> Void) {
        self.notifyAbort = notifyAbort
        timeout = DispatchSource.makeTimerSource(queue: queue)
        exit.enter()
        executor = ScriptExecutor { [exit] in
            slots.signal()
            exit.leave()
        }
        self.deadline = deadline
        self.completion = completion
        timeout.schedule(deadline: deadline)
    }

    // 在移除归属的同一临界区只裁决一次，通知依据最终结果，不能依赖定时器先到。
    func finish(_ result: HostResult) {
        timeout.cancel()
        let outcome = DispatchTime.now() < deadline ? result : .failure(.timeout)
        let shouldAbort = outcome == .failure(.timeout) || outcome == .failure(.cancelled)
        // 优先派发用户请求的终态。取消监听器仍由原 VM 线程处理，不能阻塞回包。
        DispatchQueue.global(qos: .userInitiated).async { [completion] in completion(outcome) }
        executor.async { [self] in
            guard let vm = runtime else { return }
            runtime = nil
            vm.close()
            if shouldAbort { notifyAbort(vm) }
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
    private var acceptsHTTP = true
    private var revoked = false
    private var isClosed: Bool { revoked || wakeup.isCancelled || requestTimeout?.isCancelled == true }

    func endLoading() {
        executor.check()
        acceptsHTTP = false
    }
    private var control: JSValue!
    private var transfers: [Int32: ScriptHTTPCancel] = [:]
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
         http: (any ScriptRequestExecutor)? = nil, requestTimeout: DispatchSourceTimer? = nil,
         claimAlert: @escaping @convention(block) (Bool) -> Bool = { _ in false },
         rejectionInstaller: SetUnhandledRejection? = nil,
         script: [String: String]? = nil) throws(SourceHostError) {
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
        let validate: @convention(block) (String) -> String? = { [weak self] url in
            guard let self, !self.isClosed else { return ScriptHTTPError.cancelled.rawValue }
            do throws(ScriptHTTPError) { _ = try RequestGuard.validateUserApiUrl(url) } catch { return error.rawValue }
            return nil
        }
        let begin: @convention(block) (Int32, String, String, Double, String, JSValue, Bool) -> String? = {
            [weak self] id, url, method, timeout, fields, body, form in
            guard let self, !self.isClosed, let http else { return ScriptHTTPError.cancelled.rawValue }
            self.executor.check()
            guard self.acceptsHTTP else { return ScriptHTTPError.cancelled.rawValue }
            guard self.transfers.count < HTTPMessage.ownerLimit else { return ScriptHTTPError.overloaded.rawValue }
            guard self.transfers[id] == nil,
                  let headers = try? JSONDecoder().decode([String: String].self, from: Data(fields.utf8))
            else { return ScriptHTTPError.invalidOptions.rawValue }
            do {
                let data = body.isUndefined ? nil : try SourceUtils.bytes(body, limit: ScriptHTTPRequest.bodyLimit)
                let request = ScriptHTTPRequest(url: url, method: method, headers: headers,
                    timeout: timeout.isFinite ? timeout : nil, body: data, formEncoded: form)
                _ = try request.validated()
                let delivery = HTTPDelivery(self, id)
                self.transfers[id] = http.execute(request) { result in delivery.send(result) }
                return nil
            } catch {
                return (error as? ScriptHTTPError ?? .invalidOptions).rawValue
            }
        }
        let stop: @convention(block) (Int32) -> Void = { [weak self] id in
            self?.executor.check()
            self?.transfers.removeValue(forKey: id)?()
        }
        defer { context.exception = nil }
        guard let bootstrap = context.evaluateScript(Self.bootstrap),
              let api = bootstrap.call(withArguments: [schedule, clear, report, random, host, policy == .probe, utility,
                                                         http != nil, validate, begin, stop, script as Any, claimAlert]),
              context.exception == nil, api.isObject else { throw .hostUnavailable }
        if script != nil {
            // Promise.then 和独立 async 调用的未处理拒绝不会经过定时器或 HTTP 回调包装。
            guard let install = rejectionInstaller, let handler = api.forProperty("unhandled"),
                  let function = JSValueToObject(context.jsGlobalContextRef, handler.jsValueRef, nil)
            else { throw .hostUnavailable }
            var exception: JSValueRef?
            install(context.jsGlobalContextRef, function, &exception)
            guard exception == nil else { throw .hostUnavailable }
        }
        control = api
    }

    // 与限时接口一样，SDK 公开头文件未声明此符号。仅托管模式需要它，缺失时拒绝初始化。
    static let setUnhandledRejection: SetUnhandledRejection? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "JSGlobalContextSetUnhandledRejectionCallback")
        else { return nil }
        return unsafeBitCast(symbol, to: SetUnhandledRejection.self)
    }()

    var didInitialize: Bool {
        control.invokeMethod("didInitialize", withArguments: [])?.toBool() == true
    }

    func dispatch(_ message: String, settle: @escaping @convention(block) (Bool, JSValue) -> Void) throws(SourceHostError) {
        defer { context.exception = nil }
        control.invokeMethod("dispatch", withArguments: [message, settle])
        guard context.exception == nil else { throw .scriptException }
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
        cancelTransfers()
    }

    private func cancelTransfers() {
        let active = transfers
        transfers.removeAll()
        for cancel in active.values { cancel() }
    }

    deinit {
        wakeup.cancel()
        cancelTransfers()
    }

    // 传输回调只提交值，JSValue 的读取和释放都留在所属 VM 的线程。
    private final class HTTPDelivery: @unchecked Sendable {
        private weak var runtime: ScriptRuntime?
        private weak var executor: ScriptExecutor?
        private let id: Int32

        init(_ runtime: ScriptRuntime, _ id: Int32) {
            self.runtime = runtime
            executor = runtime.executor
            self.id = id
        }

        func send(_ result: Result<ScriptHTTPResponse, ScriptHTTPError>) {
            executor?.async { [self] in runtime?.deliver(id, result) }
        }
    }

    private func deliver(_ id: Int32, _ result: Result<ScriptHTTPResponse, ScriptHTTPError>) {
        executor.check()
        guard !isClosed, transfers.removeValue(forKey: id) != nil else { return }
        // 反向撤销可先于正向 cancel 到达。冻结独立 VM，保留 JS pending，
        // 仅在退役时由 notifyAbort 在同一个 10 ms 预算内通知所有子请求。
        if case .failure(.cancelled) = result {
            if requestTimeout != nil {
                revoked = true
                cancelTransfers()
            } else {
                // 加载撤权后共享 VM 继续使用，只释放登记，不执行脚本回调。
                control.invokeMethod("forgetRequest", withArguments: [id])
                context.exception = nil
            }
            return
        }
        withWatchdog {
            do {
                let response = try result.get()
                try response.checkSize()
                let headers = try JSONEncoder().encode(response.headers)
                let raw = try SourceUtils.array(response.raw, in: context)
                control.invokeMethod("receive", withArguments: [id, NSNull(), response.statusCode, response.statusMessage,
                    String(decoding: headers, as: UTF8.self), raw, String(decoding: response.raw, as: UTF8.self)])
            } catch {
                let failure = error as? ScriptHTTPError ?? .network
                control.invokeMethod("receive", withArguments: [id, failure.rawValue])
            }
        }
    }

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

    private func withWatchdog(_ action: () -> Void) {
        // 异步回调脱离了 XPC 单次命令的看门狗，异步死循环也须能结束宿主。
        let watchdog = DispatchSource.makeTimerSource(queue: .global())
        watchdog.schedule(deadline: .now() + .milliseconds(HostCommand.defaultTimeout + 1000))
        watchdog.setEventHandler { _exit(EXIT_FAILURE) }
        watchdog.activate()
        defer { watchdog.cancel() }
        action()
        if context.exception != nil {
            counters.withLock { $0.errors += 1 }
            context.exception = nil
        }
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
        withWatchdog { timer.callback.call(withArguments: []) }
        if !isClosed, let next = timers.values.lazy.map(\.deadline).min(), next < armed {
            armed = next
            wakeup.schedule(deadline: next)
        }
    }
}

// MARK: - 无 I/O 的脚本环境。XPC 目标与辅助进程均直接编译此文件。

private extension ScriptRuntime {
    static let bootstrap = #"""
    ((schedule, clear, recordError, random, canonicalHost, probe, utility, enabled, validate, begin, stop, script, claimAlert) => {
      'use strict'
      const root = globalThis
      let failInitialization, initializedSuccessfully = false
      const report = () => {
        failInitialization?.()
        recordError()
      }
      Object.defineProperty(root, 'WebAssembly', { value: undefined, writable: false, configurable: false })
      const namedError = (name, message) => Object.assign(new Error(message), { name })
      const then = Function.call.bind(Promise.prototype.then)
      const resolved = Promise.resolve()
      const invoke = (fn, receiver, args) => {
        try {
          const result = Reflect.apply(fn, receiver, args)
          if (!failInitialization && result instanceof Promise) then(result, undefined, () => report())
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

      let receive, forgetRequest, abortRequests, dispatch
      \#(sourceUtils)
      Object.assign(root, { setTimeout: register(false), setInterval: register(true),
        clearTimeout: cancel, clearInterval: cancel, console, queueMicrotask,
        AbortController, AbortSignal, TextEncoder, TextDecoder, URL, URLSearchParams, atob, btoa, crypto })
      const signal = new AbortSignal(token)
      return {
        signal,
        didInitialize: () => initializedSuccessfully,
        receive, forgetRequest, dispatch, unhandled: () => failInitialization?.(),
        abort: () => { abortRequests?.(); abortSignal(signal) },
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
    static func bytes(_ value: JSValue, limit: Int = limit) throws(Failure) -> Data {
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

    static func array(_ data: Data, in context: JSContext) throws(Failure) -> JSValue {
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
      const lx = { utils }
      let classifyHttpError = null
      if (enabled) {
        \#(requestBridge)
      }
      if (script) {
        \#(userAPI)
      }
      Object.defineProperty(root, 'lx', { value: Object.freeze(lx), enumerable: true })
    }
    """#
}

private extension ScriptRuntime {
    static let requestBridge = #"""
    // 在执行脚本之前保存内建函数。选项只读自身数据属性，不调用 getter、toJSON 或隐式对象转换。
    const descriptor = Object.getOwnPropertyDescriptor, has = Object.hasOwn, keys = Object.keys
    const create = Object.create, isArray = Array.isArray, isView = ArrayBuffer.isView
    const stringify = JSON.stringify, parse = JSON.parse, encode = encodeURIComponent
    const lowerCase = Function.call.bind(String.prototype.toLowerCase)
    const apply = Reflect.apply, Failure = Error, syntax = SyntaxError.prototype, scalar = String
    const prototype = Object.getPrototypeOf
    const httpErrorCodes = new WeakMap()
    const weakSet = Function.call.bind(WeakMap.prototype.set)
    const weakGet = Function.call.bind(WeakMap.prototype.get)
    const httpErrorMap = Object.assign(create(null), {
      '\#(ScriptHTTPError.blocked.rawValue)': 'ssrfBlocked',
      '\#(ScriptHTTPError.tooLarge.rawValue)': 'responseTooLarge',
      '\#(ScriptHTTPError.timeout.rawValue)': 'timeout',
      '\#(ScriptHTTPError.network.rawValue)': 'network'
    })
    function makeHttpError(reason) {
      const err = new Failure(reason)
      const code = httpErrorMap[reason]
      if (code) weakSet(httpErrorCodes, err, code)
      return err
    }
    classifyHttpError = err => {
      if (!err || (typeof err !== 'object' && typeof err !== 'function')) return null
      return weakGet(httpErrorCodes, err) ?? null
    }
    const pending = create(null), max = \#(ScriptHTTPRequest.bodyLimit)
    const invalid = '\#(ScriptHTTPError.invalidOptions.rawValue)', cancelled = '\#(ScriptHTTPError.cancelled.rawValue)'
    let sequence = 0, aborted = false
    function read(object, name) {
      const field = descriptor(object, name)
      if (!field) return undefined
      if (!has(field, 'value')) throw invalid
      return field.value
    }
    function invokeCallback(fn, receiver, args) {
      try { apply(fn, receiver, args) } catch { report() }
    }
    function optionsFor(options) {
      const obj = options ?? create(null)
      const method = read(obj, 'method') ?? 'GET', timeout = read(obj, 'timeout')
      if (typeof method !== 'string' || method.length > 32) throw invalid
      const headers = read(obj, 'headers') ?? create(null)
      if (typeof headers !== 'object' || isView(headers) || isArray(headers)) throw invalid
      const names = keys(headers), fields = create(null)
      let size = 0, json = false
      if (names.length > 128) throw invalid
      for (let i = 0; i < names.length; i++) {
        const key = names[i], value = read(headers, key)
        if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') throw invalid
        const text = scalar(value)
        if ((size += key.length + text.length) > \#(ScriptHTTPRequest.headerLimit)) throw invalid
        fields[key] = text
        if (lowerCase(key) === 'content-type') json = lowerCase(text) === 'application/json'
      }
      const body = read(obj, 'body'), data = body || read(obj, 'form') || read(obj, 'formData')
      const form = !body || !json
      let payload, count = 0, budget = max
      function charge(n) { if ((budget -= n) < 0) throw invalid }
      function serialize(value, depth, prefix) {
        if (++count > 8192 || depth > 32) throw invalid
        if (value === null || typeof value !== 'object') {
          if (typeof value === 'string') charge(value.length)
          else if (value !== null && typeof value !== 'number' && typeof value !== 'boolean') throw invalid
          const piece = form ? prefix + '=' + (value === null ? '' : encode(scalar(value))) : stringify(value)
          charge(piece.length - (typeof value === 'string' ? value.length : 0))
          return piece
        }
        if (isView(value)) throw invalid
        const array = isArray(value), list = array ? null : keys(value)
        const n = array ? read(value, 'length') : list.length
        if (typeof n !== 'number' || n > 8192) throw invalid
        let result = form ? '' : array ? '[' : '{'
        for (let i = 0; i < n; i++) {
          const key = array ? scalar(i) : list[i]
          if (key.length > budget) throw invalid
          const child = read(value, key)
          if (form) {
            const name = prefix ? prefix + '[' + (array ? '' : encode(key)) + ']' : encode(key)
            if (name.length > budget) throw invalid
            result += (i ? '&' : '') + serialize(child, depth + 1, name)
          } else {
            const label = array ? '' : stringify(key) + ':'
            charge(label.length + 1)
            result += (i ? ',' : '') + label + serialize(child, depth + 1, '')
          }
        }
        return form ? result : result + (array ? ']' : '}')
      }
      if (data) {
        if (typeof data === 'string') {
          if (data.length > max) throw invalid
          payload = data
        } else if (isView(data)) {
          if (kind(data) !== 'Uint8Array' || byteLength(data) > max) throw invalid
          payload = data
        } else payload = serialize(data, 0, '')
      }
      return { method, timeout: typeof timeout === 'number' ? timeout : 60000, fields: stringify(fields), payload, form }
    }
    forgetRequest = id => { delete pending[id] }
    receive = complete
    function complete(id, error, statusCode, statusMessage, fields, raw, text) {
      const item = pending[id]
      if (!item) return
      delete pending[id]
      if (error) return invokeCallback(item.fn, item.receiver, [makeHttpError(error), null, null])
      let body
      try { body = parse(text) } catch (e) {
        if (prototype(e) !== syntax) throw e
        body = text
      }
      const response = { statusCode, statusMessage, headers: parse(fields), bytes: byteLength(raw), raw, body }
      invokeCallback(item.fn, item.receiver, [null, response, body])
    }
    abortRequests = () => {
      aborted = true
      const ids = keys(pending)
      for (let i = 0; i < ids.length; i++) complete(ids[i], cancelled)
    }
    lx.request = function(url, options, callback) {
      const fail = reason => {
        const receiver = this
        // 使用原生 await 排入微任务，不读取脚本可篡改的 Promise 构造器和 species。
        void (async () => {
          await 0
          invokeCallback(callback, receiver, [makeHttpError(reason), null, null])
        })()
        return discard
      }
      if (aborted) return fail(cancelled)
      if (typeof url !== 'string' || !url.length || url.length > 4096) return fail('Invalid request URL')
      const error = validate(url)
      if (error) return fail(error)
      let args
      try { args = optionsFor(options) } catch { return fail(invalid) }
      if (sequence === 2147483647) return fail(invalid)
      const id = ++sequence
      const rejected = begin(id, url, args.method, args.timeout, args.fields, args.payload, args.form)
      if (rejected) return fail(rejected)
      pending[id] = { fn: callback, receiver: this }
      return () => {
        if (!pending[id]) return
        stop(id)
        complete(id, cancelled)
      }
    }
    """#
}

private extension ScriptRuntime {
    // 入口仅由宿主控制对象持有。每个独立 VM 都等待自己的初始化并复查本次声明。
    static let userAPI = #"""
    const parse = JSON.parse, apply = Reflect.apply, create = Object.create, Failure = Error
    const filter = Function.call.bind(Array.prototype.filter)
    const includes = Function.call.bind(Array.prototype.includes)
    const slice = Function.call.bind(String.prototype.slice)
    const charCodeAt = Function.call.bind(String.prototype.charCodeAt)
    const names = Object.freeze({request:'request', inited:'inited', updateAlert:'updateAlert'})
    Object.assign(lx, {version:'2.0.0', env:'desktop', EVENT_NAMES:names, currentScriptInfo:Object.freeze(script)})
    let handler, initialized = false, inAction = false, alerted = false, alert = null, complete, fail
    const ready = new Promise((resolve, reject) => { complete = resolve; fail = reject })
    failInitialization = () => {
      initialized = true
      failInitialization = undefined
      fail(new Failure('Script initialization failed'))
    }
    lx.on = async function(eventName, fn) {
      if (eventName !== 'request') throw new Failure('The event is not supported: ' + eventName)
      handler = fn
    }
    lx.send = async function(eventName, data) {
      if (eventName === 'inited') {
        if (initialized) throw new Failure('Script is inited')
        initialized = true
        failInitialization = undefined
        try {
          if (!data) throw new Failure('Missing required parameter init info')
          const sources = create(null)
          for (const key of ['kw','kg','tx','wy','mg','local']) {
            const value = data.sources[key]
            if (!value || value.type !== 'music') continue
            const local = key === 'local'
            const actions = local ? ['musicUrl','lyric','pic'] : ['musicUrl']
            const qualitys = local ? [] : ['128k','320k','flac','flac24bit']
            sources[key] = {type:'music', actions:filter(actions, a => value.actions.includes(a)),
                            qualitys:filter(qualitys, q => value.qualitys.includes(q))}
          }
          complete(sources)
          initializedSuccessfully = true
        } catch (error) { fail(error) }
        return
      }
      if (eventName === 'updateAlert') {
        if (alerted || !claimAlert(inAction)) throw new Failure('The update alert can only be called once.')
        alerted = true
        if (!data || typeof data !== 'object') throw new Failure('parameter format error.')
        const log = data.log, url = data.updateUrl
        if (!log || typeof log !== 'string') throw new Failure('log is required.')
        const last = charCodeAt(log, 1023)
        const limit = last >= 0xD800 && last <= 0xDBFF ? 1023 : 1024
        alert = {__proto__:null, log:log.length > 1024 ? slice(log,0,limit) + '...' : log,
                 updateUrl:typeof url === 'string' && url.length <= 1024 && !validate(url) ? url : null}
        return
      }
      if (eventName === 'request') throw new Failure('Unknown event name: request')
      throw new Failure('The event is not supported: ' + eventName)
    }
    dispatch = async (message, settle) => {
      let settled = false
      const finish = (ok, payload) => {
        if (settled) return
        settled = true
        if (settle) settle(ok, payload)
        return payload
      }
      try {
        const sources = await ready
        const request = parse(message)
        if (request === null) return finish(true, {__proto__:null, sources, alert})
        const {source, action, info} = request
        const item = sources[source]
        if (!item || !includes(item.actions, action)) return finish(true, {__proto__:null, error:'unsupportedAction'})
        if (source !== 'local' && !includes(item.qualitys, info.type)) return finish(true, {__proto__:null, error:'unsupportedQuality'})
        if (!handler) throw new Failure('Request event is not defined')
        // 每次动作独立重放脚本。初始化阶段已产生的提醒由初始化回包负责。
        const initialAlert = alert
        inAction = true
        const reply = value => alert && !initialAlert ? {__proto__:null, __lxAction:1, value, alert} : value
        try {
          const value = await apply(handler, lx, [request])
          if (action !== 'lyric') return finish(true, reply(typeof value === 'string' && value.length <= 2048 ? value : null))
          if (!value || typeof value !== 'object') return finish(true, reply(null))
          const lyric = value.lyric
          if (typeof lyric !== 'string' || lyric.length > 51200) return finish(true, reply(null))
          const optional = (v, n) => typeof v === 'string' && v.length < n ? v : null
          return finish(true, reply({__proto__:null, lyric, tlyric:optional(value.tlyric,5120), rlyric:optional(value.rlyric,5120),
                        lxlyric:optional(value.lxlyric,8192)}))
        } catch (err) {
          const code = (classifyHttpError && classifyHttpError(err)) || 'scriptException'
          const actionAlert = alert && !initialAlert ? alert : null
          if (actionAlert || code !== 'scriptException') {
            return finish(true, {__proto__:null, __lxAction:1, error:code, alert:actionAlert})
          }
          return finish(false, undefined)
        }
      } catch {
        return finish(false, undefined)
      }
    }
    """#
}

// A08 route2-jsc 的搜索子集。XPC 只接收数据，固定 JS 不提供脚本、文件、网络或原生工具入口。
private extension SourceHostEngine {
    static func txSearch(_ input: String) throws(SourceHostError) -> Data {
        guard let context = JSContext() else { throw .hostUnavailable }
        defer { context.exception = nil }
        let run = try Self.run(txSearchBridge, in: context)
        var response: String?
        let finish: @convention(block) (String, String) -> Void = { value, error in
            if error.isEmpty { response = value }
        }
        run.call(withArguments: [input, finish])
        guard context.exception == nil, let response, !response.isEmpty else { throw .scriptException }
        guard response.utf8.count <= HostCommand.platformLimit else { throw .responseTooLarge }
        return Data(response.utf8)
    }

    // 由 Tests/Compatibility/PlatformSDK/legacy.mjs 提取的 tx/musicSearch.js、
    // utils.js 和公共格式化函数。保留 adapter.js 的字段规则与 bridge.js 的 Promise 回执。
    static let txSearchBridge = #"""
    (() => {
      'use strict'
      Object.defineProperty(globalThis, 'WebAssembly', {value: undefined, writable: false, configurable: false})
      if (typeof lx !== 'undefined' || typeof WebAssembly !== 'undefined') throw Error('unexpected global')
      const sizeFormate = (size) => {
        if (!size) return '0 B'
        let units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
        let number = Math.floor(Math.log(size) / Math.log(1024))
        return `${(size / Math.pow(1024, Math.floor(number))).toFixed(2)} ${units[number]}`
      }

      const numFix = (n) => n < 10 ? (`0${n}`) : n.toString()
      const formatPlayTime = (time) => {
        let m = Math.trunc(time / 60)
        let s = Math.trunc(time % 60)
        return m == 0 && s == 0 ? '--/--' : numFix(m) + ':' + numFix(s)
      }

      const encodeNames = {
        '&nbsp;': ' ',
        '&amp;': '&',
        '&lt;': '<',
        '&gt;': '>',
        '&quot;': '"',
        '&apos;': "'",
        '&#039;': "'",
      }

      const decodeName = (str = '') => {
        return str?.replace(/(?:&amp;|&lt;|&gt;|&quot;|&apos;|&#039;|&nbsp;)/gm, (s) => encodeNames[s]) ?? ''
      }

      const formatSingerName = (singers, nameKey = 'name', join = '、') => {
        if (Array.isArray(singers)) {
          const singer = []
          singers.forEach(item => {
            let name = item[nameKey]
            if (!name) return
            singer.push(name)
          })
          return decodeName(singer.join(join))
        }
        return decodeName(String(singers ?? ''))
      }

      const readSearchPage = (items, count, page, limit) => {
        const total = typeof count === 'string' && /^\d+$/.test(count.trim()) ? Number(count) : count
        if (!Number.isSafeInteger(total) || total < 0) throw new Error('搜索结果总数无效')
        const expected = (page - 1) * limit < total
        if (items == null && !expected) return { items: [], total }
        if (!Array.isArray(items) || (expected && !items.length)) throw new Error('搜索结果列表缺失')
        return { items, total }
      }

      const search = {
        handleResult(rawList) {
          const list = []
          rawList.forEach(item => {
            if (!item.file?.media_mid) return

            let types = []
            let _types = {}
            const file = item.file
            if (file.size_128mp3 != 0) {
              let size = sizeFormate(file.size_128mp3)
              types.push({ type: '128k', size })
              _types['128k'] = {
                size,
              }
            }
            if (file.size_320mp3 !== 0) {
              let size = sizeFormate(file.size_320mp3)
              types.push({ type: '320k', size })
              _types['320k'] = {
                size,
              }
            }
            if (file.size_flac !== 0) {
              let size = sizeFormate(file.size_flac)
              types.push({ type: 'flac', size })
              _types.flac = {
                size,
              }
            }
            if (file.size_hires !== 0) {
              let size = sizeFormate(file.size_hires)
              types.push({ type: 'flac24bit', size })
              _types.flac24bit = {
                size,
              }
            }
            let albumId = ''
            let albumName = ''
            if (item.album) {
              albumName = item.album.name
              albumId = item.album.mid
            }
            list.push({
              singer: formatSingerName(item.singer, 'name'),
              name: item.title,
              edition: item.title_extra,
              versionHints: [item.name, item.subtitle],
              recordingBytes: { hq: file.size_320mp3, lossless: [file.size_flac, file.size_hires] },
              albumName,
              albumId,
              source: 'tx',
              interval: item.interval ? formatPlayTime(item.interval) : null,
              songId: item.id,
              albumMid: item.album?.mid ?? '',
              strMediaMid: item.file.media_mid,
              songmid: item.mid,
              img: (albumId === '' || albumId === '空')
                ? item.singer?.length ? `https://y.gtimg.cn/music/photo_new/T001R500x500M000${item.singer[0].mid}.jpg` : ''
                : `https://y.gtimg.cn/music/photo_new/T002R500x500M000${albumId}.jpg`,
              types,
              _types,
              typeUrl: {},
            })
          })
          return list
        },
      }
      async function run(input) {
        const items = JSON.parse(input)
        if (!Array.isArray(items) || items.length !== 1 || items[0].kind !== 'search') throw Error('未知任务')
        const item = items[0]
        const req = item.body['music.search.SearchCgiService'] ?? item.body.req
        if (item.body.code != 0 || req?.code != 0) throw Error('搜索失败')
        const { body, meta } = req.data
        const page = readSearchPage(body?.song?.list, meta?.sum, 1, 50)
        return JSON.stringify([{ total: page.total, list: search.handleResult(page.items) }])
      }
      return (input, finish) => run(input).then(
        result => finish(result, ''),
        error => finish('', String(error))
      )
    })()
    """#
}
