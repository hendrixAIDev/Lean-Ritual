'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');const fs=require('node:fs'),path=require('node:path'),os=require('node:os');const {DatabaseSync}=require('node:sqlite');const {createAccountData}=require('../lib/account-data');const {createSnapshot,restoreSnapshot}=require('../lib/snapshots');const {readLedger}=require('../lib/deletion-ledger');
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'ritual-delete-')),dir=path.join(root,'data');fs.mkdirSync(path.join(dir,'blobs'),{recursive:true});const db=new DatabaseSync(path.join(dir,'bojin.db'));
 db.exec('CREATE TABLE docs(uid TEXT,path TEXT,data TEXT,updated TEXT); CREATE TABLE blobs(id TEXT,uid TEXT,type TEXT,size INTEGER,created TEXT); CREATE TABLE ai_usage(uid TEXT); CREATE TABLE sessions(uid TEXT); CREATE TABLE users(id TEXT); CREATE TABLE user_timezones(uid TEXT PRIMARY KEY,timezone TEXT NOT NULL,updated_at TEXT NOT NULL)');
 const photos={u_one:'1'.repeat(32),u_two:'2'.repeat(32)};
 const zones={u_one:'America/Los_Angeles',u_two:'Europe/Brussels'};
 for(const [uid,id]of Object.entries(photos)){fs.writeFileSync(path.join(dir,'blobs',id),uid);db.prepare("INSERT INTO blobs VALUES(?,?,'image/png',?, 'today')").run(id,uid,uid.length);db.prepare("INSERT INTO docs VALUES(?,?,'{}','today')").run(uid,'data/users/'+uid+'/app/profile');db.prepare('INSERT INTO users VALUES(?)').run(uid);db.prepare("INSERT INTO user_timezones VALUES(?,?,'today')").run(uid,zones[uid]);}
 t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});return {root,dir,db,photos,service:createAccountData(db,dir)};
}
test('deletion survives cleanup interruption, blocks stale requests and preserves other accounts',t=>{const {dir,db,photos,service}=fixture(t);service.requestDeletion({id:'u_one'});assert.throws(()=>service.ensureActive('u_one'),e=>e.status===423);service.ensureActive('u_two');
 // A crash/restart between file deletion and SQL cleanup is safe to retry.
 fs.rmSync(path.join(dir,'blobs',photos.u_one));service.completeDeletion('u_one');service.completeDeletion('u_one');assert.equal(db.prepare('SELECT COUNT(*) n FROM docs WHERE uid=?').get('u_one').n,0);assert.equal(db.prepare('SELECT COUNT(*) n FROM docs WHERE uid=?').get('u_two').n,1);assert.equal(db.prepare('SELECT COUNT(*) n FROM user_timezones WHERE uid=?').get('u_one').n,0);assert.equal(db.prepare('SELECT timezone FROM user_timezones WHERE uid=?').get('u_two').timezone,'Europe/Brussels');assert.ok(fs.existsSync(path.join(dir,'blobs',photos.u_two)));assert.equal(service.pending().length,0);assert.equal(service.ledger()[0].uid,'u_one');
});
test('restoring an old backup replays newer deletion requests rather than resurrecting accounts',async t=>{const {root,dir,db,photos,service}=fixture(t),snapshot=path.join(root,'before-delete');await createSnapshot(dir,snapshot);service.requestDeletion({id:'u_one'});service.completeDeletion('u_one');const ledger=readLedger(dir),restored=path.join(root,'restored');restoreSnapshot(snapshot,restored,ledger);const copy=new DatabaseSync(path.join(restored,'bojin.db'));try{assert.equal(copy.prepare('SELECT COUNT(*) n FROM users WHERE id=?').get('u_one').n,0);assert.equal(copy.prepare('SELECT COUNT(*) n FROM users WHERE id=?').get('u_two').n,1);assert.equal(copy.prepare('SELECT COUNT(*) n FROM user_timezones WHERE uid=?').get('u_one').n,0,'deleted user_timezones row must be purged on restore replay');assert.equal(copy.prepare('SELECT timezone FROM user_timezones WHERE uid=?').get('u_two').timezone,'Europe/Brussels','non-deleted user_timezones row must survive restore replay');assert.equal(fs.existsSync(path.join(restored,'blobs',photos.u_one)),false);assert.equal(fs.readFileSync(path.join(restored,'blobs',photos.u_two),'utf8'),'u_two');}finally{copy.close();}});
test('exportChunks includes table-only user_timezones without creating a synthetic profile document',async t=>{const {db,service}=fixture(t);
 db.prepare("DELETE FROM docs WHERE uid=?").run('u_two');
 let raw='';
 for await(const chunk of service.exportChunks({id:'u_two'}))raw+=chunk;
 const records=raw.trim().split('\n').map(line=>JSON.parse(line));
 const acct=records.find(c=>c.kind==='account');
 assert.equal(acct.timezone,'Europe/Brussels');
 assert.equal(records.some(c=>c.kind==='document'&&c.path.endsWith('/profile')),false,'must not synthesize profile doc');
});
test('isExporting tracks overlapping exports and clears on completion, abort, or mid-stream error',async t=>{const {service}=fixture(t);
 assert.equal(service.isExporting('u_one'),false);
 const a=service.exportChunks({id:'u_one'}),b=service.exportChunks({id:'u_one'});
 assert.equal((await a.next()).done,false);assert.equal(service.isExporting('u_one'),true);assert.equal(service.isExporting('u_two'),false);
 assert.equal((await b.next()).done,false);assert.equal(service.isExporting('u_one'),true);
 for await(const _ of a){}
 assert.equal(service.isExporting('u_one'),true,'refcount stays active until second overlapping export finishes');
 await b.return();
 assert.equal(service.isExporting('u_one'),false,'refcount clears after abort');
 const c=service.exportChunks({id:'u_one'});
 assert.equal((await c.next()).done,false);assert.equal(service.isExporting('u_one'),true);
 service.requestDeletion({id:'u_one'});
 await assert.rejects(async()=>{for await(const _ of c){}},e=>e.status===423);
 assert.equal(service.isExporting('u_one'),false,'refcount clears after mid-stream error');
});
