// @ts-check
// カードのスワイプ。Pointer Events なので、指でもマウスでも同じ書き方で動く。
// 数値は tokens.json の swipe と architecture に合わせてある。

const SWIPE = { tapMove: 8, tapMs: 300, commit: 0.25, fling: 0.6, minFlingPx: 40, tilt: 12, flingWindowMs: 80, stopMs: 60 };

/**
 * @param {HTMLElement} el  動かすカード
 * @param {{
 *   onTap: () => void,
 *   onCommit: (dir: 1 | -1) => void,
 *   onDrag?: (ratio: number) => void,   // -1〜1。右が正
 *   isLocked: () => boolean,
 * }} handlers
 */
export function attachSwipe(el, handlers) {
  let sx = 0, sy = 0, dx = 0, st = 0, down = false, dragging = false, pointerId = -1;
  /** 離す直前の速さを測るための、最近の位置 @type {{ x: number, t: number }[]} */
  let trail = [];

  el.addEventListener('pointerdown', (e) => {
    if (handlers.isLocked() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    down = true; dragging = false; sx = e.clientX; sy = e.clientY; dx = 0; st = performance.now(); pointerId = e.pointerId;
    trail = [{ x: 0, t: st }];
  });

  el.addEventListener('pointermove', (e) => {
    if (!down || e.pointerId !== pointerId) return;
    dx = e.clientX - sx;
    const dy = e.clientY - sy;
    const now = performance.now();
    trail.push({ x: dx, t: now });
    while (trail.length > 2 && now - trail[0].t > SWIPE.flingWindowMs) trail.shift();
    if (!dragging) {
      if (Math.abs(dx) <= SWIPE.tapMove || Math.abs(dx) <= Math.abs(dy)) return;
      dragging = true;
      el.setPointerCapture(pointerId);
      el.classList.add('dragging');
    }
    const w = el.offsetWidth || 1;
    const tilt = Math.max(-SWIPE.tilt, Math.min(SWIPE.tilt, (dx / w) * 2 * SWIPE.tilt));
    el.style.transform = `translateX(${dx}px) rotate(${tilt}deg)`;
    handlers.onDrag?.(Math.max(-1, Math.min(1, dx / (w * SWIPE.commit))));
  });

  /** @param {PointerEvent} e */
  const end = (e) => {
    if (!down || e.pointerId !== pointerId) return;
    down = false;
    const elapsed = Math.max(1, performance.now() - st);
    if (!dragging) {
      const moved = Math.hypot(e.clientX - sx, e.clientY - sy);
      if (e.type === 'pointerup' && moved < SWIPE.tapMove && elapsed < SWIPE.tapMs) handlers.onTap();
      return;
    }
    el.classList.remove('dragging');
    // 払う速さは「離す直前」で測る（ゆっくり動かしてから最後にサッと払っても効くように）
    // 指を止めてから離したとき（最後の動きから stopMs 以上たった）は払っていない
    const first = trail[0], last = trail[trail.length - 1];
    const stopped = performance.now() - last.t > SWIPE.stopMs;
    const v = stopped ? 0 : (last.x - first.x) / Math.max(1, last.t - first.t);
    const fast = Math.abs(v) > SWIPE.fling && Math.sign(v) === Math.sign(dx) && Math.abs(dx) > SWIPE.minFlingPx;
    if (e.type === 'pointerup' && (Math.abs(dx) > el.offsetWidth * SWIPE.commit || fast)) {
      handlers.onCommit(dx > 0 ? 1 : -1);
    } else {
      reset(el);
      handlers.onDrag?.(0);
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

/** カードを画面の外へ飛ばす @param {HTMLElement} el @param {1|-1} dir */
export function flyOut(el, dir) {
  el.classList.remove('dragging');
  el.style.transform = `translateX(${dir * 120}%) rotate(${dir * SWIPE.tilt}deg)`;
}

/** 元の位置へ（アニメーションなしにしたいときは instant） @param {HTMLElement} el @param {boolean} [instant] */
export function reset(el, instant = false) {
  if (instant) el.classList.add('dragging');
  el.style.transform = '';
  if (instant) requestAnimationFrame(() => el.classList.remove('dragging'));
}
