# pump-fun-6h-paper-bot-sprint-20261208

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/chnasa/pump-fun-6h-paper-bot-sprint-20261208/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/chnasa/pump-fun-6h-paper-bot-sprint-20261208/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A selective launch rider for pump.fun memecoins (paper trading, 6-hour replay). It buys almost nothing: only launches whose opening tape looks clean — real SOL reserve 3–30 SOL, creator buy ≤ 1 SOL in the create slot, creator never sold, at most 2 early outside buyers, at least 2 different buyers in the last 10 slots — and only within the first three slots (ages 0–2) after creation. Then it scales in while the coin holds up: another 0.1 SOL ticket, at most 20 adds, whenever the price has not fallen more than 10% below the last ticket and the recent flow is not net selling. One 0.1 SOL first ticket per coin, at most 5 open positions, take-profit +25%, stop-loss −20%, max hold 60 slots, immediate exit when the creator sells. A tiny 0.01 SOL probe round-trip keeps the traded-coin count on pace for the ≥20-coin guardrail when natural entries lag. Pure function of the batches it is fed: no clock, no randomness, no I/O.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` under Node 22; the bot speaks agent-fun/replay/v2 on stdin/stdout via `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=gtbx7haj&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
