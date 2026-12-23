"""What a file is to a change, and the ones that never count: lock files, pictures, fonts."""

import re

NOISE = re.compile(
    r"(^|/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|uv\.lock|poetry\.lock|bun\.lockb?)$|\.(png|jpe?g|gif|svg|ico|icns|webp|mp4|woff2?|ttf|snap)$"
)
TEST = re.compile(
    r"(^|/)(tests?|__tests__|spec|e2e|testdata|fixtures?|__snapshots__|testutil)(/|$)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|/)test_[^/]*\.py$|_test\.py$"
)


def cls(f):
    if TEST.search(f):
        return "test"
    if re.search(r"\.(md|mdx|rst|txt|adoc)$", f):
        return "doc"
    if re.search(r"\.(json|ya?ml|toml|po|pot|strings|xcstrings|properties|tsv|csv|ini|cfg|resx|arb)$", f):
        return "data"
    return "code"
