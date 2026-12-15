import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const tracked = execFileSync("git", ["ls-files", "*.zkey", "*.wasm"], {
  encoding: "utf8",
})
  .trim()
  .split("\n")
  .filter(Boolean);

if (tracked.length > 0) {
  console.error(
    `Unmanifested proving artifacts must not be tracked by the backend:\n${tracked.join("\n")}`
  );
  process.exit(1);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
if (pkg.scripts?.["start-indexer"] !== "npx ts-node src/v2/run-indexer.ts") {
  console.error("The default indexer entrypoint must be the address-free indexer.");
  process.exit(1);
}

// The dormant V1 code (account-linking API and relayer, collector, stealth
// encryption, blacklist monitor, legacy indexer) was removed from this tree
// (audit relayer-node run-1). It must not come back, nor be started or imported.
const removedLegacyPaths = [
  "src/api", "src/collector", "src/indexer.ts", "src/monitor-blacklist.ts", "src/test.ts", "blacklist.txt",
  "src/lib/utils.ts", "src/lib/types.ts", "src/lib/msg_deposit", "src/lib/ozone.ts", "src/lib/queries.ts", "src/lib/radis.ts",
  "src/lib/serviceAuth.ts",
];
const returned = [
  ...removedLegacyPaths.filter((legacy) => existsSync(legacy)),
  ...execFileSync("git", ["ls-files", "--", ...removedLegacyPaths], { encoding: "utf8" }).split("\n").filter(Boolean),
];
if (returned.length > 0) {
  console.error(`The removed V1 code must not return: ${returned[0]}`);
  process.exit(1);
}
const legacyScript = Object.entries(pkg.scripts ?? {}).find(([, command]) =>
  /legacy-v1|src\/indexer\.ts|monitor-blacklist|src\/test\.ts|src\/collector\/|src\/api\/|src\/lib\/(?!prisma)/.test(command));
if (legacyScript) {
  console.error(`package.json script ${legacyScript[0]} starts removed V1 code.`);
  process.exit(1);
}

const api = readFileSync("src/api.ts", "utf8");
const forbiddenLegacyMounts = [
  "./api/api",
  "./collector/api",
  "src/api/api",
  "src/collector/api",
];
for (const legacyMount of forbiddenLegacyMounts) {
  if (api.includes(legacyMount)) {
    console.error(`Production API imports a legacy account-linking path: ${legacyMount}`);
    process.exit(1);
  }
}
if (api.indexOf("await mountV2RecoveryApi()") > api.indexOf("httpServer.listen")) {
  console.error("The API must attest the deployment and mount its routes before it starts listening.");
  process.exit(1);
}

const indexer = readFileSync("src/v2/run-indexer.ts", "utf8");
for (const [file, source] of [["src/api.ts", api], ["src/v2/run-indexer.ts", indexer]]) {
  if (/process\.env\.RPC\b/.test(source) || /process\.env\.GAS_PRICE\b/.test(source)) {
    console.error(`${file} must not fall back to legacy RPC or gas-price variables.`);
    process.exit(1);
  }
}

// .env.example is the production template. The V1 file of the same name (removed, see above) held a committed
// relayer signing key and the stealth-encryption salts: none of its variables may come back under it.
const productionEnv = readFileSync(".env.example", "utf8");
const forbiddenProductionVariables = [
  "IV_SALT",
  "KEY_SALT",
  "RELAYER_KEY",
  "RELAYER_KEYS",
  "RUJIRA_API_KEY",
  "START_HEIGHT",
];
for (const variable of forbiddenProductionVariables) {
  if (new RegExp(`^${variable}=`, "m").test(productionEnv)) {
    console.error(`.env.example contains legacy account-linking variable ${variable}.`);
    process.exit(1);
  }
}
if (!/^DATABASE_URL=.*redacted_production/m.test(productionEnv)) {
  console.error(".env.example must point at an explicitly dedicated production database.");
  process.exit(1);
}

console.log("Release artifacts and production entrypoints are fail-closed.");
