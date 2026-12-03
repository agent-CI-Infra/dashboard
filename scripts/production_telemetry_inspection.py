"""Inspect aggregate production template flags through the existing read-only SSH path.

Only fixed GET endpoints are used. Neither raw templates, binding identities nor
unrelated environment values leave the SSH host. This does not change deployment.
"""
import importlib.util
import json
import os
from pathlib import Path

REMOTE = r'''
import collections,datetime,json,re,sys,urllib.error,urllib.parse,urllib.request

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def inspect(token):
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
    def get(path,query):
        request=urllib.request.Request('http://adx-console'+path+'?'+urllib.parse.urlencode(query),
                                       headers={'Authorization':'Bearer '+token})
        with opener.open(request,timeout=20) as response:
            raw=response.read(8_000_001)
        if len(raw)>8_000_000:raise ValueError('oversized metadata')
        return json.loads(raw)
    versions=collections.Counter();cursor=None;seen=set()
    for page_index in range(100):
        query={'template':'digitalmate','reference':'production','kind':'aliases','page_size':50}
        if cursor:query['page_token']=cursor
        page=get('/api/bindings',query)
        if not isinstance(page.get('items'),list):raise ValueError('invalid inventory')
        for item in page['items']:
            binding=item.get('binding') or {};scope=binding.get('scope') or {}
            if (scope.get('tenant')!='jiuwen' or scope.get('template')!='digitalmate'
                    or (scope.get('template_ref') or {}).get('alias')!='production'):continue
            current=binding.get('current') or {}
            if not current.get('environment_id'):continue
            version=str(current.get('version',''))
            if not re.fullmatch(r'[1-9][0-9]{0,9}',version):raise ValueError('invalid current version')
            versions[version]+=1
        cursor=page.get('next_page_token')
        if not cursor:break
        if not isinstance(cursor,str) or cursor in seen:raise ValueError('invalid pagination')
        seen.add(cursor)
    else:raise ValueError('inventory exceeds bound')
    if not versions or len(versions)>64:raise ValueError('invalid version inventory')
    flags={name:collections.Counter() for name in ('network_metrics','native_trajectory')}
    mounts=collections.Counter();roots=collections.Counter()
    for version,count in sorted(versions.items()):
        doc=get('/api/templates',{'name':'digitalmate','version':version})
        template=doc.get('template')
        if not isinstance(template,dict):raise ValueError('invalid template')
        if doc.get('name','digitalmate')!='digitalmate' or str(doc.get('version',version))!=version:
            raise ValueError('template mismatch')
        env=template.get('env') or {}
        if not isinstance(env,dict):raise ValueError('invalid environment')
        for name,key in [('network_metrics','DIGITALMATE_NETWORK_METRICS_ENABLED'),
                         ('native_trajectory','DIGITALMATE_WORKSWARM_TRAJECTORY_ENABLED')]:
            value=env.get(key)
            state='unset' if value is None else {'true':'enabled','false':'disabled'}.get(str(value).strip().lower(),'invalid')
            flags[name][state]+=count
        sfs_ids={v.get('id') for v in template.get('volumes',[]) if isinstance(v,dict)
                 and isinstance(v.get('id'),str) and (v.get('source') or {}).get('storage_domain')=='sfs'}
        covered=any(isinstance(m,dict) and m.get('volume_id') in sfs_ids and m.get('target')=='/data/state'
                    for m in template.get('mounts',[]))
        mounts['sfs_data_state' if covered else 'not_confirmed']+=count
        root=env.get('DIGITALMATE_WORKSPACE')
        roots['unset' if root is None else 'inside_data_state' if isinstance(root,str)
              and (root=='/data/state' or root.startswith('/data/state/')) else 'outside_or_invalid']+=count
    return {'schema':'digitalmate/telemetry-template-inspection@1','source':'current_binding_templates',
            'observed_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'bindings':sum(versions.values()),'templates_read':len(versions),
            'flags':{k:dict(v) for k,v in flags.items()},'workspace_mounts':dict(mounts),'workspace_roots':dict(roots)}

try:
    result={'ok':True,'data':inspect(json.load(sys.stdin)['token'])}
except urllib.error.HTTPError as error:
    result={'ok':False,'status':error.code}
except Exception:
    result={'ok':False,'status':502}
print(json.dumps(result))
'''


def collect(token, *, operation):
    result = operation({'token': token}, remote_source=REMOTE)
    if not isinstance(result, dict) or result.get('ok') is not True:
        raise RuntimeError('Production telemetry inspection failed; no configuration changed')
    return result['data']


def manual_validation_requested():
    """The existing workflow's explicit no-publication validation input only."""
    if os.environ.get('GITHUB_EVENT_NAME') != 'workflow_dispatch':
        return False
    try:
        path = Path(os.environ['GITHUB_EVENT_PATH'])
        if path.stat().st_size > 65536:
            return False
        value = json.loads(path.read_text(encoding='utf-8')).get('inputs', {}).get('validate_only')
        return value is True or value == 'true'
    except (KeyError, OSError, ValueError, TypeError, AttributeError):
        return False


if __name__ == '__main__':
    spec = importlib.util.spec_from_file_location('telemetry_sfs', Path(__file__).with_name('collect-production-sfs-traces.py'))
    transport = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(transport)
    print(json.dumps(collect(os.environ['ADX_TOKEN'], operation=transport.ssh_operation)))
