import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {inspectDraftEdgeFirewall,verifyDraftEdgeFirewallEvidence} from './draft-edge-firewall-adapter.mjs'
import {draftEdgeRules} from './draft-edge-readiness.mjs'

const approved={projectId:'prj_Synthetic',accountId:'team_Synthetic'}
const now=1800000000000
const response=value=>({status:200,text:async()=>JSON.stringify(value)})
const expectedRule=()=>({
 id:'rule_provider_id',name:'draft-pairing-shared-budget',description:'provider metadata is omitted',active:true,valid:true,validationErrors:null,
 conditionGroup:[{conditions:[
  {type:'environment',op:'eq',value:'preview'},
  {type:'method',op:'eq',value:'POST',neg:false},
  {type:'path',op:'inc',value:['/api/draft-pairings/poll','/api/draft-pairings']},
 ]}],
 action:{mitigate:{action:'rate_limit',actionDuration:'15m',bypassSystem:false,logHeaders:[],redirect:null,rateLimit:{action:'rate_limit',algo:'fixed_window',keys:['ip'],limit:150,window:600}}},
})
const requestFor=({rule=expectedRule(),rules=[],conditional={rules:[]},system=[{result:[]}],enabled=true,project={}}={})=>{
 let page=0
 return async url=>{
  if(url.includes('/v9/projects/'))return response({id:approved.projectId,accountId:approved.accountId,...project})
  if(url.includes('/config/active?'))return response({ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:enabled,ips:[],rulesets:[],rules:[rule,...rules]})
  if(url.includes('/bypass/rules?'))return response(conditional)
  if(url.includes('/bypass?'))return response(system[page++]??assert.fail('unexpected system bypass page'))
  assert.fail(`unexpected URL ${url}`)
 }
}

test('authenticated adapter normalizes only the exact active rule',async()=>{
 const result=await inspectDraftEdgeFirewall(approved,requestFor(),now)
 const evidence=JSON.parse(result.evidence)
 assert.deepEqual(evidence.rules,draftEdgeRules);assert.deepEqual(evidence.otherIntersectingRules,[]);assert.deepEqual(evidence.bypasses,[])
 assert.doesNotMatch(result.evidence,/rule_provider_id|provider metadata/)
 assert.deepEqual(verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1),{rules:draftEdgeRules,otherIntersectingRules:[],bypasses:[]})
})

test('inactive and provably disjoint rules do not block readiness',async()=>{
 const inactive={...expectedRule(),id:'inactive',name:'unrelated',active:false}
 const production={...expectedRule(),id:'production',name:'unrelated-production',conditionGroup:[{conditions:[{type:'environment',op:'eq',value:'production'}]}]}
 const get={...expectedRule(),id:'get',name:'unrelated-get',conditionGroup:[{conditions:[{type:'method',op:'eq',value:'GET'}]}]}
 const otherPath={...expectedRule(),id:'path',name:'unrelated-path',conditionGroup:[{conditions:[{type:'path',op:'eq',value:'/api/other'}]}]}
 const result=await inspectDraftEdgeFirewall(approved,requestFor({rules:[inactive,production,get,otherPath]}),now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[])
})

for(const [name,condition] of [
 ['non-boolean negation',{type:'environment',op:'eq',value:'production',neg:'true'}],
 ['unknown condition field',{type:'environment',op:'eq',value:'production',futureMeaning:true}],
 ['object value',{type:'environment',op:'eq',value:{name:'production'}}],
 ['numeric operator',{type:'environment',op:7,value:'production'}],
 ['unknown operator',{type:'environment',op:'future_op',value:'production'}],
 ['unknown type',{type:'future_environment',op:'eq',value:'production'}],
 ['unexpected key type',{type:'environment',op:'eq',value:'production',key:7}],
])test(`malformed disjoint condition is conservatively intersecting: ${name}`,async()=>{
 const rule={...expectedRule(),id:'other',name:'other-bypass',action:{mitigate:{action:'bypass'}},conditionGroup:[{conditions:[condition]}]}
 const result=await inspectDraftEdgeFirewall(approved,requestFor({rules:[rule]}),now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[{action:'bypass'}])
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

test('malformed condition group is conservatively intersecting',async()=>{
 const rule={...expectedRule(),id:'other',name:'other-bypass',action:{mitigate:{action:'bypass'}},conditionGroup:[{conditions:[{type:'environment',op:'eq',value:'production'}],futureMeaning:'or'}]}
 const result=await inspectDraftEdgeFirewall(approved,requestFor({rules:[rule]}),now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[{action:'bypass'}])
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

test('active Preview bypass ruleset is an intersecting rule',async()=>{
 const request=async url=>{
  if(url.includes('/v9/projects/'))return response({id:approved.projectId,accountId:approved.accountId})
  if(url.includes('/config/active?'))return response({ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,ips:[],rules:[expectedRule()],rulesets:[{id:'private-ruleset-id',name:'private name',active:true,conditionGroup:[{conditions:[{type:'environment',op:'eq',value:'preview'}]}],action:{mitigate:{action:'bypass'}}}]})
  if(url.includes('/bypass/rules?'))return response({rules:[]})
  if(url.includes('/bypass?'))return response({result:[]})
  assert.fail(`unexpected URL ${url}`)
 }
 const result=await inspectDraftEdgeFirewall(approved,request,now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[{action:'bypass'}])
 assert.doesNotMatch(result.evidence,/private-ruleset-id|private name/)
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

test('inactive and Production-only rulesets do not intersect Preview pairing',async()=>{
 const request=async url=>{
  if(url.includes('/v9/projects/'))return response({id:approved.projectId,accountId:approved.accountId})
  if(url.includes('/config/active?'))return response({ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,ips:[],rules:[expectedRule()],rulesets:[
   {id:'inactive',name:'inactive',active:false,conditionGroup:[],action:{mitigate:{action:'bypass'}}},
   {id:'production',name:'production',active:true,conditionGroup:[{conditions:[{type:'environment',op:'eq',value:'production'}]}],action:{mitigate:{action:'bypass'}}},
  ]})
  if(url.includes('/bypass/rules?'))return response({rules:[]})
  if(url.includes('/bypass?'))return response({result:[]})
  assert.fail(`unexpected URL ${url}`)
 }
 const result=await inspectDraftEdgeFirewall(approved,request,now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[])
})

test('nonempty record-form rulesets fail closed without emitting keys',async()=>{
 const request=async url=>{
  if(url.includes('/v9/projects/'))return response({id:approved.projectId,accountId:approved.accountId})
  if(url.includes('/config/active?'))return response({ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,ips:[],rules:[expectedRule()],rulesets:{privateRuleset:{action:'bypass'}}})
  if(url.includes('/bypass/rules?'))return response({rules:[]})
  if(url.includes('/bypass?'))return response({result:[]})
  assert.fail(`unexpected URL ${url}`)
 }
 const result=await inspectDraftEdgeFirewall(approved,request,now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[{action:'ruleset_unknown'}])
 assert.doesNotMatch(result.evidence,/privateRuleset/)
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

test('IP bypass is reported without IP, hostname, ID or notes',async()=>{
 const request=async url=>{
  if(url.includes('/v9/projects/'))return response({id:approved.projectId,accountId:approved.accountId})
  if(url.includes('/config/active?'))return response({ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,ips:[{action:'bypass',hostname:'private.example',id:'private-ip-rule',ip:'192.0.2.1',notes:'private note'}],rulesets:[],rules:[expectedRule()]})
  if(url.includes('/bypass/rules?'))return response({rules:[]})
  if(url.includes('/bypass?'))return response({result:[]})
  assert.fail(`unexpected URL ${url}`)
 }
 const result=await inspectDraftEdgeFirewall(approved,request,now)
 assert.deepEqual(JSON.parse(result.evidence).bypasses,[{kind:'ip'}])
 assert.doesNotMatch(result.evidence,/private|192\.0\.2\.1/)
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

for(const [name,condition] of [
 ['uppercase Preview',{type:'environment',op:'eq',value:'PREVIEW'}],
 ['lowercase POST',{type:'method',op:'eq',value:'post'}],
 ['uppercase target path',{type:'path',op:'inc',value:['/API/DRAFT-PAIRINGS']}],
 ['array passed to eq',{type:'environment',op:'eq',value:['production']}],
 ['scalar passed to inc',{type:'environment',op:'inc',value:'production'}],
 ['array passed to neq',{type:'path',op:'neq',value:['/api/draft-pairings','/api/draft-pairings/poll']}],
])test(`case or shape cannot falsely prove disjoint: ${name}`,async()=>{
 const rule={...expectedRule(),id:'other',name:'other-bypass',action:{mitigate:{action:'bypass'}},conditionGroup:[{conditions:[condition]}]}
 const result=await inspectDraftEdgeFirewall(approved,requestFor({rules:[rule]}),now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[{action:'bypass'}])
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

// A negated operator matches everything EXCEPT its values. It can be proved disjoint from the guarded request only
// when it excludes that request's EXACT bytes; a case-folded match would falsely prove a bypass rule disjoint.
for(const [name,condition] of [
 ['method neq lowercase post',{type:'method',op:'neq',value:'post'}],
 ['environment neq uppercase PREVIEW',{type:'environment',op:'neq',value:'PREVIEW'}],
 ['path ninc uppercase target paths',{type:'path',op:'ninc',value:['/API/DRAFT-PAIRINGS','/API/DRAFT-PAIRINGS/POLL']}],
 ['path ninc mixed-case poll path only differs',{type:'path',op:'ninc',value:['/api/draft-pairings','/api/draft-pairings/POLL']}],
 ['path ninc excludes only one target path',{type:'path',op:'ninc',value:['/api/draft-pairings']}],
 ['method ninc uppercase-folded list without exact POST',{type:'method',op:'ninc',value:['Post','GET']}],
])test(`negated operator needs an exact case-sensitive match to prove disjoint: ${name}`,async()=>{
 const rule={...expectedRule(),id:'other',name:'other-bypass',action:{mitigate:{action:'bypass'}},conditionGroup:[{conditions:[condition]}]}
 const result=await inspectDraftEdgeFirewall(approved,requestFor({rules:[rule]}),now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[{action:'bypass'}])
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

for(const [name,condition] of [
 ['method neq exact POST',{type:'method',op:'neq',value:'POST'}],
 ['environment neq exact preview',{type:'environment',op:'neq',value:'preview'}],
 ['path ninc exact target paths',{type:'path',op:'ninc',value:['/api/draft-pairings/poll','/api/draft-pairings']}],
 ['path ninc exact target paths plus another',{type:'path',op:'ninc',value:['/api/draft-pairings','/api/other','/api/draft-pairings/poll']}],
 ['method ninc containing exact POST',{type:'method',op:'ninc',value:['GET','POST']}],
])test(`negated operator with the exact value is provably disjoint (control): ${name}`,async()=>{
 const rule={...expectedRule(),id:'other',name:'other-bypass',action:{mitigate:{action:'bypass'}},conditionGroup:[{conditions:[condition]}]}
 const result=await inspectDraftEdgeFirewall(approved,requestFor({rules:[rule]}),now)
 assert.deepEqual(JSON.parse(result.evidence).otherIntersectingRules,[])
 assert.deepEqual(verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1),{rules:draftEdgeRules,otherIntersectingRules:[],bypasses:[]})
})

for(const [name,mutate] of [
 ['missing rule',()=>({rule:{...expectedRule(),name:'other'}})],
 ['disabled firewall',()=>({enabled:false})],
 ['log-only limit',()=>{const rule=expectedRule();rule.action.mitigate.rateLimit.action='log';return {rule}}],
 ['stable-host-only rule',()=>{const rule=expectedRule();rule.conditionGroup[0].conditions.push({type:'host',op:'eq',value:'athome-meals-dev.vercel.app'});return {rule}}],
 ['wrong window',()=>{const rule=expectedRule();rule.action.mitigate.rateLimit.window=60;return {rule}}],
 ['unknown action field',()=>{const rule=expectedRule();rule.action.futureAction=true;return {rule}}],
 ['unknown mitigate field',()=>{const rule=expectedRule();rule.action.mitigate.futureAction=true;return {rule}}],
 ['unknown rate-limit field',()=>{const rule=expectedRule();rule.action.mitigate.rateLimit.futureAction=true;return {rule}}],
 ['system bypass',()=>({system:[{result:[{Id:'bypass-sensitive-id'}]}]})],
 ['conditional bypass',()=>({conditional:{rules:[{id:'conditional-sensitive-id'}]}})],
 ['intersecting bypass rule',()=>({rules:[{...expectedRule(),id:'other',name:'other-bypass',action:{mitigate:{action:'bypass'}},conditionGroup:[{conditions:[{type:'method',op:'eq',value:'POST'}]}]}]})],
])test(`verifier rejects ${name}`,async()=>{
 const result=await inspectDraftEdgeFirewall(approved,requestFor(mutate()),now)
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
 assert.doesNotMatch(result.evidence,/sensitive-id/)
})

test('system bypass pagination is bounded and redacts bypass counts and identifiers',async()=>{
 const first=Array.from({length:100},(_,i)=>({Id:`b${i}`}))
 const result=await inspectDraftEdgeFirewall(approved,requestFor({system:[{result:first,pagination:{Id:'next',OwnerId:approved.accountId}},{result:[{Id:'last'}]}]}),now)
 assert.deepEqual(JSON.parse(result.evidence).bypasses,[{kind:'system'}])
 assert.doesNotMatch(result.evidence,/b99|last|next/)
})

test('short system-bypass page follows its authenticated continuation cursor',async()=>{
 const result=await inspectDraftEdgeFirewall(approved,requestFor({system:[{result:[],pagination:{Id:'next',OwnerId:approved.accountId}},{result:[{Id:'hidden'}]}]}),now)
 assert.deepEqual(JSON.parse(result.evidence).bypasses,[{kind:'system'}])
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+1))
})

for(const [name,system] of [
 ['repeated cursor',[{result:[],pagination:{Id:'same',OwnerId:approved.accountId}},{result:[],pagination:{Id:'same',OwnerId:approved.accountId}}]],
 ['null pagination',[{result:[],pagination:null}]],
 ['wrong pagination owner',[{result:[],pagination:{Id:'next',OwnerId:'team_Other'}}]],
 ['empty cursor',[{result:[],pagination:{Id:'',OwnerId:approved.accountId}}]],
])test(`adapter rejects ${name}`,async()=>assert.rejects(()=>inspectDraftEdgeFirewall(approved,requestFor({system}),now)))

test('system-bypass pagination has a hard page bound',async()=>{
 const system=Array.from({length:100},(_,i)=>({result:[],pagination:{Id:`page-${i+1}`,OwnerId:approved.accountId}}))
 await assert.rejects(()=>inspectDraftEdgeFirewall(approved,requestFor({system}),now),/pagination exceeded bound/)
})

for(const [name,request] of [
 ['wrong project',requestFor({project:{id:'prj_Other'}})],
 ['wrong firewall owner',async url=>response(url.includes('/v9/projects/')?{id:approved.projectId,accountId:approved.accountId}:{ownerId:'team_Other',projectKey:approved.projectId,firewallEnabled:true,ips:[],rules:[]})],
 ['provider failure',async()=>({status:403,text:async()=>'FAKE_SECRET_PROVIDER_RESPONSE'})],
 ['oversize response',async()=>({status:200,text:async()=>'{'.repeat(1024*1024+1)})],
 ['malformed custom-rule activity',requestFor({rules:[{...expectedRule(),name:'schema-drift',active:undefined}]})],
 ['malformed custom-rule validity',requestFor({rules:[{...expectedRule(),name:'schema-drift',valid:undefined}]})],
 ['missing IP-rule inventory',async url=>response(url.includes('/v9/projects/')?{id:approved.projectId,accountId:approved.accountId}:{ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,rules:[expectedRule()]})],
 ['malformed IP-rule inventory',async url=>response(url.includes('/v9/projects/')?{id:approved.projectId,accountId:approved.accountId}:{ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,ips:[{action:'bypass'}],rules:[expectedRule()]})],
 ['malformed rulesets inventory',async url=>response(url.includes('/v9/projects/')?{id:approved.projectId,accountId:approved.accountId}:{ownerId:approved.accountId,projectKey:approved.projectId,firewallEnabled:true,ips:[],rulesets:'unknown',rules:[expectedRule()]})],
])test(`adapter rejects ${name}`,async()=>assert.rejects(()=>inspectDraftEdgeFirewall(approved,request,now)))

test('consumer rejects stale, future, altered and cross-project evidence',async()=>{
 const result=await inspectDraftEdgeFirewall(approved,requestFor(),now)
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now+15*60*1000))
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,approved,now-1))
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence.replace('150','151'),result.sha256,approved,now+1))
 assert.throws(()=>verifyDraftEdgeFirewallEvidence(result.evidence,result.sha256,{...approved,projectId:'prj_Other'},now+1))
})

test('CLI failure is fixed and never emits token or provider response',()=>{
 const token='FAKE_SECRET_NOT_FOR_LOGS'
 const r=spawnSync(process.execPath,['tools/deploy/draft-edge-firewall-adapter.mjs'],{env:{PATH:process.env.PATH,VERCEL_PROJECT_ID:approved.projectId,VERCEL_ORG_ID:'user_not_a_team'},input:token,encoding:'utf8',timeout:5000})
 assert.equal(r.status,1);assert.equal(r.stdout,'')
 assert.equal(r.stderr,'Preview edge firewall inspection failed; sensitive details withheld.\n')
 assert.ok(!r.stderr.includes(token))
})
