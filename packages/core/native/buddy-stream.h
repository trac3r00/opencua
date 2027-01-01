#import <Foundation/Foundation.h>
#include <ctype.h>
#import "opencua-control.h"

// Only text crosses the boundary into the HUD. Keep incomplete UTF-8 and
// incomplete JSON together until LF (or EOF); never decode a partial line.
@interface BuddyOmOStream : NSObject
+ (instancetype)forAgent:(NSString *)agent enabled:(BOOL)enabled;
@property(nonatomic, readonly) NSArray<NSString *> *arguments;
@property(nonatomic, readonly) NSMutableData *answer;
@property(nonatomic, readonly) BOOL failed;
- (void)consume:(NSData *)chunk;
- (void)finish;
@end

@implementation BuddyOmOStream {
  NSMutableData *_line;
  NSMutableData *_plain;
}

+ (instancetype)forAgent:(NSString *)agent enabled:(BOOL)enabled {
  return enabled && [agent isEqual:@"omo"] ? [self new] : nil;
}

- (NSArray<NSString *> *)arguments {
  return @[@"--mode", @"json"];
}

- (instancetype)init {
  if ((self = [super init])) {
    _line = [NSMutableData data];
    _plain = [NSMutableData data];
    _answer = [NSMutableData data];
  }
  return self;
}

- (void)readLine {
  id event = [NSJSONSerialization JSONObjectWithData:_line options:0 error:nil];
  if (![event isKindOfClass:NSDictionary.class]) {
    // A CLI reverting to plain output should still work. Do not fall back
    // to printing broken JSON, unknown envelopes or arrays of events.
    const uint8_t *bytes = (const uint8_t *)_line.bytes;
    NSUInteger i = 0;
    while (i < _line.length && isspace(bytes[i])) i++;
    // A plain answer can start with a Buddy tag such as [POINT ...].
    if (!event && (i == _line.length || bytes[i] != '{'))
      [_plain appendData:_line];
    return;
  }
  NSString *type = opencua_string(event, @"type");
  if ([type isEqual:@"error"]) {
    _failed = YES;
  } else if ([type isEqual:@"message_update"]) {
    NSDictionary *update = event[@"assistantMessageEvent"];
    if (![update isKindOfClass:NSDictionary.class]) return;
    if ([update[@"type"] isEqual:@"error"]) _failed = YES;
    if (![update[@"type"] isEqual:@"text_delta"]) return;
    NSString *delta = opencua_string(update, @"delta");
    if (delta.length) [_answer appendData:[delta dataUsingEncoding:NSUTF8StringEncoding]];
  } else if ([type isEqual:@"message_end"]) {
    NSDictionary *message = event[@"message"];
    if (![message isKindOfClass:NSDictionary.class] || ![message[@"role"] isEqual:@"assistant"]) return;
    if ([message[@"stopReason"] isEqual:@"error"] || [message[@"stopReason"] isEqual:@"aborted"])
      _failed = YES;
    // The completed assistant message is authoritative, not another delta.
    NSArray *blocks = message[@"content"];
    if (![blocks isKindOfClass:NSArray.class]) return;
    NSMutableString *text = [NSMutableString string];
    for (NSDictionary *block in blocks) {
      if ([block isKindOfClass:NSDictionary.class] && [block[@"type"] isEqual:@"text"])
        [text appendString:opencua_string(block, @"text") ?: @""];
    }
    if (text.length) [_answer setData:[text dataUsingEncoding:NSUTF8StringEncoding]];
  }
}

- (void)consume:(NSData *)chunk {
  const uint8_t *bytes = (const uint8_t *)chunk.bytes;
  NSUInteger start = 0;
  for (NSUInteger i = 0; i < chunk.length; i++) {
    if (bytes[i] != '\n') continue;
    [_line appendBytes:bytes + start length:i + 1 - start];
    [self readLine];
    _line.length = 0;
    start = i + 1;
  }
  if (start < chunk.length) [_line appendBytes:bytes + start length:chunk.length - start];
}

- (void)finish {
  if (_line.length) [self readLine];
  if (_failed) _answer.length = 0;
  else if (!_answer.length) [_answer setData:_plain];
}
@end
