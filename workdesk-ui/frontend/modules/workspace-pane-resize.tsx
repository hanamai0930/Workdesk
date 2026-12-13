import {createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type PointerEvent} from 'react';
import './workspace-pane-resize.css';

const titles = {
  workspace: '调整工作区栏宽度',
  partners: '调整伙伴栏宽度',
  split: '调整 Chat 与 Work 分栏宽度',
  inspector: '调整工作侧栏宽度',
};
type Pane = keyof typeof titles;
type Widths = Partial<Record<Pane, number>>;
type Range = {min: number; max: number; width: number; total?: number};
type Ranges = Partial<Record<Pane, Range>>;
type Resizing = {
  ranges: Ranges;
  change: (pane: Pane, width: number) => void;
  reset: (pane: Pane) => void;
  persist: () => void;
};

const keys = Object.keys(titles) as Pane[];
const storageKey = 'workdesk.workspace.pane-widths.v1';
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
export const WorkspacePaneSizing = createContext<Resizing | null>(null);

function readWidths(): Widths {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || '{}');
    return Object.fromEntries(keys.filter(key => Number.isFinite(saved?.[key])).map(key => [key, saved[key]]));
  } catch {
    return {};
  }
}

function styleWidth(element: HTMLElement | null, name: 'width' | 'flex', width?: number) {
  if (!element) return;
  const value = width === undefined ? '' : name==='flex' ? `0 0 ${width}px` : `${width}px`;
  if (element.style[name] !== value) element.style[name] = value;
}

function defaultWidth(element: HTMLElement, hasOverride: boolean) {
  if (hasOverride) return 0;
  styleWidth(element, 'width');
  return element.offsetWidth;
}

function visible(element: HTMLElement | null): element is HTMLElement {
  return !!element?.getClientRects().length;
}

export function useWorkspacePaneSizing() {
  const root = useRef<HTMLDivElement>(null);
  const stored = useRef<Widths | null>(null);
  stored.current ??= readWidths();
  const widths = stored.current;
  const latestRanges = useRef<Ranges>({});
  const [ranges, setRanges] = useState<Ranges>({});

  const refresh = useCallback(() => {
    const layout = root.current;
    if (!layout) return;
    const nav = layout.querySelector<HTMLElement>(':scope > .nav');
    const rail = layout.querySelector<HTMLElement>(':scope > .rail');
    const peers = layout.querySelector<HTMLElement>('.content > .partners');
    const panes = layout.querySelector<HTMLElement>('.content > .panes');
    const chat = panes?.querySelector<HTMLElement>(':scope > .pane:first-child') || null;
    const inspector = panes?.querySelector<HTMLElement>(':scope > #workspace-width-target-inspector') || null;
    const next: Ranges = {};
    const twoPanes = panes?.classList.contains('split') && panes.querySelectorAll(':scope > .pane').length===2;
    const narrow = window.matchMedia('(max-width:680px)').matches;

    if (narrow) {
      styleWidth(inspector, 'width');
      panes?.removeAttribute('data-compact-inspector');
      panes?.removeAttribute('data-overlay-inspector');
      styleWidth(nav, 'width');
      styleWidth(peers, 'width');
      styleWidth(chat, 'flex');
    } else {
      const available = layout.clientWidth - (rail?.offsetWidth || 0);
      const minCanvas = 340;
      const minPeers = 112;
      if (visible(nav)) {
        const min = 150;
        const max = clamp(available - (visible(peers) ? minPeers : 0) - minCanvas, min, 360);
        const natural = defaultWidth(nav, widths.workspace !== undefined);
        const width = clamp(widths.workspace ?? natural, min, max);
        styleWidth(nav, 'width', width===natural ? undefined : width);
        next.workspace = {min,max,width};
      }
      if (visible(peers)) {
        const max = clamp(available - (next.workspace?.width || 0) - minCanvas, minPeers, 282);
        const natural = defaultWidth(peers, widths.partners !== undefined);
        const width = clamp(widths.partners ?? natural, minPeers, max);
        styleWidth(peers, 'width', width===natural ? undefined : width);
        next.partners = {min:minPeers,max,width};
      }
      const canvas = panes?.clientWidth || 0;
      // Keep the active draft accessible when the file browser cannot share three columns.
      const compact = visible(inspector) && twoPanes && canvas < 2*266+240;
      const overlay = visible(inspector) && canvas < 490;
      panes?.toggleAttribute('data-compact-inspector',!!compact);
      panes?.toggleAttribute('data-overlay-inspector',overlay);
      if (visible(inspector) && !overlay) {
        const min = 240;
        const max = canvas - (twoPanes&&!compact ? 532 : 250);
        const width = clamp(widths.inspector ?? Math.round(canvas*(twoPanes&&!compact ? .33 : .44)),min,max);
        styleWidth(inspector,'width',width);
        next.inspector = {min,max,width};
      } else styleWidth(inspector,'width');
      if (panes && twoPanes && !compact && visible(chat)) {
        const total = canvas - (next.inspector?.width || 0);
        const min = Math.min(266, Math.floor(total / 2));
        const max = total - min;
        const width = clamp(Math.round(total * (widths.split ?? .5)), min, max);
        styleWidth(chat, 'flex', widths.split === undefined ? undefined : width);
        next.split = {min,max,width,total};
      } else {
        styleWidth(chat, 'flex');
      }
    }

    const same = keys.every(key => {
      const previous = latestRanges.current[key], current = next[key];
      return previous?.min===current?.min && previous?.max===current?.max &&
        previous?.width===current?.width && previous?.total===current?.total;
    });
    if (!same) {
      latestRanges.current = next;
      setRanges(next);
    }
  }, [widths]);

  useLayoutEffect(() => {
    if (!root.current) return;
    const resize = new ResizeObserver(refresh);
    resize.observe(root.current);
    window.addEventListener('resize', refresh);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', refresh);
    };
  }, [refresh]);

  const persist = useCallback(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(widths)); }
    catch { /* Width changes still apply in the current window. */ }
  }, [widths]);
  function change(pane: Pane, requested: number) {
    const range = latestRanges.current[pane];
    if (!range || range.min===range.max) return;
    const width = clamp(Math.round(requested), range.min, range.max);
    widths[pane] = range.total ? width / range.total : width;
    refresh();
  }
  function reset(pane: Pane) {
    delete widths[pane];
    refresh();
    persist();
  }
  return {root, refresh, resizing: {ranges, change, reset, persist}};
}

export function WorkspacePaneBoundary({pane}: {pane: Pane}) {
  const sizing = useContext(WorkspacePaneSizing);
  const drag = useRef<{pointer: number; x: number; width: number} | null>(null);
  const [active, setActive] = useState(false);
  const range = sizing?.ranges[pane];
  const title = titles[pane];
  const direction = pane==='inspector' ? -1 : 1;
  const persist = sizing?.persist;

  useEffect(() => () => { if (drag.current) persist?.(); }, [persist]);

  function finish(event: PointerEvent<HTMLDivElement>) {
    if (drag.current?.pointer!==event.pointerId) return;
    drag.current = null;
    setActive(false);
    sizing?.persist();
  }

  return <div className="workspace-pane-boundary" hidden={!range || range.max-range.min<8}>
    <div className="workspace-pane-grip" data-dragging={active || undefined} tabIndex={0} role="separator"
      aria-label={title} aria-orientation="vertical" aria-controls={`workspace-width-target-${pane}`} title={`${title}，双击或按 Enter 恢复默认`}
      aria-valuemin={range?.min} aria-valuemax={range?.max} aria-valuenow={range?.width}
      aria-valuetext={range?.total ? `${Math.round(range.width/range.total*100)}% Chat` : `${range?.width || 0} 像素`}
      onDoubleClick={()=>sizing?.reset(pane)}
      onKeyDown={event=>{
        if (!range || !sizing) return;
        const step = event.shiftKey ? 32 : 8;
        const values: Record<string, number> = {ArrowLeft:range.width-step*direction, ArrowRight:range.width+step*direction, Home:range.min, End:range.max};
        if (event.key==='Enter') {
          event.preventDefault();
          sizing.reset(pane);
        } else if (Object.hasOwn(values,event.key)) {
          event.preventDefault();
          sizing.change(pane, values[event.key]);
          sizing.persist();
        }
      }}
      onPointerDown={event=>{
        if (event.button!==0 || !event.isPrimary || !range) return;
        event.preventDefault();
        event.currentTarget.focus({preventScroll:true});
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {pointer:event.pointerId,x:event.clientX,width:range.width};
        setActive(true);
      }}
      onPointerMove={event=>{
        const start = drag.current;
        if (start?.pointer===event.pointerId) sizing?.change(pane, start.width+(event.clientX-start.x)*direction);
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}/>
  </div>;
}
