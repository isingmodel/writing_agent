// Each public command has one entry shared by the picker, help and dispatcher.
// Older spellings are accepted when entered in full.
const sections = {
  '설정': [
    ['/model', '모델과 추론 강도 선택', '[ID]'],
    ['/effort', '추론 강도 선택', '[LEVEL]'],
    ['/permissions', '파일 수정 권한 선택', '[ask|auto-edit|read-only]'],
    ['/auto-edit', '현재 폴더의 파일 수정 자동 허용'],
    ['/mode', '글쓰기 방식 선택', '[auto|draft|edit|critique|outline]'],
    ['/auto', '자동 문맥 압축 설정', '[on|off|default|토큰수]'],
    ['/search', '웹 검색 설정', '[on|off]'],
  ],
  '작업': [
    ['/status', '현재 설정과 문맥 사용량'],
    ['/open', '파일 선택 후 이어서 작업', '파일경로 [요청]'],
    ['/compact', '지금 대화 문맥 압축', '', ['/compress']],
    ['/diff', '이 세션의 파일 변경 보기'],
    ['/history', '이 세션의 작업 목록'],
    ['/show', '요청·답변·작업 내역 보기', '턴번호'],
    ['/paste', '여러 줄 입력 후 /end로 전송'],
    ['/mcp', '연결된 MCP 도구 보기'],
  ],
  '세션': [
    ['/sessions', '작업 폴더의 세션 목록'],
    ['/resume', '기존 세션 이어쓰기', '[ID|last]'],
    ['/fork', '현재 대화를 복사해 이어쓰기'],
    ['/new', '새 세션 시작'],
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
).join('\n\n') + '\n\nCtrl+C로 생성을 중단합니다.';
