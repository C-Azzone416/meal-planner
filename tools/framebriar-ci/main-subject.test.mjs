import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {selectLatest,verifyEvidence} from './bridge.mjs'
import {sha256,validateManifests,validateSource,validateBridge,manifestPolicy,workflowPath,productionWorkflowPath} from './policy.mjs'

// Synthetic fixtures and a fake GitHub client only. No network, credential, package, database or Vercel call.
const main='a'.repeat(40),other='b'.repeat(40),pkgSha='e'.repeat(40),lockSha='f'.repeat(40)
const sdk={version:'0.4.1',resolved:'https://npm.pkg.github.com/download/@masra91/framebriar/0.4.1/9588969af1b2529a9b0f5ec756bc4f1772b1a88b',integrity:'sha512-JxyDmwlo1I8IHqCigKH/rKwOXFSI2mimzc36u+n5l5UHkSnN5U/XCwfyy/+jU8oJs/G1DsDbl+Rztm2GZjQ1kg=='}
const deps={'@masra91/framebriar':'0.4.1'}
const privatePkg=JSON.stringify({dependencies:deps})
const privateLock=JSON.stringify({lockfileVersion:3,packages:{'':{dependencies:deps},'node_modules/@masra91/framebriar':sdk}})
const publicPkg=JSON.stringify({dependencies:{react:'19.0.0'}})
const publicLock=JSON.stringify({lockfileVersion:3,packages:{'':{dependencies:{react:'19.0.0'}},'node_modules/react':{version:'19.0.0',resolved:'https://registry.npmjs.org/react/-/react-19.0.0.tgz',integrity:'sha512-abc='}}})

function zip(entries) {
 const script=`import sys,json,io,zipfile\nx=json.load(sys.stdin); b=io.BytesIO()\nwith zipfile.ZipFile(b,'w',compression=zipfile.ZIP_DEFLATED) as z:\n for e in x['entries']:\n  i=zipfile.ZipInfo(e['name']); i.compress_type=zipfile.ZIP_DEFLATED; i.external_attr=0o100644<<16; z.writestr(i,e['data'])\nsys.stdout.buffer.write(b.getvalue())`
 const r=spawnSync('python3',['-I','-c',script],{input:JSON.stringify({entries}),maxBuffer:262144,env:{PATH:process.env.PATH,PYTHONDONTWRITEBYTECODE:'1'}})
 assert.equal(r.status,0);return r.stdout
}
function fixture() {
 const evidence={subject:'main',sha:main,workflow_sha:main,...validateManifests(privatePkg,privateLock),outcome:'passed',informational_only:true,repository:'owner/repo',pr:0,base_sha:main,run_id:'123',run_attempt:'1',coverage:['lint','typecheck','unit','browser-chromium-webkit','target-artifacts']}
 const bytes=zip([{name:'evidence.json',data:JSON.stringify(evidence)}])
 const run={id:123,run_attempt:1,created_at:'2026-12-18T10:00:00Z',updated_at:'2026-12-18T10:01:00Z',display_title:`Reviewed main at ${main}`,event:'workflow_dispatch',path:workflowPath,repository:{full_name:'owner/repo'},head_branch:'main',head_sha:main,actor:{login:'owner'},triggering_actor:{login:'owner'},status:'completed',conclusion:'success'}
 const jobs=['Validate owner and immutable source','Owner-approved frontend checks','Publish informational exact-SHA evidence'].map((name,i)=>({id:i+1,name,run_id:123,run_attempt:1,status:'completed',conclusion:'success',started_at:'2026-12-18T10:00:00Z',completed_at:'2026-12-18T10:01:00Z'}))
 const artifact={id:99,name:'framebriar-evidence-123-1',expired:false,size_in_bytes:bytes.length,digest:`sha256:${sha256(bytes)}`,workflow_run:{id:123,head_sha:main,repository_id:1,head_repository_id:1,head_branch:'main'},created_at:'2026-12-18T10:00:30Z'}
 const routes={
  '':{id:1,full_name:'owner/repo',owner:{type:'User',login:'owner'}},
  'branches/main':{name:'main',commit:{sha:main}},
  'actions/workflows/framebriar-reviewed-ci.yml/runs':{total_count:1,workflow_runs:[run]},
  'actions/runs/123':run,'actions/runs/123/attempts/1/jobs':{total_count:3,jobs},
  'actions/runs/123/artifacts':{total_count:1,artifacts:[artifact]},
  [`git/commits/${main}`]:{tree:{sha:main}},
  [`git/trees/${main}`]:{truncated:false,tree:[{path:'web',type:'tree',mode:'040000',sha:main},{path:'web/package.json',type:'blob',mode:'100644',sha:pkgSha},{path:'web/package-lock.json',type:'blob',mode:'100644',sha:lockSha}]},
  [`git/blobs/${pkgSha}`]:{encoding:'base64',content:Buffer.from(privatePkg).toString('base64')},[`git/blobs/${lockSha}`]:{encoding:'base64',content:Buffer.from(privateLock).toString('base64')},
 }
 const f={routes,bytes,artifact,run,jobs,evidence,mutate:null}
 f.fetch=async(url,options)=>{
  const parsed=new URL(url),route=parsed.pathname.replace(/^\/repos\/owner\/repo\/?/,'')
  f.counts=f.counts??{};f.counts[route]=(f.counts[route]??0)+1
  if(parsed.hostname==='store.blob.core.windows.net') return new Response(f.bytes)
  assert.equal(options.headers.Authorization,'Bearer synthetic-ephemeral-token')
  if(route==='actions/artifacts/99/zip') return new Response(null,{status:302,headers:{location:'https://store.blob.core.windows.net/signed'}})
  if(f.mutate) f.mutate(route,f.counts[route],f)
  assert.ok(route in routes,`Unexpected request ${route}`)
  return new Response(JSON.stringify(routes[route]),{status:200})
 }
 f.input={repository:'owner/repo',subject:'main',prNumber:0,targetSha:main,trustedWorkflowSha:main,token:'synthetic-ephemeral-token'}
 return f
}

test('exact live main evidence is accepted: target, pin, branch head and dispatch are one SHA',async()=>{
 const f=fixture();const result=await verifyEvidence(f.input,f.fetch)
 assert.equal(result.subject,'main');assert.equal(result.sha,main)
})
for(const [name,mutate] of [
 ['stale main (live tip moved past pin and target)',f=>f.routes['branches/main'].commit.sha=other],
 ['target is an older main ancestor',f=>f.input.targetSha=other],
 ['pin differs from the target',f=>f.input.trustedWorkflowSha=other],
 ['PR number supplied for the main subject',f=>f.input.prNumber=54],
 ['PR-titled run is not main evidence',f=>f.run.display_title=`Reviewed PR 54 at ${main}`],
 ['develop-titled run is not main evidence',f=>f.run.display_title=`Reviewed develop at ${main}`],
 ['evidence recorded for the develop subject',f=>{f.evidence.subject='develop'}],
 ['evidence recorded for a PR',f=>{f.evidence.subject='pr';f.evidence.pr=54}],
 ['evidence for another SHA',f=>{f.evidence.sha=other}],
 ['evidence base differs',f=>{f.evidence.base_sha=other}],
 ['run dispatched from another workflow revision',f=>f.run.head_sha=other],
 ['non-owner dispatcher',f=>f.run.actor.login='other'],
 ['non-owner rerunner',f=>f.run.triggering_actor.login='other'],
 ['wrong workflow file',f=>f.run.path='.github/workflows/ci.yml'],
 ['failed latest main dispatch',f=>f.run.conclusion='failure'],
 ['pending latest main dispatch',f=>{f.run.status='in_progress';f.run.conclusion=null}],
 ['newer failed dispatch must not fall back to older success',f=>{const newer={...f.run,id:124,conclusion:'failure'};f.routes['actions/workflows/framebriar-reviewed-ci.yml/runs']={total_count:2,workflow_runs:[newer,f.run]};f.routes['actions/runs/124']=newer}],
 ['main moves during verification',f=>f.mutate=(route,n)=>{if(route==='branches/main'&&n===3)f.routes[route].commit.sha=other}],
 ['reporter artifact created before the clean reporter ran',f=>f.artifact.created_at='2026-12-18T09:59:00Z'],
 ['malformed package metadata (wrong integrity)',f=>f.routes[`git/blobs/${lockSha}`].content=Buffer.from(privateLock.replace('sha512-Jx','sha512-Zz')).toString('base64')],
 ['manifest is a symlink',f=>f.routes[`git/trees/${main}`].tree[1].mode='120000'],
]) test(`main subject rejects ${name}`,async()=>{
 const f=fixture();mutate(f)
 // the artifact is re-packed after the mutation so that only the named defect is present
 f.bytes=zip([{name:'evidence.json',data:JSON.stringify(f.evidence)}]);f.artifact.size_in_bytes=f.bytes.length;f.artifact.digest=`sha256:${sha256(f.bytes)}`
 await assert.rejects(verifyEvidence(f.input,f.fetch))
})
test('main evidence never satisfies deployment preview requirements',async()=>{
 const f=fixture();await assert.rejects(verifyEvidence({...f.input,requirePreview:true},f.fetch))
})
test('subjects never share dispatch history',()=>{
 const f=fixture()
 const develop={...f.run,id:200,display_title:`Reviewed develop at ${other}`}
 const pr={...f.run,id:201,display_title:`Reviewed PR 54 at ${other}`}
 assert.equal(selectLatest([develop,pr,f.run],0,new Map(),'main').run.id,123)
 assert.equal(selectLatest([develop,pr,f.run],0,new Map(),'develop').run.id,200)
 assert.equal(selectLatest([develop,pr,f.run],54).run.id,201)
 assert.throws(()=>selectLatest([develop,pr],0,new Map(),'main'))
 assert.throws(()=>selectLatest([f.run,{...f.run,id:300,display_title:'Reviewed main at nonsense'}],0,new Map(),'main'))
 assert.throws(()=>selectLatest([f.run],54,new Map(),'main'),'a PR number cannot name the main subject')
 assert.throws(()=>selectLatest([f.run],0),'the default zero-PR subject stays develop and never sees main titles')
})

// ---- policy.validateSource for the main subject and the Production build context ----
const source=(ctx='reviewed-ci')=>{
 const path=ctx==='production-build' ? productionWorkflowPath : workflowPath
 return {input:{subject:'main',context:ctx,sha:main,pr:'',workflowSha:main,approvedWorkflowSha:main,trustedWorkflowSha:main,repository:'owner/repo',actor:'owner',triggeringActor:'owner',event:'workflow_dispatch',ref:'refs/heads/main',workflowRef:`owner/repo/${path}@refs/heads/main`},repo:{full_name:'owner/repo',owner:{type:'User',login:'owner',id:1}},main:{commit:{sha:main}},base:{name:'main',commit:{sha:main}},run:{event:'workflow_dispatch',head_sha:main,path,repository:{full_name:'owner/repo'},actor:{login:'owner'}}}
}
const check=s=>validateSource(s.input,s.repo,null,s.main,s.run,s.base)
for(const ctx of ['reviewed-ci','production-build']) {
 test(`validateSource accepts only the live main tip (${ctx})`,()=>{const r=check(source(ctx));assert.equal(r.subject,'main');assert.equal(r.pr,0);assert.equal(r.base_sha,main)})
 for(const [name,mutate] of [
  ['sha differs from the dispatched workflow commit',s=>s.input.sha=other],
  ['live main moved',s=>{s.main.commit.sha=other;s.base.commit.sha=other}],
  ['base branch head differs',s=>s.base.commit.sha=other],
  ['base is not main',s=>s.base.name='develop'],
  ['PR identity supplied',s=>s.input.pr='54'],
  ['unapproved workflow revision',s=>s.input.approvedWorkflowSha=other],
  ['non-owner dispatch',s=>s.input.actor='other'],
  ['non-owner rerun',s=>s.input.triggeringActor='other'],
  ['non-dispatch event',s=>s.input.event='push'],
  ['dispatch not from main',s=>s.input.ref='refs/heads/develop'],
  ['another repository',s=>s.repo.full_name='other/repo'],
  ['org-owned repository',s=>s.repo.owner.type='Organization'],
  ['run for another workflow file',s=>s.run.path='.github/workflows/ci.yml'],
  ['run started from another revision',s=>s.run.head_sha=other],
 ]) test(`validateSource (${ctx}) rejects ${name}`,()=>{const s=source(ctx);mutate(s);assert.throws(()=>check(s))})
}
// ---- repository-variable pin: independent input, required only in the Production build context ----
test('production-build requires the exact repository pin even when target, workflow and live main agree',()=>{
 for(const [name,value] of [['missing',undefined],['empty',''],['null',null],['short',main.slice(0,39)],['long',main+'a'],['uppercase',main.toUpperCase()],['non-hex','g'.repeat(40)],['whitespace',` ${main}`],['stale',other],['number',1]]) {
  const s=source('production-build');
  if(value===undefined) delete s.input.trustedWorkflowSha; else s.input.trustedWorkflowSha=value
  assert.equal(s.input.sha,s.input.workflowSha);assert.equal(s.input.sha,s.main.commit.sha)
  assert.throws(()=>check(s),`${name} pin must be rejected`)
 }
 const ok=source('production-build');assert.equal(check(ok).sha,main)
})
test('production-build pin must equal target, workflow and live main individually',()=>{
 // pin agrees with target and workflow, but live main moved
 const a=source('production-build');a.main.commit.sha=other;a.base.commit.sha=other;assert.throws(()=>check(a))
 // pin differs from target, workflow and main which all agree (a stale pin after a pin change)
 const b=source('production-build');b.input.trustedWorkflowSha=other;assert.throws(()=>check(b),/pin/)
 // the pin must not be satisfied by the approved-workflow input
 const c=source('production-build');delete c.input.trustedWorkflowSha;c.input.approvedWorkflowSha=main;assert.throws(()=>check(c),/SHA/)
})
test('the pin is ignored by reviewed-ci (compatible) and cannot stand in for other identity checks',()=>{
 const a=source('reviewed-ci');delete a.input.trustedWorkflowSha;assert.equal(check(a).sha,main)
 const b=source('reviewed-ci');b.input.trustedWorkflowSha='not-a-sha';assert.equal(check(b).sha,main)
 const c=source('production-build');c.input.sha=other;c.input.trustedWorkflowSha=other;assert.throws(()=>check(c))
 const d=source('production-build');d.input.workflowSha=other;d.input.approvedWorkflowSha=other;assert.throws(()=>check(d))
})
test('pr and develop subjects are unchanged by the pin and still cannot use the production-build context',()=>{
 for(const subject of ['pr','develop']){const s=source('production-build');s.input.subject=subject;assert.throws(()=>check(s))}
 const dev=source('reviewed-ci');dev.input.subject='develop';dev.base.name='develop';dev.input.sha=main;dev.base.commit.sha=main;delete dev.input.trustedWorkflowSha;assert.equal(check(dev).subject,'develop')
})
test('the two contexts do not accept each other\'s workflow identity',()=>{
 const a=source('production-build');a.input.workflowRef=`owner/repo/${workflowPath}@refs/heads/main`;assert.throws(()=>check(a))
 const b=source('production-build');b.run.path=workflowPath;assert.throws(()=>check(b))
 const c=source('reviewed-ci');c.input.workflowRef=`owner/repo/${productionWorkflowPath}@refs/heads/main`;assert.throws(()=>check(c))
})
test('the Production build context is for the main subject only; unknown contexts and subjects fail',()=>{
 for(const subject of ['pr','develop']){const s=source('production-build');s.input.subject=subject;assert.throws(()=>check(s))}
 const s=source();s.input.context='deploy';assert.throws(()=>check(s))
 const t=source();t.input.subject='release';assert.throws(()=>check(t))
})
test('develop and PR subjects keep their original semantics',()=>{
 const s=source();s.input.subject='develop';s.input.sha=other;s.input.workflowSha=main;s.base={name:'develop',commit:{sha:other}}
 assert.equal(check(s).subject,'develop')
 const d=source();d.input.subject='develop';d.base={name:'develop',commit:{sha:main}};d.input.sha=main;assert.equal(check(d).base,'develop')
})
test('develop evidence cannot be reused as main evidence in the pure bridge policy',()=>{
 const x={repository:'owner/repo',owner:'owner',pr:null,currentBase:{name:'main',commit:{sha:main}},trustedWorkflowSha:main,subject:'main',
  run:{...fixture().run},jobs:fixture().jobs,artifact:fixture().artifact,evidence:{...fixture().evidence}}
 assert.equal(validateBridge(x),true)
 for(const mutate of [e=>e.subject='develop',e=>e.pr=54,e=>e.sha=other,e=>e.base_sha=other]) {const y={...x,evidence:{...x.evidence}};mutate(y.evidence);assert.throws(()=>validateBridge(y))}
 assert.throws(()=>validateBridge({...x,trustedWorkflowSha:other}))
 assert.throws(()=>validateBridge({...x,currentBase:{name:'develop',commit:{sha:main}}}))
})

// ---- manifest policy: the Production build may use the public path ONLY through the shared classifier ----
test('manifestPolicy: private source gets the strict registry/integrity policy in both contexts',()=>{
 for(const ctx of ['reviewed-ci','production-build']) assert.equal(manifestPolicy(ctx,Buffer.from(privatePkg),Buffer.from(privateLock)).private,true)
 const bad=privateLock.replace('sha512-Jx','sha512-Zz')
 assert.throws(()=>manifestPolicy('production-build',Buffer.from(privatePkg),Buffer.from(bad)))
 const registry=JSON.stringify({lockfileVersion:3,packages:{'':{dependencies:deps},'node_modules/@masra91/framebriar':{...sdk,resolved:'https://attacker.example/framebriar.tgz'}}})
 assert.throws(()=>manifestPolicy('production-build',Buffer.from(privatePkg),Buffer.from(registry)))
})
test('manifestPolicy: only the Production build may take the public path, and ambiguity never does',()=>{
 const r=manifestPolicy('production-build',Buffer.from(publicPkg),Buffer.from(publicLock));assert.equal(r.private,false);assert.match(r.package_sha256,/^[0-9a-f]{64}$/)
 assert.throws(()=>manifestPolicy('reviewed-ci',Buffer.from(publicPkg),Buffer.from(publicLock)),'reviewed CI always requires the private manifests')
 // SDK named only in the lock, only as a nested dependency, or with malformed JSON/fields must not select public
 const hidden=JSON.stringify({lockfileVersion:3,packages:{'':{},'node_modules/x/node_modules/@masra91/framebriar':sdk}})
 assert.throws(()=>manifestPolicy('production-build',Buffer.from(publicPkg),Buffer.from(hidden)))
 for(const lock of ['{','[]','{"lockfileVersion":1,"packages":{}}','{"lockfileVersion":3,"packages":{}}','{"lockfileVersion":3,"packages":{"":{"dependencies":{"a":1}}}}']) {
  assert.throws(()=>manifestPolicy('production-build',Buffer.from(publicPkg),Buffer.from(lock)))
 }
 assert.throws(()=>manifestPolicy('release',Buffer.from(privatePkg),Buffer.from(privateLock)))
})
