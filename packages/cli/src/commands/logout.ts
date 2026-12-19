import { saveConfig } from '../config';
import { revokeCachedSession } from '../session';
import type { CommandDeps } from './context';

/** Stop the daemon, revoke any cached PDS session best-effort, then forget the app password and cached master key. The vault binding stays. */
export async function logoutCommand(
  deps: CommandDeps,
  stop: () => Promise<{ wasRunning: boolean }>
): Promise<{ ok: true; stoppedDaemon: boolean }> {
  const { wasRunning } = await stop();
  await revokeCachedSession();
  const cfg = await deps.loadConfig();
  await saveConfig({ ...cfg, appPassword: '', masterKeyB64: '' });
  return { ok: true, stoppedDaemon: wasRunning };
}
