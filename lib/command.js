import { spawn } from 'node:child_process';
import { tool } from './tools.js';

export const commandTool = tool('run_command', 'Run a local program in the manuscript directory after the author approves the exact invocation. For word counts, converters, version control and similar editorial tasks.', {
  program: { type: 'string' }, args: { type: 'array', items: { type: 'string' } },
});

export async function runCommand(root, { program, args }, ctx) {
  if (ctx.permission === 'read-only') throw new Error('읽기 전용 모드에서는 외부 명령이 비활성화됩니다.');
  if (typeof program !== 'string' || !program || !Array.isArray(args) || args.some(a => typeof a !== 'string')) {
    throw new Error('실행할 프로그램과 인자 배열이 필요합니다.');
  }
  if (!await ctx.confirm('로컬 사용자 권한으로 실행 · ' + root + '\n' + JSON.stringify([program, ...args]))) {
    throw new Error('명령 실행 미승인');
  }
  ctx.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const proc = spawn(program, args, { cwd: root, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let bytes = 0;
    let endedBy = '';
    const stop = reason => {
      endedBy = reason;
      if (!proc.pid) return;
      try { process.kill(grouped ? -proc.pid : proc.pid, 'SIGKILL'); }
      catch (e) { if (e.code !== 'ESRCH') reject(e); }
    };
    const cancel = () => stop('cancelled');
    ctx.signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => stop('timeout'), 60000);
    const capture = chunk => {
      const left = 24000 - bytes;
      if (left > 0) chunks.push(chunk.subarray(0, left));
      bytes += chunk.length;
    };
    proc.stdout.on('data', capture);
    proc.stderr.on('data', capture);
    proc.once('error', reject);
    proc.once('close', (code, signal) => {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', cancel);
      resolve({ code, signal, endedBy, output: Buffer.concat(chunks).toString('utf8'), truncated: bytes > 24000 });
    });
  });
}
