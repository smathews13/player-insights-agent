/**
 * Whose memories a request may touch, decided from the verified caller only.
 *
 * Nothing from the request body, the URL or the model reaches this. The actor
 * is the signed-in person, and when a Super admin has assigned that person a
 * service-principal persona, the persona is part of the actor too. A persona is
 * a different set of data grants, so a preference saved while asking under one
 * must not follow the person into another, and two people who share a persona
 * must never share each other's memories. Keying on the persona's own id alone
 * would do exactly that, which is why the person is always in the key.
 */

export interface MemoryScope {
  /** The verified person, lowercased. */
  email: string;
  /** The managed-memory actor id. Never shown to anybody. */
  actorId: string;
  /** `self`, or `persona:<id>`. Stored beside each memory for erasure and listing. */
  scope: string;
  /** What the person is told the scope is. */
  label: string;
}

export interface MemoryPersona {
  id: string;
  displayName: string;
}

/** The scope for this caller, or null when there is no verified person to key it on. */
export function memoryScopeFor(email: string, persona: MemoryPersona | null | undefined): MemoryScope | null {
  const person = email.trim().toLowerCase();
  if (!person || !person.includes('@')) return null;
  if (persona?.id) {
    const scope = `persona:${persona.id}`;
    return {
      email: person,
      actorId: `user:${person}|${scope}`,
      scope,
      label: `While you ask as ${persona.displayName || 'your assigned persona'}`,
    };
  }
  return { email: person, actorId: `user:${person}|self`, scope: 'self', label: 'When you ask as yourself' };
}
