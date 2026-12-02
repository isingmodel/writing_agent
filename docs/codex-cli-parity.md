# Codex CLI 기능을 Writer에 적용한 범위

Codex CLI 0.172.0의 명령줄 도움말과 OpenAI의 CLI 문서를 기준으로, 원고를 조사하고 쓰고 검토하는 로컬 워크플로를 대조했습니다. Writer는 독립 CLI이며 터미널의 자체 한국어 레이아웃과 `openai-oauth` 연동을 사용합니다.

- [Codex CLI 명령과 키보드 단축키](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
- [Codex 비대화형 실행](https://learn.chatgpt.com/docs/non-interactive-mode)

| Codex 흐름 | Writer에서 지원하는 동작 |
| --- | --- |
| 슬래시 선택창, 모델과 추론 강도, 권한, 컨텍스트 정보 | `/`로 선택창, Tab으로 명령 입력, `/model`과 `/effort`로 단계별 선택, `/permissions`로 파일 권한, `/status`와 `/statusline`으로 문맥 확인. `/tui`로 스크롤백 또는 전체 화면을 선택합니다. PageUp과 `/transcript`로 화면 밖 대화를 다시 읽습니다. 저장·복원과 200,000 입력 토큰 자동 압축을 지원합니다. |
| 파일 멘션, 편집기, 입력 기록 | `@`와 `/mention`으로 작업 폴더 검색, Ctrl+G로 편집기, Ctrl+R로 입력 기록 검색, ↑↓로 최근 입력 복원. 실제 파일 경로는 기존 `/open`에서도 선택할 수 있습니다. |
| 진행 중 지시, 다음 입력 예약 및 취소 | Enter로 다음 모델 판단에 보충 지시를 반영합니다. Tab으로 다음 요청과 슬래시 명령을 예약합니다. Ctrl+C는 현재 작업을 중지합니다. |
| 대화 탐색과 분기 | `writer resume`, `writer fork`, `/resume`에서 이름으로 검색하고 Ctrl+T로 미리 봅니다. `/rename`, `/archive`, `/new`, `/clear`와 Esc 두 번을 사용한 이전 요청 편집·분기를 지원합니다. `/side`에서 보조 대화를 열고 원래 대화로 돌아올 수 있습니다. 목록의 범위는 현재 작업 폴더입니다. |
| 계획·검토·장기 작업 | `/plan`은 읽기 전용 계획을 작성하고 `/review`는 원고를 편집 관점에서 검토합니다. `/goal`은 세션에 목표와 상태를 저장하며, 진행 근거를 확인해 호출당 최대 네 턴까지 이어갑니다. |
| 답변 전달과 프로젝트 지침 | Ctrl+O로 최종 답변을 복사하고 `/copy`에서 답변이나 코드 블록을 고릅니다. `/export`는 대화를 Markdown으로 저장합니다. `/presets`는 반복해서 쓰는 요청을 저장합니다. `/recap`은 의사결정을 요약하고 `/init`은 작업 폴더의 `STYLE.md` 초안을 작성합니다. |
| 비대화형 작업 | `writer exec resume --last`, `-o`, `--jsonl`로 자동화합니다. `--json`은 단일 결과를 반환하는 기존 Writer 형식입니다. |
| 변경 확인·도구 | `/diff`에서 Writer가 적용한 원고 변경을 확인합니다. Git이 없는 폴더와 Word 문서에도 같은 방식이 적용됩니다. `/mcp`와 웹 검색으로 연결 도구를 확인하고 사용할 수 있습니다. |

Codex의 클라우드 실행, 네이티브 앱·IDE 브리지, 계정별 서비스 등급, OS 샌드박스와 Git 작업 트리 오케스트레이션은 Codex 실행 환경에 의존합니다. Writer의 작업 범위는 로컬 작성·편집과 사용자 지정 MCP입니다. `/permissions`는 Writer 파일 도구의 승인 모드입니다.
