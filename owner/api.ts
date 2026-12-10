/**
 * The owner app's API, as the page reads it (see `annoquest_server.owner`). Responses are
 * parsed with these schemas, so a server that changed shape fails loudly here.
 */
import { z } from 'zod';
import { parseBatches } from '../src/events';
import { Request } from '../src/spec';

export const RequestSummary = z.object({
  id: z.string(),
  title: z.string().nullish(),
  kind: z.enum(['content', 'guided']),
  content: z.string().nullish(),
  items: z.number(),
  revisions: z.number(),
  registeredAt: z.string().nullish(),
  readers: z.number(),
  devices: z.number(),
  events: z.number(),
  lastAt: z.string().nullish(),
});
export type RequestSummary = z.infer<typeof RequestSummary>;

/** Where the API is: `<meta name="annoquest-api">`, else `/api` (the app served alone). */
export const apiBase = (doc: Document = document) => (doc.querySelector<HTMLMetaElement>('meta[name="annoquest-api"]')?.content?.trim() || '/api').replace(/\/$/, '');

async function call(path: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(`${apiBase()}${path}`, { credentials: 'same-origin', ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { detail?: string }).detail ?? `${res.status} ${res.statusText}`);
  return body;
}

/** A request's publishing (`submit.Publishing.overview`): the stop switch, each reader's copy, what is flagged. */
export const PublishOverview = z.object({
  bound: z.boolean(),
  configured: z.boolean().optional(),
  target: z.string().nullish(),
  kind: z.string().nullish(),
  where: z.string().nullish(),
  stopped: z.boolean().optional(),
  public: z.boolean().optional(),
  /** The Discussion's own notes that are flagged, gone or failed, by key (`note:A1`): why. */
  notes: z.record(z.string(), z.string()).optional(),
  readers: z
    .array(
      z.object({
        reader: z.string(),
        name: z.string().nullish(),
        n: z.number().nullish(),
        at: z.string().nullish(),
        /** What the reader submitted, by item: shown so an approval is informed. */
        answers: z.record(z.string(), z.object({ value: z.unknown().optional(), comment: z.string().optional() }).passthrough()).default({}),
        state: z.string(),
        why: z.string().nullish(),
        problems: z.record(z.string(), z.string()).default({}),
        approved: z.boolean(),
        flagged: z.record(z.string(), z.string()).default({}),
      }),
    )
    .optional(),
  reset: z.string().optional(),
});
export type PublishOverview = z.infer<typeof PublishOverview>;

export type PublishAction = { action: 'approve'; reader: string; n?: number } | { action: 'stop' } | { action: 'resume' } | { action: 'reset'; key: string; reader?: string };

export const api = {
  config: async () => z.object({ viewer: z.string().nullish() }).parse(await call('/config')),
  requests: async () => z.object({ requests: z.array(RequestSummary) }).parse(await call('/requests')).requests,
  request: async (id: string) => Request.parse(await call(`/requests/${encodeURIComponent(id)}`)),
  events: async (id: string) => parseBatches(z.object({ batches: z.array(z.unknown()) }).parse(await call(`/requests/${encodeURIComponent(id)}/events`)).batches),
  link: async (url: string, reader?: string, group?: string) =>
    z.object({ link: z.string() }).parse(await call('/links', { method: 'POST', body: JSON.stringify({ url, reader: reader || undefined, group: group || undefined }) })).link,
  /** Mark a reader's comment resolved (or open again): the review group's readers see it. */
  resolve: async (id: string, extra: string, resolved: boolean) => call(`/requests/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: JSON.stringify({ extra, resolved }) }),
  /** Where Submit copies this request's answers, and how each reader's copy is going. */
  publish: async (id: string) => PublishOverview.parse(await call(`/requests/${encodeURIComponent(id)}/publish`)),
  /** Approve a reader, stop or resume publishing, or clear a flag; answers the new overview. */
  publishAction: async (id: string, body: PublishAction) => PublishOverview.parse(await call(`/requests/${encodeURIComponent(id)}/publish`, { method: 'POST', body: JSON.stringify(body) })),
};
