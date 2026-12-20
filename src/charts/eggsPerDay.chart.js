// Sealed chart: eggs per day. Runs inside the frame built by src/lib/sealedChart.ts, so it
// imports nothing. Solid line: the total of each day with entries. Dashed line: every day up
// to yesterday, with no entry counted as 0. Blue line: the average of the last 7 of those days,
// so a double collection after a missed day evens out. Tapping a day lists its entries.
(() => {
  const METRIC = 'Eggs collected';
  const DAY = 86400000;
  const WINDOW = 7;
  const dayNumber = (day) => Date.parse(day + 'T00:00:00Z') / DAY;
  const label = (n) => new Date(n * DAY).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  const el = (tag, attrs, text) => {
    const svg = ['svg', 'line', 'polyline', 'circle', 'text'].includes(tag);
    const node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => node.setAttribute(k, v));
    if (text !== undefined) node.textContent = text;
    return node;
  };

  let picked = null;
  let data = null;

  function draw() {
    const rows = data.rows.filter((r) => r.metric === METRIC);
    document.body.textContent = '';
    if (rows.length === 0) return document.body.append(el('p', {}, 'No eggs recorded yet.'));

    const days = new Map();
    rows.forEach((r) => {
      const n = dayNumber(r.day);
      if (!days.has(n)) days.set(n, { n, total: 0, entries: [] });
      days.get(n).total += r.value;
      days.get(n).entries.push(r);
    });
    const recorded = [...days.values()].sort((a, b) => a.n - b.n);
    const first = recorded[0].n;
    // Today counts only once it has an entry.
    const last = Math.max(recorded[recorded.length - 1].n, dayNumber(data.today) - 1);
    const filled = [];
    for (let n = first; n <= last; n++) filled.push({ n, total: days.has(n) ? days.get(n).total : 0 });

    // Starts once there is a full week, so early days are not averaged over fewer.
    const average = filled.slice(WINDOW - 1).map((d, i) => ({
      n: d.n,
      total: filled.slice(i, i + WINDOW).reduce((sum, e) => sum + e.total, 0) / WINDOW,
    }));

    const width = Math.max(document.documentElement.clientWidth, 260);
    const height = 220;
    const left = 30, right = 10, top = 16, bottom = 24;
    const max = Math.max(1, ...filled.map((d) => d.total));
    const x = (n) => left + (last === first ? 0.5 : (n - first) / (last - first)) * (width - left - right);
    const y = (v) => height - bottom - (v / max) * (height - top - bottom);
    const points = (list) => list.map((d) => x(d.n) + ',' + y(d.total)).join(' ');

    const svg = el('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'font-size': 11 });
    [0, Math.round(max / 2), max].forEach((v) => {
      svg.append(el('line', { x1: left, x2: width - right, y1: y(v), y2: y(v), stroke: '#e2e8f0' }));
      svg.append(el('text', { x: left - 6, y: y(v) + 4, 'text-anchor': 'end', fill: '#64748b' }, String(v)));
    });
    const ticks = Math.min(last - first, width < 420 ? 2 : 5);
    for (let i = 0; i <= ticks; i++) {
      const n = first + Math.round((ticks ? i / ticks : 0) * (last - first));
      const anchor = ticks === 0 ? 'middle' : i === 0 ? 'start' : i === ticks ? 'end' : 'middle';
      svg.append(el('text', { x: x(n), y: height - 6, 'text-anchor': anchor, fill: '#64748b' }, label(n)));
    }
    svg.append(el('polyline', { points: points(filled), fill: 'none', stroke: '#94a3b8', 'stroke-width': 1.5, 'stroke-dasharray': '4 3', 'data-line': 'zero' }));
    svg.append(el('polyline', { points: points(recorded), fill: 'none', stroke: '#dc2626', 'stroke-width': 2, 'data-line': 'recorded' }));
    svg.append(el('polyline', { points: points(average), fill: 'none', stroke: '#2563eb', 'stroke-width': 2.5, 'data-line': 'average' }));
    const averageOn = new Map(average.map((d) => [d.n, d.total]));
    const tapTarget = (n, value, attrs) => {
      const target = el('circle', { cx: x(n), cy: y(value), r: 11, fill: 'transparent', style: 'cursor:pointer', ...attrs });
      target.addEventListener('click', () => { picked = n; draw(); });
      return target;
    };
    if (averageOn.has(picked)) svg.append(el('circle', { cx: x(picked), cy: y(averageOn.get(picked)), r: 5, fill: '#2563eb', stroke: '#fff', 'stroke-width': 1.5 }));
    average.forEach((d) => svg.append(tapTarget(d.n, d.total, { 'data-average-day': label(d.n) })));
    recorded.forEach((d) => {
      const dot = el('circle', { cx: x(d.n), cy: y(d.total), r: picked === d.n ? 6 : 4, fill: '#dc2626', stroke: '#fff', 'stroke-width': 1.5 });
      svg.append(dot, tapTarget(d.n, d.total, { 'data-day': d.entries[0].day, 'data-total': d.total }));
    });
    document.body.append(svg);

    const key = el('p', { style: 'margin:4px 0;font-size:12px;color:#64748b' });
    const inColor = (color, text) => el('span', { style: 'color:' + color }, text);
    key.append(
      inColor('#dc2626', 'Red: days with entries. '),
      inColor('#94a3b8', 'Dashed: no entry counted as 0. '),
      inColor('#2563eb', average.length ? `Blue: 7-day average, now ${average[average.length - 1].total.toFixed(1)} a day. ` : ''),
      'Tap either line for a day.');
    document.body.append(key);

    if (picked === null) return;
    // A day on the blue line may have no entry of its own.
    const day = days.get(picked) || { n: picked, total: 0, entries: [] };
    const list = el('div', { style: 'font-size:13px;border-top:1px solid #e2e8f0;padding-top:6px' });
    const heading = el('strong', {}, `${label(day.n)}: `);
    heading.append(el('span', { style: 'color:#dc2626' }, String(day.total)), ' eggs');
    if (averageOn.has(day.n)) heading.append(' · 7-day average ', el('span', { style: 'color:#2563eb' }, averageOn.get(day.n).toFixed(1)));
    list.append(heading);
    day.entries.forEach((r) => {
      const time = new Date(r.time).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });
      const row = el('div', { style: 'display:flex;gap:12px;align-items:center;min-height:32px' });
      row.append(el('span', {}, `${time}: ${r.value}`));
      if (r.canEdit) {
        const edit = el('button', { type: 'button', style: 'border:0;background:none;color:#2563eb;text-decoration:underline;font:inherit;cursor:pointer' }, 'Edit observation');
        edit.addEventListener('click', () => app.open(r.observationId));
        row.append(edit);
      }
      list.append(row);
    });
    document.body.append(list);
  }

  let drawnWidth = 0;
  addEventListener('resize', () => {
    if (data && document.documentElement.clientWidth !== drawnWidth) { drawnWidth = document.documentElement.clientWidth; draw(); }
  });
  app.onData((message) => { data = message; drawnWidth = document.documentElement.clientWidth; draw(); });
})();
