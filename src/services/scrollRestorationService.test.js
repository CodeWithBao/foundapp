import test from 'node:test';
import assert from 'node:assert/strict';
import { createScrollStore, scrollAction, restorationTop, backDestination, safeReturnPath } from './scrollRestorationService.js';

const home={key:'home1',pathname:'/',search:''};
const search={key:'search1',pathname:'/search',search:'?q=phone&page=2'};
const item={key:'item1',pathname:'/items/19',search:''};

test('new navigation resets even on the same path; only internal replace preserves',()=>{
  assert.equal(scrollAction(item,home,'PUSH'),'top');
  assert.equal(scrollAction(search,{...search,key:'search2',search:'?q=wallet'},'PUSH'),'top');
  assert.equal(scrollAction(search,{...search,key:'search2',search:'?q=wallet'},'REPLACE'),'top');
  assert.equal(scrollAction(search,{...search,key:'search2'},'REPLACE'),'preserve');
  assert.equal(scrollAction(item,search,'POP'),'restore');
  assert.equal(scrollAction(item,{...home,hash:'#guide'},'PUSH'),'hash');
});

test('snapshots stay bound to exact history key and query, including nested detail',()=>{
  const store=createScrollStore();
  store.saveSnapshot({key:search.key,path:'/search',fullPath:'/search?q=phone&page=2',itemId:19,scrollY:900,cardTop:200,extra:{page:2}});
  store.saveSnapshot({key:item.key,path:'/items/19',fullPath:'/items/19',itemId:20,scrollY:500,cardTop:180});
  assert.equal(store.getSnapshot(search).extra.page,2);
  assert.equal(store.getSnapshot(item).itemId,'20');
  assert.equal(store.getSnapshot({...search,key:'other'}),null);
  assert.equal(store.getSnapshot({...search,search:'?q=wallet'}),null);
  assert.equal(store.getSnapshot(home),null);
  store.savePosition(search,800);
  assert.equal(store.getPosition(search),800);
  assert.equal(store.getPosition({...search,key:'new'}),0);
});

test('restore visible card using its real rectangle, never clamp to a short-page footer',()=>{
  assert.equal(restorationTop({scrollY:900,cardTop:180,rectTop:780,currentY:0,maxY:1400,expectsCard:true}),600);
  assert.equal(restorationTop({scrollY:900,maxY:200,currentY:0,expectsCard:false}),null);
  assert.equal(restorationTop({scrollY:900,maxY:1500,currentY:0,expectsCard:true}),null);
  assert.equal(restorationTop({scrollY:0,maxY:0,currentY:0,expectsCard:false}),0);
});

test('back button uses a known previous in-app entry; direct link safely returns to search',()=>{
  assert.deepEqual(backDestination({returnPath:'/search?q=phone&page=2',returnIndex:3},4,'/items/19'),{path:'/search?q=phone&page=2',useHistory:true});
  assert.deepEqual(backDestination({returnPath:'/',returnIndex:0},3,'/items/19'),{path:'/',useHistory:false});
  assert.deepEqual(backDestination(undefined,8,'/items/19'),{path:'/search',useHistory:false});
  assert.deepEqual(backDestination({returnPath:'/items/19',returnIndex:3},4,'/items/19'),{path:'/search',useHistory:false});
  for(const path of ['https://example.com','//example.com','/login','/search\\evil']) assert.equal(safeReturnPath(path),'/search');
});

test('old snapshots expire and memory is bounded',()=>{
  let now=0;
  const store=createScrollStore(()=>now);
  store.saveSnapshot({key:home.key,path:'/',fullPath:'/',scrollY:12});
  now=3600001;
  assert.equal(store.getSnapshot(home),null);
  for(let i=0;i<100;i++) store.savePosition({...home,key:String(i)},i+1);
  assert.equal(store.getPosition({...home,key:'0'}),0);
  assert.equal(store.getPosition({...home,key:'99'}),100);
});
