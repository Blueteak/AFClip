# CLI performance

## Repeated editing

See [the editing-loop measurements](../../docs/cli-edit-loop.md) for repeated
inspection, mutations and library queries. Keep returned revisions and changes,
use focused inspection, and combine related edits into an atomic `apply` batch
when they belong to one undo step. This avoids process launches and repeated
project saves without weakening conflict checks.

CLI entry points enable Node's module compile cache before loading command code.
Set `NODE_DISABLE_COMPILE_CACHE=1` to disable it. This does not cache responses or
project state, and command output contracts are unchanged.

## Output tokens

`params` and `param-set` accept `--group transform|timing|audio`. Native parameter
summaries omit editor labels and steps. Use `params --full` for declarations
and exact stored overrides. Timing queries with `--at` add
`evaluated.sourceSeconds` in request order. A held frame can make some keys
unreachable. Their time is shown as `{source:{num,den}}` in curve summaries.
Compact clip output omits empty timing and audio groups and centered crop
defaults (`cropX` and `cropY` 0.5, `zoom` 1). Audio-only reviews add
`loudness.integratedLUFS` and `loudness.truePeakDbTP`, each null if unmeasurable.

Measured with `tiktoken` / `o200k_base` on Windows, root help took 114 tokens,
animation help 235, audio help 277 and recipes 292. A four-second portrait
edit with a four-point speed ramp used 168 tokens for five timing samples
and 129 for a two-clip WAV review with an explicit output path.

`af-clip review` waits by default. Completed reviews return job ID, kind,
status, absolute output path, project revision, sequence ID and exact
half-open timeline range. Video adds dimensions, frame rate and frame count.
`audioClips` counts inputs to the mix, including zero for a silent bed. It is
absent with `--no-audio`. `--audio-only` omits picture fields. Use `--full` for
the complete job and render statistics. Pending, failed and cancelled jobs
retain their normal status and diagnostics. Invalid ranges include `timelineEnd`.

Measured with `tiktoken` / `o200k_base` on one second of a 720p24 project
using generated cache paths on Windows, the MP4 with sound took 153 tokens,
picture alone 145, WAV 125 before loudness readings. Current focused review help takes 207.

`af-clip preview <project-dir>` returns the player window's process ID once it opens.
A six-digit PID takes 12 tokens for the complete response with `o200k_base`.

`af-lib locate-media --id ASSET_ID --path PATH --wait` returns the job ID and
counts of reconnected and still-missing verified sources. Unreadable paths add
an `unreadable` count. Without `--wait`, a pending job returns its ID and
status. `--full` includes the job record. A completed two-source recovery
measured 39 tokens with `tiktoken` / `o200k_base`.

`generation-start/select/accept` follow the edit-delta contract. Deltas include only
changed generation records; ordinary unchanged jobs are omitted. `--full` keeps
complete snapshots. `generation-status` returns 30 slots by default, max 100, with
`nextOffset`; a clip ID focuses one job and retains every take's exact duration,
settings and actionable IDs. `generation-voices` returns up to 100 voices with
`nextPageToken`; `--full` adds each voice's `previewUrl`. `generation-start --wait`
emits only final job status.
Measured with `tiktoken` / `o200k_base`: two-take SFX status 351 tokens, 22-voice
list 629 tokens, focused generation-start help 238 tokens.

`agent providers` includes Codex's resolved `defaultModel` and per-model
`serviceTiers` with provider-reported IDs, labels and descriptions. These let
clients enable Fast/Ultrafast only when the signed-in account's catalog offers
them, without another capability query. `settings` accepts Codex `serviceTier`;
new conversations retain it. A seven-model Codex discovery response measured
335 → 516 tokens with `tiktoken` / `o200k_base` after adding this metadata.

The goal is the fewest tokens per completed task, with enough information for the
next action. Omit expected defaults and unchanged state; preserve IDs, revisions,
exact boundaries, pagination, warnings and errors. Keep diagnostics accessible,
avoid cryptic abbreviations, and measure output with a named tokenizer. Smaller
responses that force repeated discovery calls are not an improvement.

Both CLIs emit single-line JSON by default. `--pretty` restores indentation;
`--full` includes default-valued fields and complete edit snapshots. Use both for
the previous response format. The `ok` / `result` envelope remains. Stored data,
GUI events and HTTP responses without an explicit `response:"changes"` request
are unchanged.

Default output omits these known values:

- Completed library response envelope: `status:"complete"`. Pending and failed states remain.
- Project inspection: `renderLock:null`.
- Sequences: inactive `timeline` bodies. `sequences` and `inspect --collection sequences`
  retain IDs, names, revisions and `project.activeSequenceId`. Use
  `inspect --id SEQUENCE_ID --full` for an inactive timeline. Active tracks, clips,
  folders, transitions and markers remain in the top-level project arrays.
- Clips: volume 1, mute false, speed 1/1, sourceIn/fadeIn/fadeOut 0/1,
  null linkId/generationId, empty effects/volumePoints/text/params, and default transform components
  x/y/rotation 0, scale/opacity 1, fit `fit`.
- Tracks and folders: disabled/locked/collapsed false and null folderId.
- Library assets and ranges: deleted/purged false, empty notes/tags/takes/blocks/
  annotationTracks/references/ranges, availability `available`, sourceStatus `verified`.
- Text fields: overridden false, value equal to default, and an empty missing list.
- Jobs: null queuePosition; completed progress 1 and phase Ready/completed.
  Completed artifact job results omit fields already present in `artifact`.

Omitted fields have the values above. IDs, revisions, pagination, non-default
values, errors and user-authored metadata remain. Use `--full` when passing output
to a consumer that requires explicit defaults or complete project objects.
`af-lib --fields` retains explicitly selected fields, even defaults.
`af-lib call` retains the complete API response.

Default media metadata summarizes FFprobe streams and format: codecs, dimensions,
pixel/audio format, time base, frame rates, duration/start time, frame count,
color, disposition, tags and side data remain. Ancillary diagnostics are available
with `--full`; this summary is not a complete probe record.

`source-inspect` and library `preview` replace full PTS arrays with `frameCount`
and `timing.first`/`timing.last`. Explicit `--start-frame N --frame-count N` returns
stored timestamps. `af-clip source-frames` and `af-lib frames` return exact ticks
and their time base, with 120 entries by default and a 10000-entry limit per page.
Continue at `nextFrame`; null means the final page. `--full` without a window
returns the whole index. Empty/unprepared indexes reject window requests.

`af-clip params` lists one clip, effect or transition's parameters in declaration
order, then undeclared data-text fields. Each has `id`, `type`, declared constraints
and either `value` or `curve`; `default` appears only when overridden, so a `curve`
without `default` is the bound default curve. `inactiveCurve` is a kept curve while
the value is constant. Points are `[at,v,ease?]`: seconds from the visible start
(transition start), rounded to 0.1 ms, linear ease omitted, named eases by name.
`--at` adds `evaluated` values for animated number/color parameters only, rounded
to 4 decimals. `param-set` returns the edit delta without the edited clip or
transition object; `params` summarizes the edited parameters instead. `--full`
restores the raw object/override, stored points and `paramSpan`.
Measured with `tiktoken` / `o200k_base` on a five-parameter animated title:
`params` 216 tokens (350 with `--full`), with `--at` for three times 281,
transition `params` 155, one-point `param-set` 186 versus 3,014 with `--full`;
the raw edited clip alone (`inspect --id`) is 528. `help param-set` is 445.

`af-clip inspect --id ID` or `--collection NAME` returns selected items, project
settings and relevant revision keys. `--since REVISION` instead returns changes
from retained undo/redo history; it cannot be combined with filters. Expired
history returns `HISTORY_UNAVAILABLE`, requiring a fresh inspection. Full output
does not cancel explicitly requested filters or windows.

Top-level help is a command index. `help COMMAND` includes its usage and contract.
`help transform` covers clip placement, defaults and an example edit in 224 tokens
with `tiktoken` / `o200k_base`. `help all` retains the full reference.
Library `schema` remains machine-readable.

Project edits return `baseRevision`, `revision`, changed `revisions`, and history.
`changes` contains new or changed objects grouped by collection, plus changed
project settings under `changes.project`. `removed` contains removed IDs grouped
by collection. `order` contains the final ID sequence for collections whose
existing order changed or whose additions were not appended at the end.
`removedRevisions` lists revision keys that disappeared.
Empty change sections are omitted. Command-specific results such as `media` and
`clip` remain available.

Sequence edits use the same delta contract, with sequence records under
`changes.sequences` and selection under `changes.project.activeSequenceId`.
Timeline `removed` IDs on selection leave the active view; the inactive sequence
still owns them. Default deltas omit inactive timeline bodies, so they reconstruct
the active view and sequence index only. Use `--full` for a complete snapshot.
Copying, selecting and renaming are undoable, revision-checked operations. Media
and project settings are shared; normal timeline edits and renders use the selected
sequence. Existing projects open as `Sequence 1`.
A two-sequence listing with two clips, a folder, marker and dissolve in its inactive
timeline measured 199 tokens compact versus 554 with `--full`, using
`tiktoken` / `o200k_base`.

Changed objects replace their previous versions, with omitted defaults restored
as described above. Revision-only changes appear only in `revisions`; this avoids
repeating every media record on undo/redo. Apply those revisions to cached objects
as well. `inspect` still returns the whole project. Use it if your cached revision
does not match `baseRevision`, or use `--full` on the edit itself.

The engine computes changes inside its command queue, without an extra CLI
inspection request. An already-running engine from before this change continues
returning full snapshots until it restarts.

`af-lib --wait` emits only the final response. Add `--progress` for state/phase/queue
changes on stderr. Elapsed-time-only heartbeat messages are no longer emitted.

Capture comparable outputs without modifying an existing project or catalog:

```sh
node benchmarks/cli/tokens.mjs /path/to/output.json /path/to/project
```

The capture includes thirteen samples from disposable CLI calls and the repository
example edit. The example marker insertion is simulated; the small-project edits
run through the actual CLI. It stores original, compact snapshot and current strings for
counting with any model tokenizer. Recorded `o200k_base` measurements are in
`docs/cli-tokens.json`. The example marker edit falls from 26,264 original tokens
to 18,139 after whitespace/default culling, then 124 with changed-state output.
Current example inspection is 15,327 tokens versus 26,205 originally. Top-level
help is 180 tokens for af-clip and 178 for af-lib, down from 1,489 and 707.
Progress savings are additional and depend on job duration.

Full inspections and waveform sample arrays remain substantial. They carry useful
state, so this change preserves them. Library search/overview already use compact
metadata, and waveform `--summary` remains available when sample arrays are
unnecessary.

`af-clip agent list` returns `items` with conversation ID, provider, status, anchor
and the latest request capped at 400 characters. Defaults to 50 discussions,
maximum 100 per page; `nextOffset` continues. `context` includes the last GUI
snapshot with `receivedAt` and at most 20 discussion summaries; `moreDiscussions`
directs callers to `list`. These snapshots can outlive the GUI.

`agent read ID` returns 20 messages by default, maximum 100, with `nextOffset`
when more remain. Tool messages retain the command line and mark omitted output
with `outputAvailable:true`. Image references retain ID/name, not image bytes or
local storage paths. Empty pending requests, false queue/cancel flags, provider
settings and repeated captured context are omitted. `--full` retains complete
messages, diagnostics and controller metadata. Create/send/respond/stop return
ID, provider, status and any pending input/error; settle returns an empty result.

A disposable three-discussion session, with real Codex/Claude CLI edits and an
image-backed clip trim, measured with `tiktoken` / `o200k_base`: list 270 tokens
versus 12,916 with `--full`; trim-conversation read 1,427 versus 5,488 with
`--full`. Provider transcripts and GUI state are unaffected by these omissions.

## Latency

Run against a 1080p60 fixture built by `benchmarks/macos/project.ts`, with local sources at least 19 seconds long:

```sh
node benchmarks/cli/run.cjs /path/to/project .cache/cli-measurement
```

Requires Node 24 or newer. The destination must not exist. The script copies the edit and graphics, references original media, and uses a separate library catalog. It closes its project engine and library when finished. No user project or catalog is edited.

Measures process-inclusive inspection, markers, undo/redo, three repeated one-second software exports of plain footage, a dissolve and an HTML title, PNG rendering, library import/search, cold/warm exact frame indexing, waveforms and a frame artifact. All exports receive full decoded-frame verification. The range labels assume the Mac fixture's layout. A different edit needs corresponding range changes.

`results.json` contains hardware, elapsed command times, render statistics and job timings. MP4/PNG outputs remain beside it for comparison. The first export has cold application timestamp caches; later exports reuse them. OS caches are not flushed. Run comparisons serially, with the same Node version and source files. Export and project source `--wait` poll every 100 ms. Library waiting starts at 25 ms and backs off to 100 ms; use the recorded worker/job timings to distinguish processing from polling.

To measure repeated/skipped source frames, using the first video of an existing project:

```sh
node benchmarks/cli/speeds.cjs /path/to/project .cache/cli-speeds
```

The first video must contain at least 11 seconds. This creates separate two-second edits at quarter speed, four-times speed, and a still extracted from the same video. Each uses translation, scaling and rotation. Three exports per case receive full verification. `speeds.json` includes source upload/reuse counts; generated media remains available for exact before/after comparison.


Library search summaries include nonempty `blocks` on assets and ranges. These
are parent-source intervals `{start,end,text?}` in seconds, end exclusive, marking
unusable footage. Consumers should subtract their union when choosing usable
portions, including portions within Takes or named ranges. Inspect and `--full`
search preserve the saved blocks; an absent or empty list means no exclusions.

Measured with `o200k_base`: a representative compact asset response is 61 tokens
without exclusions and 91 with two blocks including reasons, a 30-token increase.
Assets without blocks retain their existing response size.
