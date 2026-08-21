/**
 * Central catalog for the customer-side RBAC module.
 *
 * Every permission is `${resource}:${action}`. The matrix below is what drives
 * both the authorization checks in `PermissionsService` and the `GET
 * /customer/roles/catalog` response the frontend renders as a checkbox grid —
 * adding a row/column here is the only change needed to extend the matrix on
 * both ends.
 */

export const RESOURCES = [
  'workspace',
  'member',
  'team',
  'call',
  'analytics',
  'audit',
] as const;

export type Resource = (typeof RESOURCES)[number];

export const ACTIONS = [
  'read',
  'create',
  'update',
  'delete',
  'invite',
  'assign',
  'upload',
  'download',
  'export',
] as const;

export type Action = (typeof ACTIONS)[number];

export interface PermissionDef {
  key: string;
  resource: Resource;
  action: Action;
  label: string;
  description: string;
}

const RESOURCE_LABELS: Record<Resource, string> = {
  workspace: 'Workspace',
  member: 'Members',
  team: 'Teams',
  call: 'Calls & Media',
  analytics: 'Analytics',
  audit: 'Audit Logs',
};

export function resourceLabel(resource: Resource): string {
  return RESOURCE_LABELS[resource];
}

/**
 * The 18 permissions. Keys deliberately reuse the singular verbs already used
 * across the schema (`role`, `grantedPermissions`) — `member:view`, not
 * `members:read` — so a permission key always matches `${resource}:${action}`.
 */
export const PERMISSION_CATALOG: PermissionDef[] = [
  // Workspace
  {
    key: 'workspace:view',
    resource: 'workspace',
    action: 'read',
    label: 'View workspace overview & metrics',
    description: 'View workspace overview & metrics',
  },
  {
    key: 'workspace:update',
    resource: 'workspace',
    action: 'update',
    label: 'Edit workspace name, logo, & info',
    description: 'Edit workspace name, logo, & info',
  },
  {
    key: 'workspace:delete',
    resource: 'workspace',
    action: 'delete',
    label: 'Archive or delete workspace',
    description: 'Archive or delete workspace',
  },

  // Members
  {
    key: 'member:view',
    resource: 'member',
    action: 'read',
    label: 'View list of workspace members',
    description: 'View list of workspace members',
  },
  {
    key: 'member:invite',
    resource: 'member',
    action: 'invite',
    label: 'Send invitations to new members',
    description: 'Send invitations to new members',
  },
  {
    key: 'member:update',
    resource: 'member',
    action: 'update',
    label: 'Change member roles & overrides',
    description: 'Change member roles & overrides',
  },
  {
    key: 'member:remove',
    resource: 'member',
    action: 'delete',
    label: 'Remove members from workspace',
    description: 'Remove members from workspace',
  },

  // Teams
  {
    key: 'team:view',
    resource: 'team',
    action: 'read',
    label: 'View teams & team dashboards',
    description: 'View teams & team dashboards',
  },
  {
    key: 'team:create',
    resource: 'team',
    action: 'create',
    label: 'Create new teams',
    description: 'Create new teams',
  },
  {
    key: 'team:update',
    resource: 'team',
    action: 'update',
    label: 'Edit team details',
    description: 'Edit team details',
  },
  {
    key: 'team:assign',
    resource: 'team',
    action: 'assign',
    label: 'Assign/remove members from teams',
    description: 'Assign/remove members from teams',
  },
  {
    key: 'team:delete',
    resource: 'team',
    action: 'delete',
    label: 'Delete or archive teams',
    description: 'Delete or archive teams',
  },

  // Calls & Media
  {
    key: 'call:view',
    resource: 'call',
    action: 'read',
    label: 'Listen to and view call records',
    description: 'Listen to and view call records',
  },
  {
    key: 'call:upload',
    resource: 'call',
    action: 'upload',
    label: 'Upload new audio files for analysis',
    description: 'Upload new audio files for analysis',
  },
  {
    key: 'call:download',
    resource: 'call',
    action: 'download',
    label: 'Download audio files & transcripts',
    description: 'Download audio files & transcripts',
  },
  {
    key: 'call:delete',
    resource: 'call',
    action: 'delete',
    label: 'Remove call records',
    description: 'Remove call records',
  },

  // Analytics
  {
    key: 'analytics:view',
    resource: 'analytics',
    action: 'read',
    label: 'View analytics heatmaps & leaderboards',
    description: 'View analytics heatmaps & leaderboards',
  },
  {
    key: 'analytics:export',
    resource: 'analytics',
    action: 'export',
    label: 'Export analytics report data',
    description: 'Export analytics report data',
  },

  // Audit
  {
    key: 'audit:view',
    resource: 'audit',
    action: 'read',
    label: 'View workspace audit logs',
    description: 'View workspace audit logs',
  },
];

export const ALL_PERMISSIONS: string[] = PERMISSION_CATALOG.map((p) => p.key);

const ALL_PERMISSIONS_SET = new Set(ALL_PERMISSIONS);

export function isValidPermission(permission: string): boolean {
  return ALL_PERMISSIONS_SET.has(permission);
}

export interface SystemRoleDef {
  key: string;
  name: string;
  description: string;
  /** true for `owner` only — bypasses permission checks entirely rather than holding a fixed list. */
  isOwner?: boolean;
  permissions: string[];
}

// Analytics (team dashboards, leaderboards, AI coaching insights) and audit
// logs are restricted to owner/team_lead — agent and viewer never get them by
// default, even though they're `read` actions like the rest of VIEW_PERMISSIONS.
const VIEW_PERMISSIONS = PERMISSION_CATALOG.filter(
  (p) => p.action === 'read' && p.resource !== 'analytics' && p.resource !== 'audit',
).map((p) => p.key);

export const SYSTEM_ROLES: Record<string, SystemRoleDef> = {
  owner: {
    key: 'owner',
    name: 'Owner',
    description:
      'Full control over the workspace, including billing and deletion.',
    isOwner: true,
    permissions: ALL_PERMISSIONS,
  },
  team_lead: {
    key: 'team_lead',
    name: 'Team Lead',
    description:
      'Manages teams, members, and calls. Cannot edit or delete the workspace itself.',
    permissions: ALL_PERMISSIONS.filter(
      (p) => p !== 'workspace:update' && p !== 'workspace:delete',
    ),
  },
  agent: {
    key: 'agent',
    name: 'Agent',
    description:
      'Handles calls day-to-day with read access to the workspace and teams.',
    permissions: [
      'workspace:view',
      'member:view',
      'team:view',
      'call:view',
      'call:upload',
    ],
  },
  viewer: {
    key: 'viewer',
    name: 'Viewer',
    description: 'Read-only access across the workspace.',
    permissions: VIEW_PERMISSIONS,
  },
};

export const SYSTEM_ROLE_KEYS = Object.keys(SYSTEM_ROLES);

/**
 * Historical `WorkspaceMember.role` / `WorkspaceInvitation.role` values predate
 * this module and are stored UPPERCASE (`OWNER`, `TEAM_LEAD`, `MEMBER`, `ADMIN`,
 * `VIEWER`; the invite DTO also allowed `AGENT`). Resolution lower-cases first,
 * then applies this alias map — no data backfill needed, old rows keep working.
 */
export const LEGACY_ROLE_ALIASES: Record<string, string> = {
  member: 'agent',
  admin: 'team_lead',
};
