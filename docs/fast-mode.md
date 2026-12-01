# Writer에서 Fast 적용 여부 확인하기

Writer에서 Fast를 켜면 모델에 우선 처리 등급을 요청한다. **이번 요청에 실제로 Fast가 적용됐는지는 완료된 Responses 응답의 `service_tier`에서 확인한다.** 모델 목록의 지원 표시, HTTP 200, 첫 토큰까지 걸린 시간은 각각 다른 정보를 준다. [OpenAI의 Fast 사용 안내](https://developers.openai.com/api/docs/guides/fast-mode) · [Codex의 서비스 등급 설정](https://learn.chatgpt.com/docs/config-file/config-reference)

## 내 연결에서 확인하는 방법

```sh
writer fast list
writer fast check -m gpt-6.2-sol --json
writer exec --fast -m gpt-6.2-sol --json '이 문장을 다듬어 줘. 오늘 오전 아침에 문서를 읽었다.'
```

1. `fast list`는 모델 카탈로그만 조회한다. 프록시가 등급을 직접 광고하면 이를 우선한다. `openai-oauth@2.0.0`은 모델 ID만 제공하므로 알려진 ID에는 Codex 참고 목록을 사용한다. 두 경로 모두 정보가 없으면 `supported: null`로 표시한다.
2. `fast check`는 원고·대화·도구를 보내지 않고, 선택한 모델에 `OK`라고 답하는 짧은 실제 요청 한 건을 보낸다. 모델 사용량이 발생할 수 있다. 명시적으로 미지원인 모델은 호출을 생략한다. 진단은 Standard로 재시도하지 않는다.
3. `result: "applied"`는 완료 응답이 `priority` 또는 `fast`였다는 뜻이다. `standard`는 `default` 처리, `unreported`는 등급 미보고, `rejected`는 Fast 요청 거절이다. `other_tier`는 그 밖의 등급을 그대로 돌려준다. 종료 코드는 Fast 확인 시 0, 미지원·거절·미확인·다른 등급이면 2, 인증·연결·명령 오류면 1이다.
4. 대화형에서는 `/fast on`으로 켜고 `/fast off`로 끈다. `/fast status`는 저장된 설정과 직전 작업의 보고 등급을 조회하고, `/fast check`는 새 합성 요청으로 검사한다. 실제 집필 결과의 `--json`과 `--jsonl`에도 턴 시작 시 요청한 등급과 마지막 생성 응답이 보고한 등급이 `service_tier.requested`, `service_tier.effective`로 기록된다. 등급을 생략한 응답은 `null`이다.

일반 집필에서는 명시적인 Fast 거절이 출력 전에 도착하면 Standard로 한 번 재시도한다. 서버가 이미 Standard로 답했다면 그 답을 사용한다. 이 동작은 원고를 완성하기 위한 것이며, 진단 명령에서는 매 요청의 처리 결과를 그대로 보여 준다.

## 2026년 12월 2일 OAuth 경로 실측

대상은 Codex CLI 0.172.0, npm 배포판 `openai-oauth@2.0.0`, `@openai-oauth/core@2.0.0`, 로컬 프록시의 `/v1/responses`였다. 일반 원고 대신 한 단어만 답하는 합성 요청을 사용했다.

| 확인 지점 | 관측 결과 |
| --- | --- |
| 모델 지원 정보 | 로컬 기본 OAuth 로그인의 상류 모델 카탈로그는 GPT-6.2 Sol, GPT-6.2 Astra, GPT-6 Sol, GPT-5.6 Sol에서 Fast의 ID로 `priority`를 광고했다. 로컬 프록시의 `/v1/models` 응답에는 이 등급 정보가 없었다. |
| 공식 CLI 요청 형식 | Codex의 `service_tier="fast"` 설정을 로컬 모의 서버로 확인했다. Codex가 보낸 JSON 값은 `"service_tier":"priority"`였다. |
| 프록시 전송 경계 | 배포판 핸들러와 core를 통해 GPT-6.2 Sol을 호출했다. 공식 상류로 나간 요청은 `priority`, 상류의 완료 응답은 `default`, 핸들러가 돌려준 응답도 `default`였다. 모의 상류가 `priority`를 반환한 대조 실험에서는 그 값도 그대로 전달됐다. |
| 실제 모델 4개 | 위 네 모델 각각에 `priority`로 요청했다. 모두 HTTP 200이었고 완료 응답의 등급은 `default`였다. |
| 대조 요청 | GPT-6.2 Sol에 `default`를 보내면 `default`가 돌아왔다. 같은 OAuth 경로에 문자열 `fast`를 보내면 HTTP 400과 `Unsupported service_tier: fast`가 돌아왔다. |

이 연결에서는 **Fast 요청 전달은 확인했고, 실제 Fast 처리는 확인되지 않았다.** 상류 응답에는 Standard가 적용된 이유가 없었다. 다른 계정·모델 또는 이후 시점의 결과는 `writer fast check`로 다시 확인할 수 있다.

공식 Codex는 ChatGPT 로그인에서 모델별 Fast를 제공한다. 공개 OpenAI API의 Fast 예제는 API 키와 API 과금 경로를 사용한다. Writer의 기본 경로는 로컬 OAuth 프록시이며, 이 경로에는 Codex에서 확인한 `priority` 표기를 쓴다. 다른 로컬 프록시가 모델 카탈로그에서 `fast`를 서비스 ID로만 명시하면 그 ID를 사용한다. [Codex의 모델별 Fast 지원](https://learn.chatgpt.com/docs/agent-configuration/speed#fast-mode) · [OpenAI API의 Fast 모드](https://developers.openai.com/api/docs/guides/fast-mode) · [검증한 프록시 배포판](https://www.npmjs.com/package/openai-oauth/v/2.0.0)
