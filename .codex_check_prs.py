import json, urllib.request
repo='https://api.github.com/repos/Mnogoznall2405/HUB-IT'
for n in [105,107,108,109]:
    pr=json.load(urllib.request.urlopen(f'{repo}/pulls/{n}'))
    print('PR',n,pr['state'],'draft',pr['draft'],'head',pr['head']['sha'][:8],'mergeable_state',pr.get('mergeable_state'))
    cr=json.load(urllib.request.urlopen(f'{repo}/commits/{pr["head"]["sha"]}/check-runs?per_page=50'))
    print(' checks',[(x['name'],x['status'],x['conclusion']) for x in cr.get('check_runs',[])])
