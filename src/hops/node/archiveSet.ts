/** What is wrong with a set of archive RPCs under the trust rule of VERIFY2 L3 (as the own-funds RPC, indexMode.ts), if anything. */
export type ArchiveSetProblem = 'none' | 'twice' | 'one_not_own' | 'own_with_many' | 'same_host'

/**
 * The trust rule of archive RPCs, shared by `hops-cli reindex-account` and the node's own backfill (HOPS_OWN_FUNDS_ARCHIVE_RPCS): one
 * archive only as the operator's own, two or more on different hosts (every answer must agree), never one named twice. One archive of
 * someone else would decide alone which of the account's old money is own and skip the admission window.
 */
export const archiveSetProblem = (archives: readonly string[], ownArchive: boolean | undefined): ArchiveSetProblem | undefined => {
  if (archives.length === 0) return 'none'
  if (new Set(archives).size !== archives.length) return 'twice'
  if (archives.length === 1 && ownArchive !== true) return 'one_not_own'
  if (archives.length > 1 && ownArchive === true) return 'own_with_many'
  const hosts = archives.map(url => { try { return new URL(url).hostname.toLowerCase() } catch (_error) { return url } })
  if (new Set(hosts).size !== hosts.length) return 'same_host'
  return undefined
}
