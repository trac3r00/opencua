#import <Cocoa/Cocoa.h>

// Drive the real menu bar menu without creating a status item or any window:
// fill the same NSMenu the helper shows, read its titles and enabled states,
// and fire its items through AppKit's own action dispatch. Run it with
// OPENCUA_STATE_DIR set to a scratch folder.
#define main CursorOverlayMain
#include "../cursor-overlay.m"
#undef main

static void print_menu(NSMenu *menu, const char *indent) {
  for (NSMenuItem *item in menu.itemArray) {
    if (item.isSeparatorItem) {
      printf("%s---\n", indent);
      continue;
    }
    printf("%s%s|%s%s%s\n", indent, item.title.UTF8String,
           item.enabled ? "on" : "off",
           item.state == NSControlStateValueOn ? "|checked" : "",
           item.submenu != nil ? "|submenu" : "");
    if (item.submenu != nil) {
      print_menu(item.submenu, "  ");
    }
  }
}

// Items are found by their action, not their title, so the same steps run in
// every menu language; the step names the title the person saw.
static NSMenu *fire(NSMenu *menu, SEL action) {
  NSMenu *owner = menu;
  NSInteger index = [menu indexOfItemWithTarget:control_target()
                                      andAction:action];
  for (NSMenuItem *item in menu.itemArray) {
    if (index < 0 && item.submenu != nil) {
      owner = item.submenu;
      index = [owner indexOfItemWithTarget:control_target() andAction:action];
    }
  }
  if (index < 0) {
    fprintf(stderr, "no item for %s\n", sel_getName(action));
    exit(1);
  }
  NSString *title = [owner itemAtIndex:index].title;
  [owner performActionForItemAtIndex:index];
  fill_control_menu(menu);
  printf("== after %s (stop %s, control %s, hudHidden %s)\n", title.UTF8String,
         opencua_stop_engaged() ? "engaged" : "clear",
         opencua_control_name(opencua_control_mode()).UTF8String,
         opencua_hud_hidden() ? "yes" : "no");
  print_menu(menu, "");
  return menu;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && strcmp(argv[1], "visible") == 0) {
      // Decide visibility as a status-only helper does, then keep any lock it
      // took until stdin closes, like a helper whose server is still alive.
      printf("%s\n", hold_stop_menu_lock() ? "shown" : "hidden");
      fflush(stdout);
      char buffer[16];
      while (fread(buffer, 1, sizeof(buffer), stdin) > 0) {
      }
      return 0;
    }
    if (argc != 2 || strcmp(argv[1], "menu") != 0) {
      return 2;
    }
    [NSApplication sharedApplication];
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"opencua"];
    fill_control_menu(menu);
    printf("== initial\n");
    print_menu(menu, "");
    fire(menu, @selector(pauseAgents:));
    fire(menu, @selector(resumeAgents:));
    fire(menu, @selector(takeControl:));
    fire(menu, @selector(giveControlBack:));
    fire(menu, @selector(pauseAgents:));
    fire(menu, @selector(takeControl:));
    fire(menu, @selector(giveControlBack:));
    fire(menu, @selector(toggleHudHidden:));
    fire(menu, @selector(toggleHudHidden:));
  }
  return 0;
}
