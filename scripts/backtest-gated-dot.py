"""Replay DOT/USD at DIA publication blocks using the accepted USDT/USD quote."""

import argparse
import json
import sys
import time
from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import NamedTuple
from urllib.request import Request, urlopen


DOT = "0xfbca0a6dc5b74c042df23025d99ef0f1fcac6702"
USDT = "0x8b0ddfb8f56690eade9eca23a7d90e153c268d5b"
DOT_EMA = "0x0000010200000000000000000000000a00000005"
USDT_EMA = "0x000001020000000000000000000000160000000a"
FEEDS = {"DOT/USD": (DOT, DOT_EMA), "USDT/USD": (USDT, USDT_EMA)}
ORACLE_UPDATE = "0xa7fc99ed7617309ee23f63ae90196a1e490d362e6f6a547a59bc809ee2291782"
ROUND_DATA = "0xfeaf968c"
LATEST_ANSWER = "0x50d25bcd"
DIA_ORACLE_ADDRESS = "0x7d07db3c"
UNIT = 10**8
BPS = 10_000
FIRST, LAST = 15_146_139, 17_746_139


class Publication(NamedTuple):
    block: int
    pair: str
    answer: int
    source_time: int
    ema: int
    block_time: int
    ready_block: int | None = None
    ready_ema: int | None = None


def rpc_batch(url, calls):
    payload = [
        {"jsonrpc": "2.0", "id": i, "method": method, "params": params}
        for i, (method, params) in enumerate(calls)
    ]
    request = Request(url, json.dumps(payload).encode(), {"Content-Type": "application/json"})
    for attempt in range(4):
        try:
            with urlopen(request, timeout=40) as response:
                body = json.load(response)
            if not isinstance(body, list):
                raise ValueError(body)
            errors = [item["error"] for item in body if "error" in item]
            if errors:
                raise ValueError(errors)
            by_id = {item["id"]: item["result"] for item in body}
            return [by_id[i] for i in range(len(calls))]
        except (OSError, ValueError, KeyError) as err:
            if attempt == 3:
                raise RuntimeError(f"Archive request failed for {calls[0]}") from err
            time.sleep(2**attempt)


def call(address, selector, block):
    return "eth_call", [{"to": address, "data": selector}, hex(block)]


def block_header(block):
    return "eth_getBlockByNumber", [hex(block), False]


def round_data(result):
    data = bytes.fromhex(result[2:])
    if len(data) != 160:
        raise ValueError(f"Invalid latestRoundData result {result}")
    return int.from_bytes(data[32:64], "big", signed=True), int.from_bytes(data[96:128], "big")


def price(result):
    data = bytes.fromhex(result[2:])
    if len(data) != 32:
        raise ValueError(f"Invalid latestAnswer result {result}")
    return int.from_bytes(data, "big", signed=True)


def publications(rpc, publisher, first, last):
    log_filter = {"address": publisher, "topics": [ORACLE_UPDATE], "fromBlock": hex(first), "toBlock": hex(last)}
    logs, = rpc_batch(rpc, [("eth_getLogs", [log_filter])])
    # A keeper observes the last OracleUpdate(string,uint128,uint128) for a pair in a block.
    events = {}
    for log in sorted(logs, key=lambda row: (int(row["blockNumber"], 16), int(row["logIndex"], 16))):
        data = bytes.fromhex(log["data"][2:])
        offset = int.from_bytes(data[:32], "big")
        length = int.from_bytes(data[offset:offset + 32], "big")
        pair = data[offset + 32:offset + 32 + length].decode()
        if pair in FEEDS:
            events[int(log["blockNumber"], 16), pair] = (
                int.from_bytes(data[32:64], "big"), int.from_bytes(data[64:96], "big")
            )

    items = list(events.items())
    for i in range(0, len(items), 3):  # Public RPC limits JSON-RPC batches to ten calls.
        group = items[i:i + 3]
        queries = []
        for (block, pair), _ in group:
            source, ema = FEEDS[pair]
            queries.extend([call(source, ROUND_DATA, block), call(ema, LATEST_ANSWER, block), block_header(block)])
        replies = iter(rpc_batch(rpc, queries))
        for (block, pair), observed in group:
            feed, anchor, header = next(replies), next(replies), next(replies)
            if round_data(feed) != observed:
                raise ValueError(f"Adapter and publication disagree at {block} for {pair}")
            yield Publication(block, pair, *observed, price(anchor), int(header["timestamp"], 16))


def first_eligible_block(args, row, end_time):
    if row.source_time <= row.block_time:
        return row.block
    if row.source_time > end_time:
        return None
    # DIA often leads the chain clock by a few seconds. Read nearby headers in
    # one batch, then binary search longer gaps without assuming a block time.
    near = min(row.block + 6, args.last)
    headers = rpc_batch(args.rpc, [block_header(b) for b in range(row.block + 1, near + 1)])
    for block, header in enumerate(headers, row.block + 1):
        if int(header["timestamp"], 16) >= row.source_time:
            return block
    low, high = near, args.last
    while low + 1 < high:
        mid = (low + high) // 2
        header, = rpc_batch(args.rpc, [block_header(mid)])
        if int(header["timestamp"], 16) >= row.source_time:
            high = mid
        else:
            low = mid
    return high


def with_eligibility(args, row, end_time):
    block = first_eligible_block(args, row, end_time)
    if block is None:
        return row
    if block == row.block:
        return row._replace(ready_block=block, ready_ema=row.ema)
    source, ema = FEEDS[row.pair]
    feed, check = rpc_batch(args.rpc, [call(source, ROUND_DATA, block), call(ema, LATEST_ANSWER, block)])
    if round_data(feed) != (row.answer, row.source_time):  # Superseded while ahead of the clock.
        return row
    return row._replace(ready_block=block, ready_ema=price(check))


def within_usdt_band(answer, ema):
    return answer > 0 and ema > 0 and abs(answer - ema) * BPS <= 300 * ema


def report(label, observations, quotes, bands):
    blocks, values = zip(*quotes)
    deviations = []
    for block, answer, ema in observations:
        if block is None or answer <= 0 or ema <= 0:
            continue
        quote = values[bisect_right(blocks, block) - 1]
        usd = ema * quote // UNIT
        if usd > 0:
            deviations.append((Fraction(abs(answer - usd) * BPS, usd), block, answer, ema, quote))
    if not deviations:
        raise ValueError(f"No comparable DOT observations at {label}")
    print(f"{label}: {len(deviations)} comparable")
    for band in bands:
        print(f"  {band} bps: {sum(dev > band for dev, *_ in deviations)} outside")
    print("  bps       block    DIA DOT/USD   USDT per DOT    USDT/USD")
    for dev, block, answer, ema, quote in sorted(deviations, reverse=True)[:10]:
        print(f"  {float(dev):7.2f} {block} {answer / UNIT:.8f} {ema / UNIT:.8f} {quote / UNIT:.8f}")


def replay(args):
    seed = args.first - 1
    publishers = rpc_batch(args.rpc, [
        call(feed, DIA_ORACLE_ADDRESS, block) for feed, _ in FEEDS.values() for block in (seed, args.last)
    ])
    if len(set(publishers)) != 1:
        raise ValueError("Split the replay at the publisher change")
    publisher = "0x" + publishers[0][-40:]
    usdt, check, header, end, prior_dot = rpc_batch(args.rpc, [
        call(USDT, ROUND_DATA, seed), call(USDT_EMA, LATEST_ANSWER, seed),
        block_header(seed), block_header(args.last), call(DOT, ROUND_DATA, seed),
    ])
    quote, quote_at = round_data(usdt)
    if not (0 < quote_at <= int(header["timestamp"], 16) and within_usdt_band(quote, price(check))):
        raise ValueError("USDT seed does not pass its gate")
    end_time = int(end["timestamp"], 16)

    def read_window(first):
        last = min(first + args.chunk - 1, args.last)
        path = args.cache / f"{publisher}-{first}-{last}.eligible-{args.last}.json" if args.cache else None
        if path and path.exists():
            return [Publication(*row) for row in json.loads(path.read_text())]
        rows = [with_eligibility(args, row, end_time) for row in publications(args.rpc, publisher, first, last)]
        if path:
            with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
                json.dump(rows, tmp)
            Path(tmp.name).replace(path)
        return rows

    windows = range(args.first, args.last + 1, args.chunk)
    rows = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for i, window in enumerate(pool.map(read_window, windows), 1):
            rows.extend(window)
            if i % 25 == 0:
                print(f"{i}/{len(windows)} archive windows", file=sys.stderr, flush=True)

    usdt_rows = [row for row in rows if row.pair == "USDT/USD"]
    ready = sorted((row for row in usdt_rows if row.ready_block is not None), key=lambda row: (row.ready_block, row.block))
    quotes = [(seed, quote)]
    for row in ready:
        if row.source_time > quote_at and within_usdt_band(row.answer, row.ready_ema):
            quotes.append((row.ready_block, row.answer))
            quote_at = row.source_time

    dot = [row for row in rows if row.pair == "DOT/USD"]
    _, previous_time = round_data(prior_dot)
    for row in dot:
        if row.source_time <= previous_time:
            raise ValueError(f"DOT source time did not advance at block {row.block}")
        previous_time = row.source_time
    leads = [row.source_time - row.block_time for row in dot if row.source_time > row.block_time]
    print(f"Blocks {args.first}–{args.last}, last hash {end['hash']}, publisher {publisher}")
    print(f"USDT accepted {len(quotes) - 1}/{len(usdt_rows)}. DOT publications {len(dot)}, "
          f"ahead of the block clock {len(leads)} (maximum {max(leads, default=0)} seconds).")
    report("publication", ((row.block, row.answer, row.ema) for row in dot), quotes, args.bands)
    report("first time-eligible block", ((row.ready_block, row.answer, row.ready_ema) for row in dot), quotes, args.bands)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rpc", required=True, help="Hydration archive JSON-RPC endpoint")
    parser.add_argument("--first", type=int, default=FIRST)
    parser.add_argument("--last", type=int, default=LAST)
    parser.add_argument("--bands", nargs="+", type=int, default=[500, 600])
    parser.add_argument("--cache", type=Path, help="Optional directory for completed archive windows")
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--chunk", type=int, default=8000)
    options = parser.parse_args()
    if not (0 < options.first <= options.last and options.chunk > 0 and options.workers > 0):
        parser.error("Require 0 < first <= last and positive chunk and worker counts")
    if options.cache:
        options.cache.mkdir(parents=True, exist_ok=True)
    replay(options)
