/**
 * The WT Builder service.
 *
 * A thin Node service: it holds the credentials, talks to Pinboard,
 * Micro.blog, and Buttondown, and owns the database. The client never sees a
 * secret and never calls a third party directly.
 *
 * Reached over Tailscale. Binding is loopback by default because the tailnet
 * terminates identity in front of this process; there is no auth layer here and
 * exposing it on a public interface would publish an unauthenticated editor.
 */

import { dateTaken, issueSaturday, nextIssueDate, todayCentral } from '../shared/dates.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ArchiveReference, Channel, Destination, IssueDoc, Item, SendState, Share, ShareDestination, Verification } from '../shared/types.ts';
import { DESTINATION_NAME, DESTINATIONS, startingText } from '../shared/shares.ts';
import { waitingSummary } from '../shared/dependencies.ts';
import { render } from '../shared/render/index.ts';
import { emailOf, isOut, lastSent, recordedAudioUrl, refusedNotDraft } from '../shared/sends.ts';
import { renderEmail } from '../shared/render/email.ts';
import { config, describeConfig } from './config.ts';
import { deliverArchiveTrigger } from './archive-trigger.ts';
import * as edge from './edge.ts';
import * as store from './db.ts';
import * as issues from './issue.ts';
import { holds } from './reconcile.ts';
import * as buttondown from './integrations/buttondown.ts';
import * as pinboard from './integrations/pinboard.ts';
import * as microblog from './integrations/microblog.ts';
import { applyRehost, rehostIssueImages, storeUpload } from './integrations/images.ts';
import * as geocode from './integrations/geocode.ts';
import * as editorial from './editorial.ts';
import { linkedBefore } from './linked-before.ts';
import { acceptLinks, applyLinkCheck, checkLinks } from './link-check.ts';
import { arrivalDeps, checking, noteArrival } from './arrival-check.ts';
import { acceptDomains, applyDomainCheck, checkDomains, domainCheckChanged, keepFinding } from './domain-check.ts';
import { deliverabilityFindings, deliverabilitySummary, emailDomains } from '../shared/deliverability.ts';
import { findingsSummary, issueLinks, linkFindings, unresolved, worthSuggesting } from '../shared/link-findings.ts';
import { linkUrl } from '../shared/links.ts';
import { asSpot, editAt, findProof, findUndo, type ProofEdit } from '../shared/proof.ts';
import * as githubRepo from './integrations/github.ts';
import { announce, issuePublished } from './integrations/publishing.ts';
import * as audio from './integrations/audio.ts';
import { audioScript } from '../shared/render/audio.ts';
import { joinScriptReview, lintScript } from '../shared/render/script-lint.ts';
import { heldOut, outOfWindow, windowOf } from '../shared/render/plan.ts';
import { emailSubject, issueEntry, siteInputs, subjectFor } from './publish.ts';
import { type EarlierDelivery, verifierFor } from './verify.ts';
import { issueTiming, type IssueTiming } from '../shared/timing.ts';
import { acrossIssues, contentStats } from './issue-stats.ts';
import { handleMcp, type McpDeps } from './mcp.ts';
import { log } from './log.ts';
import { ANSWERED, decodePath, HttpError, type Route } from './http.ts';
import { podcastRoutes, failInterruptedEpisodeSends, resumeEpisodeRechecks } from './podcast/routes.ts';
import { took, type EventActor, type EventInput } from '../shared/events.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const DIST = config.distDir;

export { HttpError };

/**
 * A leg turned down on what the destination said, after its state was set
 * back as it was: the one error a leg's catch passes through without
 * recording a failure. Any other error — a 409 included — is a failed send.
 */
class Refusal extends HttpError {}

/**
 * The build a reload would load: `build-id.txt`, which vite writes beside
 * the client it names. Read per answer, not at boot, because it is the
 * client on disk that counts. None under the dev server, or before a build.
 */
function servedBuild(): string | undefined {
  try {
    return readFileSync(join(DIST, 'build-id.txt'), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  const build = servedBuild();
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    // A tab left open across a deploy compares this with its own build and
    // offers a reload (review 2026-09-27 §2.4).
    ...(build ? { 'X-WT-Builder-Build': build } : {}),
  });
  res.end(body);
}

/**
 * Raw request bytes, for a photo upload. Kept separate from readBody so an
 * image never has to survive a base64 round trip through the JSON parser —
 * which inflates it by a third and pushes real photos past the size limit.
 */
async function readRaw(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 40_000_000) throw new HttpError(413, 'image too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 8_000_000) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

/**
 * A share of this issue that has not gone yet. A shared one is the record of
 * what went out, so it is never edited, re-posted, or deleted.
 */
function requireDraftShare(id: string, sid: string, doing: string): Share {
  const share = store.getShare(Number(sid));
  if (!share || share.issue_id !== id) throw new HttpError(404, `no share ${sid} on ${id}`);
  if (share.state === 'shared') throw new HttpError(409, `this ${DESTINATION_NAME[share.destination]} share has gone out — it is not ${doing} again`);
  return share;
}

/** Blog posts on their way to micro.blog, so a double click makes one post. */
const sharesPosting = new Set<number>();

/** Load an issue or fail with a 404 the client can act on. */
/**
 * Tell the publishing bus a leg went out (integrations/publishing.ts). After
 * the send is on the record and never gating it: a failure is logged and
 * recorded on the issue, and the leg stays sent.
 */
async function announceIssueLeg(id: string, leg: Destination, state: SendState): Promise<void> {
  const doc = store.getIssue(id)?.doc;
  if (!doc) return;
  await announce(issuePublished(doc, leg, state), (message) => {
    store.record(id, { kind: 'send', actor: 'wt-builder', summary: `Published event failed — ${leg}: ${message}`, data: { dest: leg, outcome: 'announce-failed' } });
  });
}

function requireIssue(id: string): IssueDoc {
  const row = store.getIssue(id);
  if (!row) throw new HttpError(404, `no issue ${id}`);
  return row.doc;
}

/**
 * Save, and start the link and blocklist checks for anything the save
 * brought in (src/server/arrival-check.ts): a swept link, a link typed into
 * commentary. They run in the background; `checking` tells the client to
 * look again shortly for what they found.
 */
function saved(doc: IssueDoc, events: EventInput[] = []) {
  const row = store.saveIssue(doc, events);
  noteArrival(row.doc);
  return { issue: row.doc, readiness: issues.readiness(row.doc), checking: checking(row.doc.issue.id) };
}

/**
 * Re-read the issue and apply a synchronous change to that, then save.
 *
 * The rule for every handler that awaits the network: do the slow work
 * against the copy you read, then apply its *result* to a fresh read. A
 * handler that reads, awaits for seconds, and saves the copy it read writes
 * over whatever Jamie saved in between - a re-scan on page open did exactly
 * that to two Currently lines (2026-09-20). Node runs this function without
 * yielding, so nothing can land between the read and the save.
 */
function savedFresh(
  id: string,
  change: (doc: IssueDoc) => IssueDoc | void,
  events: EventInput[] | ((doc: IssueDoc) => EventInput[]) = [],
) {
  const fresh = requireIssue(id);
  const next = change(fresh) ?? fresh;
  return saved(next, typeof events === 'function' ? events(next) : events);
}

// The checks on arrival read and save through the store, synchronously:
// the fresh read and the save happen with nothing in between (savedFresh's
// rule), and an issue put to bed meanwhile is left as it is.
arrivalDeps({
  read: (id) => store.getIssue(id)?.doc,
  apply: (id, change) => {
    const fresh = store.getIssue(id)?.doc;
    if (!fresh || fresh.issue.put_to_bed_at) return undefined;
    return store.saveIssue(change(fresh)).doc;
  },
  log: (id, text, data) => store.record(id, { kind: 'links', actor: 'wt-builder', summary: text, data }),
});

/**
 * The legs running in this process, `${id}:${dest}` — the real in-flight
 * guard. Sends run in-process, so this knows exactly what is running: a
 * podcast synthesis past ten minutes is still in flight, and a `sending`
 * left by a restart is not (review 2026-09-27 §2.1).
 */
const legsInFlight = new Set<string>();

/**
 * Where an in-flight podcast render is, by issue: the step, its count, and
 * when each began. In memory only, like `legsInFlight`: it is a view of a
 * request still running, so a restart that ends the request ends it too,
 * and nothing is written to the issue for it (a save per piece would fill
 * the revisions with progress).
 */
const legProgress = new Map<string, audio.AudioProgress & { started_at: string; step_at: string }>();

/**
 * Refuse a leg that is already in flight — the client disables its buttons,
 * but two tabs are a documented workflow, and a second POST re-runs paid TTS
 * and re-uploads, or creates a second Buttondown draft. The persisted
 * `sending` still counts for ten minutes, for another process on the same
 * database (`npm run dev` beside the service); older than that it is a
 * stranded crash, and passes so the leg can be retried.
 */
function guardInFlight(doc: IssueDoc, destination: Destination): void {
  if (legsInFlight.has(`${doc.issue.id}:${destination}`)) {
    throw new HttpError(409, `${destination} send already in flight`);
  }
  const current = doc.sends?.[destination];
  if (isOut(current)) {
    throw new HttpError(409, `${destination} send already in flight since ${current!.at}`);
  }
}

/**
 * Take a leg that has passed its guards: in flight in this process, and
 * `sending` on the issue — both synchronously, straight after the guard and
 * before any await, so a second click finds it taken. The in-flight guard
 * once ran seconds before `sending` was recorded, across the rehost, and two
 * clicks made two Buttondown drafts (review 2026-09-27 §2.1). Returns the
 * release, for a `finally`; the leg records its own outcome.
 *
 * `sending` is written before the key is taken: if the write throws (a busy
 * database), nothing holds the key, and the leg is not "in flight" until a
 * restart. Both are synchronous, so no request can come between them.
 */
function claimLeg(id: string, destination: Destination, state: Partial<SendState> = {}): () => void {
  const key = `${id}:${destination}`;
  store.recordSend(id, destination, { ...state, status: 'sending', at: new Date().toISOString() });
  legsInFlight.add(key);
  return () => legsInFlight.delete(key);
}

/**
 * Sends run in-process, so a `sending` found at boot is nobody's: the
 * restart cut it off. Each becomes `failed`, keeping its last good send
 * (recordSend carries it) and whatever it was working on, so the card says
 * what happened and a retry is not refused for ten minutes. Runs as the
 * server starts listening — only a process that won the port owns the
 * sends — and before it handles a request.
 */
export function failInterruptedSends(): void {
  for (const row of store.listIssues()) {
    for (const [dest, state] of Object.entries(row.doc.sends ?? {})) {
      if (state?.status !== 'sending') continue;
      store.recordSend(row.id, dest as Destination, {
        status: 'failed',
        at: new Date().toISOString(),
        error: 'interrupted by a restart',
        ...(state.external_id ? { external_id: state.external_id } : {}),
      });
      store.record(row.id, { kind: 'send', actor: 'wt-builder', summary: `Send failed — ${dest}: interrupted by a restart`, data: { dest, outcome: 'interrupted' } });
    }
  }
}

/** How long a write waits before its one retry; the tests set it to 0. */
const WRITE_RETRY_MS = Number(process.env.WT_BUILDER_WRITE_RETRY_MS ?? 2000);

/**
 * Push one item's working values to its source and record the outcome: the
 * sync event, the item's sync state, and — on success — the moved merge
 * base. Shared by the explicit write-back route and edits that imply one
 * (a section move changes the bookmark's tags).
 */
async function writeItemToSource(
  id: string,
  doc: IssueDoc,
  itemId: string,
  actor: EventActor = 'wt-builder',
): Promise<{ patch: Partial<Item>; result: { sync_state: Item['sync_state']; error?: string }; event: EventInput }> {
  const item = doc.items[itemId];
  if (!item) throw new HttpError(404, `no item ${itemId}`);
  const started = Date.now();

  // Writing back a `gone` item would recreate the record its owner deleted
  // at the source. Deleting was an act there; restoring must be one too.
  const write = async () =>
    item.sync_state === 'gone'
      ? { sync_state: 'gone' as const, error: `deleted at ${item.source} — not recreating it` }
      // Forked is the newsletter's own copy: the source keeps its words.
      : item.sync_state === 'forked'
      ? { sync_state: 'forked' as const, error: `forked for the newsletter — ${item.source} is not changed` }
      : item.source === 'Micro.blog'
        ? await microblog.updatePost(item)
        : item.source === 'Pinboard'
          ? await pinboard.writeBack(item)
          : { sync_state: 'local' as const, error: `${item.source} has no write-back` };
  let result: Awaited<ReturnType<typeof write>> = await write();
  // A read that failed before the write wrote nothing, so one more try is
  // safe. On WT356 a dropped connection failed a Pinboard write in 19 ms and
  // it stayed failed through all three sends (editing review, 2026-12-06).
  // A write that failed after it was sent is not retried: it may have
  // landed, and the compare-and-set would then call it a conflict.
  if ((result as { unread?: true }).unread) {
    log.warn(`[write] ${item.source} read failed for ${itemId} in ${id}, trying once more: ${result.error}`);
    await new Promise((r) => setTimeout(r, WRITE_RETRY_MS));
    result = await write();
  }
  if (result.sync_state === 'failed' || result.sync_state === 'conflict') {
    log.warn(`[write] ${item.source} ${result.sync_state} for ${itemId} in ${id}: ${result.error}`);
  }

  const event: EventInput = {
    kind: 'write', actor, anchor: itemId,
    summary: `Write to ${item.source} — ${result.sync_state}${result.error ? `: ${result.error}` : ''} — ${issues.itemName(item)}`,
    data: { source: item.source, from: item.sync_state ?? null, to: result.sync_state, ms: Date.now() - started },
  };
  // A successful write moves the merge base: the snapshot now records what
  // was written, so the next scan's reconcile starts from this write rather
  // than re-adopting it as a source-side change.
  const snapshot =
    result.sync_state === 'synced'
      ? {
          source_snapshot:
            item.source === 'Pinboard'
              ? { title: item.title ?? '', commentary: item.commentary ?? '', tags: item.tags ?? [] }
              : { title: item.title ?? '', body: item.body ?? '' },
        }
      : {};
  const patch: Partial<Item> = { sync_state: result.sync_state, sync_error: result.error, ...snapshot };
  const flags = (result as { flags?: Record<string, string> }).flags;
  if (flags) patch.source_flags = flags;
  return { patch, result, event };
}

/**
 * One write-back per item at a time. Two quick edits each wrote on their
 * own, and the older could land last: the source kept the older words while
 * the item said synced with the newer (review 2026-09-27, §4). `waiting`
 * counts this item's writes queued or running.
 */
const writeQueues = new Map<string, { tail: Promise<unknown>; waiting: number }>();

/** `result` is the item's sync state as saved once the write's outcome was applied. */
type WriteOutcome = { response: ReturnType<typeof saved>; result: { sync_state: Item['sync_state']; error?: string } };

/**
 * Write an item to its source and apply the outcome to a fresh read, after
 * any write to the same item already queued. Each write reads the item when
 * its turn comes, so it carries the newest words, not the ones its edit saw.
 */
function writeBack(id: string, itemId: string, why: WriteWhy = {}): Promise<WriteOutcome> {
  return inWriteQueue(id, itemId, (queue) => writeLatest(id, itemId, queue, why));
}

/** Anything that changes an item's source record takes its turn here, moving the bookmark included. */
function inWriteQueue<T>(id: string, itemId: string, work: (queue: { waiting: number }) => Promise<T>): Promise<T> {
  const key = `${id}\n${itemId}`;
  const queue = writeQueues.get(key) ?? { tail: Promise.resolve(), waiting: 0 };
  writeQueues.set(key, queue);
  queue.waiting++;
  const run = queue.tail.catch(() => {}).then(() => work(queue));
  queue.tail = run.catch(() => {}).finally(() => {
    queue.waiting--;
    if (!queue.waiting && writeQueues.get(key) === queue) writeQueues.delete(key);
  });
  return run;
}

/**
 * Why a write ran, for its `write` event: Jamie's Retry is his act (`actor:
 * 'jamie'`); a write that follows an edit, or a restart, is the service's —
 * the edit that implied it is already logged as his.
 */
type WriteWhy = { actor?: EventActor; after_restart?: boolean };

async function writeLatest(id: string, itemId: string, queue: { waiting: number }, why: WriteWhy): Promise<WriteOutcome> {
  for (let attempt = 1; ; attempt++) {
    // A write whose turn comes after the issue was put to bed writes
    // nothing: the issue is frozen, as the door would have answered. What
    // the item says was saved before bed (an edit, a hold-out, a section
    // move — or nothing new, for a Retry), so the refusal says that rather
    // than "nothing changed", and names the way on that fits the item as it
    // stands: a restart finishes only `syncing`, and the write ahead of this
    // one may have left it `failed` or `conflict` (cross-batch fixes
    // review, round 2).
    const doc = requireIssue(id);
    if (doc.issue.put_to_bed_at) {
      const item = doc.items[itemId];
      const source = item?.source ?? 'the source';
      const wayOn = item?.sync_state === 'syncing' ? 'a restart writes it'
        : item?.sync_state === 'conflict' ? 'Keep mine or Take theirs settles it'
        : 'Retry writes it';
      throw new HttpError(423, `WT${doc.issue.number} was put to bed before the write's turn came — `
        + `what the item says is saved here and not written to ${source}; once the issue is woken, ${wayOn}`);
    }
    const { patch, result, event } = await writeItemToSource(id, doc, itemId, why.actor);
    if (why.after_restart) {
      event.summary = `${event.summary} (after a restart)`;
      event.data = { ...event.data, after_restart: true };
    }
    let again = false;
    const response = savedFresh(id, (d) => {
      // Put to bed while the source was written: the write reached it, so
      // its outcome is still recorded — sync state and the snapshot of what
      // the source now holds. Bed freezes the words, not that record; left
      // at the old base, the next write after waking found a phantom
      // conflict (cross-batch fixes review, round 1). No word is changed,
      // and nothing is written again while it sleeps.
      const asleep = Boolean(d.issue.put_to_bed_at);
      const fresh = d.items[itemId];
      if (!fresh) return;
      // Forked while the write was out (a Retry is out with the item still
      // `failed`): the fork stands. A write that landed moved the source,
      // so the snapshot follows it; the state does not.
      const written = patch.source_snapshot;
      if (fresh.sync_state === 'forked') {
        return written ? issues.updateItem(d, itemId, { source_snapshot: written }) : d;
      }
      if (result.sync_state !== 'synced' || !written || holds(fresh, written)) {
        return issues.updateItem(d, itemId, patch);
      }
      // The words changed while they were being written. The source holds
      // what was written, so that is the base now; the newer words are not
      // synced until they are written too — by the write queued behind this
      // one, or by this one again.
      const next = issues.updateItem(d, itemId, { ...patch, sync_state: 'syncing', sync_error: undefined });
      if (queue.waiting > 1 || asleep) return next;
      if (attempt < 3) { again = true; return next; }
      next.items[itemId]!.sync_state = 'failed';
      next.items[itemId]!.sync_error = 'it kept changing while it was written — your edit is kept; Retry';
      return next;
    }, [event]);
    if (again) continue;
    // Answer with the state that was saved, not the source's raw reply: a
    // write that landed stale is `syncing` or `failed` on the item, and a
    // client told `synced` clears an error the card still shows (Batch 2
    // review round 1, follow-up 2).
    const applied = response.issue.items[itemId];
    return {
      response,
      result: applied ? { sync_state: applied.sync_state, error: applied.sync_error } : result,
    };
  }
}

/**
 * An item's source record as it stands now; null when the source says it
 * was deleted. A read that fails is a 502 and nothing has changed — it
 * never reads as a deletion.
 */
async function readSource(item: Item): Promise<import('./reconcile.ts').RemoteFields | null> {
  if (!item.source_url || (item.source !== 'Pinboard' && item.source !== 'Micro.blog')) {
    throw new HttpError(400, `${item.source} has no source record to read`);
  }
  try {
    return item.source === 'Pinboard'
      ? await pinboard.fetchBookmark(item.source_url)
      : await microblog.fetchPost(item.source_url);
  } catch (err) {
    throw new HttpError(502, `could not read ${item.source}: ${(err as Error).message} — nothing changed`);
  }
}

/**
 * Bracket a send leg with log entries; the leg's own behavior is untouched.
 * Starting is Jamie's act; how it ended is the service's, with how long it took.
 */
async function loggedSend(id: string, dest: string, run: () => Promise<unknown>): Promise<unknown> {
  store.record(id, { kind: 'send', summary: `Send started — ${dest}`, data: { dest, action: 'start' } });
  const started = Date.now();
  try {
    const out = await run();
    const ms = Date.now() - started;
    store.record(id, { kind: 'send', actor: 'wt-builder', summary: `Send finished in ${took(ms)} — ${dest}`, data: { dest, outcome: 'finished', ms } });
    return out;
  } catch (err) {
    const ms = Date.now() - started;
    store.record(id, { kind: 'send', actor: 'wt-builder', summary: `Send failed — ${dest}: ${(err as Error).message}`, data: { dest, outcome: 'failed', ms } });
    throw err;
  }
}

/**
 * An issue put to bed refuses every change. One guard at the door rather
 * than one per route, so a route added later cannot forget it. Reads pass,
 * and so do waking it and re-running verification, which only reads the
 * destinations back.
 */
function guardBed(method: string, pathname: string): void {
  if (method === 'GET') return;
  const m = /^\/api\/issues\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!m) return;
  const rest = m[2] ?? '';
  if (rest === '/bed' || rest.startsWith('/verify/')) return;
  // Shares sit outside the issue: sharing is what a sleeping issue is for.
  if (rest === '/shares' || rest.startsWith('/shares/')) return;
  const doc = store.getIssue(decodePath(m[1]!))?.doc;
  if (doc) awake(doc);
}

/**
 * The door's 423, for the doc in hand. A handler that awaited the network
 * passed the door before the issue was put to bed, so its fresh read asks
 * again before applying a result; `meanwhile` says what it was waiting on.
 */
function awake(doc: IssueDoc, meanwhile?: string): IssueDoc {
  if (!doc.issue.put_to_bed_at) return doc;
  throw new HttpError(423, meanwhile
    ? `WT${doc.issue.number} was put to bed while ${meanwhile} — nothing changed here; wake it to change anything`
    : `WT${doc.issue.number} is put to bed — wake it to change anything`);
}

/** What the voice will say, hashed: the script review and approval are for this text. */
function scriptHash(blocks: { text: string }[]): string {
  return createHash('sha256').update(blocks.map((b) => b.text).join('\n')).digest('hex');
}

/**
 * What shipped in WT Builder between two moments — the features an issue
 * was the first to be made with. Read from this checkout's own history.
 */
async function shippedBetween(fromIso: string, toIso: string): Promise<{ sha: string; at: string; subject: string }[]> {
  try {
    const { stdout } = await promisify(execFile)('git', ['log', `--since=${fromIso}`, `--until=${toIso}`, '--format=%h%x09%cI%x09%s', '--', 'src'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 10_000,
    });
    return stdout.trim().split('\n').filter(Boolean).map((l) => {
      const [sha, at, ...rest] = l.split('\t');
      return { sha: sha!, at: at!, subject: rest.join('\t') };
    });
  } catch {
    return [];
  }
}

function timingOf(id: string): IssueTiming | null {
  const row = store.getIssue(id);
  return row ? issueTiming(store.allEvents(id), row.doc) : null;
}

/** A verification older than this that still says `running` was stranded by a restart. */
const VERIFY_STALE_MS = 25 * 60_000;

/** The newest check of each leg in this process: only it may record an answer. */
const verifyRuns = new Map<string, symbol>();

/**
 * Read one leg's destination back and record what was found. Runs in the
 * background — listening to the podcast takes a couple of minutes, and the
 * website's page appears only once the site has deployed — so the Send view
 * shows `running` and picks the result up when it lands.
 */
async function runVerify(
  id: string, dest: Destination, wait = false, resumed = false, asked = false, sent = false,
): Promise<void> {
  const verify = verifierFor(dest, earlierDelivery);
  const doc = store.getIssue(id)?.doc;
  if (!verify || !doc) return;
  const current = doc.verify?.[dest];
  // A `running` left by the previous process is nobody's; `resumed` takes it over.
  // A check that follows a send is never skipped for one already running:
  // that one is reading what the leg sent before, and its answer would stand
  // for a send nobody looked at. The new check replaces it, and the old one
  // drops its answer below.
  if (!resumed && !sent && current?.status === 'running' && Date.now() - Date.parse(current.at) < VERIFY_STALE_MS) return;
  clearRecheck(id, dest);
  const run = Symbol(`${id}:${dest}`);
  verifyRuns.set(`${id}:${dest}`, run);
  const superseded = () => verifyRuns.get(`${id}:${dest}`) !== run;
  // What the destination last said stays while it is asked again: the card
  // reads remote_status to drop its action once the email is not a draft,
  // and a check in flight must not flip it back to "Update draft".
  store.recordVerify(id, dest, {
    status: 'running', at: new Date().toISOString(), checks: [],
    ...(current?.remote_status ? { remote_status: current.remote_status } : {}),
  });
  let result: Verification;
  try {
    const { checks, recheckMs, remote_status, metrics, settling } = await verify(doc, wait);
    if (superseded()) return;
    const status = checks.some((c) => c.ok === false) ? 'problems'
      : checks.some((c) => c.ok === null) ? (recheckMs && !settling ? 'waiting' : 'warnings')
      : 'passed';
    result = {
      status, at: new Date().toISOString(), checks,
      ...(remote_status ? { remote_status } : {}), ...(metrics ? { metrics } : {}),
    };
    if (recheckMs) {
      result.recheck_at = new Date(Date.now() + recheckMs).toISOString();
      scheduleRecheck(id, dest, recheckMs);
    }
  } catch (err) {
    if (superseded()) return;
    result = {
      status: 'error', at: new Date().toISOString(), checks: [], error: (err as Error).message.slice(0, 500),
      ...(current?.remote_status ? { remote_status: current.remote_status } : {}),
    };
  }
  // Logged when the status moves, when it errs, and when Jamie asked: a
  // recheck that finds the archive still waiting is not news, and those were
  // 124 of WT352's 420 events.
  const was = current?.status === 'running' ? undefined : current?.status;
  const news = asked || result.status !== was || result.status === 'error';
  store.recordVerify(id, dest, result, news ? [{
    kind: 'verify', actor: asked ? 'jamie' : 'wt-builder',
    summary: `Verified — ${dest}: ${result.status}${result.error ? ` (${result.error.slice(0, 120)})` : ''}`,
    data: { dest, from: was ?? null, to: result.status, ...(result.recheck_at ? { recheck_at: result.recheck_at } : {}) },
  }] : []);
}

/**
 * A leg still landing is looked at again on its own: a scheduled email once
 * its minute has passed, an archive until the Librarian has it. Timers are
 * in memory; `recheck_at` on the issue lets a restart pick them back up.
 */
const rechecks = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleRecheck(id: string, dest: Destination, ms: number, resumed = false): void {
  clearRecheck(id, dest);
  // setTimeout's ceiling is ~24.8 days; nothing here waits anywhere near it.
  rechecks.set(`${id}:${dest}`, setTimeout(() => {
    rechecks.delete(`${id}:${dest}`);
    void runVerify(id, dest, false, resumed).catch(() => { /* recorded inside */ });
  }, Math.max(ms, 30_000)));
}
function clearRecheck(id: string, dest: Destination): void {
  const t = rechecks.get(`${id}:${dest}`);
  if (t) clearTimeout(t);
  rechecks.delete(`${id}:${dest}`);
}
/** After a restart, re-arm every recheck the last process had promised. */
function resumeRechecks(): void {
  for (const row of store.listIssues()) {
    for (const [dest, v] of Object.entries(row.doc.verify ?? {})) {
      if (!v) continue;
      // Any promised recheck, not only `waiting`'s: a landed email's
      // complaint counts are refreshed for three days whatever it said.
      if (v.status === 'running' || (v.recheck_at && v.status !== 'error')) {
        const due = v.recheck_at ? Date.parse(v.recheck_at) - Date.now() : 0;
        scheduleRecheck(row.id, dest as Destination, Math.max(due, 60_000), true);
      }
    }
  }
}

/**
 * Every earlier issue's Buttondown counts, newest first, for the Complaints
 * line's comparison. Only issues whose check recorded them (WT352 onward).
 */
function earlierDelivery(): EarlierDelivery[] {
  return store.listIssues()
    .map((row) => ({ number: row.number, metrics: row.doc.verify?.buttondown?.metrics }))
    .filter((e): e is EarlierDelivery => Boolean(e.metrics));
}

/** After a leg goes out, check it landed — without holding up the response. */
function verifyAfterSend(id: string, dest: Destination): void {
  void runVerify(id, dest, dest === 'website', false, false, true).catch(() => { /* recorded inside */ });
}

/**
 * What a draft in flight has to say while it waits, by issue: today only
 * Echoes, when the archive is busy and it waits to ask again. In memory,
 * because it means something only while that draft is out; the editor reads
 * it through GET /drafting while its wand spins.
 */
const draftSays = new Map<string, { anchor: string; says: string }>();

/** How many drafts a wand offered: its candidates, echoes, pairs and alts. */
function offered(r: Partial<editorial.DraftResult>): number {
  return (r.candidates?.length ?? 0) + (r.echoes?.length ?? 0) + (r.membership?.length ?? 0)
    + (r.photo?.length ?? 0) + (r.alts?.length ?? 0);
}

/**
 * Runs one wand's draft and logs it either way, as a `wand` event on the
 * item or section with which wand, how long it took and what came of it:
 * `offered` with how many, or `failed` with what Jamie was told. A pick
 * from it is logged by the save it makes, as an edit `via: 'wand'`. A
 * failure keeps its plain sentence for the error bar (WT352: a Librarian
 * 429 reached Jamie as raw JSON) and puts the raw answer in the service
 * log, naming the event.
 */
async function drafting<T extends object>(
  id: string, anchor: string, name: string, wand: string,
  run: (onBusy: (says: string) => void) => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await run((says) => draftSays.set(id, { anchor, says }));
    const ms = Date.now() - started;
    const n = offered(result as Partial<editorial.DraftResult>);
    store.record(id, {
      kind: 'wand', anchor, summary: `Wand offered ${n} ${n === 1 ? 'draft' : 'drafts'} in ${took(ms)} — ${name}`,
      data: { wand, outcome: 'offered', offered: n, ms },
    });
    return result;
  } catch (err) {
    const said = String((err as Error)?.message ?? err);
    const detail = (err as { detail?: unknown })?.detail;
    const ms = Date.now() - started;
    const event = store.record(id, {
      kind: 'wand', anchor, summary: `Draft failed: ${said} — ${name}`,
      data: { wand, outcome: 'failed', ms, ...(err instanceof HttpError ? { status: err.status } : {}) },
    });
    if (detail) log.error(`[draft] ${id} ${name}: ${String(detail).slice(0, 300)} (event ${event})`);
    throw err;
  } finally {
    if (draftSays.get(id)?.anchor === anchor) draftSays.delete(id);
  }
}

// ── routes ────────────────────────────────────────────────────────────────

const routes: Route[] = [
  [/^\/api\/health$/, 'GET', async () => ({
    ok: true,
    ...describeConfig(),
    editorial: editorial.isConfigured() ? 'configured' : 'MISSING',
  })],

  [/^\/api\/issues$/, 'GET', async ({ url }) => url.searchParams.get('heads') === '1'
    // Heads only, for naming an issue: no readiness, no timing, no documents.
    // The full list costs ~0.6 s at 352 issues, all of it on the event loop.
    ? { issues: store.listIssueHeads() }
    : ({
    issues: store.listIssues().map((r) => {
      const ready = issues.readiness(r.doc);
      const items = Object.values(r.doc.items);
      return {
        id: r.id,
        number: r.number,
        title: r.doc.issue.title,
        publication_date: r.publication_date,
        status: r.status,
        updated_at: r.updated_at,
        imported: Boolean(r.doc.issue.imported),
        put_to_bed_at: r.doc.issue.put_to_bed_at,
        // Builder issues only: how long it took, for the index row.
        built_ms: r.doc.issue.imported ? undefined : (() => { const t = timingOf(r.id); return t && t.actions ? t.activeMs + t.after.ms : undefined; })(),
        sends: r.doc.sends ?? {},
        readiness: ready.pct,
        // The dashboard draws one tick per unit, so it needs the units
        // themselves — a percentage cannot be rendered as a strip.
        ticks: ready.units.map((u) => u.done),
        outstanding: ready.total - ready.done,
        counts: {
          items: items.length,
          links: items.filter((i) => i.type === 'pinboard_link').length,
          journal: items.filter((i) => i.type === 'journal_post').length,
        },
      };
    }),
    next_number: store.lastPublishedNumber() + 1,
  })],

  [/^\/api\/issues$/, 'POST', async ({ body }) => {
    const b = await body();
    const number = Number(b.number ?? store.lastPublishedNumber() + 1);
    if (!Number.isFinite(number) || number <= 0) throw new HttpError(400, 'invalid issue number');
    if (store.getIssueByNumber(number)) throw new HttpError(409, `issue ${number} already exists`);
    // One issue per Saturday. A second one dated the Saturday just sent
    // swept last week's links, and holding them out wrote `_exclude` onto
    // bookmarks that issue published (review 2026-09-27, §3).
    const dates = store.listIssueDates();
    const publication_date = String(b.publication_date ?? nextIssueDate(dates.map((d) => d.publication_date), todayCentral()));
    if (dateTaken(dates.map((d) => d.publication_date), publication_date)) {
      const holder = dates.find((d) => issueSaturday(d.publication_date) === issueSaturday(publication_date))!;
      throw new HttpError(409, `WT${holder.number} is already dated ${issueSaturday(publication_date)} — pick another Saturday`);
    }
    const doc = issues.createIssue({
      number,
      publication_date,
      window_days: b.window_days ? Number(b.window_days) : 7,
      title: b.title,
      dek: b.dek,
    });
    // Insert-only: the id is wt<N> for life and a renumbered issue still
    // holds its old one, so a number check alone let an upsert replace it.
    let row: store.IssueRow;
    try {
      row = store.createIssueRow(doc, [{
        kind: 'issue', summary: `Issue started — WT${doc.issue.number}, publishes ${doc.issue.publication_date}`,
        data: { number: doc.issue.number, publication_date: doc.issue.publication_date },
      }]);
    } catch (err) {
      if (err instanceof store.IssueExists) throw new HttpError(409, err.message);
      throw err;
    }
    return { issue: row.doc, readiness: issues.readiness(row.doc) };
  }],

  [/^\/api\/issues\/([^/]+)$/, 'GET', async ({ readOnly }, [id]) => {
    const doc = requireIssue(id!);
    // Repair an older skeleton on the way out, once, and persist it so the
    // repair is visible in the document rather than re-applied on every read.
    // Not for the MCP interface: an agent reading the back catalogue must
    // not write to published issues, so it sees the repair unsaved.
    const repaired = issues.normalizeSkeleton(doc);
    if (repaired && readOnly) return { issue: repaired, readiness: issues.readiness(repaired) };
    if (repaired) return saved(repaired);
    return { issue: doc, readiness: issues.readiness(doc), checking: checking(id!) };
  }],

  // The client never calls this; it exists for a draft started by mistake
  // (and the route tests' cleanup). Anything that has gone anywhere is part
  // of the record: a published issue belongs to the archive, and a leg sent,
  // in flight, or failed, or a live share page, may have left something at
  // its destination that the document is the only map to. Only an unsent,
  // unshared draft goes, and its last
  // version stays in revisions (store.deleteIssue). Review 2026-09-27, §1.6.
  [/^\/api\/issues\/([^/]+)$/, 'DELETE', async (_ctx, [id]) => {
    const doc = requireIssue(id!);
    if (doc.issue.status !== 'draft') {
      throw new HttpError(409, `WT${doc.issue.number} is published — it cannot be deleted`);
    }
    const legs = Object.entries(doc.sends ?? {})
      .filter(([, s]) => s && s.status !== 'none')
      .map(([d, s]) => `${d} ${s!.status}`);
    if (legs.length) {
      throw new HttpError(409, `WT${doc.issue.number} has been sent (${legs.join(', ')}) — only an unsent draft can be deleted`);
    }
    store.deleteIssue(id!);
    return { ok: true };
  }],

  // There is deliberately no whole-document PUT. Every mutation is a named
  // operation, so the server never accepts an unvalidated tree — and a stale
  // client copy can never clobber send states recorded since it was loaded.

  [/^\/api\/issues\/([^/]+)\/sweep$/, 'POST', async ({ body }, [id]) => {
    const { keep_outside: keepOutside } = await body();
    // A published issue's material is what was sent; a scan would change it
    // under the next re-send. The client offers Re-scan on drafts only.
    const current = requireIssue(id!);
    if (current.issue.status !== 'draft') {
      throw new HttpError(409, `WT${current.issue.number} is published — a re-scan would change what was sent`);
    }
    // Fetch against the issue as it is now; apply to the issue as it is when
    // the fetch is done. Seconds pass in between and Jamie is typing.
    const fetched = await issues.fetchForSweep(current, store.sharedBlogUrls());
    // A leg can land while the sources are read, publishing the issue.
    const fresh = requireIssue(id!);
    if (fresh.issue.status !== 'draft') {
      throw new HttpError(409, `WT${fresh.issue.number} was published while it was scanned — the scan is dropped`);
    }
    // keep_outside: the scan opening a draft runs. It adds and refreshes,
    // and leaves what the window no longer admits for a Re-scan Jamie
    // presses, once the editor has said what would go.
    const prune = keepOutside !== true;
    const { doc, report } = issues.applySweep(fresh, fetched, { prune });
    // A quiet re-scan logs nothing; an open re-scans every time and a page of
    // "0 in" lines would bury the log's signal. Quiet means nothing happened
    // — a drop, a move, or a hold-out is something happening, and a scan that
    // did one of those must say so (the first drops went unlogged, 2026-09-20).
    // So must a scan that could not read a source: it looks like a quiet week.
    const unread = report.unread.length ? ` — could not read ${report.unread.join(' or ')}` : '';
    const events: EventInput[] = report.log.length || unread ? [{
      kind: 'sweep',
      summary: `Re-scan: ${report.added} in, ${report.refreshed} refreshed, ${report.gone} gone, ${report.conflicts} conflicted${unread}`,
      data: { added: report.added, refreshed: report.refreshed, gone: report.gone, conflicts: report.conflicts, ...(unread ? { unread: report.unread } : {}) },
    }, ...report.log] : [];
    return { ...saved(doc, events), report };
  }],

  /**
   * Where the in-flight podcast render is: `{ podcast: { step, done, total,
   * cached, started_at, step_at } }`, or `{}` when none is running. The
   * Send view polls it each second while the podcast is sending.
   */
  [/^\/api\/issues\/([^/]+)\/progress$/, 'GET', async (_ctx, [id]) => {
    const podcast = legProgress.get(id!);
    return podcast ? { podcast } : {};
  }],

  /**
   * The issue's event log, newest first: the latest 500, or with ?all=1 all
   * of it (the MCP pages it). ?item=<id> is one item's or section's history
   * (the inspector's History, get_item).
   */
  [/^\/api\/issues\/([^/]+)\/events$/, 'GET', async ({ url }, [id]) => {
    requireIssue(id!); // 404 for a missing issue, not an empty log
    const item = url.searchParams.get('item');
    if (item) return { events: store.itemEvents(id!, item) };
    return { events: url.searchParams.get('all') === '1' ? store.allEvents(id!).reverse() : store.listEvents(id!) };
  }],

  // ?item=<id> or ?section=<node id or label> renders one slice of the
  // edition (the MCP's item-scoped read). The slice is cut from the nodes
  // before the plan runs, so ordering, windowing, and Journal grouping are
  // the edition's own; the edition's frame (title, header, footer) stays.
  [/^\/api\/issues\/([^/]+)\/render\/([a-z]+)$/, 'GET', async ({ url }, [id, lens]) => {
    const doc = requireIssue(id!);
    // The editions only: the Source lens was removed 2026-10-11, unused.
    const l = lens as 'website' | 'email' | 'audio';
    if (!['website', 'email', 'audio'].includes(l)) {
      throw new HttpError(400, `unknown lens ${lens}`);
    }
    const item = url.searchParams.get('item');
    const section = url.searchParams.get('section');
    if (!item && !section) return { lens: l, rendered: render(doc, l) };
    let nodes: IssueDoc['nodes'];
    if (item) {
      if (!doc.items[item]) throw new HttpError(404, `no item ${item}`);
      nodes = doc.nodes
        .filter((n) => n.items.includes(item))
        .map((n) => ({ ...n, items: [item] }));
      if (!nodes.length) throw new HttpError(404, `item ${item} is not placed in a section, so no edition prints it`);
    } else {
      const want = section!.toLowerCase();
      nodes = doc.nodes.filter((n) => n.id === section || n.label.toLowerCase() === want);
      if (!nodes.length) throw new HttpError(404, `no section ${section}`);
    }
    return { lens: l, rendered: render({ ...doc, nodes, orphans: [] }, l), slice: item ? { item } : { section } };
  }],

  // The issue as it stood at an earlier moment, read from the revisions:
  // ?event=<id> is the issue as the events up to that one left it (the
  // version just before the next event; the live issue when none followed),
  // ?review=1 the issue as the editorial review read it. `issue` is null,
  // with why, when that version is older than the revisions kept. The MCP
  // diffs it against now; nothing here writes.
  [/^\/api\/issues\/([^/]+)\/version$/, 'GET', async ({ url }, [id]) => {
    const live = requireIssue(id!);
    const at = (doc: IssueDoc, saved_at: string) => {
      const d = issues.normalizeSkeleton(doc) ?? doc;
      return { issue: d, readiness: issues.readiness(d), saved_at };
    };
    if (url.searchParams.get('review') === '1') {
      const reviewAt = (live.review as { at?: string } | undefined)?.at;
      if (!reviewAt) return { issue: null, why: 'no editorial review has run' };
      const v = store.versionWithReview(id!, reviewAt);
      return v ? at(v.doc, v.saved_at) : { issue: null, why: 'the version the review read is no longer kept' };
    }
    const event = Number(url.searchParams.get('event'));
    if (!Number.isInteger(event) || event < 0) throw new HttpError(400, 'event must be an event id');
    const next = store.eventAfter(id!, event);
    if (!next) return at(live, store.getIssue(id!)!.updated_at);
    const v = store.versionBefore(id!, next);
    return v ? at(v.doc, v.saved_at) : { issue: null, why: `the issue as of event ${event} is older than the ${store.REVISIONS_KEPT} versions kept` };
  }],

  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)$/, 'PATCH', async ({ body, url }, [id, itemId]) => {
    const raw = await body();
    // ?via=wand: the words are a pick from a wand's drafts, not typing.
    const viaWand = url.searchParams.get('via') === 'wand';
    const doc = requireIssue(id!);
    // A silent no-op reads to the client as a saved edit.
    if (!doc.items[itemId!]) throw new HttpError(404, `no item ${itemId}`);
    // A promoted post is a section, and its title is the section's heading.
    // A cleared Title was saved as '' and written to Micro.blog (Batch 5
    // review round 2, B2). A post in the Journal may have no title.
    const promoted = doc.nodes.some((n) => n.kind === 'promoted_item' && n.items.includes(itemId!));
    if (promoted && 'title' in raw && !String(raw.title ?? '').trim()) {
      throw new HttpError(400, 'a promoted post needs a title');
    }
    // An edit that only removes every line break is a lossy view read back
    // as source, not an intention; it is refused here, before it can reach
    // the document or the source it mirrors, and the log says so.
    const { patch, dropped } = issues.withoutFlattening(doc.items[itemId!]!, raw);
    if (dropped.length) {
      store.record(id!, {
        kind: 'edit', anchor: itemId,
        summary: `Refused an edit to ${dropped.join(', ')} that only removed its line breaks — ${issues.itemName(doc.items[itemId!]!)}`,
        data: { fields: dropped, outcome: 'refused' },
      });
    }
    if (!Object.keys(patch).length) return { issue: doc, readiness: issues.readiness(doc) };
    const fields = Object.keys(patch);
    const name = issues.itemName(doc.items[itemId!]!);
    const result = saved(issues.updateItem(doc, itemId!, patch), [{
      kind: 'edit', anchor: itemId,
      summary: viaWand ? `Used the wand's draft for ${fields.join(', ')} — ${name}` : `Edited ${fields.join(', ')} — ${name}`,
      data: { fields, ...(viaWand ? { via: 'wand' } : {}) },
    }]);

    // The write-back belongs to the edit, not to the surface it was made on.
    // updateItem marks a source-field change `syncing`; only the inspector
    // ever followed that with a write, so an edit made on the canvas sat in
    // "Writing to Pinboard…" forever (2026-09-20). Written here, every path
    // that edits a mirrored field carries it to the source.
    const after = result.issue.items[itemId!];
    if (after?.sync_state !== 'syncing') return result;
    const { response, result: write } = await writeBack(id!, itemId!);
    return { ...response, result: write };
  }],

  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/channel$/, 'POST', async ({ body }, [id, itemId]) => {
    const b = await body();
    const channel = b.channel as Channel;
    if (!['website', 'email', 'audio'].includes(channel)) {
      throw new HttpError(400, 'channel must be website, email, or audio');
    }
    const doc = requireIssue(id!);
    const item = doc.items[itemId!];
    return saved(issues.setChannel(doc, itemId!, channel, Boolean(b.on)), item ? [{
      kind: 'channels', anchor: itemId, summary: `${channel} ${b.on ? 'on' : 'off'} — ${issues.itemName(item)}`,
      data: { channel, on: Boolean(b.on) },
    }] : []);
  }],

  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/visibility$/, 'POST', async ({ body }, [id, itemId]) => {
    const b = await body();
    const doc = requireIssue(id!);
    const item = doc.items[itemId!];
    return saved(b.visible ? issues.showItem(doc, itemId!) : issues.hideItem(doc, itemId!), item ? [{
      kind: 'channels', anchor: itemId, summary: `${b.visible ? 'Shown' : 'Hidden'} — ${issues.itemName(item)}`,
      data: { visible: Boolean(b.visible) },
    }] : []);
  }],

  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/promote$/, 'POST', async (_ctx, [id, itemId]) => {
    const doc = requireIssue(id!);
    const item = doc.items[itemId!];
    // Promoting an already-promoted post is a no-op (issues.promote); only a real one is logged.
    const already = doc.nodes.some((n) => n.kind === 'promoted_item' && n.items.includes(itemId!));
    return saved(issues.promote(doc, itemId!), item && !already
      ? [{ kind: 'structure', anchor: itemId, summary: `Promoted — ${issues.itemName(item)}`, data: { action: 'promote' } }]
      : []);
  }],

  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/demote$/, 'POST', async (_ctx, [id, nodeId]) => {
    const doc = requireIssue(id!);
    const node = doc.nodes.find((n) => n.id === nodeId);
    const itemId = node?.kind === 'promoted_item' ? node.items[0] : undefined;
    return saved(issues.demote(doc, nodeId!), node ? [{
      kind: 'structure', anchor: itemId ?? nodeId, summary: `Demoted — ${node.label}`, data: { action: 'demote', node: nodeId },
    }] : []);
  }],

  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/move$/, 'POST', async ({ body }, [id, nodeId]) => {
    const b = await body();
    const doc = requireIssue(id!);
    const delta = Number(b.delta ?? 0);
    const label = doc.nodes.find((n) => n.id === nodeId)?.label ?? nodeId!;
    return saved(issues.moveNode(doc, nodeId!, delta), delta ? [{
      kind: 'structure', anchor: nodeId, summary: `Moved section ${delta < 0 ? 'up' : 'down'} — ${label}`, data: { action: 'move', delta },
    }] : []);
  }],

  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/items\/([^/]+)\/move$/, 'POST',
    async ({ body }, [id, nodeId, itemId]) => {
      const b = await body();
      const doc = requireIssue(id!);
      const delta = Number(b.delta ?? 0);
      const item = doc.items[itemId!];
      return saved(issues.moveItem(doc, nodeId!, itemId!, delta), item && delta ? [{
        kind: 'structure', anchor: itemId, summary: `Moved ${delta < 0 ? 'up' : 'down'} — ${issues.itemName(item)}`, data: { action: 'move', delta, node: nodeId },
      }] : []);
    }],

  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)$/, 'DELETE', async (_ctx, [id, nodeId]) => {
    const doc = requireIssue(id!);
    const node = doc.nodes.find((n) => n.id === nodeId);
    const label = node?.label ?? nodeId;
    // The links and posts it held go to held-out with it; named, so the Send
    // view can say they left (Codex on #25).
    const items = (node?.items ?? []).filter((i) => doc.items[i]?.authorship === 'syndicated');
    return saved(issues.removeSection(doc, nodeId!), [{
      kind: 'structure', anchor: nodeId, summary: `Removed section — ${label}`,
      data: { action: 'remove-section', label, items },
    }]);
  }],

  /** One item out: syndicated is held out, locally-authored is deleted. */
  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/items\/([^/]+)$/, 'DELETE',
    async (_ctx, [id, nodeId, itemId]) => {
      const doc = requireIssue(id!);
      const item = doc.items[itemId!];
      const held = item?.authorship === 'syndicated';
      const result = saved(issues.removeItem(doc, nodeId!, itemId!), item ? [{
        kind: 'structure', anchor: itemId,
        summary: held ? `Held out — ${issues.itemName(item)}` : `Deleted — ${issues.itemName(item)}`,
        data: { action: held ? 'hold-out' : 'delete', node: nodeId },
      }] : []);
      // A held-out Pinboard link carries _exclude on the bookmark; write it.
      const after = result.issue.items[itemId!];
      if (after?.source !== 'Pinboard' || after.sync_state !== 'syncing') return result;
      return (await writeBack(id!, itemId!)).response;
    }],

  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/rename$/, 'POST', async ({ body }, [id, nodeId]) => {
    const b = await body();
    // Saved as checked, trimmed: it was checked trimmed and saved as sent
    // (Batch 5 review round 2).
    const label = typeof b.label === 'string' ? b.label.trim() : '';
    // An empty heading published as "## " (Batch 5 review, B2).
    if (!label) throw new HttpError(400, 'a section needs a label');
    const doc = requireIssue(id!);
    const old = doc.nodes.find((n) => n.id === nodeId)?.label ?? nodeId;
    return saved(issues.renameSection(doc, nodeId!, label), [{
      kind: 'structure', anchor: nodeId, summary: `Renamed section — ${old} → ${label}`, data: { action: 'rename', from: old, to: label },
    }]);
  }],

  [/^\/api\/issues\/([^/]+)\/nodes$/, 'POST', async ({ body }, [id]) => {
    const b = await body();
    const doc = requireIssue(id!);
    if (b.kind === 'markdown') {
      return saved(issues.addMarkdownBlock(doc, b.before), [{
        kind: 'structure', summary: 'Added a Markdown block', data: { action: 'add-markdown' },
      }]);
    }
    const label = String(b.label ?? b.type ?? 'Section');
    return saved(issues.addSection(doc, {
      type: String(b.type ?? 'ad_hoc'),
      label: String(b.label ?? 'Section'),
      id: b.id,
      before: b.before,
    }), [{ kind: 'structure', anchor: typeof b.id === 'string' ? b.id : undefined, summary: `Added section — ${label}`, data: { action: 'add-section', type: String(b.type ?? 'ad_hoc') } }]);
  }],

  /** One item into an existing node — a Currently entry, a written link. */
  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/items$/, 'POST', async ({ body }, [id, nodeId]) => {
    const b = await body();
    const type = String(b.type ?? '');
    if (!['currently', 'pinboard_link', 'quote', 'markdown'].includes(type)) {
      throw new HttpError(400, `cannot add a ${type || '(missing type)'} item`);
    }
    return saved(issues.addItem(requireIssue(id!), nodeId!, type as import('../shared/types.ts').ItemType), [{
      kind: 'structure', anchor: nodeId, summary: `Added a ${type.replace('_', ' ')} — ${nodeId}`, data: { action: 'add-item', type },
    }]);
  }],

  /**
   * The echoes Jamie ticked, appended to the Echoes section as items — the
   * answer to the section wand. Appends, never replaces: a second run adds
   * to what is there, and each echo is its own item from here on.
   */
  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/echoes$/, 'POST', async ({ body }, [id, nodeId]) => {
    const b = await body();
    const offered = Array.isArray(b.echoes) ? (b.echoes as unknown[]) : [];
    const echoes = offered
      .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object')
      .map((e) => ({
        text: String(e.text ?? ''),
        ask: typeof e.ask === 'string' ? e.ask : undefined,
        archive_references: Array.isArray(e.archive_references)
          ? (e.archive_references as unknown[])
              .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && typeof (r as Record<string, unknown>).url === 'string')
              .map((r): ArchiveReference => ({
                kind: r.kind === 'blog' || r.kind === 'podcast' || r.kind === 'issue' ? r.kind : undefined,
                issue: typeof r.issue === 'number' ? r.issue : undefined,
                url: String(r.url),
                title: typeof r.title === 'string' ? r.title : undefined,
                note: typeof r.note === 'string' ? r.note : undefined,
              }))
          : [],
      }))
      .filter((e) => e.text.trim());
    if (!echoes.length) throw new HttpError(400, 'echoes must carry at least one echo with text');
    const doc = requireIssue(id!);
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) throw new HttpError(404, `no section ${nodeId}`);
    if (node.type !== 'echoes') throw new HttpError(400, `${node.label} does not hold echoes`);
    const { doc: next, ids } = issues.addEchoes(doc, nodeId!, echoes);
    return { ...saved(next, [{
      kind: 'edit', anchor: nodeId, summary: `Added ${ids.length} ${ids.length === 1 ? 'echo' : 'echoes'} from the wand — Echoes`,
      data: { via: 'wand', items: ids },
    }]), ids };
  }],

  /** Standard sections not currently in the issue, offered back. */
  [/^\/api\/issues\/([^/]+)\/available-sections$/, 'GET', async (_ctx, [id]) => {
    const doc = requireIssue(id!);
    const present = new Set<string>(doc.nodes.map((n) => String(n.type)));
    return { sections: issues.standardSections().filter((s) => !present.has(s.type)) };
  }],

  [/^\/api\/issues\/([^/]+)\/settings$/, 'POST', async ({ body, url }, [id]) => {
    const b = await body();
    // ?via=wand: the title and dek are a pick from the head wand's drafts.
    const viaWand = url.searchParams.get('via') === 'wand';
    let doc = requireIssue(id!);
    // Number, date and window are the edition's identity. On a published
    // issue each saved at once, and the next re-send published a different
    // edition: a renumber forked the site page, emails.json, the feed (a
    // second guid for the same mp3) and the archive (review 2026-09-27,
    // §2.5). Title and dek stay editable: they are fixes a re-send carries.
    const fixed = (['number', 'publication_date', 'window_days'] as const).filter((k) => b[k] !== undefined);
    if (fixed.length && doc.issue.status !== 'draft') {
      throw new HttpError(409,
        `WT${doc.issue.number} is published — its number, date and window are fixed, because a re-send would publish a different edition`);
    }
    if (b.number !== undefined) {
      const number = Number(b.number);
      if (!Number.isFinite(number) || number <= 0) throw new HttpError(400, 'invalid issue number');
      const existing = store.getIssueByNumber(Math.round(number));
      if (existing && existing.id !== id) throw new HttpError(409, `issue ${Math.round(number)} already exists`);
      doc = issues.setIssueNumber(doc, number);
    }
    if (b.publication_date) {
      // One issue per Saturday, here as when an issue is started.
      const others = store.listIssueDates().filter((d) => d.number !== requireIssue(id!).issue.number);
      if (dateTaken(others.map((d) => d.publication_date), String(b.publication_date))) {
        const saturday = issueSaturday(String(b.publication_date));
        const holder = others.find((d) => issueSaturday(d.publication_date) === saturday)!;
        throw new HttpError(409, `WT${holder.number} is already dated ${saturday} — pick another Saturday`);
      }
      doc = issues.setPublicationDate(doc, String(b.publication_date));
    }
    if (b.window_days !== undefined) doc = issues.setWindowDays(doc, Number(b.window_days));
    if (b.title !== undefined) doc.issue.title = String(b.title);
    if (b.dek !== undefined) doc.issue.dek = String(b.dek);
    const parts = [
      b.number !== undefined ? `number → ${doc.issue.number}` : '',
      b.publication_date ? `publishes → ${doc.issue.publication_date}` : '',
      b.window_days !== undefined ? `window → ${doc.issue.window_days} days` : '',
      b.title !== undefined ? 'title' : '',
      b.dek !== undefined ? 'dek' : '',
    ].filter(Boolean);
    const fields = (['number', 'publication_date', 'window_days', 'title', 'dek'] as const).filter((k) => b[k] !== undefined && b[k] !== '');
    return saved(doc, parts.length ? [{
      kind: 'settings', anchor: 'issue',
      summary: viaWand ? `Used the wand's draft for ${parts.join(', ')}` : `Settings — ${parts.join(', ')}`,
      data: { fields, ...(viaWand ? { via: 'wand' } : {}) },
    }] : []);
  }],

  /**
   * Push an item's working values back to where it came from, compare-and-set:
   * a source record that moved since the base is `conflict`, not overwritten.
   * Pinboard and Micro.blog both write; the local edit always stands and only
   * `sync_state` records the outcome.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/writeback$/, 'POST', async (_ctx, [id, itemId]) => {
    const { response, result } = await writeBack(id!, itemId!, { actor: 'jamie' });
    return { ...response, result };
  }],

  /**
   * Fork a Micro.blog post for the newsletter (Jamie, 2026-10-10: "fork the
   * content that the newsletter will get … but DO NOT change the blog post").
   * From here its edits stay in the issue and a re-scan leaves it alone.
   * Nothing is read or written at the source. Refused while a write is out:
   * those words are already on their way to the blog.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/fork$/, 'POST', async (_ctx, [id, itemId]) => {
    const item = requireIssue(id!).items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);
    if (item.source !== 'Micro.blog') throw new HttpError(400, `only a Micro.blog post can be forked (${item.source})`);
    if (item.sync_state === 'forked') throw new HttpError(409, `${issues.itemName(item)} is already forked`);
    if (item.sync_state === 'syncing') {
      throw new HttpError(409, `${issues.itemName(item)} is being written to Micro.blog — fork it once that lands`);
    }
    return savedFresh(id!, (d) => issues.fork(d, itemId!), [{
      kind: 'source', anchor: itemId,
      summary: `Forked for the newsletter — edits here no longer change the post at Micro.blog — ${issues.itemName(item)}`,
      data: { action: 'fork', source: item.source, from: item.sync_state ?? null, to: 'forked' },
    }]);
  }],

  /**
   * The way back from a fork: the post's words at Micro.blog, read now,
   * replace the newsletter's copy, and it mirrors the blog again. The
   * newsletter's copy is let go (revisions keeps it). A read that fails
   * changes nothing; a post deleted at Micro.blog leaves the fork standing,
   * since it is all there is.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/rejoin$/, 'POST', async (_ctx, [id, itemId]) => {
    const item = requireIssue(id!).items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);
    if (item.sync_state !== 'forked') {
      throw new HttpError(409, `${issues.itemName(item)} is not forked (${item.sync_state ?? 'no sync state'})`);
    }
    const remote = await readSource(item);
    if (remote === null) {
      throw new HttpError(409, `${issues.itemName(item)} was deleted at Micro.blog — the newsletter's copy is all there is; it stays forked`);
    }
    const response = savedFresh(id!, (d) => {
      awake(d, 'Micro.blog was read');
      const fresh = d.items[itemId!];
      if (!fresh || fresh.sync_state !== 'forked' || !holds(fresh, item)) {
        throw new HttpError(409, `${issues.itemName(item)} changed while Micro.blog was read — nothing changed; look again`);
      }
      return issues.takeTheirs(d, itemId!, remote);
    }, (d) => [{
      kind: 'source', anchor: itemId,
      summary: `Rejoined the post at Micro.blog — took its words over the newsletter's copy — ${issues.itemName(item)}`,
      data: { action: 'rejoin', source: item.source, from: 'forked', to: d.items[itemId!]?.sync_state ?? null },
    }]);
    return response;
  }],

  /**
   * The way out of `conflict`: Keep mine writes the local copy over the
   * source as it stands now; Take theirs adopts the source's fields. Both
   * read the source first, and a read that fails changes nothing.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/(keep-mine|take-theirs)$/, 'POST', async (_ctx, [id, itemId, choice]) => {
    const item = requireIssue(id!).items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);
    if (item.sync_state !== 'conflict') {
      throw new HttpError(409, `${issues.itemName(item)} is not in conflict (${item.sync_state ?? 'no sync state'})`);
    }
    const remote = await readSource(item);
    // An issue put to bed while the source was read is frozen: the choice
    // is refused as the door would refuse it, and nothing changes
    // (cross-batch review of review-fixes, Batch 2 x Batch 7).
    const meanwhile = `${item.source} was read`;
    if (remote === null) {
      return savedFresh(id!, (d) => issues.updateItem(awake(d, meanwhile), itemId!, {
        sync_state: 'gone', sync_error: `deleted at ${item.source} — not recreating it`,
      }), [{
        kind: 'gone', anchor: itemId, summary: `Deleted at ${item.source} — ${issues.itemName(item)}`,
        data: { source: item.source, from: 'conflict', to: 'gone' },
      }]);
    }
    // The choice was made about the copy read above. One that moved while
    // the source was read — edited, or no longer in conflict — is not the
    // one Jamie chose about, and Take theirs would overwrite the new edit
    // (Batch 2 review round 1, follow-up 3).
    const unmoved = (d: IssueDoc): IssueDoc => {
      awake(d, meanwhile);
      const fresh = d.items[itemId!];
      if (!fresh || fresh.sync_state !== 'conflict' || !holds(fresh, item)) {
        throw new HttpError(409,
          `${issues.itemName(item)} changed while ${item.source} was read — nothing changed; look again and choose`);
      }
      return d;
    };
    if (choice === 'take-theirs') {
      return savedFresh(id!, (d) => issues.takeTheirs(unmoved(d), itemId!, remote), (d) => [{
        kind: 'source', anchor: itemId, summary: `Took ${item.source}'s copy — ${issues.itemName(item)}`,
        data: { action: 'take-theirs', source: item.source, from: 'conflict', to: d.items[itemId!]?.sync_state ?? null },
      }]);
    }
    savedFresh(id!, (d) => issues.keepMine(unmoved(d), itemId!, remote), [{
      kind: 'source', anchor: itemId, summary: `Kept this copy over ${item.source}'s — ${issues.itemName(item)}`,
      data: { action: 'keep-mine', source: item.source, from: 'conflict' },
    }]);
    const { response, result } = await writeBack(id!, itemId!);
    return { ...response, result };
  }],

  /**
   * The link check, on demand: fetch every link the issue prints and store
   * what answered (src/server/link-check.ts). The fetches are the slow part;
   * their results are applied to a fresh read.
   */
  [/^\/api\/issues\/([^/]+)\/links\/check$/, 'POST', async (_ctx, [id]) => {
    const doc = requireIssue(id!);
    const urls = issueLinks(doc).map((l) => l.url);
    // The blocklist lookups ride along (src/server/domain-check.ts): the
    // card's one "Check" button covers both, and DNS is quick beside HTTP.
    const [results, domains] = await Promise.all([checkLinks(urls), checkDomains(emailDomains(doc))]);
    const at = new Date().toISOString();
    // No button calls this any more (links are checked as they arrive), so
    // it is the service's; the findings are summed as they stand after the save.
    return savedFresh(id!, (d) =>
      applyDomainCheck(applyLinkCheck(awake(d, 'the links were checked'), results, at), domains, at), (d) => [
      { kind: 'links', actor: 'wt-builder', summary: `Links checked — ${urls.length}: ${findingsSummary(linkFindings(d)) || 'all answered'}`, data: { links: urls.length } },
      { kind: 'links', actor: 'wt-builder', summary: `Deliverability — ${Object.keys(domains).length} domains: ${deliverabilitySummary(deliverabilityFindings(d)) || 'nothing found'}`, data: { domains: Object.keys(domains).length } },
    ]);
  }],

  /**
   * One deliverability finding in the email kept as it is (`keep: true`),
   * or asked about again (`keep: false`). Keys come from
   * src/shared/deliverability.ts; nothing in the issue changes.
   */
  [/^\/api\/issues\/([^/]+)\/deliverability\/keep$/, 'POST', async ({ body }, [id]) => {
    const b = await body();
    const key = String(b.key ?? '');
    if (!key) throw new HttpError(400, 'key is required');
    const keep = b.keep !== false;
    return savedFresh(id!, (d) => keepFinding(d, key, keep), [{
      kind: 'links',
      summary: `${keep ? 'Kept as it is' : 'Asking again'} — ${key}`, data: { action: keep ? 'keep' : 'ask-again', key },
    }]);
  }],

  /**
   * One link finding, acted on. `use` prints the check's suggestion for a
   * Pinboard item's own link (`canonical_url`); `original` goes back to the
   * bookmark's URL; `keep` leaves the link as it is and stops asking about
   * it. None of them touches `source_url` or Pinboard.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/link$/, 'POST', async ({ body }, [id, itemId]) => {
    const b = await body();
    const action = String(b.action ?? '');
    const url = String(b.url ?? '');
    const doc = requireIssue(id!);
    const item = doc.items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);
    if (action === 'keep') {
      if (!url) throw new HttpError(400, 'which link?');
      return savedFresh(id!, (d) => acceptLinks(d, [url]), [{
        kind: 'links', anchor: itemId, summary: `Kept as it is — ${url}`, data: { action: 'keep', url },
      }]);
    }
    if (item.type !== 'pinboard_link' || !item.source_url) {
      throw new HttpError(400, `${issues.itemName(item)} has no link of its own to change`);
    }
    if (action === 'original') {
      return savedFresh(id!, (d) => issues.updateItem(d, itemId!, { canonical_url: undefined }), [{
        kind: 'links', anchor: itemId, summary: `Back to the bookmark's link — ${issues.itemName(item)}`, data: { action: 'original' },
      }]);
    }
    if (action !== 'use') throw new HttpError(400, `unknown action ${action}`);
    const shown = linkUrl(item)!;
    const result = doc.link_check?.results[shown];
    const suggestion = result?.suggestion;
    if (!suggestion) throw new HttpError(409, `the link check has no suggestion for ${shown}`);
    // A suggestion stored before 2026-10-04 can drop https or name the same
    // page; the row never offers those, and neither does this.
    if (!worthSuggesting(shown, result)) throw new HttpError(409, `the link check has no suggestion worth taking for ${shown}`);
    const response = savedFresh(id!, (d) => {
      const fresh = d.items[itemId!];
      if (!fresh || linkUrl(fresh) !== shown) {
        throw new HttpError(409, `${issues.itemName(item)}'s link changed meanwhile — nothing changed; look again`);
      }
      return issues.updateItem(d, itemId!, { canonical_url: suggestion === fresh.source_url ? undefined : suggestion });
    }, [{ kind: 'links', anchor: itemId, summary: `Using ${suggestion} — ${issues.itemName(item)}`, data: { action: 'use', url: suggestion } }]);
    return response;
  }],

  /**
   * Review → Apply: one PROOF note's fix, made in place (src/shared/proof.ts).
   * The note is named by the review it came from (`review_at`) and its
   * index; its words are read from the stored review, never from the
   * client. `undo` takes the fix back — `now` back to `was` — at the spot
   * the Apply answered with, under the same checks. Anything doubtful is a
   * 409 with a plain sentence and nothing written. The edit then goes the
   * way a PATCH goes: flatten guard, updateItem, and a write-back when it
   * touched a mirrored field; a fix in the title or dek is a settings edit.
   */
  [/^\/api\/issues\/([^/]+)\/proof$/, 'POST', async ({ body }, [id]) => {
    const b = await body();
    const reviewAt = String(b.review_at ?? '');
    const index = Number(b.index);
    if (!reviewAt || !Number.isInteger(index) || index < 0) throw new HttpError(400, 'review_at and index name the note');
    const undoing = b.undo !== undefined && b.undo !== null;
    const backTo = undoing ? asSpot(b.undo) : null;
    if (undoing && !backTo) throw new HttpError(400, 'undo must be the spot the fix was applied at');

    let done: { edit: ProofEdit; from: string; to: string; name: string; field: string } | null = null;
    const response = savedFresh(id!, (d) => {
      const review = d.review as editorial.Review | undefined;
      if (!review || review.at !== reviewAt) {
        throw new HttpError(409, 'the review has been read again since — nothing changed; look at the new notes', 'proof_stale');
      }
      const note = review.notes[index];
      if (!note || note.kind !== 'PROOF' || !note.was || !note.now) {
        throw new HttpError(409, 'that note has no fix to apply — nothing changed', 'proof_none');
      }
      const [from, to] = undoing ? [note.now, note.was] : [note.was, note.now];
      const found = undoing ? findUndo(d, note, backTo!) : findProof(d, note);
      if (!found.ok) throw new HttpError(409, found.say, `proof_${found.why}`);
      const edit = editAt(d, found.spot, from, to);
      if (edit.head) {
        Object.assign(d.issue, edit.head);
        done = { edit, from, to, name: 'the issue', field: Object.keys(edit.head)[0]! };
        return d;
      }
      const item = d.items[edit.item!.id]!;
      const { patch, dropped } = issues.withoutFlattening(item, edit.item!.patch);
      if (dropped.length) {
        throw new HttpError(409, `that fix would only remove line breaks from the ${dropped.join(', ')} — nothing changed; fix it by hand`, 'proof_flatten');
      }
      done = { edit, from, to, name: issues.itemName(item), field: found.spot.field };
      return issues.updateItem(d, edit.item!.id, patch);
    }, () => {
      const { edit, from, to, name, field } = done!;
      const said = `${undoing ? 'Undid proof fix' : 'Applied proof fix'} "${from}" → "${to}"`;
      const data = { via: 'review', action: undoing ? 'undo' : 'apply', review_at: reviewAt, index, field, from, to };
      return [edit.head
        ? { kind: 'settings', anchor: 'issue', summary: `Settings — ${field}: ${said}`, data }
        : { kind: 'edit', anchor: edit.item!.id, summary: `${said} — ${name}`, data }];
    });
    const { edit } = done!;
    if (edit.head) return { ...response, applied: edit.spot };
    const itemId = edit.item!.id;
    // As a PATCH: an edit to a mirrored field is written to its source.
    if (response.issue.items[itemId]?.sync_state !== 'syncing') return { ...response, applied: edit.spot };
    const { response: written, result } = await writeBack(id!, itemId);
    return { ...written, result, applied: edit.spot };
  }],

  /**
   * Move the bookmark to the link the issue prints: Jamie's click only,
   * after "Use" set `canonical_url`. Pinboard gets a new bookmark with every
   * field of the old one and the old one is deleted (pinboard.moveBookmark);
   * then, and only then, the item's `source_url` and `source_id` follow it,
   * so write-back and the sweep find the bookmark where it now is. An item
   * with an edit Pinboard does not have yet is refused: write it first.
   *
   * The move takes over nine seconds, so it holds the item's place in its
   * write queue: an edit made meanwhile waits and is written to the bookmark
   * at its new URL. Written beside the move, it reached the old bookmark just
   * before that was deleted, and the item said synced (2026-12-24).
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/move-bookmark$/, 'POST', async (_ctx, [id, itemId]) => inWriteQueue(id!, itemId!, async () => {
    // The issue can have been put to bed while the move waited its turn.
    const item = awake(requireIssue(id!)).items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);
    if (item.source !== 'Pinboard' || !item.source_url) {
      throw new HttpError(400, `${issues.itemName(item)} is not a Pinboard bookmark`);
    }
    const from = item.source_url;
    const to = item.canonical_url;
    if (!to || to === from) throw new HttpError(409, `${issues.itemName(item)} prints the bookmark's own link — use a suggested link first`);
    if (item.sync_state !== 'synced' && item.sync_state !== 'needs_commentary') {
      throw new HttpError(409, `${issues.itemName(item)} has an edit Pinboard does not (${item.sync_state ?? 'no sync state'}) — write it back first, then move`);
    }
    let moved: pinboard.MoveResult;
    try {
      moved = await pinboard.moveBookmark(from, to);
    } catch (err) {
      store.record(id!, {
        kind: 'source', anchor: itemId, summary: `Move refused — ${issues.itemName(item)}: ${(err as Error).message}`,
        data: { action: 'move-bookmark', outcome: 'refused', from, to },
      });
      throw new HttpError(502, (err as Error).message);
    }
    // Pinboard has moved. The item follows even if Jamie edited it meanwhile:
    // its other fields are his, and the bookmark is now only at `to`.
    const response = savedFresh(id!, (d) => {
      const fresh = d.items[itemId!];
      if (!fresh) return d;
      return issues.updateItem(d, itemId!, {
        source_url: to,
        source_id: `pinboard:${moved.hash ?? to}`,
        canonical_url: undefined,
      });
    }, [{
      kind: 'source', anchor: itemId,
      summary: moved.removed
        ? `Moved the bookmark — ${from} → ${to}`
        : `Moved the bookmark — ${from} → ${to}; the old one could not be deleted, so delete it at Pinboard`,
      data: { action: 'move-bookmark', from, to, removed: moved.removed },
    }]);
    return { ...response, result: { removed: moved.removed } };
  })],

  /**
   * Move a link between Notable and Briefly. One editorial gesture with a
   * source-side half: Briefly is the `_brief` tag on the bookmark, so the
   * move adjusts the tags and immediately writes them back to Pinboard —
   * the builder and the bookmark must agree on what the link is.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/section$/, 'POST', async ({ body }, [id, itemId]) => {
    const b = await body();
    const target = b.target as 'Notable' | 'Briefly';
    if (target !== 'Notable' && target !== 'Briefly') {
      throw new HttpError(400, 'target must be Notable or Briefly');
    }
    const doc = requireIssue(id!);
    const item = doc.items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);
    if (item.type !== 'pinboard_link') {
      throw new HttpError(400, 'only links move between Notable and Briefly');
    }
    const dest = doc.nodes.find(
      (n) => n.kind === 'section' && n.label.toLowerCase() === target.toLowerCase(),
    );
    if (!dest) throw new HttpError(400, `this issue has no ${target} section`);
    // Already there: nothing to do.
    if (dest.items.includes(itemId!)) return saved(doc);

    const moved = issues.moveLinkToSection(doc, itemId!, target);
    const event: EventInput = {
      kind: 'structure', anchor: itemId, summary: `Moved to ${target} — ${issues.itemName(item)}`,
      data: { action: 'move-section', to: target },
    };

    // The move marks the item `syncing` only when the tags actually changed;
    // a `gone` bookmark moves locally and is never re-created at the source.
    if (moved.items[itemId!]?.sync_state === 'syncing') {
      // The move is saved now; the write-back's outcome lands on a fresh read.
      saved(moved, [event]);
      const { response, result } = await writeBack(id!, itemId!);
      return { ...response, result };
    }
    return saved(moved, [event]);
  }],

  /**
   * Editorial review. Two passes — proofing first, then judgement against the
   * last 8 issues. Each review replaces the last; a failure leaves the previous
   * notes in place and says so.
   */
  [/^\/api\/issues\/([^/]+)\/review$/, 'POST', async ({ body }, [id]) => {
    const b = await body();
    const doc = requireIssue(id!);

    // The judgement pass compares against what actually shipped.
    const recentIssues = store
      .listIssues()
      .filter((r) => r.doc.issue.status === 'published' && r.number < doc.issue.number)
      .slice(0, editorial.ARCHIVE_ISSUES)
      .map((r) => ({ number: r.number, rendered: render(r.doc, 'website') }));

    // What Jamie did with the last read's notes (the margin's done and
    // ignored live in the browser), and the issue as that read saw it: the
    // next read is told both, so a decided note is not raised again.
    const previous = doc.review as editorial.Review | undefined;
    const cleared = new Map<number, editorial.Cleared>();
    if (previous && b.cleared_for === previous.at && Array.isArray(b.cleared)) {
      for (const c of b.cleared as { index?: unknown; how?: unknown }[]) {
        if (Number.isInteger(c?.index) && (c.how === 'done' || c.how === 'ignored')) cleared.set(c.index as number, c.how);
      }
    }
    const previousDoc = previous?.at ? store.versionWithReview(id!, previous.at)?.doc ?? null : null;

    const started = Date.now();
    const result = await editorial.review({
      doc,
      recentIssues,
      only: b.only,
      // The review being replaced: a pass that does not run this time keeps
      // its notes from here instead of losing them.
      previous,
      previousDoc,
      cleared,
    });
    const ms = Date.now() - started;
    return {
      ...savedFresh(id!, (d) => { d.review = result; }, [{
        kind: 'review', summary: `Editorial review ran in ${took(ms)} — ${result.notes.length} ${result.notes.length === 1 ? 'note' : 'notes'}`,
        data: { review: 'editorial', ms, notes: result.notes.length, ...(b.only ? { only: b.only } : {}) },
      }]),
      review: result,
    };
  }],

  /**
   * A photo dropped on the canvas. Resized, stored on the CDN, and the fields
   * the camera recorded are seeded — all of them stay editable.
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/photo$/, 'POST', async ({ req, raw }, [id, itemId]) => {
    const doc = requireIssue(id!);
    const item = doc.items[itemId!];
    if (!item) throw new HttpError(404, `no item ${itemId}`);

    const bytes = await raw();
    if (!bytes.length) throw new HttpError(400, 'no image in the request');

    const filename = String(req.headers['x-filename'] ?? 'photo.jpg');
    const stored = await storeUpload(bytes, doc.issue.number, filename);

    // A place name reads better than coordinates in print (Jamie, 2026-09-03).
    // Best-effort: a failed geocode keeps the coordinates — true either way,
    // and the field stays editable, so a wrong name never survives review.
    const place = stored.coordinates
      ? (await geocode.placeName(stored.coordinates)) ?? stored.coordinates
      : undefined;

    // Seconds of upload and geocoding have passed: the item is re-read.
    const result = savedFresh(id!, (d) => {
      const fresh = d.items[itemId!];
      if (!fresh) throw new HttpError(404, `no item ${itemId}`);
      // The time and place are facts about the file, so a replacement photo
      // brings its own and the old photo's stop applying — a new picture under
      // last week's timestamp is wrong twice (Jamie, 2026-09-20). Jamie's words
      // — alt and caption — describe what he sees and are kept across a swap.
      const carried = fresh.media?.url ? undefined : fresh.media;
      fresh.media = {
        ...(fresh.media ?? {}),
        url: stored.url,
        // Seeded, not imposed: an empty alt is a real accessibility problem, and
        // a filename is a better starting point than nothing.
        alt: fresh.media?.alt || filename.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' '),
        timestamp: carried?.timestamp || stored.takenAt || undefined,
        location: carried?.location || place,
        // Kept beside the name: the published metadata line links the place
        // to the exact spot on the map.
        coordinates: carried?.coordinates || stored.coordinates || undefined,
      };
    }, [{ kind: 'edit', anchor: itemId, summary: `Photo uploaded — ${filename}`, data: { fields: ['media'], filename } }]);
    return { ...result, image: stored };
  }],

  /**
   * A proposed order for a link section. Never applied here — Jamie sees the
   * sequence beside the current one and applies it, or not.
   */
  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/order$/, 'POST', async (_ctx, [id, nodeId]) => {
    const doc = requireIssue(id!);
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) throw new HttpError(404, `no section ${nodeId}`);
    const w = windowOf(doc);
    const ids = node.items.filter((itemId) => {
      const item = doc.items[itemId];
      return item && item.type === 'pinboard_link' && !outOfWindow(item, w) && !heldOut(item);
    });
    const started = Date.now();
    try {
      const suggestion = await editorial.suggestOrder(doc, nodeId!, ids);
      const ms = Date.now() - started;
      store.record(id!, {
        kind: 'wand', anchor: nodeId, summary: `Wand offered an order for ${ids.length} links in ${took(ms)} — ${node.label}`,
        data: { wand: 'order', outcome: 'offered', offered: 1, ms },
      });
      return { ...suggestion, current: ids };
    } catch (err) {
      store.record(id!, {
        kind: 'wand', anchor: nodeId, summary: `Order failed: ${(err as Error).message} — ${node.label}`,
        data: { wand: 'order', outcome: 'failed', ms: Date.now() - started },
      });
      throw err;
    }
  }],

  /** Apply an order to a section — the answer to the suggestion above, or a drag. */
  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/reorder$/, 'POST', async ({ body }, [id, nodeId]) => {
    const b = await body();
    const order = Array.isArray(b.order) ? (b.order as unknown[]).map(String) : [];
    if (!order.length) throw new HttpError(400, 'order must name the items');
    const doc = requireIssue(id!);
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) throw new HttpError(404, `no section ${nodeId}`);
    const why = typeof b.why === 'string' && b.why ? b.why : undefined;
    return saved(issues.setItemOrder(doc, nodeId!, order), [{
      kind: 'structure', anchor: nodeId, summary: `Reordered ${node.label}${why ? ` — ${why}` : ''}`,
      data: { action: 'reorder', ...(why ? { via: 'wand' } : {}) },
    }]);
  }],

  /**
   * Candidate text for one item. Never written — Jamie picks or ignores.
   * The link wand also says which earlier issues carried this exact link,
   * from the local records (linked-before.ts).
   */
  [/^\/api\/issues\/([^/]+)\/items\/([^/]+)\/draft$/, 'POST', async ({ body, url }, [id, itemId]) => {
    const b = await body();
    const doc = requireIssue(id!);
    waitingGate(id!, doc, itemId!, url.searchParams.get('force') === '1');
    const item = doc.items[itemId!];
    const linked = item?.type === 'pinboard_link' && item.source_url
      ? linkedBefore(item.source_url, doc.issue, store.listIssues())
      : undefined;
    const name = itemId === 'issue' ? 'Title and dek' : item ? issues.itemName(item) : itemId!;
    const wand = itemId === 'issue' ? 'title_dek' : item?.type ?? 'unknown';
    return drafting(id!, itemId!, name, wand, (onBusy) =>
      editorial.draft({ doc, itemId: itemId!, context: b.context, linkedBefore: linked, onBusy }));
  }],

  /**
   * The Echoes section wand: echoes to append, offered for the node rather
   * than for an item. Nothing is written — the ticked ones come back through
   * POST /nodes/:id/echoes.
   */
  [/^\/api\/issues\/([^/]+)\/nodes\/([^/]+)\/echoes\/draft$/, 'POST', async ({ url }, [id, nodeId]) => {
    const doc = requireIssue(id!);
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) throw new HttpError(404, `no section ${nodeId}`);
    if (node.type !== 'echoes') throw new HttpError(400, `${node.label} does not hold echoes`);
    waitingGate(id!, doc, nodeId!, url.searchParams.get('force') === '1');
    return drafting(id!, nodeId!, node.label, 'echoes_section', (onBusy) => editorial.draft({ doc, nodeId: nodeId!, onBusy }));
  }],

  /**
   * What the draft in flight has to say while it waits ("The archive is
   * busy; trying again…"), or nothing. The editor asks while a wand spins.
   */
  [/^\/api\/issues\/([^/]+)\/drafting$/, 'GET', async (_ctx, [id]) => ({ drafting: draftSays.get(id!) ?? null })],

  // ── sharing a published issue (docs/share-plan.md) ──────────────────────
  // Shares live in their own table, so these
  // routes pass guardBed: put to bed freezes the issue, and sharing is what
  // happens after it, this week or a year later.

  /** Every share, newest first: what the MCP's list_shares reads. */
  [/^\/api\/shares$/, 'GET', async () => ({ shares: store.listShares() })],

  [/^\/api\/issues\/([^/]+)\/shares$/, 'GET', async (_ctx, [id]) => {
    requireIssue(id!);
    return { shares: store.listShares(id!) };
  }],

  /** A new share: a draft holding the contents template (src/shared/shares.ts); a blog post also its title. */
  [/^\/api\/issues\/([^/]+)\/shares$/, 'POST', async ({ body }, [id]) => {
    const b = await body();
    const doc = requireIssue(id!);
    const destination = b.destination as ShareDestination;
    if (!DESTINATIONS.includes(destination)) throw new HttpError(400, `share to ${DESTINATIONS.join(' or ')}`);
    if (doc.issue.status !== 'published') {
      throw new HttpError(409, `WT${doc.issue.number} has not gone out yet — its page is not there to share`);
    }
    // A blog post is titled as the email was ("WT352 — …"), for Jamie to keep or change.
    const share = store.createShare(id!, destination, startingText(doc, destination), destination === 'blog' ? subjectFor(doc) : undefined);
    store.record(id!, { kind: 'share', summary: `Share started — ${DESTINATION_NAME[destination]}`, data: { destination } });
    return { share, shares: store.listShares(id!) };
  }],

  /** The words. A share that went is the record, and stays as it went. */
  [/^\/api\/issues\/([^/]+)\/shares\/(\d+)$/, 'PATCH', async ({ body }, [id, sid]) => {
    const b = await body();
    const share = requireDraftShare(id!, sid!, 'edited');
    const patch: { title?: string; text?: string } = {};
    if (typeof b.text === 'string') patch.text = b.text;
    if (typeof b.title === 'string' && share.destination === 'blog') patch.title = b.title;
    return { share: store.updateShare(share.id, patch), shares: store.listShares(id!) };
  }],

  [/^\/api\/issues\/([^/]+)\/shares\/(\d+)$/, 'DELETE', async (_ctx, [id, sid]) => {
    const share = requireDraftShare(id!, sid!, 'deleted');
    store.deleteShare(share.id);
    store.record(id!, { kind: 'share', summary: `Share deleted — ${DESTINATION_NAME[share.destination]}, never shared`, data: { destination: share.destination, action: 'delete' } });
    return { shares: store.listShares(id!) };
  }],

  /**
   * LinkedIn: Jamie posted it himself. The post's URL is the evidence when he
   * pastes it back; none is fine. Any link is taken as given: the long
   * /posts/ address, or the lnkd.in short link that LinkedIn's "Link to this
   * post" hands out (WT354). A short link is never followed to resolve it.
   */
  [/^\/api\/issues\/([^/]+)\/shares\/(\d+)\/shared$/, 'POST', async ({ body }, [id, sid]) => {
    const b = await body();
    const share = requireDraftShare(id!, sid!, 'marked shared');
    if (share.destination !== 'linkedin') throw new HttpError(400, 'a blog post is shared by posting it');
    const url = typeof b.url === 'string' ? b.url.trim() : '';
    if (url && !/^https?:\/\/\S+$/i.test(url)) throw new HttpError(400, `"${url.slice(0, 80)}" is not a link`);
    store.record(id!, { kind: 'share', summary: `Shared to LinkedIn${url ? ` — ${url}` : ''}`, data: { destination: 'linkedin', action: 'shared' } });
    return {
      share: store.updateShare(share.id, { state: 'shared', shared_at: new Date().toISOString(), ...(url ? { url } : {}) }),
      shares: store.listShares(id!),
    };
  }],

  /**
   * The blog post: made on micro.blog through Micropub, under Weekly Thing.
   * The post's URL is recorded, which is what keeps it out of the next
   * issue's sweep; once posted the share is done, so a second post is a new
   * share, on purpose.
   */
  [/^\/api\/issues\/([^/]+)\/shares\/(\d+)\/post$/, 'POST', async (_ctx, [id, sid]) => {
    const share = requireDraftShare(id!, sid!, 'posted');
    if (share.destination !== 'blog') throw new HttpError(400, 'only a blog post is posted from here');
    if (!share.text.trim()) throw new HttpError(400, 'the post has no words yet');
    if (sharesPosting.has(share.id)) throw new HttpError(409, 'this blog post is already being posted');
    sharesPosting.add(share.id);
    try {
      // An earlier try can have made the post and lost the answer. So look
      // for it first: the same words, since this share was started, under no
      // other share. Finding it finishes this one without a second post.
      const post = { title: share.title, content: share.text, category: ['Weekly Thing'] };
      const url = await microblog.findPost(post, share.created_at, store.sharedBlogUrls()) ?? await microblog.createPost(post);
      store.record(id!, { kind: 'share', summary: `Blog post published — ${url}`, data: { destination: 'blog', action: 'published' } });
      return {
        share: store.updateShare(share.id, { state: 'shared', shared_at: new Date().toISOString(), url }),
        shares: store.listShares(id!),
      };
    } catch (err) {
      store.record(id!, { kind: 'share', actor: 'wt-builder', summary: `Blog post failed — ${String((err as Error).message).slice(0, 200)}`, data: { destination: 'blog', outcome: 'failed' } });
      throw new HttpError(502, (err as Error).message);
    } finally {
      sharesPosting.delete(share.id);
    }
  }],

  /** What the website handoff would change, changing nothing. */
  [/^\/api\/issues\/([^/]+)\/send\/website\/preview$/, 'GET', async (_ctx, [id]) => {
    const doc = requireIssue(id!);
    const files = siteInputs(doc, websiteOptions(doc));
    const result = await githubRepo.diff(files, { branch: config.websiteBranch });
    return { repo: config.websiteRepo, ...result, files: files.map((f) => f.path) };
  }],

  /** Copy every remote image onto the CDN, resized. Safe to run repeatedly. */
  [/^\/api\/issues\/([^/]+)\/images\/rehost$/, 'POST', async (_ctx, [id]) => {
    const { report, mapping } = await rehostIssueImages(requireIssue(id!));
    return { ...savedFresh(id!, (d) => applyRehost(d, mapping), [{ kind: 'send', summary: 'Images rehosted to the CDN', data: { action: 'rehost' } }]), report };
  }],

  /**
   * Send, per destination. A failed send stops at its own leg and can be
   * resumed; the other legs are untouched (docs/publishing-lifecycle.md).
   *
   * This dispatch has been severed once before — a QA-fix commit reverted it
   * to a Buttondown-only guard while the client still offered every leg.
   * tests/routes.test.ts exercises it over HTTP so that cannot happen quietly.
   */
  /**
   * How long the issue took, from its event log, beside the issue before it
   * that was made in WT Builder, and what shipped in WT Builder between the
   * two — so a feature's effect on the time can be seen (Jamie, WT351).
   */
  [/^\/api\/issues\/([^/]+)\/timing$/, 'GET', async (_ctx, [id]) => {
    const doc = requireIssue(id!);
    const timing = timingOf(id!)!;
    const prevRow = store.listIssues()
      .filter((r) => r.number < doc.issue.number && !r.doc.issue.imported)
      .sort((a, b) => b.number - a.number)[0];
    const previous = prevRow ? { number: prevRow.number, timing: timingOf(prevRow.id)! } : null;
    const since = previous?.timing.publishedAt;
    // Up to when this issue went out: what it was made with, fixes made
    // during the build included.
    const until = timing.publishedAt ?? new Date().toISOString();
    const shipped = since ? await shippedBetween(since, until) : [];
    return { timing, previous, shipped };
  }],

  /**
   * The Stats view's other cards (src/server/issue-stats.ts): what this
   * issue holds, and every issue since WT1 measured the same way, so it
   * can be set among them.
   */
  [/^\/api\/issues\/([^/]+)\/stats$/, 'GET', async (_ctx, [id]) => {
    requireIssue(id!);
    const rows = store.listIssues();
    const row = rows.find((r) => r.id === id)!;
    const built = (r: { id: string }) => {
      const t = timingOf(r.id);
      return t && t.actions ? t.activeMs + t.after.ms : undefined;
    };
    return { content: contentStats(row, rows), across: acrossIssues(rows, built) };
  }],

  /**
   * Put to bed, or wake. Putting to bed is for a published issue — both
   * reader-facing legs out — and is Jamie's click, never automatic: WT350
   * needed fixes and re-sends after publishing.
   */
  [/^\/api\/issues\/([^/]+)\/bed$/, 'POST', async ({ body }, [id]) => {
    const b = await body();
    const doc = requireIssue(id!);
    const asleep = b.asleep !== false;
    if (asleep && doc.issue.status !== 'published') {
      throw new HttpError(400, 'only a published issue can be put to bed — send the website and Buttondown first');
    }
    return savedFresh(id!, (d) => {
      if (asleep) d.issue.put_to_bed_at = new Date().toISOString();
      else delete d.issue.put_to_bed_at;
    }, [{ kind: 'issue', summary: asleep ? `Put to bed — WT${doc.issue.number}` : `Woken — WT${doc.issue.number}`, data: { action: asleep ? 'bed' : 'wake' } }]);
  }],

  /**
   * The podcast gate. `review` has a model read the spoken script and report
   * what will sound wrong; `approve` records Jamie's go-ahead for the script
   * that was read. Both are tied to the script's hash, so an edit after the
   * review shows as a changed script, not a stale approval.
   */
  [/^\/api\/issues\/([^/]+)\/script\/(review|approve)$/, 'POST', async (_ctx, [id, action]) => {
    const doc = requireIssue(id!);
    const blocks = audioScript(doc);
    const hash = scriptHash(blocks);
    if (action === 'approve') {
      const current = doc.script_review;
      if (!current || current.script_hash !== hash) throw new HttpError(409, 'the script has changed since it was read — read it again first');
      return savedFresh(id!, (d) => { d.script_review = { ...current, approved_at: new Date().toISOString() }; });
    }
    // The mechanical lint reads first and cannot miss what it looks for (a
    // stray ")", a URL, markup, an emoji); the model listens for the rest.
    // Each finding names the item it is in, when the block speaks one.
    const lint = lintScript(blocks);
    const joined = joinScriptReview(lint, await editorial.reviewScript(blocks));
    const r = {
      ...joined,
      findings: joined.findings.map((f) => {
        const b = blocks[f.block];
        const item = b?.itemId ? doc.items[b.itemId] : undefined;
        const node = b?.nodeId ? doc.nodes.find((nd) => nd.id === b.nodeId) : undefined;
        if (item) return { ...f, anchor: b!.itemId!, where: issues.itemName(item) };
        if (node) return { ...f, anchor: node.id, where: String(node.label) };
        return f;
      }),
    };
    return savedFresh(id!, (d) => {
      d.script_review = { at: new Date().toISOString(), script_hash: hash, verdict: r.verdict, summary: r.summary, findings: r.findings };
    }, [{
      kind: 'review', summary: `Script read — ${r.verdict === 'ready' ? 'ready' : `${r.findings.length} to look at`}`,
      data: { review: 'script', verdict: r.verdict, findings: r.findings.length },
    }]);
  }],

  /**
   * Verify a leg again, on demand. Returns at once with the leg marked
   * `running`; the result lands on the issue when the checks finish.
   */
  [/^\/api\/issues\/([^/]+)\/verify\/([a-z]+)$/, 'POST', async (_ctx, [id, dest]) => {
    const destination = dest as Destination;
    if (!verifierFor(destination)) throw new HttpError(400, `${destination} has no verification`);
    const doc = requireIssue(id!);
    if (doc.sends?.[destination]?.status !== 'sent') throw new HttpError(400, `${destination} has not been sent`);
    void runVerify(id!, destination, false, false, true).catch(() => { /* recorded inside */ });
    return { issue: store.getIssue(id!)?.doc };
  }],

  [/^\/api\/issues\/([^/]+)\/send\/([a-z]+)$/, 'POST', async ({ url }, [id, dest]) => {
    const destination = dest as Destination;
    const force = url.searchParams.get('force') === '1';
    if (destination === 'website') {
      const out = await loggedSend(id!, 'website', () => sendWebsite(id!, force));
      verifyAfterSend(id!, 'website');
      return out;
    }
    if (destination === 'podcast') {
      const out = await loggedSend(id!, 'podcast', () => sendPodcast(id!, force));
      verifyAfterSend(id!, 'podcast');
      return out;
    }
    if (destination === 'archive') {
      const out = await loggedSend(id!, 'archive', () => sendArchive(id!, force));
      verifyAfterSend(id!, 'archive');
      return out;
    }
    if (destination !== 'buttondown') {
      throw new HttpError(400, `unknown destination ${destination}`);
    }
    await linksGate(id!, 'buttondown', force);
    await domainsGate(id!, force);
    const before = requireIssue(id!);
    guardInFlight(before, 'buttondown');
    // The draft this leg made last, read through any failed or cut-off
    // attempt since: a retry updates it and never creates a second draft
    // (review 2026-09-27 §2.1).
    const previous = before.sends?.buttondown;
    let draftId = emailOf(previous).id;
    const release = claimLeg(id!, destination, { external_id: draftId });
    // Set back exactly as it was when Buttondown's answer refuses the send.
    // Only this leg's record is written, and the claim keeps every other
    // writer of it out while the status is read.
    // The leg is untouched, but the refusal is logged, so `npm run watch`
    // shows why nothing happened.
    const refuse = (message: string, code?: string): never => {
      store.recordSend(id!, destination, previous ?? { status: 'none' });
      store.record(id!, { kind: 'send', summary: `Send refused — buttondown: ${message}`, data: { dest: 'buttondown', outcome: 'refused' } });
      throw new Refusal(409, message, code);
    };
    // Buttondown's status when an update went past "not a draft" on purpose.
    let overrode: string | undefined;
    try {
      // What the email is now, before anything is changed. A draft is edited;
      // anything else is refused unless the request says `?force=1` (Jamie,
      // 2026-09-29: nothing in their own tool they cannot override). A PATCH
      // while Buttondown is delivering it races the delivery, and one after
      // it has gone rewrites only Buttondown's copy — the archive is not
      // hosted there (review 2026-09-27 §8 #7). The card says which, and asks.
      // The PATCH carries subject and body only, never a status, so no
      // override schedules or sends anything.
      let email = draftId ? await emailIfThere(draftId) : undefined;
      // The draft on record is gone: deleted in Buttondown, so there is
      // nothing to update, and holding on to its id would fail every send of
      // this leg from here on.
      const gone = Boolean(draftId) && !email;
      if (gone) {
        store.record(id!, { kind: 'send', actor: 'wt-builder', summary: 'The draft was deleted in Buttondown; this send makes a new one', data: { dest: 'buttondown', action: 'draft-gone' } });
        draftId = undefined;
      }
      // An attempt that ended without a draft on record may still have made
      // one: the answer to the create was lost, or the restart came before
      // the save. Look before making another.
      if (!draftId && (gone || (previous && previous.status !== 'none'))) {
        draftId = await buttondown.findDraft(before.issue.number);
        if (draftId) {
          email = { subject: '', body: '', status: 'draft' };
          store.record(id!, { kind: 'send', actor: 'wt-builder', summary: `Found WT${before.issue.number}'s draft on Buttondown from an earlier attempt; updating it`, data: { dest: 'buttondown', action: 'draft-found' } });
        }
      }
      if (email) {
        // The card's ask said what an update does for the status it knew.
        // One that has moved since (a draft scheduled, a schedule now going
        // out) was never shown, so it is refused once and then said.
        const shown = before.verify?.buttondown?.remote_status;
        if (email.status !== 'draft' && force && shown === email.status) {
          overrode = email.status || 'unknown';
          store.record(id!, { kind: 'send', summary: `Override — buttondown: the email is "${overrode}", not a draft; updating it anyway`, data: { dest: 'buttondown', override: 'not_draft', status: overrode } });
        } else if (email.status !== 'draft') {
          const status = email.status || 'unknown';
          // What Buttondown just said is recorded where the card reads it, so
          // the card drops its action now, even when the last check predates
          // remote_status (WT350, WT351) or never ran. recordVerify, not a
          // document save: a fresh read with no await and no revision, so a
          // refused click never pushes a real edit out of the history. With
          // no check behind it, only that fact is recorded — never a pass —
          // and the real check is started once the leg is set back.
          const checked = store.getIssue(id!)?.doc.verify?.buttondown;
          store.recordVerify(id!, 'buttondown', checked
            ? { ...checked, remote_status: status }
            : refusedNotDraft(new Date().toISOString(), status));
          if (!checked) setImmediate(() => verifyAfterSend(id!, 'buttondown'));
          refuse(`WT${before.issue.number}'s email is no longer a draft on Buttondown (it is "${status}"), so it can't be edited safely — nothing was changed.`, 'not_draft');
        }
      }
      store.record(id!, { kind: 'send', summary: 'Send started — buttondown', data: { dest: 'buttondown', action: 'start' } });
      const started = Date.now();
      // Rehost first: the email is where image weight actually hurts, and the
      // rewritten URLs must be in the document before the body is rendered.
      const { report: images, mapping } = await rehostIssueImages(requireIssue(id!));
      const doc = savedFresh(id!, (d) => applyRehost(d, mapping)).issue;
      // The email's subject is the issue's, "WT350 — Title", not the bare title,
      // with any template tag in it broken the way the body's are.
      const subject = emailSubject(doc);
      const body = renderEmail(doc);
      const draft = draftId
        ? await buttondown.updateDraft(draftId, subject, body)
        : await buttondown.createDraft(subject, body);
      // Kept from here on even if recording the send fails below.
      draftId = draft.id;
      const state: SendState = {
        status: 'sent',
        at: new Date().toISOString(),
        external_id: draft.id,
        url: draft.url,
        edit_url: draft.edit_url,
      };
      const row = store.recordSend(id!, destination, state);
      await announceIssueLeg(id!, destination, state);
      // What WT Builder did, not what the email is now: it saves a draft and
      // leaves scheduling to Buttondown, where Jamie may schedule it a minute
      // later. "(draft, never scheduled)" read as the email's state and was
      // taken for it (WT353, 2026-10-10); the verification says the state.
      const ms = Date.now() - started;
      store.record(id!, {
        kind: 'send', actor: 'wt-builder',
        summary: overrode
          ? `Send finished in ${took(ms)} — buttondown (updated while "${overrode}", by override; status unchanged)`
          : `Send finished in ${took(ms)} — buttondown: saved as a draft; scheduling it is Buttondown's`,
        data: { dest: 'buttondown', outcome: 'finished', ms, ...(overrode ? { override: overrode } : {}) },
      });
      verifyAfterSend(id!, 'buttondown');
      return { issue: row?.doc, send: state, images };
    } catch (err) {
      if (err instanceof Refusal) throw err;
      const state: SendState = {
        status: 'failed',
        at: new Date().toISOString(),
        error: (err as Error).message,
        external_id: draftId,
      };
      store.recordSend(id!, destination, state);
      store.record(id!, { kind: 'send', actor: 'wt-builder', summary: `Send failed — buttondown: ${state.error}`, data: { dest: 'buttondown', outcome: 'failed' } });
      throw new HttpError(502, state.error!);
    } finally {
      release();
    }
  }],

  // Another Thing, the podcast: its own routes under /api/episodes
  // (src/server/podcast/routes.ts).
  ...podcastRoutes,
];


// ── send legs ─────────────────────────────────────────────────────────────

/**
 * The email's id and archive URL as the page and the archive record them:
 * from Buttondown's last good send, so a failing update does not drop them,
 * and read as the Buttondown retry reads them (`emailOf`).
 */
function emailRecord(doc: IssueDoc): { buttondownId?: string; absoluteUrl?: string } {
  const email = emailOf(doc.sends?.buttondown);
  return { buttondownId: email.id, absoluteUrl: email.url };
}

/**
 * What the page embeds besides the issue. The audio is the podcast's last
 * good send: a failed re-render must not take the episode off the page and
 * out of the feed (review 2026-09-27 §2.1).
 */
function websiteOptions(doc: IssueDoc) {
  return {
    ...emailRecord(doc),
    audio: lastSent(doc.sends?.podcast)?.audio as never,
  };
}

/** Why the website cannot embed an episode yet, saying what the podcast leg actually did. */
function noAudioYet(podcast: SendState | undefined): string {
  const escape = 'Send the podcast first, or commit without audio: the card’s "Commit without audio…" (?force=1).';
  if (lastSent(podcast)) {
    return `the podcast leg's last send recorded no audio reference for the page. ${escape}`;
  }
  if (podcast?.status === 'failed') {
    return `the podcast leg ran and failed, so there is no audio to embed yet (${podcast.error ?? 'no error recorded'}). ${escape}`;
  }
  if (podcast?.status === 'sending') {
    return 'the podcast leg is still sending — the page embeds its audio, so wait for it to finish.';
  }
  return `the podcast leg has not run — its audio reference belongs in the page. ${escape}`;
}

/**
 * The pre-send link check (plan 2026-10-01 §3): links not checked yet are
 * fetched now, then a dead link Jamie has not kept stops the leg with
 * `dead_links`. The check is recorded first, so the card's next click reads
 * it and offers "Send anyway…" with a confirm; `?force=1` sends and records
 * the dead links as kept, so a later re-send does not ask again. Runs before
 * the leg's guards and claim: nothing about the leg changes on a refusal.
 */
/**
 * A wand on a section that is waiting on its inputs (src/shared/dependencies.ts):
 * warn, don't block. Refused with what it waits on unless `?force=1`, which
 * drafts and logs the override. The editor asks before it sends either. The
 * title wand's anchor is `issue`, and Title is the only pill there that waits.
 */
function waitingGate(id: string, doc: IssueDoc, anchor: string, force: boolean): void {
  const unit = issues.readiness(doc).units.find((u) => u.anchor === anchor && u.state === 'waiting');
  if (!unit?.waiting_on) return;
  const on = waitingSummary(unit.waiting_on);
  if (!force) {
    throw new HttpError(409, `${unit.title} is waiting on ${on}. Finish ${unit.waiting_on.length === 1 ? 'it' : 'them'} first, or draft anyway.`, 'waiting');
  }
  store.record(id, { kind: 'wand', anchor, data: { override: 'waiting' }, summary: `Override — drafted ${unit.title} before ${unit.waiting_on.map((w) => w.name).join(', ')} ${unit.waiting_on.length === 1 ? 'was' : 'were'} done` });
}

/** The email Buttondown holds under this id, or nothing when it was deleted there. */
async function emailIfThere(emailId: string) {
  try {
    const email = await buttondown.getEmail(emailId);
    return email.status === 'deleted' ? undefined : email;
  } catch (err) {
    if (err instanceof buttondown.ButtondownError && err.status === 404) return undefined;
    throw err;
  }
}

async function linksGate(id: string, destination: Destination, force: boolean): Promise<void> {
  // Never fetched, and any link called dead only because its host did not
  // resolve: a resolver that dropped for a minute while the links arrived
  // says that of every one of them, so they are asked once more before the
  // leg refuses. A 404 or a 410 is the site's own word and is not asked again.
  const before = linkFindings(requireIssue(id));
  const pending = [
    ...before.pending.map((l) => l.url),
    ...before.unaccepted.filter((l) => unresolved(l.result)).map((l) => l.url),
  ];
  if (pending.length) {
    const results = await checkLinks(pending);
    savedFresh(id, (d) => applyLinkCheck(d, results, new Date().toISOString()));
  }
  const dead = linkFindings(requireIssue(id)).unaccepted.map((l) => l.url);
  if (!dead.length) return;
  // Force passes what the issue already said when it was asked for. A link
  // this very send found dead was in no confirm, so it is refused and shown.
  const shown = new Set(before.unaccepted.map((l) => l.url));
  if (!force || dead.some((url) => !shown.has(url))) {
    const message = `${dead.length} dead link${dead.length === 1 ? '' : 's'} in the issue: ${dead.slice(0, 3).join(', ')}${dead.length > 3 ? ', …' : ''}. Fix ${dead.length === 1 ? 'it' : 'them'} in the inspector, keep ${dead.length === 1 ? 'it' : 'them'}, or send anyway.`;
    store.record(id, { kind: 'send', summary: `Send refused — ${destination}: ${message}`, data: { dest: destination, outcome: 'refused' } });
    throw new Refusal(409, message, 'dead_links');
  }
  savedFresh(id, (d) => acceptLinks(d, dead));
  store.record(id, { kind: 'send', summary: `Override — ${destination}: sent with ${dead.length} dead link${dead.length === 1 ? '' : 's'}`, data: { dest: destination, override: 'dead_links', count: dead.length } });
}

/**
 * Commit the generated 11ty inputs to the render surface as one commit. The
 * site builds and deploys from there; nothing here touches the live site.
 */
/**
 * The pre-send blocklist check (2026-10-01): every domain the email prints
 * is looked up again now — lists change by the hour, and the last check may
 * be days old — and a listed domain Jamie has not sent before stops the
 * email leg with `listed_domains`. `?force=1` sends and records them as
 * accepted. A domain no list answered for never stops it: it is said on
 * the card, not counted. The email only — a blocklist is a mail filter's.
 */
async function domainsGate(id: string, force: boolean): Promise<void> {
  const shown = new Set(deliverabilityFindings(requireIssue(id)).unaccepted.map((d) => d.domain));
  const results = await checkDomains(emailDomains(requireIssue(id)));
  if (domainCheckChanged(requireIssue(id), results)) {
    savedFresh(id, (d) => applyDomainCheck(d, results, new Date().toISOString()));
  }
  const listed = deliverabilityFindings(requireIssue(id)).unaccepted;
  if (!listed.length) return;
  const names = listed.map((d) => `${d.domain} (${(d.result?.lists ?? []).join('; ')})`);
  // As for a dead link: force passes only a listing the issue already said.
  if (!force || listed.some((d) => !shown.has(d.domain))) {
    const message = `${listed.length} domain${listed.length === 1 ? '' : 's'} in the email ${listed.length === 1 ? 'is' : 'are'} on a spam blocklist: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''}. Filters may send the whole issue to spam. Remove the link, or send anyway.`;
    store.record(id, { kind: 'send', summary: `Send refused — buttondown: ${message}`, data: { dest: 'buttondown', outcome: 'refused' } });
    throw new Refusal(409, message, 'listed_domains');
  }
  savedFresh(id, (d) => acceptDomains(d, listed.map((x) => x.domain)));
  store.record(id, { kind: 'send', summary: `Override — buttondown: sent with ${names.join(', ')} on a blocklist`, data: { dest: 'buttondown', override: 'blocklist', domains: names } });
}

async function sendWebsite(id: string, force = false) {
  await linksGate(id, 'website', force);
  const doc = requireIssue(id);
  guardInFlight(doc, 'website');
  // The website page embeds the podcast's audio reference; committed without
  // it, the issue ships to readers with no episode and a green SENT. The
  // client says the podcast should run first — this makes it true. The gate
  // is "an audio reference is recorded", not the podcast's status: a failed
  // re-render leaves the last episode on the CDN and in last_sent, and the
  // page keeps embedding it (review 2026-09-27 §2.1). `?force=1` commits
  // without it: the card's "Commit without audio…" asks first (2026-09-29).
  const noAudio = !recordedAudioUrl(doc.sends);
  if (noAudio && !force) {
    throw new HttpError(409, noAudioYet(doc.sends?.podcast));
  }
  const release = claimLeg(id, 'website');
  if (noAudio) store.record(id, { kind: 'send', summary: 'Override — website: committed with no podcast audio', data: { dest: 'website', override: 'no_audio' } });
  try {
    // The page must not hotlink: every image the issue references is on the CDN
    // before the page is rendered (content-addressed; a second run is free).
    // The page renders from the copy the rehost map was saved to, as the
    // Buttondown leg does: rendering the copy read before the rehost shipped
    // every new Journal photo as the original (review 2026-09-27 §2.2).
    const { mapping } = await rehostIssueImages(requireIssue(id));
    const fresh = savedFresh(id, (d) => applyRehost(d, mapping)).issue;
    // The commit is this issue's page alone. The site derives its index from
    // the pages (2026-09-29), so nothing here is shared with another writer:
    // no index to merge against what someone else committed meanwhile, and
    // nothing a lost ref race could overwrite.
    const result = await githubRepo.putTree(
      siteInputs(fresh, websiteOptions(fresh)),
      `Add issue ${fresh.issue.number} from WT Builder`,
      { branch: config.websiteBranch },
    );
    const state: SendState = {
      status: 'sent',
      at: new Date().toISOString(),
      external_id: result.sha,
      url: `https://github.com/${config.websiteRepo}/commit/${result.sha}`,
      // Nothing to commit: the page is still waiting on the last commit's deploy.
      committed_at: result.committed ? result.committed_at : lastSent(doc.sends?.website)?.committed_at,
    };
    const row = store.recordSend(id, 'website', state);
    await announceIssueLeg(id, 'website', state);

    return { issue: row?.doc, send: state, changed: result.changed, committed: result.committed };
  } catch (err) {
    const state: SendState = {
      status: 'failed',
      at: new Date().toISOString(),
      error: (err as Error).message,
    };
    store.recordSend(id, 'website', state);
    throw new HttpError(502, state.error!);
  } finally {
    release();
  }
}

/**
 * The podcast speaks only the script Jamie approved: the review and the
 * approval are tied to the script's hash, and the server holds the leg to
 * them as the Send view does, so a request that skips the view cannot
 * synthesize an unread script (review 2026-09-27, appendix: Audio). A
 * podcast that has ever gone out re-synthesizes without asking again, as
 * the view allows — a failed re-send included (`lastSent`): Jamie wants as
 * few forced steps in their own tool as can be (2026-09-29). Why it is held,
 * or nothing: `?force=1` sends it anyway, and the card's "Send without
 * approval…" asks first (Jamie, 2026-09-29: nothing they cannot override).
 */
function scriptUnapproved(doc: IssueDoc): string | undefined {
  if (lastSent(doc.sends?.podcast)) return undefined;
  const review = doc.script_review;
  if (!review?.approved_at) return 'the podcast script has not been approved — read it and approve it first';
  if (review.script_hash !== scriptHash(audioScript(doc))) {
    return 'the script has changed since it was approved — read it again and approve it first';
  }
  return undefined;
}

/**
 * Render the script, synthesize it, and upload the mp3 to the CDN. The website
 * publishes the reference; the file lives only on the CDN.
 */
async function sendPodcast(id: string, force = false) {
  const doc = requireIssue(id);
  guardInFlight(doc, 'podcast');
  const unapproved = scriptUnapproved(doc);
  if (unapproved && !force) throw new HttpError(409, unapproved);
  const release = claimLeg(id, 'podcast');
  if (unapproved) store.record(id, { kind: 'send', summary: `Override — podcast: synthesized without approval (${unapproved.split(' — ')[0]})`, data: { dest: 'podcast', override: 'unapproved' } });
  try {
    // Blocks, not a flat script: each is synthesized in its speaker's voice
    // and placed with the pause its boundary calls for.
    const started_at = new Date().toISOString();
    let current = '';
    const result = await audio.renderAudio(audio.episodeOf(doc), audioScript(doc), {
      onProgress: (p) => {
        const step_at = p.step === current ? legProgress.get(id)?.step_at ?? started_at : new Date().toISOString();
        current = p.step;
        legProgress.set(id, { ...p, started_at, step_at });
      },
    });
    const state: SendState = {
      status: 'sent',
      at: new Date().toISOString(),
      external_id: result.url,
      url: result.url,
      audio: {
        audio_url: result.url,
        audio_duration_seconds: result.durationSeconds,
        audio_byte_size: result.bytes,
        audio_voice: result.voice,
        audio_chapters_url: result.chaptersUrl,
        audio_transcript_url: result.transcriptUrl,
        audio_chapters: result.chapters,
      },
    };
    const row = store.recordSend(id, 'podcast', state);
    await announceIssueLeg(id, 'podcast', state);
    return { issue: row?.doc, send: state, pieces: result.pieces, synthesized: result.synthesized, cover: result.coverSource };
  } catch (err) {
    const state: SendState = {
      status: 'failed',
      at: new Date().toISOString(),
      error: (err as Error).message,
    };
    store.recordSend(id, 'podcast', state);
    throw new HttpError(502, state.error!);
  } finally {
    legProgress.delete(id);
    release();
  }
}

/**
 * Tell the archive the issue is out. The library (librarian-thing) holds its
 * own copy of every issue, pulled from weekly.thingelstad.com, the source of
 * authority, so this leg carries no text: a `repository_dispatch` asks the
 * library round to pull weekly's archive pages now and to build this issue's
 * corpus, which ends the corpus's Friday and Saturday hold (librarian-thing
 * `pipeline/library/README.md`). Not publishing (docs/decisions.md): it runs
 * after the issue is out and never gates it, and a failure leaves the issue
 * published and Thingy behind until the next morning's round pulls it anyway.
 */
async function sendArchive(id: string, force = false) {
  const doc = requireIssue(id);
  guardInFlight(doc, 'archive');
  // The round pulls the page the website leg committed. Before that there is
  // no page, and the round fails saying so; asked anyway, it is an override.
  const website = lastSent(doc.sends?.website);
  if (!website && !force) {
    throw new HttpError(409, 'the website leg has not sent: the library pulls the issue from weekly.thingelstad.com, so the archive goes after it. Sending now (?force=1) starts a round that finds no page.');
  }
  const release = claimLeg(id, 'archive');
  if (!website) store.record(id, { kind: 'send', summary: 'Override — archive: asked before the website leg sent', data: { dest: 'archive', override: 'no-website' } });
  try {
    // GitHub answers a dispatch with no body, so the receipt is the event
    // and the page where its round runs.
    const state: SendState = {
      status: 'sent',
      at: new Date().toISOString(),
      external_id: `issue-sent ${doc.issue.number}`,
      url: `https://github.com/${config.archiveRepo}/actions/workflows/library-round.yml`,
    };
    state.external_id = await deliverArchiveTrigger(config.archiveTrigger, doc.issue.number, {
      dispatch: () => githubRepo.dispatch('issue-sent', { issue: doc.issue.number }, { repo: config.archiveRepo }),
      publish: () => announce(issuePublished(requireIssue(id), 'archive', state), () => {
        store.record(id, { kind: 'send', actor: 'wt-builder', summary: 'Archive trigger was not acknowledged by the publishing bus', data: { dest: 'archive', outcome: 'announce-failed' } });
      }),
    });
    const row = store.recordSend(id, 'archive', state);
    if (config.archiveTrigger !== 'bus') await announceIssueLeg(id, 'archive', state);
    return { issue: row?.doc, send: state };
  } catch (err) {
    const state: SendState = {
      status: 'failed',
      at: new Date().toISOString(),
      error: (err as Error).message,
    };
    store.recordSend(id, 'archive', state);
    throw new HttpError(502, state.error!);
  } finally {
    release();
  }
}

// ── static client ─────────────────────────────────────────────────────────

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
};

async function serveStatic(url: URL, res: ServerResponse): Promise<boolean> {
  if (!existsSync(DIST)) return false;
  const rel = normalize(decodePath(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(DIST, rel);
  if (!file.startsWith(DIST)) return false;
  // A built asset that is not here is from another build: an open tab after
  // a deploy asks for its old chunks. It is a 404, not the shell, which a
  // lazy import used to parse as JavaScript (review 2026-09-27 §2.4).
  if (rel.startsWith('/assets/') && !existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('Not found: this asset belongs to another build of WT Builder. Reload the page.');
    return true;
  }
  if (!existsSync(file) || rel === '/' || rel === '\\') file = join(DIST, 'index.html');
  if (!existsSync(file)) return false;
  const data = await readFile(file);
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
  res.end(data);
  return true;
}

// ── server ────────────────────────────────────────────────────────────────

/** The port this server is listening on: config.port as the service, 0→any in tests. */
function listeningPort(): number {
  const addr = server.address();
  return addr && typeof addr === 'object' ? addr.port : config.port;
}

/**
 * The edge, beside guardBed and before routing (edge.ts): a request
 * addressed to a name that is not this service is a 421, whatever its
 * method, and a write from another site is a 403. Every 403 and 421 is
 * logged with the value refused, so a proxy the lists do not know shows up
 * in the service log.
 */
function guardEdge(req: IncomingMessage, method: string, pathname: string): void {
  const port = listeningPort();
  const misdirected = edge.hostRefusal(req.headers, edge.allowedHosts(port, config.allowedHosts));
  if (misdirected) {
    log.warn(`[edge] 421 ${method} ${pathname}: ${misdirected}`);
    throw new HttpError(421, misdirected);
  }
  const refusal = edge.crossSiteRefusal(method, req.headers, edge.allowedOrigins(port), config.allowedOrigins);
  if (refusal) {
    log.warn(`[edge] 403 ${method} ${pathname}: ${refusal}`);
    throw new HttpError(403, refusal);
  }
}

/**
 * A GET route, run in process, for the MCP tools: they see what the page
 * sees. Nothing but a GET is reachable this way, and it runs read-only, so
 * no tool can write: not even the skeleton repair a GET saves for the page.
 */
export async function readRoute(path: string): Promise<unknown> {
  const url = new URL(path, 'http://localhost');
  for (const [pattern, verb, handler] of routes) {
    if (verb !== 'GET') continue;
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    const params = match.slice(1).map((p) => decodePath(p));
    // req and res are never read by a GET handler; body and raw are empty.
    return handler(
      { req: undefined as never, res: undefined as never, url, body: async () => ({}), raw: async () => Buffer.alloc(0), readOnly: true },
      params,
    );
  }
  throw new HttpError(404, `no GET route for ${url.pathname}`);
}

const mcpDeps: McpDeps = {
  read: readRoute,
  scriptHash: (doc) => scriptHash(audioScript(doc)),
  linkedBefore: (url, issue) => linkedBefore(url, issue, store.listIssues()),
  log: (line) => log.info(line),
};

const server = createServer(async (req, res) => {
  const method = req.method ?? 'GET';
  // Parsed inside the try, against a fixed base: the Host header is not a URL
  // and the request target need not be one either. `Host: a b` once threw
  // here, outside the try, and killed the process (review 2026-09-27, §1.6).
  let url: URL | undefined;

  try {
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      throw new HttpError(400, 'the request target is not a URL');
    }
    guardEdge(req, method, url.pathname);
    guardBed(method, url.pathname);
    // The MCP interface (mcp.ts): read-only, after the edge like everything
    // else. It answers for itself and reads only through readRoute.
    if (url.pathname === '/mcp') return await handleMcp(req, res, mcpDeps);
    for (const [pattern, verb, handler] of routes) {
      const match = pattern.exec(url.pathname);
      if (!match || verb !== method) continue;
      const params = match.slice(1).map((p) => decodePath(p));
      const result = await handler(
        { req, res, url, body: () => readBody(req), raw: () => readRaw(req) },
        params,
      );
      if (result === ANSWERED) return;
      return json(res, 200, result);
    }

    // The API answers for itself. Without this guard the SPA fallback below
    // serves index.html for an unmatched /api/ path, and the client parses
    // HTML as JSON instead of seeing a 404.
    if (url.pathname.startsWith('/api/')) {
      return json(res, 404, { error: `no route for ${method} ${url.pathname}` });
    }

    if (method === 'GET' && (await serveStatic(url, res))) return;
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found. Run `npm run build`, or use the Vite dev server.');
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    const message = (err as Error).message ?? 'unknown error';
    if (status >= 500) log.error(`[${method} ${url?.pathname ?? req.url}] ${message}`);
    const code = err instanceof HttpError ? err.code : undefined;
    json(res, status, code ? { error: message, code } : { error: message });
  }
});

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ''));
if (isMain !== false) {
  store.openDb();
  server.listen(config.port, config.host, () => {
    // First, and only in the process that holds the port: a second process
    // on the same database (npm run dev, npm start beside the service) whose
    // listen fails must not fail the live service's legs in flight. The
    // listening callback runs on the tick the bind succeeds, before the loop
    // accepts a connection, so no request sees a stale `sending`.
    failInterruptedSends();
    failInterruptedEpisodeSends();
    // Only once it is serving: a failure to boot (the offline guard refusing
    // the live database, a port in use) must still exit.
    logStrayErrors();
    // One line: the config dump was fifteen, at every restart, and half the log.
    log.info(`[boot] WT Builder on http://${config.host}:${config.port} — ${Object.entries(describeConfig()).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
    void finishStrandedWrites();
    resumeRechecks();
    resumeEpisodeRechecks();
  });
}

/**
 * An error nothing awaited is logged, and the service keeps running. Exiting
 * mid-send strands the leg in `sending` for ten minutes and takes the editor
 * away from Jamie until launchd restarts it; a logged error costs neither
 * (review 2026-09-27, §1.6). Installed only once this file is running as
 * the service and listening, never when a test imports it, and never before
 * boot has finished: a service that cannot start must still exit.
 */
export function logStrayErrors(proc: Pick<NodeJS.Process, 'on'> = process): void {
  proc.on('uncaughtException', (err: Error) => {
    log.error(`[process] uncaught exception, still running: ${err?.stack ?? err}`);
  });
  proc.on('unhandledRejection', (reason: unknown) => {
    log.error(`[process] unhandled rejection, still running: ${(reason as Error)?.stack ?? reason}`);
  });
}

/**
 * A restart between "saved" and "written to the source" leaves an item in
 * `syncing` with nothing writing (a deploy landed in the same second as an
 * edit, 2026-09-20). On boot, every such item gets its write unless its
 * issue is frozen — put to bed, or an imported record (Page.tsx isFrozen).
 * A published issue that is awake edits as a draft does, so its writes are
 * finished too: skipped, the item stayed `syncing` for good, since a
 * published issue refuses a re-scan and Retry waits out `syncing`.
 */
export async function finishStrandedWrites(): Promise<void> {
  for (const row of store.listIssues()) {
    if (row.doc.issue.put_to_bed_at || row.doc.issue.imported) continue;
    for (const [itemId, item] of Object.entries(row.doc.items)) {
      if (item.sync_state !== 'syncing') continue;
      try {
        await writeBack(row.id, itemId, { after_restart: true });
      } catch (e) {
        log.warn(`[boot] ${row.id} stranded write for ${itemId} failed: ${(e as Error).message}`);
      }
    }
  }
}

export { server };
