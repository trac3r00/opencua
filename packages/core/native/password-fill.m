// password-fill: keeps the person's Mac password in their login keychain and
// enters it in a macOS password window after they approve that window with
// Touch ID. The password never leaves this process except into that window.
//
//   password-fill status          {"saved":bool,"touch_id":bool}
//   password-fill set             asks for it twice at the terminal
//   password-fill remove
//   password-fill fill <window>   approve, then fill and confirm that window
//
// Every command prints one JSON line; the exit code is 0 only when it did it.

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <libproc.h>
#include <readpassphrase.h>

extern AXError _AXUIElementGetWindow(AXUIElementRef element, CGWindowID *window);

static NSString *const kService = @"dev.opencua.password";
static NSString *const kAgentPath =
    @"/System/Library/Frameworks/Security.framework/Versions/A/MachServices/"
    @"SecurityAgent.bundle/Contents/MacOS/SecurityAgent";
static const NSTimeInterval kApprovalSeconds = 60.0;

static int finish(NSDictionary *answer, int code) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:answer options:0 error:nil];
  fwrite(json.bytes, 1, json.length, stdout);
  fputc('\n', stdout);
  return code;
}

static int refuse(NSString *reason) {
  return finish(@{@"filled" : @NO, @"reason" : reason}, 1);
}

static NSMutableDictionary *item_query(void) {
  return [@{
    (__bridge id)kSecClass : (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecAttrService : kService,
    (__bridge id)kSecAttrAccount : NSUserName(),
  } mutableCopy];
}

static BOOL is_saved(void) {
  return SecItemCopyMatching((__bridge CFDictionaryRef)item_query(), NULL) == errSecSuccess;
}

static BOOL touch_id_available(void) {
  return [[LAContext new] canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics
                                      error:nil];
}

static int save_password(void) {
  char first[512], second[512];
  BOOL read = readpassphrase("Mac password (hidden): ", first, sizeof(first), RPP_REQUIRE_TTY) &&
              readpassphrase("Again: ", second, sizeof(second), RPP_REQUIRE_TTY);
  BOOL same = read && first[0] != '\0' && strcmp(first, second) == 0;
  OSStatus status = errSecParam;
  if (same) {
    SecItemDelete((__bridge CFDictionaryRef)item_query());
    NSMutableDictionary *item = item_query();
    item[(__bridge id)kSecAttrLabel] = @"OpenCUA: Mac password";
    item[(__bridge id)kSecValueData] = [NSData dataWithBytes:first length:strlen(first)];
    status = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
  }
  memset_s(first, sizeof(first), 0, sizeof(first));
  memset_s(second, sizeof(second), 0, sizeof(second));
  if (!read) return finish(@{@"saved" : @NO, @"reason" : @"no-terminal"}, 1);
  if (!same) return finish(@{@"saved" : @NO, @"reason" : @"entries-differ"}, 1);
  return status == errSecSuccess
             ? finish(@{@"saved" : @YES}, 0)
             : finish(@{@"saved" : @NO, @"reason" : @"keychain", @"status" : @(status)}, 1);
}

static id attribute(AXUIElementRef element, CFStringRef name) {
  CFTypeRef value = NULL;
  return AXUIElementCopyAttributeValue(element, name, &value) == kAXErrorSuccess
             ? CFBridgingRelease(value)
             : nil;
}

// What a password window holds: its words, its one password field and the
// button that confirms it.
@interface Prompt : NSObject
@property(nonatomic) NSMutableArray<NSString *> *words;
@property(nonatomic) NSMutableArray *fields;
@property(nonatomic) id confirm;
@end
@implementation Prompt
@end

static void collect(AXUIElementRef element, Prompt *prompt, int depth) {
  NSString *role = attribute(element, kAXRoleAttribute);
  if ([role isEqual:(__bridge NSString *)kAXStaticTextRole]) {
    id text = attribute(element, kAXValueAttribute);
    if ([text isKindOfClass:NSString.class]) [prompt.words addObject:text];
  } else if ([attribute(element, kAXSubroleAttribute)
                 isEqual:(__bridge NSString *)kAXSecureTextFieldSubrole]) {
    [prompt.fields addObject:(__bridge id)element];
  }
  if (depth == 0) return;
  for (id child in (NSArray *)attribute(element, kAXChildrenAttribute)) {
    collect((__bridge AXUIElementRef)child, prompt, depth - 1);
  }
}

static BOOL is_security_agent(pid_t pid) {
  char path[PROC_PIDPATHINFO_MAXSIZE];
  return proc_pidpath(pid, path, sizeof(path)) > 0 && [@(path) isEqualToString:kAgentPath];
}

// The password window `number`, read again each time: nil unless macOS's own
// SecurityAgent draws it and it asks for exactly one password.
static Prompt *read_prompt(CGWindowID number) {
  NSArray *windows = CFBridgingRelease(
      CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, number));
  pid_t pid = [[windows.firstObject objectForKey:(__bridge id)kCGWindowOwnerPID] intValue];
  if (pid <= 0 || !is_security_agent(pid)) return nil;
  id application = CFBridgingRelease(AXUIElementCreateApplication(pid));
  for (id window in (NSArray *)attribute((__bridge AXUIElementRef)application,
                                         kAXWindowsAttribute)) {
    CGWindowID found = 0;
    if (_AXUIElementGetWindow((__bridge AXUIElementRef)window, &found) != kAXErrorSuccess ||
        found != number) {
      continue;
    }
    Prompt *prompt = [Prompt new];
    prompt.words = [NSMutableArray array];
    prompt.fields = [NSMutableArray array];
    prompt.confirm = attribute((__bridge AXUIElementRef)window, kAXDefaultButtonAttribute);
    collect((__bridge AXUIElementRef)window, prompt, 8);
    return prompt.fields.count == 1 && prompt.confirm != nil ? prompt : nil;
  }
  return nil;
}

static BOOL approved(NSString *question) {
  LAContext *context = [LAContext new];
  context.localizedFallbackTitle = @"";
  dispatch_semaphore_t answered = dispatch_semaphore_create(0);
  __block BOOL yes = NO;
  [context evaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics
          localizedReason:question
                    reply:^(BOOL success, NSError *error) {
                      (void)error;
                      yes = success;
                      dispatch_semaphore_signal(answered);
                    }];
  if (dispatch_semaphore_wait(
          answered, dispatch_time(DISPATCH_TIME_NOW,
                                  (int64_t)(kApprovalSeconds * NSEC_PER_SEC))) != 0) {
    [context invalidate];
    return NO;
  }
  return yes;
}

static int fill(CGWindowID number) {
  if (!AXIsProcessTrusted()) return refuse(@"accessibility-permission-required");
  if (!is_saved()) return refuse(@"no-saved-password");
  if (!touch_id_available()) return refuse(@"touch-id-unavailable");
  Prompt *asked = read_prompt(number);
  if (asked == nil) return refuse(@"not-a-password-window");
  NSString *words = [asked.words componentsJoinedByString:@" "];
  if (!approved([@"enter your Mac password here: " stringByAppendingString:words])) {
    return refuse(@"not-approved");
  }
  Prompt *now = read_prompt(number);
  if (now == nil || ![now.words isEqual:asked.words]) return refuse(@"window-changed");

  NSMutableDictionary *query = item_query();
  query[(__bridge id)kSecReturnData] = @YES;
  LAContext *silent = [LAContext new];
  silent.interactionNotAllowed = YES;
  query[(__bridge id)kSecUseAuthenticationContext] = silent;
  CFTypeRef data = NULL;
  if (SecItemCopyMatching((__bridge CFDictionaryRef)query, &data) != errSecSuccess) {
    return refuse(@"saved-password-unreadable");
  }
  NSString *password = [[NSString alloc] initWithData:CFBridgingRelease(data)
                                             encoding:NSUTF8StringEncoding];
  if (password == nil ||
      AXUIElementSetAttributeValue((__bridge AXUIElementRef)now.fields.firstObject,
                                   kAXValueAttribute,
                                   (__bridge CFTypeRef)password) != kAXErrorSuccess ||
      AXUIElementPerformAction((__bridge AXUIElementRef)now.confirm, kAXPressAction) !=
          kAXErrorSuccess) {
    return refuse(@"window-refused-input");
  }
  for (int check = 0; check < 20; check++) {
    usleep(100000);
    if (read_prompt(number) == nil) return finish(@{@"filled" : @YES}, 0);
  }
  return refuse(@"password-not-accepted");
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSString *command = argc > 1 ? @(argv[1]) : @"";
    if ([command isEqual:@"status"]) {
      return finish(@{@"saved" : @(is_saved()), @"touch_id" : @(touch_id_available())}, 0);
    }
    if ([command isEqual:@"set"]) return save_password();
    if ([command isEqual:@"remove"]) {
      OSStatus status = SecItemDelete((__bridge CFDictionaryRef)item_query());
      BOOL gone = status == errSecSuccess || status == errSecItemNotFound;
      return finish(@{@"saved" : @(!gone)}, gone ? 0 : 1);
    }
    if ([command isEqual:@"fill"] && argc == 3) {
      return fill((CGWindowID)strtoul(argv[2], NULL, 10));
    }
    fprintf(stderr, "usage: password-fill status | set | remove | fill <window id>\n");
    return 2;
  }
}
