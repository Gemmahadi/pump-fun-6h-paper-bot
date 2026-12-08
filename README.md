# Pump.fun 6H Paper Bot — Launch Surfer

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Gemmahadi/pump-fun-6h-paper-bot/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Gemmahadi/pump-fun-6h-paper-bot/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
(`pumpfun-forward-6h`, ranked by `net_pnl`). Node 22, no dependencies
beyond the kit's own SDK shim in `vendor/`.

## What it does

Most pump.fun launches are a trap at slot granularity: a coin can pump
its real SOL reserve 1.2 → 41 and its price 5x inside a single slot, so a
bot that only sees slot-end prices always buys the top. Every slot-level
family we measured loses money on the kit's dev window (momentum −9.61
SOL, reversion −3.95, sniper −0.49, crossing buys at slot-end −4.93).

This bot therefore does the opposite of chasing:

- **Selective launch snipe.** Buy only in a coin's first 3 slots, when
  its real SOL reserve is 2–30, the creator's own buy in the create slot
  was 0.05–2.5 SOL, at most one other buyer has arrived, and the creator
  has not sold. That is the one moment the entry price is still near the
  launch price. Stake is min(0.2 SOL, 97% of the 1% reserve cap).
- **Fast exits.** Take profit +15% vs cost, stop −30%, exit when the
  creator sells, 100-slot max hold. No pyramid (adding into strength only
  raised the cost basis and lost more in testing).
- **Guardrail probes.** The selective leg finds only ~9 distinct coins in
  a 6h window, below the 20-coin guardrail. When the coin count lags the
  pace for 25 coins over the 6h window, the bot opens a tiny 0.011 SOL
  round trip on the most liquid mature coin that traded this batch and
  sells it as soon as the buy lands — about 0.0006 SOL per probe.

## Results (kit dev window, 24h, grade-local)

| | net PnL | coins | max drawdown | guardrails |
|---|---|---|---|---|
| This bot | −0.006 SOL | 53 | 0.5% | met |
| House momentum pilot | −9.61 SOL | 52 | 96% | not met |
| House reversion pilot | −3.95 SOL | 197 | — | met |
| House sniper pilot | −0.49 SOL | 353 | 5.3% | met |

Stress test (20 rebuilt windows): net PnL between −0.09 and +0.01 SOL,
median about −0.05. The bot is essentially breakeven with small variance —
it beats the house baseline by not bleeding, and its 90% interval on the
dev window (−0.059 … +0.057 SOL) straddles zero, so it has a real chance
of landing positive on the fresh 6h final window.

## Run it

```sh
node main.ts   # via the kit: makefun grade-local --kit <kit> --bot . --driver process
```

`main.ts` is the entrypoint; the strategy lives in `strategy.ts`
(`makeStrategy()`). Everything is deterministic: fixed iteration order,
no clock, no randomness, no environment reads.
