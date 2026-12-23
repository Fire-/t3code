# Tangled CLI fixtures

These are written by hand, not captured from a live run. Their shapes come from the source of the Tangled CLI and its lexicons, at commit `56e0484bb29f7179a0ff4e004da13b669c971278` of `https://tangled.org/tangled.org/core`, and of `tangled-sdk` 0.0.4, which serializes the CLI's lists, views, pipelines and log frames.

The records themselves (a ticket's `value`, a comment and a collaborator) follow the lexicons alone, because the SDK takes their types from the `tangled-lexicons` crate. Compare those with a real CLI's `--template json` output before relying on a field that no decoder reads yet.
