/**
 * The few protobuf shapes the ledger reads from a raw transaction (no dependency): `TxRaw { 1: body_bytes }`, `TxBody { 1: repeated Any
 * messages }`, `Any { 1: type_url, 2: value }` and `MsgExecuteContract { 1: sender, 2: contract, 3: msg, 5: funds }`. Unknown fields are skipped
 * by wire type; a malformed buffer throws.
 */

export type Field = { number: number; wire: number; value: bigint | Uint8Array }

const readVarint = (bytes: Uint8Array, start: number): { value: bigint; next: number } => {
  let value = 0n
  let shift = 0n
  let index = start
  for (;;) {
    if (index >= bytes.length || shift > 63n) throw new Error('protobuf: bad varint')
    const byte = bytes[index++]
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, next: index }
    shift += 7n
  }
}

export const fields = (bytes: Uint8Array): Field[] => {
  const out: Field[] = []
  let index = 0
  while (index < bytes.length) {
    const key = readVarint(bytes, index)
    index = key.next
    const number = Number(key.value >> 3n)
    const wire = Number(key.value & 7n)
    if (number < 1) throw new Error('protobuf: bad field number')
    if (wire === 0) {
      const varint = readVarint(bytes, index)
      out.push({ number, wire, value: varint.value })
      index = varint.next
    } else if (wire === 2) {
      const length = readVarint(bytes, index)
      const end = length.next + Number(length.value)
      if (length.value > BigInt(bytes.length) || end > bytes.length) throw new Error('protobuf: length past the end')
      out.push({ number, wire, value: bytes.subarray(length.next, end) })
      index = end
    } else if (wire === 1) {
      if (index + 8 > bytes.length) throw new Error('protobuf: truncated fixed64')
      out.push({ number, wire, value: bytes.subarray(index, index + 8) })
      index += 8
    } else if (wire === 5) {
      if (index + 4 > bytes.length) throw new Error('protobuf: truncated fixed32')
      out.push({ number, wire, value: bytes.subarray(index, index + 4) })
      index += 4
    } else {
      throw new Error('protobuf: unsupported wire type')
    }
  }
  return out
}

const bytesOf = (list: Field[], number: number): Uint8Array[] =>
  list.filter(field => field.number === number && field.wire === 2).map(field => field.value as Uint8Array)

const text = (value: Uint8Array | undefined): string => (value ? Buffer.from(value).toString('utf8') : '')

export type ExecuteContract = { sender: string; contract: string; msg: Uint8Array; funds: Array<{ denom: string; amount: string }> }

export const MSG_EXECUTE_CONTRACT = '/cosmwasm.wasm.v1.MsgExecuteContract'

/** Every message of a raw transaction as `(type_url, value)`. */
export const txMessages = (raw: Uint8Array): Array<{ typeUrl: string; value: Uint8Array }> => {
  const body = bytesOf(fields(raw), 1)[0]
  if (!body) return []
  return bytesOf(fields(body), 1).map(any => {
    const parts = fields(any)
    return { typeUrl: text(bytesOf(parts, 1)[0]), value: bytesOf(parts, 2)[0] ?? new Uint8Array(0) }
  })
}

export const decodeExecuteContract = (value: Uint8Array): ExecuteContract => {
  const parts = fields(value)
  return {
    sender: text(bytesOf(parts, 1)[0]),
    contract: text(bytesOf(parts, 2)[0]),
    msg: bytesOf(parts, 3)[0] ?? new Uint8Array(0),
    funds: bytesOf(parts, 5).map(coin => {
      const coinFields = fields(coin)
      return { denom: text(bytesOf(coinFields, 1)[0]), amount: text(bytesOf(coinFields, 2)[0]) }
    }),
  }
}

// ------------------------------------------------------------------------------------------- encoder (tests and fixtures)

const varint = (value: number | bigint): Uint8Array => {
  let rest = BigInt(value)
  const out: number[] = []
  do {
    let byte = Number(rest & 0x7fn)
    rest >>= 7n
    if (rest > 0n) byte |= 0x80
    out.push(byte)
  } while (rest > 0n)
  return Uint8Array.from(out)
}

export const lengthField = (number: number, value: Uint8Array | string): Uint8Array => {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes])
}

export const varintField = (number: number, value: number | bigint): Uint8Array => Buffer.concat([varint(number << 3), varint(value)])

/** A raw transaction with the given `MsgExecuteContract`s (and any other `Any`s), auth info and one signature of filler bytes. */
export const encodeTx = (messages: Array<{ typeUrl: string; value: Uint8Array }>, memo = ''): Uint8Array => {
  const body = Buffer.concat([...messages.map(message => lengthField(1, Buffer.concat([lengthField(1, message.typeUrl), lengthField(2, message.value)]))),
    ...(memo ? [lengthField(2, memo)] : [])])
  return Buffer.concat([lengthField(1, body), lengthField(2, new Uint8Array([0x12, 0x00])), lengthField(3, new Uint8Array(64).fill(7))])
}

export const encodeExecuteContract = (message: ExecuteContract): Uint8Array => Buffer.concat([
  lengthField(1, message.sender), lengthField(2, message.contract), lengthField(3, message.msg),
  ...message.funds.map(coin => lengthField(5, Buffer.concat([lengthField(1, coin.denom), lengthField(2, coin.amount)]))),
])
