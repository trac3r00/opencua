#import "buddy-strings.h"
#import "opencua-control.h"
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

static NSString *buddy_history_path(void) {
  return opencua_state_path(@"buddy/history.jsonl");
}

static NSISO8601DateFormatter *buddy_history_clock(void) {
  static NSISO8601DateFormatter *clock;
  if (!clock) {
    clock = [NSISO8601DateFormatter new];
    clock.formatOptions = NSISO8601DateFormatWithInternetDateTime |
                          NSISO8601DateFormatWithFractionalSeconds;
  }
  return clock;
}

static NSString *buddy_history_body(NSDictionary *entry) {
  return entry[@"reply"] ?: entry[@"error"];
}

static NSDate *buddy_history_date(NSDictionary *entry) {
  return [buddy_history_clock() dateFromString:entry[@"timestamp"]];
}

static NSString *buddy_history_time(NSDictionary *entry) {
  NSDate *date = buddy_history_date(entry);
  NSInteger age = MAX(0, -date.timeIntervalSinceNow);
  if (age < 60) return buddy_t(@"now");
  if (age < 3600) return [NSString stringWithFormat:buddy_t(@"%ldm"), (long)(age / 60)];
  if (age < 86400) return [NSString stringWithFormat:buddy_t(@"%ldh"), (long)(age / 3600)];
  NSDateFormatter *formatter = [NSDateFormatter new];
  formatter.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
  formatter.dateFormat = buddy_t(@"MMM d");
  return [formatter stringFromDate:date];
}

static NSString *buddy_history_subject(NSDictionary *row) {
  NSString *prompt = row[@"prompt"];
  if (!prompt.length) return buddy_t(@"Voice input");
  NSRange newline = [prompt rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet];
  if (newline.location == NSNotFound) return prompt;
  return [[prompt substringToIndex:newline.location] stringByAppendingString:@"…"];
}

// Parse independent byte ranges so even a torn UTF-8 sequence loses only its line.
static NSArray<NSDictionary *> *buddy_history_read(void) {
  NSData *data = [NSData dataWithContentsOfFile:buddy_history_path()];
  NSMutableArray *entries = [NSMutableArray new];
  const char *bytes = (const char *)data.bytes;
  for (NSUInteger start = 0, end = 0; end <= data.length; end++) {
    if (end < data.length && bytes[end] != '\n') continue;
    @autoreleasepool {
      NSData *line = [data subdataWithRange:NSMakeRange(start, end - start)];
      start = end + 1;
      if (!line.length) continue;
      NSDictionary *row = [NSJSONSerialization JSONObjectWithData:line options:0 error:nil];
      if (![row isKindOfClass:NSDictionary.class] ||
          ![row[@"id"] isKindOfClass:NSString.class] ||
          ![row[@"agent"] isKindOfClass:NSString.class] ||
          ![row[@"prompt"] isKindOfClass:NSString.class] ||
          ![buddy_history_body(row) isKindOfClass:NSString.class] ||
          ![row[@"timestamp"] isKindOfClass:NSString.class] || !buddy_history_date(row)) continue;
      [entries addObject:row];
    }
  }
  return entries.reverseObjectEnumerator.allObjects;
}

static BOOL buddy_history_connected(NSDictionary *newer, NSDictionary *older) {
  return fabs([buddy_history_date(newer) timeIntervalSinceDate:buddy_history_date(older)]) <= 1800;
}

static int buddy_history_open(int flags) {
  NSString *dir = buddy_history_path().stringByDeletingLastPathComponent;
  NSError *error = nil;
  if (![NSFileManager.defaultManager createDirectoryAtPath:dir withIntermediateDirectories:YES
      attributes:@{NSFilePosixPermissions:@0700} error:&error] ||
      chmod(dir.fileSystemRepresentation, 0700) != 0) {
    opencua_hud_log(@"history directory: %@", error.localizedDescription ?: @(strerror(errno)));
    return -1;
  }
  int access = (flags & O_APPEND) ? O_RDWR : O_WRONLY;
  int fd = open(buddy_history_path().fileSystemRepresentation,
                access | O_CREAT | O_CLOEXEC | O_NOFOLLOW | flags, 0600);
  if (fd < 0 || fchmod(fd, 0600) != 0) {
    opencua_hud_log(@"history open: %s", strerror(errno));
    if (fd >= 0) close(fd);
    return -1;
  }
  return fd;
}

// Keep the latest answer available even if the disk is full.
static NSDictionary *buddyLastEntry;
static void buddy_history_write(NSString *agent, NSString *prompt, NSString *reply, NSString *failure) {
  if (!reply && !failure) return;
  NSMutableDictionary *entry = [@{
    @"id": [NSString stringWithFormat:@"msg_%08x", arc4random()],
    @"timestamp": [buddy_history_clock() stringFromDate:NSDate.date],
    @"agent": agent.length ? agent : @"buddy", @"prompt": prompt ?: @""
  } mutableCopy];
  if (reply) entry[@"reply"] = reply;
  if (failure) entry[@"error"] = failure;
  buddyLastEntry = entry.copy;
  NSError *error = nil;
  NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:buddyLastEntry
                                     options:0 error:&error] mutableCopy];
  if (!line) {
    opencua_hud_log(@"history encoding: %@", error.localizedDescription);
    return;
  }
  [line appendBytes:"\n" length:1];
  int fd = buddy_history_open(O_APPEND);
  if (fd < 0) return;
  // Keep the separator and the new record in one append, even after a short write.
  off_t end = lseek(fd, 0, SEEK_END);
  char last;
  if (end < 0 || (end > 0 && (pread(fd, &last, 1, end - 1) != 1 || last != '\n')))
    [line replaceBytesInRange:NSMakeRange(0, 0) withBytes:"\n" length:1];
  ssize_t written = write(fd, line.bytes, line.length);
  if (written != (ssize_t)line.length)
    opencua_hud_log(@"history append: %zd of %zu bytes (%s)", written, (size_t)line.length,
                    written < 0 ? strerror(errno) : "short write");
  if (close(fd) != 0) opencua_hud_log(@"history close: %s", strerror(errno));
}

static void buddy_history_append(NSString *agent, NSString *prompt, NSString *text, BOOL failed) {
  buddy_history_write(agent, prompt, failed ? nil : text, failed ? text : nil);
}
