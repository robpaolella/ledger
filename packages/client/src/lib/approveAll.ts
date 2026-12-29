const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Wording for the Reviews "Approve all" dialog. Uncategorized rows can't be approved, and neither can a
 * "Possible refund" question: it closes only when answered. Say up front how many will clear and how many stay.
 */
export function approveAllText(rows: { categorized: boolean; asking?: boolean }[]) {
  const approvable = rows.filter((r) => r.categorized && !r.asking).length;
  const asking = rows.filter((r) => r.asking).length;
  const staying = rows.length - approvable - asking;
  const askingText = `${plural(asking, 'refund question waits', 'refund questions wait')} for your answer`;
  if (approvable === 0) {
    return {
      approvable,
      title: 'Nothing to approve yet',
      body: staying === 0
        ? `${askingText}. Pair each credit with its purchase, or choose None of these.`
        : `${plural(staying, 'transaction needs', 'transactions need')} a category first. Choose one for each and they can be marked reviewed.${asking > 0 ? ` ${askingText}.` : ''}`,
    };
  }
  return {
    approvable,
    title: `Mark ${plural(approvable, 'transaction', 'transactions')} reviewed?`,
    body: staying === 0 && asking === 0
      ? `This clears ${approvable === 1 ? 'it' : 'them'} from the list.`
      : [
        staying > 0 ? `${plural(staying, 'transaction needs', 'transactions need')} a category first and ${staying === 1 ? 'stays' : 'stay'} in the list.` : '',
        asking > 0 ? `${askingText} and ${asking === 1 ? 'stays' : 'stay'} in the list.` : '',
      ].filter(Boolean).join(' '),
  };
}
