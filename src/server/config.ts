/**
 * Server configuration.
 *
 * Every credential is server-side (AGENTS.md, Stack). Nothing here is ever
 * serialized to the client, and values are never logged — `describeConfig()`
 * reports only whether a credential is present.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './log.ts';
import { archiveTrigger } from './archive-trigger.ts';

const ENV_PATH = fileURLToPath(new URL('../../.env', import.meta.url));

/**
 * Offline: every test. vitest sets it for the unit suite (vite.config.ts) and
 * playwright.config.ts for the browser tests' server (tests/e2e). No .env, no
 * credentials, and the AWS SDK pointed at nothing, so a test can never write
 * to Pinboard, Micro.blog, Buttondown, GitHub, S3, or a model — the live-data
 * rule (never verify with writes on live data) enforced by construction. It
 * also refuses the live database (db.ts, refuseLiveDbOffline).
 */
export const OFFLINE = process.env.WT_BUILDER_OFFLINE === '1';

if (OFFLINE) {
  for (const k of [
    'PINBOARD_API_TOKEN', 'MICROBLOG_API_KEY', 'BUTTONDOWN_API_KEY', 'LIBRARIAN_RETRIEVE_SECRET',
    'GITHUB_PAT_TOKEN', 'ANOTHER_GITHUB_PAT_TOKEN', 'OPENAI_API_KEY', 'SPAMHAUS_DQS_KEY', 'POSTMARK_DMARC_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE',
    'WT_BUILDER_PINBOARD_WRITEBACK', 'WT_BUILDER_MICROBLOG_WRITEBACK',
    'WT_BUILDER_ARCHIVE_TRIGGER', 'WT_BUILDER_ARCHIVE_BUS_PROOF',
  ]) process.env[k] = '';
  process.env.AWS_SHARED_CREDENTIALS_FILE = '/dev/null';
  process.env.AWS_CONFIG_FILE = '/dev/null';
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
  process.env.WT_BUILDER_REHOST_IMAGES = 'false';
} else if (existsSync(ENV_PATH)) {
  try {
    process.loadEnvFile(ENV_PATH);
  } catch (err) {
    log.warn(`[config] could not load .env: ${(err as Error).message}`);
  }
}

/**
 * The live database: the service's default, and the one file a test must
 * never open. db.ts refuses it under OFFLINE, so boot migrations and
 * finishStrandedWrites can only ever run against a throwaway copy.
 */
export const LIVE_DB_PATH = fileURLToPath(new URL('../../data/wt-builder.db', import.meta.url));

/**
 * The publishing bus from its variable: unset means the default bus, set but
 * empty means announcing is off (the documented opt-out), anything else is
 * the bus name.
 */
export function publishingBusFrom(value: string | undefined): string {
  return value === undefined ? 'thingelstad-publishing' : value.trim();
}

function optional(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

/** A comma-separated list from the environment, trimmed, empties dropped. */
function list(name: string): string[] {
  return (optional(name) ?? '').split(',').map((v) => v.trim()).filter(Boolean);
}

/**
 * WT_BUILDER_ALLOWED_ORIGINS, without "null". A sandboxed iframe, a data:
 * URL and a file: page all send `Origin: null`; allowing it would let any of
 * them write, so it is dropped, with a warning at boot, whatever .env says.
 */
export function parseAllowedOrigins(
  value: string | undefined,
  warn: (message: string) => void = log.warn,
): string[] {
  const all = (value ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  const kept = all.filter((o) => o.toLowerCase() !== 'null');
  if (kept.length < all.length) {
    warn('[config] WT_BUILDER_ALLOWED_ORIGINS lists "null", which is never allowed (it is any sandboxed or file: page); dropped');
  }
  return kept;
}

export interface Credentials {
  pinboardToken?: string;
  microblogToken?: string;
  buttondownKey?: string;
  /** Authorizes /retrieve on the Librarian Lambda. */
  librarianSecret?: string;
  githubToken?: string;
  /**
   * Contents: write on another.thingelstad.com, for the episode send. Falls
   * back to `githubToken` when that one PAT covers both repositories.
   */
  anotherGithubToken?: string;
  /** An episode's transcript (podcast/transcribe.ts). Speech is Polly, on the AWS identity. */
  openaiKey?: string;
  /** Spamhaus Data Query Service: the DBL lookups in the blocklist check. */
  spamhausKey?: string;
  /** Postmark DMARC Digests: the aggregate reports read by the Buttondown check. */
  postmarkDmarcToken?: string;
}

export const credentials: Credentials = {
  pinboardToken: optional('PINBOARD_API_TOKEN'),
  microblogToken: optional('MICROBLOG_API_KEY'),
  buttondownKey: optional('BUTTONDOWN_API_KEY'),
  /** Authorizes /retrieve on the Librarian Lambda. Echoes fails loud without it. */
  librarianSecret: optional('LIBRARIAN_RETRIEVE_SECRET'),
  githubToken: optional('GITHUB_PAT_TOKEN'),
  anotherGithubToken: optional('ANOTHER_GITHUB_PAT_TOKEN') ?? optional('GITHUB_PAT_TOKEN'),
  openaiKey: optional('OPENAI_API_KEY'),
  /** The blocklist check asks the Spamhaus DBL only with it (src/server/domain-check.ts). */
  spamhausKey: optional('SPAMHAUS_DQS_KEY'),
  /** The Buttondown check reads DMARC reports only with it (integrations/dmarc.ts). */
  postmarkDmarcToken: optional('POSTMARK_DMARC_TOKEN'),
};

export const config = {
  port: Number(optional('WT_BUILDER_PORT') ?? 4317),
  /**
   * Loopback by default. The service is reached over Tailscale, which
   * terminates identity before anything reaches this process; binding wider
   * than the tailnet interface would expose an unauthenticated editor.
   */
  host: optional('WT_BUILDER_HOST') ?? '127.0.0.1',
  dbPath: optional('WT_BUILDER_DB') ?? LIVE_DB_PATH,
  /**
   * Origins allowed to write, beyond the tailnet, the Vite dev client, and
   * loopback on the listening port (edge.ts). For a proxy or a name the
   * built-in list does not know; the refusal in the log names what to add.
   * A listed origin skips the Sec-Fetch-Site check (crossSiteRefusal), so a
   * built-in origin must never be added here: it would lose that check.
   */
  allowedOrigins: parseAllowedOrigins(optional('WT_BUILDER_ALLOWED_ORIGINS')),
  /** Host values the edge answers to beyond its own names (edge.ts); same use. */
  allowedHosts: list('WT_BUILDER_ALLOWED_HOSTS'),
  /**
   * The built client the service serves. The live service serves dist/;
   * the browser suite builds into tmp/e2e/dist and points here, so
   * `npm run test:e2e` never replaces what Jamie is using.
   */
  distDir: resolve(optional('WT_BUILDER_DIST') ?? fileURLToPath(new URL('../../dist', import.meta.url))),
  /** Write-back mutates a real bookmark; explicit opt-in. */
  pinboardWriteBack: optional('WT_BUILDER_PINBOARD_WRITEBACK') === 'true',
  /** Write-back mutates a published post; explicit opt-in. */
  microblogWriteBack: optional('WT_BUILDER_MICROBLOG_WRITEBACK') === 'true',

  /** Rehost and resize remote images onto the CDN before sending. */
  rehostImages: optional('WT_BUILDER_REHOST_IMAGES') !== 'false',
  awsRegion: optional('AWS_DEFAULT_REGION') ?? 'us-east-1',
  /**
   * The publishing bus (integrations/publishing.ts): the EventBridge bus
   * every send announces itself on, owned by projects-sysadmin's
   * publishing-bus stack since Sync was retired (2026-12-05). Unset means the
   * default bus; set but empty turns announcing off.
   */
  publishingBus: publishingBusFrom(process.env.WT_BUILDER_PUBLISHING_BUS),

  /**
   * The last issue published before WT Builder. Pre-Builder issues are not
   * imported as items (docs/decisions.md), so this is how issue numbering continues.
   */
  lastPublishedIssue: Number(optional('WT_BUILDER_LAST_PUBLISHED_ISSUE') ?? 0) || 0,

  /** The render surface the website edition is committed to. */
  websiteRepo: optional('GITHUB_REPO_NWO') ?? 'jthingelstad/weekly.thingelstad.com',
  websiteBranch: optional('WT_BUILDER_WEBSITE_BRANCH') ?? 'main',

  /**
   * The archive repository — the library and the corpus the Librarian API
   * answers from. The archive send dispatches `issue-sent` to it, and its
   * library round pulls the issue from the website repository.
   */
  archiveRepo: optional('WT_BUILDER_ARCHIVE_REPO') ?? 'jthingelstad/librarian-thing',
  archiveTrigger: archiveTrigger(
    optional('WT_BUILDER_ARCHIVE_TRIGGER'),
    optional('WT_BUILDER_ARCHIVE_BUS_PROOF'),
    publishingBusFrom(process.env.WT_BUILDER_PUBLISHING_BUS),
    optional('WT_BUILDER_ARCHIVE_REPO') ?? 'jthingelstad/librarian-thing',
  ),

  /**
   * The Librarian retrieval endpoint — the archive's semantic search, which
   * Echoes drafting is grounded in. The URL is the Lambda's function URL
   * (public knowledge, stack output); the secret is what authorizes service
   * retrieval and lives only in .env.
   */
  librarianUrl:
    optional('LIBRARIAN_RETRIEVE_URL') ??
    'https://librarian.thingelstad.com',

  /**
   * Another Thing, the podcast (src/server/podcast/). An episode's send puts
   * its mp3 in the audio bucket, then commits its page and transcript to this
   * repository as one commit; the site's own build publishes it.
   */
  anotherRepo: optional('WT_BUILDER_ANOTHER_REPO') ?? 'jthingelstad/another.thingelstad.com',
  anotherBranch: optional('WT_BUILDER_ANOTHER_BRANCH') ?? 'main',
  /**
   * The another-site stack's audio bucket (its AudioBucket output, in
   * another.thingelstad.com/infra/deployment.json). CloudFront serves it at
   * the /uploads/YYYY/another-thing-N.mp3 URLs subscribers hold. Written with
   * the AWS identity in .env, as the CDN bucket is.
   */
  anotherAudioBucket: optional('WT_BUILDER_ANOTHER_AUDIO_BUCKET') ?? 'another-site-audiobucket-fjuvh89lopyc',
  /**
   * Where a mastered episode waits until its send puts it in the audio
   * bucket. Git-ignored with the database; once sent, the bucket holds the
   * copy of record.
   */
  episodeAudioDir:
    optional('WT_BUILDER_EPISODE_AUDIO') ??
    fileURLToPath(new URL('../../data/another-audio', import.meta.url)),
  /**
   * The last episode published before WT Builder sent one, so the next
   * episode's number continues from it. Editable on the episode either way.
   */
  lastPublishedEpisode: Number(optional('WT_BUILDER_LAST_PUBLISHED_EPISODE') ?? 1) || 0,

  /**
   * Synthesized speech, one file per script block, keyed by what was said and
   * how. A wording fix re-synthesizes only the blocks that changed; a failed
   * run resumes where it stopped. A cache, not the copy of record: every
   * piece is also in the CDN bucket under `TTS_STORE_PREFIX` (audio.ts), and
   * this directory is not backed up — it is git-ignored with the database
   * but, unlike the database, not in the critical-state backup.
   */
  ttsCacheDir:
    optional('WT_BUILDER_TTS_CACHE') ??
    fileURLToPath(new URL('../../data/tts-cache', import.meta.url)),
};

/** Safe to log: presence only, never values. */
export function describeConfig(): Record<string, string> {
  return {
    port: String(config.port),
    host: config.host,
    ...(OFFLINE ? { mode: 'OFFLINE (tests) — no credentials, nothing leaves this machine' } : {}),
    db: config.dbPath,
    ...(config.allowedHosts.length ? { allowedHosts: `+ ${config.allowedHosts.join(', ')}` } : {}),
    ...(config.allowedOrigins.length ? { allowedOrigins: `+ ${config.allowedOrigins.join(', ')}` } : {}),
    pinboard: credentials.pinboardToken ? 'configured' : 'MISSING',
    microblog: credentials.microblogToken ? 'configured' : 'MISSING',
    buttondown: credentials.buttondownKey ? 'configured' : 'MISSING',
    librarian: credentials.librarianSecret ? 'configured' : 'MISSING',
    aws: process.env.AWS_ACCESS_KEY_ID ? 'configured' : 'MISSING',
    github: credentials.githubToken ? 'configured' : 'MISSING',
    anotherGithub: process.env.ANOTHER_GITHUB_PAT_TOKEN?.trim() ? 'configured' : credentials.anotherGithubToken ? 'GITHUB_PAT_TOKEN' : 'MISSING',
    openai: credentials.openaiKey ? 'configured' : 'MISSING',
    spamhaus: credentials.spamhausKey ? 'configured' : 'MISSING (blocklist check asks URIBL only)',
    postmarkDmarc: credentials.postmarkDmarcToken ? 'configured' : 'MISSING (no DMARC line on the Buttondown check)',
    websiteRepo: config.websiteRepo,
    archiveRepo: config.archiveRepo,
    anotherRepo: config.anotherRepo,
    anotherAudioBucket: config.anotherAudioBucket,
    publishingBus: config.publishingBus || 'off',
    pinboardWriteBack: config.pinboardWriteBack ? 'enabled' : 'disabled',
    microblogWriteBack: config.microblogWriteBack ? 'enabled' : 'disabled',
    rehostImages: config.rehostImages ? 'enabled' : 'disabled',
  };
}
