# Tangled CLI fixtures

These are written by hand, not captured from a live run. Their shapes come from the Tangled CLI's source, its tests and the lexicons at commit `56e0484bb29f7179a0ff4e004da13b669c971278` of `https://tangled.org/tangled.org/core`.

The CLI serializes its lists, views, pipelines and log frames through the `tangled-sdk` crate, which that repository does not contain. Compare those files with a real CLI's `--template json` output before relying on a field that no decoder reads yet.
