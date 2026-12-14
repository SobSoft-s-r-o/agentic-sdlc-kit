/** The environment variable that turns the experience commands (`review record`, `metrics`, ...) on. */
export const EXPERIENCE_ENV = 'SDLC_EXPERIENCE';

/** Whether the experience commands exist: only for the value `1`. Anything else, or nothing, leaves the CLI as it was without them. */
export const experienceOn = (env: NodeJS.ProcessEnv = process.env): boolean => env[EXPERIENCE_ENV] === '1';
