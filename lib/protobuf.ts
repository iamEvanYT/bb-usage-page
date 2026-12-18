/**
 * Minimal, bounds-checked protobuf wire decoder for reading local SQLite blobs
 * without a generated schema or runtime dependency. Stops cleanly on truncated
 * or malformed payloads instead of throwing.
 */

export interface ProtoField {
  fieldNumber: number;
  wireType: 0 | 1 | 2 | 5;
  varint?: bigint;
  bytes?: Uint8Array;
}

const UTF8 = new TextDecoder("utf-8");

export function decodeProtobuf(data: Uint8Array): ProtoField[] {
  const fields: ProtoField[] = [];
  let offset = 0;
  const end = data.length;

  while (offset < end) {
    const key = readVarint(data, offset);
    if (!key) break;
    offset = key.next;
    const wireType = Number(key.value & 7n);
    const fieldNumber = Number(key.value >> 3n);
    if (fieldNumber <= 0) break;

    if (wireType === 0) {
      const value = readVarint(data, offset);
      if (!value) break;
      offset = value.next;
      fields.push({ fieldNumber, wireType: 0, varint: value.value });
    } else if (wireType === 1) {
      if (offset + 8 > end) break;
      fields.push({ fieldNumber, wireType: 1, bytes: data.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === 2) {
      const length = readVarint(data, offset);
      if (!length || length.value > BigInt(end - length.next)) break;
      const len = Number(length.value);
      offset = length.next;
      fields.push({ fieldNumber, wireType: 2, bytes: data.subarray(offset, offset + len) });
      offset += len;
    } else if (wireType === 5) {
      if (offset + 4 > end) break;
      fields.push({ fieldNumber, wireType: 5, bytes: data.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      break;
    }
  }
  return fields;
}

function readVarint(
  data: Uint8Array,
  offset: number,
): { value: bigint; next: number } | null {
  let value = 0n;
  let shift = 0n;
  const limit = Math.min(data.length, offset + 10);
  while (offset < limit) {
    const byte = data[offset++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: offset };
    shift += 7n;
  }
  return null;
}

export function decodePackedVarints(data: Uint8Array): number[] {
  const out: number[] = [];
  let offset = 0;
  while (offset < data.length) {
    const item = readVarint(data, offset);
    if (!item) break;
    offset = item.next;
    const num = safeNonNegativeInt(item.value);
    if (num !== null) out.push(num);
  }
  return out;
}

export function decodeString(bytes: Uint8Array | undefined): string {
  return bytes ? UTF8.decode(bytes).trim() : "";
}

export function safeNonNegativeInt(value: bigint | undefined): number | null {
  if (value === undefined || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(value);
}

/** Decode a `google.protobuf.Timestamp` (`seconds` = 1, `nanos` = 2) to epoch ms. */
export function decodeTimestampMs(bytes: Uint8Array | undefined): number {
  if (!bytes) return 0;
  let seconds = 0;
  let nanos = 0;
  for (const field of decodeProtobuf(bytes)) {
    if (field.wireType !== 0) continue;
    if (field.fieldNumber === 1) seconds = safeNonNegativeInt(field.varint) ?? 0;
    else if (field.fieldNumber === 2) nanos = safeNonNegativeInt(field.varint) ?? 0;
  }
  return seconds > 0 ? seconds * 1000 + Math.floor(nanos / 1_000_000) : 0;
}
