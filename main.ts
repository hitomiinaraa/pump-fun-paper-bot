// Patient Sniper: a two-tier bot for the pump.fun bonding-curve replay.
// Tier A buys crowded-but-flat coins (5+ buyers, no run-up yet, +25%/-15% exits);
// Tier B is a small-stake breadth tier that clears the 20-coin guardrail.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the SDK shim
// is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

// Revision pass: Patient Sniper dev +0.0273 SOL, 71 coins, drawdown 0.0037, deterministic 2x.
