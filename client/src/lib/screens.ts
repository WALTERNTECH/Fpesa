/**
 * The screens the app is made of.
 *
 * Fpesa was one page with dialogs stacked on it. These are the four places a
 * trader actually goes, each a screen of its own with its own top bar — the
 * shape every trading app on a phone settles on, because a dialog cannot hold
 * a chart you are meant to study or a statement you are meant to read.
 */
export type Screen = 'quotes' | 'charts' | 'trade' | 'history';

export const SCREEN_TITLE: Record<Screen, string> = {
  quotes: 'Quotes',
  charts: 'Charts',
  trade: 'Trade',
  history: 'History',
};
