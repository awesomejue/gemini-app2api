// Wire-only editor: no generated schema, reflection, network, or native loading.
export const MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_FIELDS = 100000;
const MAX_DEPTH = 32;
const MAX_FIELD = 0x1fffffff;
const MAX_UINT64 = 0xffffffffffffffffn;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function bytes(input) {
  if (!Buffer.isBuffer(input)) throw new TypeError('Expected Buffer');
  if (input.length > MAX_MESSAGE_BYTES) throw new RangeError('Message exceeds 16 MiB');
  return input;
}

function varintSizeNum(n) {
  if (n < 0x80) return 1;
  if (n < 0x4000) return 2;
  if (n < 0x200000) return 3;
  if (n < 0x10000000) return 4;
  if (n < 0x800000000) return 5;
  if (n < 0x40000000000) return 6;
  if (n < 0x2000000000000) return 7;
  return 8;
}

function varintSizeBig(n) {
  if (n < 0x100000000000000n) return 8;
  if (n < 0x8000000000000000n) return 9;
  return 10;
}

function writeVarintNum(buf, offset, n) {
  while (n > 0xffffffff) {
    buf[offset++] = (n & 0x7f) | 0x80;
    n = Math.floor(n / 128);
  }
  while (n > 0x7f) {
    buf[offset++] = (n & 0x7f) | 0x80;
    n >>>= 7;
  }
  buf[offset++] = n;
  return offset;
}

function writeVarintBig(buf, offset, n) {
  while (n > 127n) {
    buf[offset++] = Number(n & 127n) | 0x80;
    n >>= 7n;
  }
  buf[offset++] = Number(n);
  return offset;
}

export function varint(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('Invalid integer');
    if (value < 0) throw new RangeError('Outside uint64');
    const out = Buffer.allocUnsafe(varintSizeNum(value));
    writeVarintNum(out, 0, value);
    return out;
  }
  if (typeof value !== 'bigint') throw new RangeError('Invalid integer');
  if (value < 0n || value > MAX_UINT64) throw new RangeError('Outside uint64');
  if (value <= MAX_SAFE_BIGINT) {
    const num = Number(value);
    const out = Buffer.allocUnsafe(varintSizeNum(num));
    writeVarintNum(out, 0, num);
    return out;
  }
  const out = Buffer.allocUnsafe(varintSizeBig(value));
  writeVarintBig(out, 0, value);
  return out;
}

function readVarint(input, start) {
  const len = input.length;
  let pos = start;

  if (pos >= len) throw new Error('Truncated varint');
  let b = input[pos++];
  let lo = b & 127;
  if ((b & 128) === 0) return { value: BigInt(lo), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  lo |= (b & 127) << 7;
  if ((b & 128) === 0) return { value: BigInt(lo), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  lo |= (b & 127) << 14;
  if ((b & 128) === 0) return { value: BigInt(lo), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  lo |= (b & 127) << 21;
  if ((b & 128) === 0) return { value: BigInt(lo), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  let mid = b & 127;
  if ((b & 128) === 0) return { value: BigInt(lo + mid * 0x10000000), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  mid |= (b & 127) << 7;
  if ((b & 128) === 0) return { value: BigInt(lo + mid * 0x10000000), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  mid |= (b & 127) << 14;
  if ((b & 128) === 0) return { value: BigInt(lo + mid * 0x10000000), end: pos };

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  let hi = b & 127;
  if ((b & 128) === 0) {
    return { value: BigInt(lo + mid * 0x10000000) | (BigInt(hi) << 49n), end: pos };
  }

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  hi |= (b & 127) << 7;
  if ((b & 128) === 0) {
    return { value: BigInt(lo + mid * 0x10000000) | (BigInt(hi) << 49n), end: pos };
  }

  if (pos >= len) throw new Error('Truncated varint');
  b = input[pos++];
  if (b > 1) throw new Error('Varint overflows uint64');
  hi |= (b & 127) << 14;
  if ((b & 128) === 0) {
    return { value: BigInt(lo + mid * 0x10000000) | (BigInt(hi) << 49n), end: pos };
  }

  throw new Error('Invalid varint');
}

function skipVarint(input, start) {
  const len = input.length;
  for (let i = 0, pos = start; i < 10; i++, pos++) {
    if (pos >= len) throw new Error('Truncated varint');
    const b = input[pos];
    if (i === 9 && b > 1) throw new Error('Varint overflows uint64');
    if (b < 0x80) return pos + 1;
  }
  throw new Error('Invalid varint');
}

export function lengthDelimited(number, value) {
  bytes(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_FIELD) throw new RangeError('Invalid field number');

  const valLen = value.length;
  const lenSize = varintSizeNum(valLen);
  const tag = number * 8 + 2;
  const tagSize = varintSizeNum(tag);
  const result = Buffer.allocUnsafe(tagSize + lenSize + valLen);
  let offset = writeVarintNum(result, 0, tag);
  offset = writeVarintNum(result, offset, valLen);
  result.set(value, offset);
  return bytes(result);
}

export function varintField(number, value) {
  if (!Number.isInteger(number) || number < 1 || number > MAX_FIELD) throw new RangeError('Invalid field number');
  const tag = number * 8;
  const tagSize = varintSizeNum(tag);

  if (typeof value === 'number') {
    if (Number.isSafeInteger(value) && value >= 0) {
      const out = Buffer.allocUnsafe(tagSize + varintSizeNum(value));
      writeVarintNum(out, writeVarintNum(out, 0, tag), value);
      return out;
    }
    value = BigInt(value);
  } else if (typeof value !== 'bigint') {
    value = BigInt(value);
  }
  if (value < 0n || value > MAX_UINT64) throw new RangeError('Outside uint64');
  if (value <= MAX_SAFE_BIGINT) {
    const num = Number(value);
    const out = Buffer.allocUnsafe(tagSize + varintSizeNum(num));
    writeVarintNum(out, writeVarintNum(out, 0, tag), num);
    return out;
  }
  const out = Buffer.allocUnsafe(tagSize + varintSizeBig(value));
  writeVarintBig(out, writeVarintNum(out, 0, tag), value);
  return out;
}

// Unknown fields retain their original key/length/value bytes, even noncanonical
// (but valid) varints. Legacy groups are opaque and bounded, not dropped.
export function parse(input) {
  bytes(input);
  let count = 0;
  function sequence(start, group, depth) {
    if (depth > MAX_DEPTH) throw new Error('Group nesting exceeds limit');
    const fields = [];
    let pos = start;
    while (pos < input.length) {
      if (++count > MAX_FIELDS) throw new Error('Too many fields');
      const begin = pos;
      const key = readVarint(input, pos);
      pos = key.end;
      const number = Number(key.value >> 3n), wire = Number(key.value & 7n);
      if (number < 1 || number > MAX_FIELD) throw new Error('Invalid field number');
      if (wire === 4) {
        if (number !== group) throw new Error('Unmatched end group');
        return { fields, end: pos, contentEnd: begin };
      }
      let payloadStart = pos, payloadEnd;
      if (wire === 0) pos = skipVarint(input, pos);
      else if (wire === 1) pos += 8;
      else if (wire === 5) pos += 4;
      else if (wire === 2) {
        const size = readVarint(input, pos);
        if (size.value > BigInt(MAX_MESSAGE_BYTES)) throw new Error('Oversized length');
        payloadStart = size.end;
        pos = payloadStart + Number(size.value);
      } else if (wire === 3) {
        const nested = sequence(pos, number, depth + 1);
        payloadEnd = nested.contentEnd;
        pos = nested.end;
      } else throw new Error('Unsupported wire type');
      if (pos > input.length) throw new Error('Truncated field');
      payloadEnd ??= pos;
      fields.push({ number, wire, raw: input.subarray(begin, pos),
        payload: input.subarray(payloadStart, payloadEnd) });
    }
    if (group !== null) throw new Error('Unterminated group');
    return { fields, end: pos };
  }
  return sequence(0, null, 0).fields;
}

export function singular(input, number, { required = false } = {}) {
  const found = parse(input).filter(f => f.number === number);
  // Protobuf singular messages may merge duplicates. Reject rather than silently
  // choose a fragment or accidentally alter merge/oneof semantics.
  if (found.length > 1) throw new Error(`Ambiguous duplicate singular field ${number}`);
  if (!found.length) {
    if (required) throw new Error(`Missing required existing field ${number}`);
    return undefined;
  }
  if (found[0].wire !== 2) throw new Error(`Field ${number} must be length-delimited`);
  return found[0].payload;
}

export function replaceFields(input, number, values) {
  if (!Array.isArray(values)) throw new TypeError('Expected replacement array');
  let replacementSize = 0;
  for (const value of values) {
    bytes(value);
    replacementSize += value.length + varint(value.length).length + varint(BigInt(number) * 8n + 2n).length;
    if (replacementSize > MAX_MESSAGE_BYTES) throw new RangeError('Replacements exceed 16 MiB');
  }
  const replacements = values.map(v => lengthDelimited(number, v));
  const fields = parse(input), out = [];
  let inserted = false;
  for (const field of fields) {
    if (field.number === number) {
      if (field.wire !== 2) throw new Error(`Field ${number} has wrong wire type`);
      if (!inserted) out.push(...replacements);
      inserted = true;
    } else out.push(field.raw);
  }
  if (!inserted) out.push(...replacements);
  if (out.reduce((size, part) => size + part.length, 0) > MAX_MESSAGE_BYTES)
    throw new RangeError('Edited message exceeds 16 MiB');
  return bytes(Buffer.concat(out));
}

export function removeFields(input, numbers) {
  return bytes(Buffer.concat(parse(input).filter(f => !numbers.includes(f.number)).map(f => f.raw)));
}
