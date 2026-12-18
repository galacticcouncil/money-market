# Draft proposal to seed HODLAR Direct with treasury BIL

Transfer the approved quantity of the treasury's **BIL market receipt, asset 55**, to the paused HODLAR Direct vault. Issue HODLAR directly to the treasury at the valuation approved by governance. Keep deposits, claims and management paused until the transfer, resulting balances, configuration and independent watcher have been verified. Grant the manager multisig its role last.

This is an unsigned proposal template. The first call authorizes exactly the receipt transfer. The second calls `seedBil`, coupling receipt transfer and issuance in a single transaction. It can only seed an empty, fully paused vault once. The seed requires no BIL redemption, market sale or pre-existing facilitator debt. The vault allows one atomic unit of Aave balance rounding. Raw uBIL, asset 550, stays with the treasury.

## Reference valuation

| Item | Hydration block 18,219,963 |
| --- | --- |
| Treasury EVM address | `0x6d6f646c70792f74727372790000000000000000` |
| Market receipt | `0x8184e2f7c477d165772c21f7a2dbbb61a76e7fc4` |
| BIL vault | `0x6a21891db0940491603f3cca0a9f4dba4c6e810c` |
| Receipt balance used for rehearsal | 292,062.753540941449153705 BIL |
| BIL `convertToAssets` quote used for rehearsal | 312,060.067914576613714611 HOLLAR |
| HODLAR issued to treasury at initial price 1 | 312,060.067914576613714611 HODLAR |

The balance and quote can change. Refresh both at a named block before the referendum, document the valuation basis and publish the exact raw integers. The contract uses the approved value. The builder reports the current quote for comparison and never substitutes it silently.

## Decisions for governance

- Confirm the receipt quantity, HOLLAR valuation, asset registry ID, existential deposit, fixed APR, cap on total obligations and minimum entry value. New withdrawal requests use a **48-hour delay** at launch.
- Set the facilitator bucket with reference to downside asset values and HSM liquidity. A request exceeding idle HOLLAR and available mint room must wait in full.
- Select the Root-controlled upgrader, guardian, pauser, board multisig and its signing threshold. Verify the multisig's Hydration EVM address and binding. Specify a distinct operator for any future automatic actions.
- Review every route, price key, LP and Looper parameter in [hydration.mjs](ops/hydration.mjs) against the enactment runtime. Confirm funding for any PRIME opening and HDX fees. Decide on a mandate separately through the board.
- Review the implementations, proxy, linked libraries, deployment and accounting independently. Agree on incident procedures, loss coverage, and a response to a long delay between seed and activation. Accrual begins when the APR is set, even while paused.

[terms.json](ops/test/terms.json) contains **test inputs only**. In particular its 500 bps APR, 500,000 cap, 10,000 facilitator bucket and registry ID 2222 carry no approval. No LST loops, jsHOLLAR mint permissions, HODLAR collateral listing, public trading pools or automatic operator grants are proposed here.

## Deployment and unsigned calls

1. Build from the repository root as in the [runbook](README.md#build-and-test). Confirm the deployment account is allowlisted by Hydration. Set `UPGRADER` and `GUARDIAN` to the approved addresses. Simulate the script with the intended deployment sender. The script deploys the implementation and the strategy-account implementation, and initializes an ERC-1967 proxy in its constructor. Initialization creates the token and beacon with the proxy as owner. Check the linked addresses of Registry and Operations. The deployer receives no role by default.

   ```sh
   FOUNDRY_PROFILE=hodlar forge script hodlar-direct/script/Deploy.s.sol:Deploy \
     --rpc-url "$RPC_URL" --sender "$DEPLOYER" --legacy
   ```

2. Following an authorized deployment, record the deployment block, transaction hashes, implementation bytecode, token, beacon and role grants. Check every venue against [Hydration.sol](script/Hydration.sol). Work in `hodlar-direct/ops`. Create `launch.local.json` using the fields and units in the test terms, replacing all values with approved terms. Add just the six EVM addresses `vault`, `token`, `upgrader`, `guardian`, `manager` and `pauser`. Token amounts use raw units, leverage and health factors use 18 decimals, rates and slippage use integer basis points. Use an HTTP EVM RPC and a WebSocket Substrate endpoint on the same Hydration chain.

   ```sh
   export RPC_URL WS_URL LAUNCH_FILE=launch.local.json
   npm run --silent launch -- seed > seed.local.json
   ```

3. Review the decoded list and the SCALE preimage, length, runtime version and hash. The Root batch begins with the treasury approval and coupled seed. It then registers HODLAR, adds the facilitator, grants the pause-only role, sets terms, accepts stables 21 and 23, configures price sources and routes, and prepares PRIME and H-token LP strategies. Test the identical bytes on a fresh runtime fork before proposing them. The generator uses `utility.batchAll`, fallible dispatch and the EVM dispatcher. It never signs or submits a referendum.
4. After enactment, inspect scheduler, utility, EVM and vault events, including any dispatch errors. An outer success alone is insufficient. Verify treasury receipt reduction, consumed allowance, vault receipt balance, treasury issuance, zero initial debt, roles and pause bits. Confirm registry location, facilitator capacity, each strategy and pricing configuration. Start the independent pauser using the vault's deployment block. Confirm fresh, reconciled valuations, a funded signer and functioning alerts before proceeding.

   ```sh
   npm run --silent launch -- activate > activation.local.json
   ```

5. The second Root batch authorizes the vault as rewards claimer for the existing account through the emission manager, unpauses the three functions and grants MANAGER last. Review the call, rehearse and verify enactment again. Check that the pauser reports no flags shortly before enactment. It treats this unpause like any other and holds flags active in that block until they clear. Run the read-only check below and reconcile all on-chain role events with the intended authority list.

   ```sh
   npm run --silent launch -- live
   ```

6. After the first PRIME opening, run `npm run --silent launch -- claimers > claimers.local.json`. The new position address is only available after opening. Review and enact this follow-up for missing claimer assignments. Run `live` again. It requires the deployed venues, roles, active configuration and current reward permissions to match the launch plan. It will also fail during a pause or after a deliberate parameter change. Never unpause merely to make a check pass.

## Rehearsal

Use a fresh, disposable loopback instance of the Hydration EVM-enabled Galactic Council Chopsticks fork (tested with the 2.3.0 source tree at `cb22c2b`). Point it to an archive-capable Hydration WebSocket provider. A minimal local YAML config follows.

```yaml
endpoint: wss://hdx.tarn.hydration.cloud
block: 18219963
mock-signature-host: true
runtime-log-level: 1
```

Start the fork on `127.0.0.1:18634` with that configuration. Build full Forge artifacts before the test. From `hodlar-direct/ops` use a fresh `state-fork` directory for each run. The test only connects to loopback. It funds disposable accounts, uses the local scheduler to emulate approved origins and advances the local chain. Its test mnemonic is public.

```sh
set -e
for step in deploy seed activate exercise agents multisig bil-room
do
  node test/fork.mjs "$step" --once
done
```

| Check | Evidence and limits |
| --- | --- |
| Treasury receipt, HODLAR issuance, 48-hour exit, bucket debt | Pinned Forge fork with deployed BIL, receipt and HOLLAR contracts. |
| Root dispatch and postconditions | Local Hydration runtime, spec 465. Includes registry, LP account, pauses, role assignments and claimer checks. |
| Router and stable pool | Runtime test deposits a stable, swaps, enters and leaves LP, supplies and withdraws a market position and returns proceeds to the vault. |
| BIL | Real treasury seed and queue request on the local fork. The pinned BIL market has no deposit room. The test verifies refusal, then a separate fork-only step increases the BIL cap and verifies a 10 HOLLAR deposit and new market receipts. The launch builder leaves the BIL cap unchanged. Maturity, collection and debt burn use Solidity fixtures. |
| PRIME | The runtime opens a new position. The complete ladder uses the repository Looper contracts in a controlled Foundry market. There is no live solver on the local chain. |
| Board, agent and pauser | Separate exact grant and automatic execution, independent disagreement and management pause. A native 2-of-2 multisig adopts a mandate and executes the exported agent proposal. The scheduler supplies simulated member origins. Model responses are mocked in CI. A separate local Qwen3 8B check used synthetic balances. |
| Later strategies | Virtual collateral and eMode have fixture tests. No production LST configuration is enabled. |

The rehearsal does not enact governance, perform an independent audit, or validate live model performance. Repeat it against the proposed production configuration and the current runtime before launch.
