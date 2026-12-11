/** Prototype policies for shared group roles, channels, and archive access. */

export type GroupRole = "owner" | "admin" | "member";
export type GroupMemberStatus = "active" | "left" | "removed";

export interface GroupMember {
  memberId: string;
  displayName: string;
  role: GroupRole;
  status: GroupMemberStatus;
  /** Present on the group mesh right now; unlock chunks require this. */
  online: boolean;
}

export interface GroupChannel {
  channelId: string;
  name: string;
  /** Minimum role that may see the channel. */
  viewRole: GroupRole;
  /** Minimum role that may post. */
  postRole: GroupRole;
}

export interface GroupArchiveFile {
  fileId: string;
  fileName: string;
  size: number;
  totalChunks: number;
  /** Chunk indexes that make the file usable; released only per rules. */
  unlockChunkIndexes: number[];
  /** Co-owned shard fragments per member; useless on their own. */
  shards: Record<string, number[]>;
  /** Explicit per-member file access; nothing is usable without it. */
  grants: Record<string, boolean>;
  uploaderId: string;
}

export interface Group {
  groupId: string;
  name: string;
  /** Bumped on every accepted mutation; drives entity sync ordering. */
  revision: number;
  members: GroupMember[];
  channels: GroupChannel[];
  files: GroupArchiveFile[];
  /** True once no active owner remains; the entity is then read-only and gone. */
  dissolved: boolean;
}

const ROLE_RANK: Record<GroupRole, number> = { owner: 3, admin: 2, member: 1 };
const DEFAULT_CHANNEL_ID = "general";

export function groupRoleRank(role: GroupRole): number {
  return ROLE_RANK[role] ?? 0;
}

function cloneGroup(group: Group): Group {
  return {
    ...group,
    members: group.members.map((member) => ({ ...member })),
    channels: group.channels.map((channel) => ({ ...channel })),
    files: group.files.map((file) => ({
      ...file,
      unlockChunkIndexes: [...file.unlockChunkIndexes],
      shards: Object.fromEntries(
        Object.entries(file.shards).map(([key, value]) => [key, [...value]]),
      ),
      grants: { ...file.grants },
    })),
  };
}

function activeMember(group: Group, memberId: string): GroupMember | null {
  return (
    group.members.find(
      (member) => member.memberId === memberId && member.status === "active",
    ) ?? null
  );
}

/** Number of members who are active and hold the owner role. */
export function activeGroupOwners(group: Group): GroupMember[] {
  return group.members.filter(
    (member) => member.status === "active" && member.role === "owner",
  );
}

/** Look up a member seat, optionally filtered by seat status. */
export function findGroupMember(
  group: Group,
  memberId: string,
  status?: GroupMemberStatus,
): GroupMember | null {
  return (
    group.members.find(
      (member) =>
        member.memberId === memberId &&
        (status === undefined || member.status === status),
    ) ?? null
  );
}

export function groupChannel(
  group: Group,
  channelId: string,
): GroupChannel | null {
  return group.channels.find((entry) => entry.channelId === channelId) ?? null;
}

export function groupArchiveFile(
  group: Group,
  fileId: string,
): GroupArchiveFile | null {
  return group.files.find((entry) => entry.fileId === fileId) ?? null;
}

/**
 * Finish an accepted mutation: recompute dissolution — the entity dissolves
 * when no active owner remains — and advance the revision.
 */
function afterChange(group: Group): Group {
  const next = cloneGroup(group);
  next.revision = group.revision + 1;
  if (activeGroupOwners(next).length === 0) next.dissolved = true;
  return next;
}

export function createGroup(params: {
  groupId: string;
  name: string;
  owner: { memberId: string; displayName: string };
}): Group {
  return afterChange({
    groupId: params.groupId,
    name: params.name,
    revision: 0,
    members: [
      {
        memberId: params.owner.memberId,
        displayName: params.owner.displayName,
        role: "owner",
        status: "active",
        online: true,
      },
    ],
    channels: [
      {
        channelId: DEFAULT_CHANNEL_ID,
        name: "General",
        viewRole: "member",
        postRole: "member",
      },
    ],
    files: [],
    dissolved: false,
  });
}

function isModerator(member: GroupMember): boolean {
  return groupRoleRank(member.role) >= groupRoleRank("admin");
}

function canManage(group: Group, byId: string): GroupMember | null {
  if (group.dissolved) return null;
  const actor = activeMember(group, byId);
  return actor && isModerator(actor) ? actor : null;
}

/** Add a member (or a fresh seat after one was removed). */
export function addGroupMember(
  group: Group,
  byId: string,
  member: { memberId: string; displayName: string },
  role: GroupRole = "member",
): Group | null {
  const actor = canManage(group, byId);
  if (!actor) return null;
  // Only owners may mint co-owners or admins (WhatsApp/Telegram rule).
  if (role !== "member" && actor.role !== "owner") return null;
  if (group.members.some((entry) => entry.memberId === member.memberId))
    return null;
  const next = cloneGroup(group);
  next.members.push({
    memberId: member.memberId,
    displayName: member.displayName,
    role,
    status: "active",
    online: false,
  });
  return afterChange(next);
}

/** Change a member's role; owners only. */
export function setGroupMemberRole(
  group: Group,
  byId: string,
  targetId: string,
  role: GroupRole,
): Group | null {
  if (group.dissolved) return null;
  const actor = activeMember(group, byId);
  if (!actor || actor.role !== "owner") return null;
  const target = activeMember(group, targetId);
  if (!target) return null;
  const next = cloneGroup(group);
  const updated = next.members.find((entry) => entry.memberId === targetId);
  if (updated) updated.role = role;
  return afterChange(next);
}

/** Remove a member. Owners remove anyone; admins remove plain members. */
export function removeGroupMember(
  group: Group,
  byId: string,
  targetId: string,
): Group | null {
  const actor = canManage(group, byId);
  if (!actor) return null;
  const target = activeMember(group, targetId);
  if (!target) return null;
  if (
    actor.role !== "owner" &&
    groupRoleRank(target.role) > groupRoleRank("member")
  )
    return null;
  const next = cloneGroup(group);
  const updated = next.members.find((entry) => entry.memberId === targetId);
  if (updated) {
    updated.status = "removed";
    updated.online = false;
  }
  return afterChange(next);
}

/** A member leaves voluntarily; the seat may return via a fresh add. */
export function leaveGroup(group: Group, selfId: string): Group | null {
  if (group.dissolved) return null;
  const self = activeMember(group, selfId);
  if (!self) return null;
  const next = cloneGroup(group);
  const updated = next.members.find((entry) => entry.memberId === selfId);
  if (updated) {
    updated.status = "left";
    updated.online = false;
  }
  return afterChange(next);
}

/**
 * An owner steps down to plain member. If this leaves the group without any
 * active owner, the entity dissolves.
 */
export function dropGroupOwnership(group: Group, selfId: string): Group | null {
  if (group.dissolved) return null;
  const self = activeMember(group, selfId);
  if (!self || self.role !== "owner") return null;
  const next = cloneGroup(group);
  const updated = next.members.find((entry) => entry.memberId === selfId);
  if (updated) updated.role = "member";
  return afterChange(next);
}

/** Classic transfer: the caller steps down while the target becomes owner. */
export function transferGroupOwnership(
  group: Group,
  byId: string,
  targetId: string,
): Group | null {
  if (group.dissolved) return null;
  const actor = activeMember(group, byId);
  if (!actor || actor.role !== "owner") return null;
  const target = activeMember(group, targetId);
  if (!target || target.memberId === actor.memberId) return null;
  const next = cloneGroup(group);
  for (const entry of next.members) {
    if (entry.memberId === targetId) entry.role = "owner";
    else if (entry.memberId === byId) entry.role = "admin";
  }
  return afterChange(next);
}

export function setMemberOnline(
  group: Group,
  memberId: string,
  online: boolean,
): Group | null {
  const member = activeMember(group, memberId);
  if (!member) return null;
  const next = cloneGroup(group);
  const updated = next.members.find((entry) => entry.memberId === memberId);
  if (updated) updated.online = online;
  return { ...next, revision: group.revision + 1 };
}

/** Create a Discord-style channel with access roles; owner/admin only. */
export function createGroupChannel(
  group: Group,
  byId: string,
  channel: {
    channelId: string;
    name: string;
    viewRole?: GroupRole;
    postRole?: GroupRole;
  },
): Group | null {
  const actor = canManage(group, byId);
  if (!actor) return null;
  if (group.channels.some((entry) => entry.channelId === channel.channelId))
    return null;
  const next = cloneGroup(group);
  next.channels.push({
    channelId: channel.channelId,
    name: channel.name,
    viewRole: channel.viewRole ?? "member",
    postRole: channel.postRole ?? "member",
  });
  return afterChange(next);
}

/** Adjust a channel's access controls; owner/admin only. */
export function setGroupChannelAccess(
  group: Group,
  byId: string,
  channelId: string,
  access: { viewRole?: GroupRole; postRole?: GroupRole },
): Group | null {
  const actor = canManage(group, byId);
  if (!actor) return null;
  const channel = group.channels.find((entry) => entry.channelId === channelId);
  if (!channel) return null;
  const next = cloneGroup(group);
  const updated = next.channels.find((entry) => entry.channelId === channelId);
  if (updated) {
    if (access.viewRole) updated.viewRole = access.viewRole;
    if (access.postRole) updated.postRole = access.postRole;
  }
  return afterChange(next);
}

function channelAccess(
  group: Group,
  memberId: string,
  channelId: string,
  field: "viewRole" | "postRole",
): boolean {
  if (group.dissolved) return false;
  const member = activeMember(group, memberId);
  const channel = group.channels.find((entry) => entry.channelId === channelId);
  if (!member || !channel) return false;
  return groupRoleRank(member.role) >= groupRoleRank(channel[field]);
}

export function canViewGroupChannel(
  group: Group,
  memberId: string,
  channelId: string,
): boolean {
  return channelAccess(group, memberId, channelId, "viewRole");
}

export function canPostInGroupChannel(
  group: Group,
  memberId: string,
  channelId: string,
): boolean {
  return channelAccess(group, memberId, channelId, "postRole");
}

/**
 * Add a file to the group archive. Payload chunks are distributed round-robin
 * across active members as co-owned shards; the unlock chunks stay with the
 * uploader until released by `reconstructChunksFor`. The uploader keeps an
 * explicit grant — nobody else receives one implicitly.
 */
export function shareGroupFile(
  group: Group,
  byId: string,
  file: {
    fileId: string;
    fileName: string;
    size: number;
    totalChunks: number;
    unlockChunkIndexes: number[];
  },
): Group | null {
  const uploader = activeMember(group, byId);
  if (!uploader || group.dissolved) return null;
  if (!Number.isInteger(file.totalChunks) || file.totalChunks < 1) return null;
  const unlock = [...new Set(file.unlockChunkIndexes)].sort((a, b) => a - b);
  if (
    unlock.length === 0 ||
    unlock.some(
      (index) =>
        !Number.isInteger(index) || index < 0 || index >= file.totalChunks,
    )
  )
    return null;
  const unlockSet = new Set(unlock);
  const payload = Array.from(
    { length: file.totalChunks },
    (_, index) => index,
  ).filter((index) => !unlockSet.has(index));
  const holders = group.members.filter((member) => member.status === "active");
  const shards: Record<string, number[]> = Object.fromEntries(
    holders.map((member) => [member.memberId, [] as number[]]),
  );
  payload.forEach((index, position) => {
    const holder = holders[position % holders.length];
    if (holder) shards[holder.memberId]?.push(index);
  });
  const next = cloneGroup(group);
  next.files.push({
    fileId: file.fileId,
    fileName: file.fileName,
    size: file.size,
    totalChunks: file.totalChunks,
    unlockChunkIndexes: unlock,
    shards,
    grants: { [byId]: true },
    uploaderId: byId,
  });
  return afterChange(next);
}

export function grantGroupFileAccess(
  group: Group,
  byId: string,
  fileId: string,
  memberId: string,
): Group | null {
  return setGroupFileGrant(group, byId, fileId, memberId, true);
}

export function revokeGroupFileAccess(
  group: Group,
  byId: string,
  fileId: string,
  memberId: string,
): Group | null {
  return setGroupFileGrant(group, byId, fileId, memberId, false);
}

function setGroupFileGrant(
  group: Group,
  byId: string,
  fileId: string,
  memberId: string,
  granted: boolean,
): Group | null {
  if (group.dissolved) return null;
  // Least privilege: file access is content, not moderation. Only the
  // uploader or a group owner may grant or revoke it — admins moderate
  // membership and channels and can never hand themselves file access.
  const actor = activeMember(group, byId);
  const file = group.files.find((entry) => entry.fileId === fileId);
  if (!actor || !file) return null;
  if (actor.role !== "owner" && file.uploaderId !== byId) return null;
  const next = cloneGroup(group);
  const updated = next.files.find((entry) => entry.fileId === fileId);
  if (updated) updated.grants[memberId] = granted;
  return afterChange(next);
}

/**
 * The unlock chunks that make a file usable. Released only when the member is
 * active in the group, holds an explicit grant, and is logged in right now —
 * the distributed shards alone never reveal a complete file.
 */
export function reconstructChunksFor(
  group: Group,
  fileId: string,
  memberId: string,
): number[] | null {
  if (group.dissolved) return null;
  const member = activeMember(group, memberId);
  const file = group.files.find((entry) => entry.fileId === fileId);
  if (!member || !member.online || !file) return null;
  if (file.grants[memberId] !== true) return null;
  return [...file.unlockChunkIndexes];
}
