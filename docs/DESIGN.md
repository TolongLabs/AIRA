# AIRA Web Design Contract

This document is the visual contract for the AIRA web console. It defines routes, shell
behavior, surfaces, type, and interaction rules so review and implementation share one reference.

[AIRA Design System (public, read-only)][aira-figma]

## Source of truth

**The live dashboard is the current source.** Take colors, cards, controls and type from
`site/src/dashboard/shell.css`, for new mockups and for code. This file holds the rules behind them. Where the Figma
file differs from the live dashboard or from this file, Figma is out of date.

The Figma file above holds three pages: Rules, Design System and Website. Its Website page still shows an older
dashboard. When [issue #619](https://github.com/TolongLabs/AIRA/issues/619) has redrawn its screens, Figma becomes the
authority again, and this section says so. From then on, a change to the look of the dashboard updates Figma too.

New screens still need an approved Figma mockup first.

## Canvas and shell

Design targets desktop at 1440 by 810 and phone at 396 by 704. Desktop uses the full shell
with an expandable sidebar and multi-column content; phone collapses to a single column and
moves navigation into a drawer reached from the header. Intermediate widths interpolate
between these two arrangements without introducing a third.

The sidebar and content share a fixed viewport height. Content scrolls inside the workspace. Spacing and tonal
surfaces separate sections. Loading placeholders follow the geometry of the pending content.
The expanded sidebar measures 248 pixels and the compact rail 80 pixels, and both keep the
same order and active state. Both use the same fixed leading icon column: the glyph,
navigation icons and theme icon stay at their compact coordinates while the outer edge
and the workspace move together. The text is clipped by the expanding edge and fades
in or out without altering the icon layout. The transition can reverse in place;
reduced motion switches immediately. The Japanese-inspired robot head has a transparent background. Its ink is true black #000000 in Light
and true white #FFFFFF in Dark, with no coloured backplate and transparent cut-outs. It
sits to the left of the Brand text and the pairing stays fixed across themes and widths;
the compact rail keeps the glyph only. Mouse or keyboard focus crossfades the glyph to the
collapse icon, and the compact rail glyph expands in place. Activating it collapses or
expands the sidebar on the same route, preserving the current active route. The hit area
is 44 pixels and collapsing never depends on hover alone. On phone, the top glyph in the
header opens the drawer and the same glyph inside the drawer closes it. A theme control
lives in the sidebar. The active sidebar indicator uses the ObsidianUI Dashboard Shell shared-layout motion and follows the route. Reduced motion changes the indicator immediately.

## Destinations

The console has seven destinations sharing one shell: /overview, /chats, /characters,
/library, /automations, /markets, and /system. Overview is the first page at /overview:
health status, active and pending chats, the next routine, and one compact Library summary
in a responsive, full-width bento with service readiness, chat distribution, a scheduled agenda library composition and a thirteen-week inbound traffic calendar. Overview is compact and read-only with linked diagnostic headings, leading with one dominant diagnostic and smaller paired tools beside it.

Chat Directory rows use fixed 34-pixel rounded-square avatars. Group and direct chat icons sit
at the center. An uploaded portrait fills the same square.

Chats is a directory with per-chat settings at `/chats/:id/settings` across six tabs:
Character, Reply, Features, Quiet Hours, Access, and Send Message. A local value overrides the shared
default, and Use Defaults removes that override and returns the chat to inherited behavior.
The manual composer in `/chats/:id/settings#send` is owner-authored plain text for one known group
or direct message with a 4000-code-point maximum. It is manual text sent without a model
call.

Characters is a searchable, filterable, sortable persona directory with a Create dialog for Agent, Manual and Import and up to five compact persona cards per row and three rows per page. The three Website cover illustrations share one crop and caption layout. Per-persona tool wording is edited at `/characters/:id/footer`,
where labels run 1 to 40 UTF-16 code units and each persona holds up to 50 expressions. The
WhatsApp simulator opens in a new tab so previewing never loses editor state. Library holds
items and their graph, Automations groups Routines and Agents, Markets groups
watchlists with alerts and digests, and System gathers health, host settings, and appearance.

## Standalone First Run

The existing shell, tokens and seven destinations remain the visual authority. A standalone installation
uses the same Overview bento and navigation as a host-managed one. Until the owner confirms a WhatsApp reply,
one compact strip sits above the cards: a short progress count, the next action as text, and one primary
control. It uses a single row on desktop and stacks on phone, and the cards keep their order and size when it
disappears. Cards without a source on this installation keep their heading and position and state the reason in
words. State is never conveyed by color alone. Service Health in System holds the full progress list.
The model step links to Host Settings, where the existing field, input, button and error patterns
edit model targets and a write-only password field. A saved revision is distinct from the applied
revision; applying displays pending progress and rechecks the server, not a premature success toast.
The Hermes task is a selectable command block, copy action and status, with no host execution.
The character step sends the owner to the Chats directory, in the order that [Owner Site](trd/site.md) gives.
Host-only destinations stay in the navigation, are clearly unavailable in standalone and retain their
existing routes and visual treatment in legacy. On phone, the tasks stack with full-width fields;
loading, offline, error, retry and keyboard states follow the shared controls.

## Setup and Request Screens

These screens ask the owner for one thing at a time, so what waits for the owner leads and everything else is quieter.

- **Setup strip:** five short bars show the progress beside the count. They are decoration; the count says it in words.
- **Setup Progress:** a checklist. A finished step has a check, an open one its number, a skipped one a dash.
  The next step alone has a tonal fill, and it holds the next action with its one control.
- **WhatsApp Connection:** the code and the steps on the phone stand side by side where the pane is wide enough, and
  stack on a narrow one. A number the owner has to compare is set at display size.
- **Requests:** the waiting chats use the full width above the approved and the declined ones, which share a row. A chat
  is one compact tile: who it is, its decisions beside it, and its facts in columns. An empty list is one line.
- **Numbers and times:** a phone number is set in the interface typeface with tabular figures. A time says how long ago
  it was, and below it the date, the time and the time zone.
- **State:** a small tonal label with the state in words. Color never carries it alone.
- **Model editor:** in each role the fields that must be filled come before the optional ones.

## Tables and bulk actions

Tables with a bulk action support multi-select with pagination once the page limit is exceeded, and selection
survives page changes within the view. Bulk actions appear in a viewport-centered bottom
island that is 36 pixels tall and visually thin, with 44-pixel hit areas and a 16-pixel
bottom inset. The island only offers actions relevant to its table and dismisses when
selection clears. A table without a bulk action shows no checkboxes.

## Save Bar

A settings page with changes that are not yet saved or applied shows one floating save bar. It is the bulk action
island with words in it: the same position, surface, shadow and 44-pixel hit areas. On a narrow screen its text
and actions wrap inside the island.

| State              | Bar Shows                                                    |
| ------------------ | ------------------------------------------------------------ |
| Unsaved Edits      | **Unsaved changes**, **Discard changes** and the save action |
| Saved, Not Applied | **Saved, not applied** and the apply action                  |
| Applying           | **Applying changes** with a progress mark and no action      |
| Nothing Pending    | No bar                                                       |

- Saving and applying stay two steps. The bar replaces the page's own Save and Apply buttons.
- The page ends with space for the bar, and a focused field scrolls clear of it, also when the window shrinks.
- The bar text is a polite status, and it alone announces its changes. A refused save keeps the draft and shows the
  reason in the bar.
- Apply takes only a press that began after it had stood usable for half a second. The second click of a double
  click and a key held from the save do not apply.
- A failed read while an activation is followed keeps **Applying changes**, up to the deadline.
- When a pressed button leaves the bar, focus stays on the bar. When the bar leaves, focus goes to the page heading.

## Field Marks

A form that mixes needed and free fields says **Required** or **Optional** beside each label, in words. The hint
below the field says what an empty value means. Both are the control's accessible description.

## Surfaces, layout, and modality

Appearance lives at /system/appearance for the dashboard owner and device, not per chat.
The base pair is white and black with six original AIRA finishes and twenty five-stop
[reference-inspired gradient palettes][textured-gradients]. The palette gallery shows each
curated pairing at full color; selecting a palette also selects its recommended texture.
The owner can then choose any finish independently. The live sample and dashboard
blend the gradient stops toward the light or dark canvas to keep reading contrast.
The selected palette also supplies the reading surfaces, inputs, dialogs, selection accent
and focus color in both modes. Palette stops are blended toward mode-appropriate neutrals
for contrast; glass and solid surfaces use the same tint at different opacity. Semantic status
colors retain their meaning. The original AIRA palette and forced-colors presentation stay
unchanged. The reference is credited here, not in the dashboard.
Navigation retains the shell during location changes. Reduced motion falls back to the static finish.
Smooth navigation glass uses white at 32 percent in light mode and smoked neutral at 36 percent in dark mode.
Content cards use white at 73 percent in light or charcoal at 82 percent in dark.
The outer shells diffuse the canvas behind a directional edge highlight. The active finish
selects a bounded frosting profile: smooth gradients use lighter diffusion, fine grain and
etching use moderate frost, and geometric, digital and coarse relief textures use deeper
diffusion and a denser palette-tinted fill. The texture stays crisp in the gutters and
remains recognizable underneath the sidebar and content shell: the filtered backdrop
blends with the raw texture at a finish-specific strength, independently of the tint
and reading-card coverage. The miniature live preview uses the same treatment.
Profiles follow the chosen finish independently of the palette.
Solid reading surfaces and reduced transparency use opaque panels. Borders stay restrained and gutters shared, keeping the quiet bento base
plane calm. Each view leads with one dominant diagnostic (never a fake chart) and smaller
paired tools, stacking to a single column on phone.

The agent setup dialog pairs a selectable prompt and its copy action with links to Claude, ChatGPT,
and Gemini. Owners paste the prompt into their chosen agent and return to import the JSON file.
Toast feedback stays visible and accessible in the active dialog, including native modal dialogs.

Modals sit over a dimmed and blurred lower interface with a fill of 86 percent in light mode
and 91 percent in dark, and actions align right with Cancel first and primary last. Forms use
the shadcn field, label, description, and error pattern with custom controls layered on top.
Tabs use a tonal fill and heavier text for selection, visible keyboard focus, and arrow-key
navigation. The phone drawer uses a solid light fill, and motion, transparency, static
presentation, focus, and contrast follow reduced-motion and contrast guidelines throughout.

## Typography

Interface text uses Outfit, a free typeface under the SIL Open Font License, as the single UI
voice. Brand text uses Unbounded Bold weight 700 with +20% tracking (0.20em), reading
visually A I R A from source label AIRA. Headings use Title Case with leading labels.
Body sets at 14 pixels with 12-pixel labels, 24-pixel page titles, 18-pixel section
titles, and 36-pixel display sizes when a hero or major diagnostic calls for one. The
canonical specimens are [Google Fonts Outfit][gf-outfit] and
[Google Fonts Unbounded][gf-unbounded]. [Geist Mono][geist-mono]
is reserved for identifiers and code such as paths, keys, and literal values, never for
ordinary numbers or running prose.

### Copy Capitalization

All AIRA-authored headings, subheadings and leading text use standard English Title Case, on every route and in
both installation modes. This covers page, section, card, dialog, drawer and setup-step titles, the titles of empty
and error states, leading labels above a heading, and the introductory line below a heading.

- Capitalize the first and last words and every major word. Keep articles, coordinating conjunctions and short
  prepositions lowercase in the middle: "Connect Your WhatsApp Account", "Who Can Reply in This Group?".
- Keep established spellings: AIRA, WhatsApp, Hermes, API, DM, QR.
- An introductory line is one sentence directly below a heading. An explanation of several sentences is body prose.
- A single line that stands as an empty or error state is its title. A status sentence, a notice above loaded
  content, and a message of several sentences keep sentence case.
- Leave body prose, hints, placeholders, identifiers, commands, code, URLs, filenames, translations, and owner or
  sender text exactly as they are. A dynamic value inside a heading keeps its own spelling.
- Write the string in Title Case at its source. Do not use CSS capitalization or rewrite text at runtime. The
  accessible name of a control or region matches its visible label.

## References

The [official shadcn Field][shadcn-field] documentation defines the field, label, description,
and error composition used by every form. The [shadcnstudio bento grid][bento-grid] reference
informs the shared-gutter card arrangements behind overview and diagnostics. The
[ruucm/shadergradient][shadergradient] repository is the source for the optional gradient
layer. The live tokens remain the visual authority; these references define component behavior behind
the visuals.

[aira-figma]: https://www.figma.com/design/dKIeSHnu62q0MAIN8aNMk0/AIRA-Design-System
[gf-outfit]: https://fonts.google.com/specimen/Outfit
[gf-unbounded]: https://fonts.google.com/specimen/Unbounded
[geist-mono]: https://vercel.com/geist/mono
[shadcn-field]: https://ui.shadcn.com/docs/components/field
[bento-grid]: https://shadcnstudio.com/blocks/bento-grid/bento-grid
[shadergradient]: https://github.com/ruucm/shadergradient
[textured-gradients]: https://x.com/heydamir/status/2127852614994075657
