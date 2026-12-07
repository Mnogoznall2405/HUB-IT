"""V1 variant patch: prune built-in provider plugins to the minimal structural set.

Keeps: OpencodePlugin (referenced by internal.ts guarded set), PromptCacheKeyPlugin
(functional for hub provider prompt caching). Drops 27 named-provider plugins whose
policy is unconditionally denied in the HUB shim (provider.use anything-but-hub deny).

Verifiable invariant: plugin/provider.ts still exports ProviderPlugins as a non-empty
array; no other module imports the dropped plugins (verified before patching).
"""
import re
import sys

path = sys.argv[1] if len(sys.argv) > 1 else 'C:/Project/opencode-v1/packages/core/src/plugin/provider.ts'
src = open(path, encoding='utf-8').read()

keep_imports = {
    'import { OpencodePlugin } from "./provider/opencode.js"',
    'import { PromptCacheKeyPlugin } from "./provider/prompt-cache-key.js"',
}
keep_entries = {'OpencodePlugin', 'PromptCacheKeyPlugin'}

lines = src.splitlines(keepends=True)
out = []
dropped_imports = 0
dropped_entries = 0
in_array = False
for line in lines:
    stripped = line.strip()
    if stripped.startswith('import {') and 'from "./provider/' in stripped:
        if stripped.rstrip() in keep_imports:
            out.append(line)
        else:
            dropped_imports += 1
        continue
    if stripped.startswith('export const ProviderPlugins'):
        in_array = True
        out.append(line)
        continue
    if in_array:
        if stripped.startswith(']'):
            in_array = False
            out.append(line)
            continue
        m = re.match(r'^(\w+),?$', stripped)
        if m:
            if m.group(1) in keep_entries:
                out.append(line)
            else:
                dropped_entries += 1
            continue
    out.append(line)

result = ''.join(out)
open(path, 'w', encoding='utf-8', newline='').write(result)
print(f'dropped {dropped_imports} imports, {dropped_entries} array entries')

# verify structural invariant
check = open(path, encoding='utf-8').read()
assert 'OpencodePlugin' in check and 'PromptCacheKeyPlugin' in check
assert 'AmazonBedrockPlugin' not in check
assert 'export const ProviderPlugins' in check
print('structural invariants hold')
