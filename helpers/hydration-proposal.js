const { ApiPromise, WsProvider } = require("@polkadot/api");
const { map } = require("bluebird");
const ethers = require("ethers");
const { getAddress } = require("ethers/lib/utils");

function account(address) {
  const prefix = Buffer.from("ETH\0");
  const addressBuffer = Buffer.from(address.replace("0x", ""), "hex");
  const remainingBytes = 32 - prefix.length - addressBuffer.length;
  const padding = Buffer.alloc(remainingBytes);
  return "0x" + Buffer.concat([prefix, addressBuffer, padding]).toString("hex");
}

function padAddress(address) {
  const stripped = address.replace("0x", "");
  const padded = stripped.padEnd(64, "0");
  return "0x" + padded;
}

const location = (contract) => ({
  parents: "0",
  interior: {
    X1: [
      {
        AccountKey20: {
          network: null,
          key: contract,
        },
      },
    ],
  },
});

async function generateProposal(
  transactions,
  from,
  registerAssets = [],
  whitelist = false,
  newFeePaymentAssets = []
) {
  const provider = new WsProvider(
    process.env.RPC
      ? process.env.RPC.replace(/^http:\/\//, "ws://").replace(
          /^https:\/\//,
          "wss://"
        )
      : "wss://rpc.hydradx.cloud"
  );
  const api = await ApiPromise.create({ provider, noInitWarn: true });
  const {
    utility,
    evm,
    assetRegistry,
    multiTransactionPayment,
    tokens,
    router,
  } = api.tx;

  const evmAddress = (account) =>
    ethers.utils.hexlify(
      api.createType("AccountId", account).toU8a().slice(0, 20)
    );

  const evmCall = ({
    from,
    to,
    data,
    gas = "100000",
    gasPrice = "600000000",
  }) =>
    evm.call(
      evmAddress(from),
      to,
      data,
      "0",
      gas,
      gasPrice,
      undefined,
      undefined,
      [],
      []
    );
  const rootEvmCall = ({
    from,
    to,
    data,
    gas = "100000",
    gasPrice = "600000000",
  }) =>
    utility.dispatchAs(
      { system: { signed: from } },
      evmCall({ from, to, data, gas, gasPrice })
    );

  const registerAsset = ({
    asset,
    address,
    symbol,
    decimals,
    name,
    assetType,
    existentialDeposit,
  }) =>
    assetRegistry.register(
      asset,
      name ? name : symbol,
      assetType ? assetType : "Erc20",
      existentialDeposit ? existentialDeposit : 0,
      symbol,
      decimals,
      address ? location(address) : null,
      null,
      true
    );

  const addFeePaymentAsset = ({ asset, price }) =>
    multiTransactionPayment.addCurrency(asset, price);

  const forceTransfer = ({ source, dest, id, amount }) =>
    tokens.forceTransfer(source, dest, id, amount);

  const dispatchSell = ({ asOrigin, assetIn, assetOut, amount, route }) =>
    utility.dispatchAs(
      { system: { signed: asOrigin } },
      router.sell(assetIn, assetOut, amount, 0, route)
    );

  const batch = [
    ...transactions.map((tx) =>
      rootEvmCall({
        ...tx,
        gas: tx.gasLimit?.toString(),
        from: from ? padAddress(from) : padAddress(tx.from),
      })
    ),
    ...registerAssets.map(registerAsset),
    ...newFeePaymentAssets.map(addFeePaymentAsset),
  ];

  const extrinsic = utility.batchAll(batch);

  if (whitelist) {
    const whitelistedCall = extrinsic.method;
    const whitelist = api.tx.whitelist.whitelistCall(
      whitelistedCall.hash
    ).method;
    const proposal =
      api.tx.whitelist.dispatchWhitelistedCallWithPreimage(
        whitelistedCall
      ).method;
    const preimages = utility.batchAll([
      api.tx.preimage.notePreimage(whitelistedCall.toHex()),
      api.tx.preimage.notePreimage(proposal.toHex()),
    ]).method;
    return { whitelistedCall, preimages, whitelist, proposal };
  } else {
    return extrinsic.method;
  }
}

const getApi = (function () {
  let api = null;

  return async function () {
    if (!api) {
      const provider = new WsProvider(
        process.env.RPC
          ? process.env.RPC.replace(/^http:\/\//, "ws://").replace(
              /^https:\/\//,
              "wss://"
            )
          : "wss://rpc.hydradx.cloud"
      );
      api = await ApiPromise.create({ provider, noInitWarn: true });
    }

    return Promise.resolve(api);
  };
})();

async function generateProposalV2(transactions, whitelist = false) {
  const api = await getApi();
  const extrinsic = api.tx.utility.batchAll(transactions);

  if (whitelist) {
    const whitelistedCall = extrinsic.method;
    const whitelist = api.tx.whitelist.whitelistCall(
      whitelistedCall.hash
    ).method;
    const proposal =
      api.tx.whitelist.dispatchWhitelistedCallWithPreimage(
        whitelistedCall
      ).method;
    const preimages = api.tx.utility.batchAll([
      api.tx.preimage.notePreimage(whitelistedCall.toHex()),
      api.tx.preimage.notePreimage(proposal.toHex()),
    ]).method;
    return { whitelistedCall, preimages, whitelist, proposal };
  } else {
    return extrinsic.method;
  }
}

async function evmAddress(account) {
  return ethers.utils.hexlify(
    (await getApi()).createType("AccountId", account).toU8a().slice(0, 20)
  );
}

async function dispatchAs(from, tx) {
  return (await getApi()).tx.utility.dispatchAs(
    { system: { signed: from } },
    tx
  );
}

// Dispatch a call as the Treasury via the dedicated dispatcher extrinsic
// rather than a generic `utility.dispatchAs({ system: { signed: <treasury> } })`.
// The pallet signs the inner call as `TreasuryAccount` itself (so no hardcoded
// address), gates on `TreasuryManagerOrigin = Root | Treasurer`, and emits a
// `TreasuryManagerCallDispatched` event. Origin is satisfied by the Root-track
// proposal. For EVM calls the bound source is still the Treasury's EVM address,
// so pallet_evm source-validation is unchanged.
async function dispatchAsTreasury(tx) {
  return (await getApi()).tx.dispatcher.dispatchAsTreasury(tx);
}

async function rootEvmCall({
  from,
  to,
  data,
  gasLimit = "100000",
  gasPrice = "600000000",
}) {
  return await dispatchAs(
    padAddress(from),
    (
      await getApi()
    ).tx.evm.call(
      from,
      to,
      data,
      "0",
      gasLimit.toString(),
      gasPrice,
      undefined,
      undefined,
      [],
      undefined
    )
  );
}

async function aaveManagerCall({
  from,
  to,
  data,
  gasLimit = "100000",
  gasPrice = "600000000",
}) {
  return (await getApi()).tx.dispatcher.dispatchAsAaveManager(
    (await getApi()).tx.evm.call(
      from,
      to,
      data,
      "0",
      gasLimit.toString(),
      gasPrice,
      undefined,
      undefined,
      [],
      []
    )
  );
}

// The aave manager's account (runtime governance AaveManagerAccount); its EVM address is the first
// 20 bytes. dispatchAsAaveManager records an inner failure in an event and returns Ok, and a
// reverted evm.call is a successful dispatch, so neither stops a batchAll. This path does:
// dispatchEvmCall turns the EVM exit reason into an error, dispatchAsFallible (Root only) forwards it.
const AAVE_MANAGER_ACCOUNT =
  "0xaa7e0000000000000000000000000000000aa7e0000000000000000000000000";

async function aaveManagerFallibleCall({
  from,
  to,
  data,
  gasLimit = "100000",
  gasPrice = "600000000",
}) {
  if (from.toLowerCase() !== AAVE_MANAGER_ACCOUNT.slice(0, 42)) {
    throw new Error(`aaveManagerFallibleCall: from ${from} is not the aave manager`);
  }
  const api = await getApi();
  return api.tx.utility.dispatchAsFallible(
    { system: { Signed: AAVE_MANAGER_ACCOUNT } },
    api.tx.dispatcher.dispatchEvmCall(
      api.tx.evm.call(
        from,
        to,
        data,
        "0",
        gasLimit.toString(),
        gasPrice,
        undefined,
        undefined,
        [],
        []
      )
    )
  );
}

module.exports = {
  generateProposal,
  generateProposalV2,
  getApi,
  location,
  evmAddress,
  dispatchAs,
  dispatchAsTreasury,
  rootEvmCall,
  padAddress,
  account,
  aaveManagerCall,
  aaveManagerFallibleCall,
};
