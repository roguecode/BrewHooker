import {
  useEffect,
  useLayoutEffect,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { moveItem } from '../../order';

/** How far (px) a mouse moves with its button down before it drags rather than clicks. */
const MOUSE_SLOP = 6;
/** How long (ms) a finger rests on an item before it drags it, and how far (px) it may wander meanwhile (further scrolls). */
const HOLD_MS = 350;
const HOLD_SLOP = 8;
/** Within this far (px) of the window's top or bottom, a drag scrolls the page, up to MAX_SCROLL px a frame. */
const EDGE = 72;
const MAX_SCROLL = 18;
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';

type OnChange = (ids: string[], final: boolean) => void;

interface Point {
  x: number;
  y: number;
}

interface Press {
  id: string;
  el: HTMLElement;
  pointerId: number;
  touch: boolean;
  start: Point;
  /** Where the item showed when pressed. */
  home: Point;
  at: Point;
  original: string[];
  active: boolean;
  moved: boolean;
  /** The item it last moved past: skipped until the pointer leaves it, so items of different sizes don't keep swapping. */
  passed: string | null;
  timer: number | undefined;
}

function makeDrag(setDragging: (id: string | null) => void) {
  const st = {
    box: null as HTMLElement | null,
    ids: [] as readonly string[],
    enabled: false,
    onChange: (() => {}) as OnChange,
    press: null as Press | null,
    /** Where the items showed before the order changed, to slide them from there. */
    shown: null as Map<HTMLElement, Point> | null,
    settling: null as HTMLElement | null,
    quietUntil: 0,
    frame: 0,
  };

  // The box holds just the items, in the order of `ids`.
  const items = () => (st.box ? (Array.from(st.box.children) as HTMLElement[]) : []);

  /** The box's inner corner in the window. It's positioned, so its items' offsetLeft/Top count from there. */
  const corner = (box: HTMLElement): Point => {
    const r = box.getBoundingClientRect();
    return { x: r.left + box.clientLeft, y: r.top + box.clientTop };
  };

  /** Where the items show now, from the box's corner (moving ones included). */
  const snapshot = (box: HTMLElement, except?: HTMLElement) => {
    const c = corner(box);
    const out = new Map<HTMLElement, Point>();
    for (const el of items()) {
      if (el === except) continue;
      const r = el.getBoundingClientRect();
      out.set(el, { x: r.left - c.x, y: r.top - c.y });
    }
    return out;
  };

  /** Keeps the dragged item under the pointer, wherever the layout has put it. */
  const follow = () => {
    const p = st.press;
    if (!p?.active || !st.box) return;
    const c = corner(st.box);
    const x = p.at.x - p.start.x - (c.x + p.el.offsetLeft - p.home.x);
    const y = p.at.y - p.start.y - (c.y + p.el.offsetTop - p.home.y);
    p.el.style.transform = `translate(${x}px, ${y}px)`;
  };

  /** Moves the dragged item to the place of the item under the pointer. */
  const update = () => {
    const p = st.press;
    const box = st.box;
    if (!p?.active || !box) return;
    follow();
    const c = corner(box);
    const els = items();
    const i = els.findIndex((el) => {
      if (el === p.el) return false;
      const x = p.at.x - c.x - el.offsetLeft;
      const y = p.at.y - c.y - el.offsetTop;
      return x >= 0 && y >= 0 && x < el.offsetWidth && y < el.offsetHeight;
    });
    const over = i === -1 ? null : (st.ids[i] ?? null);
    if (over !== p.passed) p.passed = null;
    if (over === null || over === p.passed) return;
    const from = st.ids.indexOf(p.id);
    const to = st.ids.indexOf(over);
    if (from === -1 || to === -1) return;
    st.shown = snapshot(box, p.el);
    p.passed = over;
    p.moved = true;
    st.onChange(moveItem(st.ids, from, to), false);
  };

  /** Slides the items that moved from where they showed to their new places. */
  const flip = () => {
    const shown = st.shown;
    const settling = st.settling;
    st.shown = null;
    st.settling = null;
    if (!shown) return;
    for (const [el, was] of shown) {
      if (!el.isConnected) continue;
      const x = was.x - el.offsetLeft;
      const y = was.y - el.offsetTop;
      const layer = el === settling ? { zIndex: 3 } : {};
      const anim =
        (Math.abs(x) >= 1 || Math.abs(y) >= 1) && typeof el.animate === 'function'
          ? el.animate(
              [
                { transform: `translate(${x}px, ${y}px)`, ...layer },
                { transform: 'none', ...layer },
              ],
              {
                duration: 200,
                easing: EASE,
              },
            )
          : null;
      if (el === settling) {
        // CSS transitions would override the animation, so they stay off until it's done.
        const done = () => {
          if (st.press?.el !== el) el.style.transition = '';
        };
        if (anim) anim.finished.then(done, done);
        else done();
      }
    }
  };

  const scroll = () => {
    const p = st.press;
    if (!p?.active) return;
    const bottom = window.innerHeight - EDGE;
    const room = p.at.y < EDGE ? p.at.y - EDGE : p.at.y > bottom ? p.at.y - bottom : 0;
    if (room !== 0) {
      const was = window.scrollY;
      window.scrollBy({ top: Math.max(-1, Math.min(1, room / EDGE)) * MAX_SCROLL, behavior: 'instant' });
      if (window.scrollY !== was) update();
    }
    st.frame = requestAnimationFrame(scroll);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    end(false);
  };

  const lift = () => {
    const p = st.press;
    const box = st.box;
    if (!p || p.active || !box) return;
    window.clearTimeout(p.timer);
    try {
      box.setPointerCapture(p.pointerId);
    } catch {
      // The pointer has gone.
      end(false);
      return;
    }
    p.active = true;
    p.el.dataset.dragged = '';
    p.el.style.transition = 'none';
    window.getSelection()?.removeAllRanges();
    window.addEventListener('keydown', onKey);
    st.frame = requestAnimationFrame(scroll);
    setDragging(p.id);
    follow();
  };

  /** Drops the item (or, unless `commit`, puts everything back as it was). */
  const end = (commit: boolean) => {
    const p = st.press;
    if (!p) return;
    st.press = null;
    window.clearTimeout(p.timer);
    if (!p.active) return;
    cancelAnimationFrame(st.frame);
    window.removeEventListener('keydown', onKey);
    const box = st.box;
    if (box?.hasPointerCapture(p.pointerId)) box.releasePointerCapture(p.pointerId);
    if (box) st.shown = snapshot(box);
    st.settling = p.el;
    p.el.style.transform = '';
    delete p.el.dataset.dragged;
    st.quietUntil = performance.now() + 300;
    setDragging(null);
    if (p.moved) st.onChange(commit ? [...st.ids] : p.original, commit);
  };

  const handlers = {
    onPointerDown(e: ReactPointerEvent) {
      if (st.press?.active) return;
      // A mouse let go outside the box.
      end(false);
      const box = st.box;
      if (!st.enabled || !box || e.button !== 0 || !e.isPrimary) return;
      const target = e.target as Element;
      // Buttons and other links in a card do their own thing.
      if (target.closest('button, input, select, textarea, a:not(.card-link)')) return;
      const els = items();
      const i = els.findIndex((el) => el.contains(target));
      const el = els[i];
      const id = st.ids[i];
      if (!el || id === undefined) return;
      const r = el.getBoundingClientRect();
      const touch = e.pointerType !== 'mouse';
      st.press = {
        id,
        el,
        pointerId: e.pointerId,
        touch,
        start: { x: e.clientX, y: e.clientY },
        home: { x: r.left, y: r.top },
        at: { x: e.clientX, y: e.clientY },
        original: [...st.ids],
        active: false,
        moved: false,
        passed: null,
        // A finger has to rest a moment first, so swiping over the cards still scrolls the page.
        timer: touch ? window.setTimeout(lift, HOLD_MS) : undefined,
      };
    },
    onPointerMove(e: ReactPointerEvent) {
      const p = st.press;
      if (!p || e.pointerId !== p.pointerId) return;
      p.at = { x: e.clientX, y: e.clientY };
      if (!p.active) {
        const far = Math.hypot(p.at.x - p.start.x, p.at.y - p.start.y);
        if (p.touch) {
          if (far > HOLD_SLOP) end(false);
          return;
        }
        if ((e.buttons & 1) === 0) return end(false);
        if (far < MOUSE_SLOP) return;
        lift();
      }
      update();
    },
    onPointerUp(e: ReactPointerEvent) {
      if (st.press?.pointerId === e.pointerId) end(true);
    },
    onPointerCancel(e: ReactPointerEvent) {
      if (st.press?.pointerId === e.pointerId) end(true);
    },
    onLostPointerCapture(e: ReactPointerEvent) {
      if (st.press?.active && st.press.pointerId === e.pointerId) end(true);
    },
    // After a drag, the click (from letting go) doesn't open the card.
    onClickCapture(e: ReactMouseEvent) {
      if (performance.now() >= st.quietUntil) return;
      e.preventDefault();
      e.stopPropagation();
    },
    // Not the browser's own dragging of the card's link, nor its menu on a long press.
    onDragStart(e: ReactDragEvent) {
      if (st.enabled) e.preventDefault();
    },
    onContextMenu(e: ReactMouseEvent) {
      if (st.press?.touch) e.preventDefault();
    },
  };

  // While dragging with a finger, the page doesn't scroll (this has to be listening before the touch starts).
  const onTouchMove = (e: TouchEvent) => {
    if (st.press?.active && e.cancelable) e.preventDefault();
  };

  const attach = (el: HTMLElement | null) => {
    if (!el) return;
    st.box = el;
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      el.removeEventListener('touchmove', onTouchMove);
      if (st.box === el) st.box = null;
    };
  };

  /** After each render: the latest order and settings, then sliding the items into their places. */
  const sync = (ids: readonly string[], enabled: boolean, onChange: OnChange) => {
    st.ids = ids;
    st.enabled = enabled;
    st.onChange = onChange;
    const p = st.press;
    if (p && (!enabled || !ids.includes(p.id))) end(false);
    flip();
    follow();
  };

  const stop = () => {
    const p = st.press;
    st.press = null;
    if (!p) return;
    window.clearTimeout(p.timer);
    cancelAnimationFrame(st.frame);
    window.removeEventListener('keydown', onKey);
  };

  return { attach, handlers, sync, stop };
}

/**
 * Lets the items of a box (a grid of cards or a list of rows, in the order of `ids`) be dragged into a new order: with
 * a mouse straight away, with a finger after resting on one for a moment. `onChange` gets each new order; `final` is
 * false while the drag is still going. Escape puts them back.
 */
export function useDragOrder(ids: readonly string[], enabled: boolean, onChange: OnChange) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [drag] = useState(() => makeDrag(setDragging));
  useLayoutEffect(() => {
    drag.sync(ids, enabled, onChange);
  });
  useEffect(() => drag.stop, [drag]);
  const on = enabled && dragging !== null;
  return {
    ref: drag.attach,
    handlers: drag.handlers,
    className: enabled ? ` drag-order${on ? ' dragging' : ''}` : '',
  };
}
