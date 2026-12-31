// Agent cursor artwork is modelled on Cua Driver's built-in `cua.default`
// cursor theme (https://github.com/trycua/cua,
// libs/cua-driver/rust/crates/cursor-overlay/assets/build_default_theme.py:
// CURSOR_PATH, cursor_layers, cue_layers, action_click/observe/scroll).
// Copyright (c) 2025 Cua AI, Inc., MIT licence.
#import <Cocoa/Cocoa.h>
#import <ctype.h>
#import <errno.h>
#import <fcntl.h>
#import <libproc.h>
#import <pthread.h>
#import <signal.h>
#import <spawn.h>
#import <stdlib.h>
#import <string.h>
#import <sys/file.h>
#import <sys/socket.h>
#import <sys/un.h>
#import <unistd.h>

#import "opencua-control.h"

@interface OverlayPointerView : NSView
@property(nonatomic, strong) NSNumber *markerKey;
@property(nonatomic) CGFloat heading;
@property(nonatomic) uint64_t generation;
@property(nonatomic) NSTimeInterval arrival;
@property(nonatomic) NSTimeInterval clickStart;
@property(nonatomic) NSTimeInterval keyPressStart;
@property(nonatomic) NSPoint dragAnchor;
@property(nonatomic) BOOL hasDragAnchor;
@property(nonatomic) NSInteger scrollDirection;
@property(nonatomic) double pulse;
@property(nonatomic, strong) NSTimer *cueTimer;
@end

static NSWindow *gWindow = nil;
static NSView *gPointerView = nil;
static NSMutableDictionary<NSNumber *, NSWindow *> *gMarkerWindows = nil;
static NSMutableDictionary<NSNumber *, NSView *> *gMarkerViews = nil;
static NSMutableDictionary<NSNumber *, NSNumber *> *gMarkerModes = nil;
static NSMutableDictionary<NSNumber *, NSTimer *> *gMarkerTimers = nil;
static NSMutableDictionary<NSNumber *, NSWindow *> *gMarkerHighlights = nil;
// The part of the marked window each app's agent reads or is about to act in
// (`region`): corner brackets inside the window's border that glide from the
// last part to the next and fade out by themselves. Short-lived by design and
// taken down with the app's cursor and border (apply_hide).
static NSMutableDictionary<NSNumber *, NSWindow *> *gMarkerRegions = nil;
static NSMutableDictionary<NSNumber *, NSTimer *> *gMarkerRegionTimers = nil;
// The window each app's agent is working in: a lasting border with an OpenCUA
// badge, so the person can tell at a glance which window is being driven.
static NSMutableDictionary<NSNumber *, NSWindow *> *gMarkerFrames = nil;
// The window each frame follows, by its window id. Where that window is, its
// level and its place in the stack are read from the window server on every
// tick of gFrameFollowTimer, so the frame moves, resizes and is raised with
// its window, and comes back with it after it was off the screen.
static NSMutableDictionary<NSNumber *, NSNumber *> *gMarkerFrameWindowIds = nil;
static NSTimer *gFrameFollowTimer = nil;
// One display frame: a window dragged or resized by hand keeps its border.
// Each tick is one window list read, and the timer runs only while a frame
// is up.
static const NSTimeInterval kFrameFollowInterval = 1.0 / 60.0;
// The frame's badge sits this far above the window it marks.
static const CGFloat kFrameBadgeRise = 11.0;
static CGFloat primary_screen_height(void);
static NSMutableDictionary<NSNumber *, NSTimer *> *gMarkerHighlightTimers = nil;
static NSWindow *gHighlightWindow = nil;
static NSTimer *gHighlightTimer = nil;
// Click feedback: an expanding ring drawn where a press lands, so a person
// watching can see every click, including accessibility presses that never move
// any pointer.
static NSWindow *gRippleWindow = nil;
static NSTimer *gRippleTimer = nil;
static double gRipple = 0.0; // 0..1 animation phase
static const CGFloat kRippleSize = 72.0;
static BOOL gShown = NO;
static NSTimer *gScootTimer = nil;
static NSPoint gScootFrom;
static NSPoint gScootTo;
static NSTimeInterval gScootStart;

// Cursor MODE: 0 = pointer, 1 = scroll, 2 = thinking/observing, 3 = keyboard.
static int gMode = 0;
static NSInteger gScrollDirection = 0;
static NSTimeInterval gKeyPressStart = 0.0;
static NSPoint gDragAnchor;
static BOOL gHasDragAnchor = NO;
static double gPulse =
    0.0; // 0..1 animation phase for the scroll/observe cue loop
static NSTimer *gPulseTimer = nil;

// Persistent-daemon idle shutdown: when driven over a unix socket the overlay
// outlives any single CLI command, so it self-terminates after this many
// seconds with no command (0 disables — the stdin/legacy mode never times out).
static NSTimer *gIdleTimer = nil;
static double gIdleTimeout = 0.0;

static void reset_idle_timer(void) {
  if (gIdleTimeout <= 0.0) {
    return;
  }
  if (gIdleTimer != nil) {
    [gIdleTimer invalidate];
    gIdleTimer = nil;
  }
  gIdleTimer = [NSTimer timerWithTimeInterval:gIdleTimeout
                                      repeats:NO
                                        block:^(NSTimer *timer) {
                                          (void)timer;
                                          [NSApp terminate:nil];
                                        }];
  [[NSRunLoop mainRunLoop] addTimer:gIdleTimer forMode:NSRunLoopCommonModes];
}

// Cursor geometry. The arrow is authored on Cua's 128-unit theme canvas and
// drawn at kThemeDisplaySize points. The overlay window is a fixed box with
// the arrow tip pinned at (kHotspotX, kHotspotY) from its top-left corner, so
// every screen point the agent targets lands exactly on the tip.
// The box is square with the hotspot at its centre so artwork rotated about the
// tip never clips.
static const CGFloat kOverlaySize = 96.0;
static const CGFloat kHotspotX = 48.0;
static const CGFloat kHotspotY = 48.0;
static const CGFloat kThemeCanvas = 128.0;
static const CGFloat kThemeDisplaySize = 24.0;
// Apex of the rounded tip on the theme canvas. Cua declares (55, 30) - a point
// on the top edge about 3pt right of the visible tip - so we pin the visible
// apex instead: what a person reads as "where it points".
static const CGFloat kThemeTipX = 45.5;
static const CGFloat kThemeTipY = 32.0;
static const CGFloat kThemeFps = 30.0;
static const NSTimeInterval kFadeInDuration = 0.18;
// Longer glide so the cursor visibly travels across the screen (codex-style),
// rather than snapping between points.
static const NSTimeInterval kScootDuration = 0.42;
// Cua's click cue is 20 frames and its looping observe/scroll cues are 48
// frames, both at 30fps.
static const NSTimeInterval kClickDuration = 20.0 / kThemeFps;
static const NSTimeInterval kKeyPressDuration = 0.25;
static const NSTimeInterval kCueLoopDuration = 48.0 / kThemeFps;

static void stop_pulse(void) {
  if (gPulseTimer != nil) {
    [gPulseTimer invalidate];
    gPulseTimer = nil;
  }
  gPulse = 0.0;
  [gPointerView setNeedsDisplay:YES];
}

static void start_pulse(void) {
  if (gPulseTimer != nil) {
    return;
  }
  gPulseTimer = [NSTimer
      scheduledTimerWithTimeInterval:1.0 / 30.0
                             repeats:YES
                               block:^(NSTimer *timer) {
                                 (void)timer;
                                 gPulse += (1.0 / 30.0) / kCueLoopDuration;
                                 if (gPulse > 1.0) {
                                   gPulse -= 1.0;
                                 }
                                 [gPointerView setNeedsDisplay:YES];
                               }];
}

// Generation counter: bumped on every set/trajectory/hide so deferred click
// cues scheduled for an older target cannot fire after a retarget or hide.
static uint64_t gGeneration = 0;
static CGFloat gHeading = M_PI_4; // rest heading
static NSTimer *gTrajTimer = nil;
static double *gTrajSamples = NULL; // count * {t, x, y, heading}
static size_t gTrajCount = 0;
static NSTimeInterval gTrajStart = 0.0;
static NSTimeInterval gTrajArrival = 0.0;
static NSPoint gTrajToOrigin;
static NSStatusItem *gStatusItem = nil;
// What the status item shows now; nil after it was removed.
static NSString *gShownStatus = nil;

static NSWindow *marker_window(NSNumber *key, BOOL create);
static void apply_marker_set(double x, double y, NSNumber *markerKey);
static void apply_direct_set(double x, double y);

static void cancel_trajectory(void) {
  if (gTrajTimer != nil) {
    [gTrajTimer invalidate];
    gTrajTimer = nil;
  }
  free(gTrajSamples);
  gTrajSamples = NULL;
  gTrajCount = 0;
}

// The person's controls (stop.json, hud/control.json, config.json) and Buddy's
// lasso are read and written through opencua-control.h, shared with buddy-hud.

@interface ControlMenuTarget : NSObject <NSMenuDelegate>
@end

static void update_status_item(void);
static void fill_control_menu(NSMenu *menu);

@implementation ControlMenuTarget
- (void)pauseAgents:(id)sender {
  (void)sender;
  opencua_set_control(OpencuaControlPaused, @"paused from the menu bar");
  update_status_item();
}
- (void)resumeAgents:(id)sender {
  (void)sender;
  opencua_set_control(OpencuaControlAgent, @"resumed from the menu bar");
  update_status_item();
}
- (void)takeControl:(id)sender {
  (void)sender;
  opencua_set_control(OpencuaControlTakeover,
                      @"the person took control from the menu bar");
  update_status_item();
}
- (void)giveControlBack:(id)sender {
  (void)sender;
  opencua_set_control(OpencuaControlAgent,
                      @"the person gave control back from the menu bar");
  update_status_item();
}
- (void)startLasso:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"lasso");
}
- (void)openBuddyPanel:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"toggle-panel");
}
- (void)startBuddyDraw:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"draw");
}
- (void)startBuddyVoice:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"voice");
}
- (void)startBuddyDictate:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"dictate");
}
- (void)startBuddyRunAgent:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"run-agent");
}
- (void)clearBuddyNotes:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"clear-notes");
}
- (void)openBuddySettings:(id)sender {
  (void)sender;
  opencua_send_buddy_command(@"settings");
}
- (void)toggleCursorFollow:(id)sender {
  (void)sender;
  opencua_set_cursor_follow(!opencua_cursor_follow_enabled());
}
- (void)toggleHudHidden:(id)sender {
  (void)sender;
  opencua_set_hud_hidden(!opencua_hud_hidden());
}
- (void)toggleShowHarness:(id)sender {
  (void)sender;
  opencua_set_show_harness(!opencua_show_harness());
  update_status_item();
}
- (void)menuNeedsUpdate:(NSMenu *)menu {
  fill_control_menu(menu);
}
@end

static ControlMenuTarget *gControlTarget = nil;

static ControlMenuTarget *control_target(void) {
  if (gControlTarget == nil) {
    gControlTarget = [[ControlMenuTarget alloc] init];
  }
  return gControlTarget;
}

// The menu speaks the person's language: OPENCUA_UI_LANG ("en" or "ko")
// first, then Buddy's buddyUiLanguage in config.json, then the system's
// preferred languages, the order buddy_resolve_language uses for the pill.
// Read once per menu fill or status refresh, not once per string.
static BOOL gMenuKorean = NO;

static void refresh_menu_language(void) {
  NSString *setting =
      NSProcessInfo.processInfo.environment[@"OPENCUA_UI_LANG"];
  if (![setting isEqualToString:@"en"] && ![setting isEqualToString:@"ko"]) {
    setting = opencua_string(opencua_settings(), @"buddyUiLanguage");
  }
  if ([setting isEqualToString:@"ko"] || [setting isEqualToString:@"en"]) {
    gMenuKorean = [setting isEqualToString:@"ko"];
    return;
  }
  gMenuKorean = NO;
  for (NSString *language in NSLocale.preferredLanguages) {
    NSString *code = language.lowercaseString;
    if ([code hasPrefix:@"ko"] || [code hasPrefix:@"en"]) {
      gMenuKorean = [code hasPrefix:@"ko"];
      return;
    }
  }
}

// English titles double as keys, as in buddy-strings.h.
static NSString *menu_t(NSString *english) {
  static NSDictionary<NSString *, NSString *> *korean;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    korean = @{
      @"Agents may act" : @"에이전트 작동 가능",
      @"%@ has control" : @"%@ 제어 중",
      @"Agents paused" : @"에이전트 일시정지",
      @"Your turn · agents stopped" : @"내 차례 · 에이전트 멈춤",
      @"Awaiting verification" : @"확인 대기",
      @"No agent is working" : @"작업 중인 에이전트 없음",
      @"Agent" : @"에이전트",
      @"working" : @"작업 중",
      @"Pause Agents" : @"에이전트 일시정지",
      @"Resume Agents" : @"에이전트 재개",
      @"Take Control" : @"제어권 가져오기",
      @"Give Control Back" : @"제어권 돌려주기",
      @"Buddy Add-on" : @"Buddy 애드온",
      @"Open Buddy Panel" : @"Buddy 패널 열기",
      @"Lasso…" : @"올가미…",
      @"Voice Input" : @"음성 입력",
      @"More Buddy Tools" : @"더 많은 Buddy 도구",
      @"Dictate" : @"받아쓰기",
      @"Run Agent" : @"작업 맡기기",
      @"Clear Notes" : @"메모 지우기",
      @"Companion Cursor" : @"Buddy 포인터",
      @"Buddy Settings…" : @"Buddy 설정…",
      @"Settings" : @"설정",
      @"Hide Bottom HUD" : @"하단 HUD 숨기기",
      @"Show Agent Name in Menu Bar" : @"메뉴 막대에 에이전트 이름 표시",
      @"Keyboard stop: Control+Option+Command" :
          @"키보드로 멈추기: Control+Option+Command",
      @"Paused" : @"일시정지",
      @"You" : @"나",
    };
  });
  return gMenuKorean ? korean[english] ?: english : english;
}

// The status line uses Buddy HUD's words for who has control.
static NSString *control_line(OpencuaControl control, NSString *harness) {
  switch (control) {
  case OpencuaControlAgent:
    return harness == nil
               ? menu_t(@"Agents may act")
               : [NSString stringWithFormat:menu_t(@"%@ has control"),
                                            harness];
  case OpencuaControlPaused:
    return menu_t(@"Agents paused");
  case OpencuaControlTakeover:
    return menu_t(@"Your turn · agents stopped");
  }
  return menu_t(@"Agents may act");
}

// One template symbol per owner beside the plain title, so the first menu
// line answers "who has control" at a glance without emoji in the text.
static NSImage *control_symbol(OpencuaControl control) {
  NSString *name = control == OpencuaControlPaused     ? @"pause.circle.fill"
                   : control == OpencuaControlTakeover ? @"hand.raised.fill"
                                                       : @"circle.fill";
  NSImageSymbolConfiguration *size =
      [NSImageSymbolConfiguration configurationWithPointSize:13
                                                      weight:NSFontWeightRegular];
  NSImage *image = [[NSImage imageWithSystemSymbolName:name
                              accessibilityDescription:nil]
      imageWithSymbolConfiguration:size];
  image.template = YES;
  return image;
}

// An agent that finished but has not been verified is never shown as done.
static BOOL awaiting_verification(NSDictionary *entry) {
  return [opencua_string(entry, @"state")
      isEqualToString:@"awaiting_verification"];
}

static NSMenuItem *add_line(NSMenu *menu, NSString *title) {
  NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title
                                                action:NULL
                                         keyEquivalent:@""];
  item.enabled = NO;
  [menu addItem:item];
  return item;
}

static NSMenuItem *add_action(NSMenu *menu, NSString *title, SEL action) {
  NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title
                                                action:action
                                         keyEquivalent:@""];
  item.target = control_target();
  [menu addItem:item];
  return item;
}

// One line per agent working now, from the activeAgents the activity feed
// writes into current.json.
static void add_agent_lines(NSMenu *menu, NSDictionary *current) {
  NSArray *agents = [current[@"activeAgents"] isKindOfClass:NSArray.class]
                        ? current[@"activeAgents"]
                        : @[];
  NSUInteger shown = 0;
  for (id agent in agents) {
    if (![agent isKindOfClass:NSDictionary.class]) {
      continue;
    }
    NSString *name = opencua_string(agent, @"agent") ?: menu_t(@"Agent");
    NSString *doing =
        awaiting_verification(agent)
            ? menu_t(@"Awaiting verification")
            : opencua_string(agent, @"text")
                  ?: opencua_string(agent, @"state") ?: menu_t(@"working");
    add_line(menu, [NSString stringWithFormat:@"   %@ · %@", name, doing]);
    shown++;
  }
  if (shown == 0 && awaiting_verification(current)) {
    NSString *text = opencua_string(current, @"text");
    add_line(menu, text == nil
                       ? [@"   " stringByAppendingString:
                                 menu_t(@"Awaiting verification")]
                       : [NSString stringWithFormat:@"   %@ · %@",
                                                    menu_t(@"Awaiting verification"),
                                                    text]);
    shown++;
  }
  if (shown == 0) {
    add_line(menu, [@"   " stringByAppendingString:menu_t(@"No agent is working")]);
  }
}

// The menu is filled from the files each time it opens: who has control, the
// agents working now, the control actions, Buddy's lasso and the settings.
static void fill_control_menu(NSMenu *menu) {
  [menu removeAllItems];
  menu.autoenablesItems = NO;
  refresh_menu_language();
  OpencuaControl control = opencua_control_mode();
  NSDictionary *current = opencua_current_activity();
  add_line(menu, control_line(control, opencua_active_harness(current)))
      .image = control_symbol(control);
  add_agent_lines(menu, current);
  [menu addItem:[NSMenuItem separatorItem]];
  // A takeover is ended by giving control back, never by a plain resume, so
  // it offers that one action.
  switch (control) {
  case OpencuaControlAgent:
    add_action(menu, menu_t(@"Pause Agents"), @selector(pauseAgents:));
    add_action(menu, menu_t(@"Take Control"), @selector(takeControl:));
    break;
  case OpencuaControlPaused:
    add_action(menu, menu_t(@"Resume Agents"), @selector(resumeAgents:));
    add_action(menu, menu_t(@"Take Control"), @selector(takeControl:));
    break;
  case OpencuaControlTakeover:
    add_action(menu, menu_t(@"Give Control Back"),
               @selector(giveControlBack:));
    break;
  }
  [menu addItem:[NSMenuItem separatorItem]];
  add_line(menu, menu_t(@"Buddy Add-on"));
  add_action(menu, menu_t(@"Open Buddy Panel"), @selector(openBuddyPanel:));
  add_action(menu, menu_t(@"Lasso…"), @selector(startLasso:));
  add_action(menu, menu_t(@"Voice Input"), @selector(startBuddyVoice:));
  NSMenu *moreBuddy = [[NSMenu alloc] initWithTitle:menu_t(@"More Buddy Tools")];
  moreBuddy.autoenablesItems = NO;
  add_action(moreBuddy, menu_t(@"Dictate"), @selector(startBuddyDictate:));
  add_action(moreBuddy, menu_t(@"Run Agent"), @selector(startBuddyRunAgent:));
  add_action(moreBuddy, menu_t(@"Clear Notes"), @selector(clearBuddyNotes:));
  NSMenuItem *moreBuddyItem =
      [[NSMenuItem alloc] initWithTitle:menu_t(@"More Buddy Tools")
                                 action:NULL
                          keyEquivalent:@""];
  moreBuddyItem.submenu = moreBuddy;
  [menu addItem:moreBuddyItem];
  add_action(menu, menu_t(@"Companion Cursor"), @selector(toggleCursorFollow:))
      .state = opencua_cursor_follow_enabled() ? NSControlStateValueOn
                                               : NSControlStateValueOff;
  add_action(menu, menu_t(@"Buddy Settings…"), @selector(openBuddySettings:));
  [menu addItem:[NSMenuItem separatorItem]];
  NSMenu *settings = [[NSMenu alloc] initWithTitle:menu_t(@"Settings")];
  settings.autoenablesItems = NO;
  add_action(settings, menu_t(@"Hide Bottom HUD"), @selector(toggleHudHidden:))
      .state =
      opencua_hud_hidden() ? NSControlStateValueOn : NSControlStateValueOff;
  add_action(settings, menu_t(@"Show Agent Name in Menu Bar"),
             @selector(toggleShowHarness:))
      .state =
      opencua_show_harness() ? NSControlStateValueOn : NSControlStateValueOff;
  NSMenuItem *settingsItem =
      [[NSMenuItem alloc] initWithTitle:menu_t(@"Settings")
                                 action:NULL
                          keyEquivalent:@""];
  settingsItem.submenu = settings;
  [menu addItem:settingsItem];
  [menu addItem:[NSMenuItem separatorItem]];
  add_line(menu, menu_t(@"Keyboard stop: Control+Option+Command"));
}

// --status-only: opencua's one menu bar item, with no cursor. No other helper
// adds an item, so the menu bar never carries two.
static BOOL gStatusOnly = NO;

// opencua shows one menu bar item, however many servers run, from one helper
// process. Every server starts a status-only helper; it records its server in
// stop-menu-parents and exits at once unless it can take stop-menu.lock. The
// helper holding the lock lives while any recorded server runs.
static int gStopMenuLock = -1;

static int open_state_lock(NSString *name) {
  NSString *dir = opencua_state_dir();
  [NSFileManager.defaultManager createDirectoryAtPath:dir
                          withIntermediateDirectories:YES
                                           attributes:nil
                                                error:nil];
  return open(
      [dir stringByAppendingPathComponent:name].fileSystemRepresentation,
      O_RDWR | O_CREAT | O_CLOEXEC, 0600);
}

static BOOL hold_stop_menu_lock(void) {
  if (gStopMenuLock >= 0) {
    return YES;
  }
  int fd = open_state_lock(@"stop-menu.lock");
  if (fd < 0) {
    return NO;
  }
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    close(fd);
    return NO;
  }
  gStopMenuLock = fd;
  return YES;
}

static NSString *stop_menu_parents_dir(void) {
  return opencua_state_path(@"stop-menu-parents");
}

// Start time in microseconds, so a pid reused by another process never counts
// as the server that registered it. Zero when the process is gone.
static uint64_t process_start(pid_t pid) {
  struct proc_bsdinfo info;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) !=
      (int)sizeof(info)) {
    return 0;
  }
  return (uint64_t)info.pbi_start_tvsec * 1000000ULL + info.pbi_start_tvusec;
}

static void register_stop_menu_parent(pid_t pid) {
  uint64_t start = process_start(pid);
  if (start == 0) {
    return;
  }
  NSString *dir = stop_menu_parents_dir();
  [NSFileManager.defaultManager createDirectoryAtPath:dir
                          withIntermediateDirectories:YES
                                           attributes:nil
                                                error:nil];
  NSString *name =
      [NSString stringWithFormat:@"%d-%llu", pid, (unsigned long long)start];
  [NSData.data writeToFile:[dir stringByAppendingPathComponent:name]
                atomically:NO];
}

// Whether any server that started a status helper still runs; forgets the
// servers that exited.
static BOOL stop_menu_parent_alive(void) {
  NSString *dir = stop_menu_parents_dir();
  BOOL alive = NO;
  for (NSString *name in
       [NSFileManager.defaultManager contentsOfDirectoryAtPath:dir
                                                         error:NULL]) {
    int pid = 0;
    unsigned long long start = 0;
    if (sscanf(name.UTF8String, "%d-%llu", &pid, &start) == 2 && pid > 0 &&
        process_start(pid) == start) {
      alive = YES;
      continue;
    }
    [NSFileManager.defaultManager
        removeItemAtPath:[dir stringByAppendingPathComponent:name]
                   error:NULL];
  }
  return alive;
}

static void ensure_status_item(void);
static void remove_status_item(void);

static void refresh_stop_menu(void) {
  if (hold_stop_menu_lock()) {
    ensure_status_item();
  } else {
    remove_status_item();
  }
}

// The item names who has control: the harness of the agent working now, Paused,
// or You during a takeover; refreshed every second and after each menu action.
static void update_status_item(void) {
  if (gStatusItem == nil) {
    return;
  }
  refresh_menu_language();
  OpencuaControl control = opencua_control_mode();
  NSString *harness = opencua_active_harness(opencua_current_activity());
  NSString *symbol = @"cursorarrow";
  NSString *title = @"";
  switch (control) {
  case OpencuaControlAgent:
    symbol = harness == nil ? @"cursorarrow" : @"cursorarrow.rays";
    title = harness != nil && opencua_show_harness() ? harness : @"";
    break;
  case OpencuaControlPaused:
    symbol = @"pause.circle.fill";
    title = menu_t(@"Paused");
    break;
  case OpencuaControlTakeover:
    symbol = @"hand.raised.fill";
    title = menu_t(@"You");
    break;
  }
  NSString *state =
      [@"opencua: " stringByAppendingString:control_line(control, harness)];
  // Setting the button's image and title lays the menu bar item out again even
  // when nothing changed, so only a change is applied.
  NSString *shown =
      [NSString stringWithFormat:@"%@|%@|%@", symbol, title, state];
  if ([shown isEqualToString:gShownStatus]) {
    return;
  }
  gShownStatus = shown;
  NSStatusBarButton *button = gStatusItem.button;
  NSImage *image = [NSImage imageWithSystemSymbolName:symbol
                             accessibilityDescription:state];
  image.template = YES;
  button.image = image;
  button.title = title;
  button.toolTip = state;
  [button setAccessibilityLabel:state];
}

static void ensure_status_item(void) {
  if (gStatusItem == nil) {
    gStatusItem = [[NSStatusBar systemStatusBar]
        statusItemWithLength:NSVariableStatusItemLength];
    gStatusItem.button.imagePosition = NSImageLeft;
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"opencua"];
    menu.delegate = control_target();
    gStatusItem.menu = menu;
  }
  update_status_item();
}

static void remove_status_item(void) {
  if (gStatusItem != nil) {
    [gStatusItem.menu cancelTracking];
    [[NSStatusBar systemStatusBar] removeStatusItem:gStatusItem];
    gStatusItem = nil;
    gShownStatus = nil;
  }
}

static void start_ripple(NSPoint windowOrigin);
static void refresh_label(NSNumber *markerKey, NSPoint origin);

// Redraws the session's own cursor through one key press flash; a newer press
// takes over with its own timer.
static void animate_key_press(void) {
  NSTimeInterval start = gKeyPressStart;
  [NSTimer
      scheduledTimerWithTimeInterval:1.0 / kThemeFps
                             repeats:YES
                               block:^(NSTimer *timer) {
                                 [gPointerView setNeedsDisplay:YES];
                                 if (gKeyPressStart != start ||
                                     [NSDate timeIntervalSinceReferenceDate] -
                                             start >=
                                         kKeyPressDuration) {
                                   [timer invalidate];
                                 }
                               }];
}

static void start_marker_cue(OverlayPointerView *view) {
  [view.cueTimer invalidate];
  view.cueTimer = [NSTimer
      scheduledTimerWithTimeInterval:1.0 / kThemeFps
                             repeats:YES
                               block:^(NSTimer *timer) {
                                 view.pulse =
                                     fmod(view.pulse + 1.0 / (kThemeFps *
                                                              kCueLoopDuration),
                                          1.0);
                                 if (view.clickStart > 0.0 &&
                                     [NSDate timeIntervalSinceReferenceDate] -
                                             view.clickStart >=
                                         kClickDuration) {
                                   view.clickStart = 0.0;
                                 }
                                 if (view.keyPressStart > 0.0 &&
                                     [NSDate timeIntervalSinceReferenceDate] -
                                             view.keyPressStart >=
                                         kKeyPressDuration) {
                                   view.keyPressStart = 0.0;
                                 }
                                 [view setNeedsDisplay:YES];
                                 int mode =
                                     [gMarkerModes[view.markerKey] intValue];
                                 if (mode != 1 && mode != 2 &&
                                     view.clickStart == 0.0 &&
                                     view.keyPressStart == 0.0) {
                                   [timer invalidate];
                                   view.cueTimer = nil;
                                 }
                               }];
}

static void apply_mode(const char *name, NSNumber *markerKey) {
  if (markerKey != nil) {
    OverlayPointerView *view = (OverlayPointerView *)gMarkerViews[markerKey];
    if (strcmp(name, "keypress") == 0) {
      uint64_t generation = view.generation;
      double wait =
          fmax(0.0, view.arrival - [NSDate timeIntervalSinceReferenceDate]);
      dispatch_after(
          dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)),
          dispatch_get_main_queue(), ^{
            if (gMarkerViews[markerKey] == view &&
                view.generation == generation &&
                marker_window(markerKey, NO).isVisible) {
              view.keyPressStart = [NSDate timeIntervalSinceReferenceDate];
              view.generation++;
              start_marker_cue(view);
            }
          });
      return;
    }
    if (strncmp(name, "click", 5) == 0) {
      uint64_t generation = view.generation;
      double wait =
          fmax(0.0, view.arrival - [NSDate timeIntervalSinceReferenceDate]);
      dispatch_after(
          dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)),
          dispatch_get_main_queue(), ^{
            if (gMarkerViews[markerKey] == view &&
                view.generation == generation &&
                marker_window(markerKey, NO).isVisible) {
              view.clickStart = [NSDate timeIntervalSinceReferenceDate];
              view.generation++;
              start_marker_cue(view);
            }
          });
      return;
    }
    int markerMode = strncmp(name, "scroll", 6) == 0
                         ? 1
                         : (strncmp(name, "think", 5) == 0
                                ? 2
                                : (strncmp(name, "keyboard", 8) == 0
                                       ? 3
                                       : (strcmp(name, "drag") == 0 ? 4 : 0)));
    view.scrollDirection = strcmp(name, "scroll up") == 0      ? 1
                           : strcmp(name, "scroll down") == 0  ? 2
                           : strcmp(name, "scroll left") == 0  ? 3
                           : strcmp(name, "scroll right") == 0 ? 4
                                                               : 0;
    if (markerMode == 4 && !view.hasDragAnchor) {
      view.dragAnchor = marker_window(markerKey, NO).frame.origin;
      view.hasDragAnchor = YES;
    }
    if (markerMode != 4)
      view.hasDragAnchor = NO;
    gMarkerModes[markerKey] = @(markerMode);
    if (markerMode == 1 || markerMode == 2) {
      start_marker_cue(view);
    } else {
      [view.cueTimer invalidate];
      view.cueTimer = nil;
      view.pulse = 0.0;
      view.clickStart = 0.0;
    }
    [view setNeedsDisplay:YES];
    // The label sits further out beside the keyboard cue than beside the arrow.
    refresh_label(markerKey, marker_window(markerKey, NO).frame.origin);
    return;
  }
  // "click" is an event, not a mode: ripple at the tip where the cursor is
  // heading, once it arrives.
  if (strncmp(name, "click", 5) == 0) {
    NSWindow *window = marker_window(markerKey, NO);
    if (window == nil || (markerKey == nil && !gShown) ||
        (markerKey != nil && window.isVisible == NO)) {
      return;
    }
    NSPoint destination = gScootTimer != nil ? gScootTo : window.frame.origin;
    NSTimeInterval wait = gScootTimer != nil ? kScootDuration : 0.0;
    if (gTrajTimer != nil) {
      destination = gTrajToOrigin;
      wait = fmax(0.0, gTrajStart + gTrajArrival -
                           [NSDate timeIntervalSinceReferenceDate]);
    }
    uint64_t generation = gGeneration;
    dispatch_after(
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)),
        dispatch_get_main_queue(), ^{
          if (generation == gGeneration) {
            start_ripple(destination);
          }
        });
    return;
  }
  if (strcmp(name, "keypress") == 0) {
    uint64_t generation = gGeneration;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 0),
                   dispatch_get_main_queue(), ^{
                     if (generation == gGeneration && gShown) {
                       gKeyPressStart = [NSDate timeIntervalSinceReferenceDate];
                       gGeneration++;
                       animate_key_press();
                     }
                   });
    return;
  }
  int mode = 0;
  if (strncmp(name, "scroll", 6) == 0) {
    mode = 1;
  } else if (strncmp(name, "think", 5) == 0) {
    mode = 2;
  } else if (strncmp(name, "keyboard", 8) == 0) {
    mode = 3;
  } else if (strcmp(name, "drag") == 0) {
    mode = 4;
    NSWindow *window = marker_window(markerKey, NO);
    gDragAnchor = window.frame.origin;
    gHasDragAnchor = window != nil;
  }
  if (mode == 4 && !gHasDragAnchor) {
    NSWindow *window = marker_window(markerKey, NO);
    gDragAnchor = window.frame.origin;
    gHasDragAnchor = window != nil;
  }
  if (mode != 4)
    gHasDragAnchor = NO;
  gScrollDirection = strcmp(name, "scroll up") == 0      ? 1
                     : strcmp(name, "scroll down") == 0  ? 2
                     : strcmp(name, "scroll left") == 0  ? 3
                     : strcmp(name, "scroll right") == 0 ? 4
                                                         : 0;
  gMode = mode;
  if (mode == 1 || mode == 2) {
    start_pulse();
  } else {
    stop_pulse();
  }
  // Only repaint/raise if the cursor is already positioned — a mode set before
  // the first `set` must NOT flash the cursor at (0,0); it applies once
  // positioned.
  NSWindow *window = marker_window(markerKey, NO);
  NSView *view = markerKey == nil ? gPointerView : gMarkerViews[markerKey];
  if (window != nil && (markerKey != nil || gShown)) {
    [window orderFrontRegardless];
    [view setNeedsDisplay:YES];
    refresh_label(markerKey, window.frame.origin);
  }
}

// Cua Driver palette: session fill (Cua blue unless `--color RRGGBB` gives this
// cursor's own colour), white ink, a dark edge cut from the fill, and the
// effect colour (fill lifted 45% toward white) used for the press ripple.
static CGFloat gFill[3] = {94.0 / 255.0, 192.0 / 255.0, 232.0 / 255.0};

static NSColor *cua_fill(CGFloat alpha) {
  return [NSColor colorWithSRGBRed:gFill[0]
                             green:gFill[1]
                              blue:gFill[2]
                             alpha:alpha];
}

static NSColor *cua_ink(CGFloat alpha) {
  return [NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:alpha];
}

static NSColor *cursor_edge(CGFloat alpha) {
  return [NSColor colorWithSRGBRed:gFill[0] * 0.22
                             green:gFill[1] * 0.22
                              blue:gFill[2] * 0.22
                             alpha:alpha];
}

static NSColor *cua_effect(CGFloat alpha) {
  return [NSColor colorWithSRGBRed:gFill[0] + (1.0 - gFill[0]) * 0.45
                             green:gFill[1] + (1.0 - gFill[1]) * 0.45
                              blue:gFill[2] + (1.0 - gFill[2]) * 0.45
                             alpha:alpha];
}

// Badges (the window frame's and the cursor's purpose label) carry white text,
// which needs the fill darkened to read on every cursor colour (yellow
// included).
static NSColor *badge_fill(void) {
  return [NSColor colorWithSRGBRed:gFill[0] * 0.55
                             green:gFill[1] * 0.55
                              blue:gFill[2] * 0.55
                             alpha:0.95];
}

static NSDictionary *badge_text_attributes(void) {
  return @{
    NSFontAttributeName : [NSFont systemFontOfSize:11.0
                                            weight:NSFontWeightSemibold],
    NSForegroundColorAttributeName : NSColor.whiteColor
  };
}

// `--color RRGGBB`: exactly six hex digits, else the default stays.
static void set_fill_from_hex(const char *hex) {
  if (strlen(hex) != 6) {
    return;
  }
  for (int i = 0; i < 6; i++) {
    if (!isxdigit((unsigned char)hex[i])) {
      return;
    }
  }
  unsigned long value = strtoul(hex, NULL, 16);
  gFill[0] = (CGFloat)((value >> 16) & 0xff) / 255.0;
  gFill[1] = (CGFloat)((value >> 8) & 0xff) / 255.0;
  gFill[2] = (CGFloat)(value & 0xff) / 255.0;
}

// Piecewise keyframe track {frame, value}, smoothstepped between keys (Cua
// eases every key).
typedef struct {
  CGFloat frame;
  CGFloat value;
} Keyframe;

static CGFloat keyframe_value(const Keyframe *keys, int count, CGFloat frame) {
  if (frame <= keys[0].frame) {
    return keys[0].value;
  }
  for (int i = 1; i < count; i++) {
    if (frame <= keys[i].frame) {
      CGFloat t =
          (frame - keys[i - 1].frame) / (keys[i].frame - keys[i - 1].frame);
      t = t * t * (3.0 - 2.0 * t);
      return keys[i - 1].value + (keys[i].value - keys[i - 1].value) * t;
    }
  }
  return keys[count - 1].value;
}

static NSBezierPath *round_path(void) {
  NSBezierPath *path = [NSBezierPath bezierPath];
  path.lineJoinStyle = NSLineJoinStyleRound;
  path.lineCapStyle = NSLineCapStyleRound;
  return path;
}

// The arrow outline: Cua's CURSOR_PATH, rows of {vertex, in-tangent,
// out-tangent} (tangents relative).
static NSBezierPath *arrow_path(void) {
  static NSBezierPath *path = nil;
  if (path != nil) {
    return path;
  }
  static const CGFloat v[8][6] = {
      {55, 30, 0, 0, -7, -2}, {43, 41, -1, -8, 0, 0}, {64, 98, 0, 0, 3, 8},
      {77, 99, -4, 7, 0, 0},  {86, 79, 0, 0, 2, -4},  {95, 70, -4, 2, 0, 0},
      {108, 63, 0, 0, 7, -4}, {107, 50, 7, 3, 0, 0},
  };
  path = round_path();
  [path moveToPoint:NSMakePoint(v[0][0], v[0][1])];
  for (int i = 0; i < 8; i++) {
    int n = (i + 1) % 8;
    [path curveToPoint:NSMakePoint(v[n][0], v[n][1])
         controlPoint1:NSMakePoint(v[i][0] + v[i][4], v[i][1] + v[i][5])
         controlPoint2:NSMakePoint(v[n][0] + v[n][2], v[n][1] + v[n][3])];
  }
  [path closePath];
  return path;
}

static NSBezierPath *segments_path(const CGFloat (*points)[2], const int *runs,
                                   int runCount) {
  NSBezierPath *path = round_path();
  int index = 0;
  for (int r = 0; r < runCount; r++) {
    [path moveToPoint:NSMakePoint(points[index][0], points[index][1])];
    for (int i = 1; i < runs[r]; i++) {
      [path
          lineToPoint:NSMakePoint(points[index + i][0], points[index + i][1])];
    }
    index += runs[r];
  }
  return path;
}

// action_click: three short rays fanning out from the upper-left of the tip.
static NSBezierPath *click_rays_path(void) {
  static NSBezierPath *path = nil;
  if (path == nil) {
    static const CGFloat points[6][2] = {{35, 20}, {34, 11}, {27, 25},
                                         {19, 19}, {25, 34}, {15, 34}};
    static const int runs[3] = {2, 2, 2};
    path = segments_path(points, runs, 3);
  }
  return path;
}

// action_scroll: up and down chevrons to the left of the arrow.
static NSBezierPath *scroll_chevrons_path(void) {
  static NSBezierPath *path = nil;
  if (path == nil) {
    static const CGFloat points[6][2] = {{23, 31}, {31, 22}, {39, 31},
                                         {23, 49}, {31, 58}, {39, 49}};
    static const int runs[2] = {3, 3};
    path = segments_path(points, runs, 2);
  }
  return path;
}

// action_observe: two concentric "looking" arcs above-left of the tip.
static NSBezierPath *observe_arcs_path(void) {
  static NSBezierPath *path = nil;
  if (path == nil) {
    path = round_path();
    [path moveToPoint:NSMakePoint(38, 28)];
    [path curveToPoint:NSMakePoint(20, 49)
         controlPoint1:NSMakePoint(27, 29)
         controlPoint2:NSMakePoint(20, 38)];
    [path moveToPoint:NSMakePoint(42, 19)];
    [path curveToPoint:NSMakePoint(11, 51)
         controlPoint1:NSMakePoint(23, 19)
         controlPoint2:NSMakePoint(11, 33)];
  }
  return path;
}

static void stroke_path(NSBezierPath *path, CGFloat width, NSColor *color) {
  [path setLineWidth:width];
  [color setStroke];
  [path stroke];
}

// The keyboard cue stands in for the arrow while the keyboard acts: a
// keyboard badge hanging below and right of the hotspot, where the arrow's
// body would be, and a dot on the hotspot itself, the point the keys go to.
// In view points (top-left origin), not on the theme canvas.
static const CGFloat kKeyboardBadgeX = 6.0;
static const CGFloat kKeyboardBadgeY = 4.0;
static const CGFloat kKeyboardBadgeWidth = 32.0;
static const CGFloat kKeyboardBadgeHeight = 20.0;

// A shape in the cursor's own look: its fill inside a white outline with a
// dark edge, readable on any background.
static void draw_cursor_shape(NSBezierPath *shape) {
  [cua_fill(1.0) setFill];
  [shape fill];
  stroke_path(shape, 3.0, cursor_edge(1.0));
  stroke_path(shape, 1.5, cua_ink(1.0));
}

// `flash` (0..1) lights the badge up for one key press.
static void draw_keyboard_cue(CGFloat flash) {
  NSRect body = NSMakeRect(kHotspotX + kKeyboardBadgeX,
                           kHotspotY + kKeyboardBadgeY, kKeyboardBadgeWidth,
                           kKeyboardBadgeHeight);
  NSBezierPath *badge = [NSBezierPath bezierPathWithRoundedRect:body
                                                        xRadius:5.0
                                                        yRadius:5.0];
  draw_cursor_shape(badge);
  // Three rows of keys, the last one with the space bar.
  static const CGFloat pad = 4.0;
  static const CGFloat keyWidth = 3.6;
  static const CGFloat keyHeight = 3.0;
  static const CGFloat gap = 1.5;
  NSBezierPath *keys = [NSBezierPath bezierPath];
  for (int row = 0; row < 3; row++) {
    CGFloat y = NSMinY(body) + pad + row * (keyHeight + gap);
    for (int key = 0; key < 5; key++) {
      // The space bar takes the place of the three middle keys.
      int span = row == 2 && key == 1 ? 3 : 1;
      NSRect cap = NSMakeRect(NSMinX(body) + pad + key * (keyWidth + gap), y,
                              span * keyWidth + (span - 1) * gap, keyHeight);
      [keys appendBezierPathWithRoundedRect:cap xRadius:0.8 yRadius:0.8];
      key += span - 1;
    }
  }
  [cua_ink(1.0) setFill];
  [keys fill];
  if (flash > 0.001) {
    [cua_ink(0.5 * flash) setFill];
    [badge fill];
  }
  draw_cursor_shape([NSBezierPath
      bezierPathWithOvalInRect:NSMakeRect(kHotspotX - 3.0, kHotspotY - 3.0, 6.0,
                                          6.0)]);
}

// cursor_layers: eight widening, fading Cua-blue glow strokes under a blue body
// with a white outline.
static void draw_arrow(CGFloat glowBoost) {
  static const CGFloat glow[8][2] = {{44, 2.0}, {36, 2.4}, {29, 3.0}, {23, 3.8},
                                     {18, 4.8}, {14, 6.0}, {10, 7.5}, {7, 9.5}};
  NSBezierPath *path = arrow_path();
  for (int i = 0; i < 8; i++) {
    stroke_path(path, glow[i][0],
                cua_fill(fmin(1.0, glow[i][1] / 100.0 * glowBoost)));
  }
  [cua_fill(1.0) setFill];
  [path fill];
  stroke_path(path, 9.0, cursor_edge(1.0));
  stroke_path(path, 5.0, cua_ink(1.0));
}

// cue_layers: a layer (anchor 64,64 placed at px,py, scaled) of glow strokes, a
// white outline, then a blue core.
static void draw_cue(CGContextRef ctx, NSBezierPath *geometry, CGFloat px,
                     CGFloat py, CGFloat scale, CGFloat alpha) {
  if (alpha <= 0.001) {
    return;
  }
  static const CGFloat glow[4][2] = {{13, 2.4}, {9, 3.1}, {6, 4.0}, {3, 5.2}};
  const CGFloat width = 4.0;
  CGContextSaveGState(ctx);
  CGContextTranslateCTM(ctx, px, py);
  CGContextScaleCTM(ctx, scale, scale);
  CGContextTranslateCTM(ctx, -64.0, -64.0);
  for (int i = 0; i < 4; i++) {
    stroke_path(geometry, width + glow[i][0],
                cua_fill(alpha * glow[i][1] / 100.0));
  }
  stroke_path(geometry, width + 3.5, cursor_edge(alpha));
  stroke_path(geometry, width + 1.5, cua_ink(alpha));
  stroke_path(geometry, width - 1.0, cua_fill(alpha));
  CGContextRestoreGState(ctx);
}

static NSBezierPath *drag_anchor_path(void) {
  NSBezierPath *path = round_path();
  [path moveToPoint:NSMakePoint(31, 23)];
  [path lineToPoint:NSMakePoint(38, 30)];
  [path lineToPoint:NSMakePoint(31, 37)];
  [path lineToPoint:NSMakePoint(24, 30)];
  [path closePath];
  return path;
}

@implementation OverlayPointerView
- (BOOL)isFlipped {
  return YES;
}
- (void)drawRect:(NSRect)dirtyRect {
  (void)dirtyRect;
  int mode =
      self.markerKey == nil ? gMode : [gMarkerModes[self.markerKey] intValue];
  if (mode == 3) {
    // No arrow and no click rays: nothing here says "pointer".
    double keyAge =
        [NSDate timeIntervalSinceReferenceDate] -
        (self.markerKey == nil ? gKeyPressStart : self.keyPressStart);
    static const Keyframe flash[4] = {{0, 0}, {3, 1}, {5, 1}, {8, 0}};
    draw_keyboard_cue(keyAge >= 0.0 && keyAge < kKeyPressDuration
                          ? keyframe_value(flash, 4, keyAge * 30.0)
                          : 0.0);
    return;
  }
  CGContextRef ctx = NSGraphicsContext.currentContext.CGContext;
  CGContextSaveGState(ctx);
  // Theme canvas -> view: the canvas tip lands on the window hotspot.
  CGFloat artScale = kThemeDisplaySize / kThemeCanvas;
  CGContextTranslateCTM(ctx, kHotspotX, kHotspotY);
  CGContextScaleCTM(ctx, artScale, artScale);
  CGContextTranslateCTM(ctx, -kThemeTipX, -kThemeTipY);

  NSInteger scrollDirection =
      self.markerKey == nil ? gScrollDirection : self.scrollDirection;
  BOOL clicking =
      self.markerKey == nil ? gRippleTimer != nil : self.clickStart > 0.0;
  double click = self.markerKey == nil
                     ? gRipple
                     : fmin(1.0, ([NSDate timeIntervalSinceReferenceDate] -
                                  self.clickStart) /
                                     kClickDuration);
  double pulse = self.markerKey == nil ? gPulse : self.pulse;
  CGFloat clickFrame = click * 20.0;
  CGFloat loopFrame = pulse * 48.0;
  CGFloat breathe = (mode == 2) ? (0.5 - 0.5 * cos(pulse * 2.0 * M_PI)) : 0.0;

  // Press squish (Cua: 100% -> 93% -> 103% -> 100%), pivoting on the tip so it
  // never leaves the target.
  static const Keyframe squish[4] = {
      {0, 1.0}, {7, 0.93}, {12, 1.03}, {20, 1.0}};
  CGFloat bodyScale = clicking ? keyframe_value(squish, 4, clickFrame) : 1.0;
  CGContextSaveGState(ctx);
  CGContextTranslateCTM(ctx, kThemeTipX, kThemeTipY);
  CGContextRotateCTM(ctx, (self.markerKey == nil ? gHeading : self.heading) -
                              M_PI_4);
  CGContextScaleCTM(ctx, bodyScale, bodyScale);
  CGContextTranslateCTM(ctx, -kThemeTipX, -kThemeTipY);
  draw_arrow(1.0 + 1.6 * breathe);
  CGContextRestoreGState(ctx);

  if (mode == 1) {
    static const Keyframe y[3] = {{0, 68}, {24, 60}, {48, 68}};
    static const Keyframe a[3] = {{0, 0.42}, {24, 1.0}, {48, 0.42}};
    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, 31, 40);
    if (scrollDirection == 2 || scrollDirection == 4)
      CGContextScaleCTM(ctx, -1, -1);
    if (scrollDirection == 3)
      CGContextRotateCTM(ctx, -M_PI_2);
    if (scrollDirection == 4)
      CGContextRotateCTM(ctx, M_PI_2);
    CGContextTranslateCTM(ctx, -31, -40);
    draw_cue(ctx, scroll_chevrons_path(), 59, keyframe_value(y, 3, loopFrame),
             1.0, keyframe_value(a, 3, loopFrame));
    CGContextRestoreGState(ctx);
  } else if (mode == 2) {
    static const Keyframe s[3] = {{0, 0.88}, {24, 1.0}, {48, 1.08}};
    static const Keyframe a[5] = {{0, 0}, {7, 1}, {34, 1}, {44, 0}, {48, 0}};
    draw_cue(ctx, observe_arcs_path(), 72, 54, keyframe_value(s, 3, loopFrame),
             keyframe_value(a, 5, loopFrame));
  } else if (mode == 4) {
    draw_cue(ctx, click_rays_path(), 74, 67, 1.0, 1.0);
    NSBezierPath *line = round_path();
    NSWindow *window = self.window;
    NSPoint anchor = self.markerKey == nil ? gDragAnchor : self.dragAnchor;
    BOOL hasAnchor =
        self.markerKey == nil ? gHasDragAnchor : self.hasDragAnchor;
    if (hasAnchor && window != nil) {
      CGFloat scale = kThemeDisplaySize / kThemeCanvas;
      NSPoint current = window.frame.origin;
      CGFloat ax = kHotspotX + (anchor.x - current.x) / scale;
      CGFloat ay = kOverlaySize - kHotspotY - (anchor.y - current.y) / scale;
      [line moveToPoint:NSMakePoint(ax, ay)];
      [line lineToPoint:NSMakePoint(kThemeTipX, kThemeTipY)];
      draw_cue(ctx, line, 0, 0, 1.0, 0.9);
      draw_cue(ctx, drag_anchor_path(), ax, ay, 1.0, 1.0);
    }
  }
  if (clicking) {
    static const Keyframe s[3] = {{0, 1.1}, {8, 1.3}, {20, 1.5}};
    static const Keyframe a[4] = {{0, 0}, {4, 1}, {11, 1}, {20, 0}};
    draw_cue(ctx, click_rays_path(), 74, 67, keyframe_value(s, 3, clickFrame),
             keyframe_value(a, 4, clickFrame));
  }
  CGContextRestoreGState(ctx);
}
@end

// Background markers never float above the user's work. Each one is stacked
// directly above the frontmost on-screen window of the app it drives, so any
// window the user brings in front of that app also covers its cursor, and a
// target with no on-screen window (hidden, minimized, another Space) hides it.
// `windows` is a front-to-back CGWindowListCopyWindowInfo result.
typedef struct {
  CGWindowID number;
  pid_t owner;
  int layer;
  CGRect bounds;
} WindowEntry;

// One window of that result; NO for an entry without a number, an owner, a
// layer or bounds.
static BOOL window_entry(NSDictionary *info, WindowEntry *entry) {
  NSNumber *owner = info[(__bridge NSString *)kCGWindowOwnerPID];
  NSNumber *layer = info[(__bridge NSString *)kCGWindowLayer];
  NSNumber *number = info[(__bridge NSString *)kCGWindowNumber];
  NSDictionary *boundsInfo = info[(__bridge NSString *)kCGWindowBounds];
  if (![owner isKindOfClass:[NSNumber class]] ||
      ![layer isKindOfClass:[NSNumber class]] ||
      ![number isKindOfClass:[NSNumber class]] ||
      ![boundsInfo isKindOfClass:[NSDictionary class]] ||
      number.unsignedIntValue == kCGNullWindowID ||
      !CGRectMakeWithDictionaryRepresentation(
          (__bridge CFDictionaryRef)boundsInfo, &entry->bounds)) {
    return NO;
  }
  entry->number = (CGWindowID)number.unsignedIntValue;
  entry->owner = (pid_t)owner.intValue;
  entry->layer = layer.intValue;
  return YES;
}

// Whether two windows lie at the same place, to the rounding of a sent rect.
static BOOL same_rect(CGRect a, CGRect b) {
  return fabs(a.origin.x - b.origin.x) <= 2.0 &&
         fabs(a.origin.y - b.origin.y) <= 2.0 &&
         fabs(a.size.width - b.size.width) <= 2.0 &&
         fabs(a.size.height - b.size.height) <= 2.0;
}

// The window a marker of app `pid` is stacked above, in Quartz coordinates
// (top-left origin): the frontmost of the app's normal windows that holds the
// marker's centre, or `frame`, the app's own window frame, where that is in
// front of them there (a frame is already above everything drawn for the
// window it follows, a Save panel's service window included). A window raised
// above the normal ones (a palette, a modal alert, a permission request) counts
// only where it holds the marker and no normal window does: a raised overlay
// lies over the person's windows too, and the marker would follow it there. On
// its way to a raised window the marker rides on the app's window frame. With
// `exactBounds` it is the app's window at exactly `markerRect`: the window a
// frame command means when it names none.
static CGWindowID marker_target_window(NSArray<NSDictionary *> *windows,
                                       pid_t pid, NSRect markerRect,
                                       BOOL exactBounds, CGWindowID frame) {
  if (pid <= 0) {
    return kCGNullWindowID;
  }
  CGPoint centre = CGPointMake(NSMidX(markerRect), NSMidY(markerRect));
  CGWindowID frontmost = kCGNullWindowID;
  CGWindowID raised = kCGNullWindowID;
  CGWindowID framed = kCGNullWindowID;
  for (NSDictionary *info in windows) {
    WindowEntry window;
    if (!window_entry(info, &window)) {
      continue;
    }
    if (!exactBounds && frame != kCGNullWindowID && window.number == frame) {
      if (CGRectContainsPoint(window.bounds, centre)) {
        return frame;
      }
      framed = frame;
    }
    if (window.owner != pid || window.layer < 0) {
      continue;
    }
    if (window.layer > 0) {
      if (raised == kCGNullWindowID &&
          CGRectContainsPoint(window.bounds, centre)) {
        raised = window.number;
      }
      continue;
    }
    if (exactBounds) {
      if (same_rect(window.bounds, NSRectToCGRect(markerRect))) {
        return window.number;
      }
      continue;
    }
    if (frontmost == kCGNullWindowID) {
      frontmost = window.number;
    }
    if (CGRectContainsPoint(window.bounds, centre)) {
      return window.number;
    }
  }
  if (exactBounds) {
    return kCGNullWindowID;
  }
  if (raised != kCGNullWindowID) {
    return raised;
  }
  return frontmost != kCGNullWindowID ? frontmost : framed;
}

// The level a marker takes to sit right above window `number`: that window's.
static int marker_level(NSArray<NSDictionary *> *windows, CGWindowID number) {
  for (NSDictionary *info in windows) {
    WindowEntry window;
    if (window_entry(info, &window) && window.number == number) {
      return window.layer;
    }
  }
  return NSNormalWindowLevel;
}

// Whether process `owner` draws windows for app `app`. AppKit's Save and Open
// panels are drawn by a service process of the app's, in a window of the
// service's lying exactly over the app's panel window.
typedef BOOL (*DrawsFor)(pid_t owner, pid_t app);

extern pid_t responsibility_get_pid_responsible_for_pid(pid_t pid);

static BOOL draws_for(pid_t owner, pid_t app) {
  return responsibility_get_pid_responsible_for_pid(owner) == app;
}

// Where a frame belongs now.
typedef struct {
  BOOL onScreen;    // the window it follows is on screen
  CGRect bounds;    // that window's bounds now (Quartz, top-left origin)
  CGWindowID above; // the window the frame is stacked directly above
  int level;        // that window's level
  BOOL inPlace;     // the frame already sits there
} FrameFollow;

// A frame is stacked directly above the window it follows, and above the
// windows another process draws for that window's app exactly over it: so a
// Save panel wears its border on top of the service's window, not under it.
// The frame is in place while nothing but overlay windows (cursors, labels,
// other frames) lies between it and that window. Those are told by `overlay`,
// the overlay's process name, so another session's overlay counts too: two
// frames on one window would otherwise each move above the other on every
// tick. `frame` is the frame's own window number.
static FrameFollow frame_follow(NSArray<NSDictionary *> *windows,
                                CGWindowID followed, CGWindowID frame,
                                NSString *overlay, DrawsFor drawsFor) {
  FrameFollow follow = {NO, CGRectZero, kCGNullWindowID, 0, NO};
  WindowEntry target;
  NSUInteger index = 0;
  while (index < windows.count &&
         !(window_entry(windows[index], &target) &&
           target.number == followed)) {
    index++;
  }
  if (followed == kCGNullWindowID || index == windows.count) {
    return follow;
  }
  follow.onScreen = YES;
  follow.bounds = target.bounds;
  follow.above = target.number;
  follow.level = target.layer;
  while (index-- > 0) {
    WindowEntry front;
    if (!window_entry(windows[index], &front)) {
      continue;
    }
    NSString *owner = windows[index][(__bridge NSString *)kCGWindowOwnerName];
    if (front.number == frame) {
      follow.inPlace = YES;
    } else if ([owner isKindOfClass:[NSString class]] &&
               [owner isEqualToString:overlay]) {
      continue;
    } else if (front.owner != target.owner &&
               same_rect(front.bounds, target.bounds) &&
               drawsFor(front.owner, target.owner)) {
      follow.above = front.number;
      follow.level = front.layer;
      follow.inPlace = NO;
    } else {
      break;
    }
  }
  return follow;
}

// A cursor or highlight window's rect in Quartz coordinates.
static NSRect marker_quartz_rect(NSWindow *window) {
  NSRect frame = window.frame;
  return NSMakeRect(frame.origin.x,
                    primary_screen_height() - NSMaxY(frame), frame.size.width,
                    frame.size.height);
}

static void stack_marker_window(NSWindow *window, NSNumber *key,
                                NSArray<NSDictionary *> *windows) {
  if (window == nil || key == nil) {
    return;
  }
  NSWindow *frame = gMarkerFrames[key];
  CGWindowID frameNumber =
      frame.isVisible ? (CGWindowID)frame.windowNumber : kCGNullWindowID;
  CGWindowID target =
      marker_target_window(windows, (pid_t)key.intValue,
                           marker_quartz_rect(window), NO, frameNumber);
  if (target == kCGNullWindowID) {
    [window orderOut:nil];
    return;
  }
  // Stacked just above the window the agent works in: visible exactly where
  // that window is, and covered with it by whatever the person keeps in front.
  [window setLevel:target == frameNumber ? frame.level
                                         : marker_level(windows, target)];
  [window orderWindow:NSWindowAbove relativeTo:(NSInteger)target];
}

static NSArray<NSDictionary *> *onscreen_windows(void) {
  return CFBridgingRelease(CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID));
}

static void stack_marker(NSWindow *window, NSNumber *key) {
  stack_marker_window(window, key, onscreen_windows());
}

// The user can raise, hide or move the target app at any time; re-stack every
// marker and per-app highlight so each stays just above its own app.
static void restack_markers(void) {
  if (gMarkerWindows.count == 0 && gMarkerHighlights.count == 0 &&
      gMarkerRegions.count == 0) {
    return;
  }
  NSArray<NSDictionary *> *windows = onscreen_windows();
  // Only markers on screen are restacked: a marker window created ahead of its
  // first position (a mode change) would otherwise appear at the screen origin.
  for (NSNumber *key in gMarkerHighlights.allKeys) {
    if (gMarkerHighlights[key].isVisible)
      stack_marker_window(gMarkerHighlights[key], key, windows);
  }
  for (NSNumber *key in gMarkerRegions.allKeys) {
    if (gMarkerRegions[key].isVisible)
      stack_marker_window(gMarkerRegions[key], key, windows);
  }
  for (NSNumber *key in gMarkerWindows.allKeys) {
    if (gMarkerWindows[key].isVisible)
      stack_marker_window(gMarkerWindows[key], key, windows);
  }
}

// Puts the frame of `key` on the window it follows, as that window is now:
// its bounds, its level, and directly above it in the stack. The frame is
// hidden only while that window is off the screen (closed, minimized, on
// another Space). YES when the frame was ordered.
static BOOL place_frame(NSNumber *key, NSArray<NSDictionary *> *windows) {
  NSWindow *window = gMarkerFrames[key];
  FrameFollow at =
      frame_follow(windows, gMarkerFrameWindowIds[key].unsignedIntValue,
                   (CGWindowID)window.windowNumber,
                   NSProcessInfo.processInfo.processName, draws_for);
  if (!at.onScreen) {
    [window orderOut:nil];
    return NO;
  }
  NSRect frame = NSMakeRect(
      at.bounds.origin.x, primary_screen_height() - CGRectGetMaxY(at.bounds),
      at.bounds.size.width, at.bounds.size.height + kFrameBadgeRise);
  if (!NSEqualRects(window.frame, frame)) {
    [window setFrame:frame display:YES];
    [window.contentView setNeedsDisplay:YES];
  }
  if (at.inPlace) {
    return NO;
  }
  [window setLevel:at.level];
  [window orderWindow:NSWindowAbove relativeTo:(NSInteger)at.above];
  return YES;
}

// One tick: every frame goes where its window is now. A cursor rides on its
// app's frame, so the cursors are stacked again once a frame was ordered.
static void follow_frames(void) {
  if (gMarkerFrames.count == 0) {
    [gFrameFollowTimer invalidate];
    gFrameFollowTimer = nil;
    return;
  }
  NSArray<NSDictionary *> *windows = onscreen_windows();
  BOOL ordered = NO;
  for (NSNumber *key in gMarkerFrames.allKeys) {
    ordered = place_frame(key, windows) || ordered;
  }
  if (ordered) {
    restack_markers();
  }
}

// AppKit marker objects are created and accessed only from the main queue.
static NSWindow *marker_window(NSNumber *key, BOOL create) {
  if (key == nil) {
    return gWindow;
  }
  NSWindow *window = gMarkerWindows[key];
  if (window != nil || !create) {
    return window;
  }
  NSRect frame = NSMakeRect(0, 0, kOverlaySize, kOverlaySize);
  window = [[NSWindow alloc] initWithContentRect:frame
                                       styleMask:NSWindowStyleMaskBorderless
                                         backing:NSBackingStoreBuffered
                                           defer:NO];
  [window setOpaque:NO];
  [window setBackgroundColor:[NSColor clearColor]];
  [window setHasShadow:NO];
  [window setIgnoresMouseEvents:YES];
  [window setLevel:NSNormalWindowLevel];
  [window setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                                NSWindowCollectionBehaviorStationary |
                                NSWindowCollectionBehaviorIgnoresCycle |
                                NSWindowCollectionBehaviorFullScreenAuxiliary];
  OverlayPointerView *view = [[OverlayPointerView alloc] initWithFrame:frame];
  view.markerKey = key;
  view.heading = M_PI_4;
  [window setContentView:view];
  gMarkerWindows[key] = window;
  gMarkerViews[key] = view;
  return window;
}

// Press ripple: an expanding ring in the Cua effect colour, centred on the
// arrow tip.
@interface RippleView : NSView
@end

@implementation RippleView
- (void)drawRect:(NSRect)dirtyRect {
  (void)dirtyRect;
  NSRect bounds = self.bounds;
  CGFloat progress = fmin(1.0, gRipple * 1.6);
  CGFloat eased = 1.0 - pow(1.0 - progress, 3.0);
  CGFloat radius = 4.0 + (NSWidth(bounds) / 2.0 - 6.0) * eased;
  NSRect ring = NSMakeRect(NSMidX(bounds) - radius, NSMidY(bounds) - radius,
                           radius * 2.0, radius * 2.0);
  NSBezierPath *path = [NSBezierPath bezierPathWithOvalInRect:ring];
  stroke_path(path, 2.5, cua_effect(0.95 * (1.0 - progress)));
}
@end

// Tip of the arrow, in Cocoa screen coordinates, for a pointer window at
// `windowOrigin`.
static NSPoint tip_for_origin(NSPoint windowOrigin) {
  return NSMakePoint(windowOrigin.x + kHotspotX,
                     windowOrigin.y + kOverlaySize - kHotspotY);
}

static void start_ripple(NSPoint windowOrigin) {
  if (gRippleWindow == nil) {
    return;
  }
  NSPoint tip = tip_for_origin(windowOrigin);
  [gRippleWindow setFrameOrigin:NSMakePoint(tip.x - kRippleSize / 2.0,
                                            tip.y - kRippleSize / 2.0)];
  [gRippleWindow orderFrontRegardless];
  // Keep the arrow above its own ripple.
  [gWindow orderFrontRegardless];
  if (gRippleTimer != nil) {
    [gRippleTimer invalidate];
    gRippleTimer = nil;
  }
  gRipple = 0.0;
  NSTimeInterval start = [NSDate timeIntervalSinceReferenceDate];
  gRippleTimer = [NSTimer
      scheduledTimerWithTimeInterval:1.0 / 60.0
                             repeats:YES
                               block:^(NSTimer *timer) {
                                 gRipple =
                                     ([NSDate timeIntervalSinceReferenceDate] -
                                      start) /
                                     kClickDuration;
                                 if (gRipple >= 1.0) {
                                   gRipple = 1.0;
                                   [gRippleWindow orderOut:nil];
                                   [timer invalidate];
                                   if (gRippleTimer == timer) {
                                     gRippleTimer = nil;
                                   }
                                   [gPointerView setNeedsDisplay:YES];
                                   return;
                                 }
                                 [gRippleWindow.contentView
                                     setNeedsDisplay:YES];
                                 [gPointerView setNeedsDisplay:YES];
                               }];
}

@interface HighlightView : NSView
@end

@implementation HighlightView
- (void)drawRect:(NSRect)dirtyRect {
  (void)dirtyRect;
  NSRect inset = NSInsetRect(self.bounds, 3.0, 3.0);
  NSBezierPath *outline = [NSBezierPath bezierPathWithRoundedRect:inset
                                                          xRadius:12.0
                                                          yRadius:12.0];
  [outline setLineWidth:5.0];
  [cua_fill(0.9) setStroke];
  [outline stroke];
}
@end

// Reading region geometry. The region window is padded on every side so the
// glow around the brackets is not clipped by its edges.
static const CGFloat kRegionPad = 6.0;
static const CGFloat kRegionLine = 1.5;
// Phases of one region, in seconds from its `region` command: it glides from
// the last region over kRegionMove, fades in over kRegionFadeIn, starts
// fading out at kRegionHold and is gone kRegionFadeOut later.
static const NSTimeInterval kRegionMove = 0.28;
static const NSTimeInterval kRegionFadeIn = 0.15;
static const NSTimeInterval kRegionHold = 1.6;
static const NSTimeInterval kRegionFadeOut = 0.45;

// The bracket outline of a region drawn into `bounds` (the padded window):
// a faint full outline and wash say "this part", and four corner brackets in
// the cursor's colour with a soft glow carry the eye. Clearly lighter than the
// window's 3 pt border.
static void draw_reading_region(NSRect bounds) {
  NSRect r = NSInsetRect(bounds, kRegionPad, kRegionPad);
  CGFloat shorter = fmin(NSWidth(r), NSHeight(r));
  if (shorter <= 0.0) {
    return;
  }
  CGFloat radius = fmin(8.0, shorter / 4.0);
  NSBezierPath *outline = [NSBezierPath bezierPathWithRoundedRect:r
                                                          xRadius:radius
                                                          yRadius:radius];
  [cua_fill(0.06) setFill];
  [outline fill];
  [outline setLineWidth:1.0];
  [cua_fill(0.28) setStroke];
  [outline stroke];
  CGFloat arm = fmax(radius, fmin(18.0, shorter / 3.0));
  NSBezierPath *brackets = [NSBezierPath bezierPath];
  CGFloat minX = NSMinX(r), maxX = NSMaxX(r), minY = NSMinY(r),
          maxY = NSMaxY(r);
  [brackets moveToPoint:NSMakePoint(minX, minY + arm)];
  [brackets appendBezierPathWithArcFromPoint:NSMakePoint(minX, minY)
                                     toPoint:NSMakePoint(minX + arm, minY)
                                      radius:radius];
  [brackets lineToPoint:NSMakePoint(minX + arm, minY)];
  [brackets moveToPoint:NSMakePoint(maxX - arm, minY)];
  [brackets appendBezierPathWithArcFromPoint:NSMakePoint(maxX, minY)
                                     toPoint:NSMakePoint(maxX, minY + arm)
                                      radius:radius];
  [brackets lineToPoint:NSMakePoint(maxX, minY + arm)];
  [brackets moveToPoint:NSMakePoint(maxX, maxY - arm)];
  [brackets appendBezierPathWithArcFromPoint:NSMakePoint(maxX, maxY)
                                     toPoint:NSMakePoint(maxX - arm, maxY)
                                      radius:radius];
  [brackets lineToPoint:NSMakePoint(maxX - arm, maxY)];
  [brackets moveToPoint:NSMakePoint(minX + arm, maxY)];
  [brackets appendBezierPathWithArcFromPoint:NSMakePoint(minX, maxY)
                                     toPoint:NSMakePoint(minX, maxY - arm)
                                      radius:radius];
  [brackets lineToPoint:NSMakePoint(minX, maxY - arm)];
  [brackets setLineWidth:kRegionLine];
  [brackets setLineCapStyle:NSLineCapStyleRound];
  [NSGraphicsContext saveGraphicsState];
  NSShadow *glow = [[NSShadow alloc] init];
  glow.shadowColor = cua_fill(0.7);
  glow.shadowBlurRadius = 4.0;
  glow.shadowOffset = NSZeroSize;
  [glow set];
  [cua_fill(0.95) setStroke];
  [brackets stroke];
  [NSGraphicsContext restoreGraphicsState];
}

@interface RegionView : NSView
@end

@implementation RegionView
- (void)drawRect:(NSRect)dirtyRect {
  (void)dirtyRect;
  draw_reading_region(self.bounds);
}
@end

// How far the badge rises above the window's top edge; the frame window is
// that much taller than the window it marks.

@interface FrameView : NSView
@end

@implementation FrameView
- (void)drawRect:(NSRect)dirtyRect {
  (void)dirtyRect;
  NSColor *accent = cua_fill(0.9);
  NSRect marked = NSMakeRect(0, 0, NSWidth(self.bounds),
                             NSHeight(self.bounds) - kFrameBadgeRise);
  NSBezierPath *outline =
      [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(marked, 1.5, 1.5)
                                      xRadius:10.0
                                      yRadius:10.0];
  [outline setLineWidth:3.0];
  [accent setStroke];
  [outline stroke];
  NSDictionary *attributes = badge_text_attributes();
  NSString *label = @"OpenCUA";
  NSSize text = [label sizeWithAttributes:attributes];
  CGFloat height = 2.0 * kFrameBadgeRise;
  CGFloat width = text.width + 28.0;
  // The badge sits across the top edge near the right corner, clear of the
  // traffic lights and over as little of the window's own content as it can.
  NSRect pill = NSMakeRect(NSMaxX(marked) - width - 14.0,
                           NSMaxY(marked) - kFrameBadgeRise, width, height);
  [badge_fill() setFill];
  [[NSBezierPath bezierPathWithRoundedRect:pill
                                   xRadius:height / 2.0
                                   yRadius:height / 2.0] fill];
  [NSColor.whiteColor setFill];
  [[NSBezierPath
      bezierPathWithOvalInRect:NSMakeRect(NSMinX(pill) + 9.0,
                                          NSMidY(pill) - 3.0, 6.0, 6.0)] fill];
  [label drawAtPoint:NSMakePoint(NSMinX(pill) + 19.0,
                                 NSMidY(pill) - text.height / 2.0)
      withAttributes:attributes];
}
@end

// A cursor's purpose (`label <text>`) rides beside its arrow as a badge pill,
// in a child window of the cursor window so it follows every glide.
static const NSUInteger kLabelCharacters = 48;
static const CGFloat kLabelHeight = 20.0;
static const CGFloat kLabelPadding = 8.0;
// The pill starts this far right of the arrow tip, clear of the arrow, with
// its top this far below the tip.
static const CGFloat kLabelGap = 18.0;
static const CGFloat kLabelDrop = 4.0;

// Beside the keyboard cue the pill starts past the badge, in line with it.
static CGFloat label_gap(int mode) {
  return mode == 3 ? kKeyboardBadgeX + kKeyboardBadgeWidth + 6.0 : kLabelGap;
}

// Label windows by marker pid; NSNull keys the session's own cursor.
static NSMutableDictionary<id, NSWindow *> *gLabelWindows = nil;

static id label_key(NSNumber *markerKey) {
  return markerKey != nil ? markerKey : (id)NSNull.null;
}

// Control and format characters and runs of whitespace become one space; a
// label longer than kLabelCharacters is cut with an ellipsis. Nil when nothing
// printable is left or the bytes are not UTF-8.
static NSString *label_text(const char *raw) {
  NSString *text = [NSString stringWithUTF8String:raw];
  if (text == nil) {
    return nil;
  }
  NSMutableCharacterSet *separators =
      [NSMutableCharacterSet controlCharacterSet];
  [separators formUnionWithCharacterSet:NSCharacterSet
                                            .whitespaceAndNewlineCharacterSet];
  NSMutableArray<NSString *> *words = [NSMutableArray array];
  for (NSString *word in
       [text componentsSeparatedByCharactersInSet:separators]) {
    if (word.length > 0) {
      [words addObject:word];
    }
  }
  NSString *clean = [words componentsJoinedByString:@" "];
  if (clean.length == 0) {
    return nil;
  }
  __block NSUInteger characters = 0;
  __block NSUInteger cut = clean.length;
  [clean
      enumerateSubstringsInRange:NSMakeRange(0, clean.length)
                         options:
                             NSStringEnumerationByComposedCharacterSequences |
                             NSStringEnumerationSubstringNotRequired
                      usingBlock:^(NSString *substring, NSRange range,
                                   NSRange enclosing, BOOL *stop) {
                        (void)substring;
                        (void)enclosing;
                        characters++;
                        if (characters == kLabelCharacters) {
                          cut = range.location;
                        } else if (characters > kLabelCharacters) {
                          *stop = YES;
                        }
                      }];
  return characters <= kLabelCharacters
             ? clean
             : [[clean substringToIndex:cut] stringByAppendingString:@"…"];
}

@interface LabelView : NSView
@property(nonatomic, copy) NSString *text;
@end

@implementation LabelView
- (void)drawRect:(NSRect)dirtyRect {
  (void)dirtyRect;
  NSRect pill = self.bounds;
  [badge_fill() setFill];
  [[NSBezierPath bezierPathWithRoundedRect:pill
                                   xRadius:NSHeight(pill) / 2.0
                                   yRadius:NSHeight(pill) / 2.0] fill];
  NSDictionary *attributes = badge_text_attributes();
  NSSize text = [self.text sizeWithAttributes:attributes];
  [self.text drawAtPoint:NSMakePoint(kLabelPadding,
                                     (NSHeight(pill) - text.height) / 2.0)
          withAttributes:attributes];
}
@end

static NSSize label_size(NSString *text) {
  NSSize size = [text sizeWithAttributes:badge_text_attributes()];
  return NSMakeSize(ceil(size.width) + 2.0 * kLabelPadding, kLabelHeight);
}

// The pill for an arrow tip (Cocoa coordinates): `gap` right of the tip, clear
// of the cursor, or left of the tip when the right side would run off `screen`
// (empty: no limit).
static NSRect label_rect(NSPoint tip, NSSize size, NSRect screen, CGFloat gap) {
  CGFloat x = tip.x + gap;
  if (!NSIsEmptyRect(screen) && x + size.width > NSMaxX(screen)) {
    x = tip.x - kLabelGap / 2.0 - size.width;
  }
  return NSMakeRect(x, tip.y - kLabelDrop - size.height, size.width,
                    size.height);
}

static NSRect visible_screen_at(NSPoint point) {
  for (NSScreen *screen in NSScreen.screens) {
    if (NSPointInRect(point, screen.frame)) {
      return screen.visibleFrame;
    }
  }
  return NSZeroRect;
}

// Places the label of a cursor whose window is heading to `origin` and shows it
// while that cursor is shown. A child window keeps its offset from its parent,
// so the pill is placed relative to where the cursor window is now and arrives
// with it.
static void refresh_label(NSNumber *markerKey, NSPoint origin) {
  NSWindow *label = gLabelWindows[label_key(markerKey)];
  NSWindow *cursor = marker_window(markerKey, NO);
  if (label == nil || cursor == nil) {
    return;
  }
  NSPoint tip = tip_for_origin(origin);
  int mode = markerKey == nil ? gMode : [gMarkerModes[markerKey] intValue];
  NSRect target = label_rect(tip, label.frame.size, visible_screen_at(tip),
                             label_gap(mode));
  NSPoint now = cursor.frame.origin;
  [label setFrameOrigin:NSMakePoint(NSMinX(target) + now.x - origin.x,
                                    NSMinY(target) + now.y - origin.y)];
  if (!cursor.isVisible) {
    return;
  }
  if (label.parentWindow != cursor) {
    [label.parentWindow removeChildWindow:label];
    [label setLevel:cursor.level];
    [cursor addChildWindow:label ordered:NSWindowAbove];
  }
  [label orderWindow:NSWindowAbove relativeTo:cursor.windowNumber];
}

// `label <text>` names what the cursor is doing; nil text (`label`) clears it.
static void apply_label(NSString *text, NSNumber *markerKey) {
  id key = label_key(markerKey);
  NSWindow *label = gLabelWindows[key];
  if (text == nil) {
    [label.parentWindow removeChildWindow:label];
    [label orderOut:nil];
    [gLabelWindows removeObjectForKey:key];
    return;
  }
  if (label == nil) {
    label = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1, 1)
                                        styleMask:NSWindowStyleMaskBorderless
                                          backing:NSBackingStoreBuffered
                                            defer:NO];
    [label setOpaque:NO];
    [label setBackgroundColor:[NSColor clearColor]];
    [label setHasShadow:NO];
    [label setIgnoresMouseEvents:YES];
    [label setReleasedWhenClosed:NO];
    [label setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                                 NSWindowCollectionBehaviorStationary |
                                 NSWindowCollectionBehaviorIgnoresCycle |
                                 NSWindowCollectionBehaviorFullScreenAuxiliary];
    [label setContentView:[[LabelView alloc]
                              initWithFrame:NSMakeRect(0, 0, 1, 1)]];
    gLabelWindows[key] = label;
  }
  LabelView *view = (LabelView *)label.contentView;
  view.text = text;
  [label setContentSize:label_size(text)];
  [view setNeedsDisplay:YES];
  NSWindow *cursor = marker_window(markerKey, NO);
  if (cursor != nil) {
    refresh_label(markerKey, cursor.frame.origin);
  }
}

static CGFloat primary_screen_height(void) {
  NSArray<NSScreen *> *screens = [NSScreen screens];
  if (screens.count == 0) {
    return 0.0;
  }
  return NSHeight([screens[0] frame]);
}

static void apply_set(double x, double y) {
  NSWindow *window = gWindow;
  if (window == nil) {
    return;
  }
  gGeneration++;
  cancel_trajectory();
  gHeading = M_PI_4;
  CGFloat screenHeight = primary_screen_height();
  // Cocoa window origins are bottom-left; the tip sits kHotspotY below the
  // window's top edge.
  NSPoint target =
      NSMakePoint(x - kHotspotX, screenHeight - y + kHotspotY - kOverlaySize);
  if (!gShown) {
    gShown = YES;
    [window setAlphaValue:0.0];
    [window setFrameOrigin:target];
    [window orderFrontRegardless];
    [NSAnimationContext
        runAnimationGroup:^(NSAnimationContext *context) {
          context.duration = kFadeInDuration;
          [[window animator] setAlphaValue:1.0];
        }
        completionHandler:nil];
    refresh_label(nil, target);
    return;
  }
  [window orderFrontRegardless];
  refresh_label(nil, target);
  if (gScootTimer != nil) {
    [gScootTimer invalidate];
    gScootTimer = nil;
  }
  gScootFrom = window.frame.origin;
  gScootTo = target;
  gScootStart = [NSDate timeIntervalSinceReferenceDate];
  gScootTimer = [NSTimer
      scheduledTimerWithTimeInterval:1.0 / 60.0
                             repeats:YES
                               block:^(NSTimer *timer) {
                                 double progress =
                                     ([NSDate timeIntervalSinceReferenceDate] -
                                      gScootStart) /
                                     kScootDuration;
                                 if (progress > 1.0) {
                                   progress = 1.0;
                                 }
                                 double eased =
                                     progress < 0.5
                                         ? 2.0 * progress * progress
                                         : 1.0 -
                                               pow(-2.0 * progress + 2.0, 2.0) /
                                                   2.0;
                                 [window setFrameOrigin:NSMakePoint(
                                                            gScootFrom.x +
                                                                (gScootTo.x -
                                                                 gScootFrom.x) *
                                                                    eased,
                                                            gScootFrom.y +
                                                                (gScootTo.y -
                                                                 gScootFrom.y) *
                                                                    eased)];
                                 if (progress >= 1.0) {
                                   [timer invalidate];
                                   if (gScootTimer == timer) {
                                     gScootTimer = nil;
                                   }
                                 }
                               }];
}

static void apply_marker_set(double x, double y, NSNumber *markerKey) {
  if (markerKey == nil) {
    return;
  }
  NSWindow *window = marker_window(markerKey, YES);
  if (window == nil || !isfinite(x) || !isfinite(y)) {
    return;
  }
  [gMarkerTimers[markerKey] invalidate];
  [gMarkerTimers removeObjectForKey:markerKey];
  OverlayPointerView *view = (OverlayPointerView *)gMarkerViews[markerKey];
  view.generation++;
  view.arrival = 0.0;
  view.clickStart = 0.0;
  CGFloat screenHeight = primary_screen_height();
  NSPoint target =
      NSMakePoint(x - kHotspotX, screenHeight - y + kHotspotY - kOverlaySize);
  [window setAlphaValue:1.0];
  [window setFrameOrigin:target];
  stack_marker(window, markerKey);
  refresh_label(markerKey, target);
}

static void apply_direct_set(double x, double y) {
  NSWindow *window = gWindow;
  if (window == nil || !isfinite(x) || !isfinite(y)) {
    return;
  }
  CGFloat screenHeight = primary_screen_height();
  NSPoint target =
      NSMakePoint(x - kHotspotX, screenHeight - y + kHotspotY - kOverlaySize);
  gGeneration++;
  cancel_trajectory();
  if (gScootTimer != nil) {
    [gScootTimer invalidate];
    gScootTimer = nil;
  }
  [window setAlphaValue:1.0];
  [window setFrameOrigin:target];
  [window orderFrontRegardless];
  gShown = YES;
  refresh_label(nil, target);
}

static void apply_highlight(double x, double y, double w, double h,
                            NSNumber *key) {
  if (w <= 0.0 || h <= 0.0) {
    return;
  }
  NSWindow *window = key == nil ? gHighlightWindow : gMarkerHighlights[key];
  if (window == nil && key != nil) {
    NSRect frame = NSMakeRect(0, 0, w, h);
    window = [[NSWindow alloc] initWithContentRect:frame
                                         styleMask:NSWindowStyleMaskBorderless
                                           backing:NSBackingStoreBuffered
                                             defer:NO];
    [window setOpaque:NO];
    [window setBackgroundColor:[NSColor clearColor]];
    [window setHasShadow:NO];
    [window setIgnoresMouseEvents:YES];
    [window setLevel:NSNormalWindowLevel];
    [window setCollectionBehavior:gHighlightWindow.collectionBehavior];
    [window setContentView:[[HighlightView alloc] initWithFrame:frame]];
    gMarkerHighlights[key] = window;
  }
  if (window == nil)
    return;
  CGFloat screenHeight = primary_screen_height();
  [window setFrame:NSMakeRect(x, screenHeight - y - h, w, h) display:YES];
  [window.contentView setNeedsDisplay:YES];
  [window setAlphaValue:1.0];
  if (key == nil) {
    [window orderFrontRegardless];
  } else {
    stack_marker(window, key);
  }
  [(key == nil ? gHighlightTimer : gMarkerHighlightTimers[key]) invalidate];
  NSTimeInterval start = [NSDate timeIntervalSinceReferenceDate];
  NSTimer *fade = [NSTimer
      scheduledTimerWithTimeInterval:1.0 / 60.0
                             repeats:YES
                               block:^(NSTimer *timer) {
                                 double progress =
                                     ([NSDate timeIntervalSinceReferenceDate] -
                                      start) /
                                     0.5;
                                 if (progress >= 1.0) {
                                   [window setAlphaValue:0.0];
                                   [window orderOut:nil];
                                   [timer invalidate];
                                   if (key != nil) {
                                     [gMarkerHighlightTimers
                                         removeObjectForKey:key];
                                     [gMarkerHighlights removeObjectForKey:key];
                                   } else if (gHighlightTimer == timer) {
                                     gHighlightTimer = nil;
                                   }
                                   return;
                                 }
                                 [window setAlphaValue:1.0 - progress];
                               }];
  if (key == nil)
    gHighlightTimer = fade;
  else
    gMarkerHighlightTimers[key] = fade;
}

static void remove_region(NSNumber *key) {
  [gMarkerRegionTimers[key] invalidate];
  [gMarkerRegionTimers removeObjectForKey:key];
  [gMarkerRegions[key] orderOut:nil];
  [gMarkerRegions removeObjectForKey:key];
}

static double ease_out_cubic(double t) {
  double clamped = fmin(1.0, fmax(0.0, t));
  return 1.0 - pow(1.0 - clamped, 3.0);
}

// Outline the part (x, y, w, h in global top-left points) of the window the
// agent of `key` reads. A region still showing glides from where it is to the
// new part, so it reads as the eyes moving; a new one fades in in place. Either
// way it fades out on its own after kRegionHold. Reduced motion skips the
// glide.
static void apply_region(double x, double y, double w, double h,
                         NSNumber *key) {
  if (key == nil || w <= 0.0 || h <= 0.0) {
    return;
  }
  NSRect target =
      NSInsetRect(NSMakeRect(x, primary_screen_height() - y - h, w, h),
                  -kRegionPad, -kRegionPad);
  NSWindow *window = gMarkerRegions[key];
  BOOL showing = window != nil && window.isVisible && window.alphaValue > 0.01;
  if (window == nil) {
    window = [[NSWindow alloc] initWithContentRect:target
                                         styleMask:NSWindowStyleMaskBorderless
                                           backing:NSBackingStoreBuffered
                                             defer:NO];
    [window setOpaque:NO];
    [window setBackgroundColor:[NSColor clearColor]];
    [window setHasShadow:NO];
    [window setIgnoresMouseEvents:YES];
    [window setLevel:NSNormalWindowLevel];
    [window setCollectionBehavior:gHighlightWindow.collectionBehavior];
    [window setAnimationBehavior:NSWindowAnimationBehaviorNone];
    [window setContentView:[[RegionView alloc] initWithFrame:target]];
    gMarkerRegions[key] = window;
  }
  BOOL reduced =
      [[NSWorkspace sharedWorkspace] accessibilityDisplayShouldReduceMotion];
  NSRect from = showing && !reduced ? window.frame : target;
  double startAlpha = showing ? window.alphaValue : 0.0;
  [window setFrame:from display:YES];
  [window setAlphaValue:startAlpha];
  [window.contentView setNeedsDisplay:YES];
  stack_marker(window, key);
  [gMarkerRegionTimers[key] invalidate];
  NSTimeInterval start = [NSDate timeIntervalSinceReferenceDate];
  NSTimer *timer = [NSTimer
      timerWithTimeInterval:1.0 / 60.0
                    repeats:YES
                      block:^(NSTimer *tick) {
                        NSTimeInterval t =
                            [NSDate timeIntervalSinceReferenceDate] - start;
                        if (t >= kRegionHold + kRegionFadeOut) {
                          [tick invalidate];
                          if (gMarkerRegionTimers[key] == tick) {
                            remove_region(key);
                          }
                          return;
                        }
                        double moved = ease_out_cubic(t / kRegionMove);
                        NSRect frame = NSMakeRect(
                            NSMinX(from) + (NSMinX(target) - NSMinX(from)) * moved,
                            NSMinY(from) + (NSMinY(target) - NSMinY(from)) * moved,
                            NSWidth(from) + (NSWidth(target) - NSWidth(from)) * moved,
                            NSHeight(from) +
                                (NSHeight(target) - NSHeight(from)) * moved);
                        if (!NSEqualRects(window.frame, frame)) {
                          [window setFrame:frame display:YES];
                          [window.contentView setNeedsDisplay:YES];
                        }
                        double alpha =
                            t < kRegionFadeIn
                                ? startAlpha +
                                      (1.0 - startAlpha) * (t / kRegionFadeIn)
                            : t < kRegionHold
                                ? 1.0
                                : 1.0 - (t - kRegionHold) / kRegionFadeOut;
                        [window setAlphaValue:fmax(0.0, fmin(1.0, alpha))];
                      }];
  [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
  gMarkerRegionTimers[key] = timer;
}

// Mark the window an app's agent works in until that agent's cursor is hidden
// or the overlay goes idle. `followed` is that window's id; a sender that
// names none means the app's window at exactly this rect. From here on the
// frame follows the window itself, not the rect it had when this was sent.
static void apply_frame(double x, double y, double w, double h,
                        CGWindowID followed, NSNumber *key) {
  if (key == nil || w <= 0.0 || h <= 0.0) {
    return;
  }
  NSWindow *window = gMarkerFrames[key];
  if (window == nil) {
    window = [[NSWindow alloc] initWithContentRect:NSZeroRect
                                         styleMask:NSWindowStyleMaskBorderless
                                           backing:NSBackingStoreBuffered
                                             defer:NO];
    [window setOpaque:NO];
    [window setBackgroundColor:[NSColor clearColor]];
    [window setHasShadow:NO];
    [window setIgnoresMouseEvents:YES];
    [window setCollectionBehavior:gHighlightWindow.collectionBehavior];
    // No order-in or order-out transition: the frame appears and goes with
    // its window, not a third of a second after it.
    [window setAnimationBehavior:NSWindowAnimationBehaviorNone];
    [window setContentView:[[FrameView alloc] initWithFrame:NSZeroRect]];
    gMarkerFrames[key] = window;
  }
  NSArray<NSDictionary *> *windows = onscreen_windows();
  if (followed == kCGNullWindowID) {
    followed = marker_target_window(windows, (pid_t)key.intValue,
                                    NSMakeRect(x, y, w, h), YES,
                                    kCGNullWindowID);
  }
  gMarkerFrameWindowIds[key] = @(followed);
  [window setAlphaValue:1.0];
  place_frame(key, windows);
  if (gFrameFollowTimer == nil) {
    gFrameFollowTimer = [NSTimer timerWithTimeInterval:kFrameFollowInterval
                                               repeats:YES
                                                 block:^(NSTimer *timer) {
                                                   (void)timer;
                                                   follow_frames();
                                                 }];
    [[NSRunLoop mainRunLoop] addTimer:gFrameFollowTimer
                              forMode:NSRunLoopCommonModes];
  }
}

static void apply_hide(NSNumber *markerKey) {
  if (markerKey != nil) {
    OverlayPointerView *view = (OverlayPointerView *)gMarkerViews[markerKey];
    view.generation++;
    [view.cueTimer invalidate];
    view.cueTimer = nil;
    [gMarkerHighlightTimers[markerKey] invalidate];
    [gMarkerHighlightTimers removeObjectForKey:markerKey];
    [gMarkerHighlights[markerKey] orderOut:nil];
    [gMarkerHighlights removeObjectForKey:markerKey];
    remove_region(markerKey);
    [gMarkerFrames[markerKey] orderOut:nil];
    [gMarkerFrames removeObjectForKey:markerKey];
    [gMarkerFrameWindowIds removeObjectForKey:markerKey];
    [gMarkerTimers[markerKey] invalidate];
    [gMarkerTimers removeObjectForKey:markerKey];
    NSWindow *window = marker_window(markerKey, NO);
    [window orderOut:nil];
    [gMarkerWindows removeObjectForKey:markerKey];
    [gMarkerViews removeObjectForKey:markerKey];
    [gMarkerModes removeObjectForKey:markerKey];
    apply_label(nil, markerKey);
    return;
  }
  gGeneration++;
  cancel_trajectory();
  if (gScootTimer != nil) {
    [gScootTimer invalidate];
    gScootTimer = nil;
  }
  stop_pulse();
  gMode = 0;
  gHeading = M_PI_4;
  if (gRippleTimer != nil) {
    [gRippleTimer invalidate];
    gRippleTimer = nil;
  }
  gRipple = 0.0;
  [gRippleWindow orderOut:nil];
  if (gHighlightTimer != nil) {
    [gHighlightTimer invalidate];
    gHighlightTimer = nil;
  }
  [gHighlightWindow setAlphaValue:0.0];
  [gHighlightWindow orderOut:nil];
  apply_label(nil, nil);
  if (gWindow != nil) {
    [gWindow orderOut:nil];
    gShown = NO;
  }
}

static NSPoint origin_for_point(double x, double y) {
  return NSMakePoint(x - kHotspotX,
                     primary_screen_height() - y + kHotspotY - kOverlaySize);
}

// Each app marker owns its playback; a direct sample or hide cancels only that
// lane.
static void play_marker_trajectory(double *samples, size_t count,
                                   double arrival, NSNumber *key) {
  NSData *data = [NSData dataWithBytesNoCopy:samples
                                      length:count * 4 * sizeof(double)
                                freeWhenDone:YES];
  apply_marker_set(samples[1], samples[2], key);
  refresh_label(key, origin_for_point(samples[(count - 1) * 4 + 1],
                                      samples[(count - 1) * 4 + 2]));
  NSWindow *window = marker_window(key, NO);
  OverlayPointerView *view = (OverlayPointerView *)gMarkerViews[key];
  view.heading = samples[3];
  [view setNeedsDisplay:YES];
  NSTimeInterval start = [NSDate timeIntervalSinceReferenceDate];
  view.arrival = start + arrival;
  NSTimer *timer = [NSTimer
      timerWithTimeInterval:1.0 / 60.0
                    repeats:YES
                      block:^(NSTimer *tick) {
                        const double *s = data.bytes;
                        double elapsed =
                            [NSDate timeIntervalSinceReferenceDate] - start;
                        BOOL done = elapsed >= s[(count - 1) * 4];
                        size_t i = count - 1;
                        double x = s[i * 4 + 1];
                        double y = s[i * 4 + 2];
                        double heading = s[i * 4 + 3];
                        if (!done) {
                          i = 0;
                          while (i + 2 < count && s[(i + 1) * 4] <= elapsed)
                            i++;
                          const double *a = s + i * 4;
                          const double *b = a + 4;
                          double u = (elapsed - a[0]) / (b[0] - a[0]);
                          x = a[1] + (b[1] - a[1]) * u;
                          y = a[2] + (b[2] - a[2]) * u;
                          heading =
                              a[3] + remainder(b[3] - a[3], 2.0 * M_PI) * u;
                        }
                        [window setFrameOrigin:origin_for_point(x, y)];
                        view.heading = heading;
                        [view setNeedsDisplay:YES];
                        if (done) {
                          [tick invalidate];
                          [gMarkerTimers removeObjectForKey:key];
                        }
                      }];
  gMarkerTimers[key] = timer;
  [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
}

// Take ownership of samples (count * {t, x, y, heading}) and play them back.
static void play_trajectory(double *samples, size_t count, double arrival) {
  NSWindow *window = gWindow;
  NSView *view = gPointerView;
  if (window == nil) {
    free(samples);
    return;
  }
  const double *last = samples + (count - 1) * 4;
  if (!gShown) {
    // First move: appear at the target, nothing to travel from.
    apply_set(last[1], last[2]);
    gHeading = last[3];
    free(samples);
    return;
  }
  gGeneration++;
  cancel_trajectory();
  if (gScootTimer != nil) {
    [gScootTimer invalidate];
    gScootTimer = nil;
  }
  [gWindow orderFrontRegardless];
  gTrajSamples = samples;
  gTrajCount = count;
  gTrajStart = [NSDate timeIntervalSinceReferenceDate];
  gTrajArrival = arrival;
  gTrajToOrigin = origin_for_point(last[1], last[2]);
  refresh_label(nil, gTrajToOrigin);
  uint64_t generation = gGeneration;
  NSTimer *timer = [NSTimer
      timerWithTimeInterval:1.0 / 60.0
                    repeats:YES
                      block:^(NSTimer *tick) {
                        if (generation != gGeneration || gTrajSamples == NULL) {
                          [tick invalidate];
                          return;
                        }
                        double elapsed =
                            [NSDate timeIntervalSinceReferenceDate] -
                            gTrajStart;
                        const double *s = gTrajSamples;
                        size_t n = gTrajCount;
                        BOOL done = elapsed >= s[(n - 1) * 4];
                        double x;
                        double y;
                        double h;
                        if (done) {
                          x = s[(n - 1) * 4 + 1];
                          y = s[(n - 1) * 4 + 2];
                          h = s[(n - 1) * 4 + 3];
                        } else {
                          size_t i = 0;
                          while (i + 2 < n && s[(i + 1) * 4] <= elapsed) {
                            i++;
                          }
                          const double *a = s + i * 4;
                          const double *b = a + 4;
                          double u = (elapsed - a[0]) / (b[0] - a[0]);
                          x = a[1] + (b[1] - a[1]) * u;
                          y = a[2] + (b[2] - a[2]) * u;
                          h = a[3] + remainder(b[3] - a[3], 2.0 * M_PI) * u;
                        }
                        [window setFrameOrigin:origin_for_point(x, y)];
                        gHeading = h;
                        [view setNeedsDisplay:YES];
                        if (done) {
                          [tick invalidate];
                          if (gTrajTimer == tick) {
                            gTrajTimer = nil;
                          }
                          free(gTrajSamples);
                          gTrajSamples = NULL;
                          gTrajCount = 0;
                        }
                      }];
  gTrajTimer = timer;
  [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
}

static void write_all(int fd, const char *bytes, size_t length) {
  while (length > 0) {
    ssize_t n = write(fd, bytes, length);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    if (n <= 0) {
      return;
    }
    bytes += n;
    length -= (size_t)n;
  }
}

// Reply with the hotspot actually drawn now, in global top-left points. Pure
// query: shows nothing and leaves the idle timer alone.
static void write_state(int fd, NSNumber *markerKey) {
  double x = 0.0;
  double y = 0.0;
  NSWindow *window = marker_window(markerKey, NO);
  BOOL visible = window != nil && window.isVisible;
  BOOL shown = markerKey == nil ? gShown : visible;
  int mode = markerKey == nil ? gMode : [gMarkerModes[markerKey] intValue];
  NSInteger direction =
      markerKey == nil
          ? gScrollDirection
          : ((OverlayPointerView *)gMarkerViews[markerKey]).scrollDirection;
  const char *modeName = mode == 1   ? "scroll"
                         : mode == 2 ? "thinking"
                         : mode == 3 ? "keyboard"
                         : mode == 4 ? "drag"
                                     : "pointer";
  const char *directionName = direction == 1   ? "up"
                              : direction == 2 ? "down"
                              : direction == 3 ? "left"
                              : direction == 4 ? "right"
                                               : "";
  if (window != nil) {
    NSPoint origin = window.frame.origin;
    x = origin.x + kHotspotX;
    y = primary_screen_height() - (origin.y + kOverlaySize - kHotspotY);
  }
  BOOL reduced =
      [[NSWorkspace sharedWorkspace] accessibilityDisplayShouldReduceMotion];
  NSString *label =
      ((LabelView *)gLabelWindows[label_key(markerKey)].contentView).text;
  NSData *labelJson = label == nil
                          ? [@"null" dataUsingEncoding:NSUTF8StringEncoding]
                          : [NSJSONSerialization
                                dataWithJSONObject:label
                                           options:NSJSONWritingFragmentsAllowed
                                             error:NULL];
  // The window rect (Quartz, top-left) this app's frame is drawn around now.
  NSWindow *frameWindow = markerKey == nil ? nil : gMarkerFrames[markerKey];
  char frame[96] = "null";
  if (frameWindow.isVisible) {
    NSRect drawn = frameWindow.frame;
    snprintf(frame, sizeof(frame), "[%.1f,%.1f,%.1f,%.1f]", drawn.origin.x,
             primary_screen_height() - NSMaxY(drawn) + kFrameBadgeRise,
             drawn.size.width, drawn.size.height - kFrameBadgeRise);
  }
  char out[448];
  int length = snprintf(
      out, sizeof(out),
      "{\"x\":%.6f,\"y\":%.6f,\"shown\":%s,\"visible\":%s,"
      "\"mode\":\"%s\",\"scrollDirection\":\"%s\",\"reducedMotion\":%s,"
      "\"color\":\"%02x%02x%02x\",\"frame\":%s,\"label\":",
      x, y, shown ? "true" : "false", visible ? "true" : "false", modeName,
      directionName, reduced ? "true" : "false", (int)lround(gFill[0] * 255.0),
      (int)lround(gFill[1] * 255.0), (int)lround(gFill[2] * 255.0), frame);
  if (length > 0 && labelJson != nil) {
    write_all(fd, out, (size_t)length);
    write_all(fd, labelJson.bytes, labelJson.length);
    write_all(fd, "}\n", 2);
  }
}

static BOOL json_number(id value, double *out) {
  if (![value isKindOfClass:[NSNumber class]] ||
      CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) {
    return NO;
  }
  double number = [value doubleValue];
  if (!isfinite(number)) {
    return NO;
  }
  *out = number;
  return YES;
}

// Validate a whole trajectory payload before anything touches the UI. Returns
// malloc'd samples (count * 4 doubles) or NULL.
static double *parse_trajectory(const char *json, size_t *countOut,
                                double *arrivalOut,
                                NSString *__strong *styleOut) {
  static const size_t kMaxSamples = 4096;
  static const double kMaxCoordinate = 1000000.0;
  static const double kMaxDuration = 30.0;
  @autoreleasepool {
    NSData *data = [NSData dataWithBytes:json length:strlen(json)];
    id root = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![root isKindOfClass:[NSDictionary class]]) {
      return NULL;
    }
    NSDictionary *object = root;
    NSSet *keys = [NSSet setWithArray:object.allKeys];
    if (![keys isEqualToSet:[NSSet setWithObjects:@"style", @"arrival",
                                                  @"samples", nil]]) {
      return NULL;
    }
    NSArray<NSString *> *known = @[
      @"signature_arc", @"spring_settle", @"magnetic", @"comet_swoop",
      @"adaptive", @"classic"
    ];
    id style = object[@"style"];
    if (![style isKindOfClass:[NSString class]] ||
        ![known containsObject:style]) {
      return NULL;
    }
    double arrival = 0.0;
    id samples = object[@"samples"];
    if (!json_number(object[@"arrival"], &arrival) || arrival < 0.0 ||
        ![samples isKindOfClass:[NSArray class]]) {
      return NULL;
    }
    NSArray *rows = samples;
    if (rows.count == 0 || rows.count > kMaxSamples) {
      return NULL;
    }
    double *out = malloc(rows.count * 4 * sizeof(double));
    if (out == NULL) {
      return NULL;
    }
    for (NSUInteger i = 0; i < rows.count; i++) {
      id row = rows[i];
      double *d = out + i * 4;
      if (![row isKindOfClass:[NSArray class]] || [row count] != 4 ||
          !json_number(row[0], &d[0]) || !json_number(row[1], &d[1]) ||
          !json_number(row[2], &d[2]) || !json_number(row[3], &d[3]) ||
          fabs(d[1]) > kMaxCoordinate || fabs(d[2]) > kMaxCoordinate ||
          fabs(d[3]) > kMaxCoordinate || d[0] < 0.0 || d[0] > kMaxDuration ||
          (i == 0 && d[0] != 0.0) || (i > 0 && d[0] <= d[-4])) {
        free(out);
        return NULL;
      }
    }
    if (arrival > out[(rows.count - 1) * 4]) {
      free(out);
      return NULL;
    }
    *countOut = rows.count;
    *arrivalOut = arrival;
    *styleOut = style;
    return out;
  }
}

// Parse one command line and apply it on the main thread. Returns 1 for "quit".
// Every recognized command resets the idle timer (daemon mode only).
static int dispatch_command_line(const char *line, int replyFd) {
  double x = 0.0;
  double y = 0.0;
  double w = 0.0;
  double h = 0.0;
  // sscanf accepts "nan" and "inf"; a non-finite frame makes Core Animation
  // throw and would end the overlay, so such lines are dropped like any other
  // malformed command.
  const char *command = line;
  NSNumber *key = nil;
  if (strncmp(command, "pid ", 4) == 0) {
    char *end = NULL;
    unsigned long long pid = strtoull(command + 4, &end, 10);
    if (end == command + 4 || *end != ' ') {
      return 0;
    }
    key = @(pid);
    command = end + 1;
  }
  if (strncmp(command, "trajectory ", 11) == 0) {
    size_t count = 0;
    double arrival = 0.0;
    NSString *style = nil;
    double *samples = parse_trajectory(command + 11, &count, &arrival, &style);
    if (samples == NULL) {
      return 0;
    }
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (markerKey != nil) {
        play_marker_trajectory(samples, count, arrival, markerKey);
      } else {
        play_trajectory(samples, count, arrival);
      }
      reset_idle_timer();
    });
  } else if (strncmp(command, "label", 5) == 0 &&
             (command[5] == '\0' || command[5] == ' ')) {
    NSString *text = command[5] == '\0' ? nil : label_text(command + 6);
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      apply_label(text, markerKey);
      reset_idle_timer();
    });
  } else if (strncmp(command, "state", 5) == 0 &&
             (command[5] == '\0' || isspace((unsigned char)command[5]))) {
    // Answered on the main queue, in order after earlier commands; the
    // reader waits so the reply fd cannot be closed underneath it.
    dispatch_semaphore_t answered = dispatch_semaphore_create(0);
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      write_state(replyFd, markerKey);
      dispatch_semaphore_signal(answered);
    });
    dispatch_semaphore_wait(answered, DISPATCH_TIME_FOREVER);
  } else if (sscanf(command, "track %lf %lf", &x, &y) == 2) {
    if (!isfinite(x) || !isfinite(y)) {
      return 0;
    }
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (markerKey != nil) {
        apply_marker_set(x, y, markerKey);
      } else {
        apply_direct_set(x, y);
      }
      reset_idle_timer();
    });
  } else if (sscanf(command, "set %lf %lf", &x, &y) == 2) {
    if (!isfinite(x) || !isfinite(y)) {
      return 0;
    }
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (markerKey != nil) {
        apply_marker_set(x, y, markerKey);
      } else {
        apply_set(x, y);
      }
      reset_idle_timer();
    });
  } else if (sscanf(command, "set-direct %lf %lf", &x, &y) == 2) {
    if (!isfinite(x) || !isfinite(y)) {
      return 0;
    }
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (markerKey != nil) {
        apply_marker_set(x, y, markerKey);
      } else {
        apply_direct_set(x, y);
      }
      reset_idle_timer();
    });
  } else if (sscanf(command, "frame %lf %lf %lf %lf", &x, &y, &w, &h) == 4) {
    if (!isfinite(x) || !isfinite(y) || !isfinite(w) || !isfinite(h)) {
      return 0;
    }
    // The window's id follows its bounds; older senders stop at the bounds.
    unsigned int followed = kCGNullWindowID;
    sscanf(command, "frame %*lf %*lf %*lf %*lf %u", &followed);
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      apply_frame(x, y, w, h, (CGWindowID)followed, markerKey);
      reset_idle_timer();
    });
  } else if (sscanf(command, "highlight %lf %lf %lf %lf", &x, &y, &w, &h) ==
             4) {
    if (!isfinite(x) || !isfinite(y) || !isfinite(w) || !isfinite(h)) {
      return 0;
    }
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      apply_highlight(x, y, w, h, markerKey);
      reset_idle_timer();
    });
  } else if (sscanf(command, "region %lf %lf %lf %lf", &x, &y, &w, &h) == 4) {
    if (!isfinite(x) || !isfinite(y) || !isfinite(w) || !isfinite(h)) {
      return 0;
    }
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      apply_region(x, y, w, h, markerKey);
      reset_idle_timer();
    });
  } else if (strncmp(command, "hide", 4) == 0) {
    NSNumber *markerKey = key;
    dispatch_async(dispatch_get_main_queue(), ^{
      apply_hide(markerKey);
      reset_idle_timer();
    });
  } else if (strncmp(command, "mode ", 5) == 0) {
    char name[32] = {0};
    char direction[16] = {0};
    char trailing[2] = {0};
    int fields =
        sscanf(command, "mode %31s %15s %1s", name, direction, trailing);
    BOOL valid = strcmp(name, "pointer") == 0 || strcmp(name, "scroll") == 0 ||
                 strcmp(name, "thinking") == 0 ||
                 strcmp(name, "keyboard") == 0 || strcmp(name, "click") == 0 ||
                 strcmp(name, "drag") == 0 || strcmp(name, "keypress") == 0;
    if (valid &&
        ((strcmp(name, "scroll") == 0 && fields == 2 && trailing[0] == '\0' &&
          (strcmp(direction, "up") == 0 || strcmp(direction, "down") == 0 ||
           strcmp(direction, "left") == 0 ||
           strcmp(direction, "right") == 0)) ||
         (strcmp(name, "scroll") == 0 && fields == 1) ||
         (strcmp(name, "scroll") != 0 && fields == 1 && trailing[0] == '\0'))) {
      if (strcmp(name, "scroll") == 0 && fields == 2) {
        strlcat(name, " ", sizeof(name));
        strlcat(name, direction, sizeof(name));
      }
      char *copy = strdup(name);
      NSNumber *markerKey = key;
      dispatch_async(dispatch_get_main_queue(), ^{
        if (markerKey != nil) {
          marker_window(markerKey, YES);
        }
        apply_mode(copy, markerKey);
        free(copy);
        reset_idle_timer();
      });
    }
  } else if (strncmp(command, "quit", 4) == 0) {
    return 1;
  }
  return 0;
}

// A command line grows on the heap up to kMaxLine bytes. A longer line is
// discarded whole, through its newline, so no fragment is ever executed.
static const size_t kMaxLine = 512 * 1024;

typedef struct {
  char *data;
  size_t length;
  size_t capacity;
  BOOL discarding;
} LineBuffer;

// Feed bytes through the line splitter, applying each complete command.
// Returns 1 if a "quit" was seen.
static int linebuf_feed(LineBuffer *lb, const char *buf, ssize_t n,
                        int replyFd) {
  for (ssize_t i = 0; i < n; i++) {
    char c = buf[i];
    if (c == '\n') {
      int quit = 0;
      if (!lb->discarding && lb->length > 0) {
        lb->data[lb->length] = '\0';
        quit = dispatch_command_line(lb->data, replyFd);
      }
      lb->length = 0;
      lb->discarding = NO;
      if (quit) {
        return 1;
      }
    } else if (lb->discarding) {
      continue;
    } else if (lb->length >= kMaxLine) {
      lb->discarding = YES;
      lb->length = 0;
    } else {
      if (lb->length + 1 >= lb->capacity) {
        size_t grown = lb->capacity == 0 ? 1024 : lb->capacity * 2;
        if (grown > kMaxLine + 1) {
          grown = kMaxLine + 1;
        }
        char *bigger = realloc(lb->data, grown);
        if (bigger == NULL) {
          lb->discarding = YES;
          lb->length = 0;
          continue;
        }
        lb->data = bigger;
        lb->capacity = grown;
      }
      lb->data[lb->length++] = c;
    }
  }
  return 0;
}

// Legacy mode: one command channel over stdin (state replies go to stdout),
// dies when stdin closes.
static void *stdin_reader(void *arg) {
  (void)arg;
  char buf[4096];
  LineBuffer lb = {0};
  ssize_t n;
  int quit = 0;
  while (!quit && (n = read(STDIN_FILENO, buf, sizeof(buf))) > 0) {
    quit = linebuf_feed(&lb, buf, n, STDOUT_FILENO);
  }
  if (!quit) {
    linebuf_feed(&lb, "\n", 1, STDOUT_FILENO); // final unterminated line
  }
  free(lb.data);
  dispatch_async(dispatch_get_main_queue(), ^{
    [NSApp terminate:nil];
  });
  return NULL;
}

// Persistent daemon mode: a unix-domain socket server so the overlay outlives
// any single CLI command (each opencua verb is its own process). Singleton:
// if a daemon already owns the socket, exit. Self-terminates after idle
// timeout.
static void *socket_reader(void *arg) {
  char *path = (char *)arg;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strncpy(addr.sun_path, path, sizeof(addr.sun_path) - 1);

  // If another daemon already listens here, stand down (singleton).
  int probe = socket(AF_UNIX, SOCK_STREAM, 0);
  if (probe >= 0) {
    if (connect(probe, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
      close(probe);
      free(path);
      dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
      });
      return NULL;
    }
    close(probe);
  }
  unlink(path); // clear any stale socket file from a crashed daemon

  int server = socket(AF_UNIX, SOCK_STREAM, 0);
  if (server < 0 || bind(server, (struct sockaddr *)&addr, sizeof(addr)) != 0 ||
      listen(server, 8) != 0) {
    if (server >= 0) {
      close(server);
    }
    free(path);
    dispatch_async(dispatch_get_main_queue(), ^{
      [NSApp terminate:nil];
    });
    return NULL;
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    reset_idle_timer();
  });

  int stop = 0;
  while (!stop) {
    int client = accept(server, NULL, NULL);
    if (client < 0) {
      if (errno == EINTR) {
        continue;
      }
      break;
    }
    int one = 1;
    setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
    char buf[4096];
    LineBuffer lb = {0};
    ssize_t n;
    while ((n = read(client, buf, sizeof(buf))) > 0) {
      if (linebuf_feed(&lb, buf, n, client)) {
        stop = 1;
        break;
      }
    }
    free(lb.data);
    close(client);
  }
  close(server);
  unlink(path);
  free(path);
  dispatch_async(dispatch_get_main_queue(), ^{
    [NSApp terminate:nil];
  });
  return NULL;
}

// --snapshot <file>: draws the cursor (the arrow, or with --mode keyboard the
// keyboard cue, and the --label pill beside it), a window outline with its
// badge with a reading region inside it, and the highlight ring in this
// cursor's colour into a PNG (or BMP for
// a .bmp path), offscreen; no window is ever ordered front, so checks leave
// the screen alone.
static int write_snapshot(const char *path, const char *labelArgument) {
  NSRect bounds = NSMakeRect(0, 0, 680, 220);
  NSWindow *window =
      [[NSWindow alloc] initWithContentRect:bounds
                                  styleMask:NSWindowStyleMaskBorderless
                                    backing:NSBackingStoreBuffered
                                      defer:NO];
  NSView *canvas = [[NSView alloc] initWithFrame:bounds];
  [window setContentView:canvas];
  [canvas addSubview:[[OverlayPointerView alloc]
                         initWithFrame:NSMakeRect(10, 110, kOverlaySize,
                                                  kOverlaySize)]];
  [canvas addSubview:[[HighlightView alloc]
                         initWithFrame:NSMakeRect(10, 10, 100, 90)]];
  [canvas addSubview:[[FrameView alloc]
                         initWithFrame:NSMakeRect(450, 20, 220,
                                                  170 + kFrameBadgeRise)]];
  // One pane of that window being read: the right two thirds, below its top.
  [canvas addSubview:[[RegionView alloc]
                         initWithFrame:NSInsetRect(
                                           NSMakeRect(530, 34, 128, 120),
                                           -kRegionPad, -kRegionPad)]];
  NSString *text = labelArgument == NULL ? nil : label_text(labelArgument);
  if (text != nil) {
    NSSize size = label_size(text);
    LabelView *label = [[LabelView alloc]
        initWithFrame:label_rect(tip_for_origin(NSMakePoint(10, 110)), size,
                                 NSZeroRect, label_gap(gMode))];
    label.text = text;
    [canvas addSubview:label];
  }
  NSBitmapImageRep *image =
      [canvas bitmapImageRepForCachingDisplayInRect:bounds];
  [canvas cacheDisplayInRect:bounds toBitmapImageRep:image];
  BOOL bmp = [@(path).pathExtension.lowercaseString isEqualToString:@"bmp"];
  NSData *data = [image representationUsingType:bmp ? NSBitmapImageFileTypeBMP
                                                    : NSBitmapImageFileTypePNG
                                     properties:@{}];
  return [data writeToFile:@(path) atomically:YES] ? 0 : 1;
}

int main(int argc, const char *argv[]) {
  const char *socketPath = NULL;
  const char *snapshotPath = NULL;
  const char *snapshotLabel = NULL;
  pid_t parent = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) {
      socketPath = argv[++i];
    } else if (strcmp(argv[i], "--idle") == 0 && i + 1 < argc) {
      gIdleTimeout = atof(argv[++i]);
    } else if (strcmp(argv[i], "--color") == 0 && i + 1 < argc) {
      set_fill_from_hex(argv[++i]);
    } else if (strcmp(argv[i], "--snapshot") == 0 && i + 1 < argc) {
      snapshotPath = argv[++i];
    } else if (strcmp(argv[i], "--label") == 0 && i + 1 < argc) {
      snapshotLabel = argv[++i];
    } else if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) {
      gMode = strcmp(argv[++i], "keyboard") == 0 ? 3 : 0;
    } else if (strcmp(argv[i], "--status-only") == 0) {
      gStatusOnly = YES;
    } else if (strcmp(argv[i], "--parent") == 0 && i + 1 < argc) {
      parent = (pid_t)strtol(argv[++i], NULL, 10);
    }
  }
  signal(SIGPIPE, SIG_IGN);
  if (snapshotPath != NULL) {
    @autoreleasepool {
      [NSApplication sharedApplication];
      return write_snapshot(snapshotPath, snapshotLabel);
    }
  }
  if (gStatusOnly) {
    if (parent > 0) {
      register_stop_menu_parent(parent);
    }
    // The helper that holds the lock now also watches this server.
    if (!hold_stop_menu_lock()) {
      return 0;
    }
  }
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    if (gStatusOnly) {
      // Lives while any opencua server that started a helper runs, and
      // mirrors stops made by the chord or `opencua stop` within a second.
      // Before exiting it lets go of the lock and looks again, so a server
      // that registered meanwhile either is seen here or takes the lock.
      refresh_stop_menu();
      [NSTimer scheduledTimerWithTimeInterval:1.0
                                      repeats:YES
                                        block:^(NSTimer *timer) {
                                          (void)timer;
                                          if (!stop_menu_parent_alive()) {
                                            close(gStopMenuLock);
                                            gStopMenuLock = -1;
                                            if (!stop_menu_parent_alive() ||
                                                !hold_stop_menu_lock()) {
                                              [NSApp terminate:nil];
                                              return;
                                            }
                                          }
                                          refresh_stop_menu();
                                        }];
      [NSApp run];
      return 0;
    }
    gMarkerWindows = [NSMutableDictionary dictionary];
    gMarkerViews = [NSMutableDictionary dictionary];
    gMarkerModes = [NSMutableDictionary dictionary];
    gMarkerTimers = [NSMutableDictionary dictionary];
    gMarkerHighlights = [NSMutableDictionary dictionary];
    gMarkerHighlightTimers = [NSMutableDictionary dictionary];
    gMarkerRegions = [NSMutableDictionary dictionary];
    gMarkerRegionTimers = [NSMutableDictionary dictionary];
    gMarkerFrames = [NSMutableDictionary dictionary];
    gMarkerFrameWindowIds = [NSMutableDictionary dictionary];
    gLabelWindows = [NSMutableDictionary dictionary];

    NSRect frame = NSMakeRect(0, 0, kOverlaySize, kOverlaySize);
    gWindow = [[NSWindow alloc] initWithContentRect:frame
                                          styleMask:NSWindowStyleMaskBorderless
                                            backing:NSBackingStoreBuffered
                                              defer:NO];
    [gWindow setOpaque:NO];
    [gWindow setBackgroundColor:[NSColor clearColor]];
    [gWindow setHasShadow:NO];
    [gWindow setIgnoresMouseEvents:YES];
    // Stay above notification banners, open menus and the system's panels, which
    // it is drawn over when the agent works in them, while remaining a
    // non-interactive, non-activating overlay.
    [gWindow setLevel:NSPopUpMenuWindowLevel + 1];
    [gWindow
        setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                              NSWindowCollectionBehaviorStationary |
                              NSWindowCollectionBehaviorIgnoresCycle |
                              NSWindowCollectionBehaviorFullScreenAuxiliary];
    gPointerView = [[OverlayPointerView alloc] initWithFrame:frame];
    [gWindow setContentView:gPointerView];

    gHighlightWindow =
        [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 100, 100)
                                    styleMask:NSWindowStyleMaskBorderless
                                      backing:NSBackingStoreBuffered
                                        defer:NO];
    [gHighlightWindow setOpaque:NO];
    [gHighlightWindow setBackgroundColor:[NSColor clearColor]];
    [gHighlightWindow setHasShadow:NO];
    [gHighlightWindow setIgnoresMouseEvents:YES];
    [gHighlightWindow setLevel:NSFloatingWindowLevel];
    [gHighlightWindow
        setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                              NSWindowCollectionBehaviorStationary |
                              NSWindowCollectionBehaviorIgnoresCycle |
                              NSWindowCollectionBehaviorFullScreenAuxiliary];
    [gHighlightWindow
        setContentView:[[HighlightView alloc]
                           initWithFrame:NSMakeRect(0, 0, 100, 100)]];

    NSRect rippleFrame = NSMakeRect(0, 0, kRippleSize, kRippleSize);
    gRippleWindow =
        [[NSWindow alloc] initWithContentRect:rippleFrame
                                    styleMask:NSWindowStyleMaskBorderless
                                      backing:NSBackingStoreBuffered
                                        defer:NO];
    [gRippleWindow setOpaque:NO];
    [gRippleWindow setBackgroundColor:[NSColor clearColor]];
    [gRippleWindow setHasShadow:NO];
    [gRippleWindow setIgnoresMouseEvents:YES];
    [gRippleWindow setLevel:NSStatusWindowLevel];
    [gRippleWindow
        setCollectionBehavior:NSWindowCollectionBehaviorCanJoinAllSpaces |
                              NSWindowCollectionBehaviorStationary |
                              NSWindowCollectionBehaviorIgnoresCycle |
                              NSWindowCollectionBehaviorFullScreenAuxiliary];
    [gRippleWindow
        setContentView:[[RippleView alloc] initWithFrame:rippleFrame]];

    // Re-stack background markers when the user switches apps, and on a
    // light cadence for raises, minimizes and Space changes within an app.
    [[[NSWorkspace sharedWorkspace] notificationCenter]
        addObserverForName:NSWorkspaceDidActivateApplicationNotification
                    object:nil
                     queue:[NSOperationQueue mainQueue]
                usingBlock:^(NSNotification *note) {
                  (void)note;
                  restack_markers();
                }];
    [NSTimer scheduledTimerWithTimeInterval:0.25
                                    repeats:YES
                                      block:^(NSTimer *timer) {
                                        (void)timer;
                                        restack_markers();
                                      }];

    pthread_t thread;
    if (socketPath != NULL) {
      if (gIdleTimeout <= 0.0) {
        gIdleTimeout = 4.0; // default: vanish 4s after the last command
      }
      pthread_create(&thread, NULL, socket_reader, strdup(socketPath));
    } else {
      pthread_create(&thread, NULL, stdin_reader, NULL);
    }
    pthread_detach(thread);

    [NSApp run];
  }
  return 0;
}
