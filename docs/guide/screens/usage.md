# Usage and costs

Usage shows what the crew is using and what it costs. It reads from three places, and says so at the top: the hub's turn log, the Scrooge ledger, and each provider's own meter. Open it from the gauge icon on the rail, or click any chip in the bottom plans bar.

![Usage and costs](../img/usage.jpg)

## Range and filters

The buttons at the top right choose the range: **Today**, **7 days**, **14 days**, **30 days**, **This month** and **All time**. **Filters** shows what's applied. Click a project, an agent or a vendor anywhere on the page to filter everything to it. **Export all** downloads the data for the range.

## Plans and balances

One card per provider, live. These are the same numbers the bottom bar shows.

- **Subscriptions** like Claude and Codex show how much of the week is used, when it resets, and whether you'll last past the reset at this pace.
- **Metered APIs** like OpenRouter and DeepSeek show money: a prepaid balance, or usage against a cap you set at the provider.
- **Quota plans** like Kimi and GLM show how much of the quota is used and when it resets.
- A provider that reports no meter (Qwen, for example) says so.

## Turns and spend

The tiles under the plans:

- **Turns**: how many agent turns ran in the range, with a sparkline.
- **Wasted turns**: turns that ended in an error, as a count and a share.
- **Scrooge tokens**, **Real spend** and **Saved vs all-frontier**: from the Scrooge ledger. The hub serves these for 24 hours, 7 days, 30 days and all time, so other ranges show n/a.

## Daily usage

A stacked bar per day (UTC days), coloured by vendor. Click a vendor in the legend to filter. **View as table** shows the same numbers as rows.

## Tables

- **By agent**: turns per agent kind with vendor, models, machines, turns, wasted turns, wasted share and cards done. The hub doesn't split this per seat or per turn.
- **By card**: the cost of an outcome. Only cards that carry a cost are listed, with outcome, seat, model and cost.
- **By project**: turns per project.
- **Wasted turns** and **Cache and context**, when there's data for them.

Each table has **Export CSV**.
