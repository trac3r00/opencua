#import "../buddy-writing-controller.h"
#import "../buddy-secrets.h"

@interface RecordingUpload : NSObject <BuddyVoiceUpload>
@property(nonatomic) BOOL started;
@property(nonatomic) BOOL stopped;
@end
@implementation RecordingUpload
- (void)resume { self.started = YES; }
- (void)cancel { self.stopped = YES; }
@end

static int failures;
#define CHECK(...) do { if (!(__VA_ARGS__)) { failures++; fprintf(stderr, "FAIL %d: %s\n", __LINE__, #__VA_ARGS__); } } while (0)

int main(void) {
  @autoreleasepool {
    if (![NSProcessInfo.processInfo.environment[@"OPENCUA_STATE_DIR"].lastPathComponent hasPrefix:@"buddy-writing."] ||
        [NSFileManager.defaultManager fileExistsAtPath:opencua_state_path(@"buddy")]) return 64;
    NSDictionary *config = @{@"buddyWriting":@YES, @"buddyWritingBlockedSites":@"Private.example, bank.example",
                             @"buddyWritingBlockedApps":@"Mail, org.blocked"};
    CHECK(!writing_enabled(@{}));
    RecordingUpload *request = [RecordingUpload new];
    BuddyVoiceTurn *turn = [BuddyVoiceTurn new];
    [turn cancel];
    CHECK(![turn start:request] && !request.started);
    BuddyVoiceTurn *next = [BuddyVoiceTurn new];
    CHECK([next start:request] && request.started);
    [next cancel];
    CHECK(request.stopped);
    CHECK(!writing_origins_allowed(config, @[@"editor.example", @"id.bank.example"]));
    CHECK(!writing_origins_allowed(config, @[@"editor.example", @""]));
    CHECK(writing_origins_allowed(config, @[@"editor.example", @"work.example"]));
    CHECK(writing_enabled(config));
    CHECK(!writing_enabled(@{@"buddyWriting":@"true"}));
    CHECK(!writing_allowed(config, @"com.apple.Terminal", @"Terminal", nil, @"AXTextArea", @""));
    CHECK(!writing_allowed(config, @"com.apple.mail", @"Mail", nil, @"AXTextField", @""));
    CHECK(!writing_allowed(config, @"org.blocked", @"Work", nil, @"AXTextArea", @""));
    CHECK(!writing_allowed(config, @"com.apple.Safari", @"Safari", nil, @"AXTextField", @""));
    CHECK(!writing_allowed(config, @"com.apple.Safari", @"Safari", @"id.private.example", @"AXTextField", @""));
    CHECK(writing_allowed(config, @"com.apple.Safari", @"Safari", @"notprivate.example", @"AXTextField", @""));
    for (NSString *site in @[@"bank.example/login", @"*.bank.example", @"https://BANK.example:443/login"]) {
      CHECK(!writing_allowed(@{@"buddyWritingBlockedSites":site}, @"com.apple.Safari", @"Safari",
                             @"login.bank.example", @"AXTextArea", @""));
    }
    for (NSString *hint in @[@"AXSecureTextField", @"One-time code", @"cardNumber", @"CVV",
                              @"인증번호", @"비밀번호", @"카드 번호", @"OTP", @"cc-number"])
      CHECK(!writing_allowed(config, @"org.editor", @"Editor", nil, @"AXTextField", hint));
    CHECK(writing_allowed(config, @"org.editor", @"Editor", nil, @"AXTextArea", @"본문"));
    CHECK(!writing_allowed(config, @"org.editor", @"Editor", nil, @"AXButton", @""));
    CHECK([writing_next(@" weekly design review") isEqual:@" weekly"]);
    CHECK([writing_next(@"검토 부탁드립니다") isEqual:@"검토"]);
    CHECK([writing_continuation(@"우리 ", @"일정을 확인하겠습니다.\nnext", @"") isEqual:@"일정을 확인하겠습니다."]);
    CHECK([writing_continuation(@"See you", @"tomorrow at noon", @" at noon") isEqual:@" tomorrow"]);
    CHECK(!writing_continuation(@"hello", @"hello", @""));
    CHECK([writing_continuation(@"회의는 내일 오후 ", @"오후 2시 ", @" 열립니다.") isEqual:@"2시"]);
    CHECK([writing_continuation(@"Thank you for your ", @"Thank you for your collaboration on the project.",
                                @" on the project.") isEqual:@"collaboration"]);
    CHECK(!writing_continuation(@"Hello ", @"world", @"world"));
    CHECK(!writing_continuation(@"Question", @"\u202Ehidden", @""));
    CHECK(!writing_continuation(@"Hello ", @"Hello world.", @" world."));
    CHECK([writing_continuation(@"Thanks for ", @"helping", @"today") isEqual:@"helping "]);
    CHECK([writing_word(@"Meet OpenC", @[@"OpenCUA"]) isEqual:@"UA"]);
    CHECK([writing_word(@"새로운 버", @[@"버디"]) isEqual:@"디"]);
    CHECK(!writing_word(@"OpenCUA", @[@"OpenCUA"]));
    CHECK(writing_action(48, 0, YES) == WritingWord);
    CHECK(writing_action(50, 0, YES) == WritingLine);
    CHECK(writing_action(53, 0, YES) == WritingDismiss);
    CHECK(writing_action(48, 0, NO) == WritingPass);
    CHECK(writing_action(48, kCGEventFlagMaskShift, YES) == WritingPass);
    CHECK(writing_action(48, kCGEventFlagMaskCommand, YES) == WritingPass);
    CHECK(writing_action(0, 0, YES) == WritingPass);
    NSRect visible = NSMakeRect(-1280, 20, 1280, 800);
    for (NSValue *point in @[[NSValue valueWithPoint:NSMakePoint(-1275, 22)],
                              [NSValue valueWithPoint:NSMakePoint(-20, 795)]]) {
      NSRect caret = NSMakeRect(point.pointValue.x, point.pointValue.y, 1, 18);
      NSRect frame = writing_position(caret, visible, 256, YES);
      CHECK(NSContainsRect(visible, frame) && !NSIntersectsRect(caret, frame));
    }
    CHECK(!writing_model_available());
    NSString *longText = [@"x" stringByPaddingToLength:1024 withString:@"x" startingAtIndex:0];
    NSDictionary *old = @{@"element":@"editor", @"window":@1, @"pid":@90, @"host":@"work.example",
                          @"location":@2048, @"before":longText, @"after":@"!"};
    NSMutableDictionary *updated = old.mutableCopy;
    updated[@"location"] = @2052;
    updated[@"before"] = [[longText substringFromIndex:4] stringByAppendingString:@" abc"];
    CHECK(writing_after_word(old, updated, @" abc"));
    updated[@"host"] = @"other.example";
    CHECK(!writing_after_word(old, updated, @" abc"));
    NSUInteger back = 0;
    CHECK([writing_local(@{@"before":@"OpenC"}, @[@"OpenCUA"], &back) isEqual:@"UA"] && !back);
    CHECK(!writing_local(@{@"before":@"OpenCUA"}, @[@"OpenCUA"], &back));

    NSDictionary *field = @{@"element":@"editor", @"pid":@5, @"before":@"Let's move our",
                            @"after":@" to Thursday", @"location":@14, @"app":@"Editor"};
    __block NSString *result = nil;
    BOOL (^insert)(NSUInteger, NSString *) = ^BOOL(NSUInteger back, NSString *text) {
      NSString *before = field[@"before"];
      result = [NSString stringWithFormat:@"%@%@%@", [before substringToIndex:before.length-back], text, field[@"after"]];
      return YES;
    };
    CHECK(writing_commit(field, field, @" weekly design review meeting", 0, WritingLine, insert));
    CHECK([result isEqual:@"Let's move our weekly design review meeting to Thursday"]);
    CHECK(writing_commit(field, field, @" weekly design review", 0, WritingWord, insert));
    CHECK([result isEqual:@"Let's move our weekly to Thursday"]);
    CHECK(writing_commit(field, field, @"your", 3, WritingWord, insert));
    CHECK([result isEqual:@"Let's move your to Thursday"]);
    result = nil;
    for (NSString *key in field) {
      NSMutableDictionary *other = field.mutableCopy;
      other[key] = @"changed";
      CHECK(!writing_commit(field, other, @" wrong", 0, WritingLine, insert));
    }
    CHECK(!writing_commit(field, nil, @" wrong", 0, WritingLine, insert));
    CHECK(!writing_commit(field, field, @" wrong", 0, WritingDismiss, insert));
    CHECK(!writing_commit(field, field, @" wrong", 90, WritingWord, insert));
    CHECK(!result);
    CHECK(!writing_commit(field, field, @" wrong", 0, WritingLine, ^BOOL(NSUInteger back, NSString *text) { return NO; }));
    CHECK([writing_summary() containsString:@"6"]);
    CHECK([writing_activity() containsString:@"6"]);
    NSString *state = [NSString stringWithContentsOfFile:opencua_state_path(@"buddy/writing.json")
                                                encoding:NSUTF8StringEncoding error:nil];
    CHECK([state containsString:@"Editor"] && ![state containsString:@"Thursday"] && ![state containsString:@"weekly"]);
    writing_learn(@"Priya");
    CHECK(![writing_learned() containsObject:@"Priya"]);
    writing_learn(@"Priya");
    CHECK([writing_learned() containsObject:@"Priya"]);
    writing_forget(@"Priya");
    CHECK(![writing_learned() containsObject:@"Priya"]);
    CHECK([writing_route(@"질문", @"언제야?") isEqual:@"언제야?"]);
    CHECK([writing_route(@"guide", @"설정 열기") hasPrefix:@"단계별"]);
    CHECK([writing_route(@"agent", @"draft | review") isEqual:@"draft | review"]);
    CHECK(!writing_route(@"dictate", @"stop actions"));
    CHECK([writing_job(@"codex", @"--delete | summarize", YES) isEqual:
        @[@"buddy", @"job", @"run", @"--detach", @"--agent", @"codex", @"--context", @"--", @"--delete | summarize"]]);
    CHECK([writing_job(nil, @"check", NO) isEqual:
        @[@"buddy", @"job", @"run", @"--detach", @"--agent", @"auto", @"--", @"check"]]);
    CHECK(writing_commit(field, field, @" 녹음 내용", 0, WritingDictate, insert));
    CHECK([result isEqual:@"Let's move our 녹음 내용 to Thursday"]);
    CHECK(!writing_commit(field, nil, @" 녹음 내용", 0, WritingDictate, insert));
    CHECK([writing_summary() containsString:@"6"]);
    CHECK(opencua_write_json(opencua_stop_path(), @{}));
    CHECK(!writing_enabled(config));
    CHECK(!writing_commit(field, field, @" wrong", 0, WritingDictate, insert));
    printf("Buddy writing: %d failures\n", failures);
    return failures != 0;
  }
}
