import { useEffect, useMemo, useState } from 'react';
import {
  getAddressBookSearchIndex,
  normalizeAddressBookSearch,
  searchAddressBookIndex,
  type AddressBookSearchIndex,
} from '../addressBook/addressBookSearchIndex';
import type { AddressBookSearchResponse } from '../api/addressBookApi';
import { searchMailContacts, type MailContact } from '../api/mailApi';
import { readNativeAddressBookSnapshot } from '../cache/nativeAddressBookSnapshot';
import { buildNativeMailContactSuggestions, isValidMailRecipient } from './nativeMailModel';

function workContacts(index: AddressBookSearchIndex, term: string): MailContact[] {
  const normalized = normalizeAddressBookSearch(term);
  if (!normalized) return [];
  const tokens = normalized.split(' ');
  const found = new Map<string, MailContact>();
  for (const person of searchAddressBookIndex(index, term)) {
    if (person.dismissal_date || !Array.isArray(person.work_emails)) continue;
    for (const contact of person.work_emails) {
      const email = String(contact?.value || '').trim();
      if (!isValidMailRecipient(email) || /[;,\s<>]/.test(email)) continue;
      const key = email.toLowerCase();
      if (found.has(key)) continue;
      // The shared index also searches personal contacts. Require a match
      // on the displayed name and this specific work address.
      const display = String(person.full_name || '').trim() || email;
      const text = normalizeAddressBookSearch(`${display} ${email}`);
      if (!tokens.every(token => text.includes(token))) continue;
      found.set(key, { email, display });
      if (found.size === 6) return [...found.values()];
    }
  }
  return [...found.values()];
}

export function useMailContactSuggestions(
  input: string, mailboxId: string, userId: number, offline: boolean, canReadDirectory: boolean,
): MailContact[] {
  const term = input.split(/[;,\n]/).pop()?.trim() || '';
  const active = userId > 0 && term.length >= 2;
  const directoryOwner = active && offline && canReadDirectory ? userId : 0;
  const [directory, setDirectory] = useState<{ owner: number; index: AddressBookSearchIndex } | null>(null);
  const [remote, setRemote] = useState<{ owner: number; mailbox: string; query: string; items: MailContact[] } | null>(null);

  useEffect(() => {
    setDirectory(null);
    if (!directoryOwner) return;
    let cancelled = false;
    void readNativeAddressBookSnapshot<AddressBookSearchResponse>(directoryOwner).then(async snapshot => {
      if (cancelled || !snapshot) return;
      const index = await getAddressBookSearchIndex(snapshot.data.items);
      if (!cancelled) setDirectory({ owner: directoryOwner, index });
    }).catch(() => { /* Manual address entry remains available. */ });
    return () => { cancelled = true; };
  }, [directoryOwner]);

  useEffect(() => {
    setRemote(null);
    if (!active || offline) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void searchMailContacts(term, mailboxId).then(items => {
        if (!cancelled) setRemote({ owner: userId, mailbox: mailboxId, query: term, items });
      }).catch(() => { /* Keep the typed address. */ });
    }, 280);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [active, mailboxId, offline, term, userId]);

  return useMemo(() => {
    if (!active) return [];
    if (directory?.owner === directoryOwner) {
      return buildNativeMailContactSuggestions(term, workContacts(directory.index, term));
    }
    const matching = !offline && remote?.owner === userId && remote.mailbox === mailboxId && remote.query === term;
    return buildNativeMailContactSuggestions(term, matching ? remote.items : []);
  }, [active, directory, directoryOwner, mailboxId, offline, remote, term, userId]);
}
