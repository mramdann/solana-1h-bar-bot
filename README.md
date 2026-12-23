# Solana 1H Bar Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mramdann/solana-1h-bar-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/mramdann/solana-1h-bar-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d)

Deterministic, strictly causal TypeScript strategy for the [make.fun Solana 1H Bar bounty](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d). It rotates into relative-strength leaders, sizes positions inversely to recent volatility, waits for next-open fills, and uses fee-aware turnover and a trailing drawdown exit.

## Run

The competition runner uses Node 22.18+ and executes `node main.ts`. The local kit grader can be run with:

```text
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
