import { describe, expect, it } from 'vitest';
import {
  ORGANIZATION_MANIFEST,
  applyOrganizationProfiles,
  organizationDomainMatchesSuffixes,
  organizationForEmail,
  organizationMappingsFromFilterOptions,
  organizationMonogramForDomain,
  organizationOptionsForEmails,
  organizationsForEmails,
  organizationSuffixesForDomainSelection,
  organizationSuffixesForSelection,
  parseOrganizationMappings,
  sanitizeOrganizationFilterOptions,
} from './organization-mapping';

const mappings = parseOrganizationMappings(
  JSON.stringify([
    { domain: 'example.org', name: 'Example Cooperative', monogram: 'EC' },
    { domain: 'studio.example.org', name: 'Example Studio', monogram: 'ES' },
  ])
);
const multiDomainOrganization = {
  id: 'example-studio',
  domain: 'studio.example',
  domainSuffixes: ['studio.example', 'partner.example'],
  name: 'Example Studio',
  monogram: 'ES',
  logoKey: 'monogram' as const,
  ariaLabel: 'Organization: Example Studio',
  fallback: 'monogram' as const,
};
const multiDomainMappings = parseOrganizationMappings(JSON.stringify([multiDomainOrganization]));

describe('organization mapping', () => {
  it('stores canonical ids, suffixes, local logo keys, labels and safe fallbacks', () => {
    expect(
      ORGANIZATION_MANIFEST.map(({ id, name, domain, logoKey, fallback }) => ({ id, name, domain, logoKey, fallback }))
    ).toEqual([
      {
        id: 'databricks',
        name: 'Databricks',
        domain: 'databricks.com',
        logoKey: 'databricks',
        fallback: 'monogram',
      },
    ]);
    for (const organization of ORGANIZATION_MANIFEST) {
      expect(organization.domainSuffixes).toContain(organization.domain);
      expect(organization.ariaLabel).toBe(`Organization: ${organization.name}`);
    }
  });

  it('matches domains case-insensitively and prefers the longest exact suffix', () => {
    expect(organizationForEmail('A@STUDIO.EXAMPLE.ORG', mappings).name).toBe('Example Studio');
    expect(organizationForEmail('a@team.example.org', mappings).name).toBe('Example Cooperative');
  });

  it('resolves a selected organization to every exact-boundary registered suffix', () => {
    const suffixes = organizationSuffixesForDomainSelection('PARTNER.EXAMPLE.', multiDomainMappings);
    expect(suffixes).toEqual(['studio.example', 'partner.example']);
    expect(organizationDomainMatchesSuffixes('studio.example', suffixes)).toBe(true);
    expect(organizationDomainMatchesSuffixes('north.partner.example', suffixes)).toBe(true);
    expect(organizationDomainMatchesSuffixes('evil-studio.example', suffixes)).toBe(false);
    expect(organizationDomainMatchesSuffixes('unrelated.example', suffixes)).toBe(false);
  });

  it.each([
    ['leader@labs.databricks.com', 'databricks'],
    ['producer@acme.example', 'domain:acme.example'],
    ['artist@contoso.example', 'domain:contoso.example'],
    ['designer@northwindgames.com', 'domain:northwindgames.com'],
  ])('maps canonical organization domains for %s', (email, id) => {
    expect(organizationForEmail(email, []).id).toBe(id);
  });

  it('uses a domain-derived mark without inferring a legal affiliation', () => {
    expect(organizationForEmail('person@outside.test', mappings)).toMatchObject({
      id: 'domain:outside.test',
      domain: 'outside.test',
      name: 'outside.test',
      monogram: 'OU',
      logoKey: 'monogram',
      fallback: 'monogram',
    });
    expect(organizationForEmail('person@notexample.org', mappings).id).toBe('domain:notexample.org');
    expect(organizationForEmail('not-an-email', mappings).name).toBe('External');
  });

  it('derives compact digit-aware marks from neutral registrable labels', () => {
    expect(organizationMonogramForDomain('studio2games.example')).toBe('S2');
    expect(organizationMonogramForDomain('north.studio2games.example')).toBe('S2');
    expect(organizationMonogramForDomain('2k.example')).toBe('Contoso');
    expect(organizationMonogramForDomain('outside.test')).toBe('OU');
  });

  it('lets an explicit deployment overlay win over the derived mark', () => {
    const configured = parseOrganizationMappings(
      JSON.stringify([{ domain: 'studio2games.example', name: 'Configured Studio', monogram: 'CS' }])
    );
    expect(organizationForEmail('reader@north.studio2games.example', configured)).toMatchObject({
      name: 'Configured Studio',
      monogram: 'CS',
      fallback: 'monogram',
    });
  });

  it('fails closed on malformed configuration', () => {
    expect(parseOrganizationMappings('{"domain":"example.org"}')).toEqual(ORGANIZATION_MANIFEST);
    expect(parseOrganizationMappings('not json')).toEqual(ORGANIZATION_MANIFEST);
    const parsed = parseOrganizationMappings(
      JSON.stringify([{ domain: 'partner.example', name: 'Example Partner', monogram: 'EP', token: 'secret' }])
    );
    expect(parsed).toEqual(ORGANIZATION_MANIFEST);
    expect(
      organizationForEmail('person@partner.example', [{ domain: undefined, name: 'Malformed', monogram: 'M' }] as never)
    ).toMatchObject({ id: 'domain:partner.example', domain: 'partner.example', name: 'partner.example' });
  });

  it('derives represented filter options and rejects unrepresented selections', () => {
    const represented = organizationsForEmails(
      ['one@studio.example.org', 'two@example.org', 'three@outside.test'],
      mappings
    );
    expect(represented.map(({ id, count }) => ({ id, count }))).toEqual([
      { id: 'domain:example.org', count: 1 },
      { id: 'domain:studio.example.org', count: 1 },
      { id: 'domain:outside.test', count: 1 },
    ]);
    expect(organizationSuffixesForSelection(['domain:studio.example.org'], represented)).toEqual([
      'studio.example.org',
    ]);
    expect(organizationSuffixesForSelection(['not-in-roster'], represented)).toEqual(['__no_matching_organization__']);
  });

  it('always maps product-domain roster users and keeps zero-count facets available', () => {
    const roster = [
      'one@example.com',
      'two@engineering.databricks.com',
      'three@example.com',
      'four@labs.databricks.com',
    ];
    expect(organizationsForEmails(roster)).toEqual([expect.objectContaining({ id: 'databricks', count: 4 })]);
    expect(organizationOptionsForEmails(roster, [])).toEqual([expect.objectContaining({ id: 'databricks', count: 0 })]);
  });

  it('decodes counted filter options without weakening mapping validation', () => {
    const option = { ...organizationsForEmails(['one@example.com'])[0], count: 4 };
    expect(sanitizeOrganizationFilterOptions([option])).toEqual([
      expect.objectContaining({ id: 'databricks', count: 4 }),
    ]);
    expect(sanitizeOrganizationFilterOptions([{ ...option, count: '4' }])).toEqual([]);
    expect(sanitizeOrganizationFilterOptions([{ ...option, secret: 'not accepted' }])).toEqual([]);
    expect(sanitizeOrganizationFilterOptions([option, { ...option, id: 'unsafe', secret: 'not accepted' }])).toEqual([
      expect.objectContaining({ id: 'databricks', count: 4 }),
    ]);
  });

  it('projects only validated filter-option mapping fields for identity resolution', () => {
    const option = { ...multiDomainOrganization, count: 2 };
    expect(
      organizationMappingsFromFilterOptions([
        option,
        { ...option, id: 'unsafe', name: 'Untrusted label', secret: 'not accepted' },
      ])
    ).toEqual([multiDomainOrganization]);
    expect(organizationForEmail('reader@partner.example', organizationMappingsFromFilterOptions([option]))).toEqual(
      multiDomainOrganization
    );
  });

  describe('admin-edited profiles', () => {
    it('renames a built-in organization by domain without changing its id, logo or other domains', () => {
      const mappings = parseOrganizationMappings(undefined, [
        { domain: 'databricks.com', name: 'Databricks Inc', monogram: 'DI' },
      ]);
      const entry = mappings.find((candidate) => candidate.id === 'databricks');
      expect(entry).toMatchObject({
        name: 'Databricks Inc',
        monogram: 'DI',
        ariaLabel: 'Organization: Databricks Inc',
        logoKey: 'databricks',
        domain: 'databricks.com',
      });
      expect(organizationForEmail('dev@example.com', mappings).name).toBe('Databricks Inc');
    });

    it("gives a customer's own organization its name and uploaded logo from the stored profile", () => {
      const mappings = parseOrganizationMappings(undefined, [
        { domain: 'acme.example', name: 'Acme Interactive', monogram: 'AI', logoVersion: 1700000000000 },
      ]);
      expect(organizationForEmail('producer@acme.example', mappings)).toMatchObject({
        id: 'domain:acme.example',
        name: 'Acme Interactive',
        monogram: 'AI',
        logoUrl: '/api/organizations/logo/acme.example?v=1700000000000',
      });
    });

    it('keeps a configuration that names a retired logo, showing its monogram', () => {
      const mappings = parseOrganizationMappings(
        JSON.stringify([
          {
            id: 'acme',
            domain: 'acme.example',
            domainSuffixes: ['acme.example'],
            name: 'Acme',
            monogram: 'AC',
            logoKey: 'acme',
            ariaLabel: 'Organization: Acme',
            fallback: 'monogram',
          },
        ])
      );
      expect(organizationForEmail('a@acme.example', mappings)).toMatchObject({ id: 'acme', logoKey: 'monogram' });
    });

    it('survives the client re-merge, where the built-in entry must not shadow the edit', () => {
      const server = parseOrganizationMappings(undefined, [
        { domain: 'databricks.com', name: 'Databricks Inc', monogram: 'DB' },
      ]);
      expect(organizationForEmail('someone@example.com', server).name).toBe('Databricks Inc');
      expect(organizationForEmail('someone@example.com', []).name).toBe('Databricks');
    });

    it('adds a monogram organization for a domain nothing registers, and resolves subdomains', () => {
      const mappings = parseOrganizationMappings(undefined, [
        { domain: 'studio2games.example', name: 'Studio Two', monogram: 'S2' },
      ]);
      expect(organizationForEmail('a@north.studio2games.example', mappings)).toMatchObject({
        id: 'domain:studio2games.example',
        name: 'Studio Two',
        logoKey: 'monogram',
      });
    });

    it('ignores a malformed profile instead of corrupting the list', () => {
      const base = parseOrganizationMappings(undefined);
      expect(
        applyOrganizationProfiles(base, [
          { domain: 'bad domain', name: 'X', monogram: 'X' },
          { domain: 'ok.example', name: '', monogram: 'X' },
          { domain: 'ok.example', name: 'Fine', monogram: 'TOOLONG' },
        ])
      ).toEqual(base);
    });

    it('lets a deployment overlay replace a built-in label by id', () => {
      const [databricks] = ORGANIZATION_MANIFEST;
      const overlay = JSON.stringify([
        { ...databricks, name: 'Databricks EMEA', ariaLabel: 'Organization: Databricks EMEA' },
      ]);
      expect(organizationForEmail('a@example.com', parseOrganizationMappings(overlay)).name).toBe('Databricks EMEA');
    });
  });
});
