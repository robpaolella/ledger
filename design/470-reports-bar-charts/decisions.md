# Decisions

1. **One card, not tabs.** The captain wanted Trends first and both views together without
   much extra height: 502px against 463px for Trends alone on desktop.
2. **Green and red, not by category.** Red always means spending; per-category months stay
   reachable through drilling and Category breakdown Timeline.
3. **No chips.** The 106-uncategorized choice (a chip shows or hides Uncategorized) has no
   home without chips; the stripes always show, matching the notice that says uncategorized
   counts in the totals.
4. **No cumulative view.** The top cards already show the range's totals.
5. **Names move into the bar.** The list under the bar goes. Pieces too narrow for a label
   are named on hover and in Category breakdown.
6. **The bar keeps its meaning.** When nothing was saved, or while a period is picked and
   spending beat income, the bar shows spending as today.
7. **Stats line and Category breakdown keep showing the whole range** while a period is
   picked; only the bar follows the period.
8. **A partial last period** (for example Wk 5, Dec 29–31) shows as is.
9. **Theme tokens only**, `getCategoryColorVar` for groups; no new colours.
