#import "buddy-strings.h"
#import <Cocoa/Cocoa.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/file.h>
#include <unistd.h>

#import "opencua-control.h"
#import "buddy-callout-view.h"

// Keep the full CLI array for edits, including shapes and unknown fields.
// A broken document is not an empty array: never overwrite it on a HUD edit.
static NSMutableArray *buddy_drawings(NSString *path) {
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (!data && [NSFileManager.defaultManager fileExistsAtPath:path]) return nil;
  if (!data.length) return [NSMutableArray new];
  id rows = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [rows isKindOfClass:NSArray.class] ? [rows mutableCopy] : nil;
}

static BOOL buddy_write_drawings(NSString *path, NSArray *rows) {
  if (!rows) return NO;
  NSFileManager *files = NSFileManager.defaultManager;
  [files createDirectoryAtPath:path.stringByDeletingLastPathComponent withIntermediateDirectories:YES
                    attributes:@{NSFilePosixPermissions: @0700} error:nil];
  NSData *json = [NSJSONSerialization dataWithJSONObject:rows options:0 error:nil];
  return [json writeToFile:path atomically:YES] &&
      [files setAttributes:@{NSFilePosixPermissions: @0600} ofItemAtPath:path error:nil];
}

static BOOL buddy_note_number(id value) {
  return [value isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)value) != CFBooleanGetTypeID() &&
      isfinite([value doubleValue]);
}

static BuddyCalloutItem *buddy_sticky(NSDictionary *row) {
  if (![row isKindOfClass:NSDictionary.class] || ![row[@"kind"] isEqual:@"sticky"] ||
      !opencua_string(row, @"id").length || ![row[@"points"] isKindOfClass:NSArray.class] ||
      ![row[@"points"] count] || !buddy_note_number(row[@"lineWidth"]) ||
      [row[@"lineWidth"] doubleValue] < 1 || [row[@"lineWidth"] doubleValue] > 48 ||
      !buddy_note_number(row[@"opacity"]) || [row[@"opacity"] doubleValue] < 0.1 ||
      [row[@"opacity"] doubleValue] > 1 || !opencua_string(row, @"createdAt").length) return nil;
  NSString *color = opencua_string(row, @"color");
  NSString *text = [opencua_string(row, @"text")
      stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (!text.length || ![color rangeOfString:@"^#([0-9a-fA-F]{3}){1,2}$"
                                    options:NSRegularExpressionSearch].length) return nil;
  for (NSDictionary *point in row[@"points"])
    if (![point isKindOfClass:NSDictionary.class] || !buddy_note_number(point[@"x"]) ||
        !buddy_note_number(point[@"y"])) return nil;
  NSDictionary *point = [row[@"points"] firstObject];
  BuddyCalloutItem *item = [BuddyCalloutItem new];
  item.kind = @"note";
  item.rect = NSMakeRect([point[@"x"] doubleValue], [point[@"y"] doubleValue], 1, 1);
  item.label = text;
  item.drawing = row;
  return item;
}

static NSArray<BuddyCalloutItem *> *buddy_read_notes(NSString *path) {
  NSMutableArray *notes = [NSMutableArray new];
  for (NSDictionary *row in buddy_drawings(path)) {
    BuddyCalloutItem *item = buddy_sticky(row);
    if (item) [notes addObject:item];
  }
  return notes;
}

static NSDictionary *buddy_note_point(NSPoint p) {
  return @{@"x": @(p.x), @"y": @(p.y)};
}

static const NSUInteger kBuddyAgentNoteLimit = 12;

static BOOL buddy_add_notes(NSString *path, NSArray<BuddyCalloutItem *> *items) {
  NSMutableArray *rows = buddy_drawings(path);
  if (!rows) return NO;
  for (BuddyCalloutItem *item in items) {
    NSString *text = [item.label stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (![item.kind isEqual:@"note"] || !text.length) continue;
    NSString *suffix = [NSUUID.UUID.UUIDString.lowercaseString substringToIndex:8];
    [rows addObject:@{@"id": [@"drw_" stringByAppendingString:suffix], @"kind": @"sticky",
                      @"color": @"#fff3a0", @"lineWidth": @3, @"opacity": @1,
                      @"points": @[buddy_note_point(item.rect.origin)], @"text": text,
                      @"createdAt": opencua_now_iso(), @"source": @"buddy"}];
  }
  // Both writers append in creation order. Dragging a note edits it in place.
  NSUInteger kept = 0;
  for (NSUInteger i = rows.count; i > 0; i--) {
    NSDictionary *row = rows[i - 1];
    if (![row isKindOfClass:NSDictionary.class] || ![row[@"source"] isEqual:@"buddy"] ||
        !buddy_sticky(row)) continue;
    if (++kept > kBuddyAgentNoteLimit) [rows removeObjectAtIndex:i - 1];
  }
  return buddy_write_drawings(path, rows);
}

// Re-read at mouse-up, not mouse-down: the CLI may have added or removed items.
// No position means dismiss; no ID means clear only valid sticky notes.
static BOOL buddy_edit_note(NSString *path, NSString *identifier, const NSPoint *position) {
  NSMutableArray *rows = buddy_drawings(path);
  BOOL changed = NO;
  for (NSInteger i = (NSInteger)rows.count - 1; i >= 0; i--) {
    NSDictionary *row = rows[i];
    if (!buddy_sticky(row) || (identifier && ![row[@"id"] isEqual:identifier])) continue;
    if (position) {
      NSMutableDictionary *edited = row.mutableCopy;
      NSMutableArray *points = [row[@"points"] mutableCopy];
      points[0] = buddy_note_point(*position);
      edited[@"points"] = points;
      rows[i] = edited;
    } else {
      [rows removeObjectAtIndex:i];
    }
    changed = YES;
    if (identifier) break;
  }
  return changed && buddy_write_drawings(path, rows);
}

@interface DrawPanel : NSPanel
@end

@implementation DrawPanel
- (BOOL)canBecomeKeyWindow {
  return YES;
}
- (BOOL)canBecomeMainWindow {
  return YES;
}
@end

@interface DrawStroke : NSObject
@property(nonatomic, strong) NSMutableArray<NSValue *> *points;
@property(nonatomic, strong) NSColor *color;
@property(nonatomic) CGFloat lineWidth;
@end

@implementation DrawStroke
@end

typedef NS_ENUM(NSInteger, DrawToolButton) {
  DrawToolNone = -1,
  DrawToolModeSelect = 0,
  DrawToolModeDraw = 1,
  DrawToolColorRed = 2,
  DrawToolColorBlue = 3,
  DrawToolColorYellow = 4,
  DrawToolColorGreen = 5,
  DrawToolUndo = 6,
  DrawToolClear = 7,
  DrawToolAskBuddy = 8,
  DrawToolClose = 9,
};

@interface LiveDrawView : NSView
@property(nonatomic, strong) NSMutableArray<DrawStroke *> *strokes;
@property(nonatomic, strong) DrawStroke *currentStroke;
@property(nonatomic) BOOL selectMode;
@property(nonatomic) NSPoint selectionAnchor;
@property(nonatomic) NSRect selectionRect;
@property(nonatomic) BOOL draggingSelection;
@property(nonatomic) NSInteger selectedColorIndex;
@property(nonatomic) DrawToolButton hoveredTool;
@property(nonatomic, copy) void (^onClose)(void);
@property(nonatomic, copy) void (^onAskBuddy)(void);
- (NSRect)toolbarRect;
- (NSRect)rectForTool:(DrawToolButton)tool;
- (DrawToolButton)toolAt:(NSPoint)point;
- (NSRect)strokeBounds;
- (NSRect)combinedContentBounds;
- (void)clearStrokes;
- (void)undoStroke;
- (void)closeOverlay;
- (void)askBuddyWithDrawing;
@end

static NSColor *draw_palette_color(NSInteger index) {
  switch (index) {
  case 1:
    return [NSColor colorWithSRGBRed:94.0 / 255.0
                               green:192.0 / 255.0
                                blue:232.0 / 255.0
                               alpha:0.95];
  case 2:
    return [NSColor colorWithSRGBRed:1.0 green:0.84 blue:0.04 alpha:0.95];
  case 3:
    return [NSColor colorWithSRGBRed:0.19 green:0.82 blue:0.35 alpha:0.95];
  default:
    return [NSColor colorWithSRGBRed:1.0 green:0.27 blue:0.23 alpha:0.95];
  }
}

static NSRect draw_rect_between(NSPoint a, NSPoint b) {
  return NSMakeRect(MIN(a.x, b.x), MIN(a.y, b.y), fabs(a.x - b.x),
                    fabs(a.y - b.y));
}

static BOOL draw_has_selection(NSRect selection) {
  return selection.size.width >= 4 && selection.size.height >= 4;
}

// View bounds and content are flipped (y down); displayOrigin is in global
// Quartz points, also y down. Selection takes precedence over all strokes.
typedef struct {
  NSRect local;
  CGRect global;
} DrawCaptureGeometry;

static DrawCaptureGeometry draw_capture_geometry(NSRect viewBounds,
                                                 NSRect selection,
                                                 NSRect strokeBounds,
                                                 CGPoint displayOrigin) {
  NSRect local = draw_has_selection(selection) ? selection : strokeBounds;
  if (NSIsEmptyRect(local))
    local = viewBounds;
  local = NSIntersectionRect(local, viewBounds);
  if (NSIsEmptyRect(local))
    return (DrawCaptureGeometry){NSZeroRect, CGRectZero};
  return (DrawCaptureGeometry){
    local, CGRectMake(displayOrigin.x + NSMinX(local) - NSMinX(viewBounds),
                      displayOrigin.y + NSMinY(local) - NSMinY(viewBounds),
                      NSWidth(local), NSHeight(local)),
  };
}

static void draw_render_strokes(NSArray<DrawStroke *> *strokes) {
  for (DrawStroke *stroke in strokes) {
    if (stroke.points.count == 0)
      continue;
    if (stroke.points.count == 1) {
      NSPoint p = stroke.points[0].pointValue;
      CGFloat radius = stroke.lineWidth / 2;
      [stroke.color setFill];
      [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(
          p.x - radius, p.y - radius, stroke.lineWidth, stroke.lineWidth)] fill];
      continue;
    }
    [stroke.color setStroke];
    NSBezierPath *path = [NSBezierPath bezierPath];
    path.lineWidth = stroke.lineWidth;
    path.lineCapStyle = NSLineCapStyleRound;
    path.lineJoinStyle = NSLineJoinStyleRound;
    [path moveToPoint:stroke.points[0].pointValue];
    for (NSUInteger i = 1; i < stroke.points.count; i++)
      [path lineToPoint:stroke.points[i].pointValue];
    [path stroke];
  }
}

@implementation LiveDrawView
- (instancetype)initWithFrame:(NSRect)frame {
  self = [super initWithFrame:frame];
  if (self != nil) {
    _strokes = [NSMutableArray new];
    _selectMode = NO;
    _selectionRect = NSZeroRect;
    _selectedColorIndex = 0;
    _hoveredTool = DrawToolNone;
  }
  return self;
}
- (BOOL)isFlipped {
  return YES;
}
- (BOOL)acceptsFirstResponder {
  return YES;
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  (void)event;
  return YES;
}
- (NSRect)toolbarRect {
  CGFloat w = 556;
  CGFloat h = 42;
  return NSMakeRect((self.bounds.size.width - w) / 2, 46, w, h);
}
- (NSRect)rectForTool:(DrawToolButton)tool {
  NSRect bar = [self toolbarRect];
  CGFloat x = NSMinX(bar) + 12;
  CGFloat cy = NSMidY(bar);
  if (tool == DrawToolModeSelect)
    return NSMakeRect(x, cy - 13, 60, 26);
  if (tool == DrawToolModeDraw)
    return NSMakeRect(x + 64, cy - 13, 56, 26);
  CGFloat colorX = x + 132;
  if (tool >= DrawToolColorRed && tool <= DrawToolColorGreen) {
    NSInteger idx = tool - DrawToolColorRed;
    return NSMakeRect(colorX + (CGFloat)idx * 26, cy - 10, 20, 20);
  }
  CGFloat btnX = colorX + 4 * 26 + 10;
  if (tool == DrawToolUndo)
    return NSMakeRect(btnX, cy - 13, 58, 26);
  if (tool == DrawToolClear)
    return NSMakeRect(btnX + 64, cy - 13, 58, 26);
  if (tool == DrawToolAskBuddy)
    return NSMakeRect(btnX + 128, cy - 13, 102, 26);
  if (tool == DrawToolClose)
    return NSMakeRect(btnX + 236, cy - 13, 30, 26);
  return NSZeroRect;
}
- (DrawToolButton)toolAt:(NSPoint)point {
  for (NSInteger raw = DrawToolModeSelect; raw <= DrawToolClose; raw++) {
    DrawToolButton t = (DrawToolButton)raw;
    if (NSPointInRect(point, [self rectForTool:t]))
      return t;
  }
  return DrawToolNone;
}
- (NSRect)strokeBounds {
  NSRect acc = NSZeroRect;
  for (DrawStroke *stroke in self.strokes) {
    for (NSValue *v in stroke.points) {
      NSPoint p = v.pointValue;
      NSRect pr = NSMakeRect(p.x - 16, p.y - 16, 32, 32);
      acc = NSUnionRect(acc, pr);
    }
  }
  return acc;
}
- (NSRect)combinedContentBounds {
  NSRect strokes = [self strokeBounds];
  if (!draw_has_selection(self.selectionRect) && NSIsEmptyRect(strokes))
    return NSZeroRect;
  return draw_capture_geometry(self.bounds, self.selectionRect, strokes,
                               CGPointZero).local;
}
- (void)clearStrokes {
  self.currentStroke = nil;
  self.draggingSelection = NO;
  self.selectionRect = NSZeroRect;
  [self.strokes removeAllObjects];
  [self setNeedsDisplay:YES];
}
- (void)undoStroke {
  self.currentStroke = nil;
  if (self.strokes.count > 0) {
    [self.strokes removeLastObject];
    [self setNeedsDisplay:YES];
  } else if (!NSIsEmptyRect(self.selectionRect)) {
    self.selectionRect = NSZeroRect;
    [self setNeedsDisplay:YES];
  }
}
- (void)closeOverlay {
  if (self.onClose != nil) {
    self.onClose();
  } else {
    [NSApp terminate:nil];
  }
}
- (void)askBuddyWithDrawing {
  if (self.onAskBuddy != nil) {
    self.onAskBuddy();
  } else {
    [self closeOverlay];
  }
}
- (void)mouseMoved:(NSEvent *)event {
  NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
  DrawToolButton hov = [self toolAt:pt];
  if (hov != self.hoveredTool) {
    self.hoveredTool = hov;
    [self setNeedsDisplay:YES];
  }
  if (self.selectMode && !NSPointInRect(pt, [self toolbarRect])) {
    [NSCursor.crosshairCursor set];
  } else {
    [NSCursor.arrowCursor set];
  }
}
- (void)mouseDown:(NSEvent *)event {
  NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
  DrawToolButton tool = [self toolAt:pt];
  if (tool != DrawToolNone) {
    if (tool == DrawToolModeSelect) {
      self.selectMode = YES;
      [self setNeedsDisplay:YES];
    } else if (tool == DrawToolModeDraw) {
      self.selectMode = NO;
      [self setNeedsDisplay:YES];
    } else if (tool >= DrawToolColorRed && tool <= DrawToolColorGreen) {
      self.selectMode = NO;
      self.selectedColorIndex = (NSInteger)(tool - DrawToolColorRed);
      [self setNeedsDisplay:YES];
    } else if (tool == DrawToolUndo) {
      [self undoStroke];
    } else if (tool == DrawToolClear) {
      [self clearStrokes];
    } else if (tool == DrawToolAskBuddy) {
      [self askBuddyWithDrawing];
    } else if (tool == DrawToolClose) {
      [self closeOverlay];
    }
    return;
  }
  if (NSPointInRect(pt, [self toolbarRect]))
    return;
  if (self.selectMode) {
    self.draggingSelection = YES;
    self.selectionAnchor = pt;
    self.selectionRect = NSZeroRect;
    [self setNeedsDisplay:YES];
    return;
  }
  DrawStroke *s = [DrawStroke new];
  s.color = draw_palette_color(self.selectedColorIndex);
  s.lineWidth = 4.0;
  s.points = [NSMutableArray arrayWithObject:[NSValue valueWithPoint:pt]];
  self.currentStroke = s;
  [self.strokes addObject:s];
  [self setNeedsDisplay:YES];
}
- (void)mouseDragged:(NSEvent *)event {
  NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
  if (self.draggingSelection) {
    self.selectionRect = draw_rect_between(self.selectionAnchor, pt);
    [self setNeedsDisplay:YES];
    return;
  }
  if (self.currentStroke == nil)
    return;
  [self.currentStroke.points addObject:[NSValue valueWithPoint:pt]];
  [self setNeedsDisplay:YES];
}
- (void)mouseUp:(NSEvent *)event {
  if (self.draggingSelection) {
    self.draggingSelection = NO;
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    NSRect selection = draw_rect_between(self.selectionAnchor, pt);
    self.selectionRect = draw_has_selection(selection) ? selection : NSZeroRect;
    [self setNeedsDisplay:YES];
    return;
  }
  self.currentStroke = nil;
}
- (void)rightMouseDown:(NSEvent *)event {
  (void)event;
  [self closeOverlay];
}
- (void)keyDown:(NSEvent *)event {
  if (event.keyCode == 53) {
    [self closeOverlay];
    return;
  }
  NSString *chars = event.charactersIgnoringModifiers.lowercaseString;
  if ([chars isEqualToString:@"s"]) {
    self.selectMode = YES;
    [self setNeedsDisplay:YES];
  } else if ([chars isEqualToString:@"d"]) {
    self.selectMode = NO;
    [self setNeedsDisplay:YES];
  } else if ([chars isEqualToString:@"c"]) {
    [self clearStrokes];
  } else if ([chars isEqualToString:@"z"]) {
    [self undoStroke];
  }
}
- (void)cancelOperation:(id)sender {
  (void)sender;
  [self closeOverlay];
}
- (void)drawPillButton:(DrawToolButton)tool
                 title:(NSString *)title
               primary:(BOOL)primary
                active:(BOOL)active {
  NSRect r = [self rectForTool:tool];
  BOOL hov = (self.hoveredTool == tool);
  NSColor *bg = primary
                    ? [NSColor colorWithRed:0.23
                                      green:0.51
                                       blue:0.96
                                      alpha:hov ? 1.0 : 0.90]
                    : active ? [NSColor colorWithSRGBRed:94.0 / 255.0
                                                   green:192.0 / 255.0
                                                    blue:232.0 / 255.0
                                                   alpha:0.32]
                             : [NSColor colorWithWhite:1.0
                                                 alpha:hov ? 0.22 : 0.10];
  [bg setFill];
  NSBezierPath *p = [NSBezierPath bezierPathWithRoundedRect:r
                                                    xRadius:8
                                                    yRadius:8];
  [p fill];
  if (active && !primary) {
    [[NSColor colorWithSRGBRed:94.0 / 255.0
                         green:192.0 / 255.0
                          blue:232.0 / 255.0
                         alpha:0.85] setStroke];
    p.lineWidth = 1.0;
    [p stroke];
  }
  NSDictionary *attrs = @{
    NSFontAttributeName : [NSFont systemFontOfSize:12
                                            weight:active || primary
                                                       ? NSFontWeightSemibold
                                                       : NSFontWeightMedium],
    NSForegroundColorAttributeName : NSColor.whiteColor,
  };
  NSSize sz = [title sizeWithAttributes:attrs];
  [title drawAtPoint:NSMakePoint(NSMidX(r) - sz.width / 2,
                                 NSMidY(r) - sz.height / 2)
      withAttributes:attrs];
}
- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  BOOL hasSel = draw_has_selection(self.selectionRect);
  if (hasSel) {
    [[NSColor colorWithWhite:0 alpha:0.22] setFill];
    NSRectFill(self.bounds);
    [NSColor.clearColor setFill];
    NSRectFillUsingOperation(self.selectionRect, NSCompositingOperationCopy);
  } else {
    [[NSColor colorWithWhite:0 alpha:0.04] setFill];
    NSRectFill(self.bounds);
  }

  if (hasSel) {
    NSColor *accent = [NSColor colorWithSRGBRed:94.0 / 255.0
                                          green:192.0 / 255.0
                                           blue:232.0 / 255.0
                                          alpha:1.0];
    [[accent colorWithAlphaComponent:0.12] setFill];
    NSRectFillUsingOperation(self.selectionRect,
                             NSCompositingOperationSourceOver);
    NSBezierPath *edge = [NSBezierPath
        bezierPathWithRoundedRect:NSInsetRect(self.selectionRect, 1, 1)
                          xRadius:6
                          yRadius:6];
    edge.lineWidth = 2.0;
    [accent setStroke];
    [edge stroke];
    NSString *szText =
        [NSString stringWithFormat:@"%.0f × %.0f",
                                   self.selectionRect.size.width,
                                   self.selectionRect.size.height];
    NSDictionary *bAttrs = @{
      NSFontAttributeName :
          [NSFont monospacedDigitSystemFontOfSize:11
                                           weight:NSFontWeightMedium],
      NSForegroundColorAttributeName : NSColor.whiteColor,
    };
    NSSize tSz = [szText sizeWithAttributes:bAttrs];
    CGFloat bx = NSMaxX(self.selectionRect) - tSz.width - 12;
    CGFloat by = NSMinY(self.selectionRect) - tSz.height - 10;
    if (by < 8) by = NSMaxY(self.selectionRect) + 6;
    NSRect badge = NSMakeRect(bx, by, tSz.width + 12, tSz.height + 6);
    [[NSColor colorWithWhite:0.08 alpha:0.88] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:badge xRadius:5 yRadius:5] fill];
    [szText drawAtPoint:NSMakePoint(NSMinX(badge) + 6, NSMinY(badge) + 3)
         withAttributes:bAttrs];
  }

  draw_render_strokes(self.strokes);

  NSRect bar = [self toolbarRect];
  [[NSColor colorWithRed:0.06 green:0.065 blue:0.085 alpha:0.94] setFill];
  NSBezierPath *barPath =
      [NSBezierPath bezierPathWithRoundedRect:bar xRadius:14 yRadius:14];
  [barPath fill];
  [[NSColor colorWithWhite:1 alpha:0.15] setStroke];
  barPath.lineWidth = 1;
  [barPath stroke];

  [self drawPillButton:DrawToolModeSelect
                 title:buddy_t(@"Select")
               primary:NO
                active:self.selectMode];
  [self drawPillButton:DrawToolModeDraw
                 title:buddy_t(@"Draw")
               primary:NO
                active:!self.selectMode];

  for (NSInteger i = 0; i < 4; i++) {
    NSRect sr = [self rectForTool:(DrawToolButton)(DrawToolColorRed + i)];
    [draw_palette_color(i) setFill];
    [[NSBezierPath bezierPathWithOvalInRect:NSInsetRect(sr, 2, 2)] fill];
    if (!self.selectMode && self.selectedColorIndex == i) {
      [NSColor.whiteColor setStroke];
      NSBezierPath *ring = [NSBezierPath bezierPathWithOvalInRect:sr];
      ring.lineWidth = 2;
      [ring stroke];
    }
  }

  [self drawPillButton:DrawToolUndo title:buddy_t(@"Undo") primary:NO active:NO];
  [self drawPillButton:DrawToolClear title:buddy_t(@"Clear") primary:NO active:NO];
  [self drawPillButton:DrawToolAskBuddy title:buddy_t(@"Ask Buddy") primary:YES active:NO];
  [self drawPillButton:DrawToolClose title:@"×" primary:NO active:NO];
}
@end

static NSData *draw_capture_png(DrawCaptureGeometry geometry,
                                NSArray<DrawStroke *> *strokes,
                                NSString *rawPath) {
  // screencapture takes whole points. Trim the enclosing request at the
  // bitmap's actual pixel density, which need not be 1x on this display.
  CGRect request = CGRectIntegral(geometry.global);
  NSString *region = [NSString
      stringWithFormat:@"%.0f,%.0f,%.0f,%.0f", request.origin.x, request.origin.y,
                       request.size.width, request.size.height];
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/sbin/screencapture"];
  task.arguments = @[ @"-x", @"-R", region, @"-t", @"png", rawPath ];
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  task.standardOutput = NSFileHandle.fileHandleWithNullDevice;
  NSError *error = nil;
  if (![task launchAndReturnError:&error]) {
    opencua_hud_log(@"lasso capture could not launch: %@", error);
    return nil;
  }
  [task waitUntilExit];
  NSData *raw = task.terminationStatus == 0
                    ? [NSData dataWithContentsOfFile:rawPath]
                    : nil;
  if (unlink(rawPath.fileSystemRepresentation) != 0 && errno != ENOENT) {
    opencua_hud_log(@"lasso could not remove raw screenshot: %@", rawPath);
    return nil;
  }
  if (raw == nil) {
    opencua_hud_log(@"lasso capture produced no screenshot (status %d)",
                    task.terminationStatus);
    return nil;
  }
  NSBitmapImageRep *source = [NSBitmapImageRep imageRepWithData:raw];
  CGImageRef image = source.CGImage;
  if (image == NULL)
    return nil;
  CGFloat sx = CGImageGetWidth(image) / request.size.width;
  CGFloat sy = CGImageGetHeight(image) / request.size.height;
  CGFloat x = (geometry.global.origin.x - request.origin.x) * sx;
  CGFloat y = (geometry.global.origin.y - request.origin.y) * sy;
  CGRect pixels = CGRectIntegral(
      CGRectMake(x, y, geometry.global.size.width * sx,
                 geometry.global.size.height * sy));
  pixels = CGRectIntersection(
      pixels, CGRectMake(0, 0, CGImageGetWidth(image), CGImageGetHeight(image)));
  if (CGRectIsEmpty(pixels))
    return nil;
  CGImageRef crop = CGImageCreateWithImageInRect(image, pixels);
  if (crop == NULL)
    return nil;

  size_t w = CGImageGetWidth(crop);
  size_t h = CGImageGetHeight(crop);
  CGColorSpaceRef colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef bitmap = CGBitmapContextCreate(
      NULL, w, h, 8, 0, colorSpace, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  CGColorSpaceRelease(colorSpace);
  if (bitmap == NULL) {
    CGImageRelease(crop);
    return nil;
  }
  CGContextDrawImage(bitmap, CGRectMake(0, 0, w, h), crop);
  CGImageRelease(crop);

  // Draw in the same top-left view coordinates as the interactive overlay.
  CGContextTranslateCTM(bitmap, x - pixels.origin.x, h - y + pixels.origin.y);
  CGContextScaleCTM(bitmap, sx, -sy);
  CGContextTranslateCTM(bitmap, -NSMinX(geometry.local), -NSMinY(geometry.local));
  CGContextClipToRect(bitmap, NSRectToCGRect(geometry.local));
  [NSGraphicsContext saveGraphicsState];
  NSGraphicsContext.currentContext =
      [NSGraphicsContext graphicsContextWithCGContext:bitmap flipped:YES];
  draw_render_strokes(strokes);
  [NSGraphicsContext restoreGraphicsState];

  CGImageRef composite = CGBitmapContextCreateImage(bitmap);
  CGContextRelease(bitmap);
  if (composite == NULL)
    return nil;
  NSBitmapImageRep *output = [[NSBitmapImageRep alloc] initWithCGImage:composite];
  CGImageRelease(composite);
  return [output representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
}

static int run_live_draw(NSScreen *screen) {
  NSApplication *app = NSApplication.sharedApplication;
  app.activationPolicy = NSApplicationActivationPolicyAccessory;

  NSString *buddyDirPath = opencua_state_path(@"buddy");
  [NSFileManager.defaultManager createDirectoryAtPath:buddyDirPath
                          withIntermediateDirectories:YES
                                           attributes:@{NSFilePosixPermissions : @0700}
                                                error:nil];
  NSString *lockPath = [buddyDirPath stringByAppendingPathComponent:@".draw.lock"];
  int lockFd = open(lockPath.fileSystemRepresentation, O_CREAT | O_RDWR, 0600);
  if (lockFd < 0)
    return 0;
  if (flock(lockFd, LOCK_EX | LOCK_NB) != 0) {
    close(lockFd);
    return 0;
  }
  NSString *pendingPath =
      [buddyDirPath stringByAppendingPathComponent:@"pending-context.json"];
  if (unlink(pendingPath.fileSystemRepresentation) != 0 && errno != ENOENT) {
    opencua_hud_log(@"lasso could not clear previous pending context: %@",
                    pendingPath);
    close(lockFd);
    return 1;
  }

  NSRect screenFrame = screen.frame;
  DrawPanel *win = [[DrawPanel alloc]
      initWithContentRect:screenFrame
                styleMask:NSWindowStyleMaskBorderless |
                          NSWindowStyleMaskNonactivatingPanel
                  backing:NSBackingStoreBuffered
                    defer:NO];
  [win setFrame:screenFrame display:NO];
  win.level = NSScreenSaverWindowLevel;
  win.opaque = NO;
  win.backgroundColor = NSColor.clearColor;
  win.hasShadow = NO;
  win.sharingType = NSWindowSharingNone;
  win.acceptsMouseMovedEvents = YES;
  win.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                           NSWindowCollectionBehaviorFullScreenAuxiliary |
                           NSWindowCollectionBehaviorStationary;

  LiveDrawView *view = [[LiveDrawView alloc]
      initWithFrame:NSMakeRect(0, 0, NSWidth(screenFrame), NSHeight(screenFrame))];
  __block id localMonitor = nil;
  __block BOOL capturing = NO;
  __block BOOL cancelledDuringCapture = NO;
  void (^finish)(BOOL cancelled) = ^(BOOL cancelled) {
    if (capturing) {
      cancelledDuringCapture = YES;
      return;
    }
    if (localMonitor != nil) {
      [NSEvent removeMonitor:localMonitor];
      localMonitor = nil;
    }
    if (cancelled) {
      printf("{\"cancelled\":true}\n");
      fflush(stdout);
    }
    [win orderOut:nil];
    [NSApp terminate:nil];
  };
  view.onClose = ^{
    finish(YES);
  };
  __weak LiveDrawView *weakView = view;
  CGDirectDisplayID displayId =
      [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
  view.onAskBuddy = ^{
    if (capturing)
      return;
    LiveDrawView *strongView = weakView;
    if (strongView == nil) {
      finish(YES);
      return;
    }
    DrawCaptureGeometry geometry = draw_capture_geometry(
        strongView.bounds, strongView.selectionRect, strongView.strokeBounds,
        CGDisplayBounds(displayId).origin);
    if (CGRectIsEmpty(geometry.global)) {
      finish(YES);
      return;
    }
    NSArray<DrawStroke *> *strokes = [strongView.strokes copy];
    NSUInteger strokeCount = strokes.count;
    CGRect region = geometry.global;
    NSString *label = nil;
    if (draw_has_selection(strongView.selectionRect)) {
      label = [NSString stringWithFormat:buddy_t(@"Lasso %.0f×%.0f"), region.size.width,
                                         region.size.height];
    } else if (strokeCount > 0) {
      label = [NSString stringWithFormat:buddy_t(@"Lasso (%lu strokes)"),
                                         (unsigned long)strokeCount];
    } else {
      label = buddy_t(@"Lasso screen");
    }
    NSString *uuid = NSUUID.UUID.UUIDString;
    NSString *rawPath = [buddyDirPath stringByAppendingPathComponent:
        [NSString stringWithFormat:@".lasso-%@.png", uuid]];
    NSString *outPng = [buddyDirPath stringByAppendingPathComponent:
        [NSString stringWithFormat:@"lasso-%@.png", uuid]];
    capturing = YES;
    [win orderOut:nil];
    NSData *png = CGPreflightScreenCaptureAccess() ? draw_capture_png(geometry, strokes, rawPath) : nil;
    capturing = NO;
    if (cancelledDuringCapture || png.length == 0) {
      if (!cancelledDuringCapture)
        opencua_hud_log(@"lasso could not produce a capture PNG");
      finish(YES);
      return;
    }
    NSError *writeError = nil;
    if (![png writeToFile:outPng options:NSDataWritingAtomic error:&writeError]) {
      opencua_hud_log(@"lasso could not write attachment: %@", writeError);
      finish(YES);
      return;
    }
    NSDictionary *selJson = @{
      @"x" : @(region.origin.x),
      @"y" : @(region.origin.y),
      @"width" : @(region.size.width),
      @"height" : @(region.size.height),
      @"displayId" : @(displayId),
    };
    if (!opencua_write_json(pendingPath, @{
          @"kind" : @"lasso",
          @"imagePath" : outPng,
          @"label" : label,
          @"selection" : selJson,
          @"capturedAt" : opencua_now_iso(),
        })) {
      opencua_hud_log(@"lasso could not publish pending context: %@", pendingPath);
      if (unlink(outPng.fileSystemRepresentation) != 0)
        opencua_hud_log(@"lasso could not remove unpublished attachment: %@", outPng);
      finish(YES);
      return;
    }
    printf("{\"x\":%.1f,\"y\":%.1f,\"width\":%.1f,\"height\":%.1f,\"displayId\":%u}\n",
           region.origin.x, region.origin.y, region.size.width, region.size.height,
           displayId);
    fflush(stdout);
    finish(NO);
  };
  win.contentView = view;

  localMonitor = [NSEvent
      addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown
                                   handler:^NSEvent *(NSEvent *event) {
                                     if (event.keyCode == 53) {
                                       finish(YES);
                                       return nil;
                                     }
                                     if (event.keyCode == 36) {
                                       [view askBuddyWithDrawing];
                                       return nil;
                                     }
                                     NSString *ch =
                                         event.charactersIgnoringModifiers.lowercaseString;
                                     if ([ch isEqualToString:@"s"]) {
                                       view.selectMode = YES;
                                       [view setNeedsDisplay:YES];
                                       return nil;
                                     }
                                     if ([ch isEqualToString:@"d"]) {
                                       view.selectMode = NO;
                                       [view setNeedsDisplay:YES];
                                       return nil;
                                     }
                                     if ([ch isEqualToString:@"c"]) {
                                       [view clearStrokes];
                                       return nil;
                                     }
                                     if ([ch isEqualToString:@"z"]) {
                                       [view undoStroke];
                                       return nil;
                                     }
                                     return event;
                                   }];

  [NSTimer scheduledTimerWithTimeInterval:1.0 / 30.0
                                  repeats:YES
                                    block:^(NSTimer *timer) {
                                      (void)timer;
                                      if (CGEventSourceKeyState(
                                              kCGEventSourceStateCombinedSessionState,
                                              53)) {
                                        finish(YES);
                                      }
                                    }];

  signal(SIGTERM, SIG_IGN);
  dispatch_source_t term = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
  dispatch_source_set_event_handler(term, ^{
    finish(YES);
  });
  dispatch_resume(term);

  [win makeKeyAndOrderFront:nil];
  [win makeFirstResponder:view];
  [app run];
  return 0;
}
