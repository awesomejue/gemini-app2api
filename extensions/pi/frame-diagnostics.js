// Local Pi diagnostics. Only deliberately selected counters/enums cross this boundary.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PI_FRAME_BYTES } from '../../src/gateway/native-response-limits.mjs';
import { MODEL_SPECS } from '../../src/openai-contract.mjs';

const maxLog = 512 * 1024;
const failures = {
  FRAME_TOO_LARGE: 'Frame exceeds the receive limit',
  INFLATED_TOO_LARGE: 'Decompressed frame exceeds the limit',
  TRUNCATED_HEADER: 'Incomplete frame header',
  TRUNCATED_PAYLOAD: 'Incomplete frame payload',
  UNSUPPORTED_COMPRESSION: 'Compressed frame with no supported encoding',
  INVALID_FLAG: 'Invalid frame flag',
  INVALID_GZIP: 'Invalid gzip data',
  FRAME_READ_ERROR: 'Frame read failed',
  FRAME_END_ERROR: 'End of stream validation failed',
};
const counters = [
  'httpStatus', 'grpcStatus', 'resetCode', 'goawayCode', 'pingSentCount', 'elapsedMs', 'idleMs',
  'modeCategory', 'thinkingLevel', 'requestBytes', 'receivedBytes', 'decodedBytes', 'chunks', 'frames',
  'largestFrameBytes', 'gzipFrames', 'queuedBytes', 'limitBytes', 'headerBytes', 'declaredBytes', 'payloadBytes',
];
const transportReasons = new Set([
  'STREAM_ENDED', 'CANCELLED', 'NATIVE_STREAM_CLOSED_EARLY', 'NATIVE_STREAM_RESET',
  'NATIVE_RECEIVE_LIMIT', 'NATIVE_STREAM_FAILED', 'NATIVE_CONNECTION_FAILED',
  'NATIVE_TRANSPORT_TIMEOUT', 'NATIVE_HTTP_REJECTED', 'NATIVE_INVALID_STATUS',
  'NATIVE_QUOTA_EXHAUSTED', 'NATIVE_PERMISSION_OR_AUTH', 'NATIVE_UPSTREAM_UNAVAILABLE',
  'NATIVE_TURN_FAILED', 'REQUEST_CANCELLED',
]);
const pick = (value, choices) => choices.includes(value) ? value : 'unknown';

function record(model, effort, info) {
  const reason = typeof info.reason === 'string' && (Object.hasOwn(failures, info.reason) || transportReasons.has(info.reason))
    ? info.reason : 'OTHER';
  const row = {
    time: new Date().toISOString(),
    model: typeof model === 'string' && Object.hasOwn(MODEL_SPECS, model) ? model : 'unknown',
    effort: pick(effort, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']),
    stage: pick(info.stage, ['data', 'end', 'cancel', 'transport']),
    reason,
    contentType: pick(info.contentType, ['missing', 'grpc', 'other']),
    encoding: pick(info.encoding, ['missing', 'gzip', 'identity', 'other']),
    socketEnded: info.socketEnded === true,
  };
  for (const k of counters) {
    const v = info[k];
    row[k] = Number.isSafeInteger(v) && v >= 0 && v <= 0xffffffff ? v : null;
  }
  return row;
}

function append(file, row) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const parent = fs.lstatSync(dir);
  if (!parent.isDirectory() || (process.getuid && parent.uid !== process.getuid())) return false;
  const flags = fs.constants;
  const line = JSON.stringify(row) + '\n';
  for (let i = 0; i < 2; i++) {
    const fd = fs.openSync(file, flags.O_APPEND | flags.O_CREAT | flags.O_WRONLY |
      (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0), 0o600);
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || (process.getuid && s.uid !== process.getuid())) return false;
      if (s.mode & 0o077) fs.fchmodSync(fd, 0o600);
      if (s.size + Buffer.byteLength(line) <= maxLog) {
        return fs.writeSync(fd, line) === Buffer.byteLength(line);
      }
      if (i === 0) fs.renameSync(file, file + '.1');
    } finally {
      fs.closeSync(fd);
    }
  }
  return false;
}

// Load only on an explicit /gemini-frames command after restart. Never echo
// arbitrary text from a file, even if someone replaced it or copied a log in.
function recentReports(file) {
  const flags = fs.constants;
  let last, failure;
  for (const name of [file, file + '.1']) {
    let fd;
    try {
      fd = fs.openSync(name, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0));
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.nlink !== 1 || s.size > maxLog || (process.getuid && s.uid !== process.getuid())) continue;
      const data = Buffer.alloc(s.size);
      const n = fs.readSync(fd, data, 0, data.length, 0);
      for (const line of data.toString('utf8', 0, n).split('\n').reverse()) {
        if (!line || line.length > 2048) continue;
        try {
          const raw = JSON.parse(line);
          if (typeof raw?.time !== 'string' || new Date(raw.time).toISOString() !== raw.time) continue;
          const r = record(raw.model, raw.effort, raw);
          r.time = raw.time;
          last ??= r;
          if (Object.hasOwn(failures, r.reason)) { failure = r; break; }
        } catch { /* Ignore an incomplete last line. */ }
      }
    } catch { /* No previous log, or protected path. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
    if (failure) break;
  }
  return { last, failure };
}

function describe(r) {
  const why = failures[r.reason] ?? 'Transport status';
  const amount = r.reason === 'TRUNCATED_HEADER' ? `header ${r.headerBytes}/5 B`
    : r.declaredBytes !== null ? `received ${r.payloadBytes} B of ${r.declaredBytes} B` : `received ${r.receivedBytes} B`;
  return `${r.reason} · ${why} (${amount}, frame limit ${r.limitBytes} B)`;
}

export function createPiFrameMonitor(env = process.env) {
  const base = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  const file = path.join(base, 'logs', 'gemini-frames.jsonl');
  const enabled = env.GEMINI_PI_FRAME_LOG !== '0';
  let last = null, lastFailure = null, written = false;
  return {
    track(model, effort) {
      let issue = null;
      return {
        policy: {
          maxBytes: PI_FRAME_BYTES,
          allowGzip: true,
          onReport(info) {
            const row = record(model, effort, info);
            last = row;
            if (Object.hasOwn(failures, row.reason)) lastFailure = issue = row;
            written = false;
            if (enabled) {
              try { written = append(file, row); } catch { /* A failed log write must never block Pi. */ }
            }
          },
        },
        errorHint: () => issue ? `${describe(issue)}. Run /gemini-frames for details.` : '',
      };
    },
    status() {
      const lines = [`Gemini transport · Frame limit ${PI_FRAME_BYTES / 1024 / 1024} MiB`];
      const history = enabled && !lastFailure ? recentReports(file) : {};
      const latest = last ?? history.last;
      if (latest) {
        lines.push(`Latest · ${latest.time} · ${latest.model} · ${latest.reason} · ${latest.frames} frames, largest ${latest.largestFrameBytes} B in ${latest.elapsedMs} ms`);
      } else lines.push('No Gemini transport records yet.');
      const r = lastFailure ?? history.failure;
      if (r) {
        lines.push(`Last frame error · ${r.time} · ${r.model} · ${describe(r)}`,
          `HTTP ${r.httpStatus ?? '-'} · gRPC ${r.grpcStatus ?? '-'} · ${r.encoding} · received ${r.receivedBytes} B`);
      }
      lines.push(!enabled ? 'File logging disabled.' : last && !written ? 'Could not write the log. Diagnostics are available in memory.' : file);
      return lines.join('\n');
    },
  };
}
