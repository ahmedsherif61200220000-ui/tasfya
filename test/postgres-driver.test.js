// The whole API suite once more, through postgres.js: the driver used on Supabase.
import { openBridge } from './pg-bridge.js';
globalThis.TEST_DRIVER = openBridge;
await import('./api.test.js');
await import('./backup.test.js');
