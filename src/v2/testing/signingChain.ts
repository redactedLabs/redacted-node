/**
 * Test helper: what every fake signing client of the relayer answers besides a
 * test's own methods: the network its status reports (read fresh before every
 * signature and at start, relayer.ts) and the signer's account (number and
 * sequence, read from the primary right before signing). Spread it first, so a
 * test can override either.
 */
export const TEST_CHAIN_ID = 'thorchain-1'

export const signingChain = (network = TEST_CHAIN_ID, account = { accountNumber: 44, sequence: 7 }) => ({
  getCometClient: () => ({ status: async () => ({ nodeInfo: { network } }) }),
  async getSequence() { return account },
  async getChainId() { return network },
})
