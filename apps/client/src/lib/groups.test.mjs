import assert from "node:assert/strict";
import test from "node:test";
import {
  activeGroupOwners,
  addGroupMember,
  canPostInGroupChannel,
  canViewGroupChannel,
  createGroup,
  createGroupChannel,
  dropGroupOwnership,
  findGroupMember,
  grantGroupFileAccess,
  groupArchiveFile,
  groupChannel,
  groupRoleRank,
  leaveGroup,
  reconstructChunksFor,
  removeGroupMember,
  revokeGroupFileAccess,
  setGroupChannelAccess,
  setGroupMemberRole,
  setMemberOnline,
  shareGroupFile,
  transferGroupOwnership,
} from "./groups.ts";

function baseGroup() {
  const created = createGroup({
    groupId: "grp-1",
    name: "Field team",
    owner: { memberId: "alice", displayName: "Alice" },
  });
  let group = addGroupMember(created, "alice", {
    memberId: "bob",
    displayName: "Bob",
  });
  group = addGroupMember(group, "alice", {
    memberId: "cam",
    displayName: "Cam",
  });
  return group;
}

test("groups are entities with an owner, a default channel, and revisions", () => {
  const group = createGroup({
    groupId: "grp-1",
    name: "Field team",
    owner: { memberId: "alice", displayName: "Alice" },
  });
  assert.equal(group.dissolved, false);
  assert.equal(group.revision, 1);
  assert.equal(activeGroupOwners(group).length, 1);
  assert.equal(group.members[0].role, "owner");
  // The group ships with a Discord-style general channel.
  const general = groupChannel(group, "general");
  assert.equal(general?.name, "General");
  assert.equal(general?.viewRole, "member");
  assert.equal(groupRoleRank("owner") > groupRoleRank("admin"), true);
  assert.equal(groupRoleRank("admin") > groupRoleRank("member"), true);
});

test("roles follow the WhatsApp-style moderation ladder", () => {
  const group = baseGroup();
  // Admins cannot mint admins or owners; owners can.
  assert.equal(
    addGroupMember(
      group,
      "bob",
      { memberId: "dan", displayName: "Dan" },
      "admin",
    ),
    null,
  );
  assert.equal(setGroupMemberRole(group, "bob", "cam", "admin"), null);
  const promoted = setGroupMemberRole(group, "alice", "bob", "admin");
  assert.equal(findGroupMember(promoted, "bob")?.role, "admin");
  // Admins remove plain members but not fellow admins.
  assert.ok(removeGroupMember(promoted, "bob", "cam"));
  assert.equal(removeGroupMember(promoted, "bob", "alice"), null);
  // Owner removes anyone.
  const ownerRemoval = removeGroupMember(group, "alice", "bob");
  assert.equal(
    findGroupMember(ownerRemoval, "bob", "removed")?.status,
    "removed",
  );
});

test("the entity dissolves when every owner drops ownership or leaves", () => {
  // Co-ownership: the group survives one owner leaving.
  const group = baseGroup();
  const coOwned = setGroupMemberRole(group, "alice", "bob", "owner");
  const afterLeave = leaveGroup(coOwned, "alice");
  assert.equal(afterLeave.dissolved, false);
  // The remaining owner leaving dissolves the entity.
  const dissolved = leaveGroup(afterLeave, "bob");
  assert.equal(dissolved.dissolved, true);
  assert.equal(activeGroupOwners(dissolved).length, 0);

  // A sole owner dropping ownership dissolves immediately.
  const solo = baseGroup();
  assert.equal(dropGroupOwnership(solo, "alice").dissolved, true);
  // Dropping ownership keeps the group alive while another owner remains.
  const pair = setGroupMemberRole(baseGroup(), "alice", "bob", "owner");
  const stepped = dropGroupOwnership(pair, "alice");
  assert.equal(stepped.dissolved, false);
  assert.equal(findGroupMember(stepped, "alice")?.role, "member");
  // Ownership transfer moves the role instead of minting an extra owner.
  const transferred = transferGroupOwnership(baseGroup(), "alice", "bob");
  assert.equal(transferred.dissolved, false);
  assert.equal(findGroupMember(transferred, "bob")?.role, "owner");
  assert.equal(findGroupMember(transferred, "alice")?.role, "admin");
  // A dissolved entity accepts no further mutations.
  assert.equal(leaveGroup(dissolved, "cam"), null);
  assert.equal(
    addGroupMember(dissolved, "cam", { memberId: "x", displayName: "X" }),
    null,
  );
});

test("channels are Discord-style rooms with role-based access controls", () => {
  const group = baseGroup();
  // Members see and post in the general channel by default.
  assert.equal(canViewGroupChannel(group, "cam", "general"), true);
  assert.equal(canPostInGroupChannel(group, "cam", "general"), true);
  // Members cannot create channels; owners and admins can.
  assert.equal(
    createGroupChannel(group, "cam", { channelId: "ops", name: "Ops" }),
    null,
  );
  const withOps = createGroupChannel(group, "alice", {
    channelId: "ops",
    name: "Ops",
    viewRole: "member",
    postRole: "admin",
  });
  assert.equal(canViewGroupChannel(withOps, "cam", "ops"), true);
  assert.equal(canPostInGroupChannel(withOps, "cam", "ops"), false);
  // Raising the view role hides the channel from plain members entirely.
  const locked = setGroupChannelAccess(withOps, "alice", "ops", {
    viewRole: "admin",
    postRole: "admin",
  });
  assert.equal(canViewGroupChannel(locked, "cam", "ops"), false);
  assert.equal(canViewGroupChannel(locked, "bob", "ops"), false);
  const promoted = setGroupMemberRole(locked, "alice", "bob", "admin");
  assert.equal(canViewGroupChannel(promoted, "bob", "ops"), true);
  assert.equal(canPostInGroupChannel(promoted, "bob", "ops"), true);
  // Removed members lose all channel access.
  const gone = removeGroupMember(promoted, "alice", "cam");
  assert.equal(canViewGroupChannel(gone, "cam", "general"), false);
});

test("the archive co-owns shards and never hands out an unshared file", () => {
  const group = baseGroup();
  const shared = shareGroupFile(group, "alice", {
    fileId: "file-1",
    fileName: "plan.pdf",
    size: 4_096,
    totalChunks: 6,
    unlockChunkIndexes: [4, 5],
  });
  const file = groupArchiveFile(shared, "file-1");
  assert.ok(file);
  const unlock = new Set(file.unlockChunkIndexes);
  // Payload chunks are spread across the active members as shards.
  const union = new Set();
  for (const memberId of ["alice", "bob", "cam"]) {
    const held = file.shards[memberId] ?? [];
    // Nobody holds unlock chunks as shards, so no shard set is a whole file.
    assert.equal(held.some((index) => unlock.has(index)), false);
    for (const index of held) union.add(index);
    assert.ok(held.length < file.totalChunks);
  }
  assert.deepEqual([...union].sort((a, b) => a - b), [0, 1, 2, 3]);
  // Only the uploader holds an implicit grant; nobody else gets one.
  assert.deepEqual(file.grants, { alice: true });
  // Invalid archive entries are refused.
  assert.equal(
    shareGroupFile(group, "alice", {
      fileId: "bad",
      fileName: "bad",
      size: 1,
      totalChunks: 0,
      unlockChunkIndexes: [],
    }),
    null,
  );
  assert.equal(
    shareGroupFile(group, "alice", {
      fileId: "bad",
      fileName: "bad",
      size: 1,
      totalChunks: 3,
      unlockChunkIndexes: [9],
    }),
    null,
  );
});

test("file grants follow least privilege: owner or uploader only", () => {
  const group = shareGroupFile(baseGroup(), "alice", {
    fileId: "file-1",
    fileName: "plan.pdf",
    size: 4_096,
    totalChunks: 6,
    unlockChunkIndexes: [4, 5],
  });
  const admin = setGroupMemberRole(group, "alice", "bob", "admin");
  // Admins moderate membership and channels but cannot hand out file access.
  assert.equal(grantGroupFileAccess(admin, "bob", "file-1", "cam"), null);
  assert.equal(revokeGroupFileAccess(admin, "bob", "file-1", "alice"), null);
  // Owners and the uploader of a share can.
  assert.ok(grantGroupFileAccess(admin, "alice", "file-1", "cam"));
  const camShare = shareGroupFile(admin, "cam", {
    fileId: "file-2",
    fileName: "notes.txt",
    size: 10,
    totalChunks: 2,
    unlockChunkIndexes: [1],
  });
  assert.ok(grantGroupFileAccess(camShare, "cam", "file-2", "bob"));
  // Members with no standing over the file cannot grant at all.
  assert.equal(grantGroupFileAccess(camShare, "bob", "file-2", "cam"), null);
});

test("unlock chunks require membership, an explicit grant, and a live login", () => {
  const group = shareGroupFile(baseGroup(), "alice", {
    fileId: "file-1",
    fileName: "plan.pdf",
    size: 4_096,
    totalChunks: 6,
    unlockChunkIndexes: [4, 5],
  });
  // Shards alone never unlock a file, even for an online member.
  const camOnline = setMemberOnline(group, "cam", true);
  assert.deepEqual(reconstructChunksFor(camOnline, "file-1", "cam"), null);
  // An explicit grant alone is not enough while the member is offline.
  const granted = grantGroupFileAccess(group, "alice", "file-1", "cam");
  assert.deepEqual(reconstructChunksFor(granted, "file-1", "cam"), null);
  // Grant plus a live login releases the unlock chunks.
  const onlineGranted = setMemberOnline(granted, "cam", true);
  assert.deepEqual(reconstructChunksFor(onlineGranted, "file-1", "cam"), [
    4, 5,
  ]);
  // Revoking the grant stops the release immediately.
  const revoked = revokeGroupFileAccess(onlineGranted, "alice", "file-1", "cam");
  assert.deepEqual(reconstructChunksFor(revoked, "file-1", "cam"), null);
  // Members who are removed lose the file with their seat.
  const removed = removeGroupMember(onlineGranted, "alice", "cam");
  assert.deepEqual(reconstructChunksFor(removed, "file-1", "cam"), null);
  // A dissolved group serves no unlock chunks at all.
  const dissolved = leaveGroup(onlineGranted, "alice");
  assert.equal(dissolved.dissolved, true);
  assert.deepEqual(reconstructChunksFor(dissolved, "file-1", "alice"), null);
});