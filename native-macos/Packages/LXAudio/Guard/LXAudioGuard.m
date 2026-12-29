#import "LXAudioGuard.h"

BOOL LXPlayLegacyAudioNode(AVAudioPlayerNode *node) {
    @try {
        [node play];
        return YES;
    } @catch (NSException *exception) {
        return NO;
    }
}
