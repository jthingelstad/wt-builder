/**
 * Render the current Membership block in the issue's voice and in a few
 * candidates for Thingy, so a second voice is chosen by ear.
 *
 *   npm run voice:samples -- wt350 [out-dir] [Voice[@engine] ...]
 *
 * Costs a few cents per run. Writes <voice>.mp3 files; prints nothing secret.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Engine } from '@aws-sdk/client-polly';

import * as store from '../src/server/db.ts';
import { THINGY_VOICE, TTS_VOICE, speak } from '../src/server/integrations/audio.ts';
import { flatten } from '../src/shared/render/plan.ts';
import { speakable } from '../src/shared/render/speech.ts';

const [issueId, outDir = 'tmp/voice-samples', ...voices] = process.argv.slice(2);
if (!issueId) {
  console.error('usage: voice-samples <issue-id> [out-dir] [Voice[@engine] ...]');
  process.exit(2);
}
const row = store.getIssue(issueId);
if (!row) {
  console.error(`no issue ${issueId}`);
  process.exit(1);
}
const membership = Object.values(row.doc.items).find((i) => i.type === 'membership' && i.body?.trim());
const text = speakable(flatten(membership?.body)) ||
  'This year every Supporting Membership dollar goes to this year\'s nonprofit, and the newsletter stays free for everyone.';

// "Voice" on the generative engine, or "Voice@engine" (neural, long-form, standard).
const candidates = voices.length ? voices : [TTS_VOICE, THINGY_VOICE];
mkdirSync(outDir, { recursive: true });
for (const spec of candidates) {
  const [voice, engine] = spec.split('@') as [string, Engine | undefined];
  const current = voice === TTS_VOICE && !engine;
  const mp3 = await speak(current ? text : `Hello, this is Thingy. ${text}`, { voice, engine });
  const file = join(outDir, `${[voice, engine].filter(Boolean).join('-')}${current ? '-current' : ''}.mp3`);
  writeFileSync(file, mp3);
  console.log(`${file}  ${(mp3.length / 1024).toFixed(0)} KB`);
}
