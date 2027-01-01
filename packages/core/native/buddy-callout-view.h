#import <Cocoa/Cocoa.h>

@interface BuddyCalloutItem : NSObject
@property(nonatomic, copy) NSString *kind;
@property(nonatomic) NSRect rect;
@property(nonatomic, copy) NSString *label;
@property(nonatomic, copy) NSDictionary *drawing;
- (BuddyCalloutItem *)offsetBy:(NSPoint)delta;
@end

@implementation BuddyCalloutItem
- (BuddyCalloutItem *)offsetBy:(NSPoint)delta {
  BuddyCalloutItem *copy = [BuddyCalloutItem new];
  copy.kind = self.kind;
  copy.label = self.label;
  copy.drawing = self.drawing;
  copy.rect = NSOffsetRect(self.rect, delta.x, delta.y);
  return copy;
}
@end

static NSPoint buddy_mark_target(BuddyCalloutItem *item) {
  return [item.kind isEqual:@"box"] ? NSMakePoint(NSMidX(item.rect), NSMidY(item.rect))
                                   : item.rect.origin;
}

static NSArray<BuddyCalloutItem *> *buddy_flight_targets(NSArray<BuddyCalloutItem *> *items) {
  NSMutableArray *points = [NSMutableArray new];
  BuddyCalloutItem *box = nil;
  for (BuddyCalloutItem *item in items) {
    if (!box && [item.kind isEqual:@"box"]) box = item;
    if ([item.kind isEqual:@"point"]) [points addObject:item];
    if (points.count == 4) break;
  }
  if (!points.count && box) [points addObject:box];
  return points;
}

// AppKit screen frames are bottom-up. Convert to the same half-open, top-down
// rectangles used by the reply and CGWindowBounds before testing shared edges.
static NSRect buddy_flip_rect(NSRect rect, CGFloat primaryTop) {
  rect.origin.y = primaryTop - NSMaxY(rect);
  return rect;
}

static NSUInteger buddy_mark_screen(BuddyCalloutItem *item, NSArray<NSValue *> *frames,
                                    NSUInteger boardScreen) {
  if ([item.kind isEqual:@"board"]) return boardScreen < frames.count ? boardScreen : NSNotFound;
  for (NSUInteger i = 0; i < frames.count; i++)
    if (CGRectContainsPoint(buddy_flip_rect(frames[i].rectValue, NSMaxY(frames.firstObject.rectValue)),
                            buddy_mark_target(item))) return i;
  return NSNotFound;
}

static NSDictionary<NSNumber *, NSArray<BuddyCalloutItem *> *> *buddy_callout_screens(
    NSArray<BuddyCalloutItem *> *items, NSArray<NSValue *> *frames, NSUInteger boardScreen) {
  NSMutableDictionary *groups = [NSMutableDictionary new];
  for (BuddyCalloutItem *item in items) {
    NSUInteger i = buddy_mark_screen(item, frames, boardScreen);
    if (i == NSNotFound) continue;
    NSRect screen = buddy_flip_rect(frames[i].rectValue, NSMaxY(frames.firstObject.rectValue));
    BuddyCalloutItem *local = [item offsetBy:NSMakePoint(-screen.origin.x, -screen.origin.y)];
    if (!groups[@(i)]) groups[@(i)] = [NSMutableArray new];
    [groups[@(i)] addObject:local];
  }
  return groups;
}

// Only points and boxes refer to scrolling window content. A sticky belongs to
// the desktop and a board is fixed to a display for the life of the answer.
static NSArray<BuddyCalloutItem *> *buddy_track_marks(NSArray<BuddyCalloutItem *> *items,
    NSDictionary *previous, NSDictionary *current, const NSPoint *scroll) {
  CGRect before, after;
  BOOL same = [previous[@"id"] isEqual:current[@"id"]] &&
      CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)previous[@"bounds"], &before) &&
      CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)current[@"bounds"], &after) &&
      CGSizeEqualToSize(before.size, after.size);
  BOOL scrolled = same && scroll && CGRectContainsPoint(after, *scroll);
  if (same && !scrolled && CGPointEqualToPoint(before.origin, after.origin)) return items;
  NSMutableArray *kept = [NSMutableArray new];
  for (BuddyCalloutItem *item in items) {
    if ([item.kind isEqual:@"note"] || (same && [item.kind isEqual:@"board"]))
      [kept addObject:item];
    else if (same && !scrolled)
      [kept addObject:[item offsetBy:NSMakePoint(after.origin.x - before.origin.x,
                                                 after.origin.y - before.origin.y)]];
  }
  return kept;
}

static NSColor *color_from_hex(NSString *hex, CGFloat alpha);

static NSDictionary *buddy_note_attributes(void) {
  return @{
    NSFontAttributeName : [NSFont systemFontOfSize:13.5 weight:NSFontWeightMedium],
    NSForegroundColorAttributeName : [NSColor colorWithWhite:0.12 alpha:1],
  };
}

static NSRect buddy_note_frame(BuddyCalloutItem *item, NSRect bounds) {
  CGFloat width = MIN(220, bounds.size.width);
  NSRect text = [item.label boundingRectWithSize:NSMakeSize(width - 42, 400)
      options:NSStringDrawingUsesLineFragmentOrigin attributes:buddy_note_attributes()];
  CGFloat height = MIN(bounds.size.height, MAX(64, ceil(text.size.height) + 28));
  return NSMakeRect(MAX(NSMinX(bounds), MIN(item.rect.origin.x, NSMaxX(bounds) - width)),
                    MAX(NSMinY(bounds), MIN(item.rect.origin.y, NSMaxY(bounds) - height)), width, height);
}

@interface BuddyStickyView : NSView
@property(nonatomic, strong) BuddyCalloutItem *item;
@property(nonatomic, copy) void (^changed)(BOOL close);
@property(nonatomic) NSPoint grab;
@property(nonatomic) BOOL tracking;
@property(nonatomic) BOOL closing;
@property(nonatomic) BOOL moved;
@end

@implementation BuddyStickyView
- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (NSRect)closeRect { return NSMakeRect(NSMaxX(self.bounds) - 26, 6, 24, 24); }
- (void)mouseDown:(NSEvent *)event {
  self.tracking = YES;
  self.moved = NO;
  self.grab = event.locationInWindow;
  self.closing = NSPointInRect([self convertPoint:self.grab fromView:nil], self.closeRect);
}
- (void)mouseDragged:(NSEvent *)event {
  if (self.closing || !self.tracking) return;
  NSPoint p = [self.window convertPointToScreen:event.locationInWindow];
  [self.window setFrameOrigin:NSMakePoint(p.x - self.grab.x, p.y - self.grab.y)];
  self.moved = YES;
}
- (void)mouseUp:(NSEvent *)event {
  if (!self.tracking) return;
  self.tracking = NO;
  BOOL close = self.closing && NSPointInRect([self convertPoint:event.locationInWindow fromView:nil],
                                             self.closeRect);
  if ((close || self.moved) && self.changed) self.changed(close);
}
- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  NSRect b = self.bounds;
  NSDictionary *row = self.item.drawing;
  [color_from_hex(row[@"color"] ?: @"#fff3a0", row ? [row[@"opacity"] doubleValue] : 1) setFill];
  [[NSBezierPath bezierPathWithRoundedRect:b xRadius:8 yRadius:8] fill];
  [[NSColor colorWithSRGBRed:0.96 green:0.80 blue:0.25 alpha:1] setFill];
  NSRectFill(NSMakeRect(0, 0, b.size.width, 5));
  [self.item.label drawWithRect:NSMakeRect(12, 14, b.size.width - 42, b.size.height - 24)
      options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine
      attributes:buddy_note_attributes()];
  NSRect close = self.closeRect;
  [@"×" drawAtPoint:NSMakePoint(NSMinX(close) + 6, NSMinY(close) + 1)
      withAttributes:@{NSFontAttributeName: [NSFont systemFontOfSize:17 weight:NSFontWeightMedium],
                       NSForegroundColorAttributeName: NSColor.blackColor}];
}
@end

@interface BuddyCalloutView : NSView
@property(nonatomic, strong) NSArray<BuddyCalloutItem *> *items;
@property(nonatomic) CGFloat phase;
@end

@implementation BuddyCalloutView
- (BOOL)isFlipped {
  return YES;
}
- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  [[NSColor clearColor] setFill];
  NSRectFill(self.bounds);
  CGFloat pulse = 0.55 + 0.45 * fabs(sin(self.phase));
  NSColor *accent = [NSColor colorWithSRGBRed:94.0 / 255.0
                                        green:192.0 / 255.0
                                         blue:232.0 / 255.0
                                        alpha:1.0];
  for (BuddyCalloutItem *item in self.items) {
    if ([item.kind isEqualToString:@"board"]) {
      [self drawBoard:item];
      continue;
    }
    if ([item.kind isEqualToString:@"box"]) {
      NSBezierPath *box =
          [NSBezierPath bezierPathWithRoundedRect:item.rect xRadius:8 yRadius:8];
      [[accent colorWithAlphaComponent:0.14 * pulse] setFill];
      [box fill];
      [[accent colorWithAlphaComponent:0.95] setStroke];
      box.lineWidth = 2.5;
      [box stroke];
    } else {
      NSPoint pt = item.rect.origin;
      CGFloat outerR = 18.0 + 6.0 * pulse;
      [[accent colorWithAlphaComponent:0.25 * (1.2 - pulse * 0.5)] setFill];
      [[NSBezierPath
          bezierPathWithOvalInRect:NSMakeRect(pt.x - outerR, pt.y - outerR,
                                              outerR * 2, outerR * 2)] fill];
      [[accent colorWithAlphaComponent:0.95] setStroke];
      NSBezierPath *ring = [NSBezierPath
          bezierPathWithOvalInRect:NSMakeRect(pt.x - 10, pt.y - 10, 20, 20)];
      ring.lineWidth = 2.5;
      [ring stroke];
      [NSColor.whiteColor setFill];
      [[NSBezierPath
          bezierPathWithOvalInRect:NSMakeRect(pt.x - 3.5, pt.y - 3.5, 7, 7)]
          fill];
    }
    if (item.label.length > 0) {
      NSDictionary *attrs = @{
        NSFontAttributeName : [NSFont systemFontOfSize:12.5
                                                weight:NSFontWeightSemibold],
        NSForegroundColorAttributeName : NSColor.whiteColor,
      };
      NSSize sz = [item.label sizeWithAttributes:attrs];
      BOOL point = [item.kind isEqual:@"point"];
      CGFloat width = MIN(sz.width + 20, self.bounds.size.width - 16);
      CGFloat lx = item.rect.origin.x + (point ? 29 : 0);
      if (point && lx + width > self.bounds.size.width - 8)
        lx = item.rect.origin.x - width - 29;
      CGFloat ly = item.rect.origin.y - sz.height - 16;
      if (point && lx < 8) ly -= 24;
      if (ly < 8)
        ly = NSMaxY(item.rect) + (point ? 28 : 12);
      lx = MAX(8, MIN(lx, self.bounds.size.width - width - 8));
      ly = MAX(8, MIN(ly, self.bounds.size.height - sz.height - 18));
      NSRect pill = NSMakeRect(lx, ly, width, sz.height + 10);
      [[NSColor colorWithRed:0.06 green:0.07 blue:0.10 alpha:0.92] setFill];
      NSBezierPath *p =
          [NSBezierPath bezierPathWithRoundedRect:pill xRadius:9 yRadius:9];
      [p fill];
      [[accent colorWithAlphaComponent:0.65] setStroke];
      p.lineWidth = 1.25;
      [p stroke];
      [item.label drawWithRect:NSInsetRect(pill, 10, 5)
          options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingTruncatesLastVisibleLine
          attributes:attrs];
    }
  }
}
// The whiteboard: a title and short lines, on the right side of the screen.
- (void)drawBoard:(BuddyCalloutItem *)item {
  NSArray<NSString *> *parts = [item.label componentsSeparatedByString:@"|"];
  NSString *title = [parts.firstObject
      stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
  NSDictionary *titleAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:17 weight:NSFontWeightBold],
    NSForegroundColorAttributeName : [NSColor colorWithWhite:0.10 alpha:1],
  };
  NSDictionary *lineAttrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:14 weight:NSFontWeightRegular],
    NSForegroundColorAttributeName : [NSColor colorWithWhite:0.18 alpha:1],
  };
  CGFloat width = 380;
  CGFloat y = 0;
  NSMutableArray<NSString *> *lines = [NSMutableArray new];
  for (NSUInteger i = 1; i < parts.count; i++) {
    NSString *line = [parts[i]
        stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if (line.length > 0)
      [lines addObject:[@"• " stringByAppendingString:line]];
  }
  CGFloat height = 64;
  for (NSString *line in lines)
    height += ceil([line boundingRectWithSize:NSMakeSize(width - 40, 400)
                                      options:NSStringDrawingUsesLineFragmentOrigin
                                   attributes:lineAttrs]
                       .size.height) +
              8;
  NSRect b = self.bounds;
  NSRect board = NSMakeRect(NSMaxX(b) - width - 32, 96, width, height);
  NSShadow *shadow = [NSShadow new];
  shadow.shadowBlurRadius = 18;
  shadow.shadowOffset = NSMakeSize(0, -4);
  shadow.shadowColor = [NSColor colorWithWhite:0 alpha:0.35];
  [NSGraphicsContext saveGraphicsState];
  [shadow set];
  [[NSColor colorWithWhite:0.985 alpha:0.98] setFill];
  [[NSBezierPath bezierPathWithRoundedRect:board xRadius:14 yRadius:14] fill];
  [NSGraphicsContext restoreGraphicsState];
  [title drawInRect:NSMakeRect(NSMinX(board) + 20, NSMinY(board) + 18,
                               width - 40, 24)
      withAttributes:titleAttrs];
  y = NSMinY(board) + 52;
  for (NSString *line in lines) {
    NSRect r = [line boundingRectWithSize:NSMakeSize(width - 40, 400)
                                  options:NSStringDrawingUsesLineFragmentOrigin
                               attributes:lineAttrs];
    [line drawWithRect:NSMakeRect(NSMinX(board) + 20, y, width - 40,
                                  ceil(r.size.height))
               options:NSStringDrawingUsesLineFragmentOrigin
            attributes:lineAttrs];
    y += ceil(r.size.height) + 8;
  }
}
@end

// The reply as the person reads it: no [POINT]/[BOX]/[NOTE]/[BOARD] tags, no
// markdown marks, no agent preamble line, single blank lines.
static NSString *buddy_display_text(NSString *reply) {
  if (reply.length == 0)
    return @"";
  NSMutableString *t = [reply mutableCopy];
  NSArray<NSArray<NSString *> *> *rules = @[
    @[ @"\\[(POINT|BOX|NOTE|BOARD|STEP|DONE|NEXT)\\b[^\\]]*\\]", @"" ],
    @[ @"(?m)^I read this as[^\\n]*\\n*", @"" ],
    @[ @"\\*\\*([^*]+)\\*\\*", @"$1" ],
    @[ @"__([^_]+)__", @"$1" ],
    @[ @"`([^`]+)`", @"$1" ],
    @[ @"(?m)^#{1,6}\\s*", @"" ],
    @[ @"(?m)^\\s*[-*]\\s+", @"• " ],
    @[ @"[ \\t]{2,}", @" " ],
    @[ @"[ \\t]+(?=[\\n.,!?])", @"" ],
    @[ @"\\n{3,}", @"\n\n" ],
  ];
  for (NSArray<NSString *> *rule in rules) {
    NSRegularExpression *re =
        [NSRegularExpression regularExpressionWithPattern:rule[0]
                                                  options:NSRegularExpressionCaseInsensitive
                                                    error:nil];
    [re replaceMatchesInString:t
                       options:0
                         range:NSMakeRange(0, t.length)
                  withTemplate:rule[1]];
  }
  return [t stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static NSArray<NSString *> *buddy_next_questions(NSString *reply) {
  if (!reply.length) return @[];
  NSRegularExpression *tag = [NSRegularExpression regularExpressionWithPattern:
      @"(?:\\A|\\n)[ \\t]*\\[NEXT[ \\t]+([^\\[\\]\\r\\n]+)\\]\\s*\\z"
      options:NSRegularExpressionCaseInsensitive error:nil];
  NSTextCheckingResult *match = [tag firstMatchInString:reply options:0 range:NSMakeRange(0, reply.length)];
  if (!match) return @[];
  NSString *list = [reply substringWithRange:[match rangeAtIndex:1]];
  NSMutableArray *questions = [NSMutableArray new];
  for (NSString *item in [list componentsSeparatedByString:@"|"]) {
    NSString *question = [item stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!question.length || [questions containsObject:question]) continue;
    NSUInteger end = 0;
    for (NSUInteger i = 0; i < 40 && end < question.length; i++)
      end = NSMaxRange([question rangeOfComposedCharacterSequenceAtIndex:end]);
    if (end == question.length) [questions addObject:question];
    if (questions.count == 3) break;
  }
  return questions;
}

static NSString *buddy_partial_text(NSString *reply) {
  NSRange close = [reply rangeOfString:@"]" options:NSBackwardsSearch];
  NSUInteger start = close.location == NSNotFound ? 0 : NSMaxRange(close);
  NSRange open = [reply rangeOfString:@"[" options:0 range:NSMakeRange(start, reply.length - start)];
  if (open.location != NSNotFound) reply = [reply substringToIndex:open.location];
  return buddy_display_text(reply);
}

static NSArray<BuddyCalloutItem *> *buddy_parse_callouts(NSString *reply) {
  if (reply.length == 0)
    return @[];
  NSMutableArray<BuddyCalloutItem *> *out = [NSMutableArray new];
  NSRegularExpression *ptRe = [NSRegularExpression
      regularExpressionWithPattern:@"\\[POINT\\s+(-?[0-9.]+)\\s*,\\s*(-?[0-9.]+)(?:\\s+([^\\]]+))?\\]"
                           options:NSRegularExpressionCaseInsensitive
                             error:nil];
  for (NSTextCheckingResult *m in
       [ptRe matchesInString:reply options:0 range:NSMakeRange(0, reply.length)]) {
    CGFloat x = [[reply substringWithRange:[m rangeAtIndex:1]] doubleValue];
    CGFloat y = [[reply substringWithRange:[m rangeAtIndex:2]] doubleValue];
    NSString *lbl =
        [m rangeAtIndex:3].location != NSNotFound
            ? [[reply substringWithRange:[m rangeAtIndex:3]]
                  stringByTrimmingCharactersInSet:
                      NSCharacterSet.whitespaceCharacterSet]
            : @"";
    BuddyCalloutItem *item = [BuddyCalloutItem new];
    item.kind = @"point";
    item.rect = NSMakeRect(x, y, 1, 1);
    item.label = lbl;
    [out addObject:item];
  }
  NSRegularExpression *boxRe = [NSRegularExpression
      regularExpressionWithPattern:
          @"\\[BOX\\s+(-?[0-9.]+)\\s*,\\s*(-?[0-9.]+)\\s*,\\s*([0-9.]+)\\s*,\\s*([0-9.]+)(?:\\s+([^\\]]+))?\\]"
                           options:NSRegularExpressionCaseInsensitive
                             error:nil];
  for (NSTextCheckingResult *m in
       [boxRe matchesInString:reply options:0 range:NSMakeRange(0, reply.length)]) {
    CGFloat x = [[reply substringWithRange:[m rangeAtIndex:1]] doubleValue];
    CGFloat y = [[reply substringWithRange:[m rangeAtIndex:2]] doubleValue];
    CGFloat w = [[reply substringWithRange:[m rangeAtIndex:3]] doubleValue];
    CGFloat h = [[reply substringWithRange:[m rangeAtIndex:4]] doubleValue];
    NSString *lbl =
        [m rangeAtIndex:5].location != NSNotFound
            ? [[reply substringWithRange:[m rangeAtIndex:5]]
                  stringByTrimmingCharactersInSet:
                      NSCharacterSet.whitespaceCharacterSet]
            : @"";
    BuddyCalloutItem *item = [BuddyCalloutItem new];
    item.kind = @"box";
    item.rect = NSMakeRect(x, y, w, h);
    item.label = lbl;
    [out addObject:item];
  }
  NSRegularExpression *noteRe = [NSRegularExpression
      regularExpressionWithPattern:@"\\[NOTE\\s+(-?[0-9.]+)\\s*,\\s*(-?[0-9.]+)\\s+([^\\]]+)\\]"
                           options:NSRegularExpressionCaseInsensitive
                             error:nil];
  for (NSTextCheckingResult *m in
       [noteRe matchesInString:reply options:0 range:NSMakeRange(0, reply.length)]) {
    BuddyCalloutItem *item = [BuddyCalloutItem new];
    item.kind = @"note";
    item.rect = NSMakeRect(
        [[reply substringWithRange:[m rangeAtIndex:1]] doubleValue],
        [[reply substringWithRange:[m rangeAtIndex:2]] doubleValue], 1, 1);
    item.label = [[reply substringWithRange:[m rangeAtIndex:3]]
        stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    [out addObject:item];
  }
  NSRegularExpression *boardRe = [NSRegularExpression
      regularExpressionWithPattern:@"\\[BOARD\\s+([^\\]]+)\\]"
                           options:NSRegularExpressionCaseInsensitive
                             error:nil];
  NSTextCheckingResult *board =
      [boardRe firstMatchInString:reply options:0 range:NSMakeRange(0, reply.length)];
  if (board != nil) {
    BuddyCalloutItem *item = [BuddyCalloutItem new];
    item.kind = @"board";
    item.label = [reply substringWithRange:[board rangeAtIndex:1]];
    [out addObject:item];
  }
  return out;
}
