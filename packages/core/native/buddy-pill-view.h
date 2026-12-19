#import "buddy-strings.h"
#import <Cocoa/Cocoa.h>

#import "opencua-control.h"
#import "buddy-history.h"

static const CGFloat kNonNotchRestingWidth = 132;
static const CGFloat kNonNotchRestingHeight = 22;
static const CGFloat kNotchRestingWidth = 204;
static const CGFloat kExpandedWidth = 456;
// History and the tour; the main panel's height follows what it stacks
// (expandedHeight).
static const CGFloat kExpandedHeight = 228;
static const CGFloat kSettingsHeight = 190;
static const NSInteger kHistoryRows = 4;

// Buddy HUD design tokens. The popover is one dark material with white ink at
// a few fixed opacities, one blue accent for the primary action and a warm
// amber reserved for what needs the person (a takeover, an unverified
// result); a pause is a quiet slate. Spacing sits on a 4pt grid and controls
// share one corner radius.
static const CGFloat kHudInset = 16;
static const CGFloat kHudGap = 8;
static const CGFloat kHudSectionGap = 12;
static const CGFloat kHudRadius = 10;
static const CGFloat kHudComposerRadius = 12;
static const CGFloat kHudHeaderHeight = 46;
static const CGFloat kHudIconSize = 26;
static const CGFloat kHudBannerHeight = 38;
static const CGFloat kHudChipHeight = 26;
static const CGFloat kHudComposerHeight = 40;
static const CGFloat kHudPillHeight = 34;
static const CGFloat kHudAgentChipHeight = 24;
static const CGFloat kHudFooterGap = 16;
static const CGFloat kHudFooterLabelHeight = 14;
static const CGFloat kHudRemedyHeight = 62;
static const CGFloat kHudBottomInset = 14;

static const CGFloat kHudTitleSize = 14.5;
static const CGFloat kHudBodySize = 12.5;
static const CGFloat kHudLabelSize = 12;
static const CGFloat kHudSmallSize = 11.5;
static const CGFloat kHudCaptionSize = 10.5;

// Ink opacities: text, secondary text, quiet text, resting fill, hover fill,
// hairline, hover hairline.
static const CGFloat kHudInkText = 0.94;
static const CGFloat kHudInkSecondary = 0.66;
static const CGFloat kHudInkQuiet = 0.46;
static const CGFloat kHudFillRest = 0.06;
static const CGFloat kHudFillHover = 0.16;
// A control that has nothing to act on yet (Send with an empty prompt).
static const CGFloat kHudFillQuiet = 0.10;
static const CGFloat kHudHairline = 0.10;
static const CGFloat kHudHairlineHover = 0.24;
// The composer's focus outline while the person is typing.
static const CGFloat kHudFocusRing = 1.5;
// Text buttons in the History and Settings header row.
static const CGFloat kHudHeaderButtonHeight = 26;
static const CGFloat kHudHeaderButtonPadding = 24;

static NSColor *hud_ink(CGFloat alpha) {
  return [NSColor colorWithWhite:1 alpha:alpha];
}
static NSColor *hud_accent(CGFloat alpha) {
  return [NSColor colorWithRed:0.23 green:0.51 blue:0.96 alpha:alpha];
}
static NSColor *hud_amber(CGFloat alpha) {
  return [NSColor colorWithRed:1.0 green:0.64 blue:0.22 alpha:alpha];
}
static NSColor *hud_amber_text(void) {
  return [NSColor colorWithRed:1.0 green:0.84 blue:0.62 alpha:1];
}
// Secondary words on an amber banner: warm, a step quieter than its title.
static NSColor *hud_amber_secondary(void) {
  return [NSColor colorWithSRGBRed:254.0 / 255.0
                             green:206.0 / 255.0
                              blue:141.0 / 255.0
                             alpha:0.92];
}
static NSColor *hud_slate(CGFloat alpha) {
  return [NSColor colorWithRed:0.58 green:0.60 blue:0.64 alpha:alpha];
}
static NSColor *hud_error(CGFloat alpha) {
  return [NSColor colorWithRed:0.95 green:0.36 blue:0.34 alpha:alpha];
}
static NSColor *hud_on_amber(void) {
  return [NSColor colorWithWhite:0.10 alpha:1];
}
static NSColor *hud_info(CGFloat alpha) {
  return [NSColor colorWithSRGBRed:94.0 / 255.0
                             green:192.0 / 255.0
                              blue:232.0 / 255.0
                             alpha:alpha];
}
static NSColor *hud_info_text(void) {
  return [NSColor colorWithSRGBRed:0.75 green:0.93 blue:1.0 alpha:1];
}
static NSFont *hud_font(CGFloat size, NSFontWeight weight) {
  return [NSFont systemFontOfSize:size weight:weight];
}

// The full-width line under the header while the person must know something
// before typing: they hold control, agents are paused, or a result is not
// verified yet.
typedef NS_ENUM(NSInteger, HudBanner) {
  HudBannerNone,
  HudBannerTakeover,
  HudBannerPaused,
  HudBannerVerify,
};

typedef NS_ENUM(NSInteger, HudButton) {
  HudButtonNone = -1,
  // The control toggle: the header's pause circle while agents may act, the
  // banner's Give Control Back or Resume while they may not.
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
  HudButtonDictate,
  HudButtonGuide,
  HudButtonAgent,
  HudButtonHistoryRow,
  HudButtonHistoryEnd = HudButtonHistoryRow + kHistoryRows - 1,
};

static const NSInteger kBuddyTourSteps = 4;

@interface StatusView : NSView <NSViewToolTipOwner>
@property(nonatomic, copy) NSString *state;
@property(nonatomic, copy) NSString *text;
@property(nonatomic, copy) NSString *detail;
@property(nonatomic, copy) NSString *replyText;
@property(nonatomic, copy) NSString *continuingSubject;
@property(nonatomic, copy) NSString *speechDetail;
@property(nonatomic) BOOL speaking;
@property(nonatomic) HudButton recordingButton;
@property(nonatomic, readonly) NSString *displayState;
@property(nonatomic, readonly) HudBanner banner;
@property(nonatomic, readonly) CGFloat expandedHeight;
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
- (NSRect)bannerRect;
- (NSString *)bannerActionTitle;
- (BOOL)hasPromptText;
- (void)showState:(NSString *)state
             text:(NSString *)text
          control:(OpencuaControl)control;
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
  // An unverified result is never shown in done's green; amber means the
  // person is needed, so a pause stays slate and an error its own red.
  if ([state isEqualToString:@"awaiting_verification"])
    return hud_amber(1);
  if ([state isEqualToString:@"paused"])
    return hud_slate(1);
  if ([state isEqualToString:@"error"])
    return hud_error(1);
  return [NSColor colorWithRed:0.25 green:0.82 blue:0.50 alpha:1];
}

static BOOL status_pulses(NSString *state) {
  return [state isEqualToString:@"listening"] ||
         [state isEqualToString:@"hearing"] ||
         [state isEqualToString:@"thinking"] ||
         [state isEqualToString:@"working"] ||
         [state isEqualToString:@"speaking"];
}

// expandedHeight is the view's, which depends on what it shows.
static NSSize status_size_for_state(BOOL hasNotch, CGFloat notchHeight,
                                    BOOL expanded, CGFloat expandedHeight) {
  if (expanded) {
    return NSMakeSize(kExpandedWidth, expandedHeight);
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

// The panel draws its controls, so VoiceOver and Switch Control reach each one
// through an element of its own; a press runs the same block a click does.
@interface HudAccessibleButton : NSAccessibilityElement
@property(nonatomic, weak) StatusView *owner;
@property(nonatomic) HudButton button;
@property(nonatomic, copy) NSString *agentId;
@end

@implementation HudAccessibleButton
- (BOOL)accessibilityPerformPress {
  StatusView *owner = self.owner;
  if (self.agentId != nil) {
    if (owner.agentSelected == nil)
      return NO;
    owner.agentSelected(self.agentId);
    return YES;
  }
  if (owner.pressed == nil)
    return NO;
  owner.pressed(self.button);
  return YES;
}
@end

@interface StatusView ()
@property(nonatomic, strong)
    NSMutableDictionary<id, HudAccessibleButton *> *accessibleButtons;
@property(nonatomic, copy) NSString *toolTipLayout;
@end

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
// The main panel is one column, top to bottom: header, the optional banner,
// the optional attachment chip, the composer, one row of three pills, then
// the agents footer (or the remedy that replaces it).
- (BOOL)showingMain {
  return self.expanded && !self.showingSettings && !self.showingHistory &&
         !self.showingTour;
}
- (HudBanner)banner {
  if (self.control == OpencuaControlTakeover)
    return HudBannerTakeover;
  if (self.control == OpencuaControlPaused)
    return HudBannerPaused;
  return [self.state isEqualToString:@"awaiting_verification"]
             ? HudBannerVerify
             : HudBannerNone;
}
- (CGFloat)contentWidth {
  return NSWidth(self.bounds) - kHudInset * 2;
}
- (NSRect)bannerRect {
  if (!self.showingMain || self.banner == HudBannerNone)
    return NSZeroRect;
  return NSMakeRect(kHudInset, kHudHeaderHeight, self.contentWidth,
                    kHudBannerHeight);
}
- (CGFloat)attachmentY {
  return kHudHeaderHeight +
         (self.banner == HudBannerNone ? 0 : kHudBannerHeight + kHudGap);
}
- (CGFloat)composerY {
  return self.attachmentY +
         (self.attachmentLabel.length == 0 ? 0 : kHudChipHeight + kHudGap);
}
- (CGFloat)pillRowY {
  return self.composerY + kHudComposerHeight + kHudSectionGap;
}
- (CGFloat)footerY {
  return self.pillRowY + kHudPillHeight + kHudFooterGap;
}
- (NSRect)attachmentRect {
  if (!self.showingMain || self.attachmentLabel.length == 0)
    return NSZeroRect;
  return NSMakeRect(kHudInset, self.attachmentY, self.contentWidth,
                    kHudChipHeight);
}
- (NSRect)rectForPromptInput {
  if (!self.showingMain)
    return NSZeroRect;
  return NSMakeRect(kHudInset, self.composerY, self.contentWidth,
                    kHudComposerHeight);
}
// The main panel ends right under its last section, so it never carries dead
// space or clips a banner or attachment.
- (CGFloat)expandedHeight {
  if (self.showingSettings)
    return kSettingsHeight;
  if (self.showingHistory || self.showingTour)
    return kExpandedHeight;
  if (self.remedy)
    return self.pillRowY + kHudPillHeight + kHudSectionGap + kHudRemedyHeight;
  return self.footerY + kHudFooterLabelHeight + 6 + kHudAgentChipHeight +
         kHudBottomInset;
}
- (NSString *)bannerActionTitle {
  switch (self.banner) {
  case HudBannerTakeover:
    return buddy_t(@"Give Control Back");
  case HudBannerPaused:
    return buddy_t(@"Resume");
  default:
    return nil;
  }
}
// What the pill shows for a feed state under a control mode; the activity
// feed and --snapshot both come through here.
- (void)showState:(NSString *)state
             text:(NSString *)text
          control:(OpencuaControl)control {
  if (control != OpencuaControlAgent) {
    text = buddy_t(control == OpencuaControlPaused ? @"Agents paused"
                                                   : @"You have control");
    state = @"paused";
  } else if ([state isEqualToString:@"awaiting_verification"] &&
             text.length == 0) {
    text = buddy_t(@"Awaiting verification");
  }
  self.state = state;
  self.text = text.length > 0 ? text : buddy_t(@"OpenCUA Buddy");
  self.control = control;
}
- (BOOL)hasPromptText {
  return [self.promptField.stringValue
             stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
             .length > 0;
}
// The dot says who acts: amber while the person holds control, else the
// feed state's color.
- (NSColor *)dotColor {
  return self.control == OpencuaControlTakeover ? hud_amber(1)
                                                : status_color(self.displayState);
}
- (NSString *)clearHistoryTitle {
  if (self.clearDeadline > NSProcessInfo.processInfo.systemUptime)
    return buddy_t(@"Click again to clear");
  return buddy_t(self.clearFailed ? @"Clear failed" : @"Clear History");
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
  NSRect send = [self rectForButton:HudButtonSendPrompt];
  self.promptField.frame =
      NSMakeRect(NSMinX(box) + 14, NSMidY(box) - 10,
                 NSMinX(send) - NSMinX(box) - 14 - kHudGap, 20);
  NSString *placeholder =
      self.attachmentLabel.length > 0
          ? buddy_t(@"Ask about this selection…")
          : buddy_t(@"Ask, point, or draw…");
  if (self.continuingSubject.length)
    placeholder = [buddy_t(@"Continue: ") stringByAppendingString:self.continuingSubject];
  self.promptField.placeholderAttributedString = [[NSAttributedString alloc]
      initWithString:placeholder
          attributes:@{
            NSForegroundColorAttributeName : hud_ink(kHudInkQuiet),
            NSFontAttributeName : hud_font(kHudBodySize, NSFontWeightRegular),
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
    // At rest Clear is about as wide as Back; it grows only while armed.
    if (button == HudButtonClearHistory && self.historyEntries.count) {
      CGFloat w = ceil([self.clearHistoryTitle sizeWithAttributes:@{
                    NSFontAttributeName : hud_font(kHudLabelSize, NSFontWeightMedium)
                  }].width) + kHudHeaderButtonPadding;
      w = MIN(190, MAX(84, w));
      return NSMakeRect(NSMaxX(b) - kHudInset - w, 14, w, kHudHeaderButtonHeight);
    }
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
    return NSMakeRect(NSMaxX(b) - kHudInset - 224,
                      self.pillRowY + kHudPillHeight + kHudSectionGap, 224, 28);
  CGFloat iconY = (kHudHeaderHeight - kHudIconSize) / 2;
  NSRect settings = NSMakeRect(NSMaxX(b) - kHudInset - kHudIconSize, iconY,
                               kHudIconSize, kHudIconSize);
  if (button == HudButtonSettings)
    return settings;
  // While agents may not act, the control toggle lives in the banner.
  NSRect pause = self.control == OpencuaControlAgent
                     ? NSOffsetRect(settings, -(kHudIconSize + kHudGap), 0)
                     : NSZeroRect;
  if (button == HudButtonPause) {
    NSRect banner = self.bannerRect;
    if (self.control == OpencuaControlAgent || NSIsEmptyRect(banner))
      return pause;
    CGFloat width =
        ceil([self.bannerActionTitle sizeWithAttributes:@{
          NSFontAttributeName : hud_font(kHudLabelSize, NSFontWeightSemibold)
        }].width) + 28;
    return NSMakeRect(NSMaxX(banner) - 6 - width, NSMinY(banner) + 6, width,
                      NSHeight(banner) - 12);
  }
  if (button == HudButtonSpeech && (self.speaking || self.replyText.length)) {
    NSRect anchor = NSIsEmptyRect(pause) ? settings : pause;
    return NSMakeRect(NSMinX(anchor) - kHudGap - 84, iconY, 84, kHudIconSize);
  }
  if (button == HudButtonClearAttachment) {
    NSRect chip = self.attachmentRect;
    return NSIsEmptyRect(chip)
               ? NSZeroRect
               : NSMakeRect(NSMaxX(chip) - 4 - 20, NSMidY(chip) - 10, 20, 20);
  }
  if (button == HudButtonSendPrompt) {
    NSRect box = [self rectForPromptInput];
    return NSMakeRect(NSMaxX(box) - 6 - 28, NSMidY(box) - 14, 28, 28);
  }
  // One calm row: point, talk, look back. Dictate, Guide me, Run agent, Clear
  // notes and Last answer take no room here; they run through the buddy
  // commands dictate, run-agent, clear-notes and show-last (Guide me also
  // answers a typed "guide me", Last answer is in History).
  NSInteger slot = button == HudButtonLasso     ? 0
                   : button == HudButtonVoice   ? 1
                   : button == HudButtonHistory ? 2
                                                : -1;
  if (slot < 0)
    return NSZeroRect;
  CGFloat width = (self.contentWidth - kHudGap * 2) / 3;
  return NSMakeRect(kHudInset + slot * (width + kHudGap), self.pillRowY, width,
                    kHudPillHeight);
}
- (NSRect)rectForAgentIndex:(NSInteger)index {
  if (self.remedy) return NSZeroRect;
  if (!self.expanded || self.showingSettings || self.showingHistory || self.showingTour)
    return NSZeroRect;
  NSInteger count = (NSInteger)self.installedAgents.count;
  if (count <= 0 || index < 0 || index >= count)
    return NSZeroRect;
  CGFloat gap = 6;
  CGFloat width =
      MIN(88, (self.contentWidth - gap * (count - 1)) / (CGFloat)count);
  return NSMakeRect(kHudInset + index * (width + gap),
                    self.footerY + kHudFooterLabelHeight + 6, width,
                    kHudAgentChipHeight);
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
  if (NSIsEmptyRect(r))
    return;
  BOOL hov = self.hovered == btn;
  [hud_ink(hov ? kHudFillHover : kHudFillRest) setFill];
  [[NSBezierPath bezierPathWithOvalInRect:r] fill];
  draw_sf_symbol(sym, r, 12, hud_ink(hov ? 1.0 : kHudInkSecondary + 0.14));
}
- (NSString *)actionLabel:(HudButton)button {
  switch (button) {
    case HudButtonLasso: return buddy_t(@"Point & Draw");
    case HudButtonClearNotes: return buddy_t(@"Clear notes");
    case HudButtonVoice: return buddy_t(self.recordingButton == button ? @"Stop" : @"Voice");
    case HudButtonDictate: return buddy_t(self.recordingButton == button ? @"Finish dictation" : @"Dictate");
    case HudButtonGuide: return buddy_t(self.recordingButton == button ? @"Finish" : @"Guide me");
    case HudButtonAgent: return buddy_t(self.recordingButton == button ? @"Finish" : @"Run agent");
    case HudButtonHistory: return buddy_t(@"History");
    case HudButtonLastAnswer: return buddy_t(@"Last answer");
    case HudButtonSpeech: return self.speaking ? buddy_t(@"Stop") : buddy_t(@"Speak");
    default: return nil;
  }
}

// Icon and label, centred as one unit; kHudPillChrome is the room they need
// besides the label (padding, icon, spacing).
static const CGFloat kHudPillChrome = 42;
- (void)drawActionPill:(HudButton)btn symbol:(NSString *)sym {
  NSRect r = [self rectForButton:btn];
  if (NSIsEmptyRect(r))
    return;
  NSString *title = [self actionLabel:btn];
  BOOL hov = self.hovered == btn;
  BOOL live = self.recordingButton == btn;
  NSColor *liveTint = status_color(@"listening");
  [(live ? [liveTint colorWithAlphaComponent:0.22]
         : hud_ink(hov ? kHudFillHover : kHudFillRest)) setFill];
  NSBezierPath *p = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(r, 0.5, 0.5)
                                                    xRadius:kHudRadius
                                                    yRadius:kHudRadius];
  [p fill];
  [(live ? [liveTint colorWithAlphaComponent:0.5]
         : hud_ink(hov ? kHudHairlineHover : kHudHairline)) setStroke];
  p.lineWidth = 1;
  [p stroke];
  NSDictionary *attrs = @{
    NSFontAttributeName : hud_font(kHudLabelSize, NSFontWeightMedium),
    NSForegroundColorAttributeName : hud_ink(kHudInkText),
  };
  NSSize sz = [title sizeWithAttributes:attrs];
  CGFloat x = NSMidX(r) - (16 + 6 + sz.width) / 2;
  draw_sf_symbol(sym, NSMakeRect(x, NSMinY(r), 16, NSHeight(r)), 12,
                 hud_ink(kHudInkText));
  [title drawAtPoint:NSMakePoint(x + 22, NSMidY(r) - sz.height / 2)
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

  NSColor *dotColor = self.dotColor;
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
    NSString *title = self.clearHistoryTitle;
    [[NSColor colorWithRed:1 green:0.4 blue:0.35
                     alpha:armed || self.hovered == HudButtonClearHistory ? 0.23 : 0.09] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:clear
                                     xRadius:NSHeight(clear) / 2
                                     yRadius:NSHeight(clear) / 2] fill];
    NSDictionary *attrs = @{NSFontAttributeName:hud_font(kHudLabelSize, NSFontWeightMedium),
                            NSForegroundColorAttributeName:[NSColor colorWithRed:1 green:0.72 blue:0.68 alpha:1]};
    NSSize size = [title sizeWithAttributes:attrs];
    [title drawAtPoint:NSMakePoint(NSMidX(clear) - size.width / 2, NSMidY(clear) - size.height / 2)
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
      buddy_t(@"Choose Point & Draw and circle what you want to ask about."),
      buddy_t(@"Choose Ask Buddy, then type your question.")],
    @[@"clock.arrow.circlepath", buddy_t(@"Find a past answer"),
      buddy_t(@"Open History to search your questions and answers."),
      buddy_t(@"Choose a conversation to open its answer again.")],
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

// The title runs up to the leftmost header control: Speech, the pause circle
// (only while agents may act) or Settings.
- (NSRect)headerRect {
  NSRect right = [self rectForButton:HudButtonSpeech];
  if (NSIsEmptyRect(right) && self.control == OpencuaControlAgent)
    right = [self rectForButton:HudButtonPause];
  if (NSIsEmptyRect(right))
    right = [self rectForButton:HudButtonSettings];
  CGFloat mid = kHudHeaderHeight / 2;
  return NSMakeRect(40, self.speechDetail.length ? mid - 16 : mid - 10,
                    NSMinX(right) - kHudGap - 40, 20);
}

- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  [self syncToolTips];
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
    [[NSBezierPath bezierPathWithRoundedRect:backRect
                                     xRadius:NSHeight(backRect) / 2
                                     yRadius:NSHeight(backRect) / 2] fill];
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

  [self drawHeader];
  [self drawBanner];
  [self drawAttachment];
  [self drawComposer];
  [self drawActionPill:HudButtonLasso symbol:@"lasso"];
  [self drawActionPill:HudButtonVoice
                symbol:self.recordingButton == HudButtonVoice ? @"stop.fill"
                                                              : @"mic.fill"];
  [self drawActionPill:HudButtonHistory symbol:@"clock.arrow.circlepath"];
  [self drawFooter];
}

- (void)drawHeader {
  NSColor *dotColor = self.dotColor;
  CGFloat pulse =
      status_pulses(self.displayState) ? 0.55 + 0.45 * fabs(sin(self.phase)) : 1.0;
  CGFloat mid = kHudHeaderHeight / 2;
  [[dotColor colorWithAlphaComponent:0.28 * pulse] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(16, mid - 8, 16, 16)] fill];
  [[dotColor colorWithAlphaComponent:pulse] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(20, mid - 4, 8, 8)] fill];

  [self drawActionPill:HudButtonSpeech
                symbol:self.speaking ? @"stop.fill" : @"speaker.wave.2.fill"];
  if (self.control == OpencuaControlAgent)
    [self drawIconCircle:HudButtonPause symbol:@"pause.fill"];
  [self drawIconCircle:HudButtonSettings symbol:@"gearshape.fill"];

  // While a banner says who holds control or what to check, the title stays
  // Buddy's own instead of repeating it.
  NSString *title = self.banner == HudBannerNone && self.text.length > 0
                        ? self.text
                        : buddy_t(@"OpenCUA Buddy");
  NSMutableParagraphStyle *truncating = [NSMutableParagraphStyle new];
  truncating.lineBreakMode = NSLineBreakByTruncatingTail;
  NSRect header = self.headerRect;
  if (self.speechDetail.length) {
    [self.speechDetail
          drawInRect:NSMakeRect(NSMinX(header), mid + 2, NSWidth(header), 16)
        withAttributes:@{
          NSFontAttributeName : hud_font(kHudCaptionSize, NSFontWeightRegular),
          NSForegroundColorAttributeName : hud_ink(kHudInkSecondary),
          NSParagraphStyleAttributeName : truncating,
        }];
  }
  [title drawWithRect:header
              options:NSStringDrawingUsesLineFragmentOrigin |
                      NSStringDrawingTruncatesLastVisibleLine
           attributes:@{
             NSFontAttributeName : hud_font(kHudTitleSize, NSFontWeightSemibold),
             NSForegroundColorAttributeName : hud_ink(kHudInkText),
             NSParagraphStyleAttributeName : truncating,
           }
              context:nil];
}

// Takeover: warm and loud, with the one way back. Paused: quiet, with Resume.
// Awaiting verification: warm, no action, never done's green.
- (void)drawBanner {
  NSRect r = self.bannerRect;
  if (NSIsEmptyRect(r))
    return;
  HudBanner banner = self.banner;
  BOOL warm = banner != HudBannerPaused;
  NSBezierPath *shape =
      [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(r, 0.5, 0.5)
                                      xRadius:kHudRadius
                                      yRadius:kHudRadius];
  [(warm ? hud_amber(banner == HudBannerTakeover ? 0.16 : 0.10)
         : hud_ink(kHudFillRest)) setFill];
  [shape fill];
  [(warm ? hud_amber(0.34) : hud_ink(kHudHairline)) setStroke];
  shape.lineWidth = 1;
  [shape stroke];

  NSString *symbol = banner == HudBannerTakeover ? @"hand.raised.fill"
                     : banner == HudBannerPaused ? @"pause.circle.fill"
                                                 : @"hourglass";
  draw_sf_symbol(symbol, NSMakeRect(NSMinX(r) + 10, NSMinY(r), 18, NSHeight(r)),
                 14, warm ? hud_amber(1) : hud_ink(kHudInkSecondary + 0.14));

  NSRect action = banner == HudBannerVerify ? NSZeroRect
                                            : [self rectForButton:HudButtonPause];
  NSMutableParagraphStyle *truncating = [NSMutableParagraphStyle new];
  truncating.lineBreakMode = NSLineBreakByTruncatingTail;
  NSString *title = buddy_t(banner == HudBannerTakeover ? @"Your turn · agents stopped"
                            : banner == HudBannerPaused ? @"Agents paused"
                                                        : @"Awaiting verification");
  NSMutableAttributedString *line = [[NSMutableAttributedString alloc]
      initWithString:title
          attributes:@{
            NSFontAttributeName : hud_font(kHudBodySize, NSFontWeightSemibold),
            NSForegroundColorAttributeName :
                warm ? hud_amber_text() : hud_ink(kHudInkText),
            NSParagraphStyleAttributeName : truncating,
          }];
  if (banner == HudBannerVerify) {
    NSString *step = buddy_t(@"check the result before marking done.");
    [line appendAttributedString:
              [[NSAttributedString alloc]
                  initWithString:[@" · " stringByAppendingString:step]
                      attributes:@{
                        NSFontAttributeName : hud_font(kHudLabelSize, NSFontWeightRegular),
                        NSForegroundColorAttributeName : hud_amber_secondary(),
                        NSParagraphStyleAttributeName : truncating,
                      }]];
  }
  CGFloat textX = NSMinX(r) + 36;
  CGFloat textRight = NSIsEmptyRect(action) ? NSMaxX(r) - 12 : NSMinX(action) - kHudGap;
  CGFloat height = ceil(line.size.height);
  [line drawWithRect:NSMakeRect(textX, NSMidY(r) - height / 2, textRight - textX, height)
             options:NSStringDrawingUsesLineFragmentOrigin |
                     NSStringDrawingTruncatesLastVisibleLine];
  if (NSIsEmptyRect(action))
    return;

  BOOL hov = self.hovered == HudButtonPause;
  BOOL prominent = banner == HudBannerTakeover;
  [(prominent ? hud_amber(hov ? 1.0 : 0.92) : hud_ink(hov ? 0.22 : 0.12)) setFill];
  [[NSBezierPath bezierPathWithRoundedRect:action
                                   xRadius:NSHeight(action) / 2
                                   yRadius:NSHeight(action) / 2] fill];
  NSString *label = self.bannerActionTitle;
  NSDictionary *attrs = @{
    NSFontAttributeName : hud_font(kHudLabelSize, NSFontWeightSemibold),
    NSForegroundColorAttributeName : prominent ? hud_on_amber() : hud_ink(kHudInkText),
  };
  NSSize size = [label sizeWithAttributes:attrs];
  [label drawAtPoint:NSMakePoint(NSMidX(action) - size.width / 2,
                                 NSMidY(action) - size.height / 2)
      withAttributes:attrs];
}

- (void)drawAttachment {
  NSRect chip = self.attachmentRect;
  if (NSIsEmptyRect(chip))
    return;
  [hud_info(0.14) setFill];
  [[NSBezierPath bezierPathWithRoundedRect:chip xRadius:kHudRadius yRadius:kHudRadius] fill];
  draw_sf_symbol(@"paperclip", NSMakeRect(NSMinX(chip) + 8, NSMinY(chip), 16, NSHeight(chip)),
                 11, hud_info_text());
  NSRect clear = [self rectForButton:HudButtonClearAttachment];
  NSMutableParagraphStyle *truncating = [NSMutableParagraphStyle new];
  truncating.lineBreakMode = NSLineBreakByTruncatingTail;
  NSString *label = [NSString stringWithFormat:buddy_t(@"Attached: %@"), self.attachmentLabel];
  [label drawWithRect:NSMakeRect(NSMinX(chip) + 30, NSMidY(chip) - 8,
                                 NSMinX(clear) - NSMinX(chip) - 36, 16)
              options:NSStringDrawingUsesLineFragmentOrigin |
                      NSStringDrawingTruncatesLastVisibleLine
           attributes:@{
             NSFontAttributeName : hud_font(kHudSmallSize, NSFontWeightMedium),
             NSForegroundColorAttributeName : hud_info_text(),
             NSParagraphStyleAttributeName : truncating,
           }
              context:nil];
  BOOL hov = self.hovered == HudButtonClearAttachment;
  if (hov) {
    [hud_ink(kHudFillHover) setFill];
    [[NSBezierPath bezierPathWithOvalInRect:clear] fill];
  }
  draw_sf_symbol(@"xmark", clear, 9.5, hud_ink(hov ? 1.0 : kHudInkSecondary));
}

- (void)drawComposer {
  NSRect box = [self rectForPromptInput];
  NSBezierPath *shape =
      [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(box, 0.5, 0.5)
                                      xRadius:kHudComposerRadius
                                      yRadius:kHudComposerRadius];
  [hud_ink(kHudFillRest) setFill];
  [shape fill];
  NSText *editor = self.promptField.currentEditor;
  if (editor != nil && self.window.firstResponder == editor) {
    NSBezierPath *ring = [NSBezierPath
        bezierPathWithRoundedRect:NSInsetRect(box, kHudFocusRing / 2, kHudFocusRing / 2)
                          xRadius:kHudComposerRadius
                          yRadius:kHudComposerRadius];
    [hud_accent(1) setStroke];
    ring.lineWidth = kHudFocusRing;
    [ring stroke];
  } else {
    [hud_ink(kHudHairline) setStroke];
    shape.lineWidth = 1;
    [shape stroke];
  }
  // Send is the accent only once there is something to send.
  NSRect send = [self rectForButton:HudButtonSendPrompt];
  BOOL ready = self.hasPromptText;
  BOOL hov = ready && self.hovered == HudButtonSendPrompt;
  [(ready ? hud_accent(hov ? 1.0 : 0.9) : hud_ink(kHudFillQuiet)) setFill];
  [[NSBezierPath bezierPathWithOvalInRect:send] fill];
  draw_sf_symbol(@"arrow.up", send, 12, ready ? NSColor.whiteColor : hud_ink(kHudInkQuiet));
}

// Quiet by design: the composer stays the first thing the eye lands on.
- (void)drawFooter {
  NSDictionary *remedy = self.remedy;
  if (remedy) {
    NSRect action = [self rectForButton:HudButtonRemedy];
    [remedy[@"text"] drawAtPoint:NSMakePoint(18, NSMinY(action) + 7)
                  withAttributes:@{
                    NSFontAttributeName : hud_font(kHudSmallSize, NSFontWeightSemibold),
                    NSForegroundColorAttributeName : hud_amber_text(),
                  }];
    [remedy[@"detail"] drawAtPoint:NSMakePoint(18, NSMinY(action) + 33)
                    withAttributes:@{
                      NSFontAttributeName : hud_font(kHudSmallSize, NSFontWeightRegular),
                      NSForegroundColorAttributeName : hud_ink(kHudInkText),
                    }];
    [self drawTextButton:HudButtonRemedy title:remedy[@"button"] primary:YES];
    return;
  }
  NSString *label = [NSString stringWithFormat:buddy_t(@"AGENTS ON THIS MAC (%lu)"),
                                               (unsigned long)self.installedAgents.count];
  [label drawAtPoint:NSMakePoint(kHudInset + 2, self.footerY)
      withAttributes:@{
        NSFontAttributeName : hud_font(kHudCaptionSize, NSFontWeightSemibold),
        NSForegroundColorAttributeName : hud_ink(kHudInkQuiet),
      }];
  NSMutableParagraphStyle *truncating = [NSMutableParagraphStyle new];
  truncating.lineBreakMode = NSLineBreakByTruncatingTail;
  for (NSInteger i = 0; i < (NSInteger)self.installedAgents.count; i++) {
    NSRect r = [self rectForAgentIndex:i];
    NSString *aid = self.installedAgents[(NSUInteger)i];
    BOOL isActive = [self.activeAgent.lowercaseString isEqualToString:aid];
    BOOL isHov = self.hoveredAgent == i;
    NSBezierPath *chip = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(r, 0.5, 0.5)
                                                         xRadius:NSHeight(r) / 2
                                                         yRadius:NSHeight(r) / 2];
    [(isActive ? hud_accent(0.85) : hud_ink(isHov ? kHudFillHover : kHudFillRest)) setFill];
    [chip fill];
    if (!isActive) {
      [hud_ink(kHudHairline) setStroke];
      chip.lineWidth = 1;
      [chip stroke];
    }
    [(isActive ? NSColor.whiteColor : hud_ink(kHudInkQuiet)) setFill];
    [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(NSMinX(r) + 9, NSMidY(r) - 2.5, 5, 5)] fill];
    NSDictionary *attrs = @{
      NSFontAttributeName : hud_font(kHudSmallSize,
                                     isActive ? NSFontWeightSemibold : NSFontWeightMedium),
      NSForegroundColorAttributeName : isActive ? NSColor.whiteColor : hud_ink(kHudInkSecondary + 0.14),
      NSParagraphStyleAttributeName : truncating,
    };
    NSString *name = agent_display_name(aid);
    CGFloat height = ceil([name sizeWithAttributes:attrs].height);
    [name drawWithRect:NSMakeRect(NSMinX(r) + 19, NSMidY(r) - height / 2, NSWidth(r) - 25, height)
               options:NSStringDrawingUsesLineFragmentOrigin |
                       NSStringDrawingTruncatesLastVisibleLine
            attributes:attrs
               context:nil];
  }
}

// What a control does, for VoiceOver and for the icon buttons' tooltips.
- (NSString *)accessibilityTitleForButton:(HudButton)button {
  switch (button) {
  case HudButtonPause:
    return self.control == OpencuaControlAgent ? buddy_t(@"Pause agents")
                                               : self.bannerActionTitle;
  case HudButtonSettings:
    return buddy_t(@"Settings");
  case HudButtonSendPrompt:
    return buddy_t(@"Send");
  case HudButtonClearAttachment:
    return buddy_t(@"Remove attachment");
  case HudButtonBack:
    return [buddy_t(@"← Back") stringByReplacingOccurrencesOfString:@"← " withString:@""];
  case HudButtonClearHistory:
    return self.clearHistoryTitle;
  case HudButtonToggleFollow:
    return buddy_t(@"Cursor Follow");
  case HudButtonToggleVoiceOut:
    return buddy_t(@"Voice Reply");
  case HudButtonTogglePlacement:
    return buddy_t(@"Position");
  case HudButtonHideHud:
    return buddy_t(@"Hide Buddy");
  case HudButtonRemedy:
    return self.remedy[@"button"];
  case HudButtonTourSkip:
  case HudButtonTourBack:
  case HudButtonTourNext:
    return [self tourLabel:button];
  case HudButtonHistoryRow ... HudButtonHistoryEnd:
    return buddy_history_subject(
        self.historyRows[(NSUInteger)(self.historyOffset + button - HudButtonHistoryRow)]);
  default:
    return [self actionLabel:button];
  }
}

- (HudAccessibleButton *)accessibleButtonForKey:(id)key
                                          frame:(NSRect)frame
                                          label:(NSString *)label {
  if (self.accessibleButtons == nil)
    self.accessibleButtons = [NSMutableDictionary new];
  HudAccessibleButton *element = self.accessibleButtons[key];
  if (element == nil) {
    element = [HudAccessibleButton new];
    element.owner = self;
    element.accessibilityRole = NSAccessibilityButtonRole;
    element.accessibilityParent = self;
    self.accessibleButtons[key] = element;
  }
  element.accessibilityFrameInParentSpace = frame;
  element.accessibilityLabel = label;
  return element;
}

// Elements are kept per control, so VoiceOver's cursor survives a redraw.
- (NSArray *)accessibilityChildren {
  NSMutableArray *children = [([super accessibilityChildren] ?: @[]) mutableCopy];
  if (!self.expanded)
    return children;
  for (NSInteger raw = HudButtonPause; raw <= HudButtonHistoryEnd; raw++) {
    HudButton button = (HudButton)raw;
    NSRect rect = [self rectForButton:button];
    NSString *label = NSIsEmptyRect(rect) ? nil : [self accessibilityTitleForButton:button];
    if (label.length == 0)
      continue;
    HudAccessibleButton *element = [self accessibleButtonForKey:@(button) frame:rect label:label];
    element.button = button;
    [children addObject:element];
  }
  for (NSInteger i = 0; i < (NSInteger)self.installedAgents.count; i++) {
    NSRect rect = [self rectForAgentIndex:i];
    if (NSIsEmptyRect(rect))
      continue;
    NSString *agentId = self.installedAgents[(NSUInteger)i];
    HudAccessibleButton *element =
        [self accessibleButtonForKey:[@"agent:" stringByAppendingString:agentId]
                               frame:rect
                               label:agent_display_name(agentId)];
    element.agentId = agentId;
    element.accessibilitySelected = [self.activeAgent.lowercaseString isEqualToString:agentId];
    [children addObject:element];
  }
  return children;
}

// The icon-only buttons name themselves on hover. Rects are re-registered only
// when the layout moves them.
- (void)syncToolTips {
  HudButton icons[] = {HudButtonPause, HudButtonSettings, HudButtonSendPrompt,
                       HudButtonClearAttachment};
  NSMutableString *layout = [NSMutableString new];
  for (NSUInteger i = 0; i < sizeof(icons) / sizeof(*icons); i++) {
    BOOL iconOnly = icons[i] != HudButtonPause || self.control == OpencuaControlAgent;
    NSRect rect = iconOnly && self.showingMain ? [self rectForButton:icons[i]] : NSZeroRect;
    [layout appendFormat:@"%@;", NSStringFromRect(rect)];
  }
  if ([layout isEqualToString:self.toolTipLayout])
    return;
  self.toolTipLayout = layout;
  [self removeAllToolTips];
  if (!self.showingMain)
    return;
  for (NSUInteger i = 0; i < sizeof(icons) / sizeof(*icons); i++) {
    if (icons[i] == HudButtonPause && self.control != OpencuaControlAgent)
      continue;
    NSRect rect = [self rectForButton:icons[i]];
    if (!NSIsEmptyRect(rect))
      [self addToolTipRect:rect owner:self userData:(void *)(intptr_t)icons[i]];
  }
}
- (NSString *)view:(NSView *)view
    stringForToolTip:(NSToolTipTag)tag
               point:(NSPoint)point
            userData:(void *)data {
  (void)view;
  (void)tag;
  (void)point;
  return [self accessibilityTitleForButton:(HudButton)(intptr_t)data];
}
@end
