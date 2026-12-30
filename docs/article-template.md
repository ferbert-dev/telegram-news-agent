# The article template

The shape every published post takes. This is the checked-in source for what
`src/editorial/enrichment/editorial-enrichment.service.ts` asks the model for;
if the two disagree, this file is the intent and the prompt is the bug.

It exists because three consecutive published articles were structurally wrong
in the same way, and nothing in the repository said what right looked like.

## The parts

| Part | What it is | Limits |
|---|---|---|
| Headline | The news itself, concise and factual | One line. No intrigue, no colon-bait, **no publication name**. |
| Hook | The consequence or tension that makes the story worth reading | One sentence. **Not a restatement of the headline.** |
| What happened | Facts with their numbers: who, what, how many | Three or four short sentences. No opinion. |
| Detail | The concrete thing only a full read gives you — a quote, a circumstance, a figure | Three to five short sentences. **This is where material from the other sources goes.** |
| Why it matters | The consequence for an ordinary reader, not for politicians | Three or four short sentences. No forecasts the sources do not make. |
| What next | What happens next, and what the people involved say about it | Three or four short sentences. Quote a person where the evidence gives you one. |
| Source | The one link, to the article this run actually read | **Exactly one. Never in the prose. Never another outlet.** |

Headline line, then four paragraphs: hook + what happened, the detail, why it
matters, what happens next. The source block is appended afterwards by the
pipeline; the model never writes it.

**The fallback obeys these rules too.** When the editorial pass does not
produce an article, legacy's baseline ships — and the publishing rules are
applied to it as well: no editor credit, exactly one source link and none in the
prose, topic hashtags kept. A run that
failed for an internal reason should not look like the whole format was
reverted, which is exactly how it was reported when it did.

**No editor signature.** "Знайшов і підготував для вас: …" was appended to
every post, which is precisely why it stopped carrying information — a line
identical on every article is furniture.

**Never write about the material.** No "this is a report about preliminary
results", no "the figures may still change", no sentence whose subject is the
sourcing rather than the news. It reads as a warning that the article might not
be true. Where something genuinely is not settled, say it as a fact of the
story — "the final tally is due on Tuesday" — not as a disclaimer.

**Plain language, about B1 level.** Written for a reader who knows nothing about
the subject: sentences of about 12 words and never more than 20, one idea each,
common words, and no technical
term left unexplained, the headline included. An unfamiliar person or
organisation gets a few words saying who they are, when the evidence says so.
Paragraphs do not open with a formula such as "For readers…" or "The next test
is…"; twenty posts in a row did. Simpler wording never changes a fact, a number
or how certain a claim is.

**185 to 220 words**, aiming for about 200. That is the target; the
exception is below.

Both bounds are corrective, not fatal. A draft outside the range is **handed
back to the model with its own word count** and asked to edit — keep the angle,
the headline and the paragraphs, and change only what the feedback names. Over
the ceiling, the instruction says how many words to cut and where to start: the
last sentence of the final paragraph. Under the floor, it names the detail and
why-it-matters paragraphs as the ones to expand and the caveat as the one not
to pad.

Discarding the draft and asking for a fresh one throws away work that is
already grounded, already the right shape, and already carries the detail the
searches paid for — over a word count. Only one failure is worth rewriting from
scratch: a draft too close to the baseline, where rewriting is the point.

When the second attempt misses the range too, OpenAI's **stronger model**
(`gpt-6-astra`) is asked to edit it once more, and no other provider is. When that misses too, or a retry fails for another reason,
**the closest attempt ships**, as long as it is longer than the baseline and at most
half a limit out of range (330 words). Refusing it would make posts shorter,
not longer: the baseline runs to about a hundred words. That happened on
2026-12-30, when the retry was still too long and the channel got a bare summary
instead of the finished article.

The floor is checked on the **rebuilt** body, not on what the model returned:
stripping the URLs it wrote into the prose removes words, and the rebuilt body
is what ships.

## Sources have to be recent

A corroborating source older than 72 hours is discarded before the model ever
sees it. A published article about a typhoon carried a forecast lifted from a
press conference four days earlier — "residual circulation after 4 September
may bring heavy rain" — printed on the 7th as though it were ahead of the
reader. The search had found a genuinely relevant document and nothing
anywhere asked when it was written.

The window is wider than the research window on purpose: a story published
today can be legitimately corroborated by yesterday's reporting.

A source the provider could not date is **kept**, and reaches the model marked
as undated so the date can be judged there too. That is a deliberate trade,
and the hole it leaves is real: a stale source with no date still gets
through. Dropping every undated result would cost more, because the provider
fails to date primary documents most often — filings and press releases, the
sources most worth having.

## Why exactly one link

The corroborating publishers are newsrooms that took the story from somewhere
else too. A list of four links is not four independent authorities; it is an
invitation to go and read the article somewhere other than here, and it
advertises outlets that this channel paid a metered search to find.

What they are worth is their **detail**. So they stay in the evidence the model
writes from, they are not named, and the reader gets one link: the article the
run actually went to.

Attribution is not lost. Every claim keeps its real source in
`reviewer_notes.editorial_enrichment.evidence_map`, so the audit trail holds
every source even though the published text shows one. What changed is what is
published, not what is recorded.

## The failure this replaced

One published post carried three links: the primary source glued into the
middle of a sentence as `Джерело: https://…`, and a formal `Джерела:` block at
the bottom listing the two corroborating outlets — the two the reader had no
reason to visit. It ran to 113 words in a single paragraph, its first sentence
restated the headline, and the detail the paid search had found was spread thin
instead of being given a place.

Every rule above is one of those.
