# Design: Reports bar charts

- Design issue: #470
- Revision: 1
- Base: `feature/platform-retheme`

## Job and audience
Reports draws Trends as lines (cumulative or monthly, one per category, with chips) and keeps
Breakdown on a separate tab. The lines are hard to read. Everyone who can see Reports
(owner, admin, member), on desktop and phone, should see in one glance where the range's
money went and how each month compared.

## What it is
One card, **Where your money went**, replaces the Breakdown and Trends tabs.

- **Bar** (top): the Breakdown bar with its existing pieces, order, colours and meaning
  (Saved, the 6 largest expense groups, Other, Uncategorized). 40px tall (38px on phones).
  Each piece shows its name and "36% · $29k" when they fit, only the percentage when that
  fits, or nothing. The list of names under it is gone. Label ink is near-black or white per
  piece, whichever reaches 4.5:1 on that piece in the current theme.
- **Chart** (under it): one column per period on one scale, 290px tall (240px on phones).
  Income rises in green from a labelled $0 line; expenses hang below it in red;
  uncategorized spending is a striped piece at the end of the red bar.
- **Stats line** above the chart: "Saved in X of N months · Best … · Worst …".
- **Tooltip** per column (hover, or tap on phones): income, expenses, uncategorized within
  expenses, and net in green or red. Other columns dim while one is read.
- **Linked**: clicking a period shows its split in the bar, with a chip to return to the range;
  hovering a bar piece colours that group's share of each red column.
- **Drilling** from the bar or Category breakdown narrows both to that group (expense groups
  hang in red from a top zero line, income groups rise in green), with total, average and
  highest period.
- **Mini bars**: a 30px strip under each of the four top cards, one bar per chart period, the
  latest at full strength.

Removed: the Expenses / Income / Income vs expenses switch, Monthly / Cumulative, category
chips and "+N more".

## Unchanged
Header, date presets, Filters, CSV export, KPI values and wording, the uncategorized notice,
Category breakdown, Contributions, Transactions, the drill pill, the report's meaning
(weeks for ranges of 31 days or less, months otherwise), and the Dashboard and Investments
charts.

## Prototype
`index.html` is the approved clickable prototype (made-up data, no network). The Layout
(tabs) and By category switches in it were options that were not picked; the build is the
**One card** layout with **Green and red** bars.
