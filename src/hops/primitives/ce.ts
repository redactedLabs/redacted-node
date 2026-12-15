import { bigEndian, concatBytes, MAX_U128, MAX_U64, utf8 } from './bytes'

/**
 * The canonical encoding CE (spec §2.2), identical to today's `redacted_protocol_v2::CanonicalEncoder` plus `u8` and
 * `b32`:
 *
 *   u8, u16, u32, u64, u128   big-endian, fixed width
 *   b32(x)                    exactly 32 raw bytes, no length
 *   bytes(x)                  u32(len(x)) ‖ x
 *   str(s)                    bytes(UTF-8(s))
 *   coins(list)               u32(n) ‖ (str(denom) ‖ u128(amount))*, sorted by denomination, unique, non-zero
 *
 * Every method checks its range and throws instead of truncating.
 */
export class CE {
  private readonly parts: Uint8Array[] = []

  u8(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new Error('CE u8 out of range')
    this.parts.push(Uint8Array.of(value))
    return this
  }

  u16(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new Error('CE u16 out of range')
    this.parts.push(Uint8Array.of(value >>> 8, value & 0xff))
    return this
  }

  u32(value: number): this {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error('CE u32 out of range')
    this.parts.push(Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff))
    return this
  }

  u64(value: number | bigint): this {
    const big = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : -1n
    if (big < 0n || big > MAX_U64) throw new Error('CE u64 out of range')
    this.parts.push(bigEndian(big, 8))
    return this
  }

  u128(value: bigint | string): this {
    const big = typeof value === 'bigint' ? value : /^(0|[1-9]\d{0,38})$/.test(value) ? BigInt(value) : -1n
    if (big < 0n || big > MAX_U128) throw new Error('CE u128 out of range')
    this.parts.push(bigEndian(big, 16))
    return this
  }

  b32(value: Uint8Array): this {
    if (!(value instanceof Uint8Array) || value.length !== 32) throw new Error('CE b32 needs exactly 32 bytes')
    this.parts.push(Uint8Array.from(value))
    return this
  }

  bytes(value: Uint8Array): this {
    if (value.length > 0xffffffff) throw new Error('CE bytes too long')
    this.u32(value.length)
    this.parts.push(Uint8Array.from(value))
    return this
  }

  str(value: string): this {
    if (typeof value !== 'string') throw new Error('CE str needs a string')
    return this.bytes(utf8(value))
  }

  /** `u32(n) ‖ (str(denom) ‖ u128(amount))*`: the list must already be canonical (sorted by denomination bytes, unique, non-zero). */
  coins(list: ReadonlyArray<{ denom: string; amount: bigint | string }>): this {
    assertCanonicalCoins(list)
    this.u32(list.length)
    for (const coin of list) this.str(coin.denom).u128(coin.amount)
    return this
  }

  /** Raw bytes appended verbatim (only where a field is defined as a raw concatenation). */
  raw(value: Uint8Array): this {
    this.parts.push(Uint8Array.from(value))
    return this
  }

  finish(): Uint8Array {
    return concatBytes(...this.parts)
  }
}

/** Compares two strings by their UTF-8 bytes (the contract's `String` order). */
export const compareUtf8 = (left: string, right: string): number => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))

/** Sorted by denomination bytes, unique, every amount non-zero. */
export const isCanonicalCoins = (list: ReadonlyArray<{ denom: string; amount: bigint | string }>): boolean => {
  for (let index = 0; index < list.length; index++) {
    const amount = typeof list[index].amount === 'bigint' ? list[index].amount as bigint
      : /^(0|[1-9]\d{0,38})$/.test(list[index].amount as string) ? BigInt(list[index].amount as string) : -1n
    if (amount <= 0n || amount > MAX_U128) return false
    if (index > 0 && compareUtf8(list[index - 1].denom, list[index].denom) >= 0) return false
  }
  return true
}

const assertCanonicalCoins = (list: ReadonlyArray<{ denom: string; amount: bigint | string }>): void => {
  if (!isCanonicalCoins(list)) throw new Error('CE coins must be sorted, unique and non-zero')
}
