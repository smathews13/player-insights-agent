import { describe, expect, it } from 'vitest';
import {
  EXPERIMENTAL_SETTINGS_TABLE,
  forgetExperimentalSettings,
  readExperimentalSettings,
  readAiGatewayEnabled,
  readGenieMcpEnabled,
  writeExperimentalSettings,
  withoutLegacySpIdentities,
} from './experimental-settings-store';

class MemoryExperimentalDb {
  row: { settings: unknown; revision: number } | null = null;
  failReads = false;
  readonly lakebase = {
    query: (sql: string, values: unknown[] = []) => {
      if (/^SELECT settings, revision/m.test(sql.trim()))
        if (this.failReads) return Promise.reject(new Error('temporary outage'));
      if (/^SELECT settings, revision/m.test(sql.trim()))
        return Promise.resolve({ rows: this.row ? [{ ...this.row }] : [] });
      if (/^INSERT INTO/m.test(sql.trim())) {
        if (this.row) return Promise.resolve({ rows: [] });
        this.row = { settings: JSON.parse(String(values[1])), revision: 1 };
        return Promise.resolve({ rows: [{ ...this.row }] });
      }
      if (/^UPDATE/m.test(sql.trim())) {
        if (!this.row || this.row.revision !== Number(values[3])) return Promise.resolve({ rows: [] });
        this.row = { settings: JSON.parse(String(values[1])), revision: this.row.revision + 1 };
        return Promise.resolve({ rows: [{ ...this.row }] });
      }
      return Promise.reject(new Error(`Unexpected SQL: ${sql}`));
    },
  };
}

describe('deployment-wide Experimental settings', () => {
  it('uses a stable app-global row and defaults only when it is absent', async () => {
    const db = new MemoryExperimentalDb();
    expect(EXPERIMENTAL_SETTINGS_TABLE).toMatch(/\.experimental_settings$/);
    expect((await readExperimentalSettings(db as never, { maxAgeMs: 0 })).settings).toEqual({
      aiGateway: true,
      benchmarkLab: false,
      contractObservatory: false,
      egressControls: false,
      forecasting: false,
      genieCodeMcp: false,
      memory: true,
      notebookAgentSync: false,
      search: true,
    });
    expect(db.row).toBeNull();
  });

  it('turns Memory and Search on over a stored default, and keeps an administrator turning them off', async () => {
    const db = new MemoryExperimentalDb();
    db.row = { settings: { memory: false, search: false, benchmarkLab: true }, revision: 3 };
    const read = await readExperimentalSettings(db as never, { maxAgeMs: 0 });
    expect(read.settings).toMatchObject({ memory: true, search: true, benchmarkLab: true });

    const saved = await writeExperimentalSettings(db as never, { memory: false, search: false }, 3, 'admin');
    expect(saved.settings).toMatchObject({ memory: false, search: false });
    expect(db.row?.settings).toMatchObject({ memoryChoice: 'off', searchChoice: 'off' });
    expect(db.row?.settings).not.toHaveProperty('memory');
    expect(db.row?.settings).not.toHaveProperty('search');
    expect((await readExperimentalSettings(db as never, { maxAgeMs: 0 })).settings).toMatchObject({
      memory: false,
      search: false,
    });

    await writeExperimentalSettings(db as never, { search: true }, saved.revision, 'admin');
    expect(db.row?.settings).toMatchObject({ memoryChoice: 'off', searchChoice: 'on' });
  });

  it('turns AI Gateway on for a row whose stored false was only the old default', async () => {
    const db = new MemoryExperimentalDb();
    db.row = { settings: { aiGateway: false, benchmarkLab: true }, revision: 3 };
    const read = await readExperimentalSettings(db as never, { maxAgeMs: 0 });
    expect(read.settings.aiGateway).toBe(true);
    expect(read.settings.benchmarkLab).toBe(true);
  });

  it('keeps an administrator turning AI Gateway off, as its own stored choice', async () => {
    const db = new MemoryExperimentalDb();
    await writeExperimentalSettings(db as never, { aiGateway: false }, 0, 'admin');
    expect(db.row?.settings).toMatchObject({ aiGatewayRoute: 'off' });
    expect(db.row?.settings).not.toHaveProperty('aiGateway');
    forgetExperimentalSettings();
    expect((await readExperimentalSettings(db as never, { maxAgeMs: 0 })).settings.aiGateway).toBe(false);
    await writeExperimentalSettings(db as never, { benchmarkLab: true }, 1, 'admin');
    expect((await readExperimentalSettings(db as never, { maxAgeMs: 0 })).settings.aiGateway).toBe(false);
    await writeExperimentalSettings(db as never, { aiGateway: true }, 2, 'admin');
    expect((await readExperimentalSettings(db as never, { maxAgeMs: 0 })).settings.aiGateway).toBe(true);
  });

  it('keeps AI Gateway on through a store outage on a cold process', async () => {
    const db = new MemoryExperimentalDb();
    db.failReads = true;
    forgetExperimentalSettings();
    await expect(readAiGatewayEnabled(db as never)).resolves.toBe(true);
  });

  it('keeps true after restart, redeploy, and a changed build SHA', async () => {
    const db = new MemoryExperimentalDb();
    await writeExperimentalSettings(db as never, { notebookAgentSync: true }, 0, 'admin');
    process.env.PLAYER_INSIGHTS_BUILD_SHA = 'replacement-build';
    forgetExperimentalSettings();
    expect((await readExperimentalSettings(db as never, { maxAgeMs: 0 })).settings.notebookAgentSync).toBe(true);
  });

  it('never falls back to direct after this process observed Gateway enabled', async () => {
    const db = new MemoryExperimentalDb();
    await writeExperimentalSettings(db as never, { aiGateway: true }, 0, 'admin');
    db.failReads = true;
    await expect(readAiGatewayEnabled(db as never)).resolves.toBe(true);
  });

  it('fails Genie MCP closed when the authoritative setting cannot be read', async () => {
    const db = new MemoryExperimentalDb();
    await writeExperimentalSettings(db as never, { genieCodeMcp: true }, 0, 'admin');
    db.failReads = true;
    await expect(readGenieMcpEnabled(db as never)).resolves.toBe(false);
  });

  it('round-trips true and false distinctly for every visible flag', async () => {
    const db = new MemoryExperimentalDb();
    const on = await writeExperimentalSettings(
      db as never,
      {
        aiGateway: true,
        benchmarkLab: true,
        contractObservatory: true,
        egressControls: true,
        forecasting: true,
        genieCodeMcp: true,
        memory: false,
        notebookAgentSync: true,
      },
      0,
      'admin'
    );
    const off = await writeExperimentalSettings(
      db as never,
      {
        aiGateway: false,
        benchmarkLab: false,
        contractObservatory: false,
        egressControls: false,
        forecasting: false,
        genieCodeMcp: false,
        memory: false,
        notebookAgentSync: false,
        search: false,
      },
      on.revision,
      'admin'
    );
    expect(off.settings).toEqual({
      aiGateway: false,
      benchmarkLab: false,
      contractObservatory: false,
      egressControls: false,
      forecasting: false,
      genieCodeMcp: false,
      memory: false,
      notebookAgentSync: false,
      search: false,
    });
  });

  it('drops legacy SP identity pivots without resetting other flags', async () => {
    const db = new MemoryExperimentalDb();
    db.row = {
      settings: {
        aiGateway: true,
        benchmarkLab: true,
        egressControls: false,
        forecasting: true,
        genieCodeMcp: true,
        memory: false,
        notebookAgentSync: true,
        spIdentities: true,
      },
      revision: 7,
    };
    const read = await readExperimentalSettings(db as never, { maxAgeMs: 0 });
    expect(read.settings).toEqual({
      aiGateway: true,
      benchmarkLab: true,
      contractObservatory: false,
      egressControls: false,
      forecasting: true,
      genieCodeMcp: true,
      memory: true,
      notebookAgentSync: true,
      search: true,
    });
    const saved = await writeExperimentalSettings(db as never, { forecasting: false }, 7, 'admin');
    expect(saved.settings.notebookAgentSync).toBe(true);
    expect(db.row?.settings).not.toHaveProperty('spIdentities');
    expect(withoutLegacySpIdentities({ spIdentities: false, future: 1 })).toEqual({ future: 1 });
  });
});
