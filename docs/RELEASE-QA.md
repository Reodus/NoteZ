# 1.0.0 release verification

All interactive tests use disposable vaults and an isolated Electron configuration. They do not open the user's notes. `scripts/test-ui.mjs` prints the temporary artifact directory, including table screenshots and PDF/Word/HTML exports, for inspection.

## Reproduced issues and regression coverage

| Issue | Reproduction | Required result |
| --- | --- | --- |
| Failed save closes a tab | Edit a note, reject its write, close tab/vault or switch vault | Operation rejects and the dirty buffer remains |
| Native exit races saving | Type, then close; repeat with a failed write | Successful close persists the latest edit; failure keeps the window open |
| Cursor leaves a moved block | Drag `AAA` below `BBB` | Selection remains inside `AAA` |
| Moving detaches comments | Comment `AAA`, move it, undo and redo | Quote, anchor and text stay together |
| Grips miss rendered tables | Hover English and Persian tables in Live mode | Grip sits outside the table on its reading-start side |
| Drag leaves stale state | Start a drag, scroll near an edge, press Escape | Autoscroll works; cancellation leaves text intact and removes indicators/cursor state |
| Nested bookmark deletion fails | Put a group inside another group, then delete it | The nested group is removed |
| Duplicate group names confuse moves | Move a leaf between groups with the same title | Only the selected destination receives it |
| Quick resize drops the final width | Release before requestAnimationFrame executes | Final width is committed in LTR and RTL |
| Failed image/file paste removes selection | Select source text and reject attachment import | Original text remains intact |
| Import lands in a different tab | Start attachment import, immediately switch tabs | Link is inserted only in the original note |

## Note navigation and scrolling follow-up

A long-note regression reproduced a viewport change from 1985px to 1232px after switching tabs, and a delayed line-101 jump landing in a different note. Per-tab CodeMirror scroll snapshots now preserve the visible location. Cached states are patched for external edits and mapped to the changed document; caches are reset between vaults. Pending focus/line/table callbacks are cancelled or checked against the current note/state.

`scripts/scroll-cases.mjs`, invoked by the Electron suite, covers tab switching without moving the cursor, Source/Live editor remounts via an image tab, hidden-note disk edits, delayed line navigation and an old slow read racing an actual tab click. Virtual height estimates may change the absolute scrollTop after remounting, so those cases assert the same visible paragraph rather than an arbitrary pixel offset.

## Automated checks

- `npm run test:asm`: six assembly dialects.
- `npm run test:dir`: 13 direction cases shared with PDF behavior.
- `npm run test:comments`: UTF-16 positions, document edits, external re-anchoring and safe PDF metadata injection.
- `npm run test:stability`: real CodeMirror transactions/history, bookmark trees, serial writes/retry and resize cancellation cleanup.
- `npm run test:ui`: real Electron/CDP mouse dragging, rendered table grips, autoscroll/Escape, Source/Live modes at 900/1280 pixels, tab/file dragging, rename/move/link resolution, attachment failures and tab switches, exports, search, history restore, deletion recovery, encrypted folder sync and failed/native closing.
- `NOTEZ_TEST_LANGUAGE=fa npm run test:ui`: the same suite with the Persian RTL interface.
- `npx tsc --noEmit`, `node --check` for Electron entrypoints, `git diff --check`, and `npm run build`.
- `cargo test --manifest-path core/Cargo.toml --lib --offline`: 104 passed, 5 intentionally ignored. The added atomic-write regression also covers concurrent replacement and cleanup after a failed replacement.

Rendered table screenshots are inspected for grip/text overlap, checkbox and gutter separation, and correct LTR/RTL placement. The UI suite checks native shutdown persistence by reading the saved file after Electron exits.

## Platform and integration limits

Interactive verification runs on Linux/X11; CI uses Xvfb. The existing Windows/macOS build jobs remain responsible for their platform builds. The tests exercise encrypted folder sync; they do not require live WebDAV/S3 credentials. Existing optional/credential-dependent Rust tests remain ignored. Packaging is prepared locally; this document does not assert a published GitHub release or successful remote workflow run.

## Post-release Live scrolling investigation

The earlier navigation tests did **not** verify continuous reading of a long mixed Persian/English note. They established fixes for tab/navigation jumps, not for every report of jumping within Live preview.

The supplied 588-line note exposed two interacting layout problems:

- Recreated image widgets briefly lost their dimensions. On an upward 400px wheel step, the same text moved as much as 1076px in a copy with replacement images. Missing-asset labels also collapsed during asynchronous resolution (a separate 25px shift in the supplied note without assets). Known image dimensions and missing labels are now restored synchronously; missing assets are still retried and the cache is scoped by vault and note.
- Viewport-only styles were removed from CodeMirror's retained offscreen cursor line. Its font size changed, invalidating measured paragraph heights. Short styled code lines could also be mistaken for the default text metric sample. In a narrow editor, repeated metric changes left the height model inconsistent with the rendered lines, and coordinate lookup threw. Height-affecting styles now live in a document state field; styled headings/code/markers use a text wrapper so they are not sampled as unstyled body text. No CodeMirror internals or dependency versions are patched.

`npm run test:reading` uses a synthetic mixed-direction note with long wrapped paragraphs, headings, code, present images and a missing image. It sends native CDP wheel input in both directions at 1280/900px (including fractional device scaling), measures the same text position before and after each step, verifies offscreen cursor styles, clicks/types/undoes, checks missing-image recovery, and verifies the saved Markdown is unchanged. Geometry-loop warnings fail the test. The first version of the test failed on the old code with a 118.6px excess movement; increasing the tolerance was not used to hide the failure.

Optional local reproduction (only a copy is edited):

```sh
NOTEZ_SCROLL_FILE='/absolute/path/to/note.md' npm run test:reading
NOTEZ_TEST_LANGUAGE=fa NOTEZ_SCROLL_IMAGES=1 NOTEZ_SCROLL_FILE='/absolute/path/to/note.md' npm run test:reading
NOTEZ_READING_MODE=source NOTEZ_SCROLL_FILE='/absolute/path/to/note.md' npm run test:reading
```

`NOTEZ_SCROLL_IMAGES=1` supplies repository-icon stand-ins for bare PNG embeds in the temporary vault; it does not reconstruct the original attachments. The user's note and its contents are not committed. Logs, text-anchor traces and screenshots stay in the printed temporary artifact directory. Initial font loading and window resizing settle before wheel measurements; this suite does not claim to freeze layout while a user deliberately changes fonts or window dimensions.

The supplied note with image stand-ins passed 524 wheel steps and 14 click/type/undo cases in the Persian interface across both widths on Linux. Final checks also passed 336 Live wheel steps without the attachments at 900px, 180 Source wheel steps at 1280px, and seven click/type/undo cases in each. The synthetic fixture passed 264 steps plus image aspect-ratio and missing-asset recovery checks.

The general Persian smoke suite passed its interaction, persistence and export assertions. Its rapid Source tab/remount setup still emits two `Measure loop restarted more than 5 times` warnings; the visible-paragraph preservation assertions pass. These are recorded separately from the continuous-reading test, which fails on geometry-loop warnings and emitted none. This follow-up does not assert that every possible layout warning has been eliminated.

CI now includes the reading test on Windows as well as Linux/Xvfb. A locally passing Linux run is not a claim that the Windows job has run or that the friend's exact Windows setup has been verified.

## 1.0.2 CI startup correction

The Windows 1.0.1 reading job failed before exercising the editor: CDP attached while the initial application document was still loading, and `/src/core/store.ts` was imported from a context without the Vite origin. The harness now waits for a page target and for the expected application origin with a complete document before importing editor modules, including after the Persian-language reload. Only context-replacement errors during navigation are retried; actual module/application errors still fail. CI deliberately delays initial HTML by 1500ms to exercise this startup ordering. Failure diagnostics (stderr, exception details, screenshots and reading traces) are uploaded as artifacts on both platforms.

## 1.0.3 reading-test click destination

The Windows 1.0.2 job completed the 1280px wheel test, then failed the `line 74 must be reachable for editing` assertion. The harness scrolled the paragraph's start but tried to click 20 characters later after a fixed 250ms delay. It now scrolls that exact target character and waits up to five seconds for coordinates inside the editor. Failure still fails the test and records geometry; no paragraph is skipped. A further assertion checks the real click lands in the requested paragraph before typing. A narrow 900px run with `NOTEZ_READING_FONT_SIZE=22` passed 298 wheel steps and four click/type/undo cases, exercising paragraphs taller than the viewport.

During local validation of this harness-only change, one complete run also failed a separate upward wheel assertion at line 80 before the edit checks (trace `/tmp/notez-ui-ikXPL5/reading-1280.json`). The wheel thresholds/checks are unchanged. This click-destination correction does not claim to resolve that intermittent wheel failure.

## 1.0.4 editor interactions and reading target materialization

Enter in the rendered document title now commits YAML and focuses the first body line. Clicking the blank space to the left of a final LTR run in an RTL line selects the logical line end; normal selection and dragging remain handled through CodeMirror's mouse-selection API. Image-source grips use the source row's bounds and text height so an inline preview cannot move the grip down or leave it over the path. `scripts/editor-cases.mjs`, called by the UI suite, covers title commit/focus, mixed-direction clicks in Live and Source modes, and a tall image preview with a Persian filename.

For the Windows 1.0.3 reading failure, the harness now selects the exact target while requesting its scroll, matching application navigation and keeping that position rendered while CodeMirror measures virtualized paragraphs. It moves the caret back to the beginning before the actual mouse click and still requires the target to stay visible, the click to land in the requested paragraph, typing to leave the caret visible, and undo to restore the exact source. No reachability or wheel assertions are skipped or relaxed.

Linux validation passed the full Electron UI suite, default reading at 1280/900px (264 wheel steps and eight click/type/undo cases), and 24px reading at 900px (346 wheel steps and four edit cases). Type-checking, the Vite build, direction, comments and stability checks also passed. The rapid tab/remount setup still emits the previously documented geometry warnings; continuous reading emitted none. Windows CI and release packaging must verify their own results after the version tag is pushed.

## Interface and Markdown audit

Each row names the trigger and expected result. The check column names a
specific automated assertion where one is present. Manual rows are coverage
gaps and require a disposable vault. On Linux the audit runs through
`npm run test:ui` in English and Persian. CI still uses Xvfb by default.

| ID | Trigger and acceptance criterion | Check |
| --- | --- | --- |
| A1 | Export Markdown to the source or a hard-link alias. The original bytes remain unchanged. | `markdown_export_rejects_source_alias`, audit A1 |
| A2 | A note write fails, then the user undoes to the saved version. Flush never replays the older failed write. | Stability A2 |
| A3 | Edit the source block while creating its link. Rebase a safe edit or cancel without discarding changes. | Audit A3 safe rebase and cancellation |
| A4 | Change tabs before Clipboard Cut/Paste resolves. Returning to the original tab cannot revive the edit. | Audit A4 delayed paste and delayed cut after switching away and back |
| A5 | Import into a CRLF note while editing above the insertion point. Preserve line endings and rebase the range. | Stability A5, existing CRLF and attachment cases |
| A6 | Leave a table while importing a file. The original cell receives the link or the saved link is offered explicitly. | Audit A6 delayed import to original CRLF cell; removed cell manual |
| A7 | Move a note away from a relative outgoing target. The target still resolves. | `move_rebases_explicit_relative_links_leaving_the_note`, audit A7 |
| A8 | Move an open tab and fail a rewrite after the rename. The UI reconciles to the actual path and reports any incomplete rollback. | Audit A8 success path; Rust `restores_original_path_and_bytes_when_a_rewrite_fails_after_write` and `reports_partial_rollback_and_keeps_external_edits` |
| A9 | Switch tabs with dirty database source, then change the file on disk. Keep the draft and flag the conflict. | Audit A9 |
| A10 | Capture to the open read-only note. The new entry persists in that note. | Audit A10 |
| A11 | Remove a single added file from Snapshot. Confirm, snapshot the old state and remove only that file. | Core `snapshots_diff_and_restore`; dialog path manual |
| A12 | Duplicate a dirty note or its folder. The copy contains the latest saved bytes. | Audit A12 dirty note; folder and failure manual |
| A13 | Select a PDF annotation and move focus outside the reader. Delete does not remove it. | Audit A13 checks Delete both outside and inside the reader |
| A14 | Change an existing graph link on disk. New data appears while surviving nodes retain position. | Audit A14 link-only update and failed refresh; visual node position manual |
| A15 | Clear or change search while an earlier request is pending. Old hits, errors and loading state cannot win. | Audit A15 stale error after fresh result; Clear and Vault context manual |
| A16 | Open a line result from Preview only. The active editor reaches the requested line. | Audit A16 |
| A17 | Classify a dotted folder and extensionless file by filesystem type. | Audit A17 |
| A18 | Create Vault with a nonempty folder containing no notes. No Welcome note is written. | Rust `welcome_creation_keeps_nonempty_folders_and_previous_vault_intact`; native picker manual |
| A19 | Remove and recreate the same attachment path. The file viewer recovers. | Audit A19 deletes and recreates an open image |
| A20 | Change an open background attachment. The unrelated foreground PDF is not remounted. | Audit A20 updates a background image while the PDF stays open |
| A21 | Read two PDFs at the same relative path in different vaults and follow a page link. Position is isolated and the link is consumed. | Audit A21 opens at an annotation and consumes the jump; cross-vault position manual |
| A22 | Ctrl/Cmd-click a Markdown link label in Source. The intended target opens. | Audit A22 clicks the label with Ctrl or Cmd |
| A23 | Copy embed links for same-named assets in two folders. The links resolve distinctly. | Audit A23 for root and nested copies |
| A24 | Select a view in one of two embeds. The other embed retains its declared view. | Audit A24 checks two named views on the same note |
| A25 | Edit a Task after a query result loads. Reject the old revision and refresh the checkbox. | Audit A25 injects a disk change before the conditional write, then verifies a fresh click |
| A26 | Reject a database write. The saved source and draft stay distinct and retry remains possible. | Audit A26 |
| A27 | Press Space/Enter on a focused flashcard control. The control's own action wins. | Audit A27 checks that the review shortcut leaves both keys to the focused control |
| A28 | Fail a flashcard restore. The same Undo can be retried and Grade is serialized. | Audit A28 injects queue refresh and Undo failures and checks a single Grade plus retry |
| A29 | Review a card sourced from another directory. Local assets and links use the card's path. | Audit A29 checks relative image and note destinations |
| A30 | Record and display Ctrl/Cmd plus minus. Parsing retains the minus key. | Stability A30; physical key manual |
| A31 | Browse for an in-vault directory. The platform-relative path is accepted and a similarly named sibling is excluded. | Audit A31 on Linux; configured on macOS and Windows |
| A32 | Close tabs visually right of a tab in RTL or LTR. Only those tabs close. | Audit A32 invokes the menu for both visual directions |
| A33 | Tab through Command Palette and dismiss it. Focus stays in the palette and then returns. | Audit A33 Tab, Shift-Tab and Escape |
| A34 | Pick a Help result on the current page. Scroll to its heading even when selected again. | Audit A34 switches targets and repeats the same result |
| A35 | Render two physical page sizes and then reuse both SVGs by hash. Each page keeps its own width. | `cached_preview_keeps_physical_page_sizes`; visual zoom manual |
| A36 | Apply Page setup in preview-only layout. The note buffer changes and persists. | Audit A36 Preview only write and Read only guard |
| B1 | Mix English and Persian siblings and children. Direction follows each item and its continuations. | `list_direction_contract`, audit B1, editor modes |
| B2 | Use aliases, URL, code and image markup in items. Only visible prose votes for direction. | Shared list fixture and editor modes |
| B3 | Begin English text with Persian digits. The number does not set direction. | Shared list fixture |
| B4 | Wrap a list inside a quote/callout. Marker and continuation use the logical start edge. | Shared quote fixture and audit B4 marker/border geometry; continuation geometry manual |
| B5 | Start numbering at 7, repeat raw 1s, and mix in a checkbox. Rendered numbers continue and the task retains its ordinal. | Audit B5 and core list rendering; full cross-format visual manual |
| B6 | Combine normal bullets with tasks in HTML and Word. Normal items retain markers. | Audit B6 rendered editor markers; full export comparison manual |
| B7 | Render a quoted table. Keep the original column count and preserve quote syntax when editing. | Audit B7 display; quoted-table write manual |
| B8 | Format a cell with underscore emphasis and literal code. Formatting stops at code boundaries. | Audit B8 |
| B9 | Render a span with explicit direction or alignment. Live/Read use those attributes after syntax is hidden. | Audit B9 direction, alignment and language |
| B10 | Render one-character highlight, underline, superscript, subscript and Setext. No unintended literal marks. | Audit B10 |
| B11 | Put comment delimiters in a fenced example. The example stays visible. | Audit B11 code/comment ranges |
| B12 | Put a footnote reference in a hidden comment. The first visible reference has number 1. | Audit B12 |
| B13 | End frontmatter with trailing space or after 200 lines. Live still constructs the Properties card. | Audit B13 long and spaced frontmatter |
| B14 | Embed a note containing a relative image from another directory. Resolve from the embedded note's path. | Audit B14 both Markdown image syntaxes; hover manual |
| B15 | Move the cursor off a chart while in Source. The complete fence stays visible. | Audit B15 Source and Read only toggles |
| B16 | Change the UI theme with a diagram open. Its SVG is rendered for the new theme. | Audit B16 renderer theme change; Mermaid-specific appearance manual |
| Direction control | Select several items and set a direction. The exact directives persist and Auto removes them. | Audit multi-selection save and portable Markdown; toolbar, context menu and Undo manual |

Linux verification passed TypeScript, Vite, `test:dir`, `test:comments`,
`test:stability`, `test:asm`, and the focused Electron audit. The complete
Electron suite passed in English and Persian using disposable vaults and
headless Chromium. The reading suite passed at 1280 and 900 pixels, covering
220 wheel steps and eight click/type/undo cases. The Rust suite reported 115
passed and five ignored. Windows and macOS results remain pending CI.

The follow-up audit passed in English and Persian on Linux. It included
late clipboard actions, attachment recovery, PDF navigation and focus,
stale task writes, independent database embeds, flashcard review and Undo,
visual tab direction, graph refresh, and repeated Help navigation. Rust
reported 118 passed and five ignored, including the welcome and rollback
failure cases.

Before merging future changes to asynchronous writes, cover the captured
destination and a late response. For Markdown syntax or direction, cover
Live and the affected export using a shared fixture. Require the relevant
checks for changes that can lose data, write to the wrong destination, or
regress supported exports. Manual cases in the table require separate
verification, including desktop reconciliation after a partial rollback and
inspection of markers across export formats.
