# macOS 작업 경로 점검과 보완

목표는 같은 Mac에서 사람이 앱을 확인·조작하고 에이전트가 반복 작업을 수행할 때, 관찰이 불충분하거나 다른 창으로 바뀌면 추측해 입력하지 않는 것이다. 전체 앱 목록 대신 작업과 완료 조건을 기준으로 비교한다.

1. `packages/cli/src/read-commands.ts`: `apps state`는 트리를 출력하고 `wait`는 시간만 기다린다. 앱·창과 요소 조건으로 조회 및 대기하고, 미검출·시간 초과·불완전한 읽기를 구별한다. 실제로 완결된 읽기에서만 사라짐을 인정한다.
2. `packages/cli/src/cli.ts`와 `stop-gate.ts`: 앱 메뉴와 핀치를 대상 프로세스에만 전달한다. 잘못된 요소 번호, 중지 상태, 모호한 대상에서 입력이 없어야 한다.
3. `packages/mcp/src/guarded-session.ts`: 누락된 요소를 곧장 부재로 판정하던 검증과 대기를 교정한다. 불완전한 관찰은 성공이 아니며 뒤따르는 입력을 막는다. 완전한 읽기와 발견된 요소는 계속 사용할 수 있어야 한다.
4. `tool-schemas.ts`, `step-actions.ts`, `mutation-actions.ts`, `script-worker.ts`: 단독 pinch와 클릭 전 이동만 있던 경로를 기존 단계 실행기에 연결한다. hover는 클릭을 보내지 않는다. 좌표·ID·검색 조건의 충돌, 부분 좌표, 읽기 전용 요청은 입력 전에 거부한다. 도구 수와 스키마 예산을 늘리지 않는다.
5. `packages/sdk/src/session.ts`: 대상 확인과 중지를 거치는 직접 호출·일괄 실행에서 같은 동작을 제공한다. 부재 판정에 실패하는 사례를 함께 검증한다.
6. 테스트는 가상 앱 경계에서 먼저 실패를 재현한다. 복제본에서 `pnpm --filter @opencua/core build:ts`, `scripts/bun-test.sh`로 관련 파일, `pnpm lint`, `pnpm typecheck`, `pnpm check` 순으로 확인한다. 사용자의 앱은 활성화하거나 조작하지 않는다. 공개 문서에서 확인한 동작과 미검증 범위를 구분한다.
