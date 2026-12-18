# HODLAR Direct

HODLAR is an 18-decimal, transferable claim on HOLLAR. The vault accrues the fixed rate, holds the treasury's BIL position and manages the other strategies. The board controls its agent through a manager multisig. A separate watcher can stop deposits, claims or management independently.

**Review build.** No production addresses for the new contracts or council, approved launch economics, signing keys or live mandate are included. See [the BIL-first launch proposal and rehearsal](LAUNCH.md).

## Build and test

Run from the repository root with Foundry v1.5.1 and Node 22.13 or later. This profile uses solc 0.8.28, London, IR and 200 optimizer runs, with separate output and cache directories. The operations tools load the compiled vault ABI.

```sh
git submodule update --init --depth 1 \
  bil-vault/lib/forge-std bil-vault/lib/openzeppelin-contracts \
  bil-vault/lib/openzeppelin-contracts-v5 \
  bil-vault/lib/openzeppelin-contracts-upgradeable-v5 looper/lib/solady
export FOUNDRY_PROFILE=hodlar
forge fmt --check hodlar-direct/src hodlar-direct/test hodlar-direct/script
forge test -vv
forge build --sizes --skip test script
cd hodlar-direct/ops
npm ci --ignore-scripts
npm test
```

**Try the board** with `npm run preview` from `hodlar-direct/ops` after the build above. Open [127.0.0.1:8787](http://127.0.0.1:8787), review the example proposal and change the automatic flags on the Strategy tab. Preview mode uses a synthetic portfolio and disables transaction export. It reads no RPC, bot checkpoint or key.

**Shared testnet.** The [Lark 0 dashboard](https://hodlar.lark.hydration.cloud) follows the vault deployed at block 27631. Its unsigned observers use finalized blocks and public test settings. The view lags the best head by several blocks and marks snapshots older than 90 seconds as stale. The hosted board validates drafts and exports unsigned calls. Verify the testnet genesis in the signing app because Lark and mainnet share chain ID 222222.

The Lark manager ranks eligible actions using DeepSeek V4.1 Flash via OpenRouter. For executable proposals the model receives portfolio metrics and eligible rules only when the on-chain mandate matches, management is enabled and at least one action qualifies. The public draft editor cannot trigger inference. The pauser runs independently of the model. Both observers share the dashboard container and have no signing credentials.

The board can also recommend supplying idle USDC and USDT through the matching HOLLAR pools into HUSDC and HUSDT in strategy 2. This advisory review sends a static objective and strategy description to the model. Eligibility, balances and amounts are calculated locally from finalized snapshots. The board requires fresh, clear observers, an open vault, no facilitator debt and enough HOLLAR plus mint capacity to cover the queue. A recommendation carries no transaction or authority. The model can abstain. A provider failure leaves a clearly labeled local suggestion. The board still needs to check live pool quotes and approve any action.

**Lark test manager.** Referendum 491 gave the public development account Alice a separate manager role. Anyone using Alice can manage the vault on this fork. The existing multisig and its mandate remain separate. Use disposable test funds only.

At vault sequence 32 the [PRIME proposal](ops/lark/prime.mjs) takes priority over advisory allocations. The board simulates a single 1,000 USDC swap into PRIME, held in the vault without leverage. The minimum updates with the execution-time oracle. The displayed entry cost compares marked values and excludes transaction fees. The observers allow only the exact proposed operation hash for Alice. That filter raises alerts and does not constrain the manager role on chain.

1. Choose **Review Alice’s call → Open in Hydration** on the [board](https://hodlar.lark.hydration.cloud/). The [Hydration preview](https://github.com/galacticcouncil/hydration-ui/pull/4237) opens Submit Transaction on Lark 0. Only the call hash travels in the URL fragment. Copy SCALE and JSON export remain available.
2. Connect Alice’s native signing account and choose **Review transaction**. Verify the three calls inside `utility.batchAll`. The first adopts the mandate, the second executes the spot swap and the last clears the mandate. The batch is atomic. Alice retains the manager role.
3. **Sign Transaction** requests approval from the wallet. Opening the link and reviewing the call leave it unsigned. The 15-minute swap deadline applies even if the native transaction has a longer lifetime.

**Compose a batch.** On the Lark board select USDC, USDT, PRIME, an hToken or the PRIME loop under **Capital allocation**. Choose an action, enter an amount and select **Add to batch**. Repeat for up to eight actions, then **Simulate batch**. The server expands the [typed actions](ops/lark/batch.mjs) into vault operations and rehearses the exact `utility.batchAll` bytes as Alice. **Copy call and open Hydration** copies the call for pasting into Submit Transaction. Compare the hash there before signing.

Composed batches call `execute` directly and have no expiry. They rely on Alice's manager role, the oracle floors and fixed amounts. The observers flag them as unexpected because they permit only the single PRIME order above. A batch holds one loop action. Opening a loop transfers 50 HDX from Alice for solver callbacks, since a loop without fees stops before its first borrow. A successful simulation covers the first borrow or sale only. The solver completes the remaining steps. Very small amounts left by the rehearsal margins stay in the vault or strategy account.

The board keeps simulated calls in memory and exposes a read-only lookup at `GET /api/prime/<call hash>` to the preview. Both observers must still be healthy and the proposal eligible. A sequence change or restart invalidates earlier links. Return to the board for a fresh review if verification fails. The multisig still uses its separate approval workflow.

**Current APY** weights each strategy's annual rate by its share of NAV, from [yields.mjs](ops/lark/yields.mjs). BIL uses the trailing seven-day growth of its Lark exchange rate. PRIME earns its mainnet price growth over the last seven days, because the Lark oracle is frozen at the fork. The loop earns that rate plus the aPRIME supply rate on its collateral and pays the HOLLAR borrow rate on its debt, divided by its equity. HUSDC and HUSDT earn the LP reserve supply rate plus the pool's aUSDC or aUSDT share at that stable's supply rate. Pool fees and incentives are excluded. Idle stables and HOLLAR earn nothing. **Effective APY** adds the net result of every swap, liquidity change and loop fill in the last 365 days, each marked against the oracle at its block, as a share of NAV. Entry costs lower it and favourable exits, such as HOLLAR from an imbalanced pool, raise it. The APY margin compares effective APY with the compounded holder rate, `exp(fixedAPRbps / 10000) - 1`.

The [Lark BIL maturity keeper](../bil-vault/keeper/lark0/) runs separately. The BIL value comes from `convertToAssets` at each observed block. When a position matures, the keeper calls `syncMaturities` so yield on remaining active positions can continue accruing. This accounting update is permissionless and requires no HODLAR grant.

The [Lark deposit bot](ops/lark/DEPOSITOR.md) uses an isolated test account to deposit 100–1,000 USDC or USDT every five minutes while capacity and test balances permit.

To reproduce the dashboard image, run these commands from the repository root after compiling the vault.

```sh
rev=$(git rev-parse HEAD)
image="galacticcouncil/hodlar-dashboard:$rev"
docker build --provenance=false --build-arg VCS_REF="$rev" -t "$image" \
  -f hodlar-direct/ops/lark/Dockerfile hodlar-direct
docker run --rm --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m -p 127.0.0.1:8080:8080 "$image"
```

The local image defaults to policy order. For Lark, store the OpenRouter token in the external Swarm secret `hodlar_openrouter_v1`. The [stack](ops/lark/stack.yml) mounts it as `/run/secrets/hodlar_openrouter` and sets `INFERENCE_MODEL`. The manager uses the fixed OpenRouter endpoint, a 30-second timeout and reasoning effort `none`. To disable remote inference, remove the model setting and secret mount. A failed model request suppresses that proposal.

For a Lark release, push the revision tag to Docker Hub. Replace `IMAGE_PLACEHOLDER` with the full image name, tag and `@sha256` digest. Deploy the `hodlar-dashboard` stack and check `/version.txt`, `/healthz`, the model ID and both snapshots in `/api/state`. The two observers resume from their saved state when the state directory survives a restart. A missing or legacy checkpoint requires a rebuild from the deployment block. A fork reset requires checking the new genesis, deployment block hash, proxy code and test identities in [the Lark entry point](ops/lark/server.mjs).

<details>
<summary>Board preview with simulated balances</summary>

![Dashboard showing a fixed USDC tranche proposed for multisig review](docs/board-preview.png)

</details>

With `HYDRATION_RPC` set to an archive EVM HTTP endpoint, Forge also runs the pinned fork test. The [runtime rehearsal](LAUNCH.md#rehearsal) uses a local Hydration chain for precompiles, governance dispatch and bot transactions. Build the full artifacts with `forge build` before running the rehearsal, including the proxy used by the deployment script.

## Contract review map

| Component | Authority and accounting |
| --- | --- |
| [HODLARToken](src/HODLARToken.sol) | ERC-20 with permit. Only the vault mints or burns. Requests escrow shares and claims burn them. |
| [HODLARVault](src/HODLARVault.sol) | UUPS proxy. Active obligations compound continuously at the configured APR. The price is active obligations divided by active shares, initially 1. Queued claims stop earning. |
| [Mandates](src/Mandates.sol) | Roles, three pause bits, policy commitments, operator grants and a sequence for expiring approvals. |
| [Registry](src/Registry.sol) | Linked library. Creates the token and account beacon. Records configuration, virtual collateral and exact automation limits. |
| [Operations](src/Operations.sol) | Linked library. Executes typed operations against configured venues. There is no arbitrary recipient, route or call target in a batch. |
| [StrategyAccount](src/StrategyAccount.sol) and [Trade](src/Trade.sol) | One vault-controlled beacon proxy per isolated market account. Swaps and liquidity operations use configured routes, an oracle floor rounded up and a balance-delta check. |

**Entry and exit.** Allowed non-yielding stables enter at par. Deposits check the total of active and queued obligations against the cap. A HOLLAR deposit pulls at most current facilitator debt. The entry minimum applies to the amount actually deposited after that limit, and `minHodlarOut` protects the depositor. Issuance and requests round down using the unrounded ratio. Any withdrawal worth at least one atomic unit of HOLLAR can be requested, including the remainder after a partial withdrawal. A request records the owner, shares, HOLLAR owed and a fixed claim time. Anyone can submit a claim. Only the owner receives funds. Insufficient bucket room reverts the entire claim, preserving the request for retry.

**Settlement.** Idle HOLLAR pays claims first. The vault mints the shortfall through its own HOLLAR bucket. Permissionless `settle`, deposits and each step of a batch burn idle HOLLAR against outstanding debt. The bucket is the source of truth for debt. A deposit cap does not guarantee immediate exit liquidity.

**Strategies.** ID 0 holds idle assets and BIL, including the redemption queue. ID 1 in the proposal opens a vault-owned PRIME Looper position. It can take multiple intents for funds to return. ID 2 holds the stable-pool LP account. The vault can claim configured market rewards on behalf of an authorized account or sweep allowed loose rewards back to itself. Virtual jsHOLLAR collateral is reserved for later loop accounts. Enabling it requires separate governance action. A removed account can be re-registered. Review its balances, live orders and debt before removal.

| Role | What it can do |
| --- | --- |
| ADMIN | Set terms and strategies, seed, issue at a governance valuation outside public gates, transfer treasury profit, administer ordinary roles and unpause. Profit and backing require off-chain review. |
| UPGRADER | Replace the vault implementation or account beacon implementation. This role administers itself. |
| GUARDIAN | Pause, unpause, rotate pausers, remove operators and revoke managers. |
| PAUSER | Set one or more pause bits. Deposits use 1, claims 2 and batches 4. Requests and settlement remain available. |
| MANAGER | Execute configured batches, adopt policy and assign or revoke operators. A manager can act manually outside agent rules. |
| Operator | Execute only within the granting manager's current scope. Revoking the manager or changing its policy expires its delegations. |

## Run the services

Work in `hodlar-direct/ops`. Create a local deployment record with `vault`, `manager`, `operator` as EVM addresses and `block` as the vault deployment height. The operator must be a dedicated address. The example generator refuses to replace existing files.

```sh
node examples.mjs deploy.local.json
RISK_FILE=state/pauser-risk.json RPC_URL="$PAUSER_RPC" npm run pauser -- --once
RISK_FILE=state/manager-risk.json MANDATE_FILE=state/mandate.json RPC_URL="$MANAGER_RPC" npm run manager -- --once
WS_URL="$HYDRATION_WS" npm run board
```

Omit `--once` to poll continuously. The sample limits, price inventory and permissions are rehearsal inputs. Review each service's configuration independently before enabling it. Give the bots separate hosts or processes, credentials, RPC providers and persistent state. Use `STATE_DIR` per process and give the board read access to the matching `MANAGER_DIR/manager.json` and `PAUSER_DIR/pauser.json`. All default to `state`. Keep one writer per checkpoint and restart after changing files.

The board listens on [127.0.0.1:8787](http://127.0.0.1:8787) by default. Use a private tunnel or an authenticated reverse proxy for remote access. The server serves local files and prepares unsigned transactions. Keep signing keys out of its environment. With a Hydration `WS_URL` the download includes the SCALE inner call and its hash. The signing app supplies the actual multisig signers, threshold, timepoint and weight. Without that URL the board exports EVM calldata only.

### Board workflow

1. **Agree on the mandate.** The Strategy tab edits the policy and each automatic flag. Validate and download it. Review amounts, venue IDs, trigger conditions, cooldowns and the displayed policy hash. The hash is Keccak-256 of UTF-8 compact JSON after strict ordered schema parsing in [policy.mjs](ops/policy.mjs). It covers the chain, vault, manager, operator, title, validity and ordered rules.
2. **Adopt it.** Export `setMandate` and approve it with the manager multisig. Load the same JSON into the manager service and restart it. Any mismatch prevents proposals. Adoption clears previous delegations.
3. **Review a proposal.** The agent checks all conditions and cooldowns, selects an eligible rule and simulates the call. The board reconstructs its bytes and checks the proposal ID, policy, snapshot age, sequence and expiry. Compare the decoded batch and hash in the signing app before approving. The vault rejects a stale sequence, changed policy or expired plan. Changes in market conditions alone do not invalidate already exported bytes. Recheck them at signing.
4. **Optionally delegate.** The sample policy starts entirely manual. After adoption, use Grant scope to approve `setAutomation` separately. It binds the operator to each strategy ID, exact ordered operations including amounts, and cooldown. An automatic flag alone grants nothing. Update both observers' expected caller/action lists before activation. A separate, broader `setOperator` function exists for manual delegation. The board never uses it for the bot.
5. **Stop automation.** Revoke the operator through the multisig or guardian. This remains available during a batch pause. Pausing management stops all batches. Simply stopping the bot leaves its on-chain grant intact.

Amounts and metric thresholds are decimal strings in atomic units. Debt, bucket room, obligations, idle HOLLAR, BIL, position values and health factors use 18 decimals. `idle:0x…` uses that token's decimals and lowercase address. `backingBps` uses basis points. The policy supports exact typed operations from [Types.sol](src/Types.sol), with AND conditions using `gte` and `lte`. Example rules collect matured BIL and swap a fixed stable tranche when debt and inventory permit.

### Inference and signing

Without inference the first eligible rule wins. To rank eligible actions, set `INFERENCE_URL` to a trusted chat-completions endpoint and set `INFERENCE_MODEL`. `INFERENCE_TOKEN` is optional. The endpoint receives portfolio metrics and eligible rules. Its only accepted output is a JSON object with `id` and `reason`. A null ID abstains. Extra fields, an unknown rule, a failed request or a reverted simulation suppress execution. The model cannot set transaction fields.

For a local Ollama server with Qwen3 8B, the following settings let the model load and keep its answer within the 300-token output budget.

```sh
export INFERENCE_URL=http://127.0.0.1:11434/v1/chat/completions
export INFERENCE_MODEL=qwen3:8b
export INFERENCE_TIMEOUT_MS=120000
export INFERENCE_REASONING_EFFORT=none
```

The default timeout is 12,000 ms and the upper bound is 180,000 ms. Leave the optional effort field unset for servers that lack support. If the head changes during selection, the bot withholds the proposal and checks eligibility, permissions and simulation again on the next poll. The original expiry still applies. Use continuous mode for delayed responses.

Both services default to unsigned operation. Only `BROADCAST=yes` in the relevant process enables signing, with `OPERATOR_KEY` for the manager bot or `PAUSER_KEY` for the watcher. Inject a dedicated, funded key from a secret store. The manager multisig never supplies a key. The services check signer roles and require the expected receipt event. A nonempty `DISABLE_AUTOMATION` also disables the operator signer. The bot checks market conditions off chain. A compromised operator could still execute its granted batches at permitted intervals while those conditions are false.

### Independent monitoring and incident response

[observe.mjs](ops/observe.mjs) pins valuation reads to each observed block. It values loose inventory, market collateral less borrowing and virtual collateral, Looper NAV and BIL shares including unsettled requests and claimable HOLLAR. Net value deducts facilitator debt. Loss checks compare changes in surplus after liabilities. The inventory assumes eight-decimal USD prices and HOLLAR at par. Exclude market receipts already counted as collateral from loose inventory. Reassess feeds, non-collateral balances, incentives and accounting before adding any venue.

The pauser checks stable pegs, debt, health, backing, caller/action permissions, rolling losses and operation counts. Multiple batches in one block trigger a management pause because only end-of-block storage is visible. A stopped service, stale RPC or failed transaction cannot protect the vault. Monitor checkpoint age, errors, incident logs, receipts and signer balances independently.

**Valuation failures.** The observer records the first failure time, consecutive attempts and latest error in `blind`. The pauser requests a deposit and batch pause once both `blindAttempts` (default 3) and `blindSeconds` (default 30) are reached. It skips any bit held after an unpause. It retries the same block. Once it has acted on a streak it respects any unpause until a valuation succeeds. One successful valuation resets the streak.

**Incident recovery.** Only a guardian or admin can unpause. Each cleared bit stays held for the reasons active in that block until those reasons clear. This includes governance unpauses such as activation. The board shows these holds. A new reason or a returning one can pause again. A manager can still review, simulate and export corrective proposals while risk flags are active. The board shows the flags with the proposal and export. The manager bot never sends automatically during a flag. A batch pause still blocks proposals and execution, so review the incident and grants before lifting it.

**Reorgs.** The observers retain a finalized checkpoint and a record of each later block with the BIL queue, cooldowns, rolling history and recent activity. A tip reorg discards the orphaned proposal and snapshot and replays from the newest record still on the canonical chain, or from the checkpoint. Holds and valuation status carry across the replay. A block that changes during observation is retried. Only a fresh start, a legacy state file or a checkpoint no longer on the chain needs the deployment history and a new loss window. Preserve the state directories and review gaps before re-enabling signing.
