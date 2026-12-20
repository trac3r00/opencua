#import <Cocoa/Cocoa.h>

static NSTimeInterval buddy_flight_duration(NSPoint start, NSPoint end) {
  return MIN(0.90, MAX(0.35, hypot(end.x - start.x, end.y - start.y) / 1500.0));
}

static NSPoint buddy_flight_position(NSPoint start, NSPoint end, NSTimeInterval elapsed) {
  CGFloat t = elapsed / buddy_flight_duration(start, end);
  if (t <= 0) return start;
  if (t >= 1) return end;
  CGFloat progress = t * t * (3 - 2 * t);
  return NSMakePoint(start.x + progress * (end.x - start.x), start.y + progress * (end.y - start.y));
}

@interface BuddyFollowCursorView : NSView
@property(nonatomic) CGFloat tiltAngle;
@property(nonatomic) CGFloat pulse;
@property(nonatomic) CGFloat idleFade;
@property(nonatomic) BOOL listening;
@end

static NSBezierPath *buddy_cua_arrow_path(void) {
  static NSBezierPath *path = nil;
  if (path != nil)
    return path;
  static const CGFloat v[8][6] = {
      {55, 30, 0, 0, -7, -2}, {43, 41, -1, -8, 0, 0}, {64, 98, 0, 0, 3, 8},
      {77, 99, -4, 7, 0, 0},  {86, 79, 0, 0, 2, -4},  {95, 70, -4, 2, 0, 0},
      {108, 63, 0, 0, 7, -4}, {107, 50, 7, 3, 0, 0},
  };
  path = [NSBezierPath bezierPath];
  path.lineJoinStyle = NSLineJoinStyleRound;
  path.lineCapStyle = NSLineCapStyleRound;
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

@implementation BuddyFollowCursorView
- (BOOL)isFlipped {
  return YES;
}
- (void)drawRect:(NSRect)dirty {
  (void)dirty;
  CGContextRef ctx = NSGraphicsContext.currentContext.CGContext;
  if (ctx == nil)
    return;
  CGContextSaveGState(ctx);

  CGFloat alpha = self.idleFade > 0.1 ? self.idleFade : 1.0;
  CGFloat r = self.listening ? 1.0 : 94.0 / 255.0;
  CGFloat g = self.listening ? 0.30 : 192.0 / 255.0;
  CGFloat b = self.listening ? 0.28 : 232.0 / 255.0;

  CGFloat scale = 17.0 / 128.0;
  CGContextTranslateCTM(ctx, 9.0, 8.0);
  CGContextRotateCTM(ctx, self.tiltAngle);
  CGContextScaleCTM(ctx, scale, scale);
  CGContextTranslateCTM(ctx, -45.0, -32.0);

  NSBezierPath *path = buddy_cua_arrow_path();
  CGFloat glowBoost =
      self.listening ? (1.3 + 0.9 * fabs(sin(self.pulse))) : 1.0;
  static const CGFloat glow[8][2] = {{44, 2.0}, {36, 2.4}, {29, 3.0}, {23, 3.8},
                                     {18, 4.8}, {14, 6.0}, {10, 7.5}, {7, 9.5}};
  for (int i = 0; i < 8; i++) {
    path.lineWidth = glow[i][0];
    [[NSColor colorWithSRGBRed:r
                         green:g
                          blue:b
                         alpha:fmin(1.0, glow[i][1] / 100.0 * glowBoost) *
                               alpha] setStroke];
    [path stroke];
  }

  [[NSColor colorWithSRGBRed:r green:g blue:b alpha:alpha] setFill];
  [path fill];

  path.lineWidth = 9.0;
  [[NSColor colorWithSRGBRed:r * 0.22 green:g * 0.22 blue:b * 0.22 alpha:alpha]
      setStroke];
  [path stroke];

  path.lineWidth = 5.0;
  [[NSColor colorWithSRGBRed:1.0 green:1.0 blue:1.0 alpha:alpha] setStroke];
  [path stroke];

  CGContextRestoreGState(ctx);
}
@end
