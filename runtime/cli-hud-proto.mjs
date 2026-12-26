// Read selected fields from the native conversation protobufs without decoding unrelated content.
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** Decode a protobuf varint located at bytes[start..end). */
export function decodeVarint(bytes, start, end) {
  let at = start;
  if (at >= end) throw new Error('Incomplete CLI metric protobuf');
  let byte = bytes[at++];
  if (byte < 128) return byte;
  let value = byte & 127;
  if (at >= end) throw new Error('Incomplete CLI metric protobuf');
  byte = bytes[at++];
  value |= (byte & 127) << 7;
  if (byte < 128) return value;
  if (at >= end) throw new Error('Incomplete CLI metric protobuf');
  byte = bytes[at++];
  value |= (byte & 127) << 14;
  if (byte < 128) return value;
  if (at >= end) throw new Error('Incomplete CLI metric protobuf');
  byte = bytes[at++];
  value |= (byte & 127) << 21;
  if (byte < 128) return value;
  // Bytes 5..7 cover bits 28..48 (up to 2^49 - 1 < Number.MAX_SAFE_INTEGER).
  let multiplier = 268435456; // 2^28
  for (let count = 4; count < 7; count++) {
    if (at >= end) throw new Error('Incomplete CLI metric protobuf');
    byte = bytes[at++];
    value += (byte & 127) * multiplier;
    if (byte < 128) return value;
    multiplier *= 128;
  }
  // Bytes 8..10 fall back to BigInt for 50..70-bit varints (including MAX_SAFE_INTEGER and 10-byte negatives).
  let big = BigInt(value);
  for (let shift = 49n; shift < 70n && at < end; shift += 7n) {
    byte = bytes[at++];
    big |= BigInt(byte & 127) << shift;
    if (byte < 128) {
      // Unselected signed protobuf fields (for example checkpoint_index=-1)
      // use ten-byte varints. Preserve them without treating them as counters.
      return big > MAX_SAFE_BIGINT ? big : Number(big);
    }
  }
  throw new Error('Incomplete CLI metric protobuf');
}

export function decodeCounter(bytes, start, end) {
  const value = decodeVarint(bytes, start, end);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid CLI metric counter');
  return value;
}

function skipVarint(bytes, at, end) {
  for (let count = 0; count < 10; count++) {
    if (at >= end) throw new Error('Incomplete CLI metric protobuf');
    if (bytes[at++] < 128) return at;
  }
  throw new Error('Incomplete CLI metric protobuf');
}

/**
 * Walk protobuf wire fields in bytes[start..end) without allocating Maps, Arrays,
 * subarrays or BigInts for skipped fields.
 * Invokes onField(fieldNumber, wireType, valStart, valEnd) for each field.
 */
export function scanFields(bytes, start, end, onField) {
  if (!(bytes instanceof Uint8Array)) return;
  let at = start;
  while (at < end) {
    const tagStart = at;
    let byte = bytes[at++];
    let tag;
    if (byte < 128) {
      tag = byte;
    } else {
      at = skipVarint(bytes, tagStart, end);
      tag = decodeVarint(bytes, tagStart, at);
      if (typeof tag !== 'number') throw new Error('Invalid CLI metric tag');
    }
    const number = Math.floor(tag / 8), wire = tag & 7;
    if (!number) throw new Error('Invalid CLI metric field');
    if (wire === 0) {
      const valStart = at;
      at = skipVarint(bytes, at, end);
      onField(number, 0, valStart, at);
    } else if (wire === 2) {
      if (at >= end) throw new Error('Incomplete CLI metric protobuf');
      const lenStart = at;
      let size;
      byte = bytes[at++];
      if (byte < 128) {
        size = byte;
      } else {
        at = skipVarint(bytes, lenStart, end);
        size = decodeVarint(bytes, lenStart, at);
      }
      if (typeof size !== 'number' || size < 0 || at + size > end) throw new Error('Invalid CLI metric wire value');
      const valStart = at;
      at += size;
      onField(number, 2, valStart, at);
    } else if (wire === 1) {
      if (at + 8 > end) throw new Error('Invalid CLI metric wire value');
      const valStart = at;
      at += 8;
      onField(number, 1, valStart, at);
    } else if (wire === 5) {
      if (at + 4 > end) throw new Error('Invalid CLI metric wire value');
      const valStart = at;
      at += 4;
      onField(number, 5, valStart, at);
    } else {
      throw new Error('Invalid CLI metric wire value');
    }
  }
}

/** Decode a protobuf Timestamp or Duration message in bytes[start..end) directly to ms. */
export function readTimestampMs(bytes, start, end) {
  let seconds = 0, nanos = 0, gotSeconds = false, gotNanos = false;
  scanFields(bytes, start, end, (number, wire, valStart, valEnd) => {
    if (wire !== 0) return;
    if (number === 1 && !gotSeconds) {
      seconds = decodeCounter(bytes, valStart, valEnd);
      gotSeconds = true;
    } else if (number === 2 && !gotNanos) {
      nanos = decodeCounter(bytes, valStart, valEnd);
      gotNanos = true;
    }
  });
  return seconds * 1000 + nanos / 1e6;
}

/** Compare bytes[start..end) against an ASCII string with zero allocations. */
export function bytesEqualAscii(bytes, start, end, ascii) {
  if (!bytes || end - start !== ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[start + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

/** Decode bytes[start..end) as UTF-8 without copying the underlying ArrayBuffer. */
export function utf8Slice(bytes, start = 0, end = bytes.length) {
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString('utf8');
}

export function fields(bytes, wanted = null) {
  const result = new Map();
  if (!(bytes instanceof Uint8Array)) return result;
  scanFields(bytes, 0, bytes.length, (number, wire, valStart, valEnd) => {
    if (wanted && !wanted.has(number)) return;
    const value = wire === 0 ? decodeVarint(bytes, valStart, valEnd) : bytes.subarray(valStart, valEnd);
    let values = result.get(number);
    if (!values) {
      values = [value];
      result.set(number, values);
    } else {
      values.push(value);
    }
  });
  return result;
}

export const first = (message, number) => message.get(number)?.[0];
export const child = (message, number, wanted = null) => fields(first(message, number), wanted);
export const counter = (message, number) => {
  const value = first(message, number) ?? 0;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid CLI metric counter');
  return value;
};
