# High-Beta Playbook

## Goal
Turn single-stock analysis into a repeatable workflow for US high-beta investors.

## Daily Workflow
1. Run watchlist scan:
```bash
evm beta-watchlist --config config/high-beta-watchlist.example.json --top 8
```
2. Pick 1-2 names from top score and run deep memo:
```bash
evm high-beta NVDA --position-limit 12 --max-drawdown 30 --out reports/NVDA-high-beta.md
```
3. Commit `reports/*.md` plus strategy changes to git.

## Weekly Risk Review
- Re-check top names after earnings / macro shock days.
- If score drops below 45 for held name, reduce position and re-evaluate thesis.
- If data quality is `estimated` or `fallback`, wait for latest filings before position increase.

## Position Discipline
- Default single-name cap: 12%.
- Suggested entry tranches:
  - 1/3 at current price
  - 1/3 at -10%
  - 1/3 at -20%
- Hard invalidation:
  - Breach of stop-loss line in report
  - Funding stress + negative FCF trend deterioration

