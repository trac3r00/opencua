#pragma once
#import "buddy-writing.h"

// AX only. No clipboard, synthetic input, focus change, or whole-document write.
static id writing_attr(id target, NSString *key) {
  if (!target || CFGetTypeID((__bridge CFTypeRef)target) != AXUIElementGetTypeID()) return nil;
  CFTypeRef value = NULL;
  AXUIElementCopyAttributeValue((__bridge AXUIElementRef)target, (__bridge CFStringRef)key, &value);
  return CFBridgingRelease(value);
}

static NSString *writing_label(id item, NSString *key) {
  id value = writing_attr(item, key);
  return [value isKindOfClass:NSString.class] ? value : @"";
}

static id writing_range(CFIndex start, CFIndex length) {
  CFRange r = CFRangeMake(start, length);
  return CFBridgingRelease(AXValueCreate(kAXValueTypeCFRange, &r));
}

static id writing_parameter(id element, NSString *key, id range) {
  CFTypeRef value = NULL;
  AXUIElementCopyParameterizedAttributeValue((__bridge AXUIElementRef)element,
      (__bridge CFStringRef)key, (__bridge CFTypeRef)range, &value);
  return CFBridgingRelease(value);
}

static BOOL writing_selection(id element, CFRange *r) {
  id obj = writing_attr(element, @"AXSelectedTextRange");
  return obj && CFGetTypeID((__bridge CFTypeRef)obj) == AXValueGetTypeID() &&
      AXValueGetValue((__bridge AXValueRef)obj, kAXValueTypeCFRange, r) && r->location >= 0;
}

static BOOL writing_writable(id element, NSString *attribute) {
  Boolean writable = false;
  return AXUIElementIsAttributeSettable((__bridge AXUIElementRef)element,
      (__bridge CFStringRef)attribute, &writable) == kAXErrorSuccess && writable;
}

static BOOL writing_origins_allowed(NSDictionary *config, NSArray *hosts) {
  for (NSString *host in hosts)
    if (!writing_domain_allowed(config, host)) return NO;
  return YES;
}

static NSArray *writing_origins(id element) {
  NSMutableArray *hosts = [NSMutableArray new];
  for (NSUInteger depth = 0; element && depth < 36; depth++) {
    NSString *role = writing_label(element, @"AXRole");
    if (!role.length) return nil;
    if ([role isEqual:@"AXWindow"] || [role isEqual:@"AXApplication"]) return hosts;
    if ([role isEqual:@"AXWebArea"]) {
      id url = writing_attr(element, @"AXURL");
      if ([url isKindOfClass:NSString.class]) url = [NSURL URLWithString:url];
      if (![url isKindOfClass:NSURL.class] || ![@[@"http", @"https"] containsObject:[url scheme]]) return nil;
      [hosts addObject:[url host] ?: @""];
    }
    element = writing_attr(element, @"AXParent");
  }
  return nil;
}

// Only opt-in, adjacent, visible static labels. Never traverse other editors
// or take screenshots, and never persist the labels as learned vocabulary.
static NSString *writing_context(id field, NSString *title) {
  NSMutableString *context = [[title substringToIndex:MIN(200, title.length)] mutableCopy];
  id items = writing_attr(writing_attr(field, @"AXParent"), @"AXVisibleChildren");
  if ([items isKindOfClass:NSArray.class]) {
    NSUInteger inspected = 0;
    for (id item in items) {
      if (++inspected > 8 || context.length >= 500) break;
      if (![writing_label(item, @"AXRole") isEqual:@"AXStaticText"]) continue;
      NSString *label = writing_label(item, @"AXValue");
      if (!label.length || label.length > 256 || writing_match(label, @"\\d{4}|password|otp|인증|비밀번호")) continue;
      [context appendFormat:@"\n%@", label];
    }
  }
  return context;
}

static NSDictionary *writing_field(NSDictionary *config, BOOL dictation) {
  if (!AXIsProcessTrusted() || opencua_stop_engaged() || (!dictation && !writing_enabled(config))) return nil;
  if (!config && [NSFileManager.defaultManager fileExistsAtPath:opencua_state_path(@"config.json")]) return nil;
  NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
  NSString *bundle = front.bundleIdentifier, *name = front.localizedName;
  if (!writing_app_allowed(config, bundle, name) || front.processIdentifier == getpid()) return nil;
  id app = CFBridgingRelease(AXUIElementCreateApplication(front.processIdentifier));
  AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)app, 0.04);
  id field = writing_attr(app, @"AXFocusedUIElement");
  if (!field || CFGetTypeID((__bridge CFTypeRef)field) != AXUIElementGetTypeID()) return nil;
  AXUIElementSetMessagingTimeout((__bridge AXUIElementRef)field, 0.04);
  NSString *role = writing_label(field, @"AXRole");
  id window = writing_attr(field, @"AXWindow") ?: writing_attr(app, @"AXFocusedWindow");
  if (!window || ![writing_attr(field, @"AXFocused") isEqual:@YES]) return nil;
  NSMutableArray *hints = [NSMutableArray new];
  for (NSString *key in @[@"AXSubrole", @"AXIdentifier", @"AXPlaceholderValue", @"AXDescription",
                           @"AXTitle", @"AXHelp", @"AXDOMIdentifier", @"AXAutocomplete", @"AXContentType"])
    [hints addObject:writing_label(field, key)];
  NSString *title = writing_label(window, @"AXTitle");
  [hints addObject:title];
  NSArray *origins = writing_origins(field);
  if (!origins || !writing_origins_allowed(config, origins) ||
      !writing_allowed(config, bundle, name, origins.firstObject, role,
      [hints componentsJoinedByString:@" "])) return nil;
  CFRange selection;
  if (!writing_selection(field, &selection) || selection.length || !writing_writable(field, @"AXSelectedText")) return nil;
  id characters = writing_attr(field, @"AXNumberOfCharacters");
  if (![characters isKindOfClass:NSNumber.class]) return nil;
  NSInteger total = [characters integerValue], pos = selection.location;
  if (pos > total) return nil;
  NSInteger start = MAX(0, pos - 1024), end = pos + MIN(256, total - pos);
  id text = end == start ? @"" : writing_parameter(field, @"AXStringForRange", writing_range(start, end-start));
  if (![text isKindOfClass:NSString.class] || [text length] != end-start) return nil;
  NSString *before = [text substringToIndex:pos-start], *after = [text substringFromIndex:pos-start];
  if (writing_match(text, @"(?:\\d[ -]?){13,19}|^[0-9 -]{4,8}$|(?:password|비밀번호|인증번호|otp)\\s*[:=]")) return nil;
  return @{@"element":field, @"pid":@(front.processIdentifier), @"window":window, @"host":origins,
           @"app":name, @"location":@(pos), @"total":@(total), @"before":before, @"after":after,
           @"context":!dictation && opencua_true(config, @"buddyWritingContext") ? writing_context(field, title) : @""};
}

static NSRect writing_caret(NSDictionary *field) {
  NSInteger pos = [field[@"location"] integerValue];
  id bounds = writing_parameter(field[@"element"], @"AXBoundsForRange", writing_range(pos, 0));
  CGRect r;
  if (!bounds || CFGetTypeID((__bridge CFTypeRef)bounds) != AXValueGetTypeID() ||
      !AXValueGetValue((__bridge AXValueRef)bounds, kAXValueTypeCGRect, &r) ||
      !isfinite(r.origin.x) || !isfinite(r.origin.y) || !(r.size.height > 0 && r.size.height < 160))
    return NSZeroRect;
  r.origin.y = NSMaxY(NSScreen.screens.firstObject.frame) - CGRectGetMaxY(r);
  r.size.width = 1;
  return r;
}

static BOOL writing_set(id element, NSString *key, id value) {
  return AXUIElementSetAttributeValue((__bridge AXUIElementRef)element, (__bridge CFStringRef)key,
                                      (__bridge CFTypeRef)value) == kAXErrorSuccess;
}

static BOOL writing_insert(NSDictionary *target, NSString *text, NSUInteger back, WritingAction action) {
  NSDictionary *live = writing_field(opencua_settings(), action == WritingDictate);
  return writing_commit(target, live, text, back, action, ^BOOL(NSUInteger count, NSString *part) {
    id element = target[@"element"];
    NSInteger pos = [target[@"location"] integerValue];
    if (count && (!writing_writable(element, @"AXSelectedTextRange") ||
        !writing_set(element, @"AXSelectedTextRange", writing_range(pos-count, count)))) return NO;
    CFRange selected;
    BOOL same = writing_selection(element, &selected) && selected.location == pos-(NSInteger)count &&
                selected.length == (NSInteger)count;
    if (!same) return NO;
    if (!opencua_stop_engaged() && [writing_attr(element, @"AXFocused") isEqual:@YES] &&
        NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == [target[@"pid"] intValue] &&
        writing_set(element, @"AXSelectedText", part)) return YES;
    if (count && writing_selection(element, &selected) && selected.location == pos-(NSInteger)count &&
        selected.length == (NSInteger)count) writing_set(element, @"AXSelectedTextRange", writing_range(pos, 0));
    return NO;
  });
}
