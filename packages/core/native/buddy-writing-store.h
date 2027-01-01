#pragma once
#import "buddy-strings.h"
#import "opencua-control.h"

@protocol BuddyLocalModel
+ (BOOL)available;
+ (void)cancel;
+ (void)complete:(NSString *)prefix after:(NSString *)suffix context:(NSString *)context
           reply:(void (^)(NSString *))reply;
@end

static Class<BuddyLocalModel> writing_model(void) {
  return NSClassFromString(@"BuddyWritingModel");
}

static BOOL writing_model_available(void) {
  return [writing_model() available];
}

// The existing Buddy dictionary is user-curated and can travel to agents.
// Writing never adds to it. Even the first sighting of a name stays in RAM.
static NSString *writing_path(void) {
  return opencua_state_path(@"buddy/writing.json");
}

static NSMutableDictionary *writing_map(id value) {
  return [value isKindOfClass:NSDictionary.class] ? [value mutableCopy] : [NSMutableDictionary new];
}

static NSArray<NSString *> *writing_words(id value) {
  NSMutableArray *words = [NSMutableArray new];
  if ([value isKindOfClass:NSArray.class]) {
    for (id word in value)
      if ([word isKindOfClass:NSString.class] && [word length] && [word length] <= 64)
        [words addObject:word];
  }
  return words;
}

static NSArray<NSString *> *writing_learned(void) {
  return writing_words(opencua_read_json(writing_path())[@"words"]);
}

static NSMutableOrderedSet<NSString *> *writingSeen;

static void writing_forget(NSString *word) {
  [writingSeen removeObject:word];
  NSMutableDictionary *store = writing_map(opencua_read_json(writing_path()));
  NSMutableArray *words = writing_learned().mutableCopy;
  [words removeObject:word];
  store[@"words"] = words;
  opencua_write_json(writing_path(), store);
}

static void writing_learn(NSString *word) {
  if (word.length < 3 || word.length > 32 ||
      [word rangeOfString:@"^(?:[A-Z][a-zA-Z]{2,}|[가-힣]{3,8})$"
                   options:NSRegularExpressionSearch].location == NSNotFound) return;
  if (!writingSeen) writingSeen = [NSMutableOrderedSet new];
  if (![writingSeen containsObject:word]) {
    if (writingSeen.count >= 256) [writingSeen removeObjectAtIndex:0];
    [writingSeen addObject:word];
    return;
  }
  NSMutableDictionary *store = writing_map(opencua_read_json(writing_path()));
  NSArray *words = writing_words(store[@"words"]);
  if (words.count >= 512 || [words containsObject:word]) return;
  store[@"words"] = [words arrayByAddingObject:word];
  opencua_write_json(writing_path(), store);
}

static NSString *writing_day(NSInteger offset) {
  NSCalendar *cal = NSCalendar.currentCalendar;
  NSDate *date = [cal dateByAddingUnit:NSCalendarUnitDay value:offset toDate:NSDate.date options:0];
  NSDateComponents *c = [cal components:NSCalendarUnitYear|NSCalendarUnitMonth|NSCalendarUnitDay fromDate:date];
  return [NSString stringWithFormat:@"%04ld-%02ld-%02ld", c.year, c.month, c.day];
}

static NSInteger writing_count(id value) {
  return [value isKindOfClass:NSNumber.class] ? [value integerValue] : 0;
}

static void writing_record(NSString *app, NSUInteger count, BOOL fix) {
  NSMutableDictionary *store = writing_map(opencua_read_json(writing_path()));
  NSMutableDictionary *days = writing_map(store[@"days"]);
  NSString *today = writing_day(0);
  NSMutableDictionary *day = writing_map(days[today]);
  day[@"words"] = @(writing_count(day[@"words"]) + count);
  day[@"fixes"] = @(writing_count(day[@"fixes"]) + fix);
  day[@"accepted"] = @(writing_count(day[@"accepted"]) + 1);
  NSString *hour = @([NSCalendar.currentCalendar component:NSCalendarUnitHour fromDate:NSDate.date]).stringValue;
  NSMutableDictionary *hours = writing_map(day[@"hours"]), *apps = writing_map(day[@"apps"]);
  hours[hour] = @(writing_count(hours[hour]) + count);
  apps[app] = @(writing_count(apps[app]) + count);
  day[@"hours"] = hours;
  day[@"apps"] = apps;
  days[today] = day;
  if (days.count > 183) [days removeObjectForKey:[days.allKeys sortedArrayUsingSelector:@selector(compare:)].firstObject];
  store[@"days"] = days;
  opencua_write_json(writing_path(), store);
}

static NSString *writing_top(NSDictionary *values) {
  NSString *best = nil;
  for (NSString *key in values)
    if (!best || writing_count(values[key]) > writing_count(values[best])) best = key;
  return best;
}

static NSString *writing_summary(void) {
  NSDictionary *days = writing_map(opencua_read_json(writing_path())[@"days"]);
  NSDictionary *day = writing_map(days[writing_day(0)]);
  NSString *hour = writing_top(writing_map(day[@"hours"]));
  NSString *app = writing_top(writing_map(day[@"apps"]));
  NSString *summary = [NSString stringWithFormat:buddy_t(@"Today: %ld words · %ld accepted · %ld fixes"),
      writing_count(day[@"words"]), writing_count(day[@"accepted"]), writing_count(day[@"fixes"])];
  return app && hour ? [summary stringByAppendingFormat:@" · %@:00 · %@", hour, app] : summary;
}

static NSString *writing_activity(void) {
  NSDictionary *days = writing_map(opencua_read_json(writing_path())[@"days"]);
  NSMutableArray *counts = [NSMutableArray new];
  for (NSInteger i = -6; i <= 0; i++)
    [counts addObject:@(writing_count(writing_map(days[writing_day(i)])[@"words"])).stringValue];
  return [counts componentsJoinedByString:@"  ·  "];
}
