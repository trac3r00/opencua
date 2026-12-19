#import "buddy-strings.h"
#import <AVFoundation/AVFoundation.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Cocoa/Cocoa.h>

#import "buddy-secrets.h"
#import "opencua-control.h"
#import "buddy-writing-store.h"

static BOOL buddy_stream_answers(NSDictionary *settings) {
  return settings[@"buddyStreamAnswers"] != (__bridge id)kCFBooleanFalse;
}

typedef NS_ENUM(NSInteger, BuddySettingsTab) {
  BuddySettingsTabHarness = 0,
  BuddySettingsTabGeneral = 1,
  BuddySettingsTabPermissions = 2,
  BuddySettingsTabShortcuts = 3,
  BuddySettingsTabApiKeys = 4,
  BuddySettingsTabAgents = 5,
  BuddySettingsTabWriting = 6,
};

@interface BuddySettingsWindowController : NSObject <NSWindowDelegate>
@property(nonatomic, strong) NSWindow *window;
@property(nonatomic, strong) NSView *detailContainer;
@property(nonatomic, strong) NSDictionary<NSString *, NSString *> *installedPaths;
@property(nonatomic) BuddySettingsTab selectedTab;
@property(nonatomic, strong) NSMutableArray<NSButton *> *sidebarButtons;
@property(nonatomic, strong) NSTextField *writingApps;
@property(nonatomic, strong) NSTextField *writingSites;
@property(nonatomic, strong) NSPopUpButton *writingWords;
@property(nonatomic, strong) NSSegmentedControl *harnessModelSeg;
@property(nonatomic, strong) NSTextField *harnessCustomModelField;
@property(nonatomic, strong) NSSegmentedControl *harnessEffortSeg;
@property(nonatomic, strong) NSPopUpButton *harnessBackendPopup;
@property(nonatomic, strong) NSTextField *harnessResolvedLabel;
@property(nonatomic, strong) NSTextView *harnessInstructionsView;
@property(nonatomic, strong) NSTextField *harnessSavedLabel;
@property(nonatomic, strong) NSSwitch *followSwitch;
@property(nonatomic, strong) NSSegmentedControl *followSideSeg;
@property(nonatomic, strong) NSSegmentedControl *placementSeg;
@property(nonatomic, strong) NSSwitch *intelligenceSwitch;
@property(nonatomic, strong) NSSwitch *voiceReplySwitch;
@property(nonatomic, strong) NSSwitch *streamAnswersSwitch;
@property(nonatomic, strong) NSPopUpButton *replyVoicePopup;
@property(nonatomic, strong) NSPopUpButton *voiceLocalePopup;
@property(nonatomic, strong) NSSegmentedControl *voiceProviderSeg;
@property(nonatomic, strong) NSTextField *voiceEngineStatusLabel;
@property(nonatomic, strong) NSButton *voiceEngineActionBtn;
@property(nonatomic, strong) NSSecureTextField *geminiKeyField;
@property(nonatomic, strong) NSSecureTextField *elevenKeyField;
@property(nonatomic, strong) NSTextField *geminiStatusLabel;
@property(nonatomic, strong) NSTextField *elevenStatusLabel;
@property(nonatomic) BOOL editingGeminiKey;
@property(nonatomic) BOOL editingElevenKey;
@property(nonatomic, strong) NSButton *recordHotkeyBtn;
@property(nonatomic, strong) NSTextField *hotkeyDisplayLabel;
@property(nonatomic) BOOL recordingHotkey;
@property(nonatomic) NSEventModifierFlags peakFlags;
@property(nonatomic, strong) id keyMonitor;
@property(nonatomic, strong) NSTextField *micBadge;
@property(nonatomic, strong) NSTextField *axBadge;
@property(nonatomic, strong) NSTextField *screenBadge;
@property(nonatomic, strong) NSTextField *speechBadge;
@property(nonatomic, copy) void (^onSettingsChanged)(void);
@property(nonatomic, copy) void (^onPlacementChanged)(void);
- (void)showWindowWithInstalledPaths:(NSDictionary<NSString *, NSString *> *)paths;
- (NSView *)buildRootViewWithInstalledPaths:(NSDictionary<NSString *, NSString *> *)paths
                                        tab:(BuddySettingsTab)tab;
@end

static NSString *buddy_agent_title(NSString *aid) {
  if ([aid isEqualToString:@"claude"]) return @"Claude Code";
  if ([aid isEqualToString:@"codex"]) return @"Codex CLI";
  if ([aid isEqualToString:@"omo"]) return @"OmO";
  if ([aid isEqualToString:@"hermes"]) return @"Hermes Agent";
  if ([aid isEqualToString:@"openclaw"]) return @"OpenClaw";
  if ([aid isEqualToString:@"grok"]) return @"Grok Bot";
  if ([aid isEqualToString:@"bop"]) return @"Bop";
  return aid;
}

static NSString *buddy_pretty_hotkey(NSString *chord) {
  NSString *c = (chord.length > 0 ? chord : @"ctrl+opt").lowercaseString;
  NSMutableArray<NSString *> *parts = [NSMutableArray new];
  for (NSString *tok in [c componentsSeparatedByString:@"+"]) {
    NSString *t = [tok stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if ([t isEqualToString:@"ctrl"] || [t isEqualToString:@"control"]) [parts addObject:@"⌃"];
    else if ([t isEqualToString:@"opt"] || [t isEqualToString:@"option"] || [t isEqualToString:@"alt"]) [parts addObject:@"⌥"];
    else if ([t isEqualToString:@"shift"]) [parts addObject:@"⇧"];
    else if ([t isEqualToString:@"cmd"] || [t isEqualToString:@"command"]) [parts addObject:@"⌘"];
    else if ([t isEqualToString:@"space"]) [parts addObject:@"Space"];
    else if ([t isEqualToString:@"tab"]) [parts addObject:@"Tab"];
    else if ([t isEqualToString:@"enter"] || [t isEqualToString:@"return"]) [parts addObject:@"↩"];
    else if (t.length > 0) [parts addObject:t.uppercaseString];
  }
  return parts.count > 0 ? [parts componentsJoinedByString:@" "] : @"⌃ ⌥";
}

static NSString *buddy_chord_from_flags_and_key(NSEventModifierFlags flags,
                                                NSString *keyName) {
  NSMutableArray<NSString *> *parts = [NSMutableArray new];
  if (flags & NSEventModifierFlagControl) [parts addObject:@"ctrl"];
  if (flags & NSEventModifierFlagOption) [parts addObject:@"opt"];
  if (flags & NSEventModifierFlagShift) [parts addObject:@"shift"];
  if (flags & NSEventModifierFlagCommand) [parts addObject:@"cmd"];
  if (parts.count == 0)
    return nil;
  if (keyName.length > 0) {
    [parts addObject:keyName.lowercaseString];
  } else if (parts.count < 2) {
    return nil;
  }
  return [parts componentsJoinedByString:@"+"];
}

static NSString *buddy_key_name_from_event(NSEvent *event) {
  unsigned short kc = event.keyCode;
  if (kc == 49) return @"space";
  if (kc == 48) return @"tab";
  if (kc == 36) return @"return";
  if (kc == 122) return @"f1";
  if (kc == 120) return @"f2";
  if (kc == 99) return @"f3";
  if (kc == 118) return @"f4";
  if (kc == 96) return @"f5";
  if (kc == 97) return @"f6";
  if (kc == 98) return @"f7";
  if (kc == 100) return @"f8";
  if (kc == 101) return @"f9";
  if (kc == 109) return @"f10";
  if (kc == 103) return @"f11";
  if (kc == 111) return @"f12";
  NSString *chars = event.charactersIgnoringModifiers.lowercaseString;
  if (chars.length == 1) {
    unichar ch = [chars characterAtIndex:0];
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9'))
      return chars;
  }
  return nil;
}

static NSTextField *bs_label(NSString *text, CGFloat size, NSFontWeight weight,
                             NSColor *color, NSRect frame) {
  NSTextField *f = [[NSTextField alloc] initWithFrame:frame];
  f.stringValue = text;
  f.editable = NO;
  f.selectable = NO;
  f.bordered = NO;
  f.drawsBackground = NO;
  f.font = [NSFont systemFontOfSize:size weight:weight];
  f.textColor = color;
  return f;
}

static NSView *bs_card(NSRect frame) {
  NSView *card = [[NSView alloc] initWithFrame:frame];
  card.wantsLayer = YES;
  card.layer.cornerRadius = 12;
  card.layer.backgroundColor = [NSColor colorWithWhite:1.0 alpha:0.055].CGColor;
  card.layer.borderWidth = 1;
  card.layer.borderColor = [NSColor colorWithWhite:1.0 alpha:0.09].CGColor;
  return card;
}

static NSView *bs_divider(CGFloat y, CGFloat width) {
  NSView *line = [[NSView alloc] initWithFrame:NSMakeRect(16, y, width - 32, 1)];
  line.wantsLayer = YES;
  line.layer.backgroundColor = [NSColor colorWithWhite:1.0 alpha:0.07].CGColor;
  return line;
}

static NSString *buddy_harness_default_instructions(void) {
  return @"You are Buddy, my desktop companion. Understand my goal and what I’m looking at.\n"
         @"Show me where to look, teach me when I ask, and act only when I ask you to.\n"
         @"Keep simple answers short. Go deeper when needed. Never interrupt my work.";
}

static NSDictionary *buddy_harness_read(void) {
  NSDictionary *d = opencua_read_json(opencua_state_path(@"buddy/harness.json"));
  NSString *legacy = @"You are OpenCUA Buddy — a calm, sharp desktop assistant right beside the user's cursor.\n"
         @"Look at the user's screen or lassoed area first, then give a direct, practical answer in 1–3 short sentences.\n"
         @"Skip filler and jargon. When a task takes steps, keep them short and easy to follow.";
  if ([d[@"customInstructions"] isEqual:legacy]) {
    NSMutableDictionary *updated = [d mutableCopy];
    updated[@"customInstructions"] = buddy_harness_default_instructions();
    return updated;
  }
  return d ?: @{};
}

static NSString *buddy_system_locale_id(void) {
  return NSLocale.preferredLanguages.firstObject ?: @"en-US";
}

static NSString *buddy_resolved_model_for_backend(NSString *preset,
                                                  NSString *custom,
                                                  NSString *backend) {
  NSString *p = preset.length > 0 ? preset : @"neon";
  NSString *b = backend.length > 0 ? backend : @"omo";
  if ([p isEqualToString:@"custom"] && custom.length > 0)
    return custom;
  if ([b isEqualToString:@"claude"])
    return [p isEqualToString:@"opus"] ? @"opus" : @"sonnet";
  if ([b isEqualToString:@"omo"])
    return [p isEqualToString:@"opus"] ? @"claude-opus-4-6" : @"gemini-4-neon";
  return @"";
}

static BOOL buddy_is_executable_path(NSString *path) {
  if (path.length == 0)
    return NO;
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *resolved = path.stringByResolvingSymlinksInPath;
  BOOL isDir = NO;
  if (![fm fileExistsAtPath:resolved isDirectory:&isDir] || isDir)
    return NO;
  return [fm isExecutableFileAtPath:resolved];
}

static NSString *buddy_find_hex_binary(void) {
  NSMutableArray<NSString *> *candidates = [NSMutableArray new];
  NSString *envPath = NSProcessInfo.processInfo.environment[@"PATH"];
  for (NSString *dir in [envPath componentsSeparatedByString:@":"])
    if (dir.length > 0)
      [candidates addObject:[dir stringByAppendingPathComponent:@"hex"]];
  [candidates addObjectsFromArray:@[
    @"/opt/homebrew/bin/hex",
    @"/Applications/Hex.app/Contents/MacOS/hex",
    [NSHomeDirectory()
        stringByAppendingPathComponent:@"Applications/Hex.app/Contents/MacOS/hex"],
  ]];
  for (NSString *path in candidates)
    if (buddy_is_executable_path(path))
      return path;
  return nil;
}

static NSDictionary *buddy_probe_voice_check(void) {
  NSString *helper = [NSBundle.mainBundle.executablePath
                          .stringByDeletingLastPathComponent
      stringByAppendingPathComponent:@"voice-input"];
  if (!buddy_is_executable_path(helper))
    return nil;
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:helper];
  task.arguments = @[ @"--check", @"--locale", @"auto" ];
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  task.standardError = NSFileHandle.fileHandleWithNullDevice;
  NSPipe *out = [NSPipe pipe];
  task.standardOutput = out;
  if (![task launchAndReturnError:nil])
    return nil;
  NSData *data = [out.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  return opencua_lasso_result(data);
}

typedef NS_ENUM(NSInteger, BuddyHexSetupState) {
  BuddyHexSetupNotInstalled = 0,
  BuddyHexSetupNeedsSetup = 1,
  BuddyHexSetupReady = 2,
};

static BuddyHexSetupState buddy_probe_hex_setup(NSString **detailOut) {
  NSString *hex = buddy_find_hex_binary();
  if (hex == nil) {
    if (detailOut != NULL)
      *detailOut = buddy_t(@"Not installed — install Hex and complete its first-run setup first");
    return BuddyHexSetupNotInstalled;
  }
  NSTask *task = [NSTask new];
  task.executableURL = [NSURL fileURLWithPath:hex];
  task.arguments = @[ @"status", @"--json" ];
  task.standardInput = NSFileHandle.fileHandleWithNullDevice;
  task.standardError = NSFileHandle.fileHandleWithNullDevice;
  NSPipe *out = [NSPipe pipe];
  task.standardOutput = out;
  if (![task launchAndReturnError:nil]) {
    if (detailOut != NULL)
      *detailOut = buddy_t(@"Installed — open Hex and finish setup first");
    return BuddyHexSetupNeedsSetup;
  }
  NSData *data = [out.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  if (task.terminationStatus != 0) {
    if (detailOut != NULL)
      *detailOut = buddy_t(@"Installed but not running — open Hex & finish setup first");
    return BuddyHexSetupNeedsSetup;
  }
  id rawParsed = [NSJSONSerialization JSONObjectWithData:data
                                                 options:0
                                                   error:nil];
  NSDictionary *st = [rawParsed isKindOfClass:NSDictionary.class]
                         ? (NSDictionary *)rawParsed
                         : opencua_lasso_result(data);
  NSDictionary *perms =
      [st[@"permissions"] isKindOfClass:NSDictionary.class] ? st[@"permissions"] : nil;
  NSDictionary *model =
      [st[@"model"] isKindOfClass:NSDictionary.class] ? st[@"model"] : nil;
  NSDictionary *listener =
      [st[@"listener"] isKindOfClass:NSDictionary.class] ? st[@"listener"] : nil;
  NSString *lStatus = opencua_string(listener, @"status") ?: @"";
  BOOL permsReady = perms != nil && opencua_true(perms, @"ready");
  BOOL modelInstalled = model != nil && opencua_true(model, @"installed");
  BOOL waitingSetup = [lStatus.lowercaseString containsString:@"waiting for setup"] ||
                      [lStatus.lowercaseString containsString:@"no microphone"];
  if (!permsReady || !modelInstalled || waitingSetup) {
    if (detailOut != NULL)
      *detailOut = !modelInstalled
                       ? buddy_t(@"Hex setup incomplete — download a speech model in Hex first")
                       : buddy_t(@"Hex setup incomplete — grant Hex permissions & finish onboarding");
    return BuddyHexSetupNeedsSetup;
  }
  NSString *modelName = opencua_string(model, @"name") ?: opencua_string(model, @"id") ?: buddy_t(@"local model");
  if (detailOut != NULL)
    *detailOut = [NSString stringWithFormat:buddy_t(@"Ready · %@ (on-device)"), modelName];
  return BuddyHexSetupReady;
}

static NSString *buddy_voice_engine_status(NSString *provider, BOOL *readyOut,
                                           NSString **actionTitleOut) {
  NSString *p = provider.length > 0 ? provider : @"apple-speech";
  if (actionTitleOut != NULL) *actionTitleOut = nil;
  if ([p isEqualToString:@"hex"]) {
    NSString *hexDetail = nil;
    BuddyHexSetupState state = buddy_probe_hex_setup(&hexDetail);
    if (state == BuddyHexSetupReady) {
      if (readyOut != NULL) *readyOut = YES;
      return [@"● " stringByAppendingString:hexDetail ?: buddy_t(@"Hex ready")];
    }
    if (readyOut != NULL) *readyOut = NO;
    if (actionTitleOut != NULL)
      *actionTitleOut = (state == BuddyHexSetupNotInstalled) ? buddy_t(@"Install Hex")
                                                             : buddy_t(@"Set Up Hex");
    return [@"○ " stringByAppendingString:hexDetail ?: buddy_t(@"Hex requires setup")];
  }
  if ([p isEqualToString:@"gemini"]) {
    if (buddy_api_is_connected(@"gemini")) {
      if (readyOut != NULL) *readyOut = YES;
      NSDictionary *meta = buddy_api_provider_status(@"gemini");
      return [NSString stringWithFormat:buddy_t(@"● Connected · Gemini Transcribe (%@)"),
                                        opencua_string(meta, @"maskedKey") ?: buddy_t(@"API key")];
    }
    if (readyOut != NULL) *readyOut = NO;
    if (actionTitleOut != NULL) *actionTitleOut = buddy_t(@"Add Key");
    return buddy_t(@"○ Gemini API key not connected — configure in API Keys");
  }
  if ([p isEqualToString:@"elevenlabs"]) {
    if (buddy_api_is_connected(@"elevenlabs")) {
      if (readyOut != NULL) *readyOut = YES;
      NSDictionary *meta = buddy_api_provider_status(@"elevenlabs");
      return [NSString stringWithFormat:buddy_t(@"● Connected · ElevenLabs Scribe (%@)"),
                                        opencua_string(meta, @"maskedKey") ?: buddy_t(@"API key")];
    }
    if (readyOut != NULL) *readyOut = NO;
    if (actionTitleOut != NULL) *actionTitleOut = buddy_t(@"Add Key");
    return buddy_t(@"○ ElevenLabs API key not connected — configure in API Keys");
  }
  NSDictionary *chk = buddy_probe_voice_check();
  NSString *auth = opencua_string(chk, @"authorization") ?: @"unknown";
  BOOL avail = opencua_true(chk, @"available");
  BOOL onDev = opencua_true(chk, @"onDevice");
  if ([auth isEqualToString:@"authorized"] && avail) {
    if (readyOut != NULL) *readyOut = YES;
    return onDev ? buddy_t(@"● Ready · Apple On-Device Neural Speech")
                 : buddy_t(@"● Ready · Apple Speech Recognition");
  }
  if (readyOut != NULL) *readyOut = NO;
  if ([auth isEqualToString:@"denied"] || [auth isEqualToString:@"restricted"])
    return buddy_t(@"○ Denied · Allow Speech Recognition in Permissions");
  if ([auth isEqualToString:@"not-determined"])
    return buddy_t(@"○ Permission needed · Will prompt on first voice use");
  return buddy_t(@"○ Unavailable · voice-input helper missing or offline");
}

static void buddy_harness_save(NSDictionary *patch) {
  NSString *path = opencua_state_path(@"buddy/harness.json");
  NSMutableDictionary *merged = [buddy_harness_read() mutableCopy];
  if (merged[@"backend"] == nil) merged[@"backend"] = @"omo";
  if (merged[@"modelPreset"] == nil) merged[@"modelPreset"] = @"neon";
  if (merged[@"effort"] == nil) merged[@"effort"] = @"low";
  if (merged[@"customInstructions"] == nil)
    merged[@"customInstructions"] = buddy_harness_default_instructions();
  if (merged[@"autoAttachScreen"] == nil) merged[@"autoAttachScreen"] = @YES;
  if (merged[@"locale"] == nil) merged[@"locale"] = @"auto";
  for (NSString *k in patch) {
    id v = patch[k];
    if ([k isEqualToString:@"customModel"] &&
        (v == NSNull.null ||
         ([v isKindOfClass:NSString.class] && [(NSString *)v length] == 0))) {
      [merged removeObjectForKey:@"customModel"];
    } else {
      merged[k] = v;
    }
  }
  opencua_write_json(path, merged);
}

static NSSet<NSString *> *buddy_disabled_agents_set(void) {
  id raw = opencua_settings()[@"disabledBuddyAgents"];
  if (![raw isKindOfClass:NSArray.class])
    return [NSSet set];
  NSMutableSet<NSString *> *set = [NSMutableSet new];
  for (id item in (NSArray *)raw) {
    if ([item isKindOfClass:NSString.class])
      [set addObject:[(NSString *)item lowercaseString]];
  }
  return set;
}

// Keep the same names and locale identifiers for the popup and /usr/bin/say.
// AVSpeechSynthesisVoice also lists voices that say cannot select by name.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static NSArray<NSDictionary *> *buddy_installed_voices(void) {
  NSMutableArray *voices = [NSMutableArray array];
  for (NSString *identifier in NSSpeechSynthesizer.availableVoices) {
    NSDictionary *attrs = [NSSpeechSynthesizer attributesForVoice:identifier];
    NSString *name = attrs[NSVoiceName];
    NSString *locale = attrs[NSVoiceLocaleIdentifier];
    if (name.length && locale.length)
      [voices addObject:@{@"name" : name, @"locale" : locale}];
  }
  return voices;
}
#pragma clang diagnostic pop

@implementation BuddySettingsWindowController
- (void)stopRecordingHotkey {
  self.recordingHotkey = NO;
  self.peakFlags = 0;
  if (self.keyMonitor != nil) {
    [NSEvent removeMonitor:self.keyMonitor];
    self.keyMonitor = nil;
  }
  if (self.recordHotkeyBtn != nil) {
    self.recordHotkeyBtn.title = buddy_t(@"Record Hotkey");
  }
}

- (void)windowWillClose:(NSNotification *)notification {
  (void)notification;
  [self stopRecordingHotkey];
}

- (void)windowDidBecomeKey:(NSNotification *)notification {
  (void)notification;
  if (self.selectedTab == BuddySettingsTabPermissions ||
      self.selectedTab == BuddySettingsTabShortcuts) {
    [self renderActiveTab];
  }
}

- (void)saveValue:(NSString *)key value:(id)val {
  NSString *path = opencua_state_path(@"config.json");
  NSDictionary *settings = opencua_read_json(path);
  NSMutableDictionary *merged =
      settings == nil ? [NSMutableDictionary new] : [settings mutableCopy];
  merged[key] = val;
  opencua_write_json(path, merged);
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
}

- (void)onFollowSwitch:(NSSwitch *)sender {
  opencua_save_setting(@"cursorFollow", sender.state == NSControlStateValueOn);
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
}

- (void)onFollowSideSeg:(NSSegmentedControl *)sender {
  [self saveValue:@"cursorFollowSide"
            value:sender.selectedSegment == 0 ? @"left" : @"right"];
}

- (void)onPlacementSeg:(NSSegmentedControl *)sender {
  NSArray<NSString *> *vals = @[ @"notch", @"bottom" ];
  NSInteger idx = sender.selectedSegment;
  if (idx >= 0 && idx < (NSInteger)vals.count) {
    if (self.onPlacementChanged != nil)
      self.onPlacementChanged();
    [self saveValue:@"hudPlacement" value:vals[(NSUInteger)idx]];
  }
}

- (void)onIntelligenceSwitch:(NSSwitch *)sender {
  opencua_save_setting(@"buddyUseOpenCuaIntelligence",
                       sender.state == NSControlStateValueOn);
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
}

- (void)onStreamAnswersSwitch:(NSSwitch *)sender {
  opencua_save_setting(@"buddyStreamAnswers", sender.state == NSControlStateValueOn);
  if (self.onSettingsChanged) self.onSettingsChanged();
}

- (void)onVoiceReplySwitch:(NSSwitch *)sender {
  opencua_save_setting(@"buddySpeakAnswers",
                       sender.state == NSControlStateValueOn);
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
}

- (void)onReplyVoicePopup:(NSPopUpButton *)sender {
  [self saveValue:@"buddyTtsVoice" value:sender.selectedItem.representedObject ?: @"auto"];
}

- (void)onVoiceLocalePopup:(NSPopUpButton *)sender {
  NSString *loc = sender.selectedItem.representedObject ?: @"auto";
  buddy_harness_save(@{@"locale" : loc});
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
}

- (void)onVoiceProviderSeg:(NSSegmentedControl *)sender {
  NSArray<NSString *> *vals = @[ @"apple-speech", @"hex", @"gemini", @"elevenlabs" ];
  NSInteger idx = sender.selectedSegment;
  if (idx >= 0 && idx < (NSInteger)vals.count) {
    NSString *val = vals[(NSUInteger)idx];
    [self saveValue:@"buddyVoiceProvider" value:val];
    [self renderActiveTab];
  }
}

- (void)onVoiceEngineAction:(id)sender {
  (void)sender;
  NSString *provider =
      opencua_string(opencua_settings(), @"buddyVoiceProvider") ?: @"apple-speech";
  if ([provider isEqualToString:@"gemini"] ||
      [provider isEqualToString:@"elevenlabs"]) {
    self.selectedTab = BuddySettingsTabApiKeys;
    [self updateSidebarSelection];
    [self renderActiveTab];
    return;
  }
  if ([provider isEqualToString:@"hex"]) {
    NSString *hex = buddy_find_hex_binary();
    if (hex == nil) {
      [self openURLString:@"https://github.com/anomalyco/hex"];
    } else {
      NSTask *t = [NSTask new];
      t.executableURL = [NSURL fileURLWithPath:hex];
      t.arguments = @[ @"start" ];
      t.standardInput = NSFileHandle.fileHandleWithNullDevice;
      t.standardOutput = NSFileHandle.fileHandleWithNullDevice;
      t.standardError = NSFileHandle.fileHandleWithNullDevice;
      [t launchAndReturnError:nil];
    }
  }
}

- (void)connectApiProvider:(NSString *)provider
                     field:(NSTextField *)field
               statusLabel:(NSTextField *)statusLbl {
  NSString *rawKey =
      [field.stringValue stringByTrimmingCharactersInSet:
                             NSCharacterSet.whitespaceAndNewlineCharacterSet]
          ?: @"";
  if (rawKey.length == 0) {
    statusLbl.stringValue = buddy_t(@"Enter an API key first");
    statusLbl.textColor = [NSColor colorWithRed:1.0 green:0.62 blue:0.18 alpha:1];
    return;
  }
  statusLbl.stringValue = buddy_t(@"Verifying connection…");
  statusLbl.textColor = [NSColor colorWithWhite:0.75 alpha:1];
  __weak BuddySettingsWindowController *weakSelf = self;
  dispatch_async(
      dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        NSString *err = nil;
        BOOL ok = buddy_verify_api_key_live(provider, rawKey, &err);
        dispatch_async(dispatch_get_main_queue(), ^{
          if (ok) {
            buddy_save_api_key_record(provider, rawKey, YES, nil);
            if ([provider isEqualToString:@"gemini"])
              weakSelf.editingGeminiKey = NO;
            else
              weakSelf.editingElevenKey = NO;
            if (weakSelf.onSettingsChanged != nil)
              weakSelf.onSettingsChanged();
            [weakSelf renderActiveTab];
          } else {
            statusLbl.stringValue =
                [NSString stringWithFormat:@"○ %@", err ?: buddy_t(@"Connection failed")];
            statusLbl.textColor =
                [NSColor colorWithRed:1.0 green:0.45 blue:0.35 alpha:1];
          }
        });
      });
}

- (void)onConnectGemini:(id)sender {
  (void)sender;
  [self connectApiProvider:@"gemini"
                     field:self.geminiKeyField
               statusLabel:self.geminiStatusLabel];
}

- (void)onChangeGemini:(id)sender {
  (void)sender;
  self.editingGeminiKey = YES;
  [self renderActiveTab];
}

- (void)onCancelGemini:(id)sender {
  (void)sender;
  self.editingGeminiKey = NO;
  [self renderActiveTab];
}

- (void)onRemoveGemini:(id)sender {
  (void)sender;
  self.editingGeminiKey = NO;
  buddy_remove_api_key(@"gemini");
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
  [self renderActiveTab];
}

- (void)onConnectEleven:(id)sender {
  (void)sender;
  [self connectApiProvider:@"elevenlabs"
                     field:self.elevenKeyField
               statusLabel:self.elevenStatusLabel];
}

- (void)onChangeEleven:(id)sender {
  (void)sender;
  self.editingElevenKey = YES;
  [self renderActiveTab];
}

- (void)onCancelEleven:(id)sender {
  (void)sender;
  self.editingElevenKey = NO;
  [self renderActiveTab];
}

- (void)onRemoveEleven:(id)sender {
  (void)sender;
  self.editingElevenKey = NO;
  buddy_remove_api_key(@"elevenlabs");
  if (self.onSettingsChanged != nil)
    self.onSettingsChanged();
  [self renderActiveTab];
}

- (void)onResetHotkey:(id)sender {
  (void)sender;
  [self stopRecordingHotkey];
  [self saveValue:@"buddyShortcut" value:@"ctrl+opt"];
  self.hotkeyDisplayLabel.stringValue = buddy_pretty_hotkey(@"ctrl+opt");
}

- (void)onRecordHotkey:(id)sender {
  (void)sender;
  if (self.recordingHotkey) {
    [self stopRecordingHotkey];
    return;
  }
  self.recordingHotkey = YES;
  self.peakFlags = 0;
  self.recordHotkeyBtn.title = buddy_t(@"Press keys… (Esc)");
  self.hotkeyDisplayLabel.stringValue = buddy_t(@"Listening…");
  NSEventMask mask = NSEventMaskKeyDown | NSEventMaskFlagsChanged;
  self.keyMonitor = [NSEvent
      addLocalMonitorForEventsMatchingMask:mask
                                   handler:^NSEvent *(NSEvent *event) {
                                     if (!self.recordingHotkey)
                                       return event;
                                     NSEventModifierFlags mods =
                                         event.modifierFlags &
                                         (NSEventModifierFlagControl |
                                          NSEventModifierFlagOption |
                                          NSEventModifierFlagShift |
                                          NSEventModifierFlagCommand);
                                     if (event.type == NSEventTypeKeyDown) {
                                       if (event.keyCode == 53 && mods == 0) {
                                         [self stopRecordingHotkey];
                                         NSString *cur =
                                             opencua_string(opencua_settings(),
                                                            @"buddyShortcut")
                                                 ?: @"ctrl+opt";
                                         self.hotkeyDisplayLabel.stringValue =
                                             buddy_pretty_hotkey(cur);
                                         return nil;
                                       }
                                       NSString *keyName =
                                           buddy_key_name_from_event(event);
                                       NSString *chord =
                                           buddy_chord_from_flags_and_key(
                                               mods, keyName);
                                       if (chord != nil) {
                                         [self saveValue:@"buddyShortcut"
                                                   value:chord];
                                         self.hotkeyDisplayLabel.stringValue =
                                             buddy_pretty_hotkey(chord);
                                         [self stopRecordingHotkey];
                                       }
                                       return nil;
                                     }
                                     if (event.type == NSEventTypeFlagsChanged) {
                                       if (mods != 0) {
                                         self.peakFlags |= mods;
                                       } else if (self.peakFlags != 0) {
                                         NSString *chord =
                                             buddy_chord_from_flags_and_key(
                                                 self.peakFlags, nil);
                                         if (chord != nil) {
                                           [self saveValue:@"buddyShortcut"
                                                     value:chord];
                                           self.hotkeyDisplayLabel.stringValue =
                                               buddy_pretty_hotkey(chord);
                                           [self stopRecordingHotkey];
                                         } else {
                                           self.peakFlags = 0;
                                         }
                                       }
                                     }
                                     return event;
                                   }];
}

- (void)onToggleAgentEnabled:(NSSwitch *)sender {
  NSString *aid = sender.identifier;
  if (aid.length == 0)
    return;
  NSMutableSet<NSString *> *disabled = [buddy_disabled_agents_set() mutableCopy];
  if (sender.state == NSControlStateValueOn)
    [disabled removeObject:aid];
  else
    [disabled addObject:aid];
  [self saveValue:@"disabledBuddyAgents" value:disabled.allObjects];
  if (sender.state != NSControlStateValueOn) {
    NSString *curActive = opencua_string(opencua_settings(), @"activeBuddyAgent");
    NSString *curBackend = opencua_string(buddy_harness_read(), @"backend");
    if ([curActive isEqualToString:aid] || [curBackend isEqualToString:aid]) {
      NSArray<NSString *> *order =
          @[ @"claude", @"codex", @"omo", @"hermes", @"openclaw", @"grok", @"bop" ];
      NSString *fallback = nil;
      for (NSString *cand in order) {
        if (self.installedPaths[cand] != nil && ![disabled containsObject:cand]) {
          fallback = cand;
          break;
        }
      }
      if (fallback != nil) {
        [self saveValue:@"activeBuddyAgent" value:fallback];
        buddy_harness_save(@{@"backend" : fallback});
      }
    }
  }
  [self renderActiveTab];
}

- (void)onPickAgent:(NSButton *)sender {
  NSString *aid = sender.identifier;
  if (aid.length == 0)
    return;
  buddy_harness_save(@{@"backend" : aid, @"autoRoute":@NO});
  [self saveValue:@"activeBuddyAgent" value:aid];
  [self renderActiveTab];
}

- (void)openURLString:(NSString *)urlStr {
  NSURL *u = [NSURL URLWithString:urlStr];
  if (u != nil)
    [NSWorkspace.sharedWorkspace openURL:u];
}

- (void)onMicPerm:(id)sender {
  (void)sender;
  [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                           completionHandler:^(BOOL granted) {
                             dispatch_async(dispatch_get_main_queue(), ^{
                               if (!granted) {
                                 [self openURLString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"];
                               }
                               [self renderActiveTab];
                             });
                           }];
}

- (void)onAxPerm:(id)sender {
  (void)sender;
  [self openURLString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"];
}

- (void)onScreenPerm:(id)sender {
  (void)sender;
  [self openURLString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"];
}

- (void)onSpeechPerm:(id)sender {
  (void)sender;
  [self openURLString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"];
}

- (void)onRefreshPerms:(id)sender {
  (void)sender;
  [self renderActiveTab];
}

- (void)onSelectTab:(NSButton *)sender {
  [self stopRecordingHotkey];
  self.selectedTab = (BuddySettingsTab)sender.tag;
  [self updateSidebarSelection];
  [self renderActiveTab];
}

- (void)updateSidebarSelection {
  for (NSButton *btn in self.sidebarButtons) {
    BOOL active = (btn.tag == self.selectedTab);
    btn.layer.backgroundColor =
        active ? [NSColor colorWithRed:0.22 green:0.50 blue:0.96 alpha:0.92].CGColor
               : NSColor.clearColor.CGColor;
  }
}

- (void)updateHarnessResolvedUI:(NSString *)preset
                    customModel:(NSString *)customModel
                        backend:(NSString *)backend {
  if (self.harnessCustomModelField != nil) {
    self.harnessCustomModelField.enabled = [preset isEqualToString:@"custom"];
  }
  if (self.harnessResolvedLabel != nil) {
    NSString *resolved =
        buddy_resolved_model_for_backend(preset, customModel, backend);
    self.harnessResolvedLabel.stringValue = [backend isEqual:@"auto"] ? buddy_t(@"Based on your request") :
        resolved.length > 0
            ? [NSString stringWithFormat:buddy_t(@"Model: %@"), resolved]
            : buddy_t(@"Model: backend default");
  }
}

- (void)onSaveHarness:(id)sender {
  (void)sender;
  NSArray<NSString *> *models = @[ @"neon", @"opus", @"custom" ];
  NSArray<NSString *> *efforts = @[ @"low", @"medium", @"high", @"xhigh", @"max" ];
  NSString *preset =
      models[(NSUInteger)MAX(0, MIN(2, self.harnessModelSeg.selectedSegment))];
  NSString *effort =
      efforts[(NSUInteger)MAX(0, MIN(4, self.harnessEffortSeg.selectedSegment))];
  NSString *customModel =
      [self.harnessCustomModelField.stringValue
          stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
          ?: @"";
  NSString *backend =
      self.harnessBackendPopup.selectedItem.representedObject ?: @"omo";
  BOOL automatic = [backend isEqual:@"auto"];
  NSString *instructions =
      [self.harnessInstructionsView.string
          stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
          ?: buddy_harness_default_instructions();
  NSDictionary *patch = @{
    @"backend" : automatic ? (buddy_harness_read()[@"backend"] ?: @"omo") : backend,
    @"autoRoute" : @(automatic),
    @"modelPreset" : preset,
    @"customModel" : customModel,
    @"effort" : effort,
    @"customInstructions" :
        instructions.length > 0 ? instructions : buddy_harness_default_instructions(),
  };
  buddy_harness_save(patch);
  // Auto selects only from enabled agents; it must not re-enable a manual choice.
  NSMutableSet<NSString *> *disabled = [buddy_disabled_agents_set() mutableCopy];
  if ([disabled containsObject:backend]) {
    [disabled removeObject:backend];
    [self saveValue:@"disabledBuddyAgents" value:disabled.allObjects];
  }
  if (!automatic) [self saveValue:@"activeBuddyAgent" value:backend];
  [self updateHarnessResolvedUI:preset customModel:customModel backend:backend];
  if (self.harnessSavedLabel != nil)
    self.harnessSavedLabel.stringValue = buddy_t(@"Saved ✓");
}

- (void)onResetHarness:(id)sender {
  (void)sender;
  buddy_harness_save(@{
    @"autoRoute" : @YES,
    @"backend" : @"omo",
    @"modelPreset" : @"neon",
    @"customModel" : @"",
    @"effort" : @"low",
    @"customInstructions" : buddy_harness_default_instructions(),
    @"autoAttachScreen" : @YES,
    @"locale" : @"auto",
  });
  [self saveValue:@"activeBuddyAgent" value:@"omo"];
  [self renderActiveTab];
}

- (NSView *)buildHarnessTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 488, 468)];
  NSDictionary *h = buddy_harness_read();
  NSString *preset = opencua_string(h, @"modelPreset") ?: @"neon";
  NSString *customModel = opencua_string(h, @"customModel") ?: @"";
  NSString *effort = opencua_string(h, @"effort") ?: @"low";
  NSString *backend = opencua_string(h, @"backend")
                          ?: opencua_string(opencua_settings(), @"activeBuddyAgent")
                          ?: @"omo";
  if (opencua_true(h, @"autoRoute") || h.count == 0) backend = @"auto";
  NSString *instructions =
      opencua_string(h, @"customInstructions") ?: buddy_harness_default_instructions();

  [pane addSubview:bs_label(buddy_t(@"How Buddy helps"), 20, NSFontWeightBold,
                            NSColor.whiteColor, NSMakeRect(24, 424, 240, 26))];
  [pane addSubview:bs_label(buddy_t(@"Choose an agent or let Auto pick one for each question."),
                            11.5, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.58 alpha:1],
                            NSMakeRect(24, 404, 444, 16))];

  NSView *c1 = bs_card(NSMakeRect(24, 248, 440, 146));
  [c1 addSubview:bs_label(buddy_t(@"Model"), 12.5, NSFontWeightSemibold,
                          NSColor.whiteColor, NSMakeRect(16, 114, 80, 18))];
  NSSegmentedControl *mSeg =
      [NSSegmentedControl segmentedControlWithLabels:@[ @"Neon", @"Opus", buddy_t(@"Custom") ]
                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                              target:self
                                              action:@selector(onSaveHarness:)];
  mSeg.frame = NSMakeRect(104, 110, 200, 24);
  mSeg.selectedSegment = [preset isEqualToString:@"opus"] ? 1
                       : [preset isEqualToString:@"custom"] ? 2 : 0;
  self.harnessModelSeg = mSeg;
  [c1 addSubview:mSeg];

  NSTextField *cmField = [[NSTextField alloc] initWithFrame:NSMakeRect(312, 111, 114, 22)];
  cmField.placeholderString = buddy_t(@"custom id");
  cmField.stringValue = customModel;
  cmField.font = [NSFont systemFontOfSize:11.5];
  cmField.enabled = [preset isEqualToString:@"custom"];
  cmField.target = self;
  cmField.action = @selector(onSaveHarness:);
  self.harnessCustomModelField = cmField;
  [c1 addSubview:cmField];

  [c1 addSubview:bs_divider(98, 440)];

  [c1 addSubview:bs_label(buddy_t(@"Effort"), 12.5, NSFontWeightSemibold,
                          NSColor.whiteColor, NSMakeRect(16, 64, 80, 18))];
  NSSegmentedControl *eSeg =
      [NSSegmentedControl segmentedControlWithLabels:@[ buddy_t(@"Low"), buddy_t(@"Med"), buddy_t(@"High"), buddy_t(@"XHigh"), buddy_t(@"Max") ]
                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                              target:self
                                              action:@selector(onSaveHarness:)];
  eSeg.frame = NSMakeRect(104, 60, 322, 24);
  NSArray<NSString *> *effs = @[ @"low", @"medium", @"high", @"xhigh", @"max" ];
  NSUInteger eIdx = [effs indexOfObject:effort];
  eSeg.selectedSegment = eIdx == NSNotFound ? 0 : (NSInteger)eIdx;
  self.harnessEffortSeg = eSeg;
  [c1 addSubview:eSeg];

  [c1 addSubview:bs_divider(48, 440)];

  [c1 addSubview:bs_label(buddy_t(@"Agent"), 12.5, NSFontWeightSemibold,
                          NSColor.whiteColor, NSMakeRect(16, 15, 80, 18))];
  NSPopUpButton *bPop =
      [[NSPopUpButton alloc] initWithFrame:NSMakeRect(104, 11, 174, 26)
                                 pullsDown:NO];
  NSArray<NSString *> *backends =
      @[ @"auto", @"omo", @"claude", @"codex", @"hermes", @"openclaw", @"grok", @"bop" ];
  NSInteger selB = 0;
  for (NSUInteger i = 0; i < backends.count; i++) {
    NSString *bid = backends[i];
    BOOL inst = self.installedPaths[bid] != nil;
    NSString *lbl = [bid isEqual:@"auto"] ? buddy_t(@"Auto") : inst ? buddy_agent_title(bid)
                         : [NSString stringWithFormat:buddy_t(@"%@ (not installed)"), buddy_agent_title(bid)];
    [bPop addItemWithTitle:lbl];
    bPop.lastItem.representedObject = bid;
    if ([bid isEqualToString:backend])
      selB = (NSInteger)i;
  }
  [bPop selectItemAtIndex:selB];
  bPop.target = self;
  bPop.action = @selector(onSaveHarness:);
  self.harnessBackendPopup = bPop;
  [c1 addSubview:bPop];

  NSTextField *resolvedLbl = bs_label(@"", 11, NSFontWeightMedium,
                                      [NSColor colorWithWhite:0.62 alpha:1],
                                      NSMakeRect(286, 15, 140, 18));
  resolvedLbl.alignment = NSTextAlignmentRight;
  resolvedLbl.lineBreakMode = NSLineBreakByTruncatingTail;
  self.harnessResolvedLabel = resolvedLbl;
  [c1 addSubview:resolvedLbl];
  [self updateHarnessResolvedUI:preset customModel:customModel backend:backend];
  [pane addSubview:c1];

  NSView *c2 = bs_card(NSMakeRect(24, 52, 440, 186));
  [c2 addSubview:bs_label(buddy_t(@"Buddy Instructions"), 12.5,
                          NSFontWeightSemibold, NSColor.whiteColor,
                          NSMakeRect(16, 160, 200, 18))];
  [c2 addSubview:bs_label(buddy_t(@"Describe how you like to work. Buddy handles screen guidance."), 11,
                          NSFontWeightRegular, [NSColor colorWithWhite:0.52 alpha:1],
                          NSMakeRect(16, 144, 410, 14))];
  NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(14, 12, 412, 124)];
  scroll.hasVerticalScroller = YES;
  scroll.autohidesScrollers = YES;
  scroll.borderType = NSBezelBorder;
  scroll.drawsBackground = YES;
  scroll.backgroundColor = [NSColor colorWithRed:0.05 green:0.055 blue:0.07 alpha:1];
  NSTextView *tv = [[NSTextView alloc] initWithFrame:NSMakeRect(0, 0, 410, 122)];
  tv.minSize = NSMakeSize(0, 122);
  tv.maxSize = NSMakeSize(FLT_MAX, FLT_MAX);
  tv.verticallyResizable = YES;
  tv.horizontallyResizable = NO;
  tv.autoresizingMask = NSViewWidthSizable;
  tv.textContainer.containerSize = NSMakeSize(394, FLT_MAX);
  tv.textContainer.widthTracksTextView = YES;
  tv.textContainerInset = NSMakeSize(6, 6);
  tv.font = [NSFont systemFontOfSize:11.5];
  tv.textColor = NSColor.whiteColor;
  tv.backgroundColor = [NSColor colorWithRed:0.05 green:0.055 blue:0.07 alpha:1];
  tv.insertionPointColor = NSColor.whiteColor;
  tv.string = instructions;
  tv.richText = NO;
  scroll.documentView = tv;
  self.harnessInstructionsView = tv;
  [c2 addSubview:scroll];
  [pane addSubview:c2];

  NSButton *saveBtn = [NSButton buttonWithTitle:buddy_t(@"Save")
                                         target:self
                                         action:@selector(onSaveHarness:)];
  saveBtn.bezelStyle = NSBezelStyleRounded;
  saveBtn.keyEquivalent = @"\r";
  saveBtn.frame = NSMakeRect(344, 14, 120, 28);
  [pane addSubview:saveBtn];

  NSButton *rstBtn = [NSButton buttonWithTitle:buddy_t(@"Reset Default")
                                        target:self
                                        action:@selector(onResetHarness:)];
  rstBtn.bezelStyle = NSBezelStyleRounded;
  rstBtn.frame = NSMakeRect(226, 14, 110, 28);
  [pane addSubview:rstBtn];

  NSTextField *savedLbl = bs_label(@"", 11.5, NSFontWeightMedium,
                                   [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1],
                                   NSMakeRect(24, 19, 180, 18));
  self.harnessSavedLabel = savedLbl;
  [pane addSubview:savedLbl];

  return pane;
}

- (void)onReplayTour:(id)sender {
  (void)sender;
  [self saveValue:@"buddyTourCompleted" value:@NO];
}

- (void)onUiLanguage:(NSPopUpButton *)sender {
  NSString *language = sender.selectedItem.representedObject;
  buddy_set_language(language);
  [self saveValue:@"buddyUiLanguage" value:language];
  self.window.title = buddy_t(@"OpenCUA Buddy Settings");
  self.window.contentView = [self buildRootViewWithInstalledPaths:self.installedPaths tab:self.selectedTab];
}

- (NSView *)buildGeneralTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 488, 468)];
  NSDictionary *s = opencua_settings();
  BOOL followOn = opencua_true(s, @"cursorFollow");
  NSString *side = opencua_string(s, @"cursorFollowSide") ?: @"right";
  NSString *placement = opencua_string(s, @"hudPlacement") ?: @"notch";
  BOOL intelOn = s[@"buddyUseOpenCuaIntelligence"] == nil
                     ? YES
                     : opencua_true(s, @"buddyUseOpenCuaIntelligence");

  [pane addSubview:bs_label(buddy_t(@"General"), 20, NSFontWeightBold, NSColor.whiteColor,
                            NSMakeRect(24, 424, 300, 26))];
  [pane addSubview:bs_label(buddy_t(@"OpenCUA Buddy add-on: companion cursor, responses & intelligence"),
                            12, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.58 alpha:1],
                            NSMakeRect(24, 402, 444, 18))];

  NSView *c1 = bs_card(NSMakeRect(24, 258, 440, 128));
  [c1 addSubview:bs_label(buddy_t(@"Companion Cursor & Output Bubble"), 13.5, NSFontWeightSemibold,
                          NSColor.whiteColor, NSMakeRect(16, 92, 310, 20))];
  [c1 addSubview:bs_label(buddy_t(@"Follows beside your mouse and shows replies right there"),
                          11.5, NSFontWeightRegular,
                          [NSColor colorWithWhite:0.56 alpha:1],
                          NSMakeRect(16, 72, 356, 16))];
  NSSwitch *sw = [[NSSwitch alloc] initWithFrame:NSMakeRect(382, 80, 42, 24)];
  sw.state = followOn ? NSControlStateValueOn : NSControlStateValueOff;
  sw.target = self;
  sw.action = @selector(onFollowSwitch:);
  self.followSwitch = sw;
  [c1 addSubview:sw];

  [c1 addSubview:bs_divider(58, 440)];

  [c1 addSubview:bs_label(buddy_t(@"Cursor Side"), 13, NSFontWeightMedium,
                          NSColor.whiteColor, NSMakeRect(16, 18, 160, 20))];
  NSSegmentedControl *sideSeg =
      [NSSegmentedControl segmentedControlWithLabels:@[ buddy_t(@"Left"), buddy_t(@"Right") ]
                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                              target:self
                                              action:@selector(onFollowSideSeg:)];
  sideSeg.frame = NSMakeRect(274, 15, 150, 26);
  sideSeg.selectedSegment = [side isEqualToString:@"left"] ? 0 : 1;
  self.followSideSeg = sideSeg;
  [c1 addSubview:sideSeg];
  [pane addSubview:c1];

  NSView *c2 = bs_card(NSMakeRect(24, 150, 440, 94));
  [c2 addSubview:bs_label(buddy_t(@"HUD Placement"), 13.5, NSFontWeightSemibold,
                          NSColor.whiteColor, NSMakeRect(16, 58, 200, 20))];
  [c2 addSubview:bs_label(buddy_t(@"Accessible from OpenCUA menu bar › Buddy · Notch on MacBooks"),
                          11.5, NSFontWeightRegular,
                          [NSColor colorWithWhite:0.56 alpha:1],
                          NSMakeRect(16, 38, 408, 16))];
  NSSegmentedControl *plSeg =
      [NSSegmentedControl segmentedControlWithLabels:@[ buddy_t(@"Auto (Notch / OpenCUA Menu)"), buddy_t(@"Bottom") ]
                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                              target:self
                                              action:@selector(onPlacementSeg:)];
  plSeg.frame = NSMakeRect(16, 8, 286, 24);
  plSeg.selectedSegment = [placement isEqualToString:@"bottom"] ? 1 : 0;
  self.placementSeg = plSeg;
  [c2 addSubview:plSeg];
  [pane addSubview:c2];

  NSView *c3 = bs_card(NSMakeRect(24, 58, 440, 78));
  [c3 addSubview:bs_label(buddy_t(@"OpenCUA Intelligence Sync"), 13.5, NSFontWeightSemibold,
                          NSColor.whiteColor, NSMakeRect(16, 44, 280, 20))];
  [c3 addSubview:bs_label(buddy_t(@"Share learned app controls, menus, skills & active state"),
                          11.5, NSFontWeightRegular,
                          [NSColor colorWithWhite:0.56 alpha:1],
                          NSMakeRect(16, 20, 356, 18))];
  NSSwitch *isw = [[NSSwitch alloc] initWithFrame:NSMakeRect(382, 28, 42, 24)];
  isw.state = intelOn ? NSControlStateValueOn : NSControlStateValueOff;
  isw.target = self;
  isw.action = @selector(onIntelligenceSwitch:);
  self.intelligenceSwitch = isw;
  [c3 addSubview:isw];
  [pane addSubview:c3];

  [pane addSubview:bs_label(buddy_t(@"Language"), 13, NSFontWeightMedium,
                            NSColor.whiteColor, NSMakeRect(40, 19, 92, 20))];
  NSPopUpButton *language = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(132, 16, 148, 26)];
  [language addItemsWithTitles:@[buddy_t(@"Auto"), buddy_t(@"English"), buddy_t(@"한국어")]];
  NSArray *values = @[@"auto", @"en", @"ko"];
  for (NSInteger i = 0; i < language.numberOfItems; i++) {
    [language itemAtIndex:i].representedObject = values[i];
    if ([s[@"buddyUiLanguage"] isEqual:values[i]]) [language selectItemAtIndex:i];
  }
  language.target = self;
  language.action = @selector(onUiLanguage:);
  [pane addSubview:language];
  NSButton *replay = [NSButton buttonWithTitle:buddy_t(@"Replay tour") target:self action:@selector(onReplayTour:)];
  replay.frame = NSMakeRect(306, 14, 148, 30);
  [pane addSubview:replay];
  return pane;
}

- (NSView *)buildPermissionsTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 488, 468)];
  [pane addSubview:bs_label(buddy_t(@"Permissions & Onboarding"), 20, NSFontWeightBold,
                            NSColor.whiteColor, NSMakeRect(24, 424, 340, 26))];
  [pane addSubview:bs_label(buddy_t(@"Microphone, Speech Recognition, Accessibility & Screen Recording"),
                            12, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.58 alpha:1],
                            NSMakeRect(24, 402, 444, 18))];

  AVAuthorizationStatus mic =
      [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
  BOOL micOk = (mic == AVAuthorizationStatusAuthorized);
  BOOL axOk = AXIsProcessTrusted();
  BOOL screenOk = CGPreflightScreenCaptureAccess();
  NSDictionary *voiceChk = buddy_probe_voice_check();
  BOOL speechOk =
      [opencua_string(voiceChk, @"authorization") isEqualToString:@"authorized"];

  NSArray<NSDictionary *> *rows = @[
    @{
      @"title" : buddy_t(@"1. Microphone"),
      @"sub" : buddy_t(@"Hear your voice for Push-to-Talk & Buddy Voice"),
      @"ok" : @(micOk),
      @"btn" : micOk ? buddy_t(@"Granted") : buddy_t(@"Allow Mic"),
      @"sel" : @"onMicPerm:",
    },
    @{
      @"title" : buddy_t(@"2. Speech Recognition"),
      @"sub" : buddy_t(@"Transcribe voice commands locally with Apple Speech"),
      @"ok" : @(speechOk),
      @"btn" : speechOk ? buddy_t(@"Granted") : buddy_t(@"Open Settings"),
      @"sel" : @"onSpeechPerm:",
    },
    @{
      @"title" : buddy_t(@"3. Accessibility"),
      @"sub" : buddy_t(@"Drag OpenCUA into Privacy > Accessibility"),
      @"ok" : @(axOk),
      @"btn" : axOk ? buddy_t(@"Granted") : buddy_t(@"Open Settings"),
      @"sel" : @"onAxPerm:",
    },
    @{
      @"title" : buddy_t(@"4. Screen Recording"),
      @"sub" : buddy_t(@"Capture screen context & Lasso regions on demand"),
      @"ok" : @(screenOk),
      @"btn" : screenOk ? buddy_t(@"Granted") : buddy_t(@"Open Settings"),
      @"sel" : @"onScreenPerm:",
    },
  ];

  for (NSUInteger i = 0; i < rows.count; i++) {
    NSDictionary *r = rows[i];
    BOOL ok = [r[@"ok"] boolValue];
    NSView *card = bs_card(NSMakeRect(24, 314 - (CGFloat)i * 82, 440, 72));
    [card addSubview:bs_label(r[@"title"], 13.5, NSFontWeightSemibold,
                              NSColor.whiteColor, NSMakeRect(16, 40, 210, 18))];
    [card addSubview:bs_label(r[@"sub"], 11, NSFontWeightRegular,
                              [NSColor colorWithWhite:0.58 alpha:1],
                              NSMakeRect(16, 16, 300, 16))];
    NSTextField *badge =
        bs_label(ok ? buddy_t(@"● Granted") : buddy_t(@"○ Required"), 11.5, NSFontWeightSemibold,
                 ok ? [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1]
                    : [NSColor colorWithRed:1.0 green:0.62 blue:0.18 alpha:1],
                 NSMakeRect(232, 40, 88, 18));
    [card addSubview:badge];
    if (i == 0) self.micBadge = badge;
    else if (i == 1) self.speechBadge = badge;
    else if (i == 2) self.axBadge = badge;
    else self.screenBadge = badge;

    NSButton *btn = [NSButton buttonWithTitle:r[@"btn"]
                                       target:self
                                       action:NSSelectorFromString(r[@"sel"])];
    btn.bezelStyle = NSBezelStyleRounded;
    btn.enabled = !ok;
    btn.frame = NSMakeRect(326, 22, 100, 28);
    [card addSubview:btn];
    [pane addSubview:card];
  }

  NSButton *refreshBtn = [NSButton buttonWithTitle:buddy_t(@"Refresh Status")
                                            target:self
                                            action:@selector(onRefreshPerms:)];
  refreshBtn.bezelStyle = NSBezelStyleRounded;
  refreshBtn.frame = NSMakeRect(344, 18, 120, 28);
  [pane addSubview:refreshBtn];
  return pane;
}

- (NSView *)buildShortcutsTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 488, 468)];
  NSDictionary *s = opencua_settings();
  NSDictionary *h = buddy_harness_read();
  NSString *hk = opencua_string(s, @"buddyShortcut") ?: @"ctrl+opt";
  BOOL speakOn = opencua_true(s, @"buddySpeakAnswers");
  NSString *provider = opencua_string(s, @"buddyVoiceProvider") ?: @"apple-speech";
  NSString *locale = opencua_string(h, @"locale") ?: @"auto";

  [pane addSubview:bs_label(buddy_t(@"Shortcuts & Voice"), 20, NSFontWeightBold,
                            NSColor.whiteColor, NSMakeRect(24, 424, 300, 26))];
  [pane addSubview:bs_label(buddy_t(@"Push-to-Talk hotkey, spoken replies, and dictation"),
                            12, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.58 alpha:1],
                            NSMakeRect(24, 402, 440, 18))];

  NSView *c1 = bs_card(NSMakeRect(24, 300, 440, 94));
  [c1 addSubview:bs_label(buddy_t(@"Push-to-Talk Voice Hotkey"), 13.5,
                          NSFontWeightSemibold, NSColor.whiteColor,
                          NSMakeRect(16, 66, 300, 20))];
  [c1 addSubview:bs_label(buddy_t(@"Hold to talk with mic (release to send) · Quick tap to type"),
                          11.5, NSFontWeightRegular,
                          [NSColor colorWithWhite:0.56 alpha:1],
                          NSMakeRect(16, 48, 408, 16))];

  NSView *keycap = [[NSView alloc] initWithFrame:NSMakeRect(16, 8, 152, 32)];
  keycap.wantsLayer = YES;
  keycap.layer.cornerRadius = 8;
  keycap.layer.backgroundColor = [NSColor colorWithWhite:1 alpha:0.10].CGColor;
  keycap.layer.borderWidth = 1;
  keycap.layer.borderColor = [NSColor colorWithWhite:1 alpha:0.18].CGColor;
  NSTextField *hkLbl = bs_label(buddy_pretty_hotkey(hk), 14, NSFontWeightBold,
                                NSColor.whiteColor, NSMakeRect(8, 6, 136, 20));
  hkLbl.alignment = NSTextAlignmentCenter;
  self.hotkeyDisplayLabel = hkLbl;
  [keycap addSubview:hkLbl];
  [c1 addSubview:keycap];

  NSButton *recBtn = [NSButton buttonWithTitle:buddy_t(@"Record Hotkey")
                                        target:self
                                        action:@selector(onRecordHotkey:)];
  recBtn.bezelStyle = NSBezelStyleRounded;
  recBtn.frame = NSMakeRect(180, 10, 134, 28);
  self.recordHotkeyBtn = recBtn;
  [c1 addSubview:recBtn];

  NSButton *resetBtn = [NSButton buttonWithTitle:buddy_t(@"Reset (⌃⌥)")
                                          target:self
                                          action:@selector(onResetHotkey:)];
  resetBtn.bezelStyle = NSBezelStyleRounded;
  resetBtn.frame = NSMakeRect(324, 10, 100, 28);
  [c1 addSubview:resetBtn];
  [pane addSubview:c1];

  NSView *c2 = bs_card(NSMakeRect(24, 14, 440, 274));
  NSString *streamLabel = buddy_t(@"Show Answers as They Arrive");
  [c2 addSubview:bs_label(streamLabel, 13.5, NSFontWeightSemibold, NSColor.whiteColor,
                          NSMakeRect(16, 242, 350, 20))];
  NSSwitch *stream = [[NSSwitch alloc] initWithFrame:NSMakeRect(382, 240, 42, 24)];
  stream.accessibilityLabel = streamLabel;
  stream.state = buddy_stream_answers(s) ? NSControlStateValueOn : NSControlStateValueOff;
  stream.target = self;
  stream.action = @selector(onStreamAnswersSwitch:);
  self.streamAnswersSwitch = stream;
  [c2 addSubview:stream];
  [c2 addSubview:bs_divider(234, 440)];
  BOOL elevenReady = buddy_api_is_connected(@"elevenlabs");
  [c2 addSubview:bs_label(buddy_t(@"Speak Replies Automatically"), 13.5,
                          NSFontWeightSemibold, NSColor.whiteColor,
                          NSMakeRect(16, 208, 300, 20))];
  [c2 addSubview:bs_label(
                     elevenReady ? buddy_t(@"ElevenLabs connected · Reply voice is the macOS fallback")
                                 : buddy_t(@"Read answers aloud when they’re ready."),
                     10.5, NSFontWeightRegular,
                     [NSColor colorWithWhite:0.54 alpha:1],
                     NSMakeRect(16, 190, 360, 14))];
  NSSwitch *vsw = [[NSSwitch alloc] initWithFrame:NSMakeRect(382, 198, 42, 24)];
  vsw.state = speakOn ? NSControlStateValueOn : NSControlStateValueOff;
  vsw.target = self;
  vsw.action = @selector(onVoiceReplySwitch:);
  self.voiceReplySwitch = vsw;
  [c2 addSubview:vsw];

  [c2 addSubview:bs_divider(180, 440)];

  [c2 addSubview:bs_label(buddy_t(@"Reply voice"), 13, NSFontWeightMedium,
                          NSColor.whiteColor, NSMakeRect(16, 155, 150, 18))];
  NSPopUpButton *voicePop =
      [[NSPopUpButton alloc] initWithFrame:NSMakeRect(174, 151, 250, 26) pullsDown:NO];
  [voicePop addItemWithTitle:buddy_t(@"Auto (match answer language)")];
  voicePop.lastItem.representedObject = @"auto";
  NSString *selectedVoice = opencua_string(s, @"buddyTtsVoice") ?: @"auto";
  for (NSDictionary *voice in buddy_installed_voices()) {
    NSString *name = voice[@"name"];
    NSString *title = [NSString stringWithFormat:@"%@ (%@)", name, voice[@"locale"]];
    if ([voicePop itemWithTitle:title]) continue;
    [voicePop addItemWithTitle:title];
    voicePop.lastItem.representedObject = name;
    if ([name isEqualToString:selectedVoice]) [voicePop selectItem:voicePop.lastItem];
  }
  voicePop.target = self;
  voicePop.action = @selector(onReplyVoicePopup:);
  self.replyVoicePopup = voicePop;
  [c2 addSubview:voicePop];
  [c2 addSubview:bs_label(
      buddy_t(@"Uses this voice for its language and a matching voice for other languages."),
      10.5, NSFontWeightRegular, [NSColor colorWithWhite:0.54 alpha:1], NSMakeRect(16, 135, 408, 14))];

  [c2 addSubview:bs_label(buddy_t(@"Input & reply language"), 13, NSFontWeightMedium,
                          NSColor.whiteColor, NSMakeRect(16, 112, 154, 18))];
  NSPopUpButton *locPop =
      [[NSPopUpButton alloc] initWithFrame:NSMakeRect(174, 108, 250, 26)
                                 pullsDown:NO];
  NSString *sysLoc = buddy_system_locale_id();
  NSArray<NSArray<NSString *> *> *locales = @[
    @[ @"auto", [NSString stringWithFormat:buddy_t(@"Auto (System: %@)"), sysLoc] ],
    @[ @"en-US", buddy_t(@"English (en-US)") ],
    @[ @"ko-KR", buddy_t(@"Korean — 한국어 (ko-KR)") ],
    @[ @"ja-JP", buddy_t(@"Japanese — 日本語 (ja-JP)") ],
    @[ @"zh-CN", buddy_t(@"Chinese — 中文 (zh-CN)") ],
    @[ @"es-ES", buddy_t(@"Spanish — Español (es-ES)") ],
    @[ @"fr-FR", buddy_t(@"French — Français (fr-FR)") ],
    @[ @"de-DE", buddy_t(@"German — Deutsch (de-DE)") ],
  ];
  NSInteger selLoc = 0;
  BOOL matchedLoc = NO;
  for (NSUInteger i = 0; i < locales.count; i++) {
    [locPop addItemWithTitle:locales[i][1]];
    locPop.lastItem.representedObject = locales[i][0];
    if ([locales[i][0].lowercaseString isEqualToString:locale.lowercaseString]) {
      selLoc = (NSInteger)i;
      matchedLoc = YES;
    }
  }
  if (!matchedLoc && locale.length > 0) {
    [locPop addItemWithTitle:locale];
    locPop.lastItem.representedObject = locale;
    selLoc = (NSInteger)locales.count;
  }
  [locPop selectItemAtIndex:selLoc];
  locPop.target = self;
  locPop.action = @selector(onVoiceLocalePopup:);
  self.voiceLocalePopup = locPop;
  [c2 addSubview:locPop];

  [c2 addSubview:bs_divider(104, 440)];

  [c2 addSubview:bs_label(buddy_t(@"Dictation Engine"), 13, NSFontWeightMedium,
                          NSColor.whiteColor, NSMakeRect(16, 76, 240, 18))];
  NSSegmentedControl *vpSeg =
      [NSSegmentedControl segmentedControlWithLabels:@[ @"Apple AI", @"Hex", @"Gemini", @"ElevenLabs" ]
                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                              target:self
                                              action:@selector(onVoiceProviderSeg:)];
  vpSeg.frame = NSMakeRect(16, 44, 408, 24);
  NSArray<NSString *> *vpVals = @[ @"apple-speech", @"hex", @"gemini", @"elevenlabs" ];
  NSUInteger vpIdx = [vpVals indexOfObject:provider];
  vpSeg.selectedSegment = vpIdx == NSNotFound ? 0 : (NSInteger)vpIdx;
  self.voiceProviderSeg = vpSeg;
  [c2 addSubview:vpSeg];

  BOOL engineReady = NO;
  NSString *actionTitle = nil;
  NSString *engineStatus =
      buddy_voice_engine_status(provider, &engineReady, &actionTitle);
  CGFloat statusW = actionTitle.length > 0 ? 302 : 408;
  NSTextField *statusLbl =
      bs_label(engineStatus, 11, NSFontWeightMedium,
               engineReady ? [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1]
                           : [NSColor colorWithRed:1.0 green:0.62 blue:0.18 alpha:1],
               NSMakeRect(16, 14, statusW, 18));
  statusLbl.lineBreakMode = NSLineBreakByTruncatingTail;
  self.voiceEngineStatusLabel = statusLbl;
  [c2 addSubview:statusLbl];

  if (actionTitle.length > 0) {
    NSButton *actBtn = [NSButton buttonWithTitle:actionTitle
                                          target:self
                                          action:@selector(onVoiceEngineAction:)];
    actBtn.bezelStyle = NSBezelStyleRounded;
    actBtn.frame = NSMakeRect(324, 10, 100, 26);
    self.voiceEngineActionBtn = actBtn;
    [c2 addSubview:actBtn];
  } else {
    self.voiceEngineActionBtn = nil;
  }
  [pane addSubview:c2];

  return pane;
}

- (NSView *)buildApiKeyCardAtY:(CGFloat)y
                         title:(NSString *)title
                      subtitle:(NSString *)subtitle
                      provider:(NSString *)provider
                       editing:(BOOL)editing
                   placeholder:(NSString *)placeholder
                    connectSel:(SEL)connectSel
                     changeSel:(SEL)changeSel
                     cancelSel:(SEL)cancelSel
                     removeSel:(SEL)removeSel
                      fieldOut:(NSSecureTextField **)fieldOut
                     statusOut:(NSTextField **)statusOut {
  NSDictionary *meta = buddy_api_provider_status(provider);
  BOOL connected = buddy_api_is_connected(provider);
  NSView *card = bs_card(NSMakeRect(24, y, 440, 152));
  [card addSubview:bs_label(title, 14, NSFontWeightSemibold, NSColor.whiteColor,
                            NSMakeRect(16, 118, 250, 20))];
  [card addSubview:bs_label(subtitle, 11.5, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.56 alpha:1],
                            NSMakeRect(16, 98, 408, 16))];

  NSTextField *badge =
      bs_label(connected ? buddy_t(@"● Connected") : buddy_t(@"○ Not connected"), 11.5,
               NSFontWeightSemibold,
               connected ? [NSColor colorWithRed:0.22 green:0.84 blue:0.48 alpha:1]
                         : [NSColor colorWithWhite:0.56 alpha:1],
               NSMakeRect(310, 119, 116, 18));
  badge.alignment = NSTextAlignmentRight;
  [card addSubview:badge];

  [card addSubview:bs_divider(86, 440)];

  if (connected && !editing) {
    NSString *masked = opencua_string(meta, @"maskedKey") ?: @"••••••••";
    NSString *hash = opencua_string(meta, @"keyHash") ?: @"";
    NSString *display =
        hash.length > 0 ? [NSString stringWithFormat:@"%@  ·  %@", masked, hash]
                        : masked;
    NSTextField *keyLbl = bs_label(display, 12, NSFontWeightMedium,
                                   [NSColor colorWithWhite:0.86 alpha:1],
                                   NSMakeRect(16, 52, 408, 18));
    keyLbl.font = [NSFont monospacedSystemFontOfSize:11.5
                                              weight:NSFontWeightMedium];
    [card addSubview:keyLbl];

    NSButton *changeBtn = [NSButton buttonWithTitle:buddy_t(@"Change Key")
                                             target:self
                                             action:changeSel];
    changeBtn.bezelStyle = NSBezelStyleRounded;
    changeBtn.frame = NSMakeRect(16, 14, 112, 28);
    [card addSubview:changeBtn];

    NSButton *rmBtn = [NSButton buttonWithTitle:buddy_t(@"Remove")
                                         target:self
                                         action:removeSel];
    rmBtn.bezelStyle = NSBezelStyleRounded;
    rmBtn.frame = NSMakeRect(136, 14, 86, 28);
    [card addSubview:rmBtn];

    NSTextField *stLbl = bs_label(buddy_t(@"Stored masked & verified (0600)"), 11,
                                  NSFontWeightRegular,
                                  [NSColor colorWithWhite:0.52 alpha:1],
                                  NSMakeRect(232, 19, 194, 16));
    stLbl.alignment = NSTextAlignmentRight;
    [card addSubview:stLbl];
    if (statusOut != NULL) *statusOut = stLbl;
    if (fieldOut != NULL) *fieldOut = nil;
  } else {
    NSSecureTextField *sf =
        [[NSSecureTextField alloc] initWithFrame:NSMakeRect(16, 46, 304, 24)];
    sf.placeholderString = placeholder;
    sf.font = [NSFont systemFontOfSize:12];
    sf.target = self;
    sf.action = connectSel;
    [card addSubview:sf];
    if (fieldOut != NULL) *fieldOut = sf;

    NSButton *saveBtn = [NSButton buttonWithTitle:buddy_t(@"Connect")
                                           target:self
                                           action:connectSel];
    saveBtn.bezelStyle = NSBezelStyleRounded;
    saveBtn.frame = NSMakeRect(328, 44, 96, 28);
    [card addSubview:saveBtn];

    if (connected && editing) {
      NSButton *cancelBtn = [NSButton buttonWithTitle:buddy_t(@"Cancel")
                                               target:self
                                               action:cancelSel];
      cancelBtn.bezelStyle = NSBezelStyleRounded;
      cancelBtn.frame = NSMakeRect(344, 12, 80, 24);
      [card addSubview:cancelBtn];
    }

    NSTextField *stLbl =
        bs_label(buddy_t(@"Key is masked, hashed (SHA-256) and verified live on save"), 11,
                 NSFontWeightRegular, [NSColor colorWithWhite:0.54 alpha:1],
                 NSMakeRect(16, 15, connected && editing ? 320 : 408, 16));
    stLbl.lineBreakMode = NSLineBreakByTruncatingTail;
    [card addSubview:stLbl];
    if (statusOut != NULL) *statusOut = stLbl;
  }
  return card;
}

- (NSView *)buildApiKeysTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 488, 468)];
  [pane addSubview:bs_label(buddy_t(@"API Keys"), 20, NSFontWeightBold,
                            NSColor.whiteColor, NSMakeRect(24, 424, 300, 26))];
  [pane addSubview:bs_label(buddy_t(@"Connect Gemini (dictation) & ElevenLabs (Scribe STT + AI voice)"),
                            12, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.58 alpha:1],
                            NSMakeRect(24, 402, 444, 18))];

  NSSecureTextField *gField = nil;
  NSTextField *gStatus = nil;
  [pane addSubview:[self buildApiKeyCardAtY:234
                                      title:@"Google Gemini API"
                                   subtitle:buddy_t(@"Live speech transcription with Gemini 2.5 Flash")
                                   provider:@"gemini"
                                    editing:self.editingGeminiKey
                                placeholder:@"AIza…"
                                 connectSel:@selector(onConnectGemini:)
                                  changeSel:@selector(onChangeGemini:)
                                  cancelSel:@selector(onCancelGemini:)
                                  removeSel:@selector(onRemoveGemini:)
                                   fieldOut:&gField
                                  statusOut:&gStatus]];
  self.geminiKeyField = gField;
  self.geminiStatusLabel = gStatus;

  NSSecureTextField *eField = nil;
  NSTextField *eStatus = nil;
  [pane addSubview:[self buildApiKeyCardAtY:66
                                      title:@"ElevenLabs API"
                                   subtitle:buddy_t(@"Scribe v2 live dictation & Eleven Flash v2.5 voice replies")
                                   provider:@"elevenlabs"
                                    editing:self.editingElevenKey
                                placeholder:@"sk_…"
                                 connectSel:@selector(onConnectEleven:)
                                  changeSel:@selector(onChangeEleven:)
                                  cancelSel:@selector(onCancelEleven:)
                                  removeSel:@selector(onRemoveEleven:)
                                   fieldOut:&eField
                                  statusOut:&eStatus]];
  self.elevenKeyField = eField;
  self.elevenStatusLabel = eStatus;
  return pane;
}

- (NSView *)buildAgentsTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 488, 468)];
  NSDictionary *s = opencua_settings();
  NSString *active = opencua_string(buddy_harness_read(), @"backend")
                         ?: opencua_string(s, @"activeBuddyAgent")
                         ?: @"claude";
  NSSet<NSString *> *disabled = buddy_disabled_agents_set();

  [pane addSubview:bs_label(buddy_t(@"Agents & Bots"), 20, NSFontWeightBold,
                            NSColor.whiteColor, NSMakeRect(24, 420, 300, 26))];
  [pane addSubview:bs_label(buddy_t(@"Toggle which installed agents appear in Buddy (binary path shown below)"),
                            11.5, NSFontWeightRegular,
                            [NSColor colorWithWhite:0.58 alpha:1],
                            NSMakeRect(24, 398, 444, 18))];

  NSArray<NSString *> *all =
      @[ @"claude", @"codex", @"omo", @"hermes", @"openclaw", @"grok", @"bop" ];
  NSView *card = bs_card(NSMakeRect(24, 36, 440, 352));
  for (NSUInteger i = 0; i < all.count; i++) {
    NSString *aid = all[i];
    NSString *binPath = self.installedPaths[aid];
    BOOL inst = (binPath.length > 0);
    BOOL enabled = inst && ![disabled containsObject:aid];
    BOOL isAct = enabled && [active isEqualToString:aid];
    CGFloat y = 304 - (CGFloat)i * 48;
    if (i > 0)
      [card addSubview:bs_divider(y + 42, 440)];

    [card addSubview:bs_label(buddy_agent_title(aid), 13,
                              enabled ? NSFontWeightSemibold : NSFontWeightRegular,
                              enabled ? NSColor.whiteColor
                                      : [NSColor colorWithWhite:0.45 alpha:1],
                              NSMakeRect(16, y + 16, 175, 18))];
    NSString *sub = inst ? [binPath stringByAbbreviatingWithTildeInPath]
                         : buddy_t(@"Not installed");
    [card addSubview:bs_label(sub, 10.5, NSFontWeightRegular,
                              [NSColor colorWithWhite:0.48 alpha:1],
                              NSMakeRect(16, y + 2, 225, 14))];
    if (inst) {
      NSSwitch *sw = [[NSSwitch alloc] initWithFrame:NSMakeRect(264, y + 8, 42, 24)];
      sw.identifier = aid;
      sw.state = enabled ? NSControlStateValueOn : NSControlStateValueOff;
      sw.target = self;
      sw.action = @selector(onToggleAgentEnabled:);
      [card addSubview:sw];

      if (enabled) {
        NSButton *btn = [NSButton buttonWithTitle:isAct ? buddy_t(@"Active") : buddy_t(@"Use")
                                           target:self
                                           action:@selector(onPickAgent:)];
        btn.identifier = aid;
        btn.bezelStyle = NSBezelStyleRounded;
        btn.enabled = !isAct;
        btn.frame = NSMakeRect(334, y + 6, 90, 26);
        [card addSubview:btn];
      }
    }
  }
  [pane addSubview:card];
  return pane;
}

- (void)onWritingSwitch:(NSSwitch *)sender {
  [self saveValue:sender.identifier value:@(sender.state == NSControlStateValueOn)];
  if ([sender.identifier isEqual:@"buddyWriting"]) [self renderActiveTab];
}

- (void)onWritingModel:(NSSegmentedControl *)sender {
  [self saveValue:@"buddyWritingModel" value:sender.selectedSegment == 1 ? @"apple" : @"local"];
}

- (void)onSaveWritingBlocks:(id)sender {
  NSString *apps = self.writingApps.stringValue;
  NSString *sites = self.writingSites.stringValue;
  [self saveValue:@"buddyWritingBlockedApps" value:apps];
  [self saveValue:@"buddyWritingBlockedSites" value:sites];
}

- (void)refreshWritingWords:(NSButton *)forget {
  NSArray<NSString *> *words = writing_learned();
  [self.writingWords removeAllItems];
  [self.writingWords addItemsWithTitles:words.count ? words : @[ buddy_t(@"No learned words") ]];
  self.writingWords.enabled = forget.enabled = words.count > 0;
}

- (void)onForgetWritingWord:(NSButton *)sender {
  NSString *word = self.writingWords.titleOfSelectedItem;
  if (self.writingWords.enabled && word.length)
    writing_forget(word);
  [self refreshWritingWords:sender];
}

- (NSView *)buildWritingTab {
  NSView *pane = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 487, 468)];
  NSDictionary *s = opencua_settings();
  NSColor *hint = [NSColor colorWithWhite:0.75 alpha:1];
  void (^toggle)(NSView *, NSString *, NSString *, CGFloat) =
      ^(NSView *view, NSString *key, NSString *title, CGFloat y) {
        [view addSubview:bs_label(buddy_t(title), 13, NSFontWeightMedium, NSColor.whiteColor,
                                  NSMakeRect(14, y + 2, 354, 20))];
        NSSwitch *sw = [[NSSwitch alloc] initWithFrame:NSMakeRect(382, y, 42, 24)];
        sw.identifier = key;
        sw.state = opencua_true(s, key) ? NSControlStateValueOn : NSControlStateValueOff;
        sw.target = self;
        sw.action = @selector(onWritingSwitch:);
        [view addSubview:sw];
      };
  [pane addSubview:bs_label(buddy_t(@"Writing"), 20, NSFontWeightBold, NSColor.whiteColor,
                            NSMakeRect(24, 426, 439, 26))];
  [pane addSubview:bs_label(buddy_t(@"Tab: accept word    `: accept line    Esc: dismiss"),
                            12, NSFontWeightRegular, hint, NSMakeRect(24, 405, 439, 18))];

  NSView *options = bs_card(NSMakeRect(24, 239, 439, 158));
  [pane addSubview:options];
  toggle(options, @"buddyWriting", @"Inline suggestions · Switch off to pause", 125);
  [options addSubview:bs_label(buddy_t(@"Model"), 13, NSFontWeightMedium, NSColor.whiteColor,
                               NSMakeRect(14, 96, 160, 20))];
  NSSegmentedControl *model =
      [NSSegmentedControl segmentedControlWithLabels:@[ buddy_t(@"Local"), @"Apple" ]
                                        trackingMode:NSSegmentSwitchTrackingSelectOne
                                              target:self action:@selector(onWritingModel:)];
  model.frame = NSMakeRect(233, 93, 192, 26);
  model.selectedSegment = [s[@"buddyWritingModel"] isEqual:@"local"] ? 0 : 1;
  [options addSubview:model];
  NSString *status = writing_model_available()
      ? buddy_t(@"Apple available · Both models run on this Mac.")
      : buddy_t(@"Apple unavailable · Local will be used instead.");
  if (opencua_true(s, @"buddyWriting") && (!AXIsProcessTrusted() || !CGPreflightListenEventAccess()))
    status = buddy_t(@"Writing needs Accessibility and Input Monitoring.");
  [options addSubview:bs_label(status, 12, NSFontWeightRegular, hint, NSMakeRect(14, 72, 411, 18))];
  toggle(options, @"buddyWritingContext", @"Use window titles and visible text for context", 40);
  toggle(options, @"buddyWritingLearn", @"Remember names on this Mac after two uses", 9);

  NSView *blocks = bs_card(NSMakeRect(24, 126, 439, 105));
  [pane addSubview:blocks];
  [blocks addSubview:bs_label(buddy_t(@"Exclude from suggestions · Separate with commas"),
                              12, NSFontWeightSemibold, NSColor.whiteColor,
                              NSMakeRect(14, 76, 329, 19))];
  NSButton *save = [NSButton buttonWithTitle:buddy_t(@"Save") target:self
                                      action:@selector(onSaveWritingBlocks:)];
  save.frame = NSMakeRect(345, 71, 82, 30);
  [blocks addSubview:save];
  for (NSInteger i = 0; i < 2; i++) {
    CGFloat y = i ? 10 : 42;
    [blocks addSubview:bs_label(i ? buddy_t(@"Sites") : buddy_t(@"Apps"), 13,
                                NSFontWeightMedium, NSColor.whiteColor, NSMakeRect(14, y + 2, 54, 20))];
    NSString *key = i ? @"buddyWritingBlockedSites" : @"buddyWritingBlockedApps";
    NSTextField *field = [NSTextField textFieldWithString:opencua_string(s, key) ?: @""];
    field.frame = NSMakeRect(72, y, 352, 24);
    field.usesSingleLineMode = YES;
    field.placeholderString = i ? buddy_t(@"Bare domains, e.g. example.com")
                                : buddy_t(@"App names or bundle IDs");
    field.toolTip = field.placeholderString;
    [blocks addSubview:field];
    if (i) self.writingSites = field;
    else self.writingApps = field;
  }

  NSView *stats = bs_card(NSMakeRect(24, 14, 439, 104));
  [pane addSubview:stats];
  NSTextField *summary = bs_label(writing_summary(), 12, NSFontWeightMedium, NSColor.whiteColor,
                                  NSMakeRect(14, 64, 411, 33));
  summary.toolTip = summary.stringValue;
  [stats addSubview:summary];
  NSString *activity = [NSString stringWithFormat:buddy_t(@"Last 7 days: %@"), writing_activity()];
  [stats addSubview:bs_label(activity, 12, NSFontWeightRegular, hint, NSMakeRect(14, 44, 411, 18))];
  [stats addSubview:bs_label(buddy_t(@"Learned words"), 13, NSFontWeightMedium,
                             NSColor.whiteColor, NSMakeRect(14, 13, 115, 20))];
  NSPopUpButton *words = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(131, 9, 201, 28)
                                                   pullsDown:NO];
  [stats addSubview:words];
  self.writingWords = words;
  NSButton *forget = [NSButton buttonWithTitle:buddy_t(@"Forget") target:self
                                        action:@selector(onForgetWritingWord:)];
  forget.frame = NSMakeRect(337, 8, 90, 30);
  [stats addSubview:forget];
  [self refreshWritingWords:forget];
  return pane;
}

- (void)renderActiveTab {
  for (NSView *v in [self.detailContainer.subviews copy])
    [v removeFromSuperview];
  NSView *tabView = nil;
  switch (self.selectedTab) {
  case BuddySettingsTabHarness:
    tabView = [self buildHarnessTab];
    break;
  case BuddySettingsTabGeneral:
    tabView = [self buildGeneralTab];
    break;
  case BuddySettingsTabPermissions:
    tabView = [self buildPermissionsTab];
    break;
  case BuddySettingsTabShortcuts:
    tabView = [self buildShortcutsTab];
    break;
  case BuddySettingsTabApiKeys:
    tabView = [self buildApiKeysTab];
    break;
  case BuddySettingsTabAgents:
    tabView = [self buildAgentsTab];
    break;
  case BuddySettingsTabWriting:
    tabView = [self buildWritingTab];
    break;
  }
  if (tabView != nil)
    [self.detailContainer addSubview:tabView];
}

- (NSView *)buildRootViewWithInstalledPaths:(NSDictionary<NSString *, NSString *> *)paths
                                        tab:(BuddySettingsTab)tab {
  self.installedPaths = paths ?: @{};
  self.selectedTab = tab;
  self.sidebarButtons = [NSMutableArray new];

  NSView *root = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 680, 468)];
  root.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
  root.wantsLayer = YES;
  root.layer.backgroundColor =
      [NSColor colorWithRed:0.085 green:0.090 blue:0.105 alpha:1].CGColor;

  NSVisualEffectView *sidebar =
      [[NSVisualEffectView alloc] initWithFrame:NSMakeRect(0, 0, 192, 468)];
  sidebar.material = NSVisualEffectMaterialSidebar;
  sidebar.blendingMode = NSVisualEffectBlendingModeWithinWindow;
  sidebar.state = NSVisualEffectStateActive;
  sidebar.wantsLayer = YES;
  sidebar.layer.backgroundColor =
      [NSColor colorWithRed:0.06 green:0.065 blue:0.08 alpha:0.92].CGColor;
  [root addSubview:sidebar];

  [sidebar addSubview:bs_label(buddy_t(@"OpenCUA Buddy"), 14.5, NSFontWeightBold,
                               NSColor.whiteColor, NSMakeRect(18, 424, 156, 22))];

  NSArray<NSArray *> *nav = @[
    @[ buddy_t(@"Assistant"), @"sparkles" ],
    @[ buddy_t(@"General"), @"slider.horizontal.3" ],
    @[ buddy_t(@"Permissions"), @"lock.shield.fill" ],
    @[ buddy_t(@"Shortcuts & Voice"), @"command" ],
    @[ buddy_t(@"API Keys"), @"key.fill" ],
    @[ buddy_t(@"Agents & Bots"), @"cpu" ],
    @[ buddy_t(@"Writing"), @"pencil" ],
  ];
  for (NSUInteger i = 0; i < nav.count; i++) {
    NSButton *btn = [[NSButton alloc]
        initWithFrame:NSMakeRect(12, 372 - (CGFloat)i * 36, 168, 32)];
    btn.bordered = NO;
    btn.wantsLayer = YES;
    btn.layer.cornerRadius = 8;
    btn.alignment = NSTextAlignmentLeft;
    btn.imagePosition = NSImageLeft;
    btn.title = [NSString stringWithFormat:@"  %@", nav[i][0]];
    btn.font = [NSFont systemFontOfSize:13 weight:NSFontWeightMedium];
    btn.contentTintColor = NSColor.whiteColor;
    btn.image = [NSImage imageWithSystemSymbolName:nav[i][1]
                          accessibilityDescription:nav[i][0]];
    btn.tag = (NSInteger)i;
    btn.target = self;
    btn.action = @selector(onSelectTab:);
    [sidebar addSubview:btn];
    [self.sidebarButtons addObject:btn];
  }

  NSView *sep = [[NSView alloc] initWithFrame:NSMakeRect(192, 0, 1, 468)];
  sep.wantsLayer = YES;
  sep.layer.backgroundColor = [NSColor colorWithWhite:1.0 alpha:0.08].CGColor;
  [root addSubview:sep];

  self.detailContainer =
      [[NSView alloc] initWithFrame:NSMakeRect(193, 0, 487, 468)];
  [root addSubview:self.detailContainer];

  [self updateSidebarSelection];
  [self renderActiveTab];
  return root;
}

- (void)showWindowWithInstalledPaths:(NSDictionary<NSString *, NSString *> *)paths {
  if (self.window == nil) {
    NSWindow *win = [[NSWindow alloc]
        initWithContentRect:NSMakeRect(0, 0, 680, 468)
                  styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
                    backing:NSBackingStoreBuffered
                      defer:NO];
    win.title = buddy_t(@"OpenCUA Buddy Settings");
    win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    win.titlebarAppearsTransparent = YES;
    win.backgroundColor =
        [NSColor colorWithRed:0.085 green:0.090 blue:0.105 alpha:1];
    win.releasedWhenClosed = NO;
    win.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace;
    win.delegate = self;
    [win center];
    self.window = win;
  }
  self.window.contentView =
      [self buildRootViewWithInstalledPaths:paths tab:self.selectedTab];
  [NSApp activateIgnoringOtherApps:YES];
  [self.window makeKeyAndOrderFront:nil];
}
@end
