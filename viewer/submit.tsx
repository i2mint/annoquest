/**
 * Submit: when the sender bound the request to a publish target (ADR 0001; a GitHub Discussion),
 * the reader's answers are copied there on Submit, never as they type. This panel is the Submit
 * control and the state line: submitted, being copied, copied (or which answers were not, and why),
 * waiting for the sender's approval, paused, or failed; and "N changes not submitted" once the
 * reader edits after a submit.
 *
 * `changesSince` and `stateLine` are pure, so the rules are tested without a browser.
 */
import { useEffect, useState } from 'react';
import type { Answer } from '../src/spec';
import type { Messages } from './i18n';
import type { HttpSink, PublishState } from './persist';
import { useT, useViewer } from './state';

type Sent = Record<string, Pick<Answer, 'value' | 'comment'>>;

const norm = (a: Pick<Answer, 'value' | 'comment'> | undefined) => JSON.stringify([a?.value ?? null, (a?.comment ?? '').trim()]);
const empty = (a: Pick<Answer, 'value' | 'comment'> | undefined) => norm(a) === norm(undefined);

/** How many items' answers differ from what was last submitted (an answer given, changed or withdrawn).
 * With `itemIds`, only those items count: the server drops answers to items no longer in the request. */
export function changesSince(current: Record<string, Answer> | undefined, sent: Sent | undefined, itemIds?: Iterable<string>): number {
  const only = itemIds ? new Set(itemIds) : null;
  const ids = new Set([...Object.keys(current ?? {}), ...Object.keys(sent ?? {})].filter((id) => !only || only.has(id)));
  let n = 0;
  for (const id of ids) {
    const a = current?.[id];
    const b = sent?.[id];
    if (empty(a) && empty(b)) continue;
    if (norm(a) !== norm(b)) n++;
  }
  return n;
}

/** The name as the server keeps it (`plain_name` in annoquest_server/publish.py): visible characters on
 * one line, spaces collapsed, at most 60 characters, and never an email address ("A reader"). */
export function plainName(name: string | undefined): string {
  const n = (name ?? '').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/gu, (c) => (c === '\u200d' ? c : '')).replace(/\s+/g, ' ').trim();
  return !n || /\S+@\S+\.\S+/.test(n) ? 'A reader' : [...n].slice(0, 60).join('');
}

/** Whether the name the reader gives now would be kept differently from the one last submitted. */
export function nameChanged(current: string | undefined, sent: string | undefined): boolean {
  return !!(current ?? '').trim() && plainName(current) !== (sent ?? '');
}

/** Whether the last copy left something a new try could redo (failed, or done with problems other than
 * replies someone changed on GitHub): Submit then asks for it again. */
export const unfinished = (p: PublishState) => p.state === 'failed' || (p.state === 'done' && Object.values(p.problems ?? {}).some((why) => why !== 'moderated'));

/** The state line, in the reader's language; `details` lists the answers not copied, with why. */
export function stateLine(p: PublishState, t: Messages): { text: string; tone: 'ok' | 'warn' | 'error' | 'info'; details: string[] } {
  const problems = Object.entries(p.problems ?? {});
  switch (p.state) {
    case 'none':
      return { text: t.pubNone, tone: 'info', details: [] };
    case 'waiting-approval':
      return { text: t.pubWaiting, tone: 'info', details: [] };
    case 'paused':
      return { text: t.pubPaused, tone: 'warn', details: [] };
    case 'queued':
    case 'publishing':
      return { text: t.pubQueued, tone: 'info', details: [] };
    case 'retrying':
      return { text: t.pubRetrying, tone: 'warn', details: [] };
    case 'done':
      return problems.length
        ? { text: t.pubDoneExcept(problems.length), tone: 'warn', details: problems.map(([id, why]) => `${id}: ${t.pubWhy(why)}`) }
        : { text: t.pubDone, tone: 'ok', details: [] };
    case 'failed':
      return { text: t.pubFailed(t.pubWhy(p.why ?? '')), tone: 'error', details: [] };
  }
}

/** States that change by themselves: the panel asks the server again while one holds. */
const MOVING = new Set<PublishState['state']>(['queued', 'publishing', 'retrying', 'waiting-approval', 'paused']);

/** The Submit control and the state line, shown when the request is bound (`publish` in the viewer's state). */
export function SubmitPanel({ sink, itemIds }: { sink: HttpSink | null; itemIds?: string[] }) {
  const t = useT();
  const publish = useViewer((s) => s.publish);
  const responses = useViewer((s) => s.responses);
  const { setPublish } = useViewer.getState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // While the copy is moving, ask again: soon at first, then less often.
  useEffect(() => {
    if (!sink || !publish || !MOVING.has(publish.state)) return;
    let wait = 3000;
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const tick = async () => {
      const got = await sink.publishState();
      if (!live) return;
      if (got) setPublish(got);
      if (!got || MOVING.has(got.state)) timer = setTimeout(tick, (wait = Math.min(30000, wait * 2)));
    };
    timer = setTimeout(tick, wait);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [sink, publish?.state]);

  if (!sink || !publish) return null;
  const renamed = !!publish.submitted && !publish.nameFixed && nameChanged(responses?.reader.name, publish.submitted.name);
  const changes = publish.submitted ? changesSince(responses?.answers, publish.submitted.answers, itemIds) + (renamed ? 1 : 0) : null;
  // Nothing new to send, and nothing to redo: the button rests (after a failure it asks for the copy again).
  const nothingNew = publish.submitted !== undefined && changes === 0 && !unfinished(publish);
  const line = stateLine(publish, t);
  const submit = async () => {
    setBusy(true);
    setError(null);
    const got = await sink.submit(responses?.answers ?? {}, responses?.reader.name || undefined);
    setBusy(false);
    if (got.ok) setPublish(got.state);
    else setError(got.message);
  };
  return (
    <div className="submit-panel" aria-live="polite">
      <div className="row">
        <button className="primary" onClick={submit} disabled={busy || nothingNew}>
          {busy ? t.submitting : publish.submitted ? t.submitAgain : t.submit}
        </button>
        {changes ? <span className="hint">{t.changesNotSubmitted(changes)}</span> : null}
      </div>
      <p className={`pub-state ${line.tone}`}>{line.text}</p>
      {line.details.length > 0 && (
        <ul className="pub-problems">
          {line.details.map((d) => (
            <li key={d}>{d}</li>
          ))}
        </ul>
      )}
      {error && <p className="pub-state error">{error}</p>}
    </div>
  );
}
