#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#import <Speech/Speech.h>
#include <mach-o/dyld.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs,
                                                 int disclaim);
extern char **environ;

static pid_t g_voice_child = -1;
static void forward_voice_signal(int sig) {
  if (g_voice_child > 0)
    kill(g_voice_child, sig);
}

static int ensure_disclaimed_voice_process(int argc, char **argv) {
  (void)argc;
  if (getenv("OPENCUA_VOICE_RESPONSIBLE") != NULL)
    return -1;
  uint32_t sz = 0;
  _NSGetExecutablePath(NULL, &sz);
  char *exe = malloc(sz + 1);
  if (exe == NULL || _NSGetExecutablePath(exe, &sz) != 0) {
    free(exe);
    return -1;
  }
  setenv("OPENCUA_VOICE_RESPONSIBLE", "1", 1);
  posix_spawnattr_t attrs;
  posix_spawnattr_init(&attrs);
  responsibility_spawnattrs_setdisclaim(&attrs, 1);
  pid_t pid = -1;
  int rc = posix_spawn(&pid, exe, NULL, &attrs, argv, environ);
  posix_spawnattr_destroy(&attrs);
  free(exe);
  if (rc != 0 || pid <= 0)
    return -1;
  g_voice_child = pid;
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_voice_signal;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  int status = 0;
  while (waitpid(pid, &status, 0) < 0) {
    if (errno != EINTR)
      break;
  }
  if (WIFEXITED(status))
    return WEXITSTATUS(status);
  if (WIFSIGNALED(status))
    return 128 + WTERMSIG(status);
  return 1;
}

static NSString *auth_status_string(SFSpeechRecognizerAuthorizationStatus s) {
  switch (s) {
  case SFSpeechRecognizerAuthorizationStatusAuthorized:
    return @"authorized";
  case SFSpeechRecognizerAuthorizationStatusDenied:
    return @"denied";
  case SFSpeechRecognizerAuthorizationStatusRestricted:
    return @"restricted";
  case SFSpeechRecognizerAuthorizationStatusNotDetermined:
    return @"not-determined";
  }
  return @"unknown";
}

static void emit_json(NSDictionary *dict) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:dict
                                                 options:0
                                                   error:nil];
  if (data != nil) {
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
  }
}

int main(int argc, char **argv) {
  int disclaimedExit = ensure_disclaimed_voice_process(argc, argv);
  if (disclaimedExit >= 0)
    return disclaimedExit;
  @autoreleasepool {
    BOOL checkOnly = NO;
    NSString *recordPath = nil;
    NSString *localeId = @"en-US";
    double timeoutSec = 15.0;
    for (int i = 1; i < argc; i++) {
      NSString *arg = @(argv[i]);
      if ([arg isEqualToString:@"--check"])
        checkOnly = YES;
      else if ([arg isEqualToString:@"--record"] && i + 1 < argc)
        recordPath = @(argv[++i]);
      else if ([arg isEqualToString:@"--locale"] && i + 1 < argc)
        localeId = @(argv[++i]);
      else if ([arg isEqualToString:@"--timeout"] && i + 1 < argc)
        timeoutSec = atof(argv[++i]);
      else {
        fprintf(stderr,
                "usage: voice-input [--check] [--record <wav>] [--locale <id>] [--timeout <sec>]\n");
        return 64;
      }
    }
    if (timeoutSec < 1.0) timeoutSec = 1.0;
    if (timeoutSec > 120.0) timeoutSec = 120.0;

    if ([localeId isEqualToString:@"auto"] || localeId.length == 0)
      localeId = NSLocale.preferredLanguages.firstObject ?: @"en-US";

    // --record <wav>: capture 16 kHz mono PCM WAV directly from the mic until
    // SIGTERM/SIGINT or timeout, for cloud/API engines (Gemini, ElevenLabs).
    if (recordPath.length > 0) {
      AVAuthorizationStatus micAuth =
          [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
      if (micAuth == AVAuthorizationStatusNotDetermined) {
        dispatch_semaphore_t micSem = dispatch_semaphore_create(0);
        __block BOOL granted = NO;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio
                                 completionHandler:^(BOOL ok) {
                                   granted = ok;
                                   dispatch_semaphore_signal(micSem);
                                 }];
        dispatch_semaphore_wait(
            micSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * NSEC_PER_SEC)));
        micAuth = granted ? AVAuthorizationStatusAuthorized
                          : AVAuthorizationStatusDenied;
      }
      if (micAuth != AVAuthorizationStatusAuthorized) {
        emit_json(@{@"error" : @"microphone permission not authorized"});
        return 1;
      }
      AVAudioEngine *recEngine = [AVAudioEngine new];
      AVAudioInputNode *recInput = recEngine.inputNode;
      AVAudioFormat *inFmt = [recInput outputFormatForBus:0];
      AVAudioFormat *outFmt =
          [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatInt16
                                           sampleRate:16000.0
                                             channels:1
                                          interleaved:YES];
      AVAudioConverter *conv = [[AVAudioConverter alloc] initFromFormat:inFmt
                                                               toFormat:outFmt];
      NSError *fileErr = nil;
      NSURL *fileUrl = [NSURL fileURLWithPath:recordPath];
      AVAudioFile *wavFile =
          [[AVAudioFile alloc] initForWriting:fileUrl
                                     settings:outFmt.settings
                                 commonFormat:AVAudioPCMFormatInt16
                                  interleaved:YES
                                        error:&fileErr];
      if (wavFile == nil || conv == nil) {
        emit_json(@{
          @"error" : fileErr.localizedDescription
                         ?: @"failed to open WAV recorder"
        });
        return 1;
      }
      __block AVAudioFrameCount totalFrames = 0;
      [recInput installTapOnBus:0
                     bufferSize:1024
                         format:inFmt
                          block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
                            (void)when;
                            double ratio =
                                outFmt.sampleRate / MAX(1.0, inFmt.sampleRate);
                            AVAudioFrameCount cap = (AVAudioFrameCount)ceil(
                                buffer.frameLength * ratio) + 64;
                            AVAudioPCMBuffer *outBuf =
                                [[AVAudioPCMBuffer alloc] initWithPCMFormat:outFmt
                                                              frameCapacity:cap];
                            __block BOOL provided = NO;
                            NSError *cErr = nil;
                            [conv convertToBuffer:outBuf
                                            error:&cErr
                               withInputFromBlock:^AVAudioBuffer *(
                                   AVAudioPacketCount inNumberOfPackets,
                                   AVAudioConverterInputStatus *outStatus) {
                                 (void)inNumberOfPackets;
                                 if (provided) {
                                   *outStatus =
                                       AVAudioConverterInputStatus_NoDataNow;
                                   return nil;
                                 }
                                 provided = YES;
                                 *outStatus =
                                     AVAudioConverterInputStatus_HaveData;
                                 return buffer;
                               }];
                            if (cErr == nil && outBuf.frameLength > 0) {
                              [wavFile writeFromBuffer:outBuf error:nil];
                              totalFrames += outBuf.frameLength;
                            }
                          }];
      [recEngine prepare];
      NSError *startErr = nil;
      if (![recEngine startAndReturnError:&startErr]) {
        emit_json(@{
          @"error" : startErr.localizedDescription
                         ?: @"failed to start audio recorder"
        });
        return 1;
      }
      dispatch_semaphore_t recStop = dispatch_semaphore_create(0);
      signal(SIGTERM, SIG_IGN);
      signal(SIGINT, SIG_IGN);
      dispatch_queue_t q =
          dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
      dispatch_source_t tSrc =
          dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, q);
      dispatch_source_set_event_handler(tSrc, ^{
        dispatch_semaphore_signal(recStop);
      });
      dispatch_resume(tSrc);
      dispatch_source_t iSrc =
          dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, q);
      dispatch_source_set_event_handler(iSrc, ^{
        dispatch_semaphore_signal(recStop);
      });
      dispatch_resume(iSrc);
      dispatch_semaphore_wait(
          recStop,
          dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeoutSec * NSEC_PER_SEC)));
      [recEngine stop];
      [recInput removeTapOnBus:0];
      dispatch_source_cancel(tSrc);
      dispatch_source_cancel(iSrc);
      wavFile = nil;
      double durationMs = ((double)totalFrames / 16000.0) * 1000.0;
      emit_json(@{
        @"wavPath" : recordPath,
        @"durationMs" : @(llround(durationMs)),
        @"locale" : localeId,
      });
      return 0;
    }

    // Open the microphone before anything else: the recognizer and its
    // authorization take time, and words spoken meanwhile would be lost. The
    // request keeps every buffer until the recognition task reads it.
    AVAudioEngine *engine = nil;
    SFSpeechAudioBufferRecognitionRequest *request = nil;
    AVAudioInputNode *inputNode = nil;
    if (!checkOnly) {
      engine = [AVAudioEngine new];
      request = [SFSpeechAudioBufferRecognitionRequest new];
      request.shouldReportPartialResults = YES;
      request.addsPunctuation = YES;
      request.taskHint = SFSpeechRecognitionTaskHintDictation;
      inputNode = engine.inputNode;
      AVAudioFormat *format = [inputNode outputFormatForBus:0];
      SFSpeechAudioBufferRecognitionRequest *sink = request;
      [inputNode installTapOnBus:0
                      bufferSize:1024
                          format:format
                           block:^(AVAudioPCMBuffer *buffer, AVAudioTime *when) {
                             (void)when;
                             [sink appendAudioPCMBuffer:buffer];
                           }];
      [engine prepare];
      NSError *startError = nil;
      if (![engine startAndReturnError:&startError]) {
        emit_json(@{@"error" : startError.localizedDescription ?: @"failed to start audio engine"});
        return 1;
      }
    }

    NSLocale *locale = [NSLocale localeWithLocaleIdentifier:localeId];
    SFSpeechRecognizer *recognizer =
        [[SFSpeechRecognizer alloc] initWithLocale:locale];
    SFSpeechRecognizerAuthorizationStatus status =
        [SFSpeechRecognizer authorizationStatus];
    if (checkOnly) {
      emit_json(@{
        @"available" : @(recognizer != nil && recognizer.isAvailable),
        @"onDevice" : @(recognizer != nil && recognizer.supportsOnDeviceRecognition),
        @"authorization" : auth_status_string(status),
        @"locale" : localeId,
      });
      return 0;
    }

    if (recognizer == nil || !recognizer.isAvailable) {
      emit_json(@{@"error" : @"speech recognizer unavailable", @"locale" : localeId});
      return 1;
    }
    if (recognizer.supportsOnDeviceRecognition) {
      request.requiresOnDeviceRecognition = YES;
    }

    dispatch_semaphore_t authSem = dispatch_semaphore_create(0);
    __block SFSpeechRecognizerAuthorizationStatus finalAuth = status;
    if (status == SFSpeechRecognizerAuthorizationStatusNotDetermined) {
      [SFSpeechRecognizer requestAuthorization:^(SFSpeechRecognizerAuthorizationStatus s) {
        finalAuth = s;
        dispatch_semaphore_signal(authSem);
      }];
      dispatch_semaphore_wait(
          authSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15 * NSEC_PER_SEC)));
    }
    if (finalAuth != SFSpeechRecognizerAuthorizationStatusAuthorized) {
      emit_json(@{
        @"error" : @"speech recognition not authorized",
        @"authorization" : auth_status_string(finalAuth),
      });
      return 1;
    }

    dispatch_semaphore_t stopSem = dispatch_semaphore_create(0);
    dispatch_semaphore_t finalSem = dispatch_semaphore_create(0);
    __block NSString *latestText = @"";
    __block BOOL isFinal = NO;

    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    dispatch_queue_t sigQ =
        dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    dispatch_source_t termSrc =
        dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, sigQ);
    dispatch_source_set_event_handler(termSrc, ^{
      dispatch_semaphore_signal(stopSem);
    });
    dispatch_resume(termSrc);

    dispatch_source_t intSrc =
        dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, sigQ);
    dispatch_source_set_event_handler(intSrc, ^{
      dispatch_semaphore_signal(stopSem);
    });
    dispatch_resume(intSrc);

    SFSpeechRecognitionTask *task =
        [recognizer recognitionTaskWithRequest:request
                                 resultHandler:^(SFSpeechRecognitionResult *result,
                                                 NSError *error) {
                                   if (result != nil) {
                                     latestText =
                                         result.bestTranscription.formattedString ?: @"";
                                     if (result.isFinal) {
                                       isFinal = YES;
                                       dispatch_semaphore_signal(finalSem);
                                       dispatch_semaphore_signal(stopSem);
                                     }
                                   } else if (error != nil) {
                                     dispatch_semaphore_signal(finalSem);
                                     dispatch_semaphore_signal(stopSem);
                                   }
                                 }];

    dispatch_semaphore_wait(
        stopSem,
        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(timeoutSec * NSEC_PER_SEC)));
    [engine stop];
    [inputNode removeTapOnBus:0];
    [request endAudio];
    // The recognizer delivers the final transcript after endAudio; on-device
    // ko-KR took about 2 s just to load its assets, so 350 ms lost short phrases.
    if (!isFinal) {
      dispatch_semaphore_wait(
          finalSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC)));
    }
    [task cancel];
    dispatch_source_cancel(termSrc);
    dispatch_source_cancel(intSrc);

    emit_json(@{
      @"text" : latestText,
      @"final" : @(isFinal),
      @"locale" : localeId,
    });
    return 0;
  }
}
