import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ColorType,
  CrosshairMode,
  LineStyle,
  createChart,
  type CandlestickData,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type UTCTimestamp,
} from 'lightweight-charts';
import { api } from '../lib/api';
import { marketSocket } from '../lib/ws';
import { useApp } from '../store/app';
import type { Candle, Timeframe } from '../lib/types';

const TIMEFRAMES: Array<{ id: Timeframe; label: string; seconds: number }> = [
  { id: '1s', label: '1s', seconds: 1 },
  { id: '5s', label: '5s', seconds: 5 },
  { id: '15s', label: '15s', seconds: 15 },
  { id: '1m', label: '1m', seconds: 60 },
  { id: '5m', label: '5m', seconds: 300 },
];

type Kind = 'area' | 'candle';

/**
 * The chart.
 *
 * Two things were missing for anyone who actually reads a chart. It drew an
 * area line only, which carries no open, high or low — the shape of a bar is
 * most of what technical reading is — and it offered no way to move around:
 * on a phone every gesture landed on a chart that would not pan or zoom, so
 * the only history you could see was whatever happened to fit.
 *
 * Both are fixed here: a candle series you can switch to, scroll and pinch
 * enabled, and explicit zoom controls for the case where a gesture is awkward
 * — which on a small screen, next to a trade button, it often is.
 */
export function PriceChart(): JSX.Element {
  const { symbol, instrument, connected } = useApp();
  const precision = instrument?.precision ?? 2;
  const [timeframe, setTimeframe] = useState<Timeframe>('5s');
  // Candles by default: the line hid the shape of the move, and the chart is
  // the thing a trader reads before committing.
  const [kind, setKind] = useState<Kind>('candle');

  const boxRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Area'> | ISeriesApi<'Candlestick'> | null>(null);
  const barRef = useRef<Candle | null>(null);
  const kindRef = useRef<Kind>(kind);
  kindRef.current = kind;

  const stepSeconds = useMemo(
    () => TIMEFRAMES.find((t) => t.id === timeframe)?.seconds ?? 5,
    [timeframe]
  );

  // ------------------------------------------------------------ create chart
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;

    const chart = createChart(box, {
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#5a6478',
        fontFamily: "'Inter', system-ui, sans-serif",
        fontSize: 11,
        // Present from 4.2. Left on, the library stamps its own link across the
        // bottom-left of the chart, which on a phone lands on the zoom controls.
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: 'rgba(10, 13, 20, 0.045)' },
        horzLines: { color: 'rgba(10, 13, 20, 0.045)' },
      },
      rightPriceScale: {
        borderColor: 'rgba(10, 13, 20, 0.08)',
        scaleMargins: { top: 0.14, bottom: 0.14 },
      },
      timeScale: {
        borderColor: 'rgba(10, 13, 20, 0.08)',
        timeVisible: true,
        secondsVisible: true,
        rightOffset: 6,
        barSpacing: 8,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: 'rgba(11, 79, 216, 0.4)',
          style: LineStyle.Dashed,
          labelBackgroundColor: '#0b4fd8',
        },
        horzLine: {
          color: 'rgba(11, 79, 216, 0.4)',
          style: LineStyle.Dashed,
          labelBackgroundColor: '#0b4fd8',
        },
      },
      // What makes it a chart you can read rather than a picture of one:
      // drag to travel back through the session, pinch or wheel to change the
      // window. Price-axis dragging is left off so a vertical swipe scrolls
      // the page instead of squashing the scale by accident.
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: { time: true, price: false },
        axisDoubleClickReset: true,
      },
      autoSize: true,
    });

    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // ------------------------------------------------------- series + precision
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const priceFormat = {
      type: 'price' as const,
      precision,
      minMove: Math.pow(10, -precision),
    };

    const series =
      kind === 'candle'
        ? chart.addCandlestickSeries({
            upColor: '#00a870',
            downColor: '#e5384a',
            borderUpColor: '#00a870',
            borderDownColor: '#e5384a',
            wickUpColor: '#00a870',
            wickDownColor: '#e5384a',
            priceFormat,
          })
        : chart.addAreaSeries({
            lineColor: '#0b4fd8',
            lineWidth: 2,
            topColor: 'rgba(11, 79, 216, 0.22)',
            bottomColor: 'rgba(11, 79, 216, 0.01)',
            priceFormat,
          });

    seriesRef.current = series;
    return () => {
      // On unmount React runs this component's cleanups in the order the
      // effects were declared, so the chart is destroyed before this runs —
      // and removeSeries on a destroyed chart throws, which took the whole
      // app down the moment anyone left the chart screen. The chart effect
      // nulls the ref as it goes, so this is how we tell the two cases apart:
      // still the live chart means a series swap, null means teardown.
      if (chartRef.current === chart) chart.removeSeries(series);
      seriesRef.current = null;
    };
  }, [kind, precision]);

  // -------------------------------------------------------- load timeframe
  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await api.get<{ candles: Candle[] }>(
          '/market/candles?tf=' + timeframe + '&symbol=' + symbol
        );
        if (cancelled || !seriesRef.current) return;

        if (kind === 'candle') {
          const bars: CandlestickData[] = res.candles.map((c) => ({
            time: c.time as UTCTimestamp,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          }));
          (seriesRef.current as ISeriesApi<'Candlestick'>).setData(bars);
        } else {
          const line: LineData[] = res.candles.map((c) => ({
            time: c.time as UTCTimestamp,
            value: c.close,
          }));
          (seriesRef.current as ISeriesApi<'Area'>).setData(line);
        }

        barRef.current = res.candles[res.candles.length - 1] ?? null;

        // The time scale survives a series being swapped, so switching to
        // candles inherited whatever logical range the line was on and could
        // land on a single bar. Put the window back to a readable width
        // before scrolling to the live edge.
        const scale = chartRef.current?.timeScale();
        scale?.applyOptions({ barSpacing: 8 });
        scale?.scrollToRealTime();
      } catch {
        // Leave whatever is already plotted rather than blanking the chart.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [timeframe, symbol, kind]);

  // ------------------------------------------------- fold ticks into the bar
  useEffect(() => {
    return marketSocket.on((msg) => {
      if (msg.type !== 'tick' || msg.symbol !== symbol) return;
      const bucket = Math.floor(msg.ts / 1000 / stepSeconds) * stepSeconds;
      const current = barRef.current;

      const next: Candle =
        current && current.time === bucket
          ? {
              time: bucket,
              open: current.open,
              high: Math.max(current.high, msg.price),
              low: Math.min(current.low, msg.price),
              close: msg.price,
            }
          : {
              time: bucket,
              open: current ? current.close : msg.price,
              high: msg.price,
              low: msg.price,
              close: msg.price,
            };

      barRef.current = next;
      const series = seriesRef.current;
      if (!series) return;

      if (kindRef.current === 'candle') {
        (series as ISeriesApi<'Candlestick'>).update({
          time: next.time as UTCTimestamp,
          open: next.open,
          high: next.high,
          low: next.low,
          close: next.close,
        });
      } else {
        (series as ISeriesApi<'Area'>).update({
          time: next.time as UTCTimestamp,
          value: next.close,
        });
      }
    });
  }, [stepSeconds, symbol]);

  // ------------------------------------------------------------- zoom controls
  const zoom = useCallback((factor: number) => {
    const scale = chartRef.current?.timeScale();
    if (!scale) return;
    const range = scale.getVisibleLogicalRange();
    if (!range) return;
    const span = range.to - range.from;
    const next = span * factor;
    const centre = (range.from + range.to) / 2;
    scale.setVisibleLogicalRange({ from: centre - next / 2, to: centre + next / 2 });
  }, []);

  const reset = useCallback(() => {
    chartRef.current?.timeScale().scrollToRealTime();
    chartRef.current?.timeScale().applyOptions({ barSpacing: 8 });
  }, []);

  return (
    <div className="chart-wrap">
      <div className="chart-bar">
        <div className="tf-switch" role="group" aria-label="Timeframe">
          {TIMEFRAMES.map((tf) => (
            <button key={tf.id} onClick={() => setTimeframe(tf.id)} aria-pressed={timeframe === tf.id}>
              {tf.label}
            </button>
          ))}
        </div>

        <div className="kind-switch" role="group" aria-label="Chart type">
          <button aria-pressed={kind === 'area'} onClick={() => setKind('area')} aria-label="Line">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M3 16l5-5 4 3 9-9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
          <button aria-pressed={kind === 'candle'} onClick={() => setKind('candle')} aria-label="Candles">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M8 3v4M8 17v4M16 2v5M16 15v7" strokeLinecap="round" />
              <rect x="5.5" y="7" width="5" height="10" rx="1" />
              <rect x="13.5" y="7" width="5" height="8" rx="1" />
            </svg>
          </button>
        </div>
      </div>

      <div className="chart-canvas" ref={boxRef} />

      {/* Deriv puts these at the bottom-left of the chart, and they earn the
          space on a phone: a pinch next to a trade button is easy to get
          wrong, and a mis-pinch on a trading screen is not a small thing. */}
      <div className="chart-zoom" role="group" aria-label="Zoom">
        <button onClick={() => zoom(0.7)} aria-label="Zoom in">+</button>
        <button onClick={reset} aria-label="Back to now">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M3 12h6M15 12h6M12 3v6M12 15v6" strokeLinecap="round" />
            <circle cx="12" cy="12" r="2.5" />
          </svg>
        </button>
        <button onClick={() => zoom(1.4)} aria-label="Zoom out">−</button>
      </div>

      {!connected && <div className="chart-stale">Reconnecting to the market feed…</div>}
    </div>
  );
}
