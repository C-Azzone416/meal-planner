import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {canonical,digest,inventory,migrationFiles,migrations,additionalMigrations,relations,createReadiness,verifyReadiness,verifyObservation,parseCanonicalRecord} from './migration-readiness.mjs'
import {draftRuntimeGrantSQL,draftRuntimeRelations} from './draft-runtime-policy.mjs'
const clone=x=>JSON.parse(JSON.stringify(x))
const now=1800000000000
function fixture(){
 const files=[...migrationFiles].sort().map(p=>({path:p,sha256:'a'.repeat(64)})), inv={files,sha256:digest(canonical(files))}
 const observations={}
 for(const c of Object.keys(migrations)) observations[c]={serverMajor:18,databaseName:'preview',runtimeRole:c+'_runtime',databasePrivileges:{CONNECT:true,CREATE:false,TEMPORARY:true},databaseGrantOptions:{CONNECT:false,CREATE:false,TEMPORARY:false},unrelatedAccess:[],securityDefinerAccess:[],schemaCreateAccess:[],role:{superuser:false,createRole:false,createDatabase:false,replication:false,bypassRls:false,login:true,memberships:[],adminOptions:[]},relations:relations[c].map(name=>({name,kind:'r',ownerIsRuntime:false,rowSecurity:false,forceRowSecurity:false,triggers:[],rules:[],policies:[],columns:[{name:'id',type:'text',grantOptions:{SELECT:false,INSERT:false,UPDATE:false,REFERENCES:false},privileges:{SELECT:true,INSERT:true,UPDATE:true,REFERENCES:false},publicPrivileges:{SELECT:false,INSERT:false,UPDATE:false,REFERENCES:false}}],constraints:[],indexes:[],privileges:{SELECT:true,INSERT:true,UPDATE:true,DELETE:false,TRUNCATE:false,REFERENCES:false,TRIGGER:false,MAINTAIN:false},grantOptions:{SELECT:false,INSERT:false,UPDATE:false,DELETE:false,TRUNCATE:false,REFERENCES:false,TRIGGER:false,MAINTAIN:false},schemaGrantOptions:{USAGE:false,CREATE:false},schemaPrivileges:{USAGE:true,CREATE:false},publicPrivileges:{SELECT:false,INSERT:false,UPDATE:false,DELETE:false,TRUNCATE:false,REFERENCES:false,TRIGGER:false,MAINTAIN:false},schemaPublicPrivileges:{CREATE:false}}))}
 const plan={version:1,target:'preview',projectId:'prj_test',databaseBranchId:'br_test',sourceSha:'b'.repeat(40),inventorySha256:inv.sha256,policySha256:'c'.repeat(64),feedback:true,draft:true,components:{}}
 for(const c of Object.keys(observations)) plan.components[c]={databaseName:'preview',runtimeRole:c+'_runtime',expectedSnapshotSha256:digest(canonical(observations[c]))}
 const provider={projectId:plan.projectId,databaseBranchId:plan.databaseBranchId}
 return {plan,observations,provider,inv}
}
test('positive inspection and immutable readiness; all enabled components',()=>{
 const {plan,observations,provider,inv}=fixture(); const r=createReadiness(plan,observations,provider,now)
 assert.equal(verifyReadiness(r,plan,digest(canonical(r)),inv,now+1).target,'preview')
})
test('disabled feedback/draft need no observation, but full inventory remains bound',()=>{
 const f=fixture(); f.plan.feedback=false;f.plan.draft=false;delete f.plan.components.feedback;delete f.plan.components.draft;delete f.observations.feedback;delete f.observations.draft
 const r=createReadiness(f.plan,f.observations,f.provider,now);assert.deepEqual(Object.keys(r.snapshots),['recipes'])
 assert.equal(verifyReadiness(r,f.plan,digest(canonical(r)),f.inv,now+1).target,'preview')
 const altered=clone(f.inv);altered.files[0].sha256='d'.repeat(64);assert.throws(()=>verifyReadiness(r,f.plan,digest(canonical(r)),altered,now+1))
})
for(const [name,mutate] of [
 ['unsupported server',o=>o.serverMajor=19],['MAINTAIN',o=>o.relations[0].privileges.MAINTAIN=true],['MAINTAIN grant option',o=>o.relations[0].grantOptions.MAINTAIN=true],['wrong database',o=>o.databaseName='production'],['wrong role',o=>o.runtimeRole='owner'],['superuser',o=>o.role.superuser=true],['role membership',o=>o.role.memberships=['owner']],['missing table',o=>o.relations.pop()],['table ownership',o=>o.relations[0].ownerIsRuntime=true],['DELETE',o=>o.relations[0].privileges.DELETE=true],['PUBLIC SELECT',o=>o.relations[0].publicPrivileges.SELECT=true],['schema CREATE',o=>o.relations[0].schemaPrivileges.CREATE=true],['schema drift',o=>o.relations[0].columns[0].type='integer'],['constraint drift',o=>o.relations[0].constraints.push('drift')],['extra assertion',o=>o.approved=true]
])test(`reject ${name}`,()=>{const f=fixture();mutate(f.observations.recipes);assert.throws(()=>verifyObservation('recipes',f.observations.recipes,f.plan.components.recipes))})
for(const [name,mutate] of [['source',r=>r.sourceSha='d'.repeat(40)],['target',r=>r.target='production'],['branch',r=>r.databaseBranchId='br_other'],['inventory',r=>r.inventorySha256='d'.repeat(64)],['policy',r=>r.policySha256='d'.repeat(64)],['future',r=>r.issuedAtMs=now+5],['long expiry',r=>r.expiresAtMs=now+3600000],['missing schema',r=>delete r.snapshots.recipes]])test(`reject record ${name} even with recomputed digest`,()=>{const f=fixture();const r=createReadiness(f.plan,f.observations,f.provider,now);mutate(r);assert.throws(()=>verifyReadiness(r,f.plan,digest(canonical(r)),f.inv,now+1))})
test('reject untrusted digest, expiry, wrong provider',()=>{const f=fixture();const r=createReadiness(f.plan,f.observations,f.provider,now);assert.throws(()=>verifyReadiness(r,f.plan,'f'.repeat(64),f.inv,now+1));assert.throws(()=>verifyReadiness(r,f.plan,digest(canonical(r)),f.inv,now+900000));assert.throws(()=>createReadiness(f.plan,f.observations,{...f.provider,databaseBranchId:'other'},now))})
test('reviewed migration set is exact: components plus 005, 006, 008 and 009 only (007 is unknown)',()=>{
 assert.deepEqual(Object.values(additionalMigrations).sort(),['hosted/migrations/005_draft_pairing.sql','hosted/migrations/006_draft_review_workflow.sql','hosted/migrations/008_recipe_family_sharing.sql','hosted/migrations/009_recipe_extract_mock.sql'])
 assert.deepEqual([...migrationFiles].sort(),[...Object.values(migrations),...Object.values(additionalMigrations)].sort())
 assert.ok(!migrationFiles.some(p=>p.includes('007_')))
})
test('inventory exact, checksum bound, rejects unknown/missing/link sources',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'readiness-'))
 try {
 for(const p of migrationFiles){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),'-- synthetic\n')}
 const first=inventory(root);fs.appendFileSync(path.join(root,migrations.feedback),'-- changed\n');assert.notEqual(inventory(root).sha256,first.sha256)
 fs.writeFileSync(path.join(root,'migrations/999_unknown.sql'),'x');assert.throws(()=>inventory(root));fs.unlinkSync(path.join(root,'migrations/999_unknown.sql'))
 fs.writeFileSync(path.join(root,'hosted/migrations/007_unreviewed.sql'),'x');assert.throws(()=>inventory(root),/unknown\/missing migration/);fs.unlinkSync(path.join(root,'hosted/migrations/007_unreviewed.sql'))
 fs.unlinkSync(path.join(root,migrations.feedback));assert.throws(()=>inventory(root));fs.symlinkSync(path.join(root,migrations.recipes),path.join(root,migrations.feedback));assert.throws(()=>inventory(root))
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
test('default guard remains closed; inspector read-only and no target SQL',()=>{
 const sql=fs.readFileSync('tools/deploy/inspect-migration-readiness.sql','utf8');assert.match(sql,/BEGIN READ ONLY;/);assert.match(sql,/ROLLBACK;/);assert.doesNotMatch(sql,/^\s*(?:\\i\b|ALTER |GRANT |INSERT |UPDATE |DELETE )/m)
 const retention=fs.readFileSync('tools/deploy/inspect-draft-retention-readiness.sql','utf8');assert.match(retention,/BEGIN READ ONLY;/);assert.match(retention,/ROLLBACK;/);assert.doesNotMatch(retention,/^\s*(?:\\i\b|ALTER |GRANT |INSERT |UPDATE |DELETE |TRUNCATE )/m)
 const guard=fs.readFileSync('tools/deploy/check-migration-readiness.sh','utf8');assert.match(guard,/do not bypass this guard/);assert.doesNotMatch(guard,/migration-readiness.mjs/)
})

test('draft runtime grant policy is exact and role-name injection safe',()=>{
 assert.deepEqual(relations.draft,draftRuntimeRelations)
 const sql=draftRuntimeGrantSQL('draft_runtime')
 assert.match(sql,/TO "draft_runtime";/)
 assert.doesNotMatch(sql,/:"runtime_role"/)
 assert.match(sql,/GRANT UPDATE \(revoked_at,last_used_at\) ON public\.draft_send_grants/)
 assert.doesNotMatch(sql,/\b(?:DELETE|TRUNCATE|CREATE ROLE|ALTER ROLE|PASSWORD)\b/)
 for(const role of ['DraftRuntime','draft-runtime','draft_runtime;DROP ROLE owner','',`draft_runtime"`]) assert.throws(()=>draftRuntimeGrantSQL(role))
})

test('golden baseline is the reviewed composite: 7-file inventory (009 is inventory only), seven-relation draft policy, 008 only on recipes',()=>{
 const baseline=JSON.parse(fs.readFileSync('tools/deploy/readiness-baseline-pg18.json','utf8'))
 const hashes=JSON.parse(fs.readFileSync('tools/deploy/readiness-migration-hashes.json','utf8'))
 assert.equal(canonical(baseline.inventory),canonical(hashes))
 assert.deepEqual(hashes.files.map(f=>f.path).sort(),[...migrationFiles].sort())
 assert.deepEqual(Object.keys(baseline.components).sort(),['draft','feedback','recipes'])
 assert.deepEqual(baseline.components.draft.relations.map(r=>r.name),[...draftRuntimeRelations].sort())
 const recipeColumns=baseline.components.recipes.relations.find(r=>r.name==='meal_planner.recipes').columns.map(c=>c.name)
 for(const column of ['family_group_id','family_shared_at'])assert.ok(recipeColumns.includes(column))
 // Migration 008 touches only the recipes table and its ledger; the draft runtime policy names no recipe or feedback object.
 const sql008=fs.readFileSync('hosted/migrations/008_recipe_family_sharing.sql','utf8').replace(/--.*$/gm,'')
 assert.doesNotMatch(sql008,/draft_|framebriar|public\./)
 assert.deepEqual([...new Set(sql008.match(/meal_planner\.[a-z_]+/g))].sort(),['meal_planner.recipes','meal_planner.schema_migrations'])
 const grants=fs.readFileSync('tools/deploy/draft-runtime-grants.sql','utf8').replace(/--.*$/gm,'')
 assert.doesNotMatch(grants,/meal_planner|framebriar|\bpublic\.(?!draft_)/) // object names only: approved_recipe_id is a draft_reviews column
 assert.deepEqual([...new Set(grants.match(/\bpublic\.[a-z_]+/g))].sort(),draftRuntimeRelations.filter(r=>r!=='public.draft_ingest_grants').sort()) // the legacy grant table is deliberately not granted
 for(const rel of [...baseline.components.recipes.relations,...baseline.components.feedback.relations])assert.ok(!draftRuntimeRelations.includes(rel.name))
})

// ---- 009: the unapplied recipe-extract mock budget migration (inventory membership only) ----
const sql009Path='hosted/migrations/009_recipe_extract_mock.sql'
const strip=sql=>sql.replace(/--.*$/gm,'')
// Violations of the reviewed scope of 009: only its own table and the ledger, no privilege of any kind.
function ddlViolations(raw){
 const sql=strip(raw),found=[]
 const statements=sql.split(';').map(x=>x.trim().replace(/\s+/g,' ')).filter(Boolean)
 const allowed=[/^BEGIN$/,/^CREATE TABLE meal_planner\.recipe_extract_mock_budget \(.*\)$/,/^REVOKE ALL ON meal_planner\.recipe_extract_mock_budget FROM PUBLIC$/,/^INSERT INTO meal_planner\.recipe_extract_mock_budget \(singleton, used\) VALUES \(true, 0\)$/,/^INSERT INTO meal_planner\.schema_migrations \(version\) VALUES \(9\)$/,/^COMMIT$/]
 for(const st of statements)if(!allowed.some(re=>re.test(st)))found.push('unreviewed statement: '+st.slice(0,60))
 for(const need of allowed)if(!statements.some(st=>need.test(st)))found.push('missing statement: '+need.source.slice(0,50))
 if(/\b(GRANT|DEFAULT PRIVILEGES|CREATE ROLE|ALTER ROLE|CREATE EXTENSION|CREATE SCHEMA|DROP|TRUNCATE|DELETE|UPDATE|CREATE (?:OR REPLACE )?(?:FUNCTION|TRIGGER|POLICY|RULE|VIEW|INDEX))\b/i.test(sql))found.push('privilege, role or unrelated DDL keyword')
 const names=[...new Set(sql.match(/\b(?:meal_planner|public)\.[a-z_]+/g)||[])].sort()
 if(JSON.stringify(names)!==JSON.stringify(['meal_planner.recipe_extract_mock_budget','meal_planner.schema_migrations']))found.push('relations touched: '+names.join(','))
 if(statements[0]!=='BEGIN'||statements.at(-1)!=='COMMIT')found.push('not a single transaction')
 return found
}
test('009 touches only its own budget table and the ledger, and contains no GRANT or runtime grant',()=>{
 assert.deepEqual(ddlViolations(fs.readFileSync(sql009Path,'utf8')),[])
 const good=fs.readFileSync(sql009Path,'utf8')
 for(const [name,mutate] of [
  ['a GRANT to a runtime role',s=>s.replace('COMMIT;','GRANT SELECT, UPDATE ON meal_planner.recipe_extract_mock_budget TO recipe_runtime;\nCOMMIT;')],
  ['default privileges',s=>s.replace('COMMIT;','ALTER DEFAULT PRIVILEGES IN SCHEMA meal_planner GRANT SELECT ON TABLES TO recipe_runtime;\nCOMMIT;')],
  ['a second relation',s=>s.replace('COMMIT;','CREATE TABLE meal_planner.other (x integer);\nCOMMIT;')],
  ['touching recipes',s=>s.replace('COMMIT;','UPDATE meal_planner.recipes SET status = status;\nCOMMIT;')],
  ['no PUBLIC revoke',s=>s.replace(/REVOKE ALL[^;]*;\n/,'')],
  ['no ledger row',s=>s.replace(/INSERT INTO meal_planner\.schema_migrations[^;]*;\n/,'')],
  ['a wrong ledger version',s=>s.replace('VALUES (9)','VALUES (7)')],
  ['no transaction',s=>s.replace('BEGIN;\n','')],
  ['a different budget cap',s=>s.replace("VALUES (true, 0)","VALUES (true, -1)")],
 ])assert.notDeepEqual(ddlViolations(mutate(good)),[],name+' must be detected')
})
test('009 is outside every readiness component: policy relations and the golden baseline never name its table',()=>{
 assert.deepEqual(relations.recipes,['meal_planner.recipe_creates','meal_planner.recipe_updates','meal_planner.recipes','meal_planner.schema_migrations'])
 assert.deepEqual(Object.keys(migrations).sort(),['draft','feedback','recipes'])
 assert.ok(!Object.values(migrations).includes(sql009Path)&&Object.values(additionalMigrations).includes(sql009Path))
 const baseline=JSON.parse(fs.readFileSync('tools/deploy/readiness-baseline-pg18.json','utf8'))
 for(const [component,policy] of Object.entries(relations))assert.ok(!policy.some(r=>r.includes('recipe_extract_mock_budget')),component)
 for(const component of Object.values(baseline.components)){
  assert.ok(!component.relations.some(r=>r.name.includes('recipe_extract_mock_budget')))
  assert.deepEqual(component.unrelatedAccess,[]) // the reviewed STATIC composite fixture records no unrelated access; this is not a database observation
 }
 const grants=fs.readFileSync('tools/deploy/draft-runtime-grants.sql','utf8')
 assert.doesNotMatch(grants,/recipe_extract_mock_budget/)
 // The inspector and default guard are untouched in meaning: nothing here names the table either.
 for(const f of ['tools/deploy/inspect-migration-readiness.sql','tools/deploy/check-migration-readiness.sh'])assert.doesNotMatch(fs.readFileSync(f,'utf8'),/recipe_extract_mock_budget/)
})
test('the real repository inventory, the reviewed hashes, the CLI fixture bytes and the baseline inventory agree',()=>{
 const actual=inventory('.')
 const hashes=JSON.parse(fs.readFileSync('tools/deploy/readiness-migration-hashes.json','utf8'))
 assert.equal(canonical(actual),canonical(hashes),'source files must hash exactly to the reviewed inventory')
 const baseline=JSON.parse(fs.readFileSync('tools/deploy/readiness-baseline-pg18.json','utf8'))
 assert.equal(canonical(baseline.inventory),canonical(actual))
 const fix=JSON.parse(fs.readFileSync('tools/deploy/fixtures/readiness-cli-inventory.json','utf8'))
 assert.deepEqual(Object.keys(fix.files).sort(),[...migrationFiles].sort())
 for(const p of migrationFiles)assert.equal(fix.files[p],fs.readFileSync(p,'utf8'),'CLI fixture bytes differ from source: '+p)
 assert.ok(actual.files.some(f=>f.path===sql009Path)&&!actual.files.some(f=>f.path.includes('007_')))
})
test('source guards: every migration a hosted Go file reads exists and is in the reviewed inventory; no 007',()=>{
 const used=new Set()
 for(const f of fs.readdirSync('hosted').filter(n=>n.endsWith('.go')))for(const m of fs.readFileSync(path.join('hosted',f),'utf8').matchAll(/"migrations\/(\d{3}_[a-z_]+\.sql)"/g))used.add('hosted/migrations/'+m[1])
 assert.ok(used.has(sql009Path),'the budget integration test reads 009')
 for(const p of used){assert.ok(fs.existsSync(p),'referenced migration is missing: '+p);assert.ok(migrationFiles.includes(p),'referenced migration is not in the reviewed inventory: '+p)}
 for(const f of fs.readdirSync('hosted/migrations'))assert.ok(migrationFiles.includes('hosted/migrations/'+f),'unreviewed migration file: '+f)
 for(const dir of ['.','docs','hosted','api','web/src','tools/deploy'])for(const f of fs.readdirSync(dir).filter(n=>/\.(go|md|mjs|ts|tsx)$/.test(n)&&!n.endsWith('.test.mjs')))assert.doesNotMatch(fs.readFileSync(path.join(dir,f),'utf8'),/007_recipe_extract_mock/,f)
})
test('009 fault injection: changed bytes, a missing file and the old 007 name all fail closed',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'readiness-009-'))
 try{
  for(const p of migrationFiles){fs.mkdirSync(path.dirname(path.join(root,p)),{recursive:true});fs.writeFileSync(path.join(root,p),fs.readFileSync(p))}
  const real=inventory(root);assert.equal(canonical(real),canonical(JSON.parse(fs.readFileSync('tools/deploy/readiness-migration-hashes.json','utf8'))))
  fs.appendFileSync(path.join(root,sql009Path),'-- changed\n');assert.notEqual(inventory(root).sha256,real.sha256)
  fs.writeFileSync(path.join(root,sql009Path),fs.readFileSync(sql009Path))
  fs.renameSync(path.join(root,sql009Path),path.join(root,'hosted/migrations/007_recipe_extract_mock.sql'));assert.throws(()=>inventory(root),/unknown\/missing migration/)
  fs.renameSync(path.join(root,'hosted/migrations/007_recipe_extract_mock.sql'),path.join(root,sql009Path));assert.equal(inventory(root).sha256,real.sha256)
  fs.unlinkSync(path.join(root,sql009Path));assert.throws(()=>inventory(root),/unknown\/missing migration/)
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})

test('canonical record parsing rejects ambiguity and oversize',()=>{assert.deepEqual(parseCanonicalRecord('{"a":1}'),{a:1});for(const raw of ['{"a":1,"a":1}','{ "a":1}','{"a":1}x','x'.repeat(131073)])assert.throws(()=>parseCanonicalRecord(raw))})
