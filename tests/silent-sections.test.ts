/**
 * silentSections: what the Send view says before a send, after WT356's lead
 * post went out of every edition with a mistaken Hide (2026-12-06).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IssueDoc } from '../src/shared/types.ts';
import { silentSections } from '../src/shared/render/plan.ts';

const fixture = () => JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8')) as IssueDoc;
const off = { website: false, email: false, audio: false };

describe('silentSections', () => {
  it('is empty when every section prints something', () => {
    expect(silentSections(fixture())).toEqual([]);
  });

  it('names a promoted post whose one item is hidden, by its title', () => {
    const doc = fixture();
    doc.items['journal-long']!.channels = { ...off };
    expect(silentSections(doc)).toEqual([{ id: 'promoted-post', label: 'Minnesota Technology Council', anchor: 'journal-long' }]);
  });

  it('says nothing while one item in the section still prints anywhere', () => {
    const doc = fixture();
    doc.items['journal-long']!.channels = { ...off, email: true };
    expect(silentSections(doc)).toEqual([]);
  });

  it('anchors to an item the canvas draws, never one the window left out', () => {
    const doc = fixture();
    // The first Journal post falls before the window; the rest are hidden.
    doc.items['journal-boat']!.published_at = '2026-04-01T10:00:00-05:00';
    for (const id of ['journal-pizza', 'journal-list', 'journal-concert']) doc.items[id]!.channels = { ...off };
    expect(silentSections(doc)).toEqual([{ id: 'journal', label: 'Journal', anchor: 'journal-pizza' }]);
  });
});
