#import <Foundation/Foundation.h>

// English source strings double as keys. Keep both translations on one line so
// additions and format changes can be reviewed together in this single binary.
static NSDictionary<NSString *, NSDictionary<NSString *, NSString *> *> *buddy_strings(void) {
  static NSDictionary *tables;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSArray<NSArray<NSString *> *> *rows = @[
      @[ @"Search prompts and answers", @"질문과 답변 검색" ],
      @[ @"Ask about this selection…", @"선택한 영역에 대해 물어보세요…" ],
      @[ @"Continue: ", @"이어서 질문: " ],
      @[ @"OpenCUA  ·  %@", @"OpenCUA  ·  %@" ],
      @[ @"Buddy · %@", @"Buddy · %@" ],
      @[ @"Click again to clear", @"한 번 더 눌러 지우기" ],
      @[ @"Clear failed", @"지우지 못했어요" ],
      @[ @"Clear History", @"기록 지우기" ],
      @[ @"No matches. Try another search.", @"검색 결과가 없어요. 다른 검색어를 입력해 보세요." ],
      @[ @"No conversations yet. Go back and ask Buddy to start one.", @"아직 대화가 없어요. 돌아가서 Buddy에게 질문해 보세요." ],
      @[ @"← Back", @"← 뒤로" ],
      @[ @"Pause agents", @"에이전트 일시정지" ],
      @[ @"Send", @"보내기" ],
      @[ @"Remove attachment", @"첨부 제거" ],
      @[ @"History", @"기록" ],
      @[ @"Settings", @"설정" ],
      @[ @"Writing", @"글쓰기" ],
      @[ @"Today: %ld words · %ld accepted · %ld fixes", @"오늘 %ld단어 · 수락 %ld회 · 교정 %ld회" ],
      @[ @"Dictate", @"받아쓰기" ],
      @[ @"Finish dictation", @"받아쓰기 완료" ],
      @[ @"Finish", @"완료" ],
      @[ @"Speak, then click Finish", @"말한 뒤 완료를 누르세요" ],
      @[ @"Writing needs Accessibility and Input Monitoring.", @"손쉬운 사용 및 입력 모니터링 권한이 필요합니다." ],
      @[ @"Guide me", @"화면 안내" ],
      @[ @"Run agent", @"작업 맡기기" ],
      @[ @"Choose Claude, Codex or OmO for background work.", @"백그라운드 작업은 Claude, Codex, OmO 중에서 선택하세요." ],
      @[ @"Choose an editable field first.", @"먼저 입력할 곳에 커서를 놓으세요." ],
      @[ @"Dictating · Finish to insert, Esc to cancel", @"받아쓰기 중 · 완료로 입력, Esc로 취소" ],
      @[ @"Dictation inserted", @"받아쓰기 완료" ],
      @[ @"Not inserted. Check the original field.", @"입력하지 않았어요. 원래 입력란을 확인하세요." ],
      @[ @"Inline suggestions · Switch off to pause", @"입력 중 제안 · 끄면 일시 중지" ],
      @[ @"Tab: accept word    `: accept line    Esc: dismiss", @"Tab: 한 단어 입력    `: 한 줄 입력    Esc: 제안 닫기" ],
      @[ @"Local", @"로컬" ],
      @[ @"Apple available · Both models run on this Mac.", @"Apple 사용 가능 · 두 모델 모두 이 Mac에서 실행됩니다." ],
      @[ @"Apple unavailable · Local will be used instead.", @"Apple 사용 불가 · 대신 로컬 모델을 사용합니다." ],
      @[ @"Use window titles and visible text for context", @"창 제목과 화면에 보이는 텍스트를 참고" ],
      @[ @"Remember names on this Mac after two uses", @"두 번 입력한 이름을 이 Mac에 저장" ],
      @[ @"Exclude from suggestions · Separate with commas", @"제안에서 제외 · 쉼표로 구분하세요" ],
      @[ @"Apps", @"앱" ],
      @[ @"App names or bundle IDs", @"앱 이름 또는 번들 ID" ],
      @[ @"Sites", @"사이트" ],
      @[ @"Bare domains, e.g. example.com", @"도메인만 입력 (예: example.com)" ],
      @[ @"Last 7 days: %@", @"최근 7일: %@" ],
      @[ @"Learned words", @"학습한 단어" ],
      @[ @"No learned words", @"학습한 단어 없음" ],
      @[ @"Forget", @"삭제" ],
      @[ @"Cursor Follow", @"포인터 따라가기" ],
      @[ @"ON", @"켬" ],
      @[ @"OFF", @"끔" ],
      @[ @"Voice Reply", @"답변 읽기" ],
      @[ @"Notch", @"노치" ],
      @[ @"Bottom", @"하단" ],
      @[ @"Top Bar", @"상단" ],
      @[ @"Position", @"위치" ],
      @[ @"Hide Buddy", @"Buddy 가리기" ],
      @[ @"Shortcut %@  ·  %@ display", @"단축키 %@  ·  %@ 디스플레이" ],
      @[ @"Standard", @"일반" ],
      @[ @"Stop", @"중지" ],
      @[ @"Speak", @"읽기" ],
      @[ @"OpenCUA Buddy", @"OpenCUA Buddy" ],
      @[ @"Attached: %@", @"첨부: %@" ],
      @[ @"Point & Draw", @"가리키기" ],
      @[ @"Ask, point, or draw…", @"말하거나 가리켜서 부탁해 보세요…" ],
      @[ @"Your turn · agents stopped", @"내 차례 · 에이전트 멈춤" ],
      @[ @"Give Control Back", @"제어권 돌려주기" ],
      @[ @"Resume", @"재개" ],
      @[ @"Awaiting verification", @"확인 대기" ],
      @[ @"check the result before marking done.", @"완료 처리하기 전에 결과를 확인해 주세요." ],
      @[ @"Clear notes", @"메모 지우기" ],
      @[ @"Voice", @"말하기" ],
      @[ @"Last answer", @"최근 답변" ],
      @[ @"AGENTS ON THIS MAC (%lu)", @"이 Mac의 에이전트 (%lu)" ],
      @[ @"Copied", @"복사됨" ],
      @[ @"Copy", @"복사" ],
      @[ @"‹ Previous", @"‹ 이전" ],
      @[ @"Next ›", @"다음 ›" ],
      @[ @"Continue", @"이어서 질문" ],
      @[ @"now", @"방금" ],
      @[ @"%ldm", @"%ld분 전" ],
      @[ @"%ldh", @"%ld시간 전" ],
      @[ @"MMM d", @"M월 d일" ],
      @[ @"Voice input", @"음성 입력" ],
      @[ @"Select", @"선택" ],
      @[ @"Draw", @"그리기" ],
      @[ @"Undo", @"취소" ],
      @[ @"Clear", @"지우기" ],
      @[ @"Ask Buddy", @"질문하기" ],
      @[ @"Lasso %.0f×%.0f", @"올가미 %.0f×%.0f" ],
      @[ @"Lasso (%lu strokes)", @"올가미 (선 %lu개)" ],
      @[ @"Lasso screen", @"화면 전체" ],
      @[ @"API key is empty", @"API 키가 비어 있어요" ],
      @[ @"Unsupported API provider", @"지원하지 않는 API 제공업체예요" ],
      @[ @"Invalid API key (unauthorized)", @"API 키가 올바르지 않아요" ],
      @[ @"Verification failed (HTTP %ld)", @"확인 실패 (HTTP %ld)" ],
      @[ @"Gemini API key not configured — add it in Buddy Settings > API Keys", @"Buddy 설정 > API 키에서 Gemini 키를 추가하세요" ],
      @[ @"No audio captured", @"녹음된 소리가 없어요" ],
      @[ @"Gemini transcribe failed (HTTP %ld)", @"Gemini 받아쓰기 실패 (HTTP %ld)" ],
      @[ @"ElevenLabs API key not configured — add it in Buddy Settings > API Keys", @"Buddy 설정 > API 키에서 ElevenLabs 키를 추가하세요" ],
      @[ @"ElevenLabs Scribe failed (HTTP %ld)", @"ElevenLabs 받아쓰기 실패 (HTTP %ld)" ],
      @[ @"Default", @"기본값" ],
      @[ @"Med", @"보통" ],
      @[ @"No %@ voice installed · Using default", @"%@ 음성이 없어 기본 음성을 사용해요" ],
      @[ @"Could not start macOS speech", @"macOS 음성을 시작할 수 없어요" ],
      @[ @"Invalid job receipt", @"작업 확인 정보가 올바르지 않아요" ],
      @[ @"Demo paused", @"시범 일시 정지" ],
      @[ @"Recording discarded", @"기록을 삭제했어요" ],
      @[ @"No verified steps yet.", @"아직 확인된 단계가 없어요." ],
      @[ @"Wait for the current step to finish.", @"현재 단계가 끝날 때까지 기다려 주세요." ],
      @[ @"Already recording. Save or discard the recording first.", @"이미 기록 중이에요. 먼저 저장하거나 삭제하세요." ],
      @[ @"Button observation needs an accessible app.", @"버튼을 확인하려면 손쉬운 사용을 지원하는 앱이 필요해요." ],
      @[ @"%@ · Recording actions for two minutes. Input text is not saved. Say “show recording” to review.", @"%@ · 2분 동안 동작을 기록해요. 입력 내용은 저장하지 않아요. ‘학습 확인’으로 확인하세요." ],
      @[ @"Recording verified Buddy steps only.", @"확인된 Buddy 단계만 학습해요." ],
      @[ @"No verified steps.", @"아직 확인된 단계가 없어요." ],
      @[ @"Provide a workflow name.", @"워크플로 이름을 입력하세요." ],
      @[ @"Stopped after %lu verified steps.", @"%lu단계를 확인한 뒤 중지했어요." ],
      @[ @"Stopped after the in-flight press.", @"진행 중인 클릭을 마치고 중지했어요." ],
      @[ @"Execution stopped.", @"실행을 중지했어요." ],
      @[ @"No verified route. Check the current window.", @"확인된 경로가 없어요. 현재 창을 확인하세요." ],
      @[ @"Observation changed or stopped.", @"화면이 바뀌었거나 확인이 중단됐어요." ],
      @[ @"Planner did not return a step.", @"다음 단계를 찾지 못했어요." ],
      @[ @"%@ did not answer in %llds", @"%@ 응답 시간 초과 (%lld초)" ],
      @[ @"%@ failed (exit %d)", @"%@ 실행 실패 (종료 코드 %d)" ],
      @[ @"See ~/.opencua/logs/buddy-hud.log", @"홈 폴더의 .opencua/logs/buddy-hud.log 파일을 확인하세요" ],
      @[ @"%@ sent an empty reply", @"%@ 답변이 비어 있어요" ],
      @[ @"Speech or mic permission needed", @"음성 인식 또는 마이크 권한이 필요해요" ],
      @[ @"Voice input failed", @"음성 입력 실패" ],
      @[ @"Didn't catch that", @"잘 듣지 못했어요" ],
      @[ @"Hold the shortcut or Voice, speak, then let go", @"단축키나 음성 버튼을 누른 채 말하고 손을 떼세요" ],
      @[ @"Guide stopped · 안내 종료", @"안내를 종료했어요" ],
      @[ @"New chat started.", @"새 대화를 시작해요." ],
      @[ @"No further steps will run.", @"다음 단계부터는 실행하지 않아요." ],
      @[ @"Workflow not found for this app.", @"이 앱에 저장된 워크플로가 없어요." ],
      @[ @"Buddy jobs", @"Buddy 작업" ],
      @[ @"Input required", @"입력이 필요해요" ],
      @[ @"Run workflow NAME :: text", @"워크플로 실행 이름 :: 텍스트" ],
      @[ @"Unexpected input", @"예상하지 못한 입력이에요" ],
      @[ @"Check the workflow fields.", @"워크플로 입력란을 확인하세요." ],
      @[ @"Recording", @"기록 중" ],
      @[ @"Step not recorded. Check the window and try again.", @"이 단계는 기록하지 못했어요. 창을 확인하고 다시 시도하세요." ],
      @[ @"Recording finished. Say “show recording” to review.", @"기록을 마쳤어요. ‘학습 확인’으로 확인하세요." ],
      @[ @"Field not verified", @"입력 결과를 확인하지 못했어요" ],
      @[ @"%@ · Run workflow NAME :: text", @"%@ · 이름 워크플로 실행 입력값 내용" ],
      @[ @"Save or discard the demonstration before replaying.", @"재생하기 전에 시범을 저장하거나 삭제하세요." ],
      @[ @"Use 1–12 steps", @"1–12단계를 입력하세요" ],
      @[ @"press Next | Preview → Finish | Done", @"누르기 다음 | 미리보기 → 마침 | 완료" ],
      @[ @"Busy", @"작업 중" ],
      @[ @"Wait or say stop actions.", @"기다리거나 “실행 중지”라고 말하세요." ],
      @[ @"Save the current recording first.", @"현재 기록을 먼저 저장하세요." ],
      @[ @"Sequence stopped", @"순서대로 실행을 중지했어요" ],
      @[ @"Looking at your screen…", @"화면 확인 중…" ],
      @[ @"Preparing…", @"준비 중…" ],
      @[ @"No enabled agent", @"사용할 에이전트가 없어요" ],
      @[ @"Guide stopped", @"안내 종료" ],
      @[ @"The target window is no longer visible.", @"대상 창이 더 이상 보이지 않아요." ],
      @[ @"Attachment unavailable", @"첨부 파일을 사용할 수 없어요" ],
      @[ @"Select the area again or remove the attachment.", @"영역을 다시 선택하거나 첨부 파일을 제거하세요." ],
      @[ @"Screen capture failed", @"화면 캡처 실패" ],
      @[ @"No image was sent.", @"이미지를 보내지 않았어요." ],
      @[ @"%@ could not start", @"%@ 시작 실패" ],
      @[ @"Thinking…", @"생각 중…" ],
      @[ @"Answering…", @"답변 중…" ],
      @[ @"Buddy error", @"Buddy 오류" ],
      @[ @"Hex is not installed — install Hex and complete its first-run setup first", @"Hex를 설치하고 초기 설정을 마치세요" ],
      @[ @"Hex not installed", @"Hex가 설치되지 않았어요" ],
      @[ @"Hex needs setup first", @"먼저 Hex를 설정하세요" ],
      @[ @"Connect your Gemini API key in Buddy Settings > API Keys first", @"Buddy 설정 > API 키에서 Gemini 키를 연결하세요" ],
      @[ @"Gemini API not connected", @"Gemini API가 연결되지 않았어요" ],
      @[ @"Connect your ElevenLabs API key in Buddy Settings > API Keys first", @"Buddy 설정 > API 키에서 ElevenLabs 키를 연결하세요" ],
      @[ @"ElevenLabs API not connected", @"ElevenLabs API가 연결되지 않았어요" ],
      @[ @"Listening (%@)…", @"듣는 중 (%@)…" ],
      @[ @"Speak now — release hotkey or click Voice to send", @"말한 뒤 단축키를 놓거나 음성 버튼을 눌러 보내세요" ],
      @[ @"Voice helper missing", @"음성 도구가 없어요" ],
      @[ @"failed to launch voice-input", @"음성 입력 도구를 실행할 수 없어요" ],
      @[ @"Transcribing (%@)…", @"받아쓰는 중 (%@)…" ],
      @[ @"Converting speech to text…", @"음성을 텍스트로 변환하고 있어요…" ],
      @[ @"Hex dictation failed", @"Hex 받아쓰기 실패" ],
      @[ @"voice-input exited %d with no result", @"음성 입력 결과가 없어요 (종료 코드 %d)" ],
      @[ @"Draw could not start", @"그리기를 시작할 수 없어요" ],
      @[ @"Auto", @"자동" ],
      @[ @"Agents paused", @"에이전트 일시정지" ],
      @[ @"You have control", @"직접 제어 중" ],
      @[ @"Buddy · Jobs", @"Buddy · 작업" ],
      @[ @"OmO · Neon · Low", @"OmO · Neon · 낮음" ],
      @[ @"Click Save in the top-right to apply your changes. I highlighted the button for you.", @"오른쪽 위의 저장 버튼을 누르면 변경 사항이 적용돼요. 버튼을 표시해 뒀어요." ],
      @[ @"Drawing (3 strokes)", @"그림 (선 3개)" ],
      @[ @"Not installed — install Hex and complete its first-run setup first", @"Hex를 설치하고 초기 설정을 마치세요" ],
      @[ @"Installed — open Hex and finish setup first", @"Hex를 열어 설정을 마치세요" ],
      @[ @"Installed but not running — open Hex & finish setup first", @"Hex를 실행하고 설정을 마치세요" ],
      @[ @"Hex setup incomplete — download a speech model in Hex first", @"Hex에서 음성 모델을 다운로드하세요" ],
      @[ @"Hex setup incomplete — grant Hex permissions & finish onboarding", @"Hex에 권한을 허용하고 초기 설정을 마치세요" ],
      @[ @"local model", @"로컬 모델" ],
      @[ @"Ready · %@ (on-device)", @"준비됨 · %@ (기기 내 처리)" ],
      @[ @"Hex ready", @"Hex 준비됨" ],
      @[ @"Install Hex", @"Hex 설치" ],
      @[ @"Set Up Hex", @"Hex 설정" ],
      @[ @"Hex requires setup", @"Hex 설정 필요" ],
      @[ @"● Connected · Gemini Transcribe (%@)", @"● 연결됨 · Gemini Transcribe (%@)" ],
      @[ @"API key", @"API 키" ],
      @[ @"Add Key", @"키 추가" ],
      @[ @"○ Gemini API key not connected — configure in API Keys", @"○ API 키 설정에서 Gemini 키를 연결하세요" ],
      @[ @"● Connected · ElevenLabs Scribe (%@)", @"● 연결됨 · ElevenLabs Scribe (%@)" ],
      @[ @"○ ElevenLabs API key not connected — configure in API Keys", @"○ API 키 설정에서 ElevenLabs 키를 연결하세요" ],
      @[ @"● Ready · Apple On-Device Neural Speech", @"● 준비됨 · Apple 기기 내 음성 인식" ],
      @[ @"● Ready · Apple Speech Recognition", @"● 준비됨 · Apple 음성 인식" ],
      @[ @"○ Denied · Allow Speech Recognition in Permissions", @"○ 거부됨 · 권한에서 음성 인식을 허용하세요" ],
      @[ @"○ Permission needed · Will prompt on first voice use", @"○ 권한 필요 · 처음 음성을 사용할 때 요청해요" ],
      @[ @"○ Unavailable · voice-input helper missing or offline", @"○ 음성 입력 도구를 사용할 수 없어요" ],
      @[ @"Record Hotkey", @"단축키 기록" ],
      @[ @"Enter an API key first", @"API 키를 먼저 입력하세요" ],
      @[ @"Verifying connection…", @"연결 확인 중…" ],
      @[ @"Connection failed", @"연결 실패" ],
      @[ @"Press keys… (Esc)", @"키 누르기… (Esc)" ],
      @[ @"Listening…", @"입력 대기 중…" ],
      @[ @"Based on your request", @"질문에 따라 선택" ],
      @[ @"Model: %@", @"모델: %@" ],
      @[ @"Model: backend default", @"모델: 에이전트 기본값" ],
      @[ @"Saved ✓", @"저장됨 ✓" ],
      @[ @"How Buddy helps", @"Buddy 어시스턴트" ],
      @[ @"Choose an agent or let Auto pick one for each question.", @"에이전트를 직접 선택하거나 질문에 따라 자동으로 선택해요." ],
      @[ @"Model", @"모델" ],
      @[ @"Custom", @"직접 입력" ],
      @[ @"custom id", @"모델 ID" ],
      @[ @"Effort", @"추론 수준" ],
      @[ @"Low", @"낮음" ],
      @[ @"High", @"높음" ],
      @[ @"XHigh", @"매우 높음" ],
      @[ @"Max", @"최대" ],
      @[ @"Agent", @"에이전트" ],
      @[ @"%@ (not installed)", @"%@ (미설치)" ],
      @[ @"Buddy Instructions", @"Buddy 지침" ],
      @[ @"Describe how you like to work. Buddy handles screen guidance.", @"원하는 작업 방식을 적어 주세요. 화면 안내는 Buddy가 맡아요." ],
      @[ @"Save", @"저장" ],
      @[ @"Reset Default", @"기본값 복원" ],
      @[ @"General", @"일반" ],
      @[ @"OpenCUA Buddy add-on: companion cursor, responses & intelligence", @"Buddy 포인터, 답변 표시 및 앱 정보 공유를 설정해요." ],
      @[ @"Companion Cursor & Output Bubble", @"Buddy 포인터 및 말풍선" ],
      @[ @"Follows beside your mouse and shows replies right there", @"마우스 포인터를 따라다니며 바로 옆에 답변을 표시해요." ],
      @[ @"Cursor Side", @"표시 방향" ],
      @[ @"Left", @"왼쪽" ],
      @[ @"Right", @"오른쪽" ],
      @[ @"HUD Placement", @"Buddy 표시 위치" ],
      @[ @"Accessible from OpenCUA menu bar › Buddy · Notch on MacBooks", @"OpenCUA 메뉴에서 Buddy를 열어요. MacBook에서는 노치에 표시돼요." ],
      @[ @"Auto (Notch / OpenCUA Menu)", @"자동 (노치 또는 OpenCUA 메뉴)" ],
      @[ @"OpenCUA Intelligence Sync", @"OpenCUA 정보 동기화" ],
      @[ @"Share learned app controls, menus, skills & active state", @"학습한 앱 제어 항목, 메뉴, 스킬 및 사용 상태를 공유해요." ],
      @[ @"Permissions & Onboarding", @"권한 설정" ],
      @[ @"Microphone, Speech Recognition, Accessibility & Screen Recording", @"마이크, 음성 인식, 손쉬운 사용 및 화면 기록" ],
      @[ @"1. Microphone", @"1. 마이크" ],
      @[ @"Hear your voice for Push-to-Talk & Buddy Voice", @"단축키나 음성 버튼으로 목소리 입력" ],
      @[ @"Granted", @"허용됨" ],
      @[ @"Allow Mic", @"마이크 허용" ],
      @[ @"2. Speech Recognition", @"2. 음성 인식" ],
      @[ @"Transcribe voice commands locally with Apple Speech", @"Apple 음성 인식으로 기기에서 받아쓰기" ],
      @[ @"Open Settings", @"설정 열기" ],
      @[ @"3. Accessibility", @"3. 손쉬운 사용" ],
      @[ @"Drag OpenCUA into Privacy > Accessibility", @"손쉬운 사용 목록에 OpenCUA를 드래그하세요" ],
      @[ @"4. Screen Recording", @"4. 화면 기록" ],
      @[ @"Capture screen context & Lasso regions on demand", @"필요할 때 화면이나 선택 영역 캡처" ],
      @[ @"● Granted", @"● 허용됨" ],
      @[ @"○ Required", @"○ 필요" ],
      @[ @"Refresh Status", @"상태 새로 고침" ],
      @[ @"Shortcuts & Voice", @"단축키 및 음성" ],
      @[ @"Push-to-Talk hotkey, spoken replies, and dictation", @"음성 입력 단축키, 답변 읽기 및 받아쓰기" ],
      @[ @"Push-to-Talk Voice Hotkey", @"음성 입력 단축키" ],
      @[ @"Hold to talk with mic (release to send) · Quick tap to type", @"길게 눌러 말하고 놓으면 전송 · 짧게 누르면 글로 입력" ],
      @[ @"Reset (⌃⌥)", @"재설정 (⌃⌥)" ],
      @[ @"Show Answers as They Arrive", @"답변을 실시간으로 표시" ],
      @[ @"Speak Replies Automatically", @"답변 자동으로 읽기" ],
      @[ @"ElevenLabs connected · Reply voice is the macOS fallback", @"ElevenLabs 연결됨 · 필요할 때 macOS 음성을 사용해요" ],
      @[ @"Read answers aloud when they’re ready.", @"답변이 준비되면 소리 내어 읽어요." ],
      @[ @"Reply voice", @"답변 음성" ],
      @[ @"Uses this voice for its language and a matching voice for other languages.", @"답변 언어가 같으면 선택한 음성으로, 다르면 해당 언어에 맞는 음성으로 읽어요." ],
      @[ @"Auto (match answer language)", @"자동 (답변 언어에 맞춤)" ],
      @[ @"Input & reply language", @"입력 및 답변 언어" ],
      @[ @"Auto (System: %@)", @"자동 (시스템: %@)" ],
      @[ @"English (en-US)", @"영어 (en-US)" ],
      @[ @"Korean — 한국어 (ko-KR)", @"한국어 (ko-KR)" ],
      @[ @"Japanese — 日本語 (ja-JP)", @"일본어 (ja-JP)" ],
      @[ @"Chinese — 中文 (zh-CN)", @"중국어 (zh-CN)" ],
      @[ @"Spanish — Español (es-ES)", @"스페인어 (es-ES)" ],
      @[ @"French — Français (fr-FR)", @"프랑스어 (fr-FR)" ],
      @[ @"German — Deutsch (de-DE)", @"독일어 (de-DE)" ],
      @[ @"Dictation Engine", @"받아쓰기 엔진" ],
      @[ @"● Connected", @"● 연결됨" ],
      @[ @"○ Not connected", @"○ 연결 안 됨" ],
      @[ @"Change Key", @"키 변경" ],
      @[ @"Remove", @"제거" ],
      @[ @"Stored masked & verified (0600)", @"확인된 키를 가려서 저장함 (0600)" ],
      @[ @"Connect", @"연결" ],
      @[ @"Cancel", @"취소" ],
      @[ @"Key is masked, hashed (SHA-256) and verified live on save", @"저장 시 키를 확인하고 가림 처리와 SHA-256 해시를 적용해요" ],
      @[ @"API Keys", @"API 키" ],
      @[ @"Connect Gemini (dictation) & ElevenLabs (Scribe STT + AI voice)", @"Gemini 받아쓰기와 ElevenLabs 음성 인식 및 답변 읽기를 연결해요." ],
      @[ @"Live speech transcription with Gemini 2.5 Flash", @"Gemini 2.5 Flash로 실시간 받아쓰기" ],
      @[ @"Scribe v2 live dictation & Eleven Flash v2.5 voice replies", @"Scribe v2 받아쓰기 및 Eleven Flash v2.5 음성 답변" ],
      @[ @"Agents & Bots", @"에이전트 및 봇" ],
      @[ @"Toggle which installed agents appear in Buddy (binary path shown below)", @"Buddy에 표시할 에이전트를 선택하세요. 이름 아래에 설치 경로가 표시돼요." ],
      @[ @"Not installed", @"미설치" ],
      @[ @"Active", @"사용 중" ],
      @[ @"Use", @"사용" ],
      @[ @"Assistant", @"어시스턴트" ],
      @[ @"Permissions", @"권한" ],
      @[ @"OpenCUA Buddy Settings", @"OpenCUA Buddy 설정" ],
      @[ @"Language", @"언어" ],
      @[ @"English", @"English" ],
      @[ @"한국어", @"한국어" ],
      @[ @"Xhigh", @"매우 높음" ],
      @[ @"Replay tour", @"사용법 다시 보기" ],
      @[ @"Skip", @"건너뛰기" ],
      @[ @"Back", @"이전" ],
      @[ @"Next", @"다음" ],
      @[ @"Done", @"완료" ],
      @[ @"Open Buddy with a shortcut", @"단축키로 Buddy 열기" ],
      @[ @"Your shortcut: %@", @"내 단축키: %@" ],
      @[ @"Hold to talk, tap to open.", @"길게 누르면 말할 수 있고, 짧게 누르면 Buddy가 열려요." ],
      @[ @"Ask out loud", @"말로 질문하기" ],
      @[ @"Release the shortcut to send your question.", @"단축키에서 손을 떼면 질문이 전송돼요." ],
      @[ @"Choose Speak to hear an answer or Stop to end playback.", @"답변에서 읽기를 누르면 소리 내어 읽고, 중지를 누르면 멈춰요." ],
      @[ @"Ask about part of your screen", @"화면 일부를 선택해 질문하기" ],
      @[ @"Choose Point & Draw and circle what you want to ask about.", @"가리키기를 누르고 궁금한 부분에 동그라미를 그리세요." ],
      @[ @"Choose Ask Buddy, then type your question.", @"질문하기를 누른 다음 질문을 입력하세요." ],
      @[ @"Find a past answer", @"지난 답변 찾기" ],
      @[ @"Open History to search your questions and answers.", @"대화 기록에서 이전 질문과 답변을 검색할 수 있어요." ],
      @[ @"Choose a conversation to open its answer again.", @"대화를 누르면 그 답변이 다시 열려요." ],
      @[ @"Allow Buddy to use the microphone.", @"Buddy가 마이크를 사용하도록 허용하세요." ],
      @[ @"Open Microphone settings", @"마이크 설정 열기" ],
      @[ @"Allow speech recognition for Buddy.", @"Buddy의 음성 인식을 허용하세요." ],
      @[ @"Open Speech Recognition settings", @"음성 인식 설정 열기" ],
      @[ @"Screen Recording is off", @"화면 기록이 꺼져 있어요" ],
      @[ @"No image sent. Allow Screen Recording for Buddy.", @"화면 없이 보냈어요. Buddy의 화면 기록을 허용하세요." ],
      @[ @"Open Screen Recording settings", @"화면 기록 설정 열기" ],
      @[ @"Install or enable Claude, OmO, Codex, Hermes, OpenClaw, Grok or Bop.", @"설치 또는 활성화: Claude, OmO, Codex, Hermes, OpenClaw, Grok, Bop" ],
      @[ @"Open Buddy settings", @"Buddy 설정 열기" ],
      @[ @"Run opencua setup in Terminal.", @"터미널에서 opencua setup을 실행하세요." ],
      @[ @"Copy command", @"명령어 복사" ],
    ];
    NSMutableDictionary *en = [NSMutableDictionary new], *ko = [NSMutableDictionary new];
    for (NSArray<NSString *> *row in rows) {
      en[row[0]] = row[0];
      if (row.count > 1) ko[row[0]] = row[1];
    }
    tables = @{ @"en": en.copy, @"ko": ko.copy };
  });
  return tables;
}

static NSString *buddy_resolve_language(NSString *setting, NSArray<NSString *> *preferred) {
  if ([setting isEqual:@"ko"] || [setting isEqual:@"en"]) return setting;
  if (!setting || [setting isEqual:@"auto"]) {
    for (NSString *language in preferred) {
      if ([language.lowercaseString hasPrefix:@"ko"]) return @"ko";
      if ([language.lowercaseString hasPrefix:@"en"]) return @"en";
    }
  }
  return @"en";
}

// Voice and agent outcomes may be formatted off the main thread.
static _Atomic(BOOL) buddyKorean;
static void buddy_set_language(NSString *setting) {
  buddyKorean = [buddy_resolve_language(setting, NSLocale.preferredLanguages) isEqual:@"ko"];
}

static NSString *buddy_t(NSString *key) {
  NSDictionary *tables = buddy_strings();
  return (buddyKorean ? tables[@"ko"][key] : nil) ?: tables[@"en"][key] ?: key;
}

typedef NS_ENUM(NSInteger, BuddyFailure) {
  BuddyFailureNone, BuddyFailureMic, BuddyFailureSpeech, BuddyFailureScreen,
  BuddyFailureAgent, BuddyFailureVoice
};

static NSString *const kBuddySetupCommand = @"opencua setup";
static NSString *const kBuddyAssistantTarget = @"assistant";

// The target is a fixed local value, never an agent response or feed field.
static NSDictionary<NSString *, NSString *> *buddy_remedy(BuddyFailure failure, NSDictionary *strings) {
  NSString *cause, *step, *button, *target;
  switch (failure) {
    case BuddyFailureMic:
      cause = @"Speech or mic permission needed";
      step = @"Allow Buddy to use the microphone.";
      button = @"Open Microphone settings";
      target = @"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
      break;
    case BuddyFailureSpeech:
      cause = @"Speech or mic permission needed";
      step = @"Allow speech recognition for Buddy.";
      button = @"Open Speech Recognition settings";
      target = @"x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition";
      break;
    case BuddyFailureScreen:
      cause = @"Screen Recording is off";
      step = @"No image sent. Allow Screen Recording for Buddy.";
      button = @"Open Screen Recording settings";
      target = @"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
      break;
    case BuddyFailureAgent:
      cause = @"No enabled agent";
      step = @"Install or enable Claude, OmO, Codex, Hermes, OpenClaw, Grok or Bop.";
      button = @"Open Buddy settings";
      target = kBuddyAssistantTarget;
      break;
    case BuddyFailureVoice:
      cause = @"Voice helper missing";
      step = @"Run opencua setup in Terminal.";
      button = @"Copy command";
      target = kBuddySetupCommand;
      break;
    default: return nil;
  }
  return @{@"text": strings[cause] ?: cause, @"detail": strings[step] ?: step,
           @"button": strings[button] ?: button, @"target": target};
}

static NSDictionary *buddy_current_remedy(BuddyFailure failure) {
  return buddy_remedy(failure, buddy_strings()[buddyKorean ? @"ko" : @"en"]);
}
