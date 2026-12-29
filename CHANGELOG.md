# Changelog

## 1.8.0 (first public version)

The server was developed privately from August 2026. This is the first version published here, starting with a fresh
history.

- Read tools for accounts, positions, orders, fills, instruments, bars, charts, strategies and stored-data coverage.
- Orders in two steps: `nt_prepare_order` sends nothing, `nt_confirm_order` needs its token and its exact summary.
- `nt_cancel_orders` refuses to cancel everything while a position is open, unless told to.
- Strategy Analyzer backtests: queue, status, results and cancel.
- NinjaScript compile, install and build check.
- `zod` 4, which clears a high-severity advisory in version 3.
- `--readonly` and `--codex` profiles that leave the changing tools out.
