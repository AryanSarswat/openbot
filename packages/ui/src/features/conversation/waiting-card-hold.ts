import { WAITING_CARD } from "./chat-length-hold";

const READER_ACTION_MS = 600;

export interface WaitingCardHold {
  keep(readerScrolls: boolean): number;
  noteScroll(): void;
  noteRest(): void;
  noteReaderAction(click: MouseEvent): void;
  rests(): boolean;
  inView(): boolean;
}

interface HeldCard {
  card: HTMLElement;
  offset: number;
  scrollTop: number;
  rested: boolean;
}

export function createWaitingCardHold(scroller: HTMLElement, giveBackRoom: (missing: number) => void): WaitingCardHold {
  let held: HeldCard | undefined;
  let readerActedAt = Number.NEGATIVE_INFINITY;

  const readerActs = () => performance.now() - readerActedAt < READER_ACTION_MS;

  function waitingCard(): HTMLElement | undefined {
    if (held?.card.isConnected && held.card.matches(WAITING_CARD)) return held.card;
    return [...scroller.querySelectorAll<HTMLElement>(WAITING_CARD)].at(-1);
  }

  function contentOffset(card: HTMLElement): number {
    let offset = 0;
    let node: Element | null = card;
    while (node instanceof HTMLElement && node !== scroller && scroller.contains(node)) {
      offset += node.offsetTop;
      node = node.offsetParent;
    }
    return offset;
  }

  function scrollTo(target: number): void {
    scroller.scrollTop = target;
    const missing = Math.ceil(target - scroller.scrollTop);
    if (missing < 1) return;
    giveBackRoom(missing);
    scroller.scrollTop = target;
  }

  function showsMiddle(card: HTMLElement, movedDown = 0): boolean {
    const view = scroller.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    const middle = (box.top + box.bottom) / 2 - movedDown;
    return middle > view.top && middle < view.bottom;
  }

  return {
    keep(readerScrolls) {
      const card = waitingCard();
      const before = held?.card === card ? held : undefined;
      held = undefined;
      if (!card) return 0;
      const offset = contentOffset(card);
      const scrollTop = scroller.scrollTop;
      if (before) {
        const shift = offset - before.offset;
        const scrolled = scrollTop - before.scrollTop;
        const already = Math.max(Math.min(shift, 0), Math.min(Math.max(shift, 0), scrolled));
        const movedDown = shift - already;
        const readerMoves = readerActs() || (readerScrolls && scrolled !== 0);
        if (movedDown !== 0 && !readerMoves && showsMiddle(card, movedDown)) scrollTo(scrollTop + movedDown);
      }
      held = { card, offset, scrollTop: scroller.scrollTop, rested: before?.rested ?? false };
      return held.scrollTop - scrollTop;
    },
    noteScroll() {
      if (held) held.scrollTop = scroller.scrollTop;
    },
    noteRest() {
      if (held) held.rested = true;
    },
    noteReaderAction(click) {
      const inCard = click.target instanceof Node && held?.card.contains(click.target);
      if (!inCard) readerActedAt = performance.now();
    },
    rests() {
      if (!held?.rested || readerActs()) return false;
      const view = scroller.getBoundingClientRect();
      const box = held.card.getBoundingClientRect();
      return box.top >= view.top && box.bottom <= view.bottom;
    },
    inView: () => held !== undefined && showsMiddle(held.card),
  };
}
