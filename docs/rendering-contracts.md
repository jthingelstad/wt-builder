# Rendering contracts

The issue has three first-class editions. Render behavior is defined per item
type; it is not inferred by converting one final Markdown document.

Per-item channel flags decide what renders where. This matrix is the default the
flags are seeded from, and the rows marked No are **locked**: the flag cannot be
set true, and `channel_locks` carries the reason so the interface states it
rather than failing quietly.

## Initial matrix

| Item type | Website | Buttondown | Audio | Publishes heading |
| --- | --- | --- | --- | --- |
| Intro | Yes | Yes | Yes | No |
| Outro | Yes | Yes | Yes | No |
| Quote | Yes | Yes | Yes | No |
| Currently | Yes | Yes | Yes, custom spoken form | Yes |
| Photo | Yes | Yes | Yes, caption, place, and date | No |
| Featured link | Yes | Yes | Yes | Yes |
| Notable link | Yes | Yes | Yes | Yes |
| Briefly link | Yes | Yes | Yes, reversed form | Yes |
| Journal post | Yes | Yes | Yes | Yes |
| Promoted Journal post | Yes | Yes | Yes | Yes, its own title |
| Membership | Yes | Yes | Yes, Thingy introduced as author | No |
| Haiku | Yes | Yes | Yes, one line at a time | No |
| Echoes | Yes, last | Yes, last | Yes, last, in Thingy's voice | Yes |
| Ad hoc section | Yes | Yes | Yes | Yes, its own title |
| Markdown block | Yes | Yes | Yes | No |

Unknowns are deliberately marked instead of inheriting Studio behavior.

Photo, Haiku, and Membership print no heading. The builder shows their section
names in the structural gutter instead, so the editor can see what a block is
without the reader being told.

## Text from elsewhere

A link's title, a photo's alt text, and its place come from the source, not
from Jamie, and print as the words they are: the Markdown link and emphasis
characters are escaped and `<` `>` become entities (`escapeExternal` in
`src/shared/render/website.ts`), in the page and the email. Alt text is the
exception: markdown-it builds an image's alt from plain text and drops every
escape and entity, so `snake\_case` read "snakecase". Alt escapes only a
bracket with no partner and a backslash, and folds line breaks to spaces so
the image always parses (`escapeAlt`); a `<` inside an image can only be alt
text. Spoken, a title says a tag-shaped word and a snake_case name as words
("the textarea element", "tokens per second"), since the audio pass strips
tags and emphasis marks (`spokenTitle` in `src/shared/render/audio.ts`), and
drops square brackets and double braces, keeping the words inside ("[demo]"
is "demo", "{{ name }}" is "name"; Jamie, 2026-09-29). Print keeps them. The front
matter's `heading_context` keeps the title raw: it feeds `links.json`, the
site's issue-links feed and the Librarian, none of which
renders Markdown, so an escape there would print. Jamie's commentary and bodies are Markdown he
wrote and are never escaped. "Styling the `<textarea>` element" once turned
the rest of the issue into a text box (review 2026-09-27 §3).

## Outbound links

Every link an edition prints out of the newsletter says which issue sent the
reader, and nothing about the reader (Jamie, 2026-12-06): `ref=weekly-thing-N`,
`utm_source=weekly-thing-N`, `utm_medium=web|email|podcast`,
`utm_campaign=weekly-thing-N`, the same for everyone who got that edition. The
tags go on at the very end (`finishEdition`, and the podcast's chapters), so
items keep the URLs as written, and `links.json`, the link check, "Linked
before" and write-back never see one. A `ref` or UTM tag already on a link is
replaced; a fragment written before the query goes after it. Left alone: the
newsletter's own hosts (weekly, thingy, files), YouTube (an embed is the bare
URL Buttondown recognises), signed URLs, anything with Liquid in it, images,
and code. A bare URL becomes an `<a>` to the tagged URL whose words are the URL
as written. The rules and their reasons are in `src/shared/outbound.ts`; the
deliverability checks read the untagged email (`renderEmail(doc, { tagged:
false })`), since they trace each link back to its item.

## YouTube videos

A YouTube video on a line of its own is an embed (Jamie, 2026-12-06, after
WT356 carried two bare URLs so Buttondown would embed them). The line is the
video's address and nothing else: a bare URL in any of YouTube's forms
(`watch?v=`, `youtu.be/`, `/shorts/`, `/live/`, `/embed/`, with `t=` or
`start=` kept), the same in `<…>`, Micro.blog's autolink of one (it stores a
bare URL as `[www.youtube.com/watch](…)`), or a YouTube `<iframe>`. A link with
Jamie's own words (`[Watch the talk](…)`) stays a link. It works in any
Markdown body or commentary, because it runs in `finishEdition`, before the
outbound tags (which never touch YouTube).

- **Website:** the player from youtube-nocookie.com (no cookie until it plays),
  lazy, the column's width at 16:9 by inline style, inside
  `<div class="video-embed">`; then `[Watch it on YouTube](watch URL)`, for
  feed readers and the text copies, which drop the frame.
- **Email:** the watch URL alone on its line, which Buttondown turns into its
  own embed. Inside the email's own HTML frames (a Quote's commentary,
  Membership, Thingy's echoes), where Buttondown embeds nothing, a
  "Watch it on YouTube" link to it.
- **Podcast:** "There is a video here. You can watch it in the newsletter."
  where it sits; two or more together are said once ("There are videos
  here…"). The address is never read aloud.
- **Canvas:** the video's frame (YouTube's `hqdefault` still) with "▶ YouTube
  video", linked to the video; the source stays the URL.

The rules are in `src/shared/youtube.ts`.

## Briefly

Website and Buttondown:

```text
Description → linked title
```

Audio:

```text
Title. Description.
```

## The email's shape

No title in the body — the subject is `WT<N> — Title` and Buttondown prints it
— and a `---` rule between sections. Matched to the issues Jamie sent before
the builder (WT349 compared side by side, 2026-09-20). The body ends with the
Tinylytics open pixel as every issue before the builder carried it — anonymous,
named for the issue (`/email/<N>/`), never for the reader, email medium only.
Membership's regular-subscriber branch ends with the button to the members
page — a year of Supporting Membership is the only offer, at the yearly price
in `support.json`, and the button is the only thing to do — with the reader's
email prefilled and `ref=WT<N>`; the premium branch is thanks with no button.
The members page also takes a one-time gift of any amount; the section never
mentions it (Jamie, 2026-09-20). WT349's second mid-issue button is not carried:
Membership is one Thingy-framed section now.

Buttondown runs the body as a template, so the renderer's own tags (the
membership branch, the button's prefilled email, the pixel) are the only
ones it receives. `{{`, `{%` and `{#` in anything from the issue — a title, a
comment, a post, a Markdown block — carry a zero-width space after the brace
(`inertTemplate` in `src/shared/render/email.ts`): the reader sees the
braces, the engine sees no tag (review 2026-09-27 §3). The subject gets the
same break (`emailSubject` in `src/server/publish.ts`), because Buttondown
templates it too; the site, the archive and the podcast keep the title as
typed.

## Journal

Ordinary Journal items are grouped beneath publication-date boundaries. The
group prints the weekday alone — the date is already established by the issue.
Each item leads with a link back to the post: its title when it has one
(bold), the time of day otherwise. All clocks are Central. Each item remains independently
removable.

Titled long posts may be promoted. Promotion changes placement and
presentation, not provenance or underlying content. A promoted post is a
section of its own: its title is the heading, its body prints with its own
paragraphs, headings, lists, and quotes intact (headings shifted to sit under
the post's heading), and it carries no time — the clock belongs to the Journal
moment it stopped being. Audio speaks it one paragraph per block.

## Journal entries

A Journal moment prints as one line: the time of day (or the post's title,
when it has one) linked to the post, an em dash, the words, then each of its
photos as a block of its own. A post with more structure than a moment — a
list, several paragraphs, a quote — keeps it: the lead carries the first
paragraph and the rest prints as written (2026-09-21; WT351's bullets had been
welded onto the lead line). The lead is welded only onto plain prose: a post
that opens with a quote, a list, a heading, or a lead-in line with its list
straight under it prints the lead on a line of its own, then the post as
written, and a post with no words (only pictures) prints no dash. Headings in
a Journal post sit at `####`, below the day's `###` (review 2026-09-27 §3).
Audio speaks the same structure. A post Jamie promotes leaves the Journal and
prints whole under its own heading.

## Quote

Someone else's words, with no name. Website and Buttondown print one
blockquote: each line of the quote a paragraph inside it. Audio frames it
"Quote. … End quote." and joins a line wrapped mid-sentence to the next:
a line that does not end in `.` `!` `?` `:` `;` `…` (or a closing quote after
one) is spoken with the line after it, so the pause falls where the
sentence ends; a list entry stays its own line (Jamie, 2026-09-29). Until 2026-09-28 a Quote printed one blockquote per
line and was spoken as Jamie's own words (review 2026-09-27 §3).

*Revisited 2026-09-29:* 2026-09-28 printed `— <who said it>` after the quote
and spoke the name after "End quote". Jamie decided a Quote carries no name:
they usually quote an article unattributed. No edition prints or speaks one,
the canvas no longer asks "Who said it", and an `attribution` already stored
on a Quote is left alone and ignored.

*Revisited 2026-10-25:* WT354 quotes Jamie's own post, so a Quote is a pull
quote again: the words, an optional name, and an optional line of Jamie's
under it (Jamie: "Approved: build the Quote attribution, commentary and
pull-quote style in WT Builder and weekly.thingelstad.com"). The section
prints no heading and can be moved like any other.

- **Website:** a `<div class="pull-quote">` frame holding the blockquote,
  then `<p class="pull-quote-by">— <name></p>` when there is a name, then the
  commentary paragraphs, each its own block (the Thingy-frame pattern). The
  site styles the frame.
- **Buttondown:** the same frame as one inline-styled HTML block, Liquid made
  inert, because Buttondown does not carry the site's CSS. As on the site,
  the blue bar runs beside the words only, and the name and the commentary
  sit past it. No text colour is set: the words take the email's own, which
  turns light in a dark-mode client. WT354's `#1a1a1a` went dark on dark
  (Jamie, 2026-10-25).
- **Audio:** "Quote. … End quote, from <name>." then the commentary as
  Jamie's own words. With no name, "End quote." as before.

The name is inline Markdown, so it can be a link. A leading dash Jamie types
is dropped; the frame adds its own. Without the words nothing prints, name
and commentary included.

## Photo

Website and Buttondown include image, alt text, caption, and a metadata line of
the date (no time of day) and the place.
The location in the metadata line links to OpenStreetMap at the photo's exact
EXIF coordinates when the camera recorded them (`media.coordinates`); without
coordinates the place prints as plain text. Audio speaks the caption — Jamie's
words — then the place and date ("Taken in Falcon Heights, Minnesota, on
Saturday, May sixteenth."), and shows the picture as the chapter's art. The
photo is never described: the alt text is for the page (Jamie, 2026-09-21; it
was omitted from audio entirely until then). Photo may appear more than once in
an issue.

## Thingy attribution

Thingy is Jamie's sidekick, showing up in the content from time to time:
the host of Supporting Membership, the librarian in Echoes. He is he/him.
The persona is thingy.thingelstad.xyz `persona/THINGY.md` (settled with Jamie
2026-11-03); the drafting prompts wear its print charter, vendored from
librarian-thing as `prompts/thingy-persona.md`. Thingy's words must never appear to be Jamie's, so Thingy identifies
himself the same way everywhere and differently per channel (2026-09-20):

- **Website** — `<div class="from-thingy">` with a label line, `From Thingy`
  linked to https://thingy.thingelstad.com, then `, my agent sidekick`
  (`THINGY_ROLE`, Jamie's name for him; "my agentic librarian" until
  2026-11-03, and a page already sent keeps it until its website leg is
  sent again); the body follows as Markdown. The site sets the block as a
  tinted panel under that uppercase label; the panel and the label are the
  identity, not a typeface (the site is one sans throughout). Not a
  blockquote.
- **Email** — the same label in an inline-styled block (mail clients keep
  inline styles and little else): a green rule down the left, a tinted
  ground, the label in small monospaced capitals, with the body rendered to
  HTML inside so no mail-side Markdown parser has to look inside a div. The
  Liquid membership branch sits inside the frame.
- **Audio** — a different voice. Jamie hands over in his voice, Thingy
  introduces himself in his own (Polly's `Nate`, beside Jamie's
  `Matthew`), then speaks; Jamie takes the next section back. The lines are the
  persona's "How he sounds" word for word (`src/shared/render/audio.ts`):

```text
Next, a word about membership, from Thingy.          ← Matthew
Hello, this is Thingy. <the membership words>        ← Nate
…
Before we go, Echoes from the archive, from Thingy.  ← Matthew
<the echoes words>                                   ← Nate
```

Thingy says hello once an episode, before the first words he speaks; a
second hello would be a stranger. The hand-off said "from Thingy, my agentic
librarian" until Jamie, listening to WT351, cut the description. Echoes is
spoken since 2026-09-20 — it was omitted from audio until Thingy had a voice.
`nova` stays Thingy's voice until Jamie picks one by ear (the persona has him
as he/him since 2026-11-03, and an audition of other voices is agreed);
never `echo`, which is Jamie's.

## Echoes

Echoes renders last when it is present. It is not required: an issue may be
published without it.

**Echoes is items, and the edition assembles the section from them**
(2026-09-20). Each `echo` item prints, in section order:

```text
<the thread — Markdown, with its citations inline>

_Ask Thingy:_ [<the question>](https://thingy.thingelstad.com/chat/?prompt=<question>&from=weekly-thing-<N>)
```

An echo with no question prints its thread alone; an echo with no thread
prints nothing. The door is built by the renderer from `ask` and the issue
number (`src/shared/echoes.ts`) — it is never stored in the body, so editing
the question changes the link. **One Thingy frame wraps the whole section**,
not each echo: on the website the `.from-thingy` div, in email the
inline-styled block with each echo rendered to HTML inside it, in audio one
hand-over and one hello. Audio speaks each echo's thread only: the question
is a door on the page and a chapter link in the player, and read aloud after
every echo it sounded strange (Jamie, listening to WT351). A single-body
Echoes drops its Ask-Thingy paragraphs from audio the same way.

An issue whose Echoes is one `echoes` item — WT350 and earlier, where the
body was composed at pick time — renders that body as written, inside the
same frame. Both shapes are held by `tests/echoes.test.ts`; the old one is a
published contract and does not change.

## Audio

**Every word in the script is spoken.** Section transitions are script lines, not
markers, and the listener hears both ends of a section: "Now, the Notable
section. Seven links this week." … "That's the end of Notable." A promoted post
opens "Next, a longer piece: <title>." and closes the same way; the Journal
closes too. A line that appears in the script and is not read aloud is a bug.

**The pauses are placed, not hoped for.** The synthesizer does not honour a
blank line — measured on WT350 (2026-09-21), the gap before a block ran
0.0–1.6 s with no relation to structure, and a section opener got none. So
every block carries a boundary (`section`, `lead`, `item`, `paragraph`,
`line`), each block is synthesized on its own, and the assembler inserts that
boundary's silence between the pieces (`PAUSE` in
`src/server/integrations/audio.ts`). Pieces are cached by what was said and
how, so regenerating an issue re-synthesizes only the blocks that changed.

**The opening and the close are script.** There are no pre-rendered bumpers
(gone 2026-09-21). The opener names the issue, its date, and its author, then
says that the edition is generated and where the newsletter is; the close is
one sentence after Echoes, which stays the last thing said.

**Link sections carry spoken signposts.** Notable, Featured, and Briefly announce
position — "Link 1 of 5." — before each item, so a listener has somewhere to
anchor. The count is of items actually in the audio edition, not of items in the
section. A title's " | Site" or " - Site" is spoken as an aside after a comma —
"Your car is selling your data, The Verge." — because a source and a tagline
cannot be told apart and both read correctly that way.

**Print structure becomes speech.** A blockquote is framed "Quote. … End
quote." A bulleted list speaks ordinals — "First," "Second," — and a numbered
list its numbers. A heading inside a post is spoken on an item boundary. Images
say nothing.

**Haiku is read one line at a time**, each line its own spoken block, so the
pauses fall where the line breaks are. "And to close" is said only when the
haiku is in fact the last section spoken.

**Membership and Haiku are spoken.** Membership is introduced as Thingy's words
before the words themselves. Settled 2026-08-28.

**Chapters and a transcript ship with the file.** Every block that begins a
chapter — each section, each link with its URL, each Journal post with its blog
URL and first photo, the Photo with its picture, each echo with its Ask Thingy
door, Membership with the members page — is timed by where the assembler placed
it. Thingy's portrait (the site's `img/thingy.png`, the librarian) is the art
of every Echoes chapter, and the concert figure (`img/thingy-concert.png`, the
host's outfit; Jamie, 2026-11-03: "supporting membership -- use concert") is
Membership's, so the attribution is seen as well as heard. Both are fetched
from weekly.thingelstad.com at send time, and a missing picture fails the
send. Chapter art is cropped square (1000px, attention crop, like the cover) so it
fills a player's frame on purpose, and uploaded content-addressed beside the
file. The mp3 carries ID3v2 chapters; `<name>.chapters.json` (Podcasting 2.0) and
`<name>.vtt` (WebVTT, every cue naming its speaker, so Thingy is attributed in
text as in voice) sit beside it on the CDN, and the issue record carries their
URLs and the chapter list. This is how the podcast hands a listener the links.

The transcript's cue text is WebVTT, where `<` always opens a tag (a
voice, a class, a timestamp) and `&` starts a character reference. So cue
text carries the standard escapes: `&` is `&amp;`, `<` is `&lt;`, `>` is
`&gt;` ("3 < 4" is "3 &lt; 4" in the `.vtt`), which also keeps a spoken
`-->` from reading as a timing line. A WebVTT player decodes them, and so
does the site's panel (weekly.thingelstad.com
`apps/site/_includes/layouts/issue.njk`, the cue loop at :252-279), which
decodes each cue's entities and then sets it as `textContent`, never as
HTML. `transcriptVtt` in `src/server/integrations/audio.ts`;
`backfill/assess.py` decodes the entities when it compares a transcript to
what whisper heard (review 2026-09-27 §3).

*Revisited 2026-09-29:* from 2026-09-28 a `<` was written as the lookalike
`‹` (U+2039), a bare `&` stayed bare, and `-->` became `→`, because the
site's panel printed cue text without decoding entities and would have
shown `&lt;` literally. Jamie decided the panel decodes entities and the
`.vtt` goes back to the standard escapes. The site change must be deployed
before WT Builder sends a `.vtt` carrying `&lt;` or `&amp;`, or the panel
shows the escapes. `assess.py` still reads a `‹` from a 2026-09-28 file
back as `<`.

The audio artifact is synthesized with Amazon Polly (generative, Matthew for
Jamie, Nate for Thingy, the two gain-matched before mastering), mastered with a
two-pass ffmpeg loudnorm, and tagged with cover art before upload under a
content-addressed name — the CDN serves it immutable, so a regenerated issue is
a new object and the page and feed move to it when the website leg re-sends. It
is rendered from canonical items, never from flattened Markdown.
