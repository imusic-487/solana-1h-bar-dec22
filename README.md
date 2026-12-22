# solana-1h-bar-dec22

[![competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/imusic-487/solana-1h-bar-dec22/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/imusic-487/solana-1h-bar-dec22/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)

Entry for the [Solana 1H Bar Paper Sprint (Dec 22)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
on make.fun: a deterministic paper-trading bot speaking the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout (`main.ts`, Node 22+,
no dependencies, no network).

## Strategy

- Starts with a small (20% of equity) core in the deepest pools
  (SOL / WETH / JITOSOL) so it participates from the first bar without
  committing to an unknown tape.
- Every 12 bars it sets total exposure from market breadth (mean 12h/24h
  return across the seven symbols) and holds the top four names:
  - breadth rising (> +1% / 12h): 92% invested in 12h momentum leaders;
  - flat tape: 55% in a momentum/mean-reversion blend;
  - deep washout (< -6% / 24h or < -5% / 12h): 80% dip-buying the most
    oversold names, favouring early stabilisers;
  - moderate slide: only 20% invested until the washout or a recovery.
- Single-name weight is capped at 24% and positions are only traded when
  they drift at least 2.5% of equity from target, keeping turnover, fees
  and pool price impact low.
- Fully deterministic: no clock, no randomness, ties broken by symbol name,
  so two runs produce byte-identical action logs.

## Dev-window result (kit grade-local)

Net PnL +132.78 USDC on 10,000 USDC capital (buy-and-hold baseline
-869.34 USDC, hold-cash 0), 48 trades across all 7 symbols, max drawdown
3.33%, and +66.59 USDC at 2x fees.
