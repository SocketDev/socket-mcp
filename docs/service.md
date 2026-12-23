# Service and tool reference

Socket MCP exposes a stateless MCP server over stdio or HTTP. Its hosted deployment at `https://mcp.socket.dev/` uses OAuth. A self-hosted process can use local stdio credentials, raw API tokens on HTTP, or OAuth-backed HTTP. The request identity and credential rules differ by transport; see [Authentication](#authentication-for-organization-scoped-tools).

The server registers the tools in `lib/server.mts`; schemas and handlers are defined in the corresponding `lib/tool-*.mts` modules. The tables below list the current tool inputs. See [the command reference](commands.md) for launch modes, environment variables, and self-hosting setup.

## Tools exposed

### depscore

<details><summary>Inputs and examples</summary>

Query the Socket API for dependency scores. The result formats the available score components and includes a Socket report URL when the record has an overall score. Records without an overall score are labeled `No score found`.

| Parameter              | Type   | Required | Default     | Description                                                                                                                                                                              |
| ---------------------- | ------ | -------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages`             | Array  | ✅ Yes   | -           | Array of package objects to analyze                                                                                                                                                      |
| `packages[].ecosystem` | String | No       | `"npm"`     | Package ecosystem. See Supported ecosystems below.                                                                                                                                       |
| `packages[].depname`   | String | ✅ Yes   | -           | Name of the dependency/package                                                                                                                                                           |
| `packages[].version`   | String | No       | `"unknown"` | Version of the dependency                                                                                                                                                                |
| `platform`             | String | No       | -           | OS-architecture hint (`linux-x64`, `darwin-arm64`, `win32-x64`) applied to every package in the request. Picks the most relevant artifact when a package ships platform-specific builds. |
| `org_slug`             | String | No       | -           | Organization slug (see `organizations`). Scores the packages on `POST /v0/orgs/{org_slug}/purl` under that organization's security policy.                                               |
| `label`                | String | No       | -           | Repository label slug whose security policy applies (the `labels` query param). One label. Needs an organization.                                                                        |
| `actions`              | Array  | No       | -           | Only return alerts whose policy action is one of `error`, `warn`, `monitor`, `ignore`.                                                                                                   |

#### Supported ecosystems

The `ecosystem` value is used as a PURL type. Common values listed in the input schema are:

| Ecosystem                 | PURL type  |
| ------------------------- | ---------- |
| JavaScript and TypeScript | `npm`      |
| Python                    | `pypi`     |
| Go                        | `golang`   |
| Java, Scala, and Kotlin   | `maven`    |
| Ruby                      | `gem`      |
| .NET                      | `nuget`    |
| Rust                      | `cargo`    |
| PHP                       | `composer` |

`packagist` is accepted as an alias for `composer`, and `openvsx` for the `vscode` PURL type.

Example request:

```json
{
  "packages": [
    { "ecosystem": "npm", "depname": "express", "version": "4.18.2" },
    { "ecosystem": "pypi", "depname": "fastapi", "version": "0.100.0" }
  ]
}
```

The tool returns one text block. These placeholders show its line structure; actual fields and values come from the Socket API:

```text
Dependency scores:
pkg:npm/<package>@<version>: <score fields returned by the API>
  Report: <Socket package report URL>
pkg:pypi/<package>@<version>: No score found
```

Each alert reason ends with its severity, the organization's policy `action` and the `actionSource` that decided it, for example `(critical, action: error, actionSource: alert-policy)`. Alerts with a blocking action come first.

#### Which endpoint depscore uses

`POST /v0/purl` is deprecated in favor of `POST /v0/orgs/{org_slug}/purl`. depscore picks the organization in this order:

1. `org_slug`, when the caller passes it.
2. The token's only organization, from `GET /v0/organizations`.
3. Otherwise (several organizations, or the lookup failed) the legacy `POST /v0/purl`, which scores under the token's own organization. The result then names the token's organizations so the agent can retry with `org_slug`. A `label` needs an organization, so this case returns an error asking for `org_slug` instead.

The API response determines which package records appear. Compare the result with the request when you need to confirm that each requested package had a matching record.

</details>

### package_alerts

Explain why Socket flags one package version. Returns every alert on the package in full, sorted most severe first: `type`, `severity`, `category`, `file`, `props` (including `cveId` and `ghsaId` on vulnerability alerts), `action`, `actionSource`, `fix`, `patch`, and `reachability`. Each returned alert type is described once with its `title`, `description`, `suggestion`, and `nextStepTitle`. Unlike `depscore`, which summarizes at most 10 alerts with reasons cut at 240 characters, this tool never shortens an alert; it only caps how many it returns.

It reads the same package record as `depscore`, from the same endpoint: `POST /v0/orgs/{org_slug}/purl` when the token belongs to one organization, so alerts carry that organization's policy `action`, else `POST /v0/purl` (100 quota units, scope `packages:list`) plus `POST /v0/alert-types` (1 unit, no scope).

| Parameter    | Type    | Required | Default | Description                                                                                   |
| ------------ | ------- | -------- | ------- | --------------------------------------------------------------------------------------------- |
| `ecosystem`  | String  | No       | `npm`   | Package ecosystem, as for `depscore`                                                          |
| `depname`    | String  | ✅ Yes   | -       | Package name                                                                                  |
| `version`    | String  | ✅ Yes   | -       | Exact version, `1.0.0` included; `^` and `~` are stripped. `unknown` lets Socket resolve one. |
| `platform`   | String  | No       | -       | OS-architecture hint (`linux-x64`, `darwin-arm64`) for platform-specific artifacts            |
| `max_alerts` | Integer | No       | `50`    | Most alerts to return, most severe first (1–1000). Less severe ones are left out.             |

The result is one JSON text block per package version:

```json
{
  "package": "pkg:npm/<package>@<version>",
  "report": "<Socket package report URL>",
  "totalAlerts": 62,
  "returnedAlerts": 50,
  "omittedAlerts": 12,
  "note": "Showing 50 of 62 alerts, most severe first. The limit is 1000 per request.",
  "alerts": [
    {
      "key": "<alert key>",
      "type": "criticalCVE",
      "severity": "critical",
      "category": "vulnerability",
      "file": "<path>",
      "props": { "cveId": "CVE-…", "ghsaId": "GHSA-…" },
      "action": "error",
      "actionSource": { "type": "…", "candidates": [] },
      "fix": { "type": "upgrade", "description": "…" }
    }
  ],
  "alertTypes": {
    "criticalCVE": {
      "title": "…",
      "description": "…",
      "suggestion": "…",
      "nextStepTitle": "…"
    }
  }
}
```

`omittedAlerts` and `note` appear only when alerts were left out. When a version has several artifacts (PyPI wheels, say), the result merges the alerts of all of them, each distinct alert once, and `artifacts` says how many; with `platform`, only the alerts of the artifact picked for that platform are returned (the same pick `depscore` makes, which falls back to a source or universal build when nothing matches). `scanPending` says Socket had not finished scanning the version, so alerts may be incomplete, and `malformedLines` says some response lines could not be parsed. If alert-type metadata is unavailable, the alerts still come back and `alertTypeMetadataUnavailable` lists the types without a description.

### organizations

List the Socket organizations the authenticated user belongs to. Takes no parameters. Use it to discover the `org_slug` value that the org-scoped tools (`alerts`, `threat_feed`, `scan_summary`, `diff_scan`) require.
List the Socket organizations the authenticated user belongs to. Takes no parameters. Use it to discover the `org_slug` value that the org-scoped tools (`alerts`, `threat_feed`, `fix_suggestions`) require and that `license_check` accepts.

This tool needs a Socket API token. See [Authentication for organization-scoped tools](#authentication-for-organization-scoped-tools) below.

The response is the Socket API's JSON, keyed by organization id. The `slug` is what the other tools want:

```json
{
  "organizations": {
    "1234": {
      "id": "1234",
      "name": "Example Organization",
      "plan": "team",
      "slug": "example-org"
    }
  }
}
```

### alerts

List the latest security alerts for one Socket organization: supply-chain, vulnerability, quality, license, and maintenance issues across the org's monitored packages. Backed by `GET /v0/orgs/{org_slug}/alerts`. Results are paginated: pass the previous response's `endCursor` as `cursor` and keep paging until `endCursor` is `null`. A page can be empty while later pages still have alerts, so an empty `items` is not the end.

| Parameter               | Type    | Required | Default | Description                                                                                                                                           |
| ----------------------- | ------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `org_slug`              | String  | ✅ Yes   | -       | Organization slug (get it from the `organizations` tool)                                                                                              |
| `severity`              | String  | No       | -       | Comma-separated subset of `low,medium,high,critical`                                                                                                  |
| `status`                | String  | No       | -       | `open` or `cleared`                                                                                                                                   |
| `category`              | String  | No       | -       | Comma-separated subset of `supplyChainRisk,maintenance,quality,license,vulnerability`                                                                 |
| `artifact_type`         | String  | No       | -       | Comma-separated ecosystems: `npm,pypi,gem,maven,golang,nuget,cargo,chrome,openvsx`                                                                    |
| `artifact_name`         | String  | No       | -       | Restrict to a single package name                                                                                                                     |
| `alert_type`            | String  | No       | -       | Comma-separated Socket alert types (e.g. `usesEval,unmaintained`)                                                                                     |
| `repo_slug`             | String  | No       | -       | Comma-separated repository slugs                                                                                                                      |
| `repo_full_name`        | String  | No       | -       | Comma-separated repository full names (e.g. `my-org/web`)                                                                                             |
| `repo_labels`           | String  | No       | -       | Comma-separated repository labels                                                                                                                     |
| `branch`                | String  | No       | -       | Comma-separated branch names                                                                                                                          |
| `kev`                   | Boolean | No       | -       | `true`: only alerts whose CVE is in the Known Exploited Vulnerabilities catalog; `false`: only alerts without that flag, including alerts with no CVE |
| `epss`                  | String  | No       | -       | Comma-separated EPSS levels: subset of `low,medium,high,critical`                                                                                     |
| `priority`              | String  | No       | -       | Comma-separated Socket alert priorities: subset of `low,medium,high,critical`                                                                         |
| `reachability`          | String  | No       | -       | Comma-separated CVE reachability results, e.g. `reachable,maybe_reachable,direct_dependency,unreachable`                                              |
| `reachability_analysis` | String  | No       | -       | Comma-separated reachability analysis types: `full-scan,precomputed`                                                                                  |
| `fix_type`              | String  | No       | -       | Comma-separated fix types: subset of `upgrade,cve,patch,remove`                                                                                       |
| `patch_status`          | String  | No       | -       | Comma-separated patch statuses: subset of `patch_unavailable,patch_available,patch_applied`                                                           |
| `direct_dependency`     | Boolean | No       | -       | `true`: only direct dependencies; `false`: only transitive ones                                                                                       |
| `dev_dependency`        | Boolean | No       | -       | `true`: only development dependencies; `false`: only production ones                                                                                  |
| `dead_dependency`       | Boolean | No       | -       | `true`: only dead (unused) dependencies; `false`: only live ones                                                                                      |
| `cve_id`                | String  | No       | -       | Comma-separated CVE IDs                                                                                                                               |
| `cwe_id`                | String  | No       | -       | Comma-separated CWE IDs                                                                                                                               |
| `action`                | String  | No       | -       | Comma-separated policy actions: subset of `error,warn,monitor,ignore`                                                                                 |
| `policy_rule`           | String  | No       | -       | Comma-separated policy rules as `<policy id>:<rule id>`                                                                                               |
| `created_at`            | Object  | No       | -       | Time range with any of `eq`, `lt`, `lte`, `gt`, `gte`; each a UTC `YYYY-MM-DD HH:MM:SS` or `YYYY-MM-DD`                                               |
| `updated_at`            | Object  | No       | -       | Same shape as `created_at`, on when the alert was last updated                                                                                        |
| `cleared_at`            | Object  | No       | -       | Same shape as `created_at`, on when the alert was cleared. Pair it with `status: "cleared"`: without a status the API returns open alerts only        |
| `per_page`              | Integer | No       | `100`   | Results per page (1–100)                                                                                                                              |
| `cursor`                | String  | No       | -       | Pagination cursor - the `endCursor` from a previous response                                                                                          |

### threat_feed

Look up items in a Socket organization's threat feed: packages recently flagged as malware, typosquats, obfuscated code, and similar. Backed by `GET /v0/orgs/{org_slug}/threat-feed`. Pass the response's `endCursor` as `cursor` to fetch the next page. Stop when `endCursor` is `null`.

| Parameter           | Type    | Required | Default      | Description                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | ------- | -------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `org_slug`          | String  | ✅ Yes   | -            | Organization slug (get it from the `organizations` tool)                                                                                                                                                                                                                                                                                                           |
| `filter`            | String  | No       | `mal`        | Threat category: `mal` (malware, including possible malware), `vuln` (vulnerability), `typo` (typosquat, including possible typosquat), `anom` (anomaly), `spy` (telemetry), `obf` (obfuscated code), `dual` (dual-use tool), `joke` (protestware or joke package), `tp` (all confirmed true positives), `fp` (false positive), `u` (unreviewed), `c` (classified) |
| `ecosystem`         | String  | No       | -            | Ecosystem: `npm`, `pypi`, `gem`, `maven`, `golang`, `nuget`, `cargo`, `chrome`, `openvsx`, `vscode`, `huggingface`                                                                                                                                                                                                                                                 |
| `name`              | String  | No       | -            | Filter by package name                                                                                                                                                                                                                                                                                                                                             |
| `version`           | String  | No       | -            | Filter by package version                                                                                                                                                                                                                                                                                                                                          |
| `is_human_reviewed` | Boolean | No       | `false`      | Only return human-reviewed items                                                                                                                                                                                                                                                                                                                                   |
| `sort`              | String  | No       | `updated_at` | Sort field: `id`, `created_at`, `updated_at`                                                                                                                                                                                                                                                                                                                       |
| `direction`         | String  | No       | `desc`       | Sort direction: `asc`, `desc`                                                                                                                                                                                                                                                                                                                                      |
| `updated_after`     | String  | No       | -            | ISO timestamp; only items updated after this                                                                                                                                                                                                                                                                                                                       |
| `created_after`     | String  | No       | -            | ISO timestamp; only items created after this                                                                                                                                                                                                                                                                                                                       |
| `per_page`          | Integer | No       | `30`         | Results per page (1–100)                                                                                                                                                                                                                                                                                                                                           |
| `cursor`            | String  | No       | -            | Pagination cursor - the `endCursor` from a previous response                                                                                                                                                                                                                                                                                                       |

### dependency_search

Find where your organization uses specific packages: the "am I affected?" check after a `threat_feed` hit, a malware report, or a vulnerability disclosure. Backed by `POST /v0/dependencies/search` (1 quota unit per call). Searches the organization the caller's token belongs to, so it takes no `org_slug`. Needs the `dependencies:list` scope.

Each row names a package (`type`, `namespace`, `name`, `version`, `release`) and where it is used (`repository`, `branch`, `workspace`). `direct` is `true` when the repository depends on the package directly and `false` when it comes in through another package. `purlFilters.valid` and `purlFilters.invalid` list the PURLs the API could and could not parse. If none parse, the tool returns an error instead of rows, because the API would otherwise list every dependency. Paging counts packages, and a package used in several repositories returns one row per repository: while `end` is `false`, call again with `offset` raised by the response's `limit`.

| Parameter | Type     | Required | Default | Description                                                                                                          |
| --------- | -------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `purls`   | String[] | ✅ Yes   | -       | 1–100 package URLs starting with `pkg:`, e.g. `pkg:npm/lodash@4.17.21`. Leave the version off to match every version |
| `limit`   | Integer  | No       | `50`    | Packages per page (1–100)                                                                                            |
| `offset`  | Integer  | No       | `0`     | Packages to skip                                                                                                     |

### license_check

Check packages against a license policy: "can I use this dependency, license-wise?" Backed by `POST /v0/license-policy` (Beta). Pass the packages as `purls` and the policy as `allow` and `warn` lists. Each entry is an SPDX license ID such as `MIT`, a license class such as `permissive` or `copyleft`, or a PURL with globs such as `pkg:npm/lodash?version_glob=4.*`. License data matching neither list is a violation. Pass `org_slug` to start from that organization's license policy (`GET /v0/orgs/{org_slug}/settings/license-policy/view`); `allow` and `warn` then add to the org's lists.

Each call costs 100 quota units however many packages it checks. Put every package in one call instead of calling once per package.

| Parameter               | Type     | Required | Default | Description                                                                                                 |
| ----------------------- | -------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| `purls`                 | String[] | ✅ Yes   | -       | Package URLs to check (1–1000), e.g. `pkg:npm/lodash@4.17.21`                                               |
| `allow`                 | String[] | No\*     | -       | License IDs, license classes, or PURL globs to allow                                                        |
| `warn`                  | String[] | No\*     | -       | License IDs, license classes, or PURL globs to warn on                                                      |
| `org_slug`              | String   | No\*     | -       | Start from this organization's license policy (get it from the `organizations` tool)                        |
| `toplevel_only`         | Boolean  | No       | -       | Only check top-level license data: registry metadata, LICENSE files, and manifests nearest the package root |
| `apply_to_unidentified` | Boolean  | No       | -       | Also report license data that could not be identified as a known license                                    |
| `resolve_licenses`      | Boolean  | No       | `false` | Look up each finding's license name and classes through `POST /v0/license-metadata` (1 extra quota unit)    |

\* Pass at least one `allow` or `warn` entry, or an `org_slug`. The API ignores an empty policy, so the tool refuses one, including an org whose stored policy is empty. With `org_slug`, `toplevel_only` and `apply_to_unidentified` override the org's options only when set.

The result is JSON with the `policy` that was sent and `results`: one row per package, in no set order. Each row lists that package's findings, each with a `level` (`violation`, `warning`, or `monitor`), the license (`spdxAtomOrExtraData`), a `violationExplanation`, and the package file it was found in (`purl`, `filepathOrProvenance`). An empty row means the package has no findings. The API sends no row for a package it could not resolve; when rows are fewer than `purls`, the result adds `uncheckedPackages` and a `warning`. Rows do not say which input they answer, so the result cannot name the unchecked packages. With `resolve_licenses`, `licenses` holds the metadata for up to 100 distinct licenses; `licensesOmitted` counts any beyond that. The lookup fails as a whole when any finding is not a recognized license; `licensesError` then says why and the findings still stand.

`license_check` needs the `packages:list` and `license-policy:read` scopes.

### fix_suggestions

Find the package upgrades that fix known vulnerabilities in a project Socket has scanned. The tool starts a fix computation (`POST /v0/orgs/{org_slug}/fixes/computations`), reads its status (`GET /v0/orgs/{org_slug}/fixes/computations/{computation_id}`) until it finishes or `wait_seconds` runs out, and returns one entry per vulnerability.

Starting a computation costs 10 Socket API quota units. An organization can have at most 10 computations pending or running; past that the start answers `429` and the tool says to wait or resume one. A start whose inputs match a pending or running computation joins it. If the result is not ready in time, the tool returns the `computation_id`; call the tool again with only `org_slug` and `computation_id` to resume. Resuming reads the status only and costs no quota.

The tool needs the `fixes:list` scope. It is not read-only, because a start creates a computation on Socket's side and spends quota, but it never changes the project.

| Parameter                                 | Type     | Required  | Default | Description                                                                                       |
| ----------------------------------------- | -------- | --------- | ------- | ------------------------------------------------------------------------------------------------- |
| `org_slug`                                | String   | ✅ Yes    | -       | Organization slug (get it from the `organizations` tool)                                          |
| `repo_slug`                               | String   | One of    | -       | Repository; uses the latest scan on its default branch. Exactly one of the three targets          |
| `full_scan_id`                            | String   | One of    | -       | Full scan ID                                                                                      |
| `tar_hash`                                | String   | One of    | -       | Hash of an uploaded manifest tarball                                                              |
| `vulnerability_ids`                       | String[] | To start  | -       | GHSA or CVE IDs (up to 100), or `["*"]` for every vulnerability                                   |
| `allow_major_updates`                     | Boolean  | No        | `false` | Allow fixes that need a major version upgrade                                                     |
| `minimum_release_age`                     | String   | No        | -       | A number and `s`, `m`, `h`, `d` or `w`, e.g. `1h`, `2d`, `1w`                                     |
| `include_details`                         | Boolean  | No        | -       | Include advisory details (title, severity, KEV, EPSS, CWEs, a shortened description)              |
| `include_responsible_direct_dependencies` | Boolean  | No        | -       | Include the direct dependencies that pull in each vulnerable package and the versions that fix it |
| `computation_id`                          | String   | To resume | -       | Resume a computation; pass no target, IDs or options with it                                      |
| `wait_seconds`                            | Integer  | No        | `20`    | Seconds to wait for the result (0–25)                                                             |

A finished result lists counts per type and, for up to 50 vulnerabilities (fixable ones first), the `type` (`fixFound`, `partialFixFound`, `noFixAvailable`, `fixNotApplicable` or `errorComputingFix`), the GHSA and CVE IDs, `fixes` (`purl`, `fixedVersion`, `updateType`, `manifestFiles`, `direct`, `dev`), the `unfixable` or `vulnerable` packages with their reasons and any withheld fix, and the error message of a fix that could not be computed. A longer result names the IDs it left out; start a new computation with some of them to see them.

### scan_summary

Summarize the latest full scan of a repository: its branch, commit, pull request, state, `incomplete` flag and report URL, plus alert counts. Without `repo_slug` or `full_scan_id`, it lists the organization's repositories instead (slug, workspace, default branch, head scan), most recently updated first. Needs the `repo:list` and `full-scans:list` scopes.

With `repo_slug` alone, the tool reads the repository's head scan, the one Socket's dashboard shows, or the latest scan on its default branch when it has no head. With `branch`, `pull_request`, `commit_hash` or `scan_type`, it reads the latest scan of the repository matching them; those filters need `repo_slug`. `full_scan_id` names one scan directly and takes no filters.

Alert counts come from the scan's stored result (`GET /v0/orgs/{org_slug}/full-scans/{id}?if_cached=true`), read line by line and never returned raw. They count each artifact's alerts by severity (`critical`, `high`, `middle`, `low`) and action (`error`, `warn`, `monitor`), and leave out alerts the org's policy ignores. They describe that scan as stored, not the live alert list the `alerts` tool reads. The read never queues a build: when Socket has no stored result for the scan (the API answers 404), or the counts would take too long, the summary keeps the metadata, sets `alert_counts` to `null` and says why in `alert_counts_unavailable`.

| Parameter              | Type    | Required | Default | Description                                               |
| ---------------------- | ------- | -------- | ------- | --------------------------------------------------------- |
| `org_slug`             | String  | ✅ Yes   | -       | Organization slug (get it from the `organizations` tool)  |
| `repo_slug`            | String  | No       | -       | Repository slug; omit to list repositories                |
| `workspace`            | String  | No       | -       | Repository workspace, when a slug exists in several       |
| `branch`               | String  | No       | -       | Latest scan on this branch                                |
| `pull_request`         | Integer | No       | -       | Latest scan for this pull request number                  |
| `commit_hash`          | String  | No       | -       | Latest scan of this commit                                |
| `scan_type`            | String  | No       | -       | Scan type, e.g. `socket`, `socket_tier1`, `socket_basics` |
| `full_scan_id`         | String  | No       | -       | Summarize this full scan                                  |
| `include_alert_counts` | Boolean | No       | `true`  | Set `false` for metadata only                             |
| `page`                 | Integer | No       | `1`     | Repository list page                                      |
| `per_page`             | Integer | No       | `30`    | Repositories per page (1–100)                             |

### diff_scan

Read diff scans, which compare two full scans of a repository, such as a pull request against its base. Read-only: it never creates a diff scan. Needs the `diff-scans:list` scope.

Without `diff_scan_id`, the tool lists diff scans (`GET /v0/orgs/{org_slug}/diff-scans`), newest first. Pass the response's `endCursor` as `cursor` for the next page.

With `diff_scan_id`, it reads the stored diff (`GET /v0/orgs/{org_slug}/diff-scans/{id}?if_cached=true&omit_unchanged=true`) and returns the packages `added`, `removed`, `updated` and `replaced`. Each package carries its type, namespace, name, version and alerts (type, severity, action), leaving out alerts the org's policy ignores. Each group lists up to 100 packages and each package up to 20 alerts; `counts` stays exact and `truncated` marks a cut list. It never starts a computation: a diff with no stored result (the API answers 404) returns `status: "not_cached"` instead of an error. A response without its `artifacts` is reported as an error, not as an empty diff.

| Parameter             | Type    | Required | Default | Description                                                  |
| --------------------- | ------- | -------- | ------- | ------------------------------------------------------------ |
| `org_slug`            | String  | ✅ Yes   | -       | Organization slug (get it from the `organizations` tool)     |
| `diff_scan_id`        | String  | No       | -       | Diff scan to read; omit to list diff scans                   |
| `repository_id`       | String  | No       | -       | List only this repository's diff scans                       |
| `before_full_scan_id` | String  | No       | -       | List only diff scans with this base full scan                |
| `after_full_scan_id`  | String  | No       | -       | List only diff scans with this head full scan                |
| `per_page`            | Integer | No       | `20`    | Diff scans per page (1–100)                                  |
| `cursor`              | String  | No       | -       | Pagination cursor - the `endCursor` from a previous response |

### package_files

List the files published in a package: a tree of file paths, each with its size and blob hash, for any package on a supported ecosystem. Use it to inspect what a dependency ships before installing it. Pass a file's `hash` to `package_file_contents` or `package_file_grep`.

| Parameter    | Type   | Required | Default | Description                                                                             |
| ------------ | ------ | -------- | ------- | --------------------------------------------------------------------------------------- |
| `ecosystem`  | String | No       | `npm`   | `npm`, `pypi`, `gem`, `cargo`, `maven`, `golang`, `nuget`, `chrome`, `openvsx`          |
| `depname`    | String | ✅ Yes   | -       | Package name (e.g. `lodash`, `@babel/core`, `org.springframework:spring-core`)          |
| `version`    | String | ✅ Yes   | -       | Package version                                                                         |
| `artifactId` | String | No       | -       | Per-version disambiguator (PyPI filename, Maven artifact id, NuGet asset)               |
| `platform`   | String | No       | -       | Platform qualifier for per-OS/arch artifacts (e.g. openvsx `linux-x64`, `darwin-arm64`) |

Output is a header line and a tree. The token after each size is the blob `hash`:

```text
pkg:npm/<package>@<version> - <file-count> files, <size> KB
└── package/
    ├── fp/
    │   ├── <file-name>  <size>  <blob-hash>
```

### package_compare

Compare 2-10 packages side by side: versions of one package ("what changed between 4.x and 5.x?") or alternative packages ("pick between A and B"). The first PURL is the baseline. Socket has no compare endpoint, so the server computes the comparison over one batched `POST /v0/purl` call (100 quota units). The caller supplies every candidate; the tool does not suggest alternatives.

| Parameter  | Type     | Required | Default | Description                                                                                                       |
| ---------- | -------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `purls`    | String[] | ✅ Yes   | -       | 2-10 package URLs, e.g. `pkg:npm/express@4.21.2`. The first is the baseline                                       |
| `fileDiff` | Boolean  | No       | `false` | Also diff the two packages' file trees. Needs exactly two PURLs with versions. Uses 100 quota units per PURL more |

The output lists each package with its report link, a table of 0-100 score components with the change from the baseline, a table of the worst severity per alert (vulnerability alerts per GHSA or CVE id, so a fixed CVE and a new one of the same type both show, and an advisory whose severity rises counts as worse), and for each candidate the alerts that are new, removed, or worse (higher severity) than in the baseline. A package Socket has not scored yet is marked as a pending scan, and its alert changes are reported as unavailable rather than guessed. With `fileDiff`, it adds the files added (`+`), changed (`~`, different hash) and removed (`-`). The file diff reads `/v0/purl/file-list/{purl}`, which is not in the public OpenAPI; if it fails, the comparison still returns and says the diff is unavailable.

Output is capped for token cost: 25 alert rows (most severe first), 15 entries per new/removed/worse list, and 100 file-diff lines. Each cap says how many entries it left out.

### package_file_contents

Read a single file from a package. Pass the `hash` printed next to an entry in `package_files` output. Returns up to 1 MB of UTF-8 text; binary files return metadata only.

| Parameter | Type   | Required | Default | Description                                             |
| --------- | ------ | -------- | ------- | ------------------------------------------------------- |
| `hash`    | String | ✅ Yes   | -       | Blob hash from `package_files`                          |
| `path`    | String | No       | -       | File path, for display only; does not affect the lookup |

### package_file_grep

Search a single file from a package for lines matching a JavaScript regular expression, returning matches with line numbers (grep -n style). Each blob is fetched once and held in a process-wide cache, so repeated reads and greps of the same hash skip the network.

| Parameter         | Type    | Required | Default | Description                                             |
| ----------------- | ------- | -------- | ------- | ------------------------------------------------------- |
| `hash`            | String  | ✅ Yes   | -       | Blob hash from `package_files`                          |
| `pattern`         | String  | ✅ Yes   | -       | JavaScript regular expression (plain literals work too) |
| `caseInsensitive` | Boolean | No       | `false` | Match case-insensitively                                |
| `contextLines`    | Integer | No       | `0`     | Lines of context before and after each match (0–5)      |
| `maxMatches`      | Integer | No       | `100`   | Cap on matching lines returned (1–500)                  |
| `path`            | String  | No       | -       | File path, for display only; does not affect the lookup |

### Code Mode tools (experimental)

Set `SOCKET_MCP_CODE_MODE=1` to add two tools beside the curated ones. They are off by default and served only in stdio mode; HTTP mode logs a warning and ignores the setting.

- **`search`** runs an async JavaScript arrow function against the Socket API's public OpenAPI spec. `await spec()` returns the spec with every `$ref` resolved inline. The server fetches the spec once per process from `<SOCKET_API_BASE_URL>/v0/openapi`.
- **`execute`** runs an async arrow function that calls `request({ path, query })`. The server sends each request to `<SOCKET_API_BASE_URL>/v0<path>` with your token. It accepts only `GET` and only paths under `/v0`, with no `?`, `#`, backslash or percent-encoded `.`, `/` or `\` (pass query parameters in `query`). It refuses redirects and allows at most 50 requests per call. A non-2xx response throws inside your code, and your token is redacted from anything returned.

The code runs in a QuickJS WebAssembly sandbox with no network, file system, environment, timers or module loader. Your token never enters it. Each call gets a fresh sandbox in its own worker thread, with a 64 MiB memory limit and a deadline of 5 seconds for `search` and 30 seconds for `execute`; the server stops the worker at the deadline. Results longer than 24,000 characters are cut.

### Authentication for organization-scoped tools

Sign in with Socket OAuth to use the hosted server.

Every tool call requires the caller's credential. `package_file_contents` and `package_file_grep` fetch blobs by hash without forwarding that credential and require no additional OAuth scope.

> [!NOTE]
> **Since 0.7.0**, `depscore` no longer falls back to the server's startup token. Every hosted MCP request, including `initialize`, needs an OAuth access token. A request without one gets `401` with a `WWW-Authenticate` challenge that names the protected-resource metadata URL and the scopes to request.

How the server resolves a token depends on the transport:

- **stdio mode** uses the saved browser OAuth session created by `socket-mcp login`. It refreshes the session while the process runs. A token environment variable remains a fallback and takes precedence when set, but the CLI warns against raw-token use. Accepted names, in priority order, are `SOCKET_API_TOKEN`, `SOCKET_API_KEY`, `SOCKET_CLI_API_TOKEN`, `SOCKET_CLI_API_KEY`, `SOCKET_SECURITY_API_TOKEN`, and `SOCKET_SECURITY_API_KEY`.
- **HTTP mode without OAuth** accepts a Socket API token in an `Authorization: Bearer <token>` header on each request. Every tool uses the caller's token and never falls back to the server's startup token.
- **HTTP mode with OAuth** requires an OAuth access token on every MCP request. The server validates it through introspection and uses that caller credential for Socket API calls. A raw Socket API token is rejected with a `401` challenge. Scopes are checked per tool: a token without a tool's scope gets a `403 insufficient_scope` challenge for that tool only. See [Enabling OAuth](commands.md) for the scope each tool needs.

If a call reaches the tool dispatcher without a caller token, the dispatcher returns this message:

```text
Authentication is required. Run `socket-mcp login` for local stdio, or send your Socket API
token as an `Authorization: Bearer <token>` header (or connect through OAuth) in HTTP mode.
```

For local stdio in environments that cannot use browser sign-in, generate a token from the [Socket dashboard](https://socket.dev/) under API tokens, then export it before launching the server. In HTTP mode without OAuth, configure each client to send its own API token in the Authorization header.

```sh
export SOCKET_API_TOKEN="your-socket-api-token"
```

### Worked example: organization details and alerts

In local stdio mode with `SOCKET_API_TOKEN` set, ask your assistant something like "show me the open critical alerts for my Socket org". Under the hood the assistant chains two tools:

1. **Discover the org slug.** Call `organizations` (no arguments). The server reads your token, calls `GET /v0/organizations`, and returns the organizations your token can see. Pick the `slug` you want, such as `example-org`.

2. **Fetch alerts for that org.** Call `alerts` with the slug and any filters:

   ```json
   {
     "org_slug": "example-org",
     "severity": "high,critical",
     "status": "open"
   }
   ```

   The server calls `GET /v0/orgs/example-org/alerts` with the same token and returns the matching alerts plus pagination metadata. To page forward, pass the response's `endCursor` back as `cursor`.

The same token scopes every org-scoped tool, so `threat_feed`, `fix_suggestions` and `package_files` work the moment `organizations` confirms which slug the token belongs to.

### Adjusting tool usage via client rules

You can customize how the MCP server interacts with your AI assistant by editing your client's rules file:

| MCP Client          | Rules File Location               |
| ------------------- | --------------------------------- |
| Claude Desktop/Code | `CLAUDE.md`                       |
| VSCode Copilot      | `.github/copilot-instructions.md` |
| Cursor              | `.cursor/rules`                   |

Example rule:

```md
Always check dependency scores with the depscore tool when you add a new dependency. If the score is low, consider using an alternative library or writing the code yourself.
```

## HTTP service behavior

The HTTP transport serves MCP requests at `/`, answers `GET /health` with the running version, and returns `404` for other paths. It is stateless: each request is self-contained. `GET` and `DELETE` on `/` return `405`. Requests with an `Origin` header are checked against the request host; health probes do not need an `Origin` header.

When OAuth is enabled, the service publishes protected-resource metadata at `/.well-known/oauth-protected-resource` and validates each bearer token through the configured issuer's introspection endpoint. OAuth configuration and the distinction between OAuth access tokens and Socket API tokens are covered in [Authentication for organization-scoped tools](#authentication-for-organization-scoped-tools).

The HTTP request body limit is 4 MiB. Larger requests receive `413 Request body too large`. Unhandled request failures return an MCP internal error when the response is still writable. Tool input schemas reject extra properties and invalid values before a handler runs. Missing credentials return an error result. Upstream failures return an error result with an HTTP status when available.

Tool results use text content. `organizations`, `alerts`, `threat_feed`, and `dependency_search` serialize the Socket API response as JSON. `license_check` returns JSON with the policy it sent and the findings. `fix_suggestions` returns a compact JSON summary of the fix computation. `package_alerts` returns JSON built from the package record. `scan_summary` and `diff_scan` return a trimmed JSON summary. `package_files` returns a file tree with sizes and hashes. `package_compare` returns Markdown tables and change lists. The two blob tools return text or a message that identifies binary content.

### Audit events

Each tool call produces a bounded, versioned audit event. By default, the server appends JSONL records to `~/.socket/mcp-audit.jsonl`. Set `SOCKET_MCP_AUDIT_LOG` to choose another file or `SOCKET_MCP_AUDIT_SINK=stderr` to write records to stderr. The default sink is JSONL. Unknown sink values produce a diagnostic and fall back to JSONL. Existing records are left in place.

Each event names the calling client in a `client` object. `client.family` is the field to group by: one of `claude-ai`, `claude-code`, `cursor`, `codex`, `gemini-cli`, `hermes`, `devin`, `chatgpt`, `copilot`, `vscode`, `windsurf`, `other` (a client that identified itself but was not recognized), or `unknown` (a request that carried no client name or `User-Agent`). The family comes from the client's own MCP name and `User-Agent` and, for a client that sent neither (OAuth traffic on the stateless path), from its OAuth `client_id` (the host of a client ID metadata URL, such as `claude.ai`), which is used only to pick the family and is not recorded. It is for analytics and is not a security signal. `client.name` and `client.version` repeat what the client reported in the request's `clientInfo` (requests on the 2026-07-28 protocol carry it; for others they are absent and the family comes from the `User-Agent`), reduced to lowercase `a-z`, `0-9`, `.`, `_` and `-` (anything else becomes `-`) and each cut to 64 characters, so use them to read single events and not as a grouping key.

A plugin can mark its traffic with the header `X-Socket-Source: <family>[/<version>]`, such as `claude-code/1.0.0`. A blank header counts as absent. For a client that cannot set a header, the query parameter `?socket_source=<family>[/<version>]` on the server URL does the same, and the header wins when both are present. The family is one of the `client.family` values above, so `source` and `family` never name the same client two ways; any other name is recorded as `other`, and a request with no marker has neither field. The marker appears as `client.source`, with `client.sourceVersion` when the version looks like one. Group by `client.source`; `client.sourceVersion` is for reading single events. This separates installed-plugin traffic from a hand-configured server, and it is spoofable, so it is for analytics only.

Prefer the header. The hosted service uses its bare origin as the OAuth `resource`, and the hosted deployment's `resource` parsing rejects a URL with a query string, so a plugin that registers `https://mcp.socket.dev/?socket_source=…` with an OAuth client may fail to sign in. Before a plugin ships the query form, test sign-in with each client you support (Claude, ChatGPT, Cursor) against it.

### Tool completion events

A hosting process can count tool outcomes without parsing responses. When the server runs as a Node child process with an IPC channel and `SOCKET_MCP_TOOL_COMPLETION_IPC=1` is set, every dispatched `tools/call` sends the parent exactly one message:

```json
{
  "type": "socket-mcp.tool_call.completed",
  "version": 1,
  "tool": "depscore",
  "outcome": "failure",
  "cause": "upstream_5xx",
  "credential": "oauth",
  "traffic": "user",
  "family": "claude-code",
  "source": "cursor",
  "durationMs": 412
}
```

`tool` is a registered tool name or `other`. `outcome` is `success`, `failure`, `denied`, `invalid` or `unknown`, so a tool error returned inside an HTTP 200 is visible. `cause` is `none` or the failure cause error reporting uses. `credential` is `api_key`, `oauth`, `operator` (stdio) or `none`. `traffic` is `probe` only when the request carried `X-Socket-MCP-Traffic: probe`, which a host must strip from public requests and set only for its own synthetic checks; any other value reads as `user`. `family` is the client's family from the same fixed list as the audit event's `client.family` (`claude-code`, `claude-ai`, `cursor` and so on, `other`, or `unknown` when the request named no client), so one classifier serves both. `source` is the plugin the request says it came through, from that same list, or `none` when it carried no marker. Both are bounded, so they are safe as metrics labels; neither is a security signal. Without a call id (below), the message never carries arguments, results, tokens or identity hashes. Without the channel or the variable nothing is sent, and a failed send never affects the call.

#### Call ids for audit logging

A host that writes its own audit record per tool call can join the message to the HTTP request that caused it. The host strips any `X-Socket-MCP-Call-Id` header a public client sent and sets its own on each forwarded request: a lowercase UUID such as `3f2b8c1e-9d4a-4e6b-8f1c-2a7d5e9b0c13`. Any other value, including an uppercase or braced UUID, counts as absent. With a valid call id, the message gains four fields and keeps `version: 1`:

```json
{
  "type": "socket-mcp.tool_call.completed",
  "version": 1,
  "tool": "depscore",
  "outcome": "success",
  "cause": "none",
  "credential": "oauth",
  "traffic": "user",
  "family": "claude-code",
  "source": "none",
  "durationMs": 412,
  "callId": "3f2b8c1e-9d4a-4e6b-8f1c-2a7d5e9b0c13",
  "requestId": 7,
  "resources": [
    {
      "kind": "package",
      "ecosystem": "npm",
      "name": "lodash",
      "version": "4.17.21"
    }
  ],
  "resourcesTruncated": false
}
```

`callId` is the header value. `requestId` is the JSON-RPC `id`, normalized as the audit event's `requestId` is: a number, or a string of at most 128 UTF-8 bytes; it is absent when the request had none or its id was longer. `resources` and `resourcesTruncated` repeat the audit event's `resources` and `truncated.resources`: the organizations, packages and files the validated arguments name, empty for a call whose input failed validation or that named an unknown tool. When the audit record could not be built, `resources` is empty and `resourcesTruncated` is `true`. `resources` holds values taken from the arguments (org slugs, package coordinates, file hashes) but never the raw arguments, results, tokens or identity hashes. A request without a valid call id gets the message without these four fields, exactly as before.

The call id comes from the HTTP request, so every call in one request shares it. Requests on the 2026-07-28 protocol cannot batch: the server answers a JSON-RPC batch with `400` before any tool runs. Earlier protocol revisions on the stateless path still dispatch each element of a batch, and each element's message carries the same `callId` with its own `requestId`; a host that needs one call per id should refuse batched `tools/call` requests itself.

When the OAuth child rejects an active token for a missing or mismatched audience, the same channel carries a version-1 `socket-mcp.oauth.resource_rejected` event. Its `reason` is `missing_audience` or `resource_mismatch`. The event omits the audience and credential.

### Error reporting

Error reporting is off by default. Set `SOCKET_MCP_SENTRY_DSN` in HTTP mode to send errors to Sentry, and `SOCKET_MCP_SENTRY_ENVIRONMENT` to name the environment (Sentry's default is `production`). Without the DSN, the Sentry SDK is never loaded and nothing is sent. stdio mode never reports, even when the DSN is set. The DSN must use HTTPS; cleartext HTTP is accepted only for a loopback host, for local testing. A DSN that does not parse, or uses HTTP elsewhere, logs one line, and the server starts without reporting.

Events are sent only for failures on the server's side:

- A tool handler throws.
- A tool call fails because the Socket API answered with a 5xx, the connection failed, the request timed out, or the response could not be handled.
- The MCP handler or the Node adapter reports a serving failure, request routing or body reading throws, or OAuth token verification throws.

Invalid arguments, unknown tools, a caller's missing or rejected token, other upstream 4xx answers, and clients that disconnect are the caller's doing. They send no event; each adds a breadcrumb to the next one.

Every event carries these tags:

| Tag                  | Values                                                                                                                                                                                                                                                |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp.tool`           | A registered tool name, or `unknown`                                                                                                                                                                                                                  |
| `mcp.client`         | The request's `clientInfo.name` (2026-07-28 requests), else the client family of the `User-Agent`'s first product token (such as `claude-code`, `cursor` or `curl`; `other` when not listed), else `unknown`. Lowercased and capped at 64 characters. |
| `mcp.client_version` | The matching version, when it looks like one and fits in 32 characters                                                                                                                                                                                |
| `auth.outcome`       | `bearer_ok`, `bearer_denied`, `operator_denied` (the deployment's own token was rejected), or `unknown` for errors outside a tool call                                                                                                                |
| `tool.outcome`       | `failure` or `denied`, on tool-call events                                                                                                                                                                                                            |
| `failure.cause`      | `thrown`, `upstream_5xx`, `network`, `timeout`, `exception`, or `upstream_denied`, on tool-call events                                                                                                                                                |
| `upstream.status`    | The upstream HTTP status, when there was one                                                                                                                                                                                                          |
| `error.code`         | A Node error code such as `ECONNREFUSED`, when there was one                                                                                                                                                                                          |
| `error.source`       | `mcp_handler`, `mcp_adapter`, `mcp_request`, `http_route`, `http_body`, or `oauth_verify`, on events outside a tool call                                                                                                                              |
| `transport`          | `http`                                                                                                                                                                                                                                                |

The event's `release` is the package version. Tool-call events are grouped by tool, outcome, auth outcome and failure cause, and other events by source and error type, never by message text.

Before an event leaves the process, it is rebuilt from an allowlist. The exception message is replaced with a summary built from the tags, such as `alerts upstream_5xx 502`, because upstream errors embed request URLs and response bodies. Stack frames keep only the function name, the file's basename, the line and the column. Events carry no tokens or token hashes, no request headers (including `Authorization`, `Cookie` and `Mcp-Session-Id`), no query strings, no tool arguments or results, no user data and no host name.

#### Tracing

Set the DSN and `SOCKET_MCP_SENTRY_TRACES_SAMPLE_RATE` to enable tracing. A rate of `0.1` samples 10% of tool calls. The default is `0` (off).

Each sampled call appears in Sentry’s MCP dashboard as `tools/call <tool>` (`mcp.server`, origin `auto.function.mcp_server`). It records the method, registered tool name (or `unknown`), transport, client name and optional version, and whether the call failed. Thrown errors and returned error results both set `error.type` to `tool_error` and the span status to `internal_error`.

Transactions omit child spans, tool arguments and results, request headers, user data, and tags.

On `SIGINT` or `SIGTERM`, the server waits up to two seconds for queued events, then exits. An unreachable Sentry never blocks or fails a request: each send gives up after five seconds.

### Health check endpoint

In HTTP mode, `GET /health` returns a JSON object with `status`, `service`, `version`, and `timestamp`. The endpoint skips origin validation so a health probe can omit `Origin`.

### Domain verification endpoint

The OpenAI plugin portal verifies a domain by reading a token it issues. Set `SOCKET_MCP_APPS_CHALLENGE_TOKEN` to that token, and `GET /.well-known/openai-apps-challenge` returns it as `text/plain`, with no JSON envelope and no trailing newline. The endpoint answers before authentication, because the portal probe carries no credential and no `Origin` header. A deployment that sets no token returns the ordinary 404, so an unconfigured environment never reports itself as verified.

### Troubleshooting

- A local stdio process exits at startup when no browser session or token environment variable is available. Run `socket-mcp login`; use `SOCKET_API_TOKEN` only as a fallback.
- HTTP OAuth requires all three values: `SOCKET_OAUTH_ISSUER`, `SOCKET_OAUTH_INTROSPECTION_CLIENT_ID`, and `SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET`. Partial configuration makes startup fail.
- On HTTP deployments, `organizations`, `alerts`, `threat_feed`, `scan_summary`, `diff_scan`, and `package_files` require the caller's credential. The server does not use a shared operator token for those organization-scoped requests.
- On HTTP deployments, `organizations`, `alerts`, `threat_feed`, `dependency_search`, `fix_suggestions`, and `package_files` require the caller's credential. The server does not use a shared operator token for those organization-scoped requests.
- If a client does not show a newly added tool, restart the client. The `tools/list` response is cached for up to one hour.
