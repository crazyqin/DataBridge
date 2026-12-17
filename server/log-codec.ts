import { deflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib'
import { promisify } from 'node:util'

// Call details (request_detail_log, request_auth_log) are JSON of several KB each and make up most of the database.
// From 2.4.0 a detail is stored compressed when that pays: as a BLOB of one format byte, the length of the JSON in
// bytes (4 bytes, little endian) and the JSON compressed with raw DEFLATE at level 1. Details too small to gain, and
// every detail written before, stay JSON text in the same column; readers tell them apart by type.
// Details are redacted before they are stored, so compression never sees a secret. It is not encryption.

const FORMAT = 0x01
const HEADER = 5
/** Smaller details are kept as text: compressing them saves little. */
export const MIN_COMPRESSED_BYTES = 1024
/** A compressed detail must save at least a tenth to be kept compressed. */
const MIN_GAIN = 0.9

const deflateAsync = promisify(deflateRaw)

/** A stored detail that could not be read back; only that one log entry is affected. */
export class DetailError extends Error {}

function packed(raw: Buffer, compressed: Buffer): Uint8Array | null {
  if (compressed.length + HEADER > raw.length * MIN_GAIN) return null
  const value = Buffer.allocUnsafe(compressed.length + HEADER)
  value[0] = FORMAT
  value.writeUInt32LE(raw.length, 1)
  compressed.copy(value, HEADER)
  return value
}

/** The detail as stored: compressed when large enough and worth it, else the JSON text. */
export function encodeDetail(json: string): string | Uint8Array {
  const raw = Buffer.from(json)
  if (raw.length < MIN_COMPRESSED_BYTES) return json
  return packed(raw, deflateRawSync(raw, { level: 1 })) ?? json
}

/** As encodeDetail, compressing on the thread pool; for rewriting older details in the background. */
export async function encodeDetailAsync(json: string): Promise<string | Uint8Array> {
  const raw = Buffer.from(json)
  if (raw.length < MIN_COMPRESSED_BYTES) return json
  return packed(raw, await deflateAsync(raw, { level: 1 })) ?? json
}

/** The JSON text of a stored detail. */
export function decodeDetail(value: string | Uint8Array): string {
  if (typeof value === 'string') return value
  const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (bytes.length < HEADER || bytes[0] !== FORMAT) throw new DetailError('日志详情格式无法识别')
  let raw: Buffer
  try {
    raw = inflateRawSync(bytes.subarray(HEADER))
  } catch {
    throw new DetailError('日志详情解压失败，数据可能已损坏')
  }
  if (raw.length !== bytes.readUInt32LE(1)) throw new DetailError('日志详情解压后长度不符，数据可能已损坏')
  return raw.toString()
}

/** The length of a stored detail's JSON in bytes, without decompressing it. */
export function detailLength(value: string | Uint8Array): number {
  if (typeof value === 'string') return Buffer.byteLength(value)
  return value.byteLength >= HEADER && value[0] === FORMAT ? Buffer.from(value.buffer, value.byteOffset, value.byteLength).readUInt32LE(1) : value.byteLength
}
