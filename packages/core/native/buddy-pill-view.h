// buddy-pill-view.h: the status pill's view (buddy-hud --status). StatusView draws the
// state dot, the text and detail lines, and the person's three buttons, and
// reports which button a point hits; status_size gives the pill's size for its
// text. Where the pill sits on screen and when it shows is buddy-hud.m's.
#import <Cocoa/Cocoa.h>

#import "opencua-control.h"

static const CGFloat kStatusHeight = 40;
static const CGFloat kStatusDetailHeight = 56;
static const CGFloat kStatusMaxWidth = 700;
static const CGFloat kButtonSize = 26;
static const CGFloat kButtonGap = 4;
static const CGFloat kButtonsWidth = 3 * kButtonSize + 2 * kButtonGap + 14;

typedef NS_ENUM(NSInteger, HudButton) {
  HudButtonNone = -1,
  HudButtonPause = 0,
  HudButtonTakeover = 1,
  HudButtonLasso = 2,
};
static const NSInteger kButtonCount = 3;

@interface StatusView : NSView
@property(nonatomic, copy) NSString *state;
@property(nonatomic, copy) NSString *text;
@property(nonatomic, copy) NSString *detail;
@property(nonatomic) CGFloat phase;
@property(nonatomic) OpencuaControl control;
@property(nonatomic) HudButton hovered;
@property(nonatomic, copy) void (^pressed)(HudButton button);
- (HudButton)buttonAt:(NSPoint)point;
@end

static NSColor *status_color(NSString *state) {
  if ([state isEqualToString:@"listening"] ||
      [state isEqualToString:@"hearing"])
    return [NSColor colorWithRed:1.0 green:0.3 blue:0.25 alpha:1];
  if ([state isEqualToString:@"thinking"])
    return [NSColor colorWithRed:0.35 green:0.62 blue:1.0 alpha:1];
  if ([state isEqualToString:@"working"])
    return [NSColor colorWithRed:1.0 green:0.72 blue:0.2 alpha:1];
  if ([state isEqualToString:@"speaking"])
    return [NSColor colorWithRed:0.72 green:0.5 blue:1.0 alpha:1];
  if ([state isEqualToString:@"done"])
    return [NSColor colorWithRed:0.3 green:0.85 blue:0.45 alpha:1];
  if ([state isEqualToString:@"error"])
    return [NSColor colorWithRed:1.0 green:0.55 blue:0.2 alpha:1];
  return [NSColor colorWithWhite:0.7 alpha:1];
}

static BOOL status_pulses(NSString *state) {
  return [state isEqualToString:@"listening"] ||
         [state isEqualToString:@"hearing"] ||
         [state isEqualToString:@"thinking"] ||
         [state isEqualToString:@"working"] ||
         [state isEqualToString:@"speaking"];
}

static NSDictionary *status_title_attributes(void) {
  NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
  style.lineBreakMode = NSLineBreakByTruncatingTail;
  return @{
    NSFontAttributeName : [NSFont systemFontOfSize:14
                                            weight:NSFontWeightSemibold],
    NSForegroundColorAttributeName : NSColor.whiteColor,
    NSParagraphStyleAttributeName : style
  };
}

static NSDictionary *status_detail_attributes(void) {
  NSMutableParagraphStyle *style = [NSMutableParagraphStyle new];
  style.lineBreakMode = NSLineBreakByTruncatingTail;
  return @{
    NSFontAttributeName : [NSFont systemFontOfSize:12
                                            weight:NSFontWeightRegular],
    NSForegroundColorAttributeName : [NSColor colorWithWhite:0.86 alpha:1],
    NSParagraphStyleAttributeName : style
  };
}

/** The pill's size for its text and buttons: as wide as the longer line, within bounds. */
static NSSize status_size(NSString *text, NSString *detail) {
  CGFloat width = [text sizeWithAttributes:status_title_attributes()].width;
  if (detail.length > 0)
    width = MAX(width,
                [detail sizeWithAttributes:status_detail_attributes()].width);
  return NSMakeSize(MIN(MAX(width + 58 + kButtonsWidth, 280), kStatusMaxWidth),
                    detail.length > 0 ? kStatusDetailHeight : kStatusHeight);
}

static NSString *button_symbol(HudButton button, OpencuaControl control) {
  switch (button) {
  case HudButtonPause:
    return control == OpencuaControlAgent ? @"pause.fill" : @"play.fill";
  case HudButtonTakeover:
    return control == OpencuaControlTakeover ? @"arrow.uturn.backward"
                                             : @"hand.raised.fill";
  case HudButtonLasso:
    return @"lasso";
  case HudButtonNone:
    return nil;
  }
  return nil;
}

static NSString *button_label(HudButton button, OpencuaControl control) {
  switch (button) {
  case HudButtonPause:
    return control == OpencuaControlAgent ? @"Pause agents" : @"Resume agents";
  case HudButtonTakeover:
    return control == OpencuaControlTakeover ? @"Give control back"
                                             : @"Take control";
  case HudButtonLasso:
    return @"Lasso part of the screen for Buddy";
  case HudButtonNone:
    return nil;
  }
  return nil;
}

@implementation StatusView
- (BOOL)isFlipped {
  return YES;
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  (void)event;
  return YES;
}
- (NSRect)rectForButton:(HudButton)button {
  NSRect bounds = self.bounds;
  CGFloat x = NSMaxX(bounds) - 12 - (kButtonCount - button) * kButtonSize -
              (kButtonCount - 1 - button) * kButtonGap;
  return NSMakeRect(x, (bounds.size.height - kButtonSize) / 2, kButtonSize,
                    kButtonSize);
}
- (HudButton)buttonAt:(NSPoint)point {
  for (HudButton button = HudButtonPause; button <= HudButtonLasso; button++) {
    if (NSPointInRect(point, [self rectForButton:button]))
      return button;
  }
  return HudButtonNone;
}
- (void)mouseDown:(NSEvent *)event {
  HudButton button =
      [self buttonAt:[self convertPoint:event.locationInWindow fromView:nil]];
  if (button != HudButtonNone && self.pressed != nil)
    self.pressed(button);
}
- (void)drawButton:(HudButton)button {
  NSRect rect = [self rectForButton:button];
  [[NSColor colorWithWhite:1 alpha:self.hovered == button ? 0.3 : 0.12]
      setFill];
  [[NSBezierPath bezierPathWithOvalInRect:rect] fill];
  NSImageSymbolConfiguration *style = [[NSImageSymbolConfiguration
      configurationWithPointSize:12
                          weight:NSFontWeightSemibold]
      configurationByApplyingConfiguration:
          [NSImageSymbolConfiguration
              configurationWithHierarchicalColor:NSColor.whiteColor]];
  NSImage *symbol = [[NSImage
      imageWithSystemSymbolName:button_symbol(button, self.control)
       accessibilityDescription:button_label(button, self.control)]
      imageWithSymbolConfiguration:style];
  NSSize size = symbol.size;
  [symbol drawInRect:NSMakeRect(NSMidX(rect) - size.width / 2,
                                NSMidY(rect) - size.height / 2, size.width,
                                size.height)
            fromRect:NSZeroRect
           operation:NSCompositingOperationSourceOver
            fraction:1
      respectFlipped:YES
               hints:nil];
}
- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  NSRect bounds = self.bounds;
  NSBezierPath *background =
      [NSBezierPath bezierPathWithRoundedRect:bounds
                                      xRadius:MIN(20, bounds.size.height / 2)
                                      yRadius:MIN(20, bounds.size.height / 2)];
  // A takeover turns the pill orange, so the person sees at a glance that the
  // agents wait for them.
  NSColor *fill = self.control == OpencuaControlTakeover
                      ? [NSColor colorWithRed:0.86 green:0.42 blue:0.08 alpha:0.94]
                      : [NSColor colorWithWhite:0.08 alpha:0.88];
  [fill setFill];
  [background fill];
  [[NSColor colorWithWhite:1 alpha:0.12] setStroke];
  background.lineWidth = 1;
  [background stroke];
  NSColor *color = status_color(self.state);
  CGFloat pulse =
      status_pulses(self.state) ? 0.55 + 0.45 * fabs(sin(self.phase)) : 1;
  CGFloat dot = 10;
  NSPoint center = NSMakePoint(20, bounds.size.height / 2);
  [[color colorWithAlphaComponent:0.28 * pulse] setFill];
  [[NSBezierPath
      bezierPathWithOvalInRect:NSMakeRect(center.x - dot, center.y - dot,
                                          dot * 2, dot * 2)] fill];
  [[color colorWithAlphaComponent:pulse] setFill];
  [[NSBezierPath
      bezierPathWithOvalInRect:NSMakeRect(center.x - dot / 2,
                                          center.y - dot / 2, dot, dot)] fill];
  CGFloat textWidth = bounds.size.width - 52 - kButtonsWidth;
  CGFloat top = self.detail.length > 0 ? 9 : 10;
  [self.text drawInRect:NSMakeRect(38, top, textWidth, 20)
         withAttributes:status_title_attributes()];
  if (self.detail.length > 0)
    [self.detail drawInRect:NSMakeRect(38, top + 20, textWidth, 18)
             withAttributes:status_detail_attributes()];
  for (HudButton button = HudButtonPause; button <= HudButtonLasso; button++)
    [self drawButton:button];
}
@end
