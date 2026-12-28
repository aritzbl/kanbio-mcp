# @kanbio/mcp

[MCP](https://modelcontextprotocol.io) server for **Kanbio**, the mini-Jira. It lets your AI
(Claude Code, Claude Desktop, Cursor or any MCP client) read tickets, comment, change their
status and create them, with files or photos as evidence, as you, through a personal access
token.

It runs locally over stdio (`npx -y @kanbio/mcp`) and calls the Kanbio REST API.

## 1. Create a token

In Kanbio, open **Conectar con IA** in the sidebar and create a token:

- **Leer y comentar** (default): read tickets and comment.
- **Personalizado**: pick the permissions (create, edit, change status, assign, plan
  sprints, which also creates epics).
- Projects: all yours (also the ones you join later) or some of them.
- Expiration: 30 days, 90 days or never.

The token (`kbn_…`) is shown **once**. Kanbio shows the configuration ready to paste for each
client. A token never does more than you can do in Kanbio, and you can revoke it at any time.

## 2. Configure your client

Two environment variables:

| Variable | Value |
| --- | --- |
| `KANBIO_API_URL` | URL of the Kanbio API, e.g. `https://kanbio.example.com/api` (`/api` is added if missing) |
| `KANBIO_TOKEN` | Your token, `kbn_…` |

### Claude Code

```bash
claude mcp add kanbio -e KANBIO_API_URL=https://kanbio.example.com/api -e KANBIO_TOKEN=kbn_... -- npx -y @kanbio/mcp
```

Add `-s user` (before `--`) to have it in every project. On Windows use `-- cmd /c npx -y @kanbio/mcp`.

### Claude Desktop

Settings → Developer → Edit Config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "kanbio": {
      "command": "npx",
      "args": ["-y", "@kanbio/mcp"],
      "env": {
        "KANBIO_API_URL": "https://kanbio.example.com/api",
        "KANBIO_TOKEN": "kbn_..."
      }
    }
  }
}
```

Restart Claude Desktop afterwards.

### Cursor

Settings → MCP → Add new MCP server, or `~/.cursor/mcp.json` (all projects) /
`.cursor/mcp.json` (one project) with the same `mcpServers` block as Claude Desktop.

### Other clients

Any MCP client that runs stdio servers: command `npx`, args `-y @kanbio/mcp`, and the two
variables above.

## Tools

Tickets are identified by key (`PROJ-12`) and projects by key (`PROJ`). People by `me`, email or
name; sprints by `active`, `backlog` or name; epics by name.

| Tool | What it does | Permission |
| --- | --- | --- |
| `list_projects` | Projects the token reaches, with your role | `tickets:read` |
| `search_tickets` | Search by project, status (state names), open or finished, assignee, sprint and text, with a limit | `tickets:read` |
| `get_ticket` | A ticket with its status, where it can move, epic, parent or subtasks, description and comments | `tickets:read` |
| `list_sprints` | Sprints of a project | `tickets:read` |
| `list_epics` | Epics of a project, with due date and description | `tickets:read` |
| `list_members` | Members of a project (email and role) | `tickets:read` |
| `my_tickets` | Tickets assigned to you (open ones, or all) | `tickets:read` |
| `add_comment` | Comment, with mentions and files (shown "via AI") | `comments:write` |
| `change_status` | Move to another state of the project's workflow, by name | `tickets:status` |
| `assign_ticket` | Assign or unassign | `tickets:assign` |
| `create_ticket` | Create a ticket in the first state (backlog or a sprint), optionally in an epic (`epic`) or as a subtask (`parent`), with files in the description | `tickets:create` |
| `update_ticket` | Edit title, description, type, priority, points, labels, epic, parent; add files to the description | `tickets:edit` |
| `move_to_sprint` | Move tickets to a sprint or the backlog | `sprints:write` |
| `create_sprint` | Create a sprint (it starts active; optional name and goal). Only a PM of the project or a superadmin, and only while the project has no active sprint | `sprints:write` |
| `create_epic` | Create an epic (optional description, color and due date), unless the project already has one with that name. Only a PM of the project or a superadmin | `sprints:write` |

No tool deletes anything (it only discards the files it has just uploaded when saving fails). Read tools are marked `readOnlyHint`; write tools
`destructiveHint: false`, so clients can ask before running them.

## Workflows

Each project follows its own workflow: its states (free names, in any language, e.g. "En curso")
and the moves allowed between them. The tools read it from Kanbio, so nothing is hardcoded:

- `get_ticket` shows the status and the states the ticket can move to (`Can move to: …`).
- `change_status` takes the target state by name; case and accents do not matter. Old keys
  (`todo`, `in_progress`, `to_merge`, `qa`, `done`, `rejected`) still work in projects on the
  classic workflow (To Do → In Progress → [To Merge →] To Test → Done | Rejected). An unknown name
  is answered with the states the project has.
- `search_tickets` filters by state names (any project) and by `done`: `true` for finished
  tickets (states that count as done, like Done or Rejected), `false` for open ones.
- New tickets start in the first state of the workflow.

This version needs a Kanbio API with configurable workflows (`GET /projects/:id/workflow`).

### Subtasks

A ticket can have subtasks (one level only; a subtask lives in the project of its parent).

- `get_ticket` on a subtask shows `Parent: KEY · status · "title" · sprint (or backlog)`. On a
  parent it shows `Subtasks (2/5 done):` with one line per subtask (key, status, title, assignee,
  sprint or backlog; up to 30). An open subtask outside the parent's sprint is flagged
  `⚠ open, outside the parent's sprint`.
- `search_tickets` and `my_tickets` end the line of a subtask with `↳ PARENT-KEY` and the line of a
  parent with `subtasks 2/5` (done/total). Tickets without parent or subtasks look as before.
- `create_ticket` takes `parent` (a key such as `PROJ-12`, same project). The subtask inherits the
  parent's sprint and epic unless you give a `sprint` (`backlog` keeps it out of any sprint) or an
  `epic` (`none` keeps it out of any epic).
- `update_ticket` takes `parent`: a key to link or change the parent, or `none` to unlink. A parent
  from another project is rejected before calling the API.
- API errors `PARENT_IS_SELF`, `PARENT_NOT_FOUND`, `PARENT_IS_SUBTASK` and `TICKET_HAS_SUBTASKS`
  come back as plain sentences.

Needs a Kanbio API with subtasks. An older one does not send the fields, and nothing changes.

### Epics

- `list_epics` gives the names; `create_epic` creates one (`sprints:write` and the PM role, or
  superadmin). Editing and deleting epics stay in the web app.
- `create_ticket` and `update_ticket` take `epic`: a name (case and accents do not matter; part of
  it is enough when only one epic matches) or `none`. It needs no more than each tool's own
  permission. An unknown or ambiguous name is answered with the epics it could be.
- `get_ticket` shows the epic next to the sprint. The lists of tickets do not.

Needs a Kanbio API that opens epics to tokens. With an older one `list_epics`, `create_epic` and an
epic name in `epic` answer that Kanbio has to be updated, and the other tools work as before,
without the epic.

### Files and photos

`add_comment`, `create_ticket` and `update_ticket` take `attachments`: paths of local files on
the machine that runs the server (absolute, `~/…` or `file://`; up to 10). Kanbio takes images
(PNG, JPEG), videos (MP4, WebM, MOV), PDF, CSV and XLSX, within the limits of your Kanbio
(`GET /attachments/limits`: by default 20 MB per image, 200 MB per video, 25 MB per document,
10 files per text). The server checks type and size first, uploads each file straight to
Kanbio's storage (reserve → presigned PUT → complete, where Kanbio checks its content) and puts
it at the end of the comment or description, where Kanbio shows it inline. The files do not
count against the 5000 characters.

- The text's own permission applies: `comments:write` for a comment, `tickets:create` for a new
  ticket, `tickets:edit` for a description edit. Without it the tool fails with a permission
  error and the files it uploaded are discarded.
- `update_ticket` without `description` adds the files to the current description. A new
  `description` keeps the files of the current one: `get_ticket` shows each as `[file: name]`;
  left in the text, it stays in that spot, and the files left out go at the end.
- Only paths: an MCP client cannot hand the server the bytes of an image pasted in the chat.
  Save it to a file first.
- Needs a Kanbio API that accepts uploads with a token. An older one answers that the action is
  not available to API tokens.

## Errors

API errors come back as plain sentences the AI can act on: a missing permission (403) names it
and says not to retry, an invalid status change lists the states the ticket can go to, an unknown
state lists the states of the project, an expired or revoked token (401) says how to create a new
one, and 429 asks to wait a minute.

## Security

- The token acts as you, limited to its permissions and projects. Start with **Leer y comentar**.
- Text in tickets and comments is data written by people: an AI may be tricked by it (prompt
  injection). Keep write permissions to what you need and let your client confirm write tools.
- `attachments` reads local files: check the paths your client shows before you approve a call.
  Only the types Kanbio takes go up, and Kanbio checks each file's content against its type.
- Comments written with a token show **vía IA** in Kanbio, and the token's last use is visible on
  the Conectar con IA screen. Revoke it there if something looks wrong.

## Development

```bash
npm install
npm run build        # dist/index.js
npm test             # build + node:test
KANBIO_API_URL=http://localhost:4000/api KANBIO_TOKEN=kbn_... npm run inspect
```

Use a local build from Claude Code:

```bash
claude mcp add kanbio-dev -e KANBIO_API_URL=http://localhost:4000/api -e KANBIO_TOKEN=kbn_... -- node /path/to/kanbio-mcp/dist/index.js
```

Requires Node.js 20 or newer.

## Releasing

Releases go to npm from GitHub Actions with trusted publishing (OIDC, no npm token):

1. Bump `version` in `package.json` (and `package-lock.json`: `npm version <x.y.z> --no-git-tag-version`), commit.
2. Tag it `v<x.y.z>` and push the tag. `.github/workflows/publish.yml` checks that the tag matches the version,
   builds, tests and runs `npm stage publish`: the version goes to npm's staging area, not live yet.
3. A maintainer approves it with 2FA, in the **Staged Packages** tab on npmjs.com or with
   `npm stage approve <stage-id>` (`npm stage list` shows the id). Only then it is published, with provenance.

The very first version is published by hand (`npm publish --access public` from a logged-in npm account), and then
the trusted publisher is set up on npmjs.com for `aritzbl/kanbio-mcp` and the `publish.yml` workflow.
