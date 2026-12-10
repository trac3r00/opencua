// buddy-hud: the status pill at the bottom of the screen that shows what the agents driving OpenCUA are doing, with
// the person's controls on it, and Buddy's lasso.
//
//   buddy-hud --status --feed <dir>   draw <dir>/current.json whenever it changes (see run_status).
//   buddy-hud --status --state <state> [--text <text>] [--detail <detail>] [--taken-over] --snapshot <png>
//                                     render one state offscreen into a PNG, for checks that must leave the
//                                     screen alone.
//   buddy-hud --lasso [--snapshot <png>]
//                                     let the person drag a rectangle and print it (see buddy-lasso.h); with
//                                     --snapshot, render the overlay with a sample selection offscreen instead.
//
// The pill never activates or takes keyboard focus, so the person's front app keeps it.
#import <Cocoa/Cocoa.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/file.h>
#include <unistd.h>

#import "buddy-lasso.h"
#import "buddy-pill-view.h"
#import "opencua-control.h"

// --status: a small pill at the bottom of the display the person is working on
// (the one under the pointer) that says what buddy and its agents are doing.
// It draws <feed>/current.json (written by the activity feed in
// packages/core/src/platform/activity-feed.ts) whenever it changes:
//   {"state":"listening|hearing|thinking|working|speaking|done|error|idle",
//    "text":"...", "detail":"...", "ttl":2.5, "hudHidden":false}
// "idle" hides the pill unless the agents are paused or the person has taken
// control; ttl hides it after that many seconds unless another update arrives;
// hudHidden (here or in config.json) keeps it hidden. Its three buttons pause or
// resume the agents, take or give back control, and start Buddy's lasso. The
// pill takes clicks on those buttons only, never activates, and is left out of
// screen captures, so it never lands in the screenshot buddy asks about.
static const CGFloat kStatusBottomGap = 22;

// The pill never becomes the key or main window, so a click on its buttons
// leaves keyboard focus with the person's app.
@interface HudPanel : NSPanel
@end

@implementation HudPanel
- (BOOL)canBecomeKeyWindow {
  return NO;
}
- (BOOL)canBecomeMainWindow {
  return NO;
}
@end

@interface StatusController : NSObject
@property(nonatomic, strong) NSPanel *panel;
@property(nonatomic, strong) StatusView *view;
@property(nonatomic) NSUInteger generation;
@property(nonatomic) BOOL shown;
@end

/** The display the person is working on: the one under the pointer. */
static NSScreen *status_screen(void) {
  NSPoint pointer = NSEvent.mouseLocation;
  for (NSScreen *screen in NSScreen.screens) {
    if (NSPointInRect(pointer, screen.frame))
      return screen;
  }
  return NSScreen.mainScreen;
}

static NSString *update_string(NSDictionary *update, NSString *key) {
  return [update[key] isKindOfClass:NSString.class] ? update[key] : @"";
}

@implementation StatusController
// Clicks reach the pill only while the pointer is over one of its buttons;
// everywhere else they pass through to whatever is below.
- (void)trackPointer {
  HudButton hovered = HudButtonNone;
  if (self.shown) {
    NSPoint inWindow = [self.panel convertPointFromScreen:NSEvent.mouseLocation];
    hovered = [self.view buttonAt:[self.view convertPoint:inWindow
                                                 fromView:nil]];
  }
  self.panel.ignoresMouseEvents = hovered == HudButtonNone;
  if (hovered != self.view.hovered) {
    self.view.hovered = hovered;
    [self.view setNeedsDisplay:YES];
  }
}
- (void)tick {
  [self trackPointer];
  if (!self.shown || !status_pulses(self.view.state))
    return;
  self.view.phase += 0.12;
  [self.view setNeedsDisplay:YES];
}
- (void)hide {
  if (!self.shown)
    return;
  self.shown = NO;
  self.panel.ignoresMouseEvents = YES;
  [NSAnimationContext
      runAnimationGroup:^(NSAnimationContext *context) {
        context.duration = 0.25;
        self.panel.animator.alphaValue = 0;
      }
      completionHandler:^{
        if (!self.shown)
          [self.panel orderOut:nil];
      }];
}
- (void)apply:(NSDictionary *)update
      control:(OpencuaControl)control
       hidden:(BOOL)hidden {
  NSString *state = [update[@"state"] isKindOfClass:NSString.class]
                        ? update[@"state"]
                        : @"idle";
  self.generation += 1;
  BOOL idle = [state isEqualToString:@"idle"];
  if (hidden || (idle && control == OpencuaControlAgent)) {
    [self hide];
    return;
  }
  NSString *text = update_string(update, @"text");
  NSString *detail = update_string(update, @"detail");
  if (control != OpencuaControlAgent) {
    // While the agents wait, the pill says why; what was going on moves to the
    // second line.
    BOOL paused = control == OpencuaControlPaused;
    NSString *doing = idle ? @"" : text;
    detail = doing.length > 0 ? doing
             : paused         ? @"Resume here or from the menu bar"
                              : @"Agents wait until you give control back";
    text = paused ? @"Agents paused" : @"You have control";
    state = @"paused";
  }
  self.view.state = state;
  self.view.text = text;
  self.view.detail = detail;
  self.view.control = control;
  NSSize size = status_size(text, detail);
  // A pill that is already up stays on its display; a new one appears where
  // the person is.
  NSScreen *screen =
      self.shown ? (self.panel.screen ?: status_screen()) : status_screen();
  NSRect visible = screen.visibleFrame;
  [self.panel setFrame:NSMakeRect(NSMidX(visible) - size.width / 2,
                                  NSMinY(visible) + kStatusBottomGap,
                                  size.width, size.height)
               display:YES];
  [self.view setNeedsDisplay:YES];
  if (!self.shown) {
    self.shown = YES;
    self.panel.alphaValue = 0;
    [self.panel orderFrontRegardless];
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *context) {
      context.duration = 0.15;
      self.panel.animator.alphaValue = 1;
    }];
  }
  double ttl = [update[@"ttl"] isKindOfClass:NSNumber.class]
                   ? [update[@"ttl"] doubleValue]
                   : 0;
  if (ttl > 0 && control == OpencuaControlAgent) {
    NSUInteger generation = self.generation;
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(ttl * NSEC_PER_SEC)),
        dispatch_get_main_queue(), ^{
          if (self.generation == generation)
            [self hide];
        });
  }
}
@end

static void press(HudButton button) {
  OpencuaControl control = opencua_control_mode();
  switch (button) {
  case HudButtonPause:
    if (control == OpencuaControlAgent)
      opencua_set_control(OpencuaControlPaused, @"paused from the status pill");
    else
      opencua_set_control(OpencuaControlAgent, @"resumed from the status pill");
    break;
  case HudButtonTakeover:
    if (control == OpencuaControlTakeover)
      opencua_set_control(OpencuaControlAgent,
                          @"the person gave control back from the status pill");
    else
      opencua_set_control(OpencuaControlTakeover,
                          @"the person took control from the status pill");
    break;
  case HudButtonLasso:
    opencua_start_lasso(@"pill");
    break;
  case HudButtonNone:
    break;
  }
}

static int write_view_png(NSView *view, NSString *path) {
  NSBitmapImageRep *image =
      [view bitmapImageRepForCachingDisplayInRect:view.bounds];
  [view cacheDisplayInRect:view.bounds toBitmapImageRep:image];
  BOOL written = [[image representationUsingType:NSBitmapImageFileTypePNG
                                      properties:@{}] writeToFile:path
                                                       atomically:YES];
  printf("{\"snapshot\":%s,\"width\":%.0f,\"height\":%.0f}\n",
         written ? "true" : "false", view.bounds.size.width,
         view.bounds.size.height);
  return written ? 0 : 1;
}

static int run_status(NSString *feed) {
  NSApplication *app = NSApplication.sharedApplication;
  app.activationPolicy = NSApplicationActivationPolicyAccessory;
  // The feed folder is <state>/hud (activityFeedDir), so the controls the pill
  // reads and writes live in its parent.
  opencua_use_state_dir(feed.stringByDeletingLastPathComponent);
  // One HUD per feed folder: a second one started in a race exits at once.
  NSString *lockPath = [feed stringByAppendingPathComponent:@".hud.lock"];
  int lock = open(lockPath.fileSystemRepresentation, O_CREAT | O_RDWR, 0600);
  if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) != 0)
    return 0;
  NSString *pidPath = [feed stringByAppendingPathComponent:@".hud.pid"];
  [[NSString stringWithFormat:@"%d", getpid()]
      writeToFile:pidPath
       atomically:YES
         encoding:NSUTF8StringEncoding
            error:nil];
  HudPanel *panel =
      [[HudPanel alloc] initWithContentRect:NSMakeRect(0, 0, 280, kStatusHeight)
                                  styleMask:NSWindowStyleMaskBorderless |
                                            NSWindowStyleMaskNonactivatingPanel
                                    backing:NSBackingStoreBuffered
                                      defer:NO];
  panel.level = NSStatusWindowLevel;
  panel.opaque = NO;
  panel.backgroundColor = NSColor.clearColor;
  panel.hasShadow = YES;
  panel.ignoresMouseEvents = YES;
  panel.becomesKeyOnlyIfNeeded = YES;
  panel.sharingType = NSWindowSharingNone;
  panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                             NSWindowCollectionBehaviorFullScreenAuxiliary |
                             NSWindowCollectionBehaviorStationary |
                             NSWindowCollectionBehaviorIgnoresCycle;
  StatusView *view =
      [[StatusView alloc] initWithFrame:NSMakeRect(0, 0, 280, kStatusHeight)];
  view.hovered = HudButtonNone;
  view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  panel.contentView = view;
  StatusController *controller = [StatusController new];
  controller.panel = panel;
  controller.view = view;
  [NSTimer scheduledTimerWithTimeInterval:1.0 / 30
                                  repeats:YES
                                    block:^(NSTimer *timer) {
                                      (void)timer;
                                      [controller tick];
                                    }];
  NSString *current = [feed stringByAppendingPathComponent:@"current.json"];
  __block NSData *lastData = nil;
  __block NSInteger lastControl = -1;
  __block NSInteger lastHidden = -1;
  // The pill follows current.json, the stop switch and control.json (who has
  // control), and config.json (hudHidden); it redraws only when one changed.
  void (^reload)(void) = ^{
    NSData *data = [NSData dataWithContentsOfFile:current] ?: [NSData data];
    NSDictionary *update = @{@"state" : @"idle"};
    if (data.length > 0) {
      id parsed = [NSJSONSerialization JSONObjectWithData:data
                                                  options:0
                                                    error:nil];
      if (![parsed isKindOfClass:NSDictionary.class])
        return;
      update = parsed;
    }
    OpencuaControl control = opencua_control_mode();
    NSInteger hidden =
        opencua_true(update, @"hudHidden") || opencua_hud_hidden();
    if ([data isEqualToData:lastData] && control == lastControl &&
        hidden == lastHidden)
      return;
    lastData = data;
    lastControl = control;
    lastHidden = hidden;
    [controller apply:update control:control hidden:hidden];
  };
  view.pressed = ^(HudButton button) {
    press(button);
    reload();
  };
  int folder = open(feed.fileSystemRepresentation, O_EVTONLY);
  if (folder >= 0) {
    dispatch_source_t changes = dispatch_source_create(
        DISPATCH_SOURCE_TYPE_VNODE, (uintptr_t)folder,
        DISPATCH_VNODE_WRITE | DISPATCH_VNODE_EXTEND, dispatch_get_main_queue());
    dispatch_source_set_event_handler(changes, reload);
    dispatch_resume(changes);
  }
  reload();
  // A missed change (the stop switch and config.json live outside the feed
  // folder) is picked up within a second, and a HUD left hidden for ten
  // minutes quits; the next writer starts a new one.
  __block NSDate *hiddenSince = [NSDate date];
  [NSTimer scheduledTimerWithTimeInterval:1.0
                                  repeats:YES
                                    block:^(NSTimer *timer) {
                                      (void)timer;
                                      reload();
                                      if (controller.shown)
                                        hiddenSince = [NSDate date];
                                      else if (-hiddenSince.timeIntervalSinceNow >
                                               600) {
                                        unlink(pidPath.fileSystemRepresentation);
                                        exit(0);
                                      }
                                    }];
  signal(SIGTERM, SIG_IGN);
  dispatch_source_t term = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
  dispatch_source_set_event_handler(term, ^{
    unlink(pidPath.fileSystemRepresentation);
    exit(0);
  });
  dispatch_resume(term);
  [app run];
  return 0;
}

static void print_usage(void) {
  fprintf(stderr,
          "usage: buddy-hud --status --feed <dir>\n"
          "       buddy-hud --status --state <state> [--text <text>] "
          "[--detail <detail>] [--taken-over] --snapshot <png>\n"
          "       buddy-hud --lasso [--snapshot <png>]\n");
}

int main(int argc, char **argv) {
  @autoreleasepool {
    BOOL status = NO;
    BOOL lasso = NO;
    BOOL takenOver = NO;
    NSString *statusState = nil;
    NSString *statusText = nil;
    NSString *statusDetail = nil;
    NSString *feed = nil;
    NSString *snapshot = nil;
    BOOL usage = NO;
    for (int index = 1; index < argc; index++) {
      NSString *argument = @(argv[index]);
      if ([argument isEqualToString:@"--status"])
        status = YES;
      else if ([argument isEqualToString:@"--lasso"])
        lasso = YES;
      else if ([argument isEqualToString:@"--taken-over"])
        takenOver = YES;
      else if ([argument isEqualToString:@"--snapshot"] && index + 1 < argc)
        snapshot = @(argv[++index]);
      else if ([argument isEqualToString:@"--state"] && index + 1 < argc)
        statusState = @(argv[++index]);
      else if ([argument isEqualToString:@"--text"] && index + 1 < argc)
        statusText = @(argv[++index]);
      else if ([argument isEqualToString:@"--detail"] && index + 1 < argc)
        statusDetail = @(argv[++index]);
      else if ([argument isEqualToString:@"--feed"] && index + 1 < argc)
        feed = @(argv[++index]);
      else
        usage = YES;
    }
    if (usage || status == lasso || (status && snapshot == nil && feed == nil)) {
      print_usage();
      return 64;
    }
    if (snapshot != nil) {
      [NSApplication sharedApplication];
      if (lasso) {
        LassoView *view =
            [[LassoView alloc] initWithFrame:NSMakeRect(0, 0, 640, 400)];
        view.selection = NSMakeRect(120, 90, 300, 160);
        return write_view_png(view, snapshot);
      }
      StatusView *view = [StatusView new];
      view.state = statusState ?: @"thinking";
      view.text = statusText ?: @"";
      view.detail = statusDetail ?: @"";
      view.control = takenOver ? OpencuaControlTakeover : OpencuaControlAgent;
      view.hovered = HudButtonNone;
      view.phase = M_PI / 2;
      NSSize size = status_size(view.text, view.detail);
      view.frame = NSMakeRect(0, 0, size.width, size.height);
      return write_view_png(view, snapshot);
    }
    if (lasso)
      return run_lasso(status_screen());
    return run_status(feed);
  }
}
