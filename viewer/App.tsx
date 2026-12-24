/**
 * The guide: the document on one side, the panel that walks the reader through
 * the request on the other. One primary action (Next), the current tier open,
 * later tiers folded with their counts, the save state always visible.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { commentRequired, resolveResponseType } from '../src/presets';
import { replyLink } from '../src/link';
import type { Doc, Extra, Item, Option, Request, ResponseType, Target } from '../src/spec';
import { originalUrl, pageKey } from '../src/content';
import type { Tracker } from './track';
import { DocFrame, frameSurface, shadowSurface, textFragmentUrl } from './docframe';
import { listenToFrame, localSurface, probeAgent, remoteSurface, type AnnotationHooks, type DocSurface, type SurfaceEvents } from './surface';
import { PROTOCOL, readFromAgent, wrap, type PageInfo, type Placement } from './protocol';
import { mountShadowDocument } from './shadowdoc';
import type { HttpSink } from './persist';
import { publishRevision } from '../src/remote';
import { itemHash } from '../src/request';
import { drafts, type DraftValue } from './drafts';
import { answered, modeOf, queue, tiers, useT, useViewer, type ViewerState } from './state';
import { fill, introText } from './i18n';
import { groupThreads, type Thread, type ThreadComment } from '../src/events';
import { mergeResponses, readerMarkdown } from '../src/collect';
import { adoptDevice, forgetDevice, resumeLink } from './device';
import { MoreInfo, aboutFacts } from './about';
import { SubmitPanel } from './submit';
import { closed, select, type Selected } from './selection';
const TONE_CLASS: Record<Option['tone'], string> = { positive: 'tone-pos', neutral: 'tone-neu', attention: 'tone-att', blocking: 'tone-blk' };

// ---------------------------------------------------------------------------

export function App({ sink, tracker = null }: { sink: HttpSink | null; tracker?: Tracker | null }) {
  const request = useViewer((s) => s.request);
  const error = useViewer((s) => s.error);
  const t = useT();
  if (error) return <Notice title={t.cannotOpen} body={error} />;
  if (!request) return <Notice title={t.loading} body="" busy />;
  return <Guide request={request} sink={sink} tracker={tracker} />;
}

function Notice({ title, body, busy }: { title: string; body: string; busy?: boolean }) {
  return (
    <main className="notice" aria-busy={busy}>
      <h1>{title}</h1>
      {body && <p>{body}</p>}
    </main>
  );
}

// ---------------------------------------------------------------------------

function Guide({ request, sink, tracker }: { request: Request; sink: HttpSink | null; tracker: Tracker | null }) {
  const reader = useViewer((s) => s.reader);
  const responses = useViewer((s) => s.responses);
  const view = useViewer((s) => s.view);
  const current = useViewer((s) => s.current);
  const pages = useViewer((s) => s.pages);
  const { go, setView, setSeen, setPublish } = useViewer.getState();
  const t = useT();
  const items = useMemo(() => queue(request, reader.id), [request, reader.id]);
  const preview = useViewer((s) => s.preview);
  // Submit exists only when the sender bound this request to a publish target (ADR 0001): ask, and
  // ask again (less and less often) while the server cannot be reached, so a network blip does not hide it.
  useEffect(() => {
    if (!sink || preview || !request.items.length) return;
    let live = true;
    let wait = 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const p = await sink.publishState();
      if (!live) return;
      if (p !== undefined) setPublish(p);
      else timer = setTimeout(ask, (wait = Math.min(120000, wait * 2)));
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [sink, preview, request.id]);
  /** No items: a freeform request (the reader highlights and comments on anything). */
  const freeform = items.length === 0;
  // A draft kept from before a reload reopens where it was: the edit box of a saved comment, or the new one.
  const [kept] = useState(() => drafts()?.all() ?? []);
  const [focused, setFocused] = useState<string | null>(() => {
    const e = kept.find((d) => d.kind === 'edit' && responses?.extras.some((x) => x.id === d.id));
    return e && e.kind === 'edit' ? e.id : null;
  });
  const mode = modeOf(request, reader);
  const frames = useRef(new Map<string, DocSurface | null>());
  /** Bumped when a document's surface is set (attached, replaced, or gone). */
  const [frameTick, bump] = useState(0);
  /** Bumped when a document's placements change (a remote page answered, a live page re-rendered). */
  const [placed, setPlaced] = useState(0);
  const keptNew = kept.find((d): d is Extract<DraftValue, { kind: 'new' }> => d.kind === 'new');
  const [selection, setSelection] = useState<Selected | null>(
    keptNew ? { doc: keptNew.doc, target: keptNew.target, text: keptNew.text, url: keptNew.url, open: true, restored: keptNew.comment } : null,
  );

  const currentItem = items.find((i) => i.id === current) ?? null;
  const docOfItem = (i: Item | null): Doc => request.documents.find((d) => d.id === i?.doc) ?? request.documents[0]!;
  const [shownDoc, setShownDoc] = useState(request.documents[0]!.id);
  useEffect(() => {
    if (currentItem) setShownDoc(docOfItem(currentItem).id);
  }, [currentItem?.id]);

  const anchorOf = useCallback(
    (i: Item): Placement | null => {
      const f = frames.current.get(docOfItem(i).id);
      return f ? f.anchor(i) : null;
    },
    [request, placed],
  );

  // Paint and reveal whenever the current item, answers, or a frame change.
  const group = useViewer((s) => s.group);
  const me = useSelfKey();
  // In a review group, the other members' comments are highlighted too (and open their thread when clicked).
  const others = useMemo(() => (group ? group.logs.filter((l) => l.reader !== me && !l.role).flatMap((l) => l.responses.extras) : []), [group, me]);
  const extras = useMemo(() => [...(responses?.extras ?? []), ...others], [responses?.extras, others]);
  // A comment belongs to the page it was made on; the reader may have followed links since.
  const onPage = (docId: string) => (x: Extra) => x.doc === docId && (!x.url || !pages[docId] || x.url === pages[docId]!.url);
  const extrasRef = useRef<(docId: string) => Extra[]>(() => []);
  extrasRef.current = (docId) => extras.filter(onPage(docId));
  const paint = (docId: string, f: DocSurface) => {
    const mine = items.filter((i) => docOfItem(i).id === docId);
    const done = mine.filter((i) => answered(responses, i.id)).map((i) => i.id);
    f.paint({
      items: mine.map((i) => ({ id: i.id, ...(i.target ? { target: i.target } : {}) })),
      ...(current ? { current } : {}),
      done,
      extras: extras.filter(onPage(docId)).map((x) => ({ id: x.id, target: x.target })),
    });
  };
  // A live document that re-renders repaints itself (the surface keeps what was painted last).
  useEffect(() => {
    for (const [docId, f] of frames.current) if (f) paint(docId, f);
  }, [current, responses, frameTick, pages, extras]);
  // Scroll to the current passage when the reader moves to it (or its document first shows), never
  // because the page re-rendered or a comment arrived: the reader may be reading elsewhere.
  useEffect(() => {
    if (currentItem) frames.current.get(docOfItem(currentItem).id)?.reveal(currentItem);
  }, [current, frameTick]);
  // What the reader saw of the current passage, once its document says where it is.
  useEffect(() => {
    const a = currentItem ? anchorOf(currentItem) : null;
    if (currentItem && a) setSeen(currentItem.id, a.passageHash);
  }, [current, placed, frameTick]);

  const onFrame = useCallback((docId: string, frame: DocSurface | null) => {
    frames.current.set(docId, frame);
    bump((n) => n + 1);
  }, []);
  /** What a document's surface reports, for the panel (the page itself is reported by its view). */
  // Read through a ref: a surface keeps the handlers it was made with.
  const latest = useRef({ itemIds: new Set<string>(), tracker });
  latest.current = { itemIds: new Set(items.map((i) => i.id)), tracker };
  const eventsFor = useCallback(
    (docId: string): Omit<SurfaceEvents, 'onPage'> => ({
      onSelection: (s) => setSelection((now) => select(now, s && { doc: docId, url: useViewer.getState().pages[docId]?.url, ...s })),
      // An item's passage: go to that item. A comment's highlight: open that comment, to read or edit it.
      onPick: ({ item, extra }) => (item && latest.current.itemIds.has(item) ? go(item) : extra ? setFocused(extra) : undefined),
      onChange: () => setPlaced((n) => n + 1),
      onActivity: (depth) => latest.current.tracker?.activity(depth),
    }),
    [],
  );
  const unplacedIds = useMemo(() => new Set([...frames.current.values()].flatMap((f) => f?.unplaced() ?? [])), [placed, frameTick]);

  const next = () => {
    const at = currentItem ? items.indexOf(currentItem) : -1;
    const after = items.slice(at + 1).find((i) => !answered(responses, i.id)) ?? items.slice(0, Math.max(0, at)).find((i) => !answered(responses, i.id));
    if (!after) return setView('done');
    if (currentItem && after.priority !== currentItem.priority && items.filter((i) => i.priority === currentItem.priority).every((i) => answered(responses, i.id))) {
      go(after.id);
      return setView('pause');
    }
    go(after.id);
  };
  const back = () => {
    const at = currentItem ? items.indexOf(currentItem) : items.length;
    if (at > 0) go(items[at - 1]!.id);
  };
  const start = () => go((items.find((i) => !answered(responses, i.id)) ?? items[0]!).id);

  useEffect(() => {
    if (view === 'item' && !current && items.length) start();
  }, [view, current]);

  const selectionBox = request.allowExtra && selection && (freeform || view !== 'intro') && (
    <SelectionBox selection={selection} onOpen={() => setSelection((now) => now && { ...now, open: true })} onDone={() => setSelection((now) => closed(now, (doc) => useViewer.getState().pages[doc]?.url))} />
  );
  return (
    <div className={`layout${freeform ? ' freeform' : ''}`}>
      <section className="doc-pane" aria-label={t.documentLabel}>
        {request.documents.length > 1 && (
          <div className="doc-tabs" role="tablist">
            {request.documents.map((d) => (
              <button key={d.id} role="tab" aria-selected={shownDoc === d.id} onClick={() => setShownDoc(d.id)}>
                {d.title ?? d.id}
              </button>
            ))}
          </div>
        )}
        {request.documents.map((d) => (
          <DocView key={d.id} doc={d} hidden={d.id !== shownDoc} onFrame={onFrame} eventsFor={eventsFor} tracker={tracker} isFirstDoc={d.id === request.documents[0]!.id} />
        ))}
      </section>
      <aside className="panel" aria-label={t.guideLabel}>
        <Header request={request} sink={sink} />
        {!freeform && <Progress items={items} />}
        {freeform ? (
          <div className="panel-body">
            <ResumeOffer request={request} sink={sink} />
            {selectionBox}
            <Freeform request={request} />
            <Unplaced ids={unplacedIds} extras={extras} focused={focused} onFocused={setFocused} />
            {group ? <Discussion focused={focused} onFocused={setFocused} /> : <Comments docs={request.documents} focused={focused} onFocused={setFocused} skip={unplacedIds} />}
            <KeepMine request={request} unplaced={unplacedIds} />
          </div>
        ) : (
        <div className="panel-body">
          <ResumeOffer request={request} sink={sink} />
          {view === 'intro' && <Intro request={request} items={items} onStart={start} />}
          {view === 'pause' && currentItem && <Pause next={currentItem} onGo={() => setView('item')} onStop={() => setView('done')} />}
          {view === 'item' && currentItem && (
            <ItemCard
              key={currentItem.id}
              request={request}
              item={currentItem}
              anchored={anchorOf(currentItem)}
              doc={docOfItem(currentItem)}
              index={items.indexOf(currentItem)}
              total={items.length}
              onNext={next}
              onBack={back}
            />
          )}
          {view === 'done' && <Done request={request} items={items} sink={sink} />}
          {selectionBox}
          {view !== 'intro' && <ItemList items={items} request={request} mode={mode} />}
          {view !== 'intro' && request.allowExtra && <Unplaced ids={unplacedIds} extras={extras} focused={focused} onFocused={setFocused} />}
          {view !== 'intro' && request.allowExtra && (group ? <Discussion focused={focused} onFocused={setFocused} /> : <Comments docs={request.documents} focused={focused} onFocused={setFocused} skip={unplacedIds} />)}
          {view !== 'intro' && <KeepMine request={request} unplaced={unplacedIds} />}
          {view !== 'intro' && view !== 'done' && (
            <button className="link-btn finish" onClick={() => setView('done')}>
              {t.finishForNow}
            </button>
          )}
        </div>
        )}
      </aside>
    </div>
  );
}

// ---------------------------------------------------------------------------

const URL_RE = /https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g;

/** Plain text with its http(s) URLs as links (opened in a new tab); nothing else is interpreted. */
function Linked({ text }: { text: string }) {
  const parts: Array<string | { url: string }> = [];
  let at = 0;
  for (const m of text.matchAll(URL_RE)) {
    parts.push(text.slice(at, m.index), { url: m[0] });
    at = m.index! + m[0].length;
  }
  parts.push(text.slice(at));
  return (
    <>
      {parts.map((p, i) =>
        typeof p === 'string' ? (
          p
        ) : (
          <a key={i} href={p.url} target="_blank" rel="noopener noreferrer">
            {p.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}
          </a>
        ),
      )}
    </>
  );
}

// ---------------------------------------------------------------------------

/** Whether this page runs in an opaque origin (a sandbox without allow-same-origin, a file opened from mail). */
const opaqueOrigin = () => {
  try {
    return self.origin === 'null';
  } catch {
    return true;
  }
};

/** Where a framed document is now, as a page: its original address (not the proxy's), or the document's own for a snapshot. */
function pageOf(doc: Doc, p: PageInfo): { url: string; title?: string } {
  const own = doc.href ?? (doc.source.kind === 'url' ? new URL(doc.source.url, location.href).href : `#${doc.id}`);
  const found = /^https?:/i.test(p.url) ? pageKey(originalUrl(p.url)) : own;
  // Only a web address is kept (a proxy link could name anything as its page).
  const url = /^https?:\/\//i.test(found) ? found : own;
  return { url, ...(p.title?.trim() ? { title: p.title.trim().slice(0, 500) } : {}) };
}

/** A document's own page, as its surface reports it. */
const pageInfo = (d: Document): PageInfo => ({ url: d.URL, title: d.title, lang: d.documentElement.lang || undefined });

const originOf = (url: string | undefined) => {
  try {
    return url ? new URL(url, location.href).origin : undefined;
  } catch {
    return undefined;
  }
};

/** The frame's sandbox. A page met through its agent runs isolated: its scripts, in an opaque origin, never this one. */
const SANDBOX = {
  isolated: 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox',
  live: 'allow-same-origin allow-scripts allow-popups allow-popups-to-escape-sandbox',
  static: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox',
};

type DocViewProps = {
  doc: Doc;
  hidden: boolean;
  onFrame: (id: string, f: DocSurface | null) => void;
  eventsFor: (id: string) => Omit<SurfaceEvents, 'onPage'>;
  tracker: Tracker | null;
  isFirstDoc: boolean;
};

/**
 * A document in a frame. The viewer chooses how to reach it: the frame's DOM when it can (same
 * origin: a local surface), else the page's agent when one says hello (a remote surface), else the
 * document's fallback (the proxy's copy), else it is shown detached, with each passage in the panel.
 */
function DocView({ doc, hidden, onFrame, eventsFor, tracker, isFirstDoc }: DocViewProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const t = useT();
  const inline = doc.source.kind === 'inline' ? doc.source : null;
  const url = doc.source.kind === 'url' ? doc.source : null;
  // A live document runs its own scripts (url sources only, never a snapshot: see DocumentSource).
  const live = !!url && (url.scripts === true || !!url.agent);
  const [src, setSrc] = useState(url?.url);
  const isolated = !!url?.agent && src === url.url;
  // An inline document can always be shown in our own DOM; a nested frame only when it is reachable.
  const [mode, setMode] = useState<'frame' | 'shadow' | 'detached' | 'remote'>(() => (inline && opaqueOrigin() ? 'shadow' : 'frame'));
  const shown = useRef<DocSurface | null>(null);
  const use = (s: DocSurface | null) => {
    shown.current?.dispose();
    shown.current = s;
    onFrame(doc.id, s);
  };
  useEffect(() => () => shown.current?.dispose(), []);
  const events = useMemo<SurfaceEvents>(
    () => ({
      ...eventsFor(doc.id),
      onPage: (p) => {
        useViewer.getState().setPage(doc.id, pageOf(doc, p));
        // The page's own language counts for the viewer's (below the link's lang=): the first page of
        // the first document only (setPageLang ignores later calls, e.g. after following a link).
        if (isFirstDoc) useViewer.getState().setPageLang(p.lang);
      },
    }),
    [eventsFor],
  );

  // A page that carries the agent: its messages, from this frame's window only, and from the page's
  // own origin unless the page is sandboxed (an opaque origin, "null").
  const remote = useRef<ReturnType<typeof remoteSurface> | null>(null);
  useEffect(() => {
    const frame = ref.current;
    if (!frame || inline || !src) return;
    const expected = originOf(src);
    // What the agent says of its page: a page on another site than the document's is not the
    // document (the reader followed a link away): it gets nothing, and the view detaches.
    const remoteEvents: SurfaceEvents = {
      ...events,
      onPage: (p) => {
        if (originOf(p.url) !== expected) {
          remote.current?.left();
          return detach();
        }
        if (shown.current !== remote.current) {
          use(remote.current);
          setMode('remote');
        }
        events.onPage(p);
      },
    };
    return listenToFrame(frame, (data, origin) => {
      if (origin !== 'null' && origin !== expected) return;
      if (!remote.current) {
        const m = readFromAgent(data);
        if (!m || reachable(frame)) return; // a reachable page is driven directly
        const peer = { post: (msg: unknown) => frame.contentWindow?.postMessage(msg, origin === 'null' ? '*' : origin) };
        // An agent said hello: connect it. Only once it is ready (it may refuse this viewer) is the page remote.
        if (m.type === 'hello' && m.protocol === PROTOCOL) return peer.post(wrap({ type: 'connect', protocol: PROTOCOL }));
        if (m.type !== 'ready') return;
        remote.current = remoteSurface(peer, remoteEvents);
      }
      remote.current.receive(data);
    });
  }, [src]);

  // The document a local surface was made for: a live page is attached as soon as its DOM is parsed
  // (its load event can be seconds later, after fonts and images), and not again on load.
  const attached = useRef<Document | null>(null);
  useEffect(() => {
    if (!live || isolated) return; // an isolated page is never readable from here
    const poll = window.setInterval(() => {
      let d: Document | null = null;
      try {
        d = ref.current?.contentDocument ?? null;
      } catch {
        // cross-origin: onLoad looks for its agent
      }
      if (!d || d.URL === 'about:blank' || d.readyState === 'loading' || attached.current === d) return;
      window.clearInterval(poll);
      onLoad();
    }, 100);
    return () => window.clearInterval(poll);
  }, [live, src]);
  const onLoad = () => {
    const frame = ref.current!;
    if (remote.current) {
      // The frame loaded a page: if no agent is ready there within the wait, the page left the document.
      void probeAgent(frame).then((ok) => {
        if (!ok) {
          remote.current?.left();
          detach();
        }
      });
      return;
    }
    try {
      const surface = frameSurface(ref.current!);
      if (attached.current === surface.doc) return;
      attached.current = surface.doc;
      tracker?.watch(surface.doc);
      const s = localSurface(new DocFrame(surface), events, { live, page: () => pageInfo(surface.doc), hooks: live ? () => (surface.win as { annotationHooks?: AnnotationHooks }).annotationHooks : undefined });
      // An app's own routes (#/…) are pages too; the document stays, so say when the route changes.
      const onRoute = () => events.onPage(pageInfo(surface.doc));
      surface.win.addEventListener('hashchange', onRoute);
      surface.win.addEventListener('popstate', onRoute);
      use(s);
      setMode('frame');
    } catch {
      // The document it showed is gone (or was never reachable): nothing may paint into it now.
      attached.current = null;
      use(null);
      // Only an opaque origin gets the shadow root: on a normal origin the document must stay
      // in its script-less frame, away from this page's storage and API.
      if (inline && opaqueOrigin()) return setMode('shadow');
      if (!live) return detach();
      // A page on another origin: annotated through its agent, if it has one.
      void probeAgent(frame).then((ok) => {
        if (ok || remote.current) return;
        if (url?.agent?.fallback && src !== url.agent.fallback) setSrc(url.agent.fallback);
        else detach();
      });
    }
  };
  const detach = () => {
    use(null);
    setMode('detached');
  };
  if (mode === 'shadow' && inline) return <ShadowDocView doc={doc} html={inline.html} baseUrl={inline.baseUrl} hidden={hidden} onFrame={onFrame} events={events} />;
  const srcDoc = inline ? withBase(inline.html, inline.baseUrl) : undefined;
  return (
    <div className="doc-view" hidden={hidden}>
      {mode === 'detached' && <p className="doc-detached">{t.detachedOtherSite}</p>}
      {/* A new frame when the address changes to the fallback: its sandbox must apply from its first load. */}
      <iframe key={src ?? 'inline'} ref={ref} title={doc.title ?? doc.id} src={src} srcDoc={srcDoc} onLoad={onLoad} sandbox={isolated ? SANDBOX.isolated : live && src === url?.url ? SANDBOX.live : SANDBOX.static} />
    </div>
  );
}

/** Whether the frame's document can be read from here (same origin). */
function reachable(frame: HTMLIFrameElement): boolean {
  try {
    return !!frame.contentDocument;
  } catch {
    return false;
  }
}

/** An inline document rendered into a shadow root of the viewer itself (see shadowdoc.ts). */
function ShadowDocView({ doc, html, baseUrl, hidden, onFrame, events }: { doc: Doc; html: string; baseUrl?: string; hidden: boolean; onFrame: (id: string, f: DocSurface | null) => void; events: SurfaceEvents }) {
  const t = useT();
  const scroller = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let s: DocSurface | null = null;
    try {
      const { shadow, body } = mountShadowDocument(host.current!, html, { baseUrl });
      // mountShadowDocument copies the parsed document's lang onto the root around `body`.
      const lang = body.parentElement?.getAttribute('lang') ?? undefined;
      s = localSurface(new DocFrame(shadowSurface(shadow, body, scroller.current!, doc.id)), events, { page: () => ({ url: doc.href ?? `#${doc.id}`, lang }) });
      onFrame(doc.id, s);
    } catch (e) {
      console.warn('[annoquest] could not show the document here:', e);
      onFrame(doc.id, null);
      setFailed(true);
    }
    return () => s?.dispose();
  }, [html]);
  if (failed)
    return (
      <div className="doc-view" hidden={hidden}>
        <p className="doc-detached">{t.cannotShow}</p>
      </div>
    );
  return (
    <div className="doc-view" hidden={hidden}>
      <div className="doc-shadow" ref={scroller} role="document" aria-label={doc.title ?? doc.id}>
        <div ref={host} />
      </div>
    </div>
  );
}

/** Links in a framed snapshot open a new tab (a link followed inside the frame would take it away). */
const withBase = (html: string, baseUrl?: string) => {
  // Ours goes first: the first <base> with a target wins, and a document's own <base href> still applies.
  const tag = `<base${baseUrl ? ` href="${baseUrl.replace(/"/g, '&quot;')}"` : ''} target="_blank">`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head([^>]*)>/i, (m) => `${m}${tag}`) : `${tag}${html}`;
};

// ---------------------------------------------------------------------------

function Header({ request, sink }: { request: Request; sink: HttpSink | null }) {
  const s = useViewer((x) => x.sink);
  const localSaved = useViewer((x) => x.localSaved);
  const user = useViewer((x) => x.serverUser);
  const reader = useViewer((x) => x.reader);
  const lang = useViewer((x) => x.lang);
  const t = useT();
  let status: { text: string; cls: string; action?: { label: string; run: () => void } };
  if (s.kind === 'local') status = localSaved ? { text: t.savedOnDevice, cls: 'ok' } : { text: t.cannotSaveOnDevice, cls: 'bad' };
  else if (s.kind === 'saving') status = { text: t.saving, cls: 'busy' };
  else if (s.kind === 'pending') status = { text: t.sendingShortly, cls: 'busy' };
  else if (s.kind === 'waiting') status = { text: t.waitingForSender, cls: 'warn' };
  else if (s.kind === 'sent') status = { text: s.at ? t.sentAt(new Date(s.at).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })) : t.upToDate, cls: 'ok' };
  else if (s.kind === 'offline') status = { text: t.offline, cls: 'warn', action: { label: t.retry, run: () => void sink?.flush() } };
  else if (s.kind === 'auth') status = { text: t.signInAgain, cls: 'warn', action: { label: t.signIn, run: () => location.reload() } };
  else status = { text: s.message, cls: 'bad' };
  const preview = useViewer((x) => x.preview);
  const publishable = useViewer((x) => x.publishable);
  const [publishing, setPublishing] = useState<'idle' | 'busy' | string>('idle');
  if (preview) status = { text: t.previewNotice, cls: 'busy' };
  if (preview && publishable && request.sink.kind === 'http') {
    const api = request.sink.url;
    status =
      publishing === 'busy'
        ? { text: t.publishing, cls: 'busy' }
        : {
            text: publishing === 'idle' ? t.previewNewVersion : publishing,
            cls: 'warn',
            action: {
              label: t.publishRevision,
              run: () => {
                setPublishing('busy');
                publishRevision(request, { api })
                  .then(() => location.replace(`${location.pathname}?spec=${encodeURIComponent(`${api.replace(/\/$/, '')}/requests/${request.id}`)}`))
                  .catch((e: Error) => setPublishing(t.notPublished(e.message)));
              },
            },
          };
  }
  const who = reader.name ?? user ?? reader.email;
  return (
    <header className="panel-head">
      <h1>{request.title}</h1>
      <p className="meta">
        {request.requester?.name && t.from(request.requester.name)}
        {who && t.answeringAs(who)}
        {request.due && t.dueBy(request.due)}
      </p>
      <p className={`save save-${status.cls}`} role="status" aria-live="polite">
        {status.text}
        {status.action && (
          <button className="link-btn" onClick={status.action.run}>
            {status.action.label}
          </button>
        )}
      </p>
    </header>
  );
}

function Progress({ items }: { items: Item[] }) {
  const responses = useViewer((s) => s.responses);
  const ts = tiers(items, responses);
  const t = useT();
  return (
    <div className="progress" aria-label={t.progressLabel}>
      {ts.map((tier) => (
        <div key={tier.priority} className={`tier-progress p-${tier.priority}`}>
          <span>{t.tier[tier.priority]}</span>
          <meter min={0} max={tier.items.length} value={tier.done} />
          <span className="count">
            {tier.done}/{tier.items.length}
          </span>
        </div>
      ))}
    </div>
  );
}

function Intro({ request, items, onStart }: { request: Request; items: Item[]; onStart: () => void }) {
  const responses = useViewer((s) => s.responses);
  const reader = useViewer((s) => s.reader);
  const user = useViewer((s) => s.serverUser);
  const { setName } = useViewer.getState();
  const ts = tiers(items, responses);
  const needName = !reader.name && !user && !reader.id;
  const t = useT();
  return (
    <div className="intro">
      {(introText(request.intro, t) ?? '').split(/\n\s*\n/).filter(Boolean).map((p, i) => (
        <p key={i}>
          <Linked text={p} />
        </p>
      ))}
      <ul className="tier-summary">
        {ts.map((tier) => (
          <li key={tier.priority}>
            <strong>{t.tier[tier.priority]}</strong>: {t.itemCount(tier.items.length)}
            {tier.minutes ? t.aboutMinutes(Math.round(tier.minutes)) : ''}
          </li>
        ))}
      </ul>
      <p className="hint">{t.startHint(request.sink.kind === 'http')}</p>
      <About request={request} />
      {needName && (
        <label className="field">
          {t.yourNameForAnswers}
          <input defaultValue={responses?.reader.name ?? ''} onBlur={(e) => setName(e.target.value.trim())} placeholder={t.optional} />
        </label>
      )}
      <button className="primary" onClick={onStart}>
        {Object.keys(responses?.answers ?? {}).length ? t.continue : t.start}
      </button>
    </div>
  );
}

function Pause({ next, onGo, onStop }: { next: Item; onGo: () => void; onStop: () => void }) {
  const t = useT();
  return (
    <div className="pause">
      <h2>{t.tierDone}</h2>
      <p>{fill(t.nextUp, { tier: <strong key="tier">{t.tierInline[next.priority]}</strong> })}</p>
      <div className="row">
        <button className="primary" onClick={onGo}>
          {t.keepGoing}
        </button>
        <button onClick={onStop}>{t.stopHere}</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function ItemCard(p: { request: Request; item: Item; anchored: Placement | null; doc: Doc; index: number; total: number; onNext: () => void; onBack: () => void }) {
  const { request, item, anchored, doc } = p;
  const a = useViewer((s) => s.responses?.answers[item.id]);
  const { answer } = useViewer.getState();
  const t = useT();
  const lang = useViewer((s) => s.lang);
  const rt = resolveResponseType(item, request, { lang });
  const chosen = ([] as string[]).concat(a?.value === true ? [rt.options[0]?.value ?? 'read'] : (a?.value ?? []));
  const chosenOpts = rt.options.filter((o) => chosen.includes(o.value));
  const needComment = item.comment === 'required' || chosenOpts.some(commentRequired);
  const encouraged = chosenOpts.some((o) => o.comment === 'encouraged');
  const passage = anchored?.passage ?? item.target?.quote?.exact;
  const href = doc.href ?? (doc.source.kind === 'url' ? doc.source.url : undefined);
  const stale = !!(a?.passageHash && anchored?.passageHash && a.passageHash !== anchored.passageHash);
  const updated = !!(a?.itemHash && (a.value !== undefined || a.comment) && a.itemHash !== itemHash(item));

  const pick = (o: Option) => {
    if (rt.kind === 'ack') return answer(item.id, { value: a?.value === true ? undefined : true });
    if (rt.kind === 'multi') {
      const set = new Set(chosen);
      set.has(o.value) ? set.delete(o.value) : set.add(o.value);
      return answer(item.id, { value: set.size ? [...set] : undefined });
    }
    answer(item.id, { value: a?.value === o.value ? undefined : o.value });
  };

  return (
    <article className={`card p-${item.priority}`} aria-labelledby={`t-${item.id}`}>
      <p className="where">
        <span className={`badge p-${item.priority}`}>{t.tier[item.priority]}</span>
        <span className="pos">{t.position(p.index + 1, p.total)}</span>
        {anchored?.sectionLabel && <span className="sec">§ {anchored.sectionLabel}</span>}
        {item.minutes && <span className="mins">{t.minutes(item.minutes)}</span>}
      </p>
      {item.title && <h2 id={`t-${item.id}`}>{item.title}</h2>}
      {passage && (
        <blockquote className={anchored?.how === 'section' ? 'section-excerpt' : ''}>
          {anchored?.how === 'section' ? passage.slice(0, 280) + (passage.length > 280 ? '…' : '') : passage}
        </blockquote>
      )}
      {anchored?.how === 'missing' && <p className="warn-text">{t.passageMissing}</p>}
      {anchored === null && href && item.target?.quote && (
        <p>
          <a href={textFragmentUrl(href, item.target.quote)} target="_blank" rel="noreferrer">
            {t.openPassage}
          </a>
        </p>
      )}
      <p className="prompt" id={item.title ? undefined : `t-${item.id}`}>
        <Linked text={item.prompt} />
      </p>
      {stale && <p className="warn-text">{t.passageChanged}</p>}
      {updated && <p className="warn-text">{t.itemUpdated}</p>}
      <Controls rt={rt} chosen={chosen} onPick={pick} />
      {item.comment !== 'none' && (
        <label className="field">
          {rt.kind === 'text' ? t.yourComment : needComment ? t.commentWhy : t.commentOptional}
          <textarea
            value={a?.comment ?? ''}
            onChange={(e) => answer(item.id, { comment: e.target.value })}
            rows={needComment || encouraged || rt.kind === 'text' ? 4 : 2}
            placeholder={needComment ? t.aSentenceIsEnough : encouraged ? t.optionalButHelps : ''}
          />
          {needComment && !a?.comment?.trim() && <span className="hint">{t.shortReasonHelps}</span>}
        </label>
      )}
      <div className="row nav">
        <button onClick={p.onBack} disabled={p.index === 0}>
          {t.back}
        </button>
        <button className="primary" onClick={p.onNext}>
          {answered(useViewer.getState().responses, item.id) ? t.next : t.skipForNow}
        </button>
      </div>
    </article>
  );
}

function Controls({ rt, chosen, onPick }: { rt: ResponseType; chosen: string[]; onPick: (o: Option) => void }) {
  const t = useT();
  if (rt.kind === 'text') return null;
  if (rt.kind === 'ack') {
    const o = rt.options[0] ?? { value: 'read', label: t.readAck, tone: 'positive' as const };
    const on = chosen.length > 0;
    return (
      <button className={`ack ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => onPick(o)}>
        <span className="box" aria-hidden>
          {on ? '✓' : ''}
        </span>
        {o.label}
      </button>
    );
  }
  return (
    <div className="options" role={rt.kind === 'choice' ? 'radiogroup' : 'group'} aria-label={rt.label ?? t.answerLabel}>
      {rt.options.map((o) => {
        const on = chosen.includes(o.value);
        return (
          <button key={o.value} role={rt.kind === 'choice' ? 'radio' : 'checkbox'} aria-checked={on} className={`opt ${TONE_CLASS[o.tone]} ${on ? 'on' : ''}`} onClick={() => onPick(o)} title={o.hint}>
            <span className="dot" aria-hidden />
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ItemList({ items, request, mode }: { items: Item[]; request: Request; mode: 'guided' | 'checklist' }) {
  const responses = useViewer((s) => s.responses);
  const current = useViewer((s) => s.current);
  const { go } = useViewer.getState();
  const ts = tiers(items, responses);
  const currentTier = items.find((i) => i.id === current)?.priority ?? ts[0]?.priority;
  const t = useT();
  return (
    <nav className="item-list" aria-label={t.allItemsLabel}>
      {ts.map((tier) => (
        <details key={tier.priority} open={mode === 'checklist' || tier.priority === currentTier}>
          <summary>
            {t.tier[tier.priority]} <span className="count">{tier.items.length - tier.done ? t.toGo(tier.items.length - tier.done) : t.allDone}</span>
          </summary>
          <ol>
            {tier.items.map((i) => {
              const tone = toneOf(i, request, responses);
              return (
                <li key={i.id}>
                  <button className={`row-btn ${i.id === current ? 'cur' : ''}`} onClick={() => go(i.id)} aria-current={i.id === current ? 'step' : undefined}>
                    <span className={`state ${tone ? TONE_CLASS[tone] : ''} ${answered(responses, i.id) ? 'done' : ''}`} aria-label={answered(responses, i.id) ? t.answered : t.notAnswered} />
                    <span className="label">{i.title ?? i.prompt}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        </details>
      ))}
    </nav>
  );
}

function toneOf(i: Item, request: Request, r: ViewerState['responses']): Option['tone'] | undefined {
  const a = r?.answers[i.id];
  if (!a || a.value === undefined) return a?.comment ? 'neutral' : undefined;
  const rt = resolveResponseType(i, request);
  if (a.value === true) return 'positive';
  const vals = ([] as string[]).concat(a.value);
  const tones = rt.options.filter((o) => vals.includes(o.value)).map((o) => o.tone);
  return (['blocking', 'attention', 'positive', 'neutral'] as const).find((t) => tones.includes(t));
}

// ---------------------------------------------------------------------------

function SelectionBox({ selection, onOpen, onDone }: { selection: Selected; onOpen: () => void; onDone: () => void }) {
  const { url, open, restored } = selection;
  const [text, setText] = useState(restored ?? '');
  const { addExtra } = useViewer.getState();
  const t = useT();
  // Keep what is typed, as it is typed; it is cleared when the comment is saved or cancelled.
  useEffect(() => {
    drafts()?.set('new', open && text.trim() ? { kind: 'new', doc: selection.doc, target: selection.target, text: selection.text, ...(url ? { url } : {}), comment: text } : null);
  }, [open, text, selection]);
  const done = () => {
    drafts()?.set('new', null);
    setText(''); // the box may stay, for another passage
    onDone();
  };
  if (!open)
    return (
      <div className="selection">
        <p>
          {t.selected} “{selection.text.slice(0, 80)}
          {selection.text.length > 80 ? '…' : ''}”
        </p>
        <button onClick={onOpen}>{t.commentOnThis}</button>
      </div>
    );
  return (
    <div className="selection">
      <p>“{selection.text.slice(0, 160)}”</p>
      <label className="field">
        {t.yourComment}
        <textarea autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      {text.trim() && <p className="hint draft">{t.notSavedYet}{restored && text === restored ? t.restoredAfterReload : ''}.</p>}
      <div className="row">
        <button
          className="primary"
          disabled={!text.trim()}
          onClick={() => {
            addExtra({ doc: selection.doc, target: selection.target, comment: text.trim(), ...(url ? { url } : {}) });
            done();
          }}
        >
          {t.saveComment}
        </button>
        <button onClick={done}>{t.cancel}</button>
      </div>
    </div>
  );
}

function Done({ request, items, sink }: { request: Request; items: Item[]; sink: HttpSink | null }) {
  const responses = useViewer((s) => s.responses);
  const s = useViewer((x) => x.sink);
  const publish = useViewer((x) => x.publish);
  const { finish } = useViewer.getState();
  const [copied, setCopied] = useState(false);
  const t = useT();
  const n = items.filter((i) => answered(responses, i.id)).length;
  const left = items.length - n;
  useEffect(() => {
    if (!responses?.finishedAt) finish();
    void sink?.flush();
  }, []);
  const link = responses ? replyLink(responses, location.href) : null;
  const download = () => {
    const blob = new Blob([JSON.stringify(responses, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${request.title.replace(/[^\w-]+/g, '-').slice(0, 40)}-answers.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div className="done">
      <h2>{left ? t.nOfTotalAnswered(n, items.length) : t.allDoneThanks}</h2>
      {left > 0 && <p>{t.comeBack(left)}</p>}
      {request.sink.kind === 'http' ? (
        <>
          {/* With Submit, "sent" means saved: copying is the reader's own step. */}
          <p>{s.kind === 'sent' ? (publish ? t.aboutSaved : t.answersSent) : t.answersWillSend}</p>
          <SubmitPanel sink={sink} itemIds={items.map((i) => i.id)} />
        </>
      ) : (
        <>
          <p>{t.shareReplyLink(request.requester?.name ?? t.theRequester)}</p>
          <div className="row">
            <button
              className="primary"
              onClick={async () => {
                if (link) await navigator.clipboard.writeText(link.url).catch(() => undefined);
                setCopied(true);
              }}
            >
              {copied ? t.copied : t.copyReplyLink}
            </button>
            {request.requester?.email && link && link.tier === 'email' && (
              <a className="btn" href={`mailto:${request.requester.email}?subject=${encodeURIComponent(t.replySubject(request.title))}&body=${encodeURIComponent(link.url)}`}>
                {t.emailIt}
              </a>
            )}
            <button onClick={download}>{t.download}</button>
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

/** "More information" for this request and this reader (see `about.tsx`). */
function About({ request }: { request: Request }) {
  const t = useT();
  const reader = useViewer((s) => s.reader);
  const serverUser = useViewer((s) => s.serverUser);
  const preview = useViewer((s) => s.preview);
  const group = useViewer((s) => !!s.group);
  const publishTo = useViewer((s) => s.publish?.where);
  return <MoreInfo facts={aboutFacts({ request, reader, serverUser, preview, group, publishTo })} t={t} />;
}

/** The freeform panel's head: the instructions, "More information" (which says what is recorded), and a name. */
function Freeform({ request }: { request: Request }) {
  const responses = useViewer((s) => s.responses);
  const reader = useViewer((s) => s.reader);
  const user = useViewer((s) => s.serverUser);
  const { setName } = useViewer.getState();
  const needName = !reader.name && !user && !reader.id;
  const t = useT();
  return (
    <div className="intro">
      {(introText(request.intro, t) ?? t.freeformDefaultIntro).split(/\n\s*\n/).filter(Boolean).map((p, i) => (
        <p key={i}>
          <Linked text={p} />
        </p>
      ))}
      <About request={request} />
      {needName && (
        <label className="field">
          {t.yourNameForComments}
          <input defaultValue={responses?.reader.name ?? ''} onBlur={(e) => setName(e.target.value.trim())} placeholder={t.optional} />
        </label>
      )}
      {!responses?.extras.length && <p className="hint">{t.selectHint}</p>}
    </div>
  );
}

/**
 * Comments whose passage the page no longer has (it changed since they were made): listed here with
 * their quote, never dropped silently. Opening one shows it in the comments below.
 */
function Unplaced({ ids, extras, focused, onFocused }: { ids: Set<string>; extras: Extra[]; focused: string | null; onFocused: (id: string | null) => void }) {
  const t = useT();
  const own = useViewer((s) => s.responses?.extras ?? []);
  const lost = extras.filter((x) => ids.has(x.id));
  if (!lost.length) return null;
  const mine = new Set(own.map((x) => x.id));
  return (
    <section className="comments unplaced" aria-label={t.unplaced(lost.length)}>
      <h3>{t.unplaced(lost.length)}</h3>
      <p className="hint">{t.unplacedHint}</p>
      <ul>
        {lost.map((x) =>
          // The reader's own: edited here (they are left out of "Your comments" below). Another reader's: shown.
          mine.has(x.id) ? (
            <CommentRow key={x.id} x={x} elsewhere={false} open={focused === x.id} onOpen={(on) => onFocused(on ? x.id : null)} />
          ) : (
            <li key={x.id} className="comment">
              <p className="quote">“{(x.target.quote?.exact ?? '').slice(0, 140)}”</p>
              <p className="text">{x.comment}</p>
            </li>
          ),
        )}
      </ul>
    </section>
  );
}

/** A resume link was opened: continue that device's comments here only if the reader says so. */
function ResumeOffer({ request, sink }: { request: Request; sink: HttpSink | null }) {
  const t = useT();
  const { offer, adopted } = useViewer((s) => s.resume);
  const [busy, setBusy] = useState(false);
  if (!offer)
    return adopted ? (
      <p className="hint resume-adopted">
        {t.resumeAdopted}{' '}
        <button className="link-btn" onClick={() => (forgetDevice(request.id), location.reload())}>
          {t.resumeUndo}
        </button>
      </p>
    ) : null;
  return (
    <div className="selection resume-offer" role="alert">
      <p>{t.resumeAsk}</p>
      <div className="row">
        <button
          className="primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            // What this browser has not sent yet goes first, under this browser's own device.
            await sink?.flush().catch(() => undefined);
            adoptDevice(offer, request.id);
            location.reload();
          }}
        >
          {t.resumeYes}
        </button>
        <button onClick={() => useViewer.getState().setResume({ offer: undefined })}>{t.resumeNo}</button>
      </div>
    </div>
  );
}

/** Save a file the reader can keep. */
function saveFile(name: string, type: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** The reader keeps their own copy (Markdown, JSON), and, where the server keeps their comments, a private link to continue elsewhere. */
function KeepMine({ request, unplaced }: { request: Request; unplaced: Set<string> }) {
  const t = useT();
  const responses = useViewer((s) => s.responses);
  const device = useViewer((s) => s.device);
  /** 'copied', or the link itself when the clipboard refused (shown to copy by hand). */
  const [copied, setCopied] = useState<string | null>(null);
  if (!responses || (!responses.extras.length && !Object.keys(responses.answers).length)) return null;
  const stem = `${request.title.replace(/[^\w-]+/g, '-').slice(0, 40)}-my-comments`;
  return (
    <section className="keep" aria-label={t.keepTitle}>
      <p>
        {t.downloadMine}:{' '}
        <button className="link-btn" onClick={() => saveFile(`${stem}.md`, 'text/markdown', readerMarkdown(request, responses, { unplaced: [...unplaced] }))}>
          {t.asMarkdown}
        </button>{' '}
        ·{' '}
        <button className="link-btn" onClick={() => saveFile(`${stem}.json`, 'application/json', JSON.stringify(responses, null, 2))}>
          {t.asJson}
        </button>
      </p>
      {device && (
        <p>
          {t.resumeTitle}:{' '}
          <button
            className="link-btn"
            title={t.resumeWarning}
            onClick={async () => {
              const link = resumeLink(location.href, device);
              const ok = await (navigator.clipboard?.writeText(link).then(() => true, () => false) ?? Promise.resolve(false));
              setCopied(ok ? 'copied' : link);
            }}
          >
            {copied === 'copied' ? t.resumeCopied : t.copyResumeLink}
          </button>
          <span className="hint"> {t.resumeWarning}</span>
        </p>
      )}
      {device && copied && copied !== 'copied' && (
        <label className="field">
          {t.resumeCopyThis}
          <input readOnly value={copied} onFocus={(e) => e.currentTarget.select()} />
        </label>
      )}
    </section>
  );
}

/** The reader's own comments: this page's first, each one editable and removable. */
function Comments({ docs, focused, onFocused, skip }: { docs: Doc[]; focused: string | null; onFocused: (id: string | null) => void; skip: Set<string> }) {
  const all = useViewer((s) => s.responses?.extras ?? []);
  const extras = all.filter((x) => !skip.has(x.id)); // listed above, under "couldn't place"
  const pages = useViewer((s) => s.pages);
  const t = useT();
  if (!extras.length) return null;
  const here = (x: Extra) => !x.url || x.url === pages[x.doc]?.url;
  const sorted = [...extras].sort((a, b) => Number(here(b)) - Number(here(a)) || (a.at < b.at ? -1 : 1));
  const multi = docs.length > 1 || extras.some((x) => !here(x));
  return (
    <section className="comments" aria-label={t.yourCommentsLabel}>
      <h3>{t.yourComments(extras.length)}</h3>
      <ul>
        {sorted.map((x) => (
          <CommentRow key={x.id} x={x} elsewhere={multi && !here(x)} open={focused === x.id} onOpen={(on) => onFocused(on ? x.id : null)} />
        ))}
      </ul>
    </section>
  );
}

function CommentRow({ x, elsewhere, open, onOpen }: { x: Extra; elsewhere: boolean; open: boolean; onOpen: (on: boolean) => void }) {
  const { editExtra, removeExtra } = useViewer.getState();
  const t = useT();
  const kept = useRef(((): string | undefined => {
    const d = open ? drafts()?.get(`edit:${x.id}`) : undefined;
    return d?.kind === 'edit' ? d.comment : undefined;
  })());
  const [text, setText] = useState(kept.current ?? x.comment);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open) {
      // The first time, a restored draft stays; after that, opening starts from the saved text.
      if (kept.current === undefined) setText(x.comment);
      kept.current = undefined;
      ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [open]);
  // Keep an edit in progress, as it is typed; closing (saved or cancelled) clears it.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && text !== x.comment && text.trim()) drafts()?.set(`edit:${x.id}`, { kind: 'edit', id: x.id, comment: text });
    else if (wasOpen.current || open) drafts()?.set(`edit:${x.id}`, null);
    wasOpen.current = open;
  }, [open, text]);
  const quote = x.target.quote?.exact ?? '';
  return (
    <li ref={ref} className={`comment${open ? ' open' : ''}`}>
      <p className="quote">“{quote.slice(0, 140)}{quote.length > 140 ? '…' : ''}”</p>
      {elsewhere && <p className="hint page">{t.onPage(x.url?.replace(/^https?:\/\//, '') ?? '')}</p>}
      {open ? (
        <>
          <label className="field">
            {t.yourComment}
            <textarea autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          {text !== x.comment && text.trim() && <p className="hint draft">{t.notSavedYet}.</p>}
          <div className="row">
            <button
              className="primary"
              disabled={!text.trim()}
              onClick={() => {
                editExtra(x.id, text.trim());
                onOpen(false);
              }}
            >
              {t.save}
            </button>
            <button onClick={() => onOpen(false)}>{t.cancel}</button>
            <button className="link-btn danger" onClick={() => removeExtra(x.id)}>
              {t.delete}
            </button>
          </div>
        </>
      ) : (
        <p className="text">
          {x.comment}{' '}
          <button className="link-btn" onClick={() => onOpen(true)}>
            {t.edit}
          </button>
        </p>
      )}
    </li>
  );
}

// ---------------------------------------------------------------------------
// Review groups (`?g=`): everyone's comments as threads, with replies and resolve.

/** This reader's key as a group read names it: the server-asserted identity behind a gateway, else the reader key. */
function useSelfKey(): string {
  const user = useViewer((s) => s.serverUser);
  const key = useViewer((s) => s.reader.key);
  return user?.toLowerCase() ?? key;
}

/** The group's threads: the members' comments as last read, and this reader's own: local state (fresher)
 *  merged with what the server holds under their key (comments made on their other devices). */
function useThreads(): Thread[] {
  const group = useViewer((s) => s.group);
  const responses = useViewer((s) => s.responses);
  const me = useSelfKey();
  return useMemo(() => {
    if (!group || !responses) return [];
    const others = group.logs.filter((l) => l.role || l.reader !== me);
    const server = group.logs.find((l) => !l.role && l.reader === me)?.responses;
    const own = server ? mergeResponses(responses, server) : responses;
    return groupThreads([...others, { reader: me, person: own.reader, responses: own }]);
  }, [group, responses, me]);
}

function Discussion({ focused, onFocused }: { focused: string | null; onFocused: (id: string | null) => void }) {
  const t = useT();
  const threads = useThreads();
  if (!threads.length) return null;
  return (
    <section className="comments discussion" aria-label={t.discussionLabel}>
      <h3>{t.discussion(threads.length)}</h3>
      <p className="hint">{t.groupHint}</p>
      <ul>
        {threads.map((th) => (
          <ThreadRow key={th.root.extra.id} thread={th} focused={focused === th.root.extra.id || th.replies.some((r) => r.extra.id === focused)} onFocused={onFocused} />
        ))}
      </ul>
    </section>
  );
}

function ThreadRow({ thread, focused, onFocused }: { thread: Thread; focused: boolean; onFocused: (id: string | null) => void }) {
  const t = useT();
  const me = useSelfKey();
  const { addExtra, resolve } = useViewer.getState();
  const [replying, setReplying] = useState(false);
  const [text, setText] = useState('');
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [focused]);
  const { root, replies, resolution } = thread;
  const resolved = !!resolution?.resolved;
  const mine = root.reader === me;
  const quote = root.extra.target.quote?.exact ?? '';
  const who = (r: NonNullable<Thread['resolution']>) =>
    r.byOwner ? t.theOwner : r.by === me ? t.you : ((thread.root.reader === r.by ? thread.root.person?.name : undefined) ?? r.by);
  const send = () => {
    const x = root.extra;
    addExtra({ doc: x.doc, target: x.target, comment: text.trim(), parent: x.id, ...(x.url ? { url: x.url } : {}) });
    setText('');
    setReplying(false);
  };
  return (
    <li ref={ref} className={`comment thread${resolved ? ' resolved' : ''}${focused ? ' open' : ''}`}>
      <p className="quote">“{quote.slice(0, 140)}{quote.length > 140 ? '…' : ''}”</p>
      <ThreadText c={root} me={me} />
      {replies.length > 0 && (
        <ul className="replies" aria-label={t.replies(replies.length)}>
          {replies.map((r) => (
            <li key={r.extra.id}>
              <ThreadText c={r} me={me} />
            </li>
          ))}
        </ul>
      )}
      {resolution?.resolved && <p className="hint">{t.resolvedBy(who(resolution))}</p>}
      {replying ? (
        <>
          <label className="field">
            {t.yourReply}
            <textarea autoFocus rows={2} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <div className="row">
            <button className="primary" disabled={!text.trim()} onClick={send}>
              {t.sendReply}
            </button>
            <button onClick={() => setReplying(false)}>{t.cancel}</button>
          </div>
        </>
      ) : (
        <div className="row">
          <button className="link-btn" onClick={() => (setReplying(true), onFocused(root.extra.id))}>
            {t.reply}
          </button>
          {mine && (
            <button className="link-btn" onClick={() => resolve(root.extra.id, !resolved)}>
              {resolved ? t.reopen : t.resolve}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

/** One comment in a thread: its author and text; the reader's own can be edited or deleted in place. */
function ThreadText({ c, me }: { c: ThreadComment; me: string }) {
  const t = useT();
  const { editExtra, removeExtra } = useViewer.getState();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(c.extra.comment);
  const mine = c.reader === me;
  // Editable here only if this device holds it (a comment made on another device is shown, not edited).
  const editable = useViewer((s) => !!s.responses?.extras.some((x) => x.id === c.extra.id));
  const author = mine ? t.you : (c.person?.name ?? c.reader);
  if (editing)
    return (
      <>
        <label className="field">
          {t.yourComment}
          <textarea autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="row">
          <button
            className="primary"
            disabled={!text.trim()}
            onClick={() => {
              editExtra(c.extra.id, text.trim());
              setEditing(false);
            }}
          >
            {t.save}
          </button>
          <button onClick={() => (setText(c.extra.comment), setEditing(false))}>{t.cancel}</button>
          <button className="link-btn danger" onClick={() => removeExtra(c.extra.id)}>
            {t.delete}
          </button>
        </div>
      </>
    );
  return (
    <p className="text">
      <strong>{author}</strong>: {c.extra.comment}{' '}
      {editable && (
        <button className="link-btn" onClick={() => (setText(c.extra.comment), setEditing(true))}>
          {t.edit}
        </button>
      )}
    </p>
  );
}
