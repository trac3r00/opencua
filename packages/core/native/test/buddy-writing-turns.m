// Run the real controller without opening a panel or starting an agent.
#define main buddy_hud_entry
#import "../buddy-hud.m"
#undef main

@interface FixtureController : StatusController
@property(nonatomic, copy) NSArray *job;
@end
@implementation FixtureController
- (void)launchJob:(NSArray *)args finished:(void (^)(BOOL, NSString *))finished {
  self.job = args;
  finished(YES, @"job_1234abcd · codex · running");
}
@end

int main(void) {
  @autoreleasepool {
    if (![NSProcessInfo.processInfo.environment[@"OPENCUA_STATE_DIR"].lastPathComponent isEqual:@"turns-state"] ||
        [NSFileManager.defaultManager fileExistsAtPath:opencua_state_dir()]) return 64;
    [NSApplication sharedApplication];
    FixtureController *controller = [FixtureController new];
    controller.offscreen = YES;
    controller.view = [[StatusView alloc] initWithFrame:NSMakeRect(0, 0, kExpandedWidth, kExpandedHeight)];
    controller.view.activeAgent = @"codex";
    controller.view.promptField.stringValue = @"draft | review";
    buddy_harness_save(@{@"autoRoute":@NO, @"autoAttachScreen":@NO, @"backend":@"codex"});
    BuddyAgentRun *previous = [BuddyAgentRun new];
    previous.agent = @"omo";
    previous.prompt = @"Earlier";
    [previous.output appendData:[@"Partial" dataUsingEncoding:NSUTF8StringEncoding]];
    buddyActiveRun = previous;
    handle_button(HudButtonAgent, controller);
    NSArray *history = buddy_history_read();
    if (!previous.cancelled || buddyActiveRun || ![controller.job.lastObject isEqual:@"draft | review"] ||
        ![controller.job containsObject:@"codex"] || history.count != 2 ||
        ![history[1][@"error"] isEqual:@"interrupted"] || ![history[1][@"reply"] isEqual:@"Partial"] ||
        ![controller.bubbleView.body containsString:@"job_1234abcd"] || controller.bubblePanel.visible) return 1;
    if (!opencua_write_json(opencua_state_path(@"config.json"),
        @{@"disabledBuddyAgents":opencua_detect_installed_agents()})) return 2;
    if (opencua_detect_installed_agents().count ||
        buddy_harness_read()[@"autoAttachScreen"] != (__bridge id)kCFBooleanFalse) return 3;
    controller.view.promptField.stringValue = @"설정 찾기";
    handle_button(HudButtonGuide, controller);
    if (guideGoal || guideReady || buddyActiveRun || controller.view.failure != BuddyFailureAgent) return 4;
    [controller showBubbleState:@"listening" title:@"Voice" body:@"Test" followCursor:NO ttl:0];
    controller.voiceListening = YES;
    controller.voiceTurn = [BuddyVoiceTurn new];
    [controller.bubbleView activateButton:BuddyBubbleButtonStop];
    if (controller.voiceListening || controller.voiceTurn.cancelled) return 5;
    NSUInteger revision = actionRevision;
    controller.job = nil;
    buddyActing = YES;
    [controller routeText:@"멈춰!" mode:@"agent" agent:@"codex"];
    if (controller.job || actionRevision == revision) return 6;
    revision = actionRevision;
    [controller showBubbleState:@"working" title:@"Steps" body:@"1/3" followCursor:NO ttl:0];
    if (NSIsEmptyRect([controller.bubbleView rectForButton:BuddyBubbleButtonStop])) return 7;
    [controller.bubbleView activateButton:BuddyBubbleButtonStop];
    if (actionRevision == revision) return 8;
    buddyActing = NO;
    [controller routeText:@"멈춰 있는 화면을 설명해 줘" mode:@"agent" agent:@"codex"];
    if (![controller.job.lastObject isEqual:@"멈춰 있는 화면을 설명해 줘"]) return 9;
    NSString *owner = @"test.buddy.editor";
    buddy_memory_command(@"Save last task as workflow \"주간 보고\"", owner, @"press {field} Title | $input");
    NSString *spoken = @"주간 보고 워크플로 실행 입력값 서울 입력값 12월";
    NSArray *parts = buddy_workflow_parts(spoken);
    if (![parts isEqual:@[@"주간 보고 워크플로 실행", @"서울", @"12월"]]) return 10;
    if (![buddy_recall_workflow(parts[0], owner) isEqual:@"press {field} Title | $input"] ||
        buddy_recall_workflow(parts[0], @"test.other")) return 11;
    if (![buddy_workflow_parts(@"일반 질문 입력값 테스트") isEqual:@[@"일반 질문 입력값 테스트"]]) return 12;
    if (![buddy_workflow_parts(@"run workflow A :: a 입력값 b") isEqual:@[@"run workflow A", @"a 입력값 b"]]) return 13;
    NSString *jobsPath = opencua_state_path(@"buddy/jobs.json");
    NSMutableDictionary *job = [@{@"id":@"job_1234abcd", @"status":@"running", @"agent":@"test"} mutableCopy];
    if (![[NSJSONSerialization dataWithJSONObject:@[job] options:0 error:nil] writeToFile:jobsPath atomically:YES]) return 14;
    pendingBuddyJobs = nil;
    BOOL attention = NO;
    if (buddy_finished_jobs(&attention)) return 15;
    job[@"status"] = @"needs-user";
    if (![[NSJSONSerialization dataWithJSONObject:@[job] options:0 error:nil] writeToFile:jobsPath atomically:YES]) return 16;
    if (![buddy_finished_jobs(&attention) containsString:@"needs-user"] || !attention ||
        buddy_finished_jobs(&attention)) return 17;
    if (![buddy_job_args(@"재개 job_1234abcd") isEqual:@[@"buddy", @"job", @"resume", @"--detach", @"--", @"job_1234abcd"]]) return 18;
    puts("Buddy turns: interrupted answer saved, job received, guide retired, voice finished");
    return 0;
  }
}
