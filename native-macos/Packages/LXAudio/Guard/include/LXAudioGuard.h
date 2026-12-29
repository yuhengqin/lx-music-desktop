#import <AVFAudio/AVFAudio.h>

NS_ASSUME_NONNULL_BEGIN

/// macOS 14–26 的 play 可能抛出 NSException，不能跨越 Swift 栈帧。
FOUNDATION_EXPORT BOOL LXPlayLegacyAudioNode(AVAudioPlayerNode *node);

NS_ASSUME_NONNULL_END
