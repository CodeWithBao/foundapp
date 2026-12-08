import test from 'node:test';
import assert from 'node:assert/strict';
import {getOwlLayout, normalizeOwlPosition} from './owlLayout.js';

function checkPanel(layout, viewport, minTop, maxBottom) {
  const {panel} = layout;
  assert.ok(panel.left >= (viewport.left || 0));
  assert.ok(panel.left + panel.width <= (viewport.left || 0) + viewport.width);
  assert.ok(panel.top >= minTop);
  assert.ok(panel.top + panel.height <= maxBottom);
  assert.ok(panel.height > 0);
}

test('mobile ignores desktop drag coordinates and opens between header and navigation', () => {
  for (const width of [320,375,390,400,430,640,767]) {
    const v = {width,height:785,mobile:true,headerBottom:102,navTop:725};
    const result = getOwlLayout(v,{left:0,top:72});
    assert.equal(result.launcher.left,width-84-12);
    assert.equal(result.launcher.top,725-12-84);
    checkPanel(result,v,110,717);
  }
});

test('desktop positions remain clamped when viewport shrinks and panel can open at any edge', () => {
  const v = {width:1024,height:700,mobile:false,headerBottom:80};
  for (const p of [null,{left:0,top:0},{left:9999,top:9999},{left:500,top:280}]) {
    const result=getOwlLayout(v,p);
    checkPanel(result,v,88,692);
    assert.ok(result.launcher.left >= 8 && result.launcher.left+result.launcher.size <= v.width);
  }
});

test('keyboard and landscape use visual viewport offsets, not full document dimensions', () => {
  const v={width:400,height:300,top:120,mobile:true,headerBottom:160,navTop:725};
  checkPanel(getOwlLayout(v,null),v,168,412);
  const landscape={width:700,height:330,mobile:true,headerBottom:100,navTop:275};
  checkPanel(getOwlLayout(landscape,null),landscape,8,267);
});

test('invalid stored position resets and messages launcher avoids composer', () => {
  assert.equal(normalizeOwlPosition({left:'10',top:50}),null);
  const v={width:400,height:785,mobile:true,headerBottom:100,navTop:725,composerTop:640};
  assert.ok(getOwlLayout(v,null,{isMessagesPage:true}).launcher.top+84<=628);
});

test('switching back to desktop restores saved desktop position without using mobile position', () => {
  const saved={left:1100,top:450};
  const desktop={width:1440,height:900,mobile:false,headerBottom:90};
  const mobile={width:400,height:785,mobile:true,headerBottom:102,navTop:725};
  const before=getOwlLayout(desktop,saved);
  const small=getOwlLayout(mobile,saved);
  assert.equal(small.launcher.left,304);
  assert.deepEqual(getOwlLayout(desktop,saved),before);
  assert.deepEqual(saved,{left:1100,top:450});
});
