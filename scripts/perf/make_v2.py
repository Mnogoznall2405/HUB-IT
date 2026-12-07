"""V2 variant: prune dead-weight built-in plugins from internal.ts pre/post lists.

Conservative set - clean single-point references verified by scan_plugin_refs.py:
  ImageGenerateTool, MachineTools, AutomationTools, BrowserPlugin,
  CodeModeAgentsPlugin, ForkNoticePlugin, HomeMemoryPlugin, WarmingPlugin,
  VcsHgPlugin, McpCodeModeDefaultsPlugin

EXCLUDED despite candidates status: VideoGenerateTool (wired into session restart
recovery - session core, deferred to V4 evaluation), QuestionTool/SubagentTool
(approval/agent-loop required), VcsGitPlugin (git diff/snapshot machinery - unclear,
kept), IdentityPlugin (OptimizePlugin chain), TodoTool (opt-in flag off already but
tiny), PlanPlugin/GoalPlugin (agent-loop-adjacent, unclear - kept).

The edits: drop the entries from the pre/post arrays in internal.ts AND drop their
imports. modules themselves stay in the repo but leave the static import graph.
"""
import re
import sys

path = sys.argv[1]
src = open(path, encoding='utf-8').read()
lines = src.splitlines(keepends=True)

drop_names = {
    'ImageGenerateTool', 'MachineTools', 'AutomationTools', 'BrowserPlugin',
    'CodeModeAgentsPlugin', 'ForkNoticePlugin', 'HomeMemoryPlugin', 'WarmingPlugin',
    'VcsHgPlugin', 'McpCodeModeDefaultsPlugin',
}

out = []
dropped_imports = 0
dropped_entries = 0
for line in lines:
    stripped = line.strip()
    # drop import lines referencing the plugin modules (by imported binding prefix)
    if stripped.startswith('import {'):
        m = re.match(r'import \{ (\w+)(?:,| \})', stripped)
        if m and m.group(1) in drop_names:
            dropped_imports += 1
            continue
        # multi-name imports: check each name
        names = re.findall(r'(\w+)', stripped.split('{')[1].split('}')[0]) if '{' in stripped and '}' in stripped else []
        if names and all(n in drop_names or n == 'type' for n in names if n != 'as'):
            # only drop when ALL bound names are dropped plugins
            bound = [n for n in names if n not in ('as', 'type')]
            if bound and all(n in drop_names for n in bound):
                dropped_imports += 1
                continue
    # drop array entries like "  VideoGenerateTool.Plugin," or "  BrowserPlugin,"
    m2 = re.match(r'^(\w+)(?:\.Plugin)?,\s*$', stripped)
    if m2 and m2.group(1) in drop_names:
        dropped_entries += 1
        continue
    out.append(line)

result = ''.join(out)
open(path, 'w', encoding='utf-8', newline='').write(result)
print('dropped imports:', dropped_imports, 'array entries:', dropped_entries)

check = open(path, encoding='utf-8').read()
for name in drop_names:
    # entries in pre/post arrays must be gone; definition imports must be gone
    if re.search(r'^\s*' + name + r'(\.Plugin)?,\s*$', check, re.M):
        print('WARNING: array entry still present for', name)
print('required kept sanity:', all(k in check for k in ('ReadTool', 'WebFetchTool', 'SkillPlugin', 'AgentPlugin')))
