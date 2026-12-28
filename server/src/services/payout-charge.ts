/**
 * Safaricom's charge for paying a phone, and what is left after it.
 *
 * The charge leaves the paybill on top of the amount sent. A withdrawal sent in
 * full therefore needs more than the deposit behind it: on 27 December 2026 a
 * KSh 130 withdrawal was refused with KSh 131 in Utility, because Safaricom
 * wanted 135. Rent payouts never hit this, because the charge comes out of what
 * the agent is sent. Withdrawals now work the same way.
 *
 * The bands are the ones MarketSync uses (platform_settings.payout_charges).
 * KSh 5 on 194 was confirmed by a real payout; the rest are Safaricom's
 * published bands. Keep the two in step.
 */
export type ChargeBand = { upTo: number; charge: number };

export const MPESA_PAYOUT_BANDS: readonly ChargeBand[] = [
  { upTo: 100, charge: 0 },
  { upTo: 1500, charge: 5 },
  { upTo: 5000, charge: 9 },
  { upTo: 20000, charge: 11 },
  { upTo: 250000, charge: 13 },
];

/**
 * The most that can be sent so that it and its own charge fit in `gross`. The
 * charge is set by the amount sent, not the amount asked for, so each band is
 * tried. Anything over the last band pays the last band's charge.
 */
export function splitPayout(gross: number, bands: readonly ChargeBand[] = MPESA_PAYOUT_BANDS): { net: number; charge: number } {
  let net = bands.length ? 0 : gross;
  bands.forEach((b, i) => {
    const top = i === bands.length - 1 ? Infinity : b.upTo;
    net = Math.max(net, Math.min(top, gross - b.charge));
  });
  return { net, charge: gross - net };
}
