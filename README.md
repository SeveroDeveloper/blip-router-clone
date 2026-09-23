# Router Clone Script

Clones a Blip router, resources and all its child skills (flows, configs, global actions) from **one source** to **one or many targets**.

You can also **restrict the clone** to a named list of skills and/or resources, instead of always deploying everything.

## Prerequisites

- **Node.js** >= 18
- **npm**
- Access to the Blip portal with a valid JWT token (`portalToken`)
- The source router's authorization key
- The **source** router must have at least one published flow (step 9 reads the published configuration)

## Setup

```bash
git clone <this-repo>
cd router-clone
npm install
```

## Configuration

Copy the example and fill in your values:

```bash
cp config.example.json config.json
```

### Config fields

| Field | Description |
|---|---|
| **source.shortName** | Source router's shortName in Blip |
| **source.contract** | Source router's contract (tenant) |
| **source.key** | Source router's authorization key (`Key <base64>`) |
| **source.brandId** | Brand identifier used in skill shortNames (e.g. `pgtplan`) |
| **source.brand** | Human-readable brand name |
| **source.tier** | Blip tier: `standard`, `business`, or `enterprise` |
| **targets** | Array of target objects (see below). One source is deployed to each in turn. |
| **target** | *(legacy)* A single target object. Still supported — treated as `targets: [target]`. Use `targets` for new configs. |
| **targets[].brandId** | Target brand identifier for shortName derivation |
| **targets[].brand** | Target human-readable brand name |
| **targets[].fullName** | Display name for the target router in Blip portal |
| **targets[].shortName** | Target router shortName |
| **targets[].tenant** | Target contract/tenant |
| **targets[].imageUrl** | Avatar URL for the target router |
| **targets[].shouldBuildUsingBuilder** | Usually `true` |
| **targets[].channel** | Channel label (e.g. `WA`, `BC`) used in skill fullName derivation |
| **targets[].env** | Environment label (e.g. `PRD`, `HMG`, `BETA`) used in skill fullName derivation |
| **targets[].nameReplacements** | *(optional)* Per-target `{ from, to, scope }` rules. Overrides the top-level `nameReplacements` for this target — handy when targets differ by env (e.g. one maps `beta→hmg`, another `beta→prd`). |
| **nameReplacements** | Array of `{ from, to, scope }` rules applied when deriving target skill shortNames (default for every target that doesn't define its own) |
| **skills** | *(optional)* Allow-list of **source** skill shortNames to clone/deploy. Empty or omitted = **all** skills. |
| **resources** | *(optional)* Allow-list of resource names/ids to clone/deploy. Empty or omitted = **all** resources. |
| **portalToken** | Your Blip portal JWT token (get it from browser devtools after logging in) |
| **concurrency** | Max parallel requests for resource download (default: `5`) |
| **skillKeys** | *(optional)* Object mapping `shortName -> accessKey` for skills whose keys can't be resolved via BotFactory API |
| **cardId** | *(optional)* Task/card id. Prefixes the publication title: `[1064868] Deployed by automation` |
| **commitMessage** | *(optional)* Commit message. Appended to the publication description as `[Commit] <value>` |

### Publication message

Step 9 writes a publication entry that shows up in Blip's portal history. Its
title and description are built from the optional `cardId` and `commitMessage`
config fields:

```json
{ "cardId": 1064868, "commitMessage": "ADD options messages, new exceptions and studio" }
```

produces:

```
title:       [1064868] Deployed by automation
description: [flow, globals and configs] from jeepplanaiagenthandlerwahmg [Commit] ADD options messages, new exceptions and studio
```

Either field you omit is left out. With neither set the message stays as
before: `Deployed by automation` / `[flow, globals and configs] from <source>`.

### Multiple targets

Provide a `targets` array to deploy the same source to N routers in a single run:

```json
{
  "source": { "shortName": "mybrandrouterwabeta", "brandId": "mybrand", "tier": "enterprise", "...": "..." },
  "targets": [
    { "shortName": "mybrandrouterwahmg", "env": "HMG", "nameReplacements": [{ "from": "beta", "to": "hmg", "scope": "shortName" }], "...": "..." },
    { "shortName": "mybrandrouterwaprd", "env": "PRD", "nameReplacements": [{ "from": "beta", "to": "prd", "scope": "shortName" }], "...": "..." }
  ]
}
```

The source is downloaded **once** (steps 1–2), then steps 3–9 run for each target. If one target fails, the script records the error, skips that target's remaining steps, and continues with the next target. The process exits non-zero if any target failed.

### Selective clone/deploy (skills & resources)

By default the script deploys **all** child skills and **all** resources. To limit it, name what you want:

```json
{
  "skills": ["mybrandmainmenuwabeta", "mybrandcsatwabeta"],
  "resources": ["WelcomeMessage", "MenuOptions"]
}
```

- `skills` filters by **source** skill shortName. Only those skills are downloaded (step 1) and deployed (steps 4, 6–9).
- `resources` filters by resource name/id. Only those are downloaded (step 2) and uploaded (step 5).
- The filters are also applied when **resuming** (`--from`), so even if `skills/` or `resources.json` on disk contain more, only the listed items are deployed.
- Names in a filter that aren't found on the source are reported as a warning (nothing fails).

## How skill names are derived

### shortName

1. Takes the source skill's shortName
2. Replaces `source.brandId` with `target.brandId`
3. Applies each `nameReplacements` rule where `scope === "shortName"` (the target's own `nameReplacements` if it defines them, otherwise the top-level list)

Example with source skill `pgtplancascadewabeta`:
```
pgtplancascadewabeta
  → replace brandId "pgtplan" → "pgtplan"  (same brand, no change)
  → apply rule { from: "beta", to: "hmg" }
  = pgtplancascadewahmg
```

### fullName

Built from the source skill's `configs.json` `service` field using the pattern:

```
{target.brand} {service split by caps} {target.channel} {target.env}
```

The `service` field (e.g. `Cascade`, `MainMenu`, `AIAgentHandler`) is split on camelCase/PascalCase boundaries:
- `MainMenu` → `Main Menu`
- `AIAgentHandler` → `AI Agent Handler`
- `CSAT` → `CSAT` (acronyms stay together)

Example with `service: "Cascade"`, `target.brand: "Peugeot Plan"`, `target.channel: "WA"`, `target.env: "HMG"`:
```
Peugeot Plan Cascade WA HMG
```

`nameReplacements` do **not** affect fullName — it is always rebuilt from scratch.

### How to get the `portalToken`

1. Open [portal.blip.ai](https://portal.blip.ai) and log in
2. Open browser DevTools (F12) > Application > Local Storage
3. Copy the `oidc.user:...` entry's `access_token` value

**Note:** The token expires after ~8 hours. Refresh it before running the script.

## Usage

```bash
node clone.js config.json
```

### Resume from a specific step

If a step fails, you can fix the issue and resume:

```bash
node clone.js config.json --from 6
```

Also use it to simply start from a given step.

### Skip specific steps

```bash
node clone.js config.json --skip 3,4
```

### Combine both

```bash
node clone.js config.json --from 5 --skip 5
```

### Re-deploy only flows (skills already exist)

```bash
node clone.js config.json --from 6
```

### Re-publish only (flows already uploaded)

```bash
node clone.js config.json --from 9
```

## Steps

| Step | Name | Description |
|---:|---|---|
| 1 | **Download Skills** | Fetches flows, configs, and global actions from all source router children. Saves to `skills/<shortName>/` |
| 2 | **Download Resources** | Downloads all resources from the source router. Saves to `resources.json` |
| 3 | **Create Router** | Creates the target router in Blip via BotFactory API |
| 4 | **Create Skills** | Creates target child skills. Shows a confirmation prompt before proceeding |
| 5 | **Upload Resources** | Uploads resources to the target router in batches of 10 |
| 6 | **Upload Flows** | Uploads working flows to each target skill |
| 7 | **Upload Configs** | Uploads working + published configs to each target skill (replaces `authorizationKey`) |
| 8 | **Upload Global Actions** | Uploads working + published global actions to each target skill |
| 9 | **Publish Skills** | Publishes each target skill via builder.hosting configuration and registers the publication in Blip's portal list |

## Output files

| File | Description |
|---|---|
| `skills/` | Downloaded skill data (flow.json, configs.json, global_actions.json per skill) |
| `resources.json` | Downloaded resources |
| `report.json` | Execution report: `download` (source steps 1–2) plus a `targets[]` entry per target with its own step statuses, skill mapping and errors |
| `debug_router_settings.json` | *(only on step 1 failure)* Full router settings dump for debugging |

## Common scenarios

### Clone HMG to BETA (same brand)

```json
{
  "source": { "shortName": "mybrandrouterwahmg", "brandId": "mybrand", "tier": "enterprise", ... },
  "target": { "shortName": "mybrandrouterwabeta", "brandId": "mybrand", "env": "BETA", ... },
  "nameReplacements": [{ "from": "hmg", "to": "beta", "scope": "shortName" }]
}
```

### Clone HMG to HMG (different brand)

```json
{
  "source": { "shortName": "brandArouterwahmg", "brandId": "brandA", "tier": "enterprise", ... },
  "target": { "shortName": "brandBrouterwahmg", "brandId": "brandB", "brand": "Brand B", "env": "HMG", ... },
  "nameReplacements": []
}
```

Since `brandId` changes from `brandA` to `brandB`, all skill shortNames are automatically updated (e.g. `brandAcascadewahmg` becomes `brandBcascadewahmg`). No `nameReplacements` needed.

## Troubleshooting

| Error | Fix |
|---|---|
| `Could not find children in router settings` | Check `source.tier` matches the actual router tier. Inspect `debug_router_settings.json` |
| `Could not resolve accessKey for <name>` | The token may have expired, or the skill doesn't exist. Add the key manually to `skillKeys` in config |
| `Source skill <name> has no published Application configuration` | The source skill was never published. Publish it manually in Blip first |
| `HTTP 409` / `HTTP 405` on create | BotFactory returns 405 on successful creation (known bug) and 409 if it already exists. The script treats both as success |


Any other issues? Hit me up. I'll try to help.

Made with too many neurons and references,

Amanda Severo
