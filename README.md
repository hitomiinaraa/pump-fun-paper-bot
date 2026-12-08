# Patient Sniper — pump.fun 6H Paper Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hitomiinaraa/pump-fun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hitomiinaraa/pump-fun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the make.fun [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) (free entry, top 3 win). It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL in lamports.

## What the bot does

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (via the kit's SDK shim, vendored byte-for-byte in `vendor/makefun-bot.ts`). Once per batch it decides buy/sell orders against the latest bonding-curve reserves, respecting the competition caps (5 open positions, 1% of real reserve per buy, 16 orders per batch, 2-slot latency, no shorts/leverage).

## Strategy: two tiers, one idea

The dev window (24h, 1,222 coins) shows that buying *after* a run-up loses: coins bought at +2..+60% from their create price bleed out. The only entries with a positive expectancy are coins whose price has **not** run away yet (flat to +30%) while a **real crowd is already accumulating** (5+ distinct non-creator buyers, positive net SOL flow, no creator sale). The bot therefore:

- **Waits out the opening burst.** Entries start at age 2 slots; the creator's first-slot pump peaks before any bot can fill (2-slot latency), so buying at age 0-1 just chases the top.
- **Buys with a tight slippage cap (300 bps).** A buy whose fill price runs away in the latency window is refused by the harness instead of chasing the top. Sells go out wide (10,000 bps): when it is time to leave, leave.
- **Tier A (selective core):** 5+ distinct buyers, net flow ≥ 0.2 SOL, run-up 0-30%, real SOL 1-100, stake 0.05 SOL, exits at +25% / -15% / 40 slots.
- **Tier B (breadth):** the same shape with only 3-4 buyers, a token 0.012 SOL stake and fast exits (+8% / -6% / 5 slots). It exists to clear the 20-coin guardrail on a 6h window, where the selective core alone only finds ~10 coins.
- **Exits are mechanical:** take-profit, stop-loss, time limit, out at once on a creator sale or on any single sell of ≥ 1 SOL. One entry per coin, never more than the caps allow.

Everything is a pure function of the batches: no clock, no randomness, no I/O, so the two graded executions produce byte-identical action logs (verified: identical order-log SHA-256 across two runs).

## Dev results (local replay, kit's own engine port)

| | net PnL | fills | coins | trips | wins | max drawdown | guardrails |
|---|---|---|---|---|---|---|---|
| Patient Sniper (this bot) | **+0.0273 SOL** | 142 | 71 | 71 | 17 | 0.0037 | **pass** |
| pilot sniper | -0.484 SOL | 842 | 351 | 351 | 44 | 0.053 | pass, net < 0 |
| pilot reversion | -4.099 SOL | 2,319 | 198 | 425 | 111 | 0.488 | pass, net < 0 |
| pilot momentum | -9.387 SOL | 410 | 48 | 80 | 5 | 0.950 | **drawdown fail** |
| baseline equal-weight | -0.019 SOL | 5 | 5 | 5 | 0 | 0.009 | **mint fail** |

Honest caveats (measured, not hidden):

- The +0.027 SOL is concentrated: the top 3 coins contribute +0.067 SOL; without them the bot is -0.040 SOL. It is a lottery ticket on catching a runner, and at 2x fees the same run is -0.027 SOL.
- Across ten sliding 6h windows the bot averages +0.0095 SOL, is positive in 5/10, and passes all guardrails in 4/10 (median ≈ +0.002, p10 ≈ -0.020, p90 ≈ +0.051). On the 6h slice matching the final window's time of day (05:45-11:45 UTC) it scores -0.019 SOL with only 10 mints: a low-activity window with no runner to catch. The final grade is a genuine coin flip on whether the window contains a runner.

## How to run / grade

```bash
# The entrypoint the grader runs:
node main.ts
```

Dev numbers above were measured with the kit's own replay-engine port
(`baselines/pilot/momentum/tools/sim.ts`) driving `strategy.ts` on the kit's dev
dataset; the full sweep log is in `iterations.md` in the project directory.

`main.ts` is the entrypoint; `strategy.ts` holds the whole strategy (parameters in `DEFAULT_PARAMS`); `vendor/makefun-bot.ts` is the kit SDK, unmodified. No dependencies, no network, no secrets, no files read outside the repo.

## License

MIT. See [LICENSE](LICENSE).
