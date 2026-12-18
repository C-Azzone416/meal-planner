import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {canonical,digest} from './migration-readiness.mjs'
import {inspectDraftNoDeployWorkflow,verifyDraftNoDeployAdmission} from './draft-no-deploy-ci.mjs'

const workflow=fs.readFileSync('.github/workflows/ci.yml','utf8')
const approved={projectId:'prj_Synthetic',accountId:'team_Synthetic'}
const now=1800000000000
const plan=gitIntegration=>{
 const evidence=canonical({version:1,target:'preview',projectId:approved.projectId,accountId:approved.accountId,plan:'hobby',rateLimitRuleCapacity:1,maxWindowSeconds:600,gitIntegration,observedAtMs:now})
 return {evidence,sha256:digest(evidence)}
}
const source={sha:'a'.repeat(40),workflowSha256:digest(workflow)}

test('the pinned Preview condition requires the secret and hygiene scans',()=>{
 const preview=workflow.split('\n  preview:\n')[1].split('\n  required:\n')[0]
 assert.match(preview,/needs\.secrets\.result == 'success'\n\s+&& needs\.hygiene\.result == 'success'/)
})

test('pull-request workflow excludes both trusted Preview selectors',()=>{
 assert.deepEqual(inspectDraftNoDeployWorkflow(workflow),{event:'pull_request',githubPreviewDeploy:'excluded',workflowSha256:digest(workflow)})
})

test('fresh authenticated disconnected-project evidence admits exact source SHA',()=>{
 const evidence=plan('disconnected')
 const result=verifyDraftNoDeployAdmission({workflow,planEvidence:evidence.evidence,planEvidenceSha256:evidence.sha256,source},approved,now+1)
 assert.deepEqual(JSON.parse(result.admission),{event:'pull_request',githubPreviewDeploy:'excluded',observedAtMs:now,projectId:approved.projectId,sourceSha:source.sha,vercelGitDeploy:'disconnected',version:1,workflowSha256:source.workflowSha256})
 assert.match(result.sha256,/^[a-f0-9]{64}$/)
})

test('connected, stale, altered and wrong-project evidence are rejected',()=>{
 const connected=plan('connected')
 assert.throws(()=>verifyDraftNoDeployAdmission({workflow,planEvidence:connected.evidence,planEvidenceSha256:connected.sha256,source},approved,now+1))
 const disconnected=plan('disconnected')
 assert.throws(()=>verifyDraftNoDeployAdmission({workflow,planEvidence:disconnected.evidence,planEvidenceSha256:disconnected.sha256,source},approved,now+15*60*1000))
 assert.throws(()=>verifyDraftNoDeployAdmission({workflow,planEvidence:disconnected.evidence.replace('hobby','pro'),planEvidenceSha256:disconnected.sha256,source},approved,now+1))
 assert.throws(()=>verifyDraftNoDeployAdmission({workflow,planEvidence:disconnected.evidence,planEvidenceSha256:disconnected.sha256,source},{...approved,projectId:'prj_Other'},now+1))
 assert.throws(()=>verifyDraftNoDeployAdmission({workflow,planEvidence:disconnected.evidence,planEvidenceSha256:disconnected.sha256,source:{...source,workflowSha256:'b'.repeat(64)}},approved,now+1))
})

for(const [name,mutate] of [
 ['PR trigger',raw=>raw.replace('pull_request:','issues:')],
 ['trusted event',raw=>raw.replace("github.event_name == 'push'","github.event_name == 'pull_request'")],
 ['trusted ref',raw=>raw.replace("github.ref == 'refs/heads/develop'","github.ref == 'refs/pull/1/merge'")],
 ['OR pull request',raw=>raw.replace("&& needs.affected.result == 'success'","|| github.event_name == 'pull_request'\n      && needs.affected.result == 'success'")],
 ['OR true',raw=>raw.replace("&& needs.affected.result == 'success'","|| true\n      && needs.affected.result == 'success'")],
 ['missing secrets conjunct',raw=>raw.replace("      && needs.secrets.result == 'success'\n","")],
 ['missing hygiene conjunct',raw=>raw.replace("      && needs.hygiene.result == 'success'\n","")],
 ['weakened secrets conjunct',raw=>raw.replace("needs.secrets.result == 'success'","needs.secrets.result != 'failure'")],
 ['weakened hygiene conjunct',raw=>raw.replace("needs.hygiene.result == 'success'","needs.hygiene.result != 'failure'")],
 ['OR around the scan conjuncts',raw=>raw.replace("&& needs.secrets.result == 'success'","|| needs.secrets.result == 'success'")],
 ['second trust assignment',raw=>`${raw}\nPREVIEW_TRUSTED=true`],
 ['indirect second trust assignment',raw=>`${raw}\nPREVIEW_TRUSTED=$UNTRUSTED_INPUT`],
 ['deploy call count',raw=>`${raw}\n# uses: ./.github/workflows/preview.yml`],
 ['Vercel secret isolation',raw=>`${raw}\n# secrets.VERCEL_TOKEN`],
 ['draft test coverage',raw=>raw.replace('node --test tools/deploy/draft-*.test.mjs','node --test tools/deploy/readiness-*.test.mjs')],
])test(`workflow inspection fails closed on ${name} drift`,()=>{
 const mutated=mutate(workflow);assert.notEqual(mutated,workflow,'the mutation must change the workflow')
 assert.throws(()=>inspectDraftNoDeployWorkflow(mutated))
})
