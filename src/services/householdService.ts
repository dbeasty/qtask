import { isValidObjectId } from 'mongoose';
import { collection } from '../data/index.js';
import type { ProjectDoc, UserDoc } from '../data/documents.js';
import { HttpError } from '../utils/httpError.js';
import { isCollaboratorRole, type CollaboratorRole, type HouseholdMember } from '../types/project.js';
import { projectService } from './projectService.js';
import { inviteService, type SerializedInvite } from './inviteService.js';

function userDocs() {
  return collection<UserDoc>('users');
}

function projectDocs() {
  return collection<ProjectDoc>('projects');
}

export interface SerializedHouseholdMember extends HouseholdMember {
  email: string;
  displayName?: string;
}

/**
 * Your household: the people new projects are shared with by default.
 *
 * Sharing is a user-level setting here rather than a decision repeated per project:
 * a top-level project created with `shareMode: 'household'` (the default) is shared
 * with these people at creation, and keeps following the household as it changes.
 *
 * Two rules carry the design:
 *  - `shareMode` on a project records *intent*, not current membership, so a change
 *    here knows which projects opted in. Only 'household' projects are touched.
 *  - Removing someone is *retroactive*: they lose every project the household gave
 *    them. Projects shared with them deliberately ('custom', or a 'private' project
 *    you later shared by invite, which becomes 'custom') survive — that was a
 *    separate decision.
 *
 * Membership requires prior consent: a member must already have accepted an invite
 * from you (or collaborate on a project you own). Anyone else joins by accepting a
 * household invite (inviteService, `addToHousehold`).
 */
export class HouseholdService {
  async listMembers(userId: string): Promise<SerializedHouseholdMember[]> {
    const owner = await userDocs().findById(userId, { select: 'household' });
    const members = (owner?.household ?? []).filter((m) => isCollaboratorRole(m.role));
    if (members.length === 0) return [];

    const users = await userDocs().find(
      { _id: { $in: members.map((m) => m.userId) } },
      { select: 'email displayName' }
    );
    const byId = new Map(users.map((u) => [String(u._id), u]));

    return members.map((member) => {
      const user = byId.get(member.userId);
      return {
        userId: member.userId,
        role: member.role as CollaboratorRole,
        email: user?.email ?? 'unknown',
        ...(user?.displayName ? { displayName: user.displayName } : {}),
      };
    });
  }

  /**
   * Adds someone who has already consented to share with you, or changes the role of
   * an existing member. Either way every household project is (re)granted, walking
   * descendants through grantCollaboratorAccess, so a role change applies everywhere.
   */
  async addMember(
    userId: string,
    memberUserId: string,
    role: CollaboratorRole = 'editor'
  ): Promise<SerializedHouseholdMember[]> {
    await this.assertCanBeMember(userId, memberUserId, role);
    const isExisting = (await this.memberIds(userId)).has(memberUserId);
    if (!isExisting) {
      const contacts = await projectService.listShareContacts(userId);
      if (!contacts.some((contact) => contact.userId === memberUserId)) {
        throw new HttpError(
          403,
          'Only people who have accepted an invite from you can be added directly; send them a household invite instead'
        );
      }
    }
    return this.applyMember(userId, memberUserId, role);
  }

  /** A role change for someone already in the household. */
  async updateMemberRole(
    userId: string,
    memberUserId: string,
    role: CollaboratorRole
  ): Promise<SerializedHouseholdMember[]> {
    if (!(await this.memberIds(userId)).has(memberUserId)) {
      throw new HttpError(404, 'Not a household member');
    }
    return this.applyMember(userId, memberUserId, role);
  }

  /**
   * Invites someone into the household. An invite is always for a project, so it is
   * sent for one of your household projects — the one you touched last — which the
   * invitee would receive on joining anyway; accepting then backfills the rest.
   */
  async invite(
    userId: string,
    input: { email?: string; userId?: string; role?: CollaboratorRole }
  ): Promise<SerializedInvite> {
    const [anchor] = await projectDocs().find(
      { userId, parentId: null, shareMode: 'household', staging: { $exists: false } },
      { sort: { updatedAt: -1 }, limit: 1, select: '_id' }
    );
    if (!anchor) {
      throw new HttpError(
        409,
        'Create a project shared with your household first — an invite is sent for one of them'
      );
    }
    return inviteService.createInvite(userId, String(anchor._id), {
      ...input,
      addToHousehold: true,
    });
  }

  /**
   * Called when a household invite is accepted: the acceptance *is* the consent, so
   * no share-contact check.
   */
  async addMemberOnInviteAccept(
    inviterUserId: string,
    memberUserId: string,
    role: CollaboratorRole
  ): Promise<void> {
    await this.assertCanBeMember(inviterUserId, memberUserId, role);
    await this.applyMember(inviterUserId, memberUserId, role);
  }

  /**
   * Retroactive: the member loses the household projects, not just future ones —
   * the intuitive reading of "they left the household", and the same thing moving a
   * project out of a shared subtree does. Projects not following the household
   * ('custom', 'private', and those from before households existed) keep them.
   */
  async removeMember(userId: string, memberUserId: string): Promise<SerializedHouseholdMember[]> {
    const owner = await userDocs().findById(userId, { select: 'household' });
    if (!owner) {
      throw new HttpError(404, 'User not found');
    }
    const household = owner.household ?? [];
    if (!household.some((m) => m.userId === memberUserId)) {
      throw new HttpError(404, 'Not a household member');
    }

    await userDocs().updateOne(
      { _id: userId },
      { $set: { household: household.filter((m) => m.userId !== memberUserId) } }
    );

    for (const projectId of await this.householdProjectIds(userId)) {
      await projectService.revokeCollaboratorAccess(projectId, memberUserId);
    }

    return this.listMembers(userId);
  }

  /**
   * Shares projects that were created on a device (offline, or on a phone, which always
   * writes locally first) and have just reached the server. A device cannot do this
   * itself: it has no user documents, and a household it remembered could be out of date
   * and hand a project to someone who has since been removed. So it records only the
   * intent, and the household applied here is the one the owner has now.
   *
   * Only for projects new to the server: later syncs must not undo a removal made on one
   * project. A sub-project follows its top project, whichever of the two arrives first.
   */
  async applyToArrivedProjects(projectIds: string[]): Promise<void> {
    const arrived = new Set(projectIds);
    for (const id of projectIds) {
      const project = await projectDocs().findById(id);
      if (!project || project.staging) continue;
      const top = await this.topProject(project);
      if (!top || top.shareMode !== 'household' || top.userId !== project.userId) continue;

      if (String(top._id) === id) {
        const owner = await userDocs().findById(project.userId, { select: 'household' });
        for (const member of owner?.household ?? []) {
          if (!isCollaboratorRole(member.role)) continue;
          await projectService.grantCollaboratorAccess(id, member.userId, member.role);
        }
      } else if (!arrived.has(String(top._id))) {
        // The top project's people, not the household: someone may have been taken off it.
        for (const c of top.collaborators ?? []) {
          if (!isCollaboratorRole(c.role)) continue;
          await projectService.grantCollaboratorAccess(id, c.userId, c.role);
        }
      }
    }
  }

  /** The project at the top of `project`'s tree; undefined when a parent is missing. */
  private async topProject(project: ProjectDoc): Promise<ProjectDoc | undefined> {
    const seen = new Set<string>();
    let current = project;
    while (current.parentId) {
      if (seen.has(String(current._id))) return undefined;
      seen.add(String(current._id));
      const parent = await projectDocs().findById(String(current.parentId));
      if (!parent) return undefined;
      current = parent;
    }
    return current;
  }

  private async applyMember(
    userId: string,
    memberUserId: string,
    role: CollaboratorRole
  ): Promise<SerializedHouseholdMember[]> {
    const owner = await userDocs().findById(userId, { select: 'household' });
    if (!owner) {
      throw new HttpError(404, 'User not found');
    }
    const household = (owner.household ?? []).map((m) => ({ userId: m.userId, role: m.role }));
    const existing = household.find((m) => m.userId === memberUserId);
    if (existing) {
      existing.role = role;
    } else {
      household.push({ userId: memberUserId, role });
    }
    await userDocs().updateOne({ _id: userId }, { $set: { household } });

    for (const projectId of await this.householdProjectIds(userId)) {
      await projectService.grantCollaboratorAccess(projectId, memberUserId, role);
    }

    return this.listMembers(userId);
  }

  private async assertCanBeMember(
    userId: string,
    memberUserId: string,
    role: CollaboratorRole
  ): Promise<void> {
    if (memberUserId === userId) {
      throw new HttpError(400, 'You are already in your own household');
    }
    if (!isValidObjectId(memberUserId)) {
      throw new HttpError(400, 'Invalid user id');
    }
    if (!isCollaboratorRole(role)) {
      throw new HttpError(400, 'Invalid collaborator role');
    }
    const member = await userDocs().findById(memberUserId, { select: '_id' });
    if (!member) {
      throw new HttpError(404, 'User not found');
    }
  }

  private async memberIds(userId: string): Promise<Set<string>> {
    const owner = await userDocs().findById(userId, { select: 'household' });
    return new Set((owner?.household ?? []).map((m) => m.userId));
  }

  /** Your projects that follow the household. Each one's subtree goes with it. */
  private async householdProjectIds(userId: string): Promise<string[]> {
    const projects = await projectDocs().find(
      { userId, shareMode: 'household', staging: { $exists: false } },
      { select: '_id' }
    );
    return projects.map((p) => String(p._id));
  }
}

export const householdService = new HouseholdService();
