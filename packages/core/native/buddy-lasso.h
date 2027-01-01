// buddy-lasso.h: Buddy's lasso (buddy-hud --lasso). A borderless,
// non-activating overlay over the display under the pointer, left out of screen
// captures. The person drags a rectangle and the helper prints it as one JSON
// line in global screen points with a top-left origin (what screencapture -R
// and parseLassoOutput in packages/core/src/buddy/assistant.ts take):
//   {"x":...,"y":...,"width":...,"height":...,"displayId":...}
// Escape, or a click without a drag, prints {"cancelled":true}; either way it
// exits 0. The overlay takes keyboard focus only while it is up, to hear
// Escape, because the person asked for it; it never activates the app, so the
// person's app is frontmost again the moment it closes.
#import <Cocoa/Cocoa.h>

static const CGFloat kLassoMinimumSide = 3;
static const unsigned short kEscapeKeyCode = 53;

@interface LassoPanel : NSPanel
@end

@implementation LassoPanel
- (BOOL)canBecomeKeyWindow {
  return YES;
}
@end

@interface LassoView : NSView
@property(nonatomic) NSPoint anchor;
@property(nonatomic) NSRect selection;
@property(nonatomic, copy) void (^finished)(NSRect selection, BOOL cancelled);
@end

static NSRect lasso_rect(NSPoint a, NSPoint b) {
  return NSMakeRect(MIN(a.x, b.x), MIN(a.y, b.y), fabs(a.x - b.x),
                    fabs(a.y - b.y));
}

static NSDictionary *lasso_label_attributes(void) {
  return @{
    NSFontAttributeName : [NSFont monospacedDigitSystemFontOfSize:11
                                                           weight:NSFontWeightMedium],
    NSForegroundColorAttributeName : NSColor.whiteColor,
  };
}

@implementation LassoView
- (BOOL)acceptsFirstResponder {
  return YES;
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
  (void)event;
  return YES;
}
- (void)resetCursorRects {
  [self addCursorRect:self.bounds cursor:NSCursor.crosshairCursor];
}
- (void)mouseMoved:(NSEvent *)event {
  (void)event;
  [NSCursor.crosshairCursor set];
}
- (NSPoint)pointOf:(NSEvent *)event {
  return [self convertPoint:event.locationInWindow fromView:nil];
}
- (void)mouseDown:(NSEvent *)event {
  self.anchor = [self pointOf:event];
  self.selection = NSZeroRect;
  [self setNeedsDisplay:YES];
}
- (void)mouseDragged:(NSEvent *)event {
  self.selection = lasso_rect(self.anchor, [self pointOf:event]);
  [self setNeedsDisplay:YES];
}
- (void)mouseUp:(NSEvent *)event {
  NSRect selection = lasso_rect(self.anchor, [self pointOf:event]);
  BOOL tooSmall = selection.size.width < kLassoMinimumSide ||
                  selection.size.height < kLassoMinimumSide;
  self.finished(selection, tooSmall);
}
- (void)keyDown:(NSEvent *)event {
  if (event.keyCode == kEscapeKeyCode) {
    self.finished(NSZeroRect, YES);
  }
}
- (void)cancelOperation:(id)sender {
  (void)sender;
  self.finished(NSZeroRect, YES);
}
- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  [[NSColor colorWithWhite:0 alpha:0.22] setFill];
  NSRectFill(self.bounds);
  NSRect selection = self.selection;
  if (NSIsEmptyRect(selection)) {
    return;
  }
  NSColor *accent = [NSColor colorWithRed:0.35 green:0.62 blue:1 alpha:1];
  [NSColor.clearColor setFill];
  NSRectFillUsingOperation(selection, NSCompositingOperationCopy);
  [[accent colorWithAlphaComponent:0.14] setFill];
  NSRectFillUsingOperation(selection, NSCompositingOperationSourceOver);
  NSBezierPath *edge =
      [NSBezierPath bezierPathWithRect:NSInsetRect(selection, 0.75, 0.75)];
  edge.lineWidth = 1.5;
  [accent setStroke];
  [edge stroke];
  NSString *size =
      [NSString stringWithFormat:@"%.0f × %.0f", selection.size.width,
                                 selection.size.height];
  NSSize text = [size sizeWithAttributes:lasso_label_attributes()];
  NSRect badge = NSMakeRect(NSMaxX(selection) - text.width - 12,
                            NSMinY(selection) - text.height - 10,
                            text.width + 12, text.height + 6);
  [[NSColor colorWithWhite:0.08 alpha:0.85] setFill];
  [[NSBezierPath bezierPathWithRoundedRect:badge xRadius:5 yRadius:5] fill];
  [size drawAtPoint:NSMakePoint(NSMinX(badge) + 6, NSMinY(badge) + 3)
      withAttributes:lasso_label_attributes()];
}
@end

// The selection in global screen points with a top-left origin. `selection` is
// in the overlay's view, whose origin is the origin of `screenFrame` (Cocoa
// points, bottom-left of the primary display, whose height flips the y axis).
static NSString *lasso_json(NSRect selection, NSRect screenFrame,
                            CGFloat primaryHeight, unsigned displayId) {
  CGFloat x = NSMinX(screenFrame) + NSMinX(selection);
  CGFloat top = primaryHeight - (NSMinY(screenFrame) + NSMaxY(selection));
  return [NSString
      stringWithFormat:@"{\"x\":%.1f,\"y\":%.1f,\"width\":%.1f,\"height\":%.1f,"
                       @"\"displayId\":%u}",
                       x, top, selection.size.width, selection.size.height,
                       displayId];
}

__attribute__((unused)) static int run_lasso(NSScreen *screen) {
  NSApplication *app = NSApplication.sharedApplication;
  app.activationPolicy = NSApplicationActivationPolicyAccessory;
  NSRect frame = screen.frame;
  LassoPanel *panel = [[LassoPanel alloc]
      initWithContentRect:frame
                styleMask:NSWindowStyleMaskBorderless |
                          NSWindowStyleMaskNonactivatingPanel
                  backing:NSBackingStoreBuffered
                    defer:NO];
  [panel setFrame:frame display:NO];
  panel.level = NSScreenSaverWindowLevel;
  panel.opaque = NO;
  panel.backgroundColor = NSColor.clearColor;
  panel.hasShadow = NO;
  panel.acceptsMouseMovedEvents = YES;
  panel.sharingType = NSWindowSharingNone;
  panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                             NSWindowCollectionBehaviorFullScreenAuxiliary |
                             NSWindowCollectionBehaviorStationary |
                             NSWindowCollectionBehaviorIgnoresCycle;
  LassoView *view = [[LassoView alloc]
      initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
  CGFloat primaryHeight = NSScreen.screens.firstObject.frame.size.height;
  unsigned displayId =
      [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
  view.finished = ^(NSRect selection, BOOL cancelled) {
    NSString *line = cancelled ? @"{\"cancelled\":true}"
                               : lasso_json(selection, frame, primaryHeight,
                                            displayId);
    printf("%s\n", line.UTF8String);
    fflush(stdout);
    exit(0);
  };
  panel.contentView = view;
  [panel makeKeyAndOrderFront:nil];
  [panel makeFirstResponder:view];
  [panel invalidateCursorRectsForView:view];
  [NSCursor.crosshairCursor set];
  [app run];
  return 0;
}
