//! Shared group membership, channels, and archive access.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(crate) const DEFAULT_CHANNEL_ID: &str = "general";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GroupRole {
    Owner,
    Admin,
    Member,
}

impl GroupRole {
    pub(crate) fn rank(self) -> u8 {
        match self {
            GroupRole::Owner => 3,
            GroupRole::Admin => 2,
            GroupRole::Member => 1,
        }
    }

    pub(crate) fn is_moderator(self) -> bool {
        self.rank() >= GroupRole::Admin.rank()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum GroupMemberStatus {
    Active,
    Left,
    Removed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GroupMember {
    pub(crate) member_id: String,
    pub(crate) display_name: String,
    pub(crate) role: GroupRole,
    pub(crate) status: GroupMemberStatus,
    /// Present on the group mesh right now; unlock chunks require this.
    pub(crate) online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GroupChannel {
    pub(crate) channel_id: String,
    pub(crate) name: String,
    /// Minimum role that may see the channel.
    pub(crate) view_role: GroupRole,
    /// Minimum role that may post.
    pub(crate) post_role: GroupRole,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GroupArchiveFile {
    pub(crate) file_id: String,
    pub(crate) file_name: String,
    pub(crate) size: u64,
    pub(crate) total_chunks: usize,
    /// Chunks that make the file usable; released only per the access rules.
    pub(crate) unlock_chunk_indexes: Vec<usize>,
    /// Co-owned shard fragments per member; useless on their own.
    pub(crate) shards: BTreeMap<String, Vec<usize>>,
    /// Explicit per-member file access; nothing is usable without it.
    pub(crate) grants: BTreeMap<String, bool>,
    pub(crate) uploader_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Group {
    pub(crate) group_id: String,
    pub(crate) name: String,
    /// Bumped on every accepted mutation; drives entity sync ordering.
    pub(crate) revision: u64,
    pub(crate) members: Vec<GroupMember>,
    pub(crate) channels: Vec<GroupChannel>,
    pub(crate) files: Vec<GroupArchiveFile>,
    /// True once no active owner remains; the entity is then gone.
    pub(crate) dissolved: bool,
}

impl Group {
    pub(crate) fn create(
        group_id: impl Into<String>,
        name: impl Into<String>,
        owner_id: impl Into<String>,
        owner_name: impl Into<String>,
    ) -> Self {
        let mut created = Self {
            group_id: group_id.into(),
            name: name.into(),
            revision: 0,
            members: vec![GroupMember {
                member_id: owner_id.into(),
                display_name: owner_name.into(),
                role: GroupRole::Owner,
                status: GroupMemberStatus::Active,
                online: true,
            }],
            channels: vec![GroupChannel {
                channel_id: DEFAULT_CHANNEL_ID.to_string(),
                name: "General".to_string(),
                view_role: GroupRole::Member,
                post_role: GroupRole::Member,
            }],
            files: Vec::new(),
            dissolved: false,
        };
        created.after_change();
        created
    }

    /// Finish an accepted mutation: the entity dissolves when no active owner
    /// remains, and the revision advances for entity sync.
    fn after_change(&mut self) {
        self.revision += 1;
        if !self
            .members
            .iter()
            .any(|m| m.status == GroupMemberStatus::Active && m.role == GroupRole::Owner)
        {
            self.dissolved = true;
        }
    }

    pub(crate) fn member(&self, member_id: &str) -> Option<&GroupMember> {
        self.members.iter().find(|m| m.member_id == member_id)
    }

    fn active_member(&self, member_id: &str) -> Option<&GroupMember> {
        self.members
            .iter()
            .find(|m| m.member_id == member_id && m.status == GroupMemberStatus::Active)
    }

    fn member_mut(&mut self, member_id: &str) -> Option<&mut GroupMember> {
        self.members.iter_mut().find(|m| m.member_id == member_id)
    }

    fn can_manage(&self, by_id: &str) -> bool {
        !self.dissolved
            && self
                .active_member(by_id)
                .is_some_and(|actor| actor.role.is_moderator())
    }

    pub(crate) fn add_member(
        &self,
        by_id: &str,
        member_id: impl Into<String>,
        display_name: impl Into<String>,
        role: GroupRole,
    ) -> Option<Self> {
        let actor = self.active_member(by_id)?;
        if self.dissolved || !actor.role.is_moderator() {
            return None;
        }
        // Only owners may grant owner or admin roles.
        if role != GroupRole::Member && actor.role != GroupRole::Owner {
            return None;
        }
        let member_id = member_id.into();
        if self.member(&member_id).is_some() {
            return None;
        }
        let mut next = self.clone();
        next.members.push(GroupMember {
            member_id,
            display_name: display_name.into(),
            role,
            status: GroupMemberStatus::Active,
            online: false,
        });
        next.after_change();
        Some(next)
    }

    pub(crate) fn set_role(&self, by_id: &str, target_id: &str, role: GroupRole) -> Option<Self> {
        if self.dissolved {
            return None;
        }
        let actor = self.active_member(by_id)?;
        if actor.role != GroupRole::Owner {
            return None;
        }
        self.active_member(target_id)?;
        let mut next = self.clone();
        next.member_mut(target_id)?.role = role;
        next.after_change();
        Some(next)
    }

    pub(crate) fn remove_member(&self, by_id: &str, target_id: &str) -> Option<Self> {
        let actor = self.active_member(by_id)?;
        if !self.can_manage(by_id) {
            return None;
        }
        let target = self.active_member(target_id)?;
        if actor.role != GroupRole::Owner && target.role != GroupRole::Member {
            return None;
        }
        let mut next = self.clone();
        let removed = next.member_mut(target_id)?;
        removed.status = GroupMemberStatus::Removed;
        removed.online = false;
        next.after_change();
        Some(next)
    }

    pub(crate) fn leave(&self, member_id: &str) -> Option<Self> {
        if self.dissolved {
            return None;
        }
        self.active_member(member_id)?;
        let mut next = self.clone();
        let seat = next.member_mut(member_id)?;
        seat.status = GroupMemberStatus::Left;
        seat.online = false;
        next.after_change();
        Some(next)
    }

    /// An owner steps down to plain member; an ownerless group dissolves.
    pub(crate) fn drop_ownership(&self, member_id: &str) -> Option<Self> {
        if self.dissolved {
            return None;
        }
        let actor = self.active_member(member_id)?;
        if actor.role != GroupRole::Owner {
            return None;
        }
        let mut next = self.clone();
        next.member_mut(member_id)?.role = GroupRole::Member;
        next.after_change();
        Some(next)
    }

    /// Classic transfer: the caller steps down while the target becomes owner.
    pub(crate) fn transfer_ownership(&self, by_id: &str, target_id: &str) -> Option<Self> {
        if self.dissolved {
            return None;
        }
        let actor = self.active_member(by_id)?;
        if actor.role != GroupRole::Owner || by_id == target_id {
            return None;
        }
        self.active_member(target_id)?;
        let mut next = self.clone();
        for member in next.members.iter_mut() {
            if member.member_id == target_id {
                member.role = GroupRole::Owner;
            } else if member.member_id == by_id {
                member.role = GroupRole::Admin;
            }
        }
        next.after_change();
        Some(next)
    }

    pub(crate) fn set_online(&self, member_id: &str, online: bool) -> Option<Self> {
        self.active_member(member_id)?;
        let mut next = self.clone();
        next.member_mut(member_id)?.online = online;
        next.revision += 1;
        Some(next)
    }

    /// Create a Discord-style channel with access roles; owner/admin only.
    pub(crate) fn create_channel(
        &self,
        by_id: &str,
        channel_id: impl Into<String>,
        name: impl Into<String>,
        view_role: GroupRole,
        post_role: GroupRole,
    ) -> Option<Self> {
        if !self.can_manage(by_id) {
            return None;
        }
        let channel_id = channel_id.into();
        if self.channel(&channel_id).is_some() {
            return None;
        }
        let mut next = self.clone();
        next.channels.push(GroupChannel {
            channel_id,
            name: name.into(),
            view_role,
            post_role,
        });
        next.after_change();
        Some(next)
    }

    /// Adjust a channel's access controls; owner/admin only.
    pub(crate) fn set_channel_access(
        &self,
        by_id: &str,
        channel_id: &str,
        view_role: Option<GroupRole>,
        post_role: Option<GroupRole>,
    ) -> Option<Self> {
        if !self.can_manage(by_id) {
            return None;
        }
        self.channel(channel_id)?;
        let mut next = self.clone();
        let channel = next
            .channels
            .iter_mut()
            .find(|entry| entry.channel_id == channel_id)?;
        if let Some(role) = view_role {
            channel.view_role = role;
        }
        if let Some(role) = post_role {
            channel.post_role = role;
        }
        next.after_change();
        Some(next)
    }

    pub(crate) fn channel(&self, channel_id: &str) -> Option<&GroupChannel> {
        self.channels.iter().find(|c| c.channel_id == channel_id)
    }

    fn channel_access(&self, member_id: &str, channel_id: &str, view: bool) -> bool {
        if self.dissolved {
            return false;
        }
        let (Some(member), Some(channel)) =
            (self.active_member(member_id), self.channel(channel_id))
        else {
            return false;
        };
        let required = if view {
            channel.view_role
        } else {
            channel.post_role
        };
        member.role.rank() >= required.rank()
    }

    pub(crate) fn can_view_channel(&self, member_id: &str, channel_id: &str) -> bool {
        self.channel_access(member_id, channel_id, true)
    }

    pub(crate) fn can_post_in_channel(&self, member_id: &str, channel_id: &str) -> bool {
        self.channel_access(member_id, channel_id, false)
    }

    pub(crate) fn file(&self, file_id: &str) -> Option<&GroupArchiveFile> {
        self.files.iter().find(|f| f.file_id == file_id)
    }

    /// Add a file to the group archive. Payload chunks are distributed
    /// round-robin across active members as co-owned shards; the unlock chunks
    /// stay with the uploader until released by `reconstruct_chunks_for`. Only
    /// the uploader receives an implicit grant.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn share_file(
        &self,
        by_id: &str,
        file_id: impl Into<String>,
        file_name: impl Into<String>,
        size: u64,
        total_chunks: usize,
        mut unlock_chunk_indexes: Vec<usize>,
    ) -> Option<Self> {
        let uploader = self.active_member(by_id)?;
        if self.dissolved || total_chunks == 0 || uploader.status != GroupMemberStatus::Active {
            return None;
        }
        unlock_chunk_indexes.sort_unstable();
        unlock_chunk_indexes.dedup();
        if unlock_chunk_indexes.is_empty()
            || unlock_chunk_indexes
                .iter()
                .any(|index| *index >= total_chunks)
        {
            return None;
        }
        let unlock: std::collections::BTreeSet<usize> =
            unlock_chunk_indexes.iter().copied().collect();
        let holders: Vec<String> = self
            .members
            .iter()
            .filter(|member| member.status == GroupMemberStatus::Active)
            .map(|member| member.member_id.clone())
            .collect();
        let mut shards: BTreeMap<String, Vec<usize>> = holders
            .iter()
            .map(|member_id| (member_id.clone(), Vec::new()))
            .collect();
        let mut position = 0;
        for index in 0..total_chunks {
            if unlock.contains(&index) {
                continue;
            }
            if let Some(holder) = holders.get(position % holders.len()) {
                shards.entry(holder.clone()).or_default().push(index);
            }
            position += 1;
        }
        let mut grants = BTreeMap::new();
        grants.insert(by_id.to_string(), true);
        let mut next = self.clone();
        next.files.push(GroupArchiveFile {
            file_id: file_id.into(),
            file_name: file_name.into(),
            size,
            total_chunks,
            unlock_chunk_indexes,
            shards,
            grants,
            uploader_id: by_id.to_string(),
        });
        next.after_change();
        Some(next)
    }

    fn set_file_grant(
        &self,
        by_id: &str,
        file_id: &str,
        member_id: &str,
        granted: bool,
    ) -> Option<Self> {
        // Least privilege: file access is content, not moderation. Only the
        // uploader or a group owner may grant or revoke it — admins moderate
        // membership and channels and can never hand themselves file access.
        let actor = self.active_member(by_id)?;
        let file = self.file(file_id)?;
        if actor.role != GroupRole::Owner && file.uploader_id != by_id {
            return None;
        }
        let mut next = self.clone();
        let file = next.files.iter_mut().find(|f| f.file_id == file_id)?;
        file.grants.insert(member_id.to_string(), granted);
        next.after_change();
        Some(next)
    }

    pub(crate) fn grant_file_access(
        &self,
        by_id: &str,
        file_id: &str,
        member_id: &str,
    ) -> Option<Self> {
        self.set_file_grant(by_id, file_id, member_id, true)
    }

    pub(crate) fn revoke_file_access(
        &self,
        by_id: &str,
        file_id: &str,
        member_id: &str,
    ) -> Option<Self> {
        self.set_file_grant(by_id, file_id, member_id, false)
    }

    /// The unlock chunks that make a file usable. Released only when the
    /// member is active in the group, holds an explicit grant, and is logged
    /// in right now — shards alone never reveal a complete file.
    pub(crate) fn reconstruct_chunks_for(
        &self,
        file_id: &str,
        member_id: &str,
    ) -> Option<Vec<usize>> {
        if self.dissolved {
            return None;
        }
        let member = self.active_member(member_id)?;
        let file = self.file(file_id)?;
        if !member.online || file.grants.get(member_id) != Some(&true) {
            return None;
        }
        Some(file.unlock_chunk_indexes.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_group() -> Group {
        let created = Group::create("grp-1", "Field team", "alice", "Alice");
        let with_bob = created
            .add_member("alice", "bob", "Bob", GroupRole::Member)
            .expect("owner adds members");
        with_bob
            .add_member("alice", "cam", "Cam", GroupRole::Member)
            .expect("owner adds members")
    }

    #[test]
    fn groups_are_entities_with_owner_channel_and_revision() {
        let group = Group::create("grp-1", "Field team", "alice", "Alice");
        assert!(!group.dissolved);
        assert_eq!(group.revision, 1);
        assert_eq!(
            group.member("alice").map(|m| m.role),
            Some(GroupRole::Owner)
        );
        let general = group.channel("general").expect("default channel");
        assert_eq!(general.name, "General");
        assert_eq!(general.view_role, GroupRole::Member);
        assert!(GroupRole::Owner.rank() > GroupRole::Admin.rank());
        assert!(GroupRole::Admin.rank() > GroupRole::Member.rank());
    }

    #[test]
    fn roles_follow_the_whatsapp_style_moderation_ladder() {
        let group = base_group();
        // Admins cannot mint admins or owners; owners can.
        assert!(
            group
                .add_member("bob", "dan", "Dan", GroupRole::Admin)
                .is_none()
        );
        assert!(group.set_role("bob", "cam", GroupRole::Admin).is_none());
        let promoted = group
            .set_role("alice", "bob", GroupRole::Admin)
            .expect("owner promotes");
        assert_eq!(
            promoted.member("bob").map(|m| m.role),
            Some(GroupRole::Admin)
        );
        // Admins remove plain members but not fellow owners.
        assert!(promoted.remove_member("bob", "cam").is_some());
        assert!(promoted.remove_member("bob", "alice").is_none());
        // Owner removes anyone; the seat records why it is gone.
        let removed = group.remove_member("alice", "bob").expect("owner removes");
        assert_eq!(
            removed.member("bob").map(|m| m.status),
            Some(GroupMemberStatus::Removed)
        );
    }

    #[test]
    fn the_entity_dissolves_when_owners_drop_ownership_or_leave() {
        // Co-ownership: the group survives one owner leaving.
        let co_owned = base_group()
            .set_role("alice", "bob", GroupRole::Owner)
            .expect("co-owner");
        let after_leave = co_owned.leave("alice").expect("owner leaves");
        assert!(!after_leave.dissolved);
        // The remaining owner leaving dissolves the entity.
        let dissolved = after_leave.leave("bob").expect("last owner leaves");
        assert!(dissolved.dissolved);
        assert!(dissolved.leave("cam").is_none());

        // A sole owner dropping ownership dissolves immediately.
        let solo = base_group().drop_ownership("alice").expect("step down");
        assert!(solo.dissolved);
        // With another owner present the group stays alive.
        let stepped = base_group()
            .set_role("alice", "bob", GroupRole::Owner)
            .expect("co-owner")
            .drop_ownership("alice")
            .expect("step down");
        assert!(!stepped.dissolved);
        assert_eq!(
            stepped.member("alice").map(|m| m.role),
            Some(GroupRole::Member)
        );
        // Transfer moves the role instead of minting an extra owner.
        let transferred = base_group()
            .transfer_ownership("alice", "bob")
            .expect("transfer");
        assert!(!transferred.dissolved);
        assert_eq!(
            transferred.member("bob").map(|m| m.role),
            Some(GroupRole::Owner)
        );
        assert_eq!(
            transferred.member("alice").map(|m| m.role),
            Some(GroupRole::Admin)
        );
    }

    #[test]
    fn channels_are_rooms_with_role_based_access_controls() {
        let group = base_group();
        assert!(group.can_view_channel("cam", "general"));
        assert!(group.can_post_in_channel("cam", "general"));
        // Members cannot create channels; owners and admins can.
        assert!(
            group
                .create_channel("cam", "ops", "Ops", GroupRole::Member, GroupRole::Member)
                .is_none()
        );
        let with_ops = group
            .create_channel("alice", "ops", "Ops", GroupRole::Member, GroupRole::Admin)
            .expect("owner creates channel");
        assert!(with_ops.can_view_channel("cam", "ops"));
        assert!(!with_ops.can_post_in_channel("cam", "ops"));
        // Raising the view role hides the channel from plain members.
        let locked = with_ops
            .set_channel_access(
                "alice",
                "ops",
                Some(GroupRole::Admin),
                Some(GroupRole::Admin),
            )
            .expect("owner locks channel");
        assert!(!locked.can_view_channel("cam", "ops"));
        let promoted = locked
            .set_role("alice", "bob", GroupRole::Admin)
            .expect("owner promotes");
        assert!(promoted.can_view_channel("bob", "ops"));
        assert!(promoted.can_post_in_channel("bob", "ops"));
        // Removed members lose all channel access.
        let gone = promoted.remove_member("alice", "cam").expect("remove");
        assert!(!gone.can_view_channel("cam", "general"));
    }

    fn shared_archive() -> Group {
        base_group()
            .share_file("alice", "file-1", "plan.pdf", 4_096, 6, vec![4, 5])
            .expect("uploader shares")
    }

    #[test]
    fn the_archive_co_owns_shards_and_never_hands_out_unshared_files() {
        let group = shared_archive();
        let file = group.file("file-1").expect("shared file");
        // Payload chunks are spread across the active members as shards, and
        // no member holds the unlock chunks as shards.
        let mut union = std::collections::BTreeSet::new();
        for member_id in ["alice", "bob", "cam"] {
            let held = file.shards.get(member_id).cloned().unwrap_or_default();
            assert!(
                !held
                    .iter()
                    .any(|index| file.unlock_chunk_indexes.contains(index))
            );
            assert!(held.len() < file.total_chunks);
            union.extend(held);
        }
        assert_eq!(union.into_iter().collect::<Vec<_>>(), vec![0, 1, 2, 3]);
        // Only the uploader holds an implicit grant.
        assert_eq!(file.grants.get("alice"), Some(&true));
        assert_eq!(file.grants.get("bob"), None);
        // Invalid archive entries are refused.
        assert!(
            base_group()
                .share_file("alice", "bad", "bad", 1, 0, vec![])
                .is_none()
        );
        assert!(
            base_group()
                .share_file("alice", "bad", "bad", 1, 3, vec![9])
                .is_none()
        );
    }

    #[test]
    fn file_grants_follow_least_privilege_owner_or_uploader_only() {
        let group = shared_archive();
        let admin = group
            .set_role("alice", "bob", GroupRole::Admin)
            .expect("promote");
        // Admins moderate membership and channels but cannot hand out file
        // access, least of all to themselves.
        assert!(admin.grant_file_access("bob", "file-1", "bob").is_none());
        assert!(admin.grant_file_access("bob", "file-1", "cam").is_none());
        assert!(admin.revoke_file_access("bob", "file-1", "alice").is_none());
        // Owners and the uploader of a share can.
        assert!(admin.grant_file_access("alice", "file-1", "cam").is_some());
        let cam_share = admin
            .share_file("cam", "file-2", "notes.txt", 10, 2, vec![1])
            .expect("member shares");
        assert!(
            cam_share
                .grant_file_access("cam", "file-2", "bob")
                .is_some()
        );
        assert!(
            cam_share
                .grant_file_access("bob", "file-2", "cam")
                .is_none()
        );
    }

    #[test]
    fn unlock_chunks_require_membership_grant_and_login() {
        let group = shared_archive();
        // Shards alone never unlock a file, even for an online member.
        let cam_online = group.set_online("cam", true).expect("login");
        assert_eq!(cam_online.reconstruct_chunks_for("file-1", "cam"), None);
        // An explicit grant alone is not enough while the member is offline.
        let granted = group
            .grant_file_access("alice", "file-1", "cam")
            .expect("grant");
        assert_eq!(granted.reconstruct_chunks_for("file-1", "cam"), None);
        // Grant plus a live login releases the unlock chunks.
        let online_granted = granted.set_online("cam", true).expect("login");
        assert_eq!(
            online_granted.reconstruct_chunks_for("file-1", "cam"),
            Some(vec![4, 5])
        );
        // Revoking the grant stops the release immediately.
        let revoked = online_granted
            .revoke_file_access("alice", "file-1", "cam")
            .expect("revoke");
        assert_eq!(revoked.reconstruct_chunks_for("file-1", "cam"), None);
        // Members who are removed lose the file with their seat.
        let removed = online_granted
            .remove_member("alice", "cam")
            .expect("remove");
        assert_eq!(removed.reconstruct_chunks_for("file-1", "cam"), None);
        // A dissolved group serves no unlock chunks at all.
        let dissolved = online_granted.leave("alice").expect("last owner leaves");
        assert!(dissolved.dissolved);
        assert_eq!(dissolved.reconstruct_chunks_for("file-1", "alice"), None);
    }
}
