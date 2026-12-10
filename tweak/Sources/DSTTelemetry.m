// Native telemetry blocking (loader.json "blockTelemetry", off by default). Works in safe mode
// and without Distra's JS, because it sits under every NSURLSession Discord creates.
//
// Blocked: Discord's analytics endpoints (/api/vN/science, /api/vN/metrics[/v2], /api/vN/track),
// crash/performance reporting to Sentry (directly, or through discord.com/error-reporting-proxy/),
// AppsFlyer attribution, and Firebase/Crashlytics
// reporting hosts. Everything else (the API, the gateway, media, voice) is untouched; WebSocket
// and non-HTTP(S) requests are never looked at.
//
// A blocked request is answered locally with "204 No Content", so the SDKs think it was delivered
// and drop the event instead of queueing and retrying it.

#import "Distra.h"
#import <objc/runtime.h>

static BOOL gEnabled;
static NSMutableDictionary<NSString *, NSNumber *> *gBlocked;
static NSString *const kHandledKey = @"DSTTelemetryHandled";

/** Hosts (and their subdomains) that only receive telemetry. */
static NSArray<NSString *> *DSTTelemetryHosts(void) {
    return @[
        @"sentry.io",
        @"appsflyer.com", @"appsflyersdk.com",
        @"app-measurement.com",
        @"firebaselogging-pa.googleapis.com", @"firebaselogging.googleapis.com",
        @"crashlyticsreports-pa.googleapis.com", @"firebase-settings.crashlytics.com",
    ];
}

static BOOL DSTIsDiscordHost(NSString *host) {
    for (NSString *domain in @[@"discord.com", @"discordapp.com"]) {
        if ([host isEqualToString:domain] || [host hasSuffix:[@"." stringByAppendingString:domain]]) return YES;
    }
    return NO;
}

/** The category a request is blocked under, or nil to let it through. */
NSString *DSTTelemetryCategory(NSURL *url) {
    NSString *scheme = url.scheme.lowercaseString;
    if (![scheme isEqualToString:@"https"] && ![scheme isEqualToString:@"http"]) return nil;
    NSString *host = url.host.lowercaseString;
    if (!host.length) return nil;
    for (NSString *domain in DSTTelemetryHosts()) {
        if ([host isEqualToString:domain] || [host hasSuffix:[@"." stringByAppendingString:domain]]) return domain;
    }
    if (DSTIsDiscordHost(host)) {
        static NSRegularExpression *analytics;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            analytics = [NSRegularExpression regularExpressionWithPattern:@"^/api(?:/v\\d+)?/(science|metrics(?:/v2)?|track)/?$" options:0 error:nil];
        });
        NSString *path = url.path ?: @"";
        // Sentry's DSN points at Discord's own relay.
        if ([path hasPrefix:@"/error-reporting-proxy/"]) return @"sentry (discord proxy)";
        NSTextCheckingResult *match = [analytics firstMatchInString:path options:0 range:NSMakeRange(0, path.length)];
        if (match) return [@"discord " stringByAppendingString:[path substringWithRange:[match rangeAtIndex:1]]];
    }
    return nil;
}

@interface DSTTelemetryProtocol : NSURLProtocol
@end

@implementation DSTTelemetryProtocol

+ (BOOL)canInitWithRequest:(NSURLRequest *)request {
    if (!gEnabled || [NSURLProtocol propertyForKey:kHandledKey inRequest:request]) return NO;
    return DSTTelemetryCategory(request.URL) != nil;
}

+ (NSURLRequest *)canonicalRequestForRequest:(NSURLRequest *)request {
    return request;
}

- (void)startLoading {
    NSString *category = DSTTelemetryCategory(self.request.URL) ?: @"other";
    @synchronized (gBlocked) {
        gBlocked[category] = @(gBlocked[category].integerValue + 1);
    }
    NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:self.request.URL statusCode:204 HTTPVersion:@"HTTP/1.1" headerFields:@{ @"Content-Length": @"0" }];
    [self.client URLProtocol:self didReceiveResponse:response cacheStoragePolicy:NSURLCacheStorageNotAllowed];
    [self.client URLProtocolDidFinishLoading:self];
}

- (void)stopLoading {
}

@end

/** Puts the blocker first in a session configuration's protocol list (background sessions can't use one). */
static NSURLSessionConfiguration *DSTWithBlocker(NSURLSessionConfiguration *configuration) {
    if (!configuration || configuration.identifier.length) return configuration;
    NSArray *classes = configuration.protocolClasses ?: @[];
    if ([classes containsObject:DSTTelemetryProtocol.class]) return configuration;
    NSURLSessionConfiguration *copy = [configuration copy];
    copy.protocolClasses = [@[DSTTelemetryProtocol.class] arrayByAddingObjectsFromArray:classes];
    return copy;
}

static IMP gOriginalSessionWithConfigurationDelegate;
static IMP gOriginalSessionWithConfiguration;

static NSURLSession *DSTSessionWithConfigurationDelegate(id self, SEL _cmd, NSURLSessionConfiguration *configuration, id delegate, NSOperationQueue *queue) {
    return ((NSURLSession *(*)(id, SEL, NSURLSessionConfiguration *, id, NSOperationQueue *))gOriginalSessionWithConfigurationDelegate)(self, _cmd, DSTWithBlocker(configuration), delegate, queue);
}

static NSURLSession *DSTSessionWithConfiguration(id self, SEL _cmd, NSURLSessionConfiguration *configuration) {
    return ((NSURLSession *(*)(id, SEL, NSURLSessionConfiguration *))gOriginalSessionWithConfiguration)(self, _cmd, DSTWithBlocker(configuration));
}

void DSTTelemetryReloadConfig(void) {
    gEnabled = [DSTLoaderConfig()[@"blockTelemetry"] boolValue];
}

void DSTTelemetryInstall(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gBlocked = [NSMutableDictionary dictionary];
        DSTTelemetryReloadConfig();
        // Installed always and checked per request, so the setting applies without a restart.
        [NSURLProtocol registerClass:DSTTelemetryProtocol.class];
        Method full = class_getClassMethod(NSURLSession.class, @selector(sessionWithConfiguration:delegate:delegateQueue:));
        if (full) gOriginalSessionWithConfigurationDelegate = method_setImplementation(full, (IMP)DSTSessionWithConfigurationDelegate);
        Method simple = class_getClassMethod(NSURLSession.class, @selector(sessionWithConfiguration:));
        if (simple) gOriginalSessionWithConfiguration = method_setImplementation(simple, (IMP)DSTSessionWithConfiguration);
        DSTLogNative(@"Telemetry blocking installed (%@)", gEnabled ? @"on" : @"off");
    });
}

NSDictionary *DSTTelemetryStats(void) {
    @synchronized (gBlocked) {
        NSInteger total = 0;
        for (NSNumber *count in gBlocked.allValues) total += count.integerValue;
        return @{ @"enabled": @(gEnabled), @"total": @(total), @"blocked": [gBlocked copy] ?: @{} };
    }
}
