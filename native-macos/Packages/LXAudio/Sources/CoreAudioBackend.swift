import AppKit
import AVFoundation
import CoreAudio
import OSLog

private let systemObject = AudioObjectID(kAudioObjectSystemObject)

private func checkStatus(_ status: OSStatus, _ stage: String) throws {
    guard status == noErr else { throw AudioDeviceError.system(stage: stage, code: Int(status)) }
}

private func address(_ selector: AudioObjectPropertySelector,
                     _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func property<T>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector,
                         _ initial: T, _ stage: String) throws -> T {
    var key = address(selector)
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    try withUnsafeMutableBytes(of: &value) { bytes in
        try checkStatus(AudioObjectGetPropertyData(id, &key, 0, nil, &size, bytes.baseAddress!), stage)
    }
    guard size == MemoryLayout<T>.size else { throw AudioDeviceError.invalidFormat }
    return value
}

private func stringProperty(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) throws -> String {
    let value = try property(id, selector, Optional<Unmanaged<CFString>>.none, "读取设备标识或名称")
    guard let value else { throw AudioDeviceError.invalidFormat }
    let text = value.takeRetainedValue() as String
    guard !text.isEmpty else { throw AudioDeviceError.invalidFormat }
    return text
}

private func dataSize(_ id: AudioObjectID, _ key: inout AudioObjectPropertyAddress) throws -> UInt32 {
    var size: UInt32 = 0
    try checkStatus(AudioObjectGetPropertyDataSize(id, &key, 0, nil, &size), "读取设备属性长度")
    return size
}

private func outputChannels(_ id: AudioDeviceID) throws -> UInt32 {
    var streams = address(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput)
    guard try dataSize(id, &streams) > 0 else { return 0 }
    var key = address(kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeOutput)
    var size = try dataSize(id, &key)
    let capacity = size
    let header = MemoryLayout<AudioBufferList>.offset(of: \.mBuffers)!
    guard size >= header else { throw AudioDeviceError.invalidFormat }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    try checkStatus(AudioObjectGetPropertyData(id, &key, 0, nil, &size, raw), "读取输出声道")
    guard size <= capacity, size >= header else { throw AudioDeviceError.invalidFormat }
    let count = Int(raw.load(as: UInt32.self))
    guard count <= (Int(size) - header) / MemoryLayout<AudioBuffer>.stride else { throw AudioDeviceError.invalidFormat }
    var channels: UInt64 = 0
    for index in 0..<count {
        let buffer = raw.load(fromByteOffset: header + index * MemoryLayout<AudioBuffer>.stride, as: AudioBuffer.self)
        channels += UInt64(buffer.mNumberChannels)
    }
    guard let total = UInt32(exactly: channels) else { throw AudioDeviceError.invalidFormat }
    return total
}

private func transport(_ type: UInt32) -> AudioOutputDevice.Transport {
    switch type {
    case kAudioDeviceTransportTypeBuiltIn: .builtIn
    case kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE: .bluetooth
    case kAudioDeviceTransportTypeUSB: .usb
    case kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeAggregate: .virtual
    default: .other
    }
}

private func defaultOutput() throws -> AudioDeviceID {
    try property(systemObject, kAudioHardwarePropertyDefaultOutputDevice, AudioDeviceID(0), "读取系统默认输出")
}

@MainActor
public final class CoreAudioBackend: AudioDeviceBackend {
    /// 仅访问 HAL。无须创建播放图、启动设备或注册通知。
    public nonisolated static func outputDevices() throws -> [AudioOutputDevice] {
        var key = address(kAudioHardwarePropertyDevices)
        var size = try dataSize(systemObject, &key)
        let stride = MemoryLayout<AudioDeviceID>.stride
        guard size > 0 else { return [] }
        guard Int(size).isMultiple(of: stride) else { throw AudioDeviceError.invalidFormat }
        var ids = [AudioDeviceID](repeating: 0, count: Int(size) / stride)
        try checkStatus(AudioObjectGetPropertyData(systemObject, &key, 0, nil, &size, &ids), "枚举音频设备")
        guard Int(size).isMultiple(of: stride), Int(size) / stride <= ids.count else { throw AudioDeviceError.invalidFormat }
        let current = try defaultOutput()
        return try ids.prefix(Int(size) / stride).compactMap { id in
            guard id != kAudioObjectUnknown,
                  try property(id, kAudioDevicePropertyDeviceIsAlive, UInt32(0), "检查设备在线状态") != 0
            else { return nil }
            let channels = try outputChannels(id)
            guard channels > 0 else { return nil }
            let rate = try property(id, kAudioDevicePropertyNominalSampleRate, Double(0), "读取设备采样率")
            let type = try property(id, kAudioDevicePropertyTransportType, UInt32(0), "读取设备传输类型")
            return try AudioOutputDevice(id: id, uid: stringProperty(id, kAudioDevicePropertyDeviceUID),
                                         name: stringProperty(id, kAudioObjectPropertyName), outputChannels: channels,
                                         sampleRate: rate, transport: transport(type), isSystemDefault: current == id)
        }
    }

    enum Output {
        case engine(AVAudioEngine, AVAudioPlayerNode, AVAudioFormat)
        case player(AVPlayer)
    }

    private let output: Output
    private let onPause: (@MainActor () -> Void)?
    private var observers: DeviceObservers?

    init(_ output: Output, onPause: (@MainActor () -> Void)? = nil) {
        self.output = output
        self.onPause = onPause
    }

    func devices() throws -> [AudioOutputDevice] { try Self.outputDevices() }

    func observe(_ receive: @escaping @MainActor @Sendable (AudioDeviceEvent) async -> Void) throws {
        try stopObserving()
        let observation = DeviceObservers()
        let notify: @Sendable (AudioDeviceEvent) -> Void = { event in
            Task { @MainActor in await receive(event) }
        }
        try observation.listen(kAudioHardwarePropertyDevices) { notify(.devicesChanged) }
        try observation.listen(kAudioHardwarePropertyDefaultOutputDevice) { notify(.defaultChanged) }
        if case let .engine(engine, _, _) = output {
            observation.listen(.default, .AVAudioEngineConfigurationChange, engine) { notify(.configurationChanged) }
        }
        let workspace = NSWorkspace.shared.notificationCenter
        observation.listen(workspace, NSWorkspace.willSleepNotification) { notify(.willSleep) }
        observation.listen(workspace, NSWorkspace.didWakeNotification) { notify(.didWake) }
        observers = observation
    }

    func stopObserving() throws {
        if let status = observers?.removeAll().first {
            try checkStatus(status, "注销输出设备监听")
        }
        observers = nil
    }

    func pause() {
        switch output {
        case let .engine(engine, node, _):
            onPause?()
            node.stop()
            engine.stop()
        case let .player(player): player.pause()
        }
    }

    static func mixerFormat(hardware: AVAudioFormat, channels: UInt32) throws -> AVAudioFormat {
        let rate = hardware.sampleRate
        guard rate.isFinite, rate > 0, channels > 0, channels <= hardware.channelCount
        else { throw AudioDeviceError.invalidFormat }
        if channels > 2 {
            // 按声道数构造的标准格式只支持单声道、立体声。多声道保留设备的真实布局。
            guard let layout = hardware.channelLayout, layout.channelCount == channels
            else { throw AudioDeviceError.invalidFormat }
            return AVAudioFormat(standardFormatWithSampleRate: rate, channelLayout: layout)
        }
        guard let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: channels)
        else { throw AudioDeviceError.invalidFormat }
        return format
    }

    static func bindOutputDevice(_ binding: AudioOutputBinding, current: () throws -> AudioDeviceID,
                                 write: (AudioDeviceID) throws -> Void) throws {
        // 固定当前默认设备也要写入，编号相同不能证明已解除默认跟随。
        let id = binding.device.id
        if try !binding.followsSystemDefault || current() != id { try write(id) }
        guard try current() == id else { throw AudioDeviceError.routeChanged }
    }

    func bind(_ binding: AudioOutputBinding) throws {
        switch output {
        case let .engine(engine, node, source):
            let output = engine.outputNode
            guard let unit = output.audioUnit else { throw AudioDeviceError.notReady }
            try Self.bindOutputDevice(binding, current: { try currentDevice(unit) }) { target in
                var id = target
                try checkStatus(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice,
                                                     kAudioUnitScope_Global, 0, &id, UInt32(MemoryLayout.size(ofValue: id))),
                                "绑定应用输出设备")
            }
            let hardware = output.outputFormat(forBus: 0)
            let format = try Self.mixerFormat(hardware: hardware, channels: binding.channels)
            let mixer = engine.mainMixerNode
            engine.connect(mixer, to: output, format: format)
            engine.connect(node, to: mixer, format: source)
        case let .player(player):
            // AVPlayer 没有可配置的混音总线。不能把系统协商的声道数冒充为手动配置成功。
            guard !binding.isMaxOutputChannelCount else { throw AudioDeviceError.requiresMixer }
            player.audioOutputDeviceUniqueID = binding.device.uid
        }
    }

    private func currentDevice(_ unit: AudioUnit) throws -> AudioDeviceID {
        var id: AudioDeviceID = 0
        var size = UInt32(MemoryLayout.size(ofValue: id))
        try checkStatus(AudioUnitGetProperty(unit, kAudioOutputUnitProperty_CurrentDevice,
                                             kAudioUnitScope_Global, 0, &id, &size), "核对应用输出设备")
        guard size == MemoryLayout<AudioDeviceID>.size else { throw AudioDeviceError.invalidFormat }
        return id
    }

    nonisolated func confirm(_ binding: AudioOutputBinding) async throws {
        guard let live = try Self.outputDevices().first(where: { $0.uid == binding.device.uid }) else {
            throw AudioDeviceError.disconnected
        }
        guard live.hasSameRoute(as: binding.device) else { throw AudioDeviceError.routeChanged }
    }

    func verify(_ binding: AudioOutputBinding) throws {
        let device = binding.device
        guard try property(device.id, kAudioDevicePropertyDeviceIsAlive, UInt32(0), "检查输出设备") != 0,
              try stringProperty(device.id, kAudioDevicePropertyDeviceUID) == device.uid else {
            throw AudioDeviceError.disconnected
        }
        if binding.followsSystemDefault, try defaultOutput() != device.id { throw AudioDeviceError.routeChanged }
        guard try outputChannels(device.id) == device.outputChannels,
              try property(device.id, kAudioDevicePropertyNominalSampleRate, Double(0), "复核采样率") == device.sampleRate
        else { throw AudioDeviceError.routeChanged }
        switch output {
        case let .engine(engine, _, _):
            let hardware = engine.outputNode.outputFormat(forBus: 0)
            let mixer = engine.mainMixerNode.outputFormat(forBus: 0)
            guard let unit = engine.outputNode.audioUnit, try currentDevice(unit) == device.id,
                  mixer.channelCount == binding.channels, hardware.channelCount >= binding.channels,
                  mixer.sampleRate == hardware.sampleRate, hardware.sampleRate == device.sampleRate
            else { throw AudioDeviceError.routeChanged }
        case let .player(player):
            guard player.audioOutputDeviceUniqueID == device.uid else { throw AudioDeviceError.routeChanged }
        }
    }
}

/// 注册与移除使用同一个块和队列。引擎通知仅投递事件，避免在内部回调队列拆图。
final class DeviceObservers {
    private var removals: [() -> OSStatus] = []

    func onRemove(_ remove: @escaping () -> OSStatus) {
        removals.append(remove)
    }

    func listen(_ selector: AudioObjectPropertySelector, _ callback: @escaping @Sendable () -> Void) throws {
        var key = address(selector)
        let block: AudioObjectPropertyListenerBlock = { _, _ in callback() }
        try checkStatus(AudioObjectAddPropertyListenerBlock(systemObject, &key, .main, block), "监听输出设备变化")
        onRemove { AudioObjectRemovePropertyListenerBlock(systemObject, &key, .main, block) }
    }

    func listen(_ center: NotificationCenter, _ name: Notification.Name, _ object: AnyObject? = nil,
                _ callback: @escaping @Sendable () -> Void) {
        let token = center.addObserver(forName: name, object: object, queue: nil) { _ in callback() }
        onRemove {
            center.removeObserver(token)
            return noErr
        }
    }

    // 尝试注销全部监听，仅保留失败项供显式重试或析构兜底。
    func removeAll() -> [OSStatus] {
        var failures: [OSStatus] = []
        removals.removeAll { remove in
            let status = remove()
            if status != noErr { failures.append(status) }
            return status == noErr
        }
        return failures
    }

    deinit {
        for code in removeAll() {
            Logger().error("注销输出设备监听失败，错误码 \(code, privacy: .public)")
        }
    }
}
