// P6: import after opencua-control.h. Routines share the TS JSON array;
// one-shot watches are local to this HUD process.
#pragma once

#import "opencua-control.h"

#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/proc.h>
#include <sys/stat.h>
#include <unistd.h>

typedef NS_ENUM(NSUInteger, BuddyWatchKind) {
  BuddyWatchCreation,
  BuddyWatchChange,
  BuddyWatchExit,
};

// nil means the observation failed; an empty array means the target is absent.
static NSArray<NSNumber *> *buddy_watch_sample(BuddyWatchKind kind,
                                                NSString *target) {
  if (kind == BuddyWatchExit) {
    pid_t pid = target.intValue;
    struct proc_bsdinfo info;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) == (int)sizeof(info)) {
      return info.pbi_status == SZOMB ? @[] :
          @[ @(info.pbi_start_tvsec), @(info.pbi_start_tvusec) ];
    }
    return kill(pid, 0) == -1 && errno == ESRCH ? @[] : nil;
  }
  struct stat info;
  if (stat(target.fileSystemRepresentation, &info) != 0) {
    return errno == ENOENT || errno == ENOTDIR ? @[] : nil;
  }
  if (!S_ISREG(info.st_mode)) return nil;
  return @[ @(info.st_dev), @(info.st_ino), @(info.st_size),
            @(info.st_mtimespec.tv_sec), @(info.st_mtimespec.tv_nsec),
            @(info.st_ctimespec.tv_sec), @(info.st_ctimespec.tv_nsec) ];
}

static BOOL buddy_watch_triggered(BuddyWatchKind kind, NSArray *before,
                                  NSArray *after) {
  if (after == nil) return NO;
  switch (kind) {
    case BuddyWatchCreation: return before.count == 0 && after.count != 0;
    case BuddyWatchChange:
      return after.count != 0 && ![before isEqualToArray:after];
    case BuddyWatchExit: return ![before isEqualToArray:after];
  }
  return NO;
}

static NSMutableDictionary<NSString *, NSDictionary *> *buddy_watch_entries(void) {
  static NSMutableDictionary<NSString *, NSDictionary *> *entries;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ entries = [NSMutableDictionary new]; });
  return entries;
}

static NSString *buddy_watch_trim(NSString *text) {
  return [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

static BOOL buddy_watch_number(NSString *text, NSInteger min, NSInteger max,
                               NSInteger *value) {
  if (text.length == 0) return NO;
  NSInteger number = 0;
  for (NSUInteger i = 0; i < text.length; i++) {
    NSInteger digit = [text characterAtIndex:i] - '0';
    if (digit < 0 || digit > 9 || number > max / 10 ||
        (number == max / 10 && digit > max % 10)) return NO;
    number = number * 10 + digit;
  }
  if (number < min) return NO;
  *value = number;
  return YES;
}

// TS semantics: all five fields must match, and Sunday is both 0 and 7.
// With a NULL clock this only validates the schedule.
static BOOL buddy_watch_cron(NSString *schedule, const NSInteger *clock) {
  NSArray<NSString *> *fields = [[schedule
      componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
      filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"length > 0"]];
  if (fields.count != 5) return NO;
  const NSInteger mins[] = {0, 0, 1, 1, 0}, maxes[] = {59, 23, 31, 12, 7};
  for (NSUInteger i = 0; i < fields.count; i++) {
    BOOL matched = NO;
    for (NSString *part in [fields[i] componentsSeparatedByString:@","]) {
      NSArray<NSString *> *stride = [part componentsSeparatedByString:@"/"];
      NSInteger start = mins[i], end = maxes[i], step = 1;
      if (stride.count > 2 ||
          (stride.count == 2 &&
           !buddy_watch_number(stride[1], 1, NSIntegerMax, &step))) return NO;
      if (![stride[0] isEqualToString:@"*"]) {
        NSArray<NSString *> *range = [stride[0] componentsSeparatedByString:@"-"];
        if (range.count > 2 ||
            !buddy_watch_number(range[0], start, end, &start)) return NO;
        if (range.count == 1) end = start;
        else if (!buddy_watch_number(range[1], start, end, &end)) return NO;
      }
      if (clock == NULL) continue;
      NSInteger v = clock[i];
      matched |= (v >= start && v <= end && (v - start) % step == 0) ||
                 (i == 4 && v == 0 && end == 7 && (7 - start) % step == 0);
    }
    if (clock != NULL && !matched) return NO;
  }
  return YES;
}

static NSString *buddy_watch_string(NSDictionary *row, NSString *key) {
  id value = row[key];
  return [value isKindOfClass:NSString.class] ? value : nil;
}

static BOOL buddy_watch_enabled(NSDictionary *row) {
  id value = row[@"enabled"];
  return value != nil && CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID() &&
         [value boolValue];
}

static BOOL buddy_watch_write_routines(NSString *path, NSArray *rows) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:rows options:0 error:NULL];
  if (!data) return NO;
  NSString *pattern = [path stringByAppendingString:@".XXXXXX"];
  char *temp = strdup(pattern.fileSystemRepresentation);
  if (!temp) return NO;
  int fd = mkstemp(temp); // A same-directory, owner-only file before publication.
  BOOL ok = NO;
  if (fd >= 0) {
    NSString *temporary = [NSFileManager.defaultManager
        stringWithFileSystemRepresentation:temp length:strlen(temp)];
    BOOL closed = close(fd) == 0;
    ok = closed && [data writeToFile:temporary options:0 error:NULL] &&
         rename(temp, path.fileSystemRepresentation) == 0;
    if (!ok) unlink(temp);
  }
  free(temp);
  return ok;
}

// Lock the read/modify/replace, not the JSON inode (which changes on write).
// This coordinates HUD instances; the TS CLI does not acquire this lock.
static BOOL buddy_watch_routines(BOOL create,
    BOOL (^update)(NSMutableArray *rows)) {
  NSString *path = opencua_state_path(@"buddy/routines.json");
  NSString *lock = [path stringByAppendingString:@".lock"];
  if (create && ![NSFileManager.defaultManager
      createDirectoryAtPath:path.stringByDeletingLastPathComponent
      withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions : @0700}
      error:NULL]) return NO;
  int fd = open(lock.fileSystemRepresentation,
                O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
  if (fd < 0) return !create && errno == ENOENT && !update([NSMutableArray new]);
  BOOL ok = NO;
  @try {
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) return NO;
    NSError *error = nil;
    NSData *data = [NSData dataWithContentsOfFile:path options:0 error:&error];
    id rows = data ? [NSJSONSerialization JSONObjectWithData:data options:NSJSONReadingMutableContainers
                                                       error:NULL] :
        ([error.domain isEqualToString:NSCocoaErrorDomain] &&
         error.code == NSFileReadNoSuchFileError ? [NSMutableArray new] : nil);
    if (![rows isKindOfClass:NSMutableArray.class]) return NO;
    if (!update(rows)) return YES;
    ok = buddy_watch_write_routines(path, rows);
  } @finally {
    close(fd);
  }
  return ok;
}

typedef NS_ENUM(NSUInteger, BuddyWatchCommand) {
  BuddyWatchScheduleCommand, BuddyWatchListSchedules, BuddyWatchCancelSchedule,
  BuddyWatchCreateCommand, BuddyWatchChangeCommand, BuddyWatchExitCommand,
  BuddyWatchListWatches, BuddyWatchCancelWatch,
};

static NSArray<NSString *> *buddy_watch_aliases(void) {
  // Pairs are English then Korean, in BuddyWatchCommand order.
  return @[ @"schedule routine", @"루틴 예약", @"list schedules", @"예약 목록",
            @"cancel schedule", @"예약 취소", @"watch file creation", @"파일 생성 감시",
            @"watch file change", @"파일 변경 감시", @"watch process exit", @"프로세스 종료 감시",
            @"list watches", @"감시 목록", @"cancel watch", @"감시 취소" ];
}

static NSString *buddy_watch_arguments(NSString *text, NSString *verb) {
  if (text.length < verb.length ||
      [text compare:verb options:NSCaseInsensitiveSearch
              range:NSMakeRange(0, verb.length)] != NSOrderedSame) return nil;
  if (text.length == verb.length) return @"";
  if (![NSCharacterSet.whitespaceAndNewlineCharacterSet
          characterIsMember:[text characterAtIndex:verb.length]]) return nil;
  return buddy_watch_trim([text substringFromIndex:verb.length]);
}

// Split only the required separators; the final task is opaque text.
static NSArray<NSString *> *buddy_watch_fields(NSString *text, NSUInteger count) {
  NSMutableArray *fields = [NSMutableArray new];
  while (fields.count + 1 < count) {
    NSRange sep = [text rangeOfString:@"|"];
    if (sep.location == NSNotFound) break;
    [fields addObject:buddy_watch_trim([text substringToIndex:sep.location])];
    text = [text substringFromIndex:NSMaxRange(sep)];
  }
  [fields addObject:buddy_watch_trim(text)];
  return fields;
}

static NSString *buddy_watch_schedule_command(BuddyWatchCommand command,
                                               NSString *args, BOOL ko) {
  NSArray<NSString *> *fields = buddy_watch_fields(args, 3);
  BOOL add = command == BuddyWatchScheduleCommand;
  BOOL list = command == BuddyWatchListSchedules;
  if (add && (fields.count != 3 || !fields[0].length || !fields[2].length ||
              !buddy_watch_cron(fields[1], NULL))) {
    return ko ? @"사용법: 루틴 예약 이름 | 분 시 일 월 요일 | 할 일" :
                @"Usage: schedule routine NAME | MIN HOUR DOM MONTH DOW | TASK";
  }
  if (list && args.length) return ko ? @"사용법: 예약 목록" : @"Usage: list schedules";
  if (!list && !add && !args.length)
    return ko ? @"사용법: 예약 취소 이름 또는 ID" : @"Usage: cancel schedule NAME_OR_ID";
  __block NSString *reply;
  BOOL ok = buddy_watch_routines(add, ^BOOL(NSMutableArray *rows) {
    NSMutableArray *lines = [NSMutableArray new];
    NSString *key = add ? fields[0] : args;
    for (NSUInteger i = 0; i < rows.count; i++) {
      if (![rows[i] isKindOfClass:NSDictionary.class]) continue;
      NSDictionary *row = rows[i];
      NSString *name = buddy_watch_string(row, @"name");
      NSString *identifier = buddy_watch_string(row, @"id");
      NSString *schedule = buddy_watch_string(row, @"schedule");
      if (list) {
        if (name && identifier && schedule) {
          [lines addObject:[NSString stringWithFormat:@"%@ [%@] %@ (%@)", identifier,
              buddy_watch_enabled(row) ? (ko ? @"켜짐" : @"on") : (ko ? @"꺼짐" : @"off"),
              name, schedule]];
        }
      } else if ((name && [name caseInsensitiveCompare:key] == NSOrderedSame) ||
                 (!add && identifier && [identifier caseInsensitiveCompare:key] == NSOrderedSame)) {
        if (add) {
          reply = ko ? @"같은 이름의 예약이 있습니다." : @"A schedule with that name already exists.";
          return NO;
        }
        [rows removeObjectAtIndex:i];
        reply = ko ? @"예약을 취소했습니다." : @"Schedule canceled.";
        return YES;
      }
    }
    if (list) {
      reply = lines.count ? [lines componentsJoinedByString:@"\n"] :
          (ko ? @"예약이 없습니다." : @"No schedules.");
      return NO;
    }
    if (!add) {
      reply = ko ? @"예약을 찾지 못했습니다." : @"Schedule not found.";
      return NO;
    }
    NSString *identifier = [@"rtn_" stringByAppendingString:
        [[NSUUID.UUID.UUIDString substringToIndex:8] lowercaseString]];
    [rows addObject:@{@"id": identifier, @"name": fields[0], @"agent": @"auto",
                      @"scheduler": @"hud",
                      @"prompt": fields[2], @"schedule": fields[1], @"enabled": @YES,
                      @"createdAt": opencua_now_iso()}];
    reply = [NSString stringWithFormat:@"%@ %@", ko ? @"예약됨:" : @"Scheduled:", identifier];
    return YES;
  });
  return ok ? reply : (ko ? @"예약 파일을 읽거나 저장하지 못했습니다." :
                           @"Could not read or save the schedules.");
}

static NSString *buddy_watch_command(NSString *prompt) {
  NSString *text = buddy_watch_trim(prompt);
  if (!text.length) return nil;
  NSArray<NSString *> *aliases = buddy_watch_aliases();
  for (NSUInteger i = 0; i < aliases.count; i++) {
    NSString *args = buddy_watch_arguments(text, aliases[i]);
    if (!args) continue;
    BOOL ko = i % 2 != 0;
    BuddyWatchCommand command = (BuddyWatchCommand)(i / 2);
    if (command <= BuddyWatchCancelSchedule)
      return buddy_watch_schedule_command(command, args, ko);
    NSMutableDictionary *entries = buddy_watch_entries();
    @synchronized(entries) {
      if (command == BuddyWatchListWatches) {
        if (args.length) return ko ? @"사용법: 감시 목록" : @"Usage: list watches";
        NSMutableArray *lines = [NSMutableArray new];
        for (NSString *key in [entries.allKeys sortedArrayUsingSelector:@selector(compare:)]) {
          NSDictionary *entry = entries[key];
          NSUInteger alias = 2 * (BuddyWatchCreateCommand + [entry[@"kind"] unsignedIntegerValue]);
          [lines addObject:[NSString stringWithFormat:@"%@: %@ %@",
                            key, aliases[alias + ko], entry[@"target"]]];
        }
        return lines.count ? [lines componentsJoinedByString:@"\n"] :
                             (ko ? @"감시가 없습니다." : @"No watches.");
      }
      if (command == BuddyWatchCancelWatch) {
        if (!args.length) return ko ? @"사용법: 감시 취소 ID" : @"Usage: cancel watch ID";
        NSString *key = args.lowercaseString;
        if (!entries[key]) return ko ? @"감시를 찾지 못했습니다." : @"Watch not found.";
        [entries removeObjectForKey:key];
        return ko ? @"감시를 취소했습니다." : @"Watch canceled.";
      }
      BuddyWatchKind kind = (BuddyWatchKind)(command - BuddyWatchCreateCommand);
      NSArray<NSString *> *fields = buddy_watch_fields(args, 2);
      NSString *target = fields[0];
      if (kind == BuddyWatchExit) {
        NSInteger pid;
        if (!buddy_watch_number(target, 1, INT_MAX, &pid))
          return ko ? @"사용법: 프로세스 종료 감시 PID [| 할 일]" :
                      @"Usage: watch process exit PID [| TASK]";
      } else {
        target = target.stringByExpandingTildeInPath;
        if (![target hasPrefix:@"/"] ||
            [target rangeOfString:@"\0" options:NSLiteralSearch].location != NSNotFound)
          return ko ? @"절대 경로 또는 ~/ 경로를 입력하세요." :
                      @"Use an absolute or ~/ file path.";
      }
      NSArray *before = buddy_watch_sample(kind, target);
      if (before == nil) return ko ? @"감시 대상을 읽을 수 없습니다." : @"Could not read the watch target.";
      if (kind == BuddyWatchCreation && before.count)
        return ko ? @"파일이 이미 있습니다. 변경 감시를 사용하세요." :
                    @"The file already exists. Use a change watch.";
      if (kind == BuddyWatchExit && !before.count)
        return ko ? @"실행 중인 프로세스가 아닙니다." : @"The process is not running.";
      if (kind == BuddyWatchChange && !before.count)
        return ko ? @"파일이 없습니다. 생성 감시를 사용하세요." :
                    @"The file does not exist. Use a creation watch.";
      NSString *key = [@"w_" stringByAppendingString:
          [[NSUUID.UUID.UUIDString substringToIndex:8] lowercaseString]];
      entries[key] = @{@"kind": @(kind), @"target": target, @"before": before,
                       @"ko": @(ko), @"task": fields.count == 2 ? fields[1] : @""};
      return [NSString stringWithFormat:@"%@ %@", ko ? @"감시 중:" : @"Watching:", key];
    }
  }
  return nil;
}

static NSArray<NSString *> *buddy_watch_claim(NSMutableArray *rows, NSDate *now) {
  NSCalendar *calendar = [[NSCalendar alloc] initWithCalendarIdentifier:NSCalendarIdentifierGregorian];
  calendar.timeZone = NSTimeZone.localTimeZone;
  NSCalendarUnit units = NSCalendarUnitYear | NSCalendarUnitMonth |
      NSCalendarUnitDay | NSCalendarUnitHour | NSCalendarUnitMinute | NSCalendarUnitWeekday;
  NSDateComponents *date = [calendar components:units fromDate:now];
  const NSInteger clock[] = {date.minute, date.hour, date.day, date.month, date.weekday - 1};
  NSISO8601DateFormatter *iso = [NSISO8601DateFormatter new];
  iso.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
  NSString *stamp = [iso stringFromDate:now];
  NSMutableSet *claimed = [NSMutableSet new];
  NSMutableArray *tasks = [NSMutableArray new];
  for (NSUInteger i = 0; i < rows.count; i++) {
    if (![rows[i] isKindOfClass:NSDictionary.class]) continue;
    NSDictionary *row = rows[i];
    if (![row[@"scheduler"] isEqual:@"hud"]) continue;
    NSString *identifier = buddy_watch_string(row, @"id").lowercaseString;
    NSString *task = buddy_watch_string(row, @"prompt");
    if (!identifier.length || !buddy_watch_trim(task).length || !buddy_watch_enabled(row) ||
        [claimed containsObject:identifier] ||
        !buddy_watch_cron(buddy_watch_string(row, @"schedule"), clock)) continue;
    NSString *prior = buddy_watch_string(row, @"lastRunAt");
    if (prior.length) {
      NSDate *last = [iso dateFromString:prior];
      if (!last) {
        iso.formatOptions = NSISO8601DateFormatWithInternetDateTime;
        last = [iso dateFromString:prior];
        iso.formatOptions |= NSISO8601DateFormatWithFractionalSeconds;
      }
      if (last && [[calendar components:units fromDate:last] isEqual:date]) {
        [claimed addObject:identifier];
        continue;
      }
    }
    NSMutableDictionary *updated = [row mutableCopy];
    updated[@"lastRunAt"] = stamp;
    rows[i] = updated;
    [claimed addObject:identifier];
    [tasks addObject:task];
  }
  return tasks;
}

// The HUD owns asynchronous task lifetime: call with onTask only when
// accepting work, and enqueue callbacks if its dispatcher runs one at a time.
// Claims are at-most-once per due minute, including across HUD restarts.
static void buddy_watch_tick(void (^onTask)(NSString *task),
                             void (^onNotice)(NSString *notice)) {
  static atomic_flag ticking = ATOMIC_FLAG_INIT;
  if (atomic_flag_test_and_set(&ticking)) return;
  @try {
    if (onTask) {
      __block NSArray<NSString *> *tasks;
      BOOL ok = buddy_watch_routines(NO, ^BOOL(NSMutableArray *rows) {
        tasks = buddy_watch_claim(rows, NSDate.date);
        return tasks.count != 0;
      });
      if (ok) {
        for (NSString *task in tasks) onTask(task);
      } else if (onNotice) {
        onNotice(@"Could not claim due Buddy schedules.");
      }
    }
    NSMutableDictionary *entries = buddy_watch_entries();
    NSMutableArray<NSDictionary *> *ready = [NSMutableArray new];
    @synchronized(entries) {
      for (NSString *key in entries.allKeys) {
        NSDictionary *entry = entries[key];
        NSString *task = entry[@"task"];
        if ((!onTask && task.length) || (!onNotice && !task.length)) continue;
        BuddyWatchKind kind = (BuddyWatchKind)[entry[@"kind"] unsignedIntegerValue];
        if (!buddy_watch_triggered(kind, entry[@"before"],
                                   buddy_watch_sample(kind, entry[@"target"]))) continue;
        [ready addObject:entry];
        [entries removeObjectForKey:key];
      }
    }
    for (NSDictionary *entry in ready) {
      NSString *task = entry[@"task"];
      BOOL ko = [entry[@"ko"] boolValue];
      NSUInteger alias = 2 * (BuddyWatchCreateCommand + [entry[@"kind"] unsignedIntegerValue]);
      if (onNotice) onNotice([NSString stringWithFormat:@"%@ %@: %@",
          ko ? @"감지됨:" : @"Detected:", buddy_watch_aliases()[alias + ko], entry[@"target"]]);
      if (task.length) onTask(task);
    }
  } @finally {
    atomic_flag_clear(&ticking);
  }
}

static BOOL buddy_watch_self_test(void) {
  // No global state, filesystem mutations, process probes or wall clock.
  NSDate *now = [NSDate dateWithTimeIntervalSince1970:1796980200];
  NSMutableArray *rows = [@[
    @{@"id": @"rtn_a", @"scheduler": @"hud", @"prompt": @"one", @"schedule": @"* * * * *", @"enabled": @YES},
    @{@"id": @"rtn_b", @"scheduler": @"hud", @"prompt": @"two", @"schedule": @"* * * * *", @"enabled": @NO},
    @{@"id": @"rtn_c", @"prompt": @"CLI only", @"schedule": @"* * * * *", @"enabled": @YES}
  ] mutableCopy];
  if (![buddy_watch_claim(rows, now) isEqualToArray:@[@"one"]]) return NO;
  NSData *encoded = [NSJSONSerialization dataWithJSONObject:rows options:0 error:NULL];
  if (!encoded) return NO;
  NSMutableArray *reopened = [NSJSONSerialization JSONObjectWithData:encoded
      options:NSJSONReadingMutableContainers error:NULL];
  const NSInteger sunday[] = {10, 9, 13, 12, 0};
  return reopened && buddy_watch_claim(reopened, [now dateByAddingTimeInterval:19]).count == 0 &&
      [buddy_watch_claim(reopened, [now dateByAddingTimeInterval:60]) isEqualToArray:@[@"one"]] &&
      buddy_watch_cron(@"*/5 9 13 12 7", sunday) &&
      !buddy_watch_cron(@"*/5 9 14 12 7", sunday) &&
      !buddy_watch_cron(@"*/0 * * * *", NULL) &&
      buddy_watch_triggered(BuddyWatchCreation, @[], @[@1]) &&
      !buddy_watch_triggered(BuddyWatchCreation, @[@1], @[@2]) &&
      buddy_watch_triggered(BuddyWatchChange, @[@1], @[@2]) &&
      !buddy_watch_triggered(BuddyWatchChange, @[@1], nil) &&
      buddy_watch_triggered(BuddyWatchExit, @[@1, @2], @[@1, @3]) &&
      !buddy_watch_triggered(BuddyWatchExit, @[@1, @2], @[@1, @2]) &&
      [buddy_watch_arguments(@"WATCH PROCESS EXIT 123", @"watch process exit") isEqualToString:@"123"] &&
      [buddy_watch_arguments(@"루틴 예약 이름", @"루틴 예약") isEqualToString:@"이름"] &&
      buddy_watch_arguments(@"list watchesXYZ", @"list watches") == nil;
}
