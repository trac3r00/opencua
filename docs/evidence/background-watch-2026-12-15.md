# 백그라운드 조작과 창 감시 검증

개발용 macOS 헬퍼와 MCP 서버를 사용했다. 설치본 업데이트나 다른 제품과의 비교 실험은 아니다. 창 제목과 동작 결과만 기록했고, 캡처한 이미지를 저장하거나 외부 모델에 보내지 않았다.

## 실제 창

* Finder: 설치본의 `get_app_state`는 접근성 트리에 없는 창 33213을 선택해 `WINDOW_NOT_ACCESSIBLE`을 반환했다. 개발본은 `windowless`로 응답했다. 기본 관찰 예산에서 바탕화면 항목 6개를 확인했다. `open_app`에 `name: "Finder"`와 Desktop 폴더의 절대 경로를 주고 관찰된 사이드바 항목을 눌렀다. 결과는 `windowTitle: "Documents"`, `effect: "observed_change"`였고 `File > Close Window`로 창을 닫았다. 바탕화면 아이콘 자체를 누른 결과는 아니다.
* 시스템 설정: 실행 중이 아님을 확인하고 백그라운드에서 열었다. `Button` 역할의 `Appearance`를 눌러 같은 창 제목을 다시 확인했다. 이어서 `app.watch`와 `click`을 같은 스크립트에서 실행해 `Displays`가 될 때 멈췄다. 설정값은 바꾸지 않았다. 시작과 종료 시 전면 앱 식별자는 같았다. 연속 포커스 추적 결과는 아니다.
* 마지막 실행에서 `stopped_by: "until"`, `first_frame_index: 0`, `frame_index: 1`, `window_title: {from:"Appearance", to:"Displays"}`와 JPEG 2장이 왔다. 이벤트의 `at_ms`는 1360, 요소 추가 38, 제거 79, 변경 1이었다. 앞선 빌드에서는 같은 전환에 3884 ms가 걸렸다. 감시 관찰에 `settleMs: 0`을 적용했지만 둘 다 단일 실행이라 속도 개선율로 일반화하지 않는다.
* `LiveStream`의 읽기 콜백에 같은 설정 창의 실제 MCP 관찰을 연결했다. `forwardLiveVideo`로 로컬 수신기에 JPEG 3장을 보내 순서와 바이트를 대조했다. `framesSent: 3`, `framesWithoutImage: 0`, `endReason: "frames"`. SDK의 직접 호스트 경로는 가짜 컴퓨터로 별도 검증했다. 클라우드 추론이나 모델의 행동 결정은 측정하지 않았다.

## 표시 소멸

검증마다 임시 소켓 디렉터리를 분리했다. `pid <대상 앱 PID> state`로 해당 표시의 네이티브 창 상태를 읽었다. 세 경우 모두 클릭 후 `visible: true`, `frame: [3951,454,740,625]`, `label: "OmO"`에서 `visible: false`, `frame: null`, `label: null`로 바뀌었다.

| 조건 | 관찰 결과 |
| --- | --- |
| `OPENCUA_MARK_HOLD_MS=4000`으로 유휴 상태 유지 | 관찰 시작 후 4706 ms에 소멸 확인. 기본값 10초는 가상 시계 테스트로 검사 |
| `apple.cleanUp({keep:["System Settings"]})` | 약 24 ms 후 소멸 확인 |
| 창을 남기고 클라이언트 연결 종료 | 약 47 ms 후 소멸 확인. 다른 세션에서 같은 창 121647의 제목 `Appearance`를 읽어 앱 종료와 구분 |

연결 종료 수정 전에는 앱이 닫혀도 `label`이 남았다. 수정 후에는 프로세스가 끝나기 전에 각 커서의 전송 큐가 비기를 최대 1초 기다린다. 종료 명령을 보낸 뒤 `POST_ACTION_ERROR`가 반환된 경우에도 명령을 반복하지 않고 앱 프로세스가 사라진 것을 확인했다.
