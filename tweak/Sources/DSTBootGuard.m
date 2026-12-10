// Crash-loop protection. Every JS launch increments a counter that is reset
// once the app has stayed up for a while. Repeated failures first turn off only
// the plugins Distra's JS named as suspects (state/plugin-boot.json: plugins that
// were mid-start, or were just turned on), then start Distra in safe mode (no
// plugins/icon packs), then skip it entirely, so a bad plugin or Distra bug can
// never lock someone out of Discord.

#import "Distra.h"

static const NSInteger kSafeModeThreshold = 3;
static const NSInteger kDisableThreshold = 5;
static const int64_t kStableAfterSeconds = 15;
/** At most this many suspects are quarantined; more than that isn't a useful guess. */
static const NSUInteger kMaxSuspects = 3;
/** "Just turned on" counts for this long. */
static const NSTimeInterval kRecentEnableSeconds = 30 * 60;

/** Plugin ids Distra's JS left as suspects before the crashes (see src/plugins/blame.ts). */
static NSArray<NSString *> *DSTCrashSuspects(void) {
    NSDictionary *crumbs = DSTReadJSONObject([DSTRootURL() URLByAppendingPathComponent:@"state/plugin-boot.json"]);
    NSArray *starting = [crumbs[@"starting"] isKindOfClass:NSArray.class] ? crumbs[@"starting"] : @[];
    NSMutableArray<NSString *> *suspects = [NSMutableArray array];
    if (starting.count > 0 && starting.count <= kMaxSuspects) {
        for (id plugin in starting) if ([plugin isKindOfClass:NSString.class]) [suspects addObject:plugin];
        return suspects;
    }
    NSArray *recent = [crumbs[@"recentlyEnabled"] isKindOfClass:NSArray.class] ? crumbs[@"recentlyEnabled"] : @[];
    NSTimeInterval now = NSDate.date.timeIntervalSince1970 * 1000;
    for (NSDictionary *entry in recent) {
        if (![entry isKindOfClass:NSDictionary.class] || ![entry[@"id"] isKindOfClass:NSString.class]) continue;
        if (now - [entry[@"at"] doubleValue] <= kRecentEnableSeconds * 1000) [suspects addObject:entry[@"id"]];
    }
    return suspects.count <= kMaxSuspects ? suspects : @[];
}

@implementation DSTBootGuard {
    NSUInteger _generation;
}

+ (instancetype)shared {
    static DSTBootGuard *shared;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ shared = [self new]; });
    return shared;
}

- (NSURL *)stateURL {
    return [DSTRootURL() URLByAppendingPathComponent:@"state/boot.json"];
}

- (DSTBootMode)beginLaunch {
    @synchronized (self) {
        NSDictionary *state = DSTReadJSONObject(self.stateURL);
        NSInteger failed = [state[@"failedBoots"] integerValue];
        BOOL quarantineTried = [state[@"quarantineTried"] boolValue];
        _failedBoots = failed;
        _quarantine = @[];

        NSArray<NSString *> *suspects = failed >= kSafeModeThreshold && failed < kDisableThreshold && !quarantineTried ? DSTCrashSuspects() : @[];
        if (suspects.count) {
            // One normal launch without the suspects before giving up on all plugins.
            _mode = DSTBootModeNormal;
            _safeModeReason = nil;
            _quarantine = suspects;
            quarantineTried = YES;
            DSTLogNative(@"Crash loop; turning off suspected plugin(s) first: %@", [suspects componentsJoinedByString:@", "]);
        } else if (failed >= kDisableThreshold) {
            _mode = DSTBootModeDisabled;
            _safeModeReason = @"crash-loop";
        } else if (failed >= kSafeModeThreshold) {
            _mode = DSTBootModeSafe;
            _safeModeReason = @"crash-loop";
        } else if ([DSTLoaderConfig()[@"safeMode"] boolValue]) {
            _mode = DSTBootModeSafe;
            _safeModeReason = @"user";
        } else {
            _mode = DSTBootModeNormal;
            _safeModeReason = nil;
        }

        DSTWriteJSONObject(@{ @"failedBoots": @(failed + 1), @"quarantineTried": @(quarantineTried) }, self.stateURL, nil);
        DSTLogNative(@"Launch after %ld failed launch(es); mode %@", (long)failed, @[@"normal", @"safe", @"disabled"][_mode]);

        // Reloads start a new launch; only the latest one may mark itself stable.
        NSUInteger generation = ++_generation;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kStableAfterSeconds * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
            if (generation == self->_generation) {
                [self markStable];
                DSTLogNative(@"Launch marked stable");
            }
        });

        return _mode;
    }
}

- (void)markStable {
    @synchronized (self) {
        DSTWriteJSONObject(@{ @"failedBoots": @0 }, self.stateURL, nil);
        DSTOtaMarkStable();
    }
}

- (void)resetFailedBoots {
    @synchronized (self) {
        _failedBoots = 0;
        // Keep 1 recorded for the current fallback launch still in progress; markStable clears it to 0.
        DSTWriteJSONObject(@{ @"failedBoots": @1 }, self.stateURL, nil);
    }
}

@end
