#import "buddy-strings.h"
#import <Cocoa/Cocoa.h>

#import "opencua-control.h"
#import "buddy-history.h"

static const CGFloat kNonNotchRestingWidth = 132;
static const CGFloat kNonNotchRestingHeight = 22;
static const CGFloat kNotchRestingWidth = 204;
static const CGFloat kExpandedWidth = 456;
static const CGFloat kExpandedHeight = 228;
static const CGFloat kSettingsHeight = 190;
static const NSInteger kHistoryRows = 4;

typedef NS_ENUM(NSInteger, HudButton) {
  HudButtonNone = -1,
  HudButtonPause = 0,
  HudButtonSettings = 1,
  HudButtonSendPrompt = 2,
  HudButtonLasso = 3,
  HudButtonDraw = 4,
  HudButtonVoice = 5,
  HudButtonClearAttachment = 6,
  HudButtonBack = 7,
  HudButtonToggleFollow = 8,
  HudButtonToggleVoiceOut = 9,
  HudButtonTogglePlacement = 10,
  HudButtonHideHud = 11,
  HudButtonSpeech = 12,
  HudButtonHistory,
  HudButtonLastAnswer,
  HudButtonClearHistory,
  HudButtonClearNotes,
  HudButtonRemedy,
  HudButtonTourSkip,
  HudButtonTourBack,
  HudButtonTourNext,
  HudButtonHistoryRow,
  HudButtonHistoryEnd = HudButtonHistoryRow + kHistoryRows - 1,
};

static const NSInteger kBuddyTourSteps = 4;

@interface StatusView : NSView
@property(nonatomic, copy) NSString *state;
@property(nonatomic, copy) NSString *text;
@property(nonatomic, copy) NSString *detail;
@property(nonatomic, copy) NSString *replyText;
@property(nonatomic, copy) NSString *continuingSubject;
@property(nonatomic, copy) NSString *speechDetail;
@property(nonatomic) BOOL speaking;
@property(nonatomic, readonly) NSString *displayState;
@property(nonatomic, copy) NSString *harnessBadge;
@property(nonatomic, copy) NSString *attachmentLabel;
@property(nonatomic, copy) NSString *activeAgent;
@property(nonatomic, copy) NSArray<NSString *> *installedAgents;
@property(nonatomic, copy) NSString *hotkeyLabel;
@property(nonatomic, copy) NSString *placementMode;
@property(nonatomic) CGFloat phase;
@property(nonatomic) OpencuaControl control;
@property(nonatomic) HudButton hovered;
@property(nonatomic) NSInteger hoveredAgent;
@property(nonatomic) BOOL expanded;
@property(nonatomic) BOOL showingSettings;
@property(nonatomic) BOOL showingHistory;
@property(nonatomic) BuddyFailure failure;
@property(nonatomic, copy) void (^openRemedy)(NSString *target);
@property(nonatomic) BOOL showingTour;
@property(nonatomic) NSInteger tourStep;
@property(nonatomic, copy) NSArray<NSDictionary *> *historyEntries;
@property(nonatomic, copy) NSArray<NSDictionary *> *historyRows;
@property(nonatomic) NSInteger historyOffset;
@property(nonatomic) CGFloat historyWheel;
@property(nonatomic) NSTimeInterval clearDeadline;
@property(nonatomic) BOOL clearFailed;
@property(nonatomic) BOOL hasHardwareNotch;
@property(nonatomic) BOOL cursorFollowEnabled;
@property(nonatomic) BOOL speakAnswersEnabled;
@property(nonatomic, strong) NSTextField *promptField;
@property(nonatomic, strong) NSTextField *searchField;
@property(nonatomic, copy) void (^pressed)(HudButton button);
@property(nonatomic, copy) void (^agentSelected)(NSString *agentId);
@property(nonatomic, copy) void (^restingClicked)(void);
@property(nonatomic, copy) void (^promptFieldFocused)(void);
- (NSRect)rectForButton:(HudButton)button;
- (NSRect)rectForAgentIndex:(NSInteger)index;
- (NSRect)rectForPromptInput;
- (HudButton)buttonAt:(NSPoint)point;
- (NSInteger)agentIndexAt:(NSPoint)point;
- (void)syncPromptFieldLayout;
- (void)showHistory:(NSArray<NSDictionary *> *)entries;
- (void)filterHistory;
@end

static NSString *agent_display_name(NSString *agentId) {
  NSString *key = agentId.lowercaseString;
  if ([key isEqualToString:@"claude"])
    return @"Claude";
  if ([key isEqualToString:@"codex"])
    return @"Codex";
  if ([key isEqualToString:@"omo"])
    return @"OmO";
  if ([key isEqualToString:@"hermes"])
    return @"Hermes";
  if ([key isEqualToString:@"openclaw"])
    return @"OpenClaw";
  if ([key isEqualToString:@"grok"])
    return @"Grok";
  if ([key isEqualToString:@"bop"])
    return @"Bop";
  return agentId.length > 0 ? agentId : @"Buddy";
}

static NSColor *status_color(NSString *state) {
  if ([state isEqualToString:@"listening"] ||
      [state isEqualToString:@"hearing"])
    return [NSColor colorWithRed:1.0 green:0.30 blue:0.28 alpha:1];
  if ([state isEqualToString:@"thinking"] || [state isEqualToString:@"working"])
    return [NSColor colorWithRed:0.28 green:0.56 blue:1.0 alpha:1];
  if ([state isEqualToString:@"speaking"])
    return [NSColor colorWithRed:0.70 green:0.48 blue:1.0 alpha:1];
  if ([state isEqualToString:@"done"])
    return [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1];
  if ([state isEqualToString:@"error"] || [state isEqualToString:@"paused"])
    return [NSColor colorWithRed:1.0 green:0.60 blue:0.16 alpha:1];
  return [NSColor colorWithRed:0.25 green:0.82 blue:0.50 alpha:1];
}

static BOOL status_pulses(NSString *state) {
  return [state isEqualToString:@"listening"] ||
         [state isEqualToString:@"hearing"] ||
         [state isEqualToString:@"thinking"] ||
         [state isEqualToString:@"working"] ||
         [state isEqualToString:@"speaking"];
}

static NSSize status_size_for_state(BOOL hasNotch, CGFloat notchHeight,
                                    BOOL expanded, BOOL showingSettings) {
  if (expanded) {
    return NSMakeSize(kExpandedWidth,
                      showingSettings ? kSettingsHeight : kExpandedHeight);
  }
  if (hasNotch) {
    CGFloat h = notchHeight > 20 ? notchHeight : 32;
    return NSMakeSize(kNotchRestingWidth, h);
  }
  return NSMakeSize(kNonNotchRestingWidth, kNonNotchRestingHeight);
}

static NSBezierPath *capsule_path(NSRect bounds, CGFloat radius, BOOL flatTop) {
  if (!flatTop) {
    return [NSBezierPath bezierPathWithRoundedRect:bounds
                                           xRadius:radius
                                           yRadius:radius];
  }
  CGFloat minX = NSMinX(bounds);
  CGFloat maxX = NSMaxX(bounds);
  CGFloat minY = NSMinY(bounds);
  CGFloat maxY = NSMaxY(bounds);
  CGFloat r = MIN(radius, MIN(bounds.size.width / 2, bounds.size.height));
  NSBezierPath *path = [NSBezierPath bezierPath];
  [path moveToPoint:NSMakePoint(minX, minY)];
  [path lineToPoint:NSMakePoint(maxX, minY)];
  [path lineToPoint:NSMakePoint(maxX, maxY - r)];
  [path appendBezierPathWithArcWithCenter:NSMakePoint(maxX - r, maxY - r)
                                   radius:r
                               startAngle:0
                                 endAngle:90
                                clockwise:NO];
  [path lineToPoint:NSMakePoint(minX + r, maxY)];
  [path appendBezierPathWithArcWithCenter:NSMakePoint(minX + r, maxY - r)
                                   radius:r
                               startAngle:90
                                 endAngle:180
                                clockwise:NO];
  [path closePath];
  return path;
}

static void draw_sf_symbol(NSString *name, NSRect rect, CGFloat pointSize,
                           NSColor *tint) {
  NSImageSymbolConfiguration *cfg = [[NSImageSymbolConfiguration
      configurationWithPointSize:pointSize
                          weight:NSFontWeightMedium]
      configurationByApplyingConfiguration:
          [NSImageSymbolConfiguration
              configurationWithHierarchicalColor:tint]];
  NSImage *img = [[NSImage imageWithSystemSymbolName:name
                            accessibilityDescription:name]
      imageWithSymbolConfiguration:cfg];
  if (img == nil)
    return;
  NSSize sz = img.size;
  [img drawInRect:NSMakeRect(NSMidX(rect) - sz.width / 2,
                             NSMidY(rect) - sz.height / 2, sz.width, sz.height)
         fromRect:NSZeroRect
        operation:NSCompositingOperationSourceOver
         fraction:1
   respectFlipped:YES
            hints:nil];
}

@implementation StatusView
// Playback overlays the activity feed; a feed update during playback is
// still the state to show when the speech task finishes.
- (NSString *)displayState {
  return self.speaking ? @"speaking" : self.state;
}
- (instancetype)initWithFrame:(NSRect)frame {
  self = [super initWithFrame:frame];
  if (self != nil) {
    _hovered = HudButtonNone;
    _hoveredAgent = -1;
    _installedAgents = @[];
    _activeAgent = @"";
    _hotkeyLabel = @"ctrl+opt";
    _placementMode = @"auto";

    _promptField = [[NSTextField alloc] initWithFrame:NSZeroRect];
    _searchField = [[NSTextField alloc] initWithFrame:NSZeroRect];
    for (NSTextField *field in @[_promptField, _searchField]) {
      field.bordered = NO;
      field.drawsBackground = NO;
      field.focusRingType = NSFocusRingTypeNone;
      field.font = [NSFont systemFontOfSize:13 weight:NSFontWeightRegular];
      field.textColor = NSColor.whiteColor;
      field.usesSingleLineMode = YES;
      field.cell.scrollable = YES;
      field.hidden = YES;
      [self addSubview:field];
    }
  }
  return self;
}
- (BOOL)isFlipped {
  return YES;
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  (void)event;
  return YES;
}
- (NSView *)hitTest:(NSPoint)point {
  NSView *hit = [super hitTest:point];
  // The first click must reach our controller before the field editor can take key.
  if ((hit == self.searchField || hit == self.promptField) && !self.window.isKeyWindow)
    return self;
  return hit;
}
- (NSRect)searchBox {
  return NSMakeRect(16, 48, NSWidth(self.bounds) - 32, 30);
}
- (void)setFrameSize:(NSSize)size {
  [super setFrameSize:size];
  if (self.expanded) [self syncPromptFieldLayout];
}
- (NSRect)rectForPromptInput {
  if (!self.expanded || self.showingSettings || self.showingHistory || self.showingTour)
    return NSZeroRect;
  CGFloat y = self.attachmentLabel.length > 0 ? 78 : 50;
  return NSMakeRect(16, y, self.bounds.size.width - 32, 36);
}
- (void)syncPromptFieldLayout {
  if (![_searchField.placeholderAttributedString.string isEqual:buddy_t(@"Search prompts and answers")])
    _searchField.placeholderAttributedString = [[NSAttributedString alloc]
        initWithString:buddy_t(@"Search prompts and answers")
        attributes:@{NSForegroundColorAttributeName:[NSColor colorWithWhite:0.68 alpha:1],
                     NSFontAttributeName:[NSFont systemFontOfSize:12.5]}];
  self.searchField.hidden = !self.expanded || !self.showingHistory;
  if (!self.searchField.hidden)
    self.searchField.frame = NSMakeRect(46, 54, MAX(0, NSWidth(self.bounds) - 72), 20);
  BOOL show = self.expanded && !self.showingSettings && !self.showingHistory && !self.showingTour;
  self.promptField.hidden = !show;
  if (!show)
    return;
  NSRect box = [self rectForPromptInput];
  self.promptField.frame =
      NSMakeRect(NSMinX(box) + 12, NSMinY(box) + 8, box.size.width - 48, 20);
  NSString *placeholder =
      self.attachmentLabel.length > 0
          ? buddy_t(@"Ask about this selection…")
          : buddy_t(@"Ask Buddy or say “guide me”…");
  if (self.continuingSubject.length)
    placeholder = [buddy_t(@"Continue: ") stringByAppendingString:self.continuingSubject];
  self.promptField.placeholderAttributedString = [[NSAttributedString alloc]
      initWithString:placeholder
          attributes:@{
            NSForegroundColorAttributeName :
                [NSColor colorWithWhite:0.52 alpha:1],
            NSFontAttributeName :
                [NSFont systemFontOfSize:12.5 weight:NSFontWeightRegular],
          }];
}
- (void)showHistory:(NSArray<NSDictionary *> *)entries {
  self.showingSettings = NO;
  self.showingTour = NO;
  self.showingHistory = YES;
  self.historyEntries = entries;
  self.clearFailed = NO;
  self.searchField.stringValue = @"";
  [self filterHistory];
  [self syncPromptFieldLayout];
}
- (void)filterHistory {
  self.clearDeadline = 0;
  NSString *query = self.searchField.stringValue;
  NSStringCompareOptions options = NSCaseInsensitiveSearch | NSDiacriticInsensitiveSearch;
  if (!query.length) self.historyRows = self.historyEntries;
  else {
    NSMutableArray *matches = [NSMutableArray new];
    for (NSDictionary *row in self.historyEntries) {
      if ([row[@"prompt"] rangeOfString:query options:options].location != NSNotFound ||
          [buddy_history_body(row) rangeOfString:query options:options].location != NSNotFound)
        [matches addObject:row];
    }
    self.historyRows = matches;
  }
  self.historyOffset = 0;
  self.historyWheel = 0;
  [self setNeedsDisplay:YES];
}
- (void)scrollWheel:(NSEvent *)event {
  [self scrollHistoryBy:-event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 1 : 32)];
}
- (void)scrollHistoryBy:(CGFloat)delta {
  if (!self.showingHistory) return;
  self.historyWheel += delta;
  NSInteger rows = (NSInteger)(self.historyWheel / 32);
  self.historyWheel -= rows * 32;
  NSInteger last = MAX(0, (NSInteger)self.historyRows.count - kHistoryRows);
  self.historyOffset = MAX(0, MIN(last, self.historyOffset + rows));
  [self setNeedsDisplay:YES];
}
- (NSDictionary *)remedy {
  if (self.failure) return buddy_current_remedy(self.failure);
  return self.installedAgents.count ? nil : buddy_current_remedy(BuddyFailureAgent);
}
- (NSRect)rectForButton:(HudButton)button {
  if (!self.expanded)
    return NSZeroRect;
  NSRect b = self.bounds;
  if (self.showingTour) {
    if (button == HudButtonTourSkip) return NSMakeRect(24, 168, 96, 36);
    if (button == HudButtonTourBack && self.tourStep > 0) return NSMakeRect(228, 168, 96, 36);
    if (button == HudButtonTourNext) return NSMakeRect(336, 168, 96, 36);
    return NSZeroRect;
  }
  if (self.showingHistory) {
    if (button == HudButtonBack) return NSMakeRect(16, 14, 68, 26);
    if (button == HudButtonClearHistory && self.historyEntries.count)
      return NSMakeRect(NSWidth(b) - 158, 14, 142, 26);
    NSInteger slot = button - HudButtonHistoryRow;
    if (slot >= 0 && slot < kHistoryRows &&
        self.historyOffset + slot < (NSInteger)self.historyRows.count)
      return NSMakeRect(16, 86 + 32 * slot, NSWidth(b) - 32, 31);
    return NSZeroRect;
  }
  if (self.showingSettings) {
    if (button == HudButtonBack)
      return NSMakeRect(16, 14, 68, 26);
    CGFloat margin = 16;
    CGFloat gap = 10;
    CGFloat tileW = (b.size.width - margin * 2 - gap) / 2.0;
    CGFloat tileH = 42;
    if (button == HudButtonToggleFollow)
      return NSMakeRect(margin, 54, tileW, tileH);
    if (button == HudButtonToggleVoiceOut)
      return NSMakeRect(margin + tileW + gap, 54, tileW, tileH);
    if (button == HudButtonTogglePlacement)
      return NSMakeRect(margin, 54 + tileH + 8, tileW, tileH);
    if (button == HudButtonHideHud)
      return NSMakeRect(margin + tileW + gap, 54 + tileH + 8, tileW, tileH);
    return NSZeroRect;
  }
  if (button == HudButtonRemedy && self.remedy)
    return NSMakeRect(NSMaxX(b) - 240, NSMaxY(b) - 62, 224, 28);
  if (button == HudButtonPause)
    return NSMakeRect(NSMaxX(b) - 16 - 26 - 8 - 26, 14, 26, 26);
  if (button == HudButtonSettings)
    return NSMakeRect(NSMaxX(b) - 16 - 26, 14, 26, 26);
  if (button == HudButtonSpeech && (self.speaking || self.replyText.length))
    return NSMakeRect(NSMinX([self rectForButton:HudButtonPause]) - 92, 14, 84, 26);
  if (button == HudButtonClearAttachment && self.attachmentLabel.length > 0)
    return NSMakeRect(NSMaxX(b) - 38, 48, 22, 22);
  if (button == HudButtonSendPrompt) {
    NSRect box = [self rectForPromptInput];
    return NSMakeRect(NSMaxX(box) - 30, NSMinY(box) + 5, 25, 26);
  }
  CGFloat rowY = self.attachmentLabel.length ? 124 : 98;
  switch (button) {
    case HudButtonLasso: return NSMakeRect(16, rowY, 64, 34);
    case HudButtonClearNotes: return NSMakeRect(85, rowY, 94, 34);
    case HudButtonVoice: return NSMakeRect(184, rowY, 64, 34);
    case HudButtonHistory: return NSMakeRect(253, rowY, 78, 34);
    case HudButtonLastAnswer: return NSMakeRect(336, rowY, 104, 34);
    default: break;
  }
  return NSZeroRect;
}
- (NSRect)rectForAgentIndex:(NSInteger)index {
  if (self.remedy) return NSZeroRect;
  if (!self.expanded || self.showingSettings || self.showingHistory || self.showingTour)
    return NSZeroRect;
  NSInteger count = (NSInteger)self.installedAgents.count;
  if (count <= 0 || index < 0 || index >= count)
    return NSZeroRect;
  NSRect b = self.bounds;
  CGFloat margin = 16;
  CGFloat gap = 8;
  CGFloat totalW = b.size.width - margin * 2;
  CGFloat pillW = MIN(100, (totalW - gap * (count - 1)) / (CGFloat)count);
  return NSMakeRect(margin + index * (pillW + gap), NSMaxY(b) - 40, pillW, 28);
}
- (HudButton)buttonAt:(NSPoint)point {
  if (!self.expanded)
    return HudButtonNone;
  for (NSInteger raw = HudButtonPause; raw <= HudButtonHistoryEnd; raw++) {
    HudButton btn = (HudButton)raw;
    NSRect r = [self rectForButton:btn];
    if (!NSIsEmptyRect(r) && NSPointInRect(point, r))
      return btn;
  }
  return HudButtonNone;
}
- (NSInteger)agentIndexAt:(NSPoint)point {
  if (!self.expanded || self.showingSettings || self.showingHistory || self.showingTour)
    return -1;
  NSInteger count = (NSInteger)self.installedAgents.count;
  for (NSInteger i = 0; i < count; i++) {
    if (NSPointInRect(point, [self rectForAgentIndex:i]))
      return i;
  }
  return -1;
}
- (void)mouseDown:(NSEvent *)event {
  if (!self.expanded) {
    if (self.restingClicked != nil)
      self.restingClicked();
    return;
  }
  NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
  HudButton btn = [self buttonAt:pt];
  opencua_hud_log(@"mouseDown at %.0f,%.0f in %.0fx%.0f button=%ld", pt.x,
                  pt.y, self.bounds.size.width, self.bounds.size.height,
                  (long)btn);
  if (btn != HudButtonNone && self.pressed != nil) {
    self.pressed(btn);
    return;
  }
  if (!self.showingSettings &&
      NSPointInRect(pt, self.showingHistory ? [self searchBox] : [self rectForPromptInput])) {
    if (self.promptFieldFocused != nil)
      self.promptFieldFocused();
    return;
  }
  NSInteger idx = [self agentIndexAt:pt];
  if (idx >= 0 && idx < (NSInteger)self.installedAgents.count &&
      self.agentSelected != nil) {
    self.agentSelected(self.installedAgents[(NSUInteger)idx]);
  }
}
- (void)drawIconCircle:(HudButton)btn symbol:(NSString *)sym {
  NSRect r = [self rectForButton:btn];
  BOOL hov = self.hovered == btn;
  [[NSColor colorWithWhite:1 alpha:hov ? 0.22 : 0.08] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:r] fill];
  draw_sf_symbol(sym, r, 12, [NSColor colorWithWhite:hov ? 1.0 : 0.85 alpha:1]);
}
- (NSString *)actionLabel:(HudButton)button {
  switch (button) {
    case HudButtonLasso: return buddy_t(@"Lasso");
    case HudButtonClearNotes: return buddy_t(@"Clear notes");
    case HudButtonVoice: return buddy_t(@"Voice");
    case HudButtonHistory: return buddy_t(@"History");
    case HudButtonLastAnswer: return buddy_t(@"Last answer");
    case HudButtonSpeech: return self.speaking ? buddy_t(@"Stop") : buddy_t(@"Speak");
    default: return nil;
  }
}

- (void)drawActionPill:(HudButton)btn symbol:(NSString *)sym {
  NSString *title = [self actionLabel:btn];
  NSRect r = [self rectForButton:btn];
  BOOL hov = self.hovered == btn;
  NSColor *bg = hov ? [NSColor colorWithRed:0.24 green:0.52 blue:0.98 alpha:0.28]
                    : [NSColor colorWithWhite:1 alpha:0.065];
  [bg setFill];
  NSBezierPath *p = [NSBezierPath bezierPathWithRoundedRect:r
                                                    xRadius:10
                                                    yRadius:10];
  [p fill];
  [[NSColor colorWithWhite:1 alpha:hov ? 0.28 : 0.10] setStroke];
  p.lineWidth = 1;
  [p stroke];
  BOOL compact = btn != HudButtonSpeech;
  draw_sf_symbol(sym, NSMakeRect(NSMinX(r) + (compact ? 5 : 12), NSMinY(r),
                                compact ? 16 : 20, r.size.height),
                 compact ? 11.5 : 12.5, NSColor.whiteColor);
  NSDictionary *attrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:compact ? 11.5 : 12.5
                                            weight:NSFontWeightMedium],
    NSForegroundColorAttributeName : NSColor.whiteColor,
  };
  NSSize sz = [title sizeWithAttributes:attrs];
  [title drawAtPoint:NSMakePoint(NSMinX(r) + (compact ? 24 : 38), NSMidY(r) - sz.height / 2)
      withAttributes:attrs];
}
- (void)drawSettingTile:(HudButton)btn
                  title:(NSString *)title
                  value:(NSString *)valText
                 active:(BOOL)isActive
            destructive:(BOOL)destructive {
  NSRect r = [self rectForButton:btn];
  BOOL hov = self.hovered == btn;
  NSColor *bg = destructive
                    ? [NSColor colorWithRed:0.95 green:0.26 blue:0.24
                                      alpha:hov ? 0.28 : 0.14]
                    : [NSColor colorWithWhite:1 alpha:hov ? 0.14 : 0.07];
  [bg setFill];
  NSBezierPath *p = [NSBezierPath bezierPathWithRoundedRect:r
                                                    xRadius:10
                                                    yRadius:10];
  [p fill];
  [[NSColor colorWithWhite:1 alpha:hov ? 0.26 : 0.10] setStroke];
  p.lineWidth = 1;
  [p stroke];

  NSDictionary *tAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:12.5
                                            weight:NSFontWeightMedium],
    NSForegroundColorAttributeName :
        destructive ? [NSColor colorWithRed:1 green:0.55 blue:0.52 alpha:1]
                    : NSColor.whiteColor,
  };
  NSSize tSz = [title sizeWithAttributes:tAttrs];
  [title drawAtPoint:NSMakePoint(NSMinX(r) + 12, NSMidY(r) - tSz.height / 2)
      withAttributes:tAttrs];

  if (!destructive && valText.length > 0) {
    NSDictionary *bAttrs = @{
      NSFontAttributeName : [NSFont systemFontOfSize:10
                                              weight:NSFontWeightBold],
      NSForegroundColorAttributeName : NSColor.whiteColor,
    };
    NSSize vSz = [valText sizeWithAttributes:bAttrs];
    CGFloat bw = MAX(36, vSz.width + 14);
    NSRect badge = NSMakeRect(NSMaxX(r) - bw - 10, NSMidY(r) - 10, bw, 20);
    NSColor *badgeBg =
        isActive ? [NSColor colorWithRed:0.20 green:0.78 blue:0.46 alpha:0.9]
                 : [NSColor colorWithWhite:1 alpha:0.14];
    [badgeBg setFill];
    [[NSBezierPath bezierPathWithRoundedRect:badge xRadius:10 yRadius:10] fill];
    [valText drawAtPoint:NSMakePoint(NSMidX(badge) - vSz.width / 2,
                                     NSMidY(badge) - vSz.height / 2)
          withAttributes:bAttrs];
  }
}
- (void)drawResting {
  NSRect b = self.bounds;
  BOOL flatTop = self.hasHardwareNotch;
  NSBezierPath *bg = capsule_path(b, flatTop ? 12 : b.size.height / 2, flatTop);
  NSColor *fill = flatTop
                      ? [NSColor colorWithRed:0.0 green:0.0 blue:0.0 alpha:0.98]
                      : [NSColor colorWithRed:0.09 green:0.10 blue:0.12 alpha:0.86];
  [fill setFill];
  [bg fill];
  [[NSColor colorWithWhite:1 alpha:flatTop ? 0.08 : 0.16] setStroke];
  bg.lineWidth = 0.75;
  [bg stroke];

  NSColor *dotColor = status_color(self.displayState);
  CGFloat pulse =
      status_pulses(self.displayState) ? 0.55 + 0.45 * fabs(sin(self.phase)) : 1.0;
  NSPoint c = NSMakePoint(14, NSMidY(b));
  [[dotColor colorWithAlphaComponent:0.28 * pulse] setFill];
  [[NSBezierPath
      bezierPathWithOvalInRect:NSMakeRect(c.x - 5, c.y - 5, 10, 10)] fill];
  [[dotColor colorWithAlphaComponent:pulse] setFill];
  [[NSBezierPath
      bezierPathWithOvalInRect:NSMakeRect(c.x - 3, c.y - 3, 6, 6)] fill];

  NSString *agent = agent_display_name(self.activeAgent);
  NSString *label = flatTop
                        ? [NSString stringWithFormat:buddy_t(@"OpenCUA  ·  %@"), agent]
                        : [NSString stringWithFormat:buddy_t(@"Buddy · %@"), agent];
  NSDictionary *attrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:11.5
                                            weight:NSFontWeightMedium],
    NSForegroundColorAttributeName : [NSColor colorWithWhite:0.93 alpha:1],
  };
  NSSize sz = [label sizeWithAttributes:attrs];
  [label drawAtPoint:NSMakePoint(25, NSMidY(b) - sz.height / 2)
      withAttributes:attrs];
}
- (void)drawHistory {
  NSRect clear = [self rectForButton:HudButtonClearHistory];
  if (!NSIsEmptyRect(clear)) {
    BOOL armed = self.clearDeadline > NSProcessInfo.processInfo.systemUptime;
    NSString *title = armed ? buddy_t(@"Click again to clear") : self.clearFailed ? buddy_t(@"Clear failed") : buddy_t(@"Clear history");
    [[NSColor colorWithRed:1 green:0.4 blue:0.35
                     alpha:armed || self.hovered == HudButtonClearHistory ? 0.23 : 0.09] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:clear xRadius:10 yRadius:10] fill];
    NSDictionary *attrs = @{NSFontAttributeName:[NSFont systemFontOfSize:12 weight:NSFontWeightMedium],
                            NSForegroundColorAttributeName:[NSColor colorWithRed:1 green:0.72 blue:0.68 alpha:1]};
    [title drawAtPoint:NSMakePoint(NSMidX(clear) - [title sizeWithAttributes:attrs].width / 2, 19.5)
        withAttributes:attrs];
  }
  [[NSColor colorWithWhite:1 alpha:0.09] setFill];
  [[NSBezierPath bezierPathWithRoundedRect:self.searchBox xRadius:9 yRadius:9] fill];
  draw_sf_symbol(@"magnifyingglass", NSMakeRect(22, 48, 20, 30), 12,
                 [NSColor colorWithWhite:0.75 alpha:1]);
  NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
  style.lineBreakMode = NSLineBreakByTruncatingTail;
  NSDictionary *label = @{NSFontAttributeName:[NSFont systemFontOfSize:12.5 weight:NSFontWeightMedium],
                          NSForegroundColorAttributeName:NSColor.whiteColor,
                          NSParagraphStyleAttributeName:style};
  NSDictionary *meta = @{NSFontAttributeName:[NSFont systemFontOfSize:11.5],
                         NSForegroundColorAttributeName:[NSColor colorWithWhite:0.75 alpha:1],
                         NSParagraphStyleAttributeName:style};
  if (!self.historyRows.count) {
    NSString *empty = self.historyEntries.count ? buddy_t(@"No matches. Try another search.")
        : buddy_t(@"No conversations yet. Go back and ask Buddy to start one.");
    [empty drawAtPoint:NSMakePoint(24, 137) withAttributes:label];
    return;
  }
  for (NSInteger i = 0; i < kHistoryRows; i++) {
    HudButton button = (HudButton)(HudButtonHistoryRow + i);
    NSRect r = [self rectForButton:button];
    if (NSIsEmptyRect(r)) break;
    NSDictionary *row = self.historyRows[self.historyOffset + i];
    [[NSColor colorWithWhite:1 alpha:self.hovered == button ? 0.17 : 0.045] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:r xRadius:7 yRadius:7] fill];
    CGFloat y = NSMinY(r) + 8;
    [buddy_history_subject(row) drawInRect:NSMakeRect(26, y, 260, 18) withAttributes:label];
    [agent_display_name(row[@"agent"]) drawInRect:NSMakeRect(296, y, 76, 17) withAttributes:meta];
    NSString *time = buddy_history_time(row);
    [time drawAtPoint:NSMakePoint(428 - [time sizeWithAttributes:meta].width, y) withAttributes:meta];
  }
  if (self.historyRows.count > kHistoryRows) {
    CGFloat h = MAX(12, 126.0 * kHistoryRows / self.historyRows.count);
    CGFloat y = 86 + (126 - h) * self.historyOffset / (self.historyRows.count - kHistoryRows);
    [[NSColor colorWithWhite:1 alpha:0.45] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(445, y, 3, h) xRadius:1.5 yRadius:1.5] fill];
  }
}
- (NSString *)tourLabel:(HudButton)button {
  if (button == HudButtonTourSkip) return buddy_t(@"Skip");
  if (button == HudButtonTourBack) return buddy_t(@"Back");
  return self.tourStep == kBuddyTourSteps - 1 ? buddy_t(@"Done") : buddy_t(@"Next");
}

- (void)drawTextButton:(HudButton)button title:(NSString *)title primary:(BOOL)primary {
  NSRect rect = [self rectForButton:button];
  if (NSIsEmptyRect(rect)) return;
  BOOL hover = self.hovered == button;
  NSColor *color = primary ? [NSColor colorWithRed:0.18 green:0.44 blue:0.91 alpha:hover ? 1 : 0.9]
                           : [NSColor colorWithWhite:1 alpha:hover ? 0.18 : 0.08];
  [color setFill];
  [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:10 yRadius:10] fill];
  NSDictionary *attrs = @{NSFontAttributeName:[NSFont systemFontOfSize:12 weight:NSFontWeightSemibold],
                          NSForegroundColorAttributeName:NSColor.whiteColor};
  NSSize size = [title sizeWithAttributes:attrs];
  [title drawAtPoint:NSMakePoint(NSMidX(rect) - size.width / 2, NSMidY(rect) - size.height / 2)
      withAttributes:attrs];
}

- (void)drawTour {
  NSArray<NSString *> *card = @[
    @[@"command", buddy_t(@"Open Buddy with a shortcut"),
      [NSString stringWithFormat:buddy_t(@"Your shortcut: %@"), self.hotkeyLabel],
      buddy_t(@"Hold to talk, tap to open.")],
    @[@"mic.fill", buddy_t(@"Ask out loud"), buddy_t(@"Release the shortcut to send your question."),
      buddy_t(@"Choose Speak to hear an answer or Stop to end playback.")],
    @[@"lasso", buddy_t(@"Ask about part of your screen"),
      buddy_t(@"Choose Lasso and circle what you want to ask about."),
      buddy_t(@"Choose Ask Buddy, then type your question.")],
    @[@"clock.arrow.circlepath", buddy_t(@"Find a past answer"),
      buddy_t(@"Open History to search your questions and answers."),
      buddy_t(@"Choose Last answer to jump to the latest reply.")],
  ][self.tourStep];
  NSColor *accent = [NSColor colorWithRed:0.42 green:0.78 blue:1 alpha:1];
  draw_sf_symbol(card[0], NSMakeRect(23, 20, 24, 24), 17, accent);
  [[NSString stringWithFormat:@"%ld / %ld", (long)self.tourStep + 1, (long)kBuddyTourSteps]
      drawAtPoint:NSMakePoint(398, 24) withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:12],
                                                       NSForegroundColorAttributeName:accent}];
  [card[1] drawAtPoint:NSMakePoint(24, 53)
        withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:20 weight:NSFontWeightBold],
                         NSForegroundColorAttributeName:NSColor.whiteColor}];
  for (NSInteger i = 0; i < 2; i++)
    [card[2 + i] drawAtPoint:NSMakePoint(24, 93 + i * 24)
              withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:13],
                               NSForegroundColorAttributeName:[NSColor colorWithWhite:0.85 alpha:1]}];
  for (NSInteger i = HudButtonTourSkip; i <= HudButtonTourNext; i++) {
    HudButton button = (HudButton)i;
    [self drawTextButton:button title:[self tourLabel:button] primary:button == HudButtonTourNext];
  }
}

- (NSRect)badgeRect {
  if (!self.harnessBadge.length || self.speechDetail.length) return NSZeroRect;
  CGFloat width = MIN(132, 14 + [self.harnessBadge sizeWithAttributes:@{
      NSFontAttributeName:[NSFont systemFontOfSize:10.5 weight:NSFontWeightSemibold]}].width);
  NSRect right = [self rectForButton:HudButtonSpeech];
  if (NSIsEmptyRect(right)) right = [self rectForButton:HudButtonPause];
  return NSMakeRect(NSMinX(right) - 10 - width, 17, width, 20);
}

- (NSRect)headerRect {
  NSRect right = self.badgeRect;
  if (NSIsEmptyRect(right)) right = [self rectForButton:HudButtonSpeech];
  if (NSIsEmptyRect(right)) right = [self rectForButton:HudButtonPause];
  return NSMakeRect(40, self.speechDetail.length ? 9 : 17.5, NSMinX(right) - 50, 20);
}

- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  if (!self.expanded) {
    [self drawResting];
    return;
  }
  NSRect b = self.bounds;
  BOOL flatTop = self.hasHardwareNotch;
  NSBezierPath *bg = capsule_path(b, 20, flatTop);
  [[NSColor colorWithRed:0.06 green:0.065 blue:0.08 alpha:0.95] setFill];
  [bg fill];
  [[NSColor colorWithWhite:1 alpha:0.13] setStroke];
  bg.lineWidth = 1;
  [bg stroke];

  if (self.showingTour) {
    [self drawTour];
    return;
  }
  if (self.showingSettings || self.showingHistory) {
    NSRect backRect = [self rectForButton:HudButtonBack];
    [[NSColor colorWithWhite:1 alpha:self.hovered == HudButtonBack ? 0.20 : 0.09]
        setFill];
    [[NSBezierPath bezierPathWithRoundedRect:backRect xRadius:13 yRadius:13]
        fill];
    NSDictionary *backAttrs = @{
      NSFontAttributeName : [NSFont systemFontOfSize:12
                                              weight:NSFontWeightMedium],
      NSForegroundColorAttributeName : NSColor.whiteColor,
    };
    [buddy_t(@"← Back") drawAtPoint:NSMakePoint(NSMinX(backRect) + 12,
                                       NSMinY(backRect) + 5.5)
            withAttributes:backAttrs];
    [(self.showingHistory ? buddy_t(@"History") : buddy_t(@"Settings"))
           drawAtPoint:NSMakePoint(96, 18)
        withAttributes:@{
          NSFontAttributeName : [NSFont systemFontOfSize:14
                                                  weight:NSFontWeightSemibold],
          NSForegroundColorAttributeName : NSColor.whiteColor,
        }];

    if (self.showingHistory) {
      [self drawHistory];
      return;
    }
    [self drawSettingTile:HudButtonToggleFollow
                    title:buddy_t(@"Cursor Follow")
                    value:self.cursorFollowEnabled ? buddy_t(@"ON") : buddy_t(@"OFF")
                   active:self.cursorFollowEnabled
              destructive:NO];
    [self drawSettingTile:HudButtonToggleVoiceOut
                    title:buddy_t(@"Voice Reply")
                    value:self.speakAnswersEnabled ? buddy_t(@"ON") : buddy_t(@"OFF")
                   active:self.speakAnswersEnabled
              destructive:NO];
    NSString *modeLabel = self.hasHardwareNotch
                              ? buddy_t(@"Notch")
                              : ([self.placementMode isEqualToString:@"bottom"]
                                     ? buddy_t(@"Bottom")
                                     : buddy_t(@"Top Bar"));
    [self drawSettingTile:HudButtonTogglePlacement
                    title:buddy_t(@"Position")
                    value:modeLabel
                   active:YES
              destructive:NO];
    [self drawSettingTile:HudButtonHideHud
                    title:buddy_t(@"Hide Buddy")
                    value:@""
                   active:NO
              destructive:YES];

    NSString *footer = [NSString
        stringWithFormat:buddy_t(@"Shortcut %@  ·  %@ display"),
                         self.hotkeyLabel ?: @"ctrl+opt",
                         self.hasHardwareNotch ? buddy_t(@"Notch") : buddy_t(@"Standard")];
    [footer drawAtPoint:NSMakePoint(18, 160)
         withAttributes:@{
           NSFontAttributeName : [NSFont systemFontOfSize:11
                                                   weight:NSFontWeightRegular],
           NSForegroundColorAttributeName : [NSColor colorWithWhite:0.52 alpha:1],
         }];
    return;
  }

  NSColor *dotColor = status_color(self.displayState);
  CGFloat pulse =
      status_pulses(self.displayState) ? 0.55 + 0.45 * fabs(sin(self.phase)) : 1.0;
  [[dotColor colorWithAlphaComponent:0.28 * pulse] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(16, 18, 16, 16)] fill];
  [[dotColor colorWithAlphaComponent:pulse] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(20, 22, 8, 8)] fill];

  NSRect header = self.headerRect;
  NSRect speechRect = [self rectForButton:HudButtonSpeech];
  if (!NSIsEmptyRect(speechRect)) {
    [self drawActionPill:HudButtonSpeech
                  symbol:self.speaking ? @"stop.fill" : @"speaker.wave.2.fill"];
  }
  if (self.harnessBadge.length > 0 && !self.speechDetail.length) {
    NSDictionary *hAttrs = @{
      NSFontAttributeName : [NSFont systemFontOfSize:10.5
                                              weight:NSFontWeightSemibold],
      NSForegroundColorAttributeName :
          [NSColor colorWithSRGBRed:94.0 / 255.0
                              green:192.0 / 255.0
                               blue:232.0 / 255.0
                              alpha:1],
    };
    NSSize hSz = [self.harnessBadge sizeWithAttributes:hAttrs];
    NSRect badgeRect = self.badgeRect;
    [[NSColor colorWithSRGBRed:94.0 / 255.0
                         green:192.0 / 255.0
                          blue:232.0 / 255.0
                         alpha:0.15] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:badgeRect xRadius:10 yRadius:10]
        fill];
    NSMutableParagraphStyle *badgePs = [NSMutableParagraphStyle new];
    badgePs.lineBreakMode = NSLineBreakByTruncatingTail;
    badgePs.alignment = NSTextAlignmentCenter;
    NSMutableDictionary *badgeDrawAttrs = [hAttrs mutableCopy];
    badgeDrawAttrs[NSParagraphStyleAttributeName] = badgePs;
    [self.harnessBadge
        drawWithRect:NSMakeRect(NSMinX(badgeRect) + 6,
                                NSMidY(badgeRect) - hSz.height / 2,
                                badgeRect.size.width - 12, hSz.height + 2)
             options:NSStringDrawingUsesLineFragmentOrigin |
                     NSStringDrawingTruncatesLastVisibleLine
          attributes:badgeDrawAttrs
             context:nil];
  }

  NSString *headerTitle =
      self.text.length > 0 ? self.text : buddy_t(@"OpenCUA Buddy");
  NSMutableParagraphStyle *titlePs = [NSMutableParagraphStyle new];
  titlePs.lineBreakMode = NSLineBreakByTruncatingTail;
  if (self.speechDetail.length) {
    [self.speechDetail drawInRect:NSMakeRect(40, 28, NSWidth(header), 16)
                  withAttributes:@{NSFontAttributeName : [NSFont systemFontOfSize:11],
                                   NSForegroundColorAttributeName : [NSColor colorWithWhite:0.78 alpha:1],
                                   NSParagraphStyleAttributeName : titlePs}];
  }
  [headerTitle
      drawWithRect:header
           options:NSStringDrawingUsesLineFragmentOrigin |
                   NSStringDrawingTruncatesLastVisibleLine
        attributes:@{
          NSFontAttributeName : [NSFont systemFontOfSize:13.5
                                                  weight:NSFontWeightSemibold],
          NSForegroundColorAttributeName : NSColor.whiteColor,
          NSParagraphStyleAttributeName : titlePs,
        }
           context:nil];

  [self drawIconCircle:HudButtonPause
                symbol:self.control == OpencuaControlAgent ? @"pause.fill"
                                                           : @"play.fill"];
  [self drawIconCircle:HudButtonSettings symbol:@"gearshape.fill"];

  if (self.attachmentLabel.length > 0) {
    NSRect chip = NSMakeRect(16, 48, b.size.width - 32, 22);
    [[NSColor colorWithSRGBRed:94.0 / 255.0
                         green:192.0 / 255.0
                          blue:232.0 / 255.0
                         alpha:0.16] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:chip xRadius:8 yRadius:8] fill];
    NSRect xBtn = [self rectForButton:HudButtonClearAttachment];
    NSString *chipTxt =
        [NSString stringWithFormat:buddy_t(@"📎 Attached: %@"), self.attachmentLabel];
    NSMutableParagraphStyle *chipPs = [NSMutableParagraphStyle new];
    chipPs.lineBreakMode = NSLineBreakByTruncatingTail;
    [chipTxt
        drawWithRect:NSMakeRect(24, 51.5, MAX(40, NSMinX(xBtn) - 30), 16)
             options:NSStringDrawingUsesLineFragmentOrigin |
                     NSStringDrawingTruncatesLastVisibleLine
          attributes:@{
            NSFontAttributeName : [NSFont systemFontOfSize:11.5
                                                    weight:NSFontWeightMedium],
            NSForegroundColorAttributeName :
                [NSColor colorWithSRGBRed:0.75 green:0.93 blue:1.0 alpha:1],
            NSParagraphStyleAttributeName : chipPs,
          }
             context:nil];
    [@"×" drawAtPoint:NSMakePoint(NSMinX(xBtn) + 6, NSMinY(xBtn) + 2)
       withAttributes:@{
         NSFontAttributeName : [NSFont systemFontOfSize:14
                                                 weight:NSFontWeightBold],
         NSForegroundColorAttributeName : [NSColor colorWithWhite:0.85 alpha:1],
       }];
  }

  NSRect promptBox = [self rectForPromptInput];
  [[NSColor colorWithWhite:1 alpha:0.08] setFill];
  NSBezierPath *pBox = [NSBezierPath bezierPathWithRoundedRect:promptBox
                                                       xRadius:11
                                                       yRadius:11];
  [pBox fill];
  [[NSColor colorWithWhite:1 alpha:0.14] setStroke];
  pBox.lineWidth = 1;
  [pBox stroke];

  NSRect sendBtn = [self rectForButton:HudButtonSendPrompt];
  NSColor *sendBg = self.hovered == HudButtonSendPrompt
                        ? [NSColor colorWithRed:0.28 green:0.56 blue:1.0 alpha:1]
                        : [NSColor colorWithRed:0.23 green:0.51 blue:0.96 alpha:0.88];
  [sendBg setFill];
  [[NSBezierPath bezierPathWithRoundedRect:sendBtn xRadius:8 yRadius:8] fill];
  draw_sf_symbol(@"arrow.up", sendBtn, 11.5, NSColor.whiteColor);

  [self drawActionPill:HudButtonLasso symbol:@"lasso"];
  [self drawActionPill:HudButtonClearNotes symbol:@"trash"];
  [self drawActionPill:HudButtonVoice symbol:@"mic.fill"];
  [self drawActionPill:HudButtonHistory symbol:@"clock.arrow.circlepath"];
  [self drawActionPill:HudButtonLastAnswer symbol:@"text.bubble"];

  NSDictionary *remedy = self.remedy;
  if (remedy) {
    [remedy[@"text"] drawAtPoint:NSMakePoint(18, NSMaxY(b) - 55)
                  withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:11.5 weight:NSFontWeightSemibold],
                                   NSForegroundColorAttributeName:[NSColor colorWithRed:1 green:0.8 blue:0.52 alpha:1]}];
    [remedy[@"detail"] drawAtPoint:NSMakePoint(18, NSMaxY(b) - 29)
                    withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:11.5],
                                     NSForegroundColorAttributeName:[NSColor colorWithWhite:0.86 alpha:1]}];
    [self drawTextButton:HudButtonRemedy title:remedy[@"button"] primary:YES];
    return;
  }
  NSString *agentLabel = [NSString
      stringWithFormat:buddy_t(@"AGENTS ON THIS MAC (%lu)"),
                       (unsigned long)self.installedAgents.count];
  [agentLabel drawAtPoint:NSMakePoint(18, NSMaxY(b) - 58)
           withAttributes:@{
             NSFontAttributeName : [NSFont systemFontOfSize:10
                                                     weight:NSFontWeightSemibold],
             NSForegroundColorAttributeName :
                 [NSColor colorWithWhite:0.50 alpha:1],
           }];

  for (NSInteger i = 0; i < (NSInteger)self.installedAgents.count; i++) {
    NSRect r = [self rectForAgentIndex:i];
    NSString *aid = self.installedAgents[(NSUInteger)i];
    NSString *name = agent_display_name(aid);
    BOOL isActive = [self.activeAgent.lowercaseString isEqualToString:aid];
    BOOL isHov = self.hoveredAgent == i;
    NSColor *bg = isActive
                      ? [NSColor colorWithRed:0.23 green:0.51 blue:0.96 alpha:0.95]
                      : [NSColor colorWithWhite:1 alpha:isHov ? 0.18 : 0.07];
    [bg setFill];
    [[NSBezierPath bezierPathWithRoundedRect:r xRadius:9 yRadius:9] fill];

    NSColor *dot = isActive
                       ? NSColor.whiteColor
                       : [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:0.9];
    [dot setFill];
    [[NSBezierPath
        bezierPathWithOvalInRect:NSMakeRect(NSMinX(r) + 10, NSMidY(r) - 3, 6, 6)]
        fill];

    NSDictionary *aAttrs = @{
      NSFontAttributeName : [NSFont systemFontOfSize:12
                                              weight:isActive
                                                         ? NSFontWeightSemibold
                                                         : NSFontWeightMedium],
      NSForegroundColorAttributeName :
          isActive ? NSColor.whiteColor : [NSColor colorWithWhite:0.88 alpha:1],
    };
    NSSize aSz = [name sizeWithAttributes:aAttrs];
    [name drawAtPoint:NSMakePoint(NSMinX(r) + 22, NSMidY(r) - aSz.height / 2)
       withAttributes:aAttrs];
  }
}
@end
