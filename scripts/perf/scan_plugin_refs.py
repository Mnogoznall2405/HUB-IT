"""Reference scan for V2 pruning candidates: find every module referencing each plugin
across packages/*/src. A plugin is safely prunable from internal.ts lists only if no
other module imports it directly (hidden deps must be patched or the plugin kept)."""
import os

BASE = 'C:/Project/opencode-v1/packages'  # v1 tree already has chain applied; structure identical

candidates = [
    'VideoGenerateTool', 'ImageGenerateTool', 'MachineTools', 'BrowserPlugin',
    'AutomationTools', 'IdentityPlugin', 'CodeModeAgentsPlugin', 'ForkNoticePlugin',
    'HomeMemoryPlugin', 'WarmingPlugin', 'VcsHgPlugin', 'VcsGitPlugin',
    'TodoTool', 'QuestionTool', 'SubagentTool', 'ArtifactTools', 'SessionSearchTools',
    'McpCodeModeDefaultsPlugin', 'OptimizePlugin', 'WellKnownPlugin', 'PlanPlugin', 'GoalPlugin',
]

# map plugin name -> set of files referencing it (excluding its own definition module)
refs = {c: set() for c in candidates}
for pkg in os.listdir(BASE):
    src = os.path.join(BASE, pkg, 'src')
    if not os.path.isdir(src):
        continue
    for dp, _, fs in os.walk(src):
        for f in fs:
            if not f.endswith('.ts'):
                continue
            p = os.path.join(dp, f)
            try:
                text = open(p, encoding='utf-8', errors='ignore').read()
            except Exception:
                continue
            for c in candidates:
                if c in text:
                    refs[c].add(os.path.relpath(p, BASE).replace('\\', '/'))

for c in candidates:
    files = sorted(refs[c])
    print(c, '->', len(files), 'files')
    for f in files[:6]:
        print('   ', f)
