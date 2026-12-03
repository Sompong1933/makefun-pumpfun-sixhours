// Six Hours of Pump.fun, Best PnL Wins — breakout-breadth rider.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts
// and the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
// Flat 0.25 SOL per coin, tuned on the kit's dev window (local sim +0.258 SOL).

import { runBot } from "./vendor/makefun-bot.ts";
import { createRider, DEFAULT_PARAMS } from "./strategy.ts";

await runBot(createRider(DEFAULT_PARAMS));
