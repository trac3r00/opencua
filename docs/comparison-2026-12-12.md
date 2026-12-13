# OpenCUA와 다섯 가지 컴퓨터 사용 도구 비교 | 2026-12-12

**이 Mac에서 사용자가 다른 일을 계속하는 동안 여러 앱을 다루려면** OpenCUA의 창별 작업 배정, 관찰 토큰, 실행 후 확인을 함께 쓸 수 있다. 백그라운드 제어 자체는 독점 기능이 아니다. **노트북을 닫아도 작업이 계속돼야 한다면** Grok Bot의 클라우드 컴퓨터가 다른 문제를 해결한다. 최신 제품 전체를 같은 환경에서 재측정하지 않았으므로 종합 1위는 정할 수 없다.

[OpenCUA 도구 39개별 속도·회귀 검사 결과](./evidence/full-tool-audit-2026-12-12.md)는 이 프로젝트의 변경 전후를 비교한다. 경쟁 제품을 같은 조건에서 실행한 수치는 아니다.

## 현재 기능: 어디서 실행하고 무엇을 확인하나

아래는 확인일 기준 공개 문서와 이 저장소가 설명하는 기능이다. 지원은 성공률 보장이 아니며, 미확인은 미지원이 아니다. CUA는 TryCua의 **Cua Driver**, Agent-Desktop은 **Vercel Labs** 제품으로 구분했다.

| 제품·근거 | 실행 환경과 사용자 작업 간섭 | 대상 선택·오류 확인 | 병렬 실행·권한 경계 |
|---|---|---|---|
| [OpenCUA 0.5.0 소스](../package.json) · [사용법](../README.md) · [Windows](windows.md) | macOS 앱별 백그라운드 입력, Windows UI Automation·창 메시지. 앱 자체가 포커스를 바꾸거나 메시지를 무시할 수 있다. | 접근성 트리·화면, 순위 검색, 일회용 관찰 토큰, `wait_for`·`verify_state`. 부분 읽기는 전체 화면의 부재 증명이 아니다. | 세션별 작업자, 앱 또는 창 단위 점유, 중지 스위치. 같은 OS 계정 안의 작업 분리이지 VM 격리가 아니다. |
| [Cua Driver 0.73.7](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.73.7) · [플랫폼](https://cua.ai/docs/cua-driver/concepts/platform-support) | macOS·Windows·Linux. macOS 백그라운드 스크롤·드래그와 일부 Windows 앱에 제약이 있다. | [창 트리와 스크린샷](https://github.com/trycua/cua/blob/fb3fb6b9a05ac64c9a3775e226814aab2718a0c9/libs/cua-driver/README.md). 이번 릴리스는 소유 창의 요소 토큰과 연결된 대화상자 ID를 함께 처리한다. | 로컬 드라이버와 별도 가상 환경은 구분해야 한다. 같은 창 동시 조작의 충돌률은 미측정. |
| [agent-desktop 1.4.1](https://github.com/vercel-labs/agent-desktop/releases/tag/v1.4.1) · [플랫폼](https://agent-desktop.dev/) | macOS·Windows·Linux. [참조 기반 접근성 동작](https://github.com/vercel-labs/agent-desktop/blob/e00ed7ab4b53e5dbbe2a01600783b33ca97fbd29/README.md)은 포인터를 옮기지 않는다. 물리 입력 모드는 별도다. | 스냅샷 참조, 오래된 대상 거부, 창 고정 대기. 입력 반영을 읽고 누락된 끝부분을 한 번 재시도한 뒤 `TEXT_DROPPED`로 알린다. | CLI·MCP. 여러 요청이 같은 창을 차지할 때의 배타성은 이 자료로 미확인. |
| [ChatGPT Work / Codex Computer Use](https://learn.chatgpt.com/docs/computer-use) | 데스크톱 앱은 macOS에서 백그라운드 사용 및 선택적 잠금 중 사용을 지원한다. Windows에서는 활성 데스크톱을 사용한다. | 대상 앱의 화면·창·메뉴와 키보드·클립보드 조작. [클라우드 Work](https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex)와 로컬 앱 조작은 다르다. | 앱별 승인 및 허용 목록. 같은 창 병렬 입력의 순서 보장은 미확인. |
| [Claude Cowork / Desktop](https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork) | macOS·Windows. macOS 15+는 기본 백그라운드이며, 필요 시 전체 화면 제어를 요청한다. 잠긴 Mac에서는 클릭·입력이 제한된다. | 커넥터·내장 브라우저·화면 조작 중 선택. [API 도구](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool.md)는 실행 환경을 개발자가 제공한다. | 앱별 승인과 중지 수단. 아래의 전면 API 실행기를 현재 Cowork 동작으로 일반화할 수 없다. |
| [Grok Bot](https://docs.grok.com/grok-bot/computer-and-apps) · [인프라](https://docs.grok.com/grok-bot/security/bot-computers) | 계정별 지속형 Linux 클라우드 컴퓨터. 노트북을 닫아도 실행된다. 로컬 명령 승인은 별도이며 사용자의 Mac GUI 제어와 같지 않다. | 브라우저·데스크톱·터미널, 실시간 미리보기와 사용자 인계. | 봇마다 화면 하나, 화면당 동시 조작 한 작업. 화면은 나뉘지만 같은 계정의 파일·쿠키·로그인은 공유한다. |

버전은 조회일의 npm `latest`([Cua](https://registry.npmjs.org/@trycua/cua-driver/latest), [agent-desktop](https://registry.npmjs.org/agent-desktop/latest))와 릴리스 표기를 대조했다. `latest` 주소는 시간이 지나면 바뀐다. 서비스형 제품은 위 문서 시점 기준이다.

## 과거 같은 과제에서의 성과: 12월 5일 기록 재집계

최초 실행군만 사용했다. OpenCUA의 일부 과제 재시도(`r14c`)는 제외했다. 같은 모델(`claude-sonnet-5-5`), 최대 30턴·240초에서 네 도구 모두 `status=ran`인 **과제와 회차의 교집합**만 남겼다. 세 로컬 도구는 백그라운드, Claude API는 전면 로컬 실행기였다. 같은 시각이나 동일한 입력 방식의 대결이 아니며, ChatGPT·Grok Bot의 대응 실행 기록은 없다.

| 당시 실행기 | 공통 12건 성공 | 네 도구가 모두 성공한 7건의 경과시간 중앙값 |
|---|---:|---:|
| OpenCUA 0.3.0 | 11/12 | 11.32초 |
| Cua Driver 0.73.0 | 8/12 | 25.44초 |
| agent-desktop 1.4.0 | 7/12 | 22.38초 |
| Claude API `computer_toolset_20260801` + 로컬 실행기 | 12/12 | 34.50초 |

최초 실행군의 완료 수(실패 포함)는 OpenCUA 21건, Cua 18건, agent-desktop 18건, Claude API 16건이다. OpenCUA는 중단·건너뜀이 없었다. Cua는 미리 알림, agent-desktop은 Finder 이동에서 방해 감지로 각각 1건이 중단되고 2건을 건너뛰었다. Claude는 사용자 복귀로 2건이 중단됐고, 미리 알림·Safari·계산기 → TextEdit의 3회차 기록이 없다. 공통 표본 밖의 결과를 성공으로 간주하지 않았다.

시간은 첫 모델 요청부터 마지막 응답까지다. 빠른 실패를 속도 이득으로 세지 않았다. 12건은 서로 다른 5개 과제의 반복이며, 시간 표본 7건은 계산기 3회·메모 2회·Safari 2회뿐이다. 반복이 많은 과제가 더 큰 비중을 차지하고 어려운 과제는 시간 표본에서 빠진다. 이 작은 표본은 통계적으로 신뢰할 만한 제품 순위를 정하기에 부족하다.

<details>
<summary>집계 검산용 12건: 초 단위, ×는 과제 확인 실패</summary>

원본은 로컬 벤치마크 `results/raw/main`과 `results/raw/onscreen`의 `task`, `rep`, `success`, `wall_s`다. 개인 화면·대화가 담긴 원본은 포함하지 않았다.

| 과제·회차 | OpenCUA | Cua | agent-desktop | Claude API |
|---|---:|---:|---:|---:|
| 계산기 1 | 11.32 | 16.09 | 21.44 | 28.36 |
| 계산기 2 | 12.45 | 18.63 | 24.07 | 94.47 |
| 계산기 3 | 10.48 | 15.99 | 22.38 | 93.29 |
| 메모 1 | 32.41 | 30.50 | 44.87 | 34.50 |
| 메모 2 | 37.65 | 35.00 | 46.13 | 45.07 |
| 메모 3 | 33.12 | 32.21 | ×49.71 | 47.71 |
| Safari 읽기 1 | 8.87 | 25.44 | 14.10 | 31.41 |
| Safari 읽기 2 | 7.94 | 27.72 | 12.27 | 29.39 |
| 계산기 → TextEdit 1 | ×110.02 | ×53.23 | ×89.48 | 83.61 |
| 계산기 → TextEdit 2 | 84.03 | ×39.39 | ×80.42 | 84.56 |
| TextEdit 저장 2 | 83.07 | ×30.77 | ×22.22 | 48.72 |
| TextEdit 저장 3 | 69.12 | ×30.96 | ×75.35 | 47.91 |

</details>

## 이번 코드에서 바뀐 속도와 안정성

**5,000개 파일 버튼의 부분 문자열 검색과 전체 정렬: 24.493 → 1.912ms, 12.81배.** 모델 응답, 앱 트리 수집, 화면 캡처, IPC, 실제 입력은 제외한 OpenCUA 내부 전후 비교다. 경쟁 제품보다 12.81배 빠르다는 뜻이 아니다.

검색할 때 정규화한 라벨 길이를 동점 비교에 재사용한다. 일반 ASCII 라벨은 치환할 내용이 없을 때 치환을 생략한다. `wait_for`와 Windows의 존재·부재 확인은 첫 일치에서 끝낸다. [검색 구현](../packages/core/src/accessibility/element-query.ts)과 [웹 하위 탐색](../packages/core/src/accessibility/element-ranking.ts)은 화면 간 캐시를 공유하지 않는다. 한 그룹에 중복 자식 참조 100만 개와 순환이 있는 [경계 테스트](../packages/core/src/accessibility/element-query.test.ts)에서 수정 전 스택 오류가 났고, 수정 후 네이티브 버튼이 먼저 반환됐다. 이는 일상적인 화면 크기가 아닌 예외 처리 검사다.

재현: Apple M1 Pro, darwin-arm64, Node 26.13.0. 기존 의존성이 있는 독립 복제본에서 `pnpm --filter @opencua/core build:ts` 후 [같은 스크립트](../scripts/bench-element-query.mjs)를 `node scripts/bench-element-query.mjs`로 각 버전에서 7번 실행한다. 수정 전에도 같은 스크립트를 사용한다. `report` 검색을 프로세스당 3번 예열 후 9번 측정한다. 중앙값 7개의 중앙값과 중앙절대편차(MAD)를 비교했다. 순서 체크섬은 양쪽 모두 `2279552796`이며, 별도로 [독립 기준 구현](../packages/core/src/accessibility/element-query.reference.test.ts)과 400가지 입력(시드 99)의 전체 결과를 대조했다.

| 버전 | 각 프로세스의 중앙값(ms) | 중앙값 ± MAD(ms) |
|---|---|---:|
| 수정 전 | 24.2422, 24.0284, 24.4571, 24.4970, 27.0700, 26.9670, 24.4930 | 24.4930 ± 0.2508 |
| 수정 후 | 1.8723, 1.9685, 1.9343, 1.9042, 1.9120, 2.0422, 1.8582 | 1.9120 ± 0.0397 |

## 아직 앞서지 못한 부분과 다음 판정 기준

1. **정확도부터:** 계산기 → TextEdit에서 한 번 실패했다. 새 버전에서 계산 결과·대상 문서·저장 내용을 별도로 확인하고, 대화상자 전환·부분 입력·창 교체 시 다른 창에 재입력하지 않는지 검사한다. 실패 원인은 이 과거 표만으로 단정하지 않는다.
2. **전체 지연:** 과거 메모 3회 모두 Cua가, TextEdit 저장 2회 모두 Claude API가 더 빨랐다. 전용 시험 환경에서 같은 앱 상태로 각 과제를 제품별 30회 이상 교차 실행한다. 시작·화면 읽기·모델·입력·재확인 시간을 나누고 성공률, 중앙값, p95, 중단·건너뜀을 모두 낸다. 일부 트리 반환은 완전한 읽기와 따로 센다.
3. **무간섭·복구:** 전용 시험 데스크톱에서 두 창 동시 작업, 사용자 타이핑, 창 닫힘, 권한 거부, 취소 후 재시작을 재현한다. 잘못된 창 입력·포커스 이동·실제 포인터 이동·중복 입력이 한 번이라도 발생하면 무간섭 판정을 내리지 않는다.
4. **실행 환경:** 지원 OS와 클라우드 지속 실행은 속도로 상쇄할 수 없다. 동일 데스크톱을 지원하지 않는 제품끼리는 공통 웹 과제와 로컬 전용 과제를 분리한다. 제품 내장 모델이 다르면 도구 단독 성능이 아니라 제품 전체 결과로 표기한다. 동등한 근거가 없는 항목은 미판정으로 남긴다.
