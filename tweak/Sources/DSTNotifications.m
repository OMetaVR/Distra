// Local notifications for sideloads (bridge `notify.*`). Free-certificate and LiveContainer installs
// get no push notifications, so the Notifications plugin (src/plugins/core/notifications) posts a
// local one for DMs and mentions that arrive while Discord is in the background.
//
// iOS suspends Discord a few seconds after it leaves the screen; `notify.backgroundGrace` asks for
// the usual extra background time (about 30 seconds) so messages right after leaving still notify.
// Tapping a notification opens its channel through Discord's own discord:// link handling.

#import "Distra.h"
#import <UserNotifications/UserNotifications.h>
#import <objc/runtime.h>

static NSString *const kDistraKey = @"distra";
static BOOL gBackgroundGrace;
static UIBackgroundTaskIdentifier gBackgroundTask; // UIBackgroundTaskInvalid (0) until a task starts

static NSString *DSTAuthorizationName(UNAuthorizationStatus status) {
    switch (status) {
        case UNAuthorizationStatusAuthorized: return @"authorized";
        case UNAuthorizationStatusDenied: return @"denied";
        case UNAuthorizationStatusProvisional: return @"provisional";
        case UNAuthorizationStatusEphemeral: return @"ephemeral";
        default: return @"notDetermined";
    }
}

/** Opens the channel a Distra notification is about; YES if it was one. */
static BOOL DSTHandleNotificationTap(UNNotificationResponse *response) {
    NSDictionary *info = response.notification.request.content.userInfo[kDistraKey];
    if (![info isKindOfClass:NSDictionary.class]) return NO;
    NSString *url = [info[@"url"] isKindOfClass:NSString.class] ? info[@"url"] : nil;
    if (!url.length) return YES;
    dispatch_async(dispatch_get_main_queue(), ^{
        // Right after a cold start Discord's JS isn't listening yet; give it a moment.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.6 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            NSURL *target = [NSURL URLWithString:url];
            if (target) [UIApplication.sharedApplication openURL:target options:@{} completionHandler:nil];
        });
    });
    return YES;
}

typedef void (*DSTDidReceiveIMP)(id, SEL, UNUserNotificationCenter *, UNNotificationResponse *, void (^)(void));
static NSMutableDictionary<NSString *, NSValue *> *gOriginalDidReceive;

static void DSTDidReceive(id self, SEL _cmd, UNUserNotificationCenter *center, UNNotificationResponse *response, void (^completion)(void)) {
    if (DSTHandleNotificationTap(response)) {
        if (completion) completion();
        return;
    }
    DSTDidReceiveIMP original = NULL;
    for (Class cls = object_getClass(self); cls && !original; cls = class_getSuperclass(cls)) {
        original = (DSTDidReceiveIMP)[gOriginalDidReceive[NSStringFromClass(cls)] pointerValue];
    }
    if (original) original(self, _cmd, center, response, completion);
    else if (completion) completion();
}

/** Puts Distra in front of a notification delegate's tap handler (once per class). */
static void DSTWrapDelegate(id delegate) {
    if (!delegate) return;
    Class cls = object_getClass(delegate);
    SEL selector = @selector(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:);
    @synchronized (gOriginalDidReceive) {
        NSString *key = NSStringFromClass(cls);
        if (gOriginalDidReceive[key]) return;
        Method method = class_getInstanceMethod(cls, selector);
        if (method) {
            IMP original = method_setImplementation(method, (IMP)DSTDidReceive);
            gOriginalDidReceive[key] = [NSValue valueWithPointer:(const void *)original];
        } else {
            class_addMethod(cls, selector, (IMP)DSTDidReceive, "v@:@@@?");
            gOriginalDidReceive[key] = [NSValue valueWithPointer:NULL];
        }
    }
}

/** Used when Discord set no notification delegate: shows banners in the foreground and handles taps. */
@interface DSTNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation DSTNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center willPresentNotification:(UNNotification *)notification withCompletionHandler:(void (^)(UNNotificationPresentationOptions))completionHandler {
    completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionSound | UNNotificationPresentationOptionList);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center didReceiveNotificationResponse:(UNNotificationResponse *)response withCompletionHandler:(void (^)(void))completionHandler {
    DSTHandleNotificationTap(response);
    completionHandler();
}
@end

static void (*gOriginalSetDelegate)(id, SEL, id);
static void DSTSetDelegate(UNUserNotificationCenter *self, SEL _cmd, id delegate) {
    DSTWrapDelegate(delegate);
    gOriginalSetDelegate(self, _cmd, delegate);
}

static void DSTBeginGrace(void) {
    if (!gBackgroundGrace || gBackgroundTask != UIBackgroundTaskInvalid) return;
    gBackgroundTask = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Distra notifications" expirationHandler:^{
        [UIApplication.sharedApplication endBackgroundTask:gBackgroundTask];
        gBackgroundTask = UIBackgroundTaskInvalid;
    }];
}

static void DSTEndGrace(void) {
    if (gBackgroundTask == UIBackgroundTaskInvalid) return;
    [UIApplication.sharedApplication endBackgroundTask:gBackgroundTask];
    gBackgroundTask = UIBackgroundTaskInvalid;
}

void DSTNotificationsInstall(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        gOriginalDidReceive = [NSMutableDictionary dictionary];
        Method setDelegate = class_getInstanceMethod(UNUserNotificationCenter.class, @selector(setDelegate:));
        if (setDelegate) gOriginalSetDelegate = (void (*)(id, SEL, id))method_setImplementation(setDelegate, (IMP)DSTSetDelegate);
        DSTWrapDelegate(UNUserNotificationCenter.currentNotificationCenter.delegate);

        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidEnterBackgroundNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { DSTBeginGrace(); }];
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillEnterForegroundNotification object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { DSTEndGrace(); }];

        // Discord normally sets its own delegate at launch; without one, taps would only open the app.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
            if (center.delegate) return;
            static DSTNotificationDelegate *fallback;
            fallback = [DSTNotificationDelegate new];
            center.delegate = fallback;
        });
    });
}

void DSTNotificationsStatus(void (^done)(id result, NSString *error)) {
    [UNUserNotificationCenter.currentNotificationCenter getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        done(@{ @"authorization": DSTAuthorizationName(settings.authorizationStatus), @"backgroundGrace": @(gBackgroundGrace) }, nil);
    }];
}

void DSTNotificationsRequest(void (^done)(id result, NSString *error)) {
    [UNUserNotificationCenter.currentNotificationCenter requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound | UNAuthorizationOptionBadge completionHandler:^(BOOL granted, NSError *error) {
        done(@(granted), error.localizedDescription);
    }];
}

void DSTNotificationsSetBackgroundGrace(BOOL enabled) {
    gBackgroundGrace = enabled;
    if (!enabled) dispatch_async(dispatch_get_main_queue(), ^{ DSTEndGrace(); });
}

/** { id, title, subtitle?, body, thread?, url? } -> a local notification, delivered now. */
void DSTNotificationsPost(NSDictionary *payload, void (^done)(id result, NSString *error)) {
    if (![payload isKindOfClass:NSDictionary.class]) return done(nil, @"Notification must be an object");
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    NSString *(^text)(NSString *) = ^NSString *(NSString *key) {
        id value = payload[key];
        return [value isKindOfClass:NSString.class] ? value : nil;
    };
    content.title = text(@"title") ?: @"Discord";
    if (text(@"subtitle")) content.subtitle = text(@"subtitle");
    content.body = text(@"body") ?: @"";
    content.sound = UNNotificationSound.defaultSound;
    if (text(@"thread")) content.threadIdentifier = text(@"thread");
    content.userInfo = @{ kDistraKey: @{ @"url": text(@"url") ?: @"" } };
    NSString *identifier = [@"distra-" stringByAppendingString:text(@"id") ?: NSUUID.UUID.UUIDString];
    UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:identifier content:content trigger:nil];
    [UNUserNotificationCenter.currentNotificationCenter addNotificationRequest:request withCompletionHandler:^(NSError *error) {
        done(error ? nil : @YES, error.localizedDescription);
    }];
}
