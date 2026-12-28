"use strict";
const { test, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { GameRoom } = require("../server/engine-host");

let state, ai, ctx, own, enemy, initial, room;
const shield = { type: "hand", card: { abilities: [{ effects: [{ op: "nullifyAttack" }] }] } };
function unit(id, power=3000, critical=2, extra={}) {
  return { id, instanceId:id, name:id, type:"monster", power, defense:1000, critical,
    size:1, keywords:[], abilities:[], attributes:[], soul:[], ...extra };
}
before(async () => {
  room = new GameRoom({ seed:41 });
  const deck = (await room.loadData())[0].id;
  room.startGame([deck,deck]);
  ctx = room.context;
  ai = ctx.__buddyfightAiApi;
  state = room.api.getState();
  initial = structuredClone(state);
});
beforeEach(() => {
  Object.assign(state, structuredClone(initial), {active:0, phase:"attack", turnCount:2, attacksThisTurn:0});
  [own,enemy] = state.players;
  ai.setLevel("advanced");
});
function defend(target="fighter", attackers=["left"]) {
  state.pendingAttack = {attackerOwner:0, defender:1, targetOwner:1, targetZone:target,
    targetType:target==="fighter"?"fighter":"monster",
    attackers:attackers.map(zone=>({owner:0,zone,instanceId:own.field[zone].instanceId}))};
  return ai.chooseCounter([shield],1);
}
const best = () => ctx.aiPickBestAction(ai.enumerateAttacks(0))?.key;
test("装備で止まる攻撃には盾を温存する", () => {
  enemy.life=2;
  enemy.field.item2=unit("armor",0,0,{type:"item",defense:5000});
  own.field.left=unit("a");
  assert.equal(defend(),null);
  own.field.left.power=5000;
  assert.equal(defend(),shield);
});
test("宣言中の攻撃者を残り打点に二重計上しない", () => {
  enemy.life=5;
  own.field.left=unit("a",3000,1);
  own.field.right=unit("b",4000,3);
  assert.equal(defend(),null);
  own.field.right.critical=4;
  assert.equal(defend(),shield);
  own.field.right.cannotAttackThisTurn=true;
  assert.equal(defend(),null);
});
test("左右に味方がいても、次の一撃で負けるならセンターを守る", () => {
  enemy.life=3;
  enemy.field.left=unit("side");
  enemy.field.center=unit("wall",1000,1);
  own.field.left=unit("a");
  own.field.right=unit("b",4000,3);
  assert.equal(defend("center"),shield);
  state.turnCount=1;
  assert.equal(defend("center"),null);
});
test("センターへの致死貫通は盾で止める", () => {
  enemy.life=2;
  enemy.field.center=unit("wall",1000,1);
  own.field.left=unit("a",3000,2,{keywords:["penetrate"],used:true});
  assert.equal(defend("center"),shield);
});
test("単騎で通る攻撃に小型を加えれば勝てる", () => {
  enemy.life=4;
  enemy.field.item=unit("armor",0,0,{type:"item",defense:5000});
  own.field.left=unit("a",5000);
  own.field.right=unit("b",1000);
  assert.match(best(),/^link:.*:fighter$/);
  ai.setLevel("beginner");
  assert.equal(best(),"attack:a:fighter");
});
test("単騎で勝てるなら連携しない", () => {
  enemy.life=2;
  own.field.left=unit("a",5000);
  own.field.right=unit("b",1000);
  assert.match(best(),/^attack:/);
});
test("連携攻撃されないモンスターへの空振りを避ける", () => {
  enemy.field.center=unit("wall",1000,1,{defense:6000,keywords:["cannotBeLinkAttacked"]});
  own.field.left=unit("a");
  own.field.right=unit("b");
  assert.equal(best(),undefined);
});
test("最後の盾をチャージせず、重複した盾は利用する", () => {
  const guard=unit("shield",0,0,{type:"spell",defense:0,...shield.card});
  own.gauge=[];
  const monster=unit("a",8000,4);
  own.hand=[guard,monster];
  assert.equal(ai.pickChargeCard(own),monster);
  own.hand.push({...guard,instanceId:"copy"});
  assert.equal(ai.pickChargeCard(own),guard);
  ai.setLevel("beginner");
  assert.equal(ai.pickChargeCard(own),guard);
});
test("三枚でのみ超えられるセンターを突破する。中級と先攻初ターンは対象外", () => {
  enemy.field.center=unit("wall",5000,2,{defense:8000});
  for(const zone of ["left","center","right"]) own.field[zone]=unit(zone);
  assert.match(best(),/^link:.*\+.*\+.*:center$/);
  ai.setLevel("intermediate",0);
  assert.equal(best(),undefined);
  ai.setLevel("advanced",0);
  state.turnCount=1;
  assert.equal(best(),undefined);
});
test("中級は旧上級の二枚連携を維持し初級とは異なる", () => {
  enemy.field.center=unit("wall",5000,2,{defense:6000});
  own.field.left=unit("a");
  own.field.right=unit("b");
  ai.setLevel("intermediate");
  assert.match(best(),/^link:/);
  ai.setLevel("beginner");
  assert.match(best(),/^attack:/);
});
test("上級が除去と強化の対象を選び分ける", () => {
  const ally={owner:0,zone:"left",card:unit("a")};
  const foe={owner:1,zone:"center",card:unit("b")};
  const choose=effect=>ctx.aiChooseSelection([ally,foe],{
    promptSeat:0,aiTargetEffects:[{...effect,target:"$target"}],min:1,max:1
  })[0];
  assert.equal(choose({op:"destroy"}),foe);
  assert.equal(choose({op:"modifyStats",power:3000}),ally);
});
test("防御装備の上限により単騎の方が有利なら連携しない", () => {
  enemy.life=4;
  enemy.field.item=unit("armor",0,0,{type:"item",defense:5000,linkAttackDamageReceivedTo:2});
  own.field.left=unit("a",5000,3);
  own.field.right=unit("b",1000,2);
  assert.equal(best(),"attack:a:fighter");
});

test("超上級は席ごとに独立し、着任時の任意ソウルを活用する", () => {
  ai.setLevel("expert",0);
  assert.equal(ai.getLevel(1),"advanced");
  const entries = [{card:unit("a")},{card:unit("b")}];
  const select = promptSeat => ctx.aiChooseSelection(entries,{
    promptSeat, purpose:"cost", aiLoadSoul:true, min:0, max:2
  });
  assert.equal(select(0).length,2);
  assert.equal(select(1).length,0);
});

test("超上級はゲージを共有する手順を比較し、盤面を変更しない", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  own.hand = [unit("large"),unit("a"),unit("b")];
  own.gauge = [unit("g1"),unit("g2")];
  const actions = own.hand.map((card,i) => ({
    key:"use:"+card.instanceId, score:i ? 8 : 11,
    ability:{cost:[{op:"payGauge",amount:i ? 1 : 2}]}
  }));
  const before = JSON.stringify(state);
  assert.equal(ctx.expertPlanMain(0,actions).key,"use:a");
  assert.equal(JSON.stringify(state),before);
});

test("追加コール時は攻撃できる味方を上書きしない", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("a");
  own.field.right=unit("b",5000,3,{used:true});
  const entries=["left","right"].map(zone=>({zone,card:unit("new")}));
  assert.equal(ctx.aiChooseSelection(entries,{promptSeat:0,aiCallZone:true,min:1,max:1})[0].zone,"right");
});

test("超上級の実戦で星合体・着任・逆天解決後の追加コールが成立する", async () => {
  const {context,api} = require("../server/engine-host").createEngineContext();
  await api.loadGameData();
  context.__BUDDYFIGHT_SERVER__=false;
  context.__BUDDYFIGHT_TEST__=true;
  const cpu=context.__buddyfightAiApi;
  cpu.setWaitMs(0);
  cpu.ui.firstSelect={value:"0"};
  const original=context.addLog;
  const logs=[];
  context.addLog=(msg,...args)=>{logs.push(msg);return original(msg,...args);};
  for (const [id,pattern] of [
    ["bf-h-td01-dragonic-star",/竜装機.*ソウルに入れました/],
    ["recommend-201706-3",/サツキで.*コールしました/],
    ["recommend-201802-4",/サツキGのソウルからコールできる[\s\S]*サツキGで.*コールしました/],
  ]) {
    logs.length=0;
    api.elements.p1DeckSelect.value=api.elements.p2DeckSelect.value=id;
    cpu.setSeats([true,true]);
    cpu.setLevel("expert");
    api.newGame({seed:101});
    for(let i=0;i<8 && cpu.hasWork();i++) await cpu.pump();
    assert.equal(cpu.session.errorCount,0);
    assert.ok(api.getState().winner);
    assert.ok(pattern.test(logs.join("\n")),id);
  }
});

test("必殺技の致死条件がそろったら4ゲージと空きセンターを残す", () => {
  ai.setLevel("expert",0);
  state.phase="main";
  enemy.life=4;
  own.gauge=Array.from({length:4},(_,i)=>unit("g"+i));
  const impact=unit("finish",0,0,{type:"impact",abilities:[{
    kind:"impact",timing:["final"],cost:[{op:"payGauge",amount:4}],
    conditions:[{op:"opponentLifeLte",amount:4},{op:"bothCentersEmpty"}],
    effects:[{op:"dealDamage",player:"opponent",amount:4}]
  }]});
  own.hand=[impact,unit("a"),unit("b")];
  const actions=[
    {key:"call:a:center",score:20},
    {key:"use:b",score:15,ability:{cost:[{op:"payGauge",amount:1}]}},
    {key:"call:a:left",score:5}
  ];
  assert.equal(ctx.expertPlanMain(0,actions).key,"call:a:left");
  enemy.life=5;
  assert.equal(ctx.expertPlanMain(0,actions).key,"call:a:center");
});

test("星合体の組み合わせを自分のレシピだけから抽出する", () => {
  state.deckIds[0]="bf-h-td01-dragonic-star";
  ai.setLevel("expert",0);
  const support=unit("bf-h-td01-0006");
  const host=unit("bf-h-td01-0001");
  own.hand=[support];
  const alone=ctx.expertKeep(0,support);
  own.hand.push(host);
  const paired=ctx.expertKeep(0,support);
  assert.ok(paired > alone);
  enemy.hand=[unit("different")];
  own.deck.reverse();
  assert.equal(ctx.expertKeep(0,support),paired);
});

test("超上級は連携と単騎で攻撃者を二重計上せず、別の二撃で勝つ", () => {
  ai.setLevel("expert",0);
  own.field.left=unit("a",3000,2);
  own.field.right=unit("b",3000,1);
  own.field.center=unit("c",3000,2);
  enemy.life=5;
  const actions=[
    {key:"attack:a:left",score:30},
    {key:"link:a+b:fighter",score:10},
    {key:"attack:a:fighter",score:9},
    {key:"attack:c:fighter",score:9}
  ];
  assert.equal(ctx.expertPlanAttack(0,actions.slice(0,3)).key,"attack:a:left");
  assert.equal(ctx.expertPlanAttack(0,actions).key,"link:a+b:fighter");
  state.turnCount=1;
  assert.equal(ctx.expertPlanAttack(0,actions).key,"attack:a:left");
});
