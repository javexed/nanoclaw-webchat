/**
 * OneCLI's record of which vault secrets are this install's model credentials
 * (data/onecli/provider-credentials.json, written by the gateway's setup). On a
 * gateway with grants, every agent is given the recorded ones for its provider
 * at spawn, so a workspace default connected here has to be in it: otherwise an
 * agent created later starts with no model credential.
 */
import { DATA_DIR } from '../../config.js';
import { log } from '../../log.js';

interface ProviderRecord {
  providers: Record<string, string[]>;
}
export type RecordUpdater = (dataDir: string, change: (r: ProviderRecord) => void) => Promise<unknown>;
interface RecordModule {
  readProviderCredentials?: (dataDir: string) => ProviderRecord;
  updateProviderCredentials?: RecordUpdater;
}

/**
 * The OneCLI payload's record module, when that gateway is installed. Held in a
 * `string`-typed variable so TypeScript does not resolve a module that is
 * legitimately absent from trees without OneCLI.
 */
async function recordModule(): Promise<RecordModule> {
  const specifier: string = '../../gateway-providers/onecli-provider-credentials.js';
  try {
    return (await import(specifier)) as RecordModule;
  } catch {
    return {};
  }
}

/** The payload's locked record writer, or null without that gateway. */
export async function loadRecordUpdater(): Promise<RecordUpdater | null> {
  return (await recordModule()).updateProviderCredentials ?? null;
}

/** Record the workspace default for a provider. Writes only when it is missing; never throws. */
export async function recordWorkspaceDefault(
  provider: string,
  secretId: string,
  dataDir = DATA_DIR,
  load: () => Promise<RecordModule> = recordModule,
): Promise<void> {
  try {
    const { readProviderCredentials: read, updateProviderCredentials: update } = await load();
    if (!read || !update || read(dataDir).providers[provider]?.includes(secretId)) return;
    await update(dataDir, (r) => {
      r.providers[provider] = [...new Set([...(r.providers[provider] ?? []), secretId])];
    });
  } catch (err) {
    log.warn('Workspace default not recorded for new agents; the next spawn retries', { provider, err: String(err) });
  }
}
