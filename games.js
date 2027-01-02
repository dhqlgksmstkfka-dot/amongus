'use strict';
// QR 미션의 미니게임. GAMES[key](영역, 안내문, 완료함수) 형식.
// 영역(.arena)은 게임마다 새로 만들어지며, 화면이 닫히면 영역과 함께 사라진다.
(() => {
  const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  const make = (parent, cls, text, x, y) => {
    const el = document.createElement('div');
    el.className = cls; el.textContent = text;
    if (x !== undefined) { el.style.left = `${x}%`; el.style.top = `${y}%`; }
    parent.append(el);
    return el;
  };
  const center = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
  const near = (e, el, d = 55) => Math.hypot(e.clientX - center(el).x, e.clientY - center(el).y) < d;
  // 손가락을 댄 채 움직이는 동작
  function drag(arena, move, up = () => {}) {
    let on = false;
    arena.onpointerdown = (e) => { on = true; arena.setPointerCapture(e.pointerId); move(e, true); };
    arena.onpointermove = (e) => on && move(e, false);
    arena.onpointerup = arena.onpointercancel = (e) => { on = false; up(e); };
  }

  // 여러 개를 문질러 없애기
  function scrub(arena, hint, done, icon, spots, label) {
    const list = spots.map(([x, y]) => ({ el: make(arena, 'item', icon, x, y), hp: 1 }));
    let last = null;
    drag(arena, (e) => {
      const moved = last ? Math.hypot(e.clientX - last.x, e.clientY - last.y) : 0;
      last = { x: e.clientX, y: e.clientY };
      for (const s of list) {
        if (s.hp > 0 && near(e, s.el)) { s.hp = Math.max(0, s.hp - moved / 300); s.el.style.opacity = s.hp; }
      }
      const left = list.filter((s) => s.hp > 0).length;
      hint.textContent = left ? `${label} ${left}개 남음` : '완료!';
      if (!left) done();
    }, () => { last = null; });
  }

  // 아이콘을 끌어서 목표에 놓기
  function place(arena, done, icon, from, targetIcon, to) {
    const target = make(arena, 'item big', targetIcon, ...to), item = make(arena, 'item', icon, ...from);
    let held = false;
    drag(arena, (e, start) => {
      if (start) held = near(e, item);
      if (!held) return;
      const box = arena.getBoundingClientRect();
      item.style.left = `${e.clientX - box.left}px`; item.style.top = `${e.clientY - box.top}px`;
    }, (e) => {
      if (held && near(e, target, 45)) return done();
      held = false; item.style.left = `${from[0]}%`; item.style.top = `${from[1]}%`;
    });
  }

  // 두더지 잡기 방식: 5번 잡으면 끝
  function whack(arena, hint, done, icon) {
    const grid = make(arena, 'grid3', '');
    const cells = Array.from({ length: 9 }, () => {
      const b = document.createElement('button'); grid.append(b); return b;
    });
    let hits = 0, at = -1, timer;
    const pop = () => {
      if (!arena.isConnected || hits >= 5) return;
      if (at >= 0) cells[at].textContent = '';
      let next; do next = Math.floor(Math.random() * 9); while (next === at);
      at = next; cells[at].textContent = icon;
      timer = setTimeout(pop, 900);
    };
    cells.forEach((b, i) => (b.onpointerdown = () => {
      if (i !== at || !b.textContent) return;
      b.textContent = '💥'; hits++; at = -1; clearTimeout(timer);
      hint.textContent = `${hits}/5 마리`;
      if (hits >= 5) return done();
      setTimeout(() => { b.textContent = ''; pop(); }, 250);
    }));
    hint.textContent = '0/5 마리';
    pop();
  }

  // 배선 연결: 왼쪽 선을 끌어 같은 색의 오른쪽 단자에 놓는다.
  function wires(arena, hint, done) {
    const colors = ['#ff5470', '#4d8dff', '#ffcc4d', '#d16bff'];
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    arena.append(svg);
    const ends = (side, list) => list.map((color, i) => {
      const el = make(arena, `plug ${side}`, '', side === 'left' ? 8 : 92, 14 + i * 24);
      el.style.background = color; el.dataset.color = color;
      return el;
    });
    const left = ends('left', shuffle(colors)), right = ends('right', shuffle(colors));
    const point = (x, y) => { const b = arena.getBoundingClientRect(); return { x: x - b.left, y: y - b.top }; };
    const pos = (el) => { const c = center(el); return point(c.x, c.y); };
    let from = null, line = null, count = 0;
    drag(arena, (e, start) => {
      if (start) {
        from = left.find((el) => !el.dataset.ok && near(e, el, 40)) || null;
        if (!from) return;
        line = document.createElementNS(ns, 'line');
        line.setAttribute('stroke', from.dataset.color);
        const a = pos(from);
        line.setAttribute('x1', a.x); line.setAttribute('y1', a.y);
        svg.append(line);
      }
      if (!from) return;
      const p = point(e.clientX, e.clientY);
      line.setAttribute('x2', p.x); line.setAttribute('y2', p.y);
    }, (e) => {
      if (!from) return;
      const to = right.find((el) => el.dataset.color === from.dataset.color);
      if (near(e, to, 40)) {
        const b = pos(to);
        line.setAttribute('x2', b.x); line.setAttribute('y2', b.y);
        from.dataset.ok = '1'; count++;
        if (count === 4) done();
      } else line.remove();
      from = null;
    });
    hint.textContent = '같은 색끼리 선을 끌어 연결하세요';
  }

  // 라디오 주파수 맞추기: 아래 횡파를 위 횡파에 맞춘다. 노브 = 진동수, 페이더 = 크기(진폭).
  function radio(arena, hint, done) {
    const FREQ = [1, 6], AMP = [0.15, 1], TOL_F = 0.25, TOL_A = 0.08;
    const rand = ([lo, hi]) => lo + Math.random() * (hi - lo);
    const target = { f: rand([1.5, 5.5]), a: rand([0.3, 0.9]) };
    let f, a;
    do { f = rand(FREQ); a = rand(AMP); } while (Math.abs(f - target.f) < 1 || Math.abs(a - target.a) < 0.2);
    arena.innerHTML = `<div class="screens">
        <div class="wave"><span>수신 신호</span><svg viewBox="0 0 200 100" preserveAspectRatio="none"><polyline class="goal"/></svg></div>
        <div class="wave"><span>내 신호</span><svg viewBox="0 0 200 100" preserveAspectRatio="none"><polyline class="mine"/></svg></div>
      </div><div class="controls">
        <div class="knob-dial"><i></i></div><small>진동수</small>
        <div class="fader"><i></i></div><small>크기</small>
      </div>`;
    const $ = (q) => arena.querySelector(q);
    const points = (freq, amp) => Array.from({ length: 201 }, (_, x) => `${x},${(50 - amp * 45 * Math.sin((x / 200) * freq * 2 * Math.PI)).toFixed(1)}`).join(' ');
    const knob = $('.knob-dial'), fader = $('.fader');
    const ratio = (v, [lo, hi]) => (v - lo) / (hi - lo);
    const clamp = (v, [lo, hi]) => Math.max(lo, Math.min(hi, v));
    const draw = () => {
      $('.mine').setAttribute('points', points(f, a));
      knob.style.transform = `rotate(${-135 + 270 * ratio(f, FREQ)}deg)`;
      fader.firstElementChild.style.bottom = `${ratio(a, AMP) * 100}%`;
    };
    // 노브: 위·오른쪽으로 끌면 커지고, 아래·왼쪽으로 끌면 작아진다.
    let last = null;
    drag(knob, (e, start) => {
      if (!start && last) f = clamp(f + (e.clientX - last.x - (e.clientY - last.y)) / 40, FREQ);
      last = { x: e.clientX, y: e.clientY };
      draw();
    });
    drag(fader, (e) => {
      const r = fader.getBoundingClientRect();
      a = clamp(AMP[0] + ((r.bottom - e.clientY) / r.height) * (AMP[1] - AMP[0]), AMP);
      draw();
    });
    $('.goal').setAttribute('points', points(target.f, target.a));
    draw();
    let held = 0;
    const check = () => {
      if (!arena.isConnected) return;
      const ok = Math.abs(f - target.f) <= TOL_F && Math.abs(a - target.a) <= TOL_A;
      held = ok ? held + 100 : 0;
      arena.classList.toggle('matched', ok);
      hint.textContent = ok ? '신호가 맞았어요! 잠시 그대로…' : '아래 파형을 위 파형에 맞추세요';
      if (held >= 1200) { hint.textContent = '통신 복구!'; return done(); }
      setTimeout(check, 100);
    };
    check();
  }

  window.GAMES = {
    radio,
    eat(arena, hint, done) {
      let left = 6;
      ['🍚', '🍲', '🍗', '🥗', '🍙', '🍎'].forEach((food, i) => {
        const el = make(arena, 'item', food, 20 + (i % 3) * 30, 32 + Math.floor(i / 3) * 36);
        let bites = 2;
        el.onpointerdown = () => {
          if (!bites) return;
          el.style.opacity = --bites / 2;
          if (!bites && !--left) done();
        };
      });
      hint.textContent = '음식을 두 번씩 눌러 다 먹으세요';
    },
    tidy(arena, hint, done) {
      let next = 0;
      const spots = shuffle([[22, 28], [70, 24], [48, 55], [24, 76], [76, 72]]);
      [6, 5, 4, 3, 2].forEach((size, i) => {
        const el = make(arena, 'item', '🍽️', ...spots[i]);
        el.style.fontSize = `${size}rem`;
        el.onpointerdown = (e) => {
          e.stopPropagation();
          if (i !== next) { hint.textContent = '남은 것 중 가장 큰 그릇부터!'; return; }
          el.remove(); next++;
          hint.textContent = `${next}/5`;
          if (next === 5) done();
        };
      });
      hint.textContent = '큰 그릇부터 차례로 누르세요';
    },
    wash(arena, hint, done) {
      make(arena, 'item plate', '', 50, 50);
      scrub(arena, hint, done, '🟤', [[38, 35], [62, 38], [50, 52], [40, 68], [63, 66]], '얼룩');
      hint.textContent = '얼룩을 문질러 닦으세요';
    },
    ingredients(arena, hint, done) {
      const all = shuffle(['🥕', '🥚', '🧅', '🥔', '🍅', '🥬', '🧀', '🥩', '🐟']);
      const need = new Set(shuffle(all).slice(0, 3));
      const grid = make(arena, 'grid3', '');
      hint.innerHTML = `꺼낼 재료: <span class="need">${[...need].join(' ')}</span>`;
      all.forEach((food) => {
        const b = document.createElement('button');
        b.textContent = food; grid.append(b);
        b.onclick = () => {
          if (!need.has(food)) { b.classList.add('wrong'); setTimeout(() => b.classList.remove('wrong'), 400); return; }
          need.delete(food); b.textContent = '✅'; b.disabled = true;
          if (!need.size) done();
        };
      });
    },
    stove(arena, hint, done) {
      const fire = make(arena, 'item big', '🍳', 50, 35), knob = make(arena, 'item knob', '🔘', 50, 75);
      let timer = null, ms = 0;
      const stop = () => { clearInterval(timer); timer = null; ms = 0; knob.style.transform = ''; };
      knob.onpointerdown = (e) => {
        knob.setPointerCapture(e.pointerId);
        timer ??= setInterval(() => {
          if (!arena.isConnected) return stop();
          ms += 100;
          knob.style.transform = `translate(-50%,-50%) rotate(${ms * 0.09}deg)`;
          hint.textContent = ms % 200 ? '틱…' : '틱틱…';
          if (ms >= 2500) { stop(); fire.textContent = '🔥'; hint.textContent = '불이 붙었어요!'; done(); }
        }, 100);
      };
      knob.onpointerup = knob.onpointercancel = () => { if (timer) hint.textContent = '불이 붙을 때까지 계속 누르세요'; stop(); };
      hint.textContent = '손잡이를 꾹 누르고 있으세요';
    },
    serve(arena, hint, done) {
      const foods = ['🍝', '🍔', '🍣'];
      const orders = shuffle(foods);
      const guests = shuffle(['🧑', '👵', '👦']).map((g, i) => {
        const el = make(arena, 'item guest', `${g}💭${orders[i]}`, 50, 16 + i * 22);
        el.dataset.food = orders[i];
        return el;
      });
      let picked = null, served = 0;
      shuffle(foods).forEach((food, i) => {
        const el = make(arena, 'item dish', food, 20 + i * 30, 86);
        el.onpointerdown = () => { arena.querySelectorAll('.dish').forEach((d) => d.classList.remove('picked')); el.classList.add('picked'); picked = el; };
      });
      guests.forEach((g) => (g.onpointerdown = () => {
        if (!picked) { hint.textContent = '먼저 아래 음식을 고르세요'; return; }
        if (picked.textContent !== g.dataset.food) { hint.textContent = '주문한 음식이 아니에요'; return; }
        picked.remove(); picked = null; g.textContent += ' ✅'; g.onpointerdown = null;
        if (++served === 3) done();
      }));
      hint.textContent = '음식을 고른 뒤 주문한 손님을 누르세요';
    },
    wire1: wires, wire2: wires, wire3: wires,
    pillow(arena, hint, done) {
      make(arena, 'pillow', '', 50, 50);
      scrub(arena, hint, done, '〰️', [[30, 42], [52, 38], [70, 46], [40, 60], [63, 62]], '주름');
      hint.textContent = '베개의 주름을 문질러 펴세요';
    },
    blanket(arena, hint, done) {
      make(arena, 'item big', '🛏️', 50, 14);
      const sheet = make(arena, 'blanket', '⬆️ 이불');
      let from = null;
      drag(arena, (e, start) => {
        const box = arena.getBoundingClientRect();
        if (start) from = e.clientY - box.top > box.height * 0.6 ? true : null;
        if (!from) return;
        const top = Math.max(22, Math.min(75, (100 * (e.clientY - box.top)) / box.height));
        sheet.style.top = `${top}%`;
        if (top <= 22) { from = null; done(); }
      }, () => { if (from) sheet.style.top = '75%'; from = null; });
      hint.textContent = '이불을 잡고 위까지 끌어 올리세요';
    },
    mouse(arena, hint, done) { whack(arena, hint, done, '🐭'); },
    bug(arena, hint, done) { arena.classList.add('screen'); whack(arena, hint, done, '🐛'); },
    pacifier(arena, hint, done) {
      hint.textContent = '쪽쪽이를 끌어서 아기 입에 물려 주세요';
      place(arena, done, '🍭', [50, 85], '👶', [50, 35]);
      arena.lastChild.classList.add('pacifier');
      arena.lastChild.textContent = '';
    },
    sleep(arena, hint, done) {
      const baby = make(arena, 'item big', '👶', 50, 50);
      let side = 0, n = 0;
      drag(arena, (e) => {
        const box = arena.getBoundingClientRect(), x = (e.clientX - box.left) / box.width;
        baby.style.left = `${Math.max(20, Math.min(80, x * 100))}%`;
        const now = x < 0.33 ? -1 : x > 0.67 ? 1 : 0;
        if (!now || now === side) return;
        side = now; n++;
        hint.textContent = `토닥토닥 ${n}/10`;
        if (n === 10) { baby.textContent = '😴'; done(); }
      });
      hint.textContent = '좌우로 살살 흔들어 재워 주세요';
    },
  };
})();
