// sckit.m — ScreenCaptureKit FFI shim for @opencua/core
//
// Build: see build.sh in the same directory.
//
// Public entry points:
//   sck_capture_main_display_png(w, h, **outBytes, *outLen, *outW, *outH) -> int
//   sckit_capture_window(windowId, maxW, maxH, format, quality, *outLen) -> *bytes
//   sck_free(*bytes) -> void
//   sck_invalidate_cache() -> void   (call after display config change)
//   sck_service_main_run_loop(ms) -> void   (main thread only; see waitServicingMainRunLoop)
//   sck_record_window_start / _stop / _status   (one window's video, optionally audio, to a .mov)
//
// Deployment target: macOS 15.0, so SCScreenshotManager and SCContentFilter's geometry are always present.
//
// Memory: returned bytes are malloc'd; caller MUST call sck_free.

#import <CoreAudio/AudioHardware.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <libproc.h>
#import <limits.h>
#import <math.h>
#import <os/lock.h>
#import <stdatomic.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>

#define SCK_OK 0
#define SCK_ERR_NO_SHAREABLE_CONTENT -1
#define SCK_ERR_NO_DISPLAY -2
#define SCK_ERR_CAPTURE_FAILED -3
#define SCK_ERR_ENCODE_FAILED -4
#define SCK_ERR_INVALID_ARGS -5
#define SCK_ERR_TIMEOUT -6
// sckit_capture_window's *outLen when the window belongs to a masked app: nothing was captured, on purpose.
#define SCK_ERR_MASKED -7
// sck_record_window_stop/_status for a handle no recording has (never started, or already stopped).
#define SCK_ERR_NO_RECORDING -8
// sck_record_window_start for a window id ScreenCaptureKit does not list.
#define SCK_ERR_NO_WINDOW -9

#define SCK_RECORD_STATE_RECORDING 0
#define SCK_RECORD_STATE_FINISHED 1
#define SCK_RECORD_STATE_FAILED 2

#define SCK_WINDOW_FORMAT_PNG 0
#define SCK_WINDOW_FORMAT_JPEG 1

static const int64_t SCK_TIMEOUT_NANOSECONDS = 5LL * NSEC_PER_SEC;
static const NSTimeInterval SCK_WINDOW_TIMEOUT_SECONDS = 3.0;
static const NSTimeInterval SCK_WINDOW_CACHE_TTL_SECONDS = 2.0;
// The caller waits this much past the worker's deadline, so a worker whose own waits expired has returned and
// released the window's capture gate before the caller can start the next capture of that window.
static const int64_t SCK_WINDOW_GATE_GRACE_NANOSECONDS = 250LL * NSEC_PER_MSEC;
static const NSUInteger SCK_WINDOW_CACHE_CAPACITY = 32;
static CFStringRef kSckPngUTI = CFSTR("public.png");
static CFStringRef kSckJpegUTI = CFSTR("public.jpeg");

static SCContentFilter *cachedFilter = nil;
static CGDirectDisplayID cachedFilterDisplayID = 0;
// The owners of the on-screen windows when cachedFilter was built. A filter excludes the apps it was given, so an
// app that starts later (a password prompt appears, the HUD launches) needs a new filter: a changed set rebuilds it.
static NSArray<NSNumber *> *cachedFilterOwnerPids = nil;

// Password managers and system authentication prompts. Their windows are left out of every capture (masked); they
// are never blocked. Mirrors MASKED_CAPTURE_BUNDLE_IDS and MASKED_CAPTURE_OWNER_NAMES in
// src/platform/capture-mask.ts; capture-mask.test.ts keeps the lists equal.
static NSString *const kSckMaskedBundleIds[] = {
	@"com.1password.1password",
	@"com.agilebits.onepassword7",
	@"com.bitwarden.desktop",
	@"com.apple.keychainaccess",
	@"com.apple.Passwords",
	@"com.lastpass.LastPass",
	@"com.dashlane.dashlanephonefinal",
	@"com.apple.SecurityAgent",
};
static NSString *const kSckMaskedOwnerNames[] = {
	@"SecurityAgent",
	@"coreautha",
};
// OpenCUA's own on-screen helpers, by executable name: the buddy HUD (status pill and lasso marks) and the agent
// cursor overlay. NSWindowSharingNone does not keep a window out of ScreenCaptureKit on current macOS, so display
// captures exclude them explicitly.
static NSString *const kSckOwnOverlayExecutables[] = {
	@"buddy-hud",
	@"cursor-overlay",
};

static BOOL nameListContains(NSString *const *names, size_t count, NSString *name, BOOL ignoringCase) {
	if (name.length == 0) {
		return NO;
	}
	for (size_t index = 0; index < count; index += 1) {
		BOOL same = ignoringCase ? [names[index] caseInsensitiveCompare:name] == NSOrderedSame
			: [names[index] isEqualToString:name];
		if (same) {
			return YES;
		}
	}
	return NO;
}

static NSString *executableNameOfPid(pid_t pid) {
	char path[PROC_PIDPATHINFO_MAXSIZE];
	if (pid <= 0 || proc_pidpath(pid, path, sizeof(path)) <= 0) {
		return nil;
	}
	return [NSString stringWithUTF8String:path].lastPathComponent;
}

static BOOL isMaskedApplication(SCRunningApplication *application) {
	if (application == nil) {
		return NO;
	}
	size_t bundleCount = sizeof(kSckMaskedBundleIds) / sizeof(kSckMaskedBundleIds[0]);
	size_t ownerCount = sizeof(kSckMaskedOwnerNames) / sizeof(kSckMaskedOwnerNames[0]);
	return nameListContains(kSckMaskedBundleIds, bundleCount, application.bundleIdentifier, YES) ||
		nameListContains(kSckMaskedOwnerNames, ownerCount, application.applicationName, NO) ||
		nameListContains(kSckMaskedOwnerNames, ownerCount, executableNameOfPid(application.processID), NO);
}

static BOOL isOwnOverlayApplication(SCRunningApplication *application) {
	size_t count = sizeof(kSckOwnOverlayExecutables) / sizeof(kSckOwnOverlayExecutables[0]);
	return application != nil &&
		nameListContains(kSckOwnOverlayExecutables, count, executableNameOfPid(application.processID), NO);
}

// Apps whose windows a display capture leaves out: masked apps and OpenCUA's own overlays.
static NSArray<SCRunningApplication *> *excludedApplications(SCShareableContent *content) {
	NSMutableArray<SCRunningApplication *> *excluded = [NSMutableArray array];
	for (SCRunningApplication *application in content.applications) {
		if (isMaskedApplication(application) || isOwnOverlayApplication(application)) {
			[excluded addObject:application];
		}
	}
	return excluded;
}

// The owners of the windows on screen now, sorted; cheap enough to read before every display capture.
static NSArray<NSNumber *> *onScreenWindowOwnerPids(void) {
	CFArrayRef infoRef = CGWindowListCopyWindowInfo(
		kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
	if (infoRef == NULL) {
		return @[];
	}
	NSArray<NSDictionary *> *info = CFBridgingRelease(infoRef);
	NSMutableSet<NSNumber *> *owners = [NSMutableSet set];
	for (NSDictionary *entry in info) {
		NSNumber *ownerPID = entry[(id)kCGWindowOwnerPID];
		if (ownerPID != nil) {
			[owners addObject:ownerPID];
		}
	}
	return [owners.allObjects sortedArrayUsingSelector:@selector(compare:)];
}

// ScreenCaptureKit completes some requests only while the process's main run loop is serviced. AppKit apps and
// Bun service it; Node's main thread runs libuv and never does, so there every other SCShareableContent request
// and many screenshots never call back. A wait on the main thread therefore runs the main run loop instead of
// blocking in the semaphore. Slices of 10 ms keep the main thread in the run loop nearly all the time, which is
// what the completions need (2 ms slices still lost some).
static const CFTimeInterval SCK_MAIN_RUN_LOOP_SLICE_SECONDS = 0.01;

// `wait` is a dispatch wait (semaphore or group) with a deadline: 0 once the awaited thing happened.
static long waitUntilServicingMainRunLoop(long (^wait)(dispatch_time_t), dispatch_time_t deadline) {
	if (![NSThread isMainThread]) {
		return wait(deadline);
	}
	while (wait(DISPATCH_TIME_NOW) != 0) {
		if (dispatch_time(DISPATCH_TIME_NOW, 0) >= deadline) {
			return wait(DISPATCH_TIME_NOW);
		}
		CFRunLoopRunInMode(kCFRunLoopDefaultMode, SCK_MAIN_RUN_LOOP_SLICE_SECONDS, true);
	}
	return 0;
}

static long waitServicingMainRunLoop(dispatch_semaphore_t semaphore, dispatch_time_t deadline) {
	return waitUntilServicingMainRunLoop(^long(dispatch_time_t until) {
		return dispatch_semaphore_wait(semaphore, until);
	}, deadline);
}

// For a caller whose capture waits on another thread (koffi's async worker): its main thread calls this in a
// loop until the capture settles. Off the main thread it returns at once.
void sck_service_main_run_loop(int32_t milliseconds) {
	if (![NSThread isMainThread] || milliseconds <= 0) {
		return;
	}
	CFRunLoopRunInMode(kCFRunLoopDefaultMode, (CFTimeInterval)milliseconds / 1000.0, true);
}

static dispatch_queue_t filterCacheQueue(void) {
	static dispatch_queue_t queue = nil;
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		queue = dispatch_queue_create(
			"com.macoscua.sckit.filter-cache", DISPATCH_QUEUE_SERIAL);
	});
	return queue;
}

static SCContentFilter *resolveMainDisplayFilter(int *errorOut) {
	__block SCContentFilter *resolved = nil;
	__block int error = SCK_OK;

	dispatch_sync(filterCacheQueue(), ^{
		CGDirectDisplayID mainID = CGMainDisplayID();
		NSArray<NSNumber *> *ownerPids = onScreenWindowOwnerPids();
		if (cachedFilter != nil && cachedFilterDisplayID == mainID &&
			[cachedFilterOwnerPids isEqualToArray:ownerPids]) {
			resolved = cachedFilter;
			return;
		}

		dispatch_semaphore_t shareableDone = dispatch_semaphore_create(0);
		__block SCDisplay *targetDisplay = nil;
		__block NSArray<SCRunningApplication *> *excluded = @[];

		[SCShareableContent
			getShareableContentExcludingDesktopWindows:NO
			onScreenWindowsOnly:NO
			completionHandler:^(SCShareableContent *content, NSError *shareableError) {
				if (shareableError == nil && content != nil) {
					for (SCDisplay *display in content.displays) {
						if (display.displayID == mainID) {
							targetDisplay = display;
							break;
						}
					}
					if (targetDisplay == nil) {
						targetDisplay = content.displays.firstObject;
					}
					excluded = excludedApplications(content);
				}
				dispatch_semaphore_signal(shareableDone);
			}];

		dispatch_time_t shareableDeadline = dispatch_time(
			DISPATCH_TIME_NOW, SCK_TIMEOUT_NANOSECONDS);
		if (waitServicingMainRunLoop(shareableDone, shareableDeadline) != 0) {
			error = SCK_ERR_TIMEOUT;
			return;
		}
		if (targetDisplay == nil) {
			error = SCK_ERR_NO_DISPLAY;
			return;
		}

		cachedFilter = [[SCContentFilter alloc]
			initWithDisplay:targetDisplay
			excludingApplications:excluded
			exceptingWindows:@[]];
		cachedFilterDisplayID = mainID;
		cachedFilterOwnerPids = ownerPids;
		resolved = cachedFilter;
	});

	if (errorOut != NULL) {
		*errorOut = error;
	}
	return resolved;
}

static NSData *encodeCGImageAsPNG(CGImageRef image, int maxPixelSize) {
	if (image == NULL) {
		return nil;
	}
	NSMutableData *data = [NSMutableData data];
	CGImageDestinationRef destination = CGImageDestinationCreateWithData(
		(__bridge CFMutableDataRef)data, kSckPngUTI, 1, NULL);
	if (destination == NULL) {
		return nil;
	}
	NSDictionary *properties = @{
		(__bridge NSString *)kCGImageDestinationImageMaxPixelSize: @(maxPixelSize),
	};
	CGImageDestinationAddImage(destination, image, (__bridge CFDictionaryRef)properties);
	BOOL finalized = CGImageDestinationFinalize(destination);
	CFRelease(destination);
	if (!finalized || data.length == 0) {
		return nil;
	}
	return data;
}

static int captureMainDisplayPng(
	int targetPixelWidth,
	int targetPixelHeight,
	uint8_t **outBytes,
	size_t *outLen,
	int *outWidth,
	int *outHeight);

int sck_capture_main_display_png(
	int targetPixelWidth,
	int targetPixelHeight,
	uint8_t **outBytes,
	size_t *outLen,
	int *outWidth,
	int *outHeight) {
	if (outBytes == NULL || outLen == NULL || outWidth == NULL || outHeight == NULL) {
		return SCK_ERR_INVALID_ARGS;
	}
	if (targetPixelWidth <= 0 || targetPixelHeight <= 0) {
		return SCK_ERR_INVALID_ARGS;
	}
	*outBytes = NULL;
	*outLen = 0;
	*outWidth = 0;
	*outHeight = 0;

	return captureMainDisplayPng(
		targetPixelWidth, targetPixelHeight, outBytes, outLen, outWidth, outHeight);
}

static int captureMainDisplayPng(
	int targetPixelWidth,
	int targetPixelHeight,
	uint8_t **outBytes,
	size_t *outLen,
	int *outWidth,
	int *outHeight) {
	int resolveError = SCK_OK;
	SCContentFilter *filter = resolveMainDisplayFilter(&resolveError);
	if (filter == nil) {
		return resolveError == SCK_OK ? SCK_ERR_NO_SHAREABLE_CONTENT : resolveError;
	}

	int maxPixelSize = targetPixelWidth > targetPixelHeight ? targetPixelWidth : targetPixelHeight;

	SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
	config.width = (size_t)targetPixelWidth;
	config.height = (size_t)targetPixelHeight;
	config.showsCursor = YES;
	config.scalesToFit = YES;
	config.pixelFormat = kCVPixelFormatType_32BGRA;

	__block int resultCode = SCK_ERR_CAPTURE_FAILED;
	__block NSData *encodedData = nil;
	__block int producedWidth = 0;
	__block int producedHeight = 0;
	dispatch_semaphore_t captureDone = dispatch_semaphore_create(0);

	[SCScreenshotManager
		captureImageWithFilter:filter
		configuration:config
		completionHandler:^(CGImageRef image, NSError *captureError) {
			if (captureError != nil || image == NULL) {
				resultCode = SCK_ERR_CAPTURE_FAILED;
				dispatch_semaphore_signal(captureDone);
				return;
			}
			producedWidth = (int)CGImageGetWidth(image);
			producedHeight = (int)CGImageGetHeight(image);
			encodedData = encodeCGImageAsPNG(image, maxPixelSize);
			resultCode = (encodedData != nil) ? SCK_OK : SCK_ERR_ENCODE_FAILED;
			dispatch_semaphore_signal(captureDone);
		}];

	dispatch_time_t captureDeadline = dispatch_time(DISPATCH_TIME_NOW, SCK_TIMEOUT_NANOSECONDS);
	if (waitServicingMainRunLoop(captureDone, captureDeadline) != 0) {
		return SCK_ERR_TIMEOUT;
	}
	if (resultCode != SCK_OK || encodedData == nil) {
		return resultCode;
	}

	size_t encodedLength = encodedData.length;
	uint8_t *encodedBuffer = (uint8_t *)malloc(encodedLength);
	if (encodedBuffer == NULL) {
		return SCK_ERR_ENCODE_FAILED;
	}
	memcpy(encodedBuffer, encodedData.bytes, encodedLength);

	*outBytes = encodedBuffer;
	*outLen = encodedLength;
	*outWidth = producedWidth;
	*outHeight = producedHeight;
	return SCK_OK;
}

@interface SCKWindowIdentity : NSObject
@property(nonatomic) pid_t ownerPID;
@property(nonatomic) NSInteger layer;
@property(nonatomic) CGRect frame;
@end
@implementation SCKWindowIdentity
@end

@interface SCKWindowCapturePlan : NSObject
@property(nonatomic, strong) SCContentFilter *filter;
@property(nonatomic, strong) SCStreamConfiguration *configuration;
@property(nonatomic, strong) SCKWindowIdentity *identity;
@property(nonatomic) int32_t maxWidth;
@property(nonatomic) int32_t maxHeight;
@property(nonatomic) NSTimeInterval createdAt;
@end
@implementation SCKWindowCapturePlan
@end

@interface SCKWindowCaptureResult : NSObject
@property(nonatomic, strong) NSData *data;
@property(nonatomic) BOOL masked;
@end
@implementation SCKWindowCaptureResult
@end

static NSMutableDictionary<NSNumber *, SCKWindowCapturePlan *> *windowPlanCache;
// One capture in flight per window: a second capture of the same window is refused while the first runs,
// but captures of different windows proceed concurrently. The worker releases the gate when it returns, every wait
// of which is bounded, and not when ScreenCaptureKit calls back: a request it never answers must not refuse every
// later capture of that window for the life of the process.
static os_unfair_lock activeWindowCapturesLock = OS_UNFAIR_LOCK_INIT;
static NSMutableSet<NSNumber *> *activeWindowCaptures = nil;

static bool acquireWindowCaptureGate(uint32_t windowID) {
	os_unfair_lock_lock(&activeWindowCapturesLock);
	if (activeWindowCaptures == nil) {
		activeWindowCaptures = [NSMutableSet set];
	}
	NSNumber *key = @(windowID);
	bool acquired = ![activeWindowCaptures containsObject:key];
	if (acquired) {
		[activeWindowCaptures addObject:key];
	}
	os_unfair_lock_unlock(&activeWindowCapturesLock);
	return acquired;
}

static void releaseWindowCaptureGate(uint32_t windowID) {
	os_unfair_lock_lock(&activeWindowCapturesLock);
	[activeWindowCaptures removeObject:@(windowID)];
	os_unfair_lock_unlock(&activeWindowCapturesLock);
}

static dispatch_queue_t windowCacheQueue(void) {
	static dispatch_queue_t queue = nil;
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		queue = dispatch_queue_create("com.macoscua.sckit.window-cache", DISPATCH_QUEUE_SERIAL);
		windowPlanCache = [NSMutableDictionary dictionary];
	});
	return queue;
}

static dispatch_queue_t windowWorkerQueue(void) {
	static dispatch_queue_t queue = nil;
	static dispatch_once_t once;
	dispatch_once(&once, ^{
		queue = dispatch_queue_create("com.macoscua.sckit.window-capture", DISPATCH_QUEUE_CONCURRENT);
	});
	return queue;
}

static BOOL identitiesEqual(SCKWindowIdentity *left, SCKWindowIdentity *right) {
	return left != nil && right != nil && left.ownerPID == right.ownerPID &&
		left.layer == right.layer && CGRectEqualToRect(left.frame, right.frame);
}

static SCKWindowIdentity *currentWindowIdentity(uint32_t windowID) {
	CFArrayRef infoRef = CGWindowListCopyWindowInfo(
		kCGWindowListOptionIncludingWindow, (CGWindowID)windowID);
	if (infoRef == NULL) {
		return nil;
	}
	NSArray<NSDictionary *> *info = CFBridgingRelease(infoRef);
	for (NSDictionary *entry in info) {
		NSNumber *listedID = entry[(id)kCGWindowNumber];
		NSNumber *ownerPID = entry[(id)kCGWindowOwnerPID];
		NSNumber *layer = entry[(id)kCGWindowLayer];
		NSDictionary *bounds = entry[(id)kCGWindowBounds];
		CGRect frame = CGRectZero;
		if (listedID.unsignedIntValue != windowID || ownerPID == nil || layer == nil ||
			bounds == nil || !CGRectMakeWithDictionaryRepresentation(
				(__bridge CFDictionaryRef)bounds, &frame) || !isfinite(frame.origin.x) ||
			!isfinite(frame.origin.y) || !isfinite(frame.size.width) ||
			!isfinite(frame.size.height) || frame.size.width <= 0 || frame.size.height <= 0) {
			continue;
		}
		SCKWindowIdentity *identity = [[SCKWindowIdentity alloc] init];
		identity.ownerPID = ownerPID.intValue;
		identity.layer = layer.integerValue;
		identity.frame = frame;
		return identity;
	}
	return nil;
}

static void evictWindowPlan(uint32_t windowID) {
	dispatch_sync(windowCacheQueue(), ^{
		[windowPlanCache removeObjectForKey:@(windowID)];
	});
}

static SCKWindowCapturePlan *cachedWindowPlan(
	uint32_t windowID,
	int32_t maxWidth,
	int32_t maxHeight,
	SCKWindowIdentity *identity) {
	__block SCKWindowCapturePlan *plan = nil;
	NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
	dispatch_sync(windowCacheQueue(), ^{
		NSArray<NSNumber *> *keys = windowPlanCache.allKeys;
		for (NSNumber *key in keys) {
			if (now - windowPlanCache[key].createdAt >= SCK_WINDOW_CACHE_TTL_SECONDS) {
				[windowPlanCache removeObjectForKey:key];
			}
		}
		SCKWindowCapturePlan *candidate = windowPlanCache[@(windowID)];
		if (candidate != nil && candidate.maxWidth == maxWidth &&
			candidate.maxHeight == maxHeight && identitiesEqual(candidate.identity, identity)) {
			plan = candidate;
		} else if (candidate != nil) {
			[windowPlanCache removeObjectForKey:@(windowID)];
		}
	});
	return plan;
}

static void storeWindowPlan(uint32_t windowID, SCKWindowCapturePlan *plan) {
	dispatch_sync(windowCacheQueue(), ^{
		if (windowPlanCache.count >= SCK_WINDOW_CACHE_CAPACITY &&
			windowPlanCache[@(windowID)] == nil) {
			NSNumber *oldestKey = nil;
			NSTimeInterval oldestTime = DBL_MAX;
			for (NSNumber *key in windowPlanCache) {
				NSTimeInterval createdAt = windowPlanCache[key].createdAt;
				if (createdAt < oldestTime) {
					oldestTime = createdAt;
					oldestKey = key;
				}
			}
			if (oldestKey != nil) {
				[windowPlanCache removeObjectForKey:oldestKey];
			}
		}
		windowPlanCache[@(windowID)] = plan;
	});
}

static dispatch_time_t remainingDeadline(NSTimeInterval startedAt) {
	NSTimeInterval remaining = SCK_WINDOW_TIMEOUT_SECONDS -
		([NSDate timeIntervalSinceReferenceDate] - startedAt);
	if (remaining <= 0) {
		return DISPATCH_TIME_NOW;
	}
	return dispatch_time(DISPATCH_TIME_NOW, (int64_t)(remaining * NSEC_PER_SEC));
}

static SCKWindowCapturePlan *buildWindowPlan(
	uint32_t windowID,
	int32_t maxWidth,
	int32_t maxHeight,
	SCKWindowIdentity *expectedIdentity,
	NSTimeInterval startedAt,
	BOOL *maskedOut) {
	__block SCShareableContent *shareableContent = nil;
	dispatch_semaphore_t done = dispatch_semaphore_create(0);
	[SCShareableContent
		getShareableContentExcludingDesktopWindows:NO
		onScreenWindowsOnly:NO
		completionHandler:^(SCShareableContent *content, NSError *error) {
			if (error == nil) {
				shareableContent = content;
			}
			dispatch_semaphore_signal(done);
		}];
	if (dispatch_semaphore_wait(done, remainingDeadline(startedAt)) != 0 ||
		shareableContent == nil) {
		return nil;
	}

	SCWindow *targetWindow = nil;
	for (SCWindow *window in shareableContent.windows) {
		if (window.windowID == windowID) {
			targetWindow = window;
			break;
		}
	}
	if (targetWindow == nil || targetWindow.owningApplication == nil) {
		return nil;
	}
	// A window capture holds only its own window, so a masked app's window is masked by not capturing it at all.
	if (isMaskedApplication(targetWindow.owningApplication)) {
		*maskedOut = YES;
		return nil;
	}
	SCKWindowIdentity *shareableIdentity = [[SCKWindowIdentity alloc] init];
	shareableIdentity.ownerPID = targetWindow.owningApplication.processID;
	shareableIdentity.layer = targetWindow.windowLayer;
	shareableIdentity.frame = targetWindow.frame;
	if (!identitiesEqual(expectedIdentity, shareableIdentity)) {
		return nil;
	}

	SCContentFilter *filter = [[SCContentFilter alloc]
		initWithDesktopIndependentWindow:targetWindow];
	CGRect contentRect = filter.contentRect;
	if (!isfinite(contentRect.size.width) || !isfinite(contentRect.size.height) ||
		contentRect.size.width <= 0 || contentRect.size.height <= 0) {
		contentRect = targetWindow.frame;
	}
	double nativeWidth = round(contentRect.size.width * filter.pointPixelScale);
	double nativeHeight = round(contentRect.size.height * filter.pointPixelScale);
	if (!isfinite(nativeWidth) || !isfinite(nativeHeight) || nativeWidth < 1 ||
		nativeHeight < 1) {
		return nil;
	}
	double scale = fmin(1.0, fmin((double)maxWidth / nativeWidth,
		(double)maxHeight / nativeHeight));
	size_t outputWidth = (size_t)fmax(1.0, round(nativeWidth * scale));
	size_t outputHeight = (size_t)fmax(1.0, round(nativeHeight * scale));

	SCStreamConfiguration *configuration = [[SCStreamConfiguration alloc] init];
	configuration.width = outputWidth;
	configuration.height = outputHeight;
	configuration.showsCursor = NO;
	configuration.scalesToFit = YES;
	configuration.pixelFormat = kCVPixelFormatType_32BGRA;

	SCKWindowCapturePlan *plan = [[SCKWindowCapturePlan alloc] init];
	plan.filter = filter;
	plan.configuration = configuration;
	plan.identity = expectedIdentity;
	plan.maxWidth = maxWidth;
	plan.maxHeight = maxHeight;
	plan.createdAt = [NSDate timeIntervalSinceReferenceDate];
	return plan;
}

static NSData *encodeWindowImage(CGImageRef image, int32_t format, int32_t quality) {
	if (image == NULL) {
		return nil;
	}
	NSMutableData *data = [NSMutableData data];
	CFStringRef type = format == SCK_WINDOW_FORMAT_JPEG ? kSckJpegUTI : kSckPngUTI;
	CGImageDestinationRef destination = CGImageDestinationCreateWithData(
		(__bridge CFMutableDataRef)data, type, 1, NULL);
	if (destination == NULL) {
		return nil;
	}
	NSDictionary *properties = format == SCK_WINDOW_FORMAT_JPEG
		? @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality:
			  @((double)quality / 100.0)}
		: @{};
	CGImageDestinationAddImage(destination, image, (__bridge CFDictionaryRef)properties);
	BOOL finalized = CGImageDestinationFinalize(destination);
	CFRelease(destination);
	return finalized && data.length > 0 ? data : nil;
}

static NSData *captureWindowData(
	uint32_t windowID,
	int32_t maxWidth,
	int32_t maxHeight,
	int32_t format,
	int32_t quality,
	NSTimeInterval startedAt,
	BOOL *maskedOut) {
	SCKWindowIdentity *identity = currentWindowIdentity(windowID);
	if (identity == nil) {
		return nil;
	}
	SCKWindowCapturePlan *plan = cachedWindowPlan(
		windowID, maxWidth, maxHeight, identity);
	if (plan == nil) {
		plan = buildWindowPlan(
			windowID, maxWidth, maxHeight, identity, startedAt, maskedOut);
		if (plan == nil) {
			evictWindowPlan(windowID);
			return nil;
		}
		storeWindowPlan(windowID, plan);
	}

	__block NSData *encoded = nil;
	__block BOOL captureSucceeded = NO;
	dispatch_semaphore_t done = dispatch_semaphore_create(0);
	[SCScreenshotManager
		captureImageWithFilter:plan.filter
		configuration:plan.configuration
		completionHandler:^(CGImageRef image, NSError *error) {
			if (error == nil && image != NULL) {
				encoded = encodeWindowImage(image, format, quality);
				captureSucceeded = encoded != nil;
			}
			dispatch_semaphore_signal(done);
		}];
	if (dispatch_semaphore_wait(done, remainingDeadline(startedAt)) != 0 ||
		!captureSucceeded) {
		evictWindowPlan(windowID);
		return nil;
	}
	SCKWindowIdentity *identityAfterCapture = currentWindowIdentity(windowID);
	if (!identitiesEqual(identity, identityAfterCapture)) {
		evictWindowPlan(windowID);
		return nil;
	}
	return encoded;
}

static uint8_t *captureWindow(
	uint32_t windowId,
	int32_t maxWidth,
	int32_t maxHeight,
	int32_t format,
	int32_t quality,
	int32_t *outLen);

uint8_t *sckit_capture_window(
	uint32_t windowId,
	int32_t maxWidth,
	int32_t maxHeight,
	int32_t format,
	int32_t quality,
	int32_t *outLen) {
	if (outLen == NULL) {
		return NULL;
	}
	*outLen = 0;
	if (windowId == 0 || maxWidth <= 0 || maxHeight <= 0 ||
		(format != SCK_WINDOW_FORMAT_PNG && format != SCK_WINDOW_FORMAT_JPEG) ||
		quality < 1 || quality > 100) {
		return NULL;
	}
	return captureWindow(windowId, maxWidth, maxHeight, format, quality, outLen);
}

static uint8_t *captureWindow(
	uint32_t windowId,
	int32_t maxWidth,
	int32_t maxHeight,
	int32_t format,
	int32_t quality,
	int32_t *outLen) {
	if (!acquireWindowCaptureGate(windowId)) {
		return NULL;
	}

	NSTimeInterval startedAt = [NSDate timeIntervalSinceReferenceDate];
	SCKWindowCaptureResult *result = [[SCKWindowCaptureResult alloc] init];
	dispatch_semaphore_t done = dispatch_semaphore_create(0);
	dispatch_async(windowWorkerQueue(), ^{
		@autoreleasepool {
			BOOL masked = NO;
			result.data = captureWindowData(
				windowId, maxWidth, maxHeight, format, quality, startedAt, &masked);
			result.masked = masked;
			releaseWindowCaptureGate(windowId);
			dispatch_semaphore_signal(done);
		}
	});

	if (waitServicingMainRunLoop(done, dispatch_time(remainingDeadline(startedAt), SCK_WINDOW_GATE_GRACE_NANOSECONDS)) != 0) {
		return NULL;
	}
	if (result.masked) {
		*outLen = SCK_ERR_MASKED;
		return NULL;
	}
	NSData *data = result.data;
	if (data.length == 0 || data.length > INT32_MAX) {
		return NULL;
	}
	uint8_t *buffer = malloc(data.length);
	if (buffer == NULL) {
		return NULL;
	}
	memcpy(buffer, data.bytes, data.length);
	*outLen = (int32_t)data.length;
	return buffer;
}

void sck_free(uint8_t *bytes) {
	if (bytes != NULL) {
		free(bytes);
	}
}

// Listens to one process's audio output through a CoreAudio process tap for
// durationMs (50..10000) and reports its level: RMS and peak of the float
// samples, and how many samples were heard. Nothing is kept. The tap is
// private and unmuted, so the process keeps playing to its device as before.
// Needs the Audio Capture permission; a refusal returns SCK_ERR_CAPTURE_FAILED.
int32_t sck_measure_process_audio(
	int32_t pid,
	int32_t durationMs,
	double *outRms,
	double *outPeak,
	int64_t *outSamples) {
	if (pid <= 0 || durationMs < 50 || durationMs > 10000 || outRms == NULL ||
		outPeak == NULL || outSamples == NULL) {
		return SCK_ERR_INVALID_ARGS;
	}
	*outRms = 0;
	*outPeak = 0;
	*outSamples = 0;
	@autoreleasepool {
		AudioObjectPropertyAddress translate = {
			kAudioHardwarePropertyTranslatePIDToProcessObject,
			kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain};
		AudioObjectID process = kAudioObjectUnknown;
		UInt32 size = sizeof(process);
		pid_t qualifier = pid;
		if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &translate,
				sizeof(qualifier), &qualifier, &size, &process) != noErr ||
			process == kAudioObjectUnknown) {
			return SCK_ERR_NO_SHAREABLE_CONTENT;
		}
		CATapDescription *description =
			[[CATapDescription alloc] initStereoMixdownOfProcesses:@[ @(process) ]];
		description.privateTap = YES;
		description.muteBehavior = CATapUnmuted;
		AudioObjectID tap = kAudioObjectUnknown;
		if (AudioHardwareCreateProcessTap(description, &tap) != noErr) {
			return SCK_ERR_CAPTURE_FAILED;
		}
		NSDictionary *aggregate = @{
			@kAudioAggregateDeviceUIDKey : NSUUID.UUID.UUIDString,
			@kAudioAggregateDeviceNameKey : @"opencua surface listener",
			@kAudioAggregateDeviceIsPrivateKey : @YES,
			@kAudioAggregateDeviceTapAutoStartKey : @YES,
			@kAudioAggregateDeviceTapListKey : @[ @{@kAudioSubTapUIDKey : description.UUID.UUIDString} ],
		};
		AudioObjectID device = kAudioObjectUnknown;
		if (AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggregate, &device) != noErr) {
			AudioHardwareDestroyProcessTap(tap);
			return SCK_ERR_CAPTURE_FAILED;
		}
		__block double squares = 0;
		__block double peak = 0;
		__block int64_t samples = 0;
		os_unfair_lock *lock = malloc(sizeof(os_unfair_lock));
		*lock = OS_UNFAIR_LOCK_INIT;
		dispatch_queue_t queue = dispatch_queue_create("com.macoscua.sckit.tap", DISPATCH_QUEUE_SERIAL);
		AudioDeviceIOProcID proc = NULL;
		OSStatus created = AudioDeviceCreateIOProcIDWithBlock(&proc, device, queue,
			^(const AudioTimeStamp *now, const AudioBufferList *input, const AudioTimeStamp *inputTime,
				AudioBufferList *output, const AudioTimeStamp *outputTime) {
				double localSquares = 0;
				double localPeak = 0;
				int64_t count = 0;
				for (UInt32 index = 0; input != NULL && index < input->mNumberBuffers; index += 1) {
					const float *data = input->mBuffers[index].mData;
					size_t length = input->mBuffers[index].mDataByteSize / sizeof(float);
					for (size_t sample = 0; data != NULL && sample < length; sample += 1) {
						double value = data[sample];
						if (!isfinite(value)) continue;
						localSquares += value * value;
						localPeak = fmax(localPeak, fabs(value));
						count += 1;
					}
				}
				os_unfair_lock_lock(lock);
				squares += localSquares;
				peak = fmax(peak, localPeak);
				samples += count;
				os_unfair_lock_unlock(lock);
			});
		int32_t result = SCK_OK;
		if (created != noErr || AudioDeviceStart(device, proc) != noErr) {
			result = SCK_ERR_CAPTURE_FAILED;
		} else {
			usleep((useconds_t)durationMs * 1000);
			AudioDeviceStop(device, proc);
		}
		if (proc != NULL) AudioDeviceDestroyIOProcID(device, proc);
		dispatch_sync(queue, ^{
		});
		AudioHardwareDestroyAggregateDevice(device);
		AudioHardwareDestroyProcessTap(tap);
		os_unfair_lock_lock(lock);
		*outRms = samples > 0 ? sqrt(squares / (double)samples) : 0;
		*outPeak = peak;
		*outSamples = samples;
		os_unfair_lock_unlock(lock);
		free(lock);
		return result;
	}
}

// ---- Window recording -------------------------------------------------------------------------------------------
//
// One window, wherever it is (behind other windows, on another Space), recorded the way a meeting app shares a
// window: a desktop-independent window filter, so nothing is raised, activated or moved. SCRecordingOutput writes the
// .mov (H.264). With audio, the stream's audio goes into the same file; it is also counted here, so the caller can
// say whether any was heard. Recordings live until sck_record_window_stop takes them; one that ended on its own
// (max_seconds, the window closed) keeps its result until then. Nothing here stops a recording at process exit: the
// TypeScript recorder (window-recording.ts) stops every recording it started on exit, which finalizes the files.

static const NSTimeInterval SCK_RECORD_FINALIZE_TIMEOUT_SECONDS = 10.0;
// A recording that never received a frame has nothing to finalize and may never report finishing.
static const NSTimeInterval SCK_RECORD_UNSTARTED_TIMEOUT_SECONDS = 2.0;
static const double SCK_RECORD_MAX_LONG_SIDE = 1920.0;
// AVFileTypeQuickTimeMovie and AVVideoCodecTypeH264, spelled out so the library need not link AVFoundation.
static NSString *const kSckRecordFileType = @"com.apple.quicktime-movie";
static NSString *const kSckRecordVideoCodec = @"avc1";

@interface SCKWindowRecording : NSObject <SCStreamDelegate, SCStreamOutput, SCRecordingOutputDelegate>
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, strong) SCRecordingOutput *output;
// Entered once at start, left once when the file is finished or the recording failed.
@property(nonatomic, strong) dispatch_group_t finished;
@property(nonatomic, strong) dispatch_queue_t audioQueue;
@property(nonatomic) NSTimeInterval startedAt;
// Written under @synchronized(self).
@property(nonatomic) BOOL stopRequested;
@property(nonatomic) BOOL finishSignaled;
@property(nonatomic) BOOL failed;
@property(nonatomic) BOOL recordingStarted;
@property(nonatomic) BOOL streamEnded;
@property(nonatomic) NSTimeInterval endedAt;
// Written on audioQueue only.
@property(nonatomic) int64_t audioBuffers;
@property(nonatomic) double audioPeak;
@end

@implementation SCKWindowRecording

- (void)signalFinished:(BOOL)failed {
	@synchronized(self) {
		if (self.finishSignaled) {
			return;
		}
		self.finishSignaled = YES;
		self.failed = failed;
		if (self.endedAt == 0) {
			self.endedAt = [NSDate timeIntervalSinceReferenceDate];
		}
	}
	dispatch_group_leave(self.finished);
}

- (void)recordingOutputDidStartRecording:(SCRecordingOutput *)recordingOutput {
	@synchronized(self) {
		self.recordingStarted = YES;
	}
}

- (void)recordingOutput:(SCRecordingOutput *)recordingOutput didFailWithError:(NSError *)error {
	[self signalFinished:YES];
}

- (void)recordingOutputDidFinishRecording:(SCRecordingOutput *)recordingOutput {
	[self signalFinished:NO];
}

// The window closed or capture was revoked: the recording output finishes the file on its own.
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
	@synchronized(self) {
		self.streamEnded = YES;
		if (self.endedAt == 0) {
			self.endedAt = [NSDate timeIntervalSinceReferenceDate];
		}
	}
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
	if (type != SCStreamOutputTypeAudio || !CMSampleBufferIsValid(sampleBuffer)) {
		return;
	}
	size_t listSize = 0;
	if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
			sampleBuffer, &listSize, NULL, 0, NULL, NULL, 0, NULL) != noErr || listSize == 0) {
		return;
	}
	AudioBufferList *list = malloc(listSize);
	CMBlockBufferRef block = NULL;
	if (list != NULL && CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sampleBuffer, NULL, list, listSize,
			NULL, NULL, kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &block) == noErr) {
		double peak = self.audioPeak;
		// ScreenCaptureKit delivers 32-bit float PCM.
		for (UInt32 index = 0; index < list->mNumberBuffers; index += 1) {
			const float *samples = list->mBuffers[index].mData;
			size_t count = list->mBuffers[index].mDataByteSize / sizeof(float);
			for (size_t sample = 0; samples != NULL && sample < count; sample += 1) {
				if (isfinite(samples[sample])) {
					peak = fmax(peak, fabs((double)samples[sample]));
				}
			}
		}
		self.audioPeak = peak;
		self.audioBuffers += 1;
	}
	if (block != NULL) {
		CFRelease(block);
	}
	free(list);
}

@end

static os_unfair_lock recordingsLock = OS_UNFAIR_LOCK_INIT;
static NSMutableDictionary<NSNumber *, SCKWindowRecording *> *recordings = nil;
static int64_t nextRecordingHandle = 1;

static int64_t registerRecording(SCKWindowRecording *recording) {
	os_unfair_lock_lock(&recordingsLock);
	if (recordings == nil) {
		recordings = [NSMutableDictionary dictionary];
	}
	int64_t handle = nextRecordingHandle;
	nextRecordingHandle += 1;
	recordings[@(handle)] = recording;
	os_unfair_lock_unlock(&recordingsLock);
	return handle;
}

static SCKWindowRecording *lookUpRecording(int64_t handle, BOOL take) {
	os_unfair_lock_lock(&recordingsLock);
	SCKWindowRecording *recording = recordings[@(handle)];
	if (take) {
		[recordings removeObjectForKey:@(handle)];
	}
	os_unfair_lock_unlock(&recordingsLock);
	return recording;
}

// Ends the capture once; the recording output then finishes the file and reports it.
static void requestRecordingStop(SCKWindowRecording *recording) {
	@synchronized(recording) {
		if (recording.stopRequested) {
			return;
		}
		recording.stopRequested = YES;
		if (recording.endedAt == 0) {
			recording.endedAt = [NSDate timeIntervalSinceReferenceDate];
		}
	}
	NSError *error = nil;
	[recording.stream removeRecordingOutput:recording.output error:&error];
	[recording.stream stopCaptureWithCompletionHandler:^(NSError *stopError) {
	}];
}

// Starts recording window `windowId` into the new file `path` (absolute, must not exist) at up to `fps` frames per
// second, sized to the window's pixels with the long side capped at 1920. withAudio adds the stream's audio
// (ScreenCaptureKit's, this process excluded). The recording stops on its own after maxSeconds (1..3600). A masked
// app's window is refused with SCK_ERR_MASKED, like a capture. On success *outHandle names the recording for
// sck_record_window_stop, and *outWidth/*outHeight are the video's size.
int32_t sck_record_window_start(
	uint32_t windowId,
	const char *path,
	int32_t withAudio,
	int32_t maxSeconds,
	int32_t fps,
	int64_t *outHandle,
	int32_t *outWidth,
	int32_t *outHeight) {
	if (outHandle == NULL || outWidth == NULL || outHeight == NULL || path == NULL || windowId == 0 ||
		maxSeconds < 1 || maxSeconds > 3600 || fps < 1 || fps > 60) {
		return SCK_ERR_INVALID_ARGS;
	}
	*outHandle = 0;
	*outWidth = 0;
	*outHeight = 0;
	@autoreleasepool {
		NSString *filePath = [NSString stringWithUTF8String:path];
		if (filePath.length == 0 || !filePath.isAbsolutePath ||
			[NSFileManager.defaultManager fileExistsAtPath:filePath]) {
			return SCK_ERR_INVALID_ARGS;
		}

		__block SCShareableContent *shareableContent = nil;
		dispatch_semaphore_t listed = dispatch_semaphore_create(0);
		[SCShareableContent
			getShareableContentExcludingDesktopWindows:NO
			onScreenWindowsOnly:NO
			completionHandler:^(SCShareableContent *content, NSError *error) {
				if (error == nil) {
					shareableContent = content;
				}
				dispatch_semaphore_signal(listed);
			}];
		if (waitServicingMainRunLoop(listed, dispatch_time(DISPATCH_TIME_NOW, SCK_TIMEOUT_NANOSECONDS)) != 0) {
			return SCK_ERR_TIMEOUT;
		}
		if (shareableContent == nil) {
			return SCK_ERR_NO_SHAREABLE_CONTENT;
		}
		SCWindow *targetWindow = nil;
		for (SCWindow *window in shareableContent.windows) {
			if (window.windowID == windowId) {
				targetWindow = window;
				break;
			}
		}
		if (targetWindow == nil || targetWindow.owningApplication == nil) {
			return SCK_ERR_NO_WINDOW;
		}
		if (isMaskedApplication(targetWindow.owningApplication)) {
			return SCK_ERR_MASKED;
		}

		SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:targetWindow];
		CGRect contentRect = filter.contentRect;
		if (!isfinite(contentRect.size.width) || !isfinite(contentRect.size.height) ||
			contentRect.size.width <= 0 || contentRect.size.height <= 0) {
			contentRect = targetWindow.frame;
		}
		double nativeWidth = round(contentRect.size.width * filter.pointPixelScale);
		double nativeHeight = round(contentRect.size.height * filter.pointPixelScale);
		if (!isfinite(nativeWidth) || !isfinite(nativeHeight) || nativeWidth < 1 || nativeHeight < 1) {
			return SCK_ERR_NO_WINDOW;
		}
		double scale = fmin(1.0, SCK_RECORD_MAX_LONG_SIDE / fmax(nativeWidth, nativeHeight));
		// H.264 wants even dimensions.
		size_t videoWidth = (size_t)fmax(2.0, floor(nativeWidth * scale / 2.0) * 2.0);
		size_t videoHeight = (size_t)fmax(2.0, floor(nativeHeight * scale / 2.0) * 2.0);

		SCStreamConfiguration *configuration = [[SCStreamConfiguration alloc] init];
		configuration.width = videoWidth;
		configuration.height = videoHeight;
		configuration.scalesToFit = YES;
		configuration.showsCursor = NO;
		configuration.minimumFrameInterval = CMTimeMake(1, fps);
		configuration.capturesAudio = withAudio != 0;
		configuration.excludesCurrentProcessAudio = YES;
		configuration.sampleRate = 48000;
		configuration.channelCount = 2;

		SCKWindowRecording *recording = [[SCKWindowRecording alloc] init];
		recording.finished = dispatch_group_create();
		dispatch_group_enter(recording.finished);
		recording.audioQueue = dispatch_queue_create("com.macoscua.sckit.record-audio", DISPATCH_QUEUE_SERIAL);
		SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:configuration delegate:recording];
		NSError *error = nil;
		if (withAudio != 0 &&
			![stream addStreamOutput:recording type:SCStreamOutputTypeAudio sampleHandlerQueue:recording.audioQueue
				error:&error]) {
			return SCK_ERR_CAPTURE_FAILED;
		}
		SCRecordingOutputConfiguration *outputConfiguration = [[SCRecordingOutputConfiguration alloc] init];
		outputConfiguration.outputURL = [NSURL fileURLWithPath:filePath];
		outputConfiguration.outputFileType = kSckRecordFileType;
		outputConfiguration.videoCodecType = kSckRecordVideoCodec;
		SCRecordingOutput *output = [[SCRecordingOutput alloc] initWithConfiguration:outputConfiguration
			delegate:recording];
		if (![stream addRecordingOutput:output error:&error]) {
			return SCK_ERR_CAPTURE_FAILED;
		}
		recording.stream = stream;
		recording.output = output;

		__block NSError *startError = nil;
		dispatch_semaphore_t started = dispatch_semaphore_create(0);
		[stream startCaptureWithCompletionHandler:^(NSError *captureError) {
			startError = captureError;
			dispatch_semaphore_signal(started);
		}];
		if (waitServicingMainRunLoop(started, dispatch_time(DISPATCH_TIME_NOW, SCK_TIMEOUT_NANOSECONDS)) != 0) {
			// A start that answers late must not leave a capture running that nothing can stop.
			requestRecordingStop(recording);
			return SCK_ERR_TIMEOUT;
		}
		if (startError != nil) {
			return SCK_ERR_CAPTURE_FAILED;
		}
		recording.startedAt = [NSDate timeIntervalSinceReferenceDate];
		int64_t handle = registerRecording(recording);
		dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)maxSeconds * NSEC_PER_SEC),
			dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
				requestRecordingStop(recording);
			});
		*outHandle = handle;
		*outWidth = (int32_t)videoWidth;
		*outHeight = (int32_t)videoHeight;
		return SCK_OK;
	}
}

// Stops recording `handle` (if it has not stopped on its own) and waits, bounded, until its file is finished. Then
// the handle is gone: a second stop answers SCK_ERR_NO_RECORDING. *outSeconds is the recorded duration;
// *outAudioBuffers and *outAudioPeak say how much audio arrived and how loud it peaked (0..1). SCK_ERR_TIMEOUT means
// the file was not reported finished in time; SCK_ERR_CAPTURE_FAILED that the recording failed.
int32_t sck_record_window_stop(int64_t handle, double *outSeconds, int64_t *outAudioBuffers, double *outAudioPeak) {
	if (outSeconds == NULL || outAudioBuffers == NULL || outAudioPeak == NULL) {
		return SCK_ERR_INVALID_ARGS;
	}
	*outSeconds = 0;
	*outAudioBuffers = 0;
	*outAudioPeak = 0;
	@autoreleasepool {
		SCKWindowRecording *recording = lookUpRecording(handle, YES);
		if (recording == nil) {
			return SCK_ERR_NO_RECORDING;
		}
		requestRecordingStop(recording);
		BOOL recordingStarted = NO;
		@synchronized(recording) {
			recordingStarted = recording.recordingStarted;
		}
		NSTimeInterval timeout =
			recordingStarted ? SCK_RECORD_FINALIZE_TIMEOUT_SECONDS : SCK_RECORD_UNSTARTED_TIMEOUT_SECONDS;
		dispatch_group_t finished = recording.finished;
		long waited = waitUntilServicingMainRunLoop(^long(dispatch_time_t until) {
			return dispatch_group_wait(finished, until);
		}, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeout * NSEC_PER_SEC)));
		__block int64_t audioBuffers = 0;
		__block double audioPeak = 0;
		dispatch_sync(recording.audioQueue, ^{
			audioBuffers = recording.audioBuffers;
			audioPeak = recording.audioPeak;
		});
		CMTime duration = recording.output.recordedDuration;
		*outSeconds = CMTIME_IS_NUMERIC(duration) ? CMTimeGetSeconds(duration) : 0;
		*outAudioBuffers = audioBuffers;
		*outAudioPeak = audioPeak;
		BOOL failed = NO;
		@synchronized(recording) {
			failed = recording.failed;
		}
		if (waited != 0) {
			return SCK_ERR_TIMEOUT;
		}
		return failed ? SCK_ERR_CAPTURE_FAILED : SCK_OK;
	}
}

// Where recording `handle` is: SCK_RECORD_STATE_RECORDING, _FINISHED (stopped on its own or ended with its window)
// or _FAILED, with *outElapsedSeconds since it started (up to when it ended); SCK_ERR_NO_RECORDING for an unknown
// or already stopped handle.
int32_t sck_record_window_status(int64_t handle, double *outElapsedSeconds) {
	if (outElapsedSeconds == NULL) {
		return SCK_ERR_INVALID_ARGS;
	}
	*outElapsedSeconds = 0;
	SCKWindowRecording *recording = lookUpRecording(handle, NO);
	if (recording == nil) {
		return SCK_ERR_NO_RECORDING;
	}
	@synchronized(recording) {
		NSTimeInterval end = recording.endedAt != 0 ? recording.endedAt : [NSDate timeIntervalSinceReferenceDate];
		*outElapsedSeconds = fmax(0, end - recording.startedAt);
		if (recording.failed) {
			return SCK_RECORD_STATE_FAILED;
		}
		return recording.finishSignaled || recording.streamEnded || recording.stopRequested
			? SCK_RECORD_STATE_FINISHED
			: SCK_RECORD_STATE_RECORDING;
	}
}

void sck_invalidate_cache(void) {
	dispatch_sync(filterCacheQueue(), ^{
		cachedFilter = nil;
		cachedFilterDisplayID = 0;
		cachedFilterOwnerPids = nil;
	});
	dispatch_sync(windowCacheQueue(), ^{
		[windowPlanCache removeAllObjects];
	});
}
