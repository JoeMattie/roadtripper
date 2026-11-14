import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { RoadCamera, RoadSourceId, TripTimeline } from '../types';
import { DEFAULT_TZ, fmtLocal, miles } from '../lib/format';
import Busy from './Busy';
import './panels.css';
import './camera.css';

/** The DOT refreshes stills every minute or few. Never ask more often than this, whatever the source says. */
const MIN_REFRESH_S = 30;
const MAX_REFRESH_S = 300;
const DEFAULT_REFRESH_S = 60;

const SOURCE: Record<RoadSourceId, { name: string; credit: string; site: string }> = {
  caltrans: { name: 'Caltrans', credit: 'Camera image: California Department of Transportation (Caltrans).', site: 'Open on the Caltrans site' },
  odot: { name: 'ODOT TripCheck', credit: 'Camera image: Oregon Department of Transportation, TripCheck.', site: 'Open on TripCheck' },
};

const FOCUSABLE = 'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])';

function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return 'just now';
  if (s < 90) return `${Math.round(s / 5) * 5} s ago`;
  return `${Math.round(s / 60)} min ago`;
}
const bust = (url: string, stamp: number) => (stamp ? `${url}${url.includes('?') ? '&' : '?'}_=${stamp}` : url);

export default function CameraModal(props: {
  cameras: RoadCamera[];
  cameraId: string | null;
  timeline: TripTimeline | null;
  onClose: () => void;
  onSelect: (cameraId: string) => void;
  onSeek: (tMs: number) => void;
  /** Exact credit text per source, if the data layer has one; sensible defaults otherwise. */
  credits?: Partial<Record<RoadSourceId, string>>;
}) {
  const { cameras, cameraId, timeline, onClose, onSelect, onSeek, credits } = props;
  const titleId = useId();
  const index = cameraId == null ? -1 : cameras.findIndex((c) => c.id === cameraId);
  const camera = index >= 0 ? cameras[index] : null;
  const open = camera != null;
  const tz = timeline?.plan.origin.timezone || DEFAULT_TZ;

  // Per-camera image state. stamp 0 = the plain URL (which the neighbour preload has warmed);
  // a refresh re-requests with a cache-busting stamp.
  const [img, setImg] = useState<{ id: string | null; stamp: number; status: 'loading' | 'ok' | 'error'; requestedAt: number; loadedAt: number | null }>({
    id: null,
    stamp: 0,
    status: 'loading',
    requestedAt: 0,
    loadedAt: null,
  });
  const [now, setNow] = useState(0);
  if (camera && img.id !== camera.id) {
    const t = Date.now();
    setImg({ id: camera.id, stamp: 0, status: 'loading', requestedAt: t, loadedAt: null });
    setNow(t);
  }

  const everyS = Math.min(MAX_REFRESH_S, Math.max(MIN_REFRESH_S, camera?.refreshSeconds ?? DEFAULT_REFRESH_S));
  const canRefresh = camera != null && camera.inService && img.status !== 'loading' && now - img.requestedAt >= MIN_REFRESH_S * 1000;
  const refresh = () => {
    const t = Date.now();
    setNow(t);
    setImg((s) => (t - s.requestedAt < MIN_REFRESH_S * 1000 || s.status === 'loading' ? s : { ...s, stamp: t, status: 'loading', requestedAt: t }));
  };

  // One ticker drives the "loaded N s ago" text and the auto-refresh. It stops while the tab is hidden
  // and catches up when the tab comes back.
  const live = useRef({ everyS, inService: camera?.inService ?? false });
  useEffect(() => {
    live.current = { everyS, inService: camera?.inService ?? false };
  });
  useEffect(() => {
    if (!open) return;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      const t = Date.now();
      setNow(t);
      const { everyS: every, inService } = live.current;
      if (!inService) return;
      setImg((s) => (s.status === 'loading' || t - s.requestedAt < every * 1000 ? s : { ...s, stamp: t, status: 'loading', requestedAt: t }));
    };
    const timer = setInterval(tick, 5000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [open]);

  // Warm one neighbour each way so stepping along the route feels instant.
  const prev = index > 0 ? cameras[index - 1] : null;
  const next = index >= 0 && index < cameras.length - 1 ? cameras[index + 1] : null;
  const prevUrl = prev?.inService ? prev.imageUrl : null;
  const nextUrl = next?.inService ? next.imageUrl : null;
  useEffect(() => {
    const warm = [prevUrl, nextUrl].filter((u): u is string => !!u).map((u) => {
      const im = new Image();
      im.referrerPolicy = 'no-referrer';
      im.src = u;
      return im;
    });
    return () => warm.forEach((im) => (im.src = ''));
  }, [prevUrl, nextUrl]);

  // Dialog plumbing: focus in and back out, page scroll locked.
  const dialog = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    dialog.current?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);

  const swipe = useRef<{ x: number; y: number } | null>(null);

  if (!camera) return null;

  const step = (dir: -1 | 1) => {
    const target = dir < 0 ? prev : next;
    if (target) onSelect(target.id);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      step(e.key === 'ArrowLeft' ? -1 : 1);
    } else if (e.key === 'Tab' && dialog.current) {
      const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) return e.preventDefault();
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === dialog.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    swipe.current = e.pointerType === 'touch' ? { x: e.clientX, y: e.clientY } : null;
  };
  const onPointerUp = (e: PointerEvent<HTMLElement>) => {
    const s = swipe.current;
    swipe.current = null;
    if (!s) return;
    const dx = e.clientX - s.x;
    if (Math.abs(dx) > 56 && Math.abs(e.clientY - s.y) < 48) step(dx > 0 ? -1 : 1);
  };

  const src = SOURCE[camera.source] ?? { name: camera.source, credit: '', site: 'Open on the DOT site' };
  const where = [[camera.road, camera.direction].filter(Boolean).join(' '), `mi ${Math.round(miles(camera.distM)).toLocaleString('en-US')} of your route`]
    .filter(Boolean)
    .join(', ');
  const hasPicture = img.loadedAt != null;

  return createPortal(
    <div
      className="rt-cam__backdrop"
      data-rt-modal=""
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rt-panel rt-cam" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={dialog} onKeyDown={onKeyDown}>
        <header className="rt-cam__head">
          <div className="rt-cam__titles">
            <h2 className="rt-cam__name" id={titleId}>
              {camera.name}
            </h2>
            <p className="rt-cam__where rt-num">
              {where} <span className="rt-cam__src">{src.name}</span>
            </p>
          </div>
          <button type="button" className="rt-cam__close" aria-label="Close" onClick={onClose}>
            <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
              <path d="M2 2l10 10M12 2L2 12" stroke="currentColor" strokeWidth="1.8" fill="none" />
            </svg>
          </button>
        </header>

        <figure className="rt-cam__figure" aria-busy={img.status === 'loading'} onPointerDown={onPointerDown} onPointerUp={onPointerUp} onPointerCancel={() => (swipe.current = null)}>
          {camera.inService ? (
            <>
              <img
                key={camera.id}
                className="rt-cam__img"
                src={bust(camera.imageUrl, img.stamp)}
                alt={`Live traffic camera view: ${camera.name}${camera.direction ? `, looking ${camera.direction}` : ''}`}
                referrerPolicy="no-referrer"
                loading="eager"
                decoding="async"
                draggable={false}
                data-shown={hasPicture}
                onLoad={() => setImg((s) => (s.id === camera.id ? { ...s, status: 'ok', loadedAt: Date.now() } : s))}
                onError={() => setImg((s) => (s.id === camera.id ? { ...s, status: 'error' } : s))}
              />
              {img.status === 'loading' && (
                <span className={hasPicture ? 'rt-cam__wait rt-cam__wait--corner' : 'rt-cam__wait'}>
                  <Busy compact={hasPicture}>{hasPicture ? 'Refreshing' : 'Loading the camera image…'}</Busy>
                </span>
              )}
              {img.status === 'error' && (
                <div className={hasPicture ? 'rt-cam__fail rt-cam__fail--strip' : 'rt-cam__fail'} role="alert">
                  <strong>The camera image didn't load.</strong>
                  {hasPicture && ' Showing the last image.'}
                  {camera.pageUrl && (
                    <>
                      {' '}
                      <a href={camera.pageUrl} target="_blank" rel="noreferrer">
                        {src.site}
                      </a>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="rt-cam__fail">
              <strong>This camera is out of service.</strong>
              {camera.pageUrl && (
                <>
                  {' '}
                  <a href={camera.pageUrl} target="_blank" rel="noreferrer">
                    {src.site}
                  </a>
                </>
              )}
            </div>
          )}
        </figure>

        <div className="rt-cam__info">
          <p className="rt-cam__live">
            <span className="rt-cam__badge">Live now</span>
            <span>
              You pass here <b className="rt-num">{fmtLocal(camera.etaUtcMs, tz)}</b>.
            </span>
          </p>
          <div className="rt-cam__meta">
            <span className="rt-num" role="status">
              {!camera.inService
                ? 'No image'
                : img.loadedAt != null
                  ? `Updated ${fmtAgo(now - img.loadedAt)}`
                  : img.status === 'error'
                    ? 'No image yet'
                    : 'Loading'}
            </span>
            {camera.inService && (
              <button type="button" className="rt-btn rt-cam__refresh" onClick={refresh} disabled={!canRefresh} title={canRefresh ? 'Fetch the latest image' : `Available ${MIN_REFRESH_S} s after the last request`}>
                Refresh
              </button>
            )}
          </div>
          <div className="rt-cam__links">
            {camera.streamUrl && (
              <a href={camera.streamUrl} target="_blank" rel="noreferrer">
                Watch live video
              </a>
            )}
            {camera.pageUrl && (
              <a href={camera.pageUrl} target="_blank" rel="noreferrer">
                {src.site}
              </a>
            )}
            <span className="rt-cam__credit">{credits?.[camera.source] ?? src.credit}</span>
          </div>
        </div>

        <div className="rt-cam__foot">
          <div className="rt-cam__nav">
            <button type="button" className="rt-btn rt-cam__step" onClick={() => step(-1)} disabled={!prev} aria-label="Previous camera along the route">
              <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
                <path d="M6.5 1.5L3 5l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
              </svg>
              Previous
            </button>
            <span className="rt-cam__pos rt-num" aria-live="polite">
              Camera {index + 1} of {cameras.length}
            </span>
            <button type="button" className="rt-btn rt-cam__step" onClick={() => step(1)} disabled={!next} aria-label="Next camera along the route">
              Next
              <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true">
                <path d="M3.5 1.5L7 5 3.5 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            </button>
          </div>
          <button type="button" className="rt-btn rt-cam__seek" onClick={() => onSeek(camera.etaUtcMs)} title="Jump the trip clock to when you pass this camera">
            Move clock here
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
