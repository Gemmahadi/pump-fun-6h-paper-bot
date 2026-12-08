/**
 * Pump.fun 6H Paper Bot Sprint — "launch-surfer" (v3).
 * Strategy lives in strategy.ts; this file is the harness entrypoint.
 * See strategy.ts for the idea and the dev-window evidence behind it.
 */
import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

const { bot } = createBot();
await runBot(bot);
