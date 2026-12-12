(() => {
  'use strict';
  const ns = 'http://www.w3.org/2000/svg';
  const modes = {ruler:'Ruler', arrow:'Arrow', line:'Trend line', level:'Price level'};
  const glyphs = {ruler:'↔', arrow:'↗', line:'╱', level:'─'};
  const instructions = {
    ruler:'Choose two prices to measure the percentage change.',
    arrow:'Choose the tail, then the tip of the arrow.',
    line:'Choose the start and end of the trend line.',
    level:'Choose a price for the horizontal level.',
  };
  function svg(tag, attrs) {
    const el = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
  }
  function mount({root, chartElement, chart, getSeries, getBars}) {
    const frame = chartElement.parentElement;
    const layer = svg('svg', {class:'market-draw-layer', 'aria-label':'Draw on the price chart', tabindex:'-1'});
    frame.append(layer);
    const group = document.createElement('div');
    group.className = 'market-draw-buttons';
    group.setAttribute('role','group');
    group.setAttribute('aria-label','Chart drawing tools');
    const status = document.createElement('span');
    status.className = 'market-draw-status';
    status.setAttribute('role','status');
    root.append(group,status);
    const marks = [], buttons = {};
    let mode = '', start = null, preview = null, keyPoint = null;
    function button(label, action) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label; b.addEventListener('click',action);
      group.append(b);
      return b;
    }
    for (const [id,label] of Object.entries(modes)) {
      const b = button(label, () => select(mode === id ? '' : id));
      const icon = document.createElement('span');
      icon.textContent = glyphs[id]; icon.setAttribute('aria-hidden','true');
      b.prepend(icon); buttons[id] = b;
    }
    const undo = button('Undo', () => {marks.pop(); select('');});
    const cancel = button('Cancel', () => select(''));
    const scale = chart.timeScale();
    function size() {
      const pane = chart.paneSize(0);
      return {w:pane.width,h:pane.height};
    }
    function coords(p) {
      let x = scale.timeToCoordinate(p.time);
      if (x == null) {
        const bars = getBars();
        let lo = 0, hi = bars.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (bars[mid].time < p.time) lo = mid + 1;
          else hi = mid;
        }
        const before = bars[lo - 1], after = bars[lo];
        if (before && after) {
          const fraction = (p.time - before.time) / (after.time - before.time);
          x = scale.logicalToCoordinate(lo - 1 + fraction);
        }
      }
      const y = getSeries()?.priceToCoordinate(p.price);
      return x == null || y == null ? null : {x,y};
    }
    function point(x,y) {
      const time = scale.coordinateToTime(x), price = getSeries()?.coordinateToPrice(y);
      if (!Number.isFinite(time) || !Number.isFinite(price) || price <= 0) return null;
      return {time,price};
    }
    function redraw() {
      const {w,h} = size();
      layer.style.width = w + 'px'; layer.style.height = h + 'px';
      layer.setAttribute('viewBox', '0 0 '+Math.max(w,1)+' '+Math.max(h,1));
      layer.replaceChildren();
      for (const m of [...marks, ...(start ? [{type:mode,a:start,b:preview || start}] : [])]) {
        const a = coords(m.a), b = coords(m.b);
        const y = getSeries()?.priceToCoordinate(m.a.price);
        if (m.type === 'level' && y != null) {
          layer.append(svg('line',{x1:0,x2:w,y1:y,y2:y,class:'draw-level'}));
          continue;
        }
        if (!a || !b) continue;
        const dx=b.x-a.x, dy=b.y-a.y, angle=Math.atan2(dy,dx);
        const pct=(m.b.price/m.a.price-1)*100;
        const stroke=m.type==='ruler' ? (pct<0?'#b44755':'#16765e') : '#365dc1';
        layer.append(svg('line',{x1:a.x,y1:a.y,x2:b.x,y2:b.y,stroke}));
        if (m.type==='arrow') {
          const wing = d => [b.x-12*Math.cos(angle+d), b.y-12*Math.sin(angle+d)].join(',');
          layer.append(svg('polygon',{points:[wing(-0.46),[b.x,b.y].join(','),wing(0.46)].join(' '),fill:stroke}));
        } else if (m.type==='ruler') {
          const label=(pct>0?'+':'')+pct.toFixed(2)+'%';
          const width=label.length*8+16;
          const x=Math.max(width/2,Math.min(w-width/2,(a.x+b.x)/2));
          const y=Math.max(24,Math.min(h-2,(a.y+b.y)/2-8));
          layer.append(svg('rect',{x:x-width/2,y:y-20,width,height:23,rx:6,fill:stroke}));
          const text=svg('text',{x,y:y-4,'text-anchor':'middle',fill:'white'});
          text.textContent=label; layer.append(text);
        }
        layer.append(svg('circle',{cx:a.x,cy:a.y,r:3.5,fill:'white',stroke}));
      }
      undo.disabled=!marks.length;
    }
    function select(next) {
      const old=mode;
      mode=next; start=preview=keyPoint=null;
      frame.dataset.drawing=String(Boolean(mode));
      for (const [id,b] of Object.entries(buttons)) b.setAttribute('aria-pressed',String(mode===id));
      status.textContent=instructions[mode] || '';
      cancel.hidden=!mode;
      if (mode) layer.focus({preventScroll:true});
      else if (old) buttons[old].focus({preventScroll:true});
      redraw();
    }
    function place(p) {
      if (!p || !mode) return;
      if (!start && mode!=='level') { start=preview=p; status.textContent='Choose the endpoint. Escape cancels.'; redraw(); return; }
      const result=mode==='ruler' ? ((p.price/start.price-1)*100).toFixed(2)+'% change' : '';
      marks.push({type:mode,a:start || p,b:p}); select(''); status.textContent=result;
    }
    function fromEvent(e) {
      const box=layer.getBoundingClientRect();
      return point(e.clientX-box.left,e.clientY-box.top);
    }
    layer.addEventListener('pointerdown',e=>{if(e.button===0 && mode){e.preventDefault();place(fromEvent(e));}});
    layer.addEventListener('pointermove',e=>{if(start){preview=fromEvent(e);redraw();}});
    layer.addEventListener('keydown',e=>{
      if (!mode) return;
      if (e.key==='Escape') {select(''); return;}
      if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Enter',' '].includes(e.key)) return;
      e.preventDefault(); const {w,h}=size();
      keyPoint ||= {x:w/2,y:h/2};
      if (e.key==='Enter' || e.key===' ') {place(point(keyPoint.x,keyPoint.y));return;}
      const delta=e.shiftKey?20:6;
      keyPoint.x=Math.max(1,Math.min(w-1,keyPoint.x+({'ArrowRight':delta,'ArrowLeft':-delta}[e.key]||0)));
      keyPoint.y=Math.max(1,Math.min(h-1,keyPoint.y+({'ArrowDown':delta,'ArrowUp':-delta}[e.key]||0)));
      preview=point(keyPoint.x,keyPoint.y);redraw();
      layer.append(svg('circle',{cx:keyPoint.x,cy:keyPoint.y,r:5,stroke:'#365dc1',fill:'white'}));
    });
    // Price-axis drags can rescale the pane without changing its time range.
    chartElement.addEventListener('pointermove',e=>{if(e.buttons && marks.length) requestAnimationFrame(redraw);});
    chartElement.addEventListener('wheel',()=>requestAnimationFrame(redraw),{passive:true});
    scale.subscribeVisibleLogicalRangeChange(redraw);
    new ResizeObserver(redraw).observe(chartElement);
    select('');
    return {redraw};
  }
  window.DRBMarketDraw={mount};
})();
