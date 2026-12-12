const test=require('node:test');
const assert=require('node:assert/strict');
const receipts=require('../scripts/weth-receipts.cjs');
const W='0xb1058c959987e3513600eb5b4fd82aeee2a0e4f9';
const T='0x4200000000000000000000000000000000000006';
const O='0x'+'1'.repeat(40);
const A='0x'+'a'.repeat(64), B='0x'+'b'.repeat(64);
const EVENT='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const DEPOSIT='0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const WITHDRAWAL='0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
const hex=n=>'0x'+n.toString(16);
const topic=a=>'0x'+a.slice(2).padStart(64,'0');
const snapshot={blockNumber:11000,blockHash:A,observedAt:'2026-10-29T12:00:00Z'};
const old=receipts(null,[{blockNumber:'90',blockHash:B,hash:'0x'+(90).toString(16).padStart(64,'0'),
  logIndex:'0',contractAddress:T,tokenDecimal:'18',from:O,to:W,value:'100'}],{
  blockNumber:100,blockHash:A,observedAt:'2026-10-23T12:00:00Z',
});
const log=(block,value,extra={})=>({address:T,topics:[EVENT,topic(O),topic(W)],blockNumber:hex(block),
  blockHash:B,transactionHash:'0x'+block.toString(16).padStart(64,'0'),logIndex:'0x0',
  data:'0x'+value.toString(16).padStart(64,'0'),removed:false,...extra});
function fixture(rows=[log(90,100n),log(110,3n)],mutate=()=>{}) {
  const ranges=[];
  return {ranges,rpc:async(method,params)=>{
    let value;
    if(method==='eth_chainId') value='0x2105';
    else if(method==='eth_getBlockByNumber') value={number:params[0],hash:A};
    else if(method==='eth_getLogs') {
      const q=params[0];ranges.push(q);
      assert.equal(q.address,T);
      const events=Array.isArray(q.topics[0])?q.topics[0]:[q.topics[0]];
      assert.ok(events.every(event=>[EVENT,DEPOSIT,WITHDRAWAL].includes(event)));
      assert.equal(q.topics[1]||q.topics[2],topic(W));
      value=rows.filter(r=>Number(r.blockNumber)>=Number(q.fromBlock)&&Number(r.blockNumber)<=Number(q.toBlock)
        &&events.includes(r.topics[0])&&(!q.topics[1]||q.topics[1]===r.topics[1])&&(!q.topics[2]||q.topics[2]===r.topics[2]));
    } else throw new Error('Unexpected RPC method '+method);
    return mutate(method,params,value)??value;
  }};
}
test('RPC continuation keeps the exact receipt baseline and covers both directions in bounded adjacent ranges',async()=>{
  const collect=require('../scripts/weth-receipts-rpc.cjs');
  const f=fixture([log(90,100n),log(50089,3n),log(50090,5n),
    log(50091,7n,{topics:[EVENT,topic(W),topic(W)]}),
    log(50092,9n,{topics:[EVENT,topic(W),topic(O)]})]);
  const result=await collect(f.rpc,old,{...snapshot,blockNumber:51000});
  assert.equal(result.totalRaw,'108');assert.equal(result.count,3);
  assert.equal(result.checkpointBlock,50092);assert.equal(result.queriedThroughBlock,51000);
  assert.deepEqual(f.ranges.filter(q=>q.topics[0]===EVENT).map(q=>[Number(q.fromBlock),Number(q.toBlock)]),
    [[90,50089],[90,50089],[50090,51000],[50090,51000]]);
  assert.equal(old.totalRaw,'100');
});
test('RPC continuation preserves Blockscout wrapping and unwrapping semantics and boundary identities',async()=>{
  const collect=require('../scripts/weth-receipts-rpc.cjs');
  const deposit=log(110,7n,{topics:[DEPOSIT,topic(W)]});
  const withdrawal=log(120,5n,{topics:[WITHDRAWAL,topic(W)]});
  const result=await collect(fixture([log(90,100n),deposit,withdrawal]).rpc,old,snapshot);
  assert.equal(result.totalRaw,'107');assert.equal(result.count,2);
  assert.equal(result.checkpointBlock,120);
  assert.equal(JSON.parse(result.boundary[0])[4],W);
  assert.equal(JSON.parse(result.boundary[0])[5],'0x'+'0'.repeat(40));
  const restart=await collect(fixture([withdrawal,log(11130,3n)]).rpc,result,{...snapshot,blockNumber:12000});
  assert.equal(restart.totalRaw,'110');assert.equal(restart.count,3);
});
test('RPC continuation rejects the wrong chain or changed anchor and observation blocks',async()=>{
  const collect=require('../scripts/weth-receipts-rpc.cjs');
  for(const mutate of [
    (method)=>method==='eth_chainId'?'0x1':undefined,
    (method,params,value)=>method==='eth_getBlockByNumber'&&params[0]===hex(100)?{...value,hash:B}:undefined,
    (method,params,value)=>method==='eth_getBlockByNumber'&&params[0]===hex(11000)?{...value,hash:B}:undefined,
  ]) await assert.rejects(collect(fixture(undefined,mutate).rpc,old,snapshot),/chain|block/i);
  let reads=0;
  await assert.rejects(collect(fixture(undefined,(method,params,value)=>
    method==='eth_getBlockByNumber'&&params[0]===hex(11000)&&++reads===2?{...value,hash:B}:undefined).rpc,old,snapshot),/block/i);
});
test('RPC continuation rejects malformed logs, wrong filters, removed logs and missing boundary evidence',async()=>{
  const collect=require('../scripts/weth-receipts-rpc.cjs');
  for(const invalid of [
    {...log(110,3n),removed:true},{...log(110,3n),data:'0x3'},
    {...log(110,3n),address:O},{...log(110,3n),topics:[EVENT,topic(O),topic(O)]},
    {...log(110,3n),blockNumber:'0x1'},
  ]) {
    const f=fixture(undefined,(method,params,value)=>method==='eth_getLogs'?[...value,invalid]:undefined);
    await assert.rejects(collect(f.rpc,old,snapshot),/log|transfer|range/i);
  }
  await assert.rejects(collect(fixture([log(110,3n)]).rpc,old,snapshot),/boundary/i);
  await assert.rejects(collect(fixture(undefined,method=>method==='eth_getLogs'?{}:undefined).rpc,old,snapshot),/log/i);
});
test('RPC continuation cannot restart from an absent or newer receipt checkpoint',async()=>{
  const collect=require('../scripts/weth-receipts-rpc.cjs');
  await assert.rejects(collect(fixture().rpc,null,snapshot),/checkpoint/i);
  await assert.rejects(collect(fixture().rpc,old,{...snapshot,blockNumber:99}),/older|checkpoint/i);
  await assert.rejects(collect(fixture().rpc,old,{...snapshot,observedAt:'2026-10-22T00:00:00Z'}),/older/i);
});

test('a quiet RPC checkpoint rechecks its event boundary and scans only new finalized blocks', async () => {
  const collect = require('../scripts/weth-receipts-rpc.cjs');
  const first = await collect(fixture([log(90,100n)]).rpc, old, snapshot);
  const f = fixture([log(90,100n), log(11005,3n)]);
  const next = await collect(f.rpc, first, {...snapshot, blockNumber: 11010});
  assert.equal(next.count, 2);
  assert.equal(next.totalRaw, '103');
  const incomingRanges = f.ranges.filter(q => q.topics[2]).map(q => [Number(q.fromBlock), Number(q.toBlock)]);
  assert.deepEqual(incomingRanges, [[90,90], [11001,11010]]);
});
