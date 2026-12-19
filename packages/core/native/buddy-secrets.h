#import "buddy-strings.h"
#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>

#import "opencua-control.h"

static NSString *buddy_sha256_prefix(NSString *raw) {
  if (raw.length == 0)
    return @"";
  NSData *data = [raw dataUsingEncoding:NSUTF8StringEncoding];
  unsigned char digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(data.bytes, (CC_LONG)data.length, digest);
  NSMutableString *hex = [NSMutableString stringWithCapacity:16];
  for (int i = 0; i < 6; i++) {
    [hex appendFormat:@"%02x", digest[i]];
  }
  return [NSString stringWithFormat:@"sha256:%@", hex];
}

static NSString *buddy_mask_api_key(NSString *raw) {
  NSString *trimmed =
      [raw stringByTrimmingCharactersInSet:NSCharacterSet
                                               .whitespaceAndNewlineCharacterSet];
  if (trimmed.length == 0)
    return @"";
  if (trimmed.length <= 8)
    return @"••••••••";
  NSString *head = [trimmed substringToIndex:4];
  NSString *tail = [trimmed substringFromIndex:trimmed.length - 4];
  return [NSString stringWithFormat:@"%@••••••%@", head, tail];
}

static NSDictionary *buddy_read_secrets_map(void) {
  return opencua_read_json(opencua_state_path(@"buddy/secrets.json")) ?: @{};
}

static NSDictionary *buddy_read_api_providers(void) {
  return opencua_read_json(opencua_state_path(@"buddy/api-providers.json")) ?: @{};
}

static NSString *buddy_get_api_key(NSString *provider) {
  NSString *stored = opencua_string(buddy_read_secrets_map(), provider);
  if (stored.length > 0)
    return stored;
  NSDictionary<NSString *, NSString *> *env =
      NSProcessInfo.processInfo.environment;
  if ([provider isEqualToString:@"gemini"])
    return env[@"GEMINI_API_KEY"].length > 0 ? env[@"GEMINI_API_KEY"] : nil;
  if ([provider isEqualToString:@"elevenlabs"])
    return env[@"ELEVENLABS_API_KEY"].length > 0 ? env[@"ELEVENLABS_API_KEY"] : nil;
  return nil;
}

static NSDictionary *buddy_api_provider_status(NSString *provider) {
  NSDictionary *all = buddy_read_api_providers();
  id rec = all[provider];
  if ([rec isKindOfClass:NSDictionary.class]) {
    return (NSDictionary *)rec;
  }
  NSString *envKey = buddy_get_api_key(provider);
  if (envKey.length > 0) {
    return @{
      @"connected" : @YES,
      @"maskedKey" : buddy_mask_api_key(envKey),
      @"keyHash" : buddy_sha256_prefix(envKey),
      @"source" : @"env",
    };
  }
  return @{@"connected" : @NO};
}

static BOOL buddy_api_is_connected(NSString *provider) {
  NSDictionary *meta = buddy_api_provider_status(provider);
  return opencua_true(meta, @"connected") && buddy_get_api_key(provider).length > 0;
}

static void buddy_save_api_key_record(NSString *provider, NSString *rawKey,
                                      BOOL connected, NSString *errorText) {
  NSString *clean =
      [rawKey stringByTrimmingCharactersInSet:NSCharacterSet
                                                  .whitespaceAndNewlineCharacterSet]
          ?: @"";
  NSMutableDictionary *secrets = [buddy_read_secrets_map() mutableCopy];
  NSMutableDictionary *metaAll = [buddy_read_api_providers() mutableCopy];
  if (clean.length == 0) {
    [secrets removeObjectForKey:provider];
    [metaAll removeObjectForKey:provider];
  } else {
    secrets[provider] = clean;
    NSMutableDictionary *entry = [@{
      @"connected" : @(connected),
      @"maskedKey" : buddy_mask_api_key(clean),
      @"keyHash" : buddy_sha256_prefix(clean),
      @"updatedAt" : opencua_now_iso(),
    } mutableCopy];
    if (connected)
      entry[@"verifiedAt"] = opencua_now_iso();
    if (errorText.length > 0)
      entry[@"lastError"] = errorText;
    metaAll[provider] = entry;
  }
  opencua_write_json(opencua_state_path(@"buddy/secrets.json"), secrets);
  opencua_write_json(opencua_state_path(@"buddy/api-providers.json"), metaAll);
}

static void buddy_remove_api_key(NSString *provider) {
  buddy_save_api_key_record(provider, @"", NO, nil);
}

@protocol BuddyVoiceUpload
- (void)resume;
- (void)cancel;
@end

@interface BuddyVoiceTurn : NSObject
@property(atomic) BOOL cancelled;
@property(nonatomic, strong) id<BuddyVoiceUpload> upload;
- (void)cancel;
- (BOOL)start:(id<BuddyVoiceUpload>)task;
@end

@implementation BuddyVoiceTurn
- (void)cancel {
  @synchronized (self) {
    self.cancelled = YES;
    [self.upload cancel];
    self.upload = nil;
  }
}
- (BOOL)start:(id<BuddyVoiceUpload>)task {
  @synchronized (self) {
    if (self.cancelled || opencua_stop_engaged()) return NO;
    self.upload = task;
    [task resume];
    return YES;
  }
}
@end

static NSData *buddy_http_request_sync(NSURLRequest *request,
                                       BuddyVoiceTurn *turn,
                                       NSInteger *statusOut,
                                       NSString **errorOut) {
  dispatch_semaphore_t sem = dispatch_semaphore_create(0);
  __block NSData *respData = nil;
  __block NSInteger statusCode = 0;
  __block NSError *reqErr = nil;
  NSURLSessionConfiguration *cfg =
      NSURLSessionConfiguration.ephemeralSessionConfiguration;
  cfg.timeoutIntervalForRequest = 20.0;
  cfg.timeoutIntervalForResource = 30.0;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg];
  NSURLSessionDataTask *task = [session
      dataTaskWithRequest:request
        completionHandler:^(NSData *data, NSURLResponse *response, NSError *err) {
          respData = data;
          if ([response isKindOfClass:NSHTTPURLResponse.class])
            statusCode = [(NSHTTPURLResponse *)response statusCode];
          reqErr = err;
          dispatch_semaphore_signal(sem);
        }];
  if (turn) {
    if (![turn start:(id<BuddyVoiceUpload>)task]) {
      [session invalidateAndCancel];
      return nil;
    }
  } else [task resume];
  dispatch_semaphore_wait(
      sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(32 * NSEC_PER_SEC)));
  [session finishTasksAndInvalidate];
  if (statusOut != NULL)
    *statusOut = statusCode;
  if (errorOut != NULL && reqErr != nil)
    *errorOut = reqErr.localizedDescription;
  return respData;
}

static BOOL buddy_verify_api_key_live(NSString *provider, NSString *rawKey,
                                      NSString **errorOut) {
  NSString *clean =
      [rawKey stringByTrimmingCharactersInSet:NSCharacterSet
                                                  .whitespaceAndNewlineCharacterSet];
  if (clean.length == 0) {
    if (errorOut != NULL)
      *errorOut = buddy_t(@"API key is empty");
    return NO;
  }
  NSMutableURLRequest *req = nil;
  if ([provider isEqualToString:@"gemini"]) {
    NSURL *url = [NSURL
        URLWithString:
            @"https://generativelanguage.googleapis.com/v1beta/models?pageSize=1"];
    req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"GET";
    [req setValue:clean forHTTPHeaderField:@"x-goog-api-key"];
  } else if ([provider isEqualToString:@"elevenlabs"]) {
    NSURL *url = [NSURL URLWithString:@"https://api.elevenlabs.io/v1/user"];
    req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"GET";
    [req setValue:clean forHTTPHeaderField:@"xi-api-key"];
  } else {
    if (errorOut != NULL)
      *errorOut = buddy_t(@"Unsupported API provider");
    return NO;
  }
  NSInteger code = 0;
  NSString *netErr = nil;
  buddy_http_request_sync(req, nil, &code, &netErr);
  if (netErr != nil) {
    if (errorOut != NULL)
      *errorOut = netErr;
    return NO;
  }
  if (code >= 200 && code < 300) {
    return YES;
  }
  if (errorOut != NULL) {
    *errorOut =
        code == 401 || code == 403
            ? buddy_t(@"Invalid API key (unauthorized)")
            : [NSString stringWithFormat:buddy_t(@"Verification failed (HTTP %ld)"),
                                         (long)code];
  }
  return NO;
}

static NSString *buddy_transcribe_gemini_wav(NSString *wavPath, NSString *locale,
                                             BuddyVoiceTurn *turn,
                                             NSString **errorOut) {
  NSString *key = buddy_get_api_key(@"gemini");
  if (key.length == 0) {
    if (errorOut != NULL)
      *errorOut = buddy_t(@"Gemini API key not configured — add it in Buddy Settings > API Keys");
    return nil;
  }
  NSData *wav = [NSData dataWithContentsOfFile:wavPath];
  if (wav.length == 0) {
    if (errorOut != NULL)
      *errorOut = buddy_t(@"No audio captured");
    return nil;
  }
  NSString *b64 = [wav base64EncodedStringWithOptions:0];
  NSString *langHint =
      (locale.length > 0 && ![locale isEqualToString:@"auto"])
          ? [NSString stringWithFormat:@" Spoken language hint: %@.", locale]
          : @"";
  NSString *prompt = [NSString
      stringWithFormat:
          @"Transcribe this speech verbatim with proper punctuation and no extra commentary.%@",
          langHint];
  NSDictionary *body = @{
    @"contents" : @[ @{
      @"parts" : @[
        @{@"text" : prompt},
        @{
          @"inline_data" : @{
            @"mime_type" : @"audio/wav",
            @"data" : b64,
          }
        },
      ]
    } ]
  };
  NSData *jsonData = [NSJSONSerialization dataWithJSONObject:body
                                                     options:0
                                                       error:nil];
  NSURL *url = [NSURL
      URLWithString:
          @"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
  req.HTTPMethod = @"POST";
  [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
  [req setValue:key forHTTPHeaderField:@"x-goog-api-key"];
  req.HTTPBody = jsonData;

  NSInteger code = 0;
  NSString *netErr = nil;
  NSData *resp = buddy_http_request_sync(req, turn, &code, &netErr);
  if (netErr != nil) {
    if (errorOut != NULL) *errorOut = netErr;
    return nil;
  }
  if (code < 200 || code >= 300 || resp == nil) {
    if (errorOut != NULL)
      *errorOut = [NSString stringWithFormat:buddy_t(@"Gemini transcribe failed (HTTP %ld)"),
                                             (long)code];
    return nil;
  }
  id parsed = [NSJSONSerialization JSONObjectWithData:resp options:0 error:nil];
  if ([parsed isKindOfClass:NSDictionary.class]) {
    NSArray *cands = parsed[@"candidates"];
    if ([cands isKindOfClass:NSArray.class] && cands.count > 0) {
      NSDictionary *content = cands[0][@"content"];
      NSArray *parts = content[@"parts"];
      if ([parts isKindOfClass:NSArray.class] && parts.count > 0) {
        NSString *text = parts[0][@"text"];
        if ([text isKindOfClass:NSString.class]) {
          return [text stringByTrimmingCharactersInSet:
                           NSCharacterSet.whitespaceAndNewlineCharacterSet];
        }
      }
    }
  }
  return @"";
}

static NSString *buddy_elevenlabs_lang_code(NSString *locale) {
  if (locale.length == 0 || [locale isEqualToString:@"auto"])
    return nil;
  NSString *low = locale.lowercaseString;
  if ([low hasPrefix:@"en"]) return @"eng";
  if ([low hasPrefix:@"ko"]) return @"kor";
  if ([low hasPrefix:@"ja"]) return @"jpn";
  if ([low hasPrefix:@"zh"]) return @"zho";
  if ([low hasPrefix:@"es"]) return @"spa";
  if ([low hasPrefix:@"fr"]) return @"fra";
  if ([low hasPrefix:@"de"]) return @"deu";
  return nil;
}

static NSString *buddy_transcribe_elevenlabs_wav(NSString *wavPath,
                                                 NSString *locale,
                                                 BuddyVoiceTurn *turn,
                                                 NSString **errorOut) {
  NSString *key = buddy_get_api_key(@"elevenlabs");
  if (key.length == 0) {
    if (errorOut != NULL)
      *errorOut = buddy_t(@"ElevenLabs API key not configured — add it in Buddy Settings > API Keys");
    return nil;
  }
  NSData *wav = [NSData dataWithContentsOfFile:wavPath];
  if (wav.length == 0) {
    if (errorOut != NULL)
      *errorOut = buddy_t(@"No audio captured");
    return nil;
  }
  NSString *boundary =
      [NSString stringWithFormat:@"OpenCUABoundary%@", NSUUID.UUID.UUIDString];
  NSMutableData *body = [NSMutableData new];
  void (^addField)(NSString *, NSString *) = ^(NSString *name, NSString *val) {
    NSString *part = [NSString
        stringWithFormat:@"--%@\r\nContent-Disposition: form-data; name=\"%@\"\r\n\r\n%@\r\n",
                         boundary, name, val];
    [body appendData:[part dataUsingEncoding:NSUTF8StringEncoding]];
  };
  addField(@"model_id", @"scribe_v2");
  NSString *lang = buddy_elevenlabs_lang_code(locale);
  if (lang != nil)
    addField(@"language_code", lang);
  NSString *fileHead = [NSString
      stringWithFormat:
          @"--%@\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n",
          boundary];
  [body appendData:[fileHead dataUsingEncoding:NSUTF8StringEncoding]];
  [body appendData:wav];
  NSString *tail = [NSString stringWithFormat:@"\r\n--%@--\r\n", boundary];
  [body appendData:[tail dataUsingEncoding:NSUTF8StringEncoding]];

  NSURL *url =
      [NSURL URLWithString:@"https://api.elevenlabs.io/v1/speech-to-text"];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
  req.HTTPMethod = @"POST";
  [req setValue:[NSString stringWithFormat:@"multipart/form-data; boundary=%@",
                                           boundary]
      forHTTPHeaderField:@"Content-Type"];
  [req setValue:key forHTTPHeaderField:@"xi-api-key"];
  req.HTTPBody = body;

  NSInteger code = 0;
  NSString *netErr = nil;
  NSData *resp = buddy_http_request_sync(req, turn, &code, &netErr);
  if (netErr != nil) {
    if (errorOut != NULL) *errorOut = netErr;
    return nil;
  }
  if (code < 200 || code >= 300 || resp == nil) {
    if (errorOut != NULL)
      *errorOut = [NSString stringWithFormat:buddy_t(@"ElevenLabs Scribe failed (HTTP %ld)"),
                                             (long)code];
    return nil;
  }
  id parsed = [NSJSONSerialization JSONObjectWithData:resp options:0 error:nil];
  if ([parsed isKindOfClass:NSDictionary.class]) {
    NSString *text = parsed[@"text"];
    if ([text isKindOfClass:NSString.class]) {
      return [text stringByTrimmingCharactersInSet:
                       NSCharacterSet.whitespaceAndNewlineCharacterSet];
    }
  }
  return @"";
}

// Fetch off the main queue. Only the current HUD speech request may start
// playback, since Stop or a new prompt can arrive during this request.
static NSData *buddy_elevenlabs_audio(NSString *text) {
  if (text.length == 0 || !buddy_api_is_connected(@"elevenlabs"))
    return nil;
  NSString *key = buddy_get_api_key(@"elevenlabs");
  if (key.length == 0)
    return nil;
  NSDictionary *settings = opencua_settings();
  NSString *voiceId =
      opencua_string(settings, @"elevenLabsVoiceId") ?: @"21m00Tcm4TlvDq8ikWAM";
  NSString *urlStr = [NSString
      stringWithFormat:@"https://api.elevenlabs.io/v1/text-to-speech/%@",
                       voiceId];
  NSMutableURLRequest *req =
      [NSMutableURLRequest requestWithURL:[NSURL URLWithString:urlStr]];
  req.HTTPMethod = @"POST";
  [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
  [req setValue:@"audio/mpeg" forHTTPHeaderField:@"Accept"];
  [req setValue:key forHTTPHeaderField:@"xi-api-key"];
  req.HTTPBody = [NSJSONSerialization
      dataWithJSONObject:@{
        @"text" : text,
        @"model_id" : @"eleven_flash_v2_5",
      }
                 options:0
                   error:nil];
  NSInteger code = 0;
  NSData *mp3 = buddy_http_request_sync(req, nil, &code, nil);
  return code >= 200 && code < 300 && mp3.length ? mp3 : nil;
}
