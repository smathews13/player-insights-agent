import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationOrganizationOption, ConversationOrganizationSelect } from './ConversationOrganizationSelect';
import {
  CONVERSATION_ORGANIZATION_SELECTION_KEY,
  conversationMatchesOrganizations,
  normalizeOrganizationSelection,
  organizationSelectionSummary,
  railOrganizations,
  readOrganizationSelectionPreference,
  rememberOrganizationSelectionPreference,
  toggleOrganizationSelection,
} from './conversation-organization-selection';
import type { Conversation } from './app-types';

const conversations: Conversation[] = [
  { id: 't2', title: 'A', updated_at: '2026-09-01T10:00:00Z', user_email: 'producer@acme-games.example' },
  { id: '2k', title: 'B', updated_at: '2026-09-01T09:00:00Z', user_email: 'artist@contoso.example' },
  { id: 'db', title: 'C', updated_at: '2026-09-01T08:00:00Z', user_email: 'sam@example.com' },
];

describe('conversation organization filter', () => {
  it('renders represented organizations instead of personas', () => {
    const organizations = railOrganizations(conversations);
    const markup = renderToStaticMarkup(
      <ConversationOrganizationSelect
        organizations={organizations}
        total={conversations.length}
        selected={[]}
        onChange={() => undefined}
      />
    );
    expect(markup).toContain('>All organizations<');
    expect(organizations.map((organization) => organization.name)).toEqual(['contoso.example', 'Databricks', 'acme-games.example']);
    expect(markup).not.toContain('All personas');
  });

  it('filters by the canonical organization derived from the conversation owner', () => {
    expect(conversationMatchesOrganizations(conversations[0], ['domain:acme-games.example'])).toBe(true);
    expect(conversationMatchesOrganizations(conversations[1], ['domain:acme-games.example'])).toBe(false);
    const organizations = railOrganizations(conversations);
    expect(organizationSelectionSummary([], organizations)).toBe('All organizations');
    expect(toggleOrganizationSelection([], 'domain:contoso.example')).toEqual(['domain:contoso.example']);
    expect(toggleOrganizationSelection(['domain:contoso.example'], 'domain:contoso.example')).toEqual([]);
    expect(
      normalizeOrganizationSelection(
        ['missing', 'domain:contoso.example'],
        organizations.map((item) => item.id)
      )
    ).toEqual(['domain:contoso.example']);
  });

  it('renders the Databricks mark and an uploaded customer logo in menu rows', () => {
    const organizations = railOrganizations(conversations);
    const databricks = organizations.find((organization) => organization.id === 'databricks');
    if (!databricks) throw new Error('expected the Databricks organization');
    const customer = {
      ...databricks,
      id: 'domain:acme.example',
      domain: 'acme.example',
      domainSuffixes: ['acme.example'],
      name: 'Acme Interactive',
      monogram: 'AI',
      logoKey: 'monogram' as const,
      logoUrl: '/api/organizations/logo/acme.example?v=1',
      ariaLabel: 'Organization: Acme Interactive',
    };

    const markup = renderToStaticMarkup(
      <>
        <ConversationOrganizationOption organization={databricks} />
        <ConversationOrganizationOption organization={customer} />
      </>
    );
    expect(markup).toContain('data-organization-id="databricks"');
    expect(markup).toContain('roster-organization-mark--image');
    expect(markup).toContain('src="/api/organizations/logo/acme.example?v=1"');
  });
});

describe('conversation organization preference isolation', () => {
  const values = new Map<string, string>();

  afterEach(() => {
    values.clear();
    vi.unstubAllGlobals();
  });

  it('restores only the same admin and represented organizations', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    rememberOrganizationSelectionPreference('alice@example.com', ['2k', 'missing']);
    expect(readOrganizationSelectionPreference('alice@example.com', ['2k'])).toEqual(['2k']);
    expect(readOrganizationSelectionPreference('bob@example.com', ['2k'])).toEqual([]);
    expect(JSON.parse(values.get(CONVERSATION_ORGANIZATION_SELECTION_KEY) ?? '{}')).toMatchObject({
      subject: 'alice@example.com',
    });
  });
});
