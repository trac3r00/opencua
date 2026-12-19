#pragma once
#import "buddy-writing-store.h"
#import <ApplicationServices/ApplicationServices.h>

typedef NS_ENUM(NSInteger, WritingAction) { WritingPass, WritingDismiss, WritingWord, WritingLine, WritingDictate };

static BOOL writing_enabled(NSDictionary *config) {
  return config[@"buddyWriting"] == (__bridge id)kCFBooleanTrue && !opencua_stop_engaged() &&
         !opencua_true(config, @"hudHidden");
}

static NSString *writing_trim(NSString *s) {
  return [s stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static BOOL writing_match(NSString *s, NSString *pattern) {
  return s.length && [s rangeOfString:pattern options:NSRegularExpressionSearch|NSCaseInsensitiveSearch].location != NSNotFound;
}

static BOOL writing_app_allowed(NSDictionary *c, NSString *bundle, NSString *name) {
  if (!bundle.length || !name.length ||
      writing_match(bundle, @"terminal|iterm|ghostty|warp-terminal|warpdotdev|kitty|alacritty|wezterm|1password|bitwarden|keychain|passwords|opencua")) return NO;
  for (NSString *raw in [opencua_string(c, @"buddyWritingBlockedApps") componentsSeparatedByString:@","]) {
    NSString *item = writing_trim(raw);
    if ([item caseInsensitiveCompare:bundle] == NSOrderedSame ||
        [item caseInsensitiveCompare:name] == NSOrderedSame) return NO;
  }
  return YES;
}

static BOOL writing_domain_allowed(NSDictionary *c, NSString *host);

static BOOL writing_allowed(NSDictionary *c, NSString *bundle, NSString *name, NSString *host,
                            NSString *role, NSString *hint) {
  if (!writing_app_allowed(c, bundle, name) ||
      !([role isEqual:@"AXTextField"] || [role isEqual:@"AXTextArea"] || [role isEqual:@"AXComboBox"])) return NO;
  if (writing_match(hint, @"secure|password|passcode|passwd|one.?time|verif(?:y|ication).?code|sign.?in.?code|otp\\b|\\bpin\\b|card.?number|credit.?card|cc-|cvv|cvc|security.?code|비밀.?번호|인증.?번호|인증.?코드|카드.?번호|보안.?코드|private browsing|incognito|시크릿 모드|개인정보 보호 브라우징")) return NO;
  if (!host.length && writing_match(bundle, @"safari|chrome|chromium|firefox|brave|edgemac|thebrowser|vivaldi|opera|browser|orion|duckduckgo")) return NO;
  return !host.length || writing_domain_allowed(c, host);
}

static BOOL writing_domain_allowed(NSDictionary *c, NSString *host) {
  NSString *domain = [host.lowercaseString stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"."]];
  if (!domain.length) return NO;
  for (NSString *raw in [opencua_string(c, @"buddyWritingBlockedSites") componentsSeparatedByString:@","]) {
    NSString *site = writing_trim(raw).lowercaseString;
    if (!site.length) continue;
    if (![site containsString:@"://"]) site = [@"https://" stringByAppendingString:site];
    site = [NSURL URLWithString:site].host.lowercaseString;
    site = [site stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"*./"]];
    if (!site.length || [domain isEqual:site] || [domain hasSuffix:[@"." stringByAppendingString:site]]) return NO;
  }
  return YES;
}

static NSString *writing_next(NSString *s) {
  NSRange range = [s rangeOfString:@"^\\s*\\S+" options:NSRegularExpressionSearch];
  return range.location == NSNotFound ? nil : [s substringWithRange:range];
}

static NSString *writing_continuation(NSString *before, NSString *reply, NSString *after) {
  NSString *text = writing_trim([reply componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet].firstObject);
  if (!text.length || text.length > 160 || [text isEqual:writing_trim(before)] ||
      writing_match(text, @"[\\p{Cc}\\p{Cf}]")) return nil;
  // A local model can echo the entire line or only its last word ("오후 2시").
  // Strip whole overlapping tokens, not a shared syllable inside a word.
  for (NSUInteger n = MIN(before.length, text.length); n > 0; n--) {
    NSUInteger start = before.length-n;
    if (start && ![NSCharacterSet.whitespaceAndNewlineCharacterSet characterIsMember:[before characterAtIndex:start-1]]) continue;
    NSString *prefix = [before substringFromIndex:start];
    if (writing_trim(prefix).length && [text hasPrefix:prefix] &&
        (writing_match(prefix, @"\\s$") || n == text.length ||
         [NSCharacterSet.whitespaceCharacterSet characterIsMember:[text characterAtIndex:n]])) {
      text = writing_trim([text substringFromIndex:n]);
      break;
    }
  }
  if ([text isEqual:writing_trim(after)]) return nil;
  for (NSUInteger n = MIN(after.length, text.length); n > 0; n--) {
    if ([text hasSuffix:[after substringToIndex:n]] && (n >= 3 || n == after.length)) {
      text = [text substringToIndex:text.length-n];
      break;
    }
  }
  if (!text.length) return nil;
  if (writing_match(before, @"[\\p{L}\\p{N}.,!?]$") && writing_match(text, @"^[\\p{L}\\p{N}]"))
    text = [@" " stringByAppendingString:text];
  if (writing_match(after, @"^[\\p{L}\\p{N}]") && writing_match(text, @"[\\p{L}\\p{N}.,!?]$"))
    text = [text stringByAppendingString:@" "];
  return text;
}

static NSString *writing_token(NSString *text) {
  NSRange r = [text rangeOfString:@"[\\p{L}\\p{M}]+$" options:NSRegularExpressionSearch];
  return r.location == NSNotFound ? nil : [text substringWithRange:r];
}

static NSString *writing_word(NSString *before, NSArray<NSString *> *words) {
  NSString *token = writing_token(before);
  if (!token.length) return nil;
  for (NSString *word in words) {
    if ([word.lowercaseString hasPrefix:token.lowercaseString] && word.length > token.length)
      return [word substringFromIndex:token.length];
  }
  return nil;
}

static WritingAction writing_action(int key, CGEventFlags flags, BOOL visible) {
  if (!visible || (flags & (kCGEventFlagMaskCommand|kCGEventFlagMaskControl|kCGEventFlagMaskAlternate|
                            kCGEventFlagMaskShift|kCGEventFlagMaskSecondaryFn))) return WritingPass;
  switch (key) {
    case 48: return WritingWord;
    case 50: return WritingLine;
    case 53: return WritingDismiss;
    default: return WritingPass;
  }
}

static BOOL writing_commit(NSDictionary *field, NSDictionary *live, NSString *text, NSUInteger back,
                           WritingAction action, BOOL (^insert)(NSUInteger, NSString *)) {
  if (![field isEqual:live] || !text.length || back > [field[@"before"] length] ||
      opencua_stop_engaged() || (action != WritingLine && action != WritingWord && action != WritingDictate)) return NO;
  NSString *part = action == WritingWord && !back ? writing_next(text) : text;
  if (!part.length || !insert(back, part)) return NO;
  if (action != WritingDictate) {
    NSUInteger count = 0;
    for (NSString *word in [part componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet])
      if (word.length) count++;
    writing_record(field[@"app"], count, back > 0);
  }
  return YES;
}

static NSString *writing_route(NSString *mode, NSString *text) {
  if (!writing_trim(text).length || [mode isEqual:@"dictate"]) return nil;
  if ([mode isEqual:@"guide"])
    return [(writing_match(text, @"[가-힣]") ? @"단계별로 안내해 줘: " : @"Guide me: ") stringByAppendingString:text];
  return text;
}

static NSArray<NSString *> *writing_job(NSString *agent, NSString *prompt, BOOL attached) {
  NSMutableArray *args = [@[@"buddy", @"job", @"run", @"--detach", @"--agent",
                            agent.length ? agent : @"auto"] mutableCopy];
  if (attached) [args addObject:@"--context"];
  [args addObjectsFromArray:@[@"--", prompt]];
  return args;
}
