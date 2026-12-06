#import <Cocoa/Cocoa.h>

// Exercise where the drag panel goes for a given privacy list, and when it
// shows, without opening a window or reading System Settings.
#define main PermissionDragMain
#include "../permission-drag.m"
#undef main

static void placed(const char *name, Placement at) {
  static const char *const kinds[] = {"none", "row", "card"};
  printf("%s=%s %.0f,%.0f,%.0f,%.0f\n", name, kinds[at.kind],
         at.frame.origin.x, at.frame.origin.y, at.frame.size.width,
         at.frame.size.height);
}

static void rect(const char *name, CGRect frame) {
  printf("%s=%.0f,%.0f,%.0f,%.0f\n", name, frame.origin.x, frame.origin.y,
         frame.size.width, frame.size.height);
}

static void action(const char *name, PanelAction action) {
  static const char *const actions[] = {"hide", "show", "finish"};
  printf("%s=%s\n", name, actions[action]);
}

// A list whose rows are 44 points tall and start at its top, all of it shown.
static ListFrames list_of(CGRect list, NSInteger rows, CGRect clip) {
  ListFrames frames = {list, rows > 0, CGRectZero, list, clip};
  if (rows > 0) {
    frames.lastRow = CGRectMake(list.origin.x, list.origin.y + (rows - 1) * 44,
                                list.size.width, 44);
  }
  return frames;
}

int main(void) {
  @autoreleasepool {
    // One 1440 x 900 display: the menu bar takes 25 points and the Dock 70.
    CGRect visible = CGRectMake(0, 25, 1440, 805);
    CGRect window = CGRectMake(100, 80, 715, 650);
    // What the pane's scroll area shows, right of the sidebar.
    CGRect pane = CGRectMake(315, 132, 500, 598);

    ListFrames rows = list_of(CGRectMake(335, 250, 460, 132), 3, pane);
    placed("rows", place_panel(&rows, window, visible));

    ListFrames empty = list_of(CGRectMake(335, 250, 460, 60), 0, pane);
    placed("empty", place_panel(&empty, window, visible));

    // Twenty rows: the list ends 400 points below the window.
    ListFrames tall = list_of(CGRectMake(335, 250, 460, 880), 20, pane);
    placed("taller-than-window", place_panel(&tall, window, visible));

    // The pane is scrolled so far that the list ends above what it shows.
    ListFrames above = list_of(CGRectMake(335, -600, 460, 440), 10, pane);
    placed("scrolled-past", place_panel(&above, window, visible));

    // The list scrolls in a box of its own, 100 points tall.
    ListFrames boxed = list_of(CGRectMake(335, 250, 460, 440), 10, pane);
    boxed.box = CGRectMake(335, 250, 460, 100);
    placed("own-scroll-box", place_panel(&boxed, window, visible));
    // The list's own scroll area is as wide as the list; the pane's is wider.
    printf("box-as-wide-as-list=%d\n",
           is_list_box(CGRectMake(335, 250, 460, 100), boxed.list));
    printf("box-is-not-the-pane=%d\n", is_list_box(pane, boxed.list));

    // Three rows of 72 points, and three of 22.
    ListFrames high = list_of(CGRectMake(335, 250, 460, 216), 0, pane);
    high.hasRows = YES;
    high.lastRow = CGRectMake(335, 394, 460, 72);
    placed("tall-rows", place_panel(&high, window, visible));
    ListFrames low = list_of(CGRectMake(335, 250, 460, 66), 0, pane);
    low.hasRows = YES;
    low.lastRow = CGRectMake(335, 294, 460, 22);
    placed("short-rows", place_panel(&low, window, visible));

    // The window's lower 220 points are below the Dock's edge.
    CGRect low_window = CGRectMake(100, 400, 715, 650);
    CGRect low_pane = CGRectMake(315, 452, 500, 598);
    ListFrames cut = list_of(CGRectMake(335, 570, 460, 352), 8, low_pane);
    placed("screen-bottom", place_panel(&cut, low_window, visible));
    placed("screen-bottom-unread", place_panel(NULL, low_window, visible));

    // The window's right 115 points are past the screen's edge.
    placed("screen-right",
           place_panel(&rows, window, CGRectMake(0, 25, 700, 805)));
    // Too little of the list is on the screen to hold the row.
    placed("list-off-screen",
           place_panel(&rows, window, CGRectMake(0, 25, 500, 805)));

    // Where the list cannot be read: under the window while there is room.
    placed("unread-room-below",
           place_panel(NULL, window, CGRectMake(0, 25, 1440, 875)));
    placed("unread-no-room", place_panel(NULL, window, visible));

    // A 1512 x 982 primary display with a 1920 x 1080 one to its left, 98
    // points higher. The window is on the left one.
    CGRect displays[] = {CGRectMake(0, 0, 1512, 982),
                         CGRectMake(-1920, -98, 1920, 1080)};
    CGRect left_window = CGRectMake(-1500, 100, 715, 650);
    CGRect left_visible = CGRectMake(-1920, -73, 1920, 1055);
    printf("display-of-left-window=%ld\n",
           (long)display_for(left_window, displays, 2));
    printf("display-of-primary-window=%ld\n",
           (long)display_for(window, displays, 2));
    // Its centre is on neither display; more of it shows on the left one.
    printf("display-of-straddling-window=%ld\n",
           (long)display_for(CGRectMake(-400, 900, 715, 650), displays, 2));
    printf("display-of-lost-window=%ld\n",
           (long)display_for(CGRectMake(200, -900, 715, 650), displays, 2));
    ListFrames left =
        list_of(CGRectMake(-1265, 270, 460, 132), 3,
                CGRectMake(-1285, 152, 500, 598));
    Placement on_left = place_panel(&left, left_window, left_visible);
    placed("two-displays", on_left);
    rect("two-displays-cocoa", flip_rect(on_left.frame, 982));
    rect("two-displays-left-display-cocoa", flip_rect(displays[1], 982));
    rect("flip-twice", flip_rect(flip_rect(on_left.frame, 982), 982));

    // The sidebar's outline, the list of apps that record system audio only,
    // and above that one the list of apps that record the screen.
    CGRect tables[] = {CGRectMake(110, 132, 215, 598),
                       CGRectMake(335, 470, 460, 88),
                       CGRectMake(335, 250, 460, 132)};
    printf("list-right-of-splitter=%ld\n",
           (long)pick_list(tables, 3, window, YES, 331));
    printf("list-without-splitter=%ld\n",
           (long)pick_list(tables, 3, window, NO, 0));
    printf("list-sidebar-only=%ld\n",
           (long)pick_list(tables, 1, window, YES, 331));
    CGRect narrow[] = {CGRectMake(335, 250, 200, 132)};
    printf("list-too-narrow=%ld\n",
           (long)pick_list(narrow, 1, window, YES, 331));

    NSSet<NSString *> *names =
        [NSSet setWithArray:@[ @"opencua-mcp", @"opencua mcp" ]];
    printf("names-exact=%d\n", names_app(@[ @"opencua-mcp" ], names));
    printf("names-case-and-space=%d\n",
           names_app(@[ @"Terminal", @" OpenCUA-MCP " ], names));
    printf("names-other=%d\n",
           names_app(@[ @"Terminal", @"opencua-mcp helper" ], names));
    printf("names-none=%d\n", names_app(@[], names));

    // The pane the panel was started for, then another one, then back.
    PaneTracker *pane_change = [PaneTracker new];
    action("pane-first",
           [pane_change actionForTitle:@"Accessibility" hasList:YES sheet:NO
                              namesApp:NO at:0]);
    action("pane-other",
           [pane_change actionForTitle:@"Wi-Fi" hasList:NO sheet:NO
                              namesApp:NO at:10]);
    action("pane-other-with-list",
           [pane_change actionForTitle:@"Full Disk Access" hasList:YES sheet:NO
                              namesApp:NO at:11]);
    action("pane-back",
           [pane_change actionForTitle:@"Accessibility" hasList:YES sheet:NO
                              namesApp:NO at:12]);
    action("pane-sheet",
           [pane_change actionForTitle:@"Accessibility" hasList:YES sheet:YES
                              namesApp:NO at:13]);

    // The panel started while System Settings still showed the pane before.
    PaneTracker *loading = [PaneTracker new];
    action("loading-before",
           [loading actionForTitle:@"Sound" hasList:YES sheet:NO namesApp:NO
                                at:0]);
    action("loading-arrived",
           [loading actionForTitle:@"Screen & System Audio Recording"
                           hasList:YES sheet:NO namesApp:NO at:1]);
    action("loading-left",
           [loading actionForTitle:@"Sound" hasList:YES sheet:NO namesApp:NO
                                at:9]);

    // No list was ever read: the card shows on whatever pane is open.
    PaneTracker *unread = [PaneTracker new];
    action("unread-any-pane",
           [unread actionForTitle:@"Wi-Fi" hasList:NO sheet:NO namesApp:NO
                               at:20]);

    // The person drops the app in: the list is read without it, then with it
    // in two readings in a row.
    PaneTracker *added = [PaneTracker new];
    action("added-before",
           [added actionForTitle:@"Accessibility" hasList:YES sheet:NO
                        namesApp:NO at:0]);
    action("added-once",
           [added actionForTitle:@"Accessibility" hasList:YES sheet:NO
                        namesApp:YES at:1]);
    action("added-redrawn",
           [added actionForTitle:@"Accessibility" hasList:YES sheet:NO
                        namesApp:NO at:2]);
    action("added-again",
           [added actionForTitle:@"Accessibility" hasList:YES sheet:NO
                        namesApp:YES at:3]);
    action("added-twice",
           [added actionForTitle:@"Accessibility" hasList:YES sheet:NO
                        namesApp:YES at:4]);

    // The list names the app from the first reading: nothing to drag there.
    PaneTracker *listed = [PaneTracker new];
    action("listed-from-start",
           [listed actionForTitle:@"Accessibility" hasList:YES sheet:NO
                         namesApp:YES at:0]);
    action("listed-still",
           [listed actionForTitle:@"Accessibility" hasList:YES sheet:NO
                         namesApp:YES at:30]);
    // The guide opened Screen Recording right after Accessibility, and System
    // Settings took its time to show it.
    action("next-pane-arrived",
           [listed actionForTitle:@"Screen & System Audio Recording"
                          hasList:YES sheet:NO namesApp:NO at:38]);
    action("next-pane-dropped",
           [listed actionForTitle:@"Screen & System Audio Recording"
                          hasList:YES sheet:NO namesApp:YES at:60]);
    action("next-pane-added",
           [listed actionForTitle:@"Screen & System Audio Recording"
                          hasList:YES sheet:NO namesApp:YES at:61]);

    PaneTracker *earlier = [PaneTracker new];
    earlier.earlierBuild = YES;
    action("earlier-build-listed",
           [earlier actionForTitle:@"Accessibility" hasList:YES sheet:NO
                          namesApp:YES at:0]);
    action("earlier-build-still-listed",
           [earlier actionForTitle:@"Accessibility" hasList:YES sheet:NO
                          namesApp:YES at:1]);
  }
  return 0;
}
