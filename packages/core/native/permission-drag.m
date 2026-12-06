// permission-drag: offers an app (its icon and name) for a person to drag into
// a Privacy & Security list of System Settings: Accessibility, Screen & System
// Audio Recording or Input Monitoring. macOS can leave an ad-hoc signed helper
// out of those lists (after a rebuild its old entries vanish), and dropping the
// .app bundle on the list adds it, the same way the + button does.
//
//   permission-drag --app <path.app> [--title <text>] [--parent <pid>]
//                   [--earlier-build]
//   permission-drag --app <path.app> [--title <text>] --snapshot <file>
//                   [--window x,y,w,h] [--list x,y,w,h [--rows <count>]]
//                   [--clip x,y,w,h] [--screen x,y,w,h]
//                   [--appearance light|dark]
//
// The panel is a row at the bottom of the list: as wide as the list, where its
// next row would be, inside the System Settings window. It finds the list by
// reading the accessibility tree of System Settings, which macOS allows only
// to a process whose responsible app holds Accessibility; it checks that and
// never asks for it. Where the list cannot be read the panel is a card under
// the right-hand pane with an arrow pointing up at the list (inside the
// window's lower edge when there is no room below it).
//
// Either way it follows the window and the list as they move, resize and
// scroll, never takes focus, and hides while System Settings is not the
// frontmost app, shows another pane or has a sheet open. It exits once the
// list names the app (--earlier-build: the list may hold an entry made for an
// earlier build of the app, so a row naming it ends nothing), when its close
// button is pressed, on SIGTERM, SIGINT or SIGHUP, or when the --parent
// process exits.
//
// --snapshot draws a mock of the window and its list from the given frames,
// with the panel where the same placement puts it, into a PNG (a BMP for a
// .bmp path), offscreen: no window is ordered front and System Settings is
// never read. Without --list it draws the card.
#import <Cocoa/Cocoa.h>
#import <signal.h>
#import <stdlib.h>
#import <unistd.h>

static NSString *const kSettingsBundleId = @"com.apple.systempreferences";

// The card.
static const CGFloat kCardWidth = 360.0;
static const CGFloat kCardHeight = 76.0;
static const CGFloat kArrowHeight = 36.0;
// Roughly the width of the System Settings sidebar; the privacy list is in the
// pane to its right.
static const CGFloat kSidebarWidth = 230.0;
// How far the arrow tip reaches into the window when the card hangs below it.
static const CGFloat kArrowOverlap = 6.0;

// The row: as tall as the rows of the list, within these bounds.
static const CGFloat kRowHeight = 44.0;
static const CGFloat kRowMinHeight = 40.0;
static const CGFloat kRowMaxHeight = 60.0;
// Narrower than this, the row cannot hold the name and the instruction.
static const CGFloat kRowMinWidth = 260.0;

// How often the panel looks where it belongs: at this pace while nothing
// moves, and at the faster one for a second after something did.
static const NSTimeInterval kRestInterval = 0.2;
static const NSTimeInterval kMovingInterval = 1.0 / 30.0;
static const NSTimeInterval kMovingFor = 1.0;
// A list that cannot be read for less than this (rows being added, a pane
// redrawing) keeps the row where it is instead of swapping in the card.
static const NSTimeInterval kRowHold = 1.0;
// The pane the guide opened may still be loading when the panel starts: for
// this long after the panel first shows at a list, its pane can change.
static const NSTimeInterval kPaneSettle = 5.0;
// The list has to name the app in this many readings in a row to end the
// panel, so a row seen while the list redraws ends nothing.
static const NSInteger kListedReadings = 2;

// Reading System Settings: one unanswered message waits this long at most.
static const float kMessageTimeout = 0.25f;
static const NSTimeInterval kTrustEvery = 2.0;
static const NSTimeInterval kWalkEvery = 3.0;
static const NSTimeInterval kWalkRetry = 0.5;
static const NSTimeInterval kNamesEvery = 1.0;
static const NSInteger kWalkDepth = 20;
static const NSInteger kWalkBudget = 800;
static const NSUInteger kRowsRead = 200;
static const NSInteger kRowDepth = 4;
static const NSUInteger kRowTexts = 24;

#pragma mark - Placement

// Every rectangle in this section is in display coordinates: the origin is the
// top left corner of the primary display and y grows downwards, as
// Accessibility and the window list report frames.

typedef NS_ENUM(NSInteger, PlacementKind) {
  PlacementNone = 0,
  PlacementRow,  // the next row of the list, inside the window
  PlacementCard, // a card under the window with an arrow pointing up at it
};

typedef struct {
  PlacementKind kind;
  CGRect frame;
} Placement;

// What was read of the list of apps in the open privacy pane.
typedef struct {
  CGRect list;
  BOOL hasRows;
  CGRect lastRow;
  // What the list's own scroll area shows of it; the list itself when it has
  // none. The row goes under this box, never into it.
  CGRect box;
  // What the pane's scroll area shows: the row stays inside it.
  CGRect clip;
} ListFrames;

// Whether a scroll area around the list is the list's own box rather than the
// pane's: it is as wide as the list, while the pane is wider, since the list
// is inset in it.
static BOOL is_list_box(CGRect area, CGRect list) {
  return fabs(area.origin.x - list.origin.x) <= 4.0 &&
         fabs(area.size.width - list.size.width) <= 4.0;
}

static CGFloat clamp(CGFloat value, CGFloat low, CGFloat high) {
  return MAX(low, MIN(value, high));
}

// The row where the next row of the list would be: right under its last row
// (under the list itself while it is empty, so all of it stays free to drop
// on), as wide as the list and as tall as its rows. A list that scrolls in a
// box of its own has the row under that box. The row never leaves what the
// pane shows, the window or the screen: where the list ends out of sight it
// rests against that edge. PlacementNone when too little of the list is in
// sight to hold it.
static Placement place_row(ListFrames list, CGRect window, CGRect visible) {
  Placement none = {PlacementNone, CGRectZero};
  CGRect area =
      CGRectIntersection(CGRectIntersection(window, list.clip), visible);
  if (CGRectIsNull(area)) {
    return none;
  }
  CGFloat height = list.hasRows ? clamp(round(list.lastRow.size.height),
                                        kRowMinHeight, kRowMaxHeight)
                                : kRowHeight;
  CGFloat left = MAX(CGRectGetMinX(list.list), CGRectGetMinX(area));
  CGFloat right = MIN(CGRectGetMaxX(list.list), CGRectGetMaxX(area));
  if (right - left < kRowMinWidth || area.size.height < height) {
    return none;
  }
  CGFloat slot = list.hasRows ? MIN(CGRectGetMaxY(list.lastRow),
                                    CGRectGetMaxY(list.box))
                              : CGRectGetMaxY(list.box);
  CGFloat top = clamp(slot, CGRectGetMinY(area), CGRectGetMaxY(area) - height);
  return (Placement){PlacementRow, CGRectMake(round(left), round(top),
                                              round(right - left), height)};
}

// The card: centred under the right-hand pane, hanging below the window with
// the arrow tip just inside its lower edge. With no room below it sits inside
// the window's lower edge, still pointing up, and never below the screen.
static Placement place_card(CGRect window, CGRect visible) {
  CGFloat height = kCardHeight + kArrowHeight;
  CGFloat paneLeft =
      CGRectGetMinX(window) + MIN(kSidebarWidth, window.size.width * 0.4);
  CGFloat x = clamp((paneLeft + CGRectGetMaxX(window)) / 2.0 - kCardWidth / 2.0,
                    CGRectGetMinX(visible) + 8.0,
                    CGRectGetMaxX(visible) - kCardWidth - 8.0);
  CGFloat top = CGRectGetMaxY(window) - kArrowOverlap;
  if (top + height > CGRectGetMaxY(visible)) {
    top = MIN(CGRectGetMaxY(window) - 16.0, CGRectGetMaxY(visible)) - height;
  }
  return (Placement){PlacementCard,
                     CGRectMake(round(x), round(top), kCardWidth, height)};
}

// Where the panel goes: the row when a list was read and enough of it is in
// sight, else the card. `list` is NULL when no list was read.
static Placement place_panel(const ListFrames *list, CGRect window,
                             CGRect visible) {
  if (list != NULL) {
    Placement row = place_row(*list, window, visible);
    if (row.kind == PlacementRow) {
      return row;
    }
  }
  return place_card(window, visible);
}

// The display a window is on: the one that holds its centre, else the one
// that shows most of it, else the first (the primary display).
static NSInteger display_for(CGRect window, const CGRect *displays,
                             NSInteger count) {
  CGPoint centre = CGPointMake(CGRectGetMidX(window), CGRectGetMidY(window));
  NSInteger most = 0;
  CGFloat mostArea = 0.0;
  for (NSInteger index = 0; index < count; index++) {
    if (CGRectContainsPoint(displays[index], centre)) {
      return index;
    }
    CGRect shared = CGRectIntersection(displays[index], window);
    CGFloat area =
        CGRectIsNull(shared) ? 0.0 : shared.size.width * shared.size.height;
    if (area > mostArea) {
      most = index;
      mostArea = area;
    }
  }
  return most;
}

// Display coordinates to Cocoa screen coordinates (origin at the bottom left
// of the primary display, y up), and back: the same flip either way.
static CGRect flip_rect(CGRect rect, CGFloat primaryHeight) {
  return CGRectMake(rect.origin.x,
                    primaryHeight - rect.origin.y - rect.size.height,
                    rect.size.width, rect.size.height);
}

// The list of apps among the tables and outlines of the window: one in the
// pane (right of the splitter beside the sidebar, or in the right-hand part of
// the window when no splitter was found) that is wide enough for the row, and
// of those the topmost. Screen & System Audio Recording lists the apps that
// may record the screen first. -1 when there is none.
static NSInteger pick_list(const CGRect *frames, NSInteger count, CGRect window,
                           BOOL split, CGFloat paneLeft) {
  NSInteger picked = -1;
  for (NSInteger index = 0; index < count; index++) {
    CGRect frame = frames[index];
    BOOL inPane = split ? CGRectGetMidX(frame) > paneLeft
                        : CGRectGetMaxX(frame) >
                              CGRectGetMinX(window) + window.size.width * 0.45;
    if (!inPane || frame.size.width < kRowMinWidth) {
      continue;
    }
    if (picked < 0 || frame.origin.y < frames[picked].origin.y) {
      picked = index;
    }
  }
  return picked;
}

// Whether one of the texts a list row shows is a name of the app.
static BOOL names_app(NSArray<NSString *> *texts, NSSet<NSString *> *names) {
  for (NSString *text in texts) {
    NSString *shown =
        [text stringByTrimmingCharactersInSet:
                  NSCharacterSet.whitespaceAndNewlineCharacterSet]
            .lowercaseString;
    if ([names containsObject:shown]) {
      return YES;
    }
  }
  return NO;
}

typedef NS_ENUM(NSInteger, PanelAction) {
  PanelHide = 0,
  PanelShow,
  PanelFinish, // the list names the app: nothing is left to drag
};

// Decides from what was read of System Settings whether the panel shows.
//
// The panel belongs to one pane, known by the window's title (the pane's name
// in the person's language): the one it first shows at a list of. System
// Settings may still show the pane before when the panel starts, so that
// choice stays open until the panel has shown at a list for kPaneSettle.
//
// A list that names the app from the first reading has nothing to add: the
// panel hides there, and stays ready for the pane that comes next (the guide
// opens Screen Recording right after Accessibility, whose list names the
// helper by then). Only a list read without the app and then with it ends the
// panel: the person dropped it in.
@interface PaneTracker : NSObject
@property(nonatomic) BOOL earlierBuild;
- (PanelAction)actionForTitle:(NSString *)title
                      hasList:(BOOL)hasList
                        sheet:(BOOL)sheet
                     namesApp:(BOOL)namesApp
                           at:(NSTimeInterval)now;
@end

@implementation PaneTracker {
  NSString *_title;
  BOOL _shown;
  NSTimeInterval _since;
  BOOL _unnamed;
  NSInteger _listed;
}

- (PanelAction)actionForTitle:(NSString *)title
                      hasList:(BOOL)hasList
                        sheet:(BOOL)sheet
                     namesApp:(BOOL)namesApp
                           at:(NSTimeInterval)now {
  title = title ?: @"";
  if (sheet) {
    _listed = 0;
    return PanelHide;
  }
  BOOL settled = _shown && now - _since >= kPaneSettle;
  if (hasList && !settled && ![title isEqualToString:_title]) {
    _title = [title copy];
    _unnamed = NO;
    _listed = 0;
  }
  if (_title != nil && ![_title isEqualToString:title]) {
    _listed = 0;
    return PanelHide;
  }
  if (!hasList) {
    // The card: on whatever pane is open until a list was read.
    return PanelShow;
  }
  if (self.earlierBuild || !namesApp) {
    _unnamed = _unnamed || !self.earlierBuild;
    _listed = 0;
    if (!_shown) {
      _shown = YES;
      _since = now;
    }
    return PanelShow;
  }
  if (!_unnamed) {
    return PanelHide;
  }
  _listed += 1;
  return _listed >= kListedReadings ? PanelFinish : PanelShow;
}
@end

#pragma mark - Reading System Settings

static BOOL is_element(id value) {
  return value != nil &&
         CFGetTypeID((__bridge CFTypeRef)value) == AXUIElementGetTypeID();
}

// The values of several attributes of an element in one message; nil when the
// element is gone or does not answer. A value the element lacks is not of the
// type its reader expects, so each reader checks.
static NSArray *ax_values(id element, NSArray *attributes) {
  CFArrayRef values = NULL;
  if (!is_element(element) ||
      AXUIElementCopyMultipleAttributeValues(
          (__bridge AXUIElementRef)element, (__bridge CFArrayRef)attributes, 0,
          &values) != kAXErrorSuccess) {
    return nil;
  }
  NSArray *read = CFBridgingRelease(values);
  return read.count == attributes.count ? read : nil;
}

static NSString *ax_string(id element, CFStringRef attribute) {
  id value = ax_values(element, @[ (__bridge id)attribute ]).firstObject;
  return [value isKindOfClass:NSString.class] ? value : nil;
}

static id ax_element(id element, CFStringRef attribute) {
  id value = ax_values(element, @[ (__bridge id)attribute ]).firstObject;
  return is_element(value) ? value : nil;
}

static NSArray *ax_elements(id element, CFStringRef attribute) {
  id value = ax_values(element, @[ (__bridge id)attribute ]).firstObject;
  return [value isKindOfClass:NSArray.class] ? value : @[];
}

static BOOL ax_struct(id value, AXValueType type, void *into) {
  return CFGetTypeID((__bridge CFTypeRef)value) == AXValueGetTypeID() &&
         AXValueGetValue((__bridge AXValueRef)value, type, into);
}

// An element's frame in display coordinates.
static BOOL ax_frame(id element, CGRect *frame) {
  NSArray *values = ax_values(element, @[
    (__bridge id)kAXPositionAttribute, (__bridge id)kAXSizeAttribute
  ]);
  CGPoint origin;
  CGSize size;
  if (values == nil || !ax_struct(values[0], kAXValueTypeCGPoint, &origin) ||
      !ax_struct(values[1], kAXValueTypeCGSize, &size)) {
    return NO;
  }
  *frame = (CGRect){origin, size};
  return YES;
}

static BOOL has_role(id element, CFStringRef role) {
  return [ax_string(element, kAXRoleAttribute)
      isEqualToString:(__bridge NSString *)role];
}

// The window of System Settings that shows its panes.
static id settings_window(id app) {
  for (id attribute in @[
         (__bridge id)kAXMainWindowAttribute,
         (__bridge id)kAXFocusedWindowAttribute
       ]) {
    id window = ax_element(app, (__bridge CFStringRef)attribute);
    if (has_role(window, kAXWindowRole)) {
      return window;
    }
  }
  for (id window in ax_elements(app, kAXWindowsAttribute)) {
    if (has_role(window, kAXWindowRole)) {
      return window;
    }
  }
  return nil;
}

// What a walk of the window's accessibility tree found.
@interface PaneWalk : NSObject
@property(nonatomic) NSInteger visited;
@property(nonatomic) BOOL sheet;
// The splitter between the sidebar and the pane, and its right edge.
@property(nonatomic) BOOL split;
@property(nonatomic) CGFloat paneLeft;
// Each table or outline, with the scroll areas it is in from the outermost
// in: @[ element, scroll areas ].
@property(nonatomic, strong) NSMutableArray<NSArray *> *lists;
@end

@implementation PaneWalk
- (instancetype)init {
  self = [super init];
  if (self != nil) {
    _lists = [NSMutableArray array];
  }
  return self;
}
@end

// Collects the tables and outlines under an element. It stops at each one (its
// rows are read separately), skips the sidebar, which comes before the
// splitter of the split group, and notes a sheet over the window.
static void walk_pane(id element, NSInteger depth, NSArray *scrollAreas,
                      PaneWalk *found) {
  if (depth > kWalkDepth || found.visited >= kWalkBudget) {
    return;
  }
  found.visited += 1;
  NSArray *values = ax_values(element, @[
    (__bridge id)kAXRoleAttribute, (__bridge id)kAXChildrenAttribute
  ]);
  NSString *role = values[0];
  if (![role isKindOfClass:NSString.class]) {
    return;
  }
  if ([role isEqualToString:(__bridge NSString *)kAXSheetRole]) {
    found.sheet = YES;
    return;
  }
  if ([role isEqualToString:(__bridge NSString *)kAXTableRole] ||
      [role isEqualToString:(__bridge NSString *)kAXOutlineRole]) {
    [found.lists addObject:@[ element, scrollAreas ]];
    return;
  }
  NSArray *children =
      [values[1] isKindOfClass:NSArray.class] ? values[1] : @[];
  NSUInteger first = 0;
  if (!found.split &&
      [role isEqualToString:(__bridge NSString *)kAXSplitGroupRole]) {
    for (NSUInteger index = 0; index < children.count; index++) {
      CGRect splitter;
      if (has_role(children[index], kAXSplitterRole) &&
          ax_frame(children[index], &splitter)) {
        found.split = YES;
        found.paneLeft = CGRectGetMaxX(splitter);
        first = index + 1;
        break;
      }
    }
  }
  if ([role isEqualToString:(__bridge NSString *)kAXScrollAreaRole]) {
    scrollAreas = [scrollAreas arrayByAddingObject:element];
  }
  for (NSUInteger index = first; index < children.count; index++) {
    walk_pane(children[index], depth + 1, scrollAreas, found);
  }
}

// The texts a list row shows: its own and those of the elements in it.
static void row_texts(id element, NSInteger depth,
                      NSMutableArray<NSString *> *texts) {
  if (depth > kRowDepth || texts.count >= kRowTexts) {
    return;
  }
  NSArray *values = ax_values(element, @[
    (__bridge id)kAXValueAttribute, (__bridge id)kAXTitleAttribute,
    (__bridge id)kAXDescriptionAttribute, (__bridge id)kAXChildrenAttribute
  ]);
  for (NSUInteger index = 0; index < 3 && values != nil; index++) {
    NSString *text = values[index];
    if ([text isKindOfClass:NSString.class] && text.length > 0) {
      [texts addObject:text];
    }
  }
  if ([values[3] isKindOfClass:NSArray.class]) {
    for (id child in (NSArray *)values[3]) {
      row_texts(child, depth + 1, texts);
    }
  }
}

// What one reading of System Settings found.
@interface PaneReading : NSObject
@property(nonatomic) CGRect window;
@property(nonatomic, copy) NSString *title;
@property(nonatomic) BOOL sheet;
@property(nonatomic) BOOL hasList;
@property(nonatomic) ListFrames frames;
@property(nonatomic) BOOL namesApp;
@end

@implementation PaneReading
@end

// Reads the open pane of System Settings through its accessibility tree. It
// only reads attributes: it performs no action and sets nothing. It walks the
// window for the list every few seconds and when the list it knew is gone, and
// in between reads only the frames that place the panel.
@interface PaneReader : NSObject
// The names System Settings can show for the app, lowercase; nil to leave the
// rows unread.
@property(nonatomic, strong) NSSet<NSString *> *names;
// nil when the tree cannot be read.
- (PaneReading *)read:(pid_t)pid at:(NSTimeInterval)now;
@end

@implementation PaneReader {
  pid_t _pid;
  id _app;
  id _window;
  id _list;
  NSArray *_scrollAreas;
  BOOL _sheet;
  NSString *_title;
  NSTimeInterval _walkedAt;
  NSTimeInterval _namesAt;
  BOOL _namesApp;
}

- (void)walk:(CGRect)window at:(NSTimeInterval)now {
  PaneWalk *found = [PaneWalk new];
  walk_pane(_window, 0, @[], found);
  _walkedAt = now;
  _sheet = found.sheet;
  id before = _list;
  _list = nil;
  NSMutableArray<NSArray *> *lists = [NSMutableArray array];
  CGRect *frames = calloc(found.lists.count + 1, sizeof(CGRect));
  for (NSArray *list in found.lists) {
    if (ax_frame(list[0], &frames[lists.count])) {
      [lists addObject:list];
    }
  }
  NSInteger picked = pick_list(frames, (NSInteger)lists.count, window,
                               found.split, found.paneLeft);
  free(frames);
  if (picked >= 0) {
    _list = lists[(NSUInteger)picked][0];
    _scrollAreas = lists[(NSUInteger)picked][1];
  }
  // What was read of another list's rows says nothing about this one.
  if (before == nil || _list == nil ||
      !CFEqual((__bridge CFTypeRef)before, (__bridge CFTypeRef)_list)) {
    _namesAt = -INFINITY;
    _namesApp = NO;
  }
}

- (BOOL)frames:(ListFrames *)frames at:(NSTimeInterval)now {
  CGRect list;
  if (!ax_frame(_list, &list)) {
    return NO;
  }
  CGRect box = list;
  CGRect clip = CGRectInfinite;
  for (id area in _scrollAreas) {
    CGRect shown;
    if (!ax_frame(area, &shown)) {
      return NO;
    }
    if (is_list_box(shown, list)) {
      box = CGRectIntersection(box, shown);
    } else {
      clip = CGRectIntersection(clip, shown);
    }
  }
  if (CGRectIsNull(box)) {
    return NO;
  }
  NSArray *rows = ax_elements(_list, kAXRowsAttribute);
  CGRect lastRow = CGRectZero;
  // A last row without a frame of its own is not one to line up with.
  BOOL hasRows = rows.count > 0 && ax_frame(rows.lastObject, &lastRow) &&
                 lastRow.size.height >= 8.0 && lastRow.size.width > 0.0;
  *frames = (ListFrames){list, hasRows, lastRow, box, clip};
  if (self.names != nil && now - _namesAt >= kNamesEvery) {
    _namesAt = now;
    _namesApp = NO;
    for (NSUInteger index = 0; index < MIN(rows.count, kRowsRead); index++) {
      NSMutableArray<NSString *> *texts = [NSMutableArray array];
      row_texts(rows[index], 0, texts);
      if (names_app(texts, self.names)) {
        _namesApp = YES;
        break;
      }
    }
  }
  return YES;
}

- (PaneReading *)read:(pid_t)pid at:(NSTimeInterval)now {
  if (_app == nil || pid != _pid) {
    _pid = pid;
    _app = CFBridgingRelease(AXUIElementCreateApplication(pid));
    AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)_app,
                                   kMessageTimeout);
    _window = nil;
  }
  CGRect window;
  if (_window == nil || !ax_frame(_window, &window)) {
    _window = settings_window(_app);
    _list = nil;
    _walkedAt = -INFINITY;
    if (!ax_frame(_window, &window)) {
      _window = nil;
      return nil;
    }
  }
  NSArray *state = ax_values(_window, @[
    (__bridge id)kAXTitleAttribute, (__bridge id)kAXMinimizedAttribute
  ]);
  // A minimized window still answers with the frame it had.
  if ([state[1] isKindOfClass:NSNumber.class] && [state[1] boolValue]) {
    return nil;
  }
  NSString *title = [state[0] isKindOfClass:NSString.class] ? state[0] : @"";
  // At once for another pane; sooner while there is no list to follow, or a
  // sheet to see close.
  if (![title isEqualToString:_title] ||
      now - _walkedAt >= (_list == nil || _sheet ? kWalkRetry : kWalkEvery)) {
    _title = title;
    [self walk:window at:now];
  }
  PaneReading *reading = [PaneReading new];
  reading.window = window;
  reading.title = title;
  // A sheet takes the focus from the window it covers.
  reading.sheet =
      _sheet || has_role(ax_element(_app, kAXFocusedWindowAttribute),
                         kAXSheetRole);
  ListFrames frames;
  if (_list != nil && [self frames:&frames at:now]) {
    reading.hasList = YES;
    reading.frames = frames;
    reading.namesApp = _namesApp;
  } else {
    _list = nil;
  }
  return reading;
}
@end

// The names System Settings can show for an app, lowercase.
static NSSet<NSString *> *app_names(NSString *appPath) {
  NSMutableSet<NSString *> *names = [NSMutableSet set];
  NSBundle *bundle = [NSBundle bundleWithPath:appPath];
  for (id name in @[
         appPath.lastPathComponent.stringByDeletingPathExtension,
         [NSFileManager.defaultManager displayNameAtPath:appPath]
             .stringByDeletingPathExtension,
         [bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"] ?: @"",
         [bundle objectForInfoDictionaryKey:@"CFBundleName"] ?: @""
       ]) {
    if ([name isKindOfClass:NSString.class] && [name length] > 0) {
      [names addObject:[name lowercaseString]];
    }
  }
  return names;
}

// Whether macOS lets this process read other apps' accessibility trees. It
// only asks macOS: nothing here ever requests the permission.
static BOOL may_read_settings(NSTimeInterval now) {
  static BOOL trusted = NO;
  static NSTimeInterval checkedAt = -INFINITY;
  if (now - checkedAt >= kTrustEvery) {
    trusted = AXIsProcessTrusted();
    checkedAt = now;
  }
  return trusted;
}

// The frontmost on-screen window of System Settings from the window list, for
// when its accessibility tree cannot be read.
static BOOL listed_window_frame(pid_t pid, CGRect *frame) {
  CFArrayRef windows = CGWindowListCopyWindowInfo(
      kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
      kCGNullWindowID);
  if (windows == NULL) {
    return NO;
  }
  NSArray *list = CFBridgingRelease(windows);
  // The list is ordered front to back: the first match is the front window.
  for (NSDictionary *window in list) {
    if ([window[(id)kCGWindowOwnerPID] intValue] != pid ||
        [window[(id)kCGWindowLayer] intValue] != 0) {
      continue;
    }
    CGRect bounds;
    if (CGRectMakeWithDictionaryRepresentation(
            (__bridge CFDictionaryRef)window[(id)kCGWindowBounds], &bounds) &&
        bounds.size.width >= 300.0 && bounds.size.height >= 200.0) {
      *frame = bounds;
      return YES;
    }
  }
  return NO;
}

#pragma mark - Panel

// The panel never becomes key or main, so System Settings keeps focus and the
// drag starts on the first click.
@interface AttachedPanel : NSPanel
@end

@implementation AttachedPanel
- (BOOL)canBecomeKeyWindow {
  return NO;
}
- (BOOL)canBecomeMainWindow {
  return NO;
}
@end

static const CGFloat kCloseSize = 18.0;
static const CGFloat kPointerSize = 16.0;

// What the person drags: the app's icon, its name and one line that says what
// to do. As a row it looks like a row that is not in the list yet (a dashed
// outline in the accent colour); as a card it carries an arrow that points up
// at the list. A drag from anywhere on it but the close button carries the
// app bundle's URL.
@interface ItemView : NSView <NSDraggingSource>
@property(nonatomic) PlacementKind kind;
- (instancetype)initWithApp:(NSString *)appPath title:(NSString *)title;
// Draws `icon` instead of asking LaunchServices for the app's icon.
- (instancetype)initWithApp:(NSString *)appPath
                      title:(NSString *)title
                       icon:(NSImage *)icon;
@end

@implementation ItemView {
  NSURL *_appURL;
  NSImage *_icon;
  NSRect _iconRect;
  NSRect _body;
  NSTextField *_name;
  NSTextField *_hint;
  NSImageView *_pointer;
  NSButton *_close;
  BOOL _dragging;
}

- (instancetype)initWithApp:(NSString *)appPath title:(NSString *)title {
  return [self initWithApp:appPath
                     title:title
                      icon:[NSWorkspace.sharedWorkspace iconForFile:appPath]];
}

- (instancetype)initWithApp:(NSString *)appPath
                      title:(NSString *)title
                       icon:(NSImage *)icon {
  self = [super initWithFrame:NSZeroRect];
  if (self == nil) {
    return nil;
  }
  _appURL = [NSURL fileURLWithPath:appPath isDirectory:YES];
  _icon = icon;
  _name = [NSTextField
      labelWithString:appPath.lastPathComponent.stringByDeletingPathExtension];
  _hint = [NSTextField labelWithString:title];
  _hint.font = [NSFont systemFontOfSize:12.0];
  _hint.textColor = NSColor.secondaryLabelColor;
  for (NSTextField *label in @[ _name, _hint ]) {
    label.lineBreakMode = NSLineBreakByTruncatingTail;
    label.maximumNumberOfLines = 1;
    [self addSubview:label];
  }
  _pointer = [[NSImageView alloc] initWithFrame:NSZeroRect];
  _pointer.image = [NSImage imageWithSystemSymbolName:@"arrow.up.circle.fill"
                             accessibilityDescription:nil];
  _pointer.contentTintColor = NSColor.controlAccentColor;
  [self addSubview:_pointer];
  _close = [NSButton
      buttonWithImage:[NSImage imageWithSystemSymbolName:@"xmark.circle.fill"
                                accessibilityDescription:@"Close"]
               target:self
               action:@selector(closePanel:)];
  _close.bordered = NO;
  _close.contentTintColor = NSColor.tertiaryLabelColor;
  [self addSubview:_close];
  return self;
}

- (void)closePanel:(id)sender {
  exit(0);
}

- (void)setKind:(PlacementKind)kind {
  _kind = kind;
  [self arrange];
}

- (void)setFrameSize:(NSSize)size {
  [super setFrameSize:size];
  [self arrange];
}

- (void)arrange {
  NSSize size = self.bounds.size;
  BOOL row = _kind == PlacementRow;
  if (row) {
    // Icon and name on the left like the list's rows; where a row has its
    // switch, the instruction, right-aligned before the close button.
    _body = self.bounds;
    CGFloat icon = MIN(28.0, size.height - 12.0);
    _iconRect = NSMakeRect(12.0, (size.height - icon) / 2.0, icon, icon);
    _name.font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightMedium];
    NSSize name = _name.cell.cellSize;
    NSSize hint = _hint.cell.cellSize;
    CGFloat nameX = NSMaxX(_iconRect) + 10.0;
    CGFloat closeX = size.width - 10.0 - kCloseSize;
    CGFloat hintRight = closeX - 10.0;
    CGFloat nameWidth =
        MAX(0.0, MIN(ceil(name.width), floor((hintRight - nameX) * 0.45)));
    CGFloat hintLeft = nameX + nameWidth + 12.0 + kPointerSize + 5.0;
    CGFloat hintWidth = MAX(0.0, MIN(ceil(hint.width), hintRight - hintLeft));
    _name.frame = NSMakeRect(nameX, round((size.height - name.height) / 2.0),
                             nameWidth, name.height);
    _hint.frame =
        NSMakeRect(hintRight - hintWidth,
                   round((size.height - hint.height) / 2.0), hintWidth,
                   hint.height);
    _pointer.frame = NSMakeRect(NSMinX(_hint.frame) - 5.0 - kPointerSize,
                                round((size.height - kPointerSize) / 2.0),
                                kPointerSize, kPointerSize);
    _close.frame = NSMakeRect(closeX, round((size.height - kCloseSize) / 2.0),
                              kCloseSize, kCloseSize);
  } else {
    // The card is the lower part; the arrow stands on it.
    _body = NSMakeRect(0.0, 0.0, size.width, kCardHeight);
    _iconRect = NSMakeRect(14.0, (kCardHeight - 52.0) / 2.0, 52.0, 52.0);
    _name.font = [NSFont boldSystemFontOfSize:14.0];
    CGFloat textX = NSMaxX(_iconRect) + 12.0;
    CGFloat textWidth = MAX(0.0, size.width - textX - 36.0);
    _name.frame = NSMakeRect(textX, 40.0, textWidth, 20.0);
    _hint.frame = NSMakeRect(textX, 18.0, textWidth, 18.0);
    _close.frame = NSMakeRect(size.width - 28.0, kCardHeight - 26.0,
                              kCloseSize, kCloseSize);
  }
  _pointer.hidden = !row;
  [self.window invalidateCursorRectsForView:self];
  [self setNeedsDisplay:YES];
}

- (void)drawRect:(NSRect)dirtyRect {
  BOOL row = _kind == PlacementRow;
  CGFloat radius = row ? 8.0 : 14.0;
  NSBezierPath *body =
      [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(_body, 1.0, 1.0)
                                      xRadius:radius
                                      yRadius:radius];
  [(row ? NSColor.controlBackgroundColor : NSColor.windowBackgroundColor)
      setFill];
  [body fill];
  if (row) {
    CGFloat dash[] = {5.0, 3.0};
    [body setLineDash:dash count:2 phase:0.0];
    body.lineWidth = 1.5;
    [NSColor.controlAccentColor setStroke];
  } else {
    [NSColor.separatorColor setStroke];
  }
  [body stroke];
  [_icon drawInRect:_iconRect
           fromRect:NSZeroRect
          operation:NSCompositingOperationSourceOver
           fraction:1.0];
  if (!row) {
    [self drawArrow];
  }
}

// An arrow pointing up from the card at the list.
- (void)drawArrow {
  CGFloat midX = NSMidX(self.bounds);
  CGFloat top = NSMaxY(self.bounds);
  CGFloat head = 14.0;
  NSColor *color = NSColor.controlAccentColor;
  [color setStroke];
  [color setFill];

  NSBezierPath *shaft = [NSBezierPath bezierPath];
  shaft.lineWidth = 5.0;
  shaft.lineCapStyle = NSLineCapStyleRound;
  [shaft moveToPoint:NSMakePoint(midX, kCardHeight + 4.0)];
  [shaft lineToPoint:NSMakePoint(midX, top - head)];
  [shaft stroke];

  NSBezierPath *tip = [NSBezierPath bezierPath];
  [tip moveToPoint:NSMakePoint(midX, top)];
  [tip lineToPoint:NSMakePoint(midX - head, top - head - 2.0)];
  [tip lineToPoint:NSMakePoint(midX + head, top - head - 2.0)];
  [tip closePath];
  [tip fill];
}

// The labels and the arrow start the drag too: everything on the row or card
// but the close button is this view.
- (NSView *)hitTest:(NSPoint)point {
  NSView *hit = [super hitTest:point];
  if (hit == nil || hit == _close) {
    return hit;
  }
  return NSPointInRect([self convertPoint:point fromView:self.superview], _body)
             ? self
             : nil;
}

- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  return YES;
}

- (void)resetCursorRects {
  [self addCursorRect:_body cursor:NSCursor.openHandCursor];
}

- (void)mouseDown:(NSEvent *)event {
  _dragging = NO;
}

- (void)mouseDragged:(NSEvent *)event {
  if (_dragging) {
    return;
  }
  _dragging = YES;
  // NSURL writes public.file-url, the type Finder puts on the pasteboard when
  // an app is dragged out of a Finder window.
  NSDraggingItem *item =
      [[NSDraggingItem alloc] initWithPasteboardWriter:_appURL];
  [item setDraggingFrame:_iconRect contents:_icon];
  [self beginDraggingSessionWithItems:@[ item ] event:event source:self];
}

- (NSDragOperation)draggingSession:(NSDraggingSession *)session
    sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
  return context == NSDraggingContextOutsideApplication
             ? (NSDragOperationCopy | NSDragOperationLink |
                NSDragOperationGeneric)
             : NSDragOperationNone;
}

- (void)draggingSession:(NSDraggingSession *)session
           endedAtPoint:(NSPoint)screenPoint
              operation:(NSDragOperation)operation {
  _dragging = NO;
}
@end

static NSPanel *gPanel = nil;
static ItemView *gItem = nil;
static PaneReader *gReader = nil;
static PaneTracker *gTracker = nil;
static NSMutableArray *gSources = nil; // keeps dispatch sources alive
// When the panel was last placed as the row, and when it last moved.
static NSTimeInterval gRowAt = -INFINITY;
static NSTimeInterval gMovedAt = -INFINITY;

static NSPanel *make_panel(ItemView *item) {
  NSPanel *panel = [[AttachedPanel alloc]
      initWithContentRect:NSMakeRect(0, 0, kCardWidth,
                                     kCardHeight + kArrowHeight)
                styleMask:NSWindowStyleMaskBorderless |
                          NSWindowStyleMaskNonactivatingPanel
                  backing:NSBackingStoreBuffered
                    defer:NO];
  panel.level = NSFloatingWindowLevel;
  panel.opaque = NO;
  panel.backgroundColor = NSColor.clearColor;
  panel.hasShadow = YES;
  panel.hidesOnDeactivate = NO;
  panel.floatingPanel = YES;
  panel.becomesKeyOnlyIfNeeded = YES;
  panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                             NSWindowCollectionBehaviorFullScreenAuxiliary |
                             NSWindowCollectionBehaviorIgnoresCycle;
  panel.contentView = item;
  return panel;
}

// What the display a window is on leaves free of the menu bar and the Dock.
static CGRect visible_frame(CGRect window) {
  NSArray<NSScreen *> *screens = NSScreen.screens;
  if (screens.count == 0) {
    return window;
  }
  CGFloat primary = screens.firstObject.frame.size.height;
  CGRect *displays = calloc(screens.count, sizeof(CGRect));
  for (NSUInteger index = 0; index < screens.count; index++) {
    displays[index] = flip_rect(screens[index].frame, primary);
  }
  NSInteger display = display_for(window, displays, (NSInteger)screens.count);
  free(displays);
  return flip_rect(screens[(NSUInteger)display].visibleFrame, primary);
}

static BOOL hide_panel(void) {
  if (!gPanel.visible) {
    return NO;
  }
  [gPanel orderOut:nil];
  return YES;
}

// Puts the panel at a placement; YES when that changed anything on screen.
static BOOL show_panel(Placement placement, NSTimeInterval now) {
  if (placement.kind == PlacementRow) {
    gRowAt = now;
  } else if (gPanel.visible && gItem.kind == PlacementRow &&
             now - gRowAt < kRowHold) {
    return NO;
  }
  NSRect target = flip_rect(placement.frame,
                            NSScreen.screens.firstObject.frame.size.height);
  BOOL changed = NO;
  if (!NSEqualRects(gPanel.frame, target)) {
    [gPanel setFrame:target display:YES];
    changed = YES;
  }
  if (gItem.kind != placement.kind) {
    gItem.kind = placement.kind;
    changed = YES;
  }
  if (!gPanel.visible) {
    [gPanel orderFrontRegardless];
    changed = YES;
  }
  if (changed) {
    [gPanel invalidateShadow];
  }
  return changed;
}

// Shows the panel at the list of the System Settings window while System
// Settings is the frontmost app on the pane the panel belongs to, and hides it
// otherwise; YES when that changed anything on screen.
static BOOL follow(NSTimeInterval now) {
  NSRunningApplication *settings =
      [NSRunningApplication
          runningApplicationsWithBundleIdentifier:kSettingsBundleId]
          .firstObject;
  NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
  if (settings == nil ||
      front.processIdentifier != settings.processIdentifier) {
    return hide_panel();
  }
  pid_t pid = settings.processIdentifier;
  PaneReading *pane =
      may_read_settings(now) ? [gReader read:pid at:now] : nil;
  CGRect window;
  if (pane != nil) {
    window = pane.window;
  } else if (!listed_window_frame(pid, &window)) {
    return hide_panel();
  }
  PanelAction action = pane == nil ? PanelShow
                                   : [gTracker actionForTitle:pane.title
                                                      hasList:pane.hasList
                                                        sheet:pane.sheet
                                                     namesApp:pane.namesApp
                                                           at:now];
  if (action == PanelFinish) {
    exit(0);
  }
  if (action == PanelHide) {
    return hide_panel();
  }
  BOOL hasList = pane != nil && pane.hasList;
  ListFrames frames = {CGRectZero, NO, CGRectZero, CGRectZero, CGRectZero};
  if (hasList) {
    frames = pane.frames;
  }
  return show_panel(
      place_panel(hasList ? &frames : NULL, window, visible_frame(window)),
      now);
}

static void tick(void) {
  NSTimeInterval now = NSProcessInfo.processInfo.systemUptime;
  if (follow(now)) {
    gMovedAt = now;
  }
  NSTimeInterval wait =
      now - gMovedAt < kMovingFor ? kMovingInterval : kRestInterval;
  dispatch_after(
      dispatch_time(DISPATCH_TIME_NOW, (int64_t)(wait * NSEC_PER_SEC)),
      dispatch_get_main_queue(), ^{
        tick();
      });
}

static void exitOn(dispatch_source_t source) {
  dispatch_source_set_event_handler(source, ^{
    exit(0);
  });
  dispatch_resume(source);
  [gSources addObject:source];
}

#pragma mark - Snapshot

// The mock --snapshot draws, in display coordinates.
typedef struct {
  CGRect window;
  BOOL hasList;
  CGRect list;
  NSInteger rows; // kRowHeight each, from the top of the list
  CGRect clip;
  BOOL hasScreen;
  CGRect screen; // what the display leaves free of the menu bar and the Dock
} Scene;

// The bar with + and - under the rows of a privacy list.
static const CGFloat kFooterHeight = 28.0;

// Draws the mock: the desktop, the System Settings window with its sidebar,
// and the list with its rows, cut off where the pane's scroll area ends.
@interface SceneView : NSView
@property(nonatomic) Scene scene;
@property(nonatomic) CGRect canvas;
@end

@implementation SceneView
- (BOOL)isFlipped {
  return YES;
}

- (NSColor *)shade:(CGFloat)light dark:(CGFloat)dark {
  BOOL isDark = [[self.effectiveAppearance
      bestMatchFromAppearancesWithNames:@[
        NSAppearanceNameAqua, NSAppearanceNameDarkAqua
      ]] isEqualToString:NSAppearanceNameDarkAqua];
  return [NSColor colorWithWhite:isDark ? dark : light alpha:1.0];
}

- (void)drawRect:(NSRect)dirtyRect {
  Scene scene = self.scene;
  NSAffineTransform *toDisplay = [NSAffineTransform transform];
  [toDisplay translateXBy:-self.canvas.origin.x yBy:-self.canvas.origin.y];
  [toDisplay concat];

  // The desktop, darker where the display ends or the Dock and menu bar are.
  [[self shade:0.30 dark:0.04] setFill];
  NSRectFill(self.canvas);
  CGRect desktop = scene.hasScreen
                       ? CGRectIntersection(self.canvas, scene.screen)
                       : self.canvas;
  if (!CGRectIsNull(desktop)) {
    [[self shade:0.42 dark:0.10] setFill];
    NSRectFill(desktop);
  }

  NSBezierPath *window = [NSBezierPath bezierPathWithRoundedRect:scene.window
                                                         xRadius:10.0
                                                         yRadius:10.0];
  [[self shade:0.925 dark:0.16] setFill];
  [window fill];
  [NSGraphicsContext saveGraphicsState];
  [window addClip];
  [[self shade:0.87 dark:0.12] setFill];
  NSRectFill(CGRectMake(scene.window.origin.x, scene.window.origin.y,
                        MIN(kSidebarWidth, scene.window.size.width * 0.4),
                        scene.window.size.height));
  if (scene.hasList) {
    NSRectClip(scene.clip);
    [self drawList:scene];
  }
  [NSGraphicsContext restoreGraphicsState];
}

- (void)drawList:(Scene)scene {
  CGRect list = scene.list;
  CGFloat rowsBottom = scene.rows > 0 ? list.origin.y + scene.rows * kRowHeight
                                      : CGRectGetMaxY(list);
  NSColor *ink = [self shade:0.70 dark:0.42];
  NSDictionary *text = @{
    NSFontAttributeName : [NSFont systemFontOfSize:13.0],
    NSForegroundColorAttributeName : ink
  };
  // The box around the rows and the bar with + and - under them.
  [[self shade:0.955 dark:0.21] setFill];
  [[NSBezierPath
      bezierPathWithRoundedRect:CGRectMake(list.origin.x, list.origin.y,
                                           list.size.width,
                                           rowsBottom - list.origin.y +
                                               kFooterHeight)
                        xRadius:8.0
                        yRadius:8.0] fill];
  for (NSInteger row = 0; row < scene.rows; row++) {
    CGFloat top = list.origin.y + row * kRowHeight;
    [ink setFill];
    // An app's icon, its name and its switch.
    [[NSBezierPath
        bezierPathWithRoundedRect:CGRectMake(list.origin.x + 12.0, top + 10.0,
                                             24.0, 24.0)
                          xRadius:6.0
                          yRadius:6.0] fill];
    [[NSBezierPath
        bezierPathWithRoundedRect:CGRectMake(list.origin.x + 48.0, top + 18.0,
                                             90.0 + 16.0 * (row % 3), 8.0)
                          xRadius:4.0
                          yRadius:4.0] fill];
    [[NSBezierPath
        bezierPathWithRoundedRect:CGRectMake(CGRectGetMaxX(list) - 46.0,
                                             top + 12.0, 34.0, 20.0)
                          xRadius:10.0
                          yRadius:10.0] fill];
    [[self shade:0.84 dark:0.30] setFill];
    NSRectFill(CGRectMake(list.origin.x, top + kRowHeight - 1.0,
                          list.size.width, 1.0));
  }
  if (scene.rows == 0) {
    NSString *empty = @"No Items";
    NSSize size = [empty sizeWithAttributes:text];
    [empty drawAtPoint:NSMakePoint(CGRectGetMidX(list) - size.width / 2.0,
                                   CGRectGetMidY(list) - size.height / 2.0)
        withAttributes:text];
  }
  [@"+     -" drawAtPoint:NSMakePoint(list.origin.x + 14.0, rowsBottom + 5.0)
           withAttributes:text];
}
@end

// The icon a bundle names in its Info.plist, read from its own Resources, else a
// generic app symbol. The snapshot reads no LaunchServices: it hung on a fresh
// CI runner for a bundle LaunchServices had never seen.
static NSImage *bundle_icon(NSString *appPath) {
  NSString *contents = [appPath stringByAppendingPathComponent:@"Contents"];
  NSDictionary *info = [NSDictionary
      dictionaryWithContentsOfFile:[contents stringByAppendingPathComponent:@"Info.plist"]];
  NSString *name = [info[@"CFBundleIconFile"] isKindOfClass:NSString.class]
                       ? info[@"CFBundleIconFile"]
                       : nil;
  if (name.length > 0) {
    if (name.pathExtension.length == 0) {
      name = [name stringByAppendingPathExtension:@"icns"];
    }
    NSImage *icon = [[NSImage alloc]
        initWithContentsOfFile:[[contents stringByAppendingPathComponent:@"Resources"]
                                   stringByAppendingPathComponent:name]];
    if (icon != nil) {
      return icon;
    }
  }
  return [NSImage imageWithSystemSymbolName:@"app.fill" accessibilityDescription:nil];
}

static int write_snapshot(NSString *path, NSString *appPath, NSString *title,
                          Scene scene, BOOL dark) {
  ListFrames frames = {scene.list, scene.rows > 0, CGRectZero, scene.list,
                       scene.clip};
  if (scene.rows > 0) {
    frames.lastRow = CGRectMake(
        scene.list.origin.x, scene.list.origin.y + (scene.rows - 1) * kRowHeight,
        scene.list.size.width, kRowHeight);
  }
  Placement placement =
      place_panel(scene.hasList ? &frames : NULL, scene.window,
                  scene.hasScreen ? scene.screen : CGRectInfinite);
  CGRect canvas = CGRectIntegral(
      CGRectInset(CGRectUnion(scene.window, placement.frame), -24.0, -24.0));
  NSRect bounds = NSMakeRect(0, 0, canvas.size.width, canvas.size.height);
  NSWindow *window =
      [[NSWindow alloc] initWithContentRect:bounds
                                  styleMask:NSWindowStyleMaskBorderless
                                    backing:NSBackingStoreBuffered
                                      defer:NO];
  SceneView *view = [[SceneView alloc] initWithFrame:bounds];
  view.scene = scene;
  view.canvas = canvas;
  view.appearance = [NSAppearance
      appearanceNamed:dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];
  window.contentView = view;
  ItemView *item = [[ItemView alloc] initWithApp:appPath
                                            title:title
                                             icon:bundle_icon(appPath)];
  item.frame = NSMakeRect(placement.frame.origin.x - canvas.origin.x,
                          placement.frame.origin.y - canvas.origin.y,
                          placement.frame.size.width,
                          placement.frame.size.height);
  item.kind = placement.kind;
  [view addSubview:item];

  NSBitmapImageRep *image = [view bitmapImageRepForCachingDisplayInRect:bounds];
  [view cacheDisplayInRect:bounds toBitmapImageRep:image];
  BOOL bmp = [path.pathExtension.lowercaseString isEqualToString:@"bmp"];
  NSData *data = [image representationUsingType:bmp ? NSBitmapImageFileTypeBMP
                                                    : NSBitmapImageFileTypePNG
                                     properties:@{}];
  BOOL written = [data writeToFile:path atomically:YES];
  printf("{\"snapshot\":%s,\"placement\":\"%s\",\"panel\":[%.0f,%.0f,%.0f,"
         "%.0f],\"canvas\":[%.0f,%.0f,%.0f,%.0f]}\n",
         written ? "true" : "false",
         placement.kind == PlacementRow ? "row" : "card",
         placement.frame.origin.x, placement.frame.origin.y,
         placement.frame.size.width, placement.frame.size.height,
         canvas.origin.x, canvas.origin.y, canvas.size.width,
         canvas.size.height);
  return written ? 0 : 1;
}

static BOOL parse_rect(NSString *text, CGRect *rect) {
  double x, y, width, height;
  if (sscanf(text.UTF8String, "%lf,%lf,%lf,%lf", &x, &y, &width, &height) !=
          4 ||
      width <= 0.0 || height <= 0.0) {
    return NO;
  }
  *rect = CGRectMake(x, y, width, height);
  return YES;
}

#pragma mark - Main

static void usage(void) {
  fprintf(stderr,
          "usage: permission-drag --app <path.app> [--title <text>] "
          "[--parent <pid>] [--earlier-build]\n"
          "       permission-drag --app <path.app> [--title <text>] "
          "--snapshot <file> [--window x,y,w,h] [--list x,y,w,h "
          "[--rows <count>]] [--clip x,y,w,h] [--screen x,y,w,h] "
          "[--appearance light|dark]\n");
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSString *appPath = nil;
    NSString *title = @"Drag this into the list above";
    NSString *snapshot = nil;
    pid_t parent = 0;
    BOOL earlierBuild = NO;
    BOOL dark = NO;
    BOOL hasClip = NO;
    Scene scene = {.window = CGRectMake(100, 80, 715, 650)};
    for (int i = 1; i < argc; i++) {
      NSString *arg = @(argv[i]);
      if ([arg isEqualToString:@"--earlier-build"]) {
        earlierBuild = YES;
        continue;
      }
      if (i + 1 >= argc) {
        usage();
        return 2;
      }
      NSString *value = @(argv[++i]);
      BOOL understood = YES;
      if ([arg isEqualToString:@"--app"]) {
        appPath = value.stringByStandardizingPath;
      } else if ([arg isEqualToString:@"--title"]) {
        title = value;
      } else if ([arg isEqualToString:@"--parent"]) {
        parent = (pid_t)value.intValue;
      } else if ([arg isEqualToString:@"--snapshot"]) {
        snapshot = value;
      } else if ([arg isEqualToString:@"--window"]) {
        understood = parse_rect(value, &scene.window);
      } else if ([arg isEqualToString:@"--list"]) {
        understood = scene.hasList = parse_rect(value, &scene.list);
      } else if ([arg isEqualToString:@"--rows"]) {
        scene.rows = MAX(0, value.integerValue);
      } else if ([arg isEqualToString:@"--clip"]) {
        understood = hasClip = parse_rect(value, &scene.clip);
      } else if ([arg isEqualToString:@"--screen"]) {
        understood = scene.hasScreen = parse_rect(value, &scene.screen);
      } else if ([arg isEqualToString:@"--appearance"]) {
        dark = [value isEqualToString:@"dark"];
      } else {
        understood = NO;
      }
      if (!understood) {
        usage();
        return 2;
      }
    }
    BOOL directory = NO;
    if (appPath == nil ||
        ![NSFileManager.defaultManager fileExistsAtPath:appPath
                                            isDirectory:&directory] ||
        !directory) {
      fprintf(stderr, "permission-drag: --app must name an existing .app bundle\n");
      usage();
      return 2;
    }
    if (snapshot != nil) {
      if (!hasClip) {
        // The pane: right of the sidebar and under the title bar.
        CGFloat sidebar = MIN(kSidebarWidth, scene.window.size.width * 0.4);
        scene.clip = CGRectMake(scene.window.origin.x + sidebar,
                                scene.window.origin.y + 52.0,
                                scene.window.size.width - sidebar,
                                scene.window.size.height - 52.0);
      }
      [NSApplication sharedApplication];
      return write_snapshot(snapshot, appPath, title, scene, dark);
    }
    if (parent > 0 && kill(parent, 0) != 0) {
      return 0;
    }

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    gSources = [NSMutableArray array];
    for (int sig = 0; sig < 3; sig++) {
      int signals[] = {SIGTERM, SIGINT, SIGHUP};
      signal(signals[sig], SIG_IGN);
      exitOn(dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL,
                                    (uintptr_t)signals[sig], 0,
                                    dispatch_get_main_queue()));
    }
    if (parent > 0) {
      exitOn(dispatch_source_create(DISPATCH_SOURCE_TYPE_PROC,
                                    (uintptr_t)parent, DISPATCH_PROC_EXIT,
                                    dispatch_get_main_queue()));
    }

    gItem = [[ItemView alloc] initWithApp:appPath title:title];
    gPanel = make_panel(gItem);
    gReader = [PaneReader new];
    gReader.names = earlierBuild ? nil : app_names(appPath);
    gTracker = [PaneTracker new];
    gTracker.earlierBuild = earlierBuild;
    tick();
    [NSApp run];
  }
  return 0;
}
