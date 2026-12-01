# Writing Agent

한국어와 다국어 원고를 위한 독립 터미널 에이전트입니다. Node.js에서 대화, 도구 호출, 세션 저장, 문맥 압축을 처리합니다. 모델 요청은 `npx openai-oauth`가 제공하는 로컬 Responses API로 보냅니다. Codex CLI 설치나 별도 OpenAI API 키는 필요하지 않습니다.

## 실행

Node.js 22.13 이상과 npm이 필요합니다. 이 폴더에서 실행합니다.

```sh
npm ci
npm start
```

다른 원고 폴더에서도 `writer` 명령을 쓰려면 이 프로젝트에서 한 번 `npm link`를 실행합니다. 설치 연결 없이도 `npm start -- -C /원고/폴더`로 사용할 수 있습니다.

```sh
writer login                            # OAuth 로그인이 처음 필요한 경우
writer models                           # 내 계정에서 볼 수 있는 텍스트 모델
writer -C ~/manuscripts --effort high
writer resume last -C ~/manuscripts
writer exec --mode edit '해요체로 두고 중복만 덜어 줘. “저는 저 개인적으로 봄을 좋아해요.”'
cat brief.txt | writer exec --mode outline --json -
```

기본 주소는 `http://127.0.0.1:10531/v1`입니다. 실행 중인 프록시를 재사용하고, 기본 포트의 연결이 거절되면 `npx --yes openai-oauth@2.0.0 --detach --host 127.0.0.1`로 자동 시작합니다. 이 프록시는 세션 종료 후에도 다른 세션에서 재사용할 수 있습니다. `writer proxy stop`으로 종료합니다. 기존 프록시만 쓰려면 `--no-start`, 다른 로컬 포트라면 `--base-url http://127.0.0.1:포트/v1`을 지정합니다. 자격 증명 관리는 프록시의 로그인 기능이 담당합니다. [openai-oauth 패키지](https://www.npmjs.com/package/openai-oauth)

## Codex의 글쓰기 기본값에서 바꾼 점

이 프로젝트를 만들 때 설치된 Codex CLI 0.172.0의 `codex debug models --bundled` 출력과 공식 CLI 문서를 확인했습니다. 아래는 기본 지침을 원고에 적용할 때 생기는 편집상의 문제입니다. 두 모델의 산문 품질을 비교 평가한 결과는 아닙니다.

| 관찰한 기본 동작 | 원고에서 생기는 문제 | Writing Agent의 처리 |
| --- | --- | --- |
| 동료에게 설명하는 문체, 간결한 결과 보고, 반복과 특정 문장부호 회피를 권장 | 소설의 의도적 반복이나 인터뷰 화자의 말버릇까지 고칠 수 있음 | 독자·장르·화자와 저자의 예문을 우선. 가벼운 교정은 지정한 범위만 수정 |
| 대화의 결과를 사용자에게 설명하도록 지시 | 교정본만 필요한데 앞뒤 설명이 붙어 원고로 바로 쓰기 어려움 | 결과물과 편집 의견을 구분. `exec`는 마지막 답변을 표준출력으로 전달 |
| 수동·자동 압축은 긴 대화를 요약해 문맥을 확보 | 요약만으로는 승인한 문장, 인용, 기각한 표현을 정확히 복원하기 어려움 | 편집 결정·원고 위치·턴 번호를 요약하고 원문을 별도 보존. 모델도 `read_turn`으로 재조회 |
| 터미널 작업, 파일 변경, 세션 재개, 모델 선택을 하나의 인터페이스에서 제공 | 긴 집필 작업에도 필요한 기능 | 대화형 명령, 스트리밍, 승인 후 수정, diff, 재개·분기를 독립 구현 |

Codex의 동작과 설정은 공식 문서에서 확인할 수 있습니다. [CLI 기능](https://learn.chatgpt.com/docs/codex/cli) · [슬래시 명령](https://learn.chatgpt.com/docs/developer-commands?surface=cli) · [설정 레퍼런스](https://learn.chatgpt.com/docs/config-file/config-reference)

## 한 편의 원고를 편집하는 예

```text
writer › /mode edit
writer › essay.md의 둘째 단락에서 시간 순서만 정리해 줘. 첫 문장은 그대로 둬.
         … 변경할 줄을 확인한 뒤 y 입력 …
writer › /diff
writer › /fork
writer › 마지막 두 문장을 합친 대안을 대화에만 보여 줘.
writer › /compact
writer › 첫 번째 요청에서 유지하기로 한 표현을 원문 그대로 가져와 줘.
```

프로젝트 루트의 `STYLE.md`에 독자층, 종결어미, 표기 규칙, 고정할 인용문과 좋은 예문을 적으면 다음 실행부터 기본 지침에 들어갑니다. 기존 `AGENTS.md`도 읽습니다. `/fork`는 대화 기록을 복사합니다. 양쪽 세션에서 같은 작업 폴더를 열므로 파일에 적용한 수정은 공유합니다.

| 작업 | 대화형 명령 또는 옵션 |
| --- | --- |
| 모델 선택 | `/model`로 목록 확인, `/model ID` 또는 시작할 때 `-m ID` |
| 추론 강도 | `/effort low`, `--effort high` 등. 실제 허용 값은 모델에 따라 다르며 미지원 값은 요청 오류로 표시 |
| 글쓰기 방식 | `/mode auto\|outline\|draft\|edit\|critique` |
| 수동·자동 압축 | `/compress`와 `/compact`는 동일. `/auto off`, `/auto on`, `/auto 18000`, `--compact-at 18000` |
| 원문 회수 | `/history`, `/show 3`. 승인된 문장의 정확한 표현을 모델이 찾아야 할 때는 원래 턴 조회 도구 사용 |
| 세션 | `/new`, `/sessions`, `/resume ID`, `/fork`. 명령줄에서도 `writer sessions`, `writer fork ID`, `writer exec --resume ID …` |
| 실행 상태 | `/status`로 모델, effort, 압축 기준, 최근 모델 사용량 확인. 생성 중 Ctrl+C로 중지 |
| 긴 입력 | `/paste` 입력 후 여러 줄을 붙이고 새 줄에 `/end`. 비대화형에서는 `writer exec -`로 표준입력 읽기 |
| 원고 편집 | 텍스트 파일 열기·생성·부분 수정. 기본값은 diff 확인 후 승인. `/permissions read-only` 또는 `--permission auto-edit` |
| 자료 조사 | `--search` 또는 `/search on`으로 모델에 호스팅 웹 검색 도구 제공. 호출 여부는 모델과 공급자 지원에 따름 |
| 외부 프로그램 | `--commands`로 대화형 세션에서 활성화. 모델이 제안한 프로그램과 인자를 매번 확인한 후 작업 폴더에서 실행 |
| MCP | `--mcp-config FILE`로 지정한 stdio 서버의 도구 연결. `/mcp`로 목록 확인 |

### 압축과 저장

기본 자동 압축 기준은 약 24,000토큰입니다. 모델 호출 전에 요청 크기 추정치와 마지막 응답의 실제 사용량을 확인합니다. 필요하면 과거 문맥을 같은 모델로 요약하고 최근 대화를 이어 붙입니다. 긴 도구 작업 중에도 현재 요청은 그대로 전달합니다. 압축 요청이 실패하면 기존 요약과 원문을 유지합니다. 요약은 모델 호출을 사용하며 토큰 추정값은 모델의 정확한 토크나이저와 다를 수 있습니다.

원본 대화·도구 결과·적용한 diff는 `~/.writing-agent/sessions.sqlite`에 작업 폴더별로 보관합니다. `WRITER_HOME`으로 저장 폴더를 지정할 수 있습니다. 프록시가 꺼져 있어도 세션을 열어 `/history`와 `/show`로 원고를 읽을 수 있습니다. 생성 중 Ctrl+C 또는 연결 종료로 중단된 턴에는 그때까지 받은 문장이 남습니다. 모델 목록 조회, 생성, 압축 시 프록시에 연결합니다. 원고 파일은 사용자가 지정한 작업 폴더에 저장합니다.

### 권한과 확장

내장 파일 도구는 작업 폴더의 UTF-8 텍스트(파일당 최대 4 MiB)를 대상으로 합니다. 기본 `ask`에서는 쓰기 전에 변경 내용을 표시합니다. 두 Writer 세션이 같은 원문을 동시에 수정하면 먼저 저장한 변경을 보존하고, 다른 세션에는 원고를 다시 읽도록 알립니다. 비대화형 실행에서 파일 수정을 맡기려면 `--permission auto-edit`를 명시합니다. `read-only`는 모델의 파일 쓰기와 외부 명령·MCP 도구 호출을 차단합니다.

외부 프로그램과 지정한 MCP 서버는 로컬 사용자 권한으로 실행됩니다. Codex의 OS 샌드박스와 플러그인·클라우드 환경은 이 CLI의 제공 범위 밖입니다. MCP 서버 자체는 설정을 전달하는 시점에 시작되며, 각 도구 호출은 기본적으로 개별 승인을 받습니다. 비대화형에서 신뢰하는 MCP 도구를 실행하려면 `--allow-mcp`를 명시합니다. 설정 형식은 다음과 같습니다.

```json
{
  "mcpServers": {
    "editorial": {
      "command": "node",
      "args": ["/absolute/path/to/editorial-mcp-server.js"]
    }
  }
}
```

## 검증

`npm test`는 실제 계정 없이 실행합니다. 스트리밍 이벤트 재조립, 수동·자동 압축, 원문 회수, 세션 재개·분기와 동시 접근, 파일 수정 승인과 충돌, stdio MCP, 외부 명령 승인을 검증합니다.
