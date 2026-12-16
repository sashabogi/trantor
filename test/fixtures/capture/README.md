# Crebral Capture fixtures

`1eee291.tar.gz` is `git archive --format=tar.gz 1eee291 schemas/fixtures fixtures/one-hour`
from the crebral-capture repository. It contains the unchanged upstream schema fixtures
and complete one-hour bundle, including its JPEG files. Tests extract it into their own
isolated temporary directory. The production schemas in `lib/capture/schemas/` are
byte-for-byte copies from that same commit.
