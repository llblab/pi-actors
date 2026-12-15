import { spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';

// One ACP v1 session per trusted local executable. Never forward protocol diagnostics.
const limit = 4 * 1024 * 1024;
const [binary, encoded, tools] = ['binary=', 'argv=', 'tools='].map((prefix, index) => {
  const value = process.argv[index + 2];
  if (!value?.startsWith(prefix)) throw Error('Missing ACP configuration');
  return value.slice(prefix.length);
});
const args = JSON.parse(encoded);
if (!binary || tools || !Array.isArray(args) || !args.every(x => typeof x === 'string')) throw Error('Invalid ACP profile or unsupported tool restriction');
const chunks = [];
let bytes = 0;
for await (const chunk of process.stdin) {
  if ((bytes += chunk.length) > limit) throw Error('ACP prompt too large');
  chunks.push(chunk);
}
const input = Buffer.concat(chunks);
if (!isUtf8(input) || !input.toString().trim()) throw Error('Invalid ACP prompt');
const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'ignore'] });
let phase = 1, sessionId, failed = false, answer = '', pending = 0, received = 0;
const frame = Buffer.allocUnsafe(limit);
const send = data => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
const request = (method, params) => send({ id: phase, method, params });
let grace, force;
function terminate() {
  child.kill('SIGTERM');
  force = setTimeout(() => child.kill('SIGKILL'), 1000);
}
function fail() {
  if (failed) return;
  failed = true;
  clearTimeout(grace);
  if (phase === 3 && child.stdin.writable) send({ method: 'session/cancel', params: { sessionId } });
  child.stdin.end();
  grace = setTimeout(terminate, 500);
}
const deadline = setTimeout(fail, 590000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, fail);
for (const stream of [child, child.stdin, child.stdout]) stream.on('error', fail);
child.once('close', code => {
  for (const timer of [deadline, grace, force]) clearTimeout(timer);
  if (failed || code !== 0 || phase !== 4 || pending) {
    console.error('ACP turn incomplete or refused; check effects before retrying');
    process.exitCode = 1;
  } else process.stdout.write(answer);
});
function receive(m) {
  if (m?.jsonrpc !== '2.0' || phase === 4 || 'error' in m) return fail();
  if ('method' in m) {
    if ('result' in m || typeof m.method !== 'string') return fail();
    if ('id' in m) {
      if (m.method === 'session/request_permission' && phase === 3 && m.params?.sessionId === sessionId) {
        send({ id: m.id, result: { outcome: { outcome: 'cancelled' } } });
      } else send({ id: m.id, error: { code: -32601, message: 'Unsupported request' } });
      return fail();
    }
    if (m.method !== 'session/update') return;
    if (phase !== 3 || m.params?.sessionId !== sessionId) return fail();
    const update = m.params.update;
    if (typeof update?.sessionUpdate !== 'string') return fail();
    if (update.sessionUpdate !== 'agent_message_chunk') return;
    const part = update.content;
    if (part?.type !== 'text' || typeof part.text !== 'string' || !part.text.isWellFormed()) return fail();
    answer += part.text;
    return;
  }
  if (m.id !== phase || !m.result || 'params' in m) return fail();
  if (phase === 1) {
    if (m.result.protocolVersion !== 1) return fail();
    phase = 2;
    request('session/new', { cwd: process.cwd(), mcpServers: [] });
  } else if (phase === 2) {
    sessionId = m.result.sessionId;
    if (typeof sessionId !== 'string' || !sessionId.trim()) return fail();
    phase = 3;
    request('session/prompt', { sessionId, prompt: [{ type: 'text', text: input.toString() }] });
  } else {
    if (m.result.stopReason !== 'end_turn' || !answer.trim()) return fail();
    phase = 4;
    child.stdin.end();
    grace = setTimeout(fail, 2000);
  }
}
child.stdout.on('data', chunk => {
  if (failed || (received += chunk.length) > limit) return fail();
  for (let start = 0; start < chunk.length && !failed;) {
    const end = chunk.indexOf(10, start);
    pending += chunk.copy(frame, pending, start, end < 0 ? chunk.length : end);
    if (end < 0) return;
    const line = frame.subarray(0, pending);
    pending = 0;
    start = end + 1;
    if (!isUtf8(line)) return fail();
    try { receive(JSON.parse(line.toString())); } catch { return fail(); }
  }
});
request('initialize', { protocolVersion: 1, clientCapabilities: {} });
