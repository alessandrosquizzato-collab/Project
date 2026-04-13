/* =============================================================
   QuantEngine – app.js
   Full browser-side backtesting engine + Lightweight Charts UI
   ============================================================= */

(function () {
    'use strict';

    // ─────────────────────────────────────────────────────────
    //  STATE
    // ─────────────────────────────────────────────────────────
    let currentTF   = '1h';
    let chartData   = [];           // [{time, open, high, low, close}]
    let priceChart  = null;         // LWC chart instance – price
    let rsiChart    = null;
    let macdChart   = null;

    // Hard-code seeds per symbol (so same symbol always looks the same)
    const SEEDS = { EURUSD: 42, GBPUSD: 77, USDJPY: 13, AUDUSD: 91, USDCHF: 55 };

    // TF → number of candles to generate
    const TF_CANDLES = { '1m':1440, '5m':1008, '15m':672, '1h':720, '4h':360, '1d':500 };

    // Starting prices per symbol
    const START_PRICES = { EURUSD:1.10, GBPUSD:1.27, USDJPY:149.0, AUDUSD:0.655, USDCHF:0.898 };

    // TF → seconds between candles (for LWC time axis)
    const TF_SECS = { '1m':60, '5m':300, '15m':900, '1h':3600, '4h':14400, '1d':86400 };

    // ─────────────────────────────────────────────────────────
    //  SEEDED PRNG  (mulberry32 — lightweight, deterministic)
    // ─────────────────────────────────────────────────────────
    function makePRNG(seed) {
        let s = seed;
        return function () {
            s |= 0; s = s + 0x6D2B79F5 | 0;
            let t = Math.imul(s ^ s >>> 15, 1 | s);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    // ─────────────────────────────────────────────────────────
    //  DATA GENERATION
    // ─────────────────────────────────────────────────────────
    function generateOHLC(symbol, tf) {
        const rand     = makePRNG(SEEDS[symbol] || 42);
        const count    = TF_CANDLES[tf]  || 500;
        const vol      = symbol === 'USDJPY' ? 0.003 : 0.0025;
        const startTs  = Math.floor(new Date('2023-01-01').getTime() / 1000);
        const step     = TF_SECS[tf] || 3600;
        let   close    = START_PRICES[symbol] || 1.10;
        const data     = [];

        for (let i = 0; i < count; i++) {
            const change = (rand() - 0.5) * 2 * vol;
            close = close * (1 + change);
            const open   = close * (1 + (rand() - 0.5) * 0.001);
            const spread = Math.abs(rand()) * vol * 0.8;
            const high   = Math.max(open, close) + spread * rand();
            const low    = Math.min(open, close) - spread * rand();
            data.push({ time: startTs + i * step, open, high, low, close });
        }
        return data;
    }

    // ─────────────────────────────────────────────────────────
    //  INDICATORS
    // ─────────────────────────────────────────────────────────
    const closes = d => d.map(c => c.close);
    const toSeries = (vals, data) =>
        vals.map((v, i) => v !== null ? { time: data[i].time, value: v } : null).filter(Boolean);

    function calcSMA(data, period) {
        const c = closes(data);
        return c.map((_, i) => {
            if (i < period - 1) return null;
            return c.slice(i - period + 1, i + 1).reduce((a, b) => a + b, 0) / period;
        });
    }

    function calcEMA(data, period) {
        const c = closes(data);
        const k = 2 / (period + 1);
        const ema = new Array(c.length).fill(null);
        let prev = null;
        for (let i = 0; i < c.length; i++) {
            if (i < period - 1) continue;
            if (prev === null) {
                prev = c.slice(0, period).reduce((a, b) => a + b, 0) / period;
                ema[i] = prev;
            } else {
                prev = c[i] * k + prev * (1 - k);
                ema[i] = prev;
            }
        }
        return ema;
    }

    function calcBollingerBands(data, period, stdMult) {
        const sma = calcSMA(data, period);
        const c   = closes(data);
        const upper = [], lower = [];
        sma.forEach((m, i) => {
            if (m === null) { upper.push(null); lower.push(null); return; }
            const slice = c.slice(i - period + 1, i + 1);
            const mean  = slice.reduce((a, b) => a + b, 0) / period;
            const std   = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
            upper.push(m + stdMult * std);
            lower.push(m - stdMult * std);
        });
        return { mid: sma, upper, lower };
    }

    function calcRSI(data, period) {
        const c = closes(data);
        const rsi = new Array(c.length).fill(null);
        if (c.length < period + 1) return rsi;

        let gains = 0, losses = 0;
        for (let i = 1; i <= period; i++) {
            const d = c[i] - c[i - 1];
            if (d >= 0) gains += d; else losses -= d;
        }
        let avgGain = gains / period, avgLoss = losses / period;
        rsi[period] = 100 - 100 / (1 + avgGain / (avgLoss || 1e-10));

        for (let i = period + 1; i < c.length; i++) {
            const d = c[i] - c[i - 1];
            avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
            avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
            rsi[i] = 100 - 100 / (1 + avgGain / (avgLoss || 1e-10));
        }
        return rsi;
    }

    function calcMACD(data, fast, slow, signal) {
        const emaFast   = calcEMA(data, fast);
        const emaSlow   = calcEMA(data, slow);
        const macdLine  = emaFast.map((f, i) => f !== null && emaSlow[i] !== null ? f - emaSlow[i] : null);

        // Signal = EMA of MACD
        const k   = 2 / (signal + 1);
        const sig = new Array(macdLine.length).fill(null);
        let prev  = null, firstIdx = null;
        for (let i = 0; i < macdLine.length; i++) {
            if (macdLine[i] === null) continue;
            if (firstIdx === null) firstIdx = i;
            const span = i - firstIdx;
            if (span < signal - 1) continue;
            if (prev === null) {
                prev = macdLine.slice(firstIdx, i + 1).reduce((a, b) => a + (b || 0), 0) / signal;
            } else {
                prev = macdLine[i] * k + prev * (1 - k);
            }
            sig[i] = prev;
        }
        const hist = macdLine.map((m, i) => m !== null && sig[i] !== null ? m - sig[i] : null);
        return { macdLine, signal: sig, histogram: hist };
    }

    // ─────────────────────────────────────────────────────────
    //  BACKTEST ENGINE
    // ─────────────────────────────────────────────────────────
    function runBacktest(data, fastSMA, slowSMA) {
        const fast = calcSMA(data, fastSMA);
        const slow = calcSMA(data, slowSMA);

        let trades = [], position = 0, currentTrade = null;

        for (let i = 1; i < data.length; i++) {
            if (fast[i] === null || slow[i] === null) continue;
            const prevCross = fast[i - 1] !== null && slow[i - 1] !== null ? fast[i - 1] - slow[i - 1] : 0;
            const currCross = fast[i] - slow[i];

            if (prevCross <= 0 && currCross > 0 && position === 0) {
                position = 1;
                currentTrade = { type: 'BUY', entryDate: data[i].time, entryPrice: data[i].close };
            } else if (prevCross >= 0 && currCross < 0 && position === 1) {
                position = 0;
                currentTrade.exitDate  = data[i].time;
                currentTrade.exitPrice = data[i].close;
                currentTrade.pnl       = (currentTrade.exitPrice - currentTrade.entryPrice) / currentTrade.entryPrice;
                trades.push(currentTrade);
                currentTrade = null;
            }
        }
        // Close open trade at last candle
        if (currentTrade) {
            const last = data[data.length - 1];
            currentTrade.exitDate  = last.time;
            currentTrade.exitPrice = last.close;
            currentTrade.pnl       = (currentTrade.exitPrice - currentTrade.entryPrice) / currentTrade.entryPrice;
            trades.push(currentTrade);
        }

        const totalPnl  = trades.reduce((s, t) => s + t.pnl, 0) * 100;
        const winningTrades = trades.filter(t => t.pnl > 0);
        const winRate   = trades.length ? (winningTrades.length / trades.length) * 100 : 0;
        const pnls      = trades.map(t => t.pnl * 100);
        const best      = pnls.length ? Math.max(...pnls) : 0;
        const worst     = pnls.length ? Math.min(...pnls) : 0;

        return { trades, totalPnl, winRate, best, worst };
    }

    // ─────────────────────────────────────────────────────────
    //  CHART  HELPERS
    // ─────────────────────────────────────────────────────────
    const chartOpts = (container) => ({
        layout:  { background: { color: 'transparent' }, textColor: '#94a3b8' },
        grid:    { vertLines: { color: 'rgba(255,255,255,.04)' }, horzLines: { color: 'rgba(255,255,255,.04)' } },
        crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
        rightPriceScale: { borderColor: 'rgba(255,255,255,.07)' },
        timeScale: { borderColor: 'rgba(255,255,255,.07)', timeVisible: true, secondsVisible: false },
        width:  container.clientWidth,
        height: container.clientHeight,
    });

    function destroyChart(ref) { try { ref.remove(); } catch (_) {} }

    function buildPriceChart(data) {
        const container = document.getElementById('price-chart');
        if (priceChart) destroyChart(priceChart);
        priceChart = LightweightCharts.createChart(container, chartOpts(container));

        // Candlestick series
        const candle = priceChart.addCandlestickSeries({
            upColor: '#10b981', downColor: '#ef4444',
            borderUpColor: '#10b981', borderDownColor: '#ef4444',
            wickUpColor: '#10b981', wickDownColor: '#ef4444',
        });
        candle.setData(data);

        return { chart: priceChart, candle };
    }

    function fmtTime(unixSec) {
        const d = new Date(unixSec * 1000);
        return d.toISOString().split('T')[0];
    }

    // ─────────────────────────────────────────────────────────
    //  RENDER
    // ─────────────────────────────────────────────────────────
    function render() {
        const symbol   = document.getElementById('symbol').value;
        const fastP    = parseInt(document.getElementById('fast-sma').value);
        const slowP    = parseInt(document.getElementById('slow-sma').value);
        const emaP     = parseInt(document.getElementById('ema-period').value);
        const bbP      = parseInt(document.getElementById('bb-period').value);
        const bbStd    = parseFloat(document.getElementById('bb-std').value);
        const rsiP     = parseInt(document.getElementById('rsi-period').value);
        const macdFast = parseInt(document.getElementById('macd-fast').value);
        const macdSlow = parseInt(document.getElementById('macd-slow').value);
        const macdSig  = parseInt(document.getElementById('macd-signal').value);

        const useSMA  = document.getElementById('ind-sma').checked;
        const useEMA  = document.getElementById('ind-ema').checked;
        const useBB   = document.getElementById('ind-bb').checked;
        const useRSI  = document.getElementById('ind-rsi').checked;
        const useMACD = document.getElementById('ind-macd').checked;

        // ── Generate data
        chartData = generateOHLC(symbol, currentTF);

        // ── Build price chart
        const { chart, candle } = buildPriceChart(chartData);

        // ── SMA
        if (useSMA) {
            const fastVals = calcSMA(chartData, fastP);
            const slowVals = calcSMA(chartData, slowP);
            const s1 = chart.addLineSeries({ color: '#3b82f6', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
            const s2 = chart.addLineSeries({ color: '#f59e0b', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
            s1.setData(toSeries(fastVals, chartData));
            s2.setData(toSeries(slowVals, chartData));
        }

        // ── EMA
        if (useEMA) {
            const emaVals = calcEMA(chartData, emaP);
            const se = chart.addLineSeries({ color: '#8b5cf6', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
            se.setData(toSeries(emaVals, chartData));
        }

        // ── Bollinger Bands
        if (useBB) {
            const bb = calcBollingerBands(chartData, bbP, bbStd);
            const addBand = (vals, color) => {
                const s = chart.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, lineStyle: 1 });
                s.setData(toSeries(vals, chartData));
            };
            addBand(bb.upper, 'rgba(139,92,246,.9)');
            addBand(bb.mid,   'rgba(139,92,246,.5)');
            addBand(bb.lower, 'rgba(139,92,246,.9)');
        }

        // ── Backtest (always run for metrics + trade markers)
        const { trades, totalPnl, winRate, best, worst } = runBacktest(chartData, fastP, slowP);

        // Draw trade markers on candle series
        if (useSMA && trades.length) {
            const markers = [];
            trades.forEach(t => {
                markers.push({ time: t.entryDate, position: 'belowBar', color: '#10b981', shape: 'arrowUp',   text: 'B' });
                markers.push({ time: t.exitDate,  position: 'aboveBar', color: '#ef4444', shape: 'arrowDown',  text: 'S' });
            });
            markers.sort((a, b) => a.time - b.time);
            candle.setMarkers(markers);
        }

        priceChart.timeScale().fitContent();

        // ── RSI sub-chart
        const rsiWrapper  = document.getElementById('rsi-wrapper');
        if (useRSI) {
            rsiWrapper.style.display = '';
            const rsiContainer = document.getElementById('rsi-chart');
            if (rsiChart) destroyChart(rsiChart);
            rsiChart = LightweightCharts.createChart(rsiContainer, {
                ...chartOpts(rsiContainer),
                height: rsiContainer.clientHeight,
            });
            const rsiVals = calcRSI(chartData, rsiP);
            const rsiSeries = rsiChart.addLineSeries({ color: '#f59e0b', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: true });
            rsiSeries.setData(toSeries(rsiVals, chartData));
            // OB / OS lines
            const ob = rsiChart.addLineSeries({ color: 'rgba(239,68,68,.45)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, lineStyle: 1 });
            ob.setData(chartData.filter((_, i) => rsiVals[i] !== null).map(c => ({ time: c.time, value: 70 })));
            const os = rsiChart.addLineSeries({ color: 'rgba(16,185,129,.45)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, lineStyle: 1 });
            os.setData(chartData.filter((_, i) => rsiVals[i] !== null).map(c => ({ time: c.time, value: 30 })));
            rsiChart.timeScale().fitContent();
            // sync crosshair
            priceChart.timeScale().subscribeVisibleLogicalRangeChange(r => { if (r) rsiChart.timeScale().setVisibleLogicalRange(r); });
            rsiChart.timeScale().subscribeVisibleLogicalRangeChange(r => { if (r) priceChart.timeScale().setVisibleLogicalRange(r); });
        } else {
            rsiWrapper.style.display = 'none';
            if (rsiChart) { destroyChart(rsiChart); rsiChart = null; }
        }

        // ── MACD sub-chart
        const macdWrapper = document.getElementById('macd-wrapper');
        if (useMACD) {
            macdWrapper.style.display = '';
            const macdContainer = document.getElementById('macd-chart');
            if (macdChart) destroyChart(macdChart);
            macdChart = LightweightCharts.createChart(macdContainer, {
                ...chartOpts(macdContainer),
                height: macdContainer.clientHeight,
            });
            const { macdLine, signal: sigLine, histogram } = calcMACD(chartData, macdFast, macdSlow, macdSig);
            const mSeries = macdChart.addLineSeries({ color: '#3b82f6', lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false });
            mSeries.setData(toSeries(macdLine, chartData));
            const sSeries = macdChart.addLineSeries({ color: '#f59e0b', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
            sSeries.setData(toSeries(sigLine, chartData));
            const hSeries = macdChart.addHistogramSeries({
                color: '#3b82f6',
                priceFormat: { type: 'price', precision: 6, minMove: 0.0001 },
                priceScaleId: '',
            });
            hSeries.setData(toSeries(histogram, chartData).map(p => ({
                ...p, color: p.value >= 0 ? 'rgba(16,185,129,.6)' : 'rgba(239,68,68,.6)'
            })));
            macdChart.timeScale().fitContent();
            priceChart.timeScale().subscribeVisibleLogicalRangeChange(r => { if (r) macdChart.timeScale().setVisibleLogicalRange(r); });
            macdChart.timeScale().subscribeVisibleLogicalRangeChange(r => { if (r) priceChart.timeScale().setVisibleLogicalRange(r); });
        } else {
            macdWrapper.style.display = 'none';
            if (macdChart) { destroyChart(macdChart); macdChart = null; }
        }

        // ── Update metrics
        const returnEl = document.getElementById('return-val');
        returnEl.textContent = (totalPnl >= 0 ? '+' : '') + totalPnl.toFixed(2) + '%';
        returnEl.className = 'metric-value ' + (totalPnl >= 0 ? 'positive' : 'negative');

        document.getElementById('win-rate-val').textContent = winRate.toFixed(1) + '%';
        document.getElementById('trades-val').textContent   = trades.length;

        const bestEl  = document.getElementById('best-val');
        const worstEl = document.getElementById('worst-val');
        bestEl.textContent  = (best >= 0 ? '+' : '') + best.toFixed(2) + '%';
        worstEl.textContent = worst.toFixed(2) + '%';

        // ── Update chart title
        document.getElementById('chart-title').textContent = `${symbol.replace('USD', '/USD').replace('USDJPY','USD/JPY').replace('AUDUSD','AUD/USD').replace('USDCHF','USD/CHF')} · ${currentTF}`;

        // ── Trade log
        const tbody = document.getElementById('trades-body');
        if (!trades.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-row">No trades generated with these parameters.</td></tr>';
        } else {
            tbody.innerHTML = trades.map((t, i) => {
                const pnlPct = (t.pnl * 100).toFixed(3);
                const pnlClass = t.pnl >= 0 ? 'pnl-positive' : 'pnl-negative';
                const pnlStr   = (t.pnl >= 0 ? '+' : '') + pnlPct + '%';
                return `<tr>
                    <td>${i + 1}</td>
                    <td><span class="badge-buy">${t.type}</span></td>
                    <td>${fmtTime(t.entryDate)}</td>
                    <td>${t.entryPrice.toFixed(5)}</td>
                    <td>${fmtTime(t.exitDate)}</td>
                    <td>${t.exitPrice.toFixed(5)}</td>
                    <td class="${pnlClass}">${pnlStr}</td>
                </tr>`;
            }).join('');
        }
    }

    // ─────────────────────────────────────────────────────────
    //  EVENT SETUP
    // ─────────────────────────────────────────────────────────
    function setupEvents() {
        // Run button
        const btn = document.getElementById('run-btn');
        if (btn) {
            btn.addEventListener('click', () => {
                btn.disabled = true;
                btn.textContent = 'Calculating…';
                setTimeout(() => {
                    try {
                        render();
                    } catch (e) {
                        console.error('Render error:', e);
                        alert('Si è verificato un errore nel calcolo o nel rendering del grafico: ' + e.message);
                    }
                    btn.disabled = false;
                    btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polygon points="5 3 19 12 5 21 5 3"/></svg> Run Backtest`;
                }, 80);
            });
        }

        // Timeframe buttons
        document.getElementById('tf-grid').addEventListener('click', e => {
            const btn = e.target.closest('.tf-btn');
            if (!btn) return;
            document.querySelectorAll('.tf-btn').forEach(b => b.classList.remove('tf-btn--active'));
            btn.classList.add('tf-btn--active');
            currentTF = btn.dataset.tf;
        });

        // Indicator toggles → show/hide params
        const pairs = [
            ['ind-sma', 'sma-params'],
            ['ind-ema', 'ema-params'],
            ['ind-bb',  'bb-params'],
            ['ind-rsi', 'rsi-params'],
            ['ind-macd','macd-params'],
        ];
        pairs.forEach(([cbId, paramsId]) => {
            const cb     = document.getElementById(cbId);
            const params = document.getElementById(paramsId);
            if (!cb || !params) return;
            cb.addEventListener('change', () => {
                params.classList.toggle('hidden', !cb.checked);
            });
        });

        // Window resize → resize charts
        window.addEventListener('resize', () => {
            const containers = [
                { chart: priceChart,  el: 'price-chart' },
                { chart: rsiChart,    el: 'rsi-chart' },
                { chart: macdChart,   el: 'macd-chart' },
            ];
            containers.forEach(({ chart, el }) => {
                if (!chart) return;
                const cont = document.getElementById(el);
                if (cont) chart.applyOptions({ width: cont.clientWidth });
            });
        });
    }

    // ─────────────────────────────────────────────────────────
    //  BOOT
    // ─────────────────────────────────────────────────────────
    document.addEventListener('DOMContentLoaded', () => {
        setupEvents();
        render(); // draw on load with defaults
    });

})();
