import { Capacitor, registerPlugin } from '@capacitor/core';
import type { AiHostPlugin } from './definitions.js';

export type * from './definitions.js';
export { detectServerHost, HostServerClient, HostServerError } from './server-client.js';

/** The npm name of this package. */
export const packageName = '@wawjs/ai-host';

/** The host in the desktop app. Use it only when hostAvailable() is true. */
export const AiHost = registerPlugin<AiHostPlugin>('AiHost');

/** True in the desktop app (Electron), where agents and models can be installed on this computer. */
export function hostAvailable(): boolean {
	return Capacitor.isPluginAvailable('AiHost');
}
