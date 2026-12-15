import { equalBytes, fromHex32, toHex } from '../primitives/bytes'
import { C, denom32 } from '../primitives/hash'
import { commitmentOf, nullifierOf, ownerPk, rescueDigest, valueField } from './notes'

/**
 * The proof-free exit's public rules the node checks before it pays gas (spec §6.6.5 with errata E-22, E-29 and E-67), from the
 * opening and the notes an `exit_reveal` publishes anyway.
 *
 * - E-22: each opened note's nullifier is `C_nf(nk ‖ C_nn(rho ‖ cm))` over the `cm` the opening reproduces.
 * - E-29: in Bunker-K, Bunker-P and the rescue build the destination is rescue if the owner set one (`Rd ≠ C_rd(0^32 ‖ hsalt)`),
 *   else home.
 * - E-67 (freeze 3 v2.8; replaces the pins of E-29 and E-31a): outside those modes an exit pays `address` only if `address` locked
 *   every exited note itself (`exit_lock` sent from `address`) or sends the reveal, and a reveal to home is refused for a note the
 *   owner's rescue wallet pinned in an earlier block (`exit_lock` with `hsalt` from the rescue address: the rescue pin under
 *   `Rd = C_rd(addr32(rescue) ‖ hsalt)`). Neither is readable by a query; the node checks them with a dry run of the reveal
 *   (relay.ts, forcedExit.ts).
 */
export type Destination = 'home' | 'rescue'
export type ExitOpeningJson = { a: string; g: string; v: string; rules: string; hd: string; rd: string; nk: string; hsalt: string }
export type ExitNoteJson = { index: number; rho: string; denom: string; amount: string }

/** The nullifiers an exit (or an audit) of these notes spends, in their order (E-22). */
export const exitNullifiers = (opening: ExitOpeningJson, notes: readonly ExitNoteJson[]): string[] => {
  const pk = ownerPk({ a: fromHex32(opening.a), g: fromHex32(opening.g), v: fromHex32(opening.v), rules: fromHex32(opening.rules),
    hd: fromHex32(opening.hd), rd: fromHex32(opening.rd) })
  return notes.map(note => {
    const rho = fromHex32(note.rho)
    const cm = commitmentOf(C('in', pk, rho), valueField(denom32(note.denom), BigInt(note.amount)))
    return toHex(nullifierOf(fromHex32(opening.nk), rho, cm))
  })
}

/** Whether the owner set a rescue address: `Rd ≠ C_rd(0^32 ‖ hsalt)`. */
export const rescueSet = (opening: Pick<ExitOpeningJson, 'rd' | 'hsalt'>): boolean =>
  !equalBytes(fromHex32(opening.rd), rescueDigest(undefined, fromHex32(opening.hsalt)))
