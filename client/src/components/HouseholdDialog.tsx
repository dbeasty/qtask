import { useEffect, useState, type FormEvent } from 'react';
import {
  addHouseholdMember,
  inviteToHousehold,
  listHousehold,
  listShareContacts,
  removeHouseholdMember,
  updateHouseholdMember,
} from '../api/client';
import type { CollaboratorRole, HouseholdMember, ShareContact } from '../types';
import { ConfirmDialog } from './ConfirmDialog';
import { UserIdentity } from './UserIdentity';

interface HouseholdDialogProps {
  onClose: () => void;
  /** Projects' collaborators changed: the caller may want to reload. */
  onChanged?: () => void;
}

const ROLE_OPTIONS: CollaboratorRole[] = ['manager', 'editor', 'executor', 'viewer'];

function contactLabel(contact: ShareContact): string {
  return contact.displayName ? `${contact.displayName} (${contact.email})` : contact.email;
}

/**
 * Household settings: the people new projects are shared with by default.
 *
 * Someone who has already accepted an invite from you is added at once. Anyone else
 * gets an invite, and joins when they accept — adding them shares projects they have
 * never seen, so it needs their say-so.
 */
export function HouseholdDialog({ onClose, onChanged }: HouseholdDialogProps) {
  const [members, setMembers] = useState<HouseholdMember[]>([]);
  const [contacts, setContacts] = useState<ShareContact[]>([]);
  const [email, setEmail] = useState('');
  const [selectedContactId, setSelectedContactId] = useState('');
  const [role, setRole] = useState<CollaboratorRole>('editor');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<HouseholdMember | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([listHousehold(), listShareContacts().catch(() => ({ contacts: [] as ShareContact[] }))])
      .then(([householdResult, contactsResult]) => {
        if (cancelled) return;
        setMembers(householdResult.members);
        setContacts(contactsResult.contacts);
      })
      .catch((loadError) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : 'Could not load your household');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const memberIds = new Set(members.map((member) => member.userId));
  const availableContacts = contacts.filter((contact) => !memberIds.has(contact.userId));
  const trimmedEmail = email.trim();

  async function handleAdd(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!trimmedEmail && !selectedContactId) {
      setError('Pick someone you have shared with, or enter an email address.');
      return;
    }

    setSaving(true);
    try {
      if (selectedContactId) {
        const { members: updated } = await addHouseholdMember({ userId: selectedContactId, role });
        setMembers(updated);
        setNotice('Added. Your household projects are now shared with them.');
        onChanged?.();
      } else {
        await inviteToHousehold({ email: trimmedEmail, role });
        setNotice('Invite sent. They join your household when they accept.');
      }
      setEmail('');
      setSelectedContactId('');
    } catch (addError) {
      setError(addError instanceof Error ? addError.message : 'Could not add them');
    } finally {
      setSaving(false);
    }
  }

  async function handleRoleChange(userId: string, nextRole: CollaboratorRole) {
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const { members: updated } = await updateHouseholdMember(userId, nextRole);
      setMembers(updated);
      onChanged?.();
    } catch (roleError) {
      setError(roleError instanceof Error ? roleError.message : 'Could not change the role');
    } finally {
      setSaving(false);
    }
  }

  async function confirmRemove() {
    const member = removing;
    setRemoving(null);
    if (!member) return;
    setError(null);
    setNotice(null);
    setSaving(true);
    try {
      const { members: updated } = await removeHouseholdMember(member.userId);
      setMembers(updated);
      onChanged?.();
    } catch (removeError) {
      setError(removeError instanceof Error ? removeError.message : 'Could not remove them');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
    <div className="auth-dialog-backdrop" onClick={onClose}>
      <div
        className="auth-dialog project-members-dialog"
        role="dialog"
        aria-labelledby="household-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id="household-dialog-title">Household</h2>
        <p className="muted project-members-share-hint">
          The people you share with by default. New projects are shared with them unless you choose
          “Just me” or pick people yourself, and someone added later gets your existing household
          projects too.
        </p>

        <h3 className="project-members-subheading">Members</h3>
        {loading ? (
          <p className="muted">Loading…</p>
        ) : (
          <ul className="project-members-list">
            {members.length === 0 && <li className="muted">Nobody yet — only you see your new projects.</li>}
            {members.map((member) => (
              <li key={member.userId} className="project-members-row">
                <UserIdentity user={member} size="sm" />
                <div className="project-members-controls">
                  <select
                    value={member.role}
                    disabled={saving}
                    aria-label={`Role for ${member.displayName || member.email}`}
                    onChange={(event) => void handleRoleChange(member.userId, event.target.value as CollaboratorRole)}
                  >
                    {ROLE_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="danger-button"
                    disabled={saving}
                    onClick={() => setRemoving(member)}
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <form className="project-members-add" onSubmit={handleAdd}>
          <h3 className="project-members-subheading">Add someone</h3>

          <label className="task-form-field">
            Someone you have shared with
            <select
              value={selectedContactId}
              disabled={saving || Boolean(trimmedEmail)}
              onChange={(event) => {
                setSelectedContactId(event.target.value);
                if (event.target.value) setEmail('');
              }}
            >
              <option value="">
                {availableContacts.length > 0 ? 'Choose…' : 'Nobody else has accepted an invite from you yet'}
              </option>
              {availableContacts.map((contact) => (
                <option key={contact.userId} value={contact.userId}>
                  {contactLabel(contact)}
                </option>
              ))}
            </select>
          </label>

          <label className="task-form-field">
            Or invite by email
            <input
              type="email"
              value={email}
              placeholder="them@example.com"
              disabled={saving || Boolean(selectedContactId)}
              onChange={(event) => {
                setEmail(event.target.value);
                if (event.target.value.trim()) setSelectedContactId('');
              }}
            />
            <span className="muted project-members-add-hint">
              They get an invite to one of your household projects, and join your household when they accept.
            </span>
          </label>

          <label className="task-form-field">
            Role
            <select value={role} disabled={saving} onChange={(event) => setRole(event.target.value as CollaboratorRole)}>
              {ROLE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          </label>

          <div className="auth-dialog-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={saving || (!trimmedEmail && !selectedContactId)}
            >
              {selectedContactId ? 'Add to household' : 'Send invite'}
            </button>
          </div>
        </form>

        {notice ? <p className="project-members-success">{notice}</p> : null}
        {error ? <p className="project-toolbar-error">{error}</p> : null}

        <div className="auth-dialog-actions">
          <button type="button" className="secondary-button" onClick={onClose} disabled={saving}>
            Close
          </button>
        </div>
      </div>
    </div>

      {removing ? (
        <ConfirmDialog
          title="Remove from household"
          message={`${removing.displayName || removing.email} will lose access to every project your household shared with them. Projects you shared with them yourself are kept.`}
          confirmLabel="Remove"
          onConfirm={() => void confirmRemove()}
          onCancel={() => setRemoving(null)}
        />
      ) : null}
    </>
  );
}
