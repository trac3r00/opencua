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
    puts("Buddy turns: interrupted answer saved, job received, guide retired, voice finished");
    return 0;
  }
}
