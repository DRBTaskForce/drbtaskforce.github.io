module.exports = () => {
  const snapshot = require('../assets/data/market-snapshot.json');
  const hourly = snapshot.intervals?.[60]?.candles || snapshot.candles;
  const latest = (snapshot.intervals?.[1]?.candles || snapshot.candles).at(-1);
  return { time: latest.time, close: latest.close,
    candles: hourly.slice(-24).map(({ close }) => ({ close })) };
};
