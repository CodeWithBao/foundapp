import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from 'pg';
import { withPostgres } from '../src/repositories/postgres.ts';
import { handlePostgresAdmin } from '../src/controllers/postgres-admin.ts';
import { handlePostgresItems } from '../src/controllers/postgres-items.ts';
import { handlePostgresChats } from '../src/controllers/postgres-chats.ts';
import { handlePostgresNotifications } from '../src/controllers/postgres-notifications.ts';
import { handlePostgresClaims } from '../src/controllers/postgres-claims.ts';
import { handlePostgresUsers } from '../src/controllers/postgres-users.ts';
import { handlePostgresUploads } from '../src/controllers/postgres-uploads.ts';
import { issuePostgresToken, requestGooglePasswordReset, verifyGooglePasswordReset, loginPostgres } from '../src/services/postgres-auth.ts';

const connectionString = process.env.POSTGRES_TEST_URL;
const skip = !connectionString;
const suffix = `${process.pid}_${Date.now()}`.replace(/[^a-zA-Z0-9_]/g, '_');
const uploads = `upload_fixture_${suffix}`;
const conversations = `chat_fixture_${suffix}`;

async function sql(text, values = []) {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await client.query(text, values); } finally { await client.end(); }
}

async function setup() {
  await sql(`CREATE TABLE ${uploads} (
    id TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
    file_name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 10485760),
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await sql(`CREATE TABLE ${conversations} (
    id BIGSERIAL PRIMARY KEY,
    item_id BIGINT NOT NULL,
    participant_a BIGINT NOT NULL,
    participant_b BIGINT NOT NULL,
    UNIQUE (item_id, participant_a, participant_b)
  )`);
}

async function teardown() {
  await sql(`DROP TABLE IF EXISTS ${conversations}, ${uploads}`);
}

test('real PostgreSQL fixture enforces bytea, rollback and constraints', { skip }, async t => {
  await setup();
  t.after(teardown);
  await sql(`INSERT INTO ${uploads} (id, user_id, content_type, file_name, size, data) VALUES ($1, $2, $3, $4, $5, $6)`, [
    '0123456789abcdef0123456789abcdef', 7, 'image/png', 'photo.png', 8, Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]),
  ]);
  const stored = await sql(`SELECT content_type, size, data FROM ${uploads} WHERE id = $1`, ['0123456789abcdef0123456789abcdef']);
  assert.equal(stored.rows[0].content_type, 'image/png');
  assert.equal(stored.rows[0].size, 8);
  assert.deepEqual([...stored.rows[0].data], [137, 80, 78, 71, 13, 10, 26, 10]);
  await assert.rejects(sql(`INSERT INTO ${uploads} (id, user_id, content_type, file_name, size, data) VALUES ($1, $2, $3, $4, $5, $6)`, ['bad', 7, 'image/gif', 'bad.gif', 1, Uint8Array.from([1])]), /violates check constraint/);
  await assert.rejects(withPostgres({ connectionString }, db => db.transaction(async tx => {
    await tx.query(`INSERT INTO ${uploads} (id, user_id, content_type, file_name, size, data) VALUES ($1, $2, $3, $4, $5, $6)`, ['rollback', 7, 'image/png', 'rollback.png', 1, Uint8Array.from([1])]);
    throw new Error('fixture rollback');
  })), /fixture rollback/);
  const rolledBack = await sql(`SELECT COUNT(*)::int AS count FROM ${uploads} WHERE id = 'rollback'`);
  assert.equal(rolledBack.rows[0].count, 0);
});

test('real PostgreSQL fixture serializes concurrent conversation uniqueness', { skip }, async t => {
  await setup();
  t.after(teardown);
  const insert = () => withPostgres({ connectionString }, db => db.transaction(tx => tx.query(
    `INSERT INTO ${conversations} (item_id, participant_a, participant_b) VALUES ($1, $2, $3) ON CONFLICT (item_id, participant_a, participant_b) DO NOTHING RETURNING id`,
    [11, 7, 8],
  )));
  const results = await Promise.all([insert(), insert()]);
  assert.equal(results.filter(result => result.rows.length === 1).length, 1);
  const count = await sql(`SELECT COUNT(*)::int AS count FROM ${conversations}`);
  assert.equal(count.rows[0].count, 1);
});


test('Worker client preserves safe bigint IDs and epoch values as numbers, without rounding unsafe IDs', { skip }, async () => {
  const result = await withPostgres({ connectionString }, db => db.query("SELECT 7::bigint AS id, 8::bigint AS user_id, 0::bigint AS auth_revoked_at, '7'::text AS text_id"));
  assert.deepEqual(result.rows[0], { id: 7, user_id: 8, auth_revoked_at: 0, text_id: '7' });
  await assert.rejects(withPostgres({ connectionString }, db => db.query('SELECT 9007199254740993::bigint AS id')), /outside safe range/);
});


test('real PostgreSQL admin aggregates and paginated users isolate roles, hidden and deleted posts', {skip}, async () => {
  const env = {JWT_SECRET:'synthetic-admin-integration-test'};
  await withPostgres({connectionString}, async db => {
    await db.query(`CREATE TEMP TABLE users (id BIGINT PRIMARY KEY, name TEXT, email TEXT, password_hash TEXT, role TEXT, phone TEXT, student_id TEXT, avatar TEXT, avatar_url TEXT, google_sub TEXT, auth_provider TEXT, status TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(), deleted_at TIMESTAMPTZ, auth_revoked_at BIGINT DEFAULT 0)`);
    await db.query(`CREATE TEMP TABLE items (id BIGINT PRIMARY KEY, user_id BIGINT, title TEXT, type TEXT, status TEXT, category_id BIGINT, location_id BIGINT, is_hidden BOOLEAN DEFAULT FALSE, deleted_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW(), created_at TIMESTAMPTZ DEFAULT NOW())`);
    await db.query(`CREATE TEMP TABLE claims (id BIGINT PRIMARY KEY, status TEXT, deleted_at TIMESTAMPTZ)`);
    await db.query(`CREATE TEMP TABLE categories (id BIGINT PRIMARY KEY, name TEXT)`);
    await db.query(`CREATE TEMP TABLE locations (id BIGINT PRIMARY KEY, name TEXT)`);
    await db.query(`CREATE TEMP TABLE audit_logs (user_id BIGINT,user_name TEXT,action TEXT,entity TEXT,entity_id BIGINT,description TEXT,created_at TIMESTAMPTZ)`);
    await db.query("INSERT INTO users (id,name,email,role,status,auth_provider) VALUES (1,'Admin','admin@example.test','ADMIN','ACTIVE','LOCAL'),(2,'Student','student@example.test','USER','ACTIVE','LOCAL'),(3,'Staff','staff@example.test','STAFF','ACTIVE','LOCAL')");
    await db.query("INSERT INTO categories VALUES (1,'Mouse')");
    await db.query("INSERT INTO locations VALUES (1,'Library')");
    await db.query("INSERT INTO items (id,user_id,title,type,status,category_id,location_id,is_hidden,deleted_at) VALUES (1,2,'Mouse A','LOST','LOST',1,1,FALSE,NULL),(2,2,'Mouse B','FOUND','RETURNED',1,1,TRUE,NULL),(3,2,'Deleted','FOUND','FOUND',1,1,FALSE,NOW())");
    await db.query("INSERT INTO claims VALUES (1,'APPROVED',NULL),(2,'COMPLETED',NULL),(3,'PENDING',NOW())");
    const accounts = (await db.query('SELECT * FROM users ORDER BY id')).rows;
    const adminToken=await issuePostgresToken(accounts[0],env);
    const userToken=await issuePostgresToken(accounts[1],env);
    const route=async (path,token=adminToken,method='GET',body)=>handlePostgresAdmin(new Request('https://example.test'+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),path.split('?')[0],db,env);
    const overview=await route('/api/v1/admin/stats/overview');
    assert.equal(overview.status,200);
    assert.deepEqual((await overview.json()).data,{total_users:3,total_items:2,total_lost_items:1,total_found_items:1,total_returned_items:1});
    assert.equal((await route('/api/v1/admin/stats/overview',userToken)).status,403);
    const users=await route('/api/v1/admin/users?role=USER&status=active&page=1&limit=1');
    assert.equal(users.status,200);
    const page=(await users.json()).data;
    assert.equal(page.total,1);
    assert.equal(page.users[0].post_count,2);
    assert.equal(Object.hasOwn(page.users[0],'password_hash'),false);
    assert.equal((await route('/api/v1/admin/users?page=NaN')).status,400);
    assert.deepEqual((await (await route('/api/v1/admin/stats/claims')).json()).data,[{status:'APPROVED',value:1},{status:'COMPLETED',value:1}]);
    assert.deepEqual((await (await route('/api/v1/admin/stats/distribution')).json()).data,{categories:[{name:'Mouse',value:2}],locations:[{name:'Library',value:2}]});
    assert.equal((await route('/api/v1/admin/posts/1/visibility',userToken,'PUT',{is_hidden:true})).status,403);
    assert.equal((await route('/api/v1/admin/posts/1/visibility',adminToken,'PUT',{is_hidden:true})).status,200);
    assert.deepEqual((await db.query('SELECT status,is_hidden FROM items WHERE id=1')).rows[0],{status:'LOST',is_hidden:true});
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM audit_logs')).rows[0].count,1);
    const forbidden=await handlePostgresItems(new Request('https://example.test/api/v1/items?administration=1',{headers:{authorization:'Bearer '+userToken}}),'/api/v1/items',db,env);
    assert.equal(forbidden.status,403);
  });
});


test('chat controller opens and sends real PostgreSQL messages for both participants', {skip}, async () => {
  const env={JWT_SECRET:'synthetic-chat-integration-secret'};
  await withPostgres({connectionString}, async db => {
    await db.query("CREATE TEMP TABLE users (id BIGINT PRIMARY KEY,name TEXT,email TEXT,password_hash TEXT,role TEXT,phone TEXT,student_id TEXT,avatar TEXT,avatar_url TEXT,google_sub TEXT,auth_provider TEXT,status TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ,auth_revoked_at BIGINT DEFAULT 0)");
    await db.query("CREATE TEMP TABLE items (id BIGINT PRIMARY KEY,user_id BIGINT,title TEXT,type TEXT,status TEXT,is_hidden BOOLEAN DEFAULT FALSE,created_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ)");
    await db.query("CREATE TEMP TABLE item_images (id BIGSERIAL PRIMARY KEY,item_id BIGINT,image_url TEXT,is_primary BOOLEAN DEFAULT FALSE,sort_order INTEGER DEFAULT 0)");
    await db.query("CREATE TEMP TABLE claims (id BIGINT PRIMARY KEY,item_id BIGINT,claimant_id BIGINT,deleted_at TIMESTAMPTZ)");
    await db.query("CREATE TEMP TABLE chat_conversations (id BIGSERIAL PRIMARY KEY,item_id BIGINT,participant_a BIGINT,participant_b BIGINT,blocked_by_a BOOLEAN DEFAULT FALSE,blocked_by_b BOOLEAN DEFAULT FALSE,archived_by_a BOOLEAN DEFAULT FALSE,archived_by_b BOOLEAN DEFAULT FALSE,pinned_by_a BOOLEAN DEFAULT FALSE,pinned_by_b BOOLEAN DEFAULT FALSE,manual_unread_by_a BOOLEAN DEFAULT FALSE,manual_unread_by_b BOOLEAN DEFAULT FALSE,deleted_by_a_at TIMESTAMPTZ,deleted_by_b_at TIMESTAMPTZ,last_message_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),UNIQUE(item_id,participant_a,participant_b))");
    await db.query("CREATE TEMP TABLE chat_messages (id BIGSERIAL PRIMARY KEY,conversation_id BIGINT,sender_id BIGINT,client_message_id TEXT,request_digest TEXT,reply_to_id BIGINT,forward_source_id BIGINT,recalled_at TIMESTAMPTZ,text TEXT,image_url TEXT,read_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())");
    await db.query("CREATE TEMP TABLE notifications (id BIGSERIAL PRIMARY KEY,user_id BIGINT,title TEXT,message TEXT,type TEXT,related_id BIGINT,is_read BOOLEAN DEFAULT FALSE,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())");
    await db.query("INSERT INTO users (id,name,email,role,status,auth_provider,avatar_url) VALUES (1,'User A','a@example.test','USER','ACTIVE','LOCAL','/a.png'),(2,'User B','b@example.test','USER','ACTIVE','LOCAL','/b.png'),(3,'User C','c@example.test','USER','ACTIVE','LOCAL','/c.png')");
    await db.query("INSERT INTO items (id,user_id,title,type,status,created_at) VALUES (7,2,'Mouse','FOUND','FOUND',NOW() - INTERVAL '1 day')");
    await db.query("INSERT INTO item_images (item_id,image_url,is_primary,sort_order) VALUES (7,'/mouse.png',TRUE,0)");
    const accounts=(await db.query('SELECT * FROM users ORDER BY id')).rows;
    const tokens=await Promise.all(accounts.map(account=>issuePostgresToken(account,env)));
    const call=(path,user=0,method='GET',body)=>handlePostgresChats(new Request('https://example.test'+path,{method,headers:{authorization:'Bearer '+tokens[user],'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),path.split('?')[0],db,env);
    const notifyCall=(path,user=0,method='GET')=>handlePostgresNotifications(new Request('https://example.test'+path,{method,headers:{authorization:'Bearer '+tokens[user],'content-type':'application/json'}}),path,db,env);
    // Match the original Go/PostgreSQL users schema (no last_active_at column).
    const emptyList=await call('/api/v1/chats',0);
    assert.equal(emptyList.status,200);
    assert.deepEqual((await emptyList.json()).data,[]);
    const created=await call('/api/v1/chats',0,'POST',{item_id:7,recipient_id:2});
    assert.equal(created.status,200);
    const conv=(await created.json()).data;
    assert.equal(conv.recipient.name,'User B');
    assert.equal(conv.recipient.avatar,'/b.png');
    assert.equal(conv.recipient.available,true);
    assert.equal(conv.recipient.last_active_at,null);
    assert.equal(conv.item_image,'/mouse.png');
    assert.equal(conv.item_availability,'AVAILABLE');
    assert.equal(conv.read_only,false);
    const path='/api/v1/chats/'+conv.id;
    const body={text:'Chào bạn\nCòn đồ không?',client_message_id:'test-message-a'};
    const sent=await call(path+'/messages',0,'POST',body);
    assert.equal(sent.status,201);
    const first=(await sent.json()).data;
    const recipientNotifications=(await (await notifyCall('/api/v1/notifications',1)).json()).data;
    assert.equal(recipientNotifications[0].type,'CHAT_MESSAGE');
    assert.equal(recipientNotifications[0].related_id,conv.id);
    assert.equal(recipientNotifications[0].target_type,'CONVERSATION');
    assert.equal(recipientNotifications[0].target_id,conv.id);
    assert.equal(recipientNotifications[0].target_available,true);
    const retry=await call(path+'/messages',0,'POST',body);
    assert.equal((await retry.json()).data.id,first.id);
    const detail=await call(path,1);
    assert.equal(detail.status,200);
    const received=(await detail.json()).data;
    assert.equal(received.recipient.name,'User A');
    assert.equal(received.messages[0].text,body.text);
    assert.equal(received.unread_count,1);
    const listed=(await (await call('/api/v1/chats',1)).json()).data;
    assert.equal(listed[0].recipient.name,'User A');
    assert.equal(listed[0].item_status,'FOUND');
    assert.equal(listed[0].recipient.last_active_at,null);
    assert.equal(received.recipient.last_active_at,null);
    // Newer schemas may provide a genuine timestamp; keep supporting it.
    await db.query('ALTER TABLE users ADD COLUMN last_active_at TIMESTAMPTZ');
    await db.query('UPDATE users SET last_active_at = NOW() WHERE id = 1');
    const withPresence=(await (await call(path,1)).json()).data;
    assert.ok(Number.isFinite(Date.parse(withPresence.recipient.last_active_at)));
    const listWithPresence=(await (await call('/api/v1/chats',1)).json()).data;
    assert.ok(Number.isFinite(Date.parse(listWithPresence[0].recipient.last_active_at)));
    assert.equal((await call(path,2)).status,404);
    assert.equal((await call(path+'/messages',2,'POST',{text:'not allowed'})).status,404);
    assert.equal((await call(path+'/read',1,'PUT',{})).status,200);
    assert.ok((await (await call(path,0)).json()).data.messages[0].read_at);
    assert.equal((await db.query('SELECT is_read FROM notifications WHERE user_id=2 ORDER BY id LIMIT 1')).rows[0].is_read,true);
    assert.equal((await call(path+'/messages',1,'POST',{text:'Còn nhé',client_message_id:'test-message-b'})).status,201);
    assert.equal((await (await call(path,0)).json()).data.messages.length,2);
    const privateImage='data:image/png;base64,iVBORw0KGgo=';
    assert.equal((await call(path+'/messages',0,'POST',{image_url:privateImage,client_message_id:'test-image-a'})).status,201);
    assert.equal((await (await call(path,1)).json()).data.messages.at(-1).image_url,privateImage);
    assert.equal((await call(path+'/messages',0,'POST',{image_url:'https://tracker.example/image.png',client_message_id:'external-image'})).status,415);
    assert.equal((await call(path+'/messages',0,'POST',{image_url:'data:image/png;base64,ZmFrZQ==',client_message_id:'spoofed-image'})).status,415);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM notifications')).rows[0].count,3);
    await db.query("INSERT INTO claims (id,item_id,claimant_id) VALUES (9,7,1)");
    await db.query("INSERT INTO notifications (user_id,title,message,type,related_id) VALUES (2,'Claim','Created','claim_created',9),(1,'Claim','Updated','CLAIM_UPDATED',9),(1,'Handover','Done','handover_completed',9)");
    const ownerClaimNotification=(await (await notifyCall('/api/v1/notifications',1)).json()).data.find(row=>row.type==='CLAIM_CREATED');
    assert.equal(ownerClaimNotification.related_id,9);
    assert.equal(ownerClaimNotification.target_type,'ITEM');
    assert.equal(ownerClaimNotification.target_id,7);
    const claimantNotifications=(await (await notifyCall('/api/v1/notifications',0)).json()).data;
    assert.deepEqual(claimantNotifications.filter(row=>row.type!=='CHAT_MESSAGE').map(row=>[row.type,row.target_type,row.target_id]),[
      ['HANDOVER_COMPLETED','CLAIM',9],
      ['CLAIM_UPDATED','CLAIM',9],
    ]);
    assert.equal((await call(path+'/block',1,'PUT',{block:true})).status,200);
    assert.equal((await call(path+'/messages',0,'POST',{text:'blocked'})).status,409);
    assert.equal((await call(path+'/block',1,'PUT',{block:false})).status,200);
    await db.query('UPDATE items SET is_hidden=TRUE WHERE id=7');
    const hiddenConversation=(await (await call(path,1)).json()).data;
    assert.equal(hiddenConversation.item_availability,'HIDDEN');
    assert.equal(hiddenConversation.read_only,true);
    assert.equal(hiddenConversation.messages.length,3);
    assert.equal((await call(path+'/messages',0,'POST',{text:'hidden item'})).status,409);
    await db.query('UPDATE items SET is_hidden=FALSE,deleted_at=NOW() WHERE id=7');
    const deletedConversation=(await (await call(path,1)).json()).data;
    assert.equal(deletedConversation.item_availability,'DELETED');
    assert.equal(deletedConversation.read_only,true);
  });
});


test('legacy claims schema supports authenticated list and detail without client_request_id', {skip}, async () => {
  const env = {JWT_SECRET:'synthetic-legacy-claims-test'};
  await withPostgres({connectionString}, async db => {
    await db.query("CREATE TEMP TABLE users (id BIGINT PRIMARY KEY,name TEXT,email TEXT,password_hash TEXT,role TEXT,phone TEXT,student_id TEXT,avatar TEXT,avatar_url TEXT,google_sub TEXT,auth_provider TEXT,status TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ,auth_revoked_at BIGINT DEFAULT 0)");
    await db.query("CREATE TEMP TABLE items (id BIGINT PRIMARY KEY,user_id BIGINT,title TEXT,type TEXT,status TEXT,description TEXT,date TEXT,time TEXT,color TEXT,brand TEXT,distinct_features TEXT,category_id BIGINT,location_id BIGINT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ)");
    await db.query("CREATE TEMP TABLE item_images (id BIGSERIAL PRIMARY KEY,item_id BIGINT,image_url TEXT,is_primary BOOLEAN DEFAULT FALSE,sort_order INTEGER DEFAULT 0)");
    await db.query("CREATE TEMP TABLE claims (id BIGINT PRIMARY KEY,item_id BIGINT,claimant_id BIGINT,reason TEXT,secret_details TEXT,status TEXT,review_note TEXT,reviewed_by BIGINT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ)");
    await db.query("CREATE TEMP TABLE claim_evidences (id BIGINT PRIMARY KEY,claim_id BIGINT,image_url TEXT,description TEXT)");
    await db.query("INSERT INTO users (id,name,email,role,status,auth_provider) VALUES (1,'QA A','a@example.test','USER','ACTIVE','LOCAL'),(2,'QA B','b@example.test','USER','ACTIVE','LOCAL')");
    await db.query("INSERT INTO items (id,user_id,title,type,status) VALUES (7,2,'Mouse','FOUND','FOUND')");
    const users=(await db.query('SELECT * FROM users ORDER BY id')).rows;
    const tokens=await Promise.all(users.map(u=>issuePostgresToken(u,env)));
    const call=(path,user=0)=>handlePostgresClaims(new Request('https://example.test'+path,{headers:{authorization:'Bearer '+tokens[user]}}),path.split('?')[0],db,env);
    const empty=await call('/api/v1/claims?claimant_id=1');
    assert.equal(empty.status,200);
    assert.deepEqual((await empty.json()).data,[]);
    await db.query("INSERT INTO claims (id,item_id,claimant_id,reason,status) VALUES (9,7,1,'Test','PENDING')");
    const list=await call('/api/v1/claims?claimant_id=1');
    assert.equal(list.status,200);
    const claims=(await list.json()).data;
    assert.equal(claims.length,1);
    assert.equal(claims[0].client_request_id,null);
    const detail=await call('/api/v1/claims/9');
    assert.equal(detail.status,200);
    assert.equal((await detail.json()).data.item.title,'Mouse');
    assert.equal((await call('/api/v1/claims/9',1)).status,403);
    assert.deepEqual((await (await call('/api/v1/claims',1)).json()).data,[]);
  });
});

test('authenticated profile avatar stores bounded JPEG and returns durable URL', {skip}, async () => {
  const env={JWT_SECRET:'synthetic-avatar-integration-test'};
  await withPostgres({connectionString}, async db => {
    await db.query("CREATE TEMP TABLE users (id BIGINT PRIMARY KEY,name TEXT,email TEXT,password_hash TEXT,role TEXT,phone TEXT,student_id TEXT,avatar TEXT,avatar_url TEXT,google_sub TEXT,auth_provider TEXT,status TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ,auth_revoked_at BIGINT DEFAULT 0)");
    await db.query("CREATE TEMP TABLE uploaded_images (id TEXT PRIMARY KEY,user_id BIGINT,content_type TEXT,file_name TEXT,size INTEGER,data BYTEA,created_at TIMESTAMPTZ)");
    await db.query("INSERT INTO users (id,name,email,role,status,auth_provider,avatar,avatar_url) VALUES (1,'QA A','a@example.test','USER','ACTIVE','LOCAL','/old.jpg','/old.jpg'),(2,'QA B','b@example.test','USER','ACTIVE','LOCAL','/b.jpg','/b.jpg')");
    const account=(await db.query('SELECT * FROM users WHERE id=1')).rows[0];
    const token=await issuePostgresToken(account,env);
    const path='/api/v1/users/profile';
    const call=body=>handlePostgresUsers(new Request('https://example.test'+path,{method:'PUT',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)}),path,db,env);
    const bytes=Buffer.alloc(22000,1); bytes.set([255,216,255]); bytes.set([255,217],bytes.length-2);
    const avatar_data='data:image/jpeg;base64,'+bytes.toString('base64');
    const result=await call({avatar_data,id:2,role:'ADMIN'});
    assert.equal(result.status,200);
    const user=(await result.json()).data;
    assert.match(user.avatar,/^\/api\/v1\/uploads\/[a-f0-9]{32}$/);
    assert.equal(user.avatar,user.avatar_url);
    assert.equal(user.id,1);
    assert.equal(user.role,'USER');
    const get=await handlePostgresUploads(new Request('https://example.test'+user.avatar),user.avatar,db,env);
    assert.equal(get.status,200);
    assert.deepEqual(Buffer.from(await get.arrayBuffer()),bytes);
    const unchanged=await call({name:'New Name'});
    assert.equal((await unchanged.json()).data.avatar,user.avatar);
    assert.equal((await call({avatar_data:'data:image/jpeg;base64,'+Buffer.alloc(130000).toString('base64')})).status,413);
    assert.equal((await call({avatar_data:'data:image/jpeg;base64,AAAA'})).status,415);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM uploaded_images')).rows[0].n,1);
    assert.equal((await db.query('SELECT avatar FROM users WHERE id=2')).rows[0].avatar,'/b.jpg');
  });
});

test('public item search matches Vietnamese category and unaccented text, excludes hidden and deleted rows', {skip}, async () => {
  await withPostgres({connectionString}, async db => {
    await db.query("CREATE TEMP TABLE categories (id BIGINT PRIMARY KEY,name TEXT,slug TEXT)");
    await db.query("CREATE TEMP TABLE locations (id BIGINT PRIMARY KEY,name TEXT,code TEXT)");
    await db.query("CREATE TEMP TABLE items (id BIGINT PRIMARY KEY,client_request_id TEXT,title TEXT,type TEXT,category_id BIGINT,location_id BIGINT,date TEXT,time TEXT,description TEXT,color TEXT,brand TEXT,distinct_features TEXT,image_fingerprint TEXT,current_storage_location TEXT,custody_status TEXT,status TEXT,views INTEGER,user_id BIGINT,is_locked BOOLEAN DEFAULT FALSE,is_hidden BOOLEAN DEFAULT FALSE,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ)");
    await db.query("CREATE TEMP TABLE item_images (id BIGSERIAL PRIMARY KEY,item_id BIGINT,image_url TEXT,is_primary BOOLEAN,sort_order INTEGER)");
    await db.query("INSERT INTO categories VALUES (1,'Điện thoại','phone'),(2,'Ví','wallet')");
    await db.query("INSERT INTO locations VALUES (1,'Thư viện','library')");
    await db.query("INSERT INTO items (id,title,type,status,category_id,location_id,is_hidden,deleted_at) VALUES (1,'iPhone 14 Pro Max','FOUND','FOUND',1,1,FALSE,NULL),(2,'Samsung Galaxy','LOST','LOST',1,1,FALSE,NULL),(3,'Hidden phone','FOUND','FOUND',1,1,TRUE,NULL),(4,'Deleted phone','FOUND','FOUND',1,1,FALSE,NOW()),(5,'Ví da','FOUND','FOUND',2,1,FALSE,NULL)");
    const search=async (term,extra='')=>{
      const path='/api/v1/items';
      const res=await handlePostgresItems(new Request('https://example.test'+path+'?search='+encodeURIComponent(term)+extra),path,db,{});
      assert.equal(res.status,200);
      return (await res.json()).data;
    };
    for(const q of ['điện thoại','dien thoai','ĐIỆN THOẠI']) {
      const data=await search(q,'&limit=6');
      assert.equal(data.total,2);
      assert.deepEqual(data.items.map(i=>i.id).sort(),[1,2]);
    }
    assert.equal((await search('iPhone')).total,1);
    assert.equal((await search('dien thoai','&type=FOUND')).total,1);
    assert.equal((await search('%')).total,0);
  });
});

test('real PostgreSQL password reset persists OTP and enables password login while retaining Google identity', {skip}, async t => {
  const env={JWT_SECRET:'synthetic-integration-secret',RESEND_API_KEY:'synthetic-resend-key',PASSWORD_RESET_FROM_EMAIL:'no-reply@example.test'};
  await withPostgres({connectionString}, async db => {
    await db.query("CREATE TEMP TABLE users (id BIGINT PRIMARY KEY,name TEXT,email TEXT,password_hash TEXT,role TEXT,phone TEXT,student_id TEXT,avatar TEXT,avatar_url TEXT,google_sub TEXT,auth_provider TEXT,status TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW(),deleted_at TIMESTAMPTZ,auth_revoked_at BIGINT DEFAULT 0)");
    await db.query("CREATE TEMP TABLE password_reset_otps (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,user_id BIGINT NOT NULL REFERENCES users(id),otp_hash TEXT NOT NULL,expires_at TIMESTAMPTZ NOT NULL,attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),consumed_at TIMESTAMPTZ)");
    await db.query("INSERT INTO users (id,name,email,role,status,auth_provider,google_sub) VALUES (1,'QA','google@example.test','USER','ACTIVE','GOOGLE','synthetic-sub')");
    const send=t.mock.method(globalThis,'fetch',async()=>Response.json({id:'synthetic-email-id'}));
    assert.deepEqual(await requestGooglePasswordReset(db,env,'google@example.test'),{accepted:true});
    const otp=JSON.parse(send.mock.calls[0].arguments[1].body).text.match(/\b\d{6}\b/)[0];
    const row=(await db.query('SELECT * FROM password_reset_otps')).rows[0];
    assert.notEqual(row.otp_hash,otp);
    await assert.rejects(verifyGooglePasswordReset(db,'google@example.test',otp==='000000'?'111111':'000000','StrongPassword123!'),e=>e.code==='INVALID_OTP');
    assert.deepEqual(await verifyGooglePasswordReset(db,'google@example.test',otp,'StrongPassword123!'),{reset:true});
    const result=await loginPostgres(db,env,'google@example.test','StrongPassword123!');
    assert.equal(result.user.auth_provider,'GOOGLE');
    await assert.rejects(verifyGooglePasswordReset(db,'google@example.test',otp,'OtherPassword123!'),e=>e.code==='INVALID_OTP');
    await requestGooglePasswordReset(db,env,'google@example.test');
    assert.equal(send.mock.callCount(),1);
    assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM password_reset_otps')).rows[0].n,1);
  });
});
