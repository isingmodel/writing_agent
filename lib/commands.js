// Each public command has one entry shared by the picker, help and dispatcher.
// Older spellings are accepted when entered in full.
const sections = {
  '설정': [
    ['/model', '모델과 추론 강도 선택', '[ID]'],
    ['/fast', 'Fast 서비스 등급 전환 또는 실제 적용 확인', '[on|off|status|check]'],
    ['/effort', '추론 강도 선택', '[LEVEL]'],
    ['/permissions', '파일 수정 권한 선택', '[ask|auto-edit|read-only]'],
    ['/auto-edit', '현재 폴더의 파일 수정 자동 허용'],
    ['/mode', '글쓰기 방식 선택', '[auto|draft|edit|critique|outline]'],
    ['/auto', '자동 문맥 압축 설정', '[on|off|default|토큰수]'],
    ['/presets', '반복 요청 저장 및 실행', '[save NAME 요청|run NAME|remove NAME]'],
    ['/search', '웹 검색 설정', '[on|off]'],
  ],
  '작업': [
    ['/status', '현재 설정과 문맥 사용량'],
    ['/tui', '다음 실행의 터미널 표시 방식', '[inline|fullscreen]'],
    ['/statusline', '입력줄 위 상태 표시 켜기 또는 끄기', '[on|off]'],
    ['/pwd', '현재 작업 폴더 확인', '', ['/cwd']],
    ['/open', '파일 선택 후 이어서 작업', '파일경로 [요청]'],
    ['/mention', '작업 폴더에서 파일 검색 및 선택', '[파일경로]'],
    ['/plan', '읽기 전용으로 작업 계획 작성', '[on|off|요청]'],
    ['/goal', '지속할 작업 목표 조회 또는 실행', '[목표|status|pause|resume|clear]'],
    ['/recap', '대화의 결정 사항과 다음 작업 정리'],
    ['/review', '원고를 읽고 편집 관점에서 검토', '[파일경로 또는 검토 기준]'],
    ['/copy', '답변 또는 코드 블록 복사', '[턴번호]'],
    ['/export', '대화를 Markdown으로 내보내기', '파일경로'],
    ['/init', '작업 폴더 글쓰기 지침 초안 작성'],
    ['/compact', '지금 대화 문맥 압축', '', ['/compress']],
    ['/diff', '이 세션의 파일 변경 보기'],
    ['/transcript', '스크롤 가능한 대화 보기'],
    ['/history', '이 세션의 작업 목록'],
    ['/show', '요청·답변·작업 내역 보기', '턴번호'],
    ['/paste', '여러 줄 입력 후 /end로 전송'],
    ['/mcp', '연결된 MCP 도구 보기'],
  ],
  '세션': [
    ['/sessions', '작업 폴더의 세션 목록'],
    ['/resume', '기존 세션 이어쓰기', '[ID|last]'],
    ['/fork', '현재 대화를 복사해 이어쓰기'],
    ['/side', '보조 대화에서 조사하거나 원래 대화로 복귀', '[요청]', ['/btw']],
    ['/new', '새 세션 시작', '[이름]'],
    ['/rename', '현재 세션 이름 변경', '[이름]'],
    ['/archive', '현재 세션을 보관하고 새 세션 시작'],
    ['/clear', '화면을 지우고 새 세션 시작'],
  ],
  '도움말과 종료': [
    ['/help', '명령 도움말'],
    ['/quit', 'CLI 종료', '', ['/exit']],
  ],
};

export const commandRows = Object.values(sections).flat().map(([name, description]) => [name, description]);
const names = new Map();
for (const [name, , , aliases = []] of Object.values(sections).flat()) {
  for (const spelling of [name, ...aliases]) names.set(spelling, name);
}
export const resolveCommand = spelling => names.get(spelling);
export const commandHelp = Object.entries(sections).map(([title, rows]) =>
  [title, ...rows.map(([name, description, args]) => '  ' + [name, args].filter(Boolean).join(' ') + '  ·  ' + description)].join('\n')
).join('\n\n') + '\n\nCtrl+C로 생성을 중단합니다. @ 파일 검색 · Ctrl+R 입력 검색 · Ctrl+O 복사 · Ctrl+G 편집기';
