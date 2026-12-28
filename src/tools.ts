import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ACCEPTED_TYPES_TEXT,
  filesText,
  keepFiles,
  saveWithAttachments,
  UploadedFile,
} from './attachments.js';
import { describeError } from './errors.js';
import {
  addPeople,
  addProjects,
  addSprints,
  emptyNames,
  Names,
  readableText,
  ticketDetail,
  ticketLine,
  truncate,
  withMentions,
} from './format.js';
import {
  allowedTargets,
  CommentNode,
  Epic,
  EPIC_COLORS,
  findState,
  Kanbio,
  Member,
  matchPeople,
  normalize,
  personName,
  PRIORITIES,
  Sprint,
  stateList,
  STORY_POINTS,
  Ticket,
  TICKET_TYPES,
  ToolInputError,
  Workflow,
} from './kanbio.js';

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const keySchema = z
  .string()
  .min(3)
  .max(80)
  .describe('Ticket key, e.g. PROJ-12 (case does not matter).');
const projectSchema = z
  .string()
  .min(1)
  .max(50)
  .describe('Project key, e.g. PROJ (see list_projects).');
const stateSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .describe(
    'A state name of the project\'s workflow, e.g. "In Progress" or "En curso" (case does not matter).',
  );
const parentSchema = z
  .string()
  .min(1)
  .max(80)
  .describe('Key of the parent ticket in the same project, e.g. PROJ-12.');
const personSchema = z
  .string()
  .min(1)
  .max(120)
  .describe('"me", an email, or a name of a project member.');
const sprintSchema = z
  .string()
  .min(1)
  .max(80)
  .describe('"active" (the active sprint), "backlog", or a sprint name.');
const epicSchema = z.string().min(1).max(120);

/** A calendar day; a rolled-over date like 2026-02-30 is rejected. */
const daySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.')
  .refine(
    (day) => new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day,
    'Not a real date.',
  );

/** The start of the day where this runs, as the Kanbio web sends it. */
const dayStart = (day: string) => new Date(`${day}T00:00:00`).toISOString();

const attachmentsSchema = z
  .array(z.string().min(1).max(1024))
  .min(1)
  .max(10)
  .optional()
  .describe(
    `Files or photos to attach (evidence, screenshots…): absolute paths of local files on the machine running this server. Kanbio takes ${ACCEPTED_TYPES_TEXT}. They are uploaded and placed at the end of the text.`,
  );

const EPIC_DESCRIPTION_LIMIT = 200;

type Result = CallToolResult;

/** "PROJ has no state X", with the states it does have. */
function noSuchState(
  projectKey: string,
  query: string,
  workflow: Workflow,
  more = '',
): ToolInputError {
  return new ToolInputError(
    `${projectKey} has no state "${query}". Its states: ${stateList(workflow.states)}.${more}`,
  );
}

function text(value: string): Result {
  return { content: [{ type: 'text', text: value }] };
}

/** Runs a tool and turns any failure into a message the AI can act on. */
async function run(action: () => Promise<string>): Promise<Result> {
  try {
    return text(await action());
  } catch (error) {
    return { content: [{ type: 'text', text: describeError(error) }], isError: true };
  }
}

/** Names for the people, sprints and projects of these tickets. */
async function namesFor(kanbio: Kanbio, tickets: Ticket[]): Promise<Names> {
  const names = emptyNames();
  addProjects(names, await kanbio.projects());
  const projectIds = [...new Set(tickets.map((ticket) => ticket.projectId))];
  await Promise.all(
    projectIds.map(async (projectId) => {
      const [members, sprints] = await Promise.all([
        kanbio.projectMembers(projectId),
        kanbio.projectSprints(projectId),
      ]);
      addPeople(names, members);
      addSprints(names, sprints);
    }),
  );
  return names;
}

/** The epic a ticket should go to; null for "none". */
async function epicOrNone(
  kanbio: Kanbio,
  projectId: string,
  query: string,
): Promise<Epic | null> {
  return query.trim().toLowerCase() === 'none' ? null : kanbio.epic(projectId, query);
}

/** One line per epic: name, due date and the start of its description. */
function epicLine(epic: Epic): string {
  const description = epic.description?.replace(/\s+/g, ' ').trim();
  return `${epic.name}${epic.dueDate ? ` · due ${epic.dueDate}` : ''}${description ? ` · ${truncate(description, EPIC_DESCRIPTION_LIMIT)}` : ''}`;
}

/** An assignee filter for the search: "me", "none" or a user id. */
async function assigneeFilter(
  kanbio: Kanbio,
  query: string,
  projectId: string | undefined,
): Promise<string> {
  const wanted = query.trim().toLowerCase();
  if (wanted === 'me') return 'me';
  if (['none', 'unassigned', 'nobody'].includes(wanted)) return 'none';
  if (projectId) return (await kanbio.member(projectId, query)).id;
  // Without a project, look for the person in every reachable project.
  const projects = await kanbio.projects();
  const everyone = new Map<string, Member>();
  for (const members of await Promise.all(
    projects.slice(0, 30).map((project) => kanbio.projectMembers(project.id)),
  )) {
    for (const member of members) everyone.set(member.id, member);
  }
  const found = matchPeople([...everyone.values()], query);
  if (found.length === 1) return found[0].id;
  if (found.length === 0) {
    throw new ToolInputError(`Nobody in your projects matches "${query}".`);
  }
  throw new ToolInputError(
    `"${query}" matches several people: ${found
      .map((m) => `${personName(m)} <${m.email}>`)
      .join(', ')}. Use the email.`,
  );
}

interface SearchResult {
  items: Ticket[];
  total: number;
}

async function listTickets(
  kanbio: Kanbio,
  result: SearchResult,
  empty: string,
): Promise<string> {
  if (result.items.length === 0) return empty;
  const names = await namesFor(kanbio, result.items);
  const lines = result.items.map((ticket) => ticketLine(ticket, names));
  const more =
    result.total > result.items.length
      ? `Showing ${result.items.length} of ${result.total} (raise limit or narrow the filters to see more).`
      : `${result.total} ticket${result.total === 1 ? '' : 's'}.`;
  return [
    'key · status · type · priority · title · assignee · sprint',
    ...lines,
    more,
  ].join('\n');
}

export function registerTools(server: McpServer, kanbio: Kanbio): void {
  // ---- Read ----

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'List the Kanbio projects this token can reach, with their key (used by the other tools) and your role in each.',
      annotations: READ,
    },
    () =>
      run(async () => {
        const projects = await kanbio.projects();
        if (projects.length === 0) return 'This token reaches no projects.';
        return projects
          .map(
            (p) =>
              `${p.key} — ${p.name}${p.myRole ? ` (your role: ${p.myRole})` : ''}`,
          )
          .join('\n');
      }),
  );

  server.registerTool(
    'search_tickets',
    {
      title: 'Search tickets',
      description:
        'Search tickets across your projects, most recently updated first. Every filter is optional and they combine (AND). Returns one compact line per ticket; use get_ticket for the full ticket.',
      inputSchema: {
        project: projectSchema.optional(),
        status: z
          .array(stateSchema)
          .min(1)
          .max(50)
          .optional()
          .describe(
            'Any of these states, by name (case does not matter), e.g. ["In Progress", "To Test"]. Each project has its own workflow, so names can differ between projects.',
          ),
        done: z
          .boolean()
          .optional()
          .describe(
            'true: only finished tickets (states that count as done, like Done or Rejected); false: only open ones.',
          ),
        assignee: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe('"me", "none" (unassigned), an email or a name.'),
        sprint: sprintSchema
          .optional()
          .describe(
            '"active" (each project\'s active sprint), "backlog", or a sprint name (needs project).',
          ),
        text: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe('Words in the key, title or description.'),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const project = input.project
          ? await kanbio.project(input.project)
          : undefined;
        let sprint: string | undefined;
        if (input.sprint) {
          const wanted = input.sprint.trim().toLowerCase();
          if (wanted === 'active' || wanted === 'backlog') sprint = wanted;
          else if (!project) {
            throw new ToolInputError(
              'To filter by a sprint name, also give the project.',
            );
          } else sprint = (await kanbio.sprint(project.id, input.sprint)).id;
        }
        // In one project, check the names against its workflow and search by id.
        let stateIds: string[] | undefined;
        if (project && input.status) {
          const workflow = await kanbio.projectWorkflow(project.id);
          stateIds = input.status.map((name) => {
            const state = findState(workflow, name);
            if (!state) throw noSuchState(project.key, name, workflow);
            return state.id;
          });
        }
        const result = await kanbio.api.get<SearchResult>('/tickets/search', {
          projectId: project?.id,
          status: stateIds ? undefined : input.status,
          stateId: stateIds ? [...new Set(stateIds)] : undefined,
          done: input.done,
          assigneeId: input.assignee
            ? await assigneeFilter(kanbio, input.assignee, project?.id)
            : undefined,
          sprint,
          q: input.text,
          limit: input.limit,
        });
        return listTickets(kanbio, result, 'No tickets match.');
      }),
  );

  server.registerTool(
    'get_ticket',
    {
      title: 'Get a ticket',
      description:
        'Read one ticket by key: status and the states it can move to (each project has its own workflow), type, priority, assignee, sprint, epic, description and its comments (threads, oldest first; "via AI" marks comments written through a token).',
      inputSchema: {
        key: keySchema,
        include_comments: z.boolean().default(true),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const ticket = await kanbio.ticket(input.key);
        const [names, comments, workflow, epic] = await Promise.all([
          namesFor(kanbio, [ticket]),
          input.include_comments
            ? kanbio.api.get<CommentNode[]>(`/tickets/${ticket.id}/comments`)
            : Promise.resolve(null),
          // The ticket is still worth reading without its workflow.
          kanbio.ticketWorkflow(ticket).catch(() => null),
          // Also without its epic: an older API does not let tokens read them.
          kanbio.ticketEpic(ticket).catch(() => undefined),
        ]);
        return ticketDetail(ticket, names, comments, workflow, epic?.name);
      }),
  );

  server.registerTool(
    'list_sprints',
    {
      title: 'List sprints',
      description:
        'List the sprints of a project (planned and active; completed ones on request), with dates and goal.',
      inputSchema: {
        project: projectSchema,
        include_completed: z.boolean().default(false),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const project = await kanbio.project(input.project);
        const sprints = (await kanbio.projectSprints(project.id)).filter(
          (s) => input.include_completed || s.status !== 'completed',
        );
        if (sprints.length === 0) return `${project.key} has no open sprints.`;
        return sprints
          .map((s) => {
            const dates =
              s.startDate && s.endDate
                ? ` · ${s.startDate.slice(0, 10)} → ${s.endDate.slice(0, 10)}`
                : '';
            return `${s.name} · ${s.status}${dates}${s.goal ? ` · goal: ${s.goal}` : ''}`;
          })
          .join('\n');
      }),
  );

  server.registerTool(
    'list_epics',
    {
      title: 'List epics',
      description:
        'List the epics of a project, newest first, with their due date and the start of their description when they have them. The names are what `epic` takes in create_ticket and update_ticket. Needs the tickets:read permission.',
      inputSchema: { project: projectSchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const project = await kanbio.project(input.project);
        const epics = await kanbio.projectEpics(project.id);
        if (epics.length === 0) return `${project.key} has no epics.`;
        return epics.map(epicLine).join('\n');
      }),
  );

  server.registerTool(
    'list_members',
    {
      title: 'List project members',
      description:
        'List the members of a project with their email and role (pm, dev, qa), e.g. to assign or mention someone.',
      inputSchema: { project: projectSchema },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const project = await kanbio.project(input.project);
        const members = await kanbio.projectMembers(project.id);
        if (members.length === 0) return `${project.key} has no members.`;
        return members
          .map((m) => `${personName(m)} <${m.email}> · ${m.role}`)
          .join('\n');
      }),
  );

  server.registerTool(
    'my_tickets',
    {
      title: 'My tickets',
      description:
        'Tickets assigned to the token owner across their projects, most recently updated first. Open ones only unless include_done.',
      inputSchema: {
        include_done: z
          .boolean()
          .default(false)
          .describe('Also list finished tickets (states like Done or Rejected).'),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: READ,
    },
    (input) =>
      run(async () => {
        const result = await kanbio.api.get<SearchResult>('/tickets/search', {
          assigneeId: 'me',
          done: input.include_done ? undefined : false,
          limit: input.limit,
        });
        return listTickets(
          kanbio,
          result,
          input.include_done
            ? 'You have no tickets assigned.'
            : 'You have no open tickets assigned.',
        );
      }),
  );

  // ---- Write (nothing here deletes) ----

  server.registerTool(
    'add_comment',
    {
      title: 'Add a comment',
      description:
        'Add a comment to a ticket as the token owner; Kanbio shows it with a "via AI" badge. To mention people, list them in `mentions` (email or name): each "@Name" already in the text becomes the mention, the rest are mentioned at the start. Mentioned people get a notification. Files or photos in `attachments` go at the end of the comment. Needs the comments:write permission.',
      inputSchema: {
        key: keySchema,
        text: z.string().min(1).max(5000).describe('Comment text (plain text).'),
        mentions: z
          .array(personSchema)
          .max(20)
          .optional()
          .describe('People to mention: emails or names of project members.'),
        attachments: attachmentsSchema,
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (input) =>
      run(async () => {
        const ticket = await kanbio.ticket(input.key);
        const people = await Promise.all(
          (input.mentions ?? []).map((m) => kanbio.member(ticket.projectId, m)),
        );
        const unique = [...new Map(people.map((p) => [p.id, p])).values()];
        const content = withMentions(input.text, unique);
        const post = (text: string) =>
          kanbio.api.post<CommentNode>(`/tickets/${ticket.id}/comments`, {
            content: text,
          });
        const { result: comment } = input.attachments
          ? await saveWithAttachments(
              kanbio.api,
              {
                projectId: ticket.projectId,
                paths: input.attachments,
                text: content,
                scope: 'comments:write',
              },
              post,
            )
          : { result: await post(content) };
        return `Comment added to ${ticket.key}: "${readableText(comment.content)}"`;
      }),
  );

  server.registerTool(
    'change_status',
    {
      title: 'Change the status',
      description:
        'Move a ticket to another state. Each project has its own workflow (its states and the moves allowed between them); get_ticket shows the ticket\'s status and where it can move. Give the target state by name (case does not matter; old keys like qa still work in projects on the classic workflow). An invalid move is rejected with the states the ticket can go to. Needs the tickets:status permission.',
      inputSchema: { key: keySchema, status: stateSchema },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (input) =>
      run(async () => {
        const ticket = await kanbio.ticket(input.key);
        const workflow = await kanbio.ticketWorkflow(ticket);
        const target = findState(workflow, input.status);
        if (!target) {
          const project = await kanbio.projectById(ticket.projectId);
          throw noSuchState(
            project?.key ?? 'The project',
            input.status,
            workflow,
            ` From ${ticket.status}, ${ticket.key} can move to: ${stateList(allowedTargets(workflow, ticket.stateId))}.`,
          );
        }
        if (target.id === ticket.stateId) {
          return `${ticket.key} is already in ${ticket.status}.`;
        }
        const updated = await kanbio.api.patch<Ticket>(`/tickets/${ticket.id}`, {
          stateId: target.id,
        });
        return `${updated.key}: ${ticket.status} → ${updated.status}. From there it can move to: ${stateList(allowedTargets(workflow, updated.stateId))}.`;
      }),
  );

  server.registerTool(
    'assign_ticket',
    {
      title: 'Assign a ticket',
      description:
        'Assign a ticket to a project member ("me", email or name), or unassign it with "none". The person must be a member of the ticket\'s project. Needs the tickets:assign permission.',
      inputSchema: {
        key: keySchema,
        assignee: z
          .string()
          .min(1)
          .max(120)
          .describe('"me", "none" to unassign, an email or a name.'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (input) =>
      run(async () => {
        const ticket = await kanbio.ticket(input.key);
        const wanted = input.assignee.trim().toLowerCase();
        const person = ['none', 'unassigned', 'nobody'].includes(wanted)
          ? null
          : await kanbio.member(ticket.projectId, input.assignee);
        await kanbio.api.patch<Ticket>(`/tickets/${ticket.id}`, {
          assigneeId: person?.id ?? null,
        });
        return person
          ? `${ticket.key} assigned to ${personName(person)}.`
          : `${ticket.key} is now unassigned.`;
      }),
  );

  server.registerTool(
    'create_ticket',
    {
      title: 'Create a ticket',
      description:
        "Create a ticket in a project, reported by the token owner. It starts in the first state of the project's workflow (To Do in the classic one). Optionally assign it (needs tickets:assign) or plan it into a sprint (needs sprints:write); otherwise it goes to the backlog. With `parent` (a ticket key in the same project) it is created as a subtask of that ticket; a subtask inherits the parent's sprint and epic unless you give a `sprint` or an `epic` (sprint \"backlog\" keeps it out of any sprint, epic \"none\" out of any epic). Setting the epic needs no other permission. Files or photos in `attachments` go at the end of the description. Needs the tickets:create permission.",
      inputSchema: {
        project: projectSchema,
        title: z.string().min(1).max(200),
        type: z
          .enum(TICKET_TYPES)
          .describe('bug, task or story (user story).'),
        description: z.string().max(8000).optional(),
        priority: z.enum(PRIORITIES).default('medium'),
        story_points: z
          .number()
          .int()
          .refine((n) => (STORY_POINTS as readonly number[]).includes(n), {
            error: `Story points must be one of ${STORY_POINTS.join(', ')}`,
          })
          .optional()
          .describe(`Fibonacci: ${STORY_POINTS.join(', ')}.`),
        assignee: personSchema.optional(),
        sprint: sprintSchema.optional(),
        epic: epicSchema
          .optional()
          .describe(
            'Epic of the project, by name (see list_epics). On a subtask, "none" keeps it from inheriting the epic of its parent.',
          ),
        parent: parentSchema
          .optional()
          .describe(
            'Make it a subtask of this ticket (key in the same project, e.g. PROJ-12). One level only: the parent cannot itself be a subtask.',
          ),
        labels: z.array(z.string().min(1).max(40)).max(20).optional(),
        attachments: attachmentsSchema,
      },
      annotations: { ...WRITE, idempotentHint: false },
    },
    (input) =>
      run(async () => {
        const project = await kanbio.project(input.project);
        const parent = input.parent
          ? await kanbio.parentTicket(project.id, input.parent)
          : null;
        const assignee = input.assignee
          ? await kanbio.member(project.id, input.assignee)
          : null;
        const wantedSprint = input.sprint?.trim().toLowerCase();
        const sprint =
          input.sprint && wantedSprint !== 'backlog'
            ? await kanbio.sprint(project.id, input.sprint)
            : null;
        const epic = input.epic
          ? await epicOrNone(kanbio, project.id, input.epic)
          : undefined;
        // "backlog" on a subtask must not inherit the parent's sprint.
        const backlog = Boolean(parent) && wantedSprint === 'backlog';
        const create = (description: string | undefined) =>
          kanbio.api.post<Ticket>(`/projects/${project.id}/tickets`, {
            title: input.title,
            type: input.type,
            description,
            priority: input.priority,
            storyPoints: input.story_points,
            labels: input.labels,
            ...(assignee ? { assigneeId: assignee.id } : {}),
            ...(sprint ? { sprintId: sprint.id } : {}),
            ...(backlog ? { sprintId: null } : {}),
            // null ("none") on a subtask must not inherit the parent's epic.
            ...(epic === undefined ? {} : { epicId: epic?.id ?? null }),
            ...(parent ? { parentId: parent.id } : {}),
          });
        const { result: ticket, files } = input.attachments
          ? await saveWithAttachments(
              kanbio.api,
              {
                projectId: project.id,
                paths: input.attachments,
                text: input.description,
                scope: 'tickets:create',
              },
              create,
            )
          : { result: await create(input.description), files: [] };
        // A subtask may have inherited the sprint and the epic of its parent.
        const inherited = !sprint && ticket.sprintId
          ? (await kanbio.projectSprints(project.id)).find((s) => s.id === ticket.sprintId)
          : undefined;
        const where = sprint?.name ?? inherited?.name ?? (ticket.sprintId ? 'a sprint' : 'backlog');
        const epicName =
          epic?.name ?? (await kanbio.ticketEpic(ticket).catch(() => undefined))?.name;
        return `Created ${ticket.key}${parent ? ` as a subtask of ${parent.key}` : ''}: "${ticket.title}" (${ticket.status}, ${where}${epicName ? `, epic ${epicName}` : ''}${assignee ? `, assigned to ${personName(assignee)}` : ''})${files.length ? ` with ${filesText(files)}` : ''}.`;
      }),
  );

  server.registerTool(
    'update_ticket',
    {
      title: 'Update a ticket',
      description:
        'Edit the fields of a ticket: title, description, type, priority, story points or labels. Only the fields given change. Status, assignee and sprint have their own tools. `epic` puts the ticket in an epic of its project, by name, or takes it out of its epic ("none"). `parent` makes the ticket a subtask of another ticket of the project (a key), moves it to another parent, or unlinks it ("none"); a ticket that has subtasks cannot become a subtask. Files or photos in `attachments` go at the end of the description (the new one, or the current one when no description is given). A new description keeps the files of the current one: each "[file: name]" that get_ticket showed stays as that file, and the rest go at the end; null clears the description and its files. Needs the tickets:edit permission.',
      inputSchema: {
        key: keySchema,
        title: z.string().min(1).max(200).optional(),
        description: z
          .string()
          .max(8000)
          .nullable()
          .optional()
          .describe('New description; null clears it.'),
        type: z.enum(TICKET_TYPES).optional(),
        priority: z.enum(PRIORITIES).optional(),
        story_points: z
          .number()
          .int()
          .refine((n) => (STORY_POINTS as readonly number[]).includes(n), {
            error: `Story points must be one of ${STORY_POINTS.join(', ')}`,
          })
          .nullable()
          .optional()
          .describe(`Fibonacci: ${STORY_POINTS.join(', ')}; null clears them.`),
        labels: z
          .array(z.string().min(1).max(40))
          .max(20)
          .optional()
          .describe('Replaces every label.'),
        epic: epicSchema
          .optional()
          .describe(
            'Epic of the ticket\'s project, by name (see list_epics), or "none" to leave the ticket without an epic.',
          ),
        parent: parentSchema
          .optional()
          .describe(
            'Key of the new parent in the same project (e.g. PROJ-12), or "none" to unlink the subtask.',
          ),
        attachments: attachmentsSchema,
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (input) =>
      run(async () => {
        const patch: Record<string, unknown> = {};
        if (input.title !== undefined) patch.title = input.title;
        if (input.description !== undefined) patch.description = input.description;
        if (input.type !== undefined) patch.type = input.type;
        if (input.priority !== undefined) patch.priority = input.priority;
        if (input.story_points !== undefined) patch.storyPoints = input.story_points;
        if (input.labels !== undefined) patch.labels = input.labels;
        const fields = Object.keys(patch);
        if (
          fields.length === 0 &&
          !input.attachments &&
          input.parent === undefined &&
          input.epic === undefined
        ) {
          throw new ToolInputError(
            'Nothing to change: give at least one of title, description, type, priority, story_points, labels, epic, parent or attachments.',
          );
        }
        const ticket = await kanbio.ticket(input.key);
        if (input.parent !== undefined) {
          const unlink = input.parent.trim().toLowerCase() === 'none';
          patch.parentId = unlink
            ? null
            : (await kanbio.parentTicket(ticket.projectId, input.parent)).id;
          fields.push('parent');
        }
        if (input.epic !== undefined) {
          const epic = await epicOrNone(kanbio, ticket.projectId, input.epic);
          patch.epicId = epic?.id ?? null;
          fields.push(`epic: ${epic?.name ?? 'none'}`);
        }
        // The AI never sees the file tokens: keep the files it cannot write back.
        if (typeof input.description === 'string') {
          patch.description = keepFiles(input.description, ticket.description);
        }
        const update = (changes: Record<string, unknown>) =>
          kanbio.api.patch<Ticket>(`/tickets/${ticket.id}`, changes);
        let files: UploadedFile[] = [];
        if (input.attachments) {
          ({ files } = await saveWithAttachments(
            kanbio.api,
            {
              projectId: ticket.projectId,
              paths: input.attachments,
              text:
                input.description === undefined
                  ? ticket.description
                  : (patch.description as string | null),
              scope: 'tickets:edit',
            },
            (description) => update({ ...patch, description }),
          ));
        } else {
          await update(patch);
        }
        const changed =
          files.length && !fields.includes('description')
            ? [...fields, 'description']
            : fields;
        return `${ticket.key} updated (${changed.join(', ')})${files.length ? `; attached ${filesText(files)}` : ''}.`;
      }),
  );

  server.registerTool(
    'move_to_sprint',
    {
      title: 'Move tickets to a sprint',
      description:
        'Move one or more tickets to a sprint ("active" or a sprint name) or back to the backlog ("backlog"). Completed sprints are not allowed. Needs the sprints:write permission.',
      inputSchema: {
        keys: z.array(keySchema).min(1).max(50),
        sprint: sprintSchema,
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (input) =>
      run(async () => {
        const tickets = await Promise.all(input.keys.map((key) => kanbio.ticket(key)));
        const toBacklog = input.sprint.trim().toLowerCase() === 'backlog';
        const byProject = new Map<string, Ticket[]>();
        for (const ticket of tickets) {
          byProject.set(ticket.projectId, [
            ...(byProject.get(ticket.projectId) ?? []),
            ticket,
          ]);
        }
        const lines: string[] = [];
        for (const [projectId, group] of byProject) {
          const sprint = toBacklog ? null : await kanbio.sprint(projectId, input.sprint);
          await kanbio.api.post<Ticket[]>(`/projects/${projectId}/tickets/move`, {
            ticketIds: [...new Set(group.map((ticket) => ticket.id))],
            sprintId: sprint?.id ?? null,
          });
          kanbio.forgetSprints(projectId);
          lines.push(
            `${group.map((ticket) => ticket.key).join(', ')} → ${sprint ? sprint.name : 'backlog'}.`,
          );
        }
        return lines.join('\n');
      }),
  );

  server.registerTool(
    'create_sprint',
    {
      title: 'Create a sprint',
      description:
        'Create a sprint in a project. Kanbio starts it as the active sprint and numbers it ("Sprint N") unless you give a name, so the project must not have an active sprint (it is completed in Kanbio, not here). Needs the sprints:write permission and the PM or superadmin role in the project.',
      inputSchema: {
        project: projectSchema,
        start_date: daySchema.describe('First day, YYYY-MM-DD.'),
        end_date: daySchema.describe('Last day, YYYY-MM-DD, not before start_date.'),
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe('Sprint name. By default Kanbio numbers it.'),
        goal: z.string().trim().min(1).max(300).optional().describe('Sprint goal.'),
      },
      annotations: WRITE,
    },
    (input) =>
      run(async () => {
        if (input.end_date < input.start_date) {
          throw new ToolInputError('end_date must not be before start_date.');
        }
        const project = await kanbio.project(input.project);
        const created = await kanbio.api.post<Sprint>(`/projects/${project.id}/sprints`, {
          startDate: dayStart(input.start_date),
          endDate: dayStart(input.end_date),
        });
        kanbio.forgetSprints(project.id);
        const summary = (sprint: Sprint) =>
          `${sprint.name} in ${project.key} · ${sprint.status} · ${input.start_date} → ${input.end_date}${sprint.goal ? ` · goal: ${sprint.goal}` : ''}`;
        if (!input.name && !input.goal) return `Created ${summary(created)}.`;
        // The API creates with dates only; name and goal are a second call.
        try {
          const updated = await kanbio.api.patch<Sprint>(`/sprints/${created.id}`, {
            name: input.name,
            goal: input.goal,
          });
          return `Created ${summary(updated)}.`;
        } catch (error) {
          return `Created ${summary(created)}, but its name/goal were not saved: ${describeError(error)}`;
        }
      }),
  );

  server.registerTool(
    'create_epic',
    {
      title: 'Create an epic',
      description:
        'Create an epic in a project. If the project already has an epic with that name (case and accents do not matter), nothing is created and the answer says so. To put tickets in it, use `epic` in create_ticket or update_ticket. Needs the sprints:write permission and the PM role in the project (or superadmin).',
      inputSchema: {
        project: projectSchema,
        name: z.string().trim().min(1).max(120).describe('Epic name.'),
        description: z.string().trim().max(1000).optional(),
        color: z.enum(EPIC_COLORS).optional().describe('violet by default.'),
        due_date: daySchema.optional().describe('Due date, YYYY-MM-DD.'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    (input) =>
      run(async () => {
        const project = await kanbio.project(input.project);
        // Fresh: a cached list could miss an epic created a moment ago.
        kanbio.forgetEpics(project.id);
        const existing = (await kanbio.projectEpics(project.id)).find(
          (epic) => normalize(epic.name) === normalize(input.name),
        );
        if (existing) {
          return `${project.key} already has that epic, nothing was created: ${epicLine(existing)}`;
        }
        const created = await kanbio.api.post<Epic>(`/projects/${project.id}/epics`, {
          name: input.name,
          description: input.description,
          color: input.color,
          dueDate: input.due_date,
        });
        kanbio.forgetEpics(project.id);
        return `Created epic in ${project.key} (${created.color}): ${epicLine(created)}`;
      }),
  );
}
