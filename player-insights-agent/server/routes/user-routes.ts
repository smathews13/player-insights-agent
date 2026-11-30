/**
 * The roster, read by administrators and edited by this deployment's super administrator.
 *
 * One endpoint family, `/api/users`: the admin guard protects every method and
 * the super-admin guard protects non-GET mutations. Nothing in this file checks
 * a role; duplicating either decision in handlers would create another place for
 * the answer to drift.
 *
 * EVERY CHANGE TAKES EFFECT WITHOUT A REDEPLOY, which is the entire point of the
 * file. The role is a row in Lakebase, read on the next request by resolveRole, so
 * a person appointed here holds the role before the reply reaches the browser.
 *
 * A PROMOTION IS ONE ACTION: A ROW IN LAKEBASE. It used to be two, because a
 * promotion also granted Unity Catalog read on the telemetry schema and the
 * `system.billing` tables. That is gone. Granting on `system` needs an account
 * admin who is also a metastore admin, so the ordinary outcome was a
 * PERMISSION_DENIED beside the name of the person just promoted, for read access
 * the rank never required. Somebody who needs to read billing gets that from a
 * metastore admin, not from this screen.
 *
 * A DEMOTION STILL HANDS BACK what earlier versions of this app granted, best
 * effort, under the acting super admin's own forwarded token. That is recorded in
 * the audit trail rather than on screen, and it never refuses the role change.
 *
 * WHAT THE RANK GRANTS is no data at all. A question runs under the asker's own
 * grants at every rank, and a super admin reading somebody else's conversation in
 * Monitoring sees what their own grants allow -- appointing themselves does not
 * change that by one column.
 */
import { z } from 'zod';
import { withdrawAccess } from '../lib/admin-access';
import { eraseUserData } from '../lib/conversation-erasure';
import { memoryRuntime } from '../lib/memory-runtime';
import {
  normalizeAdminEmail,
  recordAdminAction,
  seedRoles,
  pinnedSuperAdminEmails,
  seedSuperAdminEmails,
  invalidAdminEmail,
  type AdminStore,
} from '../lib/admin-roles';
import {
  deleteRosterRow,
  effectiveRole,
  readRoster,
  readRosterForRequest,
  REFUSAL_DETAIL,
  removalRefusal,
  roleChangeRefusal,
  roleChangeSentence,
  rosterPayload,
  writeRole,
  type StoredRole,
} from '../lib/user-roster';
import {
  opensAdminSurfaces,
  ROLE_WORD,
  type Role,
  type RosterPayload,
  type RosterRefusal,
} from '../../shared/user-roster-contract';
import { runnerFor } from './admin-routes';
import { userEmail, type InsightsAppKit } from './insights-routes';
import type { Request, Response } from 'express';
import { currentOrganizationMappings } from '../lib/organization-profiles';
import { deploymentOwnerEmail } from '../lib/app-deployment-lifetime';
import {
  alignRosterWithAppAccess,
  mergeAppAccessSnapshots,
  readAppAccess,
  readAppAccessAsApp,
  type AppAccessOptions,
} from '../lib/app-access-roster';
import { forwardedUserToken } from './access-verification';
import { normalizeWorkspaceHost } from '../../shared/databricks-links';
import { accountConsoleUrlForWorkspace } from '../../shared/databricks-links';
import { deleteGroupRoleMapping, readGroupRoleMappings, writeGroupRoleMapping } from '../lib/group-role-mappings';
import {
  listWorkspaceGroups,
  readWorkspaceGroup,
  readWorkspaceGroupMembers,
  type WorkspaceGroupRead,
} from '../lib/workspace-group-members';
import type { GroupMembersResponse } from '../../shared/user-roster-contract';
import { workspaceControlPlaneReader } from '../lib/control-plane-identity';
import { deploymentGroups, isDeploymentManagedGroup } from '../lib/workspace-group-roles';

const RoleBody = z.object({ role: z.string().trim().max(32) });
const AddBody = RoleBody.extend({ email: z.string().trim().max(320) });
const GroupMappingBody = z.object({
  groupName: z.string().trim().min(1).max(255),
  role: z.enum(['admin', 'consumer']),
});

const CONFIGURED_ADMIN_GROUP_REFUSAL = {
  error: 'group_role_deployment_managed',
  detail:
    'This deployment sets that group\u2019s Player Insights Agent role. Change PLAYER_INSIGHTS_SUPER_ADMIN_GROUP, PLAYER_INSIGHTS_ADMIN_GROUP or PLAYER_INSIGHTS_CONSUMER_GROUPS to change it.',
};

function appAccessOptions(req: Request): AppAccessOptions | null {
  const host = normalizeWorkspaceHost(process.env.DATABRICKS_HOST);
  const appName = (process.env.DATABRICKS_APP_NAME ?? '').trim();
  const userToken = forwardedUserToken(req) ?? '';
  return host && appName && userToken ? { host, appName, userToken } : null;
}

export interface AppAccessService {
  read(req: Request): ReturnType<typeof readAppAccess>;
}

const liveAppAccess: AppAccessService = {
  async read(req) {
    const appName = (process.env.DATABRICKS_APP_NAME ?? '').trim();
    const options = appAccessOptions(req);
    const unavailable = {
      available: false as const,
      principals: [],
      message: 'Databricks App permissions are unavailable because this session has no forwarded user token.',
    };
    const [appSnapshot, userSnapshot] = await Promise.all([
      readAppAccessAsApp(appName, workspaceControlPlaneReader),
      options ? readAppAccess(options) : unavailable,
    ]);
    return mergeAppAccessSnapshots(appSnapshot, userSnapshot);
  },
};

/**
 * The roster as read, and whether the stored half answered.
 *
 * Two fields rather than an empty roster on failure, because "nobody has been added"
 * and "the roster could not be read" put the same rows on screen and have different
 * remedies. Conflating them sends somebody looking for a person who was never
 * removed.
 */
async function read(
  store: AdminStore,
  req?: Request
): Promise<{ rows: StoredRole[]; readable: boolean; roleColumnPresent: boolean }> {
  try {
    const { rows, roleColumnPresent } = await (req ? readRosterForRequest(store, req) : readRoster(store));
    return { rows, readable: true, roleColumnPresent };
  } catch (error) {
    console.warn('[admin] The stored roster could not be read for the roster editor:', (error as Error).message);
    // Reported as present so the screen does not blame a missing column for an
    // outage. The refusal that matters is the store one, and it is above this.
    return { rows: [], readable: false, roleColumnPresent: true };
  }
}

/** The status one refusal deserves. */
function statusFor(refusal: RosterRefusal): number {
  if (refusal === 'not-found') return 404;
  if (refusal === 'unknown-role') return 400;
  // seed-floor, last-super-admin, already-holds and no-role-column are all
  // well-formed requests asking for something that cannot be done. 409, the same
  // distinction the admin list draws.
  return 409;
}

function refuse(res: Response, refusal: RosterRefusal) {
  res.status(statusFor(refusal)).json({
    error: `roster_refused_${refusal.replace(/-/g, '_')}`,
    detail: REFUSAL_DETAIL[refusal],
  });
}

/**
 * Hand back the access an earlier version of this app granted, when a rank falls
 * below the administrator line.
 *
 * NOTHING IS EVER GRANTED HERE. A rise in rank writes a row and stops; see this
 * file's header. What is left is the debt: a deployment that ran the earlier
 * version recorded privileges this app added, and somebody who is no longer an
 * administrator should not keep a privilege they only held because this app handed
 * it to them.
 *
 * Only what the provenance table can show this app granted is revoked, which is the
 * whole of why a demotion does not take away access somebody holds for a reason we
 * know nothing about. Never allowed to fail the role change it follows: the role is
 * what the caller asked for, and this is the tidying up.
 */
async function withdrawOnDemotion(input: {
  req: Request;
  store: AdminStore;
  email: string;
  actor: string;
  from: Role;
  to: Role;
}): Promise<void> {
  if (!opensAdminSurfaces(input.from) || opensAdminSurfaces(input.to)) return;
  const { run, unavailable } = runnerFor(input.req);
  const withdrawal = await withdrawAccess({ run, store: input.store, email: input.email, unavailable });
  if (withdrawal.revoked === 0 && withdrawal.refused.length === 0) return;
  await recordAdminAction(input.store, {
    actor: input.actor,
    action: 'access-revoked',
    subject: input.email,
    detail:
      `${input.actor} took ${input.email} out of the administrator ranks, and the access an earlier version ` +
      `of this app had granted them: ${withdrawal.summary} ${withdrawal.note}`.trim(),
  });
}

function isWorkspaceBuiltInAdminsGroup(name: string): boolean {
  return name.trim().toLocaleLowerCase() === 'admins';
}

export function setupUserRoutes(
  appkit: InsightsAppKit,
  deps: {
    readDeploymentOwner?: () => Promise<string>;
    appAccess?: AppAccessService;
    readGroupMembers?: (groupName: string) => Promise<GroupMembersResponse>;
    readWorkspaceGroup?: (groupName: string) => Promise<WorkspaceGroupRead>;
  } = {}
) {
  const readDeploymentOwner = deps.readDeploymentOwner ?? (() => deploymentOwnerEmail(appkit.lakebase));
  const appAccessService = deps.appAccess ?? liveAppAccess;
  const readGroupMembers = deps.readGroupMembers ?? readWorkspaceGroupMembers;
  const confirmWorkspaceGroup = deps.readWorkspaceGroup ?? readWorkspaceGroup;

  async function attachGroupMappings(payload: RosterPayload): Promise<RosterPayload> {
    const mappings = await readGroupRoleMappings(appkit.lakebase).catch((error) => {
      console.warn('[admin] Stored group mappings could not be read:', (error as Error).message);
      return [];
    });
    const storedByName = new Map(mappings.map((mapping) => [mapping.groupName.toLocaleLowerCase(), mapping]));
    // The workspace's built-in `admins` group is on every App ACL as an inherited
    // Can Manage. It is the platform's, not this deployment's, so it gets no row.
    const appGroupNames = (payload.appAccessPrincipals ?? [])
      .filter((principal) => principal.kind === 'group' && !isWorkspaceBuiltInAdminsGroup(principal.name))
      .map((principal) => principal.name);
    // The deployment's access groups give their members a role whether or not
    // they are on the App ACL (members may reach the App through another group),
    // so each always gets a row; otherwise nothing in Identity would explain them.
    const aclNames = new Set(appGroupNames.map((name) => name.toLocaleLowerCase()));
    const managed = deploymentGroups();
    const managedGroupNames = managed
      .map((group) => group.groupName)
      .filter((name) => !aclNames.has(name.toLocaleLowerCase()));
    // A stored mapping keeps granting its role to members who reach the App
    // through another group after its own group leaves the ACL, so it keeps a
    // row that can be reset.
    const listed = new Set([...aclNames, ...managedGroupNames.map((name) => name.toLocaleLowerCase())]);
    const groupNames = [
      ...appGroupNames,
      ...managedGroupNames,
      ...mappings.map((mapping) => mapping.groupName).filter((name) => !listed.has(name.toLocaleLowerCase())),
    ];
    const confirmations = await Promise.all(groupNames.map((name) => confirmWorkspaceGroup(name)));
    const identityManagementUrl = accountConsoleUrlForWorkspace(process.env.DATABRICKS_HOST);
    // The deployment's groups belong to the customer that pinned the super admin.
    const organizationEmail = seedSuperAdminEmails()[0] ?? '';
    payload.groupRoleMappings = groupNames.map((groupName, index) => {
      const scimConfirmed = confirmations[index].readable && confirmations[index].exists;
      const mapping = storedByName.get(groupName.toLocaleLowerCase());
      // A stored row for the deployment admin group is inert while it is
      // configured, but stays visible so it can be cleared before the
      // configuration changes and it would apply again.
      const deployed = managed.find((group) => group.groupName.toLocaleLowerCase() === groupName.toLocaleLowerCase());
      const deploymentManaged = Boolean(deployed);
      return {
        groupName,
        role: deployed ? deployed.role : (mapping?.role ?? 'consumer'),
        setBy: mapping?.setBy ?? '',
        setAt: mapping?.setAt ?? '',
        scimConfirmed,
        identityManagementUrl: scimConfirmed ? identityManagementUrl : '',
        ...(deploymentManaged
          ? {
              deploymentManaged: true,
              onAppAccess: aclNames.has(groupName.toLocaleLowerCase()),
              ...(organizationEmail ? { organizationEmail } : {}),
            }
          : {}),
      };
    });
    return payload;
  }

  appkit.server.extend((app) => {
    app.get('/api/users/groups', async (_req, res) => {
      res.json(await listWorkspaceGroups());
    });

    app.get('/api/users/groups/:groupName/members', async (req, res) => {
      const requested = req.params.groupName.trim();
      const appAccess = await appAccessService.read(req);
      // The deployment's own access groups can always be expanded, on the App
      // ACL or not: they are how their members get a role.
      const allowed =
        deploymentGroups()
          .map((group) => group.groupName)
          .find((group) => group.toLocaleLowerCase() === requested.toLocaleLowerCase()) ??
        appAccess.principals
          .filter((principal) => principal.kind === 'group' && principal.effectivePermission !== null)
          .map((principal) => principal.name)
          .find((group) => group.toLocaleLowerCase() === requested.toLocaleLowerCase());
      if (!allowed) {
        res.status(404).json({
          groupName: requested,
          members: [],
          readable: false,
          detail: 'Only a group with Databricks App access can be expanded.',
        } satisfies GroupMembersResponse);
        return;
      }
      res.json(await readGroupMembers(allowed));
    });

    app.delete('/api/users/groups/:groupName', async (req, res) => {
      const groupName = req.params.groupName.trim();
      // Allowed for the deployment admin group too: it clears only the stored
      // row, and the deployment's Admin floor is unaffected.
      const deploymentManaged = isDeploymentManagedGroup(groupName);
      const actor = userEmail(req);
      try {
        await deleteGroupRoleMapping(appkit.lakebase, groupName);
        await recordAdminAction(appkit.lakebase, {
          actor,
          action: 'group-role-mapped',
          subject: groupName,
          detail: deploymentManaged
            ? `${actor} cleared the stored role for Databricks App group ${groupName}; the deployment keeps its role.`
            : `${actor} reset Databricks App group ${groupName} to Player Insights Agent consumer.`,
        });
        await replyWithRoster(req, res, appkit.lakebase, actor);
      } catch (error) {
        console.error('[admin] The workspace group mapping could not be reset:', (error as Error).message);
        res.status(503).json({
          error: 'group_mapping_store_unavailable',
          detail: 'Lakebase could not reset the group role. Databricks App access was unchanged.',
        });
      }
    });

    app.post('/api/users/groups', async (req, res) => {
      const parsed = GroupMappingBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'invalid_group_mapping_body',
          detail: 'Select one existing workspace group and a Player Insights Agent role.',
        });
        return;
      }
      if (isDeploymentManagedGroup(parsed.data.groupName)) {
        res.status(409).json(CONFIGURED_ADMIN_GROUP_REFUSAL);
        return;
      }
      const appAccess = await appAccessService.read(req);
      const appGroup = appAccess.principals.find(
        (principal) =>
          principal.kind === 'group' &&
          principal.effectivePermission !== null &&
          principal.name.toLocaleLowerCase() === parsed.data.groupName.toLocaleLowerCase()
      );
      if (!appGroup) {
        res.status(404).json({
          error: 'app_group_not_found',
          detail: 'Add that group to the Databricks App permissions first, then reload Identity.',
        });
        return;
      }
      const confirmation = await confirmWorkspaceGroup(appGroup.name);
      if (!confirmation.readable) {
        res.status(503).json({
          error: 'group_confirmation_unavailable',
          detail: 'The workspace could not confirm that group. No mapping was saved.',
        });
        return;
      }
      if (!confirmation.exists) {
        res.status(404).json({
          error: 'workspace_group_not_found',
          detail: 'That workspace group does not exist. Create it in Databricks first, then retry.',
        });
        return;
      }
      const actor = userEmail(req);
      try {
        await writeGroupRoleMapping(appkit.lakebase, {
          groupName: confirmation.groupName,
          role: parsed.data.role,
          actor,
        });
        await recordAdminAction(appkit.lakebase, {
          actor,
          action: 'group-role-mapped',
          subject: confirmation.groupName,
          detail: `${actor} mapped existing workspace group ${confirmation.groupName} to Player Insights Agent ${ROLE_WORD[
            parsed.data.role
          ].toLowerCase()}.`,
        });
        await replyWithRoster(req, res, appkit.lakebase, actor);
      } catch (error) {
        console.error('[admin] The workspace group mapping could not be saved:', (error as Error).message);
        res.status(503).json({
          error: 'group_mapping_store_unavailable',
          detail: 'Lakebase could not save the group mapping. No workspace group or App permission was changed.',
        });
      }
    });

    /**
     * The whole roster: everybody either half of the list knows, with the role each
     * holds and what may be done to the row.
     *
     * Answers 200 with `storedRosterReadable: false` when Lakebase is out, because
     * the seed rows are still true and still this deployment's administration, and a
     * 503 would hide them behind the outage they survive.
     *
     * A PURE READ. It runs no `GRANT` and no `SHOW GRANTS`, so the roster appears
     * without waiting on a warehouse that may be cold.
     */
    app.get('/api/users', async (req, res) => {
      const [{ rows, readable, roleColumnPresent }, deploymentOwner] = await Promise.all([
        read(appkit.lakebase, req),
        readDeploymentOwner().catch(() => ''),
      ]);
      const payload: RosterPayload = rosterPayload({
        seed: seedRoles(),
        stored: rows,
        storedRosterReadable: readable,
        roleColumnPresent,
        reader: userEmail(req),
        deploymentOwner,
      });
      payload.organizations = currentOrganizationMappings();
      const appAccess = await appAccessService.read(req);
      res.json(await attachGroupMappings(alignRosterWithAppAccess(payload, appAccess, pinnedSuperAdminEmails())));
    });

    /**
     * Put one address on the roster at one role.
     *
     * The same route shape as a change, and deliberately so: "add somebody as an
     * admin" and "make this consumer an admin" are one write and one audit row, and
     * two routes for them would be two places for the last-super-admin refusal to
     * be checked. The POST exists because the browser has no row to address yet.
     */
    app.post('/api/users', async (req, res) => {
      const parsed = AddBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_roster_body', detail: 'Send one email address and one role.' });
        return;
      }
      const invalid = invalidAdminEmail(parsed.data.email);
      if (invalid) {
        res.status(400).json({ error: 'invalid_roster_email', detail: invalid });
        return;
      }
      await setRole(req, res, normalizeAdminEmail(parsed.data.email), parsed.data.role);
    });

    /**
     * Change one person's role.
     *
     * PATCH rather than PUT because the address is the row and only the role moves.
     */
    app.patch('/api/users/:email', async (req, res) => {
      const parsed = RoleBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_roster_body', detail: 'Send one role.' });
        return;
      }
      await setRole(req, res, normalizeAdminEmail(req.params.email), parsed.data.role);
    });

    /**
     * Take one person off the roster entirely.
     *
     * They become a consumer, because a consumer is what anybody the roster does not
     * name already is. Access an earlier version of this app granted them is handed
     * back BEFORE the row goes, because the record of what was granted is keyed by
     * the address and the withdrawal path has to read it.
     */
    /**
     * Erase one person's stored use of this app, on an erasure request.
     *
     * Their conversations with every message, run, attachment and feedback row,
     * their settings override and their activity minutes. Their roster row and
     * persona assignment are administration and stay; the persona history is
     * the append-only audit record and stays. Super admin only, by the route
     * guard, and the body must repeat the address so a mistyped URL erases
     * nobody.
     */
    app.post('/api/users/:email/erase-data', async (req, res) => {
      const email = normalizeAdminEmail(req.params.email);
      const invalid = invalidAdminEmail(email);
      if (invalid) {
        res.status(400).json({ error: 'invalid_roster_email', detail: invalid });
        return;
      }
      const confirm = (req.body as { confirmEmail?: unknown } | undefined)?.confirmEmail;
      if (typeof confirm !== 'string' || normalizeAdminEmail(confirm) !== email) {
        res.status(400).json({
          error: 'erasure_not_confirmed',
          detail: 'Nothing was erased. Send the same address as confirmEmail to confirm.',
        });
        return;
      }
      const actor = userEmail(req);
      try {
        const memory = await memoryRuntime(appkit, {}, { storeWhenOff: true }).catch(() => null);
        const erased = await eraseUserData(appkit.lakebase, email, memory?.client ?? null);
        await recordAdminAction(appkit.lakebase, {
          actor,
          action: 'user-data-erased',
          subject: email,
          detail:
            `${actor} erased ${email}'s stored data: ${erased.conversations} conversation(s), ` +
            `${erased.messages} messages, ${erased.runs + erased.strayRuns} runs, ` +
            `${erased.attachments} attachments, ${erased.feedback + erased.strayFeedback} feedback rows, ` +
            `${erased.memories} saved memories` +
            (erased.memoriesPending > 0 ? ` (${erased.memoriesPending} still being removed).` : '.'),
        });
        if (erased.memoriesPending > 0) {
          res.status(503).json({
            error: 'erasure_incomplete',
            detail:
              `Everything else was erased, but ${erased.memoriesPending} saved memories are still being removed. ` +
              'They are no longer used in answers. Run the erasure again to finish.',
          });
          return;
        }
        res.json({ email, erased });
      } catch (error) {
        console.error(`[admin] Erasure for ${email} did not complete:`, (error as Error).message);
        res.status(503).json({
          error: 'erasure_incomplete',
          detail:
            'The erasure did not complete. Some rows may already be gone; run it again to finish. ' +
            'Every step is safe to repeat.',
        });
      }
    });

    app.delete('/api/users/:email', async (req, res) => {
      const email = normalizeAdminEmail(req.params.email);
      const actor = userEmail(req);
      const configuredSeed = seedRoles();
      let rows: StoredRole[];
      try {
        ({ rows } = await readRosterForRequest(appkit.lakebase, req));
      } catch (error) {
        console.error('[admin] The roster could not be read, so no removal was attempted:', (error as Error).message);
        res.status(503).json({
          error: 'roster_store_unavailable',
          detail:
            'Nobody was removed. The roster could not be read, and removing somebody without knowing who ' +
            'else is on it could leave this deployment with no super admin.',
        });
        return;
      }
      const appAccess = await appAccessService.read(req);
      if (!appAccess.available) {
        res.status(503).json({ error: 'app_access_unavailable', detail: appAccess.message });
        return;
      }
      const admitted = new Set(
        appAccess.principals
          .filter((principal) => principal.kind === 'user' && principal.effectivePermission !== null)
          .map((principal) => principal.name)
      );
      // Identity lists a stored administrator who reaches the app only through a
      // group, and their role applies whenever they sign in, so it must be removable.
      rows = rows.filter((row) => admitted.has(row.email) || (row.email === email && row.role !== 'consumer'));
      const seed = {
        superAdmins: configuredSeed.superAdmins.filter((candidate) => admitted.has(candidate)),
        admins: configuredSeed.admins.filter((candidate) => admitted.has(candidate)),
      };
      const refusal = removalRefusal({ email, seed, stored: rows });
      if (refusal) {
        refuse(res, refusal);
        return;
      }
      const from = effectiveRole({ seed, stored: rows, email });
      try {
        await withdrawOnDemotion({ req, store: appkit.lakebase, email, actor, from, to: 'consumer' });
        await deleteRosterRow(appkit.lakebase, email);
        // After the write, so a row here means the change happened. Awaited, and its
        // own failure never fails the request: see recordAdminAction.
        await recordAdminAction(appkit.lakebase, {
          actor,
          action: 'user-removed',
          subject: email,
          detail: `${actor} removed ${email} from this deployment's roster, held as ${ROLE_WORD[from].toLowerCase()}.`,
        });
        await replyWithRoster(req, res, appkit.lakebase, actor);
      } catch (error) {
        console.error(`[admin] ${email} could not be removed:`, (error as Error).message);
        res.status(503).json({ error: 'roster_store_unavailable', detail: 'Nobody was removed.' });
      }
    });

    /**
     * The one write path, behind both routes that change a role.
     *
     * THE REFUSALS ARE CHECKED AGAINST THE ROSTER AS READ IN THIS REQUEST rather
     * than against what the screen believed. Two super admins demoting each other at
     * once would otherwise both pass a check made in a browser and leave the
     * deployment with none.
     */
    async function setRole(req: Request, res: Response, email: string, role: string) {
      const actor = userEmail(req);
      const configuredSeed = seedRoles();
      let rows: StoredRole[];
      let roleColumnPresent: boolean;
      try {
        ({ rows, roleColumnPresent } = await readRosterForRequest(appkit.lakebase, req));
      } catch (error) {
        console.error('[admin] The roster could not be read, so no role was changed:', (error as Error).message);
        res.status(503).json({
          error: 'roster_store_unavailable',
          detail:
            'No role was changed. The roster could not be read, and changing a role without knowing who ' +
            'else holds one could leave this deployment with no super admin.',
        });
        return;
      }
      const accessBefore = await appAccessService.read(req);
      if (!accessBefore.available) {
        res.status(503).json({ error: 'app_access_unavailable', detail: accessBefore.message });
        return;
      }
      const admitted = new Set(
        accessBefore.principals
          .filter((principal) => principal.kind === 'user' && principal.effectivePermission !== null)
          .map((principal) => principal.name)
      );
      rows = rows.filter((row) => admitted.has(row.email));
      const seed = {
        superAdmins: configuredSeed.superAdmins.filter((candidate) => admitted.has(candidate)),
        admins: configuredSeed.admins.filter((candidate) => admitted.has(candidate)),
      };
      const alreadyAdmitted = admitted.has(email);
      if (!alreadyAdmitted) {
        res.status(409).json({
          error: 'app_membership_required',
          detail:
            'Grant this person access in Databricks App permissions first, then reload Identity to assign their app role.',
        });
        return;
      }
      const refusal = roleChangeRefusal({
        email,
        role,
        seed,
        stored: rows,
        roleColumnPresent,
        allowMissingConsumer: alreadyAdmitted,
      });
      if (refusal) {
        refuse(res, refusal);
        return;
      }
      // Safe: roleChangeRefusal answered 'unknown-role' for anything else.
      const to = role as Role;
      const from = effectiveRole({ seed, stored: rows, email });
      let roleStored = false;
      try {
        await writeRole(appkit.lakebase, { email, role: to, actor, roleColumnPresent });
        roleStored = true;
        await recordAdminAction(appkit.lakebase, {
          actor,
          action: 'role-changed',
          subject: email,
          detail: roleChangeSentence({ actor, email, from, to }),
        });
        await withdrawOnDemotion({ req, store: appkit.lakebase, email, actor, from, to });
        await replyWithRoster(req, res, appkit.lakebase, actor);
      } catch (error) {
        console.error(`[admin] ${email} could not be set to ${role}:`, (error as Error).message);
        if (roleStored) {
          res.status(503).json({
            error: 'roster_confirmation_unavailable',
            detail: 'Lakebase saved the request but could not confirm the roster. Reload before retrying.',
          });
          return;
        }
        res.status(503).json({
          error: 'roster_store_unavailable',
          detail:
            'The role was not changed. The app keeps the roster in Lakebase, and it is not answering: ' +
            'reporting success here would leave a role on screen that no reload would keep.',
        });
      }
    }

    /**
     * Read the roster back and answer with it.
     *
     * READ BACK RATHER THAN PATCHED IN MEMORY, so the screen shows the roster as the
     * store now holds it. A payload assembled from what the handler believed it wrote
     * is a payload that agrees with the handler rather than with the database.
     */
    async function replyWithRoster(req: Request, res: Response, store: AdminStore, reader: string) {
      // Mutation replies may not degrade to the read route's seed-only payload.
      // A 200 here means Lakebase confirmed the exact row the browser will draw.
      const [after, deploymentOwner] = await Promise.all([
        readRosterForRequest(store, req),
        readDeploymentOwner().catch(() => ''),
      ]);
      const payload: RosterPayload = rosterPayload({
        seed: seedRoles(),
        stored: after.rows,
        storedRosterReadable: true,
        roleColumnPresent: after.roleColumnPresent,
        reader,
        deploymentOwner,
      });
      payload.organizations = currentOrganizationMappings();
      const appAccess = await appAccessService.read(req);
      res.json(await attachGroupMappings(alignRosterWithAppAccess(payload, appAccess, pinnedSuperAdminEmails())));
    }
  });
}
