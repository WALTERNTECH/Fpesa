import { useApp, useTick } from '../store/app';
import { isDigitTrade, unrealisedProfit } from './pnl';

/**
 * Total running profit across open positions, as MT5 puts it under the title.
 *
 * A binary ticket past its expiry contributes nothing, for the same reason it
 * shows no figure of its own: its outcome is decided by the tick that settles
 * it, and claiming one a moment early is how a loss came to be displayed as a
 * profit. Summing an unknown would put that same guess in the headline.
 */
export function useOpenPnl(): { total: number; counted: number; open: number } {
  const { openTrades, symbol, instruments, config } = useApp();
  const { price } = useTick();
  const now = Date.now();

  let total = 0;
  let counted = 0;

  for (const trade of openTrades) {
    const summary = instruments.find((i) => i.symbol === trade.symbol);
    const fromConfig = config.instruments.find((i) => i.symbol === trade.symbol);
    const spot = trade.symbol === symbol ? price : (summary?.price ?? 0);
    const precision = summary?.precision ?? fromConfig?.precision ?? 2;

    const binary = isDigitTrade(trade) || trade.tradeType === 'DIGITAL';
    if (binary && Date.parse(trade.expiresAt) <= now) continue;
    if (spot <= 0) continue;

    total += unrealisedProfit(trade, spot, precision);
    counted += 1;
  }

  return { total, counted, open: openTrades.length };
}
