/**
 * Buttondown.
 *
 * Creates or updates a draft and nothing else. Draft creation is distinct from
 * scheduling or sending: if the draft is wrong, nothing has reached a reader
 * (AGENTS.md, the slice).
 */

import { credentials } from '../config.ts';

const API = 'https://api.buttondown.com/v1';

export interface DraftResult {
  id: string;
  /** The public archive URL, once Buttondown has one. */
  url?: string;
  /** The editor, where the draft is reviewed and scheduled. */
  edit_url: string;
  subject: string;
}

function requireKey(): string {
  const key = credentials.buttondownKey;
  if (!key) throw new Error('BUTTONDOWN_API_KEY is not configured');
  return key;
}

/** An answer from Buttondown that is not a success, with its status to read. */
export class ButtondownError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function call(path: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Token ${requireKey()}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(30_000),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new ButtondownError(`Buttondown ${path} failed: ${res.status} ${res.statusText} ${text.slice(0, 400)}`, res.status);
  }
  return text ? JSON.parse(text) : {};
}

/**
 * Tells Buttondown the body is Markdown for its plaintext editor. Without
 * it the draft opened in the rich-text editor with every newline collapsed
 * (WT350, 2026-09-20). Buttondown documents the marker for exactly this:
 * https://docs.buttondown.com/api-emails-create
 */
export const EDITOR_MODE_MARKER = '<!-- buttondown-editor-mode: plaintext -->';

/** Where Jamie opens the draft to review and schedule it — not its public archive URL. */
export function editUrl(id: string): string {
  return `https://buttondown.com/emails/${id}`;
}

function markdownBody(body: string): string {
  return body.startsWith(EDITOR_MODE_MARKER) ? body : `${EDITOR_MODE_MARKER}\n${body}`;
}

/**
 * Create the issue's draft. `status: 'draft'` is what keeps this safe — the
 * email exists in Buttondown for review and is not scheduled or sent.
 */
export async function createDraft(subject: string, body: string): Promise<DraftResult> {
  const created = (await call('/emails', {
    method: 'POST',
    body: JSON.stringify({ subject, body: markdownBody(body), status: 'draft' }),
  })) as { id: string; absolute_url?: string };

  return { id: created.id, url: usableArchiveUrl(created.absolute_url), edit_url: editUrl(created.id), subject };
}

/**
 * The newest draft Buttondown holds for an issue, found by the "WT358" its
 * subject opens with. Asked when a create was tried and no draft is on
 * record: the answer to a POST can be lost after the draft was made, and
 * the retry has to find that one, not make a second. `subject` on the
 * endpoint is a contains filter, so the number is matched whole here.
 */
export async function findDraft(issueNumber: number): Promise<string | undefined> {
  const name = `WT${issueNumber}`;
  const page = (await call(`/emails?status=draft&subject=${encodeURIComponent(name)}&ordering=-creation_date`, { method: 'GET' })) as {
    results?: { id?: string; subject?: string; status?: string }[];
  };
  return (page.results ?? []).find((e) =>
    e.status === 'draft' && (e.subject === name || e.subject?.startsWith(`${name} — `)))?.id;
}

/**
 * A draft created before it had a subject gets Buttondown's placeholder slug
 * — `…/archive/untitled/` — and WT350's website front matter recorded that
 * as the issue's email URL (2026-09-20). A placeholder is not a URL worth
 * keeping: the website leg falls back to the numbered archive URL it already
 * knows, and the next re-send records the real one.
 */
/** An email as Buttondown holds it — read back to verify the leg. */
export async function getEmail(id: string): Promise<{ subject: string; status: string; body: string; publish_date?: string }> {
  const e = (await call(`/emails/${encodeURIComponent(id)}`, { method: 'GET' })) as {
    subject?: string; status?: string; body?: string; publish_date?: string | null;
  };
  return {
    subject: e.subject ?? '',
    status: e.status ?? '',
    body: (e.body ?? '').replace(EDITOR_MODE_MARKER, '').trim(),
    publish_date: e.publish_date ?? undefined,
  };
}

/**
 * Delivery for one sent email, as Buttondown counts it. Only the issue-level
 * counts are read: opens and clicks exist on the same endpoint and are
 * deliberately not (the tracking policy is per-issue, never per-reader, and
 * verification is about whether it went, not who read it). Complaints —
 * readers who pressed "Report spam", as the mailbox providers' feedback
 * loops tell Buttondown — and unsubscriptions are the deliverability
 * signals (2026-10-01). Absent when Buttondown does not report them, never 0.
 */
export async function getDelivery(id: string): Promise<{
  recipients: number; deliveries: number; temporary_failures: number; permanent_failures: number;
  complaints?: number; unsubscriptions?: number;
}> {
  const a = (await call(`/emails/${encodeURIComponent(id)}/analytics`, { method: 'GET' })) as Record<string, number>;
  const count = (k: string) => (typeof a[k] === 'number' ? { [k]: a[k] } : {});
  return {
    recipients: a.recipients ?? 0,
    deliveries: a.deliveries ?? 0,
    temporary_failures: a.temporary_failures ?? 0,
    permanent_failures: a.permanent_failures ?? 0,
    ...count('complaints'),
    ...count('unsubscriptions'),
  };
}

export function usableArchiveUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return /\/archive\/untitled(?:-\d+)?\/?$/i.test(url) ? undefined : url;
}

/** Replace the body of an existing draft, for a re-send after edits. */
export async function updateDraft(id: string, subject: string, body: string): Promise<DraftResult> {
  const updated = (await call(`/emails/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ subject, body: markdownBody(body) }),
  })) as { id: string; absolute_url?: string };

  return { id: updated.id ?? id, url: usableArchiveUrl(updated.absolute_url), edit_url: editUrl(updated.id ?? id), subject };
}

/** Presence check used by the health route; never returns the key. */
export function isConfigured(): boolean {
  return Boolean(credentials.buttondownKey);
}
