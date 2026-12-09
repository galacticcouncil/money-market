// whether two oracle answers agree within maxBps of the first, in integers: a non-positive answer on
// either side never passes, and the boundary is inclusive and exact.
function parity(oldAnswer, nextAnswer, maxBps) {
  const o = BigInt(oldAnswer.toString());
  const n = BigInt(nextAnswer.toString());
  if (o <= 0n || n <= 0n)
    return {
      ok: false,
      bps: null,
      reason: `non-positive answer (old ${o}, next ${n})`,
    };
  const diff = o > n ? o - n : n - o;
  const tenths = (diff * 100000n + o - 1n) / o;
  const sign = n < o ? "-" : "+";
  return {
    ok: diff * 10000n <= o * BigInt(maxBps),
    bps: `${sign}${tenths / 10n}.${tenths % 10n}`,
    reason: null,
  };
}

module.exports = { parity };
