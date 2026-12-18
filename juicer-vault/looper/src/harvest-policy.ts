import type { Address, Hex } from 'viem';

const ZERO = '0x0000000000000000000000000000000000000000';

// the loop names its harvester and the keeper follows it across a rewiring; the configured address only
// enables harvesting and stands in when the loop has none or can't be read
export function chooseHarvester(live: Address | undefined, configured: Address): Address {
  return live && live.toLowerCase() !== ZERO ? live : configured;
}

// a harvester without harvestToken() predates HOLLAR harvests and is paid in the loop's PRIME;
// any other read failure is not evidence of that and propagates
export async function harvestTokenOf(readToken: () => Promise<Address>, readPrime: () => Promise<Address>,
  absent: (error: unknown) => boolean): Promise<Address> {
  try {
    return await readToken();
  } catch (error) {
    if (!absent(error)) throw error;
    return readPrime();
  }
}

// USD8 oracle value of a harvest-token amount
export function harvestValue(amount: bigint, price: bigint, decimals: number): bigint {
  return amount * price / 10n ** BigInt(decimals);
}

// inside execute a lane without a quote reports nothing available, so a vault whose Main interest is due reads as
// serviceBlocked and sits the harvest out. a HOLLAR harvest pays that interest without selling collateral, so its
// preview has no servicing fill to quote: the servicing lane gets a standing quote at its minimum, floored at the
// oracle price, which only unblocks the check and lets no sale through below the oracle
export function standingQuote(lane: Hex, minimum: bigint, priceIn: bigint, priceOut: bigint, decimalsIn: number,
  decimalsOut: number): {lane: Hex; amountIn: bigint; minOut: bigint} | undefined {
  if (minimum === 0n || priceIn === 0n || priceOut === 0n) return undefined;
  const numerator = minimum * priceIn * 10n ** BigInt(decimalsOut), denominator = priceOut * 10n ** BigInt(decimalsIn);
  const fair = (numerator + denominator - 1n) / denominator;
  return {lane, amountIn: minimum, minOut: fair === 0n ? 1n : fair};
}

// a HOLLAR harvest sells only what Main interest leaves of each cut, while the harvester fits the whole cut to the
// lane: quoted at the sale, the next cut would shrink by the interest. the harvest legs are quoted at the surplus
// the preview delivered instead, at the same unit floor; servicing quotes stay as they are
export function harvestLegs<T extends {lane: Hex; amountIn: bigint; minOut: bigint}>(quotes: readonly T[],
  servicing: ReadonlySet<string>, surplus: bigint): {lane: Hex; amountIn: bigint; minOut: bigint}[] {
  const sold = quotes.filter(q => !servicing.has(q.lane.toLowerCase())).reduce((a, q) => a + q.amountIn, 0n);
  if (sold === 0n || surplus <= sold) return [...quotes];
  return quotes.map(q => servicing.has(q.lane.toLowerCase()) ? q
    : {lane: q.lane, amountIn: q.amountIn * surplus / sold, minOut: q.minOut * surplus / sold});
}
