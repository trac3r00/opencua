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
    printf("%s%s|%s%s\n", indent, item.title.UTF8String,
           item.enabled ? "on" : "off",
           item.state == NSControlStateValueOn ? "|checked" : "");
    if (item.submenu != nil) {
      print_menu(item.submenu, "  ");
    }
  }
}

static NSMenu *fire(NSMenu *menu, NSString *title) {
  NSInteger index = [menu indexOfItemWithTitle:title];
  if (index >= 0) {
    [menu performActionForItemAtIndex:index];
  } else {
    NSMenu *settings = [menu itemWithTitle:@"Settings"].submenu;
    [settings performActionForItemAtIndex:[settings indexOfItemWithTitle:title]];
  }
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
    fire(menu, @"Pause Agents");
    fire(menu, @"Resume Agents");
    fire(menu, @"Take Control");
    fire(menu, @"Give Control Back");
    fire(menu, @"Hide Bottom HUD");
    fire(menu, @"Hide Bottom HUD");
  }
  return 0;
}
