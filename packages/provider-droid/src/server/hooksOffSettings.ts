/**
 * Contents of the per-spawn `--settings` file that turns the user's hooks off for one
 * Droid process. It is written to a temp file, never to the project or `~/.factory`.
 */
export const DROID_HOOKS_OFF_SETTINGS = '{"hooks":{"hooksDisabled":true}}';

/**
 * The one-shot `droid exec` settings: hooks off, plus no session sync or telemetry, which keep the
 * process alive about a second after it prints the answer. Not `--no-cloud-sync`/`--no-telemetry`:
 * those flags refuse to start when the organization requires sync or telemetry.
 */
export const DROID_ONE_SHOT_SETTINGS =
  '{"hooks":{"hooksDisabled":true},"cloudSessionSync":false,"telemetry":{"enabled":false}}';
