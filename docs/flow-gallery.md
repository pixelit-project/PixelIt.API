# Flow Gallery

The gallery stores PixelIt screens, native alert recipes, and complete Node-RED flows and Home Assistant automations.
Universal and native flows are published after validation. The gallery uses the
same database, moderator sessions, and write rate limits as the Pixel Gallery.

- `GET /api/flows` returns up to 12 published flows and a `more` flag. Pass
  `search`, `motion`, `sort` and `offset` to browse. Set `type` to `universal` or
  `node-red` or `home-assistant` to filter by format. The optional
  `X-PixelIt-Rating-UUID` header adds the connected device's vote.
- `POST /api/flows` accepts `name`, `description`, `author`, and either a
  `screen` with an optional `duration` in whole seconds, a `nodeRed` array,
  or a `homeAssistant` string containing YAML or JSON.
  For native recipes, an optional `exampleScreen` overrides the gallery preview
  without modifying the alert or action. The listing exposes it as `previewScreen`.
  The response contains the flow ID and a status of `published`.
- `POST /api/flows/preview` accepts the same source fields as a submission and
  returns preview data without publishing the flow. Pass `includePreviewOptions: true`
  to identify native recipes eligible for a custom preview.
- `POST /api/flows/:id/rating` accepts `stars` from 1 to 5, with the same
  UUID header as Pixel Gallery. A new vote replaces that device's previous vote.
- `POST /api/flows/:id/report` accepts a `reason` of up to 1,000 characters.
  Only one unresolved report is kept per published flow.

## Complete flows

Set `complete: true` with a Node-RED export array in `nodeRed` or a Home Assistant
automation in `homeAssistant`. The Home Assistant source needs top-level trigger
and action blocks. An optional `exampleScreen` takes a PixelIt screen object.
When available, the service can also derive a preview from the automation.

Send the source to `POST /api/flows/preview` first. The response includes
`prepared.source`, the exact JSON or YAML that will be public, together with
`prepared.platform` and `prepared.confirmation`. After reviewing the source,
send the same input and the confirmation value as `confirmation` to
`POST /api/flows` with the gallery metadata. The prepared export is limited to
64 KiB. The API handles the export as data. It never runs the flow.

The preparation clears Node-RED PixelIt Core connection settings, replaces
recognized PixelIt screen HTTP URLs with `http://pixelit.local/api/screen`,
and uses `light.pixelit` for Home Assistant PixelIt action targets. It removes
common credential fields and Home Assistant's internal automation ID. Review
code, templates, comments, and other configuration values for any remaining
credentials or personal data before publishing.

Use `GET /api/flows?complete=1` to include complete flows alongside existing
entries. Complete entries have `recipe.kind: "complete"` and
`recipe.version: 1`. Fetch their source on demand through
`GET /api/flows/:id/export`. Only published exports are available. The response
includes the platform, version, kind, and original prepared source.

Review submissions and reports under **Flow moderation** in the admin UI.
The summary shows global counts for all flows, pending submissions, published,
hidden and rejected flows, and published flows with an open report. Reported
flows are included in the published count. The admin queue accepts
`includeCounts=1` to include these totals in its response.
Expand the code section to see highlighted JSON or Home Assistant YAML.
Connected moderators receive grouped [Telegram notifications](telegram.md)
for new reports. Entries waiting for approval from earlier releases remain
in the review queue.
Moderators can publish or reject submissions and dismiss reports, hide reported
flows, or restore hidden flows. Decisions appear in the shared **Moderation log** under **All** and **Flows**.
See [flow statistics](moderation.md#flow-statistics) for complete export downloads and ratings.
Database backups include flows, votes, reports and decisions. Restoring a backup
from before Flow Gallery preserves these tables.

A supported native Node-RED alert uses Inject, Screen Init, Text, Alert Screen
and Core, with optional Debug and an optional known font-normalization step.
The API parses the graph without executing nodes, derives the default screen
and duration, and discards Core settings and auxiliary nodes from the upload.
The WebUI generates the native export with a fresh Core node.

Alerts with fixed content are universal regardless of source. Home Assistant
`pixelit.show_alert` actions with fixed Gallery icon IDs embed the icon
pixels so exports work without the original Home Assistant action. Node-RED
alerts using an input message reference stay native. Named Home Assistant
screen saves, time automations and actions with templates also stay native.

For Home Assistant, submit a standalone `pixelit.set_screen` action with text
or an icon, or a complete time-triggered automation with top-level
triggers and actions. Choose options belong inside the automation, and any
trigger IDs they reference must be defined in the same automation. Supported flow controls
include trigger, light state and time-template conditions, Choose, delays, and
repeat-while blocks with a bounded repeat index and a final delay. For screen
and alert fields, the import accepts combinations of supported read-only
template expressions, including entity reads, filters, arithmetic, comparisons,
conditional values and literal mappings.
The API parses the expressions without
running them. Template statements, arbitrary methods and unsupported actions
are outside the supported format. A shared template targets a single display. Both actions and
state conditions use the placeholder `light.pixelit` in the exported YAML.
Native actions can also use weather icon maps with literal IDs, temperature
messages from sensors, and whole-number speed readings with a fixed
`kmh` or `km/h` suffix from sensors or weather wind attributes. Numeric checks
on the same readings can control visibility. A standalone `set_screen` action may use `{{ pixelit_display }}` as its input target.
Its recipe includes an example preview with static sample text and a Gallery
icon ID when configured. An icon template can use two literal IDs selected
by a day-of-month countdown. The preview uses the ID for the days before
the countdown date. For a weather map, it tries the fallback ID first and
then the remaining IDs. For other templates, literal result IDs are extracted from
conditional branches, random lists and literal maps where possible. The WebUI
resolves candidates through the shared `GetBMPAll` catalogue and displays a red X
if none are available, including when an icon depends entirely on live state.
Preview text uses sample values and preserves literal prefixes and suffixes.
