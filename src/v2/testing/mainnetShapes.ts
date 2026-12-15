import { TxEvent } from '../screening/fundingSources'

/**
 * Transactions of THORChain mainnet (thorchain-1) of 9.11.2026 as the chain's public API serves them, trimmed for tests
 * (mainnetShapes.test.ts): the events of each transaction and of one block, in the chain's order and with its own addresses, heights
 * and amounts, and each transaction's messages to the proxy with their proofs and signatures cut to a few characters. Nothing here is
 * off-chain data.
 *
 * - FUND_28605009: the Reserve funds a Spending account with 740 btc-btc (`[verify, fund]`).
 * - BORROW_28605011: that account's call to Rujira's credit accounts (Ghost lending): the registry creates the account's own credit
 *   account contract, the call sends 738 btc-btc there as collateral, the registry borrows 17315492 USDC from the Ghost vault into the
 *   credit account, and the credit account pays it to the Spending account. The same contract takes the collateral and pays the loan.
 * - SWAP_28605842 and BLOCK_28605842: a funding of 2 RUNE and the account's swap of 1 RUNE to ETH.AAVE in one transaction
 *   (`[verify, fund, account_call]`), and what the block's own events (EndBlock) say of it: the swap's record, THORChain's payout of
 *   452145 AAVE, and the affiliate fee of 1356 AAVE taken from the account. POOLS_28605842: the depths of three pools at that height.
 */
export type MainnetTx = { height: number; index: number; hash: string; events: TxEvent[]; messages?: Array<{ contract: string; msg: unknown }> }

export const PROXY = 'thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r'
export const ACCOUNT = 'thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm'
export const RELAYER = 'thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2'
export const VERIFIER = 'thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk'
/** Rujira's credit registry, the account's own credit account (created in BORROW_28605011) and the Ghost vault that lends USDC. */
export const CREDIT_REGISTRY = 'thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt'
export const CREDIT_ACCOUNT = 'thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x'
export const GHOST_VAULT_USDC = 'thor1hs6wzyk4tf25ujd7lu07hhnkj4tl38m3wpp6qqw50y5r3e3x7zksnvj3qr'
export const USDC = 'eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
export const AAVE = 'eth-aave-0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9'

/** `/thorchain/pools?height=28605842`: the asset and RUNE sides in base units. ETH.AAVE holds 20,477 RUNE. */
export const POOLS_28605842 = [
  { asset: 'BTC.BTC', status: 'Available', balanceAsset: 18287148137n, balanceRune: 2312474982808808n },
  { asset: 'ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48', status: 'Available', balanceAsset: 223637474770842n, balanceRune: 374590123858902n },
  { asset: 'ETH.AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9', status: 'Available', balanceAsset: 9267416173n, balanceRune: 2047705294387n },
]

const events = (list: Array<[string, Array<[string, string]>]>): TxEvent[] =>
  list.map(([type, attributes]) => ({ type, attributes: attributes.map(([key, value]) => ({ key, value })) }))

export const FUND_28605009: MainnetTx = {
  height: 28605009, index: 9, hash: '26E7829EE952CA7B79206CF1FD3B4E7AE4A07A0CE5ECD649DDFBA537BE003D2F',
  events: events([
    ["tx", [["fee", "0rune"], ["fee_payer", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"]]],
    ["tx", [["acc_seq", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2/301"]]],
    ["message", [["action", "/cosmwasm.wasm.v1.MsgExecuteContract"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["module", "wasm"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["msg_index", "0"]]],
    ["wasm", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["verified", "257"], ["receipt", "0922e1f506292e932b42f2c784dc600444c05c37be2b8a76e00e4fd72eb8228e"], ["consumer", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["expiry_height", "28605609"], ["msg_index", "0"]]],
    ["message", [["action", "/cosmwasm.wasm.v1.MsgExecuteContract"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["module", "wasm"], ["msg_index", "1"]]],
    ["coin_spent", [["spender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["amount", "1000000rune"], ["msg_index", "1"]]],
    ["coin_received", [["receiver", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "1000000rune"], ["msg_index", "1"]]],
    ["transfer", [["recipient", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["amount", "1000000rune"], ["msg_index", "1"]]],
    ["execute", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["msg_index", "1"]]],
    ["wasm", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["action", "fund"], ["msg_index", "1"]]],
    ["wasm-hops_note", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["index", "58"], ["cm", "7940a596d9c5807692e065953b96fab73c15f1a1fa529328bfacb939ed507ebe"], ["root", "47482a2f71db55480749ba313cd98cba33ef9d3d6c98ea2ccdcc4f691580f590"], ["root_seq", "59"], ["origin", "change"], ["stmt", "1"], ["nf_a", "e7a3afdd26bdb668fd3620b9f41bb9651ecc2d85b82cd78c30ae791358e9a1e7"], ["out_amount", "740"], ["msg_index", "1"]]],
    ["wasm-hops_account", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["safe_vk", "85d784d86b0105185c2521d7231e4d68be43b6f6c58b3e2e653c706a893e083e"], ["nonce", "0"], ["msg_index", "1"]]],
    ["wasm-hops_spend", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["kind", "fund"], ["stmt", "1"], ["nullifiers", "e7a3afdd26bdb668fd3620b9f41bb9651ecc2d85b82cd78c30ae791358e9a1e7"], ["cm_out", "7940a596d9c5807692e065953b96fab73c15f1a1fa529328bfacb939ed507ebe"], ["denom", "btc-btc"], ["amount", "740"], ["recipient", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["lane", "instant"], ["consent", "create"], ["msg_index", "1"]]],
    ["execute", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["msg_index", "1"]]],
    ["wasm", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["consumed", "0922e1f506292e932b42f2c784dc600444c05c37be2b8a76e00e4fd72eb8228e"], ["msg_index", "1"]]],
    ["instantiate", [["_contract_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["code_id", "202"], ["msg_index", "1"]]],
    ["wasm", [["_contract_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["action", "instantiate_sub_wallet_v2"], ["msg_index", "1"]]],
    ["coin_spent", [["spender", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "1000000rune"], ["msg_index", "1"]]],
    ["coin_received", [["receiver", "thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt"], ["amount", "1000000rune"], ["msg_index", "1"]]],
    ["transfer", [["recipient", "thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt"], ["sender", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "1000000rune"], ["msg_index", "1"]]],
    ["coin_spent", [["spender", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "740btc-btc"], ["msg_index", "1"]]],
    ["coin_received", [["receiver", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["amount", "740btc-btc"], ["msg_index", "1"]]],
    ["transfer", [["recipient", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["sender", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "740btc-btc"], ["msg_index", "1"]]],
  ]),
}

export const BORROW_28605011: MainnetTx = {
  height: 28605011, index: 4, hash: 'C3B2BD1651DE3661F96A891D657700CA47C4D2CFC319EB3F92DF79D83B218832',
  messages: [
    {"contract": "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r", "msg": {"account_call": {"account": "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm", "nonce": 0, "key": "full", "calls": [{"wasm_execute": {"contract_addr": "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt", "msg": "eyJjcmVhdGUiOnsi", "funds": []}}, {"bank_send": {"to_address": "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x", "amount": [{"denom": "btc-btc", "amount": "738"}]}}, {"wasm_execute": {"contract_addr": "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt", "msg": "eyJhY2NvdW50Ijp7", "funds": []}}], "relayer_fee": null, "fee_authorization": null, "expiry_height": 28605427, "signature": "eKa0tgyq417dVOBx"}}},
  ],
  events: events([
    ["tx", [["fee", "0rune"], ["fee_payer", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"]]],
    ["tx", [["acc_seq", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2/302"]]],
    ["message", [["action", "/cosmwasm.wasm.v1.MsgExecuteContract"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["module", "wasm"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["msg_index", "0"]]],
    ["wasm", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["action", "account_call"], ["msg_index", "0"]]],
    ["wasm-hops_account_call", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["nonce", "1"], ["key", "full"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["wasm", [["_contract_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["action", "execute_plan"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["wasm-rujira-ghost-credit/account.create", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["address", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["owner", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["instantiate", [["_contract_address", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["code_id", "69"], ["msg_index", "0"]]],
    ["coin_spent", [["amount", "738btc-btc"], ["spender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "738btc-btc"], ["receiver", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["msg_index", "0"]]],
    ["transfer", [["amount", "738btc-btc"], ["recipient", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["wasm-rujira-ghost-credit/account.msg", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["address", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["owner", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["wasm-rujira-ghost-credit/account.msg/borrow", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1hs6wzyk4tf25ujd7lu07hhnkj4tl38m3wpp6qqw50y5r3e3x7zksnvj3qr"], ["msg_index", "0"]]],
    ["wasm-rujira-ghost-vault/borrow", [["_contract_address", "thor1hs6wzyk4tf25ujd7lu07hhnkj4tl38m3wpp6qqw50y5r3e3x7zksnvj3qr"], ["amount", "17315492"], ["borrower", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["delegate", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["shares", "15719852.396765719776429892"], ["msg_index", "0"]]],
    ["coin_spent", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["spender", "thor1hs6wzyk4tf25ujd7lu07hhnkj4tl38m3wpp6qqw50y5r3e3x7zksnvj3qr"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["receiver", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["transfer", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["recipient", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["sender", "thor1hs6wzyk4tf25ujd7lu07hhnkj4tl38m3wpp6qqw50y5r3e3x7zksnvj3qr"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "736026x/ghost-vault/eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["receiver", "thor18afpdapfxxlvxcf95a3rd6p0fsw37mnf5tmtf6"], ["msg_index", "0"]]],
    ["coinbase", [["amount", "736026x/ghost-vault/eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["minter", "thor18afpdapfxxlvxcf95a3rd6p0fsw37mnf5tmtf6"], ["msg_index", "0"]]],
    ["coin_spent", [["amount", "736026x/ghost-vault/eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["spender", "thor18afpdapfxxlvxcf95a3rd6p0fsw37mnf5tmtf6"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "736026x/ghost-vault/eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["receiver", "thor1jduxxzpyyvrgzx7zcnl7e5cdj34tnq5jxy00a4wp86szye25dndq575c0y"], ["msg_index", "0"]]],
    ["transfer", [["amount", "736026x/ghost-vault/eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["recipient", "thor1jduxxzpyyvrgzx7zcnl7e5cdj34tnq5jxy00a4wp86szye25dndq575c0y"], ["sender", "thor18afpdapfxxlvxcf95a3rd6p0fsw37mnf5tmtf6"], ["msg_index", "0"]]],
    ["mint", [["amount", "736026x/ghost-vault/eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["mint_to_address", "thor1hs6wzyk4tf25ujd7lu07hhnkj4tl38m3wpp6qqw50y5r3e3x7zksnvj3qr"], ["msg_index", "0"]]],
    ["coin_spent", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["spender", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["receiver", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["msg_index", "0"]]],
    ["transfer", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["recipient", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["sender", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["wasm-rujira-ghost-credit/account.msg/send", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["funds", "eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb4817315492"], ["to_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["sudo", [["_contract_address", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["msg_index", "0"]]],
    ["coin_spent", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["spender", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["receiver", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["transfer", [["amount", "17315492eth-usdc-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"], ["recipient", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["sender", "thor14rn2rh46l5e6vzfwqtewnqmrj725pfjmw7zm28dpj8gqhgq67n4s6pcu0x"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1ekkt8wfls055t7f7yznj07j0s4mtndkq546swutzv2de7sfcxptq27duyt"], ["msg_index", "0"]]],
    ["coin_spent", [["amount", "2btc-btc"], ["spender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
    ["coin_received", [["amount", "2btc-btc"], ["receiver", "thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt"], ["msg_index", "0"]]],
    ["transfer", [["amount", "2btc-btc"], ["recipient", "thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt"], ["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "0"]]],
  ]),
}

export const SWAP_28605842: MainnetTx = {
  height: 28605842, index: 120, hash: '565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668',
  messages: [
    {"contract": "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk", "msg": {"verify": {"vk_id": 257, "public_inputs": "6nDLZ9Pk8FePGybG", "proof": "AQEBAAasqgFmvvAB", "consumer": "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"}}},
    {"contract": "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r", "msg": {"fund": {"nullifiers": ["6865f783650c99472816ae6b5c751c6fd26a9d24057cf835ce326daa84bc883a"], "root": "ea70cb67d3e4f0578f1b26c6d235bd04a109b19ca23636a3501f0543432cc72a", "cm_out": "6334d859a9bcc5c754911d9db812c553ebbcf94f9e517a4f0ddaba80c71b9e38", "hc": "b5a6843982131df28b813cb92e2b48e6c8d133144705a31558e116de9e79fbe9", "account": "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm", "denom": "rune", "amount": "200000000", "create": null, "relayer": "thor1gj3gl059780yt6ykeurym22neypxlwv6qg0plr", "expiry_height": 28606146, "consent": {"nonce": 1, "key": "full", "signature": "QRVAXYrD7dN/bPkB"}}}},
    {"contract": "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r", "msg": {"account_call": {"account": "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm", "nonce": 4, "key": "full", "calls": [{"thorchain_deposit": {"denom": "rune", "asset": {"chain": "THOR", "symbol": "RUNE", "ticker": "RUNE", "secured": false}, "amount": "100000000", "memo": "=:ETH-AAVE:thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm:446281/1/0:redacted:30"}}], "relayer_fee": null, "fee_authorization": null, "expiry_height": 28606181, "signature": "STFkUaeLUq+dU9iQ"}}},
  ],
  events: events([
    ["tx", [["fee", "0rune"], ["fee_payer", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"]]],
    ["tx", [["acc_seq", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2/310"]]],
    ["message", [["action", "/cosmwasm.wasm.v1.MsgExecuteContract"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["module", "wasm"], ["msg_index", "0"]]],
    ["execute", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["msg_index", "0"]]],
    ["wasm", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["verified", "257"], ["receipt", "1a0c7d3f8de7708fcb83740de5393a51ec1f60201b92b5f37165f07911bc1a15"], ["consumer", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["expiry_height", "28606442"], ["msg_index", "0"]]],
    ["message", [["action", "/cosmwasm.wasm.v1.MsgExecuteContract"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["module", "wasm"], ["msg_index", "1"]]],
    ["execute", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["msg_index", "1"]]],
    ["wasm", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["action", "fund"], ["msg_index", "1"]]],
    ["wasm-hops_note", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["index", "63"], ["cm", "6334d859a9bcc5c754911d9db812c553ebbcf94f9e517a4f0ddaba80c71b9e38"], ["root", "43c073d6ccffc79a6d028d6219304a08e0ef30e3a91c8f2f3d02c9d3b1faf4fb"], ["root_seq", "64"], ["origin", "change"], ["stmt", "1"], ["nf_a", "6865f783650c99472816ae6b5c751c6fd26a9d24057cf835ce326daa84bc883a"], ["out_amount", "200000000"], ["msg_index", "1"]]],
    ["wasm-hops_spend", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["kind", "fund"], ["stmt", "1"], ["nullifiers", "6865f783650c99472816ae6b5c751c6fd26a9d24057cf835ce326daa84bc883a"], ["cm_out", "6334d859a9bcc5c754911d9db812c553ebbcf94f9e517a4f0ddaba80c71b9e38"], ["denom", "rune"], ["amount", "200000000"], ["recipient", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["lane", "instant"], ["consent", "owner"], ["msg_index", "1"]]],
    ["execute", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["msg_index", "1"]]],
    ["wasm", [["_contract_address", "thor1rt0jfazppslag7e92f640mwcgn05pz264s2fkcttl9kse0lms03skczyrk"], ["consumed", "1a0c7d3f8de7708fcb83740de5393a51ec1f60201b92b5f37165f07911bc1a15"], ["msg_index", "1"]]],
    ["coin_spent", [["spender", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "200000000rune"], ["msg_index", "1"]]],
    ["coin_received", [["receiver", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["amount", "200000000rune"], ["msg_index", "1"]]],
    ["transfer", [["recipient", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["sender", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["amount", "200000000rune"], ["msg_index", "1"]]],
    ["message", [["action", "/cosmwasm.wasm.v1.MsgExecuteContract"], ["sender", "thor1lfxc7qgue2c5r6l95yeu53ap9ggzk9vlc05nt2"], ["module", "wasm"], ["msg_index", "2"]]],
    ["execute", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["msg_index", "2"]]],
    ["wasm", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["action", "account_call"], ["msg_index", "2"]]],
    ["wasm-hops_account_call", [["_contract_address", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["nonce", "5"], ["key", "full"], ["msg_index", "2"]]],
    ["execute", [["_contract_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
    ["wasm", [["_contract_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["action", "execute_plan"], ["msg_index", "2"]]],
    ["coin_spent", [["amount", "100000000rune"], ["spender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
    ["coin_received", [["amount", "100000000rune"], ["receiver", "thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0"], ["msg_index", "2"]]],
    ["transfer", [["amount", "100000000rune"], ["recipient", "thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0"], ["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
    ["coin_spent", [["amount", "135000rune"], ["spender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
    ["coin_received", [["amount", "135000rune"], ["receiver", "thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt"], ["msg_index", "2"]]],
    ["transfer", [["amount", "135000rune"], ["recipient", "thor15qymde6pkjxl2c068lk2gq0c7rcps4mckd3ngzwgy5n2mx6ms6mq3xntrt"], ["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
    ["coin_spent", [["amount", "15000rune"], ["spender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
    ["coin_received", [["amount", "15000rune"], ["receiver", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["msg_index", "2"]]],
    ["transfer", [["amount", "15000rune"], ["recipient", "thor1nkj6v0fcmx32p5m6q85ufwv8y2zwupx2tsdmk4yh4ghtkjq2na7s5qat8r"], ["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["msg_index", "2"]]],
  ]),
}

export const BLOCK_28605842: TxEvent[] = events([
  ["swap", [["pool", "ETH.AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["swap_target", "446281"], ["swap_slip", "10"], ["liquidity_fee", "452"], ["liquidity_fee_in_rune", "99873"], ["emit_asset", "452145 ETH-AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["streaming_swap_quantity", "1"], ["streaming_swap_count", "1"], ["pool_slip", "0"], ["stable_reserve", "false"], ["id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["chain", "THOR"], ["from", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["to", "thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0"], ["coin", "100000000 THOR.RUNE"], ["memo", "=:ETH-AAVE:thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm:446281/1/0:redacted:30"], ["mode", "EndBlock"]]],
  ["affiliate_fee", [["tx_id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["memo", "=:ETH-AAVE:thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm:446281/1/0:redacted:30"], ["thorname", "redacted"], ["rune_address", "thor1hk9ksjxwey8s9jqhxpyd030ffq2laju29sdzfh"], ["asset", "ETH-AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["gross_amount", "452145"], ["fee_bps", "30"], ["fee_amount", "1356"], ["mode", "EndBlock"]]],
  ["coin_received", [["receiver", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["amount", "452145eth-aave-0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9"], ["mode", "EndBlock"]]],
  ["transfer", [["recipient", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["sender", "thor1v8ppstuf6e3x0r4glqc68d5jqcs2tf38cg2q6y"], ["amount", "452145eth-aave-0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9"], ["mode", "EndBlock"]]],
  ["secured_asset_deposit", [["amount", "452145"], ["asset", "ETH-AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["rune_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["asset_address", ""], ["tx_id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["mode", "EndBlock"]]],
  ["outbound", [["in_tx_id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["id", "0000000000000000000000000000000000000000000000000000000000000000"], ["chain", "THOR"], ["from", "thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0"], ["to", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["coin", "452145 ETH-AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["memo", "OUT:565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["mode", "EndBlock"]]],
  ["coin_spent", [["spender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["amount", "1356eth-aave-0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9"], ["mode", "EndBlock"]]],
  ["transfer", [["recipient", "thor1v8ppstuf6e3x0r4glqc68d5jqcs2tf38cg2q6y"], ["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["amount", "1356eth-aave-0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9"], ["mode", "EndBlock"]]],
  ["message", [["sender", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["mode", "EndBlock"]]],
  ["secured_asset_withdraw", [["amount", "1356"], ["asset", "ETH-AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["rune_address", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["asset_address", ""], ["tx_id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["mode", "EndBlock"]]],
  ["swap", [["pool", "ETH.AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["swap_target", "0"], ["swap_slip", "10"], ["liquidity_fee", "299"], ["liquidity_fee_in_rune", "299"], ["emit_asset", "299319 THOR.RUNE"], ["streaming_swap_quantity", "1"], ["streaming_swap_count", "1"], ["pool_slip", "0"], ["stable_reserve", "false"], ["id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["chain", "THOR"], ["from", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["to", "thor1zfw5xe9gqjfzsl2tvmwccs4g2gdfucyuulhql50ytlsu4meg3jksmz78cm"], ["coin", "1356 ETH-AAVE-0X7FC66500C84A76AD7E9C93437BFC5AC33E2DDAE9"], ["memo", "=:THOR.RUNE:thor1hk9ksjxwey8s9jqhxpyd030ffq2laju29sdzfh:0:redacted:0"], ["mode", "EndBlock"]]],
  ["outbound", [["in_tx_id", "565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["id", "0000000000000000000000000000000000000000000000000000000000000000"], ["chain", "THOR"], ["from", "thor1g98cy3n9mmjrpn0sxmn63lztelera37n8n67c0"], ["to", "thor1hk9ksjxwey8s9jqhxpyd030ffq2laju29sdzfh"], ["coin", "299319 THOR.RUNE"], ["memo", "OUT:565F8D56F30D2AF74F42C233567029CE30254890BFF09114285B3411D5193668"], ["mode", "EndBlock"]]],
])
