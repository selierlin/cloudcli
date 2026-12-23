// sessionTitleRoutes: mounted by server/index.ts for the manual "regenerate
// title" action in the session options menu.
export { default as sessionTitleRoutes } from './session-title.routes.js';

// draftTitleFromExchange: used by the Shares module to draft a title for a
// shared excerpt without touching any session's name.
export { draftTitleFromExchange, initializeSessionTitleGeneration } from './session-title.service.js';
