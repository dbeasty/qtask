import { useEffect, useState } from 'react';
import { listHousehold, listShareContacts } from '../api/client';
import type { HouseholdMember, ShareContact, ShareMode } from '../types';

export interface ShareChoice {
  shareMode: ShareMode;
  /** For 'custom': ids of people who have already accepted an invite from you. */
  collaboratorIds: string[];
}

export const DEFAULT_SHARE_CHOICE: ShareChoice = { shareMode: 'household', collaboratorIds: [] };

interface ShareModeControlProps {
  value: ShareChoice;
  disabled?: boolean;
  onChange: (choice: ShareChoice) => void;
  onOpenHousehold?: () => void;
}

const OPTIONS: Array<{ mode: ShareMode; label: string }> = [
  { mode: 'household', label: 'Household' },
  { mode: 'private', label: 'Just me' },
  { mode: 'custom', label: 'Choose people' },
];

function personLabel(person: { displayName?: string; email: string }): string {
  return person.displayName ? `${person.displayName} (${person.email})` : person.email;
}

/**
 * Who a new top-level project is shared with. Household is the default: the people
 * you share with rarely change from one project to the next, and sharing that has to
 * be repeated every time is sharing people stop doing.
 */
export function ShareModeControl({ value, disabled = false, onChange, onOpenHousehold }: ShareModeControlProps) {
  const [household, setHousehold] = useState<HouseholdMember[] | null>(null);
  const [contacts, setContacts] = useState<ShareContact[]>([]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      listHousehold().catch(() => ({ members: [] as HouseholdMember[] })),
      listShareContacts().catch(() => ({ contacts: [] as ShareContact[] })),
    ]).then(([householdResult, contactsResult]) => {
      if (cancelled) return;
      setHousehold(householdResult.members);
      setContacts(contactsResult.contacts);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const householdHint =
    household === null
      ? 'Loading your household…'
      : household.length === 0
        ? 'Your household is empty, so for now only you can see it.'
        : `Shared with ${household.map((m) => m.displayName || m.email).join(', ')}.`;

  const toggleContact = (userId: string, checked: boolean) => {
    const ids = new Set(value.collaboratorIds);
    if (checked) ids.add(userId);
    else ids.delete(userId);
    onChange({ ...value, collaboratorIds: [...ids] });
  };

  return (
    <div className="task-form-field share-mode">
      <span>Shared with</span>
      <div className="share-mode-options" role="radiogroup" aria-label="Who can see this project">
        {OPTIONS.map((option) => (
          <button
            key={option.mode}
            type="button"
            role="radio"
            aria-checked={value.shareMode === option.mode}
            className={`user-menu-theme-option${value.shareMode === option.mode ? ' active' : ''}`}
            disabled={disabled}
            onClick={() => onChange({ ...value, shareMode: option.mode })}
          >
            {option.label}
          </button>
        ))}
      </div>

      {value.shareMode === 'household' && (
        <p className="muted share-mode-hint">
          {householdHint}{' '}
          {onOpenHousehold ? (
            <button type="button" className="link-button" onClick={onOpenHousehold} disabled={disabled}>
              Household settings
            </button>
          ) : null}
        </p>
      )}
      {value.shareMode === 'private' && (
        <p className="muted share-mode-hint">Only you can see this project. Your household is not added later either.</p>
      )}
      {value.shareMode === 'custom' &&
        (contacts.length === 0 ? (
          <p className="muted share-mode-hint">
            Nobody has accepted an invite from you yet. Create the project, then invite people from its
            Members dialog.
          </p>
        ) : (
          <fieldset className="share-mode-people" disabled={disabled}>
            <legend className="muted share-mode-hint">
              People who have accepted an invite from you. Invite anyone else from Members afterwards.
            </legend>
            {contacts.map((contact) => (
              <label key={contact.userId} className="share-mode-person">
                <input
                  type="checkbox"
                  checked={value.collaboratorIds.includes(contact.userId)}
                  onChange={(event) => toggleContact(contact.userId, event.target.checked)}
                />
                {personLabel(contact)}
              </label>
            ))}
          </fieldset>
        ))}
    </div>
  );
}
