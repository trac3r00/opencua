#import <Cocoa/Cocoa.h>

// Exercise the pure marker stacking and frame following decisions without
// opening any window or touching the window server.
#define main CursorOverlayMain
#include "../cursor-overlay.m"
#undef main

// The overlay is process 99: its frame is window 50, its cursor window 51.
// Process 98 is another session's overlay. Process 21 is the Save panel
// service of app 20 and draws for it.
static const pid_t kOverlay = 99;
static const pid_t kOtherOverlay = 98;
static const CGWindowID kFrame = 50;

static NSDictionary *entry(int pid, int layer, unsigned int number,
                           CGRect bounds) {
  return @{
    (__bridge NSString *)kCGWindowOwnerName :
            pid == kOverlay || pid == kOtherOverlay ? @"cursor-overlay"
                                                    : @"App",
    (__bridge NSString *)kCGWindowOwnerPID : @(pid),
    (__bridge NSString *)kCGWindowLayer : @(layer),
    (__bridge NSString *)kCGWindowNumber : @(number),
    (__bridge NSString *)kCGWindowBounds :
        CFBridgingRelease(CGRectCreateDictionaryRepresentation(bounds)),
  };
}

static BOOL service_of_app(pid_t owner, pid_t app) {
  return owner == 21 && app == 20;
}

static void follow(const char *name, NSArray *windows, CGWindowID followed) {
  FrameFollow at =
      frame_follow(windows, followed, kFrame, @"cursor-overlay",
                   service_of_app);
  printf("%s=%s %.0f,%.0f,%.0f,%.0f above %u level %d %s\n", name,
         at.onScreen ? "shown" : "hidden", at.bounds.origin.x,
         at.bounds.origin.y, at.bounds.size.width, at.bounds.size.height,
         at.above, at.level, at.inPlace ? "placed" : "reorder");
}

int main(void) {
  @autoreleasepool {
    CGRect main = CGRectMake(100, 100, 800, 600);
    CGRect dialog = CGRectMake(300, 200, 300, 150);
    CGRect side = CGRectMake(1000, 100, 400, 400);
    // Front to back: the user's window, the target's status-level panel, then
    // the target's dialog, main window and a window off to the side.
    NSArray *stack = @[
      entry(10, 0, 5, main), entry(20, 25, 6, main), entry(20, 0, 7, dialog),
      entry(20, 0, 8, main), entry(20, 0, 11, side)
    ];
    NSArray *malformed = @[
      @{(__bridge NSString *)kCGWindowOwnerPID : @(20)},
      @{
        (__bridge NSString *)kCGWindowOwnerPID : @"20",
        (__bridge NSString *)kCGWindowLayer : @(0),
        (__bridge NSString *)kCGWindowNumber : @(3),
      },
      entry(20, 0, 0, main), entry(20, 0, 9, main)
    ];
    NSRect cursorInDialog = NSMakeRect(400, 250, 20, 20);
    NSRect cursorInMainOnly = NSMakeRect(150, 650, 20, 20);
    NSRect cursorInSide = NSMakeRect(1100, 200, 20, 20);
    NSRect cursorNowhere = NSMakeRect(2000, 2000, 20, 20);
    NSRect closedDialogFrame = NSMakeRect(320, 220, 300, 150);
    printf("cursor-dialog=%u\n",
           marker_target_window(stack, 20, cursorInDialog, NO, 0));
    printf("cursor-main=%u\n",
           marker_target_window(stack, 20, cursorInMainOnly, NO, 0));
    printf("cursor-side=%u\n",
           marker_target_window(stack, 20, cursorInSide, NO, 0));
    printf("cursor-outside=%u\n",
           marker_target_window(stack, 20, cursorNowhere, NO, 0));
    printf("frame-main=%u\n", marker_target_window(stack, 20, main, YES, 0));
    printf("frame-closed=%u\n",
           marker_target_window(stack, 20, closedDialogFrame, YES, 0));
    printf("absent=%u\n", marker_target_window(stack, 30, main, NO, 0));
    printf("user-front=%u\n", marker_target_window(stack, 10, main, NO, 0));
    printf("empty=%u\n", marker_target_window(@[], 20, main, NO, 0));
    printf("zero-pid=%u\n",
           marker_target_window(@[ entry(0, 0, 4, main) ], 0, main, NO, 0));
    printf("malformed=%u\n",
           marker_target_window(malformed, 20, main, NO, 0));
    // A permission request: a raised window of a process with no normal one,
    // over the person's window. And an app's palette beside its document.
    NSArray *prompt = @[ entry(40, 8, 12, dialog), entry(10, 0, 5, main) ];
    NSArray *palette = @[ entry(20, 3, 13, side), entry(20, 0, 8, main) ];
    printf("cursor-prompt=%u level %d\n",
           marker_target_window(prompt, 40, cursorInDialog, NO, 0),
           marker_level(prompt, 12));
    printf("cursor-off-prompt=%u\n",
           marker_target_window(prompt, 40, cursorInMainOnly, NO, 0));
    NSArray *framedPrompt = @[ entry(kOverlay, 8, kFrame, dialog), prompt[0] ];
    printf("cursor-toward-prompt=%u\n",
           marker_target_window(framedPrompt, 40, cursorNowhere, NO, kFrame));
    printf("cursor-palette=%u\n",
           marker_target_window(palette, 20, cursorInSide, NO, 0));

    // The cursor rides on its app's frame where that frame is the front of
    // the app's windows (the frame is above a Save panel's service window and
    // at a modal panel's level), and on a sheet in front of the frame.
    NSDictionary *frame = entry(kOverlay, 0, kFrame, main);
    NSArray *framed = @[
      entry(10, 0, 5, side), frame, entry(21, 0, 30, main),
      entry(20, 0, 8, main)
    ];
    NSArray *sheetOverFrame =
        @[ entry(20, 0, 7, dialog), frame, entry(20, 0, 8, main) ];
    printf("cursor-on-frame=%u\n",
           marker_target_window(framed, 20, cursorInMainOnly, NO, kFrame));
    printf("cursor-on-sheet=%u\n",
           marker_target_window(sheetOverFrame, 20, cursorInDialog, NO,
                                kFrame));
    printf("cursor-beside-frame=%u\n",
           marker_target_window(framed, 20, cursorNowhere, NO, kFrame));

    // A frame follows its window: the window's bounds, level and place in the
    // stack are read each tick.
    CGRect resized = CGRectMake(140, 60, 640, 480);
    NSDictionary *user = entry(10, 0, 5, side);
    NSDictionary *cursor = entry(kOverlay, 0, 51, CGRectMake(0, 0, 96, 96));
    NSDictionary *window = entry(20, 0, 8, main);
    follow("follow-resized", @[ frame, entry(20, 0, 8, resized) ], 8);
    follow("follow-raised", @[ window, user, frame ], 8);
    follow("follow-own-between", @[ frame, cursor, window ], 8);
    // Another session's frame on the same window: neither moves above the
    // other again.
    NSDictionary *otherFrame = entry(kOtherOverlay, 0, 60, main);
    follow("follow-shared-front", @[ frame, otherFrame, window ], 8);
    follow("follow-shared-behind", @[ otherFrame, frame, window ], 8);
    follow("follow-covered", @[ user, frame, window ], 8);
    follow("follow-floating", @[ frame, user, window ], 8);
    follow("follow-new", @[ user, window ], 8);
    follow("follow-closed", @[ user, frame ], 8);
    follow("follow-none", @[ user, window ], 0);
    // A Save panel: the app's panel window with the service's window exactly
    // over it. The frame goes above the service's window, not under it.
    NSDictionary *panel = entry(20, 0, 7, dialog);
    NSDictionary *service = entry(21, 0, 30, dialog);
    follow("follow-panel", @[ service, panel, window ], 7);
    follow("follow-panel-under", @[ service, frame, panel, window ], 7);
    follow("follow-panel-placed", @[ frame, service, panel, window ], 7);
    follow("follow-panel-level", @[ entry(21, 8, 30, dialog), panel ], 7);
    follow("follow-service-window", @[ service, panel, window ], 30);
    // A modal panel sits above the normal level; the frame takes its level.
    follow("follow-modal", @[ entry(20, 8, 40, dialog), user, window ], 40);
    // Another app's window at the very same rect (two zoomed windows) is not
    // drawn for the app: the frame stays under it.
    follow("follow-stranger", @[ frame, entry(10, 0, 5, main), window ], 8);
  }
  return 0;
}
