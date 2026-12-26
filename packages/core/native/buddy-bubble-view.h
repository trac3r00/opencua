#import "buddy-strings.h"
#import <Cocoa/Cocoa.h>

typedef NS_ENUM(NSInteger, BuddyBubbleButton) {
  BuddyBubbleButtonNone = -1,
  BuddyBubbleButtonCopy = 0,
  BuddyBubbleButtonClose = 1,
  BuddyBubbleButtonSpeech = 2,
  BuddyBubbleButtonStop,
  BuddyBubbleButtonPrevious,
  BuddyBubbleButtonNext,
  BuddyBubbleButtonContinue,
  BuddyBubbleButtonChip1,
  BuddyBubbleButtonChip2,
  BuddyBubbleButtonChip3,
};

static const CGFloat kBuddyScreenNoteHeight = 20;

@interface BuddyCursorBubbleView : NSView
@property(nonatomic, copy) NSString *state;
@property(nonatomic, copy) NSString *title;
@property(nonatomic, copy) NSString *body;
@property(nonatomic, copy) NSString *question;
@property(nonatomic) BOOL screenOmitted;
@property(nonatomic, copy) NSArray<NSString *> *suggestions;
@property(nonatomic, copy) void (^onQuestion)(NSString *);
@property(nonatomic) BOOL hasPrevious;
@property(nonatomic) BOOL hasNext;
@property(nonatomic) CGFloat scrollOffset;
@property(nonatomic) CGFloat scrollLimit;
@property(nonatomic) BOOL followTail;
@property(nonatomic, copy) void (^onNavigate)(BuddyBubbleButton button);
@property(nonatomic) CGFloat phase;
@property(nonatomic) BuddyBubbleButton hovered;
@property(nonatomic) BOOL copiedFlash;
@property(nonatomic) BOOL speaking;
@property(nonatomic) BOOL runningSteps;
@property(nonatomic, copy) void (^onCopy)(void);
@property(nonatomic, copy) void (^onSpeech)(void);
@property(nonatomic, copy) void (^onStop)(void);
@property(nonatomic, copy) void (^onDismiss)(void);
- (NSRect)rectForButton:(BuddyBubbleButton)button;
- (BuddyBubbleButton)buttonAt:(NSPoint)point;
- (void)activateButton:(BuddyBubbleButton)button;
@end

typedef struct {
  NSRect rects[3];
  CGFloat height;
} BuddyChipLayout;

static NSFont *buddy_chip_font(void) {
  return [NSFont systemFontOfSize:11.5 weight:NSFontWeightMedium];
}

static BuddyChipLayout buddy_chip_layout(NSArray<NSString *> *questions, CGFloat width) {
  BuddyChipLayout layout = {0};
  CGFloat x = 14, y = 0;
  for (NSUInteger i = 0; i < MIN(questions.count, 3); i++) {
    CGFloat label = [questions[i] sizeWithAttributes:@{NSFontAttributeName:buddy_chip_font()}].width;
    CGFloat w = MIN(width - 28, ceil(label) + 20);
    if (x + w > width - 14) {
      x = 14;
      y += 28;
    }
    layout.rects[i] = NSMakeRect(x, y, w, 23);
    layout.height = y + 28;
    x += w + 5;
  }
  return layout;
}

static NSColor *buddy_bubble_dot_color(NSString *state) {
  if ([state isEqualToString:@"listening"])
    return [NSColor colorWithRed:1.0 green:0.30 blue:0.28 alpha:1];
  if ([state isEqualToString:@"working"] || [state isEqualToString:@"thinking"] ||
      [state isEqual:@"answering"])
    return [NSColor colorWithRed:0.37 green:0.75 blue:0.91 alpha:1];
  if ([state isEqualToString:@"error"])
    return [NSColor colorWithRed:1.0 green:0.60 blue:0.16 alpha:1];
  return [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1];
}

static NSSize buddy_bubble_size_for_content(NSString *title, NSString *body) {
  CGFloat maxW = 340.0;
  CGFloat minW = 200.0;
  NSDictionary *titleAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:11.5
                                            weight:NSFontWeightSemibold],
  };
  NSSize tSz = [(title ?: @"Buddy") sizeWithAttributes:titleAttrs];
  CGFloat headerNeed = tSz.width + (body.length ? 160.0 : 92.0);

  if (body.length == 0) {
    return NSMakeSize(MIN(maxW, MAX(minW, ceil(headerNeed))), 40.0);
  }
  NSMutableParagraphStyle *ps = [NSMutableParagraphStyle new];
  ps.lineBreakMode = NSLineBreakByWordWrapping;
  ps.lineSpacing = 2.0;
  NSDictionary *bodyAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:12.5
                                            weight:NSFontWeightRegular],
    NSParagraphStyleAttributeName : ps,
  };
  NSRect box = [body boundingRectWithSize:NSMakeSize(maxW - 28.0, 220.0)
                                  options:NSStringDrawingUsesLineFragmentOrigin |
                                          NSStringDrawingUsesFontLeading
                               attributes:bodyAttrs];
  CGFloat w = MIN(maxW, MAX(minW, MAX(ceil(headerNeed), ceil(box.size.width) + 28.0)));
  CGFloat h = MIN(264.0, MAX(68.0, ceil(box.size.height) + 48.0));
  return NSMakeSize(w, h);
}

static NSRect buddy_bubble_frame_near_point(NSPoint cursorPoint, NSSize size,
                                            NSRect screenVisible) {
  CGFloat pad = 12.0;
  CGFloat gapX = 24.0;
  CGFloat x = cursorPoint.x + gapX;
  if (x + size.width > NSMaxX(screenVisible) - pad) {
    x = cursorPoint.x - size.width - gapX;
  }
  x = MAX(NSMinX(screenVisible) + pad,
          MIN(NSMaxX(screenVisible) - size.width - pad, x));

  CGFloat y = cursorPoint.y - size.height + 10.0;
  if (y < NSMinY(screenVisible) + pad) {
    y = cursorPoint.y + 18.0;
  }
  y = MAX(NSMinY(screenVisible) + pad,
          MIN(NSMaxY(screenVisible) - size.height - pad, y));
  return NSMakeRect(floor(x), floor(y), size.width, size.height);
}

@implementation BuddyCursorBubbleView
- (BuddyChipLayout)chipLayout {
  if (self.question || !self.suggestions.count || ![self.state isEqual:@"done"])
    return (BuddyChipLayout){0};
  return buddy_chip_layout(self.suggestions, NSWidth(self.bounds));
}
- (instancetype)initWithFrame:(NSRect)frame {
  self = [super initWithFrame:frame];
  if (self != nil) {
    _hovered = BuddyBubbleButtonNone;
    _state = @"done";
    _title = buddy_t(@"OpenCUA Buddy");
    _body = @"";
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
- (NSRect)rectForButton:(BuddyBubbleButton)button {
  NSRect b = self.bounds;
  if (button >= BuddyBubbleButtonChip1 && button <= BuddyBubbleButtonChip3) {
    BuddyChipLayout layout = self.chipLayout;
    NSRect chip = layout.rects[button - BuddyBubbleButtonChip1];
    if (NSIsEmptyRect(chip)) return NSZeroRect;
    return NSOffsetRect(chip, 0, NSHeight(b) - layout.height - 7);
  }
  if (button == BuddyBubbleButtonClose) {
    return NSMakeRect(NSMaxX(b) - 28, 9, 20, 20);
  }
  if (button == BuddyBubbleButtonStop &&
      (self.runningSteps || [self.state isEqual:@"answering"] || [self.state isEqual:@"listening"]))
    return NSMakeRect(NSMaxX(b) - 78, 9, 46, 20);
  if (self.question) {
    if (button == BuddyBubbleButtonPrevious && self.hasPrevious)
      return NSMakeRect(14, NSMaxY(b) - 36, 82, 24);
    if (button == BuddyBubbleButtonNext && self.hasNext)
      return NSMakeRect(102, NSMaxY(b) - 36, 62, 24);
    if (button == BuddyBubbleButtonContinue)
      return NSMakeRect(NSMaxX(b) - 100, NSMaxY(b) - 36, 86, 24);
  }
  if (self.body.length > 0 && (self.question || [self.state isEqualToString:@"done"])) {
    if (button == BuddyBubbleButtonCopy)
      return NSMakeRect(NSMaxX(b) - 124, 9, 42, 20);
    if (button == BuddyBubbleButtonSpeech)
      return NSMakeRect(NSMaxX(b) - 78, 9, 46, 20);
  }
  return NSZeroRect;
}
- (BuddyBubbleButton)buttonAt:(NSPoint)point {
  for (NSInteger i = BuddyBubbleButtonCopy; i <= BuddyBubbleButtonChip3; i++) {
    NSRect rect = [self rectForButton:(BuddyBubbleButton)i];
    if (!NSIsEmptyRect(rect) && NSPointInRect(point, rect)) return (BuddyBubbleButton)i;
  }
  return BuddyBubbleButtonNone;
}
- (void)mouseDown:(NSEvent *)event {
  NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
  [self activateButton:[self buttonAt:pt]];
}
- (void)activateButton:(BuddyBubbleButton)btn {
  if (btn >= BuddyBubbleButtonChip1 && btn <= BuddyBubbleButtonChip3) {
    if (self.onQuestion && !NSIsEmptyRect([self rectForButton:btn]))
      self.onQuestion(self.suggestions[btn - BuddyBubbleButtonChip1]);
    return;
  }
  if (btn == BuddyBubbleButtonClose && self.onDismiss != nil) {
    self.onDismiss();
    return;
  }
  if (btn == BuddyBubbleButtonCopy && self.onCopy != nil) {
    self.onCopy();
  }
  if (btn == BuddyBubbleButtonSpeech && self.onSpeech != nil)
    self.onSpeech();
  if (btn == BuddyBubbleButtonStop && self.onStop) self.onStop();
  if (btn >= BuddyBubbleButtonPrevious && self.onNavigate) self.onNavigate(btn);
}
- (void)scrollWheel:(NSEvent *)event {
  CGFloat delta = event.scrollingDeltaY * (event.hasPreciseScrollingDeltas ? 1 : 18);
  [self scrollBodyBy:-delta];
}
- (void)scrollBodyBy:(CGFloat)delta {
  self.scrollOffset = MAX(0, MIN(self.scrollLimit, self.scrollOffset + delta));
  if ([self.state isEqual:@"answering"]) self.followTail = self.scrollOffset >= self.scrollLimit;
  [self setNeedsDisplay:YES];
}
- (void)drawBody {
  NSRect viewport = NSMakeRect(14, 36, NSWidth(self.bounds) - 28,
                               NSHeight(self.bounds) - (self.question ? 80 : 46) - self.chipLayout.height);
  if (self.screenOmitted) {
    [buddy_current_remedy(BuddyFailureScreen)[@"detail"] drawAtPoint:viewport.origin
        withAttributes:@{NSFontAttributeName:[NSFont systemFontOfSize:11],
                         NSForegroundColorAttributeName:[NSColor colorWithRed:1 green:0.8 blue:0.52 alpha:1]}];
    viewport.origin.y += kBuddyScreenNoteHeight;
    viewport.size.height -= kBuddyScreenNoteHeight;
  }
  NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
  style.lineSpacing = 2;
  NSMutableAttributedString *text = [NSMutableAttributedString new];
  if (self.question) {
    [text appendAttributedString:[[NSAttributedString alloc]
        initWithString:[self.question stringByAppendingString:@"\n\n"]
        attributes:@{NSParagraphStyleAttributeName:style,
                     NSFontAttributeName:[NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold],
                     NSForegroundColorAttributeName:[NSColor colorWithRed:0.52 green:0.8 blue:1 alpha:1]}]];
  }
  [text appendAttributedString:[[NSAttributedString alloc] initWithString:self.body
      attributes:@{NSParagraphStyleAttributeName:style,
                   NSFontAttributeName:[NSFont systemFontOfSize:12.5],
                   NSForegroundColorAttributeName:[self.state isEqual:@"error"]
                       ? [NSColor colorWithRed:1 green:0.86 blue:0.65 alpha:1]
                       : [NSColor colorWithWhite:0.95 alpha:1]}]];
  NSStringDrawingOptions options = NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading;
  CGFloat height = ceil([text boundingRectWithSize:NSMakeSize(NSWidth(viewport), CGFLOAT_MAX)
                                          options:options].size.height) + 2;
  self.scrollLimit = MAX(0, height - NSHeight(viewport));
  self.scrollOffset = self.followTail ? self.scrollLimit : MIN(self.scrollOffset, self.scrollLimit);
  if (![self.state isEqual:@"answering"]) self.followTail = NO;
  [NSGraphicsContext saveGraphicsState];
  NSRectClip(viewport);
  [text drawWithRect:NSMakeRect(NSMinX(viewport), NSMinY(viewport) - self.scrollOffset,
                                NSWidth(viewport), height) options:options];
  [NSGraphicsContext restoreGraphicsState];
  if (self.scrollLimit > 0) {
    CGFloat h = MAX(16, NSHeight(viewport) * NSHeight(viewport) / height);
    CGFloat y = NSMinY(viewport) + (NSHeight(viewport) - h) * self.scrollOffset / self.scrollLimit;
    [[NSColor colorWithWhite:1 alpha:0.5] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:NSMakeRect(NSMaxX(viewport) + 5, y, 3, h)
                                      xRadius:1.5 yRadius:1.5] fill];
  }
}
- (NSString *)buttonLabel:(BuddyBubbleButton)button {
  switch (button) {
    case BuddyBubbleButtonCopy: return self.copiedFlash ? buddy_t(@"Copied") : buddy_t(@"Copy");
    case BuddyBubbleButtonPrevious: return buddy_t(@"‹ Previous");
    case BuddyBubbleButtonNext: return buddy_t(@"Next ›");
    case BuddyBubbleButtonContinue: return buddy_t(@"Continue");
    case BuddyBubbleButtonClose: return @"×";
    case BuddyBubbleButtonStop: return buddy_t([self.state isEqual:@"listening"] ? @"Finish" : @"Stop");
    default: return self.speaking || button == BuddyBubbleButtonStop ? buddy_t(@"Stop") : buddy_t(@"Speak");
  }
}

- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  NSRect b = NSInsetRect(self.bounds, 1, 1);
  BOOL isErr = [self.state isEqualToString:@"error"];
  NSBezierPath *bg = [NSBezierPath bezierPathWithRoundedRect:b
                                                     xRadius:14
                                                     yRadius:14];
  NSColor *fill = isErr ? [NSColor colorWithRed:0.15 green:0.09 blue:0.06 alpha:0.95]
                        : [NSColor colorWithRed:0.065 green:0.072 blue:0.092 alpha:0.94];
  [fill setFill];
  [bg fill];
  NSColor *stroke =
      isErr ? [NSColor colorWithRed:1.0 green:0.58 blue:0.18 alpha:0.55]
            : [NSColor colorWithSRGBRed:94.0 / 255.0
                                  green:192.0 / 255.0
                                   blue:232.0 / 255.0
                                  alpha:0.35];
  [stroke setStroke];
  bg.lineWidth = 1.0;
  [bg stroke];

  NSColor *dot = buddy_bubble_dot_color(self.state);
  BOOL pulsing = [self.state isEqualToString:@"listening"] ||
                 [self.state isEqual:@"answering"] ||
                 [self.state isEqualToString:@"working"] ||
                 [self.state isEqualToString:@"thinking"];
  CGFloat pulse = pulsing ? (0.55 + 0.45 * fabs(sin(self.phase))) : 1.0;
  [[dot colorWithAlphaComponent:0.28 * pulse] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(12, 13, 12, 12)] fill];
  [[dot colorWithAlphaComponent:pulse] setFill];
  [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(15, 16, 6, 6)] fill];

  NSRect copyRect = [self rectForButton:BuddyBubbleButtonCopy];
  NSRect stopRect = [self rectForButton:BuddyBubbleButtonStop];
  NSRect closeRect = [self rectForButton:BuddyBubbleButtonClose];
  CGFloat rightLimit =
      !NSIsEmptyRect(copyRect) ? NSMinX(copyRect) - 6 : NSMinX(closeRect) - 6;
  if (!NSIsEmptyRect(stopRect)) rightLimit = NSMinX(stopRect) - 6;

  NSMutableParagraphStyle *tps = [NSMutableParagraphStyle new];
  tps.lineBreakMode = NSLineBreakByTruncatingTail;
  [(self.title.length > 0 ? self.title : buddy_t(@"OpenCUA Buddy"))
      drawWithRect:NSMakeRect(30, 12, MAX(0, rightLimit - 30), 16)
           options:NSStringDrawingUsesLineFragmentOrigin |
                   NSStringDrawingTruncatesLastVisibleLine
        attributes:@{
          NSFontAttributeName : [NSFont systemFontOfSize:11.5
                                                  weight:NSFontWeightSemibold],
          NSForegroundColorAttributeName :
              isErr ? [NSColor colorWithRed:1.0 green:0.78 blue:0.46 alpha:1]
                    : [NSColor colorWithWhite:0.78 alpha:1],
          NSParagraphStyleAttributeName : tps,
        }
           context:nil];

  for (NSInteger action = BuddyBubbleButtonCopy; action <= BuddyBubbleButtonContinue; action++) {
    if (action == BuddyBubbleButtonClose) continue;
    NSRect rect = [self rectForButton:(BuddyBubbleButton)action];
    if (NSIsEmptyRect(rect)) continue;
    BOOL hov = self.hovered == action;
    BOOL copy = action == BuddyBubbleButtonCopy;
    [[NSColor colorWithWhite:1 alpha:hov ? 0.22 : 0.10] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:6 yRadius:6] fill];
    NSString *lbl = [self buttonLabel:(BuddyBubbleButton)action];
    NSDictionary *cAttrs = @{
      NSFontAttributeName : [NSFont systemFontOfSize:10
                                              weight:NSFontWeightSemibold],
      NSForegroundColorAttributeName :
          copy && self.copiedFlash ? [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1]
                           : [NSColor colorWithWhite:0.90 alpha:1],
    };
    NSSize cSz = [lbl sizeWithAttributes:cAttrs];
    [lbl drawAtPoint:NSMakePoint(NSMidX(rect) - cSz.width / 2,
                                 NSMidY(rect) - cSz.height / 2)
        withAttributes:cAttrs];
  }

  if (!NSIsEmptyRect(closeRect)) {
    BOOL hov = self.hovered == BuddyBubbleButtonClose;
    [[NSColor colorWithWhite:1 alpha:hov ? 0.22 : 0.08] setFill];
    [[NSBezierPath bezierPathWithOvalInRect:closeRect] fill];
    NSDictionary *xAttrs = @{
      NSFontAttributeName : [NSFont systemFontOfSize:12
                                              weight:NSFontWeightBold],
      NSForegroundColorAttributeName : [NSColor colorWithWhite:0.85 alpha:1],
    };
    NSSize xSz = [@"×" sizeWithAttributes:xAttrs];
    [@"×" drawAtPoint:NSMakePoint(NSMidX(closeRect) - xSz.width / 2,
                                  NSMidY(closeRect) - xSz.height / 2 - 0.5)
        withAttributes:xAttrs];
  }

  if (self.body.length || self.question) [self drawBody];
  for (NSInteger button = BuddyBubbleButtonChip1; button <= BuddyBubbleButtonChip3; button++) {
    NSRect rect = [self rectForButton:(BuddyBubbleButton)button];
    if (NSIsEmptyRect(rect)) break;
    NSColor *blue = [NSColor colorWithRed:0.52 green:0.8 blue:1 alpha:1];
    [[blue colorWithAlphaComponent:self.hovered == button ? 0.26 : 0.13] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:11.5 yRadius:11.5] fill];
    NSString *label = self.suggestions[button - BuddyBubbleButtonChip1];
    [label drawWithRect:NSInsetRect(rect, 9, 3)
                options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine
             attributes:@{NSFontAttributeName:buddy_chip_font(), NSForegroundColorAttributeName:blue,
                          NSParagraphStyleAttributeName:tps} context:nil];
  }
}
@end
