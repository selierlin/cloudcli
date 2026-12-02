// sessionTitleRoutes: mounted by server/index.ts for the manual "regenerate
// title" action in the session options menu.
export { default as sessionTitleRoutes } from './session-title.routes.js';

// initializeSessionTitleGeneration: called once by server/index.ts after the
// database is ready to wire run-settled automatic titles and the boot backfill.
export { initializeSessionTitleGeneration } from './session-title.service.js';
