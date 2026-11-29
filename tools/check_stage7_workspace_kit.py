"""Exercise portable extension settings in a disposable development instance."""
from pathlib import Path
import argparse
import json
import subprocess
import shutil
from check_core_chain import BASE, Chain, core_runtime
from check_stage4_native import bind_frozen_sources

def run(exe):
    c=Chain(exe,evidence_stage='stage7/batch2')
    try:
        c.seed()
        c.manifest=core_runtime.freeze(BASE,c.data,c.executable)
        repo=bind_frozen_sources(c)
        shutil.copytree(BASE/"runtime/python-site/yaml",repo/"runtime/python-site/yaml")
        (repo/'sample.txt').write_text('before\n',encoding='utf-8')
        subprocess.run(['git','-C',str(repo),'add','sample.txt'],check=True,capture_output=True)
        subprocess.run(['git','-C',str(repo),'-c','user.name=Fixture','-c','user.email=fixture@localhost','commit','-qm','fixture source baseline'],check=True)
        core_runtime.prepare_migration(c.profile,c.executable,fixture=True)
        subprocess.run([str(c.executable),'--config',c.profile['config_path'],'--base',str(repo),'--fixture','--migrate-partners-only'],check=True,capture_output=True)
        c.start()
        def cmd(kind,p):return c.command(kind,p)['receipt']
        # Original task-independent skill in this library, imported through its ordinary handler.
        folder=c.project/'label-skill';folder.mkdir()
        (folder/'SKILL.md').write_text('---\nname: label-skill\ndescription: Read a label\n---\nRead the selected label.\n',encoding='utf-8')
        cap=cmd('capability.import',{'kind':'skill','source':'batch2 fixture','path':str(folder)})['capability']
        cmd('capability.enable',{'id':cap['id'],'revision':cap['revision'],'enabled':True})
        cap=next(x for x in c.api('/api/v1/extensions')['capabilities'] if x['id']==cap['id'])
        row=cmd('scene.save',{'name':'样本标签核对','scene':'research','prompt':'读取标签','output':'给出标签值','capabilities':[cap['id']]})['preset']
        pkg=cmd('scene.package-export',{'id':row['id'],'revision':row['revision']})['package']
        assert str(folder) not in json.dumps(pkg) and cap['id'] not in json.dumps(pkg)
        # Create another local binding, as on a receiving installation.
        other=cmd('capability.import',{'kind':'skill','source':'target fixture','path':str(folder)})['capability']
        cmd('capability.enable',{'id':other['id'],'revision':other['revision'],'enabled':True})
        other=next(x for x in c.api('/api/v1/extensions')['capabilities'] if x['id']==other['id'])
        receipt=cmd('scene.package-apply',{'package':pkg,'bindings':[{'id':other['id'],'revision':other['revision']}]})
        assert receipt['preset']['capabilities']==[other['id']] and receipt['source_revision']==row['revision']
        c1=cmd('chat.create',{'provider':'deepseek','route':'api'})['chat']
        c2=cmd('chat.create',{'provider':'deepseek','route':'api'})['chat']
        subprocess.run(['node',str(BASE/'tools/check_stage7_workspace_ui.cjs'),str(c.root),c1['id'],c2['id']],check=True,timeout=130)
        report={'implementation':c.manifest['implementation_revision'],'source_scene_revision':row['revision'],'installed_scene':receipt['preset']['id'],'installed_revision':receipt['preset']['revision'],'rebound_to_new_local_dependency':True,'browser':json.loads((c.root/'workspace-ui.json').read_text('utf-8')),'model_requests':0}
        out=c.root/'workspace-check.json';out.write_text(json.dumps(report,ensure_ascii=False,indent=2),'utf-8');print(out)
    finally:
        c.cleanup()

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--executable',type=Path,required=True);run(p.parse_args().executable)
