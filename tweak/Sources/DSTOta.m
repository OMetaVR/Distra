// Signed OTA JS bundle updates with SHA-256 verification and automatic boot-guard rollback.
//
// Manifests (`distra-ota.json`) are signed with ECDSA P-256 SHA-256 (DER X9.62) over the
// canonical string:
//
//   distra-ota-v1\n<version>\n<channel>\n<minLoaderVersion>\n<bundle.sha256>\n<builtins.sha256>
//
// Verified natively via Security.framework against the pinned public key in DSTOtaKey.h.
// Updates stage into Documents/Distra/ota/pending/, run once on the next launch, and promote
// to ota/active/ only after DSTBootGuard marks the launch stable (15s). Any crash before
// stabilization automatically rejects that version and rolls back to active or embedded.

#import "Distra.h"
#import "DSTOtaKey.h"
#import <CommonCrypto/CommonDigest.h>
#import <Security/Security.h>

extern const char *const kDistraBundleVersion;

static const NSTimeInterval kOtaDownloadTimeout = 20.0;
static const NSUInteger kMaxRejectedVersions = 20;

static NSData *gLaunchBuiltinsData;
static BOOL gLaunchUsedPending;

#pragma mark - Paths & state

static NSURL *DSTOtaDirURL(void) {
    return [DSTRootURL() URLByAppendingPathComponent:@"ota" isDirectory:YES];
}

static NSURL *DSTOtaStateURL(void) {
    return [DSTOtaDirURL() URLByAppendingPathComponent:@"state.json"];
}

static NSURL *DSTOtaSlotURL(NSString *slot) {
    return [DSTOtaDirURL() URLByAppendingPathComponent:slot isDirectory:YES];
}

static NSMutableDictionary *DSTOtaReadState(void) {
    NSDictionary *raw = DSTReadJSONObject(DSTOtaStateURL());
    return raw ? [raw mutableCopy] : [NSMutableDictionary dictionary];
}

static void DSTOtaWriteState(NSDictionary *state) {
    DSTWriteJSONObject(state, DSTOtaStateURL(), nil);
}

static void DSTOtaRemoveSlot(NSString *slot) {
    [NSFileManager.defaultManager removeItemAtURL:DSTOtaSlotURL(slot) error:nil];
}

static void DSTOtaRecordRejection(NSMutableDictionary *state, NSString *version, NSString *reason) {
    if (version.length) {
        NSMutableArray *rejected = [state[@"rejected"] isKindOfClass:NSArray.class]
            ? [state[@"rejected"] mutableCopy]
            : [NSMutableArray array];
        if (![rejected containsObject:version]) [rejected addObject:version];
        while (rejected.count > kMaxRejectedVersions) [rejected removeObjectAtIndex:0];
        state[@"rejected"] = rejected;
    }
    state[@"lastRollback"] = @{
        @"version": version ?: @"unknown",
        @"reason": reason ?: @"crash-on-boot",
        @"at": @((long long)([NSDate.date timeIntervalSince1970] * 1000.0)),
    };
}

#pragma mark - Crypto & version helpers

static NSString *DSTSha256Hex(NSData *data) {
    if (!data) return nil;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
    NSMutableString *hex = [NSMutableString stringWithCapacity:CC_SHA256_DIGEST_LENGTH * 2];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) [hex appendFormat:@"%02x", digest[i]];
    return hex;
}

static BOOL DSTIsHex64(id value) {
    if (![value isKindOfClass:NSString.class]) return NO;
    NSString *str = value;
    if (str.length != 64) return NO;
    static NSCharacterSet *nonHex;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        nonHex = [[NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdefABCDEF"] invertedSet];
    });
    return [str rangeOfCharacterFromSet:nonHex].location == NSNotFound;
}

static NSArray<NSNumber *> *DSTSemverParts(NSString *version) {
    NSString *core = [version componentsSeparatedByCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"+-"]].firstObject ?: @"0";
    NSArray<NSString *> *raw = [core componentsSeparatedByString:@"."];
    return @[
        @(raw.count > 0 ? raw[0].integerValue : 0),
        @(raw.count > 1 ? raw[1].integerValue : 0),
        @(raw.count > 2 ? raw[2].integerValue : 0),
    ];
}

static NSComparisonResult DSTCompareSemver(NSString *a, NSString *b) {
    NSArray<NSNumber *> *pa = DSTSemverParts(a ?: @"0.0.0");
    NSArray<NSNumber *> *pb = DSTSemverParts(b ?: @"0.0.0");
    for (NSUInteger i = 0; i < 3; i++) {
        NSComparisonResult cmp = [pa[i] compare:pb[i]];
        if (cmp != NSOrderedSame) return cmp;
    }
    return NSOrderedSame;
}

static BOOL DSTOtaVerifySignature(NSString *message, NSString *signatureBase64, NSString **errorOut) {
    if (kDistraOtaPublicKeyLength != 65 || kDistraOtaPublicKey[0] != 0x04) {
        if (errorOut) *errorOut = @"No OTA public key embedded in tweak";
        return NO;
    }
    NSData *sigData = [[NSData alloc] initWithBase64EncodedString:signatureBase64 options:NSDataBase64DecodingIgnoreUnknownCharacters];
    if (!sigData.length) {
        if (errorOut) *errorOut = @"Invalid base64 signature";
        return NO;
    }

    NSData *keyData = [NSData dataWithBytesNoCopy:(void *)kDistraOtaPublicKey length:kDistraOtaPublicKeyLength freeWhenDone:NO];
    NSDictionary *attrs = @{
        (__bridge id)kSecAttrKeyType: (__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
        (__bridge id)kSecAttrKeyClass: (__bridge id)kSecAttrKeyClassPublic,
        (__bridge id)kSecAttrKeySizeInBits: @256,
    };
    CFErrorRef keyErr = NULL;
    SecKeyRef pubKey = SecKeyCreateWithData((__bridge CFDataRef)keyData, (__bridge CFDictionaryRef)attrs, &keyErr);
    if (!pubKey) {
        NSError *err = (__bridge_transfer NSError *)keyErr;
        if (errorOut) *errorOut = [NSString stringWithFormat:@"Could not load OTA public key: %@", err.localizedDescription ?: @"unknown"];
        return NO;
    }

    NSData *msgData = [message dataUsingEncoding:NSUTF8StringEncoding];
    CFErrorRef verifyErr = NULL;
    BOOL valid = SecKeyVerifySignature(pubKey, kSecKeyAlgorithmECDSASignatureMessageX962SHA256, (__bridge CFDataRef)msgData, (__bridge CFDataRef)sigData, &verifyErr);
    CFRelease(pubKey);
    if (!valid) {
        NSError *err = (__bridge_transfer NSError *)verifyErr;
        if (errorOut) *errorOut = [NSString stringWithFormat:@"OTA signature verification failed%@", err ? [NSString stringWithFormat:@": %@", err.localizedDescription] : @""];
    }
    return valid;
}

static BOOL DSTOtaValidateManifest(NSDictionary *manifest, NSString **errorOut) {
    if (![manifest isKindOfClass:NSDictionary.class]) {
        if (errorOut) *errorOut = @"Manifest must be a JSON object";
        return NO;
    }
    NSString *version = [manifest[@"version"] isKindOfClass:NSString.class] ? manifest[@"version"] : nil;
    NSString *channel = [manifest[@"channel"] isKindOfClass:NSString.class] ? manifest[@"channel"] : @"stable";
    NSString *minLoader = [manifest[@"minLoaderVersion"] isKindOfClass:NSString.class] ? manifest[@"minLoaderVersion"] : @"0.0.0";
    NSString *signature = [manifest[@"signature"] isKindOfClass:NSString.class] ? manifest[@"signature"] : nil;
    NSDictionary *bundle = [manifest[@"bundle"] isKindOfClass:NSDictionary.class] ? manifest[@"bundle"] : nil;
    NSDictionary *builtins = [manifest[@"builtins"] isKindOfClass:NSDictionary.class] ? manifest[@"builtins"] : nil;

    if (!version.length || !signature.length || !bundle) {
        if (errorOut) *errorOut = @"Manifest missing version, bundle, or signature";
        return NO;
    }
    NSString *bundleUrl = [bundle[@"url"] isKindOfClass:NSString.class] ? bundle[@"url"] : nil;
    NSString *bundleSha = [bundle[@"sha256"] isKindOfClass:NSString.class] ? [bundle[@"sha256"] lowercaseString] : nil;
    if (!bundleUrl.length || !DSTIsHex64(bundleSha)) {
        if (errorOut) *errorOut = @"Manifest bundle entry invalid";
        return NO;
    }
    NSString *builtinsSha = @"";
    if (builtins) {
        NSString *bUrl = [builtins[@"url"] isKindOfClass:NSString.class] ? builtins[@"url"] : nil;
        NSString *bSha = [builtins[@"sha256"] isKindOfClass:NSString.class] ? [builtins[@"sha256"] lowercaseString] : nil;
        if (!bUrl.length || !DSTIsHex64(bSha)) {
            if (errorOut) *errorOut = @"Manifest builtins entry invalid";
            return NO;
        }
        builtinsSha = bSha;
    }

    if (DSTCompareSemver(minLoader, DSTLoaderVersion) == NSOrderedDescending) {
        if (errorOut) *errorOut = [NSString stringWithFormat:@"Update requires tweak %@ or newer (installed: %@)", minLoader, DSTLoaderVersion];
        return NO;
    }

    NSString *canonical = [NSString stringWithFormat:@"distra-ota-v1\n%@\n%@\n%@\n%@\n%@", version, channel, minLoader, bundleSha, builtinsSha];
    return DSTOtaVerifySignature(canonical, signature, errorOut);
}

#pragma mark - Launch resolution & rollback

static NSData *DSTOtaReadVerifiedFile(NSString *slot, NSString *filename, NSString *expectedSha) {
    if (!DSTIsHex64(expectedSha)) return nil;
    NSURL *fileURL = [DSTOtaSlotURL(slot) URLByAppendingPathComponent:filename];
    NSData *data = [NSData dataWithContentsOfURL:fileURL];
    if (!data.length) return nil;
    NSString *actual = DSTSha256Hex(data);
    if (![actual isEqualToString:expectedSha.lowercaseString]) {
        DSTLogNative(@"OTA %@/%@ hash mismatch (corrupt on disk); ignoring", slot, filename);
        return nil;
    }
    return data;
}

static NSData *DSTOtaLoadSlot(NSString *slot, NSDictionary *entry) {
    NSData *bundle = DSTOtaReadVerifiedFile(slot, @"distra.js", entry[@"bundleSha256"]);
    if (!bundle) return nil;
    NSString *builtinsSha = [entry[@"builtinsSha256"] isKindOfClass:NSString.class] ? entry[@"builtinsSha256"] : nil;
    if (builtinsSha.length) {
        NSData *builtins = DSTOtaReadVerifiedFile(slot, @"builtins.json", builtinsSha);
        if (!builtins) return nil;
        gLaunchBuiltinsData = builtins;
    } else {
        gLaunchBuiltinsData = nil;
    }
    return bundle;
}

NSData *DSTOtaResolveBundleForLaunch(DSTBootMode mode, NSInteger failedBoots, NSString **outVersion, BOOL *outPending) {
    gLaunchBuiltinsData = nil;
    gLaunchUsedPending = NO;
    if (outPending) *outPending = NO;
    if (mode != DSTBootModeNormal) return nil;

    NSMutableDictionary *state = DSTOtaReadState();
    BOOL stateChanged = NO;

    // 1. Pending OTA update: run once; if a prior launch tried it and didn't reach markStable, roll back immediately.
    NSDictionary *pending = [state[@"pending"] isKindOfClass:NSDictionary.class] ? state[@"pending"] : nil;
    if (pending) {
        NSInteger attempts = [pending[@"attempts"] integerValue];
        NSString *version = [pending[@"version"] isKindOfClass:NSString.class] ? pending[@"version"] : @"unknown";
        if (attempts >= 1) {
            DSTLogNative(@"OTA pending bundle %@ did not stabilize on previous launch; rolling back", version);
            DSTOtaRemoveSlot(@"pending");
            [state removeObjectForKey:@"pending"];
            DSTOtaRecordRejection(state, version, @"crash-on-boot");
            DSTOtaWriteState(state);
            [DSTBootGuard.shared resetFailedBoots];
            stateChanged = NO;
        } else {
            NSData *bundle = DSTOtaLoadSlot(@"pending", pending);
            if (bundle) {
                NSMutableDictionary *updated = [pending mutableCopy];
                updated[@"attempts"] = @(attempts + 1);
                state[@"pending"] = updated;
                DSTOtaWriteState(state);
                gLaunchUsedPending = YES;
                if (outVersion) *outVersion = version;
                if (outPending) *outPending = YES;
                return bundle;
            }
            DSTOtaRemoveSlot(@"pending");
            [state removeObjectForKey:@"pending"];
            stateChanged = YES;
        }
    }

    // 2. Previously verified active OTA bundle: if it starts crash-looping, roll back to embedded before Safe Mode.
    NSDictionary *active = [state[@"active"] isKindOfClass:NSDictionary.class] ? state[@"active"] : nil;
    if (active) {
        NSString *version = [active[@"version"] isKindOfClass:NSString.class] ? active[@"version"] : @"unknown";
        if (failedBoots >= 2) {
            DSTLogNative(@"OTA active bundle %@ failed %ld times; rolling back to embedded", version, (long)failedBoots);
            DSTOtaRemoveSlot(@"active");
            [state removeObjectForKey:@"active"];
            DSTOtaRecordRejection(state, version, @"crash-loop");
            DSTOtaWriteState(state);
            [DSTBootGuard.shared resetFailedBoots];
            return nil;
        }
        NSData *bundle = DSTOtaLoadSlot(@"active", active);
        if (bundle) {
            if (stateChanged) DSTOtaWriteState(state);
            if (outVersion) *outVersion = version;
            return bundle;
        }
        DSTOtaRemoveSlot(@"active");
        [state removeObjectForKey:@"active"];
        stateChanged = YES;
    }

    if (stateChanged) DSTOtaWriteState(state);
    return nil;
}

NSData *DSTOtaBuiltinsData(void) {
    return gLaunchBuiltinsData;
}

void DSTOtaMarkStable(void) {
    if (!gLaunchUsedPending) return;
    NSMutableDictionary *state = DSTOtaReadState();
    NSDictionary *pending = [state[@"pending"] isKindOfClass:NSDictionary.class] ? state[@"pending"] : nil;
    if (!pending) {
        gLaunchUsedPending = NO;
        return;
    }

    NSData *bundle = DSTOtaReadVerifiedFile(@"pending", @"distra.js", pending[@"bundleSha256"]);
    if (!bundle) {
        DSTOtaRemoveSlot(@"pending");
        [state removeObjectForKey:@"pending"];
        DSTOtaWriteState(state);
        gLaunchUsedPending = NO;
        return;
    }
    NSString *builtinsSha = [pending[@"builtinsSha256"] isKindOfClass:NSString.class] ? pending[@"builtinsSha256"] : nil;
    NSData *builtins = builtinsSha.length ? DSTOtaReadVerifiedFile(@"pending", @"builtins.json", builtinsSha) : nil;
    if (builtinsSha.length && !builtins) {
        DSTOtaRemoveSlot(@"pending");
        [state removeObjectForKey:@"pending"];
        DSTOtaWriteState(state);
        gLaunchUsedPending = NO;
        return;
    }

    NSError *err;
    NSURL *activeDir = DSTOtaSlotURL(@"active");
    if (!DSTWriteData(bundle, [activeDir URLByAppendingPathComponent:@"distra.js"], &err)) {
        DSTLogNative(@"OTA promote failed: %@", err.localizedDescription);
        return;
    }
    NSURL *activeBuiltins = [activeDir URLByAppendingPathComponent:@"builtins.json"];
    if (builtins) {
        if (!DSTWriteData(builtins, activeBuiltins, &err)) {
            DSTLogNative(@"OTA promote builtins failed: %@", err.localizedDescription);
            return;
        }
    } else {
        [NSFileManager.defaultManager removeItemAtURL:activeBuiltins error:nil];
    }

    NSMutableDictionary *active = [NSMutableDictionary dictionaryWithDictionary:@{
        @"version": pending[@"version"] ?: @"unknown",
        @"channel": pending[@"channel"] ?: @"stable",
        @"bundleSha256": pending[@"bundleSha256"],
        @"verified": @YES,
        @"promotedAt": @((long long)([NSDate.date timeIntervalSince1970] * 1000.0)),
    }];
    if (builtinsSha.length) active[@"builtinsSha256"] = builtinsSha;
    state[@"active"] = active;
    [state removeObjectForKey:@"pending"];
    DSTOtaRemoveSlot(@"pending");
    DSTOtaWriteState(state);
    gLaunchUsedPending = NO;
    DSTLogNative(@"OTA bundle %@ verified stable and promoted to active", active[@"version"]);
}

#pragma mark - Download & stage (bridge)

static NSData *DSTOtaDownloadSync(NSString *urlString, NSString **errorOut) {
    NSURL *url = [NSURL URLWithString:urlString];
    if (!url || (![url.scheme isEqualToString:@"https"] && ![url.scheme isEqualToString:@"http"])) {
        if (errorOut) *errorOut = [NSString stringWithFormat:@"Invalid download URL: %@", urlString ?: @""];
        return nil;
    }
    NSURLRequest *request = [NSURLRequest requestWithURL:url cachePolicy:NSURLRequestReloadIgnoringLocalCacheData timeoutInterval:kOtaDownloadTimeout];
    __block NSData *result;
    __block NSString *errMsg;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [[NSURLSession.sharedSession dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {
        NSInteger status = [response isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)response).statusCode : 0;
        if (!error && status == 200 && data.length > 0) {
            result = data;
        } else {
            errMsg = [NSString stringWithFormat:@"Download failed (HTTP %ld): %@", (long)status, error.localizedDescription ?: @"empty response"];
        }
        dispatch_semaphore_signal(done);
    }] resume];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)((kOtaDownloadTimeout + 2) * NSEC_PER_SEC))) != 0) {
        if (errorOut) *errorOut = @"Download timed out";
        return nil;
    }
    if (!result && errorOut) *errorOut = errMsg ?: @"Download failed";
    return result;
}

void DSTOtaInstallManifest(NSString *manifestText, void (^done)(id result, NSString *error)) {
    if (![manifestText isKindOfClass:NSString.class] || !manifestText.length) {
        return done(nil, @"Expected manifest JSON string");
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSError *jsonErr;
        id parsed = [NSJSONSerialization JSONObjectWithData:[manifestText dataUsingEncoding:NSUTF8StringEncoding] options:0 error:&jsonErr];
        if (![parsed isKindOfClass:NSDictionary.class]) {
            return done(nil, [NSString stringWithFormat:@"Invalid manifest JSON: %@", jsonErr.localizedDescription ?: @"not an object"]);
        }
        NSDictionary *manifest = parsed;
        NSString *valErr;
        if (!DSTOtaValidateManifest(manifest, &valErr)) {
            DSTLogNative(@"OTA manifest rejected: %@", valErr);
            return done(nil, valErr ?: @"Manifest verification failed");
        }

        NSDictionary *bundleMeta = manifest[@"bundle"];
        NSString *expectedBundleSha = [bundleMeta[@"sha256"] lowercaseString];
        NSString *dlErr;
        NSData *bundleData = DSTOtaDownloadSync(bundleMeta[@"url"], &dlErr);
        if (!bundleData) return done(nil, dlErr);
        if (![DSTSha256Hex(bundleData) isEqualToString:expectedBundleSha]) {
            DSTLogNative(@"OTA bundle SHA-256 mismatch for %@", manifest[@"version"]);
            return done(nil, @"Downloaded bundle SHA-256 mismatch");
        }

        NSDictionary *builtinsMeta = [manifest[@"builtins"] isKindOfClass:NSDictionary.class] ? manifest[@"builtins"] : nil;
        NSData *builtinsData;
        NSString *expectedBuiltinsSha;
        if (builtinsMeta) {
            expectedBuiltinsSha = [builtinsMeta[@"sha256"] lowercaseString];
            builtinsData = DSTOtaDownloadSync(builtinsMeta[@"url"], &dlErr);
            if (!builtinsData) return done(nil, dlErr);
            if (![DSTSha256Hex(builtinsData) isEqualToString:expectedBuiltinsSha]) {
                DSTLogNative(@"OTA builtins SHA-256 mismatch for %@", manifest[@"version"]);
                return done(nil, @"Downloaded builtins SHA-256 mismatch");
            }
        }

        NSURL *pendingDir = DSTOtaSlotURL(@"pending");
        NSError *writeErr;
        if (!DSTWriteData(bundleData, [pendingDir URLByAppendingPathComponent:@"distra.js"], &writeErr)) {
            return done(nil, writeErr.localizedDescription ?: @"Failed to write OTA bundle");
        }
        NSURL *pendingBuiltins = [pendingDir URLByAppendingPathComponent:@"builtins.json"];
        if (builtinsData) {
            if (!DSTWriteData(builtinsData, pendingBuiltins, &writeErr)) {
                return done(nil, writeErr.localizedDescription ?: @"Failed to write OTA builtins");
            }
        } else {
            [NSFileManager.defaultManager removeItemAtURL:pendingBuiltins error:nil];
        }

        NSMutableDictionary *state = DSTOtaReadState();
        NSMutableDictionary *pending = [NSMutableDictionary dictionaryWithDictionary:@{
            @"version": manifest[@"version"],
            @"channel": manifest[@"channel"] ?: @"stable",
            @"bundleSha256": expectedBundleSha,
            @"attempts": @0,
            @"stagedAt": @((long long)([NSDate.date timeIntervalSince1970] * 1000.0)),
        }];
        if (expectedBuiltinsSha.length) pending[@"builtinsSha256"] = expectedBuiltinsSha;
        state[@"pending"] = pending;
        DSTOtaWriteState(state);

        DSTLogNative(@"OTA update %@ verified and staged (%lu bytes)", manifest[@"version"], (unsigned long)bundleData.length);
        done(@{
            @"version": manifest[@"version"],
            @"channel": manifest[@"channel"] ?: @"stable",
            @"staged": @YES,
            @"bytes": @(bundleData.length),
            @"hasBuiltins": @(builtinsData != nil),
        }, nil);
    });
}

NSDictionary *DSTOtaStatus(void) {
    NSDictionary *state = DSTOtaReadState();
    return @{
        @"hasPublicKey": @(kDistraOtaPublicKeyLength == 65 && kDistraOtaPublicKey[0] == 0x04),
        @"embeddedVersion": @(kDistraBundleVersion),
        @"loaderVersion": DSTLoaderVersion,
        @"active": state[@"active"] ?: NSNull.null,
        @"pending": state[@"pending"] ?: NSNull.null,
        @"rejected": [state[@"rejected"] isKindOfClass:NSArray.class] ? state[@"rejected"] : @[],
        @"lastRollback": state[@"lastRollback"] ?: NSNull.null,
    };
}

BOOL DSTOtaClear(NSError **error) {
    DSTOtaRemoveSlot(@"active");
    DSTOtaRemoveSlot(@"pending");
    NSMutableDictionary *state = DSTOtaReadState();
    [state removeObjectForKey:@"active"];
    [state removeObjectForKey:@"pending"];
    DSTOtaWriteState(state);
    gLaunchBuiltinsData = nil;
    gLaunchUsedPending = NO;
    DSTLogNative(@"Cleared OTA bundles; next launch will use embedded bundle");
    return YES;
}
