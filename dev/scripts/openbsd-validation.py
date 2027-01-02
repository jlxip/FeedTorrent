#!/usr/bin/env python3
"""Private, reusable OpenBSD build environment; make/Cargo remain the runners.

Use a separate OpenBSD build host: prepare once, sync a source-only tar, then exec make.
Never run this on Piensa or another production server.
No global installation or access to the user's application data is performed.
"""
import argparse,base64,fcntl,hashlib,json,os,platform,posixpath,shutil,subprocess,sys,tarfile,time,urllib.request,uuid
from pathlib import Path,PurePosixPath
PACKAGES={
 'icu4c-78.3v0.tgz':'576e4e482c603a82056f06335c2f23b2c48816dffd55b2b004a74489b3630e67',
 'openssl-3.5.10v0.tgz':'fa9a137f17f931a8c9cef575aec0ce4ebd9eaa8123e96ccea3b9af47239bf650',
 'boost-1.91.0p1v0.tgz':'b4c1bec827ff42b7b65913eae2b953493cb9924983f2e577706337b7a997da24',
 'brotli-1.2.1.tgz':'772b8c777ea62bb9dd227ef2dd6e0b6385eb14d63eabeaf0f06abae246d2d39f',
 'nghttp2-1.70.0.tgz':'0c4ea7b5100472943a541de0e8d37964d11ef5f9dd136ec68a60a38cea19f987',
 'nghttp3-1.18.0.tgz':'bb5149f4c1559d3e3d6dfdcee5739171c7b27fde0a156d13324de93c7b93e002',
 'node-24.24.0v0.tgz':'219af8e1448fda41f2f571b0c512c98b2aebe79bc835261ed0c6a6427467e2ff'}
PIN='87b77c039e98200e0e7625ddc5bdc55b44c7f2c1'
PREVIOUS_PIN='6da363d2994f17c0b3c0450d124cf73a31a73847'
BACKEND=Path('lib/backends/libtorrent')
VENDOR=BACKEND/'vendor/libtorrent'
PREVIOUS_VENDOR=VENDOR.relative_to('lib')
NATIVE_INPUTS={str(BACKEND/'src/native'/name) for name in (
 'ice_ports.h','ice_budget.h','metadata_gate.h','websocket_tracker_connection.cpp',
 'include/libtorrent/aux_/websocket_tracker_connection.hpp',
 'include/libtorrent/aux_/rtc_offer_admission.hpp')}
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def output(args,**kw):return subprocess.check_output(args,text=True,**kw).strip()
def write(p,value):p.parent.mkdir(parents=True,exist_ok=True);p.write_text(json.dumps(value,indent=2)+'\n')
def package_base(name):
 channel='packages-stable' if name.startswith(('openssl-','brotli-','node-')) else 'packages'
 return 'https://cdn.openbsd.org/pub/OpenBSD/8.0/'+channel+'/amd64/'
def package_filter(member,destination):
 path=PurePosixPath(member.name)
 if path.is_absolute() or '..' in path.parts:raise tarfile.FilterError('Package member must stay inside the private prefix: '+member.name)
 if member.issym() and member.linkname.startswith('/'):
  target=PurePosixPath(member.linkname)
  if not target.is_relative_to('/usr/local') or '..' in target.parts:raise tarfile.AbsoluteLinkError(member)
  # Package aliases use /usr/local, but the SDK must resolve them privately.
  prefix=Path(destination).resolve();parent=(prefix/path.parent).resolve()
  member=member.replace(linkname=posixpath.relpath(prefix/target.relative_to('/usr/local'),parent))
 return tarfile.data_filter(member,destination)
def extract_package(archive,prefix):
 with tarfile.open(archive) as tar:tar.extractall(prefix,members=[m for m in tar.getmembers() if not m.name.startswith('+')],filter=package_filter)
def prepare(root):
 if platform.system()!='OpenBSD' or platform.release()!='8.0' or platform.machine()!='amd64':raise RuntimeError('Package manifest supports OpenBSD 8.0 amd64 only; update and verify it for a different host.')
 downloads=root/'downloads';downloads.mkdir(exist_ok=True);manifests={}
 prefix=root/'prefix';prefix.mkdir(exist_ok=True)
 for name,digest in PACKAGES.items():
  url=package_base(name)
  archive=downloads/name
  if not archive.exists() or sha(archive)!=digest:
   if url not in manifests:manifests[url]=urllib.request.urlopen(url+'SHA256',timeout=90).read().decode()
   declared=next((line.split(' = ',1)[1].strip() for line in manifests[url].splitlines() if line.startswith('SHA256 ('+name+') = ')),None)
   if declared!=base64.b64encode(bytes.fromhex(digest)).decode():raise RuntimeError('Package checksum listing mismatch: '+name)
   temp=archive.with_suffix('.partial')
   with urllib.request.urlopen(url+name,timeout=90) as src,temp.open('wb') as dest:shutil.copyfileobj(src,dest)
   if sha(temp)!=digest:raise RuntimeError('Downloaded package checksum mismatch: '+name)
   temp.replace(archive)
  marker=prefix/(name+'.ready')
  if not marker.exists() or marker.read_text()!=digest:
   extract_package(archive,prefix)
   marker.write_text(digest)
 if not (root/'local').exists():(root/'local').symlink_to(prefix,target_is_directory=True)
 env=environment(root)
 write(root/'environment.json',{'platform':platform.platform(),'packages':PACKAGES,'rustc':output(['rustc','--version']),'cxx':output(['c++','--version']),'node':output([str(prefix/'bin/node'),'--version'],env=env),'python':sys.version})
 prepare_vendor(root/'workspace')
def prepare_vendor(workspace):
 vendor=source_path(workspace,VENDOR);vendor.parent.mkdir(parents=True,exist_ok=True)
 previous=source_path(workspace,PREVIOUS_VENDOR)
 if not vendor.exists() and (previous/'.git').is_dir():
  if output(['git','-C',str(previous),'rev-parse','HEAD']) not in (PIN,PREVIOUS_PIN):raise RuntimeError('Unexpected cached libtorrent revision')
  subprocess.run(['git','-C',str(previous),'diff','--exit-code','HEAD'],check=True)
  previous.rename(vendor)
 git=['git','-C',str(vendor)]
 current=None
 if not (vendor/'.git').exists():
  subprocess.run(['git','clone','--no-checkout','--depth','1','https://github.com/arvidn/libtorrent.git',str(vendor)],check=True)
 else:
  current=output(git+['rev-parse','HEAD'])
  if current not in (PIN,PREVIOUS_PIN):raise RuntimeError('Unexpected libtorrent revision')
  if current==PREVIOUS_PIN and output(git+['status','--porcelain','--ignore-submodules=none']):raise RuntimeError('Modified cached libtorrent checkout')
 if current!=PIN:
  subprocess.run(git+['fetch','--depth','1','--no-recurse-submodules','origin',PIN],check=True)
  subprocess.run(git+['checkout','--detach',PIN],check=True)
  # Update only previously initialized dependencies. Native builds initialize the rest.
  if current==PREVIOUS_PIN:subprocess.run(git+['submodule','update','--recursive','--depth','1'],check=True)
 if output(git+['rev-parse','HEAD'])!=PIN:raise RuntimeError('Unexpected libtorrent revision')
 subprocess.run(git+['submodule','update','--init','--depth','1','deps/try_signal'],check=True)
 subprocess.run(git+['diff','--exit-code','HEAD'],check=True)
def environment(root):
 env=os.environ.copy();env.update(PATH=str(root/'prefix/bin')+':/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',LD_LIBRARY_PATH=str(root/'prefix/lib')+':'+str(root/'prefix/lib/eopenssl35')+':/usr/local/lib:/usr/local/lib/eopenssl35',NODE_ICU_DATA=str(root/'prefix/share/icu/78.3'),OPENSSL_ROOT_DIR=str(root/'prefix'),BOOST_ROOT=str(root/'prefix'),NODE_PREFIX=str(root/'prefix'),NATIVE_JOBS='2',CARGO_BUILD_JOBS='2');return env
def source_path(workspace,name):
 p=workspace/name
 if not p.resolve().is_relative_to(workspace.resolve()):raise RuntimeError('Source path escapes managed workspace: '+str(name))
 return p
def sync(root,archive):
 workspace=root/'workspace';workspace.mkdir(exist_ok=True);previous=json.loads((root/'sources.json').read_text()) if (root/'sources.json').exists() else {};current={}
 with tarfile.open(archive) as tar:
  for m in tar:
   path=Path(m.name)
   if not m.isfile() or path.is_absolute() or '..' in path.parts or any(x in path.parts for x in ['.git','.runtime','.tools','node_modules','target','dist']) or not path.parts or path.parts[0] in ['user','torrents','downloads'] or path.is_relative_to(VENDOR.parent) or path.is_relative_to(PREVIOUS_VENDOR.parent):raise RuntimeError('Not a source-only archive: '+m.name)
   value=tar.extractfile(m).read();name=str(path);current[name]=hashlib.sha256(value).hexdigest();dest=source_path(workspace,path)
   if not dest.exists() or sha(dest)!=current[name]:dest.parent.mkdir(parents=True,exist_ok=True);dest.write_bytes(value)
 for name in set(previous)-set(current):
  p=source_path(workspace,name)
  if p.is_file():p.unlink()
 write(root/'sources.json',current)
 refresh(root)
 print(json.dumps({'source_files':len(current),'source_sha256':hashlib.sha256(json.dumps(current,sort_keys=True,separators=(',',':')).encode()).hexdigest()}))
def refresh(root):
 # Invalidate only the native/tool environment. Cargo handles Rust/source changes;
 # npm's lockfile prerequisite handles JS dependency changes.
 workspace=root/'workspace';sources=json.loads((root/'sources.json').read_text());env=environment(root)
 for name,digest in PACKAGES.items():
  if (root/'prefix'/(name+'.ready')).read_text()!=digest:raise RuntimeError('Package readiness marker mismatch: '+name)
  if sha(root/'downloads'/name)!=digest:raise RuntimeError('Cached package checksum mismatch: '+name)
 for name,digest in sources.items():
  if sha(source_path(workspace,name))!=digest:raise RuntimeError('Source changed without sync: '+name)
 native={'cxx':output(['c++','--version']),'platform':platform.platform(),'packages':PACKAGES,'script':sources['dev/scripts/native-deps.sh'],'cmake':{name:digest for name,digest in sources.items() if name.startswith('dev/cmake/') or name in NATIVE_INPUTS or name=='.gitmodules'}}
 flags={k:env[k] for k in ['CC','CXX','CFLAGS','CXXFLAGS','CPPFLAGS','LDFLAGS','CMAKE_PREFIX_PATH','OPENSSL_ROOT_DIR','RUSTFLAGS','CARGO_ENCODED_RUSTFLAGS','CARGO_BUILD_TARGET'] if env.get(k)}
 if flags:native['flags']=flags
 addon={**native,'node_abi':output([str(root/'prefix/bin/node'),'-p','process.versions.modules'],env=env),'script':sources['dev/scripts/test-deps.sh']}
 for name,key,paths in [('native',native,['.tools/native','.tools/libtorrent-build','target']),('addons',addon,['.tools/node-datachannel','dev/node_modules/utp-native/build','dev/node_modules/node-datachannel/build'])]:
  marker=root/(name+'-inputs.json');old=json.loads(marker.read_text()) if marker.exists() else None
  if old!=key:
   for rel in paths:
    p=workspace/rel
    if p.exists():shutil.rmtree(p)
   write(marker,key)

 recorded=json.loads((root/'environment.json').read_text());recorded.pop('wheel_sha256',None);tools={'tls':output([str(root/'prefix/bin/eopenssl35'),'version'],env=env),'cmake':output(['cmake','--version']).splitlines()[0],'ninja':output(['ninja','--version'])}
 tool_marker=root/'build-tool-inputs.json';previous_tools=json.loads(tool_marker.read_text()) if tool_marker.exists() else None
 if previous_tools is not None and previous_tools!=tools:
  for rel in ['.tools/native','.tools/libtorrent-build','target','.tools/node-datachannel','dev/node_modules/utp-native/build','dev/node_modules/node-datachannel/build']:
   p=workspace/rel
   if p.exists():shutil.rmtree(p)
 write(tool_marker,tools)
 recorded.update(rustc=output(['rustc','--version']),cxx=output(['c++','--version']),node=output([str(root/'prefix/bin/node'),'--version'],env=env),**tools)
 write(root/'environment.json',recorded)

def execute(root,command):
 if not command:raise RuntimeError('Missing command')
 refresh(root)
 run=root/'runs'/uuid.uuid4().hex;run.mkdir(parents=True);env=environment(root);env['FEEDTORRENT_TEST_RUN_DIR']=str(run)
 record={'command':command,'source_sha256':sha(root/'sources.json'),'environment':json.loads((root/'environment.json').read_text()),'started_at':time.time()};start=time.monotonic()
 print('Validation artifacts: '+str(run),flush=True)
 try:result=subprocess.run(command,cwd=root/'workspace',env=env);record['exit']=result.returncode
 finally:record['seconds']=time.monotonic()-start;write(run/'command.json',record)
 return result.returncode
def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--root',type=Path,default=Path.home()/'.cache/feedtorrent-validation');s=p.add_subparsers(dest='action',required=True);s.add_parser('prepare');q=s.add_parser('sync');q.add_argument('archive');q=s.add_parser('exec');q.add_argument('command',nargs=argparse.REMAINDER);s.add_parser('status');a=p.parse_args();root=a.root.expanduser().resolve();root.mkdir(parents=True,exist_ok=True)
 marker=root/'OWNER';expected='FeedTorrent reusable validation environment v1\n'
 if marker.exists():
  if marker.read_text()!=expected:raise RuntimeError('Validation environment OWNER mismatch')
 elif list(root.iterdir()):raise RuntimeError('Refusing unowned nonempty directory')
 else:marker.write_text(expected)
 with (root/'lease').open('w') as lease:
  fcntl.flock(lease,fcntl.LOCK_EX|fcntl.LOCK_NB)
  if a.action=='prepare':prepare(root)
  elif a.action=='sync':sync(root,a.archive)
  elif a.action=='exec':return execute(root,a.command)
  else:print(json.dumps({'root':str(root),'environment':json.loads((root/'environment.json').read_text()),'sources':len(json.loads((root/'sources.json').read_text())) if (root/'sources.json').exists() else 0,'runs':[p.name for p in (root/'runs').glob('*')]}))
 return 0
if __name__=='__main__':sys.exit(main())
