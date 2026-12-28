import { clamp } from "@/shared/lib/worklet-math";
import {
  clampFraction,
  clampZoom,
  MAX_ZOOM,
  type Point,
  pinchZoom,
  pointsPerPixel,
  type Size,
  shownRect,
  toFraction,
  visibleFraction,
  type Zoom,
} from "./live-view-geometry";

export type LiveViewMode = "direct" | "trackpad";
export type LiveViewButton = "left" | "right";

export interface LiveViewTouch {
  id: number;
  x: number;
  y: number;
}

export interface LiveViewGestureHost {
  layout(): { stage: Size; frame: Size; zoom: Zoom } | null;
  mode(): LiveViewMode;
  pointer(): Point;
  setPointer(fraction: Point): void;
  press(action: "move" | "down" | "up", at: Point, button: LiveViewButton, clickCount: number): void;
  wheel(at: Point, deltaX: number, deltaY: number): void;
  setZoom(zoom: Zoom): void;
  follow(start: LiveViewFollow | null): void;
  feedback(kind: "secondary-click" | "drag-start"): void;
}

export interface LiveViewFollow {
  kind: "pan" | "pinch";
  ids: [number, number];
  startZoom: Zoom;
  startMid: Point;
  startDistance: number;
  stage: Size;
  frame: Size;
}

export function followedZoom(follow: LiveViewFollow, first: Point, second: Point): Zoom {
  "worklet";
  const mid = { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
  const spread = Math.hypot(first.x - second.x, first.y - second.y);
  const scale =
    follow.kind === "pan"
      ? follow.startZoom.scale
      : clamp((follow.startZoom.scale * spread) / Math.max(1, follow.startDistance), 1, MAX_ZOOM);
  return clampZoom(follow.stage, follow.frame, pinchZoom(follow.startZoom, follow.startMid, mid, scale));
}

export interface LiveViewScheduler {
  later(milliseconds: number, callback: () => void): () => void;
  frame(callback: (time: number) => void): () => void;
}

const TAP_SLOP = 10;
const HOLD_MS = 500;
const DOUBLE_TAP_MS = 300;
const DRAG_HOLD_MS = 180;
const DOUBLE_TAP_SLOP = 32;
const TWO_FINGER_TAP_MS = 250;
const PINCH_SLOP = 16;
const SCROLL_SLOP = 8;
const SCROLL_AXIS_RATIO = 0.5;
const PAN_ROUNDING = 0.01;
const PAN_JITTER = 2;
const POINTER_ACCELERATION_START = 0.3;
const POINTER_ACCELERATION_RANGE = 1.2;
const FLING_MIN_SPEED = 0.25;
const FLING_STOP_SPEED = 0.03;
const FLING_SAMPLE_MS = 80;
const FLING_DECAY_PER_FRAME = 0.95;
const FLING_MAX_MS = 1_500;

interface OneFinger {
  kind: "one";
  id: number;
  start: Point;
  last: Point;
  lastTime: number;
  phase: "pending" | "drag" | "pointer" | "pointer-drag" | "held";
  dragArmed: boolean;
  cancelHold: (() => void) | null;
}

interface TwoFingers {
  kind: "two";
  ids: [number, number];
  startMid: Point;
  startDistance: number;
  spreadMid: Point;
  startTime: number;
  startZoom: Zoom;
  scrolledZoom: Zoom;
  lastMid: Point;
  phase: "pending" | "scroll" | "pan" | "zoom";
  following: boolean;
  travel: Point;
  scrollAt: Point;
  samples: { time: number; x: number; y: number }[];
}

type GestureState = { kind: "idle" } | { kind: "lifting" } | OneFinger | TwoFingers;

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function middle(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function onPage(fraction: Point): boolean {
  return fraction.x >= 0 && fraction.x <= 1 && fraction.y >= 0 && fraction.y <= 1;
}

export function createLiveViewGestures(host: LiveViewGestureHost, scheduler: LiveViewScheduler) {
  const touches = new Map<number, Point>();
  let state: GestureState = { kind: "idle" };
  let lastTap: { time: number; point: Point; clickCount: number } | null = null;
  let stopFling: (() => void) | null = null;

  const fractionAt = (point: Point): Point | null => {
    const layout = host.layout();
    return layout ? toFraction(point, shownRect(layout.stage, layout.frame, layout.zoom)) : null;
  };

  const click = (at: Point, button: LiveViewButton, clickCount: number) => {
    host.press("down", at, button, clickCount);
    host.press("up", at, button, clickCount);
  };

  const clickAt = (point: Point, button: LiveViewButton, clickCount: number) => {
    const at = fractionAt(point);
    if (!at || !onPage(at)) return false;
    host.setPointer(at);
    host.press("move", at, button, 0);
    click(at, button, clickCount);
    return true;
  };

  const secondaryClick = (point: Point | null) => {
    if (point) {
      if (!clickAt(point, "right", 1)) return;
    } else {
      click(host.pointer(), "right", 1);
    }
    host.feedback("secondary-click");
  };

  const endFling = () => {
    stopFling?.();
    stopFling = null;
  };

  const movePointer = (from: Point, to: Point, elapsed: number) => {
    const layout = host.layout();
    if (!layout) return;
    const rect = shownRect(layout.stage, layout.frame, layout.zoom);
    if (rect.width <= 0 || rect.height <= 0) return;
    const speed = distance(from, to) / Math.max(1, elapsed);
    const factor = 1 + clamp((speed - POINTER_ACCELERATION_START) / POINTER_ACCELERATION_RANGE, 0, 1);
    const current = host.pointer();
    const next = clampFraction({
      x: current.x + ((to.x - from.x) * factor) / rect.width,
      y: current.y + ((to.y - from.y) * factor) / rect.height,
    });
    host.setPointer(next);
    host.press("move", next, "left", 0);
  };

  const startOne = (id: number, point: Point, time: number) => {
    const dragArmed = host.mode() === "trackpad" && lastTap !== null && time - lastTap.time <= DOUBLE_TAP_MS;
    const finger: OneFinger = {
      kind: "one",
      id,
      start: point,
      last: point,
      lastTime: time,
      phase: "pending",
      dragArmed,
      cancelHold: null,
    };
    finger.cancelHold = scheduler.later(dragArmed ? DRAG_HOLD_MS : HOLD_MS, () => {
      if (state !== finger || finger.phase !== "pending") return;
      finger.cancelHold = null;
      if (finger.dragArmed) {
        finger.phase = "pointer-drag";
        host.press("down", host.pointer(), "left", 1);
        host.feedback("drag-start");
        return;
      }
      finger.phase = "held";
      secondaryClick(host.mode() === "direct" ? finger.start : null);
    });
    state = finger;
  };

  const moveOne = (finger: OneFinger, point: Point, time: number) => {
    if (finger.phase === "held") return;
    if (finger.phase === "pending") {
      if (distance(point, finger.start) <= TAP_SLOP) return;
      finger.cancelHold?.();
      finger.cancelHold = null;
      if (host.mode() === "direct") {
        const at = fractionAt(finger.start);
        if (!at) return;
        const start = clampFraction(at);
        finger.phase = "drag";
        host.setPointer(start);
        host.press("move", start, "left", 0);
        host.press("down", start, "left", 1);
      } else if (finger.dragArmed) {
        finger.phase = "pointer-drag";
        host.press("down", host.pointer(), "left", 1);
        host.feedback("drag-start");
      } else {
        finger.phase = "pointer";
      }
    }
    if (finger.phase === "drag") {
      const at = fractionAt(point);
      if (at) {
        const next = clampFraction(at);
        host.setPointer(next);
        host.press("move", next, "left", 0);
      }
    } else {
      movePointer(finger.last, point, time - finger.lastTime);
    }
    finger.last = point;
    finger.lastTime = time;
  };

  const endOne = (finger: OneFinger, time: number) => {
    finger.cancelHold?.();
    finger.cancelHold = null;
    if (finger.phase === "drag") {
      const at = fractionAt(finger.last);
      host.press("up", at ? clampFraction(at) : host.pointer(), "left", 1);
    } else if (finger.phase === "pointer-drag") {
      host.press("up", host.pointer(), "left", 1);
    } else if (finger.phase === "pending") {
      const direct = host.mode() === "direct";
      const repeats =
        lastTap !== null &&
        time - lastTap.time <= DOUBLE_TAP_MS &&
        (!direct || distance(finger.start, lastTap.point) <= DOUBLE_TAP_SLOP);
      const clickCount = repeats && lastTap ? Math.min(lastTap.clickCount + 1, 3) : 1;
      let clicked = true;
      if (direct) clicked = clickAt(finger.start, "left", clickCount);
      else click(host.pointer(), "left", clickCount);
      lastTap = clicked ? { time, point: finger.start, clickCount } : null;
      return;
    }
    lastTap = null;
  };

  const startTwo = (ids: [number, number], time: number) => {
    const first = touches.get(ids[0]);
    const second = touches.get(ids[1]);
    const layout = host.layout();
    if (!first || !second || !layout) {
      state = { kind: "lifting" };
      return;
    }
    const startMid = middle(first, second);
    const at = fractionAt(startMid);
    state = {
      kind: "two",
      ids,
      startMid,
      startDistance: distance(first, second),
      spreadMid: startMid,
      startTime: time,
      startZoom: layout.zoom,
      scrolledZoom: layout.zoom,
      lastMid: startMid,
      phase: "pending",
      following: false,
      travel: { x: 0, y: 0 },
      scrollAt: host.mode() === "trackpad" || !at ? host.pointer() : clampFraction(at),
      samples: [],
    };
  };

  const follow = (fingers: TwoFingers, kind: LiveViewFollow["kind"], stage: Size, frame: Size): LiveViewFollow => ({
    kind,
    ids: fingers.ids,
    startZoom: fingers.startZoom,
    startMid: fingers.startMid,
    startDistance: fingers.startDistance,
    stage,
    frame,
  });

  const restartTwo = (fingers: TwoFingers, zoom: Zoom, mid: Point) => {
    fingers.startZoom = zoom;
    fingers.startMid = mid;
  };

  const scrollPage = (fingers: TwoFingers, x: number, y: number, time: number) => {
    fingers.samples.push({ time, x, y });
    while (fingers.samples.length > 0 && time - (fingers.samples[0]?.time ?? time) > FLING_SAMPLE_MS)
      fingers.samples.shift();
    host.wheel(fingers.scrollAt, x, y);
  };

  const panTwo = (fingers: TwoFingers, mid: Point, spread: number, time: number, started: boolean) => {
    const layout = host.layout();
    if (!layout) return;
    const { stage, frame, zoom } = layout;
    const moved = { x: mid.x - fingers.lastMid.x, y: mid.y - fingers.lastMid.y };
    fingers.lastMid = mid;
    fingers.travel = { x: fingers.travel.x + Math.abs(moved.x), y: fingers.travel.y + Math.abs(moved.y) };
    const next = clampZoom(stage, frame, { scale: zoom.scale, x: zoom.x + moved.x, y: zoom.y + moved.y });
    const unused = { x: zoom.x + moved.x - next.x, y: zoom.y + moved.y - next.y };
    const stopped = Math.abs(unused.x) > PAN_ROUNDING || Math.abs(unused.y) > PAN_ROUNDING;
    if (stopped) restartTwo(fingers, next, mid);
    if (distance(mid, fingers.spreadMid) > PINCH_SLOP) {
      fingers.spreadMid = mid;
      fingers.startDistance = spread;
      fingers.travel = { x: fingers.travel.x / 2, y: fingers.travel.y / 2 };
    }
    host.setZoom(next);
    if (!fingers.following || stopped) host.follow(follow(fingers, "pan", stage, frame));
    fingers.following = true;
    const { travel } = fingers;
    const scrollsX = Math.abs(unused.x) > PAN_ROUNDING && travel.x >= travel.y * SCROLL_AXIS_RATIO;
    const scrollsY = Math.abs(unused.y) > PAN_ROUNDING && travel.y >= travel.x * SCROLL_AXIS_RATIO;
    if (!scrollsX && !scrollsY) {
      if (distance(next, fingers.scrolledZoom) > PAN_JITTER) fingers.samples = [];
      return;
    }
    if (started) return;
    fingers.scrolledZoom = next;
    const perPixel = pointsPerPixel(stage, frame, next);
    fingers.scrollAt = visibleFraction(stage, frame, next, fingers.scrollAt);
    scrollPage(fingers, scrollsX ? -unused.x / perPixel : 0, scrollsY ? -unused.y / perPixel : 0, time);
  };

  const moveTwo = (fingers: TwoFingers, time: number) => {
    const first = touches.get(fingers.ids[0]);
    const second = touches.get(fingers.ids[1]);
    const layout = host.layout();
    if (!first || !second || !layout) return;
    const mid = middle(first, second);
    const spread = distance(first, second);
    const spreads = Math.abs(spread - fingers.startDistance) > PINCH_SLOP;
    if (fingers.phase === "pending") {
      if (spreads) fingers.phase = "zoom";
      else if (distance(mid, fingers.startMid) <= SCROLL_SLOP) return;
      else if (fingers.startZoom.scale > 1.01) {
        fingers.phase = "pan";
        panTwo(fingers, mid, spread, time, true);
        return;
      } else {
        fingers.phase = "scroll";
        fingers.lastMid = mid;
        return;
      }
    }
    if (fingers.phase === "scroll") {
      const perPixel = pointsPerPixel(layout.stage, layout.frame, layout.zoom);
      const x = -(mid.x - fingers.lastMid.x) / perPixel;
      const y = -(mid.y - fingers.lastMid.y) / perPixel;
      fingers.lastMid = mid;
      scrollPage(fingers, x, y, time);
      return;
    }
    if (fingers.phase === "pan") {
      if (!spreads) {
        panTwo(fingers, mid, spread, time, false);
        return;
      }
      fingers.phase = "zoom";
      fingers.following = false;
      restartTwo(fingers, layout.zoom, fingers.lastMid);
      fingers.startDistance = spread;
    }
    const pinch = follow(fingers, "pinch", layout.stage, layout.frame);
    host.setZoom(followedZoom(pinch, first, second));
    if (!fingers.following) {
      fingers.following = true;
      host.follow(pinch);
    }
  };

  const leaveTwo = () => {
    if (state.kind === "two" && state.following) host.follow(null);
  };

  const fling = (at: Point, samples: TwoFingers["samples"], time: number) => {
    const first = samples[0];
    if (!first) return;
    const elapsed = Math.max(16, time - first.time);
    let x = samples.reduce((sum, sample) => sum + sample.x, 0) / elapsed;
    let y = samples.reduce((sum, sample) => sum + sample.y, 0) / elapsed;
    if (Math.hypot(x, y) < FLING_MIN_SPEED) return;
    let previous: number | null = null;
    let total = 0;
    const step = (now: number) => {
      const delta = previous === null ? 16 : Math.max(1, now - previous);
      previous = now;
      total += delta;
      host.wheel(at, x * delta, y * delta);
      const decay = FLING_DECAY_PER_FRAME ** (delta / 16);
      x *= decay;
      y *= decay;
      if (Math.hypot(x, y) < FLING_STOP_SPEED || total > FLING_MAX_MS) {
        stopFling = null;
        return;
      }
      stopFling = scheduler.frame(step);
    };
    stopFling = scheduler.frame(step);
  };

  const endTwo = (fingers: TwoFingers, time: number) => {
    if (fingers.phase === "pending" && time - fingers.startTime <= TWO_FINGER_TAP_MS) {
      secondaryClick(host.mode() === "direct" ? fingers.startMid : null);
    } else if (fingers.phase === "scroll" || fingers.phase === "pan") {
      fling(fingers.scrollAt, fingers.samples, time);
    }
    lastTap = null;
  };

  return {
    down(changed: readonly LiveViewTouch[], time: number) {
      endFling();
      for (const touch of changed) touches.set(touch.id, { x: touch.x, y: touch.y });
      if (!host.layout()) {
        state = { kind: "lifting" };
        return;
      }
      if (state.kind === "idle" && touches.size === 1) {
        const [entry] = touches;
        if (entry) startOne(entry[0], entry[1], time);
        return;
      }
      if (state.kind === "idle" && touches.size === 2) {
        const [first, second] = touches.keys();
        if (first !== undefined && second !== undefined) startTwo([first, second], time);
        return;
      }
      const current = state;
      if (
        current.kind === "one" &&
        touches.size === 2 &&
        (current.phase === "pending" || current.phase === "pointer")
      ) {
        current.cancelHold?.();
        const other = [...touches.keys()].find((id) => id !== current.id);
        if (other !== undefined) startTwo([current.id, other], time);
        return;
      }
      if (current.kind === "two" && touches.size > 2) {
        leaveTwo();
        state = { kind: "lifting" };
      }
    },
    move(all: readonly LiveViewTouch[], time: number) {
      for (const touch of all) if (touches.has(touch.id)) touches.set(touch.id, { x: touch.x, y: touch.y });
      if (state.kind === "one") {
        const point = touches.get(state.id);
        if (point) moveOne(state, point, time);
      } else if (state.kind === "two") {
        moveTwo(state, time);
      }
    },
    up(changed: readonly LiveViewTouch[], time: number): void {
      for (const touch of changed) {
        if (touches.has(touch.id)) touches.set(touch.id, { x: touch.x, y: touch.y });
        if (state.kind === "one" && state.id === touch.id) {
          endOne(state, time);
          state = { kind: "lifting" };
        } else if (state.kind === "two" && state.ids.includes(touch.id)) {
          endTwo(state, time);
          leaveTwo();
          state = { kind: "lifting" };
        }
        touches.delete(touch.id);
      }
      if (touches.size === 0) state = { kind: "idle" };
    },
    cancel() {
      if (state.kind === "one") {
        state.cancelHold?.();
        if (state.phase === "drag" || state.phase === "pointer-drag") host.press("up", host.pointer(), "left", 1);
      }
      endFling();
      leaveTwo();
      touches.clear();
      state = { kind: "idle" };
      lastTap = null;
    },
  };
}
