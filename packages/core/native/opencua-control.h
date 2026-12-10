// opencua-control.h: the person's controls on disk, shared by the menu bar
// item (cursor-overlay --status-only) and the bottom pill (buddy-hud). They are
// the files packages/core/src/platform/hud-settings.ts and stop-switch.ts read
// and write:
//   <state>/stop.json          the stop switch every agent obeys
//   <state>/hud/control.json   which kind of stop it is: a pause or a takeover
//   <state>/hud/current.json   what the pill shows (the activity feed)
//   <state>/config.json        the person's settings (hudHidden, ...)
//   <state>/buddy/lasso-trigger.json   the last lasso made from the menu or pill
// Both helpers inherit OPENCUA_STATE_DIR from the process that spawned them.
#import <Cocoa/Cocoa.h>

typedef NS_ENUM(NSInteger, OpencuaControl) {
  OpencuaControlAgent,
  OpencuaControlPaused,
  OpencuaControlTakeover,
};

// A helper that knows its state folder better than its environment does (the
// pill, from its --feed folder) sets it here.
static NSString *gOpencuaStateDir = nil;

static inline void opencua_use_state_dir(NSString *dir) {
  gOpencuaStateDir = [dir copy];
}

static inline NSString *opencua_state_dir(void) {
  if (gOpencuaStateDir.length > 0) {
    return gOpencuaStateDir;
  }
  NSDictionary<NSString *, NSString *> *env =
      NSProcessInfo.processInfo.environment;
  NSString *dir = env[@"OPENCUA_STATE_DIR"];
  if (dir.length == 0) {
    dir = env[@"APPLE_CUA_STATE_DIR"];
  }
  if (dir.length == 0) {
    NSString *current =
        [NSHomeDirectory() stringByAppendingPathComponent:@".opencua"];
    NSString *legacy =
        [NSHomeDirectory() stringByAppendingPathComponent:@".apple-cua"];
    NSFileManager *files = NSFileManager.defaultManager;
    dir = (![files fileExistsAtPath:current] && [files fileExistsAtPath:legacy])
              ? legacy
              : current;
  }
  return dir;
}

static inline NSString *opencua_state_path(NSString *relative) {
  return [opencua_state_dir() stringByAppendingPathComponent:relative];
}

static inline NSString *opencua_stop_path(void) {
  return opencua_state_path(@"stop.json");
}

static inline NSDictionary *opencua_read_json(NSString *path) {
  NSData *data = [NSData dataWithContentsOfFile:path];
  if (data == nil) {
    return nil;
  }
  id value = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
  return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

// Atomic, owner-only, like writeFileAtomic in hud-settings.ts.
static inline BOOL opencua_write_json(NSString *path, NSDictionary *value) {
  [NSFileManager.defaultManager
            createDirectoryAtPath:path.stringByDeletingLastPathComponent
      withIntermediateDirectories:YES
                       attributes:@{NSFilePosixPermissions : @0700}
                            error:nil];
  NSData *data = [NSJSONSerialization dataWithJSONObject:value
                                                 options:0
                                                   error:nil];
  if (data == nil || ![data writeToFile:path atomically:YES]) {
    return NO;
  }
  [NSFileManager.defaultManager
      setAttributes:@{NSFilePosixPermissions : @0600}
       ofItemAtPath:path
              error:nil];
  return YES;
}

static inline NSString *opencua_now_iso(void) {
  NSISO8601DateFormatter *formatter = [[NSISO8601DateFormatter alloc] init];
  formatter.formatOptions |= NSISO8601DateFormatWithFractionalSeconds;
  return [formatter stringFromDate:[NSDate date]];
}

static inline BOOL opencua_stop_engaged(void) {
  return [NSFileManager.defaultManager fileExistsAtPath:opencua_stop_path()];
}

static inline NSDictionary *opencua_current_activity(void) {
  return opencua_read_json(opencua_state_path(@"hud/current.json"));
}

static inline NSString *opencua_string(NSDictionary *object, NSString *key) {
  id value = object[key];
  return [value isKindOfClass:NSString.class] && [value length] > 0 ? value
                                                                    : nil;
}

static inline BOOL opencua_true(NSDictionary *object, NSString *key) {
  id value = object[key];
  return [value isKindOfClass:NSNumber.class] && [value boolValue];
}

// Who has control. The stop switch decides whether agents may act; control.json
// only tells a takeover apart from a pause (resolveControlMode in
// hud-settings.ts), so a stop made by the chord or `opencua stop` reads as
// paused.
static inline OpencuaControl opencua_control_mode(void) {
  if (!opencua_stop_engaged()) {
    return OpencuaControlAgent;
  }
  NSDictionary *control = opencua_read_json(opencua_state_path(@"hud/control.json"));
  return [opencua_string(control, @"mode") isEqualToString:@"user-takeover"]
             ? OpencuaControlTakeover
             : OpencuaControlPaused;
}

static inline NSString *opencua_control_name(OpencuaControl control) {
  switch (control) {
  case OpencuaControlAgent:
    return @"agent";
  case OpencuaControlPaused:
    return @"paused";
  case OpencuaControlTakeover:
    return @"user-takeover";
  }
  return @"agent";
}

// The harness of the agent the pill leads with, while one is working.
static inline NSString *opencua_active_harness(NSDictionary *current) {
  NSString *state = opencua_string(current, @"state");
  if (state == nil || [state isEqualToString:@"idle"]) {
    return nil;
  }
  return opencua_string(current, @"harness");
}

// Sets the stop switch and control.json together, then tells the pill at once
// by writing the new mode into current.json.
static inline void opencua_set_control(OpencuaControl control,
                                       NSString *reason) {
  NSDictionary *current = opencua_current_activity();
  if (control == OpencuaControlAgent) {
    [NSFileManager.defaultManager removeItemAtPath:opencua_stop_path()
                                             error:nil];
  } else {
    opencua_write_json(opencua_stop_path(), @{
      @"stoppedAt" : opencua_now_iso(),
      @"reason" : reason,
      @"source" : @"menu",
    });
  }
  NSMutableDictionary *record = [@{
    @"mode" : opencua_control_name(control),
    @"updatedAt" : opencua_now_iso(),
    @"reason" : reason,
  } mutableCopy];
  NSString *harness = opencua_active_harness(current);
  if (harness != nil) {
    record[@"activeHarness"] = harness;
  }
  opencua_write_json(opencua_state_path(@"hud/control.json"), record);
  if (current != nil) {
    NSMutableDictionary *shown = [current mutableCopy];
    shown[@"controlMode"] = opencua_control_name(control);
    opencua_write_json(opencua_state_path(@"hud/current.json"), shown);
  }
}

static inline NSDictionary *opencua_settings(void) {
  return opencua_read_json(opencua_state_path(@"config.json"));
}

static inline BOOL opencua_hud_hidden(void) {
  return opencua_true(opencua_settings(), @"hudHidden");
}

static inline BOOL opencua_show_harness(void) {
  id value = opencua_settings()[@"showHarnessInMenubar"];
  return ![value isKindOfClass:NSNumber.class] || [value boolValue];
}

// Merges one setting into config.json, keeping every other key. A config.json
// that exists but is not a JSON object is left alone, as writeHudSettings does.
static inline void opencua_save_setting(NSString *key, BOOL value) {
  NSString *path = opencua_state_path(@"config.json");
  NSDictionary *settings = opencua_read_json(path);
  if (settings == nil &&
      [NSFileManager.defaultManager fileExistsAtPath:path]) {
    return;
  }
  NSMutableDictionary *merged =
      settings == nil ? [NSMutableDictionary new] : [settings mutableCopy];
  merged[key] = @(value);
  opencua_write_json(path, merged);
}

// Hides or shows the pill: the setting persists in config.json, and
// current.json carries it so a running pill follows at once.
static inline void opencua_set_hud_hidden(BOOL hidden) {
  opencua_save_setting(@"hudHidden", hidden);
  NSDictionary *current = opencua_current_activity();
  if (current != nil) {
    NSMutableDictionary *shown = [current mutableCopy];
    shown[@"hudHidden"] = @(hidden);
    opencua_write_json(opencua_state_path(@"hud/current.json"), shown);
  }
}

static inline void opencua_set_show_harness(BOOL shown) {
  opencua_save_setting(@"showHarnessInMenubar", shown);
}

// The last JSON object `buddy-hud --lasso` printed (parseLassoOutput in
// packages/core/src/buddy/assistant.ts reads the same output).
static inline NSDictionary *opencua_lasso_result(NSData *output) {
  NSString *text = [[NSString alloc] initWithData:output
                                         encoding:NSUTF8StringEncoding];
  for (NSString *line in
       [[text componentsSeparatedByString:@"\n"] reverseObjectEnumerator]) {
    NSData *data = [line dataUsingEncoding:NSUTF8StringEncoding];
    id value = data.length == 0 ? nil
                                : [NSJSONSerialization JSONObjectWithData:data
                                                                  options:0
                                                                    error:nil];
    if ([value isKindOfClass:NSDictionary.class]) {
      return value;
    }
  }
  return nil;
}

// Shows the lasso overlay (buddy-hud, next to this helper) and records the
// selection in buddy/lasso-trigger.json, with where it was started from. A
// cancelled lasso records nothing.
static inline void opencua_start_lasso(NSString *source) {
  NSString *helper = [NSBundle.mainBundle.executablePath
                          .stringByDeletingLastPathComponent
      stringByAppendingPathComponent:@"buddy-hud"];
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:helper];
  task.arguments = @[ @"--lasso" ];
  NSPipe *output = [NSPipe pipe];
  task.standardOutput = output;
  if (![task launchAndReturnError:nil]) {
    return;
  }
  dispatch_async(
      dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSData *data = [output.fileHandleForReading readDataToEndOfFile];
        [task waitUntilExit];
        NSDictionary *selection = opencua_lasso_result(data);
        if (selection == nil || opencua_true(selection, @"cancelled")) {
          return;
        }
        NSMutableDictionary *trigger = [selection mutableCopy];
        trigger[@"source"] = source;
        trigger[@"requestedAt"] = opencua_now_iso();
        opencua_write_json(opencua_state_path(@"buddy/lasso-trigger.json"),
                           trigger);
      });
}
