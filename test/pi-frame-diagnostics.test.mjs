import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createGeminiStreamHandler } from '../extensions/pi/stream.js';
import { createPiFrameMonitor } from '../extensions/pi/frame-diagnostics.js';
import { PI_FRAME_BYTES, frameByteLimit } from '../src/gateway/native-response-limits.mjs';
import { frameGrpcMessage } from '../native-wire/robin-current.mjs';
import { lengthDelimited as m, varintField as v } from '../native-wire/protobuf.mjs';
import { openDirectTurn } from '../src/gateway/native-transport.mjs';

function sample(mode = 8, padding = 0) {
  const text = m(1, Buffer.concat([m(1, Buffer.from('private-response-id')), m(2, m(1, Buffer.from('OK')))]));
  const label = mode === 8 ? 'Used 4 Carbon High model' : 'Used 4 Neon High model';
  const msg = m(1003, m(1, Buffer.concat([text, v(41, mode), v(42, 2), v(9, 1), m(30, Buffer.from(label))])));
  return padding ? Buffer.concat([m(1006, Buffer.alloc(padding)), msg]) : msg;
}
const gzip = body => {
  const framed = frameGrpcMessage(gzipSync(body));
  framed[0] = 1;
  return framed;
};
const zipHeaders = { 'grpc-encoding': 'gzip' };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-frames-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'logs', 'gemini-frames.jsonl');
  const monitor = createPiFrameMonitor({ PI_CODING_AGENT_DIR: root });
  const last = () => JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1));
  return { root, monitor, file, last };
}

async function invoke(monitor, buffers, headers = {}) {
  let calls = 0;
  const handler = createGeminiStreamHandler({
    createFrameTracker: monitor?.track,
    openTurn: (token, options) => {
      calls++;
      const stream = Object.assign(new EventEmitter(), { end() {}, close() {} });
      const client = Object.assign(new EventEmitter(), {
        request: () => stream, close() { this.emit('close'); }, destroy() {},
      });
      const turn = openDirectTurn(token, options, { connect: () => client });
      queueMicrotask(() => {
        stream.emit('response', { ':status': 200, 'content-type': 'application/grpc+proto',
          'secret-metadata': 'private-server-trace', ...headers });
        for (const b of buffers) stream.emit('data', b);
        stream.emit('trailers', { 'grpc-status': '0' });
        stream.emit('end');
      });
      return turn;
    },
  });
  const model = { id: 'gemini-carbon', provider: 'gemini-app', api: 'gemini-app-api' };
  const result = await handler.streamSimple(model,
    { messages: [{ role: 'user', content: 'private-user-message', timestamp: 1 }] },
    { apiKey: 'private-api-key', reasoning: 'xhigh' }).result();
  assert.equal(calls, 1);
  return result;
}
test('a verified large Carbon frame reaches Pi even when fragmented; defaults stay strict', async t => {
  const { monitor, file, last } = fixture(t);
  const wire = frameGrpcMessage(sample(8, 1024 * 1024));
  assert.match((await invoke(null, [wire])).errorMessage, /NATIVE_FRAME_REJECTED/);
  const answer = await invoke(monitor, [wire.subarray(0, 2), wire.subarray(2, 37), wire.subarray(37)]);
  assert.equal(answer.content[0].text, 'OK');
  const info = last();
  assert.equal(info.reason, 'STREAM_ENDED');
  assert.equal(info.chunks, 3);
  assert.equal(info.largestFrameBytes, wire.length - 5);
  assert.equal(info.frames, 1);
  assert.equal(info.limitBytes, PI_FRAME_BYTES);
  assert.equal(info.effort, 'xhigh');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-|\bOK\b/);
  assert.throws(() => frameByteLimit({ maxBytes: PI_FRAME_BYTES + 1 }), RangeError);
});
test('larger budget never permits an unverified model', async t => {
  const { monitor } = fixture(t);
  const msg = await invoke(monitor, [frameGrpcMessage(sample(3, 1024 * 1024))]);
  assert.match(msg.errorMessage, /MODEL_DOWNGRADE_REJECTED/);
  assert.equal(msg.content.length, 0);
});
test('declared gzip accepts mixed compressed and uncompressed frames in one chunk', async t => {
  const { monitor, last } = fixture(t);
  const data = Buffer.concat([frameGrpcMessage(m(1006, Buffer.from('private-body'))), gzip(sample())]);
  const msg = await invoke(monitor, [data], zipHeaders);
  assert.equal(msg.content[0].text, 'OK');
  assert.equal(last().gzipFrames, 1);
  assert.equal(last().frames, 2);
});
for (const [reason, wire, headers] of [
  ['TRUNCATED_HEADER', Buffer.from([0,0,0])],
  ['TRUNCATED_PAYLOAD', Buffer.from([0,0,0,0,9,65,66])],
  ['FRAME_TOO_LARGE', Buffer.from([0,0,64,0,1])],
  ['INVALID_FLAG', Buffer.from([2,0,0,0,0])],
  ['UNSUPPORTED_COMPRESSION', gzip(sample()), { 'grpc-encoding': 'private-header' }],
  ['UNSUPPORTED_COMPRESSION', gzip(sample()), { ...zipHeaders, 'content-type': 'text/html' }],
  ['INVALID_GZIP', Buffer.from([1,0,0,0,1,0]), zipHeaders],
  ['INFLATED_TOO_LARGE', gzip(Buffer.alloc(PI_FRAME_BYTES+1)), zipHeaders],
]) {
  test('Pi rejects and explains ' + reason, async t => {
    const { monitor, last, file } = fixture(t);
    const msg = await invoke(monitor, [wire], headers);
    assert.equal(msg.stopReason, 'error');
    assert.equal(msg.content.length, 0);
    assert.match(msg.errorMessage, /NATIVE_FRAME_REJECTED/);
    assert.ok(msg.errorMessage.includes(reason));
    assert.ok(monitor.status().includes(reason));
    const info = last();
    assert.equal(info.reason, reason);
    assert.equal(info.receivedBytes, wire.length);
    assert.equal(info.httpStatus, 200);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/);
    if (reason === 'TRUNCATED_PAYLOAD') {
      assert.equal(info.payloadBytes, 2);
      assert.equal(info.declaredBytes, 9);
    }
    if (reason === 'TRUNCATED_HEADER') {
      assert.equal(info.headerBytes, 3);
      assert.equal(info.declaredBytes, null);
    }
  });
}
test('log size, privacy and failure isolation', async t => {
  const { monitor, file, last } = fixture(t);
  const { policy } = monitor.track('private-model', 'private-option');
  const bad = { payloadBytes:'private-payload', headers:'private-server', reason:'private-error', encoding:'private-encoding' };
  policy.onReport(bad);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /private-/);
  assert.equal(last().payloadBytes, null);
  fs.truncateSync(file, 512 * 1024);
  policy.onReport(bad);
  assert.equal(fs.statSync(file + '.1').size, 512 * 1024);
  assert.ok(fs.statSync(file).size < 2048);
  fs.renameSync(file, file + '.target');
  fs.symlinkSync(file + '.target', file);
  const old = fs.readFileSync(file);
  const ok = await invoke(monitor, [frameGrpcMessage(sample())]);
  assert.equal(ok.content[0].text, 'OK');
  assert.deepEqual(fs.readFileSync(file),old);
  assert.match(monitor.status(), /Could not write the log/);
});
test('logging can be disabled while keeping actionable errors', async t => {
  const { root, file } = fixture(t);
  const monitor = createPiFrameMonitor({ PI_CODING_AGENT_DIR: root, GEMINI_PI_FRAME_LOG: '0' });
  const msg = await invoke(monitor, [Buffer.from([0])]);
  assert.ok(!fs.existsSync(file));
  assert.match(msg.errorMessage, /TRUNCATED_HEADER/);
});
test('a new Pi process sees the last frame error, with any non-allowlisted data stripped', async t => {
  const { root, file, monitor } = fixture(t);
  await invoke(monitor, [Buffer.from([0,0,0,0,10,0])]);
  fs.renameSync(file, file + '.1');
  await invoke(monitor, [frameGrpcMessage(sample())]);
  fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), model:'private-model', reason:'private-data' })+'\n{');
  const text = createPiFrameMonitor({ PI_CODING_AGENT_DIR: root }).status();
  assert.doesNotMatch(text, /private-/);
  assert.match(text, /TRUNCATED_PAYLOAD/);
  assert.match(text, /received 1 B of 10 B/);
});
