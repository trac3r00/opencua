#pragma once
#import "buddy-writing-field.h"

static NSArray *writing_dictionary(NSDictionary *field) {
  NSData *data = [NSData dataWithContentsOfFile:opencua_state_path(@"buddy/dictionary.json")];
  NSArray *manual = writing_words(data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil);
  NSMutableArray *words = [manual mutableCopy];
  [words addObjectsFromArray:writing_learned()];
  [words addObjectsFromArray:[field[@"context"] componentsSeparatedByCharactersInSet:
      NSCharacterSet.letterCharacterSet.invertedSet]];
  return words;
}

static NSString *writing_local(NSDictionary *field, NSArray<NSString *> *words, NSUInteger *back) {
  NSString *before = field[@"before"], *token = writing_token(before);
  NSString *suffix = writing_word(before, words);
  if (suffix.length) return suffix;
  if (token.length < 3 || token.length > 40) return nil;
  for (NSString *word in words)
    if ([word caseInsensitiveCompare:token] == NSOrderedSame) return nil;
  NSSpellChecker *checker = NSSpellChecker.sharedSpellChecker;
  NSRange range = NSMakeRange(before.length-token.length, token.length);
  NSString *language = writing_match(token, @"[가-힣]") ? @"ko" : checker.language;
  NSString *fix = [checker correctionForWordRange:range inString:before language:language inSpellDocumentWithTag:0];
  if (fix.length && ![fix isEqual:token] && writing_writable(field[@"element"], @"AXSelectedTextRange")) {
    *back = token.length;
    return fix;
  }
  NSArray *matches = [checker completionsForPartialWordRange:range inString:before
                                                    language:language inSpellDocumentWithTag:0];
  return writing_word(before, matches);
}

static NSTextField *writing_preview(NSString *suggestion, NSString *wrong) {
  NSTextField *label = [NSTextField labelWithString:@""];
  label.font = [NSFont systemFontOfSize:14];
  label.lineBreakMode = NSLineBreakByTruncatingTail;
  NSMutableAttributedString *line = [NSMutableAttributedString new];
  if (wrong.length) {
    [line appendAttributedString:[[NSAttributedString alloc] initWithString:wrong attributes:@{
      NSStrikethroughStyleAttributeName:@(NSUnderlineStyleSingle),
      NSForegroundColorAttributeName:[NSColor colorWithRed:1 green:0.65 blue:0.65 alpha:1]}]];
    [line appendAttributedString:[[NSAttributedString alloc] initWithString:@"  "]];
  }
  [line appendAttributedString:[[NSAttributedString alloc] initWithString:suggestion attributes:@{
    NSForegroundColorAttributeName:wrong.length ? [NSColor colorWithRed:0.48 green:0.96 blue:0.69 alpha:1]
                                               : [NSColor colorWithWhite:0.85 alpha:1]}]];
  [line addAttribute:NSFontAttributeName value:label.font range:NSMakeRange(0, line.length)];
  label.attributedStringValue = line;
  [label sizeToFit];
  return label;
}

static NSRect writing_position(NSRect caret, NSRect screen, CGFloat width, BOOL below) {
  CGFloat w = MIN(width, NSWidth(screen));
  CGFloat x = MIN(NSMaxX(screen)-w, MAX(NSMinX(screen), NSMaxX(caret)+2));
  CGFloat y = NSMidY(caret)-13;
  if (below || x < NSMaxX(caret)) {
    y = NSMinY(caret)-29;
    if (y < NSMinY(screen)) y = NSMaxY(caret)+3;
  }
  return NSMakeRect(x, MAX(NSMinY(screen), MIN(y, NSMaxY(screen)-26)), w, 26);
}

static NSView *writing_box(NSTextField *label) {
  NSView *box = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, NSWidth(label.frame)+16, 26)];
  box.wantsLayer = YES;
  box.layer.cornerRadius = 7;
  box.layer.backgroundColor = [NSColor colorWithWhite:0.12 alpha:0.95].CGColor;
  [label setFrameOrigin:NSMakePoint(8, floor((26-NSHeight(label.frame))/2))];
  [box addSubview:label];
  return box;
}

static BOOL writing_after_word(NSDictionary *field, NSDictionary *live, NSString *word) {
  for (NSString *key in @[@"element", @"window", @"pid", @"host", @"after"])
    if (![live[key] isEqual:field[key]]) return NO;
  NSString *prefix = [field[@"before"] stringByAppendingString:word];
  if (prefix.length > 1024) prefix = [prefix substringFromIndex:prefix.length-1024];
  return [live[@"location"] unsignedIntegerValue] == [field[@"location"] unsignedIntegerValue] + word.length &&
         [live[@"before"] isEqual:prefix];
}

@interface BuddyWriting : NSObject
@property(nonatomic, copy) BOOL (^busy)(void);
@property(nonatomic) CFMachPortRef tap;
@property(nonatomic, strong) NSPanel *panel;
@property(nonatomic, strong) NSTimer *pending;
@property(nonatomic, strong) NSTimer *guardTimer;
@property(nonatomic, copy) NSDictionary *target;
@property(nonatomic, copy) NSString *suggestion;
@property(nonatomic) NSUInteger back;
@property(nonatomic) NSUInteger revision;
- (void)cancel;
- (void)update;
@end

@implementation BuddyWriting
- (void)cancel {
  self.revision++;
  [self.pending invalidate];
  self.pending = nil;
  [self.guardTimer invalidate];
  self.guardTimer = nil;
  [writing_model() cancel];
  [self.panel orderOut:nil];
  self.panel.contentView = nil;
  self.target = nil;
  self.suggestion = nil;
}
- (void)show:(NSString *)text replacing:(NSUInteger)count field:(NSDictionary *)field {
  if (!text.length || self.busy() || ![field isEqual:writing_field(opencua_settings(), NO)]) return;
  NSRect caret = writing_caret(field);
  NSScreen *display = nil;
  for (NSScreen *screen in NSScreen.screens)
    if (NSIntersectsRect(screen.visibleFrame, caret)) display = screen;
  if (!display) return;
  NSString *before = field[@"before"];
  NSString *wrong = count ? [before substringFromIndex:before.length-count] : nil;
  NSTextField *label = writing_preview(text, wrong);
  CGFloat width = NSWidth(label.frame)+16;
  // Never let the accept key insert an invisible tail.
  if (width > MIN(560, NSWidth(display.visibleFrame))) return;
  NSRect frame = writing_position(caret, display.visibleFrame, width, count || [field[@"after"] length]);
  if (!self.panel) {
    self.panel = [[NSPanel alloc] initWithContentRect:frame
        styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:YES];
    self.panel.opaque = NO;
    self.panel.backgroundColor = NSColor.clearColor;
    self.panel.level = NSFloatingWindowLevel;
    self.panel.sharingType = NSWindowSharingNone;
    self.panel.ignoresMouseEvents = YES;
    self.panel.hidesOnDeactivate = NO;
    self.panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces|NSWindowCollectionBehaviorFullScreenAuxiliary;
  }
  self.panel.contentView = writing_box(label);
  [self.panel setFrame:frame display:YES];
  self.target = field;
  self.suggestion = text;
  self.back = count;
  [self.panel orderFrontRegardless];
  __weak BuddyWriting *weak = self;
  NSDate *expires = [NSDate dateWithTimeIntervalSinceNow:12];
  self.guardTimer = [NSTimer scheduledTimerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
    if (expires.timeIntervalSinceNow <= 0 || weak.busy() ||
        ![field isEqual:writing_field(opencua_settings(), NO)] || !NSEqualRects(caret, writing_caret(field)))
      [weak cancel];
  }];
}
- (void)suggest:(BOOL)space {
  NSDictionary *config = opencua_settings();
  if (self.busy() || !writing_enabled(config)) return;
  NSDictionary *field = writing_field(config, NO);
  NSString *before = field[@"before"];
  if (!before.length || (writing_token(before) && writing_match(field[@"after"], @"^[\\p{L}\\p{M}]"))) return;
  if (space && opencua_true(config, @"buddyWritingLearn") && [before hasSuffix:@" "])
    writing_learn(writing_token([before substringToIndex:before.length-1]));
  NSUInteger back = 0;
  NSString *local = writing_local(field, writing_dictionary(field), &back);
  BOOL useApple = ![config[@"buddyWritingModel"] isEqual:@"local"] && writing_model_available();
  if (local.length || !useApple) {
    [self show:local replacing:back field:field];
    return;
  }
  NSUInteger ticket = self.revision;
  [writing_model() complete:before after:field[@"after"] context:field[@"context"] reply:^(NSString *reply) {
    if (ticket != self.revision) return;
    [self show:writing_continuation(before, reply, field[@"after"]) replacing:0 field:field];
  }];
}
- (void)schedule:(BOOL)space {
  pid_t pid = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
  self.pending = [NSTimer scheduledTimerWithTimeInterval:0.24 repeats:NO block:^(NSTimer *timer) {
    self.pending = nil;
    if (pid == NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier) [self suggest:space];
  }];
}

// Never translate or retain keystrokes. A key merely invalidates the prior
// generation and schedules a bounded AX read after the editor settles.
static CGEventRef writing_event(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *ref) {
  BuddyWriting *owner = (__bridge BuddyWriting *)ref;
  if (type != kCGEventKeyDown) {
    if (owner.target || owner.pending || type != kCGEventScrollWheel) [owner cancel];
    return event;
  }
  CGEventFlags flags = CGEventGetFlags(event);
  int key = (int)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
  WritingAction action = writing_action(key, flags, owner.panel.visible && !owner.busy());
  NSDictionary *field = owner.target;
  NSString *text = owner.suggestion;
  NSUInteger back = owner.back;
  [owner cancel];
  if (action == WritingDismiss) return NULL;
  if (action == WritingWord || action == WritingLine) {
    if (!writing_insert(field, text, back, action)) return event;
    if (action == WritingWord && !back && writing_next(text).length < text.length) {
      NSString *rest = [text substringFromIndex:writing_next(text).length];
      NSUInteger ticket = owner.revision;
      dispatch_async(dispatch_get_main_queue(), ^{
        if (owner.revision != ticket) return;
        NSDictionary *live = writing_field(opencua_settings(), NO);
        if (writing_after_word(field, live, writing_next(text))) [owner show:rest replacing:0 field:live];
      });
    }
    return NULL;
  }
  if (key < 48 || key == 49 || key == 51) {
    if (!(flags & (kCGEventFlagMaskCommand|kCGEventFlagMaskControl|kCGEventFlagMaskAlternate)) &&
        !owner.busy()) [owner schedule:key == 49];
  }
  return event;
}

- (void)update {
  NSDictionary *config = opencua_settings();
  if (!opencua_true(config, @"buddyWritingLearn")) writingSeen = nil;
  BOOL enabled = writing_enabled(config) && AXIsProcessTrusted() && CGPreflightListenEventAccess();
  if (self.tap && (!enabled || !CGEventTapIsEnabled(self.tap))) {
    [self cancel];
    CFMachPortInvalidate(self.tap);
    CFRelease(self.tap);
    self.tap = NULL;
  }
  if (!enabled || self.tap) return;
  CGEventMask mask = CGEventMaskBit(kCGEventKeyDown)|CGEventMaskBit(kCGEventLeftMouseDown)|
                     CGEventMaskBit(kCGEventRightMouseDown)|CGEventMaskBit(kCGEventScrollWheel)|
                     CGEventMaskBit(kCGEventFlagsChanged);
  self.tap = CGEventTapCreate(kCGSessionEventTap, kCGTailAppendEventTap, kCGEventTapOptionDefault,
                             mask, writing_event, (__bridge void *)self);
  if (!self.tap) return;
  CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, self.tap, 0);
  CFRunLoopAddSource(CFRunLoopGetMain(), source, kCFRunLoopCommonModes);
  CFRelease(source);
}
@end
