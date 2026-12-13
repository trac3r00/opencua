# macOS에서 사람이 하는 작업과 에이전트가 하는 작업

2026-12-12 소스 기준. 사용자가 보고 있는 창을 임의로 바꾸지 않고 **대상 확인 → 작업 → 결과 확인 → 실패 시 복구**까지 가능한지를 기준으로 점검했다. CLI는 사용자가 터미널에서 직접 실행하는 경로이고, 에이전트는 OpenCUA의 MCP와 `run_script`를 사용한다. 이 표는 모든 Mac 앱의 호환성 인증이 아니다.

## 먼저 선택할 경로

- 사람이 한 번 확인할 때는 `opencua apps find`, 변화가 생길 때까지 기다릴 때는 `apps wait-for`를 쓴다. 여러 문서가 열려 있으면 `opencua windows list`로 창 번호를 확인한다.
- 에이전트는 `get_capabilities`에 `detail:true`를 주면 현재 프로필의 `actions.tools`와 스크립트 단계인 `actions.step_types`를 구별할 수 있다. **문법이 있다는 뜻이지 권한이 있거나 앱이 해당 동작을 반드시 받는다는 뜻은 아니다.** 접근성, 화면 기록, 중지 상태는 응답의 별도 필드에서 확인한다.
- 다른 사람의 문서가 선택되거나 대상 창이 바뀌면 자동으로 다른 창에 재시도하지 않는다. 사용 중인 Mac에서 앞으로 튀어나올 수 있는 작업은 백그라운드에서 거부될 수 있다. `opencua stop`으로 중지하고, 상황을 확인한 뒤에만 `opencua resume`으로 푼다.

## 작업별 지원 범위

`추가`와 `수정`은 이번 변경에서 가상 앱 또는 모의 네이티브 호출로 검증했다. `기존`은 소스에 경로가 있음을 확인한 것으로, 모든 앱에서 실제 실행했다는 뜻은 아니다. `제한`은 별도 권한·호환성·안전 제약이나 전용 기능 공백이다.

| 작업 | 사람용 CLI | 에이전트·SDK | 확인 결과와 제한 |
|---|---|---|---|
| 설치·권한 진단 | `doctor`, `permissions check` | `get_capabilities` | 추가: 상세 응답에서 활성 도구와 단계 목록 구분 |
| 실행 앱·창 찾기 | `apps list`, `windows list`, `windows active` | `list_apps`, `list_windows`, `apple.windows()` | 기존. 보이는 순서만으로 대상 문서를 고르지 않는다 |
| 앱·파일·링크 열기 | CLI에 동등한 전용 명령 없음 | `open_app`의 `file`, `open_url` 단계, SDK `openApp` | 기존. 앱에 따라 스스로 활성화할 수 있다 |
| 창·화면 관찰 | `apps state`, `screen`, `screenshot` | `get_app_state`, `list_displays`, `analyze_screen` | 기존. 픽셀·화면 분석에는 권한과 지원 클라이언트가 필요하다 |
| 레이블·역할·값으로 검색 | **`apps find`** | `find_elements`, `app.find`, SDK `Observation.find` | 추가. 직접 검색은 AX만 사용한다. 보호 필드 값은 출력하지 않는다 |
| 표시·사라짐 대기 | **`apps wait-for`**, `--gone` | `wait_for`, `app.waitFor`, SDK `waitFor` | 추가·수정. 단순 `wait`와 달리 실제 조건을 검사한다. SDK `waitFor`는 나타남용 |
| 사라짐·결과 검증 | `apps find`·`wait-for`의 상태와 종료 코드 | `verify_state`, `expect`, SDK `absent` | 수정. 읽기 실패·잘림·메뉴만 관찰한 경우 부재를 인정하지 않는다 |
| 클릭·드래그·마우스 이동 | `click`, `double-click`, `right-click`, `middle-click`, `move`, `drag` | `click`, `click_target`, `drag` | 기존. CLI 저수준 입력은 명시적 프로세스 대상 필수 |
| 클릭 없이 가리키기 | `move` | **`app.hover`, `hover` 단계, SDK `hover`** | 추가. `hover_first`는 이어서 클릭하므로 다르다 |
| 확대·축소 | **`apps pinch`** | `pinch` 도구, **`app.pinch`, `pinch` 단계, SDK `pinch`** | 수정. 배율은 0 초과 10 이하. 변화가 없는 1 근처 값은 거부한다. 앱이 실제로 확대됐는지는 별도로 확인 |
| 스크롤·화면 밖 요소 탐색 | `scroll` | `scroll`, `reveal`, `find` | 기존. 백그라운드에서 AX 페이지 이동을 지원하는 대상이 필요하다 |
| 입력·단축키·텍스트 선택 | `type`, `key`, `keypress`, `apps select-text` | `type_text`, `press_keys`, `select_text` | 기존. 호스트 정책과 보호된 입력 제한 적용 |
| 필드 편집·지우기·여러 값 변경 | `apps set-value` | `set_value`, `set_fields` | 수정. CLI에서 지수·16진수·안전 범위 밖 요소 번호를 거부한다 |
| 메뉴·보조 동작 | **`apps menu`**, `apps perform-action` | `invoke_menu`, `perform_secondary_action`, `app.menu` | 추가. 메뉴 제목은 앱 언어에 맞춰 단계별로 지정 |
| 여러 문서 구분 | 새 명령 4개 모두 `--window-id` | `window_id`, `apple.app(...,{window})`, SDK 세션 | 수정. SDK에서 지정한 문서와 관찰·입력·후속 확인을 일치시킨다 |
| 창 위치·크기·원복 | `windows list`로 확인 | `set_window_frame`, `apple.arrange`, `apple.cleanUp`, **`app.windowState`** | 추가. 사용자가 자리를 비운 동안에만 최소화·최대화·복원. 최대화는 전체 화면 전환이 아니다 |
| 저장·열기 패널과 대화상자 | `apps state`로 다시 확인 | `followed_window`, `new_windows`, `wait_for` | 기존. 별도 창은 해당 창으로 다시 바인딩한다 |
| 클립보드 | 별도 CLI 명령 없음 | full의 `clipboard_read/write/clear`, `clipboard_write` 단계 | 제한. 시스템 공용 자원이다. 사용자의 내용을 임의로 바꾸지 않는다 |
| 메뉴 막대·Dock·시스템 패널 | 앱 메뉴와 동일하지 않음 | 시스템 UI 대상, `apple.dock()`, `apple.menubar()`, **`notificationcenter`** | 추가. 열린 알림센터에서 한 건씩 구분하고 관찰된 닫기 동작만 허용한다. 전체 지우기나 좌표 클릭은 지원하지 않는다 |
| 다중 디스플레이·Spaces | `screen`, `windows list`, `space` 하위 명령 | `list_displays`, `apple.spaces()`, `virtual_space` | 수정. 한 프로세스 안의 전환 요청은 순서대로 확인한다. 디스플레이·창·Space가 바뀌면 원래 요청을 다른 대상으로 보내지 않는다 |
| 일괄·병렬·양손 작업 | SDK 또는 MCP 사용 | `run_script`, `run_steps`, `run_parallel`, `run_hands`, `manage_workers`, `run_worker` | 추가. macOS 포인터 단계의 호버·핀치도 창과 토큰 검사 적용 |
| 스크립트·터미널 | `skills`로 사용법 조회 | `apple.terminal()`, `apple.osascript`, `run_applescript` | 기존. 허용된 작업만 수행하고 화면 점유 제한을 우회하지 않는다 |
| 녹화·오디오·가상 작업 창 | 전용 MCP 경로 이용 | `record_window`, `surface` | 제한. 창 녹화·오디오 캡처를 실기기로 재검증하지 않았다 |
| 질문·중지·복구 | `stop`, `stop-status`, `resume` | `ask_user`, `apple.cleanUp`, 스크립트 `refused` | 수정. 읽기 전용·새 관찰 필요 사유를 스크립트 밖까지 전달한다 |
| 성능 진단 | `doctor`, `daemon` 상태 | `get_tool_usage` | 기존. 핸들러 통계와 사용자가 기다린 전체 시간은 다르다 |
| 잠금·보안 승인·민감한 결정 | 사람이 직접 처리 | 승인 요청 또는 중단 | 제한. 비밀번호 입력, 잠금 해제, 권한 승인을 자동화해 우회하지 않는다 |

## 예시와 주의점

```sh
# 먼저 창 번호와 현재 앱 언어의 제목을 확인한다. 91과 92는 예시다.
opencua windows list
opencua --json apps find TextEdit --window-id 91 --role button --label Save
opencua apps wait-for TextEdit --window-id 91 --text Loading --gone --timeout-ms 8000
opencua apps menu Preview --window-id 92 View "Actual Size"
opencua apps pinch Preview --window-id 92 1.5
```

검색 조건은 `--role`, `--label`, `--label-contains`, `--value-contains`, `--text` 중 하나 이상이다. 함께 쓰면 모두 만족해야 한다. `wait-for` 기본값은 5초, 허용 범위는 1~60,000ms다. `unknown`은 읽지 못했다는 뜻이므로 `not-found`로 해석하지 않는다. CLI 핀치의 `--x`, `--y`는 **화면 전체의 논리 좌표**이고, 에이전트의 앱 대상 좌표는 **창 스크린샷 픽셀**이다. 두 좌표를 그대로 섞지 않는다.

`run_script`의 예시다. 사용 중인 창과 실제 레이블을 먼저 확인한다.

```js
const app = apple.app("Preview", { window: "Report.pdf" });
await app.hover({ label: "Zoom In" });
await app.pinch(1.5);
return await app.observe();
```

마지막 관찰에서 확대 수준을 직접 확인한다. 메뉴나 제스처가 전달됐다는 응답만으로 성공을 단정하지 않는다. CLI·스크립트에서 실제 창을 변경하는 예시는 이번 검사에서 사용자 화면에 실행하지 않았다.

## 창과 알림을 다룰 때

`list_windows`에서 확인한 창 번호로 `get_app_state`를 호출하고 그 토큰으로 `run_steps`에
`steps: [{type:"window_state", action:"maximize"}]` 한 단계만 보낸다. 스크립트에서는 창을 지정한
`app.windowState("maximize")`가 같은 동작이다. `minimize`와 `restore`도 같은 형식이다.
최대화는 창을 가장 많이 포함하는 디스플레이에서 메뉴 막대와 Dock을 제외한 영역을 쓴다.
창이 두 화면에 비슷하게 걸치면 거부한다. `restore`는 최소화부터 해제한다. 최대화 전 크기로
돌아가려면 같은 작업에서 같은 창을 다시 관찰한 뒤 `restore`를 한 번 더 실행한다.
창을 수동으로 옮겼거나 복원 기록이 없으면 과거 위치를 추측하지 않는다.
`runSteps.steps[0].detail.verified`가 참인지 확인하고, 실패했다면 같은 요청을 바로 반복하지 않는다.
`set_window_frame`, `apple.arrange`, 정리 중 원위치 복구도 사람이 사용 중이면 멈춘다.
위치만 바뀌고 크기가 바뀌기 전에 멈출 수 있으므로 중단 뒤에는 실제 창 배치를 다시 확인한다.
`apple.spaces().show(windowId)`는 창이 속한 Space를 확인하지 못하면 전환도, 이미 보인다는 응답도 하지 않는다.

알림은 `app:"notificationcenter"`로 조회한다. `notifications.status`가 `open`일 때만
`items`에서 선택한 한 건의 `actions`에 있는 `element_index`와 `action`을 그대로
`perform_secondary_action`에 전달한다. 관찰한 토큰도 필요하다. 목록이 바뀌거나 같은 내용이
여러 건이면 다시 읽는다. `notification_effect:"no_longer_observed"`는 새 목록에서 그 항목만
사라졌다는 뜻이다. 패널이 닫혔거나 일부만 읽혔다면 `unverifiable`이며 성공으로 간주하지 않는다.

호버·핀치 도중 창이 움직이거나 중단되면 전송된 이벤트가 있을 수 있다. 단계의
`failure.delivery`가 `sent` 또는 `unknown`이면 결과부터 다시 읽는다. 사용자가 타이핑하거나
직접 앱을 전환하면 지연된 포커스 복구 요청을 취소한다.

## 검증 근거와 남은 공백

- [CLI 검색·대기](../packages/cli/src/apps-query.test.ts), [메뉴·핀치 및 창 경계](../packages/cli/src/apps-input.test.ts), [화면 캡처 금지](../packages/core/src/platform/macos-app-state.test.ts)
- [에이전트 관찰·입력·복구](../packages/mcp/src/macos-human-agent.protocol.test.ts), [SDK 창·작업 검사](../packages/sdk/src/sdk.test.ts)
- [창 상태](../packages/core/src/platform/macos-window-state.test.ts), [최소화 예외](../packages/core/src/platform/macos-offscreen-observation.test.ts), [알림](../packages/mcp/src/system-ui.protocol.test.ts), [화면 전환](../packages/core/src/platform/macos-spaces.test.ts), [제스처](../packages/core/src/platform/macos-input-gestures.test.ts), [포커스](../packages/core/src/platform/foreground-keeper.test.ts)
- 이 Mac에서 디스플레이와 Space 배치는 읽기만 했다. 실제 창 변경, 알림 삭제, 화면 전환, 앱별 제스처 수용, 권한 상태별 UI와 장시간 타이핑 중 포커스 보존은 가상 테스트로 증명할 수 없다.
