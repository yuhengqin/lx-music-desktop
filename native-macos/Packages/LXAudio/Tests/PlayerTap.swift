import AVFoundation
import MediaToolbox
@testable import LXAudio

/// 单生产者为 Tap 的串行回调，单消费者为 MainActor。每次探测使用独立实例。
final class PlayerTap {
    struct State {
        var pcm = PCMStatistics()
        var error: String?
    }

    private struct Packet {
        var pcm = PCMStatistics()
        var status: OSStatus = noErr
    }

    // 每个回调独占一格，发布后不再改写。末格保留给溢出诊断。
    private static let capacity = 4097
    private let queue: CMSimpleQueue
    private let packets: UnsafeMutablePointer<Packet>
    private var next = 0
    private var rate: Double = 0
    private var state = State()

    init() throws {
        var queue: CMSimpleQueue?
        let status = CMSimpleQueueCreate(allocator: nil, capacity: Int32(Self.capacity), queueOut: &queue)
        guard status == noErr, let queue else { throw LocalAudioError.failed("Tap 队列创建失败 \(status)") }
        self.queue = queue
        packets = .allocate(capacity: Self.capacity)
        packets.initialize(repeating: Packet(), count: Self.capacity)
    }

    deinit {
        packets.deinitialize(count: Self.capacity)
        packets.deallocate()
    }

    @MainActor func snapshot(reset: Bool = false) -> State {
        while let raw = CMSimpleQueueDequeue(queue) {
            let packet = raw.assumingMemoryBound(to: Packet.self).pointee
            if packet.status != noErr {
                state.error = "Tap OSStatus \(packet.status)"
            } else if !state.pcm.merge(packet.pcm) {
                state.error = "Tap PCM 格式发生变化"
            }
        }
        defer { if reset { state = State() } }
        return state
    }

    func publish(status: OSStatus, list: UnsafeMutablePointer<AudioBufferList>?, frames: Int) {
        guard next < Self.capacity else { return }
        let slot = packets.advanced(by: next)
        next += 1
        if next == Self.capacity {
            slot.pointee.status = kCMSimpleQueueError_QueueIsFull
        } else if status != noErr {
            slot.pointee.status = status
        } else if let list, slot.pointee.pcm.accumulate(list, count: frames, rate: rate) {
            slot.pointee.status = noErr
        } else {
            slot.pointee.status = kAudio_ParamError
        }
        // 最大发布数等于队列容量，生产者不会等待消费者。
        CMSimpleQueueEnqueue(queue, element: slot)
    }

    private static func context(_ tap: MTAudioProcessingTap) -> Unmanaged<PlayerTap> {
        Unmanaged<PlayerTap>.fromOpaque(MTAudioProcessingTapGetStorage(tap))
    }

    @MainActor func install(_ item: AVPlayerItem) async throws {
        guard let track = try await item.asset.loadTracks(withMediaType: .audio).first
        else { throw LocalAudioError.noAudioTrack }
        let parameters = AVMutableAudioMixInputParameters(track: track)
        parameters.audioTapProcessor = try makeTap()
        let mix = AVMutableAudioMix()
        mix.inputParameters = [parameters]
        item.audioMix = mix
    }

    private func makeTap() throws -> MTAudioProcessingTap {
        var callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: Unmanaged.passUnretained(self).toOpaque(),
            init: { _, info, storage in
                storage.pointee = Unmanaged<PlayerTap>.fromOpaque(info!).retain().toOpaque()
            },
            finalize: { tap in PlayerTap.context(tap).release() },
            prepare: { tap, _, format in
                let f = format.pointee
                let valid = f.mFormatID == kAudioFormatLinearPCM && f.mBitsPerChannel == 32 &&
                    f.mFormatFlags & kAudioFormatFlagIsFloat != 0
                PlayerTap.context(tap).takeUnretainedValue().rate = valid ? f.mSampleRate : 0
            },
            unprepare: nil,
            process: { tap, frames, _, list, count, flags in
                let status = MTAudioProcessingTapGetSourceAudio(tap, frames, list, flags, nil, count)
                if status != noErr { count.pointee = 0 }
                if status != noErr || count.pointee > 0 {
                    PlayerTap.context(tap).takeUnretainedValue().publish(status: status, list: list, frames: count.pointee)
                }
            })
        var tap: MTAudioProcessingTap?
        let status = MTAudioProcessingTapCreate(nil, &callbacks, kMTAudioProcessingTapCreationFlag_PreEffects, &tap)
        guard status == noErr, let tap else { throw LocalAudioError.failed("创建 Tap 失败 \(status)") }
        return tap
    }
}
