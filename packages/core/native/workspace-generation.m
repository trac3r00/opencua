#import <AppKit/AppKit.h>
#import <stdatomic.h>

// AppKit delivers NSWorkspace and NSRunningApplication changes on the main run loop.
// Keep the observers native: no callback may outlive a JS worker or enter it from another thread.
static char membership, properties;
static atomic_uint_fast64_t generation = 1;
static atomic_bool rebind = true;

@interface OCWorkspaceGeneration : NSObject
@property(nonatomic, copy) NSArray<NSRunningApplication *> *observed;
@property(nonatomic, copy) NSArray<NSRunningApplication *> *launching;
@end

@implementation OCWorkspaceGeneration
- (instancetype)init {
    if ((self = [super init])) {
        [NSWorkspace.sharedWorkspace addObserver:self forKeyPath:@"runningApplications"
                                        options:0 context:&membership];
        [NSWorkspace.sharedWorkspace addObserver:self forKeyPath:@"frontmostApplication"
                                        options:0 context:&properties];
    }
    return self;
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                        change:(NSDictionary *)change context:(void *)context {
    if (context == &membership) atomic_store(&rebind, true);
    atomic_fetch_add(&generation, 1);
}

- (uint64_t)current {
    NSArray *apps = NSWorkspace.sharedWorkspace.runningApplications;
    if (atomic_exchange(&rebind, false) || self.observed.count != apps.count) {
        for (NSRunningApplication *app in self.observed) {
            [app removeObserver:self forKeyPath:@"activationPolicy" context:&properties];
        }
        for (NSRunningApplication *app in self.launching) {
            [app removeObserver:self forKeyPath:@"finishedLaunching" context:&properties];
        }
        self.observed = apps;
        NSMutableArray *launching = [NSMutableArray array];
        for (NSRunningApplication *app in apps) {
            if (!app.finishedLaunching) {
                [launching addObject:app];
                [app addObserver:self forKeyPath:@"finishedLaunching" options:0 context:&properties];
            }
            [app addObserver:self forKeyPath:@"activationPolicy" options:0 context:&properties];
        }
        self.launching = launching;
        atomic_fetch_add(&generation, 1);
    }
    return atomic_load(&generation);
}
@end

uint64_t oc_workspace_generation(void) {
    if (!NSThread.isMainThread) return 0;
    @autoreleasepool {
        static OCWorkspaceGeneration *observer;
        if (!observer) observer = [OCWorkspaceGeneration new];
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0, false);
        return [observer current];
    }
}
