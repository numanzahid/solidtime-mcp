import { createHash } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MCP_SCOPE } from './config.js';
import { clientFor, SolidTimeError } from './solidtime.js';
import type { Connection } from './storage.js';

const uuid = z.uuid();
const organization = { organization_id: uuid.describe('Organization ID from list_organizations') };
const dates = {
  start: z.iso.datetime({ offset: true }).describe('Start time as ISO 8601, including timezone offset'),
  end: z.iso.datetime({ offset: true }).describe('End time as ISO 8601, including timezone offset'),
};
const details = {
  description: z.string().max(500).optional(), project_id: uuid.nullable().optional(),
  task_id: uuid.nullable().optional(), billable: z.boolean().optional(), tags: z.array(uuid).max(30).optional(),
};
const metadata = { securitySchemes: [{ type: 'oauth2', scopes: [MCP_SCOPE] }] };
const readOnly = { _meta: metadata, annotations: { readOnlyHint: true, openWorldHint: false } };
const write = { _meta: metadata, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } };
const update = { ...write, annotations: { ...write.annotations, destructiveHint: true } };
const utc = (time: string) => new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');
const now = () => utc(new Date().toISOString());
const orgPath = (id: string, tail: string) => `/organizations/${id}/${tail}`;
const changingTimers = new Set<string>();

async function changeTimer(connection: Connection, operation: () => Promise<unknown>) {
  const id = `${connection.origin}#${connection.userId}`;
  if (changingTimers.has(id)) throw new SolidTimeError(409, 'A timer change is in progress. Check the active timer before trying again.');
  changingTimers.add(id);
  try { return await operation(); }
  finally { changingTimers.delete(id); }
}

function result(data: unknown) {
  const structuredContent = { data };
  return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
}

async function run(operation: () => Promise<unknown>) {
  try { return result(await operation()); }
  catch (error) {
    return { isError: true, content: [{ type: 'text' as const, text: error instanceof SolidTimeError ? error.message : 'SolidTime returned an unexpected response.' }] };
  }
}

function validateDates(start: string | undefined, end: string | undefined) {
  if (start !== undefined && end !== undefined && utc(end) <= utc(start)) {
    throw new SolidTimeError(422, 'End must be after start.');
  }
}

export function buildMcp(connection: Connection) {
  const server = new McpServer({ name: 'solidtime-mcp', version: '0.1.0' }, {
    instructions: 'Use list_organizations to find organization IDs. Time entries and summaries use the linked member. Find project, task, and tag IDs with the list tools. Ask for a timezone if the user gives an ambiguous time. Use get_active_timer before stopping a timer.',
  });
  const client = clientFor(connection);
  const ownMember = async (orgId: string) => {
    const member = (await client.memberships()).find(({ organization }) => organization.id === orgId);
    if (!member) throw new SolidTimeError(403, 'The linked account is not a member of that organization.');
    return member.id;
  };
  const list = (path: string, description: string, name: string) => {
    server.registerTool(name, { description, inputSchema: { ...organization, page: z.number().int().min(1).optional() }, ...readOnly },
      ({ organization_id, page }) => run(async () => {
        await ownMember(organization_id);
        return client.request(orgPath(organization_id, path), { query: { page } });
      }));
  };

  server.registerTool('get_profile', {
    description: 'Identify the linked SolidTime account.', ...readOnly,
    outputSchema: z.strictObject({ id: z.string().min(1), name: z.string(), email: z.string(), nickname: z.string() }),
    _meta: { ...metadata, 'openai/profile': true },
  }, async () => {
    try {
      const user = await client.profile();
      const identity = createHash('sha256').update(`${connection.origin}#${user.id}`).digest('hex');
      const profile = { id: identity, name: user.name, email: user.email, nickname: new URL(connection.origin).host };
      return { content: [{ type: 'text', text: JSON.stringify(profile) }], structuredContent: profile };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error instanceof SolidTimeError ? error.message : 'Could not read the SolidTime profile.' }] };
    }
  });
  server.registerTool('list_organizations', { description: 'List the SolidTime organizations and roles for the linked account.', ...readOnly },
    () => run(async () => (await client.memberships()).map(({ id, organization, role }) => ({ ...organization, member_id: id, role }))));
  list('projects', 'List projects visible to the linked account in an organization.', 'list_projects');
  list('clients', 'List clients visible to the linked account in an organization.', 'list_clients');
  list('tags', 'List tags in an organization.', 'list_tags');
  server.registerTool('list_tasks', {
    description: 'List tasks in an organization. Provide a project ID to filter. The default lists open tasks.', ...readOnly,
    inputSchema: { ...organization, project_id: uuid.optional(), done: z.enum(['true', 'false', 'all']).optional(), page: z.number().int().min(1).optional() },
  }, ({ organization_id, ...query }) => run(async () => {
    await ownMember(organization_id);
    return client.request(orgPath(organization_id, 'tasks'), { query });
  }));
  server.registerTool('list_time_entries', {
    description: 'List the linked member\'s time entries in the selected date range. Use offset to fetch the next page.', ...readOnly,
    inputSchema: {
      ...organization, ...dates, project_id: uuid.optional(),
      limit: z.number().int().min(1).max(100).default(30), offset: z.number().int().min(0).default(0),
    },
  }, ({ organization_id, start, end, project_id, limit, offset }) => run(async () => {
    validateDates(start, end);
    const response = await client.request(orgPath(organization_id, 'time-entries'), { query: {
      member_id: await ownMember(organization_id), start: utc(start), end: utc(end), project_ids: project_id ? [project_id] : undefined, limit, offset,
    } });
    const entries = z.array(z.unknown()).parse(response.data);
    const total = z.object({ total: z.number().int().nonnegative() }).safeParse(response.meta);
    const more = total.success ? offset + entries.length < total.data.total : entries.length === limit;
    return { entries, next_offset: more && entries.length > 0 ? offset + entries.length : null };
  }));
  server.registerTool('summarize_time', {
    description: 'Summarize the linked member\'s completed entries for a date range. Durations are in seconds. Weekly grouping uses the SolidTime account preferences.',
    ...readOnly, inputSchema: { ...organization, ...dates, group: z.enum(['project', 'week', 'day']).default('project') },
  }, ({ organization_id, start, end, group }) => run(async () => {
    validateDates(start, end);
    if (Date.parse(end) - Date.parse(start) > 366 * 24 * 60 * 60 * 1000) throw new SolidTimeError(422, 'Choose a range of at most 366 days.');
    return (await client.request(orgPath(organization_id, 'time-entries/aggregate'), { query: {
      member_id: await ownMember(organization_id), start: utc(start), end: utc(end), group, active: false,
    } })).data;
  }));
  server.registerTool('get_active_timer', { description: 'Show the linked user\'s current timer across organizations, or null if none is running.', ...readOnly },
    () => run(() => client.active()));

  if (!connection.allowWrite) return server;

  server.registerTool('create_time_entry', {
    description: 'Log a completed time entry for the linked user. Provide timezone-aware timestamps.',
    inputSchema: { ...organization, ...dates, ...details }, ...write,
  }, ({ organization_id, start, end, ...fields }) => run(async () => {
    validateDates(start, end);
    return (await client.request(orgPath(organization_id, 'time-entries'), { method: 'POST', body: {
      ...fields, member_id: await ownMember(organization_id), start: utc(start), end: utc(end),
    } })).data;
  }));
  server.registerTool('update_time_entry', {
    description: 'Edit an existing time entry by ID. Omit fields to preserve them. Use stop_timer to end a running timer.',
    inputSchema: { ...organization, entry_id: uuid, ...details, start: dates.start.optional(), end: dates.end.optional() }, ...update,
  }, ({ organization_id, entry_id, start, end, ...fields }) => run(async () => {
    validateDates(start, end);
    await ownMember(organization_id);
    if (start === undefined && end === undefined && Object.keys(fields).length === 0) throw new SolidTimeError(422, 'Provide at least one field to update.');
    if (end !== undefined && (await client.active())?.id === entry_id) throw new SolidTimeError(422, 'Use stop_timer to stop the active timer.');
    return (await client.request(orgPath(organization_id, `time-entries/${entry_id}`), { method: 'PUT', body: {
      ...fields, ...(start !== undefined && { start: utc(start) }), ...(end !== undefined && { end: utc(end) }),
    } })).data;
  }));
  server.registerTool('start_timer', {
    description: 'Start a timer for the linked user. An existing running timer is left in place.',
    inputSchema: { ...organization, ...details }, ...write,
  }, ({ organization_id, ...fields }) => run(() => changeTimer(connection, async () => {
    const memberId = await ownMember(organization_id);
    if (await client.active()) throw new SolidTimeError(409, 'A timer is already running. Use get_active_timer to inspect it.');
    return (await client.request(orgPath(organization_id, 'time-entries'), { method: 'POST', body: {
      ...fields, member_id: memberId, start: now(), end: null,
    } })).data;
  })));
  server.registerTool('stop_timer', {
    description: 'Stop the linked user\'s active timer at the current time. Provide the ID from get_active_timer.',
    inputSchema: { entry_id: uuid }, ...update,
  }, ({ entry_id }) => run(() => changeTimer(connection, async () => {
    const active = await client.active();
    if (active?.id !== entry_id) throw new SolidTimeError(409, 'That entry is no longer the active timer.');
    const end = now();
    validateDates(active.start, end);
    return (await client.request(orgPath(active.organization_id, `time-entries/${entry_id}`), { method: 'PUT', body: { end } })).data;
  })));
  return server;
}
