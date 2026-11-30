# Upgrading an existing installation (November 2026 security release)

A one-time upgrade for an installation that is already running. Take the new
app code with **Deploy from Git** as usual, then run one notebook in your
workspace. No bundle deploy, and nothing to install on a laptop.

## What arrives with Deploy from Git

- The Lakebase upgrade runs on its own when the app starts. It records persona
  assignments and copies over the ones already in place. It cannot be undone.
- A banner while a persona is active, and the persona's name on its answers.
- The Identity screen lists groups, people and service principals separately.
- Conversation delete, user data erasure and an optional retention window
  (off unless you set `PLAYER_INSIGHTS_CONVERSATION_RETENTION_DAYS`).
- The AI Gateway route is on by default. An Admin can turn it off in
  Settings → Experimental. The app keeps working with your current model.
- Group-based admin roles come only from each person's own directory record.
- Memory and Reference search are on by default; see below. An Admin can turn
  either off in Settings → Experimental.

## Memory and Reference search

Both set themselves up in the app's Lakebase database when the app starts, and
repair themselves every few hours. Nobody runs SQL or installs anything.

- **Memory** lets each person save how they like answers. It needs the
  workspace's Agent Memory preview. If that preview is off, Settings →
  Experimental says so; once a workspace admin turns it on under Previews, the
  app picks it up within a minute.
- **Reference search** gives each question the Unity Catalog descriptions of
  the tables it most likely needs, limited to tables the person asking can see.
  It reads only the descriptions of the tables your model declares, never data,
  and embeds them with the `databricks-gte-large-en` endpoint. If the app cannot
  read a table's description, Settings → Experimental names the table; grant the
  app's service principal `BROWSE` on that catalog.
- Optional: turning on **Lakebase Search** in the Lakebase project's settings
  switches keyword ranking to BM25. It restarts the database once and cannot be
  undone. Search works without it, and the app switches over on its own.

Both start shaping answers after your next model release (see below). Until
then, people can already save preferences, and the app sends the model nothing
new.

## Run the upgrade notebook

1. In your workspace, choose **Workspace → Import**, then **URL**, and enter:

   ```
   https://raw.githubusercontent.com/<your-username>/player-insights-agent/main/upgrade/Player_Insights_Agent_Upgrade_2026_11.py
   ```

   Or download that file and import it.

2. Attach it to serverless compute.
3. Fill in the widgets: the app name, your Player Insights Agent engineer, executive and admin
   groups, and the IDs of the app's Genie spaces (from each space's URL).
4. **Run all** with **Apply changes** set to `no`. It finds the app's SQL
   warehouse, serving endpoint and MLflow experiment itself and shows what it
   would change.
5. Set **Apply changes** to `yes` and **Run all** again. It ends with
   "Upgrade complete".

Run it as someone with `CAN_MANAGE` on the app, the SQL warehouse, the Genie
spaces, the MLflow experiment and the serving endpoint, typically a workspace
admin. Every step is safe to repeat.

## What the notebook changes

- The app's own service principal gets `CAN_MANAGE` on the app, so the Identity
  screen can read the live member list.
- Your app groups get `CAN_USE` on the app and the SQL warehouse, and `CAN_RUN`
  on the Genie spaces. Existing grants are kept.
- The MLflow experiment is limited to the app, the endpoint's owner and the
  admin group, and the workspace-wide `users` grant is removed. Traces hold
  each person's questions.
- The serving endpoint stops writing its request log; questions and answers
  stay in Lakebase. Usage tracking and rate limits are added where the
  workspace supports them on this endpoint type. If the endpoint also uses the
  older inference table setting, the notebook says so; turn that off on the
  endpoint's page, because changing it redeploys the endpoint.

It finishes with a read-only report of who can reach each object. Review any
line marked `CHECK` with your admins.

## The model, at your next model release

The agent-side protections (trace redaction, prompt-injection protection,
signing-key rotation and protected columns), and the model's use of Memory and
Reference search, arrive with your next model release
(`bundle/agent-release.sh --apply`). Before it, set these in
`.databricks/bundle/<target>/variable-overrides.json`:

- `cross_label_key_columns`: the column that links one player across labels.
  The agent refuses any query that joins on it or returns it. This repository
  uses a neutral name, so without this setting your real key column is not
  covered.
- `identity_columns` (optional): any other columns that identify a person. The
  agent may count them but never returns their values.
