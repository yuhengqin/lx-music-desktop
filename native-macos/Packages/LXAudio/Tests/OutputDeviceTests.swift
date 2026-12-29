import AVFoundation
import Testing
@testable import LXAudio

private let inventory = Result { try CoreAudioBackend.outputDevices() }

@Suite("输出设备")
@MainActor
struct OutputDeviceTests {
    @Test("只读枚举本机输出设备", .enabled(if: (try? inventory.get().isEmpty) != true, "当前环境未枚举到输出设备"))
    func hostDevices() throws {
        let devices = try inventory.get()
        try #require(!devices.isEmpty)
        #expect(Set(devices.map(\.id)).count == devices.count)
        #expect(Set(devices.map(\.uid)).count == devices.count)
        #expect(devices.filter(\.isSystemDefault).count <= 1)
        for device in devices {
            #expect(device.id != kAudioObjectUnknown)
            #expect(!device.name.isEmpty && !device.uid.isEmpty)
            #expect(device.outputChannels > 0)
            #expect(device.sampleRate.isFinite && device.sampleRate > 0)
            print("本机输出", device.id, device.transport, "声道", device.outputChannels, "采样率", device.sampleRate,
                  "系统默认", device.isSystemDefault, "UID 有效", !device.uid.isEmpty, "名称有效", !device.name.isEmpty)
        }
    }
}

private func output(_ id: AudioDeviceID, _ uid: String, channels: UInt32 = 2, rate: Double = 48_000,
                    transport: AudioOutputDevice.Transport = .usb, isDefault: Bool = false) -> AudioOutputDevice {
    AudioOutputDevice(id: id, uid: uid, name: "输出 \(id)", outputChannels: channels, sampleRate: rate,
                      transport: transport, isSystemDefault: isDefault)
}

private let speaker = output(1, "A", transport: .builtIn, isDefault: true)
private let usb = output(2, "B", channels: 6)
private let headset = output(3, "C", rate: 44_100, transport: .bluetooth)

@MainActor private final class TestBackend: AudioDeviceBackend {
    var available = [speaker, usb, headset]
    var bindings: [AudioOutputBinding] = []
    var active: AudioOutputBinding?
    var verifications = 0
    var pauses = 0
    var playing = false
    var attempts = 0
    var bindError: AudioDeviceError?
    var receive: (@MainActor @Sendable (AudioDeviceEvent) async -> Void)?
    private var confirmLater: [String: CheckedContinuation<Void, any Error>] = [:]
    private var signal: AsyncStream<Void>.Continuation?

    func devices() -> [AudioOutputDevice] { available }

    func observe(_ receive: @escaping @MainActor @Sendable (AudioDeviceEvent) async -> Void) {
        #expect(self.receive == nil)
        self.receive = receive
    }

    func pause() {
        pauses += 1
        playing = false
    }

    func bind(_ binding: AudioOutputBinding) throws {
        #expect(!playing)
        bindings.append(binding)
        if let bindError { throw bindError }
        active = binding
    }

    func confirm(_ binding: AudioOutputBinding) async throws {
        guard let signal else { return }
        self.signal = nil
        try await withCheckedThrowingContinuation {
            confirmLater[binding.device.uid] = $0
            signal.finish()
        }
    }

    // 在回执已挂起后才交还控制权，不依赖任务排队顺序和 sleep。
    func holdSelection(_ uid: String, on manager: AudioDeviceManager) async -> Task<Void, any Error> {
        await holdConfirmation { try await manager.select(.device(uid: uid)) }
    }

    func holdConfirmation(_ action: @escaping @MainActor () async throws -> Void) async -> Task<Void, any Error> {
        let (stream, signal) = AsyncStream<Void>.makeStream()
        self.signal = signal
        let task = Task {
            defer { signal.finish() }
            try await action()
        }
        for await _ in stream {}
        return task
    }

    func receipt(_ uid: String) throws -> CheckedContinuation<Void, any Error> {
        let receipt = confirmLater.removeValue(forKey: uid)
        return try #require(receipt)
    }

    func verify(_ binding: AudioOutputBinding) throws {
        verifications += 1
        guard active?.device.id == binding.device.id, active?.device.uid == binding.device.uid else {
            throw AudioDeviceError.routeChanged
        }
        guard let live = available.first(where: { $0.uid == binding.device.uid }) else {
            throw AudioDeviceError.disconnected
        }
        guard live.id == binding.device.id, live.outputChannels == binding.device.outputChannels,
              live.sampleRate == binding.device.sampleRate, !binding.followsSystemDefault || live.isSystemDefault
        else { throw AudioDeviceError.routeChanged }
    }

    func play(_ manager: AudioDeviceManager) async throws {
        let token = try await manager.prepareForPlayback()
        try manager.start(generation: token) {
            attempts += 1
            playing = true
        }
    }
}

extension OutputDeviceTests {
    @Test("固定当前默认耳机，默认切到同格式扬声器时复核，偏离才暂停重绑")
    func pinDefaultHeadphones() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init())
        let headphones = output(2, "B", transport: .bluetooth, isDefault: true)
        backend.available = [output(1, "A", transport: .builtIn), headphones]
        try await backend.play(manager)
        try await manager.select(.device(uid: "B"))
        try await backend.play(manager)
        #expect(backend.bindings.map(\.followsSystemDefault) == [true, false])
        let fixed = try #require(backend.active)
        var writes: [AudioDeviceID] = []
        try CoreAudioBackend.bindOutputDevice(fixed, current: { headphones.id }) { writes.append($0) }
        #expect(writes == [headphones.id])
        #expect(throws: AudioDeviceError.routeChanged) {
            try CoreAudioBackend.bindOutputDevice(fixed, current: { speaker.id }) { _ in }
        }
        let pauses = backend.pauses
        let checks = backend.verifications
        backend.available = [speaker, output(2, "B", transport: .bluetooth)]
        await manager.handle(.defaultChanged)
        #expect(backend.verifications > checks && backend.pauses == pauses)
        #expect(backend.active == fixed && backend.playing)

        backend.active = AudioOutputBinding(device: speaker, channels: 2, followsSystemDefault: true,
                                            isMaxOutputChannelCount: false)
        await manager.handle(.defaultChanged)
        #expect(backend.pauses == pauses + 1 && !backend.playing)
        #expect(backend.active?.device.uid == "B" && backend.active?.followsSystemDefault == false)
        #expect(backend.bindings.map(\.device.uid) == ["B", "B", "B"])
        #expect(manager.preference.selection == .device(uid: "B"))
    }

    @Test("固定设备成为默认或改名时不打断播放，采样率变化仍重绑")
    func fixedRouteMetadata() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        try await backend.play(manager)
        let generation = manager.switchGeneration
        let checks = backend.verifications
        backend.available = [output(2, "B", channels: 6, isDefault: true)]
        await manager.handle(.devicesChanged)
        await manager.handle(.defaultChanged)
        backend.available = [AudioOutputDevice(id: 2, uid: "B", name: "耳机", outputChannels: 6, sampleRate: 48_000,
                                               transport: .usb, isSystemDefault: true)]
        await manager.handle(.devicesChanged)
        #expect(manager.switchGeneration == generation && backend.playing)
        #expect(backend.verifications >= checks + 3 && backend.bindings.count == 1)
        backend.available = [output(2, "B", channels: 6, rate: 96_000, isDefault: true)]
        await manager.handle(.devicesChanged)
        #expect(!backend.playing && backend.active?.device.sampleRate == 96_000)
    }

    @Test("取消手动选择后设备通知与声道开关不能提交未确认的选择", arguments: [false, true])
    func cancelledSelection(_ legacy: Bool) async throws {
        for event: AudioDeviceEvent? in [.devicesChanged, .configurationChanged, nil] {
            let backend = TestBackend()
            let original = legacy ? AudioOutputPreference(mediaDeviceId: "legacy") : .init(selection: .device(uid: "A"))
            let manager = AudioDeviceManager(backend: backend, preference: original)
            let task = await backend.holdSelection("B", on: manager)
            task.cancel()
            if let event {
                await manager.handle(event)
            } else if legacy {
                await #expect(throws: AudioDeviceError.requiresReselection) { try await manager.setMaxOutputChannelCount(true) }
            } else {
                try await manager.setMaxOutputChannelCount(true)
            }
            #expect(manager.preference.selection == original.selection)
            try backend.receipt("B").resume()
            await #expect(throws: CancellationError.self) { try await task.value }
            await manager.handle(.devicesChanged)
            await manager.handle(.configurationChanged)
            #expect(manager.preference.selection == original.selection)
            #expect(backend.bindings.dropFirst().allSatisfy { $0.device.uid == "A" })
            #expect(!backend.playing)
            if legacy {
                #expect(manager.state == .requiresReselection(legacyId: "legacy"))
                await #expect(throws: AudioDeviceError.requiresReselection) { try await backend.play(manager) }
            } else {
                #expect(backend.active?.device.uid == "A")
            }
        }
    }

    @Test("跟随默认设备，改为固定 UID 后核验默认切换")
    func routing() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init())
        #expect(try manager.devices() == [speaker, usb, headset])
        #expect(backend.receive == nil && backend.bindings.isEmpty)
        try await backend.play(manager)
        #expect(backend.active?.device == speaker && backend.active?.followsSystemDefault == true)
        let notify = try #require(backend.receive)
        let newDefault = output(3, "C", rate: 44_100, transport: .bluetooth, isDefault: true)
        backend.available = [usb, newDefault]
        await notify(.defaultChanged)
        #expect(backend.active?.device == newDefault && !backend.playing)
        try await manager.select(.device(uid: "B"))
        try await backend.play(manager)
        let token = manager.switchGeneration
        backend.available = [speaker, usb, headset]
        await notify(.defaultChanged)
        await notify(.devicesChanged)
        #expect(manager.switchGeneration == token && backend.playing)
        #expect(backend.active?.device == usb && backend.active?.followsSystemDefault == false)
        try await manager.select(.systemDefault)
        #expect(backend.bindings.map(\.device.uid) == ["A", "C", "B", "A"])
    }

    @Test("旧版默认、空字符串和未指定均可起播")
    func legacyDefault() async throws {
        for id: String? in [nil, "", "default"] {
            let backend = TestBackend()
            let manager = AudioDeviceManager(backend: backend, preference: .init(mediaDeviceId: id))
            #expect(manager.preference.selection == .systemDefault)
            try await backend.play(manager)
            #expect(backend.playing && backend.active?.device == speaker)
        }
    }

    @Test("原生偏好缺失选择和迁移记录时拒绝解码")
    func damagedPreference() {
        let data = Data(#"{"isMaxOutputChannelCount":false}"#.utf8)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(AudioOutputPreference.self, from: data) }
    }

    @Test("旧哈希即使与 UID 同值也阻止起播，重选失败仍受保护，成功后保留迁移记录",
          arguments: [AudioDeviceSelection.systemDefault, .device(uid: "B")])
    func legacyProtection(_ explicit: AudioDeviceSelection) async throws {
        let id = String(repeating: "7b", count: 32)
        let backend = TestBackend()
        backend.available.append(output(4, id))
        backend.playing = true
        let preference = AudioOutputPreference(mediaDeviceId: id)
        let saved = try JSONEncoder().encode(preference)
        let manager = AudioDeviceManager(backend: backend, preference: try JSONDecoder().decode(AudioOutputPreference.self, from: saved))
        #expect(!backend.playing && manager.state == .requiresReselection(legacyId: id))
        await #expect(throws: AudioDeviceError.requiresReselection) { try await backend.play(manager) }
        await #expect(throws: AudioDeviceError.requiresReselection) { try await manager.setMaxOutputChannelCount(true) }
        for event: AudioDeviceEvent in [.willSleep, .didWake, .devicesChanged, .defaultChanged, .configurationChanged] {
            await manager.handle(event)
        }
        #expect(manager.preference.selection == nil && manager.preference.legacyMediaDeviceId == id)
        #expect(backend.bindings.isEmpty && backend.attempts == 0)
        await #expect(throws: AudioDeviceError.disconnected) { try await manager.select(.device(uid: "missing")) }
        #expect(manager.state == .requiresReselection(legacyId: id))
        await #expect(throws: AudioDeviceError.requiresReselection) { try await backend.play(manager) }
        try await manager.select(explicit)
        #expect(!backend.playing && backend.bindings.count == 1)
        try await backend.play(manager)
        #expect(backend.playing && backend.attempts == 1)
        let data = try JSONEncoder().encode(manager.preference)
        let restored = try JSONDecoder().decode(AudioOutputPreference.self, from: data)
        #expect(restored.selection == explicit && restored.legacyMediaDeviceId == id)
        #expect(restored.isMaxOutputChannelCount)
    }

    @Test("最大声道开关按设备重算，单声道不扩为双声道")
    func channels() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        try await manager.rebind()
        try await manager.setMaxOutputChannelCount(true)
        try await manager.select(.device(uid: "C"))
        try await manager.select(.device(uid: "B"))
        try await manager.setMaxOutputChannelCount(false)
        backend.available = [output(7, "B", channels: 1)]
        await manager.handle(.configurationChanged)
        try await manager.setMaxOutputChannelCount(true)
        #expect(backend.bindings.map(\.channels) == [2, 6, 2, 6, 2, 1, 1])
        #expect(backend.bindings.allSatisfy { $0.channels <= $0.device.outputChannels })
    }

    @Test("注销监听返回错误码，继续清理其余监听且仅重试失败项")
    func listenerRemoval() {
        let observers = DeviceObservers()
        var attempts = 0
        var successes = 0
        observers.onRemove {
            attempts += 1
            return attempts == 1 ? -50 : noErr
        }
        observers.onRemove {
            successes += 1
            return noErr
        }
        #expect(observers.removeAll() == [-50])
        #expect(successes == 1)
        #expect(observers.removeAll().isEmpty)
        #expect(attempts == 2 && successes == 1)
    }

    @Test("真实 AVAudioFormat 保留 5.1 声道布局，拒绝超出硬件上限")
    func mixerFormat() throws {
        let layout = try #require(AVAudioChannelLayout(layoutTag: kAudioChannelLayoutTag_MPEG_5_1_A))
        let hardware = AVAudioFormat(standardFormatWithSampleRate: 48_000, channelLayout: layout)
        let full = try CoreAudioBackend.mixerFormat(hardware: hardware, channels: 6)
        #expect(full.channelCount == 6 && full.channelLayout?.layoutTag == layout.layoutTag)
        #expect(try CoreAudioBackend.mixerFormat(hardware: hardware, channels: 2).channelCount == 2)
        #expect(throws: AudioDeviceError.invalidFormat) { try CoreAudioBackend.mixerFormat(hardware: hardware, channels: 8) }
    }

    @Test("AVPlayer 缺少混音总线，拒绝最大声道且不写入输出 UID")
    func playerRequiresMixer() {
        let player = AVPlayer()
        let backend = CoreAudioBackend(.player(player))
        let request = AudioOutputBinding(device: usb, channels: 6, followsSystemDefault: false,
                                         isMaxOutputChannelCount: true)
        #expect(throws: AudioDeviceError.requiresMixer) { try backend.bind(request) }
        #expect(player.audioOutputDeviceUniqueID == nil && player.rate == 0)
    }

    @Test("无默认设备、无声道和无效时钟都不能起播")
    func invalidOutput() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init())
        backend.available = [usb]
        await #expect(throws: AudioDeviceError.noDefault) { try await backend.play(manager) }
        for bad in [output(4, "D", channels: 0), output(4, "D", rate: .nan), output(0, "D")] {
            backend.available = [speaker, bad]
            await #expect(throws: AudioDeviceError.invalidFormat) { try await manager.select(.device(uid: "D")) }
        }
        #expect(backend.bindings.isEmpty && backend.attempts == 0)
    }

    @Test("绑定失败保留已确认选择，阻止新旧起播请求和静默回退")
    func bindFailure() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        try await backend.play(manager)
        let token = manager.switchGeneration
        let error = AudioDeviceError.system(stage: "绑定应用输出设备", code: -50)
        backend.bindError = error
        await #expect(throws: error) { try await manager.select(.device(uid: "C")) }
        #expect(manager.preference.selection == .device(uid: "B") && manager.state == .failed(error))
        #expect(!backend.playing && error.failureReason == .deviceBindFailed)
        #expect(throws: CancellationError.self) { try manager.start(generation: token) { backend.playing = true } }
        await #expect(throws: error) { try await backend.play(manager) }
        #expect(!backend.playing && backend.bindings.map(\.device.uid) == ["B", "C"])
        backend.bindError = nil
        try await manager.rebind()
        #expect(backend.active?.device == usb && !backend.playing)
    }

    @Test("最后一次校验发现路由偏离，拒绝误播")
    func routeChanged() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        let token = try await manager.prepareForPlayback()
        backend.active = nil
        #expect(throws: AudioDeviceError.routeChanged) {
            try manager.start(generation: token) { backend.playing = true }
        }
        #expect(!backend.playing && manager.state == .failed(.routeChanged))
        #expect(manager.preference.selection == .device(uid: "B"))
        await manager.handle(.devicesChanged)
        try await backend.play(manager)
        backend.active = nil
        await manager.handle(.devicesChanged)
        #expect(!backend.playing && backend.active?.device == usb)
    }

    @Test("无 IO 周期超时和节点 -10863 均可诊断，不伪造超时错误码")
    func noIOCycle() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        let token = try await manager.prepareForPlayback()
        await #expect(throws: AudioDeviceError.noIOCycle) {
            try await manager.waitForIO(generation: token, timeout: .zero) { nil }
        }
        _ = manager.playbackFailed(AudioDeviceError.noIOCycle, generation: token)
        #expect(manager.state == .failed(.noIOCycle))
        try await manager.rebind()
        let next = manager.switchGeneration
        var samples = [Int64(12), 12, 24]
        try await manager.waitForIO(generation: next) { samples.removeFirst() }
        #expect(samples.isEmpty)
        let code = NSError(domain: NSOSStatusErrorDomain, code: -10863)
        let wrapped = NSError(domain: AVFoundationErrorDomain, code: -11800, userInfo: [NSUnderlyingErrorKey: code])
        #expect(throws: AudioDeviceError.self) { try manager.start(generation: next) { throw wrapped } }
        guard case .failed(let failure) = manager.state else {
            Issue.record("应记录节点故障")
            return
        }
        #expect(failure.localizedDescription.contains("-10863") && failure.localizedDescription.contains("IO"))
        #expect(!backend.playing && manager.preference.selection == .device(uid: "B"))
    }
}

extension OutputDeviceTests {
    @Test("设备已写入但确认失败时不能解锁旧哈希，迟到的错误不能暂停新路由")
    func failedConfirmation() async throws {
        let backend = TestBackend()
        let id = String(repeating: "ff", count: 32)
        let manager = AudioDeviceManager(backend: backend, preference: .init(mediaDeviceId: id))
        let pending = await backend.holdSelection("B", on: manager)
        let old = manager.switchGeneration
        await manager.handle(.devicesChanged)
        await manager.handle(.configurationChanged)
        #expect(manager.preference.selection == nil && backend.bindings.count == 1)
        try backend.receipt("B").resume(throwing: AudioDeviceError.routeChanged)
        await #expect(throws: AudioDeviceError.routeChanged) { try await pending.value }
        #expect(manager.state == .requiresReselection(legacyId: id))
        #expect(manager.preference.selection == nil && manager.preference.legacyMediaDeviceId == id)
        await manager.handle(.configurationChanged)
        await #expect(throws: AudioDeviceError.requiresReselection) { try await backend.play(manager) }
        #expect(backend.bindings.map(\.device.uid) == ["B"] && !backend.playing)
        try await manager.select(.device(uid: "C"))
        try await backend.play(manager)
        #expect(manager.playbackFailed(AudioDeviceError.noIOCycle, generation: old) is CancellationError)
        #expect(backend.playing && backend.active?.device == headset)
    }

    @Test("A、B 回执在 C 起播后逆序返回，成功与失败均不能夺回设备", arguments: [false, true])
    func rapidSwitch(_ failB: Bool) async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init())
        let first = await backend.holdSelection("A", on: manager)
        let second = await backend.holdSelection("B", on: manager)
        #expect(manager.state == .binding && manager.preference.selection == .systemDefault)
        await #expect(throws: AudioDeviceError.notReady) { try await backend.play(manager) }
        try await manager.select(.device(uid: "C"))
        try await backend.play(manager)
        let pauses = backend.pauses
        let token = manager.switchGeneration
        let b = try backend.receipt("B")
        if failB { b.resume(throwing: AudioDeviceError.disconnected) } else { b.resume() }
        await #expect(throws: CancellationError.self) { try await second.value }
        try backend.receipt("A").resume()
        await #expect(throws: CancellationError.self) { try await first.value }
        #expect(manager.preference.selection == .device(uid: "C"))
        #expect(manager.state == .ready(try #require(backend.active)))
        #expect(backend.active?.device == headset && backend.playing)
        #expect(backend.pauses == pauses && manager.switchGeneration == token)
        #expect(backend.bindings.map(\.device.uid) == ["A", "B", "C"])
    }

    @Test("配置变化时重绑，拔出后保留 UID，重连按新编号恢复就绪")
    func configurationChange() async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B"),
                                                                            isMaxOutputChannelCount: true))
        try await backend.play(manager)
        let notify = try #require(backend.receive)
        let old = manager.switchGeneration
        await notify(.configurationChanged)
        #expect(manager.switchGeneration > old && backend.bindings.count == 2)
        #expect(backend.active?.device == usb && !backend.playing)
        try await backend.play(manager)
        let beforeRemoval = manager.switchGeneration
        backend.available = [speaker, output(2, "other")]
        await notify(.configurationChanged)
        #expect(manager.state == .disconnectedPendingReconnect(uid: "B") && !backend.playing)
        await notify(.defaultChanged)
        await #expect(throws: AudioDeviceError.disconnected) { try await backend.play(manager) }
        #expect(backend.bindings.count == 2 && manager.preference.selection == .device(uid: "B"))
        let returned = output(42, "B", channels: 8, rate: 96_000)
        backend.available.append(returned)
        await notify(.devicesChanged)
        #expect(manager.state == .ready(try #require(backend.active)))
        #expect(backend.active?.device == returned && backend.active?.channels == 8)
        #expect(throws: CancellationError.self) { try manager.start(generation: beforeRemoval) { backend.playing = true } }
        #expect(!backend.playing)
        try await backend.play(manager)
        #expect(backend.playing && backend.bindings.allSatisfy { $0.device.uid == "B" })
    }

    @Test("启动缺少目标时不绑定默认设备，唤醒重新检查，睡眠中的回执失效")
    func sleepAndWake() async throws {
        let backend = TestBackend()
        backend.available = [speaker]
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        await #expect(throws: AudioDeviceError.disconnected) { try await backend.play(manager) }
        #expect(manager.state == .disconnectedPendingReconnect(uid: "B") && backend.bindings.isEmpty)
        let notify = try #require(backend.receive)
        backend.available = [speaker, usb, headset]
        await notify(.devicesChanged)
        try await backend.play(manager)
        await notify(.willSleep)
        #expect(!backend.playing && manager.state == .sleeping)
        backend.available = [speaker]
        await notify(.configurationChanged)
        await notify(.devicesChanged)
        await #expect(throws: AudioDeviceError.sleeping) { try await backend.play(manager) }
        #expect(backend.bindings.count == 1)
        await notify(.didWake)
        #expect(manager.state == .disconnectedPendingReconnect(uid: "B"))
        backend.available = [speaker, usb, headset]
        let pending = await backend.holdSelection("C", on: manager)
        await notify(.willSleep)
        await notify(.didWake)
        try backend.receipt("C").resume()
        await #expect(throws: CancellationError.self) { try await pending.value }
        #expect(manager.preference.selection == .device(uid: "B"))
        #expect(backend.active?.device == usb && !backend.playing)
        #expect(backend.bindings.map(\.device.uid) == ["B", "C", "B"])
    }

    #if DEBUG
    @Test("本地 PCM 候选在接管前不播放、不推进帧，取消接管后仍能正常起播",
          .enabled(if: (try? inventory.get().isEmpty) == false))
    func preparedPCM() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        try OnlineMemoryHTTP.wave.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let local = LocalPlayer(pcmFile: try LocalAudio(url), output: .init())
        local.player.isMuted = true
        defer { local.stop() }
        try await local.prepareStandby()
        try await Task.sleep(for: .milliseconds(60))
        #expect(local.currentTime == 0 && local.isFilePlaying == false && local.scheduledFilePCM?.frames == 0)
        await #expect(throws: CancellationError.self) {
            try await local.play { throw CancellationError() }
        }
        #expect(local.isFilePlaying == false)
        try await local.play()
        try await Task.sleep(for: .milliseconds(150))
        #expect(local.isFilePlaying == true && (local.currentTime ?? 0) > 0)
        #expect((local.scheduledFilePCM?.frames ?? 0) > 0)
    }

    @Test("本地预载完成时没有提前播放，接管仍要验证用户意图")
    func preparedHandoff() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        try OnlineMemoryHTTP.wave.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let backend = TestBackend()
        let local = LocalPlayer(try LocalAudio(url), timeout: .seconds(3),
                                output: .init(selection: .device(uid: "B")), backend: backend)
        local.player.isMuted = true
        defer { local.stop() }
        try await local.prepareStandby()
        #expect(local.player.status == .readyToPlay && local.player.rate == 0 && local.currentTime == 0)
        await #expect(throws: CancellationError.self) {
            try await local.play { throw CancellationError() }
        }
        #expect(local.player.rate == 0 && local.currentTime == 0)
        try await local.play()
        #expect(local.player.rate == 1 && backend.bindings.count == 1)
    }

    @Test("预载绑定中被撤销，迟到的设备回执不装载旧曲")
    func revokedHandoff() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        try OnlineMemoryHTTP.wave.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let backend = TestBackend()
        let local = LocalPlayer(try LocalAudio(url), timeout: .seconds(3),
                                output: .init(selection: .device(uid: "B")), backend: backend)
        local.player.isMuted = true
        let preloading = await backend.holdConfirmation { try await local.prepareStandby() }
        local.stop()
        try backend.receipt("B").resume()
        await #expect(throws: CancellationError.self) { try await preloading.value }
        #expect(local.player.currentItem == nil && local.player.rate == 0)
    }

    @Test("首次绑定期间重复播放或暂停再播放，只允许最新请求起播", arguments: [false, true])
    func sharedPreparation(_ pause: Bool) async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        try OnlineMemoryHTTP.wave.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let backend = TestBackend()
        let local = LocalPlayer(try LocalAudio(url), timeout: .seconds(3),
                                output: .init(selection: .device(uid: "B")), backend: backend)
        local.player.isMuted = true
        defer { local.stop() }
        let first = await backend.holdConfirmation { try await local.play() }
        if pause { local.pause() }
        // 主执行域在第二次 play 挂起后才放行首次绑定。
        let receipt = try backend.receipt("B")
        let release = Task { @MainActor in receipt.resume() }
        try await local.play()
        await release.value
        await #expect(throws: CancellationError.self) { try await first.value }
        #expect(backend.bindings.count == 1 && backend.verifications == 2)
        #expect(local.player.rate > 0)
        local.pause()
        #expect(local.player.rate == 0)
    }

    @Test("本地 AVPlayer 起播入口在装载媒体前阻断旧哈希")
    func localPlayerProtection() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        try OnlineMemoryHTTP.wave.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        let id = String(repeating: "a", count: 64)
        let local = LocalPlayer(try LocalAudio(url), output: .init(mediaDeviceId: id))
        local.player.isMuted = true
        defer { local.stop() }
        await #expect(throws: AudioDeviceError.requiresReselection) { try await local.play() }
        #expect(local.devices.state == .requiresReselection(legacyId: id))
        #expect(local.player.currentItem == nil && local.player.rate == 0)
        #expect(local.player.audioOutputDeviceUniqueID == nil)
    }
    #endif
}

private final class TestPCMGraph: PCMDeviceGraph {
    private var frame: Int64 = 0
    private var sample: Int64 = 0
    private(set) var renderedPosition: Int64?

    func schedule(from frame: Int64) { self.frame = frame }
    func startEngine() {}
    func sampleTime() -> Int64? {
        sample += 1
        return sample
    }
    func playNode() { renderedPosition = frame }
    func stop() { renderedPosition = nil }
}

extension OutputDeviceTests {
    @Test("PCM 重复播放复用首次绑定，停止或取消旧请求不影响新定位", arguments: [false, true])
    func sharedPCMPreparation(_ stop: Bool) async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init())
        let playback = LocalPCMPlayer.DevicePlayback(graph: TestPCMGraph(), devices: manager)
        let first = await backend.holdConfirmation { try await playback.play(from: 2) }
        if stop { playback.stop() } else { first.cancel() }
        let receipt = try backend.receipt("A")
        let release = Task { @MainActor in receipt.resume() }
        try await playback.play(from: 3)
        await release.value
        await #expect(throws: CancellationError.self) { try await first.value }
        #expect(backend.bindings.count == 1 && backend.verifications == 2)
        #expect(playback.renderedPosition == 3)
    }

    @Test("非法定位停止当前 PCM 节点并作废等待绑定的旧请求", arguments: [Int64(-1), 100])
    func invalidPCMSeek(_ frame: Int64) async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init())
        let playback = LocalPCMPlayer.DevicePlayback(graph: TestPCMGraph(), devices: manager)
        let player = LocalPCMPlayer(frames: 100, playback: playback)
        let first = await backend.holdConfirmation { try await player.play(from: 2) }
        await #expect(throws: LocalAudioError.invalidSeek) { try await player.play(from: frame) }
        try backend.receipt("A").resume()
        await #expect(throws: CancellationError.self) { try await first.value }
        #expect(await player.renderedPosition == nil)
        try await player.play(from: 3)
        #expect(await player.renderedPosition == 3)
        await #expect(throws: LocalAudioError.invalidSeek) { try await player.play(from: frame) }
        #expect(await player.renderedPosition == nil)
    }

    @Test("首次绑定期间收到无关默认或列表通知复用准备任务，断开则拒绝起播", arguments: ["default", "devices", "disconnect", "pause"])
    func bindingWithNotifications(_ mode: String) async throws {
        let backend = TestBackend()
        let manager = AudioDeviceManager(backend: backend, preference: .init(selection: .device(uid: "B")))
        let playback = LocalPCMPlayer.DevicePlayback(graph: TestPCMGraph(), devices: manager)
        let first = await backend.holdConfirmation { try await playback.play(from: 2) }
        let second = Task { try await playback.play(from: 3) }
        await Task.yield()
        let receipt = try backend.receipt("B")
        let makeDefaultC = {
            backend.available = backend.available.map {
                output($0.id, $0.uid, channels: $0.outputChannels, rate: $0.sampleRate,
                       transport: $0.transport, isDefault: $0.uid == "C")
            }
        }
        switch mode {
        case "default":
            makeDefaultC()
            await manager.handle(.defaultChanged)
        case "devices":
            backend.available.append(output(4, "D"))
            await manager.handle(.devicesChanged)
        case "disconnect":
            backend.available.removeAll { $0.uid == "B" }
            await manager.handle(.devicesChanged)
        default:
            makeDefaultC()
            playback.stop()
            await manager.handle(.defaultChanged)
        }
        receipt.resume()
        if mode == "default" || mode == "devices" {
            await #expect(throws: CancellationError.self) { try await first.value }
            try await second.value
            #expect(playback.renderedPosition == 3)
            #expect(backend.bindings.count == 1)
        } else if mode == "disconnect" {
            await #expect(throws: CancellationError.self) { try await first.value }
            await #expect(throws: CancellationError.self) { try await second.value }
            #expect(playback.renderedPosition == nil)
            #expect(manager.state == .disconnectedPendingReconnect(uid: "B"))
        } else {
            await #expect(throws: CancellationError.self) { try await first.value }
            await #expect(throws: CancellationError.self) { try await second.value }
            #expect(playback.renderedPosition == nil)
        }
    }
}
